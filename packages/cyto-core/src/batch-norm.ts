import { SeededRng } from '@flowcyto/cyto-data';
import { resolveChannelIndex } from './gating.js';
import {
  defaultTransformForChannel,
  forwardTransformValue,
  getHyperlogScale,
  getLogicleScale,
  inverseTransformValue,
} from './transforms.js';
import type { FcsDataset, TransformSpec } from './types.js';

/**
 * CytoNorm-style batch normalization (Van Gassen et al., Cytometry A 2020).
 *
 * Bridge/anchor controls acquired in every batch are clustered, and for each
 * (batch, cluster, channel) the anchor quantiles are mapped onto a cross-batch goal with a
 * monotone cubic spline. Study samples are then warped with their batch's splines only; no
 * statistic of the study sample itself is used, so biological shifts are not absorbed.
 *
 * Deviation from the published method: events are clustered (and assigned) after a coarse
 * per-batch, cluster-agnostic quantile alignment learned from the anchors. Clustering the
 * unaligned pool lets strong gain/offset effects split clusters by batch rather than by cell type.
 */

export const DEFAULT_CYTONORM_QUANTILES: readonly number[] = [
  0.01, 0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 0.95, 0.99,
];

/** Below this many anchor events, a (batch, cluster) cell uses the batch's global spline. */
const MIN_ANCHOR_EVENTS_PER_CLUSTER = 50;
const KMEANS_RESTARTS = 4;
const KMEANS_MAX_ITER = 100;
const APPLY_CHUNK = 65_536;
const MIN_TAIL_SLOPE = 0.2;
const MAX_TAIL_SLOPE = 5;
const FLOAT32_MAX_FINITE = 3.4028234663852886e38;

function clampFloat32FiniteOutput(val: number): number {
  if (Number.isNaN(val)) return Number.NaN;
  if (val > FLOAT32_MAX_FINITE) return FLOAT32_MAX_FINITE;
  if (val < -FLOAT32_MAX_FINITE) return -FLOAT32_MAX_FINITE;
  return val;
}

/** Strictly monotone cubic Hermite spline with linear tails, in transformed units. */
export interface CytoNormSpline {
  /** Strictly increasing source quantiles */
  x: number[];
  /** Strictly increasing goal quantiles */
  y: number[];
  /** Fritsch-Carlson limited tangents at each knot */
  m: number[];
  /**
   * Slope used outside [x_0, x_last]: 1 for log-like transforms, where a gain change is a shift;
   * goal span / source span clamped to [0.2, 5] for linear ones, where it is a rescaling.
   */
  tailSlope: number;
}

export interface CytoNormClusterMap {
  /** 'global' marks a fallback to the batch's cluster-agnostic spline (too few anchor events). */
  source: 'cluster' | 'global';
  anchorEvents: number;
  /** [channel][quantile] in transformed units; null for a global fallback */
  quantiles: number[][] | null;
  /** One spline per channel; null for a global fallback */
  splines: CytoNormSpline[] | null;
}

export interface CytoNormBatchModel {
  batchId: string;
  /** Anchor events used for fitting, after subsampling and removal of non-finite rows */
  anchorEvents: number;
  /** Cluster-agnostic splines: coarse alignment before clustering, and sparse-cluster fallback */
  globalSplines: CytoNormSpline[];
  clusters: CytoNormClusterMap[];
}

export interface CytoNormChannelAlignment {
  /** Mean pairwise between-batch Wasserstein-1 of the anchors before normalization (transformed units) */
  emdBefore: number;
  emdAfter: number;
  /** 1 - after/before; null when the batches were already identical. Negative means worse. */
  emdReduction: number | null;
  /** Same quantities for one batch against all the others */
  byBatch: Array<{
    batchId: string;
    emdBefore: number;
    emdAfter: number;
    emdReduction: number | null;
  }>;
}

/** Plain-JSON model: JSON.parse(JSON.stringify(model)) reproduces bit-identical output. */
export interface CytoNormModel {
  schemaVersion: '1.0.0';
  method: 'cytonorm-quantile-pchip';
  channels: string[];
  /** Transform frozen at fit time for every channel, shared by all batches */
  transforms: Record<string, TransformSpec>;
  quantiles: number[];
  /** Effective cluster count (can be below the request when anchors have few distinct events) */
  numClusters: number;
  seed: number;
  /** [cluster][channel] in coarse-aligned transformed space */
  centroids: number[][];
  /** [cluster][channel][quantile]; null when the cluster falls back to global splines everywhere */
  goalQuantiles: Array<number[][] | null>;
  batches: CytoNormBatchModel[];
  /**
   * Per cluster, the coefficient of variation across batches of its share of anchor events. Anchors
   * are replicates, so shares should agree; a high value means the cluster captured batch effect
   * rather than cell type, and numClusters should be lowered.
   */
  clusterAbundanceCv: number[];
  /** In-sample anchor alignment QC, keyed by channel */
  alignment: Record<string, CytoNormChannelAlignment>;
}

