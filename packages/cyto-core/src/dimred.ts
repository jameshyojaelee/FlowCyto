import { SeededRng } from '@flowcyto/cyto-data';
import { resolveChannelIndex } from './gating.js';
import { defaultTransformForChannel, transformColumn } from './transforms.js';
import type {
  ClusterResult,
  DimRedResult,
  FcsDataset,
  TransformSpec,
} from './types.js';

/**
 * Deterministic seeded uniform or stratified subsampling returning sorted event indices.
 */
export function subsampleIndices(
  totalEvents: number,
  maxEvents: number,
  options: {
    mask?: Uint8Array | null;
    seed?: number;
    strata?: Int32Array | Uint8Array | null;
  } = {},
): Uint32Array {
  const limit = Number.isFinite(maxEvents)
    ? Math.max(0, Math.floor(maxEvents))
    : maxEvents === Infinity
      ? totalEvents
      : 0;
  if (limit === 0 || totalEvents <= 0) {
    return new Uint32Array(0);
  }
  const mask = options.mask ?? null;
  const eligible: number[] = [];
  for (let i = 0; i < totalEvents; i++) {
    if (!mask || mask[i] !== 0) eligible.push(i);
  }
  if (eligible.length <= limit) {
    return Uint32Array.from(eligible);
  }

  const rng = new SeededRng(options.seed ?? 42);

  if (options.strata) {
    const groups = new Map<number, number[]>();
    for (const idx of eligible) {
      const s = options.strata[idx];
      let arr = groups.get(s);
      if (!arr) {
        arr = [];
        groups.set(s, arr);
      }
      arr.push(idx);
    }
    const entries = Array.from(groups.entries());
    const chosen: number[] = [];

    if (entries.length >= limit) {
      // More strata than budget: shuffle strata uniformly so late strata have equal probability
      for (let i = entries.length - 1; i > 0; i--) {
        const j = Math.floor(rng.next() * (i + 1));
        const tmp = entries[i];
        entries[i] = entries[j];
        entries[j] = tmp;
      }
      for (let s = 0; s < limit; s++) {
        const arr = entries[s][1];
        chosen.push(arr[Math.floor(rng.next() * arr.length)]);
      }
    } else {
      // Largest-remainder exact quota allocation summing to exactly `limit` across all strata
      const quotas = new Int32Array(entries.length);
      const remainders: Array<{ idx: number; rem: number; tie: number }> = [];
      let allocated = 0;
      for (let s = 0; s < entries.length; s++) {
        const len = entries[s][1].length;
        const exact = (len / eligible.length) * limit;
        const base = Math.min(len, Math.max(1, Math.floor(exact)));
        quotas[s] = base;
        allocated += base;
        remainders.push({ idx: s, rem: exact - Math.floor(exact), tie: rng.next() });
      }
      if (allocated < limit) {
        remainders.sort((a, b) => b.rem - a.rem || a.tie - b.tie);
        let need = limit - allocated;
        let guard = 0;
        while (need > 0 && guard < entries.length * 4) {
          let progressed = false;
          for (const r of remainders) {
            if (need <= 0) break;
            if (quotas[r.idx] < entries[r.idx][1].length) {
              quotas[r.idx]++;
              need--;
              progressed = true;
            }
          }
          if (!progressed) break;
          guard++;
        }
      } else if (allocated > limit) {
        // Trim surplus from strata with quota > 1 (smallest fractional remainder first, never dropping any stratum)
        remainders.sort((a, b) => a.rem - b.rem || a.tie - b.tie);
        let excess = allocated - limit;
        for (const r of remainders) {
          if (excess <= 0) break;
          if (quotas[r.idx] > 1) {
            const cut = Math.min(excess, quotas[r.idx] - 1);
            quotas[r.idx] -= cut;
            excess -= cut;
          }
        }
      }

      for (let s = 0; s < entries.length; s++) {
        const arr = entries[s][1];
        const take = Math.min(arr.length, quotas[s]);
        for (let i = 0; i < take; i++) {
          const j = i + Math.floor(rng.next() * (arr.length - i));
          const tmp = arr[i];
          arr[i] = arr[j];
          arr[j] = tmp;
          chosen.push(arr[i]);
        }
      }
    }

    chosen.sort((a, b) => a - b);
    return Uint32Array.from(chosen);
  }

  // Fisher-Yates partial shuffle for deterministic reservoir sampling
  for (let i = 0; i < limit; i++) {
    const j = i + Math.floor(rng.next() * (eligible.length - i));
    const tmp = eligible[i];
    eligible[i] = eligible[j];
    eligible[j] = tmp;
  }
  const out = eligible.slice(0, limit).sort((a, b) => a - b);
  return Uint32Array.from(out);
}

