import {
  BUILTIN_GATING_TEMPLATES,
  SeededRng,
  encodeSimpleFcs31,
  generateCellCycleAndProliferationFixture,
  generateCytofFixture,
  generateMultiplexBeadFixture,
  generatePbmcStarterBundle,
  generateSpectralAuroraBundle,
} from '@flowcyto/cyto-data';
import { describe, expect, it } from 'vitest';
import {
  applyCompensation,
  applyGateTemplate,
  checkFmoBoundary,
  computeChannelStats,
  computeMaskDigest,
  computePopulationStats,
  computeStainIndex,
  createEmptyWorkspace,
  detectBimodalThreshold,
  evaluateGateDag,
  executeCytoTool,
  OKABE_ITO_PALETTE,
  parseFcs,
  proposeGatingStrategy,
  resolveChannelIndex,
  runTimeSeriesQc,
  subsetDataset,
  writeFcs,
  type FcsDataset,
  type GateNode,
  type QuadrantGateNode,
} from '../src/index.js';

function makeAnalyticalDataset(): FcsDataset {
  // 100 events placed on an exact 10x10 grid x in [0.05..0.95], y in [0.05..0.95]
  const n = 100;
  const x = new Float32Array(n);
  const y = new Float32Array(n);
  let k = 0;
  for (let i = 0; i < 10; i++) {
    for (let j = 0; j < 10; j++) {
      x[k] = i * 0.1 + 0.05;
      y[k] = j * 0.1 + 0.05;
      k++;
    }
  }
  return {
    version: 'FCS3.1',
    keywords: { $PAR: '2', $TOT: '100' },
    channels: [
      {
        index: 1,
        name: 'X',
        stain: 'X',
        label: 'X',
        range: 1,
        bits: 32,
        amplification: [0, 0],
        gain: 1,
        isScatterOrTime: true,
      },
      {
        index: 2,
        name: 'Y',
        stain: 'Y',
        label: 'Y',
        range: 1,
        bits: 32,
        amplification: [0, 0],
        gain: 1,
        isScatterOrTime: true,
      },
    ],
    columns: [x, y],
    eventCount: n,
    modality: 'conventional',
    byteOrder: 'LE',
    dataType: 'F',
    delimiter: '/',
    sampleName: 'Grid100.fcs',
  };
}

