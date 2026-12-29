import {
  buildClusterHeatmap,
  computeLeidenFromMatrix,
  computePcaFromMatrix,
  computeUmapFromMatrix,
  defaultFeatureChannelIndices,
  nearestSomNode,
  subsampleIndices,
  trainFlowSomFromMatrix,
} from './dimred.js';
import { resolveChannelIndex } from './gating.js';
import { defaultTransformForChannel, transformColumn } from './transforms.js';
import type { ChannelMeta, FcsDataset, TransformSpec } from './types.js';

const DEFAULT_EVENTS_PER_SAMPLE = 2000;
const DEFAULT_MIN_CELLS_PER_SAMPLE = 5;
const UNASSIGNED_CONDITION = 'Unassigned';
const PROJECTION_CHUNK_EVENTS = 65536;

export interface CohortSampleInput {
  sampleId: string;
  sampleName: string;
  /** Datasets must share one compensation state (all compensated / unmixed the same way, or all raw). */
  dataset: FcsDataset;
  /** Optional per-event inclusion mask (non-zero = eligible), e.g. a gate or QC mask */
  mask?: Uint8Array | null;
  condition?: string;
  donor?: string;
  batch?: string;
}

export interface CohortSampleSummary {
  sampleId: string;
  sampleName: string;
  condition?: string;
  donor?: string;
  batch?: string;
  /** Events passing the sample mask, before subsampling */
  eligibleCount: number;
  /** Events contributed to the concatenated matrix */
  sampledCount: number;
}

export interface CohortConcatResult {
  /** Row-major totalEvents x channels.length matrix of transformed (not z-scored) values */
  data: Float32Array;
  channels: string[];
  /** Biological $PnS marker labels aligned to `channels` (empty string when unannotated) */
  stains?: string[];
  totalEvents: number;
  /** Per row: index into `sampleSummaries` (NOT an event index, unlike DimRedResult.sampleIndices) */
  sampleIndices: Uint32Array;
  /** Per row: original event index within that sample's dataset */
  eventIndices: Uint32Array;
  sampleSummaries: CohortSampleSummary[];
  /** The single resolved transform applied to each channel in every sample */
  transforms: Record<string, TransformSpec>;
  seed: number;
  warnings: string[];
}

/** JSON-serializable FlowSOM model that maps any sample onto the same permanent clusters. */
export interface FlowSomCodebook {
  schemaVersion: 1;
  channels: string[];
  /** Biological $PnS marker labels aligned to `channels` (checked on projection to block fluorochrome swaps) */
  stains?: string[];
  /** Compensation / spectral-unmixing state of training samples (warned on mismatch at projection) */
  compensated?: boolean;
  transforms: Record<string, TransformSpec>;
  gridWidth: number;
  gridHeight: number;
  metaClusterCount: number;
  /** Per-channel mean of the transformed training events (weights live in z-score space) */
  featureMeans: number[];
  /** Per-channel SD of the transformed training events; 0 marks a constant channel that is ignored */
  featureSds: number[];
  /** Row-major nodes (y * gridWidth + x), each a z-scored weight per channel */
  codebookWeights: number[][];
  nodeToMetaCluster: number[];
  seed: number;
  clusterLabels?: string[];
}

export interface FlowSomAssignment {
  /** Per-event metacluster (-1 = excluded by mask) */
  clusterIds: Int32Array;
  /** Per-event SOM node (-1 = excluded by mask) */
  nodeIds: Int32Array;
  assignedCount: number;
  clusterCounts: number[];
  /** Percent of assigned events per metacluster */
  clusterPct: number[];
  /** Projection provenance/QC warnings (compensation mismatch, ignored zero-SD channels, overridden stain mismatch) */
  warnings?: string[];
}

export interface CohortConditionSummary {
  condition: string;
  sampleIds: string[];
  sampledCount: number;
  /** Pooled event count per cluster */
  clusterCounts: number[];
  /** Mean across samples of the per-sample cluster percentage */
  meanPct: number[];
  /** SD across samples of the per-sample cluster percentage (null with fewer than 2 samples) */
  sdPct: Array<number | null>;
}

export interface DifferentialAbundanceRow {
  cluster: number;
  clusterLabel: string;
  /** Independent replicates (donors, or samples without a donor) entering the test; pairs if paired */
  nBaseline: number;
  nTreatment: number;
  baselineMeanPct: number;
  treatmentMeanPct: number;
  /** Treatment - baseline, in percentage points of sample */
  deltaPct: number;
  log2FoldChange: number;
  /** Two-sided t-test on per-replicate percentages (null when unreplicated or without variance) */
  pValue: number | null;
  /** Benjamini-Hochberg across all testable clusters */
  qValue: number | null;
}

export interface DifferentialStateRow {
  cluster: number;
  clusterLabel: string;
  channel: string;
  nBaseline: number;
  nTreatment: number;
  /** Mean of per-replicate cluster medians, in transformed units (null when no replicate has enough cells) */
  baselineMedian: number | null;
  treatmentMedian: number | null;
  deltaMedian: number | null;
  pValue: number | null;
  /** Benjamini-Hochberg across all testable cluster x marker pairs */
  qValue: number | null;
}

export interface CohortDifferentialResult {
  baselineCondition: string;
  treatmentCondition: string;
  test: 'welch' | 'paired';
  differentialAbundance: DifferentialAbundanceRow[];
  differentialState: DifferentialStateRow[];
  warnings: string[];
}

