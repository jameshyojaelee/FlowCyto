import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEmptyWorkspace, serializeWorkspaceJson, writeFcs, type FcsDataset } from '@flowcyto/cyto-core';
import { afterEach, describe, expect, it } from 'vitest';
import { FlowCytoMcpEngine } from '../src/index.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** Folder with two files that share an internal name, and a workspace that lists one.fcs the way Studio does. */
function makeFolder(subfolder: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flowcyto-reopen-'));
  dirs.push(root);
  const dir = path.join(root, subfolder);
  fs.mkdirSync(dir, { recursive: true });
  const channels = ['X', 'Y'].map((name, i) => ({
    index: i + 1, name, stain: name, label: name, range: 1024, bits: 32,
    amplification: [0, 0] as [number, number], gain: 1, isScatterOrTime: false,
  }));
  const bytes = writeFcs(
    {
      version: 'FCS3.1', keywords: { $FIL: 'one.fcs' }, channels,
      columns: [Float32Array.from([1, 2, 3]), Float32Array.from([4, 5, 6])], eventCount: 3,
      modality: 'conventional', byteOrder: 'LE', dataType: 'F', delimiter: '/', sampleName: 'one.fcs',
    } satisfies FcsDataset,
    { version: 'FCS3.1' },
  );
  for (const f of ['one.fcs', 'other.fcs']) fs.writeFileSync(path.join(dir, f), bytes);
  const ws = createEmptyWorkspace('Invented');
  ws.samples = [
    { id: '0', name: 'one.fcs', filePath: 'one.fcs', groupId: 'all_samples', modality: 'conventional', eventCount: 3 },
  ];
  fs.writeFileSync(path.join(dir, 'a.flowcyto.json'), serializeWorkspaceJson(ws));
  return root;
}

async function samplesAfter(root: string, workspace: string, tool: string, args: object): Promise<string[]> {
  const engine = new FlowCytoMcpEngine({ workspaceRoot: root, preloadStarterFixture: false });
  const calls: Array<[string, object]> = [
    ['load_workspace', { filePath: workspace }],
    [tool, args],
    ['save_workspace', { filePath: workspace }],
  ];
  for (const [name, callArgs] of calls) {
    const r = (await engine.handleRequestAsync({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: callArgs },
    })) as { error?: unknown; result?: { isError?: boolean } };
    expect(r.error ?? r.result?.isError ?? false, name).toBe(false);
  }
  const saved = JSON.parse(fs.readFileSync(path.join(root, workspace), 'utf8')) as { samples: { id: string }[] };
  return saved.samples.map((s) => s.id);
}

describe('saving a Studio workspace after reading one of its files', () => {
  it.each([
    ['inspect', { filePath: 'one.fcs' }],
    ['stats', { sampleId: 'one.fcs' }],
  ])('lists the file once after %s', async (tool, args) => {
    expect(await samplesAfter(makeFolder('.'), 'a.flowcyto.json', tool, args)).toEqual(['0']);
  });
  it('lists the file once when the workspace is in a subfolder', async () => {
    const args = { filePath: 'study/one.fcs' };
    expect(await samplesAfter(makeFolder('study'), 'study/a.flowcyto.json', 'inspect', args)).toEqual(['0']);
  });
  it('still adds a different file with the same internal name', async () => {
    const args = { filePath: 'other.fcs' };
    expect(await samplesAfter(makeFolder('.'), 'a.flowcyto.json', 'inspect', args)).toEqual(['0', 'other.fcs']);
  });
});
