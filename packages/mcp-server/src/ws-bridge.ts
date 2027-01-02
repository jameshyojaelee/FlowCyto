import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  generateLaunchToken,
  hasDuplicateOriginHeader,
  isAllowedHost,
  isAllowedOrigin,
  SecurityError,
  verifyBearerToken,
  verifyTokenConstantTime,
  writeSecretFile0600,
} from './security.js';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const OSI_LIVE_V2_PROTOCOL = 'osi-live-v2' as const;
export const OSI_HANDOFF_V2_PROTOCOL = 'osi-handoff-v2' as const;
export const SIGCURVE_HANDOFF_V1_PROTOCOL = 'sigcurve-handoff-v1' as const;

export const OSI_LIVE_V2_APPS = [
  'pixelogy',
  'flowcyto',
  'pstash',
  'figsmith',
  'sigcurve',
  'openscienceinfra-ios',
] as const;

export type OsiLiveAppId = (typeof OSI_LIVE_V2_APPS)[number];

const OSI_LIVE_V2_APP_SET: ReadonlySet<string> = new Set<string>(OSI_LIVE_V2_APPS);

export const OSI_LIVE_V2_PORTS: Readonly<Record<OsiLiveAppId, number>> = {
  flowcyto: 47831,
  sigcurve: 47841,
  pixelogy: 47851,
  pstash: 47861,
  figsmith: 47871,
  'openscienceinfra-ios': 47881,
};

const OSI_SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const OSI_NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const OSI_ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const OSI_MIN_SECRET_BYTES = 16;
const OSI_DEFAULT_MAX_AGE_MS = 5 * 60 * 1000;
const OSI_DEFAULT_MAX_FUTURE_SKEW_MS = 30 * 1000;
const OSI_DEFAULT_REPLAY_CACHE_MAX = 10_000;
const STRICT_LOOPBACK_RAW_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])$/i;

export interface OsiLiveV2EnvelopeLike {
  protocol: typeof OSI_LIVE_V2_PROTOCOL;
  envelopeId: string;
  sourceApp: OsiLiveAppId;
  targetApp: OsiLiveAppId;
  messageType: string;
  sentAtIso: string;
  nonce: string;
  seq?: number;
  payload: { kind: string };
  hmacAlg: 'HMAC-SHA256';
  hmacSha256: string;
}