export interface CohortHighDimResult {
  /** Concatenated matrix with per-event sample/event provenance; row i matches embedding & clusterIds */
  concat: CohortConcatResult;
  embeddingMethod: 'umap' | 'pca';
  /** Columnar embedding coordinates [dim0, dim1] */
  embedding: Float32Array[];
  explainedVarianceRatio?: number[];
  clusterMethod: 'flowsom' | 'leiden';
  clusterIds: Int32Array;
  clusterCount: number;
  clusterLabels: string[];
  clusterSizes: number[];
  heatmapMedians: number[][];
  heatmapZScores: number[][];
  /** Present for FlowSOM only: persist it to reproduce these clusters on any sample */
  codebook?: FlowSomCodebook;
  /** [sample][cluster] event counts */
  sampleClusterCounts: number[][];
  /** [sample][cluster] percent of that sample's sampled events */
  sampleClusterPct: number[][];
  /** [sample][cluster][channel] median transformed value (null when the sample has no such events) */
  sampleClusterMedians: Array<Array<Array<number | null>>>;
  conditionSummary: CohortConditionSummary[];
  /** Empty until filled from computeClusterDifferentialStats, which needs an explicit baseline & treatment */
  differentialAbundance: DifferentialAbundanceRow[];
  differentialState: DifferentialStateRow[];
  seed: number;
}

export interface ConcatenateCohortOptions {
  channels?: string[];
  /** Per-sample event budget (default 2000) */
  eventsPerSample?: number;
  /**
   * equal: up to `eventsPerSample` from every sample.
   * proportional: the same total budget split by each sample's eligible event count.
   */
  mode?: 'equal' | 'proportional';
  maxTotalEvents?: number;
  transforms?: Record<string, TransformSpec>;
  seed?: number;
}

export interface TrainFlowSomCodebookOptions {
  /** Channel name per matrix column */
  channels: string[];
  /** Optional biological $PnS marker names aligned to `channels` */
  stains?: string[];
  /** Optional compensation/unmixing provenance flag for the training samples */
  compensated?: boolean;
  /** Transform already applied to each column of `data` */
  transforms: Record<string, TransformSpec>;
  gridSize?: number;
  metaClusters?: number;
  /** Z-score channels before SOM training (default true; pass false to preserve transformed scale) */
  scale?: boolean;
  seed?: number;
  clusterLabels?: string[];
}

export interface RunCohortHighDimOptions extends ConcatenateCohortOptions {
  embeddingMethod?: 'umap' | 'pca';
  clusterMethod?: 'flowsom' | 'leiden';
  metaClusters?: number;
  gridSize?: number;
  /** Z-score channels before embedding/clustering (default true; pass false to preserve transformed scale) */
  scale?: boolean;
  nNeighbors?: number;
  nEpochs?: number;
  minDist?: number;
  /** Leiden resolution */
  resolution?: number;
}

export interface ClusterDifferentialOptions {
  baselineCondition: string;
  treatmentCondition: string;
  /** Pair baseline and treatment by donor (every tested sample then needs a donor) */
  paired?: boolean;
  /** Minimum events a sample needs in a cluster for its median to count toward differential state (default 5) */
  minCellsPerSample?: number;
}

function ownValue<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

function hashString(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

function countEligible(sample: CohortSampleInput): number {
  const { dataset, mask } = sample;
  if (!mask) return dataset.eventCount;
  if (mask.length !== dataset.eventCount) {
    throw new Error(
      `Mask length ${mask.length} does not match ${dataset.eventCount} events in sample "${sample.sampleId}"`,
    );
  }
  let count = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i] !== 0) count++;
  return count;
}

function isDatasetCompensated(ds: FcsDataset): boolean {
  return (
    ds.keywords?.FLOWCYTO_COMPENSATED?.toLowerCase() === 'true' ||
    ds.keywords?.FLOWCYTO_UNMIXED?.toLowerCase() === 'true'
  );
}

function normalizeStainLabel(stain: string | undefined): string {
  return (stain ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

interface CohortFeature {
  /** Query that resolves to the intended column in every sample */
  label: string;
  /** Channel or marker name as originally requested */
  query: string;
  /** Canonical biological $PnS stain label (empty if unannotated or inconsistent across samples) */
  stain: string;
  /** Column index per sample */
  columns: number[];
}

function resolveCohortFeatures(
  samples: readonly CohortSampleInput[],
  requested: readonly string[] | undefined,
  warnings: string[],
): CohortFeature[] {
  const explicit = requested !== undefined && requested.length > 0;
  const queries = explicit
    ? requested
    : defaultFeatureChannelIndices(samples[0].dataset).map((i) => samples[0].dataset.channels[i].name);

  const features: CohortFeature[] = [];
  const seenColumns = new Set<string>();
  const dropped: string[] = [];
  for (const query of queries) {
    const columns = samples.map((s) => resolveChannelIndex(s.dataset, query));
    const missing = samples.filter((_, s) => columns[s] < 0).map((s) => s.sampleId);
    if (missing.length > 0) {
      if (explicit) {
        throw new Error(`Channel "${query}" is missing from cohort sample(s): ${missing.join(', ')}`);
      }
      dropped.push(query);
      continue;
    }
    const key = columns.join(',');
    if (seenColumns.has(key)) continue;
    seenColumns.add(key);

    const metas = samples.map((s, idx) => s.dataset.channels[columns[idx]]);
    // Prefer the detector name, but only if it finds the same column everywhere; otherwise a marker query
    // such as "CD3" that sits on different detectors must stay "CD3"
    const name = metas[0].name;
    const nameIsStable = samples.every((s, idx) => resolveChannelIndex(s.dataset, name) === columns[idx]);
    const label = nameIsStable ? name : query;
    const rawStains = metas.map((m) => m.stain.trim()).filter((v) => v.length > 0);
    const stains = new Set(rawStains.map((v) => normalizeStainLabel(v)).filter((v) => v.length > 0));
    if (stains.size > 1) {
      warnings.push(
        `Channel "${label}" carries different marker labels across samples (${[
          ...new Set(rawStains),
        ].join(', ')}); confirm the panels match.`,
      );
    }
    const canonicalStain = stains.size === 1 ? rawStains[0] : '';
    features.push({ label, query, stain: canonicalStain, columns });
  }
  if (dropped.length > 0) {
    warnings.push(`Skipped channel(s) absent from one or more samples: ${dropped.join(', ')}.`);
  }
  if (features.length === 0) {
    throw new Error('No feature channels are shared by every cohort sample');
  }
  return features;
}

/** Largest-remainder split of `total` proportional to `weights`, never exceeding any weight. */
function proportionalQuotas(weights: readonly number[], total: number): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= total) return [...weights];
  const exact = weights.map((w) => (w * total) / sum);
  const quotas = exact.map(Math.floor);
  const leftover = total - quotas.reduce((a, b) => a + b, 0);
  const order = weights
    .map((_, i) => i)
    .sort((a, b) => exact[b] - quotas[b] - (exact[a] - quotas[a]) || a - b);
  for (let i = 0; i < leftover; i++) quotas[order[i]]++;
  return quotas;
}

