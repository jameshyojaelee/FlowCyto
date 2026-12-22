import { SeededRng } from '@flowcyto/cyto-data';
import { describe, expect, it } from 'vitest';
import {
  assignEventsToFlowSomCodebook,
  computeClusterDifferentialStats,
  concatenateCohort,
  runCohortHighDim,
  trainFlowSomCodebook,
  type CohortHighDimResult,
  type CohortSampleInput,
  type FlowSomCodebook,
} from '../src/cohort-dimred.js';
import {
  computeExactKnnGraph,
  computeKnnGraph,
  runFlowSom,
  runLeidenClustering,
  runUmap,
  type KnnGraph,
} from '../src/dimred.js';
import { transformColumn } from '../src/transforms.js';
import type { FcsDataset, TransformSpec } from '../src/types.js';

interface ChannelSpec {
  name: string;
  stain?: string;
  range?: number;
  isScatterOrTime?: boolean;
}

function makeDataset(sampleName: string, channels: ChannelSpec[], columns: Float32Array[]): FcsDataset {
  return {
    version: 'FCS3.1',
    keywords: {},
    channels: channels.map((c, i) => ({
      index: i + 1,
      name: c.name,
      stain: c.stain ?? '',
      label: c.stain ? `${c.stain} (${c.name})` : c.name,
      range: c.range ?? 262144,
      bits: 32,
      amplification: [0, 0],
      gain: 1,
      isScatterOrTime: c.isScatterOrTime ?? false,
    })),
    columns,
    eventCount: columns[0].length,
    modality: 'conventional',
    byteOrder: 'LE',
    dataType: 'F',
    delimiter: '/',
    sampleName,
  };
}

const PANEL: ChannelSpec[] = [
  { name: 'FSC-A', isScatterOrTime: true },
  { name: 'FITC-A', stain: 'CD3' },
  { name: 'PE-A', stain: 'CD19' },
  { name: 'APC-A', stain: 'CD56' },
  { name: 'BV421-A', stain: 'CD14' },
  { name: 'BV605-A', stain: 'CD25' },
];
/** Median intensity for CD3, CD19, CD56, CD14, CD25 in T, B, NK, monocyte populations */
const POPULATIONS = [
  [30000, 150, 150, 150, 900],
  [150, 30000, 150, 150, 900],
  [150, 150, 30000, 150, 900],
  [150, 150, 150, 30000, 900],
];
const B_CELL = 1;
const NK = 2;

interface SimulatedSample extends CohortSampleInput {
  /** Ground-truth population per event */
  truth: Int32Array;
}

function simulateSample(
  rng: SeededRng,
  meta: { sampleId: string; condition?: string; donor?: string },
  n: number,
  fractions: number[],
  bCellCd25 = 900,
): SimulatedSample {
  const truth = new Int32Array(n);
  const columns = PANEL.map(() => new Float32Array(n));
  for (let i = 0; i < n; i++) {
    let r = rng.next();
    let pop = 0;
    while (pop < fractions.length - 1 && r >= fractions[pop]) r -= fractions[pop++];
    truth[i] = pop;
    columns[0][i] = rng.normal(90000, 9000);
    for (let j = 0; j < 5; j++) {
      const med = j === 4 && pop === B_CELL ? bCellCd25 : POPULATIONS[pop][j];
      columns[j + 1][i] = rng.logNormal(med, 0.35);
    }
  }
  return { ...meta, sampleName: meta.sampleId, dataset: makeDataset(meta.sampleId, PANEL, columns), truth };
}

