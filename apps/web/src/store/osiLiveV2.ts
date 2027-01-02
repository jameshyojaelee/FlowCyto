import * as c from '@flowcyto/cyto-core';
import type {
  ChannelMeta,
  FcsDataset,
  GateEvaluationResult,
  GateNode,
  QcResult,
} from '@flowcyto/cyto-core';
import type { PixelogySourceMeta, Sample, Study } from './model';

// ===========================================================================
// 1. Canonical Protocol Constants, Peer Allowlist & Typed Errors
//    Wire-identical to Pixelogy's `packages/pixelogy-core/src/osi-live-v2.ts`
// ===========================================================================

export const OSI_LIVE_V2_PROTOCOL = 'osi-live-v2' as const;

/**
 * Strictly bounded Open Science Infra peer allowlist for `osi-live-v2`.
 * Non-OSI peers are unconditionally rejected.
 */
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

export const DEFAULT_PIXELOGY_WS_URL = `ws://127.0.0.1:${OSI_LIVE_V2_PORTS.pixelogy}` as const;
export const DEFAULT_FLOWCYTO_WS_URL = `ws://127.0.0.1:${OSI_LIVE_V2_PORTS.flowcyto}` as const;

export const MIN_OSI_HMAC_SECRET_BYTES = 16;
export const DEFAULT_OSI_MAX_AGE_MS = 5 * 60 * 1000;
export const DEFAULT_OSI_MAX_FUTURE_SKEW_MS = 30 * 1000;
export const DEFAULT_OSI_REPLAY_CACHE_MAX = 10_000;

export type OsiLiveErrorCode =
  | 'OSI_NON_LOOPBACK_HOST'
  | 'OSI_INVALID_ENVELOPE'
  | 'OSI_INVALID_SIGNATURE'
  | 'OSI_REPLAY_DETECTED'
  | 'OSI_EXPIRED_ENVELOPE'
  | 'OSI_FUTURE_TIMESTAMP'
  | 'OSI_WEAK_SECRET'
  | 'OSI_APP_MISMATCH'
  | 'OSI_IMAGE_MISMATCH';

export class OsiLiveError extends Error {
  readonly code: OsiLiveErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: OsiLiveErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'OsiLiveError';
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const ISO_DATETIME_OFFSET_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const textEncoder = new TextEncoder();

export function isOsiLiveAppId(value: unknown): value is OsiLiveAppId {
  return typeof value === 'string' && OSI_LIVE_V2_APP_SET.has(value);
}

// ===========================================================================
// 2. Strict Loopback-Only URL Guard (`127.0.0.1` / `localhost` / `::1`)
// ===========================================================================

export type LoopbackProtocol = 'ws:' | 'wss:' | 'http:' | 'https:';

export interface LoopbackUrlValidationOptions {
  allowedProtocols?: ReadonlyArray<LoopbackProtocol>;
  requirePort?: boolean;
}

export interface ValidatedLoopbackOsiUrl {
  url: URL;
  protocol: LoopbackProtocol;
  host: '127.0.0.1' | '::1' | 'localhost';
  port: number | null;
}

const DEFAULT_LOOPBACK_PROTOCOLS: ReadonlyArray<LoopbackProtocol> = [
  'ws:',
  'wss:',
  'http:',
  'https:',
];

const STRICT_RAW_LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])$/i;

/**
 * Strictly validates that a URL targets ONLY a local loopback endpoint
 * (`127.0.0.1`, `::1`, or `localhost`), inspecting the raw authority before
 * WHATWG URL normalization so octal/decimal/shortened IPv4, IPv4-mapped IPv6,
 * trailing dots, embedded credentials, `:0` ports, and external hosts fail closed.
 */
export function parseLoopbackOsiUrl(
  rawUrl: string,
  options?: LoopbackUrlValidationOptions,
): ValidatedLoopbackOsiUrl | null {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 2048) {
    return null;
  }
  if (/[\s\x00-\x1f\x7f]/.test(rawUrl)) {
    return null;
  }

  const allowedProtocols = options?.allowedProtocols ?? DEFAULT_LOOPBACK_PROTOCOLS;
  const schemeMatch = rawUrl.match(/^([a-zA-Z][a-zA-Z0-9+.-]*:)\/\//);
  if (!schemeMatch) {
    return null;
  }
  const rawScheme = schemeMatch[1]!.toLowerCase() as LoopbackProtocol;
  if (!allowedProtocols.includes(rawScheme)) {
    return null;
  }

  const afterScheme = rawUrl.slice(schemeMatch[0].length);
  const authority = afterScheme.split(/[/?#]/)[0] ?? '';
  if (authority.length === 0 || authority.includes('@') || authority.includes('\\')) {
    return null;
  }

  let rawHostPart = authority;
  let rawPortPart: string | null = null;
  if (authority.startsWith('[')) {
    const closeBracket = authority.indexOf(']');
    if (closeBracket < 0) return null;
    rawHostPart = authority.slice(0, closeBracket + 1);
    const rest = authority.slice(closeBracket + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(':')) return null;
      rawPortPart = rest.slice(1);
    }
  } else {
    const firstColon = authority.indexOf(':');
    if (firstColon >= 0) {
      if (authority.indexOf(':', firstColon + 1) >= 0) return null;
      rawHostPart = authority.slice(0, firstColon);
      rawPortPart = authority.slice(firstColon + 1);
    }
  }

  if (!STRICT_RAW_LOOPBACK_HOST_RE.test(rawHostPart)) {
    return null;
  }

  let validatedPort: number | null = null;
  if (rawPortPart !== null) {
    if (!/^\d{1,5}$/.test(rawPortPart)) {
      return null;
    }
    const portNum = Number(rawPortPart);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return null;
    }
    validatedPort = portNum;
  } else if (options?.requirePort) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  if (!allowedProtocols.includes(parsed.protocol as LoopbackProtocol)) {
    return null;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return null;
  }

  const parsedHost = parsed.hostname.toLowerCase();
  let normalizedHost: '127.0.0.1' | '::1' | 'localhost';
  if (parsedHost === '127.0.0.1') {
    normalizedHost = '127.0.0.1';
  } else if (parsedHost === 'localhost') {
    normalizedHost = 'localhost';
  } else if (parsedHost === '::1' || parsedHost === '[::1]') {
    normalizedHost = '::1';
  } else {
    return null;
  }

  return {
    url: parsed,
    protocol: parsed.protocol as LoopbackProtocol,
    host: normalizedHost,
    port: validatedPort,
  };
}

export function isLoopbackOsiUrl(
  rawUrl: string,
  options?: LoopbackUrlValidationOptions,
): boolean {
  return parseLoopbackOsiUrl(rawUrl, options) !== null;
}

export function assertLoopbackOsiUrl(
  rawUrl: string,
  options?: LoopbackUrlValidationOptions,
): ValidatedLoopbackOsiUrl {
  const validated = parseLoopbackOsiUrl(rawUrl, options);
  if (!validated) {
    throw new OsiLiveError(
      'OSI_NON_LOOPBACK_HOST',
      `Rejected non-loopback or malformed OSI endpoint URL "${rawUrl}". Only strict loopback hosts (127.0.0.1, ::1, localhost) are permitted.`,
      { url: rawUrl },
    );
  }
  return validated;
}

// ===========================================================================
// 3. RFC 8785 Canonical JSON & Constant-Time HMAC-SHA256
// ===========================================================================

