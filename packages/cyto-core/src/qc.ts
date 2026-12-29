import { defaultTransformForChannel, transformColumn } from './transforms.js';
import type {
  FcsDataset,
  QcAnomalyInterval,
  QcBinSummary,
  QcResult,
} from './types.js';

export interface QcOptions {
  /** Explicit number of disjoint equal-event bins (uses PeacoQC adaptive 50%-overlapping bins if omitted) */
  numBins?: number;
  /** MAD z-score threshold for flow-rate stability (default 3.5; conservative magnitude gate prevents benign-ramp FP) */
  flowRateZThreshold?: number;
  /** MAD z-score multiplier for signal drift (default 4.0 -> PeacoQC spline MAD = 6.0; custom values scale proportionally) */
  signalDriftZThreshold?: number;
  /** Minimum fraction of good events required to pass QC (default 0.85) */
  minGoodFraction?: number;
  /** Whether to flag margin-pegged events (default true) */
  checkMargins?: boolean;
  /** Specific channels to monitor for signal stability & margin removal (defaults to scatter + fluorescence channels) */
  channels?: string[];
  /** Override PeacoQC MAD threshold directly (default 6.0 when signalDriftZThreshold is omitted) */
  madLimit?: number;
  /** PeacoQC Isolation Tree SD-reduction gain limit (default 0.6) */
  itLimit?: number;
  /** Minimum bin count to activate multivariate Isolation Tree (default 150, matching PeacoQC force_IT) */
  forceItBins?: number;
  /** Minimum consecutive good bins retained by RemoveShortRegions (default 5) */
  consecutiveBins?: number;
  /** Exclude exact zeros during KDE peak extraction (defaults to true for CyTOF, false otherwise) */
  removeZeros?: boolean;
}

export type DetailedQcResult = QcResult & {
  /** Whether a Time / HDR-T / TIME_LSW / Clock channel with finite values was present. */
  hasTimeChannel: boolean;
  /** Whether flow-rate stability was actually evaluated (false if Time is missing, constant, coarse, or n < 50). */
  flowRateAssessed: boolean;
  /** Physical unit of flowRate denominator ('seconds' when $TIMESTEP > 0, 'raw_ticks', or 'event_index'). */
  timeUnit: 'seconds' | 'raw_ticks' | 'event_index';
  /** $TIMESTEP seconds-per-tick keyword value when present and > 0. */
  timestep?: number;
  /** True if Time values were non-monotonic (clock wraparound or concatenated tubes); acquisition order is preserved. */
  nonMonotonicTime: boolean;
  /** Diagnostic warnings (missing/constant/coarse/non-monotonic Time, monotonic channel drift, low event count, etc.). */
  warnings: string[];
};

const TIME_CHANNEL_RE =
  /^(?:time(?:[\s_-]*(?:[ah]|ms|sec|s|us|lsw|msw))?|hdr[\s_-]?t|acquisition[\s_-]?time|clock)$/i;

