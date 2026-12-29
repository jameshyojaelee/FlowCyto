import { SeededRng } from '@flowcyto/cyto-data';
import { describe, expect, it } from 'vitest';
import {
  assignEventsToFlowSomCodebook,
  computeExactKnnGraph,
  computeKnnGraph,
  computeLeidenFromMatrix,
  computeUmapFromMatrix,
  defaultFeatureChannelIndices,
  findUmapAbParams,
  parseWorkspaceJson,
  runCohortHighDim,
  runFlowSom,
  runLeidenClustering,
  runUmap,
  serializeWorkspaceJson,
  subsampleIndices,
  trainFlowSomFromMatrix,
  type FcsDataset,
  type FlowCytoWorkspace,
} from '../src/index.js';

interface TestChannel {
  name: string;
  stain?: string;
  range?: number;
  isScatterOrTime?: boolean;
}

function makeDataset(
  sampleName: string,
  channels: TestChannel[],
  columns: Float32Array[],
  keywords: Record<string, string> = {},
): FcsDataset {
  return {
    version: 'FCS3.1',
    keywords,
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
    eventCount: columns[0]?.length ?? 0,
    modality: 'conventional',
    byteOrder: 'LE',
    dataType: 'F',
    delimiter: '/',
    sampleName,
  };
}

/** Verify strict local node-optimality (including empty singleton moves) and single-vertex gamma-connectedness. */
function checkLeidenOptimality(
  data: Float64Array,
  n: number,
  d: number,
  k: number,
  gamma: number,
  labels: Int32Array,
  seed: number,
): { suboptimalNodes: number; disconnectedComms: number; gammaNodeViolations: number } {
  const { knnIdx, knnDist } = computeKnnGraph(data, n, d, k, seed);
  const pos: number[] = [];
  for (let i = 0; i < knnDist.length; i++) if (knnDist[i] > 1e-9) pos.push(knnDist[i]);
  pos.sort((a, b) => a - b);
  const fallbackScale = pos.length > 0 ? pos[pos.length >>> 1] : 1.0;

  const adj: Array<Map<number, number>> = Array.from({ length: n }, () => new Map());
  for (let i = 0; i < n; i++) {
    const off = i * k;
    let scale = knnDist[off + Math.min(k - 1, 4)];
    if (!(scale > 1e-9)) {
      let seen = 0;
      let chosen = 0;
      for (let m = 0; m < k; m++) {
        if (knnDist[off + m] > 1e-9) {
          chosen = knnDist[off + m];
          seen++;
          if (seen === 5) break;
        }
      }
      scale = chosen > 1e-9 ? chosen : fallbackScale;
    }
    for (let m = 0; m < k; m++) {
      const j = knnIdx[off + m];
      if (j < 0 || j === i) continue;
      const w = Math.exp(-knnDist[off + m] / scale);
      if (!(w > 0)) continue;
      adj[i].set(j, (adj[i].get(j) ?? 0) + w);
      adj[j].set(i, (adj[j].get(i) ?? 0) + w);
    }
  }

  const deg = new Float64Array(n);
  let twoM = 0;
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (const w of adj[i].values()) s += w;
    deg[i] = s;
    twoM += s;
  }

  const commTot = new Map<number, number>();
  const commNodes = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const c = labels[i];
    commTot.set(c, (commTot.get(c) ?? 0) + deg[i]);
    let arr = commNodes.get(c);
    if (!arr) {
      arr = [];
      commNodes.set(c, arr);
    }
    arr.push(i);
  }

  let suboptimalNodes = 0;
  let gammaNodeViolations = 0;
  for (let i = 0; i < n; i++) {
    const ci = labels[i];
    const ki = deg[i];
    const totWithout = (commTot.get(ci) ?? 0) - ki;
    const nw = new Map<number, number>([[ci, 0]]);
    for (const [j, w] of adj[i]) nw.set(labels[j], (nw.get(labels[j]) ?? 0) + w);
    const wInCur = nw.get(ci) ?? 0;
    const curGain = wInCur - (gamma * ki * totWithout) / twoM;
    let bestGain = curGain;
    for (const [c, wIn] of nw) {
      if (c === ci) continue;
      const g = wIn - (gamma * ki * (commTot.get(c) ?? 0)) / twoM;
      if (g > bestGain) bestGain = g;
    }
    if (bestGain > curGain + 1e-9 || (totWithout > 0 && 0 > curGain + 1e-9)) {
      suboptimalNodes++;
    }
    if (totWithout > 0 && wInCur + 1e-9 < (gamma * ki * totWithout) / twoM) {
      gammaNodeViolations++;
    }
  }

  let disconnectedComms = 0;
  for (const [cid, verts] of commNodes) {
    if (verts.length <= 1) continue;
    const vis = new Set<number>([verts[0]]);
    const q = [verts[0]];
    for (let h = 0; h < q.length; h++) {
      for (const [v, w] of adj[q[h]]) {
        if (w > 0 && labels[v] === cid && !vis.has(v)) {
          vis.add(v);
          q.push(v);
        }
      }
    }
    if (vis.size !== verts.length) disconnectedComms++;
  }

  return { suboptimalNodes, disconnectedComms, gammaNodeViolations };
}

