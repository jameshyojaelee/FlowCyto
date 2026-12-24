import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFcs } from '@flowcyto/cyto-core';
import { generatePbmcStarterBundle } from '@flowcyto/cyto-data';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CanvasWsBridge,
  createWsBridgeOrRelay,
  FlowCytoMcpEngine,
  isAllowedOrigin,
  pushWsBridgeEvent,
  resolveSafeWorkspacePath,
  resolveWsBridgeEndpoint,
  startHttpMcpServer,
  type RunningHttpMcpServer,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_BIN = path.resolve(__dirname, '../dist/index.js');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Connect a raw RFC 6455 WS client to verify live broadcasts and raw header edge cases. */
function connectRawWs(options: {
  port: number;
  rawHeaders?: string[];
  origin?: string;
  token?: string;
}): Promise<{ statusCode: number; socket: net.Socket; messages: unknown[] }> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: options.port });
    let buf = Buffer.alloc(0);
    let upgraded = false;
    const messages: unknown[] = [];

    socket.on('error', reject);
    socket.on('connect', () => {
      const key = crypto.randomBytes(16).toString('base64');
      const lines = options.rawHeaders ?? [
        'GET / HTTP/1.1',
        `Host: 127.0.0.1:${options.port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        ...(options.origin !== undefined ? [`Origin: ${options.origin}`] : []),
        ...(options.token !== undefined ? [`Authorization: Bearer ${options.token}`] : []),
      ];
      socket.write(lines.join('\r\n') + '\r\n\r\n');
    });

    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        const head = buf.subarray(0, end).toString('utf8');
        const m = /^HTTP\/1\.1\s+(\d+)/.exec(head.split('\r\n')[0] ?? '');
        const statusCode = m ? Number(m[1]) : 0;
        buf = buf.subarray(end + 4);
        if (statusCode !== 101) {
          socket.destroy();
          resolve({ statusCode, socket, messages });
          return;
        }
        upgraded = true;
        resolve({ statusCode, socket, messages });
      }
      while (upgraded && buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) break;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) break;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        if (buf.length < off + len) break;
        const body = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (opcode === 0x1) {
          try {
            messages.push(JSON.parse(body.toString('utf8')));
          } catch {
            // ignore
          }
        }
      }
    });
  });
}

describe('@flowcyto/mcp-server', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('validates strict Origin allowlist and path-traversal containment', () => {
    expect(isAllowedOrigin(undefined)).toBe(true);
    expect(isAllowedOrigin('http://localhost:5173')).toBe(true);
    expect(isAllowedOrigin('http://127.0.0.1:5173')).toBe(true);
    expect(isAllowedOrigin('tauri://localhost')).toBe(true);
    expect(isAllowedOrigin('https://tauri.localhost')).toBe(true);

    // P0-FC-3: Arbitrary localhost ports must be rejected
    expect(isAllowedOrigin('http://localhost')).toBe(false);
    expect(isAllowedOrigin('http://127.0.0.1:47831')).toBe(false);
    expect(isAllowedOrigin('http://localhost:8080')).toBe(false);
    expect(isAllowedOrigin('http://localhost.evil.com')).toBe(false);
    expect(isAllowedOrigin('http://127.0.0.1.evil.com')).toBe(false);
    expect(isAllowedOrigin('https://evil.example')).toBe(false);
    expect(isAllowedOrigin('null')).toBe(false);
    expect(isAllowedOrigin('http://localhost:5173, https://evil.example')).toBe(false);
    expect(isAllowedOrigin(['http://localhost:5173', 'https://evil.example'])).toBe(false);

    const tmpRoot = makeTempDir('flowcyto-mcp-sec-');
    const outsideDir = makeTempDir('flowcyto-mcp-out-');
    cleanups.push(() => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    });

    const insideFile = path.join(tmpRoot, 'safe.fcs');
    fs.writeFileSync(insideFile, 'ok');
    expect(resolveSafeWorkspacePath(tmpRoot, 'safe.fcs')).toBe(fs.realpathSync(insideFile));
    expect(() => resolveSafeWorkspacePath(tmpRoot, '../../etc/passwd')).toThrow(/Path traversal/);
    expect(() => resolveSafeWorkspacePath(tmpRoot, '/etc/passwd')).toThrow(/Path traversal/);

    const outsideSecret = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(outsideSecret, 'secret');
    const escapeLink = path.join(tmpRoot, 'escape.fcs');
    fs.symlinkSync(outsideSecret, escapeLink);
    expect(() => resolveSafeWorkspacePath(tmpRoot, 'escape.fcs')).toThrow(/Symlink escape/);

    // Dangling symlink pointing outside rootDir must also be blocked!
    const danglingEscape = path.join(tmpRoot, 'dangling_escape.fcs');
    fs.symlinkSync(path.join(outsideDir, 'nonexistent_target.fcs'), danglingEscape);
    expect(() => resolveSafeWorkspacePath(tmpRoot, 'dangling_escape.fcs')).toThrow(
      /symlink/i,
    );

    // Dangling symlink pointing inside rootDir must also be blocked
    const danglingInternal = path.join(tmpRoot, 'dangling_internal.fcs');
    fs.symlinkSync(path.join(fs.realpathSync(tmpRoot), 'does_not_exist.fcs'), danglingInternal);
    expect(() => resolveSafeWorkspacePath(tmpRoot, 'dangling_internal.fcs')).toThrow(
      /Dangling symlink/,
    );
  });

  it('executes properly when invoked via a symlinked bin (npx / node_modules/.bin)', async () => {
    const tmp = makeTempDir('flowcyto-mcp-binlink-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const binLink = path.join(tmp, 'flowcyto-mcp-link.js');
    fs.symlinkSync(MCP_BIN, binLink);

    const proc = spawn(process.execPath, [binLink, '--no-ws', '--workspace-root', tmp], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    cleanups.push(() => {
      proc.kill();
    });

    const resp = await new Promise<any>((resolve, reject) => {
      let rx = '';
      const timer = setTimeout(() => reject(new Error('Symlinked flowcyto-mcp timed out')), 5000);
      proc.stdout.on('data', (chunk: Buffer) => {
        rx += chunk.toString('utf8');
        if (rx.includes('\n')) {
          clearTimeout(timer);
          resolve(JSON.parse(rx.split('\n')[0]));
        }
      });
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    });
    expect(resp.result.serverInfo.name).toBe('flowcyto-mcp');
  });

  it('runs STDIO JSON-RPC E2E across tools, resources, prompts, and path-traversal blocking', async () => {
    const tmpRoot = makeTempDir('flowcyto-mcp-stdio-');
    cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const proc = spawn(process.execPath, [MCP_BIN, '--no-ws', '--demo', '--workspace-root', tmpRoot], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    cleanups.push(() => {
      proc.kill();
    });

    const responses: any[] = [];
    let rx = '';
    proc.stdout.on('data', (chunk: Buffer) => {
      rx += chunk.toString('utf8');
      const lines = rx.split('\n');
      rx = lines.pop() ?? '';
      for (const l of lines) {
        if (l.trim()) responses.push(JSON.parse(l));
      }
    });

    const sendRpc = async (req: object): Promise<any> => {
      const targetLen = responses.length + 1;
      proc.stdin.write(JSON.stringify(req) + '\n');
      const deadline = Date.now() + 5000;
      while (responses.length < targetLen && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      return responses[responses.length - 1];
    };

    const init = await sendRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    expect(init.result.serverInfo.name).toBe('flowcyto-mcp');

    const toolsList = await sendRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(toolsList.result.tools).toHaveLength(29);
    const toolNames = toolsList.result.tools.map((t: any) => t.name);
    expect(toolNames).toContain('list_files');
    expect(toolNames).toContain('load_folder');
    expect(toolNames).toContain('load_workspace');
    expect(toolNames).toContain('save_workspace');
    expect(toolNames).toContain('analyze_study');
    expect(toolNames).toContain('compare_samples');
    expect(toolNames).toContain('diagnose_panel');
    expect(toolNames).toContain('notion_export');
    expect(toolNames).toContain('notion_publish');
    expect(toolNames).toContain('verify_reproducibility');
    expect(toolNames).toEqual(expect.arrayContaining(['cohort_highdim', 'batch_normalize', 'cohort_stats']));
    expect(toolsList.result.tools.every((t: any) => t.annotations && typeof t.annotations.readOnlyHint === 'boolean')).toBe(true);

    const inspectRes = await sendRpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'inspect', arguments: { sampleId: 'PBMC_Healthy_Donor1.fcs' } },
    });
    expect(inspectRes.result.structuredContent.eventCount).toBe(1500);

    const applyRes = await sendRpc({
      jsonrpc: '2.0',
      id: 31,
      method: 'tools/call',
      params: {
        name: 'apply_template',
        arguments: { sampleId: 'PBMC_Healthy_Donor1.fcs', templateId: 'pbmc-10color-standard' },
      },
    });
    expect(applyRes.result.structuredContent.appliedGates).toBeGreaterThan(0);

    const verifyRes = await sendRpc({
      jsonrpc: '2.0',
      id: 32,
      method: 'tools/call',
      params: {
        name: 'verify_reproducibility',
        arguments: { sampleId: 'PBMC_Healthy_Donor1.fcs', repeats: 3 },
      },
    });
    expect(verifyRes.result.structuredContent.passed).toBe(true);
    expect(verifyRes.result.structuredContent.checks.deterministicRepeat.maxEventDrift).toBe(0);
    expect(verifyRes.result.structuredContent.checks.workspaceJsonRoundtrip.maxEventDrift).toBe(0);
    expect(verifyRes.result.structuredContent.checks.gatingMlRoundtrip.maxEventDrift).toBe(0);
    expect(verifyRes.result.structuredContent.recipeSha256).toMatch(/^[0-9a-f]{64}$/);

    const resList = await sendRpc({ jsonrpc: '2.0', id: 4, method: 'resources/list' });
    expect(resList.result.resources).toHaveLength(7);
    expect(resList.result.resources.map((r: any) => r.uri)).toContain('flowcyto://templates');
    expect(resList.result.resources.map((r: any) => r.uri)).toContain('flowcyto://workspace/summary');

    const resRead = await sendRpc({
      jsonrpc: '2.0',
      id: 5,
      method: 'resources/read',
      params: { uri: 'flowcyto://fluorophores' },
    });
    expect(JSON.parse(resRead.result.contents[0].text).length).toBeGreaterThanOrEqual(25);

    const promptsList = await sendRpc({ jsonrpc: '2.0', id: 6, method: 'prompts/list' });
    expect(promptsList.result.prompts).toHaveLength(5);

    const promptGet = await sendRpc({
      jsonrpc: '2.0',
      id: 7,
      method: 'prompts/get',
      params: { name: 'fmo-gating-audit', arguments: { channel: 'BV605-A' } },
    });
    expect(promptGet.result.messages[0].content.text).toContain('BV605-A');

    // Path traversal blocked via STDIO too
    const travRes = await sendRpc({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'inspect', arguments: { filePath: '../../etc/passwd' } },
    });
    expect(travRes.error).toBeDefined();
    expect(travRes.error.code).toBe(-32003);
    expect(travRes.error.message).toMatch(/traversal/i);
  });

  it('enforces Streamable HTTP auth, strict Origin/Host, payload caps, and live WS :47831 bridge sync', async () => {
    const tmpRoot = makeTempDir('flowcyto-mcp-http-');
    const pbmc = generatePbmcStarterBundle(400);
    fs.writeFileSync(path.join(tmpRoot, 'local.fcs'), pbmc.files['PBMC_Stimulated_Donor1.fcs']);

    const bridge = new CanvasWsBridge({ port: 0, maxPayloadBytes: 2048 });
    const wsPort = await bridge.start();
    const httpSrv: RunningHttpMcpServer = await startHttpMcpServer({
      port: 0,
      workspaceRoot: tmpRoot,
      token: 'secret-test-token',
      maxBodyBytes: 4096,
      wsBridge: bridge,
    });

    cleanups.push(async () => {
      await httpSrv.close();
      await bridge.stop();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    // 1. WS Bridge security: reject evil, spoofed localhost, null, and duplicate Origin headers with 403
    for (const badOrigin of [
      'https://evil.example',
      'http://localhost.evil.com',
      'http://127.0.0.1.evil.com',
      'null',
    ]) {
      const badRes = await pushWsBridgeEvent(
        { type: 'ping' },
        { port: wsPort, origin: badOrigin },
      );
      expect(badRes.ok).toBe(false);
      expect(badRes.statusCode).toBe(403);
    }

    const dupKey = crypto.randomBytes(16).toString('base64');
    const dupRes = await connectRawWs({
      port: wsPort,
      rawHeaders: [
        'GET / HTTP/1.1',
        `Host: 127.0.0.1:${wsPort}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${dupKey}`,
        'Sec-WebSocket-Version: 13',
        'Origin: http://localhost:5173',
        'Origin: https://evil.example',
      ],
    });
    expect(dupRes.statusCode).toBe(403);

    // 2. WS Bridge rejects missing token (401), and rejects oversized authenticated payload with RFC 6455 close 1009
    const noTokRes = await pushWsBridgeEvent(
      { type: 'ping' },
      { port: wsPort, origin: 'http://localhost:5173' },
    );
    expect(noTokRes.ok).toBe(false);
    expect(noTokRes.statusCode).toBe(401);

    const bigRes = await pushWsBridgeEvent(
      { type: 'workspace:update', payload: { blob: 'x'.repeat(3000) } },
      { port: wsPort, origin: 'http://localhost:5173', token: bridge.token },
    );
    expect(bigRes.ok).toBe(false);
    expect(bigRes.statusCode).toBe(1009);

    // 3. Connect legitimate authenticated Studio client on allowed origin and verify live broadcast from MCP HTTP mutation
    const studioClient = await connectRawWs({
      port: wsPort,
      origin: 'http://localhost:5173',
      token: bridge.token,
    });
    expect(studioClient.statusCode).toBe(101);
    cleanups.push(() => {
      studioClient.socket.destroy();
    });

    const baseUrl = `http://127.0.0.1:${httpSrv.port}`;

    // Health endpoint
    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
    expect((await health.json()).tools).toBe(29);

    // Reject missing/wrong Bearer token -> 401
    const unauth = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(unauth.status).toBe(401);

    // Reject evil Origin on HTTP MCP -> 403
    const evilOrigin = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-test-token',
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(evilOrigin.status).toBe(403);

    // Reject spoofed localhost Origin on HTTP MCP -> 403
    const spoofOrigin = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-test-token',
        Origin: 'http://localhost.evil.com',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(spoofOrigin.status).toBe(403);

    // Reject oversized HTTP payload -> 413
    const tooBig = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-test-token',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'a'.repeat(5000) } }),
    });
    expect(tooBig.status).toBe(413);

    // Valid authenticated call to propose_gates loads safe local.fcs AND broadcasts over WS bridge!
    const proposeResp = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-test-token',
        Origin: 'tauri://localhost',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'propose_gates',
          arguments: { filePath: 'local.fcs', applyToWorkspace: true },
        },
      }),
    });
    expect(proposeResp.status).toBe(200);
    const proposeJson = await proposeResp.json();
    expect(proposeJson.result.structuredContent.proposedCount).toBeGreaterThan(0);

    // Wait briefly for Studio WS client to receive sample:load + gate:propose events
    const deadline = Date.now() + 2000;
    while (studioClient.messages.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const types = studioClient.messages.map((m: any) => m.type);
    expect(types).toContain('sample:load');
    expect(types).toContain('gate:propose');
    const proposeEvt: any = studioClient.messages.find((m: any) => m.type === 'gate:propose');
    expect(Array.isArray(proposeEvt.payload.gates)).toBe(true);
    expect(proposeEvt.payload.gates.length).toBeGreaterThan(0);
    expect(Array.isArray(proposeEvt.payload.proposals)).toBe(true);
    expect(proposeEvt.payload.workspace).toBeDefined();
    expect(proposeEvt.payload.samplePath).toBe('local.fcs');
  });

  it('falls back to WS client relay on EADDRINUSE, reassembles RFC 6455 fragmented frames, and parses WS env vars', async () => {
    // 1. Env var parsing
    expect(resolveWsBridgeEndpoint({ env: {} })).toEqual({
      host: '127.0.0.1',
      port: 47831,
      url: 'ws://127.0.0.1:47831',
    });
    expect(resolveWsBridgeEndpoint({ env: { FLOWCYTO_WS_PORT: '48888' } })).toEqual({
      host: '127.0.0.1',
      port: 48888,
      url: 'ws://127.0.0.1:48888',
    });
    expect(
      resolveWsBridgeEndpoint({ env: { FLOWCYTO_WS_URL: 'ws://localhost:49999' } }),
    ).toEqual({
      host: 'localhost',
      port: 49999,
      url: 'ws://localhost:49999',
    });

    // 2. Host WS bridge (simulating FlowCyto.app Desktop) + authenticated client fallback on EADDRINUSE
    const hostBridge = new CanvasWsBridge({ port: 0, maxPayloadBytes: 512_000 });
    const hostPort = await hostBridge.start();
    const studioClient = await connectRawWs({
      port: hostPort,
      origin: 'tauri://localhost',
      token: hostBridge.token,
    });
    expect(studioClient.statusCode).toBe(101);
    cleanups.push(async () => {
      studioClient.socket.destroy();
      await hostBridge.stop();
    });

    // P0-FC-3: Unauthenticated relay on EADDRINUSE must fail closed (anti-port-squatter)
    await expect(
      createWsBridgeOrRelay({ host: '127.0.0.1', port: hostPort }),
    ).rejects.toThrow(/refusing unauthenticated relay/i);

    const fallback = await createWsBridgeOrRelay({
      host: '127.0.0.1',
      port: hostPort,
      token: hostBridge.token,
    });
    expect(fallback.mode).toBe('client');
    expect(fallback.port).toBe(hostPort);

    const tmpRoot = makeTempDir('flowcyto-mcp-relay-');
    cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const engine = new FlowCytoMcpEngine({
      workspaceRoot: tmpRoot,
      wsBridge: fallback.bridge,
      preloadStarterFixture: true,
    });

    const applyResp = engine.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'apply_template',
        arguments: { templateId: 'pbmc-10color-standard', applyToWorkspace: true },
      },
    });
    expect(applyResp?.error).toBeUndefined();
    await fallback.bridge.flush?.();

    const deadline = Date.now() + 2000;
    while (studioClient.messages.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(studioClient.messages.length).toBeGreaterThanOrEqual(1);
    const updateMsg: any = studioClient.messages.find((m: any) => m.type === 'workspace:update');
    expect(updateMsg).toBeDefined();
    expect(updateMsg.payload.tool).toBe('apply_template');
    expect(Array.isArray(updateMsg.payload.gates)).toBe(true);
    expect(updateMsg.payload.gates.length).toBeGreaterThan(0);
    expect(updateMsg.payload.workspace.gates.length).toBe(updateMsg.payload.gates.length);

    // 3. RFC 6455 fragmented frame reassembly (FIN=0 + 0x0 continuation frames) & maxPayloadBytes cap
    const fragBridge = new CanvasWsBridge({ port: 0, maxPayloadBytes: 256 });
    const fragPort = await fragBridge.start();
    const receiver = await connectRawWs({
      port: fragPort,
      origin: 'http://localhost:5173',
      token: fragBridge.token,
    });
    const sender = await connectRawWs({
      port: fragPort,
      origin: 'http://localhost:5173',
      token: fragBridge.token,
    });
    cleanups.push(async () => {
      receiver.socket.destroy();
      sender.socket.destroy();
      await fragBridge.stop();
    });

    const makeClientFrame = (fin: boolean, opcode: number, data: Buffer): Buffer => {
      const maskKey = crypto.randomBytes(4);
      const header = Buffer.alloc(2);
      header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
      header[1] = 0x80 | data.length;
      const masked = Buffer.alloc(data.length);
      for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ maskKey[i & 3];
      return Buffer.concat([header, maskKey, masked]);
    };

    const fullMsg = JSON.stringify({
      type: 'plot:focus',
      payload: { xChannel: 'FSC-A', yChannel: 'SSC-A' },
    });
    const part1 = Buffer.from(fullMsg.slice(0, 15), 'utf8');
    const part2 = Buffer.from(fullMsg.slice(15, 35), 'utf8');
    const part3 = Buffer.from(fullMsg.slice(35), 'utf8');

    sender.socket.write(makeClientFrame(false, 0x1, part1));
    sender.socket.write(makeClientFrame(false, 0x0, part2));
    sender.socket.write(makeClientFrame(true, 0x0, part3));

    const fragDeadline = Date.now() + 2000;
    while ((receiver.messages.length < 1 || sender.messages.length < 1) && Date.now() < fragDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect((receiver.messages[0] as any).type).toBe('plot:focus');
    expect((receiver.messages[0] as any).payload.xChannel).toBe('FSC-A');
    expect((sender.messages[0] as any).type).toBe('ack');
    expect((sender.messages[0] as any).event).toBe('plot:focus');
    expect((sender.messages[0] as any).status).toBe('ok');

    // Oversized fragmented message exceeding maxPayloadBytes (256) must close client with 1009
    const badSender = await connectRawWs({ port: fragPort, origin: 'http://localhost:5173' });
    let closedByServer = false;
    badSender.socket.on('close', () => {
      closedByServer = true;
    });
    cleanups.push(() => badSender.socket.destroy());

    // 100 + 100 + 100 = 300 > 256
    badSender.socket.write(makeClientFrame(false, 0x1, Buffer.alloc(100, 0x61)));
    badSender.socket.write(makeClientFrame(false, 0x0, Buffer.alloc(100, 0x62)));
    badSender.socket.write(makeClientFrame(true, 0x0, Buffer.alloc(100, 0x63)));

    const closeDeadline = Date.now() + 1500;
    while (!closedByServer && Date.now() < closeDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(closedByServer).toBe(true);
  });

  it('supports list_files, load_folder, load_workspace, save_workspace, outPath, auto-loaded singleStainMap, and --no-fixtures', async () => {
    const tmpRoot = makeTempDir('flowcyto-mcp-ws-');
    cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const pbmc = generatePbmcStarterBundle(300);
    const dataDir = path.join(tmpRoot, 'cohort');
    const ctrlDir = path.join(tmpRoot, 'controls');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(ctrlDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'donor1.fcs'), pbmc.files['PBMC_Healthy_Donor1.fcs']);
    fs.writeFileSync(path.join(dataDir, 'donor2.fcs'), pbmc.files['PBMC_Stimulated_Donor1.fcs']);
    fs.writeFileSync(path.join(ctrlDir, 'unstained.fcs'), pbmc.files['Unstained_Control.fcs']);
    fs.writeFileSync(path.join(ctrlDir, 'comp_fitc.fcs'), pbmc.files['Comp_FITCA.fcs']);
    fs.writeFileSync(path.join(ctrlDir, 'comp_pe.fcs'), pbmc.files['Comp_PEA.fcs']);

    // 1. Clean empty session with preloadStarterFixture: false (mirrors --no-fixtures)
    const receivedEvents: any[] = [];
    const bridge = new CanvasWsBridge({ port: 0 });
    const wsPort = await bridge.start();
    const client = await connectRawWs({
      port: wsPort,
      origin: 'http://localhost:5173',
      token: bridge.token,
    });
    cleanups.push(async () => {
      client.socket.destroy();
      await bridge.stop();
    });

    const engine = new FlowCytoMcpEngine({
      workspaceRoot: tmpRoot,
      wsBridge: bridge,
      preloadStarterFixture: false,
    });
    expect(engine.context.datasets.size).toBe(0);

    // 2. list_files
    const listRes: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list_files', arguments: {} },
    });
    expect(listRes.error).toBeUndefined();
    expect(listRes.result.structuredContent.count).toBe(5);
    expect(listRes.result.structuredContent.files.map((f: any) => f.path)).toContain('cohort/donor1.fcs');

    // list_files blocks path traversal
    const listEscape: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'list_files', arguments: { dir: '../../etc' } },
    });
    expect(listEscape.error.code).toBe(-32003);

    // 3. load_folder loads all FCS in cohort/ and emits sample:load over WS
    const folderRes: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'load_folder', arguments: { dir: 'cohort' } },
    });
    expect(folderRes.error).toBeUndefined();
    expect(folderRes.result.structuredContent.loadedCount).toBe(2);
    expect(engine.context.datasets.has('donor1.fcs')).toBe(true);
    expect(engine.context.datasets.has('donor2.fcs')).toBe(true);

    // 4. Auto-load singleStainMap & unstainedId paths directly in compensate
    const compRes: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'compensate',
        arguments: {
          sampleId: 'donor1.fcs',
          unstainedId: 'controls/unstained.fcs',
          singleStainMap: {
            'FITC-A': 'controls/comp_fitc.fcs',
            'PE-A': 'controls/comp_pe.fcs',
          },
        },
      },
    });
    expect(compRes.error).toBeUndefined();
    expect(compRes.result.structuredContent.channels).toContain('FITC-A');
    expect(compRes.result.structuredContent.channels).toContain('PE-A');

    // 5. Propose gates + save_workspace + load_workspace round-trip
    engine.handleRequest({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'propose_gates',
        arguments: { sampleId: 'donor1.fcs', applyToWorkspace: true },
      },
    });
    const gateCountBefore = engine.context.workspace.gates.length;
    expect(gateCountBefore).toBeGreaterThan(0);

    const saveRes: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'save_workspace', arguments: { filePath: 'saved/study.flowcyto.json' } },
    });
    expect(saveRes.error).toBeUndefined();
    expect(saveRes.result.structuredContent.bytes).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(tmpRoot, 'saved', 'study.flowcyto.json'))).toBe(true);

    // Load saved workspace into a fresh empty engine
    const engine2 = new FlowCytoMcpEngine({
      workspaceRoot: tmpRoot,
      preloadStarterFixture: false,
    });
    const loadWsRes: any = engine2.handleRequest({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'load_workspace', arguments: { filePath: 'saved/study.flowcyto.json' } },
    });
    expect(loadWsRes.error).toBeUndefined();
    expect(loadWsRes.result.structuredContent.gateCount).toBe(gateCountBefore);

    // 6. outPath in convert & plot writes binary files to disk and returns { outPath, bytes } (no inline base64!)
    const fcsOutRes: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'convert',
        arguments: { sampleId: 'donor1.fcs', to: 'fcs31', outPath: 'exports/out.fcs' },
      },
    });
    expect(fcsOutRes.error).toBeUndefined();
    expect(fcsOutRes.result.structuredContent.outPath).toBe('exports/out.fcs');
    expect(fcsOutRes.result.structuredContent.bytes).toBeGreaterThan(100);
    expect(fcsOutRes.result.structuredContent.base64).toBeUndefined();
    expect(fs.existsSync(path.join(tmpRoot, 'exports', 'out.fcs'))).toBe(true);

    const pdfOutRes: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'plot',
        arguments: {
          sampleId: 'donor1.fcs',
          xChannel: 'FSC-A',
          yChannel: 'SSC-A',
          format: 'pdf',
          outPath: 'exports/scatter.pdf',
        },
      },
    });
    expect(pdfOutRes.error).toBeUndefined();
    expect(pdfOutRes.result.structuredContent.outPath).toBe('exports/scatter.pdf');
    expect(pdfOutRes.result.structuredContent.bytes).toBeGreaterThan(100);
    expect(
      fs.readFileSync(path.join(tmpRoot, 'exports', 'scatter.pdf'), 'utf8').startsWith('%PDF-1.4'),
    ).toBe(true);

    const pngOutRes: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'plot',
        arguments: {
          sampleId: 'donor1.fcs',
          xChannel: 'FSC-A',
          yChannel: 'SSC-A',
          format: 'png',
          outPath: 'exports/scatter.png',
        },
      },
    });
    expect(pngOutRes.error).toBeUndefined();
    expect(pngOutRes.result.structuredContent.outPath).toBe('exports/scatter.png');
    expect(
      fs.readFileSync(path.join(tmpRoot, 'exports', 'scatter.png')).subarray(0, 4),
    ).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    // outPath traversal must be blocked
    const escapeOut: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'plot',
        arguments: {
          sampleId: 'donor1.fcs',
          xChannel: 'FSC-A',
          format: 'pdf',
          outPath: '../../evil.pdf',
        },
      },
    });
    expect(escapeOut.error.code).toBe(-32003);

    // Verify sample:load events arrived on WS client
    const wsDeadline = Date.now() + 1500;
    while (client.messages.length < 2 && Date.now() < wsDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    receivedEvents.push(...client.messages);
    expect(receivedEvents.filter((m) => m.type === 'sample:load').length).toBeGreaterThanOrEqual(2);

    // 7. STDIO CLI with --no-fixtures starts empty
    const proc = spawn(process.execPath, [MCP_BIN, '--no-ws', '--no-fixtures', '--workspace-root', tmpRoot], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    cleanups.push(() => proc.kill());
    const resp = await new Promise<any>((resolve, reject) => {
      let rx = '';
      const timer = setTimeout(() => reject(new Error('--no-fixtures STDIO timed out')), 5000);
      proc.stdout.on('data', (chunk: Buffer) => {
        rx += chunk.toString('utf8');
        if (rx.includes('\n')) {
          clearTimeout(timer);
          resolve(JSON.parse(rx.split('\n')[0]));
        }
      });
      proc.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'resources/read',
          params: { uri: 'flowcyto://workspace/current' },
        }) + '\n',
      );
    });
    const emptyWs = JSON.parse(resp.result.contents[0].text);
    expect(emptyWs.samples).toHaveLength(0);
  });

  it('supports native MCP vision PNG image blocks, agentic tools, new resources, and Notion publishing', async () => {
    const notionRequests: string[] = [];
    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      notionRequests.push(url);
      if (url.endsWith('/v1/file_uploads')) {
        return new Response(JSON.stringify({ id: 'fu_mcp_1' }), { status: 200 });
      }
      if (url.includes('/send')) {
        return new Response(JSON.stringify({ status: 'uploaded' }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ id: '12345678-1234-1234-1234-1234567890ab', url: 'https://notion.so/mcp-report' }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const engine = new FlowCytoMcpEngine({
      notionFetch: mockFetch,
      preloadStarterFixture: true,
      privacyTier: 'open_local_default',
    });

    // Vision PNG returns image block + metadata text block with true 512x512 IHDR dimensions
    const visionRes: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'plot', arguments: { xChannel: 'FSC-A', yChannel: 'SSC-A', format: 'png' } },
    });
    expect(visionRes.result.content[0].type).toBe('image');
    expect(visionRes.result.content[0].mimeType).toBe('image/png');
    const pngBuf = Buffer.from(visionRes.result.content[0].data, 'base64');
    expect(pngBuf.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(pngBuf.readUInt32BE(16)).toBe(512);
    expect(pngBuf.readUInt32BE(20)).toBe(512);
    expect(visionRes.result.structuredContent.width).toBe(512);
    expect(visionRes.result.structuredContent.height).toBe(512);

    const studyRes: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'analyze_study', arguments: { applyToWorkspace: true } },
    });
    expect(studyRes.result.structuredContent.gateCount).toBeGreaterThanOrEqual(6);

    const summaryRes: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'resources/read',
      params: { uri: 'flowcyto://workspace/summary' },
    });
    expect(JSON.parse(summaryRes.result.contents[0].text).gates.length).toBeGreaterThanOrEqual(6);

    const statsRes: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'resources/read',
      params: { uri: 'flowcyto://workspace/stats' },
    });
    expect(JSON.parse(statsRes.result.contents[0].text).populations.length).toBeGreaterThan(1);

    const provRes: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 5,
      method: 'resources/read',
      params: { uri: 'flowcyto://workspace/provenance' },
    });
    expect(JSON.parse(provRes.result.contents[0].text).entries.length).toBeGreaterThan(0);

    const notionExportRes: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'notion_export', arguments: { title: 'MCP ELN Export' } },
    });
    expect(notionExportRes.result.structuredContent.markdown).toContain('# MCP ELN Export');

    // Rejects literal raw tokens in tool arguments
    const rawTokenErr: any = await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'notion_publish', arguments: { token: 'secret', parentPageId: '1234567890abcdef1234567890abcdef' } },
    });
    expect(rawTokenErr.error.code).toBe(-32003);

    const prevToken = process.env.NOTION_TOKEN;
    try {
      delete process.env.NOTION_TOKEN;
      delete process.env.FLOWCYTO_NOTION_TOKEN;
      const missingTok: any = await engine.handleRequestAsync({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'notion_publish', arguments: { parentPageId: '1234567890abcdef1234567890abcdef' } },
      });
      expect(missingTok.error).toBeUndefined();
      expect(missingTok.result.isError).toBe(true);
      expect(missingTok.result.content[0].text).toMatch(/token is missing/i);

      process.env.NOTION_TOKEN = 'ntn_test_mcp_env_token';
      const pubOk: any = await engine.handleRequestAsync({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: {
          name: 'notion_publish',
          arguments: { title: 'MCP Published ELN', parentPageId: '1234567890abcdef1234567890abcdef' },
        },
      });
      expect(pubOk.error).toBeUndefined();
      expect(pubOk.result.structuredContent.pageId).toBe('12345678-1234-1234-1234-1234567890ab');
      expect(pubOk.result.structuredContent.uploadedImages).toBeGreaterThanOrEqual(1);
      expect(notionRequests.some((u) => u.endsWith('/v1/pages'))).toBe(true);
    } finally {
      if (prevToken === undefined) delete process.env.NOTION_TOKEN;
      else process.env.NOTION_TOKEN = prevToken;
    }
  });

  it('P0-FC-1..7 & OSI v2: enforces cohort cap, empty default session, 0600 HTTP token, closed schemas, provenance, and summary_only privacy', async () => {
    const tmp = makeTempDir('flowcyto-mcp-p0-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const pbmc = generatePbmcStarterBundle(300);

    // P0-FC-2: Default engine starts completely empty (no silent PBMC demo fallback)
    const emptyEngine = new FlowCytoMcpEngine({ workspaceRoot: tmp });
    expect(emptyEngine.context.datasets.size).toBe(0);
    const emptyInspect: any = emptyEngine.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'inspect', arguments: {} },
    });
    expect(emptyInspect.result.isError).toBe(true);
    expect(emptyInspect.result.content[0].text).toMatch(/No dataset loaded/i);

    // Default STDIO CLI (without --demo) also starts empty
    const stdioProc = spawn(process.execPath, [MCP_BIN, '--no-ws', '--workspace-root', tmp], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    cleanups.push(() => stdioProc.kill());
    const stdioResp = await new Promise<any>((resolve, reject) => {
      let rx = '';
      const timer = setTimeout(() => reject(new Error('default empty STDIO timed out')), 5000);
      stdioProc.stdout.on('data', (chunk: Buffer) => {
        rx += chunk.toString('utf8');
        if (rx.includes('\n')) {
          clearTimeout(timer);
          resolve(JSON.parse(rx.split('\n')[0]));
        }
      });
      stdioProc.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'resources/read',
          params: { uri: 'flowcyto://workspace/current' },
        }) + '\n',
      );
    });
    expect(JSON.parse(stdioResp.result.contents[0].text).samples).toHaveLength(0);

    // P0-FC-1: load_folder exceeding maxCachedDatasets throws DATASET_CAP_EXCEEDED (never silently evicts!)
    const cohortDir = path.join(tmp, 'cohort4');
    fs.mkdirSync(cohortDir, { recursive: true });
    for (let i = 1; i <= 4; i++) {
      fs.writeFileSync(path.join(cohortDir, `s${i}.fcs`), pbmc.files['PBMC_Healthy_Donor1.fcs']);
    }
    const cappedEngine = new FlowCytoMcpEngine({ workspaceRoot: tmp, maxCachedDatasets: 3 });
    const overCapFolder: any = cappedEngine.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'load_folder', arguments: { dir: 'cohort4' } },
    });
    expect(overCapFolder.result.isError).toBe(true);
    expect(overCapFolder.result.content[0].text).toContain('DATASET_CAP_EXCEEDED');

    // Cohort compare_samples exceeding cap also fails loudly
    const overCapCmp: any = cappedEngine.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'compare_samples',
        arguments: {
          baselineIds: ['cohort4/s1.fcs', 'cohort4/s2.fcs'],
          treatmentIds: ['cohort4/s3.fcs', 'cohort4/s4.fcs'],
        },
      },
    });
    expect(overCapCmp.result.isError).toBe(true);
    expect(overCapCmp.result.content[0].text).toContain('DATASET_CAP_EXCEEDED');

    // Single-sample LRU eviction transparently reloads disk-backed sample on demand
    for (let i = 1; i <= 4; i++) {
      cappedEngine.handleRequest({
        jsonrpc: '2.0',
        id: 10 + i,
        method: 'tools/call',
        params: { name: 'inspect', arguments: { filePath: `cohort4/s${i}.fcs` } },
      });
    }
    expect(cappedEngine.context.datasets.has('s1.fcs')).toBe(false);
    const reloadedS1: any = cappedEngine.handleRequest({
      jsonrpc: '2.0',
      id: 15,
      method: 'tools/call',
      params: { name: 'inspect', arguments: { sampleId: 's1.fcs' } },
    });
    expect(reloadedS1.result.isError).toBe(false);
    expect(reloadedS1.result.structuredContent.eventCount).toBe(300);

    // P0-FC-4: startHttpMcpServer auto-generates 256-bit Bearer token and persists with 0600 permissions
    const tokPath = path.join(tmp, 'http.token');
    const autoAuthSrv = await startHttpMcpServer({
      port: 0,
      workspaceRoot: tmp,
      tokenFile: tokPath,
    });
    cleanups.push(() => autoAuthSrv.close());
    expect(autoAuthSrv.token).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.readFileSync(tokPath, 'utf8').trim()).toBe(autoAuthSrv.token);
    if (process.platform !== 'win32') {
      expect(fs.statSync(tokPath).mode & 0o777).toBe(0o600);
    }
    const denied = await fetch(`http://127.0.0.1:${autoAuthSrv.port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(denied.status).toBe(401);

    // P0-FC-7: Closed-schema unknown-arg rejection with did_you_mean + executed:false
    const demoEngine = new FlowCytoMcpEngine({ workspaceRoot: tmp, preloadStarterFixture: true });
    const badArgRes: any = demoEngine.handleRequest({
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: {
        name: 'stats',
        arguments: { sampleId: 'PBMC_Healthy_Donor1.fcs', exludeQc: true },
      },
    });
    expect(badArgRes.result.isError).toBe(true);
    expect(badArgRes.result.structuredContent.code).toBe('UNKNOWN_ARGUMENT');
    expect(badArgRes.result.structuredContent.executed).toBe(false);
    expect(badArgRes.result.structuredContent.did_you_mean.exludeQc).toBe('excludeQc');

    // P0-FC-7: gate coordinates and compare_samples logged in workspace.provenance + compact content[0].text
    const gateAdd: any = demoEngine.handleRequest({
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: {
        name: 'gate',
        arguments: {
          action: 'add',
          gate: {
            id: 'g_prov',
            name: 'Cells',
            parentId: null,
            type: 'rectangle',
            xChannel: 'FSC-A',
            yChannel: 'SSC-A',
            xMin: 0.1,
            xMax: 0.9,
            yMin: 0.1,
            yMax: 0.9,
          },
        },
      },
    });
    expect(gateAdd.result.isError).toBe(false);
    // Compact text summary does NOT duplicate full JSON
    expect(gateAdd.result.content[0].text.startsWith('{')).toBe(false);
    const gateProv = demoEngine.context.workspace.provenance.find((e) => e.tool === 'gate');
    expect(gateProv?.params?.gate).toMatchObject({ id: 'g_prov', xMin: 0.1, xMax: 0.9 });

    demoEngine.handleRequest({
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: {
        name: 'compare_samples',
        arguments: {
          baselineIds: ['PBMC_Healthy_Donor1.fcs'],
          treatmentIds: ['PBMC_Stimulated_Donor1.fcs'],
        },
      },
    });
    expect(demoEngine.context.workspace.provenance.some((e) => e.tool === 'compare_samples')).toBe(true);

    // OSI v2 summary_only default: plot(format="png") omits inline base64 image block & writes local artifact + maskDigest
    const statsQc: any = demoEngine.handleRequest({
      jsonrpc: '2.0',
      id: 23,
      method: 'tools/call',
      params: {
        name: 'stats',
        arguments: { sampleId: 'PBMC_Healthy_Donor1.fcs', excludeQc: true },
      },
    });
    const plotPngQc: any = demoEngine.handleRequest({
      jsonrpc: '2.0',
      id: 24,
      method: 'tools/call',
      params: {
        name: 'plot',
        arguments: {
          sampleId: 'PBMC_Healthy_Donor1.fcs',
          xChannel: 'FSC-A',
          yChannel: 'SSC-A',
          format: 'png',
          gateId: 'g_prov',
          excludeQc: true,
        },
      },
    });
    expect(plotPngQc.result.isError).toBe(false);
    expect(plotPngQc.result.content[0].type).toBe('text');
    expect(plotPngQc.result.structuredContent.inlineImageOmitted).toBe(true);
    expect(plotPngQc.result.structuredContent.privacyTier).toBe('summary_only');
    expect(fs.existsSync(path.join(tmp, plotPngQc.result.structuredContent.outPath))).toBe(true);
    const gateRow = statsQc.result.structuredContent.stats.find((r: any) => r.gateId === 'g_prov');
    expect(plotPngQc.result.structuredContent.maskDigest).toBe(gateRow.maskDigest);

    // MCP convert(to="fcs31") supports pre-gated + QC-filtered + compensated/raw FCS 3.1 export
    demoEngine.handleRequest({
      jsonrpc: '2.0',
      id: 25,
      method: 'tools/call',
      params: {
        name: 'compensate',
        arguments: { sampleId: 'PBMC_Healthy_Donor1.fcs', useEmbeddedSpillover: true },
      },
    });
    const convGated: any = demoEngine.handleRequest({
      jsonrpc: '2.0',
      id: 26,
      method: 'tools/call',
      params: {
        name: 'convert',
        arguments: {
          sampleId: 'PBMC_Healthy_Donor1.fcs',
          to: 'fcs31',
          gateId: 'g_prov',
          excludeQc: true,
          outPath: 'exports/gated_comp.fcs',
        },
      },
    });
    expect(convGated.result.isError).toBe(false);
    expect(convGated.result.structuredContent.eventCount).toBe(gateRow.count);
    expect(convGated.result.structuredContent.compensated).toBe(true);
    expect(convGated.result.structuredContent.maskDigest).toBe(gateRow.maskDigest);
    const mcpParsedComp = parseFcs(fs.readFileSync(path.join(tmp, 'exports/gated_comp.fcs')));
    expect(mcpParsedComp.eventCount).toBe(gateRow.count);
    expect(mcpParsedComp.spillover).toBeUndefined();
    expect(mcpParsedComp.keywords.FLOWCYTO_COMPENSATED).toBe('true');
    expect(mcpParsedComp.keywords.FLOWCYTO_GATE).toBe('Cells');

    const convRaw: any = demoEngine.handleRequest({
      jsonrpc: '2.0',
      id: 27,
      method: 'tools/call',
      params: {
        name: 'convert',
        arguments: {
          sampleId: 'PBMC_Healthy_Donor1.fcs',
          to: 'fcs31',
          gateId: 'g_prov',
          excludeQc: true,
          raw: true,
          outPath: 'exports/gated_raw.fcs',
        },
      },
    });
    expect(convRaw.result.isError).toBe(false);
    expect(convRaw.result.structuredContent.eventCount).toBe(gateRow.count);
    expect(convRaw.result.structuredContent.compensated).toBe(false);
    const mcpParsedRaw = parseFcs(fs.readFileSync(path.join(tmp, 'exports/gated_raw.fcs')));
    expect(mcpParsedRaw.eventCount).toBe(gateRow.count);
    expect(mcpParsedRaw.spillover).toBeDefined();
  });
});
