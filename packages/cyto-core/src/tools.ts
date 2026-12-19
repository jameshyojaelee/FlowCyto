import { BUILTIN_GATING_TEMPLATES } from '@flowcyto/cyto-data';
import { z } from 'zod';
import { analyzeStudy, compareSamples, diagnosePanel } from './agentic.js';
import {
  analyzeCellCycle,
  analyzeMultiplexBeads,
  analyzeProliferation,
} from './assays.js';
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
import { writeFcs } from './codecs/fcs.js';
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
  unmixSpectral,
} from './compensation.js';
import {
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
} from './gating.js';
import { runTimeSeriesQc } from './qc.js';
import { computePopulationStats } from './stats.js';
import { verifyGatingReproducibility } from './verify.js';
import type {
  CompensationMatrix,
  FcsDataset,
  FlowCytoWorkspace,
  GateNode,
  SpectralUnmixingModel,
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
  | 'verify_reproducibility';

export interface CytoToolContext {
  /** Active datasets keyed by sample name or sample id */
  datasets: Map<string, FcsDataset>;
  /** Currently selected primary dataset key */
  activeSampleId?: string;
  /** Mutable workspace state */
  workspace: FlowCytoWorkspace;
  /** Optional raw file contents for migrate/diff operations */
  textFiles?: Map<string, string>;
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
    actor: 'ai',
    summary,
    params,
  });
}

