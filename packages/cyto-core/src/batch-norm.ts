import { SeededRng } from '@flowcyto/cyto-data';
import { trainFlowSomFromMatrix } from './dimred.js';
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
 * CytoNorm batch normalization (Van Gassen et al., Cytometry A 2020).
 *
 * Bridge/anchor controls acquired in every batch are clustered with FlowSOM (10x10 batch SOM +
 * all-node average-linkage UPGMA metaclustering) on `clusterChannels` (defaulting to `channels`),
 * and for each (batch, cluster, channel) 99 anchor quantiles are mapped onto the cross-batch goal
 * with a Fritsch-Carlson monotone cubic spline (optionally boundary-pinned via `limit`).
 * Study samples are warped using their batch's splines only; clusters absent from a batch anchor
 * (`< 50` events) are left identity-mapped rather than warped with a mismatched global spline.
 */

export const DEFAULT_CYTONORM_QUANTILES: readonly number[] = Array.from(
  { length: 99 },
  (_, i) => (i + 1) / 100,
);

/** Minimum anchor events required in a (batch, cluster) cell to fit a cluster-specific spline. */
const MIN_ANCHOR_EVENTS_PER_CLUSTER = 50;
/** Default per-batch anchor cap for quantile estimation (keeps 100% of typical 100k clinical files). */
const DEFAULT_MAX_ANCHOR_EVENTS_PER_BATCH = 200_000;
/** Total balanced anchor event budget used to train the FlowSOM grid (keeps runtime < 1s). */
const SOM_TRAINING_MAX_TOTAL_EVENTS = 40_000;
const APPLY_CHUNK = 65_536;
const MIN_TAIL_SLOPE = 0.2;
const MAX_TAIL_SLOPE = 5;
const FLOAT32_MAX_FINITE = 3.4028234663852886e38;
export const CYTONORM_ABUNDANCE_CV_WARN = 0.3;
export const CYTONORM_MAX_BATCH_RATIO_WARN = 2.0;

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
  /**
   * 'cluster': per-cluster spline fitted from >=50 anchor events.
   * 'identity': sparse/missing cluster left unwarped (matching R CytoNorm identityFunction).
   * 'global': all-cluster fallback used only when no cluster reaches >=50 events across >=2 batches.
   */
  source: 'cluster' | 'global' | 'identity';
  anchorEvents: number;
  /** [channel][quantile] in transformed units; null for identity/global fallbacks */
  quantiles: number[][] | null;
  /** One spline per channel; null for identity/global fallbacks */
  splines: CytoNormSpline[] | null;
}

export interface CytoNormBatchModel {
  batchId: string;
  /** Anchor events used for fitting, after finite-row filtering and subsampling */
  anchorEvents: number;
  /** Cluster-agnostic splines (legacy / all-sparse fallback) */
  globalSplines: CytoNormSpline[];
  /** Optional per-clusterChannel median quantile translation applied only to clustering coordinates */
  clusterMedianShifts?: number[];
  clusters: CytoNormClusterMap[];
}

export interface CytoNormChannelAlignment {
  /** Mean pairwise between-batch Wasserstein-1 of the anchors before normalization (transformed units) */
  emdBefore: number;
  emdAfter: number;
  /** 1 - after/before; null when the batches were already identical. Negative means worse. */
  emdReduction: number | null;
  /** Event-weighted mean within-cluster between-batch EMD before normalization */
  withinClusterEmdBefore?: number;
  /** Event-weighted mean within-cluster between-batch EMD after normalization */
  withinClusterEmdAfter?: number;
  /** 1 - withinAfter/withinBefore; avoids marginal cancellation illusions */
  withinClusterEmdReduction?: number | null;
  /** Same quantities for one batch against all the others */
  byBatch: Array<{
    batchId: string;
    emdBefore: number;
    emdAfter: number;
    emdReduction: number | null;
  }>;
}

export interface CytoNormClusterScaling {
  /** Per-clustering-channel lower winsorization clip (q001) */
  lo: number[];
  /** Per-clustering-channel upper winsorization clip (q999) */
  hi: number[];
  /** Per-clustering-channel 1 / max(1, hi - lo) preventing unbounded transforms from hijacking clustering */
  invScale: number[];
}

/** Plain-JSON model: JSON.parse(JSON.stringify(model)) reproduces bit-identical output. */
export interface CytoNormModel {
  schemaVersion: '1.0.0';
  method: 'cytonorm-quantile-pchip';
  channels: string[];
  /** Optional lineage/clustering channels (`colsToUse`); defaults to `channels` when omitted */
  clusterChannels?: string[];
  /** Optional spline boundary pinning limits `[lo, hi]` in transformed units (null disables pinning) */
  limit?: [number, number] | null;
  /** Whether clustering coordinates were pre-aligned before clustering (false for R-faithful FlowSOM) */
  preAlign?: boolean;
  /** Transform frozen at fit time for every normalized and clustering channel, shared by all batches */
  transforms: Record<string, TransformSpec>;
  quantiles: number[];
  /** Effective cluster count (can be below the request when anchors have few distinct events) */
  numClusters: number;
  seed: number;
  /** [cluster][clusterChannel] metacluster centroids in clustering space */
  centroids: number[][];
  /** Optional FlowSOM codebook node vectors [node][clusterChannel] in scaled clustering space */
  somCodebook?: number[][];
  /** Optional FlowSOM node-to-metacluster map aligned with `somCodebook` */
  somNodeToCluster?: number[];
  /** Optional winsorization + range scaling applied to clustering features prior to SOM lookup */
  clusterScaling?: CytoNormClusterScaling;
  /** [cluster][channel][quantile]; null when the cluster has no multi-batch goal */
  goalQuantiles: Array<number[][] | null>;
  batches: CytoNormBatchModel[];
  /**
   * Per cluster, the coefficient of variation across batches of its share of anchor events. Anchors
   * are replicates, so shares should agree; high values (>0.30) mean batch splitting or anchor dropout.
   */
  clusterAbundanceCv: number[];
  /** Per cluster, max(share_b) / min(share_b) across batches (null if absent in all batches, >2x warns) */
  clusterMaxBatchRatio?: Array<number | null>;
  /** In-sample anchor alignment QC, keyed by channel */
  alignment: Record<string, CytoNormChannelAlignment>;
  /** Diagnostic QC warnings (high CV, >2x batch ratio, identity/global fallbacks) */
  warnings?: string[];
}

export interface FitCytoNormOptions {
  anchorControlsByBatch: Record<string, FcsDataset>;
  channels: string[];
  /**
   * Optional subset (or distinct list) of stable lineage channels used exclusively for FlowSOM
   * clustering (`colsToUse` in R CytoNorm), separating clustering from normalized activation markers.
   */
  clusterChannels?: string[];
  /** Keyed by the requested channel name or the resolved $PnN */
  transforms?: Record<string, TransformSpec>;
  numClusters?: number;
  /** FlowSOM grid width/height (default 10 for a 10x10 = 100-node SOM) */
  gridSize?: number;
  quantiles?: number[];
  /**
   * Fixed identity boundary knots `[lo, hi]` in transformed units preventing tail blowup on
   * anchor-negative markers (matching R `CytoNorm` `limit`). Defaults to `[0, 1]` for bounded
   * non-linear transforms (Logicle/Hyperlog/Log10/bounded Arcsinh) and `null` for Linear/unbounded
   * Arcsinh. Pass `null` to disable boundary pinning explicitly.
   */
  limit?: [number, number] | null;
  /**
   * Location-only pre-alignment by the median quantile shift prior to clustering (default `true`):
   * removes uniform batch gain/offset shifts in clustering space without non-linear quantile tail
   * stretching, so anchor dropouts never fabricate phantom populations. Pass `false` to cluster
   * unaligned transformed coordinates directly.
   */
  preAlign?: boolean;
  maxAnchorEventsPerBatch?: number;
  seed?: number;
}

