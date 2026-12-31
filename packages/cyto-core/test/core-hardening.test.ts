import { describe, expect, it } from 'vitest';
import {
  analyzeStudy,
  applyCytoNorm,
  buildOsiHandoffV2Envelope,
  compareSamples,
  createEmptyWorkspace,
  executeCytoTool,
  exportEventsCsv,
  exportOsiPopulationHandoffV2,
  exportOsiSvgPanelHandoffV2,
  exportPlotSvg,
  exportStatsTable,
  fitCytoNormModel,
  GateNodeSchema,
  inspectAndValidateOsiSvg,
  parseFcs,
  parseWorkspaceJson,
  publishReportToNotion,
  serializeWorkspaceJson,
  TOOL_SCHEMAS,
  TransformSpecSchema,
  unmixSpectral,
  writeFcs,
  type CytoNormModel,
  type FcsDataset,
  type PopulationStats,
  type SpectralUnmixingModel,
} from '../src/index.js';

function makeDataset(
  sampleName: string,
  channelNames: string[],
  columns: Float32Array[],
  keywords: Record<string, string> = {},
): FcsDataset {
  const eventCount = columns[0]?.length ?? 0;
  return {
    version: 'FCS3.1',
    sampleName,
    modality: 'conventional',
    eventCount,
    channels: channelNames.map((name, index) => ({
      index: index + 1,
      name,
      stain: name,
      label: name,
      range: 262144,
      bits: 32,
      amplification: [0, 0],
      gain: 1,
      isScatterOrTime: /^(?:FSC|SSC|Time)/i.test(name),
    })),
    columns,
    keywords: {
      $FIL: sampleName,
      ...keywords,
    },
  };
}

