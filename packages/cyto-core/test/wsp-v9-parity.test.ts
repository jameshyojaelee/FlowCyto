import { describe, expect, it } from 'vitest';
import {
  applyCompensation,
  buildCompensationMatrix,
  evaluateGateDag,
  LogicleScale,
  migrateWorkspace,
  parseWsp,
  resolveChannelIndex,
  type FcsDataset,
} from '../src/index.js';

function makeSyntheticV9Dataset(
  channelNames: string[],
  columns: Float32Array[],
): FcsDataset {
  const eventCount = columns[0]?.length ?? 0;
  return {
    version: 'FCS3.0',
    keywords: {
      $PAR: String(channelNames.length),
      $TOT: String(eventCount),
      $DATATYPE: 'F',
      $BYTEORD: '4,3,2,1',
    },
    channels: channelNames.map((name, i) => ({
      index: i + 1,
      name,
      stain: '',
      label: name,
      range: 262144,
      bits: 32,
      dataType: 'F',
      amplification: [0, 0],
      gain: 1,
      isScatterOrTime: /^(?:FSC|SSC|Time)/i.test(name),
    })),
    columns,
    eventCount,
    modality: 'conventional',
    byteOrder: 'BE',
    dataType: 'F',
    delimiter: '/',
    sampleName: 'CytoTrol_v9_test.fcs',
  };
}

