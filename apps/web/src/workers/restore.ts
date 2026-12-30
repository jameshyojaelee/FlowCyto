import * as c from '@flowcyto/cyto-core';
import {
  filterPortableGates,
  fixtures,
  studioKey,
  type Derived,
  type Layout,
  type Sample,
  type SampleCytoNormRef,
  type SampleNameConfig,
  type Study,
  type View,
} from '../store/model';
import { parseSampleNameConfig, resolveSampleName } from '../store/sampleNaming';
import { registerEvalContext, resolveEvalContext } from './evalContext';

const MAX_DERIVED_CLUSTER_EVENTS = 50_000;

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
  const prevCtx = resolveEvalContext(sample.data);
  const nextData = withClusters(sample.data, derived);
  if (prevCtx) registerEvalContext(nextData, prevCtx);
  return { ...sample, data: nextData, derived };
}
export function withClusters(dataset: c.FcsDataset, derived: Derived[]) {
  let data = dataset;
  for (const { name, indices, ids } of derived) {
    if (
      !name.startsWith('Cluster_') ||
      data.channels.some((ch) => ch.name === name) ||
      !indices.length ||
      indices.length > MAX_DERIVED_CLUSTER_EVENTS ||
      indices.length !== ids.length ||
      indices.some((i) => !Number.isInteger(i) || i < 0 || i >= data.eventCount) ||
      ids.some((i) => !Number.isInteger(i) || i < 0 || i >= MAX_DERIVED_CLUSTER_EVENTS)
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
    activeCompId?: string | null;
    activeModelId?: string | null;
    eventKeys?: (string | null)[];
    sampleGates: Record<string, c.GateNode[]>;
    sampleBatchNorm?: (SampleCytoNormRef | null)[];
    derived: Derived[][];
    views: Record<string, View>;
    layout?: Layout;
    sampleNaming?: SampleNameConfig;
    customSampleNames?: (string | null)[];
    removedEventKeys?: string[];
  };
  if (!ws.samples[state.index] || (state.fixture !== 'local' && !Object.hasOwn(fixtures, state.fixture)))
    throw Error('Invalid Studio sample selection');
  return state;
}

export function restoreStudio(
  study: Study,
  ws: c.FlowCytoWorkspace,
  saved: NonNullable<ReturnType<typeof studioState>>,
  warnings?: string[],
): Study {
  const { index, gateId, exclude, views, layout, disabledComp } = saved;
  const sampleNaming = parseSampleNameConfig(saved.sampleNaming);
  const remaining = new Set(study.samples);
  const samples = ws.samples.map((ref) => {
    const refIdx = Number(ref.id);
    const key = saved.eventKeys?.[refIdx];
    const sample =
      [...remaining].find(
        (s) =>
          s.raw.sampleName === ref.name &&
          s.raw.eventCount === ref.eventCount &&
          (!key || key === s.eventKey),
      ) ??
      (key
        ? [...remaining].find((s) => s.eventKey === key && s.raw.eventCount === ref.eventCount)
        : undefined) ??
      (ref.filePath
        ? [...remaining].find(
            (s) =>
              s.fileName === ref.filePath &&
              s.raw.eventCount === ref.eventCount &&
              (!key || key === s.eventKey),
          )
        : undefined);
    if (!sample) throw Error('Include original event files for ' + ref.name + ' with the workspace.');
    remaining.delete(sample);

    let prepared: Sample = sample;
    const normRef = saved.sampleBatchNorm?.[refIdx];
    if (normRef && ws.batchNormModels?.length) {
      const entry =
        ws.batchNormModels.find((m) => m.id === normRef.modelId) ??
        ws.batchNormModels.find((m) => m.model.batches.some((b) => b.batchId === normRef.batchId));
      if (entry) {
        const applied = c.applyCytoNorm(prepared.data, normRef.batchId, entry.model);
        prepared = {
          ...prepared,
          data: applied.dataset,
          cytoNorm: { modelId: entry.id, batchId: normRef.batchId },
        };
      }
    }

    const next = attach(prepared, saved.derived?.[refIdx] ?? []);
    if (ref.role) next.role = ref.role;
    if (ref.filePath && !next.filePath) next.filePath = ref.filePath;
    if (ref.compensationId) next.compensationId = ref.compensationId;
    if (ref.unmixingId) next.unmixingId = ref.unmixingId;
    const sampleTx = ws.sampleTransforms?.[ref.id];
    if (sampleTx && Object.keys(sampleTx).length > 0) next.transforms = sampleTx;
    const savedCustom = saved.customSampleNames?.[refIdx];
    next.customName = typeof savedCustom === 'string' && savedCustom.trim() ? savedCustom.trim() : undefined;
    next.name = resolveSampleName(next, sampleNaming, study.fixture === 'local');

    const rawTopLevelGates = ws.sampleGates?.[ref.id] ?? (ref.id === String(index) ? ws.gates : undefined);
    const topLevelGates = rawTopLevelGates?.map((g) => c.sanitizeLegacyGateNode(g));
    const savedStudioGates = saved.sampleGates?.[ref.id]?.map((g) => c.sanitizeLegacyGateNode(g));
    let rawGates: c.GateNode[];
    if (savedStudioGates) {
      const savedPortable = filterPortableGates(savedStudioGates, next.raw);
      if (!topLevelGates || JSON.stringify(savedPortable) === JSON.stringify(topLevelGates)) {
        rawGates = savedStudioGates;
      } else {
        const topIds = new Set(topLevelGates.map((g) => g.id));
        const savedPortableIds = new Set(savedPortable.map((g) => g.id));
        const clusterOnly = savedStudioGates.filter((g) => !savedPortableIds.has(g.id));
        const keptCluster: c.GateNode[] = [];
        for (const g of clusterOnly) {
          if (!g.parentId || topIds.has(g.parentId) || keptCluster.some((k) => k.id === g.parentId)) {
            keptCluster.push(g);
          }
        }
        rawGates = [...topLevelGates, ...keptCluster];
      }
    } else {
      rawGates = topLevelGates ?? [];
    }
    next.gates = rawGates.map((g) => c.GateNodeSchema.parse(c.sanitizeLegacyGateNode(g)));
    const evalCtx = {
      compensationMatrices: ws.compensationMatrices,
      unmixingModels: ws.unmixingModels,
      uncompensatedDataset: next.raw,
    };
    registerEvalContext(next.data, evalCtx);
    c.evaluateGateDag(next.data, next.gates, {
      transforms: next.transforms ?? ws.transforms,
      ...evalCtx,
    });
    return next;
  });
  if (remaining.size) {
    const removedSet = new Set(saved.removedEventKeys ?? []);
    const unexpected = [...remaining].filter((s) => !s.eventKey || !removedSet.has(s.eventKey));
    if (unexpected.length > 0) {
      warnings?.push(
        `Ignored ${unexpected.length} extra sample${unexpected.length === 1 ? '' : 's'} not referenced by this workspace.`,
      );
    }
  }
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
    removedEventKeys: saved.removedEventKeys,
    views: Object.fromEntries(Object.entries(views ?? {}).map(([k, v]) => [k, parseView(v)])),
    restored: { index, gateId, exclude: !!exclude, disabledComp },
  };
}
