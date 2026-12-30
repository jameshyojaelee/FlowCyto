import { figure } from './layout';
import { csv, python, groupStats, batchExport, fcsExport, batchFcsExport } from './exports';
import * as c from '@flowcyto/cyto-core';
import { attach, eventKey, withClusters, restoreStudio, studioState } from './restore';
import { registerEvalContext, resolveEvalContext, type EvalContext } from './evalContext';
import * as d from '@flowcyto/cyto-data';
import type {
  FcsDataset as Data,
  GateNode as Gate,
  TransformSpec,
  CompensationMatrix,
  SpectralUnmixingModel,
} from '@flowcyto/cyto-core';

import {
  fixtures,
  snapshot,
  type View,
  type Study,
  type Sample,
  type SampleNameConfig,
  type Fixture,
} from '../store/model';
import {
  inferConditionFromText,
  isBaselineCondition,
  resolveSampleName,
} from '../store/sampleNaming';
export type { View, Study, Sample, SampleNameConfig, Fixture } from '../store/model';
export type { EvalContext } from './evalContext';
export const label = (s: string, isLocal = false) => {
  const base = s
    .split(/[\\/]/)
    .at(-1)!
    .replace(/\.(fcs|lmd)$/i, '');
  if (isLocal) return base || 'Untitled';
  return base.replace(/^PBMC_/, '').replaceAll('_', ' ').replace('Donor1', 'Donor 1');
};
function extractFmoTokens(sampleName: string): string[] {
  const stem = sampleName.replace(/\.(fcs|lmd)$/i, '');
  return stem
    .split(/[-_/\s]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !/^(fmo|ctrl|control|donor\d*|sample\d*|tube\d*)$/i.test(t));
}
function classifyRole(ds: Data, fileName?: string): Sample['role'] {
  const candidates = [fileName, ds.sampleName].filter((v): v is string => !!v?.trim());
  for (const name of candidates) {
    if (/(?:^|[\s._-])unstained(?:$|[\s._-])/i.test(name)) return 'unstained';
    if (/(?:^|[\s._-])fmo(?:$|[\s._-])/i.test(name)) return 'fmo';
    if (
      /^Spectral_Ref_/i.test(name) ||
      /^Compensation[\s_-]+Controls?/i.test(name) ||
      /^Reference[\s_-]+Group/i.test(name) ||
      (/^Comp_/i.test(name) && !/^Comp_(?:Group|Cohort|Patient|Donor|Sample)/i.test(name))
    ) {
      return 'single_stain';
    }
  }
  if (ds.keywords.$SRC && /^Single Stain Control/i.test(ds.keywords.$SRC)) {
    return 'single_stain';
  }
  return 'sample';
}
export function controls(raw: Data[], fileNames?: Map<Data, string>) {
  const singleStains: Record<string, Data> = {};
  const unstained = raw.find((x) => {
    const alt = fileNames?.get(x);
    return (
      /(?:^|[\s._-])unstained(?:$|[\s._-])/i.test(x.sampleName) ||
      (!!alt && /(?:^|[\s._-])unstained(?:$|[\s._-])/i.test(alt))
    );
  });
  for (const ds of raw) {
    const names = [fileNames?.get(ds), ds.sampleName].filter((v): v is string => !!v);
    let matched: string | undefined = ds.keywords.$SRC?.match(/^Single Stain Control (.+)/i)?.[1];
    if (!matched) {
      for (const s of names) {
        matched =
          s.match(/_Ref_(.+?)\.(?:fcs|lmd)$/i)?.[1] ??
          s.match(
            /^Compensation[\s_-]+Controls?[\s_-]+(.+?)(?:[\s_-]+Stained[\s_-]+Control)?(?:_\d+)?\.(?:fcs|lmd)$/i,
          )?.[1] ??
          s.match(/^Reference[\s_-]+Group[\s_-]+(.+?)\.(?:fcs|lmd)$/i)?.[1] ??
          (/^Comp_(?!Group|Cohort|Patient|Donor|Sample)/i.test(s)
            ? s.match(/^Comp_(.+?)\.(?:fcs|lmd)$/i)?.[1]
            : undefined);
        if (matched) break;
      }
    }
    if (matched) singleStains[matched.trim()] = ds;
  }
  return { singleStains, unstained };
}
function filterDatasetByMask(ds: Data, mask?: Uint8Array): Data {
  if (!mask) return ds;
  let kept = 0;
  for (let i = 0; i < ds.eventCount; i++) if (mask[i]) kept++;
  if (kept === ds.eventCount) return ds;
  const columns = ds.columns.map((col) => {
    const out = new Float32Array(kept);
    let k = 0;
    for (let i = 0; i < ds.eventCount; i++) {
      if (mask[i]) out[k++] = col[i];
    }
    return out;
  });
  return { ...ds, eventCount: kept, columns };
}
function studyFileNames(samples: readonly Sample[]): Map<Data, string> {
  const map = new Map<Data, string>();
  for (const s of samples) {
    if (s.fileName) map.set(s.raw, s.fileName);
  }
  return map;
}
function spectral(
  raw: Data[],
  method: 'ols' | 'wls' | 'nnls',
  af: boolean,
  fileNames?: Map<Data, string>,
  preferredDetectors?: readonly string[],
) {
  const detectors =
    preferredDetectors &&
    preferredDetectors.length > 0 &&
    preferredDetectors.every((det) => c.resolveChannelIndex(raw[0], det) >= 0)
      ? [...preferredDetectors]
      : raw[0].channels.filter((x) => !x.isScatterOrTime).map((x) => x.name);
  return c.extractSpectralSignatures({
    ...controls(raw, fileNames),
    detectors,
    method,
    includeAutofluorescence: af,
  });
}

function toggleModelAutofluorescence(
  model: SpectralUnmixingModel,
  af: boolean,
  solver: 'ols' | 'wls' | 'nnls',
): SpectralUnmixingModel {
  const afIndices: number[] = [];
  const fluorIndices: number[] = [];
  const fluorSet = model.fluorophores?.length ? new Set(model.fluorophores) : undefined;
  for (let j = 0; j < model.endmembers.length; j++) {
    const name = model.endmembers[j];
    const isAf = fluorSet ? !fluorSet.has(name) : c.isAutofluorescenceName(name);
    if (isAf) afIndices.push(j);
    else fluorIndices.push(j);
  }

  if (!af) {
    if (afIndices.length === 0) {
      return { ...model, method: solver, includeAutofluorescence: false };
    }
    if (fluorIndices.length === 0) {
      throw Error('Cannot disable Autofluorescence: no fluorophore endmembers remain.');
    }
    const savedAfSigs =
      model.autofluorescenceSignatures?.length
        ? model.autofluorescenceSignatures
        : afIndices.map((j) => model.signatures.map((row) => row[j]));
    const endmembers = fluorIndices.map((j) => model.endmembers[j]);
    const signatures = model.signatures.map((row) => fluorIndices.map((j) => row[j]));
    return {
      ...model,
      endmembers,
      fluorophores: [...endmembers],
      signatures,
      includeAutofluorescence: false,
      autofluorescenceSignature: model.autofluorescenceSignature ?? savedAfSigs[0],
      autofluorescenceSignatures: savedAfSigs,
      method: solver,
      conditionNumber: c.matrixConditionNumber(signatures),
    };
  }

  if (afIndices.length > 0) {
    return { ...model, method: solver, includeAutofluorescence: true };
  }

  const candidateAfSigs =
    model.autofluorescenceSignatures?.length
      ? model.autofluorescenceSignatures
      : model.autofluorescenceSignature
        ? [model.autofluorescenceSignature]
        : [];
  const validAfSigs = candidateAfSigs.filter((sig) => sig.length === model.detectors.length);
  if (validAfSigs.length === 0) {
    throw Error(
      'Autofluorescence extraction requires single-stain + unstained controls or an embedded Autofluorescence signature.',
    );
  }
  const afNames =
    validAfSigs.length === 1
      ? ['Autofluorescence']
      : validAfSigs.map((_, i) => `Autofluorescence-${i + 1}`);
  const endmembers = [...model.endmembers, ...afNames];
  const signatures = model.signatures.map((row, dIdx) => [
    ...row,
    ...validAfSigs.map((sig) => sig[dIdx]),
  ]);
  return {
    ...model,
    endmembers,
    fluorophores: [...model.endmembers],
    signatures,
    includeAutofluorescence: true,
    autofluorescenceSignature: validAfSigs[0],
    autofluorescenceSignatures: validAfSigs,
    method: solver,
    conditionNumber: c.matrixConditionNumber(signatures),
  };
}

