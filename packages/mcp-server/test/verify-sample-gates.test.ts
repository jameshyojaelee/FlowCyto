import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  applyCompensation,
  buildCompensationMatrix,
  createEmptyWorkspace,
  evaluateGateDag,
  parseFcs,
  serializeWorkspaceJson,
  type GateNode,
} from '@flowcyto/cyto-core';
import { generatePbmcStarterBundle } from '@flowcyto/cyto-data';
import { afterEach, describe, expect, it } from 'vitest';
import { FlowCytoMcpEngine } from '../src/index.js';

function extractMcpJson(resp: any): any {
  if (resp?.result?.structuredContent && typeof resp.result.structuredContent === 'object') {
    return resp.result.structuredContent;
  }
  for (const item of resp?.result?.content ?? []) {
    if (typeof item?.text === 'string') {
      try {
        return JSON.parse(item.text);
      } catch {
        // continue
      }
    }
  }
  return resp;
}

describe('MCP verify_reproducibility sampleGates resolution and QC recipe hashing', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('uses workspace.sampleGates for matched samples and hashes excludeQc into recipeSha256', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flowcyto-mcp-verify-sg-'));
    dirs.push(tmp);

    const bundle = generatePbmcStarterBundle(1000);
    const fcsName = 'PBMC_Healthy_Donor1.fcs';
    fs.writeFileSync(path.join(tmp, fcsName), bundle.files[fcsName]);

    const rawDs = parseFcs(bundle.files[fcsName]);
    const comp = buildCompensationMatrix(rawDs.spillover!, 'comp_pbmc', 'PBMC Comp');
    const compDs = applyCompensation(rawDs, comp);

    const globalGate: GateNode = {
      id: 'g_global_fsc',
      name: 'FSC Gate',
      parentId: null,
      type: 'range',
      xChannel: 'FSC-A',
      min: 0,
      max: 262144,
      coordinateSpace: 'raw',
    };
    const sampleGate: GateNode = {
      id: 'g_sample2_fsc',
      name: 'FSC Gate',
      parentId: null,
      type: 'range',
      xChannel: 'FSC-A',
      min: 60000,
      max: 160000,
      coordinateSpace: 'raw',
    };

    const ws = createEmptyWorkspace('MCP Sample Override Workspace');
    ws.gates = [globalGate];
    ws.compensationMatrices = [comp];
    ws.samples = [
      {
        id: '2',
        name: fcsName,
        filePath: `file:/remote/${fcsName}`,
        groupId: 'all_samples',
        modality: 'conventional',
        compensationId: comp.id,
      },
    ];
    ws.sampleGates = {
      '2': [sampleGate],
    };
    fs.writeFileSync(path.join(tmp, 'study.flowcyto.json'), serializeWorkspaceJson(ws));

    const expectedSampleCount = evaluateGateDag(compDs, [sampleGate]).counts.get('g_sample2_fsc');
    const globalCount = evaluateGateDag(compDs, [globalGate]).counts.get('g_global_fsc');
    expect(expectedSampleCount).not.toBe(globalCount);

    const engine = new FlowCytoMcpEngine({
      workspaceRoot: tmp,
      preloadStarterFixture: false,
    });

    await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'load_workspace', arguments: { filePath: 'study.flowcyto.json' } },
    });
    await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'load_folder', arguments: { dir: '.' } },
    });

    const noQcResp = await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'verify_reproducibility',
        arguments: { sampleId: fcsName, repeats: 2 },
      },
    });
    const noQcData = extractMcpJson(noQcResp);
    expect(noQcData.passed).toBe(true);
    expect(noQcData.populations[0].gateId).toBe('g_sample2_fsc');
    expect(noQcData.populations[0].count).toBe(expectedSampleCount);
    expect(noQcData.checks.rawBytesReplay.passed).toBe(true);

    const withQcResp = await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'verify_reproducibility',
        arguments: { sampleId: fcsName, repeats: 2, excludeQc: true },
      },
    });
    const withQcData = extractMcpJson(withQcResp);
    expect(withQcData.passed).toBe(true);
    expect(withQcData.recipeSha256).not.toBe(noQcData.recipeSha256);

    // MCP stats(osi-handoff-v2) resolves sampleGates identically to verify and refuses rawInputSha256s spoof
    const statsOsiResp = await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'stats',
        arguments: {
          sampleId: fcsName,
          format: 'osi-handoff-v2',
          excludeQc: true,
          rawInputSha256s: ['0'.repeat(64)],
        },
      },
    });
    const statsOsiData = extractMcpJson(statsOsiResp);
    expect(statsOsiData.table.rows[0].gateId).toBe('g_sample2_fsc');
    expect(statsOsiData.envelope.provenance.reproScriptSha256).toBe(withQcData.recipeSha256);
    expect(statsOsiData.envelope.provenance.rawInputSha256s[0]).not.toBe('0'.repeat(64));

    // Deleting backing FCS on disk must fail verify_reproducibility loudly instead of skipping rawBytesReplay
    fs.unlinkSync(path.join(tmp, fcsName));
    const deletedResp = await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'verify_reproducibility',
        arguments: { sampleId: fcsName, repeats: 2 },
      },
    });
    const deletedData = extractMcpJson(deletedResp);
    expect(deletedData.passed).toBe(false);
    expect(deletedData.checks.rawBytesReplay.passed).toBe(false);
  });
});