const DIMRED_EXCLUDE_META_RE =
  /^(?:time|hdr-?t|event[\s_-]*#|event[\s_-]*num(?:ber)?|event[\s_-]*id|event[\s_-]*length|cell[\s_-]*length|bead[\s_-]*dist|file[\s_-]*num(?:ber)?|index|sample[\s_-]*id|center|offset|width|residual|tof|barcode|cluster_)/i;

const DIMRED_CYTOF_BARCODE_RE =
  /(?:^|[^a-z0-9])(?:bc\d+|barcode\w*|pd10[24568](?:d[id])?|pd110(?:d[id])?|10[24568]pd|110pd)(?:$|[^a-z0-9])/i;

const DIMRED_CYTOF_DNA_CONTAM_RE =
  /(?:^|[^a-z0-9])(?:ir191(?:d[id])?|191ir|ir193(?:d[id])?|193ir|dna(?:[\s_-]*[12])?|ba138(?:d[id])?|138ba|bckg\d*(?:d[id])?|190bckg|xe131(?:d[id])?|131xe|pb208(?:d[id])?|208pb)(?:$|[^a-z0-9])/i;

const DIMRED_CYTOF_BEAD_ISOTOPE_RE =
  /(?:^|[^a-z0-9])(?:ce140(?:d[id])?|140ce|ce142(?:d[id])?|142ce|eu151(?:d[id])?|151eu|eu153(?:d[id])?|153eu|ho165(?:d[id])?|165ho|lu175(?:d[id])?|175lu)(?:$|[^a-z0-9])/i;

const DIMRED_BIO_MARKER_STAIN_RE =
  /(?:^|[^a-z0-9])(?:cd\d+|hla[\s_-]*dr|foxp3|ccr\d+|cxcr\d+|il[\s_-]*\d+|ifn|tnf|pd[\s_-]*1|ctla|tim[\s_-]*3|lag[\s_-]*3|ki[\s_-]*67|igm|igd|igg|tcr|bcr|ps6|perk|pstat|pplc|pnfkb|akt|mapk|s6|erk|stat|nfkb|creb|zap|slp|gata|tbet|ror|bcl|granz|perf|ic[o0]s|klrg|nkg|siglec|ly6|f4\/80|mhc|b220|thy1|nk1)/i;

function isExcludedTechnicalDimredChannel(
  ch: FcsDataset['channels'][number],
  modality: string,
): boolean {
  const name = ch.name.trim();
  const stain = ch.stain.trim();
  const combined = `${name} ${stain}`;
  if (ch.isScatterOrTime || DIMRED_EXCLUDE_META_RE.test(name)) return true;
  if (/(?:^|[^a-z0-9])(?:cell[\s_-]*length|event[\s_-]*length|bead[\s_-]*dist|file[\s_-]*num(?:ber)?|center|offset|width|residual)(?:$|[^a-z0-9])/i.test(combined)) {
    return true;
  }
  if (DIMRED_CYTOF_BARCODE_RE.test(combined) && !DIMRED_BIO_MARKER_STAIN_RE.test(stain)) {
    return true;
  }
  if (
    /(?:^|[^a-z0-9])(?:ir191|191ir|ir193|193ir|ba138|138ba|bckg|190bckg|xe131|131xe|pb208|208pb)(?:$|[^a-z0-9])/i.test(
      combined,
    ) ||
    (modality === 'cytof' && DIMRED_CYTOF_DNA_CONTAM_RE.test(combined))
  ) {
    return true;
  }
  if (DIMRED_CYTOF_BEAD_ISOTOPE_RE.test(combined)) {
    // Ce140/Ce142 are EQ calibration beads; Eu151/Eu153/Ho165/Lu175 are beads unless conjugated to a biological marker
    if (/(?:ce14[02]|14[02]ce)/i.test(combined) && !DIMRED_BIO_MARKER_STAIN_RE.test(stain)) {
      return true;
    }
    const stainIsBareOrBead =
      stain.length === 0 ||
      stain.toLowerCase() === name.toLowerCase() ||
      /(?:^|[^a-z0-9])(?:bead\w*|eq\d*|norm\w*)(?:$|[^a-z0-9])/i.test(stain) ||
      /^\(?[a-z]{1,2}\d{2,3}\)?d?[id]?$/i.test(stain) ||
      /^\d{2,3}[a-z]{1,2}$/i.test(stain);
    if (stainIsBareOrBead) return true;
  }
  return false;
}

/**
 * Column indices used when no explicit channels are requested: every non-technical marker channel,
 * falling back to any non-scatter/non-metadata channel for minimal barcode/DNA-only files.
 */
export function defaultFeatureChannelIndices(dataset: FcsDataset): number[] {
  const primary: number[] = [];
  const fallback: number[] = [];
  for (let i = 0; i < dataset.channels.length; i++) {
    const ch = dataset.channels[i];
    if (!isExcludedTechnicalDimredChannel(ch, dataset.modality)) primary.push(i);
    if (!ch.isScatterOrTime && !DIMRED_EXCLUDE_META_RE.test(ch.name.trim())) fallback.push(i);
  }
  return primary.length > 0 ? primary : fallback;
}

/** Extract standardized (z-scored) or unscaled transformed feature matrix X[row * d + col] for selected indices. */
function buildFeatureMatrix(
  dataset: FcsDataset,
  channels: readonly string[],
  indices: Uint32Array,
  transforms?: Record<string, TransformSpec>,
  scale = true,
): { data: Float64Array; rawTransformed: Float32Array[]; d: number; resolvedChannels: string[] } {
  const n = indices.length;
  const colIndices: number[] = [];
  const resolvedChannels: string[] = [];
  const seenIdx = new Set<number>();

  for (const chName of channels) {
    const idx = resolveChannelIndex(dataset, chName);
    if (idx >= 0 && !seenIdx.has(idx)) {
      seenIdx.add(idx);
      colIndices.push(idx);
      resolvedChannels.push(dataset.channels[idx].name);
    }
  }
  if (colIndices.length === 0) {
    for (const i of defaultFeatureChannelIndices(dataset)) {
      colIndices.push(i);
      resolvedChannels.push(dataset.channels[i].name);
    }
  }
  const d = colIndices.length;
  if (d === 0) throw new Error('No valid feature channels found for high-dimensional analysis');

  const rawTransformed: Float32Array[] = [];
  const data = new Float64Array(n * d);

  for (let j = 0; j < d; j++) {
    const ch = dataset.channels[colIndices[j]];
    const tx = transforms?.[ch.name] ?? defaultTransformForChannel(ch, dataset.modality);
    const fullCol = dataset.columns[colIndices[j]];
    // Subsample raw values FIRST so only the selected N events are transformed (critical for 1M-2M event files)
    const rawSub = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      rawSub[i] = fullCol[indices[i]];
    }
    const subCol = transformColumn(rawSub, tx);
    let sum = 0;
    let validCount = 0;
    for (let i = 0; i < n; i++) {
      const v = subCol[i];
      if (Number.isFinite(v)) {
        sum += v;
        validCount++;
      }
    }
    rawTransformed.push(subCol);
    const mean = validCount > 0 ? sum / validCount : 0;
    let varSum = 0;
    for (let i = 0; i < n; i++) {
      const v = subCol[i];
      if (Number.isFinite(v)) {
        const diff = v - mean;
        varSum += diff * diff;
      }
    }
    const sd = validCount > 1 ? Math.sqrt(varSum / (validCount - 1)) : 0;
    const invSd = scale ? (sd > 1e-6 ? 1 / sd : 0) : 1;
    for (let i = 0; i < n; i++) {
      const v = subCol[i];
      data[i * d + j] = Number.isFinite(v) ? (v - mean) * invSd : 0;
    }
  }

  return { data, rawTransformed, d, resolvedChannels };
}

/** Symmetric cyclic Jacobi eigendecomposition returning sorted descending (eigenvalues, eigenvectors). */
function jacobiEigenSymmetric(AInput: Float64Array[], n: number): {
  values: number[];
  vectors: number[][];
} {
  const A = AInput.map((r) => Float64Array.from(r));
  const V = Array.from({ length: n }, (_, i) => {
    const row = new Float64Array(n);
    row[i] = 1;
    return row;
  });

  for (let sweep = 0; sweep < 50; sweep++) {
    let maxOff = 0;
    let diagScale = 1e-12;
    for (let i = 0; i < n; i++) {
      const dAbs = Math.abs(A[i][i]);
      if (dAbs > diagScale) diagScale = dAbs;
      for (let j = i + 1; j < n; j++) {
        const v = Math.abs(A[i][j]);
        if (v > maxOff) maxOff = v;
      }
    }
    if (maxOff <= 1e-12 * diagScale) break;

    const thresh = sweep < 3 ? (0.2 * maxOff) / (n * n) : 0;
    for (let p = 0; p < n - 1; p++) {
      for (let q = p + 1; q < n; q++) {
        const apq = A[p][q];
        const absApq = Math.abs(apq);
        if (absApq <= 1e-15 * diagScale || absApq < thresh) continue;

        const app = A[p][p];
        const aqq = A[q][q];
        const tau = (aqq - app) / (2 * apq);
        const t = tau >= 0 ? 1 / (tau + Math.hypot(1, tau)) : -1 / (-tau + Math.hypot(1, tau));
        const c = 1 / Math.hypot(1, t);
        const s = t * c;

        A[p][p] = app - t * apq;
        A[q][q] = aqq + t * apq;
        A[p][q] = 0;
        A[q][p] = 0;

        for (let k = 0; k < n; k++) {
          if (k !== p && k !== q) {
            const akp = A[k][p];
            const akq = A[k][q];
            A[k][p] = c * akp - s * akq;
            A[p][k] = A[k][p];
            A[k][q] = s * akp + c * akq;
            A[q][k] = A[k][q];
          }
          const vkp = V[k][p];
          const vkq = V[k][q];
          V[k][p] = c * vkp - s * vkq;
          V[k][q] = s * vkp + c * vkq;
        }
      }
    }
  }

  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => A[b][b] - A[a][a]);
  const values = order.map((idx) => Math.max(0, A[idx][idx]));
  // vectors[comp][feature], canonicalized via svd_flip (largest-magnitude component positive)
  const vectors = order.map((idx) => {
    const vec = Array.from({ length: n }, (_, row) => V[row][idx]);
    let maxAbs = -1;
    let maxSign = 1;
    for (let f = 0; f < n; f++) {
      const av = Math.abs(vec[f]);
      if (av > maxAbs) {
        maxAbs = av;
        maxSign = vec[f] < 0 ? -1 : 1;
      }
    }
    if (maxSign < 0) {
      for (let f = 0; f < n; f++) vec[f] = -vec[f];
    }
    return vec;
  });
  return { values, vectors };
}

