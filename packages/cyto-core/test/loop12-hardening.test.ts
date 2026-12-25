import { describe, expect, it } from 'vitest';
import {
  applyCytoNorm,
  exportOsiPopulationHandoffV2,
  exportOsiSvgPanelHandoffV2,
  fitCytoNormModel,
  inspectAndValidateOsiSvg,
  parseFcs,
  parseXml,
  unmixSpectral,
  writeFcs,
  type FcsDataset,
  type GateNode,
  type SpectralUnmixingModel,
} from '../src/index.js';

function makeDataset(
  name: string,
  channelNames: string[],
  columns: Float32Array[],
  opts?: {
    dataType?: 'F' | 'D' | 'I';
    stains?: string[];
    range?: number;
  },
): FcsDataset {
  const eventCount = columns[0]?.length ?? 0;
  const range = opts?.range ?? 262144;
  const keywords: Record<string, string> = {
    $FIL: name,
    $DATATYPE: opts?.dataType ?? 'F',
    $MODE: 'L',
    $PAR: String(channelNames.length),
    $TOT: String(eventCount),
    $BYTEORD: '1,2,3,4',
  };
  const channels = channelNames.map((ch, idx) => {
    const stain = opts?.stains?.[idx] ?? ch;
    keywords[`$P${idx + 1}N`] = ch;
    keywords[`$P${idx + 1}S`] = stain;
    keywords[`$P${idx + 1}R`] = String(range);
    keywords[`$P${idx + 1}B`] = opts?.dataType === 'I' ? '16' : '32';
    return {
      index: idx + 1,
      name: ch,
      stain,
      label: stain,
      range,
      bits: opts?.dataType === 'I' ? 16 : 32,
      amplification: [0, 0] as [number, number],
      gain: 1,
      isScatterOrTime: false,
    };
  });
  return {
    version: 'FCS3.1',
    sampleName: name,
    eventCount,
    channels,
    columns,
    keywords,
    dataType: opts?.dataType ?? 'F',
    byteOrder: 'LE',
    delimiter: '/',
    modality: 'fluorescence',
  };
}

