import { resolveChannelIndex } from './gating.js';
import type {
  BeadAnalyteResult,
  BeadAssayResult,
  CellCycleResult,
  FcsDataset,
  FourPLFitOptions,
  FourPLFitResult,
  FourPLInterpolationResult,
  FourPLInterpolationStatus,
  FourPLParams,
  FourPLStandardPoint,
  FourPLWeighting,
  ProliferationGeneration,
  ProliferationResult,
} from './types.js';

/** Abramowitz & Stegun 7.1.26 approximation to erf(x) (error < 1.5e-7). */
function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const poly =
    t *
    (0.254829592 +
      t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  return sign * (1 - poly * Math.exp(-ax * ax));
}

function gaussianPdf(x: number, mu: number, sd: number): number {
  const s = Math.max(1e-9, sd);
  const z = (x - mu) / s;
  return Math.exp(-0.5 * z * z) / (s * Math.sqrt(2 * Math.PI));
}

/**
 * Broadened boxcar kernel on [a, b] convolved with Gaussian N(0, sd^2).
 * Used as the exact closed-form integral for piecewise-polynomial S-phase compartments.
 */
function broadenedSegmentPdf(x: number, a: number, b: number, sd: number): number {
  const span = Math.max(1e-6, b - a);
  const denom = Math.max(1e-9, Math.SQRT2 * Math.max(1e-9, sd));
  return Math.max(0, (0.5 * (erf((x - a) / denom) - erf((x - b) / denom))) / span);
}

export interface AssayFitDiagnostics {
  /** Coefficient of determination (R^2) between observed histogram counts and fitted model curve. */
  rSquared: number;
  /** Root mean squared error between observed and fitted histogram bin counts. */
  rmsError: number;
  /** Number of in-mask events excluded as non-finite or out-of-domain (e.g. <= 0) prior to fitting. */
  excludedEvents: number;
  /** Fraction of in-mask events retained and explained by the fitted model domain. */
  explainedEventFraction: number;
  /** Qualitative model validity flag based on R^2 and biological sanity checks. */
  fitQuality: 'good' | 'poor' | 'invalid';
  /** Plain-language goodness-of-fit and biological sanity warnings. */
  warnings: string[];
}

export type DetailedCellCycleResult = CellCycleResult & AssayFitDiagnostics;
export type DetailedProliferationResult = ProliferationResult & AssayFitDiagnostics;
export type DetailedBeadAssayResult = BeadAssayResult & {
  /** Diagnostic warnings (e.g. unnamed bead labels, low cluster counts, non-positive PE events). */
  warnings: string[];
  /** Whether a 2D scatter (FSC/SSC) Size Class A/B split was applied. */
  use2DSizeSplit?: boolean;
  /** Minimum Fisher separation between adjacent APC clusters within the same size class. */
  minClusterSeparation?: number;
};

const DNA_DEDICATED_NAME_RE =
  /^(?:PI|DAPI|DNA[-_\s]?(?:PI|DAPI|1|2)?|DRAQ5|DRAQ7|HOECHST\d*|FXCYCLE|VYBRANT|SYTOX(?:\s*(?:GREEN|BLUE|RED|ORANGE|DEEP\s*RED|AADVANCED))?)(?:[-_\s]?[AHW])?$/i;
const DNA_DEDICATED_STAIN_RE =
  /\b(?:dna|propidium|dapi|hoechst|draq5|draq7|fxcycle|vybrant|sytox)\b/i;
const DNA_7AAD_RE = /\b7-?aad\b/i;
const VIABILITY_HINT_RE = /\b(?:viab(?:ility)?|live[\s/_-]*dead|dead|zombie)\b/i;

const PROLIF_DYE_RE =
  /\b(?:cfse|ctv|ctfr|cty|celltrace|cpd|efluor|pkh26|pkh67|violet\s*prolif)\b/i;
const PROLIF_NAME_RE = /^(?:cfse|ctv|ctfr|cty|celltrace)(?:[-_\s]?[AHW])?$/i;

const APC_TANDEM_RE =
  /\bapc[-_\s]*(?:cy\d*|h7|r\d+|fire\s*\d*|efluor\s*\d*|vio\s*\d*|alexa\s*\d*|af\d+|7\d\d|6\d\d)/i;
const PE_TANDEM_RE =
  /\bpe[-_\s]*(?:cy\d*|tx|texas|cf\d*|dazzle\s*\d*|fire\s*\d*|vio\s*\d*|efluor\s*\d*|alexa\s*\d*|af\d+|594|610|5|7)/i;

function channelMeasureRank(name: string, stain: string): number {
  const n = name.trim();
  const s = stain.trim();
  if (/(?:^|[-_\s])A$/i.test(n) || /\barea\b/i.test(n) || /(?:^|[-_\s])A$/i.test(s)) return 0;
  if (!/(?:^|[-_\s])[HW]$/i.test(n) && !/\b(?:height|width)\b/i.test(n)) return 1;
  if (/(?:^|[-_\s])H$/i.test(n) || /\bheight\b/i.test(n)) return 2;
  return 3;
}

function pickBestChannel<T extends { name: string; stain: string }>(
  channels: readonly T[],
  pred: (c: T) => boolean,
): T | undefined {
  const matches = channels.filter(pred);
  if (matches.length === 0) return undefined;
  matches.sort(
    (a, b) => channelMeasureRank(a.name, a.stain) - channelMeasureRank(b.name, b.stain),
  );
  return matches[0];
}

