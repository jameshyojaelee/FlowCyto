import { SeededRng } from '@flowcyto/cyto-data';
import { describe, expect, it } from 'vitest';
import {
  applyCompensation,
  buildCompensationMatrix,
  buildSpectralUnmixingModel,
  computeSpilloverFromControls,
  computeSpilloverSpreadingMatrix,
  createNnlsScratch,
  extractSpectralSignatures,
  solveNnlsFromGram,
  symmetricEigenvalues,
  unmixSpectral,
  type FcsDataset,
} from '../src/index.js';

function makeDs(
  names: string[],
  cols: Float32Array[],
  opts?: {
    range?: number;
    sampleName?: string;
    modality?: 'conventional' | 'spectral';
    voltages?: number[];
  },
): FcsDataset {
  const range = opts?.range ?? 262144;
  const keywords: Record<string, string> = {
    $PAR: String(names.length),
    $TOT: String(cols[0]?.length ?? 0),
  };
  if (opts?.voltages) {
    opts.voltages.forEach((v, idx) => {
      keywords[`$P${idx + 1}V`] = String(v);
    });
  }
  return {
    version: 'FCS3.1',
    keywords,
    channels: names.map((name, i) => ({
      index: i + 1,
      name,
      stain: name,
      label: name,
      range,
      bits: 32,
      amplification: [0, 0],
      gain: 1,
      ...(opts?.voltages?.[i] !== undefined ? { voltage: opts.voltages[i] } : {}),
      isScatterOrTime: /^(?:FSC|SSC)/i.test(name),
    })),
    columns: cols,
    eventCount: cols[0]?.length ?? 0,
    modality: opts?.modality ?? 'spectral',
    byteOrder: 'LE',
    dataType: 'F',
    delimiter: '/',
    sampleName: opts?.sampleName ?? 'Sim.fcs',
  };
}

function makeGaussianSignatures(D: number, centers: number[], widths: number[]): number[][] {
  return Array.from({ length: D }, (_, d) =>
    centers.map((c, f) => Math.exp(-0.5 * ((d - c) / widths[f]) ** 2)),
  );
}

