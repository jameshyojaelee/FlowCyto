import { SeededRng } from '@flowcyto/cyto-data';
import { describe, expect, it } from 'vitest';
import {
  applyCytoNorm,
  assertValidCytoNormModel,
  computeWasserstein1D,
  DEFAULT_CYTONORM_QUANTILES,
  fitCytoNormModel,
  type CytoNormModel,
} from '../src/batch-norm.js';
import { CytoNormModelSchema } from '../src/codecs/workspace.js';
import {
  benjaminiHochberg,
  kruskalWallis,
  mannWhitneyU,
  oneWayAnova,
  pairedTTest,
  runCohortStatisticalSuite,
  welchTTest,
  wilcoxonSignedRank,
  type SampleMetadataRow,
} from '../src/cohort-stats.js';
import { transformColumn } from '../src/transforms.js';
import type { ChannelMeta, FcsDataset, TransformSpec } from '../src/types.js';

// ---------------------------------------------------------------------------
// Synthetic two-batch cytometry
// ---------------------------------------------------------------------------

const MARKERS = ['FITC-A', 'PE-A', 'APC-A', 'BV421-A', 'BV605-A'];
const LOGICLE: TransformSpec = { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 };
const STIM_MARKER = 4;

/** Median raw intensity of CD3, CD19, CD4, CD8 and an activation marker */
const POPULATIONS: Record<string, number[]> = {
  cd4: [8000, 200, 12000, 150, 600],
  cd8: [8000, 200, 150, 15000, 500],
  b: [150, 20000, 150, 150, 900],
  mono: [300, 300, 2500, 200, 2500],
  nk: [200, 150, 150, 1500, 700],
};
const HEALTHY = { cd4: 0.42, cd8: 0.23, b: 0.15, mono: 0.12, nk: 0.08 };
const STIMULATED = { cd4: 0.3, cd8: 0.35, b: 0.15, mono: 0.12, nk: 0.08 };

interface Distortion {
  gain: number[];
  offset: number[];
}
const BATCHES: Record<string, Distortion> = {
  A: { gain: [1, 1, 1, 1, 1], offset: [0, 0, 0, 0, 0] },
  B: { gain: [1.8, 0.55, 1.6, 0.6, 1.9], offset: [150, -80, 200, -60, 120] },
};

function channelMeta(name: string, index: number): ChannelMeta {
  return {
    index,
    name,
    stain: '',
    label: name,
    range: 262144,
    bits: 32,
    amplification: [0, 0],
    gain: 1,
    isScatterOrTime: name === 'FSC-A' || name === 'Time',
  };
}

function makeDataset(names: string[], columns: Float32Array[], sampleName = 'sample'): FcsDataset {
  return {
    version: 'FCS3.1',
    keywords: { $CYT: 'synthetic' },
    channels: names.map((name, i) => channelMeta(name, i + 1)),
    columns,
    eventCount: columns[0].length,
    modality: 'conventional',
    byteOrder: 'LE',
    dataType: 'F',
    delimiter: '|',
    sampleName,
  };
}

function simulate(
  batch: Distortion,
  options: { stimulated?: boolean; seed: number; n?: number; populationGain?: Record<string, number> },
): { dataset: FcsDataset; populations: string[] } {
  const n = options.n ?? 12_000;
  const rng = new SeededRng(options.seed);
  const mix = Object.entries(options.stimulated ? STIMULATED : HEALTHY);
  const columns = Array.from({ length: MARKERS.length + 2 }, () => new Float32Array(n));
  const populations: string[] = [];
  for (let e = 0; e < n; e++) {
    let u = rng.next();
    const pop = (mix.find(([, f]) => (u -= f) < 0) ?? mix[mix.length - 1])[0];
    populations.push(pop);
    columns[0][e] = rng.normal(90_000, 12_000);
    POPULATIONS[pop].forEach((base, j) => {
      const activated = options.stimulated && j === STIM_MARKER && (pop === 'cd4' || pop === 'cd8');
      const signal = rng.logNormal(activated ? base * 4 : base, 0.3) + rng.normal(0, 40);
      const gain = batch.gain[j] * (j === STIM_MARKER ? (options.populationGain?.[pop] ?? 1) : 1);
      columns[j + 1][e] = signal * gain + batch.offset[j];
    });
    columns[MARKERS.length + 1][e] = e;
  }
  return { dataset: makeDataset(['FSC-A', ...MARKERS, 'Time'], columns), populations };
}

/** Transformed values of one marker, optionally for one simulated population */
function analysisValues(ds: FcsDataset, marker: number, populations?: string[], pop?: string) {
  const col = transformColumn(ds.columns[marker + 1], LOGICLE);
  return populations ? col.filter((_, i) => populations[i] === pop) : col;
}

function average(values: ArrayLike<number>): number {
  let s = 0;
  for (let i = 0; i < values.length; i++) s += values[i];
  return s / values.length;
}

const bitsOf = (ds: FcsDataset): Uint32Array[] =>
  ds.columns.map((c) => new Uint32Array(c.buffer, c.byteOffset, c.length));

