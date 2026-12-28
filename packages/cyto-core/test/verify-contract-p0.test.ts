import { describe, expect, it } from 'vitest';
import {
  generatePbmcStarterBundle,
  generateSpectralAuroraBundle,
} from '@flowcyto/cyto-data';
import {
  applyCompensation,
  buildCompensationMatrix,
  computeRecipeFingerprint,
  createEmptyWorkspace,
  extractSpectralSignatures,
  parseFcs,
  proposeGatingStrategy,
  resolveWorkspaceSampleGates,
  runTimeSeriesQc,
  unmixSpectral,
  verifyGatingReproducibility,
  type FcsDataset,
  type GateNode,
} from '../src/index.js';

describe('reproducibility contract hardening (P0-4) and NaN-safe spectral RMS (P1-1)', () => {
  it('computeRecipeFingerprint produces distinct digests for noQc, excludeQc, qcConfig, and rootMask variations', () => {
    const bundle = generatePbmcStarterBundle(800);
    const rawDs = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);
    const comp = buildCompensationMatrix(rawDs.spillover!, 'comp_1', 'Comp');
    const compDs = applyCompensation(rawDs, comp);
    const gates = proposeGatingStrategy(compDs).map((p) => p.gate);

    const halfMask = new Uint8Array(rawDs.eventCount);
    halfMask.fill(1, 0, Math.floor(rawDs.eventCount / 2));

    const flippedBitMask = new Uint8Array(halfMask);
    flippedBitMask[0] = flippedBitMask[0] ? 0 : 1;

    const allOnesMask = new Uint8Array(rawDs.eventCount).fill(1);

    const fpNoQc = computeRecipeFingerprint({ gates, compensation: comp });
    const fpExplicitFalse = computeRecipeFingerprint({
      gates,
      compensation: comp,
      excludeQc: false,
    });
    const fpExcludeQc = computeRecipeFingerprint({
      gates,
      compensation: comp,
      excludeQc: true,
    });
    const fpExcludeQcWithConfig = computeRecipeFingerprint({
      gates,
      compensation: comp,
      excludeQc: true,
      qcConfig: { minGoodFraction: 0.7 },
    });
    const fpHalfMask = computeRecipeFingerprint({
      gates,
      compensation: comp,
      rootMask: halfMask,
    });
    const fpFlippedMask = computeRecipeFingerprint({
      gates,
      compensation: comp,
      rootMask: flippedBitMask,
    });
    const fpAllOnesMask = computeRecipeFingerprint({
      gates,
      compensation: comp,
      rootMask: allOnesMask,
    });
    const fpExcludeQcAndHalfMask = computeRecipeFingerprint({
      gates,
      compensation: comp,
      excludeQc: true,
      rootMask: halfMask,
    });

    // Backward compatibility: excludeQc=false without mask matches omitted options
    expect(fpExplicitFalse).toBe(fpNoQc);

    // Every distinct QC / rootMask state must yield a distinct recipeSha256
    const unique = new Set([
      fpNoQc,
      fpExcludeQc,
      fpExcludeQcWithConfig,
      fpHalfMask,
      fpFlippedMask,
      fpAllOnesMask,
      fpExcludeQcAndHalfMask,
    ]);
    expect(unique.size).toBe(7);

    // Verify verifyGatingReproducibility propagates rootMask and excludeQc into recipeSha256
    const qcRes = runTimeSeriesQc(rawDs);
    const verNoQc = verifyGatingReproducibility({
      dataset: compDs,
      rawDataset: rawDs,
      gates,
      compensation: comp,
      fileBytes: bundle.files['PBMC_Healthy_Donor1.fcs'],
    });
    const verExcludeQc = verifyGatingReproducibility({
      dataset: compDs,
      rawDataset: rawDs,
      gates,
      compensation: comp,
      fileBytes: bundle.files['PBMC_Healthy_Donor1.fcs'],
      excludeQc: true,
      rootMask: qcRes.mask,
    });
    const verHalfMask = verifyGatingReproducibility({
      dataset: compDs,
      rawDataset: rawDs,
      gates,
      compensation: comp,
      fileBytes: bundle.files['PBMC_Healthy_Donor1.fcs'],
      rootMask: halfMask,
    });

    expect(verNoQc.passed).toBe(true);
    expect(verExcludeQc.passed).toBe(true);
    expect(verHalfMask.passed).toBe(true);
    expect(verNoQc.recipeSha256).not.toBe(verExcludeQc.recipeSha256);
    expect(verNoQc.recipeSha256).not.toBe(verHalfMask.recipeSha256);
    expect(verExcludeQc.recipeSha256).not.toBe(verHalfMask.recipeSha256);
  });

  it('verifyGatingReproducibility replays raw fileBytes and rejects corrupted or swapped sample bytes', () => {
    const bundle = generatePbmcStarterBundle(1000);
    const donor1Bytes = bundle.files['PBMC_Healthy_Donor1.fcs'];
    const donor2Bytes = bundle.files['PBMC_Stimulated_Donor1.fcs'];
    const donor1Raw = parseFcs(donor1Bytes);
    const comp = buildCompensationMatrix(donor1Raw.spillover!, 'comp_pbmc', 'PBMC Comp');
    const donor1Comp = applyCompensation(donor1Raw, comp);
    const gates = proposeGatingStrategy(donor1Comp).map((p) => p.gate);

    // 1. Genuine matching fileBytes -> PASS
    const ok = verifyGatingReproducibility({
      dataset: donor1Comp,
      rawDataset: donor1Raw,
      gates,
      compensation: comp,
      fileBytes: donor1Bytes,
      repeats: 3,
    });
    expect(ok.passed).toBe(true);
    expect(ok.checks.rawBytesReplay?.passed).toBe(true);
    expect(ok.checks.rawBytesReplay?.maxEventDrift).toBe(0);
    expect(ok.checks.deterministicRepeat.passed).toBe(true);

    // 2. Corrupted 0xDE bytes -> FAIL with clear diagnostic
    const corruptedBytes = new Uint8Array(64).fill(0xde);
    const corrupted = verifyGatingReproducibility({
      dataset: donor1Comp,
      rawDataset: donor1Raw,
      gates,
      compensation: comp,
      fileBytes: corruptedBytes,
      repeats: 3,
    });
    expect(corrupted.passed).toBe(false);
    expect(corrupted.checks.rawBytesReplay?.passed).toBe(false);
    expect(corrupted.checks.rawBytesReplay?.detail).toMatch(/parse|replay|FCS/i);
    expect(corrupted.checks.deterministicRepeat.passed).toBe(false);
    expect(corrupted.summary).toMatch(/FAIL/i);

    // 3. Swapped sample fileBytes (Donor 2 bytes passed with Donor 1 dataset) -> FAIL
    const swapped = verifyGatingReproducibility({
      dataset: donor1Comp,
      rawDataset: donor1Raw,
      gates,
      compensation: comp,
      fileBytes: donor2Bytes,
      repeats: 3,
    });
    expect(swapped.passed).toBe(false);
    expect(swapped.checks.rawBytesReplay?.passed).toBe(false);
    expect(swapped.checks.rawBytesReplay?.detail).toMatch(/did not match|mismatch/i);
    expect(swapped.checks.deterministicRepeat.passed).toBe(false);

    // 4. In-memory mode (fileBytes omitted) remains backward-compatible
    const inMemory = verifyGatingReproducibility({
      dataset: donor1Comp,
      rawDataset: donor1Raw,
      gates,
      compensation: comp,
      repeats: 2,
    });
    expect(inMemory.passed).toBe(true);
    expect(inMemory.checks.rawBytesReplay).toBeUndefined();

    // 5. Complemented (negated) geometric gates roundtrip through Gating-ML 2.0 with 0-event drift
    const negatedGates: GateNode[] = [
      {
        id: 'not_debris',
        name: 'not debris',
        parentId: null,
        type: 'rectangle',
        xChannel: 'FSC-A',
        yChannel: 'SSC-A',
        xMin: 0,
        xMax: 45000,
        yMin: 0,
        yMax: 45000,
        coordinateSpace: 'raw',
        complement: true,
      },
      {
        id: 'child_high_fsc',
        name: 'High FSC',
        parentId: 'not_debris',
        type: 'range',
        xChannel: 'FSC-A',
        min: 60000,
        max: 220000,
        coordinateSpace: 'raw',
      },
    ];
    const negRes = verifyGatingReproducibility({
      dataset: donor1Comp,
      rawDataset: donor1Raw,
      gates: negatedGates,
      compensation: comp,
      fileBytes: donor1Bytes,
      repeats: 2,
    });
    expect(negRes.passed).toBe(true);
    expect(negRes.checks.gatingMlRoundtrip.passed).toBe(true);
    expect(negRes.checks.gatingMlRoundtrip.maxEventDrift).toBe(0);
  });

  it('resolveWorkspaceSampleGates resolves per-sample overrides and disambiguates multi-panel duplicate filenames', () => {
    const bundle = generatePbmcStarterBundle(600);
    const rawDs = parseFcs(bundle.files['PBMC_Healthy_Donor1.fcs']);

    const ws = createEmptyWorkspace('Multi-Sample Override Study');
    const globalGate: GateNode = {
      id: 'g_global_fsc',
      name: 'Global FSC',
      parentId: null,
      type: 'range',
      xChannel: 'FSC-A',
      min: 10000,
      max: 180000,
      coordinateSpace: 'raw',
    };
    const sample2Gate: GateNode = {
      id: 'g_sample2_fsc',
      name: 'Sample 2 Tight FSC',
      parentId: null,
      type: 'range',
      xChannel: 'FSC-A',
      min: 20000,
      max: 150000,
      coordinateSpace: 'raw',
    };
    ws.gates = [globalGate];
    ws.samples = [
      {
        id: '1',
        name: 'Other_Sample.fcs',
        filePath: 'file:/data/Other_Sample.fcs',
        groupId: 'all_samples',
        modality: 'conventional',
      },
      {
        id: '2',
        name: 'PBMC_Healthy_Donor1.fcs',
        filePath: 'file:/V:/study/PBMC_Healthy_Donor1.fcs',
        groupId: 'all_samples',
        modality: 'conventional',
      },
    ];
    ws.sampleGates = {
      '1': [globalGate],
      '2': [sample2Gate],
    };

    // Match by filename, stem, and exact ID
    const byFilename = resolveWorkspaceSampleGates(ws, rawDs, 'PBMC_Healthy_Donor1.fcs');
    expect(byFilename.usingSampleGates).toBe(true);
    expect(byFilename.matchedSampleKey).toBe('2');
    expect(byFilename.gates[0].id).toBe('g_sample2_fsc');

    const byStem = resolveWorkspaceSampleGates(ws, rawDs, 'pbmc_healthy_donor1');
    expect(byStem.usingSampleGates).toBe(true);
    expect(byStem.matchedSampleKey).toBe('2');

    // Disambiguate duplicate sample filenames across two panels (B-cell vs T-cell stains)
    const multiPanelWs = createEmptyWorkspace('Multi-Panel CytoTrol');
    multiPanelWs.groups = [
      { id: '1', name: 'B-cell', color: '#10b981' },
      { id: '3', name: 'T-cell', color: '#8b5cf6' },
    ];
    const bCellGates: GateNode[] = [
      { id: 'b1', name: 'CD19+ CD20+', parentId: null, type: 'range', xChannel: 'FSC-A', min: 0, max: 200000, coordinateSpace: 'raw' },
      { id: 'b2', name: 'IgD+ 27+', parentId: 'b1', type: 'range', xChannel: 'SSC-A', min: 0, max: 200000, coordinateSpace: 'raw' },
    ];
    const tCellGates: GateNode[] = [
      { id: 't1', name: 'CD3+', parentId: null, type: 'range', xChannel: 'FSC-A', min: 0, max: 200000, coordinateSpace: 'raw' },
      { id: 't2', name: 'CD4', parentId: 't1', type: 'range', xChannel: 'SSC-A', min: 0, max: 200000, coordinateSpace: 'raw' },
      { id: 't3', name: 'CD8', parentId: 't1', type: 'range', xChannel: 'SSC-A', min: 0, max: 200000, coordinateSpace: 'raw' },
      { id: 't4', name: 'CCR7- 45RA+', parentId: 't2', type: 'range', xChannel: 'SSC-A', min: 0, max: 200000, coordinateSpace: 'raw' },
    ];
    multiPanelWs.gates = bCellGates;
    multiPanelWs.samples = [
      { id: '1', name: 'PanelSample_1.fcs', filePath: 'PanelSample_1.fcs', groupId: '1', modality: 'conventional' },
      { id: '19', name: 'PanelSample_1.fcs', filePath: 'PanelSample_1.fcs', groupId: '3', modality: 'conventional' },
    ];
    multiPanelWs.sampleGates = {
      '1': bCellGates,
      '19': tCellGates,
    };

    const tCellDataset: FcsDataset = {
      ...rawDs,
      sampleName: 'PanelSample_1.fcs',
      channels: rawDs.channels.map((c, idx) =>
        idx === 2
          ? { ...c, stain: 'CD3 V450' }
          : idx === 3
            ? { ...c, stain: 'CD4 PcpCy55' }
            : idx === 4
              ? { ...c, stain: 'CD8 APCH7' }
              : idx === 5
                ? { ...c, stain: 'CCR7 PE' }
                : idx === 6
                  ? { ...c, stain: 'CD45RA PECy7' }
                  : c,
      ),
    };
    const resolvedPanel = resolveWorkspaceSampleGates(multiPanelWs, tCellDataset, 'PanelSample_1.fcs');
    expect(resolvedPanel.matchedSampleKey).toBe('19');
    expect(resolvedPanel.gates).toHaveLength(4);
    expect(resolvedPanel.gates[0].id).toBe('t1');
  });

  it('unmixSpectral returns NaN meanRmsResidual and emits a warning when no finite residuals exist', () => {
    const bundle = generateSpectralAuroraBundle(400);
    const gt = bundle.groundTruth!.spectralSignatures!;
    const sample = parseFcs(bundle.files['Spectral_Aurora_PBMC.fcs']);
    const unstained = parseFcs(bundle.files['Spectral_Unstained.fcs']);
    const singleStains: Record<string, FcsDataset> = {
      BV421: parseFcs(bundle.files['Spectral_Ref_BV421.fcs']),
      FITC: parseFcs(bundle.files['Spectral_Ref_FITC.fcs']),
      PE: parseFcs(bundle.files['Spectral_Ref_PE.fcs']),
      APC: parseFcs(bundle.files['Spectral_Ref_APC.fcs']),
    };
    const model = extractSpectralSignatures({
      unstained,
      singleStains,
      detectors: gt.detectors,
      includeAutofluorescence: true,
      method: 'ols',
    });

    const detIndices = model.detectors.map((d) => sample.channels.findIndex((c) => c.name === d));

    // Case A: Every event has 1 dropped detector -> reduced-plan solve runs, all rmsResiduals[e] = NaN
    const singleDropCols = sample.columns.map((c) => new Float32Array(c.subarray(0, 60)));
    for (let e = 0; e < 60; e++) {
      singleDropCols[detIndices[0]][e] = Number.NaN;
    }
    const singleDropDs: FcsDataset = { ...sample, eventCount: 60, columns: singleDropCols };

    for (const method of ['ols', 'wls', 'nnls'] as const) {
      const res = unmixSpectral(singleDropDs, { ...model, method }, method);
      expect(Number.isNaN(res.meanRmsResidual)).toBe(true);
      expect(res.warnings.some((w) => /meanRmsResidual is NaN/i.test(w))).toBe(true);
    }

    // Case B: All events unobservable (finiteD < F)
    const unobsCols = sample.columns.map((c) => new Float32Array(c.subarray(0, 40)));
    const dropCount = model.detectors.length - model.endmembers.length + 2;
    for (let e = 0; e < 40; e++) {
      for (let d = 0; d < dropCount; d++) {
        unobsCols[detIndices[d]][e] = Number.NaN;
      }
    }
    const unobsDs: FcsDataset = { ...sample, eventCount: 40, columns: unobsCols };
    const unobsRes = unmixSpectral(unobsDs, model, 'ols');
    expect(unobsRes.unobservableEventCount).toBe(40);
    expect(Number.isNaN(unobsRes.meanRmsResidual)).toBe(true);
    expect(unobsRes.warnings.some((w) => /meanRmsResidual is NaN/i.test(w))).toBe(true);

    // Case C: 0-event dataset
    const emptyDs: FcsDataset = {
      ...sample,
      eventCount: 0,
      columns: sample.columns.map(() => new Float32Array(0)),
    };
    const emptyRes = unmixSpectral(emptyDs, model, 'ols');
    expect(Number.isNaN(emptyRes.meanRmsResidual)).toBe(true);
    expect(emptyRes.warnings.some((w) => /meanRmsResidual is NaN/i.test(w))).toBe(true);
  });
});
