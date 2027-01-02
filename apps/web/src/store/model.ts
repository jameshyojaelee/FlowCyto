import { getCytoNormProvenance, sanitizeLegacyGateNode } from '@flowcyto/cyto-core';
import type * as c from '@flowcyto/cyto-core';
import type {
  FcsDataset as Data,
  GateNode as Gate,
  TransformSpec,
  CompensationMatrix,
  SpectralUnmixingModel,
} from '@flowcyto/cyto-core';
export const fixtures = {
  pbmc: '10-Color PBMC + Comp + FMO',
  spectral: 'Cytek Aurora 16-Detector',
  cytof: 'Helios CyTOF PBMC',
  cycle: 'Cell Cycle (PI) + CFSE',
  beads: 'LEGENDplex 6-Plex Beads',
};
export type Fixture = keyof typeof fixtures;
export type SampleNameMode =
  | 'auto'
  | 'filename'
  | 'fil'
  | 'tube'
  | 'specimen_tube'
  | 'smno'
  | 'src'
  | 'well'
  | 'template';
export type SampleNameConfig = {
  mode: SampleNameMode;
  template?: string;
  keepExtension?: boolean;
  stripPrefix?: string;
  stripSuffix?: string;
};
export type SampleCytoNormRef = {
  modelId: string;
  batchId: string;
};
export interface PixelogySourceMeta {
  studyId: string;
  imageId: string;
  imageSha256: string;
  pixelSizeUm: number;
  imageWidthPx: number;
  imageHeightPx: number;
  channelNames: string[];
  featureNames: string[];
  /** Dense mapping from FlowCyto event index `i` to Pixelogy `cellId`. */
  cellIds: Uint32Array;
  /** Flattened pixel centroids `[x0, y0, x1, y1, ...]` aligned with `cellIds`. */
  centroidsPx: Float32Array;
  /** Optional cell area in pixels aligned with `cellIds`. */
  areasPx?: Float32Array;
  /** Strict loopback WebSocket URL for Pixelogy back-gating (`ws://127.0.0.1:47851`). */
  pixelogyWsUrl: string;
}
export type Sample = {
  raw: Data;
  data: Data;
  name: string;
  fileName?: string;
  filePath?: string;
  customName?: string;
  role: NonNullable<c.WorkspaceSampleRef['role']>;
  qc: c.QcResult;
  gates: Gate[];
  residual?: number;
  derived?: Derived[];
  eventKey?: string;
  cytoNorm?: SampleCytoNormRef;
  compensationId?: string;
  unmixingId?: string;
  transforms?: Record<string, TransformSpec>;
  pixelogySource?: PixelogySourceMeta;
};
export type Study = {
  fixture: Fixture | 'local';
  samples: Sample[];
  sampleNaming?: SampleNameConfig;
  comp?: CompensationMatrix;
  model?: SpectralUnmixingModel;
  workspace: c.FlowCytoWorkspace;
  views?: Record<string, View>;
  layout?: Layout;
  removedEventKeys?: string[];
  restored?: { index: number; gateId: string; exclude: boolean; disabledComp?: CompensationMatrix };
};
export type View = {
  x: string;
  y: string;
  tx: TransformSpec;
  ty: TransformSpec;
  type: c.WorkspacePlotSpec['plotType'];
};
export type Derived = { name: string; indices: number[]; ids: number[] };
export type Layout = {
  panels: { title: string; sample: number; gateId: string; histogram: boolean }[];
  marker: string;
  overlay: boolean;
  dark: boolean;
  view: View;
};
export const viewKey = (index: number, id: string) => JSON.stringify([index, id]);
export const studioKey = 'flowcyto.studio.v1';

export function gatesHaveCompRef(gates: readonly Gate[]): boolean {
  for (const g of gates) {
    if (g.type === 'boolean') continue;
    if (
      g.compensationRef ||
      g.xCompensationRef ||
      g.yCompensationRef ||
      g.extraDimensions?.some((dim) => Boolean(dim.compensationRef)) ||
      g.ndEllipsoid?.compensationRefs?.some(Boolean)
    ) {
      return true;
    }
  }
  return false;
}

function isEphemeralClusterChannel(channel: string | undefined, raw: Data): boolean {
  if (!channel || !channel.startsWith('Cluster_')) return false;
  return !raw.channels.some((ch) => ch.name === channel);
}

/**
 * Strip session-only synthetic `Cluster_*` gates (and any descendants / Boolean gates depending on them)
 * before exporting top-level portable `workspace.gates` / `workspace.sampleGates`, so CLI/MCP/Gating-ML
 * never crash with `Channel "Cluster_..." not found` when evaluating raw FCS files.
 */
export function filterPortableGates(gates: readonly Gate[], raw: Data): Gate[] {
  const dropped = new Set<string>();
  for (const g of gates) {
    if (g.type === 'boolean') continue;
    if (
      isEphemeralClusterChannel(g.xChannel, raw) ||
      ('yChannel' in g && isEphemeralClusterChannel(g.yChannel, raw)) ||
      g.extraDimensions?.some((dim) => isEphemeralClusterChannel(dim.channel, raw)) ||
      g.ndEllipsoid?.channels.some((ch) => isEphemeralClusterChannel(ch, raw))
    ) {
      dropped.add(g.id);
    }
  }
  if (dropped.size === 0) return [...gates];
  let prevSize = 0;
  while (dropped.size !== prevSize) {
    prevSize = dropped.size;
    for (const g of gates) {
      if (dropped.has(g.id)) continue;
      if (
        (g.parentId && dropped.has(g.parentId)) ||
        (g.type === 'boolean' && g.refs.some((ref) => dropped.has(ref)))
      ) {
        dropped.add(g.id);
      }
    }
  }
  return gates.filter((g) => !dropped.has(g.id));
}