/** Compute PCA directly on an already-standardized n x d feature matrix. */
export function computePcaFromMatrix(
  data: Float64Array,
  n: number,
  d: number,
  components: number,
): {
  embedding: Float32Array[];
  explainedVarianceRatio: number[];
  loadings: number[][];
} {
  const k = Math.min(components, d);
  // Covariance matrix C = X^T X / (n - 1)
  const cov = Array.from({ length: d }, () => new Float64Array(d));
  const denom = Math.max(1, n - 1);
  for (let i = 0; i < n; i++) {
    const off = i * d;
    for (let a = 0; a < d; a++) {
      const xa = data[off + a];
      for (let b = a; b < d; b++) {
        cov[a][b] += xa * data[off + b];
      }
    }
  }
  for (let a = 0; a < d; a++) {
    for (let b = a; b < d; b++) {
      cov[a][b] /= denom;
      cov[b][a] = cov[a][b];
    }
  }

  const { values, vectors } = jacobiEigenSymmetric(cov, d);
  const totalVar = values.reduce((acc, v) => acc + v, 0) || 1;
  const explainedVarianceRatio = values.slice(0, k).map((v) => v / totalVar);
  const loadings = vectors.slice(0, k);

  const embedding = Array.from({ length: k }, () => new Float32Array(n));
  for (let i = 0; i < n; i++) {
    const off = i * d;
    for (let c = 0; c < k; c++) {
      const vec = loadings[c];
      let s = 0;
      for (let j = 0; j < d; j++) s += data[off + j] * vec[j];
      embedding[c][i] = s;
    }
  }

  return { embedding, explainedVarianceRatio, loadings };
}

/**
 * Exact Principal Component Analysis (PCA) via standardized covariance + Jacobi eigendecomposition.
 */
export function runPca(
  dataset: FcsDataset,
  options: {
    channels?: string[];
    components?: number;
    maxEvents?: number;
    mask?: Uint8Array | null;
    seed?: number;
    transforms?: Record<string, TransformSpec>;
    scale?: boolean;
  } = {},
): DimRedResult {
  const indices = subsampleIndices(dataset.eventCount, options.maxEvents ?? 5000, {
    mask: options.mask,
    seed: options.seed ?? 42,
  });
  const n = indices.length;
  const { data, d, resolvedChannels } = buildFeatureMatrix(
    dataset,
    options.channels ?? [],
    indices,
    options.transforms,
    options.scale ?? true,
  );
  if (n === 0) {
    const k = Math.min(options.components ?? 2, d);
    return {
      method: 'pca',
      channels: resolvedChannels,
      sampleIndices: indices,
      embedding: Array.from({ length: k }, () => new Float32Array(0)),
      explainedVarianceRatio: new Array<number>(k).fill(0),
      loadings: [],
    };
  }
  const { embedding, explainedVarianceRatio, loadings } = computePcaFromMatrix(
    data,
    n,
    d,
    options.components ?? 2,
  );

  return {
    method: 'pca',
    channels: resolvedChannels,
    sampleIndices: indices,
    embedding,
    explainedVarianceRatio,
    loadings,
  };
}

/**
 * Fit standard UMAP curve parameters (a, b) such that 1 / (1 + a * x^(2b)) approximates
 * psi(x) = 1 for x <= minDist else exp(-(x - minDist) / spread).
 */
export function findUmapAbParams(spread = 1.0, minDist = 0.1): [number, number] {
  const s = Math.max(0.05, spread);
  const md = Math.max(1e-4, Math.min(s * 0.99, minDist));
  const m = 300;
  const xs = new Float64Array(m);
  const ys = new Float64Array(m);
  const step = (3 * s) / m;
  for (let i = 0; i < m; i++) {
    const x = (i + 0.5) * step;
    xs[i] = x;
    ys[i] = x <= md ? 1.0 : Math.exp(-(x - md) / s);
  }

  let a = 1.5;
  let b = 0.9;
  let lambda = 1e-3;

  const evalLoss = (aa: number, bb: number): number => {
    let loss = 0;
    for (let i = 0; i < m; i++) {
      const pred = 1 / (1 + aa * Math.pow(xs[i], 2 * bb));
      const r = ys[i] - pred;
      loss += r * r;
    }
    return loss;
  };

  let curLoss = evalLoss(a, b);
  for (let iter = 0; iter < 50; iter++) {
    let h00 = 0;
    let h01 = 0;
    let h11 = 0;
    let g0 = 0;
    let g1 = 0;

    for (let i = 0; i < m; i++) {
      const x = xs[i];
      const u = Math.pow(x, 2 * b);
      const f = 1 / (1 + a * u);
      const r = ys[i] - f;
      const ja = -f * f * u;
      const jb = -f * f * a * u * 2 * Math.log(x);
      h00 += ja * ja;
      h01 += ja * jb;
      h11 += jb * jb;
      g0 += ja * r;
      g1 += jb * r;
    }

    const d00 = h00 + lambda;
    const d11 = h11 + lambda;
    const det = d00 * d11 - h01 * h01;
    if (Math.abs(det) < 1e-18) break;
    const da = (d11 * g0 - h01 * g1) / det;
    const db = (-h01 * g0 + d00 * g1) / det;

    const candA = Math.max(0.01, Math.min(100, a + da));
    const candB = Math.max(0.1, Math.min(5.0, b + db));
    const candLoss = evalLoss(candA, candB);
    if (candLoss < curLoss) {
      const improved = curLoss - candLoss;
      a = candA;
      b = candB;
      curLoss = candLoss;
      lambda = Math.max(1e-7, lambda * 0.5);
      if (improved < 1e-12) break;
    } else {
      lambda *= 5;
    }
  }

  return [a, b];
}

function clampNeighborCount(nNeighbors: number | undefined, n: number): number {
  const raw = nNeighbors ?? 15;
  const target = Number.isNaN(raw) ? 15 : Math.floor(raw);
  return Math.max(1, Math.min(target, n - 1));
}

export interface KnnGraph {
  /** Row-major n x k neighbor indices, each row sorted by ascending (distance, index) */
  knnIdx: Int32Array;
  /** Row-major n x k Euclidean distances aligned to knnIdx */
  knnDist: Float32Array;
}

/** Largest event count for which the kNN graph is computed by exhaustive O(n^2) search. */
export const KNN_EXACT_MAX_EVENTS = 512;

/**
 * k-nearest-neighbor graph (Euclidean) for UMAP & Leiden: exact for n <= 512 (or n <= 20k), seeded
 * NN-Descent above.
 * Fully deterministic for identical (data, k, seed).
 */
export function computeKnnGraph(
  data: Float64Array,
  n: number,
  d: number,
  k: number,
  seed = 42,
): KnnGraph {
  return n <= KNN_EXACT_MAX_EVENTS
    ? computeExactKnnGraph(data, n, d, k)
    : computeNnDescentKnnGraph(data, n, d, k, seed);
}

