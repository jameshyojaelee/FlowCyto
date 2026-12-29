import { describe, expect, it } from 'vitest';
import {
  generatePbmcStarterBundle,
  generateSpectralAuroraBundle,
} from '@flowcyto/cyto-data';
import {
  applyCompensation,
  buildCompensationMatrix,
  buildOsiHandoffV2Envelope,
  computeDatasetFingerprint,
  computeRecipeFingerprint,
  createEmptyWorkspace,
  diffWorkspaces,
  evaluateGateDag,
  exportOsiPopulationHandoffV2,
  extractSpectralSignatures,
  inspectAndValidateOsiSvg,
  OsiHandoffError,
  parseFcs,
  proposeGatingStrategy,
  resolveWorkspaceSampleGates,
  runTimeSeriesQc,
  sha256Hex,
  unmixSpectral,
  validateOsiHandoffV2Envelope,
  verifyGatingReproducibility,
  writeFcs,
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

    // Disambiguate duplicate sample filenames deterministically via exact filePath, PANEL metadata,
    // or channel compatibility — and refuse silent arbitrary selection on unresolved ties.
    const multiPanelWs = createEmptyWorkspace('Multi-Panel Deterministic');
    multiPanelWs.groups = [
      { id: '1', name: 'B-cell', color: '#10b981' },
      { id: '3', name: 'T-cell', color: '#8b5cf6' },
    ];
    const bCellGates: GateNode[] = [
      { id: 'b1', name: 'CD19+ B cells', parentId: null, type: 'range', xChannel: 'FSC-A', min: 0, max: 200000, coordinateSpace: 'raw' },
    ];
    const tCellGates: GateNode[] = [
      { id: 't1', name: 'CD3+', parentId: null, type: 'range', xChannel: 'FSC-A', min: 0, max: 200000, coordinateSpace: 'raw' },
      { id: 't2', name: 'CD4', parentId: 't1', type: 'range', xChannel: 'SSC-A', min: 0, max: 200000, coordinateSpace: 'raw' },
    ];
    multiPanelWs.gates = bCellGates;
    multiPanelWs.samples = [
      { id: '1', name: 'PanelSample_1.fcs', filePath: 'plate1/PanelSample_1.fcs', groupId: '1', modality: 'conventional' },
      { id: '19', name: 'PanelSample_1.fcs', filePath: 'plate2/PanelSample_1.fcs', groupId: '3', modality: 'conventional' },
      { id: '20', name: 'Unstained_0.fcs', filePath: 'plate2/Unstained_0.fcs', groupId: '3', modality: 'conventional' },
    ];
    multiPanelWs.sampleGates = {
      '1': bCellGates,
      '19': tCellGates,
      '20': [],
    };

    const tCellDataset: FcsDataset = {
      ...rawDs,
      sampleName: 'PanelSample_1.fcs',
      keywords: { ...rawDs.keywords, PANEL: 'T-cell' },
    };
    const resolvedByPath = resolveWorkspaceSampleGates(
      multiPanelWs,
      rawDs,
      '/data/study/plate2/PanelSample_1.fcs',
    );
    expect(resolvedByPath.matchedSampleKey).toBe('19');
    expect(resolvedByPath.gates).toHaveLength(2);
    expect(resolvedByPath.gates[0].id).toBe('t1');

    const resolvedByPanelMeta = resolveWorkspaceSampleGates(
      multiPanelWs,
      tCellDataset,
      'PanelSample_1.fcs',
    );
    expect(resolvedByPanelMeta.matchedSampleKey).toBe('19');

    // Unresolved tie on bare filename without path/eventCount/PANEL must NOT silently pick plate1
    const ambiguous = resolveWorkspaceSampleGates(
      multiPanelWs,
      { ...rawDs, sampleName: 'PanelSample_1.fcs' },
      'PanelSample_1.fcs',
    );
    expect(ambiguous.ambiguous).toBe(true);
    expect(ambiguous.usingSampleGates).toBe(false);

    // Explicit empty sampleGates entry [] is preserved as 0 gates (never falls back to ws.gates)
    const zeroGates = resolveWorkspaceSampleGates(
      multiPanelWs,
      { ...rawDs, sampleName: 'Unstained_0.fcs' },
      'Unstained_0.fcs',
    );
    expect(zeroGates.usingSampleGates).toBe(true);
    expect(zeroGates.gates).toHaveLength(0);

    // Extension conflict (.lmd vs .fcs) does not steal sampleGates via stem collision
    const lmdConflict = resolveWorkspaceSampleGates(
      ws,
      { ...rawDs, sampleName: 'PBMC_Healthy_Donor1.lmd', keywords: { $FIL: 'PBMC_Healthy_Donor1.lmd' } },
      'PBMC_Healthy_Donor1.lmd',
    );
    expect(lmdConflict.usingSampleGates).toBe(false);

    // Sparse override sample without $FIL hijack falls back to global ws.gates
    const sparseWs = createEmptyWorkspace('Sparse Override');
    sparseWs.gates = [globalGate];
    sparseWs.samples = [
      { id: 'ctrl_id', name: 'Control.fcs', filePath: 'Control.fcs', groupId: 'all_samples', modality: 'conventional' },
      { id: 'treated_id', name: 'Treated.fcs', filePath: 'Treated.fcs', groupId: 'all_samples', modality: 'conventional' },
    ];
    sparseWs.sampleGates = { ctrl_id: [sample2Gate] };
    const resolvedSparse = resolveWorkspaceSampleGates(
      sparseWs,
      { ...rawDs, sampleName: 'Treated.fcs', keywords: { ...rawDs.keywords, $FIL: 'Control.fcs' } },
      'treated_id',
    );
    expect(resolvedSparse.matchedSampleKey).toBe('treated_id');
    expect(resolvedSparse.usingSampleGates).toBe(false);
    expect(resolvedSparse.gates[0].id).toBe('g_global_fsc');

    // diffWorkspaces detects sampleGates edits
    const wsDiffCopy = { ...sparseWs, sampleGates: { ctrl_id: [globalGate] } };
    expect(diffWorkspaces(sparseWs, wsDiffCopy).equal).toBe(false);
  });

  it('hardens verify replay, pre-comp/pre-unmix provenance, inverse tamper, datasetSha256, and SVG/JPEG/envelope firewall (R05 P0-01..P0-09)', () => {
    const bundle = generatePbmcStarterBundle(600);
    const rawBytes = bundle.files['PBMC_Healthy_Donor1.fcs'];
    const rawDs = parseFcs(rawBytes);
    const compA = buildCompensationMatrix(rawDs.spillover!, 'mat_custom', 'Comp A');
    const compB = buildCompensationMatrix(
      {
        channels: [...rawDs.spillover!.channels],
        matrix: rawDs.spillover!.matrix.map((row, i) =>
          row.map((v, j) => (i === j ? 1 : Math.min(0.49, v + 0.35))),
        ),
      },
      'mat_custom',
      'Comp B',
    );

    // R05-P0-01: custom compensationRef + uncompensatedDataset forwarded & hashed into recipeSha256
    const customGate: GateNode[] = [
      {
        id: 'g_custom_pe',
        name: 'PE Custom',
        parentId: null,
        type: 'range',
        xChannel: rawDs.spillover!.channels[1],
        min: 50,
        max: 262144,
        coordinateSpace: 'raw',
        compensationRef: 'mat_custom',
      },
    ];
    const truthA = evaluateGateDag(rawDs, customGate, {
      compensationMatrices: [compA],
      uncompensatedDataset: rawDs,
    }).counts.get('g_custom_pe');
    const truthB = evaluateGateDag(rawDs, customGate, {
      compensationMatrices: [compB],
      uncompensatedDataset: rawDs,
    }).counts.get('g_custom_pe');
    expect(truthA).not.toBe(truthB);

    const verA = verifyGatingReproducibility({
      dataset: rawDs,
      rawDataset: rawDs,
      gates: customGate,
      workspace: { ...createEmptyWorkspace('A'), compensationMatrices: [compA] },
      fileBytes: rawBytes,
    });
    const verB = verifyGatingReproducibility({
      dataset: rawDs,
      rawDataset: rawDs,
      gates: customGate,
      workspace: { ...createEmptyWorkspace('B'), compensationMatrices: [compB] },
      fileBytes: rawBytes,
    });
    expect(verA.passed).toBe(true);
    expect(verB.passed).toBe(true);
    expect(verA.populations[0].count).toBe(truthA);
    expect(verB.populations[0].count).toBe(truthB);
    expect(verA.recipeSha256).not.toBe(verB.recipeSha256);

    // Gate requesting compensationRef='uncompensated' on compensated dataset uses rawDataset
    const compDs = applyCompensation(rawDs, compA);
    const uncompGate: GateNode[] = [
      {
        id: 'g_uncomp',
        name: 'Uncomp PE',
        parentId: null,
        type: 'range',
        xChannel: rawDs.spillover!.channels[1],
        min: 1000,
        max: 262144,
        coordinateSpace: 'raw',
        compensationRef: 'uncompensated',
      },
    ];
    const truthUncomp = evaluateGateDag(compDs, uncompGate, { uncompensatedDataset: rawDs }).counts.get('g_uncomp');
    const verUncomp = verifyGatingReproducibility({
      dataset: compDs,
      rawDataset: rawDs,
      gates: uncompGate,
      compensation: compA,
      fileBytes: rawBytes,
    });
    expect(verUncomp.passed).toBe(true);
    expect(verUncomp.populations[0].count).toBe(truthUncomp);

    // R05-P0-02: Pre-compensated FCS + tampered compensation matrix fails rawBytesReplay
    const preCompBytes = writeFcs(compDs);
    const preCompDs = parseFcs(preCompBytes);
    const verPreCompTampered = verifyGatingReproducibility({
      dataset: preCompDs,
      rawDataset: preCompDs,
      gates: [{ id: 'g_fsc', name: 'FSC', parentId: null, type: 'range', xChannel: 'FSC-A', min: 1000, max: 262144, coordinateSpace: 'raw' }],
      compensation: compB,
      fileBytes: preCompBytes,
    });
    expect(verPreCompTampered.passed).toBe(false);
    expect(verPreCompTampered.checks.rawBytesReplay?.passed).toBe(false);

    // Lowercase flowcyto_compensated=true with matching matrix passes
    const lowerCompDs: FcsDataset = { ...compDs, keywords: { ...compDs.keywords } };
    delete lowerCompDs.keywords.FLOWCYTO_COMPENSATED;
    lowerCompDs.keywords.flowcyto_compensated = 'true';
    const lowerBytes = writeFcs(lowerCompDs);
    const lowerParsed = parseFcs(lowerBytes);
    const verLower = verifyGatingReproducibility({
      dataset: lowerParsed,
      rawDataset: lowerParsed,
      gates: [{ id: 'g_fsc', name: 'FSC', parentId: null, type: 'range', xChannel: 'FSC-A', min: 1000, max: 262144, coordinateSpace: 'raw' }],
      compensation: compA,
      fileBytes: lowerBytes,
    });
    expect(verLower.passed).toBe(true);

    // R05-P0-03: Tampered compensation.inverse & regularized change recipeSha256 and fail verify
    const tamperedInv = compA.inverse.map((r) => [...r]);
    tamperedInv[0][0] += 1e-3;
    const compTamperedInv = { ...compA, inverse: tamperedInv };
    expect(computeRecipeFingerprint({ gates: customGate, compensation: compA })).not.toBe(
      computeRecipeFingerprint({ gates: customGate, compensation: compTamperedInv }),
    );
    expect(computeRecipeFingerprint({ gates: customGate, compensation: { ...compA, regularized: false } })).not.toBe(
      computeRecipeFingerprint({ gates: customGate, compensation: { ...compA, regularized: true } }),
    );
    const verTamperedInv = verifyGatingReproducibility({
      dataset: compDs,
      rawDataset: rawDs,
      gates: [{ id: 'g_fsc', name: 'FSC', parentId: null, type: 'range', xChannel: 'FSC-A', min: 1000, max: 262144, coordinateSpace: 'raw' }],
      compensation: compTamperedInv,
      fileBytes: rawBytes,
    });
    expect(verTamperedInv.passed).toBe(false);

    // R05-P0-04: computeDatasetFingerprint sensitive to timestep and spillover
    expect(computeDatasetFingerprint({ ...rawDs, timestep: 0.01 })).not.toBe(
      computeDatasetFingerprint({ ...rawDs, timestep: 0.1 }),
    );
    expect(computeDatasetFingerprint(rawDs)).not.toBe(
      computeDatasetFingerprint({ ...rawDs, spillover: { channels: compB.channels, matrix: compB.spillover } }),
    );

    // R05-P0-07: exportOsiPopulationHandoffV2 matches verify recipeSha256 with excludeQc + rootMask and blocks rawInputSha256s spoof
    const qc = runTimeSeriesQc(rawDs);
    const simpleGates: GateNode[] = [
      { id: 'g_fsc', name: 'FSC', parentId: null, type: 'range', xChannel: 'FSC-A', min: 1000, max: 262144, coordinateSpace: 'raw' },
    ];
    const verQc = verifyGatingReproducibility({
      dataset: compDs,
      rawDataset: rawDs,
      gates: simpleGates,
      compensation: compA,
      fileBytes: rawBytes,
      excludeQc: true,
      rootMask: qc.mask,
    });
    const handoffQc = exportOsiPopulationHandoffV2({
      samples: [{ sampleId: 's1', dataset: compDs, rawDataset: rawDs, rawFileBytes: rawBytes, rootMask: qc.mask, qcPassed: qc.passed }],
      gates: simpleGates,
      compensation: compA,
      qcFilterApplied: true,
      rawInputSha256s: ['f'.repeat(64)],
    });
    expect(handoffQc.envelope.provenance.reproScriptSha256).toBe(verQc.recipeSha256);
    expect(handoffQc.envelope.provenance.rawInputSha256s).toEqual([sha256Hex(rawBytes)]);

    // R05-P0-08 & R05-P0-09: SVG <use> cycle, 2-level <use> bomb, 65535x65535 JPEG bomb, envelope contract checks
    expect(() =>
      inspectAndValidateOsiSvg('<svg xmlns="http://www.w3.org/2000/svg"><use id="u1" href="#u2"/><use id="u2" href="#u1"/></svg>'),
    ).toThrow(OsiHandoffError);
    const bombSvg = `<svg xmlns="http://www.w3.org/2000/svg"><defs><g id="big">${'<rect width="1" height="1"/>'.repeat(10000)}</g><use id="u0" href="#big"/></defs>${'<use href="#u0"/>'.repeat(200)}</svg>`;
    expect(() => inspectAndValidateOsiSvg(bombSvg)).toThrow(OsiHandoffError);
    const jpegBomb = Uint8Array.from([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0xff, 0xff, 0xff, 0xff, 0x03,
      0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
      0xff, 0xda, 0x00, 0x0c, 0x03, 0x01, 0x00, 0x02, 0x00, 0x03, 0x00, 0x00, 0x3f, 0x00, 0x00,
      0xff, 0xd9,
    ]);
    expect(() =>
      inspectAndValidateOsiSvg(
        `<svg xmlns="http://www.w3.org/2000/svg"><image width="10" height="10" href="data:image/jpeg;base64,${Buffer.from(jpegBomb).toString('base64')}"/></svg>`,
      ),
    ).toThrow(OsiHandoffError);
    expect(() =>
      inspectAndValidateOsiSvg('<svg xmlns="http://www.w3.org/2000/svg"><metadata><script>void(0)</script></metadata></svg>'),
    ).toThrow(OsiHandoffError);
    expect(() =>
      inspectAndValidateOsiSvg('<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:void(0)"><rect width="1" height="1"/></a></svg>'),
    ).toThrow(OsiHandoffError);
    expect(() =>
      buildOsiHandoffV2Envelope({
        toApp: 'sigcurve',
        payloadContract: 'osi.table/1',
        mimeType: 'text/html',
        fileName: 'payload.html',
        label: 'Bad Table',
        payload: '<html></html>',
      }),
    ).toThrow(OsiHandoffError);
    expect(() =>
      buildOsiHandoffV2Envelope({
        toApp: 'sigcurve',
        payloadContract: 'osi.table/1',
        mimeType: 'application/json',
        fileName: 'NUL.json',
        label: 'Reserved Win Name',
        payload: '{}',
      }),
    ).toThrow(OsiHandoffError);
    const fakePngBytes = new TextEncoder().encode('<html>not png</html>');
    expect(() =>
      validateOsiHandoffV2Envelope(
        {
          ...handoffQc.envelope,
          payloadContract: 'osi.panel.png/1',
          mimeType: 'image/png',
          fileName: 'panel.png',
          sizeBytes: fakePngBytes.byteLength,
          rawSha256: sha256Hex(fakePngBytes),
        },
        fakePngBytes,
      ),
    ).toThrow(OsiHandoffError);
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
