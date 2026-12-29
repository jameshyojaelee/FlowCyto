import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEmptyWorkspace, serializeWorkspaceJson, writeFcs, type FcsDataset } from '@flowcyto/cyto-core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CanvasWsBridge,
  createWsBridgeOrRelay,
  FlowCytoMcpEngine,
  pushWsBridgeEvent,
  validateSafeWorkspaceRoot,
  writeSecretFile0600,
} from '../src/index.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTinyFcsBytes(
  sampleName: string,
  keywords: Record<string, string> = {},
  valA = 1000,
  valB = 2000,
): Uint8Array {
  const ds: FcsDataset = {
    version: 'FCS3.1',
    sampleName,
    modality: 'conventional',
    eventCount: 8,
    channels: [
      {
        index: 1,
        name: 'FSC-A',
        stain: 'FSC-A',
        label: 'FSC-A',
        range: 262144,
        bits: 32,
        amplification: [0, 0],
        gain: 1,
        isScatterOrTime: true,
      },
      {
        index: 2,
        name: 'CD4-PE',
        stain: 'CD4',
        label: 'CD4 (CD4-PE)',
        range: 262144,
        bits: 32,
        amplification: [0, 0],
        gain: 1,
        isScatterOrTime: false,
      },
    ],
    columns: [
      new Float32Array([valA, valA + 10, valA + 20, valA + 30, valA + 40, valA + 50, valA + 60, valA + 70]),
      new Float32Array([valB, valB + 10, valB + 20, valB + 30, valB + 40, valB + 50, valB + 60, valB + 70]),
    ],
    keywords: {
      $FIL: sampleName,
      ...keywords,
    },
  };
  return writeFcs(ds);
}

