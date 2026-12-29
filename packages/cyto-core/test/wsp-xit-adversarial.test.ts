import { describe, expect, it } from 'vitest';
import {
  applyCompensation,
  buildCompensationMatrix,
  createEmptyWorkspace,
  evaluateGateDag,
  forwardTransformValue,
  LogicleScale,
  logicleWToFlowJoWidth,
  migrateWorkspace,
  normalizeLogicleParams,
  parseWsp,
  parseXit,
  resolveChannelIndex,
  resolveWorkspaceSampleGates,
  writeWsp,
  type FcsDataset,
  type GateNode,
} from '../src/index.js';

function makeDataset(
  channels: Array<{ name: string; stain?: string; range?: number }>,
  columns?: Float32Array[],
  extra?: { sampleName?: string; eventCount?: number; keywords?: Record<string, string>; timestep?: number },
): FcsDataset {
  const n = columns?.[0]?.length ?? extra?.eventCount ?? 4;
  return {
    version: 'FCS3.1',
    byteOrder: 'LE',
    dataType: 'F',
    delimiter: '/',
    sampleName: extra?.sampleName ?? 'test.fcs',
    eventCount: n,
    modality: 'conventional',
    timestep: extra?.timestep,
    channels: channels.map((c, i) => ({
      index: i + 1,
      name: c.name,
      stain: c.stain ?? '',
      label: c.stain ? `${c.stain} (${c.name})` : c.name,
      range: c.range ?? 262144,
      bits: 32,
      amplification: [0, 0],
      gain: 1,
      isScatterOrTime: /^(?:FSC|SSC|Time)/i.test(c.name),
    })),
    columns: columns ?? channels.map(() => new Float32Array(n).fill(100)),
    keywords: extra?.keywords ?? {},
  };
}

// Minimal MS-NRBF binary builders for deterministic .xit regression tests
const nrbfHeader = (): number[] => [
  0x00, 0x01, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00,
];
const varStr = (s: string): number[] => {
  const bytes = Array.from(new TextEncoder().encode(s));
  const len: number[] = [];
  let n = bytes.length;
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n > 0) b |= 0x80;
    len.push(b);
  } while (n > 0);
  return [...len, ...bytes];
};
const i32 = (v: number): number[] => {
  const b = new ArrayBuffer(4);
  new DataView(b).setInt32(0, v, true);
  return Array.from(new Uint8Array(b));
};
const f32 = (v: number): number[] => {
  const b = new ArrayBuffer(4);
  new DataView(b).setFloat32(0, v, true);
  return Array.from(new Uint8Array(b));
};
const f64 = (v: number): number[] => {
  const b = new ArrayBuffer(8);
  new DataView(b).setFloat64(0, v, true);
  return Array.from(new Uint8Array(b));
};
const xitModeStream = (): number[] => [
  ...nrbfHeader(),
  0x0c, ...i32(2), ...varStr('ASFlow_EDC, Version=2.4.0.28'),
  0x05, ...i32(1), ...varStr('SFlow_EDC.CTG_SFlow_ControlCenter+CytExpertFileMode'),
  ...i32(1), ...varStr('value__'),
  0x00, 0x08, ...i32(2), ...i32(1), 0x0b,
];

