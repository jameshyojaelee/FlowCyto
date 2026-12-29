import { BUILTIN_GATING_TEMPLATES } from '@flowcyto/cyto-data';
import {
  applyCompensation,
  buildCompensationMatrix,
  computeSpilloverSpreadingMatrix,
} from './compensation.js';
import {
  applyGateTemplate,
  checkFmoBoundary,
  evaluateGateDag,
  proposeGatingStrategy,
  resolveChannelIndex,
} from './gating.js';
import { runTimeSeriesQc } from './qc.js';
import { computePopulationStats } from './stats.js';
import { defaultTransformForChannel } from './transforms.js';
import type {
  CompensationMatrix,
  FcsDataset,
  FlowCytoWorkspace,
  FmoValidationResult,
  GateNode,
  PopulationStats,
  QcResult,
  SpectralUnmixingModel,
  TransformSpec,
} from './types.js';

export type SampleRole = 'sample' | 'unstained' | 'single_stain' | 'fmo';

export interface PanelDiagnosticIssue {
  severity: 'error' | 'warn' | 'info';
  category: 'margins' | 'spillover' | 'spreading' | 'transform' | 'controls' | 'qc';
  channel?: string;
  message: string;
  recommendation: string;
}

export interface ChannelMarginStat {
  channel: string;
  stain: string;
  range: number;
  edgeLowPct: number;
  edgeHighPct: number;
}

export interface SsmHotspot {
  primary: string;
  secondary: string;
  spreading: number;
}

export interface PanelDiagnosticsResult {
  sampleName: string;
  modality: string;
  status: 'pass' | 'warn' | 'fail';
  score: number;
  issues: PanelDiagnosticIssue[];
  marginReport: ChannelMarginStat[];
  ssmHotspots: SsmHotspot[];
}

export interface CohortShiftRow {
  gateId: string;
  gateName: string;
  baselineMeanPct: number;
  treatmentMeanPct: number;
  deltaPctParent: number;
  log2FoldChange: number | null;
  pValue: number | null;
  /** Benjamini-Hochberg FDR-adjusted q-value across tested gates (null if unreplicated / untestable). */
  qValue?: number | null;
  mfiFoldChanges: Record<string, number>;
}

export interface CohortComparisonResult {
  baselineIds: string[];
  treatmentIds: string[];
  populations: CohortShiftRow[];
  topShifts: CohortShiftRow[];
  findings: string[];
  /** Gate IDs skipped because required channels or parent gates were absent on one or more cohort samples. */
  skippedGateIds?: string[];
  /** Non-fatal warnings (skipped sample-local cluster gates, unreplicated comparison, empty parents). */
  warnings?: string[];
  /** Whether PeacoQC rootMask exclusion was applied to cohort samples. */
  qcExcluded?: boolean;
}

export interface StudySampleSummary {
  sampleId: string;
  name: string;
  role: SampleRole;
  modality: string;
  eventCount: number;
  qcPassed: boolean;
  qcGoodFraction: number;
}

export interface StudyAnalysisResult {
  modality: string;
  primarySampleId: string;
  samples: StudySampleSummary[];
  compensationApplied: boolean;
  gateCount: number;
  qc?: Omit<QcResult, 'mask'>;
  populationStats: PopulationStats[];
  fmoChecks: FmoValidationResult[];
  comparison?: CohortComparisonResult;
  /** Populated when cohort comparison was skipped (e.g. no explicit/recognizable cohorts instead of arbitrary 50/50 split). */
  comparisonSkippedReason?: string;
  diagnostics: PanelDiagnosticsResult;
  keyFindings: string[];
  recommendedNextSteps: string[];
  /** Study-level audit warnings (e.g. skipped comparison, skipped sample-local gates, double-comp avoided). */
  warnings?: string[];
}

function isAlreadyCompensated(ds: FcsDataset): boolean {
  const kw = ds.keywords ?? {};
  for (const [k, v] of Object.entries(kw)) {
    const ku = k.toUpperCase();
    const vu = String(v).trim().toLowerCase();
    if (ku === 'FLOWCYTO_COMPENSATED' && vu === 'true') return true;
    if (ku === 'APPLY COMPENSATION' && (vu === 'true' || vu === '1' || vu === 'yes')) return true;
  }
  return false;
}

function ensureCompensated(ds: FcsDataset, comp: CompensationMatrix | undefined): FcsDataset {
  if (!comp || ds.modality !== 'conventional') return ds;
  if (isAlreadyCompensated(ds)) return ds;
  const allPresent = comp.channels.every((ch) => resolveChannelIndex(ds, ch) >= 0);
  if (!allPresent) return ds;
  return applyCompensation(ds, comp);
}

