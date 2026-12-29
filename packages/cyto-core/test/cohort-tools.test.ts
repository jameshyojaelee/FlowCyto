import { SeededRng } from '@flowcyto/cyto-data';
import { describe, expect, it } from 'vitest';
import { classifySampleRole } from '../src/agentic.js';
import { computeWasserstein1D } from '../src/batch-norm.js';
import { parseWorkspaceJson, serializeWorkspaceJson } from '../src/codecs/workspace.js';
import { assignEventsToFlowSomCodebook } from '../src/cohort-dimred.js';
import { oneWayAnova, pairedTTest, type SampleMetadataRow } from '../src/cohort-stats.js';
import { CYTO_TOOL_NAMES, executeCytoTool, type CytoToolContext } from '../src/tools.js';
import { transformColumn } from '../src/transforms.js';
import type { FcsDataset, FlowCytoWorkspace, GateNode, TransformSpec } from '../src/types.js';

const MARKERS = [
  { name: 'FITC-A', stain: 'CD3' },
  { name: 'PE-A', stain: 'CD19' },
  { name: 'APC-A', stain: 'CD56' },
];
const LOGICLE: TransformSpec = { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 };
/** Median CD3, CD19, CD56 of T, B and NK cells */
const POPULATIONS = [
  [20000, 150, 150],
  [150, 20000, 150],
  [150, 150, 20000],
];

function makeDataset(sampleName: string, columns: Float32Array[]): FcsDataset {
  return {
    version: 'FCS3.1',
    keywords: {},
    channels: [{ name: 'FSC-A', stain: '' }, ...MARKERS].map((c, i) => ({
      index: i + 1,
      name: c.name,
      stain: c.stain,
      label: c.stain || c.name,
      range: 262144,
      bits: 32,
      amplification: [0, 0],
      gain: 1,
      isScatterOrTime: i === 0,
    })),
    columns,
    eventCount: columns[0].length,
    modality: 'conventional',
    byteOrder: 'LE',
    dataType: 'F',
    delimiter: '|',
    sampleName,
  };
}

/** Lognormal T/B/NK mixture; gain and offset per marker imitate a batch effect */
function simulate(
  name: string,
  seed: number,
  options: { n?: number; nk?: number; gain?: number[]; offset?: number } = {},
): FcsDataset {
  const n = options.n ?? 600;
  const nk = options.nk ?? 0.2;
  const rng = new SeededRng(seed);
  const columns = Array.from({ length: 4 }, () => new Float32Array(n));
  for (let i = 0; i < n; i++) {
    const u = rng.next();
    const pop = u < nk ? 2 : u < nk + 0.25 ? 1 : 0;
    columns[0][i] = rng.normal(90000, 9000);
    POPULATIONS[pop].forEach((med, j) => {
      columns[j + 1][i] = rng.logNormal(med, 0.3) * (options.gain?.[j] ?? 1) + (options.offset ?? 0);
    });
  }
  return makeDataset(name, columns);
}

/** Exactly `positive` of `n` events above the CD56 gate */
function withPositives(name: string, positive: number, n = 200): FcsDataset {
  const columns = Array.from({ length: 4 }, () => new Float32Array(n).fill(100));
  columns[3].fill(5000, 0, positive);
  return makeDataset(name, columns);
}

const NK_GATE: GateNode = {
  id: 'nk',
  name: 'NK',
  parentId: null,
  type: 'range',
  xChannel: 'APC-A',
  min: 1000,
  max: 262144,
  coordinateSpace: 'raw',
};

function makeContext(datasets: FcsDataset[], extra: Partial<FlowCytoWorkspace> = {}): CytoToolContext {
  return {
    datasets: new Map(datasets.map((d) => [d.sampleName, d])),
    workspace: {
      schemaVersion: '1.0.0',
      id: 'ws',
      name: 'Cohort',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      groups: [{ id: 'all_samples', name: 'All Samples', color: '#3b82f6' }],
      samples: [],
      gates: [],
      compensationMatrices: [],
      unmixingModels: [],
      layouts: [],
      transforms: {},
      provenance: [],
      ...extra,
    },
  };
}

