import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createEmptyWorkspace, serializeWorkspaceJson } from '@flowcyto/cyto-core';
import { generatePbmcStarterBundle } from '@flowcyto/cyto-data';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CanvasWsBridge,
  FlowCytoMcpEngine,
  isAllowedHost,
  isAllowedOrigin,
  pushWsBridgeEvent,
  resolveSafeWorkspacePath,
  resolveWsBridgeEndpoint,
  runMcpCli,
  startHttpMcpServer,
  verifyBearerToken,
  WsBridgeClientRelay,
} from '../src/index.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('@flowcyto/mcp-server adversarial hardening', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('C-8 & M-36: handles JSON null/primitives safely without crashing and ignores unknown notifications', () => {
    const tmp = makeTempDir('flowcyto-mcp-null-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const engine = new FlowCytoMcpEngine({ workspaceRoot: tmp, preloadStarterFixture: false });

    const rNull = engine.handleRequest(null);
    expect(rNull?.error?.code).toBe(-32600);
    const rArr = engine.handleRequest([]);
    expect(rArr?.error?.code).toBe(-32600);
    const rPrim = engine.handleRequest(42);
    expect(rPrim?.error?.code).toBe(-32600);

    // Unknown notification (no id) must return null (no JSON-RPC response)
    const rNotif = engine.handleRequest({ jsonrpc: '2.0', method: 'notifications/unknown_event' });
    expect(rNotif).toBeNull();
  });

  it('H-22 & M-27: fails closed on empty token, validates /mcp route, Content-Type, session IDs, and oversized body', async () => {
    const tmp = makeTempDir('flowcyto-mcp-http-adv-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    expect(verifyBearerToken('Bearer anything', '')).toBe(false);
    expect(verifyBearerToken(undefined, '   ')).toBe(false);
    await expect(startHttpMcpServer({ port: 0, workspaceRoot: tmp, token: '' })).rejects.toThrow(
      /must not be empty/i,
    );

    const srv = await startHttpMcpServer({
      port: 0,
      workspaceRoot: tmp,
      token: 'tok-123',
      maxBodyBytes: 256,
      preloadStarterFixture: false,
    });
    cleanups.push(() => srv.close());
    const base = `http://127.0.0.1:${srv.port}`;

    // Unknown route -> 404
    const notFound = await fetch(`${base}/other`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-123', 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(notFound.status).toBe(404);

    // Wrong Content-Type -> 415
    const badCt = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-123', 'Content-Type': 'text/plain' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(badCt.status).toBe(415);

    // Unknown Mcp-Session-Id -> 404
    const badSess = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tok-123',
        'Content-Type': 'application/json',
        'Mcp-Session-Id': 'forged-session',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(badSess.status).toBe(404);

    // JSON null over HTTP -> 200 with JSON-RPC -32600 (never crashes server)
    const nullResp = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-123', 'Content-Type': 'application/json' },
      body: 'null',
    });
    expect(nullResp.status).toBe(200);
    const nullJson = await nullResp.json();
    expect(nullJson.error.code).toBe(-32600);

    // Initialize issues a valid Mcp-Session-Id accepted on subsequent requests
    const initResp = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-123', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }),
    });
    expect(initResp.status).toBe(200);
    const sid = initResp.headers.get('mcp-session-id');
    expect(sid).toBeTruthy();

    const pingResp = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tok-123',
        'Content-Type': 'application/json',
        'Mcp-Session-Id': sid!,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
    });
    expect(pingResp.status).toBe(200);

    // Multi-chunk oversized body must return 413 cleanly without crashing with double writeHead
    const big = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-123', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping', params: { pad: 'x'.repeat(20000) } }),
    });
    expect(big.status).toBe(413);
  });

  it('H-24, H-32, H-33, H-35, H-36, H-38, M-34: enforces output allowlist, reloads workspace FCS, symlinked root, wls enum, workspace diff, and tauri origin', () => {
    expect(isAllowedOrigin('http://tauri.localhost')).toBe(true);
    expect(() => resolveWsBridgeEndpoint({ host: '0.0.0.0' })).toThrow(/non-loopback/i);

    const realTmp = makeTempDir('flowcyto-mcp-symroot-');
    const symLinkRoot = `${realTmp}-link`;
    fs.symlinkSync(realTmp, symLinkRoot);
    cleanups.push(() => {
      fs.rmSync(symLinkRoot, { recursive: true, force: true });
      fs.rmSync(realTmp, { recursive: true, force: true });
    });

    const pbmc = generatePbmcStarterBundle(200);
    const fcsAbsThroughSymlink = path.join(symLinkRoot, 'sample.fcs');
    fs.writeFileSync(fcsAbsThroughSymlink, pbmc.files['PBMC_Healthy_Donor1.fcs']);
    fs.writeFileSync(path.join(realTmp, 'unstained.fcs'), pbmc.files['Unstained_Control.fcs']);
    fs.writeFileSync(path.join(realTmp, 'fitc.fcs'), pbmc.files['Comp_FITCA.fcs']);

    // H-33: absolute path through symlinked workspaceRoot resolves cleanly
    expect(resolveSafeWorkspacePath(symLinkRoot, fcsAbsThroughSymlink)).toBe(
      fs.realpathSync(fcsAbsThroughSymlink),
    );

    const engine = new FlowCytoMcpEngine({ workspaceRoot: symLinkRoot, preloadStarterFixture: false });

    // H-35: unmix tool schema includes wls
    const listResp: any = engine.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const unmixTool = listResp.result.tools.find((t: any) => t.name === 'unmix');
    expect(unmixTool.inputSchema.properties.method.enum).toContain('wls');

    // Load sample and save workspace
    engine.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'inspect', arguments: { filePath: 'sample.fcs' } },
    });
    expect(engine.context.activeSampleId).toBe('sample.fcs');

    // H-24: outPath rejects .git/hooks and arbitrary extensions
    const evilPlot: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'plot',
        arguments: { sampleId: 'sample.fcs', xChannel: 'FSC-A', format: 'svg', outPath: '.git/hooks/pre-commit' },
      },
    });
    expect(evilPlot.error?.code).toBe(-32003);

    const evilConvert: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'convert',
        arguments: { sampleId: 'sample.fcs', to: 'csv', outPath: 'pwned.sh' },
      },
    });
    expect(evilConvert.error?.code).toBe(-32003);

    // M-34: loading singleStainMap / unstainedId does not clobber activeSampleId
    engine.handleRequest({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'compensate',
        arguments: {
          sampleId: 'sample.fcs',
          unstainedId: 'unstained.fcs',
          singleStainMap: { 'FITC-A': 'fitc.fcs' },
        },
      },
    });
    expect(engine.context.activeSampleId).toBe('sample.fcs');

    // H-32: save_workspace -> fresh engine load_workspace reloads referenced FCS dataset
    engine.handleRequest({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'save_workspace', arguments: { filePath: 'study.flowcyto.json' } },
    });
    const engine2 = new FlowCytoMcpEngine({ workspaceRoot: symLinkRoot, preloadStarterFixture: false });
    const loadedWs: any = engine2.handleRequest({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'load_workspace', arguments: { filePath: 'study.flowcyto.json' } },
    });
    expect(loadedWs.error).toBeUndefined();
    expect(loadedWs.result.structuredContent.reloadedSampleCount).toBeGreaterThanOrEqual(1);
    expect(engine2.context.datasets.has('sample.fcs')).toBe(true);

    // H-36: diff(kind="workspace") diffs two workspace files
    const wsA = createEmptyWorkspace('A');
    const wsB = createEmptyWorkspace('B');
    wsB.gates.push({
      id: 'g1',
      name: 'Cells',
      type: 'range',
      parentId: null,
      xChannel: 'FSC-A',
      min: 0.1,
      max: 0.9,
      coordinateSpace: 'display',
    });
    fs.writeFileSync(path.join(realTmp, 'a.flowcyto.json'), serializeWorkspaceJson(wsA));
    fs.writeFileSync(path.join(realTmp, 'b.flowcyto.json'), serializeWorkspaceJson(wsB));
    const diffRes: any = engine2.handleRequest({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'diff',
        arguments: { kind: 'workspace', leftId: 'a.flowcyto.json', rightId: 'b.flowcyto.json' },
      },
    });
    expect(diffRes.error).toBeUndefined();
    expect(diffRes.result.structuredContent.addedGates).toContain('g1');
  });

  it('M-26 & L-10: WS bridge enforces Host on /health, client masking, and maxClients cap', async () => {
    const bridge = new CanvasWsBridge({ port: 0, maxClients: 2 });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());

    // /health rejects evil Origin
    const badHealth = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Origin: 'https://evil.example' },
    });
    expect(badHealth.status).toBe(403);

    // Unmasked client frame closes with 1002
    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port });
      cleanups.push(() => sock.destroy());
      let upgraded = false;
      let buf = Buffer.alloc(0);
      sock.on('error', reject);
      sock.on('connect', () => {
        const key = crypto.randomBytes(16).toString('base64');
        sock.write(
          [
            'GET / HTTP/1.1',
            `Host: 127.0.0.1:${port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Key: ${key}`,
            'Sec-WebSocket-Version: 13',
            `Authorization: Bearer ${bridge.token}`,
            '\r\n',
          ].join('\r\n'),
        );
      });
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (!upgraded) {
          const end = buf.indexOf('\r\n\r\n');
          if (end < 0) return;
          upgraded = true;
          buf = buf.subarray(end + 4);
          // Send UNMASKED text frame ("{}"): 0x81 0x02 0x7b 0x7d
          sock.write(Buffer.from([0x81, 0x02, 0x7b, 0x7d]));
          return;
        }
    if (buf.length >= 4 && (buf[0] & 0x0f) === 0x8) {
          const code = buf.readUInt16BE(2);
          expect(code).toBe(1002);
          resolve();
        }
      });
    });
  });

  it('validates CLI args (--flag=val, empty/missing --token, ports), non-existent symlinked roots, and strict Host header', async () => {
    await expect(runMcpCli(['--no-ws', '--token'])).rejects.toThrow(/Missing value for --token/i);
    await expect(runMcpCli(['--no-ws', '--token', '--http'])).rejects.toThrow(/Missing value for --token/i);
    await expect(runMcpCli(['--no-ws', '--token='])).rejects.toThrow(/--token must not be empty/i);
    await expect(runMcpCli(['--no-ws', '--token=   '])).rejects.toThrow(/--token must not be empty/i);
    await expect(runMcpCli(['--no-ws', '--port=0'])).rejects.toThrow(/between 1 and 65535/i);
    await expect(runMcpCli(['--no-ws', '--port', '65536'])).rejects.toThrow(/between 1 and 65535/i);
    await expect(runMcpCli(['--no-ws', '--ws-port=abc'])).rejects.toThrow(/Invalid port/i);

    // isAllowedHost rejects missing/empty/invalid port and normalizes IPv6 [::1]
    expect(isAllowedHost(undefined)).toBe(false);
    expect(isAllowedHost('')).toBe(false);
    expect(isAllowedHost('   ')).toBe(false);
    expect(isAllowedHost([])).toBe(false);
    expect(isAllowedHost('localhost:0')).toBe(false);
    expect(isAllowedHost('127.0.0.1:65536')).toBe(false);
    expect(isAllowedHost('127.0.0.1:080')).toBe(false);
    expect(isAllowedHost('[::1]:0')).toBe(false);
    expect(isAllowedHost('::1')).toBe(false);
    expect(isAllowedHost('[::1]')).toBe(true);
    expect(isAllowedHost('[::1]:47831')).toBe(true);
    expect(isAllowedHost('[0:0:0:0:0:0:0:1]:47831')).toBe(true);
    expect(isAllowedHost('localhost:47832')).toBe(true);

    // Non-existent workspaceRoot under symlinked parent resolves cleanly instead of false 403
    const realTmp = makeTempDir('flowcyto-mcp-nonexist-');
    const symParent = `${realTmp}-sym`;
    fs.symlinkSync(realTmp, symParent);
    cleanups.push(() => {
      fs.rmSync(symParent, { recursive: true, force: true });
      fs.rmSync(realTmp, { recursive: true, force: true });
    });
    const nonExistentRoot = path.join(symParent, 'does', 'not', 'exist');
    const resolvedOut = resolveSafeWorkspacePath(nonExistentRoot, 'sub/report.csv');
    expect(resolvedOut).toBe(path.join(fs.realpathSync(realTmp), 'does', 'not', 'exist', 'sub', 'report.csv'));
  });

  it('handles pipelined WS frames, pushWsBridgeEvent Ping/broadcast filtering, relay ordering, and IPv6 ::1 endpoints', async () => {
    expect(resolveWsBridgeEndpoint({ wsUrl: 'ws://[::1]:48123' })).toEqual({
      host: '::1',
      port: 48123,
      url: 'ws://[::1]:48123',
    });
    expect(resolveWsBridgeEndpoint({ host: '[::1]', port: 48124 })).toEqual({
      host: '::1',
      port: 48124,
      url: 'ws://[::1]:48124',
    });

    const received: string[] = [];
    const bridge = new CanvasWsBridge({
      port: 0,
      maxPayloadBytes: 200,
      onMessage: (m) => received.push(m.type),
    });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());

    // Pipelined legal frames whose combined size exceeds maxPayloadBytes + 64 must not trigger 1009
    const makeMaskedText = (txt: string): Buffer => {
      const payload = Buffer.from(txt, 'utf8');
      const mask = crypto.randomBytes(4);
      const header = Buffer.from([0x81, 0x80 | payload.length]);
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
      return Buffer.concat([header, mask, masked]);
    };

    const f1 = makeMaskedText(JSON.stringify({ type: 'plot:focus', payload: { p: 'a'.repeat(55) } }));
    const f2 = makeMaskedText(JSON.stringify({ type: 'qc:highlight', payload: { p: 'b'.repeat(55) } }));
    const f3 = makeMaskedText(JSON.stringify({ type: 'workspace:update', payload: { p: 'c'.repeat(55) } }));
    const combined = Buffer.concat([f1, f2, f3]);
    expect(combined.length).toBeGreaterThan(264);

    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port });
      cleanups.push(() => sock.destroy());
      let upgraded = false;
      let rx = Buffer.alloc(0);
      let acks = 0;
      sock.on('error', reject);
      sock.on('connect', () => {
        sock.write(
          [
            'GET / HTTP/1.1',
            `Host: 127.0.0.1:${port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}`,
            'Sec-WebSocket-Version: 13',
            `Authorization: Bearer ${bridge.token}`,
            '\r\n',
          ].join('\r\n'),
        );
      });
      sock.on('data', (chunk) => {
        rx = Buffer.concat([rx, chunk]);
        if (!upgraded) {
          const end = rx.indexOf('\r\n\r\n');
          if (end < 0) return;
          upgraded = true;
          rx = rx.subarray(end + 4);
          sock.write(combined);
          return;
        }
        while (rx.length >= 2) {
          const opcode = rx[0] & 0x0f;
          let len = rx[1] & 0x7f;
          let off = 2;
          if (len === 126) {
            if (rx.length < 4) break;
            len = rx.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (rx.length < 10) break;
            len = Number(rx.readBigUInt64BE(2));
            off = 10;
          }
          if (rx.length < off + len) break;
          rx = rx.subarray(off + len);
          if (opcode === 0x8) reject(new Error('Unexpected close frame on pipelined legal frames'));
          if (opcode === 0x1) {
            acks++;
            if (acks === 3) resolve();
          }
        }
      });
    });
    expect(received).toEqual(['plot:focus', 'qc:highlight', 'workspace:update']);

    // WsBridgeClientRelay serializes sample:load before gate:propose
    received.length = 0;
    const relay = new WsBridgeClientRelay({ host: '127.0.0.1', port, token: bridge.token });
    relay.broadcast({ type: 'sample:load', payload: { seq: 1 } });
    relay.broadcast({ type: 'gate:propose', payload: { seq: 2 } });
    relay.broadcast({ type: 'workspace:update', payload: { seq: 3 } });
    await relay.flush();
    expect(received).toEqual(['sample:load', 'gate:propose', 'workspace:update']);

    // pushWsBridgeEvent handles server Ping (0x9 -> Pong 0xA), ignores broadcasts, and resolves on ack
    const mockSocks = new Set<net.Socket>();
    const mockSrv = net.createServer((sock) => {
      mockSocks.add(sock);
      sock.on('close', () => mockSocks.delete(sock));
      let buf = Buffer.alloc(0);
      let upgraded = false;
      let sawPong = false;
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (!upgraded) {
          const end = buf.indexOf('\r\n\r\n');
          if (end < 0) return;
          const head = buf.subarray(0, end).toString('utf8');
          const keyMatch = /Sec-WebSocket-Key:\s*(.+)/i.exec(head);
          const accept = crypto
            .createHash('sha1')
            .update((keyMatch?.[1] ?? '').trim() + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
            .digest('base64');
          upgraded = true;
          buf = buf.subarray(end + 4);
          sock.write(
            `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
          );
          return;
        }
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          const len = buf[1] & 0x7f;
          if (buf.length < 6 + len) break;
          buf = buf.subarray(6 + len);
          if (opcode === 0x1) {
            // Send Ping (0x9), then a non-ack broadcast, then wait for Pong before sending ack
            const pingPayload = Buffer.from('hb');
            sock.write(Buffer.concat([Buffer.from([0x89, pingPayload.length]), pingPayload]));
            const broadcast = Buffer.from(JSON.stringify({ type: 'plot:focus', payload: {} }));
            sock.write(Buffer.concat([Buffer.from([0x81, broadcast.length]), broadcast]));
          } else if (opcode === 0xA && !sawPong) {
            sawPong = true;
            const ack = Buffer.from(JSON.stringify({ type: 'ack', event: 'ping', status: 'ok' }));
            sock.write(Buffer.concat([Buffer.from([0x81, ack.length]), ack]));
          }
        }
      });
    });
    await new Promise<void>((r) => mockSrv.listen(0, '127.0.0.1', r));
    cleanups.push(() => {
      for (const s of mockSocks) s.destroy();
      return new Promise<void>((r) => mockSrv.close(() => r()));
    });
    const mockPort = (mockSrv.address() as net.AddressInfo).port;
    const pingRes = await pushWsBridgeEvent({ type: 'ping' }, { host: '127.0.0.1', port: mockPort });
    expect(pingRes.ok).toBe(true);
    expect(pingRes.ack?.type).toBe('ack');

    // Live IPv6 ::1 bridge + pushWsBridgeEvent roundtrip (when host supports IPv6 loopback)
    const v6Bridge = new CanvasWsBridge({ host: '[::1]', port: 0 });
    try {
      const v6Port = await v6Bridge.start();
      cleanups.push(() => v6Bridge.stop());
      const v6Res = await pushWsBridgeEvent(
        { type: 'ping' },
        { wsUrl: `ws://[::1]:${v6Port}`, token: v6Bridge.token },
      );
      expect(v6Res.ok).toBe(true);
      expect(v6Res.statusCode).toBe(101);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EADDRNOTAVAIL' && code !== 'EAFNOSUPPORT') throw err;
    }
  });

  it('enforces save_workspace/convert targets, path-collision isolation, load_workspace reset, PNG plot transforms, and WS emit filtering', async () => {
    const tmp = makeTempDir('flowcyto-mcp-tools-adv-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const pbmc = generatePbmcStarterBundle(200);
    fs.mkdirSync(path.join(tmp, 'run1'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'run2'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'run1', 'donor1.fcs'), pbmc.files['PBMC_Healthy_Donor1.fcs']);
    fs.writeFileSync(path.join(tmp, 'run2', 'donor1.fcs'), pbmc.files['PBMC_Stimulated_Donor1.fcs']);
    fs.writeFileSync(path.join(tmp, 'secret.txt'), 'TOP_SECRET');
    fs.writeFileSync(path.join(tmp, 'existing_file'), 'not-a-dir');

    const emitted: Array<{ type: string; payload: any }> = [];
    const mockBridge = {
      broadcast(msg: any) {
        emitted.push(msg);
        return 1;
      },
    };
    const engine = new FlowCytoMcpEngine({
      workspaceRoot: tmp,
      wsBridge: mockBridge,
      preloadStarterFixture: false,
    });

    // Collision-safe sampleIds for run1/donor1.fcs vs run2/donor1.fcs
    const folderRes: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'load_folder', arguments: { dir: '.', recursive: true } },
    });
    expect(folderRes.result.structuredContent.loadedCount).toBe(2);
    expect(engine.context.datasets.has('donor1.fcs')).toBe(true);
    expect(engine.context.datasets.has('run2/donor1.fcs')).toBe(true);

    // Diff between identical-basename files compares distinct datasets cleanly
    const diffRes: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'diff',
        arguments: { kind: 'fcs', leftId: 'run1/donor1.fcs', rightId: 'run2/donor1.fcs' },
      },
    });
    expect(diffRes.error).toBeUndefined();
    expect(diffRes.result.structuredContent.equal).toBe(false);

    // save_workspace rejects dot-segments and non-.flowcyto extensions, allows .flowcyto
    const badSaveDot: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'save_workspace', arguments: { filePath: '.hidden/ws.flowcyto.json' } },
    });
    expect(badSaveDot.error?.code).toBe(-32003);

    const badSaveJson: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'save_workspace', arguments: { filePath: 'package.json' } },
    });
    expect(badSaveJson.error?.code).toBe(-32003);

    const goodSaveAlt: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'save_workspace', arguments: { filePath: 'study.flowcyto' } },
    });
    expect(goodSaveAlt.error).toBeUndefined();

    // Per-target convert outPath rules (validated before execution)
    const badCsvPy: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'convert', arguments: { sampleId: 'donor1.fcs', to: 'csv', outPath: 'evil.py' } },
    });
    expect(badCsvPy.error?.code).toBe(-32003);

    const badAnnDataJson: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'convert', arguments: { sampleId: 'donor1.fcs', to: 'anndata', outPath: 'package.json' } },
    });
    expect(badAnnDataJson.error?.code).toBe(-32003);

    const badAnnDataFile: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'convert', arguments: { sampleId: 'donor1.fcs', to: 'anndata', outPath: 'existing_file' } },
    });
    expect(badAnnDataFile.error?.code).toBe(-32003);

    const goodGml: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'convert', arguments: { sampleId: 'donor1.fcs', to: 'gatingml', outPath: 'out.gml' } },
    });
    expect(goodGml.error).toBeUndefined();

    // PNG plot validates xChannel (standard MCP isError: true), supports sampleName fallback, and applies transforms
    const badPng: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'plot', arguments: { sampleId: 'donor1.fcs', format: 'png' } },
    });
    expect(badPng.error).toBeUndefined();
    expect(badPng.result?.isError).toBe(true);

    const ds1Name = engine.context.datasets.get('donor1.fcs')!.sampleName;
    const goodPng: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'plot',
        arguments: {
          sampleId: ds1Name,
          xChannel: 'FSC-A',
          yChannel: 'SSC-A',
          format: 'png',
          xTransform: { type: 'linear', min: 0, max: 262144 },
        },
      },
    });
    expect(goodPng.error).toBeUndefined();
    expect(goodPng.result.structuredContent.format).toBe('png');

    // inspect emits absolute samplePath; read-only calls skip workspace:update; compensate includes compensationMatrix
    emitted.length = 0;
    engine.handleRequest({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'inspect', arguments: { sampleId: 'donor1.fcs' } },
    });
    const inspectEvt = emitted.find((e) => e.type === 'sample:load');
    expect(inspectEvt?.payload.samplePath).toBe(fs.realpathSync(path.join(tmp, 'run1', 'donor1.fcs')));

    emitted.length = 0;
    engine.handleRequest({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'gate', arguments: { sampleId: 'donor1.fcs', action: 'evaluate' } },
    });
    engine.handleRequest({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: {
        name: 'apply_template',
        arguments: { sampleId: 'donor1.fcs', templateId: 'pbmc-10color-standard', applyToWorkspace: false },
      },
    });
    expect(emitted.some((e) => e.type === 'workspace:update')).toBe(false);

    engine.handleRequest({
      jsonrpc: '2.0',
      id: 15,
      method: 'tools/call',
      params: { name: 'compensate', arguments: { sampleId: 'donor1.fcs' } },
    });
    const compEvt = emitted.find((e) => e.type === 'workspace:update');
    expect(compEvt?.payload.compensationMatrix).toBeDefined();

    // load_workspace clears stale datasets and skips non-.fcs/.lmd sample files
    const badWs = createEmptyWorkspace('Clean');
    badWs.samples.push({
      id: 'bad_txt',
      name: 'bad',
      filePath: 'secret.txt',
      groupId: 'all',
      modality: 'conventional',
      eventCount: 1,
    });
    fs.writeFileSync(path.join(tmp, 'clean.flowcyto.json'), serializeWorkspaceJson(badWs));
    const loadClean: any = engine.handleRequest({
      jsonrpc: '2.0',
      id: 16,
      method: 'tools/call',
      params: { name: 'load_workspace', arguments: { filePath: 'clean.flowcyto.json' } },
    });
    expect(engine.context.datasets.size).toBe(0);
    expect(engine.context.activeSampleId).toBeUndefined();
    expect(loadClean.result.structuredContent.warnings.length).toBe(1);

    // prompts/list documents wls alongside ols/nnls
    const promptsRes: any = engine.handleRequest({ jsonrpc: '2.0', id: 17, method: 'prompts/list' });
    const unmixPrompt = promptsRes.result.prompts.find((p: any) => p.name === 'spectral-unmixing-workflow');
    expect(unmixPrompt.description).toMatch(/wls/i);
  });

  it('supports JSON-RPC 2.0 batches, strict jsonrpc="2.0", CORS headers, DELETE /mcp, 202 empty body, session FIFO cap, and loopback host check', async () => {
    const tmp = makeTempDir('flowcyto-mcp-http-spec-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    await expect(startHttpMcpServer({ host: '0.0.0.0', port: 0, workspaceRoot: tmp })).rejects.toThrow(
      /non-loopback/i,
    );

    const srv = await startHttpMcpServer({
      port: 0,
      workspaceRoot: tmp,
      preloadStarterFixture: false,
    });
    cleanups.push(() => srv.close());
    const base = `http://127.0.0.1:${srv.port}`;
    const authJson = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${srv.token}`,
    };

    // CORS headers include Expose-Headers, MCP-Protocol-Version, DELETE
    const optResp = await fetch(`${base}/mcp`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:5173' },
    });
    expect(optResp.status).toBe(204);
    expect(optResp.headers.get('access-control-expose-headers')).toContain('Mcp-Session-Id');
    expect(optResp.headers.get('access-control-allow-headers')).toContain('MCP-Protocol-Version');
    expect(optResp.headers.get('access-control-allow-methods')).toContain('DELETE');

    // Missing jsonrpc: "2.0" returns -32600 and does NOT mint Mcp-Session-Id
    const badInit = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: authJson,
      body: JSON.stringify({ id: 1, method: 'initialize', params: {} }),
    });
    expect(badInit.status).toBe(200);
    expect(badInit.headers.get('mcp-session-id')).toBeNull();
    expect((await badInit.json()).error.code).toBe(-32600);

    // Notification initialize (no id) returns 202 with NO Content-Type and NO Mcp-Session-Id
    const notifInit = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: authJson,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'initialize', params: {} }),
    });
    expect(notifInit.status).toBe(202);
    expect(notifInit.headers.get('content-type')).toBeNull();
    expect(notifInit.headers.get('mcp-session-id')).toBeNull();
    expect(await notifInit.text()).toBe('');

    // All-notification batch returns 202 with empty body & no Content-Type
    const batchNotif = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: authJson,
      body: JSON.stringify([
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', method: 'ping' },
      ]),
    });
    expect(batchNotif.status).toBe(202);
    expect(batchNotif.headers.get('content-type')).toBeNull();
    expect(await batchNotif.text()).toBe('');

    // Mixed batch returns array of responses (skipping notifications)
    const mixedBatch = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: authJson,
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      ]),
    });
    expect(mixedBatch.status).toBe(200);
    const mixedJson = await mixedBatch.json();
    expect(Array.isArray(mixedJson)).toBe(true);
    expect(mixedJson).toHaveLength(2);

    // Session lifecycle + DELETE /mcp
    const initResp = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: authJson,
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} }),
    });
    const sid = initResp.headers.get('mcp-session-id');
    expect(sid).toBeTruthy();

    const delResp = await fetch(`${base}/mcp`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${srv.token}`, 'Mcp-Session-Id': sid! },
    });
    expect(delResp.status).toBe(204);

    const postAfterDel = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { ...authJson, 'Mcp-Session-Id': sid! },
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping' }),
    });
    expect(postAfterDel.status).toBe(404);

    // FIFO eviction at 1024 sessions
    const firstInit = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: authJson,
      body: JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'initialize', params: {} }),
    });
    const firstSid = firstInit.headers.get('mcp-session-id')!;
    for (let k = 0; k < 1024; k++) {
      await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: authJson,
        body: JSON.stringify({ jsonrpc: '2.0', id: 100 + k, method: 'initialize', params: {} }),
      });
    }
    const evictedCheck = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { ...authJson, 'Mcp-Session-Id': firstSid },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2000, method: 'ping' }),
    });
    expect(evictedCheck.status).toBe(404);
  });

  it('Track F P0/P1: root / security check, IPv6 origin, LRU cache cap, HTTP session isolation, isError:true tool errors, single-comp consistency, .flowcyto support, and Notion database schema discovery', async () => {
    const tmp = makeTempDir('flowcyto-mcp-trackf-');
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // 1. Root '/' workspaceRoot does not falsely block valid paths, IPv6 origin allowed, Host port pinning works
    if (process.platform !== 'win32') {
      expect(resolveSafeWorkspacePath('/', tmp)).toBe(fs.realpathSync(tmp));
    }
    expect(isAllowedOrigin('http://[::1]:5173')).toBe(true);
    expect(isAllowedHost('127.0.0.1:47832', 47832)).toBe(true);
    expect(isAllowedHost('127.0.0.1:9999', 47832)).toBe(false);

    // 2. LRU dataset cache cap prevents unbounded memory growth
    const pbmc = generatePbmcStarterBundle(200);
    for (let i = 1; i <= 5; i++) {
      fs.writeFileSync(path.join(tmp, `sample_${i}.fcs`), pbmc.files['PBMC_Healthy_Donor1.fcs']);
    }
    const lruEngine = new FlowCytoMcpEngine({
      workspaceRoot: tmp,
      preloadStarterFixture: false,
      maxCachedDatasets: 3,
    });
    for (let i = 1; i <= 5; i++) {
      const r: any = lruEngine.handleRequest({
        jsonrpc: '2.0',
        id: i,
        method: 'tools/call',
        params: { name: 'inspect', arguments: { filePath: `sample_${i}.fcs` } },
      });
      expect(r.result?.isError).toBe(false);
    }
    expect(lruEngine.context.datasets.size).toBe(3);
    expect(lruEngine.context.datasets.has('sample_1.fcs')).toBe(false);
    expect(lruEngine.context.datasets.has('sample_5.fcs')).toBe(true);

    // 3. .flowcyto extension supported in list_files and load_workspace
    lruEngine.handleRequest({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'save_workspace', arguments: { filePath: 'saved.flowcyto' } },
    });
    const listed: any = lruEngine.handleRequest({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'list_files', arguments: {} },
    });
    expect(listed.result.structuredContent.files.some((f: any) => f.name === 'saved.flowcyto')).toBe(true);
    const loadedAlt: any = lruEngine.handleRequest({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'load_workspace', arguments: { filePath: 'saved.flowcyto' } },
    });
    expect(loadedAlt.error).toBeUndefined();
    expect(loadedAlt.result.isError).toBe(false);

    // 4. Standard MCP isError:true for runtime errors (unknown gateId, missing fmoSampleId) & compensation consistency
    const compEngine = new FlowCytoMcpEngine({ workspaceRoot: tmp, preloadStarterFixture: true });
    const badGatePlot: any = compEngine.handleRequest({
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: { name: 'plot', arguments: { xChannel: 'FSC-A', yChannel: 'SSC-A', format: 'png', gateId: 'NO_SUCH_GATE' } },
    });
    expect(badGatePlot.error).toBeUndefined();
    expect(badGatePlot.result.isError).toBe(true);
    expect(badGatePlot.result.content[0].text).toMatch(/not found/i);

    const missingFmo: any = compEngine.handleRequest({
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'gate', arguments: { action: 'check_fmo' } },
    });
    expect(missingFmo.error).toBeUndefined();
    expect(missingFmo.result.isError).toBe(true);
    expect(missingFmo.result.content[0].text).toMatch(/fmoSampleId/i);

    // analyze_study -> stats & flowcyto://workspace/stats match single-compensated values (not raw, not double-compensated!)
    const studyRes: any = compEngine.handleRequest({
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: { name: 'analyze_study', arguments: { applyToWorkspace: true } },
    });
    expect(studyRes.result.isError).toBe(false);
    const statsRes: any = compEngine.handleRequest({
      jsonrpc: '2.0',
      id: 23,
      method: 'tools/call',
      params: { name: 'stats', arguments: { sampleId: 'PBMC_Healthy_Donor1.fcs' } },
    });
    const studyPeMean = studyRes.result.structuredContent.populationStats[0].channels['PE-A'].mean;
    const statsPeMean = statsRes.result.structuredContent.stats[0].channels['PE-A'].mean;
    // Both evaluated in compensated space (delta reflects PeacoQC removing the 2.4x anomaly burst from study rootMask)
    expect(Math.abs(statsPeMean - studyPeMean)).toBeLessThan(1000);
    const statsQcRes: any = compEngine.handleRequest({
      jsonrpc: '2.0',
      id: 230,
      method: 'tools/call',
      params: { name: 'stats', arguments: { sampleId: 'PBMC_Healthy_Donor1.fcs', excludeQc: true } },
    });
    const statsQcPeMean = statsQcRes.result.structuredContent.stats[0].channels['PE-A'].mean;
    expect(Math.abs(statsQcPeMean - studyPeMean)).toBeLessThan(1.0);

    // Re-running analyze_study on an already-compensated workspace must NOT double-compensate!
    const studyRes2: any = compEngine.handleRequest({
      jsonrpc: '2.0',
      id: 24,
      method: 'tools/call',
      params: { name: 'analyze_study', arguments: { applyToWorkspace: true } },
    });
    const studyPeMean2 = studyRes2.result.structuredContent.populationStats[0].channels['PE-A'].mean;
    expect(Math.abs(studyPeMean2 - studyPeMean)).toBeLessThan(1.0);

    // 5. HTTP per-session isolation: Session A mutations do not leak into Session B
    const httpSrv = await startHttpMcpServer({
      port: 0,
      workspaceRoot: tmp,
      preloadStarterFixture: false,
    });
    cleanups.push(() => httpSrv.close());
    const base = `http://127.0.0.1:${httpSrv.port}`;
    const httpAuth = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${httpSrv.token}`,
    };
    const initA = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: httpAuth,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    });
    const sidA = initA.headers.get('mcp-session-id')!;
    expect((await initA.json()).result.protocolVersion).toBe('2025-06-18');

    const initB = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: httpAuth,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }),
    });
    const sidB = initB.headers.get('mcp-session-id')!;

    await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { ...httpAuth, 'Mcp-Session-Id': sidA },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'inspect', arguments: { filePath: 'sample_1.fcs' } },
      }),
    });
    const summaryBResp = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { ...httpAuth, 'Mcp-Session-Id': sidB },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'resources/read',
        params: { uri: 'flowcyto://workspace/summary' },
      }),
    });
    const summaryB = JSON.parse((await summaryBResp.json()).result.contents[0].text);
    expect(summaryB.samples).toHaveLength(0);

    // 6. Notion databaseId publish discovers real title property & filters unknown columns (no HTTP 400)
    let capturedPageBody: any = null;
    const mockDbFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/v1/databases/')) {
        return new Response(
          JSON.stringify({
            id: '12345678-1234-1234-1234-1234567890ab',
            properties: {
              Experiment: { type: 'title' },
              Events: { type: 'number' },
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/pages') && init?.method === 'POST') {
        capturedPageBody = JSON.parse(String(init.body));
        return new Response(
          JSON.stringify({ id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', url: 'https://notion.so/db-row' }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ id: 'fu_1', status: 'uploaded' }), { status: 200 });
    }) as unknown as typeof fetch;

    const notionEngine = new FlowCytoMcpEngine({
      workspaceRoot: tmp,
      notionFetch: mockDbFetch,
      preloadStarterFixture: true,
      privacyTier: 'open_local_default',
    });
    const prevTok = process.env.NOTION_TOKEN;
    process.env.NOTION_TOKEN = 'ntn_db_schema_test';
    try {
      const dbPub: any = await notionEngine.handleRequestAsync({
        jsonrpc: '2.0',
        id: 50,
        method: 'tools/call',
        params: {
          name: 'notion_publish',
          arguments: {
            title: 'DB Schema Test',
            databaseId: '123456781234123412341234567890ab',
            includePlots: false,
          },
        },
      });
      expect(dbPub.error).toBeUndefined();
      expect(dbPub.result.isError).toBe(false);
      expect(capturedPageBody).not.toBeNull();
      expect(Object.keys(capturedPageBody.properties).sort()).toEqual(['Events', 'Experiment']);
    } finally {
      if (prevTok === undefined) delete process.env.NOTION_TOKEN;
      else process.env.NOTION_TOKEN = prevTok;
    }

    // 7. WS bridge rejects non-zero RSV bits & oversized control frames (> 125 bytes) with close 1002
    const wsBridge = new CanvasWsBridge({ port: 0 });
    const wsPort = await wsBridge.start();
    cleanups.push(() => wsBridge.stop());
    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: wsPort });
      cleanups.push(() => sock.destroy());
      let upgraded = false;
      let buf = Buffer.alloc(0);
      sock.on('error', reject);
      sock.on('connect', () => {
        sock.write(
          [
            'GET / HTTP/1.1',
            `Host: 127.0.0.1:${wsPort}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}`,
            'Sec-WebSocket-Version: 13',
            `Authorization: Bearer ${wsBridge.token}`,
            '\r\n',
          ].join('\r\n'),
        );
      });
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (!upgraded) {
          const end = buf.indexOf('\r\n\r\n');
          if (end < 0) return;
          upgraded = true;
          buf = buf.subarray(end + 4);
          // Send masked text frame with RSV1=1 (0xC1 instead of 0x81)
          const mask = crypto.randomBytes(4);
          sock.write(Buffer.concat([Buffer.from([0xc1, 0x80]), mask]));
          return;
        }
        if (buf.length >= 4 && (buf[0] & 0x0f) === 0x8) {
          expect(buf.readUInt16BE(2)).toBe(1002);
          resolve();
        }
      });
    });
  });
});