function positiveIntOr(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (value === Infinity) return Infinity;
  const v = Math.floor(value);
  if (!(v >= 1)) throw new Error(`${name} must be at least 1 (received ${value})`);
  return v;
}

/**
 * Subsample and concatenate multiple samples into one transformed feature matrix with exact
 * per-event provenance. Each channel uses a single transform across the whole cohort.
 */
export function concatenateCohort(
  samples: readonly CohortSampleInput[],
  options: ConcatenateCohortOptions = {},
): CohortConcatResult {
  if (samples.length === 0) throw new Error('Cohort analysis requires at least one sample');
  const ids = new Set<string>();
  for (const s of samples) {
    if (ids.has(s.sampleId)) throw new Error(`Duplicate cohort sampleId "${s.sampleId}"`);
    ids.add(s.sampleId);
  }

  const seed = options.seed ?? 42;
  const warnings: string[] = [];
  const features = resolveCohortFeatures(samples, options.channels, warnings);
  if (new Set(samples.map((s) => s.dataset.modality)).size > 1) {
    warnings.push('Cohort mixes acquisition modalities; one transform per channel is applied to all samples.');
  }
  if (new Set(samples.map((s) => isDatasetCompensated(s.dataset))).size > 1) {
    warnings.push('Cohort mixes compensated and uncompensated samples; compensate all of them first.');
  }

  const eligible = samples.map(countEligible);
  const perSample = positiveIntOr(options.eventsPerSample, DEFAULT_EVENTS_PER_SAMPLE, 'eventsPerSample');
  const maxTotal = positiveIntOr(options.maxTotalEvents, Infinity, 'maxTotalEvents');
  let quotas: number[];
  if ((options.mode ?? 'equal') === 'equal') {
    if (maxTotal < samples.length) {
      throw new Error(
        `maxTotalEvents (${maxTotal}) must be at least the number of samples (${samples.length}) in equal mode`,
      );
    }
    const cap = Math.min(perSample, Math.floor(maxTotal / samples.length));
    quotas = eligible.map((e) => Math.min(e, cap));
    const short = samples.filter((_, s) => eligible[s] < cap && cap !== Infinity).map((s) => s.sampleId);
    if (short.length > 0) {
      warnings.push(`Sample(s) with fewer than ${cap} eligible events contribute all they have: ${short.join(', ')}.`);
    }
  } else {
    quotas = proportionalQuotas(eligible, Math.min(perSample * samples.length, maxTotal));
  }
  const empty = samples.filter((_, s) => quotas[s] === 0).map((s) => s.sampleId);
  if (empty.length > 0) warnings.push(`Sample(s) contributing no events: ${empty.join(', ')}.`);

  const d = features.length;
  const n = quotas.reduce((a, b) => a + b, 0);
  const data = new Float32Array(n * d);
  const sampleIndices = new Uint32Array(n);
  const eventIndices = new Uint32Array(n);

  const transforms: Record<string, TransformSpec> = {};
  for (const f of features) {
    // Defaults depend on each file's $PnR, so derive one from the widest-range sample
    let widest = 0;
    const metaOf = (s: number): ChannelMeta => samples[s].dataset.channels[f.columns[s]];
    for (let s = 1; s < samples.length; s++) {
      if (metaOf(s).range > metaOf(widest).range) widest = s;
    }
    transforms[f.label] =
      ownValue(options.transforms, f.label) ??
      ownValue(options.transforms, f.query) ??
      ownValue(options.transforms, metaOf(0).name) ??
      defaultTransformForChannel(metaOf(widest), samples[widest].dataset.modality);
  }

  let row = 0;
  for (let s = 0; s < samples.length; s++) {
    // Seeding by sampleId keeps a sample's draw independent of its position in the cohort
    const chosen = subsampleIndices(samples[s].dataset.eventCount, quotas[s], {
      mask: samples[s].mask,
      seed: (seed ^ hashString(samples[s].sampleId)) >>> 0,
    });
    const raw = new Float32Array(chosen.length);
    for (let j = 0; j < d; j++) {
      const column = samples[s].dataset.columns[features[j].columns[s]];
      for (let i = 0; i < chosen.length; i++) raw[i] = column[chosen[i]];
      const transformed = transformColumn(raw, transforms[features[j].label]);
      for (let i = 0; i < chosen.length; i++) data[(row + i) * d + j] = transformed[i];
    }
    sampleIndices.fill(s, row, row + chosen.length);
    eventIndices.set(chosen, row);
    row += chosen.length;
  }

  return {
    data,
    channels: features.map((f) => f.label),
    stains: features.map((f) => f.stain),
    totalEvents: n,
    sampleIndices,
    eventIndices,
    sampleSummaries: samples.map((s, i) => ({
      sampleId: s.sampleId,
      sampleName: s.sampleName,
      condition: s.condition,
      donor: s.donor,
      batch: s.batch,
      eligibleCount: eligible[i],
      sampledCount: quotas[i],
    })),
    transforms,
    seed,
    warnings,
  };
}

