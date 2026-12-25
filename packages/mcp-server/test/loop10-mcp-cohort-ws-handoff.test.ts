import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  validateOsiHandoffV2Envelope,
  writeFcs,
  type FcsDataset,
} from '@flowcyto/cyto-core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CanvasWsBridge,
  createWsBridgeOrRelay,
  FlowCytoMcpEngine,
  readTrustedWsBridgeRuntime,
  type WsBridgeMessage,
} from '../src/index.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSampleFcsBytes(sampleName: string, fl1Base = 1000, fl2Base = 2000): Uint8Array {
  const ds: FcsDataset = {
    version: 'FCS3.1',
    sampleName,
    modality: 'conventional',
    eventCount: 40,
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
        name: 'SSC-A',
        stain: 'SSC-A',
        label: 'SSC-A',
        range: 262144,
        bits: 32,
        amplification: [0, 0],
        gain: 1,
        isScatterOrTime: true,
      },
      {
        index: 3,
        name: 'FITC-A',
        stain: 'CD3',
        label: 'CD3 (FITC-A)',
        range: 262144,
        bits: 32,
        amplification: [0, 0],
        gain: 1,
        isScatterOrTime: false,
      },
      {
        index: 4,
        name: 'PE-A',
        stain: 'CD4',
        label: 'CD4 (PE-A)',
        range: 262144,
        bits: 32,
        amplification: [0, 0],
        gain: 1,
        isScatterOrTime: false,
      },
    ],
    columns: [
      Float32Array.from({ length: 40 }, (_, i) => 60000 + i * 500),
      Float32Array.from({ length: 40 }, (_, i) => 30000 + i * 300),
      Float32Array.from({ length: 40 }, (_, i) => (i < 20 ? 80 + i : fl1Base + i * 40)),
      Float32Array.from({ length: 40 }, (_, i) => (i < 20 ? 70 + i : fl2Base + i * 30)),
    ],
    keywords: { $FIL: sampleName },
  };
  return writeFcs(ds);
}

