import { inflateSync } from 'node:zlib';
import { generatePbmcStarterBundle } from '@flowcyto/cyto-data';
import { describe, expect, it } from 'vitest';
import {
  computePopulationStats,
  crc32,
  escapePdfText,
  exportEventsCsv,
  exportFigurePdf,
  exportFigureSvg,
  exportPlotPdf,
  exportPlotSvg,
  exportPrismPzfx,
  exportPrismTablesPzfx,
  exportPythonHandoff,
  exportRFlowCoreScript,
  findChild,
  findChildren,
  getAttr,
  parseFcs,
  parseXml,
  type FcsDataset,
  type GateNode,
  type PopulationStats,
} from '../src/index.js';

function decodePngChunks(png: Uint8Array) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  expect(Array.from(png.subarray(0, 8))).toEqual(sig);
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const chunks: Array<{ type: string; data: Uint8Array }> = [];
  let pos = 8;
  while (pos < png.length) {
    const len = dv.getUint32(pos, false);
    const type = String.fromCharCode(...png.subarray(pos + 4, pos + 8));
    const data = png.subarray(pos + 8, pos + 8 + len);
    const storedCrc = dv.getUint32(pos + 8 + len, false);
    const actualCrc = crc32(png.subarray(pos + 4, pos + 8 + len));
    expect(actualCrc).toBe(storedCrc);
    chunks.push({ type, data });
    pos += 12 + len;
  }
  return chunks;
}

