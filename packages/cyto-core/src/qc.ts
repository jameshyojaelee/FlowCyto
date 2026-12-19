import { defaultTransformForChannel, transformColumn } from './transforms.js';
import type {
  FcsDataset,
  QcAnomalyInterval,
  QcBinSummary,
  QcResult,
} from './types.js';

export interface QcOptions {
  /** Number of equal-event time bins (auto-selected if omitted) */
  numBins?: number;
  /** MAD z-score threshold for flow-rate stability (default 3.5) */
  flowRateZThreshold?: number;
  /** MAD z-score threshold for per-channel signal drift (default 4.0) */
  signalDriftZThreshold?: number;
  /** Minimum fraction of good events required to pass QC (default 0.85) */
  minGoodFraction?: number;
  /** Whether to flag margin-pegged events (default true) */
  checkMargins?: boolean;
  /** Specific channels to monitor for signal stability (defaults to all non-scatter/time channels) */
  channels?: string[];
}

export type DetailedQcResult = QcResult & {
  /** Whether a Time / HDR-T channel with finite values was present. */
  hasTimeChannel: boolean;
  /** Whether flow-rate stability was actually evaluated (false if Time is missing, constant, coarse, or n < 50). */
  flowRateAssessed: boolean;
  /** Physical unit of flowRate denominator ('seconds' when $TIMESTEP > 0, 'raw_ticks', or 'event_index'). */
  timeUnit: 'seconds' | 'raw_ticks' | 'event_index';
  /** $TIMESTEP seconds-per-tick keyword value when present and > 0. */
  timestep?: number;
  /** True if Time values were out of chronological order and had to be sorted. */
  nonMonotonicTime: boolean;
  /** Diagnostic warnings (missing/constant/coarse Time, low event count, etc.). */
  warnings: string[];
};

const TIME_CHANNEL_RE = /^(?:time(?:[\s_-]*[ah])?|hdr-?t)$/i;

