import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildCompensationMatrix,
  createEmptyWorkspace,
  extractSpectralSignatures,
  parseAcs,
  parseFcs,
  listAcsFcsKeys,
  serializeWorkspaceJson,
  unmixSpectral,
  writeAcs,
  writeFcs,
  writeLmd,
  writeWsp,
  type FcsDataset,
  type GateNode,
} from '@flowcyto/cyto-core';
import {
  generateMultiplexBeadFixture,
  generatePbmcStarterBundle,
  generateSpectralAuroraBundle,
} from '@flowcyto/cyto-data';
import { afterEach, describe, expect, it } from 'vitest';
import { EXIT_ERROR, EXIT_OK, EXIT_USAGE, runCli } from '../src/commands.js';
import { runGitInit } from '../src/agent-configs.js';

function makeTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function captureCli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  (process.stdout.write as unknown) = (chunk: string | Uint8Array) => {
    stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  };
  (process.stderr.write as unknown) = (chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  };
  try {
    const code = await runCli(argv);
    return { code, stdout, stderr };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

describe('@flowcyto/cli stress regressions', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('respects explicit ws.compensationMatrices: [] in stats & verify, while applying embedded spillover when no workspace is passed', async () => {
    const tmp = makeTmp('flowcyto-cli-stress-parity-');
    dirs.push(tmp);
    const pbmc = generatePbmcStarterBundle(600);
    const healthyPath = path.join(tmp, 'healthy.fcs');
    fs.writeFileSync(healthyPath, pbmc.files['PBMC_Healthy_Donor1.fcs']);

    // Workspace explicitly specifying compensationMatrices: []
    const ws = createEmptyWorkspace('Explicit Uncomp Studio WS');
    ws.gates = [
      {
        id: 'g_pe_pos',
        name: 'PE+',
        parentId: null,
        type: 'range',
        xChannel: 'PE-A',
        min: 0.45,
        max: 1.0,
        coordinateSpace: 'display',
      },
    ];
    const wsPath = path.join(tmp, 'uncomp.flowcyto.json');
    fs.writeFileSync(wsPath, serializeWorkspaceJson(ws), 'utf8');

    const statsWs = await captureCli(['stats', healthyPath, '--workspace', wsPath, '--json']);
    expect(statsWs.code).toBe(EXIT_OK);
    const statsWsJson = JSON.parse(statsWs.stdout);
    expect(statsWsJson.samples[0].compensated).toBe(false);

    const verifyWs = await captureCli(['verify', healthyPath, '--workspace', wsPath, '--repeats', '2', '--json']);
    expect(verifyWs.code).toBe(EXIT_OK);
    const verifyWsJson = JSON.parse(verifyWs.stdout);
    expect(verifyWsJson.results[0].compensated).toBe(false);
    expect(verifyWsJson.results[0].populations[0].count).toBe(statsWsJson.samples[0].stats[1].count);

    // Without --workspace, both stats and verify auto-apply embedded $SPILLOVER consistently
    const statsNoWs = await captureCli(['stats', healthyPath, '--json']);
    expect(statsNoWs.code).toBe(EXIT_OK);
    expect(JSON.parse(statsNoWs.stdout).samples[0].compensated).toBe(true);

    const verifyNoWs = await captureCli(['verify', healthyPath, '--repeats', '2', '--json']);
    expect(verifyNoWs.code).toBe(EXIT_OK);
    expect(JSON.parse(verifyNoWs.stdout).results[0].compensated).toBe(true);

    // gate --propose saves applied embedded matrix so subsequent stats & verify both compensate identically
    const proposedWsPath = path.join(tmp, 'proposed.flowcyto.json');
    const propRes = await captureCli(['gate', healthyPath, '--propose', '--workspace', proposedWsPath, '--json']);
    expect(propRes.code).toBe(EXIT_OK);
    const propStats = JSON.parse((await captureCli(['stats', healthyPath, '--workspace', proposedWsPath, '--json'])).stdout);
    const propVerify = JSON.parse((await captureCli(['verify', healthyPath, '--workspace', proposedWsPath, '--json'])).stdout);
    expect(propStats.samples[0].compensated).toBe(true);
    expect(propVerify.results[0].compensated).toBe(true);
    expect(propVerify.results[0].populations[0].count).toBe(propStats.samples[0].stats[1].count);
  });

  it('applies explicit compensation matrices on spectral-classified datasets and supports ws.unmixingModels in stats & verify', async () => {
    const tmp = makeTmp('flowcyto-cli-stress-spectral-');
    dirs.push(tmp);

    // 1. Spectral-classified FCS with explicit compensation matrix (like PeacoQC/111.fcs)
    const pbmc = generatePbmcStarterBundle(400);
    const parsed = parseFcs(pbmc.files['PBMC_Healthy_Donor1.fcs']);
    parsed.keywords.$CYT = 'Cytek Aurora';
    parsed.keywords.FLOWCYTO_MODALITY = 'spectral';
    const spectralCompFcs = path.join(tmp, 'aurora_with_comp.fcs');
    fs.writeFileSync(spectralCompFcs, writeFcs(parsed, { version: 'FCS3.1' }));
    const reloaded = parseFcs(fs.readFileSync(spectralCompFcs));
    expect(reloaded.modality).toBe('spectral');

    const compWs = createEmptyWorkspace('Spectral Explicit Comp');
    const compMat = buildCompensationMatrix(parsed.spillover!, 'explicit_spec_comp', 'Explicit Spectral Comp');
    compWs.compensationMatrices = [compMat];
    compWs.gates = [
      {
        id: 'g_fitc',
        name: 'FITC+',
        parentId: null,
        type: 'range',
        xChannel: 'FITC-A',
        min: 0.4,
        max: 1.0,
        coordinateSpace: 'display',
      },
    ];
    const compWsPath = path.join(tmp, 'spectral_comp.flowcyto.json');
    fs.writeFileSync(compWsPath, serializeWorkspaceJson(compWs), 'utf8');

    const stRes = JSON.parse((await captureCli(['stats', spectralCompFcs, '--workspace', compWsPath, '--json'])).stdout);
    const verRes = JSON.parse((await captureCli(['verify', spectralCompFcs, '--workspace', compWsPath, '--json'])).stdout);
    expect(stRes.samples[0].compensated).toBe(true);
    expect(verRes.results[0].compensated).toBe(true);
    expect(verRes.results[0].populations[0].count).toBe(stRes.samples[0].stats[1].count);

    // 2. Unmixing model in workspace works in BOTH stats and verify
    const aurora = generateSpectralAuroraBundle(400);
    const sampleBytes = aurora.files['Spectral_Aurora_PBMC.fcs'];
    const samplePath = path.join(tmp, 'Spectral_Aurora_PBMC.fcs');
    fs.writeFileSync(samplePath, sampleBytes);
    const sampleDs = parseFcs(sampleBytes);
    const detectors = sampleDs.channels.filter((c) => !c.isScatterOrTime).map((c) => c.name);
    const unstained = parseFcs(aurora.files['Spectral_Unstained.fcs']);
    const singleStains: Record<string, FcsDataset> = {};
    for (const [fname, bytes] of Object.entries(aurora.files)) {
      if (fname.startsWith('Spectral_Ref_')) {
        const fluor = fname.replace(/^Spectral_Ref_/, '').replace(/\.fcs$/i, '');
        singleStains[fluor] = parseFcs(bytes);
      }
    }
    const model = extractSpectralSignatures({
      unstained,
      singleStains,
      detectors,
      includeAutofluorescence: true,
      method: 'ols',
    });
    const unmixWs = createEmptyWorkspace('Spectral Unmix WS');
    unmixWs.unmixingModels = [model];
    unmixWs.gates = [
      {
        id: 'g_endmember',
        name: `${model.endmembers[0]}+`,
        parentId: null,
        type: 'range',
        xChannel: model.endmembers[0],
        min: 0.4,
        max: 1.0,
        coordinateSpace: 'display',
      },
    ];
    const unmixWsPath = path.join(tmp, 'unmix.flowcyto.json');
    fs.writeFileSync(unmixWsPath, serializeWorkspaceJson(unmixWs), 'utf8');

    const unmixStats = JSON.parse((await captureCli(['stats', samplePath, '--workspace', unmixWsPath, '--json'])).stdout);
    const unmixVerify = JSON.parse((await captureCli(['verify', samplePath, '--workspace', unmixWsPath, '--json'])).stdout);
    expect(unmixStats.samples[0].unmixed).toBe(true);
    expect(unmixVerify.results[0].unmixed).toBe(true);
    expect(unmixVerify.passed).toBe(true);
    expect(unmixVerify.results[0].populations[0].count).toBe(unmixStats.samples[0].stats[1].count);
  });

  it('fails verify with non-zero error when --workspace path does not exist', async () => {
    const tmp = makeTmp('flowcyto-cli-stress-verify-missing-');
    dirs.push(tmp);
    const pbmc = generatePbmcStarterBundle(300);
    const fcsPath = path.join(tmp, 'sample.fcs');
    fs.writeFileSync(fcsPath, pbmc.files['PBMC_Healthy_Donor1.fcs']);

    await expect(
      runCli(['verify', fcsPath, '--workspace', path.join(tmp, 'does_not_exist.flowcyto.json'), '--json']),
    ).rejects.toMatchObject({ exitCode: EXIT_ERROR });
  });

  it('migrates binary .acs and preserves sampleGates, preserves multi-FCS .acs in convert, and resolves Comp- matrices', async () => {
    const tmp = makeTmp('flowcyto-cli-stress-acs-');
    dirs.push(tmp);
    const pbmc = generatePbmcStarterBundle(300);
    const gateA: GateNode = {
      id: 'g_a',
      name: 'Cells A',
      parentId: null,
      type: 'rectangle',
      xChannel: 'FSC-A',
      yChannel: 'SSC-A',
      xMin: 0.2,
      xMax: 0.8,
      yMin: 0.1,
      yMax: 0.7,
      coordinateSpace: 'display',
    };
    const gateB: GateNode = {
      ...gateA,
      id: 'g_b',
      name: 'Cells B',
      xMin: 0.35,
      xMax: 0.9,
    };
    const wspXml = writeWsp({
      samples: [
        { name: 'donor1.fcs', gates: [gateA] },
        { name: 'donor2.fcs', gates: [gateB] },
      ],
    });
    const wspPath = path.join(tmp, 'multi_override.wsp');
    fs.writeFileSync(wspPath, wspXml, 'utf8');

    // 1. migrate .wsp preserves sampleGates in written JSON
    const migratedWspOut = path.join(tmp, 'migrated_wsp.flowcyto.json');
    const migWspRes = await captureCli(['migrate', wspPath, '--out', migratedWspOut, '--json']);
    expect(migWspRes.code).toBe(EXIT_OK);
    const migratedFileObj = JSON.parse(fs.readFileSync(migratedWspOut, 'utf8'));
    expect(migratedFileObj.sampleGates).toBeDefined();
    expect(Object.keys(migratedFileObj.sampleGates).length).toBeGreaterThanOrEqual(2);

    // 2. migrate binary .acs reads ZIP bytes cleanly (never parses ZIP as CSV matrix)
    const acsIn = path.join(tmp, 'bundle.acs');
    const acsBytes = writeAcs({
      'donor1.fcs': pbmc.files['PBMC_Healthy_Donor1.fcs'],
      'donor2.fcs': pbmc.files['PBMC_Stimulated_Donor1.fcs'],
      'analysis.wsp': new TextEncoder().encode(wspXml),
    });
    fs.writeFileSync(acsIn, acsBytes);
    const migAcsOut = path.join(tmp, 'migrated_acs.flowcyto.json');
    const migAcsRes = await captureCli(['migrate', acsIn, '--out', migAcsOut, '--json']);
    expect(migAcsRes.code).toBe(EXIT_OK);
    const migAcsJson = JSON.parse(migAcsRes.stdout);
    expect(migAcsJson.sourceType).toBe('acs');
    expect(migAcsJson.importedSamples).toBe(2);
    expect(migAcsJson.importedGates).toBeGreaterThanOrEqual(1);

    // 3. convert multi-FCS .acs -> .acs preserves ALL FCS files & gates
    const acsOut = path.join(tmp, 'roundtrip.acs');
    const convAcsRes = await captureCli(['convert', acsIn, '--to', 'acs', '--out', acsOut, '--json']);
    expect(convAcsRes.code).toBe(EXIT_OK);
    const rtAcs = parseAcs(fs.readFileSync(acsOut));
    expect(listAcsFcsKeys(rtAcs).length).toBe(2);
    expect(Object.keys(rtAcs.files).some((k) => k.endsWith('.wsp'))).toBe(true);

    // 4. convert --workspace resolves Comp- prefixed channel names
    const fcsPath = path.join(tmp, 'donor1.fcs');
    fs.writeFileSync(fcsPath, pbmc.files['PBMC_Healthy_Donor1.fcs']);
    const rawDs = parseFcs(pbmc.files['PBMC_Healthy_Donor1.fcs']);
    const spill = rawDs.spillover!;
    const prefixedComp = buildCompensationMatrix(
      {
        ...spill,
        channels: spill.channels.map((ch) => `Comp-${ch}`),
      },
      'prefixed_comp',
      'Prefixed Comp',
    );
    const prefWs = createEmptyWorkspace('Prefixed Comp WS');
    prefWs.compensationMatrices = [prefixedComp];
    const prefWsPath = path.join(tmp, 'prefixed.flowcyto.json');
    fs.writeFileSync(prefWsPath, serializeWorkspaceJson(prefWs), 'utf8');

    const csvComp = (await captureCli(['convert', fcsPath, '--workspace', prefWsPath, '--to', 'csv', '--max-events', '10'])).stdout;
    const csvRaw = (await captureCli(['convert', fcsPath, '--workspace', prefWsPath, '--raw', '--to', 'csv', '--max-events', '10'])).stdout;
    expect(csvComp).not.toBe(csvRaw);
  });

  it('disambiguates Unicode dirs in apply-template, scans nested dirs recursively, and inspects LMD extraDatasets', async () => {
    const tmp = makeTmp('flowcyto-cli-stress-batch-');
    dirs.push(tmp);
    const pbmc = generatePbmcStarterBundle(400);

    // Unicode nested duplicate basenames: run_α vs run_β
    const dirA = path.join(tmp, 'batch', 'plate 1', 'run_α');
    const dirB = path.join(tmp, 'batch', 'plate 2', 'run_β');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    const fA = path.join(dirA, 'duplicate.fcs');
    const fB = path.join(dirB, 'duplicate.fcs');
    fs.writeFileSync(fA, pbmc.files['PBMC_Healthy_Donor1.fcs']);
    fs.writeFileSync(fB, pbmc.files['PBMC_Stimulated_Donor1.fcs']);

    // apply-template writes 2 distinct .stats.csv files (no silent overwrite!)
    const outDir = path.join(tmp, 'tmpl_out');
    const tmplRes = await captureCli([
      'apply-template',
      fA,
      fB,
      '--template',
      'pbmc-10color-standard',
      '--out',
      outDir,
      '--json',
    ]);
    expect(tmplRes.code).toBe(EXIT_OK);
    const csvFiles = fs.readdirSync(outDir).filter((f) => f.endsWith('.stats.csv'));
    expect(csvFiles).toHaveLength(2);

    // Recursive directory scan finds both nested files in inspect & qc
    const inspDir = JSON.parse((await captureCli(['inspect', path.join(tmp, 'batch'), '--json'])).stdout);
    expect(inspDir.files).toHaveLength(2);

    const qcDir = await captureCli(['qc', path.join(tmp, 'batch'), '--min-good', '0.5', '--json']);
    expect(qcDir.code).toBe(EXIT_OK);
    expect(JSON.parse(qcDir.stdout).results).toHaveLength(2);

    // LMD inspect includes extraDatasets summary and --textconv strips volatile file path
    const ds1 = parseFcs(pbmc.files['PBMC_Healthy_Donor1.fcs']);
    const ds2 = parseFcs(pbmc.files['PBMC_Stimulated_Donor1.fcs']);
    const lmdPath = path.join(tmp, 'dual.lmd');
    fs.writeFileSync(lmdPath, writeLmd([ds1, ds2]));

    const lmdInsp = JSON.parse((await captureCli(['inspect', lmdPath, '--json'])).stdout);
    expect(lmdInsp.extraDatasets).toBeDefined();
    expect(lmdInsp.extraDatasets.length).toBeGreaterThanOrEqual(1);

    const textconvInsp = JSON.parse((await captureCli(['inspect', lmdPath, '--json', '--textconv'])).stdout);
    expect(textconvInsp.file).toBeUndefined();
  });

  it('aligns multi-file stats CSV schema with 1-file CSV, disambiguates duplicate $FIL, escapes formulas, and supports --exclude-qc', async () => {
    const tmp = makeTmp('flowcyto-cli-stress-stats-');
    dirs.push(tmp);
    const pbmc = generatePbmcStarterBundle(600);
    const ds1 = parseFcs(pbmc.files['PBMC_Healthy_Donor1.fcs']);
    const ds2 = parseFcs(pbmc.files['PBMC_Stimulated_Donor1.fcs']);
    // Both files share identical $FIL = "Untitled.fcs"
    ds1.keywords.$FIL = 'Untitled.fcs';
    ds2.keywords.$FIL = 'Untitled.fcs';
    const f1 = path.join(tmp, 'donor_E01.fcs');
    const f2 = path.join(tmp, 'donor_E03.fcs');
    fs.writeFileSync(f1, writeFcs(ds1, { version: 'FCS3.1' }));
    fs.writeFileSync(f2, writeFcs(ds2, { version: 'FCS3.1' }));

    const ws = createEmptyWorkspace('Formula & Schema WS');
    ws.gates = [
      {
        id: 'g_formula',
        name: '=HYPERLINK("http://evil")',
        parentId: null,
        type: 'range',
        xChannel: 'FSC-A',
        min: 0.1,
        max: 0.9,
        coordinateSpace: 'display',
      },
    ];
    const wsPath = path.join(tmp, 'ws.flowcyto.json');
    fs.writeFileSync(wsPath, serializeWorkspaceJson(ws), 'utf8');

    const csv1 = (await captureCli(['stats', f1, '--workspace', wsPath, '--format', 'csv'])).stdout;
    const csv2 = (await captureCli(['stats', f1, f2, '--workspace', wsPath, '--format', 'csv'])).stdout;

    const header1 = csv1.trim().split('\n')[0];
    const header2 = csv2.trim().split('\n')[0];
    expect(header2).toBe(header1);
    expect(csv2).not.toMatch(/(?:^|,)\s*NaN\s*(?:,|$)/m);
    expect(csv2).toContain("'=HYPERLINK");
    // Disambiguated sample labels (not duplicate "Untitled.fcs")
    expect(csv2).toContain('donor_E01.fcs');
    expect(csv2).toContain('donor_E03.fcs');

    // --exclude-qc matches verify --exclude-qc
    const stQc = JSON.parse((await captureCli(['stats', f1, '--workspace', wsPath, '--exclude-qc', '--json'])).stdout);
    const verQc = JSON.parse((await captureCli(['verify', f1, '--workspace', wsPath, '--exclude-qc', '--json'])).stdout);
    expect(stQc.samples[0].stats[1].count).toBe(verQc.results[0].populations[0].count);
  });

  it('hardens qc --json, compare, diagnose, dimred flags, unmix mixed dirs, bead-assay flags, and git-init', async () => {
    const tmp = makeTmp('flowcyto-cli-stress-misc-');
    dirs.push(tmp);
    const pbmc = generatePbmcStarterBundle(600);
    const fHealthy = path.join(tmp, 'PBMC_Healthy.fcs');
    const fStim = path.join(tmp, 'PBMC_Stimulated.fcs');
    fs.writeFileSync(fHealthy, pbmc.files['PBMC_Healthy_Donor1.fcs']);
    fs.writeFileSync(fStim, pbmc.files['PBMC_Stimulated_Donor1.fcs']);

    // 1. qc --json preserves DetailedQcResult fields and rejects <= 0 flags
    const qcOk = JSON.parse((await captureCli(['qc', fHealthy, '--min-good', '0.5', '--json'])).stdout);
    expect(typeof qcOk.results[0].hasTimeChannel).toBe('boolean');
    expect(typeof qcOk.results[0].flowRateAssessed).toBe('boolean');
    expect(Array.isArray(qcOk.results[0].warnings)).toBe(true);
    await expect(runCli(['qc', fHealthy, '--bins', '0', '--json'])).rejects.toMatchObject({ exitCode: EXIT_USAGE });
    await expect(runCli(['qc', fHealthy, '--flow-z', '0', '--json'])).rejects.toMatchObject({ exitCode: EXIT_USAGE });
    await expect(runCli(['qc', fHealthy, '--signal-z', '-1', '--json'])).rejects.toMatchObject({ exitCode: EXIT_USAGE });

    // 2. compare rejects missing patterns instead of silent 50/50 split, and runs PeacoQC when patterns are provided
    await expect(runCli(['compare', fHealthy, fStim, '--json'])).rejects.toMatchObject({ exitCode: EXIT_USAGE });
    const cmpRes = JSON.parse(
      (await captureCli(['compare', fHealthy, fStim, '--baseline', 'Healthy', '--treatment', 'Stimulated', '--json'])).stdout,
    );
    expect(cmpRes.qcExcluded).toBe(true);

    // 3. analyze & diagnose surface QC in diagnostics
    const anRes = JSON.parse((await captureCli(['analyze', fHealthy, '--min-good', '0.99', '--json'])).stdout);
    expect(anRes.diagnostics.issues.some((i: any) => i.category === 'qc')).toBe(true);

    // 4. dimred wires --resolution, --grid-size, --n-neighbors and validates positive values
    const leidenLow = JSON.parse(
      (await captureCli(['dimred', fHealthy, '--method', 'leiden', '--max-events', '120', '--resolution', '0.1', '--n-neighbors', '8', '--seed', '42', '--json'])).stdout,
    );
    const leidenHigh = JSON.parse(
      (await captureCli(['dimred', fHealthy, '--method', 'leiden', '--max-events', '120', '--resolution', '4.0', '--n-neighbors', '8', '--seed', '42', '--json'])).stdout,
    );
    expect(leidenHigh.clusterCount).toBeGreaterThanOrEqual(leidenLow.clusterCount);
    const fsomRes = JSON.parse(
      (await captureCli(['dimred', fHealthy, '--method', 'flowsom', '--max-events', '120', '--grid-size', '4', '--clusters', '4', '--seed', '42', '--json'])).stdout,
    );
    expect(fsomRes.clusterCount).toBeLessThanOrEqual(4);
    await expect(runCli(['dimred', fHealthy, '--method', 'leiden', '--resolution', '0'])).rejects.toMatchObject({ exitCode: EXIT_USAGE });

    // 5. unmix --json filters out already-unmixed files in mixed raw+unmixed directory
    const aurora = generateSpectralAuroraBundle(300);
    const mixedDir = path.join(tmp, 'mixed_spectral');
    fs.mkdirSync(mixedDir, { recursive: true });
    for (const [fname, bytes] of Object.entries(aurora.files)) {
      fs.writeFileSync(path.join(mixedDir, fname), bytes);
    }
    const rawAuroraSample = parseFcs(aurora.files['Spectral_Aurora_PBMC.fcs']);
    const detectors = rawAuroraSample.channels.filter((c) => !c.isScatterOrTime).map((c) => c.name);
    const singleStains: Record<string, FcsDataset> = {};
    for (const [fname, bytes] of Object.entries(aurora.files)) {
      if (fname.startsWith('Spectral_Ref_')) {
        singleStains[fname.replace(/^Spectral_Ref_/, '').replace(/\.fcs$/i, '')] = parseFcs(bytes);
      }
    }
    const model = extractSpectralSignatures({
      unstained: parseFcs(aurora.files['Spectral_Unstained.fcs']),
      singleStains,
      detectors,
      includeAutofluorescence: true,
      method: 'ols',
    });
    const unmixedDs = unmixSpectral(rawAuroraSample, model).dataset;
    // Drop an unmixed file into the same controls directory!
    fs.writeFileSync(path.join(mixedDir, 'Spectral_Sample_Unmixed.fcs'), writeFcs(unmixedDs, { version: 'FCS3.1' }));
    const unmixRes = await captureCli([
      'unmix',
      path.join(mixedDir, 'Spectral_Aurora_PBMC.fcs'),
      '--controls',
      mixedDir,
      '--method',
      'ols',
      '--json',
    ]);
    expect(unmixRes.code).toBe(EXIT_OK);
    expect(JSON.parse(unmixRes.stdout).endmembers.length).toBeGreaterThanOrEqual(2);

    // 6. bead-assay supports --gate, --workspace, --fsc-channel and surfaces fitQuality & warnings
    const beadFix = generateMultiplexBeadFixture(800);
    const beadPath = path.join(tmp, 'beads.fcs');
    fs.writeFileSync(beadPath, Object.values(beadFix.files)[0]);
    const beadWs = createEmptyWorkspace('Bead WS');
    beadWs.gates = [
      {
        id: 'g_beads',
        name: 'Single Beads',
        parentId: null,
        type: 'range',
        xChannel: 'FSC-A',
        min: 0.05,
        max: 0.95,
        coordinateSpace: 'display',
      },
    ];
    const beadWsPath = path.join(tmp, 'bead_ws.flowcyto.json');
    fs.writeFileSync(beadWsPath, serializeWorkspaceJson(beadWs), 'utf8');
    const beadRes = await captureCli([
      'bead-assay',
      beadPath,
      '--workspace',
      beadWsPath,
      '--gate',
      'g_beads',
      '--fsc-channel',
      'FSC-A',
      '--analyte-count',
      '6',
      '--json',
    ]);
    expect(beadRes.code).toBe(EXIT_OK);
    const beadJson = JSON.parse(beadRes.stdout);
    expect(['good', 'poor', 'invalid']).toContain(beadJson.fitQuality);
    expect(Array.isArray(beadJson.warnings)).toBe(true);

    // 7. git-init registers uppercase *.FCS and *.LMD and --textconv
    const gitRepo = path.join(tmp, 'git_repo');
    fs.mkdirSync(path.join(gitRepo, '.git'), { recursive: true });
    fs.writeFileSync(path.join(gitRepo, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n', 'utf8');
    runGitInit(gitRepo);
    const attrs = fs.readFileSync(path.join(gitRepo, '.gitattributes'), 'utf8');
    expect(attrs).toContain('*.FCS diff=flowcyto-fcs');
    expect(attrs).toContain('*.LMD diff=flowcyto-fcs');
    const gitCfg = fs.readFileSync(path.join(gitRepo, '.git', 'config'), 'utf8');
    expect(gitCfg).toContain('--textconv');
  });

  it('unmix --controls excludes biological tubes in mixed dirs, strips well prefixes, deduplicates Cells/Beads, prefers cell unstained, and keeps --autofluorescence opt-in', async () => {
    const tmp = makeTmp('flowcyto-cli-unmix-controls-');
    const aurora = generateSpectralAuroraBundle(250);
    const mixedDir = path.join(tmp, 'mixed');
    fs.mkdirSync(mixedDir, { recursive: true });

    // Target sample + extra multi-color biological tubes that must NOT be ingested as fluorophores
    const samplePath = path.join(mixedDir, 'PBS_001.fcs');
    fs.writeFileSync(samplePath, aurora.files['Spectral_Aurora_PBMC.fcs']);
    fs.writeFileSync(path.join(mixedDir, 'PBS_002.fcs'), aurora.files['Spectral_Aurora_PBMC.fcs']);
    fs.writeFileSync(path.join(mixedDir, 'PDT_031.fcs'), aurora.files['Spectral_Aurora_PBMC.fcs']);
    fs.writeFileSync(path.join(mixedDir, 'SFV-IFNg_012.fcs'), aurora.files['Spectral_Aurora_PBMC.fcs']);

    // Reference Group controls with plate well prefixes + duplicate (Cells)/(Beads) + both bead & cell unstained
    fs.writeFileSync(path.join(mixedDir, 'Reference Group-A01 Unstained Raw.fcs'), aurora.files['Spectral_Unstained.fcs']);
    fs.writeFileSync(path.join(mixedDir, 'Reference Group-G06 Unstained Cells Raw.fcs'), aurora.files['Spectral_Unstained.fcs']);
    fs.writeFileSync(path.join(mixedDir, 'Reference Group-C10 BV421 (Cells).fcs'), aurora.files['Spectral_Ref_BV421.fcs']);
    fs.writeFileSync(path.join(mixedDir, 'Reference Group-G10 BV421 (Beads).fcs'), aurora.files['Spectral_Ref_BV421.fcs']);
    fs.writeFileSync(path.join(mixedDir, 'Reference Group-D5 FITC (Cells).fcs'), aurora.files['Spectral_Ref_FITC.fcs']);
    fs.writeFileSync(path.join(mixedDir, 'Reference Group-E2 PE (Beads).fcs'), aurora.files['Spectral_Ref_PE.fcs']);
    fs.writeFileSync(path.join(mixedDir, 'Reference Group-F6 APC (Cells).fcs'), aurora.files['Spectral_Ref_APC.fcs']);

    // Default (without --autofluorescence): opt-in AF stays off, well prefixes stripped, duplicates merged, biological tubes excluded!
    const resNoAf = await captureCli(['unmix', samplePath, '--controls', mixedDir, '--method', 'ols', '--json']);
    expect(resNoAf.code).toBe(EXIT_OK);
    const jsonNoAf = JSON.parse(resNoAf.stdout);
    expect(jsonNoAf.endmembers.sort()).toEqual(['APC', 'BV421', 'FITC', 'PE']);

    // With --autofluorescence: adds Autofluorescence cleanly
    const resAf = await captureCli(['unmix', samplePath, '--controls', mixedDir, '--method', 'ols', '--autofluorescence', '--json']);
    expect(resAf.code).toBe(EXIT_OK);
    const jsonAf = JSON.parse(resAf.stdout);
    expect(jsonAf.endmembers.sort()).toEqual(['APC', 'Autofluorescence', 'BV421', 'FITC', 'PE']);
  });
});