describe('FlowJo v9 .wsp parity (negated PolyRect, angle-bracket channels, v9 biex & ellipses)', () => {
  it('honors <PolyRect negated="1"> inversion and propagates the negated mask to child gates', () => {
    const wspXml = `<?xml version="1.0" encoding="ISO-8859-1"?>
<Workspace version="2.0" flowJoVersion="9.5.2">
  <SampleList>
    <Sample eventCount="6" sampleID="19">
      <Parameter name="FSC-A" range="4096" log="0" lowValue="0" highValue="262144" />
      <Parameter name="FSC-H" range="4096" log="0" lowValue="0" highValue="262144" />
      <Parameter name="SSC-A" range="4096" log="0" lowValue="0" highValue="262144" />
      <SampleNode sampleID="19" name="CytoTrol_1.fcs" count="6">
        <Population name="not debris" count="4">
          <PolygonGate>
            <PolyRect name="not debris" negated="1" xAxisName="FSC-A" yAxisName="SSC-A">
              <Polygon>
                <Vertex x="50000" y="1000" />
                <Vertex x="50000" y="250000" />
                <Vertex x="5000" y="250000" />
                <Vertex x="5000" y="1000" />
              </Polygon>
            </PolyRect>
          </PolygonGate>
          <Population name="singlets" count="3">
            <PolygonGate>
              <Polygon name="singlets" xAxisName="FSC-A" yAxisName="FSC-H">
                <Polygon>
                  <Vertex x="55000" y="40000" />
                  <Vertex x="55000" y="220000" />
                  <Vertex x="250000" y="220000" />
                  <Vertex x="250000" y="40000" />
                </Polygon>
              </Polygon>
            </PolygonGate>
          </Population>
        </Population>
      </SampleNode>
    </Sample>
  </SampleList>
</Workspace>`;

    const parsed = parseWsp(wspXml);
    expect(parsed.gates).toHaveLength(2);
    expect(parsed.gates[0].name).toBe('not debris');
    expect(parsed.gates[0].complement).toBe(true);
    expect(parsed.gates[1].name).toBe('singlets');
    expect(parsed.gates[1].parentId).toBe(parsed.gates[0].id);

    // Events 0,1 are inside the debris box [5000..50000] x [1000..250000] -> excluded by negated="1"
    // Events 2,3,4 are outside debris and inside singlets -> kept by both gates
    // Event 5 is outside debris (FSC-A=260000) and outside singlets -> kept by not debris only
    const ds = makeSyntheticV9Dataset(
      ['FSC-A', 'FSC-H', 'SSC-A'],
      [
        new Float32Array([10000, 45000, 80000, 120000, 200000, 260000]),
        new Float32Array([10000, 45000, 75000, 115000, 190000, 255000]),
        new Float32Array([20000, 50000, 40000, 60000, 80000, 90000]),
      ],
    );

    const evalRes = evaluateGateDag(ds, parsed.gates);
    expect(evalRes.counts.get(parsed.gates[0].id)).toBe(4);
    expect(Array.from(evalRes.masks.get(parsed.gates[0].id)!)).toEqual([0, 0, 1, 1, 1, 1]);
    expect(evalRes.counts.get(parsed.gates[1].id)).toBe(3);
    expect(Array.from(evalRes.masks.get(parsed.gates[1].id)!)).toEqual([0, 0, 1, 1, 1, 0]);
  });

  it('normalizes <Channel> angle-bracket names, binds per-sample CompensationMatrix via compensationID/FJ_CompMatrixName, and parses v9 CalibrationTables biex transforms + ellipses', () => {
    const wspXml = `<?xml version="1.0" encoding="ISO-8859-1"?>
<Workspace version="2.0" flowJoVersion="9.5.2">
  <CompensationMatrices>
    <CompensationMatrix name="PanelA_Comp" prefix="&lt;" suffix="&gt;">
      <Channel name="V450-A">
        <ChannelValue name="V450-A" value="1.0"/>
        <ChannelValue name="B710-A" value="0.0"/>
      </Channel>
      <Channel name="B710-A">
        <ChannelValue name="V450-A" value="0.0"/>
        <ChannelValue name="B710-A" value="1.0"/>
      </Channel>
    </CompensationMatrix>
    <CompensationMatrix name="PanelB_Comp" prefix="&lt;" suffix="&gt;">
      <Channel name="V450-A">
        <ChannelValue name="V450-A" value="1.0"/>
        <ChannelValue name="B710-A" value="0.25"/>
      </Channel>
      <Channel name="B710-A">
        <ChannelValue name="V450-A" value="0.0"/>
        <ChannelValue name="B710-A" value="1.0"/>
      </Channel>
    </CompensationMatrix>
  </CompensationMatrices>
  <CalibrationTables>
    <Table name="PanelB_Comp &lt;V450-A&gt;" biexponentialDecades="4.5" biexponentialNegDecades="0" biexponentialWidth="-10">0,-110.59,4096,262144</Table>
    <Table name="PanelB_Comp &lt;B710-A&gt;" biexponentialDecades="4.5025" biexponentialNegDecades="0" biexponentialWidth="-130.9627">0,-1767.54,4096,262384.34</Table>
  </CalibrationTables>
  <SampleList>
    <Sample eventCount="4" sampleID="2" compensationID="2">
      <Keywords>
        <Keyword name="FJ_CompMatrixName" value="PanelB_Comp" />
      </Keywords>
      <Parameter name="SSC-A" range="4096" log="0" lowValue="0" highValue="262144" />
      <Parameter name="V450-A" range="4096" log="1" lowValue="-110.59" highValue="262144" />
      <Parameter name="B710-A" range="4096" log="1" lowValue="-1767.54" highValue="262384.34" />
      <SampleNode sampleID="2" name="Donor_B.fcs" count="4">
        <Population name="CD3+" count="2">
          <PolygonGate>
            <ParameterNames>
              <StringArray>
                <String>&lt;V450-A&gt;</String>
                <String>SSC-A</String>
              </StringArray>
            </ParameterNames>
            <Ellipse name="CD3+" xAxisName="&lt;V450-A&gt;" yAxisName="SSC-A">
              <Polygon>
                <Vertex x="10000" y="150000" />
                <Vertex x="10000" y="50000" />
                <Vertex x="50000" y="100000" />
                <Vertex x="2000" y="100000" />
              </Polygon>
            </Ellipse>
          </PolygonGate>
          <Population name="B710_neg_quad" count="1">
            <PolygonGate>
              <PolyRect name="B710_neg_quad" xAxisName="&lt;B710-A&gt;" yAxisName="&lt;V450-A&gt;">
                <Polygon>
                  <Vertex x="-5000" y="50000" />
                  <Vertex x="-5000" y="1000" />
                  <Vertex x="500" y="1000" />
                  <Vertex x="500" y="50000" />
                </Polygon>
              </PolyRect>
            </PolygonGate>
          </Population>
        </Population>
      </SampleNode>
    </Sample>
  </SampleList>
</Workspace>`;

    const parsed = parseWsp(wspXml);
    expect(parsed.samples).toHaveLength(1);
    const s = parsed.samples[0];

    // Bound to PanelB_Comp (compensationID="2"), NOT PanelA_Comp
    expect(s.spilloverMatrixId).toBe('PanelB_Comp');
    expect(s.spillover?.matrix[0][1]).toBeCloseTo(0.25, 6);

    // Biexponential transforms parsed from CalibrationTables with FlowJo v9 width conversion
    const v450Tx = s.transforms['V450-A'];
    const b710Tx = s.transforms['B710-A'];
    expect(v450Tx?.type).toBe('logicle');
    expect(b710Tx?.type).toBe('logicle');
    if (v450Tx?.type === 'logicle') {
      expect(v450Tx.W).toBeCloseTo(0.5, 6); // log10(10)/2
      expect(v450Tx.M).toBeCloseTo(4.5, 6);
    }
    if (b710Tx?.type === 'logicle') {
      expect(b710Tx.W).toBeCloseTo(Math.log10(130.9627) / 2, 5);
      expect(b710Tx.T).toBeCloseTo(262384.34, 2);
      // Verify Moore & Parks (2012) odd reflection symmetry on negative tail
      const sc = new LogicleScale(b710Tx);
      expect(sc.scale(-1000) + sc.scale(1000)).toBeCloseTo(2 * sc.x1, 12);
      expect(sc.inverse(0)).toBeCloseTo(-1764.36, 0);
    }

    // Angle-bracket channels normalized & ellipse decoded as display-space EllipseGateNode
    expect(s.gates).toHaveLength(2);
    const cd3 = s.gates[0];
    expect(cd3.type).toBe('ellipse');
    if (cd3.type === 'ellipse') {
      expect(cd3.xChannel).toBe('V450-A');
      expect(cd3.yChannel).toBe('SSC-A');
      expect(cd3.coordinateSpace).toBe('display');
      expect(cd3.compensationRef).toBe('PanelB_Comp');
      expect(cd3.xTransform?.type).toBe('logicle');
    }

    const quad = s.gates[1];
    expect(quad.type).toBe('rectangle');
    if (quad.type === 'rectangle') {
      expect(quad.xChannel).toBe('B710-A');
      expect(quad.yChannel).toBe('V450-A');
      expect(quad.compensationRef).toBe('PanelB_Comp');
    }

    // Raw dataset where V450-A spills 25% into B710-A
    const rawDs = makeSyntheticV9Dataset(
      ['SSC-A', 'V450-A', 'B710-A'],
      [
        new Float32Array([100000, 100000, 20000, 100000]),
        new Float32Array([10000, 10000, 10000, 100]),
        // Event 0: raw B710 = 2600 -> after comp (2600 - 0.25*10000) = 100 (inside B710_neg_quad <= 500)
        // Event 1: raw B710 = 8000 -> after comp (8000 - 0.25*10000) = 5500 (outside B710_neg_quad)
        new Float32Array([2600, 8000, 2600, 100]),
      ],
    );
    expect(resolveChannelIndex(rawDs, '<V450-A>')).toBe(1);

    const migrated = migrateWorkspace({ fileName: 'v9.xml', content: wspXml, sourceType: 'wsp' });
    expect(migrated.workspace.samples[0].compensationId).toBe('PanelB_Comp');
    const comp = buildCompensationMatrix(s.spillover!, 'PanelB_Comp', 'PanelB_Comp');
    const compDs = applyCompensation(rawDs, comp);
    const ev = evaluateGateDag(compDs, s.gates, { transforms: s.transforms });

    // Events 0 & 1 are inside CD3+ ellipse (V450=10000, SSC=100000); Event 2 fails SSC=20000; Event 3 fails V450=100
    expect(ev.counts.get(cd3.id)).toBe(2);
    expect(Array.from(ev.masks.get(cd3.id)!)).toEqual([1, 1, 0, 0]);
    // Event 0 (comp B710=100) passes B710_neg_quad; Event 1 (comp B710=5500) fails
    expect(ev.counts.get(quad.id)).toBe(1);
    expect(Array.from(ev.masks.get(quad.id)!)).toEqual([1, 0, 0, 0]);
  });
});