export interface FitCytoNormOptions {
  anchorControlsByBatch: Record<string, FcsDataset>;
  channels: string[];
  /** Keyed by the requested channel name or the resolved $PnN */
  transforms?: Record<string, TransformSpec>;
  numClusters?: number;
  quantiles?: number[];
  maxAnchorEventsPerBatch?: number;
  seed?: number;
}

export interface CytoNormChannelShift {
  /** Mean change across finite events, in transformed (analysis-space) units */
  meanDelta: number;
  /** Anchor EMD reduction for this batch from the fit; the sample itself has no batch reference. */
  emdReduction?: number;
}

export interface ApplyCytoNormResult {
  dataset: FcsDataset;
  clusterAssignments: Uint16Array;
  channelShifts: Record<string, CytoNormChannelShift>;
}

function finiteSorted(values: ArrayLike<number>): Float64Array {
  const out = new Float64Array(values.length);
  let n = 0;
  for (let i = 0; i < values.length; i++) {
    if (Number.isFinite(values[i])) out[n++] = values[i];
  }
  return out.subarray(0, n).sort();
}

function wassersteinSorted(a: Float64Array, b: Float64Array): number {
  const na = a.length;
  const nb = b.length;
  if (na === 0 || nb === 0) return Number.NaN;
  let i = 0;
  let j = 0;
  let prev = Math.min(a[0], b[0]);
  let total = 0;
  while (i < na || j < nb) {
    const next = j >= nb || (i < na && a[i] <= b[j]) ? a[i] : b[j];
    total += Math.abs(i / na - j / nb) * (next - prev);
    while (i < na && a[i] === next) i++;
    while (j < nb && b[j] === next) j++;
    prev = next;
  }
  return total;
}

/**
 * Exact 1D Earth Mover's Distance: the integral of |F_a - F_b| between empirical CDFs.
 * Sample sizes may differ; non-finite values are ignored; NaN if either side has no finite value.
 */
export function computeWasserstein1D(a: ArrayLike<number>, b: ArrayLike<number>): number {
  return wassersteinSorted(finiteSorted(a), finiteSorted(b));
}

/** Linear-interpolation quantile (R type 7). */
function quantileSorted(sorted: Float64Array, q: number): number {
  const h = (sorted.length - 1) * q;
  const lo = Math.floor(h);
  const hi = Math.min(sorted.length - 1, lo + 1);
  return sorted[lo] + (h - lo) * (sorted[hi] - sorted[lo]);
}

function buildMonotoneSpline(
  source: readonly number[],
  goal: readonly number[],
  transform: TransformSpec,
): CytoNormSpline {
  // Collapse tied source quantiles (point masses such as CyTOF zeros or a log floor).
  const x: number[] = [];
  const y: number[] = [];
  const tol = 1e-9 * Math.max(1, Math.abs(source[0]), Math.abs(source[source.length - 1]));
  for (let i = 0; i < source.length; ) {
    let j = i;
    let sx = 0;
    let sy = 0;
    while (j < source.length && source[j] - source[i] <= tol) {
      sx += source[j];
      sy += goal[j];
      j++;
    }
    x.push(sx / (j - i));
    y.push(sy / (j - i));
    i = j;
  }
  const n = x.length;
  // Tied goal quantiles would flatten the curve; keep a small positive slope so ranks survive.
  for (let i = 1; i < n; i++) {
    const relFloor = Math.max(1, Math.abs(y[i - 1])) * 1e-12;
    const step = Math.max(1e-6 * (x[i] - x[i - 1]), relFloor);
    y[i] = Math.max(y[i], y[i - 1] + step);
  }
  if (n === 1) return { x, y, m: [1], tailSlope: 1 };

  const secant: number[] = [];
  for (let i = 0; i < n - 1; i++) secant.push((y[i + 1] - y[i]) / (x[i + 1] - x[i]));
  const m: number[] = [secant[0]];
  for (let i = 1; i < n - 1; i++) m.push((secant[i - 1] + secant[i]) / 2);
  m.push(secant[n - 2]);
  // Fritsch & Carlson (1980) §4 downward-closed radius-3 circle limiter, matching R splinefun(method = "monoH.FC").
  // Enforcing alpha^2 + beta^2 <= 9 guarantees alpha, beta <= 3 so subsequent shrinkage of m[i+1] on
  // interval i+1 strictly preserves monotonicity on interval i (P0-FC2-3 / P1-FC-1).
  for (let i = 0; i < n - 1; i++) {
    if (secant[i] === 0) {
      m[i] = 0;
      m[i + 1] = 0;
      continue;
    }
    const alpha = m[i] / secant[i];
    const beta = m[i + 1] / secant[i];
    const r2 = alpha * alpha + beta * beta;
    if (r2 > 9) {
      const tau = (3 * secant[i]) / Math.sqrt(r2);
      m[i] = tau * alpha;
      m[i + 1] = tau * beta;
    }
  }
  // Never extrapolate a fitted slope on a log-like scale: for a marker that is negative in the
  // anchors it is a ratio of noise widths, and would move bright cells by orders of magnitude.
  if (transform.type !== 'linear') return { x, y, m, tailSlope: 1 };
  const span = (y[n - 1] - y[0]) / (x[n - 1] - x[0]);
  return { x, y, m, tailSlope: Math.min(MAX_TAIL_SLOPE, Math.max(MIN_TAIL_SLOPE, span)) };
}

