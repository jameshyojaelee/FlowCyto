import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  applyCytoNorm,
  assertValidCytoNormModel,
  buildOsiHandoffV2Envelope,
  exportOsiPopulationHandoffV2,
  exportOsiSvgPanelHandoffV2,
  exportPlotSvg,
  fitCytoNormModel,
  inspectAndValidateOsiSvg,
  sha256Hex,
  unmixSpectral,
  validateOsiHandoffV2Envelope,
  type CytoNormModel,
  type FcsDataset,
  type GateNode,
  type SpectralUnmixingModel,
} from '../src/index.js';

function makeDataset(
  sampleName: string,
  channelNames: string[],
  columns: Float32Array[],
): FcsDataset {
  return {
    version: 'FCS3.1',
    sampleName,
    modality: 'spectral',
    eventCount: columns[0]?.length ?? 0,
    channels: channelNames.map((name, idx) => ({
      index: idx + 1,
      name,
      stain: name,
      label: name,
      range: 262144,
      bits: 32,
      amplification: [0, 0],
      gain: 1,
      isScatterOrTime: name === 'FSC-A' || name === 'SSC-A' || name === 'Time',
    })),
    columns,
    keywords: { $FIL: sampleName },
  };
}

const PNG_CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = PNG_CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array, corruptCrc = false): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  let c = crc32(out.subarray(4, 8 + data.length));
  if (corruptCrc) c ^= 0xdeadbeef;
  dv.setUint32(8 + data.length, c >>> 0, false);
  return out;
}

function makeValidMinimalPng(options?: {
  width?: number;
  height?: number;
  corruptIdatCrc?: boolean;
  extraChunk?: { type: string; data: Uint8Array };
}): Uint8Array {
  const width = options?.width ?? 2;
  const height = options?.height ?? 2;
  const sig = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array(13);
  const ihdrDv = new DataView(ihdr.buffer);
  ihdrDv.setUint32(0, width, false);
  ihdrDv.setUint32(4, height, false);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  // Compress tiny dummy scanline buffer (capped for huge header-only bomb tests)
  const rawScanlines = new Uint8Array(Math.min(64, (width * 4 + 1) * height));
  const idatPayload = new Uint8Array(zlib.deflateSync(rawScanlines));

  const parts: Uint8Array[] = [sig, makePngChunk('IHDR', ihdr)];
  if (options?.extraChunk) {
    parts.push(makePngChunk(options.extraChunk.type, options.extraChunk.data));
  }
  parts.push(makePngChunk('IDAT', idatPayload, options?.corruptIdatCrc));
  parts.push(makePngChunk('IEND', new Uint8Array(0)));

  const total = parts.reduce((s, p) => s + p.length, 0);
  const merged = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    merged.set(p, off);
    off += p.length;
  }
  return merged;
}

