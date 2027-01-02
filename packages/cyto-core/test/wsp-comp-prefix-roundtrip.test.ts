import { describe, expect, it } from 'vitest';
import {
  applyCompensation,
  buildCompensationMatrix,
  evaluateGateDag,
  forwardTransformValue,
  parseWsp,
  writeWsp,
  type FcsDataset,
  type GateNode,
  type SpilloverMatrixData,
  type TransformSpec,
} from '../src/index.js';

function makeSyntheticCompDataset(): {
  rawDs: FcsDataset;
  compDs: FcsDataset;
  spillover: SpilloverMatrixData;
} {
  const nPerPop = 1500;
  const n = nPerPop * 2;
  const spillover: SpilloverMatrixData = {
    channels: ['FITC-A', 'PE-A', 'APC-A'],
    matrix: [
      [1, 0.5, 0],
      [0, 1, 0.4],
      [0, 0, 1],
    ],
    sourceKeyword: '$SPILLOVER',
  };

  const fsc = new Float32Array(n);
  const ssc = new Float32Array(n);
  const fitc = new Float32Array(n);
  const pe = new Float32Array(n);
  const apc = new Float32Array(n);

  // Deterministic pseudo-random jitter in [-1, 1]
  const jitter = (idx: number, salt: number): number => {
    const x = Math.sin((idx + 1) * 12.9898 + salt * 78.233) * 43758.5453;
    return (x - Math.floor(x)) * 2 - 1;
  };

  // Population A (indices 0..1499): CD4+ target cleanly separated ONLY after compensation
  // Compensated: FITC ~ 40,000, PE ~ 2,000, APC ~ 15,000
  // Uncompensated: FITC ~ 40,000, PE ~ 22,000 (due to 0.5*FITC spillover), APC ~ 15,800
  for (let i = 0; i < nPerPop; i++) {
    const fComp = 40_000 + 2_000 * jitter(i, 1);
    const pComp = 2_000 + 200 * jitter(i, 2);
    const aComp = 15_000 + 1_000 * jitter(i, 3);
    fsc[i] = 120_000 + 5_000 * jitter(i, 4);
    ssc[i] = 60_000 + 3_000 * jitter(i, 5);
    fitc[i] = fComp;
    pe[i] = 0.5 * fComp + pComp;
    apc[i] = 0.4 * pComp + aComp;
  }

  // Population B (indices 1500..2999): PE-bright background
  // Compensated: FITC ~ 1,000, PE ~ 50,000, APC ~ 500
  // Uncompensated: FITC ~ 1,000, PE ~ 50,500, APC ~ 20,500 (due to 0.4*PE spillover)
  for (let i = nPerPop; i < n; i++) {
    const fComp = 1_000 + 100 * jitter(i, 6);
    const pComp = 50_000 + 2_000 * jitter(i, 7);
    const aComp = 500 + 100 * jitter(i, 8);
    fsc[i] = 130_000 + 5_000 * jitter(i, 9);
    ssc[i] = 70_000 + 3_000 * jitter(i, 10);
    fitc[i] = fComp;
    pe[i] = 0.5 * fComp + pComp;
    apc[i] = 0.4 * pComp + aComp;
  }

  const rawDs: FcsDataset = {
    version: 'FCS3.1',
    sampleName: 'CompPrefixSynthetic.fcs',
    modality: 'conventional',
    eventCount: n,
    byteOrder: 'LE',
    dataType: 'F',
    delimiter: '/',
    channels: [
      { index: 1, name: 'FSC-A', stain: '', label: 'FSC-A', range: 262144, bits: 32, amplification: [0, 0], gain: 1, isScatterOrTime: true },
      { index: 2, name: 'SSC-A', stain: '', label: 'SSC-A', range: 262144, bits: 32, amplification: [0, 0], gain: 1, isScatterOrTime: true },
      { index: 3, name: 'FITC-A', stain: 'CD3', label: 'CD3 (FITC-A)', range: 262144, bits: 32, amplification: [0, 0], gain: 1, isScatterOrTime: false },
      { index: 4, name: 'PE-A', stain: 'CD4', label: 'CD4 (PE-A)', range: 262144, bits: 32, amplification: [0, 0], gain: 1, isScatterOrTime: false },
      { index: 5, name: 'APC-A', stain: 'CD45', label: 'CD45 (APC-A)', range: 262144, bits: 32, amplification: [0, 0], gain: 1, isScatterOrTime: false },
    ],
    columns: [fsc, ssc, fitc, pe, apc],
    keywords: { $FIL: 'CompPrefixSynthetic.fcs', $TOT: String(n) },
    spillover,
  };

  const compDs = applyCompensation(rawDs, spillover);
  return { rawDs, compDs, spillover };
}