function medianSorted(sorted: readonly number[] | Float64Array): number {
  const n = sorted.length;
  if (n === 0) return Number.NaN;
  const mid = n >>> 1;
  return n % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

function formatCurveX(x: number, span: number): number {
  if (!Number.isFinite(x)) return 0;
  if (span < 20) return Number(x.toFixed(4));
  if (span < 500) return Number(x.toFixed(2));
  return Number(x.toFixed(1));
}

function formatConcentration(conc: number): number {
  if (!Number.isFinite(conc)) return conc;
  if (conc === 0) return 0;
  return Number(conc.toPrecision(6));
}

/**
 * Find local density peaks in a 1D smoothed histogram with prominence filtering.
 */
function findSmoothPeaks(
  smooth: Float64Array,
  startIdx: number,
  endIdx: number,
  minHeight: number,
  minProminence: number,
  minDistanceBins: number,
): Array<{ bin: number; height: number; prominence: number }> {
  const n = smooth.length;
  const lo = Math.max(1, startIdx);
  const hi = Math.min(n - 2, endIdx);
  const rawPeaks: Array<{ bin: number; height: number; prominence: number }> = [];

  for (let i = lo; i <= hi; i++) {
    const h = smooth[i];
    if (h < minHeight) continue;
    // Allow plateau peaks by taking plateau midpoint
    if (h < smooth[i - 1] || h < smooth[i + 1]) continue;
    let r = i;
    while (r < hi && smooth[r + 1] === h) r++;
    if (r < n - 1 && smooth[r + 1] > h) {
      i = r;
      continue;
    }
    const mid = Math.floor(0.5 * (i + r));
    i = r;

    // Compute topological prominence (drop to higher peak on each side)
    let leftMin = h;
    for (let j = mid - 1; j >= 0; j--) {
      if (smooth[j] < leftMin) leftMin = smooth[j];
      if (smooth[j] > h) break;
    }
    let rightMin = h;
    for (let j = mid + 1; j < n; j++) {
      if (smooth[j] < rightMin) rightMin = smooth[j];
      if (smooth[j] > h) break;
    }
    const prominence = h - Math.max(leftMin, rightMin);
    if (prominence >= minProminence) {
      rawPeaks.push({ bin: mid, height: h, prominence });
    }
  }

  // Greedy non-maximum suppression by height within minDistanceBins
  rawPeaks.sort((a, b) => b.height - a.height);
  const kept: Array<{ bin: number; height: number; prominence: number }> = [];
  for (const p of rawPeaks) {
    if (kept.every((k) => Math.abs(k.bin - p.bin) >= minDistanceBins)) {
      kept.push(p);
    }
  }
  kept.sort((a, b) => a.bin - b.bin);
  return kept;
}

interface CellCycleEmFit {
  mu1: number;
  sd1: number;
  mu2: number;
  sd2: number;
  w1: number;
  wS: number;
  wSPieces: [number, number, number, number];
  w2: number;
  emLoX: number;
  emHiX: number;
  fitScaleN: number;
  useEmWindow: boolean;
  coarseR2: number;
  fullR2: number;
  rmsError: number;
  logLik: number;
  llDrops: number;
}

/**
 * Evaluate the 4-compartment broadened piecewise-polynomial S-phase + Gaussian G1/G2 mixture
 * at histogram bin centers and run strictly monotonic Generalized EM (0 denominator mismatch,
 * 0 non-monotonic LL drops).
 */
function fitCellCycleCandidate(
  hist: Float64Array,
  smooth: Float64Array,
  binCenters: Float64Array,
  binWidth: number,
  xMin: number,
  xMax: number,
  effectiveHistN: number,
  initMu1: number,
  initMu2: number,
): CellCycleEmFit {
  const bins = hist.length;
  const S_PIECES = 4;
  const b1 = Math.max(1, Math.min(bins - 2, Math.round((initMu1 - xMin) / binWidth)));
  const b2 = Math.max(1, Math.min(bins - 2, Math.round((initMu2 - xMin) / binWidth)));

  // Estimate initial sd1 from left flank HWHM of G1 (uncontaminated by S-phase)
  const g1PeakVal = Math.max(smooth[b1], 1e-9);
  let leftHalf = b1;
  while (leftHalf > 0 && smooth[leftHalf] > g1PeakVal * 0.5) leftHalf--;
  let sd1 = Math.max(
    initMu1 * 0.015,
    Math.min(initMu1 * 0.14, ((b1 - leftHalf) * binWidth) / Math.sqrt(2 * Math.LN2)),
  );
  if (!Number.isFinite(sd1) || sd1 <= 0) sd1 = initMu1 * 0.05;

  // Estimate initial sd2 from right flank HWHM of G2 (uncontaminated by S-phase)
  const g2PeakVal = Math.max(smooth[b2], 1e-9);
  let rightHalf = b2;
  while (rightHalf < bins - 1 && smooth[rightHalf] > g2PeakVal * 0.5) rightHalf++;
  let sd2 = Math.max(
    initMu2 * 0.015,
    Math.min(initMu2 * 0.14, ((rightHalf - b2) * binWidth) / Math.sqrt(2 * Math.LN2)),
  );
  if (!Number.isFinite(sd2) || sd2 <= 0) sd2 = sd1 * (initMu2 / Math.max(1e-6, initMu1));

  // Refine initial outer-flank estimates (Watson Pragmatic left-of-G1 / right-of-G2 moments)
  // only when the flank has clean density.
  let mu1 = initMu1;
  let mu2 = Math.max(1.6 * mu1, Math.min(2.3 * mu1, initMu2));

  // Choose EM window excluding distant sub-G1 debris and >4N polyploid tails.
  // If a valley exists below mu1 in [0.55*mu1, 0.90*mu1], anchor emLoX near that valley so
  // moderate sub-G1 apoptotic debris (e.g. 0.65*G1) does not contaminate G0/G1.
  let emLoX = Math.max(xMin, Math.min(mu1 * 0.72, mu1 - 3.0 * sd1));
  const subLoBin = Math.max(1, Math.floor((mu1 * 0.55 - xMin) / binWidth));
  const subHiBin = Math.max(subLoBin + 1, Math.min(b1 - 2, Math.floor((mu1 * 0.88 - xMin) / binWidth)));
  if (subHiBin > subLoBin) {
    let valleyBin = -1;
    let valleyVal = Infinity;
    for (let j = subLoBin; j <= subHiBin; j++) {
      if (smooth[j] < valleyVal) {
        valleyVal = smooth[j];
        valleyBin = j;
      }
    }
    if (valleyBin > subLoBin) {
      let leftMax = 0;
      for (let j = Math.max(0, subLoBin - 8); j < valleyBin; j++) {
        if (smooth[j] > leftMax) leftMax = smooth[j];
      }
      // Genuine sub-G1 peak/hump separated by a valley to the left of G1
      if (leftMax > valleyVal * 1.25 && leftMax > g1PeakVal * 0.08) {
        emLoX = Math.max(emLoX, binCenters[valleyBin]);
      }
    }
  }
  const emHiX = Math.min(xMax, Math.max(mu2 * 1.32, mu2 + 3.5 * sd2));

  const activeBins: number[] = [];
  let emHistTotal = 0;
  for (let b = 0; b < bins; b++) {
    const c = hist[b];
    if (c <= 0) continue;
    const x = binCenters[b];
    if (x >= emLoX && x <= emHiX) {
      activeBins.push(b);
      emHistTotal += c;
    }
  }
  const useEmWindow = emHistTotal >= Math.max(20, effectiveHistN * 0.30);
  if (!useEmWindow) {
    activeBins.length = 0;
    for (let b = 0; b < bins; b++) {
      if (hist[b] > 0) activeBins.push(b);
    }
  }
  const fitScaleN = useEmWindow ? emHistTotal : effectiveHistN;

  // Initialize component weights proportionally from local smoothed density
  const g1Dens = Math.max(1e-6, smooth[b1] * Math.sqrt(2 * Math.PI) * (sd1 / binWidth));
  const g2Dens = Math.max(1e-6, smooth[b2] * Math.sqrt(2 * Math.PI) * (sd2 / binWidth));
  const sDens: [number, number, number, number] = [0, 0, 0, 0];
  let sDensSum = 0;
  const pieceSpan = Math.max(1e-6, (mu2 - mu1) / S_PIECES);
  for (let p = 0; p < S_PIECES; p++) {
    const uMid = (p + 0.5) / S_PIECES;
    const midX = mu1 + uMid * (mu2 - mu1);
    const mb = Math.max(0, Math.min(bins - 1, Math.round((midX - xMin) / binWidth)));
    const d = Math.max(1e-6, smooth[mb] * (pieceSpan / binWidth) * 0.65);
    sDens[p] = d;
    sDensSum += d;
  }
  const initTot = g1Dens + g2Dens + sDensSum;
  let w1 = Math.max(0.05, Math.min(0.85, g1Dens / initTot));
  let w2 = Math.max(0.05, Math.min(0.85, g2Dens / initTot));
  const wSInitRem = Math.max(0.08, 1 - w1 - w2);
  const wScale = (1 - wSInitRem) / Math.max(1e-9, w1 + w2);
  w1 *= wScale;
  w2 *= wScale;
  const wSPieces: [number, number, number, number] = [0, 0, 0, 0];
  for (let p = 0; p < S_PIECES; p++) {
    wSPieces[p] = wSInitRem * (sDens[p] / Math.max(1e-9, sDensSum));
  }

  const evalSComp = (x: number, p: number, m1: number, s1: number, m2: number, s2: number): number => {
    const span = Math.max(1e-6, m2 - m1);
    const a = m1 + (p / S_PIECES) * span;
    const b = m1 + ((p + 1) / S_PIECES) * span;
    const uMid = (p + 0.5) / S_PIECES;
    const sK = s1 + uMid * (s2 - s1);
    return broadenedSegmentPdf(x, a, b, sK);
  };

  const computeLL = (
    cw1: number,
    cwS: readonly number[],
    cw2: number,
    cm1: number,
    cs1: number,
    cm2: number,
    cs2: number,
  ): number => {
    let ll = 0;
    for (let idx = 0; idx < activeBins.length; idx++) {
      const b = activeBins[idx];
      const count = hist[b];
      const x = binCenters[b];
      let tot = cw1 * gaussianPdf(x, cm1, cs1) + cw2 * gaussianPdf(x, cm2, cs2) + 1e-18;
      for (let p = 0; p < S_PIECES; p++) {
        tot += cwS[p] * evalSComp(x, p, cm1, cs1, cm2, cs2);
      }
      ll += count * Math.log(tot);
    }
    return ll;
  };

  // Pre-allocate responsibility buffers (same E-step responsibilities used for BOTH mean & variance -> 0 denominator mismatch)
  const nAct = activeBins.length;
  const r1Buf = new Float64Array(nAct);
  const r2Buf = new Float64Array(nAct);

  // Anchor range so EM refines peak positions without jumping onto a different population
  const mu1LoBound = Math.max(xMin, initMu1 * 0.82);
  const mu1HiBound = Math.min(xMax, initMu1 * 1.18);
  const mu2LoBound = Math.max(xMin, initMu2 * 0.82);
  const mu2HiBound = Math.min(xMax, initMu2 * 1.18);

  let prevLL = computeLL(w1, wSPieces, w2, mu1, sd1, mu2, sd2);
  let llDrops = 0;

  for (let iter = 0; iter < 50; iter++) {
    let sum1 = 0;
    let sum2 = 0;
    const sumS = [0, 0, 0, 0];
    let numMu1 = 0;
    let numMu2 = 0;

    // Single consistent E-step
    for (let idx = 0; idx < nAct; idx++) {
      const b = activeBins[idx];
      const count = hist[b];
      const x = binCenters[b];
      const p1 = w1 * gaussianPdf(x, mu1, sd1);
      const p2 = w2 * gaussianPdf(x, mu2, sd2);
      const pS0 = wSPieces[0] * evalSComp(x, 0, mu1, sd1, mu2, sd2);
      const pS1 = wSPieces[1] * evalSComp(x, 1, mu1, sd1, mu2, sd2);
      const pS2 = wSPieces[2] * evalSComp(x, 2, mu1, sd1, mu2, sd2);
      const pS3 = wSPieces[3] * evalSComp(x, 3, mu1, sd1, mu2, sd2);
      const tot = p1 + p2 + pS0 + pS1 + pS2 + pS3 + 1e-18;

      const r1 = (count * p1) / tot;
      const r2 = (count * p2) / tot;
      r1Buf[idx] = r1;
      r2Buf[idx] = r2;

      sum1 += r1;
      sum2 += r2;
      sumS[0] += (count * pS0) / tot;
      sumS[1] += (count * pS1) / tot;
      sumS[2] += (count * pS2) / tot;
      sumS[3] += (count * pS3) / tot;
      numMu1 += r1 * x;
      numMu2 += r2 * x;
    }

    const total = sum1 + sum2 + sumS[0] + sumS[1] + sumS[2] + sumS[3] + 1e-12;
    // Exact M-step for mixture weights (guaranteed non-decreasing LL)
    const nextW1 = sum1 / total;
    const nextW2 = sum2 / total;
    const nextWS: [number, number, number, number] = [
      sumS[0] / total,
      sumS[1] / total,
      sumS[2] / total,
      sumS[3] / total,
    ];

    w1 = nextW1;
    w2 = nextW2;
    for (let p = 0; p < S_PIECES; p++) wSPieces[p] = nextWS[p];

    const llAfterWeights = computeLL(w1, wSPieces, w2, mu1, sd1, mu2, sd2);

    // Candidate M-step for (mu1, sd1, mu2, sd2) using the EXACT SAME E-step responsibilities & denominators
    let candMu1 = mu1;
    let candMu2 = mu2;
    let candSd1 = sd1;
    let candSd2 = sd2;

    if (sum1 > 10) {
      candMu1 = Math.max(mu1LoBound, Math.min(mu1HiBound, numMu1 / sum1));
    }
    if (sum2 > 10) {
      const rawMu2 = Math.max(mu2LoBound, Math.min(mu2HiBound, numMu2 / sum2));
      candMu2 = Math.max(1.6 * candMu1, Math.min(2.3 * candMu1, rawMu2));
    } else {
      candMu2 = Math.max(1.6 * candMu1, Math.min(2.3 * candMu1, candMu2));
    }

    let numVar1 = 0;
    let numVar2 = 0;
    for (let idx = 0; idx < nAct; idx++) {
      const x = binCenters[activeBins[idx]];
      if (sum1 > 10) {
        const d1 = x - candMu1;
        numVar1 += r1Buf[idx] * d1 * d1;
      }
      if (sum2 > 10) {
        const d2 = x - candMu2;
        numVar2 += r2Buf[idx] * d2 * d2;
      }
    }
    if (sum1 > 10) {
      candSd1 = Math.max(candMu1 * 0.005, Math.min(candMu1 * 0.25, Math.sqrt(numVar1 / sum1)));
    }
    if (sum2 > 10) {
      candSd2 = Math.max(candMu2 * 0.005, Math.min(candMu2 * 0.25, Math.sqrt(numVar2 / sum2)));
    } else {
      candSd2 = Math.max(candSd1, candSd2);
    }

    // Generalized EM monotone acceptance: S-phase depends on (mu1, sd1, mu2, sd2), so damp if needed
    // to guarantee strictly non-decreasing mixture log-likelihood on every single iteration.
    let accepted = false;
    let acceptedLL = llAfterWeights;
    for (const stepAlpha of [1.0, 0.5, 0.25, 0.125]) {
      const tm1 = mu1 + stepAlpha * (candMu1 - mu1);
      const ts1 = sd1 + stepAlpha * (candSd1 - sd1);
      const tm2 = Math.max(1.6 * tm1, Math.min(2.3 * tm1, mu2 + stepAlpha * (candMu2 - mu2)));
      const ts2 = sd2 + stepAlpha * (candSd2 - sd2);
      const llCand = computeLL(w1, wSPieces, w2, tm1, ts1, tm2, ts2);
      if (llCand >= llAfterWeights - 1e-9) {
        mu1 = tm1;
        sd1 = ts1;
        mu2 = tm2;
        sd2 = ts2;
        acceptedLL = llCand;
        accepted = true;
        break;
      }
    }
    if (!accepted) {
      acceptedLL = llAfterWeights;
    }

    if (acceptedLL < prevLL - 1e-6) {
      llDrops++;
    }
    const improvement = acceptedLL - prevLL;
    prevLL = acceptedLL;
    if (iter >= 8 && Math.abs(improvement) < 1e-5 * Math.max(1, Math.abs(acceptedLL))) {
      break;
    }
  }

  // Evaluate R^2 on both the fitted diploid window and full histogram (45 coarse bins of 4 fine bins)
  const scale = fitScaleN * binWidth;
  const fitVals = new Float64Array(bins);
  for (let b = 0; b < bins; b++) {
    const x = binCenters[b];
    let f = w1 * gaussianPdf(x, mu1, sd1) + w2 * gaussianPdf(x, mu2, sd2);
    for (let p = 0; p < S_PIECES; p++) {
      f += wSPieces[p] * evalSComp(x, p, mu1, sd1, mu2, sd2);
    }
    fitVals[b] = f * scale;
  }

  const coarseGroup = 4;
  const coarseBins = Math.floor(bins / coarseGroup);
  let fullObsMean = 0;
  const cObsFull = new Float64Array(coarseBins);
  const cFitFull = new Float64Array(coarseBins);
  const winObs: number[] = [];
  const winFit: number[] = [];

  for (let cb = 0; cb < coarseBins; cb++) {
    let oSum = 0;
    let fSum = 0;
    let inWin = false;
    for (let k = 0; k < coarseGroup; k++) {
      const idx = cb * coarseGroup + k;
      oSum += hist[idx];
      fSum += fitVals[idx];
      const cx = binCenters[idx];
      if (!useEmWindow || (cx >= emLoX && cx <= emHiX)) inWin = true;
    }
    cObsFull[cb] = oSum;
    cFitFull[cb] = fSum;
    fullObsMean += oSum;
    if (inWin) {
      winObs.push(oSum);
      winFit.push(fSum);
    }
  }
  fullObsMean /= Math.max(1, coarseBins);
  let sseFull = 0;
  let sstFull = 0;
  for (let cb = 0; cb < coarseBins; cb++) {
    sseFull += (cObsFull[cb] - cFitFull[cb]) ** 2;
    sstFull += (cObsFull[cb] - fullObsMean) ** 2;
  }
  const fullR2 = sstFull > 1e-12 ? Math.min(1, 1 - sseFull / sstFull) : 0;

  let winMean = 0;
  for (let i = 0; i < winObs.length; i++) winMean += winObs[i];
  winMean /= Math.max(1, winObs.length);
  let sseWin = 0;
  let sstWin = 0;
  for (let i = 0; i < winObs.length; i++) {
    sseWin += (winObs[i] - winFit[i]) ** 2;
    sstWin += (winObs[i] - winMean) ** 2;
  }
  const coarseR2 = sstWin > 1e-12 ? Math.min(1, 1 - sseWin / sstWin) : 0;
  const rmsError = Math.sqrt(sseWin / Math.max(1, winObs.length));
  const wS = wSPieces[0] + wSPieces[1] + wSPieces[2] + wSPieces[3];

  return {
    mu1,
    sd1,
    mu2,
    sd2,
    w1,
    wS,
    wSPieces,
    w2,
    emLoX,
    emHiX,
    fitScaleN,
    useEmWindow,
    coarseR2,
    fullR2,
    rmsError,
    logLik: prevLL,
    llDrops,
  };
}

/**
 * Cell-Cycle DNA Content Modeling (Broadened-Polynomial / Dean-Jett-Fox Gaussian G0/G1 & G2/M
 * with 4-compartment broadened piecewise S-phase and linearly interpolated CV).
 * Uses paired 2x G1/G2 peak-pair scoring and strictly monotonic Generalized EM.
 */
export function analyzeCellCycle(
  dataset: FcsDataset,
  options: {
    dnaChannel?: string;
    mask?: Uint8Array | null;
  } = {},
): DetailedCellCycleResult {
  if (dataset.channels.length === 0) {
    throw new Error('Dataset has no channels for cell cycle analysis');
  }

  let dnaName = options.dnaChannel;
  if (!dnaName) {
    const nonScatter = dataset.channels.filter((c) => !c.isScatterOrTime);
    const dedicated =
      pickBestChannel(
        nonScatter,
        (c) =>
          !VIABILITY_HINT_RE.test(`${c.name} ${c.stain}`) &&
          (DNA_DEDICATED_NAME_RE.test(c.name.trim()) || DNA_DEDICATED_STAIN_RE.test(c.stain)),
      ) ??
      pickBestChannel(
        nonScatter,
        (c) =>
          !VIABILITY_HINT_RE.test(`${c.name} ${c.stain}`) &&
          DNA_7AAD_RE.test(`${c.name} ${c.stain}`),
      ) ??
      pickBestChannel(
        nonScatter,
        (c) =>
          DNA_DEDICATED_NAME_RE.test(c.name.trim()) ||
          DNA_DEDICATED_STAIN_RE.test(c.stain) ||
          DNA_7AAD_RE.test(`${c.name} ${c.stain}`),
      );
    dnaName = dedicated?.name;
  }

  if (!dnaName) {
    throw new Error(
      'No DNA content channel (PI, DAPI, SYTOX, 7-AAD, Hoechst, DRAQ5) detected in dataset; specify options.dnaChannel explicitly.',
    );
  }

  const chIdx = resolveChannelIndex(dataset, dnaName);
  if (chIdx < 0) throw new Error(`DNA channel "${dnaName}" not found`);
  const ch = dataset.channels[chIdx];
  const col = dataset.columns[chIdx];
  const mask = options.mask ?? null;
  const warnings: string[] = [];

  if (ch.isScatterOrTime) {
    warnings.push(
      `Selected channel "${ch.name}" is marked as scatter/time rather than a DNA stain; verify DNA channel selection.`,
    );
  }
  const isViabilityLabeled = VIABILITY_HINT_RE.test(`${ch.name} ${ch.stain}`);
  if (isViabilityLabeled) {
    warnings.push(
      `Selected channel "${ch.name}" (${ch.stain || 'viability'}) appears to be a viability dye rather than a stoichiometric DNA content stain.`,
    );
  }

  let maskedTotal = 0;
  const vals: number[] = [];
  const valEventIndices: number[] = [];
  const distinctSample = new Set<number>();
  for (let i = 0; i < dataset.eventCount; i++) {
    if (mask && mask[i] === 0) continue;
    maskedTotal++;
    const v = col[i];
    if (Number.isFinite(v) && v > 0) {
      vals.push(v);
      valEventIndices.push(i);
      if (distinctSample.size < 5) distinctSample.add(v);
    }
  }
  const n = vals.length;
  const excludedEvents = maskedTotal - n;
  if (n < 20) {
    throw new Error(`Insufficient positive finite events (${n}) for cell cycle DNA modeling`);
  }
  if (maskedTotal > 0 && excludedEvents / maskedTotal > 0.05) {
    warnings.push(
      `${excludedEvents} of ${maskedTotal} events (${((excludedEvents / maskedTotal) * 100).toFixed(1)}%) were non-positive or non-finite and excluded from DNA modeling.`,
    );
  }

  const sorted = [...vals].sort((a, b) => a - b);
  const q005 = sorted[Math.floor(0.005 * (n - 1))];
  const q05 = sorted[Math.floor(0.05 * (n - 1))];
  const q50 = sorted[Math.floor(0.5 * (n - 1))];
  const q75 = sorted[Math.floor(0.75 * (n - 1))];
  const q95 = sorted[Math.floor(0.95 * (n - 1))];
  const q99 = sorted[Math.floor(0.99 * (n - 1))];
  const q995 = sorted[Math.floor(0.995 * (n - 1))];
  const xMin = q005;
  // Robustify upper histogram bound so rare polyploid/aggregate tails do not compress the 2N-4N range
  const xMax =
    q995 > q95 * 2.2 && q95 > q50 * 0.5
      ? Math.min(q995, Math.max(q95 * 1.45, q75 * 2.5))
      : q995;

  // Compute trimmed mean & SD inside [q005, q995] for constant/near-constant detection
  let trimSum = 0;
  let trimN = 0;
  for (let i = 0; i < n; i++) {
    const v = sorted[i];
    if (v >= q005 && v <= q995) {
      trimSum += v;
      trimN++;
    }
  }
  const trimMean = trimN > 0 ? trimSum / trimN : q50;
  let trimVar = 0;
  for (let i = 0; i < n; i++) {
    const v = sorted[i];
    if (v >= q005 && v <= q995) {
      const d = v - trimMean;
      trimVar += d * d;
    }
  }
  const trimSd = trimN > 1 ? Math.sqrt(trimVar / (trimN - 1)) : 0;
  const trimRelSd = trimSd / Math.max(1e-9, Math.abs(trimMean));

  // Constant or near-zero-variance signal: NEVER fabricate R^2=1 or G2/G1=2
  if (
    distinctSample.size < 5 ||
    xMax - xMin <= 1e-4 * Math.max(1, Math.abs(q50)) ||
    trimRelSd < 1e-4
  ) {
    warnings.push(
      'DNA signal has constant or near-zero variance (CV < 0.01% or < 5 distinct values); cell-cycle phases and G2/G1 ratio cannot be resolved.',
    );
    const fitCurve = [
      {
        x: formatCurveX(q50, 0),
        observed: n,
        fitted: 0,
        g0g1: 0,
        s: 0,
        g2m: 0,
      },
    ];
    return {
      dnaChannel: ch.name,
      totalEvents: n,
      pctG0G1: 100,
      pctS: 0,
      pctG2M: 0,
      g0g1Mean: Number(q50.toFixed(2)),
      g0g1Sd: Number(trimSd.toFixed(4)),
      g2mMean: Number.NaN,
      g2mSd: Number.NaN,
      g2g1Ratio: Number.NaN,
      cvG1: Number((trimRelSd * 100).toFixed(4)),
      cvG2M: Number.NaN,
      fitCurve,
      rSquared: 0,
      rmsError: 0,
      excludedEvents,
      explainedEventFraction: maskedTotal > 0 ? Number((n / maskedTotal).toFixed(4)) : 1,
      fitQuality: 'invalid',
      warnings,
    };
  }

  // Detect log- or arcsinh-scaled DNA channels (stoichiometric 4N = 2x 2N requires linear scale)
  const hasLogMeta =
    ch.display === 'LOG' ||
    (Array.isArray(ch.amplification) && ch.amplification[0] > 0) ||
    /\blog\b/i.test(ch.name);
  const spreadRatio = q95 / Math.max(1e-9, q05);
  const isLogScaledDna = hasLogMeta && spreadRatio < 1.55;

  const bins = 180;
  const binWidth = Math.max(1e-6, (xMax - xMin) / bins);
  const hist = new Float64Array(bins);
  const binCenters = new Float64Array(bins);
  for (let b = 0; b < bins; b++) binCenters[b] = xMin + (b + 0.5) * binWidth;
  let histTotal = 0;
  for (let i = 0; i < n; i++) {
    const v = sorted[i];
    if (v < xMin || v > xMax) continue;
    const b = Math.max(0, Math.min(bins - 1, Math.floor((v - xMin) / binWidth)));
    hist[b]++;
    histTotal++;
  }
  const effectiveHistN = Math.max(1, histTotal);

  if (isLogScaledDna) {
    warnings.push(
      `DNA channel "${ch.name}" appears log- or arcsinh-scaled (display=${ch.display ?? 'LOG'}, p95/p05=${spreadRatio.toFixed(2)}); stoichiometric DNA cell-cycle modeling requires linear fluorescence intensity so 4N ≈ 2× 2N. Linearize the DNA channel before fitting.`,
    );
    const fitCurve = Array.from({ length: bins }, (_, b) => ({
      x: formatCurveX(binCenters[b], xMax - xMin),
      observed: hist[b],
      fitted: 0,
      g0g1: 0,
      s: 0,
      g2m: 0,
    }));
    return {
      dnaChannel: ch.name,
      totalEvents: n,
      pctG0G1: 0,
      pctS: 0,
      pctG2M: 0,
      g0g1Mean: Number(q50.toFixed(2)),
      g0g1Sd: Number(trimSd.toFixed(2)),
      g2mMean: Number.NaN,
      g2mSd: Number.NaN,
      g2g1Ratio: Number.NaN,
      cvG1: Number((trimRelSd * 100).toFixed(2)),
      cvG2M: Number.NaN,
      fitCurve,
      rSquared: 0,
      rmsError: 0,
      excludedEvents,
      explainedEventFraction: 0,
      fitQuality: 'invalid',
      warnings,
    };
  }

  // Smooth histogram for peak & shoulder detection
  const smooth = new Float64Array(bins);
  for (let i = 0; i < bins; i++) {
    let acc = 0;
    let wSum = 0;
    for (let k = -5; k <= 5; k++) {
      const idx = Math.max(0, Math.min(bins - 1, i + k));
      const w = Math.exp(-0.5 * (k / 1.8) ** 2);
      acc += hist[idx] * w;
      wSum += w;
    }
    smooth[i] = acc / wSum;
  }

  // Compute reference peak height ignoring extreme near-zero electronic/debris bins (< 3% of xMax)
  let nonDebrisStart = 2;
  const minPeakX = Math.max(xMin + 2 * binWidth, xMax * 0.03);
  while (nonDebrisStart < bins - 3 && binCenters[nonDebrisStart] < minPeakX) nonDebrisStart++;
  let nonDebrisMaxSmooth = 0;
  for (let i = nonDebrisStart; i < bins - 2; i++) {
    if (smooth[i] > nonDebrisMaxSmooth) nonDebrisMaxSmooth = smooth[i];
  }
  if (nonDebrisMaxSmooth <= 0) {
    nonDebrisStart = 2;
    for (let i = 2; i < bins - 2; i++) {
      if (smooth[i] > nonDebrisMaxSmooth) nonDebrisMaxSmooth = smooth[i];
    }
  }

  // Find all genuine local peaks across the FULL histogram (never cut off G2/M at 0.72*bins)
  const detectedPeaks = findSmoothPeaks(
    smooth,
    nonDebrisStart,
    bins - 3,
    nonDebrisMaxSmooth * 0.025,
    nonDebrisMaxSmooth * 0.012,
    6,
  );
  if (detectedPeaks.length === 0) {
    let bestB = nonDebrisStart;
    let bestV = -1;
    for (let i = nonDebrisStart; i < bins - 2; i++) {
      if (smooth[i] > bestV) {
        bestV = smooth[i];
        bestB = i;
      }
    }
    detectedPeaks.push({ bin: bestB, height: Math.max(0, bestV), prominence: Math.max(0, bestV) });
  }

  // Tallest non-debris peak
  let domPeak = detectedPeaks[0];
  for (const p of detectedPeaks) {
    if (p.height > domPeak.height) domPeak = p;
  }

  // Build candidate (mu1, mu2) hypotheses:
  // 1) All paired ~2x local peaks (mu2 / mu1 in [1.60, 2.30]) so G2-dominant samples are paired properly.
  // 2) Left-shoulder half-peak hypothesis (p_low, domPeak) when domPeak has a 1C shoulder at ~0.5x..0.6x
  //    (e.g. asynchronous yeast PI_wt_Rho+_25 where 1C merges smoothly into S-phase before a tall 2C peak).
  // 3) Single-peak G1 hypothesis (domPeak, 2 * domPeak) for pure G1-arrest samples.
  const candidatePairs: Array<{ mu1: number; mu2: number; source: string; pairScore: number }> = [];
  const addCandidate = (m1: number, m2: number, source: string, pairScore: number) => {
    if (!Number.isFinite(m1) || !Number.isFinite(m2) || m1 <= 0 || m2 <= 0) return;
    const ratio = m2 / m1;
    if (ratio < 1.58 || ratio > 2.32) return;
    // Deduplicate nearby pairs within 6%
    for (const c of candidatePairs) {
      if (Math.abs(c.mu1 - m1) / m1 < 0.06 && Math.abs(c.mu2 - m2) / m2 < 0.06) {
        if (pairScore > c.pairScore) {
          c.mu1 = m1;
          c.mu2 = m2;
          c.pairScore = pairScore;
        }
        return;
      }
    }
    candidatePairs.push({ mu1: m1, mu2: m2, source, pairScore });
  };

  // Helper: valley ratio between two bin indices
  const valleyRatio = (bLo: number, bHi: number): number => {
    const hMin = Math.min(smooth[bLo], smooth[bHi]);
    if (hMin <= 0 || bHi <= bLo + 1) return 1;
    let vMin = hMin;
    for (let j = bLo + 1; j < bHi; j++) {
      if (smooth[j] < vMin) vMin = smooth[j];
    }
    return vMin / hMin;
  };

  // 1) Evaluate every (b1, b2) peak pair with ratio in [1.60, 2.30]
  for (let i = 0; i < detectedPeaks.length; i++) {
    const p1 = detectedPeaks[i];
    const m1 = binCenters[p1.bin];
    for (let j = i + 1; j < detectedPeaks.length; j++) {
      const p2 = detectedPeaks[j];
      const m2 = binCenters[p2.bin];
      const ratio = m2 / m1;
      if (ratio < 1.60 || ratio > 2.30) continue;

      let pairMass = 0;
      let aboveMass = 0;
      for (let b = 0; b < bins; b++) {
        const cx = binCenters[b];
        if (cx >= m1 * 0.72 && cx <= m2 * 1.28) pairMass += hist[b];
        else if (cx > m2 * 1.32) aboveMass += hist[b];
      }
      const pairFrac = pairMass / effectiveHistN;
      const aboveFrac = aboveMass / effectiveHistN;
      const ratioProx = Math.exp(-0.5 * ((ratio - 1.98) / 0.28) ** 2);
      const symHeight = Math.min(1, (p1.height + p2.height) / (1.2 * Math.max(1e-9, nonDebrisMaxSmooth)));

      // Guard against apoptotic sub-G1 harmonic lock (1:2:4 triple where p1..p2 has an empty valley
      // and p2..p3 has a genuine S-phase bridge)
      let harmonicPenalty = 1.0;
      const hasUpperHarmonic = detectedPeaks.some((p3) => {
        const r23 = binCenters[p3.bin] / m2;
        return r23 >= 1.60 && r23 <= 2.30;
      });
      if (hasUpperHarmonic) {
        const v12 = valleyRatio(p1.bin, p2.bin);
        if (v12 < 0.04 && aboveFrac > 0.12) {
          harmonicPenalty = 0.25;
        }
      }
      const score = pairFrac * (0.45 + 0.35 * symHeight + 0.20 * ratioProx) * harmonicPenalty;
      addCandidate(m1, m2, 'peak_pair', score);
    }
  }

  // 2) Dominant-peak left-shoulder hypothesis: handles cases like PI_wt_Rho+_25 where 1C is a
  //    smooth shoulder merged into S-phase on the left of a dominant 2C peak.
  const domX = binCenters[domPeak.bin];
  let leftShoulderMass = 0;
  let rightDoubleMass = 0;
  for (let b = 0; b < bins; b++) {
    const cx = binCenters[b];
    if (cx >= domX * 0.43 && cx <= domX * 0.72) leftShoulderMass += hist[b];
    if (cx >= domX * 1.65 && cx <= domX * 2.30) rightDoubleMass += hist[b];
  }
  const leftShoulderFrac = leftShoulderMass / effectiveHistN;
  const rightDoubleFrac = rightDoubleMass / effectiveHistN;
  if (leftShoulderFrac >= 0.03 && domX * 0.50 >= xMin) {
    // Locate the rising edge / shoulder knee in [0.46 * domX, 0.62 * domX]
    const shLo = Math.max(2, Math.floor((domX * 0.45 - xMin) / binWidth));
    const shHi = Math.min(domPeak.bin - 4, Math.ceil((domX * 0.63 - xMin) / binWidth));
    let kneeBin = Math.max(2, Math.round((domX * 0.54 - xMin) / binWidth));
    if (shHi > shLo + 2) {
      // Find peak of the shoulder or steepest upward transition + offset into shoulder plateau
      let bestSlope = -Infinity;
      let slopeBin = kneeBin;
      for (let b = shLo; b <= shHi; b++) {
        const slope = smooth[b + 1] - smooth[b - 1];
        if (slope > bestSlope) {
          bestSlope = slope;
          slopeBin = b;
        }
      }
      // Shift slightly right of steepest rise to approximate shoulder center
      kneeBin = Math.min(shHi, slopeBin + 2);
      const kneeX = binCenters[kneeBin];
      if (domX / kneeX >= 1.60 && domX / kneeX <= 2.25) {
        addCandidate(kneeX, domX, 'left_shoulder', leftShoulderFrac + (rightDoubleFrac < 0.02 ? 0.4 : 0));
      }
    }
    // Also add canonical 0.55 * domX shoulder seed
    addCandidate(domX * 0.55, domX, 'left_shoulder_mid', leftShoulderFrac);
  }

  // 3) Single dominant peak as G1 (fallback for G1-arrest samples with minimal G2/M)
  if (domX * 2.0 <= xMax * 1.35) {
    addCandidate(domX, Math.min(xMax, domX * 2.0), 'single_g1', 0.15);
  }
  if (candidatePairs.length === 0) {
    const fallbackM1 = Math.max(xMin + binWidth, Math.min(domX, xMax * 0.55));
    candidatePairs.push({
      mu1: fallbackM1,
      mu2: Math.min(xMax, fallbackM1 * 2.0),
      source: 'fallback',
      pairScore: 0,
    });
  }

  // Sort candidates and evaluate top 5 via exact monotonic EM
  candidatePairs.sort((a, b) => b.pairScore - a.pairScore);
  const topCandidates = candidatePairs.slice(0, 5);

  let bestFit: CellCycleEmFit | null = null;
  let bestObj = -Infinity;

  for (const cand of topCandidates) {
    const fit = fitCellCycleCandidate(
      hist,
      smooth,
      binCenters,
      binWidth,
      xMin,
      xMax,
      effectiveHistN,
      cand.mu1,
      cand.mu2,
    );

    // Unified model-selection score comparing all candidate hypotheses fairly on the same data:
    // - rewards high goodness-of-fit on both diploid window and full histogram
    // - rewards covering a large share of non-debris events in [mu1 - 3.5*sd1, mu2 + 3.5*sd2]
    // - penalizes unexplained >4N mass (defeats sub-G1 harmonic lock when true diploid pair exists)
    // - penalizes degenerate single-peak bloated-CV fits (e.g. G2-as-G1 inversion with CV>14% and <1% G2)
    let inEnv = 0;
    let aboveEnv = 0;
    const loEnv = fit.mu1 - 3.5 * fit.sd1;
    const hiEnv = fit.mu2 + 3.5 * fit.sd2;
    for (let b = 0; b < bins; b++) {
      const cx = binCenters[b];
      if (cx >= loEnv && cx <= hiEnv) inEnv += hist[b];
      else if (cx > hiEnv) aboveEnv += hist[b];
    }
    const envFrac = inEnv / effectiveHistN;
    const aboveFrac = aboveEnv / effectiveHistN;

    const cv1Pct = (fit.sd1 / Math.max(1e-6, fit.mu1)) * 100;
    const cv2Pct = (fit.sd2 / Math.max(1e-6, fit.mu2)) * 100;
    const ratio = fit.mu2 / Math.max(1e-6, fit.mu1);

    // Check if candidate is a detached sub-G1 harmonic (empty valley between mu1 and mu2 + major mass above)
    const b1f = Math.max(1, Math.min(bins - 2, Math.round((fit.mu1 - xMin) / binWidth)));
    const b2f = Math.max(1, Math.min(bins - 2, Math.round((fit.mu2 - xMin) / binWidth)));
    const v12 = valleyRatio(b1f, b2f);
    const hasHarmonicAbove = detectedPeaks.some((p3) => {
      const r23 = binCenters[p3.bin] / fit.mu2;
      return r23 >= 1.60 && r23 <= 2.30;
    });
    const detachedSubG1Pen =
      hasHarmonicAbove && v12 < 0.04 && aboveFrac > 0.12 ? 0.55 : 0;

    // Penalize bloated-CV degenerate inversion (G2 swallowed as G1 with phantom <1% G2)
    const degenerateInversionPen =
      (fit.w2 < 0.015 && cv1Pct > 13 ? 0.35 : 0) +
      (cv1Pct > 15 ? 0.015 * (cv1Pct - 15) : 0) +
      (cv2Pct > 16 ? 0.01 * (cv2Pct - 16) : 0);

    // Mild preference for physiological ratio near [1.68, 2.20] and both phases populated
    const bothPopulatedBonus = fit.w1 >= 0.02 && fit.w2 >= 0.02 ? 0.06 : 0;
    const ratioBonus = ratio >= 1.65 && ratio <= 2.25 ? 0.03 : -0.05;

    const obj =
      0.50 * Math.max(-1, fit.coarseR2) +
      0.30 * Math.max(-1, fit.fullR2) +
      0.30 * envFrac -
      0.35 * aboveFrac +
      bothPopulatedBonus +
      ratioBonus -
      degenerateInversionPen -
      detachedSubG1Pen;

    if (obj > bestObj) {
      bestObj = obj;
      bestFit = fit;
    }
  }

  const fit = bestFit!;
  const { mu1, sd1, mu2, sd2, w1, wS, wSPieces, w2, fitScaleN } = fit;
  const S_PIECES = 4;

  const fitCurve = Array.from({ length: bins }, (_, b) => {
    const x = binCenters[b];
    const scale = fitScaleN * binWidth;
    const g0g1 = w1 * gaussianPdf(x, mu1, sd1) * scale;
    let sPdfVal = 0;
    const span = Math.max(1e-6, mu2 - mu1);
    for (let p = 0; p < S_PIECES; p++) {
      const a = mu1 + (p / S_PIECES) * span;
      const hi = mu1 + ((p + 1) / S_PIECES) * span;
      const sK = sd1 + ((p + 0.5) / S_PIECES) * (sd2 - sd1);
      sPdfVal += wSPieces[p] * broadenedSegmentPdf(x, a, hi, sK);
    }
    const s = sPdfVal * scale;
    const g2m = w2 * gaussianPdf(x, mu2, sd2) * scale;
    const fitted = g0g1 + s + g2m;
    return {
      x: formatCurveX(x, xMax - xMin),
      observed: hist[b],
      fitted: Number(fitted.toFixed(3)),
      g0g1: Number(g0g1.toFixed(3)),
      s: Number(s.toFixed(3)),
      g2m: Number(g2m.toFixed(3)),
    };
  });

  const rSquared = fit.coarseR2;
  const rmsError = fit.rmsError;

  const loDomain = mu1 - 3.5 * sd1;
  const hiDomain = mu2 + 3.5 * sd2;
  let inDomain = 0;
  let subG1Count = 0;
  let polyploidCount = 0;
  const subG1Cutoff = Math.min(mu1 * 0.75, mu1 - 2.5 * sd1);
  const strictSubG1Cutoff = mu1 * 0.65;
  let strictSubG1Count = 0;
  const polyCutoff = Math.max(mu2 + 3.0 * sd2, mu1 * 2.4);
  for (let i = 0; i < n; i++) {
    const v = sorted[i];
    if (v >= loDomain && v <= hiDomain) inDomain++;
    if (v < subG1Cutoff) subG1Count++;
    if (v < strictSubG1Cutoff) strictSubG1Count++;
    if (v > polyCutoff) polyploidCount++;
  }
  const explainedEventFraction = maskedTotal > 0 ? inDomain / maskedTotal : 0;
  const subG1Frac = Math.max(subG1Count, strictSubG1Count) / n;
  const polyploidFrac = polyploidCount / n;

  const g2g1Ratio = mu2 / Math.max(1e-6, mu1);
  const cvG1 = (sd1 / Math.max(1e-6, mu1)) * 100;
  const cvG2M = (sd2 / Math.max(1e-6, mu2)) * 100;

  // Pathology diagnostics (R10-P0-3, R10-P1-5, R10-P1-7)
  let severePathology = false;

  // 1) Viability-like live/dead extreme bimodality (e.g. 92% live ~200, 8% dead ~40,000)
  if (isViabilityLabeled || (q99 > q50 * 25 && q50 < q99 * 0.04)) {
    if (!isViabilityLabeled) {
      warnings.push(
        `Extreme dynamic range (p99/p50=${(q99 / Math.max(1e-9, q50)).toFixed(1)}) resembles a live/dead viability stain rather than a linear 2N/4N DNA distribution.`,
      );
    }
    severePathology = true;
  }

  // 2) Sub-G1 apoptotic debris (> 10% below 0.65-0.75 * mu1)
  if (subG1Frac > 0.10) {
    warnings.push(
      `Significant sub-G1 / apoptotic debris detected (${(subG1Frac * 100).toFixed(1)}% of events below G0/G1); phase percentages reflect the intact 2N–4N population.`,
    );
  }

  // 3) Polyploid / tetraploid (> 4N / 8N) detection
  const majorPeaks = findSmoothPeaks(
    smooth,
    nonDebrisStart,
    bins - 3,
    nonDebrisMaxSmooth * 0.08,
    nonDebrisMaxSmooth * 0.05,
    Math.max(6, Math.round((mu1 * 0.14) / binWidth)),
  );
  const majorPeaksAboveSubG1 = majorPeaks.filter((p) => binCenters[p.bin] >= mu1 * 0.70);
  const hasPolyploidPeak = majorPeaksAboveSubG1.some((p) => binCenters[p.bin] > polyCutoff);
  if (polyploidFrac > 0.08 || hasPolyploidPeak) {
    warnings.push(
      `Polyploid / >4N DNA population detected (${(polyploidFrac * 100).toFixed(1)}% of events above 4N envelope; possible tetraploidy, endoreduplication, or aggregates).`,
    );
  }

  // 4) Aneuploidy / extra major peaks (>= 3 major peaks above sub-G1, or sharp interior peak between G1 and G2)
  const interiorAneuploidPeak = majorPeaksAboveSubG1.some((p) => {
    const cx = binCenters[p.bin];
    return (
      cx > mu1 * 1.15 &&
      cx < mu2 * 0.88 &&
      p.height >= nonDebrisMaxSmooth * 0.25 &&
      p.prominence >= nonDebrisMaxSmooth * 0.14
    );
  });
  if (majorPeaksAboveSubG1.length >= 3 || interiorAneuploidPeak) {
    warnings.push(
      `Multi-peak / potentially aneuploid DNA distribution detected (${majorPeaksAboveSubG1.length} major peaks above sub-G1); a single diploid 2N/4N model cannot resolve overlapping ploidy populations.`,
    );
  }

  // 5) Un-gated doublet check via paired Height (-H) channel when available
  const areaBaseMatch = ch.name.trim().match(/^(.+?)[-_\s]?A$/i);
  if (areaBaseMatch) {
    const baseName = areaBaseMatch[1];
    const hChIdx = dataset.channels.findIndex(
      (c, idx) =>
        idx !== chIdx &&
        new RegExp(`^${baseName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[-_\\s]?H$`, 'i').test(
          c.name.trim(),
        ),
    );
    if (hChIdx >= 0) {
      const hCol = dataset.columns[hChIdx];
      const haRatios: number[] = [];
      const minAForRatio = Math.max(1e-3, mu1 * 0.65);
      for (let idx = 0; idx < valEventIndices.length; idx++) {
        const ei = valEventIndices[idx];
        const aVal = col[ei];
        const hVal = hCol[ei];
        if (aVal >= minAForRatio && Number.isFinite(hVal) && hVal > 0) {
          haRatios.push(hVal / aVal);
        }
      }
      if (haRatios.length >= 50) {
        const sortedR = [...haRatios].sort((a, b) => a - b);
        // Upper-half/median ratio represents true singlets (doublets depress H/A downward)
        const medR = medianSorted(sortedR);
        const absDev = sortedR.map((r) => Math.abs(r - medR)).sort((a, b) => a - b);
        const madR = 1.4826 * medianSorted(absDev);
        // Doublets have A = A1+A2 while H ~ max(H1,H2), depressing H/A sharply below singlet diagonal
        const doubletThresh = Math.min(medR * 0.82, medR - 3.5 * Math.max(madR, medR * 0.02));
        let doubletLike = 0;
        for (let i = 0; i < sortedR.length; i++) {
          if (sortedR[i] < doubletThresh) doubletLike++;
        }
        const doubletFrac = doubletLike / sortedR.length;
        const warnThresh = mask === null ? 0.05 : 0.08;
        if (doubletFrac >= warnThresh) {
          warnings.push(
            `Potential un-gated doublets detected (${(doubletFrac * 100).toFixed(1)}% of events show depressed ${dataset.channels[hChIdx].name}/${ch.name} ratio); apply a singlet gate before cell-cycle modeling.`,
          );
        }
      }
    }
  }

  if (rSquared < 0.7) {
    warnings.push(
      `Low DNA model goodness-of-fit (R²=${rSquared.toFixed(3)}); distribution may not represent a standard diploid cell-cycle profile.`,
    );
  }
  if (explainedEventFraction < 0.75) {
    warnings.push(
      `Only ${(explainedEventFraction * 100).toFixed(1)}% of events fall inside the fitted 2N–4N DNA envelope (possible debris, sub-G1 apoptosis, or polyploidy).`,
    );
  }
  if (g2g1Ratio < 1.65 || g2g1Ratio > 2.25) {
    warnings.push(
      `Fitted G2/G1 peak ratio (${g2g1Ratio.toFixed(2)}) deviates from expected diploid ~2.0 ratio.`,
    );
  }
  if (cvG1 > 12) {
    warnings.push(
      `Elevated G0/G1 CV (${cvG1.toFixed(1)}%) indicates broad staining or doublet contamination.`,
    );
  }

  const fitQuality: AssayFitDiagnostics['fitQuality'] =
    severePathology || rSquared < 0.4 || explainedEventFraction < 0.5
      ? 'invalid'
      : rSquared < 0.75 || warnings.length > 0
        ? 'poor'
        : 'good';

  return {
    dnaChannel: ch.name,
    totalEvents: n,
    pctG0G1: Number((w1 * 100).toFixed(2)),
    pctS: Number((wS * 100).toFixed(2)),
    pctG2M: Number((w2 * 100).toFixed(2)),
    g0g1Mean: Number(mu1.toFixed(2)),
    g0g1Sd: Number(sd1.toFixed(2)),
    g2mMean: Number(mu2.toFixed(2)),
    g2mSd: Number(sd2.toFixed(2)),
    g2g1Ratio: Number(g2g1Ratio.toFixed(4)),
    cvG1: Number(cvG1.toFixed(2)),
    cvG2M: Number(cvG2M.toFixed(2)),
    fitCurve,
    rSquared: Number(rSquared.toFixed(4)),
    rmsError: Number(rmsError.toFixed(3)),
    excludedEvents,
    explainedEventFraction: Number(explainedEventFraction.toFixed(4)),
    fitQuality,
    warnings,
  };
}

/**
 * CFSE / CellTrace Dye-Dilution Proliferation Analysis:
 * Fits geometric halving peaks (G0..Gn) in log2 intensity space with flexible per-generation
 * halving ratio, optional additive autofluorescence baseline, and generation-dependent spread
 * sigma(g) = s0 + s1*g, and computes exact Roederer (2011) Division, Proliferation, Expansion,
 * and Replication Indices plus % Divided.
 */
export function analyzeProliferation(
  dataset: FcsDataset,
  options: {
    dyeChannel?: string;
    mask?: Uint8Array | null;
    maxGenerations?: number;
    undividedPeak?: number;
  } = {},
): DetailedProliferationResult {
  if (dataset.channels.length === 0) {
    throw new Error('Dataset has no channels for proliferation analysis');
  }
  if (
    options.undividedPeak !== undefined &&
    (!Number.isFinite(options.undividedPeak) || options.undividedPeak <= 0)
  ) {
    throw new Error(
      `Invalid undividedPeak (${options.undividedPeak}): must be finite and > 0`,
    );
  }
  if (
    options.maxGenerations !== undefined &&
    (!Number.isInteger(options.maxGenerations) ||
      options.maxGenerations < 1 ||
      options.maxGenerations > 32)
  ) {
    throw new Error(
      `Invalid maxGenerations (${options.maxGenerations}): must be an integer between 1 and 32`,
    );
  }

  let dyeName = options.dyeChannel;
  if (!dyeName) {
    const nonScatter = dataset.channels.filter((c) => !c.isScatterOrTime);
    dyeName = pickBestChannel(
      nonScatter,
      (c) => PROLIF_NAME_RE.test(c.name.trim()) || PROLIF_DYE_RE.test(`${c.name} ${c.stain}`),
    )?.name;
  }

  if (!dyeName) {
    throw new Error(
      'No proliferation dye channel (CFSE, CellTrace Violet/FarRed, CTV, PKH) detected in dataset; specify options.dyeChannel explicitly.',
    );
  }

  const chIdx = resolveChannelIndex(dataset, dyeName);
  if (chIdx < 0) throw new Error(`Proliferation dye channel "${dyeName}" not found`);
  const ch = dataset.channels[chIdx];
  const col = dataset.columns[chIdx];
  const mask = options.mask ?? null;
  const warnings: string[] = [];

  if (ch.isScatterOrTime) {
    warnings.push(
      `Selected channel "${ch.name}" is marked as scatter/time rather than a proliferation dye; verify dyeChannel selection.`,
    );
  }

  // First pass: inspect raw finite values to detect pre-logged (FCS 2.0 10-bit LOG or log10) inputs
  let maskedTotal = 0;
  const rawFinite: number[] = [];
  for (let i = 0; i < dataset.eventCount; i++) {
    if (mask && mask[i] === 0) continue;
    maskedTotal++;
    const v = col[i];
    if (Number.isFinite(v)) rawFinite.push(v);
  }
  if (rawFinite.length < 20) {
    throw new Error(`Insufficient finite events (${rawFinite.length}) for proliferation analysis`);
  }

  const rawSorted = [...rawFinite].sort((a, b) => a - b);
  const rQ01 = rawSorted[Math.floor(0.01 * (rawSorted.length - 1))];
  const rQ99 = rawSorted[Math.floor(0.99 * (rawSorted.length - 1))];

  // Check for FCS 2.0 $PnM log-decade storage (e.g. PKH26 10-bit 4-decade LOG channel)
  const pnMKey = `$P${chIdx + 1}M`;
  const pnMVal = Number.parseFloat(dataset.keywords[pnMKey] ?? '');
  const isFcs2Log10Bit =
    ((Number.isFinite(pnMVal) && pnMVal > 0) ||
      (Array.isArray(ch.amplification) && ch.amplification[0] > 0)) &&
    Number.isFinite(ch.range) &&
    ch.range > 0 &&
    ch.range <= 4096 &&
    rQ99 <= ch.range * 1.05 &&
    rQ01 >= 0;

  // Check for pre-computed log10 intensities (e.g. QuahAndParish raw log10 in [0..6] with range >= 1000)
  const isPreLog10 =
    !isFcs2Log10Bit &&
    !options.undividedPeak &&
    rQ99 <= 8.5 &&
    rQ01 >= -1.0 &&
    rQ99 - rQ01 >= 0.6 &&
    (!Number.isFinite(ch.range) || ch.range >= 1000);

  const log2Vals: number[] = [];
  let nonPosCount = 0;
  if (isFcs2Log10Bit) {
    const decades = Number.isFinite(pnMVal) && pnMVal > 0 ? pnMVal : ch.amplification[0] || 4;
    warnings.push(
      `Channel "${ch.name}" appears stored on a ${decades}-decade logarithmic scale (range=${ch.range}); linearized via 10^(${decades} * x / ${ch.range}) before log2 dye-dilution modeling.`,
    );
    const scaleFactor = (decades / ch.range) * Math.LOG2E * Math.LN10;
    for (let i = 0; i < rawFinite.length; i++) {
      const v = rawFinite[i];
      if (v >= 0) log2Vals.push(v * scaleFactor);
      else nonPosCount++;
    }
  } else if (isPreLog10) {
    warnings.push(
      `Channel "${ch.name}" values lie in [${rQ01.toFixed(2)}, ${rQ99.toFixed(2)}] despite range=${ch.range}, indicating pre-computed log10 intensities; linearized via 10^x before log2 halving modeling.`,
    );
    const log2Of10 = Math.log2(10);
    for (let i = 0; i < rawFinite.length; i++) {
      log2Vals.push(rawFinite[i] * log2Of10);
    }
  } else {
    for (let i = 0; i < rawFinite.length; i++) {
      const v = rawFinite[i];
      if (v > 0) {
        log2Vals.push(Math.log2(v));
      } else {
        nonPosCount++;
      }
    }
  }

  const n = log2Vals.length;
  const excludedEvents = maskedTotal - n;
  if (n < 20) {
    throw new Error(`Insufficient positive events (${n}) for proliferation analysis`);
  }
  if (maskedTotal > 0 && excludedEvents / maskedTotal > 0.02) {
    warnings.push(
      `${excludedEvents} of ${maskedTotal} events (${((excludedEvents / maskedTotal) * 100).toFixed(1)}%) were non-positive or non-finite${nonPosCount > 0 ? ' (possibly compensated late-generation baseline noise)' : ''} and excluded from log2 dye-dilution modeling.`,
    );
  }

  log2Vals.sort((a, b) => a - b);
  let meanL = 0;
  for (let i = 0; i < n; i++) meanL += log2Vals[i];
  meanL /= n;
  let varL = 0;
  for (let i = 0; i < n; i++) varL += (log2Vals[i] - meanL) ** 2;
  const sdL = Math.sqrt(varL / Math.max(1, n - 1));

  const minL = log2Vals[Math.floor(0.002 * (n - 1))];
  const maxL = log2Vals[Math.floor(0.998 * (n - 1))];
  const q05L = log2Vals[Math.floor(0.05 * (n - 1))];
  const q95L = log2Vals[Math.floor(0.95 * (n - 1))];

  // Zero-spread / constant signal guard (R10-P2-3: avoid +0.5*bw peak offset & fake R^2)
  if (maxL - minL <= 1e-4 || sdL <= 1e-4) {
    const K = options.maxGenerations ?? 6;
    const peak0 = Math.pow(2, meanL);
    warnings.push(
      'Proliferation dye channel has constant or near-zero variance; dye-dilution generations cannot be resolved.',
    );
    const generations: ProliferationGeneration[] = Array.from({ length: K }, (_, g) => ({
      generation: g,
      peakIntensity: Number((peak0 / Math.pow(2, g)).toFixed(1)),
      count: g === 0 ? n : 0,
      fraction: g === 0 ? 1 : 0,
    }));
    return {
      dyeChannel: ch.name,
      totalEvents: n,
      generations,
      divisionIndex: 0,
      proliferationIndex: 0,
      expansionIndex: 1,
      replicationIndex: 0,
      percentDivided: 0,
      percentDividedEvents: 0,
      halvingRatio: 2,
      rSquared: 0,
      rmsError: 0,
      excludedEvents,
      explainedEventFraction: maskedTotal > 0 ? Number((n / maskedTotal).toFixed(4)) : 1,
      fitQuality: 'invalid',
      warnings,
    };
  }

  // Build non-clipping 1D histogram & physical-scale KDE on log2 axis (no artificial boundary spikes)
  const bins = 200;
  const padL = Math.max(0.05, (maxL - minL) * 0.02);
  const hMin = minL - padL;
  const hMax = maxL + padL;
  const bw = Math.max(1e-4, (hMax - hMin) / bins);
  const hist = new Float64Array(bins);
  let histN = 0;
  for (let i = 0; i < n; i++) {
    const v = log2Vals[i];
    if (v < hMin || v > hMax) continue;
    const b = Math.max(0, Math.min(bins - 1, Math.floor((v - hMin) / bw)));
    hist[b]++;
    histN++;
  }
  const effHistN = Math.max(1, histN);
  const binX = (b: number) => hMin + (b + 0.5) * bw;

  const kdeSigmaBins = Math.max(1.8, Math.min(24, 0.085 / bw));
  const kdeRadius = Math.min(bins - 1, Math.ceil(3 * kdeSigmaBins));
  const kde = new Float64Array(bins);
  for (let i = 0; i < bins; i++) {
    let s = 0;
    let w = 0;
    for (let k = -kdeRadius; k <= kdeRadius; k++) {
      const idx = Math.max(0, Math.min(bins - 1, i + k));
      const wt = Math.exp(-0.5 * (k / kdeSigmaBins) ** 2);
      s += hist[idx] * wt;
      w += wt;
    }
    kde[i] = s / w;
  }

  let maxKde = 0;
  for (let i = 0; i < bins; i++) {
    if (kde[i] > maxKde) maxKde = kde[i];
  }

  const peakDistBins = Math.max(3, Math.round(0.50 / bw));

  // Detect strong peaks (>= 10% of maxKde) AND sensitive faint peaks (>= 0.8% of maxKde)
  const strongPeaks = findSmoothPeaks(
    kde,
    2,
    bins - 3,
    maxKde * 0.10,
    maxKde * 0.03,
    peakDistBins,
  );
  const sensitivePeaks = findSmoothPeaks(
    kde,
    2,
    bins - 3,
    maxKde * 0.008,
    maxKde * 0.004,
    peakDistBins,
  );

  // Filter faint right-side peaks (< 10% of maxKde): accept only when genuine (enough local events
  // + local prominence + halving-lattice consistent with strong peaks so right-tail noise cannot hijack G0).
  const validPeaks: Array<{ bin: number; loc: number; height: number }> = [];
  for (const p of sensitivePeaks) {
    const loc = binX(p.bin);
    if (p.height >= maxKde * 0.10) {
      validPeaks.push({ bin: p.bin, loc, height: p.height });
      continue;
    }
    // Count events in [loc - 0.35, loc + 0.35]
    let localCount = 0;
    const wLo = Math.max(0, Math.floor((loc - 0.35 - hMin) / bw));
    const wHi = Math.min(bins - 1, Math.ceil((loc + 0.35 - hMin) / bw));
    for (let j = wLo; j <= wHi; j++) localCount += hist[j];
    const minEv = Math.max(12, Math.floor(n * 0.002));
    if (localCount < minEv) continue;

    // Check valley prominence to the left (drop >= 15% of peak height)
    let leftValley = p.height;
    const vScan = Math.max(0, p.bin - Math.round(0.65 / bw));
    for (let j = p.bin - 1; j >= vScan; j--) {
      if (kde[j] < leftValley) leftValley = kde[j];
    }
    const valleyDrop = (p.height - leftValley) / Math.max(1e-9, p.height);
    if (valleyDrop < 0.15) continue;

    // Require lattice consistency with at least one stronger peak to its left (or another accepted peak)
    const strongerLeft = strongPeaks.filter((sp) => binX(sp.bin) < loc - 0.55);
    if (strongerLeft.length > 0) {
      const nearestLeft = binX(strongerLeft[strongerLeft.length - 1].bin);
      const dist = loc - nearestLeft;
      // Within 1x [0.76, 1.18] or 2x [1.62, 2.25] halving steps above the nearest strong peak
      const isLatticeAligned =
        (dist >= 0.76 && dist <= 1.18) || (dist >= 1.62 && dist <= 2.25);
      if (isLatticeAligned) {
        validPeaks.push({ bin: p.bin, loc, height: p.height });
      }
    } else if (p.height >= maxKde * 0.015) {
      validPeaks.push({ bin: p.bin, loc, height: p.height });
    }
  }
  validPeaks.sort((a, b) => a.loc - b.loc);

  // Check for true DAC right-edge saturation on the raw data (not clipped histogram spikes!)
  let rightEdgeSaturated = false;
  let initMu0: number;
  let g0Bin: number;

  if (options.undividedPeak && options.undividedPeak > 0) {
    initMu0 = Math.log2(options.undividedPeak);
    g0Bin = Math.max(0, Math.min(bins - 1, Math.round((initMu0 - hMin) / bw)));
  } else {
    const maxLinVal = Math.pow(2, maxL);
    const nearChannelCeiling =
      !isFcs2Log10Bit &&
      !isPreLog10 &&
      Number.isFinite(ch.range) &&
      ch.range > 0 &&
      maxLinVal >= ch.range * 0.92 &&
      maxLinVal <= ch.range * 1.05;
    let ceilCount = 0;
    if (nearChannelCeiling) {
      const ceilLog = Math.log2(ch.range * 0.95);
      const ceilLogHi = Math.log2(ch.range * 1.05);
      for (let i = 0; i < n; i++) {
        if (log2Vals[i] >= ceilLog && log2Vals[i] <= ceilLogHi) ceilCount++;
      }
    }
    const ceilFrac = ceilCount / n;
    if (nearChannelCeiling && ceilFrac >= 0.015) {
      rightEdgeSaturated = true;
    }

    if (rightEdgeSaturated) {
      // Scan from actual top occupied bin for right-edge saturated G0
      let satBin = bins - 1;
      while (satBin > 2 && hist[satBin] === 0) satBin--;
      let bestSatBin = satBin;
      let bestSatVal = kde[satBin];
      for (let i = satBin; i >= Math.max(2, satBin - Math.round(0.35 / bw)); i--) {
        if (kde[i] > bestSatVal) {
          bestSatVal = kde[i];
          bestSatBin = i;
        }
      }
      g0Bin = bestSatBin;
      initMu0 = binX(g0Bin);
      if (!validPeaks.some((p) => Math.abs(p.loc - initMu0) < 0.45)) {
        validPeaks.push({ bin: g0Bin, loc: initMu0, height: bestSatVal });
        validPeaks.sort((a, b) => a.loc - b.loc);
      }
      warnings.push(
        `G0 undivided peak appears DAC-saturated at the upper intensity boundary (${Math.round(Math.pow(2, initMu0))}); proliferation metrics may be affected by right-edge clipping.`,
      );
    } else if (validPeaks.length > 0) {
      const rightmost = validPeaks[validPeaks.length - 1];
      g0Bin = rightmost.bin;
      initMu0 = rightmost.loc;
    } else {
      let bestB = 0;
      let bestV = -1;
      for (let i = 0; i < bins; i++) {
        if (kde[i] > bestV) {
          bestV = kde[i];
          bestB = i;
        }
      }
      g0Bin = bestB;
      initMu0 = binX(g0Bin);
    }
  }

  // Estimate initial sigma from right HWHM of G0
  let rightHalf = g0Bin;
  while (rightHalf < bins - 1 && kde[rightHalf] > kde[g0Bin] * 0.5) rightHalf++;
  const hwhmSigma = ((rightHalf - g0Bin) * bw) / Math.sqrt(2 * Math.LN2);
  let sigma0 = Math.max(
    0.10,
    Math.min(0.40, Number.isFinite(hwhmSigma) && hwhmSigma > 0 ? hwhmSigma : 0.20),
  );

  // Coarse 40-bin observed counts for R^2 evaluation
  const coarseGroup = 5;
  const coarseBins = Math.floor(bins / coarseGroup);
  const cObs = new Float64Array(coarseBins);
  let cMean = 0;
  for (let cb = 0; cb < coarseBins; cb++) {
    let oSum = 0;
    for (let k = 0; k < coarseGroup; k++) oSum += hist[cb * coarseGroup + k];
    cObs[cb] = oSum;
    cMean += oSum;
  }
  cMean /= Math.max(1, coarseBins);
  let sst = 0;
  let sseSingle = 0;
  const singleSd = Math.max(0.08, Math.min(0.45, sdL));
  for (let cb = 0; cb < coarseBins; cb++) {
    let pred1 = 0;
    for (let k = 0; k < coarseGroup; k++) {
      const x = binX(cb * coarseGroup + k);
      pred1 += effHistN * bw * gaussianPdf(x, meanL, singleSd);
    }
    sseSingle += (cObs[cb] - pred1) ** 2;
    sst += (cObs[cb] - cMean) ** 2;
  }
  const r2Single = sst > 1e-12 ? 1 - sseSingle / sst : 1;

  // Distinct well-separated peaks (>= 0.60 log2 apart)
  const peakLocs: number[] = [];
  for (let i = validPeaks.length - 1; i >= 0; i--) {
    const loc = validPeaks[i].loc;
    if (peakLocs.every((p) => Math.abs(p - loc) >= 0.60)) peakLocs.push(loc);
  }
  peakLocs.sort((a, b) => b - a); // descending: brightest (G0) first

  // Check skewness to avoid calling skewed multi-generation smears "undivided"
  let m3 = 0;
  for (let i = 0; i < n; i++) m3 += ((log2Vals[i] - meanL) / Math.max(1e-6, sdL)) ** 3;
  const skewness = m3 / n;

  const isUnimodalUndivided =
    !options.undividedPeak &&
    peakLocs.length <= 1 &&
    sdL < 0.45 &&
    r2Single >= 0.88 &&
    Math.abs(skewness) < 0.55;

  const isLikelyUnstainedSinglePeak =
    !options.undividedPeak &&
    !isUnimodalUndivided &&
    peakLocs.length <= 1 &&
    Math.pow(2, initMu0) < 3500 &&
    (!Number.isFinite(ch.range) || ch.range >= 16384) &&
    sdL < 1.0 &&
    q95L - q05L < 3.0;

  const isUnresolvedBroadEnvelope =
    !options.undividedPeak &&
    !isUnimodalUndivided &&
    !isLikelyUnstainedSinglePeak &&
    peakLocs.length <= 1 &&
    sdL >= 0.50;

  let mu0 = isUnimodalUndivided || isLikelyUnstainedSinglePeak ? meanL : initMu0;
  // Adaptive default maxGenerations: 6..10 so real 7-9 gen T-cell datasets are not truncated
  const maxGen =
    options.maxGenerations ??
    Math.max(6, Math.min(10, Math.ceil((mu0 - minL) / 0.90) + 1));
  const K = maxGen;
  const weights = new Float64Array(K);
  let halvingRatio = 2.0;
  let sigma1 = 0.0;
  let iAutoFrac = 0.0;

  // Peak center for generation g under halvingRatio h and additive autofluorescence fraction f = I_auto / 2^mu0
  const genCenter = (m0: number, h: number, autoF: number, g: number): number => {
    if (g === 0) return m0;
    if (autoF <= 1e-9) return m0 - g * Math.log2(h);
    const val = autoF + (1 - autoF) / Math.pow(h, g);
    return m0 + Math.log2(Math.max(1e-9, val));
  };

  const genSigma = (s0: number, s1: number, g: number): number =>
    Math.max(0.06, Math.min(0.55, s0 + s1 * g));

  if (isUnimodalUndivided) {
    // 100% undivided single Gaussian: NEVER fabricate false G1 divisions!
    sigma0 = singleSd;
    sigma1 = 0;
    weights[0] = 1;
    warnings.push(
      'Single undivided dye peak detected (no secondary halving generations); population appears undivided (100% G0).',
    );
  } else if (isLikelyUnstainedSinglePeak) {
    sigma0 = Math.max(0.10, Math.min(0.45, sdL));
    sigma1 = 0;
    weights[0] = 1;
    warnings.push(
      'No distinct secondary dye-dilution halving peaks detected (single low-intensity unstained/negative control distribution); proliferation fit cannot be confirmed.',
    );
  } else {
    if (isUnresolvedBroadEnvelope) {
      warnings.push(
        `Individual dye-dilution peaks are not resolved (broad unimodal envelope, SD=${sdL.toFixed(2)} log2 units); without options.undividedPeak from an unstimulated control, G0 placement and proliferation indices are uncertain.`,
      );
    }

    // Estimate initial halving step from empirical inter-peak spacings (if >= 2 clear peaks exist)
    let initDelta = 1.0;
    if (peakLocs.length >= 2) {
      const spacings: number[] = [];
      for (let i = 0; i < peakLocs.length - 1; i++) {
        const sp = peakLocs[i] - peakLocs[i + 1];
        if (sp >= 0.72 && sp <= 1.15) spacings.push(sp);
      }
      if (spacings.length > 0) {
        spacings.sort((a, b) => a - b);
        const medSp = medianSorted(spacings);
        initDelta = Math.max(Math.log2(1.75), Math.min(Math.log2(2.05), medSp));
      }
    }

    // Allow bounded passive-turnover downward shift when undividedPeak is supplied (-0.32..+0.08 log2)
    const mu0Lo = options.undividedPeak ? initMu0 - 0.32 : initMu0 - 0.28;
    const mu0Hi = options.undividedPeak ? initMu0 + 0.08 : initMu0 + 0.28;
    const hLo = 1.75;
    const hHi = 2.05;

    const fitWeightsAndEval = (
      m0: number,
      h: number,
      autoF: number,
      s0: number,
      s1: number,
      emIters: number,
    ): { w: Float64Array; ll: number; sseCoarse: number; r2Coarse: number } => {
      const w = new Float64Array(K);
      let initSum = 0;
      const centers = new Float64Array(K);
      const sigmas = new Float64Array(K);
      for (let g = 0; g < K; g++) {
        centers[g] = genCenter(m0, h, autoF, g);
        sigmas[g] = genSigma(s0, s1, g);
        const b = Math.round((centers[g] - hMin) / bw);
        const dens = b >= 0 && b < bins ? kde[b] : 0;
        w[g] = Math.max(maxKde * 0.005, dens);
        initSum += w[g];
      }
      if (initSum > 0) {
        for (let g = 0; g < K; g++) w[g] /= initSum;
      } else {
        w.fill(1 / K);
      }

      // Precompute Gaussian basis matrix G[b * K + g] once per shape parameter vector
      const basis = new Float64Array(bins * K);
      for (let b = 0; b < bins; b++) {
        const x = binX(b);
        const base = b * K;
        for (let g = 0; g < K; g++) {
          basis[base + g] = gaussianPdf(x, centers[g], sigmas[g]);
        }
      }

      const compSums = new Float64Array(K);
      for (let it = 0; it < emIters; it++) {
        compSums.fill(0);
        for (let b = 0; b < bins; b++) {
          const count = hist[b];
          if (count <= 0) continue;
          const base = b * K;
          let tot = 1e-18;
          for (let g = 0; g < K; g++) tot += w[g] * basis[base + g];
          const scale = count / tot;
          for (let g = 0; g < K; g++) compSums[g] += scale * w[g] * basis[base + g];
        }
        let sumW = 0;
        for (let g = 0; g < K; g++) sumW += compSums[g];
        if (sumW <= 0) break;
        for (let g = 0; g < K; g++) w[g] = compSums[g] / sumW;
      }

      let ll = 0;
      for (let b = 0; b < bins; b++) {
        const count = hist[b];
        if (count <= 0) continue;
        const base = b * K;
        let tot = 1e-18;
        for (let g = 0; g < K; g++) tot += w[g] * basis[base + g];
        ll += count * Math.log(tot);
      }

      let sseC = 0;
      for (let cb = 0; cb < coarseBins; cb++) {
        let pred = 0;
        for (let k = 0; k < coarseGroup; k++) {
          const base = (cb * coarseGroup + k) * K;
          for (let g = 0; g < K; g++) pred += w[g] * basis[base + g] * effHistN * bw;
        }
        sseC += (cObs[cb] - pred) ** 2;
      }
      const r2C = sst > 1e-12 ? Math.min(1, 1 - sseC / sst) : 1;
      return { w, ll, sseCoarse: sseC, r2Coarse: r2C };
    };

    // Coordinate-search optimization over shape params (m0, h, s0, s1) with autoF = 0 first,
    // then test additive autofluorescence autoF > 0 and accept only if it improves R^2 meaningfully.
    const optimizeShape = (allowAutoF: boolean) => {
      let bm0 = Math.max(mu0Lo, Math.min(mu0Hi, initMu0));
      let bh = Math.max(hLo, Math.min(hHi, Math.pow(2, initDelta)));
      let bs0 = Math.max(0.08, Math.min(0.42, sigma0));
      let bs1 = 0.015;
      let baf = allowAutoF ? 0.01 : 0.0;

      // Objective combines normalized log-likelihood and coarse R^2 so sharp peaks align precisely
      const scoreFit = (res: { ll: number; r2Coarse: number }) =>
        res.ll / effHistN + 0.5 * res.r2Coarse;

      let bestEval = fitWeightsAndEval(bm0, bh, baf, bs0, bs1, 22);
      let bestScore = scoreFit(bestEval);

      // Quick coarse grid probe over m0, halvingRatio & autoF to escape local basins (e.g. passive dye turnover from Nonstim G0)
      const m0Grid = options.undividedPeak
        ? [
            Math.max(mu0Lo, initMu0 - 0.22),
            Math.max(mu0Lo, initMu0 - 0.12),
            bm0,
          ]
        : [bm0];
      const hGrid = [1.82, 1.90, 1.95, 2.00];
      const afGrid = allowAutoF ? [0.005, 0.015, 0.03, 0.055] : [0.0];
      for (const mTry of m0Grid) {
        for (const chTry of hGrid) {
          for (const afTry of afGrid) {
            const ev = fitWeightsAndEval(mTry, chTry, afTry, bs0, bs1, 18);
            const sc = scoreFit(ev);
            if (sc > bestScore) {
              bestScore = sc;
              bestEval = ev;
              bm0 = mTry;
              bh = chTry;
              baf = afTry;
            }
          }
        }
      }

      // Multi-scale coordinate refinement (fast, deterministic, box-constrained)
      const steps: Array<[number, number, number, number, number]> = [
        [0.08, 0.04, 0.05, 0.02, 0.015],
        [0.03, 0.015, 0.02, 0.008, 0.006],
        [0.01, 0.005, 0.008, 0.003, 0.002],
      ];
      for (const [dm, dh, ds0, ds1, daf] of steps) {
        for (let pass = 0; pass < 2; pass++) {
          let improved = false;
          // Optimize m0
          for (const dir of [-1, 1]) {
            const cand = Math.max(mu0Lo, Math.min(mu0Hi, bm0 + dir * dm));
            if (cand === bm0) continue;
            const ev = fitWeightsAndEval(cand, bh, baf, bs0, bs1, 20);
            const sc = scoreFit(ev);
            if (sc > bestScore + 1e-6) {
              bestScore = sc;
              bestEval = ev;
              bm0 = cand;
              improved = true;
            }
          }
          // Optimize halvingRatio h
          for (const dir of [-1, 1]) {
            const cand = Math.max(hLo, Math.min(hHi, bh + dir * dh));
            if (cand === bh) continue;
            const ev = fitWeightsAndEval(bm0, cand, baf, bs0, bs1, 20);
            const sc = scoreFit(ev);
            if (sc > bestScore + 1e-6) {
              bestScore = sc;
              bestEval = ev;
              bh = cand;
              improved = true;
            }
          }
          // Optimize s0
          for (const dir of [-1, 1]) {
            const cand = Math.max(0.08, Math.min(0.45, bs0 + dir * ds0));
            if (cand === bs0) continue;
            const ev = fitWeightsAndEval(bm0, bh, baf, cand, bs1, 20);
            const sc = scoreFit(ev);
            if (sc > bestScore + 1e-6) {
              bestScore = sc;
              bestEval = ev;
              bs0 = cand;
              improved = true;
            }
          }
          // Optimize s1 (generation spread slope)
          for (const dir of [-1, 1]) {
            const cand = Math.max(0.0, Math.min(0.08, bs1 + dir * ds1));
            if (cand === bs1) continue;
            const ev = fitWeightsAndEval(bm0, bh, baf, bs0, cand, 20);
            const sc = scoreFit(ev);
            if (sc > bestScore + 1e-6) {
              bestScore = sc;
              bestEval = ev;
              bs1 = cand;
              improved = true;
            }
          }
          // Optimize autoF when enabled
          if (allowAutoF) {
            for (const dir of [-1, 1]) {
              const cand = Math.max(0.0, Math.min(0.09, baf + dir * daf));
              if (cand === baf) continue;
              const ev = fitWeightsAndEval(bm0, bh, cand, bs0, bs1, 20);
              const sc = scoreFit(ev);
              if (sc > bestScore + 1e-6) {
                bestScore = sc;
                bestEval = ev;
                baf = cand;
                improved = true;
              }
            }
          }
          if (!improved) break;
        }
      }

      // Final high-precision EM weight pass (45 iters) at optimal shape params
      const finalEv = fitWeightsAndEval(bm0, bh, baf, bs0, bs1, 45);
      return { m0: bm0, h: bh, autoF: baf, s0: bs0, s1: bs1, eval: finalEv };
    };

    const fitNoAuto = optimizeShape(false);
    let chosen = fitNoAuto;
    // Test additive autofluorescence model when baseline fit leaves noticeable residual
    if (fitNoAuto.eval.r2Coarse < 0.975) {
      const fitWithAuto = optimizeShape(true);
      if (
        fitWithAuto.autoF > 1e-4 &&
        fitWithAuto.eval.r2Coarse >= fitNoAuto.eval.r2Coarse + 0.015
      ) {
        chosen = fitWithAuto;
      }
    }

    mu0 = chosen.m0;
    halvingRatio = chosen.h;
    iAutoFrac = chosen.autoF;
    sigma0 = chosen.s0;
    sigma1 = chosen.s1;
    weights.set(chosen.eval.w);
  }

  // Evaluate goodness-of-fit (R^2, RMSE) on the 40 aggregated coarse log2 bins
  let sse = 0;
  for (let cb = 0; cb < coarseBins; cb++) {
    let pred = 0;
    for (let k = 0; k < coarseGroup; k++) {
      const x = binX(cb * coarseGroup + k);
      for (let g = 0; g < K; g++) {
        const mg = genCenter(mu0, halvingRatio, iAutoFrac, g);
        const sg = genSigma(sigma0, sigma1, g);
        pred += weights[g] * gaussianPdf(x, mg, sg) * effHistN * bw;
      }
    }
    sse += (cObs[cb] - pred) ** 2;
  }
  const rSquared = sst > 1e-12 ? Math.min(1, 1 - sse / sst) : 1;
  const rmsError = Math.sqrt(sse / Math.max(1, coarseBins));

  const lastCenter = genCenter(mu0, halvingRatio, iAutoFrac, K - 1);
  const lastSigma = genSigma(sigma0, sigma1, K - 1);
  const loDomain = lastCenter - 3 * lastSigma;
  const hiDomain = mu0 + 3 * sigma0;
  const rightTailCutoff = mu0 + Math.max(0.85, 3.2 * sigma0);
  let inDomain = 0;
  let rightAboveG0 = 0;
  for (let i = 0; i < n; i++) {
    const v = log2Vals[i];
    if (v >= loDomain && v <= hiDomain) inDomain++;
    if (v > rightTailCutoff) rightAboveG0++;
  }
  const explainedEventFraction = maskedTotal > 0 ? inDomain / maskedTotal : 0;
  const rightAboveG0Frac = rightAboveG0 / n;

  // Guard missing / faint undivided G0 when no unstimulated control undividedPeak was provided (R10-P0-4)
  if (!options.undividedPeak && !isUnimodalUndivided && !isLikelyUnstainedSinglePeak) {
    let modalGen = 0;
    for (let g = 1; g < K; g++) {
      if (weights[g] > weights[modalGen]) modalGen = g;
    }
    if (rightAboveG0Frac > 0.006 || (weights[0] < 0.03 && modalGen >= 1)) {
      warnings.push(
        `Undivided G0 peak is faint or potentially absent (G0=${(weights[0] * 100).toFixed(1)}% of events, ${(rightAboveG0Frac * 100).toFixed(2)}% above G0+3.2σ); when most precursors have divided, supply options.undividedPeak from an unstimulated control to anchor G0 accurately.`,
      );
    } else if (
      modalGen >= 2 &&
      weights[0] < weights[1] * 0.50 &&
      weights[1] < weights[2] &&
      weights[0] < 0.07
    ) {
      // Strongly left-shifted proliferation bell (e.g. 95-100% divided where true G0 vanished and G1/G2 was picked as G0)
      warnings.push(
        `Proliferation distribution peaks at G${modalGen} with low leading-edge fraction (${(weights[0] * 100).toFixed(1)}%) and no undividedPeak control; if >=90% of precursors divided, true G0 may be absent — supply options.undividedPeak from an unstimulated control.`,
      );
    }
  }

  if (rSquared < 0.7) {
    warnings.push(
      `Low dye-dilution model goodness-of-fit (R²=${rSquared.toFixed(3)}); distribution may not follow geometric halving peaks.`,
    );
  }
  if (explainedEventFraction < 0.75) {
    warnings.push(
      `Only ${(explainedEventFraction * 100).toFixed(1)}% of events fall within the fitted G0..G${K - 1} intensity range.`,
    );
  }

  const fitQuality: AssayFitDiagnostics['fitQuality'] =
    rSquared < 0.4 || explainedEventFraction < 0.5 || isLikelyUnstainedSinglePeak
      ? 'invalid'
      : rSquared < 0.75 || warnings.length > 0
        ? 'poor'
        : 'good';

  // Exact continuous Roederer (2011) proliferation indices (no premature integer rounding)
  const generations: ProliferationGeneration[] = [];
  let pTotal = 0;
  let pDiv = 0;
  let dTotal = 0;
  let nTotal = 0;
  let nDiv = 0;

  for (let g = 0; g < K; g++) {
    const fraction = weights[g];
    const continuousN = fraction * n;
    const count = Math.round(continuousN);
    const peakIntensity = Math.pow(2, genCenter(mu0, halvingRatio, iAutoFrac, g));
    generations.push({
      generation: g,
      peakIntensity: Number(peakIntensity.toFixed(1)),
      count,
      fraction: Number(fraction.toFixed(4)),
    });

    const precursors = continuousN / Math.pow(2, g);
    pTotal += precursors;
    nTotal += continuousN;
    if (g >= 1) {
      pDiv += precursors;
      dTotal += g * precursors;
      nDiv += continuousN;
    }
  }

  const divisionIndex = pTotal > 0 ? dTotal / pTotal : 0;
  const proliferationIndex = pDiv > 0 ? dTotal / pDiv : 0;
  const expansionIndex = pTotal > 0 ? nTotal / pTotal : 1;
  const replicationIndex = pDiv > 0 ? nDiv / pDiv : 0;
  const percentDivided = pTotal > 0 ? (pDiv / pTotal) * 100 : 0;
  const percentDividedEvents = nTotal > 0 ? (nDiv / nTotal) * 100 : 0;

  return {
    dyeChannel: ch.name,
    totalEvents: n,
    generations,
    divisionIndex: Number(divisionIndex.toFixed(4)),
    proliferationIndex: Number(proliferationIndex.toFixed(4)),
    expansionIndex: Number(expansionIndex.toFixed(4)),
    replicationIndex: Number(replicationIndex.toFixed(4)),
    percentDivided: Number(percentDivided.toFixed(2)),
    percentDividedEvents: Number(percentDividedEvents.toFixed(2)),
    halvingRatio: Number(halvingRatio.toFixed(4)),
    rSquared: Number(rSquared.toFixed(4)),
    rmsError: Number(rmsError.toFixed(3)),
    excludedEvents,
    explainedEventFraction: Number(explainedEventFraction.toFixed(4)),
    fitQuality,
    warnings,
  };
}

/** Evaluate 4-parameter logistic (4PL) standard curve: y = d + (a - d) / (1 + (x/c)^b). */
export function evaluate4PL(x: number, params: FourPLParams): number {
  const { a, b, c, d } = params;
  if (
    !Number.isFinite(a) ||
    !Number.isFinite(b) ||
    !Number.isFinite(c) ||
    !Number.isFinite(d) ||
    c <= 0
  ) {
    return Number.NaN;
  }
  if (Number.isNaN(x)) return Number.NaN;
  if (x <= 0) return b > 0 ? a : b < 0 ? d : 0.5 * (a + d);
  if (!Number.isFinite(x)) {
    return b > 0 ? d : b < 0 ? a : 0.5 * (a + d);
  }
  const logTerm = b * Math.log(x / c);
  if (logTerm > 60) return d;
  if (logTerm < -60) return a;
  return d + (a - d) / (1 + Math.exp(logTerm));
}

/**
 * Invert 4PL curve with explicit out-of-range status classification (R10-P1-4):
 * distinguishes in_range, below_asymptote, above_asymptote, below_lloq, above_uloq,
 * invalid_params, and invalid_input.
 */
export function interpolate4PLWithStatus(
  y: number,
  params: FourPLParams,
): FourPLInterpolationResult {
  const { a, b, c, d, lloq, uloq } = params;
  if (
    !Number.isFinite(a) ||
    !Number.isFinite(b) ||
    !Number.isFinite(c) ||
    !Number.isFinite(d) ||
    b === 0 ||
    c <= 0 ||
    a === d
  ) {
    return { status: 'invalid_params' };
  }
  if (!Number.isFinite(y)) {
    return { status: 'invalid_input' };
  }

  // Asymptote at x -> 0 is y0, asymptote at x -> +Inf is yInf
  const y0 = b > 0 ? a : d;
  const yInf = b > 0 ? d : a;
  const increasing = yInf > y0;
  const lo = Math.min(y0, yInf);
  const hi = Math.max(y0, yInf);
  const span = hi - lo;

  if (increasing) {
    if (y <= lo) return { status: 'below_asymptote' };
    if (y >= hi) return { status: 'above_asymptote' };
  } else {
    if (y >= hi) return { status: 'below_asymptote' };
    if (y <= lo) return { status: 'above_asymptote' };
  }

  // Guard extreme near-asymptote noise extrapolation when LLOQ/ULOQ bounds are not supplied
  const fracFromY0 = Math.abs(y - y0) / span;
  const fracFromYInf = Math.abs(yInf - y) / span;
  if (lloq === undefined && fracFromY0 <= 1e-5) {
    return { status: 'below_asymptote' };
  }
  if (uloq === undefined && fracFromYInf <= 1e-5) {
    return { status: 'above_asymptote' };
  }

  const ratio = (a - y) / (y - d);
  if (ratio <= 0 || !Number.isFinite(ratio)) {
    return { status: 'invalid_input' };
  }
  const logConc = Math.log(c) + Math.log(ratio) / b;
  if (!Number.isFinite(logConc) || logConc > 300 || logConc < -300) {
    return { status: logConc > 0 ? 'above_asymptote' : 'below_asymptote' };
  }
  const conc = Math.exp(logConc);
  if (!Number.isFinite(conc) || conc < 0) return { status: 'invalid_input' };

  if (lloq !== undefined && Number.isFinite(lloq) && conc < lloq) {
    return { status: 'below_lloq' };
  }
  if (uloq !== undefined && Number.isFinite(uloq) && conc > uloq) {
    return { status: 'above_uloq' };
  }
  return { concentration: conc, status: 'in_range' };
}

/** Invert 4PL curve to interpolate analyte concentration from reporter MFI y. */
export function interpolate4PL(
  y: number,
  params: FourPLParams & { lloq?: number; uloq?: number },
): number | undefined {
  return interpolate4PLWithStatus(y, params).concentration;
}

/** Solve a small symmetric positive-definite 4x4 linear system A x = rhs via Gaussian elimination with partial pivoting. */
function solve4x4(A: Float64Array, rhs: Float64Array): Float64Array | null {
  const M = new Float64Array(16);
  const b = new Float64Array(4);
  M.set(A);
  b.set(rhs);

  for (let col = 0; col < 4; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(M[col * 4 + col]);
    for (let r = col + 1; r < 4; r++) {
      const v = Math.abs(M[r * 4 + col]);
      if (v > maxVal) {
        maxVal = v;
        pivotRow = r;
      }
    }
    if (maxVal < 1e-18 || !Number.isFinite(maxVal)) return null;
    if (pivotRow !== col) {
      for (let c = col; c < 4; c++) {
        const tmp = M[col * 4 + c];
        M[col * 4 + c] = M[pivotRow * 4 + c];
        M[pivotRow * 4 + c] = tmp;
      }
      const tb = b[col];
      b[col] = b[pivotRow];
      b[pivotRow] = tb;
    }
    const diag = M[col * 4 + col];
    for (let r = col + 1; r < 4; r++) {
      const factor = M[r * 4 + col] / diag;
      if (factor === 0) continue;
      for (let c = col + 1; c < 4; c++) {
        M[r * 4 + c] -= factor * M[col * 4 + c];
      }
      b[r] -= factor * b[col];
    }
  }

  const x = new Float64Array(4);
  for (let r = 3; r >= 0; r--) {
    let sum = b[r];
    for (let c = r + 1; c < 4; c++) sum -= M[r * 4 + c] * x[c];
    const val = sum / M[r * 4 + r];
    if (!Number.isFinite(val)) return null;
    x[r] = val;
  }
  return x;
}

/**
 * Fit a 4-Parameter Logistic (4PL) immunoassay standard curve:
 *   y(x) = d + (a - d) / (1 + (x / c)^b)
 * via damped Levenberg-Marquardt with exact analytical Jacobian, multi-start initialization,
 * heteroscedastic 1/y^2 weighting by default, blank-based LoD estimation, and recovery-checked
 * LLOQ/ULOQ bounds.
 */
export function fit4PL(
  standards: ReadonlyArray<FourPLStandardPoint | readonly [number, number]>,
  options: FourPLFitOptions = {},
): FourPLFitResult {
  const weighting: FourPLWeighting = options.weighting ?? '1/y^2';
  const maxIterations = Math.max(20, Math.min(1000, options.maxIterations ?? 150));
  const recoveryTolerance = Math.max(0.01, Math.min(0.95, options.recoveryTolerance ?? 0.20));

  const pts: Array<{ x: number; y: number }> = [];
  for (const raw of standards) {
    const x = Array.isArray(raw) ? raw[0] : (raw as FourPLStandardPoint).concentration;
    const y = Array.isArray(raw) ? raw[1] : (raw as FourPLStandardPoint).response;
    if (Number.isFinite(x) && Number.isFinite(y) && x >= 0) {
      pts.push({ x, y });
    }
  }
  if (pts.length < 4) {
    throw new Error(`fit4PL requires at least 4 valid standard points (got ${pts.length})`);
  }

  const posPts = pts.filter((p) => p.x > 0);
  const blankPts = pts.filter((p) => p.x === 0);
  const distinctPosX = Array.from(new Set(posPts.map((p) => p.x))).sort((u, v) => u - v);
  if (distinctPosX.length < 3) {
    throw new Error(
      `fit4PL requires at least 3 distinct positive standard concentrations (got ${distinctPosX.length})`,
    );
  }

  const minPosX = distinctPosX[0];
  const maxPosX = distinctPosX[distinctPosX.length - 1];
  const allYs = pts.map((p) => p.y).sort((u, v) => u - v);
  const minY = allYs[0];
  const maxY = allYs[allYs.length - 1];
  const posYs = pts.map((p) => Math.abs(p.y)).filter((v) => v > 0);
  const yFloor = Math.max(1e-6, posYs.length > 0 ? Math.min(...posYs) * 0.05 : 1e-3);

  // Detect curve direction (increasing sandwich vs decreasing competitive)
  const lowConcYs = pts.filter((p) => p.x <= distinctPosX[0]).map((p) => p.y);
  const highConcYs = pts.filter((p) => p.x >= distinctPosX[distinctPosX.length - 1]).map((p) => p.y);
  const meanLowY = lowConcYs.reduce((s, v) => s + v, 0) / Math.max(1, lowConcYs.length);
  const meanHighY = highConcYs.reduce((s, v) => s + v, 0) / Math.max(1, highConcYs.length);
  const isIncreasing =
    options.monotonic === 'increasing'
      ? true
      : options.monotonic === 'decreasing'
        ? false
        : meanHighY >= meanLowY;

  // Residual weights w_i so objective is sum_i (w_i * (f(x_i) - y_i))^2
  const n = pts.length;
  const wArr = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const absY = Math.max(Math.abs(pts[i].y), yFloor);
    if (weighting === '1/y^2') {
      wArr[i] = 1 / absY;
    } else if (weighting === '1/y') {
      wArr[i] = 1 / Math.sqrt(absY);
    } else {
      wArr[i] = 1;
    }
  }

  const xArr = new Float64Array(n);
  const yArr = new Float64Array(n);
  const logXArr = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    xArr[i] = pts[i].x;
    yArr[i] = pts[i].y;
    logXArr[i] = pts[i].x > 0 ? Math.log(pts[i].x) : Number.NEGATIVE_INFINITY;
  }

  // Parameterization: theta = [a, beta = ln(b), gamma = ln(c), d], keeping b > 0, c > 0 strictly
  const spanY = Math.max(1e-3, maxY - minY);
  const aLo = isIncreasing ? Math.min(0, minY - 0.5 * spanY) : minY;
  const aHi = isIncreasing ? maxY : maxY + 10 * spanY;
  const dLo = isIncreasing ? minY : Math.min(0, minY - 0.5 * spanY);
  const dHi = isIncreasing ? maxY + 10 * spanY : maxY;
  const betaLo = Math.log(0.15);
  const betaHi = Math.log(8.0);
  const gammaLo = Math.log(minPosX * 1e-3);
  const gammaHi = Math.log(maxPosX * 1e3);

  const clampTheta = (th: Float64Array) => {
    th[0] = Math.max(aLo, Math.min(aHi, th[0]));
    th[1] = Math.max(betaLo, Math.min(betaHi, th[1]));
    th[2] = Math.max(gammaLo, Math.min(gammaHi, th[2]));
    th[3] = Math.max(dLo, Math.min(dHi, th[3]));
  };

  const evalCostAndNormal = (
    th: Float64Array,
    jtj: Float64Array,
    jtr: Float64Array,
  ): number => {
    const a = th[0];
    const b = Math.exp(th[1]);
    const gamma = th[2];
    const d = th[3];
    const amd = a - d;
    jtj.fill(0);
    jtr.fill(0);
    let cost = 0;
    const J = new Float64Array(4);

    for (let i = 0; i < n; i++) {
      const wi = wArr[i];
      let pred: number;
      if (xArr[i] <= 0) {
        pred = a;
        J[0] = wi;
        J[1] = 0;
        J[2] = 0;
        J[3] = 0;
      } else {
        const zRaw = b * (logXArr[i] - gamma);
        const z = Math.max(-60, Math.min(60, zRaw));
        const u = Math.exp(z);
        const q = 1 / (1 + u);
        pred = d + amd * q;
        const dq = amd * q * (1 - q);
        J[0] = wi * q;
        J[1] = wi * (-dq * z);
        J[2] = wi * (dq * b);
        J[3] = wi * (1 - q);
      }
      const r = wi * (pred - yArr[i]);
      cost += r * r;
      for (let row = 0; row < 4; row++) {
        jtr[row] += J[row] * r;
        const jr = J[row];
        for (let col = row; col < 4; col++) {
          jtj[row * 4 + col] += jr * J[col];
        }
      }
    }
    for (let row = 0; row < 4; row++) {
      for (let col = 0; col < row; col++) {
        jtj[row * 4 + col] = jtj[col * 4 + row];
      }
    }
    return cost;
  };

  const evalCostOnly = (th: Float64Array): number => {
    const a = th[0];
    const b = Math.exp(th[1]);
    const gamma = th[2];
    const d = th[3];
    const amd = a - d;
    let cost = 0;
    for (let i = 0; i < n; i++) {
      let pred: number;
      if (xArr[i] <= 0) {
        pred = a;
      } else {
        const z = Math.max(-60, Math.min(60, b * (logXArr[i] - gamma)));
        pred = d + amd / (1 + Math.exp(z));
      }
      const r = wArr[i] * (pred - yArr[i]);
      cost += r * r;
    }
    return cost;
  };

  // Multi-start initialization spanning EC50 & Hill slope estimates
  const logMinX = Math.log(minPosX);
  const logMaxX = Math.log(maxPosX);
  const midLogX = 0.5 * (logMinX + logMaxX);

  // Estimate half-max EC50 directly from positive points
  const yMidTarget = 0.5 * (meanLowY + meanHighY);
  let ec50Init = Math.exp(midLogX);
  let bestMidDist = Infinity;
  for (const p of posPts) {
    const dist = Math.abs(p.y - yMidTarget);
    if (dist < bestMidDist) {
      bestMidDist = dist;
      ec50Init = p.x;
    }
  }

  const aInitBase = blankPts.length > 0
    ? blankPts.reduce((s, p) => s + p.y, 0) / blankPts.length
    : isIncreasing
      ? minY * 0.95
      : maxY * 1.05;
  const dInitBase = isIncreasing ? maxY * 1.05 : minY * 0.95;

  const starts: Array<[number, number, number, number]> = [
    [aInitBase, Math.log(1.0), Math.log(ec50Init), dInitBase],
    [aInitBase, Math.log(1.2), midLogX, isIncreasing ? maxY * 1.25 : minY * 0.8],
    [aInitBase, Math.log(0.75), Math.log(ec50Init * 0.5), isIncreasing ? maxY * 1.5 : minY * 0.9],
    [aInitBase, Math.log(1.6), Math.log(ec50Init * 2.0), isIncreasing ? maxY * 1.05 : minY * 0.95],
    [isIncreasing ? minY : maxY, Math.log(1.0), logMinX + 0.35 * (logMaxX - logMinX), dInitBase],
    [isIncreasing ? minY : maxY, Math.log(1.1), logMinX + 0.65 * (logMaxX - logMinX), isIncreasing ? maxY * 2.0 : minY * 0.85],
  ];

  const jtj = new Float64Array(16);
  const jtr = new Float64Array(4);
  const damped = new Float64Array(16);
  const negJtr = new Float64Array(4);

  let bestTheta = new Float64Array(starts[0]);
  let bestCost = Infinity;
  let bestConverged = false;

  for (const start of starts) {
    const th = new Float64Array(start);
    clampTheta(th);
    let cost = evalCostAndNormal(th, jtj, jtr);
    let lambda = 1e-2;
    let converged = false;
    let madeProgress = false;

    for (let iter = 0; iter < maxIterations; iter++) {
      let gradInf = 0;
      for (let i = 0; i < 4; i++) gradInf = Math.max(gradInf, Math.abs(jtr[i]));
      if (gradInf < 1e-8) {
        converged = true;
        break;
      }

      let stepAccepted = false;
      for (let tries = 0; tries < 12; tries++) {
        damped.set(jtj);
        for (let i = 0; i < 4; i++) {
          const diag = Math.max(1e-8, jtj[i * 4 + i]);
          damped[i * 4 + i] = jtj[i * 4 + i] + lambda * diag;
          negJtr[i] = -jtr[i];
        }
        const delta = solve4x4(damped, negJtr);
        if (!delta) {
          lambda = Math.min(1e10, lambda * 10);
          continue;
        }
        const cand = new Float64Array(4);
        for (let i = 0; i < 4; i++) cand[i] = th[i] + delta[i];
        clampTheta(cand);
        const candCost = evalCostOnly(cand);

        if (candCost < cost) {
          const relDrop = (cost - candCost) / Math.max(1e-12, cost);
          const relStep = Math.max(
            Math.abs(cand[0] - th[0]) / Math.max(1, Math.abs(th[0])),
            Math.abs(cand[1] - th[1]),
            Math.abs(cand[2] - th[2]),
            Math.abs(cand[3] - th[3]) / Math.max(1, Math.abs(th[3])),
          );
          th.set(cand);
          cost = evalCostAndNormal(th, jtj, jtr);
          lambda = Math.max(1e-8, lambda * 0.35);
          stepAccepted = true;
          madeProgress = true;
          if (relDrop < 1e-8 || relStep < 1e-6) {
            converged = true;
          }
          break;
        }
        lambda = Math.min(1e10, lambda * 5);
      }
      if (converged || !stepAccepted) {
        if (!stepAccepted && madeProgress) {
          // Stationary point reached (including active box boundary where no descent step exists)
          converged = true;
        }
        break;
      }
    }

    if (cost < bestCost) {
      bestCost = cost;
      bestTheta = Float64Array.from(th);
      bestConverged = converged;
    }
  }

  const a = bestTheta[0];
  const b = Math.exp(bestTheta[1]);
  const c = Math.exp(bestTheta[2]);
  const d = bestTheta[3];
  const fittedCore: FourPLParams = { a, b, c, d };

  // Compute weighted R^2
  let w2Sum = 0;
  let w2YSum = 0;
  for (let i = 0; i < n; i++) {
    const w2 = wArr[i] * wArr[i];
    w2Sum += w2;
    w2YSum += w2 * yArr[i];
  }
  const yMeanW = w2Sum > 0 ? w2YSum / w2Sum : 0;
  let sstW = 0;
  for (let i = 0; i < n; i++) {
    const dy = yArr[i] - yMeanW;
    sstW += wArr[i] * wArr[i] * dy * dy;
  }
  const rSquared = sstW > 1e-18 ? Math.min(1, 1 - bestCost / sstW) : 1;

  // Estimate LoD from blank standards (blank mean +/- 3*SD inverted on fitted curve)
  let lod: number | undefined;
  if (blankPts.length >= 1) {
    const bMean = blankPts.reduce((s, p) => s + p.y, 0) / blankPts.length;
    let bSd = 0;
    if (blankPts.length >= 2) {
      let sq = 0;
      for (const p of blankPts) sq += (p.y - bMean) ** 2;
      bSd = Math.sqrt(sq / (blankPts.length - 1));
    }
    const effSd = bSd > 0 ? bSd : Math.abs(bMean) * 0.05;
    const yLod = isIncreasing ? bMean + 3 * effSd : bMean - 3 * effSd;
    const lodInv = interpolate4PLWithStatus(yLod, fittedCore);
    if (lodInv.concentration !== undefined && Number.isFinite(lodInv.concentration)) {
      lod = formatConcentration(lodInv.concentration);
    }
  }

  // Compute back-calculated standard recoveries and derive LLOQ/ULOQ bounds
  const standardRecoveries: NonNullable<FourPLFitResult['standardRecoveries']> = [];
  const byLevel = new Map<number, number[]>();
  for (const p of posPts) {
    const inv = interpolate4PLWithStatus(p.y, fittedCore);
    const backCalculated =
      inv.concentration !== undefined ? formatConcentration(inv.concentration) : undefined;
    const recoveryPct =
      backCalculated !== undefined ? Number(((backCalculated / p.x) * 100).toFixed(2)) : undefined;
    standardRecoveries.push({
      concentration: p.x,
      response: p.y,
      backCalculated,
      recoveryPct,
    });
    const list = byLevel.get(p.x) ?? [];
    if (recoveryPct !== undefined) list.push(recoveryPct);
    byLevel.set(p.x, list);
  }

  const loPct = (1 - recoveryTolerance) * 100;
  const hiPct = (1 + recoveryTolerance) * 100;
  const passingLevels: number[] = [];
  for (const xLevel of distinctPosX) {
    const recs = byLevel.get(xLevel) ?? [];
    if (recs.length === 0) continue;
    const meanRec = recs.reduce((s, v) => s + v, 0) / recs.length;
    if (meanRec >= loPct && meanRec <= hiPct) {
      passingLevels.push(xLevel);
    }
  }
  const lloq = passingLevels.length > 0 ? passingLevels[0] : minPosX;
  const uloq = passingLevels.length > 0 ? passingLevels[passingLevels.length - 1] : maxPosX;

  return {
    a,
    b,
    c,
    d,
    rSquared: Number(rSquared.toFixed(6)),
    weighting,
    lloq,
    uloq,
    lod,
    converged: bestConverged,
    standardRecoveries,
  };
}