function hasLoneUtf16Surrogate(str: string): boolean {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Deterministic RFC 8785 (JCS) canonical JSON matching Pixelogy's `canonicalJson`.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'RFC 8785 canonicalJson forbids NaN and Infinity.');
    }
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (typeof value === 'string') {
    if (hasLoneUtf16Surrogate(value)) {
      throw new OsiLiveError(
        'OSI_INVALID_ENVELOPE',
        'RFC 8785 canonicalJson forbids unpaired UTF-16 surrogates.',
      );
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = new Array<string>(value.length);
    for (let i = 0; i < value.length; i += 1) {
      if (value[i] === undefined) {
        throw new OsiLiveError(
          'OSI_INVALID_ENVELOPE',
          `RFC 8785 canonicalJson forbids undefined array element at index ${i}.`,
        );
      }
      items[i] = canonicalJson(value[i]);
    }
    return `[${items.join(',')}]`;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts: string[] = [];
    for (const key of keys) {
      if (hasLoneUtf16Surrogate(key)) {
        throw new OsiLiveError(
          'OSI_INVALID_ENVELOPE',
          'RFC 8785 canonicalJson forbids unpaired UTF-16 surrogates in object keys.',
        );
      }
      const v = obj[key];
      if (v === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJson(v)}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new OsiLiveError(
    'OSI_INVALID_ENVELOPE',
    `RFC 8785 canonicalJson cannot serialize value of type "${typeof value}".`,
  );
}

function toSecretBytes(secret: string | Uint8Array): Uint8Array {
  const bytes = typeof secret === 'string' ? textEncoder.encode(secret) : secret;
  if (bytes.byteLength < MIN_OSI_HMAC_SECRET_BYTES) {
    throw new OsiLiveError(
      'OSI_WEAK_SECRET',
      `OSI HMAC secret must be at least ${MIN_OSI_HMAC_SECRET_BYTES} bytes; received ${bytes.byteLength} bytes.`,
    );
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Pure-TS RFC 2104 HMAC-SHA256 fallback using `@flowcyto/cyto-core`'s FIPS 180-4 `Sha256Hasher`. */
function hmacSha256PureTs(secretBytes: Uint8Array, messageBytes: Uint8Array): Uint8Array {
  const blockSize = 64;
  let keyBlock = new Uint8Array(blockSize);
  if (secretBytes.byteLength > blockSize) {
    const hashedHex = new c.Sha256Hasher().update(secretBytes).digestHex();
    const hashed = hexToBytes(hashedHex)!;
    keyBlock.set(hashed, 0);
  } else {
    keyBlock.set(secretBytes, 0);
  }
  const ipad = new Uint8Array(blockSize);
  const opad = new Uint8Array(blockSize);
  for (let i = 0; i < blockSize; i += 1) {
    ipad[i] = keyBlock[i]! ^ 0x36;
    opad[i] = keyBlock[i]! ^ 0x5c;
  }
  const innerHex = new c.Sha256Hasher().update(ipad).update(messageBytes).digestHex();
  const innerBytes = hexToBytes(innerHex)!;
  const outerHex = new c.Sha256Hasher().update(opad).update(innerBytes).digestHex();
  return hexToBytes(outerHex)!;
}

async function computeHmacSha256Bytes(
  secretBytes: Uint8Array,
  messageBytes: Uint8Array,
): Promise<Uint8Array> {
  if (typeof globalThis.crypto?.subtle?.importKey === 'function') {
    const keyCopy = new Uint8Array(secretBytes.byteLength);
    keyCopy.set(secretBytes);
    const msgCopy = new Uint8Array(messageBytes.byteLength);
    msgCopy.set(messageBytes);
    const key = await globalThis.crypto.subtle.importKey(
      'raw',
      keyCopy,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const sigBuf = await globalThis.crypto.subtle.sign('HMAC', key, msgCopy);
    return new Uint8Array(sigBuf);
  }
  return hmacSha256PureTs(secretBytes, messageBytes);
}

/**
 * Constant-time byte-buffer equality check (zero early exits on byte mismatch).
 */
export function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

/**
 * Generates a cryptographically random URL-safe replay-protection nonce.
 */
export function generateOsiNonce(byteLength = 24): string {
  const len = Math.max(12, Math.min(64, Math.floor(byteLength)));
  const bytes = new Uint8Array(len);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
    return bytesToBase64Url(bytes);
  }
  const seed = textEncoder.encode(`osi-live-v2-nonce:${Date.now()}:${Math.random()}`);
  const hashed = hexToBytes(new c.Sha256Hasher().update(seed).digestHex())!;
  return bytesToBase64Url(hashed.subarray(0, Math.min(len, hashed.length)));
}

// ===========================================================================
// 4. Typed Wire Schemas & Strict Runtime Validators (`osi-live-v2`)
// ===========================================================================

export interface FlowCytoPushCellsV2 {
  kind: 'flowcyto.push_cells.v2';
  studyId: string;
  imageId: string;
  imageSha256: string;
  pixelSizeUm: number;
  imageWidthPx: number;
  imageHeightPx: number;
  channelNames: string[];
  featureNames: string[];
  cellIds: number[];
  centroidsPx: Array<[number, number]>;
  areasPx?: number[];
  matrix: number[][];
  chunkIndex: number;
  totalChunks: number;
}

export interface FlowCytoGateStatsV2 {
  totalEvents: number;
  gatedEvents: number;
  pctOfTotal: number;
  pctOfParent?: number;
  medianByChannel: Record<string, number>;
}

export interface FlowCytoGateSelectionV2 {
  kind: 'flowcyto.gate_selection.v2';
  imageId: string;
  imageSha256: string;
  gateId: string;
  gatePath: string[];
  selectedCellIds: number[];
  colorHex: string;
  opacity: number;
  seq: number;
  interactionState: 'dragging' | 'committed';
  stats: FlowCytoGateStatsV2;
}

export type OsiLiveFlowCytoPayloadV2 = FlowCytoPushCellsV2 | FlowCytoGateSelectionV2;

export interface OsiGenericPayloadV2 {
  kind: string;
  [key: string]: unknown;
}

export type OsiLivePayloadV2 = OsiLiveFlowCytoPayloadV2 | OsiGenericPayloadV2;

export interface OsiSignedEnvelopeV2<TPayload extends OsiLivePayloadV2 = OsiLivePayloadV2> {
  protocol: typeof OSI_LIVE_V2_PROTOCOL;
  envelopeId: string;
  sourceApp: OsiLiveAppId;
  targetApp: OsiLiveAppId;
  messageType: TPayload['kind'];
  sentAtIso: string;
  nonce: string;
  seq?: number;
  payload: TPayload;
  hmacAlg: 'HMAC-SHA256';
  hmacSha256: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isFinitePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPosInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

export function validateFlowCytoPushCellsV2(raw: unknown): FlowCytoPushCellsV2 {
  if (!isPlainRecord(raw) || raw.kind !== 'flowcyto.push_cells.v2') {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'Expected FlowCytoPushCellsV2 payload.');
  }
  if (!isNonEmptyString(raw.studyId) || !isNonEmptyString(raw.imageId)) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'studyId and imageId must be non-empty strings.');
  }
  if (typeof raw.imageSha256 !== 'string' || !SHA256_HEX_RE.test(raw.imageSha256)) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'imageSha256 must be a 64-char lowercase hex SHA-256.');
  }
  if (!isFinitePositive(raw.pixelSizeUm)) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'pixelSizeUm must be a finite positive number.');
  }
  if (!isPosInt(raw.imageWidthPx) || !isPosInt(raw.imageHeightPx)) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'imageWidthPx and imageHeightPx must be positive integers.');
  }
  if (!Array.isArray(raw.channelNames) || raw.channelNames.length === 0 || !raw.channelNames.every(isNonEmptyString)) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'channelNames must be a non-empty array of strings.');
  }
  if (!Array.isArray(raw.featureNames) || raw.featureNames.length === 0 || !raw.featureNames.every(isNonEmptyString)) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'featureNames must be a non-empty array of strings.');
  }
  if (!Array.isArray(raw.cellIds) || raw.cellIds.length === 0) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'cellIds must be a non-empty array of non-negative integers.');
  }
  const nCells = raw.cellIds.length;
  const nFeatures = raw.featureNames.length;
  const seen = new Set<number>();
  const cellIds: number[] = new Array(nCells);
  for (let i = 0; i < nCells; i += 1) {
    const id = raw.cellIds[i];
    if (!isNonNegInt(id)) {
      throw new OsiLiveError('OSI_INVALID_ENVELOPE', `cellIds[${i}] must be a non-negative integer.`);
    }
    if (seen.has(id)) {
      throw new OsiLiveError('OSI_INVALID_ENVELOPE', `Duplicate cellId ${id} in FlowCytoPushCellsV2.`);
    }
    seen.add(id);
    cellIds[i] = id;
  }

  if (!Array.isArray(raw.centroidsPx) || raw.centroidsPx.length !== nCells) {
    throw new OsiLiveError(
      'OSI_INVALID_ENVELOPE',
      `centroidsPx length must equal cellIds length (${nCells}).`,
    );
  }
  const centroidsPx: Array<[number, number]> = new Array(nCells);
  for (let i = 0; i < nCells; i += 1) {
    const pt = raw.centroidsPx[i];
    if (
      !Array.isArray(pt) ||
      pt.length !== 2 ||
      typeof pt[0] !== 'number' ||
      typeof pt[1] !== 'number' ||
      !Number.isFinite(pt[0]) ||
      !Number.isFinite(pt[1]) ||
      pt[0] < 0 ||
      pt[1] < 0
    ) {
      throw new OsiLiveError(
        'OSI_INVALID_ENVELOPE',
        `centroidsPx[${i}] must be a tuple of two finite non-negative numbers.`,
      );
    }
    centroidsPx[i] = [pt[0], pt[1]];
  }

  let areasPx: number[] | undefined;
  if (raw.areasPx !== undefined) {
    if (!Array.isArray(raw.areasPx) || raw.areasPx.length !== nCells) {
      throw new OsiLiveError('OSI_INVALID_ENVELOPE', `areasPx length must equal cellIds length (${nCells}).`);
    }
    areasPx = new Array(nCells);
    for (let i = 0; i < nCells; i += 1) {
      const area = raw.areasPx[i];
      if (!isFinitePositive(area)) {
        throw new OsiLiveError('OSI_INVALID_ENVELOPE', `areasPx[${i}] must be a finite positive number.`);
      }
      areasPx[i] = area;
    }
  }

  if (!Array.isArray(raw.matrix) || raw.matrix.length !== nCells) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', `matrix row count must equal cellIds length (${nCells}).`);
  }
  const matrix: number[][] = new Array(nCells);
  for (let i = 0; i < nCells; i += 1) {
    const row = raw.matrix[i];
    if (!Array.isArray(row) || row.length !== nFeatures) {
      throw new OsiLiveError(
        'OSI_INVALID_ENVELOPE',
        `matrix row ${i} must have length ${nFeatures}.`,
      );
    }
    const cleanRow: number[] = new Array(nFeatures);
    for (let j = 0; j < nFeatures; j += 1) {
      const val = row[j];
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        throw new OsiLiveError('OSI_INVALID_ENVELOPE', `matrix[${i}][${j}] must be a finite number.`);
      }
      cleanRow[j] = val;
    }
    matrix[i] = cleanRow;
  }

  const chunkIndex = raw.chunkIndex === undefined ? 0 : raw.chunkIndex;
  const totalChunks = raw.totalChunks === undefined ? 1 : raw.totalChunks;
  if (!isNonNegInt(chunkIndex) || !isPosInt(totalChunks) || chunkIndex >= totalChunks) {
    throw new OsiLiveError(
      'OSI_INVALID_ENVELOPE',
      `Invalid chunk indices: chunkIndex=${String(chunkIndex)}, totalChunks=${String(totalChunks)}.`,
    );
  }

  return {
    kind: 'flowcyto.push_cells.v2',
    studyId: raw.studyId,
    imageId: raw.imageId,
    imageSha256: raw.imageSha256,
    pixelSizeUm: raw.pixelSizeUm,
    imageWidthPx: raw.imageWidthPx,
    imageHeightPx: raw.imageHeightPx,
    channelNames: [...raw.channelNames],
    featureNames: [...raw.featureNames],
    cellIds,
    centroidsPx,
    ...(areasPx ? { areasPx } : {}),
    matrix,
    chunkIndex,
    totalChunks,
  };
}