function featureScaling(
  data: ArrayLike<number>,
  n: number,
  d: number,
): { means: number[]; sds: number[] } {
  const means: number[] = [];
  const sds: number[] = [];
  for (let j = 0; j < d; j++) {
    let sum = 0;
    let count = 0;
    for (let i = 0; i < n; i++) {
      const v = data[i * d + j];
      if (Number.isFinite(v)) {
        sum += v;
        count++;
      }
    }
    const mean = count > 0 ? sum / count : 0;
    let varSum = 0;
    for (let i = 0; i < n; i++) {
      const v = data[i * d + j];
      if (Number.isFinite(v)) varSum += (v - mean) ** 2;
    }
    const sd = count > 1 ? Math.sqrt(varSum / (count - 1)) : 0;
    means.push(mean);
    sds.push(sd > 1e-6 ? sd : 0);
  }
  return { means, sds };
}

/** Z-score with stored parameters; non-finite values map to 0 (the training mean). */
function standardize(
  data: ArrayLike<number>,
  n: number,
  d: number,
  means: readonly number[],
  sds: readonly number[],
): Float64Array {
  const out = new Float64Array(n * d);
  for (let j = 0; j < d; j++) {
    const mean = means[j];
    const invSd = sds[j] > 0 ? 1 / sds[j] : 0;
    for (let i = 0; i < n; i++) {
      const v = data[i * d + j];
      out[i * d + j] = Number.isFinite(v) ? (v - mean) * invSd : 0;
    }
  }
  return out;
}

/** Train a persistent FlowSOM codebook on a row-major n x d matrix of transformed values. */
export function trainFlowSomCodebook(
  data: Float32Array | Float64Array,
  n: number,
  d: number,
  options: TrainFlowSomCodebookOptions,
): FlowSomCodebook {
  if (n < 1 || d < 1) throw new Error('FlowSOM training requires at least one event and one channel');
  if (data.length !== n * d) throw new Error(`Expected ${n * d} matrix values, received ${data.length}`);
  if (options.channels.length !== d) {
    throw new Error(`Expected ${d} channel names, received ${options.channels.length}`);
  }
  if (new Set(options.channels).size !== d) {
    throw new Error('FlowSOM codebook channels must be unique');
  }
  if (options.stains !== undefined && options.stains.length !== d) {
    throw new Error(`Expected ${d} stain labels, received ${options.stains.length}`);
  }
  const transforms: Record<string, TransformSpec> = {};
  for (const ch of options.channels) {
    const tx = ownValue(options.transforms, ch);
    if (!tx) throw new Error(`FlowSOM codebook needs the transform applied to channel "${ch}"`);
    transforms[ch] = { ...tx };
  }

  const seed = options.seed ?? 42;
  const rawScaling = featureScaling(data, n, d);
  const means = rawScaling.means;
  const sds = (options.scale ?? true) ? rawScaling.sds : rawScaling.sds.map((sd) => (sd > 0 ? 1 : 0));
  const som = trainFlowSomFromMatrix(standardize(data, n, d, means, sds), n, d, {
    gridSize: options.gridSize,
    metaClusters: options.metaClusters,
    seed,
  });
  if (options.clusterLabels && options.clusterLabels.length !== som.metaClusterCount) {
    throw new Error(
      `Expected ${som.metaClusterCount} cluster labels, received ${options.clusterLabels.length}`,
    );
  }
  return {
    schemaVersion: 1,
    channels: [...options.channels],
    ...(options.stains !== undefined ? { stains: [...options.stains] } : {}),
    ...(options.compensated !== undefined ? { compensated: options.compensated } : {}),
    transforms,
    gridWidth: som.gridSize,
    gridHeight: som.gridSize,
    metaClusterCount: som.metaClusterCount,
    featureMeans: means,
    featureSds: sds,
    codebookWeights: Array.from({ length: som.gridSize ** 2 }, (_, u) =>
      Array.from(som.codebook.subarray(u * d, (u + 1) * d)),
    ),
    nodeToMetaCluster: Array.from(som.nodeToMetaCluster),
    seed,
    ...(options.clusterLabels ? { clusterLabels: [...options.clusterLabels] } : {}),
  };
}

function assertValidCodebook(codebook: FlowSomCodebook): void {
  const fail = (why: string): never => {
    throw new Error(`Invalid FlowSOM codebook: ${why}`);
  };
  if (codebook.schemaVersion !== 1) fail(`unsupported schemaVersion ${codebook.schemaVersion}`);
  if (!Array.isArray(codebook.channels)) fail('missing channels array');
  const d = codebook.channels.length;
  if (d === 0) fail('no channels');
  if (new Set(codebook.channels).size !== d) fail('duplicate channel names');
  if (
    !Number.isInteger(codebook.gridWidth) ||
    codebook.gridWidth <= 0 ||
    !Number.isInteger(codebook.gridHeight) ||
    codebook.gridHeight <= 0
  ) {
    fail(`gridWidth (${codebook.gridWidth}) and gridHeight (${codebook.gridHeight}) must be positive integers`);
  }
  if (!Number.isInteger(codebook.metaClusterCount) || codebook.metaClusterCount <= 0) {
    fail(`metaClusterCount (${codebook.metaClusterCount}) must be a positive integer`);
  }
  if (codebook.stains !== undefined) {
    if (!Array.isArray(codebook.stains) || codebook.stains.length !== d) {
      fail('stains length must match channels length');
    }
  }
  const nodes = codebook.gridWidth * codebook.gridHeight;
  const finiteRow = (row: readonly number[] | undefined): boolean =>
    Array.isArray(row) && row.length === d && row.every(Number.isFinite);
  if (!finiteRow(codebook.featureMeans) || !finiteRow(codebook.featureSds)) fail('bad feature scaling');
  if (codebook.featureSds.some((sd) => sd < 0)) fail('featureSds must be non-negative');
  if (codebook.codebookWeights.length !== nodes || !codebook.codebookWeights.every(finiteRow)) {
    fail('node weights do not match the grid and channels');
  }
  if (
    codebook.nodeToMetaCluster.length !== nodes ||
    !codebook.nodeToMetaCluster.every((c) => Number.isInteger(c) && c >= 0 && c < codebook.metaClusterCount)
  ) {
    fail('node-to-metacluster map is out of range');
  }
  for (const ch of codebook.channels) {
    if (!ownValue(codebook.transforms, ch)) fail(`missing transform for channel "${ch}"`);
  }
}

