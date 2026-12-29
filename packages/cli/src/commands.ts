import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cytoCore from '@flowcyto/cyto-core';
import {
  analyzeCellCycle,
  analyzeMultiplexBeads,
  analyzeProliferation,
  analyzeStudy,
  applyCompensation,
  applyGateTemplate,
  buildCohortFeatureMatrix,
  buildCompensationMatrix,
  buildNotionPagePayload,
  checkFmoBoundary,
  classifySampleRole,
  compareSamples,
  computeMaskDigest,
  computePopulationStats,
  computeSpilloverFromControls,
  createEmptyWorkspace,
  CYTO_TOOL_NAMES,
  CYTO_TOOLS,
  diagnosePanel,
  diffFcsHeaders,
  diffWorkspaces,
  evaluateGateDag,
  executeCytoTool,
  exportEventsCsv,
  exportNotionMarkdown,
  exportOsiPopulationHandoffV2,
  exportOsiSvgPanelHandoffV2,
  exportPlotPdf,
  exportPlotSvg,
  exportPrismPzfx,
  exportPythonHandoff,
  exportRFlowCoreScript,
  exportStatsTable,
  extractSpectralSignatures,
  findSampleMetadata,
  GateNodeSchema,
  migrateWorkspace,
  listAcsFcsKeys,
  parseAcs,
  parseCompensationMatrixText,
  parseFcs,
  parseLmd,
  parseWorkspaceJson,
  proposeGatingStrategy,
  publishReportToNotion,
  renderAsciiPlot,
  resolveChannelIndex,
  resolveWorkspaceSampleGates,
  runCohortStatisticalSuite,
  runFlowSom,
  runLeidenClustering,
  runPca,
  runTimeSeriesQc,
  runUmap,
  serializeWorkspaceJson,
  sha256Hex,
  subsetDataset,
  unmixSpectral,
  validateNotionId,
  verifyGatingReproducibility,
  writeAcs,
  writeFcs,
  writeGatingMl,
  writeWsp,
  type CohortDatasetEntry,
  type CohortDesign,
  type CohortStatisticsResult,
  type ColormapName,
  type CompensationMatrix,
  type CytoToolContext,
  type CytoToolName,
  type FcsDataset,
  type FlowCytoWorkspace,
  type GateNode,
  type NotionPlotAttachment,
  type NotionPublishOptions,
  type NotionPublishResult,
  type NotionReportInput,
  type PanelDiagnosticsResult,
  type PopulationStats,
  type SampleMetadataRow,
  type SpectralUnmixingModel,
} from '@flowcyto/cyto-core';
import {
  BUILTIN_GATING_TEMPLATES,
  parseCustomTemplatesPack,
  type GatingTemplatePack,
} from '@flowcyto/cyto-data';
import { pushWsBridgeEvent, resolveWsBridgeEndpoint, runMcpCli } from '@flowcyto/mcp-server';
import {
  ALL_AGENT_TARGETS,
  installAgentConfigs,
  runGitInit,
  runInitAgent,
  type AgentTarget,
} from './agent-configs.js';
import { exportPlotPng } from './png.js';

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_USAGE = 2;
export const EXIT_QC_FAIL = 3;
export const EXIT_VERIFY_FAIL = 4;

function loadCliVersion(): string {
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

const CLI_VERSION = loadCliVersion();

const parseHeader: (input: Uint8Array | ArrayBuffer, filename?: string) => FcsDataset =
  (
    cytoCore as {
      parseFcsHeaderOnly?: (input: Uint8Array | ArrayBuffer, filename?: string) => FcsDataset;
    }
  ).parseFcsHeaderOnly ?? parseFcs;

export class CliError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = EXIT_ERROR) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}

export interface ParsedCliArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
  json: boolean;
  sync: boolean;
  quiet: boolean;
  workspacePath?: string;
  wsHost: string;
  wsPort: number;
}

const VALUE_FLAGS = new Set([
  'workspace',
  'workspace-root',
  'ws-port',
  'ws-url',
  'min-good',
  'bins',
  'flow-z',
  'signal-z',
  'controls',
  'matrix',
  'out',
  'method',
  'add',
  'fmo',
  'unstained',
  'max-fmo-pct',
  'template',
  'format',
  'channels',
  'max-events',
  'clusters',
  'grid-size',
  'resolution',
  'n-neighbors',
  'n-epochs',
  'min-dist',
  'components',
  'seed',
  'x',
  'y',
  'theme',
  'plot-type',
  'colormap',
  'to',
  'type',
  'port',
  'token',
  'target',
  'config-dir',
  'mcp-bin',
  'gate',
  'dna-channel',
  'dye-channel',
  'max-generations',
  'undivided-peak',
  'apc-channel',
  'pe-channel',
  'fsc-channel',
  'analyte-count',
  'analyte-names',
  'baseline',
  'treatment',
  'min-delta-pct',
  'parent-page',
  'database',
  'append-page',
  'title',
  'token-env',
  'embed-url',
  'notes',
  'repeats',
  'events-per-sample',
  'cluster',
  'meta-clusters',
  'save-codebook',
  'anchors',
  'out-dir',
  'design',
  'post-hoc',
  'to-app',
  'payload-format',
  'label',
]);

function resolveCliWsEndpoint(flags: Record<string, string | boolean>): {
  host: string;
  port: number;
} {
  let port: number | undefined;
  const rawWsPort = flags['ws-port'];
  if (typeof rawWsPort === 'string') {
    const trimmed = rawWsPort.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new CliError(`Invalid integer value for --ws-port: "${rawWsPort}"`, EXIT_USAGE);
    }
    port = Number(trimmed);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new CliError(`--ws-port must be between 1 and 65535, got "${rawWsPort}"`, EXIT_USAGE);
    }
  }
  try {
    const endpoint = resolveWsBridgeEndpoint({
      port,
      wsUrl: typeof flags['ws-url'] === 'string' ? flags['ws-url'] : undefined,
    });
    return { host: endpoint.host, port: endpoint.port };
  } catch (err) {
    throw new CliError(err instanceof Error ? err.message : String(err), EXIT_USAGE);
  }
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx > 2) {
        const key = arg.slice(2, eqIdx);
        const rawVal = arg.slice(eqIdx + 1);
        if (!VALUE_FLAGS.has(key) && (rawVal === 'true' || rawVal === 'false')) {
          flags[key] = rawVal === 'true';
        } else {
          flags[key] = rawVal;
        }
      } else {
        const key = arg.slice(2);
        if (VALUE_FLAGS.has(key)) {
          if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
            throw new CliError(`Missing value for --${key}`, EXIT_USAGE);
          }
          flags[key] = argv[++i];
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === '-h') {
      flags.help = true;
    } else if (arg === '-v') {
      flags.version = true;
    } else {
      positionals.push(arg);
    }
    i++;
  }

  const command = positionals.shift() ?? 'help';
  let cachedEndpoint: { host: string; port: number } | undefined;
  const getEndpoint = () => {
    if (!cachedEndpoint) {
      cachedEndpoint = resolveCliWsEndpoint(flags);
    }
    return cachedEndpoint;
  };

  const parsed: Omit<ParsedCliArgs, 'wsHost' | 'wsPort'> = {
    command,
    positionals,
    flags,
    json: Boolean(flags.json),
    sync: Boolean(flags.sync),
    quiet: Boolean(flags.quiet),
    workspacePath: typeof flags.workspace === 'string' ? flags.workspace : undefined,
  };

  return Object.defineProperties(parsed, {
    wsHost: {
      enumerable: false,
      get: () => getEndpoint().host,
    },
    wsPort: {
      enumerable: false,
      get: () => getEndpoint().port,
    },
  }) as ParsedCliArgs;
}

function readFileBytesZeroCopy(filePath: string): Uint8Array {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new CliError(`File not found: ${filePath}`, EXIT_ERROR);
  }
  const buf = fs.readFileSync(resolved);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function parseDatasetFromBytes(
  bytes: Uint8Array,
  filePath: string,
  options: { headerOnly?: boolean } = {},
): { dataset: FcsDataset; extraDatasets: FcsDataset[] } {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.lmd')) {
    const lmd = parseLmd(bytes);
    const extras = lmd.datasets.filter((d) => d !== lmd.primary);
    return { dataset: lmd.primary, extraDatasets: extras };
  }
  if (lower.endsWith('.acs')) {
    const acs = parseAcs(bytes);
    const fcsKeys = listAcsFcsKeys(acs);
    const fcsKey = fcsKeys[0];
    if (!fcsKey) throw new CliError(`No .fcs dataset found inside ACS archive ${filePath}`);
    const parseFn = options.headerOnly ? parseHeader : parseFcs;
    const primary = parseFn(acs.files[fcsKey], fcsKey);
    const extras: FcsDataset[] = [];
    for (let i = 1; i < fcsKeys.length; i++) {
      try {
        extras.push(parseFn(acs.files[fcsKeys[i]], fcsKeys[i]));
      } catch {
        // Ignore corrupt secondary FCS entries during summary inspection
      }
    }
    return { dataset: primary, extraDatasets: extras };
  }
  const ds = options.headerOnly ? parseHeader(bytes, path.basename(filePath)) : parseFcs(bytes);
  return { dataset: ds, extraDatasets: ds.extraDatasets ?? [] };
}

function loadDatasetFile(filePath: string): FcsDataset {
  const bytes = readFileBytesZeroCopy(filePath);
  return parseDatasetFromBytes(bytes, filePath).dataset;
}

function loadDatasetFileWithBytes(filePath: string): { dataset: FcsDataset; fileBytes: Uint8Array } {
  const fileBytes = readFileBytesZeroCopy(filePath);
  return {
    dataset: parseDatasetFromBytes(fileBytes, filePath).dataset,
    fileBytes,
  };
}

function loadWorkspaceOrNew(wsPath?: string): FlowCytoWorkspace {
  if (wsPath && fs.existsSync(path.resolve(wsPath))) {
    return parseWorkspaceJson(fs.readFileSync(path.resolve(wsPath), 'utf8'));
  }
  return createEmptyWorkspace('FlowCyto CLI Workspace');
}

function loadExistingWorkspaceOrThrow(wsPath?: string): {
  workspace: FlowCytoWorkspace;
  loadedFromDisk: boolean;
} {
  if (!wsPath) {
    return { workspace: createEmptyWorkspace('FlowCyto CLI Workspace'), loadedFromDisk: false };
  }
  const resolved = path.resolve(wsPath);
  if (!fs.existsSync(resolved)) {
    throw new CliError(`Workspace file not found: ${wsPath}`, EXIT_ERROR);
  }
  return { workspace: parseWorkspaceJson(fs.readFileSync(resolved, 'utf8')), loadedFromDisk: true };
}

function saveWorkspaceIfRequested(wsPath: string | undefined, ws: FlowCytoWorkspace): void {
  if (!wsPath) return;
  const resolved = path.resolve(wsPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, serializeWorkspaceJson(ws), 'utf8');
}

async function maybeSync(
  parsed: ParsedCliArgs,
  type: 'workspace:update' | 'gate:propose' | 'plot:focus' | 'qc:highlight' | 'sample:load',
  payload: unknown,
): Promise<void> {
  if (!parsed.sync) return;
  const res = await pushWsBridgeEvent(
    { type, payload },
    {
      host: parsed.wsHost,
      port: parsed.wsPort,
      token: process.env.FLOWCYTO_WS_TOKEN,
      timeoutMs: 1500,
    },
  );
  if (!res.ok && !parsed.quiet) {
    process.stderr.write(`[flowcyto --sync] warning: ${res.error ?? 'bridge unavailable'}\n`);
  }
}

function writeCliOutputFile(outPath: string, data: string | Uint8Array): void {
  const resolved = path.resolve(outPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  if (typeof data === 'string') {
    fs.writeFileSync(resolved, data, 'utf8');
  } else {
    fs.writeFileSync(resolved, data);
  }
}

function writeCliFileAtomic0600(targetPath: string, data: string | Uint8Array): void {
  const resolved = path.resolve(targetPath);
  const dir = path.dirname(resolved);
  const dirStat = fs.lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new CliError(`Refusing to write inside symlink or non-directory "${dir}"`, EXIT_ERROR);
  }
  try {
    const existing = fs.lstatSync(resolved);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new CliError(`Refusing to overwrite symlink or non-regular file "${resolved}"`, EXIT_ERROR);
    }
  } catch (err) {
    if (err instanceof CliError) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  const tmpPath = path.join(
    dir,
    `.${path.basename(resolved)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  const oNoFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
  let fd = -1;
  try {
    fd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | oNoFollow,
      0o600,
    );
    if (process.platform !== 'win32') {
      fs.fchmodSync(fd, 0o600);
    }
    fs.writeSync(fd, buf, 0, buf.byteLength, 0);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = -1;
    fs.renameSync(tmpPath, resolved);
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
      // ignore
    }
    throw err;
  }
}

function assertNoSymlinkedAncestors(targetDir: string, originalArg: string): void {
  const resolved = path.resolve(targetDir);
  let cur = resolved;
  // Walk up to the deepest existing ancestor, then verify every existing component up to root
  // (tolerating only macOS top-level OS symlinks `/var`, `/tmp`, `/etc` -> `/private/*`).
  const visited = new Set<string>();
  while (!visited.has(cur)) {
    visited.add(cur);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        const isMacOsSystemRootLink =
          process.platform === 'darwin' &&
          (cur === '/tmp' || cur === '/var' || cur === '/etc') &&
          fs.realpathSync(cur) === `/private${cur}`;
        if (!isMacOsSystemRootLink) {
          throw new CliError(
            `Refusing to write OSI handoff Vault bundle through symlinked ancestor "${cur}" (from "${originalArg}")`,
            EXIT_ERROR,
          );
        }
      } else if (cur === resolved && !st.isDirectory()) {
        throw new CliError(
          `Refusing to write OSI handoff Vault bundle into non-directory "${originalArg}"`,
          EXIT_ERROR,
        );
      }
    } catch (err) {
      if (err instanceof CliError) throw err;
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

/**
 * Write a canonical OSI v2 Vault handoff bundle directory:
 * `<baseDir>/<handoffId>/{envelope.json, payload/<fileName>, receipts/}`
 * with strict 0700 directories, 0600 files, and symlink refusal (P1-1 / P2-FC-2).
 */
function writeOsiHandoffVaultBundle(
  baseDir: string,
  bundle: {
    envelope: { handoffId: string; fileName: string };
    envelopeCanonicalJson: string;
    payloadBytes: Uint8Array;
  },
): { bundleDir: string; envelopePath: string; payloadPath: string; receiptsDir: string } {
  const resolvedBase = path.resolve(baseDir);
  assertNoSymlinkedAncestors(resolvedBase, baseDir);
  const bundleDir = path.join(resolvedBase, bundle.envelope.handoffId);
  const payloadDir = path.join(bundleDir, 'payload');
  const receiptsDir = path.join(bundleDir, 'receipts');
  for (const dir of [resolvedBase, bundleDir, payloadDir, receiptsDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new CliError(`Refusing to follow symlinked handoff directory "${dir}"`, EXIT_ERROR);
    }
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(dir, 0o700);
      } catch {
        // ignore on restricted filesystems
      }
    }
  }
  const envelopePath = path.join(bundleDir, 'envelope.json');
  const payloadPath = path.join(payloadDir, bundle.envelope.fileName);
  writeCliFileAtomic0600(envelopePath, bundle.envelopeCanonicalJson);
  writeCliFileAtomic0600(payloadPath, bundle.payloadBytes);
  return { bundleDir, envelopePath, payloadPath, receiptsDir };
}

function isVaultDirectoryOutTarget(targetPath: string, fileExts: readonly string[]): boolean {
  if (targetPath.endsWith('/') || targetPath.endsWith('\\')) return true;
  const resolved = path.resolve(targetPath);
  if (fs.existsSync(resolved)) {
    const st = fs.lstatSync(resolved);
    if (st.isDirectory()) return true;
  }
  const lower = targetPath.toLowerCase();
  return !fileExts.some((ext) => lower.endsWith(ext));
}

function recordCliProvenance(
  ws: FlowCytoWorkspace,
  tool: string,
  summary: string,
  params?: Record<string, unknown>,
): void {
  const now = new Date().toISOString();
  ws.updatedAt = now;
  ws.provenance.push({
    timestamp: now,
    tool,
    actor: 'cli',
    summary,
    ...(params ? { params } : {}),
  });
}

function shellSingleQuote(val: string): string {
  return `'${val.replace(/'/g, `'\\''`)}'`;
}

function isDatasetAlreadyCompensated(ds: FcsDataset): boolean {
  const compEntry = Object.entries(ds.keywords).find(([k]) => {
    const upper = k.trim().toUpperCase();
    return upper === 'FLOWCYTO_COMPENSATED' || upper === '$FLOWCYTO_COMPENSATED';
  });
  const alreadyComp = String(compEntry?.[1] ?? '')
    .trim()
    .toLowerCase();
  return alreadyComp === 'true' || alreadyComp === '1';
}

function isDatasetAlreadyUnmixed(ds: FcsDataset): boolean {
  const unmixEntry = Object.entries(ds.keywords).find(([k]) => {
    const upper = k.trim().toUpperCase();
    return upper === 'FLOWCYTO_UNMIXED' || upper === '$FLOWCYTO_UNMIXED';
  });
  const alreadyUnmixed = String(unmixEntry?.[1] ?? '')
    .trim()
    .toLowerCase();
  return alreadyUnmixed === 'true' || alreadyUnmixed === '1';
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

function findWorkspaceSampleRef(
  ws: FlowCytoWorkspace,
  ds: FcsDataset,
  sampleKey?: string,
) {
  return resolveWorkspaceSampleGates(ws, ds, sampleKey).sampleRef;
}

function selectCompMatrixForDataset(
  ds: FcsDataset,
  ws: FlowCytoWorkspace,
  sampleKey?: string,
): CompensationMatrix | undefined {
  const sampleRef = findWorkspaceSampleRef(ws, ds, sampleKey);
  if (sampleRef?.compensationId) {
    const bound = ws.compensationMatrices.find((m) => m.id === sampleRef.compensationId);
    if (bound && canApplyCompMatrix(ds, bound)) return bound;
  }
  if (sampleRef?.groupId) {
    const grp = ws.groups.find((g) => g.id === sampleRef.groupId);
    const grpName = grp?.name.trim().toLowerCase() ?? '';
    if (grpName && grpName !== 'all samples') {
      const byGroup = ws.compensationMatrices.find(
        (m) =>
          canApplyCompMatrix(ds, m) &&
          (m.name.toLowerCase().includes(grpName) || m.id.toLowerCase().includes(grpName)),
      );
      if (byGroup) return byGroup;
    }
  }
  for (let i = ws.compensationMatrices.length - 1; i >= 0; i--) {
    const candidate = ws.compensationMatrices[i];
    if (canApplyCompMatrix(ds, candidate)) return candidate;
  }
  return undefined;
}

function selectUnmixModelForDataset(
  ds: FcsDataset,
  ws: FlowCytoWorkspace,
  sampleKey?: string,
): SpectralUnmixingModel | undefined {
  const sampleRef = findWorkspaceSampleRef(ws, ds, sampleKey);
  if (sampleRef?.unmixingId) {
    const bound = ws.unmixingModels.find((m) => m.id === sampleRef.unmixingId);
    if (bound && canApplyUnmixModel(ds, bound)) return bound;
  }
  for (let i = ws.unmixingModels.length - 1; i >= 0; i--) {
    const candidate = ws.unmixingModels[i];
    if (canApplyUnmixModel(ds, candidate)) return candidate;
  }
  return undefined;
}

interface PreparedDatasetResult {
  dataset: FcsDataset;
  compensated: boolean;
  unmixed: boolean;
  compMatrix?: CompensationMatrix;
  unmixingModel?: SpectralUnmixingModel;
  appliedEmbeddedSpillover: boolean;
}

/**
 * Prepare a dataset for evaluation with 3-way Studio / CLI / MCP parity:
 * 1. Honor `--raw` (no unmixing, no compensation).
 * 2. Apply matching workspace unmixing model (`ws.unmixingModels`) if present.
 * 3. Never double-compensate datasets already marked `FLOWCYTO_COMPENSATED`.
 * 4. Apply matching per-sample workspace compensation matrix (`ws.compensationMatrices`)
 *    regardless of `ds.modality` (e.g. conventional panels classified as spectral).
 * 5. Only auto-apply embedded `$SPILLOVER` when NO explicit workspace was loaded from disk
 *    (respecting explicit `ws.compensationMatrices: []` in `.flowcyto.json`).
 */
function prepareDatasetForEvaluation(
  ds: FcsDataset,
  ws: FlowCytoWorkspace,
  options: {
    rawFlag: boolean;
    hasExplicitWorkspace?: boolean;
    sampleKey?: string;
  },
): PreparedDatasetResult {
  if (options.rawFlag) {
    return {
      dataset: ds,
      compensated: false,
      unmixed: false,
      appliedEmbeddedSpillover: false,
    };
  }

  // Batch normalization runs last; correcting its output again would undo the alignment
  if (ds.keywords.FLOWCYTO_BATCH_NORMALIZED) {
    return {
      dataset: ds,
      compensated: isDatasetAlreadyCompensated(ds),
      unmixed: false,
      appliedEmbeddedSpillover: false,
    };
  }

  if (isDatasetAlreadyUnmixed(ds)) {
    return {
      dataset: ds,
      compensated: false,
      unmixed: true,
      unmixingModel: selectUnmixModelForDataset(ds, ws, options.sampleKey),
      appliedEmbeddedSpillover: false,
    };
  }

  const unmixModel = selectUnmixModelForDataset(ds, ws, options.sampleKey);
  if (unmixModel) {
    return {
      dataset: unmixSpectral(ds, unmixModel).dataset,
      compensated: false,
      unmixed: true,
      unmixingModel: unmixModel,
      appliedEmbeddedSpillover: false,
    };
  }

  if (isDatasetAlreadyCompensated(ds)) {
    return {
      dataset: ds,
      compensated: true,
      unmixed: false,
      compMatrix: selectCompMatrixForDataset(ds, ws, options.sampleKey),
      appliedEmbeddedSpillover: false,
    };
  }

  const wsComp = selectCompMatrixForDataset(ds, ws, options.sampleKey);
  if (wsComp) {
    return {
      dataset: applyCompensation(ds, wsComp),
      compensated: true,
      unmixed: false,
      compMatrix: wsComp,
      appliedEmbeddedSpillover: false,
    };
  }

  if (!options.hasExplicitWorkspace && ds.spillover && ds.modality === 'conventional') {
    const embedded = buildCompensationMatrix(
      ds.spillover,
      `embedded_${ds.sampleName}`,
      `${ds.sampleName} Embedded`,
    );
    return {
      dataset: applyCompensation(ds, embedded),
      compensated: true,
      unmixed: false,
      compMatrix: embedded,
      appliedEmbeddedSpillover: true,
    };
  }

  return {
    dataset: ds,
    compensated: false,
    unmixed: false,
    appliedEmbeddedSpillover: false,
  };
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

function resolveGateMaskOrThrow(
  ds: FcsDataset,
  ws: FlowCytoWorkspace,
  gateId: string | undefined,
  rootMask?: Uint8Array | null,
  gatesOverride?: readonly cytoCore.GateNode[],
  transformsOverride?: Record<string, cytoCore.TransformSpec>,
  rawDs?: FcsDataset,
): Uint8Array | null {
  if (!gateId) return rootMask ?? null;
  const activeGates = gatesOverride ?? ws.gates;
  const activeTransforms = transformsOverride ?? ws.transforms;
  if (!activeGates.some((g) => g.id === gateId)) {
    const available = activeGates.map((g) => g.id).join(', ');
    throw new CliError(
      `Gate "${gateId}" not found in workspace${available ? ` (available: ${available})` : ' (no gates loaded; pass --workspace <file>)'}`,
      EXIT_USAGE,
    );
  }
  const ev = evaluateGateDag(ds, activeGates, {
    transforms: activeTransforms,
    compensationMatrices: ws.compensationMatrices,
    unmixingModels: ws.unmixingModels,
    uncompensatedDataset: rawDs ?? ds,
    rootMask: rootMask ?? null,
  });
  const mask = ev.masks.get(gateId);
  if (!mask) {
    throw new CliError(`Gate "${gateId}" could not be evaluated on "${ds.sampleName}"`, EXIT_USAGE);
  }
  return mask;
}

/**
 * Apply the workspace's active compensation matrix (or embedded `$SPILLOVER` if present)
 * unless the user explicitly passed `--raw` or the dataset is already compensated.
 */
function maybeCompensateDataset(
  ds: FcsDataset,
  ws: FlowCytoWorkspace,
  rawFlag: boolean,
  options: { hasExplicitWorkspace?: boolean; sampleKey?: string } = {},
): FcsDataset {
  return prepareDatasetForEvaluation(ds, ws, {
    rawFlag,
    hasExplicitWorkspace: options.hasExplicitWorkspace,
    sampleKey: options.sampleKey,
  }).dataset;
}

function sanitizeAcsFcsName(rawName: string): string {
  const leaf = rawName.split(/[\\/]/).filter(Boolean).pop() ?? 'sample.fcs';
  const cleaned = leaf.replace(/[^a-zA-Z0-9._-]/g, '_') || 'sample';
  return /\.fcs$/i.test(cleaned) ? cleaned : `${cleaned}.fcs`;
}

function sanitizeStemAscii(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_') || 'sample';
}

function disambiguateSampleFiles(
  files: readonly string[],
): Array<{ fp: string; key: string; safeStem: string }> {
  const baseCounts = new Map<string, number>();
  for (const fp of files) {
    const base = path.basename(fp);
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
  }
  const usedKeys = new Set<string>();
  const usedSafeStems = new Set<string>();
  return files.map((fp) => {
    const resolved = path.resolve(fp);
    const base = path.basename(resolved);
    const rawStem = path.basename(resolved, path.extname(resolved));
    const asciiStem = sanitizeStemAscii(rawStem);
    if (
      (baseCounts.get(base) ?? 0) <= 1 &&
      !usedKeys.has(base) &&
      !usedSafeStems.has(asciiStem)
    ) {
      usedKeys.add(base);
      usedSafeStems.add(asciiStem);
      return { fp, key: base, safeStem: asciiStem };
    }
    const parts = resolved.split(path.sep).filter(Boolean);
    let key = base;
    let safeStem = asciiStem;
    let found = false;
    for (let depth = 2; depth <= parts.length; depth++) {
      const slice = parts.slice(-depth);
      const candKey = slice.join('/');
      const prefix = slice
        .slice(0, -1)
        .join('__')
        .replace(/[^a-zA-Z0-9._-]/g, '_');
      const candStem = `${prefix}__${asciiStem}`;
      if (!usedKeys.has(candKey) && !usedSafeStems.has(candStem)) {
        key = candKey;
        safeStem = candStem;
        found = true;
        break;
      }
    }
    if (!found) {
      let suffix = 2;
      while (usedKeys.has(`${key}#${suffix}`) || usedSafeStems.has(`${safeStem}_${suffix}`)) {
        suffix++;
      }
      if (usedKeys.has(key)) key = `${key}#${suffix}`;
      if (usedSafeStems.has(safeStem)) safeStem = `${safeStem}_${suffix}`;
    }
    usedKeys.add(key);
    usedSafeStems.add(safeStem);
    return { fp, key, safeStem };
  });
}

