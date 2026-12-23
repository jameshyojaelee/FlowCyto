import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCompensationMatrix,
  extractSpectralSignatures,
  parseFcs,
  writeFcs,
  type FcsDataset,
} from '@flowcyto/cyto-core';
import {
  generatePbmcStarterBundle,
  generateSpectralAuroraBundle,
} from '@flowcyto/cyto-data';
import { afterEach, describe, expect, it } from 'vitest';
import { FlowCytoMcpEngine, startHttpMcpServer } from '../src/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_PKG_VERSION = (
  JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8')) as {
    version: string;
  }
).version;

function makeTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeCustomPanelFcs(
  sampleName: string,
  channelNames: [string, string],
  spillOffDiag: number,
  n = 300,
): Uint8Array {
  const fsc = new Float32Array(n);
  const c1 = new Float32Array(n);
  const c2 = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    fsc[i] = 50_000 + (i % 100) * 500;
    c1[i] = 10_000 + (i % 50) * 100;
    c2[i] = 500 + c1[i] * spillOffDiag + (i % 20) * 10;
  }
  const ds: FcsDataset = {
    version: 'FCS3.1',
    sampleName,
    modality: 'conventional',
    byteOrder: 'LE',
    dataType: 'F',
    delimiter: '/',
    eventCount: n,
    keywords: { $FIL: sampleName },
    channels: [
      {
        index: 1,
        name: 'FSC-A',
        stain: '',
        label: 'FSC-A',
        range: 262144,
        bits: 32,
        amplification: [0, 0],
        gain: 1,
        isScatterOrTime: true,
      },
      {
        index: 2,
        name: channelNames[0],
        stain: 'MarkerA',
        label: channelNames[0],
        range: 262144,
        bits: 32,
        amplification: [0, 0],
        gain: 1,
        isScatterOrTime: false,
      },
      {
        index: 3,
        name: channelNames[1],
        stain: 'MarkerB',
        label: channelNames[1],
        range: 262144,
        bits: 32,
        amplification: [0, 0],
        gain: 1,
        isScatterOrTime: false,
      },
    ],
    columns: [fsc, c1, c2],
    spillover: {
      channels: [...channelNames],
      matrix: [
        [1, spillOffDiag],
        [0, 1],
      ],
      sourceKeyword: '$SPILLOVER',
    },
  };
  return writeFcs(ds, { version: 'FCS3.1' });
}

