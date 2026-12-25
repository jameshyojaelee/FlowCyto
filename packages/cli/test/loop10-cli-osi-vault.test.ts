import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createEmptyWorkspace,
  rfc8785CanonicalJson,
  serializeWorkspaceJson,
  sha256Hex,
  validateOsiHandoffV2Envelope,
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

describe('Loop 10 @flowcyto/cli OSI v2 Vault bundle export (stats & plot)', () => {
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

  it('P1-1: writes canonical <outDir>/<handoffId>/{envelope.json, payload/<fileName>, receipts/} Vault bundle on stats --format osi-handoff-v2 and refuses symlink targets', () => {
    const tmp = makeTmp('flowcyto-cli-loop10-vault-');
    const pbmc = generatePbmcStarterBundle(200);
    const fcsPath = path.join(tmp, 'PBMC_Healthy_Donor1.fcs');
    fs.writeFileSync(fcsPath, pbmc.files['PBMC_Healthy_Donor1.fcs']);

    const ws = createEmptyWorkspace('CLI Vault Study');
    ws.gates.push({
      id: 'lymph',
      name: 'Lymphocytes',
      parentId: null,
      type: 'rectangle',
      xChannel: 'FSC-A',
      yChannel: 'SSC-A',
      xMin: 0.05,
      xMax: 0.95,
      yMin: 0.05,
      yMax: 0.95,
    });
    const wsPath = path.join(tmp, 'study.flowcyto.json');
    fs.writeFileSync(wsPath, serializeWorkspaceJson(ws));

    const vaultHandoffRoot = path.join(tmp, 'OSI-Vault', 'Handoff');
    const res = runFlowCyto(
      [
        'stats',
        fcsPath,
        '--workspace',
        wsPath,
        '--format',
        'osi-handoff-v2',
        '--out',
        vaultHandoffRoot,
        '--json',
      ],
      tmp,
    );
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      bundleDir: string;
      envelope: { handoffId: string; fileName: string };
    };
    expect(parsed.bundleDir).toBe(parsed.envelope.handoffId);

    const bundleDir = path.join(vaultHandoffRoot, parsed.envelope.handoffId);
    const envRaw = fs.readFileSync(path.join(bundleDir, 'envelope.json'), 'utf8');
    const envObj = JSON.parse(envRaw);
    // Must be exact RFC 8785 JCS canonical JSON on disk
    expect(envRaw).toBe(rfc8785CanonicalJson(envObj));

    const payloadBytes = new Uint8Array(
      fs.readFileSync(path.join(bundleDir, 'payload', parsed.envelope.fileName)),
    );
    expect(fs.statSync(path.join(bundleDir, 'receipts')).isDirectory()).toBe(true);
    expect(() => validateOsiHandoffV2Envelope(envObj, payloadBytes)).not.toThrow();

    if (process.platform !== 'win32') {
      expect(fs.statSync(bundleDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(bundleDir, 'envelope.json')).mode & 0o777).toBe(0o600);

      // Symlinked target directory MUST be refused
      const realElsewhere = makeTmp('flowcyto-cli-elsewhere-');
      const symTarget = path.join(tmp, 'symlink-vault');
      fs.symlinkSync(realElsewhere, symTarget);
      const symRes = runFlowCyto(
        [
          'stats',
          fcsPath,
          '--workspace',
          wsPath,
          '--format',
          'osi-handoff-v2',
          '--out',
          symTarget,
        ],
        tmp,
      );
      expect(symRes.status).not.toBe(0);
      expect(symRes.stderr).toMatch(/symlink/i);

      // P2-FC-2: Non-existent subdirectory under a symlinked ancestor MUST ALSO be refused (never mkdir through symlink!)
      const symNested = path.join(symTarget, 'nonexistent_subdir');
      const symNestedRes = runFlowCyto(
        [
          'stats',
          fcsPath,
          '--workspace',
          wsPath,
          '--format',
          'osi-handoff-v2',
          '--out',
          symNested,
        ],
        tmp,
      );
      expect(symNestedRes.status).not.toBe(0);
      expect(symNestedRes.stderr).toMatch(/symlink/i);
      expect(fs.existsSync(path.join(realElsewhere, 'nonexistent_subdir'))).toBe(false);
    }
  });

  it('P1-4: plot --format osi-handoff-v2 writes firewall-sanitized SVG panel Vault bundle bound to raw FCS SHA-256', () => {
    const tmp = makeTmp('flowcyto-cli-loop10-plot-');
    const pbmc = generatePbmcStarterBundle(200);
    const rawFcsBytes = pbmc.files['PBMC_Healthy_Donor1.fcs'];
    const fcsPath = path.join(tmp, 'PBMC_Healthy_Donor1.fcs');
    fs.writeFileSync(fcsPath, rawFcsBytes);

    const vaultDir = path.join(tmp, 'plot-vault');
    const res = runFlowCyto(
      [
        'plot',
        fcsPath,
        '--x',
        'FSC-A',
        '--y',
        'SSC-A',
        '--plot-type',
        'contour',
        '--format',
        'osi-handoff-v2',
        '--to-app',
        'figsmith',
        '--out',
        vaultDir,
        '--json',
      ],
      tmp,
    );
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      payloadContract: string;
      cleanSha256: string;
      envelope: {
        handoffId: string;
        fileName: string;
        toApp: string;
        provenance: { rawInputSha256s: string[]; sourceSha256: string };
      };
    };
    expect(parsed.payloadContract).toBe('osi.panel.svg/1');
    expect(parsed.envelope.toApp).toBe('figsmith');
    expect(parsed.envelope.provenance.rawInputSha256s).toContain(sha256Hex(rawFcsBytes));

    const bundleDir = path.join(vaultDir, parsed.envelope.handoffId);
    const envDisk = JSON.parse(fs.readFileSync(path.join(bundleDir, 'envelope.json'), 'utf8'));
    const svgDisk = new Uint8Array(
      fs.readFileSync(path.join(bundleDir, 'payload', parsed.envelope.fileName)),
    );
    expect(() => validateOsiHandoffV2Envelope(envDisk, svgDisk)).not.toThrow();
  });
});