function assignTransformedRows(
  data: ArrayLike<number>,
  n: number,
  codebook: FlowSomCodebook,
  weights: Float64Array,
  nodeIds: Int32Array,
  at: (row: number) => number,
): void {
  const d = codebook.channels.length;
  const z = standardize(data, n, d, codebook.featureMeans, codebook.featureSds);
  for (let i = 0; i < n; i++) {
    nodeIds[at(i)] = nearestSomNode(z, i * d, weights, codebook.nodeToMetaCluster.length, d);
  }
}

function summarizeAssignment(
  nodeIds: Int32Array,
  codebook: FlowSomCodebook,
  warnings?: string[],
): FlowSomAssignment {
  const clusterIds = new Int32Array(nodeIds.length).fill(-1);
  const clusterCounts = new Array<number>(codebook.metaClusterCount).fill(0);
  let assignedCount = 0;
  for (let i = 0; i < nodeIds.length; i++) {
    if (nodeIds[i] < 0) continue;
    const c = codebook.nodeToMetaCluster[nodeIds[i]];
    clusterIds[i] = c;
    clusterCounts[c]++;
    assignedCount++;
  }
  return {
    clusterIds,
    nodeIds,
    assignedCount,
    clusterCounts,
    clusterPct: clusterCounts.map((c) => (assignedCount > 0 ? (100 * c) / assignedCount : 0)),
    ...(warnings && warnings.length > 0 ? { warnings } : {}),
  };
}

/**
 * Project every eligible event of a new or reloaded sample onto a persisted codebook. Uses only the
 * codebook's own transforms and scaling, so training events always return to their original cluster.
 * Validates biological stain correspondence (throwing on fluorochrome-swapped panels unless
 * `allowStainMismatch: true`) and warns on compensation mismatch or ignored zero-SD channels.
 */
export function assignEventsToFlowSomCodebook(
  dataset: FcsDataset,
  codebook: FlowSomCodebook,
  options: { mask?: Uint8Array | null; allowStainMismatch?: boolean } = {},
): FlowSomAssignment {
  assertValidCodebook(codebook);
  const mask = options.mask ?? null;
  if (mask && mask.length !== dataset.eventCount) {
    throw new Error(`Mask length ${mask.length} does not match ${dataset.eventCount} events`);
  }
  const warnings: string[] = [];
  const colIndices = codebook.channels.map((ch) => {
    const idx = resolveChannelIndex(dataset, ch);
    if (idx < 0) throw new Error(`Sample "${dataset.sampleName}" lacks FlowSOM codebook channel "${ch}"`);
    return idx;
  });
  if (new Set(colIndices).size !== colIndices.length) {
    throw new Error(
      `FlowSOM codebook channels resolve to duplicate columns in sample "${dataset.sampleName}"`,
    );
  }
  if (codebook.stains) {
    for (let j = 0; j < codebook.channels.length; j++) {
      const cbStain = codebook.stains[j]?.trim() ?? '';
      const dsStain = dataset.channels[colIndices[j]].stain.trim();
      const cbNorm = normalizeStainLabel(cbStain);
      const dsNorm = normalizeStainLabel(dsStain);
      if (cbNorm.length > 0 && dsNorm.length > 0 && cbNorm !== dsNorm) {
        const msg =
          `FlowSOM codebook stain mismatch on channel "${codebook.channels[j]}": ` +
          `codebook expects biological marker "${cbStain}", but sample "${dataset.sampleName}" carries "${dsStain}"`;
        if (!options.allowStainMismatch) {
          throw new Error(`${msg} (possible fluorochrome panel swap; pass allowStainMismatch: true to override)`);
        }
        warnings.push(msg);
      }
    }
  }
  if (codebook.compensated !== undefined) {
    const targetComp = isDatasetCompensated(dataset);
    if (targetComp !== codebook.compensated) {
      warnings.push(
        `Compensation provenance mismatch: FlowSOM codebook was trained on ${
          codebook.compensated ? 'compensated/unmixed' : 'uncompensated'
        } data, but sample "${dataset.sampleName}" is ${
          targetComp ? 'compensated/unmixed' : 'uncompensated'
        }.`,
      );
    }
  }

  const columns = colIndices.map((idx) => dataset.columns[idx]);
  const d = columns.length;
  const weights = Float64Array.from(codebook.codebookWeights.flat());
  const nodeIds = new Int32Array(dataset.eventCount).fill(-1);
  const zeroSdMaxDeviation = new Float64Array(d);

  const eligible = new Uint32Array(Math.min(PROJECTION_CHUNK_EVENTS, dataset.eventCount));
  let next = 0;
  while (next < dataset.eventCount) {
    let count = 0;
    while (next < dataset.eventCount && count < eligible.length) {
      if (!mask || mask[next] !== 0) eligible[count++] = next;
      next++;
    }
    const chunk = new Float32Array(count * d);
    const raw = new Float32Array(count);
    for (let j = 0; j < d; j++) {
      for (let i = 0; i < count; i++) raw[i] = columns[j][eligible[i]];
      const transformed = transformColumn(raw, codebook.transforms[codebook.channels[j]]);
      const isZeroSd = codebook.featureSds[j] === 0;
      const meanJ = codebook.featureMeans[j];
      for (let i = 0; i < count; i++) {
        const v = transformed[i];
        chunk[i * d + j] = v;
        if (isZeroSd && Number.isFinite(v)) {
          const dev = Math.abs(v - meanJ);
          if (dev > zeroSdMaxDeviation[j]) zeroSdMaxDeviation[j] = dev;
        }
      }
    }
    assignTransformedRows(chunk, count, codebook, weights, nodeIds, (i) => eligible[i]);
  }
  for (let j = 0; j < d; j++) {
    if (codebook.featureSds[j] === 0 && zeroSdMaxDeviation[j] > 1e-6) {
      warnings.push(
        `Channel "${codebook.channels[j]}" had zero variance during codebook training (featureSd = 0) and is ignored during projection, despite non-zero signal deviation (${zeroSdMaxDeviation[j].toFixed(4)}) in sample "${dataset.sampleName}".`,
      );
    }
  }
  return summarizeAssignment(nodeIds, codebook, warnings);
}

