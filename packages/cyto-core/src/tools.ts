import { BUILTIN_GATING_TEMPLATES } from '@flowcyto/cyto-data';
import { z } from 'zod';
import { analyzeStudy, classifySampleRole, compareSamples, diagnosePanel } from './agentic.js';
import {
  analyzeCellCycle,
  analyzeMultiplexBeads,
  analyzeProliferation,
} from './assays.js';
import {
  applyCytoNorm,
  CYTONORM_ABUNDANCE_CV_WARN,
  CYTONORM_MAX_BATCH_RATIO_WARN,
  fitCytoNormModel,
  type CytoNormModel,
} from './batch-norm.js';
import {
  computeClusterDifferentialStats,
  runCohortHighDim,
  type FlowSomCodebook,
} from './cohort-dimred.js';
import { runCohortStatisticalSuite, type SampleMetadataRow } from './cohort-stats.js';
import { listAcsFcsKeys, parseAcs, writeAcs } from './codecs/acs.js';
import {
  exportEventsCsv,
  exportPlotPdf,
  exportPlotSvg,
  exportPrismPzfx,
  exportPythonHandoff,
  exportRFlowCoreScript,
  exportStatsTable,
  renderAsciiPlot,
} from './codecs/export.js';
import { subsetDataset, writeFcs } from './codecs/fcs.js';
import { parseGatingMl, writeGatingMl } from './codecs/gatingml.js';
import { migrateWorkspace } from './codecs/matrices.js';
import {
  buildNotionBlockTree,
  buildNotionPagePayload,
  exportNotionMarkdown,
  type NotionReportInput,
} from './codecs/notion.js';
import {
  diffFcsHeaders,
  diffWorkspaces,
  GateNodeSchema,
  parseWorkspaceJson,
  serializeWorkspaceJson,
  TransformSpecSchema,
} from './codecs/workspace.js';
import { parseWsp, writeWsp } from './codecs/wsp.js';
import { isXitBytes } from './codecs/xit.js';
import {
  applyCompensation,
  buildCompensationMatrix,
  computeSpilloverFromControls,
  extractSpectralSignatures,
  SPILLOVER_CONDITION_WARN_THRESHOLD,
  unmixSpectral,
} from './compensation.js';
import {
  exportOsiPopulationHandoffV2,
  exportOsiSvgPanelHandoffV2,
  type OsiPopulationSampleInput,
} from './handoff.js';
import {
  defaultFeatureChannelIndices,
  runFlowSom,
  runLeidenClustering,
  runPca,
  runUmap,
} from './dimred.js';
import {
  applyGateTemplate,
  checkFmoBoundary,
  evaluateGateDag,
  proposeGatingStrategy,
  resolveChannelIndex,
} from './gating.js';
import { runTimeSeriesQc } from './qc.js';
import { computeMaskDigest, computePopulationStats } from './stats.js';
import { resolveWorkspaceSampleGates, verifyGatingReproducibility } from './verify.js';
import type {
  CompensationMatrix,
  FcsDataset,
  FlowCytoWorkspace,
  GateNode,
  ProvenanceEntry,
  SpectralUnmixingModel,
  TransformSpec,
} from './types.js';

export type CytoToolName =
  | 'inspect'
  | 'qc'
  | 'compensate'
  | 'unmix'
  | 'gate'
  | 'propose_gates'
  | 'apply_template'
  | 'stats'
  | 'dimred'
  | 'cell_cycle'
  | 'proliferation'
  | 'bead_assay'
  | 'plot'
  | 'convert'
  | 'migrate'
  | 'diff'
  | 'analyze_study'
  | 'compare_samples'
  | 'diagnose_panel'
  | 'notion_export'
  | 'verify_reproducibility'
  | 'cohort_highdim'
  | 'batch_normalize'
  | 'cohort_stats';

export interface CytoToolContext {
  /** Active datasets keyed by sample name or sample id */
  datasets: Map<string, FcsDataset>;
  /** Currently selected primary dataset key */
  activeSampleId?: string;
  /** Mutable workspace state */
  workspace: FlowCytoWorkspace;
  /** Optional raw file contents for migrate/diff operations */
  textFiles?: Map<string, string>;
  /** Recorded in workspace provenance (default 'ai') */
  actor?: ProvenanceEntry['actor'];
}

export interface CytoToolDefinition<TInput = unknown, TOutput = unknown> {
  name: CytoToolName;
  description: string;
  inputSchema: z.ZodType<TInput>;
  execute: (input: TInput, ctx: CytoToolContext) => TOutput;
}

function sanitizeAcsFcsName(sampleName: string): string {
  const withoutDrive = sampleName.replace(/^[a-zA-Z]:/, '');
  const base = withoutDrive.split(/[/\\]/).filter((seg) => seg.length > 0).pop() ?? '';
  let safe = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  if (!safe) {
    safe = 'sample';
  }
  if (!/\.fcs$/i.test(safe)) {
    safe = `${safe}.fcs`;
  }
  return safe;
}

function getDataset(ctx: CytoToolContext, sampleId?: string): FcsDataset {
  const key = sampleId ?? ctx.activeSampleId ?? ctx.datasets.keys().next().value;
  if (!key) throw new Error('No dataset loaded in FlowCyto context');
  const ds = ctx.datasets.get(key);
  if (!ds) {
    // Try matching by sampleName
    for (const candidate of ctx.datasets.values()) {
      if (candidate.sampleName === key) return candidate;
    }
    throw new Error(`Dataset "${key}" not found`);
  }
  return ds;
}

function recordProvenance(
  ctx: CytoToolContext,
  tool: CytoToolName,
  summary: string,
  params?: Record<string, unknown>,
) {
  const now = new Date().toISOString();
  ctx.workspace.updatedAt = now;
  ctx.workspace.provenance.push({
    timestamp: now,
    tool,
    actor: ctx.actor ?? 'ai',
    summary,
    params,
  });
}

/** Model ID stamped by batch_normalize; survives FCS export */
const NORMALIZED_KEYWORD = 'FLOWCYTO_BATCH_NORMALIZED';
/** Sample ID the normalized copy was derived from */
const NORMALIZED_FROM_KEYWORD = 'FLOWCYTO_NORMALIZED_FROM';
/**
 * Heuristic warning level for clusterAbundanceCv (same as the web pipeline bar). The largest possible
 * value is sqrt(number of batches), i.e. 1.41 for two batches.
 */
const CLUSTER_ABUNDANCE_CV_WARN = CYTONORM_ABUNDANCE_CV_WARN;
const DEFAULT_BATCH_NORM_CLUSTERS = 5;
/** A median over fewer gated events than this is too noisy to enter an MFI test */
const DEFAULT_MIN_MFI_EVENTS = 5;

export interface CohortDatasetEntry {
  id: string;
  dataset: FcsDataset;
  rootMask?: Uint8Array | null;
}

/** Like getDataset, but returns the context key and refuses ambiguous sample names. */
function resolveCohortEntry(ctx: CytoToolContext, ref: string): CohortDatasetEntry {
  const direct = ctx.datasets.get(ref);
  if (direct) return { id: ref, dataset: direct };
  const matches = [...ctx.datasets].filter(([, ds]) => ds.sampleName === ref);
  if (matches.length === 1) return { id: matches[0][0], dataset: matches[0][1] };
  if (matches.length > 1) {
    throw new Error(
      `Sample name "${ref}" matches several datasets (${matches.map(([k]) => k).join(', ')}); pass a sample ID`,
    );
  }
  throw new Error(`Dataset "${ref}" not found (loaded: ${[...ctx.datasets.keys()].join(', ') || 'none'})`);
}

/** Requested samples, or every loaded dataset except normalized copies whose source is also loaded. */
function selectCohortEntries(
  ctx: CytoToolContext,
  sampleIds: string[] | undefined,
  warnings: string[],
): CohortDatasetEntry[] {
  let entries: CohortDatasetEntry[];
  if (sampleIds) {
    entries = sampleIds.map((id) => resolveCohortEntry(ctx, id));
    const ids = entries.map((e) => e.id);
    const repeated = ids.filter((id, i) => ids.indexOf(id) !== i);
    if (repeated.length > 0) throw new Error(`Sample(s) listed more than once: ${repeated.join(', ')}`);
  } else {
    const isCopy = ([id, ds]: [string, FcsDataset]): boolean => {
      const source = ds.keywords[NORMALIZED_FROM_KEYWORD];
      return source !== undefined && source !== id && ctx.datasets.has(source);
    };
    const copies = [...ctx.datasets].filter(isCopy).map(([id]) => id);
    if (copies.length > 0) {
      warnings.push(
        `Used the original samples, not their batch-normalized copies; pass sampleIds to analyze: ${copies.join(', ')}.`,
      );
    }
    entries = [...ctx.datasets]
      .filter((entry) => !isCopy(entry))
      .map(([id, dataset]) => ({ id, dataset }));
    const controls = entries.filter((e) => classifySampleRole(e.dataset) !== 'sample');
    if (controls.length > 0) {
      warnings.push(
        `All loaded datasets were used, including apparent controls (${controls.map((e) => e.id).join(', ')}); pass sampleIds to exclude them.`,
      );
    }
  }
  if (entries.length === 0) throw new Error('No dataset loaded in FlowCyto context');
  // Originals can be missing (e.g. evicted from the MCP cache), leaving their normalized copies in the pool
  if (new Set(entries.map((e) => e.dataset.keywords[NORMALIZED_KEYWORD])).size > 1) {
    const normalized = entries.filter((e) => e.dataset.keywords[NORMALIZED_KEYWORD]).map((e) => e.id);
    const message = `Samples do not share one batch-normalization state (normalized: ${normalized.join(', ')})`;
    if (!sampleIds) throw new Error(`${message}; pass sampleIds to choose a consistent set`);
    warnings.push(`${message}; their intensities are not comparable.`);
  }
  warnUncompensated(entries, warnings);
  return entries;
}

function warnUncompensated(entries: readonly CohortDatasetEntry[], warnings: string[]): void {
  const raw = entries.filter(
    ({ dataset }) =>
      dataset.spillover && dataset.keywords.FLOWCYTO_COMPENSATED?.toLowerCase() !== 'true',
  );
  if (raw.length > 0) {
    warnings.push(
      `Sample(s) carry a spillover matrix that has not been applied; compensate first: ${raw.map((e) => e.id).join(', ')}.`,
    );
  }
}

/**
 * Metadata row for a dataset: by sample ID, then by the ID a normalized copy came from, then by an
 * unambiguous sample name. Undefined when nothing matches exactly one row.
 */
export function findSampleMetadata(
  rows: readonly SampleMetadataRow[],
  id: string,
  dataset: FcsDataset,
): SampleMetadataRow | undefined {
  const source = dataset.keywords[NORMALIZED_FROM_KEYWORD];
  const byId =
    rows.find((r) => r.sampleId === id) ??
    (source === undefined ? undefined : rows.find((r) => r.sampleId === source));
  if (byId) return byId;
  const names = new Set([id, source, dataset.sampleName]);
  const byName = rows.filter((r) => names.has(r.sampleName) || names.has(r.sampleId));
  return byName.length === 1 ? byName[0] : undefined;
}

function matchCohortMetadata(
  entries: readonly CohortDatasetEntry[],
  rows: readonly SampleMetadataRow[],
): Array<SampleMetadataRow | undefined> {
  return entries.map((e) => findSampleMetadata(rows, e.id, e.dataset));
}

/** Two datasets sharing one metadata row are copies of one acquisition, not independent replicates. */
function assertIndependentSamples(
  entries: readonly CohortDatasetEntry[],
  rows: ReadonlyArray<SampleMetadataRow | undefined>,
): void {
  rows.forEach((row, i) => {
    const first = rows.indexOf(row);
    if (row && first !== i) {
      throw new Error(
        `"${entries[first].id}" and "${entries[i].id}" both match the metadata of "${row.sampleId}"; ` +
          'include only one copy of each sample, or give each its own metadata row',
      );
    }
  });
}

type InlineMetadataRow = Omit<SampleMetadataRow, 'sampleName'> & { sampleName?: string };

function cohortMetadata(
  ctx: CytoToolContext,
  inline: InlineMetadataRow[] | undefined,
): SampleMetadataRow[] {
  if (!inline) return ctx.workspace.sampleMetadata ?? [];
  return inline.map((r) => ({ ...r, sampleName: r.sampleName ?? r.sampleId }));
}

/** Content-derived ID: identical models share one, so re-running an analysis does not add duplicates. */
function contentId(prefix: string, value: FlowSomCodebook | CytoNormModel): string {
  const text = JSON.stringify(value);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return `${prefix}_${(h >>> 0).toString(16).padStart(8, '0')}`;
}

