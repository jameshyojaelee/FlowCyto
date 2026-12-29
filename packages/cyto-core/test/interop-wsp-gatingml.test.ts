import { generatePbmcStarterBundle } from '@flowcyto/cyto-data';
import { describe, expect, it } from 'vitest';
import {
  applyCompensation,
  computePopulationStats,
  createEmptyWorkspace,
  diffFcsHeaders,
  diffWorkspaces,
  evaluateGateDag,
  exportPlotPdf,
  exportPlotSvg,
  exportPrismPzfx,
  exportPythonHandoff,
  exportRFlowCoreScript,
  exportStatsTable,
  fasinhCofactorToM,
  LogicleScale,
  migrateWorkspace,
  parseCompensationMatrixText,
  parseFcs,
  parseGatingMl,
  parseWorkspaceJson,
  parseWsp,
  renderAsciiPlot,
  serializeWorkspaceJson,
  writeCompensationMatrixText,
  writeGatingMl,
  writeWsp,
  type GateNode,
  type TransformSpec,
} from '../src/index.js';

describe('Interop codecs (FlowJo .wsp, Gating-ML 2.0, Matrices, Workspace, SVG/PDF/Prism/Python/R)', () => {
  const sampleGates: GateNode[] = [
    {
      id: 'g_cells',
      name: 'Cells',
      parentId: null,
      type: 'polygon',
      xChannel: 'FSC-A',
      yChannel: 'SSC-A',
      vertices: [
        [0.18, 0.04],
        [0.95, 0.04],
        [0.95, 0.85],
        [0.18, 0.85],
      ],
      coordinateSpace: 'display',
    },
    {
      id: 'g_lymph_ell',
      name: 'Lymphocytes Ellipse',
      parentId: 'g_cells',
      type: 'ellipse',
      xChannel: 'FSC-A',
      yChannel: 'SSC-A',
      cx: 0.36,
      cy: 0.13,
      rx: 0.14,
      ry: 0.08,
      angleRad: 0.25,
      coordinateSpace: 'display',
    },
    {
      id: 'g_t',
      name: 'T Cells',
      parentId: 'g_lymph_ell',
      type: 'rectangle',
      xChannel: 'FITC-A',
      yChannel: 'BV421-A',
      xMin: 0.48,
      xMax: 0.98,
      yMin: 0.0,
      yMax: 0.45,
      coordinateSpace: 'display',
    },
    {
      id: 'g_cd4_range',
      name: 'CD4 High Range',
      parentId: 'g_t',
      type: 'range',
      xChannel: 'PE-A',
      min: 0.5,
      max: 1.0,
      coordinateSpace: 'display',
    },
    {
      id: 'g_naive_quad',
      name: 'Naive Q2',
      parentId: 'g_cd4_range',
      type: 'quadrant',
      xChannel: 'APC-A',
      yChannel: 'BV605-A',
      cx: 0.48,
      cy: 0.48,
      region: 'Q2',
      coordinateSpace: 'display',
    },
    {
      id: 'g_non_cd4',
      name: 'T NOT CD4',
      parentId: 'g_t',
      type: 'boolean',
      op: 'NOT',
      refs: ['g_cd4_range'],
      coordinateSpace: 'display',
    },
  ];

  const sampleTransforms: Record<string, TransformSpec> = {
    'FITC-A': { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
    'PE-A': { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
    'FSC-A': { type: 'linear', min: 0, max: 262144 },
  };

  it('achieves exact FlowJo .wsp XML roundtrip parity across all 6 gate types + spillover + transforms', () => {
    const bundle = generatePbmcStarterBundle(2000);
    const raw = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
    const ds = applyCompensation(raw, raw.spillover!);

    const beforeEval = evaluateGateDag(ds, sampleGates, { transforms: sampleTransforms });
    const wspXml = writeWsp({
      samples: [
        {
          sampleId: '1',
          name: ds.sampleName,
          gates: sampleGates,
          spillover: raw.spillover,
          transforms: sampleTransforms,
        },
      ],
    });

    const parsed = parseWsp(wspXml);
    expect(parsed.samples).toHaveLength(1);
    expect(parsed.gates).toHaveLength(sampleGates.length);
    expect(parsed.samples[0].spillover?.channels).toEqual(raw.spillover?.channels);
    expect(parsed.transforms['FITC-A']?.type).toBe('logicle');
    // Uses real ISO timestamp rather than hardcoded placeholder date
    expect(wspXml).not.toContain('2026-12-16T00:00:00Z');

    const afterEval = evaluateGateDag(ds, parsed.gates, { transforms: parsed.transforms });
    for (const g of sampleGates) {
      expect(afterEval.counts.get(g.id)).toBe(beforeEval.counts.get(g.id));
    }
  });

  it('achieves exact Gating-ML 2.0 XML roundtrip parity across all 6 gate types', () => {
    const bundle = generatePbmcStarterBundle(2000);
    const raw = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
    const ds = applyCompensation(raw, raw.spillover!);

    const beforeEval = evaluateGateDag(ds, sampleGates, { transforms: sampleTransforms });
    const gmlXml = writeGatingMl(sampleGates, sampleTransforms);
    const parsed = parseGatingMl(gmlXml);

    expect(parsed.gates).toHaveLength(sampleGates.length);
    const afterEval = evaluateGateDag(ds, parsed.gates, { transforms: parsed.transforms });
    for (const g of sampleGates) {
      expect(afterEval.counts.get(g.id)).toBe(beforeEval.counts.get(g.id));
    }
  });

  it('parses/writes compensation matrices (.mtx, CSV, TSV, FlowJo XML, Cytobank CSV) and runs Migration Wizard', () => {
    const spill = {
      channels: ['FITC-A', 'PE-A', 'APC-A'],
      matrix: [
        [1, 0.14, 0],
        [0.02, 1, 0.01],
        [0, 0.03, 1],
      ],
    };

    for (const fmt of ['csv', 'tsv', 'mtx', 'flowjo-xml', 'cytobank-csv', 'omiq-csv'] as const) {
      const text = writeCompensationMatrixText(spill, fmt);
      const parsed = parseCompensationMatrixText(text, fmt);
      expect(parsed.channels).toEqual(spill.channels);
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 3; c++) {
          expect(parsed.matrix[r][c]).toBeCloseTo(spill.matrix[r][c], 3);
        }
      }
    }

    const wspXml = writeWsp({
      samples: [{ name: 'Donor1.fcs', gates: sampleGates, spillover: spill }],
    });
    const migrated = migrateWorkspace({ fileName: 'legacy.wsp', content: wspXml });
    expect(migrated.sourceType).toBe('wsp');
    expect(migrated.importedGates).toBe(sampleGates.length);
    expect(migrated.importedMatrices).toBe(1);
    expect(migrated.workspace.schemaVersion).toBe('1.0.0');
    // Verify migrateWorkspace computes the REAL matrix inverse & condition number (not identity!)
    const migratedComp = migrated.workspace.compensationMatrices[0];
    expect(migratedComp.conditionNumber).toBeGreaterThan(1.01);
    // S * S^{-1} === I
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        let dot = 0;
        for (let k = 0; k < 3; k++) dot += migratedComp.spillover[r][k] * migratedComp.inverse[k][c];
        expect(dot).toBeCloseTo(r === c ? 1 : 0, 6);
      }
    }
    expect(migratedComp.inverse[0][1]).toBeCloseTo(-0.14 / (1 - 0.14 * 0.02), 3);

    // Verify FlowJo XML matrix escapes special characters cleanly
    const escapedXml = writeCompensationMatrixText(
      { channels: ['A&B', 'C<D'], matrix: [[1, 0.1], [0, 1]] },
      'flowjo-xml',
      'Panel "Alpha" & <Beta>',
    );
    expect(escapedXml).toContain('A&amp;B');
    expect(escapedXml).toContain('C&lt;D');
    expect(escapedXml).toContain('&quot;Alpha&quot;');
  });

  it('validates .flowcyto.json schema and computes semantic FCS & workspace diffs', () => {
    const ws1 = createEmptyWorkspace('Run A');
    ws1.gates = [sampleGates[0]];
    const json = serializeWorkspaceJson(ws1);
    const restored = parseWorkspaceJson(json);
    expect(restored.name).toBe('Run A');

    const ws2 = parseWorkspaceJson(json);
    ws2.gates.push(sampleGates[1]);
    const wsDiff = diffWorkspaces(ws1, ws2);
    expect(wsDiff.equal).toBe(false);
    expect(wsDiff.addedGates).toEqual(['g_lymph_ell']);

    const bundle = generatePbmcStarterBundle(300);
    const a = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
    const b = parseFcs(bundle.files['PBMC_Stimulated_Donor1.fcs']);
    expect(diffFcsHeaders(a, a).equal).toBe(true);
    const fcsDiff = diffFcsHeaders(a, b);
    expect(fcsDiff.equal).toBe(false);
    expect(fcsDiff.changedKeywords.some((k) => k.key === '$FIL')).toBe(true);
  });

  it('exports tidy CSV/TSV, Prism .pzfx, Python AnnData/FlowKit, R flowCore, vector SVG, valid PDF 1.4, and ASCII plots', () => {
    const bundle = generatePbmcStarterBundle(600);
    const ds = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
    const stats = computePopulationStats(ds, sampleGates.slice(0, 3));

    const csv = exportStatsTable(stats, 'csv', ds.sampleName);
    expect(csv).toContain('GateID,Population,ParentID,Count');
    const tsv = exportStatsTable(stats, 'tsv', ds.sampleName);
    expect(tsv).toContain('\t');

    const pzfx = exportPrismPzfx([{ groupName: 'Healthy', samples: [{ sampleName: ds.sampleName, stats }] }]);
    expect(pzfx).toContain('<GraphPadPrismFile');
    expect(pzfx).toContain('Cells');

    const py = exportPythonHandoff(ds, { maxEvents: 50 });
    expect(py.exportAnnDataScript).toContain('ad.AnnData');
    expect(py.loadFlowKitScript).toContain('flowkit');
    expect(py.eventsCsv.split('\n').length).toBe(52);

    const rScript = exportRFlowCoreScript(ds);
    expect(rScript).toContain('library(flowCore)');
    expect(rScript).toContain('library(flowWorkspace)');

    const svgLight = exportPlotSvg(ds, {
      xChannel: 'FSC-A',
      yChannel: 'SSC-A',
      theme: 'light',
      gates: sampleGates,
    });
    expect(svgLight).toContain('<svg');
    expect(svgLight).toContain('fill="#ffffff"');
    expect(svgLight).toContain('<polygon');

    const svgDarkContour = exportPlotSvg(ds, {
      xChannel: 'FSC-A',
      yChannel: 'SSC-A',
      plotType: 'contour',
      theme: 'dark',
    });
    expect(svgDarkContour).toContain('fill="#0f172a"');
    expect(svgDarkContour).toContain('<path');

    const pdfBytes = exportPlotPdf(ds, {
      xChannel: 'FSC-A',
      yChannel: 'SSC-A',
      theme: 'light',
      gates: sampleGates,
    });
    const pdfStr = new TextDecoder().decode(pdfBytes);
    expect(pdfStr.startsWith('%PDF-1.4')).toBe(true);
    expect(pdfStr.trim().endsWith('%%EOF')).toBe(true);

    const ascii = renderAsciiPlot(ds, { xChannel: 'FSC-A', yChannel: 'SSC-A' });
    expect(ascii).toContain('FSC-A');
    expect(ascii).toContain('┌');
  });

  it('imports real-world FlowJo .wsp (negative width-basis, Comp- channels, raw coords, one-sided bounds, AndNode/OrNode/NotNode) and exact Gating-ML fasinh', () => {
    const bundle = generatePbmcStarterBundle(1500);
    const raw = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
    const ds = applyCompensation(raw, raw.spillover!);

    const externalFlowJoWsp = `<?xml version="1.0" encoding="UTF-8"?>
<Workspace version="20.0" flowJoVersion="10.9.0"
  xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
  <SampleList>
    <Sample>
      <DataSet uri="file:///Donor1.fcs" sampleID="1"/>
      <Transformations>
        <transforms:biex transforms:length="256" transforms:maxRange="262144" transforms:neg="0" transforms:width="-100" transforms:pos="4.5">
          <data-type:parameter data-type:name="Comp-FITC-A"/>
        </transforms:biex>
        <transforms:biex transforms:length="256" transforms:maxRange="262144" transforms:neg="0" transforms:width="-10" transforms:pos="4.5">
          <data-type:parameter data-type:name="Comp-PE-A"/>
        </transforms:biex>
        <transforms:fasinh transforms:T="10000" transforms:M="${fasinhCofactorToM(10000, 5)}" transforms:A="0">
          <data-type:parameter data-type:name="Ir191Di"/>
        </transforms:fasinh>
      </Transformations>
      <SampleNode name="Donor1.fcs" sampleID="1">
        <Subpopulations>
          <Population name="CD3+ Raw">
            <Gate gating:id="fj_cd3">
              <gating:RectangleGate gating:id="fj_cd3">
                <gating:dimension gating:min="3000">
                  <data-type:fcs-dimension data-type:name="Comp-FITC-A"/>
                </gating:dimension>
                <gating:dimension gating:min="-5000" gating:max="262144">
                  <data-type:fcs-dimension data-type:name="Comp-SSC-A"/>
                </gating:dimension>
              </gating:RectangleGate>
            </Gate>
          </Population>
          <Population name="CD4+ Raw">
            <Gate gating:id="fj_cd4">
              <gating:RectangleGate gating:id="fj_cd4">
                <gating:dimension gating:min="3000">
                  <data-type:fcs-dimension data-type:name="FJComp-PE-A"/>
                </gating:dimension>
                <gating:dimension gating:max="262144">
                  <data-type:fcs-dimension data-type:name="SSC-A"/>
                </gating:dimension>
              </gating:RectangleGate>
            </Gate>
          </Population>
          <AndNode name="CD3+ AND CD4+">
            <Dependents>
              <Dependent name="CD3+ Raw"/>
              <Dependent name="CD4+ Raw"/>
            </Dependents>
          </AndNode>
          <OrNode name="CD3+ OR CD4+">
            <Dependents>
              <Dependent name="CD3+ Raw"/>
              <Dependent name="CD4+ Raw"/>
            </Dependents>
          </OrNode>
          <NotNode name="NOT CD3+">
            <Dependents>
              <Dependent name="CD3+ Raw"/>
            </Dependents>
          </NotNode>
        </Subpopulations>
      </SampleNode>
    </Sample>
  </SampleList>
</Workspace>`;

    const parsed = parseWsp(externalFlowJoWsp);
    // Negative width-basis converts into valid Logicle W without throwing in LogicleScale
    const fitcTx = parsed.transforms['Comp-FITC-A'];
    const peTx = parsed.transforms['Comp-PE-A'];
    expect(fitcTx?.type).toBe('logicle');
    expect(peTx?.type).toBe('logicle');
    if (fitcTx?.type === 'logicle' && peTx?.type === 'logicle') {
      // Exact FlowJo / FlowKit / CytoML biex formula: W = log10(|widthBasis|) / 2
      expect(fitcTx.W).toBeCloseTo(1.0, 6); // log10(100) / 2
      expect(peTx.W).toBeCloseTo(0.5, 6); // log10(10) / 2
      expect(() => new LogicleScale(fitcTx)).not.toThrow();
      expect(() => new LogicleScale(peTx)).not.toThrow();
    }

    // fasinh cofactor roundtrip accuracy
    const irTx = parsed.transforms['Ir191Di'];
    expect(irTx?.type).toBe('arcsinh');
    if (irTx?.type === 'arcsinh') {
      expect(irTx.cofactor).toBeCloseTo(5, 5);
    }

    // Gating-ML 2.0 fasinh write -> read roundtrip
    const gmlFasinh = writeGatingMl([], {
      CyTOF_Marker: { type: 'arcsinh', cofactor: 5, min: 0, max: 10000 },
      Fluor_Marker: { type: 'arcsinh', cofactor: 150, min: 0, max: 262144 },
    });
    const reGml = parseGatingMl(gmlFasinh);
    expect(reGml.transforms.CyTOF_Marker.type === 'arcsinh' && reGml.transforms.CyTOF_Marker.cofactor).toBeCloseTo(5, 5);
    expect(reGml.transforms.Fluor_Marker.type === 'arcsinh' && reGml.transforms.Fluor_Marker.cofactor).toBeCloseTo(150, 4);

    // Missing coordinateSpace defaults to 'raw' and preserves one-sided +/-Infinity bounds
    const cd3Gate = parsed.gates.find((g) => g.id === 'fj_cd3')!;
    const cd4Gate = parsed.gates.find((g) => g.id === 'fj_cd4')!;
    expect(cd3Gate.coordinateSpace).toBe('raw');
    expect(cd3Gate.type === 'rectangle' && cd3Gate.xMax).toBe(Infinity);
    expect(cd4Gate.type === 'rectangle' && cd4Gate.yMin).toBe(-Infinity);

    // Evaluate external FlowJo gates with Comp-/FJComp- channels + AndNode/OrNode/NotNode
    const ev = evaluateGateDag(ds, parsed.gates);
    const nCd3 = ev.counts.get('fj_cd3')!;
    const nCd4 = ev.counts.get('fj_cd4')!;
    const andGate = parsed.gates.find((g) => g.name === 'CD3+ AND CD4+')!;
    const orGate = parsed.gates.find((g) => g.name === 'CD3+ OR CD4+')!;
    const notGate = parsed.gates.find((g) => g.name === 'NOT CD3+')!;
    expect(nCd3).toBeGreaterThan(200);
    expect(nCd4).toBeGreaterThan(100);
    expect(ev.counts.get(andGate.id)!).toBeGreaterThan(50);
    expect(ev.counts.get(orGate.id)!).toBe(nCd3 + nCd4 - ev.counts.get(andGate.id)!);
    expect(ev.counts.get(notGate.id)!).toBe(ds.eventCount - nCd3);
  });

  it('fixes R flowCore estimateLogicle call, PDF Y-axis stain+channel label, comparator legends, and balanced Prism Subcolumns', () => {
    const bundle = generatePbmcStarterBundle(400);
    const healthy = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
    const stim = parseFcs(bundle.files['PBMC_Stimulated_Donor1.fcs']);

    // R flowCore script must apply estimateLogicle transformList directly (NOT wrap in transformList(fl_cols, tf))
    const rScript = exportRFlowCoreScript(healthy, { fcsFileName: 'donor "A"\\run1.fcs' });
    expect(rScript).toContain('lgcl <- estimateLogicle(ff, channels = fl_cols)');
    expect(rScript).toContain('ff_tx <- transform(ff, lgcl)');
    expect(rScript).not.toContain('transformList(fl_cols, tf)');
    expect(rScript).toContain('donor \\"A\\"\\\\run1.fcs');

    // PDF Y-axis label includes full stain + channel name (CCR7 + BV605-A), matching SVG
    const pdf2d = new TextDecoder().decode(
      exportPlotPdf(healthy, { xChannel: 'APC-A', yChannel: 'BV605-A' }),
    );
    expect(pdf2d).toContain('CCR7');
    expect(pdf2d).toContain('BV605-A');

    // Comparator overlay renders legend in both SVG and PDF
    const svgOverlay = exportPlotSvg(healthy, {
      xChannel: 'FITC-A',
      plotType: 'histogram',
      primaryLabel: 'Healthy Donor',
      comparator: { dataset: stim, label: 'Stimulated Donor' },
    });
    expect(svgOverlay).toContain('comparator-legend');
    expect(svgOverlay).toContain('Healthy Donor');
    expect(svgOverlay).toContain('Stimulated Donor');

    const pdfOverlay = new TextDecoder().decode(
      exportPlotPdf(healthy, {
        xChannel: 'FITC-A',
        plotType: 'histogram',
        primaryLabel: 'Healthy Donor',
        comparator: { dataset: stim, label: 'Stimulated Donor' },
      }),
    );
    expect(pdfOverlay).toContain('Healthy Donor');
    expect(pdfOverlay).toContain('Stimulated Donor');

    // Prism .pzfx balances <Subcolumn> count across uneven replicate groups (3 vs 1)
    const stats = computePopulationStats(healthy, sampleGates.slice(0, 2));
    const pzfx = exportPrismPzfx([
      {
        groupName: 'Treated & Stimulated',
        samples: [
          { sampleName: 'S1', stats },
          { sampleName: 'S2', stats },
          { sampleName: 'S3', stats },
        ],
      },
      {
        groupName: 'Control',
        samples: [{ sampleName: 'C1', stats }],
      },
    ]);
    expect(pzfx).toContain('Treated &amp; Stimulated');
    const yCols = pzfx.split('<YColumn ').slice(1);
    expect(yCols).toHaveLength(2);
    for (const colXml of yCols) {
      expect(colXml).toContain('Subcolumns="3"');
      expect(colXml.match(/<Subcolumn>/g)?.length).toBe(3);
    }
  });

  it('converts display gates to raw FCS coordinates on writeWsp/writeGatingMl and preserves exact counts', () => {
    const bundle = generatePbmcStarterBundle(1500);
    const ds = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
    const transforms = {
      'FSC-A': { type: 'linear' as const, min: 0, max: 262144 },
      'SSC-A': { type: 'linear' as const, min: 0, max: 262144 },
      'FITC-A': { type: 'logicle' as const, T: 262144, W: 0.5, M: 4.5, A: 0 },
    };
    const displayGates: GateNode[] = [
      {
        id: 'disp_poly',
        name: 'Cells Display',
        parentId: null,
        type: 'polygon',
        xChannel: 'FSC-A',
        yChannel: 'SSC-A',
        vertices: [
          [0.15, 0.02],
          [0.9, 0.02],
          [0.9, 0.85],
          [0.15, 0.85],
        ],
        coordinateSpace: 'display',
      },
      {
        id: 'disp_rect',
        name: 'CD3+ Display',
        parentId: 'disp_poly',
        type: 'rectangle',
        xChannel: 'FITC-A',
        yChannel: 'SSC-A',
        xMin: 0.5,
        xMax: 0.98,
        yMin: 0.02,
        yMax: 0.85,
        coordinateSpace: 'display',
      },
    ];

    const origEval = evaluateGateDag(ds, displayGates, { transforms });

    // writeGatingMl converts display gates to raw coordinates when transforms exist
    const gml = writeGatingMl(displayGates, transforms);
    expect(gml).not.toContain('<transforms:transformations>');
    expect(gml).toContain('<transforms:transformation');
    // Raw FSC coordinate 0.15 * 262144 = 39321.6 (> 1000, NOT normalized 0.15!)
    expect(gml).toContain('39321.6');
    const parsedGml = parseGatingMl(gml);
    expect(parsedGml.gates[0].coordinateSpace).toBe('raw');
    expect(parsedGml.gates[1].coordinateSpace).toBe('raw');
    const gmlEval = evaluateGateDag(ds, parsedGml.gates, { transforms: parsedGml.transforms });
    expect(gmlEval.counts.get('disp_poly')).toBe(origEval.counts.get('disp_poly'));
    expect(gmlEval.counts.get('disp_rect')).toBe(origEval.counts.get('disp_rect'));

    // writeWsp also exports raw FCS coordinates
    const wsp = writeWsp({
      samples: [{ name: ds.sampleName, eventCount: ds.eventCount, gates: displayGates, transforms }],
    });
    expect(wsp).toContain('39321.6');
    const parsedWsp = parseWsp(wsp);
    const wspEval = evaluateGateDag(ds, parsedWsp.gates, { transforms: parsedWsp.transforms });
    expect(wspEval.counts.get('disp_poly')).toBe(origEval.counts.get('disp_poly'));
    expect(wspEval.counts.get('disp_rect')).toBe(origEval.counts.get('disp_rect'));
  });

  it('handles FlowJo EllipsoidGate, eventsInside="0" exclusion, nested BooleanGate, transformation-ref, flin/log/biex math, open +/-Infinity workspace roundtrip, labeled TSV matrices, and multi-sample WSP groups', () => {
    const bundle = generatePbmcStarterBundle(1000);
    const ds = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);

    // 1. FlowJo v10 EllipsoidGate + eventsInside="0" + multi-sample WSP with Groups and empty Sample 0
    const fjV10Wsp = `<?xml version="1.0" encoding="UTF-8"?>
<Workspace version="20.0" xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating" xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes" xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations">
  <Groups>
    <GroupNode name="All Samples" owningGroup="All Samples">
      <Group name="All Samples">
        <SampleRefs>
          <SampleRef sampleID="s_empty"/>
          <SampleRef sampleID="s_pop"/>
        </SampleRefs>
      </Group>
    </GroupNode>
  </Groups>
  <SampleList>
    <Sample>
      <DataSet uri="Empty.fcs" sampleID="s_empty"/>
      <transforms:spilloverMatrix id="wsp_comp" name="MatA">
        <transforms:spillover data-type:parameter="FITC-A">
          <transforms:coefficient data-type:parameter="FITC-A" transforms:value="1"/>
          <transforms:coefficient data-type:parameter="PE-A" transforms:value="0.05"/>
        </transforms:spillover>
        <transforms:spillover data-type:parameter="PE-A">
          <transforms:coefficient data-type:parameter="FITC-A" transforms:value="0.01"/>
          <transforms:coefficient data-type:parameter="PE-A" transforms:value="1"/>
        </transforms:spillover>
      </transforms:spilloverMatrix>
      <SampleNode name="Empty.fcs" count="0"/>
    </Sample>
    <Sample>
      <DataSet uri="PBMC_Healthy_Donor1.fcs" sampleID="s_pop"/>
      <transforms:spilloverMatrix id="wsp_comp" name="MatB">
        <transforms:spillover data-type:parameter="FITC-A">
          <transforms:coefficient data-type:parameter="FITC-A" transforms:value="1"/>
          <transforms:coefficient data-type:parameter="PE-A" transforms:value="0.22"/>
        </transforms:spillover>
        <transforms:spillover data-type:parameter="PE-A">
          <transforms:coefficient data-type:parameter="FITC-A" transforms:value="0.03"/>
          <transforms:coefficient data-type:parameter="PE-A" transforms:value="1"/>
        </transforms:spillover>
      </transforms:spilloverMatrix>
      <Transformations>
        <transforms:flin transforms:T="262144" transforms:A="-1000">
          <data-type:parameter data-type:name="FSC-A"/>
        </transforms:flin>
        <transforms:log transforms:offset="100" transforms:decades="4.5">
          <data-type:parameter data-type:name="PE-A"/>
        </transforms:log>
      </Transformations>
      <SampleNode name="PBMC_Healthy_Donor1.fcs" count="1000">
        <Subpopulations>
          <Population name="EllipsoidCells">
            <Gate gating:id="fj_ell" eventsInside="1">
              <gating:EllipsoidGate gating:id="fj_ell" gating:distance="1">
                <gating:dimension><data-type:fcs-dimension data-type:name="FSC-A"/></gating:dimension>
                <gating:dimension><data-type:fcs-dimension data-type:name="SSC-A"/></gating:dimension>
                <gating:mean>
                  <data-type:coordinate data-type:value="120000"/>
                  <data-type:coordinate data-type:value="70000"/>
                </gating:mean>
                <gating:foci>
                  <gating:vertex>
                    <data-type:coordinate data-type:value="160000"/>
                    <data-type:coordinate data-type:value="70000"/>
                  </gating:vertex>
                  <gating:vertex>
                    <data-type:coordinate data-type:value="80000"/>
                    <data-type:coordinate data-type:value="70000"/>
                  </gating:vertex>
                </gating:foci>
                <gating:edge>
                  <gating:vertex>
                    <data-type:coordinate data-type:value="170000"/>
                    <data-type:coordinate data-type:value="70000"/>
                  </gating:vertex>
                  <gating:vertex>
                    <data-type:coordinate data-type:value="120000"/>
                    <data-type:coordinate data-type:value="100000"/>
                  </gating:vertex>
                </gating:edge>
              </gating:EllipsoidGate>
            </Gate>
          </Population>
          <Population name="NotHighFitc">
            <Gate gating:id="fj_excl" eventsInside="0">
              <gating:RectangleGate gating:id="fj_excl">
                <gating:dimension gating:min="5000">
                  <data-type:fcs-dimension data-type:name="FITC-A"/>
                </gating:dimension>
              </gating:RectangleGate>
            </Gate>
          </Population>
        </Subpopulations>
      </SampleNode>
    </Sample>
  </SampleList>
</Workspace>`;

    const parsedWsp = parseWsp(fjV10Wsp);
    // Selects populated Sample 1 gates instead of empty Sample 0
    expect(parsedWsp.gates.some((g) => g.id === 'fj_ell')).toBe(true);
    expect(parsedWsp.groups?.length).toBe(1);
    // Distinct spillover matrices with same XML id are disambiguated rather than overwritten
    expect(parsedWsp.spilloverMatrices.length).toBe(2);
    expect(parsedWsp.spilloverMatrices[0].spillover.matrix[0][1]).toBeCloseTo(0.05, 5);
    expect(parsedWsp.spilloverMatrices[1].spillover.matrix[0][1]).toBeCloseTo(0.22, 5);
    // Exact flin A = -min -> min = 1000, log offset=100 -> minDecade = 2
    expect(parsedWsp.transforms['FSC-A']).toEqual({ type: 'linear', min: 1000, max: 262144 });
    expect(parsedWsp.transforms['PE-A']).toEqual({ type: 'log10', minDecade: 2, maxDecade: 6.5 });

    const evWsp = evaluateGateDag(ds, parsedWsp.gates);
    // Verify FlowJo v10 <foci>/<edge> EllipsoidGate matches exact analytical ellipse ((x-120k)/50k)^2 + ((y-70k)/30k)^2 <= 1
    const fscCol = ds.columns[ds.channels.findIndex((c) => c.name === 'FSC-A')];
    const sscCol = ds.columns[ds.channels.findIndex((c) => c.name === 'SSC-A')];
    let exactEll = 0;
    for (let i = 0; i < ds.eventCount; i++) {
      const nx = (fscCol[i] - 120000) / 50000;
      const ny = (sscCol[i] - 70000) / 30000;
      if (nx * nx + ny * ny <= 1) exactEll++;
    }
    expect(exactEll).toBeGreaterThan(50);
    expect(evWsp.counts.get('fj_ell')).toBe(exactEll);
    // eventsInside="0" gate equals exact complement of FITC-A >= 5000
    let fitcGe5k = 0;
    const fitcCol = ds.columns[ds.channels.findIndex((c) => c.name === 'FITC-A')];
    for (let i = 0; i < ds.eventCount; i++) if (fitcCol[i] >= 5000) fitcGe5k++;
    expect(evWsp.counts.get('fj_excl')).toBe(ds.eventCount - fitcGe5k);

    // 2. Gating-ML 2.0 gating:transformation-ref + nested BooleanGate (A AND (NOT B))
    const gmlRefXml = `<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating" xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes" xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations">
  <transforms:transformation transforms:id="tx_asinh5">
    <transforms:fasinh transforms:T="10000" transforms:M="3.6001" transforms:A="0"/>
  </transforms:transformation>
  <gating:RectangleGate gating:id="g_a">
    <gating:dimension gating:min="0.5" gating:transformation-ref="tx_asinh5">
      <data-type:fcs-dimension data-type:name="FITC-A"/>
    </gating:dimension>
  </gating:RectangleGate>
  <gating:RectangleGate gating:id="g_b">
    <gating:dimension gating:min="5000">
      <data-type:fcs-dimension data-type:name="PE-A"/>
    </gating:dimension>
  </gating:RectangleGate>
  <gating:BooleanGate gating:id="g_nested">
    <gating:and>
      <gating:gateReference gating:ref="g_a"/>
      <gating:not>
        <gating:gateReference gating:ref="g_b"/>
      </gating:not>
    </gating:and>
  </gating:BooleanGate>
</gating:Gating-ML>`;
    const parsedRef = parseGatingMl(gmlRefXml);
    const ga = parsedRef.gates.find((g) => g.id === 'g_a')!;
    expect(ga.coordinateSpace).toBe('display');
    expect(ga.type === 'range' && ga.xTransform?.type).toBe('arcsinh');
    const evRef = evaluateGateDag(ds, parsedRef.gates);
    const nA = evRef.counts.get('g_a')!;
    const nNested = evRef.counts.get('g_nested')!;
    expect(nA).toBeGreaterThan(100);
    expect(nNested).toBeLessThanOrEqual(nA);
    expect(nNested).toBeGreaterThan(0);

    // 3. Open-bounded +/-Infinity gates & Infinity conditionNumber roundtrip through .flowcyto.json
    const ws = createEmptyWorkspace('Open Bounds Test');
    ws.gates = [
      {
        id: 'open_rect',
        name: 'Open Rect',
        parentId: null,
        type: 'rectangle',
        xChannel: 'FITC-A',
        yChannel: 'PE-A',
        xMin: 2000,
        xMax: Infinity,
        yMin: -Infinity,
        yMax: 50000,
        coordinateSpace: 'raw',
      },
      {
        id: 'open_range',
        name: 'Open Range',
        parentId: null,
        type: 'range',
        xChannel: 'FITC-A',
        min: -Infinity,
        max: 5000,
        coordinateSpace: 'raw',
      },
    ];
    ws.compensationMatrices = [
      {
        id: 'c_inf',
        name: 'Ill-conditioned',
        channels: ['FITC-A', 'PE-A'],
        spillover: [
          [1, 0.1],
          [0.1, 1],
        ],
        inverse: [
          [1.01, -0.101],
          [-0.101, 1.01],
        ],
        conditionNumber: Infinity,
        source: 'embedded',
      },
    ];
    const wsJson = serializeWorkspaceJson(ws);
    const reloaded = parseWorkspaceJson(wsJson);
    const r0 = reloaded.gates[0];
    const r1 = reloaded.gates[1];
    expect(r0.type === 'rectangle' && r0.xMax).toBe(Infinity);
    expect(r0.type === 'rectangle' && r0.yMin).toBe(-Infinity);
    expect(r1.type === 'range' && r1.min).toBe(-Infinity);
    expect(Number.isFinite(reloaded.compensationMatrices[0].conditionNumber)).toBe(true);
    // Legacy JSON with `null` bounds also reloads cleanly into +/-Infinity
    const legacyNullJson = wsJson.replace(/"Infinity"/g, 'null').replace(/"-Infinity"/g, 'null');
    const reloadedLegacy = parseWorkspaceJson(legacyNullJson);
    expect(reloadedLegacy.gates[0].type === 'rectangle' && reloadedLegacy.gates[0].xMax).toBe(Infinity);
    expect(reloadedLegacy.gates[0].type === 'rectangle' && reloadedLegacy.gates[0].yMin).toBe(-Infinity);

    // 4. Labeled TSV with empty corner cell & R-style CSV do NOT drop Channel 0
    const tsvEmptyCorner = `\tFITC-A\tPE-A\tAPC-A\nFITC-A\t1\t0.15\t0.02\nPE-A\t0.04\t1\t0.08\nAPC-A\t0.01\t0.03\t1`;
    const parsedTsv = parseCompensationMatrixText(tsvEmptyCorner);
    expect(parsedTsv.channels).toEqual(['FITC-A', 'PE-A', 'APC-A']);
    expect(parsedTsv.matrix).toHaveLength(3);
    expect(parsedTsv.matrix[0]).toEqual([1, 0.15, 0.02]);

    const rStyleCsv = `FITC-A,PE-A\nFITC-A,1,0.12\nPE-A,0.03,1`;
    const parsedRCsv = parseCompensationMatrixText(rStyleCsv);
    expect(parsedRCsv.channels).toEqual(['FITC-A', 'PE-A']);
    expect(parsedRCsv.matrix[0]).toEqual([1, 0.12]);

    // 5. FlowKit `#`-prefixed CSV header (e.g. den_comp.csv)
    const hashHeaderCsv = `# FITC-A,PE-A\n1.0,0.05\n0.02,1.0\n`;
    const parsedHash = parseCompensationMatrixText(hashHeaderCsv);
    expect(parsedHash.channels).toEqual(['FITC-A', 'PE-A']);
    expect(parsedHash.matrix[0]).toEqual([1, 0.05]);
  });

  it('handles real FlowJo 256-unit EllipsoidGate, FlowJo $TIMESTEP Time gates, and Gating-ML <new-dimension> pruning', () => {
    const ds = parseFcs(generatePbmcStarterBundle(400).files['PBMC_Healthy_Donor1.fcs']);

    // 1. FlowJo v10 0..256 display-space EllipsoidGate (no <mean>) + $TIMESTEP Time gate in seconds
    const realStyleWsp = `<?xml version="1.0" encoding="UTF-8"?>
<Workspace version="20.0"
  xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
  <SampleList>
    <Sample>
      <DataSet uri="file:/PBMC_Healthy_Donor1.fcs" sampleID="1"/>
      <Keywords><Keyword name="$TIMESTEP" value="0.01"/></Keywords>
      <Transformations>
        <transforms:linear transforms:minRange="0" transforms:maxRange="262144">
          <data-type:parameter data-type:name="FSC-A"/>
        </transforms:linear>
        <transforms:linear transforms:minRange="0" transforms:maxRange="262144">
          <data-type:parameter data-type:name="SSC-A"/>
        </transforms:linear>
      </Transformations>
      <SampleNode name="PBMC_Healthy_Donor1.fcs" sampleID="1">
        <Subpopulations>
          <Population name="TimeSec">
            <Gate gating:id="time_sec">
              <gating:RectangleGate eventsInside="1">
                <gating:dimension gating:min="0" gating:max="200"><data-type:fcs-dimension data-type:name="Time"/></gating:dimension>
                <gating:dimension gating:min="0" gating:max="262144"><data-type:fcs-dimension data-type:name="FSC-A"/></gating:dimension>
              </gating:RectangleGate>
            </Gate>
          </Population>
          <Population name="Ell256">
            <Gate gating:id="ell_256">
              <gating:EllipsoidGate eventsInside="1" gating:distance="160">
                <gating:dimension><data-type:fcs-dimension data-type:name="FSC-A"/></gating:dimension>
                <gating:dimension><data-type:fcs-dimension data-type:name="SSC-A"/></gating:dimension>
                <gating:foci>
                  <gating:vertex><gating:coordinate data-type:value="90"/><gating:coordinate data-type:value="70"/></gating:vertex>
                  <gating:vertex><gating:coordinate data-type:value="150"/><gating:coordinate data-type:value="70"/></gating:vertex>
                </gating:foci>
                <gating:edge>
                  <gating:vertex><gating:coordinate data-type:value="190"/><gating:coordinate data-type:value="70"/></gating:vertex>
                  <gating:vertex><gating:coordinate data-type:value="50"/><gating:coordinate data-type:value="70"/></gating:vertex>
                  <gating:vertex><gating:coordinate data-type:value="120"/><gating:coordinate data-type:value="120"/></gating:vertex>
                  <gating:vertex><gating:coordinate data-type:value="120"/><gating:coordinate data-type:value="20"/></gating:vertex>
                </gating:edge>
              </gating:EllipsoidGate>
            </Gate>
          </Population>
        </Subpopulations>
      </SampleNode>
    </Sample>
  </SampleList>
</Workspace>`;
    const wsp = parseWsp(realStyleWsp);
    const evWsp = evaluateGateDag(ds, wsp.gates);
    expect(evWsp.counts.get('time_sec')).toBe(400);
    expect(evWsp.counts.get('ell_256')!).toBeGreaterThan(200);

    // 2. Gating-ML 2.0: gracefully skips unsupported <new-dimension> ratio gates and evaluates Time flin(T=150s)
    const gmlWithRatioAndTime = `<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes">
  <transforms:transformation transforms:id="time_s">
    <transforms:flin transforms:T="150" transforms:A="0"/>
  </transforms:transformation>
  <gating:RectangleGate gating:id="rat_gate">
    <gating:dimension gating:min="1" gating:max="5"><data-type:new-dimension data-type:transformation-ref="fratio_1"/></gating:dimension>
  </gating:RectangleGate>
  <gating:RectangleGate gating:id="gml_time">
    <gating:dimension gating:transformation-ref="time_s" gating:min="0" gating:max="1">
      <data-type:fcs-dimension data-type:name="Time"/>
    </gating:dimension>
  </gating:RectangleGate>
</gating:Gating-ML>`;
    // strict: true rejects missing <new-dimension> transformation-ref; strict: false prunes it into droppedGateIds
    expect(() => parseGatingMl(gmlWithRatioAndTime)).toThrow(/fratio_1/);
    const gml = parseGatingMl(gmlWithRatioAndTime, { strict: false });
    expect(gml.gates.map((g) => g.id)).toEqual(['gml_time']);
    expect(gml.droppedGateIds).toEqual(['rat_gate']);
    const evGml = evaluateGateDag(ds, gml.gates);
    expect(evGml.counts.get('gml_time')).toBe(400);
  });
});
