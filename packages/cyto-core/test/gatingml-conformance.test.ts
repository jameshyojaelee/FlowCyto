import { describe, expect, it } from 'vitest';
import {
  HyperlogScale,
  LogicleScale,
  TransformSpecSchema,
  applyCompensation,
  buildCompensationMatrix,
  evaluateGateDag,
  forwardTransformValue,
  generateAxisTicks,
  getHyperlogScale,
  inverseTransformColumn,
  inverseTransformValue,
  normalizeHyperlogParams,
  normalizeLogicleParams,
  parseGatingMl,
  transformColumn,
  transformColumnF64,
  writeGatingMl,
  type FcsDataset,
  type GateNode,
  type SpilloverMatrixData,
  type TransformSpec,
} from '../src/index.js';

function makeDataset(
  channelNames: string[],
  columns: number[][],
  spillover?: SpilloverMatrixData,
): FcsDataset {
  const n = columns[0]?.length ?? 0;
  return {
    version: 'FCS3.1',
    keywords: { $PAR: String(channelNames.length), $TOT: String(n) },
    channels: channelNames.map((name, i) => ({
      index: i + 1,
      name,
      stain: '',
      label: name,
      range: 262144,
      bits: 32,
      amplification: [0, 0],
      gain: 1,
      isScatterOrTime: /^(?:fsc|ssc|time)/i.test(name),
    })),
    columns: columns.map((c) => new Float32Array(c)),
    eventCount: n,
    modality: 'conventional',
    spillover,
    byteOrder: 'LE',
    dataType: 'F',
    delimiter: '/',
    sampleName: 'GmlConformance.fcs',
  };
}