describe('CytoNorm batch normalization', () => {
  const anchorA = simulate(BATCHES.A, { seed: 1 }).dataset;
  const anchorB = simulate(BATCHES.B, { seed: 2 }).dataset;
  const model = fitCytoNormModel({
    anchorControlsByBatch: { A: anchorA, B: anchorB },
    channels: MARKERS,
  });
  // Study samples never seen by the fit
  const study = {
    healthyA: simulate(BATCHES.A, { seed: 11 }),
    healthyB: simulate(BATCHES.B, { seed: 12 }),
    stimA: simulate(BATCHES.A, { seed: 13, stimulated: true }),
    stimB: simulate(BATCHES.B, { seed: 14, stimulated: true }),
  };
  const normalized = {
    healthyA: applyCytoNorm(study.healthyA.dataset, 'A', model),
    healthyB: applyCytoNorm(study.healthyB.dataset, 'B', model),
    stimA: applyCytoNorm(study.stimA.dataset, 'A', model),
    stimB: applyCytoNorm(study.stimB.dataset, 'B', model),
  };

  it('reduces held-out between-batch EMD by at least 75% on every channel', () => {
    const report: Record<string, string> = {};
    for (const [a, b] of [
      ['healthyA', 'healthyB'],
      ['stimA', 'stimB'],
    ] as const) {
      MARKERS.forEach((name, j) => {
        const before = computeWasserstein1D(
          analysisValues(study[a].dataset, j),
          analysisValues(study[b].dataset, j),
        );
        const after = computeWasserstein1D(
          analysisValues(normalized[a].dataset, j),
          analysisValues(normalized[b].dataset, j),
        );
        expect(before).toBeGreaterThan(0.05); // the distortion is not trivial
        report[`${a}/${b} ${name}`] = `${(100 * (1 - after / before)).toFixed(1)}%`;
        expect(1 - after / before, `${a} vs ${b}, ${name}`).toBeGreaterThanOrEqual(0.75);
      });
    }
    console.info('Held-out CytoNorm EMD reduction', report);
    for (const name of MARKERS) {
      expect(model.alignment[name].emdReduction).toBeGreaterThanOrEqual(0.75);
      expect(model.alignment[name].emdAfter).toBeLessThan(model.alignment[name].emdBefore);
      expect(normalized.healthyB.channelShifts[name].emdReduction).toBe(
        model.alignment[name].byBatch[1].emdReduction,
      );
    }
  });

  it('preserves the Healthy vs Stimulated effect relative to undistorted truth', () => {
    const effect = (
      stim: FcsDataset,
      stimPop: string[],
      healthy: FcsDataset,
      healthyPop: string[],
      pop: string,
    ) =>
      average(analysisValues(stim, STIM_MARKER, stimPop, pop)) -
      average(analysisValues(healthy, STIM_MARKER, healthyPop, pop));
    const { healthyA, healthyB, stimA, stimB } = study;
    for (const pop of Object.keys(POPULATIONS)) {
      // Batch A is undistorted, so its raw data carries the true effect.
      const truth = effect(stimA.dataset, stimA.populations, healthyA.dataset, healthyA.populations, pop);
      const effects = {
        withinB: effect(normalized.stimB.dataset, stimB.populations, normalized.healthyB.dataset, healthyB.populations, pop),
        // Fully confounded with batch before normalization
        acrossBatches: effect(normalized.stimB.dataset, stimB.populations, normalized.healthyA.dataset, healthyA.populations, pop),
      };
      const responds = pop === 'cd4' || pop === 'cd8';
      if (responds) expect(truth).toBeGreaterThan(0.13);
      for (const value of Object.values(effects)) {
        expect(Math.abs(value - truth), pop).toBeLessThan(responds ? 0.1 * truth : 0.006);
      }
    }
  });

  it('gives bit-identical output after a JSON roundtrip of the model', () => {
    const text = JSON.stringify(model);
    const restored = JSON.parse(text) as CytoNormModel;
    expect(restored).toEqual(model);
    expect(JSON.stringify(restored)).toBe(text);
    const again = applyCytoNorm(study.stimB.dataset, 'B', restored);
    expect(bitsOf(again.dataset)).toEqual(bitsOf(normalized.stimB.dataset));
    expect(again.clusterAssignments).toEqual(normalized.stimB.clusterAssignments);
    expect(again.channelShifts).toEqual(normalized.stimB.channelShifts);
  });

  it('is deterministic for a seed and independent of batch key order', () => {
    const swapped = fitCytoNormModel({
      anchorControlsByBatch: { B: anchorB, A: anchorA },
      channels: MARKERS,
    });
    expect(JSON.stringify(swapped)).toBe(JSON.stringify(model));
  });

  it('leaves the input, metadata and un-normalized channels untouched', () => {
    const input = simulate(BATCHES.B, { seed: 12 }).dataset;
    const before = bitsOf(input).map((c) => c.slice());
    const { dataset } = applyCytoNorm(input, 'B', model);
    expect(bitsOf(input)).toEqual(before);
    expect(dataset.channels).toEqual(input.channels);
    expect(dataset.keywords).toEqual(input.keywords);
    for (const idx of [0, MARKERS.length + 1]) {
      expect(bitsOf(dataset)[idx]).toEqual(before[idx]);
    }
    for (let j = 1; j <= MARKERS.length; j++) {
      expect(dataset.columns[j]).not.toBe(input.columns[j]);
      expect(dataset.columns[j].every(Number.isFinite)).toBe(true);
    }
  });

  it('corrects population-specific batch effects that a single cluster cannot', () => {
    // Batch B brightens the activation marker 2.5x in CD4 cells but dims it in CD8 cells.
    const populationGain = { cd4: 2.5, cd8: 0.5 };
    const anchors = { A: anchorA, B: simulate(BATCHES.A, { seed: 2, populationGain }).dataset };
    const test = simulate(BATCHES.A, { seed: 12, populationGain });
    const reference = study.healthyA;
    const residual = (numClusters: number): { emd: number; maxCv: number } => {
      const m = fitCytoNormModel({ anchorControlsByBatch: anchors, channels: MARKERS, numClusters });
      const a = applyCytoNorm(reference.dataset, 'A', m).dataset;
      const b = applyCytoNorm(test.dataset, 'B', m).dataset;
      const emd = Math.max(
        ...['cd4', 'cd8'].map((pop) =>
          computeWasserstein1D(
            analysisValues(a, STIM_MARKER, reference.populations, pop),
            analysisValues(b, STIM_MARKER, test.populations, pop),
          ),
        ),
      );
      return { emd, maxCv: Math.max(...m.clusterAbundanceCv) };
    };
    const matched = residual(5); // one cluster per population
    const single = residual(1);
    const modestOverSplit = residual(8);
    const extremeOverSplit = residual(20);
    console.info(
      'Population-specific batch effect (k: 5, 1, 8, 20)',
      matched,
      single,
      modestOverSplit,
      extremeOverSplit,
    );
    expect(matched.emd).toBeLessThan(0.005);
    expect(single.emd).toBeGreaterThan(10 * matched.emd);
    // FlowSOM + all-node UPGMA absorbs modest surplus clusters (k = 8 on 5 populations) onto
    // empty topological bridge nodes without batch-splitting (matching R FlowSOM 2.18.0 / CytoNorm),
    // whereas extreme over-clustering (k = 20) splits shifted populations and is flagged by CV.
    expect(modestOverSplit.emd).toBeLessThan(0.005);
    expect(modestOverSplit.maxCv).toBeLessThan(0.1);
    expect(matched.maxCv).toBeLessThan(0.1);
    expect(extremeOverSplit.maxCv).toBeGreaterThan(3 * matched.maxCv);
  });

  it('does not distort bright cells of a marker that is negative in the anchors', () => {
    // Marker 4 is pure noise in both anchors; 30% of stimulated cells reach a median of 5000.
    const simulateNegative = (gain: number, offset: number, stimulated: boolean, seed: number) => {
      const { dataset } = simulate(BATCHES.A, { seed });
      const rng = new SeededRng(seed + 1000);
      const bright: number[] = [];
      const column = dataset.columns[STIM_MARKER + 1];
      for (let e = 0; e < column.length; e++) {
        const isBright = stimulated && rng.next() < 0.3;
        if (isBright) bright.push(e);
        column[e] = ((isBright ? rng.logNormal(5000, 0.4) : 0) + rng.normal(0, 40)) * gain + offset;
      }
      return { dataset, bright };
    };
    const brightValues = (ds: FcsDataset, bright: number[]) => {
      const all = analysisValues(ds, STIM_MARKER);
      return bright.map((e) => all[e]);
    };
    const stimA = simulateNegative(1, 0, true, 23);
    const truth = brightValues(stimA.dataset, stimA.bright);
    const report: Record<string, string> = {};
    for (const [gain, offset] of [
      [1.9, 120],
      [0.55, -80],
      [1.9, 0],
      [0.55, 0],
    ]) {
      const m = fitCytoNormModel({
        anchorControlsByBatch: {
          A: simulateNegative(1, 0, false, 21).dataset,
          B: simulateNegative(gain, offset, false, 22).dataset,
        },
        channels: MARKERS,
      });
      const stimB = simulateNegative(gain, offset, true, 24);
      const a = brightValues(applyCytoNorm(stimA.dataset, 'A', m).dataset, stimA.bright);
      const b = brightValues(applyCytoNorm(stimB.dataset, 'B', m).dataset, stimB.bright);
      const before = computeWasserstein1D(truth, brightValues(stimB.dataset, stimB.bright));
      const after = computeWasserstein1D(a, b);
      report[`gain ${gain}, offset ${offset}`] = `${before.toFixed(3)} -> ${after.toFixed(3)}`;
      // Anchors cannot reveal the batch effect at intensities they never reach, so the gap may not
      // shrink (an offset seen near zero can add ~10%). It must not blow up: extrapolating the
      // fitted noise-width ratio instead widened it up to 6-fold.
      expect(after).toBeLessThan(1.2 * before);
      // The goal sits between the batches, so neither may land further from truth than B started.
      for (const batch of [a, b]) {
        expect(Math.abs(average(batch) - average(truth))).toBeLessThan(1.1 * before);
      }
    }
    console.info('Bright-cell EMD for an anchor-negative marker', report);
  });

  describe('spline mapping', () => {
    const unit: TransformSpec = { type: 'linear', min: 0, max: 1 };
    const quantiles = [0, 0.25, 0.5, 0.75, 1];
    const fitOne = (a: number[], b: number[], transform: TransformSpec = unit) =>
      fitCytoNormModel({
        anchorControlsByBatch: {
          A: makeDataset(['X'], [Float32Array.from(a)]),
          B: makeDataset(['X'], [Float32Array.from(b)]),
        },
        channels: ['X'],
        transforms: { X: transform },
        numClusters: 1,
        quantiles,
      });
    const warp = (m: CytoNormModel, values: number[], batch = 'A') =>
      Array.from(
        applyCytoNorm(makeDataset(['X'], [Float32Array.from(values)]), batch, m).dataset.columns[0],
      );

    it('matches R splinefun(method = "monoH.FC") inside and stays linear outside', () => {
      // Goal is mean(A, B) = c(0, 2, 2.6, 14.6, 16.7) at x = c(0, 1, 2, 4, 7)
      const m = fitOne([0, 1, 2, 4, 7], [0, 3, 3.2, 25.2, 26.4]);
      // R: splinefun(c(0,1,2,4,7), c(0,2,2.6,14.6,16.7), method="monoH.FC")(c(.3,1.5,2.2,3.7,5,6.9))
      const expected = [
        0.684436119615, 2.173126128252, 3.17030622849, 13.48950660913, 15.962594999564, 16.659642063441,
      ];
      warp(m, [0.3, 1.5, 2.2, 3.7, 5, 6.9]).forEach((v, i) => expect(v).toBeCloseTo(expected[i], 5));
      const slope = 16.7 / 7;
      expect(warp(m, [-1, 9])[0]).toBeCloseTo(-slope, 5);
      expect(warp(m, [-1, 9])[1]).toBeCloseTo(16.7 + 2 * slope, 5);
    });

    it('is strictly increasing with tied quantiles and bounded tail slopes', () => {
      const m = fitOne([0, 0, 0, 5, 6], [0, 0, 0, 0, 400]);
      const spline = m.batches[0].globalSplines[0];
      expect(spline.x).toHaveLength(3);
      expect(spline.tailSlope).toBe(5);
      const grid = Array.from({ length: 401 }, (_, i) => -2 + i * 0.025);
      for (const batch of ['A', 'B']) {
        const out = warp(m, grid, batch);
        for (let i = 1; i < out.length; i++) expect(out[i]).toBeGreaterThan(out[i - 1]);
      }
    });

    it('passes non-finite values through and keeps ranks below a log floor', () => {
      const m = fitOne([10, 100, 1000, 2000, 9000], [20, 200, 2000, 4000, 18000], { type: 'log10' });
      const out = warp(m, [Number.NaN, Infinity, -5, 0, 0.5, 1, 100]);
      expect(out[0]).toBeNaN();
      expect(out[1]).toBe(Infinity);
      for (let i = 3; i < out.length; i++) expect(out[i]).toBeGreaterThan(out[i - 1]);
    });

    it('reports null EMD reduction and leaves data unchanged for identical batches', () => {
      const m = fitOne([1, 2, 3, 4, 5], [1, 2, 3, 4, 5]);
      expect(m.alignment.X.emdReduction).toBeNull();
      const { dataset, channelShifts } = applyCytoNorm(
        makeDataset(['X'], [Float32Array.from([0, 1.5, 9])]),
        'B',
        m,
      );
      expect(Array.from(dataset.columns[0])).toEqual([0, 1.5, 9]);
      expect(channelShifts.X.emdReduction).toBeUndefined();
      expect(channelShifts.X.meanDelta).toBeCloseTo(0, 12);
    });
  });

  it('falls back to the global spline where a cluster lacks anchor events', () => {
    const tiny = simulate(BATCHES.B, { seed: 5, n: 60 }).dataset;
    const m = fitCytoNormModel({
      anchorControlsByBatch: { A: anchorA, B: tiny },
      channels: MARKERS,
      numClusters: 8,
    });
    for (const batch of m.batches) {
      for (const c of batch.clusters) expect(c.source).toBe('global');
    }
    expect(m.goalQuantiles.every((g) => g === null)).toBe(true);
    expect(applyCytoNorm(tiny, 'B', m).dataset.eventCount).toBe(60);
  });

  it('rejects unusable input with a clear error', () => {
    const anchors = { A: anchorA, B: anchorB };
    const fit = (extra: Partial<Parameters<typeof fitCytoNormModel>[0]>) => () =>
      fitCytoNormModel({ anchorControlsByBatch: anchors, channels: MARKERS, ...extra });
    expect(fit({ anchorControlsByBatch: { A: anchorA } })).toThrow(/at least 2 batches/);
    expect(fit({ channels: ['nope'] })).toThrow(/not found/);
    expect(fit({ channels: ['PE-A', 'PE-A'] })).toThrow(/duplicate/);
    expect(fit({ numClusters: 0 })).toThrow(/numClusters/);
    expect(fit({ quantiles: [0.5] })).toThrow(/quantiles/);
    expect(fit({ transforms: { 'PE-A': { type: 'linear', min: 1, max: 1 } } })).toThrow(/degenerate/);
    expect(() => applyCytoNorm(anchorA, 'C', model)).toThrow(/Batch "C"/);
  });

  it('computes exact Wasserstein-1 distances', () => {
    expect(computeWasserstein1D([0, 1, 3], [5, 6, 8])).toBeCloseTo(5, 12);
    // Unequal sizes: scipy.stats.wasserstein_distance([0, 1], [0, 1, 5]) = 1.5
    expect(computeWasserstein1D([1, 0], [5, 0, 1])).toBeCloseTo(1.5, 12);
    expect(computeWasserstein1D([2, 2, 2], [2])).toBe(0);
    expect(computeWasserstein1D([0, Number.NaN, 1], [1, 2])).toBeCloseTo(1, 12);
    expect(computeWasserstein1D([], [1])).toBeNaN();
  });

  describe('CytoNorm R07 hardening', () => {
    it('prevents phantom population hallucination under 10-batch anchor dropout and leaves dropped clusters identity-mapped', () => {
      const unit: TransformSpec = { type: 'linear', min: 0, max: 1 };
      const rng = new SeededRng(101);
      const anchorMap: Record<string, FcsDataset> = {};
      for (let b = 0; b < 10; b++) {
        const n = 2000;
        const col = new Float32Array(n);
        const hasPop2 = b < 9;
        for (let i = 0; i < n; i++) {
          const isPop2 = hasPop2 && i >= 1800;
          col[i] = (isPop2 ? 0.85 : 0.25) + rng.normal(0, 0.03);
        }
        anchorMap[`B${b}`] = makeDataset(['X'], [col]);
      }
      const m = fitCytoNormModel({
        anchorControlsByBatch: anchorMap,
        channels: ['X'],
        transforms: { X: unit },
        numClusters: 2,
        seed: 42,
      });
      const b9 = m.batches.find((x) => x.batchId === 'B9')!;
      const countsB9 = b9.clusters.map((c) => c.anchorEvents).sort((a, b) => a - b);
      // Zero phantom Pop-2 cells fabricated from Batch 9's Pop-1 upper tail
      expect(countsB9).toEqual([0, 2000]);
      const dropped = b9.clusters.find((c) => c.anchorEvents === 0)!;
      expect(dropped.source).toBe('identity');
      expect(Math.max(...m.clusterAbundanceCv)).toBeCloseTo(0.3514, 2);
      expect(m.warnings?.some((w) => w.includes('0.3'))).toBe(true);
      expect(m.warnings?.some((w) => w.includes('dropout/0-count'))).toBe(true);
      expect(m.warnings?.some((w) => w.includes('identity-mapped'))).toBe(true);
    });

    it('keeps both peaks in place when a marker is positive in about half of the events', () => {
      // Same instrument, same two peaks; the anchors differ only in 49% versus 51% positive events
      const twoPeaks = (positive: number, offset: number, seed: number) => {
        const rng = new SeededRng(seed);
        const isPositive = Array.from({ length: 4000 }, (_, i) => i < 4000 * positive);
        const lineage = isPositive.map((_, i) => rng.normal(i % 5 < 2 ? 3000 : 200, 60) + offset);
        const marker = isPositive.map((p) => rng.normal(p ? 2000 : 100, 60) + offset);
        return { isPositive, ds: makeDataset(['L', 'M'], [lineage, marker].map((c) => Float32Array.from(c))) };
      };
      for (const offset of [0, 200]) {
        for (const spec of [LOGICLE, { type: 'arcsinh', cofactor: 150 }] satisfies TransformSpec[]) {
          const model = fitCytoNormModel({
            anchorControlsByBatch: { A: twoPeaks(0.49, 0, 1).ds, B: twoPeaks(0.51, offset, 2).ds },
            channels: ['L', 'M'],
            transforms: { L: spec, M: spec },
            numClusters: 5,
          });
          const peaks = (['A', 'B'] as const).map((batch, i) => {
            const { ds, isPositive } = twoPeaks(0.5, i * offset, 3 + i);
            const out = applyCytoNorm(ds, batch, model).dataset.columns[1];
            return [average(out.filter((_, e) => !isPositive[e])), average(out.filter((_, e) => isPositive[e]))];
          });
          expect(Math.abs(peaks[0][0] - peaks[1][0]), `negative peak, ${spec.type}, offset ${offset}`).toBeLessThan(50);
          expect(Math.abs(peaks[0][1] - peaks[1][1]), `positive peak, ${spec.type}, offset ${offset}`).toBeLessThan(50);
        }
      }
    });

    it('pins boundary limits to eliminate bright-cell offset extrapolation blowup on anchor-negative markers', () => {
      const makeIfng = (gain: number, offset: number, stimulated: boolean, seed: number) => {
        const { dataset } = simulate(BATCHES.A, { seed, n: 4000 });
        const rng = new SeededRng(seed + 500);
        const bright: number[] = [];
        const col = dataset.columns[STIM_MARKER + 1];
        for (let e = 0; e < col.length; e++) {
          const isBright = stimulated && rng.next() < 0.2;
          if (isBright) bright.push(e);
          col[e] = ((isBright ? rng.logNormal(20_000, 0.35) : 0) + rng.normal(0, 50)) * gain + offset;
        }
        return { dataset, bright };
      };
      // Offset-only (+400) and opposing (gain=0.6, offset=+350) regimes that blew up 4.2x-72.7x without limit pinning
      for (const [gain, offset] of [
        [1.0, 400],
        [0.6, 350],
      ]) {
        const ancA = makeIfng(1, 0, false, 31).dataset;
        const ancB = makeIfng(gain, offset, false, 32).dataset;
        const m = fitCytoNormModel({
          anchorControlsByBatch: { A: ancA, B: ancB },
          channels: MARKERS,
          numClusters: 5,
          seed: 42,
        });
        const sA = makeIfng(1, 0, true, 33);
        const sB = makeIfng(gain, offset, true, 34);
        const nA = applyCytoNorm(sA.dataset, 'A', m);
        const nB = applyCytoNorm(sB.dataset, 'B', m);
        const brightA = sA.bright.map((e) => transformColumn(nA.dataset.columns[STIM_MARKER + 1], LOGICLE)[e]);
        const brightB = sB.bright.map((e) => transformColumn(nB.dataset.columns[STIM_MARKER + 1], LOGICLE)[e]);
        const emd = computeWasserstein1D(brightA, brightB);
        expect(emd).toBeLessThan(0.03);
        expect(nB.channelShifts[MARKERS[STIM_MARKER]].anchorEmdReduction).toBeDefined();
        expect(nB.channelShifts[MARKERS[STIM_MARKER]].extrapolatedFraction).toBeGreaterThanOrEqual(0);
      }
    });

    it('separates clusterChannels from normalized markers to prevent stimulated cluster-switching and roundtrips via schema', () => {
      const lineage = MARKERS.slice(0, 4);
      const makeConfounded = (stim: boolean, batchB: boolean, seed: number) => {
        const { dataset, populations } = simulate(BATCHES.A, { seed, n: 4000 });
        const rng = new SeededRng(seed + 700);
        const actCol = dataset.columns[STIM_MARKER + 1];
        for (let e = 0; e < dataset.eventCount; e++) {
          const pop = populations[e];
          let act = pop === 'mono' ? rng.logNormal(15_000, 0.25) : rng.logNormal(300, 0.3);
          if (stim && pop === 'cd4') act = rng.logNormal(16_000, 0.25);
          if (batchB) act *= pop === 'mono' ? 2.5 : 0.4;
          actCol[e] = act;
        }
        return { dataset, populations };
      };
      const ancA = makeConfounded(false, false, 41).dataset;
      const ancB = makeConfounded(false, true, 42).dataset;
      const m = fitCytoNormModel({
        anchorControlsByBatch: { A: ancA, B: ancB },
        channels: MARKERS,
        clusterChannels: lineage,
        numClusters: 5,
        seed: 42,
      });
      expect(m.clusterChannels).toEqual(lineage);
      expect(CytoNormModelSchema.safeParse(JSON.parse(JSON.stringify(m))).success).toBe(true);

      const stimB = makeConfounded(true, true, 43);
      const ancBRes = applyCytoNorm(ancB, 'B', m);
      const stimBRes = applyCytoNorm(stimB.dataset, 'B', m);
      // Determine which cluster represents monocytes in unstimulated anchor B
      const monoCounts = new Map<number, number>();
      const ancBPops = makeConfounded(false, true, 42).populations;
      for (let e = 0; e < ancBPops.length; e++) {
        if (ancBPops[e] === 'mono') {
          const c = ancBRes.clusterAssignments[e];
          monoCounts.set(c, (monoCounts.get(c) ?? 0) + 1);
        }
      }
      const monoCluster = [...monoCounts.entries()].sort((a, b) => b[1] - a[1])[0][0];
      let cd4Total = 0;
      let cd4InMono = 0;
      for (let e = 0; e < stimB.populations.length; e++) {
        if (stimB.populations[e] === 'cd4') {
          cd4Total++;
          if (stimBRes.clusterAssignments[e] === monoCluster) cd4InMono++;
        }
      }
      expect(cd4InMono / cd4Total).toBeLessThan(0.02);
    });

    it('uses 99 default quantiles for trimodal fidelity, local tol against spike/tiny-range collapse, and pre-filters NaNs before subsampling', () => {
      expect(DEFAULT_CYTONORM_QUANTILES).toHaveLength(99);
      const rng = new SeededRng(55);
      // 1. Trimodal dim peak accuracy with default 99 quantiles
      const mkTri = (shift: number) => {
        const col = new Float32Array(10_000);
        for (let i = 0; i < 10_000; i++) {
          if (i < 7500) col[i] = 0.15 + shift * 0.08 + rng.normal(0, 0.02);
          else if (i < 8700) col[i] = 0.55 - shift * 0.09 + rng.normal(0, 0.02);
          else col[i] = 0.85 + shift * 0.07 + rng.normal(0, 0.02);
        }
        return col;
      };
      const triA = makeDataset(['X'], [mkTri(0)]);
      const triB = makeDataset(['X'], [mkTri(1)]);
      const unit: TransformSpec = { type: 'linear', min: 0, max: 1 };
      const triModel = fitCytoNormModel({
        anchorControlsByBatch: { A: triA, B: triB },
        channels: ['X'],
        transforms: { X: unit },
        numClusters: 1,
      });
      const nTriA = applyCytoNorm(triA, 'A', triModel).dataset.columns[0].slice(7500, 8700);
      const nTriB = applyCytoNorm(triB, 'B', triModel).dataset.columns[0].slice(7500, 8700);
      expect(computeWasserstein1D(nTriA, nTriB)).toBeLessThan(0.01);

      // 2. Local tol prevents spike knot collapse (1.5% 3e14 spikes)
      const mkSpike = (off: number) => {
        const col = new Float32Array(2000);
        for (let i = 0; i < 2000; i++) {
          col[i] = i < 30 ? 3e14 : rng.next() * 200_000 + off;
        }
        return col;
      };
      const spA = makeDataset(['FSC-A'], [mkSpike(0)]);
      const spB = makeDataset(['FSC-A'], [mkSpike(45_000)]);
      const spM = fitCytoNormModel({
        anchorControlsByBatch: { A: spA, B: spB },
        channels: ['FSC-A'],
        transforms: { 'FSC-A': { type: 'linear', min: 0, max: 262144 } },
        numClusters: 1,
      });
      expect(spM.batches[0].globalSplines[0].x.length).toBeGreaterThanOrEqual(90);

      // 3. NaN rows filtered BEFORE subsampling (retaining 100% of finite rows)
      const nanCol = new Float32Array(20_000);
      for (let i = 0; i < 20_000; i++) nanCol[i] = i < 2000 ? rng.next() : Number.NaN;
      const nanM = fitCytoNormModel({
        anchorControlsByBatch: {
          A: makeDataset(['X'], [Float32Array.from({ length: 2000 }, () => rng.next())]),
          B: makeDataset(['X'], [nanCol]),
        },
        channels: ['X'],
        transforms: { X: unit },
        numClusters: 1,
        maxAnchorEventsPerBatch: 5000,
      });
      expect(nanM.batches.find((b) => b.batchId === 'B')!.anchorEvents).toBe(2000);
    });

    it('resists unbounded arcsinh hijack, computes within-cluster EMD, and rejects rank-inverting splines in Zod & runtime', () => {
      const rng = new SeededRng(77);
      const simMixed = (s0: number, s1: number) => {
        const n = 2000;
        const cd4 = new Float32Array(n);
        const cd8 = new Float32Array(n);
        const asinhCh = new Float32Array(n);
        const pops = new Uint8Array(n);
        for (let i = 0; i < n; i++) {
          const p = i < 1000 ? 0 : 1;
          pops[i] = p;
          cd4[i] = p === 0 ? rng.logNormal(12_000 * s0, 0.25) : rng.normal(100, 30);
          cd8[i] = p === 1 ? rng.logNormal(12_000 * s1, 0.25) : rng.normal(100, 30);
          asinhCh[i] = rng.logNormal(5000, 1.5);
        }
        return { ds: makeDataset(['CD4', 'CD8', 'ASINH'], [cd4, cd8, asinhCh]), pops };
      };
      const a = simMixed(1, 1);
      const b = simMixed(2.5, 0.4);
      const m = fitCytoNormModel({
        anchorControlsByBatch: { A: a.ds, B: b.ds },
        channels: ['CD4', 'CD8', 'ASINH'],
        transforms: { CD4: LOGICLE, CD8: LOGICLE, ASINH: { type: 'arcsinh', cofactor: 5 } },
        numClusters: 2,
        seed: 42,
      });
      const resA = applyCytoNorm(a.ds, 'A', m);
      let same = 0;
      for (let i = 0; i < a.pops.length; i++) if (resA.clusterAssignments[i] === a.pops[i]) same++;
      const purity = Math.max(same, a.pops.length - same) / a.pops.length;
      expect(purity).toBeGreaterThan(0.99);
      expect(m.alignment.CD4.withinClusterEmdBefore).toBeGreaterThan(0.03);
      expect(m.alignment.CD4.withinClusterEmdAfter).toBeLessThan(0.01);
      expect(m.alignment.CD4.withinClusterEmdReduction).toBeGreaterThan(0.9);

      // Zod schema and runtime validator must both reject rank-inverting splines
      const bad = JSON.parse(JSON.stringify(m)) as CytoNormModel;
      bad.batches[0].globalSplines[0].m[0] = -5;
      expect(CytoNormModelSchema.safeParse(bad).success).toBe(false);
      expect(() => assertValidCytoNormModel(bad)).toThrow(/non-negative/);

      const badY = JSON.parse(JSON.stringify(m)) as CytoNormModel;
      badY.batches[0].globalSplines[0].y[1] = badY.batches[0].globalSplines[0].y[0] - 0.1;
      expect(CytoNormModelSchema.safeParse(badY).success).toBe(false);
      expect(() => assertValidCytoNormModel(badY)).toThrow(/non-decreasing/);
    });
  });
});