/**
 * Globally optimal 1D k-means via dynamic programming (Ckmeans on weighted fine histogram bins)
 * followed by exact Lloyd polish on raw values. Immune to local minima on arbitrarily skewed
 * cluster counts, and returns optimal SSE for all m = 1..k in a single pass.
 */
function runOptimal1DKMeans(
  values: Float64Array,
  k: number,
): {
  centers: Float64Array;
  assign: Int32Array;
  order: number[];
  sse: number;
  nll: number;
} {
  const n = values.length;
  const kk = Math.max(1, Math.min(k, n));
  if (kk === 1) {
    let mean = 0;
    for (let i = 0; i < n; i++) mean += values[i];
    mean /= Math.max(1, n);
    let sse = 0;
    for (let i = 0; i < n; i++) sse += (values[i] - mean) ** 2;
    const assign = new Int32Array(n);
    const nll = 0.5 * n * Math.log(sse / Math.max(1, n) + 1e-4);
    return {
      centers: Float64Array.from([mean]),
      assign,
      order: [0],
      sse,
      nll,
    };
  }

  // Sort values and aggregate into <= 200 weighted bins so DP runs in < 0.5 ms regardless of n
  const sorted = Float64Array.from(values).sort();
  const vMin = sorted[0];
  const vMax = sorted[n - 1];
  const range = vMax - vMin;
  if (range <= 1e-12) {
    const centers = new Float64Array(kk).fill(vMin);
    const assign = new Int32Array(n);
    return {
      centers,
      assign,
      order: Array.from({ length: kk }, (_, i) => i),
      sse: 0,
      nll: 0.5 * n * Math.log(1e-4),
    };
  }

  const maxBins = Math.min(200, n);
  const bw = range / maxBins;
  const bW = new Float64Array(maxBins);
  const bSum = new Float64Array(maxBins);
  const bSq = new Float64Array(maxBins);
  for (let i = 0; i < n; i++) {
    const v = sorted[i];
    const b = Math.min(maxBins - 1, Math.floor((v - vMin) / bw));
    bW[b]++;
    bSum[b] += v;
    bSq[b] += v * v;
  }

  // Compress to non-empty weighted bins
  const wList: number[] = [];
  const sList: number[] = [];
  const qList: number[] = [];
  for (let b = 0; b < maxBins; b++) {
    if (bW[b] > 0) {
      wList.push(bW[b]);
      sList.push(bSum[b]);
      qList.push(bSq[b]);
    }
  }
  const B = wList.length;
  const effK = Math.min(kk, B);

  // Prefix sums for O(1) interval SSE cost(l..r) = sumSq - sum^2 / count
  const prefW = new Float64Array(B + 1);
  const prefS = new Float64Array(B + 1);
  const prefQ = new Float64Array(B + 1);
  for (let i = 0; i < B; i++) {
    prefW[i + 1] = prefW[i] + wList[i];
    prefS[i + 1] = prefS[i] + sList[i];
    prefQ[i + 1] = prefQ[i] + qList[i];
  }
  const intervalCost = (l: number, r: number): number => {
    const cw = prefW[r + 1] - prefW[l];
    if (cw <= 0) return 0;
    const cs = prefS[r + 1] - prefS[l];
    const cq = prefQ[r + 1] - prefQ[l];
    return Math.max(0, cq - (cs * cs) / cw);
  };

  const dp = new Float64Array(effK * B).fill(Infinity);
  const back = new Int32Array(effK * B);

  for (let i = 0; i < B; i++) {
    dp[i] = intervalCost(0, i);
    back[i] = 0;
  }
  for (let m = 1; m < effK; m++) {
    const rowOff = m * B;
    const prevOff = (m - 1) * B;
    for (let i = m; i < B; i++) {
      let bestCost = Infinity;
      let bestJ = m;
      for (let j = m; j <= i; j++) {
        const c = dp[prevOff + j - 1] + intervalCost(j, i);
        if (c < bestCost) {
          bestCost = c;
          bestJ = j;
        }
      }
      dp[rowOff + i] = bestCost;
      back[rowOff + i] = bestJ;
    }
  }

  // Recover optimal initial centers from DP partition
  const centers = new Float64Array(kk);
  let rIdx = B - 1;
  for (let m = effK - 1; m >= 0; m--) {
    const lIdx = back[m * B + rIdx];
    const cw = prefW[rIdx + 1] - prefW[lIdx];
    const cs = prefS[rIdx + 1] - prefS[lIdx];
    centers[m] = cw > 0 ? cs / cw : vMin;
    rIdx = lIdx - 1;
  }
  // If B < kk (fewer distinct bins than k), pad remaining centers with quantiles
  for (let m = effK; m < kk; m++) {
    centers[m] = sorted[Math.min(n - 1, Math.floor(((m + 0.5) / kk) * (n - 1)))];
  }

  // Exact Lloyd polish on raw event values (converges in a few iterations from optimal DP seed)
  const assign = new Int32Array(n);
  const sums = new Float64Array(kk);
  const cnts = new Int32Array(kk);
  for (let iter = 0; iter < 25; iter++) {
    let changed = false;
    sums.fill(0);
    cnts.fill(0);
    for (let i = 0; i < n; i++) {
      const v = values[i];
      let best = 0;
      let bestDist = Math.abs(v - centers[0]);
      for (let c = 1; c < kk; c++) {
        const d = Math.abs(v - centers[c]);
        if (d < bestDist) {
          bestDist = d;
          best = c;
        }
      }
      if (assign[i] !== best) {
        assign[i] = best;
        changed = true;
      }
      sums[best] += v;
      cnts[best]++;
    }
    for (let c = 0; c < kk; c++) {
      if (cnts[c] > 0) centers[c] = sums[c] / cnts[c];
    }
    if (!changed) break;
  }

  const cSse = new Float64Array(kk);
  const cCnt = new Int32Array(kk);
  let totalSse = 0;
  for (let i = 0; i < n; i++) {
    const c = assign[i];
    const d = values[i] - centers[c];
    const d2 = d * d;
    cSse[c] += d2;
    cCnt[c]++;
    totalSse += d2;
  }
  // Per-cluster regularized Gaussian NLL (invariant to class event-count imbalance)
  let nll = 0;
  for (let c = 0; c < kk; c++) {
    if (cCnt[c] > 0) {
      const varC = cSse[c] / cCnt[c];
      nll += 0.5 * cCnt[c] * Math.log(varC + 1e-4);
    }
  }
  const order = Array.from({ length: kk }, (_, i) => i).sort((a, b) => centers[a] - centers[b]);
  return { centers, assign, order, sse: totalSse, nll };
}

