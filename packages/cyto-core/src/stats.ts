import { evaluateGateDag, type GateEvaluationResult } from './gating.js';
import { sha256Hex } from './verify.js';
import type {
  ChannelMeta,
  ChannelStats,
  FcsDataset,
  GateNode,
  PopulationStats,
  TransformSpec,
} from './types.js';

function medianOfThree(arr: Float32Array, a: number, b: number, c: number): number {
  const va = arr[a];
  const vb = arr[b];
  const vc = arr[c];
  if (va < vb) {
    if (vb < vc) return vb;
    return va < vc ? vc : va;
  }
  if (va < vc) return va;
  return vb < vc ? vc : vb;
}

/**
 * In-place 3-way multi-select (Dutch National Flag quickselect):
 * places every sorted index in ascending `targets` into its exact sorted position in `arr`
 * in O(n) expected time, handling heavy ties (zero-inflated CyTOF / clipped ADC) in linear time.
 */
function multiSelect(arr: Float32Array, targets: readonly number[]): void {
  const n = arr.length;
  if (n <= 1 || targets.length === 0) return;

  // Iterative work stack of (tStart, tEnd, left, right) tuples — zero recursion risk
  const stack: number[] = [0, targets.length - 1, 0, n - 1];

  while (stack.length > 0) {
    const right = stack.pop()!;
    const left = stack.pop()!;
    const tEnd = stack.pop()!;
    const tStart = stack.pop()!;

    if (tStart > tEnd || left >= right) continue;

    if (right - left <= 32) {
      for (let i = left + 1; i <= right; i++) {
        const val = arr[i];
        let j = i - 1;
        while (j >= left && arr[j] > val) {
          arr[j + 1] = arr[j];
          j--;
        }
        arr[j + 1] = val;
      }
      continue;
    }

    const mid = (left + right) >>> 1;
    // Median-of-three pivot guards against sorted/reverse-sorted arrays
    const pivot = medianOfThree(arr, left, mid, right);

    let lt = left;
    let gt = right;
    let i = left;
    while (i <= gt) {
      const v = arr[i];
      if (v < pivot) {
        arr[i] = arr[lt];
        arr[lt] = v;
        lt++;
        i++;
      } else if (v > pivot) {
        arr[i] = arr[gt];
        arr[gt] = v;
        gt--;
      } else {
        i++;
      }
    }

    // Elements in [lt..gt] equal pivot and are already in their exact sorted slots.
    let leftEnd = tStart - 1;
    while (leftEnd + 1 <= tEnd && targets[leftEnd + 1] < lt) {
      leftEnd++;
    }
    let rightStart = tEnd + 1;
    while (rightStart - 1 >= tStart && targets[rightStart - 1] > gt) {
      rightStart--;
    }

    const hasLeft = tStart <= leftEnd && left < lt - 1;
    const hasRight = rightStart <= tEnd && gt + 1 < right;

    // Push larger partition first so stack depth stays O(log n)
    if (hasLeft && hasRight) {
      if (lt - left > right - gt) {
        stack.push(tStart, leftEnd, left, lt - 1);
        stack.push(rightStart, tEnd, gt + 1, right);
      } else {
        stack.push(rightStart, tEnd, gt + 1, right);
        stack.push(tStart, leftEnd, left, lt - 1);
      }
    } else if (hasLeft) {
      stack.push(tStart, leftEnd, left, lt - 1);
    } else if (hasRight) {
      stack.push(rightStart, tEnd, gt + 1, right);
    }
  }
}

/**
 * Compute linear-interpolated quantiles at ascending probabilities `qs` (in [0, 1])
 * using a single O(n) in-place multi-select pass (mutates `arr`).
 */
function selectQuantiles(arr: Float32Array, qs: readonly number[]): number[] {
  const n = arr.length;
  if (n === 0) return qs.map(() => 0);

  const targets: number[] = [];
  let prev = -1;
  for (let i = 0; i < qs.length; i++) {
    const pos = Math.max(0, Math.min(n - 1, qs[i] * (n - 1)));
    const lo = Math.floor(pos);
    const hi = Math.min(n - 1, lo + 1);
    if (lo > prev) {
      targets.push(lo);
      prev = lo;
    }
    if (hi > prev) {
      targets.push(hi);
      prev = hi;
    }
  }

  multiSelect(arr, targets);

  const out = new Array<number>(qs.length);
  for (let i = 0; i < qs.length; i++) {
    const pos = Math.max(0, Math.min(n - 1, qs[i] * (n - 1)));
    const lo = Math.floor(pos);
    const hi = Math.min(n - 1, lo + 1);
    out[i] = arr[lo] + (pos - lo) * (arr[hi] - arr[lo]);
  }
  return out;
}