const ACQUISITION_COUNTER_RE =
  /^(time(?:[\s_-]*(?:[ah]|ms|sec|s|us|lsw|msw))?|hdr[\s_-]?t|acquisition[\s_-]?time|clock|event[\s_-]*#|event[\s_-]*num(?:ber)?|event[\s_-]*id|index|sample[\s_-]*id|sort)$/i;

/** Non-signal metadata channels excluded from PeacoQC signal monitoring (scatter FSC/SSC -A/-H ARE monitored; pulse-width -W/-WIDTH excluded). */
const NON_SIGNAL_QC_RE =
  /(?:^(?:time(?:[\s_-]*(?:[ah]|ms|sec|s|us|lsw|msw))?|hdr[\s_-]?t|acquisition[\s_-]?time|clock|(?:event|cell)[\s_-]*length|event[\s_-]*#|event[\s_-]*num(?:ber)?|event[\s_-]*id|index|sample[\s_-]*id|center|offset|width|residual|cluster_|bead[\s_-]*dist|file[\s_-]*num|sort|img|lightloss|delta[\s_-]*com|eccentricity|diffusivity|radial|correlation|maxintensity|totalintensity|size$|spectralunmixing)|[-_\s]w(?:idth)?$|[-_\s]t$)/i;

/** Channels whose $PnR is not an upper fluorescence/scatter ADC ceiling (pulse-time -T, imaging features, CyTOF metadata, sorter bitmask). */
const SKIP_UPPER_MARGIN_RE =
  /(?:[-_\s]T$|^img|^lightloss|^delta[\s_-]*com|^eccentricity|^diffusivity|^radial|^correlation|^maxintensity|^totalintensity|^size$|^spectralunmixing|^(?:event|cell)[\s_-]*length|^center$|^offset$|^width$|^residual$|^bead[\s_-]*dist|^file[\s_-]*num|^sort$)/i;

const SCATTER_CHANNEL_RE = /^(?:FSC|SSC|FS|SS)(?:[^a-z]|$)/i;

// ---------------------------------------------------------------------------
// Precomputed 512-point radix-2 FFT tables for fast exact binned Gaussian KDE
// ---------------------------------------------------------------------------
const KDE_GRID = 256;
const FFT_N = 512;
const FFT_LOG2 = 9;
const FFT_BIT_REV = new Int32Array(FFT_N);
const FFT_COS = new Float64Array(FFT_N >>> 1);
const FFT_SIN = new Float64Array(FFT_N >>> 1);
for (let i = 0; i < FFT_N; i++) {
  let rev = 0;
  let x = i;
  for (let b = 0; b < FFT_LOG2; b++) {
    rev = (rev << 1) | (x & 1);
    x >>>= 1;
  }
  FFT_BIT_REV[i] = rev;
}
for (let k = 0; k < (FFT_N >>> 1); k++) {
  const angle = (-2 * Math.PI * k) / FFT_N;
  FFT_COS[k] = Math.cos(angle);
  FFT_SIN[k] = Math.sin(angle);
}

function fftInPlace(re: Float64Array, im: Float64Array, inverse: boolean): void {
  for (let i = 0; i < FFT_N; i++) {
    const j = FFT_BIT_REV[i];
    if (j > i) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  const sign = inverse ? -1 : 1;
  for (let size = 2; size <= FFT_N; size <<= 1) {
    const half = size >>> 1;
    const step = FFT_N / size;
    for (let start = 0; start < FFT_N; start += size) {
      let twIdx = 0;
      for (let k = 0; k < half; k++) {
        const wr = FFT_COS[twIdx];
        const wi = sign * FFT_SIN[twIdx];
        twIdx += step;
        const i1 = start + k;
        const i2 = i1 + half;
        const tRe = wr * re[i2] - wi * im[i2];
        const tIm = wr * im[i2] + wi * re[i2];
        re[i2] = re[i1] - tRe;
        im[i2] = im[i1] - tIm;
        re[i1] += tRe;
        im[i1] += tIm;
      }
    }
  }
  if (inverse) {
    const invN = 1 / FFT_N;
    for (let i = 0; i < FFT_N; i++) {
      re[i] *= invN;
      im[i] *= invN;
    }
  }
}

interface KdeScratch {
  re: Float64Array;
  im: Float64Array;
  kRe: Float64Array;
  kIm: Float64Array;
  sortBuf: Float64Array;
}

function createKdeScratch(initialSortCap = 1024): KdeScratch {
  return {
    re: new Float64Array(FFT_N),
    im: new Float64Array(FFT_N),
    kRe: new Float64Array(FFT_N),
    kIm: new Float64Array(FFT_N),
    sortBuf: new Float64Array(initialSortCap),
  };
}

/**
 * Detect strictly or near-monotonically increasing acquisition counter columns
 * (e.g., BD Aria/FACSDiva `Event #`, acquisition index, or time-like counters)
 * where >= 98% of consecutive steps are non-decreasing and > 50% of values are unique.
 */
function isMonotonicCounterColumn(col: Float32Array): boolean {
  const n = col.length;
  if (n < 20) return false;
  let nonDecreasing = 0;
  let strictlyIncreasing = 0;
  for (let i = 1; i < n; i++) {
    const prev = col[i - 1];
    const curr = col[i];
    if (curr >= prev) nonDecreasing++;
    if (curr > prev) strictlyIncreasing++;
  }
  if (nonDecreasing / (n - 1) < 0.98) return false;
  if (strictlyIncreasing / (n - 1) > 0.52) return true;
  const step = n > 50_000 ? Math.floor(n / 50_000) : 1;
  const uniq = new Set<number>();
  let sampled = 0;
  for (let i = 0; i < n; i += step) {
    uniq.add(col[i]);
    sampled++;
  }
  return uniq.size > 0.5 * sampled;
}

function medianOf(arr: ArrayLike<number>): number {
  const finite: number[] = [];
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (Number.isFinite(v)) finite.push(v);
  }
  if (finite.length === 0) return 0;
  finite.sort((a, b) => a - b);
  const mid = finite.length >>> 1;
  return finite.length % 2 === 1 ? finite[mid] : 0.5 * (finite[mid - 1] + finite[mid]);
}

function madOf(arr: ArrayLike<number>, med: number): number {
  const devs: number[] = [];
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (Number.isFinite(v)) devs.push(Math.abs(v - med));
  }
  if (devs.length === 0) return 0;
  devs.sort((a, b) => a - b);
  const mid = devs.length >>> 1;
  return devs.length % 2 === 1 ? devs[mid] : 0.5 * (devs[mid - 1] + devs[mid]);
}

function quantileSorted(sorted: Float64Array, q: number): number {
  const n = sorted.length;
  if (n === 0) return 0;
  const pos = Math.max(0, Math.min(n - 1, q * (n - 1)));
  const lo = Math.floor(pos);
  const hi = Math.min(n - 1, lo + 1);
  return sorted[lo] + (pos - lo) * (sorted[hi] - sorted[lo]);
}

function findKdePeaksWithMedian(
  values: ArrayLike<number>,
  options: { removeZeros?: boolean; peakRemoval?: number } | undefined,
  scratch: KdeScratch,
): { peaks: number[]; median: number } {
  const removeZeros = options?.removeZeros ?? false;
  const peakRemoval = options?.peakRemoval ?? 1 / 3;
  const rawLen = values.length;
  if (rawLen < 3) return { peaks: [], median: Number.NaN };

  if (scratch.sortBuf.length < rawLen) {
    scratch.sortBuf = new Float64Array(rawLen);
  }
  const buf = scratch.sortBuf;
  let m = 0;
  let sum = 0;
  for (let i = 0; i < rawLen; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    if (removeZeros && v === 0) continue;
    buf[m++] = v;
    sum += v;
  }
  if (m < 3) return { peaks: [], median: Number.NaN };

  const view = buf.subarray(0, m);
  view.sort();
  const med = quantileSorted(view, 0.5);
  const minV = view[0];
  const maxV = view[m - 1];
  if (maxV - minV <= 1e-12) return { peaks: [minV], median: med };

  const mean = sum / m;
  let sqSum = 0;
  for (let i = 0; i < m; i++) {
    const d = view[i] - mean;
    sqSum += d * d;
  }
  const sd = Math.sqrt(sqSum / Math.max(1, m - 1));
  const iqr = quantileSorted(view, 0.75) - quantileSorted(view, 0.25);
  const lo = iqr > 0 ? Math.min(sd, iqr / 1.34) : sd;
  const scale = lo > 0 ? lo : sd > 0 ? sd : maxV - minV;
  const bw = 0.9 * scale * Math.pow(m, -0.2);
  if (!(bw > 0) || !Number.isFinite(bw)) return { peaks: [med], median: med };

  const from = minV - 3 * bw;
  const to = maxV + 3 * bw;
  const span = to - from;
  if (!(span > 0)) return { peaks: [med], median: med };
  const dx = span / (KDE_GRID - 1);
  const invDx = 1 / dx;

  const { re, im, kRe, kIm } = scratch;
  re.fill(0);
  im.fill(0);
  kRe.fill(0);
  kIm.fill(0);

  // Linear binning onto 256-point grid (identical to R stats::density)
  for (let i = 0; i < m; i++) {
    const pos = (view[i] - from) * invDx;
    const idx = Math.floor(pos);
    if (idx >= 0 && idx < KDE_GRID - 1) {
      const frac = pos - idx;
      re[idx] += 1 - frac;
      re[idx + 1] += frac;
    } else if (idx < 0) {
      re[0] += 1;
    } else {
      re[KDE_GRID - 1] += 1;
    }
  }

  // Gaussian kernel on zero-padded 512-point circular buffer
  const inv2BwSq = 0.5 / (bw * bw);
  kRe[0] = 1;
  for (let k = 1; k < KDE_GRID; k++) {
    const dist = k * dx;
    const w = Math.exp(-dist * dist * inv2BwSq);
    kRe[k] = w;
    kRe[FFT_N - k] = w;
  }

  fftInPlace(re, im, false);
  fftInPlace(kRe, kIm, false);
  for (let k = 0; k < FFT_N; k++) {
    const a = re[k];
    const b = im[k];
    const c = kRe[k];
    const d = kIm[k];
    re[k] = a * c - b * d;
    im[k] = a * d + b * c;
  }
  fftInPlace(re, im, true);

  let maxY = 0;
  let maxIdx = 0;
  for (let k = 0; k < KDE_GRID; k++) {
    if (re[k] > maxY) {
      maxY = re[k];
      maxIdx = k;
    }
  }
  if (!(maxY > 0)) return { peaks: [med], median: med };

  const minHeight = peakRemoval * maxY;
  const peaks: number[] = [];
  for (let k = 1; k < KDE_GRID - 1; k++) {
    const y = re[k];
    if (y > minHeight && y > re[k - 1] && y >= re[k + 1]) {
      let r = k;
      while (r + 1 < KDE_GRID - 1 && re[r + 1] === y) r++;
      if (y > re[r + 1]) {
        const center = 0.5 * (k + r);
        peaks.push(from + center * dx);
      }
      k = r;
    }
  }
  if (peaks.length === 0) {
    peaks.push(from + maxIdx * dx);
  }
  return { peaks, median: med };
}

/**
 * Fast binned 1D Gaussian KDE peak extractor matching R `PeacoQC::FindThemPeaks`
 * (`stats::density(adjust=1)` with Silverman's `bw.nrd0` rule and `peak_removal = 1/3`).
 */
export function findKdePeaks(
  values: ArrayLike<number>,
  options?: { removeZeros?: boolean; peakRemoval?: number },
  scratch?: KdeScratch,
): number[] {
  return findKdePeaksWithMedian(values, options, scratch ?? createKdeScratch(values.length)).peaks;
}

/**
 * Exact O(B) pentadiagonal Cholesky Whittaker-Eilers 2nd-difference spline smoother:
 * solves (I + lambda * D2^T D2) s = y. With lambda = 2.9 * max(1, (B/44)^2.28),
 * closely matches R `stats::smooth.spline(seq_along(y), y, spar = 0.5)`.
 */
function smoothPeakTrajectory(y: Float64Array, lambda: number): Float64Array {
  const n = y.length;
  const out = new Float64Array(n);
  if (n <= 3 || !(lambda > 0)) {
    out.set(y);
    return out;
  }

  // Symmetric positive-definite pentadiagonal matrix A = I + lambda * D2^T D2
  const d0 = new Float64Array(n); // main diagonal
  const d1 = new Float64Array(n); // 1st sub/super diagonal
  const d2 = new Float64Array(n); // 2nd sub/super diagonal
  for (let i = 0; i < n; i++) d0[i] = 1;
  for (let r = 0; r < n - 2; r++) {
    // Row r of D2 has [+1, -2, +1] at (r, r+1, r+2)
    d0[r] += lambda;
    d0[r + 1] += 4 * lambda;
    d0[r + 2] += lambda;
    d1[r] += -2 * lambda;
    d1[r + 1] += -2 * lambda;
    d2[r] += lambda;
  }

  // Banded Cholesky factorization A = L L^T (bandwidth 2)
  const l0 = new Float64Array(n);
  const l1 = new Float64Array(n);
  const l2 = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let diag = d0[i];
    if (i >= 1) diag -= l1[i - 1] * l1[i - 1];
    if (i >= 2) diag -= l2[i - 2] * l2[i - 2];
    const li0 = Math.sqrt(Math.max(1e-12, diag));
    l0[i] = li0;
    if (i + 1 < n) {
      let s1 = d1[i];
      if (i >= 1) s1 -= l1[i - 1] * l2[i - 1];
      l1[i] = s1 / li0;
    }
    if (i + 2 < n) {
      l2[i] = d2[i] / li0;
    }
  }

  // Forward solve L z = y
  const z = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = y[i];
    if (i >= 1) s -= l1[i - 1] * z[i - 1];
    if (i >= 2) s -= l2[i - 2] * z[i - 2];
    z[i] = s / l0[i];
  }

  // Backward solve L^T out = z
  for (let i = n - 1; i >= 0; i--) {
    let s = z[i];
    if (i + 1 < n) s -= l1[i] * out[i + 1];
    if (i + 2 < n) s -= l2[i] * out[i + 2];
    out[i] = s / l0[i];
  }
  return out;
}

/**
 * Deterministic PeacoQC SD-reduction Isolation Tree (`PeacoQC::isolationTreeSD`)
 * using O(m) prefix-sum variance splits across all peak-trajectory feature columns.
 * Returns a Uint8Array mask of length `numBins` where `1` = largest homogeneous inlier leaf, `0` = IT outlier.
 */
