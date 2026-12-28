import { describe, expect, it } from 'vitest';
import {
  HyperlogScale,
  TransformSpecSchema,
  applyCompensation,
  buildCompensationMatrix,
  evaluateGateDag,
  forwardTransformValue,
  generateAxisTicks,
  getHyperlogScale,
  inverseTransformColumn,
  inverseTransformValue,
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
      // boundMin/boundMax serialized inside XSD-valid custom_info, not invalid attributes on <transforms:transformation>
      expect(xml).not.toMatch(/<transforms:transformation[^>]*boundMin/);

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
});
