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
export function snapshot(
  study: Study,
  index: number,
  exclude = false,
  gateId = 'root',
  view?: View,
  disabledComp?: CompensationMatrix,
) {
  const { workspace, samples, comp, model } = study;
  const updatedAt = new Date().toISOString();
  // provenance.params is schema-preserving even when a core client reserializes the JSON.
  const params = {
    fixture: study.fixture,
    index,
    gateId,
    exclude,
    disabledComp,
    views: { ...study.views, ...(view && { [viewKey(index, gateId)]: view }) },
    layout: study.layout,
    sampleGates: Object.fromEntries(samples.map((s, i) => [i, s.gates])),
    eventKeys: samples.map((s) => s.eventKey),
    derived: samples.map((s) => s.derived ?? []),
    sampleNaming: study.sampleNaming,
    customSampleNames: samples.map((s) => s.customName ?? null),
  };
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
    gates: samples[index].gates,
    compensationMatrices: comp ? [comp] : [],
    unmixingModels: model ? [model] : [],
    samples: samples.map(({ raw, data, qc, role, filePath, fileName }, i) => {
      const resolvedPath = filePath ?? workspace.samples[i]?.filePath ?? fileName;
      return {
        id: String(i),
        name: raw.sampleName,
        ...(resolvedPath ? { filePath: resolvedPath } : {}),
        groupId: workspace.groups[0]?.id ?? 'all_samples',
        modality: data.modality,
        role,
        eventCount: data.eventCount,
        qcPassed: qc.passed,
        qcGoodFraction: qc.goodEventFraction,
        compensationId: comp?.id,
        unmixingId: model?.id,
      };
    }),
  };
}