describe('Loop 12 FlowCyto hardening regressions (P0-FC-1, P1-FC-1..3, P2-FC-1, Loop 13 P0-1/P1-3/P2-1)', () => {
  it('P0-FC-1: nearestCentroid never overflows diff*diff on >1.34e154 linear scales in fitCytoNormModel and applyCytoNorm', () => {
    const makeBimodal = (name: string) => {
      const col = new Float32Array(200);
      for (let i = 0; i < 100; i++) {
        col[i] = 1e35 + (i - 50) * 5e32;
      }
      for (let i = 0; i < 100; i++) {
        col[100 + i] = 5e35 + (i - 50) * 5e32;
      }
      return makeDataset(name, ['FL1-A'], [col]);
    };

    const b1 = makeBimodal('batch1.fcs');
    const b2 = makeBimodal('batch2.fcs');
    // Linear transform with max=1e-120 maps 1e35 -> 1e155 and 5e35 -> 5e155 (> sqrt(MAX_VALUE) ~ 1.34e154!)
    const model = fitCytoNormModel({
      anchorControlsByBatch: { b1, b2 },
      channels: ['FL1-A'],
      numClusters: 2,
      transforms: { 'FL1-A': { type: 'linear', min: 0, max: 1e-120 } },
    });

    // Every cluster must get exact [100, 100] anchor events (NOT [146, 54] from Infinity overflow!)
    expect(model.batches[0].clusters.map((c) => c.anchorEvents)).toEqual([100, 100]);
    expect(model.batches[1].clusters.map((c) => c.anchorEvents)).toEqual([100, 100]);

    const applied = applyCytoNorm(b1, 'b1', model);
    expect(applied.clusterAssignments.length).toBe(200);
    const c0Count = applied.clusterAssignments.filter((c) => c === 0).length;
    const c1Count = applied.clusterAssignments.filter((c) => c === 1).length;
    expect(c0Count).toBe(100);
    expect(c1Count).toBe(100);
  });

  it('P1-FC-1: buildMonotoneSpline enforces zero tangents on tied large-magnitude goal quantiles so applyCytoNorm never rejects fitted models', () => {
    // Repro: b1 = [0, 1, 10] (40%/40%/20%), b2 = [1e17, 2e17] (80%/20%) under linear [0, 1]
    const col1 = new Float32Array(100);
    for (let i = 0; i < 40; i++) col1[i] = 0;
    for (let i = 40; i < 80; i++) col1[i] = 1;
    for (let i = 80; i < 100; i++) col1[i] = 10;

    const col2 = new Float32Array(100);
    for (let i = 0; i < 80; i++) col2[i] = 1e17;
    for (let i = 80; i < 100; i++) col2[i] = 2e17;

    const b1 = makeDataset('b1_tied.fcs', ['FL1-A'], [col1]);
    const b2 = makeDataset('b2_tied.fcs', ['FL1-A'], [col2]);

    const model = fitCytoNormModel({
      anchorControlsByBatch: { b1, b2 },
      channels: ['FL1-A'],
      numClusters: 1,
      transforms: { 'FL1-A': { type: 'linear', min: 0, max: 1 } },
    });

    const spline = model.batches[0].globalSplines[0];
    expect(spline.m.every((v) => Number.isFinite(v) && v >= 0)).toBe(true);
    expect(() => applyCytoNorm(b1, 'b1', model)).not.toThrow();
    expect(() => applyCytoNorm(b2, 'b2', model)).not.toThrow();
  });

  it('P1-FC-2: unmixSpectral promotes $DATATYPE=I to F and writeFcs honors FLOWCYTO_UNMIXED to preserve negative and fractional abundances', () => {
    const dsInt = makeDataset(
      'int_spectral.fcs',
      ['V1', 'V2'],
      [new Float32Array([100, 100, 200]), new Float32Array([100, 200, 150])],
      { dataType: 'I', range: 65535 },
    );
    const model: SpectralUnmixingModel = {
      id: 'm_int',
      name: 'Int Model',
      detectors: ['V1', 'V2'],
      endmembers: ['F1', 'F2'],
      signatures: [
        [1, 0.9],
        [0.1, 1],
      ],
      includeAutofluorescence: false,
      conditionNumber: 2,
      method: 'ols',
    };

    const res = unmixSpectral(dsInt, model, 'ols');
    expect(res.dataset.dataType).toBe('F');
    const origF1 = Array.from(res.dataset.columns[0]);
    expect(origF1[1]).toBeLessThan(-10); // negative OLS unmixed value

    const roundtrip = parseFcs(writeFcs(res.dataset));
    expect(roundtrip.dataType).toBe('F');
    expect(roundtrip.columns[0][1]).toBeCloseTo(origF1[1], 3);
    expect(roundtrip.columns[0][2]).toBeCloseTo(origF1[2], 3);

    // Even if dataset.dataType is manually left 'I' with FLOWCYTO_UNMIXED='true', writeFcs promotes to 'F'
    const manualInt: FcsDataset = { ...res.dataset, dataType: 'I' };
    const rt2 = parseFcs(writeFcs(manualInt));
    expect(rt2.dataType).toBe('F');
    expect(rt2.columns[0][1]).toBeCloseTo(origF1[1], 3);
  });

  it('P1-FC-3: unmixSpectral rejects duplicate detector aliases, counts finiteD < F dropouts, and handles 1e200 extreme-scale signatures', () => {
    // 1. Duplicate detector alias resolving to same column
    const dsAlias = makeDataset(
      'alias.fcs',
      ['FL1-A', 'FL2-A'],
      [new Float32Array([1000]), new Float32Array([500])],
      { stains: ['FITC', 'PE'] },
    );
    const aliasModel: SpectralUnmixingModel = {
      id: 'm_alias',
      name: 'Alias',
      detectors: ['FL1-A', 'FITC'],
      endmembers: ['E1', 'E2'],
      signatures: [
        [1, 0],
        [0, 1],
      ],
      includeAutofluorescence: false,
      conditionNumber: 1,
      method: 'ols',
    };
    expect(() => unmixSpectral(dsAlias, aliasModel, 'ols')).toThrow(/duplicate dataset columns/i);

    // 2. Partial non-finite dropout with 0 < finiteD < F increments unobservableEventCount across OLS, WLS, NNLS
    const dsDrop = makeDataset(
      'drop.fcs',
      ['V1', 'V2'],
      [new Float32Array([1000, 1000]), new Float32Array([2000, Number.NaN])],
    );
    const diagModel: SpectralUnmixingModel = {
      id: 'm_diag',
      name: 'Diag',
      detectors: ['V1', 'V2'],
      endmembers: ['E1', 'E2'],
      signatures: [
        [1, 0],
        [0, 1],
      ],
      includeAutofluorescence: false,
      conditionNumber: 1,
      method: 'ols',
    };
    for (const method of ['ols', 'wls', 'nnls'] as const) {
      const r = unmixSpectral(dsDrop, diagModel, method);
      expect(r.unobservableEventCount).toBe(1);
      expect(Number.isNaN(r.dataset.columns[0][1])).toBe(true);
      expect(r.warnings.some((w) => /unobservable/i.test(w))).toBe(true);
    }

    // 3. Extreme-scale well-conditioned signature matrix [[1e200, 0], [0, 1e200]] succeeds across OLS, WLS, NNLS
    const dsScale = makeDataset(
      'scale.fcs',
      ['V1', 'V2'],
      [new Float32Array([2e20]), new Float32Array([4e20])],
    );
    const hugeModel: SpectralUnmixingModel = {
      id: 'm_huge',
      name: 'Huge Scale',
      detectors: ['V1', 'V2'],
      endmembers: ['E1', 'E2'],
      signatures: [
        [1e200, 0],
        [0, 1e200],
      ],
      includeAutofluorescence: false,
      conditionNumber: 1,
      method: 'ols',
    };
    for (const method of ['ols', 'wls', 'nnls'] as const) {
      const r = unmixSpectral(dsScale, hugeModel, method);
      expect(r.conditionNumber).toBeCloseTo(1, 6);
      expect(Number.isFinite(r.dataset.columns[0][0])).toBe(true);
    }
  });

  it('P2-FC-1: strictXml10 rejects forbidden "--" inside pre-root XML comments', () => {
    const badSvg =
      '<!-- bad -- comment --><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="5" height="5"/></svg>';
    expect(() => parseXml(badSvg, { strictXml10: true })).toThrow(/--/);
    expect(() => inspectAndValidateOsiSvg(badSvg)).toThrow();
  });

  it('Loop 13 P0-1, P1-3 & P2-1: excludes qcPassed=false samples in design.v1, preserves rare <0.00005% precision, and meets 7pt/300DPI OSI SVG press floors', () => {
    // 1. Rare-event precision (0.00004%) + qcPassed=false exclusion
    const dsRare = makeDataset(
      'D1_Ctrl.fcs',
      ['FSC-A', 'SSC-A'],
      [new Float32Array([1000, 2000]), new Float32Array([1000, 2000])],
    );
    const dsFail = makeDataset(
      'D2_Ctrl_QCFAIL.fcs',
      ['FSC-A', 'SSC-A'],
      [new Float32Array([1000, 2000]), new Float32Array([1000, 2000])],
    );
    const rarePopBundle = exportOsiPopulationHandoffV2({
      samples: [
        {
          sampleId: 'D1_Ctrl',
          sampleName: 'D1_Ctrl.fcs',
          unitId: 'Donor1',
          condition: 'Control',
          qcPassed: true,
          dataset: dsRare,
          stats: [
            {
              gateId: 'mrd',
              gateName: 'MRD Rare',
              parentId: null,
              count: 4,
              parentCount: 10_000_000,
              totalCount: 10_000_000,
              pctParent: 0.00004,
              pctTotal: 0.00004,
              estimable: true,
              channels: {
                'FSC-A': { mean: 1234.56789, gMFI: 1200.12345, median: 1210.98765, sd: 10, rSD: 9, cv: 1, rCV: 1 },
              },
            },
          ],
        },
        {
          sampleId: 'D2_Ctrl_QCFAIL',
          sampleName: 'D2_Ctrl_QCFAIL.fcs',
          unitId: 'Donor2',
          condition: 'Control',
          qcPassed: false,
          dataset: dsFail,
          stats: [
            {
              gateId: 'mrd',
              gateName: 'MRD Rare',
              parentId: null,
              count: 999,
              parentCount: 1000,
              totalCount: 1000,
              pctParent: 99.9,
              pctTotal: 99.9,
              estimable: true,
              channels: {
                'FSC-A': { mean: 99999, gMFI: 99999, median: 99999, sd: 10, rSD: 9, cv: 1, rCV: 1 },
              },
            },
          ],
        },
      ],
    });

    // Rare <0.00005% frequency preserved verbatim (never truncated to 0!)
    expect(rarePopBundle.payload.rows[0].pctParent).toBe(0.00004);
    expect(rarePopBundle.payload.sigcurveTables[0].columns[0].values[0]).toBe(0.00004);
    // qcPassed=false sample marked role: 'excluded' with exclusionReason: 'qc_failed' in design.v1
    expect(rarePopBundle.payload.design.samples[1].role).toBe('excluded');
    expect(rarePopBundle.payload.design.samples[1].exclusionReason).toBe('qc_failed');

    // 2. Press-ready OSI SVG panel: >= 7 pt rendered font floor at 85 mm AND >= 300 DPI embedded density PNG
    const n = 400;
    const xCol = new Float32Array(n);
    const yCol = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      xCol[i] = 40_000 + (i % 20) * 5000;
      yCol[i] = 40_000 + Math.floor(i / 20) * 5000;
    }
    const dsPlot = makeDataset('PressPanel.fcs', ['FSC-A', 'SSC-A'], [xCol, yCol]);
    const gate: GateNode = {
      id: 'g1',
      name: 'Lymphocytes',
      parentId: null,
      type: 'rectangle',
      xChannel: 'FSC-A',
      yChannel: 'SSC-A',
      xMin: 0.2,
      xMax: 0.8,
      yMin: 0.2,
      yMax: 0.8,
    };

    const panelBundle = exportOsiSvgPanelHandoffV2({
      dataset: dsPlot,
      plot: {
        xChannel: 'FSC-A',
        yChannel: 'SSC-A',
        plotType: 'density',
        gates: [gate],
        gateAnnotations: { g1: { pctParent: 62.5 } },
      },
    });
    expect(panelBundle.envelope.payloadContract).toBe('osi.panel.svg-raster/1');
    const svg = panelBundle.payload;
    expect(svg).toContain('width="85.0mm"');

    // Check every font-size renders >= 7.0 pt at 85 mm width (viewBox width 520 -> ptPerUu = 0.46336)
    const ptPerUu = ((85 * 72) / 25.4) / 520;
    const fontMatches = [...svg.matchAll(/font-size="([0-9.]+)"/g)];
    expect(fontMatches.length).toBeGreaterThan(0);
    for (const m of fontMatches) {
      const renderedPt = Number(m[1]) * ptPerUu;
      expect(renderedPt).toBeGreaterThanOrEqual(7.0);
    }

    // Check embedded PNG IHDR width >= 1004 px (>= 300 DPI at 85 mm!)
    const imgMatch = /data:image\/png;base64,([A-Za-z0-9+/=]+)/.exec(svg);
    expect(imgMatch).not.toBeNull();
    const pngBytes = Buffer.from(imgMatch![1], 'base64');
    const pngW = pngBytes.readUInt32BE(16);
    const pngH = pngBytes.readUInt32BE(20);
    expect(pngW).toBeGreaterThanOrEqual(1004);
    expect(pngH).toBeGreaterThanOrEqual(1004);
  });
});
