#!/usr/bin/env node
/**
 * Runs `typecheck` across all workspace packages in parallel.
 */
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspaces = [];

for (const group of ['packages', 'apps']) {
  const dir = path.join(rootDir, group);
  if (!existsSync(dir)) continue;
  for (const entry of readdirSync(dir)) {
    const pkgPath = path.join(dir, entry, 'package.json');
    if (!existsSync(pkgPath)) continue;
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (pkg.scripts?.typecheck) {
      workspaces.push({ name: pkg.name || `${group}/${entry}`, cwd: path.join(dir, entry) });
    }
  }
}

const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const results = await Promise.all(
  workspaces.map(
    (ws) =>
      new Promise((resolve) => {
        const t0 = Date.now();
        const child = spawn(npmBin, ['run', 'typecheck'], {
          cwd: ws.cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        child.stdout.on('data', (d) => {
          out += d.toString();
        });
        child.stderr.on('data', (d) => {
          out += d.toString();
        });
        child.on('close', (code) => {
          resolve({ name: ws.name, code: code ?? 1, ms: Date.now() - t0, out });
        });
      }),
  ),
);

let failed = 0;
for (const r of results) {
  if (r.code !== 0) {
    failed++;
    console.error(`\n[FAIL] ${r.name} (${r.ms}ms)\n${r.out}`);
  } else {
    console.log(`[OK]   ${r.name} (${r.ms}ms)`);
  }
}
process.exit(failed ? 1 : 0);