describe('@flowcyto/mcp-server stress regressions', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('prevents multi-panel compensation revert and isolates verify_reproducibility recipeSha256', () => {
    const tmp = makeTmp('flowcyto-mcp-stress-multipanel-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const pbmc = generatePbmcStarterBundle(400);
    fs.writeFileSync(path.join(tmp, 'panelA.fcs'), pbmc.files['PBMC_Healthy_Donor1.fcs']);
    fs.writeFileSync(path.join(tmp, 'panelB.fcs'), makeCustomPanelFcs('panelB.fcs', ['FL1-A', 'FL2-A'], 0.25));
    fs.writeFileSync(path.join(tmp, 'uncompC.fcs'), makeCustomPanelFcs('uncompC.fcs', ['CHX-A', 'CHY-A'], 0.0));

    const engine = new FlowCytoMcpEngine({ workspaceRoot: tmp, preloadStarterFixture: false });

    // Load all 3 samples
    engine.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'inspect', arguments: { filePath: 'panelA.fcs' } } });
    engine.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'inspect', arguments: { filePath: 'panelB.fcs' } } });
    engine.handleRequest({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'inspect', arguments: { filePath: 'uncompC.fcs' } } });

    // Baseline verify_reproducibility recipeSha256 on unrelated uncompC BEFORE compensating panelA
    const verifyCBefore: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'verify_reproducibility', arguments: { sampleId: 'uncompC.fcs', repeats: 2 } },
    });
    const recipeCBefore = verifyCBefore.result.structuredContent.recipeSha256;

    // Compensate Panel A and measure PE-A median
    engine.handleRequest({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'compensate', arguments: { sampleId: 'panelA.fcs', outputSampleId: 'panelA_comp' } },
    });
    const statsABefore: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'stats', arguments: { sampleId: 'panelA.fcs' } },
    });
    const peMedianAfterCompA = statsABefore.result.structuredContent.stats[0].channels['PE-A'].median;

    // Now compensate Panel B (different channel schema!)
    engine.handleRequest({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'compensate', arguments: { sampleId: 'panelB.fcs', outputSampleId: 'panelB_comp' } },
    });

    // Panel A MUST stay compensated (never revert to uncompensated!)
    const statsAAfter: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'stats', arguments: { sampleId: 'panelA.fcs' } },
    });
    expect(statsAAfter.result.structuredContent.stats[0].channels['PE-A'].median).toBe(peMedianAfterCompA);

    // Unrelated uncompC recipeSha256 MUST remain identical (never contaminated by unapplied panelA/panelB matrices!)
    const verifyCAfter: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'verify_reproducibility', arguments: { sampleId: 'uncompC.fcs', repeats: 2 } },
    });
    expect(verifyCAfter.result.structuredContent.recipeSha256).toBe(recipeCBefore);
  });

  it('persists derived compensate(outputSampleId) across save_workspace -> load_workspace and allows .json while blocking package.json', () => {
    const tmp = makeTmp('flowcyto-mcp-stress-derived-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const pbmc = generatePbmcStarterBundle(400);
    fs.writeFileSync(path.join(tmp, 'donor.fcs'), pbmc.files['PBMC_Healthy_Donor1.fcs']);

    const engine1 = new FlowCytoMcpEngine({ workspaceRoot: tmp, preloadStarterFixture: false });
    engine1.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'inspect', arguments: { filePath: 'donor.fcs' } } });
    engine1.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'compensate', arguments: { sampleId: 'donor.fcs', outputSampleId: 'comp_derived_1' } },
    });
    const statsBefore: any = engine1.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'stats', arguments: { sampleId: 'comp_derived_1' } },
    });
    const peMedianBefore = statsBefore.result.structuredContent.stats[0].channels['PE-A'].median;

    // save_workspace allows .json (consistent with load_workspace)
    const saveJson: any = engine1.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'save_workspace', arguments: { filePath: 'study_saved.json' } },
    });
    expect(saveJson.error).toBeUndefined();
    expect(fs.existsSync(path.join(tmp, 'study_saved.json'))).toBe(true);

    // Protected config JSON filenames are still blocked
    const savePkg: any = engine1.handleRequest({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'save_workspace', arguments: { filePath: 'package.json' } },
    });
    expect(savePkg.error?.code).toBe(-32003);

    // Cold reload into fresh engine restores derived sample comp_derived_1 bit-exactly
    const engine2 = new FlowCytoMcpEngine({ workspaceRoot: tmp, preloadStarterFixture: false });
    const loaded: any = engine2.handleRequest({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'load_workspace', arguments: { filePath: 'study_saved.json' } },
    });
    expect(loaded.error).toBeUndefined();
    expect(loaded.result.structuredContent.reloadedSamples).toContain('comp_derived_1');

    const statsAfter: any = engine2.handleRequest({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'stats', arguments: { sampleId: 'comp_derived_1' } },
    });
    expect(statsAfter.result.isError).toBe(false);
    expect(statsAfter.result.structuredContent.stats[0].channels['PE-A'].median).toBe(peMedianBefore);
  });

  it('supports ws.unmixingModels and spectral-classified explicit comp matrices in stats & verify_reproducibility', () => {
    const tmp = makeTmp('flowcyto-mcp-stress-unmix-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // 1. Unmixing model in workspace
    const aurora = generateSpectralAuroraBundle(300);
    fs.writeFileSync(path.join(tmp, 'aurora.fcs'), aurora.files['Spectral_Aurora_PBMC.fcs']);
    const sampleDs = parseFcs(aurora.files['Spectral_Aurora_PBMC.fcs']);
    const detectors = sampleDs.channels.filter((c) => !c.isScatterOrTime).map((c) => c.name);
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

    const engine = new FlowCytoMcpEngine({ workspaceRoot: tmp, preloadStarterFixture: false });
    engine.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'inspect', arguments: { filePath: 'aurora.fcs' } } });
    engine.context.workspace.unmixingModels.push(model);
    engine.context.workspace.gates.push({
      id: 'g_em0',
      name: `${model.endmembers[0]}+`,
      parentId: null,
      type: 'range',
      xChannel: model.endmembers[0],
      min: 0.4,
      max: 1.0,
      coordinateSpace: 'display',
    });

    const stRes: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'stats', arguments: { sampleId: 'aurora.fcs' } },
    });
    expect(stRes.result.isError).toBe(false);
    expect(stRes.result.structuredContent.stats.length).toBe(2);

    const verRes: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'verify_reproducibility', arguments: { sampleId: 'aurora.fcs', repeats: 2 } },
    });
    expect(verRes.result.isError).toBe(false);
    expect(verRes.result.structuredContent.passed).toBe(true);

    // 2. Spectral-classified FCS with explicit comp matrix is NOT skipped
    const pbmc = generatePbmcStarterBundle(300);
    const specCompDs = parseFcs(pbmc.files['PBMC_Healthy_Donor1.fcs']);
    specCompDs.keywords.$CYT = 'Cytek Aurora';
    fs.writeFileSync(path.join(tmp, 'spec_comp.fcs'), writeFcs(specCompDs, { version: 'FCS3.1' }));
    const engineComp = new FlowCytoMcpEngine({ workspaceRoot: tmp, preloadStarterFixture: false });
    engineComp.handleRequest({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'inspect', arguments: { filePath: 'spec_comp.fcs' } } });
    const uncompStats: any = engineComp.handleRequest({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'stats', arguments: { sampleId: 'spec_comp.fcs' } } });
    const uncompPe = uncompStats.result.structuredContent.stats[0].channels['PE-A'].median;

    engineComp.context.workspace.compensationMatrices.push(
      buildCompensationMatrix(specCompDs.spillover!, 'spec_explicit', 'Spectral Explicit'),
    );
    const compStats: any = engineComp.handleRequest({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'stats', arguments: { sampleId: 'spec_comp.fcs' } } });
    const compPe = compStats.result.structuredContent.stats[0].channels['PE-A'].median;
    expect(compPe).not.toBe(uncompPe);
  });

  it('rejects ambiguous $FIL fallback deterministically and reports dynamic package.json version', () => {
    const tmp = makeTmp('flowcyto-mcp-stress-fil-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const pbmc = generatePbmcStarterBundle(200);
    const d1 = parseFcs(pbmc.files['PBMC_Healthy_Donor1.fcs']);
    const d2 = parseFcs(pbmc.files['PBMC_Stimulated_Donor1.fcs']);
    d1.keywords.$FIL = 'Untitled.fcs';
    d2.keywords.$FIL = 'Untitled.fcs';
    fs.writeFileSync(path.join(tmp, 'E01.fcs'), writeFcs(d1, { version: 'FCS3.1' }));
    fs.writeFileSync(path.join(tmp, 'E03.fcs'), writeFcs(d2, { version: 'FCS3.1' }));

    const engine = new FlowCytoMcpEngine({ workspaceRoot: tmp, preloadStarterFixture: false });

    // Dynamic serverInfo.version matches package.json
    const init: any = engine.handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    expect(init.result.serverInfo.version).toBe(MCP_PKG_VERSION);
    expect(init.result.serverInfo.version).not.toBe('0.1.5');

    engine.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'inspect', arguments: { filePath: 'E01.fcs' } } });
    engine.handleRequest({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'inspect', arguments: { filePath: 'E03.fcs' } } });

    // Calling inspect with ambiguous $FIL ("Untitled.fcs") returns deterministic error (not LRU flip!)
    const amb1: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'inspect', arguments: { sampleId: 'Untitled.fcs' } },
    });
    expect(amb1.result.isError).toBe(true);
    expect(amb1.result.content[0].text).toContain('Ambiguous sampleName');
    expect(amb1.result.content[0].text).toContain('E01.fcs');
    expect(amb1.result.content[0].text).toContain('E03.fcs');
  });

  it('evicts idle HTTP sessions via TTL and isolates sessionless POST requests', async () => {
    const tmp = makeTmp('flowcyto-mcp-stress-http-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const srv = await startHttpMcpServer({
      port: 0,
      workspaceRoot: tmp,
      preloadStarterFixture: true,
      sessionTtlMs: 150,
    });
    cleanups.push(() => srv.close());
    const url = `http://127.0.0.1:${srv.port}/mcp`;
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${srv.token}`,
    };

    // 0. Unauthenticated request must fail with 401 (P0-FC-4)
    const unauthResp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} }),
    });
    expect(unauthResp.status).toBe(401);

    // 1. Idle session TTL eviction
    const initResp = await fetch(url, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(initResp.status).toBe(200);
    const sid = initResp.headers.get('mcp-session-id');
    expect(sid).toBeTruthy();

    await new Promise((r) => setTimeout(r, 220));
    const expiredResp = await fetch(url, {
      method: 'POST',
      headers: { ...authHeaders, 'Mcp-Session-Id': sid! },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    });
    expect(expiredResp.status).toBe(404);

    // 2. Sessionless requests (omitting Mcp-Session-Id) do NOT leak state across calls
    const addGateResp = await fetch(url, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'gate',
          arguments: {
            action: 'add',
            gate: {
              id: 'leaked_gate',
              name: 'Should Not Leak',
              parentId: null,
              type: 'range',
              xChannel: 'FSC-A',
              min: 0.2,
              max: 0.8,
            },
          },
        },
      }),
    });
    expect(addGateResp.status).toBe(200);

    const summaryResp = await fetch(url, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'resources/read',
        params: { uri: 'flowcyto://workspace/summary' },
      }),
    });
    expect(summaryResp.status).toBe(200);
    const summaryJson = await summaryResp.json();
    const summary = JSON.parse(summaryJson.result.contents[0].text);
    expect(summary.gates.some((g: any) => g.id === 'leaked_gate')).toBe(false);
  });
});