function attachDefaultGateTransforms(
  gates: readonly Gate[],
  transforms: Record<string, TransformSpec>,
): Gate[] {
  return gates.map((g) => {
    if (g.type === 'boolean') return g;
    if (g.type === 'range') {
      const clean = c.sanitizeLegacyGateNode(g);
      const xTransform = clean.xTransform ?? transforms[clean.xChannel];
      return xTransform ? { ...clean, xTransform } : clean;
    }
    return {
      ...g,
      xTransform: g.xTransform ?? transforms[g.xChannel],
      yTransform: g.yTransform ?? transforms[g.yChannel],
    };
  });
}

function canApplyCompensation(ds: Data, comp: CompensationMatrix): boolean {
  return comp.channels.every((ch) => c.resolveChannelIndex(ds, ch) >= 0);
}
function calculate(
  raw: Data[],
  fixture: Study['fixture'],
  comp?: CompensationMatrix,
  model?: SpectralUnmixingModel,
  workspace = c.createEmptyWorkspace(fixture === 'local' ? 'Local Workspace' : fixtures[fixture]),
  skipStarter = false,
  fileNames?: Map<Data, string>,
  sampleNaming?: SampleNameConfig,
  options?: {
    strictPanel?: boolean;
    warnings?: string[];
    filePaths?: Map<Data, string>;
    resolvePerSample?: boolean;
  },
) {
  const study: Study = { fixture, comp, model, samples: [], workspace, sampleNaming };
  let starter: Gate[] = [];
  const strictPanel = !!options?.strictPanel;
  const shouldResolvePerSample =
    Boolean(options?.resolvePerSample) &&
    fixture === 'local' &&
    (workspace.samples.length > 0 ||
      Boolean(workspace.sampleGates && Object.keys(workspace.sampleGates).length > 0) ||
      Boolean(workspace.sampleTransforms && Object.keys(workspace.sampleTransforms).length > 0));
  study.samples = raw.map((ds, i) => {
    const fileName = fileNames?.get(ds);
    const filePath = options?.filePaths?.get(ds);
    const displayLabel = fileName || ds.sampleName || `Sample ${i + 1}`;
    const resolved = shouldResolvePerSample
      ? c.resolveWorkspaceSampleGates(workspace, ds, fileName ?? ds.sampleName)
      : undefined;
    const sampleModel =
      resolved?.sampleRef?.unmixingId
        ? (workspace.unmixingModels.find((m) => m.id === resolved.sampleRef!.unmixingId) ?? model)
        : model;
    const sampleComp =
      !sampleModel && resolved?.sampleRef?.compensationId
        ? (workspace.compensationMatrices.find((m) => m.id === resolved.sampleRef!.compensationId) ?? comp)
        : comp;

    let unmix: ReturnType<typeof c.unmixSpectral> | undefined;
    let data = ds;
    if (sampleModel) {
      if (strictPanel) {
        unmix = c.unmixSpectral(ds, sampleModel);
        data = unmix.dataset;
      } else {
        try {
          unmix = c.unmixSpectral(ds, sampleModel);
          data = unmix.dataset;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          options?.warnings?.push(`Skipped spectral unmixing for "${displayLabel}" (${msg}).`);
        }
      }
    } else if (sampleComp) {
      if (strictPanel) {
        data = c.applyCompensation(ds, sampleComp);
      } else if (canApplyCompensation(ds, sampleComp)) {
        try {
          data = c.applyCompensation(ds, sampleComp);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          options?.warnings?.push(`Skipped compensation for "${displayLabel}" (${msg}).`);
        }
      } else {
        options?.warnings?.push(
          `Skipped compensation for "${displayLabel}" (panel channels do not match compensation matrix).`,
        );
      }
    }
    const evalCtx: EvalContext = {
      compensationMatrices: workspace.compensationMatrices.length
        ? workspace.compensationMatrices
        : sampleComp
          ? [sampleComp]
          : undefined,
      unmixingModels: workspace.unmixingModels.length
        ? workspace.unmixingModels
        : sampleModel
          ? [sampleModel]
          : undefined,
      uncompensatedDataset: ds,
    };
    registerEvalContext(data, evalCtx);
    const role = resolved?.sampleRef?.role ?? classifyRole(ds, fileName);
    if (!i && !skipStarter && fixture !== 'local' && !workspace.gates.length) {
      starter = c.proposeGatingStrategy(data).map((p) => p.gate);
      if (fixture === 'pbmc') {
        const names: Record<string, string> = {
          ai_cells: 'Cells',
          ai_live: 'Live',
          ai_t_cells: 'T Cells',
          ai_cd4_t: 'CD4+',
          ai_cd8_t: 'CD8+',
          ai_b_cells: 'B Cells',
          ai_nk_cells: 'NK Cells',
          ai_cd4_naive: 'Naive · Q2',
          ai_cd4_cm: 'CD4 Memory · Q1',
          ai_cd4_em: 'Effector · Q4',
          ai_cd4_temra: 'TEMRA · Q3',
          ai_monocytes: 'Monocytes',
        };
        starter = starter.map((g) => ({ ...g, name: names[g.id] ?? g.name }));
      }
    }
    const sampleTransforms = resolved?.transforms ?? workspace.transforms;
    let gates = resolved
      ? attachDefaultGateTransforms(resolved.gates, sampleTransforms)
      : fixture === 'local' || workspace.gates.length
        ? workspace.gates
        : starter;
    if (gates.length && fixture === 'local') {
      if (strictPanel) {
        evaluate(data, gates, undefined, sampleTransforms, evalCtx);
      } else {
        try {
          evaluate(data, gates, undefined, sampleTransforms, evalCtx);
        } catch {
          gates = [];
          options?.warnings?.push(`Skipped workspace gates for "${displayLabel}" (incompatible channels).`);
        }
      }
    }
    return {
      raw: ds,
      data,
      fileName,
      filePath,
      eventKey: fixture === 'local' ? eventKey(ds) : undefined,
      residual: unmix?.meanRmsResidual,
      role,
      name: resolveSampleName({ raw: ds, fileName }, sampleNaming, fixture === 'local'),
      qc: c.runTimeSeriesQc(ds),
      gates,
      compensationId: sampleComp?.id,
      unmixingId: sampleModel?.id,
      ...(resolved && resolved.transforms !== workspace.transforms
        ? { transforms: resolved.transforms }
        : {}),
    };
  });
  return study;
}
function fixture(name: Fixture, restore?: Pick<Study, 'comp' | 'model'>) {
  const generate = {
    pbmc: d.generatePbmcStarterBundle,
    spectral: d.generateSpectralAuroraBundle,
    cytof: d.generateCytofFixture,
    cycle: d.generateCellCycleAndProliferationFixture,
    beads: d.generateMultiplexBeadFixture,
  };
  const raw = Object.values(generate[name]().files).map((x) => c.parseFcs(x));
  if (restore) return calculate(raw, name, restore.comp, restore.model);
  return calculate(
    raw,
    name,
    raw[0].spillover ? c.buildCompensationMatrix(raw[0].spillover) : undefined,
    name === 'spectral' ? spectral(raw, 'ols', true) : undefined,
  );
}
function correct(
  study: Study,
  action:
    | 'auto'
    | 'raw'
    | CompensationMatrix
    | SpectralUnmixingModel
    | { af: boolean; solver: 'ols' | 'wls' | 'nnls' },
) {
  const raw = study.samples.map((s) => s.raw);
  const oldFileNames = studyFileNames(study.samples);
  let comp = study.comp,
    model = study.model;
  if (action === 'raw') {
    comp = undefined;
    model = undefined;
  } else if (action === 'auto') {
    if (model) model = spectral(raw, model.method, model.includeAutofluorescence, oldFileNames, model.detectors);
    else comp = c.computeSpilloverFromControls({ ...controls(raw, oldFileNames), channels: comp?.channels });
  } else if ('af' in action) {
    const ctrl = controls(raw, oldFileNames);
    if (Object.keys(ctrl.singleStains).length > 0) {
      model = spectral(raw, action.solver, action.af, oldFileNames, model?.detectors);
    } else if (model) {
      model = toggleModelAutofluorescence(model, action.af, action.solver);
    } else {
      model = spectral(raw, action.solver, action.af, oldFileNames);
    }
    comp = undefined;
  } else if ('signatures' in action) {
    model = { ...action, conditionNumber: c.matrixConditionNumber(action.signatures) };
    comp = undefined;
  } else {
    const built = c.buildCompensationMatrix({ channels: action.channels, matrix: action.spillover }, action.id, action.name);
    if (action.fluorochromeToDetector) built.fluorochromeToDetector = { ...action.fluorochromeToDetector };
    comp = built;
    model = undefined;
  }
  if (comp)
    comp.ssm = c.computeSpilloverSpreadingMatrix(
      Object.keys(controls(raw, oldFileNames).singleStains).length
        ? controls(raw, oldFileNames).singleStains
        : raw[0],
      comp,
    );
  const nextWorkspace: c.FlowCytoWorkspace = {
    ...study.workspace,
    compensationMatrices: comp
      ? [comp, ...study.workspace.compensationMatrices.filter((m) => m.id !== comp!.id)]
      : study.workspace.compensationMatrices,
    unmixingModels: model
      ? [model, ...study.workspace.unmixingModels.filter((m) => m.id !== model!.id)]
      : study.workspace.unmixingModels,
  };
  const next = calculate(
    raw,
    study.fixture,
    comp,
    model,
    {
      ...nextWorkspace,
      gates: [],
    },
    true,
    oldFileNames,
    study.sampleNaming,
    { strictPanel: true, resolvePerSample: false },
  );
  next.samples.forEach((s, i) => {
    const old = study.samples[i];
    let sampleData = s.data;
    let nextCytoNorm = action === 'raw' ? undefined : old.cytoNorm;
    if (nextCytoNorm && nextWorkspace.batchNormModels?.length) {
      const entry =
        nextWorkspace.batchNormModels.find((m) => m.id === nextCytoNorm!.modelId) ??
        nextWorkspace.batchNormModels.find((m) =>
          m.model.batches.some((b) => b.batchId === nextCytoNorm!.batchId),
        );
      if (entry) {
        try {
          sampleData = c.applyCytoNorm(sampleData, nextCytoNorm.batchId, entry.model).dataset;
        } catch {
          nextCytoNorm = undefined;
        }
      } else {
        nextCytoNorm = undefined;
      }
    }
    const evalCtx: EvalContext = {
      compensationMatrices: nextWorkspace.compensationMatrices,
      unmixingModels: nextWorkspace.unmixingModels,
      uncompensatedDataset: s.raw,
    };
    registerEvalContext(sampleData, evalCtx);
    const rebuilt = attach(
      {
        ...s,
        data: sampleData,
        gates: old.gates,
        eventKey: old.eventKey ?? s.eventKey,
        role: old.role,
        fileName: old.fileName,
        filePath: old.filePath,
        customName: old.customName,
        name: old.name,
        cytoNorm: nextCytoNorm,
        transforms: old.transforms,
      },
      old.derived,
    );
    registerEvalContext(rebuilt.data, evalCtx);
    evaluate(rebuilt.data, rebuilt.gates, undefined, rebuilt.transforms ?? nextWorkspace.transforms, evalCtx);
    next.samples[i] = rebuilt;
  });
  return {
    ...next,
    sampleNaming: study.sampleNaming,
    workspace: nextWorkspace,
    layout: study.layout,
    views: study.views,
    removedEventKeys: study.removedEventKeys,
  };
}
type Upload = { name: string; bytes: Uint8Array; path?: string };
const SUPPORTED_EXT = /\.(fcs|lmd|acs|wsp|xit|xitm|xitc|xml|csv|tsv|mtx|json|flowcyto)$/i;
function ensureSampleName(ds: Data, fileName: string): Data {
  const base = fileName.split(/[\\/]/).at(-1) || 'Untitled.fcs';
  if (ds.sampleName && ds.sampleName.trim().length > 0 && ds.sampleName !== 'Untitled.fcs') return ds;
  return {
    ...ds,
    sampleName: base,
    keywords: { ...ds.keywords, $FIL: ds.keywords.$FIL?.trim() || base },
  };
}
function workspaceFormatPriority(fileName: string): number {
  if (/\.(flowcyto\.json|flowcyto|json)$/i.test(fileName)) return 3;
  if (/\.(wsp|xit|xitm|xitc)$/i.test(fileName)) return 2;
  if (/\.xml$/i.test(fileName)) return 1;
  return 0;
}
function isMacOsArchiveJunk(entryPath: string): boolean {
  const base = entryPath.split('/').pop() ?? entryPath;
  return /(?:^|\/)__MACOSX\//.test(entryPath) || base.startsWith('._') || base === '.DS_Store';
}
function disambiguateFileNames(
  raw: Data[],
  fileNames: Map<Data, string>,
  entryPaths: Map<Data, string>,
) {
  const groups = new Map<string, Data[]>();
  for (const ds of raw) {
    const name = fileNames.get(ds);
    if (!name) continue;
    const key = name.toLowerCase();
    const list = groups.get(key) ?? [];
    list.push(ds);
    groups.set(key, list);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const used = new Set<string>();
    for (let i = 0; i < group.length; i++) {
      const ds = group[i];
      const base = fileNames.get(ds)!;
      const fullPath = entryPaths.get(ds) ?? '';
      const segments = fullPath.split(/[\\/]/).filter(Boolean);
      const dirSegments = segments.slice(0, -1);
      let candidate = '';
      for (let depth = 1; depth <= dirSegments.length; depth++) {
        const prefix = dirSegments.slice(-depth).join(' - ');
        const tryName = `${prefix} - ${base}`;
        if (!used.has(tryName.toLowerCase())) {
          candidate = tryName;
          break;
        }
      }
      if (!candidate) {
        const extMatch = base.match(/\.(fcs|lmd)$/i);
        const ext = extMatch ? extMatch[0] : '';
        const stem = ext ? base.slice(0, -ext.length) : base;
        let idx = i + 1;
        do {
          candidate = `${stem} #${idx}${ext}`;
          idx++;
        } while (used.has(candidate.toLowerCase()));
      }
      used.add(candidate.toLowerCase());
      fileNames.set(ds, candidate);
    }
  }
}
function migrate(
  files: Upload[],
  study: Study,
  current: number,
  sourceType?: c.MigrationSourceType,
  mode: 'replace' | 'append' = 'replace',
) {
  const raw: Data[] = [];
  const fileNames = new Map<Data, string>();
  const filePaths = new Map<Data, string>();
  const entryPaths = new Map<Data, string>();
  const warnings: string[] = [];
  const failedFiles: Array<{ name: string; reason: string }> = [];
  let workspace: c.FlowCytoWorkspace | undefined;
  let workspaceFileName = '';
  let workspacePriority = -1;

  function mergeWorkspaceCandidate(candidate: c.FlowCytoWorkspace, fileName: string) {
    const priority = workspaceFormatPriority(fileName);
    const fillMissing = (
      primary: c.FlowCytoWorkspace,
      fallback: c.FlowCytoWorkspace,
    ): c.FlowCytoWorkspace => {
      let merged = primary;
      if (!merged.compensationMatrices.length && fallback.compensationMatrices.length) {
        merged = { ...merged, compensationMatrices: fallback.compensationMatrices };
      }
      if (!merged.unmixingModels.length && fallback.unmixingModels.length) {
        merged = { ...merged, unmixingModels: fallback.unmixingModels };
      }
      if (!merged.gates.length && fallback.gates.length) {
        merged = { ...merged, gates: fallback.gates };
      }
      if (
        (!merged.sampleGates || !Object.keys(merged.sampleGates).length) &&
        fallback.sampleGates &&
        Object.keys(fallback.sampleGates).length
      ) {
        merged = { ...merged, sampleGates: fallback.sampleGates };
      }
      if (
        (!merged.sampleTransforms || !Object.keys(merged.sampleTransforms).length) &&
        fallback.sampleTransforms &&
        Object.keys(fallback.sampleTransforms).length
      ) {
        merged = { ...merged, sampleTransforms: fallback.sampleTransforms };
      }
      if (!Object.keys(merged.transforms).length && Object.keys(fallback.transforms).length) {
        merged = { ...merged, transforms: fallback.transforms };
      }
      if (!merged.batchNormModels?.length && fallback.batchNormModels?.length) {
        merged = { ...merged, batchNormModels: fallback.batchNormModels };
      }
      if (!merged.sampleMetadata?.length && fallback.sampleMetadata?.length) {
        merged = { ...merged, sampleMetadata: fallback.sampleMetadata };
      }
      if (!merged.flowSomCodebooks?.length && fallback.flowSomCodebooks?.length) {
        merged = { ...merged, flowSomCodebooks: fallback.flowSomCodebooks };
      }
      return merged;
    };
    if (!workspace || priority > workspacePriority) {
      workspace = workspace ? fillMissing(candidate, workspace) : candidate;
      workspaceFileName = fileName;
      workspacePriority = priority;
      return;
    }
    // Lower or equal priority: never overwrite higher-priority workspace/matrices; only fill missing parts
    workspace = fillMissing(workspace, candidate);
  }

  function read({ name, bytes, path }: Upload, inAcs = false) {
    const baseName = name.split(/[\\/]/).at(-1) || name;
    if (!sourceType && !SUPPORTED_EXT.test(baseName)) {
      throw Error(
        `Unsupported file "${baseName}". Supported formats: .fcs, .lmd, .acs, .flowcyto, .flowcyto.json, .wsp, .xit, .xml, .csv, .tsv, .mtx.`,
      );
    }
    try {
      if (/\.fcs$/i.test(baseName)) {
        const parsed = c.parseFcs(bytes);
        const list = [parsed, ...(parsed.extraDatasets ?? [])].map((ds) => ensureSampleName(ds, baseName));
        const stem = baseName.replace(/\.fcs$/i, '');
        list.forEach((ds, idx) => {
          if (!ds.eventCount || !ds.channels.length) {
            failedFiles.push({ name: baseName, reason: '0 events or no channels' });
          } else {
            fileNames.set(ds, list.length === 1 ? baseName : `${stem} #${idx + 1}.fcs`);
            if (path) filePaths.set(ds, path);
            if (inAcs || name !== baseName) entryPaths.set(ds, name);
            raw.push(ds);
          }
        });
      } else if (/\.lmd$/i.test(baseName)) {
        const archive = c.parseLmd(bytes);
        // Load primary FCS 3.0+ dataset; skip Beckman's shifted legacy FCS 2.0 compatibility copy by default.
        const extras = archive.datasets.filter((ds, i) => {
          if (i === archive.primaryIndex) return false;
          if (archive.primary.version !== 'FCS2.0' && ds.version === 'FCS2.0') return false;
          return true;
        });
        const list = [archive.primary, ...extras].map((ds) => ensureSampleName(ds, baseName));
        const stem = baseName.replace(/\.lmd$/i, '');
        list.forEach((ds, idx) => {
          if (!ds.eventCount || !ds.channels.length) {
            failedFiles.push({ name: baseName, reason: '0 events or no channels' });
          } else {
            fileNames.set(ds, idx === 0 ? baseName : `${stem} #${idx + 1}.lmd`);
            if (path) filePaths.set(ds, path);
            if (inAcs || name !== baseName) entryPaths.set(ds, name);
            raw.push(ds);
          }
        });
      } else if (/\.acs$/i.test(baseName)) {
        const archive = c.parseAcs(bytes);
        const acsFcsSet = new Set(c.listAcsFcsKeys(archive));
        for (const [entryPath, content] of Object.entries(archive.files)) {
          const entryBase = entryPath.split('/').pop() ?? entryPath;
          if (isMacOsArchiveJunk(entryPath)) continue;
          if (acsFcsSet.has(entryPath)) {
            const nameWithExt = /\.fcs$/i.test(entryBase) ? entryPath : `${entryPath}.fcs`;
            read({ name: nameWithExt, bytes: content }, true);
          } else if (
            /\.(lmd|wsp|xit|xitm|xitc|flowcyto\.json|flowcyto|xml)$/i.test(entryPath) &&
            !/toc\d*\.xml$/i.test(entryBase)
          ) {
            read({ name: entryPath, bytes: content }, true);
          }
        }
      } else if (/\.(xit|xitm|xitc)$/i.test(baseName) || sourceType === 'xit' || c.isXitBytes(bytes)) {
        const report = c.migrateWorkspace({
          sourceType: 'xit',
          fileName: baseName,
          content: '',
          contentBytes: bytes,
        });
        warnings.push(...report.warnings);
        mergeWorkspaceCandidate(report.workspace, baseName);
      } else {
        const content = new TextDecoder().decode(bytes);
        if (/\.(json|flowcyto)$/i.test(baseName)) {
          try {
            const parsedWs = c.parseWorkspaceJson(content);
            mergeWorkspaceCandidate(parsedWs, baseName);
          } catch {
            throw Error(`"${baseName}" is not a valid FlowCyto workspace file.`);
          }
        } else {
          const report = c.migrateWorkspace({
            sourceType: sourceType === 'fcs-express' && !content.trim().startsWith('<') ? 'matrix' : sourceType,
            fileName: baseName,
            content,
          });
          warnings.push(...report.warnings);
          mergeWorkspaceCandidate(report.workspace, baseName);
        }
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/\.(fcs|lmd)$/i.test(baseName) && (files.length > 1 || inAcs)) {
        failedFiles.push({ name: baseName, reason: msg });
      } else if (inAcs && /\.xml$/i.test(baseName)) {
        warnings.push(`Skipped non-gating XML "${baseName}" inside archive (${msg}).`);
      } else {
        throw Error(msg.includes(baseName) ? msg : `Could not read "${baseName}": ${msg}`);
      }
    }
  }
  files.forEach((f) => read(f, false));
  disambiguateFileNames(raw, fileNames, entryPaths);
  if (failedFiles.length) {
    if (!raw.length && !workspace) {
      const details = failedFiles.map((f) => `"${f.name}" (${f.reason})`).join('; ');
      throw Error(`Could not import: ${details}`);
    }
    warnings.push(
      `Skipped ${failedFiles.length} file${failedFiles.length === 1 ? '' : 's'}: ` +
        failedFiles.map((f) => `${f.name} (${f.reason})`).join(', '),
    );
  }
  if (!raw.length && !workspace) throw Error('No supported data in this archive.');
  const nonEventCount = files.filter((f) => !/\.(fcs|lmd)$/i.test(f.name)).length;
  if (mode === 'append') {
    if (study.fixture !== 'local' || study.samples.length === 0) {
      throw Error('Start a local workspace first before appending samples.');
    }
    if (nonEventCount > 0 || workspace || !raw.length) {
      throw Error(
        'Add Samples only accepts .fcs or .lmd event files. Switch to "Start New Workspace" to open a FlowJo .wsp, Gating-ML, or saved workspace file.',
      );
    }
  }
  if (workspace) {
    // Migration reports may contain a placeholder identity inverse; skip singular/invalid matrices cleanly.
    const validMatrices: CompensationMatrix[] = [];
    for (const m of workspace.compensationMatrices) {
      try {
        const rebuilt = c.buildCompensationMatrix({ channels: m.channels, matrix: m.spillover }, m.id, m.name);
        if (m.fluorochromeToDetector) rebuilt.fluorochromeToDetector = { ...m.fluorochromeToDetector };
        if (m.ssm) rebuilt.ssm = m.ssm;
        validMatrices.push(rebuilt);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        warnings.push(`Skipped invalid compensation matrix "${m.name || m.id}": ${msg}`);
      }
    }
    workspace.compensationMatrices = validMatrices;
    const saved = studioState(workspace);
    if (saved) {
      const comp =
        saved.activeCompId === null
          ? undefined
          : saved.activeCompId
            ? workspace.compensationMatrices.find((m) => m.id === saved.activeCompId)
            : saved.disabledComp
              ? undefined
              : workspace.compensationMatrices[0];
      const model =
        saved.activeModelId === null
          ? undefined
          : saved.activeModelId
            ? workspace.unmixingModels.find((m) => m.id === saved.activeModelId)
            : workspace.unmixingModels[0];
      if (!raw.length && saved.fixture === 'local' && study.fixture !== 'local') {
        throw Error(
          `To reopen "${workspaceFileName || 'this local workspace'}", select the .flowcyto.json file together with its original .fcs files.`,
        );
      }
      const existingFileNames = new Map<Data, string>();
      const existingFilePaths = new Map<Data, string>();
      for (const s of study.samples) {
        if (s.fileName) existingFileNames.set(s.raw, s.fileName);
        if (s.filePath) existingFilePaths.set(s.raw, s.filePath);
      }
      const base =
        !raw.length && saved.fixture !== 'local'
          ? fixture(saved.fixture, { comp, model })
          : calculate(
              raw.length ? raw : study.samples.map((s) => s.raw),
              'local',
              comp,
              model,
              workspace,
              false,
              raw.length ? fileNames : existingFileNames,
              undefined,
              { warnings, filePaths: raw.length ? filePaths : existingFilePaths, resolvePerSample: false },
            );
      return { study: restoreStudio(base, workspace, saved, warnings), warnings, current: saved.index };
    }
    workspace.gates = attachDefaultGateTransforms(workspace.gates, workspace.transforms);
  }
  if (!raw.length) {
    const s = study.samples[current];
    if (!s) {
      throw Error(
        `Select "${workspaceFileName || 'your workspace file'}" together with its .fcs files (Shift/Cmd-click all files at once).`,
      );
    }
    try {
      const correction = workspace?.unmixingModels[0] ?? workspace?.compensationMatrices[0];
      const next = correction ? correct(study, correction) : { ...study, samples: [...study.samples] };
      const resolvedSample = workspace
        ? c.resolveWorkspaceSampleGates(workspace, s.raw, s.fileName ?? s.raw.sampleName)
        : undefined;
      const sampleGatesToApply = resolvedSample
        ? attachDefaultGateTransforms(resolvedSample.gates, resolvedSample.transforms)
        : (workspace?.gates ?? []);
      const sampleTx = resolvedSample?.transforms ?? workspace?.transforms;
      if (sampleGatesToApply.length) {
        const evalCtx: EvalContext = {
          compensationMatrices: workspace?.compensationMatrices,
          unmixingModels: workspace?.unmixingModels,
          uncompensatedDataset: next.samples[current].raw,
        };
        registerEvalContext(next.samples[current].data, evalCtx);
        evaluate(next.samples[current].data, sampleGatesToApply, undefined, sampleTx, evalCtx);
        next.samples[current] = {
          ...next.samples[current],
          gates: sampleGatesToApply,
          ...(resolvedSample && resolvedSample.transforms !== workspace?.transforms
            ? { transforms: resolvedSample.transforms }
            : {}),
        };
      }
      if (!sampleGatesToApply.length && !correction)
        throw Error('No compatible gates or matrices found. Include the original FCS files.');
      warnings.unshift(
        study.fixture !== 'local'
          ? `Applied metadata to demo sample ${s.name}. To use your own data, select .wsp/.matrix together with your .fcs files.`
          : 'Applied metadata to ' + s.name,
      );
      return { study: { ...next, workspace: workspace! }, warnings, current };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const xitFcsList =
        /\.(xit|xitm|xitc)$/i.test(workspaceFileName) && workspace?.samples.length
          ? ` Expected companion .fcs files: ${workspace.samples.slice(0, 6).map((x) => x.filePath).join(', ')}${workspace.samples.length > 6 ? `, +${workspace.samples.length - 6} more` : ''}.`
          : '';
      throw Error(
        `Could not apply "${workspaceFileName || 'workspace'}" to ${s.name} (${msg}). Select it together with its matching .fcs files.${xitFcsList}`,
      );
    }
  }
  if (mode === 'append' && !workspace && study.samples.length > 0 && study.fixture === 'local') {
    const activeGates = study.samples[current]?.gates ?? [];
    const comp = study.comp;
    const model = study.model;
    const baseSamples = study.samples;
    let loaded: Study;
    try {
      loaded = calculate(
        raw,
        'local',
        comp,
        model,
        {
          ...study.workspace,
          gates: [],
        },
        false,
        fileNames,
        study.sampleNaming,
        { strictPanel: true, filePaths },
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (comp || model) {
        throw Error(
          `Cannot append incompatible panel to a ${model ? 'spectrally unmixed' : 'compensated'} workspace (${msg}). Existing samples, compensation, and gates were kept unchanged — use "Start New Workspace" to open this file separately.`,
        );
      }
      warnings.push('Added as raw events (panel channels differ from existing samples).');
      loaded = calculate(
        raw,
        'local',
        undefined,
        undefined,
        {
          ...study.workspace,
          gates: [],
        },
        false,
        fileNames,
        study.sampleNaming,
        { filePaths },
      );
    }
    const appended = loaded.samples.map((s) => {
      if (!activeGates.length) return s;
      try {
        evaluate(s.data, activeGates, undefined, study.workspace.transforms, {
          compensationMatrices: study.workspace.compensationMatrices,
          unmixingModels: study.workspace.unmixingModels,
          uncompensatedDataset: s.raw,
        });
        return { ...s, gates: activeGates };
      } catch {
        return { ...s, gates: [] };
      }
    });
    const nextStudy: Study = {
      ...study,
      fixture: 'local',
      comp,
      model,
      samples: [...baseSamples, ...appended],
    };
    if (!warnings.length) {
      warnings.push(
        'Added ' + appended.length + ' sample' + (appended.length === 1 ? '' : 's') + ' to workspace',
      );
    }
    return { study: nextStudy, warnings, current: baseSamples.length };
  }
  if (mode === 'append' && !workspace && study.fixture !== 'local') {
    warnings.push('Started a new local workspace (local files are kept separate from built-in demos).');
  }
  const embeddedSpectralModel =
    !workspace?.compensationMatrices.length && !workspace?.unmixingModels.length
      ? raw.find((x) => x.spectralModel)?.spectralModel
      : undefined;
  const effectiveWorkspace = embeddedSpectralModel
    ? {
        ...(workspace ?? c.createEmptyWorkspace('Local Workspace')),
        unmixingModels: [embeddedSpectralModel],
      }
    : workspace;
  const loaded = calculate(
    raw,
    'local',
    effectiveWorkspace?.compensationMatrices[0],
    effectiveWorkspace?.unmixingModels[0],
    effectiveWorkspace,
    false,
    fileNames,
    undefined,
    { warnings, filePaths, resolvePerSample: true },
  );
  if (embeddedSpectralModel && loaded.model) {
    warnings.push(
      `Applied embedded spectral unmixing model (${embeddedSpectralModel.endmembers.length} endmembers x ${embeddedSpectralModel.detectors.length} detectors).`,
    );
  } else if (!loaded.comp && !loaded.model && raw.some((x) => x.spillover)) {
    const hasInvertibleSpill = raw.some((x) => {
      if (!x.spillover) return false;
      try {
        c.buildCompensationMatrix(x.spillover);
        return true;
      } catch {
        return false;
      }
    });
    warnings.push(
      hasInvertibleSpill
        ? 'Raw events. Review embedded spillover in Compensation.'
        : 'Raw events. Embedded spillover matrix is singular and cannot be inverted.',
    );
  }
  return { study: loaded, warnings, current: 0 };
}

// Evaluate display-space plots against cached transformed columns during pointer drags.
const cache = new WeakMap<Data, Map<string, Float32Array>>();

function parseFratioPlotSpec(channelName: string): {
  numerator: string;
  denominator: string;
  A: number;
  B: number;
  C: number;
  boundMin?: number;
  boundMax?: number;
} | null {
  const trimmed = channelName.trim();
  if (!trimmed.startsWith('fratio(') || !trimmed.endsWith(')')) return null;
  const parts = trimmed.slice(7, -1).split(',');
  if (parts.length !== 5 && parts.length !== 7) return null;
  const decode = (tok: string) => tok.replace(/%2C/gi, ',').replace(/%25/g, '%');
  const numerator = decode(parts[0].trim());
  const denominator = decode(parts[1].trim());
  const A = Number.parseFloat(parts[2]);
  const B = Number.parseFloat(parts[3]);
  const C = Number.parseFloat(parts[4]);
  if (!numerator || !denominator || !Number.isFinite(A) || !Number.isFinite(B) || !Number.isFinite(C)) {
    return null;
  }
  let boundMin: number | undefined;
  let boundMax: number | undefined;
  if (parts.length === 7) {
    const minStr = parts[5].trim();
    const maxStr = parts[6].trim();
    if (minStr.length > 0) {
      const v = Number.parseFloat(minStr);
      if (Number.isFinite(v)) boundMin = v;
    }
    if (maxStr.length > 0) {
      const v = Number.parseFloat(maxStr);
      if (Number.isFinite(v)) boundMax = v;
    }
  }
  return { numerator, denominator, A, B, C, boundMin, boundMax };
}

function column(ds: Data, name: string, t: TransformSpec, timeScaled = false) {
  let map = cache.get(ds);
  if (!map) {
    map = new Map();
    cache.set(ds, map);
  }
  const idx = c.resolveChannelIndex(ds, name);
  if (idx < 0) {
    const ratio = parseFratioPlotSpec(name);
    if (!ratio) throw Error('Unknown channel: ' + name);
    const numIdx = c.resolveChannelIndex(ds, ratio.numerator);
    const denIdx = c.resolveChannelIndex(ds, ratio.denominator);
    if (numIdx < 0 || denIdx < 0) throw Error('Unknown channel: ' + name);
    const key = 'fratio:' + name + ':' + JSON.stringify(t);
    if (!map.has(key)) {
      if (map.size >= 32) map.delete(map.keys().next().value!);
      const numCol = ds.columns[numIdx];
      const denCol = ds.columns[denIdx];
      const n = ds.eventCount;
      const rawRatio = new Float32Array(n);
      const { A, B, C, boundMin, boundMax } = ratio;
      const hasMin = boundMin !== undefined && Number.isFinite(boundMin);
      const hasMax = boundMax !== undefined && Number.isFinite(boundMax);
      for (let i = 0; i < n; i++) {
        const xv = numCol[i];
        const yv = denCol[i];
        const denom = yv - C;
        if (!Number.isFinite(xv) || !Number.isFinite(yv) || denom === 0) {
          rawRatio[i] = Number.NaN;
          continue;
        }
        let val = (A * (xv - B)) / denom;
        if (hasMin && val < boundMin!) val = boundMin!;
        if (hasMax && val > boundMax!) val = boundMax!;
        rawRatio[i] = val;
      }
      map.set(key, c.transformColumn(rawRatio, t));
    }
    return map.get(key)!;
  }
  const key = idx + (timeScaled ? ':ts:' : ':') + JSON.stringify(t);
  if (!map.has(key)) {
    if (map.size >= 32) map.delete(map.keys().next().value!);
    let sourceCol = ds.columns[idx];
    if (timeScaled && typeof ds.timestep === 'number' && ds.timestep > 0) {
      const scaled = new Float32Array(sourceCol.length);
      const ts = ds.timestep;
      for (let i = 0; i < sourceCol.length; i++) scaled[i] = sourceCol[i] * ts;
      sourceCol = scaled;
    }
    map.set(key, c.transformColumn(sourceCol, t));
  }
  return map.get(key)!;
}
function evaluate(
  data: Data,
  gates: Gate[],
  rootMask?: Uint8Array,
  transforms?: Record<string, TransformSpec>,
  evalOpts?: EvalContext,
) {
  const ctx = resolveEvalContext(data, evalOpts);
  return c.evaluateGateDag(data, gates, {
    rootMask,
    transforms,
    compensationMatrices: ctx?.compensationMatrices,
    unmixingModels: ctx?.unmixingModels,
    uncompensatedDataset: ctx?.uncompensatedDataset,
  });
}
function plot(ds: Data, v: View, mask?: Uint8Array, selected?: Uint8Array, bins = 256) {
  const x = column(ds, v.x, v.tx),
    y = column(ds, v.y, v.ty);
  let events = 0,
    edgeLowX = 0,
    edgeHighX = 0,
    edgeLowY = 0,
    edgeHighY = 0;
  for (let i = 0; i < x.length; i++)
    if (!mask || mask[i]) {
      events++;
      const xv = x[i],
        yv = y[i];
      if (Number.isFinite(xv)) {
        if (xv <= 0) edgeLowX++;
        else if (xv >= 1) edgeHighX++;
      }
      if (Number.isFinite(yv)) {
        if (yv <= 0) edgeLowY++;
        else if (yv >= 1) edgeHighY++;
      }
    }
  const edgeX = edgeLowX + edgeHighX;
  const edgeY = edgeLowY + edgeHighY;
  const info = {
    events,
    edgeX,
    edgeY,
    edgeLowX,
    edgeHighX,
    edgeLowY,
    edgeHighY,
    lines: undefined,
    counts: undefined,
    overlay: undefined,
    density: undefined,
    contours: undefined,
  };
  if (v.type === 'histogram' || v.type === 'ridge') {
    const hist = (m?: Uint8Array) => c.bin1D(x, m, { range: [0, 1], bins: 160, kdeSigma: 2 });
    return {
      ...info,
      lines: v.type === 'ridge' ? [hist(), hist(mask), hist(selected ?? mask)] : [hist(mask)],
    };
  }
  const bin = (m?: Uint8Array) => c.bin2D(x, y, m, { bins, xRange: [0, 1], yRange: [0, 1] });
  const { counts } = bin(mask);
  if (v.type === 'dot') return { ...info, counts, overlay: bin(selected ?? mask).counts };
  const density = c.smoothGrid2D(counts, bins, bins, v.type === 'density' ? 1.1 : 2.4);
  return {
    ...info,
    counts,
    density,
    contours:
      v.type === 'density'
        ? undefined
        : c.extractContourLevels(density, bins, bins, [0.12, 0.21, 0.32, 0.44, 0.55, 0.65, 0.76, 0.87, 0.96]),
  };
}
function backgate(ds: Data, v: View, hoveredMask: Uint8Array, parentMask?: Uint8Array, bins = 256) {
  const x = column(ds, v.x, v.tx),
    y = column(ds, v.y, v.ty);
  const grid = new Uint8Array(bins * bins);
  for (let i = 0; i < hoveredMask.length; i++) {
    if (!hoveredMask[i] || (parentMask && !parentMask[i])) continue;
    const nx = x[i],
      ny = y[i];
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) continue;
    const px = Math.min(bins - 1, Math.max(0, Math.round(nx * (bins - 1))));
    const py = Math.min(bins - 1, Math.max(0, Math.round((1 - ny) * (bins - 1))));
    grid[py * bins + px] = 1;
  }
  return { grid, bins };
}
function fmoCheck(
  fmoDs: Data,
  channel: string,
  gates: Gate[],
  parentId?: string | null,
  rootMask?: Uint8Array,
  transforms?: Record<string, TransformSpec>,
  evalOpts?: EvalContext,
) {
  const chIdx = c.resolveChannelIndex(fmoDs, channel);
  if (chIdx < 0) return undefined;
  let mask: Uint8Array | undefined = rootMask;
  if (parentId && parentId !== 'root' && gates.some((g) => g.id === parentId)) {
    try {
      const ev = evaluate(fmoDs, gates, rootMask, transforms, evalOpts);
      mask = ev.masks.get(parentId) ?? rootMask;
    } catch {
      mask = rootMask;
    }
  }
  const rawCol = fmoDs.columns[chIdx];
  const vals: number[] = [];
  for (let i = 0; i < fmoDs.eventCount; i++) {
    if (mask && !mask[i]) continue;
    const val = rawCol[i];
    if (Number.isFinite(val)) vals.push(val);
  }
  if (!vals.length) return undefined;
  vals.sort((a, b) => a - b);
  const thresholdRaw = vals[Math.min(vals.length - 1, Math.floor(0.99 * (vals.length - 1)))];
  return { thresholdRaw, eventCount: vals.length };
}
function stats(
  ds: Data,
  gates: Gate[],
  channel: string,
  rootMask?: Uint8Array,
  transforms?: Record<string, TransformSpec>,
  evalOpts?: EvalContext,
) {
  const evaluation = evaluate(ds, gates, rootMask, transforms, evalOpts);
  const rows = c
    .computePopulationStats(ds, gates, { channels: [channel], evaluation, rootMask, transforms })
    .map((row) => {
      const mask = evaluation.masks.get(row.gateId),
        parent = row.parentId ? evaluation.masks.get(row.parentId) : rootMask;
      const stain =
        mask && row.count && row.parentCount > row.count
          ? c.computeStainIndex(
              ds.columns[c.resolveChannelIndex(ds, channel)],
              mask,
              mask.map((x, i) => +(!x && (!parent || parent[i]))),
            )
          : NaN;
      return {
        ...row,
        pctParent: row.parentCount && row.pctParent !== null ? row.pctParent : NaN,
        pctTotal: row.totalCount && row.pctTotal !== null ? row.pctTotal : NaN,
        stain,
      };
    });
  const hasDnaChannel = ds.channels.some(
    (ch) =>
      /^(PI|DAPI|DNA|7-?AAD|Hoechst|FxCycle|DRAQ|SYTOX)/i.test(ch.name) ||
      /\b(dna|propidium|dapi|sytox)\b/i.test(ch.stain),
  );
  const hasProlifChannel = ds.channels.some((ch) =>
    /(?:cfse|ctv|celltrace|cpd|pkh26|pkh67|violet[\s_-]*prolif|efluor)/i.test(`${ch.name} ${ch.stain}`),
  );
  const hasBeadChannels =
    ds.channels.some(
      (ch) =>
        !/\bapc[-_\s]*(?:cy|h7|r\d+|fire|efluor|vio|alexa|af)/i.test(`${ch.name} ${ch.stain}`) &&
        /\b(apc|bead)\b/i.test(`${ch.name} ${ch.stain}`),
    ) &&
    ds.channels.some(
      (ch) =>
        !/\bpe[-_\s]*(?:cy|tx|texas|cf\d*|dazzle|fire|vio|efluor|alexa|af)/i.test(`${ch.name} ${ch.stain}`) &&
        /\b(pe|reporter)\b/i.test(`${ch.name} ${ch.stain}`),
    );

  let cycle: c.CellCycleResult | undefined;
  let proliferation: c.ProliferationResult | undefined;
  let beads: c.BeadAssayResult | undefined;
  if (ds.modality === 'cell_cycle' && hasDnaChannel) {
    try {
      cycle = c.analyzeCellCycle(ds, { mask: rootMask });
    } catch {
      cycle = undefined;
    }
  }
  if ((ds.modality === 'cell_cycle' || hasProlifChannel) && hasProlifChannel) {
    try {
      proliferation = c.analyzeProliferation(ds, { mask: rootMask });
    } catch {
      proliferation = undefined;
    }
  }
  if (ds.modality === 'bead' && hasBeadChannels) {
    try {
      beads = c.analyzeMultiplexBeads(ds, { mask: rootMask });
    } catch {
      beads = undefined;
    }
  }
  return { rows, cycle, proliferation, beads };
}
function findFmoTargetChannel(ds: Data, fmo: Data, extraLabels?: readonly string[]): string | undefined {
  const candidates = [...(extraLabels ?? []), fmo.sampleName].filter(Boolean);
  const tokens = Array.from(new Set(candidates.flatMap((name) => extractFmoTokens(name))));
  for (const token of tokens) {
    const idx = c.resolveChannelIndex(ds, token);
    if (idx >= 0) return ds.channels[idx].name;
    const match = ds.channels.find(
      (ch) =>
        ch.name.toLowerCase().includes(token.toLowerCase()) ||
        (ch.stain && ch.stain.toLowerCase() === token.toLowerCase()),
    );
    if (match) return match.name;
  }
  return undefined;
}
function propose(
  ds: Data,
  fmo?: Data,
  rootMask?: Uint8Array,
  unstained?: Data,
  fmoLabels?: readonly string[],
) {
  const proposals = c.proposeGatingStrategy(ds, {
    rootMask,
    unstainedDataset: unstained,
  });
  const allGates = proposals.map((p) => p.gate);
  const fmoChannel = fmo ? (findFmoTargetChannel(ds, fmo, fmoLabels) ?? 'BV605-A') : undefined;
  const gate = fmoChannel
    ? (allGates.find((g) => g.type === 'quadrant' && g.region === 'Q2' && (g.yChannel === fmoChannel || g.xChannel === fmoChannel)) ??
      allGates.find((g) => g.type !== 'boolean' && (g.xChannel === fmoChannel || ('yChannel' in g && g.yChannel === fmoChannel))))
    : undefined;
  const check =
    gate && fmo && fmoChannel
      ? c.checkFmoBoundary({ gate, allGates, fmoDataset: fmo, channel: fmoChannel })
      : undefined;
  return { proposals, check };
}
function dim(
  ds: Data,
  channels: string[],
  maxEvents: number,
  method: 'pca' | 'umap',
  cluster: 'flowsom' | 'leiden',
  mask?: Uint8Array,
  transforms?: Record<string, TransformSpec>,
) {
  const opts = { channels, maxEvents, mask, seed: 42, transforms };
  if (channels.length < 2 || !Number.isInteger(maxEvents) || maxEvents < 20 || maxEvents > 5000)
    throw Error('Choose at least two markers and 20 to 5,000 events.');
  if ((mask?.reduce((n, x) => n + x, 0) ?? ds.eventCount) < 20)
    throw Error('Select a population with at least 20 events.');
  const embedding = (method === 'pca' ? c.runPca : c.runUmap)(ds, opts);
  const clusters = (cluster === 'flowsom' ? c.runFlowSom : c.runLeidenClustering)(ds, opts);
  if (
    clusters.sampleIndices.length !== embedding.sampleIndices.length ||
    clusters.sampleIndices.some((idx, i) => idx !== embedding.sampleIndices[i])
  )
    throw Error('Subsamples differ.');
  return { embedding, clusters };
}
export type CohortDimSample = Omit<c.CohortSampleInput, 'dataset'> & { data: Data };
export type CohortDimRequest = Pick<
  c.RunCohortHighDimOptions,
  | 'channels'
  | 'eventsPerSample'
  | 'mode'
  | 'embeddingMethod'
  | 'clusterMethod'
  | 'metaClusters'
  | 'seed'
  | 'transforms'