// ---------------------------------------------------------------------------
// Statistics: reference values from R 4.4.1, call given beside each
// ---------------------------------------------------------------------------

/** R datasets::sleep$extra, drug 1 and drug 2 for the same ten patients */
const SLEEP_1 = [0.7, -1.6, -0.2, -1.2, -0.1, 3.4, 3.7, 0.8, 0, 2];
const SLEEP_2 = [1.9, 0.8, 1.1, 0.1, -0.1, 4.4, 5.5, 1.6, 4.6, 3.4];
const SMALL = [12.1, 14.3, 11.8, 15.2, 13.9];
const LARGE = [18.4, 25.1, 16.2, 30.7, 22.0, 19.5, 27.3];
/** R datasets::PlantGrowth */
const PLANT = {
  ctrl: [4.17, 5.58, 5.18, 6.11, 4.5, 4.61, 5.17, 4.53, 5.33, 5.14],
  trt1: [4.81, 4.17, 4.41, 3.59, 5.87, 3.83, 6.03, 4.89, 4.32, 4.69],
  trt2: [6.31, 5.12, 5.54, 5.5, 5.37, 5.29, 4.92, 6.15, 5.8, 5.26],
};
/** Blood counts from Dunnett (1955), unequal group sizes */
const BLOOD = {
  ctrl: [7.4, 8.5, 7.2, 8.24, 9.84, 8.32],
  A: [9.76, 8.8, 7.68, 9.36],
  B: [12.8, 9.68, 12.16, 9.2, 10.55],
};
/** R datasets::warpbreaks$breaks by tension (heavily tied) */
const WARP = {
  L: [26, 30, 54, 25, 70, 52, 51, 26, 67, 27, 14, 29, 19, 29, 31, 41, 20, 44],
  M: [18, 21, 29, 17, 12, 18, 35, 30, 36, 42, 26, 19, 16, 39, 28, 21, 39, 29],
  H: [36, 21, 24, 18, 10, 43, 28, 15, 26, 20, 21, 24, 17, 13, 15, 15, 16, 28],
};