export function validateFlowCytoGateSelectionV2(raw: unknown): FlowCytoGateSelectionV2 {
  if (!isPlainRecord(raw) || raw.kind !== 'flowcyto.gate_selection.v2') {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'Expected FlowCytoGateSelectionV2 payload.');
  }
  if (!isNonEmptyString(raw.imageId) || !isNonEmptyString(raw.gateId)) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'imageId and gateId must be non-empty strings.');
  }
  if (typeof raw.imageSha256 !== 'string' || !SHA256_HEX_RE.test(raw.imageSha256)) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'imageSha256 must be a 64-char lowercase hex SHA-256.');
  }
  if (!Array.isArray(raw.gatePath) || raw.gatePath.length === 0 || !raw.gatePath.every(isNonEmptyString)) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'gatePath must be a non-empty array of strings.');
  }
  if (!Array.isArray(raw.selectedCellIds) || !raw.selectedCellIds.every(isNonNegInt)) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'selectedCellIds must be an array of non-negative integers.');
  }
  if (typeof raw.colorHex !== 'string' || !HEX_COLOR_RE.test(raw.colorHex)) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'colorHex must be a #RRGGBB hex color.');
  }
  const opacity = raw.opacity === undefined ? 0.85 : raw.opacity;
  if (typeof opacity !== 'number' || !Number.isFinite(opacity) || opacity < 0 || opacity > 1) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'opacity must be a finite number in [0, 1].');
  }
  if (!isNonNegInt(raw.seq)) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'seq must be a non-negative integer.');
  }
  const interactionState = raw.interactionState === undefined ? 'committed' : raw.interactionState;
  if (interactionState !== 'dragging' && interactionState !== 'committed') {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'interactionState must be "dragging" or "committed".');
  }
  if (!isPlainRecord(raw.stats)) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'stats must be an object.');
  }
  const st = raw.stats;
  if (!isNonNegInt(st.totalEvents) || !isNonNegInt(st.gatedEvents)) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'stats.totalEvents and stats.gatedEvents must be non-negative integers.');
  }
  if (typeof st.pctOfTotal !== 'number' || !Number.isFinite(st.pctOfTotal) || st.pctOfTotal < 0 || st.pctOfTotal > 100) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'stats.pctOfTotal must be in [0, 100].');
  }
  if (
    st.pctOfParent !== undefined &&
    (typeof st.pctOfParent !== 'number' || !Number.isFinite(st.pctOfParent) || st.pctOfParent < 0 || st.pctOfParent > 100)
  ) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'stats.pctOfParent must be in [0, 100].');
  }
  const rawMedians = st.medianByChannel === undefined ? {} : st.medianByChannel;
  if (!isPlainRecord(rawMedians)) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'stats.medianByChannel must be an object.');
  }
  const medianByChannel: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawMedians)) {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new OsiLiveError('OSI_INVALID_ENVELOPE', `stats.medianByChannel["${k}"] must be finite.`);
    }
    medianByChannel[k] = v;
  }

  return {
    kind: 'flowcyto.gate_selection.v2',
    imageId: raw.imageId,
    imageSha256: raw.imageSha256,
    gateId: raw.gateId,
    gatePath: [...raw.gatePath],
    selectedCellIds: [...raw.selectedCellIds],
    colorHex: raw.colorHex,
    opacity,
    seq: raw.seq,
    interactionState,
    stats: {
      totalEvents: st.totalEvents,
      gatedEvents: st.gatedEvents,
      pctOfTotal: st.pctOfTotal,
      ...(st.pctOfParent !== undefined ? { pctOfParent: st.pctOfParent } : {}),
      medianByChannel,
    },
  };
}

function validateKnownPayload(raw: unknown): OsiLivePayloadV2 {
  if (!isPlainRecord(raw) || !isNonEmptyString(raw.kind)) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'payload must be an object with a non-empty string kind.');
  }
  if (raw.kind === 'flowcyto.push_cells.v2') {
    return validateFlowCytoPushCellsV2(raw);
  }
  if (raw.kind === 'flowcyto.gate_selection.v2') {
    return validateFlowCytoGateSelectionV2(raw);
  }
  return raw as OsiGenericPayloadV2;
}