/** Matched-donor cohort; treatment multiplies the NK fraction and B-cell CD25, with donor-level noise. */
function simulateCohort(
  seed: number,
  opts: { donors: number; events: number; nkFold: number; cd25Fold: number },
): SimulatedSample[] {
  const rng = new SeededRng(seed);
  const out: SimulatedSample[] = [];
  for (let k = 1; k <= opts.donors; k++) {
    const nkBase = 0.08 * Math.exp(rng.normal(0, 0.15));
    const bBase = 0.2 * Math.exp(rng.normal(0, 0.1));
    for (const condition of ['Baseline', 'Treated']) {
      const treated = condition === 'Treated';
      const nk = nkBase * (treated ? opts.nkFold : 1) * Math.exp(rng.normal(0, 0.08));
      const b = bBase * Math.exp(rng.normal(0, 0.08));
      const mono = 0.15 * Math.exp(rng.normal(0, 0.08));
      const cd25 = 900 * (treated ? opts.cd25Fold : 1) * Math.exp(rng.normal(0, 0.05));
      out.push(
        simulateSample(
          rng,
          { sampleId: `D${k}_${condition}`, condition, donor: `D${k}` },
          opts.events,
          [1 - nk - b - mono, b, nk, mono],
          cd25,
        ),
      );
    }
  }
  return out;
}

/** Cluster holding most sampled events of a ground-truth population, plus that population's recovery. */
function clusterOfPopulation(
  result: CohortHighDimResult,
  samples: SimulatedSample[],
  population: number,
): { cluster: number; recall: number; precision: number } {
  const votes = new Array<number>(result.clusterCount).fill(0);
  let total = 0;
  for (let i = 0; i < result.concat.totalEvents; i++) {
    const s = samples[result.concat.sampleIndices[i]];
    if (s.truth[result.concat.eventIndices[i]] !== population) continue;
    votes[result.clusterIds[i]]++;
    total++;
  }
  const cluster = votes.indexOf(Math.max(...votes));
  return {
    cluster,
    recall: votes[cluster] / total,
    precision: votes[cluster] / result.clusterSizes[cluster],
  };
}

function simulateMatrix(kind: 'clusters' | 'noise' | 'duplicates', n: number, d: number, seed: number): Float64Array {
  const rng = new SeededRng(seed);
  const centers = Array.from({ length: 12 }, () => Array.from({ length: d }, () => rng.normal(0, 3)));
  const data = new Float64Array(n * d);
  for (let i = 0; i < n; i++) {
    const c = centers[Math.floor(rng.next() * centers.length)];
    for (let f = 0; f < d; f++) {
      if (kind === 'noise') data[i * d + f] = rng.normal();
      else if (kind === 'clusters') data[i * d + f] = c[f] + rng.normal();
      else data[i * d + f] = Math.round((c[f] + rng.normal()) / 3);
    }
  }
  return data;
}

/** Fraction of returned neighbors at least as close as the true k-th neighbor (tie-safe), + row invariants. */
function knnRecall(exact: KnnGraph, approx: KnnGraph, n: number, k: number): number {
  let hits = 0;
  for (let i = 0; i < n; i++) {
    const row = approx.knnIdx.subarray(i * k, (i + 1) * k);
    const dist = approx.knnDist.subarray(i * k, (i + 1) * k);
    if (row.includes(i) || row.includes(-1) || new Set(row).size !== k) throw new Error(`Bad kNN row ${i}`);
    for (let m = 1; m < k; m++) if (dist[m] < dist[m - 1]) throw new Error(`Unsorted kNN row ${i}`);
    const kth = exact.knnDist[i * k + k - 1];
    for (let m = 0; m < k; m++) if (dist[m] <= kth) hits++;
  }
  return hits / (n * k);
}

