import {
  generatePbmcStarterBundle,
  generateSpectralAuroraBundle,
  SeededRng,
  type GatingTemplatePack,
} from '@flowcyto/cyto-data';
import { describe, expect, it } from 'vitest';
import {
  analyzeCellCycle,
  analyzeMultiplexBeads,
  analyzeProliferation,
  applyCompensation,
  applyGateTemplate,
  bin1D,
  bin2D,
  checkFmoBoundary,
  computeChannelStats,
  computeSpilloverFromControls,
  computeSpilloverSpreadingMatrix,
  computeStainIndex,
  detectBimodalThreshold,
  evaluate4PL,
  evaluateGateDag,
  extractContourLevels,
  extractSpectralSignatures,
  forwardTransformValue,
  generateAxisTicks,
  interpolate4PL,
  inverseTransformColumn,
  inverseTransformValue,
  invertMatrix,
  LogicleScale,
  parseFcs,
  proposeGatingStrategy,
  runFlowSom,
  runLeidenClustering,
  runPca,
  runTimeSeriesQc,
  runUmap,
  sampleColormap,
  smoothGrid2D,
  solveNnlsFromGram,
  subsampleIndices,
  symmetricEigenvalues,
  transformColumn,
  unmixSpectral,
  type FcsDataset,
  type GateNode,
} from '../src/index.js';

function makeDataset(
  channels: Array<{
    name: string;
    stain?: string;
    range?: number;
    isScatterOrTime?: boolean;
  }>,
  columns: Float32Array[],
  keywords: Record<string, string> = {},
): FcsDataset {
  const n = columns[0]?.length ?? 0;
  return {
    version: 'FCS3.1',
    keywords: { $PAR: String(channels.length), $TOT: String(n), ...keywords },
    channels: channels.map((c, idx) => ({
      index: idx + 1,
      name: c.name,
      stain: c.stain ?? c.name,
      label: c.stain ? `${c.stain} (${c.name})` : c.name,
      range: c.range ?? 262144,
      bits: 32,
      amplification: [0, 0],
      gain: 1,
      isScatterOrTime: c.isScatterOrTime ?? /^(fsc|ssc|time)/i.test(c.name),
    })),
    columns,
    eventCount: n,
    modality: 'conventional',
    byteOrder: 'LE',
    dataType: 'F',
    delimiter: '/',
    sampleName: 'Adversarial.fcs',
  };
}