function evalSpline(s: CytoNormSpline, v: number): number {
  const { x, y, m } = s;
  const last = x.length - 1;
  if (v <= x[0]) return y[0] + (v - x[0]) * s.tailSlope;
  if (v >= x[last]) return y[last] + (v - x[last]) * s.tailSlope;
  let i = 0;
  while (v >= x[i + 1]) i++;
  const h = x[i + 1] - x[i];
  const t = (v - x[i]) / h;
  const u = 1 - t;
  return (
    y[i] * (1 + 2 * t) * u * u +
    h * m[i] * t * u * u +
    y[i + 1] * t * t * (3 - 2 * t) -
    h * m[i + 1] * t * t * u
  );
}

interface ScalarTransform {
  forward(v: number): number;
  inverse(v: number): number;
  /** Raw values below this are clamped by the forward transform (log10 floor) */
  floorRaw: number;
}

/** Double-precision scalar transforms, resolving the Logicle scale once per channel. */
function compileTransform(spec: TransformSpec): ScalarTransform {
  if (spec.type === 'logicle') {
    const scale = getLogicleScale(spec);
    return {
      forward: (v) => scale.scale(v),
      inverse: (v) => scale.inverse(v),
      floorRaw: -Infinity,
    };
  }
  if (spec.type === 'hyperlog') {
    const scale = getHyperlogScale(spec);
    return {
      forward: (v) => scale.scale(v),
      inverse: (v) => scale.inverse(v),
      floorRaw: -Infinity,
    };
  }
  const forward = (v: number): number => forwardTransformValue(v, spec);
  const inverse = (v: number): number => inverseTransformValue(v, spec);
  const rawFloor = spec.type === 'log10' && spec.floor !== undefined ? inverse(forward(-Number.MAX_VALUE)) : -Infinity;
  return {
    forward,
    inverse,
    floorRaw: Number.isFinite(rawFloor) ? rawFloor : -Infinity,
  };
}

function assertInvertibleTransform(channel: string, spec: TransformSpec): void {
  let ok = Boolean(spec && typeof spec === 'object');
  if (ok && spec.type === 'linear') {
    const span = (spec.max ?? 262144) - (spec.min ?? 0);
    ok = Number.isFinite(span) && span !== 0;
  } else if (ok && spec.type === 'log10') {
    const span = (spec.maxDecade ?? 5.5) - (spec.minDecade ?? 0);
    ok = Number.isFinite(span) && span > 0;
  } else if (ok && spec.type === 'arcsinh') {
    ok = Number.isFinite(spec.cofactor) && spec.cofactor > 0;
    if (spec.min !== undefined || spec.max !== undefined) {
      const lo = spec.min ?? 0;
      const hi = spec.max ?? 1;
      ok = ok && Number.isFinite(lo) && Number.isFinite(hi) && lo !== hi;
    }
  } else if (ok && spec.type === 'logicle') {
    try {
      getLogicleScale(spec);
    } catch {
      ok = false;
    }
  } else if (ok && spec.type === 'hyperlog') {
    try {
      getHyperlogScale(spec);
    } catch {
      ok = false;
    }
  } else {
    ok = false;
  }
  if (!ok) throw new Error(`Transform for channel "${channel}" is degenerate and cannot be inverted`);
}

/** Index of the nearest centroid; non-finite coordinates are ignored and distances are scale-normalized to prevent diff*diff overflow on >1.34e154 scales. */
function nearestCentroid(point: Float64Array, offset: number, centroids: number[][]): number {
  let best = 0;
  let bestDist = Infinity;
  for (let c = 0; c < centroids.length; c++) {
    const centroid = centroids[c];
    let maxAbs = 0;
    for (let j = 0; j < centroid.length; j++) {
      const diff = point[offset + j] - centroid[j];
      if (Number.isFinite(diff)) {
        const a = Math.abs(diff);
        if (a > maxAbs) maxAbs = a;
      }
    }
    let dist: number;
    if (maxAbs === 0) {
      dist = 0;
    } else {
      const inv = 1 / maxAbs;
      let sumSq = 0;
      for (let j = 0; j < centroid.length; j++) {
        const diff = point[offset + j] - centroid[j];
        if (Number.isFinite(diff)) {
          const s = diff * inv;
          sumSq += s * s;
        }
      }
      dist = maxAbs * Math.sqrt(sumSq);
    }
    if (dist < bestDist) {
      bestDist = dist;
      best = c;
    }
  }
  return best;
}