const NON_MARGIN_META_RE =
  /^(?:time|hdr-?t|event[\s_-]*#|event[\s_-]*num(?:ber)?|event[\s_-]*id|index|sample[\s_-]*id|cluster_)/i;

const DIM_ACTIVATION_MARKER_RE =
  /(?:^|[^A-Z0-9])(?:CD25|CCR7|PD-?1|FOXP3|CD69|CTLA-?4|LAG-?3|TIM-?3)(?:$|[^A-Z0-9])/i;

const BASELINE_COHORT_RE =
  /(?:^|[^a-z0-9])(?:healthy|ctrl|control|baseline|unstim(?:ulated)?|vehicle|dmso|mock|wt|wildtype|untreated|pre(?:tx|treat)?|day0|d0|t0|naive|normal)(?:$|[^a-z0-9])/i;

const TREATMENT_COHORT_RE =
  /(?:^|[^a-z0-9])(?:stim(?:ulated)?|treat(?:ed|ment)?|drug|ko|knockout|mutant|post(?:tx|treat)?|activated|patient|disease|tumor|cancer|infected|challenged)(?:$|[^a-z0-9])/i;

function matchesCohortPattern(
  item: { id: string; dataset: FcsDataset },
  pattern: string | RegExp,
): boolean {
  const text = `${item.id} ${item.dataset.sampleName} ${item.dataset.keywords.$SRC ?? ''}`;
  if (pattern instanceof RegExp) return pattern.test(text);
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  try {
    return new RegExp(trimmed, 'i').test(text);
  } catch {
    return text.toLowerCase().includes(trimmed.toLowerCase());
  }
}

/** Benjamini-Hochberg FDR q-values aligned to input p-values array. */
function benjaminiHochberg(pValues: ReadonlyArray<number | null>): Array<number | null> {
  const out: Array<number | null> = new Array(pValues.length).fill(null);
  const valid: Array<{ idx: number; p: number }> = [];
  for (let i = 0; i < pValues.length; i++) {
    const p = pValues[i];
    if (p !== null && Number.isFinite(p)) valid.push({ idx: i, p });
  }
  const m = valid.length;
  if (m === 0) return out;
  valid.sort((a, b) => a.p - b.p);
  const qSorted = new Array<number>(m);
  let runningMin = 1;
  for (let r = m - 1; r >= 0; r--) {
    const q = Math.min(1, (valid[r].p * m) / (r + 1));
    runningMin = Math.min(runningMin, q);
    qSorted[r] = runningMin;
  }
  for (let r = 0; r < m; r++) {
    out[valid[r].idx] = Number(qSorted[r].toFixed(6));
  }
  return out;
}

const SINGLE_DYE_ONLY_RE =
  /^(?:[A-H]\d{1,2}[\s_-]+)?(?:fitc|pe(?:[\s_-]*(?:cy5(?:\.5)?|cy7|dazzle[\s_-]*594|cf594|txred|texas[\s_-]*red|fire[\s_-]*\d+|vio\d+))?|apc(?:[\s_-]*(?:cy7|h7|r700|fire[\s_-]*\d+|vio\d+))?|percp(?:[\s_-]*(?:cy5(?:\.5)?|efluor[\s_-]*710|vio\d+))?|bv\d{3}|buv\d{3}|bb\d{3}|by\d{3}|ry\d{3}|rb\d{3}|af[\s_-]*\d{3}|alexa[\s_-]*fluor[\s_-]*\d{3}|pacific[\s_-]*(?:blue|orange)|spark[\s_-]*(?:uv|violet|blue|yg|red|nir)[\s_-]*\d{3}|cfluor[\s_-]*[a-z]+\d{3}|novafluor[\s_-]*(?:blue|yellow|red|violet)?[\s_-]*\d{3}|super[\s_-]*bright[\s_-]*\d{3}|efluor[\s_-]*\d{3}|vio(?:blue|green|bright)?[\s_-]*\d{2,3}|dapi|7[\s_-]*aad|zombie[\s_-]*(?:uv|violet|aqua|green|yellow|red|nir)|live[\s/_-]*dead[\s_-]*(?:uv|blue|violet|aqua|green|yellow|red|far[\s_-]*red|near[\s_-]*ir)|aqua[\s_-]*amine|fvs\d{3}|sytox[\s_-]*(?:blue|green|red|aadv)|draq[57]|kiravia[\s_-]*blue[\s_-]*520|real(?:blue|yellow)[\s_-]*\d{3}|starbright[\s_-]*(?:uv|violet|blue|yellow|red)[\s_-]*\d{3})(?:[\s_-]*\((?:beads?|cells?)\)|[\s_-]+(?:beads?|cells?|ctrl|control|ref|scc))?$/i;

/** Infer sample biological vs control role from $SRC / group keywords and sample filename. */
export function classifySampleRole(dataset: FcsDataset): SampleRole {
  const kw = dataset.keywords ?? {};
  const src = kw.$SRC ?? '';
  const groupName = kw['GROUP NAME'] ?? kw['$GROUP'] ?? '';
  const tubeName = kw['TUBE NAME'] ?? kw.$SMNO ?? '';
  const name = `${dataset.sampleName} ${src} ${groupName} ${tubeName}`;
  if (/unstained/i.test(name)) return 'unstained';
  if (/(?:^|[\s_/\\.-])FMO(?:$|[\s_/\\.-])/i.test(name)) return 'fmo';
  if (
    /single[\s_-]*stain|single[\s_-]*color|reference[\s_-]*group|ref[\s_-]*group|spectral[\s_-]*ref|unmix(?:ing)?[\s_-]*(?:ref|ctrl|control)|(?:^|[\s_/\\-])comp(?:ensation)?(?:[\s_-]+(?:beads?|ctrl|control))?(?:[\s_-]|$)|(?:^|[\s_/\\-])scc(?:[\s_-]|$)/i.test(
      name,
    ) ||
    /^Single Stain Control/i.test(src)
  ) {
    return 'single_stain';
  }
  const stem = dataset.sampleName
    .split(/[/\\]/)
    .pop()!
    .replace(/\.(?:fcs|lmd)$/i, '')
    .trim();
  if (stem.length > 0 && SINGLE_DYE_ONLY_RE.test(stem)) {
    return 'single_stain';
  }
  return 'sample';
}

function regularizeIncompleteBeta(a: number, b: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  // Numerical approximation via continued fraction (Lentz's method) for Welch's t p-value.
  const bt = Math.exp(
    logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x),
  );
  if (x < (a + 1) / (a + b + 2)) {
    return (bt * betaContinuedFraction(a, b, x)) / a;
  }
  return 1 - (bt * betaContinuedFraction(b, a, 1 - x)) / b;
}

function logGamma(z: number): number {
  const coeffs = [
    76.18009172947146,
    -86.50532032941677,
    24.01409824083091,
    -1.231739572450155,
    0.1208650973866179e-3,
    -0.5395239384953e-5,
  ];
  let x = z;
  let y = z;
  let tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (let j = 0; j < coeffs.length; j++) {
    y += 1;
    ser += coeffs[j] / y;
  }
  return -tmp + Math.log((2.5066282746310005 * ser) / x);
}

function betaContinuedFraction(a: number, b: number, x: number): number {
  const maxIter = 100;
  const eps = 3e-7;
  const fpmin = 1e-30;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < fpmin) d = fpmin;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= maxIter; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpmin) d = fpmin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpmin) c = fpmin;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpmin) d = fpmin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpmin) c = fpmin;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < eps) break;
  }
  return h;
}

function welchTTestPValue(a: readonly number[], b: readonly number[]): number | null {
  if (a.length < 2 || b.length < 2) return null;
  const meanA = a.reduce((s, v) => s + v, 0) / a.length;
  const meanB = b.reduce((s, v) => s + v, 0) / b.length;
  const varA = a.reduce((s, v) => s + (v - meanA) ** 2, 0) / (a.length - 1);
  const varB = b.reduce((s, v) => s + (v - meanB) ** 2, 0) / (b.length - 1);
  const se2 = varA / a.length + varB / b.length;
  if (se2 <= 1e-12) return null;
  const t = Math.abs(meanA - meanB) / Math.sqrt(se2);
  const df =
    (se2 * se2) /
    ((varA / a.length) ** 2 / (a.length - 1) + (varB / b.length) ** 2 / (b.length - 1));
  if (!Number.isFinite(df) || df <= 0) return null;
  const x = df / (df + t * t);
  return Math.max(0, Math.min(1, regularizeIncompleteBeta(df / 2, 0.5, x)));
}