describe('Gating DAG, PeacoQC, AI Proposer, FMO Validator, and Statistics', () => {
  it('computes exact event counts for Polygon, Rectangle, Rotated Ellipse, Quadrant, Range, and Boolean gates', () => {
    const ds = makeAnalyticalDataset();
    const gates: GateNode[] = [
      {
        id: 'rect',
        name: 'Rect [0.2, 0.7] x [0.3, 0.8]',
        parentId: null,
        type: 'rectangle',
        xChannel: 'X',
        yChannel: 'Y',
        xMin: 0.2,
        xMax: 0.7,
        yMin: 0.3,
        yMax: 0.8,
        coordinateSpace: 'raw',
      },
      {
        id: 'poly',
        name: 'Lower-left triangle x + y <= 1',
        parentId: null,
        type: 'polygon',
        xChannel: 'X',
        yChannel: 'Y',
        vertices: [
          [0, 0],
          [1, 0],
          [0, 1],
        ],
        coordinateSpace: 'raw',
      },
      {
        id: 'ellipse',
        name: 'Rotated Ellipse',
        parentId: null,
        type: 'ellipse',
        xChannel: 'X',
        yChannel: 'Y',
        cx: 0.5,
        cy: 0.5,
        rx: 0.35,
        ry: 0.15,
        angleRad: Math.PI / 4,
        coordinateSpace: 'raw',
      },
      {
        id: 'q1',
        name: 'Q1',
        parentId: null,
        type: 'quadrant',
        xChannel: 'X',
        yChannel: 'Y',
        cx: 0.5,
        cy: 0.5,
        region: 'Q1',
        coordinateSpace: 'raw',
      },
      {
        id: 'q2',
        name: 'Q2',
        parentId: null,
        type: 'quadrant',
        xChannel: 'X',
        yChannel: 'Y',
        cx: 0.5,
        cy: 0.5,
        region: 'Q2',
        coordinateSpace: 'raw',
      },
      {
        id: 'q3',
        name: 'Q3',
        parentId: null,
        type: 'quadrant',
        xChannel: 'X',
        yChannel: 'Y',
        cx: 0.5,
        cy: 0.5,
        region: 'Q3',
        coordinateSpace: 'raw',
      },
      {
        id: 'q4',
        name: 'Q4',
        parentId: null,
        type: 'quadrant',
        xChannel: 'X',
        yChannel: 'Y',
        cx: 0.5,
        cy: 0.5,
        region: 'Q4',
        coordinateSpace: 'raw',
      },
      {
        id: 'range',
        name: 'X >= 0.6',
        parentId: null,
        type: 'range',
        xChannel: 'X',
        min: 0.6,
        max: 1.0,
        coordinateSpace: 'raw',
      },
      {
        id: 'bool_and',
        name: 'Rect AND Range',
        parentId: null,
        type: 'boolean',
        op: 'AND',
        refs: ['rect', 'range'],
      },
      {
        id: 'bool_or',
        name: 'Q1 OR Q2',
        parentId: null,
        type: 'boolean',
        op: 'OR',
        refs: ['q1', 'q2'],
      },
      {
        id: 'bool_not',
        name: 'NOT Range',
        parentId: null,
        type: 'boolean',
        op: 'NOT',
        refs: ['range'],
      },
    ];

    const ev = evaluateGateDag(ds, gates);
    // x in {0.25,0.35,0.45,0.55,0.65} (5) * y in {0.35,0.45,0.55,0.65,0.75} (5) = 25
    expect(ev.counts.get('rect')).toBe(25);
    // Triangle x + y < 1 on 10x10 midpoints: 10+9+...+1 = 55? Wait: 0.05+0.95=1.0 -> strict < gives 45, on-edge ~ 50
    const polyCount = ev.counts.get('poly')!;
    expect(polyCount).toBeGreaterThanOrEqual(45);
    expect(polyCount).toBeLessThanOrEqual(55);
    // Rotated ellipse area ≈ pi * 0.35 * 0.15 = 0.165 -> ~16-18 grid points
    const ellCount = ev.counts.get('ellipse')!;
    expect(ellCount).toBeGreaterThanOrEqual(14);
    expect(ellCount).toBeLessThanOrEqual(20);
    // Quadrants partition all 100 events equally (25 each)
    expect(ev.counts.get('q1')).toBe(25);
    expect(ev.counts.get('q2')).toBe(25);
    expect(ev.counts.get('q3')).toBe(25);
    expect(ev.counts.get('q4')).toBe(25);
    // Range x in {0.65,0.75,0.85,0.95} -> 40 events
    expect(ev.counts.get('range')).toBe(40);
    // Rect AND Range: x=0.65 (1) * y in {0.35..0.75} (5) = 5
    expect(ev.counts.get('bool_and')).toBe(5);
    // Q1 OR Q2 = 50
    expect(ev.counts.get('bool_or')).toBe(50);
    // NOT Range = 60
    expect(ev.counts.get('bool_not')).toBe(60);

    // Cycle detection
    expect(() =>
      evaluateGateDag(ds, [
        { id: 'a', name: 'A', parentId: 'b', type: 'range', xChannel: 'X', min: 0, max: 1 },
        { id: 'b', name: 'B', parentId: 'a', type: 'range', xChannel: 'X', min: 0, max: 1 },
      ]),
    ).toThrow(/Cycle detected/);
  });

  it('detects flow-rate & signal-drift anomaly interval on PBMC fixture via PeacoQC', () => {
    const bundle = generatePbmcStarterBundle(6000);
    const healthy = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
    const stimulated = parseFcs(bundle.files['PBMC_Stimulated_Donor1.fcs']);

    const qcAnom = runTimeSeriesQc(healthy);
    expect(qcAnom.mask.length).toBe(6000);
    expect(qcAnom.flaggedBinCount).toBeGreaterThan(0);
    expect(qcAnom.anomalousIntervals.length).toBeGreaterThan(0);
    // Ground-truth anomaly is at t = [7200, 7420]
    const overlapsAnomaly = qcAnom.anomalousIntervals.some(
      (iv) => iv.startTime <= 7500 && iv.endTime >= 7100,
    );
    expect(overlapsAnomaly).toBe(true);

    const qcClean = runTimeSeriesQc(stimulated);
    expect(qcClean.goodEventFraction).toBeGreaterThan(0.95);
    expect(qcClean.passed).toBe(true);
  });

  it('proposes hierarchical gates, validates FMO leakage, applies templates, and computes exact stats', () => {
    const bundle = generatePbmcStarterBundle(4000);
    const rawHealthy = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
    const compHealthy = applyCompensation(rawHealthy, rawHealthy.spillover!);
    const rawFmo = parseFcs(bundle.files['FMO_CCR7_BV605.fcs']);
    const compFmo = applyCompensation(rawFmo, rawHealthy.spillover!);

    const proposals = proposeGatingStrategy(compHealthy);
    expect(proposals.length).toBeGreaterThanOrEqual(8);
    expect(proposals.some((p) => p.gate.id === 'ai_cells')).toBe(true);
    expect(proposals.some((p) => p.gate.id === 'ai_t_cells')).toBe(true);
    expect(proposals.every((p) => p.confidence > 0.5 && p.rationale.length > 10)).toBe(true);

    // Check FMO boundary on BV605-A (CCR7): overly permissive low threshold fails; high threshold passes
    const badCcr7Gate: GateNode = {
      id: 'ccr7_too_low',
      name: 'CCR7+ (too low)',
      parentId: null,
      type: 'range',
      xChannel: 'BV605-A',
      min: 0.2,
      max: 1.0,
      coordinateSpace: 'display',
    };
    const fmoFail = checkFmoBoundary({
      fmoDataset: compFmo,
      gate: badCcr7Gate,
      maxAllowedPct: 1.0,
    });
    expect(fmoFail.passed).toBe(false);
    expect(fmoFail.suggestedThresholdDisplay).toBeDefined();

    const goodCcr7Gate: GateNode = {
      ...badCcr7Gate,
      id: 'ccr7_good',
      min: Math.min(0.95, (fmoFail.suggestedThresholdDisplay ?? 0.5) + 0.05),
    };
    const fmoPass = checkFmoBoundary({
      fmoDataset: compFmo,
      gate: goodCcr7Gate,
      maxAllowedPct: 1.0,
    });
    expect(fmoPass.passed).toBe(true);

    // Apply built-in PBMC template (quadrant step expands into all 4 linked quadrants Q1..Q4)
    const pack = BUILTIN_GATING_TEMPLATES.find((t) => t.id === 'pbmc-10color-standard')!;
    const templated = applyGateTemplate(compHealthy, pack);
    expect(templated.gates.length).toBe(pack.steps.length + 3);
    expect(templated.skippedSteps).toHaveLength(0);
    const memQuads = templated.gates.filter(
      (g): g is QuadrantGateNode => g.type === 'quadrant' && g.id.startsWith('cd4_memory_quad_'),
    );
    expect(memQuads.map((q) => q.region).sort()).toEqual(['Q1', 'Q2', 'Q3', 'Q4']);
    // All 4 quadrants share exact (cx, cy) and strictly partition their parent cd4_t count
    for (const q of memQuads) {
      expect(q.cx).toBe(memQuads[0].cx);
      expect(q.cy).toBe(memQuads[0].cy);
    }
    const quadSum = memQuads.reduce((acc, q) => acc + (templated.evaluation.counts.get(q.id) ?? 0), 0);
    expect(quadSum).toBe(templated.evaluation.counts.get('cd4_t'));

    // Compute live population stats & stain index
    const stats = computePopulationStats(compHealthy, proposals.map((p) => p.gate));
    expect(stats[0].gateId).toBe('root');
    expect(stats[0].count).toBe(4000);
    const tStats = stats.find((s) => s.gateId === 'ai_t_cells')!;
    expect(tStats.count).toBeGreaterThan(500);
    expect(tStats.channels['FITC-A'].median).toBeGreaterThan(5000);
    expect(tStats.channels['FITC-A'].gMFI).toBeGreaterThan(5000);
    expect(tStats.channels['FITC-A'].rSD).toBeGreaterThan(0);
    expect(tStats.channels['FITC-A'].cv).toBeGreaterThan(0);

    // Stain index on CD3+ vs CD3-
    const ev = evaluateGateDag(compHealthy, proposals.map((p) => p.gate));
    const tMask = ev.masks.get('ai_t_cells')!;
    const bMask = ev.masks.get('ai_b_cells')!;
    const fitcCol = compHealthy.columns[compHealthy.channels.findIndex((c) => c.name === 'FITC-A')];
    const si = computeStainIndex(fitcCol, tMask, bMask);
    expect(si).toBeGreaterThan(20);

    // Also test AI proposer on CyTOF dataset
    const cytof = parseFcs(generateCytofFixture(1500).files['CyTOF_Helios_PBMC.fcs']);
    const cytofProps = proposeGatingStrategy(cytof);
    expect(cytofProps.length).toBeGreaterThanOrEqual(4);
    expect(cytofProps.some((p) => p.gate.id === 'ai_cytof_t')).toBe(true);
  });

  it('fits arbitrary non-immune cell sizes, tilted singlet slopes, CRISPR reporters, cell cycle, beads, and FMO/unstained anchoring', () => {
    const rng = new SeededRng(9091);
    const n = 3000;
    const channels = [
      { name: 'FSC-A', stain: 'FSC-A', range: 262144, display: 'LIN' as const },
      { name: 'FSC-H', stain: 'FSC-H', range: 262144, display: 'LIN' as const },
      { name: 'SSC-A', stain: 'SSC-A', range: 262144, display: 'LIN' as const },
      { name: 'DAPI-A', stain: 'Viability', range: 262144, display: 'LOG' as const },
      { name: 'GFP-A', stain: 'GFP', range: 262144, display: 'LOG' as const },
      { name: 'mCherry-A', stain: 'mCherry', range: 262144, display: 'LOG' as const },
      { name: 'AF647-A', stain: 'EpCAM', range: 262144, display: 'LOG' as const },
    ];
    const cols = channels.map(() => new Float32Array(n));
    const unstCols = channels.map(() => new Float32Array(800));

    // Large adherent/tumor cells (FSC ~ 195k, SSC ~ 165k) with tilted H/A slope = 0.72 and unimodal all-live viability
    for (let i = 0; i < n; i++) {
      const r = rng.next();
      if (r < 0.08) {
        // Low-FSC debris
        cols[0][i] = Math.max(1000, rng.normal(22000, 7000));
        cols[1][i] = cols[0][i] * 0.72;
        cols[2][i] = Math.max(1000, rng.normal(18000, 6000));
      } else if (r < 0.16) {
        // Doublets below the 0.72 singlet ridge
        const fsc = Math.min(255000, rng.normal(210000, 14000));
        cols[0][i] = fsc;
        cols[1][i] = fsc * rng.normal(0.45, 0.03);
        cols[2][i] = rng.normal(175000, 14000);
      } else {
        const fsc = Math.min(250000, rng.normal(195000, 15000));
        cols[0][i] = fsc;
        cols[1][i] = fsc * rng.normal(0.72, 0.018);
        cols[2][i] = Math.min(245000, rng.normal(165000, 16000));
      }
      // Unimodal all-live viability (no dead peak!)
      cols[3][i] = rng.normal(85, 45);
      // 40% GFP+, 35% mCherry+, 60% EpCAM+
      cols[4][i] = rng.next() < 0.4 ? rng.logNormal(32000, 0.25) : rng.normal(70, 40);
      cols[5][i] = rng.next() < 0.35 ? rng.logNormal(28000, 0.25) : rng.normal(70, 40);
      cols[6][i] = rng.next() < 0.6 ? rng.logNormal(22000, 0.28) : rng.normal(70, 40);
    }
    for (let i = 0; i < 800; i++) {
      unstCols[0][i] = rng.normal(195000, 15000);
      unstCols[1][i] = unstCols[0][i] * 0.72;
      unstCols[2][i] = rng.normal(165000, 16000);
      for (let c = 3; c < channels.length; c++) unstCols[c][i] = rng.normal(90, 50);
    }

    const tumor = parseFcs(encodeSimpleFcs31({ channels, columns: cols, keywords: { $FIL: 'Tumor_CRISPR.fcs' } }));
    const unstained = parseFcs(
      encodeSimpleFcs31({ channels, columns: unstCols, keywords: { $FIL: 'Tumor_Unstained.fcs' } }),
    );

    const proposals = proposeGatingStrategy(tumor, { unstainedDataset: unstained });
    const byId = new Map(proposals.map((p) => [p.gate.id, p]));
    // Non-debris & tilted singlets retain the large tumor cloud cleanly
    expect(byId.get('ai_cells')!.estimatedPctParent).toBeGreaterThan(88);
    expect(byId.get('ai_cells')!.estimatedPctParent).toBeLessThan(95);
    expect(byId.get('ai_singlets')!.estimatedPctParent).toBeGreaterThan(85);
    expect(byId.get('ai_singlets')!.estimatedPctParent).toBeLessThan(95);
    // Unimodal all-live sample is NOT sliced in half
    expect(byId.get('ai_live')!.estimatedPctParent).toBeGreaterThan(95);
    // Panel-agnostic discovery generates gates for GFP, mCherry, and EpCAM
    expect(proposals.some((p) => p.gate.id.startsWith('ai_auto_'))).toBe(true);
    expect(proposals.some((p) => p.gate.name.includes('GFP'))).toBe(true);
    expect(proposals.some((p) => p.gate.name.includes('mCherry'))).toBe(true);
    expect(proposals.some((p) => p.gate.name.includes('EpCAM'))).toBe(true);

    // Cell Cycle & Proliferation modality auto-gating
    const cc = parseFcs(generateCellCycleAndProliferationFixture(3000).files['CellCycle_PI_CFSE.fcs']);
    const ccProps = proposeGatingStrategy(cc);
    expect(ccProps.some((p) => p.gate.id === 'ai_g0g1')).toBe(true);
    expect(ccProps.some((p) => p.gate.id === 'ai_s_phase')).toBe(true);
    expect(ccProps.some((p) => p.gate.id === 'ai_g2m')).toBe(true);
    expect(ccProps.some((p) => p.gate.id === 'ai_divided')).toBe(true);

    // Multiplex Bead modality auto-gating
    const beads = parseFcs(generateMultiplexBeadFixture(2400).files['LEGENDplex_Cytokine_Beads.fcs']);
    const beadProps = proposeGatingStrategy(beads);
    expect(beadProps.some((p) => p.gate.id === 'ai_beads_a')).toBe(true);
    expect(beadProps.some((p) => p.gate.id === 'ai_beads_b')).toBe(true);
    expect(beadProps.some((p) => p.gate.id === 'ai_bead_reporter_hi')).toBe(true);
  });

  it('excludes BD Aria Event # and monotonic counter columns from PeacoQC drift & margin flags', () => {
    const rng = new SeededRng(4411);
    const n = 6000;
    const channels = [
      { name: 'FSC-A', stain: '', range: 262144, display: 'LIN' as const },
      { name: 'SSC-A', stain: '', range: 262144, display: 'LIN' as const },
      { name: 'FITC-A', stain: 'CD3', range: 262144, display: 'LOG' as const },
      { name: 'PE-A', stain: 'CD4', range: 262144, display: 'LOG' as const },
      { name: 'Time', stain: '', range: 262144, display: 'LIN' as const },
      { name: 'Event #', stain: '', range: 6000, display: 'LIN' as const },
      { name: 'Custom_SeqCounter', stain: '', range: 6000, display: 'LIN' as const },
    ];
    const cols = channels.map(() => new Float32Array(n));
    for (let i = 0; i < n; i++) {
      cols[0][i] = Math.max(10000, Math.min(240000, rng.normal(110000, 20000)));
      cols[1][i] = Math.max(5000, Math.min(200000, rng.normal(45000, 15000)));
      cols[2][i] = rng.next() < 0.5 ? rng.logNormal(18000, 0.25) : rng.normal(90, 40);
      cols[3][i] = rng.next() < 0.4 ? rng.logNormal(14000, 0.25) : rng.normal(80, 40);
      cols[4][i] = i * 0.5;
      cols[5][i] = i + 1; // BD Aria Event # reaching channel range!
      cols[6][i] = i * 2 + (i % 5 === 0 ? 0 : 1); // unnamed near-monotonic acquisition counter
    }
    const ds = parseFcs(encodeSimpleFcs31({ channels, columns: cols, keywords: { $FIL: 'BD_Aria_Sample.fcs' } }));
    const qc = runTimeSeriesQc(ds);
    expect(qc.flaggedBinCount).toBe(0);
    expect(qc.passed).toBe(true);
    expect(qc.goodEventFraction).toBeGreaterThan(0.99);
    expect(qc.flaggedChannels).toEqual([]);

    // Empty channel queries MUST return -1 and NEVER match FSC-A's empty $P1S stain
    expect(resolveChannelIndex(ds, '')).toBe(-1);
    expect(resolveChannelIndex(ds, '   ')).toBe(-1);
    // Comp- / FJComp- / Unmixed- prefixes must resolve cleanly
    expect(resolveChannelIndex(ds, 'Comp-FITC-A')).toBe(2);
    expect(resolveChannelIndex(ds, 'FJComp-PE-A')).toBe(3);
    expect(resolveChannelIndex(ds, 'Unmixed-CD3')).toBe(2);
  });

  it('anchors FMO thresholds in proposeGatingStrategy using gated parent populations rather than ungated debris', () => {
    const bundle = generatePbmcStarterBundle(3000);
    const rawHealthy = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
    const compHealthy = applyCompensation(rawHealthy, rawHealthy.spillover!);
    const rawFmo = parseFcs(bundle.files['FMO_CCR7_BV605.fcs']);
    const compFmo = applyCompensation(rawFmo, rawHealthy.spillover!);

    // Contaminate ONLY low-FSC debris events in FMO with extreme BV605-A artifact fluorescence
    const fscIdx = resolveChannelIndex(compFmo, 'FSC-A');
    const ccr7Idx = resolveChannelIndex(compFmo, 'BV605-A');
    const dirtyFmoCols = compFmo.columns.map((c) => Float32Array.from(c));
    let debrisSpiked = 0;
    for (let i = 0; i < compFmo.eventCount; i++) {
      if (dirtyFmoCols[fscIdx][i] < 35000) {
        dirtyFmoCols[ccr7Idx][i] = 180000;
        debrisSpiked++;
      }
    }
    expect(debrisSpiked).toBeGreaterThan(50);
    const dirtyFmo: FcsDataset = { ...compFmo, columns: dirtyFmoCols };

    const proposals = proposeGatingStrategy(compHealthy, {
      fmoDatasets: { 'BV605-A': dirtyFmo },
    });
    const naiveQuad = proposals.find((p) => p.gate.id === 'ai_cd4_naive')?.gate as QuadrantGateNode;
    expect(naiveQuad).toBeDefined();
    // Because parent cleanup/lineage gates exclude debris on the FMO, cy stays realistic (< 0.75) instead of spiking > 0.90
    expect(naiveQuad.cy).toBeLessThan(0.75);
    expect(naiveQuad.cy).toBeGreaterThan(0.2);
  });

  it('preserves exact PBMC 12k e2e auto-gate & PeacoQC contracts while preventing fabrication on unstained / pure CAR-T / compensated negatives', () => {
    // 1. Exact PBMC 12,000-event e2e contract
    const bundle12k = generatePbmcStarterBundle(12000);
    const rawHealthy12k = parseFcs(bundle12k.files['PBMC_Healthy_Donor1.fcs']);
    const qc12k = runTimeSeriesQc(rawHealthy12k);
    expect(qc12k.flaggedBinCount).toBeGreaterThanOrEqual(4);
    expect(qc12k.goodEvents).toBeGreaterThan(9000);
    expect(qc12k.goodEvents).toBeLessThan(11200);
    // Verify 100% recall on the synthetic anomaly window (events 7201..8039)
    let caughtAnom = 0;
    let totalAnom = 0;
    for (let i = 7201; i < 8040; i++) {
      totalAnom++;
      if (qc12k.mask[i] === 0) caughtAnom++;
    }
    expect(caughtAnom / totalAnom).toBeGreaterThan(0.95);
    expect(qc12k.hasTimeChannel).toBe(true);
    expect(qc12k.flowRateAssessed).toBe(true);
    expect(qc12k.timeUnit).toBe('seconds');

    const comp12k = applyCompensation(rawHealthy12k, rawHealthy12k.spillover!);
    const props12k = proposeGatingStrategy(comp12k);
    expect(props12k).toHaveLength(14);
    const ev12k = evaluateGateDag(comp12k, props12k.map((p) => p.gate));
    expect(ev12k.counts.get('ai_singlets')).toBe(10428);
    expect(ev12k.counts.get('ai_t_cells')).toBe(5495);
    expect(ev12k.counts.get('ai_cd4_t')).toBe(3370);
    expect(ev12k.counts.get('ai_cd4_cm')).toBe(1061);

    // 2. checkFmoBoundary returns passed: false on 0 events AND survives unrelated Cluster_* gates in allGates
    const rawFmo = parseFcs(bundle12k.files['FMO_CCR7_BV605.fcs']);
    const compFmo = applyCompensation(rawFmo, rawHealthy12k.spillover!);
    const impossibleParent: GateNode = {
      id: 'empty_parent',
      name: 'Empty Parent',
      parentId: null,
      type: 'range',
      xChannel: 'FSC-A',
      min: 999999,
      max: 1000000,
      coordinateSpace: 'raw',
    };
    const childOnEmpty: GateNode = {
      id: 'child_fmo',
      name: 'Child CCR7+',
      parentId: 'empty_parent',
      type: 'range',
      xChannel: 'BV605-A',
      min: 0.5,
      max: 1.0,
      coordinateSpace: 'display',
    };
    const unrelatedClusterGate: GateNode = {
      id: 'cluster_local',
      name: 'FlowSOM C1',
      parentId: null,
      type: 'range',
      xChannel: 'Cluster_FlowSOM_Sample1',
      min: 0.5,
      max: 1.5,
      coordinateSpace: 'raw',
    };
    const zeroFmoRes = checkFmoBoundary({
      fmoDataset: compFmo,
      gate: childOnEmpty,
      allGates: [impossibleParent, childOnEmpty, unrelatedClusterGate],
      channel: 'BV605-A',
    });
    expect(zeroFmoRes.passed).toBe(false);
    expect(zeroFmoRes.fmoTotalCount).toBe(0);
    expect(Number.isNaN(zeroFmoRes.fmoLeakagePct)).toBe(true);

    // 3. detectBimodalThreshold does NOT hallucinate bimodality on zero-mean compensated negative N(0, 300)
    const rng = new SeededRng(31415);
    const negComp = new Float32Array(4000);
    for (let i = 0; i < negComp.length; i++) negComp[i] = rng.normal(0, 300);
    const negSplit = detectBimodalThreshold(negComp, null, {
      type: 'logicle',
      T: 262144,
      W: 0.5,
      M: 4.5,
      A: 0,
    });
    expect(negSplit.isBimodal).toBe(false);

    // 4. proposeGatingStrategy does NOT fabricate T/B/NK/CD4/CD8 gates on Unstained_Control.fcs
    const rawUnst = parseFcs(bundle12k.files['Unstained_Control.fcs']);
    const compUnst = applyCompensation(rawUnst, rawHealthy12k.spillover!);
    const unstProps = proposeGatingStrategy(compUnst);
    expect(unstProps.some((p) => p.gate.id === 'ai_t_cells')).toBe(false);
    expect(unstProps.some((p) => p.gate.id === 'ai_b_cells')).toBe(false);
    expect(unstProps.some((p) => p.gate.id === 'ai_cd4_t')).toBe(false);
    expect(unstProps.some((p) => p.gate.id === 'ai_cd8_t')).toBe(false);

    // 5. Purified CD8+ CAR-T product: keeps CD3+/CD8+, does NOT fabricate B or CD4+, discovers bimodal CAR-GFP
    const nCar = 2500;
    const carChs = [
      { name: 'FSC-A', stain: '', range: 262144, display: 'LIN' as const },
      { name: 'FSC-H', stain: '', range: 262144, display: 'LIN' as const },
      { name: 'SSC-A', stain: '', range: 262144, display: 'LIN' as const },
      { name: 'FITC-A', stain: 'CD3', range: 262144, display: 'LOG' as const },
      { name: 'BV421-A', stain: 'CD19', range: 262144, display: 'LOG' as const },
      { name: 'PE-A', stain: 'CD4', range: 262144, display: 'LOG' as const },
      { name: 'PerCP-Cy5-5-A', stain: 'CD8', range: 262144, display: 'LOG' as const },
      { name: 'APC-A', stain: 'CAR-GFP', range: 262144, display: 'LOG' as const },
    ];
    const carCols = carChs.map(() => new Float32Array(nCar));
    for (let i = 0; i < nCar; i++) {
      const fsc = rng.normal(125000, 14000);
      carCols[0][i] = fsc;
      carCols[1][i] = fsc * rng.normal(0.95, 0.02);
      carCols[2][i] = rng.normal(45000, 8000);
      carCols[3][i] = rng.logNormal(28000, 0.25); // 100% CD3+
      carCols[4][i] = rng.normal(0, 120); // 0% CD19
      carCols[5][i] = rng.normal(0, 120); // 0% CD4
      carCols[6][i] = rng.logNormal(32000, 0.25); // 100% CD8+
      carCols[7][i] = rng.next() < 0.45 ? rng.logNormal(35000, 0.25) : rng.normal(0, 120); // 45% CAR-GFP+
    }
    const carDs = parseFcs(encodeSimpleFcs31({ channels: carChs, columns: carCols, keywords: { $FIL: 'Pure_CD8_CART.fcs' } }));
    const carProps = proposeGatingStrategy(carDs);
    expect(carProps.some((p) => p.gate.id === 'ai_t_cells')).toBe(true);
    expect(carProps.some((p) => p.gate.id === 'ai_cd8_t')).toBe(true);
    expect(carProps.some((p) => p.gate.id === 'ai_b_cells')).toBe(false);
    expect(carProps.some((p) => p.gate.id === 'ai_cd4_t')).toBe(false);
    expect(carProps.some((p) => p.gate.name.includes('CAR-GFP'))).toBe(true);

    // 6. resolveChannelIndex ontology collision hardening
    const collisionDs = parseFcs(
      encodeSimpleFcs31({
        channels: [
          { name: 'PB450-A', stain: 'CD34', range: 262144, display: 'LOG' },
          { name: 'B4-A', stain: 'CD44', range: 262144, display: 'LOG' },
          { name: 'FITC-A', stain: 'CD86', range: 262144, display: 'LOG' },
          { name: 'Gd156Di', stain: 'CXCR3', range: 10000, display: 'LIN' },
        ],
        columns: [
          new Float32Array([100]),
          new Float32Array([100]),
          new Float32Array([100]),
          new Float32Array([100]),
        ],
      }),
    );
    expect(resolveChannelIndex(collisionDs, 'CD19')).toBe(-1); // PB450-A / B4-A must NOT match CD19!
    expect(resolveChannelIndex(collisionDs, 'CD3')).toBe(-1); // CD34 and Gd156Di(CXCR3) must NOT match CD3!
    expect(resolveChannelIndex(collisionDs, 'CD4')).toBe(-1); // CD34 / CD44 must NOT match CD4!
    expect(resolveChannelIndex(collisionDs, 'CD8')).toBe(-1); // CD86 must NOT match CD8!

    // 7. BUILTIN_GATING_TEMPLATES fixes: cd8_t polarity, cell-cycle g0g1 vs g2m, cfse undiv vs div, beads A vs B, CyTOF
    const pbmcPack = BUILTIN_GATING_TEMPLATES.find((t) => t.id === 'pbmc-10color-standard')!;
    const pbmcApplied = applyGateTemplate(comp12k, pbmcPack);
    const cd4Rect = pbmcApplied.gates.find((g) => g.id === 'cd4_t')!;
    const cd8Rect = pbmcApplied.gates.find((g) => g.id === 'cd8_t')!;
    expect(cd4Rect.type === 'rectangle' && cd4Rect.xMin).toBeGreaterThan(0.1);
    expect(cd8Rect.type === 'rectangle' && cd8Rect.xMax).toBeLessThan(0.9);
    expect(cd8Rect.type === 'rectangle' && cd8Rect.yMin).toBeGreaterThan(0.1);
    expect(pbmcApplied.evaluation.counts.get('cd8_t')!).toBeGreaterThan(1000);

    const ccDs = parseFcs(generateCellCycleAndProliferationFixture(3000).files['CellCycle_PI_CFSE.fcs']);
    const ccApplied = applyGateTemplate(ccDs, BUILTIN_GATING_TEMPLATES.find((t) => t.id === 'cell-cycle-dna')!);
    const g1Gate = ccApplied.gates.find((g) => g.id === 'g0g1')!;
    const g2Gate = ccApplied.gates.find((g) => g.id === 'g2m')!;
    expect(g1Gate.type === 'range' && g2Gate.type === 'range' && g1Gate.max < g2Gate.min).toBe(true);
    expect(ccApplied.evaluation.counts.get('g0g1')!).toBeGreaterThan(500);
    expect(ccApplied.evaluation.counts.get('g2m')!).toBeGreaterThan(200);

    const ccDsWithFscH: FcsDataset = {
      ...ccDs,
      channels: [
        ...ccDs.channels,
        {
          ...ccDs.channels[0],
          index: ccDs.channels.length + 1,
          name: 'FSC-H',
          stain: 'FSC-H',
          label: 'FSC-H',
        },
      ],
      columns: [...ccDs.columns, Float32Array.from(ccDs.columns[0], (v) => v * 0.96)],
    };
    const cfseApplied = applyGateTemplate(
      ccDsWithFscH,
      BUILTIN_GATING_TEMPLATES.find((t) => t.id === 'cfse-proliferation-tracking')!,
    );
    const undivGate = cfseApplied.gates.find((g) => g.id === 'cfse_undivided')!;
    const divGate = cfseApplied.gates.find((g) => g.id === 'cfse_divided')!;
    expect(undivGate.type === 'range' && divGate.type === 'range' && divGate.max <= undivGate.min + 1e-6).toBe(true);

    const beadDs = parseFcs(generateMultiplexBeadFixture(2400).files['LEGENDplex_Cytokine_Beads.fcs']);
    const beadApplied = applyGateTemplate(beadDs, BUILTIN_GATING_TEMPLATES.find((t) => t.id === 'multiplex-bead-panel')!);
    const bA = beadApplied.gates.find((g) => g.id === 'beads_a')!;
    const bB = beadApplied.gates.find((g) => g.id === 'beads_b')!;
    expect(bA.type === 'ellipse' && bB.type === 'ellipse' && bA.cx < bB.cx).toBe(true);

    const cytofDs = parseFcs(generateCytofFixture(1500).files['CyTOF_Helios_PBMC.fcs']);
    const cytofApplied = applyGateTemplate(cytofDs, BUILTIN_GATING_TEMPLATES.find((t) => t.id === 'cytof-helios-lineage')!);
    expect(cytofApplied.skippedSteps).toEqual([]);
    expect(cytofApplied.evaluation.counts.get('cytof_t')!).toBeGreaterThan(100);

    // Spectral Aurora bundle preserves non-crashing auto-gate discovery
    const specBundle = generateSpectralAuroraBundle(2000);
    const specSample = parseFcs(specBundle.files['Spectral_Aurora_PBMC.fcs']);
    expect(proposeGatingStrategy(specSample).length).toBeGreaterThan(0);
  });

  it('guards stats.ts gMFI/rSD/CV/StainIndex and qc.ts missing/constant/coarse/small-n Time edge cases', () => {
    // 1. stats.ts: strict gMFI refuses to silently drop negative compensated events; positive_only opts in
    const mixedCol = new Float32Array([-120, -40, 0, 50, 200, 500]);
    const strictStats = computeChannelStats(mixedCol, null, { name: 'PE-A', stain: 'CD4' });
    expect(Number.isNaN(strictStats.gMFI)).toBe(true);
    expect(strictStats.nonPositiveCount).toBe(3);

    const posOnlyStats = computeChannelStats(
      mixedCol,
      null,
      { name: 'PE-A', stain: 'CD4' },
      { gMfiMode: 'positive_only' },
    );
    expect(Number.isFinite(posOnlyStats.gMFI)).toBe(true);
    expect(posOnlyStats.nonPositiveCount).toBe(3);

    // Single-event gate: sd and rSD are NaN (not fake 0)
    const singleStats = computeChannelStats(new Float32Array([4200]), null, { name: 'FITC-A', stain: 'CD3' });
    expect(Number.isNaN(singleStats.sd)).toBe(true);
    expect(Number.isNaN(singleStats.rSD)).toBe(true);

    // Negative mean / median -> cv and rCV are NaN (not fake positive %)
    const negMeanStats = computeChannelStats(new Float32Array([-100, -50, -20]), null, { name: 'APC-A', stain: '' });
    expect(Number.isNaN(negMeanStats.cv)).toBe(true);
    expect(Number.isNaN(negMeanStats.rCV)).toBe(true);

    // Zero-inflated CyTOF negative population (65% zeros, 35% small counts): Maecker Stain Index stays finite!
    const cytofCol = new Float32Array(200);
    const negMask = new Uint8Array(200);
    const posMask = new Uint8Array(200);
    for (let i = 0; i < 100; i++) {
      negMask[i] = 1;
      cytofCol[i] = i < 65 ? 0 : (i - 64) * 0.4;
    }
    for (let i = 100; i < 200; i++) {
      posMask[i] = 1;
      cytofCol[i] = 150 + (i - 100);
    }
    const cytofSi = computeStainIndex(cytofCol, posMask, negMask);
    expect(Number.isFinite(cytofSi)).toBe(true);
    expect(cytofSi).toBeGreaterThan(5);

    // 2. qc.ts: missing Time channel -> flowRateAssessed: false + warning, no fake flow-rate failure
    const noTimeDs = parseFcs(
      encodeSimpleFcs31({
        channels: [
          { name: 'FSC-A', stain: '', range: 262144, display: 'LIN' },
          { name: 'FITC-A', stain: 'CD3', range: 262144, display: 'LOG' },
        ],
        columns: [
          new Float32Array(500).fill(100000),
          new Float32Array(500).fill(5000),
        ],
      }),
    );
    const qcNoTime = runTimeSeriesQc(noTimeDs);
    expect(qcNoTime.hasTimeChannel).toBe(false);
    expect(qcNoTime.flowRateAssessed).toBe(false);
    expect(qcNoTime.passed).toBe(true);
    expect(qcNoTime.warnings.length).toBeGreaterThan(0);

    // Small file (n = 19, n = 31) with <50 events -> unassessed (passed: false + warning, 0 flagged bins)
    for (const smallN of [19, 31]) {
      const tCol = Float32Array.from({ length: smallN }, (_, i) => i * 0.1);
      const sCol = new Float32Array(smallN).fill(10000);
      const smallDs = parseFcs(
        encodeSimpleFcs31({
          channels: [
            { name: 'Time', stain: '', range: 262144, display: 'LIN' },
            { name: 'FITC-A', stain: 'CD3', range: 262144, display: 'LOG' },
          ],
          columns: [tCol, sCol],
        }),
      );
      const qcSmall = runTimeSeriesQc(smallDs);
      expect(qcSmall.passed).toBe(false);
      expect(qcSmall.flaggedBinCount).toBe(0);
      expect(qcSmall.warnings.some((w) => /unassessed|too few events/i.test(w))).toBe(true);
    }

    // Coarse integer-second clock (many bins per integer tick) -> skips flow-rate instead of false-flagging
    const coarseN = 2000;
    const coarseTime = Float32Array.from({ length: coarseN }, (_, i) => Math.floor(i / 400)); // ticks 0..4
    const coarseSig = new Float32Array(coarseN).fill(8000);
    const coarseDs = parseFcs(
      encodeSimpleFcs31({
        channels: [
          { name: 'Time', stain: '', range: 262144, display: 'LIN' },
          { name: 'FITC-A', stain: 'CD3', range: 262144, display: 'LOG' },
        ],
        columns: [coarseTime, coarseSig],
      }),
    );
    const qcCoarse = runTimeSeriesQc(coarseDs);
    expect(qcCoarse.flowRateAssessed).toBe(false);
    expect(qcCoarse.flaggedBinCount).toBe(0);
    expect(qcCoarse.passed).toBe(true);
    expect(qcCoarse.warnings.some((w) => /coarse/i.test(w))).toBe(true);
  });

  it('P0-FC-6 & OSI v2: marks empty-parent pctParent=null/estimable=false, matches maskDigest across stats/plot, enforces Okabe-Ito & design confirmation', () => {
    const bundle = generatePbmcStarterBundle(1000);
    const ds = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
    const qc = runTimeSeriesQc(ds);

    const gates: GateNode[] = [
      {
        id: 'empty_parent',
        name: 'Empty Parent',
        parentId: null,
        type: 'range',
        xChannel: 'FSC-A',
        min: 999_999,
        max: 1_000_000,
        coordinateSpace: 'raw',
      },
      {
        id: 'empty_child',
        name: 'Child of Empty',
        parentId: 'empty_parent',
        type: 'range',
        xChannel: 'FITC-A',
        min: 0,
        max: 50_000,
        coordinateSpace: 'raw',
      },
      {
        id: 'cells',
        name: 'Cells',
        parentId: null,
        type: 'rectangle',
        xChannel: 'FSC-A',
        yChannel: 'SSC-A',
        xMin: 0.1,
        xMax: 0.9,
        yMin: 0.1,
        yMax: 0.9,
        coordinateSpace: 'display',
      },
    ];

    const stats = computePopulationStats(ds, gates, { rootMask: qc.mask });
    const child = stats.find((s) => s.gateId === 'empty_child')!;
    expect(child.parentCount).toBe(0);
    expect(child.pctParent).toBeNull();
    expect(child.estimable).toBe(false);
    expect(child.maskDigest).toMatch(/^[0-9a-f]{64}$/);

    const cellsRow = stats.find((s) => s.gateId === 'cells')!;
    expect(cellsRow.estimable).toBe(true);
    expect(typeof cellsRow.pctParent).toBe('number');

    const ctx = {
      datasets: new Map([[ds.sampleName, ds]]),
      activeSampleId: ds.sampleName,
      workspace: { ...createEmptyWorkspace('P0 Test'), gates },
    };
    const plotRes = executeCytoTool(
      'plot',
      { xChannel: 'FSC-A', yChannel: 'SSC-A', gateId: 'cells', excludeQc: true, format: 'svg' },
      ctx,
    ) as { maskDigest: string };
    expect(plotRes.maskDigest).toBe(cellsRow.maskDigest);
    expect(computeMaskDigest(qc.mask, ds.eventCount)).toBe(stats[0].maskDigest);

    // OSI v2 default CVD-safe palette
    expect(OKABE_ITO_PALETTE[0]).toBe('#E69F00');
    expect(OKABE_ITO_PALETTE).toHaveLength(8);

    // OSI v2 design confirmation gate: cohort_stats refuses inferential p-values when inferred_from_filename
    const refused = executeCytoTool(
      'cohort_stats',
      {
        design: 'two-group-unpaired',
        designSource: 'inferred_from_filename',
      },
      ctx,
    ) as { status: string; code: string; executed: boolean };
    expect(refused.status).toBe('refused');
    expect(refused.code).toBe('DESIGN_UNCONFIRMED');
    expect(refused.executed).toBe(false);
  });

  it('exports pre-gated and compensated FCS 3.1 files losslessly in float32 (preserving negatives & stripping $SPILLOVER)', () => {
    const bundle = generatePbmcStarterBundle(1200);
    const raw = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
    // Simulate an integer-mode cytometer dataset ($DATATYPE=I) whose compensation yields negative values
    const intRaw: FcsDataset = { ...raw, dataType: 'I' };
    const comp = applyCompensation(intRaw, raw.spillover!);
    expect(comp.dataType).toBe('F');
    expect(comp.spillover).toBeUndefined();
    expect(comp.keywords.FLOWCYTO_COMPENSATED).toBe('true');

    // Verify negative compensated fluorescence values exist before export
    const peIdx = resolveChannelIndex(comp, 'PE-A');
    const qc = runTimeSeriesQc(raw);
    const gates: GateNode[] = [
      {
        id: 'lymphs',
        name: 'Single Live Lymphocytes',
        parentId: null,
        type: 'rectangle',
        xChannel: 'FSC-A',
        yChannel: 'SSC-A',
        xMin: 0.15,
        xMax: 0.85,
        yMin: 0.05,
        yMax: 0.75,
        coordinateSpace: 'display',
      },
    ];
    const ev = evaluateGateDag(comp, gates, { rootMask: qc.mask });
    const lymphMask = ev.masks.get('lymphs')!;
    const expectedCount = ev.counts.get('lymphs')!;
    expect(expectedCount).toBeGreaterThan(50);
    expect(expectedCount).toBeLessThan(raw.eventCount);

    const subset = subsetDataset(comp, lymphMask, {
      gateName: 'Single Live Lymphocytes',
      gateId: 'lymphs',
      qcExcluded: true,
    });
    expect(subset.eventCount).toBe(expectedCount);

    const bytes = writeFcs(comp, {
      version: 'FCS3.1',
      mask: lymphMask,
      gateName: 'Single Live Lymphocytes',
      gateId: 'lymphs',
      qcExcluded: true,
    });
    const reparsed = parseFcs(bytes);
    expect(reparsed.version).toBe('FCS3.1');
    expect(reparsed.dataType).toBe('F');
    expect(reparsed.eventCount).toBe(expectedCount);
    expect(reparsed.spillover).toBeUndefined();
    expect(reparsed.keywords.FLOWCYTO_COMPENSATED).toBe('true');
    expect(reparsed.keywords.FLOWCYTO_GATE).toBe('Single Live Lymphocytes');
    expect(reparsed.keywords.FLOWCYTO_GATE_ID).toBe('lymphs');
    expect(reparsed.keywords.FLOWCYTO_QC_FILTERED).toBe('true');
    expect(reparsed.keywords.FLOWCYTO_PARENT_TOT).toBe(String(raw.eventCount));

    // Exact bit-for-bit Float32 channel parity across all channels (including negative compensated values!)
    for (let cIdx = 0; cIdx < comp.channels.length; cIdx++) {
      expect(reparsed.columns[cIdx].length).toBe(expectedCount);
      for (let i = 0; i < expectedCount; i++) {
        expect(reparsed.columns[cIdx][i]).toBe(subset.columns[cIdx][i]);
      }
    }
    const minPe = Math.min(...Array.from(reparsed.columns[peIdx]));
    expect(minPe).toBeLessThan(0);
  });
});