describe('@flowcyto/cyto-core hardening regressions', () => {
  it('P0-FC2-3 & P2-FC2-1: CytoNorm Fritsch-Carlson radius-3 clamp guarantees strict monotonicity (0 rank inversions) and validates models', () => {
    const quantiles = [0, 0.25, 0.5, 0.75, 1];
    const refKnots = [0, 10, 100, 110, 120];
    const batchKnots = [0, 80, 90, 100, 120];
    const nAnchor = 401;
    const interp = (knots: number[], u: number): number => {
      const seg = Math.min(3, Math.floor(u * 4));
      const local = u * 4 - seg;
      return knots[seg] + local * (knots[seg + 1] - knots[seg]);
    };
    const refCol = new Float32Array(nAnchor);
    const batchCol = new Float32Array(nAnchor);
    for (let i = 0; i < nAnchor; i++) {
      const u = i / (nAnchor - 1);
      refCol[i] = interp(refKnots, u);
      batchCol[i] = interp(batchKnots, u);
    }

    const refDs = makeDataset('Ref_Anchor.fcs', ['CD4-PE'], [refCol]);
    const batchDs = makeDataset('BatchB_Anchor.fcs', ['CD4-PE'], [batchCol]);
    const model = fitCytoNormModel({
      anchorControlsByBatch: { ref: refDs, batchB: batchDs },
      channels: ['CD4-PE'],
      numClusters: 1,
      quantiles,
      transforms: { 'CD4-PE': { type: 'linear', min: 0, max: 200 } },
      seed: 7,
    });

    const probeValues = new Float32Array(241);
    for (let i = 0; i < probeValues.length; i++) {
      probeValues[i] = i * 0.5;
    }
    const probeDs = makeDataset('BatchB_Sample.fcs', ['CD4-PE'], [probeValues]);
    const normed = applyCytoNorm(probeDs, 'batchB', model).dataset.columns[0];

    let inversions = 0;
    for (let i = 1; i < normed.length; i++) {
      if (normed[i] + 1e-5 < normed[i - 1]) {
        inversions++;
      }
    }
    expect(inversions).toBe(0);

    // P2-FC2-1: Malformed CytoNorm model rejected by both applyCytoNorm and Workspace codec
    const brokenModel: CytoNormModel = {
      ...model,
      batches: [
        model.batches[0],
        {
          ...model.batches[1],
          globalSplines: [
            {
              x: [10, 5, 20], // non-monotonic knots!
              y: [10, 15, 20],
              m: [1, 1, 1],
              tailSlope: 1,
            },
          ],
        },
      ],
    };
    expect(() => applyCytoNorm(probeDs, 'batchB', brokenModel)).toThrow(/strictly increasing/i);

    const ws = createEmptyWorkspace('Norm WS');
    (ws as unknown as { batchNormModels: unknown[] }).batchNormModels = [
      { id: 'bn1', name: 'Broken', createdAt: new Date().toISOString(), model: brokenModel },
    ];
    expect(() => parseWorkspaceJson(JSON.stringify(ws))).toThrow();
  });

  it('P1-FC2-1: unmixSpectral recovers finite abundances when 1 detector is NaN (finiteD >= F) and marks NaN (never silent 0) when underdetermined', () => {
    const model: SpectralUnmixingModel = {
      id: 'spec-3x2',
      name: '3-Detector 2-Endmember',
      detectors: ['V1-A', 'V2-A', 'B1-A'],
      endmembers: ['FluorA', 'FluorB'],
      signatures: [
        [1.0, 0.0],
        [0.2, 0.8],
        [0.0, 1.0],
      ],
      includeAutofluorescence: false,
      conditionNumber: 1.5,
      method: 'nnls',
    };

    // Event 0: clean [1000, 920, 900] -> true abundances [1000, 900]
    // Event 1: B1-A is NaN [1000, 920, NaN] -> 2 finite detectors >= 2 endmembers => still solvable -> ~[1000, 900]
    // Event 2: V2-A & B1-A both NaN [1000, NaN, NaN] -> 1 finite detector < 2 endmembers => must emit NaN, NEVER (0, 0)!
    const ds = makeDataset(
      'Spectral_NaN.fcs',
      ['V1-A', 'V2-A', 'B1-A'],
      [
        new Float32Array([1000, 1000, 1000]),
        new Float32Array([920, 920, Number.NaN]),
        new Float32Array([900, Number.NaN, Number.NaN]),
      ],
    );

    for (const method of ['nnls', 'ols', 'wls'] as const) {
      const res = unmixSpectral(ds, model, method);
      const colA = res.dataset.columns.find((_, idx) => res.dataset.channels[idx].name === 'FluorA')!;
      const colB = res.dataset.columns.find((_, idx) => res.dataset.channels[idx].name === 'FluorB')!;
      expect(colA[0]).toBeCloseTo(1000, 0);
      expect(colB[0]).toBeCloseTo(900, 0);

      expect(Number.isFinite(colA[1])).toBe(true);
      expect(Number.isFinite(colB[1])).toBe(true);
      expect(colA[1]).toBeCloseTo(1000, 0);
      expect(colB[1]).toBeCloseTo(900, 0);
      expect(Number.isNaN(res.rmsResiduals[1])).toBe(true);

      expect(Number.isNaN(colA[2])).toBe(true);
      expect(Number.isNaN(colB[2])).toBe(true);
    }
  });

  it('P1-FC2-5 & P1-XS-4: escapes SVG clipId injection, neutralizes leading-whitespace CSV formulas, and blanks non-finite CSV event cells', () => {
    const ds = makeDataset(
      'Plot_Sample.fcs',
      ['FSC-A', 'SSC-A'],
      [
        new Float32Array([1000, Number.NaN, Number.POSITIVE_INFINITY]),
        new Float32Array([2000, 3000, Number.NEGATIVE_INFINITY]),
      ],
    );

    const svg = exportPlotSvg(ds, {
      xChannel: 'FSC-A',
      yChannel: 'SSC-A',
      clipId: 'evil"><script>alert(1)</script><g id="x',
      gates: [
        {
          id: 'g1',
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
      ],
    });
    expect(svg).not.toContain('<script>');
    expect(svg).not.toContain('alert(1)</script>');

    const evCsv = exportEventsCsv(ds);
    expect(evCsv).not.toContain('NaN');
    expect(evCsv).not.toContain('Infinity');
    const lines = evCsv.trim().split('\n');
    expect(lines[2]).toBe(',3000');
    expect(lines[3]).toBe(',');

    const stats: PopulationStats[] = [
      {
        gateId: 'root',
        gateName: ' =HYPERLINK("https://evil.example")',
        parentId: null,
        count: 3,
        parentCount: 3,
        totalCount: 3,
        pctParent: 100,
        pctTotal: 100,
        channels: {},
      },
    ];
    const statsCsv = exportStatsTable(stats, 'csv', '\t@CMD()');
    expect(statsCsv).toContain("'\t@CMD()");
    expect(statsCsv).toContain('"\' =HYPERLINK(""https://evil.example"")"');

    const handoff = exportOsiPopulationHandoffV2({
      payloadFormat: 'csv',
      includeRoot: true,
      samples: [
        {
          sampleId: 's1',
          sampleName: ' =IMPORTXML()',
          condition: ' +EVIL()',
          stats,
          rawSha256: 'a'.repeat(64),
        },
      ],
    });
    expect(handoff.csv).toContain('"\'=IMPORTXML()"');
    expect(handoff.csv).toContain('"\'+EVIL()"');
    expect(handoff.csv).toContain('"\' =HYPERLINK(""https://evil.example"")"');
  });

  it('P1-FC-1: parseFcs rejects dual-view HEADER-vs-TEXT polyglots, downward $TOT truncation, non-digit $PAR, and corrupt $SPILLOVER', () => {
    const cleanDs = makeDataset(
      'Clean.fcs',
      ['FSC-A', 'FITC-A'],
      [new Float32Array([100, 200, 300, 400, 500]), new Float32Array([10, 20, 30, 40, 50])],
    );
    const validBytes = writeFcs(cleanDs);
    expect(parseFcs(validBytes).eventCount).toBe(5);

    const makeRawFcs = (text: string, hdrDataStart: number, hdrDataEnd: number, extraDataBytes: number): Uint8Array => {
      const enc = new TextEncoder();
      const textStart = 58;
      const textBytes = enc.encode(text);
      const textEnd = textStart + textBytes.byteLength - 1;
      const header =
        'FCS3.1    ' +
        String(textStart).padStart(8, ' ') +
        String(textEnd).padStart(8, ' ') +
        String(hdrDataStart).padStart(8, ' ') +
        String(hdrDataEnd).padStart(8, ' ') +
        '       0       0';
      const total = Math.max(textEnd + 1, hdrDataEnd + 1, extraDataBytes);
      const out = new Uint8Array(total);
      out.set(enc.encode(header), 0);
      out.set(textBytes, textStart);
      return out;
    };

    const dualView = makeRawFcs(
      '/$DATATYPE/F/$MODE/L/$BYTEORD/1,2,3,4/$PAR/2/$TOT/2/$P1N/FSC-A/$P1B/32/$P1R/262144/$P2N/SSC-A/$P2B/32/$P2R/262144/$BEGINDATA/300/$ENDDATA/315/',
      256,
      271,
      360,
    );
    expect(() => parseFcs(dualView)).toThrow(/FCS_HEADER_CONFLICT/);

    const downwardTot = makeRawFcs(
      '/$DATATYPE/F/$MODE/L/$BYTEORD/1,2,3,4/$PAR/2/$TOT/2/$P1N/FSC-A/$P1B/32/$P1R/262144/$P2N/SSC-A/$P2B/32/$P2R/262144/$BEGINDATA/256/$ENDDATA/295/',
      256,
      295,
      296,
    );
    expect(() => parseFcs(downwardTot)).toThrow(/FCS_DATA_SIZE_MISMATCH/);

    const badPar = makeRawFcs(
      '/$DATATYPE/F/$MODE/L/$BYTEORD/1,2,3,4/$PAR/2xyz/$TOT/1/$P1N/FSC-A/$P1B/32/$P1R/262144/$P2N/SSC-A/$P2B/32/$P2R/262144/$BEGINDATA/256/$ENDDATA/263/',
      256,
      263,
      264,
    );
    expect(() => parseFcs(badPar)).toThrow(/\$PAR/i);

    const badSpill = makeRawFcs(
      '/$DATATYPE/F/$MODE/L/$BYTEORD/1,2,3,4/$PAR/2/$TOT/1/$P1N/FITC-A/$P1B/32/$P1R/262144/$P2N/PE-A/$P2B/32/$P2R/262144/$SPILLOVER/2,FITC-A,PE-A,1,corrupt,0,1/$BEGINDATA/320/$ENDDATA/327/',
      320,
      327,
      328,
    );
    expect(() => parseFcs(badSpill)).toThrow(/SPILLOVER/i);
  });

  it('P0-XS-4: osi-handoff-v2 SVG sanitizer matches osi-core::sanitize_svg cleanSha256 byte-for-byte and blocks unsupported elements', () => {
    // Canonical SVG sanitizer fixture verifying byte-for-byte cleanSha256 parity with osi-core::sanitize_svg
    const repro12Svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">\n  <rect x="0" y="0" width="50" height="50" fill="#0072B2"/>\n</svg>';
    const checked = inspectAndValidateOsiSvg(repro12Svg);
    expect(checked.cleanSvg).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="100" height="100"><rect x="0" y="0" width="50" height="50" fill="#0072B2"></rect></svg>',
    );
    expect(checked.cleanSha256).toBe(
      '6645ce5c22d5b4970508682d45125f72eae347b240ae9de405621783c2499b10',
    );

    const rawEnv = buildOsiHandoffV2Envelope({
      toApp: 'figsmith',
      payloadContract: 'osi.panel.svg/1',
      mimeType: 'image/svg+xml',
      fileName: 'panel.svg',
      label: 'Test Panel',
      payload: repro12Svg,
      rawInputSha256s: ['b'.repeat(64)],
    });
    expect(rawEnv.envelope.cleanSha256).toBe(
      '6645ce5c22d5b4970508682d45125f72eae347b240ae9de405621783c2499b10',
    );

    const panelBundle = exportOsiSvgPanelHandoffV2({
      svg: repro12Svg,
      rawInputSha256s: ['b'.repeat(64)],
    });
    expect(panelBundle.envelope.cleanSha256).toBe(
      '6645ce5c22d5b4970508682d45125f72eae347b240ae9de405621783c2499b10',
    );
    expect(panelBundle.envelope.rawSha256).toBe(
      '6645ce5c22d5b4970508682d45125f72eae347b240ae9de405621783c2499b10',
    );

    for (const badTag of [
      'switch',
      'foreignObject',
      'filter',
      'mask',
      'pattern',
      'marker',
      'symbol',
      'textPath',
    ]) {
      expect(() =>
        inspectAndValidateOsiSvg(
          `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><${badTag}/></svg>`,
        ),
      ).toThrow(/unsupported/i);
    }
  });

  it('P0-FC-3, P1-FC-2 & P1-FC-3: strict schemas reject unknown keys, notion_export avoids 50/50 split, Notion origin SSRF is blocked, and donor replicates aggregate', async () => {
    const schemaNames = Object.keys(TOOL_SCHEMAS) as Array<keyof typeof TOOL_SCHEMAS>;
    expect(schemaNames.length).toBeGreaterThanOrEqual(24);
    for (const name of schemaNames) {
      const parsed = TOOL_SCHEMAS[name].safeParse({ __unexpected_extra_key__: 123 });
      expect(parsed.success, `TOOL_SCHEMAS.${String(name)} must reject unknown keys`).toBe(false);
    }
    expect(
      TransformSpecSchema.safeParse({ type: 'arcsinh', cofactor: 5, bogusField: true }).success,
    ).toBe(false);
    expect(
      GateNodeSchema.safeParse({
        id: 'g1',
        name: 'Cells',
        parentId: null,
        type: 'range',
        xChannel: 'FSC-A',
        min: 0.2,
        max: 0.8,
        extraKey: 'nope',
      }).success,
    ).toBe(false);

    // 2. notion_export with 4 unlabeled samples must NOT fabricate a 50/50 comparison
    const ws = createEmptyWorkspace('Four Unlabeled Samples');
    ws.gates = [
      {
        id: 'pos',
        name: 'Pos',
        parentId: null,
        type: 'range',
        xChannel: 'CD4-PE',
        min: 0.5,
        max: 1.0,
      },
    ];
    const datasets = new Map<string, FcsDataset>();
    for (let i = 1; i <= 4; i++) {
      const id = `tube_${i}`;
      datasets.set(
        id,
        makeDataset(`Tube_${i}.fcs`, ['CD4-PE'], [new Float32Array([10, 200000, 220000, 50])]),
      );
      ws.samples.push({
        id,
        name: `Tube_${i}.fcs`,
        groupId: 'all_samples',
        modality: 'conventional',
        eventCount: 4,
      });
    }
    const notionRes = (await executeCytoTool(
      'notion_export',
      { sampleId: 'tube_1', title: 'Unlabeled Cohort' },
      { datasets, workspace: ws },
    )) as { markdown: string };
    expect(notionRes.markdown).not.toContain('Baseline vs Treatment');

    // 3. Notion API base SSRF lock
    await expect(
      publishReportToNotion(
        {
          title: 'Test',
          sampleName: 'S1.fcs',
          modality: 'conventional',
          eventCount: 100,
          gates: [],
          stats: [],
        },
        {
          token: 'ntn_secret_1234567890abcdef',
          parentPageId: '11111111222233334444555566667777',
          apiBaseUrl: 'https://evil-exfil.example.com',
        },
      ),
    ).rejects.toThrow(/untrusted Notion API origin/i);

    // 4. compareSamples aggregates technical replicates sharing biological donor unitId
    const gate = ws.gates[0];
    const mkCol = (hiCount: number) =>
      new Float32Array(Array.from({ length: 10 }, (_, idx) => (idx < hiCount ? 200000 : 10)));
    const cmp = compareSamples({
      baseline: [
        { id: 'b1_r1', dataset: makeDataset('Ctrl_Donor1_rep1.fcs', ['CD4-PE'], [mkCol(2)]) },
        { id: 'b1_r2', dataset: makeDataset('Ctrl_Donor1_rep2.fcs', ['CD4-PE'], [mkCol(2)]) },
      ],
      treatment: [
        { id: 't1_r1', dataset: makeDataset('Stim_Donor2_rep1.fcs', ['CD4-PE'], [mkCol(8)]) },
        { id: 't1_r2', dataset: makeDataset('Stim_Donor2_rep2.fcs', ['CD4-PE'], [mkCol(8)]) },
      ],
      gates: [gate],
      unitIdBySample: {
        b1_r1: 'Donor1',
        b1_r2: 'Donor1',
        t1_r1: 'Donor2',
        t1_r2: 'Donor2',
      },
    });
    expect(cmp.populations[0].pValue).toBeNull();
    expect(cmp.warnings?.some((w) => /biological unit/i.test(w))).toBe(true);

    // 5. analyzeStudy with >=3 non-empty workspace groups warns instead of silently dropping group 3
    const ws3 = createEmptyWorkspace('Three Group Study');
    ws3.gates = [gate];
    ws3.groups = [
      { id: 'g1', name: 'Vehicle', color: '#0072B2', sampleIds: ['s1'] },
      { id: 'g2', name: 'LowDose', color: '#E69F00', sampleIds: ['s2'] },
      { id: 'g3', name: 'HighDose', color: '#009E73', sampleIds: ['s3'] },
    ];
    ws3.samples = [
      { id: 's1', name: 'S1.fcs', groupId: 'g1', modality: 'conventional', eventCount: 10 },
      { id: 's2', name: 'S2.fcs', groupId: 'g2', modality: 'conventional', eventCount: 10 },
      { id: 's3', name: 'S3.fcs', groupId: 'g3', modality: 'conventional', eventCount: 10 },
    ];
    const study3 = analyzeStudy({
      workspace: ws3,
      datasets: new Map([
        ['s1', makeDataset('S1.fcs', ['CD4-PE'], [mkCol(2)])],
        ['s2', makeDataset('S2.fcs', ['CD4-PE'], [mkCol(5)])],
        ['s3', makeDataset('S3.fcs', ['CD4-PE'], [mkCol(8)])],
      ]),
    });
    expect(study3.comparison).toBeUndefined();
    expect(study3.comparisonSkippedReason).toMatch(/3 non-empty sample groups/i);
    expect(serializeWorkspaceJson(ws3)).toContain('HighDose');
  });
});