/** Exact brute-force k-nearest neighbors; ties resolve to the lowest event index. */
export function computeExactKnnGraph(
  data: Float64Array,
  n: number,
  d: number,
  k: number,
): KnnGraph {
  if (n <= 1) {
    return { knnIdx: new Int32Array(0), knnDist: new Float32Array(0) };
  }
  const kk = Math.max(1, Math.min(Math.floor(k), n - 1));
  const knnIdx = new Int32Array(n * kk);
  const knnDist = new Float32Array(n * kk);
  const bestD = new Float64Array(kk);
  const bestI = new Int32Array(kk);

  for (let i = 0; i < n; i++) {
    bestD.fill(Infinity);
    bestI.fill(-1);
    const offI = i * d;

    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const offJ = j * d;
      let distSq = 0;
      for (let f = 0; f < d; f++) {
        const diff = data[offI + f] - data[offJ + f];
        distSq += diff * diff;
      }
      if (distSq < bestD[kk - 1]) {
        // Insert into sorted top-k
        let pos = kk - 1;
        while (pos > 0 && distSq < bestD[pos - 1]) {
          bestD[pos] = bestD[pos - 1];
          bestI[pos] = bestI[pos - 1];
          pos--;
        }
        bestD[pos] = distSq;
        bestI[pos] = j;
      }
    }

    const rowOff = i * kk;
    for (let m = 0; m < kk; m++) {
      knnIdx[rowOff + m] = bestI[m];
      knnDist[rowOff + m] = Math.sqrt(Math.max(0, bestD[m]));
    }
  }

  return { knnIdx, knnDist };
}

/**
 * Approximate kNN via seeded NN-Descent (Dong et al., WWW 2011) with random-projection-tree initialization.
 * 1. A small forest of balanced RP trees seeds every row with all-pairs neighbors from its own leaves
 * 2. Local joins between sampled new/old forward + reverse neighbors refine all rows until convergence.
 * Neighbor rows are totally ordered by (distance, index), so ties never depend on discovery order.
 */
function computeNnDescentKnnGraph(
  data: Float64Array,
  n: number,
  d: number,
  k: number,
  seed: number,
): KnnGraph {
  const kOut = Math.max(1, Math.min(Math.floor(k), n - 1));
  // Very short rows converge poorly, so refine at least 10 neighbors and emit the closest kOut
  const kk = Math.min(n - 1, Math.max(10, kOut));
  // Balanced halving keeps every leaf >= kk + 1 events, so the first tree already fills every row
  const leafMax = Math.max(30, 2 * (kk + 1));
  // When k is large relative to n, exhaustive search is both exact and faster than local joins
  if (n <= Math.max(leafMax, 20 * kOut)) return computeExactKnnGraph(data, n, d, k);

  const rng = new SeededRng(seed + 9176);
  const rowIdx = new Int32Array(n * kk).fill(-1);
  const rowDist = new Float64Array(n * kk).fill(Infinity);
  const rowNew = new Uint8Array(n * kk);

  const distSqBetween = (a: number, b: number): number => {
    const offA = a * d;
    const offB = b * d;
    let sum = 0;
    for (let f = 0; f < d; f++) {
      const diff = data[offA + f] - data[offB + f];
      sum += diff * diff;
    }
    return sum;
  };

  const insert = (i: number, j: number, dist: number): number => {
    const off = i * kk;
    const last = off + kk - 1;
    if (dist > rowDist[last] || (dist === rowDist[last] && j >= rowIdx[last])) return 0;
    let pos = last;
    while (
      pos > off &&
      (dist < rowDist[pos - 1] || (dist === rowDist[pos - 1] && j < rowIdx[pos - 1]))
    ) {
      pos--;
    }
    // Rows are strictly ordered by (distance, index), so an existing copy of j can only sit just before pos
    if (pos > off && rowIdx[pos - 1] === j) return 0;
    for (let m = last; m > pos; m--) {
      rowDist[m] = rowDist[m - 1];
      rowIdx[m] = rowIdx[m - 1];
      rowNew[m] = rowNew[m - 1];
    }
    rowDist[pos] = dist;
    rowIdx[pos] = j;
    rowNew[pos] = 1;
    return 1;
  };

  // Phase 1: random-projection forest
  const treeCount = Math.min(12, 4 + Math.round(Math.sqrt(n) / 25));
  const perm = new Int32Array(n);
  const proj = new Float64Array(n);
  const dir = new Float64Array(d);
  const before = (a: number, b: number): boolean =>
    proj[a] < proj[b] || (proj[a] === proj[b] && a < b);

  /** Hoare quickselect placing the (mid - lo) smallest (projection, index) keys in perm[lo, mid). */
  const partitionAt = (lo: number, hi: number, mid: number): void => {
    let left = lo;
    let right = hi - 1;
    while (left < right) {
      const pivot = perm[(left + right) >>> 1];
      let a = left;
      let b = right;
      while (a <= b) {
        while (before(perm[a], pivot)) a++;
        while (before(pivot, perm[b])) b--;
        if (a <= b) {
          const tmp = perm[a];
          perm[a] = perm[b];
          perm[b] = tmp;
          a++;
          b--;
        }
      }
      if (mid <= b) right = b;
      else if (mid >= a) left = a;
      else break;
    }
  };

  for (let tree = 0; tree < treeCount; tree++) {
    for (let i = 0; i < n; i++) perm[i] = i;
    const stack: Array<[number, number]> = [[0, n]];
    while (stack.length > 0) {
      const [lo, hi] = stack.pop()!;
      const size = hi - lo;
      if (size <= leafMax) {
        for (let x = lo; x < hi; x++) {
          const a = perm[x];
          for (let y = x + 1; y < hi; y++) {
            const b = perm[y];
            const dist = distSqBetween(a, b);
            insert(a, b, dist);
            insert(b, a, dist);
          }
        }
        continue;
      }
      // Split along the axis between two random events (random direction if they coincide)
      const a = perm[lo + Math.floor(rng.next() * size)];
      const b = perm[lo + Math.floor(rng.next() * size)];
      let norm = 0;
      for (let f = 0; f < d; f++) {
        dir[f] = data[a * d + f] - data[b * d + f];
        norm += dir[f] * dir[f];
      }
      if (!(norm > 0)) {
        for (let f = 0; f < d; f++) dir[f] = rng.normal();
      }
      for (let x = lo; x < hi; x++) {
        const id = perm[x];
        const off = id * d;
        let p = 0;
        for (let f = 0; f < d; f++) p += data[off + f] * dir[f];
        proj[id] = p;
      }
      // Median split stays balanced even when many events are identical
      const mid = lo + (size >>> 1);
      partitionAt(lo, hi, mid);
      stack.push([mid, hi], [lo, mid]);
    }
  }

  // Phase 2: NN-Descent local joins over sampled new/old candidates
  const maxCand = Math.max(12, Math.min(50, kk));
  const newCand = new Int32Array(n * maxCand);
  const oldCand = new Int32Array(n * maxCand);
  const newLen = new Int32Array(n);
  const oldLen = new Int32Array(n);
  const newSeen = new Int32Array(n);
  const oldSeen = new Int32Array(n);

  /** Uniform reservoir sampling of up to maxCand distinct candidates per event. */
  const offer = (
    cand: Int32Array,
    len: Int32Array,
    seen: Int32Array,
    i: number,
    j: number,
  ): void => {
    const off = i * maxCand;
    const count = len[i];
    for (let c = 0; c < count; c++) if (cand[off + c] === j) return;
    seen[i]++;
    if (count < maxCand) {
      cand[off + count] = j;
      len[i] = count + 1;
    } else {
      const slot = Math.floor(rng.next() * seen[i]);
      if (slot < maxCand) cand[off + slot] = j;
    }
  };

  const maxIters = Math.max(5, Math.round(Math.log2(n)));
  const stopBelow = 0.001 * n * kk;
  for (let iter = 0; iter < maxIters; iter++) {
    newLen.fill(0);
    oldLen.fill(0);
    newSeen.fill(0);
    oldSeen.fill(0);
    for (let i = 0; i < n; i++) {
      for (let m = i * kk; m < (i + 1) * kk; m++) {
        const j = rowIdx[m];
        if (rowNew[m]) {
          offer(newCand, newLen, newSeen, i, j);
          offer(newCand, newLen, newSeen, j, i);
        } else {
          offer(oldCand, oldLen, oldSeen, i, j);
          offer(oldCand, oldLen, oldSeen, j, i);
        }
      }
    }
    // Only neighbors that were actually sampled into this round's join become "old"
    for (let i = 0; i < n; i++) {
      const candOff = i * maxCand;
      for (let m = i * kk; m < (i + 1) * kk; m++) {
        if (!rowNew[m]) continue;
        for (let c = 0; c < newLen[i]; c++) {
          if (newCand[candOff + c] === rowIdx[m]) {
            rowNew[m] = 0;
            break;
          }
        }
      }
    }

    let updates = 0;
    for (let i = 0; i < n; i++) {
      const off = i * maxCand;
      for (let x = 0; x < newLen[i]; x++) {
        const a = newCand[off + x];
        for (let y = x + 1; y < newLen[i]; y++) {
          const b = newCand[off + y];
          const dist = distSqBetween(a, b);
          updates += insert(a, b, dist) + insert(b, a, dist);
        }
        for (let y = 0; y < oldLen[i]; y++) {
          const b = oldCand[off + y];
          if (a === b) continue;
          const dist = distSqBetween(a, b);
          updates += insert(a, b, dist) + insert(b, a, dist);
        }
      }
    }
    if (updates <= stopBelow) break;
  }

  const knnIdx = new Int32Array(n * kOut);
  const knnDist = new Float32Array(n * kOut);
  for (let i = 0; i < n; i++) {
    for (let m = 0; m < kOut; m++) {
      knnIdx[i * kOut + m] = rowIdx[i * kk + m];
      knnDist[i * kOut + m] = Math.sqrt(rowDist[i * kk + m]);
    }
  }
  return { knnIdx, knnDist };
}

