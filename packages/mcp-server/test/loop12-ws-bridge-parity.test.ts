import crypto from 'node:crypto';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { CanvasWsBridge } from '../src/ws-bridge.js';

function rawHttpUpgrade(
  port: number,
  requestText: string,
): Promise<{ statusLine: string; socket: net.Socket; initialData: Buffer }> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const chunks: Buffer[] = [];
    let resolved = false;
    socket.on('connect', () => {
      socket.write(requestText);
    });
    socket.on('data', (chunk) => {
      chunks.push(chunk);
      const buf = Buffer.concat(chunks);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx >= 0 && !resolved) {
        resolved = true;
        const headerPart = buf.subarray(0, idx).toString('utf8');
        const statusLine = headerPart.split('\r\n')[0] ?? '';
        resolve({ statusLine, socket, initialData: buf.subarray(idx + 4) });
      }
    });
    socket.on('error', (err) => {
      if (!resolved) reject(err);
    });
  });
}

function buildMaskedClientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = crypto.randomBytes(4);
  const len = payload.length;
  const header = Buffer.from([0x80 | (opcode & 0x0f), 0x80 | len]);
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, masked]);
}

describe('Loop 12 P2-FC-3: TS CanvasWsBridge auth & binary-frame parity with Rust ws_bridge.rs', () => {
  const bridges: CanvasWsBridge[] = [];

  afterEach(async () => {
    while (bridges.length > 0) {
      await bridges.pop()!.stop();
    }
  });

  it('rejects duplicate Authorization, fails closed on malformed Authorization even with valid query/subprotocol token, rejects duplicate subprotocol/query tokens, and closes binary frames with 1003', async () => {
    const token = 'a'.repeat(48);
    const bridge = new CanvasWsBridge({ port: 0, token });
    bridges.push(bridge);
    const port = await bridge.start();
    const wsKey = crypto.randomBytes(16).toString('base64');

    // 1. Duplicate Authorization headers MUST return 401
    const dupAuth = await rawHttpUpgrade(
      port,
      `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer ${token}\r\nAuthorization: Bearer ${token}\r\n\r\n`,
    );
    expect(dupAuth.statusLine).toContain('401');
    dupAuth.socket.destroy();

    // 2. Malformed Authorization header MUST fail closed without falling through to valid ?token=
    const badAuthFallthrough = await rawHttpUpgrade(
      port,
      `GET /?token=${token} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\nAuthorization: Basic dXNlcjpwYXNz\r\nSec-WebSocket-Protocol: flowcyto-v1, flowcyto-token.${token}\r\n\r\n`,
    );
    expect(badAuthFallthrough.statusLine).toContain('401');
    badAuthFallthrough.socket.destroy();

    // 3. Duplicate flowcyto-token.* subprotocol tokens MUST return 401
    const dupSub = await rawHttpUpgrade(
      port,
      `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: flowcyto-v1, flowcyto-token.wrong, flowcyto-token.${token}\r\n\r\n`,
    );
    expect(dupSub.statusLine).toContain('401');
    dupSub.socket.destroy();

    // 4. Duplicate ?token= query params MUST return 401
    const dupQuery = await rawHttpUpgrade(
      port,
      `GET /?token=wrong&token=${token} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
    expect(dupQuery.statusLine).toContain('401');
    dupQuery.socket.destroy();

    // 5. Valid upgrade followed by binary frame (opcode 0x2) MUST receive WS Close frame with status code 1003
    const valid = await rawHttpUpgrade(
      port,
      `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer ${token}\r\n\r\n`,
    );
    expect(valid.statusLine).toContain('101');

    const closeCode = await new Promise<number>((resolve, reject) => {
      const rx: Buffer[] = valid.initialData.length > 0 ? [valid.initialData] : [];
      const timer = setTimeout(() => reject(new Error('Timed out waiting for 1003 Close frame')), 3000);
      valid.socket.on('data', (chunk) => {
        rx.push(chunk);
        const all = Buffer.concat(rx);
        // Find Close frame (0x88) in server stream
        for (let i = 0; i + 4 <= all.length; i++) {
          if (all[i] === 0x88 && (all[i + 1] & 0x7f) >= 2) {
            clearTimeout(timer);
            resolve(all.readUInt16BE(i + 2));
            return;
          }
        }
      });
      valid.socket.write(buildMaskedClientFrame(0x2, Buffer.from([1, 2, 3, 4])));
    });
    expect(closeCode).toBe(1003);
    valid.socket.destroy();
  });
});