export function validateOsiSignedEnvelopeV2(raw: unknown): OsiSignedEnvelopeV2 {
  if (!isPlainRecord(raw)) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'osi-live-v2 envelope must be a JSON object.');
  }
  if (raw.protocol !== OSI_LIVE_V2_PROTOCOL) {
    throw new OsiLiveError(
      'OSI_INVALID_ENVELOPE',
      `Invalid protocol "${String(raw.protocol)}"; expected "${OSI_LIVE_V2_PROTOCOL}".`,
    );
  }
  if (!isNonEmptyString(raw.envelopeId) || raw.envelopeId.length > 128) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'envelopeId must be 1..128 chars.');
  }
  if (!isOsiLiveAppId(raw.sourceApp)) {
    throw new OsiLiveError(
      'OSI_INVALID_ENVELOPE',
      `Rejected non-OSI sourceApp "${String(raw.sourceApp)}".`,
    );
  }
  if (!isOsiLiveAppId(raw.targetApp)) {
    throw new OsiLiveError(
      'OSI_INVALID_ENVELOPE',
      `Rejected non-OSI targetApp "${String(raw.targetApp)}".`,
    );
  }
  if (raw.sourceApp === raw.targetApp) {
    throw new OsiLiveError(
      'OSI_INVALID_ENVELOPE',
      'sourceApp and targetApp must differ to prevent reflection attacks.',
    );
  }
  if (!isNonEmptyString(raw.messageType)) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'messageType must be a non-empty string.');
  }
  if (typeof raw.sentAtIso !== 'string' || !ISO_DATETIME_OFFSET_RE.test(raw.sentAtIso)) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'sentAtIso must be an ISO-8601 datetime with offset.');
  }
  if (typeof raw.nonce !== 'string' || !NONCE_RE.test(raw.nonce)) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'nonce must be 16..128 URL-safe base64/alphanumeric chars.');
  }
  if (raw.seq !== undefined && !isNonNegInt(raw.seq)) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'seq must be a non-negative integer when present.');
  }
  if (raw.hmacAlg !== 'HMAC-SHA256') {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', `Unsupported hmacAlg "${String(raw.hmacAlg)}".`);
  }
  if (typeof raw.hmacSha256 !== 'string' || !SHA256_HEX_RE.test(raw.hmacSha256)) {
    throw new OsiLiveError('OSI_INVALID_ENVELOPE', 'hmacSha256 must be a 64-char lowercase hex SHA-256.');
  }
  const payload = validateKnownPayload(raw.payload);
  if (raw.messageType !== payload.kind) {
    throw new OsiLiveError(
      'OSI_INVALID_ENVELOPE',
      `messageType "${raw.messageType}" does not match payload.kind "${payload.kind}".`,
    );
  }

  return {
    protocol: OSI_LIVE_V2_PROTOCOL,
    envelopeId: raw.envelopeId,
    sourceApp: raw.sourceApp,
    targetApp: raw.targetApp,
    messageType: raw.messageType,
    sentAtIso: raw.sentAtIso,
    nonce: raw.nonce,
    ...(raw.seq !== undefined ? { seq: raw.seq } : {}),
    payload,
    hmacAlg: 'HMAC-SHA256',
    hmacSha256: raw.hmacSha256,
  };
}

// ===========================================================================
// 5. Replay Cache, Envelope Signing & Constant-Time Verification
// ===========================================================================

export class OsiReplayGuard {
  private readonly seen = new Map<string, number>();
  private readonly maxAgeMs: number;
  private readonly maxEntries: number;

  constructor(options?: { maxAgeMs?: number; maxEntries?: number }) {
    this.maxAgeMs = options?.maxAgeMs ?? DEFAULT_OSI_MAX_AGE_MS;
    this.maxEntries = options?.maxEntries ?? DEFAULT_OSI_REPLAY_CACHE_MAX;
  }

  get size(): number {
    return this.seen.size;
  }