describe('Seeded NN-Descent kNN graph', () => {
  it('reaches >= 92% recall vs exact brute force at n=1000 and is identical across repeated runs', () => {
    const n = 1000;
    const k = 15;
    const shapes = [
      ['clusters', 10],
      ['noise', 10],
      ['noise', 30],
      ['duplicates', 4],
    ] as const;
    const recalls = shapes.map(([kind, d]) => {
      const data = simulateMatrix(kind, n, d, 7);
      const first = computeKnnGraph(data, n, d, k, 42);
      const second = computeKnnGraph(data, n, d, k, 42);
      expect(second.knnIdx).toEqual(first.knnIdx);
      expect(second.knnDist).toEqual(first.knnDist);
      const recall = knnRecall(computeExactKnnGraph(data, n, d, k), first, n, k);
      console.log(`NN-Descent recall n=${n} d=${d} k=${k} ${kind}: ${(recall * 100).toFixed(2)}%`);
      return recall;
    });
    for (const recall of recalls) expect(recall).toBeGreaterThanOrEqual(0.92);
    // Structureless 30-D noise is not solved perfectly, which shows the approximate path really ran
    expect(recalls[2]).toBeLessThan(1);
  });

  it('stays exact up to 512 events', () => {
    const data = simulateMatrix('noise', 512, 12, 3);
    expect(computeKnnGraph(data, 512, 12, 15, 1)).toEqual(computeExactKnnGraph(data, 512, 12, 15));
  });

  it('keeps UMAP, FlowSOM, and Leiden deterministic above the exact-kNN limit', () => {
    const ds = simulateSample(new SeededRng(5), { sampleId: 'S' }, 1500, [0.5, 0.2, 0.15, 0.15]).dataset;
    const opts = { maxEvents: 900, nEpochs: 20, seed: 9 };
    expect(runUmap(ds, opts).embedding).toEqual(runUmap(ds, opts).embedding);
    expect(runFlowSom(ds, opts).clusterIds).toEqual(runFlowSom(ds, opts).clusterIds);
    expect(runLeidenClustering(ds, opts).clusterIds).toEqual(runLeidenClustering(ds, opts).clusterIds);
  });
});