/** Seeded k-means++ with restarts on a row-major n x d matrix of finite values. */
function kMeans(data: Float64Array, d: number, k: number, rng: SeededRng): number[][] {
  const n = data.length / d;
  if (n <= 0) return [];
  // Normalize coordinates by maxAbs before squaring distances so large linear values (e.g. > 1e154)
  // never overflow (a - b)^2 to Infinity and collapse centroids to [] (P1-FC-1).
  let maxAbs = 0;
  for (let i = 0; i < data.length; i++) {
    const av = Math.abs(data[i]);
    if (Number.isFinite(av) && av > maxAbs) maxAbs = av;
  }
  const scale = maxAbs > 0 ? maxAbs : 1;
  const invScale = 1 / scale;
  const scaled = new Float64Array(data.length);
  for (let i = 0; i < data.length; i++) scaled[i] = data[i] * invScale;

  const row = (i: number): number[] => Array.from(scaled.subarray(i * d, i * d + d));
  let best: number[][] = [];
  let bestInertia = Infinity;

  for (let restart = 0; restart < (k === 1 ? 1 : KMEANS_RESTARTS); restart++) {
    let centroids = [row(Math.min(n - 1, Math.floor(rng.next() * n)))];
    const minDist = new Float64Array(n).fill(Infinity);
    while (centroids.length < k) {
      const latest = centroids[centroids.length - 1];
      let total = 0;
      for (let i = 0; i < n; i++) {
        let dist = 0;
        for (let j = 0; j < d; j++) dist += (scaled[i * d + j] - latest[j]) ** 2;
        if (dist < minDist[i]) minDist[i] = dist;
        total += minDist[i];
      }
      if (!(total > 0) || !Number.isFinite(total)) break; // fewer distinct events than requested clusters
      let target = rng.next() * total;
      let pick = -1;
      for (let i = 0; i < n; i++) {
        if (minDist[i] === 0) continue;
        pick = i;
        target -= minDist[i];
        if (target <= 0) break;
      }
      if (pick < 0) break;
      centroids.push(row(pick));
    }

    const labels = new Int32Array(n).fill(-1);
    for (let iter = 0; iter < KMEANS_MAX_ITER; iter++) {
      let changed = false;
      const sums = centroids.map(() => new Float64Array(d));
      const counts = new Float64Array(centroids.length);
      for (let i = 0; i < n; i++) {
        const c = nearestCentroid(scaled, i * d, centroids);
        if (c !== labels[i]) {
          labels[i] = c;
          changed = true;
        }
        counts[c]++;
        const sum = sums[c];
        for (let j = 0; j < d; j++) sum[j] += scaled[i * d + j];
      }
      if (!changed) break;
      centroids = centroids.map((old, c) =>
        counts[c] > 0 ? Array.from(sums[c], (s) => s / counts[c]) : old,
      );
    }

    let inertia = 0;
    for (let i = 0; i < n; i++) {
      const c = centroids[nearestCentroid(scaled, i * d, centroids)];
      for (let j = 0; j < d; j++) inertia += (scaled[i * d + j] - c[j]) ** 2;
    }
    if (best.length === 0 || inertia < bestInertia) {
      bestInertia = inertia;
      best = centroids;
    }
  }
  return best.map((c) => c.map((v) => v * scale));
}

/** Uniform sample without replacement (partial Fisher-Yates), all indices if within the limit. */
function sampleIndices(n: number, limit: number, rng: SeededRng): Uint32Array {
  const idx = Uint32Array.from({ length: n }, (_, i) => i);
  if (n <= limit) return idx;
  for (let i = 0; i < limit; i++) {
    const j = i + Math.floor(rng.next() * (n - i));
    const tmp = idx[i];
    idx[i] = idx[j];
    idx[j] = tmp;
  }
  return idx.slice(0, limit).sort();
}

function resolveChannels(dataset: FcsDataset, channels: string[], context: string): number[] {
  const indices = channels.map((name) => {
    const idx = resolveChannelIndex(dataset, name);
    if (idx < 0) throw new Error(`CytoNorm channel "${name}" not found in ${context}`);
    return idx;
  });
  if (new Set(indices).size !== indices.length) {
    throw new Error(`CytoNorm channels resolve to duplicate columns in ${context}`);
  }
  return indices;
}

function reduction(before: number, after: number): number | null {
  return before > 1e-12 ? 1 - after / before : null;
}

/**
 * Learn per-batch, per-cluster quantile splines from anchor controls (one per batch).
 * Deterministic for a given seed and independent of the key order of `anchorControlsByBatch`.
 *
 * Clustering uses Euclidean distance in transformed units without rescaling, so custom transforms
 * should put channels on comparable scales (the defaults map to roughly [0, 1]).
 *
 * Intensities outside the anchor range are only shifted by the edge of the learned curve, not truly
 * corrected, so bridge controls should express every marker that matters (e.g. include a stimulated
 * aliquot for activation markers).
 *
 * Asking for more clusters than there are cell populations is harmless when a batch effect is shared
 * by all cells, but splits populations unevenly when it is population-specific. Check
 * `clusterAbundanceCv` and lower `numClusters` if values are high.
 */