  prune(nowMs = Date.now()): number {
    let removed = 0;
    for (const [key, expiresAt] of this.seen.entries()) {
      if (expiresAt <= nowMs) {
        this.seen.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  hasSeen(sourceApp: OsiLiveAppId, nonce: string, nowMs = Date.now()): boolean {
    const key = `${sourceApp}:${nonce}`;
    const expiresAt = this.seen.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt <= nowMs) {
      this.seen.delete(key);
      return false;
    }
    return true;
  }

  record(sourceApp: OsiLiveAppId, nonce: string, nowMs = Date.now()): void {
    this.prune(nowMs);
    const key = `${sourceApp}:${nonce}`;
    const existing = this.seen.get(key);
    if (existing !== undefined && existing > nowMs) {
      throw new OsiLiveError(
        'OSI_REPLAY_DETECTED',
        `Replayed OSI nonce detected for sourceApp="${sourceApp}".`,
        { sourceApp, nonce },
      );
    }
    while (this.seen.size >= this.maxEntries) {
      const oldestKey = this.seen.keys().next().value;
      if (oldestKey === undefined) break;
      this.seen.delete(oldestKey);
    }
    this.seen.set(key, nowMs + this.maxAgeMs);
  }

  clear(): void {
    this.seen.clear();
  }
}

export interface SignOsiEnvelopeInput<TPayload extends OsiLivePayloadV2> {
  sourceApp: OsiLiveAppId;
  targetApp: OsiLiveAppId;
  payload: TPayload;
  envelopeId?: string;
  sentAtIso?: string;
  nonce?: string;
  seq?: number;
}

function buildEnvelopeSigningInput(unsigned: {
  protocol: typeof OSI_LIVE_V2_PROTOCOL;
  envelopeId: string;
  sourceApp: OsiLiveAppId;
  targetApp: OsiLiveAppId;
  messageType: string;
  sentAtIso: string;
  nonce: string;
  seq?: number;
  payload: OsiLivePayloadV2;
}): Uint8Array {
  const canonical = canonicalJson(unsigned);
  return textEncoder.encode(`${OSI_LIVE_V2_PROTOCOL}\n${canonical}`);
}

export async function signOsiEnvelope<TPayload extends OsiLivePayloadV2>(
  input: SignOsiEnvelopeInput<TPayload>,
  secret: string | Uint8Array,
): Promise<OsiSignedEnvelopeV2<TPayload>> {
  const secretBytes = toSecretBytes(secret);
  if (!isOsiLiveAppId(input.sourceApp) || !isOsiLiveAppId(input.targetApp)) {
    throw new OsiLiveError(
      'OSI_APP_MISMATCH',
      `Only allowlisted OSI peers may sign envelopes; received sourceApp="${String(input.sourceApp)}", targetApp="${String(input.targetApp)}".`,
    );
  }
  if (input.sourceApp === input.targetApp) {
    throw new OsiLiveError(
      'OSI_APP_MISMATCH',
      `sourceApp and targetApp must differ; both were "${input.sourceApp}".`,
    );
  }

  const validatedPayload = validateKnownPayload(input.payload) as TPayload;
  const nonce = input.nonce ?? generateOsiNonce(24);
  if (!NONCE_RE.test(nonce)) {
    throw new OsiLiveError(
      'OSI_INVALID_ENVELOPE',
      'OSI nonce must be 16..128 URL-safe base64/alphanumeric characters.',
    );
  }
  const sentAtIso = input.sentAtIso ?? new Date().toISOString();
  const envelopeId = input.envelopeId ?? `osi_${Date.now().toString(36)}_${generateOsiNonce(12)}`;

  const unsigned = {
    protocol: OSI_LIVE_V2_PROTOCOL,
    envelopeId,
    sourceApp: input.sourceApp,
    targetApp: input.targetApp,
    messageType: validatedPayload.kind,
    sentAtIso,
    nonce,
    ...(input.seq !== undefined ? { seq: input.seq } : {}),
    payload: validatedPayload,
  };

  const signingBytes = buildEnvelopeSigningInput(unsigned);
  const macBytes = await computeHmacSha256Bytes(secretBytes, signingBytes);
  const hmacSha256 = bytesToHex(macBytes);

  const signed = validateOsiSignedEnvelopeV2({
    ...unsigned,
    hmacAlg: 'HMAC-SHA256',
    hmacSha256,
  });

  return signed as OsiSignedEnvelopeV2<TPayload>;
}

export interface VerifyOsiEnvelopeOptions {
  replayGuard?: OsiReplayGuard;
  nowMs?: number;
  maxAgeMs?: number;
  maxFutureSkewMs?: number;
  expectedSourceApp?: OsiLiveAppId;
  expectedTargetApp?: OsiLiveAppId;
  originUrl?: string;
}

export interface VerifiedOsiEnvelopeResult<TPayload extends OsiLivePayloadV2 = OsiLivePayloadV2> {
  valid: true;
  envelope: OsiSignedEnvelopeV2<TPayload>;
  verifiedAtMs: number;
}

export async function verifyOsiEnvelope<TPayload extends OsiLivePayloadV2 = OsiLivePayloadV2>(
  rawEnvelope: unknown,
  secret: string | Uint8Array,
  options?: VerifyOsiEnvelopeOptions,
): Promise<VerifiedOsiEnvelopeResult<TPayload>> {
  const secretBytes = toSecretBytes(secret);

  if (options?.originUrl !== undefined) {
    assertLoopbackOsiUrl(options.originUrl);
  }

  const envelope = validateOsiSignedEnvelopeV2(rawEnvelope);

  if (options?.expectedSourceApp && envelope.sourceApp !== options.expectedSourceApp) {
    throw new OsiLiveError(
      'OSI_APP_MISMATCH',
      `Expected sourceApp="${options.expectedSourceApp}", received "${envelope.sourceApp}".`,
    );
  }
  if (options?.expectedTargetApp && envelope.targetApp !== options.expectedTargetApp) {
    throw new OsiLiveError(
      'OSI_APP_MISMATCH',
      `Expected targetApp="${options.expectedTargetApp}", received "${envelope.targetApp}".`,
    );
  }

  const nowMs = options?.nowMs ?? Date.now();
  const maxAgeMs = options?.maxAgeMs ?? DEFAULT_OSI_MAX_AGE_MS;
  const maxFutureSkewMs = options?.maxFutureSkewMs ?? DEFAULT_OSI_MAX_FUTURE_SKEW_MS;
  const sentAtMs = Date.parse(envelope.sentAtIso);
  if (!Number.isFinite(sentAtMs)) {
    throw new OsiLiveError(
      'OSI_INVALID_ENVELOPE',
      `Invalid sentAtIso timestamp "${envelope.sentAtIso}".`,
    );
  }
  if (nowMs - sentAtMs > maxAgeMs) {
    throw new OsiLiveError(
      'OSI_EXPIRED_ENVELOPE',
      `OSI envelope expired (${Math.round((nowMs - sentAtMs) / 1000)}s old; limit ${Math.round(maxAgeMs / 1000)}s).`,
    );
  }
  if (sentAtMs - nowMs > maxFutureSkewMs) {
    throw new OsiLiveError(
      'OSI_FUTURE_TIMESTAMP',
      `OSI envelope timestamp is ${Math.round((sentAtMs - nowMs) / 1000)}s in the future (limit ${Math.round(maxFutureSkewMs / 1000)}s).`,
    );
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
  const signingBytes = buildEnvelopeSigningInput(unsigned);
  const expectedMacBytes = await computeHmacSha256Bytes(secretBytes, signingBytes);
  const providedMacBytes = hexToBytes(envelope.hmacSha256);

  if (!providedMacBytes || !constantTimeEqualBytes(expectedMacBytes, providedMacBytes)) {
    throw new OsiLiveError(
      'OSI_INVALID_SIGNATURE',
      'HMAC-SHA256 verification failed: envelope payload or metadata was tampered or signed with the wrong secret.',
    );
  }

  // Record replay nonce strictly AFTER cryptographic authentication succeeds.
  if (options?.replayGuard) {
    options.replayGuard.record(envelope.sourceApp, envelope.nonce, nowMs);
  }

  return {
    valid: true,
    envelope: envelope as OsiSignedEnvelopeV2<TPayload>,
    verifiedAtMs: nowMs,
  };
}

// ===========================================================================
// 6. Inbound `FlowCytoPushCellsV2` Chunk Assembly & FlowCyto Workspace Ingest
// ===========================================================================

interface PendingChunkGroup {
  studyId: string;
  imageId: string;
  imageSha256: string;
  pixelSizeUm: number;
  imageWidthPx: number;
  imageHeightPx: number;
  channelNames: string[];
  featureNames: string[];
  totalChunks: number;
  chunks: Map<number, FlowCytoPushCellsV2>;
}

/**
 * Reassembles single-chunk or multi-chunk `FlowCytoPushCellsV2` streams from Pixelogy,
 * verifying consistent image SHA-256 metadata and globally unique `cellId` indices.
 */
export class PixelogyPushChunkAssembler {
  private readonly pending = new Map<string, PendingChunkGroup>();

  pushChunk(raw: FlowCytoPushCellsV2): {
    complete: boolean;
    receivedChunks: number;
    totalChunks: number;
    merged?: FlowCytoPushCellsV2;
  } {
    const chunk = validateFlowCytoPushCellsV2(raw);
    if (chunk.totalChunks === 1 && chunk.chunkIndex === 0) {
      return { complete: true, receivedChunks: 1, totalChunks: 1, merged: chunk };
    }

    const key = `${chunk.studyId}::${chunk.imageId}::${chunk.imageSha256}`;
    let group = this.pending.get(key);
    if (!group) {
      group = {
        studyId: chunk.studyId,
        imageId: chunk.imageId,
        imageSha256: chunk.imageSha256,
        pixelSizeUm: chunk.pixelSizeUm,
        imageWidthPx: chunk.imageWidthPx,
        imageHeightPx: chunk.imageHeightPx,
        channelNames: [...chunk.channelNames],
        featureNames: [...chunk.featureNames],
        totalChunks: chunk.totalChunks,
        chunks: new Map(),
      };
      this.pending.set(key, group);
    } else if (
      group.totalChunks !== chunk.totalChunks ||
      group.pixelSizeUm !== chunk.pixelSizeUm ||
      group.imageWidthPx !== chunk.imageWidthPx ||
      group.imageHeightPx !== chunk.imageHeightPx ||
      group.featureNames.join('\0') !== chunk.featureNames.join('\0')
    ) {
      throw new OsiLiveError(
        'OSI_IMAGE_MISMATCH',
        `Chunk ${chunk.chunkIndex} metadata does not match prior chunks for image "${chunk.imageId}".`,
      );
    }

    group.chunks.set(chunk.chunkIndex, chunk);
    if (group.chunks.size < group.totalChunks) {
      return {
        complete: false,
        receivedChunks: group.chunks.size,
        totalChunks: group.totalChunks,
      };
    }

    const cellIds: number[] = [];
    const centroidsPx: Array<[number, number]> = [];
    const matrix: number[][] = [];
    let hasAllAreas = true;
    const areasPx: number[] = [];
    const seenCellIds = new Set<number>();

    for (let idx = 0; idx < group.totalChunks; idx += 1) {
      const part = group.chunks.get(idx);
      if (!part) {
        return {
          complete: false,
          receivedChunks: group.chunks.size,
          totalChunks: group.totalChunks,
        };
      }
      if (!part.areasPx) hasAllAreas = false;
      for (let i = 0; i < part.cellIds.length; i += 1) {
        const cid = part.cellIds[i]!;
        if (seenCellIds.has(cid)) {
          throw new OsiLiveError(
            'OSI_INVALID_ENVELOPE',
            `Duplicate cellId ${cid} across FlowCytoPushCellsV2 chunks.`,
          );
        }
        seenCellIds.add(cid);
        cellIds.push(cid);
        centroidsPx.push(part.centroidsPx[i]!);
        matrix.push(part.matrix[i]!);
        if (hasAllAreas && part.areasPx) {
          areasPx.push(part.areasPx[i]!);
        }
      }
    }

    this.pending.delete(key);
    const merged: FlowCytoPushCellsV2 = {
      kind: 'flowcyto.push_cells.v2',
      studyId: group.studyId,
      imageId: group.imageId,
      imageSha256: group.imageSha256,
      pixelSizeUm: group.pixelSizeUm,
      imageWidthPx: group.imageWidthPx,
      imageHeightPx: group.imageHeightPx,
      channelNames: group.channelNames,
      featureNames: group.featureNames,
      cellIds,
      centroidsPx,
      ...(hasAllAreas && areasPx.length === cellIds.length ? { areasPx } : {}),
      matrix,
      chunkIndex: 0,
      totalChunks: 1,
    };
    return {
      complete: true,
      receivedChunks: group.totalChunks,
      totalChunks: group.totalChunks,
      merged,
    };
  }

  clear(): void {
    this.pending.clear();
  }
}

function isSpatialOrMorphologyFeature(name: string): boolean {
  return /(?:^|[_-])(?:x|y|centroid|area|perimeter|eccentricity|solidity|time|event|fsc|ssc)/i.test(
    name,
  );
}

/**
 * Converts a validated `FlowCytoPushCellsV2` table into a columnar FlowCyto `FcsDataset`
 * plus a dense `PixelogySourceMeta` lookup table (`eventIndex -> cellId`, `centroidsPx`, `imageSha256`).
 */
export function buildDatasetFromPixelogyPushCells(
  rawPayload: FlowCytoPushCellsV2,
  options?: { pixelogyWsUrl?: string },
): { dataset: FcsDataset; pixelogySource: PixelogySourceMeta } {
  const payload = validateFlowCytoPushCellsV2(rawPayload);
  const pixelogyWsUrl = options?.pixelogyWsUrl ?? DEFAULT_PIXELOGY_WS_URL;
  assertLoopbackOsiUrl(pixelogyWsUrl, { allowedProtocols: ['ws:', 'wss:'], requirePort: true });

  const nCells = payload.cellIds.length;
  const nFeatures = payload.featureNames.length;

  const channels: ChannelMeta[] = [];
  const columns: Float32Array[] = [];

  for (let f = 0; f < nFeatures; f += 1) {
    const featureName = payload.featureNames[f]!;
    const col = new Float32Array(nCells);
    let maxVal = 1;
    for (let i = 0; i < nCells; i += 1) {
      const v = payload.matrix[i]![f]!;
      col[i] = v;
      if (Math.abs(v) > maxVal) maxVal = Math.abs(v);
    }
    const stain = payload.channelNames[f] ?? featureName;
    const isLinear = isSpatialOrMorphologyFeature(featureName);
    channels.push({
      index: channels.length + 1,
      name: featureName,
      stain,
      label: stain === featureName ? featureName : `${stain} (${featureName})`,
      range: Math.max(1024, Math.ceil(maxVal * 1.1)),
      bits: 32,
      amplification: [0, 0],
      gain: 1,
      display: isLinear ? 'LIN' : 'LOG',
      isScatterOrTime: isLinear,
    });
    columns.push(col);
  }

  // Append physical spatial coordinates (µm) if not already present so users can gate in marker OR spatial space.
  const existingNames = new Set(payload.featureNames.map((n) => n.toLowerCase()));
  const centroidsFlat = new Float32Array(nCells * 2);
  const xUmCol = new Float32Array(nCells);
  const yUmCol = new Float32Array(nCells);
  for (let i = 0; i < nCells; i += 1) {
    const [cxPx, cyPx] = payload.centroidsPx[i]!;
    centroidsFlat[i * 2] = cxPx;
    centroidsFlat[i * 2 + 1] = cyPx;
    xUmCol[i] = cxPx * payload.pixelSizeUm;
    yUmCol[i] = cyPx * payload.pixelSizeUm;
  }

  if (!existingNames.has('spatial_x_um')) {
    channels.push({
      index: channels.length + 1,
      name: 'Spatial_X_um',
      stain: 'X (µm)',
      label: 'Spatial X (µm)',
      range: Math.max(1, Math.ceil(payload.imageWidthPx * payload.pixelSizeUm)),
      bits: 32,
      amplification: [0, 0],
      gain: 1,
      display: 'LIN',
      isScatterOrTime: true,
    });
    columns.push(xUmCol);
  }
  if (!existingNames.has('spatial_y_um')) {
    channels.push({
      index: channels.length + 1,
      name: 'Spatial_Y_um',
      stain: 'Y (µm)',
      label: 'Spatial Y (µm)',
      range: Math.max(1, Math.ceil(payload.imageHeightPx * payload.pixelSizeUm)),
      bits: 32,
      amplification: [0, 0],
      gain: 1,
      display: 'LIN',
      isScatterOrTime: true,
    });
    columns.push(yUmCol);
  }

  let areasArr: Float32Array | undefined;
  if (payload.areasPx) {
    areasArr = new Float32Array(payload.areasPx);
    if (!existingNames.has('area_um2')) {
      const areaUm2Col = new Float32Array(nCells);
      const pxAreaUm2 = payload.pixelSizeUm * payload.pixelSizeUm;
      let maxArea = 1;
      for (let i = 0; i < nCells; i += 1) {
        const aUm2 = payload.areasPx[i]! * pxAreaUm2;
        areaUm2Col[i] = aUm2;
        if (aUm2 > maxArea) maxArea = aUm2;
      }
      channels.push({
        index: channels.length + 1,
        name: 'Area_um2',
        stain: 'Area (µm²)',
        label: 'Cell Area (µm²)',
        range: Math.max(1, Math.ceil(maxArea * 1.1)),
        bits: 32,
        amplification: [0, 0],
        gain: 1,
        display: 'LIN',
        isScatterOrTime: true,
      });
      columns.push(areaUm2Col);
    }
  }

  const sampleName = `Pixelogy ${payload.imageId}`;
  const dataset: FcsDataset = {
    version: 'FCS3.1',
    keywords: {
      $FIL: `${payload.imageId}.pixelogy`,
      $SRC: 'Pixelogy',
      $CYT: 'Pixelogy Multiplex IF / Cell Painting',
      $TOT: String(nCells),
      $PAR: String(channels.length),
      OSI_PROTOCOL: OSI_LIVE_V2_PROTOCOL,
      OSI_STUDY_ID: payload.studyId,
      OSI_IMAGE_ID: payload.imageId,
      OSI_IMAGE_SHA256: payload.imageSha256,
      OSI_PIXEL_SIZE_UM: String(payload.pixelSizeUm),
      OSI_IMAGE_WIDTH_PX: String(payload.imageWidthPx),
      OSI_IMAGE_HEIGHT_PX: String(payload.imageHeightPx),
    },
    channels,
    columns,
    eventCount: nCells,
    modality: 'conventional',
    byteOrder: 'LE',
    dataType: 'F',
    delimiter: '/',
    sampleName,
  };

  const pixelogySource: PixelogySourceMeta = {
    studyId: payload.studyId,
    imageId: payload.imageId,
    imageSha256: payload.imageSha256,
    pixelSizeUm: payload.pixelSizeUm,
    imageWidthPx: payload.imageWidthPx,
    imageHeightPx: payload.imageHeightPx,
    channelNames: [...payload.channelNames],
    featureNames: [...payload.featureNames],
    cellIds: Uint32Array.from(payload.cellIds),
    centroidsPx: centroidsFlat,
    ...(areasArr ? { areasPx: areasArr } : {}),
    pixelogyWsUrl,
  };

  return { dataset, pixelogySource };
}

function createPassThroughQc(sampleName: string, eventCount: number): QcResult {
  const mask = new Uint8Array(eventCount);
  mask.fill(1);
  return {
    sampleName,
    totalEvents: eventCount,
    goodEvents: eventCount,
    goodEventFraction: 1,
    marginEvents: 0,
    flaggedBinCount: 0,
    totalBins: 1,
    passed: true,
    minGoodFraction: 0.7,
    mask,
    anomalousIntervals: [],
    bins: [],
    flaggedChannels: [],
  };
}

/**
 * Builds a FlowCyto workspace `Sample` from an inbound `FlowCytoPushCellsV2` payload.
 */
export function createPixelogySample(
  payload: FlowCytoPushCellsV2,
  options?: { pixelogyWsUrl?: string; existingGates?: GateNode[] },
): Sample {
  const { dataset, pixelogySource } = buildDatasetFromPixelogyPushCells(payload, options);
  const channelSet = new Set(dataset.channels.map((ch) => ch.name));
  const reusableGates = (options?.existingGates ?? []).filter((g) => {
    if (g.type === 'boolean') return true;
    const xOk = channelSet.has(g.xChannel);
    const yOk = !('yChannel' in g) || !g.yChannel || channelSet.has(g.yChannel);
    return xOk && yOk;
  });

  return {
    raw: dataset,
    data: dataset,
    name: dataset.sampleName,
    fileName: `${payload.imageId}.pixelogy`,
    role: 'sample',
    qc: createPassThroughQc(dataset.sampleName, dataset.eventCount),
    gates: reusableGates,
    pixelogySource,
  };
}

/**
 * Ingests a `FlowCytoPushCellsV2` payload into FlowCyto's `Study`, updating an existing
 * Pixelogy sample in-place when `(imageId, imageSha256)` matches, or adding a new sample.
 */
export function ingestPixelogyCellsIntoStudy(
  study: Study,
  payload: FlowCytoPushCellsV2,
  options?: { pixelogyWsUrl?: string },
): { study: Study; sampleIndex: number; sample: Sample } {
  const existingIdx = study.samples.findIndex(
    (s) =>
      s.pixelogySource?.imageId === payload.imageId &&
      s.pixelogySource?.imageSha256 === payload.imageSha256,
  );
  const existingSample = existingIdx >= 0 ? study.samples[existingIdx] : undefined;
  const sample = createPixelogySample(payload, {
    pixelogyWsUrl: options?.pixelogyWsUrl,
    existingGates: existingSample?.gates,
  });

  const nextSamples =
    existingIdx >= 0
      ? study.samples.map((s, idx) => (idx === existingIdx ? sample : s))
      : study.fixture === 'local'
        ? [...study.samples, sample]
        : [sample];

  const sampleIndex = existingIdx >= 0 ? existingIdx : nextSamples.length - 1;
  const nextStudy: Study = {
    ...study,
    fixture: 'local',
    samples: nextSamples,
    workspace: {
      ...study.workspace,
      name:
        study.fixture === 'local' && study.workspace.name
          ? study.workspace.name
          : `Pixelogy: ${payload.studyId}`,
      updatedAt: new Date().toISOString(),
    },
  };

  return { study: nextStudy, sampleIndex, sample };
}

// ===========================================================================
// 7. Outbound `FlowCytoGateSelectionV2` Back-Gating Builder & Live Emitter
// ===========================================================================

const DEFAULT_BACKGATE_COLOR_HEX = '#0072B2';

function normalizeColorHex(raw?: string): string {
  if (raw && HEX_COLOR_RE.test(raw)) return raw;
  return DEFAULT_BACKGATE_COLOR_HEX;
}

/**
 * Builds the root-to-leaf hierarchical gate path (e.g. `["Singlets", "CD3+", "CD8+"]`)
 * for a gate in FlowCyto's DAG.
 */
export function buildGatePath(gates: readonly GateNode[], gateId: string): string[] {
  if (!gateId || gateId === 'root') return ['All Cells'];
  const byId = new Map<string, GateNode>();
  for (const g of gates) byId.set(g.id, g);

  const path: string[] = [];
  const visited = new Set<string>();
  let cur: GateNode | undefined = byId.get(gateId);
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id);
    path.unshift(cur.name || cur.id);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return path.length > 0 ? path : [gateId];
}

function medianOfMask(column: Float32Array, mask: Uint8Array, gatedCount: number): number {
  if (gatedCount === 0) return 0;
  const values = new Float32Array(gatedCount);
  let k = 0;
  for (let i = 0; i < column.length && k < gatedCount; i += 1) {
    if (mask[i]) {
      values[k] = column[i]!;
      k += 1;
    }
  }
  const slice = k === gatedCount ? values : values.subarray(0, k);
  if (slice.length === 0) return 0;
  slice.sort();
  const mid = slice.length >>> 1;
  return slice.length % 2 === 1 ? slice[mid]! : (slice[mid - 1]! + slice[mid]!) / 2;
}

export interface BuildFlowCytoGateSelectionArgs {
  sample: Sample;
  gates: readonly GateNode[];
  gateId: string;
  evaluation?: GateEvaluationResult;
  rootMask?: Uint8Array;
  seq: number;
  interactionState?: 'dragging' | 'committed';
  colorHex?: string;
  opacity?: number;
}

/**
 * Computes a wire-exact `FlowCytoGateSelectionV2` payload for a hierarchical FlowCyto gate
 * on Pixelogy-sourced single-cell data, mapping gated event indices back to Pixelogy `cellId`s.
 */
export function buildFlowCytoGateSelectionV2(
  args: BuildFlowCytoGateSelectionArgs,
): FlowCytoGateSelectionV2 {
  const source = args.sample.pixelogySource;
  if (!source) {
    throw new OsiLiveError(
      'OSI_IMAGE_MISMATCH',
      `Sample "${args.sample.name}" does not originate from Pixelogy; cannot emit spatial back-gating selection.`,
    );
  }

  const ds = args.sample.data;
  const totalEvents = ds.eventCount;
  if (source.cellIds.length !== totalEvents) {
    throw new OsiLiveError(
      'OSI_IMAGE_MISMATCH',
      `Sample event count (${totalEvents}) does not match Pixelogy cellIds length (${source.cellIds.length}).`,
    );
  }

  const evaluation =
    args.evaluation ??
    c.evaluateGateDag(ds, [...args.gates], args.rootMask ? { rootMask: args.rootMask } : undefined);

  const gateNode = args.gates.find((g) => g.id === args.gateId);
  const effectiveGateId = gateNode?.id ?? args.gateId;
  const mask =
    effectiveGateId === 'root'
      ? (args.rootMask ?? new Uint8Array(totalEvents).fill(1))
      : (evaluation.masks.get(effectiveGateId) ?? new Uint8Array(totalEvents));

  const selectedCellIds: number[] = [];
  for (let i = 0; i < totalEvents; i += 1) {
    if (mask[i]) {
      selectedCellIds.push(source.cellIds[i]!);
    }
  }

  const gatedEvents = selectedCellIds.length;
  const pctOfTotal =
    totalEvents > 0 ? Math.min(100, Math.max(0, Number(((gatedEvents / totalEvents) * 100).toFixed(4)))) : 0;

  let pctOfParent: number | undefined;
  if (gateNode) {
    const parentCount = gateNode.parentId
      ? (evaluation.counts.get(gateNode.parentId) ?? 0)
      : (evaluation.counts.get('root') ?? totalEvents);
    if (parentCount > 0) {
      pctOfParent = Math.min(100, Math.max(0, Number(((gatedEvents / parentCount) * 100).toFixed(4))));
    }
  }

  const medianByChannel: Record<string, number> = {};
  for (let f = 0; f < source.featureNames.length; f += 1) {
    const featureName = source.featureNames[f]!;
    const chIdx = c.resolveChannelIndex(ds, featureName);
    if (chIdx >= 0 && ds.columns[chIdx]) {
      const med = medianOfMask(ds.columns[chIdx]!, mask, gatedEvents);
      if (Number.isFinite(med)) {
        medianByChannel[featureName] = Number(med.toFixed(4));
      }
    }
  }

  const colorHex = normalizeColorHex(args.colorHex ?? gateNode?.color);
  const gatePath = buildGatePath(args.gates, effectiveGateId);

  return validateFlowCytoGateSelectionV2({
    kind: 'flowcyto.gate_selection.v2',
    imageId: source.imageId,
    imageSha256: source.imageSha256,
    gateId: effectiveGateId,
    gatePath,
    selectedCellIds,
    colorHex,
    opacity: args.opacity ?? 0.85,
    seq: args.seq,
    interactionState: args.interactionState ?? 'committed',
    stats: {
      totalEvents,
      gatedEvents,
      pctOfTotal,
      ...(pctOfParent !== undefined ? { pctOfParent } : {}),
      medianByChannel,
    },
  });
}

export type OsiLiveV2TransportSender = (
  targetUrl: string,
  envelope: OsiSignedEnvelopeV2<FlowCytoGateSelectionV2>,
) => Promise<void> | void;

/**
 * Default browser / WebView WebSocket sender targeting Pixelogy's strict loopback bridge (`:47851`).
 */
export function createLoopbackWebSocketSender(options?: {
  timeoutMs?: number;
  authToken?: string;
}): OsiLiveV2TransportSender {
  const timeoutMs = options?.timeoutMs ?? 2000;
  return async (targetUrl, envelope) => {
    const validated = assertLoopbackOsiUrl(targetUrl, {
      allowedProtocols: ['ws:', 'wss:'],
      requirePort: true,
    });
    if (typeof WebSocket === 'undefined') {
      throw new OsiLiveError('OSI_NON_LOOPBACK_HOST', 'WebSocket API is unavailable in this runtime.');
    }
    const connectUrl =
      options?.authToken && !validated.url.searchParams.has('token')
        ? `${validated.url.toString()}${validated.url.search ? '&' : '?'}token=${encodeURIComponent(options.authToken)}`
        : validated.url.toString();

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(connectUrl);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(new Error(`Timed out connecting to Pixelogy loopback bridge (${validated.url.origin})`));
      }, timeoutMs);

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };

      ws.onopen = () => {
        try {
          ws.send(JSON.stringify(envelope));
          ws.close(1000, 'sent');
          finish();
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      };
      ws.onerror = () => {
        finish(new Error(`Failed to send osi-live-v2 frame to ${validated.url.origin}`));
      };
    });
  };
}

export interface PixelogyBackGatingControllerOptions {
  hmacSecret: string | Uint8Array;
  pixelogyWsUrl?: string;
  replayGuard?: OsiReplayGuard;
  sender?: OsiLiveV2TransportSender;
  maxAgeMs?: number;
  maxFutureSkewMs?: number;
}

/**
 * Stateful bidirectional `Pixelogy <-> FlowCyto` spatial back-gating session controller.
 * - Verifies inbound HMAC-SHA256 `FlowCytoPushCellsV2` envelopes from Pixelogy (with replay cache).
 * - Emits signed, monotonic-`seq` `FlowCytoGateSelectionV2` envelopes back to Pixelogy `:47851`.
 */
export class PixelogyBackGatingController {
  private readonly hmacSecret: string | Uint8Array;
  private readonly pixelogyWsUrl: string;
  private readonly replayGuard: OsiReplayGuard;
  private readonly chunkAssembler = new PixelogyPushChunkAssembler();
  private readonly sender: OsiLiveV2TransportSender;
  private readonly maxAgeMs: number;
  private readonly maxFutureSkewMs: number;
  private nextSeq = 0;