describe('FlowJo .wsp, strict channel resolution, and CytExpert .xit adversarial regressions', () => {
  describe('FlowJo biex -> Logicle W exact formula and writeWsp roundtrip', () => {
    it('computes W = log10(|widthBasis|)/2 independent of T and M without discontinuity cliff', () => {
      // Standard 18-bit (T=262144), 20-bit (T=1048576), Sony ID7000 (T=1e6), BD S8 (T=3.162e8)
      expect(normalizeLogicleParams(262144, -10, 4.5, 0).W).toBeCloseTo(0.5, 12);
      expect(normalizeLogicleParams(262144, -10, 4.418539922, 0).W).toBeCloseTo(0.5, 12);
      expect(normalizeLogicleParams(262144, -11, 4.418539922, 0).W).toBeCloseTo(Math.log10(11) / 2, 12);
      expect(normalizeLogicleParams(262144, -100, 4.418539922, 0).W).toBeCloseTo(1.0, 12);
      expect(normalizeLogicleParams(1048576, -100, 4.5, 0).W).toBeCloseTo(1.0, 12);
      expect(normalizeLogicleParams(1000000, -501.1872336273, 5.0, 0).W).toBeCloseTo(1.35, 9);
      expect(normalizeLogicleParams(316227766.0168379, -100, 7.0, 0).W).toBeCloseTo(1.0, 12);

      // Exact inverse in logicleWToFlowJoWidth and writeWsp -> parseWsp roundtrip
      expect(logicleWToFlowJoWidth(262144, 0.5, 4.5)).toBeCloseTo(-10, 10);
      expect(logicleWToFlowJoWidth(1048576, 0.5, 4.5)).toBeCloseTo(-10, 10);
      expect(logicleWToFlowJoWidth(1000000, 1.0, 5.0)).toBeCloseTo(-100, 10);
      expect(logicleWToFlowJoWidth(1000000, 1.35, 5.0)).toBeCloseTo(-Math.pow(10, 2.7), 6);

      const wspOut = writeWsp({
        samples: [
          {
            name: 's.fcs',
            gates: [],
            transforms: {
              'FL1-A': { type: 'logicle', T: 1000000, W: 1.0, M: 5.0, A: 1.0 },
            },
          },
        ],
      });
      expect(wspOut).toContain('transforms:width="-100"');
      const reParsed = parseWsp(wspOut).transforms['FL1-A'];
      expect(reParsed).toEqual({ type: 'logicle', T: 1000000, W: 1.0, M: 5.0, A: 1.0 });
    });
  });

  describe('FlowJo v9 <PolygonGate><Range>, LUT CalibrationTables, $FIL naming, cyclic Ellipse, and empty comp Channel', () => {
    it('imports <PolygonGate><Range><Polygon><Vertex>, infers Logicle from 4096-point CalibrationTables LUTs, and prefers $FIL over truncated names', () => {
      // Synthesize a 65-point Logicle calibration table with zeroed biexponential attributes
      const refScale = new LogicleScale({ T: 262144, W: 0.7, M: 4.5, A: 0 });
      const lutPairs: string[] = [];
      for (let i = 0; i <= 64; i++) {
        const idx = i * 64;
        const val = refScale.inverse(idx / 4096);
        lutPairs.push(`${idx},${val.toPrecision(8)}`);
      }

      const v9Xml = `<?xml version="1.0" encoding="ISO-8859-1"?>
<Workspace version="2.0" flowJoVersion="9.2">
  <CompensationMatrices>
    <CompensationMatrix name="PanelM">
      <Channel name=""/>
      <Channel name="FITC-A">
        <ChannelValue name="FITC-A" value="1"/>
        <ChannelValue name="PE-A" value="0.25"/>
      </Channel>
      <Channel name="PE-A">
        <ChannelValue name="FITC-A" value="0.05"/>
        <ChannelValue name="PE-A" value="1"/>
      </Channel>
    </CompensationMatrix>
  </CompensationMatrices>
  <CalibrationTables>
    <Table name="PanelM &lt;FITC-A&gt;" biexponentialDecades="0" biexponentialNegDecades="0" biexponentialWidth="0">${lutPairs.join(',')}</Table>
  </CalibrationTables>
  <SampleList>
    <Sample sampleID="1" compensationID="1">
      <Keywords><Keyword name="$FIL" value="study_plate_A1_A01.fcs"/></Keywords>
      <Parameter name="FITC-A" log="1" lowValue="-300" highValue="262144"/>
      <SampleNode sampleID="1" name="study_plate">
        <Population name="IFNa+">
          <PolygonGate>
            <ParameterNames><StringArray><String>&lt;FITC-A&gt;</String><String/></StringArray></ParameterNames>
            <Range name="IFNa+" xAxisName="&lt;FITC-A&gt;">
              <Polygon>
                <Vertex x="400" y="0.02"/>
                <Vertex x="50000" y="0.02"/>
              </Polygon>
            </Range>
          </PolygonGate>
        </Population>
        <Population name="CyclicEll">
          <PolygonGate>
            <Ellipse name="CyclicEll" xAxisName="FSC-A" yAxisName="SSC-A">
              <Polygon>
                <Vertex x="200" y="100"/>
                <Vertex x="100" y="150"/>
                <Vertex x="0" y="100"/>
                <Vertex x="100" y="50"/>
              </Polygon>
            </Ellipse>
          </PolygonGate>
        </Population>
      </SampleNode>
    </Sample>
    <Sample sampleID="2" compensationID="1">
      <Keywords><Keyword name="$FIL" value="study_plate_A2_A02.fcs"/></Keywords>
      <SampleNode sampleID="2" name="study_plate">
        <Population name="WrappedV9Poly">
          <Gate>
            <PolygonGate xAxisName="FSC-A" yAxisName="SSC-A">
              <Vertex x="0" y="0"/><Vertex x="100" y="0"/><Vertex x="100" y="100"/>
            </PolygonGate>
          </Gate>
        </Population>
      </SampleNode>
    </Sample>
  </SampleList>
</Workspace>`;

      const parsed = parseWsp(v9Xml);
      expect(parsed.warnings ?? []).toEqual([]);
      expect(parsed.samples[0].name).toBe('study_plate_A1_A01.fcs');
      expect(parsed.samples[1].name).toBe('study_plate_A2_A02.fcs');

      // Empty <Channel name=""> must not shift subsequent rows
      expect(parsed.spilloverMatrices[0].spillover.channels).toEqual(['FITC-A', 'PE-A']);
      expect(parsed.spilloverMatrices[0].spillover.matrix).toEqual([
        [1, 0.25],
        [0.05, 1],
      ]);

      // LUT-derived Logicle transform recovers W ≈ 0.7 (not W = 0!)
      const fitcTx = parsed.samples[0].transforms['FITC-A'];
      expect(fitcTx?.type).toBe('logicle');
      if (fitcTx?.type === 'logicle') {
        expect(fitcTx.W).toBeCloseTo(0.7, 2);
        expect(fitcTx.M).toBeCloseTo(4.5, 1);
      }

      // <PolygonGate><Range> imported cleanly
      const rangeGate = parsed.samples[0].gates.find((g) => g.name === 'IFNa+');
      expect(rangeGate?.type).toBe('range');
      if (rangeGate?.type === 'range') {
        expect(rangeGate.xChannel).toBe('FITC-A');
        expect(rangeGate.min).toBe(400);
        expect(rangeGate.max).toBe(50000);
        expect(rangeGate.compensationRef).toBe('PanelM');
      }

      // Cyclic 4-vertex <Ellipse> produces an exact ellipse (not a degraded diamond polygon!)
      const ellGate = parsed.samples[0].gates.find((g) => g.name === 'CyclicEll');
      expect(ellGate?.type).toBe('ellipse');
      if (ellGate?.type === 'ellipse') {
        expect(ellGate.cx).toBeCloseTo(100, 6);
        expect(ellGate.cy).toBeCloseTo(100, 6);
        expect(ellGate.rx).toBeCloseTo(100, 6);
        expect(ellGate.ry).toBeCloseTo(50, 6);
      }

      // FlowJo v9 <Gate><PolygonGate><Vertex x="..." y="..."/> routes to v9 parser without crashing
      expect(parsed.samples[1].gates).toHaveLength(1);
      expect(parsed.samples[1].gates[0].type).toBe('polygon');
    });
  });

  describe('FlowJo v10 Time gain, EllipsoidGate compRef/range<=512, Comp- prefix, eventsInside="0", use-as-complement, CurlyQuad & multi-group', () => {
    it('prevents Time gain^2 collapse on display-space PolygonGate and raw/display EllipseGate', () => {
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Workspace version="20.0"
  xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
  <SampleList>
    <Sample>
      <DataSet uri="file:///time.fcs" sampleID="1"/>
      <Keywords><Keyword name="$TIMESTEP" value="0.01"/></Keywords>
      <Transformations>
        <transforms:linear transforms:minRange="0" transforms:maxRange="100" transforms:gain="0.01">
          <data-type:parameter data-type:name="Time"/>
        </transforms:linear>
        <transforms:biex transforms:length="256" transforms:maxRange="262144" transforms:neg="0" transforms:width="-10" transforms:pos="4.5">
          <data-type:parameter data-type:name="Comp-FITC-A"/>
        </transforms:biex>
      </Transformations>
      <SampleNode name="time.fcs" sampleID="1">
        <Subpopulations>
          <Population name="TimePoly">
            <Gate gating:id="g_tpoly">
              <gating:PolygonGate gating:id="g_tpoly">
                <gating:dimension><data-type:fcs-dimension data-type:name="Time"/></gating:dimension>
                <gating:dimension><data-type:fcs-dimension data-type:name="Comp-FITC-A"/></gating:dimension>
                <gating:vertex><gating:coordinate data-type:value="10"/><gating:coordinate data-type:value="0"/></gating:vertex>
                <gating:vertex><gating:coordinate data-type:value="80"/><gating:coordinate data-type:value="0"/></gating:vertex>
                <gating:vertex><gating:coordinate data-type:value="80"/><gating:coordinate data-type:value="100000"/></gating:vertex>
                <gating:vertex><gating:coordinate data-type:value="10"/><gating:coordinate data-type:value="100000"/></gating:vertex>
              </gating:PolygonGate>
            </Gate>
          </Population>
          <Population name="TimeRect">
            <Gate gating:id="g_trect">
              <gating:RectangleGate gating:id="g_trect">
                <gating:dimension gating:min="10" gating:max="80"><data-type:fcs-dimension data-type:name="Time"/></gating:dimension>
                <gating:dimension gating:min="0" gating:max="100000"><data-type:fcs-dimension data-type:name="Comp-FITC-A"/></gating:dimension>
              </gating:RectangleGate>
            </Gate>
          </Population>
        </Subpopulations>
      </SampleNode>
    </Sample>
  </SampleList>
</Workspace>`;
      const parsed = parseWsp(xml);
      const timeTx = parsed.transforms['Time'];
      expect(timeTx).toEqual({ type: 'linear', min: 0, max: 10000 });
      expect(forwardTransformValue(5000, timeTx)).toBeCloseTo(0.5, 10);

      const ds = makeDataset(
        [{ name: 'Time' }, { name: 'FITC-A' }],
        [
          new Float32Array([500, 2000, 5000, 7000, 9000]),
          new Float32Array([5000, 5000, 5000, 5000, 5000]),
        ],
        { timestep: 0.01 },
      );
      const ev = evaluateGateDag(ds, parsed.gates, { transforms: parsed.transforms });
      expect(ev.counts.get('g_tpoly')).toBe(3);
      expect(ev.counts.get('g_trect')).toBe(3);
    });

    it('preserves v10 Comp- vs uncompensated semantics, EllipsoidGate compensationRef/low-range, eventsInside="0" roundtrip, use-as-complement, CurlyQuad, and multi-group gates', () => {
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Workspace version="20.0"
  xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
  <Groups>
    <GroupNode name="T-Cells" groupID="grp_t">
      <Group><SampleRefs><SampleRef sampleID="2"/></SampleRefs></Group>
      <Subpopulations>
        <Population name="GroupGate">
          <Gate gating:id="g_grp"><gating:RectangleGate gating:id="g_grp"><gating:dimension gating:min="100"><data-type:fcs-dimension data-type:name="FSC-A"/></gating:dimension></gating:RectangleGate></Gate>
        </Population>
      </Subpopulations>
    </GroupNode>
    <GroupNode name="QC_Tag" groupID="grp_qc">
      <Group><SampleRefs><SampleRef sampleID="2"/></SampleRefs></Group>
    </GroupNode>
  </Groups>
  <SampleList>
    <Sample>
      <DataSet uri="file:///a.fcs" sampleID="1"/>
      <transforms:spilloverMatrix spectral="0" prefix="Comp-" suffix="" name="M1" id="mat1">
        <data-type:parameters>
          <data-type:parameter data-type:name="FITC-A"/>
          <data-type:parameter data-type:name="PE-A"/>
        </data-type:parameters>
        <transforms:spillover data-type:parameter="FITC-A">
          <transforms:coefficient data-type:parameter="FITC-A" transforms:value="1"/>
          <transforms:coefficient data-type:parameter="PE-A" transforms:value="0.5"/>
        </transforms:spillover>
        <transforms:spillover data-type:parameter="PE-A">
          <transforms:coefficient data-type:parameter="FITC-A" transforms:value="0"/>
          <transforms:coefficient data-type:parameter="PE-A" transforms:value="1"/>
        </transforms:spillover>
      </transforms:spilloverMatrix>
      <Transformations>
        <transforms:linear transforms:minRange="0" transforms:maxRange="100"><data-type:parameter data-type:name="LowX"/></transforms:linear>
        <transforms:linear transforms:minRange="0" transforms:maxRange="100"><data-type:parameter data-type:name="LowY"/></transforms:linear>
      </Transformations>
      <SampleNode name="a.fcs" sampleID="1">
        <Subpopulations>
          <Population name="CompPE"><Gate gating:id="g_comp"><gating:RectangleGate gating:id="g_comp"><gating:dimension gating:min="400"><data-type:fcs-dimension data-type:name="Comp-PE-A"/></gating:dimension></gating:RectangleGate></Gate></Population>
          <Population name="RawPE"><Gate gating:id="g_raw"><gating:RectangleGate gating:id="g_raw"><gating:dimension gating:min="400"><data-type:fcs-dimension data-type:name="PE-A"/></gating:dimension></gating:RectangleGate></Gate></Population>
          <Population name="LowEll">
            <Gate gating:id="g_ell">
              <gating:EllipsoidGate gating:id="g_ell">
                <gating:dimension gating:compensation-ref="mat1"><data-type:fcs-dimension data-type:name="LowX"/></gating:dimension>
                <gating:dimension gating:compensation-ref="mat1"><data-type:fcs-dimension data-type:name="LowY"/></gating:dimension>
                <gating:foci>
                  <gating:vertex><gating:coordinate data-type:value="118"/><gating:coordinate data-type:value="128"/></gating:vertex>
                  <gating:vertex><gating:coordinate data-type:value="138"/><gating:coordinate data-type:value="128"/></gating:vertex>
                </gating:foci>
                <gating:edge>
                  <gating:vertex><gating:coordinate data-type:value="148"/><gating:coordinate data-type:value="128"/></gating:vertex>
                  <gating:vertex><gating:coordinate data-type:value="108"/><gating:coordinate data-type:value="128"/></gating:vertex>
                  <gating:vertex><gating:coordinate data-type:value="128"/><gating:coordinate data-type:value="145"/></gating:vertex>
                  <gating:vertex><gating:coordinate data-type:value="128"/><gating:coordinate data-type:value="111"/></gating:vertex>
                </gating:edge>
              </gating:EllipsoidGate>
            </Gate>
          </Population>
          <Population name="CollisionSeed"><Gate gating:id="g_inv__inner"><gating:RectangleGate gating:id="g_inv__inner"><gating:dimension gating:min="0" gating:max="10"><data-type:fcs-dimension data-type:name="LowX"/></gating:dimension></gating:RectangleGate></Gate></Population>
          <Population name="NotLow">
            <Gate gating:id="g_inv" eventsInside="0">
              <gating:RectangleGate gating:id="g_inv" eventsInside="0"><gating:dimension gating:min="0" gating:max="40"><data-type:fcs-dimension data-type:name="LowX"/></gating:dimension></gating:RectangleGate>
            </Gate>
            <Subpopulations>
              <Population name="ChildOfNotLow">
                <Gate gating:id="g_inv_child"><gating:RectangleGate gating:id="g_inv_child"><gating:dimension gating:min="0" gating:max="90"><data-type:fcs-dimension data-type:name="LowX"/></gating:dimension></gating:RectangleGate></Gate>
              </Population>
            </Subpopulations>
          </Population>
          <Population name="RawAndNotComp">
            <Gate gating:id="g_bool">
              <gating:BooleanGate gating:id="g_bool">
                <gating:and>
                  <gating:gateReference gating:ref="RawPE"/>
                  <gating:gateReference gating:ref="CompPE" gating:use-as-complement="true"/>
                </gating:and>
              </gating:BooleanGate>
            </Gate>
          </Population>
          <CurlyQuad name="CQ_Attr" x="50" y="50" xAxisName="LowX" yAxisName="LowY"/>
        </Subpopulations>
      </SampleNode>
    </Sample>
    <Sample>
      <DataSet uri="file:///b.fcs" sampleID="2"/>
      <SampleNode name="b.fcs" sampleID="2"/>
    </Sample>
  </SampleList>
</Workspace>`;

      const parsed = parseWsp(xml);
      const s1 = parsed.samples[0];
      const s2 = parsed.samples[1];

      // Multi-group: T-Cells template gate survives trailing gate-less QC_Tag
      expect(s2.groupId).toBe('grp_t');
      expect(s2.gates).toHaveLength(1);
      expect(s2.gates[0].id).toBe('g_grp');

      // Mixed Comp- vs uncompensated evaluation
      const rawDs = makeDataset(
        [{ name: 'FITC-A' }, { name: 'PE-A' }, { name: 'LowX' }, { name: 'LowY' }],
        [
          new Float32Array([1000]),
          new Float32Array([600]), // Comp PE = 600 - 0.5*1000 = 100 (<400); Raw PE = 600 (>=400)
          new Float32Array([50]),
          new Float32Array([50]),
        ],
      );
      const cm = buildCompensationMatrix(s1.spillover!, 'mat1', 'M1');
      const ev = evaluateGateDag(rawDs, s1.gates, {
        transforms: s1.transforms,
        uncompensatedDataset: rawDs,
        compensationMatrices: [cm],
      });
      expect(ev.counts.get('g_comp')).toBe(0);
      expect(ev.counts.get('g_raw')).toBe(1);
      expect(ev.counts.get('g_bool')).toBe(1); // RawPE AND NOT CompPE
      expect(ev.counts.get('g_ell')).toBe(1); // 256-bin display ellipse on [0,100] linear axes
      expect(s1.gates.find((g) => g.id === 'g_ell')?.compensationRef).toBe('mat1');
      expect(ev.counts.get('g_inv')).toBe(1); // 50 is outside [0,40]
      expect(ev.counts.get('g_inv_child')).toBe(1);
      expect(s1.gates.find((g) => g.id === 'g_inv_child')?.parentId).toBe('g_inv');
      expect(s1.gates.some((g) => g.name === 'CQ_Attr' && g.type === 'quadrant')).toBe(true);

      // writeWsp preserves complement: true via eventsInside="0"
      const negatedGate = s1.gates.find((g) => g.id === 'g_inv')!;
      expect(negatedGate.complement).toBe(true);
      const exported = writeWsp({ samples: [{ name: 'a.fcs', gates: [negatedGate] }] });
      expect(exported).toContain('eventsInside="0"');
      const reParsed = parseWsp(exported);
      expect(reParsed.gates).toHaveLength(1);
      expect(reParsed.gates[0].complement).toBe(true);
      expect(evaluateGateDag(rawDs, reParsed.gates).counts.get('g_inv')).toBe(1);
    });
  });

  describe('Strict resolveChannelIndex, compensation prefix stripping, and sampleGates resolution', () => {
    it('prevents silent marker/mode/derived-channel misbindings across all 15 hostile queries and supports Comp_/<>/Unmixed-/custom comp prefixes', () => {
      const ds = makeDataset([
        { name: 'FSC-A', stain: '' },
        { name: 'B530-H', stain: 'CD3-H' },
        { name: 'B530-A', stain: 'CD3-A' },
        { name: 'V450-A', stain: 'CD45-RA' },
        { name: 'R660-A', stain: 'PE-Cy5-5' },
        { name: 'PI-A', stain: 'CD3' },
        { name: 'B710-A', stain: 'Dump (CD3/CD14/CD19)' },
        { name: 'V510-A', stain: 'CellTrace Far Red' },
        { name: 'Y585-A', stain: 'PI-3K' },
        { name: 'G575-A', stain: 'LCA-FITC' },
        { name: 'B695-A', stain: '7-AAD-H' },
        { name: 'UV379-A', stain: 'Zombie Aqua' },
        { name: 'FL1-A', stain: 'CD11-b' },
        { name: 'FL2-A', stain: 'IL-2-RA' },
        { name: 'FITC-A', stain: 'GFP' },
        { name: 'Calcein Violet AM*-A', stain: 'LiveDead-A' },
      ]);

      expect(resolveChannelIndex(ds, 'CD45')).toBe(-1);
      expect(resolveChannelIndex(ds, 'PE-Cy5')).toBe(-1);
      expect(resolveChannelIndex(ds, 'DNA-A')).toBe(-1);
      expect(resolveChannelIndex(ds, 'CD19')).toBe(-1);
      expect(resolveChannelIndex(ds, 'CD14')).toBe(-1);
      expect(resolveChannelIndex(ds, 'CFSE')).toBe(-1);
      expect(resolveChannelIndex(ds, 'PI')).toBe(-1);
      expect(resolveChannelIndex(ds, 'CD11')).toBe(-1);
      expect(resolveChannelIndex(ds, 'IL-2')).toBe(-1);
      expect(resolveChannelIndex(ds, 'CD3-BV421-A')).toBe(2); // Matches CD3-A, NOT CD3-H!
      expect(resolveChannelIndex(ds, '7-AAD-H')).toBe(10);
      expect(resolveChannelIndex(ds, 'DAPI-A')).toBe(-1);
      expect(resolveChannelIndex(ds, 'Comp_FITC-A')).toBe(14);
      expect(resolveChannelIndex(ds, 'DRAQ5')).toBe(-1);
      expect(resolveChannelIndex(ds, '7-AAD')).toBe(-1);
      // Missing derived SW-unmix channel must NOT silently bind to hardware Calcein Violet AM*-A
      expect(resolveChannelIndex(ds, 'LiveDead Calcein Violet AM*-A (SW-unmix)')).toBe(-1);

      // applyCompensation accepts <Channel>, Unmixed-, Comp_, and custom prefix channels
      const compDsBase = makeDataset([{ name: 'FITC-A' }, { name: 'PE-A' }]);
      for (const chPair of [
        ['<FITC-A>', '<PE-A>'],
        ['Unmixed-FITC-A', 'Unmixed-PE-A'],
        ['Comp_FITC-A', 'Comp_PE-A'],
        ['CustomComp-FITC-A', 'CustomComp-PE-A'],
      ]) {
        const cm = buildCompensationMatrix({ channels: chPair, matrix: [[1, 0.1], [0.05, 1]] }, 'm', 'm');
        expect(() => applyCompensation(compDsBase, cm)).not.toThrow();
      }
    });

    it('resolves exact filePath, renamed sampleName over stale $FIL, ungated controls, per-sample transforms, and duplicate sampleIDs', () => {
      const ws = createEmptyWorkspace('Multi');
      const g1: GateNode[] = [{ id: 'g_s1', name: 'G1', parentId: null, type: 'range', xChannel: 'FSC-A', min: 10, max: 20, coordinateSpace: 'raw' }];
      const g2: GateNode[] = [{ id: 'g_s2', name: 'G2', parentId: null, type: 'range', xChannel: 'FSC-A', min: 50, max: 60, coordinateSpace: 'raw' }];
      ws.gates = g1;
      ws.samples = [
        { id: '1', name: 'Well_A01.fcs', filePath: 'file:///plate1/Well_A01.fcs', groupId: 'all_samples', modality: 'conventional', eventCount: 50000 },
        { id: '2', name: 'Well_A01.fcs', filePath: 'file:///plate2/Well_A01.fcs', groupId: 'all_samples', modality: 'conventional', eventCount: 50000 },
        { id: '3', name: 'Unstained.fcs', filePath: 'file:///plate1/Unstained.fcs', groupId: 'all_samples', modality: 'conventional', eventCount: 50000 },
      ];
      ws.sampleGates = { '1': g1, '2': g2, '3': [] };

      const dsPlate2 = makeDataset([{ name: 'FSC-A' }], undefined, { sampleName: 'Well_A01.fcs', eventCount: 50000 });
      expect(resolveWorkspaceSampleGates(ws, dsPlate2, 'file:///plate2/Well_A01.fcs').matchedSampleKey).toBe('2');

      const dsUnstained = makeDataset([{ name: 'FSC-A' }], undefined, { sampleName: 'Unstained.fcs', eventCount: 50000 });
      expect(resolveWorkspaceSampleGates(ws, dsUnstained).gates).toHaveLength(0);

      // Per-sample transforms and duplicate sampleIDs preserved in migrateWorkspace
      const wspDup = `<?xml version="1.0" encoding="UTF-8"?>
<Workspace version="20.0" xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating" xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations" xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
  <SampleList>
    <Sample><DataSet uri="file:///S1.fcs" sampleID="1"/>
      <Transformations><transforms:logicle transforms:T="262144" transforms:W="0.5" transforms:M="4.5" transforms:A="0"><data-type:parameter data-type:name="FITC-A"/></transforms:logicle></Transformations>
      <SampleNode name="S1.fcs" sampleID="1"><Subpopulations><Population name="G1"><Gate gating:id="g1"><gating:RectangleGate gating:id="g1"><gating:dimension gating:min="100"><data-type:fcs-dimension data-type:name="FITC-A"/></gating:dimension></gating:RectangleGate></Gate></Population></Subpopulations></SampleNode>
    </Sample>
    <Sample><DataSet uri="file:///S2.fcs" sampleID="1"/>
      <Transformations><transforms:logicle transforms:T="1048576" transforms:W="1.2" transforms:M="5.5" transforms:A="0.5"><data-type:parameter data-type:name="FITC-A"/></transforms:logicle></Transformations>
      <SampleNode name="S2.fcs" sampleID="1"><Subpopulations><Population name="G2"><Gate gating:id="g2"><gating:RectangleGate gating:id="g2"><gating:dimension gating:min="500"><data-type:fcs-dimension data-type:name="FITC-A"/></gating:dimension></gating:RectangleGate></Gate></Population></Subpopulations></SampleNode>
    </Sample>
  </SampleList>
</Workspace>`;
      const mig = migrateWorkspace({ fileName: 'dup.wsp', content: wspDup, sourceType: 'wsp' });
      expect(Object.keys(mig.workspace.sampleGates ?? {})).toEqual(['1', '1_2']);
      const resS2 = resolveWorkspaceSampleGates(mig.workspace, makeDataset([{ name: 'FITC-A' }], undefined, { sampleName: 'S2.fcs' }));
      expect(resS2.transforms['FITC-A']).toEqual({ type: 'logicle', T: 1048576, W: 1.2, M: 5.5, A: 0.5 });
    });
  });

  describe('CytExpert .xit MS-NRBF shared DAG refs, spillover fraction scaling, channel dedup, hinged quadrant, log ellipse, and 1D range', () => {
    it('resolves shared non-cyclic MemberReference nodes intact and preserves >1.5 fraction spillover & distinct channel matrices', () => {
      // Stream with 3 signals sharing one boxed SignalType.Area (value__=1) via MemberReference (0x09)
      const sShared = [
        ...nrbfHeader(),
        0x0c, ...i32(2), ...varStr('CTG_Plot_RDC, Version=1.0.0.0'),
        0x04, ...i32(1), ...varStr('System.Collections.Generic.List`1[[CTG_Plot_RDC.PlotInfo]]'),
        ...i32(2), ...varStr('_items'), ...varStr('_size'), 0x05, 0x00, 0x08,
        0x09, ...i32(10), ...i32(2),
        0x10, ...i32(10), ...i32(2), 0x09, ...i32(20), 0x09, ...i32(21),
        0x05, ...i32(20), ...varStr('CTG_Plot_RDC.PlotInfo'),
        ...i32(2), ...varStr('m_CoordinateAxisX'), ...varStr('m_CoordinateAxisY'), 0x02, 0x02, ...i32(2),
        0x09, ...i32(30), 0x09, ...i32(31),
        0x01, ...i32(21), ...i32(20), 0x09, ...i32(32), 0x0a,
        0x05, ...i32(30), ...varStr('CTG_Plot_RDC.AxisInfo'),
        ...i32(4), ...varStr('m_AxisID'), ...varStr('m_IsLog'), ...varStr('m_Min'), ...varStr('m_Max'),
        0x02, 0x00, 0x00, 0x00, 0x01, 0x06, 0x06, ...i32(2),
        0x09, ...i32(40), 0x01, ...f64(-10000), ...f64(16777215),
        0x01, ...i32(31), ...i32(30), 0x09, ...i32(41), 0x01, ...f64(-10000), ...f64(16777215),
        0x01, ...i32(32), ...i32(30), 0x09, ...i32(42), 0x01, ...f64(0), ...f64(16777215),
        0x05, ...i32(40), ...varStr('CTG_Cytometer_RDC.SignalInfo'),
        ...i32(3), ...varStr('m_ChannelName'), ...varStr('m_ChannelSignalType'), ...varStr('m_RangeDeviceMax'),
        0x01, 0x02, 0x00, 0x06, ...i32(2),
        0x06, ...i32(50), ...varStr('B525-FITC'), 0x09, ...i32(99), ...f64(16777215),
        0x01, ...i32(41), ...i32(40), 0x06, ...i32(51), ...varStr('Y585-PE'), 0x09, ...i32(99), ...f64(16777215),
        0x01, ...i32(42), ...i32(40), 0x06, ...i32(52), ...varStr('R660-APC'), 0x09, ...i32(99), ...f64(16777215),
        0x05, ...i32(99), ...varStr('CTG_Cytometer_RDC.SignalType'),
        ...i32(1), ...varStr('value__'), 0x00, 0x08, ...i32(2), ...i32(1),
        0x0b,
      ];

      const makeCompStream = (c0: string, c1: string, v01: number, v10: number): number[] => [
        ...nrbfHeader(),
        0x0c, ...i32(2), ...varStr('CTG_Tube_RDC, Version=1.0.0.0'),
        0x05, ...i32(1), ...varStr('CTG_Tube_RDC.CompensationInfo'),
        ...i32(2), ...varStr('m_ArrayChannelName'), ...varStr('m_CompensationMatrix'),
        0x06, 0x02, ...i32(2),
        0x09, ...i32(3), 0x09, ...i32(4),
        0x11, ...i32(3), ...i32(2),
        0x06, ...i32(5), ...varStr(c0), 0x06, ...i32(6), ...varStr(c1),
        0x07, ...i32(4), 0x02, ...i32(2), ...i32(2), ...i32(2), 0x00, 0x0b,
        ...f32(1.0), ...f32(v01), ...f32(v10), ...f32(1.0),
        0x0b,
      ];

      // GraphType=3 (Log ellipse [100, 100000]^2) + GraphType=4 (1D range [1000, 5000] with trailing anchor points)
      const sEllGraph = [
        ...nrbfHeader(),
        0x0c, ...i32(2), ...varStr('CMN_Graph_2D, Version=1.0.0.0'),
        0x05, ...i32(1), ...varStr('CMN_Graph_2D.GraphInfo'),
        ...i32(3), ...varStr('m_Type'), ...varStr('m_PointCountInterpolation'), ...varStr('m_ListPoint'),
        0x02, 0x00, 0x02, 0x08, ...i32(2), 0x09, ...i32(20), ...i32(0), 0x09, ...i32(30),
        0x05, ...i32(20), ...varStr('CMN_Graph_2D.GraphType'), ...i32(1), ...varStr('value__'), 0x00, 0x08, ...i32(2), ...i32(3),
        0x04, ...i32(30), ...varStr('System.Collections.Generic.List`1[[CMN_Graph_2D.PointD]]'),
        ...i32(2), ...varStr('_items'), ...varStr('_size'), 0x05, 0x00, 0x08, 0x09, ...i32(40), ...i32(2),
        0x10, ...i32(40), ...i32(2), 0x09, ...i32(100), 0x09, ...i32(101),
        0x05, ...i32(100), ...varStr('CMN_Graph_2D.PointD'), ...i32(2), ...varStr('x'), ...varStr('y'),
        0x00, 0x00, 0x06, 0x06, ...i32(2), ...f64(100), ...f64(100),
        0x01, ...i32(101), ...i32(100), ...f64(100000), ...f64(100000),
        0x0b,
      ];
      const sEllGate = [
        ...nrbfHeader(),
        0x0c, ...i32(2), ...varStr('CTG_Gate_RDC, Version=1.0.0.0'),
        0x05, ...i32(1), ...varStr('CTG_Gate_RDC.GateInfo'),
        ...i32(4), ...varStr('m_UID'), ...varStr('m_Name'), ...varStr('m_SignalX'), ...varStr('m_SignalY'),
        0x01, 0x01, 0x02, 0x02, ...i32(2),
        0x06, ...i32(10), ...varStr('ell1'), 0x06, ...i32(11), ...varStr('LogEll'),
        0x09, ...i32(20), 0x09, ...i32(21),
        0x05, ...i32(20), ...varStr('CTG_Cytometer_RDC.SignalInfo'), ...i32(2), ...varStr('m_signalName'), ...varStr('m_RangeDeviceMax'),
        0x01, 0x00, 0x06, ...i32(2), 0x06, ...i32(30), ...varStr('B525-FITC-A'), ...f64(16777215),
        0x01, ...i32(21), ...i32(20), 0x06, ...i32(31), ...varStr('Y585-PE-A'), ...f64(16777215),
        0x0b,
      ];
      const sRangeGraph = [
        ...nrbfHeader(),
        0x0c, ...i32(2), ...varStr('CMN_Graph_2D, Version=1.0.0.0'),
        0x05, ...i32(1), ...varStr('CMN_Graph_2D.GraphInfo'),
        ...i32(3), ...varStr('m_Type'), ...varStr('m_PointCountInterpolation'), ...varStr('m_ListPoint'),
        0x02, 0x00, 0x02, 0x08, ...i32(2), 0x09, ...i32(20), ...i32(0), 0x09, ...i32(30),
        0x05, ...i32(20), ...varStr('CMN_Graph_2D.GraphType'), ...i32(1), ...varStr('value__'), 0x00, 0x08, ...i32(2), ...i32(4),
        0x04, ...i32(30), ...varStr('System.Collections.Generic.List`1[[CMN_Graph_2D.PointD]]'),
        ...i32(2), ...varStr('_items'), ...varStr('_size'), 0x05, 0x00, 0x08, 0x09, ...i32(40), ...i32(4),
        0x10, ...i32(40), ...i32(4), 0x09, ...i32(100), 0x09, ...i32(101), 0x09, ...i32(102), 0x09, ...i32(103),
        0x05, ...i32(100), ...varStr('CMN_Graph_2D.PointD'), ...i32(2), ...varStr('x'), ...varStr('y'),
        0x00, 0x00, 0x06, 0x06, ...i32(2), ...f64(1000), ...f64(10),
        0x01, ...i32(101), ...i32(100), ...f64(5000), ...f64(10),
        0x01, ...i32(102), ...i32(100), ...f64(12000), ...f64(10),
        0x01, ...i32(103), ...i32(100), ...f64(15000), ...f64(10),
        0x0b,
      ];
      const sRangeGate = [
        ...nrbfHeader(),
        0x0c, ...i32(2), ...varStr('CTG_Gate_RDC, Version=1.0.0.0'),
        0x05, ...i32(1), ...varStr('CTG_Gate_RDC.GateInfo'),
        ...i32(4), ...varStr('m_UID'), ...varStr('m_Name'), ...varStr('m_SignalX'), ...varStr('m_SignalY'),
        0x01, 0x01, 0x02, 0x02, ...i32(2),
        0x06, ...i32(10), ...varStr('r1'), 0x06, ...i32(11), ...varStr('PosRange'),
        0x09, ...i32(20), 0x0a,
        0x05, ...i32(20), ...varStr('CTG_Cytometer_RDC.SignalInfo'), ...i32(2), ...varStr('m_signalName'), ...varStr('m_RangeDeviceMax'),
        0x01, 0x00, 0x06, ...i32(2), 0x06, ...i32(30), ...varStr('B525-FITC-A'), ...f64(16777215),
        0x0b,
      ];

      const parsed = parseXit(
        new Uint8Array([
          ...xitModeStream(),
          ...sShared,
          ...makeCompStream('FITC', 'PE', 1.65, 0.25),
          ...makeCompStream('APC', 'APC-Cy7', 1.65, 0.25),
          ...sEllGraph,
          ...sEllGate,
          ...sRangeGraph,
          ...sRangeGate,
        ]),
        'adversarial.xit',
      );

      // All 3 signals retain -A from shared SignalType.Area MemberReference
      expect(Object.keys(parsed.transforms).sort()).toEqual(['B525-FITC-A', 'R660-APC-A', 'Y585-PE-A']);
      // Negative m_Min=-10000 honored in LogicleScale
      const fitcTx = parsed.transforms['B525-FITC-A'];
      expect(fitcTx.type).toBe('logicle');
      if (fitcTx.type === 'logicle') {
        expect(new LogicleScale(fitcTx).inverse(0)).toBeCloseTo(-10000, 0);
      }

      // Fraction spillover (>1.5 off-diag, diag=1) NOT corrupted by 100x, and distinct channel pairs NOT deduped
      expect(parsed.spilloverMatrices).toHaveLength(2);
      expect(parsed.spilloverMatrices[0].spillover.matrix[0][1]).toBeCloseTo(1.65, 4);
      expect(parsed.spilloverMatrices[1].spillover.channels).toEqual(['APC-A', 'APC-Cy7-A']);

      // Log-axis ellipse evaluates in display space so geometric log center (3162, 3162) is INSIDE
      const ellGate = parsed.gates.find((g) => g.name === 'LogEll')!;
      expect(ellGate.coordinateSpace).toBe('display');
      const ds = makeDataset(
        [{ name: 'B525-FITC-A' }, { name: 'Y585-PE-A' }],
        [new Float32Array([3162]), new Float32Array([3162])],
      );
      expect(evaluateGateDag(ds, [ellGate], { transforms: parsed.transforms }).counts.get(ellGate.id)).toBe(1);

      // 1D range gate uses pts.slice(0, 2), not widened by trailing anchor points
      const rGate = parsed.gates.find((g) => g.name === 'PosRange')!;
      expect(rGate.type === 'range' && [rGate.min, rGate.max]).toEqual([1000, 5000]);
    });
  });
});