function near(actual: number | null | undefined, expected: number, tol = 1e-9): void {
  expect(actual).not.toBeNull();
  expect(Math.abs((actual as number) - expected), `${actual} vs ${expected}`).toBeLessThan(tol);
}

describe('Two-group tests', () => {
  it('welchTTest matches t.test(a, b)', () => {
    const r = welchTTest(SLEEP_1, SLEEP_2);
    near(r.t, -1.86081346748685);
    near(r.df, 17.7764735161785);
    near(r.pValue, 0.0793941401873582);
    near(r.hedgesG, -0.796935239191122);
    near(r.delta, -1.58);
    const u = welchTTest(SMALL, LARGE);
    near(u.t, -4.48038425344762);
    near(u.df, 7.26449657538747);
    near(u.pValue, 0.00261277705299129);
    near(u.hedgesG, -2.07195827673305);
  });

  it('pairedTTest matches t.test(a, b, paired = TRUE)', () => {
    const r = pairedTTest(SLEEP_1, SLEEP_2);
    near(r.t, -4.06212768338204);
    expect(r.df).toBe(9);
    near(r.pValue, 0.00283289019738427);
    near(r.meanDiff, -1.58);
    near(r.sdDiff, 1.22999548327987);
    near(r.cohensDz, -1.28455756259105);
    expect(r.nPairs).toBe(10);
  });

  it('mannWhitneyU matches exact permutation (small untied & tied) and normal-approx (large) samples', () => {
    const exact = mannWhitneyU(SMALL, LARGE);
    expect(exact).toMatchObject({ u: 0, method: 'exact', medianA: 13.9, medianB: 22 });
    near(exact.pValue, 0.00252525252525253);
    // Smallest attainable two-sided p at n = 3 vs 3 is 2 / choose(6, 3)
    near(mannWhitneyU([1, 2, 3], [4, 5, 6]).pValue, 0.1);
    // Small-n tied data (n1 + n2 = 20 <= 24) uses exact conditional permutation DP (matches scipy PermutationMethod)
    const tied = mannWhitneyU(SLEEP_1, SLEEP_2);
    expect(tied).toMatchObject({ u: 25.5, method: 'exact' });
    near(tied.pValue, 0.0658165364047717);
    const x = Array.from({ length: 60 }, (_, i) => (((i + 1) * 1.37) % 7) + (i + 1) / 100);
    const y = Array.from({ length: 55 }, (_, i) => (((i + 1) * 2.11) % 7) + (i + 1) / 130);
    const large = mannWhitneyU(x, y);
    expect(large).toMatchObject({ u: 1719, method: 'normal-approximation' });
    near(large.pValue, 0.701329521827318);
  });

  it('wilcoxonSignedRank matches exact sign-flip DP for small untied & tied samples', () => {
    // Hollander & Wolfe depression data from ?wilcox.test
    const first = [1.83, 0.5, 1.62, 2.48, 1.68, 1.88, 1.55, 3.06, 1.3];
    const second = [0.878, 0.647, 0.598, 2.05, 1.06, 1.29, 1.06, 3.14, 1.29];
    const exact = wilcoxonSignedRank(first, second);
    expect(exact).toMatchObject({ w: 40, nNonZero: 9, method: 'exact' });
    near(exact.pValue, 0.0390625);
    // One zero difference plus ties (nNonZero = 9 <= 20): exact conditional sign-flip DP = 2 / 2^9
    const tied = wilcoxonSignedRank(SLEEP_1, SLEEP_2);
    expect(tied).toMatchObject({ w: 0, nNonZero: 9, method: 'exact' });
    near(tied.pValue, 0.00390625);
  });

  it('R09-P0-2 & R09-P1-3: prevents small-n tied p<0.05 fabrication, guards float-equality noise, and rejects n=1 groups', () => {
    // Exact tied Mann-Whitney U never falls below combinatorial lower bound 2 / C(n1+n2, n1)
    const mw33 = mannWhitneyU([1, 1, 1], [0, 0, 0]);
    expect(mw33.method).toBe('exact');
    near(mw33.pValue, 0.1, 1e-14);
    near(mannWhitneyU([1, 1], [0, 0]).pValue, 1 / 3, 1e-14);
    near(mannWhitneyU([1, 1, 2], [0, 0, 1]).pValue, 0.3, 1e-14);
    near(mannWhitneyU([0, 0, 0, 5, 10], [0, 0, 0, 0, 0]).pValue, 4 / 9, 1e-14);

    // Exact tied Wilcoxon never falls below combinatorial lower bound 2 / 2^n
    const w5 = wilcoxonSignedRank([10, 10, 10, 10, 10], [0, 0, 0, 0, 0]);
    expect(w5.method).toBe('exact');
    near(w5.pValue, 0.0625, 1e-14);
    near(wilcoxonSignedRank([1, 1, 1, 1], [0, 0, 0, 0]).pValue, 0.125, 1e-14);

    // Float-equality guard: rep(0.1 + 0.2, 6) vs rep(0.3, 6) must treat all differences as exact zero
    const floatEq = wilcoxonSignedRank(Array(6).fill(0.1 + 0.2), Array(6).fill(0.3));
    expect(floatEq).toMatchObject({ w: null, pValue: null, nNonZero: 0, medianDiff: 0 });
    // ULP-jittered constant differences [1.1..6.6] vs [1.0..6.5] snap to exact 6-way tie (p = 2/64)
    const ulpTie = wilcoxonSignedRank([1.1, 2.2, 3.3, 4.4, 5.5, 6.6], [1.0, 2.1, 3.2, 4.3, 5.4, 6.5]);
    expect(ulpTie.method).toBe('exact');
    near(ulpTie.pValue, 0.03125, 1e-14);

    // R09-P1-3: unreplicated n=1 groups/pairs return null instead of polluting FDR
    expect(mannWhitneyU([1], [2])).toMatchObject({ u: null, pValue: null });
    expect(mannWhitneyU([1], [2, 3])).toMatchObject({ u: null, pValue: null });
    expect(wilcoxonSignedRank([5], [1])).toMatchObject({ w: null, pValue: null, nNonZero: 1 });
    expect(kruskalWallis({ A: [1], B: [2], C: [3] })).toMatchObject({ h: null, pValue: null, comparisons: [] });
    expect(kruskalWallis({ A: [1, 2], B: [3, 4], C: [5] })).toMatchObject({ h: null, pValue: null, comparisons: [] });
  });

  it('negates cleanly when the groups are swapped', () => {
    const forward = welchTTest(SMALL, LARGE);
    const backward = welchTTest(LARGE, SMALL);
    near(backward.t, -(forward.t as number), 1e-12);
    near(backward.pValue, forward.pValue as number, 1e-14);
    const mw = mannWhitneyU(LARGE, SMALL);
    expect(mw.u).toBe(SMALL.length * LARGE.length);
    near(mw.z, -(mannWhitneyU(SMALL, LARGE).z as number), 1e-12);
  });

  it('returns null rather than a misleading p-value for undefined tests', () => {
    expect(welchTTest([1], [2, 3])).toMatchObject({ t: null, pValue: null, meanA: 1, delta: -1.5 });
    expect(welchTTest([], [])).toMatchObject({ pValue: null, meanA: null, delta: null });
    expect(welchTTest([0.1, 0.1, 0.1], [0.3, 0.3, 0.3])).toMatchObject({ t: null, pValue: null });
    expect(pairedTTest([1], [2])).toMatchObject({ pValue: null, nPairs: 1, meanDiff: -1 });
    // Constant shift: differences vary only by rounding
    expect(pairedTTest([1.1, 2.2, 3.3], [1, 2.1, 3.2]).pValue).toBeNull();
    expect(mannWhitneyU([], [1])).toMatchObject({ u: null, pValue: null });
    expect(mannWhitneyU([5, 5], [5, 5, 5])).toMatchObject({ u: 3, z: null, pValue: null });
    expect(wilcoxonSignedRank([1, 2], [1, 2])).toMatchObject({ pValue: null, nNonZero: 0, medianDiff: 0 });
    expect(() => pairedTTest([1, 2], [1])).toThrow(/equal-length/);
  });

  it('drops non-finite values, pairwise for paired tests', () => {
    expect(welchTTest([...SMALL, Number.NaN], LARGE)).toEqual(welchTTest(SMALL, LARGE));
    expect(pairedTTest([...SLEEP_1, 5, Number.NaN], [...SLEEP_2, Number.NaN, 1])).toEqual(
      pairedTTest(SLEEP_1, SLEEP_2),
    );
  });

  it('evaluates t p-values across the continued-fraction switch point', () => {
    // Near t^2 = 3 df / (df + 2) the incomplete beta changes branch; p must stay smooth there.
    for (let n = 2; n <= 400; n++) {
      const df = 2 * n - 2;
      const target = Math.sqrt((3 * df) / (df + 2));
      const base = Array.from({ length: n }, (_, i) => i);
      const variance = (n * (n + 1)) / 12;
      const shift = target * Math.sqrt((2 * variance) / n);
      const p = [-1e-15, 0, 1e-15].map(
        (eps) => welchTTest(base.map((v) => v + shift * (1 + eps)), base).pValue as number,
      );
      expect(Math.max(...p) - Math.min(...p)).toBeLessThan(1e-9);
      expect(p[1]).toBeGreaterThan(0.08);
      expect(p[1]).toBeLessThan(0.45);
    }
  });

  it('does not depend on measurement units', () => {
    const p = welchTTest(SMALL, LARGE).pValue as number;
    const scale = (v: number[]) => v.map((x) => x * 1e-9);
    near(welchTTest(scale(SMALL), scale(LARGE)).pValue, p, 1e-12);
  });
});