/**
 * Pure-TypeScript deterministic UMAP:
 * 1. Standardized features + PCA initialization (deterministic spectral-like layout)
 * 2. Smooth kNN distances -> fuzzy simplicial set union graph
 * 3. Attractive + negative-sampling repulsive SGD optimization -> 2D Float32Array embedding.
 */
export function runUmap(
  dataset: FcsDataset,
  options: {
    channels?: string[];
    maxEvents?: number;
    nNeighbors?: number;
    nEpochs?: number;
    minDist?: number;
    mask?: Uint8Array | null;
    seed?: number;
    transforms?: Record<string, TransformSpec>;
    scale?: boolean;
  } = {},
): DimRedResult {
  const seed = options.seed ?? 42;
  const maxEvents = options.maxEvents ?? 1500;
  const indices = subsampleIndices(dataset.eventCount, maxEvents, {
    mask: options.mask,
    seed,
  });
  const n = indices.length;
  const { data, d, resolvedChannels } = buildFeatureMatrix(
    dataset,
    options.channels ?? [],
    indices,
    options.transforms,
    options.scale ?? true,
  );

  return {
    method: 'umap',
    channels: resolvedChannels,
    sampleIndices: indices,
    embedding: computeUmapFromMatrix(data, n, d, { ...options, seed }),
  };
}

/** Compute the 2D UMAP embedding directly on an already-standardized n x d feature matrix. */
export function computeUmapFromMatrix(
  data: Float64Array,
  n: number,
  d: number,
  options: { nNeighbors?: number; nEpochs?: number; minDist?: number; seed?: number } = {},
): Float32Array[] {
  const seed = options.seed ?? 42;
  if (n <= 3) return [new Float32Array(n), new Float32Array(n)];

  const k = clampNeighborCount(options.nNeighbors, n);
  const { knnIdx, knnDist } = computeKnnGraph(data, n, d, k, seed);

  // Smooth kNN distance sigma via binary search for target perplexity log2(k)
  const target = Math.log2(k);
  const edgeHead: number[] = [];
  const edgeTail: number[] = [];
  const edgeWeight: number[] = [];

  for (let i = 0; i < n; i++) {
    const off = i * k;
    // Set rho to smallest strictly positive neighbor distance so duplicate events do not collapse rho to 0
    let rho = 0;
    let distSum = 0;
    let distCnt = 0;
    for (let m = 0; m < k; m++) {
      const dVal = knnDist[off + m];
      if (Number.isFinite(dVal)) {
        distSum += dVal;
        distCnt++;
        if (rho === 0 && dVal > 1e-9) rho = dVal;
      }
    }
    const meanDist = distCnt > 0 ? distSum / distCnt : 1;
    let lo = 1e-4;
    let hi = 1000;
    let sigma = 1.0;
    for (let iter = 0; iter < 24; iter++) {
      sigma = 0.5 * (lo + hi);
      let sum = 0;
      for (let m = 0; m < k; m++) {
        const j = knnIdx[off + m];
        if (j < 0 || j >= n) continue;
        const dVal = knnDist[off + m];
        if (!Number.isFinite(dVal)) continue;
        const dist = dVal - rho;
        sum += dist <= 0 ? 1 : Math.exp(-dist / sigma);
      }
      if (sum > target) hi = sigma;
      else lo = sigma;
    }
    const minSigma = 1e-3 * Math.max(1e-3, meanDist);
    if (sigma < minSigma) sigma = minSigma;

    for (let m = 0; m < k; m++) {
      const j = knnIdx[off + m];
      if (j < 0 || j >= n) continue;
      const dVal = knnDist[off + m];
      if (!Number.isFinite(dVal)) continue;
      const dist = dVal - rho;
      const w = dist <= 0 ? 1 : Math.exp(-dist / Math.max(1e-6, sigma));
      if (Number.isFinite(w) && w > 0.05) {
        edgeHead.push(i);
        edgeTail.push(j);
        edgeWeight.push(w);
      }
    }
  }

  // Symmetrize fuzzy union w_sym = w_ij + w_ji - w_ij * w_ji
  const edgeMap = new Map<number, number>();
  for (let e = 0; e < edgeHead.length; e++) {
    const a = Math.min(edgeHead[e], edgeTail[e]);
    const b = Math.max(edgeHead[e], edgeTail[e]);
    const key = a * n + b;
    const prev = edgeMap.get(key) ?? 0;
    edgeMap.set(key, prev + edgeWeight[e] - prev * edgeWeight[e]);
  }

  const symA: number[] = [];
  const symB: number[] = [];
  const symW: number[] = [];
  for (const [key, w] of edgeMap) {
    const a = Math.floor(key / n);
    const b = key - a * n;
    symA.push(a);
    symB.push(b);
    symW.push(w);
  }

  // Deterministic initialization directly from the already-built subsampled feature matrix (no redundant dataset transform!)
  const pcaInit = computePcaFromMatrix(data, n, d, Math.min(2, d));
  const xEmb = Float32Array.from(pcaInit.embedding[0]);
  const yEmb =
    pcaInit.embedding.length > 1
      ? Float32Array.from(pcaInit.embedding[1])
      : new Float32Array(n);

  // Normalize initial embedding to [-5, 5]
  let maxAbs = 1e-6;
  for (let i = 0; i < n; i++) {
    maxAbs = Math.max(maxAbs, Math.abs(xEmb[i]), Math.abs(yEmb[i]));
  }
  const initScale = 5 / maxAbs;
  for (let i = 0; i < n; i++) {
    xEmb[i] *= initScale;
    yEmb[i] *= initScale;
  }

  // Fit UMAP attraction/repulsion curve parameters (a, b) honoring minDist
  const [aParam, bParam] = findUmapAbParams(1.0, options.minDist ?? 0.1);
  const nEpochs = Math.max(1, Math.floor(Number.isFinite(options.nEpochs) ? options.nEpochs! : 120));
  const negSamples = 5;
  const rng = new SeededRng(seed + 1337);
  const edgeOrder = Int32Array.from({ length: symA.length }, (_, idx) => idx);

  const clampGrad = (g: number) => (g > 4 ? 4 : g < -4 ? -4 : g);
  const applyRepulsion = (u: number, stepAlpha: number) => {
    for (let ns = 0; ns < negSamples; ns++) {
      const kIdx = Math.floor(rng.next() * n);
      if (kIdx === u) continue;
      const rdx = xEmb[u] - xEmb[kIdx];
      const rdy = yEmb[u] - yEmb[kIdx];
      const rDistSq = rdx * rdx + rdy * rdy + 1e-4;
      const repCoeff = (2 * bParam) / ((0.001 + rDistSq) * (1 + aParam * Math.pow(rDistSq, bParam)));
      xEmb[u] += clampGrad(repCoeff * rdx) * stepAlpha;
      yEmb[u] += clampGrad(repCoeff * rdy) * stepAlpha;
    }
  };

  for (let epoch = 0; epoch < nEpochs; epoch++) {
    const alpha = 1.0 * (1 - epoch / nEpochs);
    // Shuffle undirected edge traversal order each epoch to eliminate index-order bias
    for (let idx = edgeOrder.length - 1; idx > 0; idx--) {
      const swap = Math.floor(rng.next() * (idx + 1));
      const tmp = edgeOrder[idx];
      edgeOrder[idx] = edgeOrder[swap];
      edgeOrder[swap] = tmp;
    }
    const halfAlpha = 0.5 * alpha;
    for (let eo = 0; eo < edgeOrder.length; eo++) {
      const e = edgeOrder[eo];
      if (rng.next() > symW[e]) continue;
      const i = symA[e];
      const j = symB[e];
      const dx = xEmb[i] - xEmb[j];
      const dy = yEmb[i] - yEmb[j];
      const distSq = dx * dx + dy * dy + 1e-4;
      const gradCoeff =
        (-2 * aParam * bParam * Math.pow(distSq, bParam - 1)) /
        (1 + aParam * Math.pow(distSq, bParam));
      const gx = clampGrad(gradCoeff * dx) * alpha;
      const gy = clampGrad(gradCoeff * dy) * alpha;
      xEmb[i] += gx;
      yEmb[i] += gy;
      xEmb[j] -= gx;
      yEmb[j] -= gy;

      // Symmetric negative-sampling repulsion on BOTH endpoints (prevents Time/index-order splitting!)
      applyRepulsion(i, halfAlpha);
      applyRepulsion(j, halfAlpha);
    }
  }

  return [xEmb, yEmb];
}