function matchSimplePattern(text: string, pattern: string): boolean {
  const lowerText = text.toLowerCase();
  const lowerPat = pattern.toLowerCase();
  if (lowerPat.includes('*') || lowerPat.includes('?')) {
    // A wildcard covers the whole file name, as in a shell: `low_*` must not take `slow_1.fcs` or a folder
    // called low_runs. The extension may be left out.
    const escaped = lowerPat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/\\\\]*').replace(/\?/g, '[^/\\\\]');
    return new RegExp(`^(?:.*[/\\\\])?${escaped}(?:\\.(?:fcs|lmd))?$`).test(lowerText);
  }
  return lowerText.includes(lowerPat);
}

/**
 * Load single-stain, unstained, and FMO control datasets from a directory, matching single-stain
 * tubes to sample channels by $SRC first and longest exact/base token score (preventing PE from
 * matching PE-Cy7 controls and supporting tubes without `-A` suffixes).
 */
function loadControlsFromDir(
  controlsDir: string,
  sampleDs: FcsDataset,
  excludeSamplePath?: string,
): {
  unstained?: FcsDataset;
  singleStains: Record<string, FcsDataset>;
  fmoChannels: string[];
  fmoDatasets: Record<string, FcsDataset>;
} {
  const ctrlFiles = listFcsFiles(controlsDir);
  const excludeAbs = excludeSamplePath ? path.resolve(excludeSamplePath) : undefined;
  let unstained: FcsDataset | undefined;
  const singleStains: Record<string, FcsDataset> = {};
  const fmoChannels: string[] = [];
  const fmoDatasets: Record<string, FcsDataset> = {};

  for (const f of ctrlFiles) {
    if (excludeAbs && path.resolve(f) === excludeAbs) continue;
    const ctrlDs = loadDatasetFile(f);
    const base = path.basename(f, path.extname(f));
    const lowerBase = base.toLowerCase();
    const role = classifySampleRole(ctrlDs);

    if (role === 'unstained' || lowerBase.includes('unstained')) {
      unstained = ctrlDs;
      continue;
    }

    if (role === 'fmo' || /(?:^|[^a-z])fmo(?:$|[^a-z])/i.test(lowerBase)) {
      const afterFmo = base.replace(/^.*FMO[-_\s]?/i, '');
      const parts = afterFmo.split(/[-_/\s]+/).filter(Boolean);
      let matchedCh: string | undefined;
      for (const part of parts) {
        const idx = resolveChannelIndex(sampleDs, part);
        if (idx >= 0 && !sampleDs.channels[idx].isScatterOrTime) {
          matchedCh = sampleDs.channels[idx].name;
          break;
        }
      }
      if (!matchedCh) {
        const allParts = base.split(/[^a-zA-Z0-9]+/).filter((t) => t.length >= 2 && t.toLowerCase() !== 'fmo');
        for (const part of allParts) {
          const idx = resolveChannelIndex(sampleDs, part);
          if (idx >= 0 && !sampleDs.channels[idx].isScatterOrTime) {
            matchedCh = sampleDs.channels[idx].name;
            break;
          }
        }
      }
      if (matchedCh) {
        if (!fmoChannels.includes(matchedCh)) fmoChannels.push(matchedCh);
        fmoDatasets[matchedCh] = ctrlDs;
      }
      continue;
    }

    // Check $SRC keyword (e.g. "Single Stain Control PE-Cy7-A") first
    const src = (ctrlDs.keywords.$SRC ?? '').trim();
    const srcMatch = /^Single Stain Control\s+(.+)$/i.exec(src);
    if (srcMatch) {
      const idx = resolveChannelIndex(sampleDs, srcMatch[1].trim());
      if (idx >= 0 && !sampleDs.channels[idx].isScatterOrTime) {
        singleStains[sampleDs.channels[idx].name] = ctrlDs;
        continue;
      }
    }

    // Skip obvious biological tubes when scanning a mixed study folder
    if (
      role === 'sample' &&
      /(?:healthy|stimulated|donor|patient|pbmc|sample)/i.test(lowerBase) &&
      !/(?:comp|single|bead|ref|ctrl|control)/i.test(lowerBase)
    ) {
      continue;
    }

    // Score candidate channels using stripped-prefix exact match > full channel > base channel (longest wins)
    const strippedFile = lowerBase
      .replace(/^(?:single[\s_-]*stain|comp|spectral[\s_-]*ref|ref|ctrl|control|beads?)[\s_-]+/i, '')
      .replace(/[\s_-]+(?:beads?|ctrl|control|comp|ref)$/i, '');
    const normStripped = strippedFile.replace(/[^a-z0-9]/g, '');
    const normFile = lowerBase.replace(/[^a-z0-9]/g, '');
    const fileTokens = lowerBase.split(/[^a-z0-9]+/).filter(Boolean);

    let bestCh: (typeof sampleDs.channels)[number] | undefined;
    let bestScore = 0;
    for (const ch of sampleDs.channels) {
      if (ch.isScatterOrTime) continue;
      const normFull = ch.name.toLowerCase().replace(/[^a-z0-9]/g, '');
      const baseNoSuffix = ch.name.toLowerCase().replace(/[-_][ahw]$/i, '');
      const normBase = baseNoSuffix.replace(/[^a-z0-9]/g, '');
      const normStain = ch.stain.toLowerCase().replace(/[^a-z0-9]/g, '');

      let score = 0;
      if (normStripped === normFull || normStripped === normBase) {
        score = 10000 + normFull.length;
      } else if (normStain.length >= 2 && normStripped === normStain) {
        score = 9000 + normStain.length;
      } else if (normFull.length >= 2 && normFile.includes(normFull)) {
        score = 2000 + normFull.length;
      } else if (normBase.length >= 2 && (fileTokens.includes(normBase) || normStripped === normBase)) {
        score = 1500 + normBase.length;
      } else if (normBase.length >= 2 && normFile.includes(normBase)) {
        score = 1000 + normBase.length;
      }
      if (score > bestScore) {
        bestScore = score;
        bestCh = ch;
      }
    }
    if (bestCh) {
      singleStains[bestCh.name] = ctrlDs;
    }
  }

  return { unstained, singleStains, fmoChannels, fmoDatasets };
}

const CSV_FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