export function runIsolationTreeSd(
  features: readonly Float64Array[],
  numBins: number,
  gainLimitInit = 0.6,
): Uint8Array {
  const keep = new Uint8Array(numBins);
  keep.fill(1);
  if (numBins <= 3 || features.length === 0) return keep;

  const maxDepth = Math.ceil(Math.log2(numBins));
  interface TreeNode {
    rows: Int32Array;
    depth: number;
    isLeaf: boolean;
  }

  const rootRows = new Int32Array(numBins);
  for (let i = 0; i < numBins; i++) rootRows[i] = i;
  const nodes: TreeNode[] = [{ rows: rootRows, depth: 0, isLeaf: false }];
  let gainLimit = gainLimitInit;

  const sortedBuf = new Float64Array(numBins);
  let cursor = 0;

  while (cursor < nodes.length) {
    const node = nodes[cursor++];
    const rows = node.rows;
    const m = rows.length;
    if (m <= 3 || node.depth >= maxDepth) {
      node.isLeaf = true;
      continue;
    }

    let bestGain = gainLimit;
    let bestCol = -1;
    let bestSplitVal = Number.NaN;

    for (let c = 0; c < features.length; c++) {
      const col = features[c];
      for (let i = 0; i < m; i++) sortedBuf[i] = col[rows[i]];
      const view = sortedBuf.subarray(0, m);
      view.sort();

      // Shift by view[0] for cancellation-free prefix sums
      const base = view[0];
      if (view[m - 1] - base <= 1e-12) continue;

      let totalSum = 0;
      let totalSq = 0;
      for (let i = 0; i < m; i++) {
        const d = view[i] - base;
        totalSum += d;
        totalSq += d * d;
      }
      const baseVar = Math.max(0, (totalSq - (totalSum * totalSum) / m) / (m - 1));
      const baseSd = Math.sqrt(baseVar);
      if (!(baseSd > 1e-12)) continue;

      let colBestGain = 0;
      let colBestSplit = Number.NaN;
      let leftSum = 0;
      let leftSq = 0;

      for (let i = 1; i < m; i++) {
        const d = view[i - 1] - base;
        leftSum += d;
        leftSq += d * d;
        const nL = i;
        const nR = m - i;
        const rightSum = totalSum - leftSum;
        const rightSq = totalSq - leftSq;

        const sd1 =
          nL <= 1 ? 0 : Math.sqrt(Math.max(0, (leftSq - (leftSum * leftSum) / nL) / (nL - 1)));
        const sd2 =
          nR <= 1 ? 0 : Math.sqrt(Math.max(0, (rightSq - (rightSum * rightSum) / nR) / (nR - 1)));
        const gain = (baseSd - 0.5 * (sd1 + sd2)) / baseSd;
        if (Number.isFinite(gain) && gain >= colBestGain) {
          colBestGain = gain;
          colBestSplit = view[i - 1];
        }
      }

      if (colBestGain > bestGain) {
        bestGain = colBestGain;
        bestCol = c;
        bestSplitVal = colBestSplit;
      }
    }

    if (bestCol >= 0 && Number.isFinite(bestSplitVal)) {
      const col = features[bestCol];
      const leftList: number[] = [];
      const rightList: number[] = [];
      for (let i = 0; i < m; i++) {
        const r = rows[i];
        if (col[r] <= bestSplitVal) leftList.push(r);
        else rightList.push(r);
      }
      if (leftList.length === 0 || rightList.length === 0) {
        node.isLeaf = true;
        continue;
      }
      // Match PeacoQC::isolationTreeSD adaptive tightening of gain_limit
      gainLimit = bestGain;
      nodes.push({ rows: Int32Array.from(leftList), depth: node.depth + 1, isLeaf: false });
      nodes.push({ rows: Int32Array.from(rightList), depth: node.depth + 1, isLeaf: false });
    } else {
      node.isLeaf = true;
    }
  }

  // Keep the single largest leaf node (matching PeacoQC::isolationTreeSD)
  let bestLeaf: TreeNode | null = null;
  for (let i = 0; i < nodes.length; i++) {
    const nd = nodes[i];
    if (!nd.isLeaf) continue;
    if (!bestLeaf || nd.rows.length > bestLeaf.rows.length) {
      bestLeaf = nd;
    }
  }
  if (bestLeaf && bestLeaf.rows.length < numBins) {
    keep.fill(0);
    for (let i = 0; i < bestLeaf.rows.length; i++) {
      keep[bestLeaf.rows[i]] = 1;
    }
  }
  return keep;
}

/**
 * PeacoQC `DetermineAllPeaks` + `ExtractPeakValues` for a single transformed channel.
 * Returns one or more bin-length peak trajectory Float64Arrays for clusters appearing in >= 50% of bins.
 */
interface PeakTrajectory {
  values: Float64Array;
  observed: Uint8Array;
}

function extractChannelPeakTrajectories(
  transformedCol: Float32Array,
  cleanIndices: Int32Array,
  binStarts: Int32Array,
  binEnds: Int32Array,
  removeZeros: boolean,
  scratch: KdeScratch,
): { trajectories: PeakTrajectory[]; binMedians: Float64Array } {
  const numBins = binStarts.length;
  const binMedians = new Float64Array(numBins);
  if (numBins < 2) return { trajectories: [], binMedians };

  const binPeaks: number[][] = new Array(numBins);
  const binCounts = new Map<number, number>();
  let validBins = 0;
  let maxBinLen = 0;
  for (let b = 0; b < numBins; b++) {
    const len = binEnds[b] - binStarts[b];
    if (len > maxBinLen) maxBinLen = len;
  }
  const valBuf = new Float64Array(Math.max(1, maxBinLen));

  for (let b = 0; b < numBins; b++) {
    const start = binStarts[b];
    const end = binEnds[b];
    const count = end - start;
    for (let i = 0; i < count; i++) {
      valBuf[i] = transformedCol[cleanIndices[start + i]];
    }
    const { peaks, median: med } = findKdePeaksWithMedian(
      valBuf.subarray(0, count),
      { removeZeros, peakRemoval: 1 / 3 },
      scratch,
    );
    binPeaks[b] = peaks;
    binMedians[b] = med;
    if (peaks.length > 0) {
      validBins++;
      binCounts.set(peaks.length, (binCounts.get(peaks.length) ?? 0) + 1);
    }
  }

  if (validBins === 0) return { trajectories: [], binMedians };

  // Choose highest peak count occurring in > 10% of valid bins (PeacoQC min_nr_bins_peakdetection = 10)
  let mostOccuringPeaks = 1;
  let foundAboveMin = false;
  let fallbackCount = 0;
  let fallbackK = 1;
  for (const [k, cnt] of binCounts.entries()) {
    if (cnt > fallbackCount || (cnt === fallbackCount && k > fallbackK)) {
      fallbackCount = cnt;
      fallbackK = k;
    }
    if (cnt > 0.1 * validBins) {
      if (!foundAboveMin || k > mostOccuringPeaks) {
        mostOccuringPeaks = k;
        foundAboveMin = true;
      }
    }
  }
  if (!foundAboveMin) mostOccuringPeaks = fallbackK;

  // Compute reference cluster medians from bins exhibiting `mostOccuringPeaks`
  const clusterMedians = new Float64Array(mostOccuringPeaks);
  const colSamples: number[][] = Array.from({ length: mostOccuringPeaks }, () => []);
  for (let b = 0; b < numBins; b++) {
    const pk = binPeaks[b];
    if (pk.length === mostOccuringPeaks) {
      for (let c = 0; c < mostOccuringPeaks; c++) colSamples[c].push(pk[c]);
    }
  }
  for (let c = 0; c < mostOccuringPeaks; c++) {
    clusterMedians[c] = medianOf(colSamples[c]);
  }

  const assignToClusters = (
    centers: readonly number[],
  ): { assigned: Float64Array[]; occupancy: Int32Array } => {
    const K = centers.length;
    const assigned = Array.from({ length: K }, () => new Float64Array(numBins).fill(Number.NaN));
    const occupancy = new Int32Array(K);
    for (let b = 0; b < numBins; b++) {
      const pk = binPeaks[b];
      if (pk.length === 0) continue;
      for (let p = 0; p < pk.length; p++) {
        const val = pk[p];
        let bestC = 0;
        let bestDist = Math.abs(val - centers[0]);
        for (let c = 1; c < K; c++) {
          const d = Math.abs(val - centers[c]);
          if (d < bestDist) {
            bestDist = d;
            bestC = c;
          }
        }
        const prev = assigned[bestC][b];
        if (!Number.isFinite(prev)) {
          assigned[bestC][b] = val;
          occupancy[bestC]++;
        } else if (Math.abs(val - centers[bestC]) < Math.abs(prev - centers[bestC])) {
          assigned[bestC][b] = val;
        }
      }
    }
    return { assigned, occupancy };
  };

  let initCenters = Array.from(clusterMedians);
  let { assigned, occupancy } = assignToClusters(initCenters);

  // `TooSmallClusters`: keep clusters present in >= 50% of bins (fallback to most occupied cluster).
  // CRITICAL: if any rare (<50%) anomalous cluster was dropped, re-assign all bin peaks to the
  // surviving cluster centers so shifted anomaly bins are preserved rather than imputed away to the clean median!
  const survivingCenters: number[] = [];
  let maxOcc = 0;
  let maxOccIdx = 0;
  for (let c = 0; c < initCenters.length; c++) {
    if (occupancy[c] > maxOcc) {
      maxOcc = occupancy[c];
      maxOccIdx = c;
    }
    if (occupancy[c] >= 0.5 * numBins) {
      survivingCenters.push(initCenters[c]);
    }
  }
  if (survivingCenters.length === 0 && maxOcc > 0) {
    survivingCenters.push(initCenters[maxOccIdx]);
  }
  if (survivingCenters.length > 0 && survivingCenters.length < initCenters.length) {
    const reassigned = assignToClusters(survivingCenters);
    assigned = reassigned.assigned;
  }

  const trajectories: PeakTrajectory[] = [];
  for (let c = 0; c < assigned.length; c++) {
    const traj = assigned[c];
    const observed = new Uint8Array(numBins);
    const fillMed = medianOf(traj);
    for (let b = 0; b < numBins; b++) {
      if (Number.isFinite(traj[b])) {
        observed[b] = 1;
      } else {
        traj[b] = fillMed;
      }
    }
    trajectories.push({ values: traj, observed });
  }
  return { trajectories, binMedians };
}