describe('concatenateCohort', () => {
  const rng = new SeededRng(11);
  const mix = [0.5, 0.2, 0.15, 0.15];
  const sizes = [1000, 3000, 6000];
  const samples = sizes.map((n, i) =>
    simulateSample(rng, { sampleId: `S${i}`, condition: i === 0 ? 'A' : 'B', donor: `D${i}` }, n, mix),
  );

  it('subsamples equally or proportionally with exact event provenance', () => {
    const equal = concatenateCohort(samples, { eventsPerSample: 500, mode: 'equal', seed: 3 });
    expect(equal.sampleSummaries.map((s) => s.sampledCount)).toEqual([500, 500, 500]);
    const proportional = concatenateCohort(samples, { eventsPerSample: 500, mode: 'proportional', seed: 3 });
    expect(proportional.sampleSummaries.map((s) => s.sampledCount)).toEqual([150, 450, 900]);

    for (const res of [equal, proportional]) {
      expect(res.totalEvents).toBe(1500);
      expect(res.channels).toEqual(['FITC-A', 'PE-A', 'APC-A', 'BV421-A', 'BV605-A']);
      const d = res.channels.length;
      const seen = new Set<string>();
      for (let j = 0; j < d; j++) {
        // Every value must equal the transform of the raw event that provenance points to
        const full = samples.map((s) => transformColumn(s.dataset.columns[j + 1], res.transforms[res.channels[j]]));
        for (let i = 0; i < res.totalEvents; i++) {
          if (res.data[i * d + j] !== full[res.sampleIndices[i]][res.eventIndices[i]]) {
            throw new Error(`Provenance mismatch at row ${i}, channel ${res.channels[j]}`);
          }
          seen.add(`${res.sampleIndices[i]}:${res.eventIndices[i]}`);
        }
      }
      expect(seen.size).toBe(1500);
    }
    expect(concatenateCohort(samples, { eventsPerSample: 500, mode: 'equal', seed: 3 })).toEqual(equal);
  });

  it('honors masks, maxTotalEvents, and small samples', () => {
    const mask = new Uint8Array(3000).map((_, i) => (i % 10 === 0 ? 1 : 0));
    const masked = [samples[0], { ...samples[1], mask }, samples[2]];
    const equal = concatenateCohort(masked, { eventsPerSample: 500 });
    expect(equal.sampleSummaries.map((s) => [s.eligibleCount, s.sampledCount])).toEqual([
      [1000, 500],
      [300, 300],
      [6000, 500],
    ]);
    expect(equal.warnings.join(' ')).toMatch(/fewer than 500 eligible events.*S1/);
    for (let i = 0; i < equal.totalEvents; i++) {
      if (equal.sampleIndices[i] === 1) expect(equal.eventIndices[i] % 10).toBe(0);
    }
    const capped = concatenateCohort(masked, { mode: 'proportional', maxTotalEvents: 100 });
    expect(capped.totalEvents).toBe(100);
    expect(concatenateCohort(masked, { mode: 'equal', maxTotalEvents: 100 }).totalEvents).toBe(99);
  });

  it('resolves markers across detectors, shares one transform, and rejects ambiguous input', () => {
    const swapped = {
      ...samples[1],
      dataset: {
        ...samples[1].dataset,
        channels: samples[1].dataset.channels.map((c) =>
          c.stain === 'CD3'
            ? { ...c, name: 'PE-A', label: 'CD3 (PE-A)', range: 4194304 }
            : c.stain === 'CD19'
              ? { ...c, name: 'FITC-A', label: 'CD19 (FITC-A)' }
              : c,
        ),
      },
    };
    const res = concatenateCohort([samples[0], swapped], { channels: ['CD3'], eventsPerSample: 200 });
    expect(res.channels).toEqual(['CD3']);
    expect(res.transforms.CD3).toMatchObject({ type: 'logicle', T: 4194304 });
    // CD3 is column 1 in both files even though its detector name differs
    const expected = transformColumn(swapped.dataset.columns[1], res.transforms.CD3);
    for (let i = 200; i < 400; i++) expect(res.data[i]).toBe(expected[res.eventIndices[i]]);

    // A transform keyed by the requested marker applies even though the channel is reported by detector
    const spec: TransformSpec = { type: 'arcsinh', cofactor: 77 };
    for (const key of ['CD3', 'FITC-A']) {
      const byKey = concatenateCohort(samples, { channels: ['CD3'], transforms: { [key]: spec } });
      expect(byKey.transforms).toEqual({ 'FITC-A': spec });
    }

    expect(concatenateCohort([samples[0], swapped], { channels: ['FITC-A'] }).warnings.join(' ')).toMatch(
      /different marker labels/,
    );
    expect(() => concatenateCohort(samples, { channels: ['CD999'] })).toThrow(/missing from cohort sample/);
    expect(() => concatenateCohort([samples[0], samples[0]])).toThrow(/Duplicate cohort sampleId/);
    expect(() => concatenateCohort([{ ...samples[0], mask: new Uint8Array(3) }])).toThrow(/Mask length/);
  });
});