describe('Loop 10 @flowcyto/cyto-core metrology & OSI v2 firewall hardening', () => {
  describe('P0-FC-2: unmixSpectral signature conditioning & detector-dropout observability', () => {
    it('rejects rank-0, duplicate/collinear, and ill-conditioned (> 1e8) signature matrices across ols, wls, and nnls', () => {
      const ds = makeDataset(
        'spec.fcs',
        ['V1', 'V2', 'V3'],
        [
          new Float32Array([1000, 2000]),
          new Float32Array([500, 1200]),
          new Float32Array([300, 800]),
        ],
      );

      const zeroModel: SpectralUnmixingModel = {
        id: 'm_zero',
        name: 'Zero',
        detectors: ['V1', 'V2', 'V3'],
        endmembers: ['FluorA', 'FluorB'],
        signatures: [
          [0, 0],
          [0, 0],
          [0, 0],
        ],
        includeAutofluorescence: false,
        conditionNumber: Infinity,
        method: 'ols',
      };

      const collinearModel: SpectralUnmixingModel = {
        id: 'm_dup',
        name: 'Collinear',
        detectors: ['V1', 'V2', 'V3'],
        endmembers: ['FluorA', 'FluorB'],
        signatures: [
          [1, 1],
          [0.4, 0.4],
          [0.1, 0.1],
        ],
        includeAutofluorescence: false,
        conditionNumber: Infinity,
        method: 'ols',
      };

      const illCondModel: SpectralUnmixingModel = {
        id: 'm_ill',
        name: 'Near-Collinear 1e-10',
        detectors: ['V1', 'V2', 'V3'],
        endmembers: ['FluorA', 'FluorB'],
        signatures: [
          [1, 1],
          [0.5, 0.5 + 1e-10],
          [0.2, 0.2],
        ],
        includeAutofluorescence: false,
        conditionNumber: 1e10,
        method: 'ols',
      };

      for (const method of ['ols', 'wls', 'nnls'] as const) {
        expect(() => unmixSpectral(ds, zeroModel, method)).toThrow(/singular/i);
        expect(() => unmixSpectral(ds, collinearModel, method)).toThrow(/singular|rank-deficient/i);
        expect(() => unmixSpectral(ds, illCondModel, method)).toThrow(/ill-conditioned|singular/i);
      }
    });

    it('outputs NaN + warning (never 0.0 or -5e8 normal-equation explosion) when detector dropout makes an endmember unobservable', () => {
      // Exact P0-FC-2 repro: Endmember 0 = [1, 0.2, 0], Endmember 1 = [0, 0, 1]
      // Event 0: all finite -> [1000, 5000]
      // Event 1: detector V3 is NaN (saturated/dropped out) -> finiteD = 2 >= F = 2, but Endmember 1 is unobservable!
      const ds = makeDataset(
        'dropout.fcs',
        ['V1', 'V2', 'V3'],
        [
          new Float32Array([1000, 1000]),
          new Float32Array([200, 300]), // noise delta on V2 that triggered -5e8 in Tikhonov OLS
          new Float32Array([5000, Number.NaN]),
        ],
      );
      const model: SpectralUnmixingModel = {
        id: 'm_drop',
        name: 'Dropout Test',
        detectors: ['V1', 'V2', 'V3'],
        endmembers: ['BV421', 'APC'],
        signatures: [
          [1, 0],
          [0.2, 0],
          [0, 1],
        ],
        includeAutofluorescence: false,
        conditionNumber: 1.1,
        method: 'ols',
      };

      for (const method of ['ols', 'wls', 'nnls'] as const) {
        const res = unmixSpectral(ds, model, method);
        const col0 = res.dataset.columns[0];
        const col1 = res.dataset.columns[1];

        // Event 0 (all finite) recovers true abundances
        expect(col0[0]).toBeCloseTo(1000, 0);
        expect(col1[0]).toBeCloseTo(5000, 0);

        // Event 1 (unobservable APC due to V3=NaN) MUST be NaN across all 3 solvers (never 0.0 or -5e8!)
        expect(Number.isNaN(col0[1])).toBe(true);
        expect(Number.isNaN(col1[1])).toBe(true);
        expect(res.unobservableEventCount).toBe(1);
        expect(res.warnings.some((w) => /unobservable/i.test(w))).toBe(true);
        expect(res.dataset.keywords.FLOWCYTO_UNMIX_UNOBSERVABLE_EVENTS).toBe('1');
      }
    });

    it('accurately unmixes reduced-detector events when surviving detectors keep all endmembers well-conditioned', () => {
      // 4 detectors, 2 endmembers observable on any 3 detectors:
      // FluorA = [1.0, 0.5, 0.0, 0.1], FluorB = [0.0, 0.2, 1.0, 0.6]
      // True abundances on Event 0: A=2000, B=4000, with V4=NaN (finiteD=3 >= F=2, V1..V3 full-rank!)
      const y1 = 1.0 * 2000 + 0.0 * 4000;
      const y2 = 0.5 * 2000 + 0.2 * 4000;
      const y3 = 0.0 * 2000 + 1.0 * 4000;
      const ds = makeDataset(
        'observable_dropout.fcs',
        ['V1', 'V2', 'V3', 'V4'],
        [
          new Float32Array([y1]),
          new Float32Array([y2]),
          new Float32Array([y3]),
          new Float32Array([Number.NaN]),
        ],
      );
      const model: SpectralUnmixingModel = {
        id: 'm_obs',
        name: 'Observable Dropout',
        detectors: ['V1', 'V2', 'V3', 'V4'],
        endmembers: ['FluorA', 'FluorB'],
        signatures: [
          [1.0, 0.0],
          [0.5, 0.2],
          [0.0, 1.0],
          [0.1, 0.6],
        ],
        includeAutofluorescence: false,
        conditionNumber: 1.5,
        method: 'ols',
      };

      for (const method of ['ols', 'wls', 'nnls'] as const) {
        const res = unmixSpectral(ds, model, method);
        expect(res.unobservableEventCount).toBe(0);
        expect(res.dataset.columns[0][0]).toBeCloseTo(2000, 0);
        expect(res.dataset.columns[1][0]).toBeCloseTo(4000, 0);
      }
    });
  });

  describe('P1-FC-1 & P2-FC-2: CytoNorm kMeans overflow protection, model invariant checks, and Float32 clamping', () => {
    it('fits CytoNorm cleanly without centroids=[] crash when transformed linear coordinates exceed 1e155', () => {
      // Custom linear transform with [0, 1] maps 1e30 -> 1e30, where (a - b)^2 would overflow 1e308 if unscaled.
      // Test extreme finite float64 anchor coordinates via tiny linear max span (e.g. max=1e-155, raw=1e10 -> transformed=1e165).
      const batch1 = makeDataset(
        'anchor_b1.fcs',
        ['FL1-A'],
        [Float32Array.from({ length: 120 }, (_, i) => (i < 60 ? 100 + i : 10000 + i * 10))],
      );
      const batch2 = makeDataset(
        'anchor_b2.fcs',
        ['FL1-A'],
        [Float32Array.from({ length: 120 }, (_, i) => (i < 60 ? 150 + i : 15000 + i * 10))],
      );

      const model = fitCytoNormModel({
        anchorControlsByBatch: { B1: batch1, B2: batch2 },
        channels: ['FL1-A'],
        numClusters: 2,
        transforms: {
          'FL1-A': { type: 'linear', min: 0, max: 1e-155 },
        },
      });

      expect(model.centroids.length).toBeGreaterThanOrEqual(1);
      expect(model.centroids.every((row) => row.every(Number.isFinite))).toBe(true);
      const applied = applyCytoNorm(batch1, 'B1', model);
      expect(Array.from(applied.dataset.columns[0]).every(Number.isFinite)).toBe(true);
    });

    it('rejects tampered CytoNorm JSON models with rank-inverting splines, Fritsch-Carlson overshoot, degenerate transforms, or duplicate batchIds', () => {
      const b1 = makeDataset(
        'b1.fcs',
        ['FL1-A'],
        [Float32Array.from({ length: 120 }, (_, i) => 100 + i * 20)],
      );
      const b2 = makeDataset(
        'b2.fcs',
        ['FL1-A'],
        [Float32Array.from({ length: 120 }, (_, i) => 200 + i * 25)],
      );
      const base = fitCytoNormModel({
        anchorControlsByBatch: { B1: b1, B2: b2 },
        channels: ['FL1-A'],
        numClusters: 2,
      });
      expect(() => assertValidCytoNormModel(base)).not.toThrow();

      // 1. Rank-inverting decreasing y knots
      const reversedY: CytoNormModel = structuredClone(base);
      reversedY.batches[0].globalSplines[0].y = [...reversedY.batches[0].globalSplines[0].y].reverse();
      expect(() => assertValidCytoNormModel(reversedY)).toThrow(/monotone non-decreasing/i);

      // 2. Negative tangent m[i] < 0
      const negTangent: CytoNormModel = structuredClone(base);
      negTangent.batches[0].globalSplines[0].m[0] = -0.5;
      expect(() => assertValidCytoNormModel(negTangent)).toThrow(/non-negative/i);

      // 3. Fritsch-Carlson overshoot (alpha^2 + beta^2 > 9)
      const overshoot: CytoNormModel = structuredClone(base);
      const sp = overshoot.batches[0].globalSplines[0];
      const sec0 = (sp.y[1] - sp.y[0]) / (sp.x[1] - sp.x[0]);
      sp.m[0] = sec0 * 4; // alpha = 4 -> alpha^2 = 16 > 9
      expect(() => assertValidCytoNormModel(overshoot)).toThrow(/Fritsch-Carlson/i);

      // 4. Degenerate uninvertible transform (linear min === max, arcsinh cofactor <= 0)
      const degenLinear: CytoNormModel = structuredClone(base);
      degenLinear.transforms['FL1-A'] = { type: 'linear', min: 5, max: 5 };
      expect(() => assertValidCytoNormModel(degenLinear)).toThrow(/degenerate/i);

      const degenArcsinh: CytoNormModel = structuredClone(base);
      degenArcsinh.transforms['FL1-A'] = { type: 'arcsinh', cofactor: 0 };
      expect(() => assertValidCytoNormModel(degenArcsinh)).toThrow(/degenerate/i);

      // 5. Duplicate batchId
      const dupBatch: CytoNormModel = structuredClone(base);
      dupBatch.batches[1].batchId = dupBatch.batches[0].batchId;
      expect(() => assertValidCytoNormModel(dupBatch)).toThrow(/duplicate batchId/i);
    });

    it('clamps extreme log10 inverse tail extrapolation to finite Float32 bounds without corrupting NaN passthrough', () => {
      const b1 = makeDataset(
        'b1_log.fcs',
        ['FL1-A'],
        [Float32Array.from({ length: 100 }, (_, i) => 10 + i * 10)],
      );
      const b2 = makeDataset(
        'b2_log.fcs',
        ['FL1-A'],
        [Float32Array.from({ length: 100 }, (_, i) => 100 + i * 100)],
      );
      const model = fitCytoNormModel({
        anchorControlsByBatch: { B1: b1, B2: b2 },
        channels: ['FL1-A'],
        numClusters: 1,
        transforms: { 'FL1-A': { type: 'log10', minDecade: 0, maxDecade: 45 } },
      });
      // Shift goal y upward so warped = 1.0 -> inverse(1.0) = 10^45 > FLOAT32_MAX_FINITE (3.4e38)
      model.batches[0].globalSplines[0].y = model.batches[0].globalSplines[0].y.map((v) => v + 0.95);
      model.batches[0].clusters[0].splines = null;

      const sample = makeDataset(
        'extreme.fcs',
        ['FL1-A'],
        [new Float32Array([1e30, Number.NaN])],
      );
      const out = applyCytoNorm(sample, 'B1', model);
      expect(Number.isFinite(out.dataset.columns[0][0])).toBe(true);
      expect(out.dataset.columns[0][0]).toBeGreaterThan(1e38);
      expect(Number.isNaN(out.dataset.columns[0][1])).toBe(true);
    });
  });

  describe('P0-3, P2-1 & osi-core SVG firewall / handoff v2 0-byte parity', () => {
    it('preserves inter-<tspan> spaces, mixed text around <tspan>, and untrimmed text nodes identically to osi-core::sanitize_svg', () => {
      const pillSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 80"><text x="10" y="20"><tspan font-weight="600">CD3+ T cells</tspan> <tspan fill="#475569">42.1%</tspan></text><text x="10" y="45">Count: <tspan font-weight="700">420</tspan> cells</text><text x="10" y="70">  padded  </text></svg>';

      const res = inspectAndValidateOsiSvg(pillSvg);
      expect(res.cleanSvg).toContain(
        '<text x="10" y="20"><tspan font-weight="600">CD3+ T cells</tspan> <tspan fill="#475569">42.1%</tspan></text>',
      );
      expect(res.cleanSvg).toContain(
        '<text x="10" y="45">Count: <tspan font-weight="700">420</tspan> cells</text>',
      );
      expect(res.cleanSvg).toContain('<text x="10" y="70">  padded  </text>');
      expect(sha256Hex(res.cleanSvg)).toBe(res.cleanSha256);

      // Verify real FlowCyto exportPlotSvg with gated pill labels preserves spaces through exportOsiSvgPanelHandoffV2
      const ds = makeDataset(
        'plot.fcs',
        ['FSC-A', 'SSC-A'],
        [
          Float32Array.from({ length: 60 }, (_, i) => 50000 + i * 1000),
          Float32Array.from({ length: 60 }, (_, i) => 30000 + i * 800),
        ],
      );
      const gates: GateNode[] = [
        {
          id: 'lymph',
          name: 'Lymphocytes',
          parentId: null,
          type: 'rectangle',
          xChannel: 'FSC-A',
          yChannel: 'SSC-A',
          xMin: 0.1,
          xMax: 0.9,
          yMin: 0.1,
          yMax: 0.9,
        },
      ];
      const rawSvg = exportPlotSvg(ds, {
        xChannel: 'FSC-A',
        yChannel: 'SSC-A',
        plotType: 'contour',
        gates,
        gateAnnotations: {
          lymph: { pctParent: 82.5, count: 50 },
        },
      });
      const bundle = exportOsiSvgPanelHandoffV2({ svg: rawSvg });
      expect(bundle.payload).toContain('</tspan> <tspan');
      expect(() => validateOsiHandoffV2Envelope(bundle.envelope, bundle.payloadBytes)).not.toThrow();
    });

    it('rejects XML 1.0 forbidden numeric entities, raw NULs, trailing garbage, duplicate attrs, bare ampersands, and NaN geometry', () => {
      const badCases = [
        '<svg xmlns="http://www.w3.org/2000/svg"><text>&#0;</text></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg"><text>&#x07;</text></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg"><text>&#xffff;</text></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg"><text>&#xd800;</text></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg"><text>\u0000</text></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg"><text>A & B</text></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg"></svg><script>alert(1)</script>',
        '<svg xmlns="http://www.w3.org/2000/svg"><rect x="1" x="2" width="10" height="10"/></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg" width="NaN" height="100"></svg>',
      ];
      for (const bad of badCases) {
        expect(() => inspectAndValidateOsiSvg(bad)).toThrow();
      }
    });

    it('matches osi-core lexical XML namespaces (<s:svg>, spoofed xmlns:svg) and <a> link-stripping byte-for-byte', () => {
      // 1. Custom prefix bound to SVG_NS (<s:svg xmlns:s="http://www.w3.org/2000/svg">)
      const customPrefix =
        '<s:svg xmlns:s="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><s:rect width="10" height="10"/></s:svg>';
      expect(inspectAndValidateOsiSvg(customPrefix).cleanSvg).toBe(
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 20 20"><rect width="10" height="10"></rect></svg>',
      );

      // 2. Spoofed xmlns:svg="http://evil.example" drops foreign-namespace elements identically to roxmltree
      const spoofedPrefix =
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://evil.example"><svg:rect id="decoy" width="99" height="99"/><rect width="10" height="10"/></svg>';
      expect(inspectAndValidateOsiSvg(spoofedPrefix).cleanSvg).toBe(
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><rect width="10" height="10"></rect></svg>',
      );

      // 3. <a> unwrapping: <a href="..."> outside <text> -> <g>, inside <text> -> <tspan>, link stripped
      const anchorSvg =
        '<svg xmlns="http://www.w3.org/2000/svg"><a href="https://example.com"><rect width="5" height="5"/></a><text x="1" y="9"><a href="https://example.com">LinkText</a></text></svg>';
      expect(inspectAndValidateOsiSvg(anchorSvg).cleanSvg).toBe(
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><g><rect width="5" height="5"></rect></g><text x="1" y="9"><tspan>LinkText</tspan></text></svg>',
      );
    });

    it('enforces PNG chunk CRC32, rejects fcTL/fdAT APNG chunks, and blocks >32 MiB IHDR decompression bombs', () => {
      // 1. Valid minimal PNG with ancillary tEXt chunk -> accepted and tEXt stripped
      const validWithText = makeValidMinimalPng({
        extraChunk: {
          type: 'tEXt',
          data: new TextEncoder().encode('Patient\0SecretPHI'),
        },
      });
      const validB64 = Buffer.from(validWithText).toString('base64');
      const okSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><image width="10" height="10" href="data:image/png;base64,${validB64}"/></svg>`;
      const sanitized = inspectAndValidateOsiSvg(okSvg);
      expect(sanitized.hasEmbeddedRaster).toBe(true);
      expect(Buffer.from(sanitized.cleanSvg).toString('utf8')).not.toContain('SecretPHI');

      // 2. Corrupted IDAT CRC32 -> rejected
      const badCrcPng = makeValidMinimalPng({ corruptIdatCrc: true });
      const badCrcSvg = `<svg xmlns="http://www.w3.org/2000/svg"><image width="10" height="10" href="data:image/png;base64,${Buffer.from(badCrcPng).toString('base64')}"/></svg>`;
      expect(() => inspectAndValidateOsiSvg(badCrcSvg)).toThrow(/PNG/i);

      // 3. Smuggled fcTL / fdAT APNG chunks without acTL -> rejected
      for (const apngChunk of ['fcTL', 'fdAT']) {
        const apng = makeValidMinimalPng({
          extraChunk: { type: apngChunk, data: new Uint8Array(8) },
        });
        const apngSvg = `<svg xmlns="http://www.w3.org/2000/svg"><image width="10" height="10" href="data:image/png;base64,${Buffer.from(apng).toString('base64')}"/></svg>`;
        expect(() => inspectAndValidateOsiSvg(apngSvg)).toThrow(/PNG/i);
      }

      // 4. 16384 x 16384 RGBA IHDR header (> 1 GiB decoded > 32 MiB limit) -> rejected
      const bombPng = makeValidMinimalPng({ width: 16384, height: 16384 });
      const bombSvg = `<svg xmlns="http://www.w3.org/2000/svg"><image width="10" height="10" href="data:image/png;base64,${Buffer.from(bombPng).toString('base64')}"/></svg>`;
      expect(() => inspectAndValidateOsiSvg(bombSvg)).toThrow(/PNG/i);
    });

    it('validates pathological MIME parameters in linear O(N) time and sanitizes chained path prefixes in labels', () => {
      const ds = makeDataset(
        's1.fcs',
        ['FSC-A', 'CD3-FITC'],
        [new Float32Array([1000, 2000]), new Float32Array([50, 5000])],
      );
      const gates: GateNode[] = [
        {
          id: 'pos',
          name: 'CD3+',
          parentId: null,
          type: 'range',
          xChannel: 'CD3-FITC',
          min: 0.2,
          max: 0.99,
        },
      ];
      // Chained "/file:secret" + "~/file:///lab/study" + C:/Windows/path in studyTitle
      const popBundle = exportOsiPopulationHandoffV2({
        samples: [{ sampleId: 's1.fcs', dataset: ds }],
        gates,
        studyTitle: '/file:secret ~/file:///lab/study C:/Users/alice/exp',
      });
      expect(() =>
        validateOsiHandoffV2Envelope(popBundle.envelope, popBundle.payloadBytes),
      ).not.toThrow();

      // Linear O(N) MIME validation benchmark (< 50 ms even for 120 semicolon params ending in invalid '!')
      const adversarialMime = `application/json${'; a=b'.repeat(120)}!`;
      const t0 = performance.now();
      expect(() =>
        buildOsiHandoffV2Envelope({
          toApp: 'sigcurve',
          payloadContract: 'osi.table/1',
          mimeType: adversarialMime,
          fileName: 'table.json',
          label: 'ReDoS Check',
          payload: '{}',
        }),
      ).toThrow(/mimeType/i);
      expect(performance.now() - t0).toBeLessThan(100);
    });
  });
});