interface ScatterAxisAnalysis {
  channelName: string;
  col: Float32Array;
  bimodal: boolean;
  fisher: number;
  splitPoint: number;
  loBound: number;
  hiBound: number;
  modeLo: number;
  sdLo: number;
  modeHi: number;
  sdHi: number;
}

/**
 * Analyze a scatter channel (FSC or SSC) via 1D KDE mode discovery + heteroscedastic Gaussian fit
 * to detect Size Class A/B bimodality AND scatter debris/aggregate envelopes cleanly even under
 * 15-20%+ bead doublets.
 */
function analyzeScatterAxis(
  channelName: string,
  col: Float32Array,
  indices: readonly number[],
): ScatterAxisAnalysis | null {
  const vals: number[] = [];
  for (let i = 0; i < indices.length; i++) {
    const v = col[indices[i]];
    if (Number.isFinite(v)) vals.push(v);
  }
  const m = vals.length;
  if (m < 20) return null;

  vals.sort((a, b) => a - b);
  const q01 = vals[Math.floor(0.01 * (m - 1))];
  const q98 = vals[Math.floor(0.98 * (m - 1))];
  const q75 = vals[Math.floor(0.75 * (m - 1))];
  const q90 = vals[Math.floor(0.90 * (m - 1))];
  // Cap extreme multi-million aggregate outliers so KDE resolves the singlet bead modes,
  // and pad slightly on both sides so discrete two-level scatter clusters sit cleanly inside [1..bins-2].
  const rawHi = q98 > q90 * 2.5 && q90 > q75 * 0.5 ? Math.min(q98, q90 * 2.2) : q98;
  const rawSpan = rawHi - q01;
  if (rawSpan <= 1e-6) {
    return {
      channelName,
      col,
      bimodal: false,
      fisher: 0,
      splitPoint: q01,
      loBound: -Infinity,
      hiBound: Infinity,
      modeLo: q01,
      sdLo: 0,
      modeHi: q01,
      sdHi: 0,
    };
  }

  const kdeLo = q01 - 0.05 * rawSpan;
  const kdeHi = rawHi + 0.05 * rawSpan;
  const span = kdeHi - kdeLo;
  const bins = 160;
  const bw = span / bins;
  const hist = new Float64Array(bins);
  for (let i = 0; i < m; i++) {
    const v = vals[i];
    if (v < q01 || v > rawHi) continue;
    const b = Math.max(0, Math.min(bins - 1, Math.floor((v - kdeLo) / bw)));
    hist[b]++;
  }
  const smooth = new Float64Array(bins);
  for (let i = 0; i < bins; i++) {
    let acc = 0;
    let wSum = 0;
    for (let k = -6; k <= 6; k++) {
      const idx = Math.max(0, Math.min(bins - 1, i + k));
      const wt = Math.exp(-0.5 * (k / 2.2) ** 2);
      acc += hist[idx] * wt;
      wSum += wt;
    }
    smooth[i] = acc / wSum;
  }
  let maxSm = 0;
  for (let i = 0; i < bins; i++) if (smooth[i] > maxSm) maxSm = smooth[i];

  const peaks = findSmoothPeaks(smooth, 1, bins - 2, maxSm * 0.16, maxSm * 0.08, 8);
  const bx = (b: number) => kdeLo + (b + 0.5) * bw;

  // Estimate single-mode SD around tallest peak for unimodal envelope
  let mainBin = 0;
  for (let i = 0; i < bins; i++) if (smooth[i] > smooth[mainBin]) mainBin = i;
  const mainMode = bx(mainBin);
  let lH = mainBin;
  while (lH > 0 && smooth[lH] > smooth[mainBin] * 0.5) lH--;
  let rH = mainBin;
  while (rH < bins - 1 && smooth[rH] > smooth[mainBin] * 0.5) rH++;
  const mainSd = Math.max(bw * 1.5, (((rH - lH) * 0.5) * bw) / Math.sqrt(2 * Math.LN2));

  if (peaks.length >= 2) {
    // Take the two tallest prominent scatter modes (naturally ignores sparser doublet bump at 2x Size B!)
    const byHeight = [...peaks].sort((a, b) => b.height - a.height).slice(0, 2);
    byHeight.sort((a, b) => a.bin - b.bin);
    const pLo = byHeight[0];
    const pHi = byHeight[1];
    let muLo = bx(pLo.bin);
    let muHi = bx(pHi.bin);

    // Estimate initial HWHM spreads
    let ll = pLo.bin;
    while (ll > 0 && smooth[ll] > smooth[pLo.bin] * 0.5) ll--;
    let sdLo = Math.max(bw * 1.2, ((pLo.bin - ll) * bw) / Math.sqrt(2 * Math.LN2));
    let rr = pHi.bin;
    while (rr < bins - 1 && smooth[rr] > smooth[pHi.bin] * 0.5) rr++;
    let sdHi = Math.max(bw * 1.2, ((rr - pHi.bin) * bw) / Math.sqrt(2 * Math.LN2));

    // Check valley depth between the two scatter peaks
    let valley = Math.min(pLo.height, pHi.height);
    let valleyBin = Math.floor(0.5 * (pLo.bin + pHi.bin));
    for (let j = pLo.bin + 1; j < pHi.bin; j++) {
      if (smooth[j] < valley) {
        valley = smooth[j];
        valleyBin = j;
      }
    }

    // Refine 2-component heteroscedastic Gaussian fit on singlet region [muLo - 3.5*sdLo, muHi + 3.5*sdHi]
    let wLo = 0.5;
    let wHi = 0.5;
    for (let it = 0; it < 15; it++) {
      const envLo = muLo - 3.5 * sdLo;
      const envHi = muHi + 3.5 * sdHi;
      let s0 = 0;
      let s1 = 0;
      let m0 = 0;
      let m1 = 0;
      const r0Arr = new Float64Array(bins);
      const r1Arr = new Float64Array(bins);
      for (let b = 0; b < bins; b++) {
        const cnt = hist[b];
        if (cnt <= 0) continue;
        const x = bx(b);
        if (x < envLo || x > envHi) continue;
        const g0 = wLo * gaussianPdf(x, muLo, sdLo);
        const g1 = wHi * gaussianPdf(x, muHi, sdHi);
        const tot = g0 + g1 + 1e-18;
        const r0 = (cnt * g0) / tot;
        const r1 = (cnt * g1) / tot;
        r0Arr[b] = r0;
        r1Arr[b] = r1;
        s0 += r0;
        s1 += r1;
        m0 += r0 * x;
        m1 += r1 * x;
      }
      if (s0 < 5 || s1 < 5) break;
      wLo = s0 / (s0 + s1);
      wHi = s1 / (s0 + s1);
      muLo = m0 / s0;
      muHi = m1 / s1;
      let v0 = 0;
      let v1 = 0;
      for (let b = 0; b < bins; b++) {
        if (hist[b] <= 0) continue;
        const x = bx(b);
        v0 += r0Arr[b] * (x - muLo) ** 2;
        v1 += r1Arr[b] * (x - muHi) ** 2;
      }
      sdLo = Math.max(bw, Math.sqrt(v0 / s0));
      sdHi = Math.max(bw, Math.sqrt(v1 / s1));
    }

    const fisher = (muHi - muLo) / Math.max(1e-6, sdLo + sdHi);
    const minClassFrac = Math.min(wLo, wHi);
    const deepValley = valley < Math.min(pLo.height, pHi.height) * 0.55;

    if (fisher >= 1.65 && muHi > muLo * 1.18 && minClassFrac >= 0.12 && deepValley) {
      // Bayes-optimal heteroscedastic decision boundary between muLo and muHi
      let splitPoint = bx(valleyBin);
      const gridN = 64;
      let bestDiff = Infinity;
      for (let g = 1; g < gridN; g++) {
        const x = muLo + (g / gridN) * (muHi - muLo);
        const d0 = wLo * gaussianPdf(x, muLo, sdLo);
        const d1 = wHi * gaussianPdf(x, muHi, sdHi);
        const diff = Math.abs(Math.log(d0 + 1e-30) - Math.log(d1 + 1e-30));
        if (diff < bestDiff) {
          bestDiff = diff;
          splitPoint = x;
        }
      }
      return {
        channelName,
        col,
        bimodal: true,
        fisher,
        splitPoint,
        loBound: muLo - 3.8 * sdLo,
        hiBound: muHi + 3.8 * sdHi,
        modeLo: muLo,
        sdLo,
        modeHi: muHi,
        sdHi,
      };
    }
  }

  return {
    channelName,
    col,
    bimodal: false,
    fisher: 0,
    splitPoint: mainMode,
    loBound: mainMode - 4.0 * mainSd,
    hiBound: mainMode + 4.0 * mainSd,
    modeLo: mainMode,
    sdLo: mainSd,
    modeHi: mainMode,
    sdHi: mainSd,
  };
}