const row = (sampleId: string, condition: string, extra: Partial<SampleMetadataRow> = {}): SampleMetadataRow => ({
  sampleId,
  sampleName: sampleId,
  condition,
  ...extra,
});
const run = (name: 'cohort_highdim' | 'batch_normalize' | 'cohort_stats', input: unknown, ctx: CytoToolContext) =>
  executeCytoTool(name, input, ctx) as any;

describe('cohort tool registry', () => {
  it('registers the three cohort tools and rejects unknown or invalid input', () => {
    expect(CYTO_TOOL_NAMES).toHaveLength(24);
    const ctx = makeContext([simulate('a', 1)]);
    expect(() => run('cohort_highdim', { sampelIds: ['a'] }, ctx)).toThrow(/unrecognized/i);
    expect(() => run('cohort_highdim', { metaClusters: 1 }, ctx)).toThrow();
    expect(() => run('batch_normalize', {}, ctx)).toThrow();
    expect(() => run('cohort_stats', { design: 't-test' }, ctx)).toThrow();
  });
});

describe('cohort_highdim', () => {
  const donors = ['D1', 'D2', 'D3'];
  const datasets = donors.flatMap((d, i) => [
    simulate(`${d}_rest`, 10 + i, { nk: 0.1 + 0.01 * i }),
    simulate(`${d}_stim`, 20 + i, { nk: 0.33 + 0.02 * i }),
  ]);
  const sampleMetadata = donors.flatMap((d) => [
    row(`${d}_rest`, 'Rest', { donor: d }),
    row(`${d}_stim`, 'Stim', { donor: d }),
  ]);
  // Every event is used, so projecting the full samples must reproduce the training clusters
  const input = { eventsPerSample: 600, embeddingMethod: 'pca', metaClusters: 3, saveCodebook: true };

  it('persists a codebook that reproduces every cluster count after a workspace JSON roundtrip', () => {
    const ctx = makeContext(datasets, { sampleMetadata });
    const res = run('cohort_highdim', input, ctx);
    expect(res).toMatchObject({ totalEvents: 3600, channels: MARKERS.map((m) => m.name), codebookSaved: true });
    expect(res.clusterSizes.reduce((a: number, b: number) => a + b, 0)).toBe(3600);
    expect(res.heatmapMedians).toHaveLength(3);
    expect(res.heatmapZScores).toHaveLength(3);
    expect(JSON.parse(JSON.stringify(res))).toEqual(JSON.parse(JSON.stringify(run('cohort_highdim', input, ctx))));
    expect(ctx.workspace.flowSomCodebooks).toHaveLength(1);

    const reloaded = parseWorkspaceJson(serializeWorkspaceJson(ctx.workspace));
    expect(reloaded.flowSomCodebooks).toEqual(ctx.workspace.flowSomCodebooks);
    expect(reloaded.provenance.at(-1)).toMatchObject({ tool: 'cohort_highdim', actor: 'ai' });
    datasets.forEach((ds, i) => {
      const projected = assignEventsToFlowSomCodebook(ds, reloaded.flowSomCodebooks![0].codebook);
      expect(projected.clusterCounts).toEqual(res.sampleSummaries[i].clusterCounts);
    });
  });

  it('finds the planted NK expansion with a donor-paired test and leaves the workspace alone by default', () => {
    const ctx = makeContext(datasets, { sampleMetadata });
    const res = run(
      'cohort_highdim',
      { ...input, saveCodebook: undefined, baselineCondition: 'Rest', treatmentCondition: 'Stim', paired: true },
      ctx,
    );
    expect(res).toMatchObject({ codebookSaved: false, differentialTest: 'paired' });
    const nk = res.differentialAbundance.reduce((a: any, b: any) => (b.deltaPct > a.deltaPct ? b : a));
    expect(nk.nBaseline).toBe(3);
    expect(nk.deltaPct).toBeGreaterThan(18);
    expect(nk.deltaPct).toBeLessThan(30);
    expect(nk.qValue).toBeLessThan(0.05);
    expect(res.differentialState).toHaveLength(9);
    expect(ctx.workspace.flowSomCodebooks).toBeUndefined();
    expect(ctx.workspace.provenance).toEqual([]);
  });

  it('restricts to a gate and rejects unusable requests', () => {
    const ctx = makeContext(datasets.slice(0, 2), { gates: [NK_GATE] });
    const gated = run('cohort_highdim', { ...input, gateId: 'nk', includeEventData: true }, ctx);
    const expected = datasets.slice(0, 2).map((d) => d.columns[3].filter((v) => v >= 1000).length);
    expect(gated.sampleSummaries.map((s: any) => s.eligibleCount)).toEqual(expected);
    expect(gated.eventData.clusterIds).toHaveLength(gated.totalEvents);
    expect(() => run('cohort_highdim', { gateId: 'nope' }, ctx)).toThrow(/not found/);
    expect(() => run('cohort_highdim', { baselineCondition: 'Rest' }, ctx)).toThrow(/both/);
    expect(() => run('cohort_highdim', { saveCodebook: true, clusterMethod: 'leiden' }, ctx)).toThrow(/flowsom/);
    expect(() => run('cohort_highdim', { sampleIds: ['D1_rest', 'D1_rest'] }, ctx)).toThrow(/more than once/);
  });
});