export function fitCytoNormModel(options: FitCytoNormOptions): CytoNormModel {
  const { anchorControlsByBatch, channels } = options;
  const batchIds = Object.keys(anchorControlsByBatch).sort();
  if (batchIds.length < 2) {
    throw new Error(`CytoNorm needs anchor controls from at least 2 batches, got ${batchIds.length}`);
  }
  if (channels.length === 0) throw new Error('CytoNorm needs at least one channel to normalize');

  const requestedClusters = options.numClusters ?? 8;
  if (!Number.isInteger(requestedClusters) || requestedClusters < 1 || requestedClusters > 65535) {
    throw new Error(`numClusters must be an integer in [1, 65535], got ${requestedClusters}`);
  }
  const quantiles = Array.from(new Set(options.quantiles ?? DEFAULT_CYTONORM_QUANTILES)).sort(
    (a, b) => a - b,
  );
  if (quantiles.length < 2 || quantiles.some((q) => !(q >= 0 && q <= 1))) {
    throw new Error('quantiles must contain at least 2 distinct values in [0, 1]');
  }
  const maxEvents = options.maxAnchorEventsPerBatch ?? 20_000;
  if (!(maxEvents >= 1)) throw new Error('maxAnchorEventsPerBatch must be >= 1');
  const seed = options.seed ?? 42;
  const rng = new SeededRng(seed);

  const d = channels.length;
  const columnIdx = batchIds.map((id) =>
    resolveChannels(anchorControlsByBatch[id], channels, `anchor for batch "${id}"`),
  );

  const transforms: Record<string, TransformSpec> = {};
  const compiled = channels.map((name, j) => {
    // $PnR can differ between batches; the widest one sets a single shared transform.
    let widest = 0;
    const metas = batchIds.map((id, b) => anchorControlsByBatch[id].channels[columnIdx[b][j]]);
    for (let b = 1; b < metas.length; b++) if (metas[b].range > metas[widest].range) widest = b;
    const meta = metas[widest];
    const custom = options.transforms ?? {};
    const spec = Object.hasOwn(custom, name)
      ? custom[name]
      : Object.hasOwn(custom, meta.name)
        ? custom[meta.name]
        : defaultTransformForChannel(meta, anchorControlsByBatch[batchIds[widest]].modality);
    assertInvertibleTransform(name, spec);
    transforms[name] = { ...spec };
    return compileTransform(spec);
  });

  const specs = channels.map((name) => transforms[name]);

  // Transformed anchors, row-major; rows with any non-finite value are not used for fitting.
  const anchors = batchIds.map((id, b) => {
    const ds = anchorControlsByBatch[id];
    const cols = columnIdx[b].map((idx) => ds.columns[idx]);
    const picked = sampleIndices(ds.eventCount, Math.floor(maxEvents), rng);
    const rows = new Float64Array(picked.length * d);
    let n = 0;
    for (const e of picked) {
      let ok = true;
      for (let j = 0; j < d && ok; j++) {
        const v = compiled[j].forward(cols[j][e]);
        ok = Number.isFinite(v);
        rows[n * d + j] = v;
      }
      if (ok) n++;
    }
    if (n === 0) throw new Error(`Anchor for batch "${id}" has no events with finite values`);
    return { rows: rows.subarray(0, n * d), n };
  });

  const columnOf = (rows: Float64Array, j: number, keep?: (i: number) => boolean): Float64Array => {
    const n = rows.length / d;
    const out = new Float64Array(n);
    let m = 0;
    for (let i = 0; i < n; i++) if (!keep || keep(i)) out[m++] = rows[i * d + j];
    return out.subarray(0, m).sort();
  };
  const meanVectors = (vectors: number[][]): number[] =>
    quantiles.map((_, q) => vectors.reduce((s, v) => s + v[q], 0) / vectors.length);

  // Stage 1: cluster-agnostic alignment of each batch.
  const sortedBefore = anchors.map(({ rows }) => channels.map((_, j) => columnOf(rows, j)));
  const globalQuantiles = sortedBefore.map((cols) =>
    cols.map((col) => quantiles.map((q) => quantileSorted(col, q))),
  );
  const globalGoal = channels.map((_, j) => meanVectors(globalQuantiles.map((g) => g[j])));
  const globalSplines = globalQuantiles.map((g) =>
    g.map((qs, j) => buildMonotoneSpline(qs, globalGoal[j], specs[j])),
  );

  // Stage 2: cluster the coarse-aligned pool.
  const aligned = anchors.map(({ rows }, b) =>
    rows.map((v, i) => evalSpline(globalSplines[b][i % d], v)),
  );
  const pooled = new Float64Array(aligned.reduce((s, a) => s + a.length, 0));
  let offset = 0;
  for (const a of aligned) {
    pooled.set(a, offset);
    offset += a.length;
  }
  const centroids = kMeans(pooled, d, requestedClusters, rng);
  const k = centroids.length;
  const labels = aligned.map((rows, b) =>
    Uint16Array.from({ length: anchors[b].n }, (_, i) => nearestCentroid(rows, i * d, centroids)),
  );

  // Stage 3: per-cluster quantile splines on the unaligned values.
  const batches: CytoNormBatchModel[] = batchIds.map((batchId, b) => ({
    batchId,
    anchorEvents: anchors[b].n,
    globalSplines: globalSplines[b],
    clusters: [],
  }));
  const goalQuantiles: Array<number[][] | null> = [];
  for (let c = 0; c < k; c++) {
    const counts = labels.map((l) => l.reduce((s, v) => s + (v === c ? 1 : 0), 0));
    const usable = counts.map((n) => n >= MIN_ANCHOR_EVENTS_PER_CLUSTER);
    // A goal built from one batch is just that batch, so such clusters go global everywhere.
    const hasGoal = usable.filter(Boolean).length >= 2;
    const clusterQuantiles = labels.map((l, b) =>
      hasGoal && usable[b]
        ? channels.map((_, j) => {
            const col = columnOf(anchors[b].rows, j, (i) => l[i] === c);
            return quantiles.map((q) => quantileSorted(col, q));
          })
        : null,
    );
    const present = clusterQuantiles.filter((q): q is number[][] => q !== null);
    const goal = hasGoal ? channels.map((_, j) => meanVectors(present.map((q) => q[j]))) : null;
    goalQuantiles.push(goal);
    clusterQuantiles.forEach((qs, b) => {
      batches[b].clusters.push({
        source: qs && goal ? 'cluster' : 'global',
        anchorEvents: counts[b],
        quantiles: qs,
        splines: qs && goal ? qs.map((q, j) => buildMonotoneSpline(q, goal[j], specs[j])) : null,
      });
    });
  }

  const clusterAbundanceCv = centroids.map((_, c) => {
    const shares = batches.map((b) => b.clusters[c].anchorEvents / b.anchorEvents);
    const avg = shares.reduce((s, v) => s + v, 0) / shares.length;
    const ss = shares.reduce((s, v) => s + (v - avg) ** 2, 0);
    return avg > 0 ? Math.sqrt(ss / (shares.length - 1)) / avg : 0;
  });

  // In-sample alignment QC on the anchors.
  const sortedAfter = anchors.map(({ rows }, b) => {
    const warped = rows.map((v, i) => {
      const map = batches[b].clusters[labels[b][Math.floor(i / d)]];
      return evalSpline((map.splines ?? globalSplines[b])[i % d], v);
    });
    return channels.map((_, j) => columnOf(warped, j));
  });
  const alignment: Record<string, CytoNormChannelAlignment> = {};
  channels.forEach((name, j) => {
    const before = batchIds.map(() => 0);
    const after = batchIds.map(() => 0);
    for (let a = 0; a < batchIds.length; a++) {
      for (let b = a + 1; b < batchIds.length; b++) {
        const pre = wassersteinSorted(sortedBefore[a][j], sortedBefore[b][j]);
        const post = wassersteinSorted(sortedAfter[a][j], sortedAfter[b][j]);
        before[a] += pre;
        before[b] += pre;
        after[a] += post;
        after[b] += post;
      }
    }
    const others = batchIds.length - 1;
    const mean = (v: number[]): number => v.reduce((s, x) => s + x, 0) / (others * v.length);
    alignment[name] = {
      emdBefore: mean(before),
      emdAfter: mean(after),
      emdReduction: reduction(mean(before), mean(after)),
      byBatch: batchIds.map((batchId, b) => ({
        batchId,
        emdBefore: before[b] / others,
        emdAfter: after[b] / others,
        emdReduction: reduction(before[b], after[b]),
      })),
    };
  });

  return {
    schemaVersion: '1.0.0',
    method: 'cytonorm-quantile-pchip',
    channels: [...channels],
    transforms,
    quantiles,
    numClusters: k,
    seed,
    centroids,
    goalQuantiles,
    batches,
    clusterAbundanceCv,
    alignment,
  };
}

