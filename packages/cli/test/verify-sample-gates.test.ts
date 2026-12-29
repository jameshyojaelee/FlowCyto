import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCompensationMatrix,
  createEmptyWorkspace,
  evaluateGateDag,
  parseFcs,
  serializeWorkspaceJson,
  applyCompensation,
  type GateNode,
} from '@flowcyto/cyto-core';
import { generatePbmcStarterBundle } from '@flowcyto/cyto-data';
import { afterEach, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN = path.resolve(__dirname, '../dist/index.js');

function runFlowCyto(args: string[], cwd?: string) {
  return spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 25_000,
  });
}

describe('CLI verify sampleGates resolution and QC recipe hashing', () => {
  const dirs: string[] = [];

  function makeTmp(prefix: string): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(d);
    return d;
  }

  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('evaluates sample-specific sampleGates override and distinguishes --exclude-qc recipeSha256', () => {
    const tmp = makeTmp('flowcyto-cli-verify-sg-');
    const bundle = generatePbmcStarterBundle(1000);
    const fcsName = 'PBMC_Healthy_Donor1.fcs';
    const fcsPath = path.join(tmp, fcsName);
    fs.writeFileSync(fcsPath, bundle.files[fcsName]);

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

    const ws = createEmptyWorkspace('Sample Override Workspace');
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

    const wsPath = path.join(tmp, 'study.flowcyto.json');
    fs.writeFileSync(wsPath, serializeWorkspaceJson(ws));

    const expectedSampleCount = evaluateGateDag(compDs, [sampleGate]).counts.get('g_sample2_fsc');
    const globalCount = evaluateGateDag(compDs, [globalGate]).counts.get('g_global_fsc');
    expect(expectedSampleCount).not.toBe(globalCount);

    const noQc = runFlowCyto(['verify', fcsPath, '--workspace', wsPath, '--json'], tmp);
    expect(noQc.status).toBe(0);
    const noQcJson = JSON.parse(noQc.stdout);
    expect(noQcJson.passed).toBe(true);
    expect(noQcJson.results[0].usingSampleGates).toBe(true);
    expect(noQcJson.results[0].matchedSampleId).toBe('2');
    expect(noQcJson.results[0].populations[0].gateId).toBe('g_sample2_fsc');
    expect(noQcJson.results[0].populations[0].count).toBe(expectedSampleCount);
    expect(noQcJson.results[0].checks.rawBytesReplay.passed).toBe(true);

    const withQc = runFlowCyto(
      ['verify', fcsPath, '--workspace', wsPath, '--exclude-qc', '--json'],
      tmp,
    );
    expect(withQc.status).toBe(0);
    const withQcJson = JSON.parse(withQc.stdout);
    expect(withQcJson.passed).toBe(true);
    expect(withQcJson.results[0].recipeSha256).not.toBe(noQcJson.results[0].recipeSha256);

    // Multi-folder same-basename disambiguation (plate1/A01.fcs vs plate2/A01.fcs)
    const p1Dir = path.join(tmp, 'plate1');
    const p2Dir = path.join(tmp, 'plate2');
    fs.mkdirSync(p1Dir, { recursive: true });
    fs.mkdirSync(p2Dir, { recursive: true });
    const p1File = path.join(p1Dir, 'A01.fcs');
    const p2File = path.join(p2Dir, 'A01.fcs');
    fs.writeFileSync(p1File, bundle.files[fcsName]);
    fs.writeFileSync(p2File, bundle.files[fcsName]);
    const multiWs = createEmptyWorkspace('Multi-Folder Verify');
    multiWs.compensationMatrices = [comp];
    multiWs.gates = [globalGate];
    multiWs.samples = [
      { id: 's1', name: 'A01.fcs', filePath: 'plate1/A01.fcs', groupId: 'all_samples', modality: 'conventional', compensationId: comp.id },
      { id: 's2', name: 'A01.fcs', filePath: 'plate2/A01.fcs', groupId: 'all_samples', modality: 'conventional', compensationId: comp.id },
    ];
    multiWs.sampleGates = { s1: [globalGate], s2: [sampleGate] };
    const multiWsPath = path.join(tmp, 'multi.flowcyto.json');
    fs.writeFileSync(multiWsPath, serializeWorkspaceJson(multiWs));
    const multiRes = runFlowCyto(['verify', p1File, p2File, '--workspace', multiWsPath, '--json'], tmp);
    expect(multiRes.status).toBe(0);
    const multiJson = JSON.parse(multiRes.stdout);
    expect(multiJson.passed).toBe(true);
    expect(multiJson.results[0].matchedSampleId).toBe('s1');
    expect(multiJson.results[1].matchedSampleId).toBe('s2');
    expect(multiJson.results[1].populations[0].gateId).toBe('g_sample2_fsc');
    expect(multiJson.results[0].file).not.toBe(multiJson.results[1].file);
  });
});