function cosineSim(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

describe('Spectral math, WLS/NNLS linear algebra, auto-spillover, and control extraction hardening', () => {
  it('WLS is strictly scale-invariant across 1e-3, 18-bit, 22-bit Aurora, and 24-bit scales and avoids cross-laser variance inflation', () => {
    const rng = new SeededRng(20260401);
    const D = 16;
    const detectors = Array.from({ length: D }, (_, d) => `D${d + 1}`);
    const signatures = makeGaussianSignatures(D, [4, 7.5], [2.4, 2.4]);
    const model = buildSpectralUnmixingModel({
      id: 'scale_wls',
      name: 'Scale WLS',
      detectors,
      endmembers: ['F1', 'F2'],
      signatures,
      method: 'wls',
    });

    const n = 2000;
    const trueX = [50000, 300];
    const baseCols = Array.from({ length: D }, () => new Float32Array(n));
    for (let e = 0; e < n; e++) {
      for (let d = 0; d < D; d++) {
        const mu = signatures[d][0] * trueX[0] + signatures[d][1] * trueX[1];
        baseCols[d][e] = mu + rng.normal(0, Math.sqrt(400 + mu));
      }
    }

    const sds: number[] = [];
    for (const [scale, range] of [
      [1e-3, 262.144],
      [1, 262144],
      [16, 4194304],
      [64, 16777216],
    ] as const) {
      const scaledCols = baseCols.map((c) => Float32Array.from(c, (v) => v * scale));
      const ds = makeDs(detectors, scaledCols, { range, sampleName: `Scale_${scale}.fcs` });
      const wls = unmixSpectral(ds, model, 'wls');
      const ols = unmixSpectral(ds, model, 'ols');
      const f2Wls = Array.from(wls.dataset.columns[1], (v) => v / scale);
      const f2Ols = Array.from(ols.dataset.columns[1], (v) => v / scale);
      const sdOf = (arr: number[]) => {
        const m = arr.reduce((a, b) => a + b, 0) / arr.length;
        return Math.sqrt(arr.reduce((a, b) => a + (b - m) ** 2, 0) / arr.length);
      };
      const wlsSd = sdOf(f2Wls);
      const olsSd = sdOf(f2Ols);
      expect(wlsSd).toBeLessThan(olsSd * 0.7);
      sds.push(wlsSd);
    }
    // Identical rescaled SD across 64,000x scale range
    for (let i = 1; i < sds.length; i++) {
      expect(Math.abs(sds[i] - sds[0])).toBeLessThan(1e-2);
    }

    // Cross-laser bright unrelated marker must not inflate quiet detector weights
    const D2 = 32;
    const det2 = Array.from({ length: D2 }, (_, d) => `D${d + 1}`);
    const sig2 = makeGaussianSignatures(D2, [4, 9, 26], [2.6, 2.2, 2.0]);
    const model2 = buildSpectralUnmixingModel({
      id: 'cross_laser',
      name: 'Cross Laser',
      detectors: det2,
      endmembers: ['F1', 'F2', 'F3'],
      signatures: sig2,
      method: 'wls',
    });
    const cols2 = Array.from({ length: D2 }, () => new Float32Array(2500));
    const tx2 = [200000, 500, 500000];
    for (let e = 0; e < 2500; e++) {
      for (let d = 0; d < D2; d++) {
        const mu = sig2[d][0] * tx2[0] + sig2[d][1] * tx2[1] + sig2[d][2] * tx2[2];
        cols2[d][e] = mu + rng.normal(0, Math.sqrt(400 + mu));
      }
    }
    const ds2 = makeDs(det2, cols2, { range: 262144 });
    const ols2 = unmixSpectral(ds2, model2, 'ols');
    const wlsDef2 = unmixSpectral(ds2, model2, 'wls');
    const wlsCal2 = unmixSpectral(ds2, model2, 'wls', {
      detectorNoiseVariance: new Array(D2).fill(400),
      detectorGains: new Array(D2).fill(1),
    });
    const colSd = (c: Float32Array) => {
      let m = 0;
      for (let i = 0; i < c.length; i++) m += c[i];
      m /= c.length;
      let v = 0;
      for (let i = 0; i < c.length; i++) v += (c[i] - m) ** 2;
      return Math.sqrt(v / c.length);
    };
    const sdOls2 = colSd(ols2.dataset.columns[1]);
    const sdDef2 = colSd(wlsDef2.dataset.columns[1]);
    const sdCal2 = colSd(wlsCal2.dataset.columns[1]);
    expect(sdDef2).toBeLessThan(sdOls2 * 0.65);
    expect(sdDef2).toBeLessThan(sdCal2 * 1.1);
  });

  it('WLS 2-step IRLS suppresses high-gain dim bias and never wipes all-finite accepted matrices to NaN', () => {
    const rng = new SeededRng(20260402);
    const D = 16;
    const det = Array.from({ length: D }, (_, d) => `D${d + 1}`);
    const sig = makeGaussianSignatures(
      D,
      [1.5, 3.3, 5.1, 6.9, 8.7, 10.5, 12.3, 14.1],
      new Array(8).fill(1.4),
    );
    const model = buildSpectralUnmixingModel({
      id: 'dim_gain',
      name: 'Dim Gain',
      detectors: det,
      endmembers: Array.from({ length: 8 }, (_, i) => `F${i + 1}`),
      signatures: sig,
      method: 'wls',
    });
    const n = 6000;
    const trueX = [200, 0, 200, 0, 200, 0, 200, 0];
    const cols = Array.from({ length: D }, () => new Float32Array(n));
    for (let e = 0; e < n; e++) {
      for (let d = 0; d < D; d++) {
        let mu = 0;
        for (let f = 0; f < 8; f++) mu += sig[d][f] * trueX[f];
        cols[d][e] = mu + rng.normal(0, Math.sqrt(400 + 50 * mu));
      }
    }
    const ds = makeDs(det, cols);
    const ols = unmixSpectral(ds, model, 'ols');
    const wls = unmixSpectral(ds, model, 'wls', {
      detectorNoiseVariance: new Array(D).fill(400),
      detectorGains: new Array(D).fill(50),
    });
    for (let f = 0; f < 8; f++) {
      let meanWls = 0;
      let meanOls = 0;
      const colW = wls.dataset.columns[f];
      const colO = ols.dataset.columns[f];
      for (let e = 0; e < n; e++) {
        meanWls += colW[e];
        meanOls += colO[e];
      }
      meanWls /= n;
      meanOls /= n;
      expect(Math.abs(meanWls - meanOls)).toBeLessThan(8);
      expect(Math.abs(meanWls - trueX[f])).toBeLessThan(10);
    }

    // Orthogonal diagonal cond = 1e6 << 1e8, all finite: must NOT wipe to NaN
    const diagModel = buildSpectralUnmixingModel({
      id: 'diag_1e6',
      name: 'Diag 1e6',
      detectors: ['D1', 'D2', 'D3'],
      endmembers: ['F1', 'F2'],
      signatures: [
        [1, 0],
        [0, 1e-6],
        [0, 0],
      ],
      method: 'wls',
    });
    const diagDs = makeDs(
      ['D1', 'D2', 'D3'],
      [new Float32Array([10, 20]), new Float32Array([1e7, 2e7]), new Float32Array([0, 0])],
      { range: 1e8 },
    );
    const diagWls = unmixSpectral(diagDs, diagModel, 'wls', {
      detectorNoiseVariance: [1, 1, 1],
      detectorGains: [1, 1, 1],
    });
    expect(diagWls.unobservableEventCount).toBe(0);
    expect(diagWls.dataset.columns[0][0]).toBeCloseTo(10, 2);
    expect(diagWls.dataset.columns[1][0]).toBeGreaterThan(9e12);
    expect(diagWls.warnings.some((w) => /dropout/i.test(w))).toBe(false);

    // Accepted normalized 4x3 spectral matrix with cond ~ 6.3e7 < 1e8, default WLS, all finite
    const eps = 4.5e-8;
    const highCondSig = [
      [1, 1, 0],
      [0, eps, 1],
      [0, 0, 1],
      [0.1, 0.1, 0],
    ];
    const highCondModel = buildSpectralUnmixingModel({
      id: 'hc_wls',
      name: 'High Cond WLS',
      detectors: ['D1', 'D2', 'D3', 'D4'],
      endmembers: ['F1', 'F2', 'F3'],
      signatures: highCondSig,
      method: 'wls',
    });
    const hcX = [500, 500, 250000];
    const hcDs = makeDs(
      ['D1', 'D2', 'D3', 'D4'],
      highCondSig.map((row) => new Float32Array([row[0] * hcX[0] + row[1] * hcX[1] + row[2] * hcX[2]])),
    );
    const hcWls = unmixSpectral(hcDs, highCondModel, 'wls');
    expect(hcWls.unobservableEventCount).toBe(0);
    expect(Number.isFinite(hcWls.dataset.columns[0][0])).toBe(true);
    expect(Number.isFinite(hcWls.dataset.columns[2][0])).toBe(true);
    expect(hcWls.dataset.columns[2][0]).toBeCloseTo(250000, -1);
  });

  it('QR-based Lawson-Hanson NNLS preserves scale invariance, eliminates reg=1e-10 KKT corruption, resolves collinear double-positives, and reports convergence', () => {
    // 1. Scale invariance at 1e-15 (cond = 1)
    const microModel = buildSpectralUnmixingModel({
      id: 'micro',
      name: 'Micro',
      detectors: ['D1', 'D2', 'D3', 'D4'],
      endmembers: ['F1', 'F2', 'F3', 'F4'],
      signatures: [
        [1e-15, 0, 0, 0],
        [0, 1e-15, 0, 0],
        [0, 0, 1e-15, 0],
        [0, 0, 0, 1e-15],
      ],
      method: 'nnls',
    });
    const microDs = makeDs(
      ['D1', 'D2', 'D3', 'D4'],
      [new Float32Array([1e-15]), new Float32Array([2e-15]), new Float32Array([3e-15]), new Float32Array([4e-15])],
    );
    const microRes = unmixSpectral(microDs, microModel, 'nnls');
    expect(microRes.dataset.columns[0][0]).toBeCloseTo(1, 5);
    expect(microRes.dataset.columns[1][0]).toBeCloseTo(2, 5);
    expect(microRes.dataset.columns[2][0]).toBeCloseTo(3, 5);
    expect(microRes.dataset.columns[3][0]).toBeCloseTo(4, 5);

    // 2. Direct solveNnlsFromGram on tiny scale & reg=1e-10 KKT counterexample (cond(M) = 4e7)
    const M = [
      [1.00001, 1.0],
      [0.0, 5e-8],
      [0.0, 0.0],
    ];
    const y = [1e8, 1e4, 0.0];
    const G = [new Float64Array(2), new Float64Array(2)];
    const c = new Float64Array(2);
    for (let i = 0; i < 2; i++) {
      for (let d = 0; d < 3; d++) c[i] += M[d][i] * y[d];
      for (let j = 0; j < 2; j++) for (let d = 0; d < 3; d++) G[i][j] += M[d][i] * M[d][j];
    }
    const xDirect = new Float64Array(2);
    const converged = solveNnlsFromGram(G, c, xDirect, createNnlsScratch(2));
    expect(converged).toBe(true);
    expect(xDirect[0]).toBe(0);
    expect(xDirect[1]).toBeCloseTo(1e8, -1);

    const kktModel = buildSpectralUnmixingModel({
      id: 'kkt',
      name: 'KKT',
      detectors: ['D1', 'D2', 'D3'],
      endmembers: ['F1', 'F2'],
      signatures: M,
      method: 'nnls',
    });
    const kktDs = makeDs(
      ['D1', 'D2', 'D3'],
      y.map((v) => new Float32Array([v])),
      { range: 1e9 },
    );
    const kktUnmix = unmixSpectral(kktDs, kktModel, 'nnls');
    expect(kktUnmix.dataset.columns[0][0]).toBe(0);
    expect(kktUnmix.dataset.columns[1][0]).toBeCloseTo(1e8, -1);

    // 3. Collinear double-positive cell at cond(M) ~ 5e6 recovers BOTH twins cleanly
    const D = 16;
    const det = Array.from({ length: D }, (_, d) => `D${d + 1}`);
    const base = Array.from({ length: D }, (_, d) => Math.exp(-0.5 * ((d - 4) / 2.2) ** 2));
    const pert = Array.from({ length: D }, (_, d) => Math.exp(-0.5 * ((d - 8) / 2.2) ** 2));
    const twin = base.map((v, d) => v + 5e-7 * pert[d]);
    const other = Array.from({ length: D }, (_, d) => Math.exp(-0.5 * ((d - 12) / 2.2) ** 2));
    const sigTwin = Array.from({ length: D }, (_, d) => [base[d], twin[d], other[d]]);
    const twinModel = buildSpectralUnmixingModel({
      id: 'twin_5e6',
      name: 'Twin 5e6',
      detectors: det,
      endmembers: ['F1', 'F2', 'F3'],
      signatures: sigTwin,
      method: 'nnls',
    });
    const trueTwin = [12000, 8000, 15000];
    const twinDs = makeDs(
      det,
      sigTwin.map((r) => new Float32Array([r[0] * trueTwin[0] + r[1] * trueTwin[1] + r[2] * trueTwin[2]])),
    );
    const twinRes = unmixSpectral(twinDs, twinModel, 'nnls');
    expect(twinRes.dataset.columns[0][0]).toBeGreaterThan(10000);
    expect(twinRes.dataset.columns[1][0]).toBeGreaterThan(6000);
    expect(twinRes.dataset.columns[2][0]).toBeCloseTo(15000, 0);
  });

  it('auto-spillover and SSM handle eventMasks.unstained, rare 1.5% positives, bead-vs-cell AF, 10-bit ranges, negative baselines, pre-comp saturation, and numerical edge cases', () => {
    const rng = new SeededRng(20260403);
    const n = 2000;

    // 1. eventMasks.unstained honored in computeSpilloverFromControls
    const uMask = new Uint8Array(n);
    const u0 = new Float32Array(n);
    const u1 = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      uMask[i] = i < n * 0.4 ? 1 : 0;
      u0[i] = i < n * 0.4 ? rng.normal(100, 20) : rng.normal(12000, 200);
      u1[i] = i < n * 0.4 ? rng.normal(100, 20) : rng.normal(15000, 200);
    }
    const c1_0 = Float32Array.from({ length: n }, () => rng.normal(20000, 500));
    const c1_1 = Float32Array.from({ length: n }, (_, i) => 100 + 0.25 * (c1_0[i] - 100) + rng.normal(0, 80));
    const c2_1 = Float32Array.from({ length: n }, () => rng.normal(20000, 500));
    const c2_0 = Float32Array.from({ length: n }, (_, i) => 100 + 0.10 * (c2_1[i] - 100) + rng.normal(0, 80));
    const maskedComp = computeSpilloverFromControls({
      unstained: makeDs(['Ch1', 'Ch2'], [u0, u1], { modality: 'conventional' }),
      singleStains: {
        Ch1: makeDs(['Ch1', 'Ch2'], [c1_0, c1_1], { modality: 'conventional' }),
        Ch2: makeDs(['Ch1', 'Ch2'], [c2_0, c2_1], { modality: 'conventional' }),
      },
      channels: ['Ch1', 'Ch2'],
      eventMasks: { unstained: uMask },
    });
    expect(maskedComp.spillover[0][1]).toBeCloseTo(0.25, 2);
    expect(maskedComp.spillover[1][0]).toBeCloseTo(0.10, 2);

    // 2. Rare 1.5%-positive control + unstained
    const unst = makeDs(
      ['FITC-A', 'PE-A'],
      [
        Float32Array.from({ length: n }, () => rng.normal(100, 30)),
        Float32Array.from({ length: n }, () => rng.normal(100, 30)),
      ],
      { modality: 'conventional' },
    );
    const rare0 = new Float32Array(n);
    const rare1 = new Float32Array(n);
    const pe0 = new Float32Array(n);
    const pe1 = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const s = i >= n * 0.985 ? rng.normal(50000, 2500) : 0;
      rare0[i] = 100 + s + rng.normal(0, 30);
      rare1[i] = 100 + 0.25 * s + rng.normal(0, 30);
      const s2 = i >= n * 0.5 ? rng.normal(40000, 2000) : 0;
      pe1[i] = 100 + s2 + rng.normal(0, 30);
      pe0[i] = 100 + 0.08 * s2 + rng.normal(0, 30);
    }
    const rareComp = computeSpilloverFromControls({
      unstained: unst,
      singleStains: {
        'FITC-A': makeDs(['FITC-A', 'PE-A'], [rare0, rare1], { modality: 'conventional' }),
        'PE-A': makeDs(['FITC-A', 'PE-A'], [pe0, pe1], { modality: 'conventional' }),
      },
      channels: ['FITC-A', 'PE-A'],
    });
    expect(rareComp.spillover[0][1]).toBeCloseTo(0.25, 2);

    // 3. Bead controls (neg=900, pos=2900) vs low-AF unstained cells (100)
    const bead0 = new Float32Array(n);
    const bead1 = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const s = i >= n * 0.55 ? rng.normal(2000, 140) : 0;
      bead0[i] = 900 + s + rng.normal(0, 60);
      bead1[i] = 1400 + 0.20 * s + rng.normal(0, 60);
    }
    const beadComp = computeSpilloverFromControls({
      unstained: unst,
      singleStains: {
        'FITC-A': makeDs(['FITC-A', 'PE-A'], [bead0, bead1], { modality: 'conventional' }),
        'PE-A': makeDs(['FITC-A', 'PE-A'], [pe0, pe1], { modality: 'conventional' }),
      },
      channels: ['FITC-A', 'PE-A'],
    });
    expect(beadComp.spillover[0][1]).toBeCloseTo(0.20, 2);

    // 4. 10-bit instrument (range = 1000, neg=10, pos=150) & baseline-subtracted (neg=-150, pos=+300)
    const u10 = makeDs(
      ['FL1', 'FL2'],
      [
        Float32Array.from({ length: n }, () => rng.normal(10, 2)),
        Float32Array.from({ length: n }, () => rng.normal(10, 2)),
      ],
      { range: 1000, modality: 'conventional' },
    );
    const b10_0 = Float32Array.from({ length: n }, (_, i) => 10 + (i >= n * 0.7 ? rng.normal(140, 10) : 0) + rng.normal(0, 2));
    const b10_1 = Float32Array.from({ length: n }, (_, i) => 10 + 0.35 * Math.max(0, b10_0[i] - 10) + rng.normal(0, 2));
    const b10_2_1 = Float32Array.from({ length: n }, (_, i) => 10 + (i >= n * 0.5 ? rng.normal(600, 20) : 0) + rng.normal(0, 2));
    const b10_2_0 = Float32Array.from({ length: n }, (_, i) => 10 + 0.12 * Math.max(0, b10_2_1[i] - 10) + rng.normal(0, 2));
    const comp10 = computeSpilloverFromControls({
      unstained: u10,
      singleStains: {
        FL1: makeDs(['FL1', 'FL2'], [b10_0, b10_1], { range: 1000, modality: 'conventional' }),
        FL2: makeDs(['FL1', 'FL2'], [b10_2_0, b10_2_1], { range: 1000, modality: 'conventional' }),
      },
      channels: ['FL1', 'FL2'],
    });
    expect(comp10.spillover[0][1]).toBeCloseTo(0.35, 2);

    const uSub = makeDs(
      ['FL1', 'FL2'],
      [
        Float32Array.from({ length: n }, () => rng.normal(-150, 25)),
        Float32Array.from({ length: n }, () => rng.normal(-150, 25)),
      ],
      { modality: 'conventional' },
    );
    const sub0 = new Float32Array(n);
    const sub1 = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const s = i >= n * 0.65 ? rng.normal(450, 40) : 0;
      sub0[i] = -150 + s + rng.normal(0, 25);
      sub1[i] = -150 + 0.40 * s + rng.normal(0, 25);
    }
    const compSub = computeSpilloverFromControls({
      unstained: uSub,
      singleStains: {
        FL1: makeDs(['FL1', 'FL2'], [sub0, sub1], { modality: 'conventional' }),
        FL2: makeDs(['FL1', 'FL2'], [pe0, pe1], { modality: 'conventional' }),
      },
      channels: ['FL1', 'FL2'],
    });
    expect(compSub.spillover[0][1]).toBeCloseTo(0.40, 2);

    // 5. Pre-compensation saturation filtering in SSM prevents 38.7x blowup
    const satComp = buildCompensationMatrix({ channels: ['Ch1', 'Ch2'], matrix: [[1, 0.4], [0.3, 1]] });
    const sat0 = new Float32Array(n);
    const sat1 = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let x1 = 100;
      if (i >= n * 0.5 && i < n * 0.8) x1 = rng.normal(180000, 10000);
      else if (i >= n * 0.8) x1 = rng.normal(350000, 20000);
      sat0[i] = Math.min(262144, x1 + rng.normal(0, Math.sqrt(1600 + 8 * x1)));
      sat1[i] = Math.min(262144, 0.4 * x1 + rng.normal(0, Math.sqrt(1600 + 3.2 * x1)));
    }
    const chUnst = makeDs(
      ['Ch1', 'Ch2'],
      [
        Float32Array.from({ length: n }, () => rng.normal(100, 30)),
        Float32Array.from({ length: n }, () => rng.normal(100, 30)),
      ],
      { modality: 'conventional' },
    );
    const ssmSat = computeSpilloverSpreadingMatrix(
      { Ch1: makeDs(['Ch1', 'Ch2'], [sat0, sat1], { modality: 'conventional' }), Ch2: chUnst },
      satComp,
    );
    expect(ssmSat[0][1]).toBeGreaterThan(1.0);
    expect(ssmSat[0][1]).toBeLessThan(5.0);

    // 6. Scale-invariant regularized pseudoinverse, FLOWCYTO_COMP_REGULARIZED keyword, and tiny symmetricEigenvalues
    const regHi = buildCompensationMatrix(
      { channels: ['A', 'B'], matrix: [[1e160, 1e160], [1e160, 1e160]] },
      'hi',
      'Hi',
      { singularHandling: 'pseudoinverse' },
    );
    expect(regHi.regularized).toBe(true);
    const regLo = buildCompensationMatrix(
      { channels: ['A', 'B'], matrix: [[1e-165, 1e-165], [1e-165, 1e-165]] },
      'lo',
      'Lo',
      { singularHandling: 'pseudoinverse' },
    );
    expect(regLo.regularized).toBe(true);
    const regApplied = applyCompensation(
      makeDs(['A', 'B'], [new Float32Array([100]), new Float32Array([100])], { modality: 'conventional' }),
      buildCompensationMatrix({ channels: ['A', 'B'], matrix: [[1, 1], [1, 1]] }, 'r', 'R', {
        singularHandling: 'pseudoinverse',
      }),
    );
    expect(regApplied.keywords.FLOWCYTO_COMP_REGULARIZED).toBe('true');

    const tinyEig = symmetricEigenvalues([[0, 1e-25], [1e-25, 0]]).sort((a, b) => a - b);
    expect(tinyEig[0]).toBeCloseTo(-1e-25, 35);
    expect(tinyEig[1]).toBeCloseTo(1e-25, 35);
  });

  it('extractSpectralSignatures handles high-AF tissue unstained, rare 3% controls, 10% saturated controls, cross-contamination QC, $PnV mismatches, and multi-AF extraction', () => {
    const rng = new SeededRng(20260404);
    const D = 24;
    const det = Array.from({ length: D }, (_, d) => `D${d + 1}`);
    const gauss = (c: number, w: number) => Array.from({ length: D }, (_, d) => Math.exp(-0.5 * ((d - c) / w) ** 2));
    const afLymph = gauss(4, 2.5);
    const afMacro = gauss(14, 3.0);
    const fitcSpec = gauss(9, 1.8);
    const apcSpec = gauss(20, 1.8);
    const peFireSpec = gauss(13, 1.6);
    const peCy5Spec = gauss(16, 1.6);

    const n = 2000;
    // High-AF liver-like unstained (15,000 amplitude across Violet/Blue/YG)
    const highAfCols = Array.from({ length: D }, (_, d) =>
      Float32Array.from({ length: n }, () => Math.max(0, 15000 * (0.5 * afLymph[d] + afMacro[d]) + rng.normal(0, 100))),
    );
    const highAfUns = makeDs(det, highAfCols, { sampleName: 'Liver_unstained.fcs', voltages: new Array(D).fill(500) });

    // Low-AF bead control (neg=100, pos=8000 on APC -> below Liver AF on many detectors!)
    const lowAfBeadCols = Array.from({ length: D }, (_, d) =>
      Float32Array.from({ length: n }, (_, i) =>
        100 + (i >= n * 0.5 ? 8000 * apcSpec[d] : 0) + rng.normal(0, 30),
      ),
    );
    const lowAfBead = makeDs(det, lowAfBeadCols, { sampleName: 'APC (Beads).fcs', voltages: new Array(D).fill(500) });

    const liverModel = extractSpectralSignatures({
      unstained: highAfUns,
      singleStains: { APC: lowAfBead },
      detectors: det,
      includeAutofluorescence: true,
    });
    const extractedApc = liverModel.signatures.map((r) => r[0]);
    expect(cosineSim(extractedApc, apcSpec)).toBeGreaterThan(0.99);
    expect(liverModel.warnings?.some((w) => /lower baseline/i.test(w))).toBe(true);

    // Rare 3% positive + 10% saturated positive + cross-contaminated control + $PnV shift
    const stdUnsCols = Array.from({ length: D }, (_, d) =>
      Float32Array.from({ length: n }, () => Math.max(0, 1000 * afLymph[d] + rng.normal(0, 30))),
    );
    const stdUns = makeDs(det, stdUnsCols, { voltages: new Array(D).fill(500) });

    const rareCols = Array.from({ length: D }, (_, d) =>
      Float32Array.from({ length: n }, (_, i) =>
        Math.max(0, 1000 * afLymph[d] + (i >= n * 0.97 ? 60000 * apcSpec[d] : 0) + rng.normal(0, 30)),
      ),
    );
    const sat10Cols = Array.from({ length: D }, (_, d) =>
      Float32Array.from({ length: n }, (_, i) =>
        Math.min(262144, Math.max(0, 1000 * afLymph[d] + (i >= n * 0.90 ? 320000 * fitcSpec[d] : 0) + rng.normal(0, 30))),
      ),
    );
    const contamCols = Array.from({ length: D }, (_, d) =>
      Float32Array.from({ length: n }, (_, i) => {
        if (i < n * 0.55) return 100 + rng.normal(0, 30);
        if (i < n * 0.80) return 100 + 80000 * peFireSpec[d] + rng.normal(0, 80);
        return 100 + 120000 * peCy5Spec[d] + rng.normal(0, 80);
      }),
    );

    const shiftedSample = makeDs(det, stdUnsCols, {
      voltages: Array.from({ length: D }, (_, d) => (d < 12 ? 600 : 500)),
    });
    const probeModel = extractSpectralSignatures({
      unstained: stdUns,
      referenceDataset: shiftedSample,
      singleStains: {
        APC_rare: makeDs(det, rareCols, { voltages: new Array(D).fill(500) }),
        FITC_sat10: makeDs(det, sat10Cols, { voltages: new Array(D).fill(500) }),
        PEFire_contam: makeDs(det, contamCols, { voltages: new Array(D).fill(500) }),
      },
      detectors: det,
      includeAutofluorescence: false,
    });
    expect(cosineSim(probeModel.signatures.map((r) => r[0]), apcSpec)).toBeGreaterThan(0.99);
    expect(cosineSim(probeModel.signatures.map((r) => r[1]), fitcSpec)).toBeGreaterThan(0.99);
    expect(probeModel.warnings?.some((w) => /saturated positive/i.test(w))).toBe(true);
    expect(probeModel.warnings?.some((w) => /cross-contaminated|spectrally bimodal/i.test(w))).toBe(true);
    expect(probeModel.warnings?.some((w) => /\$PnV/i.test(w))).toBe(true);

    // Multi-AF heterogeneity warning + automatic 2-AF extraction eliminates macrophage false positives
    const multiAfCols = Array.from({ length: D }, (_, d) =>
      Float32Array.from({ length: n }, (_, i) => {
        const spec = i < n * 0.5 ? afLymph[d] : afMacro[d];
        const amp = i < n * 0.5 ? 2000 : 8000;
        return Math.max(0, amp * spec + rng.normal(0, 35));
      }),
    );
    const multiUns = makeDs(det, multiAfCols);
    const cleanFitc = makeDs(
      det,
      Array.from({ length: D }, (_, d) =>
        Float32Array.from({ length: n }, (_, i) =>
          2000 * afLymph[d] + (i >= n * 0.5 ? 40000 * fitcSpec[d] : 0) + rng.normal(0, 35),
        ),
      ),
    );
    const m1Af = extractSpectralSignatures({
      unstained: multiUns,
      singleStains: { FITC: cleanFitc },
      detectors: det,
      includeAutofluorescence: true,
    });
    expect(m1Af.warnings?.some((w) => /heterogeneous multi-population autofluorescence/i.test(w))).toBe(true);

    const m2Af = extractSpectralSignatures({
      unstained: multiUns,
      singleStains: { FITC: cleanFitc },
      detectors: det,
      includeAutofluorescence: true,
      numAutofluorescenceComponents: 'auto',
    });
    expect(m2Af.autofluorescenceSignatures).toHaveLength(2);
    expect(m2Af.fluorophores).toEqual(['FITC']);
    const unmixedUnst = unmixSpectral(multiUns, m2Af, 'ols');
    let meanFalsePosFitc = 0;
    const fitcCol = unmixedUnst.dataset.columns[0];
    for (let i = n * 0.5; i < n; i++) meanFalsePosFitc += fitcCol[i];
    meanFalsePosFitc /= n * 0.5;
    expect(Math.abs(meanFalsePosFitc)).toBeLessThan(100);

    // Validation: buildSpectralUnmixingModel rejects all-zero column & preserves Infinity on rank-deficient matrix
    expect(() =>
      buildSpectralUnmixingModel({
        id: 'z',
        name: 'Z',
        detectors: ['D1', 'D2'],
        endmembers: ['F1', 'F2'],
        signatures: [[0, 0], [0, 0]],
      }),
    ).toThrow(/all zeros/i);
    const rankDef = buildSpectralUnmixingModel({
      id: 'rd',
      name: 'RD',
      detectors: ['D1', 'D2'],
      endmembers: ['F1', 'F2'],
      signatures: [[1, 1], [1, 1]],
    });
    expect(rankDef.conditionNumber).toBe(Infinity);
  });
});