function assertValidSpline(s: unknown, label: string): asserts s is CytoNormSpline {
  if (!s || typeof s !== 'object') {
    throw new Error(`Invalid CytoNorm spline (${label}): expected object`);
  }
  const sp = s as CytoNormSpline;
  if (
    !Array.isArray(sp.x) ||
    !Array.isArray(sp.y) ||
    !Array.isArray(sp.m) ||
    sp.x.length === 0 ||
    sp.x.length !== sp.y.length ||
    sp.x.length !== sp.m.length
  ) {
    throw new Error(
      `Invalid CytoNorm spline (${label}): x, y, and m must be equal-length non-empty arrays`,
    );
  }
  if (typeof sp.tailSlope !== 'number' || !Number.isFinite(sp.tailSlope) || sp.tailSlope <= 0) {
    throw new Error(`Invalid CytoNorm spline (${label}): tailSlope must be a positive finite number`);
  }
  for (let i = 0; i < sp.x.length; i++) {
    if (!Number.isFinite(sp.x[i]) || !Number.isFinite(sp.y[i]) || !Number.isFinite(sp.m[i])) {
      throw new Error(`Invalid CytoNorm spline (${label}): knot ${i} contains non-finite value`);
    }
    if (sp.m[i] < 0) {
      throw new Error(
        `Invalid CytoNorm spline (${label}): tangent m[${i}] (${sp.m[i]}) must be non-negative for monotone warping`,
      );
    }
    if (i > 0) {
      if (!(sp.x[i] > sp.x[i - 1])) {
        throw new Error(`Invalid CytoNorm spline (${label}): knot x values must be strictly increasing`);
      }
      if (!(sp.y[i] >= sp.y[i - 1])) {
        throw new Error(
          `Invalid CytoNorm spline (${label}): knot y values must be monotone non-decreasing (rank-inverting spline rejected)`,
        );
      }
    }
  }
  // Verify Fritsch-Carlson (1980) monotonicity conditions on every interval
  for (let i = 0; i < sp.x.length - 1; i++) {
    const h = sp.x[i + 1] - sp.x[i];
    const secant = (sp.y[i + 1] - sp.y[i]) / h;
    if (secant === 0) {
      if (sp.m[i] !== 0 || sp.m[i + 1] !== 0) {
        throw new Error(
          `Invalid CytoNorm spline (${label}): flat interval [${i}, ${i + 1}] requires zero tangents`,
        );
      }
    } else {
      const alpha = sp.m[i] / secant;
      const beta = sp.m[i + 1] / secant;
      // Fritsch-Carlson radius-3 circle (and monotonicity domain) guard
      if (alpha < 0 || beta < 0 || alpha * alpha + beta * beta > 9 + 1e-4) {
        throw new Error(
          `Invalid CytoNorm spline (${label}): tangents on interval [${i}, ${i + 1}] violate Fritsch-Carlson monotonicity bound (alpha^2 + beta^2 = ${(alpha * alpha + beta * beta).toFixed(4)} > 9)`,
        );
      }
    }
  }
}

