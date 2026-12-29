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
      // Exact proportional quota allocation (water-filling) with 1 <= quota[s] <= len[s] and sum(quota) == limit.
      // Never strips a single stratum down to 1 while leaving an identical twin untouched (R08-P1-4).
      const quotas = new Int32Array(entries.length);
      const locked = new Uint8Array(entries.length);
      let remainingBudget = limit;
      let remainingWeight = eligible.length;
      while (true) {
        let newlyLocked = false;
        for (let s = 0; s < entries.length; s++) {
          if (locked[s]) continue;
          const len = entries[s][1].length;
          const exact = remainingWeight > 0 ? (len / remainingWeight) * remainingBudget : 1;
          if (exact <= 1) {
            quotas[s] = 1;
            locked[s] = 1;
            remainingBudget -= 1;
            remainingWeight -= len;
            newlyLocked = true;
          } else if (exact >= len) {
            quotas[s] = len;
            locked[s] = 1;
            remainingBudget -= len;
            remainingWeight -= len;
            newlyLocked = true;
          }
        }
        if (!newlyLocked) break;
      }

      const remainders: Array<{ idx: number; rem: number; tie: number }> = [];
      let allocated = limit - remainingBudget;
      for (let s = 0; s < entries.length; s++) {
        if (locked[s]) continue;
        const len = entries[s][1].length;
        const exact = remainingWeight > 0 ? (len / remainingWeight) * remainingBudget : 1;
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
        // Round-robin 1-at-a-time trim across strata with quota > 1 (smallest remainder first)
        remainders.sort((a, b) => a.rem - b.rem || a.tie - b.tie);
        let excess = allocated - limit;
        let guard = 0;
        while (excess > 0 && guard < entries.length * 4) {
          let progressed = false;
          for (const r of remainders) {
            if (excess <= 0) break;
            if (quotas[r.idx] > 1) {
              quotas[r.idx]--;
              excess--;
              progressed = true;
            }
          }
          if (!progressed) break;
          guard++;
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

const DIMRED_AUTOFLUOR_OR_UNSTAINED_RE =
  /^(?:af|af[\s_-]*(?:a|h|w|index|signature|channel|unmixed)|af[\s_-]+[1-9]\d?|autofluor(?:escence)?(?:[\s_-]*(?:a|h|w|index|\d+))?|unstained(?:[\s_-]*(?:a|h|w|\d+))?)$/i;

function isExcludedTechnicalDimredChannel(
  ch: FcsDataset['channels'][number],
  modality: string,
): boolean {
  const name = ch.name.trim();
  const stain = ch.stain.trim();
  const combined = `${name} ${stain}`;
  if (ch.isScatterOrTime || DIMRED_EXCLUDE_META_RE.test(name)) return true;
  if (DIMRED_AUTOFLUOR_OR_UNSTAINED_RE.test(name) || DIMRED_AUTOFLUOR_OR_UNSTAINED_RE.test(stain)) {
    return true;
  }
  if (/(?:^|[^a-z0-9])(?:af[\s_-]*index|autofluor(?:escence)?)(?:$|[^a-z0-9])/i.test(combined)) {
    return true;
  }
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
 * Column indices used when no explicit channels are requested: every non-technical marker channel
 * (excluding autofluorescence/unstained detectors when biological stains are annotated),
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
  if (primary.length > 0) {
    // When a panel annotates biological stains ($PnS), drop empty/unstained detector channels
    // (e.g. Qdot 605-A with stain="" in 68983.fcs) while preserving synthetic panels where no channel has a stain.
    const stainedPrimary = primary.filter((i) => {
      const ch = dataset.channels[i];
      const stain = ch.stain.trim();
      return stain.length > 0 && stain.toLowerCase() !== ch.name.trim().toLowerCase();
    });
    if (stainedPrimary.length >= 2) return stainedPrimary;
    return primary;
  }
  return fallback;
}

/** Extract standardized (z-scored) or unscaled transformed feature matrix X[row * d + col] for selected indices.
 *  Drops rows containing any non-finite transformed value instead of mean-imputing them into phantom clusters. */
function buildFeatureMatrix(
  dataset: FcsDataset,
  channels: readonly string[],
  indices: Uint32Array,
  transforms?: Record<string, TransformSpec>,
  scale = true,
): {
  data: Float64Array;
  rawTransformed: Float32Array[];
  d: number;
  resolvedChannels: string[];
  validIndices: Uint32Array;
} {
  const nRaw = indices.length;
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

  const subCols: Float32Array[] = [];
  const rowValid = new Uint8Array(nRaw).fill(1);
  for (let j = 0; j < d; j++) {
    const ch = dataset.channels[colIndices[j]];
    const tx = transforms?.[ch.name] ?? defaultTransformForChannel(ch, dataset.modality);
    const fullCol = dataset.columns[colIndices[j]];
    // Subsample raw values FIRST so only the selected N events are transformed (critical for 1M-2M event files)
    const rawSub = new Float32Array(nRaw);
    for (let i = 0; i < nRaw; i++) {
      rawSub[i] = fullCol[indices[i]];
    }
    const subCol = transformColumn(rawSub, tx);
    for (let i = 0; i < nRaw; i++) {
      if (!Number.isFinite(subCol[i])) rowValid[i] = 0;
    }
    subCols.push(subCol);
  }

  let validN = 0;
  for (let i = 0; i < nRaw; i++) {
    if (rowValid[i]) validN++;
  }

  const validIndices = validN === nRaw ? indices : new Uint32Array(validN);
  const rawTransformed: Float32Array[] =
    validN === nRaw
      ? subCols
      : Array.from({ length: d }, () => new Float32Array(validN));
  if (validN !== nRaw) {
    let dst = 0;
    for (let i = 0; i < nRaw; i++) {
      if (!rowValid[i]) continue;
      validIndices[dst] = indices[i];
      for (let j = 0; j < d; j++) rawTransformed[j][dst] = subCols[j][i];
      dst++;
    }
  }

  const data = new Float64Array(validN * d);
  for (let j = 0; j < d; j++) {
    const subCol = rawTransformed[j];
    let sum = 0;
    for (let i = 0; i < validN; i++) sum += subCol[i];
    const mean = validN > 0 ? sum / validN : 0;
    let varSum = 0;
    for (let i = 0; i < validN; i++) {
      const diff = subCol[i] - mean;
      varSum += diff * diff;
    }
    const sd = validN > 1 ? Math.sqrt(varSum / (validN - 1)) : 0;
    const invSd = scale ? (sd > 1e-6 ? 1 / sd : 0) : 1;
    for (let i = 0; i < validN; i++) {
      data[i * d + j] = (subCol[i] - mean) * invSd;
    }
  }

  return { data, rawTransformed, d, resolvedChannels, validIndices };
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
  const { data, d, resolvedChannels, validIndices } = buildFeatureMatrix(
    dataset,
    options.channels ?? [],
    indices,
    options.transforms,
    options.scale ?? true,
  );
  const n = validIndices.length;
  if (n === 0) {
    const k = Math.min(options.components ?? 2, d);
    return {
      method: 'pca',
      channels: resolvedChannels,
      sampleIndices: validIndices,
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
    sampleIndices: validIndices,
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
  if (!Number.isFinite(spread) || spread <= 0) {
    throw new RangeError(`UMAP spread must be a finite positive number (received ${spread})`);
  }
  if (!Number.isFinite(minDist) || minDist < 0) {
    throw new RangeError(`UMAP minDist must be a finite non-negative number (received ${minDist})`);
  }
  if (!(minDist < spread)) {
    throw new RangeError(
      `UMAP minDist (${minDist}) must be strictly less than spread (${spread})`,
    );
  }
  const s = Math.max(0.05, spread);
  const md = minDist;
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

/** Reject non-finite feature entries up front so NaNs/Infs never poison kNN, UMAP, or Leiden. */
function assertFiniteMatrix(
  data: Float64Array,
  n: number,
  d: number,
  context: string,
): void {
  const expected = n * d;
  if (data.length < expected) {
    throw new RangeError(`${context}: expected at least ${expected} values, received ${data.length}`);
  }
  for (let i = 0; i < expected; i++) {
    if (!Number.isFinite(data[i])) {
      const row = d > 0 ? Math.floor(i / d) : 0;
      const col = d > 0 ? i - row * d : 0;
      throw new RangeError(`${context}: non-finite feature value at row ${row}, col ${col}`);
    }
  }
}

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
  assertFiniteMatrix(data, n, d, 'computeKnnGraph');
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
  assertFiniteMatrix(data, n, d, 'computeExactKnnGraph');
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
  // Very short rows (and high-dimensional spaces d >= 20) converge much better with extra working slots
  const kk = Math.min(n - 1, Math.max(12, d >= 20 ? kOut + 8 : kOut));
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

  // Phase 1: random-projection forest with per-tree random tie-breaking (prevents zero-variance index-block cliques)
  const treeCount = Math.min(16, 6 + Math.round(Math.sqrt(n) / 20));
  const perm = new Int32Array(n);
  const proj = new Float64Array(n);
  const tieRank = new Int32Array(n);
  const dir = new Float64Array(d);
  const before = (a: number, b: number): boolean =>
    proj[a] < proj[b] || (proj[a] === proj[b] && tieRank[a] < tieRank[b]);

  /** Hoare quickselect placing the (mid - lo) smallest (projection, randomTie) keys in perm[lo, mid). */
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
    for (let i = 0; i < n; i++) {
      perm[i] = i;
      tieRank[i] = i;
    }
    // Independent seeded Fisher-Yates tie order per tree so zero-variance / duplicate points form 1 connected component
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(rng.next() * (i + 1));
      const tmp = tieRank[i];
      tieRank[i] = tieRank[j];
      tieRank[j] = tmp;
    }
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

  // Phase 2: NN-Descent local joins over sampled new/old candidates (matching Rust candidate budget)
  const maxCand = Math.max(d >= 20 ? 48 : 32, Math.min(64, 3 * kk));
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

  const maxIters = Math.max(10, Math.min(20, Math.ceil(Math.log2(n)) + 2));
  // Tighten early stopping so tiny rare populations (<0.1%) finish hopping to their exact
  // nearest bridge neighbors even after the dense majority clusters have already converged.
  const stopBelow = Math.max(1, Math.floor(0.0002 * n * kk));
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
      // On the first two iterations, inject random cross-cluster hub bridges so tiny isolated
      // rare clusters (<0.1%) can jump into every equidistant major cluster and walk to its edge.
      if (iter < 2) {
        for (let p = 0; p < 3; p++) {
          let hub = Math.floor(rng.next() * (n - 1));
          if (hub >= i) hub++;
          offer(newCand, newLen, newSeen, hub, i);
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
    if (updates === 0 || (iter >= 6 && updates <= stopBelow)) break;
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
  const { data, d, resolvedChannels, validIndices } = buildFeatureMatrix(
    dataset,
    options.channels ?? [],
    indices,
    options.transforms,
    options.scale ?? true,
  );
  const n = validIndices.length;

  return {
    method: 'umap',
    channels: resolvedChannels,
    sampleIndices: validIndices,
    embedding: computeUmapFromMatrix(data, n, d, { ...options, seed }),
  };
}

/** Compute the 2D UMAP embedding directly on an already-standardized n x d feature matrix. */
export function computeUmapFromMatrix(
  data: Float64Array,
  n: number,
  d: number,
  options: { nNeighbors?: number; nEpochs?: number; minDist?: number; spread?: number; seed?: number } = {},
): Float32Array[] {
  const seed = options.seed ?? 42;
  assertFiniteMatrix(data, n, d, 'computeUmapFromMatrix');
  if (n <= 3) return [new Float32Array(n), new Float32Array(n)];

  const k = clampNeighborCount(options.nNeighbors, n);
  const { knnIdx, knnDist } = computeKnnGraph(data, n, d, k, seed);

  // Smooth kNN distance sigma via McInnes et al. (2018) unbounded doubling + bisection for target log2(k)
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
    let lo = 0.0;
    let hi = Infinity;
    let sigma = 1.0;
    for (let iter = 0; iter < 64; iter++) {
      let sum = 0;
      for (let m = 0; m < k; m++) {
        const j = knnIdx[off + m];
        if (j < 0 || j >= n) continue;
        const dVal = knnDist[off + m];
        if (!Number.isFinite(dVal)) continue;
        const dist = dVal - rho;
        sum += dist <= 0 ? 1 : Math.exp(-dist / sigma);
      }
      if (Math.abs(sum - target) < 1e-5) break;
      if (sum > target) {
        hi = sigma;
        sigma = 0.5 * (lo + hi);
      } else {
        lo = sigma;
        sigma = hi === Infinity ? sigma * 2 : 0.5 * (lo + hi);
      }
    }
    const minSigma = 1e-3 * Math.max(1e-3, meanDist);
    if (!(sigma >= minSigma)) sigma = minSigma;

    for (let m = 0; m < k; m++) {
      const j = knnIdx[off + m];
      if (j < 0 || j >= n) continue;
      const dVal = knnDist[off + m];
      if (!Number.isFinite(dVal)) continue;
      const dist = dVal - rho;
      const w = dist <= 0 ? 1 : Math.exp(-dist / Math.max(1e-12, sigma));
      // Preserve the full fuzzy simplicial set without aggressive w > 0.05 pre-symmetrization pruning
      if (Number.isFinite(w) && w > 0) {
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

  // Deterministic initialization directly from the already-built subsampled feature matrix
  const pcaInit = computePcaFromMatrix(data, n, d, Math.min(2, d));
  const xEmb = Float32Array.from(pcaInit.embedding[0]);
  const yEmb =
    pcaInit.embedding.length > 1
      ? Float32Array.from(pcaInit.embedding[1])
      : new Float32Array(n);

  // Normalize initial embedding to [-5, 5] and add tiny seeded jitter so rank-1 / d=1 / constant inputs
  // never stay collapsed to y === 0 identically across SGD epochs (R08-P1-1).
  let maxAbs = 0;
  for (let i = 0; i < n; i++) {
    maxAbs = Math.max(maxAbs, Math.abs(xEmb[i]), Math.abs(yEmb[i]));
  }
  const initScale = maxAbs > 1e-6 ? 5 / maxAbs : 0;
  const initRng = new SeededRng(seed + 4099);
  for (let i = 0; i < n; i++) {
    xEmb[i] = xEmb[i] * initScale + initRng.normal(0, 1e-3);
    yEmb[i] = yEmb[i] * initScale + initRng.normal(0, 1e-3);
  }

  // Fit UMAP attraction/repulsion curve parameters (a, b) honoring minDist & spread
  const [aParam, bParam] = findUmapAbParams(options.spread ?? 1.0, options.minDist ?? 0.1);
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

const U64_MASK = 0xffffffffffffffffn;
const U64_MOD = 0x10000000000000000n;

/** Exact 64-bit SplitMix64 matching Rust `highdim_accel::SplitMix64` for bit-identical SOM initialization. */
class SplitMix64 {
  private state: bigint;

  constructor(seed: number) {
    const s = Number.isFinite(seed) ? Math.trunc(seed) : 42;
    this.state = BigInt.asUintN(64, BigInt(s));
  }

  nextU64(): bigint {
    this.state = (this.state + 0x9e3779b97f4a7c15n) & U64_MASK;
    let z = this.state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & U64_MASK;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & U64_MASK;
    return z ^ (z >> 31n);
  }

  genRange(bound: number): number {
    const b = BigInt(bound);
    const threshold = (U64_MOD - b) % b;
    while (true) {
      const r = this.nextU64();
      if (r >= threshold) return Number(r % b);
    }
  }
}

/**
 * Deterministic unweighted Ward agglomerative metaclustering on occupied SOM codebook nodes,
 * matching Van Gassen et al. (2015) / Rust `ward_metacluster` so rare populations on 1 SOM node
 * are never swallowed by event-count weighting (R08-P0-2).
 */
function wardMetaclusterUnweighted(
  codebook: Float64Array,
  nodeCounts: Int32Array,
  numNodes: number,
  d: number,
  metaClusters: number,
): { nodeToMetaCluster: Int32Array; effectiveK: number } {
  const activeNodes: number[] = [];
  for (let u = 0; u < numNodes; u++) {
    if (nodeCounts[u] > 0) activeNodes.push(u);
  }
  const seedNodes = activeNodes.length > 0 ? activeNodes : Array.from({ length: numNodes }, (_, u) => u);
  const m = seedNodes.length;
  const effectiveK = Math.max(1, Math.min(metaClusters, m));

  const alive = new Uint8Array(m).fill(1);
  // Unweighted Ward: every occupied SOM node carries unit weight 1.0 (not event count).
  const weights = new Float64Array(m).fill(1.0);
  const centroids: Float64Array[] = seedNodes.map((u) =>
    Float64Array.from(codebook.subarray(u * d, (u + 1) * d)),
  );
  const members: number[][] = seedNodes.map((u) => [u]);

  const wardCost = (wa: number, ca: Float64Array, wb: number, cb: Float64Array): number => {
    let distSq = 0;
    for (let f = 0; f < d; f++) {
      const diff = ca[f] - cb[f];
      distSq += diff * diff;
    }
    return ((wa * wb) / (wa + wb)) * distSq;
  };

  const bestPartner = new Int32Array(m).fill(-1);
  const bestCost = new Float64Array(m).fill(Infinity);

  const recomputeBest = (i: number): void => {
    let bp = -1;
    let bc = Infinity;
    const wi = weights[i];
    const ci = centroids[i];
    for (let j = 0; j < m; j++) {
      if (j === i || !alive[j]) continue;
      const c = wardCost(wi, ci, weights[j], centroids[j]);
      if (c < bc || (c === bc && (bp === -1 || j < bp))) {
        bc = c;
        bp = j;
      }
    }
    bestPartner[i] = bp;
    bestCost[i] = bc;
  };

  for (let i = 0; i < m; i++) recomputeBest(i);

  let remaining = m;
  while (remaining > effectiveK) {
    let minCost = Infinity;
    let mergeA = -1;
    let mergeB = -1;
    for (let i = 0; i < m; i++) {
      if (!alive[i]) continue;
      const j = bestPartner[i];
      if (j < 0 || !alive[j]) continue;
      const lo = i < j ? i : j;
      const hi = i < j ? j : i;
      const c = bestCost[i];
      if (
        c < minCost ||
        (c === minCost && (mergeA === -1 || lo < mergeA || (lo === mergeA && hi < mergeB)))
      ) {
        minCost = c;
        mergeA = lo;
        mergeB = hi;
      }
    }
    if (mergeA < 0 || mergeB < 0) break;

    const wa = weights[mergeA];
    const wb = weights[mergeB];
    const wNew = wa + wb;
    const ca = centroids[mergeA];
    const cb = centroids[mergeB];
    for (let f = 0; f < d; f++) {
      ca[f] = (wa * ca[f] + wb * cb[f]) / wNew;
    }
    weights[mergeA] = wNew;
    for (const u of members[mergeB]) members[mergeA].push(u);
    members[mergeB] = [];
    alive[mergeB] = 0;
    bestPartner[mergeB] = -1;
    bestCost[mergeB] = Infinity;
    remaining--;

    recomputeBest(mergeA);
    for (let k = 0; k < m; k++) {
      if (!alive[k] || k === mergeA) continue;
      if (bestPartner[k] === mergeA || bestPartner[k] === mergeB) {
        recomputeBest(k);
      } else {
        const c = wardCost(weights[k], centroids[k], weights[mergeA], centroids[mergeA]);
        if (c < bestCost[k] || (c === bestCost[k] && mergeA < bestPartner[k])) {
          bestCost[k] = c;
          bestPartner[k] = mergeA;
        }
      }
    }
  }

  // Canonical deterministic cluster IDs: descending total event count, tie-break by lowest SOM node index.
  const finalClusters: Array<{ totalEvents: number; minNode: number; nodes: number[] }> = [];
  for (let i = 0; i < m; i++) {
    if (!alive[i]) continue;
    const nodes = members[i];
    nodes.sort((a, b) => a - b);
    let totalEvents = 0;
    for (const u of nodes) totalEvents += nodeCounts[u];
    finalClusters.push({ totalEvents, minNode: nodes[0], nodes });
  }
  finalClusters.sort((a, b) => b.totalEvents - a.totalEvents || a.minNode - b.minNode);

  const nodeMeta = new Int32Array(numNodes).fill(-1);
  for (let cid = 0; cid < finalClusters.length; cid++) {
    for (const u of finalClusters[cid].nodes) {
      nodeMeta[u] = cid;
    }
  }

  // Empty SOM nodes inherit the metacluster of their nearest populated codebook node in Float64.
  if (activeNodes.length > 0 && activeNodes.length < numNodes) {
    for (let u = 0; u < numNodes; u++) {
      if (nodeMeta[u] !== -1) continue;
      const offU = u * d;
      let bestActive = activeNodes[0];
      let bestDist = Infinity;
      for (let idx = 0; idx < activeNodes.length; idx++) {
        const a = activeNodes[idx];
        const offA = a * d;
        let dist = 0;
        for (let f = 0; f < d; f++) {
          const diff = codebook[offU + f] - codebook[offA + f];
          dist += diff * diff;
        }
        if (dist < bestDist || (dist === bestDist && a < bestActive)) {
          bestDist = dist;
          bestActive = a;
        }
      }
      nodeMeta[u] = nodeMeta[bestActive];
    }
  } else {
    for (let u = 0; u < numNodes; u++) {
      if (nodeMeta[u] === -1) nodeMeta[u] = 0;
    }
  }

  return { nodeToMetaCluster: nodeMeta, effectiveK: finalClusters.length };
}

/**
 * FlowSOM Clustering: 2D Batch Self-Organizing Map (10x10 default grid) + unweighted Ward
 * hierarchical metaclustering (unified with Rust `highdim_accel::run_flowsom_parallel`),
 * returning cluster IDs and cluster x marker expression heatmaps.
 */
export function runFlowSom(
  dataset: FcsDataset,
  options: {
    channels?: string[];
    gridSize?: number;
    metaClusters?: number;
    epochs?: number;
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
  const { data, rawTransformed, d, resolvedChannels, validIndices } = buildFeatureMatrix(
    dataset,
    options.channels ?? [],
    indices,
    options.transforms,
    options.scale ?? true,
  );
  const n = validIndices.length;

  if (n === 0) {
    return {
      method: 'flowsom',
      channels: resolvedChannels,
      sampleIndices: validIndices,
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
    sampleIndices: validIndices,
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

/**
 * Train a FlowSOM grid + unweighted Ward metaclusters directly on an n x d feature matrix (n >= 1).
 * Unified with Rust `highdim_accel::run_flowsom_parallel` (10x10 default grid, 10-epoch deterministic
 * Batch SOM, SplitMix64 sampling without replacement, Float64 unweighted Ward on occupied nodes).
 */
export function trainFlowSomFromMatrix(
  data: Float64Array,
  n: number,
  d: number,
  options: { gridSize?: number; metaClusters?: number; epochs?: number; seed?: number } = {},
): {
  gridSize: number;
  metaClusterCount: number;
  /** Row-major (gridSize^2) x d node weights in the feature space of `data` */
  codebook: Float64Array;
  nodeToMetaCluster: Int32Array;
  clusterIds: Int32Array;
} {
  const seed = options.seed ?? 42;
  const rawGrid = options.gridSize ?? 10;
  const gridSize = Math.max(
    1,
    Math.min(32, Math.floor(Number.isFinite(rawGrid) && rawGrid > 0 ? rawGrid : 10)),
  );
  const numNodes = gridSize * gridSize;
  const rawMeta = options.metaClusters ?? 8;
  const requestedMeta = Math.floor(Number.isFinite(rawMeta) && rawMeta > 0 ? rawMeta : 8);
  const metaK = Math.max(1, Math.min(requestedMeta, numNodes, n));
  const rawEpochs = options.epochs ?? 10;
  const epochs = Math.max(
    1,
    Math.min(200, Math.floor(Number.isFinite(rawEpochs) && rawEpochs > 0 ? rawEpochs : 10)),
  );

  // 1. Deterministic SplitMix64 initialization matching Rust `init_som_codebook`
  const rng = new SplitMix64(seed);
  const selected: number[] = [];
  if (n >= numNodes) {
    const picked = new Set<number>();
    while (selected.length < numNodes) {
      const idx = rng.genRange(n);
      if (!picked.has(idx)) {
        picked.add(idx);
        selected.push(idx);
      }
    }
  } else {
    for (let u = 0; u < numNodes; u++) {
      selected.push(u < n ? u : rng.genRange(n));
    }
  }

  let codebook = new Float64Array(numNodes * d);
  for (let u = 0; u < numNodes; u++) {
    const srcOff = selected[u] * d;
    const dstOff = u * d;
    for (let f = 0; f < d; f++) codebook[dstOff + f] = data[srcOff + f];
  }

  // Precompute squared 2D lattice distances between all SOM grid nodes
  const gridDistSq = new Float64Array(numNodes * numNodes);
  for (let u = 0; u < numNodes; u++) {
    const ur = Math.floor(u / gridSize);
    const uc = u % gridSize;
    for (let v = 0; v < numNodes; v++) {
      const dr = ur - Math.floor(v / gridSize);
      const dc = uc - (v % gridSize);
      gridDistSq[u * numNodes + v] = dr * dr + dc * dc;
    }
  }

  // 2. Deterministic Batch SOM training (order-invariant, identical to Rust `run_flowsom_parallel`).
  // Decay final neighborhood radius to 0.12 so the closing epoch settles each SOM node onto its own
  // cell centroid instead of allowing dense neighbors (h(1)=0.135 at r=0.5) to pull rare-pop nodes back.
  const rStart = Math.max(1.0, gridSize * 0.5);
  const rEnd = 0.12;
  const totalSums = new Float64Array(numNodes * d);
  const totalCounts = new Int32Array(numNodes);
  const numBuf = new Float64Array(d);

  for (let epoch = 0; epoch < epochs; epoch++) {
    const t = epochs <= 1 ? 1.0 : epoch / (epochs - 1);
    const radius = rStart * Math.pow(rEnd / rStart, t);
    const invTwoSigmaSq = 1.0 / (2.0 * radius * radius);

    totalSums.fill(0);
    totalCounts.fill(0);
    for (let i = 0; i < n; i++) {
      const offI = i * d;
      const bmu = nearestSomNode(data, offI, codebook, numNodes, d);
      totalCounts[bmu]++;
      const offB = bmu * d;
      for (let f = 0; f < d; f++) totalSums[offB + f] += data[offI + f];
    }

    const nextCodebook = Float64Array.from(codebook);
    for (let j = 0; j < numNodes; j++) {
      let denom = 0;
      numBuf.fill(0);
      const rowOff = j * numNodes;
      for (let u = 0; u < numNodes; u++) {
        const c = totalCounts[u];
        if (c === 0) continue;
        const h = Math.exp(-gridDistSq[rowOff + u] * invTwoSigmaSq);
        if (h < 1e-12) continue;
        denom += h * c;
        const srcOff = u * d;
        for (let f = 0; f < d; f++) numBuf[f] += h * totalSums[srcOff + f];
      }
      if (denom > 1e-12) {
        const invDenom = 1.0 / denom;
        const dstOff = j * d;
        for (let f = 0; f < d; f++) nextCodebook[dstOff + f] = numBuf[f] * invDenom;
      }
    }
    codebook = nextCodebook;
  }

  // 3. Final BMU assignment in Float64 precision
  const eventBmu = new Int32Array(n);
  const nodeEventCounts = new Int32Array(numNodes);
  for (let i = 0; i < n; i++) {
    const bmu = nearestSomNode(data, i * d, codebook, numNodes, d);
    eventBmu[i] = bmu;
    nodeEventCounts[bmu]++;
  }

  // 4. Unweighted Ward hierarchical metaclustering on populated SOM nodes
  const { nodeToMetaCluster, effectiveK } = wardMetaclusterUnweighted(
    codebook,
    nodeEventCounts,
    numNodes,
    d,
    metaK,
  );

  const clusterIds = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    clusterIds[i] = nodeToMetaCluster[eventBmu[i]];
  }

  return {
    gridSize,
    metaClusterCount: effectiveK,
    codebook,
    nodeToMetaCluster,
    clusterIds,
  };
}

/**
 * Traag, Waltman & van Eck (2019) Leiden modularity community detection over a kNN similarity graph:
 * 1. Queue-based fast local moving (`MoveNodesFast`, including empty singleton moves)
 * 2. gamma-well-connected refinement (`RefinePartition`) splitting weakly bridged sub-communities
 * 3. Aggregation on the refined partition initialized from the unrefined partition, iterated to convergence.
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
  const { data, rawTransformed, d, resolvedChannels, validIndices } = buildFeatureMatrix(
    dataset,
    options.channels ?? [],
    indices,
    options.transforms,
    options.scale ?? true,
  );
  const n = validIndices.length;

  const { clusterIds, clusterCount } = computeLeidenFromMatrix(data, n, d, { ...options, seed });
  const { clusterSizes, heatmapMedians, heatmapZScores } = buildClusterHeatmap(
    rawTransformed,
    clusterIds,
    clusterCount,
  );

  return {
    method: 'leiden',
    channels: resolvedChannels,
    sampleIndices: validIndices,
    clusterIds,
    clusterCount,
    clusterSizes,
    heatmapMedians,
    heatmapZScores,
  };
}

interface WeightedCsrGraph {
  n: number;
  /** CSR row offsets of length n + 1 (excludes self-loops) */
  offsets: Int32Array;
  /** Target vertex IDs for off-diagonal edges */
  targets: Int32Array;
  /** Positive symmetric edge weights for off-diagonal edges */
  weights: Float64Array;
  /** Total vertex degree k_u including self-loop contribution (sum_u degree[u] === 2m) */
  degree: Float64Array;
  /** Internal self-loop weight contribution 2*W_uu stored per vertex (for exact Q computation) */
  selfLoop: Float64Array;
}

function buildCsrFromAdjacency(
  adj: Array<Map<number, number>>,
  degree: Float64Array,
  selfLoop: Float64Array,
): WeightedCsrGraph {
  const n = adj.length;
  const offsets = new Int32Array(n + 1);
  let totalEdges = 0;
  for (let u = 0; u < n; u++) {
    offsets[u] = totalEdges;
    for (const [v, w] of adj[u]) {
      if (v !== u && w > 0) totalEdges++;
    }
  }
  offsets[n] = totalEdges;
  const targets = new Int32Array(totalEdges);
  const weights = new Float64Array(totalEdges);
  let ptr = 0;
  for (let u = 0; u < n; u++) {
    for (const [v, w] of adj[u]) {
      if (v !== u && w > 0) {
        targets[ptr] = v;
        weights[ptr] = w;
        ptr++;
      }
    }
  }
  return { n, offsets, targets, weights, degree, selfLoop };
}

function computeGraphModularity(
  g: WeightedCsrGraph,
  comm: Int32Array,
  gamma: number,
  inv2M: number,
): number {
  if (inv2M === 0) return 0;
  const commTot = new Map<number, number>();
  let inWeight = 0;
  for (let u = 0; u < g.n; u++) {
    const cu = comm[u];
    commTot.set(cu, (commTot.get(cu) ?? 0) + g.degree[u]);
    inWeight += g.selfLoop[u];
    const start = g.offsets[u];
    const end = g.offsets[u + 1];
    for (let e = start; e < end; e++) {
      if (comm[g.targets[e]] === cu) inWeight += g.weights[e];
    }
  }
  let pen = 0;
  for (const tot of commTot.values()) {
    const frac = tot * inv2M;
    pen += frac * frac;
  }
  return inWeight * inv2M - gamma * pen;
}

/** Compact arbitrary community labels to contiguous 0..numComms-1 in place. */
function compactLabels(comm: Int32Array): number {
  const n = comm.length;
  const map = new Int32Array(n).fill(-1);
  let nextId = 0;
  for (let i = 0; i < n; i++) {
    const c = comm[i];
    if (c >= 0 && c < n) {
      let mapped = map[c];
      if (mapped === -1) {
        mapped = nextId++;
        map[c] = mapped;
      }
      comm[i] = mapped;
    } else {
      // Fallback for out-of-range labels
      const fallback = new Map<number, number>();
      let nid = 0;
      for (let j = 0; j < n; j++) {
        let m = fallback.get(comm[j]);
        if (m === undefined) {
          m = nid++;
          fallback.set(comm[j], m);
        }
        comm[j] = m;
      }
      return nid;
    }
  }
  return nextId;
}

/**
 * Traag et al. (2019) Algorithm A.2 `MoveNodesFast`: queue-based local modularity optimization
 * allowing moves to empty singleton communities, converging strictly to 0 suboptimal nodes.
 */
function leidenMoveNodesFast(
  g: WeightedCsrGraph,
  comm: Int32Array,
  rng: SeededRng,
  gamma: number,
  inv2M: number,
): boolean {
  const n = g.n;
  if (n <= 1 || inv2M === 0) return false;
  compactLabels(comm);

  const commTot = new Float64Array(n);
  const commSize = new Int32Array(n);
  for (let u = 0; u < n; u++) {
    const c = comm[u];
    commTot[c] += g.degree[u];
    commSize[c]++;
  }

  // Stack of currently empty community IDs in 0..n-1 for O(1) singleton creation
  const emptyStack = new Int32Array(n);
  let emptyTop = 0;
  for (let c = n - 1; c >= 0; c--) {
    if (commSize[c] === 0) emptyStack[emptyTop++] = c;
  }

  // Initial queue contains all vertices in seeded random order
  const queue = new Int32Array(n);
  const inQueue = new Uint8Array(n).fill(1);
  for (let i = 0; i < n; i++) queue[i] = i;
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rng.next() * (i + 1));
    const tmp = queue[i];
    queue[i] = queue[j];
    queue[j] = tmp;
  }

  let qHead = 0;
  let qTail = 0;
  let qCount = n;

  const commWeights = new Float64Array(n);
  const touched = new Int32Array(n);
  const touchedFlag = new Uint8Array(n);

  let anyMove = false;
  const maxPops = Math.max(200_000, 128 * n);
  let pops = 0;

  while (qCount > 0 && pops < maxPops) {
    const u = queue[qHead];
    qHead++;
    if (qHead === n) qHead = 0;
    qCount--;
    inQueue[u] = 0;
    pops++;

    const curC = comm[u];
    const ku = g.degree[u];
    commTot[curC] -= ku;
    commSize[curC]--;

    let touchedLen = 0;
    const start = g.offsets[u];
    const end = g.offsets[u + 1];
    for (let e = start; e < end; e++) {
      const c = comm[g.targets[e]];
      commWeights[c] += g.weights[e];
      if (!touchedFlag[c]) {
        touchedFlag[c] = 1;
        touched[touchedLen++] = c;
      }
    }

    const curGain = commWeights[curC] - gamma * ku * commTot[curC] * inv2M;
    let bestC = curC;
    let bestGain = curGain;

    // Allow splitting out into a new empty singleton community (gain = 0) when curGain < 0
    if (commSize[curC] > 0 && 0 > bestGain + 1e-12) {
      bestGain = 0;
      bestC = -1;
    }

    for (let t = 0; t < touchedLen; t++) {
      const c = touched[t];
      if (c === curC) continue;
      const gain = commWeights[c] - gamma * ku * commTot[c] * inv2M;
      if (gain > bestGain + 1e-12) {
        bestGain = gain;
        bestC = c;
      }
    }

    for (let t = 0; t < touchedLen; t++) {
      const c = touched[t];
      commWeights[c] = 0;
      touchedFlag[c] = 0;
    }

    if (bestC === -1) {
      bestC = emptyStack[--emptyTop];
    }

    comm[u] = bestC;
    commTot[bestC] += ku;
    commSize[bestC]++;

    if (bestC !== curC) {
      if (commSize[curC] === 0) {
        emptyStack[emptyTop++] = curC;
      }
      anyMove = true;
      for (let e = start; e < end; e++) {
        const v = g.targets[e];
        if (comm[v] !== bestC && !inQueue[v]) {
          inQueue[v] = 1;
          queue[qTail] = v;
          qTail++;
          if (qTail === n) qTail = 0;
          qCount++;
        }
      }
    }
  }

  return anyMove;
}

/**
 * Traag et al. (2019) Algorithm A.3 `RefinePartition`:
 * Within each parent community S, starts from singletons and stochastically merges only
 * gamma-well-connected vertices/sub-communities (e(R, S \ R) >= gamma * K_R * (K_S - K_R) / (2m)),
 * guaranteeing every refined sub-community is connected and gamma-well-connected.
 */
function leidenRefinePartition(
  g: WeightedCsrGraph,
  parentComm: Int32Array,
  numParents: number,
  rng: SeededRng,
  gamma: number,
  inv2M: number,
  theta = 0.01,
): { refComm: Int32Array; nRef: number } {
  const n = g.n;
  const refComm = new Int32Array(n);
  const refSize = new Int32Array(n).fill(1);
  const subTot = new Float64Array(n);
  const subExtInS = new Float64Array(n);
  const extInS = new Float64Array(n);

  // Group vertices by parent community
  const parentCounts = new Int32Array(numParents);
  const parentTot = new Float64Array(numParents);
  for (let u = 0; u < n; u++) {
    refComm[u] = u;
    subTot[u] = g.degree[u];
    const p = parentComm[u];
    parentCounts[p]++;
    parentTot[p] += g.degree[u];
  }
  const parentOff = new Int32Array(numParents + 1);
  for (let p = 0; p < numParents; p++) parentOff[p + 1] = parentOff[p] + parentCounts[p];
  const parentCursor = Int32Array.from(parentOff);
  const parentMembers = new Int32Array(n);
  for (let u = 0; u < n; u++) {
    const p = parentComm[u];
    parentMembers[parentCursor[p]++] = u;
    const start = g.offsets[u];
    const end = g.offsets[u + 1];
    let ext = 0;
    for (let e = start; e < end; e++) {
      if (parentComm[g.targets[e]] === p) ext += g.weights[e];
    }
    extInS[u] = ext;
    subExtInS[u] = ext;
  }

  const subWeights = new Float64Array(n);
  const touched = new Int32Array(n);
  const touchedFlag = new Uint8Array(n);
  const candSub = new Int32Array(n);
  const candGain = new Float64Array(n);

  for (let p = 0; p < numParents; p++) {
    const pStart = parentOff[p];
    const pEnd = parentOff[p + 1];
    const pSize = pEnd - pStart;
    if (pSize <= 1) continue;
    const Ks = parentTot[p];

    // Seeded random traversal order within community S
    for (let i = pEnd - 1; i > pStart; i--) {
      const j = pStart + Math.floor(rng.next() * (i - pStart + 1));
      const tmp = parentMembers[i];
      parentMembers[i] = parentMembers[j];
      parentMembers[j] = tmp;
    }

    for (let idx = pStart; idx < pEnd; idx++) {
      const v = parentMembers[idx];
      const curR = refComm[v];
      // Only consider vertices that are still singletons and gamma-well-connected within S
      if (refSize[curR] !== 1) continue;
      const kv = g.degree[v];
      if (extInS[v] + 1e-12 < gamma * kv * (Ks - kv) * inv2M) continue;

      let touchedLen = 0;
      const start = g.offsets[v];
      const end = g.offsets[v + 1];
      for (let e = start; e < end; e++) {
        const u = g.targets[e];
        if (parentComm[u] !== p) continue;
        const r = refComm[u];
        if (r === curR) continue;
        subWeights[r] += g.weights[e];
        if (!touchedFlag[r]) {
          touchedFlag[r] = 1;
          touched[touchedLen++] = r;
        }
      }

      let candLen = 0;
      let maxScaled = -Infinity;
      for (let t = 0; t < touchedLen; t++) {
        const r = touched[t];
        const kr = subTot[r];
        if (subExtInS[r] + 1e-12 < gamma * kr * (Ks - kr) * inv2M) continue;
        const gain = subWeights[r] - gamma * kv * kr * inv2M;
        if (gain >= -1e-12) {
          const scaledDeltaQ = (Math.max(0, gain) * 2 * inv2M) / theta;
          candSub[candLen] = r;
          candGain[candLen] = scaledDeltaQ;
          if (scaledDeltaQ > maxScaled) maxScaled = scaledDeltaQ;
          candLen++;
        }
      }

      if (candLen > 0) {
        let chosenR = candSub[0];
        if (candLen > 1) {
          let sumExp = 0;
          for (let c = 0; c < candLen; c++) {
            const z = candGain[c] - maxScaled;
            const w = z > -700 ? Math.exp(z) : 0;
            candGain[c] = w;
            sumExp += w;
          }
          if (sumExp > 0) {
            let draw = rng.next() * sumExp;
            chosenR = candSub[candLen - 1];
            for (let c = 0; c < candLen; c++) {
              draw -= candGain[c];
              if (draw <= 0) {
                chosenR = candSub[c];
                break;
              }
            }
          }
        }

        // Merge singleton v into chosenR and update subTot & subExtInS in O(1)
        const wToR = subWeights[chosenR];
        refComm[v] = chosenR;
        refSize[curR] = 0;
        refSize[chosenR]++;
        subTot[chosenR] += kv;
        subExtInS[chosenR] = Math.max(0, subExtInS[chosenR] + extInS[v] - 2 * wToR);
      }

      for (let t = 0; t < touchedLen; t++) {
        const r = touched[t];
        subWeights[r] = 0;
        touchedFlag[r] = 0;
      }
    }
  }

  const nRef = compactLabels(refComm);
  return { refComm, nRef };
}

function aggregateWeightedGraph(
  g: WeightedCsrGraph,
  refComm: Int32Array,
  nRef: number,
): WeightedCsrGraph {
  const adj: Array<Map<number, number>> = Array.from({ length: nRef }, () => new Map());
  const degree = new Float64Array(nRef);
  const selfLoop = new Float64Array(nRef);

  for (let u = 0; u < g.n; u++) {
    const cu = refComm[u];
    degree[cu] += g.degree[u];
    selfLoop[cu] += g.selfLoop[u];
    const start = g.offsets[u];
    const end = g.offsets[u + 1];
    for (let e = start; e < end; e++) {
      const cv = refComm[g.targets[e]];
      const w = g.weights[e];
      if (cu === cv) {
        selfLoop[cu] += w;
      } else {
        adj[cu].set(cv, (adj[cu].get(cv) ?? 0) + w);
      }
    }
  }

  return buildCsrFromAdjacency(adj, degree, selfLoop);
}

/** Run Traag, Waltman & van Eck (2019) Leiden modularity clustering on an n x d feature matrix. */
export function computeLeidenFromMatrix(
  data: Float64Array,
  n: number,
  d: number,
  options: { nNeighbors?: number; resolution?: number; seed?: number } = {},
): { clusterIds: Int32Array; clusterCount: number } {
  const seed = options.seed ?? 42;
  assertFiniteMatrix(data, n, d, 'computeLeidenFromMatrix');
  if (n <= 1) return { clusterIds: new Int32Array(n), clusterCount: n };

  const k = clampNeighborCount(options.nNeighbors, n);
  const rawRes = options.resolution ?? 0.8;
  const resolution = Number.isFinite(rawRes) && rawRes >= 0 ? rawRes : 0.8;
  const { knnIdx, knnDist } = computeKnnGraph(data, n, d, k, seed);

  // Compute global median positive kNN distance as rail-saturation fallback (R08-P1-5)
  const posSample: number[] = [];
  for (let i = 0; i < knnDist.length; i++) {
    const dv = knnDist[i];
    if (dv > 1e-9) posSample.push(dv);
  }
  let fallbackScale = 1.0;
  if (posSample.length > 0) {
    posSample.sort((a, b) => a - b);
    fallbackScale = posSample[posSample.length >>> 1];
  }

  // Build undirected weighted level-0 adjacency graph without rail-saturation weight underflow
  const adj0: Array<Map<number, number>> = Array.from({ length: n }, () => new Map());
  for (let i = 0; i < n; i++) {
    const off = i * k;
    const refIdx = Math.min(k - 1, 4);
    let scale = knnDist[off + refIdx];
    if (!(scale > 1e-9)) {
      // Duplicate / rail-saturated events have knnDist[off + 4] === 0; pick the 5th (or last) positive
      // neighbor distance, or global median positive distance, so edges never underflow to 0.0.
      let posSeen = 0;
      let chosenPos = 0;
      for (let m = 0; m < k; m++) {
        const dv = knnDist[off + m];
        if (dv > 1e-9) {
          chosenPos = dv;
          posSeen++;
          if (posSeen === 5) break;
        }
      }
      scale = chosenPos > 1e-9 ? chosenPos : fallbackScale;
    }
    for (let m = 0; m < k; m++) {
      const j = knnIdx[off + m];
      if (j < 0 || j === i) continue;
      const w = Math.exp(-knnDist[off + m] / scale);
      if (!(w > 0)) continue;
      adj0[i].set(j, (adj0[i].get(j) ?? 0) + w);
      adj0[j].set(i, (adj0[j].get(i) ?? 0) + w);
    }
  }

  const deg0 = new Float64Array(n);
  let totalWeight2M = 0;
  for (let i = 0; i < n; i++) {
    let deg = 0;
    for (const w of adj0[i].values()) deg += w;
    deg0[i] = deg;
    totalWeight2M += deg;
  }
  const inv2M = totalWeight2M > 0 ? 1 / totalWeight2M : 0;
  const g0 = buildCsrFromAdjacency(adj0, deg0, new Float64Array(n));

  const rng = new SeededRng(seed + 77);
  let bestComm = Int32Array.from({ length: n }, (_, i) => i);
  let bestQ = computeGraphModularity(g0, bestComm, resolution, inv2M);

  // Outer Leiden iterations (matching igraph n_iterations = -1 convergence)
  for (let outer = 0; outer < 12; outer++) {
    let curG = g0;
    let curComm = Int32Array.from(bestComm);
    const origToCur = Int32Array.from({ length: n }, (_, i) => i);
    let movedAtAnyLevel = false;

    for (let level = 0; level < 16; level++) {
      const moved = leidenMoveNodesFast(curG, curComm, rng, resolution, inv2M);
      if (moved) movedAtAnyLevel = true;
      const numComms = compactLabels(curComm);
      if (numComms >= curG.n) break;

      const { refComm, nRef } = leidenRefinePartition(
        curG,
        curComm,
        numComms,
        rng,
        resolution,
        inv2M,
        0.01,
      );
      if (nRef >= curG.n) break;

      // Aggregate graph on the REFINED partition while initializing communities from the UNREFINED partition
      const nextG = aggregateWeightedGraph(curG, refComm, nRef);
      const nextComm = new Int32Array(nRef);
      for (let u = 0; u < curG.n; u++) {
        nextComm[refComm[u]] = curComm[u];
      }
      compactLabels(nextComm);

      for (let i = 0; i < n; i++) {
        origToCur[i] = refComm[origToCur[i]];
      }

      curG = nextG;
      curComm = nextComm;
    }

    const candComm = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      candComm[i] = curComm[origToCur[i]];
    }
    compactLabels(candComm);

    const candQ = computeGraphModularity(g0, candComm, resolution, inv2M);
    if (!movedAtAnyLevel) {
      bestComm = candComm;
      break;
    }
    if (candQ > bestQ + 1e-12) {
      bestComm = candComm;
      bestQ = candQ;
    } else {
      // Final local optimality guarantee on level-0 graph
      leidenMoveNodesFast(g0, bestComm, rng, resolution, inv2M);
      break;
    }
  }

  // Final strict local-optimality verification pass on level-0 graph
  leidenMoveNodesFast(g0, bestComm, rng, resolution, inv2M);

  // Relabel active communities to contiguous 0..C-1 sorted by descending size
  const counts = new Map<number, number>();
  for (let i = 0; i < n; i++) counts.set(bestComm[i], (counts.get(bestComm[i]) ?? 0) + 1);
  const sortedComms = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([id]) => id);
  const remap = new Map(sortedComms.map((id, idx) => [id, idx]));
  const clusterIds = new Int32Array(n);
  for (let i = 0; i < n; i++) clusterIds[i] = remap.get(bestComm[i]) ?? 0;

  return { clusterIds, clusterCount: sortedComms.length };
}