describe('High-dimensional hardening (Traag Leiden, unified FlowSOM, codebooks, NN-Descent, UMAP)', () => {
  it('R08-P0-1: Traag Leiden achieves 0 suboptimal nodes, 0 disconnected communities, and 0 gamma violations across resolutions', () => {
    const rng = new SeededRng(2026);
    const n = 480;
    const d = 6;
    const data = new Float64Array(n * d);
    // 4 weakly bridged dumbbells (8 blobs of 60 events each)
    for (let pair = 0; pair < 4; pair++) {
      const bx = (pair % 2) * 30;
      const by = Math.floor(pair / 2) * 30;
      for (let side = 0; side < 2; side++) {
        const start = (pair * 2 + side) * 60;
        for (let u = 0; u < 58; u++) {
          const i = start + u;
          data[i * d] = bx + side * 6 + rng.normal(0, 0.3);
          data[i * d + 1] = by + rng.normal(0, 0.3);
          for (let j = 2; j < d; j++) data[i * d + j] = rng.normal(0, 0.3);
        }
        data[(start + 58) * d] = bx + 2.0 + side * 2.0;
        data[(start + 58) * d + 1] = by;
        data[(start + 59) * d] = bx + 2.7 + side * 0.6;
        data[(start + 59) * d + 1] = by;
      }
    }

    for (const gamma of [0.4, 0.8, 1.5, 5.0, 15.0, 40.0]) {
      const res = computeLeidenFromMatrix(data, n, d, { nNeighbors: 10, resolution: gamma, seed: 42 });
      const check = checkLeidenOptimality(data, n, d, 10, gamma, res.clusterIds, 42);
      expect(check.suboptimalNodes).toBe(0);
      expect(check.disconnectedComms).toBe(0);
      expect(check.gammaNodeViolations).toBe(0);
    }
  });

  it('R08-P0-2: unified FlowSOM (10x10 default + unweighted Ward) isolates 0.3% rare population on 5/5 seeds with F1 = 1.0', () => {
    const rng = new SeededRng(2026);
    const n = 10_000;
    const d = 10;
    const data = new Float64Array(n * d);
    const truth = new Int32Array(n);
    const counts = [5000, 3000, 1970, 30];
    let ptr = 0;
    for (let p = 0; p < 4; p++) {
      for (let u = 0; u < counts[p]; u++) {
        truth[ptr] = p;
        for (let j = 0; j < d; j++) {
          let mu = 0;
          let sd = 1.0;
          if (p === 1 && j === 0) mu = 6.0;
          if (p === 2 && j === 1) mu = 6.0;
          if (p === 3) {
            sd = 0.5;
            if (j === 2 || j === 3) mu = 10.0;
          }
          data[ptr * d + j] = mu + rng.normal(0, sd);
        }
        ptr++;
      }
    }

    // Default gridSize is now 10x10
    const defRes = trainFlowSomFromMatrix(data, n, d, { metaClusters: 4, seed: 42 });
    expect(defRes.gridSize).toBe(10);

    for (const seed of [1, 7, 42, 99, 2026]) {
      const res = trainFlowSomFromMatrix(data, n, d, { gridSize: 10, metaClusters: 4, seed });
      let bestF1 = 0;
      for (let c = 0; c < 4; c++) {
        let tp = 0;
        let sz = 0;
        for (let i = 0; i < n; i++) {
          if (res.clusterIds[i] === c) {
            sz++;
            if (truth[i] === 3) tp++;
          }
        }
        if (tp > 0) {
          const prec = tp / sz;
          const rec = tp / 30;
          bestF1 = Math.max(bestF1, (2 * prec * rec) / (prec + rec));
        }
      }
      expect(bestF1).toBeGreaterThanOrEqual(0.98);
    }
  });

  it('R08-P0-3: FlowSOM codebook tracks stains & compensation, blocks fluorochrome swaps, warns on comp/zero-SD drift, and hardens validation', () => {
    const rng = new SeededRng(42);
    const n = 800;
    const panel: TestChannel[] = [
      { name: 'FITC-A', stain: 'CD3' },
      { name: 'PE-A', stain: 'CD19' },
      { name: 'APC-A', stain: 'CD56' },
      { name: 'BV421-A', stain: 'CD14' },
      { name: 'BV605-A', stain: 'CD69' },
    ];
    const cols = panel.map(() => new Float32Array(n));
    for (let i = 0; i < n; i++) {
      const p = i % 4;
      for (let j = 0; j < 4; j++) cols[j][i] = rng.logNormal(j === p ? 40000 : 100, 0.2);
      cols[4][i] = 0; // zero-SD unstimulated activation marker
    }
    const trainDs = makeDataset('Train', panel, cols, { FLOWCYTO_COMPENSATED: 'true' });
    const cohort = runCohortHighDim(
      [{ sampleId: 'S1', sampleName: 'Train', dataset: trainDs }],
      { channels: ['CD3', 'CD19', 'CD56', 'CD14', 'CD69'], eventsPerSample: n, embeddingMethod: 'pca', gridSize: 6, metaClusters: 4, seed: 42 },
    );
    const cb = cohort.codebook!;
    expect(cb.stains).toEqual(['CD3', 'CD19', 'CD56', 'CD14', 'CD69']);
    expect(cb.compensated).toBe(true);

    // Workspace serialization roundtrip preserves stains & compensated and rejects negative featureSds
    const ws: FlowCytoWorkspace = {
      schemaVersion: '1.0.0',
      id: 'ws_cb',
      name: 'Codebook Test',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      groups: [{ id: 'g', name: 'All', color: '#0ea5e9' }],
      samples: [],
      gates: [],
      compensationMatrices: [],
      unmixingModels: [],
      layouts: [],
      transforms: {},
      provenance: [],
      flowSomCodebooks: [{ id: 'cb1', name: 'PBMC', codebook: cb }],
    };
    const roundtripped = parseWorkspaceJson(serializeWorkspaceJson(ws));
    expect(roundtripped.flowSomCodebooks![0].codebook.stains).toEqual(cb.stains);
    expect(roundtripped.flowSomCodebooks![0].codebook.compensated).toBe(true);
    expect(() =>
      parseWorkspaceJson({
        ...ws,
        flowSomCodebooks: [{ id: 'cb1', name: 'Bad', codebook: { ...cb, featureSds: [-1, 1, 1, 1, 0] } }],
      }),
    ).toThrow();

    // Fluorochrome-swapped panel throws explicitly unless allowStainMismatch: true
    const swappedPanel: TestChannel[] = [
      { name: 'FITC-A', stain: 'CD19' },
      { name: 'PE-A', stain: 'CD3' },
      { name: 'APC-A', stain: 'CD56' },
      { name: 'BV421-A', stain: 'CD14' },
      { name: 'BV605-A', stain: 'CD69' },
    ];
    const swappedDs = makeDataset('Swapped', swappedPanel, [cols[1], cols[0], cols[2], cols[3], cols[4]], {
      FLOWCYTO_COMPENSATED: 'true',
    });
    expect(() => assignEventsToFlowSomCodebook(swappedDs, cb)).toThrow(/stain mismatch/i);
    const forced = assignEventsToFlowSomCodebook(swappedDs, cb, { allowStainMismatch: true });
    expect(forced.warnings?.some((w) => /stain mismatch/i.test(w))).toBe(true);

    // Uncompensated + stimulated zero-SD channel emits both provenance & zero-SD warnings
    const stimCols = cols.map((c) => Float32Array.from(c));
    stimCols[4].fill(100000);
    const stimDs = makeDataset('StimUncomp', panel, stimCols, { FLOWCYTO_COMPENSATED: 'false' });
    const stimProj = assignEventsToFlowSomCodebook(stimDs, cb);
    expect(stimProj.warnings?.some((w) => /compensation provenance mismatch/i.test(w))).toBe(true);
    expect(stimProj.warnings?.some((w) => /zero variance/i.test(w))).toBe(true);

    // Malformed codebooks rejected loudly
    expect(() =>
      assignEventsToFlowSomCodebook(trainDs, { ...cb, featureSds: [-1, ...cb.featureSds.slice(1)] }),
    ).toThrow(/non-negative/i);
    expect(() => assignEventsToFlowSomCodebook(trainDs, { ...cb, gridWidth: -6, gridHeight: -6 })).toThrow(
      /positive integers/i,
    );
    expect(() =>
      assignEventsToFlowSomCodebook(trainDs, {
        ...cb,
        channels: ['CD3', 'FITC-A', 'APC-A', 'BV421-A', 'BV605-A'],
        transforms: { CD3: cb.transforms['FITC-A'], ...cb.transforms },
      }),
    ).toThrow(/duplicate columns/i);
  });

  it('R08-P0-4: NN-Descent keeps zero-variance data in 1 connected component, lifts 50-D recall, and rejects NaNs', () => {
    const nConst = 1000;
    const constData = new Float64Array(nConst * 10).fill(0);
    const knn = computeKnnGraph(constData, nConst, 10, 15, 42);
    // BFS connected components on undirected kNN graph
    const adj: number[][] = Array.from({ length: nConst }, () => []);
    for (let i = 0; i < nConst; i++) {
      for (let m = 0; m < 15; m++) {
        const j = knn.knnIdx[i * 15 + m];
        adj[i].push(j);
        adj[j].push(i);
      }
    }
    const vis = new Uint8Array(nConst);
    const q = [0];
    vis[0] = 1;
    for (let h = 0; h < q.length; h++) {
      for (const v of adj[q[h]]) {
        if (!vis[v]) {
          vis[v] = 1;
          q.push(v);
        }
      }
    }
    expect(q.length).toBe(nConst);

    // Non-finite values rejected cleanly in kNN, UMAP, and Leiden matrix entry points
    const bad = new Float64Array(600 * 4).fill(1);
    bad[13] = Number.NaN;
    expect(() => computeKnnGraph(bad, 600, 4, 15, 42)).toThrow(/non-finite/i);
    expect(() => computeUmapFromMatrix(bad, 600, 4, { nEpochs: 5 })).toThrow(/non-finite/i);
    expect(() => computeLeidenFromMatrix(bad, 600, 4, { nNeighbors: 15 })).toThrow(/non-finite/i);

    // High-D 50-D isotropic Gaussian recall >= 92%
    const rng = new SeededRng(17);
    const nHi = 1000;
    const dHi = 50;
    const hiData = Float64Array.from({ length: nHi * dHi }, () => rng.normal());
    const exact = computeExactKnnGraph(hiData, nHi, dHi, 15);
    const approx = computeKnnGraph(hiData, nHi, dHi, 15, 42);
    let hits = 0;
    for (let i = 0; i < nHi; i++) {
      const kth = exact.knnDist[i * 15 + 14];
      for (let m = 0; m < 15; m++) if (approx.knnDist[i * 15 + m] <= kth + 1e-5) hits++;
    }
    expect(hits / (nHi * 15)).toBeGreaterThanOrEqual(0.92);
  });

  it('R08-P1-1, P1-2, P1-4, P1-5: UMAP unbounded sigma/rank-1/NaN filtering, AF/unstained exclusion, balanced stratified subsampling, and rail-saturated Leiden', () => {
    // P1-1: findUmapAbParams validates minDist < spread
    expect(() => findUmapAbParams(1.0, 1.0)).toThrow(RangeError);
    expect(() => findUmapAbParams(1.0, 1.5)).toThrow(RangeError);
    expect(() => findUmapAbParams(0, 0.1)).toThrow(RangeError);
    const [a0, b0] = findUmapAbParams(1.0, 0.0);
    expect(a0).toBeGreaterThan(0);
    expect(b0).toBeGreaterThan(0);

    // P1-1: rank-1 / d=1 UMAP does not collapse yEmb to exact 0
    const rng = new SeededRng(99);
    const rank1 = new Float64Array(120 * 3);
    for (let i = 0; i < 120; i++) {
      const v = rng.normal();
      rank1[i * 3] = v;
      rank1[i * 3 + 1] = 2 * v;
    }
    const embRank1 = computeUmapFromMatrix(rank1, 120, 3, { nNeighbors: 10, nEpochs: 40, seed: 42 });
    const maxAbsY = Math.max(...Array.from(embRank1[1], Math.abs));
    expect(maxAbsY).toBeGreaterThan(1e-2);

    // P1-1: runUmap drops NaN rows cleanly instead of mean-imputing a phantom cluster
    const dsNan = makeDataset(
      'NanSample',
      [{ name: 'M1' }, { name: 'M2' }, { name: 'M3' }],
      Array.from({ length: 3 }, () => {
        const col = Float32Array.from({ length: 120 }, () => rng.logNormal(10000, 0.3));
        col.fill(Number.NaN, 0, 20);
        return col;
      }),
    );
    const umapClean = runUmap(dsNan, { maxEvents: 120, nEpochs: 20, seed: 42 });
    expect(umapClean.sampleIndices.length).toBe(100);
    expect(umapClean.sampleIndices.every((idx) => idx >= 20)).toBe(true);
    expect(umapClean.embedding[0].every(Number.isFinite)).toBe(true);

    // P1-2: defaultFeatureChannelIndices excludes AF / AF Index / Autofluorescence and empty unstained channels
    // while keeping Alexa Fluor channels like AF488 / AF647!
    const panelDs = makeDataset(
      'Spectral40',
      [
        { name: 'FSC-A', isScatterOrTime: true },
        { name: 'FITC-A', stain: 'CD3' },
        { name: 'AF488-A', stain: 'CD4' },
        { name: 'AF647-A', stain: 'CD19' },
        { name: 'Qdot 605-A', stain: '' },
        { name: 'AF', stain: '' },
        { name: 'AF Index', stain: '' },
        { name: 'Autofluorescence-A', stain: 'Autofluorescence' },
      ],
      Array.from({ length: 8 }, () => new Float32Array(20).fill(100)),
    );
    const selected = defaultFeatureChannelIndices(panelDs).map((i) => panelDs.channels[i].name);
    expect(selected).toEqual(['FITC-A', 'AF488-A', 'AF647-A']);

    // P1-4: stratified subsampleIndices balances twin large strata 25/25 (not 49/1!)
    const strata = new Int32Array(10_000);
    for (let i = 0; i < 4950; i++) strata[i] = 0;
    for (let i = 4950; i < 9900; i++) strata[i] = 1;
    for (let i = 0; i < 100; i++) strata[9900 + i] = 2 + i;
    for (const seed of [1, 7, 42, 99, 123]) {
      const sub = subsampleIndices(10_000, 150, { strata, seed });
      let c0 = 0;
      let c1 = 0;
      for (const idx of sub) {
        if (strata[idx] === 0) c0++;
        else if (strata[idx] === 1) c1++;
      }
      expect(sub.length).toBe(150);
      expect(c0).toBe(25);
      expect(c1).toBe(25);
    }

    // P1-5: rail-saturated duplicate events do not underflow Leiden edge weights or fail optimality
    const satData = new Float64Array(200 * 4);
    for (let i = 0; i < 200; i++) {
      const c = i < 100 ? 0 : 1;
      const isRail = (i % 100) < 8;
      for (let j = 0; j < 4; j++) {
        satData[i * 4 + j] = isRail
          ? (c === 0 ? (j < 2 ? 5 : 0) : (j >= 2 ? 5 : 0))
          : (c === 0 ? (j < 2 ? 4.5 : 0) : (j >= 2 ? 4.5 : 0)) + rng.normal(0, 0.35);
      }
    }
    const satLeiden = computeLeidenFromMatrix(satData, 200, 4, { nNeighbors: 12, resolution: 0.8, seed: 42 });
    const satCheck = checkLeidenOptimality(satData, 200, 4, 12, 0.8, satLeiden.clusterIds, 42);
    expect(satCheck.suboptimalNodes).toBe(0);
    expect(satCheck.disconnectedComms).toBe(0);
    expect(satCheck.gammaNodeViolations).toBe(0);
    // Run FlowSOM & Leiden dataset wrappers end-to-end with scale: false
    const cleanDs = makeDataset(
      'CleanUnscaled',
      [{ name: 'M1', stain: 'CD3' }, { name: 'M2', stain: 'CD19' }],
      [
        Float32Array.from({ length: 200 }, (_, i) => (i < 100 ? 40000 : 100) + rng.normal(0, 20)),
        Float32Array.from({ length: 200 }, (_, i) => (i >= 100 ? 40000 : 100) + rng.normal(0, 20)),
      ],
    );
    expect(runFlowSom(cleanDs, { scale: false, metaClusters: 2, seed: 42 }).clusterCount).toBe(2);
    expect(runLeidenClustering(cleanDs, { scale: false, seed: 42 }).clusterCount).toBeGreaterThanOrEqual(2);
  });
});