describe('FlowJo .wsp Comp- channel prefix writer round-trip', () => {
  it('emits Comp- prefixes on compensated fluorescence gates/transforms across all gate geometries and preserves exact 0-drift counts through writeWsp -> parseWsp', () => {
    const { rawDs, compDs, spillover } = makeSyntheticCompDataset();
    const logicleTx: TransformSpec = { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 };
    const linearTx: TransformSpec = { type: 'linear', min: 0, max: 262144 };
    const transforms: Record<string, TransformSpec> = {
      'FSC-A': linearTx,
      'SSC-A': linearTx,
      'FITC-A': logicleTx,
      'PE-A': logicleTx,
      'APC-A': logicleTx,
    };

    const ellCx = forwardTransformValue(40_000, logicleTx);
    const ellCy = forwardTransformValue(2_000, logicleTx);

    const gates: GateNode[] = [
      // Scatter gate: no spillover channels, stays bare FSC-A / SSC-A
      {
        id: 'g_scatter',
        name: 'Cells',
        parentId: null,
        type: 'polygon',
        xChannel: 'FSC-A',
        yChannel: 'SSC-A',
        vertices: [
          [80_000, 30_000],
          [170_000, 30_000],
          [170_000, 100_000],
          [80_000, 100_000],
        ],
        coordinateSpace: 'raw',
      },
      // Native fluorescence RectangleGate (no compensationRef) + 3rd extraDimension
      {
        id: 'g_cd4_rect',
        name: 'CD4+ Rect',
        parentId: 'g_scatter',
        type: 'rectangle',
        xChannel: 'FITC-A',
        yChannel: 'PE-A',
        xMin: 25_000,
        xMax: 55_000,
        yMin: 0,
        yMax: 5_000,
        extraDimensions: [{ channel: 'APC-A', min: 10_000, max: 20_000 }],
        coordinateSpace: 'raw',
      },
      // Native fluorescence PolygonGate (no compensationRef)
      {
        id: 'g_cd4_poly',
        name: 'CD4+ Poly',
        parentId: 'g_scatter',
        type: 'polygon',
        xChannel: 'FITC-A',
        yChannel: 'PE-A',
        vertices: [
          [25_000, 0],
          [55_000, 0],
          [55_000, 5_000],
          [25_000, 5_000],
        ],
        coordinateSpace: 'raw',
      },
      // Native fluorescence EllipseGate in display space (FlowJo 256-bin foci/edge path)
      {
        id: 'g_cd4_ellipse',
        name: 'CD4+ Ellipse',
        parentId: 'g_scatter',
        type: 'ellipse',
        xChannel: 'FITC-A',
        yChannel: 'PE-A',
        cx: ellCx,
        cy: ellCy,
        rx: 0.08,
        ry: 0.08,
        angleRad: 0.15,
        coordinateSpace: 'display',
      },
      // Native fluorescence RangeGate (no compensationRef)
      {
        id: 'g_cd4_range',
        name: 'PE-low Range',
        parentId: 'g_scatter',
        type: 'range',
        xChannel: 'PE-A',
        min: 0,
        max: 5_000,
        coordinateSpace: 'raw',
      },
      // Native fluorescence QuadrantGate (no compensationRef)
      {
        id: 'g_apc_quad',
        name: 'APC+ PE- Q1',
        parentId: 'g_scatter',
        type: 'quadrant',
        xChannel: 'PE-A',
        yChannel: 'APC-A',
        cx: 10_000,
        cy: 10_000,
        region: 'Q1',
        coordinateSpace: 'raw',
      },
      // Explicitly uncompensated fluorescence gate: MUST keep bare PE-A and evaluate on rawDs
      {
        id: 'g_uncomp_pe',
        name: 'Raw Spillover PE',
        parentId: 'g_scatter',
        type: 'range',
        xChannel: 'PE-A',
        min: 18_000,
        max: 26_000,
        compensationRef: 'uncompensated',
        coordinateSpace: 'raw',
      },
      // Already Comp-prefixed fluorescence gate: MUST NOT become Comp-Comp-PE-A
      {
        id: 'g_already_prefixed',
        name: 'Already Prefixed PE-low',
        parentId: 'g_scatter',
        type: 'range',
        xChannel: 'Comp-PE-A',
        min: 0,
        max: 5_000,
        coordinateSpace: 'raw',
      },
      // Mixed per-dimension compensation gate: compensated X (FITC-A) + uncompensated Y (PE-A)
      {
        id: 'g_mixed_dims',
        name: 'Comp FITC x Raw PE',
        parentId: 'g_scatter',
        type: 'rectangle',
        xChannel: 'FITC-A',
        yChannel: 'PE-A',
        xMin: 25_000,
        xMax: 55_000,
        yMin: 18_000,
        yMax: 26_000,
        xCompensationRef: 'legacy_mat_id',
        yCompensationRef: 'uncompensated',
        coordinateSpace: 'raw',
      },
    ];

    // Confirm raw vs compensated separation on the synthetic dataset before export
    const uncompCheck = evaluateGateDag(rawDs, gates, { transforms, uncompensatedDataset: rawDs });
    expect(uncompCheck.counts.get('g_cd4_rect')).toBe(0);
    expect(uncompCheck.counts.get('g_cd4_poly')).toBe(0);
    expect(uncompCheck.counts.get('g_cd4_ellipse')).toBe(0);
    expect(uncompCheck.counts.get('g_cd4_range')).toBe(0);
    expect(uncompCheck.counts.get('g_apc_quad')).toBe(0);

    const preCompMatrix = buildCompensationMatrix(spillover, 'legacy_mat_id', 'PreMatrix');
    const beforeEval = evaluateGateDag(compDs, gates, {
      transforms,
      uncompensatedDataset: rawDs,
      compensationMatrices: [preCompMatrix],
    });
    expect(beforeEval.counts.get('g_scatter')).toBe(3000);
    expect(beforeEval.counts.get('g_cd4_rect')).toBe(1500);
    expect(beforeEval.counts.get('g_cd4_poly')).toBe(1500);
    expect(beforeEval.counts.get('g_cd4_ellipse')).toBe(1500);
    expect(beforeEval.counts.get('g_cd4_range')).toBe(1500);
    expect(beforeEval.counts.get('g_apc_quad')).toBe(1500);
    expect(beforeEval.counts.get('g_uncomp_pe')).toBe(1500);
    expect(beforeEval.counts.get('g_already_prefixed')).toBe(1500);
    expect(beforeEval.counts.get('g_mixed_dims')).toBe(1500);

    // Export to FlowJo .wsp
    const wspXml = writeWsp({
      samples: [
        {
          sampleId: '1',
          name: rawDs.sampleName,
          gates,
          spillover,
          transforms,
        },
      ],
    });

    // Verify XML dimension & transform prefixes
    expect(wspXml).not.toContain('Comp-Comp-');
    expect(wspXml).toContain('<data-type:fcs-dimension data-type:name="Comp-FITC-A"/>');
    expect(wspXml).toContain('<data-type:fcs-dimension data-type:name="Comp-PE-A"/>');
    expect(wspXml).toContain('<data-type:fcs-dimension data-type:name="Comp-APC-A"/>');
    expect(wspXml).toContain('<data-type:fcs-dimension data-type:name="FSC-A"/>');
    expect(wspXml).toContain('<data-type:fcs-dimension data-type:name="SSC-A"/>');
    expect(wspXml).not.toContain('Comp-FSC-A');
    expect(wspXml).not.toContain('Comp-SSC-A');
    expect(wspXml).toContain('<data-type:parameter data-type:name="Comp-FITC-A"/>');
    expect(wspXml).toContain('<data-type:parameter data-type:name="Comp-PE-A"/>');
    expect(wspXml).toContain('<data-type:parameter data-type:name="Comp-APC-A"/>');

    // Explicitly uncompensated gate keeps bare PE-A (never Comp-PE-A)
    const uncompStart = wspXml.indexOf('<gating:RectangleGate gating:id="g_uncomp_pe"');
    const uncompEnd = wspXml.indexOf('</gating:RectangleGate>', uncompStart);
    const uncompGateBlock = wspXml.slice(uncompStart, uncompEnd);
    expect(uncompGateBlock).toContain('<data-type:fcs-dimension data-type:name="PE-A"/>');
    expect(uncompGateBlock).not.toContain('Comp-PE-A');

    // Re-parse with parseWsp and evaluate against rawDs + parsed spillover matrix
    const parsed = parseWsp(wspXml);
    expect(parsed.samples).toHaveLength(1);
    expect(parsed.gates).toHaveLength(gates.length);
    expect(parsed.spilloverMatrices).toHaveLength(1);

    const uncompParsedGate = parsed.gates.find((g) => g.id === 'g_uncomp_pe')!;
    expect(uncompParsedGate.compensationRef).toBe('uncompensated');

    const mixedParsedGate = parsed.gates.find((g) => g.id === 'g_mixed_dims')!;
    expect(mixedParsedGate.type === 'rectangle' && mixedParsedGate.xCompensationRef).toBe('comp_1');
    expect(mixedParsedGate.type === 'rectangle' && mixedParsedGate.yCompensationRef).toBe('uncompensated');

    for (const id of ['g_cd4_rect', 'g_cd4_poly', 'g_cd4_ellipse', 'g_cd4_range', 'g_apc_quad', 'g_already_prefixed']) {
      const g = parsed.gates.find((node) => node.id === id)!;
      expect(g.compensationRef).toBe('comp_1');
    }

    const parsedCompMatrices = parsed.spilloverMatrices.map((m) =>
      buildCompensationMatrix(m.spillover, m.id, m.name),
    );
    const afterEval = evaluateGateDag(compDs, parsed.gates, {
      transforms: parsed.transforms,
      uncompensatedDataset: rawDs,
      compensationMatrices: parsedCompMatrices,
    });

    // Exact 0-event drift across ALL 9 gates
    for (const g of gates) {
      expect(afterEval.counts.get(g.id)).toBe(beforeEval.counts.get(g.id));
    }
  });
});
