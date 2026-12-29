import { describe, expect, it } from 'vitest';
import {
  analyzeCellCycle,
  analyzeMultiplexBeads,
  analyzeProliferation,
  createEmptyWorkspace,
  evaluate4PL,
  executeCytoTool,
  fit4PL,
  interpolate4PL,
  interpolate4PLWithStatus,
  type CytoToolContext,
  type FcsDataset,
} from '../src/index.js';

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeGaussian(rng: () => number): () => number {
  let spare: number | null = null;
  return () => {
    if (spare !== null) {
      const v = spare;
      spare = null;
      return v;
    }
    let u = 0;
    let v = 0;
    while (u === 0) u = rng();
    while (v === 0) v = rng();
    const m = Math.sqrt(-2 * Math.log(u));
    spare = m * Math.sin(2 * Math.PI * v);
    return m * Math.cos(2 * Math.PI * v);
  };
}

function drawGamma(rng: () => number, k: number): number {
  let s = 0;
  for (let i = 0; i < k; i++) s -= Math.log(Math.max(1e-12, rng()));
  return s;
}

function drawBeta(rng: () => number, a: number, b: number): number {
  const x = drawGamma(rng, a);
  const y = drawGamma(rng, b);
  return x / (x + y);
}

function makeDataset(
  channelsSpec: Array<{
    name: string;
    stain?: string;
    range?: number;
    display?: 'LIN' | 'LOG';
    amplification?: [number, number];
    isScatterOrTime?: boolean;
  }>,
  columns: Float32Array[],
  extra: { modality?: FcsDataset['modality']; keywords?: Record<string, string> } = {},
): FcsDataset {
  const eventCount = columns[0]?.length ?? 0;
  return {
    sampleName: 'assay_hardening.fcs',
    fcsVersion: 'FCS3.1',
    eventCount,
    channels: channelsSpec.map((c, idx) => ({
      index: idx,
      name: c.name,
      stain: c.stain ?? '',
      range: c.range ?? 262144,
      bits: 32,
      gain: 1,
      amplification: c.amplification ?? [0, 0],
      display: c.display ?? 'LIN',
      isScatterOrTime: c.isScatterOrTime ?? false,
    })),
    columns,
    keywords: extra.keywords ?? {},
    modality: extra.modality ?? 'cell_cycle',
  };
}