  constructor(options: PixelogyBackGatingControllerOptions) {
    toSecretBytes(options.hmacSecret);
    this.hmacSecret = options.hmacSecret;
    this.pixelogyWsUrl = options.pixelogyWsUrl ?? DEFAULT_PIXELOGY_WS_URL;
    assertLoopbackOsiUrl(this.pixelogyWsUrl, {
      allowedProtocols: ['ws:', 'wss:'],
      requirePort: true,
    });
    this.replayGuard = options.replayGuard ?? new OsiReplayGuard();
    this.sender = options.sender ?? createLoopbackWebSocketSender();
    this.maxAgeMs = options.maxAgeMs ?? DEFAULT_OSI_MAX_AGE_MS;
    this.maxFutureSkewMs = options.maxFutureSkewMs ?? DEFAULT_OSI_MAX_FUTURE_SKEW_MS;
  }

  get targetUrl(): string {
    return this.pixelogyWsUrl;
  }

  get lastSeq(): number {
    return this.nextSeq - 1;
  }

  async ingestPushCellsEnvelope(
    rawEnvelope: unknown,
    options?: { originUrl?: string; nowMs?: number },
  ): Promise<{
    envelope: OsiSignedEnvelopeV2<FlowCytoPushCellsV2>;
    complete: boolean;
    receivedChunks: number;
    totalChunks: number;
    merged?: FlowCytoPushCellsV2;
  }> {
    const verified = await verifyOsiEnvelope<FlowCytoPushCellsV2>(rawEnvelope, this.hmacSecret, {
      replayGuard: this.replayGuard,
      expectedSourceApp: 'pixelogy',
      expectedTargetApp: 'flowcyto',
      originUrl: options?.originUrl,
      nowMs: options?.nowMs,
      maxAgeMs: this.maxAgeMs,
      maxFutureSkewMs: this.maxFutureSkewMs,
    });
    if (verified.envelope.payload.kind !== 'flowcyto.push_cells.v2') {
      throw new OsiLiveError(
        'OSI_INVALID_ENVELOPE',
        `Expected payload kind "flowcyto.push_cells.v2", received "${verified.envelope.payload.kind}".`,
      );
    }
    const assembled = this.chunkAssembler.pushChunk(verified.envelope.payload);
    return {
      envelope: verified.envelope,
      ...assembled,
    };
  }

