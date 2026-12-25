import { generatePbmcStarterBundle } from '@flowcyto/cyto-data';
import { describe, expect, it } from 'vitest';
import {
  applyCompensation,
  applyGateTemplate,
  buildCompensationMatrix,
  buildCompensationMatrixSafe,
  buildOsiHandoffV2Envelope,
  buildOsiPopulationSummaryTable,
  createEmptyWorkspace,
  executeCytoTool,
  exportOsiPopulationHandoffV2,
  exportOsiSvgPanelHandoffV2,
  isSpilloverInvertible,
  matrixConditionNumber,
  OSI_DESIGN_V1_SCHEMA,
  OSI_HANDOFF_V2_SCHEMA,
  OSI_PANEL_SVG_RASTER_V1_CONTRACT,
  OSI_PANEL_SVG_V1_CONTRACT,
  OSI_TABLE_V1_CONTRACT,
  OsiHandoffError,
  parseFcs,
  parseWorkspaceJson,
  rfc8785CanonicalJson,
  rfc8785Sha256,
  serializeWorkspaceJson,
  sha256Hex,
  SPILLOVER_CONDITION_MAX_THRESHOLD,
  SPILLOVER_CONDITION_WARN_THRESHOLD,
  SpilloverMatrixError,
  validateOsiHandoffV2Envelope,
  validateSpilloverMatrix,
  type CompensationMatrix,
  type FcsDataset,
  type PopulationStats,
} from '../src/index.js';
import { BUILTIN_GATING_TEMPLATES } from '@flowcyto/cyto-data';

function makeSimpleDataset(
  channelNames: readonly string[],
  columns: Float32Array[],
  sampleName = 'Sample.fcs',
  spillover?: FcsDataset['spillover'],
): FcsDataset {
  const n = columns[0]?.length ?? 0;
  return {
    version: 'FCS3.1',
    keywords: { $PAR: String(channelNames.length), $TOT: String(n) },
    channels: channelNames.map((name, idx) => ({
      index: idx + 1,
      name,
      stain: name,
      label: name,
      range: 262144,
      bits: 32,
      amplification: [0, 0],
      gain: 1,
      isScatterOrTime: /^(fsc|ssc|time)/i.test(name),
    })),
    columns,
    eventCount: n,
    modality: 'conventional',
    spillover,
    byteOrder: 'LE',
    dataType: 'F',
    delimiter: '/',
    sampleName,
  };
}

