import { resolveChannelIndex } from './gating.js';
import type {
  BeadAnalyteResult,
  BeadAssayResult,
  CellCycleResult,
  FcsDataset,
  FourPLParams,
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

function sPhasePdf(x: number, mu1: number, mu2: number, sd: number): number {
  const span = Math.max(1e-6, mu2 - mu1);
  const denom = Math.max(1e-9, Math.SQRT2 * sd);
  return Math.max(0, 0.5 * (erf((x - mu1) / denom) - erf((x - mu2) / denom)) / span);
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
};

const DNA_CHANNEL_NAME_RE =
  /^(?:PI|DAPI|DNA[-_\s]?(?:PI|DAPI|1|2)?|7-?AAD|DRAQ5|DRAQ7|HOECHST\d*|FXCYCLE|VYBRANT|SYTOX)(?:[-_\s]?[AHW])?$/i;
const DNA_CHANNEL_STAIN_RE =
  /\b(?:dna|propidium|dapi|hoechst|draq5|draq7|fxcycle|7-?aad|vybrant)\b/i;

const PROLIF_DYE_RE =
  /\b(?:cfse|ctv|ctfr|cty|celltrace|cpd|efluor|pkh26|pkh67|violet\s*prolif)\b/i;
const PROLIF_NAME_RE = /^(?:cfse|ctv|ctfr|cty|celltrace)(?:[-_\s]?[AHW])?$/i;

/**
 * Cell-Cycle DNA Content Modeling (Watson Pragmatic / Dean-Jett-Fox Gaussian + broadened S-phase).
 * Automatically locates 2N (G0/G1) and 4N (G2/M) peaks and fits mixture proportions via EM.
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
  const dnaName =
    options.dnaChannel ??
    dataset.channels.find(
      (c) =>
        !c.isScatterOrTime &&
        (DNA_CHANNEL_NAME_RE.test(c.name.trim()) || DNA_CHANNEL_STAIN_RE.test(c.stain)),
    )?.name;

  if (!dnaName) {
    throw new Error(
      'No DNA content channel (PI, DAPI, 7-AAD, Hoechst, DRAQ5) detected in dataset; specify options.dnaChannel explicitly.',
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

  let maskedTotal = 0;
  const vals: number[] = [];
  for (let i = 0; i < dataset.eventCount; i++) {
    if (mask && mask[i] === 0) continue;
    maskedTotal++;
    const v = col[i];
    if (Number.isFinite(v) && v > 0) vals.push(v);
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

  vals.sort((a, b) => a - b);
  const q005 = vals[Math.floor(0.005 * (n - 1))];
  const q50 = vals[Math.floor(0.50 * (n - 1))];
  const q75 = vals[Math.floor(0.75 * (n - 1))];
  const q95 = vals[Math.floor(0.95 * (n - 1))];
  const q995 = vals[Math.floor(0.995 * (n - 1))];
  const xMin = q005;
  // Robustify upper histogram bound so rare polyploid/aggregate tails do not compress the 2N-4N range
  const xMax =
    q995 > q95 * 2.2 && q95 > q50 * 0.5
      ? Math.min(q995, Math.max(q95 * 1.45, q75 * 2.5))
      : q995;
  const bins = 180;

  // Constant or zero-spread DNA signal: single diploid G0/G1 population (100% G0/G1, 0% S, 0% G2/M)
  if (xMax - xMin <= 1e-6 * Math.max(1, Math.abs(xMin))) {
    const mu1 = vals[Math.floor(n / 2)];
    const mu2 = 2 * mu1;
    warnings.push('DNA signal has zero spread (constant intensity); S-phase and G2/M cannot be resolved.');
    const fitCurve = [
      {
        x: Number(mu1.toFixed(1)),
        observed: n,
        fitted: n,
        g0g1: n,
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
      g0g1Mean: Number(mu1.toFixed(2)),
      g0g1Sd: 0,
      g2mMean: Number(mu2.toFixed(2)),
      g2mSd: 0,
      g2g1Ratio: 2,
      cvG1: 0,
      cvG2M: 0,
      fitCurve,
      rSquared: 1,
      rmsError: 0,
      excludedEvents,
      explainedEventFraction: maskedTotal > 0 ? Number((n / maskedTotal).toFixed(4)) : 1,
      fitQuality: 'poor',
      warnings,
    };
  }

  const binWidth = Math.max(1e-6, (xMax - xMin) / bins);
  const hist = new Float64Array(bins);
  let histTotal = 0;
  for (let i = 0; i < n; i++) {
    const v = vals[i];
    if (v < xMin || v > xMax) continue;
    const b = Math.max(0, Math.min(bins - 1, Math.floor((v - xMin) / binWidth)));
    hist[b]++;
    histTotal++;
  }
  const effectiveHistN = Math.max(1, histTotal);

  // Smooth histogram for peak detection
  const smooth = new Float64Array(bins);
  for (let i = 0; i < bins; i++) {
    let acc = 0;
    let wSum = 0;
    for (let k = -4; k <= 4; k++) {
      const idx = Math.max(0, Math.min(bins - 1, i + k));
      const w = Math.exp(-0.5 * (k / 1.8) ** 2);
      acc += hist[idx] * w;
      wSum += w;
    }
    smooth[i] = acc / wSum;
  }

  const binCenter = (b: number) => xMin + (b + 0.5) * binWidth;

  // Locate G0/G1 peak while rejecting low-intensity sub-G1 debris spikes near zero
  const searchEnd = Math.floor(bins * 0.72);
  let globalMaxSmooth = 0;
  for (let i = 2; i < searchEnd; i++) {
    if (smooth[i] > globalMaxSmooth) globalMaxSmooth = smooth[i];
  }

  const candidatePeaks: number[] = [];
  for (let i = 2; i < searchEnd - 1; i++) {
    if (
      smooth[i] >= smooth[i - 1] &&
      smooth[i] >= smooth[i + 1] &&
      smooth[i] >= globalMaxSmooth * 0.08
    ) {
      candidatePeaks.push(i);
    }
  }
  if (candidatePeaks.length === 0) {
    let bestB = 2;
    let bestV = -1;
    for (let i = 2; i < Math.floor(bins * 0.65); i++) {
      if (smooth[i] > bestV) {
        bestV = smooth[i];
        bestB = i;
      }
    }
    candidatePeaks.push(bestB);
  }

  const diploidMassForBin = (b: number): number => {
    const mu = binCenter(b);
    const lo = mu * 0.65;
    const hi = mu * 2.45;
    let mass = 0;
    for (let j = 0; j < bins; j++) {
      const c = binCenter(j);
      if (c >= lo && c <= hi) mass += hist[j];
    }
    return mass / effectiveHistN;
  };

  // Prefer peaks above sub-G1 debris floor (q75 * 0.22) whenever they explain substantially more diploid mass
  const debrisFloor = Math.min(q75 * 0.22, xMax * 0.14);
  const nonDebrisPeaks = candidatePeaks.filter((b) => binCenter(b) >= debrisFloor);
  let g1Bin = candidatePeaks[0];
  let bestPeakScore = -1;
  const pool = nonDebrisPeaks.length > 0 ? nonDebrisPeaks : candidatePeaks;
  for (const b of pool) {
    const dMass = diploidMassForBin(b);
    const relH = globalMaxSmooth > 0 ? smooth[b] / globalMaxSmooth : 0;
    const score = dMass * (0.55 + 0.45 * relH);
    if (score > bestPeakScore) {
      bestPeakScore = score;
      g1Bin = b;
    }
  }
  const g1PeakVal = smooth[g1Bin];
  let mu1 = binCenter(g1Bin);

  // Estimate initial sd1 from left half-width at half-maximum (uncontaminated by S-phase)
  let leftHalf = g1Bin;
  while (leftHalf > 0 && smooth[leftHalf] > g1PeakVal * 0.5) leftHalf--;
  let sd1 = Math.max(binWidth * 1.5, ((g1Bin - leftHalf) * binWidth) / Math.sqrt(2 * Math.LN2));

  // Locate G2/M peak near 2 * mu1 (in [1.7 * mu1, 2.3 * mu1])
  const loG2 = Math.max(g1Bin + 5, Math.floor((1.7 * mu1 - xMin) / binWidth));
  const hiG2 = Math.min(bins - 2, Math.ceil((2.3 * mu1 - xMin) / binWidth));
  let g2Bin = Math.min(bins - 2, Math.max(loG2, Math.round((2 * mu1 - xMin) / binWidth)));
  let g2PeakVal = -1;
  for (let i = loG2; i <= hiG2; i++) {
    if (smooth[i] > g2PeakVal) {
      g2PeakVal = smooth[i];
      g2Bin = i;
    }
  }
  let mu2 = Math.max(1.75 * mu1, Math.min(2.25 * mu1, binCenter(g2Bin)));
  let rightHalf = g2Bin;
  while (rightHalf < bins - 1 && smooth[rightHalf] > g2PeakVal * 0.5) rightHalf++;
  let sd2 = Math.max(
    sd1 * 1.1,
    ((rightHalf - g2Bin) * binWidth) / Math.sqrt(2 * Math.LN2),
  );

  // 3-component EM on diploid-window binned DNA histogram (excludes far sub-G1 debris & polyploid aggregates)
  const emLoX = Math.max(xMin, mu1 * 0.45);
  const emHiX = Math.min(xMax, mu1 * 2.65);
  let emHistTotal = 0;
  for (let b = 0; b < bins; b++) {
    const x = binCenter(b);
    if (x >= emLoX && x <= emHiX) emHistTotal += hist[b];
  }
  const useEmWindow = emHistTotal >= Math.max(20, effectiveHistN * 0.35);
  const fitScaleN = useEmWindow ? emHistTotal : effectiveHistN;

  let w1 = 0.55;
  let wS = 0.25;
  let w2 = 0.20;

  for (let iter = 0; iter < 40; iter++) {
    let sum1 = 0;
    let sumS = 0;
    let sum2 = 0;
    let numMu1 = 0;
    let numVar1 = 0;
    let numMu2 = 0;
    let numVar2 = 0;
    const sSd = 0.5 * (sd1 + sd2);

    for (let b = 0; b < bins; b++) {
      const count = hist[b];
      if (count <= 0) continue;
      const x = binCenter(b);
      if (useEmWindow && (x < emLoX || x > emHiX)) continue;
      const p1 = w1 * gaussianPdf(x, mu1, sd1);
      const pS = wS * sPhasePdf(x, mu1, mu2, sSd);
      const p2 = w2 * gaussianPdf(x, mu2, sd2);
      const tot = p1 + pS + p2 + 1e-18;

      const r1 = (count * p1) / tot;
      const rS = (count * pS) / tot;
      const r2 = (count * p2) / tot;

      sum1 += r1;
      sumS += rS;
      sum2 += r2;
      numMu1 += r1 * x;
      numMu2 += r2 * x;
    }

    const total = sum1 + sumS + sum2 + 1e-12;
    w1 = sum1 / total;
    wS = sumS / total;
    w2 = sum2 / total;

    if (sum1 > 10) mu1 = numMu1 / sum1;
    if (sum2 > 10) {
      const candidateMu2 = numMu2 / sum2;
      // Keep G2/M physically anchored near diploid doubling ratio [1.75, 2.25]
      mu2 = Math.max(1.75 * mu1, Math.min(2.25 * mu1, candidateMu2));
    } else {
      mu2 = Math.max(1.75 * mu1, Math.min(2.25 * mu1, mu2));
    }

    for (let b = 0; b < bins; b++) {
      const count = hist[b];
      if (count <= 0) continue;
      const x = binCenter(b);
      if (useEmWindow && (x < emLoX || x > emHiX)) continue;
      const p1 = w1 * gaussianPdf(x, mu1, sd1);
      const pS = wS * sPhasePdf(x, mu1, mu2, sSd);
      const p2 = w2 * gaussianPdf(x, mu2, sd2);
      const tot = p1 + pS + p2 + 1e-18;
      numVar1 += ((count * p1) / tot) * (x - mu1) ** 2;
      numVar2 += ((count * p2) / tot) * (x - mu2) ** 2;
    }
    if (sum1 > 10) sd1 = Math.max(mu1 * 0.02, Math.min(mu1 * 0.2, Math.sqrt(numVar1 / sum1)));
    if (sum2 > 10) {
      sd2 = Math.max(mu2 * 0.02, Math.min(mu2 * 0.2, Math.sqrt(numVar2 / sum2)));
    } else {
      sd2 = Math.max(sd1, sd2);
    }
  }

  const sSdFinal = 0.5 * (sd1 + sd2);
  const fitCurve = Array.from({ length: bins }, (_, b) => {
    const x = binCenter(b);
    const scale = fitScaleN * binWidth;
    const g0g1 = w1 * gaussianPdf(x, mu1, sd1) * scale;
    const s = wS * sPhasePdf(x, mu1, mu2, sSdFinal) * scale;
    const g2m = w2 * gaussianPdf(x, mu2, sd2) * scale;
    const fitted = g0g1 + s + g2m;
    return {
      x: Number(x.toFixed(1)),
      observed: hist[b],
      fitted: Number(fitted.toFixed(3)),
      g0g1: Number(g0g1.toFixed(3)),
      s: Number(s.toFixed(3)),
      g2m: Number(g2m.toFixed(3)),
    };
  });

  // Compute R^2 and RMSE on 45 aggregated bins (groups of 4 fine bins) to prevent fine-bin Poisson shot noise from distorting fit quality
  const coarseGroup = 4;
  const coarseBins = Math.floor(bins / coarseGroup);
  const cObs = new Float64Array(coarseBins);
  const cFit = new Float64Array(coarseBins);
  let cMean = 0;
  for (let cb = 0; cb < coarseBins; cb++) {
    let oSum = 0;
    let fSum = 0;
    for (let k = 0; k < coarseGroup; k++) {
      const idx = cb * coarseGroup + k;
      oSum += fitCurve[idx].observed;
      fSum += fitCurve[idx].fitted;
    }
    cObs[cb] = oSum;
    cFit[cb] = fSum;
    cMean += oSum;
  }
  cMean /= Math.max(1, coarseBins);
  let sse = 0;
  let sst = 0;
  for (let cb = 0; cb < coarseBins; cb++) {
    sse += (cObs[cb] - cFit[cb]) ** 2;
    sst += (cObs[cb] - cMean) ** 2;
  }

  const rSquared = sst > 1e-12 ? Math.max(-1, Math.min(1, 1 - sse / sst)) : 0;
  const rmsError = Math.sqrt(sse / Math.max(1, coarseBins));
  const loDomain = mu1 - 3.5 * sd1;
  const hiDomain = mu2 + 3.5 * sd2;
  let inDomain = 0;
  for (let i = 0; i < n; i++) {
    if (vals[i] >= loDomain && vals[i] <= hiDomain) inDomain++;
  }
  const explainedEventFraction = maskedTotal > 0 ? inDomain / maskedTotal : 0;

  const g2g1Ratio = mu2 / Math.max(1e-6, mu1);
  const cvG1 = (sd1 / Math.max(1e-6, mu1)) * 100;
  const cvG2M = (sd2 / Math.max(1e-6, mu2)) * 100;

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
  if (g2g1Ratio < 1.8 || g2g1Ratio > 2.2) {
    warnings.push(
      `Fitted G2/G1 peak ratio (${g2g1Ratio.toFixed(2)}) deviates from expected diploid 2.0 ratio.`,
    );
  }
  if (cvG1 > 12) {
    warnings.push(`Elevated G0/G1 CV (${cvG1.toFixed(1)}%) indicates broad staining or doublet contamination.`);
  }

  const fitQuality: AssayFitDiagnostics['fitQuality'] =
    rSquared < 0.4 || explainedEventFraction < 0.5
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
 * Fits geometric halving peaks (G0..Gn) in log2 intensity space via constrained Gaussian EM
 * and computes Division Index, Proliferation Index, and % Divided (Roederer 2011).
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
  const dyeName =
    options.dyeChannel ??
    dataset.channels.find(
      (c) =>
        !c.isScatterOrTime &&
        (PROLIF_NAME_RE.test(c.name.trim()) || PROLIF_DYE_RE.test(`${c.name} ${c.stain}`)),
    )?.name;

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

  let maskedTotal = 0;
  const log2Vals: number[] = [];
  for (let i = 0; i < dataset.eventCount; i++) {
    if (mask && mask[i] === 0) continue;
    maskedTotal++;
    const v = col[i];
    if (Number.isFinite(v) && v > 1) log2Vals.push(Math.log2(v));
  }
  const n = log2Vals.length;
  const excludedEvents = maskedTotal - n;
  if (n < 20) {
    throw new Error(`Insufficient positive events (${n}) for proliferation analysis`);
  }
  if (maskedTotal > 0 && excludedEvents / maskedTotal > 0.05) {
    warnings.push(
      `${excludedEvents} of ${maskedTotal} events (${((excludedEvents / maskedTotal) * 100).toFixed(1)}%) were <= 1 or non-finite and excluded from log2 dye-dilution modeling.`,
    );
  }

  log2Vals.sort((a, b) => a - b);
  const minL = log2Vals[Math.floor(0.002 * (n - 1))];
  const maxL = log2Vals[Math.floor(0.998 * (n - 1))];

  // Build physical-scale 1D KDE on log2 intensity axis (sigma ≈ 0.09 log2 units) so narrow
  // undivided distributions do not fracture into intra-peak Poisson ripples.
  const bins = 200;
  const bw = Math.max(1e-4, (maxL - minL) / bins);
  const hist = new Float64Array(bins);
  for (let i = 0; i < n; i++) {
    const b = Math.max(0, Math.min(bins - 1, Math.floor((log2Vals[i] - minL) / bw)));
    hist[b]++;
  }
  const kdeSigmaBins = Math.max(2.2, Math.min(24, 0.09 / bw));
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

  const maxKde = Math.max(...kde);
  const peakWin = Math.max(2, Math.min(Math.floor(bins / 4), Math.round(0.22 / bw)));
  const isLocalPeak = (i: number): boolean => {
    if (kde[i] < maxKde * 0.12) return false;
    const lo = Math.max(0, i - peakWin);
    const hi = Math.min(bins - 1, i + peakWin);
    for (let j = lo; j <= hi; j++) {
      if (kde[j] > kde[i]) return false;
    }
    return true;
  };

  let g0Bin = Math.floor(bins * 0.9);
  let initMu0: number;
  let rightEdgeSaturated = false;
  if (options.undividedPeak && options.undividedPeak > 0) {
    initMu0 = Math.log2(options.undividedPeak);
    g0Bin = Math.max(0, Math.min(bins - 1, Math.round((initMu0 - minL) / bw)));
  } else {
    // Check for right-edge DAC saturation (e.g., 18-bit 262,143 ceiling) before scanning interior peaks
    const topEdgeCount = hist[bins - 1] + hist[bins - 2];
    const topEdgeFrac = topEdgeCount / n;
    const nearChannelCeiling =
      Number.isFinite(ch.range) && ch.range > 0 && Math.pow(2, maxL) >= ch.range * 0.92;
    if (
      (topEdgeFrac >= 0.03 || (nearChannelCeiling && topEdgeFrac >= 0.015)) &&
      kde[bins - 1] >= maxKde * 0.2
    ) {
      rightEdgeSaturated = true;
    }

    // Find rightmost prominent local peak (including DAC-saturated boundary bins bins-1..bins-2)
    let found = false;
    const startBin = rightEdgeSaturated ? bins - 1 : bins - 3;
    for (let i = startBin; i >= 2; i--) {
      if (isLocalPeak(i)) {
        g0Bin = i;
        found = true;
        break;
      }
    }
    if (!found) {
      let bestVal = -1;
      for (let i = 0; i < bins; i++) {
        if (kde[i] > bestVal) {
          bestVal = kde[i];
          g0Bin = i;
        }
      }
    }
    initMu0 = minL + (g0Bin + 0.5) * bw;
    if (rightEdgeSaturated && g0Bin >= bins - 3) {
      warnings.push(
        `G0 undivided peak appears DAC-saturated at the upper intensity boundary (${Math.round(Math.pow(2, initMu0))}); proliferation metrics may be affected by right-edge clipping.`,
      );
    }
  }

  // Estimate initial sigma from right half-width at half-maximum of G0 peak (uncontaminated by divided peaks)
  let rightHalf = g0Bin;
  while (rightHalf < bins - 1 && kde[rightHalf] > kde[g0Bin] * 0.5) rightHalf++;
  const hwhmSigma = ((rightHalf - g0Bin) * bw) / Math.sqrt(2 * Math.LN2);
  let sigma = Math.max(0.10, Math.min(0.40, Number.isFinite(hwhmSigma) && hwhmSigma > 0 ? hwhmSigma : 0.22));

  // Detect unimodal 100% undivided sample before running multi-generation EM (prevents G0 drift into G1/G2)
  let meanL = 0;
  for (let i = 0; i < n; i++) meanL += log2Vals[i];
  meanL /= n;
  let varL = 0;
  for (let i = 0; i < n; i++) varL += (log2Vals[i] - meanL) ** 2;
  const sdL = Math.sqrt(varL / Math.max(1, n - 1));

  // Count distinct prominent local peaks separated by >= 0.65 log2 units (including right-edge saturated G0)
  const peakLocs: number[] = [];
  for (let i = bins - 1; i >= 2; i--) {
    if (i >= bins - 2 && !rightEdgeSaturated) continue;
    if (isLocalPeak(i)) {
      const loc = minL + (i + 0.5) * bw;
      if (peakLocs.every((p) => Math.abs(p - loc) >= 0.65)) {
        peakLocs.push(loc);
      }
    }
  }
  let belowHalfDiv = 0;
  for (let i = 0; i < n; i++) {
    if (log2Vals[i] < initMu0 - 0.65) belowHalfDiv++;
  }
  const leftTailFrac = belowHalfDiv / n;

  // Evaluate single-Gaussian R^2 on 40 aggregated bins (5 fine bins each) to suppress Poisson shot noise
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
  let sseBroadSingle = 0;
  const singleSd = Math.max(0.08, Math.min(0.45, sdL));
  const broadSd = Math.max(0.08, sdL);
  for (let cb = 0; cb < coarseBins; cb++) {
    let pred1 = 0;
    let predBroad = 0;
    for (let k = 0; k < coarseGroup; k++) {
      const x = minL + (cb * coarseGroup + k + 0.5) * bw;
      pred1 += n * bw * gaussianPdf(x, meanL, singleSd);
      predBroad += n * bw * gaussianPdf(x, meanL, broadSd);
    }
    sseSingle += (cObs[cb] - pred1) ** 2;
    sseBroadSingle += (cObs[cb] - predBroad) ** 2;
    sst += (cObs[cb] - cMean) ** 2;
  }
  const r2Single = sst > 1e-12 ? 1 - sseSingle / sst : 1;
  const r2BroadSingle = sst > 1e-12 ? 1 - sseBroadSingle / sst : 1;
  const isUnimodalUndivided =
    !options.undividedPeak &&
    peakLocs.length <= 1 &&
    leftTailFrac < 0.05 &&
    sdL < 0.45 &&
    r2Single >= 0.85;

  // Guard unstained/negative or broad featureless single-peak controls from falsely reporting "good" proliferation
  const isLikelyUnstainedSinglePeak =
    !options.undividedPeak &&
    !isUnimodalUndivided &&
    peakLocs.length <= 1 &&
    ((Math.pow(2, initMu0) < 3500 && (!Number.isFinite(ch.range) || ch.range >= 16384)) ||
      r2BroadSingle >= 0.85);

  let mu0 = isUnimodalUndivided || isLikelyUnstainedSinglePeak ? meanL : initMu0;
  const maxGen =
    options.maxGenerations ??
    Math.max(4, Math.min(8, Math.ceil(mu0 - minL) + 1));
  const K = maxGen; // generations 0 .. K-1
  const weights = new Float64Array(K);

  if (isUnimodalUndivided) {
    // Anchor undivided single-peak population strictly at G0 so EM cannot hallucinate divisions
    sigma = singleSd;
    weights[0] = Math.max(0.95, 1 - leftTailFrac);
    if (K > 1) {
      weights[1] = 1 - weights[0];
    }
    warnings.push(
      'Single undivided dye peak detected (no secondary halving generations); population appears undivided (~100% G0).',
    );
  } else if (isLikelyUnstainedSinglePeak) {
    sigma = Math.max(0.10, Math.min(0.45, sdL));
    weights[0] = 1;
    warnings.push(
      'No distinct secondary dye-dilution halving peaks detected (single broad or low-intensity unstained/negative control distribution); proliferation fit cannot be confirmed.',
    );
  } else {
    // Initialize generation weights from local KDE densities at mu0 - g (with small floor)
    let initSum = 0;
    for (let g = 0; g < K; g++) {
      const b = Math.round((mu0 - g - minL) / bw);
      const localDens = b >= 0 && b < bins ? kde[b] : 0;
      weights[g] = Math.max(maxKde * 0.01, localDens);
      initSum += weights[g];
    }
    if (initSum > 0) {
      for (let g = 0; g < K; g++) weights[g] /= initSum;
    } else {
      weights.fill(1 / K);
    }

    // Constrained EM in log2 space: peak_g = mu0 - g, shared sigma, anchored mu0 within ±0.25 of detected G0
    const mu0Lo = initMu0 - 0.25;
    const mu0Hi = initMu0 + 0.25;
    for (let iter = 0; iter < 50; iter++) {
      const compSums = new Float64Array(K);
      let mu0ShiftNum = 0;
      let varNum = 0;

      for (let b = 0; b < bins; b++) {
        const count = hist[b];
        if (count <= 0) continue;
        const x = minL + (b + 0.5) * bw;
        let tot = 1e-18;
        const probs = new Float64Array(K);
        for (let g = 0; g < K; g++) {
          const p = weights[g] * gaussianPdf(x, mu0 - g, sigma);
          probs[g] = p;
          tot += p;
        }
        for (let g = 0; g < K; g++) {
          const r = (count * probs[g]) / tot;
          compSums[g] += r;
          mu0ShiftNum += r * (x + g);
          varNum += r * (x - (mu0 - g)) ** 2;
        }
      }

      let sumW = 0;
      for (let g = 0; g < K; g++) sumW += compSums[g];
      if (sumW <= 0) break;
      for (let g = 0; g < K; g++) weights[g] = compSums[g] / sumW;

      if (!options.undividedPeak) {
        mu0 = Math.max(mu0Lo, Math.min(mu0Hi, mu0ShiftNum / sumW));
      }
      sigma = Math.max(0.08, Math.min(0.45, Math.sqrt(varNum / sumW)));
    }
  }

  // Evaluate goodness-of-fit (R^2, RMSE) on the 40 aggregated coarse log2 bins
  let sse = 0;
  for (let cb = 0; cb < coarseBins; cb++) {
    let pred = 0;
    for (let k = 0; k < coarseGroup; k++) {
      const x = minL + (cb * coarseGroup + k + 0.5) * bw;
      for (let g = 0; g < K; g++) {
        pred += weights[g] * gaussianPdf(x, mu0 - g, sigma) * n * bw;
      }
    }
    sse += (cObs[cb] - pred) ** 2;
  }
  const rSquared = sst > 1e-12 ? Math.max(-1, Math.min(1, 1 - sse / sst)) : 1;
  const rmsError = Math.sqrt(sse / Math.max(1, coarseBins));
  const loDomain = mu0 - (K - 1) - 3 * sigma;
  const hiDomain = mu0 + 3 * sigma;
  let inDomain = 0;
  for (let i = 0; i < n; i++) {
    if (log2Vals[i] >= loDomain && log2Vals[i] <= hiDomain) inDomain++;
  }
  const explainedEventFraction = maskedTotal > 0 ? inDomain / maskedTotal : 0;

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

  const generations: ProliferationGeneration[] = [];
  let pTotal = 0;
  let pDiv = 0;
  let dTotal = 0;
  let dividedEvents = 0;

  for (let g = 0; g < K; g++) {
    const fraction = weights[g];
    const count = Math.round(fraction * n);
    const peakIntensity = Math.pow(2, mu0 - g);
    generations.push({
      generation: g,
      peakIntensity: Number(peakIntensity.toFixed(1)),
      count,
      fraction: Number(fraction.toFixed(4)),
    });

    const precursors = count / Math.pow(2, g);
    pTotal += precursors;
    if (g >= 1) {
      pDiv += precursors;
      dTotal += g * precursors;
      dividedEvents += count;
    }
  }

  const divisionIndex = pTotal > 0 ? dTotal / pTotal : 0;
  const proliferationIndex = pDiv > 0 ? dTotal / pDiv : 0;
  const percentDivided = pTotal > 0 ? (pDiv / pTotal) * 100 : 0;
  const percentDividedEvents = n > 0 ? (dividedEvents / n) * 100 : 0;

  return {
    dyeChannel: ch.name,
    totalEvents: n,
    generations,
    divisionIndex: Number(divisionIndex.toFixed(4)),
    proliferationIndex: Number(proliferationIndex.toFixed(4)),
    percentDivided: Number(percentDivided.toFixed(2)),
    percentDividedEvents: Number(percentDividedEvents.toFixed(2)),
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
  return d + (a - d) / (1 + Math.pow(x / c, b));
}

/** Invert 4PL curve to interpolate analyte concentration from reporter MFI y. */
export function interpolate4PL(
  y: number,
  params: FourPLParams & { lloq?: number; uloq?: number },
): number | undefined {
  const { a, b, c, d, lloq, uloq } = params;
  if (
    !Number.isFinite(y) ||
    !Number.isFinite(a) ||
    !Number.isFinite(b) ||
    !Number.isFinite(c) ||
    !Number.isFinite(d) ||
    b === 0 ||
    c <= 0
  ) {
    return undefined;
  }
  const lo = Math.min(a, d);
  const hi = Math.max(a, d);
  if (y <= lo || y >= hi) return undefined;
  const ratio = (a - y) / (y - d);
  if (ratio <= 0 || !Number.isFinite(ratio)) return undefined;
  const conc = c * Math.pow(ratio, 1 / b);
  if (!Number.isFinite(conc) || conc < 0) return undefined;
  if (lloq !== undefined && Number.isFinite(lloq) && conc < lloq) return undefined;
  if (uloq !== undefined && Number.isFinite(uloq) && conc > uloq) return undefined;
  return conc;
}

/** Deterministic 1D k-means over a slice of log10(APC) values, returning sorted ascending centers and labels. */
function run1DKMeans(
  values: Float64Array,
  k: number,
): { centers: Float64Array; assign: Int32Array; order: number[] } {
  const n = values.length;
  const kk = Math.max(1, Math.min(k, n));
  const sorted = Float64Array.from(values).sort();
  const centers = new Float64Array(kk);
  for (let c = 0; c < kk; c++) {
    const q = (c + 0.5) / kk;
    centers[c] = sorted[Math.min(n - 1, Math.floor(q * (n - 1)))];
  }
  const assign = new Int32Array(n);
  for (let iter = 0; iter < 35; iter++) {
    let changed = false;
    const sums = new Float64Array(kk);
    const cnts = new Int32Array(kk);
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
  const order = Array.from({ length: kk }, (_, i) => i).sort((a, b) => centers[a] - centers[b]);
  return { centers, assign, order };
}

/**
 * Multiplex Bead Assay Analysis (LEGENDplex / CBA):
 * Identifies bead analyte clusters across size (FSC/SSC) and APC classification intensity
 * (2D Size-Class A/B split + within-class log10(APC) clustering when FSC is bimodal),
 * computes PE reporter median/gMFI/rCV, and optionally interpolates 4PL concentrations.
 */
export function analyzeMultiplexBeads(
  dataset: FcsDataset,
  options: {
    apcChannel?: string;
    peChannel?: string;
    fscChannel?: string;
    analyteCount?: number;
    analyteNames?: string[];
    standardCurves?: Record<string, FourPLParams>;
    mask?: Uint8Array | null;
  } = {},
): DetailedBeadAssayResult {
  if (dataset.channels.length === 0) {
    throw new Error('Dataset has no channels for multiplex bead analysis');
  }
  const warnings: string[] = [];

  const isAreaChannel = (c: { name: string; stain: string }) =>
    /-A$/i.test(c.name.trim()) || /-A$/i.test(c.stain.trim());
  const pickAreaFirst = (pred: (c: { name: string; stain: string }) => boolean): string | undefined =>
    dataset.channels.find((c) => isAreaChannel(c) && pred(c))?.name ??
    dataset.channels.find(pred)?.name;

  const apcName =
    options.apcChannel ??
    pickAreaFirst((c) => /^APC(?:-[AHW])?$/i.test(c.name.trim()) || /^APC(?:-[AHW])?$/i.test(c.stain.trim())) ??
    pickAreaFirst((c) => /\bbead\b/i.test(`${c.name} ${c.stain}`) && /apc/i.test(`${c.name} ${c.stain}`)) ??
    pickAreaFirst((c) => /\bapc\b|\bbead\b/i.test(`${c.name} ${c.stain}`)) ??
    'APC-A';
  const peName =
    options.peChannel ??
    pickAreaFirst((c) => /^PE(?:-[AHW])?$/i.test(c.name.trim()) || /^PE(?:-[AHW])?$/i.test(c.stain.trim())) ??
    pickAreaFirst((c) => /\breporter\b/i.test(`${c.name} ${c.stain}`) && /\bpe\b/i.test(`${c.name} ${c.stain}`)) ??
    pickAreaFirst((c) => /\bpe\b|\breporter\b/i.test(`${c.name} ${c.stain}`)) ??
    'PE-A';
  const fscName =
    options.fscChannel ??
    dataset.channels.find((c) => /^(?:fsc|fs)[\s_-]*a$/i.test(c.name.trim()))?.name ??
    dataset.channels.find((c) => /^fsc/i.test(c.name.trim()))?.name ??
    dataset.channels[0].name;

  const apcIdx = resolveChannelIndex(dataset, apcName);
  const peIdx = resolveChannelIndex(dataset, peName);
  const fscIdx = resolveChannelIndex(dataset, fscName);
  if (apcIdx < 0 || peIdx < 0) {
    throw new Error(`Multiplex bead channels not found (APC="${apcName}", PE="${peName}")`);
  }

  const apcCol = dataset.columns[apcIdx];
  const peCol = dataset.columns[peIdx];
  const fscCol = fscIdx >= 0 ? dataset.columns[fscIdx] : null;
  const mask = options.mask ?? null;

  const indices: number[] = [];
  for (let i = 0; i < dataset.eventCount; i++) {
    if (mask && mask[i] === 0) continue;
    const apc = apcCol[i];
    const pe = peCol[i];
    if (Number.isFinite(apc) && Number.isFinite(pe) && apc > 1) indices.push(i);
  }
  const n = indices.length;
  const k = options.analyteCount ?? options.analyteNames?.length ?? 6;
  if (!Number.isInteger(k) || k < 1) {
    throw new Error(`Invalid analyteCount (${k}): must be a positive integer`);
  }
  if (n < k) {
    throw new Error(`Insufficient bead events (${n}) for ${k} analytes`);
  }
  if (!options.analyteNames || options.analyteNames.length === 0) {
    warnings.push(
      `No analyteNames provided; bead clusters are labeled neutrally as Bead_1..Bead_${k} (pass options.analyteNames to bind panel-specific analyte identities).`,
    );
  }

  const logApc = new Float64Array(n);
  for (let i = 0; i < n; i++) logApc[i] = Math.log10(Math.max(1, apcCol[indices[i]]));

  // Check if FSC is clearly bimodal (Size Class A vs Size Class B, e.g. LEGENDplex) so overlapping-APC
  // analytes across size classes are resolved accurately in 2D (FSC x log10(APC)).
  let use2DSizeSplit = false;
  let fscSplit = 120000;
  let fscMid = 120000;
  const fscFiniteIdx: number[] = [];
  if (fscCol) {
    const fscFiniteVals: number[] = [];
    for (let i = 0; i < n; i++) {
      const v = fscCol[indices[i]];
      if (Number.isFinite(v)) {
        fscFiniteVals.push(v);
        fscFiniteIdx.push(i);
      }
    }
    let sortedFsc: number[] = [];
    if (fscFiniteVals.length > 0) {
      sortedFsc = [...fscFiniteVals].sort((a, b) => a - b);
      fscMid = sortedFsc[Math.floor(sortedFsc.length / 2)];
    }
    if (k >= 2 && fscFiniteVals.length >= Math.max(10, k * 2)) {
      // Trim [p2, p94] scatter outliers so bead aggregates do not hijack the 2D Size-Class A/B split
      const fscLoTrim = sortedFsc[Math.floor(0.02 * (sortedFsc.length - 1))];
      const fscHiTrim = sortedFsc[Math.floor(0.94 * (sortedFsc.length - 1))];
      const trimmedFsc = fscFiniteVals.filter((v) => v >= fscLoTrim && v <= fscHiTrim);
      const fscArr = Float64Array.from(
        trimmedFsc.length >= Math.max(10, k * 2) ? trimmedFsc : fscFiniteVals,
      );
      const km2 = run1DKMeans(fscArr, 2);
      const loId = km2.order[0];
      const hiId = km2.order[1];
      const cLo = km2.centers[loId];
      const cHi = km2.centers[hiId];
      let nLo = 0;
      let nHi = 0;
      let varLo = 0;
      let varHi = 0;
      for (let i = 0; i < fscArr.length; i++) {
        if (km2.assign[i] === loId) {
          nLo++;
          varLo += (fscArr[i] - cLo) ** 2;
        } else {
          nHi++;
          varHi += (fscArr[i] - cHi) ** 2;
        }
      }
      const sdLo = nLo > 1 ? Math.sqrt(varLo / (nLo - 1)) : 0;
      const sdHi = nHi > 1 ? Math.sqrt(varHi / (nHi - 1)) : 0;
      const fisher = (cHi - cLo) / Math.max(1e-6, sdLo + sdHi);
      const minFrac = Math.min(nLo, nHi) / fscArr.length;
      if (fisher >= 1.8 && cHi > cLo * 1.2 && minFrac >= 0.15) {
        use2DSizeSplit = true;
        fscSplit = 0.5 * (cLo + cHi);
        fscMid = fscSplit;
      }
    }
  }

  // Final cluster assignment (0 .. k-1) and explicit sizeClass per cluster
  const finalAssign = new Int32Array(n);
  const clusterSizeClass: Array<'A' | 'B'> = new Array(k).fill('A');

  if (use2DSizeSplit && fscCol) {
    const idxA: number[] = [];
    const idxB: number[] = [];
    const idxUnknown: number[] = [];
    for (let i = 0; i < n; i++) {
      const v = fscCol[indices[i]];
      if (!Number.isFinite(v)) {
        idxUnknown.push(i);
      } else if (v <= fscSplit) {
        idxA.push(i);
      } else {
        idxB.push(i);
      }
    }
    const kA = Math.max(1, Math.min(k - 1, Math.round((idxA.length / Math.max(1, idxA.length + idxB.length)) * k)));
    const kB = k - kA;

    const logA = Float64Array.from(idxA, (i) => logApc[i]);
    const logB = Float64Array.from(idxB, (i) => logApc[i]);
    const kmA = run1DKMeans(logA, kA);
    const kmB = run1DKMeans(logB, kB);

    const remapA = new Map<number, number>();
    kmA.order.forEach((rawC, rank) => remapA.set(rawC, rank));
    const remapB = new Map<number, number>();
    kmB.order.forEach((rawC, rank) => remapB.set(rawC, kA + rank));

    const allCenters = new Float64Array(k);
    for (let r = 0; r < kmA.order.length; r++) {
      allCenters[r] = kmA.centers[kmA.order[r]];
      clusterSizeClass[r] = 'A';
    }
    for (let r = 0; r < kmB.order.length; r++) {
      allCenters[kA + r] = kmB.centers[kmB.order[r]];
      clusterSizeClass[kA + r] = 'B';
    }

    for (let u = 0; u < idxA.length; u++) {
      finalAssign[idxA[u]] = remapA.get(kmA.assign[u]) ?? 0;
    }
    for (let u = 0; u < idxB.length; u++) {
      finalAssign[idxB[u]] = remapB.get(kmB.assign[u]) ?? kA;
    }
    // Events with non-finite FSC still match nearest log10(APC) cluster without being dropped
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
  } else {
    const km = run1DKMeans(logApc, k);
    const remap = new Map<number, number>();
    km.order.forEach((rawC, rank) => remap.set(rawC, rank));
    for (let i = 0; i < n; i++) {
      finalAssign[i] = remap.get(km.assign[i]) ?? 0;
    }
  }

  const med = (arr: number[]) =>
    arr.length === 0
      ? Number.NaN
      : arr.length % 2 === 1
        ? arr[arr.length >>> 1]
        : 0.5 * (arr[(arr.length >>> 1) - 1] + arr[arr.length >>> 1]);

  const analytes: BeadAnalyteResult[] = Array.from({ length: k }, (_, rank) => {
    const apcVals: number[] = [];
    const peVals: number[] = [];
    const fscVals: number[] = [];
    let logPeSum = 0;
    let posPeCount = 0;
    let nonPosPeCount = 0;
    for (let i = 0; i < n; i++) {
      if (finalAssign[i] !== rank) continue;
      const e = indices[i];
      apcVals.push(apcCol[e]);
      const pe = peCol[e];
      peVals.push(pe);
      if (pe > 0) {
        logPeSum += Math.log(pe);
        posPeCount++;
      } else {
        nonPosPeCount++;
      }
      if (fscCol) {
        const fsc = fscCol[e];
        if (Number.isFinite(fsc)) fscVals.push(fsc);
      }
    }
    apcVals.sort((a, b) => a - b);
    peVals.sort((a, b) => a - b);
    fscVals.sort((a, b) => a - b);

    const cnt = peVals.length;
    const apcMedian = cnt > 0 ? med(apcVals) : 0;
    const peMedian = cnt > 0 ? med(peVals) : 0;
    // Compute geometric MFI over positive PE events (clamped to 0 if no positive events) so 1 baseline-restored event never poisons peGMFI=NaN
    const peGMFI = posPeCount > 0 ? Math.exp(logPeSum / posPeCount) : 0;
    const absDevs = peVals.map((v) => Math.abs(v - peMedian)).sort((a, b) => a - b);
    const rSD = cnt > 1 ? 1.4826 * med(absDevs) : 0;
    const peRCV =
      cnt > 1 && Number.isFinite(rSD) && Number.isFinite(peMedian) && peMedian > 1e-9
        ? (rSD / peMedian) * 100
        : 0;

    const sizeClass: 'A' | 'B' = use2DSizeSplit
      ? clusterSizeClass[rank]
      : fscVals.length > 0
        ? med(fscVals) >= fscMid
          ? 'B'
          : 'A'
        : rank >= k / 2
          ? 'B'
          : 'A';

    const name = options.analyteNames?.[rank] ?? `Bead_${rank + 1}`;
    const curve = options.standardCurves?.[name];
    const concentration =
      curve && Number.isFinite(peMedian) ? interpolate4PL(peMedian, curve) : undefined;

    if (cnt === 0) {
      warnings.push(`Bead cluster ${name} has 0 assigned events.`);
    } else if (nonPosPeCount > 0) {
      warnings.push(
        `Bead cluster ${name} contains ${nonPosPeCount} non-positive PE event(s); peGMFI computed over ${posPeCount} positive event(s).`,
      );
    }

    return {
      id: `bead_${rank + 1}`,
      name,
      sizeClass,
      count: cnt,
      apcMedian: Number.isFinite(apcMedian) ? Number(apcMedian.toFixed(1)) : 0,
      peMedian: Number.isFinite(peMedian) ? Number(peMedian.toFixed(1)) : 0,
      peGMFI: Number.isFinite(peGMFI) ? Number(peGMFI.toFixed(1)) : 0,
      peRCV: Number.isFinite(peRCV) ? Number(peRCV.toFixed(2)) : 0,
      concentration: concentration !== undefined ? Number(concentration.toFixed(4)) : undefined,
    };
  });

  return {
    apcChannel: dataset.channels[apcIdx].name,
    peChannel: dataset.channels[peIdx].name,
    totalEvents: n,
    analytes,
    warnings,
  };
}