export function isLoopbackOsiUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 2048) return false;
  if (/[\s\x00-\x1f\x7f]/.test(rawUrl)) return false;
  const schemeMatch = rawUrl.match(/^(ws:|wss:|http:|https:)\/\//i);
  if (!schemeMatch) return false;
  const afterScheme = rawUrl.slice(schemeMatch[0].length);
  const authority = afterScheme.split(/[/?#]/)[0] ?? '';
  if (!authority || authority.includes('@') || authority.includes('\\')) return false;

  let rawHost = authority;
  let rawPort: string | null = null;
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']');
    if (close < 0) return false;
    rawHost = authority.slice(0, close + 1);
    const rest = authority.slice(close + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(':')) return false;
      rawPort = rest.slice(1);
    }
  } else {
    const colon = authority.indexOf(':');
    if (colon >= 0) {
      if (authority.indexOf(':', colon + 1) >= 0) return false;
      rawHost = authority.slice(0, colon);
      rawPort = authority.slice(colon + 1);
    }
  }

  if (!STRICT_LOOPBACK_RAW_HOST_RE.test(rawHost)) return false;
  if (rawPort !== null) {
    if (!/^\d{1,5}$/.test(rawPort)) return false;
    const portNum = Number(rawPort);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return false;
  }

  try {
    const parsed = new URL(rawUrl);
    if (parsed.username !== '' || parsed.password !== '') return false;
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function canonicalJsonRfc8785(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('RFC 8785 canonical JSON forbids non-finite numbers');
    }
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => {
      if (item === undefined) throw new Error('RFC 8785 canonical JSON forbids undefined array elements');
      return canonicalJsonRfc8785(item);
    }).join(',')}]`;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts: string[] = [];
    for (const key of keys) {
      const v = obj[key];
      if (v === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJsonRfc8785(v)}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new Error(`Unsupported canonical JSON value type "${typeof value}"`);
}

export interface VerifyOsiLiveV2FrameResult {
  ok: boolean;
  code?: string;
  error?: string;
  envelope?: OsiLiveV2EnvelopeLike;
}

export function verifyOsiLiveV2Frame(
  raw: unknown,
  options?: {
    secret?: string;
    replayCache?: Map<string, number>;
    nowMs?: number;
    maxAgeMs?: number;
    maxFutureSkewMs?: number;
    maxReplayEntries?: number;
  },
): VerifyOsiLiveV2FrameResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'OSI_INVALID_ENVELOPE', error: 'osi-live-v2 frame must be a JSON object' };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.protocol !== OSI_LIVE_V2_PROTOCOL) {
    return { ok: false, code: 'OSI_INVALID_ENVELOPE', error: 'Invalid osi-live-v2 protocol field' };
  }
  if (typeof obj.envelopeId !== 'string' || obj.envelopeId.length === 0 || obj.envelopeId.length > 128) {
    return { ok: false, code: 'OSI_INVALID_ENVELOPE', error: 'Invalid osi-live-v2 envelopeId' };
  }
  if (typeof obj.sourceApp !== 'string' || !OSI_LIVE_V2_APP_SET.has(obj.sourceApp)) {
    return { ok: false, code: 'OSI_APP_MISMATCH', error: `Disallowed sourceApp "${String(obj.sourceApp)}"` };
  }
  if (typeof obj.targetApp !== 'string' || !OSI_LIVE_V2_APP_SET.has(obj.targetApp)) {
    return { ok: false, code: 'OSI_APP_MISMATCH', error: `Disallowed targetApp "${String(obj.targetApp)}"` };
  }
  if (obj.sourceApp === obj.targetApp) {
    return { ok: false, code: 'OSI_APP_MISMATCH', error: 'sourceApp and targetApp must differ' };
  }
  if (typeof obj.messageType !== 'string' || obj.messageType.length === 0) {
    return { ok: false, code: 'OSI_INVALID_ENVELOPE', error: 'Missing osi-live-v2 messageType' };
  }
  if (typeof obj.sentAtIso !== 'string' || !OSI_ISO_DATETIME_RE.test(obj.sentAtIso)) {
    return { ok: false, code: 'OSI_INVALID_ENVELOPE', error: 'Invalid osi-live-v2 sentAtIso' };
  }
  if (typeof obj.nonce !== 'string' || !OSI_NONCE_RE.test(obj.nonce)) {
    return { ok: false, code: 'OSI_INVALID_ENVELOPE', error: 'Invalid osi-live-v2 nonce' };
  }
  if (obj.seq !== undefined && (typeof obj.seq !== 'number' || !Number.isInteger(obj.seq) || obj.seq < 0)) {
    return { ok: false, code: 'OSI_INVALID_ENVELOPE', error: 'Invalid osi-live-v2 seq' };
  }
  if (obj.hmacAlg !== 'HMAC-SHA256') {
    return { ok: false, code: 'OSI_INVALID_ENVELOPE', error: 'Unsupported osi-live-v2 hmacAlg' };
  }
  if (typeof obj.hmacSha256 !== 'string' || !OSI_SHA256_HEX_RE.test(obj.hmacSha256)) {
    return { ok: false, code: 'OSI_INVALID_ENVELOPE', error: 'Invalid osi-live-v2 hmacSha256' };
  }
  if (!obj.payload || typeof obj.payload !== 'object' || Array.isArray(obj.payload)) {
    return { ok: false, code: 'OSI_INVALID_ENVELOPE', error: 'Missing osi-live-v2 payload object' };
  }
  const payload = obj.payload as Record<string, unknown>;
  if (typeof payload.kind !== 'string' || payload.kind !== obj.messageType) {
    return {
      ok: false,
      code: 'OSI_INVALID_ENVELOPE',
      error: `messageType "${obj.messageType}" does not match payload.kind "${String(payload.kind)}"`,
    };
  }

  const envelope: OsiLiveV2EnvelopeLike = {
    protocol: OSI_LIVE_V2_PROTOCOL,
    envelopeId: obj.envelopeId,
    sourceApp: obj.sourceApp as OsiLiveAppId,
    targetApp: obj.targetApp as OsiLiveAppId,
    messageType: obj.messageType,
    sentAtIso: obj.sentAtIso,
    nonce: obj.nonce,
    ...(obj.seq !== undefined ? { seq: obj.seq as number } : {}),
    payload: payload as { kind: string; [key: string]: unknown },
    hmacAlg: 'HMAC-SHA256',
    hmacSha256: obj.hmacSha256,
  };

  if (options?.secret !== undefined) {
    const secretBuf = Buffer.from(options.secret, 'utf8');
    if (secretBuf.length < OSI_MIN_SECRET_BYTES) {
      return { ok: false, code: 'OSI_WEAK_SECRET', error: 'OSI HMAC secret must be >= 16 bytes' };
    }
    const nowMs = options.nowMs ?? Date.now();
    const maxAgeMs = options.maxAgeMs ?? OSI_DEFAULT_MAX_AGE_MS;
    const maxFutureSkewMs = options.maxFutureSkewMs ?? OSI_DEFAULT_MAX_FUTURE_SKEW_MS;
    const sentAtMs = Date.parse(envelope.sentAtIso);
    if (!Number.isFinite(sentAtMs)) {
      return { ok: false, code: 'OSI_INVALID_ENVELOPE', error: 'Unparseable sentAtIso timestamp' };
    }
    if (nowMs - sentAtMs > maxAgeMs) {
      return { ok: false, code: 'OSI_EXPIRED_ENVELOPE', error: 'osi-live-v2 envelope expired' };
    }
    if (sentAtMs - nowMs > maxFutureSkewMs) {
      return { ok: false, code: 'OSI_FUTURE_TIMESTAMP', error: 'osi-live-v2 timestamp is too far in the future' };
    }

    const unsigned = {
      protocol: envelope.protocol,
      envelopeId: envelope.envelopeId,
      sourceApp: envelope.sourceApp,
      targetApp: envelope.targetApp,
      messageType: envelope.messageType,
      sentAtIso: envelope.sentAtIso,
      nonce: envelope.nonce,
      ...(envelope.seq !== undefined ? { seq: envelope.seq } : {}),
      payload: envelope.payload,
    };
    let canonical: string;
    try {
      canonical = canonicalJsonRfc8785(unsigned);
    } catch (err) {
      return {
        ok: false,
        code: 'OSI_INVALID_ENVELOPE',
        error: err instanceof Error ? err.message : 'Canonical JSON serialization failed',
      };
    }

    const expectedMac = crypto
      .createHmac('sha256', secretBuf)
      .update(`${OSI_LIVE_V2_PROTOCOL}\n${canonical}`, 'utf8')
      .digest();
    const providedMac = Buffer.from(envelope.hmacSha256, 'hex');
    if (expectedMac.length !== providedMac.length || !crypto.timingSafeEqual(expectedMac, providedMac)) {
      return { ok: false, code: 'OSI_INVALID_SIGNATURE', error: 'osi-live-v2 HMAC-SHA256 verification failed' };
    }

    if (options.replayCache) {
      const cache = options.replayCache;
      for (const [k, exp] of cache.entries()) {
        if (exp <= nowMs) cache.delete(k);
      }
      const key = `${envelope.sourceApp}:${envelope.nonce}`;
      const existing = cache.get(key);
      if (existing !== undefined && existing > nowMs) {
        return { ok: false, code: 'OSI_REPLAY_DETECTED', error: 'Replayed osi-live-v2 nonce rejected' };
      }
      const maxEntries = options.maxReplayEntries ?? OSI_DEFAULT_REPLAY_CACHE_MAX;
      while (cache.size >= maxEntries) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
      cache.set(key, nowMs + maxAgeMs);
    }
  }

  return { ok: true, envelope };
}

export type WsBridgeEventType =
  | 'workspace:update'
  | 'gate:propose'
  | 'plot:focus'
  | 'qc:highlight'
  | 'sample:load'
  | 'agent_activity'
  | 'agent_presence'
  | 'osi-live-v2'
  | 'osi-handoff-v2'
  | 'sigcurve-handoff-v1'
  | 'ping'
  | 'ack'
  | 'error';

export interface AgentPresencePayload {
  clientId: string;
  clientName: string;
  displayName: string;
  clientVersion?: string;
  state: 'connected' | 'disconnected';
  timestamp: string;
}

export interface AgentActivityPayload {
  tool: string;
  summary: string;
  timestamp: string;
  sampleName?: string;
  gateCount?: number;
  clientName?: string;
  clientDisplayName?: string;
}

const KNOWN_MCP_CLIENT_LABELS: ReadonlyArray<readonly [RegExp, string]> = [
  [/claude[-_\s]?desktop|claude[-_\s]?ai/i, 'Claude Desktop'],
  [/claude[-_\s]?code/i, 'Claude Code'],
  [/cursor/i, 'Cursor'],
  [/windsurf|codeium/i, 'Windsurf'],
  [/antigravity|agy/i, 'Antigravity'],
  [/codex/i, 'Codex CLI'],
  [/gemini[-_\s]?cli|^gemini$/i, 'Gemini CLI'],
  [/cline/i, 'Cline'],
  [/continue/i, 'Continue'],
  [/vscode|visual[-_\s]?studio[-_\s]?code/i, 'VS Code'],
  [/chatgpt|openai/i, 'ChatGPT'],
];

/**
 * Convert an MCP `initialize.params.clientInfo.name` identifier into a clean user-facing label.
 */
export function formatMcpClientDisplayName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return 'MCP Client';
  for (const [pattern, label] of KNOWN_MCP_CLIENT_LABELS) {
    if (pattern.test(trimmed)) return label;
  }
  return trimmed
    .replace(/[-_]+/g, ' ')
    .replace(/\b[a-z]/g, (ch) => ch.toUpperCase())
    .slice(0, 48);
}

export interface WsBridgeMessage {
  type: WsBridgeEventType;
  id?: string;
  event?: string;
  status?: string;
  timestamp?: string;
  payload?: unknown;
}

export interface WsBridgeBroadcaster {
  broadcast(msg: WsBridgeMessage, excludeClientId?: string): number;
  flush?: () => Promise<void>;
  stop?: () => Promise<void>;
}

export interface WsBridgeEndpoint {
  host: string;
  port: number;
  url: string;
}

/**
 * Resolve the FlowCyto WS bridge endpoint from explicit options, `FLOWCYTO_WS_URL`,
 * and `FLOWCYTO_WS_PORT` environment variables (defaulting to `ws://127.0.0.1:47831`).
 */
function normalizeLoopbackHost(rawHost: string): string {
  const unbracketed = rawHost.trim().replace(/^\[|\]$/g, '');
  if (unbracketed.includes(':')) {
    try {
      const u = new URL(`http://[${unbracketed}]`);
      return u.hostname.replace(/^\[|\]$/g, '');
    } catch {
      return unbracketed;
    }
  }
  return unbracketed;
}

function formatHostForAuthority(host: string): string {
  const clean = host.replace(/^\[|\]$/g, '');
  return clean.includes(':') ? `[${clean}]` : clean;
}

function isLoopbackHost(host: string): boolean {
  const lower = normalizeLoopbackHost(host).toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1';
}