export interface ChannelStatsOptions {
  /**
   * Handling of non-positive (<= 0) compensated/background events when computing gMFI:
   * - 'strict' (default): returns NaN if any finite event is <= 0 (transparently refusing to drop negative events).
   * - 'positive_only': computes geometric mean over strictly positive events only (inspect `nonPositiveCount`).
   */
  gMfiMode?: 'strict' | 'positive_only';
}

export type DetailedChannelStats = ChannelStats & {
  /** Count of finite events <= 0 that cannot enter a real geometric mean. */
  nonPositiveCount?: number;
};

/**
 * Compute full cytometry distribution statistics for a single channel within a gated event mask:
 * MFI (mean), gMFI, median, SD, rSD (1.4826 * MAD), CV%, rCV%, and p5/p25/p75/p95.
 */
export function computeChannelStats(
  col: Float32Array,
  mask: Uint8Array | null,
  channel: Pick<ChannelMeta, 'name' | 'stain'>,
  options: ChannelStatsOptions = {},
): DetailedChannelStats {
  const nTotal = col.length;
  let count = 0;
  for (let i = 0; i < nTotal; i++) {
    if (mask && mask[i] === 0) continue;
    if (Number.isFinite(col[i])) count++;
  }

  if (count === 0) {
    return {
      channel: channel.name,
      stain: channel.stain,
      mean: Number.NaN,
      gMFI: Number.NaN,
      median: Number.NaN,
      sd: Number.NaN,
      rSD: Number.NaN,
      cv: Number.NaN,
      rCV: Number.NaN,
      p5: Number.NaN,
      p25: Number.NaN,
      p75: Number.NaN,
      p95: Number.NaN,
      nonPositiveCount: 0,
    };
  }

  const vals = new Float32Array(count);
  let sum = 0;
  let logSum = 0;
  let posCount = 0;
  let k = 0;
  for (let i = 0; i < nTotal; i++) {
    if (mask && mask[i] === 0) continue;
    const v = col[i];
    if (!Number.isFinite(v)) continue;
    vals[k++] = v;
    sum += v;
    if (v > 0) {
      logSum += Math.log(v);
      posCount++;
    }
  }

  const nonPositiveCount = count - posCount;
  const gMfiMode = options.gMfiMode ?? 'strict';
  const mean = sum / count;
  const gMFI =
    gMfiMode === 'strict'
      ? nonPositiveCount === 0 && posCount > 0
        ? Math.exp(logSum / posCount)
        : Number.NaN
      : posCount > 0
        ? Math.exp(logSum / posCount)
        : Number.NaN;

  let sqDiff = 0;
  for (let i = 0; i < count; i++) {
    const d = vals[i] - mean;
    sqDiff += d * d;
  }
  const sd = count > 1 ? Math.sqrt(sqDiff / (count - 1)) : Number.NaN;

  const [p5, p25, median, p75, p95] = selectQuantiles(vals, [0.05, 0.25, 0.5, 0.75, 0.95]);

  // Compute MAD in-place on `vals` (avoids second Float32Array allocation + second O(n log n) sort)
  for (let i = 0; i < count; i++) vals[i] = Math.abs(vals[i] - median);
  const [mad] = selectQuantiles(vals, [0.5]);
  const rSD = count > 1 ? 1.4826 * mad : Number.NaN;

  const cv = Number.isFinite(sd) && mean > 1e-9 ? (sd / mean) * 100 : Number.NaN;
  const rCV = Number.isFinite(rSD) && median > 1e-9 ? (rSD / median) * 100 : Number.NaN;

  return {
    channel: channel.name,
    stain: channel.stain,
    mean,
    gMFI,
    median,
    sd,
    rSD,
    cv,
    rCV,
    p5,
    p25,
    p75,
    p95,
    nonPositiveCount,
  };
}

/**
 * Compute Maecker / BD Stain Index between positive and negative populations:
 * SI = (median_pos - median_neg) / (2 * rSD_neg), where rSD_neg = P84.13(neg) - P50(neg)
 * (robust to zero-inflated CyTOF negative distributions where symmetric MAD collapses to 0).
 */
export function computeStainIndex(
  col: Float32Array,
  posMask: Uint8Array,
  negMask: Uint8Array,
): number {
  const nTotal = col.length;
  let posCount = 0;
  let negCount = 0;
  for (let i = 0; i < nTotal; i++) {
    const v = col[i];
    if (!Number.isFinite(v)) continue;
    if (posMask[i]) posCount++;
    if (negMask[i]) negCount++;
  }
  if (posCount === 0 || negCount < 2) return Number.NaN;

  const posVals = new Float32Array(posCount);
  const negVals = new Float32Array(negCount);
  let pi = 0;
  let ni = 0;
  for (let i = 0; i < nTotal; i++) {
    const v = col[i];
    if (!Number.isFinite(v)) continue;
    if (posMask[i]) posVals[pi++] = v;
    if (negMask[i]) negVals[ni++] = v;
  }
  const [medPos] = selectQuantiles(posVals, [0.5]);
  const [medNeg, p84Neg] = selectQuantiles(negVals, [0.5, 0.8413]);
  let rSdNeg = p84Neg - medNeg;
  if (rSdNeg <= 1e-9) {
    // Fallback to symmetric MAD if upper half is tied while lower half varies (in-place on negVals)
    for (let i = 0; i < negCount; i++) negVals[i] = Math.abs(negVals[i] - medNeg);
    const [madNeg] = selectQuantiles(negVals, [0.5]);
    rSdNeg = 1.4826 * madNeg;
  }
  const denom = 2 * rSdNeg;
  if (!Number.isFinite(denom) || denom <= 1e-9) return Number.NaN;
  return (medPos - medNeg) / denom;
}