  async emitGateSelection(
    args: Omit<BuildFlowCytoGateSelectionArgs, 'seq'> & {
      seq?: number;
      sentAtIso?: string;
      nonce?: string;
      targetUrl?: string;
    },
  ): Promise<OsiSignedEnvelopeV2<FlowCytoGateSelectionV2>> {
    const seq = args.seq ?? this.nextSeq++;
    if (seq >= this.nextSeq) {
      this.nextSeq = seq + 1;
    }

    const targetUrl = args.targetUrl ?? args.sample.pixelogySource?.pixelogyWsUrl ?? this.pixelogyWsUrl;
    assertLoopbackOsiUrl(targetUrl, {
      allowedProtocols: ['ws:', 'wss:'],
      requirePort: true,
    });

    const payload = buildFlowCytoGateSelectionV2({
      sample: args.sample,
      gates: args.gates,
      gateId: args.gateId,
      evaluation: args.evaluation,
      rootMask: args.rootMask,
      seq,
      interactionState: args.interactionState,
      colorHex: args.colorHex,
      opacity: args.opacity,
    });

    const envelope = await signOsiEnvelope(
      {
        sourceApp: 'flowcyto',
        targetApp: 'pixelogy',
        payload,
        seq,
        sentAtIso: args.sentAtIso,
        nonce: args.nonce,
      },
      this.hmacSecret,
    );

    await this.sender(targetUrl, envelope);
    return envelope;
  }
}

/**
 * Unwraps either a raw `osi-live-v2` envelope or a bridge-wrapped `{ type: 'osi-live-v2', payload }` message.
 */
export function extractOsiLiveV2Envelope(rawMessage: unknown): unknown | null {
  if (!isPlainRecord(rawMessage)) return null;
  if (rawMessage.protocol === OSI_LIVE_V2_PROTOCOL) {
    return rawMessage;
  }
  if (
    rawMessage.type === OSI_LIVE_V2_PROTOCOL &&
    isPlainRecord(rawMessage.payload) &&
    rawMessage.payload.protocol === OSI_LIVE_V2_PROTOCOL
  ) {
    return rawMessage.payload;
  }
  return null;
}
