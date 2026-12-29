import { generatePbmcStarterBundle } from '@flowcyto/cyto-data';
import { describe, expect, it } from 'vitest';
import {
  applyCompensation,
  buildAcsTocXml,
  createEmptyWorkspace,
  evaluateGateDag,
  forwardTransformValue,
  listAcsFcsKeys,
  LogicleScale,
  migrateWorkspace,
  normalizeLogicleParams,
  parseAcs,
  parseAcsTocXml,
  parseCompensationMatrixText,
  parseFcs,
  parseGatingMl,
  parseWorkspaceJson,
  parseWsp,
  serializeWorkspaceJson,
  verifyGatingReproducibility,
  writeAcs,
  writeCompensationMatrixText,
  writeFcs,
  writeGatingMl,
  writeWsp,
  type FcsDataset,
  type GateNode,
  type TransformSpec,
} from '../src/index.js';

const enc = new TextEncoder();

describe('Interop stress-test regressions (FlowJo v10/v9, Gating-ML 2.0/1.5, Matrices, Workspace, ACS)', () => {
  describe('1. FlowJo v10 accuracy (display polygons, negative biex width, Time gain, CurlyQuad, ellipse roundtrip)', () => {
    it('evaluates FlowJo v10 nonlinear PolygonGate in transformed display space', () => {
      // Construct synthetic dataset where raw-space straight chord diverges from Logicle display-space diagonal
      const logicle: TransformSpec = { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 };
      const scale = new LogicleScale(logicle);
      // Triangle in display space: (0.2, 0.2), (0.9, 0.2), (0.9, 0.9)
      // Raw coords of vertices:
      const v0: [number, number] = [scale.inverse(0.2), scale.inverse(0.2)];
      const v1: [number, number] = [scale.inverse(0.9), scale.inverse(0.2)];
      const v2: [number, number] = [scale.inverse(0.9), scale.inverse(0.9)];
      // Point at display (0.55, 0.54) is strictly INSIDE display-space triangle (below y=x diagonal),
      // but in raw space (x ~ 2500, y ~ 2300) lies well ABOVE the raw chord from v0 (~40) to v2 (~100,000)!
      const testInsideRawX = scale.inverse(0.55);
      const testInsideRawY = scale.inverse(0.54);
      const testOutsideRawX = scale.inverse(0.54);
      const testOutsideRawY = scale.inverse(0.56);

      const ds: FcsDataset = {
        version: 'FCS3.1',
        keywords: { $PAR: '2', $TOT: '2' },
        channels: [
          {
            index: 1,
            name: 'FITC-A',
            stain: 'CD3',
            label: 'CD3 (FITC-A)',
            range: 262144,
            bits: 32,
            amplification: [0, 0],
            gain: 1,
            isScatterOrTime: false,
          },
          {
            index: 2,
            name: 'PE-A',
            stain: 'CD4',
            label: 'CD4 (PE-A)',
            range: 262144,
            bits: 32,
            amplification: [0, 0],
            gain: 1,
            isScatterOrTime: false,
          },
        ],
        columns: [
          new Float32Array([testInsideRawX, testOutsideRawX]),
          new Float32Array([testInsideRawY, testOutsideRawY]),
        ],
        eventCount: 2,
        modality: 'conventional',
        byteOrder: 'LE',
        dataType: 'F',
        delimiter: '/',
        sampleName: 'PolySpace.fcs',
      };

      const wsp = `<?xml version="1.0" encoding="UTF-8"?>
<Workspace version="20.0"
  xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
  <SampleList>
    <Sample>
      <DataSet uri="file:///PolySpace.fcs" sampleID="1"/>
      <Transformations>
        <transforms:biex transforms:length="256" transforms:maxRange="262144" transforms:neg="0" transforms:width="-100" transforms:pos="4.5">
          <data-type:parameter data-type:name="FITC-A"/>
        </transforms:biex>
        <transforms:biex transforms:length="256" transforms:maxRange="262144" transforms:neg="0" transforms:width="-100" transforms:pos="4.5">
          <data-type:parameter data-type:name="PE-A"/>
        </transforms:biex>
      </Transformations>
      <SampleNode name="PolySpace.fcs" sampleID="1">
        <Subpopulations>
          <Population name="CD3+">
            <Gate gating:id="g_cd3">
              <gating:PolygonGate gating:id="g_cd3">
                <gating:dimension><data-type:fcs-dimension data-type:name="FITC-A"/></gating:dimension>
                <gating:dimension><data-type:fcs-dimension data-type:name="PE-A"/></gating:dimension>
                <gating:vertex><gating:coordinate data-type:value="${v0[0]}"/><gating:coordinate data-type:value="${v0[1]}"/></gating:vertex>
                <gating:vertex><gating:coordinate data-type:value="${v1[0]}"/><gating:coordinate data-type:value="${v1[1]}"/></gating:vertex>
                <gating:vertex><gating:coordinate data-type:value="${v2[0]}"/><gating:coordinate data-type:value="${v2[1]}"/></gating:vertex>
              </gating:PolygonGate>
            </Gate>
          </Population>
        </Subpopulations>
      </SampleNode>
    </Sample>
  </SampleList>
</Workspace>`;

      const parsed = parseWsp(wsp);
      const poly = parsed.gates[0];
      expect(poly.coordinateSpace).toBe('display');
      expect(poly.xTransform?.type).toBe('logicle');
      expect(poly.yTransform?.type).toBe('logicle');
      const ev = evaluateGateDag(ds, parsed.gates, { transforms: parsed.transforms });
      expect(ev.counts.get('g_cd3')).toBe(1);
      expect(ev.masks.get('g_cd3')![0]).toBe(1);
      expect(ev.masks.get('g_cd3')![1]).toBe(0);
    });

    it('fixes normalizeLogicleParams for FlowJo default pos=4.41854 negative width (-10, -7.943282) and negative A', () => {
      // FlowJo v10 universal default: maxRange=262144, pos=4.418539922, width=-10, neg=0 -> W=0.5 (not 0!)
      const fjDefault = normalizeLogicleParams(262144, -10, 4.418539922, 0);
      expect(fjDefault.W).toBeCloseTo(0.5, 4);
      expect(fjDefault.A).toBe(0);
      expect(() => new LogicleScale(fjDefault)).not.toThrow();

      // FlowJo Biex LUT reference: width=-7.943282, pos=4.418540, neg=1.0 -> W=0.45 (not 0!)
      const fjLut = normalizeLogicleParams(262144.000029, -7.943282, 4.41854, 1.0);
      expect(fjLut.W).toBeCloseTo(0.45, 3);
      expect(fjLut.A).toBeCloseTo(1.0, 5);
      expect(() => new LogicleScale(fjLut)).not.toThrow();

      // Negative A preserved when W > 0
      const negA = normalizeLogicleParams(262144, -10, 4.418539922, -0.4);
      expect(negA.W).toBeCloseTo(0.5, 4);
      expect(negA.A).toBeCloseTo(-0.4, 5);
      expect(() => new LogicleScale(negA)).not.toThrow();
    });

    it('applies FlowJo Time <transforms:linear gain="..."> over $TIMESTEP fallback', () => {
      const wspWithGain = `<?xml version="1.0" encoding="UTF-8"?>
<Workspace version="20.0"
  xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
  <SampleList>
    <Sample>
      <DataSet uri="file:///E05.fcs" sampleID="1"/>
      <Keywords><Keyword name="$TIMESTEP" value="0.01"/></Keywords>
      <Transformations>
        <transforms:linear transforms:minRange="1.021415373" transforms:maxRange="102.654811" transforms:gain="0.0102654811">
          <data-type:parameter data-type:name="Time"/>
        </transforms:linear>
      </Transformations>
      <SampleNode name="E05.fcs" sampleID="1">
        <Subpopulations>
          <Population name="Time">
            <Gate gating:id="g_time">
              <gating:RectangleGate gating:id="g_time">
                <gating:dimension gating:min="1.02654811" gating:max="51.3274055"><data-type:fcs-dimension data-type:name="Time"/></gating:dimension>
                <gating:dimension gating:min="0" gating:max="262144"><data-type:fcs-dimension data-type:name="FSC-A"/></gating:dimension>
              </gating:RectangleGate>
            </Gate>
          </Population>
        </Subpopulations>
      </SampleNode>
    </Sample>
  </SampleList>
</Workspace>`;
      const parsed = parseWsp(wspWithGain);
      const timeTx = parsed.transforms['Time'];
      expect(timeTx?.type).toBe('linear');
      if (timeTx?.type === 'linear') {
        // Gain is folded into [min, max] (ticks) and cleared so forwardTransformValue never applies gain^2
        expect(timeTx.gain).toBeUndefined();
        // 1.021415373 / 0.0102654811 === 99.5 exact
        expect(timeTx.min).toBeCloseTo(99.5, 4);
        expect(timeTx.max).toBeCloseTo(10000, 4);
      }
      const timeGate = parsed.gates[0];
      expect(timeGate.type).toBe('rectangle');
      if (timeGate.type === 'rectangle') {
        expect(timeGate.xMin).toBeCloseTo(100, 4);
        expect(timeGate.xMax).toBeCloseTo(5000, 4);
      }
    });

    it('handles FlowJo <CurlyQuad> container node cleanly without throwing', () => {
      const curlyContainerWsp = `<?xml version="1.0" encoding="UTF-8"?>
<Workspace version="20.0"
  xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
  <SampleList>
    <Sample>
      <DataSet uri="file:///S1.fcs" sampleID="1"/>
      <SampleNode name="S1.fcs" sampleID="1">
        <Subpopulations>
          <CurlyQuad name="CD4_CD8_Curly">
            <Subpopulations>
              <Population name="Q2_DP">
                <Gate gating:id="g_dp">
                  <gating:RectangleGate gating:id="g_dp">
                    <gating:dimension gating:min="1000"><data-type:fcs-dimension data-type:name="FITC-A"/></gating:dimension>
                    <gating:dimension gating:min="1000"><data-type:fcs-dimension data-type:name="PE-A"/></gating:dimension>
                  </gating:RectangleGate>
                </Gate>
              </Population>
            </Subpopulations>
          </CurlyQuad>
        </Subpopulations>
      </SampleNode>
    </Sample>
  </SampleList>
</Workspace>`;
      const parsed = parseWsp(curlyContainerWsp);
      expect(parsed.gates).toHaveLength(1);
      expect(parsed.gates[0].id).toBe('g_dp');
      expect(parsed.gates[0].parentId).toBeNull();
    });

    it('achieves 0-event writeWsp -> parseWsp roundtrip drift on nonlinear EllipsoidGate', () => {
      const ds = parseFcs(generatePbmcStarterBundle(1500).files['PBMC_Healthy_Donor1.fcs']);
      const transforms: Record<string, TransformSpec> = {
        'FITC-A': { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
        'PE-A': { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
      };
      const gates: GateNode[] = [
        {
          id: 'nl_ellipse',
          name: 'Logicle Ellipse',
          parentId: null,
          type: 'ellipse',
          xChannel: 'FITC-A',
          yChannel: 'PE-A',
          cx: 0.55,
          cy: 0.48,
          rx: 0.22,
          ry: 0.14,
          angleRad: 0.35,
          coordinateSpace: 'display',
          xTransform: transforms['FITC-A'],
          yTransform: transforms['PE-A'],
        },
      ];
      const before = evaluateGateDag(ds, gates, { transforms });
      expect(before.counts.get('nl_ellipse')!).toBeGreaterThan(50);

      const wspXml = writeWsp({ samples: [{ name: ds.sampleName, gates, transforms }] });
      expect(wspXml).toContain('<gating:EllipsoidGate');
      expect(wspXml).toContain('<gating:foci>');
      const rt = parseWsp(wspXml);
      const after = evaluateGateDag(ds, rt.gates, { transforms: rt.transforms });
      expect(after.counts.get('nl_ellipse')).toBe(before.counts.get('nl_ellipse'));
    });
  });

  describe('2. writeGatingMl roundtrip fidelity & parentId: "root" normalization', () => {
    it('preserves Time flin transform and nonlinear display PolygonGate with 0-event roundtrip drift', () => {
      const bundle = generatePbmcStarterBundle(1200);
      const raw = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
      const ds: FcsDataset = {
        ...applyCompensation(raw, raw.spillover!),
        timestep: 0.01,
      };
      // Populate Time channel in raw ticks 0..7200 (0..72s at timestep=0.01)
      const timeIdx = ds.channels.findIndex((c) => /^time$/i.test(c.name));
      if (timeIdx >= 0) {
        for (let i = 0; i < ds.eventCount; i++) {
          ds.columns[timeIdx][i] = (i / ds.eventCount) * 7000;
        }
      }

      const logicle: TransformSpec = { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 };
      const timeFlin: TransformSpec = { type: 'linear', min: 0, max: 72 };
      const gates: GateNode[] = [
        {
          id: 'g_time',
          name: 'TimeGate',
          parentId: null,
          type: 'range',
          xChannel: timeIdx >= 0 ? ds.channels[timeIdx].name : 'FSC-A',
          min: 0.1,
          max: 0.9,
          coordinateSpace: 'display',
          xTransform: timeIdx >= 0 ? timeFlin : { type: 'linear', min: 0, max: 262144 },
        },
        {
          id: 'g_nl_poly',
          name: 'CD3 Logicle Poly',
          parentId: 'g_time',
          type: 'polygon',
          xChannel: 'FITC-A',
          yChannel: 'PE-A',
          vertices: [
            [0.35, 0.1],
            [0.95, 0.15],
            [0.9, 0.85],
            [0.4, 0.75],
          ],
          coordinateSpace: 'display',
          xTransform: logicle,
          yTransform: logicle,
        },
      ];

      const verify = verifyGatingReproducibility({
        dataset: ds,
        gates,
        transforms: { 'FITC-A': logicle, 'PE-A': logicle },
      });
      expect(verify.passed).toBe(true);
      expect(verify.checks.gatingMlRoundtrip.passed).toBe(true);
      expect(verify.checks.gatingMlRoundtrip.maxEventDrift).toBe(0);
    });

    it('normalizes parentId === "root" to null in writeGatingMl and parseGatingMl without deleting the gate tree', () => {
      const gatesWithRootParent: GateNode[] = [
        {
          id: 'g_top',
          name: 'Top Gate',
          parentId: 'root',
          type: 'range',
          xChannel: 'FSC-A',
          min: 10000,
          max: 200000,
          coordinateSpace: 'raw',
        },
        {
          id: 'g_child',
          name: 'Child Gate',
          parentId: 'g_top',
          type: 'range',
          xChannel: 'SSC-A',
          min: 5000,
          max: 150000,
          coordinateSpace: 'raw',
        },
      ];
      const xml = writeGatingMl(gatesWithRootParent);
      expect(xml).not.toContain('parent_id="root"');
      const reparsed = parseGatingMl(xml);
      expect(reparsed.gates.map((g) => g.id)).toEqual(['g_top', 'g_child']);
      expect(reparsed.gates[0].parentId).toBeNull();
      expect(reparsed.gates[1].parentId).toBe('g_top');

      // Also parse external Gating-ML that literally has gating:parent_id="root"
      const externalRootXml = `<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating" xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
  <gating:RectangleGate gating:id="ext_top" gating:parent_id="root">
    <gating:dimension gating:min="100" gating:max="500"><data-type:fcs-dimension data-type:name="FSC-A"/></gating:dimension>
  </gating:RectangleGate>
  <gating:RectangleGate gating:id="ext_sub" gating:parent_id="ext_top">
    <gating:dimension gating:min="100" gating:max="500"><data-type:fcs-dimension data-type:name="SSC-A"/></gating:dimension>
  </gating:RectangleGate>
</gating:Gating-ML>`;
      const parsedExt = parseGatingMl(externalRootXml);
      expect(parsedExt.gates.map((g) => g.id)).toEqual(['ext_top', 'ext_sub']);
      expect(parsedExt.gates[0].parentId).toBeNull();
    });
  });

  describe('3. ISAC Gating-ML 2.0 & 1.5 completeness', () => {
    it('supports halfOpenMax, 3D EllipsoidGate, use-as-complement, spectrumMatrix, hyperlog, boundMin/Max, 3D Rect, multi-val/3D Quad, fratio, Cytobank names, and Gating-ML 1.5 parameter', () => {
      const gml2 = `<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML
  xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes"
  xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations">
  <transforms:transformation transforms:id="tx_hyper" transforms:boundMin="0.05" transforms:boundMax="0.95">
    <transforms:hyperlog transforms:T="262144" transforms:W="0.5" transforms:M="4.5" transforms:A="0"/>
  </transforms:transformation>
  <transforms:transformation transforms:id="tx_ratio">
    <transforms:fratio transforms:A="1" transforms:B="0" transforms:C="0">
      <data-type:fcs-dimension data-type:name="FSC-A"/>
      <data-type:fcs-dimension data-type:name="SSC-A"/>
    </transforms:fratio>
  </transforms:transformation>
  <transforms:spectrumMatrix transforms:id="MySpill">
    <transforms:fluorochromes>
      <data-type:fcs-dimension data-type:name="FITC"/>
      <data-type:fcs-dimension data-type:name="PE"/>
    </transforms:fluorochromes>
    <transforms:detectors>
      <data-type:fcs-dimension data-type:name="FL1-H"/>
      <data-type:fcs-dimension data-type:name="FL2-H"/>
    </transforms:detectors>
    <transforms:spectrum>
      <transforms:coefficient transforms:value="1.0"/>
      <transforms:coefficient transforms:value="0.12"/>
    </transforms:spectrum>
    <transforms:spectrum>
      <transforms:coefficient transforms:value="0.03"/>
      <transforms:coefficient transforms:value="1.0"/>
    </transforms:spectrum>
  </transforms:spectrumMatrix>

  <gating:RectangleGate gating:id="rect_3d">
    <data-type:custom_info><cytobank><name>Cytobank 3D Cube</name></cytobank></data-type:custom_info>
    <gating:dimension gating:min="0.1" gating:max="0.9" gating:transformation-ref="tx_hyper" gating:compensation-ref="MySpill">
      <data-type:fcs-dimension data-type:name="PE"/>
    </gating:dimension>
    <gating:dimension gating:min="10" gating:max="90">
      <data-type:fcs-dimension data-type:name="FSC-A"/>
    </gating:dimension>
    <gating:dimension gating:min="20" gating:max="80">
      <data-type:fcs-dimension data-type:name="SSC-A"/>
    </gating:dimension>
  </gating:RectangleGate>

  <gating:EllipsoidGate gating:id="ell_3d">
    <gating:dimension><data-type:fcs-dimension data-type:name="FSC-A"/></gating:dimension>
    <gating:dimension><data-type:fcs-dimension data-type:name="SSC-A"/></gating:dimension>
    <gating:dimension><data-type:fcs-dimension data-type:name="FL1-H"/></gating:dimension>
    <gating:mean>
      <gating:coordinate data-type:value="100"/>
      <gating:coordinate data-type:value="200"/>
      <gating:coordinate data-type:value="300"/>
    </gating:mean>
    <gating:covarianceMatrix>
      <gating:row><gating:entry data-type:value="25"/><gating:entry data-type:value="7.5"/><gating:entry data-type:value="0"/></gating:row>
      <gating:row><gating:entry data-type:value="7.5"/><gating:entry data-type:value="7"/><gating:entry data-type:value="0"/></gating:row>
      <gating:row><gating:entry data-type:value="0"/><gating:entry data-type:value="0"/><gating:entry data-type:value="5"/></gating:row>
    </gating:covarianceMatrix>
    <gating:distanceSquare data-type:value="100"/>
  </gating:EllipsoidGate>

  <gating:QuadrantGate gating:id="quad_3d_multival">
    <gating:divider gating:id="d_fsc"><data-type:fcs-dimension data-type:name="FSC-A"/><gating:value>20</gating:value><gating:value>70</gating:value></gating:divider>
    <gating:divider gating:id="d_ssc"><data-type:fcs-dimension data-type:name="SSC-A"/><gating:value>50</gating:value></gating:divider>
    <gating:divider gating:id="d_fl1"><data-type:fcs-dimension data-type:name="FL1-H"/><gating:value>100</gating:value></gating:divider>
    <gating:Quadrant gating:id="q_mid_3d">
      <data-type:custom_info><cytobank><name>FSC_mid SSC_lo FL1_hi</name></cytobank></data-type:custom_info>
      <gating:position gating:divider_ref="d_fsc" gating:location="45"/>
      <gating:position gating:divider_ref="d_ssc" gating:location="10"/>
      <gating:position gating:divider_ref="d_fl1" gating:location="200"/>
    </gating:Quadrant>
    <gating:Quadrant gating:id="q_partial">
      <gating:position gating:divider_ref="d_fsc" gating:location="80"/>
    </gating:Quadrant>
  </gating:QuadrantGate>

  <gating:RectangleGate gating:id="rat_range">
    <gating:dimension gating:min="0.5" gating:max="2.0"><data-type:new-dimension data-type:transformation-ref="tx_ratio"/></gating:dimension>
  </gating:RectangleGate>

  <gating:BooleanGate gating:id="bool_comp">
    <gating:and>
      <gating:gateReference gating:ref="rect_3d"/>
      <gating:gateReference gating:ref="q_partial" gating:use-as-complement="true"/>
    </gating:and>
  </gating:BooleanGate>
</gating:Gating-ML>`;

      const doc = parseGatingMl(gml2);

      // Native Bagwell Hyperlog preserved with boundMin/boundMax
      expect(doc.transforms.tx_hyper?.type).toBe('hyperlog');
      expect(doc.transforms.tx_hyper?.boundMin).toBeCloseTo(0.05, 6);
      expect(doc.transforms.tx_hyper?.boundMax).toBeCloseTo(0.95, 6);

      // spectrumMatrix extracted & fluorochrome PE resolved to detector FL2-H
      expect(doc.spilloverMatrices).toHaveLength(1);
      expect(doc.spilloverMatrices![0].spillover.channels).toEqual(['FL1-H', 'FL2-H']);

      const rect3d = doc.gates.find((g) => g.id === 'rect_3d')!;
      expect(rect3d.name).toBe('Cytobank 3D Cube');
      expect(rect3d.halfOpenMax).toBe(true);
      expect(rect3d.compensationRef).toBe('MySpill');
      expect(rect3d.type === 'rectangle' && rect3d.xChannel).toBe('FL2-H');
      expect(rect3d.extraDimensions).toHaveLength(1);
      expect(rect3d.extraDimensions![0]).toMatchObject({ channel: 'SSC-A', min: 20, max: 80 });

      // 3D EllipsoidGate parsed without crashing into ndEllipsoid & roundtrips cleanly
      const ell3d = doc.gates.find((g) => g.id === 'ell_3d')!;
      expect(ell3d.ndEllipsoid?.channels).toEqual(['FSC-A', 'SSC-A', 'FL1-H']);
      expect(ell3d.ndEllipsoid?.mean).toEqual([100, 200, 300]);
      expect(ell3d.ndEllipsoid?.covariance).toHaveLength(3);
      expect(ell3d.ndEllipsoid?.distanceSquare).toBe(100);
      const ellRt = parseGatingMl(writeGatingMl([ell3d])).gates[0];
      expect(ellRt.ndEllipsoid?.mean).toEqual([100, 200, 300]);

      // Multi-value & 3D QuadrantGate + partial-position QuadrantGate
      const qMid = doc.gates.find((g) => g.id === 'q_mid_3d')!;
      expect(qMid.name).toBe('FSC_mid SSC_lo FL1_hi');
      expect(qMid.type).toBe('rectangle');
      if (qMid.type === 'rectangle') {
        expect(qMid.xMin).toBe(20);
        expect(qMid.xMax).toBe(70);
        expect(qMid.yMin).toBe(-Infinity);
        expect(qMid.yMax).toBe(50);
        expect(qMid.extraDimensions).toHaveLength(1);
        expect(qMid.extraDimensions![0]).toMatchObject({ channel: 'FL1-H', min: 100, max: Infinity });
      }
      const qPartial = doc.gates.find((g) => g.id === 'q_partial')!;
      expect(qPartial.type).toBe('range');
      if (qPartial.type === 'range') {
        expect(qPartial.xChannel).toBe('FSC-A');
        expect(qPartial.min).toBe(70);
        expect(qPartial.max).toBe(Infinity);
      }

      // fratio / new-dimension parsed (never emits bogus "X")
      expect(doc.ratioTransforms?.tx_ratio).toMatchObject({ numerator: 'FSC-A', denominator: 'SSC-A' });
      const ratGate = doc.gates.find((g) => g.id === 'rat_range')!;
      expect(ratGate.type === 'range' && ratGate.xChannel).toContain('fratio(');
      expect(ratGate.type === 'range' && ratGate.xChannel).not.toBe('X');

      // use-as-complement lowered to a single NOT helper (no double-negation complement: true)
      const compHelper = doc.gates.find((g) => g.id === 'bool_comp__comp_1');
      expect(compHelper).toBeDefined();
      expect(compHelper?.type === 'boolean' && compHelper.op).toBe('NOT');
      expect(compHelper?.complement).toBeUndefined();

      // Gating-ML 1.5 <data-type:parameter>
      const gml15 = `<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML xmlns:gating="http://www.isac-net.org/std/Gating-ML/v1.5/gating" xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v1.5/datatypes">
  <gating:RectangleGate gating:id="g15">
    <gating:dimension gating:min="10" gating:max="90"><data-type:parameter data-type:name="FSC-A"/></gating:dimension>
  </gating:RectangleGate>
</gating:Gating-ML>`;
      const parsed15 = parseGatingMl(gml15);
      expect(parsed15.gates).toHaveLength(1);
      expect(parsed15.gates[0].type === 'range' && parsed15.gates[0].xChannel).toBe('FSC-A');
    });

    it('evaluates use-as-complement="true" BooleanGate accurately against synthetic events', () => {
      const ds: FcsDataset = {
        version: 'FCS3.1',
        keywords: { $PAR: '2', $TOT: '4' },
        channels: [
          { index: 1, name: 'A', stain: '', label: 'A', range: 100, bits: 32, amplification: [0, 0], gain: 1, isScatterOrTime: true },
          { index: 2, name: 'B', stain: '', label: 'B', range: 100, bits: 32, amplification: [0, 0], gain: 1, isScatterOrTime: true },
        ],
        columns: [new Float32Array([10, 80, 80, 10]), new Float32Array([10, 10, 80, 80])],
        eventCount: 4,
        modality: 'conventional',
        byteOrder: 'LE',
        dataType: 'F',
        delimiter: '/',
        sampleName: 'CompBool.fcs',
      };
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating" xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
  <gating:RectangleGate gating:id="gA"><gating:dimension gating:min="50"><data-type:fcs-dimension data-type:name="A"/></gating:dimension></gating:RectangleGate>
  <gating:RectangleGate gating:id="gB"><gating:dimension gating:min="50"><data-type:fcs-dimension data-type:name="B"/></gating:dimension></gating:RectangleGate>
  <gating:BooleanGate gating:id="andNotB">
    <gating:and>
      <gating:gateReference gating:ref="gA"/>
      <gating:gateReference gating:ref="gB" gating:use-as-complement="true"/>
    </gating:and>
  </gating:BooleanGate>
  <gating:BooleanGate gating:id="notNotB">
    <gating:not>
      <gating:gateReference gating:ref="gB" gating:use-as-complement="true"/>
    </gating:not>
  </gating:BooleanGate>
</gating:Gating-ML>`;
      const parsed = parseGatingMl(xml);
      const ev = evaluateGateDag(ds, parsed.gates);
      // Event 1: A=80, B=10 -> A AND NOT B = [0, 1, 0, 0] (1 event)
      expect(ev.counts.get('andNotB')).toBe(1);
      expect(Array.from(ev.masks.get('andNotB')!)).toEqual([0, 1, 0, 0]);
      // NOT(NOT B) === B = [0, 0, 1, 1] (2 events: indices 2, 3)
      expect(ev.counts.get('notNotB')).toBe(2);
      expect(Array.from(ev.masks.get('notNotB')!)).toEqual([0, 0, 1, 1]);
    });
  });

  describe('4. FlowJo v9 XML (version="2.0") parsing & warnings', () => {
    it('parses FlowJo v9 gate hierarchies, CompensationMatrix, and emits explicit warnings for unsupported constructs', () => {
      const fjV9Xml = `<?xml version="1.0" encoding="UTF-8"?>
<Workspace version="2.0" flowJoVersion="9.5.2">
  <CompensationMatrices>
    <CompensationMatrix name="V9_Comp" prefix="&lt;" suffix="&gt;">
      <Channel name="FITC-A">
        <ChannelValue name="FITC-A" value="1.0"/>
        <ChannelValue name="PE-A" value="0.15"/>
      </Channel>
      <Channel name="PE-A">
        <ChannelValue name="FITC-A" value="0.02"/>
        <ChannelValue name="PE-A" value="1.0"/>
      </Channel>
    </CompensationMatrix>
  </CompensationMatrices>
  <SampleList>
    <Sample>
      <DataSet uri="file:///Donor_v9.fcs" sampleID="1"/>
      <CalibrationTable name="Legacy"/>
      <Population name="Live">
        <PolygonGate>
          <Polygon xAxisName="FSC-A" yAxisName="SSC-A">
            <Polygon>
              <Vertex x="100" y="50"/>
              <Vertex x="900" y="50"/>
              <Vertex x="900" y="800"/>
              <Vertex x="100" y="800"/>
            </Polygon>
          </Polygon>
        </PolygonGate>
        <Population name="CD3+">
          <Range xAxisName="FITC-A" min="500" max="100000"/>
          <Population name="LegacyQuad">
            <QuadGate/>
          </Population>
        </Population>
      </Population>
    </Sample>
  </SampleList>
</Workspace>`;

      const parsed = parseWsp(fjV9Xml);
      expect(parsed.samples).toHaveLength(1);
      expect(parsed.spilloverMatrices).toHaveLength(1);
      expect(parsed.spilloverMatrices[0].spillover.channels).toEqual(['FITC-A', 'PE-A']);
      expect(parsed.spilloverMatrices[0].spillover.matrix[0][1]).toBeCloseTo(0.15, 6);
      expect(parsed.gates).toHaveLength(2);
      expect(parsed.gates[0]).toMatchObject({ name: 'Live', type: 'polygon', xChannel: 'FSC-A', yChannel: 'SSC-A' });
      expect(parsed.gates[1]).toMatchObject({ name: 'CD3+', type: 'range', parentId: parsed.gates[0].id });
      expect(parsed.warnings?.some((w) => w.includes('QuadGate'))).toBe(true);
      expect(parsed.warnings?.some((w) => w.includes('CalibrationTable'))).toBe(true);
    });
  });

  describe('5. workspace.ts sampleGates preservation', () => {
    it('preserves sampleGates across migrateWorkspace and serializeWorkspaceJson/parseWorkspaceJson roundtrip', () => {
      const ws = createEmptyWorkspace('MultiSample');
      const g1: GateNode = { id: 'g1', name: 'T1', parentId: null, type: 'range', xChannel: 'Time', min: 10, max: 100, coordinateSpace: 'raw' };
      const g2: GateNode = { id: 'g2', name: 'T1', parentId: null, type: 'range', xChannel: 'Time', min: 20, max: 200, coordinateSpace: 'raw' };
      ws.gates = [g1];
      ws.sampleGates = { s1: [g1], s2: [g2] };
      const restored = parseWorkspaceJson(serializeWorkspaceJson(ws));
      expect(restored.sampleGates).toBeDefined();
      expect(restored.sampleGates?.s1[0].type === 'range' && restored.sampleGates.s1[0].min).toBe(10);
      expect(restored.sampleGates?.s2[0].type === 'range' && restored.sampleGates.s2[0].min).toBe(20);
    });
  });

  describe('6. matrices.ts hardening & interop', () => {
    it('aligns reordered CSV/TSV rows by row label (including Cytobank Comp_ prefix)', () => {
      const reorderedCsv = [
        ',FITC-A,PE-A,APC-A',
        'Comp_PE-A,0.01,1.0,0.05',
        'Comp_APC-A,0.00,0.02,1.0',
        'Comp_FITC-A,1.0,0.20,0.00',
      ].join('\n');
      const parsed = parseCompensationMatrixText(reorderedCsv);
      expect(parsed.channels).toEqual(['FITC-A', 'PE-A', 'APC-A']);
      expect(parsed.matrix).toEqual([
        [1.0, 0.2, 0.0],
        [0.01, 1.0, 0.05],
        [0.0, 0.02, 1.0],
      ]);
    });

    it('handles CR-only .mtx, space/semicolon/quoted-comma CSV, full precision, XML .mtx, spectrumMatrix, and FJ v9 CompensationMatrix', () => {
      // Classic Mac CR-only (\r) flowCore .mtx
      const crMtx = 'Lipo088\r<\t>\rFL1-H\tFL2-H\r1\t0.123456789\r0.02\t1\r';
      const parsedCr = parseCompensationMatrixText(crMtx);
      expect(parsedCr.channels).toEqual(['FL1-H', 'FL2-H']);
      expect(parsedCr.matrix[0][1]).toBeCloseTo(0.123456789, 9);

      // Semicolon-delimited European CSV
      const semiCsv = 'Channel;FITC-A;PE-A\nFITC-A;1;0.14\nPE-A;0.03;1\n';
      expect(parseCompensationMatrixText(semiCsv).matrix[0][1]).toBeCloseTo(0.14, 6);

      // Space-delimited R write.table
      const spaceTable = 'FL1-H FL2-H\n1 0.25\n0.04 1\n';
      expect(parseCompensationMatrixText(spaceTable).matrix[0][1]).toBeCloseTo(0.25, 6);

      // Quoted-comma channel names + full precision roundtrip (no toFixed(6) truncation!)
      const preciseSpill = {
        channels: ['FITC-A (488, 530/30)', 'PE-A (561, 585/15)'],
        matrix: [
          [1, 0.00000012345],
          [0.023456789, 1],
        ],
      };
      const csvOut = writeCompensationMatrixText(preciseSpill, 'csv');
      const csvRt = parseCompensationMatrixText(csvOut, 'csv');
      expect(csvRt.channels).toEqual(preciseSpill.channels);
      expect(csvRt.matrix[0][1]).toBeCloseTo(0.00000012345, 11);
      expect(csvRt.matrix[1][0]).toBeCloseTo(0.023456789, 9);

      // Explicit format: 'mtx' on FlowJo v10 XML .mtx
      const xmlMtx = writeCompensationMatrixText(preciseSpill, 'flowjo-xml');
      const parsedXmlMtx = parseCompensationMatrixText(xmlMtx, 'mtx');
      expect(parsedXmlMtx.channels).toEqual(preciseSpill.channels);

      // Rejects non-numeric garbage instead of silently coercing to 0
      expect(() => parseCompensationMatrixText('A,B\n1,abc\n0,1')).toThrow(/non-numeric/i);
    });

    it('rejects BD FACSDiva and WinList XML cleanly, fixes filename heuristics on TSV/XML, and avoids false-positive WSP override warnings', () => {
      expect(() =>
        migrateWorkspace({ fileName: 'PE_2.xml', content: '<bdfacs version="6.1.3"><experiment/></bdfacs>' }),
      ).toThrow(/BD FACSDiva/i);
      expect(() =>
        migrateWorkspace({ fileName: 'winlist.wlx', content: '<WinList version="8.0"/>' }),
      ).toThrow(/WinList/i);

      // Filename containing "cytobank" or "omiq" must NOT break TSV or XML content
      const tsvContent = 'Channel\tFITC-A\tPE-A\nFITC-A\t1\t0.1\nPE-A\t0.02\t1\n';
      const migTsv = migrateWorkspace({ fileName: 'cytobank_comp.tsv', content: tsvContent });
      expect(migTsv.importedMatrices).toBe(1);
      expect(migTsv.workspace.compensationMatrices[0].spillover[0][1]).toBeCloseTo(0.1, 6);

      const xmlContent = writeCompensationMatrixText({ channels: ['FITC-A', 'PE-A'], matrix: [[1, 0.1], [0.02, 1]] }, 'flowjo-xml');
      const migXml = migrateWorkspace({ fileName: 'cytobank_spillover.xml', content: xmlContent });
      expect(migXml.importedMatrices).toBe(1);

      // Two samples with identical geometry but different FlowJo random gating:id must produce 0 override warnings
      const identicalGeomWsp = `<?xml version="1.0" encoding="UTF-8"?>
<Workspace version="20.0" xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating" xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
  <SampleList>
    <Sample><DataSet uri="file:///S1.fcs" sampleID="1"/><SampleNode name="S1.fcs" sampleID="1"><Subpopulations>
      <Population name="Cells"><Gate gating:id="rand_id_1"><gating:RectangleGate gating:id="rand_id_1"><gating:dimension gating:min="10" gating:max="90"><data-type:fcs-dimension data-type:name="FSC-A"/></gating:dimension></gating:RectangleGate></Gate></Population>
    </Subpopulations></SampleNode></Sample>
    <Sample><DataSet uri="file:///S2.fcs" sampleID="2"/><SampleNode name="S2.fcs" sampleID="2"><Subpopulations>
      <Population name="Cells"><Gate gating:id="rand_id_999"><gating:RectangleGate gating:id="rand_id_999"><gating:dimension gating:min="10" gating:max="90"><data-type:fcs-dimension data-type:name="FSC-A"/></gating:dimension></gating:RectangleGate></Gate></Population>
    </Subpopulations></SampleNode></Sample>
  </SampleList>
</Workspace>`;
      const migSame = migrateWorkspace({ fileName: 'same_geom.wsp', content: identicalGeomWsp });
      expect(migSame.warnings).toEqual([]);
      expect(migSame.workspace.sampleGates).toBeDefined();
    });
  });

  describe('7. acs.ts XSD conformance, associations, magic-byte FCS, nested __MACOSX, and ISAC URIs', () => {
    it('omits XSD-invalid version="1.0", preserves associations, labels extensionless FCS, excludes .DS_Store & nested __MACOSX/', () => {
      const fcsBytes = writeFcs(parseFcs(generatePbmcStarterBundle(20).files['PBMC_Healthy_Donor1.fcs']));
      const acsBytes = writeAcs(
        {
          'experiments/3637/fcs_files/16567': fcsBytes,
          'gating/panel.xml': enc.encode('<gating:Gating-ML/>'),
          '.DS_Store': enc.encode('junk'),
          'plate1/__MACOSX/._16567.fcs': fcsBytes,
          'plate1/__MACOSX/ghost.fcs': fcsBytes,
        },
        { 'experiments/3637/fcs_files/16567': 'Primary tube' },
        {
          associations: {
            'experiments/3637/fcs_files/16567': [{ with: 'file:///gating/panel.xml', relationship: 'gating' }],
          },
        },
      );

      const parsed = parseAcs(acsBytes);
      // XSD-valid TOC1.xml: no version="1.0" attribute on <toc:TOC>
      expect(parsed.tocXml).not.toMatch(/<toc:TOC[^>]*version=/);
      expect(parsed.tocXml).toContain('<toc:TOC xmlns:toc="http://www.isac-net.org/std/ACS/1.0/toc/">');

      // macOS junk excluded from files and TOC
      expect(Object.keys(parsed.files)).toEqual(['experiments/3637/fcs_files/16567', 'gating/panel.xml']);
      expect(listAcsFcsKeys(parsed)).toEqual(['experiments/3637/fcs_files/16567']);

      // Extensionless FCS detected via magic bytes & associations preserved
      const fcsToc = parsed.tocEntries.find((e) => e.uri === 'experiments/3637/fcs_files/16567')!;
      expect(fcsToc.mimeType).toBe('application/vnd.isac.fcs');
      expect(fcsToc.description).toBe('Primary tube');
      expect(fcsToc.associations).toEqual([{ with: 'file:///gating/panel.xml', relationship: 'gating' }]);
      const gmlToc = parsed.tocEntries.find((e) => e.uri === 'gating/panel.xml')!;
      expect(gmlToc.mimeType).toBe('application/vnd.isac.gating-ml+xml');

      // listAcsFcsKeys also filters nested __MACOSX/ on externally crafted archives
      const fakeExternalArchive = {
        tocXml: '',
        tocEntries: [],
        files: {
          'plate1/__MACOSX/07-Well-A2.fcs': fcsBytes,
          'plate1/07-Well-A2.fcs': fcsBytes,
        },
      };
      expect(listAcsFcsKeys(fakeExternalArchive)).toEqual(['plate1/07-Well-A2.fcs']);
    });

    it('accepts ISAC-legal http/https citation URIs, urn URIs, and FlowJo unencoded % in parseAcsTocXml', () => {
      const toc = `<?xml version="1.0" encoding="UTF-8"?>
<toc:TOC xmlns:toc="http://www.isac-net.org/std/ACS/1.0/toc/">
  <toc:file toc:URI="https://doi.org/10.5281/zenodo.12826667" toc:mimeType="text/html"/>
  <toc:file toc:URI="http://isac-net.org/std/ACS/1.0" toc:mimeType="text/plain"/>
  <toc:file toc:URI="urn:issn:1552-4957"/>
  <toc:file toc:URI="file:///100%_stained.fcs" toc:mimeType="application/vnd.isac.fcs"/>
</toc:TOC>`;
      const entries = parseAcsTocXml(toc);
      expect(entries.map((e) => e.uri)).toEqual([
        'https://doi.org/10.5281/zenodo.12826667',
        'http://isac-net.org/std/ACS/1.0',
        'urn:issn:1552-4957',
        '100%_stained.fcs',
      ]);
      // Roundtrip through buildAcsTocXml preserves external URIs without prepending file:///
      const rebuilt = buildAcsTocXml(entries);
      expect(rebuilt).toContain('toc:URI="https://doi.org/10.5281/zenodo.12826667"');
      expect(rebuilt).toContain('toc:URI="urn:issn:1552-4957"');
      expect(rebuilt).not.toMatch(/<toc:TOC[^>]*version=/);
    });
  });
});
