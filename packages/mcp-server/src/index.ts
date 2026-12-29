#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { startHttpMcpServer, startStdioMcpServer } from './server.js';
import { validateSafeWorkspaceRoot } from './security.js';
import {
  createWsBridgeOrRelay,
  resolveWsBridgeEndpoint,
  type WsBridgeBroadcaster,
} from './ws-bridge.js';

export * from './security.js';
export * from './ws-bridge.js';
export * from './server.js';

function resolveRealPathSafe(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function parsePortFlag(raw: string, flagName: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid port for ${flagName}: "${raw}"`);
  }
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`Port for ${flagName} must be between 1 and 65535, got "${raw}"`);
  }
  return n;
}

function formatUrlHost(host: string): string {
  const clean = host.replace(/^\[|\]$/g, '');
  return clean.includes(':') ? `[${clean}]` : clean;
}

export async function runMcpCli(argv: string[]): Promise<void> {
  const valueFlags = new Set([
    '--token',
    '--token-file',
    '--ws-token',
    '--port',
    '--ws-port',
    '--ws-url',
    '--workspace-root',
    '--privacy-tier',
  ]);
  const flagValues = new Map<string, string>();
  const boolFlags = new Set<string>();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') break;
    if (!arg.startsWith('--')) continue;
    const eqIdx = arg.indexOf('=');
    if (eqIdx > 2) {
      const flag = arg.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      if (valueFlags.has(flag)) {
        flagValues.set(flag, val);
      }
      continue;
    }
    if (valueFlags.has(arg)) {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        throw new Error(`Missing value for ${arg}`);
      }
      flagValues.set(arg, argv[++i]);
      continue;
    }
    boolFlags.add(arg);
  }

  const rawToken = flagValues.get('--token');
  if (rawToken !== undefined && rawToken.trim().length === 0) {
    throw new Error('--token must not be empty');
  }

  const isHttp = boolFlags.has('--http');
  const rawPort = flagValues.get('--port');
  const port = rawPort !== undefined ? parsePortFlag(rawPort, '--port') : 47832;
  const rawWsPort = flagValues.get('--ws-port');
  const wsPort = rawWsPort !== undefined ? parsePortFlag(rawWsPort, '--ws-port') : undefined;
  const rawWsUrl = flagValues.get('--ws-url');
  if (rawWsUrl !== undefined && rawWsUrl.trim().length === 0) {
    throw new Error('--ws-url must not be empty');
  }
  const rawWorkspaceRoot = flagValues.get('--workspace-root');
  if (rawWorkspaceRoot !== undefined && rawWorkspaceRoot.trim().length === 0) {
    throw new Error('--workspace-root must not be empty');
  }

  const wsEndpoint = resolveWsBridgeEndpoint({
    port: wsPort,
    wsUrl: rawWsUrl,
  });
  const allowUnsafeWorkspaceRoot =
    boolFlags.has('--allow-unsafe-workspace-root') ||
    process.env.FLOWCYTO_ALLOW_UNSAFE_WORKSPACE_ROOT === '1';
  const workspaceRoot = validateSafeWorkspaceRoot(rawWorkspaceRoot ?? process.cwd(), {
    allowUnsafeWorkspaceRoot,
  });
  const hasEnvToken = Object.prototype.hasOwnProperty.call(process.env, 'FLOWCYTO_MCP_TOKEN');
  const token = rawToken ?? (hasEnvToken ? process.env.FLOWCYTO_MCP_TOKEN : undefined);
  const rawTokenFile = flagValues.get('--token-file');
  const rawWsToken = flagValues.get('--ws-token') ?? process.env.FLOWCYTO_WS_TOKEN;
  const rawPrivacyTier = flagValues.get('--privacy-tier') ?? process.env.FLOWCYTO_PRIVACY_TIER;
  const privacyTier =
    rawPrivacyTier === 'open_local_default' || rawPrivacyTier === 'summary_only'
      ? rawPrivacyTier
      : 'summary_only';
  const noWs = boolFlags.has('--no-ws');
  const explicitNoFixtures =
    boolFlags.has('--no-fixtures') ||
    process.env.FLOWCYTO_NO_FIXTURES === '1' ||
    process.env.FLOWCYTO_NO_FIXTURES === 'true';
  const explicitDemo =
    boolFlags.has('--demo') ||
    process.env.FLOWCYTO_DEMO === '1' ||
    process.env.FLOWCYTO_DEMO === 'true';
  // P0-FC-2: Default to empty session; preload synthetic fixtures ONLY on explicit --demo / FLOWCYTO_DEMO=1 opt-in.
  const preloadStarterFixture = !explicitNoFixtures && explicitDemo;

  if (isHttp && token !== undefined && token.trim().length === 0) {
    throw new Error('FLOWCYTO_MCP_TOKEN must not be empty');
  }

  let wsBridge: WsBridgeBroadcaster | undefined;
  if (!noWs) {
    try {
      const wsTokenFile = path.join(workspaceRoot, '.flowcyto-ws.token');
      const resolved = await createWsBridgeOrRelay({
        host: wsEndpoint.host,
        port: wsEndpoint.port,
        token: rawWsToken,
        tokenFile: rawWsToken ? undefined : wsTokenFile,
      });
      wsBridge = resolved.bridge;
      const wsDisplayHost = formatUrlHost(resolved.host);
      if (resolved.mode === 'server') {
        process.stderr.write(
          `[flowcyto-mcp] Canvas WS bridge listening on ws://${wsDisplayHost}:${resolved.port} (token: ${rawWsToken ? 'provided' : wsTokenFile})\n`,
        );
      } else {
        process.stderr.write(
          `[flowcyto-mcp] Canvas WS bridge already hosted on ws://${wsDisplayHost}:${resolved.port}; relaying authenticated live updates in client mode\n`,
        );
      }
    } catch (err) {
      process.stderr.write(
        `[flowcyto-mcp] WS bridge unavailable: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      wsBridge = undefined;
    }
  }

  if (isHttp) {
    const effectiveTokenFile =
      rawTokenFile ?? (token === undefined ? path.join(workspaceRoot, '.flowcyto-mcp.token') : undefined);
    const srv = await startHttpMcpServer({
      port,
      workspaceRoot,
      allowUnsafeWorkspaceRoot,
      token,
      tokenFile: effectiveTokenFile,
      wsBridge,
      preloadStarterFixture,
      privacyTier,
    });
    process.stderr.write(
      `[flowcyto-mcp] Streamable HTTP MCP listening on http://${formatUrlHost(srv.host)}:${srv.port}/mcp (Bearer auth enabled${srv.tokenFile ? `; token file: ${srv.tokenFile}` : ''})\n`,
    );
  } else {
    startStdioMcpServer({
      workspaceRoot,
      allowUnsafeWorkspaceRoot,
      wsBridge,
      preloadStarterFixture,
      privacyTier,
    });
  }
}

const isDirectMain =
  Boolean(process.argv[1]) &&
  resolveRealPathSafe(process.argv[1]) === resolveRealPathSafe(fileURLToPath(import.meta.url));

if (isDirectMain) {
  runMcpCli(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`[flowcyto-mcp] fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
