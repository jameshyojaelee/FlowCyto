import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEmptyWorkspace, serializeWorkspaceJson, writeFcs, type FcsDataset } from '@flowcyto/cyto-core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CanvasWsBridge,
  FlowCytoMcpEngine,
  pushWsBridgeEvent,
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
});