export function resolveWsBridgeEndpoint(
  options: { host?: string; port?: number; wsUrl?: string; env?: NodeJS.ProcessEnv } = {},
): WsBridgeEndpoint {
  const env = options.env ?? process.env;
  let host = '127.0.0.1';
  let port = 47831;

  const rawUrl = options.wsUrl ?? env.FLOWCYTO_WS_URL;
  if (rawUrl && rawUrl.trim().length > 0) {
    try {
      const parsed = new URL(rawUrl.trim());
      if (parsed.hostname) {
        host = normalizeLoopbackHost(parsed.hostname);
      }
      if (parsed.port) {
        const parsedPort = Number.parseInt(parsed.port, 10);
        if (Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535) {
          port = parsedPort;
        }
      }
    } catch {
      // Ignore malformed FLOWCYTO_WS_URL and fall back to FLOWCYTO_WS_PORT / defaults
    }
  }

  if (env.FLOWCYTO_WS_PORT && !options.wsUrl && !env.FLOWCYTO_WS_URL) {
    const envPort = Number.parseInt(env.FLOWCYTO_WS_PORT, 10);
    if (Number.isInteger(envPort) && envPort >= 0 && envPort <= 65535) {
      port = envPort;
    }
  } else if (env.FLOWCYTO_WS_PORT && options.port === undefined) {
    // Allow explicit FLOWCYTO_WS_PORT if URL omitted a port
    const raw = (options.wsUrl ?? env.FLOWCYTO_WS_URL ?? '').trim();
    let urlHadPort = false;
    try {
      urlHadPort = raw.length > 0 && new URL(raw).port !== '';
    } catch {
      urlHadPort = false;
    }
    if (!urlHadPort) {
      const envPort = Number.parseInt(env.FLOWCYTO_WS_PORT, 10);
      if (Number.isInteger(envPort) && envPort >= 0 && envPort <= 65535) {
        port = envPort;
      }
    }
  }

  if (options.host !== undefined && options.host.trim().length > 0) {
    host = normalizeLoopbackHost(options.host);
  }
  if (options.port !== undefined && Number.isInteger(options.port) && options.port >= 0 && options.port <= 65535) {
    port = options.port;
  }

  if (!isLoopbackHost(host)) {
    throw new Error(`Refusing non-loopback WS bridge host: "${host}"`);
  }

  return { host, port, url: `ws://${formatHostForAuthority(host)}:${port}` };
}

/**
 * Push a signed `osi-live-v2` envelope to a target OSI peer's strict loopback bridge
 * (e.g. Pixelogy on `127.0.0.1:47851`, FlowCyto on `127.0.0.1:47831`).
 */
export async function pushOsiLiveV2Envelope(
  envelope: OsiLiveV2EnvelopeLike,
  options: {
    host?: string;
    port?: number;
    wsUrl?: string;
    token?: string;
    timeoutMs?: number;
  } = {},
): Promise<{ ok: boolean; statusCode?: number; ack?: WsBridgeMessage; error?: string }> {
  const defaultPort = OSI_LIVE_V2_PORTS[envelope.targetApp] ?? OSI_LIVE_V2_PORTS.pixelogy;
  if (options.wsUrl !== undefined && !isLoopbackOsiUrl(options.wsUrl)) {
    throw new SecurityError(`Refusing non-loopback osi-live-v2 URL: "${options.wsUrl}"`, 403);
  }
  return pushWsBridgeEvent(envelope, {
    host: options.host ?? '127.0.0.1',
    port: options.wsUrl ? options.port : (options.port ?? defaultPort),
    wsUrl: options.wsUrl,
    token: options.token,
    timeoutMs: options.timeoutMs,
  });
}

export interface CanvasWsBridgeOptions {
  port?: number;
  host?: string;
  wsUrl?: string;
  /** Per-launch shared secret required on every WebSocket upgrade (auto-generated 256-bit hex if omitted). */
  token?: string;
  /** Optional path where the launch token is written with mode 0600. */
  tokenFile?: string;
  /** Optional HMAC-SHA256 shared secret for verifying `osi-live-v2` frames before forwarding. */
  osiLiveV2Secret?: string;
  /** Optional maximum envelope age in ms for `osi-live-v2` frames (default 5 minutes). */
  osiLiveV2MaxAgeMs?: number;
  /** Optional maximum future clock skew in ms for `osi-live-v2` frames (default 30 seconds). */
  osiLiveV2MaxFutureSkewMs?: number;
  maxPayloadBytes?: number;
  maxClients?: number;
  onMessage?: (msg: WsBridgeMessage) => void;
}

interface WsClient {
  id: string;
  socket: net.Socket;
  rxChunks: Buffer[];
  rxBytes: number;
  closed: boolean;
  fragmentOpcode: number | null;
  fragmentChunks: Buffer[];
  fragmentBytes: number;
}

const MAX_FRAGMENT_FRAMES = 256;
const MAX_WRITE_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_CLIENT_RX_BYTES = 4 * 1024 * 1024;
const VALID_WS_OPCODES = new Set([0x0, 0x1, 0x2, 0x8, 0x9, 0xA]);

/** Encode a single unmasked server-to-client RFC 6455 WebSocket frame. */
function encodeServerFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/** Encode a masked client-to-server RFC 6455 WebSocket frame. */
function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  const maskKey = crypto.randomBytes(4);
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i] ^ maskKey[i & 3];
  }
  return Buffer.concat([header, maskKey, masked]);
}