describe('batch_normalize', () => {
  const effect = { gain: [1.8, 0.55, 1.6], offset: 100 };
  const anchorA = simulate('anchorA', 1, { n: 3000 });
  const anchorB = simulate('anchorB', 2, { n: 3000, ...effect });
  // Held out: never seen by the fit
  const studyA = simulate('studyA', 3, { n: 3000 });
  const studyB = simulate('studyB', 4, { n: 3000, ...effect });
  const context = (extra: Partial<FlowCytoWorkspace> = {}) =>
    makeContext([anchorA, anchorB, studyA, studyB], extra);
  const anchorBatchMap = { A: 'anchorA', B: 'anchorB' };
  const emd = (a: FcsDataset, b: FcsDataset, column: number) =>
    computeWasserstein1D(transformColumn(a.columns[column], LOGICLE), transformColumn(b.columns[column], LOGICLE));

  it('reduces between-batch EMD on held-out samples and persists the model', () => {
    const ctx = context({ sampleMetadata: [row('studyA', 'x', { batch: 'A' }), row('studyB', 'x', { batch: 'B' })] });
    const before = studyB.columns[1].slice();
    const res = run('batch_normalize', { anchorBatchMap, sampleIds: ['studyA', 'studyB'], numClusters: 3 }, ctx);
    expect(res.normalizedSamples.map((s: any) => [s.outputSampleId, s.batchId])).toEqual([
      ['studyA_norm', 'A'],
      ['studyB_norm', 'B'],
    ]);
    for (const c of res.anchorEmd.channels) expect(c.emdAfter).toBeLessThan(c.emdBefore * 0.3);
    for (const column of [1, 2, 3]) {
      const after = emd(ctx.datasets.get('studyA_norm')!, ctx.datasets.get('studyB_norm')!, column);
      expect(after).toBeLessThan(emd(studyA, studyB, column) * 0.5);
    }
    expect(ctx.datasets.get('studyB')!.columns[1]).toEqual(before);
    expect(res.clusterAbundanceWarning).toBeNull();

    const reloaded = parseWorkspaceJson(serializeWorkspaceJson(ctx.workspace));
    expect(reloaded.batchNormModels).toEqual(ctx.workspace.batchNormModels);
    expect(reloaded.batchNormModels![0].id).toBe(res.modelId);
  });

  it('normalizes in place once, and only fits when no samples are given', () => {
    const ctx = context();
    expect(run('batch_normalize', { anchorBatchMap }, ctx).normalizedSamples).toEqual([]);
    expect(ctx.datasets.size).toBe(4);
    const input = { anchorBatchMap, sampleBatchMap: { studyB: 'B' }, inPlace: true };
    expect(run('batch_normalize', input, ctx).normalizedSamples[0].outputSampleId).toBe('studyB');
    expect(ctx.datasets.get('studyB')).not.toBe(studyB);
    expect(() => run('batch_normalize', input, ctx)).toThrow(/Already batch-normalized/);
  });

  it('warns when anchor cluster shares disagree between batches', () => {
    const skewed = simulate('skewed', 5, { n: 3000, nk: 0.02 });
    const rich = simulate('rich', 6, { n: 3000, nk: 0.5 });
    const res = run(
      'batch_normalize',
      // More clusters than cell types, so some split by batch
      { anchorBatchMap: { A: 'skewed', B: 'rich' }, numClusters: 8 },
      makeContext([skewed, rich]),
    );
    expect(res.maxClusterAbundanceCv).toBeGreaterThan(0.5);
    expect(res.clusterAbundanceWarning).toMatch(/heuristic/);
  });

  it('never guesses a batch, and changes nothing when it fails', () => {
    const ctx = context();
    expect(() => run('batch_normalize', { anchorBatchMap, sampleIds: ['studyA'] }, ctx)).toThrow(/No batch known/);
    expect(() => run('batch_normalize', { anchorBatchMap, sampleBatchMap: { studyA: 'C' } }, ctx)).toThrow(/"C"/);
    expect(() => run('batch_normalize', { anchorBatchMap: { A: 'anchorA', B: 'anchorA' } }, ctx)).toThrow(/own anchor/);
    expect(ctx.workspace.batchNormModels).toBeUndefined();
    expect(ctx.datasets.size).toBe(4);
  });

  it('keeps normalized copies out of default cohorts but links them to their source metadata', () => {
    const sampleMetadata = [row('studyA', 'x', { batch: 'A' }), row('studyB', 'y', { batch: 'B' })];
    const ctx = context({ sampleMetadata, gates: [NK_GATE] });
    run('batch_normalize', { anchorBatchMap, sampleIds: ['studyA', 'studyB'] }, ctx);
    const design = 'two-group-unpaired';
    expect(run('cohort_stats', { design }, ctx).samples.map((s: any) => s.sampleId)).toEqual(['studyA', 'studyB']);
    const normalized = run('cohort_stats', { design, sampleIds: ['studyA_norm', 'studyB_norm'] }, ctx);
    expect(normalized.samples.map((s: any) => s.condition)).toEqual(['x', 'y']);
    expect(() =>
      run('cohort_stats', { design, sampleIds: ['studyA', 'studyA_norm', 'studyB'] }, ctx),
    ).toThrow(/only one copy/);

    // An original evicted from the cache must not be silently replaced by its normalized copy
    ctx.datasets.delete('studyA');
    expect(() => run('cohort_stats', { design }, ctx)).toThrow(/pass sampleIds/);
    expect(() => run('cohort_highdim', {}, ctx)).toThrow(/pass sampleIds/);
    const mixed = run('cohort_stats', { design, sampleIds: ['studyA_norm', 'studyB'] }, ctx);
    expect(mixed.warnings.join(' ')).toMatch(/not comparable/);
  });
});