export interface CytoNormChannelShift {
  /** Mean change across finite events, in transformed (analysis-space) units */
  meanDelta: number;
  /** Fraction of finite study events outside the applied spline's fitted anchor knot span */
  extrapolatedFraction?: number;
  /** In-sample anchor EMD reduction for this batch from the fit (kept for backward compatibility) */
  emdReduction?: number;
  /** Explicit alias clarifying that the EMD reduction was measured in-sample on anchor controls */
  anchorEmdReduction?: number;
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

function defaultLimitForTransform(
  spec: TransformSpec,
  explicitLimit: [number, number] | null | undefined,
): [number, number] | null {
  if (explicitLimit !== undefined) return explicitLimit;
  if (spec.type === 'logicle' || spec.type === 'hyperlog' || spec.type === 'log10') {
    return [0, 1];
  }
  if (spec.type === 'arcsinh' && spec.min !== undefined && spec.max !== undefined) {
    return [0, 1];
  }
  return null;
}

function buildMonotoneSpline(
  rawSource: readonly number[],
  rawGoal: readonly number[],
  transform: TransformSpec,
  limit: [number, number] | null = null,
): CytoNormSpline {
  // Optionally pin boundary identity knots (lo, lo) / (hi, hi) strictly outside the data range,
  // matching R CytoNorm::QuantileNorm.train(..., limit = c(lo, hi)) without causing knot inversions.
  let source: number[] = Array.from(rawSource);
  let goal: number[] = Array.from(rawGoal);
  if (limit !== null && source.length > 0) {
    const [lo, hi] = limit;
    const minEnd = Math.min(source[0], goal[0]);
    const maxEnd = Math.max(source[source.length - 1], goal[goal.length - 1]);
    if (lo < minEnd - 1e-6) {
      source = [lo, ...source];
      goal = [lo, ...goal];
    }
    if (hi > maxEnd + 1e-6) {
      source = [...source, hi];
      goal = [...goal, hi];
    }
  }

  // Collapse only genuinely tied consecutive source knots using local relative tolerance (R07-P1-3):
  // never use global max(|source[last]|) which collapses normal knots when 1% spikes exist,
  // and never use an absolute 1e-9 floor which collapses tiny-scale linear channels.
  const x: number[] = [];
  const y: number[] = [];
  for (let i = 0; i < source.length; ) {
    let j = i + 1;
    let sx = source[i];
    let sy = goal[i];
    while (j < source.length) {
      const localScale = Math.max(Math.abs(source[i]), Math.abs(source[j]));
      const localTol = localScale > 0 ? 1e-12 * localScale : 0;
      if (source[j] - source[i] <= localTol) {
        sx += source[j];
        sy += goal[j];
        j++;
      } else {
        break;
      }
    }
    x.push(sx / (j - i));
    y.push(sy / (j - i));
    i = j;
  }
  const n = x.length;
  // Tied goal quantiles would flatten the curve; keep a tiny positive slope so ranks survive.
  for (let i = 1; i < n; i++) {
    const yScale = Math.max(Math.abs(y[i - 1]), Math.abs(y[i]));
    const relFloor = yScale > 0 ? yScale * 1e-12 : 1e-300;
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
  // Using Math.hypot prevents alpha^2 + beta^2 overflow to Infinity -> NaN on extreme linear slopes.
  for (let i = 0; i < n - 1; i++) {
    if (secant[i] === 0 || !Number.isFinite(secant[i])) {
      m[i] = 0;
      m[i + 1] = 0;
      continue;
    }
    const alpha = m[i] / secant[i];
    const beta = m[i + 1] / secant[i];
    const r = Math.hypot(alpha, beta);
    if (r > 3) {
      const tau = (3 * secant[i]) / r;
      m[i] = tau * alpha;
      m[i + 1] = tau * beta;
    }
  }
  // Never extrapolate a fitted slope on a log-like scale: for a marker that is negative in the
  // anchors it is a ratio of noise widths, and would move bright cells by orders of magnitude.
  if (transform.type !== 'linear') return { x, y, m, tailSlope: 1 };
  const span = (y[n - 1] - y[0]) / (x[n - 1] - x[0]);
  const safeSpan = Number.isFinite(span) ? span : 1;
  return { x, y, m, tailSlope: Math.min(MAX_TAIL_SLOPE, Math.max(MIN_TAIL_SLOPE, safeSpan)) };
}

function evalSpline(s: CytoNormSpline, v: number): number {
  const { x, y, m } = s;
  const last = x.length - 1;
  if (v <= x[0]) return y[0] + (v - x[0]) * s.tailSlope;
  if (v >= x[last]) return y[last] + (v - x[last]) * s.tailSlope;
  // Binary search for O(log nQ) evaluation on 99-knot splines
  let lo = 0;
  let hi = last - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (v >= x[mid]) lo = mid;
    else hi = mid - 1;
  }
  const h = x[lo + 1] - x[lo];
  const t = (v - x[lo]) / h;
  const u = 1 - t;
  return (
    y[lo] * (1 + 2 * t) * u * u +
    h * m[lo] * t * u * u +
    y[lo + 1] * t * t * (3 - 2 * t) -
    h * m[lo + 1] * t * t * u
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
  const rawFloor =
    spec.type === 'log10' && spec.floor !== undefined ? inverse(forward(-Number.MAX_VALUE)) : -Infinity;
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

/** Fast direct squared-Euclidean nearest vector on bounded/scaled finite coordinates (zero Math.sqrt). */
function nearestRowFlat(
  point: Float64Array,
  offset: number,
  tableFlat: Float64Array,
  numRows: number,
  d: number,
): number {
  let best = 0;
  let bestDist = Infinity;
  for (let r = 0; r < numRows; r++) {
    const offR = r * d;
    let dist = 0;
    for (let j = 0; j < d; j++) {
      const diff = point[offset + j] - tableFlat[offR + j];
      if (Number.isFinite(diff)) dist += diff * diff;
    }
    if (dist < bestDist) {
      bestDist = dist;
      best = r;
    }
  }
  return best;
}

/** Overflow-safe nearest centroid for legacy persisted models without `clusterScaling`. */
function nearestCentroidSafe(point: Float64Array, offset: number, centroids: number[][]): number {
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

/** Uniform sample without replacement (partial Fisher-Yates) from an index array, sorted ascending. */
function sampleFromPool(pool: Uint32Array, limit: number, rng: SeededRng): Uint32Array {
  const n = pool.length;
  if (n <= limit) return pool;
  const copy = Uint32Array.from(pool);
  for (let i = 0; i < limit; i++) {
    const j = i + Math.floor(rng.next() * (n - i));
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy.slice(0, limit).sort();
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

/** Apply winsorization [lo, hi] and invScale to one coordinate (non-finite values pass through). */
function scaleClusterValue(v: number, lo: number, hi: number, invScale: number): number {
  if (!Number.isFinite(v)) return v;
  const clipped = v < lo ? lo : v > hi ? hi : v;
  return (clipped - lo) * invScale;
}

/**
 * Average-linkage (UPGMA) hierarchical metaclustering over ALL SOM codebook nodes (matching R
 * FlowSOM::MetaClustering / ConsensusClusterPlus average linkage in CytoNorm 2.0.13).
 * Clustering all SOM nodes (including sparse topological bridge nodes) lets excess `numClusters`
 * above the true biological population count land on bridge nodes rather than slicing major
 * populations in half by batch, while preserving 0.15%-0.30% rare populations on 1 SOM node.
 */
function upgmaMetaclusterAllNodes(
  codebook: Float64Array,
  nodeCounts: Int32Array,
  numNodes: number,
  d: number,
  metaK: number,
): { nodeToMetaCluster: Int32Array; effectiveK: number } {
  const m = numNodes;
  const effectiveK = Math.max(1, Math.min(metaK, m));
  const alive = new Uint8Array(m).fill(1);
  const sz = new Int32Array(m).fill(1);
  const members: number[][] = Array.from({ length: m }, (_, u) => [u]);

  const dist = new Float64Array(m * m);
  for (let i = 0; i < m; i++) {
    const ui = i * d;
    for (let j = i + 1; j < m; j++) {
      const uj = j * d;
      let sumSq = 0;
      for (let f = 0; f < d; f++) {
        const diff = codebook[ui + f] - codebook[uj + f];
        sumSq += diff * diff;
      }
      const de = Math.sqrt(sumSq);
      dist[i * m + j] = de;
      dist[j * m + i] = de;
    }
  }

  let remaining = m;
  while (remaining > effectiveK) {
    let bestD = Infinity;
    let mergeA = -1;
    let mergeB = -1;
    for (let i = 0; i < m; i++) {
      if (!alive[i]) continue;
      const offI = i * m;
      for (let j = i + 1; j < m; j++) {
        if (!alive[j]) continue;
        const dij = dist[offI + j];
        if (dij < bestD) {
          bestD = dij;
          mergeA = i;
          mergeB = j;
        }
      }
    }
    if (mergeA < 0 || mergeB < 0) break;

    const sa = sz[mergeA];
    const sb = sz[mergeB];
    const sn = sa + sb;
    const offA = mergeA * m;
    const offB = mergeB * m;
    for (let c = 0; c < m; c++) {
      if (!alive[c] || c === mergeA || c === mergeB) continue;
      const dNew = (sa * dist[offA + c] + sb * dist[offB + c]) / sn;
      dist[offA + c] = dNew;
      dist[c * m + mergeA] = dNew;
    }
    sz[mergeA] = sn;
    for (const u of members[mergeB]) members[mergeA].push(u);
    members[mergeB] = [];
    alive[mergeB] = 0;
    remaining--;
  }

  // Canonical deterministic cluster IDs: descending total event count, tie-break by lowest node index.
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

  const nodeToMetaCluster = new Int32Array(numNodes);
  for (let cid = 0; cid < finalClusters.length; cid++) {
    for (const u of finalClusters[cid].nodes) {
      nodeToMetaCluster[u] = cid;
    }
  }
  return { nodeToMetaCluster, effectiveK: finalClusters.length };
}

/**
 * Learn per-batch, per-cluster quantile splines from anchor controls (one per batch).
 * Uses FlowSOM (10x10 batch SOM + all-node average-linkage UPGMA metaclustering) on
 * `clusterChannels` (defaulting to `channels`), 99 default quantiles, optional `limit` boundary
 * pinning, and identity fallback for sparse/absent clusters (matching Van Gassen et al. 2020 /
 * R CytoNorm 2.0.13).
 * Deterministic for a given seed and independent of the key order of `anchorControlsByBatch`.
 */
export function fitCytoNormModel(options: FitCytoNormOptions): CytoNormModel {
  const { anchorControlsByBatch, channels } = options;
  const batchIds = Object.keys(anchorControlsByBatch).sort();
  if (batchIds.length < 2) {
    throw new Error(`CytoNorm needs anchor controls from at least 2 batches, got ${batchIds.length}`);
  }
  if (channels.length === 0) throw new Error('CytoNorm needs at least one channel to normalize');

  const clusterChannels =
    options.clusterChannels && options.clusterChannels.length > 0
      ? [...options.clusterChannels]
      : [...channels];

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
  if (options.limit !== undefined && options.limit !== null) {
    const [lo, hi] = options.limit;
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || !(lo < hi)) {
      throw new Error(`limit must be a finite [lo, hi] pair with lo < hi, got [${lo}, ${hi}]`);
    }
  }
  const maxEvents = options.maxAnchorEventsPerBatch ?? DEFAULT_MAX_ANCHOR_EVENTS_PER_BATCH;
  if (!(maxEvents >= 1)) throw new Error('maxAnchorEventsPerBatch must be >= 1');
  const seed = options.seed ?? 42;
  const preAlign = options.preAlign ?? true;
  const rng = new SeededRng(seed);

  const d = channels.length;
  const dCluster = clusterChannels.length;
  const columnIdx = batchIds.map((id) =>
    resolveChannels(anchorControlsByBatch[id], channels, `anchor for batch "${id}"`),
  );
  const clusterColIdx = batchIds.map((id) =>
    resolveChannels(anchorControlsByBatch[id], clusterChannels, `anchor clusterChannels for batch "${id}"`),
  );

  // Resolve and freeze one shared invertible transform for every normalized and clustering channel.
  const allUniqueNames = Array.from(new Set([...channels, ...clusterChannels]));
  const transforms: Record<string, TransformSpec> = {};
  const compiledByName = new Map<string, ScalarTransform>();
  for (const name of allUniqueNames) {
    let widest = 0;
    const metas = batchIds.map((id) => {
      const ds = anchorControlsByBatch[id];
      const idx = resolveChannelIndex(ds, name);
      return ds.channels[idx];
    });
    for (let b = 1; b < metas.length; b++) {
      if (metas[b].range > metas[widest].range) widest = b;
    }
    const meta = metas[widest];
    const custom = options.transforms ?? {};
    const spec = Object.hasOwn(custom, name)
      ? custom[name]
      : Object.hasOwn(custom, meta.name)
        ? custom[meta.name]
        : defaultTransformForChannel(meta, anchorControlsByBatch[batchIds[widest]].modality);
    assertInvertibleTransform(name, spec);
    transforms[name] = { ...spec };
    compiledByName.set(name, compileTransform(spec));
  }

  const specs = channels.map((name) => transforms[name]);
  const compiledNorm = channels.map((name) => compiledByName.get(name)!);
  const compiledCluster = clusterChannels.map((name) => compiledByName.get(name)!);
  const resolvedLimits = specs.map((spec) => defaultLimitForTransform(spec, options.limit));

  // Filter non-finite rows BEFORE subsampling so sparse NaN contamination never wastes valid rows (R07-P2-2).
  // Require finite clustering coordinates; if strict all-channel finiteness yields >= min(50, N) rows use
  // those, otherwise preserve valid events on healthy channels and skip non-finite entries per channel.
  const anchors = batchIds.map((id, b) => {
    const ds = anchorControlsByBatch[id];
    const normCols = columnIdx[b].map((idx) => ds.columns[idx]);
    const clusCols = clusterColIdx[b].map((idx) => ds.columns[idx]);
    const strictValid: number[] = [];
    const partialValid: number[] = [];

    for (let e = 0; e < ds.eventCount; e++) {
      let allClusOk = true;
      for (let j = 0; j < dCluster; j++) {
        if (!Number.isFinite(clusCols[j][e])) {
          allClusOk = false;
          break;
        }
      }
      if (!allClusOk) {
        let anyNormOk = false;
        for (let j = 0; j < d; j++) {
          if (Number.isFinite(normCols[j][e])) {
            anyNormOk = true;
            break;
          }
        }
        if (anyNormOk) partialValid.push(e);
        continue;
      }
      let allNormOk = true;
      for (let j = 0; j < d; j++) {
        if (!Number.isFinite(normCols[j][e])) {
          allNormOk = false;
          break;
        }
      }
      if (allNormOk) strictValid.push(e);
      else partialValid.push(e);
    }

    const useStrict = strictValid.length >= Math.min(MIN_ANCHOR_EVENTS_PER_CLUSTER, ds.eventCount) || partialValid.length === 0;
    const candidatePool = useStrict
      ? Uint32Array.from(strictValid)
      : Uint32Array.from([...strictValid, ...partialValid].sort((x, y) => x - y));

    if (candidatePool.length === 0) {
      throw new Error(`Anchor for batch "${id}" has no events with finite values`);
    }

    const picked = sampleFromPool(candidatePool, Math.floor(maxEvents), rng);
    const normRows = new Float64Array(picked.length * d);
    const clusRows = new Float64Array(picked.length * dCluster);
    let n = 0;
    for (let idx = 0; idx < picked.length; idx++) {
      const e = picked[idx];
      let anyFinite = false;
      for (let j = 0; j < d; j++) {
        const raw = normCols[j][e];
        const v = Number.isFinite(raw) ? compiledNorm[j].forward(raw) : Number.NaN;
        if (Number.isFinite(v)) anyFinite = true;
        normRows[n * d + j] = Number.isFinite(v) ? v : Number.NaN;
      }
      for (let j = 0; j < dCluster; j++) {
        const raw = clusCols[j][e];
        const v = Number.isFinite(raw) ? compiledCluster[j].forward(raw) : Number.NaN;
        clusRows[n * dCluster + j] = Number.isFinite(v) ? v : Number.NaN;
      }
      if (anyFinite) n++;
    }
    if (n === 0) throw new Error(`Anchor for batch "${id}" has no events with finite values`);
    return {
      normRows: normRows.subarray(0, n * d),
      clusRows: clusRows.subarray(0, n * dCluster),
      n,
    };
  });

  const finiteColumnOf = (
    rows: Float64Array,
    width: number,
    j: number,
    keep?: (i: number) => boolean,
  ): Float64Array => {
    const n = rows.length / width;
    const out = new Float64Array(n);
    let m = 0;
    for (let i = 0; i < n; i++) {
      if (keep && !keep(i)) continue;
      const v = rows[i * width + j];
      if (Number.isFinite(v)) out[m++] = v;
    }
    return out.subarray(0, m).sort();
  };
  const meanVectors = (vectors: number[][]): number[] =>
    quantiles.map((_, q) => vectors.reduce((s, v) => s + v[q], 0) / vectors.length);

  // Stage 1: compute global per-batch quantiles & splines (used only if all clusters are sparse,
  // or if user explicitly opts into `preAlign: true` via bounded median shift).
  const sortedBefore = anchors.map(({ normRows }) =>
    channels.map((_, j) => finiteColumnOf(normRows, d, j)),
  );
  const globalQuantiles = sortedBefore.map((cols) =>
    cols.map((col) =>
      col.length > 0 ? quantiles.map((q) => quantileSorted(col, q)) : quantiles.map(() => 0),
    ),
  );
  const globalGoal = channels.map((_, j) => meanVectors(globalQuantiles.map((g) => g[j])));
  const globalSplines = globalQuantiles.map((g) =>
    g.map((qs, j) => buildMonotoneSpline(qs, globalGoal[j], specs[j], resolvedLimits[j])),
  );

  // Optional location-only pre-alignment (never non-linear quantile tail stretching!). A uniform batch
  // shift moves every quantile by the same amount, so take the median over the 1%..99% quantile
  // differences. The 50% quantile alone jumps from one peak to the other when a marker is positive in
  // about half of the events and the anchors differ by a few cells.
  const clusterMedianShifts: number[][] = batchIds.map(() => new Array<number>(dCluster).fill(0));
  if (preAlign) {
    for (let j = 0; j < dCluster; j++) {
      const batchQuantiles = anchors.map(({ clusRows }) => {
        const col = finiteColumnOf(clusRows, dCluster, j);
        return Array.from({ length: 99 }, (_, q) =>
          col.length > 0 ? quantileSorted(col, (q + 1) / 100) : 0,
        );
      });
      const goal = batchQuantiles[0].map(
        (_, q) => batchQuantiles.reduce((s, qs) => s + qs[q], 0) / batchQuantiles.length,
      );
      for (let b = 0; b < batchIds.length; b++) {
        const diffs = Float64Array.from(goal, (g, q) => g - batchQuantiles[b][q]).sort();
        clusterMedianShifts[b][j] = quantileSorted(diffs, 0.5);
      }
    }
  }

  // Build clustering feature arrays per batch (filling any channel-specific NaN with batch median for clustering only).
  const clusPrepared = anchors.map(({ clusRows, n }, b) => {
    const out = new Float64Array(n * dCluster);
    const colMedians = clusterChannels.map((_, j) => {
      const col = finiteColumnOf(clusRows, dCluster, j);
      return col.length > 0 ? quantileSorted(col, 0.5) : 0;
    });
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < dCluster; j++) {
        const raw = clusRows[i * dCluster + j];
        const base = Number.isFinite(raw) ? raw : colMedians[j];
        out[i * dCluster + j] = base + clusterMedianShifts[b][j];
      }
    }
    return out;
  });

  // Compute robust winsorization bounds [q001, q999] + span scaling invScale = 1 / max(1, hi - lo)
  // across balanced per-batch clustering data (eliminates 0.03% outlier hijack & unbounded arcsinh hijack,
  // while keeping [0, 1] Logicle/Hyperlog channels unscaled per Van Gassen et al. 2015!).
  const perBatchCap = Math.max(
    1,
    Math.floor(SOM_TRAINING_MAX_TOTAL_EVENTS / batchIds.length),
  );
  const somBatchSamples = anchors.map(({ n }, b) => {
    const pool = Uint32Array.from({ length: n }, (_, i) => i);
    // Balance training weight across batches when anchor sizes are very unequal
    const cap = Math.min(perBatchCap, n);
    const picked = sampleFromPool(pool, cap, rng);
    return { b, picked };
  });

  const somTotal = somBatchSamples.reduce((s, x) => s + x.picked.length, 0);
  const loBounds = new Array<number>(dCluster).fill(0);
  const hiBounds = new Array<number>(dCluster).fill(1);
  const invScales = new Array<number>(dCluster).fill(1);
  const colScratch = new Float64Array(somTotal);
  for (let j = 0; j < dCluster; j++) {
    let ptr = 0;
    for (const { b, picked } of somBatchSamples) {
      const src = clusPrepared[b];
      for (let i = 0; i < picked.length; i++) {
        colScratch[ptr++] = src[picked[i] * dCluster + j];
      }
    }
    const sorted = colScratch.subarray(0, ptr).sort();
    const lo = sorted.length > 0 ? quantileSorted(sorted, 0.001) : 0;
    const hi = sorted.length > 0 ? quantileSorted(sorted, 0.999) : 1;
    loBounds[j] = lo;
    hiBounds[j] = hi >= lo ? hi : lo;
    const span = hiBounds[j] - loBounds[j];
    invScales[j] = span > 1.0 ? 1.0 / span : 1.0;
  }
  const clusterScaling: CytoNormClusterScaling = {
    lo: loBounds,
    hi: hiBounds,
    invScale: invScales,
  };

  // Stage 2: FlowSOM clustering (10x10 default batch SOM + all-node UPGMA metaclustering)
  let k = 1;
  let centroids: number[][];
  let somCodebook: number[][] | undefined;
  let somNodeToCluster: number[] | undefined;
  let labels: Uint16Array[];

  if (requestedClusters === 1) {
    const meanVec = new Array<number>(dCluster).fill(0);
    let totalRows = 0;
    for (let b = 0; b < batchIds.length; b++) {
      const arr = clusPrepared[b];
      const n = anchors[b].n;
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < dCluster; j++) {
          meanVec[j] += scaleClusterValue(arr[i * dCluster + j], loBounds[j], hiBounds[j], invScales[j]);
        }
      }
      totalRows += n;
    }
    centroids = [meanVec.map((v) => (totalRows > 0 ? v / totalRows : 0))];
    labels = anchors.map(({ n }) => new Uint16Array(n));
  } else {
    const somTrain = new Float64Array(somTotal * dCluster);
    let rowPtr = 0;
    for (const { b, picked } of somBatchSamples) {
      const src = clusPrepared[b];
      for (let i = 0; i < picked.length; i++) {
        const srcOff = picked[i] * dCluster;
        const dstOff = rowPtr * dCluster;
        for (let j = 0; j < dCluster; j++) {
          somTrain[dstOff + j] = scaleClusterValue(
            src[srcOff + j],
            loBounds[j],
            hiBounds[j],
            invScales[j],
          );
        }
        rowPtr++;
      }
    }

    const defaultGrid = Math.max(10, Math.min(32, Math.ceil(Math.sqrt(requestedClusters))));
    const gridSize = options.gridSize ?? defaultGrid;
    const som = trainFlowSomFromMatrix(somTrain, somTotal, dCluster, {
      gridSize,
      metaClusters: requestedClusters,
      epochs: 10,
      seed,
    });
    const numNodes = som.gridSize * som.gridSize;
    // Compute per-SOM-node anchor counts across all finite anchor events first, then run
    // all-node average-linkage (UPGMA) metaclustering (matching R FlowSOM / CytoNorm 2.0.13).
    const scaledBuf = new Float64Array(dCluster);
    const nodeCounts = new Int32Array(numNodes);
    const eventBmus = anchors.map(({ n }, b) => {
      const src = clusPrepared[b];
      const bmus = new Uint16Array(n);
      for (let i = 0; i < n; i++) {
        const off = i * dCluster;
        for (let j = 0; j < dCluster; j++) {
          scaledBuf[j] = scaleClusterValue(src[off + j], loBounds[j], hiBounds[j], invScales[j]);
        }
        const bmu = nearestRowFlat(scaledBuf, 0, som.codebook, numNodes, dCluster);
        bmus[i] = bmu;
        nodeCounts[bmu]++;
      }
      return bmus;
    });

    const { nodeToMetaCluster, effectiveK } = upgmaMetaclusterAllNodes(
      som.codebook,
      nodeCounts,
      numNodes,
      dCluster,
      requestedClusters,
    );
    k = effectiveK;
    somCodebook = Array.from({ length: numNodes }, (_, u) =>
      Array.from(som.codebook.subarray(u * dCluster, (u + 1) * dCluster)),
    );
    somNodeToCluster = Array.from(nodeToMetaCluster);

    const centroidSums = Array.from({ length: k }, () => new Float64Array(dCluster));
    const centroidCounts = new Int32Array(k);
    labels = anchors.map(({ n }, b) => {
      const src = clusPrepared[b];
      const bmus = eventBmus[b];
      const out = new Uint16Array(n);
      for (let i = 0; i < n; i++) {
        const cid = nodeToMetaCluster[bmus[i]];
        out[i] = cid;
        centroidCounts[cid]++;
        const off = i * dCluster;
        for (let j = 0; j < dCluster; j++) {
          centroidSums[cid][j] += scaleClusterValue(
            src[off + j],
            loBounds[j],
            hiBounds[j],
            invScales[j],
          );
        }
      }
      return out;
    });
    // For empty bridge metaclusters, compute mean of their member SOM codebook vectors
    const nodeSums = Array.from({ length: k }, () => new Float64Array(dCluster));
    const nodeMemCnt = new Int32Array(k);
    for (let u = 0; u < numNodes; u++) {
      const cid = nodeToMetaCluster[u];
      nodeMemCnt[cid]++;
      for (let j = 0; j < dCluster; j++) nodeSums[cid][j] += som.codebook[u * dCluster + j];
    }
    centroids = centroidSums.map((sums, c) =>
      centroidCounts[c] > 0
        ? Array.from(sums, (s) => s / centroidCounts[c])
        : nodeMemCnt[c] > 0
          ? Array.from(nodeSums[c], (s) => s / nodeMemCnt[c])
          : Array.from(som.codebook.subarray(0, dCluster)),
    );
  }

  // Stage 3: per-cluster quantile splines on unaligned values, with consistent usable-batch goal
  // and identity fallback for sparse/missing clusters (R07-P0-1 & R07-P0-4).
  const batches: CytoNormBatchModel[] = batchIds.map((batchId, b) => ({
    batchId,
    anchorEvents: anchors[b].n,
    globalSplines: globalSplines[b],
    ...(preAlign ? { clusterMedianShifts: clusterMedianShifts[b] } : {}),
    clusters: [],
  }));

  const clusterCountsPerCluster: number[][] = [];
  const clusterUsableFlags: boolean[][] = [];
  const clusterHasGoal: boolean[] = [];
  for (let c = 0; c < k; c++) {
    const counts = labels.map((l) => {
      let cnt = 0;
      for (let i = 0; i < l.length; i++) if (l[i] === c) cnt++;
      return cnt;
    });
    const usable = counts.map((n) => n >= MIN_ANCHOR_EVENTS_PER_CLUSTER);
    const hasGoal = usable.filter(Boolean).length >= 2;
    clusterCountsPerCluster.push(counts);
    clusterUsableFlags.push(usable);
    clusterHasGoal.push(hasGoal);
  }

  // Only fall back to global splines when NO cluster in the entire model reaches >= 50 events
  // across >= 2 batches (e.g. tiny overall anchors). Otherwise sparse/dropped clusters stay identity.
  const anyClusterHasGoal = clusterHasGoal.some(Boolean);
  const goalQuantiles: Array<number[][] | null> = [];
  let identityFallbackCount = 0;
  let globalFallbackCount = 0;

  for (let c = 0; c < k; c++) {
    const counts = clusterCountsPerCluster[c];
    const usable = clusterUsableFlags[c];
    const hasGoal = clusterHasGoal[c];

    const perChannelQuantiles: Array<Array<number[] | null>> = batchIds.map((_, b) => {
      if (!hasGoal || !usable[b]) return channels.map(() => null);
      return channels.map((_, j) => {
        const col = finiteColumnOf(anchors[b].normRows, d, j, (i) => labels[b][i] === c);
        return col.length >= MIN_ANCHOR_EVENTS_PER_CLUSTER
          ? quantiles.map((q) => quantileSorted(col, q))
          : null;
      });
    });

    const goalPerCh: Array<number[] | null> = channels.map((_, j) => {
      const present = perChannelQuantiles
        .map((bq) => bq[j])
        .filter((q): q is number[] => q !== null);
      return present.length >= 2 ? meanVectors(present) : null;
    });

    const clusterValidGoal = hasGoal && goalPerCh.every((g) => g !== null);
    goalQuantiles.push(clusterValidGoal ? (goalPerCh as number[][]) : null);

    batchIds.forEach((_, b) => {
      const bQs = perChannelQuantiles[b];
      const canFitCluster = clusterValidGoal && bQs.every((q) => q !== null);
      if (canFitCluster) {
        const validQs = bQs as number[][];
        const validGoal = goalPerCh as number[][];
        batches[b].clusters.push({
          source: 'cluster',
          anchorEvents: counts[b],
          quantiles: validQs,
          splines: validQs.map((q, j) =>
            buildMonotoneSpline(q, validGoal[j], specs[j], resolvedLimits[j]),
          ),
        });
      } else if (anyClusterHasGoal) {
        const clusterTotalAcrossBatches = counts.reduce((s, v) => s + v, 0);
        // Only warn for occupied clusters that had sparse/missing events in a batch (not 0-event bridge metaclusters)
        if (clusterTotalAcrossBatches > 0) identityFallbackCount++;
        batches[b].clusters.push({
          source: 'identity',
          anchorEvents: counts[b],
          quantiles: null,
          splines: null,
        });
      } else {
        globalFallbackCount++;
        batches[b].clusters.push({
          source: 'global',
          anchorEvents: counts[b],
          quantiles: null,
          splines: null,
        });
      }
    });
  }

  // Honest abundance diagnostics: CV + max/min batch ratio (catches 10-batch dropout & >2x imbalance!)
  const clusterAbundanceCv: number[] = [];
  const clusterMaxBatchRatio: Array<number | null> = [];
  for (let c = 0; c < k; c++) {
    const shares = batches.map((b) => (b.anchorEvents > 0 ? b.clusters[c].anchorEvents / b.anchorEvents : 0));
    const avg = shares.reduce((s, v) => s + v, 0) / shares.length;
    const ss = shares.reduce((s, v) => s + (v - avg) ** 2, 0);
    clusterAbundanceCv.push(avg > 0 ? Math.sqrt(ss / (shares.length - 1)) / avg : 0);
    const maxS = Math.max(...shares);
    const minS = Math.min(...shares);
    if (maxS === 0) clusterMaxBatchRatio.push(null);
    else if (minS === 0) clusterMaxBatchRatio.push(Number.POSITIVE_INFINITY);
    else clusterMaxBatchRatio.push(maxS / minS);
  }

  const warnings: string[] = [];
  const maxCv = clusterAbundanceCv.length > 0 ? Math.max(...clusterAbundanceCv) : 0;
  if (maxCv > CYTONORM_ABUNDANCE_CV_WARN) {
    warnings.push(
      `Anchor cluster shares differ between batches (max CV ${maxCv.toFixed(2)} > ${CYTONORM_ABUNDANCE_CV_WARN}, a heuristic limit); clusters may reflect batch splitting or anchor population dropout.`,
    );
  }
  const imbalancedClusters = clusterMaxBatchRatio
    .map((ratio, c) => ({ c, ratio }))
    .filter((x) => x.ratio !== null && x.ratio > CYTONORM_MAX_BATCH_RATIO_WARN);
  if (imbalancedClusters.length > 0) {
    const summary = imbalancedClusters
      .map((x) => `C${x.c + 1} (${Number.isFinite(x.ratio!) ? `${x.ratio!.toFixed(2)}x` : 'dropout/0-count'})`)
      .join(', ');
    warnings.push(
      `Cluster batch abundance ratio exceeds ${CYTONORM_MAX_BATCH_RATIO_WARN}x in ${summary}; inspect anchor replicates for population dropout or batch splitting.`,
    );
  }
  if (identityFallbackCount > 0) {
    warnings.push(
      `${identityFallbackCount} (batch, cluster) cell(s) had fewer than ${MIN_ANCHOR_EVENTS_PER_CLUSTER} anchor events and were left identity-mapped (unwarped) to avoid global-spline distortion.`,
    );
  }
  if (globalFallbackCount > 0) {
    warnings.push(
      `All ${k} cluster(s) had fewer than ${MIN_ANCHOR_EVENTS_PER_CLUSTER} anchor events across >=2 batches and degraded to cluster-agnostic global splines (${globalFallbackCount} batch-cluster cells).`,
    );
  }

  // In-sample alignment QC on the anchors: compute BOTH marginal and within-cluster EMD!
  const warpedAnchors = anchors.map(({ normRows, n }, b) => {
    const warped = new Float64Array(n * d);
    const lbl = labels[b];
    for (let i = 0; i < n; i++) {
      const map = batches[b].clusters[lbl[i]];
      for (let j = 0; j < d; j++) {
        const v = normRows[i * d + j];
        if (!Number.isFinite(v)) {
          warped[i * d + j] = Number.NaN;
        } else if (map.source === 'cluster' && map.splines) {
          warped[i * d + j] = evalSpline(map.splines[j], v);
        } else if (map.source === 'global') {
          warped[i * d + j] = evalSpline(globalSplines[b][j], v);
        } else {
          warped[i * d + j] = v;
        }
      }
    }
    return warped;
  });

  const sortedAfter = warpedAnchors.map((warped) =>
    channels.map((_, j) => finiteColumnOf(warped, d, j)),
  );

  const alignment: Record<string, CytoNormChannelAlignment> = {};
  channels.forEach((name, j) => {
    const before = batchIds.map(() => 0);
    const after = batchIds.map(() => 0);
    for (let a = 0; a < batchIds.length; a++) {
      for (let b = a + 1; b < batchIds.length; b++) {
        const pre = wassersteinSorted(sortedBefore[a][j], sortedBefore[b][j]);
        const post = wassersteinSorted(sortedAfter[a][j], sortedAfter[b][j]);
        if (Number.isFinite(pre)) {
          before[a] += pre;
          before[b] += pre;
        }
        if (Number.isFinite(post)) {
          after[a] += post;
          after[b] += post;
        }
      }
    }
    const others = batchIds.length - 1;
    const mean = (v: number[]): number => v.reduce((s, x) => s + x, 0) / (others * v.length);

    // Weighted within-cluster between-batch EMD (detects opposing cell-type shifts hidden by marginals!)
    let wcBeforeNum = 0;
    let wcAfterNum = 0;
    let wcDenom = 0;
    for (let c = 0; c < k; c++) {
      const preCols = anchors.map(({ normRows }, b) =>
        finiteColumnOf(normRows, d, j, (i) => labels[b][i] === c),
      );
      const postCols = warpedAnchors.map((warped, b) =>
        finiteColumnOf(warped, d, j, (i) => labels[b][i] === c),
      );
      let pairPre = 0;
      let pairPost = 0;
      let pairs = 0;
      for (let a = 0; a < batchIds.length; a++) {
        if (preCols[a].length === 0) continue;
        for (let b = a + 1; b < batchIds.length; b++) {
          if (preCols[b].length === 0) continue;
          pairPre += wassersteinSorted(preCols[a], preCols[b]);
          pairPost += wassersteinSorted(postCols[a], postCols[b]);
          pairs++;
        }
      }
      if (pairs > 0) {
        const w = preCols.reduce((s, col) => s + col.length, 0);
        wcBeforeNum += w * (pairPre / pairs);
        wcAfterNum += w * (pairPost / pairs);
        wcDenom += w;
      }
    }
    const withinClusterEmdBefore = wcDenom > 0 ? wcBeforeNum / wcDenom : mean(before);
    const withinClusterEmdAfter = wcDenom > 0 ? wcAfterNum / wcDenom : mean(after);

    alignment[name] = {
      emdBefore: mean(before),
      emdAfter: mean(after),
      emdReduction: reduction(mean(before), mean(after)),
      withinClusterEmdBefore,
      withinClusterEmdAfter,
      withinClusterEmdReduction: reduction(withinClusterEmdBefore, withinClusterEmdAfter),
      byBatch: batchIds.map((batchId, b) => ({
        batchId,
        emdBefore: before[b] / others,
        emdAfter: after[b] / others,
        emdReduction: reduction(before[b], after[b]),
      })),
    };
  });

  // Keep clusterMaxBatchRatio JSON-safe (finite sentinel 1e9 for 0-count dropout) so JSON roundtrip is exact.
  const jsonSafeBatchRatios = clusterMaxBatchRatio.map((r) =>
    r === null ? null : Number.isFinite(r) ? r : 1e9,
  );

  return {
    schemaVersion: '1.0.0',
    method: 'cytonorm-quantile-pchip',
    channels: [...channels],
    ...(options.clusterChannels && options.clusterChannels.length > 0
      ? { clusterChannels: [...clusterChannels] }
      : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    preAlign,
    transforms,
    quantiles,
    numClusters: k,
    seed,
    centroids,
    ...(somCodebook ? { somCodebook } : {}),
    ...(somNodeToCluster ? { somNodeToCluster } : {}),
    clusterScaling,
    goalQuantiles,
    batches,
    clusterAbundanceCv,
    clusterMaxBatchRatio: jsonSafeBatchRatios,
    alignment,
    warnings,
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
      const r = Math.hypot(alpha, beta);
      if (alpha < 0 || beta < 0 || r > 3 + 1e-4) {
        throw new Error(
          `Invalid CytoNorm spline (${label}): tangents on interval [${i}, ${i + 1}] violate Fritsch-Carlson monotonicity bound (hypot(alpha, beta) = ${r.toFixed(4)} > 3)`,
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
  const clusterChs = m.clusterChannels ?? m.channels;
  if (
    !Array.isArray(clusterChs) ||
    clusterChs.length === 0 ||
    clusterChs.some((c) => typeof c !== 'string' || !c) ||
    new Set(clusterChs).size !== clusterChs.length
  ) {
    throw new Error('Invalid CytoNorm model: clusterChannels must be a non-empty unique string array');
  }
  const d = m.channels.length;
  const dCluster = clusterChs.length;
  if (!m.transforms || typeof m.transforms !== 'object') {
    throw new Error('Invalid CytoNorm model: transforms map is missing');
  }
  for (const ch of new Set([...m.channels, ...clusterChs])) {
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
    if (!Array.isArray(row) || row.length !== dCluster || row.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
      throw new Error(`Invalid CytoNorm model: centroid[${c}] must have ${dCluster} finite numbers`);
    }
  }
  if (m.somCodebook !== undefined || m.somNodeToCluster !== undefined) {
    if (
      !Array.isArray(m.somCodebook) ||
      !Array.isArray(m.somNodeToCluster) ||
      m.somCodebook.length === 0 ||
      m.somCodebook.length !== m.somNodeToCluster.length
    ) {
      throw new Error('Invalid CytoNorm model: somCodebook and somNodeToCluster must be matching non-empty arrays');
    }
    for (let u = 0; u < m.somCodebook.length; u++) {
      const row = m.somCodebook[u];
      if (!Array.isArray(row) || row.length !== dCluster || row.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
        throw new Error(`Invalid CytoNorm model: somCodebook[${u}] must have ${dCluster} finite numbers`);
      }
      const cid = m.somNodeToCluster[u];
      if (!Number.isInteger(cid) || cid < 0 || cid >= k) {
        throw new Error(`Invalid CytoNorm model: somNodeToCluster[${u}] (${cid}) out of range [0, ${k - 1}]`);
      }
    }
  }
  if (m.clusterScaling !== undefined) {
    const cs = m.clusterScaling;
    if (
      !cs ||
      typeof cs !== 'object' ||
      !Array.isArray(cs.lo) ||
      !Array.isArray(cs.hi) ||
      !Array.isArray(cs.invScale) ||
      cs.lo.length !== dCluster ||
      cs.hi.length !== dCluster ||
      cs.invScale.length !== dCluster ||
      cs.lo.some((v) => !Number.isFinite(v)) ||
      cs.hi.some((v) => !Number.isFinite(v)) ||
      cs.invScale.some((v) => !Number.isFinite(v) || v <= 0)
    ) {
      throw new Error('Invalid CytoNorm model: clusterScaling arrays must match clusterChannels length with finite positive invScale');
    }
  }
  if (!m.alignment || typeof m.alignment !== 'object') {
    throw new Error('Invalid CytoNorm model: alignment summary object is missing');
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
    if (b.clusterMedianShifts !== undefined) {
      if (
        !Array.isArray(b.clusterMedianShifts) ||
        b.clusterMedianShifts.length !== dCluster ||
        b.clusterMedianShifts.some((v) => typeof v !== 'number' || !Number.isFinite(v))
      ) {
        throw new Error(
          `Invalid CytoNorm model: batch "${b.batchId}" clusterMedianShifts length must equal ${dCluster}`,
        );
      }
    }
    if (!Array.isArray(b.clusters) || b.clusters.length !== k) {
      throw new Error(`Invalid CytoNorm model: batch "${b.batchId}" clusters length must equal ${k}`);
    }
    b.clusters.forEach((cl, ci) => {
      if (!cl || typeof cl !== 'object') {
        throw new Error(`Invalid CytoNorm model: batch "${b.batchId}" cluster[${ci}] must be an object`);
      }
      if (cl.source !== 'cluster' && cl.source !== 'global' && cl.source !== 'identity') {
        throw new Error(`Invalid CytoNorm model: batch "${b.batchId}" cluster[${ci}] invalid source "${String(cl.source)}"`);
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
  const clusterChannels = model.clusterChannels ?? channels;
  const d = channels.length;
  const dCluster = clusterChannels.length;
  const n = dataset.eventCount;

  const columnIdx = resolveChannels(dataset, channels, `sample "${dataset.sampleName}"`);
  const clusterColIdx = resolveChannels(
    dataset,
    clusterChannels,
    `sample "${dataset.sampleName}" clusterChannels`,
  );
  const compiledNorm = channels.map((name) => compileTransform(model.transforms[name]));
  const compiledCluster = clusterChannels.map((name) => compileTransform(model.transforms[name]));

  // Backward compatibility: legacy models without `preAlign` clustered in Stage-1 globalSplines space.
  const useLegacyGlobalPreAlign = model.preAlign === undefined && model.somCodebook === undefined;
  const useSom = Boolean(model.somCodebook && model.somNodeToCluster);
  const somFlat = useSom ? Float64Array.from(model.somCodebook!.flat()) : null;
  const somNodes = useSom ? model.somCodebook!.length : 0;
  const somNodeToCluster = useSom ? model.somNodeToCluster! : null;
  const scaling = model.clusterScaling;
  const useDirectCentroids = Boolean(scaling) && !useSom;
  const centroidsFlat = useDirectCentroids ? Float64Array.from(centroids.flat()) : null;

  const srcNorm = columnIdx.map((idx) => dataset.columns[idx]);
  const srcCluster = clusterColIdx.map((idx) => dataset.columns[idx]);
  const dst = srcNorm.map(() => new Float32Array(n));
  const clusterAssignments = new Uint16Array(n);
  const deltaSum = new Float64Array(d);
  const deltaCount = new Float64Array(d);
  const extrapCount = new Float64Array(d);

  const chunkSizeMax = Math.min(n, APPLY_CHUNK);
  const transformedNorm = new Float64Array(chunkSizeMax * d);
  const clusterFeat = new Float64Array(chunkSizeMax * dCluster);

  for (let start = 0; start < n; start += APPLY_CHUNK) {
    const size = Math.min(APPLY_CHUNK, n - start);
    for (let j = 0; j < d; j++) {
      const { forward } = compiledNorm[j];
      const col = srcNorm[j];
      for (let i = 0; i < size; i++) {
        transformedNorm[i * d + j] = forward(col[start + i]);
      }
    }

    for (let j = 0; j < dCluster; j++) {
      const { forward } = compiledCluster[j];
      const col = srcCluster[j];
      const legacySpline = useLegacyGlobalPreAlign ? batch.globalSplines[j] : null;
      const medShift = !useLegacyGlobalPreAlign && model.preAlign && batch.clusterMedianShifts
        ? batch.clusterMedianShifts[j]
        : 0;
      const lo = scaling ? scaling.lo[j] : 0;
      const hi = scaling ? scaling.hi[j] : 0;
      const invS = scaling ? scaling.invScale[j] : 1;
      for (let i = 0; i < size; i++) {
        const v = forward(col[start + i]);
        if (!Number.isFinite(v)) {
          clusterFeat[i * dCluster + j] = v;
        } else if (legacySpline) {
          clusterFeat[i * dCluster + j] = evalSpline(legacySpline, v);
        } else if (scaling) {
          clusterFeat[i * dCluster + j] = scaleClusterValue(v + medShift, lo, hi, invS);
        } else {
          clusterFeat[i * dCluster + j] = v + medShift;
        }
      }
    }

    if (centroids.length === 1) {
      clusterAssignments.fill(0, start, start + size);
    } else if (useSom && somFlat && somNodeToCluster) {
      for (let i = 0; i < size; i++) {
        const bmu = nearestRowFlat(clusterFeat, i * dCluster, somFlat, somNodes, dCluster);
        clusterAssignments[start + i] = somNodeToCluster[bmu];
      }
    } else if (useDirectCentroids && centroidsFlat) {
      for (let i = 0; i < size; i++) {
        clusterAssignments[start + i] = nearestRowFlat(
          clusterFeat,
          i * dCluster,
          centroidsFlat,
          centroids.length,
          dCluster,
        );
      }
    } else {
      for (let i = 0; i < size; i++) {
        clusterAssignments[start + i] = nearestCentroidSafe(clusterFeat, i * dCluster, centroids);
      }
    }

    for (let j = 0; j < d; j++) {
      const { inverse, floorRaw } = compiledNorm[j];
      const col = srcNorm[j];
      const out = dst[j];
      for (let i = 0; i < size; i++) {
        const raw = col[start + i];
        const v = transformedNorm[i * d + j];
        if (!Number.isFinite(v)) {
          out[start + i] = raw;
          continue;
        }
        const clMap = batch.clusters[clusterAssignments[start + i]];
        let warped: number;
        let activeSpline: CytoNormSpline | null = null;
        if (clMap.source === 'identity') {
          // 'identity' fallback: leave sparse/missing cluster unwarped (R CytoNorm identityFunction)
          warped = v;
        } else {
          activeSpline = clMap.splines ? clMap.splines[j] : batch.globalSplines[j];
          warped = evalSpline(activeSpline, v);
        }
        if (activeSpline) {
          const x = activeSpline.x;
          if (v < x[0] || v > x[x.length - 1]) extrapCount[j]++;
        }
        const delta = warped - v;
        if (Number.isFinite(delta)) {
          deltaSum[j] += delta;
          deltaCount[j]++;
        }
        if (clMap.source === 'identity') {
          out[start + i] = raw;
        } else {
          // Below a log floor the transform is flat; shift with the floor so ranks are kept.
          // Clamp inverse output to finite Float32 bounds so extreme tail extrapolation never overflows.
          const invRaw = raw < floorRaw ? raw + (inverse(warped) - floorRaw) : inverse(warped);
          out[start + i] = clampFloat32FiniteOutput(invRaw);
        }
      }
    }
  }

  const channelShifts: Record<string, CytoNormChannelShift> = {};
  channels.forEach((name, j) => {
    const shift: CytoNormChannelShift = {
      meanDelta: deltaCount[j] > 0 ? deltaSum[j] / deltaCount[j] : 0,
      extrapolatedFraction: deltaCount[j] > 0 ? extrapCount[j] / deltaCount[j] : 0,
    };
    const emd = model.alignment[name]?.byBatch.find((b) => b.batchId === batchId)?.emdReduction;
    if (typeof emd === 'number') {
      shift.emdReduction = emd;
      shift.anchorEmdReduction = emd;
    }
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
