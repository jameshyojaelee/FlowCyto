import { describe, expect, it } from 'vitest';
import {
  createEmptyWorkspace,
  CYTO_TOOLS,
  defaultTransformForChannel,
  findKdePeaks,
  getLogicleScale,
  runIsolationTreeSd,
  runTimeSeriesQc,
} from '../src/index.js';
import type { FcsDataset } from '../src/types.js';

function makeRng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randn(rng: () => number): number {
  let u = 0;
  let v = 0;
  while (u <= 1e-12) u = rng();
  while (v <= 1e-12) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function makeDs(
  channels: Array<{
    name: string;
    stain?: string;
    range?: number;
    isScatterOrTime?: boolean;
    amplification?: [number, number];
    display?: 'LIN' | 'LOG';
  }>,
  columns: Float32Array[],
  opts?: { sampleName?: string; modality?: FcsDataset['modality']; timestep?: number },
): FcsDataset {
  const n = columns[0]?.length ?? 0;
  const kw: Record<string, string> = {
    $FIL: opts?.sampleName ?? 'QcHardening.fcs',
    $TOT: String(n),
    $PAR: String(channels.length),
  };
  if (opts?.timestep !== undefined) kw.$TIMESTEP = String(opts.timestep);
  return {
    version: 'FCS3.1',
    sampleName: opts?.sampleName ?? 'QcHardening.fcs',
    eventCount: n,
    channels: channels.map((c, idx) => ({
      index: idx + 1,
      name: c.name,
      stain: c.stain ?? '',
      label: c.stain ? `${c.name} (${c.stain})` : c.name,
      range: c.range ?? 262144,
      bits: 32,
      gain: 1,
      amplification: c.amplification ?? [0, 0],
      display: c.display ?? (c.isScatterOrTime ? 'LIN' : 'LOG'),
      isScatterOrTime: Boolean(c.isScatterOrTime),
    })),
    columns,
    keywords: kw,
    modality: opts?.modality ?? 'conventional',
    dataType: 'F',
    byteOrder: 'LE',
    delimiter: '/',
    timestep: opts?.timestep,
  };
}

function scoreMask(goodMask: Uint8Array, gtBad: Uint8Array) {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  for (let i = 0; i < goodMask.length; i++) {
    const predBad = goodMask[i] === 0;
    const trueBad = gtBad[i] === 1;
    if (predBad && trueBad) tp++;
    else if (predBad && !trueBad) fp++;
    else if (!predBad && trueBad) fn++;
    else tn++;
  }
  const rec = tp + fn > 0 ? tp / (tp + fn) : 1;
  const fpr = fp + tn > 0 ? fp / (fp + tn) : 0;
  const f1 = 2 * tp + fp + fn > 0 ? (2 * tp) / (2 * tp + fp + fn) : 1;
  const balAcc = 0.5 * (rec + (1 - fpr));
  return { tp, fp, fn, tn, rec, fpr, f1, balAcc };
}

describe('PeacoQC KDE-peak, IsolationTree, MAD, flow-rate, and acquisition-order hardening', () => {
  it('catches multimodal mean-preserving collapse, 15% minority peak drift, scatter-only clogs, and multivariate IsolationTree shifts without 0.015 MAD floor blindness', () => {
    const scale = getLogicleScale({ T: 262144, W: 0.5, M: 4.5, A: 0 });

    // Direct KDE peak detection unit check
    const rngKde = makeRng(100);
    const bim = new Float64Array(1000);
    for (let i = 0; i < 1000; i++) bim[i] = (i < 500 ? 0.28 : 0.78) + randn(rngKde) * 0.03;
    const peaks = findKdePeaks(bim);
    expect(peaks.length).toBe(2);
    expect(peaks[0]).toBeCloseTo(0.28, 1);
    expect(peaks[1]).toBeCloseTo(0.78, 1);

    // 1. Mean-preserving bimodal collapse (0.28 / 0.78 -> 0.53)
    const rngA = makeRng(110);
    const nA = 20000;
    const tA = new Float32Array(nA);
    const fscA = new Float32Array(nA);
    const fl1A = new Float32Array(nA);
    const gtA = new Uint8Array(nA);
    for (let i = 0; i < nA; i++) {
      tA[i] = i * 0.01;
      fscA[i] = 100000 + randn(rngA) * 10000;
      const bad = i >= 8000 && i < 10500;
      gtA[i] = bad ? 1 : 0;
      fl1A[i] = bad
        ? scale.inverse(0.53 + randn(rngA) * 0.03)
        : scale.inverse((rngA() < 0.5 ? 0.28 : 0.78) + randn(rngA) * 0.03);
    }
    const qcA = runTimeSeriesQc(
      makeDs(
        [
          { name: 'Time', range: 1000, isScatterOrTime: true },
          { name: 'FSC-A', isScatterOrTime: true },
          { name: 'FL1-A' },
        ],
        [tA, fscA, fl1A],
        { timestep: 0.01 },
      ),
    );
    const mA = scoreMask(qcA.mask, gtA);
    expect(mA.rec).toBeGreaterThan(0.95);
    expect(mA.f1).toBeGreaterThan(0.6);

    // 2. Minority 15% positive peak shift (0.82 -> 0.58)
    const rngB = makeRng(111);
    const fl1B = new Float32Array(nA);
    for (let i = 0; i < nA; i++) {
      const bad = gtA[i] === 1;
      const isPos = rngB() < 0.15;
      fl1B[i] = scale.inverse(
        isPos ? (bad ? 0.58 : 0.82) + randn(rngB) * 0.015 : 0.22 + randn(rngB) * 0.05,
      );
    }
    const qcB = runTimeSeriesQc(
      makeDs(
        [
          { name: 'Time', range: 1000, isScatterOrTime: true },
          { name: 'FSC-A', isScatterOrTime: true },
          { name: 'FL1-A' },
        ],
        [tA, fscA, fl1B],
        { timestep: 0.01 },
      ),
    );
    const mB = scoreMask(qcB.mask, gtA);
    expect(mB.rec).toBeGreaterThan(0.95);
    expect(mB.f1).toBeGreaterThan(0.6);

    // 3. Scatter-only (FSC/SSC) clog with stationary fluorescence
    const rngD = makeRng(113);
    const fscD = new Float32Array(nA);
    const sscD = new Float32Array(nA);
    const fl1D = new Float32Array(nA);
    for (let i = 0; i < nA; i++) {
      const bad = gtA[i] === 1;
      fscD[i] = (bad ? 45000 : 120000) + randn(rngD) * 8000;
      sscD[i] = (bad ? 140000 : 50000) + randn(rngD) * 6000;
      fl1D[i] = 500 + randn(rngD) * 100;
    }
    const qcD = runTimeSeriesQc(
      makeDs(
        [
          { name: 'Time', range: 1000, isScatterOrTime: true },
          { name: 'FSC-A', isScatterOrTime: true },
          { name: 'SSC-A', isScatterOrTime: true },
          { name: 'FL1-A' },
        ],
        [tA, fscD, sscD, fl1D],
        { timestep: 0.01 },
      ),
    );
    const mD = scoreMask(qcD.mask, gtA);
    expect(mD.rec).toBeGreaterThan(0.95);
    expect(qcD.flaggedChannels.some((c) => c === 'FSC-A' || c === 'SSC-A')).toBe(true);

    // 4. Multivariate IsolationTree + sub-0.060 Logicle shift (+0.045 across 10 channels, 40k events)
    const rngIt = makeRng(119);
    const nIt = 40000;
    const tIt = Float32Array.from({ length: nIt }, (_, i) => i * 0.01);
    const fscIt = Float32Array.from({ length: nIt }, () => 100000 + randn(rngIt) * 10000);
    const gtIt = new Uint8Array(nIt);
    for (let i = 16000; i < 24000; i++) gtIt[i] = 1;
    const chIt: Array<{ name: string; range?: number; isScatterOrTime?: boolean }> = [
      { name: 'Time', range: 1000, isScatterOrTime: true },
      { name: 'FSC-A', isScatterOrTime: true },
    ];
    const colsIt: Float32Array[] = [tIt, fscIt];
    for (let c = 0; c < 10; c++) {
      chIt.push({ name: `FL${c + 1}-A` });
      const col = new Float32Array(nIt);
      for (let i = 0; i < nIt; i++) {
        col[i] = scale.inverse(0.45 + (gtIt[i] ? 0.045 : 0) + randn(rngIt) * 0.05);
      }
      colsIt.push(col);
    }
    const qcIt = runTimeSeriesQc(makeDs(chIt, colsIt, { timestep: 0.01 }));
    const mIt = scoreMask(qcIt.mask, gtIt);
    expect(qcIt.totalBins).toBeGreaterThanOrEqual(150);
    expect(mIt.f1).toBeGreaterThan(0.95);
    expect(mIt.fpr).toBeLessThan(0.02);

    // Direct IsolationTree sanity check
    const feat = new Float64Array(160);
    for (let i = 0; i < 160; i++) feat[i] = i >= 60 && i < 90 ? 1.0 : 0.0;
    const keep = runIsolationTreeSd([feat], 160, 0.6);
    for (let i = 60; i < 90; i++) expect(keep[i]).toBe(0);
    for (let i = 0; i < 60; i++) expect(keep[i]).toBe(1);
  });

  it('prevents false positives on benign speed switches and 64-channel clean files while catching 60s freezes and preserving acquisition order on non-monotonic Time', () => {
    const scale = getLogicleScale({ T: 262144, W: 0.5, M: 4.5, A: 0 });

    // 1. Benign Low -> High speed change (30% Low -> 70% High, 100% stationary fluorescence)
    const rngSpd = makeRng(116);
    const nSpd = 20000;
    const tSpd = new Float32Array(nSpd);
    const fl1Spd = new Float32Array(nSpd);
    let tAcc = 0;
    for (let i = 0; i < nSpd; i++) {
      tAcc += i < 6000 ? 0.05 : 0.01;
      tSpd[i] = tAcc;
      fl1Spd[i] = (rngSpd() < 0.4 ? 25000 : 300) + randn(rngSpd) * 100;
    }
    const qcSpd = runTimeSeriesQc(
      makeDs(
        [
          { name: 'Time', range: 1000, isScatterOrTime: true },
          { name: 'FL1-A' },
        ],
        [tSpd, fl1Spd],
        { timestep: 0.01 },
      ),
    );
    expect(qcSpd.passed).toBe(true);
    expect(qcSpd.goodEventFraction).toBeGreaterThan(0.99);
    expect(qcSpd.warnings.some((w) => /speed change/i.test(w))).toBe(true);

    // 2. Clean 64-channel bimodal stationary file -> < 1% FPR
    const rng64 = makeRng(5000);
    const n64 = 12000;
    const ch64: Array<{ name: string; range?: number; isScatterOrTime?: boolean }> = [
      { name: 'Time', range: 1000, isScatterOrTime: true },
    ];
    const cols64: Float32Array[] = [Float32Array.from({ length: n64 }, (_, i) => i * 0.01)];
    for (let c = 0; c < 64; c++) {
      ch64.push({ name: `UV${c + 1}-A` });
      const col = new Float32Array(n64);
      for (let i = 0; i < n64; i++) {
        col[i] = scale.inverse((rng64() < 0.5 ? 0.2 : 0.8) + randn(rng64) * 0.04);
      }
      cols64.push(col);
    }
    const qc64 = runTimeSeriesQc(makeDs(ch64, cols64, { modality: 'spectral', timestep: 0.01 }));
    expect(qc64.passed).toBe(true);
    expect(1 - qc64.goodEventFraction).toBeLessThan(0.01);

    // 3. 60-second acquisition freeze right at a bin boundary -> caught!
    const rngFrz = makeRng(702);
    const nFrz = 20000;
    const tFrz = Float32Array.from({ length: nFrz }, (_, i) => i * 0.01 + (i >= 10000 ? 60 : 0));
    const flFrz = Float32Array.from({ length: nFrz }, () => 2000 + randn(rngFrz) * 200);
    const qcFrz = runTimeSeriesQc(
      makeDs(
        [
          { name: 'Time', range: 1000, isScatterOrTime: true },
          { name: 'FL1-A' },
        ],
        [tFrz, flFrz],
        { timestep: 0.01 },
      ),
    );
    expect(qcFrz.flaggedBinCount).toBeGreaterThan(0);
    expect(qcFrz.bins.some((b) => b.reasons.includes('flow_rate'))).toBe(true);

    // 4. Non-monotonic concatenated tubes (Tube 2 Time reset 0..60) -> NEVER sorts, catches Tube 2 cleanly!
    const rngCat = makeRng(103);
    const tCat = new Float32Array(nSpd);
    const flCat = new Float32Array(nSpd);
    const gtCat = new Uint8Array(nSpd);
    for (let i = 0; i < nSpd; i++) {
      const inTube2 = i >= 14000;
      gtCat[i] = inTube2 ? 1 : 0;
      tCat[i] = inTube2 ? (i - 14000) * 0.01 : i * 0.01;
      flCat[i] = (inTube2 ? 45000 : 1500) + randn(rngCat) * 300;
    }
    const qcCat = runTimeSeriesQc(
      makeDs(
        [
          { name: 'Time', range: 1000, isScatterOrTime: true },
          { name: 'FL1-A' },
        ],
        [tCat, flCat],
        { timestep: 0.01 },
      ),
    );
    const mCat = scoreMask(qcCat.mask, gtCat);
    expect(qcCat.nonMonotonicTime).toBe(true);
    expect(qcCat.warnings.some((w) => /non-monotonic/i.test(w))).toBe(true);
    expect(mCat.rec).toBeGreaterThan(0.95);
    expect(mCat.balAcc).toBeGreaterThan(0.9);
  });

  it('handles 0/<50 events, margin-first isolation, lower-margin clipping, options.channels, coarse/500k clocks, CyTOF outlier+zeros, no maxV=25 cliff, non-standard Time/SORT, and MCP qc metadata', () => {
    // 1. 0-event and <50-event tubes fail QC as unassessed
    const qc0 = runTimeSeriesQc(
      makeDs(
        [
          { name: 'Time', isScatterOrTime: true },
          { name: 'FL1-A' },
        ],
        [new Float32Array(0), new Float32Array(0)],
      ),
    );
    expect(qc0.passed).toBe(false);
    expect(qc0.warnings.some((w) => /0 events|unassessed/i.test(w))).toBe(true);

    const qc49 = runTimeSeriesQc(
      makeDs(
        [
          { name: 'Time', isScatterOrTime: true },
          { name: 'FL1-A' },
        ],
        [Float32Array.from({ length: 49 }, (_, i) => i), new Float32Array(49).fill(1000)],
      ),
    );
    expect(qc49.passed).toBe(false);
    expect(qc49.warnings.some((w) => /unassessed|too few events/i.test(w))).toBe(true);

    // 2. Margin removal FIRST + lower-margin -111 + non-saturated bright 261,900..262,100 + options.channels
    const rngM = makeRng(6001);
    const nM = 10000;
    const tM = Float32Array.from({ length: nM }, (_, i) => i * 0.01);
    const fl1M = new Float32Array(nM);
    const fl2M = new Float32Array(nM);
    const gtM = new Uint8Array(nM);
    for (let i = 0; i < nM; i++) {
      const isLow = i % 20 === 0;
      gtM[i] = isLow ? 1 : 0;
      fl1M[i] = isLow ? -111 : 2000 + randn(rngM) * 300;
      fl2M[i] = i % 20 === 1 ? 261900 + rngM() * 200 : 5000 + randn(rngM) * 500;
    }
    fl2M[0] = 262144;
    gtM[0] = 1;
    const dsM = makeDs(
      [
        { name: 'Time', range: 1000, isScatterOrTime: true },
        { name: 'FL1-A' },
        { name: 'FL2-A' },
      ],
      [tM, fl1M, fl2M],
      { timestep: 0.01 },
    );
    const qcM = runTimeSeriesQc(dsM);
    const mM = scoreMask(qcM.mask, gtM);
    expect(mM.f1).toBeGreaterThan(0.99);

    // options.channels excludes unsaturated FL2-A check when only FL1-A requested
    const flSatOnly = new Float32Array(nM).fill(262144);
    const flCleanOnly = Float32Array.from({ length: nM }, () => 2000 + randn(rngM) * 200);
    const qcCh = runTimeSeriesQc(
      makeDs(
        [
          { name: 'Time', range: 1000, isScatterOrTime: true },
          { name: 'FL1-A' },
          { name: 'FL2-A' },
        ],
        [tM, flCleanOnly, flSatOnly],
        { timestep: 0.01 },
      ),
      { channels: ['FL1-A'] },
    );
    expect(qcCh.marginEvents).toBe(0);
    expect(qcCh.goodEventFraction).toBeGreaterThan(0.99);

    // 3. Coarse 25-tick clock must NOT collapse signal-drift bins (p3_04a)
    const rngC = makeRng(105);
    const nC = 20000;
    const tC = Float32Array.from({ length: nC }, (_, i) => Math.floor((i * 25) / nC));
    const flC = new Float32Array(nC);
    const gtC = new Uint8Array(nC);
    for (let i = 0; i < nC; i++) {
      const bad = i >= 9500 && i < 10500;
      gtC[i] = bad ? 1 : 0;
      flC[i] = (bad ? 25000 : 2000) + randn(rngC) * 400;
    }
    const qcC = runTimeSeriesQc(
      makeDs(
        [
          { name: 'Time', range: 1000, isScatterOrTime: true },
          { name: 'FL1-A' },
        ],
        [tC, flC],
        { timestep: 0.01 },
      ),
    );
    const mC = scoreMask(qcC.mask, gtC);
    expect(qcC.flowRateAssessed).toBe(false);
    expect(qcC.totalBins).toBeGreaterThanOrEqual(40);
    expect(mC.rec).toBeGreaterThan(0.95);
    expect(mC.fpr).toBeLessThan(0.15);

    // 4. CyTOF zero-inflated 4x shift + single 1e6 outlier
    const rngCy = makeRng(117);
    const nCy = 20000;
    const tCy = Float32Array.from({ length: nCy }, (_, i) => i * 0.01);
    const cd3 = new Float32Array(nCy);
    const gtCy = new Uint8Array(nCy);
    for (let i = 0; i < nCy; i++) {
      const bad = i >= 10000 && i < 12000;
      gtCy[i] = bad ? 1 : 0;
      cd3[i] = rngCy() < 0.8 ? 0 : Math.max(1, (bad ? 80 : 20) + randn(rngCy) * 4);
    }
    cd3[50] = 1e6;
    const dsCy = makeDs(
      [
        { name: 'Time', range: 1000, isScatterOrTime: true },
        { name: 'Er170Di', stain: 'CD3', range: 10000 },
      ],
      [tCy, cd3],
      { modality: 'cytof', timestep: 0.01 },
    );
    const qcCy = runTimeSeriesQc(dsCy);
    const mCy = scoreMask(qcCy.mask, gtCy);
    expect(mCy.rec).toBeGreaterThan(0.9);
    const cyTx = defaultTransformForChannel(dsCy.channels[1], 'cytof', cd3);
    expect(cyTx.type).toBe('arcsinh');
    if (cyTx.type === 'arcsinh') {
      expect(cyTx.max!).toBeLessThan(5000);
    }

    // 5. No discontinuous isAlreadyTransformed 70x cliff at maxV = 25
    const rngCliff = makeRng(701);
    const dim = Float32Array.from({ length: nM }, (_, i) =>
      Math.max(-10, Math.min(10, (i >= 4000 && i < 5000 ? 1.5 : 0) + randn(rngCliff) * 1.5)),
    );
    const dimPlus = Float32Array.from(dim);
    dimPlus[0] = 30;
    const z1 = Math.max(
      ...runTimeSeriesQc(
        makeDs(
          [
            { name: 'Time', range: 1000, isScatterOrTime: true },
            { name: 'BV785-A', range: 262144 },
          ],
          [tM, dim],
        ),
      ).bins.map((b) => b.maxSignalDriftZ),
    );
    const z2 = Math.max(
      ...runTimeSeriesQc(
        makeDs(
          [
            { name: 'Time', range: 1000, isScatterOrTime: true },
            { name: 'BV785-A', range: 262144 },
          ],
          [tM, dimPlus],
        ),
      ).bins.map((b) => b.maxSignalDriftZ),
    );
    expect(Math.abs(z1 - z2) / Math.max(1, z1)).toBeLessThan(0.1);

    // 6. Non-standard Time names (TIME_MSW+TIME_LSW, Time_ms, AcquisitionTime, Clock) & SORT exclusion + MCP qc tool fields
    const msw = new Float32Array(2000).fill(0);
    const lsw = Float32Array.from({ length: 2000 }, (_, i) => i * 10);
    const sortBits = Float32Array.from({ length: 2000 }, (_, i) => (i >= 1000 ? 4294967295 : 0));
    const flOk = Float32Array.from({ length: 2000 }, () => 2000 + randn(rngCliff) * 100);
    const dsMoFlo = makeDs(
      [
        { name: 'TIME_MSW', range: 4294967296, isScatterOrTime: true },
        { name: 'TIME_LSW', range: 4294967296, isScatterOrTime: true },
        { name: 'SORT', range: 4294967296, isScatterOrTime: false },
        { name: 'FL1-A', range: 262144 },
      ],
      [msw, lsw, sortBits, flOk],
      { sampleName: 'MoFlo_Sort.fcs', timestep: 0.001 },
    );
    const ctx = {
      datasets: new Map([[dsMoFlo.sampleName, dsMoFlo]]),
      activeSampleId: dsMoFlo.sampleName,
      workspace: createEmptyWorkspace('QC Tool Test'),
      provenance: [] as Array<{ tool: string; summary: string; timestamp: string }>,
    };
    const toolOut = CYTO_TOOLS.qc.execute({ sampleId: dsMoFlo.sampleName }, ctx);
    expect(toolOut.hasTimeChannel).toBe(true);
    expect(toolOut.flowRateAssessed).toBe(true);
    expect(toolOut.timeUnit).toBe('seconds');
    expect(toolOut.nonMonotonicTime).toBe(false);
    expect(Array.isArray(toolOut.warnings)).toBe(true);
    expect(toolOut.marginEvents).toBe(0);
    expect(toolOut.flaggedChannels).not.toContain('SORT');
    expect(toolOut.passed).toBe(true);
  });
});