export interface CohortFeature {
  /** Unique label, the `feature` of the matching statistics row */
  feature: string;
  gateId: string;
  gateName: string;
  channel?: string;
  valuesBySample: Record<string, number>;
}

/**
 * One value per sample for each gated population: its frequency, or one MFI per channel. Gates that
 * cannot be evaluated in every sample are skipped; undefined values (empty parent, too few events for
 * an MFI) are left out rather than reported as 0.
 */
export function buildCohortFeatureMatrix(
  entries: readonly CohortDatasetEntry[],
  gates: readonly GateNode[],
  options: {
    metric?: 'pctParent' | 'pctTotal' | 'mfi';
    mfiStatistic?: 'median' | 'mean';
    channels?: string[];
    gateIds?: string[];
    transforms?: Record<string, TransformSpec>;
    minMfiEvents?: number;
  } = {},
): { features: CohortFeature[]; warnings: string[] } {
  const metric = options.metric ?? 'pctParent';
  const mfiStatistic = options.mfiStatistic ?? 'median';
  const minMfiEvents = options.minMfiEvents ?? DEFAULT_MIN_MFI_EVENTS;
  const warnings: string[] = [];
  if (gates.length === 0) throw new Error('Cohort statistics need at least one gate in the workspace');
  const unknown = (options.gateIds ?? []).filter((id) => !gates.some((g) => g.id === id));
  if (unknown.length > 0) throw new Error(`Gate(s) not found in workspace: ${unknown.join(', ')}`);

  const usable = new Set<string>();
  for (let before = -1; before !== usable.size; ) {
    before = usable.size;
    for (const g of gates) {
      if (g.parentId && g.parentId !== 'root' && !usable.has(g.parentId)) continue;
      const channels = g.type === 'boolean' ? [] : g.type === 'range' ? [g.xChannel] : [g.xChannel, g.yChannel];
      if (g.type === 'boolean' && !g.refs.every((r) => usable.has(r))) continue;
      if (channels.every((ch) => entries.every((e) => resolveChannelIndex(e.dataset, ch) >= 0))) {
        usable.add(g.id);
      }
    }
  }
  const evaluated = gates.filter((g) => usable.has(g.id));
  const reported = evaluated.filter((g) => !options.gateIds || options.gateIds.includes(g.id));
  const skipped = gates.filter(
    (g) => !usable.has(g.id) && (!options.gateIds || options.gateIds.includes(g.id)),
  );
  if (skipped.length > 0) {
    warnings.push(
      `Skipped gate(s) whose channels or parent are missing in some samples: ${skipped.map((g) => g.id).join(', ')}.`,
    );
  }
  if (reported.length === 0) throw new Error('No requested gate can be evaluated in every sample');

  const channelQueries =
    metric !== 'mfi'
      ? []
      : (options.channels ??
        defaultFeatureChannelIndices(entries[0].dataset).map((i) => entries[0].dataset.channels[i].name));
  // Column names per sample, since one marker can sit on different detectors
  const channelNames = entries.map(({ id, dataset }) =>
    channelQueries.map((query) => {
      const idx = resolveChannelIndex(dataset, query);
      if (idx < 0) throw new Error(`Channel "${query}" not found in sample "${id}"`);
      return dataset.channels[idx].name;
    }),
  );

  const nameCount = (name: string): number => reported.filter((g) => g.name === name).length;
  const features: CohortFeature[] = reported.flatMap((g) => {
    const label = nameCount(g.name) > 1 ? `${g.name} (${g.id})` : g.name;
    const base = { gateId: g.id, gateName: g.name };
    return metric !== 'mfi'
      ? [{ ...base, feature: label, valuesBySample: {} }]
      : channelQueries.map((channel) => ({
          ...base,
          feature: `${label} | ${channel}`,
          channel,
          valuesBySample: {},
        }));
  });

  let missing = 0;
  entries.forEach(({ id, dataset, rootMask }, s) => {
    const stats = new Map(
      computePopulationStats(dataset, evaluated, {
        channels: channelNames[s],
        transforms: options.transforms,
        rootMask,
        includeRoot: false,
      }).map((row) => [row.gateId, row]),
    );
    for (const f of features) {
      const row = stats.get(f.gateId);
      let value = Number.NaN;
      if (row && metric === 'pctParent' && row.parentCount > 0 && row.pctParent !== null) {
        value = row.pctParent;
      } else if (row && metric === 'pctTotal' && row.totalCount > 0 && row.pctTotal !== null) {
        value = row.pctTotal;
      } else if (row && metric === 'mfi' && row.count >= minMfiEvents) {
        value = row.channels[channelNames[s][channelQueries.indexOf(f.channel!)]][mfiStatistic];
      }
      if (Number.isFinite(value)) f.valuesBySample[id] = value;
      else missing++;
    }
  });
  if (missing > 0) {
    warnings.push(
      `${missing} population value(s) were undefined (${metric === 'mfi' ? `fewer than ${minMfiEvents} events` : 'empty parent'}) and left out.`,
    );
  }
  return { features, warnings };
}

const SampleMetadataInputSchema = z
  .object({
    sampleId: z.string().min(1),
    sampleName: z.string().min(1).optional(),
    condition: z.string().min(1),
    donor: z.string().min(1).optional(),
    timepoint: z.string().optional(),
    batch: z.string().min(1).optional(),
    well: z.string().optional(),
    replicate: z.number().finite().optional(),
  })
  .strict();

export const TOOL_SCHEMAS = {
  inspect: z
    .object({
      sampleId: z.string().optional(),
      includeKeywords: z.boolean().optional(),
      asciiPlot: z
        .object({ xChannel: z.string(), yChannel: z.string().optional() })
        .strict()
        .optional(),
    })
    .strict(),
  qc: z
    .object({
      sampleId: z.string().optional(),
      minGoodFraction: z.number().min(0).max(1).optional(),
      flowRateZThreshold: z.number().positive().optional(),
      signalDriftZThreshold: z.number().positive().optional(),
      numBins: z.number().int().min(5).max(500).optional(),
      checkMargins: z.boolean().optional(),
      channels: z.array(z.string().min(1)).optional(),
    })
    .strict(),
  compensate: z
    .object({
      sampleId: z.string().optional(),
      unstainedId: z.string().optional(),
      singleStainMap: z.record(z.string(), z.string()).optional(),
      useEmbeddedSpillover: z.boolean().optional(),
      outputSampleId: z.string().optional(),
    })
    .strict(),
  unmix: z
    .object({
      sampleId: z.string().optional(),
      unstainedId: z.string().optional(),
      singleStainMap: z.record(z.string(), z.string()),
      detectors: z.array(z.string()).optional(),
      method: z.enum(['ols', 'wls', 'nnls']).optional(),
      includeAutofluorescence: z.boolean().optional(),
      outputSampleId: z.string().optional(),
    })
    .strict(),
  gate: z
    .object({
      sampleId: z.string().optional(),
      action: z.enum(['add', 'update', 'remove', 'evaluate', 'check_fmo']),
      gate: GateNodeSchema.optional(),
      gateId: z.string().optional(),
      fmoSampleId: z.string().optional(),
      maxFmoLeakagePct: z.number().positive().optional(),
    })
    .strict(),
  propose_gates: z
    .object({
      sampleId: z.string().optional(),
      applyToWorkspace: z.boolean().optional(),
    })
    .strict(),
  apply_template: z
    .object({
      sampleId: z.string().optional(),
      templateId: z.string().min(1),
      applyToWorkspace: z.boolean().optional(),
    })
    .strict(),
  stats: z
    .object({
      sampleId: z.string().optional(),
      sampleIds: z.array(z.string().min(1)).min(1).optional(),
      channels: z.array(z.string()).optional(),
      format: z.enum(['json', 'csv', 'tsv', 'prism', 'osi-handoff-v2']).optional(),
      payloadFormat: z.enum(['json', 'csv']).optional(),
      toApp: z.string().min(1).optional(),
      studyTitle: z.string().min(1).optional(),
      rawInputSha256s: z
        .union([z.array(z.string()), z.record(z.string(), z.string())])
        .optional(),
      excludeQc: z.boolean().optional(),
    })
    .strict(),
  dimred: z
    .object({
      sampleId: z.string().optional(),
      method: z.enum(['pca', 'umap', 'flowsom', 'leiden']),
      channels: z.array(z.string()).optional(),
      maxEvents: z.number().int().min(20).max(20000).optional(),
      gateId: z.string().optional(),
      seed: z.number().int().optional(),
      metaClusters: z.number().int().min(2).max(50).optional(),
    })
    .strict(),
  cell_cycle: z
    .object({
      sampleId: z.string().optional(),
      dnaChannel: z.string().optional(),
      gateId: z.string().optional(),
    })
    .strict(),
  proliferation: z
    .object({
      sampleId: z.string().optional(),
      dyeChannel: z.string().optional(),
      maxGenerations: z.number().int().min(2).max(12).optional(),
      undividedPeak: z.number().positive().optional(),
      gateId: z.string().optional(),
    })
    .strict(),
  bead_assay: z
    .object({
      sampleId: z.string().optional(),
      apcChannel: z.string().optional(),
      peChannel: z.string().optional(),
      fscChannel: z.string().optional(),
      sscChannel: z.string().optional(),
      gateId: z.string().optional(),
      analyteCount: z.number().int().min(1).max(30).optional(),
      analyteNames: z.array(z.string()).optional(),
      panelLayout: z
        .object({
          beadACount: z.number().int().min(0),
          beadBCount: z.number().int().min(0),
        })
        .strict()
        .optional(),
      standardCurves: z
        .record(
          z.string(),
          z
            .object({
              a: z.number().finite(),
              b: z.number().finite(),
              c: z.number().positive().finite(),
              d: z.number().finite(),
              lloq: z.number().nonnegative().finite().optional(),
              uloq: z.number().positive().finite().optional(),
              lod: z.number().nonnegative().finite().optional(),
            })
            .strict(),
        )
        .optional(),
    })
    .strict(),
  plot: z
    .object({
      sampleId: z.string().optional(),
      xChannel: z.string().min(1),
      yChannel: z.string().optional(),
      format: z.enum(['svg', 'pdf', 'ascii', 'osi-handoff-v2']).optional(),
      plotType: z.enum(['density', 'contour', 'histogram']).optional(),
      theme: z.enum(['light', 'dark']).optional(),
      colormap: z.enum(['viridis', 'turbo', 'plasma', 'magma', 'jet']).optional(),
      xTransform: TransformSpecSchema.optional(),
      yTransform: TransformSpecSchema.optional(),
      gateId: z.string().optional(),
      excludeQc: z.boolean().optional(),
      toApp: z.string().min(1).optional(),
      label: z.string().min(1).max(512).optional(),
    })
    .strict(),
  convert: z
    .object({
      sampleId: z.string().optional(),
      to: z.enum(['fcs31', 'csv', 'anndata', 'r-script', 'wsp', 'gatingml', 'acs']),
      gateId: z.string().optional(),
      excludeQc: z.boolean().optional(),
      raw: z.boolean().optional(),
      maxEvents: z.number().int().positive().optional(),
    })
    .strict(),
  migrate: z
    .object({
      sourceType: z
        .enum(['wsp', 'xit', 'acs', 'gatingml', 'matrix', 'cytobank', 'omiq', 'fcs-express'])
        .optional(),
      fileName: z.string().optional(),
      content: z.string().optional(),
      contentBytes: z
        .union([z.instanceof(Uint8Array), z.array(z.number().int().min(0).max(255))])
        .optional(),
      contentBase64: z.string().optional(),
      applyToWorkspace: z.boolean().optional(),
    })
    .strict()
    .refine(
      (v) =>
        Boolean(
          (typeof v.content === 'string' && v.content.length > 0) ||
            (v.contentBytes && v.contentBytes.length > 0) ||
            (typeof v.contentBase64 === 'string' && v.contentBase64.length > 0),
        ),
      { message: 'migrate requires content, contentBytes, or contentBase64' },
    ),
  diff: z
    .object({
      kind: z.enum(['fcs', 'workspace']),
      leftId: z.string().min(1),
      rightId: z.string().min(1),
      leftWorkspace: z.unknown().optional(),
      rightWorkspace: z.unknown().optional(),
    })
    .strict(),
  analyze_study: z
    .object({
      sampleIds: z.array(z.string()).optional(),
      templateId: z.string().optional(),
      minGoodFraction: z.number().min(0).max(1).optional(),
      applyToWorkspace: z.boolean().optional(),
      runComparison: z.boolean().optional(),
      channels: z.array(z.string()).optional(),
      baselineIds: z.array(z.string().min(1)).optional(),
      treatmentIds: z.array(z.string().min(1)).optional(),
      baselinePattern: z.string().optional(),
      treatmentPattern: z.string().optional(),
      excludeQc: z.boolean().optional(),
    })
    .strict(),
  compare_samples: z
    .object({
      baselineIds: z.array(z.string()).min(1),
      treatmentIds: z.array(z.string()).min(1),
      channels: z.array(z.string()).optional(),
      minAbsDeltaPct: z.number().min(0).optional(),
    })
    .strict(),
  diagnose_panel: z
    .object({
      sampleId: z.string().optional(),
      fmoChannels: z.array(z.string()).optional(),
      marginWarnFraction: z.number().min(0).max(1).optional(),
      ssmWarnThreshold: z.number().positive().optional(),
    })
    .strict(),
  notion_export: z
    .object({
      sampleId: z.string().optional(),
      title: z.string().optional(),
      format: z.enum(['markdown', 'notion_json', 'both']).optional(),
      parentPageId: z.string().optional(),
      databaseId: z.string().optional(),
      embedUrl: z.string().optional(),
      includeDiagnostics: z.boolean().optional(),
      includeComparison: z.boolean().optional(),
      baselineIds: z.array(z.string().min(1)).optional(),
      treatmentIds: z.array(z.string().min(1)).optional(),
      channels: z.array(z.string()).optional(),
      notes: z.string().optional(),
    })
    .strict(),
  verify_reproducibility: z
    .object({
      sampleId: z.string().optional(),
      repeats: z.number().int().min(2).max(10).optional(),
      excludeQc: z.boolean().optional(),
    })
    .strict(),
  cohort_highdim: z
    .object({
      sampleIds: z.array(z.string().min(1)).min(1).optional(),
      metadata: z.array(SampleMetadataInputSchema).min(1).optional(),
      channels: z.array(z.string().min(1)).min(1).optional(),
      gateId: z.string().min(1).optional(),
      eventsPerSample: z.number().int().min(20).max(50000).optional(),
      maxTotalEvents: z.number().int().min(20).max(500000).optional(),
      samplingMode: z.enum(['equal', 'proportional']).optional(),
      embeddingMethod: z.enum(['umap', 'pca']).optional(),
      clusterMethod: z.enum(['flowsom', 'leiden']).optional(),
      metaClusters: z.number().int().min(2).max(50).optional(),
      gridSize: z.number().int().min(2).max(30).optional(),
      nNeighbors: z.number().int().min(2).max(200).optional(),
      nEpochs: z.number().int().min(1).max(2000).optional(),
      minDist: z.number().min(0).max(1).optional(),
      resolution: z.number().positive().optional(),
      seed: z.number().int().optional(),
      saveCodebook: z.boolean().optional(),
      codebookId: z.string().min(1).optional(),
      codebookName: z.string().min(1).optional(),
      baselineCondition: z.string().min(1).optional(),
      treatmentCondition: z.string().min(1).optional(),
      paired: z.boolean().optional(),
      minCellsPerSample: z.number().int().min(1).optional(),
      includeEventData: z.boolean().optional(),
    })
    .strict(),
  batch_normalize: z
    .object({
      anchorBatchMap: z.record(z.string().min(1), z.string().min(1)),
      channels: z.array(z.string().min(1)).min(1).optional(),
      clusterChannels: z.array(z.string().min(1)).min(1).optional(),
      numClusters: z.number().int().min(1).max(100).optional(),
      quantiles: z.array(z.number().min(0).max(1)).min(2).optional(),
      limit: z.tuple([z.number().finite(), z.number().finite()]).nullable().optional(),
      preAlign: z.boolean().optional(),
      maxAnchorEventsPerBatch: z.number().int().min(50).max(500000).optional(),
      seed: z.number().int().optional(),
      modelId: z.string().min(1).optional(),
      modelName: z.string().min(1).optional(),
      sampleIds: z.array(z.string().min(1)).min(1).optional(),
      sampleBatchMap: z.record(z.string().min(1), z.string().min(1)).optional(),
      inPlace: z.boolean().optional(),
    })
    .strict(),
  cohort_stats: z
    .object({
      design: z.enum(['two-group-unpaired', 'two-group-paired', 'multi-group-anova', 'multi-group-kruskal']),
      sampleIds: z.array(z.string().min(1)).min(1).optional(),
      metadata: z.array(SampleMetadataInputSchema).min(1).optional(),
      gateIds: z.array(z.string().min(1)).min(1).optional(),
      metric: z.enum(['pctParent', 'pctTotal', 'mfi']).optional(),
      channels: z.array(z.string().min(1)).min(1).optional(),
      mfiStatistic: z.enum(['median', 'mean']).optional(),
      baselineCondition: z.string().min(1).optional(),
      treatmentCondition: z.string().min(1).optional(),
      nonParametric: z.boolean().optional(),
      postHoc: z.enum(['tukey', 'dunnett']).optional(),
      alpha: z.number().gt(0).lt(1).optional(),
      aggregateByDonor: z.boolean().optional(),
      compositionalTransform: z.enum(['none', 'clr']).optional(),
      designSource: z.enum(['user_confirmed', 'inferred_from_filename']).optional(),
    })
    .strict(),
} as const;