describe('Loop 7 @flowcyto/mcp-server cohort integrity, closed schemas, & summary_only privacy', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('P0-FC-1: raises default maxCachedDatasets to 256, auto-purges --demo fixtures on real file load, and blocks silent multi-folder/partial-cohort eviction', async () => {
    const tmp = makeTempDir('flowcyto-loop7-cohort-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const defaultEngine = new FlowCytoMcpEngine({
      workspaceRoot: tmp,
      preloadStarterFixture: false,
    });
    expect(defaultEngine.maxCachedDatasets).toBe(256);

    const batchA = path.join(tmp, 'batchA');
    const batchB = path.join(tmp, 'batchB');
    fs.mkdirSync(batchA, { recursive: true });
    fs.mkdirSync(batchB, { recursive: true });
    for (let i = 1; i <= 3; i++) {
      fs.writeFileSync(path.join(batchA, `a_${i}.fcs`), makeTinyFcsBytes(`a_${i}.fcs`));
      fs.writeFileSync(path.join(batchB, `b_${i}.fcs`), makeTinyFcsBytes(`b_${i}.fcs`));
    }

    // 1. --demo starter samples are automatically purged as soon as a real user .fcs file is loaded
    const demoEngine = new FlowCytoMcpEngine({
      workspaceRoot: tmp,
      preloadStarterFixture: true,
    });
    expect(demoEngine.context.datasets.size).toBe(3);

    const loadReal = await demoEngine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'inspect', arguments: { sampleId: 'batchA/a_1.fcs' } },
    });
    expect((loadReal?.result as { isError?: boolean })?.isError).toBe(false);
    expect([...demoEngine.context.datasets.keys()]).toEqual(['a_1.fcs']);

    // 2. Cumulative multi-call load_folder exceeding maxCachedDatasets refuses instead of silently evicting Batch A
    const cappedEngine = new FlowCytoMcpEngine({
      workspaceRoot: tmp,
      preloadStarterFixture: false,
      maxCachedDatasets: 4,
    });
    const rA = await cappedEngine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'load_folder', arguments: { dir: 'batchA' } },
    });
    expect((rA?.result as { isError?: boolean })?.isError).toBe(false);

    const rB = await cappedEngine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'load_folder', arguments: { dir: 'batchB' } },
    });
    const rBRes = rB?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(rBRes.isError).toBe(true);
    expect(rBRes.content[0].text).toMatch(/SAMPLE_CACHE_LIMIT_EXCEEDED/);
    expect([...cappedEngine.context.datasets.keys()].sort()).toEqual([
      'a_1.fcs',
      'a_2.fcs',
      'a_3.fcs',
    ]);

    // 3. 40-sample workspace loads cleanly with zero eviction under default capacity (256)
    const cohort40Dir = path.join(tmp, 'cohort40');
    fs.mkdirSync(cohort40Dir, { recursive: true });
    const ws40 = createEmptyWorkspace('40 Sample Study');
    for (let i = 1; i <= 40; i++) {
      const fname = `donor_${String(i).padStart(2, '0')}.fcs`;
      fs.writeFileSync(path.join(cohort40Dir, fname), makeTinyFcsBytes(fname));
      ws40.samples.push({
        id: fname,
        name: fname,
        filePath: `cohort40/${fname}`,
        groupId: 'all_samples',
        modality: 'conventional',
        eventCount: 8,
      });
    }
    fs.writeFileSync(path.join(tmp, 'cohort40.flowcyto.json'), serializeWorkspaceJson(ws40));

    const load40 = await defaultEngine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'load_workspace', arguments: { filePath: 'cohort40.flowcyto.json' } },
    });
    expect((load40?.result as { isError?: boolean })?.isError).toBe(false);
    expect(defaultEngine.context.datasets.size).toBe(40);

    // 4. When maxCachedDatasets is tiny (e.g. 3) and a 40-sample workspace is loaded,
    // load_workspace emits structured cacheWarning AND pooled analyze_study refuses partial execution!
    const tinyWsEngine = new FlowCytoMcpEngine({
      workspaceRoot: tmp,
      preloadStarterFixture: false,
      maxCachedDatasets: 3,
    });
    const tinyLoad = await tinyWsEngine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'load_workspace', arguments: { filePath: 'cohort40.flowcyto.json' } },
    });
    const tinyStructured = (tinyLoad?.result as { structuredContent: { cacheWarning?: { code?: string } } })
      .structuredContent;
    expect(tinyStructured.cacheWarning?.code).toBe('SAMPLE_CACHE_LIMIT_EXCEEDED');

    const partialCohort = await tinyWsEngine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'analyze_study', arguments: {} },
    });
    const partialRes = partialCohort?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(partialRes.isError).toBe(true);
    expect(partialRes.content[0].text).toMatch(/SAMPLE_CACHE_LIMIT_EXCEEDED/);
  });

  it('P0-FC-3: recursively rejects unknown keys in top-level and nested MCP tool arguments', async () => {
    const tmp = makeTempDir('flowcyto-loop7-closed-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    fs.writeFileSync(path.join(tmp, 's1.fcs'), makeTinyFcsBytes('s1.fcs'));

    const engine = new FlowCytoMcpEngine({ workspaceRoot: tmp, preloadStarterFixture: false });
    await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'inspect', arguments: { sampleId: 's1.fcs' } },
    });

    // Nested typo in inspect.asciiPlot ("widht" instead of "width")
    const badAscii = await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'inspect',
        arguments: {
          sampleId: 's1.fcs',
          asciiPlot: { xChannel: 'FSC-A', widht: 60 },
        },
      },
    });
    const badAsciiRes = badAscii?.result as { isError?: boolean; content?: Array<{ text: string }> } | undefined;
    expect(Boolean(badAscii?.error) || Boolean(badAsciiRes?.isError)).toBe(true);
    const badAsciiMsg = badAscii?.error?.message ?? badAsciiRes?.content?.[0]?.text ?? '';
    expect(badAsciiMsg).toMatch(/widht/);

    // Nested typo in gate.gate
    const badGate = await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'gate',
        arguments: {
          action: 'add',
          gate: {
            id: 'g1',
            name: 'Pos',
            parentId: null,
            type: 'range',
            xChannel: 'CD4-PE',
            min: 0.2,
            max: 0.9,
            hallucinatedParam: true,
          },
        },
      },
    });
    const badGateRes = badGate?.result as { isError?: boolean; content?: Array<{ text: string }> } | undefined;
    expect(Boolean(badGate?.error) || Boolean(badGateRes?.isError)).toBe(true);
    const badGateMsg = badGate?.error?.message ?? badGateRes?.content?.[0]?.text ?? '';
    expect(badGateMsg).toMatch(/hallucinatedParam/);

    // Nested typo in plot.xTransform
    const badTransform = await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'plot',
        arguments: {
          sampleId: 's1.fcs',
          xChannel: 'FSC-A',
          format: 'ascii',
          xTransform: { type: 'arcsinh', cofactor: 5, extraTransformProp: 1 },
        },
      },
    });
    const badTxRes = badTransform?.result as { isError?: boolean; content?: Array<{ text: string }> } | undefined;
    expect(Boolean(badTransform?.error) || Boolean(badTxRes?.isError)).toBe(true);
    const badTxMsg = badTransform?.error?.message ?? badTxRes?.content?.[0]?.text ?? '';
    expect(badTxMsg).toMatch(/extraTransformProp/);
  });

  it('P0-FC2-1: enforces summary_only privacy redaction across inspect, convert(csv), plot(svg), diff(fcs), notion_publish, and resources/read', async () => {
    const tmp = makeTempDir('flowcyto-loop7-privacy-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const phiKeywords = {
      $SRC: 'Jane Doe MRN-445566',
      $SMNO: 'ACC-998877',
      $OP: 'Dr. Alice Operator',
      PATIENT_ID: 'PT-SECRET-007',
      SAMPLE_BARCODE: 'BC-112233',
    };
    const phiDir = path.join(tmp, 'Patient_Jane_Doe_Cohort');
    fs.mkdirSync(phiDir, { recursive: true });
    fs.writeFileSync(path.join(phiDir, 'p1.fcs'), makeTinyFcsBytes('p1.fcs', phiKeywords, 1000, 2000));
    fs.writeFileSync(path.join(phiDir, 'p2.fcs'), makeTinyFcsBytes('p2.fcs', { ...phiKeywords, $OP: 'Dr. Bob' }, 1200, 2500));

    // Default engine runs under privacyTier === 'summary_only'
    const engine = new FlowCytoMcpEngine({ workspaceRoot: tmp, preloadStarterFixture: false });
    engine.context.workspace.description = 'Confidential Jane Doe IRB Trial Notes';

    // 1. inspect redacts $SRC, $SMNO, $OP, PATIENT_ID, SAMPLE_BARCODE
    const insp = await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'inspect', arguments: { sampleId: 'Patient_Jane_Doe_Cohort/p1.fcs' } },
    });
    const inspJson = JSON.stringify(insp?.result);
    expect(inspJson).not.toContain('Jane Doe');
    expect(inspJson).not.toContain('MRN-445566');
    expect(inspJson).not.toContain('ACC-998877');
    expect(inspJson).not.toContain('Dr. Alice Operator');
    expect(inspJson).not.toContain('PT-SECRET-007');
    expect(inspJson).not.toContain('BC-112233');

    // 2. convert(to: 'csv') without outPath withholds inline single-cell event rows under summary_only
    const convCsv = await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'convert', arguments: { sampleId: 'p1.fcs', to: 'csv' } },
    });
    const convStructured = (convCsv?.result as { structuredContent: Record<string, unknown> })
      .structuredContent;
    expect(convStructured.privacyTier).toBe('summary_only');
    expect(convStructured.inlineContentOmitted).toBe(true);
    expect(convStructured.content).toBeUndefined();
    expect(JSON.stringify(convCsv?.result)).not.toContain('1010,2010');

    // 3. plot(format: 'svg') without outPath withholds inline SVG/density raster under summary_only
    const plotSvg = await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'plot', arguments: { sampleId: 'p1.fcs', xChannel: 'FSC-A', format: 'svg' } },
    });
    const plotStructured = (plotSvg?.result as { structuredContent: Record<string, unknown> })
      .structuredContent;
    expect(plotStructured.privacyTier).toBe('summary_only');
    expect(plotStructured.inlineImageOmitted).toBe(true);
    expect(plotStructured.content).toBeUndefined();
    expect(JSON.stringify(plotSvg?.result)).not.toContain('<svg');

    // 4. diff(kind: 'fcs') redacts sensitive keywords before diffing
    const diffFcs = await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'diff',
        arguments: {
          kind: 'fcs',
          leftId: 'p1.fcs',
          rightId: 'Patient_Jane_Doe_Cohort/p2.fcs',
        },
      },
    });
    const diffJson = JSON.stringify(diffFcs?.result);
    expect(diffJson).not.toContain('Dr. Alice Operator');
    expect(diffJson).not.toContain('Dr. Bob');
    expect(diffJson).not.toContain('Jane Doe');

    // 5. notion_publish is blocked under summary_only before touching network
    const notionPub = await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'notion_publish',
        arguments: {
          sampleId: 'p1.fcs',
          parentPageId: '11111111222233334444555566667777',
        },
      },
    });
    const notionPubRes = notionPub?.result as { isError?: boolean; content?: Array<{ text: string }> } | undefined;
    expect(Boolean(notionPub?.error) || Boolean(notionPubRes?.isError)).toBe(true);
    const notionPubMsg = notionPub?.error?.message ?? notionPubRes?.content?.[0]?.text ?? '';
    expect(notionPubMsg).toMatch(/summary_only/);

    // 6. resources/read on flowcyto://workspace/current strips directory path & redacts description under summary_only
    const resRead = await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 6,
      method: 'resources/read',
      params: { uri: 'flowcyto://workspace/current' },
    });
    const resReadText = (resRead?.result as { contents: Array<{ text: string }> }).contents[0].text;
    expect(resReadText).not.toContain('Patient_Jane_Doe_Cohort');
    expect(resReadText).not.toContain('Confidential Jane Doe IRB Trial Notes');
    const wsResourceJson = JSON.parse(resReadText);
    expect(wsResourceJson.samples[0].filePath).toBe('p1.fcs');
    expect(wsResourceJson.description).toBe('[REDACTED_SUMMARY_ONLY]');
  });

  it('P1-FC2-3 & P1-FC2-4: writeSecretFile0600 refuses symlinks with 0600 mode and CanvasWsBridge authenticates tokens cleanly', async () => {
    const tmp = makeTempDir('flowcyto-loop7-sec-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const secretPath = path.join(tmp, 'private', 'bridge.token');
    writeSecretFile0600(secretPath, 'top-secret-token');
    expect(fs.readFileSync(secretPath, 'utf8').trim()).toBe('top-secret-token');
    if (process.platform !== 'win32') {
      expect(fs.statSync(secretPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(secretPath)).mode & 0o777).toBe(0o700);

      const victim = path.join(tmp, 'victim.txt');
      fs.writeFileSync(victim, 'KEEP_ME');
      const linkPath = path.join(tmp, 'symlink.token');
      fs.symlinkSync(victim, linkPath);
      expect(() => writeSecretFile0600(linkPath, 'OVERWRITE')).toThrow(/symlink/i);
      expect(fs.readFileSync(victim, 'utf8')).toBe('KEEP_ME');
    }

    const bridge = new CanvasWsBridge({ port: 0 });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());

    const delivered = await pushWsBridgeEvent(
      { type: 'ping' },
      { host: '127.0.0.1', port, token: bridge.token },
    );
    expect(delivered.ok).toBe(true);
  });

  it('R12-P0-1 & R12-P0-2: blocks single-cell reconstruction, suppresses count<5 MFIs, caps inline anndata > 2MiB, and redacts $SMNO/donors/paths under summary_only', async () => {
    const tmp = makeTempDir('flowcyto-r12-privacy-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // Build an FCS file with missing $FIL so parseFcs falls back to $SMNO
    const baseBytes = makeTinyFcsBytes(
      'placeholder.fcs',
      { $SMNO: 'MRN-998877-JANE-DOE', $PATID: 'PAT-998877' },
      1000,
      2000,
    );
    const patchedLatin1 = Buffer.from(baseBytes)
      .toString('latin1')
      .replace('$FIL|placeholder.fcs|', '$COM|clinical_note|');
    fs.writeFileSync(path.join(tmp, 'tube01.fcs'), Buffer.from(patchedLatin1, 'latin1'));
    fs.writeFileSync(path.join(tmp, 'tube02.fcs'), Buffer.from(patchedLatin1, 'latin1'));

    const ws = createEmptyWorkspace('IRB Cohort');
    ws.description = 'CONFIDENTIAL IRB-2026-8841';
    ws.samples = [
      { id: 'tube01.fcs', name: 'tube01.fcs', filePath: 'subdir_patient_doe/tube01.fcs', groupId: 'all_samples', modality: 'conventional' },
      { id: 'tube02.fcs', name: 'tube02.fcs', filePath: 'subdir_patient_roe/tube02.fcs', groupId: 'all_samples', modality: 'conventional' },
    ];
    ws.gates = [
      { id: 'single_cell', name: 'Single Cell', parentId: null, type: 'range', xChannel: 'FSC-A', min: 1009, max: 1011, coordinateSpace: 'raw' },
    ];
    ws.sampleMetadata = [
      { sampleId: 'tube01.fcs', sampleName: 'tube01.fcs', condition: 'Control', donor: 'PATIENT_SSN_001' },
      { sampleId: 'tube02.fcs', sampleName: 'tube02.fcs', condition: 'Treated', donor: 'PATIENT_SSN_002' },
    ];
    fs.writeFileSync(path.join(tmp, 'study.flowcyto.json'), serializeWorkspaceJson(ws));

    const engine = new FlowCytoMcpEngine({ workspaceRoot: tmp, preloadStarterFixture: false });

    // 1. inspect redacts $SMNO fallback in sampleName
    const insp = await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'inspect', arguments: { filePath: 'tube01.fcs', includeKeywords: true } },
    });
    expect(JSON.stringify(insp)).not.toContain('MRN-998877');

    // 2. load_workspace redacts description, filePath dirs, and donor IDs
    const loaded = await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'load_workspace', arguments: { filePath: 'study.flowcyto.json' } },
    });
    const loadedDump = JSON.stringify(loaded);
    expect(loadedDump).not.toContain('CONFIDENTIAL IRB');
    expect(loadedDump).not.toContain('subdir_patient_doe');
    expect(loadedDump).not.toContain('PATIENT_SSN_001');

    await engine.handleRequestAsync({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'inspect', arguments: { filePath: 'tube01.fcs' } } });
    await engine.handleRequestAsync({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'inspect', arguments: { filePath: 'tube02.fcs' } } });

    // 3. cohort_highdim(includeEventData: true) is blocked under summary_only
    const hdBlocked = await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'cohort_highdim',
        arguments: { sampleIds: ['tube01.fcs'], embeddingMethod: 'pca', metaClusters: 2, gridSize: 2, includeEventData: true },
      },
    });
    expect(hdBlocked?.error?.code).toBe(-32003);

    // 4. stats suppresses raw channel MFIs for count < 5 populations (k-anonymity)
    const st = await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'stats', arguments: { sampleId: 'tube01.fcs' } },
    });
    const probe = (st?.result as any).structuredContent.stats.find((r: any) => r.gateId === 'single_cell');
    expect(probe.count).toBe(1);
    expect(probe.kAnonymitySuppressed).toBe(true);
    expect(probe.channels['FSC-A'].mean).toBeNull();
    expect(probe.channels['CD4-PE'].median).toBeNull();

    // 5. cohort_stats & stats(osi-handoff-v2) pseudonymize donors cleanly under summary_only
    const cs = await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'cohort_stats', arguments: { design: 'two-group-unpaired' } },
    });
    const osi = await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'stats', arguments: { sampleIds: ['tube01.fcs', 'tube02.fcs'], format: 'osi-handoff-v2' } },
    });
    expect(JSON.stringify({ cs, osi })).not.toContain('PATIENT_SSN');
    expect((cs?.result as any).structuredContent.samples.map((s: any) => s.donor)).toEqual(['Donor_1', 'Donor_2']);
    expect((osi?.result as any).structuredContent.table.design.samples.map((s: any) => s.unitId)).toEqual(['Donor_1', 'Donor_2']);

    // 6. convert(to: 'anndata') enforces 2 MiB inline cap under open_local_default
    const bigN = 45000;
    const bigDs: FcsDataset = {
      version: 'FCS3.1',
      sampleName: 'Big45k.fcs',
      modality: 'conventional',
      eventCount: bigN,
      channels: ['FSC-A', 'SSC-A', 'FL1-A', 'FL2-A', 'FL3-A', 'FL4-A'].map((name, i) => ({
        index: i + 1,
        name,
        stain: name,
        label: name,
        range: 262144,
        bits: 32,
        amplification: [0, 0],
        gain: 1,
        isScatterOrTime: i < 2,
      })),
      columns: Array.from({ length: 6 }, (_, c) =>
        Float32Array.from({ length: bigN }, (_, i) => (i + 1) * 1.123456 + c * 100),
      ),
      keywords: { $FIL: 'Big45k.fcs' },
    };
    fs.writeFileSync(path.join(tmp, 'Big45k.fcs'), writeFcs(bigDs));
    const openEngine = new FlowCytoMcpEngine({ workspaceRoot: tmp, privacyTier: 'open_local_default' });
    const annRes = await openEngine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'convert', arguments: { filePath: 'Big45k.fcs', to: 'anndata' } },
    });
    expect((annRes?.result as any).isError).toBe(true);
    expect((annRes?.result as any).content[0].text).toMatch(/exceeds 2097152 byte cap/);
  });

  it('R12-P1-1, R12-P1-2, R12-P1-4, R12-P1-8: validates workspaceRoot, preserves existing dir perms, discovers .flowcyto-ws.token, blocks batch_normalize eviction, and forwards diagnose_panel thresholds', async () => {
    const tmp = makeTempDir('flowcyto-r12-p1-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // 1. Forbidden workspace roots rejected by default
    expect(() => validateSafeWorkspaceRoot('/')).toThrow(/FORBIDDEN_WORKSPACE_ROOT/);
    expect(() => validateSafeWorkspaceRoot(os.homedir())).toThrow(/FORBIDDEN_WORKSPACE_ROOT/);
    expect(() => new FlowCytoMcpEngine({ workspaceRoot: os.homedir() })).toThrow(/FORBIDDEN_WORKSPACE_ROOT/);

    // 2. writeSecretFile0600 does NOT chmod pre-existing workspaceRoot (0755 preserved), and pushWsBridgeEvent/relay read .flowcyto-ws.token
    if (process.platform !== 'win32') fs.chmodSync(tmp, 0o755);
    const modeBefore = fs.statSync(tmp).mode & 0o777;
    const tokenFile = path.join(tmp, '.flowcyto-ws.token');
    const bridge = new CanvasWsBridge({ host: '127.0.0.1', port: 0, tokenFile });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());
    if (process.platform !== 'win32') {
      expect(fs.statSync(tmp).mode & 0o777).toBe(modeBefore);
    }
    const pushRes = await pushWsBridgeEvent({ type: 'ping' }, { host: '127.0.0.1', port, tokenFile });
    expect(pushRes.ok).toBe(true);
    const relayRes = await createWsBridgeOrRelay({ host: '127.0.0.1', port, tokenFile });
    expect(relayRes.mode).toBe('client');

    // 3. R12-P1-2: batch_normalize(inPlace: false) refuses exceeding maxCachedDatasets instead of evicting pinned originals
    for (const [name, shift] of [['A1.fcs', 0], ['A2.fcs', 500], ['S1.fcs', 0], ['S2.fcs', 500]] as const) {
      fs.writeFileSync(path.join(tmp, name), makeTinyFcsBytes(name, {}, 1000 + shift, 2000 + shift));
    }
    const bnEngine = new FlowCytoMcpEngine({ workspaceRoot: tmp, maxCachedDatasets: 4 });
    await bnEngine.handleRequestAsync({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'load_folder', arguments: { dir: '.', recursive: false } } });
    bnEngine.context.workspace.sampleMetadata = [
      { sampleId: 'A1.fcs', sampleName: 'A1.fcs', condition: 'Anchor', batch: 'B1' },
      { sampleId: 'A2.fcs', sampleName: 'A2.fcs', condition: 'Anchor', batch: 'B2' },
      { sampleId: 'S1.fcs', sampleName: 'S1.fcs', condition: 'Ctrl', batch: 'B1' },
      { sampleId: 'S2.fcs', sampleName: 'S2.fcs', condition: 'Stim', batch: 'B2' },
    ];
    const bnResp = await bnEngine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'batch_normalize',
        arguments: {
          anchorBatchMap: { B1: 'A1.fcs', B2: 'A2.fcs' },
          sampleIds: ['A1.fcs', 'A2.fcs', 'S1.fcs', 'S2.fcs'],
          numClusters: 2,
        },
      },
    });
    expect((bnResp?.result as any).isError).toBe(true);
    expect((bnResp?.result as any).content[0].text).toMatch(/SAMPLE_CACHE_LIMIT_EXCEEDED/);
    expect(bnEngine.context.datasets.size).toBe(4);

    // 4. R12-P1-4 & R12-P1-8: diagnose_panel validates & forwards marginWarnFraction and detects hyphenated FMO_PD-1.fcs
    const marginCol = new Float32Array(100).fill(5000);
    marginCol[0] = 262144;
    marginCol[1] = 262144;
    const pd1Ds: FcsDataset = {
      version: 'FCS3.1',
      sampleName: 'T_Exhaustion.fcs',
      modality: 'conventional',
      eventCount: 100,
      channels: [
        { index: 1, name: 'FSC-A', stain: 'FSC-A', label: 'FSC-A', range: 262144, bits: 32, amplification: [0, 0], gain: 1, isScatterOrTime: true },
        { index: 2, name: 'PE-Cy7-A', stain: 'PD-1', label: 'PD-1 (PE-Cy7-A)', range: 262144, bits: 32, amplification: [0, 0], gain: 1, isScatterOrTime: false },
      ],
      columns: [new Float32Array(100).fill(80000), marginCol],
      keywords: { $FIL: 'T_Exhaustion.fcs' },
    };
    const fmoPd1: FcsDataset = {
      ...pd1Ds,
      sampleName: 'FMO_PD-1.fcs',
      columns: [new Float32Array(100).fill(80000), new Float32Array(100).fill(50)],
      keywords: { $FIL: 'FMO_PD-1.fcs' },
    };
    const diagEngine = new FlowCytoMcpEngine({ workspaceRoot: tmp });
    diagEngine.context.datasets.set('T_Exhaustion.fcs', pd1Ds);
    diagEngine.context.datasets.set('FMO_PD-1.fcs', fmoPd1);
    diagEngine.context.activeSampleId = 'T_Exhaustion.fcs';
    const dOk = await diagEngine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'diagnose_panel', arguments: { sampleId: 'T_Exhaustion.fcs', marginWarnFraction: 0.01 } },
    });
    const dIssues = (dOk?.result as any).structuredContent.issues as Array<{ category: string; message: string }>;
    expect(dIssues.some((i) => i.category === 'margins')).toBe(true);
    expect(dIssues.some((i) => i.category === 'controls' && /PD-1/i.test(i.message))).toBe(false);

    const dInvalid = await diagEngine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'diagnose_panel', arguments: { sampleId: 'T_Exhaustion.fcs', marginWarnFraction: -99 } },
    });
    expect((dInvalid?.result as any).isError).toBe(true);
  });
});