describe('Persistent FlowSOM codebook', () => {
  it('reproduces every cluster with 0-event drift after JSON serialize -> parse -> project', () => {
    const samples = simulateCohort(21, { donors: 2, events: 2500, nkFold: 2, cd25Fold: 1 });
    // Non-finite values must be handled identically in training and projection
    samples[0].dataset.columns[1].fill(Number.NaN, 0, 200);
    const mask = new Uint8Array(2500).map((_, i) => (i % 3 === 0 ? 0 : 1));
    samples[1].mask = mask;
    const result = runCohortHighDim(samples, {
      eventsPerSample: 1200,
      embeddingMethod: 'pca',
      metaClusters: 8,
      gridSize: 7,
      seed: 17,
    });
    const codebook = JSON.parse(JSON.stringify(result.codebook)) as FlowSomCodebook;
    expect(codebook).toEqual(result.codebook);

    const projected = samples.map((s) => assignEventsToFlowSomCodebook(s.dataset, codebook, { mask: s.mask }));
    let drift = 0;
    for (let i = 0; i < result.concat.totalEvents; i++) {
      const got = projected[result.concat.sampleIndices[i]].clusterIds[result.concat.eventIndices[i]];
      if (got !== result.clusterIds[i]) drift++;
    }
    expect(drift).toBe(0);
    expect(result.clusterSizes.filter((v) => v > 0).length).toBeGreaterThanOrEqual(4);

    expect(projected[1].assignedCount).toBe(mask.reduce((a, b) => a + b, 0));
    expect(projected[1].clusterCounts.reduce((a, b) => a + b, 0)).toBe(projected[1].assignedCount);
    expect(projected[1].clusterIds.every((c, i) => c >= 0 === (mask[i] !== 0))).toBe(true);
  });

  it('is independent of chunk boundaries and of the projected sample composition', () => {
    const rng = new SeededRng(31);
    const big = simulateSample(rng, { sampleId: 'big' }, 70000, [0.4, 0.3, 0.2, 0.1]);
    const { codebook } = runCohortHighDim([big], { eventsPerSample: 1000, embeddingMethod: 'pca', metaClusters: 4 });
    const full = assignEventsToFlowSomCodebook(big.dataset, codebook!);
    const tail = makeDataset('tail', PANEL, big.dataset.columns.map((c) => c.slice(65000)));
    expect(assignEventsToFlowSomCodebook(tail, codebook!).clusterIds).toEqual(full.clusterIds.slice(65000));
  });

  it('maps SOM nodes without training events to their nearest populated metacluster', () => {
    const rng = new SeededRng(8);
    const n = 60;
    const data = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
      const c = i < n / 2 ? 0.2 : 0.8;
      data[i * 2] = rng.normal(c, 0.03);
      data[i * 2 + 1] = rng.normal(c, 0.03);
    }
    const unit: TransformSpec = { type: 'linear', min: 0, max: 1 };
    const codebook = trainFlowSomCodebook(data, n, 2, {
      channels: ['M1', 'M2'],
      transforms: { M1: unit, M2: unit },
      gridSize: 10,
      metaClusters: 2,
      seed: 4,
    });
    const training = makeDataset(
      'train',
      [{ name: 'M1' }, { name: 'M2' }],
      [0, 1].map((j) => Float32Array.from({ length: n }, (_, i) => data[i * 2 + j])),
    );
    const populated = [...new Set(assignEventsToFlowSomCodebook(training, codebook).nodeIds)];
    const empty = codebook.nodeToMetaCluster.map((_, u) => u).filter((u) => !populated.includes(u));
    expect(empty.length).toBeGreaterThan(0);
    const w = codebook.codebookWeights;
    const distSq = (a: number, b: number) => (w[a][0] - w[b][0]) ** 2 + (w[a][1] - w[b][1]) ** 2;
    for (const u of empty) {
      const nearest = populated.reduce((best, p) => (distSq(u, p) < distSq(u, best) ? p : best));
      expect(codebook.nodeToMetaCluster[u]).toBe(codebook.nodeToMetaCluster[nearest]);
    }
    expect(new Set(empty.map((u) => codebook.nodeToMetaCluster[u])).size).toBe(2);
  });

  it('rejects samples lacking a codebook channel and malformed codebooks', () => {
    const s = simulateSample(new SeededRng(2), { sampleId: 'S' }, 600, [0.4, 0.2, 0.2, 0.2]);
    const codebook = runCohortHighDim([s], { embeddingMethod: 'pca', gridSize: 4, metaClusters: 4 }).codebook!;
    const noCd3 = makeDataset('noCd3', PANEL.slice(2), s.dataset.columns.slice(2));
    expect(() => assignEventsToFlowSomCodebook(noCd3, codebook)).toThrow(/lacks FlowSOM codebook channel "FITC-A"/);
    expect(() =>
      assignEventsToFlowSomCodebook(s.dataset, { ...codebook, nodeToMetaCluster: [0] }),
    ).toThrow(/Invalid FlowSOM codebook/);
    expect(() =>
      assignEventsToFlowSomCodebook(s.dataset, { ...codebook, schemaVersion: 2 as unknown as 1 }),
    ).toThrow(/schemaVersion/);
  });
});