export const CYTO_TOOLS: Record<CytoToolName, CytoToolDefinition<any, any>> = {
  inspect: {
    name: 'inspect',
    description:
      'Inspect an FCS dataset: version, modality, event count, channel list, embedded spillover matrix, keywords, and optional ASCII plot.',
    inputSchema: TOOL_SCHEMAS.inspect,
    execute(input, ctx) {
      const ds = getDataset(ctx, input.sampleId);
      const ascii = input.asciiPlot
        ? renderAsciiPlot(ds, {
            xChannel: input.asciiPlot.xChannel,
            yChannel: input.asciiPlot.yChannel,
          })
        : undefined;
      return {
        sampleName: ds.sampleName,
        version: ds.version,
        modality: ds.modality,
        eventCount: ds.eventCount,
        channelCount: ds.channels.length,
        dataType: ds.dataType,
        byteOrder: ds.byteOrder,
        timestep: ds.timestep,
        hasSpillover: Boolean(ds.spillover),
        spilloverChannels: ds.spillover?.channels ?? [],
        channels: ds.channels.map((c) => ({
          index: c.index,
          name: c.name,
          stain: c.stain,
          range: c.range,
          voltage: c.voltage,
        })),
        keywords: input.includeKeywords ? ds.keywords : undefined,
        asciiPlot: ascii,
      };
    },
  },

  qc: {
    name: 'qc',
    description:
      'Run PeacoQC time-series quality control (KDE peak extraction, Isolation Tree + spline-smoothed MAD drift detection, margin filtering, and conservative flow-rate fault checks).',
    inputSchema: TOOL_SCHEMAS.qc,
    execute(input, ctx) {
      const ds = getDataset(ctx, input.sampleId);
      const result = runTimeSeriesQc(ds, {
        minGoodFraction: input.minGoodFraction,
        flowRateZThreshold: input.flowRateZThreshold,
        signalDriftZThreshold: input.signalDriftZThreshold,
        numBins: input.numBins,
        checkMargins: input.checkMargins,
        channels: input.channels,
      });
      recordProvenance(
        ctx,
        'qc',
        `QC on ${ds.sampleName}: ${(result.goodEventFraction * 100).toFixed(1)}% good events (${result.passed ? 'PASS' : 'FAIL'})`,
      );
      return {
        sampleName: result.sampleName,
        totalEvents: result.totalEvents,
        goodEvents: result.goodEvents,
        goodEventFraction: Number(result.goodEventFraction.toFixed(4)),
        marginEvents: result.marginEvents,
        flaggedBinCount: result.flaggedBinCount,
        totalBins: result.totalBins,
        passed: result.passed,
        minGoodFraction: result.minGoodFraction,
        anomalousIntervals: result.anomalousIntervals,
        flaggedChannels: result.flaggedChannels,
        hasTimeChannel: result.hasTimeChannel,
        flowRateAssessed: result.flowRateAssessed,
        timeUnit: result.timeUnit,
        nonMonotonicTime: result.nonMonotonicTime,
        warnings: result.warnings,
      };
    },
  },

  compensate: {
    name: 'compensate',
    description:
      'Compute a spillover matrix from single-stain controls (or apply embedded $SPILLOVER) and compensate the sample.',
    inputSchema: TOOL_SCHEMAS.compensate,
    execute(input, ctx) {
      const ds = getDataset(ctx, input.sampleId);
      let comp: CompensationMatrix;
      if (input.singleStainMap && Object.keys(input.singleStainMap).length > 0) {
        const singleStains: Record<string, FcsDataset> = Object.create(null);
        for (const [ch, refId] of Object.entries(input.singleStainMap)) {
          if (ch === '__proto__' || ch === 'constructor' || ch === 'prototype') continue;
          singleStains[ch] = getDataset(ctx, refId as string);
        }
        const unstained = input.unstainedId ? getDataset(ctx, input.unstainedId) : undefined;
        comp = computeSpilloverFromControls({ unstained, singleStains });
      } else if (ds.spillover) {
        comp = buildCompensationMatrix(ds.spillover, `comp_${ds.sampleName}`, `${ds.sampleName} Embedded Matrix`);
      } else {
        throw new Error('No single-stain controls provided and no embedded $SPILLOVER found');
      }

      const compensated = applyCompensation(ds, comp);
      const outId = input.outputSampleId ?? `${ds.sampleName}_comp`;
      ctx.datasets.set(outId, compensated);
      ctx.workspace.compensationMatrices = [
        ...ctx.workspace.compensationMatrices.filter((m) => m.id !== comp.id),
        comp,
      ];
      const qcStatus =
        comp.qcStatus ??
        (comp.conditionNumber > SPILLOVER_CONDITION_WARN_THRESHOLD ? 'warn' : 'pass');
      const qcWarnings = comp.qcWarnings ?? [];
      recordProvenance(
        ctx,
        'compensate',
        `Compensated ${ds.sampleName} -> ${outId} (${comp.channels.length} channels, cond=${comp.conditionNumber.toFixed(2)}, qc=${qcStatus.toUpperCase()})`,
      );
      return {
        outputSampleId: outId,
        channels: comp.channels,
        conditionNumber: Number(comp.conditionNumber.toFixed(3)),
        qcStatus,
        qcWarnings,
        ...(comp.determinant !== undefined && Number.isFinite(comp.determinant)
          ? { determinant: Number(comp.determinant.toPrecision(6)) }
          : {}),
        ...(comp.scaledDeterminant !== undefined && Number.isFinite(comp.scaledDeterminant)
          ? { scaledDeterminant: Number(comp.scaledDeterminant.toPrecision(6)) }
          : {}),
        spillover: comp.spillover,
      };
    },
  },

  unmix: {
    name: 'unmix',
    description:
      'Extract full-spectrum reference signatures (with optional Autofluorescence endmember) and unmix via OLS, Weighted Least Squares (WLS), or Lawson-Hanson NNLS.',
    inputSchema: TOOL_SCHEMAS.unmix,
    execute(input, ctx) {
      const ds = getDataset(ctx, input.sampleId);
      const singleStains: Record<string, FcsDataset> = Object.create(null);
      for (const [fluor, refId] of Object.entries(input.singleStainMap)) {
        if (fluor === '__proto__' || fluor === 'constructor' || fluor === 'prototype') continue;
        singleStains[fluor] = getDataset(ctx, refId as string);
      }
      const unstained = input.unstainedId ? getDataset(ctx, input.unstainedId) : undefined;
      const detectors =
        input.detectors ??
        ds.channels.filter((c) => !c.isScatterOrTime).map((c) => c.name);
      const method = input.method ?? 'ols';

      const model: SpectralUnmixingModel = extractSpectralSignatures({
        unstained,
        singleStains,
        detectors,
        includeAutofluorescence: input.includeAutofluorescence ?? Boolean(unstained),
        method,
      });
      const res = unmixSpectral(ds, model, method);
      const outId = input.outputSampleId ?? `${ds.sampleName}_unmixed_${method}`;
      ctx.datasets.set(outId, res.dataset);
      ctx.workspace.unmixingModels = [
        ...ctx.workspace.unmixingModels.filter((m) => m.id !== model.id),
        model,
      ];
      recordProvenance(
        ctx,
        'unmix',
        `Unmixed ${ds.sampleName} (${method.toUpperCase()}) -> ${outId} (${model.endmembers.join(', ')})`,
      );
      return {
        outputSampleId: outId,
        method,
        endmembers: model.endmembers,
        detectors: model.detectors,
        conditionNumber: Number(model.conditionNumber.toFixed(3)),
        meanRmsResidual: Number.isFinite(res.meanRmsResidual)
          ? Number(res.meanRmsResidual.toFixed(3))
          : Number.NaN,
      };
    },
  },

  gate: {
    name: 'gate',
    description:
      'Add, update, remove, evaluate gates in the hierarchical DAG, or validate a gate boundary against an FMO control.',
    inputSchema: TOOL_SCHEMAS.gate,
    execute(input, ctx) {
      const ds = getDataset(ctx, input.sampleId);
      if (input.action === 'check_fmo') {
        const fmoDs = getDataset(ctx, input.fmoSampleId);
        const targetGate =
          (input.gate as GateNode | undefined) ??
          ctx.workspace.gates.find((g) => g.id === input.gateId);
        if (!targetGate) throw new Error('check_fmo requires gate or gateId');
        return checkFmoBoundary({
          fmoDataset: fmoDs,
          gate: targetGate,
          allGates: ctx.workspace.gates,
          maxAllowedPct: input.maxFmoLeakagePct,
          transforms: ctx.workspace.transforms,
        });
      }

      let candidateGates = ctx.workspace.gates;
      let provenanceSummary: string | null = null;

      if (input.action === 'add' || input.action === 'update') {
        if (!input.gate) throw new Error('gate action add/update requires a gate definition');
        const g = input.gate as GateNode;
        candidateGates = [
          ...ctx.workspace.gates.filter((existing) => existing.id !== g.id),
          g,
        ];
        provenanceSummary = `${input.action} gate "${g.name}" (${g.id})`;
      } else if (input.action === 'remove') {
        if (!input.gateId) throw new Error('gate action remove requires gateId');
        const removed = new Set<string>([input.gateId]);
        let prevSize = 0;
        while (removed.size !== prevSize) {
          prevSize = removed.size;
          for (const g of ctx.workspace.gates) {
            if (removed.has(g.id)) continue;
            if (
              (g.parentId && removed.has(g.parentId)) ||
              (g.type === 'boolean' && g.refs.some((ref) => removed.has(ref)))
            ) {
              removed.add(g.id);
            }
          }
        }
        candidateGates = ctx.workspace.gates.filter((g) => !removed.has(g.id));
        provenanceSummary =
          removed.size > 1
            ? `Removed gate "${input.gateId}" and ${removed.size - 1} dependent gate(s)`
            : `Removed gate "${input.gateId}"`;
      }

      // Validate DAG against candidateGates BEFORE mutating ctx.workspace so failed adds/updates never poison session state
      const ev = evaluateGateDag(ds, candidateGates, {
        transforms: ctx.workspace.transforms,
      });
      if (provenanceSummary !== null) {
        ctx.workspace.gates = candidateGates;
        recordProvenance(ctx, 'gate', provenanceSummary, {
          action: input.action,
          ...(input.gate ? { gate: input.gate } : {}),
          ...(input.gateId ? { gateId: input.gateId } : {}),
        });
      }
      return {
        order: ev.order,
        counts: Object.fromEntries(ev.counts.entries()),
        gateCount: ctx.workspace.gates.length,
      };
    },
  },

  propose_gates: {
    name: 'propose_gates',
    description:
      'Automatically propose a modality-aware hierarchical gating strategy with confidence scores and biological rationale.',
    inputSchema: TOOL_SCHEMAS.propose_gates,
    execute(input, ctx) {
      const ds = getDataset(ctx, input.sampleId);
      const proposed = proposeGatingStrategy(ds, {
        transforms: ctx.workspace.transforms,
      });
      if (input.applyToWorkspace) {
        ctx.workspace.gates = proposed.map((p) => p.gate);
        recordProvenance(
          ctx,
          'propose_gates',
          `Proposed and applied ${proposed.length} gates to ${ds.sampleName}`,
        );
      }
      return {
        sampleName: ds.sampleName,
        modality: ds.modality,
        proposedCount: proposed.length,
        proposals: proposed,
      };
    },
  },

  apply_template: {
    name: 'apply_template',
    description:
      'Apply a built-in or workspace gating template pack onto a dataset with ontology-based channel matching.',
    inputSchema: TOOL_SCHEMAS.apply_template,
    execute(input, ctx) {
      const ds = getDataset(ctx, input.sampleId);
      const pack = BUILTIN_GATING_TEMPLATES.find((t) => t.id === input.templateId);
      if (!pack) {
        throw new Error(
          `Unknown template "${input.templateId}". Available: ${BUILTIN_GATING_TEMPLATES.map((t) => t.id).join(', ')}`,
        );
      }
      const res = applyGateTemplate(ds, pack, { transforms: ctx.workspace.transforms });
      if (input.applyToWorkspace !== false) {
        ctx.workspace.gates = res.gates;
        recordProvenance(
          ctx,
          'apply_template',
          `Applied template "${pack.id}" (${res.gates.length} gates) to ${ds.sampleName}`,
        );
      }
      return {
        templateId: pack.id,
        appliedGates: res.gates.length,
        skippedSteps: res.skippedSteps,
        counts: Object.fromEntries(res.evaluation.counts.entries()),
        gates: res.gates,
      };
    },
  },

  stats: {
    name: 'stats',
    description:
      'Compute live population statistics (count, %parent, %total, MFI, gMFI, median, rSD, CV, rCV) across all gates, or export an osi-handoff-v2 (osi.table/1) bundle.',
    inputSchema: TOOL_SCHEMAS.stats,
    execute(input, ctx) {
      const fmt = input.format ?? 'json';
      if (fmt === 'osi-handoff-v2') {
        const targetKeys: string[] =
          input.sampleIds && input.sampleIds.length > 0
            ? input.sampleIds
            : [input.sampleId ?? ctx.activeSampleId ?? ctx.datasets.keys().next().value].filter(
                (v): v is string => typeof v === 'string' && v.length > 0,
              );
        if (targetKeys.length === 0) {
          throw new Error('No dataset loaded in FlowCyto context');
        }
        const sampleEntries = targetKeys.map((key) => {
          const sampleDs = getDataset(ctx, key);
          const resolvedSample = resolveWorkspaceSampleGates(ctx.workspace, sampleDs, key);
          const qcRes = input.excludeQc ? runTimeSeriesQc(sampleDs) : undefined;
          const sampleStats = computePopulationStats(sampleDs, resolvedSample.gates, {
            channels: input.channels,
            transforms: resolvedSample.transforms,
            rootMask: qcRes ? qcRes.mask : null,
            includeRoot: false,
          });
          return {
            resolvedSample,
            sample: {
              sampleId: key,
              sampleName: sampleDs.sampleName,
              dataset: sampleDs,
              stats: sampleStats,
              ...(qcRes ? { rootMask: qcRes.mask, qcPassed: qcRes.passed } : {}),
            } as OsiPopulationSampleInput,
          };
        });
        const samples: OsiPopulationSampleInput[] = sampleEntries.map((e) => e.sample);
        const primaryGates =
          sampleEntries.length === 1 ? sampleEntries[0].resolvedSample.gates : ctx.workspace.gates;
        const primaryTransforms =
          sampleEntries.length === 1
            ? sampleEntries[0].resolvedSample.transforms
            : ctx.workspace.transforms;
        const anyCompensated = samples.some(
          (s) => s.dataset?.keywords.FLOWCYTO_COMPENSATED?.trim().toLowerCase() === 'true',
        );
        const anyUnmixed = samples.some(
          (s) => s.dataset?.keywords.FLOWCYTO_UNMIXED?.trim().toLowerCase() === 'true',
        );
        const matchedComp = anyCompensated
          ? [...ctx.workspace.compensationMatrices]
              .reverse()
              .find((m) =>
                samples.some(
                  (s) =>
                    s.dataset &&
                    m.channels.length > 0 &&
                    m.channels.every((ch) => resolveChannelIndex(s.dataset!, ch) >= 0),
                ),
              )
          : undefined;
        const matchedUnmix = anyUnmixed ? ctx.workspace.unmixingModels.at(-1) : undefined;
        const bundle = exportOsiPopulationHandoffV2({
          samples,
          gates: primaryGates,
          transforms: primaryTransforms,
          sampleMetadata: ctx.workspace.sampleMetadata,
          studyTitle: input.studyTitle ?? ctx.workspace.name,
          qcFilterApplied: Boolean(input.excludeQc),
          compensation: matchedComp,
          compensationMatrices: ctx.workspace.compensationMatrices,
          compensationApplied: anyCompensated,
          unmixing: matchedUnmix,
          unmixingModels: ctx.workspace.unmixingModels,
          toApp: input.toApp ?? 'sigcurve',
          payloadFormat: input.payloadFormat ?? 'json',
          rawInputSha256s: input.rawInputSha256s,
        });
        return {
          format: 'osi-handoff-v2',
          sampleName: samples[0].sampleName ?? samples[0].sampleId,
          envelope: bundle.envelope,
          envelopeCanonicalJson: bundle.envelopeCanonicalJson,
          envelopeSha256: bundle.envelopeSha256,
          table: bundle.table,
          csv: bundle.csv,
          stats: samples[0].stats ?? [],
        };
      }

      const targetKey = input.sampleId ?? ctx.activeSampleId;
      const ds = getDataset(ctx, input.sampleId);
      const resolvedSample = resolveWorkspaceSampleGates(ctx.workspace, ds, targetKey);
      const rootMask = input.excludeQc ? runTimeSeriesQc(ds).mask : null;
      const stats = computePopulationStats(ds, resolvedSample.gates, {
        channels: input.channels,
        transforms: resolvedSample.transforms,
        rootMask,
      });
      if (fmt === 'csv' || fmt === 'tsv') {
        return { format: fmt, text: exportStatsTable(stats, fmt, ds.sampleName), stats };
      }
      if (fmt === 'prism') {
        return {
          format: 'prism',
          text: exportPrismPzfx([{ groupName: 'All Samples', samples: [{ sampleName: ds.sampleName, stats }] }]),
          stats,
        };
      }
      return { format: 'json', sampleName: ds.sampleName, stats };
    },
  },

  dimred: {
    name: 'dimred',
    description:
      'Run deterministic high-dimensional embedding (PCA, UMAP) or clustering (FlowSOM, Leiden) with cluster x marker heatmaps.',
    inputSchema: TOOL_SCHEMAS.dimred,
    execute(input, ctx) {
      const ds = getDataset(ctx, input.sampleId);
      let mask: Uint8Array | null = null;
      if (input.gateId) {
        const ev = evaluateGateDag(ds, ctx.workspace.gates, {
          transforms: ctx.workspace.transforms,
        });
        mask = ev.masks.get(input.gateId) ?? null;
      }
      if (input.method === 'pca') {
        const res = runPca(ds, {
          channels: input.channels,
          maxEvents: input.maxEvents,
          mask,
          seed: input.seed,
          transforms: ctx.workspace.transforms,
        });
        return {
          method: 'pca',
          channels: res.channels,
          eventCount: res.sampleIndices.length,
          explainedVarianceRatio: res.explainedVarianceRatio,
        };
      }
      if (input.method === 'umap') {
        const res = runUmap(ds, {
          channels: input.channels,
          maxEvents: input.maxEvents,
          mask,
          seed: input.seed,
          transforms: ctx.workspace.transforms,
        });
        return {
          method: 'umap',
          channels: res.channels,
          eventCount: res.sampleIndices.length,
        };
      }
      if (input.method === 'flowsom') {
        const res = runFlowSom(ds, {
          channels: input.channels,
          maxEvents: input.maxEvents,
          metaClusters: input.metaClusters,
          mask,
          seed: input.seed,
          transforms: ctx.workspace.transforms,
        });
        return {
          method: 'flowsom',
          channels: res.channels,
          eventCount: res.sampleIndices.length,
          clusterCount: res.clusterCount,
          clusterSizes: res.clusterSizes,
          heatmapMedians: res.heatmapMedians,
          heatmapZScores: res.heatmapZScores,
        };
      }
      const res = runLeidenClustering(ds, {
        channels: input.channels,
        maxEvents: input.maxEvents,
        mask,
        seed: input.seed,
        transforms: ctx.workspace.transforms,
      });
      return {
        method: 'leiden',
        channels: res.channels,
        eventCount: res.sampleIndices.length,
        clusterCount: res.clusterCount,
        clusterSizes: res.clusterSizes,
        heatmapMedians: res.heatmapMedians,
        heatmapZScores: res.heatmapZScores,
      };
    },
  },

  cell_cycle: {
    name: 'cell_cycle',
    description:
      'Fit broadened-polynomial DNA cell cycle model (Gaussian G0/G1 & G2/M + 4-compartment broadened S-phase: %G0/G1, %S, %G2/M, G2/G1 ratio, CV_G1).',
    inputSchema: TOOL_SCHEMAS.cell_cycle,
    execute(input, ctx) {
      const ds = getDataset(ctx, input.sampleId);
      let mask: Uint8Array | null = null;
      if (input.gateId) {
        const ev = evaluateGateDag(ds, ctx.workspace.gates, {
          transforms: ctx.workspace.transforms,
        });
        mask = ev.masks.get(input.gateId) ?? null;
      }
      return analyzeCellCycle(ds, { dnaChannel: input.dnaChannel, mask });
    },
  },

  proliferation: {
    name: 'proliferation',
    description:
      'Fit CFSE/CTV halving generations (G0..Gn) and compute Roederer 2011 Division, Proliferation, Expansion, and Replication Indices plus % Divided.',
    inputSchema: TOOL_SCHEMAS.proliferation,
    execute(input, ctx) {
      const ds = getDataset(ctx, input.sampleId);
      let mask: Uint8Array | null = null;
      if (input.gateId) {
        const ev = evaluateGateDag(ds, ctx.workspace.gates, {
          transforms: ctx.workspace.transforms,
        });
        mask = ev.masks.get(input.gateId) ?? null;
      }
      return analyzeProliferation(ds, {
        dyeChannel: input.dyeChannel,
        maxGenerations: input.maxGenerations,
        undividedPeak: input.undividedPeak,
        mask,
      });
    },
  },

  bead_assay: {
    name: 'bead_assay',
    description:
      'Identify multiplex cytokine bead clusters (LEGENDplex/CBA) across FSC/SSC and APC, compute PE reporter MFI/gMFI/rCV, and interpolate optional 4PL standard curves.',
    inputSchema: TOOL_SCHEMAS.bead_assay,
    execute(input, ctx) {
      const ds = getDataset(ctx, input.sampleId);
      let mask: Uint8Array | null = null;
      if (input.gateId) {
        const ev = evaluateGateDag(ds, ctx.workspace.gates, {
          transforms: ctx.workspace.transforms,
        });
        mask = ev.masks.get(input.gateId) ?? null;
      }
      return analyzeMultiplexBeads(ds, {
        apcChannel: input.apcChannel,
        peChannel: input.peChannel,
        fscChannel: input.fscChannel,
        sscChannel: input.sscChannel,
        analyteCount: input.analyteCount,
        analyteNames: input.analyteNames,
        panelLayout: input.panelLayout,
        standardCurves: input.standardCurves,
        mask,
      });
    },
  },

  plot: {
    name: 'plot',
    description:
      'Render a cytometry plot as publication vector SVG, valid PDF 1.4, or terminal ASCII density plot.',
    inputSchema: TOOL_SCHEMAS.plot,
    execute(input, ctx) {
      const targetKey = input.sampleId ?? ctx.activeSampleId;
      const ds = getDataset(ctx, input.sampleId);
      const resolvedSample = resolveWorkspaceSampleGates(ctx.workspace, ds, targetKey);
      const rootMask = input.excludeQc ? runTimeSeriesQc(ds).mask : null;
      let mask: Uint8Array | null = rootMask;
      if (input.gateId) {
        const ev = evaluateGateDag(ds, resolvedSample.gates, {
          transforms: resolvedSample.transforms,
          compensationMatrices: ctx.workspace.compensationMatrices,
          unmixingModels: ctx.workspace.unmixingModels,
          rootMask,
        });
        mask = ev.masks.get(input.gateId) ?? rootMask;
      }
      const maskDigest = computeMaskDigest(mask, ds.eventCount);
      const format = input.format ?? 'svg';
      if (format === 'ascii') {
        return {
          format: 'ascii',
          maskDigest,
          content: renderAsciiPlot(ds, {
            xChannel: input.xChannel,
            yChannel: input.yChannel,
            xTransform: input.xTransform ?? resolvedSample.transforms[input.xChannel],
            yTransform:
              input.yTransform ?? (input.yChannel ? resolvedSample.transforms[input.yChannel] : undefined),
            mask,
          }),
        };
      }
      if (format === 'pdf') {
        const bytes = exportPlotPdf(ds, {
          xChannel: input.xChannel,
          yChannel: input.yChannel,
          plotType: input.plotType,
          theme: input.theme,
          colormap: input.colormap,
          xTransform: input.xTransform ?? resolvedSample.transforms[input.xChannel],
          yTransform:
            input.yTransform ?? (input.yChannel ? resolvedSample.transforms[input.yChannel] : undefined),
          gates: resolvedSample.gates,
          mask,
        });
        return { format: 'pdf', maskDigest, byteLength: bytes.length, bytes };
      }
      if (format === 'osi-handoff-v2') {
        const bundle = exportOsiSvgPanelHandoffV2({
          dataset: ds,
          plot: {
            xChannel: input.xChannel,
            yChannel: input.yChannel,
            plotType: input.plotType,
            theme: input.theme ?? 'light',
            colormap: input.colormap,
            xTransform: input.xTransform ?? resolvedSample.transforms[input.xChannel],
            yTransform:
              input.yTransform ?? (input.yChannel ? resolvedSample.transforms[input.yChannel] : undefined),
            gates: resolvedSample.gates,
            mask,
          },
          transforms: resolvedSample.transforms,
          compensationMatrices: ctx.workspace.compensationMatrices,
          unmixingModels: ctx.workspace.unmixingModels,
          excludeQc: Boolean(input.excludeQc),
          rootMask: rootMask ?? undefined,
          toApp: input.toApp ?? 'figsmith',
          label: input.label,
        });
        return {
          format: 'osi-handoff-v2',
          maskDigest,
          payloadContract: bundle.envelope.payloadContract,
          envelope: bundle.envelope,
          envelopeCanonicalJson: bundle.envelopeCanonicalJson,
          envelopeSha256: bundle.envelopeSha256,
          cleanSha256: bundle.envelope.cleanSha256,
          content: bundle.payload,
        };
      }
      const svg = exportPlotSvg(ds, {
        xChannel: input.xChannel,
        yChannel: input.yChannel,
        plotType: input.plotType,
        theme: input.theme,
        colormap: input.colormap,
        xTransform: input.xTransform ?? resolvedSample.transforms[input.xChannel],
        yTransform:
          input.yTransform ?? (input.yChannel ? resolvedSample.transforms[input.yChannel] : undefined),
        gates: resolvedSample.gates,
        mask,
      });
      return { format: 'svg', maskDigest, content: svg };
    },
  },

  convert: {
    name: 'convert',
    description:
      'Export dataset/workspace to FCS 3.1 (optionally pre-gated, QC-filtered, and compensated/unmixed), CSV, Python AnnData/FlowKit bundle, R flowCore script, FlowJo .wsp, Gating-ML 2.0, or ISAC .acs archive.',
    inputSchema: TOOL_SCHEMAS.convert,
    execute(input, ctx) {
      const targetKey = input.sampleId ?? ctx.activeSampleId;
      const ds = getDataset(ctx, input.sampleId);
      const resolvedSample = resolveWorkspaceSampleGates(ctx.workspace, ds, targetKey);
      const rootMask = input.excludeQc ? runTimeSeriesQc(ds).mask : null;
      let mask: Uint8Array | null = rootMask;
      let gateName: string | undefined;
      if (input.gateId) {
        const targetGate = resolvedSample.gates.find((g) => g.id === input.gateId);
        if (!targetGate) {
          throw new Error(`Gate "${input.gateId}" not found in workspace`);
        }
        gateName = targetGate.name;
        const ev = evaluateGateDag(ds, resolvedSample.gates, {
          transforms: resolvedSample.transforms,
          compensationMatrices: ctx.workspace.compensationMatrices,
          unmixingModels: ctx.workspace.unmixingModels,
          rootMask,
        });
        mask = ev.masks.get(input.gateId) ?? rootMask;
      }
      const maskDigest = computeMaskDigest(mask, ds.eventCount);
      const isCompensated =
        ds.keywords.FLOWCYTO_COMPENSATED?.toLowerCase() === 'true';
      const subsetApplied = Boolean(mask || input.maxEvents !== undefined || input.gateId || input.excludeQc);
      const exportDs = subsetApplied
        ? subsetDataset(ds, mask, {
            gateName,
            gateId: input.gateId,
            qcExcluded: Boolean(input.excludeQc),
            maxEvents: input.maxEvents,
          })
        : ds;
      const meta = {
        eventCount: exportDs.eventCount,
        parentEventCount: ds.eventCount,
        gateId: input.gateId ?? null,
        gateName: gateName ?? null,
        excludeQc: Boolean(input.excludeQc),
        compensated: isCompensated,
        maskDigest,
      };
      switch (input.to) {
        case 'fcs31': {
          const bytes = writeFcs(exportDs, { version: 'FCS3.1' });
          return { format: 'fcs31', ...meta, byteLength: bytes.length, bytes };
        }
        case 'csv':
          return { format: 'csv', ...meta, content: exportEventsCsv(exportDs) };
        case 'anndata':
          return {
            format: 'anndata',
            ...meta,
            bundle: exportPythonHandoff(exportDs),
          };
        case 'r-script':
          return { format: 'r-script', content: exportRFlowCoreScript(exportDs) };
        case 'wsp': {
          const activeComp = ctx.workspace.compensationMatrices.at(-1);
          const wspSpillover = activeComp
            ? { channels: activeComp.channels, matrix: activeComp.spillover, sourceKeyword: 'computed' as const }
            : ds.spillover;
          return {
            format: 'wsp',
            content: writeWsp({
              samples: [
                {
                  name: ds.sampleName,
                  gates: ctx.workspace.gates,
                  spillover: wspSpillover,
                  transforms: ctx.workspace.transforms,
                },
              ],
            }),
          };
        }
        case 'gatingml':
          return {
            format: 'gatingml',
            content: writeGatingMl(ctx.workspace.gates, ctx.workspace.transforms),
          };
        case 'acs': {
          const fcsBytes = writeFcs(exportDs, { version: 'FCS3.1' });
          const gmlBytes = new TextEncoder().encode(
            writeGatingMl(ctx.workspace.gates, ctx.workspace.transforms),
          );
          const fcsEntryName = sanitizeAcsFcsName(exportDs.sampleName);
          const hasWorkspaceState =
            ctx.workspace.gates.length > 0 ||
            ctx.workspace.compensationMatrices.length > 0 ||
            ctx.workspace.unmixingModels.length > 0 ||
            ctx.workspace.layouts.length > 0 ||
            ctx.workspace.samples.length > 0 ||
            ctx.workspace.provenance.length > 0 ||
            Object.keys(ctx.workspace.transforms).length > 0;
          const entries: Record<string, Uint8Array> = {
            [fcsEntryName]: fcsBytes,
            'gating.xml': gmlBytes,
          };
          if (hasWorkspaceState) {
            let wsJson: string;
            try {
              wsJson = serializeWorkspaceJson(ctx.workspace);
            } catch {
              wsJson = JSON.stringify(ctx.workspace, null, 2) + '\n';
            }
            entries['workspace.flowcyto.json'] = new TextEncoder().encode(wsJson);
          }
          const bytes = writeAcs(entries);
          return { format: 'acs', ...meta, byteLength: bytes.length, bytes };
        }
        default:
          throw new Error(`Unsupported convert target: "${String(input.to)}"`);
      }
    },
  },

  migrate: {
    name: 'migrate',
    description:
      'Migrate FlowJo .wsp, CytExpert .xit, ISAC .acs, Gating-ML 2.0, FCS Express, Cytobank, or OMIQ artifacts into a canonical .flowcyto.json workspace.',
    inputSchema: TOOL_SCHEMAS.migrate,
    execute(input, ctx) {
      let bytes: Uint8Array | undefined;
      if (input.contentBytes instanceof Uint8Array) {
        bytes = input.contentBytes;
      } else if (Array.isArray(input.contentBytes)) {
        bytes = Uint8Array.from(input.contentBytes);
      } else if (typeof input.contentBase64 === 'string' && input.contentBase64.length > 0) {
        const cleaned = input.contentBase64.replace(/\s+/g, '');
        if (typeof Buffer !== 'undefined') {
          bytes = new Uint8Array(Buffer.from(cleaned, 'base64'));
        } else {
          const bin = atob(cleaned);
          bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        }
      }

      const fileName = input.fileName ?? 'imported';
      const lowerName = fileName.toLowerCase();
      const isAcsInput =
        input.sourceType === 'acs' ||
        lowerName.endsWith('.acs') ||
        (Boolean(bytes && bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) &&
          !lowerName.endsWith('.xit') &&
          !lowerName.endsWith('.xitm') &&
          !lowerName.endsWith('.xitc') &&
          !(bytes && isXitBytes(bytes)) &&
          input.sourceType !== 'xit');

      if (isAcsInput) {
        if (!bytes || bytes.length === 0) {
          throw new Error(`ACS archive "${fileName}" requires binary bytes (pass contentBytes or contentBase64).`);
        }
        const archive = parseAcs(bytes);
        const warnings: string[] = [];
        const decoder = new TextDecoder('utf-8');
        const now = new Date().toISOString();
        let workspace: FlowCytoWorkspace = {
          schemaVersion: '1.0.0',
          id: `ws_${Date.now().toString(36)}`,
          name: `Migrated from ${fileName}`,
          createdAt: now,
          updatedAt: now,
          description: `Migrated from ACS archive (${fileName})`,
          groups: [{ id: 'all_samples', name: 'All Samples', color: '#3b82f6' }],
          samples: [],
          gates: [],
          compensationMatrices: [],
          unmixingModels: [],
          layouts: [],
          transforms: {},
          provenance: [
            {
              timestamp: now,
              tool: 'migrate',
              actor: 'ai',
              summary: `Migrated ACS archive "${fileName}"`,
            },
          ],
        };

        const entries = Object.entries(archive.files);
        const wsEntry = entries.find(([k]) => /\.flowcyto\.json$/i.test(k));
        const wspEntry = entries.find(([k]) => /\.wsp$/i.test(k));
        const gmlEntries = entries.filter(([k]) => /\.xml$/i.test(k) && !/^toc\d*\.xml$/i.test(k.split('/').pop() ?? k));

        if (wspEntry) {
          try {
            const wsp = parseWsp(decoder.decode(wspEntry[1]));
            workspace.gates = wsp.gates;
            workspace.transforms = { ...workspace.transforms, ...wsp.transforms };
            for (const m of wsp.spilloverMatrices) {
              try {
                workspace.compensationMatrices.push(buildCompensationMatrix(m.spillover, m.id, m.name));
              } catch (err) {
                warnings.push(`Skipped uninvertible matrix "${m.name}": ${err instanceof Error ? err.message : String(err)}`);
              }
            }
            if (wsp.unmixingModels && wsp.unmixingModels.length > 0) {
              workspace.unmixingModels.push(...wsp.unmixingModels);
            }
          } catch (err) {
            warnings.push(`Could not parse WSP "${wspEntry[0]}": ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        for (const [k, data] of gmlEntries) {
          if (workspace.gates.length > 0 && workspace.unmixingModels.length > 0) break;
          const xmlText = decoder.decode(data);
          if (!xmlText.includes('Gating-ML') && !xmlText.includes('Gate')) continue;
          try {
            const gml = parseGatingMl(xmlText);
            if (workspace.gates.length === 0) workspace.gates = gml.gates;
            workspace.transforms = { ...workspace.transforms, ...gml.transforms };
            if (workspace.unmixingModels.length === 0 && gml.unmixingModels && gml.unmixingModels.length > 0) {
              workspace.unmixingModels.push(...gml.unmixingModels);
            }
          } catch (err) {
            warnings.push(`Skipped XML "${k}": ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        if (wsEntry) {
          try {
            const parsedWs = parseWorkspaceJson(decoder.decode(wsEntry[1]));
            workspace = {
              ...parsedWs,
              gates: parsedWs.gates.length > 0 ? parsedWs.gates : workspace.gates,
              compensationMatrices:
                parsedWs.compensationMatrices.length > 0
                  ? parsedWs.compensationMatrices
                  : workspace.compensationMatrices,
              unmixingModels:
                parsedWs.unmixingModels.length > 0
                  ? parsedWs.unmixingModels
                  : workspace.unmixingModels,
              transforms: { ...workspace.transforms, ...parsedWs.transforms },
            };
          } catch (err) {
            warnings.push(`Could not parse workspace JSON "${wsEntry[0]}": ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        const fcsKeys = listAcsFcsKeys(archive);
        if (workspace.samples.length === 0) {
          for (let i = 0; i < fcsKeys.length; i++) {
            const key = fcsKeys[i];
            const base = key.split('/').pop() ?? key;
            workspace.samples.push({
              id: `acs_sample_${i + 1}`,
              name: base,
              filePath: key,
              groupId: workspace.groups[0]?.id ?? 'all_samples',
              modality: 'conventional',
            });
          }
        }

        const report = {
          sourceType: 'acs' as const,
          workspace,
          importedGates: workspace.gates.length,
          importedMatrices: workspace.compensationMatrices.length,
          importedSamples: workspace.samples.length,
          warnings,
        };
        if (input.applyToWorkspace) {
          ctx.workspace.gates = workspace.gates;
          ctx.workspace.compensationMatrices.push(...workspace.compensationMatrices);
          Object.assign(ctx.workspace.transforms, workspace.transforms);
          if (workspace.sampleGates) {
            ctx.workspace.sampleGates = {
              ...(ctx.workspace.sampleGates ?? {}),
              ...workspace.sampleGates,
            };
          }
          if (workspace.sampleTransforms) {
            ctx.workspace.sampleTransforms = {
              ...(ctx.workspace.sampleTransforms ?? {}),
              ...workspace.sampleTransforms,
            };
          }
          recordProvenance(
            ctx,
            'migrate',
            `Migrated acs: ${report.importedGates} gates, ${report.importedMatrices} matrices, ${report.importedSamples} samples`,
          );
        }
        return report;
      }

      const report = migrateWorkspace({
        sourceType: input.sourceType === 'acs' ? undefined : input.sourceType,
        fileName: input.fileName,
        content: input.content ?? '',
        contentBytes: bytes,
      });
      if (input.applyToWorkspace) {
        ctx.workspace.gates = report.workspace.gates;
        ctx.workspace.compensationMatrices.push(...report.workspace.compensationMatrices);
        Object.assign(ctx.workspace.transforms, report.workspace.transforms);
        const migratedSampleGates = report.workspace.sampleGates ?? report.sampleGates;
        if (migratedSampleGates) {
          ctx.workspace.sampleGates = {
            ...(ctx.workspace.sampleGates ?? {}),
            ...migratedSampleGates,
          };
        }
        if (report.workspace.sampleTransforms) {
          ctx.workspace.sampleTransforms = {
            ...(ctx.workspace.sampleTransforms ?? {}),
            ...report.workspace.sampleTransforms,
          };
        }
        recordProvenance(
          ctx,
          'migrate',
          `Migrated ${report.sourceType}: ${report.importedGates} gates, ${report.importedMatrices} matrices`,
        );
      }
      return report;
    },
  },

  diff: {
    name: 'diff',
    description:
      'Compute a semantic structural diff between two FCS files or two .flowcyto.json workspaces.',
    inputSchema: TOOL_SCHEMAS.diff,
    execute(input, ctx) {
      if (input.kind === 'fcs') {
        const left = getDataset(ctx, input.leftId);
        const right = getDataset(ctx, input.rightId);
        return diffFcsHeaders(left, right);
      }
      const leftWs = input.leftWorkspace as FlowCytoWorkspace | undefined;
      const rightWs = input.rightWorkspace as FlowCytoWorkspace | undefined;
      if (!leftWs || !rightWs) {
        throw new Error('Workspace diff requires leftWorkspace and rightWorkspace objects');
      }
      return diffWorkspaces(leftWs, rightWs);
    },
  },

  analyze_study: {
    name: 'analyze_study',
    description:
      'Run end-to-end automated cytometry study analysis: modality detection, PeacoQC, compensation, auto-gating/template, FMO audit, cohort comparison, and panel diagnostics.',
    inputSchema: TOOL_SCHEMAS.analyze_study,
    execute(input, ctx) {
      const result = analyzeStudy({
        datasets: ctx.datasets,
        workspace: ctx.workspace,
        sampleIds: input.sampleIds,
        templateId: input.templateId,
        minGoodFraction: input.minGoodFraction,
        applyToWorkspace: input.applyToWorkspace,
        runComparison: input.runComparison,
        channels: input.channels,
        baselineIds: input.baselineIds,
        treatmentIds: input.treatmentIds,
        baselinePattern: input.baselinePattern,
        treatmentPattern: input.treatmentPattern,
        excludeQc: input.excludeQc,
      });
      if (input.applyToWorkspace !== false) {
        recordProvenance(
          ctx,
          'analyze_study',
          `Analyzed ${result.samples.length} sample(s): ${result.gateCount} gates, QC ${result.qc?.passed ? 'PASS' : 'WARN'}`,
          {
            templateId: input.templateId,
            minGoodFraction: input.minGoodFraction,
            ...(input.baselineIds ? { baselineIds: input.baselineIds } : {}),
            ...(input.treatmentIds ? { treatmentIds: input.treatmentIds } : {}),
            ...(input.baselinePattern ? { baselinePattern: input.baselinePattern } : {}),
            ...(input.treatmentPattern ? { treatmentPattern: input.treatmentPattern } : {}),
            ...(input.excludeQc !== undefined ? { excludeQc: input.excludeQc } : {}),
          },
        );
      }
      return result;
    },
  },

  compare_samples: {
    name: 'compare_samples',
    description:
      'Compare population frequencies, log2 fold-changes, MFI ratios, and Welch t-test p-values across baseline vs treatment sample cohorts.',
    inputSchema: TOOL_SCHEMAS.compare_samples,
    execute(input, ctx) {
      const result = compareSamples({
        baseline: input.baselineIds.map((id: string) => ({ id, dataset: getDataset(ctx, id) })),
        treatment: input.treatmentIds.map((id: string) => ({ id, dataset: getDataset(ctx, id) })),
        gates: ctx.workspace.gates,
        transforms: ctx.workspace.transforms,
        channels: input.channels,
        minAbsDeltaPct: input.minAbsDeltaPct,
      });
      recordProvenance(
        ctx,
        'compare_samples',
        `Compared ${input.baselineIds.length} baseline vs ${input.treatmentIds.length} treatment sample(s) (${result.populations.length} populations)`,
        {
          baselineIds: input.baselineIds,
          treatmentIds: input.treatmentIds,
          channels: input.channels,
          minAbsDeltaPct: input.minAbsDeltaPct,
        },
      );
      return result;
    },
  },

  diagnose_panel: {
    name: 'diagnose_panel',
    description:
      'Audit fluorescence/spectral/CyTOF panel health: detector margin saturation, unapplied spillover, condition numbers, SSM hotspots, axis transforms, and missing FMO controls.',
    inputSchema: TOOL_SCHEMAS.diagnose_panel,
    execute(input, ctx) {
      const ds = getDataset(ctx, input.sampleId);
      return diagnosePanel(ds, {
        comp: ctx.workspace.compensationMatrices.at(-1),
        model: ctx.workspace.unmixingModels.at(-1),
        transforms: ctx.workspace.transforms,
        fmoChannels: input.fmoChannels,
        marginWarnFraction: input.marginWarnFraction,
        ssmWarnThreshold: input.ssmWarnThreshold,
      });
    },
  },

  notion_export: {
    name: 'notion_export',
    description:
      'Generate a structured Notion ELN report as clean Markdown and/or validated Notion API block/page payloads.',
    inputSchema: TOOL_SCHEMAS.notion_export,
    execute(input, ctx) {
      const ds = getDataset(ctx, input.sampleId);
      const qc = runTimeSeriesQc(ds);
      const gates = ctx.workspace.gates;
      const ev = evaluateGateDag(ds, gates, {
        transforms: ctx.workspace.transforms,
        rootMask: qc.mask,
      });
      const stats = computePopulationStats(ds, gates, {
        evaluation: ev,
        channels: input.channels,
        transforms: ctx.workspace.transforms,
        rootMask: qc.mask,
      });
      const comp = ctx.workspace.compensationMatrices.at(-1);
      const model = ctx.workspace.unmixingModels.at(-1);
      const diagnostics =
        input.includeDiagnostics !== false
          ? diagnosePanel(ds, { comp, model, transforms: ctx.workspace.transforms })
          : undefined;
      const allKeys = Array.from(ctx.datasets.keys());
      let comparison: NotionReportInput['comparison'];
      if (input.includeComparison !== false && allKeys.length >= 2 && gates.length > 0) {
        let baseArm: Array<{ id: string; dataset: FcsDataset }> = [];
        let treatArm: Array<{ id: string; dataset: FcsDataset }> = [];

        if (input.baselineIds?.length && input.treatmentIds?.length) {
          baseArm = (input.baselineIds as string[])
            .filter((id: string) => ctx.datasets.has(id))
            .map((id: string) => ({ id, dataset: ctx.datasets.get(id)! }));
          treatArm = (input.treatmentIds as string[])
            .filter((id: string) => ctx.datasets.has(id))
            .map((id: string) => ({ id, dataset: ctx.datasets.get(id)! }));
        } else {
          // Check explicit workspace groups (exactly 2 non-empty groups) or unambiguous semantic labels; NEVER split 50/50 (P0-FC-3)
          const bio = allKeys
            .map((id) => ({ id, dataset: ctx.datasets.get(id)! }))
            .filter((x) => !/(unstained|comp_|spectral_ref_|^fmo)/i.test(x.dataset.sampleName));

          if (ctx.workspace.groups && ctx.workspace.groups.length >= 2) {
            const sampleGroupMap = new Map(
              ctx.workspace.samples
                .filter((ws) => ws.groupId)
                .map((ws) => [ws.id, ws.groupId]),
            );
            const buckets = new Map<string, Array<{ id: string; dataset: FcsDataset }>>();
            for (const item of bio) {
              const gid = sampleGroupMap.get(item.id);
              if (gid) {
                const list = buckets.get(gid) ?? [];
                list.push(item);
                buckets.set(gid, list);
              }
            }
            const nonEmpty = [...buckets.values()].filter((g) => g.length > 0);
            if (nonEmpty.length === 2) {
              baseArm = nonEmpty[0];
              treatArm = nonEmpty[1];
            }
          }

          if (baseArm.length === 0 || treatArm.length === 0) {
            const baseRe =
              /(?:^|[^a-z])(healthy|control|ctrl|baseline|unstim|unstimulated|vehicle|dmso|wt|wildtype|mock|naive)(?:$|[^a-z])/i;
            const treatRe =
              /(?:^|[^a-z])(stim|stimulated|treated|treatment|drug|disease|patient|ko|knockout|activated|perturbed)(?:$|[^a-z])/i;
            const matchedBase = bio.filter(
              (x) =>
                (baseRe.test(x.id) || baseRe.test(x.dataset.sampleName)) &&
                !(treatRe.test(x.id) || treatRe.test(x.dataset.sampleName)),
            );
            const matchedTreat = bio.filter(
              (x) =>
                (treatRe.test(x.id) || treatRe.test(x.dataset.sampleName)) &&
                !(baseRe.test(x.id) || baseRe.test(x.dataset.sampleName)),
            );
            if (matchedBase.length > 0 && matchedTreat.length > 0) {
              baseArm = matchedBase;
              treatArm = matchedTreat;
            }
          }
        }

        if (baseArm.length > 0 && treatArm.length > 0) {
          const cmp = compareSamples({
            baseline: baseArm,
            treatment: treatArm,
            gates,
            transforms: ctx.workspace.transforms,
            channels: input.channels,
          });
          comparison = {
            baselineNames: baseArm.map((b) => b.dataset.sampleName),
            treatmentNames: treatArm.map((t) => t.dataset.sampleName),
            topShifts: cmp.topShifts.slice(0, 10),
            findings: cmp.findings,
          };
        }
      }

      const title = input.title?.trim() || `${ctx.workspace.name || ds.sampleName} · FlowCyto Report`;
      const correctionSummary = model
        ? `${model.method.toUpperCase()} spectral unmixing`
        : comp
          ? `Compensated (${comp.channels.length} channels)`
          : ds.modality === 'cytof'
            ? 'Arcsinh (cofactor 5)'
            : 'Raw events';

      const reportInput: NotionReportInput = {
        title,
        sampleName: ds.sampleName,
        modality: ds.modality,
        instrument: ds.keywords.$CYT,
        eventCount: ds.eventCount,
        correctionSummary,
        qc,
        gates,
        stats,
        diagnostics: diagnostics
          ? { status: diagnostics.status, score: diagnostics.score, issues: diagnostics.issues }
          : undefined,
        comparison,
        workspace: ctx.workspace,
        embedUrl: input.embedUrl,
        cliCommand: `flowcyto analyze "${ds.sampleName}" --workspace study.flowcyto.json --json`,
        notes: input.notes,
      };

      const fmt = input.format ?? 'both';
      const markdown = fmt !== 'notion_json' ? exportNotionMarkdown(reportInput) : undefined;
      const blocks = fmt !== 'markdown' ? buildNotionBlockTree(reportInput) : undefined;
      const page =
        fmt !== 'markdown' && (input.parentPageId || input.databaseId)
          ? buildNotionPagePayload(reportInput, {
              parentPageId: input.parentPageId,
              databaseId: input.databaseId,
            })
          : undefined;

      return {
        format: fmt,
        title,
        markdown,
        blocks,
        pagePayload: page?.payload,
        remainingChunks: page?.remainingChunks,
        diagnostics,
      };
    },
  },

  verify_reproducibility: {
    name: 'verify_reproducibility',
    description:
      'Audit deterministic gating reproducibility: computes SHA-256 dataset and canonical gate-recipe fingerprints and verifies 0-event drift across repeated runs, .flowcyto.json roundtrip, and Gating-ML 2.0 XML roundtrip.',
    inputSchema: TOOL_SCHEMAS.verify_reproducibility,
    execute(input, ctx) {
      const ds = getDataset(ctx, input.sampleId);
      const resolvedSample = resolveWorkspaceSampleGates(
        ctx.workspace,
        ds,
        input.sampleId ?? ctx.activeSampleId,
      );
      const canMatchComp = (m: CompensationMatrix): boolean =>
        m.channels.length > 0 && m.channels.every((ch) => resolveChannelIndex(ds, ch) >= 0);
      const boundComp = resolvedSample.sampleRef?.compensationId
        ? ctx.workspace.compensationMatrices.find(
            (m) => m.id === resolvedSample.sampleRef!.compensationId && canMatchComp(m),
          )
        : undefined;
      const fallbackComp = [...ctx.workspace.compensationMatrices].reverse().find(canMatchComp);
      const selectedComp = boundComp ?? fallbackComp;

      const canMatchUnmix = (m: SpectralUnmixingModel): boolean =>
        m.detectors.length > 0 && m.detectors.every((d) => resolveChannelIndex(ds, d) >= 0);
      const boundUnmix = resolvedSample.sampleRef?.unmixingId
        ? ctx.workspace.unmixingModels.find(
            (m) => m.id === resolvedSample.sampleRef!.unmixingId,
          )
        : undefined;
      const selectedUnmix =
        boundUnmix ?? [...ctx.workspace.unmixingModels].reverse().find(canMatchUnmix);

      const rootMask = input.excludeQc ? runTimeSeriesQc(ds).mask : undefined;
      return verifyGatingReproducibility({
        dataset: ds,
        gates: resolvedSample.gates,
        transforms: resolvedSample.transforms,
        compensation: selectedComp,
        unmixing: selectedUnmix,
        compensationMatrices: ctx.workspace.compensationMatrices,
        unmixingModels: ctx.workspace.unmixingModels,
        workspace: ctx.workspace,
        repeats: input.repeats,
        excludeQc: Boolean(input.excludeQc),
        rootMask,
      });
    },
  },

  cohort_highdim: {
    name: 'cohort_highdim',
    description:
      'Joint multi-sample embedding (UMAP/PCA) and clustering (FlowSOM/Leiden) on concatenated samples, with an optional reusable FlowSOM codebook and donor-level differential abundance/state between two conditions.',
    inputSchema: TOOL_SCHEMAS.cohort_highdim,
    execute(input: z.infer<typeof TOOL_SCHEMAS.cohort_highdim>, ctx) {
      const { baselineCondition, treatmentCondition, gateId } = input;
      if ((baselineCondition === undefined) !== (treatmentCondition === undefined)) {
        throw new Error('Differential analysis needs both baselineCondition and treatmentCondition');
      }
      if (input.paired && baselineCondition === undefined) {
        throw new Error('paired applies only with baselineCondition and treatmentCondition');
      }
      if (input.saveCodebook && input.clusterMethod === 'leiden') {
        throw new Error('saveCodebook requires clusterMethod "flowsom"; Leiden has no reusable codebook');
      }
      if (gateId && !ctx.workspace.gates.some((g) => g.id === gateId)) {
        throw new Error(`Gate "${gateId}" not found in workspace`);
      }

      const warnings: string[] = [];
      const entries = selectCohortEntries(ctx, input.sampleIds, warnings);
      const rows = matchCohortMetadata(entries, cohortMetadata(ctx, input.metadata));
      if (baselineCondition !== undefined) assertIndependentSamples(entries, rows);

      const { transforms } = ctx.workspace;
      const result = runCohortHighDim(
        entries.map(({ id, dataset }, i) => ({
          sampleId: id,
          sampleName: dataset.sampleName,
          dataset,
          mask: gateId
            ? evaluateGateDag(dataset, ctx.workspace.gates, { transforms }).masks.get(gateId)
            : null,
          condition: rows[i]?.condition || undefined,
          donor: rows[i]?.donor || undefined,
          batch: rows[i]?.batch || undefined,
        })),
        {
          channels: input.channels,
          eventsPerSample: input.eventsPerSample,
          maxTotalEvents: input.maxTotalEvents,
          mode: input.samplingMode,
          embeddingMethod: input.embeddingMethod,
          clusterMethod: input.clusterMethod,
          metaClusters: input.metaClusters,
          gridSize: input.gridSize,
          nNeighbors: input.nNeighbors,
          nEpochs: input.nEpochs,
          minDist: input.minDist,
          resolution: input.resolution,
          seed: input.seed,
          transforms,
        },
      );
      warnings.push(...result.concat.warnings);
      const differential =
        baselineCondition !== undefined && treatmentCondition !== undefined
          ? computeClusterDifferentialStats(result, {
              baselineCondition,
              treatmentCondition,
              paired: input.paired,
              minCellsPerSample: input.minCellsPerSample,
            })
          : undefined;
      if (differential) warnings.push(...differential.warnings);

      const { concat, codebook } = result;
      let codebookId: string | undefined;
      if (input.saveCodebook && codebook) {
        codebookId = input.codebookId ?? contentId('flowsom', codebook);
        const id = codebookId;
        const name =
          input.codebookName ?? `FlowSOM ${codebook.metaClusterCount} clusters, ${entries.length} samples`;
        ctx.workspace.flowSomCodebooks = [
          ...(ctx.workspace.flowSomCodebooks ?? []).filter((c) => c.id !== id),
          { id, name, codebook },
        ];
        recordProvenance(ctx, 'cohort_highdim', `Saved FlowSOM codebook "${name}" (${id})`, {
          codebookId: id,
          sampleIds: entries.map((e) => e.id),
          channels: concat.channels,
          totalEvents: concat.totalEvents,
          seed: result.seed,
          ...(gateId ? { gateId } : {}),
        });
      }

      return {
        totalEvents: concat.totalEvents,
        channels: concat.channels,
        embeddingMethod: result.embeddingMethod,
        explainedVarianceRatio: result.explainedVarianceRatio,
        clusterMethod: result.clusterMethod,
        clusterCount: result.clusterCount,
        clusterLabels: result.clusterLabels,
        clusterSizes: result.clusterSizes,
        heatmapMedians: result.heatmapMedians,
        heatmapZScores: result.heatmapZScores,
        sampleSummaries: concat.sampleSummaries.map((s, i) => ({
          ...s,
          clusterCounts: result.sampleClusterCounts[i],
          clusterPct: result.sampleClusterPct[i],
        })),
        conditionSummary: result.conditionSummary,
        codebookSaved: codebookId !== undefined,
        codebookId,
        differentialTest: differential?.test,
        differentialAbundance: differential?.differentialAbundance ?? [],
        differentialState: differential?.differentialState ?? [],
        seed: result.seed,
        warnings,
        ...(input.includeEventData
          ? {
              eventData: {
                sampleIds: entries.map((e) => e.id),
                sampleIndices: Array.from(concat.sampleIndices),
                eventIndices: Array.from(concat.eventIndices),
                embedding: result.embedding.map((dim) => Array.from(dim)),
                clusterIds: Array.from(result.clusterIds),
              },
            }
          : {}),
      };
    },
  },

  batch_normalize: {
    name: 'batch_normalize',
    description:
      'Fit a CytoNorm batch-correction model from one anchor (bridge) control per batch, save it to the workspace, and optionally normalize samples into "<sampleId>_norm" copies or in place. Reports anchor Wasserstein (EMD) distance before and after.',
    inputSchema: TOOL_SCHEMAS.batch_normalize,
    execute(input: z.infer<typeof TOOL_SCHEMAS.batch_normalize>, ctx) {
      const warnings: string[] = [];
      const anchors = Object.entries(input.anchorBatchMap).map(([batchId, ref]) => ({
        batchId,
        ...resolveCohortEntry(ctx, ref),
      }));
      const batchOfAnchor = new Map(anchors.map((a) => [a.id, a.batchId]));
      if (batchOfAnchor.size < anchors.length) {
        throw new Error('Each batch needs its own anchor sample; the same dataset is mapped to several batches');
      }
      if (anchors.length < 2) throw new Error('Batch normalization needs anchors from at least 2 batches');

      const explicitBatch = new Map(
        Object.entries(input.sampleBatchMap ?? {}).map(([ref, batchId]) => [
          resolveCohortEntry(ctx, ref).id,
          batchId,
        ]),
      );
      const targetIds =
        input.sampleIds?.map((ref) => resolveCohortEntry(ctx, ref).id) ?? [...explicitBatch.keys()];
      const metadata = ctx.workspace.sampleMetadata ?? [];
      const targets = [...new Set(targetIds)].map((id) => {
        const dataset = ctx.datasets.get(id)!;
        const anchorBatch = batchOfAnchor.get(id);
        const batchId =
          explicitBatch.get(id) ?? anchorBatch ?? findSampleMetadata(metadata, id, dataset)?.batch;
        if (!batchId) {
          throw new Error(`No batch known for sample "${id}"; set sampleBatchMap or its metadata batch`);
        }
        if (anchorBatch !== undefined && anchorBatch !== batchId) {
          throw new Error(`"${id}" is the anchor of batch "${anchorBatch}" but is assigned to "${batchId}"`);
        }
        return { id, dataset, batchId };
      });
      const involved = new Map([...anchors, ...targets].map((e) => [e.id, e]));
      const done = [...involved.values()].filter((e) => e.dataset.keywords[NORMALIZED_KEYWORD]);
      if (done.length > 0) {
        throw new Error(`Already batch-normalized: ${done.map((e) => e.id).join(', ')}; use the original samples`);
      }
      warnUncompensated([...involved.values()], warnings);

      const channels =
        input.channels ??
        defaultFeatureChannelIndices(anchors[0].dataset).map((i) => anchors[0].dataset.channels[i].name);
      const model = fitCytoNormModel({
        anchorControlsByBatch: Object.fromEntries(anchors.map((a) => [a.batchId, a.dataset])),
        channels,
        clusterChannels: input.clusterChannels,
        transforms: ctx.workspace.transforms,
        numClusters: input.numClusters ?? DEFAULT_BATCH_NORM_CLUSTERS,
        quantiles: input.quantiles,
        limit: input.limit,
        preAlign: input.preAlign,
        maxAnchorEventsPerBatch: input.maxAnchorEventsPerBatch,
        seed: input.seed,
      });
      const modelId = input.modelId ?? contentId('cytonorm', model);
      const modelName =
        input.modelName ?? `CytoNorm ${model.batches.length} batches, ${model.channels.length} channels`;

      // Normalize everything before touching the context, so a failure leaves the session unchanged
      const outputs = targets.map(({ id, dataset, batchId }) => {
        const applied = applyCytoNorm(dataset, batchId, model);
        applied.dataset.keywords[NORMALIZED_KEYWORD] = modelId;
        applied.dataset.keywords[NORMALIZED_FROM_KEYWORD] = id;
        return {
          outputSampleId: input.inPlace ? id : `${id}_norm`,
          sampleId: id,
          batchId,
          ...applied,
        };
      });
      const clash = outputs.find((o) => {
        const existing = o.outputSampleId === o.sampleId ? undefined : ctx.datasets.get(o.outputSampleId);
        return existing && existing.keywords[NORMALIZED_FROM_KEYWORD] !== o.sampleId;
      });
      if (clash) {
        throw new Error(`Output ID "${clash.outputSampleId}" is already used by another dataset`);
      }

      const maxCv = Math.max(...model.clusterAbundanceCv);
      const maxRatio = (model.clusterMaxBatchRatio ?? []).reduce<number>(
        (acc, r) => (r !== null && r > acc ? r : acc),
        1,
      );
      const high = maxCv > CLUSTER_ABUNDANCE_CV_WARN || maxRatio > CYTONORM_MAX_BATCH_RATIO_WARN;
      const clusterAbundanceWarning = high
        ? `Anchor cluster shares differ between batches (max CV ${maxCv.toFixed(2)} > ${CLUSTER_ABUNDANCE_CV_WARN} or max batch ratio ${maxRatio >= 1e9 ? 'dropout' : `${maxRatio.toFixed(2)}x`} > ${CYTONORM_MAX_BATCH_RATIO_WARN}x, a heuristic limit); clusters may be capturing batch effect or anchor dropout. Try fewer than ${model.numClusters} clusters or specify clusterChannels.`
        : null;
      if (clusterAbundanceWarning) warnings.push(clusterAbundanceWarning);
      for (const mw of model.warnings ?? []) {
        if (!warnings.includes(mw) && !(clusterAbundanceWarning && mw.startsWith('Anchor cluster shares differ'))) {
          warnings.push(mw);
        }
      }
      const worse = model.channels.filter((ch) => (model.alignment[ch].emdReduction ?? 0) < 0);
      if (worse.length > 0) warnings.push(`Anchor EMD increased for: ${worse.join(', ')}.`);

      ctx.workspace.batchNormModels = [
        ...(ctx.workspace.batchNormModels ?? []).filter((m) => m.id !== modelId),
        { id: modelId, name: modelName, model },
      ];
      for (const o of outputs) ctx.datasets.set(o.outputSampleId, o.dataset);
      recordProvenance(
        ctx,
        'batch_normalize',
        `Fitted "${modelName}" (${modelId})${outputs.length > 0 ? ` and normalized ${outputs.length} sample(s)` : ''}`,
        {
          modelId,
          anchorBatchMap: Object.fromEntries(anchors.map((a) => [a.batchId, a.id])),
          channels: model.channels,
          numClusters: model.numClusters,
          seed: model.seed,
          normalized: outputs.map(({ sampleId, outputSampleId, batchId }) => ({
            sampleId,
            outputSampleId,
            batchId,
          })),
        },
      );

      const perChannel = model.channels.map((channel) => ({ channel, ...model.alignment[channel] }));
      const mean = (values: number[]): number => values.reduce((a, b) => a + b, 0) / values.length;
      const meanEmdBefore = mean(perChannel.map((c) => c.emdBefore));
      const meanEmdAfter = mean(perChannel.map((c) => c.emdAfter));
      return {
        modelId,
        modelName,
        batches: model.batches.map((b) => ({ batchId: b.batchId, anchorEvents: b.anchorEvents })),
        channels: model.channels,
        ...(model.clusterChannels ? { clusterChannels: model.clusterChannels } : {}),
        numClusters: model.numClusters,
        /** In-sample: measured on the anchors the model was fitted to, in transformed units */
        anchorEmd: {
          meanBefore: meanEmdBefore,
          meanAfter: meanEmdAfter,
          meanReduction: meanEmdBefore > 1e-12 ? 1 - meanEmdAfter / meanEmdBefore : null,
          channels: perChannel,
        },
        clusterAbundanceCv: model.clusterAbundanceCv,
        maxClusterAbundanceCv: maxCv,
        clusterAbundanceWarning,
        inPlace: Boolean(input.inPlace),
        normalizedSamples: outputs.map(({ sampleId, outputSampleId, batchId, channelShifts }) => ({
          sampleId,
          outputSampleId,
          batchId,
          channelShifts,
        })),
        warnings,
      };
    },
  },

  cohort_stats: {
    name: 'cohort_stats',
    description:
      'Test gated population frequencies (% parent or % total) or MFIs across conditions using sample metadata: Welch/paired t, Mann-Whitney/Wilcoxon, one-way ANOVA with Tukey or Dunnett, or Kruskal-Wallis with Dunn, with Benjamini-Hochberg q-values across features.',
    inputSchema: TOOL_SCHEMAS.cohort_stats,
    execute(input: z.infer<typeof TOOL_SCHEMAS.cohort_stats>, ctx) {
      if (input.designSource === 'inferred_from_filename') {
        return {
          status: 'refused' as const,
          code: 'DESIGN_UNCONFIRMED' as const,
          executed: false,
          design: input.design,
          designSource: input.designSource,
          message:
            'Refused inferential p-value computation: experimental design metadata was inferred from filenames and has not been confirmed by the user (designSource="inferred_from_filename"). Confirm sample conditions/donors in the UI or pass designSource="user_confirmed".',
          rows: [],
          warnings: ['Inferential statistics refused until design metadata is user_confirmed.'],
        };
      }
      const metric = input.metric ?? 'pctParent';
      if (metric !== 'mfi' && (input.channels || input.mfiStatistic)) {
        throw new Error('channels and mfiStatistic apply only to metric "mfi"');
      }
      const rows = cohortMetadata(ctx, input.metadata);
      if (rows.length === 0) {
        throw new Error('cohort_stats needs sample metadata: pass metadata or set workspace.sampleMetadata');
      }
      const warnings: string[] = [];
      if (input.postHoc && (input.design !== 'multi-group-anova' || input.nonParametric)) {
        warnings.push('postHoc was ignored: it applies only to parametric multi-group-anova.');
      }
      const selected = selectCohortEntries(ctx, input.sampleIds, warnings);
      const matched = matchCohortMetadata(selected, rows);
      const hasCondition = (_: unknown, i: number): boolean => Boolean(matched[i]?.condition.trim());
      const unlabeled = selected.filter((e, i) => !hasCondition(e, i)).map((e) => e.id);
      if (unlabeled.length > 0 && input.sampleIds) {
        throw new Error(`No condition in the metadata for sample(s): ${unlabeled.join(', ')}`);
      }
      if (unlabeled.length > 0) {
        warnings.push(`Excluded loaded sample(s) without a condition: ${unlabeled.join(', ')}.`);
      }
      const entries = selected.filter(hasCondition);
      const used = matched.filter(hasCondition) as SampleMetadataRow[];
      if (entries.length === 0) throw new Error('No loaded sample matches the metadata');
      assertIndependentSamples(entries, used);
      const absent = rows.filter((r) => !used.includes(r));
      if (absent.length > 0 && !input.sampleIds) {
        warnings.push(`Metadata row(s) not tested: ${absent.map((r) => r.sampleId).join(', ')}.`);
      }

      const { features, warnings: featureWarnings } = buildCohortFeatureMatrix(entries, ctx.workspace.gates, {
        metric,
        mfiStatistic: input.mfiStatistic,
        channels: input.channels,
        gateIds: input.gateIds,
        transforms: ctx.workspace.transforms,
      });
      const metadata = used.map((r, i) => ({ ...r, sampleId: entries[i].id }));
      let featureParentIds: Record<string, string | null> | undefined;
      if (metric === 'pctParent' || metric === 'pctTotal') {
        const gateParentById = new Map(ctx.workspace.gates.map((g) => [g.id, g.parentId ?? null]));
        featureParentIds = {};
        for (const f of features) {
          featureParentIds[f.feature] =
            metric === 'pctTotal' ? '__total__' : (gateParentById.get(f.gateId) ?? null);
        }
      }
      const suite = runCohortStatisticalSuite(features, metadata, {
        design: input.design,
        baselineCondition: input.baselineCondition,
        treatmentCondition: input.treatmentCondition,
        nonParametric: input.nonParametric,
        postHoc: input.postHoc,
        alpha: input.alpha,
        aggregateByDonor: input.aggregateByDonor,
        compositionalTransform: input.compositionalTransform,
        featureParentIds,
      });
      recordProvenance(
        ctx,
        'cohort_stats',
        `Ran ${input.design} (${metric}) across ${metadata.length} sample(s) and ${features.length} feature(s)`,
        {
          design: input.design,
          metric,
          sampleIds: metadata.map((m) => m.sampleId),
          baselineCondition: input.baselineCondition,
          treatmentCondition: input.treatmentCondition,
          nonParametric: input.nonParametric,
          postHoc: input.postHoc,
          alpha: input.alpha,
          aggregateByDonor: input.aggregateByDonor ?? true,
          ...(input.compositionalTransform ? { compositionalTransform: input.compositionalTransform } : {}),
          designSource: input.designSource ?? 'user_confirmed',
        },
      );
      return {
        metric,
        ...(metric === 'mfi' ? { mfiStatistic: input.mfiStatistic ?? 'median' } : {}),
        ...suite,
        samples: metadata.map(({ sampleId, condition, donor }) => ({ sampleId, condition, donor })),
        rows: suite.rows.map((row, i) => ({ ...features[i], ...row })),
        warnings: [...warnings, ...featureWarnings, ...suite.warnings],
      };
    },
  },
};

export const CYTO_TOOL_NAMES = Object.keys(CYTO_TOOLS) as CytoToolName[];

/** Execute any registered FlowCyto tool with strict Zod input validation. */
export function executeCytoTool<K extends CytoToolName>(
  name: K,
  rawInput: unknown,
  ctx: CytoToolContext,
): unknown {
  const tool = CYTO_TOOLS[name];
  if (!tool) {
    throw new Error(`Unknown FlowCyto tool: "${String(name)}"`);
  }
  const parsed = tool.inputSchema.parse(rawInput ?? {});
  return tool.execute(parsed, ctx);
}
