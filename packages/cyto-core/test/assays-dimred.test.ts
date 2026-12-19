import {
  SeededRng,
  encodeSimpleFcs31,
  generateCellCycleAndProliferationFixture,
  generateMultiplexBeadFixture,
  generatePbmcStarterBundle,
  generateSpectralAuroraBundle,
} from '@flowcyto/cyto-data';
import { describe, expect, it } from 'vitest';
import {
  analyzeCellCycle,
  analyzeMultiplexBeads,
  analyzeProliferation,
  createEmptyWorkspace,
  CYTO_TOOL_NAMES,
  evaluate4PL,
  executeCytoTool,
  findUmapAbParams,
  interpolate4PL,
  parseFcs,
  runFlowSom,
  runLeidenClustering,
  runPca,
  runUmap,
  subsampleIndices,
  type CytoToolContext,
} from '../src/index.js';

describe('Specialized assays, high-dimensional analysis, and 16-tool registry', () => {
  it('models cell-cycle DNA content (%G0/G1, %S, %G2/M) accurately against ground truth', () => {
    const bundle = generateCellCycleAndProliferationFixture(5000);
    const ds = parseFcs(bundle.files['CellCycle_PI_CFSE.fcs']);
    const cc = analyzeCellCycle(ds, { dnaChannel: 'PI-A' });

    // Ground truth: 58% G0/G1 (~60000), 22% S, 20% G2/M (~120000)
    expect(cc.pctG0G1).toBeGreaterThan(52);
    expect(cc.pctG0G1).toBeLessThan(64);
    expect(cc.pctS).toBeGreaterThan(16);
    expect(cc.pctS).toBeLessThan(28);
    expect(cc.pctG2M).toBeGreaterThan(15);
    expect(cc.pctG2M).toBeLessThan(25);
    expect(cc.g2g1Ratio).toBeGreaterThan(1.88);
    expect(cc.g2g1Ratio).toBeLessThan(2.12);
    expect(cc.cvG1).toBeGreaterThan(2);
    expect(cc.cvG1).toBeLessThan(10);
    expect(cc.fitCurve.length).toBeGreaterThan(50);
  });

  it('deconvolves CFSE halving generations (G0..G5) and computes Division & Proliferation Indices', () => {
    const bundle = generateCellCycleAndProliferationFixture(5000);
    const ds = parseFcs(bundle.files['CellCycle_PI_CFSE.fcs']);
    const prolif = analyzeProliferation(ds, { dyeChannel: 'CFSE-A', maxGenerations: 6 });

    expect(prolif.generations).toHaveLength(6);
    expect(prolif.generations[0].peakIntensity).toBeGreaterThan(45000);
    expect(prolif.generations[0].peakIntensity).toBeLessThan(80000);
    // Peak intensity halves each generation
    expect(prolif.generations[0].peakIntensity / prolif.generations[1].peakIntensity).toBeCloseTo(2.0, 1);
    expect(prolif.divisionIndex).toBeGreaterThan(0.5);
    expect(prolif.proliferationIndex).toBeGreaterThan(prolif.divisionIndex);
    expect(prolif.percentDivided).toBeGreaterThan(40);
    expect(prolif.percentDivided).toBeLessThan(95);
  });

  it('identifies all 6 multiplex cytokine beads and interpolates 4PL standard curves', () => {
    const bundle = generateMultiplexBeadFixture(3600);
    const ds = parseFcs(bundle.files['LEGENDplex_Cytokine_Beads.fcs']);
    const curve = { a: 100, b: 1.2, c: 50, d: 50000 };
    const yCheck = evaluate4PL(50, curve);
    expect(yCheck).toBeCloseTo(25050, 2);
    expect(interpolate4PL(yCheck, curve)).toBeCloseTo(50, 4);

    const beads = analyzeMultiplexBeads(ds, {
      analyteCount: 6,
      analyteNames: ['IL-2', 'IL-4', 'IL-6', 'IL-10', 'TNF-a', 'IFN-g'],
      standardCurves: { 'IL-6': curve, 'IFN-g': curve },
    });
    expect(beads.analytes).toHaveLength(6);
    expect(beads.analytes.map((a) => a.name)).toEqual([
      'IL-2',
      'IL-4',
      'IL-6',
      'IL-10',
      'TNF-a',
      'IFN-g',
    ]);
    expect(beads.analytes.slice(0, 3).every((a) => a.sizeClass === 'A')).toBe(true);
    expect(beads.analytes.slice(3, 6).every((a) => a.sizeClass === 'B')).toBe(true);
    // Ground-truth PE levels: [950, 420, 18500, 2600, 12400, 34000]
    expect(beads.analytes[2].peMedian).toBeGreaterThan(15000);
    expect(beads.analytes[2].peMedian).toBeLessThan(22000);
    expect(beads.analytes[5].peMedian).toBeGreaterThan(28000);
    expect(beads.analytes[2].concentration).toBeGreaterThan(0);
    expect(beads.analytes[5].concentration).toBeGreaterThan(beads.analytes[2].concentration!);
  });

  it('runs deterministic PCA, UMAP, FlowSOM, and Leiden clustering with cluster heatmaps', () => {
    const bundle = generatePbmcStarterBundle(1500);
    const ds = parseFcs(bundle.files['PBMC_Stimulated_Donor1.fcs']);
    const markerChannels = ['FITC-A', 'PE-A', 'PerCP-Cy5-5-A', 'BV421-A', 'PE-Cy7-A', 'BV510-A'];

    const pca = runPca(ds, { channels: markerChannels, components: 3, maxEvents: 600, seed: 7 });
    expect(pca.embedding).toHaveLength(3);
    expect(pca.explainedVarianceRatio![0]).toBeGreaterThanOrEqual(pca.explainedVarianceRatio![1]);
    expect(pca.explainedVarianceRatio![1]).toBeGreaterThanOrEqual(pca.explainedVarianceRatio![2]);

    // UMAP strict determinism and minDist curve parameter sensitivity
    const [aTight, bTight] = findUmapAbParams(1.0, 0.05);
    const [aWide, bWide] = findUmapAbParams(1.0, 0.5);
    expect(aTight).toBeGreaterThan(aWide);
    expect(bWide).toBeGreaterThan(bTight);

    const umap1 = runUmap(ds, { channels: markerChannels, maxEvents: 250, nEpochs: 30, minDist: 0.1, seed: 99 });
    const umap2 = runUmap(ds, { channels: markerChannels, maxEvents: 250, nEpochs: 30, minDist: 0.1, seed: 99 });
    const umapWide = runUmap(ds, { channels: markerChannels, maxEvents: 250, nEpochs: 30, minDist: 0.6, seed: 99 });
    expect(umap1.embedding[0].length).toBe(250);
    expect(Array.from(umap1.embedding[0])).toEqual(Array.from(umap2.embedding[0]));
    expect(Array.from(umap1.embedding[1])).toEqual(Array.from(umap2.embedding[1]));
    expect(Array.from(umap1.embedding[0])).not.toEqual(Array.from(umapWide.embedding[0]));

    const som = runFlowSom(ds, {
      channels: markerChannels,
      gridSize: 5,
      metaClusters: 6,
      maxEvents: 400,
      seed: 11,
    });
    expect(som.clusterCount).toBe(6);
    expect(som.clusterIds.length).toBe(400);
    expect(som.heatmapMedians.length).toBe(6);
    expect(som.heatmapZScores[0].length).toBe(markerChannels.length);

    const leiden = runLeidenClustering(ds, {
      channels: markerChannels,
      maxEvents: 250,
      nNeighbors: 10,
      seed: 13,
    });
    expect(leiden.clusterCount).toBeGreaterThanOrEqual(2);
    expect(leiden.clusterSizes.reduce((a, b) => a + b, 0)).toBe(250);
  });

  it('registers and validates all 21 unified FlowCyto tools via Zod schemas', () => {
    expect(CYTO_TOOL_NAMES).toHaveLength(21);

    const pbmc = generatePbmcStarterBundle(600);
    const spec = generateSpectralAuroraBundle(400);
    const cc = generateCellCycleAndProliferationFixture(600);
    const bead = generateMultiplexBeadFixture(600);

    const ctx: CytoToolContext = {
      datasets: new Map([
        ['healthy', parseFcs(pbmc.files['PBMC_Healthy_Donor1.fcs'])],
        ['stim', parseFcs(pbmc.files['PBMC_Stimulated_Donor1.fcs'])],
        ['spec_sample', parseFcs(spec.files['Spectral_Aurora_PBMC.fcs'])],
        ['spec_unstained', parseFcs(spec.files['Spectral_Unstained.fcs'])],
        ['spec_bv421', parseFcs(spec.files['Spectral_Ref_BV421.fcs'])],
        ['spec_fitc', parseFcs(spec.files['Spectral_Ref_FITC.fcs'])],
        ['cc', parseFcs(cc.files['CellCycle_PI_CFSE.fcs'])],
        ['bead', parseFcs(bead.files['LEGENDplex_Cytokine_Beads.fcs'])],
      ]),
      activeSampleId: 'healthy',
      workspace: createEmptyWorkspace('Tool Registry Test'),
    };

    expect((executeCytoTool('inspect', { sampleId: 'healthy' }, ctx) as any).eventCount).toBe(600);
    expect((executeCytoTool('qc', { sampleId: 'healthy' }, ctx) as any).totalEvents).toBe(600);
    expect((executeCytoTool('compensate', { sampleId: 'healthy' }, ctx) as any).channels.length).toBe(8);
    expect(
      (
        executeCytoTool(
          'unmix',
          {
            sampleId: 'spec_sample',
            unstainedId: 'spec_unstained',
            singleStainMap: { BV421: 'spec_bv421', FITC: 'spec_fitc' },
            method: 'nnls',
          },
          ctx,
        ) as any
      ).method,
    ).toBe('nnls');
    expect(
      (executeCytoTool('propose_gates', { sampleId: 'healthy', applyToWorkspace: true }, ctx) as any)
        .proposedCount,
    ).toBeGreaterThan(0);
    expect(
      (executeCytoTool('gate', { sampleId: 'healthy', action: 'evaluate' }, ctx) as any).gateCount,
    ).toBeGreaterThan(0);
    expect(
      (executeCytoTool('apply_template', { sampleId: 'healthy', templateId: 'pbmc-10color-standard' }, ctx) as any)
        .appliedGates,
    ).toBeGreaterThan(0);
    expect((executeCytoTool('stats', { sampleId: 'healthy', format: 'csv' }, ctx) as any).text).toContain(
      'Population',
    );
    expect(
      (executeCytoTool('dimred', { sampleId: 'healthy', method: 'pca', maxEvents: 100 }, ctx) as any)
        .method,
    ).toBe('pca');
    expect((executeCytoTool('cell_cycle', { sampleId: 'cc' }, ctx) as any).pctG0G1).toBeGreaterThan(40);
    expect(
      (executeCytoTool('proliferation', { sampleId: 'cc' }, ctx) as any).generations.length,
    ).toBeGreaterThanOrEqual(4);
    expect((executeCytoTool('bead_assay', { sampleId: 'bead' }, ctx) as any).analytes.length).toBe(6);
    expect(
      (executeCytoTool('plot', { sampleId: 'healthy', xChannel: 'FSC-A', yChannel: 'SSC-A', format: 'svg' }, ctx) as any)
        .content,
    ).toContain('<svg');
    const wspOut = executeCytoTool('convert', { sampleId: 'healthy', to: 'wsp' }, ctx) as any;
    expect(wspOut.content).toContain('<Workspace');
    expect(
      (executeCytoTool('migrate', { content: wspOut.content, fileName: 'out.wsp' }, ctx) as any)
        .importedGates,
    ).toBeGreaterThan(0);
    expect(
      (executeCytoTool('diff', { kind: 'fcs', leftId: 'healthy', rightId: 'stim' }, ctx) as any)
        .equal,
    ).toBe(false);

    // Invalid Zod input throws cleanly
    expect(() => executeCytoTool('qc', { minGoodFraction: 5 }, ctx)).toThrow();
  });

  it('prevents assay fabrication (no FSC-A fallback, neutral bead names, 100% undivided CFSE, 2D overlapping-APC beads) and fixes UMAP Time bias & stratified subsampling', () => {
    const rng = new SeededRng(202604);

    // 1. analyzeCellCycle & analyzeProliferation MUST throw on PBMC (never silently model FSC-A!)
    const pbmc = parseFcs(generatePbmcStarterBundle(1000).files['PBMC_Healthy_Donor1.fcs']);
    expect(() => analyzeCellCycle(pbmc)).toThrow(/No DNA content channel/i);
    expect(() => analyzeProliferation(pbmc)).toThrow(/No proliferation dye channel/i);

    // 2. 100% undivided CFSE population reports G0 > 95%, divisionIndex < 0.1, percentDivided < 5%
    const nUndiv = 2000;
    const cfseUndiv = new Float32Array(nUndiv);
    for (let i = 0; i < nUndiv; i++) {
      cfseUndiv[i] = Math.pow(2, rng.normal(15.5, 0.2));
    }
    const undivDs = parseFcs(
      encodeSimpleFcs31({
        channels: [
          { name: 'FSC-A', stain: '', range: 262144, display: 'LIN' },
          { name: 'CFSE-A', stain: 'CFSE', range: 262144, display: 'LOG' },
        ],
        columns: [new Float32Array(nUndiv).fill(100000), cfseUndiv],
      }),
    );
    const undivRes = analyzeProliferation(undivDs, { dyeChannel: 'CFSE-A', maxGenerations: 6 });
    expect(undivRes.generations[0].fraction).toBeGreaterThan(0.95);
    expect(undivRes.divisionIndex).toBeLessThan(0.1);
    expect(undivRes.percentDivided).toBeLessThan(5);
    expect(undivRes.rSquared).toBeGreaterThan(0.85);
    expect(undivRes.warnings.some((w) => /undivided/i.test(w))).toBe(true);

    // 3. analyzeMultiplexBeads without analyteNames emits neutral Bead_1..Bead_6 (never fabricated IL-2..IFN-g)
    const beadFixture = parseFcs(generateMultiplexBeadFixture(1800).files['LEGENDplex_Cytokine_Beads.fcs']);
    const unnamedBeads = analyzeMultiplexBeads(beadFixture, { analyteCount: 6 });
    expect(unnamedBeads.analytes.map((a) => a.name)).toEqual([
      'Bead_1',
      'Bead_2',
      'Bead_3',
      'Bead_4',
      'Bead_5',
      'Bead_6',
    ]);
    expect(unnamedBeads.warnings.length).toBeGreaterThan(0);

    // 4. 2D overlapping-APC multiplex bead clustering (Size A & Size B share identical APC intensities!)
    const n2d = 1200;
    const fsc2d = new Float32Array(n2d);
    const apc2d = new Float32Array(n2d);
    const pe2d = new Float32Array(n2d);
    const specs = [
      { fsc: 70000, apc: 2000, pe: 500 },   // Size A, low APC
      { fsc: 70000, apc: 30000, pe: 4000 }, // Size A, high APC
      { fsc: 150000, apc: 2000, pe: 12000 }, // Size B, SAME low APC!
      { fsc: 150000, apc: 30000, pe: 35000 }, // Size B, SAME high APC!
    ];
    for (let i = 0; i < n2d; i++) {
      const sp = specs[i % 4];
      fsc2d[i] = Math.max(1000, rng.normal(sp.fsc, 4000));
      apc2d[i] = Math.max(10, sp.apc * Math.pow(10, rng.normal(0, 0.06)));
      pe2d[i] = Math.max(10, sp.pe * Math.pow(10, rng.normal(0, 0.06)));
    }
    const overlapDs = parseFcs(
      encodeSimpleFcs31({
        channels: [
          { name: 'FSC-A', stain: '', range: 262144, display: 'LIN' },
          { name: 'APC-A', stain: 'Bead APC', range: 262144, display: 'LOG' },
          { name: 'PE-A', stain: 'Reporter PE', range: 262144, display: 'LOG' },
        ],
        columns: [fsc2d, apc2d, pe2d],
      }),
    );
    const res2d = analyzeMultiplexBeads(overlapDs, { analyteCount: 4 });
    expect(res2d.analytes.map((a) => a.sizeClass)).toEqual(['A', 'A', 'B', 'B']);
    expect(res2d.analytes[0].peMedian).toBeCloseTo(500, -2);
    expect(res2d.analytes[1].peMedian).toBeCloseTo(4000, -3);
    expect(res2d.analytes[2].peMedian).toBeCloseTo(12000, -3);
    expect(res2d.analytes[3].peMedian).toBeCloseTo(35000, -3);

    // 5. UMAP symmetric repulsion eliminates acquisition-order / Time splitting bias
    // Build 2 distinct biological clusters where Cluster 0 has 100 EARLY events (idx 0..99)
    // and 100 LATE events (idx 200..299) drawn from the EXACT same distribution!
    const nUmap = 300;
    const chA = new Float32Array(nUmap);
    const chB = new Float32Array(nUmap);
    const chC = new Float32Array(nUmap);
    for (let i = 0; i < nUmap; i++) {
      const isCluster1 = i >= 100 && i < 200;
      if (isCluster1) {
        chA[i] = rng.logNormal(45000, 0.15);
        chB[i] = rng.normal(80, 30);
        chC[i] = rng.logNormal(35000, 0.15);
      } else {
        chA[i] = rng.normal(80, 30);
        chB[i] = rng.logNormal(45000, 0.15);
        chC[i] = rng.normal(80, 30);
      }
    }
    const umapDs = parseFcs(
      encodeSimpleFcs31({
        channels: [
          { name: 'FITC-A', stain: 'M1', range: 262144, display: 'LOG' },
          { name: 'PE-A', stain: 'M2', range: 262144, display: 'LOG' },
          { name: 'APC-A', stain: 'M3', range: 262144, display: 'LOG' },
        ],
        columns: [chA, chB, chC],
      }),
    );
    const umapRes = runUmap(umapDs, { maxEvents: 300, nNeighbors: 15, nEpochs: 80, seed: 42 });
    const centroid = (lo: number, hi: number): [number, number] => {
      let sx = 0;
      let sy = 0;
      for (let i = lo; i < hi; i++) {
        sx += umapRes.embedding[0][i];
        sy += umapRes.embedding[1][i];
      }
      return [sx / (hi - lo), sy / (hi - lo)];
    };
    const c0Early = centroid(0, 100);
    const c1Mid = centroid(100, 200);
    const c0Late = centroid(200, 300);
    const earlyLateDist = Math.hypot(c0Early[0] - c0Late[0], c0Early[1] - c0Late[1]);
    const interClusterDist = Math.hypot(c0Early[0] - c1Mid[0], c0Early[1] - c1Mid[1]);
    // Early and late events from identical Cluster 0 must stay co-localized vs distinct Cluster 1
    expect(earlyLateDist).toBeLessThan(interClusterDist * 0.25);

    // 6. Stratified subsampleIndices preserves late-occurring strata and full acquisition range
    const total = 1000;
    const strata = new Int32Array(total);
    for (let i = 0; i < total; i++) strata[i] = Math.floor(i / 50); // 20 sequential time strata (0..19)
    const sub = subsampleIndices(total, 100, { strata, seed: 7 });
    expect(sub.length).toBe(100);
    const representedStrata = new Set<number>();
    for (let i = 0; i < sub.length; i++) representedStrata.add(strata[sub[i]]);
    // All 20 strata including late strata 15..19 must be represented!
    expect(representedStrata.size).toBe(20);
    expect(sub[sub.length - 1]).toBeGreaterThanOrEqual(950);

    // 7. FlowSOM (populated-node metaclustering) & multi-level Leiden have zero empty clusters
    const somRes = runFlowSom(umapDs, { gridSize: 4, metaClusters: 2, maxEvents: 300, seed: 7 });
    expect(somRes.clusterSizes.every((sz) => sz > 0)).toBe(true);
    const leidenRes = runLeidenClustering(umapDs, { maxEvents: 300, nNeighbors: 15, seed: 7 });
    expect(leidenRes.clusterCount).toBeGreaterThanOrEqual(2);
    expect(leidenRes.clusterSizes.reduce((a, b) => a + b, 0)).toBe(300);
  });
});