describe('runCohortHighDim + computeClusterDifferentialStats', () => {
  const options = { eventsPerSample: 1500, embeddingMethod: 'pca', metaClusters: 4, seed: 42 } as const;
  const arms = { baselineCondition: 'Baseline', treatmentCondition: 'Treated' };

  it('detects a planted NK expansion and a planted B-cell CD25 shift across donors', () => {
    const samples = simulateCohort(101, { donors: 6, events: 4000, nkFold: 2.5, cd25Fold: 2 });
    const result = runCohortHighDim(samples, options);
    const nk = clusterOfPopulation(result, samples, NK);
    const b = clusterOfPopulation(result, samples, B_CELL);
    for (const hit of [nk, b]) {
      expect(hit.recall).toBeGreaterThan(0.95);
      expect(hit.precision).toBeGreaterThan(0.95);
    }

    for (let s = 0; s < samples.length; s++) {
      expect(result.sampleClusterCounts[s].reduce((x, y) => x + y, 0)).toBe(1500);
      expect(result.sampleClusterPct[s].reduce((x, y) => x + y, 0)).toBeCloseTo(100, 9);
    }
    expect(result.conditionSummary.map((c) => [c.condition, c.sampleIds.length, c.sampledCount])).toEqual([
      ['Baseline', 6, 9000],
      ['Treated', 6, 9000],
    ]);

    for (const paired of [false, true]) {
      const stats = computeClusterDifferentialStats(result, { ...arms, paired });
      const da = stats.differentialAbundance[nk.cluster];
      expect(da.nBaseline).toBe(6);
      expect(da.deltaPct).toBeGreaterThan(5);
      expect(da.log2FoldChange).toBeGreaterThan(1);
      expect(da.log2FoldChange).toBeLessThan(1.7);
      expect(da.qValue!).toBeLessThan(0.05);
      expect(da.qValue!).toBeGreaterThanOrEqual(da.pValue!);
      expect(da.deltaPct).toBe(Math.max(...stats.differentialAbundance.map((r) => r.deltaPct)));

      const ds = stats.differentialState.find((r) => r.cluster === b.cluster && r.channel === 'BV605-A')!;
      expect(ds.deltaMedian!).toBeGreaterThan(0.03);
      expect(ds.qValue!).toBeLessThan(0.05);
      const top = stats.differentialState.reduce((x, y) => ((y.pValue ?? 1) < (x.pValue ?? 1) ? y : x));
      expect([top.cluster, top.channel]).toEqual([b.cluster, 'BV605-A']);
    }
  });

  it('reports no significant abundance change when nothing was planted', () => {
    const samples = simulateCohort(202, { donors: 6, events: 4000, nkFold: 1, cd25Fold: 1 });
    const stats = computeClusterDifferentialStats(runCohortHighDim(samples, options), arms);
    expect(stats.differentialAbundance.every((r) => r.pValue !== null && r.qValue! >= 0.05)).toBe(true);
  });

  it('matches SciPy t-tests and treats donors, not repeated samples, as replicates', () => {
    const cohort = (conditions: string[], donors: Array<string | undefined>, pct: number[]): CohortHighDimResult => {
      const rng = new SeededRng(1);
      const samples = conditions.map((condition, i) =>
        simulateSample(rng, { sampleId: `s${i}`, condition, donor: donors[i] }, 100, [0.4, 0.3, 0.2, 0.1]),
      );
      const res = runCohortHighDim(samples, { embeddingMethod: 'pca', metaClusters: 2, gridSize: 3 });
      return { ...res, sampleClusterPct: pct.map((p) => [p, 100 - p]) };
    };
    const base = [10.2, 11.5, 9.1, 12.3];
    const labels = (b: number, t: number) => [
      ...new Array<string>(b).fill('Baseline'),
      ...new Array<string>(t).fill('Treated'),
    ];
    const none = new Array<undefined>(9).fill(undefined);

    // scipy.stats.ttest_ind(treated, base, equal_var=False)
    const welch = computeClusterDifferentialStats(
      cohort(labels(4, 5), none, [...base, 24.8, 27.9, 22.4, 30.1, 26.0]),
      arms,
    );
    expect(welch.differentialAbundance[0].pValue! / 4.817386693242938e-5).toBeCloseTo(1, 9);

    // scipy.stats.ttest_rel / ttest_ind on the same matched values
    const donors = ['a', 'b', 'c', 'd'];
    const matched = cohort(labels(4, 4), [...donors, ...donors], [...base, 10.9, 12.9, 9.0, 13.6]);
    const pairedRes = computeClusterDifferentialStats(matched, { ...arms, paired: true });
    expect(pairedRes.differentialAbundance[0].pValue).toBeCloseTo(0.09656947053788596, 10);
    const unpaired = computeClusterDifferentialStats(matched, arms);
    expect(unpaired.differentialAbundance[0].pValue).toBeCloseTo(0.5387665487423694, 10);
    expect(unpaired.warnings.join(' ')).toMatch(/consider paired/);

    // Two wells of one donor per arm are one replicate, so no p-value can be claimed
    const wells = computeClusterDifferentialStats(
      cohort(labels(2, 2), ['a', 'a', 'b', 'b'], [10, 11, 30, 31]),
      arms,
    );
    expect(wells.differentialAbundance[0]).toMatchObject({ nBaseline: 1, nTreatment: 1, pValue: null, qValue: null });
    expect(wells.differentialAbundance[0].deltaPct).toBeCloseTo(20, 9);
    expect(wells.warnings.join(' ')).toMatch(/Fewer than 2 independent replicates/);

    // A cluster absent from one arm keeps a finite fold change
    const absent = computeClusterDifferentialStats(cohort(labels(2, 2), none, [0, 0, 5, 6]), arms);
    expect(Number.isFinite(absent.differentialAbundance[0].log2FoldChange)).toBe(true);

    expect(() => computeClusterDifferentialStats(matched, { ...arms, baselineCondition: 'Nope' })).toThrow(
      /No cohort samples with condition "Nope"/,
    );
  });

  it('runs 10,000-event UMAP + FlowSOM quickly, and supports Leiden cohorts', () => {
    const rng = new SeededRng(77);
    const samples = Array.from({ length: 5 }, (_, i) =>
      simulateSample(rng, { sampleId: `S${i}` }, 2500, [0.5, 0.2, 0.15, 0.15]),
    );
    const start = performance.now();
    const result = runCohortHighDim(samples, { eventsPerSample: 2000, embeddingMethod: 'umap', metaClusters: 8 });
    const elapsed = performance.now() - start;
    console.log(`10,000-event cohort UMAP + FlowSOM: ${(elapsed / 1000).toFixed(2)} s`);
    expect(result.concat.totalEvents).toBe(10000);
    expect(result.embedding).toHaveLength(2);
    expect(result.embedding.every((axis) => axis.length === 10000 && axis.every(Number.isFinite))).toBe(true);
    expect(result.clusterSizes.reduce((a, b) => a + b, 0)).toBe(10000);
    expect(elapsed).toBeLessThan(25_000);

    const leiden = runCohortHighDim(samples, { eventsPerSample: 200, embeddingMethod: 'pca', clusterMethod: 'leiden' });
    expect(leiden.codebook).toBeUndefined();
    expect(leiden.clusterSizes.reduce((a, b) => a + b, 0)).toBe(1000);
  });
});