export const TOOL_SCHEMAS = {
  inspect: z.object({
    sampleId: z.string().optional(),
    includeKeywords: z.boolean().optional(),
    asciiPlot: z
      .object({ xChannel: z.string(), yChannel: z.string().optional() })
      .optional(),
  }),
  qc: z.object({
    sampleId: z.string().optional(),
    minGoodFraction: z.number().min(0).max(1).optional(),
    flowRateZThreshold: z.number().positive().optional(),
    signalDriftZThreshold: z.number().positive().optional(),
    numBins: z.number().int().min(5).max(200).optional(),
    checkMargins: z.boolean().optional(),
  }),
  compensate: z.object({
    sampleId: z.string().optional(),
    unstainedId: z.string().optional(),
    singleStainMap: z.record(z.string(), z.string()).optional(),
    useEmbeddedSpillover: z.boolean().optional(),
    outputSampleId: z.string().optional(),
  }),
  unmix: z.object({
    sampleId: z.string().optional(),
    unstainedId: z.string().optional(),
    singleStainMap: z.record(z.string(), z.string()),
    detectors: z.array(z.string()).optional(),
    method: z.enum(['ols', 'wls', 'nnls']).optional(),
    includeAutofluorescence: z.boolean().optional(),
    outputSampleId: z.string().optional(),
  }),
  gate: z.object({
    sampleId: z.string().optional(),
    action: z.enum(['add', 'update', 'remove', 'evaluate', 'check_fmo']),
    gate: GateNodeSchema.optional(),
    gateId: z.string().optional(),
    fmoSampleId: z.string().optional(),
    maxFmoLeakagePct: z.number().positive().optional(),
  }),
  propose_gates: z.object({
    sampleId: z.string().optional(),
    applyToWorkspace: z.boolean().optional(),
  }),
  apply_template: z.object({
    sampleId: z.string().optional(),
    templateId: z.string().min(1),
    applyToWorkspace: z.boolean().optional(),
  }),
  stats: z.object({
    sampleId: z.string().optional(),
    channels: z.array(z.string()).optional(),
    format: z.enum(['json', 'csv', 'tsv', 'prism']).optional(),
  }),
  dimred: z.object({
    sampleId: z.string().optional(),
    method: z.enum(['pca', 'umap', 'flowsom', 'leiden']),
    channels: z.array(z.string()).optional(),
    maxEvents: z.number().int().min(20).max(20000).optional(),
    gateId: z.string().optional(),
    seed: z.number().int().optional(),
    metaClusters: z.number().int().min(2).max(50).optional(),
  }),
  cell_cycle: z.object({
    sampleId: z.string().optional(),
    dnaChannel: z.string().optional(),
    gateId: z.string().optional(),
  }),
  proliferation: z.object({
    sampleId: z.string().optional(),
    dyeChannel: z.string().optional(),
    maxGenerations: z.number().int().min(2).max(12).optional(),
    undividedPeak: z.number().positive().optional(),
    gateId: z.string().optional(),
  }),
  bead_assay: z.object({
    sampleId: z.string().optional(),
    apcChannel: z.string().optional(),
    peChannel: z.string().optional(),
    analyteCount: z.number().int().min(2).max(30).optional(),
    analyteNames: z.array(z.string()).optional(),
  }),
  plot: z.object({
    sampleId: z.string().optional(),
    xChannel: z.string().min(1),
    yChannel: z.string().optional(),
    format: z.enum(['svg', 'pdf', 'ascii']).optional(),
    plotType: z.enum(['density', 'contour', 'histogram']).optional(),
    theme: z.enum(['light', 'dark']).optional(),
    colormap: z.enum(['viridis', 'turbo', 'plasma', 'magma', 'jet']).optional(),
    xTransform: TransformSpecSchema.optional(),
    yTransform: TransformSpecSchema.optional(),
    gateId: z.string().optional(),
  }),
  convert: z.object({
    sampleId: z.string().optional(),
    to: z.enum(['fcs31', 'csv', 'anndata', 'r-script', 'wsp', 'gatingml', 'acs']),
    maxEvents: z.number().int().positive().optional(),
  }),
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
    .refine(
      (v) =>
        Boolean(
          (typeof v.content === 'string' && v.content.length > 0) ||
            (v.contentBytes && v.contentBytes.length > 0) ||
            (typeof v.contentBase64 === 'string' && v.contentBase64.length > 0),
        ),
      { message: 'migrate requires content, contentBytes, or contentBase64' },
    ),
  diff: z.object({
    kind: z.enum(['fcs', 'workspace']),
    leftId: z.string().min(1),
    rightId: z.string().min(1),
    leftWorkspace: z.unknown().optional(),
    rightWorkspace: z.unknown().optional(),
  }),
  analyze_study: z.object({
    sampleIds: z.array(z.string()).optional(),
    templateId: z.string().optional(),
    minGoodFraction: z.number().min(0).max(1).optional(),
    applyToWorkspace: z.boolean().optional(),
    runComparison: z.boolean().optional(),
    channels: z.array(z.string()).optional(),
  }),
  compare_samples: z.object({
    baselineIds: z.array(z.string()).min(1),
    treatmentIds: z.array(z.string()).min(1),
    channels: z.array(z.string()).optional(),
    minAbsDeltaPct: z.number().min(0).optional(),
  }),
  diagnose_panel: z.object({
    sampleId: z.string().optional(),
    fmoChannels: z.array(z.string()).optional(),
    marginWarnFraction: z.number().min(0).max(1).optional(),
    ssmWarnThreshold: z.number().positive().optional(),
  }),
  notion_export: z.object({
    sampleId: z.string().optional(),
    title: z.string().optional(),
    format: z.enum(['markdown', 'notion_json', 'both']).optional(),
    parentPageId: z.string().optional(),
    databaseId: z.string().optional(),
    embedUrl: z.string().optional(),
    includeDiagnostics: z.boolean().optional(),
    includeComparison: z.boolean().optional(),
    channels: z.array(z.string()).optional(),
    notes: z.string().optional(),
  }),
  verify_reproducibility: z.object({
    sampleId: z.string().optional(),
    repeats: z.number().int().min(2).max(10).optional(),
    excludeQc: z.boolean().optional(),
  }),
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
      'Run PeacoQC/FlowAI-style time-series quality control (flow-rate stability, per-channel signal drift, and margin event detection).',
    inputSchema: TOOL_SCHEMAS.qc,
    execute(input, ctx) {
      const ds = getDataset(ctx, input.sampleId);
      const result = runTimeSeriesQc(ds, {
        minGoodFraction: input.minGoodFraction,
        flowRateZThreshold: input.flowRateZThreshold,
        signalDriftZThreshold: input.signalDriftZThreshold,
        numBins: input.numBins,
        checkMargins: input.checkMargins,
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
      recordProvenance(ctx, 'compensate', `Compensated ${ds.sampleName} -> ${outId} (${comp.channels.length} channels)`);
      return {
        outputSampleId: outId,
        channels: comp.channels,
        conditionNumber: Number(comp.conditionNumber.toFixed(3)),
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
        meanRmsResidual: Number(res.meanRmsResidual.toFixed(3)),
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
        recordProvenance(ctx, 'gate', provenanceSummary);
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
      'Compute live population statistics (count, %parent, %total, MFI, gMFI, median, rSD, CV, rCV) across all gates.',
    inputSchema: TOOL_SCHEMAS.stats,
    execute(input, ctx) {
      const ds = getDataset(ctx, input.sampleId);
      const stats = computePopulationStats(ds, ctx.workspace.gates, {
        channels: input.channels,
        transforms: ctx.workspace.transforms,
      });
      const fmt = input.format ?? 'json';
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
      'Fit Watson/Dean-Jett-Fox DNA cell cycle model (%G0/G1, %S, %G2/M, G2/G1 ratio, CV_G1).',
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
      'Fit CFSE/CTV halving generations (G0..Gn) and compute Division Index, Proliferation Index, and % Divided.',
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
      'Identify multiplex cytokine bead clusters (LEGENDplex/CBA) and compute PE reporter MFI/gMFI/rCV.',
    inputSchema: TOOL_SCHEMAS.bead_assay,
    execute(input, ctx) {
      const ds = getDataset(ctx, input.sampleId);
      return analyzeMultiplexBeads(ds, {
        apcChannel: input.apcChannel,
        peChannel: input.peChannel,
        analyteCount: input.analyteCount,
        analyteNames: input.analyteNames,
      });
    },
  },

  plot: {
    name: 'plot',
    description:
      'Render a cytometry plot as publication vector SVG, valid PDF 1.4, or terminal ASCII density plot.',
    inputSchema: TOOL_SCHEMAS.plot,
    execute(input, ctx) {
      const ds = getDataset(ctx, input.sampleId);
      let mask: Uint8Array | null = null;
      if (input.gateId) {
        const ev = evaluateGateDag(ds, ctx.workspace.gates, {
          transforms: ctx.workspace.transforms,
        });
        mask = ev.masks.get(input.gateId) ?? null;
      }
      const format = input.format ?? 'svg';
      if (format === 'ascii') {
        return {
          format: 'ascii',
          content: renderAsciiPlot(ds, {
            xChannel: input.xChannel,
            yChannel: input.yChannel,
            xTransform: input.xTransform,
            yTransform: input.yTransform,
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
          xTransform: input.xTransform,
          yTransform: input.yTransform,
          gates: ctx.workspace.gates,
          mask,
        });
        return { format: 'pdf', byteLength: bytes.length, bytes };
      }
      const svg = exportPlotSvg(ds, {
        xChannel: input.xChannel,
        yChannel: input.yChannel,
        plotType: input.plotType,
        theme: input.theme,
        colormap: input.colormap,
        xTransform: input.xTransform,
        yTransform: input.yTransform,
        gates: ctx.workspace.gates,
        mask,
      });
      return { format: 'svg', content: svg };
    },
  },

  convert: {
    name: 'convert',
    description:
      'Export dataset/workspace to FCS 3.1, CSV, Python AnnData/FlowKit bundle, R flowCore script, FlowJo .wsp, Gating-ML 2.0, or ISAC .acs archive.',
    inputSchema: TOOL_SCHEMAS.convert,
    execute(input, ctx) {
      const ds = getDataset(ctx, input.sampleId);
      switch (input.to) {
        case 'fcs31': {
          const bytes = writeFcs(ds, { version: 'FCS3.1' });
          return { format: 'fcs31', byteLength: bytes.length, bytes };
        }
        case 'csv':
          return { format: 'csv', content: exportEventsCsv(ds, null, input.maxEvents) };
        case 'anndata':
          return {
            format: 'anndata',
            bundle: exportPythonHandoff(ds, { maxEvents: input.maxEvents }),
          };
        case 'r-script':
          return { format: 'r-script', content: exportRFlowCoreScript(ds) };
        case 'wsp':
          return {
            format: 'wsp',
            content: writeWsp({
              samples: [
                {
                  name: ds.sampleName,
                  gates: ctx.workspace.gates,
                  spillover: ds.spillover,
                  transforms: ctx.workspace.transforms,
                },
              ],
            }),
          };
        case 'gatingml':
          return {
            format: 'gatingml',
            content: writeGatingMl(ctx.workspace.gates, ctx.workspace.transforms),
          };
        case 'acs': {
          const fcsBytes = writeFcs(ds, { version: 'FCS3.1' });
          const gmlBytes = new TextEncoder().encode(
            writeGatingMl(ctx.workspace.gates, ctx.workspace.transforms),
          );
          const fcsEntryName = sanitizeAcsFcsName(ds.sampleName);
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
          return { format: 'acs', byteLength: bytes.length, bytes };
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
          } catch (err) {
            warnings.push(`Could not parse WSP "${wspEntry[0]}": ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        for (const [k, data] of gmlEntries) {
          if (workspace.gates.length > 0) break;
          const xmlText = decoder.decode(data);
          if (!xmlText.includes('Gating-ML') && !xmlText.includes('Gate')) continue;
          try {
            const gml = parseGatingMl(xmlText);
            workspace.gates = gml.gates;
            workspace.transforms = { ...workspace.transforms, ...gml.transforms };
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
      });
      if (input.applyToWorkspace !== false) {
        recordProvenance(
          ctx,
          'analyze_study',
          `Analyzed ${result.samples.length} sample(s): ${result.gateCount} gates, QC ${result.qc?.passed ? 'PASS' : 'WARN'}`,
          { templateId: input.templateId, minGoodFraction: input.minGoodFraction },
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
      return compareSamples({
        baseline: input.baselineIds.map((id: string) => ({ id, dataset: getDataset(ctx, id) })),
        treatment: input.treatmentIds.map((id: string) => ({ id, dataset: getDataset(ctx, id) })),
        gates: ctx.workspace.gates,
        transforms: ctx.workspace.transforms,
        channels: input.channels,
        minAbsDeltaPct: input.minAbsDeltaPct,
      });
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
        const bio = allKeys
          .map((id) => ({ id, dataset: ctx.datasets.get(id)! }))
          .filter((x) => !/(unstained|comp_|spectral_ref_|^fmo)/i.test(x.dataset.sampleName));
        if (bio.length >= 2) {
          const mid = Math.ceil(bio.length / 2);
          const cmp = compareSamples({
            baseline: bio.slice(0, mid),
            treatment: bio.slice(mid),
            gates,
            transforms: ctx.workspace.transforms,
            channels: input.channels,
          });
          comparison = {
            baselineNames: bio.slice(0, mid).map((b) => b.dataset.sampleName),
            treatmentNames: bio.slice(mid).map((t) => t.dataset.sampleName),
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
      const rootMask = input.excludeQc ? runTimeSeriesQc(ds).mask : undefined;
      return verifyGatingReproducibility({
        dataset: ds,
        gates: ctx.workspace.gates,
        transforms: ctx.workspace.transforms,
        compensation: ctx.workspace.compensationMatrices.at(-1),
        unmixing: ctx.workspace.unmixingModels.at(-1),
        workspace: ctx.workspace,
        repeats: input.repeats,
        rootMask,
      });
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