/** Build cluster x marker median & column-z-scored expression heatmaps. */
export function buildClusterHeatmap(
  rawTransformed: Float32Array[],
  clusterIds: Int32Array,
  clusterCount: number,
): {
  clusterSizes: number[];
  heatmapMedians: number[][];
  heatmapZScores: number[][];
} {
  const n = clusterIds.length;
  const d = rawTransformed.length;
  const clusterSizes = new Array<number>(clusterCount).fill(0);
  const members: number[][] = Array.from({ length: clusterCount }, () => []);

  for (let i = 0; i < n; i++) {
    const c = clusterIds[i];
    if (c >= 0 && c < clusterCount) {
      clusterSizes[c]++;
      members[c].push(i);
    }
  }

  const heatmapMedians: number[][] = Array.from({ length: clusterCount }, () =>
    new Array<number>(d).fill(0),
  );

  for (let c = 0; c < clusterCount; c++) {
    const idxs = members[c];
    if (idxs.length === 0) continue;
    for (let j = 0; j < d; j++) {
      const col = rawTransformed[j];
      const finiteVals: number[] = [];
      for (let u = 0; u < idxs.length; u++) {
        const v = col[idxs[u]];
        if (Number.isFinite(v)) finiteVals.push(v);
      }
      if (finiteVals.length === 0) continue;
      finiteVals.sort((a, b) => a - b);
      const mid = finiteVals.length >>> 1;
      heatmapMedians[c][j] =
        finiteVals.length % 2 === 1
          ? finiteVals[mid]
          : 0.5 * (finiteVals[mid - 1] + finiteVals[mid]);
    }
  }

  // Z-score each marker column across non-empty clusters only
  const heatmapZScores: number[][] = Array.from({ length: clusterCount }, () =>
    new Array<number>(d).fill(0),
  );
  for (let j = 0; j < d; j++) {
    let mean = 0;
    let activeCount = 0;
    for (let c = 0; c < clusterCount; c++) {
      if (clusterSizes[c] === 0) continue;
      mean += heatmapMedians[c][j];
      activeCount++;
    }
    if (activeCount === 0) continue;
    mean /= activeCount;
    let varSum = 0;
    for (let c = 0; c < clusterCount; c++) {
      if (clusterSizes[c] === 0) continue;
      const diff = heatmapMedians[c][j] - mean;
      varSum += diff * diff;
    }
    const sd = Math.sqrt(varSum / activeCount);
    for (let c = 0; c < clusterCount; c++) {
      if (clusterSizes[c] === 0) {
        heatmapZScores[c][j] = 0;
      } else {
        heatmapZScores[c][j] = sd > 1e-9 ? (heatmapMedians[c][j] - mean) / sd : 0;
      }
    }
  }

  return { clusterSizes, heatmapMedians, heatmapZScores };
}

/** Multi-restart deterministic k-means++ clustering returning lowest-SSE labels and centroids. */
function kmeansPlusPlus(
  vecs: Float64Array,
  m: number,
  d: number,
  k: number,
  rng: SeededRng,
  restarts = 3,
): { labels: Int32Array; centers: Float64Array } {
  const kk = Math.max(1, Math.min(k, m));
  let bestLabels = new Int32Array(m);
  let bestCenters = new Float64Array(kk * d);
  let bestSse = Infinity;

  const runCount = m <= kk ? 1 : Math.max(1, restarts);
  for (let run = 0; run < runCount; run++) {
    const centers = new Float64Array(kk * d);
    const first = Math.floor(rng.next() * m);
    for (let f = 0; f < d; f++) centers[f] = vecs[first * d + f];

    const minDistSq = new Float64Array(m).fill(Infinity);
    for (let c = 1; c < kk; c++) {
      let total = 0;
      for (let i = 0; i < m; i++) {
        let dist = 0;
        const offI = i * d;
        const offC = (c - 1) * d;
        for (let f = 0; f < d; f++) {
          const diff = vecs[offI + f] - centers[offC + f];
          dist += diff * diff;
        }
        if (dist < minDistSq[i]) minDistSq[i] = dist;
        total += minDistSq[i];
      }
      let chosen = c % m;
      if (total > 0) {
        let r = rng.next() * total;
        chosen = m - 1;
        for (let i = 0; i < m; i++) {
          r -= minDistSq[i];
          if (r <= 0) {
            chosen = i;
            break;
          }
        }
      }
      for (let f = 0; f < d; f++) centers[c * d + f] = vecs[chosen * d + f];
    }

    const labels = new Int32Array(m);
    let sse = Infinity;
    for (let iter = 0; iter < 40; iter++) {
      let changed = false;
      sse = 0;
      const sums = new Float64Array(kk * d);
      const counts = new Int32Array(kk);

      for (let i = 0; i < m; i++) {
        const offI = i * d;
        let best = 0;
        let bestD = Infinity;
        for (let c = 0; c < kk; c++) {
          const offC = c * d;
          let dist = 0;
          for (let f = 0; f < d; f++) {
            const diff = vecs[offI + f] - centers[offC + f];
            dist += diff * diff;
          }
          if (dist < bestD) {
            bestD = dist;
            best = c;
          }
        }
        sse += bestD;
        if (labels[i] !== best) {
          labels[i] = best;
          changed = true;
        }
        counts[best]++;
        const offS = best * d;
        for (let f = 0; f < d; f++) sums[offS + f] += vecs[offI + f];
      }

      for (let c = 0; c < kk; c++) {
        if (counts[c] > 0) {
          const offC = c * d;
          for (let f = 0; f < d; f++) centers[offC + f] = sums[offC + f] / counts[c];
        }
      }
      if (!changed) break;
    }

    if (sse < bestSse) {
      bestSse = sse;
      bestLabels = labels;
      bestCenters = centers;
    }
  }

  return { labels: bestLabels, centers: bestCenters };
}