describe('cohort_stats', () => {
  // Positive events out of 200, so % parent is half of each number
  const counts = { ctrl: [20, 24, 30, 26], low: [30, 36, 38, 40], high: [60, 70, 66, 74] };
  const pct = (g: keyof typeof counts) => counts[g].map((c) => c / 2);
  const groups = Object.keys(counts) as Array<keyof typeof counts>;
  const datasets = groups.flatMap((g) => counts[g].map((c, i) => withPositives(`${g}${i}`, c)));
  const sampleMetadata = groups.flatMap((g) => counts[g].map((_, i) => row(`${g}${i}`, g, { donor: `D${i}` })));
  const context = (extra: Partial<FlowCytoWorkspace> = {}) =>
    makeContext(datasets, { gates: [NK_GATE], sampleMetadata, ...extra });

  it('runs a donor-paired test on % parent', () => {
    const ctx = context();
    const input = { design: 'two-group-paired', baselineCondition: 'ctrl', treatmentCondition: 'high' };
    const res = run('cohort_stats', input, ctx);
    const direct = pairedTTest(pct('high'), pct('ctrl'));
    expect(res).toMatchObject({ test: 'paired-t', metric: 'pctParent' });
    expect(res.rows[0]).toMatchObject({ feature: 'NK', gateId: 'nk', n: 4 });
    expect(res.rows[0].valuesBySample.high1).toBeCloseTo(35, 10);
    expect(res.rows[0].delta).toBeCloseTo(21.25, 10);
    expect(res.rows[0].pValue).toBeCloseTo(direct.pValue!, 12);
    expect(run('cohort_stats', { ...input, nonParametric: true }, ctx).test).toBe('wilcoxon-signed-rank');
    // P0-FC-7: cohort_stats records provenance entries for auditability
    expect(ctx.workspace.provenance.length).toBe(2);
    expect(ctx.workspace.provenance.every((p) => p.tool === 'cohort_stats')).toBe(true);
  });

  it('runs ANOVA with Tukey or Dunnett, and Kruskal-Wallis', () => {
    const ctx = context();
    const values = Object.fromEntries(groups.map((g) => [g, pct(g)]));
    const tukey = run('cohort_stats', { design: 'multi-group-anova', postHoc: 'tukey' }, ctx);
    const direct = oneWayAnova(values, { postHoc: 'tukey' });
    expect(tukey.postHocMethod).toBe('tukey-kramer');
    expect(tukey.rows[0].statistic).toBeCloseTo(direct.f!, 8);
    expect(tukey.rows[0].comparisons).toHaveLength(3);
    tukey.rows[0].comparisons.forEach((c: any, i: number) =>
      expect(c.adjustedPValue).toBeCloseTo(direct.comparisons[i].pValue, 10),
    );
    const dunnett = run(
      'cohort_stats',
      { design: 'multi-group-anova', postHoc: 'dunnett', baselineCondition: 'ctrl' },
      ctx,
    );
    expect(dunnett.rows[0].comparisons.map((c: any) => c.groupB)).toEqual(['ctrl', 'ctrl']);
    expect(run('cohort_stats', { design: 'multi-group-kruskal' }, ctx).test).toBe('kruskal-wallis');
  });

  it('tests MFI per channel and leaves out undefined values instead of using 0', () => {
    const child: GateNode = { ...NK_GATE, id: 'child', name: 'Child', parentId: 'nk' };
    const ctx = makeContext([withPositives('a', 0), withPositives('b', 40), withPositives('c', 50)], {
      gates: [NK_GATE, child],
    });
    const metadata = [
      { sampleId: 'a', condition: 'x' },
      { sampleId: 'b', condition: 'x' },
      { sampleId: 'c', condition: 'y' },
    ];
    const res = run('cohort_stats', { design: 'two-group-unpaired', metadata }, ctx);
    expect(res.rows.map((r: any) => Object.keys(r.valuesBySample))).toEqual([['a', 'b', 'c'], ['b', 'c']]);
    expect(res.warnings.join(' ')).toMatch(/empty parent/);
    expect(ctx.workspace.sampleMetadata).toBeUndefined();
    const mfi = run(
      'cohort_stats',
      { design: 'two-group-unpaired', metadata, metric: 'mfi', channels: ['CD56'], gateIds: ['nk'] },
      ctx,
    );
    expect(mfi.rows).toHaveLength(1);
    expect(mfi.rows[0]).toMatchObject({ channel: 'CD56', valuesBySample: { b: 5000, c: 5000 } });
  });

  it('reports missing metadata, conditions and gates', () => {
    const design = 'two-group-unpaired';
    expect(() => run('cohort_stats', { design }, context({ sampleMetadata: undefined }))).toThrow(/metadata/);
    expect(() => run('cohort_stats', { design }, context({ gates: [] }))).toThrow(/gate/);
    expect(() => run('cohort_stats', { design }, context())).toThrow(/3 conditions/);
    expect(() => run('cohort_stats', { design, sampleIds: ['ctrl0', 'nope'] }, context())).toThrow(/not found/);
  });

  it('R12-P0-3 & R09-P0-1: forwards aggregateByDonor and defaults to collapsing technical replicates by donor', () => {
    const repDatasets: FcsDataset[] = [];
    const repMeta: SampleMetadataRow[] = [];
    for (const [donor, cond, pos] of [
      ['D1', 'Ctrl', 60],
      ['D2', 'Ctrl', 68],
      ['D3', 'Drug', 80],
      ['D4', 'Drug', 88],
    ] as const) {
      for (let r = 1; r <= 4; r++) {
        const id = `${donor}_r${r}`;
        repDatasets.push(withPositives(id, pos + (r % 2 === 0 ? 2 : -2)));
        repMeta.push(row(id, cond, { donor }));
      }
    }
    const ctx = makeContext(repDatasets, { gates: [NK_GATE], sampleMetadata: repMeta });
    const byDefault = run('cohort_stats', { design: 'two-group-unpaired', baselineCondition: 'Ctrl', treatmentCondition: 'Drug' }, ctx);
    expect(byDefault.rows[0].n).toBe(4);
    const explicitTrue = run('cohort_stats', { design: 'two-group-unpaired', baselineCondition: 'Ctrl', treatmentCondition: 'Drug', aggregateByDonor: true }, ctx);
    expect(explicitTrue.rows[0].n).toBe(4);
    const explicitFalse = run('cohort_stats', { design: 'two-group-unpaired', baselineCondition: 'Ctrl', treatmentCondition: 'Drug', aggregateByDonor: false }, ctx);
    expect(explicitFalse.rows[0].n).toBe(16);
    expect(explicitFalse.warnings.join('\n')).toMatch(/Pseudoreplication warning/i);
    expect(ctx.workspace.provenance.at(-1)?.params).toMatchObject({ aggregateByDonor: false });
  });

  it('R12-P0-4 & R12-P1-8: analyze_study forwards baselineIds/treatmentIds/excludeQc and classifies underscore FMO names', () => {
    const a1 = simulate('Tube_A1.fcs', 101, { nk: 0.12 });
    const a2 = simulate('Tube_A2.fcs', 102, { nk: 0.14 });
    const b1 = simulate('Tube_B1.fcs', 103, { nk: 0.45 });
    const b2 = simulate('Tube_B2.fcs', 104, { nk: 0.48 });
    const ctx = makeContext([a1, a2, b1, b2], { gates: [NK_GATE] });
    const res = executeCytoTool(
      'analyze_study',
      {
        baselineIds: ['Tube_A1.fcs', 'Tube_A2.fcs'],
        treatmentIds: ['Tube_B1.fcs', 'Tube_B2.fcs'],
        excludeQc: false,
      },
      ctx,
    ) as any;
    expect(res.comparison).toBeDefined();
    expect(res.populationStats.find((s: any) => s.gateId === 'root')?.count).toBe(600);

    // Underscore-delimited FACSDiva & suffix FMO filenames must classify as 'fmo'
    expect(classifySampleRole(withPositives('A1_FMO_CCR7_BV605.fcs', 5))).toBe('fmo');
    expect(classifySampleRole(withPositives('CCR7_FMO.fcs', 5))).toBe('fmo');
    expect(classifySampleRole(withPositives('FMO_PD-1.fcs', 5))).toBe('fmo');
  });
});