export function assertValidCytoNormModel(model: unknown): asserts model is CytoNormModel {
  if (!model || typeof model !== 'object') {
    throw new Error('Invalid CytoNorm model: expected object');
  }
  const m = model as CytoNormModel;
  if (m.schemaVersion !== '1.0.0') {
    throw new Error(`Unsupported CytoNorm model schemaVersion "${String(m.schemaVersion)}"`);
  }
  if (m.method !== undefined && m.method !== 'cytonorm-quantile-pchip') {
    throw new Error(`Unsupported CytoNorm model method "${String(m.method)}"`);
  }
  if (!Array.isArray(m.channels) || m.channels.length === 0 || m.channels.some((c) => typeof c !== 'string' || !c)) {
    throw new Error('Invalid CytoNorm model: channels must be a non-empty string array');
  }
  if (new Set(m.channels).size !== m.channels.length) {
    throw new Error('Invalid CytoNorm model: channels must not contain duplicates');
  }
  const d = m.channels.length;
  if (!m.transforms || typeof m.transforms !== 'object') {
    throw new Error('Invalid CytoNorm model: transforms map is missing');
  }
  for (const ch of m.channels) {
    if (!Object.hasOwn(m.transforms, ch) || !m.transforms[ch] || typeof m.transforms[ch] !== 'object') {
      throw new Error(`Invalid CytoNorm model: missing transform spec for channel "${ch}"`);
    }
    assertInvertibleTransform(ch, m.transforms[ch]);
  }
  if (!Array.isArray(m.centroids) || m.centroids.length === 0) {
    throw new Error('Invalid CytoNorm model: centroids must be a non-empty 2D array');
  }
  const k = m.centroids.length;
  for (let c = 0; c < k; c++) {
    const row = m.centroids[c];
    if (!Array.isArray(row) || row.length !== d || row.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
      throw new Error(`Invalid CytoNorm model: centroid[${c}] must have ${d} finite numbers`);
    }
  }
  if (!Array.isArray(m.batches) || m.batches.length === 0) {
    throw new Error('Invalid CytoNorm model: batches must be a non-empty array');
  }
  const seenBatchIds = new Set<string>();
  for (const b of m.batches) {
    if (!b || typeof b !== 'object' || typeof b.batchId !== 'string' || !b.batchId) {
      throw new Error('Invalid CytoNorm model: each batch requires a non-empty batchId');
    }
    if (seenBatchIds.has(b.batchId)) {
      throw new Error(`Invalid CytoNorm model: duplicate batchId "${b.batchId}"`);
    }
    seenBatchIds.add(b.batchId);
    if (!Array.isArray(b.globalSplines) || b.globalSplines.length !== d) {
      throw new Error(`Invalid CytoNorm model: batch "${b.batchId}" globalSplines length must equal ${d}`);
    }
    b.globalSplines.forEach((sp, j) => assertValidSpline(sp, `${b.batchId}.globalSplines[${j}]`));
    if (!Array.isArray(b.clusters) || b.clusters.length !== k) {
      throw new Error(`Invalid CytoNorm model: batch "${b.batchId}" clusters length must equal ${k}`);
    }
    b.clusters.forEach((cl, ci) => {
      if (!cl || typeof cl !== 'object') {
        throw new Error(`Invalid CytoNorm model: batch "${b.batchId}" cluster[${ci}] must be an object`);
      }
      if (cl.splines !== null) {
        if (!Array.isArray(cl.splines) || cl.splines.length !== d) {
          throw new Error(
            `Invalid CytoNorm model: batch "${b.batchId}" cluster[${ci}].splines must be null or length ${d}`,
          );
        }
        cl.splines.forEach((sp, j) => assertValidSpline(sp, `${b.batchId}.clusters[${ci}].splines[${j}]`));
      }
    });
  }
}