> & {
  samples: CohortDimSample[];
  /** Give both conditions to test for differences; omit them to skip the statistics. */
  baselineCondition?: string;
  treatmentCondition?: string;
  paired?: boolean;
};
function cohortDim(request: CohortDimRequest) {
  const { samples, baselineCondition, treatmentCondition, paired, ...options } = request;
  const { channels, eventsPerSample } = options;
  if (channels && channels.length < 2) throw Error('Choose at least two markers.');
  if (
    eventsPerSample !== undefined &&
    (!Number.isInteger(eventsPerSample) || eventsPerSample < 20 || eventsPerSample > 10000)
  )
    throw Error('Choose 20 to 10,000 events per sample.');
  const result = c.runCohortHighDim(
    samples.map(({ data, ...sample }) => ({ ...sample, dataset: data })),
    options,
  );
  if (!baselineCondition || !treatmentCondition) return { result };
  const differential = c.computeClusterDifferentialStats(result, {
    baselineCondition,
    treatmentCondition,
    paired,
  });
  const { differentialAbundance, differentialState } = differential;
  return { result: { ...result, differentialAbundance, differentialState }, differential };
}
const projectCodebook = (ds: Data, codebook: c.FlowSomCodebook, mask?: Uint8Array | null) =>
  c.assignEventsToFlowSomCodebook(ds, codebook, { mask });