function exportMultiSampleStatsTable(
  perSample: ReadonlyArray<{ sampleName: string; stats: readonly PopulationStats[] }>,
  format: 'csv' | 'tsv',
): string {
  if (perSample.length === 0) return '';
  if (perSample.length === 1) {
    return exportStatsTable(perSample[0].stats, format, perSample[0].sampleName);
  }
  const sep = format === 'tsv' ? '\t' : ',';
  const esc = (v: string | number): string => {
    if (typeof v === 'number') {
      return Number.isFinite(v) ? String(v) : '';
    }
    let s = String(v);
    if (CSV_FORMULA_PREFIX_RE.test(s)) {
      s = `'${s}`;
    }
    if (s.includes(sep) || s.includes('"') || s.includes('\n') || s.includes('\r')) {
      return `"${s.replaceAll('"', '""')}"`;
    }
    return s;
  };
  const fmtNum = (v: number | null | undefined, digits: number): string | number =>
    typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(digits)) : '';

  const channelOrder: string[] = [];
  const channelSet = new Set<string>();
  for (const entry of perSample) {
    for (const st of entry.stats) {
      for (const chName of Object.keys(st.channels)) {
        if (!channelSet.has(chName)) {
          channelSet.add(chName);
          channelOrder.push(chName);
        }
      }
    }
  }
  const header = [
    'Sample',
    'GateID',
    'Population',
    'ParentID',
    'Count',
    'PctParent',
    'PctTotal',
    ...channelOrder.flatMap((c) => [`${c}_MFI`, `${c}_gMFI`, `${c}_Median`, `${c}_rSD`]),
  ];
  const lines: string[] = [header.map(esc).join(sep)];
  for (const entry of perSample) {
    for (const row of entry.stats) {
      const cells: Array<string | number> = [
        entry.sampleName,
        row.gateId,
        row.gateName,
        row.parentId ?? 'root',
        row.count,
        fmtNum(row.pctParent, 3),
        fmtNum(row.pctTotal, 3),
      ];
      for (const chName of channelOrder) {
        const cs = row.channels[chName];
        if (cs) {
          cells.push(
            fmtNum(cs.mean, 2),
            fmtNum(cs.gMFI, 2),
            fmtNum(cs.median, 2),
            fmtNum(cs.rSD, 2),
          );
        } else {
          cells.push('', '', '', '');
        }
      }
      lines.push(cells.map(esc).join(sep));
    }
  }
  return lines.join('\n') + '\n';
}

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
      signal:
        init?.signal ??
        (typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal
          ? AbortSignal.timeout(30_000)
          : undefined),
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
          if (Object.keys(types).length > 0) dbSchemaTypes = types;
        }
      }
    } catch {
      // Fallback handled on POST /v1/pages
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
        };
        if (bodyObj.properties && typeof bodyObj.properties === 'object') {
          const titleKey = dbTitleProp ?? 'Name';
          const originalTitle =
            bodyObj.properties[titleKey] ?? bodyObj.properties.Name ?? bodyObj.properties.title;
          const filtered: Record<string, unknown> = {};
          if (originalTitle) filtered[titleKey] = originalTitle;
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
        // Fall through
      }
    }

    const res = await hardenedFetch(input, init);
    if (isDbPagePost && !dbSchemaTypes && res.status === 400) {
      const errBody = await res.clone().text().catch(() => '');
      if (/is not a property that exists/i.test(errBody)) {
        try {
          const bodyObj = JSON.parse(init!.body as string) as {
            properties?: Record<string, unknown>;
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

/**
 * Execute `analyzeStudy` without double-compensating already-compensated FCS files
 * and without crashing on partial-channel workspace matrices, honoring `--raw`.
 */
function runAnalyzeStudySafe(
  rawDatasets: Map<string, FcsDataset>,
  ws: FlowCytoWorkspace,
  options: {
    templateId?: string;
    minGoodFraction?: number;
    applyToWorkspace?: boolean;
    channels?: string[];
    rawFlag?: boolean;
    hasExplicitWorkspace?: boolean;
  },
) {
  const rawFlag = Boolean(options.rawFlag);
  const allEntries = Array.from(rawDatasets.entries()).map(([id, ds]) => ({
    id,
    ds,
    role: classifySampleRole(ds),
  }));
  const primaryEntry = allEntries.find((e) => e.role === 'sample') ?? allEntries[0];

  let effectiveComp: CompensationMatrix | undefined;
  if (!rawFlag && primaryEntry) {
    const pDs = primaryEntry.ds;
    const matchedWsComp = selectCompMatrixForDataset(pDs, ws, primaryEntry.id);
    if (matchedWsComp) {
      effectiveComp = matchedWsComp;
    } else if (
      !options.hasExplicitWorkspace &&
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

  const evalDatasets = new Map<string, FcsDataset>();
  let anyCompensated = false;
  const fmoChannels: string[] = [];

  for (const [id, rawDs] of rawDatasets.entries()) {
    let evalDs = rawDs;
    if (!rawFlag) {
      if (isDatasetAlreadyCompensated(rawDs)) {
        anyCompensated = true;
      } else if (effectiveComp && canApplyCompMatrix(rawDs, effectiveComp)) {
        evalDs = applyCompensation(rawDs, effectiveComp);
        anyCompensated = true;
      }
    }
    evalDatasets.set(id, evalDs);

    if (primaryEntry && classifySampleRole(rawDs) === 'fmo') {
      const stem = rawDs.sampleName.replace(/\.(fcs|lmd)$/i, '');
      const afterFmo = stem.replace(/^.*FMO[-_\s]?/i, '');
      for (const part of afterFmo.split(/[-_/\s]+/).filter(Boolean)) {
        const idx = resolveChannelIndex(primaryEntry.ds, part);
        if (idx >= 0 && !primaryEntry.ds.channels[idx].isScatterOrTime) {
          const chName = primaryEntry.ds.channels[idx].name;
          if (!fmoChannels.includes(chName)) fmoChannels.push(chName);
          break;
        }
      }
    }
  }

  // Run analyzeStudy on RAW uncompensated datasets when all entries are compatible with effectiveComp
  // so PeacoQC runs strictly pre-compensation (never post-compensation!).
  const allCompCompatible =
    !effectiveComp ||
    Array.from(rawDatasets.values()).every(
      (ds) =>
        isDatasetAlreadyCompensated(ds) ||
        ds.modality !== 'conventional' ||
        canApplyCompMatrix(ds, effectiveComp!),
    );

  const studyInputDatasets = new Map<string, FcsDataset>();
  let wsProxyComp: CompensationMatrix[] = [];

  if (rawFlag) {
    for (const [id, rawDs] of rawDatasets.entries()) {
      studyInputDatasets.set(id, { ...rawDs, spillover: undefined });
    }
  } else if (allCompCompatible && (!effectiveComp || primaryEntry?.ds.modality === 'conventional')) {
    for (const [id, rawDs] of rawDatasets.entries()) {
      studyInputDatasets.set(id, { ...rawDs, spillover: undefined });
    }
    if (effectiveComp) wsProxyComp = [effectiveComp];
  } else {
    for (const [id, evalDs] of evalDatasets.entries()) {
      studyInputDatasets.set(id, { ...evalDs, spillover: undefined });
    }
  }

  const wsProxy: FlowCytoWorkspace = {
    ...ws,
    compensationMatrices: wsProxyComp,
    gates: [...ws.gates],
    provenance: [...ws.provenance],
  };

  const res = analyzeStudy({
    datasets: studyInputDatasets,
    workspace: wsProxy,
    templateId: options.templateId,
    minGoodFraction: options.minGoodFraction,
    applyToWorkspace: options.applyToWorkspace,
    channels: options.channels,
  });

  // Ensure primary QC is always computed on raw uncompensated data
  const primaryRawDs = rawDatasets.get(res.primarySampleId) ?? primaryEntry?.ds;
  if (primaryRawDs && !rawFlag && !allCompCompatible) {
    res.qc = runTimeSeriesQc(primaryRawDs, { minGoodFraction: options.minGoodFraction });
  }

  if (options.applyToWorkspace !== false) {
    ws.gates = wsProxy.gates;
    if (effectiveComp && !ws.compensationMatrices.some((m) => m.id === effectiveComp!.id)) {
      ws.compensationMatrices.push(effectiveComp);
    }
  }

  res.compensationApplied = anyCompensated;
  const primaryEvalDs = evalDatasets.get(res.primarySampleId) ?? primaryEntry?.ds;
  if (primaryEvalDs) {
    res.diagnostics = sanitizeDiagnostics(
      diagnosePanel(primaryEvalDs, {
        comp: rawFlag ? undefined : effectiveComp,
        model: ws.unmixingModels.at(-1),
        transforms: ws.transforms,
        fmoChannels,
        qc: res.qc,
      }),
    );
  }

  return { res, evalDatasets, effectiveComp };
}

/** Parse `--fmo` specifier (`file.fcs` or `CH=file.fcs[,CH2=file2.fcs]`) into a channel-keyed FMO map. */
function resolveFmoDatasets(
  ds: FcsDataset,
  fmoSpec: string,
  ws: FlowCytoWorkspace,
  rawFlag: boolean,
): Record<string, FcsDataset> {
  const map: Record<string, FcsDataset> = {};
  const entries = fmoSpec.split(',').map((s) => s.trim()).filter(Boolean);
  for (const entry of entries) {
    const eqIdx = entry.indexOf('=');
    if (eqIdx > 0 && !fs.existsSync(path.resolve(entry))) {
      const chKey = entry.slice(0, eqIdx).trim();
      const filePath = entry.slice(eqIdx + 1).trim();
      const fmoDs = maybeCompensateDataset(loadDatasetFile(filePath), ws, rawFlag);
      map[chKey] = fmoDs;
      const idx = resolveChannelIndex(ds, chKey);
      if (idx >= 0) {
        const ch = ds.channels[idx];
        map[ch.name] = fmoDs;
        if (ch.stain) map[ch.stain] = fmoDs;
      }
      continue;
    }
    const fmoDs = maybeCompensateDataset(loadDatasetFile(entry), ws, rawFlag);
    const base = path.basename(entry, path.extname(entry)).toLowerCase();
    const normBase = base.replace(/[^a-z0-9]/g, '');
    const tokens = base.split(/[^a-z0-9]+/).filter((t) => t.length >= 2 && t !== 'fmo');
    let matched: (typeof ds.channels)[number] | undefined;
    let bestScore = 0;
    for (const c of ds.channels) {
      if (c.isScatterOrTime) continue;
      const normName = c.name.toLowerCase().replace(/[^a-z0-9]/g, '');
      const baseName = c.name.toLowerCase().replace(/[-_][ahw]$/i, '').replace(/[^a-z0-9]/g, '');
      const normStain = c.stain.toLowerCase().replace(/[^a-z0-9]/g, '');
      let score = 0;
      for (const cand of [normName, baseName, normStain]) {
        if (cand.length < 2) continue;
        if (tokens.includes(cand)) {
          score = Math.max(score, 1000 + cand.length);
        } else if (normBase.includes(cand)) {
          score = Math.max(score, cand.length);
        }
      }
      if (score > bestScore) {
        bestScore = score;
        matched = c;
      }
    }
    if (matched) {
      map[matched.name] = fmoDs;
      if (matched.stain) map[matched.stain] = fmoDs;
    } else {
      map[path.basename(entry)] = fmoDs;
    }
  }
  return map;
}

function lookupFmoForChannel(
  fmoDatasets: Record<string, FcsDataset>,
  ds: FcsDataset,
  channelName: string,
): FcsDataset | undefined {
  if (fmoDatasets[channelName]) return fmoDatasets[channelName];
  const ci = resolveChannelIndex(ds, channelName);
  const meta = ci >= 0 ? ds.channels[ci] : undefined;
  if (meta) {
    if (fmoDatasets[meta.name]) return fmoDatasets[meta.name];
    if (meta.stain && fmoDatasets[meta.stain]) return fmoDatasets[meta.stain];
  }
  for (const [k, fmoDs] of Object.entries(fmoDatasets)) {
    if (k.toLowerCase() === channelName.toLowerCase()) return fmoDs;
    if (meta?.stain && k.toLowerCase() === meta.stain.toLowerCase()) return fmoDs;
    if (ci >= 0 && resolveChannelIndex(ds, k) === ci) return fmoDs;
  }
  return undefined;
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

function gateMatchesChannel(
  ds: FcsDataset,
  gate: GateNode,
  chQuery: string,
): 'x' | 'y' | null {
  if (gate.type === 'boolean') return null;
  const queryIdx = resolveChannelIndex(ds, chQuery);
  const matches = (gateCh: string): boolean => {
    if (gateCh.toLowerCase() === chQuery.toLowerCase()) return true;
    const gateIdx = resolveChannelIndex(ds, gateCh);
    return queryIdx >= 0 && gateIdx === queryIdx;
  };
  if (matches(gate.xChannel)) return 'x';
  if ('yChannel' in gate && gate.yChannel && matches(gate.yChannel)) return 'y';
  return null;
}

function emitOutput(parsed: ParsedCliArgs, data: unknown, humanText: string): void {
  if (parsed.json) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  } else if (!parsed.quiet) {
    process.stdout.write(humanText.endsWith('\n') ? humanText : humanText + '\n');
  }
}

function listFcsFiles(
  target: string,
  options: { recursive?: boolean; includeAcs?: boolean } = {},
): string[] {
  const recursive = options.recursive !== false;
  const extRe = options.includeAcs ? /\.(fcs|lmd|acs)$/i : /\.(fcs|lmd)$/i;

  // Support Windows / PowerShell literal glob patterns like "*.fcs" or "./dir/*.fcs"
  if (/[*?]/.test(target) && !fs.existsSync(path.resolve(target))) {
    const dirPart = path.dirname(target);
    const patPart = path.basename(target);
    const resolvedDir = path.resolve(dirPart || '.');
    if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
      throw new CliError(`Directory not found for glob "${target}"`, EXIT_ERROR);
    }
    const reStr =
      '^' +
      patPart
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.') +
      '$';
    const re = new RegExp(reStr, 'i');
    return fs
      .readdirSync(resolvedDir)
      .filter((f) => re.test(f) && extRe.test(f))
      .sort()
      .map((f) => path.join(resolvedDir, f));
  }

  const resolved = path.resolve(target);
  if (!fs.existsSync(resolved)) {
    throw new CliError(`File or directory not found: ${target}`, EXIT_ERROR);
  }
  const stat = fs.statSync(resolved); // follows symlinks cleanly!
  if (stat.isDirectory()) {
    const found: string[] = [];
    const visitedDirs = new Set<string>();
    const walk = (dir: string) => {
      let realDir: string;
      try {
        realDir = fs.realpathSync(dir);
      } catch {
        return;
      }
      if (visitedDirs.has(realDir)) return;
      visitedDirs.add(realDir);

      const entries = fs.readdirSync(dir).sort();
      for (const name of entries) {
        if (name.startsWith('.') || name === 'node_modules') continue;
        const full = path.join(dir, name);
        let entryStat: fs.Stats;
        try {
          entryStat = fs.statSync(full);
        } catch {
          continue;
        }
        if (entryStat.isDirectory()) {
          if (recursive) walk(full);
        } else if (entryStat.isFile() && extRe.test(name)) {
          found.push(full);
        }
      }
    };
    walk(resolved);
    return found.sort();
  }
  return [resolved];
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === 'string' ? v : undefined;
}

function numFlag(flags: Record<string, string | boolean>, key: string, fallback?: number): number | undefined {
  const v = strFlag(flags, key);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) {
    throw new CliError(`Invalid numeric value for --${key}: "${v}"`, EXIT_USAGE);
  }
  return n;
}

function intFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
  const n = numFlag(flags, key);
  if (n !== undefined && !Number.isInteger(n)) {
    throw new CliError(`--${key} must be an integer`, EXIT_USAGE);
  }
  return n;
}

function listFlag(flags: Record<string, string | boolean>, key: string): string[] | undefined {
  const raw = strFlag(flags, key);
  if (raw === undefined) return undefined;
  const items = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (items.length === 0) throw new CliError(`--${key} must not be empty`, EXIT_USAGE);
  return items;
}

function choiceFlag<T extends string>(
  flags: Record<string, string | boolean>,
  key: string,
  choices: readonly T[],
): T | undefined {
  const raw = flags[key];
  if (raw === undefined) return undefined;
  const match = choices.find((c) => c === raw);
  if (match === undefined) {
    throw new CliError(`Unknown --${key} "${String(raw)}" (expected ${choices.join('|')})`, EXIT_USAGE);
  }
  return match;
}

interface PreparedCohortFile {
  fp: string;
  key: string;
  safeStem: string;
  dataset: FcsDataset;
  prepared: PreparedDatasetResult;
}

function loadCohortFiles(
  paths: Iterable<string>,
  ws: FlowCytoWorkspace,
  options: { rawFlag: boolean; hasExplicitWorkspace: boolean },
): PreparedCohortFile[] {
  return disambiguateSampleFiles([...paths]).map((file) => {
    const prepared = prepareDatasetForEvaluation(loadDatasetFile(file.fp), ws, {
      ...options,
      sampleKey: file.key,
    });
    return { ...file, dataset: prepared.dataset, prepared };
  });
}

/**
 * Save the corrections applied to each file into a workspace this command is creating. Embedded spillover
 * is only auto-applied when no workspace exists, so without this a rerun would analyze raw data.
 */
function recordAppliedCorrections(ws: FlowCytoWorkspace, files: readonly PreparedCohortFile[]): void {
  for (const { key, dataset, prepared } of files) {
    let { compMatrix } = prepared;
    const { unmixingModel, appliedEmbeddedSpillover } = prepared;
    // File keys are unique; the default ID uses $FIL, which may repeat
    if (compMatrix && appliedEmbeddedSpillover) compMatrix = { ...compMatrix, id: `embedded_${key}` };
    if (compMatrix && !ws.compensationMatrices.some((m) => m.id === compMatrix.id)) {
      ws.compensationMatrices.push(compMatrix);
    }
    if (unmixingModel && !ws.unmixingModels.some((m) => m.id === unmixingModel.id)) {
      ws.unmixingModels.push(unmixingModel);
    }
    ws.samples.push({
      id: key,
      name: dataset.sampleName,
      groupId: 'all_samples',
      modality: dataset.modality,
      eventCount: dataset.eventCount,
      ...(compMatrix ? { compensationId: compMatrix.id } : {}),
      ...(unmixingModel ? { unmixingId: unmixingModel.id } : {}),
    });
  }
}

/** Run a registry tool, reporting invalid option values as usage errors. */
function runCohortTool(
  name: 'cohort_highdim' | 'batch_normalize',
  input: Record<string, unknown>,
  ctx: CytoToolContext,
): unknown {
  const checked = CYTO_TOOLS[name].inputSchema.safeParse(input);
  if (!checked.success) {
    throw new CliError(
      `Invalid options: ${checked.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
      EXIT_USAGE,
    );
  }
  return executeCytoTool(name, input, ctx);
}

/** Metadata row for a loaded file; workspaces may key rows by sample ID, file name, or sample name. */
function findCliMetadata(
  ws: FlowCytoWorkspace,
  key: string,
  dataset: FcsDataset,
): SampleMetadataRow | undefined {
  const rows = ws.sampleMetadata ?? [];
  const refId = findWorkspaceSampleRef(ws, dataset, key)?.id;
  return rows.find((r) => r.sampleId === key || r.sampleId === refId) ?? findSampleMetadata(rows, key, dataset);
}

/** Donor token in a file name, e.g. "Donor1" in PBMC_Stim_Donor1.fcs; undefined unless exactly one. */
function donorFromFileName(key: string): string | undefined {
  const stem = path.basename(key, path.extname(key));
  const found = new Set(
    Array.from(stem.matchAll(/(?:^|[^a-z0-9])((?:donor|subject|patient|mouse)[-_ ]?[a-z0-9]+)(?![a-z0-9])/gi), (m) =>
      m[1].toLowerCase().replace(/[-_ ]/g, ''),
    ),
  );
  return found.size === 1 ? [...found][0] : undefined;
}

interface CompareTestPlan {
  design: CohortDesign;
  nonParametric: boolean;
  postHoc?: 'tukey' | 'dunnett';
}

/** Statistical options of `compare`; null when none was given, which keeps the original behavior. */
function parseCompareTestPlan(flags: Record<string, string | boolean>): CompareTestPlan | null {
  const paired = Boolean(flags.paired);
  const nonParametric = Boolean(flags['non-parametric']);
  const requested = choiceFlag(flags, 'design', [
    'two-group-unpaired',
    'two-group-paired',
    'multi-group-anova',
    'multi-group-kruskal',
  ] as const);
  const postHoc = choiceFlag(flags, 'post-hoc', ['tukey', 'dunnett'] as const);
  if (!paired && !nonParametric && !requested && !postHoc) return null;
  const design = requested ?? (paired ? 'two-group-paired' : 'two-group-unpaired');
  if (paired && design !== 'two-group-paired') {
    throw new CliError(`--paired conflicts with --design ${design}`, EXIT_USAGE);
  }
  if (postHoc && (design !== 'multi-group-anova' || nonParametric)) {
    throw new CliError('--post-hoc requires --design multi-group-anova without --non-parametric', EXIT_USAGE);
  }
  if (postHoc === 'dunnett' && typeof flags.baseline !== 'string') {
    throw new CliError('--post-hoc dunnett requires --baseline to name the control group', EXIT_USAGE);
  }
  return { design, nonParametric, postHoc };
}

type LabeledSample = CohortDatasetEntry & { condition: string };

/** Per-gate tests on % parent, over the same gates and QC masks as the comparison table. */
function runCompareTests(
  ws: FlowCytoWorkspace,
  samples: readonly LabeledSample[],
  plan: CompareTestPlan,
  baselineCondition: string | undefined,
) {
  const metadata = samples.map((s): SampleMetadataRow => ({
    sampleId: s.id,
    sampleName: s.dataset.sampleName,
    condition: s.condition,
    donor: findCliMetadata(ws, s.id, s.dataset)?.donor || donorFromFileName(s.id),
  }));
  if (plan.design === 'two-group-paired') {
    const missing = metadata.filter((m) => !m.donor).map((m) => m.sampleId);
    if (missing.length > 0) {
      throw new CliError(
        `Paired tests need a donor for every sample, from workspace sampleMetadata or a file-name token such as "Donor1"; missing for: ${missing.join(', ')}`,
        EXIT_USAGE,
      );
    }
  }
  const { features, warnings } = buildCohortFeatureMatrix(samples, ws.gates, { transforms: ws.transforms });
  const suite: CohortStatisticsResult = runCohortStatisticalSuite(features, metadata, {
    ...plan,
    baselineCondition,
  });
  return {
    metric: 'pctParent' as const,
    ...suite,
    samples: metadata.map(({ sampleId, condition, donor }) => ({ sampleId, condition, donor })),
    rows: suite.rows.map((row, i) => ({ ...features[i], ...row })),
    warnings: [...warnings, ...suite.warnings],
  };
}

function formatCompareTests(stats: ReturnType<typeof runCompareTests>): string[] {
  const num = (v: number | null): string => (v === null ? 'n/a' : v.toPrecision(3));
  return [
    `Statistics (${stats.test}, ${stats.conditions.join(' vs ')}, ${stats.testedFeatures} population(s) tested):`,
    ...stats.rows.flatMap((r) => [
      `  ${r.feature}: ${stats.statisticName}=${num(r.statistic)} p=${num(r.pValue)} q=${num(r.qValue)}${r.significant ? ' *' : ''}`,
      ...r.comparisons
        .filter((c) => c.significant)
        .map((c) => `    ${c.groupA} vs ${c.groupB}: adjusted p=${num(c.adjustedPValue)}`),
    ]),
    ...stats.warnings.map((w) => `  Warning: ${w}`),
  ];
}

export const CLI_HELP_TEXT = `flowcyto — Open-source AI-native flow cytometry workbench CLI

Usage:
  flowcyto <command> [args] [options]

Commands:
  inspect <file-or-dir>         Inspect FCS/LMD/ACS headers, channels, modality, spillover
  qc <files...>                 PeacoQC time-series QC (--min-good 0.85, exit 3 on fail)
  compensate <sample>           Compute/apply compensation (--controls <dir> | --matrix <file>)
  unmix <sample>                Full-spectrum OLS/WLS/NNLS unmixing (--controls <dir> --method nnls)
  gate <sample>                 Propose, add, evaluate gates, or audit FMO (--propose [--fmo <f>] [--unstained <f>])
  analyze <files...>            One-shot study pipeline (QC, comp, gates, FMO audit, comparison, diagnostics)
  compare <files...>            Compare baseline vs treatment population frequencies & MFIs (--baseline <pat>)
                                Tests: [--paired] [--non-parametric] [--design two-group-unpaired|two-group-paired|
                                multi-group-anova|multi-group-kruskal] [--post-hoc tukey|dunnett]
  diagnose <sample>             Audit margins, spillover condition number, SSM hotspots, transforms & controls
  notion <export|publish>       Export Markdown/API blocks or publish report with PNG plots to Notion
  schema [tool]                 Inspect machine-readable tool schemas and flags for AI agents
  apply-template <files...>     Headless batch template pipeline (--template <id|json> --out <dir> [--raw])
  stats <files...>              Population stats (--format table|csv|tsv|prism|json [--raw])
  dimred <sample>               PCA, UMAP, FlowSOM, or Leiden (--method pca|umap|flowsom|leiden)
  cohort-dimred <files...>      Joint multi-sample map and clusters (--method umap|pca --cluster flowsom|leiden
                                [--events-per-sample 2000] [--meta-clusters 8] [--save-codebook <ws>] [--out <json>])
  batch-norm <files...>         CytoNorm batch correction (--anchors <batch=file,...> [--channels <ch,...>]
                                [--clusters 5] [--out-dir <dir>] [--workspace <ws>])
  cell-cycle <sample>           DNA content cell-cycle model (--dna-channel <ch> [--gate <id>])
  proliferation <sample>        CFSE/CTV generation proliferation model (--dye-channel <ch> [--max-generations <n>])
  bead-assay <sample>           Multiplex cytokine bead assay (--apc-channel <ch> --pe-channel <ch>)
  plot <sample>                 Export plot (--x <ch> [--y <ch>] --format svg|png|pdf|ascii)
  convert <input>               Convert to fcs31|csv|anndata|r-script|wsp|gatingml|acs
  migrate <input>               Migrate FlowJo .wsp / Gating-ML / matrices to .flowcyto.json
  diff <a.fcs|a.ws> <b.fcs|b.ws> Semantic header/gate diff
  verify <files...>             Audit deterministic gating reproducibility (SHA-256 + 0-event drift check, exit 4 on fail)
  mcp                           Launch FlowCyto MCP server (STDIO or --http --port 47832)
  git-init [dir]                Configure .gitattributes & .git/config diff drivers
  init-agent [dir]              Generate SKILL.md and AGENTS.md for cytometry AI agents
  install-agent                 Install MCP config for 9 agent targets (Claude, Codex, Cursor, Windsurf, VS Code, ...)

Global Options:
  --json                        Strict JSON output on stdout (diagnostics on stderr)
  --sync                        Push live updates to ws://127.0.0.1:47831
  --workspace <file>            Load/save .flowcyto.json workspace
  --quiet                       Suppress human-readable output
`;

export async function runCli(argv: string[]): Promise<number> {
  const parsed = parseCliArgs(argv);
  const { command, positionals, flags } = parsed;

  if (flags.version || command === 'version') {
    emitOutput(parsed, { name: '@flowcyto/cli', version: CLI_VERSION }, `flowcyto ${CLI_VERSION}`);
    return EXIT_OK;
  }
  if (flags.help || command === 'help') {
    emitOutput(
      parsed,
      {
        name: '@flowcyto/cli',
        version: CLI_VERSION,
        usage: CLI_HELP_TEXT.trim(),
      },
      CLI_HELP_TEXT.trim(),
    );
    return EXIT_OK;
  }

  switch (command) {
    case 'inspect': {
      if (positionals.length === 0) {
        throw new CliError('Usage: flowcyto inspect <file-or-dir> [--ascii --x <ch> --y <ch>]', EXIT_USAGE);
      }
      const scanRecursive = flags['no-recursive'] ? false : true;
      const files = positionals.flatMap((t) =>
        listFcsFiles(t, { recursive: scanRecursive, includeAcs: true }),
      );
      if (files.length === 0) {
        emitOutput(parsed, { files: [] }, 'No FCS/LMD files found.');
        return EXIT_OK;
      }
      const summaries = files.map((fp) => {
        const bytes = readFileBytesZeroCopy(fp);
        const { dataset: ds, extraDatasets } = parseDatasetFromBytes(bytes, fp, {
          headerOnly: !flags.ascii,
        });
        const ascii = flags.ascii
          ? renderAsciiPlot(ds, {
              xChannel: strFlag(flags, 'x') ?? ds.channels[0].name,
              yChannel: strFlag(flags, 'y') ?? ds.channels[1]?.name,
            })
          : undefined;
        const isTextconv = Boolean(flags.textconv) || /(?:^|[\\/])git-blob-/.test(fp);
        const extraSummary =
          extraDatasets.length > 0
            ? extraDatasets.map((ed, idx) => ({
                index: idx + 1,
                sampleName: ed.sampleName,
                version: ed.version,
                modality: ed.modality,
                eventCount: ed.eventCount,
                channelCount: ed.channels.length,
                dataType: ed.dataType,
                byteOrder: ed.byteOrder,
              }))
            : undefined;
        return {
          ...(isTextconv ? {} : { file: fp }),
          sampleName: ds.sampleName,
          version: ds.version,
          modality: ds.modality,
          eventCount: ds.eventCount,
          channelCount: ds.channels.length,
          dataType: ds.dataType,
          byteOrder: ds.byteOrder,
          timestep: ds.timestep,
          hasSpillover: Boolean(ds.spillover),
          channels: ds.channels.map((c) => ({
            index: c.index,
            name: c.name,
            stain: c.stain,
            range: c.range,
          })),
          extraDatasets: extraSummary,
          keywords: flags.keywords ? ds.keywords : undefined,
          asciiPlot: ascii,
        };
      });
      await maybeSync(parsed, 'sample:load', {
        ...summaries[0],
        samplePath: path.resolve(files[0]),
      });
      const payload = summaries.length === 1 ? summaries[0] : { files: summaries };
      const human = summaries
        .map(
          (s) =>
            `${s.sampleName} (${s.version}, ${s.modality}, ${s.eventCount} events, ${s.channelCount} channels${s.hasSpillover ? ', $SPILLOVER' : ''}${s.extraDatasets ? `, +${s.extraDatasets.length} extra dataset(s)` : ''})${s.asciiPlot ? '\n' + s.asciiPlot : ''}`,
        )
        .join('\n\n');
      emitOutput(parsed, payload, human);
      return EXIT_OK;
    }

    case 'qc': {
      if (positionals.length === 0) {
        throw new CliError('Usage: flowcyto qc <files...> [--min-good 0.85]', EXIT_USAGE);
      }
      const minGood = numFlag(flags, 'min-good', 0.85)!;
      if (minGood < 0 || minGood > 1) {
        throw new CliError('--min-good must be between 0 and 1', EXIT_USAGE);
      }
      const bins = numFlag(flags, 'bins');
      if (bins !== undefined && (!Number.isInteger(bins) || bins <= 0)) {
        throw new CliError('--bins must be a positive integer (> 0)', EXIT_USAGE);
      }
      const flowZ = numFlag(flags, 'flow-z');
      if (flowZ !== undefined && flowZ <= 0) {
        throw new CliError('--flow-z must be a positive number (> 0)', EXIT_USAGE);
      }
      const signalZ = numFlag(flags, 'signal-z');
      if (signalZ !== undefined && signalZ <= 0) {
        throw new CliError('--signal-z must be a positive number (> 0)', EXIT_USAGE);
      }
      const scanRecursive = flags['no-recursive'] ? false : true;
      const files = positionals.flatMap((t) => listFcsFiles(t, { recursive: scanRecursive }));
      if (files.length === 0) {
        throw new CliError('No FCS/LMD files found for qc', EXIT_USAGE);
      }
      const results = files.map((fp) => {
        const ds = loadDatasetFile(fp);
        const r = runTimeSeriesQc(ds, {
          minGoodFraction: minGood,
          numBins: bins,
          flowRateZThreshold: flowZ,
          signalDriftZThreshold: signalZ,
        });
        return {
          file: fp,
          sampleName: r.sampleName,
          totalEvents: r.totalEvents,
          goodEvents: r.goodEvents,
          goodEventFraction: Number(r.goodEventFraction.toFixed(6)),
          marginEvents: r.marginEvents,
          flaggedBinCount: r.flaggedBinCount,
          totalBins: r.totalBins,
          passed: r.passed,
          minGoodFraction: r.minGoodFraction,
          hasTimeChannel: r.hasTimeChannel,
          flowRateAssessed: r.flowRateAssessed,
          timeUnit: r.timeUnit,
          timestep: r.timestep,
          nonMonotonicTime: r.nonMonotonicTime,
          warnings: r.warnings,
          anomalousIntervals: r.anomalousIntervals,
          flaggedChannels: r.flaggedChannels,
        };
      });
      const allPassed = results.every((r) => r.passed);
      await maybeSync(parsed, 'qc:highlight', {
        allPassed,
        sampleName: results[0]?.sampleName,
        samplePath: results[0] ? path.resolve(results[0].file) : undefined,
        qc: results[0],
        anomalousIntervals: results[0]?.anomalousIntervals ?? [],
        results,
      });
      const payload = { allPassed, minGoodFraction: minGood, results };
      const human = results
        .map((r) => {
          const baseLine = `[${r.passed ? 'PASS' : 'FAIL'}] ${r.sampleName}: ${(r.goodEventFraction * 100).toFixed(1)}% good (${r.goodEvents}/${r.totalEvents}), ${r.anomalousIntervals.length} anomaly interval(s)`;
          if (r.warnings && r.warnings.length > 0) {
            return `${baseLine}\n${r.warnings.map((w) => `  [WARN] ${w}`).join('\n')}`;
          }
          return baseLine;
        })
        .join('\n');
      emitOutput(parsed, payload, human);
      return allPassed ? EXIT_OK : EXIT_QC_FAIL;
    }

    case 'compensate': {
      if (positionals.length === 0) {
        throw new CliError('Usage: flowcyto compensate <sample.fcs> [--controls <dir> | --matrix <file>] [--out <file>]', EXIT_USAGE);
      }
      const ds = loadDatasetFile(positionals[0]);
      const controlsDir = strFlag(flags, 'controls');
      const matrixPath = strFlag(flags, 'matrix');
      let comp;
      if (matrixPath) {
        const spill = parseCompensationMatrixText(fs.readFileSync(path.resolve(matrixPath), 'utf8'));
        comp = buildCompensationMatrix(spill, 'cli_comp', path.basename(matrixPath));
      } else if (controlsDir) {
        const loadedCtrls = loadControlsFromDir(controlsDir, ds, positionals[0]);
        if (Object.keys(loadedCtrls.singleStains).length < 2) {
          throw new CliError(
            `Found fewer than 2 matching single-stain control tubes in "${controlsDir}"`,
            EXIT_USAGE,
          );
        }
        comp = computeSpilloverFromControls({
          unstained: loadedCtrls.unstained,
          singleStains: loadedCtrls.singleStains,
        });
      } else if (ds.spillover) {
        comp = buildCompensationMatrix(ds.spillover, 'embedded_comp', `${ds.sampleName} Embedded`);
      } else {
        throw new CliError('No --controls, --matrix, or embedded $SPILLOVER found', EXIT_USAGE);
      }

      const compensated = isDatasetAlreadyCompensated(ds) ? ds : applyCompensation(ds, comp);
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      ws.compensationMatrices = [
        ...ws.compensationMatrices.filter((m) => m.id !== comp.id),
        comp,
      ];
      recordCliProvenance(ws, 'compensate', `Compensated ${ds.sampleName} across ${comp.channels.length} channels`);
      saveWorkspaceIfRequested(parsed.workspacePath, ws);
      const outPath = strFlag(flags, 'out');
      if (outPath) {
        fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
        fs.writeFileSync(path.resolve(outPath), writeFcs(compensated, { version: 'FCS3.1' }));
      }
      await maybeSync(parsed, 'workspace:update', {
        tool: 'compensate',
        sampleName: ds.sampleName,
        samplePath: path.resolve(positionals[0]),
        compensationMatrix: comp,
        gates: ws.gates,
        workspace: ws,
      });
      const qcStatus = comp.qcStatus ?? 'pass';
      const qcWarnings = comp.qcWarnings ?? [];
      const payload = {
        sampleName: ds.sampleName,
        channels: comp.channels,
        conditionNumber: Number(comp.conditionNumber.toFixed(3)),
        qcStatus,
        qcWarnings,
        outputFile: outPath ?? null,
      };
      emitOutput(
        parsed,
        payload,
        `Compensated ${ds.sampleName} across ${comp.channels.length} channels (cond=${payload.conditionNumber}, qc=${qcStatus.toUpperCase()})${outPath ? ` -> ${outPath}` : ''}`,
      );
      return EXIT_OK;
    }

    case 'unmix': {
      if (positionals.length === 0) {
        throw new CliError('Usage: flowcyto unmix <sample.fcs> --controls <dir> [--method ols|wls|nnls] [--autofluorescence]', EXIT_USAGE);
      }
      const controlsDir = strFlag(flags, 'controls');
      if (!controlsDir) {
        throw new CliError('unmix requires --controls <dir>', EXIT_USAGE);
      }
      const ds = loadDatasetFile(positionals[0]);
      const sampleAbs = path.resolve(positionals[0]);
      const detectors = ds.channels.filter((c) => !c.isScatterOrTime).map((c) => c.name);
      const ctrlFiles = listFcsFiles(controlsDir, { recursive: true, includeAcs: false });

      interface ControlCandidate {
        file: string;
        base: string;
        lowerBase: string;
        ds: FcsDataset;
        role: ReturnType<typeof classifySampleRole>;
        isExplicitControl: boolean;
        isCells: boolean;
        isBeads: boolean;
      }

      const unstainedCandidates: ControlCandidate[] = [];
      const stainCandidates: ControlCandidate[] = [];
      const controlsDirLower = path.basename(path.resolve(controlsDir)).toLowerCase();
      const dirIsDedicatedControls =
        /(?:reference[\s_-]*group|(?:bead|cell|single|comp|spectral)[\s_-]*controls?|controls?|single[\s_-]*stains?)/i.test(
          controlsDirLower,
        );

      for (const f of ctrlFiles) {
        if (path.resolve(f) === sampleAbs) continue;
        const base = path.basename(f, path.extname(f));
        const lowerBase = base.toLowerCase();
        // Skip already-unmixed files in mixed raw+unmixed directories
        if (/(?:^|[\s_-])(?:unmixed|wlsm)(?:$|[\s_.-])/i.test(lowerBase)) {
          continue;
        }
        let ctrlDs: FcsDataset;
        try {
          ctrlDs = loadDatasetFile(f);
        } catch {
          continue;
        }
        if (String(ctrlDs.keywords.FLOWCYTO_UNMIXED ?? '').toLowerCase() === 'true') {
          continue;
        }
        // Only keep controls whose channel schema matches all target raw detectors
        const ctrlChNames = new Set(ctrlDs.channels.map((c) => c.name));
        if (detectors.length > 0 && !detectors.every((det) => ctrlChNames.has(det))) {
          continue;
        }
        const role = classifySampleRole(ctrlDs);
        const parentDirLower = path.basename(path.dirname(path.resolve(f))).toLowerCase();
        const inControlSubdir =
          /(?:reference[\s_-]*group|(?:bead|cell|single|comp|spectral)[\s_-]*controls?|single[\s_-]*stains?)/i.test(
            parentDirLower,
          );
        const isCells = /\(\s*cells?\s*\)|(?:^|[\s_-])cells?(?:[\s_-]+raw)?$/i.test(lowerBase);
        const isBeads = /\(\s*beads?\s*\)|(?:^|[\s_-])beads?(?:[\s_-]+raw)?$/i.test(lowerBase);

        if (
          role === 'unstained' ||
          lowerBase.includes('unstained') ||
          cytoCore.isAutofluorescenceName(base)
        ) {
          unstainedCandidates.push({
            file: f,
            base,
            lowerBase,
            ds: ctrlDs,
            role,
            isExplicitControl: true,
            isCells,
            isBeads,
          });
          continue;
        }
        if (role === 'fmo' || /(?:^|[^a-z])fmo(?:$|[^a-z])/i.test(lowerBase)) {
          continue;
        }
        // Skip universal positive-carrier calibration bead tubes and gating helper tubes (e.g. Dead_cells_for_gating)
        if (
          /biolegend[\s_-]+positive[\s_-]+beads|universal[\s_-]+(?:positive|negative)[\s_-]+beads|for[\s_-]+gating/i.test(
            lowerBase,
          )
        ) {
          continue;
        }

        const isExplicitControl =
          role === 'single_stain' ||
          inControlSubdir ||
          /^reference\s+group/i.test(base) ||
          /(?:^|[\s_-])(?:spectral[\s_-]*ref|single[\s_-]*(?:stain|color)|comp|ref|ctrl|control)(?:$|[\s_-])/i.test(
            lowerBase,
          ) ||
          /ctrl$/i.test(lowerBase) ||
          isCells ||
          isBeads;

        // Skip obvious biological tubes when scanning a shared folder
        if (
          !isExplicitControl &&
          role === 'sample' &&
          /(?:healthy|stimulated|donor|patient|pbmc|sample|tumor|spleen|liver|lung|blood|buffy|mock|pbs|pdt|dead[\s_-]*cells)/i.test(
            lowerBase,
          )
        ) {
          continue;
        }

        stainCandidates.push({
          file: f,
          base,
          lowerBase,
          ds: ctrlDs,
          role,
          isExplicitControl,
          isCells,
          isBeads,
        });
      }

      // In mixed sample+control directories (e.g. zenodo_17457137/files/ or zenodo_21507492/20260312/),
      // if explicit reference/control files are present alongside unlabeled biological tubes, keep ONLY
      // the explicit controls so multi-color samples are never ingested as single-stain fluorophores!
      const explicitStains = stainCandidates.filter((c) => c.isExplicitControl);
      const selectedStains =
        explicitStains.length > 0 && !dirIsDedicatedControls ? explicitStains : stainCandidates;

      // Prefer cell unstained over bead/generic unstained (e.g. G06 Unstained Cells over A01 Unstained Raw)
      let unstained: FcsDataset | undefined;
      let unstainedBeads: FcsDataset | undefined;
      if (unstainedCandidates.length > 0) {
        const cellUnst = unstainedCandidates.find((c) => c.isCells && !c.isBeads);
        const beadUnst = unstainedCandidates.find((c) => c.isBeads || (!c.isCells && c !== cellUnst));
        unstained = (cellUnst ?? unstainedCandidates[0]).ds;
        if (beadUnst && beadUnst.ds !== unstained) {
          unstainedBeads = beadUnst.ds;
        }
      }

      const normalizeFluorName = (base: string): string =>
        base
          .replace(/^Reference\s+Group[-_\s]*/i, '')
          .replace(/^(?:spectral[\s_-]*ref|single[\s_-]*(?:stain|color)|comp|ref|ctrl|control)[\s_-]+/i, '')
          .replace(/^[A-H]\d{1,2}[\s_-]+/i, '')
          .replace(/[\s_-]+(?:raw|ctrl|control|ref)$/i, '')
          .replace(/[\s_-]*(?:\(\s*(?:beads?|cells?)\s*\)|\b(?:beads?|cells?)\b)$/i, '')
          .replace(/[\s_-]+(?:raw|ctrl|control|ref)$/i, '')
          .trim() || base;

      // Deduplicate fluorophores cleanly across (Cells) and (Beads) duplicates, preferring (Cells) when both exist
      const singleStains: Record<string, FcsDataset> = {};
      const singleStainMeta: Record<string, ControlCandidate> = {};
      for (const cand of selectedStains) {
        const fluorName = normalizeFluorName(cand.base);
        const existing = singleStainMeta[fluorName];
        if (!existing) {
          singleStains[fluorName] = cand.ds;
          singleStainMeta[fluorName] = cand;
        } else if (cand.isCells && !existing.isCells) {
          singleStains[fluorName] = cand.ds;
          singleStainMeta[fluorName] = cand;
        }
      }
      if (Object.keys(singleStains).length === 0) {
        throw new CliError(`No single-stain reference controls found in "${controlsDir}"`, EXIT_USAGE);
      }
      if (flags.autofluorescence && !flags['no-autofluorescence'] && !unstained) {
        throw new CliError(
          `--autofluorescence requires an unstained control tube in "${controlsDir}"`,
          EXIT_USAGE,
        );
      }
      const method = (strFlag(flags, 'method') ?? 'ols') as 'ols' | 'wls' | 'nnls';
      if (method !== 'ols' && method !== 'wls' && method !== 'nnls') {
        throw new CliError('--method must be "ols", "wls", or "nnls"', EXIT_USAGE);
      }
      // Make --autofluorescence explicitly opt-in rather than blindly collapsing non-AF panels whenever an unstained tube exists
      const includeAF = flags['no-autofluorescence'] ? false : Boolean(flags.autofluorescence);
      const model = extractSpectralSignatures({
        unstained,
        unstainedBeads,
        referenceDataset: ds,
        singleStains,
        detectors,
        includeAutofluorescence: includeAF,
        method,
      });
      const res = unmixSpectral(ds, model, method);
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      ws.unmixingModels = [...ws.unmixingModels.filter((m) => m.id !== model.id), model];
      recordCliProvenance(ws, 'unmix', `Unmixed ${ds.sampleName} via ${method.toUpperCase()} (${model.endmembers.length} endmembers)`);
      saveWorkspaceIfRequested(parsed.workspacePath, ws);
      const outPath = strFlag(flags, 'out');
      if (outPath) {
        fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
        fs.writeFileSync(path.resolve(outPath), writeFcs(res.dataset, { version: 'FCS3.1' }));
      }
      await maybeSync(parsed, 'workspace:update', {
        tool: 'unmix',
        sampleName: ds.sampleName,
        samplePath: path.resolve(positionals[0]),
        method,
        endmembers: model.endmembers,
        unmixingModel: model,
        gates: ws.gates,
        workspace: ws,
      });
      const payload = {
        sampleName: ds.sampleName,
        method,
        endmembers: model.endmembers,
        conditionNumber: Number(model.conditionNumber.toFixed(3)),
        meanRmsResidual: Number.isFinite(res.meanRmsResidual)
          ? Number(res.meanRmsResidual.toFixed(3))
          : null,
        outputFile: outPath ?? null,
      };
      emitOutput(
        parsed,
        payload,
        `Unmixed ${ds.sampleName} (${method.toUpperCase()}): ${model.endmembers.join(', ')} (RMS=${payload.meanRmsResidual ?? 'n/a'})`,
      );
      return EXIT_OK;
    }

    case 'gate': {
      if (positionals.length === 0) {
        throw new CliError(
          'Usage: flowcyto gate <sample.fcs> [--propose [--fmo <fmo.fcs>] [--unstained <file.fcs>] | --add <json> | --fmo <fmo.fcs>]',
          EXIT_USAGE,
        );
      }
      const samplePath = path.resolve(positionals[0]);
      const rawFlag = Boolean(flags.raw);
      const hasExistingWs = Boolean(
        parsed.workspacePath && fs.existsSync(path.resolve(parsed.workspacePath)),
      );
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const rawDs = loadDatasetFile(positionals[0]);
      const prep = prepareDatasetForEvaluation(rawDs, ws, {
        rawFlag,
        hasExplicitWorkspace: hasExistingWs,
        sampleKey: path.basename(samplePath),
      });
      const ds = prep.dataset;

      if (flags.propose) {
        const unstainedPath = strFlag(flags, 'unstained');
        const unstainedDataset = unstainedPath
          ? maybeCompensateDataset(loadDatasetFile(unstainedPath), ws, rawFlag, {
              hasExplicitWorkspace: hasExistingWs,
            })
          : undefined;
        const fmoSpec = strFlag(flags, 'fmo');
        const fmoDatasets = fmoSpec ? resolveFmoDatasets(ds, fmoSpec, ws, rawFlag) : undefined;

        const proposals = proposeGatingStrategy(ds, {
          transforms: ws.transforms,
          unstainedDataset,
          fmoDatasets,
        });
        ws.gates = proposals.map((p) => p.gate);
        if (
          prep.appliedEmbeddedSpillover &&
          prep.compMatrix &&
          !ws.compensationMatrices.some((m) => m.id === prep.compMatrix!.id)
        ) {
          ws.compensationMatrices.push(prep.compMatrix);
        }
        recordCliProvenance(ws, 'gate:propose', `Proposed ${proposals.length} gates on ${ds.sampleName}`);
        saveWorkspaceIfRequested(parsed.workspacePath, ws);

        // If FMO controls were provided, also audit matching proposed gates for leakage
        const fmoChecks: ReturnType<typeof checkFmoBoundary>[] = [];
        if (fmoDatasets) {
          const maxFmoPct = numFlag(flags, 'max-fmo-pct', 1.0);
          for (const p of proposals) {
            if (p.gate.type === 'boolean') continue;
            const axes: Array<{ ch: string; axis: 'x' | 'y' }> = [
              { ch: p.gate.xChannel, axis: 'x' },
            ];
            if ('yChannel' in p.gate && p.gate.yChannel) {
              axes.push({ ch: p.gate.yChannel, axis: 'y' });
            }
            for (const { ch, axis } of axes) {
              const fmoDs = lookupFmoForChannel(fmoDatasets, ds, ch);
              if (!fmoDs) continue;
              if (!isPositiveGateOnAxis(p.gate, axis)) continue;
              fmoChecks.push(
                checkFmoBoundary({
                  fmoDataset: fmoDs,
                  gate: p.gate,
                  allGates: ws.gates,
                  channel: ch,
                  maxAllowedPct: maxFmoPct,
                  transforms: ws.transforms,
                }),
              );
            }
          }
        }

        await maybeSync(parsed, 'gate:propose', {
          sampleName: ds.sampleName,
          samplePath,
          gates: ws.gates,
          proposals,
          fmoChecks: fmoChecks.length > 0 ? fmoChecks : undefined,
          workspace: ws,
        });
        emitOutput(
          parsed,
          {
            sampleName: ds.sampleName,
            proposedCount: proposals.length,
            proposals,
            ...(fmoChecks.length > 0 ? { fmoChecks } : {}),
          },
          proposals
            .map(
              (p) =>
                `${p.gate.id}: ${p.gate.name} (${p.estimatedCount} events, ${p.estimatedPctParent}% parent, conf=${p.confidence})`,
            )
            .join('\n'),
        );
        return EXIT_OK;
      }

      const addSpec = strFlag(flags, 'add');
      if (addSpec) {
        let gateObj: GateNode;
        try {
          gateObj = GateNodeSchema.parse(JSON.parse(addSpec));
        } catch (err) {
          throw new CliError(
            `Invalid --add gate JSON: ${err instanceof Error ? err.message : String(err)}`,
            EXIT_USAGE,
          );
        }
        ws.gates = [...ws.gates.filter((g) => g.id !== gateObj.id), gateObj];
        recordCliProvenance(ws, 'gate:add', `Added gate "${gateObj.name}" (${gateObj.id})`);
        saveWorkspaceIfRequested(parsed.workspacePath, ws);
      }

      const fmoSpec = strFlag(flags, 'fmo');
      if (fmoSpec) {
        const fmoDatasets = resolveFmoDatasets(ds, fmoSpec, ws, rawFlag);
        const fmoEntries = Object.entries(fmoDatasets);
        if (fmoEntries.length === 0) {
          throw new CliError('No FMO dataset could be loaded from --fmo', EXIT_USAGE);
        }

        // Infer FMO channel from CH= prefix, dataset channel match, or filename tokens against workspace gates
        const firstRawEntry = fmoSpec.split(',').map((s) => s.trim()).filter(Boolean)[0] ?? fmoSpec;
        const eqIdx = firstRawEntry.indexOf('=');
        const explicitCh =
          eqIdx > 0 && !fs.existsSync(path.resolve(firstRawEntry))
            ? firstRawEntry.slice(0, eqIdx).trim()
            : undefined;
        let inferredChannel = explicitCh;
        if (!inferredChannel) {
          for (const [k] of fmoEntries) {
            const idx = resolveChannelIndex(ds, k);
            if (idx >= 0) {
              inferredChannel = ds.channels[idx].name;
              break;
            }
          }
        }
        if (!inferredChannel) {
          const base = path.basename(firstRawEntry, path.extname(firstRawEntry)).toLowerCase();
          const tokens = base.split(/[^a-z0-9]+/).filter((t) => t.length >= 2 && t !== 'fmo');
          for (const g of ws.gates) {
            if (g.type === 'boolean') continue;
            for (const gCh of ['yChannel' in g && g.yChannel ? g.yChannel : '', g.xChannel]) {
              if (!gCh) continue;
              const gIdx = resolveChannelIndex(ds, gCh);
              const gMeta = gIdx >= 0 ? ds.channels[gIdx] : undefined;
              const gTerms = [gCh, gMeta?.name ?? '', gMeta?.stain ?? '']
                .map((s) => s.toLowerCase().replace(/[^a-z0-9]/g, ''))
                .filter((s) => s.length >= 2);
              if (tokens.some((tok) => gTerms.some((gt) => gt === tok || gt.includes(tok) || tok.includes(gt)))) {
                inferredChannel = gCh;
                break;
              }
            }
            if (inferredChannel) break;
          }
        }

        const gateId = strFlag(flags, 'gate');
        let targetGate: GateNode | null = null;
        if (gateId) {
          targetGate = ws.gates.find((g) => g.id === gateId) ?? null;
          if (!targetGate) {
            throw new CliError(`Gate "${gateId}" not found in workspace`, EXIT_USAGE);
          }
        } else {
          const reversed = [...ws.gates].reverse();
          if (inferredChannel) {
            targetGate =
              reversed.find((g) => {
                const axis = gateMatchesChannel(ds, g, inferredChannel!);
                return axis !== null && isPositiveGateOnAxis(g, axis);
              }) ??
              reversed.find((g) => gateMatchesChannel(ds, g, inferredChannel!) !== null) ??
              null;
          }
          if (!targetGate) {
            targetGate =
              reversed.find((g) => g.type !== 'boolean') ??
              ws.gates[ws.gates.length - 1] ??
              null;
          }
        }

        if (!targetGate) {
          throw new CliError(
            'No gate found in workspace to audit against FMO (use --add or --workspace)',
            EXIT_USAGE,
          );
        }

        let targetChannel = inferredChannel;
        if (targetGate.type !== 'boolean') {
          if (targetChannel) {
            const matchedAxis = gateMatchesChannel(ds, targetGate, targetChannel);
            if (matchedAxis === 'x') targetChannel = targetGate.xChannel;
            else if (matchedAxis === 'y' && 'yChannel' in targetGate && targetGate.yChannel) {
              targetChannel = targetGate.yChannel;
            }
          } else {
            targetChannel = targetGate.xChannel;
          }
        }
        const fmoDs =
          (targetChannel ? lookupFmoForChannel(fmoDatasets, ds, targetChannel) : undefined) ??
          fmoEntries[0][1];

        const fmoRes = checkFmoBoundary({
          fmoDataset: fmoDs,
          gate: targetGate,
          allGates: ws.gates,
          channel: targetChannel,
          maxAllowedPct: numFlag(flags, 'max-fmo-pct', 1.0),
          transforms: ws.transforms,
        });
        await maybeSync(parsed, 'workspace:update', {
          tool: 'gate',
          action: 'check_fmo',
          sampleName: ds.sampleName,
          samplePath,
          gates: ws.gates,
          workspace: ws,
          fmoCheck: fmoRes,
        });
        emitOutput(parsed, fmoRes, fmoRes.message);
        return EXIT_OK;
      }

      const ev = evaluateGateDag(ds, ws.gates, { transforms: ws.transforms });
      await maybeSync(parsed, 'workspace:update', {
        tool: 'gate',
        sampleName: ds.sampleName,
        samplePath,
        gates: ws.gates,
        workspace: ws,
        counts: Object.fromEntries(ev.counts),
      });
      const payload = {
        sampleName: ds.sampleName,
        gateCount: ws.gates.length,
        counts: Object.fromEntries(ev.counts.entries()),
      };
      emitOutput(
        parsed,
        payload,
        Object.entries(payload.counts)
          .map(([id, cnt]) => `${id}: ${cnt}`)
          .join('\n'),
      );
      return EXIT_OK;
    }

    case 'apply-template': {
      const templateArg = strFlag(flags, 'template');
      if (positionals.length === 0 || !templateArg) {
        throw new CliError(
          'Usage: flowcyto apply-template <files...> --template <id-or-json> [--out <dir>] [--raw]',
          EXIT_USAGE,
        );
      }
      let pack: GatingTemplatePack | undefined = BUILTIN_GATING_TEMPLATES.find(
        (t) => t.id === templateArg,
      );
      if (!pack && fs.existsSync(path.resolve(templateArg))) {
        const parsedPacks = parseCustomTemplatesPack(fs.readFileSync(path.resolve(templateArg), 'utf8'));
        pack = parsedPacks[0];
      }
      if (!pack) {
        throw new CliError(`Unknown template "${templateArg}"`, EXIT_USAGE);
      }

      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const rawFlag = Boolean(flags.raw);
      const files = positionals.flatMap((t) => listFcsFiles(t, { recursive: !flags['no-recursive'] }));
      if (files.length === 0) {
        throw new CliError('No FCS/LMD files found for apply-template', EXIT_USAGE);
      }
      const disambiguated = disambiguateSampleFiles(files);
      const outDir = strFlag(flags, 'out');
      if (outDir) fs.mkdirSync(path.resolve(outDir), { recursive: true });

      let lastGates: GateNode[] = [];
      let lastSampleName = '';
      let lastSamplePath = '';
      const batchResults = disambiguated.map(({ fp, safeStem }) => {
        const rawDs = loadDatasetFile(fp);
        const ds = maybeCompensateDataset(rawDs, ws, rawFlag);
        const applied = applyGateTemplate(ds, pack!, { transforms: ws.transforms });
        lastGates = applied.gates;
        lastSampleName = ds.sampleName;
        lastSamplePath = path.resolve(fp);
        const stats = computePopulationStats(ds, applied.gates, {
          evaluation: applied.evaluation,
          transforms: ws.transforms,
        });
        if (outDir) {
          fs.writeFileSync(
            path.join(path.resolve(outDir), `${safeStem}.stats.csv`),
            exportStatsTable(stats, 'csv', ds.sampleName),
            'utf8',
          );
        }
        return {
          file: fp,
          sampleName: ds.sampleName,
          compensated: !rawFlag && ds !== rawDs,
          appliedGates: applied.gates.length,
          skippedSteps: applied.skippedSteps,
          counts: Object.fromEntries(applied.evaluation.counts.entries()),
        };
      });

      if (lastGates.length > 0) {
        ws.gates = lastGates;
        recordCliProvenance(ws, 'apply_template', `Applied template "${pack.id}" across ${batchResults.length} sample(s)`);
        saveWorkspaceIfRequested(parsed.workspacePath, ws);
      }
      await maybeSync(parsed, 'workspace:update', {
        tool: 'apply_template',
        templateId: pack.id,
        sampleName: lastSampleName,
        samplePath: lastSamplePath,
        gates: lastGates,
        workspace: ws,
      });

      const payload = { templateId: pack.id, sampleCount: batchResults.length, samples: batchResults };
      emitOutput(
        parsed,
        payload,
        batchResults.map((b) => `${b.sampleName}: applied ${b.appliedGates} gates`).join('\n'),
      );
      return EXIT_OK;
    }

    case 'stats': {
      if (positionals.length === 0) {
        throw new CliError(
          'Usage: flowcyto stats <files...> [--format table|csv|tsv|prism|json] [--exclude-qc] [--raw]',
          EXIT_USAGE,
        );
      }
      const hasExistingWs = Boolean(
        parsed.workspacePath && fs.existsSync(path.resolve(parsed.workspacePath)),
      );
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const rawFlag = Boolean(flags.raw);
      const excludeQc = Boolean(flags['exclude-qc']);
      const format = strFlag(flags, 'format') ?? (parsed.json ? 'json' : 'table');
      if (!['table', 'csv', 'tsv', 'prism', 'json', 'osi-handoff-v2'].includes(format)) {
        throw new CliError(
          `Unsupported stats format "${format}" (expected table|csv|tsv|prism|json|osi-handoff-v2)`,
          EXIT_USAGE,
        );
      }
      const channels = strFlag(flags, 'channels')?.split(',').map((s) => s.trim()).filter(Boolean);
      const scanRecursive = flags['no-recursive'] ? false : true;
      const files = positionals.flatMap((t) => listFcsFiles(t, { recursive: scanRecursive }));
      if (files.length === 0) {
        throw new CliError('No FCS/LMD files found for stats', EXIT_USAGE);
      }
      const outPath = strFlag(flags, 'out');
      const disambiguated = disambiguateSampleFiles(files);

      const loadedEntries = disambiguated.map(({ fp, key }) => {
        const { dataset: rawDs, fileBytes } = loadDatasetFileWithBytes(fp);
        return { fp, key, rawDs, fileBytes };
      });
      const sampleNameCounts = new Map<string, number>();
      for (const e of loadedEntries) {
        sampleNameCounts.set(e.rawDs.sampleName, (sampleNameCounts.get(e.rawDs.sampleName) ?? 0) + 1);
      }

      let activeCompMatrix: cytoCore.CompensationMatrix | undefined;
      let activeUnmixModel: cytoCore.SpectralUnmixingModel | undefined;
      const perSample = loadedEntries.map(({ fp, key, rawDs, fileBytes }) => {
        const resolvedSample = resolveWorkspaceSampleGates(ws, rawDs, fp);
        const prep = prepareDatasetForEvaluation(rawDs, ws, {
          rawFlag,
          hasExplicitWorkspace: hasExistingWs,
          sampleKey: resolvedSample.sampleRef?.id ?? fp,
        });
        if (!rawFlag && prep.compensated && prep.compMatrix && !activeCompMatrix) {
          activeCompMatrix = prep.compMatrix;
        }
        if (!rawFlag && prep.unmixed && prep.unmixingModel && !activeUnmixModel) {
          activeUnmixModel = prep.unmixingModel;
        }
        const ds = prep.dataset;
        const qcRes = excludeQc ? runTimeSeriesQc(rawDs) : undefined;
        const rootMask = qcRes ? qcRes.mask : undefined;
        const stats = computePopulationStats(ds, resolvedSample.gates, {
          channels,
          transforms: resolvedSample.transforms,
          rootMask,
          includeRoot: format !== 'osi-handoff-v2',
        });
        const label =
          (sampleNameCounts.get(rawDs.sampleName) ?? 0) > 1 ? key : ds.sampleName;
        return {
          key,
          sampleName: label,
          dataset: ds,
          rawDataset: rawDs,
          rawSha256: sha256Hex(fileBytes),
          rootMask,
          qcPassed: qcRes?.passed,
          resolvedGates: resolvedSample.gates,
          resolvedTransforms: resolvedSample.transforms,
          compensated: !rawFlag && ds !== rawDs && prep.compensated,
          isCompensatedData: !rawFlag && prep.compensated,
          unmixed: !rawFlag && prep.unmixed,
          stats,
        };
      });

      if (format === 'osi-handoff-v2') {
        const anyComp = !rawFlag && perSample.some((s) => s.isCompensatedData);
        const anyUnmix = !rawFlag && perSample.some((s) => s.unmixed);
        const payloadFormatFlag = strFlag(flags, 'payload-format');
        if (
          payloadFormatFlag !== undefined &&
          payloadFormatFlag !== 'json' &&
          payloadFormatFlag !== 'csv'
        ) {
          throw new CliError(
            `Invalid --payload-format "${payloadFormatFlag}" (expected json|csv)`,
            EXIT_USAGE,
          );
        }
        const primaryGates = perSample.length === 1 ? perSample[0].resolvedGates : ws.gates;
        const primaryTransforms =
          perSample.length === 1 ? perSample[0].resolvedTransforms : ws.transforms;
        const bundle = exportOsiPopulationHandoffV2({
          samples: perSample.map((s) => ({
            sampleId: path.basename(s.key),
            sampleName: path.basename(s.sampleName),
            dataset: s.dataset,
            rawDataset: s.rawDataset,
            rawSha256: s.rawSha256,
            rootMask: s.rootMask,
            qcPassed: s.qcPassed,
            stats: s.stats,
          })),
          gates: primaryGates,
          transforms: primaryTransforms,
          sampleMetadata: ws.sampleMetadata?.map((m) => ({
            ...m,
            sampleId: path.basename(m.sampleId),
            sampleName: path.basename(m.sampleName),
          })),
          studyTitle: ws.name,
          qcFilterApplied: excludeQc,
          compensation: anyComp ? activeCompMatrix : undefined,
          compensationMatrices: ws.compensationMatrices,
          compensationApplied: anyComp,
          unmixing: anyUnmix ? activeUnmixModel : undefined,
          unmixingModels: ws.unmixingModels,
          toApp: strFlag(flags, 'to-app') ?? 'sigcurve',
          payloadFormat: (payloadFormatFlag as 'json' | 'csv' | undefined) ?? 'json',
          label: strFlag(flags, 'label'),
        });
        const outDirFlag = strFlag(flags, 'out-dir');
        const vaultDirTarget =
          outDirFlag ??
          (outPath && isVaultDirectoryOutTarget(outPath, ['.json', '.csv']) ? outPath : undefined);
        const writtenVault = vaultDirTarget
          ? writeOsiHandoffVaultBundle(vaultDirTarget, bundle)
          : undefined;
        const singleFileOut = !vaultDirTarget ? outPath : undefined;
        const payload = {
          format: 'osi-handoff-v2',
          outputFile: singleFileOut ? path.basename(singleFileOut) : null,
          bundleDir: writtenVault ? path.basename(writtenVault.bundleDir) : null,
          envelope: bundle.envelope,
          envelopeCanonicalJson: bundle.envelopeCanonicalJson,
          envelopeSha256: bundle.envelopeSha256,
          table: bundle.table,
          csv: bundle.csv,
        };
        const serialized = JSON.stringify(payload, null, 2);
        if (singleFileOut) {
          if (singleFileOut.toLowerCase().endsWith('.csv')) {
            writeCliOutputFile(singleFileOut, bundle.csv);
          } else {
            writeCliOutputFile(singleFileOut, serialized);
          }
        }
        emitOutput(
          parsed,
          payload,
          writtenVault
            ? `Wrote osi-handoff-v2 Vault bundle to ${writtenVault.bundleDir}`
            : singleFileOut
              ? `Wrote osi-handoff-v2 bundle to ${singleFileOut}`
              : serialized,
        );
        return EXIT_OK;
      }

      if (format === 'csv' || format === 'tsv') {
        const text = exportMultiSampleStatsTable(perSample, format);
        if (outPath) writeCliOutputFile(outPath, text);
        emitOutput(parsed, { format, outputFile: outPath ?? null, samples: perSample }, outPath ? `Wrote ${format.toUpperCase()} stats to ${outPath}` : text);
        return EXIT_OK;
      }
      if (format === 'prism') {
        const pzfx = exportPrismPzfx([{ groupName: 'Samples', samples: perSample }]);
        if (outPath) writeCliOutputFile(outPath, pzfx);
        emitOutput(parsed, { format: 'prism', outputFile: outPath ?? null, pzfx, samples: perSample }, outPath ? `Wrote Prism .pzfx to ${outPath}` : pzfx);
        return EXIT_OK;
      }
      if (format === 'json') {
        const payload = { format: 'json', samples: perSample };
        const serialized = JSON.stringify(payload, null, 2);
        if (outPath) writeCliOutputFile(outPath, serialized);
        emitOutput(parsed, payload, serialized);
        return EXIT_OK;
      }
      const table = perSample
        .map((s) =>
          [
            `=== ${s.sampleName} ===`,
            ...s.stats.map(
              (st) =>
                `${st.gateName.padEnd(28)} count=${String(st.count).padStart(7)}  %parent=${st.pctParent !== null ? `${st.pctParent.toFixed(1).padStart(5)}%` : '  N/A '}  %total=${st.pctTotal !== null ? `${st.pctTotal.toFixed(1).padStart(5)}%` : '  N/A '}`,
            ),
          ].join('\n'),
        )
        .join('\n\n');
      if (outPath) writeCliOutputFile(outPath, table);
      emitOutput(parsed, { format: 'json', samples: perSample }, table);
      return EXIT_OK;
    }

    case 'dimred': {
      if (positionals.length === 0) {
        throw new CliError('Usage: flowcyto dimred <sample.fcs> --method pca|umap|flowsom|leiden', EXIT_USAGE);
      }
      const method = strFlag(flags, 'method') ?? 'pca';
      const hasExistingWs = Boolean(
        parsed.workspacePath && fs.existsSync(path.resolve(parsed.workspacePath)),
      );
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const rawFlag = Boolean(flags.raw);
      const ds = maybeCompensateDataset(loadDatasetFile(positionals[0]), ws, rawFlag, {
        hasExplicitWorkspace: hasExistingWs,
        sampleKey: path.basename(positionals[0]),
      });
      const channels = strFlag(flags, 'channels')?.split(',').map((s) => s.trim()).filter(Boolean);
      const maxEvents = numFlag(flags, 'max-events', 1000)!;
      const seed = numFlag(flags, 'seed', 42)!;
      const components = numFlag(flags, 'components');
      const nNeighbors = numFlag(flags, 'n-neighbors');
      const nEpochs = numFlag(flags, 'n-epochs');
      const minDist = numFlag(flags, 'min-dist');
      const gridSize = numFlag(flags, 'grid-size');
      const resolution = numFlag(flags, 'resolution');
      if (components !== undefined && (!Number.isInteger(components) || components <= 0)) {
        throw new CliError('--components must be a positive integer (> 0)', EXIT_USAGE);
      }
      if (nNeighbors !== undefined && (!Number.isInteger(nNeighbors) || nNeighbors <= 0)) {
        throw new CliError('--n-neighbors must be a positive integer (> 0)', EXIT_USAGE);
      }
      if (nEpochs !== undefined && (!Number.isInteger(nEpochs) || nEpochs <= 0)) {
        throw new CliError('--n-epochs must be a positive integer (> 0)', EXIT_USAGE);
      }
      if (minDist !== undefined && minDist < 0) {
        throw new CliError('--min-dist must be >= 0', EXIT_USAGE);
      }
      if (gridSize !== undefined && (!Number.isInteger(gridSize) || gridSize <= 0)) {
        throw new CliError('--grid-size must be a positive integer (> 0)', EXIT_USAGE);
      }
      if (resolution !== undefined && resolution <= 0) {
        throw new CliError('--resolution must be a positive number (> 0)', EXIT_USAGE);
      }
      const gateId = strFlag(flags, 'gate');
      const mask = resolveGateMaskOrThrow(ds, ws, gateId);
      const outPath = strFlag(flags, 'out');

      let result: Record<string, unknown>;
      let fullExport: Record<string, unknown>;
      if (method === 'pca') {
        const r = runPca(ds, {
          channels,
          components,
          maxEvents,
          seed,
          mask,
          transforms: ws.transforms,
        });
        result = {
          method: 'pca',
          channels: r.channels,
          eventCount: r.sampleIndices.length,
          explainedVarianceRatio: r.explainedVarianceRatio,
          ...(outPath ? { outputFile: outPath } : {}),
        };
        fullExport = {
          ...result,
          sampleIndices: Array.from(r.sampleIndices),
          embedding: r.embedding.map((col) => Array.from(col)),
        };
      } else if (method === 'umap') {
        const r = runUmap(ds, {
          channels,
          maxEvents,
          nNeighbors,
          nEpochs,
          minDist,
          seed,
          mask,
          transforms: ws.transforms,
        });
        result = {
          method: 'umap',
          channels: r.channels,
          eventCount: r.sampleIndices.length,
          ...(outPath ? { outputFile: outPath } : {}),
        };
        fullExport = {
          ...result,
          sampleIndices: Array.from(r.sampleIndices),
          embedding: r.embedding.map((col) => Array.from(col)),
        };
      } else if (method === 'flowsom') {
        const r = runFlowSom(ds, {
          channels,
          maxEvents,
          gridSize,
          seed,
          mask,
          transforms: ws.transforms,
          metaClusters: numFlag(flags, 'clusters', 8),
        });
        result = {
          method: 'flowsom',
          channels: r.channels,
          eventCount: r.sampleIndices.length,
          clusterCount: r.clusterCount,
          clusterSizes: r.clusterSizes,
          heatmapMedians: r.heatmapMedians,
          heatmapZScores: r.heatmapZScores,
          ...(outPath ? { outputFile: outPath } : {}),
        };
        fullExport = {
          ...result,
          sampleIndices: Array.from(r.sampleIndices),
          clusterIds: Array.from(r.clusterIds),
        };
      } else if (method === 'leiden') {
        const r = runLeidenClustering(ds, {
          channels,
          maxEvents,
          nNeighbors,
          resolution,
          seed,
          mask,
          transforms: ws.transforms,
        });
        result = {
          method: 'leiden',
          channels: r.channels,
          eventCount: r.sampleIndices.length,
          clusterCount: r.clusterCount,
          clusterSizes: r.clusterSizes,
          heatmapMedians: r.heatmapMedians,
          heatmapZScores: r.heatmapZScores,
          ...(outPath ? { outputFile: outPath } : {}),
        };
        fullExport = {
          ...result,
          sampleIndices: Array.from(r.sampleIndices),
          clusterIds: Array.from(r.clusterIds),
        };
      } else {
        throw new CliError(`Unknown dimred method "${method}" (expected pca|umap|flowsom|leiden)`, EXIT_USAGE);
      }

      if (outPath) {
        writeCliOutputFile(outPath, JSON.stringify(fullExport, null, 2));
      }
      emitOutput(parsed, result, JSON.stringify(result, null, 2));
      return EXIT_OK;
    }

    case 'cohort-dimred': {
      if (positionals.length === 0) {
        throw new CliError(
          'Usage: flowcyto cohort-dimred <files...> [--workspace <ws>] [--events-per-sample 2000] [--method umap|pca] [--cluster flowsom|leiden] [--meta-clusters 8] [--seed 42] [--channels <ch1,ch2>] [--gate <id>] [--baseline <condition> --treatment <condition> [--paired]] [--save-codebook <ws>] [--out <json>] [--raw]',
          EXIT_USAGE,
        );
      }
      const embeddingMethod = choiceFlag(flags, 'method', ['umap', 'pca'] as const) ?? 'umap';
      const clusterMethod = choiceFlag(flags, 'cluster', ['flowsom', 'leiden'] as const) ?? 'flowsom';
      const codebookPath = strFlag(flags, 'save-codebook');
      if (codebookPath && clusterMethod !== 'flowsom') {
        throw new CliError('--save-codebook requires --cluster flowsom', EXIT_USAGE);
      }
      const codebookWsExists = Boolean(codebookPath && fs.existsSync(path.resolve(codebookPath)));
      // Without --workspace, analyze under the gates and transforms of the workspace that receives the codebook
      const { workspace: ws, loadedFromDisk } = loadExistingWorkspaceOrThrow(
        parsed.workspacePath ?? (codebookWsExists ? codebookPath : undefined),
      );
      const files = positionals.flatMap((t) => listFcsFiles(t, { recursive: !flags['no-recursive'] }));
      const loaded = loadCohortFiles(new Set(files.map((f) => path.resolve(f))), ws, {
        rawFlag: Boolean(flags.raw),
        hasExplicitWorkspace: loadedFromDisk,
      });
      const datasets = new Map(loaded.map((l) => [l.key, l.dataset]));
      if (datasets.size === 0) throw new CliError('No FCS/LMD files found', EXIT_USAGE);
      // Rows re-keyed to this run's file keys, so names resolve the same way as in other commands
      const metadata = [...datasets].flatMap(([key, ds]) => {
        const row = findCliMetadata(ws, key, ds);
        return row ? [{ ...row, sampleId: key }] : [];
      });
      const ctx: CytoToolContext = { datasets, workspace: { ...ws, sampleMetadata: metadata }, actor: 'cli' };
      const outPath = strFlag(flags, 'out');
      const { eventData, ...result } = runCohortTool(
        'cohort_highdim',
        {
          sampleIds: [...datasets.keys()],
          channels: listFlag(flags, 'channels'),
          gateId: strFlag(flags, 'gate'),
          eventsPerSample: intFlag(flags, 'events-per-sample'),
          embeddingMethod,
          clusterMethod,
          metaClusters: intFlag(flags, 'meta-clusters'),
          gridSize: intFlag(flags, 'grid-size'),
          nNeighbors: intFlag(flags, 'n-neighbors'),
          nEpochs: intFlag(flags, 'n-epochs'),
          minDist: numFlag(flags, 'min-dist'),
          resolution: numFlag(flags, 'resolution'),
          seed: intFlag(flags, 'seed'),
          baselineCondition: strFlag(flags, 'baseline'),
          treatmentCondition: strFlag(flags, 'treatment'),
          paired: flags.paired ? true : undefined,
          saveCodebook: Boolean(codebookPath),
          includeEventData: Boolean(outPath),
        },
        ctx,
      ) as Record<string, unknown> & {
        totalEvents: number;
        channels: string[];
        clusterCount: number;
        clusterSizes: number[];
        warnings: string[];
        eventData?: unknown;
      };

      if (codebookPath) {
        const saved = ctx.workspace.flowSomCodebooks!.at(-1)!;
        const target = loadWorkspaceOrNew(codebookPath);
        if (!codebookWsExists) recordAppliedCorrections(target, loaded);
        target.flowSomCodebooks = [...(target.flowSomCodebooks ?? []).filter((c) => c.id !== saved.id), saved];
        target.provenance.push(ctx.workspace.provenance.at(-1)!);
        target.updatedAt = new Date().toISOString();
        saveWorkspaceIfRequested(codebookPath, target);
        await maybeSync(parsed, 'workspace:update', {
          tool: 'cohort_highdim',
          gates: target.gates,
          workspace: target,
        });
      }
      if (outPath) writeCliOutputFile(outPath, JSON.stringify({ ...result, eventData }, null, 2));
      const payload = { ...result, codebookFile: codebookPath ?? null, outputFile: outPath ?? null };
      emitOutput(
        parsed,
        payload,
        [
          `Cohort ${embeddingMethod.toUpperCase()} + ${clusterMethod}: ${datasets.size} sample(s), ${result.totalEvents} events, ${result.channels.length} channels, ${result.clusterCount} clusters`,
          ...result.clusterSizes.map(
            (n, c) => `  Cluster ${c + 1}: ${n} events (${((100 * n) / result.totalEvents).toFixed(1)}%)`,
          ),
          ...(codebookPath ? [`Saved FlowSOM codebook -> ${codebookPath}`] : []),
          ...(outPath ? [`Saved per-event map -> ${outPath}`] : []),
          ...result.warnings.map((w) => `Warning: ${w}`),
        ].join('\n'),
      );
      return EXIT_OK;
    }

    case 'batch-norm': {
      const anchorArgs = listFlag(flags, 'anchors');
      if (positionals.length === 0 || !anchorArgs) {
        throw new CliError(
          'Usage: flowcyto batch-norm <files...> --anchors <batch=file,...> [--channels <ch1,ch2>] [--cluster-channels <ch1,ch2>] [--clusters 5] [--seed 42] [--out-dir <dir>] [--workspace <ws>] [--raw]',
          EXIT_USAGE,
        );
      }
      const anchorPaths = new Map<string, string>();
      for (const arg of anchorArgs) {
        const eq = arg.indexOf('=');
        const batchId = arg.slice(0, eq).trim();
        const file = arg.slice(eq + 1).trim();
        if (eq < 1 || !batchId || !file) {
          throw new CliError(`Invalid --anchors entry "${arg}" (expected batch=file)`, EXIT_USAGE);
        }
        if (anchorPaths.has(batchId)) {
          throw new CliError(`Batch "${batchId}" has more than one anchor`, EXIT_USAGE);
        }
        if (!fs.existsSync(path.resolve(file))) throw new CliError(`File not found: ${file}`, EXIT_ERROR);
        anchorPaths.set(batchId, path.resolve(file));
      }
      if (anchorPaths.size < 2) throw new CliError('--anchors needs at least 2 batches', EXIT_USAGE);

      const hasExistingWs = Boolean(
        parsed.workspacePath && fs.existsSync(path.resolve(parsed.workspacePath)),
      );
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const targetPaths = new Set(
        positionals
          .flatMap((t) => listFcsFiles(t, { recursive: !flags['no-recursive'] }))
          .map((f) => path.resolve(f)),
      );
      const loaded = loadCohortFiles(new Set([...targetPaths, ...anchorPaths.values()]), ws, {
        rawFlag: Boolean(flags.raw),
        hasExplicitWorkspace: hasExistingWs,
      });
      const keyOf = new Map(loaded.map((l) => [l.fp, l.key]));

      // Batch of each file: its anchor role, else workspace metadata, else a batch ID in its file name
      const batchSources = new Map<string, 'anchor' | 'metadata' | 'file-name'>();
      const targets = loaded.filter((l) => targetPaths.has(l.fp));
      const sampleBatchMap = Object.fromEntries(
        targets.map(({ fp, key, dataset }) => {
          const anchorBatch = [...anchorPaths].find(([, p]) => p === fp)?.[0];
          if (anchorBatch !== undefined) {
            batchSources.set(key, 'anchor');
            return [key, anchorBatch];
          }
          const metaBatch = findCliMetadata(ws, key, dataset)?.batch;
          if (metaBatch) {
            batchSources.set(key, 'metadata');
            return [key, metaBatch];
          }
          const name = path.basename(fp, path.extname(fp)).toLowerCase();
          const isToken = (id: string): boolean => {
            const at = id.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            return new RegExp(`(?:^|[^a-z0-9])${at}(?:$|[^a-z0-9])`).test(name);
          };
          const hits = [...anchorPaths.keys()].filter(isToken);
          if (hits.length !== 1) {
            throw new CliError(
              `Cannot tell which batch "${key}" belongs to: ${hits.length === 0 ? 'no batch ID' : `several batch IDs (${hits.join(', ')})`} in its file name and no batch in workspace sampleMetadata (batches: ${[...anchorPaths.keys()].join(', ')})`,
              EXIT_USAGE,
            );
          }
          batchSources.set(key, 'file-name');
          return [key, hits[0]];
        }),
      );

      const outDir = strFlag(flags, 'out-dir');
      const outFiles = new Map(
        outDir ? targets.map((t) => [t.key, path.resolve(outDir, `${t.safeStem}_norm.fcs`)]) : [],
      );
      const overwritten = [...outFiles.values()].filter((f) => keyOf.has(f));
      if (overwritten.length > 0) {
        throw new CliError(`Refusing to overwrite input file(s): ${overwritten.join(', ')}`, EXIT_USAGE);
      }

      const ctx: CytoToolContext = {
        datasets: new Map(loaded.map((l) => [l.key, l.dataset])),
        workspace: ws,
        actor: 'cli',
      };
      const result = runCohortTool(
        'batch_normalize',
        {
          anchorBatchMap: Object.fromEntries([...anchorPaths].map(([b, p]) => [b, keyOf.get(p)!])),
          sampleBatchMap,
          channels: listFlag(flags, 'channels'),
          clusterChannels: listFlag(flags, 'cluster-channels'),
          numClusters: intFlag(flags, 'clusters'),
          seed: intFlag(flags, 'seed'),
          inPlace: true,
        },
        ctx,
      ) as Record<string, unknown> & {
        modelId: string;
        batches: unknown[];
        channels: string[];
        anchorEmd: {
          meanBefore: number;
          meanAfter: number;
          channels: Array<{ channel: string; emdBefore: number; emdAfter: number }>;
        };
        normalizedSamples: Array<{ sampleId: string; batchId: string; channelShifts: unknown }>;
        warnings: string[];
      };
      for (const [key, file] of outFiles) {
        writeCliOutputFile(file, writeFcs(ctx.datasets.get(key)!, { version: 'FCS3.1' }));
      }
      if (!hasExistingWs) recordAppliedCorrections(ws, loaded);
      saveWorkspaceIfRequested(parsed.workspacePath, ws);
      if (parsed.workspacePath) {
        await maybeSync(parsed, 'workspace:update', { tool: 'batch_normalize', gates: ws.gates, workspace: ws });
      }

      const { inPlace: _inPlace, normalizedSamples, ...summary } = result;
      const samples = normalizedSamples.map(({ sampleId, batchId, channelShifts }) => ({
        sampleId,
        batchId,
        batchSource: batchSources.get(sampleId),
        outputFile: outFiles.get(sampleId) ?? null,
        channelShifts,
      }));
      const payload = { ...summary, samples, workspaceFile: parsed.workspacePath ?? null };
      emitOutput(
        parsed,
        payload,
        [
          `CytoNorm ${result.modelId}: ${result.batches.length} batches, ${result.channels.length} channels`,
          `Anchor EMD (mean over channels): ${result.anchorEmd.meanBefore.toFixed(4)} -> ${result.anchorEmd.meanAfter.toFixed(4)}`,
          ...result.anchorEmd.channels.map(
            (c) => `  ${c.channel}: ${c.emdBefore.toFixed(4)} -> ${c.emdAfter.toFixed(4)}`,
          ),
          ...samples.map(
            (s) => `  ${s.sampleId} [batch ${s.batchId}, from ${s.batchSource}]${s.outputFile ? ` -> ${s.outputFile}` : ''}`,
          ),
          ...(outDir ? [] : ['No files written; pass --out-dir to save normalized FCS files.']),
          ...result.warnings.map((w) => `Warning: ${w}`),
        ].join('\n'),
      );
      return EXIT_OK;
    }

    case 'cell-cycle': {
      if (positionals.length === 0) {
        throw new CliError(
          'Usage: flowcyto cell-cycle <sample.fcs> [--dna-channel <ch>] [--gate <id>] [--workspace <file>] [--json]',
          EXIT_USAGE,
        );
      }
      const hasExistingWs = Boolean(
        parsed.workspacePath && fs.existsSync(path.resolve(parsed.workspacePath)),
      );
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const rawFlag = Boolean(flags.raw);
      const ds = maybeCompensateDataset(loadDatasetFile(positionals[0]), ws, rawFlag, {
        hasExplicitWorkspace: hasExistingWs,
        sampleKey: path.basename(positionals[0]),
      });
      const gateId = strFlag(flags, 'gate');
      const mask = resolveGateMaskOrThrow(ds, ws, gateId);
      const res = analyzeCellCycle(ds, {
        dnaChannel: strFlag(flags, 'dna-channel'),
        mask,
      });
      const humanLines = [
        `${ds.sampleName} (${res.dnaChannel}): G0/G1=${res.pctG0G1.toFixed(1)}%, S=${res.pctS.toFixed(1)}%, G2/M=${res.pctG2M.toFixed(1)}%, G2/G1=${Number.isFinite(res.g2g1Ratio) ? res.g2g1Ratio.toFixed(2) : 'N/A'}, CV_G1=${Number.isFinite(res.cvG1) ? res.cvG1.toFixed(2) : 'N/A'}% [fitQuality=${res.fitQuality}, R^2=${Number.isFinite(res.rSquared) ? res.rSquared.toFixed(3) : 'N/A'}]`,
        ...res.warnings.map((w) => `  [WARN] ${w}`),
      ];
      emitOutput(parsed, { sampleName: ds.sampleName, ...res }, humanLines.join('\n'));
      return EXIT_OK;
    }

    case 'proliferation': {
      if (positionals.length === 0) {
        throw new CliError(
          'Usage: flowcyto proliferation <sample.fcs> [--dye-channel <ch>] [--max-generations <n>] [--undivided-peak <v>] [--gate <id>] [--json]',
          EXIT_USAGE,
        );
      }
      const hasExistingWs = Boolean(
        parsed.workspacePath && fs.existsSync(path.resolve(parsed.workspacePath)),
      );
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const rawFlag = Boolean(flags.raw);
      const ds = maybeCompensateDataset(loadDatasetFile(positionals[0]), ws, rawFlag, {
        hasExplicitWorkspace: hasExistingWs,
        sampleKey: path.basename(positionals[0]),
      });
      const gateId = strFlag(flags, 'gate');
      const mask = resolveGateMaskOrThrow(ds, ws, gateId);
      const res = analyzeProliferation(ds, {
        dyeChannel: strFlag(flags, 'dye-channel'),
        maxGenerations: numFlag(flags, 'max-generations'),
        undividedPeak: numFlag(flags, 'undivided-peak'),
        mask,
      });
      const humanLines = [
        `${ds.sampleName} (${res.dyeChannel}): DivIdx=${res.divisionIndex.toFixed(3)}, ProlifIdx=${res.proliferationIndex.toFixed(3)}, ExpIdx=${res.expansionIndex.toFixed(3)}, ReplIdx=${res.replicationIndex.toFixed(3)}, %Divided=${res.percentDivided.toFixed(1)}% (${res.generations.length} generations) [fitQuality=${res.fitQuality}, R^2=${Number.isFinite(res.rSquared) ? res.rSquared.toFixed(3) : 'N/A'}]`,
        ...res.warnings.map((w) => `  [WARN] ${w}`),
      ];
      emitOutput(parsed, { sampleName: ds.sampleName, ...res }, humanLines.join('\n'));
      return EXIT_OK;
    }

    case 'bead-assay': {
      if (positionals.length === 0) {
        throw new CliError(
          'Usage: flowcyto bead-assay <sample.fcs> [--apc-channel <ch>] [--pe-channel <ch>] [--fsc-channel <ch>] [--ssc-channel <ch>] [--gate <id>] [--workspace <file>] [--analyte-count <n>] [--analyte-names a,b,c] [--panel-layout nA,nB] [--standard-curves <file.json|json>] [--json]',
          EXIT_USAGE,
        );
      }
      const hasExistingWs = Boolean(
        parsed.workspacePath && fs.existsSync(path.resolve(parsed.workspacePath)),
      );
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const rawFlag = Boolean(flags.raw);
      const ds = maybeCompensateDataset(loadDatasetFile(positionals[0]), ws, rawFlag, {
        hasExplicitWorkspace: hasExistingWs,
        sampleKey: path.basename(positionals[0]),
      });
      const gateId = strFlag(flags, 'gate');
      const mask = resolveGateMaskOrThrow(ds, ws, gateId);
      const analyteNames = strFlag(flags, 'analyte-names')
        ?.split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      let panelLayout: { beadACount: number; beadBCount: number } | undefined;
      const layoutStr = strFlag(flags, 'panel-layout');
      if (layoutStr) {
        const parts = layoutStr.split(',').map((v) => Number.parseInt(v.trim(), 10));
        if (parts.length !== 2 || !Number.isInteger(parts[0]) || !Number.isInteger(parts[1])) {
          throw new CliError(
            `Invalid --panel-layout "${layoutStr}": expected two comma-separated integers "<beadACount>,<beadBCount>"`,
            EXIT_USAGE,
          );
        }
        panelLayout = { beadACount: parts[0], beadBCount: parts[1] };
      }
      let standardCurves: Record<string, { a: number; b: number; c: number; d: number; lloq?: number; uloq?: number; lod?: number }> | undefined;
      const curvesArg = strFlag(flags, 'standard-curves');
      if (curvesArg) {
        try {
          const rawText = fs.existsSync(path.resolve(curvesArg))
            ? fs.readFileSync(path.resolve(curvesArg), 'utf8')
            : curvesArg;
          standardCurves = JSON.parse(rawText) as typeof standardCurves;
        } catch (err) {
          throw new CliError(
            `Failed to parse --standard-curves: ${err instanceof Error ? err.message : String(err)}`,
            EXIT_USAGE,
          );
        }
      }
      const res = analyzeMultiplexBeads(ds, {
        apcChannel: strFlag(flags, 'apc-channel'),
        peChannel: strFlag(flags, 'pe-channel'),
        fscChannel: strFlag(flags, 'fsc-channel'),
        sscChannel: strFlag(flags, 'ssc-channel'),
        analyteCount: numFlag(flags, 'analyte-count'),
        analyteNames,
        panelLayout,
        standardCurves,
        mask,
      });
      const fitQuality: 'good' | 'poor' | 'invalid' =
        res.analytes.length === 0
          ? 'invalid'
          : res.warnings.length > 0
            ? 'poor'
            : 'good';
      const fmtVal = (v: number): string => (Number.isFinite(v) ? v.toFixed(1) : 'N/A');
      const human = [
        `${ds.sampleName} (${res.apcChannel} -> ${res.peChannel}, ${res.analytes.length} analytes, fitQuality=${fitQuality}):`,
        ...res.analytes.map((a) => {
          const concPart =
            a.concentration !== undefined
              ? `  conc=${a.concentration}`
              : a.concentrationStatus
                ? `  conc=${a.concentrationStatus}`
                : '';
          return `  ${a.name.padEnd(16)} count=${String(a.count).padStart(5)}  median=${fmtVal(a.peMedian).padStart(8)}  gMFI=${fmtVal(a.peGMFI).padStart(8)}  rCV=${fmtVal(a.peRCV)}%${concPart}`;
        }),
        ...res.warnings.map((w) => `  [WARN] ${w}`),
      ].join('\n');
      emitOutput(parsed, { sampleName: ds.sampleName, fitQuality, ...res }, human);
      return EXIT_OK;
    }

    case 'plot': {
      if (positionals.length === 0) {
        throw new CliError(
          'Usage: flowcyto plot <sample.fcs> --x <ch> [--y <ch>] [--format svg|png|pdf|ascii|osi-handoff-v2] [--gate <id>] [--exclude-qc]',
          EXIT_USAGE,
        );
      }
      const hasExistingWs = Boolean(
        parsed.workspacePath && fs.existsSync(path.resolve(parsed.workspacePath)),
      );
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const rawFlag = Boolean(flags.raw);
      const excludeQc = Boolean(flags['exclude-qc']);
      const { dataset: rawDs, fileBytes: rawFileBytes } = loadDatasetFileWithBytes(positionals[0]);
      const resolvedSample = resolveWorkspaceSampleGates(ws, rawDs, positionals[0]);
      const prep = prepareDatasetForEvaluation(rawDs, ws, {
        rawFlag,
        hasExplicitWorkspace: hasExistingWs,
        sampleKey: resolvedSample.sampleRef?.id ?? positionals[0],
      });
      const ds = prep.dataset;
      const xChannel = strFlag(flags, 'x') ?? ds.channels[0].name;
      const yChannel = strFlag(flags, 'y');
      const format = strFlag(flags, 'format') ?? 'svg';
      const theme = (strFlag(flags, 'theme') ?? 'light') as 'light' | 'dark';
      const plotType = strFlag(flags, 'plot-type') as 'density' | 'contour' | 'histogram' | undefined;
      const colormap = strFlag(flags, 'colormap') as ColormapName | undefined;
      const gateId = strFlag(flags, 'gate');
      const outPath = strFlag(flags, 'out');

      const rootMask = excludeQc ? runTimeSeriesQc(rawDs).mask : null;
      const mask = resolveGateMaskOrThrow(
        ds,
        ws,
        gateId,
        rootMask,
        resolvedSample.gates,
        resolvedSample.transforms,
        rawDs,
      );
      const maskDigest = computeMaskDigest(mask, ds.eventCount);
      const xIdx = resolveChannelIndex(ds, xChannel);
      const xChName = xIdx >= 0 ? ds.channels[xIdx].name : xChannel;
      const xTransform = resolvedSample.transforms[xChName] ?? resolvedSample.transforms[xChannel];
      const yIdx = yChannel ? resolveChannelIndex(ds, yChannel) : -1;
      const yChName = yChannel && yIdx >= 0 ? ds.channels[yIdx].name : yChannel;
      const yTransform = yChName
        ? resolvedSample.transforms[yChName] ??
          (yChannel ? resolvedSample.transforms[yChannel] : undefined)
        : undefined;

      await maybeSync(parsed, 'plot:focus', {
        sampleName: ds.sampleName,
        samplePath: path.resolve(positionals[0]),
        channel: xChannel,
        xChannel,
        yChannel,
      });

      if (format === 'ascii') {
        const ascii = renderAsciiPlot(ds, { xChannel, yChannel, xTransform, yTransform, mask });
        if (outPath) writeCliOutputFile(outPath, ascii);
        emitOutput(parsed, { format: 'ascii', excludeQc, maskDigest, content: ascii }, ascii);
        return EXIT_OK;
      }
      if (format === 'svg') {
        const svg = exportPlotSvg(ds, {
          xChannel,
          yChannel,
          xTransform,
          yTransform,
          theme,
          plotType,
          colormap,
          gates: resolvedSample.gates,
          mask,
        });
        if (outPath) writeCliOutputFile(outPath, svg);
        emitOutput(
          parsed,
          { format: 'svg', excludeQc, maskDigest, outputFile: outPath ?? null, byteLength: svg.length },
          outPath ? `Wrote SVG to ${outPath}` : svg,
        );
        return EXIT_OK;
      }
      if (format === 'pdf') {
        const pdf = exportPlotPdf(ds, {
          xChannel,
          yChannel,
          xTransform,
          yTransform,
          theme,
          plotType,
          colormap,
          gates: resolvedSample.gates,
          mask,
        });
        if (outPath) writeCliOutputFile(outPath, pdf);
        emitOutput(
          parsed,
          { format: 'pdf', excludeQc, maskDigest, outputFile: outPath ?? null, byteLength: pdf.length },
          `Generated PDF (${pdf.length} bytes)${outPath ? ` -> ${outPath}` : ''}`,
        );
        return EXIT_OK;
      }
      if (format === 'png') {
        const png = exportPlotPng(ds, {
          xChannel: xChName,
          yChannel: yChName,
          xTransform,
          yTransform,
          plotType,
          theme,
          colormap,
          size: 512,
          gates: resolvedSample.gates,
          mask,
        });
        if (outPath) writeCliOutputFile(outPath, png);
        emitOutput(
          parsed,
          { format: 'png', excludeQc, maskDigest, outputFile: outPath ?? null, byteLength: png.length },
          `Generated PNG (${png.length} bytes)${outPath ? ` -> ${outPath}` : ''}`,
        );
        return EXIT_OK;
      }
      if (format === 'osi-handoff-v2') {
        const bundle = exportOsiSvgPanelHandoffV2({
          dataset: ds,
          rawDataset: rawDs,
          rawFileBytes,
          plot: {
            xChannel: xChName,
            yChannel: yChName,
            xTransform,
            yTransform,
            theme,
            plotType,
            colormap,
            gates: resolvedSample.gates,
            mask,
          },
          transforms: resolvedSample.transforms,
          excludeQc,
          rootMask: rootMask ?? undefined,
          toApp: strFlag(flags, 'to-app') ?? 'figsmith',
          label: strFlag(flags, 'label'),
          compensation: !rawFlag && prep.compensated ? prep.compMatrix : undefined,
          compensationMatrices: ws.compensationMatrices,
          unmixing: !rawFlag && prep.unmixed ? prep.unmixingModel : undefined,
          unmixingModels: ws.unmixingModels,
        });
        const outDirFlag = strFlag(flags, 'out-dir');
        const vaultDirTarget =
          outDirFlag ??
          (outPath && isVaultDirectoryOutTarget(outPath, ['.json', '.svg']) ? outPath : undefined);
        const writtenVault = vaultDirTarget
          ? writeOsiHandoffVaultBundle(vaultDirTarget, bundle)
          : undefined;
        const singleFileOut = !vaultDirTarget ? outPath : undefined;
        const payload = {
          format: 'osi-handoff-v2',
          excludeQc,
          maskDigest,
          payloadContract: bundle.envelope.payloadContract,
          outputFile: singleFileOut ? path.basename(singleFileOut) : null,
          bundleDir: writtenVault ? path.basename(writtenVault.bundleDir) : null,
          envelope: bundle.envelope,
          envelopeCanonicalJson: bundle.envelopeCanonicalJson,
          envelopeSha256: bundle.envelopeSha256,
          cleanSha256: bundle.envelope.cleanSha256,
          svg: bundle.payload,
        };
        const serialized = JSON.stringify(payload, null, 2);
        if (singleFileOut) {
          if (singleFileOut.toLowerCase().endsWith('.svg')) {
            writeCliOutputFile(singleFileOut, bundle.payload);
          } else {
            writeCliOutputFile(singleFileOut, serialized);
          }
        }
        emitOutput(
          parsed,
          payload,
          writtenVault
            ? `Wrote osi-handoff-v2 SVG Vault bundle to ${writtenVault.bundleDir}`
            : singleFileOut
              ? `Wrote osi-handoff-v2 SVG handoff to ${singleFileOut}`
              : serialized,
        );
        return EXIT_OK;
      }
      throw new CliError(
        `Unsupported plot format "${format}" (expected svg|png|pdf|ascii|osi-handoff-v2)`,
        EXIT_USAGE,
      );
    }

    case 'convert': {
      const to = strFlag(flags, 'to');
      if (positionals.length === 0 || !to) {
        throw new CliError(
          'Usage: flowcyto convert <input.fcs...> --to fcs31|csv|anndata|r-script|wsp|gatingml|acs [--workspace <ws>] [--gate <id>] [--exclude-qc] [--raw] [--out <path_or_dir>]',
          EXIT_USAGE,
        );
      }
      const hasExistingWs = Boolean(
        parsed.workspacePath && fs.existsSync(path.resolve(parsed.workspacePath)),
      );
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const rawFlag = Boolean(flags.raw);
      const excludeQc = Boolean(flags['exclude-qc']);
      const gateId = strFlag(flags, 'gate');
      const allKnownGates = [
        ...ws.gates,
        ...Object.values(ws.sampleGates ?? {}).flat(),
      ];
      const gateNode = gateId ? allKnownGates.find((g) => g.id === gateId) : undefined;
      if (gateId && !gateNode) {
        const available = [...new Set(allKnownGates.map((g) => g.id))].join(', ');
        throw new CliError(
          `Gate "${gateId}" not found in workspace${available ? ` (available: ${available})` : ' (no gates loaded; pass --workspace <file>)'}`,
          EXIT_USAGE,
        );
      }
      const outPath = strFlag(flags, 'out');
      const maxEvents = numFlag(flags, 'max-events');

      const prepareExportDataset = (fp: string, sampleKey: string) => {
        const rawDs = loadDatasetFile(fp);
        const resolvedSample = resolveWorkspaceSampleGates(ws, rawDs, fp);
        const prep = prepareDatasetForEvaluation(rawDs, ws, {
          rawFlag: false,
          hasExplicitWorkspace: hasExistingWs,
          sampleKey: resolvedSample.sampleRef?.id ?? sampleKey,
        });
        const evalDs = prep.dataset;
        const rootMask = excludeQc ? runTimeSeriesQc(rawDs).mask : null;
        const sampleGateNode = gateId
          ? resolvedSample.gates.find((g) => g.id === gateId)
          : undefined;
        const mask = resolveGateMaskOrThrow(
          evalDs,
          ws,
          gateId,
          rootMask,
          resolvedSample.gates,
          resolvedSample.transforms,
          rawDs,
        );
        const maskDigest = computeMaskDigest(mask, evalDs.eventCount);
        const baseDs = rawFlag ? rawDs : evalDs;
        const needsSubset = Boolean(mask || maxEvents !== undefined || gateId || excludeQc);
        const exportDs = needsSubset
          ? subsetDataset(baseDs, mask, {
              gateName: sampleGateNode?.name ?? gateNode?.name,
              gateId,
              qcExcluded: excludeQc,
              maxEvents,
            })
          : baseDs;
        return {
          rawDs,
          evalDs,
          exportDs,
          maskDigest,
          compensated: !rawFlag && prep.compensated,
          unmixed: !rawFlag && prep.unmixed,
        };
      };

      if (to === 'acs') {
        const acsFiles: Record<string, Uint8Array> = {};
        const firstLower = positionals[0].toLowerCase();
        if (firstLower.endsWith('.acs') && positionals.length === 1) {
          const srcAcs = parseAcs(readFileBytesZeroCopy(positionals[0]));
          // Preserve all non-TOC, non-hidden archive files (all FCS files, WSP, Gating-ML, attachments)
          for (const [k, entryBytes] of Object.entries(srcAcs.files)) {
            const base = path.basename(k);
            if (/^toc\d*\.xml$/i.test(base) || base === '.DS_Store') continue;
            acsFiles[k] = entryBytes;
          }
          if (hasExistingWs || ws.gates.length > 0) {
            acsFiles['gating.xml'] = new TextEncoder().encode(writeGatingMl(ws.gates, ws.transforms));
            acsFiles['workspace.flowcyto.json'] = new TextEncoder().encode(serializeWorkspaceJson(ws));
          }
        } else {
          const disambiguated = disambiguateSampleFiles(positionals);
          const usedAcsNames = new Set<string>();
          for (const { fp, key, safeStem } of disambiguated) {
            const { exportDs } = prepareExportDataset(fp, key);
            let fcsEntryName = sanitizeAcsFcsName(
              positionals.length > 1 ? `${safeStem}.fcs` : exportDs.sampleName,
            );
            if (usedAcsNames.has(fcsEntryName)) {
              fcsEntryName = sanitizeAcsFcsName(`${safeStem}.fcs`);
            }
            usedAcsNames.add(fcsEntryName);
            acsFiles[fcsEntryName] = writeFcs(exportDs, { version: 'FCS3.1' });
          }
          acsFiles['gating.xml'] = new TextEncoder().encode(writeGatingMl(ws.gates, ws.transforms));
          acsFiles['workspace.flowcyto.json'] = new TextEncoder().encode(serializeWorkspaceJson(ws));
        }
        const acsBytes = writeAcs(acsFiles);
        if (outPath) writeCliOutputFile(outPath, acsBytes);
        emitOutput(parsed, { to, byteLength: acsBytes.length, outputFile: outPath ?? null }, `Wrote .acs (${acsBytes.length} bytes)`);
        return EXIT_OK;
      }

      if (to === 'fcs31') {
        const files = positionals.flatMap((t) => listFcsFiles(t, { recursive: !flags['no-recursive'] }));
        if (files.length === 0) {
          throw new CliError('No FCS/LMD files found for convert --to fcs31', EXIT_USAGE);
        }
        if (files.length > 1) {
          if (!outPath) {
            throw new CliError(
              'Batch FCS export across multiple files requires --out <output_dir>',
              EXIT_USAGE,
            );
          }
          const outDir = path.resolve(outPath);
          const disambiguated = disambiguateSampleFiles(files);
          const inputSet = new Set(disambiguated.map((d) => path.resolve(d.fp)));
          const gateSlug = gateNode
            ? `_${gateNode.name.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || gateId}`
            : '';
          const modeSlug = rawFlag ? '_raw' : '_comp';
          const exported: Array<Record<string, unknown>> = [];
          for (const { fp, key, safeStem } of disambiguated) {
            const prep = prepareExportDataset(fp, key);
            const dest = path.join(outDir, `${safeStem}${gateSlug}${modeSlug}.fcs`);
            if (inputSet.has(path.resolve(dest))) {
              throw new CliError(`Refusing to overwrite input file: ${dest}`, EXIT_USAGE);
            }
            const bytes = writeFcs(prep.exportDs, { version: 'FCS3.1' });
            writeCliOutputFile(dest, bytes);
            exported.push({
              sampleName: prep.rawDs.sampleName,
              outputFile: dest,
              eventCount: prep.exportDs.eventCount,
              parentEventCount: prep.rawDs.eventCount,
              gateId: gateId ?? null,
              gateName: gateNode?.name ?? null,
              excludeQc,
              compensated: prep.compensated,
              unmixed: prep.unmixed,
              maskDigest: prep.maskDigest,
              byteLength: bytes.length,
            });
          }
          emitOutput(
            parsed,
            {
              to,
              outputDir: outDir,
              count: exported.length,
              gateId: gateId ?? null,
              gateName: gateNode?.name ?? null,
              excludeQc,
              samples: exported,
            },
            `Exported ${exported.length} FCS 3.1 file(s) to ${outDir}`,
          );
          return EXIT_OK;
        }

        const prep = prepareExportDataset(files[0], path.basename(files[0]));
        const bytes = writeFcs(prep.exportDs, { version: 'FCS3.1' });
        if (outPath) writeCliOutputFile(outPath, bytes);
        emitOutput(
          parsed,
          {
            to,
            eventCount: prep.exportDs.eventCount,
            parentEventCount: prep.rawDs.eventCount,
            gateId: gateId ?? null,
            gateName: gateNode?.name ?? null,
            excludeQc,
            compensated: prep.compensated,
            unmixed: prep.unmixed,
            maskDigest: prep.maskDigest,
            byteLength: bytes.length,
            outputFile: outPath ?? null,
          },
          `Wrote FCS 3.1 (${prep.exportDs.eventCount}/${prep.rawDs.eventCount} events, ${bytes.length} bytes)${outPath ? ` -> ${outPath}` : ''}`,
        );
        return EXIT_OK;
      }

      const prep = prepareExportDataset(positionals[0], path.basename(positionals[0]));
      const ds = prep.rawDs;
      const evalDs = prep.exportDs;

      if (to === 'csv') {
        const csv = exportEventsCsv(evalDs);
        if (outPath) writeCliOutputFile(outPath, csv);
        emitOutput(
          parsed,
          {
            to,
            eventCount: evalDs.eventCount,
            parentEventCount: ds.eventCount,
            gateId: gateId ?? null,
            gateName: gateNode?.name ?? null,
            excludeQc,
            maskDigest: prep.maskDigest,
            byteLength: csv.length,
            outputFile: outPath ?? null,
          },
          outPath ? `Wrote CSV to ${outPath}` : csv,
        );
        return EXIT_OK;
      }
      if (to === 'anndata') {
        const bundle = exportPythonHandoff(evalDs);
        if (outPath) {
          const dir = path.resolve(outPath);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'events.csv'), bundle.eventsCsv, 'utf8');
          fs.writeFileSync(path.join(dir, 'metadata.json'), bundle.metadataJson, 'utf8');
          fs.writeFileSync(path.join(dir, 'export_anndata.py'), bundle.exportAnnDataScript, 'utf8');
          fs.writeFileSync(path.join(dir, 'load_flowkit.py'), bundle.loadFlowKitScript, 'utf8');
        }
        emitOutput(
          parsed,
          {
            to,
            eventCount: evalDs.eventCount,
            parentEventCount: ds.eventCount,
            gateId: gateId ?? null,
            gateName: gateNode?.name ?? null,
            excludeQc,
            maskDigest: prep.maskDigest,
            outputDir: outPath ?? null,
            files: ['events.csv', 'metadata.json', 'export_anndata.py', 'load_flowkit.py'],
          },
          `Exported Python AnnData/FlowKit bundle (${evalDs.eventCount} events)${outPath ? ` to ${outPath}` : ''}`,
        );
        return EXIT_OK;
      }
      if (to === 'r-script') {
        const script = exportRFlowCoreScript(ds);
        if (outPath) writeCliOutputFile(outPath, script);
        emitOutput(parsed, { to, outputFile: outPath ?? null, content: script }, outPath ? `Wrote R script to ${outPath}` : script);
        return EXIT_OK;
      }
      if (to === 'wsp') {
        const activeComp = selectCompMatrixForDataset(ds, ws, path.basename(positionals[0])) ?? ws.compensationMatrices.at(-1);
        const wspSpillover = activeComp
          ? { channels: activeComp.channels, matrix: activeComp.spillover, sourceKeyword: 'computed' as const }
          : ds.spillover;
        const xml = writeWsp({
          samples: [{ name: ds.sampleName, gates: ws.gates, spillover: wspSpillover, transforms: ws.transforms }],
        });
        if (outPath) writeCliOutputFile(outPath, xml);
        emitOutput(parsed, { to, outputFile: outPath ?? null, byteLength: xml.length }, outPath ? `Wrote .wsp to ${outPath}` : xml);
        return EXIT_OK;
      }
      if (to === 'gatingml') {
        const xml = writeGatingMl(ws.gates, ws.transforms);
        if (outPath) writeCliOutputFile(outPath, xml);
        emitOutput(parsed, { to, outputFile: outPath ?? null, byteLength: xml.length }, outPath ? `Wrote Gating-ML to ${outPath}` : xml);
        return EXIT_OK;
      }
      throw new CliError(`Unsupported --to format "${to}"`, EXIT_USAGE);
    }

    case 'migrate': {
      if (positionals.length === 0) {
        throw new CliError('Usage: flowcyto migrate <input.wsp|input.xit|input.acs|matrix.csv> [--out workspace.flowcyto.json]', EXIT_USAGE);
      }
      const inPath = path.resolve(positionals[0]);
      if (!fs.existsSync(inPath)) {
        throw new CliError(`Input file not found: ${positionals[0]}`, EXIT_ERROR);
      }
      const fileName = path.basename(inPath);
      const lowerName = fileName.toLowerCase();
      const contentBytes = readFileBytesZeroCopy(inPath);
      const explicitType = strFlag(flags, 'type');
      const isZipMagic =
        contentBytes.length >= 4 &&
        contentBytes[0] === 0x50 &&
        contentBytes[1] === 0x4b &&
        contentBytes[2] === 0x03 &&
        contentBytes[3] === 0x04;
      const isXitFile =
        lowerName.endsWith('.xit') ||
        lowerName.endsWith('.xitm') ||
        lowerName.endsWith('.xitc') ||
        explicitType === 'xit';
      const isAcsFile = lowerName.endsWith('.acs') || explicitType === 'acs';

      let report: {
        sourceType: string;
        workspace: FlowCytoWorkspace;
        importedGates: number;
        importedMatrices: number;
        importedSamples: number;
        warnings: string[];
        sampleGates?: Record<string, GateNode[]>;
      };

      if (isAcsFile) {
        const acs = parseAcs(contentBytes);
        const warnings: string[] = [];
        let workspace = createEmptyWorkspace(`Migrated from ${fileName}`);
        let sampleGates: Record<string, GateNode[]> | undefined;
        let hasEmbeddedFlowCytoWs = false;

        // 1. Prefer embedded workspace.flowcyto.json if present
        for (const [entryKey, entryBytes] of Object.entries(acs.files)) {
          const lowerKey = entryKey.toLowerCase();
          if (lowerKey.endsWith('.flowcyto.json') || lowerKey.endsWith('.flowcyto')) {
            try {
              const text = new TextDecoder('utf-8').decode(entryBytes);
              workspace = parseWorkspaceJson(text);
              hasEmbeddedFlowCytoWs = true;
              break;
            } catch (err) {
              warnings.push(
                `Failed to parse embedded workspace "${entryKey}": ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        }

        // 2. Import embedded .wsp, .xit, or Gating-ML .xml (skipping TOC*.xml and non-gating XMLs)
        for (const [entryKey, entryBytes] of Object.entries(acs.files)) {
          const lowerKey = entryKey.toLowerCase();
          const baseKey = path.basename(lowerKey);
          if (/^toc\d*\.xml$/i.test(baseKey) || baseKey === '.ds_store') continue;
          if (lowerKey.endsWith('.wsp')) {
            try {
              const text = new TextDecoder('utf-8').decode(entryBytes);
              const sub = migrateWorkspace({
                fileName: path.basename(entryKey),
                content: text,
                contentBytes: entryBytes,
                sourceType: 'wsp',
              });
              if (!hasEmbeddedFlowCytoWs && workspace.gates.length === 0 && sub.workspace.gates.length > 0) {
                workspace.gates = sub.workspace.gates;
                workspace.transforms = { ...workspace.transforms, ...sub.workspace.transforms };
              }
              for (const m of sub.workspace.compensationMatrices) {
                if (!workspace.compensationMatrices.some((existing) => existing.id === m.id)) {
                  workspace.compensationMatrices.push(m);
                }
              }
              if (sub.sampleGates && Object.keys(sub.sampleGates).length > 0) {
                sampleGates = { ...(sampleGates ?? {}), ...sub.sampleGates };
              }
              warnings.push(...sub.warnings);
            } catch (err) {
              warnings.push(
                `Skipped embedded WSP "${entryKey}": ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          } else if (lowerKey.endsWith('.xit') || lowerKey.endsWith('.xitm') || lowerKey.endsWith('.xitc')) {
            try {
              const sub = migrateWorkspace({
                fileName: path.basename(entryKey),
                content: '',
                contentBytes: entryBytes,
                sourceType: 'xit',
              });
              if (!hasEmbeddedFlowCytoWs && workspace.gates.length === 0 && sub.workspace.gates.length > 0) {
                workspace.gates = sub.workspace.gates;
                workspace.transforms = { ...workspace.transforms, ...sub.workspace.transforms };
              }
              for (const m of sub.workspace.compensationMatrices) {
                if (!workspace.compensationMatrices.some((existing) => existing.id === m.id)) {
                  workspace.compensationMatrices.push(m);
                }
              }
              warnings.push(...sub.warnings);
            } catch (err) {
              warnings.push(
                `Skipped embedded XIT "${entryKey}": ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          } else if (lowerKey.endsWith('.xml') || lowerKey.endsWith('.gatingml')) {
            const text = new TextDecoder('utf-8').decode(entryBytes);
            if (!text.includes('Gating-ML') && !text.includes('<gating:')) continue;
            try {
              const sub = migrateWorkspace({
                fileName: path.basename(entryKey),
                content: text,
                contentBytes: entryBytes,
                sourceType: 'gatingml',
              });
              if (!hasEmbeddedFlowCytoWs && workspace.gates.length === 0 && sub.workspace.gates.length > 0) {
                workspace.gates = sub.workspace.gates;
                workspace.transforms = { ...workspace.transforms, ...sub.workspace.transforms };
              }
              for (const m of sub.workspace.compensationMatrices) {
                if (!workspace.compensationMatrices.some((existing) => existing.id === m.id)) {
                  workspace.compensationMatrices.push(m);
                }
              }
              warnings.push(...sub.warnings);
            } catch (err) {
              warnings.push(
                `Skipped embedded Gating-ML "${entryKey}": ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        }

        // 3. Index all FCS files inside the ACS archive safely (skipping any corrupt entry with warning)
        const fcsKeys = listAcsFcsKeys(acs);
        for (const fcsKey of fcsKeys) {
          try {
            const ds = parseHeader(acs.files[fcsKey], path.basename(fcsKey));
            if (!workspace.samples.some((s) => s.id === fcsKey || s.filePath === fcsKey)) {
              workspace.samples.push({
                id: fcsKey,
                name: ds.sampleName,
                filePath: fcsKey,
                groupId: 'all_samples',
                modality: ds.modality,
                eventCount: ds.eventCount,
              });
            }
          } catch (err) {
            warnings.push(
              `Skipped unreadable FCS entry "${fcsKey}" inside ACS: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }

        report = {
          sourceType: 'acs',
          workspace,
          importedGates: workspace.gates.length,
          importedMatrices: workspace.compensationMatrices.length,
          importedSamples: workspace.samples.length,
          warnings,
          ...(sampleGates ? { sampleGates } : {}),
        };
      } else {
        const content = isXitFile || isZipMagic
          ? ''
          : Buffer.from(contentBytes.buffer, contentBytes.byteOffset, contentBytes.byteLength).toString('utf8');
        report = migrateWorkspace({
          fileName,
          content,
          contentBytes,
          sourceType: explicitType as any,
        });
      }

      if (report.sampleGates && Object.keys(report.sampleGates).length > 0) {
        recordCliProvenance(
          report.workspace,
          'migrate',
          `Preserved per-sample gate overrides for ${Object.keys(report.sampleGates).length} sample(s)`,
          { sampleGates: report.sampleGates },
        );
      }

      const outPath = strFlag(flags, 'out');
      if (outPath) {
        fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
        let serialized = serializeWorkspaceJson(report.workspace);
        if (report.sampleGates && Object.keys(report.sampleGates).length > 0) {
          const parsedOut = JSON.parse(serialized) as Record<string, unknown>;
          parsedOut.sampleGates = report.sampleGates;
          serialized = JSON.stringify(parsedOut, null, 2) + '\n';
        }
        fs.writeFileSync(path.resolve(outPath), serialized, 'utf8');
      }
      emitOutput(
        parsed,
        {
          sourceType: report.sourceType,
          importedGates: report.importedGates,
          importedMatrices: report.importedMatrices,
          importedSamples: report.importedSamples,
          ...(report.sampleGates ? { sampleGates: report.sampleGates } : {}),
          outputFile: outPath ?? null,
          warnings: report.warnings,
        },
        `Migrated ${report.sourceType}: ${report.importedGates} gates, ${report.importedMatrices} matrices${outPath ? ` -> ${outPath}` : ''}`,
      );
      return EXIT_OK;
    }

    case 'diff': {
      if (positionals.length < 2) {
        throw new CliError('Usage: flowcyto diff <a.fcs|a.flowcyto.json> <b.fcs|b.flowcyto.json>', EXIT_USAGE);
      }
      // Git external diff driver invokes 7 args (or 9 args on rename/copy):
      // <path> <old-file> <old-hex> <old-mode> <new-file> <new-hex> <new-mode> [<rename-to> <xfrm>]
      const isGitDriver = positionals.length === 7 || positionals.length === 9;
      const logicalPath = isGitDriver ? positionals[0] : undefined;
      const renamePath = positionals.length === 9 ? positionals[7] : undefined;
      const aPath = isGitDriver ? positionals[1] : positionals[0];
      const bPath = isGitDriver ? positionals[4] : positionals[1];

      const isNullPath = (p: string) => p === '/dev/null' || p.toLowerCase() === 'nul';
      const isWsExt = (p: string) => {
        const l = p.toLowerCase();
        return l.endsWith('.json') || l.endsWith('.flowcyto');
      };
      const isWs =
        Boolean(logicalPath && isWsExt(logicalPath)) ||
        Boolean(renamePath && isWsExt(renamePath)) ||
        (isWsExt(aPath) && (isWsExt(bPath) || isNullPath(bPath))) ||
        (isWsExt(bPath) && isNullPath(aPath));
      if (isWs) {
        const readWsOrEmpty = (p: string): FlowCytoWorkspace => {
          if (isNullPath(p)) {
            return createEmptyWorkspace(logicalPath ?? 'empty');
          }
          return parseWorkspaceJson(fs.readFileSync(path.resolve(p), 'utf8'));
        };
        const wsA = readWsOrEmpty(aPath);
        const wsB = readWsOrEmpty(bPath);
        const diff = diffWorkspaces(wsA, wsB);
        const pathPrefix = logicalPath ? `${logicalPath}: ` : '';
        emitOutput(
          parsed,
          diff,
          diff.equal
            ? `${pathPrefix}Workspaces are semantically identical.`
            : `${pathPrefix}Workspace diff: +${diff.addedGates.length} gates, -${diff.removedGates.length} gates, ~${diff.modifiedGates.length} modified`,
        );
        return EXIT_OK;
      }
      const loadFcsOrEmpty = (p: string): FcsDataset => {
        if (isNullPath(p)) {
          return {
            version: 'FCS3.1',
            sampleName: logicalPath ?? 'empty',
            modality: 'conventional',
            byteOrder: 'LE',
            dataType: 'F',
            delimiter: '/',
            eventCount: 0,
            channels: [],
            columns: [],
            keywords: {},
          };
        }
        return loadDatasetFile(p);
      };
      const dsA = loadFcsOrEmpty(aPath);
      const dsB = loadFcsOrEmpty(bPath);
      const diff = diffFcsHeaders(dsA, dsB);
      emitOutput(
        parsed,
        diff,
        diff.equal
          ? 'FCS headers are structurally identical.'
          : `FCS diff: eventCountDelta=${diff.eventCountDelta}, changedKeywords=${diff.changedKeywords.length}, spilloverChanged=${diff.spilloverChanged}`,
      );
      return EXIT_OK;
    }

    case 'mcp': {
      const passthrough: string[] = [];
      if (flags.http) passthrough.push('--http');
      if (flags['no-ws']) passthrough.push('--no-ws');
      if (flags['no-fixtures']) passthrough.push('--no-fixtures');
      for (const optFlag of ['port', 'ws-port', 'ws-url', 'workspace-root'] as const) {
        if (Object.prototype.hasOwnProperty.call(flags, optFlag)) {
          const val = flags[optFlag];
          if (val === true || String(val).trim().length === 0) {
            throw new CliError(`--${optFlag} must be a non-empty value`, EXIT_USAGE);
          }
          passthrough.push(`--${optFlag}`, String(val));
        }
      }
      if (Object.prototype.hasOwnProperty.call(flags, 'token')) {
        if (flags.token === true || String(flags.token).trim().length === 0) {
          throw new CliError('--token must be a non-empty value', EXIT_USAGE);
        }
        passthrough.push('--token', String(flags.token));
      }
      await runMcpCli(passthrough);
      return EXIT_OK;
    }

    case 'git-init': {
      const res = runGitInit(positionals[0] ?? process.cwd());
      emitOutput(
        parsed,
        res,
        `Configured FlowCyto Git diff drivers in ${res.dir} (.gitattributes${res.gitConfigUpdated ? ' + .git/config' : ''})`,
      );
      return EXIT_OK;
    }

    case 'init-agent': {
      const dryRun = Boolean(flags['dry-run']);
      const res = runInitAgent(positionals[0] ?? process.cwd(), { dryRun });
      emitOutput(
        parsed,
        { dryRun, ...res },
        `[${res.skillAction}] ${res.skillPath}${res.skillBackupPath ? ` (backup: ${res.skillBackupPath})` : ''}\n[${res.agentsAction}] ${res.agentsPath}${res.agentsBackupPath ? ` (backup: ${res.agentsBackupPath})` : ''}`,
      );
      return EXIT_OK;
    }

    case 'analyze': {
      if (positionals.length === 0) {
        throw new CliError('Usage: flowcyto analyze <files...> [--template <id>] [--min-good 0.85] [--raw]', EXIT_USAGE);
      }
      const files = positionals.flatMap((t) => listFcsFiles(t, { recursive: !flags['no-recursive'] }));
      if (files.length === 0) {
        throw new CliError('No FCS/LMD files found for analyze', EXIT_USAGE);
      }
      const disambiguated = disambiguateSampleFiles(files);
      const datasets = new Map<string, FcsDataset>();
      const filePathByKey = new Map<string, string>();
      for (const { fp, key } of disambiguated) {
        datasets.set(key, loadDatasetFile(fp));
        filePathByKey.set(key, path.resolve(fp));
      }
      const hasExistingWs = Boolean(
        parsed.workspacePath && fs.existsSync(path.resolve(parsed.workspacePath)),
      );
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const minGood = numFlag(flags, 'min-good', 0.85) ?? 0.85;
      if (minGood < 0 || minGood > 1) {
        throw new CliError('--min-good must be between 0 and 1', EXIT_USAGE);
      }
      const templateId = strFlag(flags, 'template');
      const chArg = strFlag(flags, 'channels');
      const channels = chArg ? chArg.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
      const rawFlag = Boolean(flags.raw);
      const { res } = runAnalyzeStudySafe(datasets, ws, {
        templateId,
        minGoodFraction: minGood,
        applyToWorkspace: true,
        channels,
        rawFlag,
        hasExplicitWorkspace: hasExistingWs,
      });
      recordCliProvenance(
        ws,
        'analyze',
        `Analyzed ${res.samples.length} file(s): ${res.gateCount} gates, QC ${res.qc?.passed ? 'PASS' : 'WARN'}`,
        { templateId, minGoodFraction: minGood, raw: rawFlag },
      );
      saveWorkspaceIfRequested(parsed.workspacePath, ws);
      if (parsed.sync) {
        const primaryDs = datasets.get(res.primarySampleId);
        await maybeSync(parsed, 'workspace:update', {
          tool: 'analyze_study',
          sampleName: primaryDs?.sampleName ?? res.primarySampleId,
          samplePath: filePathByKey.get(res.primarySampleId),
          gates: ws.gates,
          workspace: ws,
          gateCount: ws.gates.length,
        });
      }
      emitOutput(
        parsed,
        res,
        [
          `Study Analysis (${res.modality}) · ${res.samples.length} files · ${res.gateCount} gates`,
          ...res.keyFindings.map((f) => `  • ${f}`),
          `Diagnostics: ${res.diagnostics.status.toUpperCase()} (${res.diagnostics.score}/100)`,
        ].join('\n'),
      );
      return EXIT_OK;
    }

    case 'compare': {
      if (positionals.length === 0) {
        throw new CliError(
          'Usage: flowcyto compare <files-or-dir...> [--workspace <ws.flowcyto.json>] [--baseline <pat>] [--treatment <pat>] [--paired] [--non-parametric] [--design <design>] [--post-hoc tukey|dunnett] [--raw]',
          EXIT_USAGE,
        );
      }
      const files = positionals.flatMap((t) => listFcsFiles(t, { recursive: !flags['no-recursive'] }));
      if (files.length < 2) {
        throw new CliError('compare requires at least 2 FCS/LMD files', EXIT_USAGE);
      }
      const testPlan = parseCompareTestPlan(flags);
      const multiGroup = testPlan?.design.startsWith('multi-group') ?? false;
      const hasExistingWs = Boolean(
        parsed.workspacePath && fs.existsSync(path.resolve(parsed.workspacePath)),
      );
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const rawFlag = Boolean(flags.raw);
      const excludeQc = !Boolean(flags['no-exclude-qc']);
      const disambiguated = disambiguateSampleFiles(files);
      const loadedAll = disambiguated.map(({ fp, key }) => {
        const rawDs = loadDatasetFile(fp);
        const ds = maybeCompensateDataset(rawDs, ws, rawFlag, {
          hasExplicitWorkspace: hasExistingWs,
          sampleKey: key,
        });
        const rootMask = excludeQc ? runTimeSeriesQc(rawDs).mask : undefined;
        return {
          id: key,
          fp: path.resolve(fp),
          role: classifySampleRole(rawDs),
          dataset: ds,
          rootMask,
        };
      });

      const basePat = strFlag(flags, 'baseline')
        ?.split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const treatPat = strFlag(flags, 'treatment')
        ?.split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      if (flags.baseline !== undefined && (!basePat || basePat.length === 0)) {
        throw new CliError('--baseline pattern must not be empty', EXIT_USAGE);
      }
      if (flags.treatment !== undefined && (!treatPat || treatPat.length === 0)) {
        throw new CliError('--treatment pattern must not be empty', EXIT_USAGE);
      }

      const bioSamples = loadedAll.filter((s) => s.role === 'sample');
      const pool = bioSamples.length >= 2 ? bioSamples : loadedAll;
      const matchesAny = (item: (typeof loadedAll)[number], pats: readonly string[]): boolean =>
        pats.some(
          (p) =>
            matchSimplePattern(item.id, p) ||
            matchSimplePattern(item.dataset.sampleName, p) ||
            matchSimplePattern(item.fp, p),
        );

      let baseline: Array<{ id: string; dataset: FcsDataset; rootMask?: Uint8Array }>;
      let treatment: Array<{ id: string; dataset: FcsDataset; rootMask?: Uint8Array }>;
      const baselineLabel = strFlag(flags, 'baseline') ?? 'baseline';
      let conditionOf = (id: string): string =>
        baseline.some((s) => s.id === id) ? baselineLabel : (strFlag(flags, 'treatment') ?? 'treatment');

      if (multiGroup && !treatPat?.length) {
        // Groups come from workspace metadata; --baseline, if given, names the control condition
        const labels = new Map(
          pool.map((s) => [s.id, findCliMetadata(ws, s.id, s.dataset)?.condition.trim() ?? '']),
        );
        const unlabeled = pool.filter((s) => !labels.get(s.id)).map((s) => s.id);
        if (unlabeled.length > 0) {
          throw new CliError(
            `${testPlan!.design} needs groups: pass one --treatment pattern per group (comma-separated) with --baseline, or set a condition in workspace sampleMetadata for: ${unlabeled.join(', ')}`,
            EXIT_USAGE,
          );
        }
        const conditions = [...new Set(labels.values())];
        if (flags.baseline !== undefined && !conditions.includes(baselineLabel)) {
          throw new CliError(
            `--baseline "${baselineLabel}" is not a metadata condition (found: ${conditions.join(', ')})`,
            EXIT_USAGE,
          );
        }
        const control = flags.baseline !== undefined ? baselineLabel : conditions[0];
        conditionOf = (id) => labels.get(id)!;
        const arm = (inControl: boolean) =>
          pool
            .filter((s) => (conditionOf(s.id) === control) === inControl)
            .map(({ id, dataset, rootMask }) => ({ id, dataset, rootMask }));
        baseline = arm(true);
        treatment = arm(false);
        if (treatment.length === 0) {
          throw new CliError(`Only one condition in sampleMetadata: ${control}`, EXIT_USAGE);
        }
      } else if (basePat?.length || treatPat?.length) {
        const searchPool = loadedAll;
        const matchedBase = basePat?.length
          ? searchPool.filter((s) => matchesAny(s, basePat))
          : pool.filter((s) => !matchesAny(s, treatPat!));
        const matchedTreat = treatPat?.length
          ? searchPool.filter((s) => matchesAny(s, treatPat))
          : pool.filter((s) => !matchedBase.includes(s));

        if (basePat?.length && matchedBase.length === 0) {
          throw new CliError(
            `--baseline pattern "${flags.baseline}" matched 0 samples (available: ${searchPool.map((s) => s.id).join(', ')})`,
            EXIT_USAGE,
          );
        }
        if (treatPat?.length && matchedTreat.length === 0) {
          throw new CliError(
            `--treatment pattern "${flags.treatment}" matched 0 samples (available: ${searchPool.map((s) => s.id).join(', ')})`,
            EXIT_USAGE,
          );
        }
        if (matchedBase.length === 0 || matchedTreat.length === 0) {
          throw new CliError(
            `Cohort split produced an empty arm (baseline=${matchedBase.length}, treatment=${matchedTreat.length}); pass both --baseline and --treatment patterns`,
            EXIT_USAGE,
          );
        }
        const baseIds = new Set(matchedBase.map((s) => s.id));
        const overlap = matchedTreat.filter((s) => baseIds.has(s.id)).map((s) => s.id);
        if (overlap.length > 0) {
          throw new CliError(
            `Overlapping --baseline and --treatment patterns matched the same sample(s): ${overlap.join(', ')}`,
            EXIT_USAGE,
          );
        }
        baseline = matchedBase.map(({ id, dataset, rootMask }) => ({ id, dataset, rootMask }));
        treatment = matchedTreat.map(({ id, dataset, rootMask }) => ({ id, dataset, rootMask }));
        if (multiGroup) {
          const labels = new Map(matchedBase.map((s) => [s.id, baselineLabel]));
          for (const s of matchedTreat) {
            const hits = treatPat!.filter((p) => matchesAny(s, [p]));
            if (hits.length > 1) {
              throw new CliError(
                `"${s.id}" matches several --treatment groups (${hits.join(', ')}); make the patterns distinct`,
                EXIT_USAGE,
              );
            }
            labels.set(s.id, hits[0]);
          }
          const empty = treatPat!.filter((p) => ![...labels.values()].includes(p));
          if (empty.length > 0) {
            throw new CliError(`--treatment group(s) matched 0 samples: ${empty.join(', ')}`, EXIT_USAGE);
          }
          conditionOf = (id) => labels.get(id)!;
        }
      } else {
        throw new CliError(
          `compare requires explicit cohort group patterns (--baseline <pattern> and/or --treatment <pattern>) to avoid an arbitrary 50/50 split (available samples: ${pool.map((s) => s.id).join(', ')})`,
          EXIT_USAGE,
        );
      }

      if (ws.gates.length === 0) {
        ws.gates = proposeGatingStrategy(baseline[0].dataset, {
          transforms: ws.transforms,
          rootMask: baseline[0].rootMask,
        }).map((p) => p.gate);
      }
      const chArg = strFlag(flags, 'channels');
      const cmp = compareSamples({
        baseline,
        treatment,
        gates: ws.gates,
        transforms: ws.transforms,
        channels: chArg ? chArg.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
        minAbsDeltaPct: numFlag(flags, 'min-delta-pct', 0),
        excludeQc,
      });
      const cohortStatistics = testPlan
        ? runCompareTests(
            ws,
            [...baseline, ...treatment].map((s) => ({ ...s, condition: conditionOf(s.id) })),
            testPlan,
            multiGroup && flags.baseline === undefined ? undefined : baselineLabel,
          )
        : undefined;
      // With metadata groups and no control, "baseline vs treatment" would be an arbitrary split
      if (cohortStatistics && flags.baseline === undefined && flags.treatment === undefined) {
        emitOutput(parsed, { cohortStatistics }, formatCompareTests(cohortStatistics).join('\n'));
        return EXIT_OK;
      }
      emitOutput(
        parsed,
        cohortStatistics ? { ...cmp, cohortStatistics } : cmp,
        [
          `Cohort Comparison (${baseline.length} baseline vs ${treatment.length} treatment):`,
          ...cmp.topShifts.slice(0, 8).map((r) => `  ${r.gateName}: ${r.baselineMeanPct}% -> ${r.treatmentMeanPct}% (${r.deltaPctParent >= 0 ? '+' : ''}${r.deltaPctParent}%)`),
          ...(cohortStatistics ? formatCompareTests(cohortStatistics) : []),
        ].join('\n'),
      );
      return EXIT_OK;
    }

    case 'diagnose': {
      if (positionals.length === 0) {
        throw new CliError('Usage: flowcyto diagnose <sample.fcs> [--controls <dir>] [--workspace <ws.flowcyto.json>] [--json]', EXIT_USAGE);
      }
      const rawDs = loadDatasetFile(positionals[0]);
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const controlsDir = strFlag(flags, 'controls');
      let controls: Record<string, FcsDataset> | undefined;
      let unstained: FcsDataset | undefined;
      let fmoChannels: string[] | undefined;
      let comp = selectCompMatrixForDataset(rawDs, ws, path.basename(positionals[0]));

      if (controlsDir) {
        const loadedCtrls = loadControlsFromDir(controlsDir, rawDs, positionals[0]);
        if (Object.keys(loadedCtrls.singleStains).length > 0) {
          controls = loadedCtrls.singleStains;
        }
        unstained = loadedCtrls.unstained;
        if (loadedCtrls.fmoChannels.length > 0) {
          fmoChannels = loadedCtrls.fmoChannels;
        }
        if (!comp && controls && Object.keys(controls).length >= 2) {
          comp = computeSpilloverFromControls({
            unstained,
            singleStains: controls,
          });
        }
      }

      const qc = runTimeSeriesQc(rawDs);
      const diag = sanitizeDiagnostics(
        diagnosePanel(rawDs, {
          controls,
          unstained,
          fmoChannels,
          comp,
          model: selectUnmixModelForDataset(rawDs, ws, path.basename(positionals[0])) ?? ws.unmixingModels.at(-1),
          transforms: ws.transforms,
          qc,
        }),
      );
      emitOutput(
        parsed,
        diag,
        [
          `Panel Diagnostics: ${diag.sampleName} (${diag.modality}) · ${diag.status.toUpperCase()} (${diag.score}/100)`,
          ...diag.issues.map((i) => `  [${i.severity.toUpperCase()}] ${i.channel ? i.channel + ': ' : ''}${i.message}`),
        ].join('\n'),
      );
      return EXIT_OK;
    }

    case 'notion': {
      const action = positionals[0];
      if (!action || (action !== 'export' && action !== 'publish')) {
        throw new CliError(
          'Usage: flowcyto notion <export|publish> <sample.fcs...> [--workspace <ws.flowcyto.json>] [--format md|json|notion_json] [--out <file>] [--parent-page <id> | --database <id> | --append-page <id>] [--raw]',
          EXIT_USAGE,
        );
      }
      if (action === 'export') {
        const fmtCheck = (strFlag(flags, 'format') ?? 'md').toLowerCase();
        if (!['md', 'markdown', 'json', 'notion_json'].includes(fmtCheck)) {
          throw new CliError(
            `Unsupported notion export format "${fmtCheck}" (expected md|markdown|json|notion_json)`,
            EXIT_USAGE,
          );
        }
      }
      const fileArgs = positionals.slice(1).flatMap((t) => listFcsFiles(t, { recursive: !flags['no-recursive'] }));
      if (fileArgs.length === 0) {
        throw new CliError('notion command requires at least one FCS/LMD input file', EXIT_USAGE);
      }
      const disambiguated = disambiguateSampleFiles(fileArgs);
      const datasets = new Map<string, FcsDataset>();
      for (const { fp, key } of disambiguated) {
        datasets.set(key, loadDatasetFile(fp));
      }
      const hasExistingWs = Boolean(
        parsed.workspacePath && fs.existsSync(path.resolve(parsed.workspacePath)),
      );
      const ws = loadWorkspaceOrNew(parsed.workspacePath);
      const rawFlag = Boolean(flags.raw);
      const { res: analysis, evalDatasets, effectiveComp } = runAnalyzeStudySafe(datasets, ws, {
        applyToWorkspace: true,
        rawFlag,
        hasExplicitWorkspace: hasExistingWs,
      });
      const primaryDs = datasets.get(analysis.primarySampleId)!;
      const evalDs = evalDatasets.get(analysis.primarySampleId) ?? primaryDs;
      const model = ws.unmixingModels.at(-1);
      const title = strFlag(flags, 'title') ?? `${ws.name || primaryDs.sampleName} · FlowCyto Report`;
      const correctionSummary = model
        ? `${model.method.toUpperCase()} spectral unmixing`
        : analysis.compensationApplied && effectiveComp
          ? `Compensated (${effectiveComp.channels.length} channels)`
          : analysis.compensationApplied
            ? 'Compensated'
            : primaryDs.modality === 'cytof'
              ? 'Arcsinh (cofactor 5)'
              : 'Raw acquisition';
      const report: NotionReportInput = {
        title,
        sampleName: primaryDs.sampleName,
        modality: analysis.modality,
        instrument: primaryDs.keywords.$CYT,
        eventCount: primaryDs.eventCount,
        correctionSummary,
        qc: analysis.qc,
        gates: ws.gates,
        stats: analysis.populationStats,
        fmoChecks: analysis.fmoChecks,
        diagnostics: {
          status: analysis.diagnostics.status,
          score: analysis.diagnostics.score,
          issues: analysis.diagnostics.issues,
        },
        comparison: analysis.comparison
          ? {
              baselineNames: analysis.comparison.baselineIds,
              treatmentNames: analysis.comparison.treatmentIds,
              topShifts: analysis.comparison.topShifts.slice(0, 10),
              findings: analysis.comparison.findings,
            }
          : undefined,
        workspace: ws,
        embedUrl: strFlag(flags, 'embed-url'),
        cliCommand: `flowcyto analyze ${shellSingleQuote(primaryDs.sampleName)} --workspace study.flowcyto.json --json`,
        notes: strFlag(flags, 'notes'),
      };

      if (action === 'export') {
        const fmt = (strFlag(flags, 'format') ?? 'md').toLowerCase();
        const outPath = strFlag(flags, 'out');
        if (fmt === 'json' || fmt === 'notion_json') {
          const parentPageId = strFlag(flags, 'parent-page');
          const databaseId = strFlag(flags, 'database');
          const jsonObj =
            parentPageId || databaseId
              ? buildNotionPagePayload(report, { parentPageId, databaseId })
              : { title, report };
          const text = JSON.stringify(jsonObj, null, 2);
          if (outPath) {
            fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
            fs.writeFileSync(path.resolve(outPath), text, 'utf8');
            emitOutput(parsed, { outPath, format: 'json', bytes: Buffer.byteLength(text) }, `Wrote Notion JSON to ${outPath}`);
          } else {
            emitOutput(parsed, jsonObj, text);
          }
        } else {
          const md = exportNotionMarkdown(report);
          if (outPath) {
            fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
            fs.writeFileSync(path.resolve(outPath), md, 'utf8');
            emitOutput(parsed, { outPath, format: 'md', bytes: Buffer.byteLength(md) }, `Wrote Notion Markdown to ${outPath}`);
          } else {
            emitOutput(parsed, { title, markdown: md }, md);
          }
        }
        return EXIT_OK;
      }

      const tokenEnv = strFlag(flags, 'token-env') ?? 'NOTION_TOKEN';
      const token = (process.env[tokenEnv] || process.env.NOTION_TOKEN || process.env.FLOWCYTO_NOTION_TOKEN || '').trim();
      if (!token) {
        throw new CliError(`Missing Notion integration token in $${tokenEnv} / $NOTION_TOKEN`, EXIT_USAGE);
      }
      const plots: NotionPlotAttachment[] = [];
      if (flags.plots) {
        const seen = new Set<string>();
        const primaryQc = runTimeSeriesQc(primaryDs);
        const ev = evaluateGateDag(evalDs, ws.gates, {
          transforms: ws.transforms,
          rootMask: primaryQc.mask,
        });
        for (const g of ws.gates) {
          if (g.type === 'boolean') continue;
          const xCh = g.xChannel;
          const yCh = 'yChannel' in g ? g.yChannel : undefined;
          const k = `${xCh}|${yCh ?? ''}|${g.parentId ?? 'root'}`;
          if (seen.has(k)) continue;
          seen.add(k);
          plots.push({
            filename: `${g.name.replace(/[^a-zA-Z0-9_-]/g, '_') || 'gate'}.png`,
            caption: `${g.name}: ${xCh}${yCh ? ' × ' + yCh : ''}`,
            pngBytes: exportPlotPng(evalDs, {
              xChannel: xCh,
              yChannel: yCh,
              xTransform: ws.transforms[xCh],
              yTransform: yCh ? ws.transforms[yCh] : undefined,
              size: 512,
              title: g.name,
              gates: ws.gates,
              mask: g.parentId ? ev.masks.get(g.parentId) ?? primaryQc.mask : primaryQc.mask,
            }),
          });
          if (plots.length >= 4) break;
        }
      }
      const pubRes = await publishReportToNotionSmart(report, {
        token,
        parentPageId: strFlag(flags, 'parent-page'),
        databaseId: strFlag(flags, 'database'),
        appendToPageId: strFlag(flags, 'append-page'),
        plots,
      });
      emitOutput(
        parsed,
        pubRes,
        `Published Notion page ${pubRes.pageId}${pubRes.url ? ' (' + pubRes.url + ')' : ''} (${pubRes.blocksSent} blocks, ${pubRes.uploadedImages} PNG plots)`,
      );
      return EXIT_OK;
    }

    case 'verify': {
      if (positionals.length === 0) {
        throw new CliError(
          'Usage: flowcyto verify <files...> --workspace <study.flowcyto.json> [--repeats 2] [--exclude-qc] [--raw] [--json]',
          EXIT_USAGE,
        );
      }
      const { workspace: ws, loadedFromDisk: hasExistingWs } = loadExistingWorkspaceOrThrow(
        parsed.workspacePath,
      );
      const rawFlag = Boolean(flags.raw);
      const excludeQc = Boolean(flags['exclude-qc']);
      const repeats = numFlag(flags, 'repeats', 2) ?? 2;
      if (!Number.isInteger(repeats) || repeats < 2 || repeats > 10) {
        throw new CliError('--repeats must be an integer between 2 and 10', EXIT_USAGE);
      }
      const scanRecursive = flags['no-recursive'] ? false : true;
      const files = positionals.flatMap((t) => listFcsFiles(t, { recursive: scanRecursive }));
      if (files.length === 0) {
        throw new CliError('No FCS/LMD files found for verify', EXIT_USAGE);
      }
      const disambiguated = disambiguateSampleFiles(files);
      const results = disambiguated.map(({ fp, key }) => {
        const { dataset: rawDs, fileBytes } = loadDatasetFileWithBytes(fp);
        const resolvedSample = resolveWorkspaceSampleGates(ws, rawDs, fp);
        const prep = prepareDatasetForEvaluation(rawDs, ws, {
          rawFlag,
          hasExplicitWorkspace: hasExistingWs,
          sampleKey: resolvedSample.sampleRef?.id ?? fp,
        });
        const ds = prep.dataset;
        const activeComp = !rawFlag && prep.compensated ? prep.compMatrix : undefined;
        const activeUnmix = !rawFlag && prep.unmixed ? prep.unmixingModel : undefined;
        const rootMask = excludeQc ? runTimeSeriesQc(rawDs).mask : undefined;
        return {
          file: key,
          compensated: !rawFlag && ds !== rawDs && prep.compensated,
          unmixed: !rawFlag && prep.unmixed,
          ...(resolvedSample.matchedSampleKey
            ? { matchedSampleId: resolvedSample.matchedSampleKey }
            : {}),
          usingSampleGates: resolvedSample.usingSampleGates,
          ...verifyGatingReproducibility({
            dataset: ds,
            rawDataset: rawDs,
            gates: resolvedSample.gates,
            transforms: resolvedSample.transforms,
            compensation: activeComp,
            unmixing: activeUnmix,
            compensationMatrices: ws.compensationMatrices,
            unmixingModels: ws.unmixingModels,
            workspace: ws,
            fileBytes,
            sampleName: key,
            repeats,
            excludeQc,
            rootMask,
          }),
        };
      });
      const passed = results.every((r) => r.passed);
      const human = results
        .map((r) => {
          const lines = [
            `[${r.passed ? 'PASS' : 'FAIL'}] ${r.sampleName} (${r.eventCount} events, ${r.gateCount} gates)`,
            `  fileSha256:    ${r.fileSha256 ?? 'n/a'}`,
            `  datasetSha256: ${r.datasetSha256}`,
            `  recipeSha256:  ${r.recipeSha256}`,
            ...(r.checks.rawBytesReplay
              ? [
                  `  rawReplay:     ${r.checks.rawBytesReplay.passed ? 'PASS' : 'FAIL'} · ${r.checks.rawBytesReplay.detail}`,
                ]
              : []),
            `  repeat (${r.repeats}x):  ${r.checks.deterministicRepeat.passed ? 'PASS' : 'FAIL'} · ${r.checks.deterministicRepeat.detail}`,
            `  workspaceJSON: ${r.checks.workspaceJsonRoundtrip.passed ? 'PASS' : 'FAIL'} · ${r.checks.workspaceJsonRoundtrip.detail}`,
            `  gatingML 2.0:  ${r.checks.gatingMlRoundtrip.passed ? 'PASS' : 'FAIL'} · ${r.checks.gatingMlRoundtrip.detail}`,
          ];
          if (r.populations.length > 0) {
            lines.push('  populations:');
            for (const p of r.populations) {
              lines.push(`    - ${p.gateName} (${p.gateId}): ${p.count} (${p.pctParent.toFixed(2)}% parent, ${p.pctTotal.toFixed(2)}% total)`);
            }
          }
          return lines.join('\n');
        })
        .join('\n\n');
      emitOutput(
        parsed,
        {
          passed,
          workspace: parsed.workspacePath ? path.basename(parsed.workspacePath) : null,
          sampleCount: results.length,
          results,
        },
        human,
      );
      return passed ? EXIT_OK : EXIT_VERIFY_FAIL;
    }

    case 'schema': {
      const targetTool = positionals[0];
      const describeZod = (z: any): Record<string, unknown> => {
        if (!z || typeof z !== 'object' || !z._def) return { type: 'any' };
        const def = z._def;
        const typeName: string = def.typeName ?? '';
        if (typeName === 'ZodOptional' || typeName === 'ZodDefault') {
          return describeZod(def.innerType);
        }
        if (typeName === 'ZodNullable') {
          const inner = describeZod(def.innerType);
          return { ...inner, nullable: true };
        }
        if (typeName === 'ZodString') return { type: 'string' };
        if (typeName === 'ZodNumber') return { type: 'number' };
        if (typeName === 'ZodBoolean') return { type: 'boolean' };
        if (typeName === 'ZodEnum') return { type: 'string', enum: def.values };
        if (typeName === 'ZodLiteral') return { const: def.value };
        if (typeName === 'ZodArray') return { type: 'array', items: describeZod(def.type) };
        if (typeName === 'ZodRecord') return { type: 'object', additionalProperties: describeZod(def.valueType) };
        if (typeName === 'ZodUnion' || typeName === 'ZodDiscriminatedUnion') {
          const opts = Array.isArray(def.options) ? def.options : Array.from(def.options?.values?.() ?? []);
          return { oneOf: opts.map(describeZod) };
        }
        if (typeName === 'ZodObject') {
          const shape = typeof def.shape === 'function' ? def.shape() : def.shape ?? {};
          const properties: Record<string, unknown> = {};
          const required: string[] = [];
          for (const [k, v] of Object.entries<any>(shape)) {
            properties[k] = describeZod(v);
            const t = v?._def?.typeName;
            if (t !== 'ZodOptional' && t !== 'ZodDefault') required.push(k);
          }
          return {
            type: 'object',
            properties,
            ...(required.length > 0 ? { required } : {}),
          };
        }
        return { type: 'object' };
      };

      const workspaceToolSchemas: Record<string, { description: string; inputKeys: string[]; inputSchema: Record<string, unknown> }> = {
        list_files: {
          description: 'List cytometry files (.fcs, .lmd, .acs, .wsp, .flowcyto, .flowcyto.json) inside the workspace root.',
          inputKeys: ['dir', 'recursive'],
          inputSchema: {
            type: 'object',
            properties: {
              dir: { type: 'string' },
              recursive: { type: 'boolean' },
            },
          },
        },
        load_folder: {
          description: 'Load .fcs and .lmd files from a workspace directory into the active MCP session.',
          inputKeys: ['dir', 'recursive'],
          inputSchema: {
            type: 'object',
            properties: {
              dir: { type: 'string' },
              recursive: { type: 'boolean' },
            },
          },
        },
        load_workspace: {
          description: 'Load a .flowcyto.json or .flowcyto workspace file into the active MCP session.',
          inputKeys: ['filePath'],
          inputSchema: {
            type: 'object',
            properties: { filePath: { type: 'string' } },
            required: ['filePath'],
          },
        },
        save_workspace: {
          description: 'Atomically save the active MCP workspace to a .flowcyto.json or .flowcyto file.',
          inputKeys: ['filePath'],
          inputSchema: {
            type: 'object',
            properties: { filePath: { type: 'string' } },
            required: ['filePath'],
          },
        },
        notion_publish: {
          description: 'Publish or append a Notion ELN cytometry report with optional 512x512 PNG plots using $NOTION_TOKEN.',
          inputKeys: ['sampleId', 'title', 'parentPageId', 'databaseId', 'appendToPageId', 'baselineIds', 'treatmentIds', 'includePlots', 'includeDiagnostics', 'includeComparison', 'embedUrl', 'notes', 'tokenEnvVar'],
          inputSchema: {
            type: 'object',
            properties: {
              sampleId: { type: 'string' },
              title: { type: 'string' },
              parentPageId: { type: 'string' },
              databaseId: { type: 'string' },
              appendToPageId: { type: 'string' },
              baselineIds: { type: 'array', items: { type: 'string' } },
              treatmentIds: { type: 'array', items: { type: 'string' } },
              includePlots: { type: 'boolean' },
              includeDiagnostics: { type: 'boolean' },
              includeComparison: { type: 'boolean' },
              embedUrl: { type: 'string' },
              notes: { type: 'string' },
              tokenEnvVar: { type: 'string', enum: ['NOTION_TOKEN', 'FLOWCYTO_NOTION_TOKEN'] },
            },
          },
        },
      };

      const coreToolEntries = Object.fromEntries(
        CYTO_TOOL_NAMES.map((name: CytoToolName) => {
          const inputSchema = describeZod(CYTO_TOOLS[name].inputSchema);
          const inputKeys = Object.keys((inputSchema.properties as Record<string, unknown>) ?? {});
          return [
            name,
            {
              description: CYTO_TOOLS[name].description,
              inputKeys,
              inputSchema,
            },
          ];
        }),
      );
      const allSchemas: Record<string, { description: string; inputKeys: string[]; inputSchema: Record<string, unknown> }> = {
        ...coreToolEntries,
        ...workspaceToolSchemas,
      };
      const cliAliases: Record<string, string> = {
        analyze: 'analyze_study',
        compare: 'compare_samples',
        diagnose: 'diagnose_panel',
        'apply-template': 'apply_template',
        'cell-cycle': 'cell_cycle',
        'bead-assay': 'bead_assay',
        verify: 'verify_reproducibility',
        'cohort-dimred': 'cohort_highdim',
        'batch-norm': 'batch_normalize',
      };
      if (targetTool) {
        const resolvedName = allSchemas[targetTool]
          ? targetTool
          : cliAliases[targetTool] ?? targetTool.replace(/-/g, '_');
        if (!Object.prototype.hasOwnProperty.call(allSchemas, resolvedName)) {
          throw new CliError(
            `Unknown tool "${targetTool}". Available: ${Object.keys(allSchemas).join(', ')}`,
            EXIT_USAGE,
          );
        }
        const entry = { name: resolvedName, ...allSchemas[resolvedName] };
        emitOutput(parsed, entry, JSON.stringify(entry, null, 2));
        return EXIT_OK;
      }
      const payload = {
        version: CLI_VERSION,
        coreTools: coreToolEntries,
        workspaceTools: workspaceToolSchemas,
        cliCommands: [
          'inspect',
          'qc',
          'compensate',
          'unmix',
          'gate',
          'analyze',
          'compare',
          'diagnose',
          'notion',
          'schema',
          'apply-template',
          'stats',
          'dimred',
          'cohort-dimred',
          'batch-norm',
          'cell-cycle',
          'proliferation',
          'bead-assay',
          'plot',
          'convert',
          'migrate',
          'diff',
          'verify',
          'mcp',
          'git-init',
          'init-agent',
          'install-agent',
        ],
      };
      emitOutput(parsed, payload, JSON.stringify(payload, null, 2));
      return EXIT_OK;
    }

    case 'install-agent': {
      const targetArg = strFlag(flags, 'target') ?? 'all';
      const targets: AgentTarget[] =
        targetArg === 'all'
          ? [...ALL_AGENT_TARGETS]
          : targetArg
              .split(',')
              .map((t) => t.trim())
              .map((t) => {
                if (!t || !ALL_AGENT_TARGETS.includes(t as AgentTarget)) {
                  throw new CliError(
                    `Unknown --target "${t}". Valid: ${ALL_AGENT_TARGETS.join(', ')}, all`,
                    EXIT_USAGE,
                  );
                }
                return t as AgentTarget;
              });
      const results = installAgentConfigs({
        targets,
        dryRun: Boolean(flags['dry-run']),
        configDir: strFlag(flags, 'config-dir'),
        workspaceRoot: strFlag(flags, 'workspace-root'),
        mcpBin: strFlag(flags, 'mcp-bin'),
      });
      emitOutput(
        parsed,
        { dryRun: Boolean(flags['dry-run']), results },
        results
          .map(
            (r) =>
              `[${r.action}] ${r.target}: ${r.configPath}${r.backupPath ? ` (backup: ${r.backupPath})` : ''}${r.warning ? `\n  warning: ${r.warning}` : ''}`,
          )
          .join('\n'),
      );
      return EXIT_OK;
    }

    default:
      throw new CliError(`Unknown command "${command}". Run "flowcyto --help" for usage.`, EXIT_USAGE);
  }
}