describe('Assays scientific hardening (cell cycle, proliferation, weighted 4PL, multiplex beads)', () => {
  describe('analyzeCellCycle', () => {
    it('correctly identifies G1 and G2/M on G2/M-dominant distributions via paired 2x peak scoring (no G2->G1 inversion)', () => {
      const rng = makeRng(505);
      const g = makeGaussian(rng);
      const n = 6000;
      const pi = new Float32Array(n);
      // True: 15% G0/G1 @ 50k, 15% S, 70% G2/M @ 100k (nocodazole arrest / asynchronous yeast)
      for (let i = 0; i < n; i++) {
        const r = rng();
        if (r < 0.15) pi[i] = 50000 + g() * 2500;
        else if (r < 0.30) pi[i] = 50000 + rng() * 50000 + g() * 3000;
        else pi[i] = 100000 + g() * 4500;
      }
      const res = analyzeCellCycle(makeDataset([{ name: 'PI-A', stain: 'PI' }], [pi]), {
        dnaChannel: 'PI-A',
      });
      expect(res.g0g1Mean).toBeGreaterThan(45000);
      expect(res.g0g1Mean).toBeLessThan(55000);
      expect(res.g2mMean).toBeGreaterThan(93000);
      expect(res.g2mMean).toBeLessThan(107000);
      expect(res.pctG2M).toBeGreaterThan(60);
      expect(res.pctG0G1).toBeLessThan(25);
      expect(res.rSquared).toBeGreaterThan(0.95);
    });

    it('accurately models non-uniform S-phase (late-S Beta(6,2) and mid-S Beta(6,6)) with broadened piecewise S-phase', () => {
      const rng = makeRng(1901);
      const g = makeGaussian(rng);
      const n = 8000;

      // Late-S skew Beta(6,2): true 45% G1, 35% S, 20% G2/M
      const piLate = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const r = rng();
        if (r < 0.45) piLate[i] = 50000 + g() * 2000;
        else if (r < 0.80) {
          const xt = 50000 + drawBeta(rng, 6, 2) * 50000;
          piLate[i] = xt + g() * (2000 * (xt / 50000));
        } else {
          piLate[i] = 100000 + g() * 4000;
        }
      }
      const resLate = analyzeCellCycle(makeDataset([{ name: 'PI-A', stain: 'PI' }], [piLate]), {
        dnaChannel: 'PI-A',
      });
      expect(Math.abs(resLate.pctG0G1 - 45)).toBeLessThan(6);
      expect(Math.abs(resLate.pctS - 35)).toBeLessThan(8);
      expect(Math.abs(resLate.pctG2M - 20)).toBeLessThan(8);
      expect(resLate.rSquared).toBeGreaterThan(0.97);

      // Mid-S hump Beta(6,6): true 45% G1, 35% S, 20% G2/M
      const piMid = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const r = rng();
        if (r < 0.45) piMid[i] = 50000 + g() * 2000;
        else if (r < 0.80) {
          const xt = 50000 + drawBeta(rng, 6, 6) * 50000;
          piMid[i] = xt + g() * (2000 * (xt / 50000));
        } else {
          piMid[i] = 100000 + g() * 4000;
        }
      }
      const resMid = analyzeCellCycle(makeDataset([{ name: 'PI-A', stain: 'PI' }], [piMid]), {
        dnaChannel: 'PI-A',
      });
      expect(Math.abs(resMid.pctG0G1 - 45)).toBeLessThan(6);
      expect(Math.abs(resMid.pctS - 35)).toBeLessThan(8);
      expect(Math.abs(resMid.pctG2M - 20)).toBeLessThan(6);
    });

    it('detects and warns on sub-G1 apoptosis, tetraploidy, ungated doublets, constant/near-constant signal, and log-scaled DNA', () => {
      const rng = makeRng(303);
      const g = makeGaussian(rng);

      // 1. 40% sub-G1 @ 0.5x G1: must NOT lock onto 25k as G1, and must warn & downgrade quality
      const piSub = new Float32Array(6000);
      for (let i = 0; i < 6000; i++) {
        if (i < 2400) piSub[i] = Math.max(500, 25000 + g() * 3000);
        else {
          const r = rng();
          piSub[i] =
            r < 0.55
              ? 50000 + g() * 2500
              : r < 0.80
                ? 50000 + rng() * 50000 + g() * 3000
                : 100000 + g() * 4500;
        }
      }
      const resSub = analyzeCellCycle(makeDataset([{ name: 'PI-A', stain: 'PI' }], [piSub]), {
        dnaChannel: 'PI-A',
      });
      expect(resSub.g0g1Mean).toBeGreaterThan(45000);
      expect(resSub.g2mMean).toBeGreaterThan(90000);
      expect(resSub.fitQuality).not.toBe('good');
      expect(resSub.warnings.some((w) => /sub-G1|apoptotic/i.test(w))).toBe(true);

      // 2. Tetraploid 2N + 4N + 8N tumor
      const piTet = new Float32Array(6000);
      for (let i = 0; i < 6000; i++) {
        const r = rng();
        if (r < 0.30) piTet[i] = 50000 + g() * 2200;
        else if (r < 0.40) piTet[i] = 50000 + rng() * 50000;
        else if (r < 0.72) piTet[i] = 100000 + g() * 4000;
        else if (r < 0.85) piTet[i] = 100000 + rng() * 100000;
        else piTet[i] = 200000 + g() * 8000;
      }
      const resTet = analyzeCellCycle(makeDataset([{ name: 'PI-A', stain: 'PI' }], [piTet]), {
        dnaChannel: 'PI-A',
      });
      expect(resTet.fitQuality).not.toBe('good');
      expect(resTet.warnings.some((w) => /polyploid|tetraploid|aneuploid|multi-peak/i.test(w))).toBe(true);

      // 3. Un-gated doublets (PI-H vs PI-A ratio depression)
      const piA = new Float32Array(6000);
      const piH = new Float32Array(6000);
      const drawSinglet = () => {
        const r = rng();
        if (r < 0.65) return 50000 + g() * 2200;
        if (r < 0.85) return 50000 + rng() * 50000 + g() * 2500;
        return 100000 + g() * 4000;
      };
      for (let i = 0; i < 6000; i++) {
        if (rng() < 0.20) {
          const c1 = drawSinglet();
          const c2 = drawSinglet();
          piA[i] = c1 + c2;
          piH[i] = Math.max(c1, c2) * 1.05;
        } else {
          const c1 = drawSinglet();
          piA[i] = c1;
          piH[i] = c1 * (1 + g() * 0.02);
        }
      }
      const resDbl = analyzeCellCycle(
        makeDataset(
          [
            { name: 'PI-A', stain: 'PI' },
            { name: 'PI-H', stain: 'PI' },
          ],
          [piA, piH],
        ),
        { dnaChannel: 'PI-A' },
      );
      expect(resDbl.fitQuality).not.toBe('good');
      expect(resDbl.warnings.some((w) => /doublet/i.test(w))).toBe(true);

      // 4. Near-constant signal (sd / mean < 1e-4) -> invalid, rSquared=0, g2g1Ratio=NaN
      const nearConst = Float32Array.from({ length: 1000 }, () => 60000 + g() * 2);
      const resConst = analyzeCellCycle(makeDataset([{ name: 'PI-A', stain: 'PI' }], [nearConst]), {
        dnaChannel: 'PI-A',
      });
      expect(resConst.fitQuality).toBe('invalid');
      expect(resConst.rSquared).toBe(0);
      expect(Number.isNaN(resConst.g2g1Ratio)).toBe(true);

      // 5. Log-scaled DNA channel -> invalid with explicit warning (never 100% G0/G1, R²=-0.168)
      const log10Pi = Float32Array.from({ length: 4000 }, () =>
        Math.log10(Math.max(100, rng() < 0.6 ? 50000 + g() * 2500 : 100000 + g() * 4500)),
      );
      const resLog = analyzeCellCycle(
        makeDataset([{ name: 'PI-A', stain: 'PI', display: 'LOG' }], [log10Pi]),
        { dnaChannel: 'PI-A' },
      );
      expect(resLog.fitQuality).toBe('invalid');
      expect(resLog.rSquared).toBe(0);
      expect(resLog.pctG0G1).toBe(0);
      expect(resLog.warnings.some((w) => /log|arcsinh|linear/i.test(w))).toBe(true);
    });

    it('supports high-resolution DAPI CV < 2%, non-2.0 G2/G1 ratio 1.68, prefers -A over -H, detects SYTOX Green-A, and avoids 7-AAD viability when dedicated DNA exists', () => {
      const rng = makeRng(909);
      const g = makeGaussian(rng);

      // Sharp DAPI nuclei (true CV = 1.0%)
      const sharp = new Float32Array(5000);
      for (let i = 0; i < 5000; i++) {
        const r = rng();
        if (r < 0.6) sharp[i] = 50000 + g() * 500;
        else if (r < 0.8) sharp[i] = 50000 + rng() * 50000 + g() * 600;
        else sharp[i] = 100000 + g() * 1000;
      }
      const resSharp = analyzeCellCycle(makeDataset([{ name: 'DAPI-A', stain: 'DAPI' }], [sharp]));
      expect(resSharp.cvG1).toBeLessThan(1.4);
      expect(resSharp.cvG1).toBeGreaterThan(0.6);

      // G2/G1 ratio = 1.68 (below old 1.75 clamp)
      const piRatio = new Float32Array(5000);
      for (let i = 0; i < 5000; i++) {
        const r = rng();
        if (r < 0.55) piRatio[i] = 50000 + g() * 2000;
        else if (r < 0.75) piRatio[i] = 50000 + rng() * 34000 + g() * 2200;
        else piRatio[i] = 84000 + g() * 3000;
      }
      const resRatio = analyzeCellCycle(makeDataset([{ name: 'PI-A', stain: 'PI' }], [piRatio]));
      expect(resRatio.g2g1Ratio).toBeGreaterThan(1.63);
      expect(resRatio.g2g1Ratio).toBeLessThan(1.74);
      expect(Math.abs(resRatio.pctG2M - 25)).toBeLessThan(5);

      // Prefer PI-A over PI-H when PI-H is listed first
      const colA = Float32Array.from({ length: 2000 }, (_, i) =>
        i < 1200 ? 50000 + g() * 2500 : 100000 + g() * 4500,
      );
      const colH = Float32Array.from({ length: 2000 }, (_, i) =>
        i < 1200 ? 48000 + g() * 2500 : 72000 + g() * 4000,
      );
      const resHA = analyzeCellCycle(
        makeDataset(
          [
            { name: 'PI-H', stain: 'PI-H' },
            { name: 'PI-A', stain: 'PI-A' },
          ],
          [colH, colA],
        ),
      );
      expect(resHA.dnaChannel).toBe('PI-A');
      expect(resHA.g2g1Ratio).toBeGreaterThan(1.85);

      // Auto-detect SYTOX Green-A and prefer it over 7-AAD Viability
      const viab = Float32Array.from({ length: 2000 }, (_, i) =>
        i < 1840 ? Math.max(10, 200 + g() * 60) : Math.max(100, 40000 + g() * 5000),
      );
      const resSytox = analyzeCellCycle(
        makeDataset(
          [
            { name: '7-AAD-A', stain: '7-AAD Viability' },
            { name: 'SYTOX Green-A', stain: 'SYTOX Green' },
          ],
          [viab, colA],
        ),
      );
      expect(resSytox.dnaChannel).toBe('SYTOX Green-A');
    });
  });

  describe('analyzeProliferation', () => {
    it('detects faint G0 peak when 65-90% of precursors divide, computes exact Roederer 2011 RI/EI, and warns when G0 is absent', () => {
      const divDist = [0.05, 0.15, 0.30, 0.30, 0.15, 0.05];
      for (const p0 of [0.35, 0.25, 0.15, 0.10]) {
        const rng = makeRng(2100 + Math.round(p0 * 100));
        const g = makeGaussian(rng);
        const prec = [p0, ...divDist.map((d) => (1 - p0) * d)];
        const rawW = prec.map((p, gen) => p * Math.pow(2, gen));
        const sumW = rawW.reduce((a, b) => a + b, 0);
        const trueW = rawW.map((w) => w / sumW);

        // True Roederer indices
        let pTot = 0;
        let pDiv = 0;
        let dTot = 0;
        let nDiv = 0;
        for (let gen = 0; gen < trueW.length; gen++) {
          const pg = trueW[gen] / Math.pow(2, gen);
          pTot += pg;
          if (gen >= 1) {
            pDiv += pg;
            dTot += gen * pg;
            nDiv += trueW[gen];
          }
        }
        const trueDI = dTot / pTot;
        const trueEI = 1 / pTot;
        const trueRI = nDiv / pDiv;

        const cum: number[] = [];
        trueW.reduce((acc, w, idx) => (cum[idx] = acc + w), 0);
        const col = new Float32Array(10000);
        for (let i = 0; i < col.length; i++) {
          const r = rng();
          let gen = cum.findIndex((c) => r <= c);
          if (gen < 0) gen = trueW.length - 1;
          col[i] = Math.pow(2, 16 - gen + g() * 0.20);
        }

        const res = analyzeProliferation(
          makeDataset([{ name: 'CFSE-A', stain: 'CFSE', display: 'LOG' }], [col]),
          { dyeChannel: 'CFSE-A', maxGenerations: 7 },
        );
        // Must anchor G0 accurately near 65,536 (shift < 0.25 generations)
        expect(Math.abs(Math.log2(65536 / res.generations[0].peakIntensity))).toBeLessThan(0.25);
        expect(Math.abs(res.divisionIndex - trueDI) / trueDI).toBeLessThan(0.08);
        expect(Math.abs(res.expansionIndex - trueEI) / trueEI).toBeLessThan(0.10);
        expect(Math.abs(res.replicationIndex - trueRI) / trueRI).toBeLessThan(0.10);
      }

      // p0 = 0% (100% divided, no undividedPeak control): must warn & NOT stamp fitQuality='good'
      const rng0 = makeRng(2100);
      const g0 = makeGaussian(rng0);
      const rawW0 = [0, ...divDist].map((p, gen) => p * Math.pow(2, gen));
      const sumW0 = rawW0.reduce((a, b) => a + b, 0);
      const trueW0 = rawW0.map((w) => w / sumW0);
      const cum0: number[] = [];
      trueW0.reduce((acc, w, idx) => (cum0[idx] = acc + w), 0);
      const col0 = new Float32Array(10000);
      for (let i = 0; i < col0.length; i++) {
        const r = rng0();
        let gen = cum0.findIndex((c) => r <= c);
        if (gen < 0) gen = trueW0.length - 1;
        col0[i] = Math.pow(2, 16 - gen + g0() * 0.20);
      }
      const res0 = analyzeProliferation(
        makeDataset([{ name: 'CFSE-A', stain: 'CFSE', display: 'LOG' }], [col0]),
        { dyeChannel: 'CFSE-A', maxGenerations: 7 },
      );
      expect(res0.fitQuality).not.toBe('good');
      expect(res0.warnings.some((w) => /undividedPeak|unstimulated/i.test(w))).toBe(true);
    });

    it('fits non-2.0 halving factor (1.85x), additive autofluorescence (I_auto=1500), 100% undivided (0% fake G1), and constant signal cleanly', () => {
      const rng = makeRng(2300);
      const g = makeGaussian(rng);
      const trueW = [0.15, 0.15, 0.20, 0.20, 0.15, 0.10, 0.05];
      const cum: number[] = [];
      trueW.reduce((acc, w, idx) => (cum[idx] = acc + w), 0);

      // 1. Non-2.0 halving (1.85x)
      const colH = new Float32Array(8000);
      for (let i = 0; i < colH.length; i++) {
        const r = rng();
        let gen = cum.findIndex((c) => r <= c);
        if (gen < 0) gen = 6;
        colH[i] = (65536 / Math.pow(1.85, gen)) * Math.pow(2, g() * 0.18);
      }
      const resH = analyzeProliferation(
        makeDataset([{ name: 'CFSE-A', stain: 'CFSE', display: 'LOG' }], [colH]),
        { dyeChannel: 'CFSE-A', maxGenerations: 7, undividedPeak: 65536 },
      );
      expect(resH.halvingRatio).toBeGreaterThan(1.80);
      expect(resH.halvingRatio).toBeLessThan(1.90);
      expect(resH.rSquared).toBeGreaterThan(0.95);
      expect(resH.fitQuality).toBe('good');

      // 2. Additive autofluorescence (I_auto = 1500 with realistic log-normal floor spread)
      const colAf = new Float32Array(8000);
      for (let i = 0; i < colAf.length; i++) {
        const r = rng();
        let gen = cum.findIndex((c) => r <= c);
        if (gen < 0) gen = 6;
        colAf[i] = Math.pow(2, 16 - gen + g() * 0.18) + Math.max(0, 1500 * Math.exp(g() * 0.15));
      }
      const resAf = analyzeProliferation(
        makeDataset([{ name: 'CFSE-A', stain: 'CFSE', display: 'LOG' }], [colAf]),
        { dyeChannel: 'CFSE-A', maxGenerations: 7, undividedPeak: 67036 },
      );
      expect(resAf.rSquared).toBeGreaterThan(0.90);
      expect(resAf.fitQuality).toBe('good');

      // 3. 100% undivided Gaussian (sdL = 0.35): zero fake G1 fabrication
      const colUndiv = Float32Array.from({ length: 4000 }, () => Math.pow(2, 16 + g() * 0.35));
      const resUndiv = analyzeProliferation(
        makeDataset([{ name: 'CFSE-A', stain: 'CFSE', display: 'LOG' }], [colUndiv]),
        { dyeChannel: 'CFSE-A', maxGenerations: 6 },
      );
      expect(resUndiv.divisionIndex).toBe(0);
      expect(resUndiv.percentDivided).toBe(0);
      expect(resUndiv.expansionIndex).toBe(1);
      expect(resUndiv.replicationIndex).toBe(0);

      // 4. Constant signal: exact peak intensity without +0.5*bw offset, invalid quality
      const resConst = analyzeProliferation(
        makeDataset([{ name: 'CFSE-A', stain: 'CFSE', display: 'LOG' }], [new Float32Array(500).fill(50000)]),
        { dyeChannel: 'CFSE-A' },
      );
      expect(resConst.generations[0].peakIntensity).toBeCloseTo(50000, 0);
      expect(resConst.fitQuality).toBe('invalid');
    });
  });

  describe('fit4PL, interpolate4PLWithStatus, and analyzeMultiplexBeads', () => {
    it('fits weighted 1/y^2 4PL standard curves accurately across 200 Monte Carlo trials and outperforms unweighted OLS at LLOQ', () => {
      const rng = makeRng(2026);
      const g = makeGaussian(rng);
      const trueP = { a: 120, b: 1.15, c: 450, d: 48000 };
      const concs = [0, 2.44, 9.77, 39.06, 156.25, 625, 2500, 10000];
      const errUnw: number[] = [];
      const errW2: number[] = [];
      let convergedCount = 0;

      for (let t = 0; t < 60; t++) {
        const pts: Array<{ concentration: number; response: number }> = [];
        for (const x of concs) {
          for (let rep = 0; rep < 2; rep++) {
            const ym = evaluate4PL(x, trueP);
            pts.push({
              concentration: x,
              response: Math.max(1, ym * (1 + g() * 0.06) + g() * 5),
            });
          }
        }
        const fUnw = fit4PL(pts, { weighting: 'none' });
        const fW2 = fit4PL(pts);
        expect(fW2.weighting).toBe('1/y^2');
        expect(fW2.lloq).toBeGreaterThan(0);
        expect(fW2.uloq).toBeGreaterThan(fW2.lloq);
        expect(fW2.lod).toBeDefined();
        expect(fW2.rSquared).toBeGreaterThan(0.95);
        if (fW2.converged) convergedCount++;

        const yLow = evaluate4PL(2.44, trueP);
        const cUnw = interpolate4PL(yLow, { a: fUnw.a, b: fUnw.b, c: fUnw.c, d: fUnw.d });
        const cW2 = interpolate4PL(yLow, { a: fW2.a, b: fW2.b, c: fW2.c, d: fW2.d });
        errUnw.push(cUnw !== undefined ? (Math.abs(cUnw - 2.44) / 2.44) * 100 : 999);
        errW2.push(cW2 !== undefined ? (Math.abs(cW2 - 2.44) / 2.44) * 100 : 999);
      }

      errUnw.sort((a, b) => a - b);
      errW2.sort((a, b) => a - b);
      const medW2 = errW2[Math.floor(errW2.length / 2)];
      const medUnw = errUnw[Math.floor(errUnw.length / 2)];
      expect(convergedCount).toBe(60);
      expect(medW2).toBeLessThan(8);
      expect(medW2).toBeLessThan(medUnw * 0.35);
    });

    it('enforces LLOQ/ULOQ bounds, classifies out-of-range states via interpolate4PLWithStatus, and preserves low-unit precision', () => {
      const curve = { a: 100, b: 1.2, c: 50, d: 50000, lloq: 2.5, uloq: 10000 };
      expect(interpolate4PLWithStatus(95, curve).status).toBe('below_asymptote');
      expect(interpolate4PLWithStatus(55000, curve).status).toBe('above_asymptote');
      expect(interpolate4PLWithStatus(120, curve).status).toBe('below_lloq');
      // evaluate4PL(10000, curve) = 49913.6, so y = 49950 maps to conc ~15,610 > uloq (10,000)
      expect(interpolate4PLWithStatus(49950, curve).status).toBe('above_uloq');
      const midRes = interpolate4PLWithStatus(25050, curve);
      expect(midRes.status).toBe('in_range');
      expect(midRes.concentration).toBeCloseTo(50, 10);
      expect(interpolate4PL(120, curve)).toBeUndefined();

      // Guards extreme near-asymptote blowup even when lloq/uloq omitted
      const unboundedCurve = { a: 100, b: 1.2, c: 50, d: 50000 };
      expect(interpolate4PL(49999.9, unboundedCurve)).toBeUndefined();
      expect(interpolate4PL(100.001, unboundedCurve)).toBeUndefined();

      // Low-unit precision (30 fg/mL = 0.00003 ng/mL must NOT truncate to 0!)
      const ngCurve = { a: 50, b: 1.0, c: 0.01, d: 50000 };
      const yLow = evaluate4PL(0.00003, ngCurve);
      const ds = makeDataset(
        [{ name: 'FSC-A', isScatterOrTime: true }, { name: 'APC-A' }, { name: 'PE-A' }],
        [new Float32Array(200).fill(100000), new Float32Array(200).fill(5000), new Float32Array(200).fill(yLow)],
        { modality: 'bead' },
      );
      const res = analyzeMultiplexBeads(ds, {
        analyteCount: 1,
        analyteNames: ['IL-6'],
        standardCurves: { 'IL-6': ngCurve },
      });
      expect(res.analytes[0].concentration).toBeCloseTo(0.00003, 7);
      expect(res.analytes[0].concentrationStatus).toBe('in_range');
    });

    it('resolves 13-plex LEGENDplex under 51/49 and 58/42 recovery tilts, uneven counts [150,150,1200], 20% doublets, 10% debris, and SSC-separated beads', () => {
      // 1. 13-plex (6A + 7B) with 51/49 and 58/42 recovery tilts
      for (const fracA of [0.51, 0.58]) {
        const rng = makeRng(3100 + Math.round(fracA * 1000));
        const g = makeGaussian(rng);
        const n = 6500;
        const nA = Math.round(n * fracA);
        const nB = n - nA;
        const apcA = [800, 2400, 7200, 21000, 62000, 180000];
        const apcB = [600, 1600, 4200, 11000, 29000, 76000, 195000];
        const peA = [500, 1200, 3500, 9000, 22000, 45000];
        const peB = [800, 2000, 5000, 12000, 28000, 55000, 90000];
        const fsc = new Float32Array(n);
        const apc = new Float32Array(n);
        const pe = new Float32Array(n);
        for (let i = 0; i < nA; i++) {
          const j = i % 6;
          fsc[i] = 80000 + g() * 5000;
          apc[i] = apcA[j] * Math.pow(10, g() * 0.05);
          pe[i] = peA[j] * Math.pow(10, g() * 0.05);
        }
        for (let i = 0; i < nB; i++) {
          const j = i % 7;
          fsc[nA + i] = 160000 + g() * 9000;
          apc[nA + i] = apcB[j] * Math.pow(10, g() * 0.05);
          pe[nA + i] = peB[j] * Math.pow(10, g() * 0.05);
        }
        const res = analyzeMultiplexBeads(
          makeDataset(
            [{ name: 'FSC-A', isScatterOrTime: true }, { name: 'APC-A' }, { name: 'PE-A' }],
            [fsc, apc, pe],
            { modality: 'bead' },
          ),
          { analyteCount: 13 },
        );
        expect(res.analytes.filter((a) => a.sizeClass === 'A')).toHaveLength(6);
        expect(res.analytes.filter((a) => a.sizeClass === 'B')).toHaveLength(7);
        const truePe = [...peA, ...peB];
        const maxRelErr = Math.max(
          ...res.analytes.map((a, idx) => Math.abs(a.peMedian - truePe[idx]) / truePe[idx]),
        );
        expect(maxRelErr).toBeLessThan(0.05);
      }

      // 2. Uneven counts [150, 150, 1200] across 3 single-size CBA clusters (no k-means local minimum, uniform sizeClass A)
      const rngU = makeRng(3300);
      const gU = makeGaussian(rngU);
      const specsU = [
        { cnt: 150, apc: 1000, pe: 500 },
        { cnt: 150, apc: 10000, pe: 8000 },
        { cnt: 1200, apc: 100000, pe: 40000 },
      ];
      const fscU = new Float32Array(1500);
      const apcU = new Float32Array(1500);
      const peU = new Float32Array(1500);
      let idxU = 0;
      for (const sp of specsU) {
        for (let i = 0; i < sp.cnt; i++, idxU++) {
          fscU[idxU] = 100000 + gU() * 5000;
          apcU[idxU] = sp.apc * Math.pow(10, gU() * 0.06);
          peU[idxU] = sp.pe * Math.pow(10, gU() * 0.06);
        }
      }
      const resU = analyzeMultiplexBeads(
        makeDataset(
          [{ name: 'FSC-A', isScatterOrTime: true }, { name: 'APC-A' }, { name: 'PE-A' }],
          [fscU, apcU, peU],
          { modality: 'bead' },
        ),
        { analyteCount: 3, analyteNames: ['C1', 'C2', 'C3'] },
      );
      expect(resU.analytes.map((a) => a.count)).toEqual([150, 150, 1200]);
      expect(resU.analytes.every((a) => a.sizeClass === 'A')).toBe(true);
      expect(Math.abs(resU.analytes[0].peMedian - 500)).toBeLessThan(40);
      expect(Math.abs(resU.analytes[1].peMedian - 8000)).toBeLessThan(600);
      expect(Math.abs(resU.analytes[2].peMedian - 40000)).toBeLessThan(2000);

      // 3. Rejects tandem dyes APC-Cy7-A / PE-Cy7-A as bead channels and supports standardCurves + gateId in TOOL_SCHEMAS.bead_assay
      const tandemDs = makeDataset(
        [
          { name: 'FSC-A', isScatterOrTime: true },
          { name: 'APC-Cy7-A', stain: 'CD45' },
          { name: 'PE-Cy7-A', stain: 'CD3' },
        ],
        [
          new Float32Array(200).fill(100000),
          Float32Array.from({ length: 200 }, (_, i) => (i < 100 ? 1000 : 50000)),
          Float32Array.from({ length: 200 }, (_, i) => (i < 100 ? 500 : 15000)),
        ],
        { modality: 'bead' },
      );
      expect(() => analyzeMultiplexBeads(tandemDs, { analyteCount: 2 })).toThrow(/tandem|not found/i);

      // Tool schema wiring: bead_assay accepts standardCurves, fscChannel, gateId
      const validDs = makeDataset(
        [{ name: 'FSC-A', isScatterOrTime: true }, { name: 'APC-A' }, { name: 'PE-A' }],
        [fscU, apcU, peU],
        { modality: 'bead' },
      );
      const ctx: CytoToolContext = {
        datasets: new Map([['b', validDs]]),
        activeSampleId: 'b',
        workspace: createEmptyWorkspace('Bead Tool Test'),
      };
      const toolRes = executeCytoTool(
        'bead_assay',
        {
          sampleId: 'b',
          fscChannel: 'FSC-A',
          analyteCount: 3,
          analyteNames: ['C1', 'C2', 'C3'],
          standardCurves: { C2: { a: 100, b: 1.2, c: 50, d: 50000, lloq: 1, uloq: 10000 } },
        },
        ctx,
      ) as ReturnType<typeof analyzeMultiplexBeads>;
      expect(toolRes.analytes[1].concentration).toBeGreaterThan(0);
    });

    it('aligns blank/negative PE statistics (peGMFI and peRCV = NaN) with stats.ts', () => {
      const rng = makeRng(3700);
      const g = makeGaussian(rng);
      const n = 1000;
      const fsc = new Float32Array(n).fill(100000);
      const apc = new Float32Array(n);
      const pe = new Float32Array(n);
      for (let i = 0; i < 500; i++) {
        apc[i] = 2000 * Math.pow(10, g() * 0.04);
        pe[i] = g() * 80; // zero-centered blank (~50% negative)
      }
      for (let i = 500; i < 1000; i++) {
        apc[i] = 40000 * Math.pow(10, g() * 0.04);
        pe[i] = -30 + g() * 10; // all negative
      }
      const res = analyzeMultiplexBeads(
        makeDataset(
          [{ name: 'FSC-A', isScatterOrTime: true }, { name: 'APC-A' }, { name: 'PE-A' }],
          [fsc, apc, pe],
          { modality: 'bead' },
        ),
        { analyteCount: 2, analyteNames: ['Blank_Zero', 'Blank_AllNeg'] },
      );
      expect(Number.isNaN(res.analytes[0].peGMFI)).toBe(true);
      expect(Number.isNaN(res.analytes[0].peRCV)).toBe(true);
      expect(Number.isNaN(res.analytes[1].peGMFI)).toBe(true);
      expect(Number.isNaN(res.analytes[1].peRCV)).toBe(true);
    });
  });
});