/** Audit detector saturation, spillover condition numbers, transforms, QC, and panel controls. */
export function diagnosePanel(
  dataset: FcsDataset,
  options: {
    controls?: Record<string, FcsDataset>;
    unstained?: FcsDataset;
    fmoChannels?: string[];
    comp?: CompensationMatrix;
    model?: SpectralUnmixingModel;
    transforms?: Record<string, TransformSpec>;
    marginWarnFraction?: number;
    ssmWarnThreshold?: number;
    qc?: Pick<
      QcResult,
      'passed' | 'goodEvents' | 'totalEvents' | 'goodEventFraction' | 'flaggedBinCount' | 'totalBins' | 'flaggedChannels'
    >;
  } = {},
): PanelDiagnosticsResult {
  const issues: PanelDiagnosticIssue[] = [];
  const marginReport: ChannelMarginStat[] = [];
  const marginThresholdPct = (options.marginWarnFraction ?? 0.03) * 100;
  const ssmThreshold = options.ssmWarnThreshold ?? 3.5;

  if (options.qc && !options.qc.passed) {
    const goodPct = (options.qc.goodEventFraction * 100).toFixed(1);
    issues.push({
      severity: options.qc.goodEventFraction < 0.7 ? 'error' : 'warn',
      category: 'qc',
      message: `Time-series QC flagged ${options.qc.flaggedBinCount}/${options.qc.totalBins} bins (${goodPct}% good events retained${options.qc.flaggedChannels.length > 0 ? `; drift in ${options.qc.flaggedChannels.join(', ')}` : ''})`,
      recommendation: 'Apply the PeacoQC exclusion mask to downstream gating and cohort comparisons.',
    });
  }

  if (dataset.eventCount === 0) {
    issues.push({
      severity: 'error',
      category: 'qc',
      message: 'Dataset contains 0 events.',
      recommendation: 'Verify FCS acquisition, export, or upstream gating filter.',
    });
  }

  const n = Math.max(1, dataset.eventCount);
  const checkUpperAdc = dataset.modality !== 'cytof';
  for (const ch of dataset.channels) {
    if (NON_MARGIN_META_RE.test(ch.name.trim())) continue;
    const col = dataset.columns[ch.index - 1];
    const hasValidRange = checkUpperAdc && Number.isFinite(ch.range) && ch.range > 0;
    const upper = hasValidRange ? ch.range * 0.995 : Infinity;
    let lo = 0;
    let hi = 0;
    let nonFinite = 0;
    for (let i = 0; i < col.length; i++) {
      const v = col[i];
      if (!Number.isFinite(v)) {
        nonFinite++;
        continue;
      }
      if (v <= 0 && ch.isScatterOrTime) lo++;
      else if (v >= upper) hi++;
    }
    const edgeLowPct = Number(((lo / n) * 100).toFixed(2));
    const edgeHighPct = Number(((hi / n) * 100).toFixed(2));
    marginReport.push({ channel: ch.name, stain: ch.stain, range: ch.range, edgeLowPct, edgeHighPct });

    if (col.length > 0 && nonFinite === col.length) {
      issues.push({
        severity: 'error',
        category: 'qc',
        channel: ch.name,
        message: `Channel ${ch.name} contains 100% non-finite (NaN/Infinity) values.`,
        recommendation: 'Inspect FCS binary encoding, $PnE/$PnG keywords, or upstream compensation/transformation.',
      });
    } else if (col.length > 0 && nonFinite / col.length > 0.05) {
      const nfPct = ((nonFinite / col.length) * 100).toFixed(1);
      issues.push({
        severity: 'warn',
        category: 'qc',
        channel: ch.name,
        message: `Channel ${ch.name} contains ${nfPct}% non-finite (NaN/Infinity) values.`,
        recommendation: 'Inspect or exclude non-finite events before downstream analysis.',
      });
    }

    if (hasValidRange && edgeHighPct > marginThresholdPct) {
      issues.push({
        severity: edgeHighPct > 10 ? 'error' : 'warn',
        category: 'margins',
        channel: ch.name,
        message: `${edgeHighPct}% of events clipped at top scale limit ($PnR=${ch.range})`,
        recommendation: 'Verify detector PMT/APD gain or expand upper axis limit on margin review.',
      });
    }
  }

  if (
    dataset.spillover &&
    !options.comp &&
    !isAlreadyCompensated(dataset) &&
    dataset.modality === 'conventional'
  ) {
    issues.push({
      severity: 'warn',
      category: 'spillover',
      message: 'Embedded $SPILLOVER matrix detected but compensation has not been applied',
      recommendation: 'Run `flowcyto compensate --use-embedded` or enable Compensate in Studio.',
    });
  }

  if (options.comp && options.comp.conditionNumber > 15) {
    issues.push({
      severity: options.comp.conditionNumber > 40 ? 'error' : 'warn',
      category: 'spillover',
      message: `High spillover matrix condition number (${options.comp.conditionNumber.toFixed(1)})`,
      recommendation: 'Inspect single-stain compensation controls for dim/contaminated peaks or co-emission.',
    });
  }

  if (options.model && options.model.conditionNumber > 20) {
    issues.push({
      severity: options.model.conditionNumber > 50 ? 'error' : 'warn',
      category: 'spillover',
      message: `High spectral unmixing condition number (${options.model.conditionNumber.toFixed(1)})`,
      recommendation: 'Review fluorophore co-emission pairs or switch solver to WLS/NNLS.',
    });
  }

  // Only report SSM hotspots from a precomputed SSM or actual single-stain controls (never fabricate SSM from multicolor samples!)
  const ssmHotspots: SsmHotspot[] = [];
  if (options.comp) {
    const hasSingleStainControls = Boolean(options.controls && Object.keys(options.controls).length > 0);
    const ssm =
      options.comp.ssm ??
      (hasSingleStainControls
        ? computeSpilloverSpreadingMatrix(options.controls!, options.comp, {
            unstained: options.unstained,
          })
        : undefined);
    if (ssm) {
      for (let i = 0; i < options.comp.channels.length; i++) {
        for (let j = 0; j < options.comp.channels.length; j++) {
          if (i === j) continue;
          const val = ssm[i]?.[j] ?? 0;
          if (val >= ssmThreshold) {
            ssmHotspots.push({
              primary: options.comp.channels[i],
              secondary: options.comp.channels[j],
              spreading: Number(val.toFixed(2)),
            });
          }
        }
      }
      ssmHotspots.sort((a, b) => b.spreading - a.spreading);
      if (ssmHotspots.length > 0) {
        const top = ssmHotspots[0];
        issues.push({
          severity: top.spreading > 6 ? 'warn' : 'info',
          category: 'spreading',
          channel: top.secondary,
          message: `Spillover spreading hotspot: ${top.primary} → ${top.secondary} (SSM ${top.spreading})`,
          recommendation: 'Pair co-expressed markers onto low-spreading detectors or validate with an FMO control.',
        });
      }
    }
  }

  for (const ch of dataset.channels) {
    if (ch.isScatterOrTime || NON_MARGIN_META_RE.test(ch.name.trim())) continue;
    const tx =
      (options.transforms && Object.prototype.hasOwnProperty.call(options.transforms, ch.name)
        ? options.transforms[ch.name]
        : undefined) ?? defaultTransformForChannel(ch, dataset.modality);
    if (dataset.modality === 'cytof' && tx.type !== 'arcsinh') {
      issues.push({
        severity: 'warn',
        category: 'transform',
        channel: ch.name,
        message: `CyTOF channel ${ch.name} is using ${tx.type} instead of Arcsinh(cofactor=5)`,
        recommendation: 'Switch mass cytometry axes to Arcsinh (cofactor 5).',
      });
    } else if (dataset.modality !== 'cytof' && tx.type === 'log10') {
      issues.push({
        severity: 'info',
        category: 'transform',
        channel: ch.name,
        message: `Channel ${ch.name} is using pure Log10 which clips negative compensated values`,
        recommendation: 'Prefer Logicle (biexponential) for compensated/unmixed fluorescence channels.',
      });
    }
  }

  // Fluorescence Minus One (FMO) controls apply to optical fluorescence/spectral spillover spreading, not CyTOF
  if (dataset.modality !== 'cytof') {
    const fmoSet = new Set((options.fmoChannels ?? []).map((c) => c.toLowerCase()));
    for (const ch of dataset.channels) {
      if (ch.isScatterOrTime || NON_MARGIN_META_RE.test(ch.name.trim())) continue;
      const markerLabel = `${ch.stain} ${ch.name}`;
      if (
        DIM_ACTIVATION_MARKER_RE.test(markerLabel) &&
        !fmoSet.has(ch.name.toLowerCase()) &&
        !fmoSet.has(ch.stain.toLowerCase())
      ) {
        issues.push({
          severity: 'info',
          category: 'controls',
          channel: ch.name,
          message: `No FMO control provided for continuum/activation marker ${ch.stain || ch.name}`,
          recommendation: 'Include an FMO control tube to validate positive threshold leakage <= 1%.',
        });
      }
    }
  }

  const penalty = issues.reduce(
    (sum, iss) => sum + (iss.severity === 'error' ? 22 : iss.severity === 'warn' ? 9 : 2),
    0,
  );
  const score = Math.max(0, Math.min(100, 100 - penalty));
  const status: PanelDiagnosticsResult['status'] = issues.some((i) => i.severity === 'error')
    ? 'fail'
    : issues.some((i) => i.severity === 'warn')
      ? 'warn'
      : 'pass';

  return {
    sampleName: dataset.sampleName,
    modality: dataset.modality,
    status,
    score,
    issues,
    marginReport,
    ssmHotspots: ssmHotspots.slice(0, 12),
  };
}

