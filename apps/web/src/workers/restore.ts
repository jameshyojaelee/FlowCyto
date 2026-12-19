import * as c from '@flowcyto/cyto-core';
import {
  fixtures,
  studioKey,
  type Derived,
  type Layout,
  type Sample,
  type SampleNameConfig,
  type Study,
  type View,
} from '../store/model';
import { parseSampleNameConfig, resolveSampleName } from '../store/sampleNaming';

// A membership index only has meaning in the original event order. Include
// all raw Float32 bits to distinguish files sharing a sample name and count.
export function eventKey(raw: c.FcsDataset) {
  let hash = 2166136261;
  for (const column of raw.columns) {
    const bits = new Uint32Array(column.buffer, column.byteOffset, column.length);
    for (let i = 0; i < bits.length; i++) hash = Math.imul(hash ^ bits[i], 16777619);
  }
  return JSON.stringify([raw.channels.map((ch) => ch.name), hash >>> 0]);
}

export function attach(sample: Sample, derived: Derived[] = []): Sample {
  return { ...sample, data: withClusters(sample.data, derived), derived };
}
export function withClusters(dataset: c.FcsDataset, derived: Derived[]) {
  let data = dataset;
  for (const { name, indices, ids } of derived) {
    if (
      !name.startsWith('Cluster_') ||
      data.channels.some((ch) => ch.name === name) ||
      !indices.length ||
      indices.length > 5000 ||
      indices.length !== ids.length ||
      indices.some((i) => !Number.isInteger(i) || i < 0 || i >= data.eventCount) ||
      ids.some((i) => !Number.isInteger(i) || i < 0 || i >= 5000)
    )
      throw Error('Invalid derived cluster membership');
    const values = new Float32Array(data.eventCount).fill(-1);
    indices.forEach((event, i) => (values[event] = ids[i]));
    data = {
      ...data,
      columns: [...data.columns, values],
      channels: [
        ...data.channels,
        {
          ...data.channels[0],
          index: data.channels.length + 1,
          name,
          stain: name,
          label: name,
          range: Math.max(...ids) + 1,
          isScatterOrTime: false,
        },
      ],
    };
  }
  return data;
}

function parseView(view: View): View {
  if (!view.x || !view.y || !['density', 'contour', 'zebra', 'dot', 'histogram', 'ridge'].includes(view.type))
    throw Error('Invalid saved view');
  const tx = c.TransformSpecSchema.parse(view.tx),
    ty = c.TransformSpecSchema.parse(view.ty);
  c.generateAxisTicks(tx);
  c.generateAxisTicks(ty);
  return { ...view, tx, ty };
}

export function studioState(ws: c.FlowCytoWorkspace) {
  const params = ws.provenance.find((p) => p.tool === studioKey)?.params;
  if (!params) return;
  const state = params as {
    index: number;
    gateId: string;
    fixture: Study['fixture'];
    exclude: boolean;
    disabledComp?: c.CompensationMatrix;
    eventKeys?: (string | null)[];
    sampleGates: Record<string, c.GateNode[]>;
    derived: Derived[][];
    views: Record<string, View>;
    layout?: Layout;
    sampleNaming?: SampleNameConfig;
    customSampleNames?: (string | null)[];
  };
  if (!ws.samples[state.index] || (state.fixture !== 'local' && !Object.hasOwn(fixtures, state.fixture)))
    throw Error('Invalid Studio sample selection');
  return state;
}

export function restoreStudio(
  study: Study,
  ws: c.FlowCytoWorkspace,
  saved: NonNullable<ReturnType<typeof studioState>>,
): Study {
  const { index, gateId, exclude, views, layout, disabledComp } = saved;
  const sampleNaming = parseSampleNameConfig(saved.sampleNaming);
  const remaining = new Set(study.samples);
  const samples = ws.samples.map((ref) => {
    const key = saved.eventKeys?.[Number(ref.id)];
    const sample = [...remaining].find(
      (s) =>
        s.raw.sampleName === ref.name && s.raw.eventCount === ref.eventCount && (!key || key === s.eventKey),
    );
    if (!sample) throw Error('Include original event files for ' + ref.name + ' with the workspace.');
    remaining.delete(sample);
    const next = attach(sample, saved.derived?.[Number(ref.id)] ?? []);
    if (ref.role) next.role = ref.role;
    if (ref.filePath && !next.filePath) next.filePath = ref.filePath;
    const savedCustom = saved.customSampleNames?.[Number(ref.id)];
    next.customName = typeof savedCustom === 'string' && savedCustom.trim() ? savedCustom.trim() : undefined;
    next.name = resolveSampleName(next, sampleNaming, study.fixture === 'local');
    const rawGates = ref.id === String(index) ? ws.gates : (saved.sampleGates?.[ref.id] ?? []);
    next.gates = rawGates.map((g) => c.GateNodeSchema.parse(g));
    c.evaluateGateDag(next.data, next.gates, { transforms: ws.transforms });
    return next;
  });
  if (remaining.size) throw Error('Unexpected samples. Include only the original event files.');
  if (layout) {
    layout.view = parseView(layout.view);
    if (
      !layout.panels.length ||
      layout.panels.some(
        (p) => !samples[p.sample] || typeof p.title !== 'string' || typeof p.gateId !== 'string',
      )
    )
      throw Error('Invalid Studio layout');
  }
  return {
    ...study,
    workspace: ws,
    samples,
    sampleNaming,
    layout,
    views: Object.fromEntries(Object.entries(views ?? {}).map(([k, v]) => [k, parseView(v)])),
    restored: { index, gateId, exclude: !!exclude, disabledComp },
  };
}