const ACQUISITION_COUNTER_RE =
  /^(time(?:[\s_-]*[ah])?|hdr-?t|event[\s_-]*#|event[\s_-]*num(?:ber)?|event[\s_-]*id|index|sample[\s_-]*id)$/i;

const NON_SIGNAL_QC_RE =
  /^(time(?:[\s_-]*[ah])?|hdr-?t|fsc|ssc|fs|ss|(?:event|cell)[\s_-]*length|event[\s_-]*#|event[\s_-]*num(?:ber)?|event[\s_-]*id|index|sample[\s_-]*id|center|offset|width|residual|cluster_|bead[\s_-]*dist|file[\s_-]*num)/i;

/** Channels whose $PnR is not an upper fluorescence/scatter ADC ceiling (pulse-time -T, imaging features, CyTOF metadata). */
const SKIP_UPPER_MARGIN_RE =
  /(?:[-_\s]T$|^img|^lightloss|^delta[\s_-]*com|^eccentricity|^diffusivity|^radial|^correlation|^maxintensity|^totalintensity|^size$|^spectralunmixing|^(?:event|cell)[\s_-]*length|^center$|^offset$|^width$|^residual$|^bead[\s_-]*dist|^file[\s_-]*num)/i;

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

function median(arr: Float64Array): number {
  const finite: number[] = [];
  for (let i = 0; i < arr.length; i++) {
    if (Number.isFinite(arr[i])) finite.push(arr[i]);
  }
  if (finite.length === 0) return 0;
  finite.sort((a, b) => a - b);
  const mid = finite.length >>> 1;
  return finite.length % 2 === 1 ? finite[mid] : 0.5 * (finite[mid - 1] + finite[mid]);
}

function mad(arr: Float64Array, med: number): number {
  const devs: number[] = [];
  for (let i = 0; i < arr.length; i++) {
    if (Number.isFinite(arr[i])) devs.push(Math.abs(arr[i] - med));
  }
  if (devs.length === 0) return 0;
  devs.sort((a, b) => a - b);
  const mid = devs.length >>> 1;
  return devs.length % 2 === 1 ? devs[mid] : 0.5 * (devs[mid - 1] + devs[mid]);
}

/**
 * PeacoQC / FlowAI-inspired time-series quality control:
 * 1. Equal-event binning along Time (or synthetic acquisition index)
 * 2. Flow-rate stability via MAD z-score (detects clogs, pressure drops, and air-bubble bursts)
 * 3. Signal stability across channels via bin upper-quantile/median MAD drift detection
 * 4. Per-event margin saturation detection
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
  const signalDriftZThreshold =
    typeof rawSigZ === 'number' && Number.isFinite(rawSigZ) && rawSigZ > 0
      ? rawSigZ
      : 4.0;
  const checkMargins = options.checkMargins ?? true;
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
    warnings.push('Dataset contains 0 events; time-series QC was not assessed.');
    return {
      sampleName: dataset.sampleName,
      totalEvents: 0,
      goodEvents: 0,
      goodEventFraction: 1,
      marginEvents: 0,
      flaggedBinCount: 0,
      totalBins: 0,
      passed: true,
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

  // Locate Time / HDR-T channel or synthesize monotonic acquisition index
  const timeIdx = dataset.channels.findIndex((c) => TIME_CHANNEL_RE.test(c.name.trim()));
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
  let isTimeSorted = true;
  let nonMonotonicTime = false;
  let nonFiniteTimeCount = 0;

  if (timeIdx >= 0) {
    const rawTime = dataset.columns[timeIdx];
    let prevFinite = -Infinity;
    let sawNonFinite = false;
    for (let i = 0; i < n; i++) {
      const t = rawTime[i];
      if (Number.isFinite(t)) {
        hasFiniteTime = true;
        if (t < globalTMin) globalTMin = t;
        if (t > globalTMax) globalTMax = t;
        if (t < prevFinite) {
          isTimeSorted = false;
          nonMonotonicTime = true;
        } else if (sawNonFinite) {
          isTimeSorted = false;
        }
        prevFinite = t;
      } else {
        sawNonFinite = true;
        nonFiniteTimeCount++;
      }
    }
    if (hasFiniteTime) {
      timeCol = rawTime;
      if (nonMonotonicTime) {
        warnings.push('Time channel is non-monotonic; events were sorted chronologically by Time before binning.');
      }
      if (nonFiniteTimeCount > 0) {
        warnings.push(`Time channel contains ${nonFiniteTimeCount} non-finite timestamp(s); excluded from flow-rate estimation.`);
      }
    } else {
      warnings.push('Time channel contains no finite timestamps; flow-rate stability was not assessed.');
      timeCol = new Float32Array(n);
      for (let i = 0; i < n; i++) timeCol[i] = i;
      globalTMin = 0;
      globalTMax = Math.max(0, n - 1);
      isTimeSorted = true;
    }
  } else {
    warnings.push('No Time channel present; flow-rate stability was not assessed (signal stability evaluated along event order).');
    timeCol = new Float32Array(n);
    for (let i = 0; i < n; i++) timeCol[i] = i;
    globalTMin = 0;
    globalTMax = Math.max(0, n - 1);
    isTimeSorted = true;
  }

  const hasValidTimestep =
    hasTimeChannel &&
    hasFiniteTime &&
    typeof rawTimestep === 'number' &&
    Number.isFinite(rawTimestep) &&
    rawTimestep > 0;
  const timestep = hasValidTimestep ? rawTimestep : undefined;

  // Chronological event order (zero overhead O(n) identity when already sorted by Time)
  const order = new Int32Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  if (!isTimeSorted) {
    order.sort((a, b) => {
      const ta = timeCol[a];
      const tb = timeCol[b];
      const fa = Number.isFinite(ta);
      const fb = Number.isFinite(tb);
      if (fa && fb) return ta - tb || a - b;
      if (fa) return -1;
      if (fb) return 1;
      return a - b;
    });
  }
  const hasRealVaryingTime =
    hasTimeChannel &&
    hasFiniteTime &&
    Number.isFinite(globalTMin) &&
    Number.isFinite(globalTMax) &&
    globalTMax > globalTMin;

  if (hasTimeChannel && hasFiniteTime && !hasRealVaryingTime) {
    warnings.push('Time channel is constant (zero elapsed duration); flow-rate stability was not assessed.');
  }

  // Estimate smallest positive Time clock step (tick quantum) to detect coarse integer-second clocks
  let tickQuantum = 0;
  if (hasRealVaryingTime && n >= 2) {
    let minPosDelta = Infinity;
    const stride = n > 5000 ? Math.floor(n / 5000) : 1;
    let prevT = timeCol[order[0]];
    for (let i = stride; i < n; i += stride) {
      const curT = timeCol[order[i]];
      if (Number.isFinite(curT) && Number.isFinite(prevT)) {
        const delta = curT - prevT;
        if (delta > 0 && delta < minPosDelta) minPosDelta = delta;
      }
      if (Number.isFinite(curT)) prevT = curT;
    }
    if (Number.isFinite(minPosDelta)) tickQuantum = minPosDelta;
  }

  // Pre-detect monotonic acquisition counter columns so they are excluded from both signal-drift & margin QC
  const monotonicFlags = dataset.channels.map((ch, i) =>
    ACQUISITION_COUNTER_RE.test(ch.name.trim()) || isMonotonicCounterColumn(dataset.columns[i]),
  );

  // Determine signal channels to monitor (exclude Time, scatter, acquisition metadata, and monotonic counters)
  const monitoredIndices: number[] = [];
  if (options.channels && options.channels.length > 0) {
    for (const name of options.channels) {
      const idx = dataset.channels.findIndex((c) => c.name === name || c.stain === name);
      if (idx >= 0) monitoredIndices.push(idx);
    }
  } else {
    for (let i = 0; i < dataset.channels.length; i++) {
      const ch = dataset.channels[i];
      if (ch.isScatterOrTime) continue;
      if (NON_SIGNAL_QC_RE.test(ch.name.trim())) continue;
      if (monotonicFlags[i]) continue;
      monitoredIndices.push(i);
    }
  }

  // 1. Margin & non-finite event check:
  //    - Non-finite (NaN/±Infinity) values in any non-Time channel mark the event bad so 100%-NaN/Inf FCS fail QC.
  //    - Upper ADC margin check respects $PnE log-decoded ceilings (f2 * 10^f1) and skips CyTOF, pulse-time (-T), and imaging channels.
  const marginMask = new Uint8Array(n);
  const nonFiniteMask = new Uint8Array(n);
  let marginEvents = 0;
  let nonFiniteEvents = 0;
  const checkUpperMargin = dataset.modality !== 'cytof';
  for (let c = 0; c < dataset.channels.length; c++) {
    const ch = dataset.channels[c];
    const chName = ch.name.trim();
    if (TIME_CHANNEL_RE.test(chName) || monotonicFlags[c]) continue;
    const col = dataset.columns[c];
    const skipUpper = !checkUpperMargin || SKIP_UPPER_MARGIN_RE.test(chName);
    let upperMargin = Infinity;
    if (checkMargins && !skipUpper) {
      if (ch.amplification && Number.isFinite(ch.amplification[0]) && ch.amplification[0] > 0) {
        // $PnE log-decoded linear values reach f2 * 10^f1 (NOT raw $PnR!)
        const f1 = ch.amplification[0];
        const f2 =
          Number.isFinite(ch.amplification[1]) && ch.amplification[1] > 0
            ? ch.amplification[1]
            : 1;
        const logTop = f2 * Math.pow(10, f1);
        if (Number.isFinite(logTop) && logTop > 0) {
          upperMargin = logTop * 0.999;
        }
      } else if (Number.isFinite(ch.range) && ch.range > 0) {
        upperMargin = ch.range * 0.999;
      }
    }
    const isScatter = checkMargins && !skipUpper && /^(?:FSC|SSC|FS|SS)(?:[^a-z]|$)/i.test(chName);
    for (let e = 0; e < n; e++) {
      const v = col[e];
      if (!Number.isFinite(v)) {
        if (nonFiniteMask[e] === 0) {
          nonFiniteMask[e] = 1;
          nonFiniteEvents++;
        }
        continue;
      }
      if (checkMargins && (v >= upperMargin || (isScatter && v <= 0))) {
        if (marginMask[e] === 0) {
          marginMask[e] = 1;
          marginEvents++;
        }
      }
    }
  }
  if (nonFiniteEvents > 0) {
    warnings.push(
      `${nonFiniteEvents} event(s) contain non-finite (NaN/Infinity) values and were marked bad.`,
    );
  }

  // 2. Partition acquisition into equal-event bins without over-fragmenting small files or coarse clocks
  let defaultBins =
    n < 50
      ? 1
      : n < 500
        ? Math.max(2, Math.min(10, Math.floor(n / 50)))
        : n < 1500
          ? Math.max(5, Math.min(10, Math.floor(n / 100)))
          : Math.max(10, Math.min(80, Math.floor(n / 150)));
  if (n < 50 && options.numBins === undefined) {
    warnings.push(`Too few events (${n} < 50) for multi-bin time-series drift/flow-rate QC.`);
  }
  // Adapt auto-selected bin count to Time tick span when the clock has >= 20 ticks (prevents skipping flow-rate QC on coarse clocks like flowCut_sample2)
  if (options.numBins === undefined && hasRealVaryingTime && tickQuantum > 0 && defaultBins > 5) {
    const totalTicks = (globalTMax - globalTMin) / tickQuantum;
    if (Number.isFinite(totalTicks) && totalTicks >= 20) {
      const clockMaxBins = Math.max(5, Math.floor(totalTicks / 4));
      if (clockMaxBins < defaultBins) {
        defaultBins = clockMaxBins;
      }
    }
  }
  const hasValidNumBins =
    options.numBins !== undefined && Number.isFinite(options.numBins) && options.numBins >= 1;
  if (options.numBins !== undefined && !hasValidNumBins) {
    warnings.push(`Invalid numBins (${options.numBins}); using automatic bin count (${defaultBins}).`);
  }
  const requestedBins = hasValidNumBins ? options.numBins! : defaultBins;
  const numBins = Math.max(1, Math.min(n, Math.floor(requestedBins)));
  const binStarts = new Int32Array(numBins);
  const binEnds = new Int32Array(numBins);
  const binFlowRates = new Float64Array(numBins);
  const binSpans = new Float64Array(numBins);
  const binZeroSpanBurst = new Uint8Array(numBins);
  const binStartTimes = new Float64Array(numBins);
  const binEndTimes = new Float64Array(numBins);
  const binMarginFracs = new Float64Array(numBins);
  const timeScaleSec = timestep ?? 1;

  for (let b = 0; b < numBins; b++) {
    const start = Math.floor((b * n) / numBins);
    const end = Math.floor(((b + 1) * n) / numBins);
    binStarts[b] = start;
    binEnds[b] = end;
    const count = Math.max(1, end - start);

    let tMin = Infinity;
    let tMax = -Infinity;
    let finiteTimeCount = 0;
    let mCount = 0;
    for (let e = start; e < end; e++) {
      const idx = order[e];
      const t = timeCol[idx];
      if (Number.isFinite(t)) {
        if (t < tMin) tMin = t;
        if (t > tMax) tMax = t;
        finiteTimeCount++;
      }
      if (marginMask[idx]) mCount++;
    }
    if (finiteTimeCount > 0) {
      binStartTimes[b] = tMin;
      binEndTimes[b] = tMax;
      const rawSpan = tMax - tMin;
      binSpans[b] = finiteTimeCount >= 2 ? rawSpan : Number.NaN;
      if (hasRealVaryingTime && finiteTimeCount >= 2 && rawSpan > 0) {
        // Correct k/(k-1) inter-event interval bias so unequal bin sizes do not distort flow rate
        const unbiasedDt = ((rawSpan * finiteTimeCount) / (finiteTimeCount - 1)) * timeScaleSec;
        binFlowRates[b] = finiteTimeCount / Math.max(1e-9, unbiasedDt);
      } else {
        binFlowRates[b] = Number.NaN;
        if (hasRealVaryingTime && finiteTimeCount >= 2 && rawSpan === 0) {
          binZeroSpanBurst[b] = 1;
        }
      }
    } else {
      binStartTimes[b] = start;
      binEndTimes[b] = Math.max(start, end - 1);
      binSpans[b] = Number.NaN;
      binFlowRates[b] = Number.NaN;
    }
    binMarginFracs[b] = mCount / count;
  }

  // Check if Time clock is coarsely quantized relative to bin span (< 3 ticks per bin -> >= 33-50% discretization error)
  const medBinSpan = median(binSpans);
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

  // Robust symmetric log-ratio flow-rate MAD z-score (catches both surges and 20x slowdown clogs symmetrically,
  // guards against integer-clock MAD=0 quantization false alarms, and flags zero-span timestamp bursts).
  const flowRateAssessed = hasRealVaryingTime && !isCoarseClock && numBins >= 2 && n >= 10;
  const flowRateZs = new Float64Array(numBins);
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
      const medLogRate = median(logRates);
      const madLogRate = mad(logRates, medLogRate);
      // Include clock discretization floor log(1 + tickQuantum / medBinSpan) so ±1-tick rounding never triggers z=50
      const quantFloor =
        tickQuantum > 0 && Number.isFinite(medBinSpan) && medBinSpan > 0
          ? Math.log1p(tickQuantum / medBinSpan)
          : 0;
      const logRateScale = Math.max(1.4826 * madLogRate, 0.02, quantFloor);
      for (let b = 0; b < numBins; b++) {
        if (Number.isFinite(logRates[b])) {
          flowRateZs[b] = Math.abs(logRates[b] - medLogRate) / logRateScale;
        } else if (binZeroSpanBurst[b]) {
          // Identical-timestamp buffer dump (rawSpan === 0 on a resolved clock -> infinite instantaneous rate)
          const count = Math.max(2, binEnds[b] - binStarts[b]);
          const surrogateDt = Math.max(1e-9, (tickQuantum > 0 ? 0.1 * tickQuantum : 1e-6) * timeScaleSec);
          const burstRate = count / surrogateDt;
          binFlowRates[b] = burstRate;
          const burstZ = Math.abs(Math.log(burstRate) - medLogRate) / logRateScale;
          flowRateZs[b] = Math.max(burstZ, flowRateZThreshold * 2, 10);
        } else {
          flowRateZs[b] = 0;
        }
      }
    }
  }
  for (let b = 0; b < numBins; b++) {
    if (!flowRateAssessed || !Number.isFinite(binFlowRates[b])) binFlowRates[b] = 0;
  }

  // 3. Per-channel signal drift in stabilized display space (Logicle/Arcsinh/Linear).
  // Detect already-transformed / normalized channels (e.g. values in [-5, 5] with $PnR >= 256)
  // so we do NOT double-apply Logicle and squash their dynamic range below the MAD floor.
  const maxSignalZs = new Float64Array(numBins);
  const flaggedChannelSet = new Set<string>();

  if (numBins >= 2) {
    for (const chIdx of monitoredIndices) {
      const ch = dataset.channels[chIdx];
      const rawCol = dataset.columns[chIdx];

      let minV = Infinity;
      let maxV = -Infinity;
      for (let i = 0; i < n; i++) {
        const v = rawCol[i];
        if (!Number.isFinite(v)) continue;
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }
      const rawSpan = Number.isFinite(minV) && Number.isFinite(maxV) ? maxV - minV : 0;
      const isAlreadyTransformed =
        dataset.modality !== 'cytof' &&
        rawSpan > 0.05 &&
        ((ch.range >= 256 && minV >= -20 && maxV <= 25 && rawSpan <= 35) ||
          (ch.range > 0 && ch.range <= 10 && rawSpan <= 20));

      const tx = isAlreadyTransformed
        ? ({ type: 'linear', min: minV, max: maxV } as const)
        : defaultTransformForChannel(
            ch,
            dataset.modality,
            dataset.modality === 'cytof' ? rawCol : undefined,
          );
      const col = transformColumn(rawCol, tx);

      const binMean = new Float64Array(numBins);
      for (let b = 0; b < numBins; b++) {
        const start = binStarts[b];
        const end = binEnds[b];
        let sum = 0;
        let valid = 0;
        for (let e = start; e < end; e++) {
          const v = col[order[e]];
          if (Number.isFinite(v)) {
            sum += v;
            valid++;
          }
        }
        binMean[b] = valid > 0 ? sum / valid : Number.NaN;
      }

      const medMean = median(binMean);
      const scaleMean = Math.max(1.4826 * mad(binMean, medMean), 0.015);

      for (let b = 0; b < numBins; b++) {
        if (!Number.isFinite(binMean[b])) continue;
        const z = Math.abs(binMean[b] - medMean) / scaleMean;
        if (z > maxSignalZs[b]) maxSignalZs[b] = z;
        if (z > signalDriftZThreshold) {
          flaggedChannelSet.add(ch.name);
        }
      }
    }
  }

  // 4. Combine per-bin flags and produce event mask + merged anomaly intervals.
  // Individual margin events are always excluded below; whole-bin margin killing only triggers
  // on catastrophic bins (>50% margin) or genuine localized margin bursts above baseline MAD
  // (preventing uniform 16-22% margin files from wiping out 80% of clean non-margin cells).
  const medMarginFrac = numBins >= 3 ? median(binMarginFracs) : 0;
  const madMarginFrac = numBins >= 3 ? mad(binMarginFracs, medMarginFrac) : 0;
  const marginSpikeScale = Math.max(1.4826 * madMarginFrac, 0.025);
  const marginSpikeCutoff = medMarginFrac + Math.max(3.5 * marginSpikeScale, 0.1);

  const bins: QcBinSummary[] = [];
  const binMarginSeverity = new Float64Array(numBins);
  let flaggedBinCount = 0;

  for (let b = 0; b < numBins; b++) {
    const reasons: Array<'flow_rate' | 'signal_drift' | 'margin'> = [];
    if (flowRateZs[b] > flowRateZThreshold) reasons.push('flow_rate');
    if (maxSignalZs[b] > signalDriftZThreshold) reasons.push('signal_drift');
    const isCatastrophicMargin = binMarginFracs[b] > 0.5;
    const isLocalizedMarginBurst =
      numBins >= 3 && binMarginFracs[b] > 0.15 && binMarginFracs[b] > marginSpikeCutoff;
    if (isCatastrophicMargin || isLocalizedMarginBurst) {
      reasons.push('margin');
      binMarginSeverity[b] = Math.max(
        (binMarginFracs[b] - medMarginFrac) / marginSpikeScale,
        binMarginFracs[b] * 10,
      );
    }

    const flagged = reasons.length > 0;
    if (flagged) {
      flaggedBinCount++;
      for (let e = binStarts[b]; e < binEnds[b]; e++) {
        mask[order[e]] = 0;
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

  // Exclude individual margin events and any events with non-finite channel values
  for (let e = 0; e < n; e++) {
    if ((checkMargins && marginMask[e]) || nonFiniteMask[e]) mask[e] = 0;
  }

  // Merge contiguous flagged bins into anomalous intervals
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