function resolveComparisonArms(study: Study): { baseIdx: number[]; treatIdx: number[] } | undefined {
  const bio = study.samples
    .map((s, i) => ({ s, i }))
    .filter((x) => x.s.role === 'sample');
  if (bio.length < 2) return undefined;

  // 1. Prefer explicit workspace.sampleMetadata conditions
  const savedMeta = study.workspace.sampleMetadata ?? [];
  if (savedMeta.length > 0) {
    const byCond = new Map<string, number[]>();
    for (const { s, i } of bio) {
      const names = [s.raw.sampleName, s.name, s.fileName].filter(Boolean);
      const rawKey = s.raw.sampleName?.trim() || s.fileName?.trim() || `Sample_${i + 1}`;
      const row =
        savedMeta.find((r) => r.sampleId === `${rawKey}#${i + 1}`) ??
        savedMeta.find((r) => names.includes(r.sampleId) || names.includes(r.sampleName));
      const cond = row?.condition?.trim();
      if (cond && cond !== 'Unassigned') {
        byCond.set(cond, [...(byCond.get(cond) ?? []), i]);
      }
    }
    const conds = [...byCond.keys()];
    if (conds.length >= 2) {
      const baseCond = conds.find(isBaselineCondition) ?? conds[0];
      const treatCond = conds.find((x) => x !== baseCond && !isBaselineCondition(x)) ?? conds.find((x) => x !== baseCond);
      if (treatCond) {
        return { baseIdx: byCond.get(baseCond)!, treatIdx: byCond.get(treatCond)! };
      }
    }
  }

  // 2. Check explicit workspace groups (when exactly 2 non-empty groups contain biological samples)
  if (study.workspace.groups.length >= 2 && study.workspace.samples.length > 0) {
    const byGroup = new Map<string, number[]>();
    for (const { s, i } of bio) {
      const ref =
        study.workspace.samples[i]?.name === s.raw.sampleName
          ? study.workspace.samples[i]
          : study.workspace.samples.find((r) => r.name === s.raw.sampleName);
      if (ref?.groupId) {
        byGroup.set(ref.groupId, [...(byGroup.get(ref.groupId) ?? []), i]);
      }
    }
    const nonEmpty = [...byGroup.values()].filter((g) => g.length > 0);
    if (nonEmpty.length === 2) {
      return { baseIdx: nonEmpty[0], treatIdx: nonEmpty[1] };
    }
  }

  // 3. Semantic condition inference using the shared CONDITION_RULES (never blind 50/50 split)
  const baseIdx: number[] = [];
  const treatIdx: number[] = [];
  for (const { s, i } of bio) {
    const combined = [s.name, s.fileName, s.raw.sampleName].filter(Boolean).join(' ');
    const cond = inferConditionFromText(combined, 'Unassigned');
    if (cond === 'Unassigned') continue;
    if (isBaselineCondition(cond)) baseIdx.push(i);
    else treatIdx.push(i);
  }
  if (baseIdx.length > 0 && treatIdx.length > 0) {
    return { baseIdx, treatIdx };
  }
  return undefined;
}

