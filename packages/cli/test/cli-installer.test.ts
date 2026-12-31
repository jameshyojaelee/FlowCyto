import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { installAgentConfigs, resolveMcpLaunchSpec } from '../src/agent-configs.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('@flowcyto/cli installer & workspace-root hardening', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop()!;
      try {
        // Restore write bit on any 0444 test files before recursive cleanup
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const p = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            for (const sub of fs.readdirSync(p)) {
              try {
                fs.chmodSync(path.join(p, sub), 0o600);
              } catch {
                // ignore
              }
            }
          }
          try {
            fs.chmodSync(p, entry.isDirectory() ? 0o700 : 0o600);
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P0-FC-2 & P0-XS-2: defaults workspaceRoot to ~/OSI-Vault and rejects /, $HOME, /tmp, /etc, and sensitive credential dirs', () => {
    const fakeHome = makeTempDir('flowcyto-installer-home-');
    dirs.push(fakeHome);

    const defaultSpec = resolveMcpLaunchSpec({ homeDir: fakeHome });
    expect(defaultSpec.workspaceRoot).toBe(path.join(fakeHome, 'OSI-Vault'));
    expect(defaultSpec.args).toContain('--workspace-root');
    expect(defaultSpec.args).toContain(path.join(fakeHome, 'OSI-Vault'));

    const forbidden = [
      '/',
      fakeHome,
      '/tmp',
      os.tmpdir(),
      '/etc',
      path.join(fakeHome, '.ssh'),
      path.join(fakeHome, '.aws'),
      path.join(fakeHome, '.gnupg'),
      path.join(fakeHome, '.config'),
    ];
    for (const bad of forbidden) {
      expect(
        () => resolveMcpLaunchSpec({ workspaceRoot: bad, homeDir: fakeHome }),
        `expected "${bad}" to be rejected`,
      ).toThrow(/FORBIDDEN_WORKSPACE_ROOT/);
    }
  });

  it('P0-XS-3: preserves quoted ["mcp_servers.flowcyto"] 1-segment TOML tables alongside 2-segment [mcp_servers.flowcyto]', () => {
    const cfgDir = makeTempDir('flowcyto-installer-toml-');
    const vaultDir = makeTempDir('flowcyto-installer-vault-');
    dirs.push(cfgDir, vaultDir);

    const codexDir = path.join(cfgDir, 'codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const tomlPath = path.join(codexDir, 'config.toml');
    const initialToml = [
      '# Existing Codex config',
      'model = "gpt-5"',
      '',
      '["mcp_servers.flowcyto"]',
      'quoted_single_segment = true',
      '',
      '[mcp_servers.github]',
      'command = "gh-mcp"',
      '',
    ].join('\n');
    fs.writeFileSync(tomlPath, initialToml);

    installAgentConfigs({
      targets: ['codex'],
      configDir: cfgDir,
      workspaceRoot: vaultDir,
    });

    const merged = fs.readFileSync(tomlPath, 'utf8');
    expect(merged).toContain('["mcp_servers.flowcyto"]');
    expect(merged).toContain('quoted_single_segment = true');
    expect(merged).toContain('[mcp_servers.github]');
    expect(merged).toContain('[mcp_servers.flowcyto]');
    expect(merged).toContain('--workspace-root');
  });

  it('P0-XS-1 & P1-XS-2: refuses 0444 read-only config files before backup/overwrite and merges JSONC comments + trailing commas cleanly', () => {
    const cfgDir = makeTempDir('flowcyto-installer-ro-');
    const vaultDir = makeTempDir('flowcyto-installer-vault2-');
    dirs.push(cfgDir, vaultDir);

    // 1. JSONC with line comments, block comments, URLs inside strings, and trailing commas
    const cursorDir = path.join(cfgDir, 'cursor');
    fs.mkdirSync(cursorDir, { recursive: true });
    const cursorPath = path.join(cursorDir, 'mcp.json');
    fs.writeFileSync(
      cursorPath,
      `{
  // Keep user comment-configured MCP server
  "mcpServers": {
    /* block comment */
    "existing": {
      "command": "node",
      "url": "http://127.0.0.1:9000", // URL with // inside string literal!
    },
  },
}
`,
    );

    installAgentConfigs({
      targets: ['cursor'],
      configDir: cfgDir,
      workspaceRoot: vaultDir,
    });
    const parsedCursor = JSON.parse(fs.readFileSync(cursorPath, 'utf8'));
    expect(parsedCursor.mcpServers.existing.url).toBe('http://127.0.0.1:9000');
    expect(parsedCursor.mcpServers.flowcyto.args).toContain('--workspace-root');

    // 2. 0444 read-only config refused with zero .bak files left behind
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const agyDir = path.join(cfgDir, 'antigravity');
      fs.mkdirSync(agyDir, { recursive: true });
      const agyPath = path.join(agyDir, 'mcp_config.json');
      const original = '{"mcpServers":{"locked":{"command":"locked"}}}\n';
      fs.writeFileSync(agyPath, original, { mode: 0o444 });
      fs.chmodSync(agyPath, 0o444);

      expect(() =>
        installAgentConfigs({
          targets: ['antigravity'],
          configDir: cfgDir,
          workspaceRoot: vaultDir,
        }),
      ).toThrow(/READ_ONLY_REFUSED|EACCES/i);

      expect(fs.readFileSync(agyPath, 'utf8')).toBe(original);
      const baks = fs.readdirSync(agyDir).filter((f) => f.endsWith('.bak'));
      expect(baks).toEqual([]);
    }
  });
});