describe('Multi-group tests', () => {
  it('oneWayAnova with Tukey matches aov + TukeyHSD', () => {
    const r = oneWayAnova(PLANT);
    near(r.f, 4.84608786238014);
    expect([r.dfBetween, r.dfWithin]).toEqual([2, 27]);
    near(r.pValue, 0.0159099583256229);
    near(r.etaSquared, 0.26414829683212);
    expect(r.postHocMethod).toBe('tukey-kramer');
    expect(r.comparisons.map((c) => [c.groupA, c.groupB, c.significant])).toEqual([
      ['ctrl', 'trt1', false],
      ['ctrl', 'trt2', false],
      ['trt1', 'trt2', true],
    ]);
    [0.390871144202127, 0.197995991299707, 0.0120064239794528].forEach((p, i) =>
      near(r.comparisons[i].pValue, p, 1e-7),
    );
    near(r.comparisons[2].meanDiff, -0.865);
  });

  it('applies the Kramer correction for unequal groups', () => {
    const r = oneWayAnova(BLOOD, { postHoc: 'tukey' });
    near(r.f, 7.13693599287227);
    near(r.pValue, 0.00907701386627439);
    [0.676220052234032, 0.00798514461889177, 0.0659189321036837].forEach((p, i) =>
      near(r.comparisons[i].pValue, p, 1e-7),
    );
  });

  it('Dunnett matches mvtnorm::pmvt with equal and unequal groups', () => {
    const equal = oneWayAnova(PLANT, { postHoc: 'dunnett', controlGroup: 'ctrl' });
    expect(equal.comparisons.map((c) => [c.groupA, c.groupB])).toEqual([
      ['trt1', 'ctrl'],
      ['trt2', 'ctrl'],
    ]);
    near(equal.comparisons[0].stat, -1.33079080116468);
    near(equal.comparisons[0].pValue, 0.32269568576878, 1e-8);
    near(equal.comparisons[1].pValue, 0.153485861515124, 1e-8);
    const unequal = oneWayAnova(BLOOD, { postHoc: 'dunnett', controlGroup: 'ctrl' });
    near(unequal.comparisons[0].pValue, 0.620101980018454, 1e-8);
    near(unequal.comparisons[1].pValue, 0.005825360847947, 1e-8);
  });

  it('post-hoc p-values reduce to the pooled t-test for two groups', () => {
    for (const groups of [
      { a: SLEEP_1, b: SLEEP_2 },
      { a: SMALL, b: LARGE },
      { a: [1, 2], b: [4, 9] }, // 2 error df
      { a: [1], b: [4, 9] }, // 1 error df
    ]) {
      const omnibus = oneWayAnova(groups, { postHoc: 'tukey' });
      const dunnett = oneWayAnova(groups, { postHoc: 'dunnett', controlGroup: 'a' });
      near(omnibus.comparisons[0].pValue, omnibus.pValue as number, 1e-9);
      near(dunnett.comparisons[0].pValue, omnibus.pValue as number, 1e-9);
    }
  });

  it('kruskalWallis with Dunn matches kruskal.test, including ties', () => {
    const plant = kruskalWallis(PLANT);
    near(plant.h, 7.98822874944372);
    expect(plant.df).toBe(2);
    near(plant.pValue, 0.018423755731472);
    // Dunn: z from mean ranks with tie-corrected variance, 2*pnorm(-|z|), p.adjust(p, "BH")
    [
      [1.117725454379, 0.263684267891, 0.263684267891],
      [-1.6892896071861, 0.0911639440485, 0.1367459160727],
      [-2.80701506156491, 0.00500029037026, 0.01500087111077],
    ].forEach(([z, p, q], i) => {
      near(plant.comparisons[i].z, z);
      near(plant.comparisons[i].pValue, p);
      near(plant.comparisons[i].qValue, q);
    });
    const warp = kruskalWallis(WARP);
    near(warp.h, 10.8092652706172);
    near(warp.pValue, 0.00449570566138045);
    near(warp.comparisons[1].z, 3.28728294815841);
    near(warp.comparisons[1].qValue, 0.00303477411681);
  });

  it('handles empty, constant and unknown groups', () => {
    const r = oneWayAnova({ ...PLANT, empty: [Number.NaN] });
    near(r.pValue, 0.0159099583256229);
    expect(r.groupSummaries[3]).toMatchObject({ group: 'empty', n: 0, mean: null });
    expect(oneWayAnova({ a: [1, 1], b: [2, 2] })).toMatchObject({ f: null, pValue: null });
    expect(oneWayAnova({ a: [1, 2] })).toMatchObject({ pValue: null, comparisons: [] });
    expect(oneWayAnova({ a: [1], b: [2] }).pValue).toBeNull();
    expect(kruskalWallis({ a: [3, 3], b: [3, 3] })).toMatchObject({ h: null, pValue: null });
    expect(kruskalWallis({ a: [3, 4] }).pValue).toBeNull();
    expect(() => oneWayAnova(PLANT, { postHoc: 'dunnett' })).toThrow(/controlGroup/);
    expect(() => oneWayAnova(PLANT, { postHoc: 'dunnett', controlGroup: 'x' })).toThrow(/controlGroup/);
    expect(oneWayAnova(PLANT, { postHoc: 'none' }).comparisons).toEqual([]);
  });
});