/**
 * FlowSOM Clustering: 2D Self-Organizing Map (SOM) codebook grid + k-means++ metaclustering
 * returning cluster IDs and cluster x marker expression heatmaps.
 */
export function runFlowSom(
  dataset: FcsDataset,
  options: {
    channels?: string[];
    gridSize?: number;
    metaClusters?: number;
    maxEvents?: number;
    mask?: Uint8Array | null;
    seed?: number;
    transforms?: Record<string, TransformSpec>;
    scale?: boolean;
  } = {},
): ClusterResult {
  const seed = options.seed ?? 42;
  const indices = subsampleIndices(dataset.eventCount, options.maxEvents ?? 4000, {
    mask: options.mask,
    seed,
  });
  const n = indices.length;
  const { data, rawTransformed, d, resolvedChannels } = buildFeatureMatrix(
    dataset,
    options.channels ?? [],
    indices,
    options.transforms,
    options.scale ?? true,
  );

  if (n === 0) {
    return {
      method: 'flowsom',
      channels: resolvedChannels,
      sampleIndices: indices,
      clusterIds: new Int32Array(0),
      clusterCount: 0,
      clusterSizes: [],
      heatmapMedians: [],
      heatmapZScores: [],
    };
  }

  const { clusterIds, metaClusterCount } = trainFlowSomFromMatrix(data, n, d, { ...options, seed });
  const { clusterSizes, heatmapMedians, heatmapZScores } = buildClusterHeatmap(
    rawTransformed,
    clusterIds,
    metaClusterCount,
  );

  return {
    method: 'flowsom',
    channels: resolvedChannels,
    sampleIndices: indices,
    clusterIds,
    clusterCount: metaClusterCount,
    clusterSizes,
    heatmapMedians,
    heatmapZScores,
  };
}

/** Index of the SOM node nearest to the event at data[offset, offset + d); ties resolve to the lowest node. */
export function nearestSomNode(
  data: Float64Array,
  offset: number,
  codebook: Float64Array,
  numNodes: number,
  d: number,
): number {
  let bmu = 0;
  let bestDist = Infinity;
  for (let u = 0; u < numNodes; u++) {
    const offU = u * d;
    let dist = 0;
    for (let f = 0; f < d; f++) {
      const diff = data[offset + f] - codebook[offU + f];
      dist += diff * diff;
    }
    if (dist < bestDist) {
      bestDist = dist;
      bmu = u;
    }
  }
  return bmu;
}

/** Train a FlowSOM grid + metaclusters directly on an already-standardized n x d feature matrix (n >= 1). */
export function trainFlowSomFromMatrix(
  data: Float64Array,
  n: number,
  d: number,
  options: { gridSize?: number; metaClusters?: number; seed?: number } = {},
): {
  gridSize: number;
  metaClusterCount: number;
  /** Row-major (gridSize^2) x d node weights in the feature space of `data` */
  codebook: Float64Array;
  nodeToMetaCluster: Int32Array;
  clusterIds: Int32Array;
} {
  const rng = new SeededRng(options.seed ?? 42);
  const rawGrid = options.gridSize ?? 8;
  const gridSize = Math.max(1, Math.min(32, Math.floor(Number.isFinite(rawGrid) && rawGrid > 0 ? rawGrid : 8)));
  const numNodes = gridSize * gridSize;
  const rawMeta = options.metaClusters ?? 8;
  const requestedMeta = Math.floor(Number.isFinite(rawMeta) && rawMeta > 0 ? rawMeta : 8);
  const metaK = Math.max(1, Math.min(requestedMeta, numNodes, n));

  // Initialize SOM codebook vectors from deterministic sample points
  const codebook = new Float64Array(numNodes * d);
  for (let u = 0; u < numNodes; u++) {
    const src = Math.floor(rng.next() * n);
    for (let f = 0; f < d; f++) codebook[u * d + f] = data[src * d + f];
  }

  // Train 2D rectangular SOM grid with shuffled event order per epoch (eliminates acquisition-order recency bias)
  const epochs = 6;
  const totalSteps = epochs * n;
  const initRadius = gridSize / 2;
  const trainOrder = Int32Array.from({ length: n }, (_, i) => i);

  for (let epoch = 0; epoch < epochs; epoch++) {
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(rng.next() * (i + 1));
      const tmp = trainOrder[i];
      trainOrder[i] = trainOrder[j];
      trainOrder[j] = tmp;
    }

    for (let stepIdx = 0; stepIdx < n; stepIdx++) {
      const i = trainOrder[stepIdx];
      const step = epoch * n + stepIdx;
      const frac = step / Math.max(1, totalSteps);
      const lr = 0.05 * (1 - frac) + 0.005;
      const radius = Math.max(0.6, initRadius * (1 - frac));
      const rad2 = 2 * radius * radius;

      // Find Best Matching Unit (BMU)
      const offI = i * d;
      const bmu = nearestSomNode(data, offI, codebook, numNodes, d);

      const bmuX = bmu % gridSize;
      const bmuY = Math.floor(bmu / gridSize);

      // Update neighborhood nodes
      for (let u = 0; u < numNodes; u++) {
        const ux = u % gridSize;
        const uy = Math.floor(u / gridSize);
        const gridDistSq = (ux - bmuX) ** 2 + (uy - bmuY) ** 2;
        if (gridDistSq > radius * radius * 4) continue;
        const infl = lr * Math.exp(-gridDistSq / rad2);
        const offU = u * d;
        for (let f = 0; f < d; f++) {
          codebook[offU + f] += infl * (data[offI + f] - codebook[offU + f]);
        }
      }
    }
  }

  // Assign each event to its trained BMU first so empty/dead SOM nodes never hijack metacluster centroids
  const eventBmu = new Int32Array(n);
  const nodeEventCounts = new Int32Array(numNodes);
  for (let i = 0; i < n; i++) {
    const bmu = nearestSomNode(data, i * d, codebook, numNodes, d);
    eventBmu[i] = bmu;
    nodeEventCounts[bmu]++;
  }

  const populatedNodes: number[] = [];
  for (let u = 0; u < numNodes; u++) {
    if (nodeEventCounts[u] > 0) populatedNodes.push(u);
  }

  const nodeMeta = new Int32Array(numNodes);
  const effectiveK = Math.max(1, Math.min(metaK, populatedNodes.length || numNodes));
  if (populatedNodes.length > 0) {
    const popCodebook = new Float64Array(populatedNodes.length * d);
    for (let p = 0; p < populatedNodes.length; p++) {
      const u = populatedNodes[p];
      for (let f = 0; f < d; f++) popCodebook[p * d + f] = codebook[u * d + f];
    }
    const { labels: popLabels } = kmeansPlusPlus(popCodebook, populatedNodes.length, d, effectiveK, rng, 3);
    for (let p = 0; p < populatedNodes.length; p++) {
      nodeMeta[populatedNodes[p]] = popLabels[p];
    }
    // Nodes without training events inherit the metacluster of their nearest populated node, so later
    // events projected onto them are never silently assigned to metacluster 0
    for (let u = 0; u < numNodes; u++) {
      if (nodeEventCounts[u] > 0) continue;
      const p = nearestSomNode(codebook, u * d, popCodebook, populatedNodes.length, d);
      nodeMeta[u] = popLabels[p];
    }
  }

  const clusterIds = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    clusterIds[i] = nodeMeta[eventBmu[i]];
  }

  return {
    gridSize,
    metaClusterCount: effectiveK,
    codebook,
    nodeToMetaCluster: nodeMeta,
    clusterIds,
  };
}