function encodeCloseFrame(code: number, reason = ''): Buffer {
  const reasonBuf = Buffer.from(reason, 'utf8');
  const payload = Buffer.alloc(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  return encodeServerFrame(0x8, payload);
}

/**
 * Localhost WebSocket bridge (`127.0.0.1:47831`) connecting FlowCyto CLI (`--sync`),
 * MCP server, and Desktop/Web Studio with strict Origin/Host enforcement and payload limits.
 */
export class CanvasWsBridge implements WsBridgeBroadcaster {
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly authToken: string;
  private readonly tokenFile?: string;
  private readonly osiLiveV2Secret?: string;
  private readonly osiLiveV2MaxAgeMs: number;
  private readonly osiLiveV2MaxFutureSkewMs: number;
  private readonly osiReplayCache = new Map<string, number>();
  private readonly maxPayloadBytes: number;
  private readonly maxClients: number;
  private readonly onMessage?: (msg: WsBridgeMessage) => void;
  private server: http.Server | null = null;
  private clients = new Set<WsClient>();
  private actualPort = 0;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: CanvasWsBridgeOptions = {}) {
    const endpoint = resolveWsBridgeEndpoint({
      host: options.host,
      port: options.port,
      wsUrl: options.wsUrl,
    });
    if (options.token !== undefined && options.token.trim().length === 0) {
      throw new SecurityError('WS bridge token must not be empty', 400);
    }
    if (
      options.osiLiveV2Secret !== undefined &&
      Buffer.byteLength(options.osiLiveV2Secret, 'utf8') < OSI_MIN_SECRET_BYTES
    ) {
      throw new SecurityError(
        `osi-live-v2 HMAC secret must be at least ${OSI_MIN_SECRET_BYTES} bytes`,
        400,
      );
    }
    this.host = endpoint.host;
    this.requestedPort = options.port !== undefined ? options.port : endpoint.port;
    this.authToken = options.token ?? generateLaunchToken();
    this.tokenFile = options.tokenFile;
    this.osiLiveV2Secret = options.osiLiveV2Secret;
    this.osiLiveV2MaxAgeMs = options.osiLiveV2MaxAgeMs ?? OSI_DEFAULT_MAX_AGE_MS;
    this.osiLiveV2MaxFutureSkewMs = options.osiLiveV2MaxFutureSkewMs ?? OSI_DEFAULT_MAX_FUTURE_SKEW_MS;
    this.maxPayloadBytes = options.maxPayloadBytes ?? 1_048_576; // 1 MiB
    this.maxClients = options.maxClients ?? 16;
    this.onMessage = options.onMessage;
  }

  get port(): number {
    return this.actualPort;
  }

  get token(): string {
    return this.authToken;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  private extractNegotiatedSubprotocol(req: http.IncomingMessage): {
    token?: string;
    echoProtocol?: string;
    invalid?: boolean;
  } {
    const values: string[] = [];
    if (Array.isArray(req.rawHeaders) && req.rawHeaders.length >= 2) {
      for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
        if (req.rawHeaders[i].toLowerCase() === 'sec-websocket-protocol') {
          values.push(req.rawHeaders[i + 1]);
        }
      }
    } else {
      const raw = req.headers['sec-websocket-protocol'];
      if (Array.isArray(raw)) values.push(...raw);
      else if (typeof raw === 'string') values.push(raw);
    }
    if (values.length === 0) return {};
    const parts = values
      .join(',')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    let token: string | undefined;
    let echoProtocol: string | undefined;
    for (const p of parts) {
      if (p === 'flowcyto-v1') {
        echoProtocol = 'flowcyto-v1';
      } else if (p.startsWith('flowcyto-token.')) {
        const candidate = p.slice('flowcyto-token.'.length);
        if (!candidate || token !== undefined) {
          return { invalid: true };
        }
        token = candidate;
      }
    }
    return { token, echoProtocol };
  }

  private isAuthorizedUpgrade(req: http.IncomingMessage): boolean {
    // Mirror Rust ws_bridge.rs: reject duplicate Authorization headers and fail closed on
    // any supplied Authorization header without falling through to subprotocol/query tokens.
    const authHeaders: string[] = [];
    if (Array.isArray(req.rawHeaders) && req.rawHeaders.length >= 2) {
      for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
        if (req.rawHeaders[i].toLowerCase() === 'authorization') {
          authHeaders.push(req.rawHeaders[i + 1]);
        }
      }
    } else if (req.headers.authorization !== undefined) {
      if (Array.isArray(req.headers.authorization)) {
        authHeaders.push(...req.headers.authorization);
      } else {
        authHeaders.push(req.headers.authorization);
      }
    }
    if (authHeaders.length > 1) {
      return false;
    }
    if (authHeaders.length === 1) {
      return verifyBearerToken(authHeaders[0], this.authToken);
    }

    const sub = this.extractNegotiatedSubprotocol(req);
    if (sub.invalid) {
      return false;
    }
    if (sub.token !== undefined) {
      return verifyTokenConstantTime(sub.token, this.authToken);
    }

    try {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
      const queryTokens = parsed.searchParams.getAll('token');
      if (queryTokens.length > 1) {
        return false;
      }
      if (queryTokens.length === 1) {
        const qTok = queryTokens[0];
        if (!qTok) return false;
        return verifyTokenConstantTime(qTok, this.authToken);
      }
    } catch {
      return false;
    }
    return false;
  }

  async start(): Promise<number> {
    if (this.server) return this.actualPort;

    const server = http.createServer((req, res) => {
      if (
        hasDuplicateOriginHeader(req.rawHeaders) ||
        !isAllowedOrigin(req.headers.origin) ||
        !isAllowedHost(req.headers.host, this.actualPort || undefined)
      ) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden Origin or Host');
        return;
      }
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ok',
            bridge: 'flowcyto-ws-bridge',
            port: this.actualPort,
            clients: this.clients.size,
          }),
        );
        return;
      }
      res.writeHead(426, { 'Content-Type': 'text/plain' });
      res.end('Upgrade Required: connect via WebSocket');
    });
    server.headersTimeout = 5000;
    server.requestTimeout = 10000;

    server.on('upgrade', (req, socket: net.Socket, head) => {
      const origin = req.headers.origin;
      const host = req.headers.host;

      if (
        hasDuplicateOriginHeader(req.rawHeaders) ||
        !isAllowedOrigin(origin) ||
        !isAllowedHost(host, this.actualPort || undefined)
      ) {
        socket.write(
          'HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nForbidden Origin or Host',
        );
        socket.destroy();
        return;
      }

      if (!this.isAuthorizedUpgrade(req)) {
        socket.write(
          'HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nUnauthorized: missing or invalid WS bridge token',
        );
        socket.destroy();
        return;
      }

      if (this.clients.size >= this.maxClients) {
        socket.write(
          'HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nToo many WS bridge clients',
        );
        socket.destroy();
        return;
      }

      const key = req.headers['sec-websocket-key'];
      const upgrade = (req.headers.upgrade ?? '').toLowerCase();
      const wsVersion = req.headers['sec-websocket-version'];
      if (!key || upgrade !== 'websocket' || (wsVersion !== undefined && wsVersion !== '13')) {
        socket.write(
          'HTTP/1.1 400 Bad Request\r\nSec-WebSocket-Version: 13\r\nConnection: close\r\n\r\nBad WebSocket Upgrade',
        );
        socket.destroy();
        return;
      }

      const accept = crypto
        .createHash('sha1')
        .update(key + WS_MAGIC_GUID)
        .digest('base64');
      const sub = this.extractNegotiatedSubprotocol(req);

      socket.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Accept: ${accept}`,
          ...(sub.echoProtocol ? [`Sec-WebSocket-Protocol: ${sub.echoProtocol}`] : []),
          '\r\n',
        ].join('\r\n'),
      );

      const initialHead = head && head.length > 0 ? Buffer.from(head) : null;
      const client: WsClient = {
        id: crypto.randomUUID(),
        socket,
        rxChunks: initialHead ? [initialHead] : [],
        rxBytes: initialHead ? initialHead.length : 0,
        closed: false,
        fragmentOpcode: null,
        fragmentChunks: [],
        fragmentBytes: 0,
      };
      this.clients.add(client);

      socket.setTimeout(300_000, () => {
        this.closeClient(client, 1001, 'Idle timeout');
      });

      socket.on('data', (chunk: Buffer) => {
        if (client.closed) return;
        client.rxChunks.push(chunk);
        client.rxBytes += chunk.length;
        this.drainClientFrames(client);
        if (!client.closed && client.rxBytes > this.maxPayloadBytes + 64) {
          this.closeClient(client, 1009, 'Payload exceeds maximum limit');
        }
      });

      const cleanup = () => {
        client.closed = true;
        client.rxChunks = [];
        client.rxBytes = 0;
        this.clients.delete(client);
      };
      socket.on('close', cleanup);
      socket.on('error', cleanup);

      if (client.rxBytes > 0) {
        this.drainClientFrames(client);
        if (!client.closed && client.rxBytes > this.maxPayloadBytes + 64) {
          this.closeClient(client, 1009, 'Payload exceeds maximum limit');
        }
      }
    });

    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.requestedPort, this.host.replace(/^\[|\]$/g, ''), () => {
        server.off('error', reject);
        const addr = server.address();
        this.actualPort = typeof addr === 'object' && addr ? addr.port : this.requestedPort;
        resolve();
      });
    });

    if (this.tokenFile) {
      writeSecretFile0600(this.tokenFile, this.authToken);
    }

    // Periodically send RFC 6455 Ping frames so idle Studio connections stay alive across 5-minute timeouts
    this.keepaliveTimer = setInterval(() => {
      const pingFrame = encodeServerFrame(0x9, Buffer.from('hb'));
      for (const c of [...this.clients]) {
        if (c.closed || c.socket.destroyed) continue;
        if (c.socket.writableLength > MAX_WRITE_BUFFER_BYTES) {
          this.closeClient(c, 1008, 'Write buffer limit exceeded');
          continue;
        }
        c.socket.write(pingFrame);
      }
    }, 30_000);
    this.keepaliveTimer.unref();

    return this.actualPort;
  }

  private peekBytes(client: WsClient, count: number): Buffer {
    if (client.rxChunks.length === 1) return client.rxChunks[0];
    const combined = Buffer.concat(client.rxChunks, client.rxBytes);
    client.rxChunks = [combined];
    return combined.subarray(0, Math.min(count, combined.length));
  }

  private consumeBytes(client: WsClient, count: number): Buffer {
    const combined =
      client.rxChunks.length === 1
        ? client.rxChunks[0]
        : Buffer.concat(client.rxChunks, client.rxBytes);
    const slice = combined.subarray(0, count);
    const rest = combined.subarray(count);
    client.rxChunks = rest.length > 0 ? [rest] : [];
    client.rxBytes = rest.length;
    return slice;
  }

  private drainClientFrames(client: WsClient): void {
    while (!client.closed && client.rxBytes >= 2) {
      const headerProbe = this.peekBytes(client, 10);
      const b0 = headerProbe[0];
      const b1 = headerProbe[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      if (rsv !== 0) {
        this.closeClient(client, 1002, 'Non-zero RSV bits without negotiated extension');
        return;
      }
      if (!VALID_WS_OPCODES.has(opcode)) {
        this.closeClient(client, 1002, `Unsupported WebSocket opcode 0x${opcode.toString(16)}`);
        return;
      }
      if (opcode >= 0x8 && !fin) {
        this.closeClient(client, 1002, 'Control frames must not be fragmented');
        return;
      }
      if (!masked) {
        this.closeClient(client, 1002, 'Client frames must be masked');
        return;
      }
      let payloadLen = b1 & 0x7f;
      if (opcode >= 0x8 && payloadLen > 125) {
        this.closeClient(client, 1002, 'Control frame payload must be <= 125 bytes');
        return;
      }
      let offset = 2;

      if (payloadLen === 126) {
        if (client.rxBytes < 4) return;
        payloadLen = headerProbe.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (client.rxBytes < 10) return;
        const bigLen = headerProbe.readBigUInt64BE(2);
        if (bigLen > BigInt(this.maxPayloadBytes)) {
          this.closeClient(client, 1009, 'Payload exceeds maximum limit');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > this.maxPayloadBytes) {
        this.closeClient(client, 1009, 'Payload exceeds maximum limit');
        return;
      }

      const maskLen = 4;
      const totalFrameLen = offset + maskLen + payloadLen;
      if (client.rxBytes < totalFrameLen) {
        return;
      }

      const frame = this.consumeBytes(client, totalFrameLen);
      const maskKey = frame.subarray(offset, offset + 4);
      const payloadStart = offset + maskLen;
      const payload = Buffer.from(frame.subarray(payloadStart, totalFrameLen));
      for (let i = 0; i < payload.length; i++) {
        payload[i] ^= maskKey[i & 3];
      }

      if (opcode === 0x8) {
        // Close
        this.closeClient(client, 1000, 'Normal closure');
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong (RFC 6455 allows control frames interleaved with fragments)
        if (!client.closed) client.socket.write(encodeServerFrame(0xA, payload));
        continue;
      }
      if (opcode === 0xA) {
        // Pong
        continue;
      }

      if (opcode === 0x2) {
        // Mirror Rust ws_bridge.rs: reject RFC 6455 binary frames with 1003 Unsupported Data
        this.closeClient(client, 1003, 'Binary frames are not supported');
        return;
      }

      if (opcode === 0x1) {
        if (client.fragmentOpcode !== null) {
          this.closeClient(client, 1002, 'Unexpected data frame during fragmented message');
          return;
        }
        if (fin) {
          this.handleTextMessage(client, payload.toString('utf8'));
        } else {
          client.fragmentOpcode = opcode;
          client.fragmentChunks = [payload];
          client.fragmentBytes = payload.length;
        }
        continue;
      }

      if (opcode === 0x0) {
        if (client.fragmentOpcode === null) {
          this.closeClient(client, 1002, 'Unexpected continuation frame');
          return;
        }
        if (
          client.fragmentChunks.length >= MAX_FRAGMENT_FRAMES ||
          client.fragmentBytes + payload.length > this.maxPayloadBytes
        ) {
          client.fragmentOpcode = null;
          client.fragmentChunks = [];
          client.fragmentBytes = 0;
          this.closeClient(client, 1009, 'Payload exceeds maximum limit');
          return;
        }
        client.fragmentChunks.push(payload);
        client.fragmentBytes += payload.length;
        if (fin) {
          const full = Buffer.concat(client.fragmentChunks, client.fragmentBytes);
          const originalOpcode = client.fragmentOpcode;
          client.fragmentOpcode = null;
          client.fragmentChunks = [];
          client.fragmentBytes = 0;
          if (originalOpcode === 0x1) {
            this.handleTextMessage(client, full.toString('utf8'));
          }
        }
      }
    }
  }

  private broadcastRawText(rawText: string, excludeClientId?: string): number {
    const frame = encodeServerFrame(0x1, Buffer.from(rawText, 'utf8'));
    let count = 0;
    for (const c of [...this.clients]) {
      if (excludeClientId && c.id === excludeClientId) continue;
      if (c.closed || c.socket.destroyed) continue;
      if (c.socket.writableLength > MAX_WRITE_BUFFER_BYTES) {
        this.closeClient(c, 1008, 'Write buffer limit exceeded');
        continue;
      }
      c.socket.write(frame);
      count++;
    }
    return count;
  }

  private handleTextMessage(sender: WsClient, text: string): void {
    let parsed: Record<string, unknown>;
    try {
      const raw = JSON.parse(text);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('Expected JSON object');
      }
      parsed = raw as Record<string, unknown>;
    } catch {
      this.sendToClient(sender, {
        type: 'error',
        payload: { message: 'Invalid JSON bridge message' },
      });
      return;
    }

    // 1. Live bidirectional `osi-live-v2` envelopes (bare or wrapped in { type: 'osi-live-v2', payload })
    const isBareOsiLiveV2 = parsed.protocol === OSI_LIVE_V2_PROTOCOL;
    const isWrappedOsiLiveV2 = parsed.type === OSI_LIVE_V2_PROTOCOL;
    if (isBareOsiLiveV2 || isWrappedOsiLiveV2) {
      const candidate = isBareOsiLiveV2 ? parsed : parsed.payload;
      const verified = verifyOsiLiveV2Frame(candidate, {
        secret: this.osiLiveV2Secret,
        replayCache: this.osiLiveV2Secret ? this.osiReplayCache : undefined,
        maxAgeMs: this.osiLiveV2MaxAgeMs,
        maxFutureSkewMs: this.osiLiveV2MaxFutureSkewMs,
      });
      if (!verified.ok || !verified.envelope) {
        this.sendToClient(sender, {
          type: 'error',
          status: 'error',
          payload: {
            code: verified.code ?? 'OSI_INVALID_ENVELOPE',
            message: verified.error ?? 'Rejected invalid osi-live-v2 envelope',
          },
        });
        return;
      }

      // Forward verbatim so downstream receivers verify the exact original signed envelope bytes.
      const notified = this.broadcastRawText(text, sender.id);
      this.onMessage?.({
        type: OSI_LIVE_V2_PROTOCOL,
        id: verified.envelope.envelopeId,
        timestamp: verified.envelope.sentAtIso,
        payload: verified.envelope,
      });
      this.sendToClient(sender, {
        type: 'ack',
        event: OSI_LIVE_V2_PROTOCOL,
        status: 'ok',
        id: verified.envelope.envelopeId,
        timestamp: new Date().toISOString(),
        payload: {
          accepted: true,
          clientsNotified: notified,
          protocol: OSI_LIVE_V2_PROTOCOL,
          messageType: verified.envelope.messageType,
        },
      });
      return;
    }

    // 2. Backwards-compatible `osi-handoff-v2` and `sigcurve-handoff-v1` bare protocol envelopes
    if (
      parsed.type === undefined &&
      (parsed.protocol === OSI_HANDOFF_V2_PROTOCOL || parsed.protocol === SIGCURVE_HANDOFF_V1_PROTOCOL)
    ) {
      const protocolName = parsed.protocol as 'osi-handoff-v2' | 'sigcurve-handoff-v1';
      const handoffId =
        typeof parsed.handoffId === 'string' && parsed.handoffId.length > 0
          ? parsed.handoffId
          : crypto.randomUUID();
      const notified = this.broadcastRawText(text, sender.id);
      this.onMessage?.({
        type: protocolName,
        id: handoffId,
        timestamp: typeof parsed.sentAt === 'string' ? parsed.sentAt : new Date().toISOString(),
        payload: parsed,
      });
      this.sendToClient(sender, {
        type: 'ack',
        event: protocolName,
        status: 'ok',
        id: handoffId,
        timestamp: new Date().toISOString(),
        payload: { accepted: true, clientsNotified: notified, protocol: protocolName },
      });
      return;
    }

    if (typeof parsed.type !== 'string' || parsed.type.trim().length === 0) {
      this.sendToClient(sender, {
        type: 'error',
        payload: { message: 'Invalid JSON bridge message' },
      });
      return;
    }
    const msg = parsed as unknown as WsBridgeMessage;

    if (msg.type === 'ping') {
      this.sendToClient(sender, {
        type: 'ack',
        event: 'ping',
        status: 'ok',
        id: msg.id,
        timestamp: new Date().toISOString(),
        payload: { pong: true },
      });
      return;
    }

    const enriched: WsBridgeMessage = {
      ...msg,
      id: msg.id ?? crypto.randomUUID(),
      timestamp: msg.timestamp ?? new Date().toISOString(),
    };

    const notified = this.broadcast(enriched, sender.id);
    this.onMessage?.(enriched);
    this.sendToClient(sender, {
      type: 'ack',
      event: enriched.type,
      status: 'ok',
      id: enriched.id,
      timestamp: new Date().toISOString(),
      payload: { accepted: true, clientsNotified: notified },
    });
  }

  private sendToClient(client: WsClient, msg: WsBridgeMessage): void {
    if (client.closed || client.socket.destroyed) return;
    if (client.socket.writableLength > MAX_WRITE_BUFFER_BYTES) {
      this.closeClient(client, 1008, 'Write buffer limit exceeded');
      return;
    }
    const frame = encodeServerFrame(0x1, Buffer.from(JSON.stringify(msg), 'utf8'));
    client.socket.write(frame);
  }

  private closeClient(client: WsClient, code: number, reason: string): void {
    if (client.closed) return;
    client.closed = true;
    this.clients.delete(client);
    if (!client.socket.destroyed) {
      client.socket.write(encodeCloseFrame(code, reason));
      client.socket.end();
    }
  }

  /** Broadcast a typed bridge event to all connected clients (optionally excluding one sender). */
  broadcast(msg: WsBridgeMessage, excludeClientId?: string): number {
    const enriched: WsBridgeMessage = {
      ...msg,
      id: msg.id ?? crypto.randomUUID(),
      timestamp: msg.timestamp ?? new Date().toISOString(),
    };
    const frame = encodeServerFrame(0x1, Buffer.from(JSON.stringify(enriched), 'utf8'));
    let count = 0;
    for (const c of [...this.clients]) {
      if (excludeClientId && c.id === excludeClientId) continue;
      if (c.closed || c.socket.destroyed) continue;
      if (c.socket.writableLength > MAX_WRITE_BUFFER_BYTES) {
        this.closeClient(c, 1008, 'Write buffer limit exceeded');
        continue;
      }
      c.socket.write(frame);
      count++;
    }
    return count;
  }

  async stop(): Promise<void> {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    for (const c of [...this.clients]) {
      this.closeClient(c, 1001, 'Server shutting down');
    }
    this.clients.clear();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
}

export interface DesktopWsBridgeRuntimeInfo {
  version?: number;
  app?: string;
  host: string;
  port: number;
  wsUrl: string;
  token: string;
  pid?: number;
}

function isProcessAliveSameUser(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    // ESRCH -> stale crashed process; EPERM -> owned by a different OS user (do not trust!)
    if (code === 'ESRCH' || code === 'EPERM') return false;
    return false;
  }
}

/**
 * Safely read the per-launch FlowCyto Desktop WS bridge runtime metadata (`~/.flowcyto/ws-bridge.json`)
 * persisted with mode `0600` inside `0700` `~/.flowcyto` (P1-FC-3).
 *
 * Rejects symlinks on both the directory and file, rejects non-regular or oversized (> 64 KiB) files,
 * verifies owner UID and strictly owner-only permissions (`(mode & 0o077) === 0`) on Unix,
 * verifies `fstat` inode/device identity against `lstat` after `O_NOFOLLOW` open, validates loopback host,
 * and confirms the owning `pid` (when present) is currently alive under the same user.
 */
export function readTrustedWsBridgeRuntime(
  options: {
    runtimePath?: string;
    expectedPort?: number;
    checkPidAlive?: boolean;
    env?: NodeJS.ProcessEnv;
  } = {},
): DesktopWsBridgeRuntimeInfo | null {
  const env = options.env ?? process.env;
  const runtimePath =
    options.runtimePath ??
    env.FLOWCYTO_WS_RUNTIME_FILE ??
    path.join(os.homedir(), '.flowcyto', 'ws-bridge.json');
  if (!runtimePath || runtimePath.trim().length === 0) return null;

  const resolvedPath = path.resolve(runtimePath);
  const parentDir = path.dirname(resolvedPath);
  let fd = -1;
  try {
    const dirStat = fs.lstatSync(parentDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
    if (process.platform !== 'win32') {
      if (typeof process.geteuid === 'function' && dirStat.uid !== process.geteuid()) return null;
      if ((dirStat.mode & 0o022) !== 0) return null;
    }

    const fileStat = fs.lstatSync(resolvedPath);
    if (
      fileStat.isSymbolicLink() ||
      !fileStat.isFile() ||
      fileStat.size <= 0 ||
      fileStat.size > 65_536
    ) {
      return null;
    }
    if (process.platform !== 'win32') {
      if (typeof process.geteuid === 'function' && fileStat.uid !== process.geteuid()) return null;
      if ((fileStat.mode & 0o077) !== 0) return null;
    }

    const oNoFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    const oNonBlock = typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0;
    fd = fs.openSync(resolvedPath, fs.constants.O_RDONLY | oNoFollow | oNonBlock);
    const openedStat = fs.fstatSync(fd);
    if (
      !openedStat.isFile() ||
      openedStat.ino !== fileStat.ino ||
      openedStat.dev !== fileStat.dev ||
      openedStat.size > 65_536
    ) {
      return null;
    }
    if (process.platform !== 'win32') {
      if (typeof process.geteuid === 'function' && openedStat.uid !== process.geteuid()) {
        return null;
      }
      if ((openedStat.mode & 0o077) !== 0) return null;
    }

    const buf = Buffer.alloc(openedStat.size);
    const bytesRead = fs.readSync(fd, buf, 0, openedStat.size, 0);
    fs.closeSync(fd);
    fd = -1;

    const parsed = JSON.parse(buf.subarray(0, bytesRead).toString('utf8')) as Record<
      string,
      unknown
    >;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

    const token = typeof parsed.token === 'string' ? parsed.token.trim() : '';
    if (!token || token.length > 256 || /[\r\n\0]/.test(token)) return null;

    const wsUrlRaw = typeof parsed.wsUrl === 'string' ? parsed.wsUrl.trim() : '';
    const hostRaw = typeof parsed.host === 'string' ? parsed.host.trim() : '';
    const portRaw = typeof parsed.port === 'number' ? parsed.port : undefined;

    const ep = resolveWsBridgeEndpoint({
      host: hostRaw || undefined,
      port: portRaw,
      wsUrl: wsUrlRaw || undefined,
      env: {},
    });
    if (ep.port <= 0 || ep.port > 65535) return null;
    if (options.expectedPort !== undefined && ep.port !== options.expectedPort) return null;

    const pid =
      typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0
        ? parsed.pid
        : undefined;
    if (pid !== undefined && options.checkPidAlive !== false && !isProcessAliveSameUser(pid)) {
      return null;
    }

    return {
      version: typeof parsed.version === 'number' ? parsed.version : undefined,
      app: typeof parsed.app === 'string' ? parsed.app : undefined,
      host: ep.host,
      port: ep.port,
      wsUrl: ep.url,
      token,
      ...(pid !== undefined ? { pid } : {}),
    };
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

/**
 * Safely read a local owner-only (0600) `.flowcyto-ws.token` file (refusing symlinks,
 * group/world readable files, group/world writable parent directories, and foreign owners).
 */
export function readTrustedWsTokenFile(tokenFilePath: string | undefined): string | null {
  if (!tokenFilePath || tokenFilePath.trim().length === 0) return null;
  const resolvedPath = path.resolve(tokenFilePath);
  const parentDir = path.dirname(resolvedPath);
  let fd = -1;
  try {
    const dirStat = fs.lstatSync(parentDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
    if (process.platform !== 'win32') {
      if (typeof process.geteuid === 'function' && dirStat.uid !== process.geteuid()) return null;
      if ((dirStat.mode & 0o022) !== 0) return null;
    }
    const fileStat = fs.lstatSync(resolvedPath);
    if (
      fileStat.isSymbolicLink() ||
      !fileStat.isFile() ||
      fileStat.size <= 0 ||
      fileStat.size > 512
    ) {
      return null;
    }
    if (process.platform !== 'win32') {
      if (typeof process.geteuid === 'function' && fileStat.uid !== process.geteuid()) return null;
      if ((fileStat.mode & 0o077) !== 0) return null;
    }
    const oNoFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    const oNonBlock = typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0;
    fd = fs.openSync(resolvedPath, fs.constants.O_RDONLY | oNoFollow | oNonBlock);
    const openedStat = fs.fstatSync(fd);
    if (
      !openedStat.isFile() ||
      openedStat.ino !== fileStat.ino ||
      openedStat.dev !== fileStat.dev ||
      openedStat.size > 512
    ) {
      return null;
    }
    if (process.platform !== 'win32') {
      if (typeof process.geteuid === 'function' && openedStat.uid !== process.geteuid()) return null;
      if ((openedStat.mode & 0o077) !== 0) return null;
    }
    const buf = Buffer.alloc(openedStat.size);
    const bytesRead = fs.readSync(fd, buf, 0, openedStat.size, 0);
    const token = buf.subarray(0, bytesRead).toString('utf8').trim();
    if (!token || token.length > 256 || /[\r\n\0]/.test(token)) return null;
    return token;
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function discoverLocalWsToken(options: {
  token?: string;
  tokenFile?: string;
  runtimePath?: string;
  expectedPort?: number;
}): string | undefined {
  if (options.token !== undefined) return options.token;
  if (process.env.FLOWCYTO_WS_TOKEN) return process.env.FLOWCYTO_WS_TOKEN;
  const fromRuntime = readTrustedWsBridgeRuntime({
    runtimePath: options.runtimePath,
    expectedPort: options.expectedPort,
  })?.token;
  if (fromRuntime) return fromRuntime;

  const tokenCandidates: string[] = [];
  if (options.tokenFile) tokenCandidates.push(options.tokenFile);
  tokenCandidates.push(path.join(process.cwd(), '.flowcyto-ws.token'));
  const rtPath = options.runtimePath ?? process.env.FLOWCYTO_WS_RUNTIME_FILE;
  if (rtPath && rtPath.trim().length > 0) {
    tokenCandidates.push(path.join(path.dirname(path.resolve(rtPath)), '.flowcyto-ws.token'));
  }
  const seen = new Set<string>();
  for (const cand of tokenCandidates) {
    const resolved = path.resolve(cand);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const tok = readTrustedWsTokenFile(resolved);
    if (tok) return tok;
  }
  return undefined;
}

/**
 * Lightweight pure-Node RFC 6455 client helper to push a single event (or raw `osi-live-v2`
 * signed envelope) to a strict loopback WS bridge (`127.0.0.1:47831` / `:47851`) and wait for `ack`.
 */
export async function pushWsBridgeEvent(
  event: WsBridgeMessage | OsiLiveV2EnvelopeLike,
  options: {
    host?: string;
    port?: number;
    wsUrl?: string;
    origin?: string;
    token?: string;
    tokenFile?: string;
    runtimePath?: string;
    timeoutMs?: number;
  } = {},
): Promise<{ ok: boolean; statusCode?: number; ack?: WsBridgeMessage; error?: string }> {
  if (options.wsUrl !== undefined && !isLoopbackOsiUrl(options.wsUrl)) {
    throw new SecurityError(`Refusing non-loopback WS bridge URL: "${options.wsUrl}"`, 403);
  }
  const endpoint = resolveWsBridgeEndpoint({
    host: options.host,
    port: options.port,
    wsUrl: options.wsUrl,
  });
  const host = endpoint.host.replace(/^\[|\]$/g, '');
  const hostHeader = formatHostForAuthority(host);
  const port = endpoint.port;
  const timeoutMs = options.timeoutMs ?? 2000;
  const effectiveToken = discoverLocalWsToken({
    token: options.token,
    tokenFile: options.tokenFile,
    runtimePath: options.runtimePath,
    expectedPort: port,
  });

  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    let upgraded = false;
    let rxBuf = Buffer.alloc(0);
    let fragOpcode: number | null = null;
    let fragChunks: Buffer[] = [];
    let fragBytes = 0;

    const done = (result: {
      ok: boolean;
      statusCode?: number;
      ack?: WsBridgeMessage;
      error?: string;
    }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };

    const timer = setTimeout(() => done({ ok: false, error: 'WebSocket bridge timeout' }), timeoutMs);

    socket.on('error', (err) => done({ ok: false, error: err.message }));

    socket.on('connect', () => {
      const key = crypto.randomBytes(16).toString('base64');
      const headers = [
        'GET / HTTP/1.1',
        `Host: ${hostHeader}:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
      ];
      if (options.origin !== undefined) {
        headers.push(`Origin: ${options.origin}`);
      }
      if (effectiveToken !== undefined && effectiveToken.length > 0) {
        headers.push(`Authorization: Bearer ${effectiveToken}`);
      }
      socket.write(headers.join('\r\n') + '\r\n\r\n');
    });

    socket.on('data', (chunk: Buffer) => {
      rxBuf = Buffer.concat([rxBuf, chunk]);
      if (rxBuf.length > MAX_CLIENT_RX_BYTES) {
        done({ ok: false, error: 'WebSocket bridge response exceeded maximum buffer limit' });
        return;
      }
      if (!upgraded) {
        const headerEnd = rxBuf.indexOf('\r\n\r\n');
        if (headerEnd < 0) return;
        const headerStr = rxBuf.subarray(0, headerEnd).toString('utf8');
        const statusLine = headerStr.split('\r\n')[0] ?? '';
        const statusMatch = /^HTTP\/1\.1\s+(\d+)/.exec(statusLine);
        const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
        if (statusCode !== 101) {
          done({ ok: false, statusCode, error: statusLine });
          return;
        }
        upgraded = true;
        rxBuf = rxBuf.subarray(headerEnd + 4);
        const payload = Buffer.from(JSON.stringify(event), 'utf8');
        socket.write(encodeClientFrame(0x1, payload));
      }

      const handleTextPayload = (textPayload: Buffer): boolean => {
        let parsedMsg: WsBridgeMessage | undefined;
        try {
          parsedMsg = JSON.parse(textPayload.toString('utf8')) as WsBridgeMessage;
        } catch {
          return false;
        }
        if (parsedMsg && parsedMsg.type === 'ack') {
          done({ ok: true, statusCode: 101, ack: parsedMsg });
          return true;
        }
        if (parsedMsg && parsedMsg.type === 'error') {
          const errPayload = parsedMsg.payload as { message?: string } | undefined;
          done({
            ok: false,
            statusCode: 400,
            ack: parsedMsg,
            error: errPayload?.message ?? 'WebSocket bridge rejected frame',
          });
          return true;
        }
        return false;
      };

      while (upgraded && rxBuf.length >= 2) {
        const fin = (rxBuf[0] & 0x80) !== 0;
        const opcode = rxBuf[0] & 0x0f;
        const masked = (rxBuf[1] & 0x80) !== 0;
        let len = rxBuf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (rxBuf.length < 4) break;
          len = rxBuf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (rxBuf.length < 10) break;
          len = Number(rxBuf.readBigUInt64BE(2));
          off = 10;
        }
        if (!Number.isSafeInteger(len) || len < 0 || len > MAX_CLIENT_RX_BYTES) {
          done({ ok: false, error: 'Invalid WebSocket frame length' });
          return;
        }
        const maskBytes = masked ? 4 : 0;
        if (rxBuf.length < off + maskBytes + len) break;
        const body = Buffer.from(rxBuf.subarray(off + maskBytes, off + maskBytes + len));
        if (masked) {
          const maskKey = rxBuf.subarray(off, off + 4);
          for (let i = 0; i < body.length; i++) {
            body[i] ^= maskKey[i & 3];
          }
        }
        rxBuf = rxBuf.subarray(off + maskBytes + len);

        if (opcode === 0x8) {
          const code = body.length >= 2 ? body.readUInt16BE(0) : 1000;
          done({ ok: false, statusCode: code, error: `Closed with code ${code}` });
          return;
        }
        if (opcode === 0x9) {
          if (!socket.destroyed) {
            socket.write(encodeClientFrame(0xA, body));
          }
          continue;
        }
        if (opcode === 0xA) {
          continue;
        }
        if (opcode === 0x1 || opcode === 0x2) {
          if (fin) {
            if (opcode === 0x1 && handleTextPayload(body)) return;
          } else {
            fragOpcode = opcode;
            fragChunks = [body];
            fragBytes = body.length;
          }
          continue;
        }
        if (opcode === 0x0 && fragOpcode !== null) {
          if (fragBytes + body.length > MAX_CLIENT_RX_BYTES) {
            done({ ok: false, error: 'Fragmented WebSocket response exceeded limit' });
            return;
          }
          fragChunks.push(body);
          fragBytes += body.length;
          if (fin) {
            const full = Buffer.concat(fragChunks, fragBytes);
            const orig = fragOpcode;
            fragOpcode = null;
            fragChunks = [];
            fragBytes = 0;
            if (orig === 0x1 && handleTextPayload(full)) return;
          }
        }
      }
    });
  });
}