/**
 * Multiplex Bead Assay Analysis (LEGENDplex / CBA):
 * Identifies bead analyte clusters across scatter (FSC/SSC) and log10(APC) classification intensity
 * via KDE bimodal scatter detection, scatter debris/aggregate exclusion, and globally optimal 1D DP
 * clustering with joint Gaussian NLL (kA, kB) allocation (or explicit panelLayout), computes PE
 * reporter median/gMFI/rCV (aligned with stats.ts on blank beads), and optionally interpolates 4PL
 * concentrations with LLOQ/ULOQ bounds and status flags.
 */
export function analyzeMultiplexBeads(
  dataset: FcsDataset,
  options: {
    apcChannel?: string;
    peChannel?: string;
    fscChannel?: string;
    sscChannel?: string;
    analyteCount?: number;
    analyteNames?: string[];
    panelLayout?: { beadACount: number; beadBCount: number };
    standardCurves?: Record<string, FourPLParams>;
    mask?: Uint8Array | null;
  } = {},
): DetailedBeadAssayResult {
  if (dataset.channels.length === 0) {
    throw new Error('Dataset has no channels for multiplex bead analysis');
  }
  const warnings: string[] = [];

  const isPureApc = (c: { name: string; stain: string }) => {
    const text = `${c.name} ${c.stain}`;
    if (APC_TANDEM_RE.test(text)) return false;
    return (
      /^APC(?:[-_\s]?[AHW])?$/i.test(c.name.trim()) ||
      /^APC(?:[-_\s]?[AHW])?$/i.test(c.stain.trim()) ||
      /\bapc\b/i.test(text)
    );
  };
  const isPurePe = (c: { name: string; stain: string }) => {
    const text = `${c.name} ${c.stain}`;
    if (PE_TANDEM_RE.test(text)) return false;
    return (
      /^PE(?:[-_\s]?[AHW])?$/i.test(c.name.trim()) ||
      /^PE(?:[-_\s]?[AHW])?$/i.test(c.stain.trim()) ||
      /\bpe\b/i.test(text)
    );
  };

  const apcName =
    options.apcChannel ??
    pickBestChannel(
      dataset.channels,
      (c) =>
        !APC_TANDEM_RE.test(`${c.name} ${c.stain}`) &&
        (/^APC(?:[-_\s]?[AHW])?$/i.test(c.name.trim()) ||
          /^APC(?:[-_\s]?[AHW])?$/i.test(c.stain.trim())),
    )?.name ??
    pickBestChannel(
      dataset.channels,
      (c) => /\bbead\b/i.test(`${c.name} ${c.stain}`) && isPureApc(c),
    )?.name ??
    pickBestChannel(dataset.channels, isPureApc)?.name ??
    pickBestChannel(
      dataset.channels,
      (c) => /\bbead\b/i.test(`${c.name} ${c.stain}`) && !APC_TANDEM_RE.test(`${c.name} ${c.stain}`),
    )?.name;

  const peName =
    options.peChannel ??
    pickBestChannel(
      dataset.channels,
      (c) =>
        !PE_TANDEM_RE.test(`${c.name} ${c.stain}`) &&
        (/^PE(?:[-_\s]?[AHW])?$/i.test(c.name.trim()) ||
          /^PE(?:[-_\s]?[AHW])?$/i.test(c.stain.trim())),
    )?.name ??
    pickBestChannel(
      dataset.channels,
      (c) => /\breporter\b/i.test(`${c.name} ${c.stain}`) && isPurePe(c),
    )?.name ??
    pickBestChannel(dataset.channels, isPurePe)?.name ??
    pickBestChannel(
      dataset.channels,
      (c) => /\breporter\b/i.test(`${c.name} ${c.stain}`) && !PE_TANDEM_RE.test(`${c.name} ${c.stain}`),
    )?.name;

  if (!apcName || !peName) {
    throw new Error(
      `Multiplex bead channels not found (detected APC=${apcName ?? 'none'}, PE=${peName ?? 'none'}; tandem dyes such as APC-Cy7/PE-Cy7 are excluded from auto-detection — specify apcChannel and peChannel explicitly).`,
    );
  }

  const fscName =
    options.fscChannel ??
    pickBestChannel(dataset.channels, (c) => /^(?:fsc|fs)(?:[-_\s]?[AHW])?$/i.test(c.name.trim()))
      ?.name ??
    dataset.channels.find((c) => /^fsc/i.test(c.name.trim()))?.name;
  const sscName =
    options.sscChannel ??
    pickBestChannel(dataset.channels, (c) => /^(?:ssc|ss)(?:[-_\s]?[AHW])?$/i.test(c.name.trim()))
      ?.name ??
    dataset.channels.find((c) => /^ssc/i.test(c.name.trim()))?.name;

  const apcIdx = resolveChannelIndex(dataset, apcName);
  const peIdx = resolveChannelIndex(dataset, peName);
  const fscIdx = fscName ? resolveChannelIndex(dataset, fscName) : -1;
  const sscIdx = sscName ? resolveChannelIndex(dataset, sscName) : -1;
  if (apcIdx < 0 || peIdx < 0) {
    throw new Error(`Multiplex bead channels not found (APC="${apcName}", PE="${peName}")`);
  }

  const apcCol = dataset.columns[apcIdx];
  const peCol = dataset.columns[peIdx];
  const fscCol = fscIdx >= 0 ? dataset.columns[fscIdx] : null;
  const sscCol = sscIdx >= 0 ? dataset.columns[sscIdx] : null;
  const mask = options.mask ?? null;

  const layoutTotal = options.panelLayout
    ? options.panelLayout.beadACount + options.panelLayout.beadBCount
    : undefined;
  const k = options.analyteCount ?? options.analyteNames?.length ?? layoutTotal ?? 6;
  if (!Number.isInteger(k) || k < 1) {
    throw new Error(`Invalid analyteCount (${k}): must be a positive integer`);
  }
  if (options.panelLayout) {
    const { beadACount, beadBCount } = options.panelLayout;
    if (
      !Number.isInteger(beadACount) ||
      !Number.isInteger(beadBCount) ||
      beadACount < 0 ||
      beadBCount < 0 ||
      beadACount + beadBCount !== k
    ) {
      throw new Error(
        `Invalid panelLayout ({ beadACount: ${beadACount}, beadBCount: ${beadBCount} }): counts must be non-negative integers summing to analyteCount (${k})`,
      );
    }
  }
  if (
    options.analyteCount === undefined &&
    (!options.analyteNames || options.analyteNames.length === 0) &&
    !options.panelLayout
  ) {
    warnings.push(
      `analyteCount was not specified; defaulting to ${k} analytes (pass options.analyteCount or options.analyteNames for panels with a different plex count).`,
    );
  }

  const rawIndices: number[] = [];
  for (let i = 0; i < dataset.eventCount; i++) {
    if (mask && mask[i] === 0) continue;
    const apc = apcCol[i];
    const pe = peCol[i];
    if (Number.isFinite(apc) && Number.isFinite(pe)) rawIndices.push(i);
  }
  if (rawIndices.length < k) {
    throw new Error(`Insufficient bead events (${rawIndices.length}) for ${k} analytes`);
  }
  if (!options.analyteNames || options.analyteNames.length === 0) {
    warnings.push(
      `No analyteNames provided; bead clusters are labeled neutrally as Bead_1..Bead_${k} (pass options.analyteNames to bind panel-specific analyte identities).`,
    );
  }

  // Analyze both FSC and SSC scatter axes to detect Size Class A/B bimodality and debris/aggregate bounds
  const fscAnalysis = fscCol
    ? analyzeScatterAxis(dataset.channels[fscIdx].name, fscCol, rawIndices)
    : null;
  const sscAnalysis = sscCol
    ? analyzeScatterAxis(dataset.channels[sscIdx].name, sscCol, rawIndices)
    : null;

  let splitAxis: ScatterAxisAnalysis | null = null;
  if (fscAnalysis?.bimodal && sscAnalysis?.bimodal) {
    splitAxis = sscAnalysis.fisher > fscAnalysis.fisher * 1.1 ? sscAnalysis : fscAnalysis;
  } else if (fscAnalysis?.bimodal) {
    splitAxis = fscAnalysis;
  } else if (sscAnalysis?.bimodal) {
    splitAxis = sscAnalysis;
  } else {
    splitAxis = fscAnalysis ?? sscAnalysis;
  }

  const use2DSizeSplit = Boolean(
    k >= 2 &&
      splitAxis?.bimodal &&
      (!options.panelLayout ||
        (options.panelLayout.beadACount > 0 && options.panelLayout.beadBCount > 0)),
  );

  // Filter obvious scatter debris (below bead envelope) and bead aggregates (above bead envelope)
  // when they represent a clear detached minority (< 30% of events) and keep non-finite scatter intact.
  let indices = rawIndices;
  if (splitAxis && Number.isFinite(splitAxis.loBound) && Number.isFinite(splitAxis.hiBound)) {
    const scCol = splitAxis.col;
    let outLo = 0;
    let outHi = 0;
    for (let i = 0; i < rawIndices.length; i++) {
      const sv = scCol[rawIndices[i]];
      if (!Number.isFinite(sv)) continue;
      if (sv < splitAxis.loBound) outLo++;
      else if (sv > splitAxis.hiBound) outHi++;
    }
    const outTot = outLo + outHi;
    if (outTot > 0 && outTot / rawIndices.length <= 0.30 && rawIndices.length - outTot >= k) {
      // Only filter when outliers are genuinely separated (avoid trimming normal Gaussian tails < 0.3%)
      if (outTot / rawIndices.length >= 0.005 || outTot >= 8) {
        indices = rawIndices.filter((ei) => {
          const sv = scCol[ei];
          if (!Number.isFinite(sv)) return true;
          return sv >= splitAxis!.loBound && sv <= splitAxis!.hiBound;
        });
        warnings.push(
          `Excluded ${outTot} scatter-outlier event(s) (${outLo} low-scatter debris, ${outHi} high-scatter aggregates) outside the ${splitAxis.channelName} bead singlet envelope.`,
        );
      }
    }
  }

  const n = indices.length;
  // Map APC to log10-like scale smoothly handling baseline-restored dimmest beads near 0
  const logApc = new Float64Array(n);
  let hasDimApc = false;
  for (let i = 0; i < n; i++) {
    const v = apcCol[indices[i]];
    if (v <= 1) hasDimApc = true;
  }
  for (let i = 0; i < n; i++) {
    const v = apcCol[indices[i]];
    logApc[i] = hasDimApc ? Math.asinh(v / 20) / Math.LN10 : Math.log10(Math.max(1, v));
  }

  const finalAssign = new Int32Array(n);
  const clusterSizeClass: Array<'A' | 'B'> = new Array(k).fill('A');
  let minClusterSeparation = Number.POSITIVE_INFINITY;

  const computeWithinClassMinSep = (
    vals: Float64Array,
    assign: Int32Array,
    order: readonly number[],
    centers: Float64Array,
  ): number => {
    if (order.length < 2) return Number.POSITIVE_INFINITY;
    const sds = new Float64Array(order.length);
    for (let r = 0; r < order.length; r++) {
      const cid = order[r];
      const mu = centers[cid];
      let sq = 0;
      let cnt = 0;
      for (let i = 0; i < vals.length; i++) {
        if (assign[i] === cid) {
          const d = vals[i] - mu;
          sq += d * d;
          cnt++;
        }
      }
      sds[r] = cnt > 1 ? Math.sqrt(sq / (cnt - 1)) : 0;
    }
    let minSep = Number.POSITIVE_INFINITY;
    for (let r = 0; r < order.length - 1; r++) {
      const gap = Math.abs(centers[order[r + 1]] - centers[order[r]]);
      const sep = gap / Math.max(1e-6, sds[r] + sds[r + 1]);
      if (sep < minSep) minSep = sep;
    }
    return minSep;
  };

  if (use2DSizeSplit && splitAxis) {
    const scCol = splitAxis.col;
    const idxA: number[] = [];
    const idxB: number[] = [];
    const idxUnknown: number[] = [];
    for (let i = 0; i < n; i++) {
      const v = scCol[indices[i]];
      if (!Number.isFinite(v)) {
        idxUnknown.push(i);
      } else if (v <= splitAxis.splitPoint) {
        idxA.push(i);
      } else {
        idxB.push(i);
      }
    }

    const logA = Float64Array.from(idxA, (i) => logApc[i]);
    const logB = Float64Array.from(idxB, (i) => logApc[i]);

    let kA: number;
    let kB: number;
    let bestKmA: ReturnType<typeof runOptimal1DKMeans>;
    let bestKmB: ReturnType<typeof runOptimal1DKMeans>;

    if (options.panelLayout) {
      kA = options.panelLayout.beadACount;
      kB = options.panelLayout.beadBCount;
      bestKmA = runOptimal1DKMeans(logA, kA);
      bestKmB = runOptimal1DKMeans(logB, kB);
    } else {
      // Joint Gaussian NLL model selection over ALL valid (kA, kB) splits with kA + kB = k.
      // Completely immune to A/B event-recovery imbalance (e.g. 51/49 or 60/40 tilt).
      const maxKA = Math.min(k - 1, Math.max(1, idxA.length));
      const minKA = Math.max(1, k - Math.max(1, idxB.length));
      kA = minKA;
      kB = k - kA;
      bestKmA = runOptimal1DKMeans(logA, kA);
      bestKmB = runOptimal1DKMeans(logB, kB);
      let bestJointNll = bestKmA.nll + bestKmB.nll;

      for (let tryKA = minKA + 1; tryKA <= maxKA; tryKA++) {
        const tryKB = k - tryKA;
        if (tryKB < 1) continue;
        const kmA = runOptimal1DKMeans(logA, tryKA);
        const kmB = runOptimal1DKMeans(logB, tryKB);
        const jointNll = kmA.nll + kmB.nll;
        if (jointNll < bestJointNll) {
          bestJointNll = jointNll;
          kA = tryKA;
          kB = tryKB;
          bestKmA = kmA;
          bestKmB = kmB;
        }
      }
    }

    const remapA = new Map<number, number>();
    bestKmA.order.forEach((rawC, rank) => remapA.set(rawC, rank));
    const remapB = new Map<number, number>();
    bestKmB.order.forEach((rawC, rank) => remapB.set(rawC, kA + rank));

    const allCenters = new Float64Array(k);
    for (let r = 0; r < bestKmA.order.length; r++) {
      allCenters[r] = bestKmA.centers[bestKmA.order[r]];
      clusterSizeClass[r] = 'A';
    }
    for (let r = 0; r < bestKmB.order.length; r++) {
      allCenters[kA + r] = bestKmB.centers[bestKmB.order[r]];
      clusterSizeClass[kA + r] = 'B';
    }

    for (let u = 0; u < idxA.length; u++) {
      finalAssign[idxA[u]] = remapA.get(bestKmA.assign[u]) ?? 0;
    }
    for (let u = 0; u < idxB.length; u++) {
      finalAssign[idxB[u]] = remapB.get(bestKmB.assign[u]) ?? kA;
    }
    for (const i of idxUnknown) {
      const v = logApc[i];
      let best = 0;
      let bestD = Infinity;
      for (let c = 0; c < k; c++) {
        const d = Math.abs(v - allCenters[c]);
        if (d < bestD) {
          bestD = d;
          best = c;
        }
      }
      finalAssign[i] = best;
    }

    const sepA = computeWithinClassMinSep(logA, bestKmA.assign, bestKmA.order, bestKmA.centers);
    const sepB = computeWithinClassMinSep(logB, bestKmB.assign, bestKmB.order, bestKmB.centers);
    minClusterSeparation = Math.min(sepA, sepB);
  } else {
    const km = runOptimal1DKMeans(logApc, k);
    const remap = new Map<number, number>();
    km.order.forEach((rawC, rank) => remap.set(rawC, rank));
    for (let i = 0; i < n; i++) {
      finalAssign[i] = remap.get(km.assign[i]) ?? 0;
    }
    // Single-size panel (e.g. BD CBA): uniform sizeClass 'A' (never randomly split into A/B!)
    for (let r = 0; r < k; r++) clusterSizeClass[r] = 'A';
    minClusterSeparation = computeWithinClassMinSep(logApc, km.assign, km.order, km.centers);
  }

  if (Number.isFinite(minClusterSeparation) && minClusterSeparation < 1.5) {
    warnings.push(
      `Low APC cluster separation detected (min Fisher separation=${minClusterSeparation.toFixed(2)} < 1.5); verify analyteCount, panelLayout, or gating for overlapping/merged bead populations.`,
    );
  }

  const analytes: BeadAnalyteResult[] = Array.from({ length: k }, (_, rank) => {
    const apcVals: number[] = [];
    const logApcVals: number[] = [];
    const peVals: number[] = [];
    let logPeSum = 0;
    let posPeCount = 0;
    let nonPosPeCount = 0;
    for (let i = 0; i < n; i++) {
      if (finalAssign[i] !== rank) continue;
      const e = indices[i];
      apcVals.push(apcCol[e]);
      logApcVals.push(logApc[i]);
      const pe = peCol[e];
      peVals.push(pe);
      if (pe > 0) {
        logPeSum += Math.log(pe);
        posPeCount++;
      } else {
        nonPosPeCount++;
      }
    }
    apcVals.sort((a, b) => a - b);
    peVals.sort((a, b) => a - b);

    const cnt = peVals.length;
    const apcMedian = cnt > 0 ? medianSorted(apcVals) : Number.NaN;
    const peMedian = cnt > 0 ? medianSorted(peVals) : Number.NaN;

    // Align blank/negative PE statistics with stats.ts (R10-P1-8):
    // - All-negative or non-positive-median blank beads (>=10% non-positive or peMedian <= 0)
    //   return NaN for peGMFI and peRCV rather than positive-truncated bias or fake 0%.
    // - Bright positive beads with rare (<10%) negative baseline-restored outliers retain
    //   positive-only peGMFI with an explicit warning.
    const nonPosFrac = cnt > 0 ? nonPosPeCount / cnt : 1;
    const peGMFI =
      cnt > 0 && posPeCount > 0 && peMedian > 1e-9 && nonPosFrac < 0.10
        ? Math.exp(logPeSum / posPeCount)
        : Number.NaN;

    const absDevs = peVals.map((v) => Math.abs(v - peMedian)).sort((a, b) => a - b);
    const rSD = cnt > 1 ? 1.4826 * medianSorted(absDevs) : Number.NaN;
    const peRCV =
      cnt > 1 && Number.isFinite(rSD) && Number.isFinite(peMedian) && peMedian > 1e-9
        ? (rSD / peMedian) * 100
        : Number.NaN;

    const sizeClass: 'A' | 'B' = clusterSizeClass[rank];
    const name = options.analyteNames?.[rank] ?? `Bead_${rank + 1}`;
    const curve = options.standardCurves?.[name];
    let concentration: number | undefined;
    let concentrationStatus: FourPLInterpolationStatus | undefined;
    if (curve) {
      const interp = interpolate4PLWithStatus(peMedian, curve);
      concentrationStatus = interp.status;
      if (interp.concentration !== undefined) {
        concentration = formatConcentration(interp.concentration);
      } else {
        warnings.push(
          `Analyte ${name} PE median (${Number.isFinite(peMedian) ? peMedian.toFixed(1) : 'NaN'}) could not be interpolated on 4PL standard curve (status=${interp.status}).`,
        );
      }
    }

    // Check APC cluster dispersion for merged-cluster QC warning
    if (cnt > 2) {
      let laMean = 0;
      for (let i = 0; i < logApcVals.length; i++) laMean += logApcVals[i];
      laMean /= logApcVals.length;
      let laVar = 0;
      for (let i = 0; i < logApcVals.length; i++) laVar += (logApcVals[i] - laMean) ** 2;
      const laSd = Math.sqrt(laVar / (logApcVals.length - 1));
      if (laSd > 0.25) {
        warnings.push(
          `Bead cluster ${name} has wide APC dispersion (log10 SD=${laSd.toFixed(2)}); two or more bead populations may have been merged.`,
        );
      }
    }

    if (cnt === 0) {
      warnings.push(`Bead cluster ${name} has 0 assigned events.`);
    } else if (cnt < 20) {
      warnings.push(`Bead cluster ${name} has only ${cnt} events (< 20 recommended for robust MFI).`);
    } else if (nonPosPeCount > 0) {
      if (Number.isFinite(peGMFI)) {
        warnings.push(
          `Bead cluster ${name} contains ${nonPosPeCount} non-positive PE event(s); peGMFI computed over ${posPeCount} positive event(s).`,
        );
      } else {
        warnings.push(
          `Bead cluster ${name} has ${nonPosPeCount}/${cnt} non-positive PE event(s) (median=${peMedian.toFixed(1)}); peGMFI/peRCV reported as NaN (blank or below background).`,
        );
      }
    }

    return {
      id: `bead_${rank + 1}`,
      name,
      sizeClass,
      count: cnt,
      apcMedian: Number.isFinite(apcMedian) ? Number(apcMedian.toFixed(1)) : Number.NaN,
      peMedian: Number.isFinite(peMedian) ? Number(peMedian.toFixed(1)) : Number.NaN,
      peGMFI: Number.isFinite(peGMFI) ? Number(peGMFI.toFixed(1)) : Number.NaN,
      peRCV: Number.isFinite(peRCV) ? Number(peRCV.toFixed(2)) : Number.NaN,
      concentration,
      ...(concentrationStatus ? { concentrationStatus } : {}),
    };
  });

  return {
    apcChannel: dataset.channels[apcIdx].name,
    peChannel: dataset.channels[peIdx].name,
    totalEvents: n,
    analytes,
    warnings,
    use2DSizeSplit,
    ...(Number.isFinite(minClusterSeparation)
      ? { minClusterSeparation: Number(minClusterSeparation.toFixed(3)) }
      : {}),
  };
}