describe('Publication Figures & Scientific Exports (P0/P1 Regression Suite)', () => {
  const bundle = generatePbmcStarterBundle(400);
  const healthy = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
  const stim = parseFcs(bundle.files['PBMC_Stimulated_Donor1.fcs']);

  describe('P0 PDF Unicode, Positivity Signs, Raised Superscripts & ExtGState Alpha', () => {
    it('preserves positivity/negativity signs, 10^8/10^9 exponents, Greek markers, and Latin diacritics in escapePdfText', () => {
      expect(escapePdfText('IFN-γ⁺ CD4⁺ CD8⁻ T cells · 10 µg/mL (αβ) Δ')).toBe(
        'IFN-g+ CD4+ CD8- T cells - 10 ug/mL \\(ab\\) D',
      );
      expect(escapePdfText('10² 10⁶ 10⁸ 10⁹ 10¹² 10⁻²')).toBe(
        '10^2 10^6 10^8 10^9 10^12 10^-2',
      );
      expect(escapePdfText('Café − Donor 1 × 2 ± 0.5°')).toBe(
        'Cafe - Donor 1 x 2 +/- 0.5 deg',
      );
    });

    it('renders raised PDF superscript runs (Ts) for positivity signs and decade ticks up to 10^9 without literal carets', () => {
      const pdfBytes = exportPlotPdf(healthy, {
        xChannel: 'FITC-A',
        yChannel: 'PE-A',
        xTransform: { type: 'logicle', T: 1e9, W: 0.5, M: 7.5, A: 0 },
        yTransform: { type: 'log10', minDecade: 2, maxDecade: 6 },
        title: 'IFN-γ⁺ CD4⁺ CD8⁻ T cells · 10 µg/mL (αβ)',
      });
      const pdf = new TextDecoder().decode(pdfBytes);

      // Valid PDF 1.4 header, EOF, and byte-exact xref offset
      expect(pdf.startsWith('%PDF-1.4\n')).toBe(true);
      expect(pdf.trimEnd().endsWith('%%EOF')).toBe(true);
      const startXref = Number(pdf.match(/startxref\n(\d+)/)?.[1]);
      expect(pdf.indexOf('xref\n')).toBe(startXref);

      // Positivity/negativity signs MUST be rendered as superscript runs — never stripped!
      expect(pdf).toContain('(IFN-g) Tj');
      expect(pdf).toContain('(+) Tj');
      expect(pdf).toContain('( CD4) Tj');
      expect(pdf).toContain('( CD8) Tj');
      expect(pdf).toContain('(-) Tj');
      expect(pdf).toContain('10 ug/mL \\(ab\\)');

      // Decade ticks MUST use raised PDF Ts superscripts (not literal "10^2" or stripped "10")
      expect(pdf).not.toContain('10^');
      expect(pdf).toMatch(/\(10\) Tj \/F1 [\d.]+ Tf [\d.]+ Ts \(2\) Tj 0 Ts/);
      expect(pdf).toMatch(/\(10\) Tj \/F1 [\d.]+ Tf [\d.]+ Ts \(6\) Tj 0 Ts/);
      expect(pdf).toMatch(/\(10\) Tj \/F1 [\d.]+ Tf [\d.]+ Ts \(8\) Tj 0 Ts/);
      expect(pdf).toMatch(/\(10\) Tj \/F1 [\d.]+ Tf [\d.]+ Ts \(9\) Tj 0 Ts/);
    });

    it('uses PDF ExtGState alpha transparency for overlaid histograms and places legend outside plot peaks', () => {
      const pdfBytes = exportPlotPdf(healthy, {
        xChannel: 'APC-A',
        plotType: 'histogram',
        primaryLabel: 'Healthy Donor',
        primaryColor: '#0284c7',
        comparator: {
          dataset: stim,
          label: 'Stimulated Donor',
          color: '#f97316',
        },
      });
      const pdf = new TextDecoder().decode(pdfBytes);

      // ExtGState alpha resources declared and invoked for translucent histogram fills
      expect(pdf).toContain('/ExtGState <<');
      expect(pdf).toContain('/ca 0.28 /CA 1');
      expect(pdf).toContain('/ca 0.12 /CA 1');
      expect(pdf).toContain('/GSFill gs');
      expect(pdf).toContain('/GSGate gs');
      expect(pdf).toContain('[4 2] 0 d');

      // Histogram Y-axis normalization scale and label present in PDF
      expect(pdf).toContain('(0%) Tj');
      expect(pdf).toContain('(50%) Tj');
      expect(pdf).toContain('(100%) Tj');
      expect(pdf).toContain('(Norm. Count \\(% Max\\)) Tj');

      // SVG histogram also includes Y-axis normalization label & external header-strip legend
      const svg = exportPlotSvg(healthy, {
        xChannel: 'APC-A',
        plotType: 'histogram',
        primaryLabel: 'Healthy Donor',
        comparator: { dataset: stim, label: 'Stimulated Donor', color: '#f97316' },
      });
      expect(svg).toContain('Norm. Count (% Max)');
      expect(svg).toContain('>0%<');
      expect(svg).toContain('>50%<');
      expect(svg).toContain('>100%<');
      // Legend rect y=30 is strictly above plot clip y=54 (cannot obscure histogram peaks!)
      const clipRectY = Number(/<clipPath id="plot-clip"><rect[^>]*y="([\d.]+)"/.exec(svg)?.[1]);
      const legendRectY = Number(/class="comparator-legend"[\s\S]*?<rect[^>]*y="([\d.]+)"/.exec(svg)?.[1]);
      const legendRectH = Number(/class="comparator-legend"[\s\S]*?<rect[^>]*height="([\d.]+)"/.exec(svg)?.[1]);
      expect(legendRectY + legendRectH).toBeLessThan(clipRectY);
    });
  });

  describe('P0/P1 Illustrator/Figma-Clean Multi-Panel SVG & Crisp Density Raster', () => {
    it('emits single root <svg>, zero nested <svg>, unique plot-clip-p* IDs, semantic layers, and mm journal width', () => {
      const panels = [
        { ds: healthy, options: { xChannel: 'FSC-A', yChannel: 'SSC-A', title: 'A  Healthy · Density', width: 480, height: 380 } },
        { ds: stim, options: { xChannel: 'FSC-A', yChannel: 'SSC-A', plotType: 'contour' as const, title: 'B  Stimulated · Contour', width: 480, height: 380 } },
        {
          ds: healthy,
          options: {
            xChannel: 'APC-A',
            plotType: 'histogram' as const,
            title: 'C  Healthy · CD45RA',
            comparator: { dataset: stim, label: 'Stimulated' },
            width: 480,
            height: 380,
          },
        },
        { ds: stim, options: { xChannel: 'PE-A', plotType: 'histogram' as const, title: 'D  Stimulated · CD4', width: 480, height: 380 } },
      ];

      const svg = exportFigureSvg(panels, { widthMm: 180 });
      expect(svg.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
      // Single root <svg> ONLY — zero nested <svg> elements
      expect(svg.match(/<svg\b/g)).toHaveLength(1);
      expect(svg).toContain('width="180.0mm"');
      expect(svg).toContain('viewBox="0 0 960 760"');
      expect(svg).toContain('font-family="Helvetica, Arial, sans-serif"');
      expect(svg).not.toContain('Inter,');

      // Unique per-panel clipPath IDs and ZERO duplicate id attributes anywhere
      expect(svg).not.toContain('id="plot-clip"');
      for (let i = 0; i < 4; i++) {
        expect(svg).toContain(`<clipPath id="plot-clip-p${i}">`);
        expect(svg).toContain(`<g id="panel-${i}"`);
      }
      const allIds = [...svg.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
      expect(new Set(allIds).size).toBe(allIds.length);

      // Semantic Illustrator/Figma layer groups present
      expect(svg).toContain('data-layer="data"');
      expect(svg).toContain('data-layer="gates"');
      expect(svg).toContain('data-layer="axes"');
      expect(svg).toContain('data-layer="labels"');
      expect(svg).toContain('data-layer="legend"');

      // Well-formed XML check via parseXml
      const parsed = parseXml(svg);
      expect(parsed.localName).toBe('svg');
    });

    it('embeds a valid lossless PNG density raster (correctly oriented) in SVG and an Indexed Image XObject in PDF', () => {
      // Synthetic dataset with a tight cluster strictly in top-right (high X, high Y)
      const n = 200;
      const xCol = new Float32Array(n).fill(230000);
      const yCol = new Float32Array(n).fill(230000);
      const fscCh = healthy.channels.find((c) => c.name === 'FSC-A')!;
      const sscCh = healthy.channels.find((c) => c.name === 'SSC-A')!;
      const synthetic: FcsDataset = {
        ...healthy,
        eventCount: n,
        channels: [fscCh, sscCh],
        columns: [xCol, yCol],
      };

      const svg = exportPlotSvg(synthetic, {
        xChannel: 'FSC-A',
        yChannel: 'SSC-A',
        xTransform: { type: 'linear', min: 0, max: 262144 },
        yTransform: { type: 'linear', min: 0, max: 262144 },
        bins: 64,
      });

      const imgMatch = /href="data:image\/png;base64,([A-Za-z0-9+/=]+)"/.exec(svg);
      expect(imgMatch).not.toBeNull();
      const pngBytes = Uint8Array.from(Buffer.from(imgMatch![1], 'base64'));
      const chunks = decodePngChunks(pngBytes);
      expect(chunks.map((c) => c.type)).toEqual(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND']);

      const idat = chunks.find((c) => c.type === 'IDAT')!.data;
      const rawScanlines = inflateSync(idat);
      expect(rawScanlines.length).toBe(64 * (1 + 64));

      // Verify top-right pixel (row ~7, col ~56) is populated while bottom-left (row ~56, col ~7) is empty (0)
      const topRightVal = rawScanlines[7 * 65 + 1 + 56];
      const bottomLeftVal = rawScanlines[56 * 65 + 1 + 7];
      expect(topRightVal).toBeGreaterThan(0);
      expect(bottomLeftVal).toBe(0);

      // PDF density embeds Indexed Image XObject via pure-ASCII /ASCIIHexDecode
      const pdfBytes = exportPlotPdf(synthetic, {
        xChannel: 'FSC-A',
        yChannel: 'SSC-A',
        xTransform: { type: 'linear', min: 0, max: 262144 },
        yTransform: { type: 'linear', min: 0, max: 262144 },
        bins: 64,
      });
      const pdf = new TextDecoder().decode(pdfBytes);
      expect(pdf).toContain('/Subtype /Image /Width 64 /Height 64');
      expect(pdf).toContain('/ColorSpace [/Indexed /DeviceRGB 255 <');
      expect(pdf).toContain('/Filter /ASCIIHexDecode');
      expect(pdf).toContain('/Im0D Do');
    });
  });

  describe('P0/P1 Contour, Zebra, Sibling Gates & Quadrant Percentages in SVG & PDF', () => {
    it('exports vector contour and zebra plots in PDF (never falling back to density raster)', () => {
      const pdfContour = new TextDecoder().decode(
        exportPlotPdf(healthy, {
          xChannel: 'FSC-A',
          yChannel: 'SSC-A',
          plotType: 'contour',
        }),
      );
      expect(pdfContour).not.toContain('/Subtype /Image');
      expect(pdfContour).toMatch(/[\d.]+ [\d.]+ m [\d.]+ [\d.]+ l/);

      const pdfZebra = new TextDecoder().decode(
        exportPlotPdf(healthy, {
          xChannel: 'FSC-A',
          yChannel: 'SSC-A',
          plotType: 'zebra',
        }),
      );
      expect(pdfZebra).not.toContain('/Subtype /Image');
      expect(pdfZebra).toContain('1.6 w');
    });

    it('renders all 4 sibling quadrants with percentages, polygon/range gate labels, and clamped rect labels in SVG & PDF', () => {
      const quadGates: GateNode[] = (['Q1', 'Q2', 'Q3', 'Q4'] as const).map((region) => ({
        id: `q_${region}`,
        name: `Memory ${region}`,
        parentId: null,
        type: 'quadrant',
        xChannel: 'APC-A',
        yChannel: 'BV605-A',
        cx: 0.48,
        cy: 0.52,
        region,
      }));
      const annotations = {
        q_Q1: { pctParent: 31.5, label: '31.5%', active: true },
        q_Q2: { pctParent: 24.0, label: '24.0%', active: false },
        q_Q3: { pctParent: 18.2, label: '18.2%', active: false },
        q_Q4: { pctParent: 26.3, label: '26.3%', active: false },
      };

      const svgQuad = exportPlotSvg(healthy, {
        xChannel: 'APC-A',
        yChannel: 'BV605-A',
        gates: quadGates,
        gateAnnotations: annotations,
      });
      for (const [q, pct] of [
        ['Q1', '31.5%'],
        ['Q2', '24.0%'],
        ['Q3', '18.2%'],
        ['Q4', '26.3%'],
      ]) {
        expect(svgQuad).toContain(`>${q}<`);
        expect(svgQuad).toContain(`>${pct}<`);
      }

      const pdfQuad = new TextDecoder().decode(
        exportPlotPdf(healthy, {
          xChannel: 'APC-A',
          yChannel: 'BV605-A',
          gates: quadGates,
          gateAnnotations: annotations,
        }),
      );
      expect(pdfQuad).toContain('[4 3] 0 d');
      expect(pdfQuad).toContain('(Q1 31.5%) Tj');
      expect(pdfQuad).toContain('(Q2 24.0%) Tj');
      expect(pdfQuad).toContain('(Q3 18.2%) Tj');
      expect(pdfQuad).toContain('(Q4 26.3%) Tj');

      // Polygon & top-edge rectangle gates render names + % Parent and never collide with title
      const polyAndTopRect: GateNode[] = [
        {
          id: 'g_cells',
          name: 'Cells',
          parentId: null,
          type: 'polygon',
          xChannel: 'FSC-A',
          yChannel: 'SSC-A',
          vertices: [
            [0.2, 0.2],
            [0.8, 0.2],
            [0.8, 0.7],
            [0.2, 0.7],
          ],
        },
        {
          id: 'g_top',
          name: 'TopGate',
          parentId: null,
          type: 'rectangle',
          xChannel: 'FSC-A',
          yChannel: 'SSC-A',
          xMin: 0.1,
          xMax: 0.4,
          yMin: 0.8,
          yMax: 1.0,
        },
      ];
      const svgGates = exportPlotSvg(healthy, {
        xChannel: 'FSC-A',
        yChannel: 'SSC-A',
        gates: polyAndTopRect,
        gateAnnotations: {
          g_cells: { pctParent: 92.5, active: true },
          g_top: { pctParent: 4.2, active: false },
        },
      });
      expect(svgGates).toContain('>Cells<');
      expect(svgGates).toContain('>92.5%<');
      // TopGate label y must be strictly inside plot frame (>= padT + 14 = 50), NEVER colliding with title y=22
      const topLabelY = Number(/<text[^>]*y="([\d.]+)"[^>]*><tspan[^>]*>TopGate<\/tspan>/.exec(svgGates)?.[1]);
      expect(topLabelY).toBeGreaterThanOrEqual(50);

      const pdfGates = new TextDecoder().decode(
        exportPlotPdf(healthy, {
          xChannel: 'FSC-A',
          yChannel: 'SSC-A',
          gates: polyAndTopRect,
          gateAnnotations: { g_cells: { pctParent: 92.5, active: true } },
        }),
      );
      expect(pdfGates).toContain('(Cells 92.5%) Tj');

      // Multi-panel PDF with journal width preset (180 mm -> 510.24 pt) and per-panel clipping
      const multiPdf = new TextDecoder().decode(
        exportFigurePdf(
          [
            { ds: healthy, options: { xChannel: 'FSC-A', yChannel: 'SSC-A', title: 'A  Cells' } },
            { ds: stim, options: { xChannel: 'APC-A', plotType: 'histogram', title: 'B  CD45RA' } },
          ],
          { widthMm: 180 },
        ),
      );
      expect(multiPdf).toContain('/MediaBox [0 0 510.24 ');
      expect(multiPdf).toContain('0 0 480 380 re W n');
      const startXref = Number(multiPdf.match(/startxref\n(\d+)/)?.[1]);
      expect(multiPdf.indexOf('xref\n')).toBe(startXref);
    });
  });

  describe('P0 GraphPad Prism .pzfx Schema Compliance & Duplicate Gate Disambiguation', () => {
    it('emits Prism 5.00 schema-compliant XML and disambiguates duplicate gate names across branches', () => {
      const makeStat = (
        gateId: string,
        gateName: string,
        parentId: string | null,
        count: number,
        pctParent: number,
      ): PopulationStats => ({
        gateId,
        gateName,
        parentId,
        count,
        pctParent,
        pctTotal: pctParent / 2,
        channels: {},
      });

      const sampleStats: PopulationStats[] = [
        makeStat('g_cd4', 'CD4+', null, 5000, 50.0),
        makeStat('g_cd4_cd25', 'CD25+', 'g_cd4', 600, 12.0),
        makeStat('g_cd8', 'CD8+', null, 3000, 30.0),
        makeStat('g_cd8_cd25', 'CD25+', 'g_cd8', 150, 5.0),
      ];

      const pzfx = exportPrismPzfx(
        [
          {
            groupName: 'Healthy\x07\x00Group',
            samples: [
              { sampleName: 'D1', stats: sampleStats },
              { sampleName: 'D2', stats: sampleStats },
            ],
          },
          {
            groupName: 'Stimulated',
            samples: [{ sampleName: 'S1', stats: sampleStats }],
          },
        ],
        'pctParent',
      );

      // Well-formed XML (illegal control chars \x00/\x07 stripped!)
      expect(pzfx).not.toMatch(/[\x00-\x08\x0B\x0C\x0E-\x1F]/);
      const root = parseXml(pzfx);
      expect(root.localName).toBe('GraphPadPrismFile');
      expect(getAttr(root, 'xmlns')).toBe('http://graphpad.com/prism/Prism.htm');
      expect(getAttr(root, 'PrismXMLVersion')).toBe('5.00');

      // TableSequence registers Table0
      const seq = findChild(root, 'TableSequence');
      expect(seq).toBeDefined();
      const ref = findChild(seq!, 'Ref');
      expect(getAttr(ref!, 'ID')).toBe('Table0');

      // Table has required YFormat="replicates" and Replicates="2"
      const table = findChild(root, 'Table')!;
      expect(getAttr(table, 'YFormat')).toBe('replicates');
      expect(getAttr(table, 'Replicates')).toBe('2');

      // RowTitlesColumn has NO <Title> child and contains ALL 4 disambiguated rows
      const rowTitlesCol = findChild(table, 'RowTitlesColumn')!;
      expect(findChild(rowTitlesCol, 'Title')).toBeUndefined();
      const rowLabels = findChildren(findChild(rowTitlesCol, 'Subcolumn')!, 'd').map((d) => d.text);
      expect(rowLabels).toEqual(['CD4+', 'CD4+ / CD25+', 'CD8+', 'CD8+ / CD25+']);

      // Both CD25+ branch values (12.000 and 5.000) preserved without overwriting!
      const firstYCol = findChildren(table, 'YColumn')[0];
      const firstSubVals = findChildren(findChildren(firstYCol, 'Subcolumn')[0], 'd').map((d) => d.text);
      expect(firstSubVals).toEqual(['50.000', '12.000', '30.000', '5.000']);

      // Count metric uses Decimals="0" and integer values
      const pzfxCount = exportPrismPzfx(
        [{ groupName: 'G1', samples: [{ sampleName: 'D1', stats: sampleStats }] }],
        'count',
      );
      expect(pzfxCount).toContain('Decimals="0"');
      expect(pzfxCount).toContain('<d>600</d>');
      expect(pzfxCount).toContain('<d>150</d>');
      expect(pzfxCount).not.toContain('600.000');
    });

    it('emits valid multi-table Prism XML via exportPrismTablesPzfx with TableSequence and no RowTitlesColumn <Title>', () => {
      const pzfx = exportPrismTablesPzfx([
        {
          id: 'Table0',
          title: 'Group — % Parent',
          rowTitles: ['Donor1', 'Donor2'],
          columns: [{ title: 'CD4+ % Parent', decimals: 2, values: [42.123456, 39.8] }],
        },
        {
          id: 'Table1',
          title: 'Group — MFI',
          rowTitles: ['Donor1', 'Donor2'],
          columns: [{ title: 'CD4+ MFI (APC-A)', decimals: 2, values: [12345.6789, Number.NaN] }],
        },
      ]);
      const root = parseXml(pzfx);
      expect(getAttr(root, 'xmlns')).toBe('http://graphpad.com/prism/Prism.htm');
      const refs = findChildren(findChild(root, 'TableSequence')!, 'Ref').map((r) => getAttr(r, 'ID'));
      expect(refs).toEqual(['Table0', 'Table1']);
      const tables = findChildren(root, 'Table');
      expect(tables).toHaveLength(2);
      for (const t of tables) {
        const rtc = findChild(t, 'RowTitlesColumn')!;
        expect(findChild(rtc, 'Title')).toBeUndefined();
      }
      expect(pzfx).toContain('<d>42.12</d>');
      expect(pzfx).toContain('<d>12345.68</d>');
      expect(pzfx).not.toContain('NaN');
    });
  });

  describe('P0 R flowCore & Python AnnData / FlowKit Scripts', () => {
    it('round-trips distinct Float32 events through CSV and the AnnData handoff', () => {
      const values = new Float32Array([100000, 100000.25, 10.0000105, -12345.678, 0]);
      const dataset: FcsDataset = {
        ...healthy,
        channels: healthy.channels.slice(0, 1),
        columns: [values],
        eventCount: values.length,
      };

      const csv = exportEventsCsv(dataset);
      const rows = csv.trimEnd().split('\n').slice(1);
      expect(Float32Array.from(rows, Number)).toEqual(values);
      expect(exportPythonHandoff(dataset).eventsCsv).toBe(csv);
    });

    it('generates valid R flowCore script with CytoML, $SPILL/SPILL detection, and guarded estimateLogicle', () => {
      const rScript = exportRFlowCoreScript(healthy, { fcsFileName: 'Donor (PBMC) "1".fcs' });
      expect(rScript).toContain('library(flowCore)');
      expect(rScript).toContain('library(flowWorkspace)');
      expect(rScript).toContain('CytoML');
      expect(rScript).toContain('spillover(ff)');
      expect(rScript).toContain('"$SPILLOVER", "$SPILL", "SPILL"');
      expect(rScript).toContain('if (length(fl_cols) > 0)');
      expect(rScript).toContain('tryCatch(');
      expect(rScript).toContain('lgcl <- estimateLogicle(ff, channels = fl_cols)');
      expect(rScript).toContain('ff_tx <- transform(ff, lgcl)');
      expect(rScript).toContain('Donor (PBMC) \\"1\\".fcs');
      expect(rScript).toContain('Cluster_');

      // Cell cycle modality excludes linear DNA channels (PI-A, DAPI) from logicle
      const cycleDs: FcsDataset = { ...healthy, modality: 'cell_cycle' };
      const rCycle = exportRFlowCoreScript(cycleDs);
      expect(rCycle).toContain('PI-|DAPI');
    });

    it('generates valid Python AnnData (.h5ad) and FlowKit 1.x handoff scripts', () => {
      const py = exportPythonHandoff(healthy, { fcsFileName: 'subdir/PBMC_Healthy.fcs', maxEvents: 20 });
      // anndata_export.py avoids None spillover, converts spillover matrix to float64 numpy array, and sanitizes .h5ad filename
      expect(py.exportAnnDataScript).not.toContain('"spillover": meta.get("spillover")');
      expect(py.exportAnnDataScript).toContain('np.asarray(spill["matrix"], dtype=np.float64)');
      expect(py.exportAnnDataScript).toContain('df.columns = var.index');
      expect(py.exportAnnDataScript).toContain('adata.write_h5ad("PBMC_Healthy.h5ad")');

      // flowkit_load.py uses modern FlowKit 1.x fk.Workspace API instead of removed import_flowjo_workspace
      expect(py.loadFlowKitScript).toContain('fk.Workspace(');
      expect(py.loadFlowKitScript).toContain('ws.analyze_samples()');
      expect(py.loadFlowKitScript).toContain('ws.get_analysis_report()');
      expect(py.loadFlowKitScript).not.toContain('import_flowjo_workspace');
    });
  });

  describe('Existing stats export integration', () => {
    it('exports stats cleanly into schema-compliant Prism XML with zero NaNs', () => {
      const gates: GateNode[] = [
        {
          id: 'g_cells',
          name: 'Cells',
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
      const stats = computePopulationStats(healthy, gates);
      const pzfx = exportPrismPzfx([{ groupName: 'Healthy', samples: [{ sampleName: healthy.sampleName, stats }] }]);
      expect(pzfx).toContain('xmlns="http://graphpad.com/prism/Prism.htm"');
      expect(pzfx).toContain('<TableSequence Selected="1">');
      expect(pzfx).not.toContain('NaN');
    });
  });
});