describe('Loop 1: Spillover matrix numerical guardrails', () => {
  it('validates identity matrices across 1x1, 2x2, and 8x8 with conditionNumber=1, det=1, qcStatus=pass, and exact identity compensation', () => {
    for (const k of [1, 2, 8]) {
      const channels = Array.from({ length: k }, (_, i) => `FL${i + 1}-A`);
      const identity = Array.from({ length: k }, (_, r) =>
        Array.from({ length: k }, (_, c) => (r === c ? 1 : 0)),
      );
      const report = validateSpilloverMatrix({ channels, matrix: identity });
      expect(report.valid).toBe(true);
      expect(report.qcStatus).toBe('pass');
      expect(report.conditionNumber).toBeCloseTo(1, 12);
      expect(report.determinant).toBeCloseTo(1, 12);
      expect(report.scaledDeterminant).toBeCloseTo(1, 12);
      expect(report.warnings).toEqual([]);
      expect(isSpilloverInvertible(identity)).toBe(true);

      const comp = buildCompensationMatrix({ channels, matrix: identity }, `id_${k}`, 'Identity');
      expect(comp.qcStatus).toBe('pass');
      expect(comp.conditionNumber).toBeCloseTo(1, 12);
      expect(comp.qcWarnings).toBeUndefined();

      const cols = channels.map((_, idx) =>
        Float32Array.from([0, 125.5 * (idx + 1), 50000, -12.25]),
      );
      const ds = makeSimpleDataset(channels, cols, `Identity_${k}.fcs`);
      const compensated = applyCompensation(ds, comp);
      expect(compensated.keywords.FLOWCYTO_COMP_QC_STATUS).toBe('pass');
      for (let c = 0; c < k; c++) {
        expect(Array.from(compensated.columns[c])).toEqual(Array.from(cols[c]));
      }
    }
  });

  it('emits qcStatus="warn" with conditionNumber > 1e3 on near-collinear fluorophores while keeping all compensated events finite', () => {
    // 2x2 symmetric spillover [[1, 0.9995], [0.9995, 1]] has sigma_max = 1.9995, sigma_min = 0.0005 -> cond = 3999 > 1e3
    const nearCollinear = {
      channels: ['PE-Cy5-A', 'PE-Cy5.5-A'],
      matrix: [
        [1.0, 0.9995],
        [0.9995, 1.0],
      ],
    };
    const report = validateSpilloverMatrix(nearCollinear);
    expect(report.valid).toBe(true);
    expect(report.qcStatus).toBe('warn');
    expect(report.conditionNumber).toBeGreaterThan(SPILLOVER_CONDITION_WARN_THRESHOLD);
    expect(report.conditionNumber).toBeCloseTo(3999, 0);
    expect(report.warnings.some((w) => /ill-conditioned/i.test(w))).toBe(true);

    const comp = buildCompensationMatrix(nearCollinear, 'collinear_warn', 'Tandem Near-Collinear');
    expect(comp.qcStatus).toBe('warn');
    expect(comp.qcWarnings?.length).toBeGreaterThan(0);

    const safe = buildCompensationMatrixSafe(nearCollinear);
    expect(safe.matrix).not.toBeNull();
    expect(safe.singular).toBe(false);
    expect(safe.qcStatus).toBe('warn');
    expect(safe.warnings?.length).toBeGreaterThan(0);

    const ds = makeSimpleDataset(
      ['PE-Cy5-A', 'PE-Cy5.5-A'],
      [new Float32Array([10000, 2500, 0]), new Float32Array([9995, 2600, 50])],
    );
    const out = applyCompensation(ds, comp);
    expect(out.keywords.FLOWCYTO_COMP_QC_STATUS).toBe('warn');
    for (const col of out.columns) {
      for (const v of col) {
        expect(Number.isFinite(v)).toBe(true);
      }
    }
    // Event 0 was pure PE-Cy5 (10000, 9995) -> compensated should recover ~(10000, 0)
    expect(out.columns[0][0]).toBeCloseTo(10000, 0);
    expect(Math.abs(out.columns[1][0])).toBeLessThan(1e-2);
  });

  it('refuses critically ill-conditioned matrices (conditionNumber > 1e12, including Kahan O(1)-pivot matrices) with SpilloverMatrixError', () => {
    // 1. 2x2 near-singular matrix with eps = 1e-13 -> cond ~ 2e13 > 1e12
    const extremeCollinear = {
      channels: ['APC-A', 'Alexa647-A'],
      matrix: [
        [1, 1 - 1e-13],
        [1 - 1e-13, 1],
      ],
    };
    const report = validateSpilloverMatrix(extremeCollinear);
    expect(report.valid).toBe(false);
    expect(report.qcStatus).toBe('fail');
    expect(report.code).toBe('SPILLOVER_ILL_CONDITIONED');
    expect(report.conditionNumber).toBeGreaterThan(SPILLOVER_CONDITION_MAX_THRESHOLD);

    let caught: unknown;
    try {
      buildCompensationMatrix(extremeCollinear);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SpilloverMatrixError);
    expect((caught as SpilloverMatrixError).code).toBe('SPILLOVER_ILL_CONDITIONED');
    expect((caught as SpilloverMatrixError).qcStatus).toBe('fail');

    // 2. Adversarial 40x40 upper-triangular Kahan-like matrix:
    // Every diagonal entry is +1.0, det(S) = 1.0, every Gauss-Jordan pivot is 1.0,
    // YET inverse entries grow as 2^(n-2) = 2^38 ~ 2.75e11 and conditionNumber ~ 4e12 > 1e12!
    const n = 40;
    const kahanChannels = Array.from({ length: n }, (_, i) => `D${i + 1}`);
    const kahanMatrix = Array.from({ length: n }, (_, r) =>
      Array.from({ length: n }, (_, c) => (r === c ? 1 : c > r ? -1 : 0)),
    );
    expect(isSpilloverInvertible(kahanMatrix)).toBe(false);
    expect(() =>
      buildCompensationMatrix({ channels: kahanChannels, matrix: kahanMatrix }),
    ).toThrowError(SpilloverMatrixError);
    const kahanReport = validateSpilloverMatrix({ channels: kahanChannels, matrix: kahanMatrix });
    expect(kahanReport.valid).toBe(false);
    expect(kahanReport.code).toBe('SPILLOVER_ILL_CONDITIONED');
    expect(kahanReport.conditionNumber).toBeGreaterThan(1e12);

    // At n=48, conditionNumber exceeds Float64 precision (> 1e14) -> classified as numerically singular
    const kahan48 = Array.from({ length: 48 }, (_, r) =>
      Array.from({ length: 48 }, (_, c) => (r === c ? 1 : c > r ? -1 : 0)),
    );
    expect(
      validateSpilloverMatrix({
        channels: Array.from({ length: 48 }, (_, i) => `K${i + 1}`),
        matrix: kahan48,
      }).code,
    ).toBe('SPILLOVER_SINGULAR');
  });

  it('refuses rank-deficient, duplicate-row, NaN/Inf, negative/zero-diagonal, and non-square matrices cleanly', () => {
    const ds2 = makeSimpleDataset(
      ['FITC-A', 'PE-A'],
      [new Float32Array([1000, 2000]), new Float32Array([300, 600])],
    );

    // 1. Rank-deficient 3x3 with distinct rows and positive diagonal (row2 = 0.5*row0 + 0.5*row1, det = 0)
    const rankDef3 = {
      channels: ['FL1-A', 'FL2-A', 'FL3-A'],
      matrix: [
        [1.0, 0.4, 0.6],
        [0.2, 1.0, 0.8],
        [0.6, 0.7, 0.7],
      ],
    };
    const rdReport = validateSpilloverMatrix(rankDef3);
    expect(rdReport.valid).toBe(false);
    expect(rdReport.code).toBe('SPILLOVER_SINGULAR');
    expect(() => buildCompensationMatrix(rankDef3)).toThrowError(SpilloverMatrixError);

    // 2. NaN and +/-Infinity entries (must fail even if singularHandling="pseudoinverse")
    for (const badVal of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const badSpill = {
        channels: ['FITC-A', 'PE-A'],
        matrix: [
          [1, badVal],
          [0.05, 1],
        ],
      };
      const rep = validateSpilloverMatrix(badSpill);
      expect(rep.valid).toBe(false);
      expect(rep.code).toBe('SPILLOVER_NON_FINITE');
      expect(() =>
        buildCompensationMatrix(badSpill, 'nan_test', 'NaN Test', {
          singularHandling: 'pseudoinverse',
        }),
      ).toThrow(/non-finite/i);
      expect(() => applyCompensation(ds2, badSpill)).toThrow(/non-finite/i);
    }

    // 3. Negative and zero diagonal entries (including permutation [[0,1],[1,1]] which has det=-1 != 0)
    for (const badDiagMatrix of [
      [
        [0, 1],
        [1, 1],
      ],
      [
        [1, 0.1],
        [0.05, 0],
      ],
      [
        [-1, 0],
        [0, 1],
      ],
      [
        [1, 0.2],
        [0.1, -0.5],
      ],
    ]) {
      const rep = validateSpilloverMatrix({ channels: ['FITC-A', 'PE-A'], matrix: badDiagMatrix });
      expect(rep.valid).toBe(false);
      expect(rep.code).toBe('SPILLOVER_NON_POSITIVE_DIAGONAL');
      expect(isSpilloverInvertible(badDiagMatrix)).toBe(false);
      expect(() =>
        buildCompensationMatrix(
          { channels: ['FITC-A', 'PE-A'], matrix: badDiagMatrix },
          'bad_diag',
          'Bad Diag',
          { singularHandling: 'pseudoinverse' },
        ),
      ).toThrow(/diagonal/i);
    }

    // Pre-built CompensationMatrix with negative diagonal & mathematically consistent inverse must STILL be refused in applyCompensation!
    const forgedNegDiag: CompensationMatrix = {
      id: 'forged_neg',
      name: 'Forged Negative Diagonal',
      channels: ['FITC-A', 'PE-A'],
      spillover: [
        [-1, 0],
        [0, 1],
      ],
      inverse: [
        [-1, 0],
        [0, 1],
      ],
      conditionNumber: 1,
    };
    expect(() => applyCompensation(ds2, forgedNegDiag)).toThrow(/diagonal/i);

    // 4. Non-square, dimension-mismatch, empty, and duplicate channels
    expect(
      validateSpilloverMatrix({
        channels: ['FITC-A', 'PE-A'],
        matrix: [
          [1, 0, 0],
          [0, 1, 0],
        ],
      }).code,
    ).toBe('SPILLOVER_NON_SQUARE');
    expect(
      validateSpilloverMatrix({
        channels: ['FITC-A', 'PE-A', 'APC-A'],
        matrix: [
          [1, 0],
          [0, 1],
        ],
      }).code,
    ).toBe('SPILLOVER_DIMENSION_MISMATCH');
    expect(validateSpilloverMatrix({ channels: [], matrix: [] }).code).toBe('SPILLOVER_EMPTY');
    expect(
      validateSpilloverMatrix({
        channels: ['FITC-A', ' FITC-A '],
        matrix: [
          [1, 0],
          [0, 1],
        ],
      }).code,
    ).toBe('SPILLOVER_DUPLICATE_CHANNEL');
  });

  it('clamps extreme Float32 near-FLT_MAX event products so applyCompensation never overflows Float32Array to +/-Infinity', () => {
    const comp = buildCompensationMatrix({
      channels: ['FITC-A', 'PE-A'],
      matrix: [
        [1, 0.99],
        [0.99, 1],
      ],
    });
    // Inverse diagonal is ~50.25; multiplying 3.0e38 * 50.25 = 1.5e40 > FLT_MAX (3.4028e38)
    const extremeDs = makeSimpleDataset(
      ['FITC-A', 'PE-A'],
      [new Float32Array([3.0e38, -3.0e38]), new Float32Array([-3.0e38, 3.0e38])],
    );
    const out = applyCompensation(extremeDs, comp);
    for (const col of out.columns) {
      for (const v of col) {
        expect(Number.isFinite(v)).toBe(true);
      }
    }
  });

  it('surfaces conditionNumber, qcStatus, and qcWarnings in executeCytoTool("compensate")', () => {
    const ds = makeSimpleDataset(
      ['FITC-A', 'PE-A'],
      [new Float32Array([5000, 200]), new Float32Array([4998, 210])],
      'CollinearTube.fcs',
      {
        channels: ['FITC-A', 'PE-A'],
        matrix: [
          [1, 0.9996],
          [0.9996, 1],
        ],
        sourceKeyword: '$SPILLOVER',
      },
    );
    const ws = createEmptyWorkspace('Comp QC Workspace');
    const res = executeCytoTool(
      'compensate',
      { sampleId: 'CollinearTube.fcs' },
      {
        datasets: new Map([['CollinearTube.fcs', ds]]),
        activeSampleId: 'CollinearTube.fcs',
        workspace: ws,
      },
    ) as {
      outputSampleId: string;
      conditionNumber: number;
      qcStatus: string;
      qcWarnings: string[];
    };
    expect(res.qcStatus).toBe('warn');
    expect(res.conditionNumber).toBeGreaterThan(1000);
    expect(res.qcWarnings.length).toBeGreaterThan(0);

    // Roundtrips through .flowcyto.json workspace codec cleanly
    const roundtripped = parseWorkspaceJson(serializeWorkspaceJson(ws));
    expect(roundtripped.compensationMatrices[0].qcStatus).toBe('warn');
    expect(roundtripped.compensationMatrices[0].qcWarnings?.length).toBeGreaterThan(0);
  });

  it('handles extreme IEEE-754 Float64 matrix scales (1e160 and 1e-170) without overflow/underflow and fails closed on NaN/invalid threshold options', () => {
    expect(matrixConditionNumber([[1e160, 0], [0, 1e160]])).toBeCloseTo(1, 12);
    expect(matrixConditionNumber([[1e-170, 0], [0, 1e-170]])).toBeCloseTo(1, 12);

    const hugeComp = buildCompensationMatrix({
      channels: ['A', 'B'],
      matrix: [
        [1e160, 0],
        [0, 1e160],
      ],
    });
    expect(hugeComp.conditionNumber).toBeCloseTo(1, 12);
    expect(hugeComp.scaledDeterminant).toBeCloseTo(1, 12);
    // Workspace Zod roundtrip succeeds even when raw determinant exceeded 1.8e308
    const ws = createEmptyWorkspace('Extreme Scale');
    ws.compensationMatrices.push(hugeComp);
    expect(() => parseWorkspaceJson(serializeWorkspaceJson(ws))).not.toThrow();

    const tinyReport = validateSpilloverMatrix({
      channels: ['A', 'B'],
      matrix: [
        [1e-170, 0],
        [0, 1e-170],
      ],
    });
    expect(tinyReport.valid).toBe(true);
    expect(tinyReport.conditionNumber).toBeCloseTo(1, 12);

    // Passing NaN / Infinity / < 1 for maxConditionNumber or warnConditionNumber must NEVER bypass refusal!
    const illMat = {
      channels: ['A', 'B'],
      matrix: [
        [1, 1 - 1e-12],
        [1, 1],
      ],
    };
    for (const badOpt of [
      { maxConditionNumber: Number.NaN },
      { maxConditionNumber: Number.POSITIVE_INFINITY },
      { maxConditionNumber: 0.5 },
      { warnConditionNumber: Number.NaN },
      { warnConditionNumber: -10 },
    ]) {
      const rep = validateSpilloverMatrix(illMat, badOpt);
      expect(rep.valid).toBe(false);
      expect(rep.qcStatus).toBe('fail');
      expect(rep.code).toBe('SPILLOVER_ILL_CONDITIONED');
      expect(() => buildCompensationMatrix(illMat, 'bad_opt', 'Bad Opt', badOpt)).toThrowError(
        SpilloverMatrixError,
      );
    }
  });
});