describe('Math & Scientific Engine Adversarial Regressions', () => {
  describe('transforms.ts (C-4, C-5, M-12, L-3, L-4)', () => {
    it('C-4: terminates generateAxisTicks on float64 ULP-limited linear spans and degenerate ranges', () => {
      const ulpTicks = generateAxisTicks({ type: 'linear', min: 1e16, max: 1e16 + 2 });
      expect(ulpTicks.length).toBeLessThanOrEqual(64);
      for (const t of ulpTicks) {
        expect(Number.isFinite(t.position)).toBe(true);
        expect(t.position).toBeGreaterThanOrEqual(0);
        expect(t.position).toBeLessThanOrEqual(1);
      }

      // Degenerate range [5000, 5000] must NOT hardcode '0'
      const degTicks = generateAxisTicks({ type: 'linear', min: 5000, max: 5000 });
      expect(degTicks).toHaveLength(1);
      expect(degTicks[0].value).toBe(5000);
      expect(degTicks[0].label).not.toBe('0');

      // Non-finite linear bounds return empty safely
      expect(generateAxisTicks({ type: 'linear', min: Number.NaN, max: 100 })).toEqual([]);
    });

    it('C-5: preserves NaN in LogicleScale.scale(NaN) and vectorized log10 transformColumn', () => {
      const scale = new LogicleScale({ T: 262144, W: 0.5, M: 4.5, A: 0 });
      expect(Number.isNaN(scale.scale(Number.NaN))).toBe(true);
      expect(Number.isNaN(scale.inverse(Number.NaN))).toBe(true);

      const input = new Float32Array([Number.NaN, 10, 1000, Number.NaN]);
      const logOut = transformColumn(input, { type: 'log10', minDecade: 0, maxDecade: 5 });
      expect(Number.isNaN(logOut[0])).toBe(true);
      expect(Number.isNaN(logOut[3])).toBe(true);
      expect(logOut[1]).toBeCloseTo(0.2, 5);

      const logicleOut = transformColumn(input, { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 });
      expect(Number.isNaN(logicleOut[0])).toBe(true);
      expect(Number.isNaN(logicleOut[3])).toBe(true);
      expect(Number.isFinite(logicleOut[1])).toBe(true);
    });

    it('M-12: validates finite LogicleScale parameters, 2*W < M, and exp overflow guard', () => {
      expect(() => new LogicleScale({ T: Number.NaN })).toThrow();
      expect(() => new LogicleScale({ T: Number.POSITIVE_INFINITY })).toThrow();
      expect(() => new LogicleScale({ T: 0 })).toThrow();
      expect(() => new LogicleScale({ M: Number.NaN })).toThrow();
      expect(() => new LogicleScale({ M: -1 })).toThrow();
      expect(() => new LogicleScale({ W: -0.1 })).toThrow();
      expect(() => new LogicleScale({ W: Number.NaN })).toThrow();
      expect(() => new LogicleScale({ A: Number.NaN })).toThrow();
      expect(() => new LogicleScale({ W: 2.25, M: 4.5, A: 0 })).not.toThrow(); // 2*W === M is valid per ISAC §6.4.3
      expect(() => new LogicleScale({ W: 2.26, M: 4.5, A: 0 })).toThrow(); // 2*W > M must throw
      expect(() => new LogicleScale({ W: 0.5, M: 400, A: 0 })).toThrow(/overflow/i);
    });

    it('L-3, L-4: supports superscripts 8/9, ticks > 10^6, arcsinh min===max===0, and invalid cofactor', () => {
      const highTicks = generateAxisTicks({ type: 'logicle', T: 1e9, W: 0.5, M: 9.0, A: 0 });
      const labels = highTicks.map((t) => t.label);
      expect(labels).toContain('10⁸');
      expect(labels).toContain('10⁹');

      const degArcsinh = generateAxisTicks({ type: 'arcsinh', cofactor: 5, min: 0, max: 0 });
      expect(degArcsinh).toHaveLength(1);
      expect(degArcsinh[0].value).toBe(0);

      const degArcsinhPos = generateAxisTicks({ type: 'arcsinh', cofactor: 5, min: 250, max: 250 });
      expect(degArcsinhPos).toHaveLength(1);
      expect(degArcsinhPos[0].value).toBe(250);
      expect(degArcsinhPos[0].label).not.toBe('0');

      // Invalid/non-positive/Infinity arcsinh cofactors fall back cleanly without NaN
      for (const badCf of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
        const y = forwardTransformValue(100, { type: 'arcsinh', cofactor: badCf });
        expect(Number.isFinite(y)).toBe(true);
        const col = transformColumn(new Float32Array([0, 100]), { type: 'arcsinh', cofactor: badCf });
        expect(Number.isFinite(col[0])).toBe(true);
        expect(Number.isFinite(col[1])).toBe(true);
      }
    });

    it('post-fix: guards log10 floor <= 0/non-finite and degenerate log10/linear spans without Infinity*0 NaNs', () => {
      // Non-positive or non-finite log10 floor falls back cleanly to 10**minDecade (or 1e-12)
      for (const badFloor of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
        const spec = { type: 'log10' as const, minDecade: 1, maxDecade: 5, floor: badFloor };
        expect(forwardTransformValue(-50, spec)).toBeCloseTo(0, 6);
        const col = transformColumn(new Float32Array([-50, 1000, Number.NaN]), spec);
        expect(col[0]).toBeCloseTo(0, 5);
        expect(col[1]).toBeCloseTo(0.5, 5);
        expect(Number.isNaN(col[2])).toBe(true);
      }

      // Underflowing 10**minDecade falls back to 1e-12 cleanly
      const deepSpec = { type: 'log10' as const, minDecade: -400, maxDecade: 5, floor: 0 };
      const deepVal = forwardTransformValue(-1, deepSpec);
      expect(Number.isFinite(deepVal)).toBe(true);
      expect(deepVal).toBeCloseTo((-12 - -400) / 405, 8);

      // Degenerate log10 spans (span <= 0 or non-finite) match NaN->NaN, finite/Infinity->0
      for (const degLogSpec of [
        { type: 'log10' as const, minDecade: 3, maxDecade: 3 },
        { type: 'log10' as const, minDecade: 5, maxDecade: 2 },
        { type: 'log10' as const, minDecade: Number.NaN, maxDecade: 5 },
        { type: 'log10' as const, minDecade: Number.NEGATIVE_INFINITY, maxDecade: 5 },
      ]) {
        expect(forwardTransformValue(100, degLogSpec)).toBe(0);
        expect(Number.isNaN(forwardTransformValue(Number.NaN, degLogSpec))).toBe(true);
        const colOut = transformColumn(
          new Float32Array([Number.NaN, 100, Number.POSITIVE_INFINITY]),
          degLogSpec,
        );
        expect(Number.isNaN(colOut[0])).toBe(true);
        expect(colOut[1]).toBe(0);
        expect(colOut[2]).toBe(0);
      }

      // Degenerate log10 inverse returns 10**minDecade cleanly even for y = Infinity
      const degInvLog = { type: 'log10' as const, minDecade: 2, maxDecade: 2 };
      expect(inverseTransformValue(Number.POSITIVE_INFINITY, degInvLog)).toBe(100);
      expect(Number.isNaN(inverseTransformValue(Number.NaN, degInvLog))).toBe(true);
      const invLogCol = inverseTransformColumn(
        new Float32Array([Number.NaN, 0.5, Number.POSITIVE_INFINITY]),
        degInvLog,
      );
      expect(Number.isNaN(invLogCol[0])).toBe(true);
      expect(invLogCol[1]).toBe(100);
      expect(invLogCol[2]).toBe(100);

      // Degenerate linear (max === min) must not produce Infinity*0=NaN in transformColumn or inverse
      const degLin = { type: 'linear' as const, min: 5000, max: 5000 };
      expect(forwardTransformValue(Number.POSITIVE_INFINITY, degLin)).toBe(0);
      expect(Number.isNaN(forwardTransformValue(Number.NaN, degLin))).toBe(true);
      const linCol = transformColumn(
        new Float32Array([Number.NaN, 5000, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]),
        degLin,
      );
      expect(Number.isNaN(linCol[0])).toBe(true);
      expect(linCol[1]).toBe(0);
      expect(linCol[2]).toBe(0);
      expect(linCol[3]).toBe(0);

      expect(inverseTransformValue(Number.POSITIVE_INFINITY, degLin)).toBe(5000);
      const invLinCol = inverseTransformColumn(
        new Float32Array([Number.NaN, 0.5, Number.POSITIVE_INFINITY]),
        degLin,
      );
      expect(Number.isNaN(invLinCol[0])).toBe(true);
      expect(invLinCol[1]).toBe(5000);
      expect(invLinCol[2]).toBe(5000);
    });
  });

  describe('compensation.ts (C-1, H-9, H-12, H-13, H-14, H-15, M-14, M-15, M-16)', () => {
    it('C-1: strips stale $P{k}* and spillover/analysis keywords on unmixSpectral', () => {
      const bundle = generateSpectralAuroraBundle(300);
      const gt = bundle.groundTruth!.spectralSignatures!;
      const rawSample = parseFcs(bundle.files['Spectral_Aurora_PBMC.fcs']);
      const sample: FcsDataset = {
        ...rawSample,
        keywords: {
          ...rawSample.keywords,
          $P1G: '4.5',
          $P2E: '4,1',
          $P3V: '550',
          $P4D: 'Logarithmic,4,1',
          $P18G: '9.0',
          $SPILLOVER: '2,A,B,1,0,0,1',
          $SPILL: '2,A,B,1,0,0,1',
          SPILL: '2,A,B,1,0,0,1',
          $BEGINANALYSIS: '100',
          $ENDANALYSIS: '200',
        },
      };
      const unstained = parseFcs(bundle.files['Spectral_Unstained.fcs']);
      const singleStains: Record<string, FcsDataset> = {
        BV421: parseFcs(bundle.files['Spectral_Ref_BV421.fcs']),
        FITC: parseFcs(bundle.files['Spectral_Ref_FITC.fcs']),
      };
      const model = extractSpectralSignatures({
        unstained,
        singleStains,
        detectors: gt.detectors,
        includeAutofluorescence: true,
      });

      const res = unmixSpectral(sample, model, 'ols');
      const kwKeys = Object.keys(res.dataset.keywords).map((k) => k.toUpperCase());
      expect(kwKeys.some((k) => /^\$P\d+/.test(k))).toBe(false);
      expect(kwKeys).not.toContain('$SPILLOVER');
      expect(kwKeys).not.toContain('$SPILL');
      expect(kwKeys).not.toContain('SPILL');
      expect(kwKeys).not.toContain('$BEGINANALYSIS');
      expect(kwKeys).not.toContain('$ENDANALYSIS');
      expect(res.dataset.spillover).toBeUndefined();
      expect(res.dataset.keywords.$PAR).toBe(String(res.dataset.channels.length));
    });

    it('H-9: converges symmetricEigenvalues accurately on a 30x30 dense symmetric matrix', () => {
      const n = 30;
      // Construct orthogonal Q via product of Givens rotations and diagonal D = diag(1..30)
      const Q: number[][] = Array.from({ length: n }, (_, i) =>
        Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)),
      );
      const rng = new SeededRng(12345);
      for (let step = 0; step < 200; step++) {
        const i = Math.floor(rng.next() * n);
        const j = (i + 1 + Math.floor(rng.next() * (n - 1))) % n;
        const theta = rng.next() * Math.PI * 2;
        const c = Math.cos(theta);
        const s = Math.sin(theta);
        for (let r = 0; r < n; r++) {
          const qi = Q[r][i];
          const qj = Q[r][j];
          Q[r][i] = c * qi - s * qj;
          Q[r][j] = s * qi + c * qj;
        }
      }
      const expected = Array.from({ length: n }, (_, i) => i + 1);
      // A = Q D Q^T
      const A: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
      for (let i = 0; i < n; i++) {
        for (let j = i; j < n; j++) {
          let sum = 0;
          for (let k = 0; k < n; k++) sum += Q[i][k] * expected[k] * Q[j][k];
          A[i][j] = sum;
          A[j][i] = sum;
        }
      }

      const got = symmetricEigenvalues(A).sort((a, b) => a - b);
      for (let i = 0; i < n; i++) {
        expect(Math.abs(got[i] - expected[i])).toBeLessThan(1e-7);
      }
    });

    it('H-12: rejects non-positive and non-finite primaryDelta in computeSpilloverFromControls', () => {
      const n = 200;
      const unstained = makeDataset(
        [{ name: 'FL1' }, { name: 'FL2' }],
        [new Float32Array(n).fill(5000), new Float32Array(n).fill(100)],
      );
      // Single-stain control dimmer than unstained -> negative primaryDelta
      const dimmerCtrl = makeDataset(
        [{ name: 'FL1' }, { name: 'FL2' }],
        [new Float32Array(n).fill(1000), new Float32Array(n).fill(200)],
      );
      const validCtrl2 = makeDataset(
        [{ name: 'FL1' }, { name: 'FL2' }],
        [
          Float32Array.from({ length: n }, (_, i) => (i < 100 ? 100 : 120)),
          Float32Array.from({ length: n }, (_, i) => (i < 100 ? 100 : 20000)),
        ],
      );
      expect(() =>
        computeSpilloverFromControls({
          unstained,
          singleStains: { FL1: dimmerCtrl, FL2: validCtrl2 },
          channels: ['FL1', 'FL2'],
        }),
      ).toThrow(/non-positive|invalid/i);

      // NaN primary column
      const nanCtrl = makeDataset(
        [{ name: 'FL1' }, { name: 'FL2' }],
        [new Float32Array(n).fill(Number.NaN), new Float32Array(n).fill(100)],
      );
      expect(() =>
        computeSpilloverFromControls({
          singleStains: { FL1: nanCtrl, FL2: validCtrl2 },
          channels: ['FL1', 'FL2'],
        }),
      ).toThrow(/non-positive|invalid/i);
    });

    it('H-13: rejects empty, non-square, and non-finite matrices in invertMatrix', () => {
      expect(() => invertMatrix([])).toThrow(/empty/i);
      expect(() => invertMatrix([[1, 2, 3], [4, 5, 6]])).toThrow(/square/i);
      expect(() => invertMatrix([[1, 0], [0]])).toThrow(/square/i);
      expect(() => invertMatrix([[Number.NaN, 0], [0, 1]])).toThrow(/non-finite/i);
      expect(() => invertMatrix([[Number.POSITIVE_INFINITY, 0], [0, 1]])).toThrow(/non-finite/i);
    });

    it('H-14: skips non-finite residuals in meanRmsResidual and scales WLS Tikhonov regularization', () => {
      const n = 50;
      const d1 = Float32Array.from({ length: n }, (_, i) => (i === 0 ? Number.NaN : 1000 + i * 10));
      const d2 = Float32Array.from({ length: n }, (_, i) => 500 + i * 5);
      const d3 = Float32Array.from({ length: n }, (_, i) => 200 + i * 2);
      const ds = makeDataset([{ name: 'D1' }, { name: 'D2' }, { name: 'D3' }], [d1, d2, d3]);
      const model = {
        id: 'm1',
        name: 'M1',
        detectors: ['D1', 'D2', 'D3'],
        endmembers: ['F1', 'F2'],
        signatures: [
          [1.0, 0.2],
          [0.3, 1.0],
          [0.1, 0.4],
        ],
        includeAutofluorescence: false,
        conditionNumber: 2,
        method: 'wls' as const,
      };

      for (const method of ['ols', 'wls', 'nnls'] as const) {
        const res = unmixSpectral(ds, model, method);
        expect(Number.isFinite(res.meanRmsResidual)).toBe(true);
        expect(Number.isNaN(res.rmsResiduals[0])).toBe(true);
        expect(Number.isFinite(res.rmsResiduals[1])).toBe(true);
      }

      // Huge-scale well-conditioned WLS signature matrix stays finite and scale-invariant,
      // while rank-deficient duplicate columns are refused across all solvers (P0-FC-2).
      const hugeScaleModel = {
        ...model,
        signatures: [
          [1e6, 2e5],
          [3e5, 1e6],
          [1e5, 4e5],
        ],
      };
      const wlsHuge = unmixSpectral(ds, hugeScaleModel, 'wls');
      expect(Number.isFinite(wlsHuge.meanRmsResidual)).toBe(true);
      expect(Number.isFinite(wlsHuge.dataset.columns[0][1])).toBe(true);

      const rankDefModel = {
        ...model,
        signatures: [
          [1e6, 1e6],
          [1e6, 1e6],
          [1e6, 1e6],
        ],
      };
      expect(() => unmixSpectral(ds, rankDefModel, 'wls')).toThrow(/singular|rank-deficient/i);
    });

    it('H-15: computeSpilloverSpreadingMatrix does not double-compensate already compensated datasets', () => {
      const bundle = generatePbmcStarterBundle(1500);
      const raw = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
      const comp = computeSpilloverFromControls({
        unstained: parseFcs(bundle.files['Unstained_Control.fcs']),
        singleStains: {
          'FITC-A': parseFcs(bundle.files['Comp_FITCA.fcs']),
          'PE-A': parseFcs(bundle.files['Comp_PEA.fcs']),
        },
        channels: ['FITC-A', 'PE-A'],
      });
      const alreadyComp = applyCompensation(raw, comp);
      expect(alreadyComp.keywords.FLOWCYTO_COMPENSATED).toBe('true');

      const ssmFromRaw = computeSpilloverSpreadingMatrix(raw, comp);
      const ssmFromComp = computeSpilloverSpreadingMatrix(alreadyComp, comp);
      expect(ssmFromComp).toEqual(ssmFromRaw);
    });

    it('M-14, M-15, M-16: guards all-zero signatures, 0 detectors, and zero-diagonal/NaN NNLS', () => {
      const n = 100;
      const zeroDs = makeDataset(
        [{ name: 'D1' }, { name: 'D2' }],
        [new Float32Array(n).fill(0), new Float32Array(n).fill(0)],
      );

      // M-14: all-zero single-stain signature rejected
      expect(() =>
        extractSpectralSignatures({
          singleStains: { DeadFluor: zeroDs },
          detectors: ['D1', 'D2'],
          includeAutofluorescence: false,
        }),
      ).toThrow(/all-zero/i);

      // M-14: all-zero autofluorescence column rejected
      const posDs = makeDataset(
        [{ name: 'D1' }, { name: 'D2' }],
        [
          Float32Array.from({ length: n }, (_, i) => (i < 50 ? 10 : 10000)),
          Float32Array.from({ length: n }, (_, i) => (i < 50 ? 10 : 2000)),
        ],
      );
      expect(() =>
        extractSpectralSignatures({
          unstained: zeroDs,
          singleStains: { F1: posDs },
          detectors: ['D1', 'D2'],
          includeAutofluorescence: true,
        }),
      ).toThrow(/Autofluorescence.*all-zero/i);

      // M-15: 0-detector model rejected in unmixSpectral
      expect(() =>
        unmixSpectral(posDs, {
          id: 'empty',
          name: 'Empty',
          detectors: [],
          endmembers: ['F1'],
          signatures: [],
          includeAutofluorescence: false,
          conditionNumber: 1,
          method: 'ols',
        }),
      ).toThrow(/at least one detector/i);

      // M-16: zero-diagonal Gram matrix does not blow up to 1e10
      const GZeroDiag = [new Float64Array([4, 0]), new Float64Array([0, 0])];
      const c = new Float64Array([8, 5]);
      const xOut = new Float64Array(2);
      solveNnlsFromGram(GZeroDiag, c, xOut);
      expect(xOut[0]).toBeCloseTo(2, 8);
      expect(xOut[1]).toBe(0);

      // M-16: NaN in c or G produces finite non-negative zeros
      const xNan = new Float64Array(2).fill(99);
      solveNnlsFromGram(GZeroDiag, new Float64Array([Number.NaN, 1]), xNan);
      expect(xNan[0]).toBe(0);
      expect(xNan[1]).toBe(0);

      const GWithNan = [new Float64Array([4, Number.NaN]), new Float64Array([Number.NaN, 3])];
      solveNnlsFromGram(GWithNan, new Float64Array([8, 6]), xNan);
      expect(xNan[0]).toBe(0);
      expect(xNan[1]).toBe(0);
    });

    it('post-fix: filters non-finite events in compensation controls, quantiles, and SSM', () => {
      const n = 220;
      const rng = new SeededRng(909);
      const makeCtrl = (primaryIdx: 0 | 1) => {
        const c0 = new Float32Array(n);
        const c1 = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          if (i % 25 === 0) {
            // Scattered NaN and Infinity must not poison negIndices, medianOf, or quantileOf
            c0[i] = i % 50 === 0 ? Number.NaN : Number.POSITIVE_INFINITY;
            c1[i] = i % 50 === 0 ? Number.POSITIVE_INFINITY : Number.NaN;
            continue;
          }
          const isPos = i >= n / 2;
          const main = isPos ? rng.normal(50000, 1000) : rng.normal(200, 30);
          const spill = isPos ? 200 + 0.2 * (main - 200) : rng.normal(200, 30);
          if (primaryIdx === 0) {
            c0[i] = main;
            c1[i] = spill;
          } else {
            c1[i] = main;
            c0[i] = spill;
          }
        }
        return makeDataset([{ name: 'FITC-A' }, { name: 'PE-A' }], [c0, c1]);
      };

      const comp = computeSpilloverFromControls({
        singleStains: { 'FITC-A': makeCtrl(0), 'PE-A': makeCtrl(1) },
        channels: ['FITC-A', 'PE-A'],
      });
      expect(comp.spillover[0][1]).toBeGreaterThan(0.15);
      expect(comp.spillover[0][1]).toBeLessThan(0.25);
      expect(comp.spillover[1][0]).toBeGreaterThan(0.15);
      expect(comp.spillover[1][0]).toBeLessThan(0.25);

      // SSM with NaN/Infinity events in primary and secondary channels produces finite entries
      const ssmCtrl = makeCtrl(0);
      const ssm = computeSpilloverSpreadingMatrix(
        { 'FITC-A': ssmCtrl, 'PE-A': makeCtrl(1) },
        comp,
      );
      for (const row of ssm) {
        for (const v of row) expect(Number.isFinite(v)).toBe(true);
      }
    });
  });

  describe('dimred.ts (H-10, H-16, M-19)', () => {
    it('H-10: produces mutually orthogonal unit-norm PCs on 32-channel PCA', () => {
      const rng = new SeededRng(3232);
      const d = 32;
      const n = 250;
      const channels = Array.from({ length: d }, (_, j) => ({
        name: `CH_${j + 1}`,
        isScatterOrTime: false,
      }));
      // Correlated latent structure across all 32 channels
      const latents = Array.from({ length: 5 }, () =>
        Float32Array.from({ length: n }, () => rng.normal(0, 1)),
      );
      const cols = Array.from({ length: d }, () => new Float32Array(n));
      for (let j = 0; j < d; j++) {
        const w = Array.from({ length: 5 }, () => rng.normal(0, 1));
        for (let i = 0; i < n; i++) {
          let val = 10000;
          for (let l = 0; l < 5; l++) val += w[l] * latents[l][i] * 3000;
          val += rng.normal(0, 1500);
          cols[j][i] = val;
        }
      }
      const ds = makeDataset(channels, cols);
      const pca = runPca(ds, {
        channels: channels.map((c) => c.name),
        components: 6,
        maxEvents: n,
        seed: 7,
      });

      const loadings = pca.loadings!;
      expect(loadings).toHaveLength(6);
      for (let a = 0; a < loadings.length; a++) {
        let normSq = 0;
        for (let j = 0; j < d; j++) normSq += loadings[a][j] ** 2;
        expect(Math.abs(Math.sqrt(normSq) - 1)).toBeLessThan(1e-9);
        for (let b = a + 1; b < loadings.length; b++) {
          let dot = 0;
          for (let j = 0; j < d; j++) dot += loadings[a][j] * loadings[b][j];
          expect(Math.abs(dot)).toBeLessThan(1e-9);
        }
      }
    });

    it('H-16: isolates single NaN event without poisoning runPca or runUmap', () => {
      const rng = new SeededRng(777);
      const n = 80;
      const c1 = Float32Array.from({ length: n }, () => rng.normal(5000, 1000));
      const c2 = Float32Array.from({ length: n }, () => rng.normal(8000, 1500));
      const c3 = Float32Array.from({ length: n }, () => rng.normal(3000, 800));
      c1[0] = Number.NaN;
      c2[5] = Number.POSITIVE_INFINITY;
      const ds = makeDataset(
        [
          { name: 'M1', isScatterOrTime: false },
          { name: 'M2', isScatterOrTime: false },
          { name: 'M3', isScatterOrTime: false },
        ],
        [c1, c2, c3],
      );

      const pca = runPca(ds, { channels: ['M1', 'M2', 'M3'], components: 2, maxEvents: n });
      for (const axis of pca.embedding) {
        for (let i = 0; i < axis.length; i++) {
          expect(Number.isFinite(axis[i])).toBe(true);
        }
      }

      const umap = runUmap(ds, {
        channels: ['M1', 'M2', 'M3'],
        maxEvents: n,
        nNeighbors: 8,
        nEpochs: 15,
      });
      for (const axis of umap.embedding) {
        for (let i = 0; i < axis.length; i++) {
          expect(Number.isFinite(axis[i])).toBe(true);
        }
      }
    });

    it('M-19: handles 0-event datasets cleanly in runFlowSom/runLeiden and ignores empty clusters in z-scores', () => {
      const emptyDs = makeDataset(
        [
          { name: 'M1', isScatterOrTime: false },
          { name: 'M2', isScatterOrTime: false },
        ],
        [new Float32Array(0), new Float32Array(0)],
      );

      const somEmpty = runFlowSom(emptyDs, { channels: ['M1', 'M2'] });
      expect(somEmpty.clusterCount).toBe(0);
      expect(somEmpty.clusterIds.length).toBe(0);
      expect(somEmpty.clusterSizes).toEqual([]);
      expect(somEmpty.heatmapMedians).toEqual([]);
      expect(somEmpty.heatmapZScores).toEqual([]);

      const leidenEmpty = runLeidenClustering(emptyDs, { channels: ['M1', 'M2'] });
      expect(leidenEmpty.clusterCount).toBe(0);
      expect(leidenEmpty.clusterSizes).toEqual([]);

      // Two tight identical clusters with metaClusters=4 -> empty clusters should have z=0
      // and populated clusters' z-scores should sum to 0 (unpolluted by empty clusters)
      const n = 40;
      const m1 = Float32Array.from({ length: n }, (_, i) => (i < 20 ? 100 : 50000));
      const m2 = Float32Array.from({ length: n }, (_, i) => (i < 20 ? 50000 : 100));
      const dsTwo = makeDataset(
        [
          { name: 'M1', isScatterOrTime: false },
          { name: 'M2', isScatterOrTime: false },
        ],
        [m1, m2],
      );
      const som = runFlowSom(dsTwo, {
        channels: ['M1', 'M2'],
        gridSize: 3,
        metaClusters: 4,
        maxEvents: n,
        seed: 42,
      });
      for (let j = 0; j < 2; j++) {
        let activeZSum = 0;
        for (let c = 0; c < som.clusterCount; c++) {
          if (som.clusterSizes[c] === 0) {
            expect(som.heatmapZScores[c][j]).toBe(0);
          } else {
            activeZSum += som.heatmapZScores[c][j];
          }
        }
        expect(Math.abs(activeZSum)).toBeLessThan(1e-9);
      }
    });

    it('post-fix: clamps maxEvents <= 0 / fractional / NaN in subsampleIndices and nNeighbors in UMAP/Leiden', () => {
      // subsampleIndices edge cases
      expect(subsampleIndices(50, 0).length).toBe(0);
      expect(subsampleIndices(50, -5).length).toBe(0);
      expect(subsampleIndices(50, 0.5).length).toBe(0);
      expect(subsampleIndices(50, Number.NaN).length).toBe(0);
      expect(subsampleIndices(50, 3.8).length).toBe(3);

      const strata = new Int32Array(20).map((_, i) => i % 2);
      expect(subsampleIndices(20, 0, { strata }).length).toBe(0);
      expect(subsampleIndices(20, -4, { strata }).length).toBe(0);
      expect(subsampleIndices(20, 4.9, { strata }).length).toBe(4);

      const rng = new SeededRng(555);
      const n = 25;
      const ds = makeDataset(
        [
          { name: 'M1', isScatterOrTime: false },
          { name: 'M2', isScatterOrTime: false },
        ],
        [
          Float32Array.from({ length: n }, () => rng.normal(5000, 1000)),
          Float32Array.from({ length: n }, () => rng.normal(8000, 1500)),
        ],
      );

      for (const badK of [0, -5, 2.7, Number.NaN]) {
        const umap = runUmap(ds, { channels: ['M1', 'M2'], nNeighbors: badK, nEpochs: 5 });
        expect(umap.embedding[0].length).toBe(n);
        expect(Array.from(umap.embedding[0]).every(Number.isFinite)).toBe(true);

        const leiden = runLeidenClustering(ds, { channels: ['M1', 'M2'], nNeighbors: badK });
        expect(leiden.clusterIds.length).toBe(n);
        expect(leiden.clusterCount).toBeGreaterThanOrEqual(1);
      }

      // Single-event Leiden clustering returns 1 cluster cleanly without Infinity kNN distances
      const oneMask = new Uint8Array(n);
      oneMask[0] = 1;
      const singleLeiden = runLeidenClustering(ds, { channels: ['M1', 'M2'], mask: oneMask });
      expect(singleLeiden.clusterCount).toBe(1);
      expect(singleLeiden.clusterSizes).toEqual([1]);
      expect(Array.from(singleLeiden.clusterIds)).toEqual([0]);
    });
  });

  describe('gating.ts (H-11, M-18, M-21, L-7)', () => {
    it('H-11: accumulates bins 0..5 before Otsu split in detectBimodalThreshold', () => {
      const n = 2000;
      const rng = new SeededRng(1111);
      // Half of events clustered tightly at bottom edge (bins 0..4), half near 0.75
      const col = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        col[i] = i < 1000 ? Math.max(0, rng.normal(0.015, 0.008)) : rng.normal(0.75, 0.05);
      }
      const split = detectBimodalThreshold(col, null, { type: 'linear', min: 0, max: 1 });
      expect(split.isBimodal).toBe(true);
      // Before H-11 fix, omitting bins 0..5 pushed Otsu split into the upper peak (> 0.65)
      expect(split.threshold).toBeGreaterThan(0.05);
      expect(split.threshold).toBeLessThan(0.6);
      expect(split.lowPeak).toBeLessThan(0.05);
      expect(split.highPeak).toBeGreaterThan(0.68);
      expect(split.lowFraction).toBeGreaterThan(0.4);
      expect(split.lowFraction).toBeLessThan(0.58);

      // Also verify smooth overlapping tails with a unique non-zero valley
      const col2 = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        col2[i] = i < 1000 ? Math.max(0, rng.normal(0.02, 0.045)) : Math.min(1, rng.normal(0.45, 0.07));
      }
      const split2 = detectBimodalThreshold(col2, null, { type: 'linear', min: 0, max: 1 });
      expect(split2.isBimodal).toBe(true);
      expect(split2.threshold).toBeGreaterThan(0.14);
      expect(split2.threshold).toBeLessThan(0.32);
      expect(split2.lowFraction).toBeGreaterThan(0.42);
      expect(split2.lowFraction).toBeLessThan(0.58);
    });

    it('M-18: rejects duplicate IDs and unknown parentId, supports root parent, and rejects NaN coords', () => {
      const ds = makeDataset(
        [
          { name: 'X', range: 1, isScatterOrTime: true },
          { name: 'Y', range: 1, isScatterOrTime: true },
        ],
        [
          new Float32Array([0.5, Number.NaN, 0.5]),
          new Float32Array([0.5, 0.5, Number.NaN]),
        ],
      );

      // Duplicate gate IDs rejected
      expect(() =>
        evaluateGateDag(ds, [
          { id: 'dup', name: 'A', parentId: null, type: 'range', xChannel: 'X', min: 0, max: 1, coordinateSpace: 'raw' },
          { id: 'dup', name: 'B', parentId: null, type: 'range', xChannel: 'X', min: 0, max: 1, coordinateSpace: 'raw' },
        ]),
      ).toThrow(/Duplicate gate ID/i);

      // Unknown parentId rejected
      expect(() =>
        evaluateGateDag(ds, [
          { id: 'child', name: 'Child', parentId: 'does_not_exist', type: 'range', xChannel: 'X', min: 0, max: 1, coordinateSpace: 'raw' },
        ]),
      ).toThrow(/unknown parent/i);

      // 'root', null, undefined parentId all work; NaN coordinates NEVER match any gate type
      const gates: GateNode[] = [
        { id: 'g_range', name: 'Range', parentId: 'root', type: 'range', xChannel: 'X', min: -1e9, max: 1e9, coordinateSpace: 'raw' },
        { id: 'g_rect', name: 'Rect', parentId: null, type: 'rectangle', xChannel: 'X', yChannel: 'Y', xMin: -1e9, xMax: 1e9, yMin: -1e9, yMax: 1e9, coordinateSpace: 'raw' },
        {
          id: 'g_poly',
          name: 'Poly',
          parentId: null,
          type: 'polygon',
          xChannel: 'X',
          yChannel: 'Y',
          vertices: [[0, 0], [1, 0], [1, 1], [0, 1]],
          coordinateSpace: 'raw',
        },
        { id: 'g_ell', name: 'Ell', parentId: null, type: 'ellipse', xChannel: 'X', yChannel: 'Y', cx: 0.5, cy: 0.5, rx: 0.4, ry: 0.4, angleRad: 0, coordinateSpace: 'raw' },
        { id: 'g_ell_zero', name: 'ZeroEll', parentId: null, type: 'ellipse', xChannel: 'X', yChannel: 'Y', cx: 0.5, cy: 0.5, rx: 0, ry: 0.4, angleRad: 0, coordinateSpace: 'raw' },
        { id: 'g_quad', name: 'Quad', parentId: null, type: 'quadrant', xChannel: 'X', yChannel: 'Y', cx: 0.2, cy: 0.2, region: 'Q2', coordinateSpace: 'raw' },
      ];
      const ev = evaluateGateDag(ds, gates);
      // Event 0 = (0.5, 0.5) matches; event 1 has X=NaN; event 2 has Y=NaN
      expect(ev.counts.get('g_range')).toBe(2); // X is finite for events 0 and 2
      expect(ev.masks.get('g_range')![1]).toBe(0);
      expect(ev.counts.get('g_rect')).toBe(1);
      expect(ev.counts.get('g_poly')).toBe(1);
      expect(ev.counts.get('g_ell')).toBe(1);
      expect(ev.counts.get('g_ell_zero')).toBe(0);
      expect(ev.counts.get('g_quad')).toBe(1);
    });

    it('M-21: topologically sorts out-of-order template gates in applyGateTemplate', () => {
      const ds = makeDataset(
        [
          { name: 'FSC-A', range: 1, isScatterOrTime: true },
          { name: 'FITC-A', stain: 'CD3', range: 1, isScatterOrTime: false },
        ],
        [
          new Float32Array([0.5, 0.6, 0.7, 0.8]),
          new Float32Array([0.1, 0.2, 0.8, 0.9]),
        ],
      );

      // Child listed BEFORE parent!
      const outOfOrderTemplate: GateNode[] = [
        {
          id: 'child_cd3',
          name: 'CD3+',
          parentId: 'parent_cells',
          type: 'range',
          xChannel: 'FITC-A',
          min: 0.5,
          max: 1.0,
          coordinateSpace: 'raw',
        },
        {
          id: 'parent_cells',
          name: 'Cells',
          parentId: null,
          type: 'range',
          xChannel: 'FSC-A',
          min: 0.4,
          max: 1.0,
          coordinateSpace: 'raw',
        },
      ];

      const applied = applyGateTemplate(ds, outOfOrderTemplate);
      expect(applied.skippedSteps).toEqual([]);
      expect(applied.gates.map((g) => g.id)).toEqual(['parent_cells', 'child_cd3']);
      expect(applied.evaluation.counts.get('parent_cells')).toBe(4);
      expect(applied.evaluation.counts.get('child_cd3')).toBe(2);
    });

    it('L-7: proposeGatingStrategy returns empty array on 0-event dataset', () => {
      const emptyDs = makeDataset(
        [
          { name: 'FSC-A', isScatterOrTime: true },
          { name: 'SSC-A', isScatterOrTime: true },
          { name: 'FITC-A', stain: 'CD3', isScatterOrTime: false },
        ],
        [new Float32Array(0), new Float32Array(0), new Float32Array(0)],
      );
      expect(proposeGatingStrategy(emptyDs)).toEqual([]);
    });

    it('post-fix: ignores NaN/Infinity in scatter/lymph polygons, FMO check, and quadrant template parentIds', () => {
      const rng = new SeededRng(4242);
      const n = 300;
      const fsc = new Float32Array(n);
      const ssc = new Float32Array(n);
      const cd3 = new Float32Array(n);
      const cd4 = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        if (i < 15) {
          fsc[i] = i % 2 === 0 ? Number.NaN : Number.POSITIVE_INFINITY;
          ssc[i] = i % 3 === 0 ? Number.NaN : 60000;
          cd3[i] = i % 2 === 0 ? Number.NaN : 500;
          cd4[i] = 1000;
        } else {
          const isLymph = i < 180;
          fsc[i] = isLymph ? rng.normal(90000, 8000) : rng.normal(140000, 12000);
          ssc[i] = isLymph ? rng.normal(35000, 5000) : rng.normal(150000, 15000);
          cd3[i] = isLymph ? rng.normal(25000, 3000) : rng.normal(200, 40);
          cd4[i] = isLymph && i % 2 === 0 ? rng.normal(20000, 2000) : rng.normal(150, 30);
        }
      }
      const scatterDs = makeDataset(
        [
          { name: 'FSC-A', isScatterOrTime: true },
          { name: 'SSC-A', isScatterOrTime: true },
          { name: 'FITC-A', stain: 'CD3', isScatterOrTime: false },
          { name: 'PE-A', stain: 'CD4', isScatterOrTime: false },
        ],
        [fsc, ssc, cd3, cd4],
      );

      // fitScatterCellsPolygon & fitLymphocyteScatterPolygon must never emit NaN polygon vertices
      const proposed = proposeGatingStrategy(scatterDs);
      expect(proposed.length).toBeGreaterThan(0);
      for (const p of proposed) {
        if (p.gate.type === 'polygon') {
          for (const [vx, vy] of p.gate.vertices) {
            expect(Number.isFinite(vx)).toBe(true);
            expect(Number.isFinite(vy)).toBe(true);
          }
        }
      }
      const evProp = evaluateGateDag(
        scatterDs,
        proposed.map((p) => p.gate),
      );
      expect(evProp.counts.get(proposed[0].gate.id)).toBeGreaterThan(200);

      // checkFmoBoundary filters non-finite raw values before sorting (no comparator NaN poisoning)
      const fmoCol = Float32Array.from({ length: 120 }, (_, i) =>
        i < 20 ? (i % 2 === 0 ? Number.NaN : Number.POSITIVE_INFINITY) : 100 + (i - 20) * 10,
      );
      const fmoDs = makeDataset(
        [{ name: 'PE-A', stain: 'CCR7', range: 2000, isScatterOrTime: false }],
        [fmoCol],
      );
      const fmoRes = checkFmoBoundary({
        fmoDataset: fmoDs,
        gate: {
          id: 'ccr7_pos',
          name: 'CCR7+',
          parentId: null,
          type: 'range',
          xChannel: 'PE-A',
          min: 1050,
          max: 2000,
          coordinateSpace: 'raw',
        },
        maxAllowedPct: 5,
      });
      expect(Number.isFinite(fmoRes.suggestedThresholdRaw)).toBe(true);
      expect(Number.isFinite(fmoRes.suggestedThresholdDisplay)).toBe(true);
      expect(fmoRes.suggestedThresholdRaw).toBeGreaterThanOrEqual(1000);
      expect(fmoRes.suggestedThresholdRaw).toBeLessThanOrEqual(1090);

      // Quadrant template step only creates `${step.id}_q1..q4`, never registers `step.id` in validIds
      const packWithBadAndGoodQuadChildren: GatingTemplatePack = {
        id: 'quad-ref-check',
        name: 'Quad Ref Check',
        version: '1.0.0',
        modality: 'conventional',
        description: 'Verify quadrant step IDs cannot be referenced directly as parentId',
        recommendedTransform: 'logicle',
        steps: [
          {
            id: 'valid_q2_child',
            name: 'Valid Q2 Child',
            parentId: 'mem_quad_q2',
            xMarker: 'FSC-A',
            gateType: 'range',
            description: 'Valid child of Q2 listed out of order',
            defaultBounds: { xMin: 0.1, xMax: 0.9 },
          },
          {
            id: 'invalid_unexpanded_child',
            name: 'Invalid Unexpanded Child',
            parentId: 'mem_quad',
            xMarker: 'FSC-A',
            gateType: 'range',
            description: 'Mistakenly references unexpanded quadrant step ID',
            defaultBounds: { xMin: 0.1, xMax: 0.9 },
          },
          {
            id: 'invalid_unexpanded_bool',
            name: 'Invalid Unexpanded Bool',
            parentId: null,
            xMarker: 'FSC-A',
            gateType: 'boolean',
            booleanOp: 'AND',
            booleanRefs: ['mem_quad'],
            description: 'Mistakenly references unexpanded quadrant step ID in booleanRefs',
          },
          {
            id: 'mem_quad',
            name: 'CD3/CD4 Quadrant',
            parentId: null,
            xMarker: 'CD3',
            yMarker: 'CD4',
            gateType: 'quadrant',
            description: 'Quadrant split',
          },
        ],
      };

      const appliedPack = applyGateTemplate(scatterDs, packWithBadAndGoodQuadChildren);
      expect(appliedPack.skippedSteps).toEqual([
        'invalid_unexpanded_child',
        'invalid_unexpanded_bool',
      ]);
      const emittedIds = appliedPack.gates.map((g) => g.id);
      expect(emittedIds).toContain('mem_quad_q1');
      expect(emittedIds).toContain('mem_quad_q2');
      expect(emittedIds).toContain('mem_quad_q3');
      expect(emittedIds).toContain('mem_quad_q4');
      expect(emittedIds).toContain('valid_q2_child');
      expect(emittedIds).not.toContain('mem_quad');
      expect(() => evaluateGateDag(scatterDs, appliedPack.gates)).not.toThrow();
    });
  });

  describe('qc.ts (H-17)', () => {
    it('handles n < 10, constant Time, NaN Time, unsorted Time, NaN signal, and range=0', () => {
      // 1. n < 10
      const tiny = makeDataset(
        [
          { name: 'Time', isScatterOrTime: true },
          { name: 'FITC-A', isScatterOrTime: false },
        ],
        [new Float32Array([1, 2, 3, 4, 5]), new Float32Array([100, 110, 105, 108, 102])],
      );
      const qcTiny = runTimeSeriesQc(tiny);
      expect(qcTiny.totalBins).toBe(1);
      expect(qcTiny.bins[0].eventCount).toBe(5);
      expect(Number.isFinite(qcTiny.bins[0].startTime)).toBe(true);
      expect(Number.isFinite(qcTiny.bins[0].endTime)).toBe(true);
      expect(Number.isFinite(qcTiny.bins[0].flowRate)).toBe(true);

      // 2. Constant Time & range = 0
      const n = 500;
      const constTimeDs = makeDataset(
        [
          { name: 'Time', range: 0, isScatterOrTime: true },
          { name: 'FITC-A', range: 0, isScatterOrTime: false },
        ],
        [new Float32Array(n).fill(42), new Float32Array(n).fill(1000)],
      );
      const qcConst = runTimeSeriesQc(constTimeDs);
      expect(qcConst.marginEvents).toBe(0); // range = 0 must NOT flag positive values as margins!
      expect(qcConst.passed).toBe(true);
      expect(qcConst.bins.every((b) => Number.isFinite(b.flowRateZ) && b.flowRateZ === 0)).toBe(true);

      // 3. All-NaN Time & NaN signal values
      const nanDs = makeDataset(
        [
          { name: 'Time', isScatterOrTime: true },
          { name: 'FITC-A', isScatterOrTime: false },
        ],
        [
          new Float32Array(n).fill(Number.NaN),
          Float32Array.from({ length: n }, (_, i) => (i % 10 === 0 ? Number.NaN : 1000)),
        ],
      );
      const qcNan = runTimeSeriesQc(nanDs);
      expect(qcNan.bins.every((b) => Number.isFinite(b.startTime) && Number.isFinite(b.maxSignalDriftZ))).toBe(true);
      expect(qcNan.passed).toBe(true);

      // 4. Non-monotonic Time (concatenated tube / hardware clock wraparound):
      //    must preserve physical acquisition order without sorting, emit warning, and flag the shifted second tube cleanly
      const rng = new SeededRng(2026);
      const m = 3000;
      const times = new Float32Array(m);
      const sig = new Float32Array(m);
      for (let i = 0; i < m; i++) {
        const inTube2 = i >= 2400; // 20% shifted second tube with Time reset to 0
        times[i] = inTube2 ? (i - 2400) * 0.1 : i * 0.1;
        sig[i] = inTube2 ? rng.normal(180000, 5000) : rng.normal(1000, 100);
      }
      const wrappedDs = makeDataset(
        [
          { name: 'Time', isScatterOrTime: true },
          { name: 'FITC-A', isScatterOrTime: false },
        ],
        [times, sig],
      );
      const qcWrapped = runTimeSeriesQc(wrappedDs);
      expect(qcWrapped.nonMonotonicTime).toBe(true);
      expect(qcWrapped.warnings.some((w) => /non-monotonic/i.test(w))).toBe(true);
      expect(qcWrapped.flaggedBinCount).toBeGreaterThan(0);
      expect(qcWrapped.flaggedChannels).toContain('FITC-A');
      let maskedAnom = 0;
      let cleanKept = 0;
      for (let i = 0; i < m; i++) {
        if (i >= 2400) {
          if (qcWrapped.mask[i] === 0) maskedAnom++;
        } else if (i < 2000) {
          if (qcWrapped.mask[i] === 1) cleanKept++;
        }
      }
      expect(maskedAnom / 600).toBeGreaterThan(0.95);
      expect(cleanKept / 2000).toBeGreaterThan(0.9);
    });
  });

  describe('binning.ts (H-18, M-20, L-6)', () => {
    it('handles degenerate ranges, non-finite bounds, identical points, sigma<=0, KDE edges, and NaN contours/colormap', () => {
      const identical = new Float32Array(100).fill(42);
      const b2dDeg = bin2D(identical, identical, null, { bins: 32, xRange: [42, 42], yRange: [Number.NaN, 10] });
      expect(b2dDeg.totalPlotted).toBe(100);
      expect(b2dDeg.xRange[1]).toBeGreaterThan(b2dDeg.xRange[0]);
      expect(b2dDeg.yRange[1]).toBeGreaterThan(b2dDeg.yRange[0]);

      const b2dAuto = bin2D(identical, identical, null, { bins: 32 });
      expect(b2dAuto.totalPlotted).toBe(100);
      expect(b2dAuto.xRange[0]).toBeLessThan(42);
      expect(b2dAuto.xRange[1]).toBeGreaterThan(42);

      // smoothGrid2D with sigma <= 0 is an exact no-op copy without NaNs
      const grid = new Uint32Array([1, 2, 3, 4]);
      const noOp0 = smoothGrid2D(grid, 2, 2, 0);
      const noOpNeg = smoothGrid2D(grid, 2, 2, -2);
      expect(Array.from(noOp0)).toEqual([1, 2, 3, 4]);
      expect(Array.from(noOpNeg)).toEqual([1, 2, 3, 4]);

      // bin1D edge spike must NOT inflate KDE beyond an interior spike of equal height
      const edgeSpike = new Float32Array(100).fill(0);
      const midSpike = new Float32Array(100).fill(0.5);
      const hEdge = bin1D(edgeSpike, null, { bins: 64, range: [0, 1], kdeSigma: 2 });
      const hMid = bin1D(midSpike, null, { bins: 64, range: [0, 1], kdeSigma: 2 });
      expect(hEdge.kde[0]).toBeCloseTo(hMid.maxKde, 4);
      let edgeSum = 0;
      for (let i = 0; i < hEdge.kde.length; i++) edgeSum += hEdge.kde[i];
      expect(edgeSum).toBeLessThanOrEqual(100 + 1e-4);

      // extractContourLevels guards NaN cells cleanly
      const densityWithNan = new Float32Array([0, 1, 0, 1, Number.NaN, 1, 0, 1, 0]);
      const contours = extractContourLevels(densityWithNan, 3, 3, [0.5, Number.NaN]);
      for (const lvl of contours) {
        for (const seg of lvl.segments) {
          for (const coord of seg) expect(Number.isFinite(coord)).toBe(true);
        }
      }

      // sampleColormap(name, NaN) clamps safely to start of colormap (finite RGB in [0, 255])
      const rgbNan = sampleColormap('viridis', Number.NaN);
      const rgbZero = sampleColormap('viridis', 0);
      expect(rgbNan).toEqual(rgbZero);
    });

    it('P0/P1 regressions: smoothGrid2D zero-padding, extractContourLevels bin-center alignment & saddle decider, short mask guard, and pairwise finite auto-range', () => {
      // 1. P0 #3: smoothGrid2D zero-padding must NOT inflate corner/edge spikes over interior spikes
      const w = 64;
      const h = 64;
      const cornerGrid = new Uint32Array(w * h);
      const interiorGrid = new Uint32Array(w * h);
      cornerGrid[0] = 100; // corner (0, 0)
      interiorGrid[32 * w + 32] = 100; // interior (32, 32)
      const smCorner = smoothGrid2D(cornerGrid, w, h, 2.4);
      const smInterior = smoothGrid2D(interiorGrid, w, h, 2.4);
      // Corner peak density must match interior peak density (no 12x edge-replication inflation!)
      expect(smCorner[0]).toBeCloseTo(smInterior[32 * w + 32], 4);
      let cornerMass = 0;
      for (let i = 0; i < smCorner.length; i++) cornerMass += smCorner[i];
      expect(cornerMass).toBeLessThanOrEqual(100 + 1e-3);

      // 2. P1 #8: extractContourLevels half-bin center alignment, q>=1 filter, and saddle decider
      const g16 = new Float32Array(16 * 16);
      g16[1 * 16 + 1] = 10; // peak at bin (1, 1) -> true bin2D center is (1.5/16, 1.5/16) = (0.09375, 0.09375)
      const c16 = extractContourLevels(g16, 16, 16, [0.5, 1.0, 1.25]);
      // q >= 1.0 must be filtered out
      expect(c16).toHaveLength(1);
      expect(c16[0].segments.length).toBeGreaterThan(0);
      let sumX = 0;
      let sumY = 0;
      for (const [x1, y1, x2, y2] of c16[0].segments) {
        sumX += 0.5 * (x1 + x2);
        sumY += 0.5 * (y1 + y2);
      }
      const cx = sumX / c16[0].segments.length;
      const cy = sumY / c16[0].segments.length;
      expect(cx).toBeCloseTo(1.5 / 16, 4);
      expect(cy).toBeCloseTo(1.5 / 16, 4);

      // Saddle Case 5: v00=10, v11=10, v10=0, v01=0, saddle=5.0 < level (q=0.8 -> level=10*0.8^2.2=6.12)
      // Must separate diagonal high corners (segments around (0,0) and (1,1)), NOT bridge them!
      const saddleGrid = new Float32Array([10, 0, 0, 10]); // row 0: [v00=10, v10=0], row 1: [v01=0, v11=10]
      const saddleContours = extractContourLevels(saddleGrid, 2, 2, [0.8]);
      expect(saddleContours).toHaveLength(1);
      expect(saddleContours[0].segments).toHaveLength(2);
      // Separated segments are (p3, p0) around bottom-left (x<0.5, y<0.5) and (p1, p2) around top-right (x>0.5, y>0.5)
      for (const [x1, y1, x2, y2] of saddleContours[0].segments) {
        const mx = 0.5 * (x1 + x2);
        const my = 0.5 * (y1 + y2);
        // Either both < 0.5 (isolating v00) or both > 0.5 (isolating v11); bridging segments have midpoints in off-diagonal quadrants!
        expect((mx < 0.5 && my < 0.5) || (mx > 0.5 && my > 0.5)).toBe(true);
      }

      // 3. P1 #7: Short or empty mask must NEVER leak unmasked trailing events
      const xs = new Float32Array([1, 2, 3, 4, 5]);
      const ys = new Float32Array([1, 2, 3, 4, 5]);
      expect(bin2D(xs, ys, new Uint8Array(0), { bins: 8 }).totalPlotted).toBe(0);
      expect(bin2D(xs, ys, new Uint8Array([1, 0]), { bins: 8 }).totalPlotted).toBe(1);
      expect(bin1D(xs, new Uint8Array(0), { bins: 8 }).counts.reduce((a, b) => a + b, 0)).toBe(0);
      expect(bin1D(xs, new Uint8Array([1, 0]), { bins: 8 }).counts.reduce((a, b) => a + b, 0)).toBe(1);

      // 4. P1 #9: Pairwise finite auto-range ignores (x = 1e9, y = NaN)
      const xPair = new Float32Array([10, 20, 30, 1e9]);
      const yPair = new Float32Array([5, 10, 15, Number.NaN]);
      const pairBinned = bin2D(xPair, yPair, null, { bins: 16 });
      expect(pairBinned.totalPlotted).toBe(3);
      expect(pairBinned.xRange[1]).toBe(30);
      expect(pairBinned.xRange[0]).toBe(10);

      // 5. P2 #14: NaN/Infinity bins & short/NaN smoothGrid2D inputs remain finite and self-consistent
      const nanBins2d = bin2D(xs, ys, null, { bins: Number.NaN });
      expect(nanBins2d.width).toBe(256);
      expect(nanBins2d.counts.reduce((a, b) => a + b, 0)).toBe(nanBins2d.totalPlotted);
      const shortSmooth = smoothGrid2D(new Float32Array([1, Number.NaN]), 4, 4, 1.2);
      expect(shortSmooth.length).toBe(16);
      expect(Array.from(shortSmooth).every(Number.isFinite)).toBe(true);
    });
  });

  describe('assays.ts (H-19, M-17, L-5)', () => {
    it('H-19: constant DNA reports invalid fitQuality, rSquared=0, and g2g1Ratio=NaN (never fabricated R²=1/ratio=2)', () => {
      const ds = makeDataset(
        [{ name: 'PI-A', stain: 'DNA', isScatterOrTime: false }],
        [new Float32Array(500).fill(60000)],
      );
      const cc = analyzeCellCycle(ds, { dnaChannel: 'PI-A' });
      expect(cc.pctG0G1).toBe(100);
      expect(cc.pctS).toBe(0);
      expect(cc.pctG2M).toBe(0);
      expect(cc.g0g1Mean).toBe(60000);
      expect(Number.isNaN(cc.g2g1Ratio)).toBe(true);
      expect(cc.rSquared).toBe(0);
      expect(cc.fitQuality).toBe('invalid');
      expect(cc.warnings.length).toBeGreaterThan(0);
    });

    it('M-17 & L-5: guards 0-channel datasets, invalid proliferation params, and negative c in 4PL', () => {
      const noChDs = makeDataset([], []);
      expect(() => analyzeCellCycle(noChDs)).toThrow(/no channels/i);
      expect(() => analyzeProliferation(noChDs)).toThrow(/no channels/i);
      expect(() => analyzeMultiplexBeads(noChDs)).toThrow(/no channels/i);

      const cfseDs = makeDataset(
        [{ name: 'CFSE-A', isScatterOrTime: false }],
        [Float32Array.from({ length: 100 }, (_, i) => 1000 + i * 500)],
      );
      expect(() => analyzeProliferation(cfseDs, { maxGenerations: 0 })).toThrow(/maxGenerations/i);
      expect(() => analyzeProliferation(cfseDs, { maxGenerations: -3 })).toThrow(/maxGenerations/i);
      expect(() => analyzeProliferation(cfseDs, { maxGenerations: Number.NaN })).toThrow(/maxGenerations/i);
      expect(() => analyzeProliferation(cfseDs, { undividedPeak: 0 })).toThrow(/undividedPeak/i);
      expect(() => analyzeProliferation(cfseDs, { undividedPeak: -50 })).toThrow(/undividedPeak/i);
      expect(() => analyzeProliferation(cfseDs, { undividedPeak: Number.POSITIVE_INFINITY })).toThrow(/undividedPeak/i);

      // L-5: negative/zero c in evaluate4PL returns NaN even for even integer b = 2
      expect(Number.isNaN(evaluate4PL(10, { a: 100, b: 2, c: -50, d: 50000 }))).toBe(true);
      expect(Number.isNaN(evaluate4PL(10, { a: 100, b: 1.2, c: 0, d: 50000 }))).toBe(true);
      expect(interpolate4PL(Number.NaN, { a: 100, b: 1.2, c: 50, d: 50000 })).toBeUndefined();
    });

    it('post-fix: handles x <= 0 in evaluate4PL for b < 0 / b = 0 and filters NaN/Infinity in multiplex beads', () => {
      // b > 0: x->0+ gives a, x->+Inf gives d
      expect(evaluate4PL(0, { a: 10, b: 1.5, c: 100, d: 5000 })).toBe(10);
      expect(evaluate4PL(-5, { a: 10, b: 1.5, c: 100, d: 5000 })).toBe(10);
      // b < 0: x->0+ gives d, matching limit of d + (a - d)/(1 + (x/c)^b) as x->0+
      expect(evaluate4PL(0, { a: 10, b: -1.5, c: 100, d: 5000 })).toBe(5000);
      expect(evaluate4PL(-5, { a: 10, b: -1.5, c: 100, d: 5000 })).toBe(5000);
      expect(evaluate4PL(Number.POSITIVE_INFINITY, { a: 10, b: -1.5, c: 100, d: 5000 })).toBe(10);
      // b === 0: constant midpoint 0.5 * (a + d)
      expect(evaluate4PL(0, { a: 10, b: 0, c: 100, d: 5000 })).toBe(2505);
      expect(evaluate4PL(Number.POSITIVE_INFINITY, { a: 10, b: 0, c: 100, d: 5000 })).toBe(2505);

      // Multiplex beads with Infinity/NaN in APC, PE, and FSC
      const n = 90;
      const apc = new Float32Array(n);
      const pe = new Float32Array(n);
      const fsc = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        if (i < 10) {
          apc[i] = i % 2 === 0 ? Number.POSITIVE_INFINITY : Number.NaN;
          pe[i] = 500;
          fsc[i] = 100000;
        } else if (i < 50) {
          apc[i] = 1000;
          pe[i] = 200;
          fsc[i] = i < 15 ? Number.NaN : 80000;
        } else {
          apc[i] = 50000;
          pe[i] = i === 50 ? Number.POSITIVE_INFINITY : 4000;
          fsc[i] = i === 51 ? Number.POSITIVE_INFINITY : 160000;
        }
      }
      const beadDs = makeDataset(
        [
          { name: 'FSC-A', isScatterOrTime: true },
          { name: 'APC-A', isScatterOrTime: false },
          { name: 'PE-A', isScatterOrTime: false },
        ],
        [fsc, apc, pe],
      );
      const beads = analyzeMultiplexBeads(beadDs, { analyteCount: 2 });
      expect(beads.analytes).toHaveLength(2);
      expect(beads.totalEvents).toBe(79); // 80 finite APC/PE events minus PE=Infinity at i=50
      expect(beads.analytes[0].sizeClass).toBe('A');
      expect(beads.analytes[1].sizeClass).toBe('B');
      for (const a of beads.analytes) {
        expect(Number.isFinite(a.apcMedian)).toBe(true);
        expect(Number.isFinite(a.peMedian)).toBe(true);
        expect(Number.isFinite(a.peGMFI)).toBe(true);
        expect(Number.isFinite(a.peRCV)).toBe(true);
      }
    });
  });

  describe('stats.ts (M-13)', () => {
    it('handles NaN/Infinity values and undefined gMFI/sd/cv/rCV/StainIndex cleanly', () => {
      // Single NaN/Infinity does not poison channel stats
      const colWithNan = new Float32Array([10, 20, 30, Number.NaN, Number.POSITIVE_INFINITY]);
      const st = computeChannelStats(colWithNan, null, { name: 'FL1', stain: 'CD3' });
      expect(st.mean).toBeCloseTo(20, 5);
      expect(st.median).toBeCloseTo(20, 5);
      expect(st.sd).toBeCloseTo(10, 5);

      // All-negative values -> gMFI is NaN (not fake 0)
      const negCol = new Float32Array([-50, -30, -10]);
      const negSt = computeChannelStats(negCol, null, { name: 'FL1', stain: '' });
      expect(Number.isNaN(negSt.gMFI)).toBe(true);

      // Zero-mean / zero-median -> cv and rCV are NaN (not fake 0)
      const zeroMeanCol = new Float32Array([-10, 0, 10]);
      const zeroSt = computeChannelStats(zeroMeanCol, null, { name: 'FL1', stain: '' });
      expect(Number.isNaN(zeroSt.cv)).toBe(true);
      expect(Number.isNaN(zeroSt.rCV)).toBe(true);

      // Zero-dispersion negative population -> computeStainIndex returns NaN (not fake 0)
      const siCol = new Float32Array([100, 100, 100, 10000, 10500, 11000]);
      const negMask = new Uint8Array([1, 1, 1, 0, 0, 0]);
      const posMask = new Uint8Array([0, 0, 0, 1, 1, 1]);
      expect(Number.isNaN(computeStainIndex(siCol, posMask, negMask))).toBe(true);
    });
  });
});
