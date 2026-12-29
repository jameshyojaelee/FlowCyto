import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  analyzeStudy,
  applyCompensation,
  buildCompensationMatrix,
  canonicalJsonStringify,
  checkFmoBoundary,
  classifySampleRole,
  compareSamples,
  computeMaskDigest,
  computePopulationStats,
  createEmptyWorkspace,
  CYTO_TOOL_NAMES,
  CYTO_TOOLS,
  diagnosePanel,
  evaluateGateDag,
  executeCytoTool,
  exportOsiPopulationHandoffV2,
  exportOsiSvgPanelHandoffV2,
  exportPrismPzfx,
  exportStatsTable,
  OsiHandoffError,
  parseFcs,
  parseLmd,
  parseWorkspaceJson,
  publishReportToNotion,
  resolveChannelIndex,
  resolveWorkspaceSampleGates,
  runTimeSeriesQc,
  serializeWorkspaceJson,
  sha256Hex,
  SpilloverMatrixError,
  subsetDataset,
  TOOL_SCHEMAS,
  unmixSpectral,
  validateNotionId,
  verifyGatingReproducibility,
  type ColormapName,
  type CompensationMatrix,
  type CytoToolContext,
  type CytoToolName,
  type FcsDataset,
  type FlowCytoWorkspace,
  type FmoValidationResult,
  type GateNode,
  type NotionPlotAttachment,
  type NotionPublishOptions,
  type NotionPublishResult,
  type NotionReportInput,
  type OsiPopulationSampleInput,
  type PanelDiagnosticsResult,
  type PopulationStats,
  type SampleMetadataRow,
  type SpectralUnmixingModel,
} from '@flowcyto/cyto-core';
import {
  BUILTIN_FLUOROPHORES,
  BUILTIN_GATING_TEMPLATES,
  generateCellCycleAndProliferationFixture,
  generateCytofFixture,
  generateMultiplexBeadFixture,
  generatePbmcStarterBundle,
  generateSpectralAuroraBundle,
} from '@flowcyto/cyto-data';
import { exportPlotPng } from './png.js';
import {
  generateLaunchToken,
  hasDuplicateOriginHeader,
  isAllowedHost,
  isAllowedOrigin,
  resolveCanonicalPath,
  resolveSafeWorkspacePath,
  SecurityError,
  validateSafeWorkspaceRoot,
  verifyBearerToken,
  writeSecretFile0600,
} from './security.js';
import {
  formatMcpClientDisplayName,
  type AgentActivityPayload,
  type AgentPresencePayload,
  type WsBridgeBroadcaster,
  type WsBridgeEventType,
} from './ws-bridge.js';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export type PrivacyTier = 'summary_only' | 'open_local_default';

export interface McpServerOptions {
  workspaceRoot?: string;
  /** Explicit opt-in allowing broad roots such as `/` or `os.homedir()` (blocked by default). */
  allowUnsafeWorkspaceRoot?: boolean;
  wsBridge?: WsBridgeBroadcaster;
  preloadStarterFixture?: boolean;
  notionFetch?: typeof fetch;
  /** Maximum number of FCS/LMD datasets held simultaneously in memory (default 256). */
  maxCachedDatasets?: number;
  /** OSI v2 privacy tier: 'summary_only' (default) redacts identifying FCS keywords, withholds inline event/plot rasters, and blocks external cloud uploads unless allowCloudPublish is true. */
  privacyTier?: PrivacyTier;
  /** Explicit opt-in permitting notion_publish cloud uploads while privacyTier === 'summary_only'. */
  allowCloudPublish?: boolean;
  /** Internal: share immutable preloaded starter datasets across isolated HTTP sessions. */
  preloadedStarterDatasets?: ReadonlyMap<string, FcsDataset>;
}

export type WorkspaceMcpToolName =
  | 'list_files'
  | 'load_folder'
  | 'load_workspace'
  | 'save_workspace'
  | 'notion_publish';

export type AllMcpToolName = CytoToolName | WorkspaceMcpToolName;

export const WORKSPACE_TOOL_NAMES: readonly WorkspaceMcpToolName[] = [
  'list_files',
  'load_folder',
  'load_workspace',
  'save_workspace',
  'notion_publish',
] as const;

export const ALL_MCP_TOOL_NAMES: readonly AllMcpToolName[] = [
  ...CYTO_TOOL_NAMES,
  ...WORKSPACE_TOOL_NAMES,
];

const WORKSPACE_TOOL_DESCRIPTIONS: Record<WorkspaceMcpToolName, string> = {
  list_files:
    'List cytometry files (.fcs, .lmd, .acs, .wsp, .flowcyto, .flowcyto.json) inside the workspace root safely.',
  load_folder:
    'Load .fcs and .lmd files from a workspace directory into the active MCP session (LRU-capped) and emit sample:load events.',
  load_workspace:
    'Load a .flowcyto.json, .flowcyto, or .json workspace file from inside the workspace root into the active MCP session.',
  save_workspace:
    'Atomically persist the active MCP session workspace to a .flowcyto.json or .flowcyto file inside the workspace root.',
  notion_publish:
    'Publish or append a rich Notion ELN cytometry report (callout, stats tables, optional 512x512 PNG figures) using NOTION_TOKEN or FLOWCYTO_NOTION_TOKEN env vars.',
};

export const WORKSPACE_TOOL_SCHEMAS: Record<WorkspaceMcpToolName, Record<string, unknown>> = {
  list_files: {
    type: 'object',
    properties: {
      dir: { type: 'string', description: 'Optional relative subdirectory inside workspace root (defaults to ".")' },
      recursive: { type: 'boolean', description: 'Whether to scan subdirectories recursively (default true)' },
    },
  },
  load_folder: {
    type: 'object',
    properties: {
      dir: { type: 'string', description: 'Relative subdirectory inside workspace root containing .fcs/.lmd files (defaults to ".")' },
      recursive: { type: 'boolean', description: 'Whether to scan nested subdirectories (default false)' },
    },
  },
  load_workspace: {
    type: 'object',
    properties: {
      filePath: { type: 'string', description: 'Workspace-contained path to a .flowcyto.json, .flowcyto, or .json file' },
    },
    required: ['filePath'],
  },
  save_workspace: {
    type: 'object',
    properties: {
      filePath: { type: 'string', description: 'Workspace-contained destination path ending in .flowcyto.json or .flowcyto' },
    },
    required: ['filePath'],
  },
  notion_publish: {
    type: 'object',
    properties: {
      sampleId: { type: 'string', description: 'Loaded sample ID (defaults to active sample)' },
      title: { type: 'string', description: 'Notion report page/section title' },
      parentPageId: { type: 'string', description: 'Target Notion Parent Page UUID (mutually exclusive with databaseId/appendToPageId)' },
      databaseId: { type: 'string', description: 'Target Notion Database UUID (auto-detects database schema & title property)' },
      appendToPageId: { type: 'string', description: 'Existing Notion Page UUID to append this report to' },
      baselineIds: { type: 'array', items: { type: 'string' }, description: 'Optional explicit baseline cohort sample IDs for cohort comparison' },
      treatmentIds: { type: 'array', items: { type: 'string' }, description: 'Optional explicit treatment cohort sample IDs for cohort comparison' },
      includePlots: { type: 'boolean', description: 'Render and upload key 512x512 gating PNG plots to Notion (default true)' },
      includeDiagnostics: { type: 'boolean', description: 'Include panel diagnostic health section (default true)' },
      includeComparison: { type: 'boolean', description: 'Include multi-sample cohort comparison table when arms are specified or clearly labeled (default true)' },
      embedUrl: { type: 'string', description: 'Optional FlowCyto live ?embed=notion URL to attach for built-in demo datasets' },
      notes: { type: 'string', description: 'Optional scientist summary notes' },
      tokenEnvVar: {
        type: 'string',
        enum: ['NOTION_TOKEN', 'FLOWCYTO_NOTION_TOKEN'],
        description: 'Environment variable holding the Notion integration secret (never pass raw secret tokens in tool arguments)',
      },
    },
  },
};

const TRANSFORM_SPEC_JSON_SCHEMA: Record<string, unknown> = {
  description: 'TransformSpec (linear | log10 | arcsinh | logicle | hyperlog)',
  oneOf: [
    {
      type: 'object',
      properties: {
        type: { const: 'linear' },
        min: { type: 'number' },
        max: { type: 'number' },
        gain: { type: 'number' },
        boundMin: { type: 'number' },
        boundMax: { type: 'number' },
      },
      required: ['type'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: {
        type: { const: 'log10' },
        minDecade: { type: 'number' },
        maxDecade: { type: 'number' },
        floor: { type: 'number' },
        boundMin: { type: 'number' },
        boundMax: { type: 'number' },
      },
      required: ['type'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: {
        type: { const: 'arcsinh' },
        cofactor: { type: 'number' },
        min: { type: 'number' },
        max: { type: 'number' },
        boundMin: { type: 'number' },
        boundMax: { type: 'number' },
      },
      required: ['type', 'cofactor'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: {
        type: { const: 'logicle' },
        T: { type: 'number' },
        W: { type: 'number' },
        M: { type: 'number' },
        A: { type: 'number' },
        boundMin: { type: 'number' },
        boundMax: { type: 'number' },
      },
      required: ['type', 'T', 'W', 'M', 'A'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: {
        type: { const: 'hyperlog' },
        T: { type: 'number' },
        W: { type: 'number' },
        M: { type: 'number' },
        A: { type: 'number' },
        boundMin: { type: 'number' },
        boundMax: { type: 'number' },
      },
      required: ['type', 'T', 'W', 'M', 'A'],
      additionalProperties: false,
    },
  ],
};

const BASE_GATE_COMMON_PROPS: Record<string, unknown> = {
  id: { type: 'string' },
  name: { type: 'string' },
  parentId: { type: ['string', 'null'] },
  color: { type: 'string' },
  coordinateSpace: { type: 'string', enum: ['display', 'raw'] },
  xTransform: TRANSFORM_SPEC_JSON_SCHEMA,
  yTransform: TRANSFORM_SPEC_JSON_SCHEMA,
  complement: { type: 'boolean' },
  halfOpenMax: { type: 'boolean' },
  compensationRef: { type: 'string' },
  xCompensationRef: { type: 'string' },
  yCompensationRef: { type: 'string' },
  extraDimensions: {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        channel: { type: 'string' },
        min: { type: ['number', 'string', 'null'] },
        max: { type: ['number', 'string', 'null'] },
        transform: TRANSFORM_SPEC_JSON_SCHEMA,
        compensationRef: { type: 'string' },
        boundMin: { type: 'number' },
        boundMax: { type: 'number' },
      },
      required: ['channel'],
      additionalProperties: false,
    },
  },
  ndEllipsoid: {
    type: 'object',
    properties: {
      channels: { type: 'array', items: { type: 'string' }, minItems: 2 },
      mean: { type: 'array', items: { type: 'number' } },
      covariance: { type: 'array', items: { type: 'array', items: { type: 'number' } } },
      distanceSquare: { type: 'number' },
      transforms: { type: 'array', items: TRANSFORM_SPEC_JSON_SCHEMA },
      compensationRefs: { type: 'array', items: { type: 'string' } },
    },
    required: ['channels', 'mean', 'covariance', 'distanceSquare'],
    additionalProperties: false,
  },
  metadata: {
    type: 'object',
    properties: {
      confidence: { type: 'number' },
      rationale: { type: 'string' },
      proposedBy: { type: 'string', enum: ['user', 'ai', 'template', 'wsp', 'gatingml', 'xit'] },
      fmoChecked: { type: 'boolean' },
    },
    additionalProperties: false,
  },
};

const GATE_NODE_JSON_SCHEMA: Record<string, unknown> = {
  description:
    'GateNode specification. Common fields: id, name, parentId (string | null), coordinateSpace ("display" in [0,1] or "raw"), optional color.',
  oneOf: [
    {
      type: 'object',
      properties: {
        ...BASE_GATE_COMMON_PROPS,
        type: { const: 'polygon' },
        xChannel: { type: 'string' },
        yChannel: { type: 'string' },
        vertices: {
          type: 'array',
          minItems: 3,
          items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
        },
      },
      required: ['id', 'name', 'parentId', 'type', 'xChannel', 'yChannel', 'vertices'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: {
        ...BASE_GATE_COMMON_PROPS,
        type: { const: 'rectangle' },
        xChannel: { type: 'string' },
        yChannel: { type: 'string' },
        xMin: { type: ['number', 'string', 'null'] },
        xMax: { type: ['number', 'string', 'null'] },
        yMin: { type: ['number', 'string', 'null'] },
        yMax: { type: ['number', 'string', 'null'] },
      },
      required: ['id', 'name', 'parentId', 'type', 'xChannel', 'yChannel', 'xMin', 'xMax', 'yMin', 'yMax'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: {
        ...BASE_GATE_COMMON_PROPS,
        type: { const: 'ellipse' },
        xChannel: { type: 'string' },
        yChannel: { type: 'string' },
        cx: { type: 'number' },
        cy: { type: 'number' },
        rx: { type: 'number' },
        ry: { type: 'number' },
        angleRad: { type: 'number' },
      },
      required: ['id', 'name', 'parentId', 'type', 'xChannel', 'yChannel', 'cx', 'cy', 'rx', 'ry', 'angleRad'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: {
        ...BASE_GATE_COMMON_PROPS,
        type: { const: 'quadrant' },
        xChannel: { type: 'string' },
        yChannel: { type: 'string' },
        cx: { type: 'number' },
        cy: { type: 'number' },
        region: { type: 'string', enum: ['Q1', 'Q2', 'Q3', 'Q4'] },
      },
      required: ['id', 'name', 'parentId', 'type', 'xChannel', 'yChannel', 'cx', 'cy', 'region'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: {
        ...BASE_GATE_COMMON_PROPS,
        type: { const: 'range' },
        xChannel: { type: 'string' },
        min: { type: ['number', 'string', 'null'] },
        max: { type: ['number', 'string', 'null'] },
      },
      required: ['id', 'name', 'parentId', 'type', 'xChannel', 'min', 'max'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: {
        ...BASE_GATE_COMMON_PROPS,
        type: { const: 'boolean' },
        op: { type: 'string', enum: ['AND', 'OR', 'NOT'] },
        refs: { type: 'array', items: { type: 'string' }, minItems: 1 },
      },
      required: ['id', 'name', 'parentId', 'type', 'op', 'refs'],
      additionalProperties: false,
    },
  ],
};

const STRING_LIST_SCHEMA = { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 } as const;

const COHORT_METADATA_JSON_SCHEMA: Record<string, unknown> = {
  type: 'array',
  minItems: 1,
  description: 'Per-sample metadata; overrides workspace sampleMetadata for this call only',
  items: {
    type: 'object',
    properties: {
      sampleId: { type: 'string', minLength: 1 },
      sampleName: { type: 'string', minLength: 1 },
      condition: { type: 'string', minLength: 1 },
      donor: { type: 'string', minLength: 1, description: 'Pairs samples and defines the independent replicate' },
      timepoint: { type: 'string' },
      batch: { type: 'string', minLength: 1 },
      well: { type: 'string' },
      replicate: { type: 'number' },
    },
    required: ['sampleId', 'condition'],
    additionalProperties: false,
  },
};

export const TOOL_JSON_SCHEMAS: Record<CytoToolName, Record<string, unknown>> = {
  inspect: {
    type: 'object',
    properties: {
      sampleId: { type: 'string', description: 'Loaded sample ID or safe relative FCS path' },
      filePath: { type: 'string', description: 'Optional FCS/LMD file path inside workspace root' },
      includeKeywords: { type: 'boolean' },
      asciiPlot: {
        type: 'object',
        properties: { xChannel: { type: 'string' }, yChannel: { type: 'string' } },
        required: ['xChannel'],
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  },
  qc: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      minGoodFraction: { type: 'number', minimum: 0, maximum: 1 },
      flowRateZThreshold: { type: 'number' },
      signalDriftZThreshold: { type: 'number' },
      numBins: { type: 'integer' },
      checkMargins: { type: 'boolean' },
    },
  },
  compensate: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      unstainedId: { type: 'string' },
      unstained: { type: 'string', description: 'Alias for unstainedId' },
      singleStainMap: { type: 'object', additionalProperties: { type: 'string' } },
      useEmbeddedSpillover: { type: 'boolean' },
      outputSampleId: { type: 'string' },
    },
    additionalProperties: false,
  },
  unmix: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      unstainedId: { type: 'string' },
      unstained: { type: 'string', description: 'Alias for unstainedId' },
      singleStainMap: { type: 'object', additionalProperties: { type: 'string' } },
      detectors: { type: 'array', items: { type: 'string' } },
      method: { type: 'string', enum: ['ols', 'wls', 'nnls'] },
      includeAutofluorescence: { type: 'boolean' },
      outputSampleId: { type: 'string' },
    },
    required: ['singleStainMap'],
    additionalProperties: false,
  },
  gate: {
    type: 'object',
    properties: {
      sampleId: { type: 'string', description: 'Loaded sample ID or workspace-contained path' },
      filePath: { type: 'string', description: 'Optional FCS/LMD file path inside workspace root' },
      action: { type: 'string', enum: ['add', 'update', 'remove', 'evaluate', 'check_fmo'] },
      gate: GATE_NODE_JSON_SCHEMA,
      gateId: { type: 'string', description: 'Target gate ID for remove/check_fmo' },
      fmoSampleId: { type: 'string', description: 'Required FMO control sample ID or file path for action="check_fmo"' },
      maxFmoLeakagePct: { type: 'number', description: 'Maximum allowed FMO leakage % (default 1.0)' },
    },
    required: ['action'],
  },
  propose_gates: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      applyToWorkspace: { type: 'boolean', description: 'Replace workspace gates with proposed hierarchy' },
    },
  },
  apply_template: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      templateId: {
        type: 'string',
        description: `Built-in template ID (${BUILTIN_GATING_TEMPLATES.map((t) => t.id).join(', ')})`,
      },
      applyToWorkspace: { type: 'boolean' },
    },
    required: ['templateId'],
  },
  stats: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      sampleIds: { type: 'array', items: { type: 'string' }, description: 'Optional multi-sample cohort list for osi-handoff-v2 export' },
      filePath: { type: 'string' },
      channels: { type: 'array', items: { type: 'string' } },
      format: { type: 'string', enum: ['json', 'csv', 'tsv', 'prism', 'osi-handoff-v2'] },
      payloadFormat: { type: 'string', enum: ['json', 'csv'], description: 'Wire format inside osi.table/1 when format="osi-handoff-v2" (default "json")' },
      toApp: { type: 'string', description: 'Target OSI consumer slug when format="osi-handoff-v2" (default "sigcurve")' },
      studyTitle: { type: 'string', description: 'Study title for osi-handoff-v2 table summary' },
      rawInputSha256s: {
        oneOf: [
          { type: 'array', items: { type: 'string' } },
          { type: 'object', additionalProperties: { type: 'string' } },
        ],
        description: 'Optional cryptographic SHA-256 digests of raw input FCS files',
      },
      excludeQc: { type: 'boolean', description: 'Exclude PeacoQC-flagged events before computing stats' },
    },
    additionalProperties: false,
  },
  dimred: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      method: { type: 'string', enum: ['pca', 'umap', 'flowsom', 'leiden'] },
      channels: { type: 'array', items: { type: 'string' } },
      maxEvents: { type: 'integer' },
      gateId: { type: 'string' },
      seed: { type: 'integer' },
      metaClusters: { type: 'integer' },
    },
    required: ['method'],
  },
  cell_cycle: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      dnaChannel: { type: 'string' },
      gateId: { type: 'string' },
    },
  },
  proliferation: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      dyeChannel: { type: 'string' },
      maxGenerations: { type: 'integer' },
      undividedPeak: { type: 'number' },
      gateId: { type: 'string' },
    },
  },
  bead_assay: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      apcChannel: { type: 'string' },
      peChannel: { type: 'string' },
      fscChannel: { type: 'string' },
      sscChannel: { type: 'string' },
      gateId: { type: 'string' },
      analyteCount: { type: 'integer' },
      analyteNames: { type: 'array', items: { type: 'string' } },
      panelLayout: {
        type: 'object',
        properties: {
          beadACount: { type: 'integer' },
          beadBCount: { type: 'integer' },
        },
        required: ['beadACount', 'beadBCount'],
        additionalProperties: false,
      },
      standardCurves: {
        type: 'object',
        description: 'Map of analyte name -> 4PL standard curve parameters { a, b, c, d, lloq?, uloq?, lod? }',
        additionalProperties: {
          type: 'object',
          properties: {
            a: { type: 'number' },
            b: { type: 'number' },
            c: { type: 'number' },
            d: { type: 'number' },
            lloq: { type: 'number' },
            uloq: { type: 'number' },
            lod: { type: 'number' },
          },
          required: ['a', 'b', 'c', 'd'],
          additionalProperties: false,
        },
      },
    },
  },
  plot: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      xChannel: { type: 'string', description: 'X-axis channel name, stain, or ontology alias' },
      yChannel: { type: 'string', description: 'Optional Y-axis channel (omit for 1D histogram)' },
      xTransform: TRANSFORM_SPEC_JSON_SCHEMA,
      yTransform: TRANSFORM_SPEC_JSON_SCHEMA,
      format: { type: 'string', enum: ['svg', 'pdf', 'png', 'ascii', 'osi-handoff-v2'] },
      plotType: { type: 'string', enum: ['density', 'contour', 'histogram'] },
      theme: { type: 'string', enum: ['light', 'dark'] },
      colormap: { type: 'string', enum: ['viridis', 'turbo', 'plasma', 'magma', 'jet'] },
      gateId: { type: 'string', description: 'Existing workspace gate ID to subset plotted events' },
      excludeQc: { type: 'boolean', description: 'Exclude PeacoQC-flagged events identically to stats' },
      toApp: { type: 'string', description: 'Target OSI consumer slug when format="osi-handoff-v2" (default "figsmith")' },
      label: { type: 'string', description: 'Optional envelope label when format="osi-handoff-v2"' },
      outPath: {
        type: 'string',
        description: 'Optional workspace-contained path (or vault directory when format="osi-handoff-v2") to write plot directly to disk',
      },
    },
    required: ['xChannel'],
    additionalProperties: false,
  },
  convert: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      to: { type: 'string', enum: ['fcs31', 'csv', 'anndata', 'r-script', 'wsp', 'gatingml', 'acs'] },
      gateId: { type: 'string', description: 'Optional workspace gate ID to export only gated events (e.g. single live lymphocytes)' },
      excludeQc: { type: 'boolean', description: 'Exclude PeacoQC-flagged events before exporting (default false)' },
      raw: { type: 'boolean', description: 'Export raw pre-compensation values instead of compensated/unmixed values (default false)' },
      maxEvents: { type: 'integer' },
      outPath: {
        type: 'string',
        description: 'Optional workspace-contained path to write converted output directly to disk and return { outPath, bytes }',
      },
    },
    required: ['to'],
    additionalProperties: false,
  },
  migrate: {
    type: 'object',
    properties: {
      sourceType: {
        type: 'string',
        enum: ['wsp', 'xit', 'acs', 'gatingml', 'matrix', 'cytobank', 'omiq', 'fcs-express'],
      },
      fileName: { type: 'string' },
      filePath: { type: 'string' },
      content: { type: 'string' },
      contentBytes: { type: 'array', items: { type: 'integer' } },
      contentBase64: { type: 'string' },
      applyToWorkspace: { type: 'boolean' },
    },
    additionalProperties: false,
  },
  diff: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['fcs', 'workspace'] },
      leftId: { type: 'string' },
      rightId: { type: 'string' },
      leftWorkspace: { type: 'object' },
      rightWorkspace: { type: 'object' },
    },
    required: ['kind', 'leftId', 'rightId'],
    additionalProperties: false,
  },
  analyze_study: {
    type: 'object',
    properties: {
      sampleIds: { type: 'array', items: { type: 'string' } },
      templateId: { type: 'string' },
      minGoodFraction: { type: 'number', minimum: 0, maximum: 1 },
      applyToWorkspace: { type: 'boolean' },
      runComparison: { type: 'boolean' },
      channels: { type: 'array', items: { type: 'string' } },
      baselineIds: { type: 'array', items: { type: 'string' } },
      treatmentIds: { type: 'array', items: { type: 'string' } },
      baselinePattern: { type: 'string' },
      treatmentPattern: { type: 'string' },
      excludeQc: { type: 'boolean' },
    },
    additionalProperties: false,
  },
  compare_samples: {
    type: 'object',
    properties: {
      baselineIds: { type: 'array', items: { type: 'string' } },
      treatmentIds: { type: 'array', items: { type: 'string' } },
      channels: { type: 'array', items: { type: 'string' } },
      minAbsDeltaPct: { type: 'number', minimum: 0 },
    },
    required: ['baselineIds', 'treatmentIds'],
  },
  diagnose_panel: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      fmoChannels: { type: 'array', items: { type: 'string' } },
      marginWarnFraction: { type: 'number', minimum: 0, maximum: 1 },
      ssmWarnThreshold: { type: 'number', exclusiveMinimum: 0 },
    },
  },
  notion_export: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      title: { type: 'string' },
      format: { type: 'string', enum: ['markdown', 'notion_json', 'both'] },
      parentPageId: { type: 'string' },
      databaseId: { type: 'string' },
      embedUrl: { type: 'string' },
      includeDiagnostics: { type: 'boolean' },
      includeComparison: { type: 'boolean' },
      baselineIds: { type: 'array', items: { type: 'string' } },
      treatmentIds: { type: 'array', items: { type: 'string' } },
      channels: { type: 'array', items: { type: 'string' } },
      notes: { type: 'string' },
    },
    additionalProperties: false,
  },
  verify_reproducibility: {
    type: 'object',
    properties: {
      sampleId: { type: 'string' },
      filePath: { type: 'string' },
      repeats: { type: 'integer', minimum: 2, maximum: 10 },
      excludeQc: { type: 'boolean' },
    },
  },
  cohort_highdim: {
    type: 'object',
    properties: {
      sampleIds: { ...STRING_LIST_SCHEMA, description: 'Samples to concatenate (default: every loaded dataset, including controls)' },
      metadata: COHORT_METADATA_JSON_SCHEMA,
      channels: { ...STRING_LIST_SCHEMA, description: 'Channel or marker names (default: fluorescence/metal channels shared by all samples)' },
      gateId: { type: 'string', minLength: 1, description: 'Restrict every sample to this workspace gate' },
      eventsPerSample: { type: 'integer', minimum: 20, maximum: 50000, description: 'Events drawn per sample (default 2000)' },
      maxTotalEvents: { type: 'integer', minimum: 20, maximum: 500000 },
      samplingMode: { type: 'string', enum: ['equal', 'proportional'] },
      embeddingMethod: { type: 'string', enum: ['umap', 'pca'] },
      clusterMethod: { type: 'string', enum: ['flowsom', 'leiden'] },
      metaClusters: { type: 'integer', minimum: 2, maximum: 50 },
      gridSize: { type: 'integer', minimum: 2, maximum: 30 },
      nNeighbors: { type: 'integer', minimum: 2, maximum: 200 },
      nEpochs: { type: 'integer', minimum: 1, maximum: 2000 },
      minDist: { type: 'number', minimum: 0, maximum: 1 },
      resolution: { type: 'number', exclusiveMinimum: 0, description: 'Leiden resolution' },
      seed: { type: 'integer' },
      saveCodebook: { type: 'boolean', description: 'Save the trained FlowSOM codebook to the workspace (default false)' },
      codebookId: { type: 'string', minLength: 1, description: 'Replaces a saved codebook with the same ID (default: derived from content)' },
      codebookName: { type: 'string', minLength: 1 },
      baselineCondition: { type: 'string', minLength: 1, description: 'With treatmentCondition, runs differential abundance and state' },
      treatmentCondition: { type: 'string', minLength: 1 },
      paired: { type: 'boolean', description: 'Pair conditions by metadata donor' },
      minCellsPerSample: { type: 'integer', minimum: 1, description: 'Events a sample needs in a cluster for its median to be tested (default 5)' },
      includeEventData: { type: 'boolean', description: 'Also return per-event coordinates and cluster IDs (large)' },
    },
    additionalProperties: false,
  },
  batch_normalize: {
    type: 'object',
    properties: {
      anchorBatchMap: {
        type: 'object',
        minProperties: 2,
        additionalProperties: { type: 'string', minLength: 1 },
        description: 'Batch ID -> sample ID or workspace-contained path of that batch\'s anchor (bridge) control',
      },
      channels: { ...STRING_LIST_SCHEMA, description: 'Channels to normalize (default: fluorescence/metal channels)' },
      numClusters: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 5; lower it if clusterAbundanceWarning is set' },
      quantiles: { type: 'array', items: { type: 'number', minimum: 0, maximum: 1 }, minItems: 2 },
      maxAnchorEventsPerBatch: { type: 'integer', minimum: 50, maximum: 500000 },
      seed: { type: 'integer' },
      modelId: { type: 'string', minLength: 1, description: 'Replaces a saved model with the same ID (default: derived from content)' },
      modelName: { type: 'string', minLength: 1 },
      sampleIds: { ...STRING_LIST_SCHEMA, description: 'Samples to normalize (omit this and sampleBatchMap to only fit the model)' },
      sampleBatchMap: {
        type: 'object',
        additionalProperties: { type: 'string', minLength: 1 },
        description: 'Sample ID -> batch ID, for samples that are not anchors and have no metadata batch',
      },
      inPlace: { type: 'boolean', description: 'Replace the loaded samples instead of adding "<sampleId>_norm" copies (default false)' },
    },
    required: ['anchorBatchMap'],
    additionalProperties: false,
  },
  cohort_stats: {
    type: 'object',
    properties: {
      design: { type: 'string', enum: ['two-group-unpaired', 'two-group-paired', 'multi-group-anova', 'multi-group-kruskal'] },
      sampleIds: { ...STRING_LIST_SCHEMA, description: 'Samples to test (default: every loaded sample that has a metadata condition)' },
      metadata: COHORT_METADATA_JSON_SCHEMA,
      gateIds: { ...STRING_LIST_SCHEMA, description: 'Populations to test (default: every workspace gate)' },
      metric: { type: 'string', enum: ['pctParent', 'pctTotal', 'mfi'], description: 'Default pctParent' },
      channels: { ...STRING_LIST_SCHEMA, description: 'Channels for metric "mfi"' },
      mfiStatistic: { type: 'string', enum: ['median', 'mean'] },
      baselineCondition: { type: 'string', minLength: 1, description: 'Reference group; required for Dunnett' },
      treatmentCondition: { type: 'string', minLength: 1, description: 'Two-group designs only' },
      nonParametric: { type: 'boolean', description: 'Use the rank-based test for the chosen design' },
      postHoc: { type: 'string', enum: ['tukey', 'dunnett'], description: 'Parametric multi-group-anova only (default tukey)' },
      alpha: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 },
      aggregateByDonor: { type: 'boolean' },
      compositionalTransform: {
        type: 'string',
        enum: ['none', 'clr'],
        description: 'Optional centered log-ratio (clr) transform for compositional percentage metrics',
      },
      designSource: {
        type: 'string',
        enum: ['user_confirmed', 'inferred_from_filename'],
        description: 'Provenance of design labels; inferential p-values are refused when inferred_from_filename',
      },
    },
    required: ['design'],
    additionalProperties: false,
  },
};

