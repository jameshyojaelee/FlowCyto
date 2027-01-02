import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEmptyWorkspace, serializeWorkspaceJson, writeFcs, type FcsDataset } from '@flowcyto/cyto-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/index.js';

const made: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Runs `compare` on invented three-row tables in a folder with the given name. */
async function compare(folder: string, files: string[], baseline: string, treatment: string) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'patterns-'));
  made.push(top);
  const dir = path.join(top, folder);
  fs.mkdirSync(dir);
  const channels = [{ index: 1, name: 'Width', range: 1024, bits: 32, amplification: [0, 0] as [number, number], gain: 1, isScatterOrTime: false }];
  for (const f of files) {
    const table = { version: 'FCS3.1', keywords: { $FIL: f }, channels, columns: [Float32Array.from([1, 2, 3])], eventCount: 3, modality: 'conventional', byteOrder: 'LE', dataType: 'F', delimiter: '/', sampleName: f } as FcsDataset;
    fs.writeFileSync(path.join(dir, f), writeFcs(table, { version: 'FCS3.1' }));
  }
  const workspace = path.join(dir, 'w.flowcyto.json');
  fs.writeFileSync(workspace, serializeWorkspaceJson(createEmptyWorkspace('Patterns')));
  let out = '';
  for (const stream of [process.stdout, process.stderr]) vi.spyOn(stream, 'write').mockImplementation((text) => ((out += String(text)), true));
  for (const how of ['log', 'error'] as const) vi.spyOn(console, how).mockImplementation((text) => void (out += String(text)));
  const code = await runCli(['compare', ...files.map((f) => path.join(dir, f)), '--workspace', workspace, '--baseline', baseline, '--treatment', treatment, '--json']);
  return { code, out };
}

describe('compare picks files by name', () => {
  it('does not take slow_1 for low_*', async () => {
    await expect(compare('runs', ['slow_1.fcs', 'slow_2.fcs', 'high_1.fcs', 'high_2.fcs'], 'low_*', 'high_*')).rejects.toThrow('matched 0 samples');
  });
  it('leaves slow_1 out of the baseline when low_1 is there too', async () => {
    const { out } = await compare('runs', ['low_1.fcs', 'low_2.fcs', 'slow_1.fcs', 'high_1.fcs', 'high_2.fcs'], 'low_*', 'high_*');
    expect(JSON.parse(out)).toMatchObject({ baselineIds: ['low_1.fcs', 'low_2.fcs'], treatmentIds: ['high_1.fcs', 'high_2.fcs'] });
  });
  it.each([
    ['a folder path', 'low_runs', 'low_runs/low_*', 'low_runs/high_*'],
    ['a folder that looks like a group', 'low_runs', 'low_*', 'high_*'],
    ['a name without its extension', 'runs', 'low_?', 'high_?'],
    ['a pattern open at both ends', 'runs', '*ow_*', '*igh_*'],
    ['plain text anywhere in the name', 'runs', 'low', 'high'],
  ])('accepts %s', async (_name, folder, baseline, treatment) => {
    const { code, out } = await compare(folder, ['low_1.fcs', 'low_2.fcs', 'high_1.fcs', 'high_2.fcs'], baseline, treatment);
    expect({ code, out }).toMatchObject({ code: 0 });
  });
});