/**
 * Client-mode relay used when `:47831` is already hosted by another process
 * (such as `FlowCyto.app` Desktop). Forwards every `broadcast()` directly into
 * the running WS bridge via `pushWsBridgeEvent`.
 */
export class WsBridgeClientRelay implements WsBridgeBroadcaster {
  readonly host: string;
  readonly port: number;
  private readonly token?: string;
  private readonly timeoutMs: number;
  private readonly pending = new Set<Promise<void>>();
  private queue: Promise<void> = Promise.resolve();
  lastError: string | null = null;

  constructor(
    options: { host?: string; port?: number; wsUrl?: string; token?: string; timeoutMs?: number } = {},
  ) {
    const endpoint = resolveWsBridgeEndpoint(options);
    this.host = endpoint.host;
    this.port = endpoint.port;
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? 2000;
  }

  broadcast(msg: WsBridgeMessage): number {
    const enriched: WsBridgeMessage = {
      ...msg,
      id: msg.id ?? crypto.randomUUID(),
      timestamp: msg.timestamp ?? new Date().toISOString(),
    };
    const p = this.queue.then(() =>
      pushWsBridgeEvent(enriched, {
        host: this.host,
        port: this.port,
        token: this.token,
        timeoutMs: this.timeoutMs,
      })
        .then((res) => {
          if (!res.ok) {
            this.lastError = res.error ?? `status ${res.statusCode ?? 'unknown'}`;
          } else {
            this.lastError = null;
          }
        })
        .catch((err) => {
          this.lastError = err instanceof Error ? err.message : String(err);
        }),
    );
    this.queue = p;
    this.pending.add(p);
    void p.finally(() => {
      this.pending.delete(p);
    });
    return 1;
  }