function mean(values: readonly number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function sampleVariance(values: readonly number[]): number {
  const m = mean(values);
  return values.reduce((a, v) => a + (v - m) ** 2, 0) / (values.length - 1);
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  values.sort((a, b) => a - b);
  const mid = values.length >>> 1;
  return values.length % 2 === 1 ? values[mid] : 0.5 * (values[mid - 1] + values[mid]);
}

function computeSampleClusterMedians(
  concat: CohortConcatResult,
  clusterIds: Int32Array,
  clusterCount: number,
): Array<Array<Array<number | null>>> {
  const d = concat.channels.length;
  const rows: number[][] = Array.from(
    { length: concat.sampleSummaries.length * clusterCount },
    () => [],
  );
  for (let i = 0; i < concat.totalEvents; i++) {
    rows[concat.sampleIndices[i] * clusterCount + clusterIds[i]].push(i);
  }
  return concat.sampleSummaries.map((_, s) =>
    Array.from({ length: clusterCount }, (_c, c) =>
      Array.from({ length: d }, (_j, j) => {
        const values: number[] = [];
        for (const i of rows[s * clusterCount + c]) {
          const v = concat.data[i * d + j];
          if (Number.isFinite(v)) values.push(v);
        }
        return median(values);
      }),
    ),
  );
}

function summarizeConditions(
  samples: readonly CohortSampleSummary[],
  counts: readonly number[][],
  pct: readonly number[][],
  clusterCount: number,
): CohortConditionSummary[] {
  const groups = new Map<string, number[]>();
  samples.forEach((s, i) => {
    const condition = s.condition ?? UNASSIGNED_CONDITION;
    const members = groups.get(condition);
    if (members) members.push(i);
    else groups.set(condition, [i]);
  });
  return [...groups].map(([condition, members]) => {
    // Samples without events have no composition, so they never dilute the mean percentage
    const measured = members.filter((i) => samples[i].sampledCount > 0);
    const perCluster = <T>(fn: (c: number) => T): T[] =>
      Array.from({ length: clusterCount }, (_, c) => fn(c));
    return {
      condition,
      sampleIds: members.map((i) => samples[i].sampleId),
      sampledCount: members.reduce((a, i) => a + samples[i].sampledCount, 0),
      clusterCounts: perCluster((c) => members.reduce((a, i) => a + counts[i][c], 0)),
      meanPct: perCluster((c) => (measured.length > 0 ? mean(measured.map((i) => pct[i][c])) : 0)),
      sdPct: perCluster((c) =>
        measured.length > 1 ? Math.sqrt(sampleVariance(measured.map((i) => pct[i][c]))) : null,
      ),
    };
  });
}

/**
 * Joint embedding + clustering of a multi-sample cohort. Clusters are shared across samples, and FlowSOM
 * runs return a persistent codebook. No batch correction is applied; `batch` is carried as metadata only.
 */
export function runCohortHighDim(
  samples: readonly CohortSampleInput[],
  options: RunCohortHighDimOptions = {},
): CohortHighDimResult {
  const concat = concatenateCohort(samples, options);
  const n = concat.totalEvents;
  const d = concat.channels.length;
  if (n === 0) throw new Error('No eligible events in any cohort sample');
  const seed = concat.seed;
  const scale = options.scale ?? true;
  const rawScaling = featureScaling(concat.data, n, d);
  const means = rawScaling.means;
  const sds = scale ? rawScaling.sds : rawScaling.sds.map((sd) => (sd > 0 ? 1 : 0));
  const z = standardize(concat.data, n, d, means, sds);

  const embeddingMethod = options.embeddingMethod ?? 'umap';
  let embedding: Float32Array[];
  let explainedVarianceRatio: number[] | undefined;
  if (embeddingMethod === 'pca') {
    const pca = computePcaFromMatrix(z, n, d, 2);
    embedding = pca.embedding;
    explainedVarianceRatio = pca.explainedVarianceRatio;
  } else {
    embedding = computeUmapFromMatrix(z, n, d, { ...options, seed });
  }

  const clusterMethod = options.clusterMethod ?? 'flowsom';
  let clusterIds: Int32Array;
  let clusterCount: number;
  let codebook: FlowSomCodebook | undefined;
  if (clusterMethod === 'flowsom') {
    const compensated = samples.every((s) => isDatasetCompensated(s.dataset));
    codebook = trainFlowSomCodebook(concat.data, n, d, {
      channels: concat.channels,
      stains: concat.stains,
      compensated,
      transforms: concat.transforms,
      gridSize: options.gridSize,
      metaClusters: options.metaClusters,
      scale,
      seed,
    });
    // Label training events through the same path used for later projection
    const nodeIds = new Int32Array(n);
    const weights = Float64Array.from(codebook.codebookWeights.flat());
    assignTransformedRows(concat.data, n, codebook, weights, nodeIds, (i) => i);
    clusterIds = summarizeAssignment(nodeIds, codebook).clusterIds;
    clusterCount = codebook.metaClusterCount;
  } else {
    ({ clusterIds, clusterCount } = computeLeidenFromMatrix(z, n, d, { ...options, seed }));
  }

  const columns = Array.from({ length: d }, (_, j) => {
    const col = new Float32Array(n);
    for (let i = 0; i < n; i++) col[i] = concat.data[i * d + j];
    return col;
  });
  const sampleClusterCounts = samples.map(() => new Array<number>(clusterCount).fill(0));
  for (let i = 0; i < n; i++) sampleClusterCounts[concat.sampleIndices[i]][clusterIds[i]]++;
  const sampleClusterPct = sampleClusterCounts.map((counts, s) => {
    const total = concat.sampleSummaries[s].sampledCount;
    return counts.map((c) => (total > 0 ? (100 * c) / total : 0));
  });

  return {
    concat,
    embeddingMethod,
    embedding,
    ...(explainedVarianceRatio ? { explainedVarianceRatio } : {}),
    clusterMethod,
    clusterIds,
    clusterCount,
    clusterLabels: Array.from({ length: clusterCount }, (_, c) => `Cluster ${c + 1}`),
    ...buildClusterHeatmap(columns, clusterIds, clusterCount),
    ...(codebook ? { codebook } : {}),
    sampleClusterCounts,
    sampleClusterPct,
    sampleClusterMedians: computeSampleClusterMedians(concat, clusterIds, clusterCount),
    conditionSummary: summarizeConditions(
      concat.sampleSummaries,
      sampleClusterCounts,
      sampleClusterPct,
      clusterCount,
    ),
    differentialAbundance: [],
    differentialState: [],
    seed,
  };
}

/** Lanczos approximation (g = 7, 9 terms) of ln Gamma(z) for z > 0. */
function lnGamma(z: number): number {
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - lnGamma(1 - z);
  const coeffs = [
    676.5203681218851, -1259.1392167224028, 771.3234287776531, -176.6150291621406,
    12.507343278686905, -0.13857109526572012, 9.984369578019572e-6, 1.5056327351493116e-7,
  ];
  const x = z - 1;
  let sum = 0.9999999999998099;
  for (let i = 0; i < coeffs.length; i++) sum += coeffs[i] / (x + i + 1);
  const t = x + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(sum);
}

/** Continued-fraction part of the incomplete beta function (modified Lentz). */
function betaFraction(a: number, b: number, x: number): number {
  const tiny = 1e-300;
  const guard = (v: number): number => (Math.abs(v) < tiny ? tiny : v);
  let c = 1;
  let dd = 1 / guard(1 - ((a + b) * x) / (a + 1));
  let h = dd;
  for (let m = 1; m <= 1000; m++) {
    const even = (m * (b - m) * x) / ((a + 2 * m - 1) * (a + 2 * m));
    dd = 1 / guard(1 + even * dd);
    c = guard(1 + even / c);
    h *= dd * c;
    const odd = (-(a + m) * (a + b + m) * x) / ((a + 2 * m) * (a + 2 * m + 1));
    dd = 1 / guard(1 + odd * dd);
    c = guard(1 + odd / c);
    const step = dd * c;
    h *= step;
    if (Math.abs(step - 1) < 1e-15) break;
  }
  return h;
}

/** Two-sided Student t p-value: I_x(df/2, 1/2) with x = df / (df + t^2). */
function studentTTwoSidedP(t: number, df: number): number {
  const a = df / 2;
  const b = 0.5;
  const x = df / (df + t * t);
  const y = (t * t) / (df + t * t);
  if (y === 0) return 1;
  const front = Math.exp(
    lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(y),
  );
  const p =
    x < (a + 1) / (a + b + 2)
      ? (front * betaFraction(a, b, x)) / a
      : 1 - (front * betaFraction(b, a, y)) / b;
  return Math.max(0, Math.min(1, p));
}

/** True when a standard error is only floating-point noise relative to the values it came from. */
function isDegenerateSe(se: number, ...groups: ReadonlyArray<readonly number[]>): boolean {
  let scale = 0;
  for (const g of groups) for (const v of g) scale = Math.max(scale, Math.abs(v));
  return !(se > 1e-12 * scale);
}

function welchP(a: readonly number[], b: readonly number[]): number | null {
  if (a.length < 2 || b.length < 2) return null;
  const va = sampleVariance(a) / a.length;
  const vb = sampleVariance(b) / b.length;
  const se = Math.sqrt(va + vb);
  if (isDegenerateSe(se, a, b)) return null;
  const df = (va + vb) ** 2 / (va ** 2 / (a.length - 1) + vb ** 2 / (b.length - 1));
  return studentTTwoSidedP((mean(b) - mean(a)) / se, df);
}

function pairedP(a: readonly number[], b: readonly number[]): number | null {
  if (a.length < 2) return null;
  const diffs = a.map((v, i) => b[i] - v);
  const se = Math.sqrt(sampleVariance(diffs) / diffs.length);
  if (isDegenerateSe(se, a, b)) return null;
  return studentTTwoSidedP(mean(diffs) / se, diffs.length - 1);
}

/** Fill qValue in place with Benjamini-Hochberg over rows that have a p-value. */
function applyBenjaminiHochberg(
  rows: ReadonlyArray<{ pValue: number | null; qValue: number | null }>,
): void {
  const tested = rows.filter((r) => r.pValue !== null).sort((x, y) => x.pValue! - y.pValue!);
  let running = 1;
  for (let r = tested.length - 1; r >= 0; r--) {
    running = Math.min(running, (tested[r].pValue! * tested.length) / (r + 1));
    tested[r].qValue = running;
  }
}

/** Events in one arm grouped into independent replicates: one per donor, or per sample without a donor. */
function groupReplicates(
  samples: readonly CohortSampleSummary[],
  members: readonly number[],
): Map<string, number[]> {
  const units = new Map<string, number[]>();
  for (const i of members) {
    const { donor, sampleId } = samples[i];
    const key = donor !== undefined ? `donor:${donor}` : `sample:${sampleId}`;
    const unit = units.get(key);
    if (unit) unit.push(i);
    else units.set(key, [i]);
  }
  return units;
}

/**
 * Per-cluster differential abundance (percent of sample) and per-cluster x marker differential state
 * (median transformed expression) between two conditions. The replicate is the donor (or the sample when no
 * donor is given), never the event; repeated samples of one donor within a condition are averaged first.
 */
export function computeClusterDifferentialStats(
  cohortResult: CohortHighDimResult,
  options: ClusterDifferentialOptions,
): CohortDifferentialResult {
  const { baselineCondition, treatmentCondition } = options;
  const paired = options.paired ?? false;
  const minCells = Math.max(1, options.minCellsPerSample ?? DEFAULT_MIN_CELLS_PER_SAMPLE);
  const samples = cohortResult.concat.sampleSummaries;
  const warnings: string[] = [];
  if (baselineCondition === treatmentCondition) {
    throw new Error('Baseline and treatment conditions must differ');
  }

  const armUnits = (condition: string): Map<string, number[]> => {
    const all = samples.map((_, i) => i).filter((i) => samples[i].condition === condition);
    if (all.length === 0) {
      const known = [...new Set(samples.map((s) => s.condition ?? UNASSIGNED_CONDITION))];
      throw new Error(`No cohort samples with condition "${condition}" (found: ${known.join(', ')})`);
    }
    const usable = all.filter((i) => samples[i].sampledCount > 0);
    if (usable.length < all.length) {
      warnings.push(`Excluded ${all.length - usable.length} "${condition}" sample(s) without events.`);
    }
    if (!paired) return groupReplicates(samples, usable);
    const withDonor = usable.filter((i) => samples[i].donor !== undefined);
    if (withDonor.length < usable.length) {
      warnings.push(
        `Excluded ${usable.length - withDonor.length} "${condition}" sample(s) without a donor from the paired test.`,
      );
    }
    return groupReplicates(samples, withDonor);
  };
  const baseUnits = armUnits(baselineCondition);
  const treatUnits = armUnits(treatmentCondition);
  const shared = [...baseUnits.keys()].filter((k) => treatUnits.has(k));

  if (paired) {
    const unmatched = [...baseUnits.keys(), ...treatUnits.keys()].filter((k) => !shared.includes(k));
    if (unmatched.length > 0) {
      warnings.push(
        `Excluded donor(s) without both conditions: ${unmatched.map((k) => k.slice('donor:'.length)).join(', ')}.`,
      );
    }
    if (shared.length === 0) {
      throw new Error('Paired comparison requires donors with both baseline and treatment samples');
    }
  } else if (shared.length > 0) {
    warnings.push(
      `${shared.length} donor(s) appear in both conditions; an unpaired test treats them as independent (consider paired: true).`,
    );
  }

  /** Per-replicate means of `valueOf`, skipping samples where it is null; aligned by donor when paired. */
  const collect = (valueOf: (sample: number) => number | null): { base: number[]; treat: number[] } => {
    const unitMean = (members: readonly number[]): number | null => {
      const values = members.map(valueOf).filter((v): v is number => v !== null);
      return values.length > 0 ? mean(values) : null;
    };
    if (paired) {
      const base: number[] = [];
      const treat: number[] = [];
      for (const key of shared) {
        const b = unitMean(baseUnits.get(key)!);
        const t = unitMean(treatUnits.get(key)!);
        if (b === null || t === null) continue;
        base.push(b);
        treat.push(t);
      }
      return { base, treat };
    }
    const arm = (units: Map<string, number[]>): number[] =>
      [...units.values()].map(unitMean).filter((v): v is number => v !== null);
    return { base: arm(baseUnits), treat: arm(treatUnits) };
  };
  const test = paired ? pairedP : welchP;

  const abundance: DifferentialAbundanceRow[] = [];
  const state: DifferentialStateRow[] = [];
  const usedCounts = [...baseUnits.values(), ...treatUnits.values()]
    .flat()
    .map((i) => samples[i].sampledCount);
  // Half an event in an average sample: keeps the fold change finite when a cluster is absent from one arm
  const halfEventPct = usedCounts.length > 0 ? 50 / mean(usedCounts) : 0;

  for (let c = 0; c < cohortResult.clusterCount; c++) {
    const clusterLabel = cohortResult.clusterLabels[c];
    const { base, treat } = collect((s) => cohortResult.sampleClusterPct[s][c]);
    const baselineMeanPct = base.length > 0 ? mean(base) : 0;
    const treatmentMeanPct = treat.length > 0 ? mean(treat) : 0;
    const pseudo = baselineMeanPct > 0 && treatmentMeanPct > 0 ? 0 : halfEventPct;
    abundance.push({
      cluster: c,
      clusterLabel,
      nBaseline: base.length,
      nTreatment: treat.length,
      baselineMeanPct,
      treatmentMeanPct,
      deltaPct: treatmentMeanPct - baselineMeanPct,
      log2FoldChange:
        baselineMeanPct === treatmentMeanPct
          ? 0
          : Math.log2((treatmentMeanPct + pseudo) / (baselineMeanPct + pseudo)),
      pValue: test(base, treat),
      qValue: null,
    });

    for (let j = 0; j < cohortResult.concat.channels.length; j++) {
      const medians = collect((s) =>
        cohortResult.sampleClusterCounts[s][c] >= minCells
          ? cohortResult.sampleClusterMedians[s][c][j]
          : null,
      );
      const baselineMedian = medians.base.length > 0 ? mean(medians.base) : null;
      const treatmentMedian = medians.treat.length > 0 ? mean(medians.treat) : null;
      state.push({
        cluster: c,
        clusterLabel,
        channel: cohortResult.concat.channels[j],
        nBaseline: medians.base.length,
        nTreatment: medians.treat.length,
        baselineMedian,
        treatmentMedian,
        deltaMedian:
          baselineMedian !== null && treatmentMedian !== null ? treatmentMedian - baselineMedian : null,
        pValue: test(medians.base, medians.treat),
        qValue: null,
      });
    }
  }
  applyBenjaminiHochberg(abundance);
  applyBenjaminiHochberg(state);

  const smallestArm = paired ? shared.length : Math.min(baseUnits.size, treatUnits.size);
  if (smallestArm < 2) {
    warnings.push('Fewer than 2 independent replicates per condition: p- and q-values are unavailable.');
  }
  return {
    baselineCondition,
    treatmentCondition,
    test: paired ? 'paired' : 'welch',
    differentialAbundance: abundance,
    differentialState: state,
    warnings,
  };
}