/**
 * Compute a deterministic SHA-256 digest of a boolean event mask (combining QC + gate mask).
 * Returns a consistent digest across `stats` and `plot` for identical event masks.
 */
export function computeMaskDigest(mask: Uint8Array | null | undefined, eventCount: number): string {
  const n = Math.max(0, Math.floor(eventCount));
  const normalized = new Uint8Array(n);
  if (!mask) {
    normalized.fill(1);
  } else {
    const len = Math.min(n, mask.length);
    for (let i = 0; i < len; i++) {
      normalized[i] = mask[i] ? 1 : 0;
    }
  }
  return sha256Hex(normalized);
}

/**
 * Compute live population statistics across the root population and every gate in a DAG.
 */
export function computePopulationStats(
  dataset: FcsDataset,
  gates: readonly GateNode[],
  options: {
    channels?: string[];
    transforms?: Record<string, TransformSpec>;
    rootMask?: Uint8Array | null;
    evaluation?: GateEvaluationResult;
    includeRoot?: boolean;
    gMfiMode?: 'strict' | 'positive_only';
    compensationMatrices?: Parameters<typeof evaluateGateDag>[2] extends infer O
      ? O extends { compensationMatrices?: infer C }
        ? C
        : never
      : never;
    unmixingModels?: Parameters<typeof evaluateGateDag>[2] extends infer O
      ? O extends { unmixingModels?: infer U }
        ? U
        : never
      : never;
    uncompensatedDataset?: FcsDataset;
  } = {},
): PopulationStats[] {
  const evaluation =
    options.evaluation ??
    evaluateGateDag(dataset, gates, {
      transforms: options.transforms,
      rootMask: options.rootMask,
      compensationMatrices: options.compensationMatrices,
      unmixingModels: options.unmixingModels,
      uncompensatedDataset: options.uncompensatedDataset,
    });
  const effectiveRootMask = options.rootMask ?? evaluation.rootMask ?? null;

  const targetChannels = options.channels
    ? dataset.channels.filter(
        (c) => options.channels!.includes(c.name) || options.channels!.includes(c.stain),
      )
    : dataset.channels.filter((c) => !/^(?:time|hdr-?t)$/i.test(c.name.trim()));

  const totalCount = evaluation.counts.get('root') ?? dataset.eventCount;
  const results: PopulationStats[] = [];

  const buildChannelMap = (mask: Uint8Array | null): Record<string, ChannelStats> => {
    const out: Record<string, ChannelStats> = Object.create(null);
    for (const ch of targetChannels) {
      out[ch.name] = computeChannelStats(dataset.columns[ch.index - 1], mask, ch, {
        gMfiMode: options.gMfiMode,
      });
    }
    return out;
  };

  if (options.includeRoot !== false) {
    results.push({
      gateId: 'root',
      gateName: 'All Events',
      parentId: null,
      count: totalCount,
      parentCount: totalCount,
      totalCount,
      pctParent: totalCount > 0 ? 100 : null,
      pctTotal: totalCount > 0 ? 100 : null,
      estimable: totalCount > 0,
      maskDigest: computeMaskDigest(effectiveRootMask, dataset.eventCount),
      channels: buildChannelMap(effectiveRootMask),
    });
  }

  const byId = new Map(gates.map((g) => [g.id, g]));
  for (const id of evaluation.order) {
    const gate = byId.get(id);
    if (!gate) continue;
    const mask = evaluation.masks.get(id) ?? null;
    const count = evaluation.counts.get(id) ?? 0;
    const parentCount = gate.parentId
      ? evaluation.counts.get(gate.parentId) ?? totalCount
      : totalCount;
    const estimable = parentCount > 0;

    results.push({
      gateId: gate.id,
      gateName: gate.name,
      parentId: gate.parentId,
      count,
      parentCount,
      totalCount,
      pctParent: estimable ? (count / parentCount) * 100 : null,
      pctTotal: totalCount > 0 ? (count / totalCount) * 100 : null,
      estimable,
      maskDigest: computeMaskDigest(mask, dataset.eventCount),
      channels: buildChannelMap(mask),
    });
  }

  return results;
}