const CYTONORM_PROVENANCE_SYM = Symbol.for('flowcyto.cytonorm.provenance');

export function getCytoNormProvenance(
  dataset: FcsDataset,
): { batchId: string; seed: number } | undefined {
  return (dataset as unknown as Record<symbol, { batchId: string; seed: number } | undefined>)[
    CYTONORM_PROVENANCE_SYM
  ];
}

/**
 * Normalize one sample with its batch's splines. The input is not modified: normalized channels get
 * new buffers in raw units, and all other columns and channel metadata are carried over by reference.
 * Non-finite values pass through unchanged. Compensate or unmix before calling this.
 */
export function applyCytoNorm(
  dataset: FcsDataset,
  batchId: string,
  model: CytoNormModel,
): ApplyCytoNormResult {
  assertValidCytoNormModel(model);
  const batch = model.batches.find((b) => b.batchId === batchId);
  if (!batch) {
    throw new Error(
      `Batch "${batchId}" is not in the CytoNorm model (known: ${model.batches.map((b) => b.batchId).join(', ')})`,
    );
  }
  const { channels, centroids } = model;
  const d = channels.length;
  const n = dataset.eventCount;
  const columnIdx = resolveChannels(dataset, channels, `sample "${dataset.sampleName}"`);
  const compiled = channels.map((name) => compileTransform(model.transforms[name]));
  const splinesByCluster = batch.clusters.map((c) => c.splines ?? batch.globalSplines);

  const src = columnIdx.map((idx) => dataset.columns[idx]);
  const dst = src.map(() => new Float32Array(n));
  const clusterAssignments = new Uint16Array(n);
  const deltaSum = new Float64Array(d);
  const deltaCount = new Float64Array(d);

  const transformed = new Float64Array(Math.min(n, APPLY_CHUNK) * d);
  const aligned = new Float64Array(transformed.length);
  for (let start = 0; start < n; start += APPLY_CHUNK) {
    const size = Math.min(APPLY_CHUNK, n - start);
    for (let j = 0; j < d; j++) {
      const { forward } = compiled[j];
      const spline = batch.globalSplines[j];
      const col = src[j];
      for (let i = 0; i < size; i++) {
        const v = forward(col[start + i]);
        transformed[i * d + j] = v;
        aligned[i * d + j] = Number.isFinite(v) ? evalSpline(spline, v) : v;
      }
    }
    for (let i = 0; i < size; i++) {
      clusterAssignments[start + i] = nearestCentroid(aligned, i * d, centroids);
    }
    for (let j = 0; j < d; j++) {
      const { inverse, floorRaw } = compiled[j];
      const col = src[j];
      const out = dst[j];
      for (let i = 0; i < size; i++) {
        const raw = col[start + i];
        const v = transformed[i * d + j];
        if (!Number.isFinite(v)) {
          out[start + i] = raw;
          continue;
        }
        const warped = evalSpline(splinesByCluster[clusterAssignments[start + i]][j], v);
        deltaSum[j] += warped - v;
        deltaCount[j]++;
        // Below a log floor the transform is flat; shift with the floor so ranks are kept.
        // Clamp inverse output to finite Float32 bounds so extreme tail extrapolation never overflows to +/-Infinity (P2-FC-2).
        const invRaw = raw < floorRaw ? raw + (inverse(warped) - floorRaw) : inverse(warped);
        out[start + i] = clampFloat32FiniteOutput(invRaw);
      }
    }
  }

  const channelShifts: Record<string, CytoNormChannelShift> = {};
  channels.forEach((name, j) => {
    const shift: CytoNormChannelShift = {
      meanDelta: deltaCount[j] > 0 ? deltaSum[j] / deltaCount[j] : 0,
    };
    const emd = model.alignment[name]?.byBatch.find((b) => b.batchId === batchId)?.emdReduction;
    if (typeof emd === 'number') shift.emdReduction = emd;
    channelShifts[name] = shift;
  });

  const columns = [...dataset.columns];
  columnIdx.forEach((idx, j) => {
    columns[idx] = dst[j];
  });
  const outDataset: FcsDataset = {
    ...dataset,
    channels: dataset.channels.map((c) => ({ ...c })),
    keywords: { ...dataset.keywords },
    columns,
  };
  Object.defineProperty(outDataset, CYTONORM_PROVENANCE_SYM, {
    value: { batchId, seed: model.seed },
    enumerable: false,
    configurable: true,
  });
  return {
    dataset: outDataset,
    clusterAssignments,
    channelShifts,
  };
}