/**
 * PeacoQC `FindIncreasingDecreasingChannels`: Gaussian-smoothed bin median monotonic drift detector.
 */
function isMonotonicDriftTrajectory(medians: Float64Array): 'increasing' | 'decreasing' | null {
  const B = medians.length;
  if (B < 10) return null;
  const globalMed = medianOf(medians);
  const globalMad = 1.4826 * madOf(medians, globalMed);

  // Truncated Gaussian kernel smooth (matches R ksmooth bandwidth=50, O(B * window))
  const bw = Math.min(50, Math.max(5, B * 0.4));
  const sigma = bw * 0.3706506;
  const inv2SigSq = 0.5 / (sigma * sigma);
  const halfWin = Math.min(B - 1, Math.ceil(3.5 * sigma));
  const smooth = new Float64Array(B);
  for (let i = 0; i < B; i++) {
    let num = 0;
    let den = 0;
    const jLo = Math.max(0, i - halfWin);
    const jHi = Math.min(B - 1, i + halfWin);
    for (let j = jLo; j <= jHi; j++) {
      const d = i - j;
      const w = Math.exp(-d * d * inv2SigSq);
      num += w * medians[j];
      den += w;
    }
    smooth[i] = den > 0 ? num / den : medians[i];
  }

  const totalShift = Math.abs(smooth[B - 1] - smooth[0]);
  if (!(totalShift > Math.max(3 * globalMad, 0.02))) return null;

  let incCount = 0;
  let decCount = 0;
  let runMax = -Infinity;
  let runMin = Infinity;
  for (let i = 0; i < B; i++) {
    if (smooth[i] >= runMax) {
      runMax = smooth[i];
      incCount++;
    }
    if (smooth[i] <= runMin) {
      runMin = smooth[i];
      decCount++;
    }
  }
  if (incCount > 0.75 * B && smooth[B - 1] > smooth[0]) return 'increasing';
  if (decCount > 0.75 * B && smooth[B - 1] < smooth[0]) return 'decreasing';
  return null;
}

/**
 * Authentic PeacoQC time-series quality control (Emmaneel et al., Cytometry A 2022)
 * with conservative flow-rate fault protection:
 * 1. Margin & non-finite event removal FIRST (exact $PnR/$PnE upper ceiling + lower-rail clipping, respecting options.channels)
 * 2. Acquisition-order 50%-overlapping binning (never sorting non-monotonic Time!)
 * 3. Per-bin 1D Gaussian KDE peak extraction & peak clustering across scatter + fluorescence channels (with CyTOF remove_zeros)
 * 4. Multivariate deterministic SD-reduction Isolation Tree (IT) + spline-smoothed scale-adaptive MAD + short-region smoothing
 * 5. Conservative flow-rate fault detection (catches acute clogs, zero-span bursts & freezes without nuking benign ramps/speed switches)
 */