export interface CohortSampleItem {
  id: string;
  dataset: FcsDataset;
  /** Optional PeacoQC / exclusion mask propagated into evaluateGateDag and computePopulationStats. */
  rootMask?: Uint8Array | null;
  /** Optional independent biological replicate / donor ID to aggregate technical replicates before t-testing. */
  unitId?: string;
}

function inferBiologicalUnitId(
  item: CohortSampleItem,
  unitIdBySample?: Record<string, string>,
): { unitId: string; inferredTechRep: boolean } {
  const explicit = item.unitId ?? unitIdBySample?.[item.id] ?? unitIdBySample?.[item.dataset.sampleName];
  if (explicit && explicit.trim().length > 0) {
    return { unitId: explicit.trim(), inferredTechRep: false };
  }
  const clean = item.dataset.sampleName.replace(/\.(fcs|lmd)$/i, '').trim();
  const techRepMatch = /^(.+?)[ _-]+(?:rep|replicate|tech|tube)[ _-]*\d+$/i.exec(clean);
  if (techRepMatch && techRepMatch[1].trim().length > 0) {
    return { unitId: techRepMatch[1].trim(), inferredTechRep: true };
  }
  return { unitId: item.id, inferredTechRep: false };
}

/** Compare population frequencies and channel MFIs between baseline and treatment cohorts. */
export function compareSamples(options: {
  baseline?: CohortSampleItem[];
  treatment?: CohortSampleItem[];
  /** Optional combined sample pool partitioned strictly via baselinePattern / treatmentPattern (never splits 50/50!). */
  samples?: CohortSampleItem[];
  baselinePattern?: string | RegExp;
  treatmentPattern?: string | RegExp;
  gates: readonly GateNode[];
  transforms?: Record<string, TransformSpec>;
  channels?: string[];
  minAbsDeltaPct?: number;
  /** If true, automatically runs PeacoQC on any sample lacking an explicit rootMask. */
  excludeQc?: boolean;
  minGoodFraction?: number;
  /** Optional compensation matrix applied safely (never double-compensates already-compensated datasets). */
  comp?: CompensationMatrix;
  /** Optional sampleId -> biological unit / donor map to prevent technical-replicate pseudoreplication (P1-FC-3). */
  unitIdBySample?: Record<string, string>;
}): CohortComparisonResult {
  let baselineItems: CohortSampleItem[] = options.baseline ?? [];
  let treatmentItems: CohortSampleItem[] = options.treatment ?? [];

  if (options.samples && (options.baselinePattern !== undefined || options.treatmentPattern !== undefined)) {
    if (options.baselinePattern === undefined || options.treatmentPattern === undefined) {
      throw new Error(
        'Cohort comparison with samples pool requires BOTH baselinePattern and treatmentPattern (refusing to fall back to an arbitrary 50/50 split)',
      );
    }
    baselineItems = options.samples.filter((s) => matchesCohortPattern(s, options.baselinePattern!));
    treatmentItems = options.samples.filter(
      (s) => !baselineItems.includes(s) && matchesCohortPattern(s, options.treatmentPattern!),
    );
    if (baselineItems.length === 0 || treatmentItems.length === 0) {
      throw new Error(
        `Cohort pattern matched ${baselineItems.length} baseline and ${treatmentItems.length} treatment sample(s) — refusing to fall back to an arbitrary 50/50 split`,
      );
    }
  }

  if (baselineItems.length === 0 || treatmentItems.length === 0) {
    throw new Error('Cohort comparison requires at least one baseline and one treatment sample');
  }

  const allItems = [...baselineItems, ...treatmentItems];
  const warnings: string[] = [];

  // Filter out gates referencing sample-local/missing channels (e.g. promoted Cluster_* gates absent on other samples)
  const compatibleIds = new Set<string>();
  const compatibleGates: GateNode[] = [];
  const remaining = [...options.gates];
  let progressed = true;
  while (progressed && remaining.length > 0) {
    progressed = false;
    for (let i = 0; i < remaining.length; ) {
      const g = remaining[i];
      const parentOk = !g.parentId || g.parentId === 'root' || compatibleIds.has(g.parentId);
      if (!parentOk) {
        i++;
        continue;
      }
      let gateOk = true;
      if (g.type === 'boolean') {
        gateOk = g.refs.length > 0 && g.refs.every((r) => compatibleIds.has(r));
      } else {
        for (const item of allItems) {
          if (resolveChannelIndex(item.dataset, g.xChannel) < 0) {
            gateOk = false;
            break;
          }
          if (g.type !== 'range' && resolveChannelIndex(item.dataset, g.yChannel) < 0) {
            gateOk = false;
            break;
          }
        }
      }
      if (gateOk) {
        compatibleIds.add(g.id);
        compatibleGates.push(g);
        remaining.splice(i, 1);
        progressed = true;
      } else {
        i++;
      }
    }
  }

  const skippedGateIds = remaining.map((g) => g.id);
  if (skippedGateIds.length > 0) {
    warnings.push(
      `Skipped ${skippedGateIds.length} gate(s) (${skippedGateIds.join(', ')}) whose required channel(s) or parent gate are absent from one or more cohort samples.`,
    );
  }

  let qcExcluded = Boolean(options.excludeQc);
  const evalCohort = (items: CohortSampleItem[]) =>
    items.map((item) => {
      let rootMask: Uint8Array | null = item.rootMask ?? null;
      if (rootMask !== null) {
        qcExcluded = true;
      } else if (options.excludeQc) {
        rootMask = runTimeSeriesQc(item.dataset, { minGoodFraction: options.minGoodFraction }).mask;
      }
      const evalDs = ensureCompensated(item.dataset, options.comp);
      const ev = evaluateGateDag(evalDs, compatibleGates, {
        transforms: options.transforms,
        rootMask,
      });
      const stats = computePopulationStats(evalDs, compatibleGates, {
        transforms: options.transforms,
        evaluation: ev,
        channels: options.channels,
        rootMask,
      });
      return new Map(stats.map((s) => [s.gateId, s]));
    });

  const baseMaps = evalCohort(baselineItems);
  const treatMaps = evalCohort(treatmentItems);
  const populations: CohortShiftRow[] = [];

  const baseUnits = baselineItems.map((it) => inferBiologicalUnitId(it, options.unitIdBySample));
  const treatUnits = treatmentItems.map((it) => inferBiologicalUnitId(it, options.unitIdBySample));
  const baseDistinctUnits = new Set(baseUnits.map((u) => u.unitId));
  const treatDistinctUnits = new Set(treatUnits.map((u) => u.unitId));
  const collapsedTechReps =
    baseDistinctUnits.size < baselineItems.length || treatDistinctUnits.size < treatmentItems.length;
  if (collapsedTechReps) {
    warnings.push(
      `Aggregated technical replicates by biological unit before hypothesis testing (baseline ${baselineItems.length} sample(s) -> ${baseDistinctUnits.size} biological unit(s); treatment ${treatmentItems.length} sample(s) -> ${treatDistinctUnits.size} biological unit(s)).`,
    );
  }

  const aggregateByUnit = (
    maps: Array<Map<string, PopulationStats>>,
    units: Array<{ unitId: string }>,
    extract: (st: PopulationStats | undefined) => number | null,
  ): number[] => {
    const byUnit = new Map<string, number[]>();
    for (let i = 0; i < maps.length; i++) {
      const v = extract(maps[i].get(currentGateId));
      if (v !== null && Number.isFinite(v)) {
        const u = units[i].unitId;
        const arr = byUnit.get(u) ?? [];
        arr.push(v);
        byUnit.set(u, arr);
      }
    }
    return [...byUnit.values()].map((vs) => vs.reduce((s, x) => s + x, 0) / vs.length);
  };

  let currentGateId = '';
  for (const gate of compatibleGates) {
    currentGateId = gate.id;
    const basePcts = aggregateByUnit(baseMaps, baseUnits, (st) =>
      st && st.parentCount > 0 && st.pctParent !== null ? st.pctParent : null,
    );
    const treatPcts = aggregateByUnit(treatMaps, treatUnits, (st) =>
      st && st.parentCount > 0 && st.pctParent !== null ? st.pctParent : null,
    );
    if (basePcts.length === 0 || treatPcts.length === 0) continue;

    const baselineMeanPct = basePcts.reduce((s, v) => s + v, 0) / basePcts.length;
    const treatmentMeanPct = treatPcts.reduce((s, v) => s + v, 0) / treatPcts.length;
    const deltaPctParent = treatmentMeanPct - baselineMeanPct;
    const log2FoldChange =
      baselineMeanPct > 0.01 && treatmentMeanPct > 0.01
        ? Math.log2(treatmentMeanPct / baselineMeanPct)
        : null;
    const pValue = basePcts.length >= 2 && treatPcts.length >= 2 ? welchTTestPValue(basePcts, treatPcts) : null;

    const mfiFoldChanges: Record<string, number> = Object.create(null);
    const allMaps = [...baseMaps, ...treatMaps];
    const firstChs = Object.keys(allMaps[0]?.get(gate.id)?.channels ?? {});
    const commonChannels = firstChs.filter((ch) =>
      allMaps.every((m) => {
        const gSt = m.get(gate.id);
        return !gSt || gSt.count === 0 || Object.hasOwn(gSt.channels, ch);
      }),
    );
    for (const chName of commonChannels) {
      const baseMedians = aggregateByUnit(baseMaps, baseUnits, (st) => {
        const ch = st?.channels[chName];
        const v = ch?.median ?? ch?.mean;
        return typeof v === 'number' && Number.isFinite(v) ? v : null;
      });
      const treatMedians = aggregateByUnit(treatMaps, treatUnits, (st) => {
        const ch = st?.channels[chName];
        const v = ch?.median ?? ch?.mean;
        return typeof v === 'number' && Number.isFinite(v) ? v : null;
      });
      if (baseMedians.length > 0 && treatMedians.length > 0) {
        const bCenter = baseMedians.reduce((s, v) => s + v, 0) / baseMedians.length;
        const tCenter = treatMedians.reduce((s, v) => s + v, 0) / treatMedians.length;
        // Require strictly positive centers so negative compensated backgrounds never produce nonsensical ratios
        if (bCenter > 1e-6 && tCenter > 0) {
          mfiFoldChanges[chName] = Number((tCenter / bCenter).toFixed(3));
        }
      }
    }

    populations.push({
      gateId: gate.id,
      gateName: gate.name,
      baselineMeanPct: Number(baselineMeanPct.toFixed(2)),
      treatmentMeanPct: Number(treatmentMeanPct.toFixed(2)),
      deltaPctParent: Number(deltaPctParent.toFixed(2)),
      log2FoldChange: log2FoldChange === null ? null : Number(log2FoldChange.toFixed(3)),
      pValue,
      qValue: null,
      mfiFoldChanges,
    });
  }

  // Apply Benjamini-Hochberg FDR adjustment across all tested gates
  const qValues = benjaminiHochberg(populations.map((p) => p.pValue));
  for (let i = 0; i < populations.length; i++) {
    populations[i].qValue = qValues[i];
  }

  const unreplicated = baseDistinctUnits.size < 2 || treatDistinctUnits.size < 2;
  if (unreplicated) {
    warnings.push(
      `Unreplicated comparison (baseline biological n=${baseDistinctUnits.size}, treatment biological n=${treatDistinctUnits.size}): statistical significance (p/q-values) cannot be computed.`,
    );
  }

  const minDelta = options.minAbsDeltaPct ?? 0;
  const topShifts = [...populations]
    .filter((p) => Math.abs(p.deltaPctParent) >= minDelta)
    .sort((a, b) => Math.abs(b.deltaPctParent) - Math.abs(a.deltaPctParent));

  const findings = topShifts.slice(0, 5).map((sh) => {
    const dir = sh.deltaPctParent >= 0 ? 'increased' : 'decreased';
    const sign = sh.deltaPctParent >= 0 ? '+' : '';
    const fc = sh.log2FoldChange !== null ? ` (log2FC ${sh.log2FoldChange >= 0 ? '+' : ''}${sh.log2FoldChange})` : '';
    const statNote = unreplicated
      ? ` [unreplicated n=${baselineItems.length} vs ${treatmentItems.length}]`
      : sh.qValue !== null && sh.qValue !== undefined
        ? ` [p=${sh.pValue?.toFixed(4)}, q=${sh.qValue.toFixed(4)}]`
        : '';
    return `${sh.gateName} ${dir} from ${sh.baselineMeanPct}% to ${sh.treatmentMeanPct}% of parent (${sign}${sh.deltaPctParent}%${fc})${statNote}.`;
  });

  return {
    baselineIds: baselineItems.map((b) => b.id),
    treatmentIds: treatmentItems.map((t) => t.id),
    populations,
    topShifts,
    findings,
    skippedGateIds,
    warnings,
    qcExcluded,
  };
}

