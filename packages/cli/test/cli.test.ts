import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCompensationMatrix,
  createEmptyWorkspace,
  parseFcs,
  serializeWorkspaceJson,
  writeFcs,
  type FcsDataset,
  type GateNode,
  type SpilloverMatrixData,
} from '@flowcyto/cyto-core';
import {
  generateCellCycleAndProliferationFixture,
  generateMultiplexBeadFixture,
  generatePbmcStarterBundle,
  generateSpectralAuroraBundle,
} from '@flowcyto/cyto-data';
import { CanvasWsBridge } from '@flowcyto/mcp-server';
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

function runFlowCytoAsync(
  args: string[],
  cwd?: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], {
      cwd,
      env: env ? { ...process.env, ...env } : process.env,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

describe('@flowcyto/cli E2E', () => {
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

  it('inspects FCS & symlinked FCS files with clean --json and --ascii output', () => {
    const tmp = makeTmp('flowcyto-cli-inspect-');
    const pbmc = generatePbmcStarterBundle(600);
    const fcsPath = path.join(tmp, 'donor1.fcs');
    const linkPath = path.join(tmp, 'donor1_link.fcs');
    fs.writeFileSync(fcsPath, pbmc.files['PBMC_Healthy_Donor1.fcs']);
    fs.symlinkSync(fcsPath, linkPath);

    const res = runFlowCyto(['inspect', linkPath, '--json']);
    expect(res.status).toBe(0);
    const json = JSON.parse(res.stdout);
    expect(json.eventCount).toBe(600);
    expect(json.modality).toBe('conventional');
    expect(json.hasSpillover).toBe(true);

    const asciiRes = runFlowCyto(['inspect', fcsPath, '--ascii', '--x', 'FSC-A', '--y', 'SSC-A']);
    expect(asciiRes.status).toBe(0);
    expect(asciiRes.stdout).toContain('FSC-A');
    expect(asciiRes.stdout).toContain('┌');
  });

  it('returns deterministic exit code 3 on QC failure and 0 on QC pass', () => {
    const tmp = makeTmp('flowcyto-cli-qc-');
    const pbmc = generatePbmcStarterBundle(3000);
    const anomPath = path.join(tmp, 'healthy_anom.fcs');
    const cleanPath = path.join(tmp, 'stim_clean.fcs');
    fs.writeFileSync(anomPath, pbmc.files['PBMC_Healthy_Donor1.fcs']);
    fs.writeFileSync(cleanPath, pbmc.files['PBMC_Stimulated_Donor1.fcs']);

    // Anomalous file fails strict 0.99 threshold -> exit code 3
    const failRes = runFlowCyto(['qc', anomPath, '--min-good', '0.99', '--json']);
    expect(failRes.status).toBe(3);
    const failJson = JSON.parse(failRes.stdout);
    expect(failJson.allPassed).toBe(false);
    expect(failJson.results[0].anomalousIntervals.length).toBeGreaterThan(0);

    // Clean file passes 0.85 threshold -> exit code 0
    const passRes = runFlowCyto(['qc', cleanPath, '--min-good', '0.85', '--json']);
    expect(passRes.status).toBe(0);
    const passJson = JSON.parse(passRes.stdout);
    expect(passJson.allPassed).toBe(true);
    expect(passJson.results[0].goodEventFraction).toBeGreaterThan(0.95);
  });

  it('runs compensate, spectral unmix, gate, apply-template, stats, dimred, plot, convert, migrate, and diff E2E', async () => {
    const tmp = makeTmp('flowcyto-cli-pipe-');
    const pbmc = generatePbmcStarterBundle(800);
    const healthyPath = path.join(tmp, 'PBMC_Healthy_Donor1.fcs');
    const stimPath = path.join(tmp, 'PBMC_Stimulated_Donor1.fcs');
    const fmoPath = path.join(tmp, 'FMO_CCR7_BV605.fcs');
    const wsPath = path.join(tmp, 'study.flowcyto.json');
    fs.writeFileSync(healthyPath, pbmc.files['PBMC_Healthy_Donor1.fcs']);
    fs.writeFileSync(stimPath, pbmc.files['PBMC_Stimulated_Donor1.fcs']);
    fs.writeFileSync(fmoPath, pbmc.files['FMO_CCR7_BV605.fcs']);

    // Compensate using embedded $SPILLOVER
    const compOut = path.join(tmp, 'comp.fcs');
    const compRes = runFlowCyto(['compensate', healthyPath, '--out', compOut, '--json']);
    expect(compRes.status).toBe(0);
    expect(fs.existsSync(compOut)).toBe(true);

    // Spectral unmix (NNLS + Autofluorescence)
    const specDir = path.join(tmp, 'spectral');
    fs.mkdirSync(specDir);
    const specBundle = generateSpectralAuroraBundle(400);
    for (const [k, v] of Object.entries(specBundle.files)) {
      fs.writeFileSync(path.join(specDir, k), v);
    }
    const unmixOut = path.join(tmp, 'unmixed.fcs');
    const unmixRes = runFlowCyto([
      'unmix',
      path.join(specDir, 'Spectral_Aurora_PBMC.fcs'),
      '--controls',
      specDir,
      '--method',
      'nnls',
      '--autofluorescence',
      '--out',
      unmixOut,
      '--json',
    ]);
    expect(unmixRes.status).toBe(0);
    const unmixJson = JSON.parse(unmixRes.stdout);
    expect(unmixJson.method).toBe('nnls');
    expect(unmixJson.endmembers).toContain('Autofluorescence');
    expect(fs.existsSync(unmixOut)).toBe(true);

    // Gate propose + workspace persistence + --sync to live WS bridge
    const received: unknown[] = [];
    const bridgeWithHook = new CanvasWsBridge({
      port: 0,
      onMessage: (m) => received.push(m),
    });
    const hookPort = await bridgeWithHook.start();

    try {
      const gateRes = await runFlowCytoAsync(
        [
          'gate',
          compOut,
          '--propose',
          '--workspace',
          wsPath,
          '--sync',
          '--ws-port',
          String(hookPort),
          '--json',
        ],
        undefined,
        { FLOWCYTO_WS_TOKEN: bridgeWithHook.token },
      );
      expect(gateRes.status).toBe(0);
      expect(JSON.parse(gateRes.stdout).proposedCount).toBeGreaterThan(0);
      expect(fs.existsSync(wsPath)).toBe(true);
      expect(received.length).toBeGreaterThanOrEqual(1);
      const syncMsg = received[0] as any;
      expect(syncMsg.type).toBe('gate:propose');
      expect(Array.isArray(syncMsg.payload.gates)).toBe(true);
      expect(syncMsg.payload.gates.length).toBeGreaterThan(0);
      expect(syncMsg.payload.workspace).toBeDefined();
      expect(syncMsg.payload.samplePath).toBe(path.resolve(compOut));
    } finally {
      await bridgeWithHook.stop();
    }

    // FMO check via CLI
    const fmoRes = runFlowCyto([
      'gate',
      compOut,
      '--fmo',
      fmoPath,
      '--add',
      JSON.stringify({
        id: 'ccr7_test',
        name: 'CCR7+',
        parentId: null,
        type: 'range',
        xChannel: 'BV605-A',
        min: 0.75,
        max: 1.0,
        coordinateSpace: 'display',
      }),
      '--json',
    ]);
    expect(fmoRes.status).toBe(0);
    expect(JSON.parse(fmoRes.stdout).gateId).toBe('ccr7_test');

    // Batch apply-template
    const batchOut = path.join(tmp, 'batch_out');
    const tmplRes = runFlowCyto([
      'apply-template',
      healthyPath,
      stimPath,
      '--template',
      'pbmc-10color-standard',
      '--out',
      batchOut,
      '--json',
    ]);
    expect(tmplRes.status).toBe(0);
    expect(JSON.parse(tmplRes.stdout).sampleCount).toBe(2);
    expect(fs.existsSync(path.join(batchOut, 'PBMC_Healthy_Donor1.stats.csv'))).toBe(true);

    // Stats (prism & json)
    const prismRes = runFlowCyto(['stats', compOut, '--workspace', wsPath, '--format', 'prism']);
    expect(prismRes.status).toBe(0);
    expect(prismRes.stdout).toContain('<GraphPadPrismFile');

    // DimRed PCA
    const pcaRes = runFlowCyto(['dimred', compOut, '--method', 'pca', '--max-events', '200', '--json']);
    expect(pcaRes.status).toBe(0);
    expect(JSON.parse(pcaRes.stdout).explainedVarianceRatio.length).toBe(2);

    // Plot SVG, PNG, PDF
    const svgOut = path.join(tmp, 'plot.svg');
    const pngOut = path.join(tmp, 'plot.png');
    const pdfOut = path.join(tmp, 'plot.pdf');
    expect(runFlowCyto(['plot', compOut, '--x', 'FSC-A', '--y', 'SSC-A', '--format', 'svg', '--out', svgOut]).status).toBe(0);
    expect(runFlowCyto(['plot', compOut, '--x', 'FSC-A', '--y', 'SSC-A', '--format', 'png', '--out', pngOut]).status).toBe(0);
    expect(runFlowCyto(['plot', compOut, '--x', 'FSC-A', '--y', 'SSC-A', '--format', 'pdf', '--out', pdfOut]).status).toBe(0);
    expect(fs.readFileSync(svgOut, 'utf8')).toContain('<svg');
    expect(fs.readFileSync(pngOut).subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(fs.readFileSync(pdfOut, 'utf8').startsWith('%PDF-1.4')).toBe(true);

    // Convert -> .wsp, .acs, anndata, r-script, then migrate .wsp -> .flowcyto.json
    const wspOut = path.join(tmp, 'export.wsp');
    const acsOut = path.join(tmp, 'export.acs');
    const pyDir = path.join(tmp, 'py_bundle');
    expect(runFlowCyto(['convert', compOut, '--workspace', wsPath, '--to', 'wsp', '--out', wspOut]).status).toBe(0);
    expect(runFlowCyto(['convert', compOut, '--workspace', wsPath, '--to', 'acs', '--out', acsOut]).status).toBe(0);
    expect(runFlowCyto(['convert', compOut, '--to', 'anndata', '--out', pyDir]).status).toBe(0);
    expect(fs.existsSync(path.join(pyDir, 'export_anndata.py'))).toBe(true);

    const migOut = path.join(tmp, 'migrated.flowcyto.json');
    const migRes = runFlowCyto(['migrate', wspOut, '--out', migOut, '--json']);
    expect(migRes.status).toBe(0);
    expect(JSON.parse(migRes.stdout).importedGates).toBeGreaterThan(0);

    // Semantic diff on FCS files
    const diffRes = runFlowCyto(['diff', healthyPath, stimPath, '--json']);
    expect(diffRes.status).toBe(0);
    expect(JSON.parse(diffRes.stdout).equal).toBe(false);
  });

  it('runs git-init, init-agent, and install-agent non-destructive merge + .bak backup across all 5 platforms', () => {
    const repoDir = makeTmp('flowcyto-cli-git-');
    fs.mkdirSync(path.join(repoDir, '.git'));
    fs.writeFileSync(
      path.join(repoDir, '.git', 'config'),
      '[core]\n\trepositoryformatversion = 0\n',
      'utf8',
    );

    const gitRes = runFlowCyto(['git-init', repoDir, '--json']);
    expect(gitRes.status).toBe(0);
    expect(fs.readFileSync(path.join(repoDir, '.gitattributes'), 'utf8')).toContain('*.fcs diff=flowcyto-fcs');
    const gitCfg = fs.readFileSync(path.join(repoDir, '.git', 'config'), 'utf8');
    expect(gitCfg).toContain('repositoryformatversion = 0');
    expect(gitCfg).toContain('[diff "flowcyto-fcs"]');

    const initAgentRes = runFlowCyto(['init-agent', repoDir, '--json']);
    expect(initAgentRes.status).toBe(0);
    expect(fs.readFileSync(path.join(repoDir, 'SKILL.md'), 'utf8')).toContain('flowcyto-cytometry');
    expect(fs.readFileSync(path.join(repoDir, 'AGENTS.md'), 'utf8')).toContain('.flowcyto.json');

    // Pre-populate existing configs for all 9 platforms to prove non-destructive merge + .bak creation
    const cfgDir = makeTmp('flowcyto-cli-agents-');
    const preFiles: Array<[string, string]> = [
      [path.join(cfgDir, 'claude-code', 'mcp.json'), JSON.stringify({ theme: 'dark', mcpServers: { existing: { command: 'foo' } } }, null, 2)],
      [path.join(cfgDir, 'claude-desktop', 'claude_desktop_config.json'), JSON.stringify({ mcpServers: { other: { command: 'bar' } } }, null, 2)],
      [path.join(cfgDir, 'codex', 'config.toml'), '# User comment\nmodel = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other-mcp"\n'],
      [path.join(cfgDir, 'antigravity', 'mcp_config.json'), JSON.stringify({ mcpServers: { keepme: { command: 'baz' } } }, null, 2)],
      [path.join(cfgDir, 'chatgpt', 'flowcyto_connector.md'), '# My Existing ChatGPT Notes\nKeep this note.\n'],
      [path.join(cfgDir, 'cursor', 'mcp.json'), JSON.stringify({ mcpServers: { c1: { command: 'cur' } } }, null, 2)],
      [path.join(cfgDir, 'windsurf', 'mcp_config.json'), JSON.stringify({ mcpServers: { w1: { command: 'ws' } } }, null, 2)],
      [path.join(cfgDir, 'gemini-cli', 'settings.json'), JSON.stringify({ mcpServers: { g1: { command: 'gem' } } }, null, 2)],
      [path.join(cfgDir, 'vscode', 'mcp.json'), JSON.stringify({ servers: { existing: { type: 'stdio', command: 'vsc' } } }, null, 2)],
    ];
    for (const [fp, content] of preFiles) {
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      fs.writeFileSync(fp, content, 'utf8');
    }

    // Dry-run does not modify files
    const dryRes = runFlowCyto(['install-agent', '--target', 'all', '--config-dir', cfgDir, '--dry-run', '--json']);
    expect(dryRes.status).toBe(0);
    expect(JSON.parse(dryRes.stdout).results.every((r: any) => r.action === 'dry-run')).toBe(true);

    // Real install merges non-destructively and writes .bak for every pre-existing config
    const instRes = runFlowCyto(['install-agent', '--target', 'all', '--config-dir', cfgDir, '--json']);
    expect(instRes.status).toBe(0);
    const instJson = JSON.parse(instRes.stdout);
    expect(instJson.results).toHaveLength(9);

    for (const r of instJson.results) {
      expect(r.action).toBe('updated');
      expect(r.backupPath).toMatch(/\.bak$/);
      expect(fs.existsSync(r.backupPath)).toBe(true);
    }

    // Verify existing keys/comments/notes survived alongside flowcyto AND executable absolute node + mcp entrypoint + --workspace-root
    const cc = JSON.parse(fs.readFileSync(preFiles[0][0], 'utf8'));
    expect(cc.theme).toBe('dark');
    expect(cc.mcpServers.existing.command).toBe('foo');
    expect(cc.mcpServers.flowcyto.command).toBe(process.execPath);
    expect(cc.mcpServers.flowcyto.args[0]).toMatch(/mcp-server.*index\.js$/);
    expect(cc.mcpServers.flowcyto.args).toContain('--workspace-root');
    expect(cc.mcpServers.flowcyto.env.FLOWCYTO_WS_PORT).toBe('47831');
    expect(cc.mcpServers.flowcyto.env.FLOWCYTO_WS_URL).toBe('ws://127.0.0.1:47831');

    const cd = JSON.parse(fs.readFileSync(preFiles[1][0], 'utf8'));
    expect(cd.mcpServers.other.command).toBe('bar');
    expect(cd.mcpServers.flowcyto.command).toBe(process.execPath);
    expect(cd.mcpServers.flowcyto.args).toContain('--workspace-root');

    const codex = fs.readFileSync(preFiles[2][0], 'utf8');
    expect(codex).toContain('# User comment');
    expect(codex).toContain('[mcp_servers.other]');
    expect(codex).toContain('[mcp_servers.flowcyto]');
    expect(codex).toContain(`command = ${JSON.stringify(process.execPath)}`);
    expect(codex).toContain('--workspace-root');
    expect(codex).toContain('FLOWCYTO_WS_PORT = "47831"');
    expect(codex).toContain('FLOWCYTO_WS_URL = "ws://127.0.0.1:47831"');

    const antigravityCfg = JSON.parse(fs.readFileSync(preFiles[3][0], 'utf8'));
    expect(antigravityCfg.mcpServers.keepme.command).toBe('baz');
    expect(antigravityCfg.mcpServers.flowcyto.command).toBe(process.execPath);

    const gpt = fs.readFileSync(preFiles[4][0], 'utf8');
    expect(gpt).toContain('Keep this note.');
    expect(gpt).toContain('http://127.0.0.1:47832/mcp');

    const vsc = JSON.parse(fs.readFileSync(preFiles[8][0], 'utf8'));
    expect(vsc.servers.existing.command).toBe('vsc');
    expect(vsc.servers.flowcyto.type).toBe('stdio');
    expect(vsc.servers.flowcyto.command).toBe(process.execPath);
    expect(vsc.servers.flowcyto.args).toContain('--workspace-root');
  });

  it('returns deterministic exit code 2 on invalid commands or schema errors and works via symlinked bin', () => {
    const unknown = runFlowCyto(['nonexistent-cmd', '--json']);
    expect(unknown.status).toBe(2);
    expect(JSON.parse(unknown.stdout).exitCode).toBe(2);

    const badTarget = runFlowCyto(['install-agent', '--target', 'invalid-agent', '--json']);
    expect(badTarget.status).toBe(2);
    expect(JSON.parse(badTarget.stdout).error).toMatch(/Unknown --target/);

    // Verify symlinked bin execution (mirrors node_modules/.bin/flowcyto & npx flowcyto)
    const tmp = makeTmp('flowcyto-cli-binlink-');
    const binLink = path.join(tmp, 'flowcyto-link.js');
    fs.symlinkSync(CLI_BIN, binLink);
    const verRes = spawnSync(process.execPath, [binLink, '--version', '--json'], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(verRes.status).toBe(0);
    expect(JSON.parse(verRes.stdout).version).toBe('0.1.17');
  });

  it('supports cell-cycle, proliferation, bead-assay, compensation-aware stats/apply-template, gate --propose --fmo/--unstained, and 7-arg Git diff driver', () => {
    const tmp = makeTmp('flowcyto-cli-assays-');

    // 1. Assay subcommands: cell-cycle, proliferation, bead-assay
    const ccFixture = generateCellCycleAndProliferationFixture(1200);
    const ccPath = path.join(tmp, 'cell_cycle_cfse.fcs');
    fs.writeFileSync(ccPath, Object.values(ccFixture.files)[0]);

    const ccRes = runFlowCyto(['cell-cycle', ccPath, '--json']);
    expect(ccRes.status).toBe(0);
    const ccJson = JSON.parse(ccRes.stdout);
    expect(ccJson.pctG0G1).toBeGreaterThan(20);
    expect(ccJson.g2g1Ratio).toBeGreaterThan(1.5);
    expect(ccJson.g2g1Ratio).toBeLessThan(2.5);

    const prolifRes = runFlowCyto(['proliferation', ccPath, '--json']);
    expect(prolifRes.status).toBe(0);
    const prolifJson = JSON.parse(prolifRes.stdout);
    expect(prolifJson.generations.length).toBeGreaterThanOrEqual(4);
    expect(prolifJson.divisionIndex).toBeGreaterThan(0);

    const beadFixture = generateMultiplexBeadFixture(1200);
    const beadPath = path.join(tmp, 'legendplex_6plex.fcs');
    fs.writeFileSync(beadPath, Object.values(beadFixture.files)[0]);

    const beadRes = runFlowCyto(['bead-assay', beadPath, '--analyte-count', '6', '--json']);
    expect(beadRes.status).toBe(0);
    const beadJson = JSON.parse(beadRes.stdout);
    expect(beadJson.analytes.length).toBeGreaterThanOrEqual(4);

    // 2. gate --propose with --fmo and --unstained + compensation-aware stats & apply-template (--raw toggle)
    const pbmc = generatePbmcStarterBundle(800);
    const healthyPath = path.join(tmp, 'PBMC_Healthy_Donor1.fcs');
    const fmoPath = path.join(tmp, 'FMO_CCR7_BV605.fcs');
    const unstainedPath = path.join(tmp, 'Comp_Unstained.fcs');
    const ws1Path = path.join(tmp, 'study_v1.flowcyto.json');
    fs.writeFileSync(healthyPath, pbmc.files['PBMC_Healthy_Donor1.fcs']);
    fs.writeFileSync(fmoPath, pbmc.files['FMO_CCR7_BV605.fcs']);
    fs.writeFileSync(unstainedPath, pbmc.files['Unstained_Control.fcs']);

    const proposeFmoRes = runFlowCyto([
      'gate',
      healthyPath,
      '--propose',
      '--fmo',
      fmoPath,
      '--unstained',
      unstainedPath,
      '--workspace',
      ws1Path,
      '--json',
    ]);
    expect(proposeFmoRes.status).toBe(0);
    const proposeFmoJson = JSON.parse(proposeFmoRes.stdout);
    expect(proposeFmoJson.proposedCount).toBeGreaterThan(0);

    const statsCompRes = runFlowCyto(['stats', healthyPath, '--workspace', ws1Path, '--json']);
    expect(statsCompRes.status).toBe(0);
    expect(JSON.parse(statsCompRes.stdout).samples[0].compensated).toBe(true);

    const statsRawRes = runFlowCyto(['stats', healthyPath, '--workspace', ws1Path, '--raw', '--json']);
    expect(statsRawRes.status).toBe(0);
    expect(JSON.parse(statsRawRes.stdout).samples[0].compensated).toBe(false);

    const tmplCompRes = runFlowCyto([
      'apply-template',
      healthyPath,
      '--template',
      'pbmc-10color-standard',
      '--json',
    ]);
    expect(tmplCompRes.status).toBe(0);
    expect(JSON.parse(tmplCompRes.stdout).samples[0].compensated).toBe(true);

    const tmplRawRes = runFlowCyto([
      'apply-template',
      healthyPath,
      '--template',
      'pbmc-10color-standard',
      '--raw',
      '--json',
    ]);
    expect(tmplRawRes.status).toBe(0);
    expect(JSON.parse(tmplRawRes.stdout).samples[0].compensated).toBe(false);

    // 3. 7-argument Git external diff driver invocation (temp files without .json suffix!)
    const wsObj = JSON.parse(fs.readFileSync(ws1Path, 'utf8'));
    const wsObj2 = {
      ...wsObj,
      gates: [
        ...wsObj.gates,
        {
          id: 'git_added_gate',
          name: 'Git Added Gate',
          parentId: null,
          type: 'range',
          xChannel: 'FSC-A',
          min: 0.1,
          max: 0.9,
          coordinateSpace: 'display',
        },
      ],
    };
    const oldTmpBlob = path.join(tmp, 'git_old_blob_tmp');
    const newTmpBlob = path.join(tmp, 'git_new_blob_tmp');
    fs.writeFileSync(oldTmpBlob, JSON.stringify(wsObj, null, 2), 'utf8');
    fs.writeFileSync(newTmpBlob, JSON.stringify(wsObj2, null, 2), 'utf8');

    const gitDiffRes = runFlowCyto([
      'diff',
      'studies/pbmc.flowcyto.json',
      oldTmpBlob,
      '1111111111111111111111111111111111111111',
      '100644',
      newTmpBlob,
      '2222222222222222222222222222222222222222',
      '100644',
      '--json',
    ]);
    expect(gitDiffRes.status).toBe(0);
    const gitDiffJson = JSON.parse(gitDiffRes.stdout);
    expect(gitDiffJson.equal).toBe(false);
    expect(gitDiffJson.addedGates).toContain('git_added_gate');
  });

  it('executes analyze, compare, diagnose, notion export, and schema commands cleanly', () => {
    const tmp = makeTmp('flowcyto-cli-agentic-');
    const pbmc = generatePbmcStarterBundle(400);
    const healthyPath = path.join(tmp, 'PBMC_Healthy_Donor1.fcs');
    const stimPath = path.join(tmp, 'PBMC_Stimulated_Donor1.fcs');
    const wsPath = path.join(tmp, 'study.flowcyto.json');
    fs.writeFileSync(healthyPath, pbmc.files['PBMC_Healthy_Donor1.fcs']);
    fs.writeFileSync(stimPath, pbmc.files['PBMC_Stimulated_Donor1.fcs']);

    const analyzeRes = runFlowCyto(['analyze', healthyPath, stimPath, '--workspace', wsPath, '--json']);
    expect(analyzeRes.status).toBe(0);
    const analyzeJson = JSON.parse(analyzeRes.stdout);
    expect(analyzeJson.gateCount).toBeGreaterThanOrEqual(6);
    expect(fs.existsSync(wsPath)).toBe(true);

    const compareRes = runFlowCyto([
      'compare',
      healthyPath,
      stimPath,
      '--workspace',
      wsPath,
      '--baseline',
      'Healthy',
      '--treatment',
      'Stimulated',
      '--json',
    ]);
    expect(compareRes.status).toBe(0);
    expect(JSON.parse(compareRes.stdout).topShifts.length).toBeGreaterThan(0);

    const diagRes = runFlowCyto(['diagnose', healthyPath, '--json']);
    expect(diagRes.status).toBe(0);
    expect(JSON.parse(diagRes.stdout).score).toBeGreaterThan(0);

    const mdOut = path.join(tmp, 'report.md');
    const notionMdRes = runFlowCyto([
      'notion',
      'export',
      healthyPath,
      stimPath,
      '--workspace',
      wsPath,
      '--title',
      'CLI Notion Report',
      '--out',
      mdOut,
      '--json',
    ]);
    expect(notionMdRes.status).toBe(0);
    expect(fs.readFileSync(mdOut, 'utf8')).toContain('# CLI Notion Report');

    const jsonOut = path.join(tmp, 'report.notion.json');
    const notionJsonRes = runFlowCyto([
      'notion',
      'export',
      healthyPath,
      '--workspace',
      wsPath,
      '--format',
      'json',
      '--parent-page',
      '1234567890abcdef1234567890abcdef',
      '--out',
      jsonOut,
      '--json',
    ]);
    expect(notionJsonRes.status).toBe(0);
    expect(JSON.parse(fs.readFileSync(jsonOut, 'utf8')).payload.parent.page_id).toBe(
      '12345678-90ab-cdef-1234-567890abcdef',
    );

    const schemaRes = runFlowCyto(['schema', 'analyze_study', '--json']);
    expect(schemaRes.status).toBe(0);
    const schemaJson = JSON.parse(schemaRes.stdout);
    expect(schemaJson.name).toBe('analyze_study');
    expect(schemaJson.inputSchema.type).toBe('object');
    expect(schemaJson.inputSchema.properties).toBeDefined();

    const verifyRes = runFlowCyto(['verify', healthyPath, '--workspace', wsPath, '--repeats', '3', '--json']);
    expect(verifyRes.status).toBe(0);
    const verifyJson = JSON.parse(verifyRes.stdout);
    expect(verifyJson.passed).toBe(true);
    expect(verifyJson.results).toHaveLength(1);
    expect(verifyJson.results[0].fileSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyJson.results[0].datasetSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyJson.results[0].recipeSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyJson.results[0].checks.deterministicRepeat.maxEventDrift).toBe(0);
    expect(verifyJson.results[0].checks.workspaceJsonRoundtrip.maxEventDrift).toBe(0);
    expect(verifyJson.results[0].checks.gatingMlRoundtrip.maxEventDrift).toBe(0);

    // P0-FC-6: CLI stats --exclude-qc and plot --exclude-qc emit identical maskDigest
    const statsQcRes = runFlowCyto(['stats', healthyPath, '--workspace', wsPath, '--exclude-qc', '--json']);
    expect(statsQcRes.status).toBe(0);
    const statsQcJson = JSON.parse(statsQcRes.stdout);
    const firstGate = statsQcJson.samples[0].stats.find((r: any) => r.gateId !== 'root');
    expect(firstGate.maskDigest).toMatch(/^[0-9a-f]{64}$/);

    const plotQcRes = runFlowCyto([
      'plot',
      healthyPath,
      '--workspace',
      wsPath,
      '--x',
      'FSC-A',
      '--y',
      'SSC-A',
      '--gate',
      firstGate.gateId,
      '--exclude-qc',
      '--format',
      'svg',
      '--json',
    ]);
    expect(plotQcRes.status).toBe(0);
    const plotQcJson = JSON.parse(plotQcRes.stdout);
    expect(plotQcJson.excludeQc).toBe(true);
    expect(plotQcJson.maskDigest).toBe(firstGate.maskDigest);

    // Pre-gated + compensated FCS 3.1 export (single-file, --raw, and batch directory)
    const gatedCompPath = path.join(tmp, 'gated_comp.fcs');
    const convCompRes = runFlowCyto([
      'convert',
      healthyPath,
      '--to',
      'fcs31',
      '--workspace',
      wsPath,
      '--gate',
      firstGate.gateId,
      '--exclude-qc',
      '--out',
      gatedCompPath,
      '--json',
    ]);
    expect(convCompRes.status).toBe(0);
    const convCompJson = JSON.parse(convCompRes.stdout);
    expect(convCompJson.eventCount).toBe(firstGate.count);
    expect(convCompJson.gateId).toBe(firstGate.gateId);
    expect(convCompJson.excludeQc).toBe(true);
    expect(convCompJson.compensated).toBe(true);
    expect(convCompJson.maskDigest).toBe(firstGate.maskDigest);

    const parsedComp = parseFcs(fs.readFileSync(gatedCompPath));
    expect(parsedComp.version).toBe('FCS3.1');
    expect(parsedComp.dataType).toBe('F');
    expect(parsedComp.eventCount).toBe(firstGate.count);
    expect(parsedComp.spillover).toBeUndefined();
    expect(parsedComp.keywords.FLOWCYTO_COMPENSATED).toBe('true');
    expect(parsedComp.keywords.FLOWCYTO_GATE_ID).toBe(firstGate.gateId);
    expect(parsedComp.keywords.FLOWCYTO_QC_FILTERED).toBe('true');

    // --raw preserves raw detector values & embedded $SPILLOVER while keeping exact gated mask
    const gatedRawPath = path.join(tmp, 'gated_raw.fcs');
    const convRawRes = runFlowCyto([
      'convert',
      healthyPath,
      '--to',
      'fcs31',
      '--workspace',
      wsPath,
      '--gate',
      firstGate.gateId,
      '--exclude-qc',
      '--raw',
      '--out',
      gatedRawPath,
      '--json',
    ]);
    expect(convRawRes.status).toBe(0);
    const convRawJson = JSON.parse(convRawRes.stdout);
    expect(convRawJson.eventCount).toBe(firstGate.count);
    expect(convRawJson.compensated).toBe(false);
    expect(convRawJson.maskDigest).toBe(firstGate.maskDigest);
    const parsedRaw = parseFcs(fs.readFileSync(gatedRawPath));
    expect(parsedRaw.eventCount).toBe(firstGate.count);
    expect(parsedRaw.spillover).toBeDefined();

    // Batch export across multiple FCS files into an output directory
    const batchDir = path.join(tmp, 'batch_gated_fcs');
    const batchRes = runFlowCyto([
      'convert',
      healthyPath,
      stimPath,
      '--to',
      'fcs31',
      '--workspace',
      wsPath,
      '--gate',
      firstGate.gateId,
      '--exclude-qc',
      '--out',
      batchDir,
      '--json',
    ]);
    expect(batchRes.status).toBe(0);
    const batchJson = JSON.parse(batchRes.stdout);
    expect(batchJson.count).toBe(2);
    for (const entry of batchJson.samples) {
      expect(fs.existsSync(entry.outputFile)).toBe(true);
      const parsed = parseFcs(fs.readFileSync(entry.outputFile));
      expect(parsed.eventCount).toBe(entry.eventCount);
      expect(parsed.keywords.FLOWCYTO_COMPENSATED).toBe('true');
      expect(parsed.keywords.FLOWCYTO_GATE_ID).toBe(firstGate.gateId);
    }

    // CLI stats --format osi-handoff-v2 reports compensationQc.applied=true when compensated, and false under --raw
    const cliHandoffComp = runFlowCyto([
      'stats',
      healthyPath,
      '--workspace',
      wsPath,
      '--format',
      'osi-handoff-v2',
      '--json',
    ]);
    expect(cliHandoffComp.status).toBe(0);
    const cliHandoffCompJson = JSON.parse(cliHandoffComp.stdout);
    expect(cliHandoffCompJson.envelope.schemaVersion).toBe('osi-handoff-v2');
    expect(cliHandoffCompJson.table.compensationQc.applied).toBe(true);

    const cliHandoffRaw = runFlowCyto([
      'stats',
      healthyPath,
      '--workspace',
      wsPath,
      '--raw',
      '--format',
      'osi-handoff-v2',
      '--json',
    ]);
    expect(cliHandoffRaw.status).toBe(0);
    const cliHandoffRawJson = JSON.parse(cliHandoffRaw.stdout);
    expect(cliHandoffRawJson.table.compensationQc.applied).toBe(false);
    expect(cliHandoffRawJson.table.compensationQc.conditionNumber).toBeNull();
  });

  it('preserves exact compensated gate counts across convert --to wsp -> migrate -> verify on native gates without compensationRef', () => {
    const tmp = makeTmp('flowcyto-cli-wsp-comp-rt-');
    const nPerPop = 1200;
    const n = nPerPop * 2;
    const spillover: SpilloverMatrixData = {
      channels: ['FITC-A', 'PE-A', 'APC-A'],
      matrix: [
        [1, 0.5, 0],
        [0, 1, 0.4],
        [0, 0, 1],
      ],
      sourceKeyword: '$SPILLOVER',
    };

    const fsc = new Float32Array(n);
    const ssc = new Float32Array(n);
    const fitc = new Float32Array(n);
    const pe = new Float32Array(n);
    const apc = new Float32Array(n);
    const jitter = (idx: number, salt: number): number => {
      const x = Math.sin((idx + 1) * 12.9898 + salt * 78.233) * 43758.5453;
      return (x - Math.floor(x)) * 2 - 1;
    };

    for (let i = 0; i < nPerPop; i++) {
      const fComp = 40_000 + 2_000 * jitter(i, 1);
      const pComp = 2_000 + 200 * jitter(i, 2);
      const aComp = 15_000 + 1_000 * jitter(i, 3);
      fsc[i] = 120_000 + 5_000 * jitter(i, 4);
      ssc[i] = 60_000 + 3_000 * jitter(i, 5);
      fitc[i] = fComp;
      pe[i] = 0.5 * fComp + pComp;
      apc[i] = 0.4 * pComp + aComp;
    }
    for (let i = nPerPop; i < n; i++) {
      const fComp = 1_000 + 100 * jitter(i, 6);
      const pComp = 50_000 + 2_000 * jitter(i, 7);
      const aComp = 500 + 100 * jitter(i, 8);
      fsc[i] = 130_000 + 5_000 * jitter(i, 9);
      ssc[i] = 70_000 + 3_000 * jitter(i, 10);
      fitc[i] = fComp;
      pe[i] = 0.5 * fComp + pComp;
      apc[i] = 0.4 * pComp + aComp;
    }

    const rawDs: FcsDataset = {
      version: 'FCS3.1',
      sampleName: 'CompRoundtrip.fcs',
      modality: 'conventional',
      eventCount: n,
      byteOrder: 'LE',
      dataType: 'F',
      delimiter: '/',
      channels: [
        { index: 1, name: 'FSC-A', stain: '', label: 'FSC-A', range: 262144, bits: 32, amplification: [0, 0], gain: 1, isScatterOrTime: true },
        { index: 2, name: 'SSC-A', stain: '', label: 'SSC-A', range: 262144, bits: 32, amplification: [0, 0], gain: 1, isScatterOrTime: true },
        { index: 3, name: 'FITC-A', stain: 'CD3', label: 'CD3 (FITC-A)', range: 262144, bits: 32, amplification: [0, 0], gain: 1, isScatterOrTime: false },
        { index: 4, name: 'PE-A', stain: 'CD4', label: 'CD4 (PE-A)', range: 262144, bits: 32, amplification: [0, 0], gain: 1, isScatterOrTime: false },
        { index: 5, name: 'APC-A', stain: 'CD45', label: 'CD45 (APC-A)', range: 262144, bits: 32, amplification: [0, 0], gain: 1, isScatterOrTime: false },
      ],
      columns: [fsc, ssc, fitc, pe, apc],
      keywords: { $FIL: 'CompRoundtrip.fcs', $TOT: String(n) },
      spillover,
    };

    const fcsPath = path.join(tmp, 'CompRoundtrip.fcs');
    fs.writeFileSync(fcsPath, writeFcs(rawDs, { version: 'FCS3.1' }));

    const origWs = createEmptyWorkspace('Comp WSP Roundtrip');
    const gates: GateNode[] = [
      {
        id: 'g_cells',
        name: 'Cells',
        parentId: null,
        type: 'polygon',
        xChannel: 'FSC-A',
        yChannel: 'SSC-A',
        vertices: [
          [80_000, 30_000],
          [170_000, 30_000],
          [170_000, 100_000],
          [80_000, 100_000],
        ],
        coordinateSpace: 'raw',
      },
      {
        id: 'g_cd4',
        name: 'CD4+',
        parentId: 'g_cells',
        type: 'rectangle',
        xChannel: 'FITC-A',
        yChannel: 'PE-A',
        xMin: 25_000,
        xMax: 55_000,
        yMin: 0,
        yMax: 5_000,
        coordinateSpace: 'raw',
      },
      {
        id: 'g_apc_q1',
        name: 'APC+ PE- Q1',
        parentId: 'g_cells',
        type: 'quadrant',
        xChannel: 'PE-A',
        yChannel: 'APC-A',
        cx: 10_000,
        cy: 10_000,
        region: 'Q1',
        coordinateSpace: 'raw',
      },
      {
        id: 'g_raw_pe',
        name: 'Uncomp PE',
        parentId: 'g_cells',
        type: 'range',
        xChannel: 'PE-A',
        min: 18_000,
        max: 26_000,
        compensationRef: 'uncompensated',
        coordinateSpace: 'raw',
      },
    ];
    origWs.gates = gates;
    origWs.compensationMatrices = [
      buildCompensationMatrix(spillover, 'comp_orig', 'Synthetic Comp Matrix'),
    ];
    origWs.transforms = {
      'FSC-A': { type: 'linear', min: 0, max: 262144 },
      'SSC-A': { type: 'linear', min: 0, max: 262144 },
      'FITC-A': { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
      'PE-A': { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
      'APC-A': { type: 'logicle', T: 262144, W: 0.5, M: 4.5, A: 0 },
    };

    const origWsPath = path.join(tmp, 'orig.flowcyto.json');
    fs.writeFileSync(origWsPath, serializeWorkspaceJson(origWs), 'utf8');

    // 1. Baseline verify on original workspace
    const origVerify = runFlowCyto(['verify', fcsPath, '--workspace', origWsPath, '--json']);
    expect(origVerify.status).toBe(0);
    const origVerifyJson = JSON.parse(origVerify.stdout);
    expect(origVerifyJson.passed).toBe(true);
    const origCounts = new Map<string, number>(
      origVerifyJson.results[0].populations.map((p: { gateId: string; count: number }) => [p.gateId, p.count]),
    );
    expect(origCounts.get('g_cells')).toBe(2400);
    expect(origCounts.get('g_cd4')).toBe(1200);
    expect(origCounts.get('g_apc_q1')).toBe(1200);
    expect(origCounts.get('g_raw_pe')).toBe(1200);

    // 2. convert --to wsp
    const wspPath = path.join(tmp, 'export.wsp');
    const convRes = runFlowCyto(['convert', fcsPath, '--workspace', origWsPath, '--to', 'wsp', '--out', wspPath, '--json']);
    expect(convRes.status).toBe(0);
    const wspText = fs.readFileSync(wspPath, 'utf8');
    expect(wspText).toContain('Comp-FITC-A');
    expect(wspText).toContain('Comp-PE-A');
    expect(wspText).toContain('Comp-APC-A');
    expect(wspText).not.toContain('Comp-Comp-');

    // 3. migrate .wsp -> .flowcyto.json
    const migWsPath = path.join(tmp, 'migrated.flowcyto.json');
    const migRes = runFlowCyto(['migrate', wspPath, '--out', migWsPath, '--json']);
    expect(migRes.status).toBe(0);
    expect(JSON.parse(migRes.stdout).importedGates).toBe(gates.length);

    // 4. verify migrated workspace against original raw FCS
    const migVerify = runFlowCyto(['verify', fcsPath, '--workspace', migWsPath, '--json']);
    expect(migVerify.status).toBe(0);
    const migVerifyJson = JSON.parse(migVerify.stdout);
    expect(migVerifyJson.passed).toBe(true);
    const migCounts = new Map<string, number>(
      migVerifyJson.results[0].populations.map((p: { gateId: string; count: number }) => [p.gateId, p.count]),
    );
    for (const g of gates) {
      expect(migCounts.get(g.id)).toBe(origCounts.get(g.id));
    }
  });
});