export function runTimeSeriesQc(dataset: FcsDataset, options: QcOptions = {}): DetailedQcResult {
  const n = dataset.eventCount;
  const rawMinGood = options.minGoodFraction;
  const minGoodFraction =
    typeof rawMinGood === 'number' && Number.isFinite(rawMinGood)
      ? Math.max(0, Math.min(1, rawMinGood))
      : 0.85;
  const rawFlowZ = options.flowRateZThreshold;
  const flowRateZThreshold =
    typeof rawFlowZ === 'number' && Number.isFinite(rawFlowZ) && rawFlowZ > 0
      ? rawFlowZ
      : 3.5;
  const rawSigZ = options.signalDriftZThreshold;
  const hasCustomSigZ = typeof rawSigZ === 'number' && Number.isFinite(rawSigZ) && rawSigZ > 0;
  const signalDriftZThreshold = hasCustomSigZ ? rawSigZ! : 4.0;
  const madLimit =
    typeof options.madLimit === 'number' && Number.isFinite(options.madLimit) && options.madLimit > 0
      ? options.madLimit
      : hasCustomSigZ
        ? signalDriftZThreshold * 1.5
        : 6.0;
  const itLimit =
    typeof options.itLimit === 'number' && Number.isFinite(options.itLimit) && options.itLimit > 0 && options.itLimit < 1
      ? options.itLimit
      : 0.6;
  const forceItBins =
    typeof options.forceItBins === 'number' && Number.isFinite(options.forceItBins) && options.forceItBins >= 10
      ? Math.floor(options.forceItBins)
      : 150;
  const checkMargins = options.checkMargins ?? true;
  const removeZeros = options.removeZeros ?? dataset.modality === 'cytof';
  const warnings: string[] = [];

  if (rawMinGood !== undefined && (!Number.isFinite(rawMinGood) || rawMinGood < 0 || rawMinGood > 1)) {
    warnings.push(`Invalid minGoodFraction (${rawMinGood}); clamped/reset to ${minGoodFraction}.`);
  }
  if (rawFlowZ !== undefined && (!Number.isFinite(rawFlowZ) || rawFlowZ <= 0)) {
    warnings.push(`Invalid flowRateZThreshold (${rawFlowZ}); reset to default ${flowRateZThreshold}.`);
  }
  if (rawSigZ !== undefined && (!Number.isFinite(rawSigZ) || rawSigZ <= 0)) {
    warnings.push(`Invalid signalDriftZThreshold (${rawSigZ}); reset to default ${signalDriftZThreshold}.`);
  }

  const mask = new Uint8Array(n);
  mask.fill(1);

  if (n === 0) {
    warnings.push('Dataset contains 0 events; time-series QC is unassessed and marked failed.');
    return {
      sampleName: dataset.sampleName,
      totalEvents: 0,
      goodEvents: 0,
      goodEventFraction: 0,
      marginEvents: 0,
      flaggedBinCount: 0,
      totalBins: 0,
      passed: false,
      minGoodFraction,
      mask,
      anomalousIntervals: [],
      bins: [],
      flaggedChannels: [],
      hasTimeChannel: false,
      flowRateAssessed: false,
      timeUnit: 'event_index',
      nonMonotonicTime: false,
      warnings,
    };
  }

  // Locate Time channel (supports Time, HDR-T, TIME_MSW+TIME_LSW, Time_ms, AcquisitionTime, Clock)
  const mswIdx = dataset.channels.findIndex((c) => /^time[\s_-]*msw$/i.test(c.name.trim()));
  const lswIdx = dataset.channels.findIndex((c) => /^time[\s_-]*lsw$/i.test(c.name.trim()));
  let timeIdx = -1;
  let combinedTimeCol: Float32Array | null = null;
  if (mswIdx >= 0 && lswIdx >= 0) {
    timeIdx = lswIdx;
    const msw = dataset.columns[mswIdx];
    const lsw = dataset.columns[lswIdx];
    combinedTimeCol = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      combinedTimeCol[i] = msw[i] * 65536 + lsw[i];
    }
  } else {
    timeIdx = dataset.channels.findIndex((c) => TIME_CHANNEL_RE.test(c.name.trim()));
  }

  const hasTimeChannel = timeIdx >= 0;
  const rawTimestep = dataset.timestep;
  if (
    hasTimeChannel &&
    rawTimestep !== undefined &&
    (!Number.isFinite(rawTimestep) || rawTimestep <= 0)
  ) {
    warnings.push(`Invalid $TIMESTEP (${rawTimestep}); falling back to raw time ticks.`);
  }

  let timeCol: Float32Array;
  let globalTMin = Infinity;
  let globalTMax = -Infinity;
  let hasFiniteTime = false;
  let nonMonotonicTime = false;
  let nonFiniteTimeCount = 0;

  if (timeIdx >= 0) {
    const rawTime = combinedTimeCol ?? dataset.columns[timeIdx];
    let prevFinite = -Infinity;
    for (let i = 0; i < n; i++) {
      const t = rawTime[i];
      if (Number.isFinite(t)) {
        hasFiniteTime = true;
        if (t < globalTMin) globalTMin = t;
        if (t > globalTMax) globalTMax = t;
        if (t < prevFinite) nonMonotonicTime = true;
        prevFinite = t;
      } else {
        nonFiniteTimeCount++;
      }
    }
    if (hasFiniteTime) {
      timeCol = rawTime;
      if (nonMonotonicTime) {
        warnings.push(
          'Time channel is non-monotonic (e.g. hardware clock wraparound or concatenated tubes); preserved acquisition row order without sorting.',
        );
      }
      if (nonFiniteTimeCount > 0) {
        warnings.push(
          `Time channel contains ${nonFiniteTimeCount} non-finite timestamp(s); excluded from flow-rate estimation.`,
        );
      }
    } else {
      warnings.push('Time channel contains no finite timestamps; flow-rate stability was not assessed.');
      timeCol = new Float32Array(n);
      for (let i = 0; i < n; i++) timeCol[i] = i;
      globalTMin = 0;
      globalTMax = Math.max(0, n - 1);
    }
  } else {
    warnings.push(
      'No Time channel present; flow-rate stability was not assessed (signal stability evaluated along acquisition order).',
    );
    timeCol = new Float32Array(n);
    for (let i = 0; i < n; i++) timeCol[i] = i;
    globalTMin = 0;
    globalTMax = Math.max(0, n - 1);
  }

  const hasValidTimestep =
    hasTimeChannel &&
    hasFiniteTime &&
    typeof rawTimestep === 'number' &&
    Number.isFinite(rawTimestep) &&
    rawTimestep > 0;
  const timestep = hasValidTimestep ? rawTimestep : undefined;
  const hasRealVaryingTime =
    hasTimeChannel &&
    hasFiniteTime &&
    Number.isFinite(globalTMin) &&
    Number.isFinite(globalTMax) &&
    globalTMax > globalTMin;

  if (hasTimeChannel && hasFiniteTime && !hasRealVaryingTime) {
    warnings.push('Time channel is constant (zero elapsed duration); flow-rate stability was not assessed.');
  }

  // Estimate smallest positive consecutive Time step (tick quantum) using an exact O(n) adjacent-pair scan
  // — never skips sparse integer tick transitions AND never overestimates tickQuantum by stride at 500k!
  let tickQuantum = 0;
  if (hasRealVaryingTime && n >= 2) {
    let minPosDelta = Infinity;
    for (let i = 1; i < n; i++) {
      const tPrev = timeCol[i - 1];
      const tCurr = timeCol[i];
      const delta = tCurr - tPrev;
      if (delta > 0 && delta < minPosDelta) minPosDelta = delta;
    }
    if (Number.isFinite(minPosDelta)) tickQuantum = minPosDelta;
  }

  // Pre-detect monotonic acquisition counter columns (Time, Event #, TIME_MSW/LSW, SORT)
  const monotonicFlags = dataset.channels.map((ch, i) => {
    const trimmed = ch.name.trim();
    if (ACQUISITION_COUNTER_RE.test(trimmed)) return true;
    if (SCATTER_CHANNEL_RE.test(trimmed)) return false;
    return isMonotonicCounterColumn(dataset.columns[i]);
  });

  // Resolve monitored channels: respect options.channels cleanly, else include BOTH scatter (FSC/SSC) and fluorescence!
  const explicitChannels = Boolean(options.channels && options.channels.length > 0);
  const monitoredIndices: number[] = [];
  const monitoredSet = new Set<number>();
  if (explicitChannels) {
    for (const name of options.channels!) {
      const idx = dataset.channels.findIndex((c) => c.name === name || c.stain === name);
      if (idx >= 0 && !monitoredSet.has(idx)) {
        monitoredIndices.push(idx);
        monitoredSet.add(idx);
      }
    }
  } else {
    for (let i = 0; i < dataset.channels.length; i++) {
      const ch = dataset.channels[i];
      const trimmed = ch.name.trim();
      if (TIME_CHANNEL_RE.test(trimmed)) continue;
      if (NON_SIGNAL_QC_RE.test(trimmed)) continue;
      if (monotonicFlags[i]) continue;
      monitoredIndices.push(i);
      monitoredSet.add(i);
    }
  }

  // -------------------------------------------------------------------------
  // Step 1: Margin & non-finite event removal FIRST (respecting options.channels)
  // -------------------------------------------------------------------------
  const marginMask = new Uint8Array(n);
  const nonFiniteMask = new Uint8Array(n);
  let marginEvents = 0;
  let nonFiniteEvents = 0;
  const checkUpperMargin = dataset.modality !== 'cytof';

  const marginChannelIndices: number[] = [];
  if (explicitChannels) {
    for (const idx of monitoredIndices) marginChannelIndices.push(idx);
  } else {
    for (let c = 0; c < dataset.channels.length; c++) {
      const chName = dataset.channels[c].name.trim();
      if (TIME_CHANNEL_RE.test(chName) || monotonicFlags[c]) continue;
      marginChannelIndices.push(c);
    }
  }

  for (const c of marginChannelIndices) {
    const ch = dataset.channels[c];
    const chName = ch.name.trim();
    const col = dataset.columns[c];
    const skipUpper = !checkUpperMargin || SKIP_UPPER_MARGIN_RE.test(chName);
    const isScatter = SCATTER_CHANNEL_RE.test(chName);

    let upperMargin = Infinity;
    if (checkMargins && !skipUpper) {
      let top = Infinity;
      if (ch.amplification && Number.isFinite(ch.amplification[0]) && ch.amplification[0] > 0) {
        const f1 = ch.amplification[0];
        const f2 =
          Number.isFinite(ch.amplification[1]) && ch.amplification[1] > 0
            ? ch.amplification[1]
            : 1;
        const logTop = f2 * Math.pow(10, f1);
        if (Number.isFinite(logTop) && logTop > 0) top = logTop;
      } else if (Number.isFinite(ch.range) && ch.range > 0) {
        top = ch.range;
      }
      if (Number.isFinite(top) && top > 0) {
        // Exact ceiling (handles both 262,143 integer max and 262,144 float ceiling without clipping valid 261,900..262,100 cells!)
        upperMargin = top >= 256 ? top - Math.max(1, top * 1e-5) : top;
      }
    }

    // Detect discrete lower-rail ADC clipping on fluorescence (e.g., BD FACSDiva -111 floor)
    // without falsely removing normal continuous negative baseline-subtracted events!
    let lowerMargin = -Infinity;
    if (checkMargins && !skipUpper && !isScatter) {
      let minV = Infinity;
      for (let e = 0; e < n; e++) {
        const v = col[e];
        if (Number.isFinite(v) && v < minV) minV = v;
      }
      if (Number.isFinite(minV) && minV <= -20) {
        const tol = Math.max(1e-4, Math.abs(minV) * 1e-5);
        let atMin = 0;
        for (let e = 0; e < n; e++) {
          const v = col[e];
          if (Number.isFinite(v) && v <= minV + tol) atMin++;
        }
        // Only treat as hard lower ADC clipping when >= 5 and >= 0.2% of events pile up identically at minV
        if (atMin >= Math.max(5, Math.floor(n * 0.002))) {
          lowerMargin = minV + tol;
        }
      }
    }

    for (let e = 0; e < n; e++) {
      const v = col[e];
      if (!Number.isFinite(v)) {
        if (nonFiniteMask[e] === 0) {
          nonFiniteMask[e] = 1;
          nonFiniteEvents++;
        }
        continue;
      }
      if (checkMargins) {
        const hitUpper = v >= upperMargin;
        const hitLower = (isScatter && !skipUpper && v <= 0) || v <= lowerMargin;
        if (hitUpper || hitLower) {
          if (marginMask[e] === 0) {
            marginMask[e] = 1;
            marginEvents++;
          }
        }
      }
    }
  }

  if (nonFiniteEvents > 0) {
    warnings.push(
      `${nonFiniteEvents} event(s) contain non-finite (NaN/Infinity) values and were marked bad.`,
    );
  }
  if (checkMargins && marginEvents > 0.1 * n) {
    warnings.push(
      `More than ${((marginEvents / n) * 100).toFixed(2)}% of events were flagged on channel margins.`,
    );
  }

  // Exclude margin and non-finite events BEFORE computing bin peak trajectories (acquisition order preserved!)
  const cleanIdxList: number[] = [];
  for (let e = 0; e < n; e++) {
    if (nonFiniteMask[e]) {
      mask[e] = 0;
      continue;
    }
    if (checkMargins && marginMask[e]) {
      mask[e] = 0;
      continue;
    }
    cleanIdxList.push(e);
  }
  const cleanIndices = Int32Array.from(cleanIdxList);
  const nClean = cleanIndices.length;

  // Handle unassessable tiny acquisitions (< 50 events without explicit numBins, or < 10 clean events)
  const hasValidNumBins =
    options.numBins !== undefined && Number.isFinite(options.numBins) && options.numBins >= 1;
  if (options.numBins !== undefined && !hasValidNumBins) {
    warnings.push(`Invalid numBins (${options.numBins}); using automatic PeacoQC binning.`);
  }

  if ((n < 50 && !hasValidNumBins) || nClean < 10) {
    warnings.push(
      n < 50
        ? `Too few events (${n} < 50); time-series drift/flow-rate QC is unassessed.`
        : `Too few non-margin finite events (${nClean} < 10) remaining for time-series QC.`,
    );
    let t0 = 0;
    let t1 = Math.max(0, n - 1);
    if (hasFiniteTime) {
      t0 = globalTMin;
      t1 = globalTMax;
    }
    const singleBin: QcBinSummary = {
      binIndex: 0,
      startTime: t0,
      endTime: t1,
      eventCount: n,
      flowRate: 0,
      flowRateZ: 0,
      maxSignalDriftZ: 0,
      marginFraction: marginEvents / n,
      flagged: false,
      reasons: [],
    };
    const goodEvents = nClean;
    return {
      sampleName: dataset.sampleName,
      totalEvents: n,
      goodEvents,
      goodEventFraction: goodEvents / n,
      marginEvents,
      flaggedBinCount: 0,
      totalBins: 1,
      passed: false,
      minGoodFraction,
      mask,
      anomalousIntervals: [],
      bins: [singleBin],
      flaggedChannels: [],
      hasTimeChannel: hasTimeChannel && hasFiniteTime,
      flowRateAssessed: false,
      timeUnit: hasValidTimestep ? 'seconds' : hasTimeChannel && hasFiniteTime ? 'raw_ticks' : 'event_index',
      timestep,
      nonMonotonicTime,
      warnings,
    };
  }

  // -------------------------------------------------------------------------
  // Step 2: Acquisition-order binning (PeacoQC 50%-overlapping bins by default;
  //         disjoint equal-event bins when caller passes explicit numBins)
  // -------------------------------------------------------------------------
  const binStartList: number[] = [];
  const binEndList: number[] = [];

  if (hasValidNumBins) {
    const reqBins = Math.max(1, Math.min(nClean, Math.floor(options.numBins!)));
    for (let b = 0; b < reqBins; b++) {
      binStartList.push(Math.floor((b * nClean) / reqBins));
      binEndList.push(Math.floor(((b + 1) * nClean) / reqBins));
    }
  } else {
    // PeacoQC FindEventsPerBin + SplitWithOverlap (50% overlap, NO 80-bin cap!)
    const minCells = 150;
    let maxBins = 500;
    const step = 500;

    if (removeZeros && monitoredIndices.length > 0) {
      let minNonZero = nClean;
      for (const chIdx of monitoredIndices) {
        const col = dataset.columns[chIdx];
        let nz = 0;
        for (let i = 0; i < nClean; i++) {
          if (col[cleanIndices[i]] !== 0) nz++;
        }
        if (nz < minNonZero) minNonZero = nz;
      }
      const maxBinsMass = Math.floor(minNonZero / minCells);
      if (maxBinsMass >= 4 && maxBinsMass < maxBins) {
        maxBins = maxBinsMass;
      }
    }

    let eventsPerBin: number;
    if (nClean >= 6000) {
      const maxCells = Math.ceil((nClean / Math.max(4, maxBins)) * 2);
      eventsPerBin = Math.max(minCells, Math.floor(maxCells / step) * step + step);
    } else {
      // For smaller acquisitions (50..5999 events), keep ~20-24 overlapping bins so local spikes & clogs are cleanly resolved
      eventsPerBin = Math.max(24, Math.min(500, Math.round(nClean / 12)));
    }
    const overlap = Math.ceil(eventsPerBin / 2);
    const binStride = Math.max(1, eventsPerBin - overlap);

    for (let start = 0; start < nClean; start += binStride) {
      const end = Math.min(nClean, start + eventsPerBin);
      if (binStartList.length > 0 && end - start < Math.max(15, Math.floor(eventsPerBin * 0.75))) {
        // Merge undersized trailing fragment into previous bin so final bin does not suffer elevated KDE variance
        binEndList[binEndList.length - 1] = end;
        break;
      }
      binStartList.push(start);
      binEndList.push(end);
      if (end >= nClean) break;
    }
  }

  const numBins = binStartList.length;
  const binStarts = Int32Array.from(binStartList);
  const binEnds = Int32Array.from(binEndList);

  // -------------------------------------------------------------------------
  // Step 3: Local acquisition-order Time & conservative Flow-Rate assessment
  // -------------------------------------------------------------------------
  const binStartTimes = new Float64Array(numBins);
  const binEndTimes = new Float64Array(numBins);
  const binFlowRates = new Float64Array(numBins);
  const binSpans = new Float64Array(numBins);
  const binMaxStepDt = new Float64Array(numBins);
  const binZeroSpanBurst = new Uint8Array(numBins);
  const binMarginFracs = new Float64Array(numBins);
  const timeScaleSec = timestep ?? 1;

  for (let b = 0; b < numBins; b++) {
    const start = binStarts[b];
    const end = binEnds[b];
    const count = Math.max(1, end - start);

    // Measure local elapsed time in acquisition order (sum of non-negative consecutive dt steps -> immune to clock wraps!)
    let firstFiniteT = Number.NaN;
    let lastFiniteT = Number.NaN;
    let prevT = Number.NaN;
    let finiteTimeCount = 0;
    let posElapsed = 0;
    let posStepCount = 0;
    let maxJump = 0;

    // Also inspect inter-bin boundary gap from the immediately preceding acquisition event (catches Proof B 60s freezes!)
    const firstOrig = cleanIndices[start];
    if (hasRealVaryingTime && firstOrig > 0) {
      const tBefore = timeCol[firstOrig - 1];
      const tFirst = timeCol[firstOrig];
      if (Number.isFinite(tBefore) && Number.isFinite(tFirst)) {
        const gap = tFirst - tBefore;
        if (gap > maxJump) maxJump = gap;
      }
    }

    for (let i = start; i < end; i++) {
      const idx = cleanIndices[i];
      const t = timeCol[idx];
      if (Number.isFinite(t)) {
        if (finiteTimeCount === 0) firstFiniteT = t;
        lastFiniteT = t;
        if (Number.isFinite(prevT)) {
          const dt = t - prevT;
          if (dt >= 0) {
            posElapsed += dt;
            posStepCount++;
            if (dt > maxJump) maxJump = dt;
          }
        }
        prevT = t;
        finiteTimeCount++;
      }
    }

    binMaxStepDt[b] = maxJump;
    if (finiteTimeCount > 0) {
      binStartTimes[b] = firstFiniteT;
      binEndTimes[b] = lastFiniteT;
      binSpans[b] = posStepCount >= 1 ? posElapsed : Number.NaN;
      if (hasRealVaryingTime && posStepCount >= 1 && posElapsed > 0) {
        const unbiasedDt = ((posElapsed * (posStepCount + 1)) / posStepCount) * timeScaleSec;
        binFlowRates[b] = (posStepCount + 1) / Math.max(1e-9, unbiasedDt);
      } else {
        binFlowRates[b] = Number.NaN;
        if (hasRealVaryingTime && posStepCount >= 1 && posElapsed === 0) {
          binZeroSpanBurst[b] = 1;
        }
      }
    } else {
      binStartTimes[b] = cleanIndices[start];
      binEndTimes[b] = cleanIndices[end - 1];
      binSpans[b] = Number.NaN;
      binFlowRates[b] = Number.NaN;
    }

    // Margin fraction over the raw acquisition span covered by this bin
    const spanOrigStart = cleanIndices[start];
    const spanOrigEnd = cleanIndices[end - 1];
    const rawSpanLen = Math.max(1, spanOrigEnd - spanOrigStart + 1);
    let mCount = 0;
    for (let e = spanOrigStart; e <= spanOrigEnd; e++) {
      if (marginMask[e]) mCount++;
    }
    binMarginFracs[b] = mCount / rawSpanLen;
  }

  const medBinSpan = medianOf(binSpans);
  const isCoarseClock =
    hasRealVaryingTime &&
    numBins >= 2 &&
    tickQuantum > 0 &&
    medBinSpan < 3 * tickQuantum;
  if (isCoarseClock) {
    warnings.push(
      `Time channel resolution (step ≈ ${tickQuantum}) is too coarse for bin duration (median span ${medBinSpan.toFixed(2)}); flow-rate stability was skipped.`,
    );
  }

  const flowRateAssessed = hasRealVaryingTime && !isCoarseClock && numBins >= 2 && nClean >= 10;
  const flowRateZs = new Float64Array(numBins);
  const logRateDiffs = new Float64Array(numBins);
  const binFreezeFlag = new Uint8Array(numBins);
  let medLogRate = 0;

  if (flowRateAssessed) {
    const logRates = new Float64Array(numBins);
    let finiteRateBins = 0;
    for (let b = 0; b < numBins; b++) {
      const r = binFlowRates[b];
      if (Number.isFinite(r) && r > 0) {
        logRates[b] = Math.log(r);
        finiteRateBins++;
      } else {
        logRates[b] = Number.NaN;
      }
    }
    if (finiteRateBins >= 2) {
      medLogRate = medianOf(logRates);
      const madLogRate = madOf(logRates, medLogRate);
      const quantFloor =
        tickQuantum > 0 && Number.isFinite(medBinSpan) && medBinSpan > 0
          ? Math.log1p(tickQuantum / medBinSpan)
          : 0;
      const logRateScale = Math.max(1.4826 * madLogRate, 0.02, quantFloor);
      const freezeCutoff = Math.max(
        10 * (Number.isFinite(medBinSpan) && medBinSpan > 0 ? medBinSpan : 0),
        50 * tickQuantum,
      );

      for (let b = 0; b < numBins; b++) {
        if (freezeCutoff > 0 && binMaxStepDt[b] > freezeCutoff) {
          binFreezeFlag[b] = 1;
        }
        if (Number.isFinite(logRates[b])) {
          const diff = Math.abs(logRates[b] - medLogRate);
          logRateDiffs[b] = diff;
          flowRateZs[b] = diff / logRateScale;
        } else if (binZeroSpanBurst[b]) {
          const count = Math.max(2, binEnds[b] - binStarts[b]);
          const surrogateDt = Math.max(
            1e-9,
            (tickQuantum > 0 ? 0.1 * tickQuantum : 1e-6) * timeScaleSec,
          );
          const burstRate = count / surrogateDt;
          binFlowRates[b] = burstRate;
          logRateDiffs[b] = Math.abs(Math.log(burstRate) - medLogRate);
          const burstZ = logRateDiffs[b] / logRateScale;
          flowRateZs[b] = Math.max(burstZ, flowRateZThreshold * 2, 10);
        } else {
          flowRateZs[b] = 0;
        }
        if (binFreezeFlag[b]) {
          flowRateZs[b] = Math.max(flowRateZs[b], flowRateZThreshold * 2, 10);
        }
      }
    }
  }
  for (let b = 0; b < numBins; b++) {
    if (!flowRateAssessed || !Number.isFinite(binFlowRates[b])) binFlowRates[b] = 0;
  }

  // -------------------------------------------------------------------------
  // Step 4: PeacoQC KDE peak extraction across scatter + fluorescence channels
  // -------------------------------------------------------------------------
  const kdeScratch = createKdeScratch();
  const featureColumns: Float64Array[] = [];
  const featureObserved: Uint8Array[] = [];
  const featureChannelNames: string[] = [];
  const featureSpans: number[] = [];
  const monotonicDriftChannels: string[] = [];

  if (numBins >= 2) {
    for (const chIdx of monitoredIndices) {
      const ch = dataset.channels[chIdx];
      const rawCol = dataset.columns[chIdx];
      const chName = ch.name.trim();
      const isScatter = SCATTER_CHANNEL_RE.test(chName);

      // Transform into stabilized scale without any discontinuous maxV<=25 cliff or CyTOF outlier squashing!
      let col: Float32Array;
      if (dataset.modality === 'cytof' && !isScatter) {
        // Unbounded arcsinh(x / 5): 100% immune to single 1e6 ion-burst outliers!
        col = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          const v = rawCol[i];
          col[i] = Number.isFinite(v) ? Math.asinh(v * 0.2) : Number.NaN;
        }
      } else if (isScatter) {
        const effRange = Number.isFinite(ch.range) && ch.range > 0 ? ch.range : 262144;
        col = transformColumn(rawCol, { type: 'linear', min: 0, max: effRange });
      } else if (Number.isFinite(ch.range) && ch.range > 0 && ch.range <= 20) {
        // Explicitly small transformed $PnR (e.g., [0..10] pre-transformed data) — NO maxV<=25 cliff on raw 262k channels!
        col = transformColumn(rawCol, { type: 'linear', min: 0, max: ch.range });
      } else {
        const tx = defaultTransformForChannel(ch, dataset.modality);
        col = transformColumn(rawCol, tx);
      }

      let minVal = Infinity;
      let maxVal = -Infinity;
      for (let i = 0; i < nClean; i++) {
        const v = col[cleanIndices[i]];
        if (Number.isFinite(v)) {
          if (v < minVal) minVal = v;
          if (v > maxVal) maxVal = v;
        }
      }
      const chSpan = Number.isFinite(minVal) && Number.isFinite(maxVal) ? maxVal - minVal : 0;
      if (!(chSpan > 1e-12)) continue;

      const { trajectories, binMedians } = extractChannelPeakTrajectories(
        col,
        cleanIndices,
        binStarts,
        binEnds,
        removeZeros && !isScatter,
        kdeScratch,
      );
      if (numBins >= 10) {
        const trend = isMonotonicDriftTrajectory(binMedians);
        if (trend) monotonicDriftChannels.push(`${ch.name} (${trend})`);
      }
      for (const traj of trajectories) {
        featureColumns.push(traj.values);
        featureObserved.push(traj.observed);
        featureChannelNames.push(ch.name);
        featureSpans.push(chSpan);
      }
    }
  }

  if (monotonicDriftChannels.length > 0) {
    warnings.push(
      `Monotonic signal trend detected in channel(s): ${monotonicDriftChannels.slice(0, 6).join(', ')}${monotonicDriftChannels.length > 6 ? ` (+${monotonicDriftChannels.length - 6} more)` : ''}.`,
    );
  }

  // -------------------------------------------------------------------------
  // Step 5: Multivariate Isolation Tree (IT) + Spline-Smoothed MAD + Short-Region Smoothing
  // -------------------------------------------------------------------------
  const maxSignalZs = new Float64Array(numBins);
  const signalBinFlagged = new Uint8Array(numBins);
  const flaggedChannelSet = new Set<string>();

  if (numBins >= 2 && featureColumns.length > 0) {
    // 5a. Multivariate deterministic SD-reduction Isolation Tree (active when numBins >= forceItBins)
    const itKeep =
      numBins >= forceItBins
        ? runIsolationTreeSd(featureColumns, numBins, itLimit)
        : new Uint8Array(numBins).fill(1);

    const inlierBins: number[] = [];
    for (let b = 0; b < numBins; b++) {
      if (itKeep[b]) inlierBins.push(b);
    }
    const inlierCount = inlierBins.length;
    const splineLambda =
      inlierCount < 15
        ? 0.25
        : inlierCount < 30
          ? 0.8
          : 2.9 * Math.max(1, Math.pow(inlierCount / 44, 2.28));

    // Finite-sample high-dimensional multiplicity adjustment when monitoring > 16 peak trajectories
    // (scales as 1/sqrt(B) since MAD estimation variance shrinks on large-B files like 550k Aurora)
    const effMadLimit =
      featureColumns.length > 16
        ? madLimit *
          (1 + 0.12 * Math.log2(featureColumns.length / 16) * Math.min(1, Math.sqrt(60 / Math.max(1, inlierCount))))
        : madLimit;

    const madBinFlagged = new Uint8Array(numBins);
    const inlierBuf = new Float64Array(inlierCount);

    // 5b. Spline-smoothed scale-adaptive MAD over IT-clean bins (NO hardcoded 0.015 floor!)
    const rawConfirmFloor = 2.0;
    for (let f = 0; f < featureColumns.length; f++) {
      const traj = featureColumns[f];
      const obsMask = featureObserved[f];
      const chName = featureChannelNames[f];
      const chSpan = featureSpans[f];
      const obsVals: number[] = [];
      for (let i = 0; i < inlierCount; i++) {
        const b = inlierBins[i];
        const v = traj[b];
        inlierBuf[i] = v;
        if (obsMask[b]) obsVals.push(v);
      }

      // Compute raw MAD over actually observed (non-imputed) bins so 40-48% median-filled bins
      // in intermittent secondary peaks never collapse MAD to 0!
      const rawRef = obsVals.length >= 4 ? obsVals : inlierBuf;
      const rawMed = medianOf(rawRef);
      const rawMad = 1.4826 * madOf(rawRef, rawMed);
      const smoothed =
        inlierCount >= 4 ? smoothPeakTrajectory(inlierBuf, splineLambda) : Float64Array.from(inlierBuf);
      const med = medianOf(smoothed);
      const madVal = 1.4826 * madOf(smoothed, med);
      // Guard against spline/imputation collapse of MAD & 0-MAD quantized channels while remaining ~75x tighter than 0.015
      const rawFloorFrac = obsVals.length < 30 ? 0.72 : 0.45;
      const scale = Math.max(madVal, rawFloorFrac * rawMad, 2e-4 * chSpan);
      const rawScale = Math.max(rawMad, 2e-4 * chSpan);

      for (let i = 0; i < inlierCount; i++) {
        const b = inlierBins[i];
        const diffSmooth = smoothed[i] - med;
        const diffRaw = traj[b] - rawMed;
        const zSmooth = Math.abs(diffSmooth) / scale;
        const zRaw = Math.abs(diffRaw) / rawScale;
        if (zSmooth > maxSignalZs[b]) maxSignalZs[b] = zSmooth;
        // Require smoothed trajectory to exceed MAD limit AND raw peak to genuinely move in the same
        // direction (eliminates cubic-spline spillover onto clean neighbor bins while preserving subtle sustained drifts!)
        if (
          zSmooth > effMadLimit &&
          zRaw > rawConfirmFloor &&
          diffRaw * diffSmooth > 0 &&
          Math.abs(diffRaw) >= 0.4 * Math.abs(diffSmooth)
        ) {
          madBinFlagged[b] = 1;
          flaggedChannelSet.add(chName);
        }
      }

      // Compute diagnostic z-scores & channel attribution for IT-flagged bins
      for (let b = 0; b < numBins; b++) {
        if (itKeep[b]) continue;
        const z = Math.abs(traj[b] - med) / scale;
        if (z > maxSignalZs[b]) maxSignalZs[b] = z;
        if (z > Math.min(effMadLimit, 4.0)) {
          flaggedChannelSet.add(chName);
        }
      }
    }

    // Combine IT + MAD good-bin mask (1 = good, 0 = bad)
    const goodBins = new Uint8Array(numBins);
    let anyBad = false;
    for (let b = 0; b < numBins; b++) {
      const good = itKeep[b] === 1 && madBinFlagged[b] === 0;
      goodBins[b] = good ? 1 : 0;
      if (!good) anyBad = true;
    }

    // 5c. PeacoQC RemoveShortRegions: remove isolated short islands of good bins (< consecutiveBins)
    const consecutiveLimit =
      typeof options.consecutiveBins === 'number' && Number.isFinite(options.consecutiveBins) && options.consecutiveBins >= 1
        ? Math.floor(options.consecutiveBins)
        : numBins >= 30
          ? 5
          : Math.max(2, Math.floor(numBins / 6));

    if (anyBad && consecutiveLimit > 1) {
      let runStart = 0;
      while (runStart < numBins) {
        if (goodBins[runStart] === 0) {
          runStart++;
          continue;
        }
        let runEnd = runStart;
        while (runEnd < numBins && goodBins[runEnd] === 1) runEnd++;
        const runLen = runEnd - runStart;
        // Only remove short good islands that are strictly shorter than consecutiveLimit and don't erase the entire file
        if (runLen < consecutiveLimit && runLen < numBins) {
          for (let b = runStart; b < runEnd; b++) goodBins[b] = 0;
        }
        runStart = runEnd;
      }
    }

    for (let b = 0; b < numBins; b++) {
      if (goodBins[b] === 0) signalBinFlagged[b] = 1;
    }
  }

  // -------------------------------------------------------------------------
  // Step 6: Conservative Flow-Rate Fault Gate (immune to benign ramps & Low->High speed switches)
  // -------------------------------------------------------------------------
  const flowBinFlagged = new Uint8Array(numBins);
  if (flowRateAssessed) {
    // 6a. Always flag genuine severe fluidics faults: zero-span dumps, freezes, and >=4x extreme rate excursions
    const extremeFlowCandidates: number[] = [];
    for (let b = 0; b < numBins; b++) {
      if (binZeroSpanBurst[b] || binFreezeFlag[b]) {
        flowBinFlagged[b] = 1;
        continue;
      }
      if (
        (signalBinFlagged[b] || maxSignalZs[b] > 4.0) &&
        flowRateZs[b] > Math.max(flowRateZThreshold, 5.0) &&
        logRateDiffs[b] > Math.log(2.0)
      ) {
        // Co-occurring >=2x flow-rate excursion during confirmed or elevated signal drift
        flowBinFlagged[b] = 1;
        continue;
      }
      if (flowRateZs[b] > Math.max(flowRateZThreshold, 5.0) && logRateDiffs[b] > Math.log(4.0)) {
        extremeFlowCandidates.push(b);
      }
    }

    // 6b. Guard against benign cytometer speed switches (Low -> High or High -> Low plateau):
    //     if ALL extreme candidates form a single contiguous prefix or suffix plateau with internally
    //     flat rate (CV < 0.15) and ZERO signal drift in that plateau, warn instead of deleting clean cells!
    let isBenignSpeedSwitch = false;
    if (extremeFlowCandidates.length >= 3) {
      const first = extremeFlowCandidates[0];
      const last = extremeFlowCandidates[extremeFlowCandidates.length - 1];
      const isContiguous = last - first + 1 === extremeFlowCandidates.length;
      const isPrefixOrSuffix = first === 0 || last === numBins - 1;
      if (isContiguous && isPrefixOrSuffix) {
        let hasSignalDriftInPlateau = false;
        let sumR = 0;
        let sumR2 = 0;
        for (const b of extremeFlowCandidates) {
          if (signalBinFlagged[b]) hasSignalDriftInPlateau = true;
          const r = binFlowRates[b];
          sumR += r;
          sumR2 += r * r;
        }
        const meanR = sumR / extremeFlowCandidates.length;
        const varR = Math.max(0, sumR2 / extremeFlowCandidates.length - meanR * meanR);
        const cvR = meanR > 0 ? Math.sqrt(varR) / meanR : 1;
        if (!hasSignalDriftInPlateau && cvR < 0.15) {
          isBenignSpeedSwitch = true;
          warnings.push(
            `Detected a stable cytometer acquisition speed change across bins ${first}..${last} with stable signal; preserved events (not flagged as fluidics clog).`,
          );
        }
      }
    }

    if (!isBenignSpeedSwitch) {
      for (const b of extremeFlowCandidates) flowBinFlagged[b] = 1;
    }
  }

  // -------------------------------------------------------------------------
  // Step 7: Combine bin flags, update per-event mask, and merge anomalous intervals
  // -------------------------------------------------------------------------
  const bins: QcBinSummary[] = [];
  const binMarginSeverity = new Float64Array(numBins);
  let flaggedBinCount = 0;

  for (let b = 0; b < numBins; b++) {
    const reasons: Array<'flow_rate' | 'signal_drift' | 'margin'> = [];
    if (flowBinFlagged[b]) reasons.push('flow_rate');
    if (signalBinFlagged[b]) reasons.push('signal_drift');
    // Only flag an entire bin for margin if >50% of its raw acquisition window is saturated/clipped
    // (individual margin events are already cleanly excluded in Step 1!)
    if (checkMargins && binMarginFracs[b] > 0.5) {
      reasons.push('margin');
      binMarginSeverity[b] = binMarginFracs[b] * 10;
    }

    const flagged = reasons.length > 0;
    if (flagged) {
      flaggedBinCount++;
      for (let i = binStarts[b]; i < binEnds[b]; i++) {
        mask[cleanIndices[i]] = 0;
      }
    }

    bins.push({
      binIndex: b,
      startTime: binStartTimes[b],
      endTime: binEndTimes[b],
      eventCount: binEnds[b] - binStarts[b],
      flowRate: binFlowRates[b],
      flowRateZ: flowRateZs[b],
      maxSignalDriftZ: maxSignalZs[b],
      marginFraction: binMarginFracs[b],
      flagged,
      reasons,
    });
  }

  const anomalousIntervals: QcAnomalyInterval[] = [];
  let cur: QcAnomalyInterval | null = null;
  for (const bin of bins) {
    if (bin.flagged) {
      const sev = Math.max(bin.flowRateZ, bin.maxSignalDriftZ, binMarginSeverity[bin.binIndex]);
      if (!cur) {
        cur = {
          startTime: bin.startTime,
          endTime: bin.endTime,
          startBin: bin.binIndex,
          endBin: bin.binIndex,
          reasons: [...bin.reasons],
          severity: sev,
        };
      } else {
        cur.endTime = Math.max(cur.endTime, bin.endTime);
        cur.endBin = bin.binIndex;
        cur.severity = Math.max(cur.severity, sev);
        for (const r of bin.reasons) {
          if (!cur.reasons.includes(r)) cur.reasons.push(r);
        }
      }
    } else if (cur) {
      anomalousIntervals.push(cur);
      cur = null;
    }
  }
  if (cur) anomalousIntervals.push(cur);

  let goodEvents = 0;
  for (let e = 0; e < n; e++) {
    if (mask[e]) goodEvents++;
  }
  const goodEventFraction = goodEvents / n;

  return {
    sampleName: dataset.sampleName,
    totalEvents: n,
    goodEvents,
    goodEventFraction,
    marginEvents,
    flaggedBinCount,
    totalBins: numBins,
    passed: goodEventFraction >= minGoodFraction,
    minGoodFraction,
    mask,
    anomalousIntervals,
    bins,
    flaggedChannels: [...flaggedChannelSet],
    hasTimeChannel: hasTimeChannel && hasFiniteTime,
    flowRateAssessed,
    timeUnit: hasValidTimestep ? 'seconds' : hasTimeChannel && hasFiniteTime ? 'raw_ticks' : 'event_index',
    timestep,
    nonMonotonicTime,
    warnings,
  };
}