function repl(study: Study, index: number, cmd: string, exclude = false) {
  const [tool, ...args] = cmd.trim().split(/\s+/);
  if (tool === 'help')
    return Object.fromEntries(c.CYTO_TOOL_NAMES.map((k) => [k, c.CYTO_TOOLS[k].description]));
  const key = tool.replace('-', '_') as c.CytoToolName;
  if (!c.CYTO_TOOL_NAMES.includes(key)) throw Error('Unknown command. Enter help.');
  const argsObject = args.length ? JSON.parse(args.join(' ')) : {};
  if (key === 'stats') {
    const input = c.CYTO_TOOLS.stats.inputSchema.parse(argsObject);
    const sample = study.samples[Number(input.sampleId ?? index)];
    if (!sample) throw Error('Unknown sample');
    const { data, gates, qc } = sample;
    const rootMask = exclude ? qc.mask : undefined;
    const tx = sample.transforms ?? study.workspace.transforms;
    const evalCtx: EvalContext = {
      compensationMatrices: study.workspace.compensationMatrices,
      unmixingModels: study.workspace.unmixingModels,
      uncompensatedDataset: sample.raw,
    };
    const stats = c.computePopulationStats(data, gates, {
      channels: input.channels,
      rootMask,
      transforms: tx,
      evaluation: evaluate(data, gates, rootMask, tx, evalCtx),
    });
    const format = input.format ?? 'json',
      sampleName = sample.name;
    const text =
      format === 'prism'
        ? c.exportPrismPzfx([{ groupName: 'Samples', samples: [{ sampleName, stats }] }])
        : format === 'csv' || format === 'tsv'
          ? c.exportStatsTable(stats, format, sampleName)
          : undefined;
    return { format, sampleName, stats, text };
  }
  const raw = key === 'unmix' || key === 'compensate';
  const datasets = new Map(
    study.samples.map((s, i) => [String(i), raw ? s.raw : { ...s.data, sampleName: s.name }]),
  );
  const controlsMap = controls(study.samples.map((s) => s.raw), studyFileNames(study.samples));
  const id = (data?: Data) => {
    const idx = study.samples.findIndex((s) => s.raw === data);
    return idx >= 0 ? String(idx) : undefined;
  };
  const inferredArms = key === 'compare_samples' ? resolveComparisonArms(study) : undefined;
  const defaults =
    key === 'dimred'
      ? { method: 'pca', maxEvents: 1000 }
      : key === 'compare_samples' && inferredArms
        ? {
            baselineIds: inferredArms.baseIdx.map(String),
            treatmentIds: inferredArms.treatIdx.map(String),
          }
        : key === 'unmix'
          ? {
              singleStainMap: Object.fromEntries(
                Object.entries(controlsMap.singleStains).map(([k, v]) => [k, id(v)]),
              ),
              unstainedId: id(controlsMap.unstained),
              detectors: study.model?.detectors,
              method: study.model?.method,
              includeAutofluorescence: study.model?.includeAutofluorescence,
            }
          : {};
  return c.executeCytoTool(
    key,
    { ...defaults, ...argsObject },
    { datasets, activeSampleId: String(index), workspace: structuredClone(snapshot(study, index)) },
  );
}
function analyze(study: Study, index: number, templateId?: string) {
  const datasets = new Map(study.samples.map((s, i) => [String(i), s.data]));
  const ws = structuredClone(snapshot(study, index));
  return c.analyzeStudy({ datasets, workspace: ws, templateId, applyToWorkspace: true });
}
function compare(
  study: Study,
  index: number,
  baselineIndices: number[],
  treatmentIndices: number[],
  exclude = false,
) {
  const gates = study.samples[index]?.gates ?? [];
  return c.compareSamples({
    baseline: baselineIndices.map((i) => ({
      id: String(i),
      dataset: exclude ? filterDatasetByMask(study.samples[i].data, study.samples[i].qc.mask) : study.samples[i].data,
    })),
    treatment: treatmentIndices.map((i) => ({
      id: String(i),
      dataset: exclude ? filterDatasetByMask(study.samples[i].data, study.samples[i].qc.mask) : study.samples[i].data,
    })),
    gates,
    transforms: study.workspace.transforms,
  });
}
function diagnose(study: Study, index: number) {
  const sample = study.samples[index];
  const rawList = study.samples.map((s) => s.raw);
  const fileNameMap = studyFileNames(study.samples);
  const controlRefs = controls(rawList, fileNameMap);
  const fmoChannels = study.samples
    .filter((s) => s.role === 'fmo')
    .flatMap((s) =>
      [s.fileName, s.name, s.raw.sampleName]
        .filter((v): v is string => !!v)
        .flatMap((label) => extractFmoTokens(label)),
    );
  const result = c.diagnosePanel(sample.data, {
    controls: controlRefs.singleStains,
    unstained: controlRefs.unstained,
    fmoChannels,
    comp: study.comp,
    model: study.model,
    transforms: study.workspace.transforms,
  });
  return { ...result, sampleName: sample.name };
}
function notionReport(
  study: Study,
  index: number,
  options: {
    title?: string;
    embedUrl?: string;
    parentPageId?: string;
    databaseId?: string;
    appendToPageId?: string;
    includeDiagnostics?: boolean;
    includeComparison?: boolean;
    exclude?: boolean;
    notes?: string;
  },
) {
  const sample = study.samples[index];
  const ds = sample.data;
  const gates = sample.gates;
  const exclude = !!options.exclude;
  const rootMask = exclude ? sample.qc.mask : undefined;
  const tx = sample.transforms ?? study.workspace.transforms;
  const evalCtx: EvalContext = {
    compensationMatrices: study.workspace.compensationMatrices,
    unmixingModels: study.workspace.unmixingModels,
    uncompensatedDataset: sample.raw,
  };
  const ev = evaluate(ds, gates, rootMask, tx, evalCtx);
  const popStats = c.computePopulationStats(ds, gates, {
    evaluation: ev,
    transforms: tx,
    rootMask,
  });
  const ws = structuredClone(snapshot(study, index, exclude));
  const diagnostics =
    options.includeDiagnostics !== false ? diagnose(study, index) : undefined;

  let comparison: c.NotionReportInput['comparison'];
  if (options.includeComparison !== false && gates.length > 0) {
    const arms = resolveComparisonArms(study);
    if (arms) {
      const cmp = compare(study, index, arms.baseIdx, arms.treatIdx, exclude);
      comparison = {
        baselineNames: arms.baseIdx.map((i) => study.samples[i].name),
        treatmentNames: arms.treatIdx.map((i) => study.samples[i].name),
        topShifts: cmp.topShifts.slice(0, 10),
        findings: cmp.findings,
      };
    }
  }

  const title = options.title?.trim() || `${ws.name || sample.name} · FlowCyto Report`;
  const hasAppliedComp = !!study.comp && ds !== sample.raw;
  const correctionSummary = study.model
    ? `${study.model.method.toUpperCase()} spectral unmixing`
    : hasAppliedComp
      ? `Compensated (${study.comp!.channels.length} channels)`
      : ds.modality === 'cytof'
        ? 'Arcsinh (cofactor 5)'
        : 'Raw events';

  const reportInput: c.NotionReportInput = {
    title,
    sampleName: sample.name,
    modality: ds.modality,
    instrument: ds.keywords.$CYT,
    eventCount: exclude ? sample.qc.goodEvents : ds.eventCount,
    correctionSummary,
    qc: sample.qc,
    gates,
    stats: popStats,
    diagnostics: diagnostics
      ? { status: diagnostics.status, score: diagnostics.score, issues: diagnostics.issues }
      : undefined,
    comparison,
    workspace: ws,
    embedUrl: options.embedUrl,
    notes: options.notes,
  };

  const markdown = c.exportNotionMarkdown(reportInput);
  const blocks = c.buildNotionBlockTree(reportInput);
  let pagePayload: Record<string, unknown> | undefined;
  let remainingChunks: c.NotionBlock[][] | undefined;
  if (options.parentPageId || options.databaseId) {
    const page = c.buildNotionPagePayload(reportInput, {
      parentPageId: options.parentPageId,
      databaseId: options.databaseId,
    });
    pagePayload = page.payload;
    remainingChunks = page.remainingChunks;
  } else if (options.appendToPageId) {
    const chunks = c.chunkNotionBlocks(blocks, 95);
    pagePayload = {
      block_id: options.appendToPageId,
      children: chunks[0] ?? [],
    };
    remainingChunks = chunks.slice(1);
  }

  return {
    format: 'both',
    title,
    markdown,
    blocks,
    pagePayload,
    remainingChunks,
    diagnostics,
  };
}
function batch(study: Study, index: number) {
  const gates = study.samples[index].gates;
  return study.samples.map((s) => {
    if (s.role !== 'sample') return s.gates;
    const next = c.applyGateTemplate(s.data, gates);
    if (next.skippedSteps.length) throw Error('Channels do not match ' + s.name);
    return next.gates;
  });
}
export const jobs = {
  figure,
  csv,
  python,
  groupStats,
  batchExport,
  fcsExport,
  batchFcsExport,
  preview: (ds: Data, comp: CompensationMatrix, v: View, mask?: Uint8Array) => {
    const after = c.applyCompensation(ds, comp);
    return [plot(ds, v, mask), plot(after, v, mask)];
  },
  fixture,
  promote: (ds: Data, indices: Uint32Array, ids: Int32Array, name: string) => {
    const derived = { indices: Array.from(indices), ids: Array.from(ids), name };
    const data = withClusters(ds, [derived]);
    return { derived, channel: data.channels.at(-1)!, column: data.columns.at(-1)! };
  },
  restore: (name: Fixture, comp?: CompensationMatrix, model?: SpectralUnmixingModel) =>
    fixture(name, { comp, model }),
  evaluate,
  plot,
  backgate,
  fmoCheck,
  stats,
  dim,
  cohortDim,
  projectCodebook,
  correct,
  migrate,
  propose,
  repl,
  analyze,
  compare,
  diagnose,
  notionReport,
  batch,
  template: (ds: Data, id: string) =>
    c.applyGateTemplate(ds, d.BUILTIN_GATING_TEMPLATES.find((t) => t.id === id)!).gates,
  ssm: (study: Study, comp: CompensationMatrix) => {
    const raw = study.samples.map((s) => s.raw),
      refs = controls(raw, studyFileNames(study.samples)).singleStains;
    return c.computeSpilloverSpreadingMatrix(Object.keys(refs).length ? refs : raw[0], comp);
  },
  validate: (
    ds: Data,
    gates: Gate[],
    transforms?: Record<string, TransformSpec>,
    evalOpts?: EvalContext,
  ) => {
    evaluate(ds, gates, undefined, transforms, evalOpts);
    return gates;
  },
};