  async flush(): Promise<void> {
    await this.queue;
    if (this.pending.size === 0) return;
    await Promise.all([...this.pending]);
  }

  async stop(): Promise<void> {
    await this.flush();
  }
}

/**
 * Start a local authenticated WS bridge server on `host:port`.
 * Security (P0-FC-3): if the port is already bound (`EADDRINUSE`), fail closed unless
 * an explicit `token` (or `FLOWCYTO_WS_TOKEN`) is supplied and authenticated against
 * the running listener via a verified ping handshake. Never relay blindly to an
 * unverified port squatter.
 */
export async function createWsBridgeOrRelay(
  options: CanvasWsBridgeOptions & { runtimePath?: string } = {},
): Promise<{
  mode: 'server' | 'client';
  bridge: WsBridgeBroadcaster;
  host: string;
  port: number;
  token: string;
}> {
  const endpoint = resolveWsBridgeEndpoint({
    host: options.host,
    port: options.port,
    wsUrl: options.wsUrl,
  });
  const serverBridge = new CanvasWsBridge({
    ...options,
    host: endpoint.host,
    port: endpoint.port,
  });
  try {
    const boundPort = await serverBridge.start();
    return {
      mode: 'server',
      bridge: serverBridge,
      host: endpoint.host,
      port: boundPort,
      token: serverBridge.token,
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EADDRINUSE') {
      const relayToken = discoverLocalWsToken({
        token: options.token,
        tokenFile: options.tokenFile,
        runtimePath: options.runtimePath,
        expectedPort: endpoint.port,
      });
      if (!relayToken || relayToken.trim().length === 0) {
        throw new SecurityError(
          `WS bridge port ${endpoint.host}:${endpoint.port} is already in use and no verified WS token was supplied; refusing unauthenticated relay to prevent port-squatter exfiltration`,
          401,
        );
      }
      const probe = await pushWsBridgeEvent(
        { type: 'ping' },
        { host: endpoint.host, port: endpoint.port, token: relayToken, timeoutMs: 1500 },
      );
      if (!probe.ok) {
        throw new SecurityError(
          `Refusing WS relay to ${endpoint.host}:${endpoint.port}: listener rejected token (${probe.error ?? `status ${probe.statusCode ?? 'unknown'}`})`,
          401,
        );
      }
      const relay = new WsBridgeClientRelay({
        host: endpoint.host,
        port: endpoint.port,
        token: relayToken,
      });
      return {
        mode: 'client',
        bridge: relay,
        host: endpoint.host,
        port: endpoint.port,
        token: relayToken,
      };
    }
    throw err;
  }
}