/** Run an end-to-end deterministic study pipeline across loaded samples and controls. */
export function analyzeStudy(options: {
  datasets: Map<string, FcsDataset>;
  workspace: FlowCytoWorkspace;
  sampleIds?: string[];
  templateId?: string;
  minGoodFraction?: number;
  applyToWorkspace?: boolean;
  runComparison?: boolean;
  channels?: string[];
  /** Explicit cohort sample IDs for baseline vs treatment comparison (overrides label heuristics). */
  baselineIds?: string[];
  treatmentIds?: string[];
  /** Explicit cohort patterns (substring/RegExp) matched against sample ID / filename / $SRC. */
  baselinePattern?: string | RegExp;
  treatmentPattern?: string | RegExp;
  /** Whether to propagate PeacoQC exclusion masks into gating, stats, and cohort comparison (default true). */
  excludeQc?: boolean;
}): StudyAnalysisResult {
  const keys =
    options.sampleIds && options.sampleIds.length > 0
      ? options.sampleIds
      : Array.from(options.datasets.keys());
  if (keys.length === 0) {
    throw new Error('analyze_study requires at least one loaded dataset');
  }

  const entries = keys.map((id) => {
    const ds = options.datasets.get(id);
    if (!ds) throw new Error(`Unknown dataset "${id}" in analyze_study`);
    return { id, dataset: ds, role: classifySampleRole(ds) };
  });

  const studyWarnings: string[] = [];
  const bioSamples = entries.filter((e) => e.role === 'sample');
  const activeSamples = bioSamples.length > 0 ? bioSamples : entries;
  const fmoEntries = entries.filter((e) => e.role === 'fmo');
  const unstainedEntry = entries.find((e) => e.role === 'unstained');
  const primary = activeSamples[0];

  // Run PeacoQC on raw pre-compensation datasets for ALL entries (controls included, never fabricating qcPassed=true)
  const minGood = options.minGoodFraction ?? 0.85;
  const excludeQc = options.excludeQc !== false;
  const qcMap = new Map<string, QcResult>();
  for (const e of entries) {
    qcMap.set(e.id, runTimeSeriesQc(e.dataset, { minGoodFraction: minGood }));
  }

  let primaryDs = primary.dataset;
  let activeComp = options.workspace.compensationMatrices.at(-1);
  const primaryPreComp = isAlreadyCompensated(primaryDs);
  let compensationApplied = primaryPreComp || options.workspace.compensationMatrices.length > 0;

  if (!activeComp && primaryDs.spillover && primaryDs.modality === 'conventional' && !primaryPreComp) {
    const matrix = buildCompensationMatrix(primaryDs.spillover);
    primaryDs = ensureCompensated(primaryDs, matrix);
    activeComp = matrix;
    compensationApplied = true;
    if (options.applyToWorkspace !== false) {
      options.workspace.compensationMatrices.push(matrix);
    }
  } else if (activeComp && primaryDs.modality === 'conventional') {
    if (primaryPreComp) {
      studyWarnings.push(
        `Primary sample "${primaryDs.sampleName}" is already marked compensated; skipped re-applying spillover matrix to prevent double-compensation.`,
      );
    }
    primaryDs = ensureCompensated(primaryDs, activeComp);
    compensationApplied = true;
  }

  const resolveFmoChannel = (fmoDs: FcsDataset): string | undefined => {
    const stem = fmoDs.sampleName.replace(/\.(?:fcs|lmd)$/i, '');
    const tryTokens = (segment: string): string | undefined => {
      const tokens = segment.split(/[\s_/-]+/).filter((t) => t.length > 0 && t.toLowerCase() !== 'fmo');
      // Try hyphenated pairs first (e.g. HLA-DR, PD-1, BV605-A, PE-Cy7) before single tokens
      for (let i = 0; i < tokens.length - 1; i++) {
        const pair = `${tokens[i]}-${tokens[i + 1]}`;
        const idx = resolveChannelIndex(primaryDs, pair);
        if (idx >= 0 && !primaryDs.channels[idx].isScatterOrTime) return primaryDs.channels[idx].name;
      }
      for (const part of tokens) {
        const idx = resolveChannelIndex(primaryDs, part);
        if (idx >= 0 && !primaryDs.channels[idx].isScatterOrTime) return primaryDs.channels[idx].name;
      }
      return undefined;
    };
    const afterMatch = /(?:^|[\s_/-])FMO(?:[\s_/-]+(.*))$/i.exec(stem);
    if (afterMatch?.[1]) {
      const hit = tryTokens(afterMatch[1]);
      if (hit) return hit;
    }
    const beforeMatch = /^(.*?)[\s_/-]+FMO(?:$|[\s_/-])/i.exec(stem);
    if (beforeMatch?.[1]) {
      const hit = tryTokens(beforeMatch[1]);
      if (hit) return hit;
    }
    return tryTokens(stem);
  };

  // Compensate FMO & unstained controls safely BEFORE auto-gating and FMO boundary checks
  const fmoChannels: string[] = [];
  const fmoDatasets: Record<string, FcsDataset> = Object.create(null);
  const compUnstained = unstainedEntry
    ? ensureCompensated(unstainedEntry.dataset, activeComp)
    : undefined;
  for (const f of fmoEntries) {
    const chName = resolveFmoChannel(f.dataset);
    if (chName) {
      fmoChannels.push(chName);
      fmoDatasets[chName] = ensureCompensated(f.dataset, activeComp);
    }
  }

  const primaryQc = qcMap.get(primary.id)!;
  const primaryRootMask = excludeQc ? primaryQc.mask : null;

  let gates = options.workspace.gates;
  if (gates.length === 0) {
    if (options.templateId) {
      const pack = BUILTIN_GATING_TEMPLATES.find((t) => t.id === options.templateId);
      if (!pack) {
        throw new Error(`Unknown template "${options.templateId}"`);
      }
      gates = applyGateTemplate(primaryDs, pack, {
        transforms: options.workspace.transforms,
        rootMask: primaryRootMask,
      }).gates;
    } else {
      gates = proposeGatingStrategy(primaryDs, {
        transforms: options.workspace.transforms,
        rootMask: primaryRootMask,
        unstainedDataset: compUnstained,
        fmoDatasets,
      }).map((p) => p.gate);
    }
    if (options.applyToWorkspace !== false) {
      options.workspace.gates = gates;
    }
  }

  const evalRes = evaluateGateDag(primaryDs, gates, {
    transforms: options.workspace.transforms,
    rootMask: primaryRootMask,
  });
  const populationStats = computePopulationStats(primaryDs, gates, {
    evaluation: evalRes,
    channels: options.channels,
    transforms: options.workspace.transforms,
    rootMask: primaryRootMask,
  });

  // FMO boundary validation: target POSITIVE-polarity gate (and union Q1+Q2 or Q2+Q3 for 2D quadrant families!)
  const fmoChecks: FmoValidationResult[] = [];
  for (const f of fmoEntries) {
    const chName = resolveFmoChannel(f.dataset);
    if (!chName) continue;
    const fmoComp = fmoDatasets[chName] ?? ensureCompensated(f.dataset, activeComp);

    const matchingGates = gates.filter(
      (g) =>
        g.type !== 'boolean' &&
        (g.xChannel === chName || ('yChannel' in g && g.yChannel === chName)),
    );
    if (matchingGates.length === 0) continue;

    // Check for 2D quadrant family on chName: aggregate both positive quadrants via transient OR gate
    const quadGates = matchingGates.filter(
      (g): g is Extract<GateNode, { type: 'quadrant' }> => g.type === 'quadrant',
    );
    let targetGate: GateNode | undefined;
    let extraGates: GateNode[] = [];

    if (quadGates.length >= 2) {
      const refQuad = quadGates[0];
      const family = quadGates.filter(
        (q) =>
          q.parentId === refQuad.parentId &&
          q.xChannel === refQuad.xChannel &&
          q.yChannel === refQuad.yChannel,
      );
      const isYAxis = refQuad.yChannel === chName;
      const posRegions = isYAxis ? new Set(['Q1', 'Q2']) : new Set(['Q2', 'Q3']);
      const posQuads = family.filter((q) => posRegions.has(q.region));
      if (posQuads.length >= 2) {
        const unionGate: GateNode = {
          id: `__fmo_pos_${chName}`,
          name: `${chName}+ (${Array.from(posRegions).join(' ∪ ')})`,
          parentId: refQuad.parentId,
          type: 'boolean',
          op: 'OR',
          refs: posQuads.map((q) => q.id),
        };
        targetGate = unionGate;
        extraGates = [unionGate];
      } else if (posQuads.length === 1) {
        targetGate = posQuads[0];
      }
    }

    if (!targetGate) {
      // Prefer a positive-polarity rectangle/range gate over a negative exclusion gate (e.g. CD3+ over CD3- B cells)
      const isPositiveForChannel = (g: GateNode): boolean => {
        if (g.type === 'range') return g.xChannel === chName && g.min > 0.05 && g.max >= 0.85;
        if (g.type === 'rectangle') {
          if (g.xChannel === chName) return g.xMin > 0.05 && g.xMax >= 0.85;
          if (g.yChannel === chName) return g.yMin > 0.05 && g.yMax >= 0.85;
        }
        return !/live|neg/i.test(g.name);
      };
      targetGate = matchingGates.find(isPositiveForChannel) ?? matchingGates[0];
    }

    fmoChecks.push(
      checkFmoBoundary({
        fmoDataset: fmoComp,
        gate: targetGate,
        allGates: extraGates.length > 0 ? [...gates, ...extraGates] : gates,
        channel: chName,
        transforms: options.workspace.transforms,
      }),
    );
  }

  // Cohort comparison: use explicit IDs, explicit patterns, workspace groups, or semantic cohort labels.
  // NEVER silently fall back to an arbitrary 50/50 split when cohorts are unspecified or zero-match!
  let comparison: CohortComparisonResult | undefined;
  let comparisonSkippedReason: string | undefined;

  if (options.runComparison !== false && activeSamples.length >= 2 && gates.length > 0) {
    const prepared: CohortSampleItem[] = activeSamples.map((s) => ({
      id: s.id,
      dataset: s.id === primary.id ? primaryDs : ensureCompensated(s.dataset, activeComp),
      rootMask: excludeQc ? qcMap.get(s.id)?.mask ?? null : null,
    }));

    let baselineCohort: CohortSampleItem[] = [];
    let treatmentCohort: CohortSampleItem[] = [];

    const hasExplicitIds =
      options.baselineIds !== undefined || options.treatmentIds !== undefined;
    const hasExplicitPatterns =
      options.baselinePattern !== undefined || options.treatmentPattern !== undefined;

    if (hasExplicitIds) {
      const bSet = new Set(options.baselineIds ?? []);
      const tSet = new Set(options.treatmentIds ?? []);
      baselineCohort = prepared.filter((s) => bSet.has(s.id));
      treatmentCohort = prepared.filter((s) => tSet.has(s.id));
      if (baselineCohort.length === 0 || treatmentCohort.length === 0) {
        comparisonSkippedReason = `Explicit baselineIds/treatmentIds matched ${baselineCohort.length} baseline and ${treatmentCohort.length} treatment sample(s); skipped comparison rather than falling back to a 50/50 split.`;
        studyWarnings.push(comparisonSkippedReason);
      }
    } else if (hasExplicitPatterns) {
      if (options.baselinePattern === undefined || options.treatmentPattern === undefined) {
        comparisonSkippedReason =
          'Both baselinePattern and treatmentPattern must be provided together; skipped comparison rather than falling back to a 50/50 split.';
        studyWarnings.push(comparisonSkippedReason);
      } else {
        baselineCohort = prepared.filter((s) => matchesCohortPattern(s, options.baselinePattern!));
        treatmentCohort = prepared.filter(
          (s) => !baselineCohort.includes(s) && matchesCohortPattern(s, options.treatmentPattern!),
        );
        if (baselineCohort.length === 0 || treatmentCohort.length === 0) {
          comparisonSkippedReason = `Explicit baselinePattern/treatmentPattern matched ${baselineCohort.length} baseline and ${treatmentCohort.length} treatment sample(s); skipped comparison rather than falling back to a 50/50 split.`;
          studyWarnings.push(comparisonSkippedReason);
        }
      }
    } else {
      // Check workspace.groups if >= 2 non-empty groups cover activeSamples
      const groupBuckets = new Map<string, CohortSampleItem[]>();
      if (options.workspace.groups && options.workspace.groups.length >= 2) {
        const sampleGroupMap = new Map(
          options.workspace.samples
            .filter((ws) => ws.groupId)
            .map((ws) => [ws.id, ws.groupId!]),
        );
        for (const item of prepared) {
          const gid = sampleGroupMap.get(item.id);
          if (gid) {
            const list = groupBuckets.get(gid) ?? [];
            list.push(item);
            groupBuckets.set(gid, list);
          }
        }
      }
      const nonEmptyGroups = [...groupBuckets.values()].filter((g) => g.length > 0);
      if (nonEmptyGroups.length === 2) {
        baselineCohort = nonEmptyGroups[0];
        treatmentCohort = nonEmptyGroups[1];
      } else if (nonEmptyGroups.length > 2) {
        comparisonSkippedReason = `Workspace defines ${nonEmptyGroups.length} non-empty sample groups; skipped pairwise 2-group comparison to avoid silently dropping groups 3..${nonEmptyGroups.length}. Pass explicit baselineIds/treatmentIds or use cohort_stats (multi-group-anova / multi-group-kruskal).`;
        studyWarnings.push(comparisonSkippedReason);
      } else {
        // Semantic cohort inference from sample ID / filename / $SRC (never arbitrary 50/50!)
        for (const item of prepared) {
          const label = `${item.id} ${item.dataset.sampleName} ${item.dataset.keywords.$SRC ?? ''}`;
          const isBase = BASELINE_COHORT_RE.test(label);
          const isTreat = TREATMENT_COHORT_RE.test(label);
          if (isBase && !isTreat) baselineCohort.push(item);
          else if (isTreat && !isBase) treatmentCohort.push(item);
        }
        if (baselineCohort.length === 0 || treatmentCohort.length === 0) {
          comparisonSkippedReason =
            'No explicit cohort assignment (baselineIds/treatmentIds/patterns/workspace groups) or recognizable baseline vs treatment labels detected among samples; skipped cohort comparison rather than splitting arbitrarily 50/50.';
          studyWarnings.push(comparisonSkippedReason);
        }
      }
    }

    if (baselineCohort.length > 0 && treatmentCohort.length > 0) {
      const unitIdBySample: Record<string, string> = {};
      for (const m of options.workspace.sampleMetadata ?? []) {
        if (m.donor) {
          unitIdBySample[m.sampleId] = m.donor;
          unitIdBySample[m.sampleName] = m.donor;
        }
      }
      comparison = compareSamples({
        baseline: baselineCohort,
        treatment: treatmentCohort,
        gates,
        transforms: options.workspace.transforms,
        channels: options.channels,
        excludeQc: false, // rootMask is already explicitly attached per sample above
        unitIdBySample,
      });
      if (comparison.warnings && comparison.warnings.length > 0) {
        studyWarnings.push(...comparison.warnings);
      }
    }
  }

  const diagnostics = diagnosePanel(primaryDs, {
    comp: activeComp,
    model: options.workspace.unmixingModels.at(-1),
    transforms: options.workspace.transforms,
    fmoChannels,
    qc: primaryQc,
  });

  const keyFindings: string[] = [
    `Primary sample "${primaryDs.sampleName}" (${primaryDs.modality}) retains ${(primaryQc.goodEventFraction * 100).toFixed(1)}% good events (${primaryQc.passed ? 'QC PASS' : 'QC WARN'}).`,
  ];
  const leafPop = populationStats.filter((s) => s.gateId !== 'root').slice(-2);
  for (const st of leafPop) {
    const pctStr = st.pctParent !== null ? `${st.pctParent.toFixed(1)}% of parent` : 'N/A (empty parent)';
    keyFindings.push(`${st.gateName}: ${st.count.toLocaleString()} events (${pctStr}).`);
  }
  if (comparison?.findings[0]) {
    keyFindings.push(comparison.findings[0]);
  }
  if (fmoChecks.length > 0) {
    const passed = fmoChecks.filter((c) => c.passed).length;
    keyFindings.push(`FMO boundary validation: ${passed}/${fmoChecks.length} gates passed <= 1% leakage.`);
  }

  const recommendedNextSteps: string[] = [];
  for (const iss of diagnostics.issues.slice(0, 3)) {
    recommendedNextSteps.push(iss.recommendation);
  }
  if (recommendedNextSteps.length === 0) {
    recommendedNextSteps.push('Export results via Prism (.pzfx), Notion Markdown/API, or vector SVG/PDF figure layout.');
  }

  const { mask: _mask, ...qcSummary } = primaryQc;

  return {
    modality: primaryDs.modality,
    primarySampleId: primary.id,
    samples: entries.map((e) => {
      const q = qcMap.get(e.id);
      return {
        sampleId: e.id,
        name: e.dataset.sampleName,
        role: e.role,
        modality: e.dataset.modality,
        eventCount: e.dataset.eventCount,
        qcPassed: q ? q.passed : false,
        qcGoodFraction: q ? q.goodEventFraction : 0,
      };
    }),
    compensationApplied,
    gateCount: gates.length,
    qc: qcSummary,
    populationStats,
    fmoChecks,
    comparison,
    comparisonSkippedReason,
    diagnostics,
    keyFindings,
    recommendedNextSteps,
    warnings: studyWarnings,
  };
}
