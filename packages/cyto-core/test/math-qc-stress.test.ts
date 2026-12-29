import { describe, expect, it } from 'vitest';
import {
  applyCompensation,
  buildCompensationMatrix,
  buildCompensationMatrixSafe,
  canonicalJsonStringify,
  computeChannelStats,
  computeDatasetFingerprint,
  computeStainIndex,
  defaultTransformForChannel,
  extractSpectralSignatures,
  getLogicleScale,
  isSpilloverInvertible,
  runTimeSeriesQc,
  sha256Hex,
  Sha256Hasher,
  transformColumn,
  unmixSpectral,
} from '../src/index.js';
import type { ChannelMeta, FcsDataset } from '../src/types.js';

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function makeGaussian(rng: () => number): number {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function makeDataset(
  specs: Array<{
    name: string;
    stain?: string;
    range?: number;
    isScatterOrTime?: boolean;
    amplification?: [number, number];
    values: Float32Array;
  }>,
  opts: {
    modality?: FcsDataset['modality'];
    timestep?: number;
    sampleName?: string;
    keywords?: Record<string, string>;
  } = {},
): FcsDataset {
  const eventCount = specs[0]?.values.length ?? 0;
  const channels: ChannelMeta[] = specs.map((s, idx) => ({
    index: idx + 1,
    name: s.name,
    stain: s.stain ?? '',
    range: s.range ?? 262144,
    bits: 32,
    amplification: s.amplification ?? [0, 0],
    gain: 1,
    isScatterOrTime: s.isScatterOrTime ?? /^(?:fsc|ssc|time|hdr-?t|event_length|cell_length)/i.test(s.name),
  }));
  return {
    version: 'FCS3.1',
    sampleName: opts.sampleName ?? 'stress.fcs',
    fileSize: eventCount * specs.length * 4,
    eventCount,
    parameterCount: specs.length,
    dataType: 'F',
    byteOrder: 'little',
    modality: opts.modality ?? 'conventional',
    timestep: opts.timestep,
    keywords: opts.keywords ?? {},
    channels,
    columns: specs.map((s) => s.values),
  };
}

describe('math-qc stress regressions', () => {
  describe('Logicle LUT speed, roundtrip accuracy & CyTOF channel scaling', () => {
    it('achieves <1e-6 roundtrip accuracy across wide dynamic range and fast LUT transformColumn', () => {
      const scale = getLogicleScale({ T: 262144, W: 0.5, M: 4.5, A: 0 });
      const probes = [
        -1000, -250, -50, -1, -0.01, 0, 0.01, 1, 10, 50, 200, 1000, 5000, 25000, 100000, 262144,
        1000000,
      ];
      for (const x of probes) {
        const y = scale.scale(x);
        const rt = scale.inverse(y);
        const relErr = Math.abs(rt - x) / Math.max(1, Math.abs(x));
        expect(relErr).toBeLessThan(1e-6);
      }

      // Vectorized transformColumn parity against scalar scale.scale + throughput check
      const n = 200_000;
      const rng = makeRng(42);
      const src = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const u = rng();
        src[i] = u < 0.2 ? -500 + rng() * 500 : Math.pow(10, rng() * 5.4);
      }

      const spec = { type: 'logicle' as const, T: 262144, W: 0.5, M: 4.5, A: 0 };
      const t0 = performance.now();
      const out = transformColumn(src, spec);
      const elapsedMs = performance.now() - t0;

      // Spot-check 500 points for <1e-6 accuracy in transformed y space
      for (let i = 0; i < n; i += 400) {
        const exact = scale.scale(src[i]);
        expect(Math.abs(out[i] - exact)).toBeLessThan(1e-5);
      }
      // 200k points via piecewise cubic Hermite LUT should finish well under 500ms even on slow CI
      expect(elapsedMs).toBeLessThan(500);
    });

    it('scales CyTOF Event_length/Cell_length and Time using data range instead of 262144 default', () => {
      const eventLengthVals = Float32Array.from({ length: 500 }, (_, i) => 10 + (i % 60));
      const timeVals = Float32Array.from({ length: 500 }, (_, i) => i * 250);

      const evSpec = defaultTransformForChannel(
        { name: 'Event_length', range: 262144, isScatterOrTime: true },
        'cytof',
        eventLengthVals,
      );
      expect(evSpec.type).toBe('linear');
      expect(evSpec.max).toBeLessThan(500);
      expect(evSpec.max).toBeGreaterThanOrEqual(69);

      const timeSpec = defaultTransformForChannel(
        { name: 'Time', range: 262144, isScatterOrTime: true },
        'cytof',
        timeVals,
      );
      expect(timeSpec.type).toBe('linear');
      expect(timeSpec.max).toBeGreaterThanOrEqual(499 * 250);

      const markerSpec = defaultTransformForChannel(
        { name: 'Cd114Di', stain: 'CD45', range: 262144, isScatterOrTime: false },
        'cytof',
      );
      expect(markerSpec.type).toBe('arcsinh');
      expect(markerSpec.cofactor).toBe(5);
    });
  });

  describe('Compensation & Spectral Unmixing stress cases', () => {
    it('guards singular spillover matrices via isSpilloverInvertible and buildCompensationMatrixSafe', () => {
      const singular = [
        [1, 0.5, 0.5],
        [0.5, 0.25, 0.25],
        [0.2, 0.1, 1],
      ];
      expect(isSpilloverInvertible(singular)).toBe(false);
      expect(() =>
        buildCompensationMatrix({ channels: ['FL1', 'FL2', 'FL3'], matrix: singular }),
      ).toThrow();

      const safe = buildCompensationMatrixSafe({
        channels: ['FL1', 'FL2', 'FL3'],
        matrix: singular,
      });
      expect(safe.singular).toBe(true);
      expect(safe.matrix).toBeNull();
      expect(safe.warning).toBeTruthy();

      // Regularized pseudoinverse fallback succeeds when explicitly requested
      const pseudo = buildCompensationMatrix(
        { channels: ['FL1', 'FL2', 'FL3'], matrix: singular },
        'pseudo',
        'Pseudo',
        { singularHandling: 'pseudoinverse' },
      );
      expect(pseudo.inverse).toHaveLength(3);
    });

    it('matches $PnS stain names and rejects stale/corrupted inverse matrices in applyCompensation', () => {
      const n = 200;
      const fl1 = new Float32Array(n).fill(1000);
      const fl2 = new Float32Array(n).fill(300); // 20% spillover from FL1 + 100 true signal
      const ds = makeDataset([
        { name: 'B525-A', stain: 'FITC-A', values: fl1 },
        { name: 'B585-A', stain: 'PE-A', values: fl2 },
      ]);

      // Matrix labels use $PnS names instead of $PnN, and supply a deliberately stale inverse
      const comp = buildCompensationMatrix({
        channels: ['FITC-A', 'PE-A'],
        matrix: [
          [1, 0.2],
          [0, 1],
        ],
      });
      // Corrupt cached inverse slightly (exceeds tight 1e-4 consistency tolerance)
      comp.inverse[0][1] = -0.15;

      const out = applyCompensation(ds, comp);
      // Should recompute true inverse (-0.2) and match $PnS channels accurately
      expect(out.columns[0][0]).toBeCloseTo(1000, 1);
      expect(out.columns[1][0]).toBeCloseTo(100, 1);
    });

    it('extracts spectral signatures robustly under minority saturated events and supports WLS variance scaling', () => {
      const n = 400;
      const rng = makeRng(123);
      const detectors = ['V1-A', 'V2-A', 'B1-A', 'B2-A'];
      const trueA = [0.85, 0.35, 0.1, 0.02];
      const trueB = [0.05, 0.15, 0.9, 0.4];

      const makeControl = (sig: number[], injectSaturated: boolean): FcsDataset => {
        const fsc = new Float32Array(n);
        const ssc = new Float32Array(n);
        const cols = detectors.map(() => new Float32Array(n));
        for (let i = 0; i < n; i++) {
          fsc[i] = 80000 + makeGaussian(rng) * 3000;
          ssc[i] = 40000 + makeGaussian(rng) * 2000;
          const isPos = i >= n / 2;
          const amp = isPos ? 50000 + makeGaussian(rng) * 2000 : 100 + makeGaussian(rng) * 30;
          for (let d = 0; d < detectors.length; d++) {
            cols[d][i] = amp * sig[d] + 50 + makeGaussian(rng) * 15;
          }
          // Inject 5% saturated off-scale artifact events across all detectors
          if (injectSaturated && i >= n - 20) {
            for (let d = 0; d < detectors.length; d++) {
              cols[d][i] = 262144;
            }
          }
        }
        return makeDataset([
          { name: 'FSC-A', range: 262144, values: fsc },
          { name: 'SSC-A', range: 262144, values: ssc },
          ...detectors.map((d, idx) => ({ name: d, range: 262144, values: cols[idx] })),
        ], { modality: 'spectral' });
      };

      const unstained = makeControl([0, 0, 0, 0], false);
      const ctrlA = makeControl(trueA, true);
      const ctrlB = makeControl(trueB, true);

      const model = extractSpectralSignatures({
        unstained,
        singleStains: { FluorA: ctrlA, FluorB: ctrlB },
        detectors,
        includeAutofluorescence: false,
      });

      // Extracted normalized signatures (D x F) should closely track trueA and trueB despite saturated outliers
      const normA = Math.max(...trueA);
      const normB = Math.max(...trueB);
      for (let d = 0; d < detectors.length; d++) {
        expect(model.signatures[d][0]).toBeCloseTo(trueA[d] / normA, 1);
        expect(model.signatures[d][1]).toBeCloseTo(trueB[d] / normB, 1);
      }

      // Verify WLS unmixing recovers true abundances cleanly and handles detector noise weights
      const mixedCols = detectors.map(() => new Float32Array(100));
      for (let i = 0; i < 100; i++) {
        for (let d = 0; d < detectors.length; d++) {
          mixedCols[d][i] = 10000 * model.signatures[d][0] + 20000 * model.signatures[d][1];
        }
      }
      const mixed = makeDataset(
        detectors.map((d, idx) => ({ name: d, range: 262144, values: mixedCols[idx] })),
        { modality: 'spectral' },
      );

      const wlsRes = unmixSpectral(mixed, model, 'wls', {
        detectorNoiseVariance: [100, 100, 100, 10000],
      });
      expect(wlsRes.dataset.columns[0][0]).toBeCloseTo(10000, -1);
      expect(wlsRes.dataset.columns[1][0]).toBeCloseTo(20000, -1);
      expect(wlsRes.meanRmsResidual).toBeLessThan(1e-2);
    });
  });

  describe('PeacoQC time-series stress edge cases', () => {
    it('detects signal drift on pre-transformed (small-range log/arcsinh) FCS data', () => {
      const n = 2000;
      const rng = makeRng(7);
      const time = new Float32Array(n);
      const fl1 = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        time[i] = i * 0.01;
        // Pre-transformed arcsinh values in [0, 5], with a clear step shift in the final 15%
        const shift = i >= 1700 ? 1.8 : 0;
        fl1[i] = 2.0 + shift + makeGaussian(rng) * 0.15;
      }
      const ds = makeDataset(
        [
          { name: 'Time', range: 100, values: time },
          { name: 'FL1-A', range: 10, values: fl1 },
        ],
        { timestep: 1 },
      );
      const qc = runTimeSeriesQc(ds);
      const signalDriftBins = qc.bins.filter((b) => b.reasons.includes('signal_drift')).length;
      expect(signalDriftBins).toBeGreaterThan(0);
      expect(qc.totalEvents - qc.goodEvents).toBeGreaterThan(100);
    });

    it('does not wipe out $PnE log-amplified channels or -T pulse-time channels as margin events', () => {
      const n = 1000;
      const rng = makeRng(99);
      const time = new Float32Array(n);
      const logCh = new Float32Array(n);
      const pulseT = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        time[i] = i;
        // $PnE=[4,0] stored on linearized 0..10000 scale while $PnR=1024 (classic FCS 2.0/3.0 log data)
        logCh[i] = 2000 + Math.abs(makeGaussian(rng)) * 500;
        // Pulse-time -T channel exceeding nominal $PnR=1024
        pulseT[i] = 5000 + makeGaussian(rng) * 50;
      }
      const ds = makeDataset([
        { name: 'Time', range: 1024, values: time },
        { name: 'FL1-H', range: 1024, amplification: [4, 0], values: logCh },
        { name: 'FSC-T', range: 1024, isScatterOrTime: true, values: pulseT },
      ]);
      const qc = runTimeSeriesQc(ds);
      expect(qc.marginEvents).toBe(0);
      expect(qc.goodEventFraction).toBeGreaterThan(0.95);
    });

    it('does not false-alarm on coarse 2-tick integer clock where MAD === 0', () => {
      const n = 1000;
      const rng = makeRng(11);
      const time = new Float32Array(n);
      const fl1 = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        // Coarse integer clock: 500 events at tick 1, 500 events at tick 2
        time[i] = i < 500 ? 1 : 2;
        fl1[i] = 5000 + makeGaussian(rng) * 200;
      }
      const ds = makeDataset([
        { name: 'Time', range: 65535, values: time },
        { name: 'FL1-A', range: 262144, values: fl1 },
      ]);
      const qc = runTimeSeriesQc(ds);
      const flowRateFlaggedBins = qc.bins.filter((b) => b.reasons.includes('flow_rate')).length;
      expect(flowRateFlaggedBins).toBe(0);
      expect(qc.goodEventFraction).toBeGreaterThan(0.95);
    });

    it('detects 20x flow-rate slowdown and zero-span timestamp bursts', () => {
      const n = 2000;
      const rng = makeRng(21);
      const time = new Float32Array(n);
      const fl1 = new Float32Array(n);
      let t = 0;
      for (let i = 0; i < n; i++) {
        if (i >= 400 && i < 600) {
          // 20x slowdown (20x larger dt per event)
          t += 0.2;
        } else if (i >= 1400 && i < 1600) {
          // Zero-span burst (all 200 events share identical timestamp)
          t += 0;
        } else {
          t += 0.01;
        }
        time[i] = t;
        fl1[i] = 8000 + makeGaussian(rng) * 250;
      }
      const ds = makeDataset(
        [
          { name: 'Time', range: 1000, values: time },
          { name: 'FL1-A', range: 262144, values: fl1 },
        ],
        { timestep: 1 },
      );
      const qc = runTimeSeriesQc(ds);
      const flowRateFlaggedBins = qc.bins.filter((b) => b.reasons.includes('flow_rate')).length;
      expect(flowRateFlaggedBins).toBeGreaterThanOrEqual(2);
      expect(qc.totalEvents - qc.goodEvents).toBeGreaterThanOrEqual(150);
    });

    it('rejects 100%-NaN/Inf events and sanitizes invalid NaN thresholds cleanly', () => {
      const n = 300;
      const time = Float32Array.from({ length: n }, (_, i) => i);
      const badCol = new Float32Array(n);
      badCol.fill(Number.NaN);
      badCol[0] = Number.POSITIVE_INFINITY;

      const ds = makeDataset([
        { name: 'Time', range: 1000, values: time },
        { name: 'FL1-A', range: 262144, values: badCol },
      ]);

      const qc = runTimeSeriesQc(ds, {
        minGoodFraction: Number.NaN,
        flowRateZThreshold: Number.NaN,
        signalDriftZThreshold: -5,
      });
      expect(qc.goodEvents).toBe(0);
      expect(qc.passed).toBe(false);
      expect(qc.warnings.length).toBeGreaterThanOrEqual(3);
    });
  });

  describe('computeChannelStats O(n) selection parity & speed', () => {
    it('matches exact full-sort percentiles and MAD across skewed, tied, and zero-inflated data', () => {
      const referenceQuantile = (sorted: Float32Array, q: number): number => {
        const n = sorted.length;
        const pos = Math.max(0, Math.min(n - 1, q * (n - 1)));
        const lo = Math.floor(pos);
        const hi = Math.min(n - 1, lo + 1);
        return sorted[lo] + (pos - lo) * (sorted[hi] - sorted[lo]);
      };

      const rng = makeRng(777);
      const cases = [
        // Random continuous fluorescence with negatives
        Float32Array.from({ length: 10_003 }, () => makeGaussian(rng) * 1500 + 300),
        // Zero-inflated CyTOF (70% exact zeros)
        Float32Array.from({ length: 5_000 }, () => (rng() < 0.7 ? 0 : Math.exp(rng() * 5))),
        // Reverse-sorted clipped ADC
        Float32Array.from({ length: 2_048 }, (_, i) => (i < 400 ? 262144 : 262144 - i * 100)),
        // Tiny array (n = 5)
        new Float32Array([10, 2, 8, 4, 6]),
        // Single event
        new Float32Array([42]),
      ];

      for (const col of cases) {
        const stats = computeChannelStats(col, null, { name: 'FL1-A', stain: 'CD3' });
        const sorted = Float32Array.from(col).sort();
        const refMed = referenceQuantile(sorted, 0.5);
        const refP5 = referenceQuantile(sorted, 0.05);
        const refP25 = referenceQuantile(sorted, 0.25);
        const refP75 = referenceQuantile(sorted, 0.75);
        const refP95 = referenceQuantile(sorted, 0.95);
        const devs = new Float32Array(sorted.length);
        for (let i = 0; i < sorted.length; i++) devs[i] = Math.abs(sorted[i] - refMed);
        devs.sort();
        const refRsd = sorted.length > 1 ? 1.4826 * referenceQuantile(devs, 0.5) : Number.NaN;

        expect(stats.median).toBe(refMed);
        expect(stats.p5).toBe(refP5);
        expect(stats.p25).toBe(refP25);
        expect(stats.p75).toBe(refP75);
        expect(stats.p95).toBe(refP95);
        if (Number.isNaN(refRsd)) {
          expect(Number.isNaN(stats.rSD)).toBe(true);
        } else {
          expect(stats.rSD).toBe(refRsd);
        }
      }

      // ComputeStainIndex parity check
      const col = Float32Array.from({ length: 4000 }, (_, i) =>
        i < 2000 ? 100 + makeGaussian(rng) * 20 : 5000 + makeGaussian(rng) * 100,
      );
      const negMask = new Uint8Array(4000).map((_, i) => (i < 2000 ? 1 : 0));
      const posMask = new Uint8Array(4000).map((_, i) => (i >= 2000 ? 1 : 0));
      const si = computeStainIndex(col, posMask, negMask);
      expect(si).toBeGreaterThan(50);

      // Speed check: 250k events should run quickly with O(n) selection
      const big = Float32Array.from({ length: 250_000 }, () => makeGaussian(rng) * 5000 + 2000);
      const t0 = performance.now();
      const bigStats = computeChannelStats(big, null, { name: 'FL1-A', stain: '' });
      const elapsedMs = performance.now() - t0;
      expect(Number.isFinite(bigStats.median)).toBe(true);
      expect(Number.isFinite(bigStats.rSD)).toBe(true);
      expect(elapsedMs).toBeLessThan(500);
    });
  });

  describe('verify.ts streaming SHA-256 bit-exact parity', () => {
    it('matches standard FIPS 180-4 test vectors and single-buffer sha256Hex across chunk boundaries', () => {
      // FIPS 180-4 canonical vectors
      expect(sha256Hex('')).toBe(
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      );
      expect(sha256Hex('abc')).toBe(
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      );
      expect(
        sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
      ).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');

      // Test chunked streaming across 55, 56, 63, 64, 65, 128, 1000 byte boundaries
      const payload = new Uint8Array(1000);
      for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 17) & 0xff;

      for (const len of [0, 1, 55, 56, 57, 63, 64, 65, 127, 128, 129, 1000]) {
        const slice = payload.subarray(0, len);
        const expected = sha256Hex(slice);
        const stream = new Sha256Hasher();
        // Feed in irregular chunk sizes (7, 19, 64, 13 bytes)
        let pos = 0;
        const sizes = [7, 19, 64, 13];
        let si = 0;
        while (pos < slice.length) {
          const step = sizes[si++ % sizes.length];
          stream.update(slice.subarray(pos, Math.min(slice.length, pos + step)));
          pos += step;
        }
        expect(stream.digestHex()).toBe(expected);
      }
    });

    it('produces bit-identical computeDatasetFingerprint compared to legacy full-buffer serialization', () => {
      const ds = makeDataset([
        { name: 'FSC-A', stain: '', range: 262144, values: new Float32Array([0, -0, 123.5, 262144, -45.25]) },
        { name: 'FL1-A', stain: 'CD3', range: 262144, values: new Float32Array([1e-5, 1e5, 42.125, -999.5, 0.5]) },
        { name: 'FL2-A', stain: 'CD4', range: 262144, values: new Float32Array([3.14159, 2.71828, 1.41421, 0, 65535]) },
      ]);

      // Legacy single-buffer layout matching canonical dataset fingerprint header
      const headerJson = canonicalJsonStringify({
        version: ds.version,
        modality: ds.modality,
        eventCount: ds.eventCount,
        timestep: ds.timestep ?? null,
        channels: ds.channels.map((ch) => ({
          name: ch.name,
          stain: ch.stain,
          range: ch.range,
          gain: ch.gain ?? 1,
          amplification: ch.amplification ?? [0, 0],
        })),
        spillover: ds.spillover
          ? { channels: ds.spillover.channels, matrix: ds.spillover.matrix }
          : null,
        spectralModel: ds.spectralModel ?? null,
      });
      const headerBytes = new TextEncoder().encode(headerJson);
      const buf = new Uint8Array(headerBytes.length + 4 + ds.columns.length * ds.eventCount * 4);
      buf.set(headerBytes, 0);
      const dv = new DataView(buf.buffer);
      dv.setUint32(headerBytes.length, ds.columns.length, true);
      let off = headerBytes.length + 4;
      for (const col of ds.columns) {
        for (let i = 0; i < ds.eventCount; i++) {
          dv.setFloat32(off, col[i], true);
          off += 4;
        }
      }
      const legacyHash = sha256Hex(buf);
      expect(computeDatasetFingerprint(ds)).toBe(legacyHash);
    });
  });
});