const TOOL_ANNOTATIONS: Record<
  AllMcpToolName,
  {
    title: string;
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  }
> = {
  inspect: { title: 'Inspect Cytometry File', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  qc: { title: 'PeacoQC Quality Control', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  compensate: { title: 'Compute / Apply Compensation', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  unmix: { title: 'Full-Spectrum Unmixing', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  gate: { title: 'Manage Gating Hierarchy', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  propose_gates: { title: 'AI Gate Proposal', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  apply_template: { title: 'Apply Gating Template', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  stats: { title: 'Population Statistics', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  dimred: { title: 'PCA / UMAP / FlowSOM / Leiden', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  cell_cycle: { title: 'Cell Cycle DNA Fit', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  proliferation: { title: 'CFSE Proliferation Fit', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  bead_assay: { title: 'Multiplex Bead Assay', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  plot: { title: 'Render Cytometry Plot', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  convert: { title: 'Export Interop Format', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  migrate: { title: 'Migrate Legacy Workspace', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  diff: { title: 'Semantic FCS / Workspace Diff', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  analyze_study: { title: 'End-to-End Study Analysis', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  compare_samples: { title: 'Compare Cohort Samples', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  diagnose_panel: { title: 'Audit Panel Health', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  notion_export: { title: 'Export Notion Report Payload', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  verify_reproducibility: { title: 'Verify Gating Reproducibility', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  cohort_highdim: { title: 'Cohort UMAP / FlowSOM & Differential Clusters', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  batch_normalize: { title: 'CytoNorm Batch Normalization', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  cohort_stats: { title: 'Cohort Statistical Tests', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  list_files: { title: 'List Workspace Files', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  load_folder: { title: 'Load FCS Folder', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  load_workspace: { title: 'Load Workspace JSON', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  save_workspace: { title: 'Save Workspace JSON', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  notion_publish: { title: 'Publish Report to Notion', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
};

export const MCP_RESOURCES = [
  {
    uri: 'flowcyto://workspace/current',
    name: 'Current FlowCyto Workspace',
    description: 'Active .flowcyto.json workspace state (samples, gates, matrices, transforms, provenance)',
    mimeType: 'application/json',
  },
  {
    uri: 'flowcyto://fixtures/list',
    name: 'Built-in Synthetic Fixtures',
    description: 'Available deterministic multi-modality FCS fixture bundles',
    mimeType: 'application/json',
  },
  {
    uri: 'flowcyto://fluorophores',
    name: 'Fluorophore Spectra Database',
    description: 'Curated excitation/emission spectra and stain indices',
    mimeType: 'application/json',
  },
  {
    uri: 'flowcyto://templates',
    name: 'Gating Template Packs',
    description: 'Built-in hierarchical immunophenotyping, spectral, CyTOF, cell cycle, CFSE, and bead templates',
    mimeType: 'application/json',
  },
  {
    uri: 'flowcyto://workspace/summary',
    name: 'Active Session Summary',
    description: 'Compact AI-friendly summary of loaded samples, gates, compensation, and active transforms',
    mimeType: 'application/json',
  },
  {
    uri: 'flowcyto://workspace/stats',
    name: 'Active Population Statistics',
    description: 'Live hierarchical counts, % parent, % total, and channel MFIs for the active dataset',
    mimeType: 'application/json',
  },
  {
    uri: 'flowcyto://workspace/provenance',
    name: 'Workspace Audit Trail',
    description: 'Chronological provenance log of user, CLI, and AI transformations applied to the workspace',
    mimeType: 'application/json',
  },
] as const;

export const MCP_PROMPTS = [
  {
    name: 'analyze-pbmc-folder',
    description: 'End-to-end PBMC QC, compensation, gating proposal, FMO check, and population statistics workflow',
    arguments: [{ name: 'folder', description: 'Relative workspace folder containing FCS files', required: false }],
  },
  {
    name: 'spectral-unmixing-workflow',
    description: 'Full-spectrum reference extraction with Autofluorescence endmember and OLS/WLS/NNLS unmixing audit',
    arguments: [{ name: 'method', description: 'Unmixing solver (ols, wls, or nnls)', required: false }],
  },
  {
    name: 'fmo-gating-audit',
    description: 'Validate fluorescence gate boundaries against FMO controls (<= 1% leakage threshold)',
    arguments: [{ name: 'channel', description: 'Target channel to audit', required: false }],
  },
  {
    name: 'study-to-notion-report',
    description: 'Analyze a multi-sample study end-to-end and publish a structured ELN report with figures to Notion',
    arguments: [{ name: 'target', description: 'Target Notion database or page ID', required: false }],
  },
  {
    name: 'panel-qc-diagnostics',
    description: 'Inspect detector margins, spillover spreading, transforms, and control coverage on a cytometry sample',
    arguments: [{ name: 'sampleId', description: 'Target sample ID to audit', required: false }],
  },
] as const;

function damerauLevenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        dp[i][j] = Math.min(dp[i][j], dp[i - 2][j - 2] + 1);
      }
    }
  }
  return dp[m][n];
}

function getToolRootSchema(toolName: AllMcpToolName): Record<string, unknown> {
  return isWorkspaceTool(toolName)
    ? (WORKSPACE_TOOL_SCHEMAS[toolName] as Record<string, unknown>)
    : TOOL_JSON_SCHEMAS[toolName];
}

function findBestCandidate(key: string, allowedList: readonly string[]): string | null {
  const lowKey = key.toLowerCase();
  let best: string | null = null;
  let bestDist = Infinity;
  for (const cand of allowedList) {
    const dist = damerauLevenshtein(lowKey, cand.toLowerCase());
    if (dist < bestDist) {
      bestDist = dist;
      best = cand;
    }
  }
  const maxDist = Math.max(2, Math.floor(Math.max(key.length, (best ?? '').length) * 0.45));
  return best !== null && bestDist <= maxDist ? best : null;
}

function collectNestedUnknownArgs(
  value: unknown,
  schema: Record<string, unknown> | undefined,
  pathPrefix: string,
  out: Array<{ fullPath: string; leafKey: string; allowed: string[] }>,
): void {
  if (!schema || value === null || value === undefined) return;
  if (Array.isArray(value)) {
    const itemSchema = schema.items;
    if (itemSchema && typeof itemSchema === 'object' && !Array.isArray(itemSchema)) {
      for (let i = 0; i < value.length; i++) {
        collectNestedUnknownArgs(
          value[i],
          itemSchema as Record<string, unknown>,
          `${pathPrefix}[${i}]`,
          out,
        );
      }
    }
    return;
  }
  if (typeof value !== 'object') return;
  const obj = value as Record<string, unknown>;

  // Handle discriminated / union schemas (e.g. GateNodeSchema, TransformSpecSchema, rawInputSha256s)
  const branches = (schema.oneOf ?? schema.anyOf) as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(branches) && branches.length > 0) {
    const objBranches = branches.filter(
      (b) => b && (b.type === 'object' || (b.properties && typeof b.properties === 'object')),
    );
    if (objBranches.length === 0) return;
    // Narrow by matching discriminator `type: { const: ... }` when present
    const valType = typeof obj.type === 'string' ? obj.type : undefined;
    let targetBranches = objBranches;
    if (valType !== undefined) {
      const matched = objBranches.filter((b) => {
        const p = b.properties as Record<string, Record<string, unknown>> | undefined;
        return p?.type?.const === valType;
      });
      if (matched.length > 0) targetBranches = matched;
    }
    if (targetBranches.length === 1) {
      collectNestedUnknownArgs(value, targetBranches[0], pathPrefix, out);
      return;
    }
    // If any branch explicitly allows open map values (e.g. rawInputSha256s record<string,string>), skip unknown-key rejection
    if (
      targetBranches.some(
        (b) =>
          b.additionalProperties === true ||
          (b.additionalProperties && typeof b.additionalProperties === 'object' && !b.properties),
      )
    ) {
      return;
    }
    const unionProps: Record<string, unknown> = {};
    for (const b of targetBranches) {
      const p = (b.properties ?? {}) as Record<string, unknown>;
      for (const [k, v] of Object.entries(p)) {
        if (Object.hasOwn(p, k)) unionProps[k] = v;
      }
    }
    collectNestedUnknownArgs(
      value,
      { type: 'object', properties: unionProps, additionalProperties: false },
      pathPrefix,
      out,
    );
    return;
  }

  const hasProps = Boolean(schema.properties && typeof schema.properties === 'object');
  const addProps = schema.additionalProperties;
  const allowsArbitraryMapKeys =
    addProps === true || (!hasProps && addProps !== false);

  if (allowsArbitraryMapKeys) {
    if (addProps && typeof addProps === 'object') {
      for (const k of Object.keys(obj)) {
        if (!Object.hasOwn(obj, k)) continue;
        const childPath = pathPrefix ? `${pathPrefix}.${k}` : k;
        collectNestedUnknownArgs(obj[k], addProps as Record<string, unknown>, childPath, out);
      }
    }
    return;
  }

  const props = (schema.properties ?? {}) as Record<string, unknown>;
  const allowedSet = new Set(Object.keys(props));
  const allowedSorted = [...allowedSet].sort();

  for (const k of Object.keys(obj)) {
    if (!Object.hasOwn(obj, k)) continue;
    const childPath = pathPrefix ? `${pathPrefix}.${k}` : k;
    if (k === '__proto__' || k === 'constructor' || k === 'prototype' || !allowedSet.has(k)) {
      out.push({ fullPath: childPath, leafKey: k, allowed: allowedSorted });
    } else {
      const childSchema = props[k];
      if (childSchema && typeof childSchema === 'object' && !Array.isArray(childSchema)) {
        collectNestedUnknownArgs(obj[k], childSchema as Record<string, unknown>, childPath, out);
      }
    }
  }
}

function validateClosedToolArgs(
  toolName: AllMcpToolName,
  args: Record<string, unknown>,
): {
  code: 'UNKNOWN_ARGUMENT';
  executed: false;
  tool: AllMcpToolName;
  unknownArguments: string[];
  did_you_mean: Record<string, string | null>;
  allowedArguments: string[];
  message: string;
} | null {
  const rootSchema = getToolRootSchema(toolName);
  const topProps = ((rootSchema?.properties ?? {}) as Record<string, unknown>);
  const topAllowedList = Object.keys(topProps).sort();
  const findings: Array<{ fullPath: string; leafKey: string; allowed: string[] }> = [];
  collectNestedUnknownArgs(
    args,
    { ...rootSchema, additionalProperties: false },
    '',
    findings,
  );
  if (findings.length === 0) return null;
  const unknown = findings.map((f) => f.fullPath);
  const did_you_mean: Record<string, string | null> = {};
  for (const f of findings) {
    const bestLeaf = findBestCandidate(f.leafKey, f.allowed);
    if (bestLeaf) {
      const parentPrefix = f.fullPath.endsWith(`.${f.leafKey}`)
        ? f.fullPath.slice(0, f.fullPath.length - f.leafKey.length)
        : '';
      did_you_mean[f.fullPath] = `${parentPrefix}${bestLeaf}`;
    } else {
      did_you_mean[f.fullPath] = null;
    }
  }
  const hints = unknown
    .map((u) => (did_you_mean[u] ? `"${u}" (did you mean "${did_you_mean[u]}"?)` : `"${u}"`))
    .join(', ');
  return {
    code: 'UNKNOWN_ARGUMENT',
    executed: false,
    tool: toolName,
    unknownArguments: unknown,
    did_you_mean,
    allowedArguments: topAllowedList,
    message: `Unknown argument(s) for tool "${toolName}": ${hints}. Tool was NOT executed. Allowed arguments: ${topAllowedList.join(', ')}.`,
  };
}

const SENSITIVE_FCS_KEYWORD_RE =
  /(?:^|[$_\-.])(?:PATID|PATIENT|SUBJECT|OP|INST|COM|SRC|SMNO|EXP|PROJ|CELLS|DONOR|MRN|DOB|SSN|EMAIL|PHONE|ADDRESS)(?:$|[^a-z0-9])/i;

function redactSensitiveFcsKeywords(
  keywords: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!keywords) return keywords;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(keywords)) {
    if (SENSITIVE_FCS_KEYWORD_RE.test(k)) {
      out[k] = '[REDACTED_SUMMARY_ONLY]';
    } else {
      out[k] = v;
    }
  }
  return out;
}

function summarizeToolResult(toolName: string, result: unknown): string {
  if (!result || typeof result !== 'object') {
    return `${toolName}: ${String(result)}`;
  }
  const r = result as Record<string, unknown>;
  if (typeof r.code === 'string' && r.executed === false && typeof r.message === 'string') {
    return r.message;
  }
  if (typeof r.outPath === 'string') {
    const bytes = typeof r.bytes === 'number' ? r.bytes : typeof r.byteLength === 'number' ? r.byteLength : undefined;
    const sha = typeof r.sha256 === 'string' ? ` sha256=${r.sha256.slice(0, 12)}` : '';
    const mask = typeof r.maskDigest === 'string' ? ` maskDigest=${r.maskDigest.slice(0, 12)}` : '';
    return `${toolName}: wrote ${r.outPath}${bytes !== undefined ? ` (${bytes} bytes)` : ''}${sha}${mask}`;
  }
  if (toolName === 'inspect') {
    return `inspect: ${String(r.sampleName ?? 'sample')} (${String(r.modality ?? 'unknown')}, ${String(r.eventCount ?? '?')} events)`;
  }
  if (toolName === 'qc') {
    const frac = typeof r.goodEventFraction === 'number' ? `${(r.goodEventFraction * 100).toFixed(1)}%` : '?';
    return `qc: ${r.passed ? 'PASS' : 'WARN'} (${frac} good events)`;
  }
  if (toolName === 'compensate') {
    const cond = typeof r.conditionNumber === 'number' ? r.conditionNumber.toFixed(2) : '?';
    const qc = typeof r.qcStatus === 'string' ? r.qcStatus.toUpperCase() : 'PASS';
    const warnNote =
      Array.isArray(r.qcWarnings) && r.qcWarnings.length > 0
        ? ` [${r.qcWarnings.length} warning(s)]`
        : '';
    return `compensate: ${String(r.outputSampleId ?? 'compensated')} (conditionNumber=${cond}, qc=${qc})${warnNote}`;
  }
  if (toolName === 'stats' && r.format === 'osi-handoff-v2' && r.envelope && typeof r.envelope === 'object') {
    const env = r.envelope as Record<string, unknown>;
    const tbl = r.table as Record<string, unknown> | undefined;
    return `stats: osi-handoff-v2 (${String(env.payloadContract ?? 'osi.table/1')}, samples=${String(tbl?.sampleCount ?? 1)}, biologicalUnits=${String(tbl?.biologicalUnitCount ?? 1)}, sha256=${String(env.rawSha256 ?? '').slice(0, 12)})`;
  }
  if (toolName === 'stats' && Array.isArray(r.stats)) {
    return `stats: computed ${r.stats.length} population(s) for ${String(r.sampleName ?? 'active sample')}`;
  }
  if (toolName === 'gate') {
    return `gate: workspace now has ${String(r.gateCount ?? '?')} gate(s)`;
  }
  if (toolName === 'load_folder') {
    return `load_folder: loaded ${String(r.loadedCount ?? 0)} sample(s) from ${String(r.directory ?? '.')}`;
  }
  if (toolName === 'list_files') {
    return `list_files: found ${String(r.count ?? 0)} file(s) in ${String(r.directory ?? '.')}`;
  }
  if (toolName === 'load_workspace') {
    return `load_workspace: loaded ${String(r.name ?? r.filePath)} (${String(r.gateCount ?? 0)} gates, ${String(r.reloadedSampleCount ?? 0)} samples)`;
  }
  if (toolName === 'save_workspace') {
    return `save_workspace: saved ${String(r.filePath)} (${String(r.bytes ?? 0)} bytes)`;
  }
  if (toolName === 'cohort_stats' && Array.isArray(r.rows)) {
    return `cohort_stats: ${String(r.test ?? r.design ?? 'completed')} across ${r.rows.length} feature(s)`;
  }
  if (toolName === 'cohort_highdim') {
    return `cohort_highdim: ${String(r.totalSampledEvents ?? '?')} events, ${String(r.clusterCount ?? '?')} clusters`;
  }
  if (toolName === 'batch_normalize') {
    return `batch_normalize: model ${String(r.modelId ?? 'fitted')} (${Array.isArray(r.normalizedSamples) ? r.normalizedSamples.length : 0} sample(s) normalized)`;
  }
  const keys = Object.keys(r).slice(0, 6).join(', ');
  return `${toolName}: ok (${keys})`;
}

const MAX_INLINE_BINARY_BYTES = 16 * 1024;

function sanitizeForJson(
  value: unknown,
  persistArtifact?: (bytes: Uint8Array, ext: string) => { outPath: string; sha256: string },
): unknown {
  if (value instanceof Uint8Array) {
    if (persistArtifact && value.byteLength > MAX_INLINE_BINARY_BYTES) {
      const saved = persistArtifact(value, '.bin');
      return {
        encoding: 'file',
        outPath: saved.outPath,
        sha256: saved.sha256,
        byteLength: value.byteLength,
      };
    }
    return {
      encoding: 'base64',
      byteLength: value.byteLength,
      base64: Buffer.from(value).toString('base64'),
    };
  }
  if (Array.isArray(value)) return value.map((v) => sanitizeForJson(v, persistArtifact));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeForJson(v, persistArtifact);
    }
    return out;
  }
  return value;
}

function isWorkspaceTool(name: string): name is WorkspaceMcpToolName {
  return (WORKSPACE_TOOL_NAMES as readonly string[]).includes(name);
}

function isSupportedWorkspaceFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return (
    lower.endsWith('.fcs') ||
    lower.endsWith('.lmd') ||
    lower.endsWith('.acs') ||
    lower.endsWith('.wsp') ||
    lower.endsWith('.flowcyto.json') ||
    lower.endsWith('.flowcyto')
  );
}

const MAX_FCS_FILE_BYTES = 512 * 1024 * 1024;
const MAX_TEXT_FILE_BYTES = 50 * 1024 * 1024;
const MAX_WORKSPACE_SCAN_FILES = 500;
const DEFAULT_MAX_CACHED_DATASETS = 256;
const MAX_INLINE_CONVERT_BYTES = 2 * 1024 * 1024;
const DEFAULT_HTTP_SESSION_TTL_MS = 15 * 60 * 1000;

function loadMcpServerVersion(): string {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../package.json');
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    if (typeof parsed.version === 'string' && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch {
    // Fallback below
  }
  return '0.1.17';
}

const MCP_SERVER_VERSION = loadMcpServerVersion();

const PROTECTED_JSON_BASENAMES = new Set([
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'jsconfig.json',
  'composer.json',
  'npm-shrinkwrap.json',
  'deno.json',
  'biome.json',
  'turbo.json',
  'nx.json',
  'lerna.json',
  'settings.json',
  'mcp.json',
  'claude_desktop_config.json',
]);

function readFileBytesZeroCopy(filePath: string): Uint8Array {
  const buf = fs.readFileSync(filePath);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function shellSingleQuote(val: string): string {
  return `'${val.replace(/'/g, `'\\''`)}'`;
}

function isDatasetAlreadyCompensated(ds: FcsDataset): boolean {
  const entry = Object.entries(ds.keywords).find(([k]) => {
    const upper = k.trim().toUpperCase();
    return upper === 'FLOWCYTO_COMPENSATED' || upper === '$FLOWCYTO_COMPENSATED';
  });
  const val = String(entry?.[1] ?? '').trim().toLowerCase();
  return val === 'true' || val === '1';
}

function matchesCompChannel(ds: FcsDataset, name: string): boolean {
  if (ds.channels.some((c) => c.name === name)) return true;
  const stripped = name.replace(/^(?:FJ)?Comp-/i, '');
  if (stripped !== name && ds.channels.some((c) => c.name === stripped)) return true;
  const trimmed = name.trim();
  if (/^\d+$/.test(trimmed)) {
    const oneBased = Number.parseInt(trimmed, 10) - 1;
    if (oneBased >= 0 && oneBased < ds.channels.length) return true;
  }
  return false;
}

function canApplyCompMatrix(ds: FcsDataset, comp: CompensationMatrix): boolean {
  if (!comp || comp.channels.length === 0) return false;
  return comp.channels.every((ch) => matchesCompChannel(ds, ch));
}

function canApplyUnmixModel(ds: FcsDataset, model: SpectralUnmixingModel): boolean {
  if (!model || model.detectors.length === 0) return false;
  return model.detectors.every((det) => ds.channels.some((c) => c.name === det));
}

function sanitizeDiagnostics(diag: PanelDiagnosticsResult): PanelDiagnosticsResult {
  return {
    ...diag,
    issues: diag.issues.map((iss) => ({
      ...iss,
      recommendation: iss.recommendation.replace(
        /flowcyto compensate --use-embedded/g,
        'flowcyto compensate <sample.fcs> --out <out.fcs>',
      ),
    })),
  };
}

function isPositiveGateOnAxis(gate: GateNode, axis: 'x' | 'y'): boolean {
  if (gate.type === 'boolean') return false;
  if (gate.type === 'quadrant') {
    return axis === 'x'
      ? gate.region === 'Q2' || gate.region === 'Q3'
      : gate.region === 'Q1' || gate.region === 'Q2';
  }
  if (gate.type === 'rectangle') {
    return axis === 'x'
      ? !(gate.xMin <= 0 && gate.xMax < 0.99)
      : !(gate.yMin <= 0 && gate.yMax < 0.99);
  }
  if (gate.type === 'range') {
    return axis === 'x' ? !(gate.min <= 0 && gate.max < 0.99) : false;
  }
  return true;
}

const SUMMARY_ONLY_MIN_K_ANONYMITY = 5;

function redactPopulationStatsForSummaryOnly(
  stats: readonly PopulationStats[],
  numericPlaceholder: null | number = null,
): Array<Record<string, unknown>> {
  return stats.map((row) => {
    if (row.count > 0 && row.count < SUMMARY_ONLY_MIN_K_ANONYMITY) {
      const redactedChannels: Record<string, unknown> = {};
      for (const [chName, chStats] of Object.entries(row.channels)) {
        redactedChannels[chName] = {
          ...chStats,
          mean: numericPlaceholder,
          median: numericPlaceholder,
          gMFI: numericPlaceholder,
          sd: numericPlaceholder,
          rSD: numericPlaceholder,
          cv: numericPlaceholder,
          rCV: numericPlaceholder,
        };
      }
      return {
        ...row,
        channels: redactedChannels,
        kAnonymitySuppressed: true,
      };
    }
    return row as unknown as Record<string, unknown>;
  });
}

function inferFmoChannel(fmoDs: FcsDataset, refDs: FcsDataset): string | undefined {
  const stem = fmoDs.sampleName.replace(/\.(fcs|lmd)$/i, '');
  const tryTokens = (segment: string): string | undefined => {
    const parts = segment.split(/[-_/\s]+/).filter((p) => p.length > 0 && p.toLowerCase() !== 'fmo');
    // Try hyphenated marker/fluorophore pairs first (e.g. PD-1, HLA-DR, PE-Cy7, BV605-A)
    for (let i = 0; i < parts.length - 1; i++) {
      const pair = `${parts[i]}-${parts[i + 1]}`;
      const idx = resolveChannelIndex(refDs, pair);
      if (idx >= 0 && !refDs.channels[idx].isScatterOrTime) {
        return refDs.channels[idx].name;
      }
    }
    for (const part of parts) {
      const idx = resolveChannelIndex(refDs, part);
      if (idx >= 0 && !refDs.channels[idx].isScatterOrTime) {
        return refDs.channels[idx].name;
      }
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
}

function readPngDimensions(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
  }
  return { width: 512, height: 512 };
}

/**
 * Publish a Notion report with automatic Database property schema detection
 * (prevents HTTP 400 when a user's Notion database omits optional ELN columns
 * or uses a custom title property name) plus 30s timeout and redirect rejection.
 */
async function publishReportToNotionSmart(
  reportInput: NotionReportInput,
  options: NotionPublishOptions,
): Promise<NotionPublishResult> {
  const baseFetch = options.fetchImpl ?? globalThis.fetch;
  if (typeof baseFetch !== 'function') {
    throw new Error('Global fetch() is unavailable in this runtime');
  }
  const apiBase = (options.apiBaseUrl ?? 'https://api.notion.com').replace(/\/+$/, '');
  const token = options.token.trim();

  const hardenedFetch = (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const mergedInit: RequestInit = {
      ...init,
      redirect: init?.redirect ?? 'error',
      signal: init?.signal ?? (typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(30_000) : undefined),
    };
    return baseFetch(input, mergedInit);
  };

  let dbTitleProp: string | undefined;
  let dbSchemaTypes: Record<string, string> | undefined;
  if (options.databaseId && options.databaseId.trim().length > 0 && token) {
    try {
      const dbId = validateNotionId(options.databaseId);
      const dbRes = await hardenedFetch(`${apiBase}/v1/databases/${encodeURIComponent(dbId)}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          'Notion-Version': '2022-06-28',
        },
      });
      if (dbRes.ok) {
        const dbJson = (await dbRes.json().catch(() => null)) as {
          properties?: Record<string, { type?: string }>;
        } | null;
        if (dbJson && dbJson.properties && typeof dbJson.properties === 'object') {
          const types: Record<string, string> = {};
          for (const [propName, def] of Object.entries(dbJson.properties)) {
            if (def && typeof def === 'object' && typeof def.type === 'string') {
              types[propName] = def.type;
              if (def.type === 'title' && !dbTitleProp) {
                dbTitleProp = propName;
              }
            }
          }
          if (Object.keys(types).length > 0) {
            dbSchemaTypes = types;
          }
        }
      }
    } catch {
      // Proceed cleanly with fallback handling on POST /v1/pages
    }
  }

  const schemaAwareFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const isDbPagePost =
      Boolean(options.databaseId) &&
      url.endsWith('/v1/pages') &&
      (init?.method ?? 'GET').toUpperCase() === 'POST' &&
      typeof init?.body === 'string';

    if (isDbPagePost && dbSchemaTypes) {
      try {
        const bodyObj = JSON.parse(init!.body as string) as {
          properties?: Record<string, Record<string, unknown>>;
          [key: string]: unknown;
        };
        if (bodyObj.properties && typeof bodyObj.properties === 'object') {
          const titleKey = dbTitleProp ?? 'Name';
          const originalTitle =
            bodyObj.properties[titleKey] ??
            bodyObj.properties.Name ??
            bodyObj.properties.title;
          const filtered: Record<string, unknown> = {};
          if (originalTitle) {
            filtered[titleKey] = originalTitle;
          }
          for (const [propName, propVal] of Object.entries(bodyObj.properties)) {
            if (propName === titleKey || propName === 'Name') continue;
            const expectedType = dbSchemaTypes[propName];
            if (
              expectedType &&
              propVal &&
              typeof propVal === 'object' &&
              Object.prototype.hasOwnProperty.call(propVal, expectedType)
            ) {
              filtered[propName] = propVal;
            }
          }
          bodyObj.properties = filtered as Record<string, Record<string, unknown>>;
          return hardenedFetch(input, { ...init, body: JSON.stringify(bodyObj) });
        }
      } catch {
        // Fall through to normal request
      }
    }

    const res = await hardenedFetch(input, init);
    if (isDbPagePost && !dbSchemaTypes && res.status === 400) {
      const errBody = await res.clone().text().catch(() => '');
      if (/is not a property that exists/i.test(errBody)) {
        try {
          const bodyObj = JSON.parse(init!.body as string) as {
            properties?: Record<string, unknown>;
            [key: string]: unknown;
          };
          const titleKey = dbTitleProp ?? 'Name';
          const titleVal = bodyObj.properties?.[titleKey] ?? bodyObj.properties?.Name;
          if (titleVal) {
            bodyObj.properties = { [titleKey]: titleVal };
            return hardenedFetch(input, { ...init, body: JSON.stringify(bodyObj) });
          }
        } catch {
          // Return original response
        }
      }
    }
    return res;
  }) as unknown as typeof fetch;

  return publishReportToNotion(reportInput, {
    ...options,
    propertyMap: dbTitleProp ? { ...options.propertyMap, title: dbTitleProp } : options.propertyMap,
    fetchImpl: schemaAwareFetch,
  });
}

const ALLOWED_PLOT_OUT_EXTS = new Set(['.svg', '.pdf', '.png', '.txt']);
const CONVERT_TARGET_ALLOWED_EXTS: Record<string, readonly string[]> = {
  csv: ['.csv'],
  tsv: ['.tsv'],
  prism: ['.pzfx'],
  fcs: ['.fcs'],
  fcs31: ['.fcs'],
  lmd: ['.lmd'],
  acs: ['.acs'],
  wsp: ['.wsp'],
  gatingml: ['.xml', '.gml'],
  r: ['.r'],
  'r-script': ['.r'],
  python: ['.py'],
};
const ALLOWED_MIGRATE_IN_EXTS = new Set([
  '.wsp',
  '.xml',
  '.gatingml',
  '.mtx',
  '.csv',
  '.tsv',
  '.txt',
  '.json',
  '.acs',
  '.xit',
  '.xitm',
  '.xitc',
]);

function assertNoDotPrefixedSegments(relPath: string): string[] {
  const segments = relPath.split(/[\\/]/).filter(Boolean);
  if (segments.length === 0 || segments.some((seg) => seg.startsWith('.'))) {
    throw new SecurityError(
      `Refusing to write to hidden or dot-prefixed path: "${relPath}"`,
      403,
    );
  }
  return segments;
}

function assertSafeOutputTarget(
  toolName: 'plot' | 'convert',
  relOut: string,
  convertOrPlotTarget?: string,
): void {
  assertNoDotPrefixedSegments(relOut);
  const lower = relOut.toLowerCase();
  const ext = path.extname(lower);
  if (toolName === 'plot') {
    if (convertOrPlotTarget === 'osi-handoff-v2' && (ext === '' || ext === '.json' || ext === '.svg')) {
      return;
    }
    if (!ALLOWED_PLOT_OUT_EXTS.has(ext)) {
      throw new SecurityError(
        `Disallowed plot output extension "${ext || '(none)'}"; allowed: .svg, .pdf, .png, .txt`,
        400,
      );
    }
    return;
  }
  const convertTarget = convertOrPlotTarget;
  if (convertTarget === 'anndata') {
    if (ext !== '') {
      throw new SecurityError(
        `Convert target "anndata" requires an extensionless directory path, got "${relOut}"`,
        400,
      );
    }
    return;
  }
  const allowedExts = convertTarget ? CONVERT_TARGET_ALLOWED_EXTS[convertTarget] : undefined;
  if (!allowedExts) {
    throw new SecurityError(
      `Unsupported convert target "${convertTarget ?? '(none)'}" for outPath "${relOut}"`,
      400,
    );
  }
  if (!allowedExts.includes(ext)) {
    throw new SecurityError(
      `Disallowed convert output extension "${ext || '(none)'}" for target "${convertTarget}"; allowed: ${allowedExts.join(', ')}`,
      400,
    );
  }
}

function assertFileSizeWithin(safePath: string, maxBytes: number, label: string): void {
  const st = fs.statSync(safePath);
  if (!st.isFile()) {
    throw new SecurityError(`Expected a regular file for ${label}`, 400);
  }
  if (st.size > maxBytes) {
    throw new SecurityError(
      `${label} exceeds maximum allowed size (${st.size} > ${maxBytes} bytes)`,
      413,
    );
  }
}

function writeFileAtomic(targetPath: string, data: string | Uint8Array): number {
  const parentDir = path.dirname(targetPath);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const parentStat = fs.lstatSync(parentDir);
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new SecurityError(
      `SYMLINK_REFUSED: Refusing to write inside symlink or non-directory "${parentDir}"`,
      400,
    );
  }
  try {
    const existing = fs.lstatSync(targetPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new SecurityError(
        `SYMLINK_REFUSED: Refusing to overwrite symlink or non-regular file "${targetPath}"`,
        400,
      );
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  const tmpPath = path.join(
    parentDir,
    `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  const oNoFollow =
    typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const flags =
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | oNoFollow;
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
  let fd = -1;
  try {
    fd = fs.openSync(tmpPath, flags, 0o600);
    if (process.platform !== 'win32') {
      fs.fchmodSync(fd, 0o600);
    }
    fs.writeSync(fd, buf, 0, buf.byteLength, 0);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = -1;
    fs.renameSync(tmpPath, targetPath);
    return buf.byteLength;
  } catch (err) {
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export class FlowCytoMcpEngine {
  readonly workspaceRoot: string;
  readonly context: CytoToolContext;
  readonly wsBridge?: WsBridgeBroadcaster;
  readonly notionFetch?: typeof fetch;
  readonly maxCachedDatasets: number;
  readonly privacyTier: PrivacyTier;
  readonly allowCloudPublish: boolean;
  private readonly samplePaths = new Map<string, string>();
  /** Persistent disk path index preserved across single-sample LRU eviction for transparent on-demand reload. */
  private readonly allKnownSamplePaths = new Map<string, string>();
  /** Synthetic `--demo` starter sample IDs, isolated/cleared when real user samples are loaded (P0-FC-1). */
  private readonly demoSampleIds = new Set<string>();
  /** Cohort sample IDs loaded via `load_folder` so multi-folder loads refuse LRU eviction (P0-FC-1). */
  private readonly cohortPinnedSampleIds = new Set<string>();
  /** Workspace samples evicted during `load_workspace` when workspace exceeds `maxCachedDatasets` (P0-FC-1). */
  private readonly evictedWorkspaceSampleIds = new Set<string>();
  /** Per-call working set of dataset keys protected against mid-call LRU self-eviction. */
  private activeCallProtectedKeys: Set<string> | null = null;
  private accessCounter = 0;
  private readonly datasetAccessOrder = new Map<string, number>();
  private readonly compensatedCache = new WeakMap<
    FcsDataset,
    { compKey: string; dataset: FcsDataset }
  >();
  private readonly unmixedCache = new WeakMap<
    FcsDataset,
    { modelKey: string; dataset: FcsDataset }
  >();
  /** Maps derived (pre-compensated / pre-unmixed) datasets reloaded from workspace back to their raw source FcsDataset. */
  private readonly derivedRawDatasets = new WeakMap<FcsDataset, FcsDataset>();
  /** Deterministic session-scoped pseudonyms (`Donor_1`, `Donor_2`, ...) for `summary_only` redaction. */
  private readonly summaryDonorPseudonyms = new Map<string, string>();
  private connectedClient: {
    clientId: string;
    clientName: string;
    displayName: string;
    clientVersion?: string;
  } | null = null;

  constructor(options: McpServerOptions = {}) {
    this.workspaceRoot = validateSafeWorkspaceRoot(options.workspaceRoot ?? process.cwd(), {
      allowUnsafeWorkspaceRoot: options.allowUnsafeWorkspaceRoot,
    });
    this.wsBridge = options.wsBridge;
    this.notionFetch = options.notionFetch;
    this.maxCachedDatasets = Math.max(
      1,
      Math.floor(options.maxCachedDatasets ?? DEFAULT_MAX_CACHED_DATASETS),
    );
    this.privacyTier = options.privacyTier ?? 'summary_only';
    this.allowCloudPublish = options.allowCloudPublish === true;
    this.context = {
      datasets: new Map<string, FcsDataset>(),
      workspace: createEmptyWorkspace('FlowCyto MCP Session'),
    };

    // P0-FC-2: Never preload synthetic starter fixtures unless explicitly opted in (preloadStarterFixture: true).
    const shouldPreload = options.preloadStarterFixture === true;

    if (shouldPreload) {
      let healthy: FcsDataset;
      let stim: FcsDataset;
      let fmo: FcsDataset;
      if (
        options.preloadedStarterDatasets?.has('PBMC_Healthy_Donor1.fcs') &&
        options.preloadedStarterDatasets?.has('PBMC_Stimulated_Donor1.fcs') &&
        options.preloadedStarterDatasets?.has('FMO_CCR7_BV605.fcs')
      ) {
        healthy = options.preloadedStarterDatasets.get('PBMC_Healthy_Donor1.fcs')!;
        stim = options.preloadedStarterDatasets.get('PBMC_Stimulated_Donor1.fcs')!;
        fmo = options.preloadedStarterDatasets.get('FMO_CCR7_BV605.fcs')!;
      } else {
        const pbmc = generatePbmcStarterBundle(1500);
        healthy = parseFcs(pbmc.files['PBMC_Healthy_Donor1.fcs']);
        stim = parseFcs(pbmc.files['PBMC_Stimulated_Donor1.fcs']);
        fmo = parseFcs(pbmc.files['FMO_CCR7_BV605.fcs']);
      }
      const demoIds = [
        'PBMC_Healthy_Donor1.fcs',
        'PBMC_Stimulated_Donor1.fcs',
        'FMO_CCR7_BV605.fcs',
      ] as const;
      for (const id of demoIds) this.demoSampleIds.add(id);
      this.context.datasets.set('PBMC_Healthy_Donor1.fcs', healthy);
      this.context.datasets.set('PBMC_Stimulated_Donor1.fcs', stim);
      this.context.datasets.set('FMO_CCR7_BV605.fcs', fmo);
      this.context.activeSampleId = 'PBMC_Healthy_Donor1.fcs';
      this.context.workspace.samples = [
        {
          id: 'PBMC_Healthy_Donor1.fcs',
          name: 'PBMC_Healthy_Donor1.fcs',
          groupId: 'all_samples',
          modality: healthy.modality,
          role: 'sample',
          eventCount: healthy.eventCount,
        },
        {
          id: 'PBMC_Stimulated_Donor1.fcs',
          name: 'PBMC_Stimulated_Donor1.fcs',
          groupId: 'all_samples',
          modality: stim.modality,
          role: 'sample',
          eventCount: stim.eventCount,
        },
        {
          id: 'FMO_CCR7_BV605.fcs',
          name: 'FMO_CCR7_BV605.fcs',
          groupId: 'all_samples',
          modality: fmo.modality,
          role: 'fmo',
          eventCount: fmo.eventCount,
        },
      ];
      this.enforceDatasetCacheLimit();
    }
  }

  /** Purge synthetic `--demo` fixtures before loading real user cytometry files so they never pool together (P0-FC-1). */
  private purgeDemoFixturesIfPresent(): void {
    if (this.demoSampleIds.size === 0) return;
    for (const demoId of this.demoSampleIds) {
      this.context.datasets.delete(demoId);
      this.datasetAccessOrder.delete(demoId);
      this.samplePaths.delete(demoId);
      this.allKnownSamplePaths.delete(demoId);
      if (this.context.activeSampleId === demoId) {
        this.context.activeSampleId = undefined;
      }
    }
    this.context.workspace.samples = this.context.workspace.samples.filter(
      (s) => !this.demoSampleIds.has(s.id),
    );
    this.demoSampleIds.clear();
  }

  private touchDataset(key: string): void {
    if (!this.context.datasets.has(key)) return;
    this.datasetAccessOrder.set(key, ++this.accessCounter);
  }

  private protectCallKey(keyOrName: string | undefined): void {
    if (!keyOrName || !this.activeCallProtectedKeys) return;
    if (this.context.datasets.has(keyOrName)) {
      this.activeCallProtectedKeys.add(keyOrName);
      return;
    }
    const matches: string[] = [];
    for (const [k, candidate] of this.context.datasets.entries()) {
      if (candidate.sampleName === keyOrName) {
        matches.push(k);
      }
    }
    if (matches.length === 1) {
      this.activeCallProtectedKeys.add(matches[0]);
    }
  }

  private enforceDatasetCacheLimit(
    trackEvictedInto?: Set<string>,
    protectedKeys?: string | ReadonlySet<string>,
  ): void {
    const isProtected = (k: string): boolean => {
      if (typeof protectedKeys === 'string' && k === protectedKeys) return true;
      if (protectedKeys && typeof protectedKeys !== 'string' && protectedKeys.has(k)) return true;
      if (this.activeCallProtectedKeys?.has(k)) return true;
      return false;
    };

    while (this.context.datasets.size > this.maxCachedDatasets) {
      let evictKey: string | undefined;
      let lowestSeq = Infinity;

      // 1. Prefer evicting unpinned non-active transient datasets that are NOT in the current call's working set.
      for (const k of this.context.datasets.keys()) {
        if (
          isProtected(k) ||
          k === this.context.activeSampleId ||
          this.cohortPinnedSampleIds.has(k)
        ) {
          continue;
        }
        const seq = this.datasetAccessOrder.get(k) ?? 0;
        if (seq < lowestSeq) {
          lowestSeq = seq;
          evictKey = k;
        }
      }

      // 2. Next prefer evicting an unpinned activeSampleId (if not part of the active call's working set)
      //    before touching pinned cohort entries.
      if (
        evictKey === undefined &&
        this.context.activeSampleId !== undefined &&
        !isProtected(this.context.activeSampleId) &&
        this.context.datasets.has(this.context.activeSampleId) &&
        !this.cohortPinnedSampleIds.has(this.context.activeSampleId)
      ) {
        evictKey = this.context.activeSampleId;
      }

      // 3. Fallback: evict oldest non-protected pinned entry (preferring non-active first) AND record it in
      //    evictedWorkspaceSampleIds so future implicit cohort tools fail closed instead of analyzing N - k samples.
      if (evictKey === undefined) {
        lowestSeq = Infinity;
        for (const k of this.context.datasets.keys()) {
          if (isProtected(k) || k === this.context.activeSampleId) continue;
          const seq = this.datasetAccessOrder.get(k) ?? 0;
          if (seq < lowestSeq) {
            lowestSeq = seq;
            evictKey = k;
          }
        }
      }

      // 4. Evict activeSampleId (even if pinned) when not part of the active call's working set.
      if (
        evictKey === undefined &&
        this.context.activeSampleId !== undefined &&
        !isProtected(this.context.activeSampleId) &&
        this.context.datasets.has(this.context.activeSampleId)
      ) {
        evictKey = this.context.activeSampleId;
      }

      // 5. Last resort if all entries were marked protected (prevented by assertCohortFitsCap preflight).
      if (evictKey === undefined) {
        for (const k of this.context.datasets.keys()) {
          if (!(typeof protectedKeys === 'string' && k === protectedKeys)) {
            evictKey = k;
            break;
          }
        }
      }
      if (evictKey === undefined) {
        evictKey = this.context.datasets.keys().next().value;
      }
      if (evictKey === undefined) break;

      const wasCohortPinned = this.cohortPinnedSampleIds.has(evictKey);
      this.context.datasets.delete(evictKey);
      this.datasetAccessOrder.delete(evictKey);
      this.samplePaths.delete(evictKey);
      this.cohortPinnedSampleIds.delete(evictKey);
      if (wasCohortPinned) {
        this.evictedWorkspaceSampleIds.add(evictKey);
      }
      trackEvictedInto?.add(evictKey);
    }
  }

  private persistOsiVaultHandoffDir(
    baseAbsDir: string,
    envelope: { handoffId: string; fileName: string },
    envelopeCanonicalJson: string,
    payloadBytes: Uint8Array,
  ): { bundleRelDir: string; bytes: number } {
    const handoffDir = path.join(baseAbsDir, envelope.handoffId);
    const payloadDir = path.join(handoffDir, 'payload');
    const receiptsDir = path.join(handoffDir, 'receipts');
    for (const dir of [baseAbsDir, handoffDir, payloadDir, receiptsDir]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new SecurityError(`SYMLINK_REFUSED: Refusing to write handoff bundle inside symlink "${dir}"`, 400);
      }
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(dir, 0o700);
        } catch {
          // ignore on restricted filesystems
        }
      }
    }
    let totalBytes = 0;
    totalBytes += writeFileAtomic(path.join(handoffDir, 'envelope.json'), envelopeCanonicalJson);
    totalBytes += writeFileAtomic(path.join(payloadDir, envelope.fileName), payloadBytes);
    return {
      bundleRelDir: this.toRelativePath(handoffDir),
      bytes: totalBytes,
    };
  }

  private persistArtifactFile(
    bytes: Uint8Array,
    prefix: string,
    ext: string,
  ): { outPath: string; sha256: string } {
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const relOut = `.flowcyto-artifacts/${prefix}-${sha256.slice(0, 16)}${ext}`;
    const absOut = path.resolve(this.canonicalRoot(), relOut);
    writeFileAtomic(absOut, bytes);
    return { outPath: relOut, sha256 };
  }

  private assertCohortFitsCap(requestedCount: number, toolName: string): void {
    if (requestedCount > this.maxCachedDatasets) {
      throw new Error(
        `SAMPLE_CACHE_LIMIT_EXCEEDED (DATASET_CAP_EXCEEDED): ${toolName} requires ${requestedCount} cached sample(s), exceeding maxCachedDatasets=${this.maxCachedDatasets} (currently_loaded=${this.context.datasets.size}, count_requested=${requestedCount}, count_processed=0). Refusing silent LRU eviction; raise maxCachedDatasets or analyze smaller cohorts.`,
      );
    }
  }

  private putDataset(
    key: string,
    ds: FcsDataset,
    relPath?: string,
    trackEvictedInto?: Set<string>,
  ): void {
    this.context.datasets.set(key, ds);
    this.datasetAccessOrder.set(key, ++this.accessCounter);
    this.evictedWorkspaceSampleIds.delete(key);
    this.activeCallProtectedKeys?.add(key);
    if (relPath !== undefined) {
      this.samplePaths.set(key, relPath);
      this.allKnownSamplePaths.set(key, relPath);
    }
    this.enforceDatasetCacheLimit(trackEvictedInto, key);
  }

  private findSampleRef(ds: FcsDataset, sampleKey?: string) {
    return resolveWorkspaceSampleGates(this.context.workspace, ds, sampleKey).sampleRef;
  }

  private selectCompMatrixForDataset(
    ds: FcsDataset,
    sampleKey?: string,
  ): CompensationMatrix | undefined {
    const sampleRef = this.findSampleRef(ds, sampleKey);
    if (sampleRef?.compensationId) {
      const bound = this.context.workspace.compensationMatrices.find(
        (m) => m.id === sampleRef.compensationId,
      );
      if (bound && canApplyCompMatrix(ds, bound)) return bound;
    }
    if (sampleRef?.groupId) {
      const grp = this.context.workspace.groups.find((g) => g.id === sampleRef.groupId);
      const grpName = grp?.name.trim().toLowerCase() ?? '';
      if (grpName && grpName !== 'all samples') {
        const byGroup = this.context.workspace.compensationMatrices.find(
          (m) =>
            canApplyCompMatrix(ds, m) &&
            (m.name.toLowerCase().includes(grpName) || m.id.toLowerCase().includes(grpName)),
        );
        if (byGroup) return byGroup;
      }
    }
    const mats = this.context.workspace.compensationMatrices;
    for (let i = mats.length - 1; i >= 0; i--) {
      if (canApplyCompMatrix(ds, mats[i])) return mats[i];
    }
    return undefined;
  }

  private selectUnmixModelForDataset(
    ds: FcsDataset,
    sampleKey?: string,
  ): SpectralUnmixingModel | undefined {
    const sampleRef = this.findSampleRef(ds, sampleKey);
    if (sampleRef?.unmixingId) {
      const bound = this.context.workspace.unmixingModels.find(
        (m) => m.id === sampleRef.unmixingId,
      );
      if (bound && canApplyUnmixModel(ds, bound)) return bound;
    }
    const models = this.context.workspace.unmixingModels;
    for (let i = models.length - 1; i >= 0; i--) {
      if (canApplyUnmixModel(ds, models[i])) return models[i];
    }
    return undefined;
  }

  /**
   * Return a dataset consistently unmixed or compensated ONCE using per-sample workspace
   * models/matrices (never double-compensating datasets already marked FLOWCYTO_COMPENSATED,
   * never dropping compensation on spectral-classified files with explicit matrices, and
   * never reverting panel A when panel B is compensated).
   */
  private getEvaluatedDataset(
    ds: FcsDataset,
    sampleKey?: string,
  ): {
    dataset: FcsDataset;
    compensated: boolean;
    compMatrix?: CompensationMatrix;
    unmixed: boolean;
    unmixingModel?: SpectralUnmixingModel;
  } {
    // Batch normalization runs last; correcting its output again would undo the alignment
    if (ds.keywords.FLOWCYTO_BATCH_NORMALIZED) {
      return { dataset: ds, compensated: isDatasetAlreadyCompensated(ds), unmixed: false };
    }
    const unmixModel = this.selectUnmixModelForDataset(ds, sampleKey);
    if (unmixModel) {
      const alreadyUnmixed = /^(true|1)$/i.test(
        String(ds.keywords.FLOWCYTO_UNMIXED ?? ds.keywords.$FLOWCYTO_UNMIXED ?? '').trim(),
      );
      if (alreadyUnmixed) {
        return {
          dataset: ds,
          compensated: false,
          unmixed: true,
          unmixingModel: unmixModel,
        };
      }
      const modelKey = sha256Hex(
        canonicalJsonStringify({
          id: unmixModel.id,
          method: unmixModel.method,
          detectors: unmixModel.detectors,
          endmembers: unmixModel.endmembers,
          includeAutofluorescence: Boolean(unmixModel.includeAutofluorescence),
          signatures: unmixModel.signatures,
          autofluorescenceSignature: unmixModel.autofluorescenceSignature ?? null,
        }),
      );
      const cached = this.unmixedCache.get(ds);
      if (cached && cached.modelKey === modelKey) {
        return {
          dataset: cached.dataset,
          compensated: false,
          unmixed: true,
          unmixingModel: unmixModel,
        };
      }
      const unmixedDs = unmixSpectral(ds, unmixModel).dataset;
      this.unmixedCache.set(ds, { modelKey, dataset: unmixedDs });
      return {
        dataset: unmixedDs,
        compensated: false,
        unmixed: true,
        unmixingModel: unmixModel,
      };
    }

    const comp = this.selectCompMatrixForDataset(ds, sampleKey);
    if (isDatasetAlreadyCompensated(ds)) {
      return { dataset: ds, compensated: true, compMatrix: comp, unmixed: false };
    }
    if (comp) {
      const compKey = sha256Hex(
        canonicalJsonStringify({
          id: comp.id,
          channels: comp.channels,
          spillover: comp.spillover,
          inverse: comp.inverse,
          regularized: Boolean(comp.regularized),
        }),
      );
      const cached = this.compensatedCache.get(ds);
      if (cached && cached.compKey === compKey) {
        return { dataset: cached.dataset, compensated: true, compMatrix: comp, unmixed: false };
      }
      const compensatedDs = applyCompensation(ds, comp);
      this.compensatedCache.set(ds, { compKey, dataset: compensatedDs });
      return { dataset: compensatedDs, compensated: true, compMatrix: comp, unmixed: false };
    }
    return { dataset: ds, compensated: false, unmixed: false };
  }

  private resolveSampleGatesForKey(
    rawDs: FcsDataset,
    sampleKey: string,
  ): ReturnType<typeof resolveWorkspaceSampleGates> {
    const first = resolveWorkspaceSampleGates(this.context.workspace, rawDs, sampleKey);
    if (first.sampleRef || first.usingSampleGates) return first;
    const relPath = this.samplePaths.get(sampleKey);
    if (relPath && relPath !== sampleKey) {
      const byPath = resolveWorkspaceSampleGates(this.context.workspace, rawDs, relPath);
      if (byPath.sampleRef || byPath.usingSampleGates) return byPath;
    }
    return first;
  }

  private buildCompensatedContext(): CytoToolContext {
    const datasets = new Map<string, FcsDataset>();
    for (const [k, ds] of this.context.datasets.entries()) {
      datasets.set(k, this.getEvaluatedDataset(ds, k).dataset);
    }
    return {
      datasets,
      workspace: this.context.workspace,
      activeSampleId: this.context.activeSampleId,
    };
  }

  private pseudonymizeDonorForSummaryOnly(donor: string): string {
    const trimmed = donor.trim();
    if (!trimmed) return donor;
    const existing = this.summaryDonorPseudonyms.get(trimmed);
    if (existing) return existing;
    const alias = `Donor_${this.summaryDonorPseudonyms.size + 1}`;
    this.summaryDonorPseudonyms.set(trimmed, alias);
    return alias;
  }

  private scrubSummaryOnlyDonorsInWarnings(
    warnings: unknown,
    rawDonors: Iterable<string>,
  ): unknown {
    if (!Array.isArray(warnings)) return warnings;
    const replacements: Array<[string, string]> = [];
    const seen = new Set<string>();
    for (const d of rawDonors) {
      const trimmed = d.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      replacements.push([trimmed, this.pseudonymizeDonorForSummaryOnly(trimmed)]);
    }
    for (const [raw, alias] of this.summaryDonorPseudonyms.entries()) {
      if (!seen.has(raw)) {
        seen.add(raw);
        replacements.push([raw, alias]);
      }
    }
    if (replacements.length === 0) return warnings;
    replacements.sort((a, b) => b[0].length - a[0].length);
    return warnings.map((w) => {
      if (typeof w !== 'string') return w;
      let out = w;
      for (const [raw, alias] of replacements) {
        if (out.includes(raw)) out = out.replaceAll(raw, alias);
      }
      return out;
    });
  }

  private getSafeSampleName(ds: FcsDataset, fallbackKey?: string): string {
    if (this.privacyTier !== 'summary_only') return ds.sampleName;
    const name = ds.sampleName.trim();
    const kw = ds.keywords ?? {};
    const sensitiveVals = new Set<string>();
    for (const [k, v] of Object.entries(kw)) {
      if (SENSITIVE_FCS_KEYWORD_RE.test(k) && typeof v === 'string' && v.trim().length > 0) {
        sensitiveVals.add(v.trim());
      }
    }
    const smno = typeof kw.$SMNO === 'string' ? kw.$SMNO.trim() : '';
    const fil = typeof kw.$FIL === 'string' ? kw.$FIL.trim() : '';
    const leakedFromSensitive =
      sensitiveVals.has(name) ||
      (!fil && smno.length > 0 && name.includes(smno));
    if (!leakedFromSensitive) return ds.sampleName;
    if (fallbackKey) {
      const base = path.basename(fallbackKey);
      if (base && !sensitiveVals.has(base) && (!smno || !base.includes(smno))) {
        return base;
      }
    }
    return '[REDACTED_SUMMARY_ONLY]';
  }

  private redactSampleMetadataForSummaryOnly(
    metadata: readonly SampleMetadataRow[] | undefined,
  ): SampleMetadataRow[] | undefined {
    if (!metadata) return undefined;
    return metadata.map((m) => ({
      ...m,
      ...(m.donor ? { donor: this.pseudonymizeDonorForSummaryOnly(m.donor) } : {}),
    }));
  }

  private redactWorkspaceForSummaryOnly(ws: FlowCytoWorkspace): FlowCytoWorkspace {
    return {
      ...ws,
      ...(ws.description ? { description: '[REDACTED_SUMMARY_ONLY]' } : {}),
      samples: ws.samples.map((s) => {
        const ds = this.context.datasets.get(s.id);
        const safeName = ds ? this.getSafeSampleName(ds, s.id) : s.name;
        return {
          ...s,
          name: safeName,
          ...(s.filePath ? { filePath: path.basename(s.filePath) } : {}),
        };
      }),
      ...(ws.sampleMetadata
        ? { sampleMetadata: this.redactSampleMetadataForSummaryOnly(ws.sampleMetadata) }
        : {}),
    };
  }

  /** Normalize compensated/unmixed data, then copy the outputs from that temporary context into the session. */
  private executeBatchNormalize(args: Record<string, unknown>): unknown {
    const inPlace = Boolean(args.inPlace);
    const requestedTargetIds = Array.isArray(args.sampleIds)
      ? [...new Set(args.sampleIds.filter((s): s is string => typeof s === 'string' && s.length > 0))]
      : args.sampleBatchMap && typeof args.sampleBatchMap === 'object' && !Array.isArray(args.sampleBatchMap)
        ? Object.keys(args.sampleBatchMap as Record<string, unknown>)
        : [];
    if (!inPlace && requestedTargetIds.length > 0) {
      const netNewOutputs = requestedTargetIds.filter(
        (id) => !this.context.datasets.has(`${id}_norm`),
      ).length;
      this.assertCohortFitsCap(this.context.datasets.size + netNewOutputs, 'batch_normalize');
    }

    const evalCtx = this.buildCompensatedContext();
    const result = executeCytoTool('batch_normalize', args, evalCtx) as {
      normalizedSamples: Array<{ outputSampleId: string }>;
      warnings: string[];
    };
    const outputIds = result.normalizedSamples.map((s) => s.outputSampleId);
    if (outputIds.length === 0) return result;

    if (!inPlace) {
      const netNew = outputIds.filter((id) => !this.context.datasets.has(id)).length;
      this.assertCohortFitsCap(this.context.datasets.size + netNew, 'batch_normalize');
    }
    if (this.activeCallProtectedKeys) {
      for (const id of outputIds) this.activeCallProtectedKeys.add(id);
    }

    for (const id of outputIds) {
      this.putDataset(id, evalCtx.datasets.get(id)!);
      this.cohortPinnedSampleIds.add(id);
    }
    result.warnings.push(
      'Normalized events exist only in this session. The workspace saves the model, not the events: after load_workspace, run batch_normalize again.',
    );
    return result;
  }

  private canonicalRoot(): string {
    return resolveCanonicalPath(this.workspaceRoot);
  }

  private toRelativePath(safeAbsPath: string): string {
    return path.relative(this.canonicalRoot(), safeAbsPath).replace(/\\/g, '/');
  }

  private loadFileIntoContext(userPath: string, options: { setActive?: boolean } = {}): string {
    const safePath = resolveSafeWorkspacePath(this.workspaceRoot, userPath);
    if (!/\.(fcs|lmd)$/i.test(safePath)) {
      throw new SecurityError(
        `Unsupported cytometry file extension for "${path.basename(safePath)}"; expected .fcs or .lmd`,
        400,
      );
    }
    assertFileSizeWithin(safePath, MAX_FCS_FILE_BYTES, 'FCS/LMD dataset');
    const bytes = readFileBytesZeroCopy(safePath);
    const ds = safePath.toLowerCase().endsWith('.lmd') ? parseLmd(bytes).primary : parseFcs(bytes);
    // P0-FC-1: Purge synthetic --demo fixtures before inserting real user cytometry data
    this.purgeDemoFixturesIfPresent();
    const base = path.basename(safePath);
    const relPath = this.toRelativePath(safePath);
    const existingRel = this.samplePaths.get(base);
    const key =
      existingRel === relPath || (existingRel === undefined && !this.context.datasets.has(base))
        ? base
        : relPath;
    if (options.setActive !== false) {
      this.context.activeSampleId = key;
    }
    this.putDataset(key, ds, relPath);
    // A workspace saved by Studio lists this file under its own ID. A second entry would make Studio ask for
    // a second copy of the file.
    const listed = this.context.workspace.samples.some(
      (s) => s.id === key || this.allKnownSamplePaths.get(s.id) === relPath,
    );
    if (!listed) {
      this.context.workspace.samples.push({
        id: key,
        name: ds.sampleName,
        filePath: relPath,
        groupId: 'all_samples',
        modality: ds.modality,
        eventCount: ds.eventCount,
      });
    }
    this.emitWs('sample:load', {
      sampleId: key,
      sampleName: ds.sampleName,
      samplePath: safePath,
      relativePath: relPath,
      eventCount: ds.eventCount,
      modality: ds.modality,
      channels: ds.channels.map((c) => ({ name: c.name, stain: c.stain })),
    });
    return key;
  }

  private maybeAutoLoadSampleRef(val: string, options: { setActive?: boolean } = {}): string {
    if (this.context.datasets.has(val)) {
      this.touchDataset(val);
      this.protectCallKey(val);
      return val;
    }
    const knownRelPath = this.allKnownSamplePaths.get(val);
    if (knownRelPath) {
      const reloadedKey = this.loadFileIntoContext(knownRelPath, options);
      this.protectCallKey(reloadedKey);
      return reloadedKey;
    }
    if (val.includes('/') || val.includes('\\') || val.includes('..')) {
      const loadedKey = this.loadFileIntoContext(val, options);
      this.protectCallKey(loadedKey);
      return loadedKey;
    }
    // Also auto-load bare filenames (e.g. "unstained.fcs") if present inside workspaceRoot
    try {
      const candidate = resolveSafeWorkspacePath(this.workspaceRoot, val);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const loadedKey = this.loadFileIntoContext(val, options);
        this.protectCallKey(loadedKey);
        return loadedKey;
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
    this.protectCallKey(val);
    return val;
  }

  private listWorkspaceFiles(
    dirArg: string | undefined,
    recursive: boolean,
    filterFn: (fileName: string) => boolean,
  ): Array<{ path: string; name: string; extension: string; sizeBytes: number }> {
    const startDir =
      dirArg && dirArg.trim().length > 0 && dirArg.trim() !== '.'
        ? resolveSafeWorkspacePath(this.workspaceRoot, dirArg)
        : this.canonicalRoot();
    if (!fs.existsSync(startDir) || !fs.statSync(startDir).isDirectory()) {
      throw new Error(`Directory not found: "${dirArg ?? '.'}"`);
    }

    const rootCanon = this.canonicalRoot();
    const rootPrefix = rootCanon.endsWith(path.sep) ? rootCanon : rootCanon + path.sep;
    const isInside = (p: string) => p === rootCanon || p.startsWith(rootPrefix);
    const visited = new Set<string>();
    const results: Array<{ path: string; name: string; extension: string; sizeBytes: number }> = [];

    const walk = (curDir: string) => {
      let canonDir: string;
      try {
        canonDir = fs.realpathSync(curDir);
      } catch {
        return;
      }
      if (!isInside(canonDir) || visited.has(canonDir)) return;
      visited.add(canonDir);

      for (const entry of fs.readdirSync(canonDir, { withFileTypes: true })) {
        if (results.length >= MAX_WORKSPACE_SCAN_FILES) break;
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        const full = path.join(canonDir, entry.name);
        let realFull: string;
        try {
          realFull = fs.realpathSync(full);
        } catch {
          continue;
        }
        if (!isInside(realFull)) continue;
        const st = fs.statSync(realFull);
        if (st.isDirectory()) {
          if (recursive) walk(realFull);
        } else if (st.isFile() && filterFn(entry.name)) {
          const lower = entry.name.toLowerCase();
          const ext = lower.endsWith('.flowcyto.json')
            ? 'flowcyto.json'
            : path.extname(lower).replace(/^\./, '');
          results.push({
            path: path.relative(rootCanon, realFull).replace(/\\/g, '/'),
            name: entry.name,
            extension: ext,
            sizeBytes: st.size,
          });
        }
      }
    };

    walk(startDir);
    results.sort((a, b) => a.path.localeCompare(b.path));
    return results;
  }

  private executeWorkspaceTool(
    toolName: WorkspaceMcpToolName,
    args: Record<string, unknown>,
  ): Record<string, unknown> {
    if (toolName === 'list_files') {
      const dir = typeof args.dir === 'string' ? args.dir : '.';
      const recursive = args.recursive !== false;
      const files = this.listWorkspaceFiles(dir, recursive, isSupportedWorkspaceFile);
      return {
        workspaceRoot: this.workspaceRoot,
        directory: dir,
        count: files.length,
        files,
      };
    }

    if (toolName === 'load_folder') {
      const dir = typeof args.dir === 'string' ? args.dir : '.';
      const recursive = args.recursive === true;
      const files = this.listWorkspaceFiles(dir, recursive, (name) =>
        /\.(fcs|lmd)$/i.test(name),
      );
      // P0-FC-1: Check cumulative non-demo cohort count (existing + netNew) so multi-call load_folder
      // never silently evicts batch 1 samples via LRU!
      let currentNonDemo = 0;
      const existingNonDemoPaths = new Set<string>();
      for (const k of this.context.datasets.keys()) {
        if (this.demoSampleIds.has(k)) continue;
        currentNonDemo++;
        const rp = this.samplePaths.get(k);
        if (rp) existingNonDemoPaths.add(rp);
      }
      const netNew = files.filter((f) => !existingNonDemoPaths.has(f.path)).length;
      this.assertCohortFitsCap(currentNonDemo + netNew, 'load_folder');
      if (files.length > 0) {
        this.purgeDemoFixturesIfPresent();
      }
      const samples: Array<{
        sampleId: string;
        sampleName: string;
        samplePath: string;
        eventCount: number;
        modality: string;
      }> = [];
      for (const f of files) {
        const key = this.loadFileIntoContext(f.path);
        this.cohortPinnedSampleIds.add(key);
        const ds = this.context.datasets.get(key)!;
        samples.push({
          sampleId: key,
          sampleName: ds.sampleName,
          samplePath: f.path,
          eventCount: ds.eventCount,
          modality: ds.modality,
        });
      }
      return {
        directory: dir,
        count_requested: files.length,
        count_processed: samples.length,
        loadedCount: samples.length,
        activeSampleId: this.context.activeSampleId ?? null,
        samples,
      };
    }

    if (toolName === 'load_workspace') {
      const filePath = typeof args.filePath === 'string' ? args.filePath : '';
      if (!filePath) throw new Error('load_workspace requires filePath');
      const safePath = resolveSafeWorkspacePath(this.workspaceRoot, filePath);
      const lowerSafe = safePath.toLowerCase();
      if (
        !lowerSafe.endsWith('.flowcyto.json') &&
        !lowerSafe.endsWith('.flowcyto') &&
        !lowerSafe.endsWith('.json')
      ) {
        throw new SecurityError(
          'load_workspace requires a .flowcyto.json, .flowcyto, or .json file',
          400,
        );
      }
      assertFileSizeWithin(safePath, MAX_TEXT_FILE_BYTES, 'Workspace JSON');
      const raw = fs.readFileSync(safePath, 'utf8');
      const ws = parseWorkspaceJson(raw);
      this.demoSampleIds.clear();
      this.cohortPinnedSampleIds.clear();
      this.evictedWorkspaceSampleIds.clear();
      this.context.workspace = ws;
      this.context.datasets.clear();
      this.datasetAccessOrder.clear();
      this.samplePaths.clear();
      this.allKnownSamplePaths.clear();
      this.context.activeSampleId = undefined;
      const relPath = this.toRelativePath(safePath);
      const wsDir = path.dirname(safePath);
      const reloadedSamples: string[] = [];
      const primaryReloadedSamples: string[] = [];
      const warnings: string[] = [];

      // Discover derived samples (e.g. compensate(outputSampleId) / unmix(outputSampleId)) from provenance
      const derivedMetaById = new Map<
        string,
        { compensationId?: string; unmixingId?: string; derivedFromSampleId?: string }
      >();
      for (const p of ws.provenance) {
        const params = p.params as Record<string, unknown> | undefined;
        if (!params || typeof params.outputSampleId !== 'string') continue;
        derivedMetaById.set(params.outputSampleId, {
          compensationId:
            typeof params.compensationId === 'string' ? params.compensationId : undefined,
          unmixingId: typeof params.unmixingId === 'string' ? params.unmixingId : undefined,
          derivedFromSampleId:
            typeof params.derivedFromSampleId === 'string' ? params.derivedFromSampleId : undefined,
        });
      }

      const rawCacheByAbsPath = new Map<string, FcsDataset>();
      const seenFilePaths = new Set<string>();

      for (const sample of ws.samples) {
        if (!sample.filePath) continue;
        const candidates = path.isAbsolute(sample.filePath)
          ? [sample.filePath]
          : [sample.filePath, path.relative(this.canonicalRoot(), path.resolve(wsDir, sample.filePath))];
        let loaded = false;
        let unsupportedExt = false;
        for (const cand of candidates) {
          try {
            const resolved = resolveSafeWorkspacePath(this.workspaceRoot, cand);
            if (!/\.(fcs|lmd)$/i.test(resolved)) {
              unsupportedExt = true;
              break;
            }
            if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) continue;
            let rawDs = rawCacheByAbsPath.get(resolved);
            if (!rawDs) {
              assertFileSizeWithin(resolved, MAX_FCS_FILE_BYTES, 'FCS/LMD dataset');
              const bytes = readFileBytesZeroCopy(resolved);
              rawDs = resolved.toLowerCase().endsWith('.lmd')
                ? parseLmd(bytes).primary
                : parseFcs(bytes);
              rawCacheByAbsPath.set(resolved, rawDs);
            }
            const relSamplePath = this.toRelativePath(resolved);
            const baseName = path.basename(resolved);
            const sampleKey =
              sample.id ||
              (!this.context.datasets.has(baseName) || this.samplePaths.get(baseName) === relSamplePath
                ? baseName
                : relSamplePath);

            const derivedInfo = derivedMetaById.get(sampleKey);
            const isDerivedSample =
              Boolean(derivedInfo) ||
              (seenFilePaths.has(resolved) &&
                sampleKey !== baseName &&
                Boolean(sample.compensationId || sample.unmixingId));
            seenFilePaths.add(resolved);

            let finalDs = rawDs;
            if (isDerivedSample) {
              const targetUnmixId = derivedInfo?.unmixingId ?? sample.unmixingId;
              const targetCompId = derivedInfo?.compensationId ?? sample.compensationId;
              if (targetUnmixId) {
                const model = ws.unmixingModels.find((m) => m.id === targetUnmixId);
                if (model && canApplyUnmixModel(rawDs, model)) {
                  finalDs = unmixSpectral(rawDs, model).dataset;
                  this.derivedRawDatasets.set(finalDs, rawDs);
                }
              } else if (targetCompId && !isDatasetAlreadyCompensated(rawDs)) {
                const comp = ws.compensationMatrices.find((m) => m.id === targetCompId);
                if (comp && canApplyCompMatrix(rawDs, comp)) {
                  finalDs = applyCompensation(rawDs, comp);
                  this.derivedRawDatasets.set(finalDs, rawDs);
                }
              }
            }

            if (!this.context.activeSampleId) this.context.activeSampleId = sampleKey;
            this.putDataset(sampleKey, finalDs, relSamplePath, this.evictedWorkspaceSampleIds);
            this.cohortPinnedSampleIds.add(sampleKey);
            reloadedSamples.push(sampleKey);
            if (!isDerivedSample) primaryReloadedSamples.push(sampleKey);
            loaded = true;
            break;
          } catch {
            // Try next candidate or warn below
          }
        }
        if (!loaded) {
          warnings.push(
            unsupportedExt
              ? `Skipped referenced sample with unsupported extension: "${sample.filePath}"`
              : `Referenced sample file not found in workspace: "${sample.filePath}"`,
          );
        }
      }
      if (primaryReloadedSamples.length > 0) {
        this.context.activeSampleId = primaryReloadedSamples[0];
      } else if (reloadedSamples.length > 0) {
        this.context.activeSampleId = reloadedSamples[0];
      }
      const evictedList = [...this.evictedWorkspaceSampleIds];
      const cacheWarning =
        evictedList.length > 0
          ? {
              code: 'SAMPLE_CACHE_LIMIT_EXCEEDED' as const,
              requestedSamples: reloadedSamples.length,
              cachedSamples: this.context.datasets.size,
              maxCachedDatasets: this.maxCachedDatasets,
              evictedSamples: evictedList,
            }
          : undefined;
      if (cacheWarning) {
        warnings.push(
          `SAMPLE_CACHE_LIMIT_EXCEEDED: Workspace references ${reloadedSamples.length} sample(s) but maxCachedDatasets=${this.maxCachedDatasets}; ${evictedList.length} sample(s) (${evictedList.join(', ')}) were not held in memory. Pooled cohort analyses will refuse partial execution unless maxCachedDatasets is raised or explicit sampleIds are passed.`,
        );
      }
      this.emitWs('workspace:update', {
        tool: 'load_workspace',
        filePath: relPath,
        gates: ws.gates,
        workspace: ws,
      });
      const safeWarnings =
        this.privacyTier === 'summary_only'
          ? warnings.map((w) =>
              w.replace(/"([^"]*[\\/][^"]+)"/g, (_, p: string) => `"${path.basename(p)}"`),
            )
          : warnings;
      return {
        filePath: this.privacyTier === 'summary_only' ? path.basename(relPath) : relPath,
        name: ws.name,
        gateCount: ws.gates.length,
        sampleCount: ws.samples.length,
        reloadedSampleCount: this.context.datasets.size,
        reloadedSamples: reloadedSamples.filter((id) => this.context.datasets.has(id)),
        ...(cacheWarning ? { cacheWarning } : {}),
        warnings: safeWarnings,
        compensationMatrixCount: ws.compensationMatrices.length,
        unmixingModelCount: ws.unmixingModels.length,
        workspace:
          this.privacyTier === 'summary_only' ? this.redactWorkspaceForSummaryOnly(ws) : ws,
      };
    }

    // save_workspace
    const filePath = typeof args.filePath === 'string' ? args.filePath : '';
    if (!filePath) throw new Error('save_workspace requires filePath');
    const safePath = resolveSafeWorkspacePath(this.workspaceRoot, filePath);
    const relPath = this.toRelativePath(safePath);
    assertNoDotPrefixedSegments(relPath);
    const lower = relPath.toLowerCase();
    const baseLower = path.basename(lower);
    if (
      !lower.endsWith('.flowcyto.json') &&
      !lower.endsWith('.flowcyto') &&
      !lower.endsWith('.json')
    ) {
      throw new SecurityError(
        'save_workspace path must end with .flowcyto.json, .flowcyto, or .json',
        400,
      );
    }
    if (PROTECTED_JSON_BASENAMES.has(baseLower)) {
      throw new SecurityError(
        `Refusing to overwrite protected config file "${path.basename(relPath)}" via save_workspace`,
        400,
      );
    }
    this.context.workspace.updatedAt = new Date().toISOString();
    const serialized = serializeWorkspaceJson(this.context.workspace);
    const bytes = writeFileAtomic(safePath, serialized);
    return {
      filePath: relPath,
      outPath: relPath,
      bytes,
      gateCount: this.context.workspace.gates.length,
      sampleCount: this.context.workspace.samples.length,
    };
  }

  private emitWs(type: WsBridgeEventType, payload: unknown, timestamp?: string): void {
    if (!this.wsBridge) return;
    this.wsBridge.broadcast({
      type,
      ...(timestamp ? { timestamp } : {}),
      payload,
    });
  }

  /**
   * Broadcast a disconnect presence event for the active MCP client (e.g. on STDIO EOF or HTTP DELETE).
   */
  disconnectClient(): void {
    const prev = this.connectedClient;
    if (!prev) return;
    this.connectedClient = null;
    const timestamp = new Date().toISOString();
    const payload: AgentPresencePayload = {
      clientId: prev.clientId,
      clientName: prev.clientName,
      displayName: prev.displayName,
      ...(prev.clientVersion ? { clientVersion: prev.clientVersion } : {}),
      state: 'disconnected',
      timestamp,
    };
    this.emitWs('agent_presence', payload, timestamp);
  }

  private emitAgentActivity(
    tool: string,
    summary: string,
    extra: { sampleName?: string; gateCount?: number } = {},
  ): void {
    const timestamp = new Date().toISOString();
    const payload: AgentActivityPayload = {
      tool,
      summary,
      timestamp,
      ...(this.connectedClient
        ? {
            clientName: this.connectedClient.clientName,
            clientDisplayName: this.connectedClient.displayName,
          }
        : {}),
      ...(extra.sampleName ? { sampleName: extra.sampleName } : {}),
      ...(extra.gateCount !== undefined ? { gateCount: extra.gateCount } : {}),
    };
    this.emitWs('agent_activity', payload, timestamp);
  }

  private resolveDatasetEntry(sampleIdArg?: unknown): { key: string; dataset: FcsDataset } {
    const requestedKey =
      typeof sampleIdArg === 'string' && sampleIdArg.length > 0
        ? sampleIdArg
        : this.context.activeSampleId ?? this.context.datasets.keys().next().value;
    if (!requestedKey) throw new Error('No dataset loaded in FlowCyto context');
    const direct = this.context.datasets.get(requestedKey);
    if (direct) {
      this.touchDataset(requestedKey);
      this.protectCallKey(requestedKey);
      return { key: requestedKey, dataset: direct };
    }
    // P0-FC-1: Transparently reload disk-backed single-sample datasets that were previously evicted.
    const knownPath = this.allKnownSamplePaths.get(requestedKey);
    if (knownPath) {
      const reloadedKey = this.loadFileIntoContext(knownPath, { setActive: false });
      const reloadedDs = this.context.datasets.get(reloadedKey);
      if (reloadedDs) {
        this.touchDataset(reloadedKey);
        this.protectCallKey(reloadedKey);
        return { key: reloadedKey, dataset: reloadedDs };
      }
    }
    const matches: Array<{ key: string; dataset: FcsDataset }> = [];
    for (const [k, candidate] of this.context.datasets.entries()) {
      if (candidate.sampleName === requestedKey) {
        matches.push({ key: k, dataset: candidate });
      }
    }
    if (matches.length === 1) {
      this.touchDataset(matches[0].key);
      this.protectCallKey(matches[0].key);
      return matches[0];
    }
    if (matches.length > 1) {
      const sortedKeys = matches.map((m) => m.key).sort((a, b) => a.localeCompare(b));
      throw new Error(
        `Ambiguous sampleName "${requestedKey}" matches ${matches.length} loaded datasets (${sortedKeys.join(', ')}); pass an explicit sampleId`,
      );
    }
    throw new Error(`Dataset "${requestedKey}" not found`);
  }

  private resolveSampleMeta(sampleIdArg?: unknown): {
    sampleId?: string;
    sampleName?: string;
    samplePath?: string;
  } {
    const requestedKey =
      typeof sampleIdArg === 'string' && sampleIdArg.length > 0
        ? sampleIdArg
        : this.context.activeSampleId ?? this.context.datasets.keys().next().value;
    if (!requestedKey) return {};
    let key = requestedKey;
    let ds = this.context.datasets.get(key);
    if (!ds) {
      const matches: Array<{ key: string; dataset: FcsDataset }> = [];
      for (const [k, candidate] of this.context.datasets.entries()) {
        if (candidate.sampleName === requestedKey) {
          matches.push({ key: k, dataset: candidate });
        }
      }
      if (matches.length === 1) {
        key = matches[0].key;
        ds = matches[0].dataset;
      } else if (matches.length > 1) {
        matches.sort((a, b) => a.key.localeCompare(b.key));
        key = matches[0].key;
        ds = matches[0].dataset;
      }
    }
    const wsSample = this.context.workspace.samples.find(
      (s) => s.id === key || s.name === key || (ds && s.name === ds.sampleName),
    );
    return {
      sampleId: key,
      sampleName: ds?.sampleName ?? wsSample?.name ?? key,
      samplePath: this.samplePaths.get(key) ?? wsSample?.filePath,
    };
  }

  private async executeNotionPublish(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (Object.prototype.hasOwnProperty.call(args, 'token')) {
      throw new SecurityError(
        'Passing raw Notion tokens in tool arguments is disallowed; set NOTION_TOKEN or FLOWCYTO_NOTION_TOKEN env var',
        400,
      );
    }
    if (this.privacyTier === 'summary_only' && !this.allowCloudPublish) {
      throw new SecurityError(
        'notion_publish external cloud upload is blocked under privacyTier="summary_only" (P0-FC2-1); configure privacyTier="open_local_default" or allowCloudPublish: true',
        403,
      );
    }
    const hasExplicitArms =
      Array.isArray(args.baselineIds) &&
      args.baselineIds.length > 0 &&
      Array.isArray(args.treatmentIds) &&
      args.treatmentIds.length > 0;
    if (
      this.evictedWorkspaceSampleIds.size > 0 &&
      args.includeComparison !== false &&
      !hasExplicitArms
    ) {
      throw new Error(
        `SAMPLE_CACHE_LIMIT_EXCEEDED: ${this.evictedWorkspaceSampleIds.size} workspace sample(s) exceeded maxCachedDatasets=${this.maxCachedDatasets}; refusing partial cohort publish.`,
      );
    }
    const requestedEnv =
      args.tokenEnvVar === 'FLOWCYTO_NOTION_TOKEN' ? 'FLOWCYTO_NOTION_TOKEN' : 'NOTION_TOKEN';
    const token = (
      process.env[requestedEnv] ||
      process.env.NOTION_TOKEN ||
      process.env.FLOWCYTO_NOTION_TOKEN ||
      ''
    ).trim();
    if (!token) {
      throw new Error('Notion integration token is missing (set NOTION_TOKEN or FLOWCYTO_NOTION_TOKEN)');
    }

    const sampleRef = typeof args.sampleId === 'string' ? args.sampleId : undefined;
    const { key, dataset: rawDataset } = this.resolveDatasetEntry(sampleRef);
    const { dataset, compensated, compMatrix } = this.getEvaluatedDataset(rawDataset, key);
    const qc = runTimeSeriesQc(rawDataset);
    const gates = this.context.workspace.gates;
    const ev = evaluateGateDag(dataset, gates, {
      transforms: this.context.workspace.transforms,
      rootMask: qc.mask,
    });
    const stats = computePopulationStats(dataset, gates, {
      evaluation: ev,
      transforms: this.context.workspace.transforms,
      rootMask: qc.mask,
    });
    const model = this.context.workspace.unmixingModels.at(-1);

    // Discover loaded FMO controls and compute FMO checks on compensated space
    const fmoChannels: string[] = [];
    const fmoChecks: FmoValidationResult[] = [];
    for (const [, candidateDs] of this.context.datasets.entries()) {
      if (classifySampleRole(candidateDs) !== 'fmo') continue;
      const chName = inferFmoChannel(candidateDs, dataset);
      if (!chName) continue;
      fmoChannels.push(chName);
      const targetGate = gates.find((g) => {
        if (g.type === 'boolean') return false;
        if (g.xChannel === chName && isPositiveGateOnAxis(g, 'x')) return true;
        if ('yChannel' in g && g.yChannel === chName && isPositiveGateOnAxis(g, 'y')) return true;
        return false;
      });
      if (targetGate) {
        const evalFmo = this.getEvaluatedDataset(candidateDs).dataset;
        fmoChecks.push(
          checkFmoBoundary({
            fmoDataset: evalFmo,
            gate: targetGate,
            allGates: gates,
            channel: chName,
            transforms: this.context.workspace.transforms,
          }),
        );
      }
    }

    const diagnostics =
      args.includeDiagnostics !== false
        ? sanitizeDiagnostics(
            diagnosePanel(dataset, {
              comp: compensated ? compMatrix : undefined,
              model,
              transforms: this.context.workspace.transforms,
              fmoChannels,
            }),
          )
        : undefined;

    const allKeys = Array.from(this.context.datasets.keys());
    let comparison: NotionReportInput['comparison'];
    if (args.includeComparison !== false && allKeys.length >= 2 && gates.length > 0) {
      const explicitBase = Array.isArray(args.baselineIds)
        ? (args.baselineIds as unknown[]).filter((v): v is string => typeof v === 'string' && v.length > 0)
        : undefined;
      const explicitTreat = Array.isArray(args.treatmentIds)
        ? (args.treatmentIds as unknown[]).filter((v): v is string => typeof v === 'string' && v.length > 0)
        : undefined;

      let baseArm: Array<{ id: string; dataset: FcsDataset }> = [];
      let treatArm: Array<{ id: string; dataset: FcsDataset }> = [];

      if (explicitBase?.length && explicitTreat?.length) {
        baseArm = explicitBase.map((id) => {
          const resolved = this.resolveDatasetEntry(id);
          return { id: resolved.key, dataset: this.getEvaluatedDataset(resolved.dataset).dataset };
        });
        treatArm = explicitTreat.map((id) => {
          const resolved = this.resolveDatasetEntry(id);
          return { id: resolved.key, dataset: this.getEvaluatedDataset(resolved.dataset).dataset };
        });
      } else {
        const bio = allKeys
          .map((id) => {
            const raw = this.context.datasets.get(id)!;
            return { id, raw, dataset: this.getEvaluatedDataset(raw).dataset };
          })
          .filter((x) => classifySampleRole(x.raw) === 'sample');

        // Only auto-group when sample names carry explicit baseline/treatment labels (never arbitrary 50/50 split)
        const baseRe = /(?:^|[^a-z])(healthy|control|ctrl|baseline|unstim|unstimulated|vehicle|dmso|wt|wildtype|mock|naive)(?:$|[^a-z])/i;
        const treatRe = /(?:^|[^a-z])(stim|stimulated|treated|treatment|drug|disease|patient|ko|knockout|activated|perturbed)(?:$|[^a-z])/i;
        const matchedBase = bio.filter(
          (x) => (baseRe.test(x.id) || baseRe.test(x.raw.sampleName)) && !(treatRe.test(x.id) || treatRe.test(x.raw.sampleName)),
        );
        const matchedTreat = bio.filter(
          (x) => (treatRe.test(x.id) || treatRe.test(x.raw.sampleName)) && !(baseRe.test(x.id) || baseRe.test(x.raw.sampleName)),
        );
        if (matchedBase.length > 0 && matchedTreat.length > 0) {
          baseArm = matchedBase.map((x) => ({ id: x.id, dataset: x.dataset }));
          treatArm = matchedTreat.map((x) => ({ id: x.id, dataset: x.dataset }));
        }
      }

      if (baseArm.length > 0 && treatArm.length > 0) {
        const cmp = compareSamples({
          baseline: baseArm,
          treatment: treatArm,
          gates,
          transforms: this.context.workspace.transforms,
        });
        comparison = {
          baselineNames: baseArm.map((b) => b.dataset.sampleName),
          treatmentNames: treatArm.map((t) => t.dataset.sampleName),
          topShifts: cmp.topShifts.slice(0, 10),
          findings: cmp.findings,
        };
      }
    }

    const plots: NotionPlotAttachment[] = [];
    if (args.includePlots !== false) {
      const seenAxes = new Set<string>();
      const gateSpecs = gates.filter((g): g is Exclude<typeof g, { type: 'boolean' }> => g.type !== 'boolean');
      for (const g of gateSpecs) {
        const xCh = g.xChannel;
        const yCh = 'yChannel' in g ? g.yChannel : undefined;
        const axisKey = `${xCh}|${yCh ?? ''}|${g.parentId ?? 'root'}`;
        if (seenAxes.has(axisKey)) continue;
        seenAxes.add(axisKey);
        const mask = g.parentId ? ev.masks.get(g.parentId) ?? qc.mask : qc.mask;
        const pngBytes = exportPlotPng(dataset, {
          xChannel: xCh,
          yChannel: yCh,
          xTransform: this.context.workspace.transforms[xCh],
          yTransform: yCh ? this.context.workspace.transforms[yCh] : undefined,
          theme: 'light',
          size: 512,
          title: g.name,
          gates,
          mask,
        });
        plots.push({
          filename: `${g.name.replace(/[^a-zA-Z0-9_-]/g, '_') || 'gate'}.png`,
          caption: `${g.name}: ${xCh}${yCh ? ' × ' + yCh : ''}`,
          pngBytes,
        });
        if (plots.length >= 4) break;
      }
      if (plots.length === 0 && dataset.channels.length >= 2) {
        const xCh = dataset.channels[0].name;
        const yCh = dataset.channels[1].name;
        plots.push({
          filename: 'overview.png',
          caption: `${dataset.sampleName}: ${xCh} × ${yCh}`,
          pngBytes: exportPlotPng(dataset, {
            xChannel: xCh,
            yChannel: yCh,
            theme: 'light',
            size: 512,
            gates,
            mask: qc.mask,
          }),
        });
      }
    }

    const title =
      (typeof args.title === 'string' && args.title.trim()) ||
      `${this.context.workspace.name || dataset.sampleName} · FlowCyto Report`;
    const reportInput: NotionReportInput = {
      title,
      sampleName: dataset.sampleName || key,
      modality: dataset.modality,
      instrument: dataset.keywords.$CYT,
      eventCount: dataset.eventCount,
      correctionSummary: model
        ? `${model.method.toUpperCase()} spectral unmixing`
        : compensated && compMatrix
          ? `Compensated (${compMatrix.channels.length} channels)`
          : compensated
            ? 'Compensated'
            : dataset.modality === 'cytof'
              ? 'Arcsinh (cofactor 5)'
              : 'Raw events',
      qc,
      gates,
      stats,
      fmoChecks: fmoChecks.length > 0 ? fmoChecks : undefined,
      diagnostics: diagnostics
        ? { status: diagnostics.status, score: diagnostics.score, issues: diagnostics.issues }
        : undefined,
      comparison,
      workspace: this.context.workspace,
      embedUrl: typeof args.embedUrl === 'string' ? args.embedUrl : undefined,
      cliCommand: `flowcyto analyze ${shellSingleQuote(dataset.sampleName || key)} --workspace study.flowcyto.json --json`,
      notes: typeof args.notes === 'string' ? args.notes : undefined,
    };

    const res = await publishReportToNotionSmart(reportInput, {
      token,
      parentPageId: typeof args.parentPageId === 'string' ? args.parentPageId : undefined,
      databaseId: typeof args.databaseId === 'string' ? args.databaseId : undefined,
      appendToPageId: typeof args.appendToPageId === 'string' ? args.appendToPageId : undefined,
      plots,
      fetchImpl: this.notionFetch,
    });
    return { ...res, title, sampleId: key };
  }

  async handleRequestAsync(req: unknown): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
    if (Array.isArray(req)) {
      if (req.length === 0) {
        return {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request: empty JSON-RPC batch' },
        };
      }
      const responses: JsonRpcResponse[] = [];
      for (const item of req) {
        const resp = await this.handleSingleRequestAsync(item);
        if (resp !== null) responses.push(resp);
      }
      return responses.length > 0 ? responses : null;
    }
    return this.handleSingleRequestAsync(req);
  }

  private async handleSingleRequestAsync(req: unknown): Promise<JsonRpcResponse | null> {
    if (req && typeof req === 'object' && !Array.isArray(req)) {
      const rpc = req as Partial<JsonRpcRequest>;
      const hasId = Object.prototype.hasOwnProperty.call(rpc, 'id') && rpc.id !== undefined;
      const validId =
        !hasId ||
        typeof rpc.id === 'string' ||
        typeof rpc.id === 'number' ||
        rpc.id === null;
      if (!validId) {
        return {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request: id must be string, number, or null' },
        };
      }
      const id = hasId ? (rpc.id as string | number | null) : null;
      if (
        hasId &&
        rpc.jsonrpc === '2.0' &&
        rpc.method === 'tools/call' &&
        String(rpc.params?.name ?? '') === 'notion_publish'
      ) {
        try {
          const args = { ...((rpc.params?.arguments as Record<string, unknown>) ?? {}) };
          if (Object.prototype.hasOwnProperty.call(args, 'token')) {
            throw new SecurityError(
              'Passing raw Notion tokens in tool arguments is disallowed; set NOTION_TOKEN or FLOWCYTO_NOTION_TOKEN env var',
              400,
            );
          }
          const unknownErr = validateClosedToolArgs('notion_publish', args);
          if (unknownErr) {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: unknownErr.message }],
                structuredContent: unknownErr,
                isError: true,
              },
            };
          }
          const pubRes = await this.executeNotionPublish(args);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: summarizeToolResult('notion_publish', pubRes) }],
              structuredContent: pubRes,
              isError: false,
            },
          };
        } catch (err) {
          if (err instanceof SecurityError) {
            return { jsonrpc: '2.0', id, error: { code: -32003, message: err.message } };
          }
          const msg = err instanceof Error ? err.message : String(err);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: msg }],
              isError: true,
            },
          };
        }
      }
    }
    return this.handleSingleRequest(req);
  }

  handleRequest(req: readonly []): JsonRpcResponse;
  handleRequest(req: readonly unknown[]): JsonRpcResponse | JsonRpcResponse[] | null;
  handleRequest(
    req: JsonRpcRequest | Record<string, unknown> | null | number | string | boolean | undefined,
  ): JsonRpcResponse | null;
  handleRequest(req: unknown): JsonRpcResponse | JsonRpcResponse[] | null;
  handleRequest(req: unknown): JsonRpcResponse | JsonRpcResponse[] | null {
    if (Array.isArray(req)) {
      if (req.length === 0) {
        return {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request: empty JSON-RPC batch' },
        };
      }
      const responses: JsonRpcResponse[] = [];
      for (const item of req) {
        const resp = this.handleSingleRequest(item);
        if (resp !== null) responses.push(resp);
      }
      return responses.length > 0 ? responses : null;
    }
    return this.handleSingleRequest(req);
  }

  private handleSingleRequest(req: unknown): JsonRpcResponse | null {
    if (!req || typeof req !== 'object' || Array.isArray(req)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request: expected a JSON-RPC object' },
      };
    }
    const rpc = req as Partial<JsonRpcRequest>;
    const hasId = Object.prototype.hasOwnProperty.call(rpc, 'id') && rpc.id !== undefined;
    const validId =
      !hasId ||
      typeof rpc.id === 'string' ||
      typeof rpc.id === 'number' ||
      rpc.id === null;
    if (!validId) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request: id must be string, number, or null' },
      };
    }
    const id = hasId ? (rpc.id as string | number | null) : null;

    if (rpc.jsonrpc !== '2.0') {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid Request: jsonrpc must be "2.0"' },
      };
    }

    if (typeof rpc.method !== 'string' || rpc.method.length === 0) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid Request: missing method' },
      };
    }

    // JSON-RPC 2.0 notifications (omitted `id`) must never receive a response.
    if (!hasId) {
      return null;
    }
    if (rpc.method === 'notifications/initialized' || rpc.method === 'initialized') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    try {
      switch (rpc.method) {
        case 'initialize': {
          const clientVer =
            typeof rpc.params?.protocolVersion === 'string' ? rpc.params.protocolVersion : '';
          const negotiatedVersion = clientVer === '2025-06-18' ? '2025-06-18' : '2025-03-26';
          const rawClientInfo =
            rpc.params &&
            typeof rpc.params.clientInfo === 'object' &&
            rpc.params.clientInfo !== null
              ? (rpc.params.clientInfo as Record<string, unknown>)
              : null;
          const rawName =
            rawClientInfo && typeof rawClientInfo.name === 'string' && rawClientInfo.name.trim()
              ? rawClientInfo.name.trim().slice(0, 80)
              : 'mcp-client';
          const rawVersion =
            rawClientInfo &&
            typeof rawClientInfo.version === 'string' &&
            rawClientInfo.version.trim()
              ? rawClientInfo.version.trim().slice(0, 40)
              : undefined;
          const displayName = formatMcpClientDisplayName(rawName);
          const clientId = `${rawName.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 40)}-${process.pid}`;
          this.connectedClient = {
            clientId,
            clientName: rawName,
            displayName,
            ...(rawVersion ? { clientVersion: rawVersion } : {}),
          };
          const timestamp = new Date().toISOString();
          const presence: AgentPresencePayload = {
            clientId,
            clientName: rawName,
            displayName,
            ...(rawVersion ? { clientVersion: rawVersion } : {}),
            state: 'connected',
            timestamp,
          };
          this.emitWs('agent_presence', presence, timestamp);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: negotiatedVersion,
              capabilities: {
                tools: { listChanged: false },
                resources: { subscribe: false, listChanged: false },
                prompts: { listChanged: false },
              },
              serverInfo: {
                name: 'flowcyto-mcp',
                version: MCP_SERVER_VERSION,
              },
            },
          };
        }

        case 'ping':
          return { jsonrpc: '2.0', id, result: {} };

        case 'tools/list':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              tools: [
                ...CYTO_TOOL_NAMES.map((name) => ({
                  name,
                  description: CYTO_TOOLS[name].description,
                  inputSchema: { ...TOOL_JSON_SCHEMAS[name], additionalProperties: false },
                  annotations: TOOL_ANNOTATIONS[name],
                })),
                ...WORKSPACE_TOOL_NAMES.map((name) => ({
                  name,
                  description: WORKSPACE_TOOL_DESCRIPTIONS[name],
                  inputSchema: { ...WORKSPACE_TOOL_SCHEMAS[name], additionalProperties: false },
                  annotations: TOOL_ANNOTATIONS[name],
                })),
              ],
            },
          };

        case 'tools/call': {
          const params = rpc.params ?? {};
          const rawName = String(params.name ?? '');
          const args = { ...((params.arguments as Record<string, unknown>) ?? {}) };

          // Handle MCP workspace lifecycle tools first
          if (rawName === 'notion_publish') {
            return {
              jsonrpc: '2.0',
              id,
              error: {
                code: -32601,
                message: 'notion_publish requires async transport or engine.handleRequestAsync()',
              },
            };
          }
          if (!isWorkspaceTool(rawName) && !CYTO_TOOL_NAMES.includes(rawName as CytoToolName)) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `Unknown tool: "${rawName}"` },
            };
          }

          try {
            // P0-FC-7: Closed-schema unknown-argument rejection BEFORE tool execution
            const unknownErr = validateClosedToolArgs(rawName as AllMcpToolName, args);
            if (unknownErr) {
              return {
                jsonrpc: '2.0',
                id,
                result: {
                  content: [{ type: 'text', text: unknownErr.message }],
                  structuredContent: unknownErr,
                  isError: true,
                },
              };
            }

            if (isWorkspaceTool(rawName)) {
              const wsRes = this.executeWorkspaceTool(rawName, args);
              return {
                jsonrpc: '2.0',
                id,
                result: {
                  content: [{ type: 'text', text: summarizeToolResult(rawName, wsRes) }],
                  structuredContent: wsRes,
                  isError: false,
                },
              };
            }

            const toolName = rawName as CytoToolName;
            this.activeCallProtectedKeys = new Set<string>();

            // Protect implicit activeSampleId when the tool defaults to activeSampleId (no explicit sampleId/filePath/cohort list)
            const hasExplicitCohortList =
              Array.isArray(args.sampleIds) ||
              Array.isArray(args.baselineIds) ||
              Array.isArray(args.treatmentIds) ||
              Boolean(args.sampleBatchMap && typeof args.sampleBatchMap === 'object');
            if (
              typeof args.sampleId !== 'string' &&
              typeof args.filePath !== 'string' &&
              !hasExplicitCohortList &&
              toolName !== 'diff' &&
              toolName !== 'migrate' &&
              this.context.activeSampleId
            ) {
              this.protectCallKey(this.context.activeSampleId);
            }

            // P0-FC-1 & P1-FC-2: Enforce count_processed == count_requested before auto-loading cohort sample lists
            // AND preflight singleStainMap / unstainedId / fmoSampleId / diff sample caps before mutating datasets.
            const simultaneousCallRefs = new Set<string>();
            for (const singleField of ['filePath', 'sampleId', 'leftId', 'rightId', 'fmoSampleId', 'unstainedId', 'unstained'] as const) {
              const v = args[singleField];
              if (typeof v === 'string' && v.trim().length > 0 && !(toolName === 'diff' && args.kind === 'workspace') && toolName !== 'migrate') {
                simultaneousCallRefs.add(v.trim());
              }
            }
            if (
              (toolName === 'compensate' || toolName === 'unmix') &&
              args.singleStainMap &&
              typeof args.singleStainMap === 'object' &&
              !Array.isArray(args.singleStainMap)
            ) {
              for (const [ch, refVal] of Object.entries(args.singleStainMap as Record<string, unknown>)) {
                if (ch === '__proto__' || ch === 'constructor' || ch === 'prototype') continue;
                if (typeof refVal === 'string' && refVal.trim().length > 0) {
                  simultaneousCallRefs.add(refVal.trim());
                }
              }
              if (simultaneousCallRefs.size > 0 && !args.sampleId && !args.filePath && this.context.activeSampleId) {
                simultaneousCallRefs.add(this.context.activeSampleId);
              }
            }
            if (simultaneousCallRefs.size > this.maxCachedDatasets) {
              this.assertCohortFitsCap(simultaneousCallRefs.size, toolName);
            }

            if (
              toolName === 'analyze_study' ||
              toolName === 'compare_samples' ||
              toolName === 'cohort_highdim' ||
              toolName === 'cohort_stats' ||
              toolName === 'batch_normalize' ||
              toolName === 'stats' ||
              toolName === 'notion_export'
            ) {
              const requestedCohortIds = new Set<string>();
              for (const listField of ['sampleIds', 'baselineIds', 'treatmentIds'] as const) {
                if (Array.isArray(args[listField])) {
                  for (const item of args[listField] as unknown[]) {
                    if (typeof item === 'string' && item.length > 0) requestedCohortIds.add(item);
                  }
                }
              }
              if (toolName === 'batch_normalize') {
                if (args.anchorBatchMap && typeof args.anchorBatchMap === 'object' && !Array.isArray(args.anchorBatchMap)) {
                  for (const v of Object.values(args.anchorBatchMap as Record<string, unknown>)) {
                    if (typeof v === 'string' && v.length > 0) requestedCohortIds.add(v);
                  }
                }
                if (args.sampleBatchMap && typeof args.sampleBatchMap === 'object' && !Array.isArray(args.sampleBatchMap)) {
                  for (const k of Object.keys(args.sampleBatchMap as Record<string, unknown>)) {
                    if (k.length > 0) requestedCohortIds.add(k);
                  }
                }
              }
              const isSingleSampleStats =
                toolName === 'stats' &&
                ((typeof args.sampleId === 'string' && args.sampleId.length > 0) ||
                  (typeof args.filePath === 'string' && args.filePath.length > 0) ||
                  args.format !== 'osi-handoff-v2');
              const isNonCohortNotionExport =
                toolName === 'notion_export' &&
                (args.includeComparison === false ||
                  (Array.isArray(args.baselineIds) &&
                    args.baselineIds.length > 0 &&
                    Array.isArray(args.treatmentIds) &&
                    args.treatmentIds.length > 0));

              if (requestedCohortIds.size > 0) {
                this.assertCohortFitsCap(requestedCohortIds.size, toolName);
              } else if (
                this.evictedWorkspaceSampleIds.size > 0 &&
                !isSingleSampleStats &&
                !isNonCohortNotionExport
              ) {
                throw new Error(
                  `SAMPLE_CACHE_LIMIT_EXCEEDED (DATASET_CAP_EXCEEDED): ${toolName} cannot run on an implicit partial cohort because ${this.evictedWorkspaceSampleIds.size} workspace sample(s) (${[...this.evictedWorkspaceSampleIds].join(', ')}) were evicted above maxCachedDatasets=${this.maxCachedDatasets}. Raise maxCachedDatasets or pass explicit sampleIds.`,
                );
              }
            }
            if (
              toolName === 'apply_template' &&
              this.evictedWorkspaceSampleIds.size > 0 &&
              typeof args.sampleId !== 'string' &&
              typeof args.filePath !== 'string'
            ) {
              throw new Error(
                `SAMPLE_CACHE_LIMIT_EXCEEDED (DATASET_CAP_EXCEEDED): apply_template requires an explicit sampleId when ${this.evictedWorkspaceSampleIds.size} workspace sample(s) (${[...this.evictedWorkspaceSampleIds].join(', ')}) were evicted above maxCachedDatasets=${this.maxCachedDatasets}.`,
              );
            }

            // Extract and pre-validate optional outPath for convert/plot before calling cyto-core
            const outPath =
              (toolName === 'convert' || toolName === 'plot') &&
              typeof args.outPath === 'string' &&
              args.outPath.length > 0
                ? args.outPath
                : undefined;
            if (outPath !== undefined) {
              delete args.outPath;
            }
            let validatedOut: { safeOut: string; relOut: string } | undefined;
            if (outPath !== undefined) {
              const safeOut = resolveSafeWorkspacePath(this.workspaceRoot, outPath);
              const relOut = this.toRelativePath(safeOut);
              assertSafeOutputTarget(
                toolName as 'plot' | 'convert',
                relOut,
                toolName === 'plot'
                  ? (typeof args.format === 'string' ? args.format : undefined)
                  : (typeof args.to === 'string' ? args.to : undefined),
              );
              if (
                (toolName === 'convert' && args.to === 'anndata') ||
                (toolName === 'plot' && args.format === 'osi-handoff-v2' && path.extname(relOut) === '')
              ) {
                if (fs.existsSync(safeOut) && !fs.statSync(safeOut).isDirectory()) {
                  throw new SecurityError(
                    `Output directory target "${relOut}" already exists as a non-directory`,
                    400,
                  );
                }
              }
              validatedOut = { safeOut, relOut };
            }

            // Support `unstained` alias alongside `unstainedId` for compensate/unmix
            if (
              (toolName === 'compensate' || toolName === 'unmix') &&
              typeof args.unstained === 'string' &&
              args.unstained.length > 0 &&
              !args.unstainedId
            ) {
              args.unstainedId = args.unstained;
              delete args.unstained;
            }

            let filePathJustLoaded = false;
            // Safe filePath loading with strict workspace path containment
            if (typeof args.filePath === 'string' && args.filePath.length > 0) {
              if (toolName === 'migrate') {
                const safePath = resolveSafeWorkspacePath(this.workspaceRoot, args.filePath);
                const ext = path.extname(safePath.toLowerCase());
                if (
                  !ALLOWED_MIGRATE_IN_EXTS.has(ext) &&
                  !safePath.toLowerCase().endsWith('.flowcyto.json') &&
                  !safePath.toLowerCase().endsWith('.flowcyto')
                ) {
                  throw new SecurityError(
                    `Disallowed migrate file extension "${ext || '(none)'}"`,
                    400,
                  );
                }
                assertFileSizeWithin(safePath, MAX_TEXT_FILE_BYTES, 'Migration artifact');
                const migBytes = readFileBytesZeroCopy(safePath);
                args.contentBytes = migBytes;
                args.content =
                  ext === '.xit' || ext === '.xitm' || ext === '.xitc' || ext === '.acs'
                    ? ''
                    : Buffer.from(migBytes.buffer, migBytes.byteOffset, migBytes.byteLength).toString('utf8');
                args.fileName = args.fileName ?? path.basename(safePath);
              } else {
                const loadedId = this.loadFileIntoContext(args.filePath);
                args.sampleId = loadedId;
                filePathJustLoaded = true;
              }
              delete args.filePath;
            }

            if (toolName === 'diff' && args.kind === 'workspace') {
              for (const [idField, wsField] of [
                ['leftId', 'leftWorkspace'],
                ['rightId', 'rightWorkspace'],
              ] as const) {
                const ref = args[idField];
                if (!args[wsField] && typeof ref === 'string' && ref.length > 0) {
                  if (ref === 'current' || ref === 'workspace://current') {
                    args[wsField] = this.context.workspace;
                  } else {
                    const safeWsPath = resolveSafeWorkspacePath(this.workspaceRoot, ref);
                    const lowerRef = safeWsPath.toLowerCase();
                    if (
                      !lowerRef.endsWith('.flowcyto.json') &&
                      !lowerRef.endsWith('.flowcyto') &&
                      !lowerRef.endsWith('.json')
                    ) {
                      throw new SecurityError(
                        `Workspace diff requires .flowcyto.json, .flowcyto, or .json files; got "${ref}"`,
                        400,
                      );
                    }
                    assertFileSizeWithin(safeWsPath, MAX_TEXT_FILE_BYTES, 'Workspace JSON');
                    args[wsField] = parseWorkspaceJson(fs.readFileSync(safeWsPath, 'utf8'));
                  }
                }
              }
            } else {
              // Reject path-traversal attempts & auto-load workspace-contained files in sample ref fields
              for (const field of ['sampleId', 'leftId', 'rightId'] as const) {
                const val = args[field];
                if (typeof val === 'string' && val.length > 0) {
                  args[field] = this.maybeAutoLoadSampleRef(val, { setActive: field === 'sampleId' });
                }
              }
              for (const field of ['fmoSampleId', 'unstainedId'] as const) {
                const val = args[field];
                if (typeof val === 'string' && val.length > 0) {
                  args[field] = this.maybeAutoLoadSampleRef(val, { setActive: false });
                }
              }
              for (const listField of ['sampleIds', 'baselineIds', 'treatmentIds'] as const) {
                if (Array.isArray(args[listField])) {
                  args[listField] = (args[listField] as unknown[]).map((item) =>
                    typeof item === 'string' && item.length > 0
                      ? this.maybeAutoLoadSampleRef(item, { setActive: false })
                      : item,
                  );
                }
              }
            }

            // Auto-load singleStainMap file paths for compensate & unmix without mutating activeSampleId
            if (
              (toolName === 'compensate' || toolName === 'unmix') &&
              args.singleStainMap &&
              typeof args.singleStainMap === 'object' &&
              !Array.isArray(args.singleStainMap)
            ) {
              const resolvedMap: Record<string, string> = Object.create(null);
              for (const [ch, refVal] of Object.entries(
                args.singleStainMap as Record<string, unknown>,
              )) {
                if (ch === '__proto__' || ch === 'constructor' || ch === 'prototype') continue;
                if (typeof refVal === 'string' && refVal.length > 0) {
                  resolvedMap[ch] = this.maybeAutoLoadSampleRef(refVal, { setActive: false });
                }
              }
              args.singleStainMap = resolvedMap;
            }

            if (toolName === 'batch_normalize') {
              const load = (ref: string): string => this.maybeAutoLoadSampleRef(ref, { setActive: false });
              const mapEntries = (
                field: 'anchorBatchMap' | 'sampleBatchMap',
                fn: (key: string, value: string) => [string, string],
              ): void => {
                const map = args[field];
                if (!map || typeof map !== 'object' || Array.isArray(map)) return;
                const entries = Object.entries(map as Record<string, unknown>);
                // Leave malformed maps untouched for schema validation to report
                if (!entries.every((e): e is [string, string] => typeof e[1] === 'string' && e[1].length > 0)) return;
                args[field] = Object.fromEntries(entries.map(([k, v]) => fn(k, v as string)));
              };
              mapEntries('anchorBatchMap', (batchId, ref) => [batchId, load(ref)]);
              mapEntries('sampleBatchMap', (ref, batchId) => [load(ref), batchId]);
            }

            // Require explicit fmoSampleId on gate(action="check_fmo") so we never self-check the biological sample
            if (
              toolName === 'gate' &&
              args.action === 'check_fmo' &&
              (typeof args.fmoSampleId !== 'string' || args.fmoSampleId.trim().length === 0)
            ) {
              throw new Error('gate(action="check_fmo") requires fmoSampleId pointing to an FMO control sample');
            }

            // Deterministically resolve explicit sampleId (rejecting ambiguous $FIL collisions
            // instead of letting cyto-core scan datasets in LRU-mutated Map order).
            if (
              typeof args.sampleId === 'string' &&
              args.sampleId.length > 0 &&
              toolName !== 'diff' &&
              toolName !== 'migrate' &&
              toolName !== 'analyze_study' &&
              toolName !== 'compare_samples'
            ) {
              const resolvedEntry = this.resolveDatasetEntry(args.sampleId);
              args.sampleId = resolvedEntry.key;
            }

            // Validate explicit gateId exists in workspace (global or per-sample sampleGates) before evaluating
            if (
              (toolName === 'plot' ||
                toolName === 'dimred' ||
                toolName === 'cell_cycle' ||
                toolName === 'proliferation') &&
              typeof args.gateId === 'string' &&
              args.gateId.length > 0
            ) {
              const allKnownGateIds = new Set(this.context.workspace.gates.map((g) => g.id));
              for (const sgList of Object.values(this.context.workspace.sampleGates ?? {})) {
                for (const sg of sgList) allKnownGateIds.add(sg.id);
              }
              if (!allKnownGateIds.has(args.gateId)) {
                throw new Error(`Gate "${args.gateId}" not found in workspace`);
              }
            }

            let rawResult: any;
            if (toolName === 'plot' && args.format === 'osi-handoff-v2') {
              const parsedPlot = TOOL_SCHEMAS.plot.parse(args);
              if (parsedPlot.xChannel.trim().length === 0) {
                throw new Error('plot xChannel must not be empty');
              }
              const { key: plotKey, dataset: rawDs } = this.resolveDatasetEntry(parsedPlot.sampleId);
              const resolvedSample = this.resolveSampleGatesForKey(rawDs, plotKey);
              const {
                dataset: ds,
                compensated,
                compMatrix,
                unmixed,
                unmixingModel,
              } = this.getEvaluatedDataset(rawDs, resolvedSample.sampleRef?.id ?? plotKey);
              const trueRawDs = this.derivedRawDatasets.get(rawDs) ?? rawDs;
              const rootMask = parsedPlot.excludeQc ? runTimeSeriesQc(trueRawDs).mask : null;
              let mask: Uint8Array | null = rootMask;
              if (typeof parsedPlot.gateId === 'string' && parsedPlot.gateId.length > 0) {
                const ev = evaluateGateDag(ds, resolvedSample.gates, {
                  transforms: resolvedSample.transforms,
                  compensationMatrices: this.context.workspace.compensationMatrices,
                  unmixingModels: this.context.workspace.unmixingModels,
                  uncompensatedDataset: trueRawDs,
                  rootMask,
                });
                mask = ev.masks.get(parsedPlot.gateId) ?? null;
                if (!mask) {
                  throw new Error(`Gate "${parsedPlot.gateId}" not found in workspace`);
                }
              }
              const maskDigest = computeMaskDigest(mask, ds.eventCount);
              const xIdx = resolveChannelIndex(ds, parsedPlot.xChannel);
              const xChName = xIdx >= 0 ? ds.channels[xIdx].name : parsedPlot.xChannel;
              const xTransform =
                parsedPlot.xTransform ??
                resolvedSample.transforms[xChName] ??
                resolvedSample.transforms[parsedPlot.xChannel];

              let yChName = parsedPlot.yChannel;
              let yTransform = parsedPlot.yTransform;
              if (parsedPlot.yChannel) {
                const yIdx = resolveChannelIndex(ds, parsedPlot.yChannel);
                yChName = yIdx >= 0 ? ds.channels[yIdx].name : parsedPlot.yChannel;
                yTransform =
                  yTransform ??
                  resolvedSample.transforms[yChName] ??
                  resolvedSample.transforms[parsedPlot.yChannel];
              }

              let rawFileBytes: Uint8Array | undefined;
              const relSamplePath = this.samplePaths.get(plotKey);
              if (relSamplePath) {
                try {
                  const safeSamplePath = resolveSafeWorkspacePath(this.workspaceRoot, relSamplePath);
                  if (fs.existsSync(safeSamplePath) && fs.statSync(safeSamplePath).isFile()) {
                    rawFileBytes = readFileBytesZeroCopy(safeSamplePath);
                  }
                } catch {
                  rawFileBytes = undefined;
                }
              }

              const bundle = exportOsiSvgPanelHandoffV2({
                dataset: ds,
                rawDataset: trueRawDs,
                rawFileBytes,
                plot: {
                  xChannel: xChName,
                  yChannel: yChName,
                  xTransform,
                  yTransform,
                  plotType: parsedPlot.plotType,
                  theme: parsedPlot.theme === 'dark' ? 'dark' : 'light',
                  colormap: parsedPlot.colormap as ColormapName | undefined,
                  gates: resolvedSample.gates,
                  mask,
                },
                transforms: resolvedSample.transforms,
                excludeQc: Boolean(parsedPlot.excludeQc),
                rootMask: rootMask ?? undefined,
                toApp: parsedPlot.toApp ?? 'figsmith',
                label: parsedPlot.label,
                compensation: compensated ? compMatrix : undefined,
                compensationMatrices: this.context.workspace.compensationMatrices,
                unmixing: unmixed ? unmixingModel : undefined,
                unmixingModels: this.context.workspace.unmixingModels,
              });
              rawResult = {
                format: 'osi-handoff-v2',
                maskDigest,
                payloadContract: bundle.envelope.payloadContract,
                envelope: bundle.envelope,
                envelopeCanonicalJson: bundle.envelopeCanonicalJson,
                envelopeSha256: bundle.envelopeSha256,
                cleanSha256: bundle.envelope.cleanSha256,
                payloadBytes: bundle.payloadBytes,
                content: bundle.payload,
              };
            } else if (toolName === 'plot' && args.format === 'png') {
              const parsedPlot = TOOL_SCHEMAS.plot.parse({ ...args, format: 'svg' });
              if (parsedPlot.xChannel.trim().length === 0) {
                throw new Error('plot xChannel must not be empty');
              }
              const { key: plotKey, dataset: rawDs } = this.resolveDatasetEntry(parsedPlot.sampleId);
              const resolvedSample = this.resolveSampleGatesForKey(rawDs, plotKey);
              const { dataset: ds } = this.getEvaluatedDataset(
                rawDs,
                resolvedSample.sampleRef?.id ?? plotKey,
              );
              const trueRawDs = this.derivedRawDatasets.get(rawDs) ?? rawDs;
              const rootMask = parsedPlot.excludeQc ? runTimeSeriesQc(trueRawDs).mask : null;
              let mask: Uint8Array | null = rootMask;
              if (typeof parsedPlot.gateId === 'string' && parsedPlot.gateId.length > 0) {
                const ev = evaluateGateDag(ds, resolvedSample.gates, {
                  transforms: resolvedSample.transforms,
                  compensationMatrices: this.context.workspace.compensationMatrices,
                  unmixingModels: this.context.workspace.unmixingModels,
                  uncompensatedDataset: trueRawDs,
                  rootMask,
                });
                mask = ev.masks.get(parsedPlot.gateId) ?? null;
                if (!mask) {
                  throw new Error(`Gate "${parsedPlot.gateId}" not found in workspace`);
                }
              }
              const maskDigest = computeMaskDigest(mask, ds.eventCount);
              const xIdx = resolveChannelIndex(ds, parsedPlot.xChannel);
              const xChName = xIdx >= 0 ? ds.channels[xIdx].name : parsedPlot.xChannel;
              const xTransform =
                parsedPlot.xTransform ??
                resolvedSample.transforms[xChName] ??
                resolvedSample.transforms[parsedPlot.xChannel];

              let yChName = parsedPlot.yChannel;
              let yTransform = parsedPlot.yTransform;
              if (parsedPlot.yChannel) {
                const yIdx = resolveChannelIndex(ds, parsedPlot.yChannel);
                yChName = yIdx >= 0 ? ds.channels[yIdx].name : parsedPlot.yChannel;
                yTransform =
                  yTransform ??
                  resolvedSample.transforms[yChName] ??
                  resolvedSample.transforms[parsedPlot.yChannel];
              }

              const bytes = exportPlotPng(ds, {
                xChannel: xChName,
                yChannel: yChName,
                xTransform,
                yTransform,
                plotType: parsedPlot.plotType,
                theme: parsedPlot.theme === 'dark' ? 'dark' : 'light',
                colormap: parsedPlot.colormap as ColormapName | undefined,
                size: 512,
                gates: resolvedSample.gates,
                mask,
              });
              rawResult = { format: 'png', maskDigest, byteLength: bytes.length, bytes };
            } else if (toolName === 'analyze_study') {
              // Safely single-compensate datasets ONCE while running PeacoQC on RAW pre-compensation data
              const requestedIds = Array.isArray(args.sampleIds) && args.sampleIds.length > 0
                ? (args.sampleIds as string[])
                : Array.from(this.context.datasets.keys());
              const primaryRawEntry =
                requestedIds
                  .map((k) => ({ id: k, ds: this.context.datasets.get(k) }))
                  .find((e) => e.ds && classifySampleRole(e.ds) === 'sample') ??
                requestedIds
                  .map((k) => ({ id: k, ds: this.context.datasets.get(k) }))
                  .find((e) => e.ds);

              let effectiveComp: CompensationMatrix | undefined;
              if (primaryRawEntry?.ds) {
                const pDs = primaryRawEntry.ds;
                const matchedWsComp = this.selectCompMatrixForDataset(pDs, primaryRawEntry.id);
                if (matchedWsComp) {
                  effectiveComp = matchedWsComp;
                } else if (
                  this.context.workspace.compensationMatrices.length === 0 &&
                  pDs.spillover &&
                  pDs.modality === 'conventional' &&
                  !isDatasetAlreadyCompensated(pDs)
                ) {
                  effectiveComp = buildCompensationMatrix(
                    pDs.spillover,
                    `embedded_${pDs.sampleName}`,
                    `${pDs.sampleName} Embedded`,
                  );
                }
              }

              const allCompCompatible =
                !effectiveComp ||
                Array.from(this.context.datasets.values()).every(
                  (ds) =>
                    isDatasetAlreadyCompensated(ds) ||
                    ds.modality !== 'conventional' ||
                    canApplyCompMatrix(ds, effectiveComp!),
                );

              const evalDatasets = new Map<string, FcsDataset>();
              const studyDatasets = new Map<string, FcsDataset>();
              let anyCompensated = false;
              const fmoChannels: string[] = [];
              for (const [k, rawDs] of this.context.datasets.entries()) {
                let compDs = rawDs;
                if (isDatasetAlreadyCompensated(rawDs)) {
                  anyCompensated = true;
                } else if (effectiveComp && canApplyCompMatrix(rawDs, effectiveComp)) {
                  compDs = applyCompensation(rawDs, effectiveComp);
                  anyCompensated = true;
                }
                evalDatasets.set(k, compDs);
                if (allCompCompatible && (!effectiveComp || primaryRawEntry?.ds?.modality === 'conventional')) {
                  studyDatasets.set(k, { ...rawDs, spillover: undefined });
                } else {
                  studyDatasets.set(k, { ...compDs, spillover: undefined });
                }
                if (primaryRawEntry?.ds && classifySampleRole(rawDs) === 'fmo') {
                  const chName = inferFmoChannel(rawDs, primaryRawEntry.ds);
                  if (chName) fmoChannels.push(chName);
                }
              }

              const wsProxy = {
                ...this.context.workspace,
                compensationMatrices:
                  allCompCompatible && effectiveComp && primaryRawEntry?.ds?.modality === 'conventional'
                    ? [effectiveComp]
                    : ([] as CompensationMatrix[]),
                gates: [...this.context.workspace.gates],
                provenance: [...this.context.workspace.provenance],
              };
              rawResult = executeCytoTool(toolName, args, {
                datasets: studyDatasets,
                workspace: wsProxy,
                activeSampleId: this.context.activeSampleId,
              });

              if (args.applyToWorkspace !== false) {
                this.context.workspace.gates = wsProxy.gates;
                this.context.workspace.provenance = wsProxy.provenance;
                if (
                  effectiveComp &&
                  !this.context.workspace.compensationMatrices.some((m) => m.id === effectiveComp!.id)
                ) {
                  this.context.workspace.compensationMatrices.push(effectiveComp);
                }
              }

              if (rawResult && typeof rawResult === 'object') {
                const primaryRaw = this.context.datasets.get(rawResult.primarySampleId) ?? primaryRawEntry?.ds;
                if (primaryRaw && !allCompCompatible) {
                  const minGood = typeof args.minGoodFraction === 'number' ? args.minGoodFraction : undefined;
                  rawResult.qc = runTimeSeriesQc(primaryRaw, { minGoodFraction: minGood });
                }
                rawResult.compensationApplied = anyCompensated;
                const primaryEvalDs = evalDatasets.get(rawResult.primarySampleId) ?? primaryRaw;
                if (primaryEvalDs) {
                  rawResult.diagnostics = sanitizeDiagnostics(
                    diagnosePanel(primaryEvalDs, {
                      comp: effectiveComp,
                      model: this.selectUnmixModelForDataset(primaryRaw ?? primaryEvalDs, rawResult.primarySampleId),
                      transforms: this.context.workspace.transforms,
                      fmoChannels,
                      qc: rawResult.qc,
                    }),
                  );
                }
              }
            } else if (toolName === 'verify_reproducibility') {
              const parsedVerify = TOOL_SCHEMAS.verify_reproducibility.parse(args);
              const { key, dataset: rawDs } = this.resolveDatasetEntry(parsedVerify.sampleId);
              const resolvedSample = this.resolveSampleGatesForKey(rawDs, key);
              const { dataset, compensated, compMatrix, unmixed, unmixingModel } =
                this.getEvaluatedDataset(rawDs, resolvedSample.sampleRef?.id ?? key);
              const trueRawDs = this.derivedRawDatasets.get(rawDs) ?? rawDs;
              const relPath = this.samplePaths.get(key);
              let fileBytes: Uint8Array | undefined;
              let missingDiskError: string | undefined;
              if (relPath) {
                try {
                  const safePath = resolveSafeWorkspacePath(this.workspaceRoot, relPath);
                  if (fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
                    fileBytes = readFileBytesZeroCopy(safePath);
                  } else {
                    missingDiskError = `Backing FCS/LMD file "${path.basename(relPath)}" is missing on disk; rawBytesReplay cannot be verified`;
                  }
                } catch (err) {
                  missingDiskError = `Failed to read backing FCS/LMD file "${path.basename(relPath)}" on disk: ${err instanceof Error ? err.message : String(err)}`;
                }
              }
              const excludeQc = Boolean(parsedVerify.excludeQc);
              const rootMask = excludeQc ? runTimeSeriesQc(trueRawDs).mask : undefined;
              const verifyRes = verifyGatingReproducibility({
                dataset,
                rawDataset: trueRawDs,
                gates: resolvedSample.gates,
                transforms: resolvedSample.transforms,
                compensation: compensated && compMatrix ? compMatrix : undefined,
                unmixing: unmixed && unmixingModel ? unmixingModel : undefined,
                compensationMatrices: this.context.workspace.compensationMatrices,
                unmixingModels: this.context.workspace.unmixingModels,
                workspace: this.context.workspace,
                fileBytes,
                repeats: parsedVerify.repeats,
                excludeQc,
                rootMask,
              });
              if (missingDiskError) {
                verifyRes.passed = false;
                verifyRes.checks.rawBytesReplay = {
                  passed: false,
                  checkedGates: resolvedSample.gates.length,
                  maxEventDrift: -1,
                  detail: missingDiskError,
                };
                verifyRes.summary = `FAIL: ${verifyRes.sampleName} failed reproducibility audit (raw-bytes-replay: ${missingDiskError})`;
              }
              rawResult = verifyRes;
            } else if (toolName === 'diagnose_panel') {
              const parsedDiag = TOOL_SCHEMAS.diagnose_panel.parse(args);
              const { key: diagKey, dataset: rawDs } = this.resolveDatasetEntry(parsedDiag.sampleId);
              const { dataset: evalDs, compensated, compMatrix, unmixed, unmixingModel } =
                this.getEvaluatedDataset(rawDs, diagKey);
              let fmoChannels = parsedDiag.fmoChannels;
              if (!fmoChannels || fmoChannels.length === 0) {
                const autoFmo: string[] = [];
                for (const [, cand] of this.context.datasets.entries()) {
                  if (classifySampleRole(cand) === 'fmo') {
                    const ch = inferFmoChannel(cand, rawDs);
                    if (ch) autoFmo.push(ch);
                  }
                }
                if (autoFmo.length > 0) fmoChannels = autoFmo;
              }
              const qc = runTimeSeriesQc(rawDs);
              rawResult = sanitizeDiagnostics(
                diagnosePanel(evalDs, {
                  comp: compensated && compMatrix ? compMatrix : undefined,
                  model: unmixed && unmixingModel ? unmixingModel : undefined,
                  transforms: this.context.workspace.transforms,
                  fmoChannels,
                  marginWarnFraction: parsedDiag.marginWarnFraction,
                  ssmWarnThreshold: parsedDiag.ssmWarnThreshold,
                  qc,
                }),
              );
            } else if (toolName === 'stats' && (args.excludeQc === true || args.format === 'osi-handoff-v2')) {
              const parsedStats = TOOL_SCHEMAS.stats.parse(args);
              const fmt = parsedStats.format ?? 'json';
              if (fmt === 'osi-handoff-v2') {
                const targetRefs =
                  parsedStats.sampleIds && parsedStats.sampleIds.length > 0
                    ? parsedStats.sampleIds
                    : [parsedStats.sampleId];
                const handoffSamples: OsiPopulationSampleInput[] = [];
                const resolvedSamples: Array<ReturnType<typeof resolveWorkspaceSampleGates>> = [];
                let activeComp: CompensationMatrix | undefined;
                let activeUnmix: SpectralUnmixingModel | undefined;
                let anySampleCompensated = false;
                let allHaveDiskRawSha = true;
                for (const ref of targetRefs) {
                  const { key: sKey, dataset: rawDs } = this.resolveDatasetEntry(ref);
                  const resolvedSample = this.resolveSampleGatesForKey(rawDs, sKey);
                  resolvedSamples.push(resolvedSample);
                  const evalInfo = this.getEvaluatedDataset(
                    rawDs,
                    resolvedSample.sampleRef?.id ?? sKey,
                  );
                  const trueRawDs = this.derivedRawDatasets.get(rawDs) ?? rawDs;
                  if (evalInfo.compensated) {
                    anySampleCompensated = true;
                    if (evalInfo.compMatrix && !activeComp) {
                      activeComp = evalInfo.compMatrix;
                    }
                  }
                  if (evalInfo.unmixed && evalInfo.unmixingModel && !activeUnmix) {
                    activeUnmix = evalInfo.unmixingModel;
                  }
                  const qcRes = parsedStats.excludeQc ? runTimeSeriesQc(trueRawDs) : undefined;
                  const sampleStats = computePopulationStats(
                    evalInfo.dataset,
                    resolvedSample.gates,
                    {
                      channels: parsedStats.channels,
                      transforms: resolvedSample.transforms,
                      rootMask: qcRes ? qcRes.mask : null,
                      includeRoot: false,
                    },
                  );
                  let rawSha256: string | undefined;
                  const relPath = this.samplePaths.get(sKey);
                  if (relPath) {
                    try {
                      const safePath = resolveSafeWorkspacePath(this.workspaceRoot, relPath);
                      if (fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
                        rawSha256 = sha256Hex(readFileBytesZeroCopy(safePath));
                      }
                    } catch {
                      rawSha256 = undefined;
                    }
                  }
                  if (!rawSha256) allHaveDiskRawSha = false;
                  handoffSamples.push({
                    sampleId: sKey,
                    sampleName: this.getSafeSampleName(evalInfo.dataset, sKey),
                    dataset: evalInfo.dataset,
                    rawDataset: trueRawDs,
                    ...(rawSha256 ? { rawSha256 } : {}),
                    stats: sampleStats,
                    ...(qcRes ? { rootMask: qcRes.mask, qcPassed: qcRes.passed } : {}),
                  });
                }
                const primaryGates =
                  resolvedSamples.length === 1
                    ? resolvedSamples[0].gates
                    : this.context.workspace.gates;
                const primaryTransforms =
                  resolvedSamples.length === 1
                    ? resolvedSamples[0].transforms
                    : this.context.workspace.transforms;
                const effectiveHandoffMetadata =
                  this.privacyTier === 'summary_only'
                    ? this.redactSampleMetadataForSummaryOnly(this.context.workspace.sampleMetadata)
                    : this.context.workspace.sampleMetadata;
                const bundle = exportOsiPopulationHandoffV2({
                  samples: handoffSamples,
                  gates: primaryGates,
                  transforms: primaryTransforms,
                  sampleMetadata: effectiveHandoffMetadata,
                  studyTitle: parsedStats.studyTitle ?? this.context.workspace.name,
                  qcFilterApplied: Boolean(parsedStats.excludeQc),
                  compensation: activeComp,
                  compensationMatrices: this.context.workspace.compensationMatrices,
                  compensationApplied: anySampleCompensated,
                  unmixing: activeUnmix,
                  unmixingModels: this.context.workspace.unmixingModels,
                  toApp: parsedStats.toApp ?? 'sigcurve',
                  payloadFormat: parsedStats.payloadFormat ?? 'json',
                  // Never let caller-supplied rawInputSha256s overwrite verified on-disk FCS SHA-256s
                  rawInputSha256s: allHaveDiskRawSha ? undefined : parsedStats.rawInputSha256s,
                });
                const returnedStats =
                  this.privacyTier === 'summary_only'
                    ? redactPopulationStatsForSummaryOnly(handoffSamples[0]?.stats ?? [])
                    : (handoffSamples[0]?.stats ?? []);
                rawResult = {
                  format: 'osi-handoff-v2',
                  sampleName: handoffSamples[0]?.sampleName ?? 'Sample',
                  excludeQc: Boolean(parsedStats.excludeQc),
                  envelope: bundle.envelope,
                  envelopeCanonicalJson: bundle.envelopeCanonicalJson,
                  envelopeSha256: bundle.envelopeSha256,
                  table: bundle.table,
                  csv: bundle.csv,
                  stats: returnedStats,
                };
              } else {
                const { key: statsKey, dataset: rawDs } = this.resolveDatasetEntry(parsedStats.sampleId);
                const resolvedSample = this.resolveSampleGatesForKey(rawDs, statsKey);
                const { dataset: evalDs } = this.getEvaluatedDataset(
                  rawDs,
                  resolvedSample.sampleRef?.id ?? statsKey,
                );
                const trueRawDs = this.derivedRawDatasets.get(rawDs) ?? rawDs;
                const rootMask = runTimeSeriesQc(trueRawDs).mask;
                const stats = computePopulationStats(evalDs, resolvedSample.gates, {
                  channels: parsedStats.channels,
                  transforms: resolvedSample.transforms,
                  rootMask,
                });
                if (fmt === 'csv' || fmt === 'tsv') {
                  rawResult = {
                    sampleName: evalDs.sampleName,
                    format: fmt,
                    excludeQc: true,
                    text: exportStatsTable(stats, fmt, evalDs.sampleName),
                    stats,
                  };
                } else if (fmt === 'prism') {
                  rawResult = {
                    sampleName: evalDs.sampleName,
                    format: 'prism',
                    excludeQc: true,
                    text: exportPrismPzfx([
                      { groupName: 'All Samples', samples: [{ sampleName: evalDs.sampleName, stats }] },
                    ]),
                    stats,
                  };
                } else {
                  rawResult = {
                    sampleName: evalDs.sampleName,
                    format: 'json',
                    excludeQc: true,
                    stats,
                  };
                }
              }
            } else if (toolName === 'convert') {
              const parsedConvert = TOOL_SCHEMAS.convert.parse(args);
              const { key: convKey, dataset: rawDs } = this.resolveDatasetEntry(parsedConvert.sampleId);
              const resolvedSample = this.resolveSampleGatesForKey(rawDs, convKey);
              const { dataset: evalDs, compensated, unmixed } = this.getEvaluatedDataset(
                rawDs,
                resolvedSample.sampleRef?.id ?? convKey,
              );
              const trueRawDs = this.derivedRawDatasets.get(rawDs) ?? rawDs;
              const rootMask = parsedConvert.excludeQc ? runTimeSeriesQc(trueRawDs).mask : null;
              let mask: Uint8Array | null = rootMask;
              let gateName: string | undefined;
              if (parsedConvert.gateId) {
                const targetGate = resolvedSample.gates.find((g) => g.id === parsedConvert.gateId);
                if (!targetGate) {
                  throw new Error(`Gate "${parsedConvert.gateId}" not found in workspace`);
                }
                gateName = targetGate.name;
                const ev = evaluateGateDag(evalDs, resolvedSample.gates, {
                  transforms: resolvedSample.transforms,
                  compensationMatrices: this.context.workspace.compensationMatrices,
                  unmixingModels: this.context.workspace.unmixingModels,
                  uncompensatedDataset: trueRawDs,
                  rootMask,
                });
                mask = ev.masks.get(parsedConvert.gateId) ?? rootMask;
              }
              const maskDigest = computeMaskDigest(mask, evalDs.eventCount);
              const targetBaseDs = parsedConvert.raw ? rawDs : evalDs;
              const subsetNeeded = Boolean(
                mask || parsedConvert.maxEvents !== undefined || parsedConvert.gateId || parsedConvert.excludeQc,
              );
              const preparedDs = subsetNeeded
                ? subsetDataset(targetBaseDs, mask, {
                    gateName,
                    gateId: parsedConvert.gateId,
                    qcExcluded: Boolean(parsedConvert.excludeQc),
                    maxEvents: parsedConvert.maxEvents,
                  })
                : targetBaseDs;
              const convCtx: CytoToolContext = {
                datasets: new Map([[convKey, preparedDs]]),
                activeSampleId: convKey,
                workspace: this.context.workspace,
              };
              const baseRes = executeCytoTool(
                'convert',
                { sampleId: convKey, to: parsedConvert.to },
                convCtx,
              ) as Record<string, unknown>;
              rawResult = {
                ...baseRes,
                eventCount: preparedDs.eventCount,
                parentEventCount: rawDs.eventCount,
                gateId: parsedConvert.gateId ?? null,
                gateName: gateName ?? null,
                excludeQc: Boolean(parsedConvert.excludeQc),
                compensated: !parsedConvert.raw && (compensated || isDatasetAlreadyCompensated(evalDs)),
                unmixed: !parsedConvert.raw && unmixed,
                maskDigest,
              };
            } else if (toolName === 'batch_normalize') {
              rawResult = this.executeBatchNormalize(args);
            } else if (
              toolName === 'stats' ||
              toolName === 'plot' ||
              toolName === 'compare_samples' ||
              toolName === 'cohort_highdim' ||
              toolName === 'cohort_stats' ||
              toolName === 'notion_export' ||
              toolName === 'dimred' ||
              toolName === 'cell_cycle' ||
              toolName === 'proliferation' ||
              toolName === 'propose_gates' ||
              toolName === 'apply_template' ||
              (toolName === 'gate' && (args.action === 'evaluate' || args.action === 'check_fmo'))
            ) {
              if (
                toolName === 'cohort_highdim' &&
                this.privacyTier === 'summary_only' &&
                args.includeEventData === true
              ) {
                throw new SecurityError(
                  'PRIVACY_TIER_VIOLATION: cohort_highdim(includeEventData=true) is disallowed under privacyTier="summary_only" to prevent single-cell event reconstruction; omit includeEventData or set privacyTier="open_local_default"',
                  403,
                );
              }
              const evalCtx = this.buildCompensatedContext();
              rawResult = executeCytoTool(toolName, args, evalCtx);
              if (toolName === 'notion_export' && rawResult && typeof rawResult === 'object') {
                // Ensure generated CLI command inside notion_export Markdown uses single-quoted escaping
                const { dataset: activeDs } = this.resolveDatasetEntry(args.sampleId);
                const unsafeCmd = `flowcyto analyze "${activeDs.sampleName}" --workspace study.flowcyto.json --json`;
                const safeCmd = `flowcyto analyze ${shellSingleQuote(activeDs.sampleName)} --workspace study.flowcyto.json --json`;
                if (typeof rawResult.markdown === 'string') {
                  rawResult.markdown = rawResult.markdown.replaceAll(unsafeCmd, safeCmd);
                }
              }
            } else {
              const sourceKeyBefore =
                toolName === 'compensate' || toolName === 'unmix'
                  ? (typeof args.sampleId === 'string' && args.sampleId.length > 0
                      ? args.sampleId
                      : this.context.activeSampleId)
                  : undefined;
              rawResult = executeCytoTool(toolName, args, this.context);
              // Persist per-sample compensation/unmixing bindings & derived outputSampleId refs
              if (toolName === 'compensate' && rawResult && typeof rawResult === 'object') {
                const outId = typeof rawResult.outputSampleId === 'string' ? rawResult.outputSampleId : undefined;
                const comp = this.context.workspace.compensationMatrices.at(-1);
                if (comp) {
                  const srcRef = sourceKeyBefore
                    ? this.context.workspace.samples.find(
                        (s) => s.id === sourceKeyBefore || s.name === sourceKeyBefore,
                      )
                    : undefined;
                  if (srcRef) srcRef.compensationId = comp.id;
                  const srcPath =
                    (sourceKeyBefore ? this.samplePaths.get(sourceKeyBefore) : undefined) ??
                    srcRef?.filePath;
                  if (outId) {
                    const outDs = this.context.datasets.get(outId);
                    const srcDs = sourceKeyBefore ? this.context.datasets.get(sourceKeyBefore) : undefined;
                    if (outDs && srcDs) {
                      this.derivedRawDatasets.set(outDs, this.derivedRawDatasets.get(srcDs) ?? srcDs);
                    }
                    if (srcPath) this.samplePaths.set(outId, srcPath);
                    const existingOutIdx = this.context.workspace.samples.findIndex((s) => s.id === outId);
                    const outRef = {
                      id: outId,
                      name: outDs?.sampleName ?? outId,
                      ...(srcPath ? { filePath: srcPath } : {}),
                      groupId: srcRef?.groupId ?? 'all_samples',
                      modality: outDs?.modality ?? srcRef?.modality ?? 'conventional',
                      ...(srcRef?.role ? { role: srcRef.role } : {}),
                      compensationId: comp.id,
                      eventCount: outDs?.eventCount ?? srcRef?.eventCount,
                    };
                    if (existingOutIdx >= 0) {
                      this.context.workspace.samples[existingOutIdx] = outRef;
                    } else {
                      this.context.workspace.samples.push(outRef);
                    }
                    const lastProv = this.context.workspace.provenance.at(-1);
                    if (lastProv && lastProv.tool === 'compensate') {
                      lastProv.params = {
                        ...(lastProv.params ?? {}),
                        derivedFromSampleId: sourceKeyBefore,
                        outputSampleId: outId,
                        compensationId: comp.id,
                      };
                    }
                  }
                }
              } else if (toolName === 'unmix' && rawResult && typeof rawResult === 'object') {
                const outId = typeof rawResult.outputSampleId === 'string' ? rawResult.outputSampleId : undefined;
                const model = this.context.workspace.unmixingModels.at(-1);
                if (model) {
                  const srcRef = sourceKeyBefore
                    ? this.context.workspace.samples.find(
                        (s) => s.id === sourceKeyBefore || s.name === sourceKeyBefore,
                      )
                    : undefined;
                  if (srcRef) srcRef.unmixingId = model.id;
                  const srcPath =
                    (sourceKeyBefore ? this.samplePaths.get(sourceKeyBefore) : undefined) ??
                    srcRef?.filePath;
                  if (outId) {
                    const outDs = this.context.datasets.get(outId);
                    const srcDs = sourceKeyBefore ? this.context.datasets.get(sourceKeyBefore) : undefined;
                    if (outDs && srcDs) {
                      this.derivedRawDatasets.set(outDs, this.derivedRawDatasets.get(srcDs) ?? srcDs);
                    }
                    if (srcPath) this.samplePaths.set(outId, srcPath);
                    const existingOutIdx = this.context.workspace.samples.findIndex((s) => s.id === outId);
                    const outRef = {
                      id: outId,
                      name: outDs?.sampleName ?? outId,
                      ...(srcPath ? { filePath: srcPath } : {}),
                      groupId: srcRef?.groupId ?? 'all_samples',
                      modality: outDs?.modality ?? 'spectral',
                      ...(srcRef?.role ? { role: srcRef.role } : {}),
                      unmixingId: model.id,
                      eventCount: outDs?.eventCount ?? srcRef?.eventCount,
                    };
                    if (existingOutIdx >= 0) {
                      this.context.workspace.samples[existingOutIdx] = outRef;
                    } else {
                      this.context.workspace.samples.push(outRef);
                    }
                    const lastProv = this.context.workspace.provenance.at(-1);
                    if (lastProv && lastProv.tool === 'unmix') {
                      lastProv.params = {
                        ...(lastProv.params ?? {}),
                        derivedFromSampleId: sourceKeyBefore,
                        outputSampleId: outId,
                        unmixingId: model.id,
                      };
                    }
                  }
                }
              }
              if (toolName === 'compensate' || toolName === 'unmix') {
                const producedOutId =
                  rawResult && typeof rawResult === 'object' && typeof rawResult.outputSampleId === 'string'
                    ? rawResult.outputSampleId
                    : undefined;
                if (producedOutId && this.context.datasets.has(producedOutId)) {
                  this.datasetAccessOrder.set(producedOutId, ++this.accessCounter);
                  this.evictedWorkspaceSampleIds.delete(producedOutId);
                }
                // Narrow post-call protection to source + derived output so temporary single-stain/unstained controls
                // loaded only for matrix/signature extraction are evicted before pinned cohort samples.
                this.activeCallProtectedKeys = new Set(
                  [sourceKeyBefore, producedOutId].filter((v): v is string => Boolean(v)),
                );
              }
              this.enforceDatasetCacheLimit();
            }

            // If outPath was supplied on convert/plot, write directly inside workspaceRoot to avoid inline base64
            let inlinePngBytes: Uint8Array | undefined;
            let inlinePngMeta: Record<string, unknown> | undefined;
            let safeResult: unknown;
            if (validatedOut !== undefined) {
              const { safeOut, relOut } = validatedOut;
              let writtenBytes = 0;
              let effectiveRelOut = relOut;
              if (
                toolName === 'plot' &&
                rawResult?.format === 'osi-handoff-v2' &&
                path.extname(relOut) === '' &&
                rawResult.envelope &&
                typeof rawResult.envelopeCanonicalJson === 'string' &&
                rawResult.payloadBytes instanceof Uint8Array
              ) {
                const persisted = this.persistOsiVaultHandoffDir(
                  safeOut,
                  rawResult.envelope as { handoffId: string; fileName: string },
                  rawResult.envelopeCanonicalJson,
                  rawResult.payloadBytes,
                );
                effectiveRelOut = persisted.bundleRelDir;
                writtenBytes = persisted.bytes;
                safeResult = {
                  format: 'osi-handoff-v2',
                  payloadContract: rawResult.payloadContract,
                  maskDigest: rawResult.maskDigest,
                  envelope: rawResult.envelope,
                  envelopeCanonicalJson: rawResult.envelopeCanonicalJson,
                  envelopeSha256: rawResult.envelopeSha256,
                  cleanSha256: rawResult.cleanSha256,
                  outPath: effectiveRelOut,
                  bytes: writtenBytes,
                };
              } else {
                if (
                  toolName === 'plot' &&
                  rawResult?.format === 'osi-handoff-v2' &&
                  relOut.toLowerCase().endsWith('.json')
                ) {
                  writtenBytes = writeFileAtomic(
                    safeOut,
                    JSON.stringify(
                      {
                        format: 'osi-handoff-v2',
                        payloadContract: rawResult.payloadContract,
                        maskDigest: rawResult.maskDigest,
                        envelope: rawResult.envelope,
                        envelopeCanonicalJson: rawResult.envelopeCanonicalJson,
                        envelopeSha256: rawResult.envelopeSha256,
                        cleanSha256: rawResult.cleanSha256,
                      },
                      null,
                      2,
                    ),
                  );
                } else if (rawResult && rawResult.bytes instanceof Uint8Array) {
                  writtenBytes = writeFileAtomic(safeOut, rawResult.bytes);
                } else if (rawResult && typeof rawResult.content === 'string') {
                  writtenBytes = writeFileAtomic(safeOut, rawResult.content);
                } else if (rawResult && rawResult.bundle && typeof rawResult.bundle === 'object') {
                  const bundle = rawResult.bundle as {
                    eventsCsv: string;
                    metadataJson: string;
                    exportAnnDataScript: string;
                    loadFlowKitScript: string;
                  };
                  fs.mkdirSync(safeOut, { recursive: true });
                  writtenBytes += writeFileAtomic(path.join(safeOut, 'events.csv'), bundle.eventsCsv);
                  writtenBytes += writeFileAtomic(path.join(safeOut, 'metadata.json'), bundle.metadataJson);
                  writtenBytes += writeFileAtomic(
                    path.join(safeOut, 'export_anndata.py'),
                    bundle.exportAnnDataScript,
                  );
                  writtenBytes += writeFileAtomic(
                    path.join(safeOut, 'load_flowkit.py'),
                    bundle.loadFlowKitScript,
                  );
                } else {
                  writtenBytes = writeFileAtomic(safeOut, JSON.stringify(sanitizeForJson(rawResult), null, 2));
                }
                safeResult = {
                  format: rawResult?.format ?? args.to ?? args.format,
                  ...(typeof rawResult?.payloadContract === 'string'
                    ? { payloadContract: rawResult.payloadContract }
                    : {}),
                  ...(rawResult?.envelope ? { envelope: rawResult.envelope } : {}),
                  ...(typeof rawResult?.envelopeCanonicalJson === 'string'
                    ? { envelopeCanonicalJson: rawResult.envelopeCanonicalJson }
                    : {}),
                  ...(typeof rawResult?.envelopeSha256 === 'string'
                    ? { envelopeSha256: rawResult.envelopeSha256 }
                    : {}),
                  ...(typeof rawResult?.cleanSha256 === 'string'
                    ? { cleanSha256: rawResult.cleanSha256 }
                    : {}),
                  ...(typeof rawResult?.maskDigest === 'string' ? { maskDigest: rawResult.maskDigest } : {}),
                  ...(typeof rawResult?.eventCount === 'number' ? { eventCount: rawResult.eventCount } : {}),
                  ...(typeof rawResult?.parentEventCount === 'number'
                    ? { parentEventCount: rawResult.parentEventCount }
                    : {}),
                  ...(rawResult?.gateId !== undefined ? { gateId: rawResult.gateId } : {}),
                  ...(rawResult?.gateName !== undefined ? { gateName: rawResult.gateName } : {}),
                  ...(typeof rawResult?.excludeQc === 'boolean' ? { excludeQc: rawResult.excludeQc } : {}),
                  ...(typeof rawResult?.compensated === 'boolean' ? { compensated: rawResult.compensated } : {}),
                  ...(typeof rawResult?.unmixed === 'boolean' ? { unmixed: rawResult.unmixed } : {}),
                  outPath: effectiveRelOut,
                  bytes: writtenBytes,
                };
              }
            } else if (
              toolName === 'plot' &&
              rawResult?.format === 'osi-handoff-v2' &&
              rawResult.envelope &&
              typeof rawResult.envelopeCanonicalJson === 'string' &&
              rawResult.payloadBytes instanceof Uint8Array
            ) {
              const artifactsBase = path.resolve(this.canonicalRoot(), '.flowcyto-artifacts/handoff');
              const persisted = this.persistOsiVaultHandoffDir(
                artifactsBase,
                rawResult.envelope as { handoffId: string; fileName: string },
                rawResult.envelopeCanonicalJson,
                rawResult.payloadBytes,
              );
              safeResult = {
                format: 'osi-handoff-v2',
                payloadContract: rawResult.payloadContract,
                xChannel: args.xChannel,
                yChannel: args.yChannel,
                maskDigest: rawResult.maskDigest,
                envelope: rawResult.envelope,
                envelopeCanonicalJson: rawResult.envelopeCanonicalJson,
                envelopeSha256: rawResult.envelopeSha256,
                cleanSha256: rawResult.cleanSha256,
                outPath: persisted.bundleRelDir,
                bytes: persisted.bytes,
                ...(this.privacyTier === 'summary_only'
                  ? { privacyTier: 'summary_only', inlineImageOmitted: true }
                  : { svg: rawResult.content }),
              };
            } else if (toolName === 'plot' && args.format === 'png' && rawResult?.bytes instanceof Uint8Array) {
              const pngBytes: Uint8Array = rawResult.bytes;
              const dims = readPngDimensions(pngBytes);
              if (this.privacyTier === 'summary_only') {
                // OSI v2 Summary-Only privacy default: persist raster artifact locally instead of sending inline base64 image blocks
                const saved = this.persistArtifactFile(pngBytes, 'plot', '.png');
                inlinePngMeta = {
                  format: 'png',
                  xChannel: args.xChannel,
                  yChannel: args.yChannel,
                  byteLength: rawResult.byteLength,
                  width: dims.width,
                  height: dims.height,
                  maskDigest: rawResult.maskDigest,
                  outPath: saved.outPath,
                  sha256: saved.sha256,
                  privacyTier: 'summary_only',
                  inlineImageOmitted: true,
                };
                safeResult = inlinePngMeta;
              } else {
                inlinePngBytes = pngBytes;
                inlinePngMeta = {
                  format: 'png',
                  xChannel: args.xChannel,
                  yChannel: args.yChannel,
                  byteLength: rawResult.byteLength,
                  width: dims.width,
                  height: dims.height,
                  maskDigest: rawResult.maskDigest,
                };
                safeResult = inlinePngMeta;
              }
            } else if (
              toolName === 'plot' &&
              this.privacyTier === 'summary_only' &&
              (args.format === undefined || args.format === 'svg' || args.format === 'pdf') &&
              (typeof rawResult?.content === 'string' || rawResult?.bytes instanceof Uint8Array)
            ) {
              // P0-FC2-1: Persist SVG/PDF plot artifacts locally under summary_only so embedded density rasters never leak inline
              const fmt = args.format === 'pdf' ? 'pdf' : 'svg';
              const artifactBytes =
                rawResult.bytes instanceof Uint8Array
                  ? rawResult.bytes
                  : Buffer.from(String(rawResult.content), 'utf8');
              const saved = this.persistArtifactFile(artifactBytes, 'plot', `.${fmt}`);
              safeResult = {
                format: fmt,
                xChannel: args.xChannel,
                yChannel: args.yChannel,
                byteLength: artifactBytes.byteLength,
                ...(typeof rawResult?.maskDigest === 'string' ? { maskDigest: rawResult.maskDigest } : {}),
                outPath: saved.outPath,
                sha256: saved.sha256,
                privacyTier: 'summary_only',
                inlineImageOmitted: true,
              };
            } else if (
              toolName === 'convert' &&
              this.privacyTier === 'summary_only' &&
              (args.to === 'csv' || args.to === 'fcs31' || args.to === 'anndata' || args.to === 'acs')
            ) {
              // P0-FC2-1: Withhold inline single-cell event exports under summary_only; persist to .flowcyto-artifacts/
              if (rawResult?.bundle && typeof rawResult.bundle === 'object') {
                const bundle = rawResult.bundle as {
                  eventsCsv: string;
                  metadataJson: string;
                  exportAnnDataScript: string;
                  loadFlowKitScript: string;
                };
                const sha256 = crypto.createHash('sha256').update(bundle.eventsCsv, 'utf8').digest('hex');
                const relDir = `.flowcyto-artifacts/anndata-${sha256.slice(0, 16)}`;
                const absDir = path.resolve(this.canonicalRoot(), relDir);
                fs.mkdirSync(absDir, { recursive: true, mode: 0o700 });
                let bytes = 0;
                bytes += writeFileAtomic(path.join(absDir, 'events.csv'), bundle.eventsCsv);
                bytes += writeFileAtomic(path.join(absDir, 'metadata.json'), bundle.metadataJson);
                bytes += writeFileAtomic(path.join(absDir, 'export_anndata.py'), bundle.exportAnnDataScript);
                bytes += writeFileAtomic(path.join(absDir, 'load_flowkit.py'), bundle.loadFlowKitScript);
                safeResult = {
                  format: 'anndata',
                  outPath: relDir,
                  bytes,
                  sha256,
                  privacyTier: 'summary_only',
                  inlineContentOmitted: true,
                };
              } else {
                const ext = args.to === 'csv' ? '.csv' : args.to === 'acs' ? '.acs' : '.fcs';
                const artifactBytes =
                  rawResult?.bytes instanceof Uint8Array
                    ? rawResult.bytes
                    : Buffer.from(String(rawResult?.content ?? ''), 'utf8');
                const saved = this.persistArtifactFile(artifactBytes, 'convert', ext);
                safeResult = {
                  format: rawResult?.format ?? args.to,
                  ...(typeof rawResult?.eventCount === 'number' ? { eventCount: rawResult.eventCount } : {}),
                  ...(typeof rawResult?.maskDigest === 'string' ? { maskDigest: rawResult.maskDigest } : {}),
                  outPath: saved.outPath,
                  bytes: artifactBytes.byteLength,
                  sha256: saved.sha256,
                  privacyTier: 'summary_only',
                  inlineContentOmitted: true,
                };
              }
            } else {
              if (toolName === 'convert') {
                let inlineSize = 0;
                if (rawResult?.bytes instanceof Uint8Array) {
                  inlineSize = rawResult.bytes.byteLength;
                } else if (typeof rawResult?.content === 'string') {
                  inlineSize = Buffer.byteLength(rawResult.content, 'utf8');
                } else if (rawResult?.bundle && typeof rawResult.bundle === 'object') {
                  const bundle = rawResult.bundle as Record<string, unknown>;
                  for (const val of Object.values(bundle)) {
                    if (typeof val === 'string') inlineSize += Buffer.byteLength(val, 'utf8');
                    else if (val instanceof Uint8Array) inlineSize += val.byteLength;
                  }
                }
                if (inlineSize > MAX_INLINE_CONVERT_BYTES) {
                  throw new Error(
                    `Inline convert output (${inlineSize} bytes) exceeds ${MAX_INLINE_CONVERT_BYTES} byte cap; supply "outPath" to write directly to disk`,
                  );
                }
              }
              if (
                toolName === 'inspect' &&
                this.privacyTier === 'summary_only' &&
                rawResult &&
                typeof rawResult === 'object'
              ) {
                const { key: inspKey, dataset: inspDs } = this.resolveDatasetEntry(args.sampleId);
                rawResult = {
                  ...rawResult,
                  sampleName: this.getSafeSampleName(inspDs, inspKey),
                  ...(rawResult.keywords
                    ? { keywords: redactSensitiveFcsKeywords(rawResult.keywords as Record<string, string>) }
                    : {}),
                };
              }
              if (
                toolName === 'stats' &&
                this.privacyTier === 'summary_only' &&
                rawResult &&
                typeof rawResult === 'object' &&
                rawResult.format !== 'osi-handoff-v2' &&
                Array.isArray(rawResult.stats)
              ) {
                const { key: stKey, dataset: stDs } = this.resolveDatasetEntry(args.sampleId);
                const safeSampleName = this.getSafeSampleName(stDs, stKey);
                const rawStats = rawResult.stats as PopulationStats[];
                const redactedStats = redactPopulationStatsForSummaryOnly(rawStats, null);
                const fmt = typeof rawResult.format === 'string' ? rawResult.format : 'json';
                let safeText = rawResult.text;
                if (fmt === 'csv' || fmt === 'tsv') {
                  const nanStats = redactPopulationStatsForSummaryOnly(
                    rawStats,
                    Number.NaN,
                  ) as unknown as PopulationStats[];
                  safeText = exportStatsTable(nanStats, fmt, safeSampleName);
                } else if (fmt === 'prism') {
                  const nanStats = redactPopulationStatsForSummaryOnly(
                    rawStats,
                    Number.NaN,
                  ) as unknown as PopulationStats[];
                  safeText = exportPrismPzfx([
                    { groupName: 'All Samples', samples: [{ sampleName: safeSampleName, stats: nanStats }] },
                  ]);
                }
                rawResult = {
                  ...rawResult,
                  sampleName: safeSampleName,
                  ...(safeText !== undefined ? { text: safeText } : {}),
                  stats: redactedStats,
                };
              }
              if (
                toolName === 'cohort_stats' &&
                this.privacyTier === 'summary_only' &&
                rawResult &&
                typeof rawResult === 'object'
              ) {
                const rawDonors: string[] = [];
                const samplesArr = Array.isArray(rawResult.samples)
                  ? (rawResult.samples as Array<{ sampleId: string; condition: string; donor?: string }>).map(
                      (s) => {
                        if (s.donor) rawDonors.push(s.donor);
                        return {
                          ...s,
                          ...(s.donor
                            ? { donor: this.pseudonymizeDonorForSummaryOnly(s.donor) }
                            : {}),
                        };
                      },
                    )
                  : rawResult.samples;
                rawResult = {
                  ...rawResult,
                  samples: samplesArr,
                  warnings: this.scrubSummaryOnlyDonorsInWarnings(rawResult.warnings, rawDonors),
                };
              }
              if (
                toolName === 'cohort_highdim' &&
                this.privacyTier === 'summary_only' &&
                rawResult &&
                typeof rawResult === 'object'
              ) {
                const rawDonors: string[] = [];
                const summaries = Array.isArray(rawResult.sampleSummaries)
                  ? (rawResult.sampleSummaries as Array<Record<string, unknown>>).map((s) => {
                      const d = typeof s.donor === 'string' ? s.donor : undefined;
                      if (d) rawDonors.push(d);
                      const sid = typeof s.sampleId === 'string' ? s.sampleId : undefined;
                      const ds = sid ? this.context.datasets.get(sid) : undefined;
                      return {
                        ...s,
                        ...(ds ? { sampleName: this.getSafeSampleName(ds, sid) } : {}),
                        ...(d ? { donor: this.pseudonymizeDonorForSummaryOnly(d) } : {}),
                      };
                    })
                  : rawResult.sampleSummaries;
                const { eventData: _strippedEventData, ...restHighDim } = rawResult as Record<
                  string,
                  unknown
                >;
                rawResult = {
                  ...restHighDim,
                  sampleSummaries: summaries,
                  warnings: this.scrubSummaryOnlyDonorsInWarnings(rawResult.warnings, rawDonors),
                };
              }
              if (
                toolName === 'migrate' &&
                this.privacyTier === 'summary_only' &&
                rawResult &&
                typeof rawResult === 'object' &&
                rawResult.workspace &&
                typeof rawResult.workspace === 'object'
              ) {
                rawResult = {
                  ...rawResult,
                  workspace: this.redactWorkspaceForSummaryOnly(
                    rawResult.workspace as FlowCytoWorkspace,
                  ),
                };
              }
              if (
                toolName === 'diff' &&
                this.privacyTier === 'summary_only' &&
                rawResult &&
                typeof rawResult === 'object' &&
                Array.isArray(rawResult.changedKeywords)
              ) {
                rawResult = {
                  ...rawResult,
                  changedKeywords: (
                    rawResult.changedKeywords as Array<{
                      key: string;
                      before?: string;
                      after?: string;
                    }>
                  ).map((entry) =>
                    SENSITIVE_FCS_KEYWORD_RE.test(entry.key)
                      ? {
                          ...entry,
                          ...(entry.before !== undefined ? { before: '[REDACTED_SUMMARY_ONLY]' } : {}),
                          ...(entry.after !== undefined ? { after: '[REDACTED_SUMMARY_ONLY]' } : {}),
                        }
                      : entry,
                  ),
                };
              }
              safeResult = sanitizeForJson(rawResult, (bytes, ext) =>
                this.persistArtifactFile(bytes, toolName, ext),
              );
            }

            const sampleMeta = this.resolveSampleMeta(args.sampleId);
            const shouldEmitWorkspaceUpdate =
              (toolName === 'gate' && args.action !== 'evaluate' && args.action !== 'check_fmo') ||
              (toolName === 'apply_template' && args.applyToWorkspace !== false) ||
              (toolName === 'analyze_study' && args.applyToWorkspace !== false) ||
              (toolName === 'migrate' && args.applyToWorkspace === true) ||
              (toolName === 'cohort_highdim' && args.saveCodebook === true) ||
              toolName === 'batch_normalize' ||
              toolName === 'compensate' ||
              toolName === 'unmix';

            // Push full actionable live canvas updates over :47831 WS bridge
            if (toolName === 'inspect' && !filePathJustLoaded) {
              const absSamplePath = sampleMeta.samplePath
                ? path.resolve(this.canonicalRoot(), sampleMeta.samplePath)
                : undefined;
              this.emitWs('sample:load', {
                ...sampleMeta,
                ...(absSamplePath
                  ? { samplePath: absSamplePath, relativePath: sampleMeta.samplePath }
                  : {}),
                ...(safeResult && typeof safeResult === 'object' ? (safeResult as Record<string, unknown>) : {}),
              });
            } else if (toolName === 'qc') {
              this.emitWs('qc:highlight', {
                ...(safeResult && typeof safeResult === 'object' ? (safeResult as Record<string, unknown>) : {}),
                ...sampleMeta,
                qc: safeResult,
              });
            } else if (toolName === 'propose_gates') {
              const proposals =
                safeResult && typeof safeResult === 'object' && Array.isArray((safeResult as any).proposals)
                  ? (safeResult as any).proposals
                  : [];
              this.emitWs('gate:propose', {
                ...(safeResult && typeof safeResult === 'object' ? (safeResult as Record<string, unknown>) : {}),
                ...sampleMeta,
                gates: proposals.map((p: any) => p.gate),
                proposals,
                workspace: this.context.workspace,
              });
            } else if (toolName === 'plot') {
              this.emitWs('plot:focus', {
                ...sampleMeta,
                channel: args.xChannel,
                xChannel: args.xChannel,
                yChannel: args.yChannel,
              });
            } else if (shouldEmitWorkspaceUpdate) {
              const compensationMatrix =
                toolName === 'compensate'
                  ? this.context.workspace.compensationMatrices[
                      this.context.workspace.compensationMatrices.length - 1
                    ]
                  : undefined;
              this.emitWs('workspace:update', {
                source: 'mcp',
                requiresReview: true,
                tool: toolName,
                action: toolName === 'gate' ? args.action : undefined,
                replace: toolName === 'gate' && args.action === 'remove' ? true : undefined,
                ...sampleMeta,
                ...(compensationMatrix ? { compensationMatrix } : {}),
                gates: this.context.workspace.gates,
                gate: args.gate,
                workspace: this.context.workspace,
                result: safeResult,
                gateCount: this.context.workspace.gates.length,
                sampleCount: this.context.workspace.samples.length,
              });
            }

            this.emitAgentActivity(
              toolName,
              sampleMeta.sampleName ? `${toolName} on ${sampleMeta.sampleName}` : `Ran ${toolName}`,
              {
                sampleName: sampleMeta.sampleName,
                gateCount: this.context.workspace.gates.length,
              },
            );

            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: inlinePngBytes
                  ? [
                      {
                        type: 'image',
                        data: Buffer.from(inlinePngBytes).toString('base64'),
                        mimeType: 'image/png',
                      },
                      { type: 'text', text: summarizeToolResult(toolName, inlinePngMeta) },
                    ]
                  : [{ type: 'text', text: summarizeToolResult(toolName, safeResult) }],
                structuredContent: safeResult,
                isError: false,
              },
            };
          } catch (toolErr) {
            if (toolErr instanceof SecurityError) {
              throw toolErr;
            }
            const msg = toolErr instanceof Error ? toolErr.message : String(toolErr);
            const structuredErr =
              toolErr instanceof SpilloverMatrixError
                ? {
                    code: toolErr.code,
                    executed: false,
                    qcStatus: 'fail',
                    conditionNumber:
                      toolErr.conditionNumber !== undefined && Number.isFinite(toolErr.conditionNumber)
                        ? Number(toolErr.conditionNumber.toPrecision(8))
                        : null,
                    ...(toolErr.determinant !== undefined && Number.isFinite(toolErr.determinant)
                      ? { determinant: Number(toolErr.determinant.toPrecision(8)) }
                      : {}),
                    ...(toolErr.scaledDeterminant !== undefined &&
                    Number.isFinite(toolErr.scaledDeterminant)
                      ? { scaledDeterminant: Number(toolErr.scaledDeterminant.toPrecision(8)) }
                      : {}),
                    message: msg,
                  }
                : toolErr instanceof OsiHandoffError
                  ? {
                      code: toolErr.code,
                      executed: false,
                      message: msg,
                    }
                  : undefined;
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: msg }],
                ...(structuredErr ? { structuredContent: structuredErr } : {}),
                isError: true,
              },
            };
          } finally {
            this.activeCallProtectedKeys = null;
          }
        }

        case 'resources/list':
          return {
            jsonrpc: '2.0',
            id,
            result: { resources: MCP_RESOURCES },
          };

        case 'resources/read': {
          const uri = String(rpc.params?.uri ?? '');
          let payload: unknown;
          if (uri === 'flowcyto://workspace/current') {
            payload =
              this.privacyTier === 'summary_only'
                ? this.redactWorkspaceForSummaryOnly(this.context.workspace)
                : this.context.workspace;
          } else if (uri === 'flowcyto://workspace/summary') {
            payload = {
              name: this.context.workspace.name,
              activeSampleId: this.context.activeSampleId ?? null,
              samples: Array.from(this.context.datasets.entries()).map(([k, d]) => ({
                sampleId: k,
                name: this.getSafeSampleName(d, k),
                modality: d.modality,
                eventCount: d.eventCount,
                channels: d.channels.map((c) => c.label),
              })),
              gates: this.context.workspace.gates.map((g) => ({
                id: g.id,
                name: g.name,
                type: g.type,
                parentId: g.parentId,
              })),
              compensationMatrixCount: this.context.workspace.compensationMatrices.length,
              unmixingModelCount: this.context.workspace.unmixingModels.length,
            };
          } else if (uri === 'flowcyto://workspace/stats') {
            const { key, dataset: rawDs } = this.resolveDatasetEntry();
            const resolvedSample = this.resolveSampleGatesForKey(rawDs, key);
            const { dataset, compensated } = this.getEvaluatedDataset(
              rawDs,
              resolvedSample.sampleRef?.id ?? key,
            );
            const trueRawDs = this.derivedRawDatasets.get(rawDs) ?? rawDs;
            const qc = runTimeSeriesQc(trueRawDs);
            const rawPops = computePopulationStats(dataset, resolvedSample.gates, {
              transforms: resolvedSample.transforms,
              rootMask: qc.mask,
            });
            payload = {
              sampleId: key,
              sampleName: this.getSafeSampleName(dataset, key),
              compensated,
              qcPassed: qc.passed,
              qcGoodFraction: qc.goodEventFraction,
              populations:
                this.privacyTier === 'summary_only'
                  ? redactPopulationStatsForSummaryOnly(rawPops)
                  : rawPops,
            };
          } else if (uri === 'flowcyto://workspace/provenance') {
            payload = {
              workspaceId: this.context.workspace.id,
              updatedAt: this.context.workspace.updatedAt,
              entries: this.context.workspace.provenance,
            };
          } else if (uri === 'flowcyto://fixtures/list') {
            payload = [
              { id: 'pbmc-10color-bundle', name: '10-Color PBMC + Comp + FMO', modality: 'conventional' },
              { id: 'spectral-aurora-bundle', name: 'Cytek Aurora 16-Detector Spectral', modality: 'spectral' },
              { id: 'cytof-helios-bundle', name: 'Helios CyTOF Mass Cytometry', modality: 'cytof' },
              { id: 'cell-cycle-cfse-bundle', name: 'PI Cell Cycle + CFSE Proliferation', modality: 'cell_cycle' },
              { id: 'multiplex-bead-bundle', name: 'LEGENDplex 6-Plex Cytokine Bead Assay', modality: 'bead' },
            ];
          } else if (uri === 'flowcyto://fluorophores') {
            payload = BUILTIN_FLUOROPHORES;
          } else if (uri === 'flowcyto://templates') {
            payload = BUILTIN_GATING_TEMPLATES;
          } else {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `Unknown resource URI: "${uri}"` },
            };
          }
          return {
            jsonrpc: '2.0',
            id,
            result: {
              contents: [
                {
                  uri,
                  mimeType: 'application/json',
                  text: JSON.stringify(payload, null, 2),
                },
              ],
            },
          };
        }

        case 'prompts/list':
          return {
            jsonrpc: '2.0',
            id,
            result: { prompts: MCP_PROMPTS },
          };

        case 'prompts/get': {
          const name = String(rpc.params?.name ?? '');
          const args = (rpc.params?.arguments as Record<string, string>) ?? {};
          const promptDef = MCP_PROMPTS.find((p) => p.name === name);
          if (!promptDef) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `Unknown prompt: "${name}"` },
            };
          }
          const messagesByPrompt: Record<string, string> = {
            'analyze-pbmc-folder': `Analyze the PBMC flow cytometry dataset${args.folder ? ` in "${args.folder}"` : ''}: (1) inspect headers & channels, (2) run PeacoQC time-series quality control, (3) compensate using embedded spillover or single-stain controls, (4) call propose_gates and apply_template, (5) validate CCR7/BV605 gate boundary with FMO control, and (6) export population statistics.`,
            'spectral-unmixing-workflow': `Run full-spectrum unmixing using method="${args.method ?? 'nnls'}": extract reference signatures from single-stain controls plus unstained Autofluorescence endmember, inspect condition number and RMS residuals, and summarize unmixed lineage populations.`,
            'fmo-gating-audit': `Audit the gate threshold for channel "${args.channel ?? 'BV605-A'}" against the FMO control using gate(action="check_fmo") with maxFmoLeakagePct=1.0, and recommend an adjusted boundary if leakage exceeds 1%.`,
            'study-to-notion-report': `Run analyze_study across loaded samples, render key gating plots via plot(format="png") for visual verification, and publish a full Notion ELN report${args.target ? ` targeting "${args.target}"` : ''} via notion_publish.`,
            'panel-qc-diagnostics': `Run qc and diagnose_panel${args.sampleId ? ` on sample "${args.sampleId}"` : ''} to inspect detector margin clipping, spillover matrix condition number, spreading hotspots, and missing FMO controls.`,
          };
          return {
            jsonrpc: '2.0',
            id,
            result: {
              description: promptDef.description,
              messages: [
                {
                  role: 'user',
                  content: { type: 'text', text: messagesByPrompt[name] },
                },
              ],
            },
          };
        }

        default:
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: "${rpc.method}"` },
          };
      }
    } catch (err) {
      if (err instanceof SecurityError) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32003, message: err.message },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32000,
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }
}

/** Start MCP STDIO transport (newline-delimited JSON-RPC over stdin/stdout). */
export function startStdioMcpServer(options: McpServerOptions = {}): FlowCytoMcpEngine {
  const engine = new FlowCytoMcpEngine(options);
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  // Serialize requests sequentially so async tools (e.g. notion_publish) never race state mutations
  let queue: Promise<void> = Promise.resolve();

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    queue = queue
      .then(async () => {
        let req: unknown;
        try {
          req = JSON.parse(trimmed);
        } catch {
          const errResp: JsonRpcResponse = {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error: invalid JSON' },
          };
          process.stdout.write(JSON.stringify(errResp) + '\n');
          return;
        }
        try {
          const resp = await engine.handleRequestAsync(req);
          if (resp) {
            process.stdout.write(JSON.stringify(resp) + '\n');
          }
        } catch (err) {
          const fallbackResp: JsonRpcResponse = {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
          };
          process.stdout.write(JSON.stringify(fallbackResp) + '\n');
        }
      })
      .catch(() => {
        // Keep queue alive on unexpected write error
      });
  });

  // Cleanly stop any hosted :47831 WS bridge when stdin closes so no orphan process lingers
  rl.on('close', () => {
    void queue.finally(async () => {
      try {
        engine.disconnectClient();
        await options.wsBridge?.flush?.();
        await options.wsBridge?.stop?.();
      } catch {
        // ignore shutdown error
      }
    });
  });

  return engine;
}

export interface HttpMcpServerOptions extends McpServerOptions {
  port?: number;
  host?: string;
  /** Bearer token required on every `/mcp` request. Auto-generated (256-bit hex) if omitted. */
  token?: string;
  /** Optional path to write the active Bearer token with strict 0600 permissions. */
  tokenFile?: string;
  maxBodyBytes?: number;
  /** Idle session TTL in milliseconds before automatic eviction (default 15 minutes). */
  sessionTtlMs?: number;
}

export interface RunningHttpMcpServer {
  port: number;
  host: string;
  token: string;
  tokenFile?: string;
  engine: FlowCytoMcpEngine;
  close: () => Promise<void>;
}

/**
 * Start MCP Streamable HTTP server bound strictly to `127.0.0.1`
 * with strict Host/Origin validation, mandatory per-launch Bearer auth (0600 token file optional),
 * and payload size limits.
 */
export async function startHttpMcpServer(
  options: HttpMcpServerOptions = {},
): Promise<RunningHttpMcpServer> {
  const rawHost = (options.host ?? '127.0.0.1').trim();
  const host = rawHost.replace(/^\[|\]$/g, '');
  const lowerHost = host.toLowerCase();
  if (lowerHost !== '127.0.0.1' && lowerHost !== 'localhost' && lowerHost !== '::1') {
    throw new SecurityError(`Refusing non-loopback HTTP MCP host: "${options.host}"`, 400);
  }
  const requestedPort = options.port ?? 47832;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new SecurityError(`Invalid HTTP MCP port: ${String(requestedPort)}`, 400);
  }
  const maxBodyBytes = options.maxBodyBytes ?? 4_194_304;
  const hasEnvToken = Object.prototype.hasOwnProperty.call(process.env, 'FLOWCYTO_MCP_TOKEN');
  const providedToken =
    options.token !== undefined ? options.token : hasEnvToken ? process.env.FLOWCYTO_MCP_TOKEN : undefined;
  if (providedToken !== undefined && providedToken.trim().length === 0) {
    throw new SecurityError('FLOWCYTO_MCP_TOKEN must not be empty', 400);
  }
  // P0-FC-4: Always enforce mandatory Bearer auth on HTTP MCP; auto-generate a 256-bit per-launch token when omitted.
  const expectedToken = providedToken ?? generateLaunchToken();
  const persistedTokenFile = options.tokenFile
    ? writeSecretFile0600(options.tokenFile, expectedToken)
    : undefined;
  const defaultEngine = new FlowCytoMcpEngine(options);
  const sharedPreloadedStarter =
    defaultEngine.context.datasets.size > 0
      ? new Map<string, FcsDataset>(defaultEngine.context.datasets)
      : undefined;
  const MAX_ISSUED_SESSIONS = 1024;
  const sessionTtlMs = Math.max(100, options.sessionTtlMs ?? DEFAULT_HTTP_SESSION_TTL_MS);
  const sessionEngines = new Map<
    string,
    { engine: FlowCytoMcpEngine; lastAccessedAt: number; queue: Promise<void> }
  >();
  let actualPort = 0;

  const sweepExpiredSessions = (now = Date.now()): void => {
    for (const [sid, entry] of sessionEngines.entries()) {
      if (now - entry.lastAccessedAt > sessionTtlMs) {
        entry.engine.disconnectClient();
        sessionEngines.delete(sid);
      }
    }
  };
  const sweepIntervalMs = Math.min(60_000, Math.max(50, Math.floor(sessionTtlMs / 2)));
  const sessionSweepTimer = setInterval(() => sweepExpiredSessions(), sweepIntervalMs);
  sessionSweepTimer.unref?.();

  const createIsolatedSessionEngine = (): FlowCytoMcpEngine =>
    new FlowCytoMcpEngine({
      ...options,
      preloadedStarterDatasets: sharedPreloadedStarter,
    });

  const server = http.createServer((req, res) => {
    // 1. Strict Host & Origin checks (mitigate DNS rebinding & cross-site requests)
    if (
      hasDuplicateOriginHeader(req.rawHeaders) ||
      !isAllowedOrigin(req.headers.origin) ||
      !isAllowedHost(req.headers.host, actualPort || undefined)
    ) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden Origin or Host header' }));
      return;
    }

    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version',
      );
      res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');
      res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let urlPath = '/';
    try {
      urlPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Malformed request URL' }));
      return;
    }

    // 2. Health endpoint
    if (req.method === 'GET' && urlPath === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          server: 'flowcyto-mcp',
          tools: ALL_MCP_TOOL_NAMES.length,
        }),
      );
      return;
    }

    if (urlPath !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Found: use POST /mcp, DELETE /mcp, or GET /health' }));
      return;
    }

    // 3. Optional Bearer token verification
    if (!verifyBearerToken(req.headers.authorization, expectedToken)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized: invalid or missing Bearer token' }));
      return;
    }

    if (req.method === 'DELETE') {
      const incomingSession = req.headers['mcp-session-id'];
      if (typeof incomingSession !== 'string' || incomingSession.length === 0) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing Mcp-Session-Id header' }));
        return;
      }
      sweepExpiredSessions();
      const deletedEntry = sessionEngines.get(incomingSession);
      if (!deletedEntry) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unknown or expired Mcp-Session-Id' }));
        return;
      }
      deletedEntry.engine.disconnectClient();
      sessionEngines.delete(incomingSession);
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method Not Allowed: use POST or DELETE /mcp' }));
      return;
    }

    const contentType = req.headers['content-type'];
    if (
      typeof contentType !== 'string' ||
      !contentType.toLowerCase().includes('application/json')
    ) {
      res.writeHead(415, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unsupported Media Type: expected application/json' }));
      return;
    }

    const incomingSession = req.headers['mcp-session-id'];
    let targetEngine: FlowCytoMcpEngine | undefined;
    if (incomingSession !== undefined) {
      const now = Date.now();
      sweepExpiredSessions(now);
      const entry = typeof incomingSession === 'string' ? sessionEngines.get(incomingSession) : undefined;
      if (!entry) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unknown or expired Mcp-Session-Id' }));
        return;
      }
      entry.lastAccessedAt = now;
      targetEngine = entry.engine;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let aborted = false;

    req.on('data', (chunk: Buffer) => {
      if (aborted) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBodyBytes) {
        aborted = true;
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Payload exceeds ${maxBodyBytes} byte limit` }));
        }
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      void (async () => {
        if (aborted || res.writableEnded || res.destroyed) return;
        const bodyStr = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown;
        try {
          parsed = JSON.parse(bodyStr);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: { code: -32700, message: 'Parse error: invalid JSON' },
            }),
          );
          return;
        }

        const isNewInit =
          incomingSession === undefined &&
          Boolean(parsed) &&
          typeof parsed === 'object' &&
          !Array.isArray(parsed) &&
          (parsed as { jsonrpc?: unknown }).jsonrpc === '2.0' &&
          (parsed as { method?: unknown }).method === 'initialize' &&
          Object.prototype.hasOwnProperty.call(parsed, 'id') &&
          (parsed as { id?: unknown }).id !== undefined;

        // Avoid leaking mutable state across unrelated sessionless clients:
        // requests omitting Mcp-Session-Id run on an ephemeral isolated engine (never mutating shared defaultEngine).
        const existingSessionEntry =
          typeof incomingSession === 'string' ? sessionEngines.get(incomingSession) : undefined;
        const sessionCandidateEngine = targetEngine ?? createIsolatedSessionEngine();
        const executeRpc = () => sessionCandidateEngine.handleRequestAsync(parsed);
        let resp: Awaited<ReturnType<FlowCytoMcpEngine['handleRequestAsync']>>;
        if (existingSessionEntry) {
          const runPromise = existingSessionEntry.queue.then(executeRpc, executeRpc);
          existingSessionEntry.queue = runPromise.then(
            () => undefined,
            () => undefined,
          );
          resp = await runPromise;
        } else {
          resp = await executeRpc();
        }
        if (res.writableEnded || res.destroyed) return;

        let activeSession = typeof incomingSession === 'string' ? incomingSession : undefined;
        if (isNewInit && resp && !Array.isArray(resp) && !resp.error) {
          const now = Date.now();
          sweepExpiredSessions(now);
          activeSession = crypto.randomUUID();
          if (sessionEngines.size >= MAX_ISSUED_SESSIONS) {
            const oldest = sessionEngines.keys().next().value;
            if (oldest !== undefined) {
              sessionEngines.get(oldest)?.engine.disconnectClient();
              sessionEngines.delete(oldest);
            }
          }
          sessionEngines.set(activeSession, {
            engine: sessionCandidateEngine,
            lastAccessedAt: now,
            queue: Promise.resolve(),
          });
        }
        const headers: Record<string, string> = {};
        if (resp) headers['Content-Type'] = 'application/json';
        if (activeSession) headers['Mcp-Session-Id'] = activeSession;
        res.writeHead(resp ? 200 : 202, headers);
        res.end(resp ? JSON.stringify(resp) : '');
      })().catch((err) => {
        if (!res.headersSent && !res.destroyed && !res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
            }),
          );
        }
      });
    });
  });

  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;

  actualPort = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => {
      server.off('error', reject);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : requestedPort);
    });
  });

  return {
    port: actualPort,
    host,
    token: expectedToken,
    tokenFile: persistedTokenFile,
    engine: defaultEngine,
    close: () => {
      clearInterval(sessionSweepTimer);
      sessionEngines.clear();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export {
  generateCellCycleAndProliferationFixture,
  generateCytofFixture,
  generateMultiplexBeadFixture,
  generateSpectralAuroraBundle,
};