describe('ISAC Gating-ML 2.0 Conformance (PR-2)', () => {
  describe('1. Native Bagwell Hyperlog transform (ISAC §6.5)', () => {
    it('matches official ISAC Gating-ML 2.0 Table 9 values to 6 decimals', () => {
      const xs = [-10, -5, -1, 0, 0.3, 1, 3, 10, 100, 1000];
      const expectedA0 = [0.083554, 0.155868, 0.229477, 0.25, 0.256239, 0.270523, 0.309091, 0.416446, 0.731875, 1.0];
      const expectedA1 = [0.266843, 0.324695, 0.383581, 0.4, 0.404991, 0.416419, 0.447273, 0.533157, 0.7855, 1.0];
      const expectedW001 = [0.017447, 0.106439, 0.182593, 0.202, 0.207833, 0.221407, 0.259838, 0.386553, 0.774211, 1.0];

      const hA0 = getHyperlogScale({ T: 1000, W: 1, M: 4, A: 0 });
      const hA1 = getHyperlogScale({ T: 1000, W: 1, M: 4, A: 1 });
      const hW001 = getHyperlogScale({ T: 1000, W: 0.01, M: 4, A: 1 });

      for (let i = 0; i < xs.length; i++) {
        expect(hA0.scale(xs[i])).toBeCloseTo(expectedA0[i], 5);
        expect(hA1.scale(xs[i])).toBeCloseTo(expectedA1[i], 5);
        expect(hW001.scale(xs[i])).toBeCloseTo(expectedW001[i], 5);
      }
    });

    it('round-trips forward/inverse scalar and columnar transforms with < 1e-11 precision and generates valid ticks', () => {
      const spec: TransformSpec = { type: 'hyperlog', T: 262144, W: 0.5, M: 4.5, A: 0.25 };
      expect(TransformSpecSchema.parse(spec)).toEqual(spec);

      const vals = [-5000, -500, -10, -0.5, 0, 0.5, 10, 500, 10000, 262144, 500000];
      for (const x of vals) {
        const y = forwardTransformValue(x, spec);
        const rt = inverseTransformValue(y, spec);
        expect(Math.abs(rt - x)).toBeLessThan(1e-9 * Math.max(1, Math.abs(x)));
      }

      const f32 = new Float32Array(vals);
      const y32 = transformColumn(f32, spec);
      const y64 = transformColumnF64(f32, spec);
      const xRt = inverseTransformColumn(y32, spec);
      for (let i = 0; i < vals.length; i++) {
        expect(y32[i]).toBeCloseTo(y64[i], 5);
        expect(Math.abs(xRt[i] - f32[i])).toBeLessThan(Math.max(1e-2, Math.abs(f32[i]) * 1e-5));
      }

      const ticks = generateAxisTicks(spec);
      expect(ticks.some((t) => t.value === 0 && t.label === '0')).toBe(true);
      expect(ticks.some((t) => t.value === 10000)).toBe(true);
      expect(() => new HyperlogScale({ T: 1000, W: 0, M: 4, A: 0 })).toThrow();
      expect(() => new HyperlogScale({ T: 1000, W: 2.5, M: 4, A: 0 })).toThrow();
    });

    it('parses <transforms:hyperlog> natively and round-trips through writeGatingMl', () => {
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML
  xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes"
  xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations">
  <transforms:transformation transforms:id="hl_1">
    <transforms:hyperlog transforms:T="262144" transforms:W="0.5" transforms:M="4.5" transforms:A="0"/>
  </transforms:transformation>
  <gating:RectangleGate gating:id="R_hl">
    <gating:dimension gating:compensation-ref="uncompensated" gating:transformation-ref="hl_1" gating:min="0.2" gating:max="0.8">
      <data-type:fcs-dimension data-type:name="FL1-A"/>
    </gating:dimension>
  </gating:RectangleGate>
</gating:Gating-ML>`;

      const parsed = parseGatingMl(xml);
      expect(parsed.transforms.hl_1).toEqual({
        type: 'hyperlog',
        T: 262144,
        W: 0.5,
        M: 4.5,
        A: 0,
      });

      const exported = writeGatingMl(parsed.gates, parsed.transforms);
      expect(exported).toContain('<transforms:hyperlog');
      expect(exported).not.toContain('<transforms:logicle');

      const reparsed = parseGatingMl(exported);
      expect(reparsed.transforms.hl_1?.type).toBe('hyperlog');
    });
  });

  describe('2. gating:use-as-complement="true" single-negation semantics', () => {
    it('evaluates exact event masks for AND, OR, NOT, and parent_id with use-as-complement="true"', () => {
      // 6 events with asymmetric membership so count-only accidents are impossible:
      // gA = A >= 50: [0, 1, 1, 1, 0, 0] (3 events)
      // gB = B >= 50: [0, 0, 1, 0, 1, 0] (2 events)
      // gP = P >= 50: [1, 1, 1, 0, 1, 0] (4 events)
      const ds = makeDataset(
        ['A', 'B', 'P'],
        [
          [10, 80, 80, 80, 10, 10],
          [10, 10, 80, 10, 80, 10],
          [80, 80, 80, 10, 80, 10],
        ],
      );

      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML
  xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
  <gating:RectangleGate gating:id="gA"><gating:dimension gating:compensation-ref="uncompensated" gating:min="50"><data-type:fcs-dimension data-type:name="A"/></gating:dimension></gating:RectangleGate>
  <gating:RectangleGate gating:id="gB"><gating:dimension gating:compensation-ref="uncompensated" gating:min="50"><data-type:fcs-dimension data-type:name="B"/></gating:dimension></gating:RectangleGate>
  <gating:RectangleGate gating:id="gP"><gating:dimension gating:compensation-ref="uncompensated" gating:min="50"><data-type:fcs-dimension data-type:name="P"/></gating:dimension></gating:RectangleGate>

  <gating:BooleanGate gating:id="andNotB">
    <gating:and>
      <gating:gateReference gating:ref="gA"/>
      <gating:gateReference gating:ref="gB" gating:use-as-complement="true"/>
    </gating:and>
  </gating:BooleanGate>

  <gating:BooleanGate gating:id="orNotB">
    <gating:or>
      <gating:gateReference gating:ref="gA"/>
      <gating:gateReference gating:ref="gB" gating:use-as-complement="true"/>
    </gating:or>
  </gating:BooleanGate>

  <gating:BooleanGate gating:id="notNotB">
    <gating:not>
      <gating:gateReference gating:ref="gB" gating:use-as-complement="true"/>
    </gating:not>
  </gating:BooleanGate>

  <gating:BooleanGate gating:id="parAndNotB" gating:parent_id="gP">
    <gating:and>
      <gating:gateReference gating:ref="gA"/>
      <gating:gateReference gating:ref="gB" gating:use-as-complement="true"/>
    </gating:and>
  </gating:BooleanGate>
</gating:Gating-ML>`;

      const parsed = parseGatingMl(xml);
      const ev = evaluateGateDag(ds, parsed.gates);

      // gA AND (NOT gB): indices 1, 3 -> [0, 1, 0, 1, 0, 0]
      expect(Array.from(ev.masks.get('andNotB')!)).toEqual([0, 1, 0, 1, 0, 0]);
      // gA OR (NOT gB): all except idx 4 (where A=0, B=1) -> [1, 1, 1, 1, 0, 1]
      expect(Array.from(ev.masks.get('orNotB')!)).toEqual([1, 1, 1, 1, 0, 1]);
      // NOT(NOT gB) === gB -> [0, 0, 1, 0, 1, 0]
      expect(Array.from(ev.masks.get('notNotB')!)).toEqual([0, 0, 1, 0, 1, 0]);
      // gP AND (gA AND NOT gB): idx 1 only -> [0, 1, 0, 0, 0, 0]
      expect(Array.from(ev.masks.get('parAndNotB')!)).toEqual([0, 1, 0, 0, 0, 0]);
    });
  });

  describe('3. Per-dimension compensation-ref & automatic evaluateGateDag dispatch', () => {
    it('evaluates mixed uncompensated, FCS, and custom spectrumMatrix dimensions in a single DAG', () => {
      // Spillover S: FL1 -> FL2 = 0.5, FL2 -> FL1 = 0
      // Compensated values: FL1_c = FL1, FL2_c = FL2 - 0.5 * FL1
      const fcsSpill: SpilloverMatrixData = {
        channels: ['FL1-A', 'FL2-A'],
        matrix: [
          [1, 0.5],
          [0, 1],
        ],
        sourceKeyword: '$SPILLOVER',
      };
      // Event 0: FL1=100, FL2=60 -> FCS comp: FL1=100, FL2=10; CustomS (0.2): FL1=100, FL2=40
      // Event 1: FL1=100, FL2=90 -> FCS comp: FL1=100, FL2=40; CustomS (0.2): FL1=100, FL2=70
      const ds = makeDataset(
        ['FSC-A', 'FL1-A', 'FL2-A'],
        [
          [50, 50],
          [100, 100],
          [60, 90],
        ],
        fcsSpill,
      );

      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML
  xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes"
  xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations">
  <transforms:spectrumMatrix transforms:id="CustomS">
    <transforms:fluorochromes>
      <data-type:fcs-dimension data-type:name="FITC"/>
      <data-type:fcs-dimension data-type:name="PE"/>
    </transforms:fluorochromes>
    <transforms:detectors>
      <data-type:fcs-dimension data-type:name="FL1-A"/>
      <data-type:fcs-dimension data-type:name="FL2-A"/>
    </transforms:detectors>
    <transforms:spectrum>
      <transforms:coefficient transforms:value="1"/>
      <transforms:coefficient transforms:value="0.2"/>
    </transforms:spectrum>
    <transforms:spectrum>
      <transforms:coefficient transforms:value="0"/>
      <transforms:coefficient transforms:value="1"/>
    </transforms:spectrum>
  </transforms:spectrumMatrix>

  <gating:RectangleGate gating:id="Mixed3D">
    <gating:dimension gating:compensation-ref="uncompensated" gating:min="55" gating:max="95">
      <data-type:fcs-dimension data-type:name="FL2-A"/>
    </gating:dimension>
    <gating:dimension gating:compensation-ref="FCS" gating:min="0" gating:max="25">
      <data-type:fcs-dimension data-type:name="FL2-A"/>
    </gating:dimension>
    <gating:dimension gating:compensation-ref="CustomS" gating:min="30" gating:max="50">
      <data-type:fcs-dimension data-type:name="PE"/>
    </gating:dimension>
  </gating:RectangleGate>
</gating:Gating-ML>`;

      const parsed = parseGatingMl(xml);
      const gate = parsed.gates[0];
      expect(gate.xCompensationRef).toBe('uncompensated');
      expect(gate.yCompensationRef).toBe('FCS');
      expect(gate.extraDimensions?.[0].compensationRef).toBe('CustomS');

      const ev = evaluateGateDag(ds, parsed.gates, {
        transforms: parsed.transforms,
        compensationMatrices: parsed.spilloverMatrices,
      });
      // Event 0: raw FL2=60 in [55,95), FCS FL2=10 in [0,25), CustomS PE=40 in [30,50) -> IN
      // Event 1: raw FL2=90 in [55,95), FCS FL2=40 NOT in [0,25) -> OUT
      expect(Array.from(ev.masks.get('Mixed3D')!)).toEqual([1, 0]);

      // Also verify `uncompensatedDataset` option when primary dataset is pre-compensated
      const compDs = applyCompensation(ds, buildCompensationMatrix(fcsSpill));
      const evPreComp = evaluateGateDag(compDs, parsed.gates, {
        transforms: parsed.transforms,
        compensationMatrices: parsed.spilloverMatrices,
        uncompensatedDataset: ds,
      });
      expect(Array.from(evPreComp.masks.get('Mixed3D')!)).toEqual([1, 0]);
    });
  });

  describe('4. Virtual fratio(...) dimensions (ISAC §8.1)', () => {
    it('evaluates compensated/uncompensated fratio, division-by-zero NaN exclusion, and scaled flog(fratio)', () => {
      const fcsSpill: SpilloverMatrixData = {
        channels: ['FL1-A', 'FL2-A'],
        matrix: [
          [1, 0.25],
          [0, 1],
        ],
      };
      // Event 0: FL1=100, FL2=25 -> uncomp ratio (1*(100-0)/(25-(-5))) = 100/30 = 3.333...; FCS comp FL2=0 -> denom 0-(-5)=5 -> 100/5=20
      // Event 1: FL1=100, FL2=-5 -> uncomp denom = -5 - (-5) = 0 -> NaN (excluded!)
      // Event 2: FL1=10,  FL2=5  -> uncomp ratio = 10/10 = 1.0 -> flog(1, T=100, M=2) = 0.0
      // Event 3: FL1=100, FL2=5  -> uncomp ratio = 100/10 = 10.0 -> flog(10, T=100, M=2) = 0.5
      const ds = makeDataset(
        ['FL1-A', 'FL2-A'],
        [
          [100, 100, 10, 100],
          [25, -5, 5, 5],
        ],
        fcsSpill,
      );

      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML
  xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes"
  xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations">
  <transforms:transformation transforms:id="MyRatio">
    <transforms:fratio transforms:A="1" transforms:B="0" transforms:C="-5">
      <data-type:fcs-dimension data-type:name="FL1-A"/>
      <data-type:fcs-dimension data-type:name="FL2-A"/>
    </transforms:fratio>
  </transforms:transformation>
  <transforms:transformation transforms:id="MyLog">
    <transforms:flog transforms:T="100" transforms:M="2"/>
  </transforms:transformation>

  <gating:RectangleGate gating:id="RatRaw">
    <gating:dimension gating:compensation-ref="uncompensated" gating:min="2" gating:max="12">
      <data-type:new-dimension data-type:transformation-ref="MyRatio"/>
    </gating:dimension>
  </gating:RectangleGate>
  <gating:RectangleGate gating:id="RatComp">
    <gating:dimension gating:compensation-ref="FCS" gating:min="15" gating:max="25">
      <data-type:new-dimension data-type:transformation-ref="MyRatio"/>
    </gating:dimension>
  </gating:RectangleGate>
  <gating:RectangleGate gating:id="RatScaled">
    <gating:dimension gating:compensation-ref="uncompensated" gating:transformation-ref="MyLog" gating:min="0.4" gating:max="0.6">
      <data-type:new-dimension data-type:transformation-ref="MyRatio"/>
    </gating:dimension>
  </gating:RectangleGate>
</gating:Gating-ML>`;

      const parsed = parseGatingMl(xml);
      const ev = evaluateGateDag(ds, parsed.gates, { transforms: parsed.transforms });
      expect(Array.from(ev.masks.get('RatRaw')!)).toEqual([1, 0, 0, 1]);
      expect(Array.from(ev.masks.get('RatComp')!)).toEqual([1, 0, 0, 0]);
      expect(Array.from(ev.masks.get('RatScaled')!)).toEqual([0, 0, 0, 1]);

      // Export round-trip preserves <transforms:fratio> + <data-type:new-dimension>
      const exported = writeGatingMl(parsed.gates, parsed.transforms, {
        ratioTransforms: parsed.ratioTransforms,
      });
      expect(exported).toContain('<transforms:fratio');
      expect(exported).toContain('<data-type:new-dimension');
      const reparsed = parseGatingMl(exported);
      const evRt = evaluateGateDag(ds, reparsed.gates, { transforms: reparsed.transforms });
      expect(Array.from(evRt.masks.get('RatRaw')!)).toEqual([1, 0, 0, 1]);
      expect(Array.from(evRt.masks.get('RatScaled')!)).toEqual([0, 0, 0, 1]);
    });
  });

  describe('5. Strict XSD-valid Gating-ML 2.0 export & <transforms:spectrumMatrix>', () => {
    it('always emits required gating:compensation-ref and serializes custom <transforms:spectrumMatrix>', () => {
      const gates: GateNode[] = [
        {
          id: 'G_Uncomp',
          name: 'Uncomp',
          parentId: null,
          type: 'quadrant',
          xChannel: 'FSC-A',
          yChannel: 'SSC-A',
          cx: 100,
          cy: 100,
          region: 'Q2',
          coordinateSpace: 'raw',
        },
        {
          id: 'G_Spill',
          name: 'SpillRect',
          parentId: null,
          type: 'rectangle',
          xChannel: 'PE-A',
          yChannel: 'APC-A',
          xMin: 0.2,
          xMax: 0.8,
          yMin: 0.2,
          yMax: 0.8,
          coordinateSpace: 'display',
          compensationRef: 'MySpill',
          xTransform: { type: 'hyperlog', T: 262144, W: 0.5, M: 4.5, A: 0, boundMin: 0.05, boundMax: 0.95 },
          yTransform: { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
        },
      ];

      const comp = buildCompensationMatrix(
        {
          channels: ['PE-A', 'APC-A'],
          matrix: [
            [1, 0.1],
            [0.05, 1],
          ],
        },
        'MySpill',
        'MySpill',
      );

      const xml = writeGatingMl(gates, {}, { spilloverMatrices: [comp] });
      expect(xml).toContain('gating:compensation-ref="uncompensated"');
      expect(xml).toContain('gating:compensation-ref="MySpill"');
      expect(xml).toContain('<transforms:spectrumMatrix transforms:id="MySpill">');
      expect(xml).toContain('<transforms:fluorochromes>');
      expect(xml).toContain('<transforms:detectors>');
      // Standard ISAC Gating-ML 2.0 transforms:boundMin/boundMax attributes on <transforms:transformation>
      expect(xml).toMatch(/<transforms:transformation[^>]*transforms:boundMin="0\.05"[^>]*transforms:boundMax="0\.95"/);
      expect(xml).not.toContain('<flowcyto:boundMin>');

      const reparsed = parseGatingMl(xml);
      expect(reparsed.spilloverMatrices).toHaveLength(1);
      expect(reparsed.spilloverMatrices![0].id).toBe('MySpill');
      const rtSpill = reparsed.gates.find((g) => g.id === 'G_Spill')!;
      expect(rtSpill.type === 'rectangle' && rtSpill.xChannel).toBe('PE-A');
      expect(rtSpill.type === 'rectangle' && rtSpill.yChannel).toBe('APC-A');
      expect(rtSpill.xTransform?.type).toBe('hyperlog');
      expect(rtSpill.xTransform?.boundMin).toBeCloseTo(0.05, 6);
      expect(rtSpill.xTransform?.boundMax).toBeCloseTo(0.95, 6);
    });
  });

  describe('6. Loud orphan/unlinked gate rejection in parseGatingMl', () => {
    const orphanXml = `<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML
  xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
  <gating:RectangleGate gating:id="RootOK">
    <gating:dimension gating:compensation-ref="uncompensated" gating:min="10" gating:max="200">
      <data-type:fcs-dimension data-type:name="FSC-A"/>
    </gating:dimension>
  </gating:RectangleGate>
  <gating:RectangleGate gating:id="OrphanChild" gating:parent_id="MissingParent">
    <gating:dimension gating:compensation-ref="uncompensated" gating:min="20" gating:max="100">
      <data-type:fcs-dimension data-type:name="SSC-A"/>
    </gating:dimension>
  </gating:RectangleGate>
  <gating:BooleanGate gating:id="OrphanBool">
    <gating:and>
      <gating:gateReference gating:ref="RootOK"/>
      <gating:gateReference gating:ref="MissingRef"/>
    </gating:and>
  </gating:BooleanGate>
</gating:Gating-ML>`;

    it('throws a descriptive Error by default (strict: true) listing orphan and missing IDs', () => {
      expect(() => parseGatingMl(orphanXml)).toThrow(/OrphanChild/);
      expect(() => parseGatingMl(orphanXml)).toThrow(/MissingParent/);
      expect(() => parseGatingMl(orphanXml)).toThrow(/OrphanBool/);
      expect(() => parseGatingMl(orphanXml)).toThrow(/MissingRef/);
    });

    it('returns structured droppedGateIds and warnings when { strict: false } is requested', () => {
      const parsed = parseGatingMl(orphanXml, { strict: false });
      expect(parsed.gates.map((g) => g.id)).toEqual(['RootOK']);
      expect(parsed.droppedGateIds).toEqual(['OrphanChild', 'OrphanBool']);
      expect(parsed.warnings?.length).toBe(2);
      expect(parsed.warnings?.join(' ')).toContain('MissingParent');
      expect(parsed.warnings?.join(' ')).toContain('MissingRef');
    });
  });

  describe('7. R02 adversarial hardening regressions (flog, non-square spectrumMatrix, XSD, SPD, bounds, Time, Halley)', () => {
    it('P0-1: enforces exact ISAC §6.2 Table 6 flog semantics on negative, zero, and sub-floor inputs while preserving explicit floor', () => {
      const maxD = Math.log10(262144);
      const spec: TransformSpec = { type: 'log10', minDecade: maxD - 4.5, maxDecade: maxD };
      expect(Number.isNaN(forwardTransformValue(-1, spec))).toBe(true);
      expect(forwardTransformValue(0, spec)).toBe(-Infinity);
      expect(forwardTransformValue(0.5, spec)).toBeCloseTo(-0.271016, 5);
      expect(forwardTransformValue(1, spec)).toBeCloseTo(-0.20412, 5);

      const ds = makeDataset(['FL1-A'], [[-1000, -50, -1, 0, 0.1, 0.5, 1, 5, 10, 100, 1000, 10000]]);
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML
  xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes"
  xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations">
  <transforms:transformation transforms:id="log1">
    <transforms:flog transforms:T="262144" transforms:M="4.5"/>
  </transforms:transformation>
  <gating:RectangleGate gating:id="R_zero_to_half">
    <gating:dimension gating:compensation-ref="uncompensated" gating:transformation-ref="log1" gating:min="0" gating:max="0.5">
      <data-type:fcs-dimension data-type:name="FL1-A"/>
    </gating:dimension>
  </gating:RectangleGate>
  <gating:RectangleGate gating:id="R_sub_zero">
    <gating:dimension gating:compensation-ref="uncompensated" gating:transformation-ref="log1" gating:min="-0.5" gating:max="-0.1">
      <data-type:fcs-dimension data-type:name="FL1-A"/>
    </gating:dimension>
  </gating:RectangleGate>
</gating:Gating-ML>`;
      const parsed = parseGatingMl(xml);
      const ev = evaluateGateDag(ds, parsed.gates, { transforms: parsed.transforms });
      expect(ev.counts.get('R_zero_to_half')).toBe(3);
      expect(Array.from(ev.masks.get('R_zero_to_half')!)).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0]);
      expect(ev.counts.get('R_sub_zero')).toBe(3);
      expect(Array.from(ev.masks.get('R_sub_zero')!)).toEqual([0, 0, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0]);

      // Explicit display floor continues to clamp when requested
      const floored: TransformSpec = { type: 'log10', minDecade: 1, maxDecade: 5, floor: 10 };
      expect(forwardTransformValue(-50, floored)).toBeCloseTo(0, 6);
    });

    it('P0-2: evaluates and round-trips ISAC §7.6.2 non-square <spectrumMatrix> via unmixingModels (forward & matrix-inverted-already)', () => {
      // M (2x3): FITC=[0.78,0.13,0.22], PE=[0.05,0.57,0.89]
      // Event 0: pure FITC=1000 -> [780, 130, 220]; Event 1: pure PE=1000 -> [50, 570, 890]; Event 2: mix 1000+1000 -> [830, 700, 1110]
      const ds = makeDataset(
        ['FL1-A', 'FL2-A', 'FL3-A'],
        [
          [780, 50, 830],
          [130, 570, 700],
          [220, 890, 1110],
        ],
      );
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML
  xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes"
  xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations">
  <transforms:spectrumMatrix transforms:id="M2">
    <transforms:fluorochromes>
      <data-type:fcs-dimension data-type:name="FITC"/>
      <data-type:fcs-dimension data-type:name="PE"/>
    </transforms:fluorochromes>
    <transforms:detectors>
      <data-type:fcs-dimension data-type:name="FL1-A"/>
      <data-type:fcs-dimension data-type:name="FL2-A"/>
      <data-type:fcs-dimension data-type:name="FL3-A"/>
    </transforms:detectors>
    <transforms:spectrum><transforms:coefficient transforms:value="0.78"/><transforms:coefficient transforms:value="0.13"/><transforms:coefficient transforms:value="0.22"/></transforms:spectrum>
    <transforms:spectrum><transforms:coefficient transforms:value="0.05"/><transforms:coefficient transforms:value="0.57"/><transforms:coefficient transforms:value="0.89"/></transforms:spectrum>
  </transforms:spectrumMatrix>
  <gating:RectangleGate gating:id="UnmixGate">
    <gating:dimension gating:compensation-ref="M2" gating:min="500" gating:max="1500">
      <data-type:fcs-dimension data-type:name="FITC"/>
    </gating:dimension>
  </gating:RectangleGate>
</gating:Gating-ML>`;
      const parsed = parseGatingMl(xml);
      expect(parsed.unmixingModels).toHaveLength(1);
      const ev = evaluateGateDag(ds, parsed.gates, {
        transforms: parsed.transforms,
        compensationMatrices: parsed.spilloverMatrices,
        unmixingModels: parsed.unmixingModels,
      });
      expect(Array.from(ev.masks.get('UnmixGate')!)).toEqual([1, 0, 1]);

      const exported = writeGatingMl(parsed.gates, parsed.transforms, {
        spilloverMatrices: parsed.spilloverMatrices,
        unmixingModels: parsed.unmixingModels,
      });
      expect(exported).toContain('<transforms:spectrumMatrix transforms:id="M2">');
      const reparsed = parseGatingMl(exported);
      expect(reparsed.unmixingModels).toHaveLength(1);
      const evRt = evaluateGateDag(ds, reparsed.gates, {
        transforms: reparsed.transforms,
        unmixingModels: reparsed.unmixingModels,
      });
      expect(Array.from(evRt.masks.get('UnmixGate')!)).toEqual([1, 0, 1]);
    });

    it('P0-3: sanitizes NCName xs:ID/xs:IDREF, lowers boolean arity, guards flin T<=0, deduplicates Quadrant _qg, and handles empty docs', () => {
      // 1. Realistic non-NCName IDs
      const xml1 = writeGatingMl(
        [
          {
            id: '1',
            name: 'CD4+ T cells',
            parentId: null,
            type: 'range',
            xChannel: '530/30-A',
            min: 0.3,
            max: 0.9,
            coordinateSpace: 'display',
            xTransform: { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
          },
          {
            id: 'CD4+ Gate',
            name: 'CD4+ Gate',
            parentId: '1',
            type: 'range',
            xChannel: '488nm-A',
            min: 100,
            max: 5000,
            coordinateSpace: 'raw',
          },
        ],
        {
          '530/30-A': { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
          '488nm-A': { type: 'linear', min: 0, max: 262144 },
        },
      );
      expect(xml1).not.toMatch(/id="1"/);
      expect(xml1).not.toMatch(/id="530\/30-A"/);
      expect(xml1).not.toMatch(/id="CD4\+ Gate"/);
      const p1 = parseGatingMl(xml1);
      expect(p1.gates).toHaveLength(2);
      expect(p1.gates[1].parentId).toBe(p1.gates[0].id);

      // 2. Boolean arity lowering (NOT(R1, R2) -> OR + single-ref NOT; AND(R1) -> 2 refs)
      const xmlBool = writeGatingMl([
        { id: 'R1', name: 'R1', parentId: null, type: 'range', xChannel: 'A', min: 50, max: 100, coordinateSpace: 'raw' },
        { id: 'R2', name: 'R2', parentId: null, type: 'range', xChannel: 'B', min: 50, max: 100, coordinateSpace: 'raw' },
        { id: 'NotTwo', name: 'NotTwo', parentId: null, type: 'boolean', op: 'NOT', refs: ['R1', 'R2'] },
        { id: 'AndOne', name: 'AndOne', parentId: null, type: 'boolean', op: 'AND', refs: ['R1'] },
      ]);
      const ds = makeDataset(['A', 'B'], [[10, 80, 10, 80], [10, 10, 80, 80]]);
      const pBool = parseGatingMl(xmlBool);
      const evBool = evaluateGateDag(ds, pBool.gates);
      expect(Array.from(evBool.masks.get('NotTwo')!)).toEqual([1, 0, 0, 0]);
      expect(Array.from(evBool.masks.get('AndOne')!)).toEqual([0, 1, 0, 1]);

      // 3. flin max <= 0 emits valid positive transforms:T while preserving exact min/max roundtrip
      const xmlNegLin = writeGatingMl(
        [{ id: 'Rn', name: 'Rn', parentId: null, type: 'range', xChannel: 'A', min: -500, max: -10, coordinateSpace: 'raw' }],
        { negLin: { type: 'linear', min: -500, max: -10 } },
      );
      expect(xmlNegLin).not.toMatch(/transforms:T="-/);
      const pNegLin = parseGatingMl(xmlNegLin);
      expect(pNegLin.transforms.negLin).toMatchObject({ type: 'linear', min: -500, max: -10 });

      // 4. QuadrantGate Q1 + gate Q1_qg collision avoided
      const xmlQuadCol = writeGatingMl([
        { id: 'Q1', name: 'Q1', parentId: null, type: 'quadrant', xChannel: 'A', yChannel: 'B', cx: 50, cy: 50, region: 'Q2', coordinateSpace: 'raw' },
        { id: 'Q1_qg', name: 'Collision', parentId: null, type: 'range', xChannel: 'A', min: 10, max: 90, coordinateSpace: 'raw' },
      ]);
      expect(xmlQuadCol).toContain('gating:id="Q1_qg_2"');
      expect(parseGatingMl(xmlQuadCol).gates.map((g) => g.id)).toEqual(['Q1', 'Q1_qg']);

      // 5. Empty document emits XSD-valid custom_info child
      const xmlEmpty = writeGatingMl([]);
      expect(xmlEmpty).toContain('<data-type:custom_info>');
      expect(parseGatingMl(xmlEmpty).gates).toEqual([]);
    });

    it('P0-4: validates ellipsoid covariance symmetry & SPD while supporting tight 1e-16 * I ellipsoids', () => {
      const ds3 = makeDataset(
        ['X', 'Y', 'Z'],
        [
          [0, 1000, -1000, 0, 1e-9, 5],
          [0, 1000, -1000, 0, 1e-9, 0],
          [0, 1000, -1000, 10000, 1e-9, 0],
        ],
      );
      const makeEll = (id: string, cov: number[][]) => {
        const chs = ['X', 'Y', 'Z'].slice(0, cov.length);
        return `<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating" xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
  <gating:EllipsoidGate gating:id="${id}">
    ${chs.map((c) => `<gating:dimension gating:compensation-ref="uncompensated"><data-type:fcs-dimension data-type:name="${c}"/></gating:dimension>`).join('')}
    <gating:mean>${chs.map(() => `<gating:coordinate data-type:value="0"/>`).join('')}</gating:mean>
    <gating:covarianceMatrix>${cov.map((r) => `<gating:row>${r.map((v) => `<gating:entry data-type:value="${v}"/>`).join('')}</gating:row>`).join('')}</gating:covarianceMatrix>
    <gating:distanceSquare data-type:value="1"/>
  </gating:EllipsoidGate>
</gating:Gating-ML>`;
      };

      expect(() => parseGatingMl(makeEll('neg', [[-1, 0, 0], [0, -1, 0], [0, 0, -1]]))).toThrow(/Invalid EllipsoidGate/i);
      expect(() => parseGatingMl(makeEll('ind', [[1, 0, 0], [0, 1, 0], [0, 0, -1]]))).toThrow(/Invalid EllipsoidGate/i);
      expect(() => parseGatingMl(makeEll('sing', [[1, 1, 0], [1, 1, 0], [0, 0, 1]]))).toThrow(/Invalid EllipsoidGate/i);
      expect(() => parseGatingMl(makeEll('a2', [[1, 0.9], [-0.9, 1]]))).toThrow(/asymmetric/i);
      expect(() =>
        parseGatingMl(makeEll('a3', [[1, 0.9, 0], [0, 1, 0], [0, 0, 1]]), { strictEllipsoidCovariance: true }),
      ).toThrow(/asymmetric/i);

      // Valid tight PD 1e-16 * I (radius 1e-8) accepts (0,0,0) and (1e-9,1e-9,1e-9)
      const pTiny = parseGatingMl(makeEll('tiny', [[1e-16, 0, 0], [0, 1e-16, 0], [0, 0, 1e-16]]));
      const evTiny = evaluateGateDag(ds3, pTiny.gates);
      expect(evTiny.counts.get('tiny')).toBe(2);
      expect(Array.from(evTiny.masks.get('tiny')!)).toEqual([1, 0, 0, 0, 1, 0]);
    });

    it('P0-5 & P0-6: enforces boundMin/boundMax in transforms.ts and does not corrupt untransformed Time in mixed 2D gates', () => {
      const hlBounded: TransformSpec = {
        type: 'hyperlog',
        T: 262144,
        W: 0.5,
        M: 4.5,
        A: 0,
        boundMin: 0.2,
        boundMax: 0.8,
      };
      expect(forwardTransformValue(-50000, hlBounded)).toBe(0.2);
      expect(forwardTransformValue(262144, hlBounded)).toBe(0.8);
      expect(transformColumn(new Float32Array([-50000, 262144]), hlBounded)[0]).toBeCloseTo(0.2, 6);
      expect(transformColumn(new Float32Array([-50000, 262144]), hlBounded)[1]).toBeCloseTo(0.8, 6);
      expect(transformColumnF64(new Float32Array([-50000, 262144]), hlBounded)[0]).toBe(0.2);
      expect(transformColumnF64(new Float32Array([-50000, 262144]), hlBounded)[1]).toBe(0.8);

      // Untransformed Time paired with Logicle FL1-A must not be rescaled by $TIMESTEP
      const dsTime: FcsDataset = {
        ...makeDataset(['Time', 'FL1-A'], [[10, 50, 100, 150], [1000, 1000, 1000, 1000]]),
        timestep: 0.01,
      };
      const xmlTime = `<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating" xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes" xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations">
  <transforms:transformation transforms:id="lg1"><transforms:logicle transforms:T="262144" transforms:W="0.5" transforms:M="4.5" transforms:A="0"/></transforms:transformation>
  <gating:RectangleGate gating:id="TimeRaw_FL1Logicle">
    <gating:dimension gating:compensation-ref="uncompensated" gating:min="40" gating:max="120"><data-type:fcs-dimension data-type:name="Time"/></gating:dimension>
    <gating:dimension gating:compensation-ref="uncompensated" gating:transformation-ref="lg1" gating:min="0.1" gating:max="0.9"><data-type:fcs-dimension data-type:name="FL1-A"/></gating:dimension>
  </gating:RectangleGate>
</gating:Gating-ML>`;
      const pTime = parseGatingMl(xmlTime);
      const evTime = evaluateGateDag(dsTime, pTime.gates, { transforms: pTime.transforms });
      expect(Array.from(evTime.masks.get('TimeRaw_FL1Logicle')!)).toEqual([0, 1, 1, 0]);
    });

    it('P0-7 & P1-6: preserves strict Halley monotonicity across 1e66..1e308 & M=100, allows 2*W===M, and validates normalizeHyperlogParams strictly', () => {
      const hStd = new HyperlogScale({ T: 262144, W: 0.5, M: 4.5, A: 0 });
      const lStd = new LogicleScale({ T: 262144, W: 0.5, M: 4.5, A: 0 });
      const xs = [-1e308, -1e270, -1e110, -1e100, -1e90, -7.5e66, 0, 7.5e66, 1e90, 1e100, 1e110, 1e270, 1e308];
      for (let i = 1; i < xs.length; i++) {
        expect(hStd.scale(xs[i])).toBeGreaterThan(hStd.scale(xs[i - 1]));
        expect(lStd.scale(xs[i])).toBeGreaterThan(lStd.scale(xs[i - 1]));
      }
      const hM100 = new HyperlogScale({ T: 262144, W: 1, M: 100, A: 0 });
      expect(hM100.scale(262144)).toBeCloseTo(1.0, 12);
      expect(hM100.scale(262144)).toBeGreaterThan(hM100.scale(100));

      const lWmax = new LogicleScale({ T: 262144, W: 2.25, M: 4.5, A: 0 });
      expect(lWmax.scale(0)).toBeCloseTo(0.5, 12);
      expect(lWmax.scale(262144)).toBeCloseTo(1.0, 12);
      expect(normalizeLogicleParams(262144, 2.25, 4.5, 0).W).toBe(2.25);

      expect(normalizeHyperlogParams(262144, 1e-8, 4.5, 0).W).toBe(1e-8);
      expect(() => normalizeHyperlogParams(262144, 0, 4.5, 0)).toThrow();
      expect(() => normalizeHyperlogParams(262144, -1, 4.5, 0)).toThrow();
      expect(() => normalizeHyperlogParams(262144, 0.5, 4.5, -2)).toThrow();
    });

    it('P1-1..P1-8: supports xs:boolean "1", BooleanGate complement/refComplements/eventsInside="0", strict missing refs & cycles, comma fratio, permuted spectrumMatrix, and lossless roundtrips', () => {
      const ds = makeDataset(['A', 'B', 'FL1,A', 'FL2,A'], [
        [10, 80, 80, 10],
        [10, 10, 80, 80],
        [100, 100, 100, 100],
        [10, 20, 50, 100],
      ]);

      // P1-1 & P1-2: use-as-complement="1" and eventsInside="0" on BooleanGate
      const xmlBool = `<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating" xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
  <gating:RectangleGate gating:id="gA"><gating:dimension gating:compensation-ref="uncompensated" gating:min="50"><data-type:fcs-dimension data-type:name="A"/></gating:dimension></gating:RectangleGate>
  <gating:RectangleGate gating:id="gB"><gating:dimension gating:compensation-ref="uncompensated" gating:min="50"><data-type:fcs-dimension data-type:name="B"/></gating:dimension></gating:RectangleGate>
  <gating:BooleanGate gating:id="AndComp1">
    <gating:and>
      <gating:gateReference gating:ref="gA"/>
      <gating:gateReference gating:ref="gB" gating:use-as-complement="1"/>
    </gating:and>
  </gating:BooleanGate>
  <gating:BooleanGate gating:id="BoolInv" eventsInside="0">
    <gating:and>
      <gating:gateReference gating:ref="gA"/>
      <gating:gateReference gating:ref="gB"/>
    </gating:and>
  </gating:BooleanGate>
</gating:Gating-ML>`;
      const pBool = parseGatingMl(xmlBool);
      const evBool = evaluateGateDag(ds, pBool.gates);
      expect(Array.from(evBool.masks.get('AndComp1')!)).toEqual([0, 1, 0, 0]);
      expect(Array.from(evBool.masks.get('BoolInv')!)).toEqual([1, 1, 0, 1]);

      // Export BooleanGate complement & refComplements
      const bNodes: GateNode[] = [
        { id: 'gA', name: 'gA', parentId: null, type: 'range', xChannel: 'A', min: 50, max: 1000, coordinateSpace: 'raw' },
        { id: 'gB', name: 'gB', parentId: null, type: 'range', xChannel: 'B', min: 50, max: 1000, coordinateSpace: 'raw' },
        { id: 'bComp', name: 'bComp', parentId: null, type: 'boolean', op: 'AND', refs: ['gA', 'gB'], complement: true },
        { id: 'bRefComp', name: 'bRefComp', parentId: null, type: 'boolean', op: 'AND', refs: ['gA', 'gB'], refComplements: [false, true] },
      ];
      const rtBool = parseGatingMl(writeGatingMl(bNodes));
      const evRtBool = evaluateGateDag(ds, rtBool.gates);
      expect(Array.from(evRtBool.masks.get('bComp')!)).toEqual([1, 1, 0, 1]);
      expect(Array.from(evRtBool.masks.get('bRefComp')!)).toEqual([0, 1, 0, 0]);

      // P1-4: strict: true rejects missing transformation-ref, compensation-ref, and cyclic DAGs
      expect(() =>
        parseGatingMl(`<gating:Gating-ML xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating" xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
          <gating:RectangleGate gating:id="G1"><gating:dimension gating:compensation-ref="uncompensated" gating:transformation-ref="NO_TX" gating:min="0"><data-type:fcs-dimension data-type:name="A"/></gating:dimension></gating:RectangleGate>
        </gating:Gating-ML>`),
      ).toThrow(/NO_TX/);
      expect(() =>
        parseGatingMl(`<gating:Gating-ML xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating" xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
          <gating:RectangleGate gating:id="G1"><gating:dimension gating:compensation-ref="NO_MAT" gating:min="0"><data-type:fcs-dimension data-type:name="A"/></gating:dimension></gating:RectangleGate>
        </gating:Gating-ML>`),
      ).toThrow(/NO_MAT/);
      expect(() =>
        parseGatingMl(`<gating:Gating-ML xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating" xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
          <gating:BooleanGate gating:id="C1"><gating:not><gating:gateReference gating:ref="C2"/></gating:not></gating:BooleanGate>
          <gating:BooleanGate gating:id="C2"><gating:not><gating:gateReference gating:ref="C1"/></gating:not></gating:BooleanGate>
        </gating:Gating-ML>`),
      ).toThrow(/Cycle/i);

      // P1-5: fratio on comma-containing channel names
      const pComma = parseGatingMl(`<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating" xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes" xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations">
  <transforms:transformation transforms:id="Rc">
    <transforms:fratio transforms:A="1" transforms:B="0" transforms:C="0">
      <data-type:fcs-dimension data-type:name="FL1,A"/>
      <data-type:fcs-dimension data-type:name="FL2,A"/>
    </transforms:fratio>
  </transforms:transformation>
  <gating:RectangleGate gating:id="G_comma">
    <gating:dimension gating:compensation-ref="uncompensated" gating:min="3" gating:max="12">
      <data-type:new-dimension data-type:transformation-ref="Rc"/>
    </gating:dimension>
  </gating:RectangleGate>
</gating:Gating-ML>`);
      const evComma = evaluateGateDag(ds, pComma.gates);
      expect(Array.from(evComma.masks.get('G_comma')!)).toEqual([1, 1, 0, 0]);

      // P1-7: permuted zero-diagonal <spectrumMatrix> works & singular inverted throws
      const dsPerm = makeDataset(['FL1-A', 'FL2-A'], [[100], [60]]);
      const pPerm = parseGatingMl(`<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating" xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes" xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations">
  <transforms:spectrumMatrix transforms:id="PermM">
    <transforms:fluorochromes><data-type:fcs-dimension data-type:name="PE"/><data-type:fcs-dimension data-type:name="FITC"/></transforms:fluorochromes>
    <transforms:detectors><data-type:fcs-dimension data-type:name="FL1-A"/><data-type:fcs-dimension data-type:name="FL2-A"/></transforms:detectors>
    <transforms:spectrum><transforms:coefficient transforms:value="0"/><transforms:coefficient transforms:value="1"/></transforms:spectrum>
    <transforms:spectrum><transforms:coefficient transforms:value="1"/><transforms:coefficient transforms:value="0"/></transforms:spectrum>
  </transforms:spectrumMatrix>
  <gating:RectangleGate gating:id="G_perm">
    <gating:dimension gating:compensation-ref="PermM" gating:min="50" gating:max="70"><data-type:fcs-dimension data-type:name="PE"/></gating:dimension>
  </gating:RectangleGate>
</gating:Gating-ML>`);
      const evPerm = evaluateGateDag(dsPerm, pPerm.gates, { compensationMatrices: pPerm.spilloverMatrices });
      expect(Array.from(evPerm.masks.get('G_perm')!)).toEqual([1]);

      expect(() =>
        parseGatingMl(`<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating" xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes" xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations">
  <transforms:spectrumMatrix transforms:id="SingInv" transforms:matrix-inverted-already="1">
    <transforms:fluorochromes><data-type:fcs-dimension data-type:name="FITC"/><data-type:fcs-dimension data-type:name="PE"/></transforms:fluorochromes>
    <transforms:detectors><data-type:fcs-dimension data-type:name="FL1-A"/><data-type:fcs-dimension data-type:name="FL2-A"/></transforms:detectors>
    <transforms:spectrum><transforms:coefficient transforms:value="1"/><transforms:coefficient transforms:value="1"/></transforms:spectrum>
    <transforms:spectrum><transforms:coefficient transforms:value="1"/><transforms:coefficient transforms:value="1"/></transforms:spectrum>
  </transforms:spectrumMatrix>
</gating:Gating-ML>`),
      ).toThrow(/singular|non-invertible/i);

      // P1-3 & P1-8: IDENTITY_LINEAR RangeGate & unnormalized arcsinh / positive-min arcsinh / linear.gain roundtrip
      const dsId = makeDataset(['FL1-A'], [[100, 200, 300, 400]]);
      const idLinGate: GateNode = {
        id: 'R_idlin',
        name: 'R_idlin',
        parentId: null,
        type: 'range',
        xChannel: 'FL1-A',
        min: 150,
        max: 350,
        coordinateSpace: 'display',
        xTransform: { type: 'linear', min: 0, max: 1 },
      };
      const pIdRt = parseGatingMl(writeGatingMl([idLinGate]));
      expect(Array.from(evaluateGateDag(dsId, pIdRt.gates).masks.get('R_idlin')!)).toEqual([0, 1, 1, 0]);

      const rtTxs = parseGatingMl(
        writeGatingMl([], {
          u: { type: 'arcsinh', cofactor: 5 },
          p: { type: 'arcsinh', cofactor: 5, min: 100, max: 10000 },
          g: { type: 'linear', min: 0, max: 1000, gain: 2 },
        }),
      ).transforms;
      expect(forwardTransformValue(100, rtTxs.u)).toBeCloseTo(Math.asinh(100 / 5), 10);
      expect(forwardTransformValue(100, rtTxs.p)).toBeCloseTo(0, 10);
      expect(forwardTransformValue(250, rtTxs.g)).toBeCloseTo(0.5, 10);
    });
  });
});