function resolveSampleBatchNormRef(
  sample: Sample,
  models: c.FlowCytoWorkspace['batchNormModels'],
): SampleCytoNormRef | null {
  if (sample.cytoNorm) return sample.cytoNorm;
  const prov = getCytoNormProvenance(sample.data);
  if (!prov || !models?.length) return null;
  const { batchId, seed: seedNum } = prov;
  const matched =
    (Number.isFinite(seedNum)
      ? models.find(
          (entry) =>
            entry.model.seed === seedNum && entry.model.batches.some((b) => b.batchId === batchId),
        )
      : undefined) ?? models.find((entry) => entry.model.batches.some((b) => b.batchId === batchId));
  return matched ? { modelId: matched.id, batchId } : null;
}

export function snapshot(
  study: Study,
  index: number,
  exclude = false,
  gateId = 'root',
  view?: View,
  disabledComp?: CompensationMatrix,
) {
  const { workspace, samples, comp, model } = study;
  const safeIndex = Math.max(0, Math.min(samples.length - 1, index));
  const updatedAt = new Date().toISOString();
  const sampleBatchNorm = samples.map((s) => resolveSampleBatchNormRef(s, workspace.batchNormModels));
  const compensationMatrices = comp
    ? [comp, ...workspace.compensationMatrices.filter((m) => m.id !== comp.id)]
    : [...workspace.compensationMatrices];
  const unmixingModels = model
    ? [model, ...workspace.unmixingModels.filter((m) => m.id !== model.id)]
    : [...workspace.unmixingModels];
  const sanitizedSampleGates: Record<string, Gate[]> = {};
  const portableSampleGates: Record<string, Gate[]> = {};
  const sampleTransforms: Record<string, Record<string, TransformSpec>> = {};
  let hasPerSampleTransforms = false;
  samples.forEach((s, i) => {
    const sid = String(i);
    const cleanGates = s.gates.map((g) => sanitizeLegacyGateNode(g));
    sanitizedSampleGates[sid] = cleanGates;
    portableSampleGates[sid] = filterPortableGates(cleanGates, s.raw);
    if (s.transforms && Object.keys(s.transforms).length > 0) {
      sampleTransforms[sid] = s.transforms;
      hasPerSampleTransforms = true;
    }
  });
  // provenance.params is schema-preserving even when a core client reserializes the JSON.
  const params = {
    fixture: study.fixture,
    index: safeIndex,
    gateId,
    exclude,
    disabledComp,
    activeCompId: comp?.id ?? null,
    activeModelId: model?.id ?? null,
    views: { ...study.views, ...(view && { [viewKey(safeIndex, gateId)]: view }) },
    layout: study.layout,
    sampleGates: sanitizedSampleGates,
    sampleBatchNorm,
    eventKeys: samples.map((s) => s.eventKey),
    derived: samples.map((s) => s.derived ?? []),
    sampleNaming: study.sampleNaming,
    customSampleNames: samples.map((s) => s.customName ?? null),
    ...(study.removedEventKeys?.length ? { removedEventKeys: study.removedEventKeys } : {}),
  };
  const activePortableGates = portableSampleGates[String(safeIndex)] ?? [];
  const activePortableJson = JSON.stringify(activePortableGates);
  const hasPerSampleGateOverrides =
    samples.length > 1 &&
    samples.some((_, i) => JSON.stringify(portableSampleGates[String(i)] ?? []) !== activePortableJson);
  return {
    ...workspace,
    provenance: [
      ...workspace.provenance.filter((p) => p.tool !== studioKey),
      {
        timestamp: updatedAt,
        tool: studioKey,
        actor: 'user' as const,
        summary: 'Studio workspace state',
        params,
      },
    ],
    updatedAt,
    gates: activePortableGates,
    sampleGates: hasPerSampleGateOverrides ? portableSampleGates : undefined,
    sampleTransforms: hasPerSampleTransforms ? sampleTransforms : undefined,
    compensationMatrices,
    unmixingModels,
    samples: samples.map((s, i) => {
      const { raw, data, qc, role, filePath, fileName } = s;
      const matchedPrev =
        workspace.samples[i]?.name === raw.sampleName
          ? workspace.samples[i]
          : workspace.samples.find((wsRef) => wsRef.name === raw.sampleName);
      const resolvedPath = filePath ?? matchedPrev?.filePath ?? fileName;
      return {
        id: String(i),
        name: raw.sampleName,
        ...(resolvedPath ? { filePath: resolvedPath } : {}),
        groupId: matchedPrev?.groupId ?? workspace.groups[0]?.id ?? 'all_samples',
        modality: data.modality,
        role,
        eventCount: data.eventCount,
        qcPassed: qc.passed,
        qcGoodFraction: qc.goodEventFraction,
        compensationId: s.compensationId ?? comp?.id,
        unmixingId: s.unmixingId ?? model?.id,
      };
    }),
  };
}