describe('Loop 10 @flowcyto/mcp-server cohort LRU pinning, WS runtime auth, & SVG handoff', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('P0-FC-1 & P1-FC-2: evicts transient unpinned datasets before pinned cohort samples and fails closed if any pinned cohort sample is evicted', async () => {
    const tmp = makeTempDir('flowcyto-loop10-lru-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const cohortDir = path.join(tmp, 'cohort');
    const ctrlsDir = path.join(tmp, 'controls');
    fs.mkdirSync(cohortDir, { recursive: true });
    fs.mkdirSync(ctrlsDir, { recursive: true });

    for (const name of ['Healthy_1.fcs', 'Healthy_2.fcs', 'Stim_1.fcs']) {
      fs.writeFileSync(path.join(cohortDir, name), makeSampleFcsBytes(name));
    }
    fs.writeFileSync(path.join(ctrlsDir, 'fmo_a.fcs'), makeSampleFcsBytes('FMO_CD3.fcs'));
    fs.writeFileSync(path.join(ctrlsDir, 'fmo_b.fcs'), makeSampleFcsBytes('FMO_CD4.fcs'));

    // Case A: maxCachedDatasets = 4, 3 pinned cohort samples + 2 transient FMO inspections.
    // Unpinned fmo_a.fcs MUST be evicted first so all 3 pinned cohort samples stay intact!
    const engineKeepCohort = new FlowCytoMcpEngine({
      workspaceRoot: tmp,
      preloadStarterFixture: false,
      maxCachedDatasets: 4,
    });
    const loaded3 = await engineKeepCohort.handleRequestAsync({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'load_folder', arguments: { dir: 'cohort' } },
    });
    expect((loaded3?.result as { isError?: boolean })?.isError).toBe(false);

    await engineKeepCohort.handleRequestAsync({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'inspect', arguments: { filePath: 'controls/fmo_a.fcs' } },
    });
    await engineKeepCohort.handleRequestAsync({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'inspect', arguments: { filePath: 'controls/fmo_b.fcs' } },
    });

    expect(engineKeepCohort.context.datasets.has('Healthy_1.fcs')).toBe(true);
    expect(engineKeepCohort.context.datasets.has('Healthy_2.fcs')).toBe(true);
    expect(engineKeepCohort.context.datasets.has('Stim_1.fcs')).toBe(true);
    expect(engineKeepCohort.context.datasets.has('fmo_a.fcs')).toBe(false);

    const studyOk = await engineKeepCohort.handleRequestAsync({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'analyze_study', arguments: {} },
    });
    expect((studyOk?.result as { isError?: boolean })?.isError).toBe(false);

    // Case B: Exact P0-FC-1 repro — maxCachedDatasets = 3, 3 pinned cohort samples fill cache completely,
    // then transient inspect('controls/fmo_a.fcs') forces eviction of 1 pinned sample.
    // Subsequent implicit cohort tools (analyze_study, cohort_highdim, stats osi-handoff-v2, notion_export) MUST fail closed!
    const engineFullCohort = new FlowCytoMcpEngine({
      workspaceRoot: tmp,
      preloadStarterFixture: false,
      maxCachedDatasets: 3,
    });
    await engineFullCohort.handleRequestAsync({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'load_folder', arguments: { dir: 'cohort' } },
    });
    await engineFullCohort.handleRequestAsync({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'inspect', arguments: { filePath: 'controls/fmo_a.fcs' } },
    });

    for (const [reqId, tool, toolArgs] of [
      [12, 'analyze_study', {}],
      [13, 'cohort_highdim', {}],
      [14, 'stats', { format: 'osi-handoff-v2' }],
      [15, 'notion_export', {}],
      [16, 'apply_template', { templateId: 'human-tcell-basic' }],
    ] as const) {
      const resp = await engineFullCohort.handleRequestAsync({
        jsonrpc: '2.0',
        id: reqId,
        method: 'tools/call',
        params: { name: tool, arguments: toolArgs },
      });
      const r = resp?.result as { isError?: boolean; content: Array<{ text: string }> };
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/SAMPLE_CACHE_LIMIT_EXCEEDED/);
    }

    // Single-sample notion_export with includeComparison: false is still permitted!
    const singleNotion = await engineFullCohort.handleRequestAsync({
      jsonrpc: '2.0',
      id: 17,
      method: 'tools/call',
      params: {
        name: 'notion_export',
        arguments: { sampleId: 'Healthy_2.fcs', includeComparison: false },
      },
    });
    expect((singleNotion?.result as { isError?: boolean })?.isError).toBe(false);

    // Preflight singleStainMap + unstainedId exceeding maxCachedDatasets fails closed before mutating cache
    const compCap = await engineFullCohort.handleRequestAsync({
      jsonrpc: '2.0',
      id: 18,
      method: 'tools/call',
      params: {
        name: 'compensate',
        arguments: {
          sampleId: 'cohort/Healthy_1.fcs',
          unstainedId: 'controls/fmo_a.fcs',
          singleStainMap: {
            'FITC-A': 'cohort/Healthy_2.fcs',
            'PE-A': 'cohort/Stim_1.fcs',
          },
        },
      },
    });
    const compRes = compCap?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(compRes.isError).toBe(true);
    expect(compRes.content[0].text).toMatch(/SAMPLE_CACHE_LIMIT_EXCEEDED/);
  });

  it('Gate B #132 regression: protects current tool working set against mid-call self-eviction when pinned cohort samples occupy maxCachedDatasets - 1', async () => {
    const tmp = makeTempDir('flowcyto-loop10-working-set-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const cohortDir = path.join(tmp, 'cohort');
    fs.mkdirSync(cohortDir, { recursive: true });
    for (const [idx, name] of ['cohort1.fcs', 'cohort2.fcs', 'cohort3.fcs'].entries()) {
      fs.writeFileSync(path.join(cohortDir, name), makeSampleFcsBytes(name, 1200 + idx * 100, 2200 + idx * 100));
    }
    // Single-stain controls with clean positive peaks on FITC-A vs PE-A
    fs.writeFileSync(path.join(tmp, 'ctrl_fl1.fcs'), makeSampleFcsBytes('ctrl_fl1.fcs', 18000, 90));
    fs.writeFileSync(path.join(tmp, 'ctrl_fl2.fcs'), makeSampleFcsBytes('ctrl_fl2.fcs', 90, 19000));
    // External cohort files for explicit compare_samples / cohort_stats calls
    fs.writeFileSync(path.join(tmp, 'extra1.fcs'), makeSampleFcsBytes('Healthy_Extra1.fcs', 1000, 2000));
    fs.writeFileSync(path.join(tmp, 'extra2.fcs'), makeSampleFcsBytes('Healthy_Extra2.fcs', 1100, 2100));
    fs.writeFileSync(path.join(tmp, 'extra3.fcs'), makeSampleFcsBytes('Stim_Extra3.fcs', 6000, 8000));
    fs.writeFileSync(path.join(tmp, 'extra4.fcs'), makeSampleFcsBytes('Stim_Extra4.fcs', 6200, 8200));

    // 1. Repro #1: maxCachedDatasets = 4, 3 pinned cohort samples + compensate(sampleId, 2 singleStainMap controls) -> 3 <= 4 MUST succeed!
    const compEngine = new FlowCytoMcpEngine({
      workspaceRoot: tmp,
      preloadStarterFixture: false,
      maxCachedDatasets: 4,
    });
    const rLoad1 = await compEngine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'load_folder', arguments: { dir: 'cohort' } },
    });
    expect((rLoad1?.result as { isError?: boolean })?.isError).toBe(false);

    const rComp = await compEngine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'compensate',
        arguments: {
          sampleId: 'cohort/cohort1.fcs',
          singleStainMap: {
            'FITC-A': 'ctrl_fl1.fcs',
            'PE-A': 'ctrl_fl2.fcs',
          },
        },
      },
    });
    const compResult = rComp?.result as {
      isError?: boolean;
      content: Array<{ text: string }>;
      structuredContent?: { outputSampleId?: string; channels?: string[] };
    };
    expect(compResult.isError).toBe(false);
    expect(compResult.structuredContent?.channels).toEqual(['FITC-A', 'PE-A']);

    // 2. Repro #2 & #3: maxCachedDatasets = 4, 3 pinned cohort samples + explicit compare_samples (4 <= 4) and cohort_stats (4 <= 4) MUST succeed!
    const explicitCohortEngine = new FlowCytoMcpEngine({
      workspaceRoot: tmp,
      preloadStarterFixture: false,
      maxCachedDatasets: 4,
    });
    await explicitCohortEngine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'load_folder', arguments: { dir: 'cohort' } },
    });
    await explicitCohortEngine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'gate',
        arguments: {
          sampleId: 'cohort1.fcs',
          action: 'add',
          gate: {
            id: 'cd3_pos',
            name: 'CD3+',
            parentId: null,
            type: 'range',
            xChannel: 'FITC-A',
            min: 0.3,
            max: 0.99,
          },
        },
      },
    });

    const rCompare = await explicitCohortEngine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'compare_samples',
        arguments: {
          baselineIds: ['extra1.fcs', 'extra2.fcs'],
          treatmentIds: ['extra3.fcs'],
        },
      },
    });
    const compareRes = rCompare?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(compareRes.isError).toBe(false);

    const rCohortStats = await explicitCohortEngine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: {
        name: 'cohort_stats',
        arguments: {
          sampleIds: ['extra1.fcs', 'extra2.fcs', 'extra3.fcs', 'extra4.fcs'],
          design: 'two-group-unpaired',
          designSource: 'user_confirmed',
          metadata: [
            { sampleId: 'extra1.fcs', condition: 'Healthy' },
            { sampleId: 'extra2.fcs', condition: 'Healthy' },
            { sampleId: 'extra3.fcs', condition: 'Stim' },
            { sampleId: 'extra4.fcs', condition: 'Stim' },
          ],
        },
      },
    });
    const cohortStatsRes = rCohortStats?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(cohortStatsRes.isError).toBe(false);

    // Because pinned cohort1..3 were evicted to make room for explicit extra1..4, subsequent IMPLICIT analyze_study({}) still fails closed!
    const rImplicitAfter = await explicitCohortEngine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: { name: 'analyze_study', arguments: {} },
    });
    const implicitRes = rImplicitAfter?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(implicitRes.isError).toBe(true);
    expect(implicitRes.content[0].text).toMatch(/SAMPLE_CACHE_LIMIT_EXCEEDED/);
  });

  it('P1-FC-3: discovers owner-only 0600 ws-bridge.json for Desktop WS relay and rejects insecure/symlinked/stale runtime files', async () => {
    const tmp = makeTempDir('flowcyto-loop10-wsrt-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const received: WsBridgeMessage[] = [];
    const desktopBridge = new CanvasWsBridge({
      host: '127.0.0.1',
      port: 0,
      onMessage: (msg) => received.push(msg),
    });
    const boundPort = await desktopBridge.start();
    cleanups.push(() => desktopBridge.stop());

    const flowcytoDir = path.join(tmp, '.flowcyto');
    fs.mkdirSync(flowcytoDir, { mode: 0o700 });
    if (process.platform !== 'win32') fs.chmodSync(flowcytoDir, 0o700);
    const runtimePath = path.join(flowcytoDir, 'ws-bridge.json');

    const runtimeJson = JSON.stringify({
      version: 1,
      app: 'flowcyto',
      host: '127.0.0.1',
      port: boundPort,
      wsUrl: `ws://127.0.0.1:${boundPort}`,
      token: desktopBridge.token,
      pid: process.pid,
    });
    fs.writeFileSync(runtimePath, runtimeJson, { mode: 0o600 });
    if (process.platform !== 'win32') fs.chmodSync(runtimePath, 0o600);

    // 1. Valid 0600 runtime file is trusted and enables external MCP client relay without FLOWCYTO_WS_TOKEN
    const trusted = readTrustedWsBridgeRuntime({ runtimePath, expectedPort: boundPort });
    expect(trusted?.token).toBe(desktopBridge.token);

    const relayInfo = await createWsBridgeOrRelay({
      host: '127.0.0.1',
      port: boundPort,
      runtimePath,
    });
    expect(relayInfo.mode).toBe('client');
    relayInfo.bridge.broadcast({
      type: 'plot:focus',
      payload: { xChannel: 'FITC-A' },
    });
    await relayInfo.bridge.flush?.();
    expect(received.some((m) => m.type === 'plot:focus')).toBe(true);

    // 2. World-readable 0644 file MUST be rejected on Unix
    if (process.platform !== 'win32') {
      fs.chmodSync(runtimePath, 0o644);
      expect(readTrustedWsBridgeRuntime({ runtimePath, expectedPort: boundPort })).toBeNull();
      fs.chmodSync(runtimePath, 0o600);

      // 3. Symlinked runtime file MUST be rejected
      const symPath = path.join(flowcytoDir, 'symlink-ws.json');
      fs.symlinkSync(runtimePath, symPath);
      expect(readTrustedWsBridgeRuntime({ runtimePath: symPath, expectedPort: boundPort })).toBeNull();
    }

    // 4. Stale dead PID MUST be rejected
    fs.writeFileSync(
      runtimePath,
      JSON.stringify({
        version: 1,
        host: '127.0.0.1',
        port: boundPort,
        wsUrl: `ws://127.0.0.1:${boundPort}`,
        token: desktopBridge.token,
        pid: 999_999_991,
      }),
      { mode: 0o600 },
    );
    if (process.platform !== 'win32') fs.chmodSync(runtimePath, 0o600);
    expect(readTrustedWsBridgeRuntime({ runtimePath, expectedPort: boundPort })).toBeNull();
  });

  it('P1-4: MCP plot(format="osi-handoff-v2") exports a firewall-validated OSI v2 Vault bundle respecting summary_only', async () => {
    const tmp = makeTempDir('flowcyto-loop10-mcp-svg-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    fs.writeFileSync(path.join(tmp, 'donor1.fcs'), makeSampleFcsBytes('donor1.fcs'));

    const engine = new FlowCytoMcpEngine({
      workspaceRoot: tmp,
      preloadStarterFixture: false,
      privacyTier: 'summary_only',
    });

    await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'propose_gates', arguments: { filePath: 'donor1.fcs', applyToWorkspace: true } },
    });

    const plotResp = await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'plot',
        arguments: {
          sampleId: 'donor1.fcs',
          xChannel: 'FSC-A',
          yChannel: 'SSC-A',
          plotType: 'contour',
          format: 'osi-handoff-v2',
          toApp: 'figsmith',
          outPath: 'exports/handoff-vault',
        },
      },
    });

    const res = plotResp?.result as {
      isError?: boolean;
      structuredContent: {
        format: string;
        payloadContract: string;
        envelope: Record<string, unknown> & { handoffId: string; fileName: string };
        outPath: string;
      };
    };
    expect(res.isError).toBe(false);
    expect(res.structuredContent.format).toBe('osi-handoff-v2');
    expect(res.structuredContent.payloadContract).toBe('osi.panel.svg/1');

    const bundleAbs = path.join(tmp, res.structuredContent.outPath);
    const envDisk = JSON.parse(fs.readFileSync(path.join(bundleAbs, 'envelope.json'), 'utf8'));
    const svgBytes = new Uint8Array(
      fs.readFileSync(path.join(bundleAbs, 'payload', res.structuredContent.envelope.fileName)),
    );
    expect(fs.statSync(path.join(bundleAbs, 'receipts')).isDirectory()).toBe(true);
    expect(() => validateOsiHandoffV2Envelope(envDisk, svgBytes)).not.toThrow();
  });
});