describe('Loop 1: osi-handoff-v2 gated-population summary table & SVG panel exporter', () => {
  const sampleStatsA: PopulationStats[] = [
    {
      gateId: 'cd3',
      gateName: 'CD3+ T cells',
      parentId: 'live',
      count: 420,
      parentCount: 1000,
      totalCount: 1200,
      pctParent: 42.0,
      pctTotal: 35.0,
      estimable: true,
      maskDigest: 'a'.repeat(64),
      channels: {
        'FITC-A': {
          channel: 'FITC-A',
          stain: 'CD3',
          mean: 5200.125,
          gMFI: 4800.5,
          median: 5100,
          sd: 600,
          rSD: 550,
          cv: 11.5,
          rCV: 10.8,
          p5: 3200,
          p25: 4500,
          p75: 5900,
          p95: 6800,
        },
      },
    },
    {
      gateId: 'zero_parent_leaf',
      gateName: 'Zero-parent leaf',
      parentId: 'empty_parent',
      count: 0,
      parentCount: 0,
      totalCount: 1200,
      pctParent: null,
      pctTotal: 0,
      estimable: false,
      maskDigest: 'b'.repeat(64),
      channels: {
        'FITC-A': {
          channel: 'FITC-A',
          stain: 'CD3',
          mean: Number.NaN,
          gMFI: Number.POSITIVE_INFINITY,
          median: -0,
          sd: 0,
          rSD: 0,
          cv: Number.NaN,
          rCV: 0,
          p5: 0,
          p25: 0,
          p75: 0,
          p95: 0,
        },
      },
    },
  ];

  const sampleStatsB: PopulationStats[] = [
    {
      gateId: 'cd3',
      gateName: 'CD3+ T cells',
      parentId: 'live',
      count: 680,
      parentCount: 1000,
      totalCount: 1200,
      pctParent: 68.0,
      pctTotal: 56.6667,
      estimable: true,
      maskDigest: 'c'.repeat(64),
      channels: {
        'FITC-A': {
          channel: 'FITC-A',
          stain: 'CD3',
          mean: 8400,
          gMFI: 8100,
          median: 8300,
          sd: 700,
          rSD: 620,
          cv: 8.3,
          rCV: 7.5,
          p5: 6100,
          p25: 7600,
          p75: 9000,
          p95: 9800,
        },
      },
    },
  ];

  it('produces RFC 8785 canonical JSON and schema-compliant osi-handoff-v2 (osi.table/1) bundles with biological unit IDs & rawInputSha256s', () => {
    const shaA = '1'.repeat(64);
    const shaB = '2'.repeat(64);
    const shaAUpper = 'A'.repeat(64);

    // Key-order invariance & -0 normalization in RFC 8785 JCS
    expect(rfc8785CanonicalJson({ z: -0, a: [true, null, 'ok'] })).toBe('{"a":[true,null,"ok"],"z":0}');
    expect(rfc8785Sha256({ b: 2, a: 1 })).toBe(rfc8785Sha256({ a: 1, b: 2 }));
    expect(() => rfc8785CanonicalJson({ bad: Number.NaN })).toThrowError(OsiHandoffError);
    expect(() => rfc8785CanonicalJson({ bad: Number.POSITIVE_INFINITY })).toThrowError(
      OsiHandoffError,
    );
    expect(() => rfc8785CanonicalJson('lone\ud800surrogate')).toThrowError(OsiHandoffError);

    const bundle1 = exportOsiPopulationHandoffV2({
      studyTitle: 'PBMC Activation Cohort',
      experimentalUnit: 'donor',
      samples: [
        {
          sampleId: '01_Healthy_Donor1_Rep1.fcs',
          sampleName: 'Healthy Donor 1 (Rep 1)',
          unitId: 'Donor-1',
          condition: 'Healthy',
          batch: 'BatchA',
          qcPassed: true,
          stats: sampleStatsA,
        },
        {
          sampleId: '02_Healthy_Donor1_Rep2.fcs',
          sampleName: 'Healthy Donor 1 (Rep 2)',
          unitId: 'Donor-1',
          condition: 'Healthy',
          batch: 'BatchA',
          qcPassed: true,
          stats: sampleStatsA,
        },
        {
          sampleId: '03_Stimulated_Donor1.fcs',
          sampleName: 'Stimulated Donor 1',
          unitId: 'Donor-1',
          condition: 'Stimulated',
          batch: 'BatchA',
          qcPassed: true,
          stats: sampleStatsB,
        },
      ],
      rawInputSha256s: {
        '03_Stimulated_Donor1.fcs': shaB,
        '01_Healthy_Donor1_Rep1.fcs': shaA,
        '02_Healthy_Donor1_Rep2.fcs': shaAUpper,
      },
      createdAtIso: '2026-12-25T04:00:00.000Z',
      deterministicSeed: 'loop1-deterministic-check',
    });

    // Deterministic repeatability with identical seed + timestamp
    const bundle2 = exportOsiPopulationHandoffV2({
      studyTitle: 'PBMC Activation Cohort',
      experimentalUnit: 'donor',
      samples: [
        {
          sampleId: '01_Healthy_Donor1_Rep1.fcs',
          sampleName: 'Healthy Donor 1 (Rep 1)',
          unitId: 'Donor-1',
          condition: 'Healthy',
          batch: 'BatchA',
          qcPassed: true,
          stats: sampleStatsA,
        },
        {
          sampleId: '02_Healthy_Donor1_Rep2.fcs',
          sampleName: 'Healthy Donor 1 (Rep 2)',
          unitId: 'Donor-1',
          condition: 'Healthy',
          batch: 'BatchA',
          qcPassed: true,
          stats: sampleStatsA,
        },
        {
          sampleId: '03_Stimulated_Donor1.fcs',
          sampleName: 'Stimulated Donor 1',
          unitId: 'Donor-1',
          condition: 'Stimulated',
          batch: 'BatchA',
          qcPassed: true,
          stats: sampleStatsB,
        },
      ],
      rawInputSha256s: [shaA, shaAUpper.toLowerCase(), shaB],
      createdAtIso: '2026-12-25T04:00:00.000Z',
      deterministicSeed: 'loop1-deterministic-check',
    });
    expect(bundle1.envelopeCanonicalJson).toBe(bundle2.envelopeCanonicalJson);
    expect(bundle1.envelopeSha256).toBe(bundle2.envelopeSha256);
    expect(bundle1.envelope.rawSha256).toBe(bundle2.envelope.rawSha256);

    // Schema compliance checks against OpenScienceInfra handoff.v2.schema.json & design.v1.schema.json
    const env = validateOsiHandoffV2Envelope(bundle1.envelope, bundle1.payloadBytes);
    expect(env.schemaVersion).toBe(OSI_HANDOFF_V2_SCHEMA);
    expect(env.payloadContract).toBe(OSI_TABLE_V1_CONTRACT);
    expect(env.fromApp).toBe('flowcyto');
    expect(env.toApp).toBe('sigcurve');
    expect(env.handoffId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(env.artifactId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(env.sizeBytes).toBe(bundle1.payloadBytes.byteLength);
    expect(env.rawSha256).toBe(sha256Hex(bundle1.payloadBytes));
    expect(env.provenance.rawInputSha256s).toEqual([shaA, shaAUpper.toLowerCase(), shaB]);
    expect(env.provenance.sourceSha256).toBe(shaA);

    // Biological unit & design.v1 integrity: 3 tubes from 1 crossed donor (2 tech reps in Healthy + 1 Stimulated)
    const tbl = bundle1.table;
    expect(tbl.schemaVersion).toBe(OSI_TABLE_V1_CONTRACT);
    expect(tbl.design.schemaVersion).toBe(OSI_DESIGN_V1_SCHEMA);
    expect(tbl.design.source).toBe('user_confirmed');
    expect(tbl.design.unitVsCondition).toBe('crossed');
    expect(tbl.sampleCount).toBe(3);
    expect(tbl.biologicalUnitCount).toBe(1);
    expect(tbl.pseudoreplicationWarning).toMatch(/technical replicate/i);
    for (const s of tbl.design.samples) {
      expect(s.sampleId).toMatch(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/);
      expect(s.unitId).toBe('Donor-1');
    }
    expect(tbl.design.samples[1].technicalRepOf).toBe(tbl.design.samples[0].sampleId);

    // Zero-parent / NaN-channel leaf sanitized cleanly without NaN or Infinity
    const zeroRow = tbl.rows.find((r) => r.gateId === 'zero_parent_leaf')!;
    expect(zeroRow.pctParent).toBeNull();
    expect(zeroRow.estimable).toBe(false);
    expect(zeroRow.channels['FITC-A'].mean).toBeNull();
    expect(zeroRow.channels['FITC-A'].gMFI).toBeNull();
    expect(bundle1.payloadText.includes('NaN')).toBe(false);
    expect(bundle1.payloadText.includes('Infinity')).toBe(false);
  });

  it('escapes spreadsheet formula injection in CSV osi.table/1 handoffs and exports osi.panel.svg/1 with SVG firewall checks', () => {
    const csvBundle = exportOsiPopulationHandoffV2({
      payloadFormat: 'csv',
      samples: [
        {
          sampleId: 'Sample_1.fcs',
          sampleName: '=CMD|" /C calc"!A0',
          condition: '+MaliciousCondition',
          stats: [
            {
              ...sampleStatsB[0],
              gateName: '@DangerousGate',
            },
          ],
        },
      ],
    });
    expect(csvBundle.envelope.mimeType).toBe('text/csv');
    expect(csvBundle.envelope.fileName).toBe('gated-populations.csv');
    validateOsiHandoffV2Envelope(csvBundle.envelope, csvBundle.payloadBytes);
    const lines = csvBundle.csv.trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("'=CMD|");
    expect(lines[1]).toContain("'+MaliciousCondition");
    expect(lines[1]).toContain("'@DangerousGate");

    // End-to-end real PBMC FCS -> compensation -> template gates -> osi.table/1 + osi.panel.svg/1
    const pbmc = generatePbmcStarterBundle(600);
    const rawBytes = pbmc.files['PBMC_Healthy_Donor1.fcs'];
    const rawDs = parseFcs(rawBytes);
    const comp = buildCompensationMatrix(rawDs.spillover!, 'pbmc_comp', 'PBMC Embedded');
    const compDs = applyCompensation(rawDs, comp);
    const template = BUILTIN_GATING_TEMPLATES.find((t) => t.id === 'pbmc-10color-standard')!;
    const applied = applyGateTemplate(compDs, template);

    const tableHandoff = exportOsiPopulationHandoffV2({
      samples: [
        {
          sampleId: 'PBMC_Healthy_Donor1.fcs',
          dataset: compDs,
          rawFileBytes: rawBytes,
        },
      ],
      gates: applied.gates,
      compensation: comp,
    });
    expect(tableHandoff.envelope.provenance.rawInputSha256s).toEqual([sha256Hex(rawBytes)]);
    expect(tableHandoff.envelope.provenance.reproScriptSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(tableHandoff.table.compensationQc.applied).toBe(true);
    expect(tableHandoff.table.compensationQc.qcStatus).toBe('pass');

    // Pure vector contour SVG -> osi.panel.svg/1
    const svgVectorHandoff = exportOsiSvgPanelHandoffV2({
      dataset: compDs,
      rawFileBytes: rawBytes,
      compensation: comp,
      plot: {
        xChannel: 'FSC-A',
        yChannel: 'SSC-A',
        plotType: 'contour',
        gates: applied.gates,
      },
    });
    validateOsiHandoffV2Envelope(svgVectorHandoff.envelope, svgVectorHandoff.payloadBytes);
    expect(svgVectorHandoff.envelope.payloadContract).toBe(OSI_PANEL_SVG_V1_CONTRACT);
    expect(svgVectorHandoff.envelope.mimeType).toBe('image/svg+xml');
    expect(svgVectorHandoff.envelope.cleanSha256).toBe(svgVectorHandoff.envelope.rawSha256);

    // Hybrid 2D density SVG (embeds <image> heatmap inside vector axes) -> auto-selects osi.panel.svg-raster/1
    const svgDensityHandoff = exportOsiSvgPanelHandoffV2({
      dataset: compDs,
      rawFileBytes: rawBytes,
      compensation: comp,
      plot: {
        xChannel: 'FSC-A',
        yChannel: 'SSC-A',
        plotType: 'density',
        gates: applied.gates,
      },
    });
    validateOsiHandoffV2Envelope(svgDensityHandoff.envelope, svgDensityHandoff.payloadBytes);
    expect(svgDensityHandoff.envelope.payloadContract).toBe(OSI_PANEL_SVG_RASTER_V1_CONTRACT);

    // SVG firewall rejections
    expect(() =>
      exportOsiSvgPanelHandoffV2({
        svg: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      }),
    ).toThrowError(OsiHandoffError);
    expect(() =>
      exportOsiSvgPanelHandoffV2({
        svg: '<svg xmlns="http://www.w3.org/2000/svg" onload="evil()"></svg>',
      }),
    ).toThrowError(OsiHandoffError);
    const valid1x1Png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    expect(() =>
      exportOsiSvgPanelHandoffV2({
        svg: '<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/png;base64,AAAA"/></svg>',
      }),
    ).toThrowError(OsiHandoffError);
    expect(() =>
      exportOsiSvgPanelHandoffV2({
        svg: `<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/png;base64,${valid1x1Png}"/></svg>`,
        payloadContract: OSI_PANEL_SVG_V1_CONTRACT,
      }),
    ).toThrow(/osi\.panel\.svg-raster\/1/);

    const rasterSvg = exportOsiSvgPanelHandoffV2({
      svg: `<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/png;base64,${valid1x1Png}"/></svg>`,
    });
    expect(rasterSvg.envelope.payloadContract).toBe(OSI_PANEL_SVG_RASTER_V1_CONTRACT);
  });

  it('rejects path leaks, reserved filenames, tampered bytes, invalid digests, and unknown schema properties in validateOsiHandoffV2Envelope', () => {
    const valid = buildOsiHandoffV2Envelope({
      toApp: 'sigcurve',
      payloadContract: 'osi.table/1',
      mimeType: 'application/json',
      fileName: 'summary.json',
      label: 'Clean Summary',
      payload: '{"ok":true}',
      rawInputSha256s: ['a'.repeat(64)],
    });

    // Reserved & path-traversal fileNames
    for (const badName of [
      'envelope.json',
      'ENVELOPE.JSON',
      'handoff.json',
      '.hidden.json',
      '../escape.json',
      'sub/summary.json',
      'sub\\summary.json',
      'wrong.svg',
    ]) {
      expect(() =>
        validateOsiHandoffV2Envelope({ ...valid.envelope, fileName: badName }),
      ).toThrowError(OsiHandoffError);
    }

    // osi-core has_absolute path tokens in label or provenance
    for (const badLabel of [
      '/etc/passwd',
      'Exported from /Users/alice/study.fcs',
      '~/Desktop/data.fcs',
      'C:/secret/file.fcs',
      'file:///tmp/test.fcs',
      'Ratio / MFI',
      'Windows\\Path',
      'Control\u0000Char',
    ]) {
      expect(() =>
        validateOsiHandoffV2Envelope({ ...valid.envelope, label: badLabel }),
      ).toThrowError(OsiHandoffError);
    }

    // Closed-schema extra properties rejected
    expect(() =>
      validateOsiHandoffV2Envelope({ ...valid.envelope, extraField: 123 }),
    ).toThrow(/additionalProperties/);
    expect(() =>
      validateOsiHandoffV2Envelope({
        ...valid.envelope,
        provenance: { ...valid.envelope.provenance, workspacePath: 'study.json' },
      }),
    ).toThrow(/additionalProperties/);

    // Tampered payload bytes detected
    expect(() =>
      validateOsiHandoffV2Envelope(valid.envelope, new TextEncoder().encode('{"ok":false}')),
    ).toThrow(/sizeBytes|rawSha256/);

    // Empty population summary refused
    expect(() => buildOsiPopulationSummaryTable({ samples: [] })).toThrowError(OsiHandoffError);
  });

  it('blocks all 7 adversarial SVG firewall bypasses, supports binary osi.panel.png/1 payloads, and keeps compensationQc.applied=false on uncompensated datasets', () => {
    const adversarialSvgs = [
      // 1. Namespace-prefixed <svg:script>
      '<svg:svg xmlns:svg="http://www.w3.org/2000/svg"><svg:script>alert(1)</svg:script></svg:svg>',
      // 2. Namespace-prefixed <svg:image> sneaking under osi.panel.svg/1
      '<svg:svg xmlns:svg="http://www.w3.org/2000/svg"><svg:image href="data:image/png;base64,AAA"/></svg:svg>',
      '<svg:svg xmlns:svg="http://www.w3.org/2000/svg"><svg:image href="data:image/png;base64,AAAA"/></svg:svg>',
      // 3. CSS @import and external url(...) exfiltration
      '<svg xmlns="http://www.w3.org/2000/svg"><style>@import url("https://evil.example/x.css");</style></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10" style="fill: url(https://evil.example/p)"/></svg>',
      // 4. Entity-encoded javascript: URI
      '<svg xmlns="http://www.w3.org/2000/svg"><use href="&#x6a;avascript:alert(1)"/></svg>',
      // 5. Protocol-relative // URI
      '<svg xmlns="http://www.w3.org/2000/svg"><use href="//evil.example/p"/></svg>',
      // 6. <!DOCTYPE / <!ENTITY XXE declaration
      '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg"><text>&xxe;</text></svg>',
      // 7. SMIL & external filter mutation tags (<set>, <animate>, <animateTransform>, <animateMotion>, <feImage>)
      '<svg xmlns="http://www.w3.org/2000/svg"><rect id="r" width="10" height="10"><set attributeName="onload" to="alert(1)"/></rect></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"><animate attributeName="x" from="0" to="10"/></rect></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><g><animateTransform attributeName="transform" type="scale" from="1" to="2"/></g></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0 L10 10"><animateMotion path="M0 0 L5 5"/></path></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><filter id="f"><feImage href="https://evil.example/x.png"/></filter></svg>',
    ];

    for (const badSvg of adversarialSvgs) {
      expect(() =>
        exportOsiSvgPanelHandoffV2({
          svg: badSvg,
          payloadContract: OSI_PANEL_SVG_V1_CONTRACT,
        }),
      ).toThrowError(OsiHandoffError);
    }

    // Binary osi.panel.png/1 payload with non-UTF-8 bytes (0x89 PNG signature + arbitrary binary bytes)
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0xfd, 0x80, 0x99,
    ]);
    const pngEnv = buildOsiHandoffV2Envelope({
      toApp: 'figsmith',
      payloadContract: 'osi.panel.png/1',
      mimeType: 'image/png',
      fileName: 'panel.png',
      label: 'Cytometry Raster Panel',
      payload: pngBytes,
      rawInputSha256s: ['c'.repeat(64)],
    });
    expect(pngEnv.payloadText).toBe('');
    expect(pngEnv.envelope.sizeBytes).toBe(pngBytes.byteLength);
    expect(pngEnv.envelope.rawSha256).toBe(sha256Hex(pngBytes));
    validateOsiHandoffV2Envelope(pngEnv.envelope, pngBytes);

    // Uncompensated dataset in a workspace that happens to hold an unused CompensationMatrix MUST report compensationQc.applied === false
    const rawUncomp = makeSimpleDataset(
      ['FSC-A', 'FITC-A'],
      [new Float32Array([50000, 80000]), new Float32Array([1000, 9000])],
      'RawUncompensated.fcs',
    );
    const ws = createEmptyWorkspace('Unapplied Matrix Check');
    ws.gates.push({
      id: 'pos',
      name: 'FITC+',
      parentId: null,
      type: 'range',
      xChannel: 'FITC-A',
      min: 0.2,
      max: 1.0,
      coordinateSpace: 'display',
    });
    ws.compensationMatrices.push(
      buildCompensationMatrix({
        channels: ['FITC-A', 'PE-A'],
        matrix: [
          [1, 0.2],
          [0.05, 1],
        ],
      }),
    );
    const statsOut = executeCytoTool(
      'stats',
      { sampleId: 'RawUncompensated.fcs', format: 'osi-handoff-v2' },
      {
        datasets: new Map([['RawUncompensated.fcs', rawUncomp]]),
        activeSampleId: 'RawUncompensated.fcs',
        workspace: ws,
      },
    ) as { table: { compensationQc: { applied: boolean; conditionNumber: number | null; qcStatus: string | null } } };
    expect(statsOut.table.compensationQc.applied).toBe(false);
    expect(statsOut.table.compensationQc.conditionNumber).toBeNull();
    expect(statsOut.table.compensationQc.qcStatus).toBeNull();
  });
});