/**
 * Multi-level Leiden-style modularity community detection over a kNN similarity graph:
 * 1. Local modularity moving
 * 2. Connected-component refinement within each community (ensures no disconnected clusters)
 * 3. Super-node graph aggregation repeated across hierarchy levels until convergence.
 */
export function runLeidenClustering(
  dataset: FcsDataset,
  options: {
    channels?: string[];
    nNeighbors?: number;
    resolution?: number;
    maxEvents?: number;
    mask?: Uint8Array | null;
    seed?: number;
    transforms?: Record<string, TransformSpec>;
    scale?: boolean;
  } = {},
): ClusterResult {
  const seed = options.seed ?? 42;
  const indices = subsampleIndices(dataset.eventCount, options.maxEvents ?? 1500, {
    mask: options.mask,
    seed,
  });
  const n = indices.length;
  const { data, rawTransformed, d, resolvedChannels } = buildFeatureMatrix(
    dataset,
    options.channels ?? [],
    indices,
    options.transforms,
    options.scale ?? true,
  );

  const { clusterIds, clusterCount } = computeLeidenFromMatrix(data, n, d, { ...options, seed });
  const { clusterSizes, heatmapMedians, heatmapZScores } = buildClusterHeatmap(
    rawTransformed,
    clusterIds,
    clusterCount,
  );

  return {
    method: 'leiden',
    channels: resolvedChannels,
    sampleIndices: indices,
    clusterIds,
    clusterCount,
    clusterSizes,
    heatmapMedians,
    heatmapZScores,
  };
}

/** Run Leiden-style community detection directly on an already-standardized n x d feature matrix. */
export function computeLeidenFromMatrix(
  data: Float64Array,
  n: number,
  d: number,
  options: { nNeighbors?: number; resolution?: number; seed?: number } = {},
): { clusterIds: Int32Array; clusterCount: number } {
  const seed = options.seed ?? 42;
  if (n <= 1) return { clusterIds: new Int32Array(n), clusterCount: n };

  const k = clampNeighborCount(options.nNeighbors, n);
  const rawRes = options.resolution ?? 0.8;
  const resolution = Number.isFinite(rawRes) && rawRes >= 0 ? rawRes : 0.8;
  const { knnIdx, knnDist } = computeKnnGraph(data, n, d, k, seed);

  // Build undirected weighted adjacency list
  let curN = n;
  let curAdj: Array<Map<number, number>> = Array.from({ length: n }, () => new Map());
  let totalWeight2M = 0;

  for (let i = 0; i < n; i++) {
    const off = i * k;
    const scale = Math.max(1e-6, knnDist[off + Math.min(k - 1, 4)]);
    for (let m = 0; m < k; m++) {
      const j = knnIdx[off + m];
      if (j < 0 || j === i) continue;
      const w = Math.exp(-knnDist[off + m] / scale);
      curAdj[i].set(j, (curAdj[i].get(j) ?? 0) + w);
      curAdj[j].set(i, (curAdj[j].get(i) ?? 0) + w);
    }
  }
  let curDegree = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let deg = 0;
    for (const w of curAdj[i].values()) deg += w;
    curDegree[i] = deg;
    totalWeight2M += deg;
  }
  const inv2M = totalWeight2M > 0 ? 1 / totalWeight2M : 0;

  // Map each original event -> current super-node index
  const origToNode = Int32Array.from({ length: n }, (_, i) => i);
  const rng = new SeededRng(seed + 77);

  for (let level = 0; level < 6; level++) {
    // Phase 1: Local modularity moving on current graph
    const comm = new Int32Array(curN);
    const commTot = new Float64Array(curN);
    for (let i = 0; i < curN; i++) {
      comm[i] = i;
      commTot[i] = curDegree[i];
    }
    const order = Array.from({ length: curN }, (_, i) => i);
    let anyMove = false;

    for (let pass = 0; pass < 15; pass++) {
      for (let i = curN - 1; i > 0; i--) {
        const j = Math.floor(rng.next() * (i + 1));
        const tmp = order[i];
        order[i] = order[j];
        order[j] = tmp;
      }

      let moved = 0;
      for (const i of order) {
        const curC = comm[i];
        const ki = curDegree[i];
        commTot[curC] -= ki;

        const neighWeights = new Map<number, number>();
        neighWeights.set(curC, 0);
        for (const [j, w] of curAdj[i]) {
          if (j === i) continue; // self-loops are invariant across community moves
          const cj = comm[j];
          neighWeights.set(cj, (neighWeights.get(cj) ?? 0) + w);
        }

        let bestC = curC;
        let bestGain = -Infinity;
        for (const [c, wIn] of neighWeights) {
          const gain = wIn - resolution * ki * commTot[c] * inv2M;
          if (gain > bestGain + 1e-12) {
            bestGain = gain;
            bestC = c;
          }
        }

        comm[i] = bestC;
        commTot[bestC] += ki;
        if (bestC !== curC) {
          moved++;
          anyMove = true;
        }
      }
      if (moved <= Math.max(1, curN * 0.002)) break;
    }

    // Phase 2: Leiden connected-component refinement inside each community
    const refinedComm = new Int32Array(curN).fill(-1);
    let nextRefinedId = 0;
    const queue = new Int32Array(curN);
    for (let start = 0; start < curN; start++) {
      if (refinedComm[start] !== -1) continue;
      const targetC = comm[start];
      const rid = nextRefinedId++;
      refinedComm[start] = rid;
      let qHead = 0;
      let qTail = 0;
      queue[qTail++] = start;
      while (qHead < qTail) {
        const u = queue[qHead++];
        for (const [v, w] of curAdj[u]) {
          if (w > 0 && refinedComm[v] === -1 && comm[v] === targetC) {
            refinedComm[v] = rid;
            queue[qTail++] = v;
          }
        }
      }
    }

    // Project original event labels onto refined super-nodes
    for (let i = 0; i < n; i++) {
      origToNode[i] = refinedComm[origToNode[i]];
    }

    // Stop when aggregation cannot compress the graph further
    if (!anyMove || nextRefinedId >= curN || nextRefinedId <= 1) break;

    // Phase 3: Aggregate into coarsened super-node graph preserving total weight 2M
    const nextAdj: Array<Map<number, number>> = Array.from({ length: nextRefinedId }, () => new Map());
    const nextDegree = new Float64Array(nextRefinedId);
    for (let u = 0; u < curN; u++) {
      const cu = refinedComm[u];
      nextDegree[cu] += curDegree[u];
      for (const [v, w] of curAdj[u]) {
        const cv = refinedComm[v];
        nextAdj[cu].set(cv, (nextAdj[cu].get(cv) ?? 0) + w);
      }
    }
    curN = nextRefinedId;
    curAdj = nextAdj;
    curDegree = nextDegree;
  }

  // Relabel active communities to contiguous 0..C-1 sorted by descending size
  const counts = new Map<number, number>();
  for (let i = 0; i < n; i++) counts.set(origToNode[i], (counts.get(origToNode[i]) ?? 0) + 1);
  const sortedComms = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
  const remap = new Map(sortedComms.map((id, idx) => [id, idx]));
  const clusterIds = new Int32Array(n);
  for (let i = 0; i < n; i++) clusterIds[i] = remap.get(origToNode[i]) ?? 0;

  return { clusterIds, clusterCount: sortedComms.length };
}