describe('benjaminiHochberg', () => {
  it('matches p.adjust(p, "BH") and ignores nulls', () => {
    const q = benjaminiHochberg([0.01, 0.02, 0.03, 0.04, 0.05, null, 0.9, 0.001]);
    [0.035, 0.0466666666666667, 0.0525, 0.056, 0.0583333333333333, null, 0.9, 0.007].forEach((v, i) =>
      v === null ? expect(q[i]).toBeNull() : near(q[i], v, 1e-14),
    );
    expect(benjaminiHochberg([Number.NaN, null])).toEqual([null, null]);
    expect(benjaminiHochberg([])).toEqual([]);
    expect(() => benjaminiHochberg([1.2])).toThrow(/out of range/);
  });
});

describe('runCohortStatisticalSuite', () => {
  const row = (sampleId: string, condition: string, donor?: string): SampleMetadataRow => ({
    sampleId,
    sampleName: `${sampleId}.fcs`,
    condition,
    donor,
  });
  const values = (ids: string[], v: number[]) => Object.fromEntries(ids.map((id, i) => [id, v[i]]));

  const ctrlIds = SLEEP_1.map((_, i) => `c${i}`);
  const stimIds = SLEEP_2.map((_, i) => `s${i}`);
  // Stim rows are listed in reverse donor order, so pairing by row order would be wrong.
  const meta = [
    ...ctrlIds.map((id, i) => row(id, 'Ctrl', `d${i}`)),
    ...stimIds.map((id, i) => row(id, 'Stim', `d${i}`)).reverse(),
  ];
  const matrix = [
    { feature: 'shifted', valuesBySample: values([...ctrlIds, ...stimIds], [...SLEEP_1, ...SLEEP_2]) },
    { feature: 'constant', valuesBySample: values([...ctrlIds, ...stimIds], Array(20).fill(1)) },
    {
      feature: 'noise',
      valuesBySample: values([...ctrlIds, ...stimIds], [...SLEEP_1, ...[...SLEEP_1].reverse()]),
    },
  ];

  it('runs unpaired tests as treatment - baseline with FDR across features', () => {
    const r = runCohortStatisticalSuite(matrix, meta, {
      design: 'two-group-unpaired',
      baselineCondition: 'Ctrl',
      treatmentCondition: 'Stim',
    });
    expect(r).toMatchObject({ test: 'welch-t', testedFeatures: 2, conditions: ['Ctrl', 'Stim'] });
    near(r.rows[0].delta, 1.58);
    near(r.rows[0].statistic, 1.86081346748685);
    near(r.rows[0].pValue, 0.0793941401873582);
    near(r.rows[0].qValue, 2 * 0.0793941401873582); // the constant feature does not count
    expect(r.rows[1]).toMatchObject({ pValue: null, qValue: null, significant: false });
    expect(r.warnings.join()).toMatch(/1 feature\(s\) could not be tested/);
  });

  it('pairs by donor, not row order, and supports the rank-based variants', () => {
    const run = (design: 'two-group-paired' | 'two-group-unpaired', nonParametric: boolean) =>
      runCohortStatisticalSuite(matrix, meta, { design, nonParametric }).rows[0];
    near(run('two-group-paired', false).pValue, 0.00283289019738427);
    near(run('two-group-paired', false).delta, 1.58);
    near(run('two-group-paired', true).pValue, 0.00390625);
    expect(run('two-group-paired', true).effectSize).toBe(1); // every donor increased
    near(run('two-group-unpaired', true).pValue, 0.0658165364047717);
    expect(run('two-group-unpaired', true).statistic).toBe(74.5);
  });

  it('drops donors missing a condition or a value, defaults to donor aggregation, and warns when aggregateByDonor=false', () => {
    const extra = [...meta, row('c10', 'Ctrl', 'only-ctrl'), row('x', 'Stim'), row('c0b', 'Ctrl', 'd0')];
    const shifted = { ...matrix[0].valuesBySample, c10: 99, x: 99, c0: 0.2, c0b: 1.2 }; // d0 mean 0.7
    const r = runCohortStatisticalSuite(
      [
        { feature: 'full', valuesBySample: shifted },
        { feature: 'gap', valuesBySample: { ...shifted, s3: Number.NaN } },
      ],
      extra,
      { design: 'two-group-paired' },
    );
    near(r.rows[0].pValue, 0.00283289019738427);
    expect(r.rows.map((x) => x.n)).toEqual([10, 9]);
    const text = r.warnings.join('\n');
    expect(text).toMatch(/without a donor: x/);
    expect(text).toMatch(/without both conditions: only-ctrl/);
    expect(text).toMatch(/Averaged repeated samples .*: d0/);
    // R09-P0-1: unpaired defaults to collapsing repeated donors automatically
    const unpairedDefault = runCohortStatisticalSuite(matrix, extra, { design: 'two-group-unpaired' });
    expect(unpairedDefault.warnings.join()).toMatch(/Averaged repeated samples .*: d0/);
    // Explicit opt-out aggregateByDonor: false emits pseudoreplication warning
    const unpairedOptOut = runCohortStatisticalSuite(matrix, extra, {
      design: 'two-group-unpaired',
      aggregateByDonor: false,
    });
    expect(unpairedOptOut.warnings.join()).toMatch(/treated as independent/);
  });

  it('R09-P0-3, R09-P1-3, R09-P1-5: emits compositional closure warnings + CLR support, blocks n=1 FDR pollution, and warns on empty Dunnett control', () => {
    // 1. Compositional closure warning + CLR option
    const compMeta: SampleMetadataRow[] = [];
    const compFeatures = ['Sub1', 'Sub2', 'Sub3', 'Sub4'].map((feature) => ({
      feature,
      valuesBySample: {} as Record<string, number>,
    }));
    for (let i = 0; i < 6; i++) {
      for (const cond of ['Ctrl', 'Stim']) {
        const id = `${cond}_${i}`;
        compMeta.push(row(id, cond));
        const shares = cond === 'Stim' ? [50, 17, 17, 16] : [20, 30, 30, 20];
        shares.forEach((v, j) => {
          compFeatures[j].valuesBySample[id] = v + (i % 3) * 0.05;
        });
      }
    }
    const rawComp = runCohortStatisticalSuite(compFeatures, compMeta, {
      design: 'two-group-unpaired',
      baselineCondition: 'Ctrl',
      treatmentCondition: 'Stim',
    });
    expect(rawComp.warnings.join('\n')).toMatch(/Compositional closure warning/i);
    const clrComp = runCohortStatisticalSuite(compFeatures, compMeta, {
      design: 'two-group-unpaired',
      baselineCondition: 'Ctrl',
      treatmentCondition: 'Stim',
      compositionalTransform: 'clr',
    });
    expect(clrComp.testedFeatures).toBe(4);
    expect(clrComp.warnings.join('\n')).not.toMatch(/Compositional closure warning/i);

    // 2. R09-P1-3: n=1 sparse features never emit effectSize=+1 or pollute BH FDR
    const fdrMeta = [
      ...[0, 1, 2, 3].map((i) => row(`c${i}`, 'Ctrl')),
      ...[0, 1, 2, 3].map((i) => row(`t${i}`, 'Stim')),
    ];
    const fdrMatrix = [
      {
        feature: 'RealHit',
        valuesBySample: { c0: 10, c1: 11, c2: 12, c3: 13, t0: 50, t1: 51, t2: 52, t3: 53 },
      },
      ...Array.from({ length: 9 }, (_, k) => ({
        feature: `Sparse_${k}`,
        valuesBySample: { c0: 10, t0: 20 },
      })),
    ];
    const mwSuite = runCohortStatisticalSuite(fdrMatrix, fdrMeta, {
      design: 'two-group-unpaired',
      nonParametric: true,
    });
    expect(mwSuite.testedFeatures).toBe(1);
    expect(mwSuite.rows[0].significant).toBe(true);
    expect(mwSuite.rows[1].pValue).toBeNull();
    expect(mwSuite.rows[1].effectSize).toBeNull();

    const kwSuite = runCohortStatisticalSuite(fdrMatrix, fdrMeta, {
      design: 'multi-group-kruskal',
    });
    expect(kwSuite.testedFeatures).toBe(1);
    expect(kwSuite.rows[0].significant).toBe(true);
    expect(kwSuite.rows[1].pValue).toBeNull();
    expect(kwSuite.rows[1].effectSize).toBeNull();

    // 3. R09-P1-5: Dunnett with empty/all-NaN controlGroup emits clear warning instead of silent []
    const emptyCtrlAnova = oneWayAnova(
      { ctrl: [Number.NaN], A: [1, 2, 3], B: [4, 5, 6] },
      { postHoc: 'dunnett', controlGroup: 'ctrl' },
    );
    expect(emptyCtrlAnova.comparisons).toEqual([]);
    expect(emptyCtrlAnova.warnings?.join('\n')).toMatch(/controlGroup "ctrl" has no finite observations/);
  });

  it('runs multi-group designs with post-hoc comparisons', () => {
    const groupMeta = Object.entries(PLANT).flatMap(([g, v]) => v.map((_, i) => row(`${g}${i}`, g)));
    const valuesBySample = Object.fromEntries(
      Object.entries(PLANT).flatMap(([g, v]) => v.map((x, i) => [`${g}${i}`, x])),
    );
    const run = (options: Parameters<typeof runCohortStatisticalSuite>[2]) =>
      runCohortStatisticalSuite([{ feature: 'weight', valuesBySample }], groupMeta, options);
    const tukey = run({ design: 'multi-group-anova' });
    near(tukey.rows[0].pValue, 0.0159099583256229);
    near(tukey.rows[0].comparisons[2].adjustedPValue, 0.0120064239794528, 1e-7);
    const dunnett = run({ design: 'multi-group-anova', postHoc: 'dunnett', baselineCondition: 'trt1' });
    expect(dunnett).toMatchObject({ postHocMethod: 'dunnett', conditions: ['trt1', 'ctrl', 'trt2'] });
    expect(dunnett.rows[0].comparisons.map((c) => c.groupB)).toEqual(['trt1', 'trt1']);
    const kruskal = run({ design: 'multi-group-kruskal' });
    near(kruskal.rows[0].pValue, 0.018423755731472);
    near(kruskal.rows[0].comparisons[2].adjustedPValue, 0.01500087111077);
    expect(run({ design: 'multi-group-anova', nonParametric: true }).rows).toEqual(kruskal.rows);
    expect(() => run({ design: 'multi-group-anova', postHoc: 'dunnett' })).toThrow(/baselineCondition/);
    expect(() => run({ design: 'two-group-unpaired' })).toThrow(/3 conditions/);
    expect(
      run({ design: 'two-group-unpaired', baselineCondition: 'ctrl', treatmentCondition: 'trt2' }).rows[0].n,
    ).toBe(20);
  });

  it('rejects inconsistent metadata', () => {
    const run = (m: SampleMetadataRow[], baselineCondition?: string) => () =>
      runCohortStatisticalSuite(matrix, m, { design: 'two-group-unpaired', baselineCondition });
    expect(run([...meta, meta[0]])).toThrow(/Duplicate sampleId/);
    expect(run(meta, 'Healthy')).toThrow(/not in the metadata/);
    expect(
      runCohortStatisticalSuite(matrix, meta.slice(1), { design: 'two-group-unpaired' }).warnings[0],
    ).toMatch(/without metadata: c0/);
  });
});
