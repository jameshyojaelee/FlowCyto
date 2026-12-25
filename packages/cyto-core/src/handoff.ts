import { classifySampleRole } from './agentic.js';
import { exportPlotSvg } from './codecs/export.js';
import { parseXml, type XmlNode } from './codecs/xml.js';

export type OsiSvgPlotOptions = Parameters<typeof exportPlotSvg>[1];
import type { SampleMetadataRow } from './cohort-stats.js';
import { computePopulationStats } from './stats.js';
import type {
  CompensationMatrix,
  CompensationQcStatus,
  FcsDataset,
  GateNode,
  PopulationStats,
  SpectralUnmixingModel,
  TransformSpec,
} from './types.js';
import {
  computeDatasetFingerprint,
  computeRecipeFingerprint,
  sha256Hex,
} from './verify.js';

export const OSI_HANDOFF_V2_SCHEMA = 'osi-handoff-v2' as const;
export const OSI_TABLE_V1_CONTRACT = 'osi.table/1' as const;
export const OSI_PANEL_SVG_V1_CONTRACT = 'osi.panel.svg/1' as const;
export const OSI_PANEL_SVG_RASTER_V1_CONTRACT = 'osi.panel.svg-raster/1' as const;
export const OSI_DESIGN_V1_SCHEMA = 'design.v1' as const;

export const OSI_HANDOFF_V2_PAYLOAD_CONTRACTS = [
  'osi.panel.svg/1',
  'osi.panel.svg-raster/1',
  'osi.panel.png/1',
  'osi.table/1',
  'osi.plate/1',
  'osi.roi/1',
  'osi.design/1',
] as const;

export type OsiHandoffV2PayloadContract = (typeof OSI_HANDOFF_V2_PAYLOAD_CONTRACTS)[number];

export const DEFAULT_OSI_STYLE_CONTRACT = {
  paletteId: 'okabe-ito',
  fontFloorPt: 7,
} as const;

const MAX_OSI_HANDOFF_BYTES = 512 * 1024 * 1024;
const UUID_ANY_LOWER_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID_V7_LOWER_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const APP_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MIME_TYPE_RE =
  /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}(; *[A-Za-z0-9_.-]+=[ -~]+)*$/;
const FILE_NAME_RE = /^[^.\\/:\x00-\x1f\x7f][^\\/:\x00-\x1f\x7f]*$/;
const SHA256_LOWER_RE = /^[0-9a-f]{64}$/;
const SHA256_ANY_HEX_RE = /^[0-9a-fA-F]{64}$/;
const DESIGN_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;
const CSV_FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

const textEncoder = new TextEncoder();

export type OsiHandoffErrorCode =
  | 'HANDOFF_INVALID_ENVELOPE'
  | 'HANDOFF_NON_FINITE'
  | 'HANDOFF_UNSAFE_PATH'
  | 'HANDOFF_INVALID_DIGEST'
  | 'HANDOFF_SVG_FIREWALL'
  | 'HANDOFF_EMPTY_TABLE'
  | 'HANDOFF_PAYLOAD_MISMATCH';

export class OsiHandoffError extends Error {
  readonly code: OsiHandoffErrorCode;

  constructor(code: OsiHandoffErrorCode, message: string) {
    super(message);
    this.name = 'OsiHandoffError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function hasLoneSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Strict RFC 8785 JSON Canonicalization Scheme (JCS) serializer:
 * - UTF-16 code unit lexicographic key ordering
 * - Zero insignificant whitespace
 * - ES6 shortest round-trip IEEE-754 number formatting (-0 -> 0)
 * - Strictly rejects NaN, +/-Infinity, undefined array elements, functions, BigInt, and lone surrogates
 */
export function rfc8785CanonicalJson(value: unknown): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    const num = value as number;
    if (!Number.isFinite(num)) {
      throw new OsiHandoffError(
        'HANDOFF_NON_FINITE',
        `RFC 8785 canonical JSON refuses non-finite number: ${String(num)}`,
      );
    }
    return Object.is(num, -0) ? '0' : JSON.stringify(num);
  }
  if (t === 'string') {
    const str = value as string;
    if (hasLoneSurrogate(str)) {
      throw new OsiHandoffError(
        'HANDOFF_INVALID_ENVELOPE',
        'RFC 8785 canonical JSON refuses lone UTF-16 surrogate in string',
      );
    }
    return JSON.stringify(str);
  }
  if (Array.isArray(value)) {
    const parts = new Array<string>(value.length);
    for (let i = 0; i < value.length; i++) {
      if (value[i] === undefined) {
        throw new OsiHandoffError(
          'HANDOFF_INVALID_ENVELOPE',
          `RFC 8785 canonical JSON refuses undefined array element at index ${i}`,
        );
      }
      parts[i] = rfc8785CanonicalJson(value[i]);
    }
    return `[${parts.join(',')}]`;
  }
  if (t === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const entries = new Array<string>(keys.length);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (hasLoneSurrogate(k)) {
        throw new OsiHandoffError(
          'HANDOFF_INVALID_ENVELOPE',
          'RFC 8785 canonical JSON refuses lone UTF-16 surrogate in object key',
        );
      }
      entries[i] = `${JSON.stringify(k)}:${rfc8785CanonicalJson(obj[k])}`;
    }
    return `{${entries.join(',')}}`;
  }
  throw new OsiHandoffError(
    'HANDOFF_INVALID_ENVELOPE',
    `RFC 8785 canonical JSON cannot serialize value of type "${t}"`,
  );
}

export function rfc8785Sha256(value: unknown): string {
  return sha256Hex(rfc8785CanonicalJson(value));
}

function randomBytes16(seed?: string): Uint8Array {
  if (seed !== undefined) {
    const hex = sha256Hex(seed);
    const out = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
      out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }
  const out = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(out);
    return out;
  }
  // Pure-TS deterministic entropy fallback if WebCrypto is absent
  const fallback = sha256Hex(`flowcyto-uuid:${Date.now()}:${Math.random()}`);
  for (let i = 0; i < 16; i++) {
    out[i] = Number.parseInt(fallback.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function formatUuidBytes(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < 16; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Generate a lowercase RFC 4122 UUID v4 (deterministic when `seed` is provided). */
export function generateOsiUuidV4(seed?: string): string {
  const bytes = randomBytes16(seed !== undefined ? `osi-uuid-v4:${seed}` : undefined);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return formatUuidBytes(bytes);
}

/** Generate a lowercase RFC 9562 UUID v7 (deterministic when `nowMs` + `seed` are provided). */
export function generateOsiUuidV7(nowMs = Date.now(), seed?: string): string {
  const bytes = randomBytes16(seed !== undefined ? `osi-uuid-v7:${nowMs}:${seed}` : undefined);
  let rest = Math.max(0, Math.floor(nowMs));
  for (let i = 5; i >= 0; i--) {
    bytes[i] = rest % 256;
    rest = Math.floor(rest / 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return formatUuidBytes(bytes);
}

/** Exact match for `osi-core/src/handoff.rs` `has_absolute` path-leak check. */
export function hasOsiAbsolutePathToken(value: unknown): boolean {
  if (typeof value === 'string') {
    if (value.includes('\\')) return true;
    const tokens = value.trim().length === 0 ? [] : value.trim().split(/\s+/);
    for (const w of tokens) {
      if (
        w.startsWith('/') ||
        w.startsWith('~/') ||
        w.slice(1, 3) === ':/' ||
        /^file:/i.test(w)
      ) {
        return true;
      }
    }
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasOsiAbsolutePathToken(item));
  }
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some((v) =>
      hasOsiAbsolutePathToken(v),
    );
  }
  return false;
}

export type OsiCalibration =
  | {
      status: 'measured' | 'bound';
      umPerPx: number;
      renderedWidthPx?: number;
      renderedHeightPx?: number;
      umPerExportedPx?: number;
    }
  | {
      status: 'refused';
      umPerPx: null;
      renderedWidthPx?: number;
      renderedHeightPx?: number;
    };

export interface OsiStyleContract {
  paletteId: string;
  fontFloorPt: number;
  journalPreset?: string;
}

export interface OsiHandoffV2Provenance {
  sourceSha256: string;
  rawInputSha256s: string[];
  reproScriptSha256?: string;
  runId?: string;
  designRef?: string;
}

export interface OsiHandoffV2Envelope {
  schemaVersion: 'osi-handoff-v2';
  handoffId: string;
  fromApp: string;
  toApp: string;
  payloadContract: OsiHandoffV2PayloadContract;
  mimeType: string;
  label: string;
  artifactId: string;
  fileName: string;
  sizeBytes: number;
  rawSha256: string;
  cleanSha256?: string;
  calibration?: OsiCalibration;
  styleContract?: OsiStyleContract;
  provenance: OsiHandoffV2Provenance;
  createdAtIso: string;
  consumedAtIso?: string;
}

const ALLOWED_ENVELOPE_KEYS = new Set([
  'schemaVersion',
  'handoffId',
  'fromApp',
  'toApp',
  'payloadContract',
  'mimeType',
  'label',
  'artifactId',
  'fileName',
  'sizeBytes',
  'rawSha256',
  'cleanSha256',
  'calibration',
  'styleContract',
  'provenance',
  'createdAtIso',
  'consumedAtIso',
]);

const ALLOWED_PROVENANCE_KEYS = new Set([
  'sourceSha256',
  'rawInputSha256s',
  'reproScriptSha256',
  'runId',
  'designRef',
]);

const ALLOWED_CALIBRATION_KEYS = new Set([
  'status',
  'umPerPx',
  'renderedWidthPx',
  'renderedHeightPx',
  'umPerExportedPx',
]);

const ALLOWED_STYLE_KEYS = new Set(['paletteId', 'fontFloorPt', 'journalPreset']);

function assertClosedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  context: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new OsiHandoffError(
        'HANDOFF_INVALID_ENVELOPE',
        `Unexpected property "${key}" in ${context} (closed schema additionalProperties: false)`,
      );
    }
  }
}

function assertValidIsoDateTime(val: unknown, field: string): string {
  if (typeof val !== 'string' || !ISO_DATETIME_RE.test(val) || Number.isNaN(Date.parse(val))) {
    throw new OsiHandoffError(
      'HANDOFF_INVALID_ENVELOPE',
      `${field} must be a valid RFC 3339 / ISO-8601 date-time string, got "${String(val)}"`,
    );
  }
  return val;
}

function assertLowerSha256(val: unknown, field: string): string {
  if (typeof val !== 'string' || !SHA256_LOWER_RE.test(val)) {
    throw new OsiHandoffError(
      'HANDOFF_INVALID_DIGEST',
      `${field} must be a 64-character lowercase hexadecimal SHA-256 digest`,
    );
  }
  return val;
}

function normalizeInputSha256(val: string, field: string): string {
  const trimmed = typeof val === 'string' ? val.trim() : '';
  if (!SHA256_ANY_HEX_RE.test(trimmed)) {
    throw new OsiHandoffError(
      'HANDOFF_INVALID_DIGEST',
      `${field} must be a valid 64-character hexadecimal SHA-256 digest, got "${String(val)}"`,
    );
  }
  return trimmed.toLowerCase();
}

/**
 * Validate a candidate `osi-handoff-v2` envelope against `OpenScienceInfra/schemas/handoff.v2.schema.json`
 * and `osi-core` `check_v2` / `checked_payload` rules.
 */
export function validateOsiHandoffV2Envelope(
  candidate: unknown,
  payloadBytes?: Uint8Array,
): OsiHandoffV2Envelope {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new OsiHandoffError('HANDOFF_INVALID_ENVELOPE', 'Envelope must be a JSON object');
  }
  const env = candidate as Record<string, unknown>;
  assertClosedKeys(env, ALLOWED_ENVELOPE_KEYS, 'osi-handoff-v2 envelope');

  if (env.schemaVersion !== OSI_HANDOFF_V2_SCHEMA) {
    throw new OsiHandoffError(
      'HANDOFF_INVALID_ENVELOPE',
      `schemaVersion must be "${OSI_HANDOFF_V2_SCHEMA}"`,
    );
  }
  if (typeof env.handoffId !== 'string' || !UUID_ANY_LOWER_RE.test(env.handoffId)) {
    throw new OsiHandoffError(
      'HANDOFF_INVALID_ENVELOPE',
      `handoffId must be a lowercase canonical UUID, got "${String(env.handoffId)}"`,
    );
  }
  if (typeof env.fromApp !== 'string' || !APP_SLUG_RE.test(env.fromApp)) {
    throw new OsiHandoffError(
      'HANDOFF_INVALID_ENVELOPE',
      `fromApp must match ^[a-z0-9][a-z0-9-]{0,63}$, got "${String(env.fromApp)}"`,
    );
  }
  if (typeof env.toApp !== 'string' || !APP_SLUG_RE.test(env.toApp)) {
    throw new OsiHandoffError(
      'HANDOFF_INVALID_ENVELOPE',
      `toApp must match ^[a-z0-9][a-z0-9-]{0,63}$, got "${String(env.toApp)}"`,
    );
  }
  if (
    typeof env.payloadContract !== 'string' ||
    !(OSI_HANDOFF_V2_PAYLOAD_CONTRACTS as readonly string[]).includes(env.payloadContract)
  ) {
    throw new OsiHandoffError(
      'HANDOFF_INVALID_ENVELOPE',
      `Unsupported payloadContract "${String(env.payloadContract)}"`,
    );
  }
  if (typeof env.mimeType !== 'string' || !MIME_TYPE_RE.test(env.mimeType)) {
    throw new OsiHandoffError(
      'HANDOFF_INVALID_ENVELOPE',
      `Invalid RFC 2045 mimeType "${String(env.mimeType)}"`,
    );
  }
  if (
    typeof env.label !== 'string' ||
    env.label.length > 512 ||
    CONTROL_CHAR_RE.test(env.label) ||
    hasLoneSurrogate(env.label) ||
    env.label.normalize('NFC') !== env.label
  ) {
    throw new OsiHandoffError(
      'HANDOFF_INVALID_ENVELOPE',
      'label must be NFC-normalized, <= 512 chars, and free of control characters',
    );
  }
  if (typeof env.artifactId !== 'string' || !UUID_V7_LOWER_RE.test(env.artifactId)) {
    throw new OsiHandoffError(
      'HANDOFF_INVALID_ENVELOPE',
      `artifactId must be a lowercase UUIDv7, got "${String(env.artifactId)}"`,
    );
  }
  if (
    typeof env.fileName !== 'string' ||
    env.fileName.length === 0 ||
    env.fileName.length > 255 ||
    !FILE_NAME_RE.test(env.fileName) ||
    CONTROL_CHAR_RE.test(env.fileName) ||
    env.fileName === '.' ||
    env.fileName === '..' ||
    env.fileName.toLowerCase() === 'envelope.json' ||
    env.fileName.toLowerCase() === 'handoff.json'
  ) {
    throw new OsiHandoffError(
      'HANDOFF_UNSAFE_PATH',
      `Invalid or reserved handoff fileName "${String(env.fileName)}"`,
    );
  }

  if (hasOsiAbsolutePathToken(env)) {
    throw new OsiHandoffError(
      'HANDOFF_UNSAFE_PATH',
      'Envelope contains a filesystem path, backslash, or standalone "/" token disallowed by osi-core',
    );
  }

  if (
    typeof env.sizeBytes !== 'number' ||
    !Number.isSafeInteger(env.sizeBytes) ||
    env.sizeBytes < 0 ||
    env.sizeBytes > MAX_OSI_HANDOFF_BYTES
  ) {
    throw new OsiHandoffError(
      'HANDOFF_INVALID_ENVELOPE',
      `sizeBytes must be an integer in [0, ${MAX_OSI_HANDOFF_BYTES}]`,
    );
  }
  assertLowerSha256(env.rawSha256, 'rawSha256');
  assertValidIsoDateTime(env.createdAtIso, 'createdAtIso');
  if (env.consumedAtIso !== undefined) {
    assertValidIsoDateTime(env.consumedAtIso, 'consumedAtIso');
  }

  const isSvgContract = env.payloadContract.startsWith('osi.panel.svg');
  const isPngContract = env.payloadContract === 'osi.panel.png/1';
  const baseMime = env.mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (
    isSvgContract !== (baseMime === 'image/svg+xml') ||
    (!isSvgContract && env.fileName.toLowerCase().endsWith('.svg'))
  ) {
    throw new OsiHandoffError(
      'HANDOFF_INVALID_ENVELOPE',
      'SVG payloadContract, image/svg+xml mimeType, and .svg fileName must match consistently',
    );
  }
  if (isPngContract && baseMime !== 'image/png') {
    throw new OsiHandoffError(
      'HANDOFF_INVALID_ENVELOPE',
      'PNG payloadContract "osi.panel.png/1" requires mimeType "image/png"',
    );
  }
  if (isSvgContract) {
    assertLowerSha256(env.cleanSha256, 'cleanSha256');
  } else if (env.cleanSha256 !== undefined) {
    assertLowerSha256(env.cleanSha256, 'cleanSha256');
    if (env.cleanSha256 !== env.rawSha256) {
      throw new OsiHandoffError(
        'HANDOFF_PAYLOAD_MISMATCH',
        'cleanSha256 on non-SVG handoffs must equal rawSha256 when present',
      );
    }
  }

  if (!env.provenance || typeof env.provenance !== 'object' || Array.isArray(env.provenance)) {
    throw new OsiHandoffError('HANDOFF_INVALID_ENVELOPE', 'provenance must be an object');
  }
  const prov = env.provenance as Record<string, unknown>;
  assertClosedKeys(prov, ALLOWED_PROVENANCE_KEYS, 'provenance');
  assertLowerSha256(prov.sourceSha256, 'provenance.sourceSha256');
  if (!Array.isArray(prov.rawInputSha256s)) {
    throw new OsiHandoffError(
      'HANDOFF_INVALID_ENVELOPE',
      'provenance.rawInputSha256s must be an array of SHA-256 digests',
    );
  }
  for (let i = 0; i < prov.rawInputSha256s.length; i++) {
    assertLowerSha256(prov.rawInputSha256s[i], `provenance.rawInputSha256s[${i}]`);
  }
  if (prov.reproScriptSha256 !== undefined) {
    assertLowerSha256(prov.reproScriptSha256, 'provenance.reproScriptSha256');
  }
  if (prov.runId !== undefined && (typeof prov.runId !== 'string' || prov.runId.length === 0)) {
    throw new OsiHandoffError('HANDOFF_INVALID_ENVELOPE', 'provenance.runId must be non-empty');
  }
  if (
    prov.designRef !== undefined &&
    (typeof prov.designRef !== 'string' || prov.designRef.length === 0)
  ) {
    throw new OsiHandoffError(
      'HANDOFF_INVALID_ENVELOPE',
      'provenance.designRef must be non-empty',
    );
  }

  if (env.calibration !== undefined) {
    if (!env.calibration || typeof env.calibration !== 'object' || Array.isArray(env.calibration)) {
      throw new OsiHandoffError('HANDOFF_INVALID_ENVELOPE', 'calibration must be an object');
    }
    const cal = env.calibration as Record<string, unknown>;
    assertClosedKeys(cal, ALLOWED_CALIBRATION_KEYS, 'calibration');
    if (cal.status !== 'measured' && cal.status !== 'bound' && cal.status !== 'refused') {
      throw new OsiHandoffError('HANDOFF_INVALID_ENVELOPE', 'Invalid calibration.status');
    }
    if (cal.status === 'refused') {
      if (cal.umPerPx !== null) {
        throw new OsiHandoffError(
          'HANDOFF_INVALID_ENVELOPE',
          'calibration.umPerPx must be null when status is "refused"',
        );
      }
    } else if (typeof cal.umPerPx !== 'number' || !Number.isFinite(cal.umPerPx) || cal.umPerPx <= 0) {
      throw new OsiHandoffError(
        'HANDOFF_INVALID_ENVELOPE',
        'calibration.umPerPx must be a finite positive number when status is measured or bound',
      );
    }
    for (const dimField of ['renderedWidthPx', 'renderedHeightPx'] as const) {
      if (cal[dimField] !== undefined) {
        if (
          typeof cal[dimField] !== 'number' ||
          !Number.isSafeInteger(cal[dimField]) ||
          (cal[dimField] as number) < 1
        ) {
          throw new OsiHandoffError(
            'HANDOFF_INVALID_ENVELOPE',
            `calibration.${dimField} must be a positive integer`,
          );
        }
      }
    }
    if (cal.umPerExportedPx !== undefined) {
      if (
        typeof cal.umPerExportedPx !== 'number' ||
        !Number.isFinite(cal.umPerExportedPx) ||
        cal.umPerExportedPx <= 0
      ) {
        throw new OsiHandoffError(
          'HANDOFF_INVALID_ENVELOPE',
          'calibration.umPerExportedPx must be a finite positive number',
        );
      }
    }
  }

  if (env.styleContract !== undefined) {
    if (
      !env.styleContract ||
      typeof env.styleContract !== 'object' ||
      Array.isArray(env.styleContract)
    ) {
      throw new OsiHandoffError('HANDOFF_INVALID_ENVELOPE', 'styleContract must be an object');
    }
    const style = env.styleContract as Record<string, unknown>;
    assertClosedKeys(style, ALLOWED_STYLE_KEYS, 'styleContract');
    if (typeof style.paletteId !== 'string' || style.paletteId.length === 0) {
      throw new OsiHandoffError('HANDOFF_INVALID_ENVELOPE', 'styleContract.paletteId is required');
    }
    if (
      typeof style.fontFloorPt !== 'number' ||
      !Number.isFinite(style.fontFloorPt) ||
      style.fontFloorPt < 7
    ) {
      throw new OsiHandoffError(
        'HANDOFF_INVALID_ENVELOPE',
        'styleContract.fontFloorPt must be a finite number >= 7',
      );
    }
    if (
      style.journalPreset !== undefined &&
      (typeof style.journalPreset !== 'string' || style.journalPreset.length === 0)
    ) {
      throw new OsiHandoffError(
        'HANDOFF_INVALID_ENVELOPE',
        'styleContract.journalPreset must be non-empty when present',
      );
    }
  }

  // Ensure full RFC 8785 canonical serializability
  rfc8785CanonicalJson(env);

  if (payloadBytes !== undefined) {
    if (payloadBytes.byteLength !== env.sizeBytes) {
      throw new OsiHandoffError(
        'HANDOFF_PAYLOAD_MISMATCH',
        `Envelope sizeBytes (${env.sizeBytes}) does not match payload byte length (${payloadBytes.byteLength})`,
      );
    }
    const actualSha = sha256Hex(payloadBytes);
    if (actualSha !== env.rawSha256) {
      throw new OsiHandoffError(
        'HANDOFF_PAYLOAD_MISMATCH',
        `Envelope rawSha256 (${env.rawSha256}) does not match payload SHA-256 (${actualSha})`,
      );
    }
  }

  return env as unknown as OsiHandoffV2Envelope;
}

export type OsiDesignV1Role =
  | 'test'
  | 'control_baseline'
  | 'control_treatment'
  | 'fmo'
  | 'unstained'
  | 'qc_anchor'
  | 'excluded';

export type OsiDesignV1Source = 'user_confirmed' | 'inferred_from_filename';
export type OsiDesignV1Relation = 'nested' | 'crossed';

export interface OsiDesignV1Sample {
  sampleId: string;
  unitId: string;
  condition: string;
  role: OsiDesignV1Role;
  batch?: string;
  cage?: string;
  timepoint?: string;
  technicalRepOf?: string | null;
  exclusionReason?: string;
}

export interface OsiDesignV1Document {
  schemaVersion: 'design.v1';
  experimentalUnit: string;
  unitVsCondition: OsiDesignV1Relation;
  source: OsiDesignV1Source;
  samples: OsiDesignV1Sample[];
}

export interface OsiPopulationChannelSummary {
  mean: number | null;
  gMFI: number | null;
  median: number | null;
  sd: number | null;
  rSD: number | null;
  cv: number | null;
  rCV: number | null;
}

export interface OsiPopulationTableRow {
  /** Design-safe unique sample identifier (matches design.v1 ^[A-Za-z][A-Za-z0-9_-]{0,63}$). */
  sampleId: string;
  /** Original FlowCyto sample key / filename (e.g. "Healthy_Donor1.fcs"). */
  rawSampleId: string;
  /** Human-readable sample display label. */
  sampleName: string;
  /** Biological experimental unit / donor / animal identifier (matches design.v1). */
  unitId: string;
  /** Experimental condition / group label. */
  condition: string;
  /** Standardized OSI biological / control role. */
  role: OsiDesignV1Role;
  batch: string | null;
  timepoint: string | null;
  well: string | null;
  technicalRepOf: string | null;
  qcPassed: boolean | null;
  gateId: string;
  gateName: string;
  parentId: string | null;
  count: number;
  parentCount: number;
  totalCount: number;
  pctParent: number | null;
  pctTotal: number | null;
  estimable: boolean;
  maskDigest: string | null;
  channels: Record<string, OsiPopulationChannelSummary>;
}

export interface OsiTableColumnSpec {
  name: string;
  type: 'string' | 'integer' | 'number' | 'boolean';
  unit?: string;
  nullable?: boolean;
}

export interface OsiSigCurveColumnTable {
  id: string;
  title: string;
  yTitle: string;
  yUnits?: string;
  kind: 'column';
  rowTitles: string[];
  columns: Array<{
    id: string;
    name: string;
    values: Array<number | null>;
  }>;
}

export interface OsiTableV1Document {
  schemaVersion: 'osi.table/1';
  sourceApp: 'flowcyto';
  studyTitle: string;
  experimentalUnit: string;
  biologicalUnitCount: number;
  sampleCount: number;
  pseudoreplicationWarning: string | null;
  qcFilterApplied: boolean;
  compensationQc: {
    applied: boolean;
    conditionNumber: number | null;
    qcStatus: CompensationQcStatus | null;
    warnings: string[];
  };
  design: OsiDesignV1Document;
  columns: OsiTableColumnSpec[];
  rows: OsiPopulationTableRow[];
  sigcurveTables: OsiSigCurveColumnTable[];
}

export interface OsiPopulationSampleInput {
  sampleId: string;
  sampleName?: string;
  dataset?: FcsDataset;
  rawDataset?: FcsDataset;
  rawFileBytes?: Uint8Array;
  rawSha256?: string;
  stats?: readonly PopulationStats[];
  unitId?: string;
  condition?: string;
  role?: string;
  batch?: string;
  cage?: string;
  timepoint?: string;
  well?: string;
  qcPassed?: boolean;
  exclusionReason?: string;
  rootMask?: Uint8Array | null;
}

export interface BuildOsiPopulationSummaryOptions {
  samples: readonly OsiPopulationSampleInput[];
  gates?: readonly GateNode[];
  channels?: readonly string[];
  transforms?: Record<string, TransformSpec>;
  sampleMetadata?: readonly SampleMetadataRow[];
  studyTitle?: string;
  experimentalUnit?: string;
  designSource?: OsiDesignV1Source;
  qcFilterApplied?: boolean;
  includeRoot?: boolean;
  metricChannel?: string;
  compensation?: CompensationMatrix;
  /** Explicit flag when samples were pre-compensated (e.g. FLOWCYTO_COMPENSATED=true) without a workspace matrix object. */
  compensationApplied?: boolean;
}

export interface BuiltOsiPopulationSummary {
  table: OsiTableV1Document;
  csv: string;
  computedInputSha256s: string[];
}

function finiteRoundedOrNull(val: number | null | undefined, digits?: number): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  const normalized = Object.is(val, -0) ? 0 : val;
  if (digits === undefined) return normalized;
  const rounded = Number(normalized.toFixed(digits));
  return Object.is(rounded, -0) ? 0 : rounded;
}

function sanitizeDesignIdentifier(
  raw: string,
  fallbackPrefix: string,
  usedUnique?: Set<string>,
): string {
  const strippedExt = raw.trim().replace(/\.(fcs|lmd|acs)$/i, '');
  let cleaned = strippedExt
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[-_]+|[-_]+$/g, '');
  if (cleaned.length === 0) {
    cleaned = fallbackPrefix;
  } else if (!/^[A-Za-z]/.test(cleaned)) {
    cleaned = `${fallbackPrefix}_${cleaned}`;
  }
  if (cleaned.length > 64) {
    cleaned = cleaned.slice(0, 64).replace(/[-_]+$/g, '') || fallbackPrefix;
  }
  if (!usedUnique) return cleaned;
  if (!usedUnique.has(cleaned)) {
    usedUnique.add(cleaned);
    return cleaned;
  }
  let suffix = 2;
  while (true) {
    const tail = `_${suffix}`;
    const base = cleaned.slice(0, Math.max(1, 64 - tail.length));
    const candidate = `${base}${tail}`;
    if (!usedUnique.has(candidate)) {
      usedUnique.add(candidate);
      return candidate;
    }
    suffix++;
  }
}

function stableColumnSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

function normalizeOsiRole(rawRole: string | undefined, dataset?: FcsDataset): OsiDesignV1Role {
  const r = rawRole?.trim().toLowerCase();
  if (
    r === 'test' ||
    r === 'control_baseline' ||
    r === 'control_treatment' ||
    r === 'fmo' ||
    r === 'unstained' ||
    r === 'qc_anchor' ||
    r === 'excluded'
  ) {
    return r;
  }
  if (r === 'single_stain' || r === 'control') return 'qc_anchor';
  if (r === 'sample') return 'test';
  if (dataset) {
    const inferred = classifySampleRole(dataset);
    if (inferred === 'unstained') return 'unstained';
    if (inferred === 'fmo') return 'fmo';
    if (inferred === 'single_stain') return 'qc_anchor';
  }
  return 'test';
}

function isPrimaryBiologicalRole(role: OsiDesignV1Role): boolean {
  return role === 'test' || role === 'control_baseline' || role === 'control_treatment';
}

/**
 * Conservatively infer condition and biological donor/unit from sample names
 * ONLY when >= 2 distinct conditions appear cleanly; never fabricates arbitrary splits.
 */
function inferBiologicalDesignFromNames(
  sampleNames: readonly string[],
): Array<{ condition: string; donor?: string }> | undefined {
  if (sampleNames.length < 2) return undefined;
  const parsed: Array<{ condition: string; donor?: string }> = [];
  const conditions = new Set<string>();

  for (const sampleName of sampleNames) {
    const clean = sampleName.replace(/\.(fcs|lmd)$/i, '').trim();
    const donorMatch =
      /(?:^|[\s_.-])((?:donor|patient|subject|mouse|animal)[\s-]*[a-z0-9]+|d\d+)(?=$|[\s_.-])/i.exec(
        clean,
      );
    const repMatch = /(?:[\s_-]+(?:rep|r)?(\d+))$/i.exec(clean);
    let condition = clean;
    let donor: string | undefined;

    if (donorMatch) {
      donor = donorMatch[1].replace(/\s+/g, '_').trim();
      const matchStart = donorMatch.index;
      const matchEnd = matchStart + donorMatch[0].length;
      const before = clean.slice(0, matchStart).replace(/[\s_.-]+$/g, '');
      const after = clean.slice(matchEnd).replace(/^[\s_.-]+/g, '');
      condition = [before, after].filter((s) => s.length > 0).join(' ').replace(/\s+/g, ' ');
    } else if (repMatch && clean.length > repMatch[0].length) {
      condition = clean.slice(0, clean.length - repMatch[0].length).trim();
    }

    if (!condition) condition = clean || 'Unassigned';
    conditions.add(condition);
    parsed.push({ condition, ...(donor ? { donor } : {}) });
  }

  if (
    conditions.size < 2 ||
    (conditions.size === sampleNames.length && !parsed.some((p) => Boolean(p.donor)))
  ) {
    return undefined;
  }
  return parsed;
}

function formatCsvCellSafe(val: string | number | boolean | null | undefined): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'number') {
    return Number.isFinite(val) ? String(Object.is(val, -0) ? 0 : val) : '';
  }
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  let s = String(val);
  if (CSV_FORMULA_PREFIX_RE.test(s)) {
    s = `'${s}`;
  }
  if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return `"${s.replaceAll('"', '""')}"`;
  }
  return s;
}

function renderOsiPopulationTableCsv(
  rows: readonly OsiPopulationTableRow[],
  orderedChannels: readonly string[],
): string {
  const header = [
    'sample_id',
    'raw_sample_id',
    'unit_id',
    'sample_name',
    'condition',
    'role',
    'batch',
    'timepoint',
    'well',
    'technical_rep_of',
    'qc_passed',
    'gate_id',
    'population',
    'parent_id',
    'count',
    'parent_count',
    'total_count',
    'pct_parent',
    'pct_total',
    'estimable',
    'mask_digest',
    ...orderedChannels.flatMap((c) => [
      `${c}_mean`,
      `${c}_gmfi`,
      `${c}_median`,
      `${c}_rsd`,
      `${c}_rcv`,
    ]),
  ];
  const lines = [header.map(formatCsvCellSafe).join(',')];
  for (const row of rows) {
    const cells: Array<string | number | boolean | null> = [
      row.sampleId,
      row.rawSampleId,
      row.unitId,
      row.sampleName,
      row.condition,
      row.role,
      row.batch,
      row.timepoint,
      row.well,
      row.technicalRepOf,
      row.qcPassed,
      row.gateId,
      row.gateName,
      row.parentId ?? 'root',
      row.count,
      row.parentCount,
      row.totalCount,
      row.pctParent,
      row.pctTotal,
      row.estimable,
      row.maskDigest,
    ];
    for (const ch of orderedChannels) {
      const cs = row.channels[ch];
      if (cs) {
        cells.push(cs.mean, cs.gMFI, cs.median, cs.rSD, cs.rCV);
      } else {
        cells.push(null, null, null, null, null);
      }
    }
    lines.push(cells.map(formatCsvCellSafe).join(','));
  }
  return lines.join('\n') + '\n';
}

/**
 * Build a validated `osi.table/1` gated-population summary table (both JSON document and RFC 4180 CSV)
 * with biological unit IDs, `design.v1` replicate tracking, and SigCurve-ready column tables.
 */
export function buildOsiPopulationSummaryTable(
  options: BuildOsiPopulationSummaryOptions,
): BuiltOsiPopulationSummary {
  if (!Array.isArray(options.samples) || options.samples.length === 0) {
    throw new OsiHandoffError(
      'HANDOFF_EMPTY_TABLE',
      'buildOsiPopulationSummaryTable requires at least one sample',
    );
  }

  const experimentalUnitRaw = options.experimentalUnit?.trim() || 'biological_sample';
  const experimentalUnit = sanitizeDesignIdentifier(experimentalUnitRaw, 'unit');
  if (!DESIGN_ID_RE.test(experimentalUnit)) {
    throw new OsiHandoffError(
      'HANDOFF_INVALID_ENVELOPE',
      `Invalid experimentalUnit "${experimentalUnitRaw}"`,
    );
  }

  const metaByKey = new Map<string, SampleMetadataRow>();
  for (const m of options.sampleMetadata ?? []) {
    if (m.sampleId) metaByKey.set(m.sampleId, m);
    if (m.sampleName) metaByKey.set(m.sampleName, m);
  }

  const sampleNames = options.samples.map(
    (s) => s.sampleName?.trim() || s.dataset?.sampleName?.trim() || s.sampleId,
  );
  const hasExplicitSampleDesign = options.samples.some((s) => {
    const meta = metaByKey.get(s.sampleId) ?? (s.sampleName ? metaByKey.get(s.sampleName) : undefined);
    return Boolean(s.condition?.trim() || s.unitId?.trim() || meta?.condition?.trim() || meta?.donor?.trim());
  });
  const inferred = inferBiologicalDesignFromNames(sampleNames);
  const designSource: OsiDesignV1Source =
    options.designSource ?? (hasExplicitSampleDesign ? 'user_confirmed' : 'inferred_from_filename');

  const usedDesignSampleIds = new Set<string>();
  const unitIdByRawUnit = new Map<string, string>();
  const usedUnitIds = new Set<string>();
  const resolveUnitId = (rawUnit: string): string => {
    const key = rawUnit.trim();
    const existing = unitIdByRawUnit.get(key);
    if (existing) return existing;
    const sanitized = sanitizeDesignIdentifier(key, 'u', usedUnitIds);
    unitIdByRawUnit.set(key, sanitized);
    return sanitized;
  };

  const perSampleComputed: Array<{
    designSample: OsiDesignV1Sample;
    rawSampleId: string;
    sampleName: string;
    well: string | null;
    qcPassed: boolean | null;
    stats: readonly PopulationStats[];
  }> = [];
  const computedInputSha256s: string[] = [];

  for (let idx = 0; idx < options.samples.length; idx++) {
    const entry = options.samples[idx];
    const sampleName = sampleNames[idx];
    const meta =
      metaByKey.get(entry.sampleId) ??
      metaByKey.get(sampleName);
    const inf = inferred?.[idx];

    const stats =
      entry.stats ??
      (entry.dataset
        ? computePopulationStats(entry.dataset, options.gates ?? [], {
            channels: options.channels ? [...options.channels] : undefined,
            transforms: options.transforms,
            rootMask: entry.rootMask ?? null,
            includeRoot: options.includeRoot ?? false,
          })
        : undefined);

    if (!stats) {
      throw new OsiHandoffError(
        'HANDOFF_EMPTY_TABLE',
        `Sample "${entry.sampleId}" must provide either precomputed stats or a dataset`,
      );
    }

    if (entry.rawSha256) {
      computedInputSha256s.push(normalizeInputSha256(entry.rawSha256, `samples[${idx}].rawSha256`));
    } else if (entry.rawFileBytes) {
      computedInputSha256s.push(sha256Hex(entry.rawFileBytes));
    } else if (entry.rawDataset ?? entry.dataset) {
      computedInputSha256s.push(computeDatasetFingerprint((entry.rawDataset ?? entry.dataset)!));
    }

    const designSampleId = sanitizeDesignIdentifier(entry.sampleId || sampleName, 's', usedDesignSampleIds);
    const rawCondition = hasExplicitSampleDesign
      ? entry.condition?.trim() || meta?.condition?.trim() || 'Unassigned'
      : inf?.condition?.trim() || 'Unassigned';
    const rawUnit =
      entry.unitId?.trim() ||
      meta?.donor?.trim() ||
      (!hasExplicitSampleDesign ? inf?.donor?.trim() : undefined) ||
      designSampleId;
    const unitId = resolveUnitId(rawUnit);
    const role = normalizeOsiRole(entry.role, entry.dataset);
    const batch = entry.batch?.trim() || meta?.batch?.trim() || undefined;
    const cage = entry.cage?.trim() || undefined;
    const timepoint = entry.timepoint?.trim() || meta?.timepoint?.trim() || undefined;
    const well = entry.well?.trim() || meta?.well?.trim() || null;
    const exclusionReason = entry.exclusionReason?.trim() || undefined;

    perSampleComputed.push({
      designSample: {
        sampleId: designSampleId,
        unitId,
        condition: rawCondition,
        role,
        ...(batch ? { batch } : {}),
        ...(cage ? { cage } : {}),
        ...(timepoint ? { timepoint } : {}),
        ...(exclusionReason ? { exclusionReason } : {}),
      },
      rawSampleId: entry.sampleId,
      sampleName,
      well,
      qcPassed: entry.qcPassed ?? null,
      stats,
    });
  }

  // Link technical replicates sharing (unitId, condition) among primary samples & detect crossed vs nested
  const primaryParentByUnitCond = new Map<string, string>();
  const conditionsByUnit = new Map<string, Set<string>>();
  let techRepCount = 0;

  for (const item of perSampleComputed) {
    const ds = item.designSample;
    if (!isPrimaryBiologicalRole(ds.role)) continue;
    let condSet = conditionsByUnit.get(ds.unitId);
    if (!condSet) {
      condSet = new Set<string>();
      conditionsByUnit.set(ds.unitId, condSet);
    }
    condSet.add(ds.condition);

    const ucKey = `${ds.unitId}\u0000${ds.condition}`;
    const primaryId = primaryParentByUnitCond.get(ucKey);
    if (primaryId === undefined) {
      primaryParentByUnitCond.set(ucKey, ds.sampleId);
    } else {
      ds.technicalRepOf = primaryId;
      techRepCount++;
    }
  }

  let isCrossed = false;
  for (const condSet of conditionsByUnit.values()) {
    if (condSet.size > 1) {
      isCrossed = true;
      break;
    }
  }

  const biologicalUnitCount = conditionsByUnit.size;
  const primaryTubeCount = perSampleComputed.filter((s) =>
    isPrimaryBiologicalRole(s.designSample.role),
  ).length;
  const pseudoreplicationWarning =
    techRepCount > 0
      ? `${techRepCount} technical replicate tube(s) share (unitId, condition) with a primary sample (${primaryTubeCount} tubes across ${biologicalUnitCount} independent biological unit(s)); aggregate by unitId before hypothesis testing.`
      : null;

  const channelSet = new Set<string>();
  const orderedChannels: string[] = [];
  const gateOrder: Array<{ gateId: string; gateName: string }> = [];
  const seenGates = new Set<string>();

  for (const item of perSampleComputed) {
    for (const st of item.stats) {
      if (!seenGates.has(st.gateId)) {
        seenGates.add(st.gateId);
        gateOrder.push({ gateId: st.gateId, gateName: st.gateName });
      }
      for (const chName of Object.keys(st.channels)) {
        if (!channelSet.has(chName)) {
          channelSet.add(chName);
          orderedChannels.push(chName);
        }
      }
    }
  }

  if (gateOrder.length === 0) {
    throw new OsiHandoffError(
      'HANDOFF_EMPTY_TABLE',
      'No gated populations available to export in osi.table/1 summary; add or evaluate at least one gate first',
    );
  }

  const rows: OsiPopulationTableRow[] = [];
  for (const item of perSampleComputed) {
    const ds = item.designSample;
    for (const st of item.stats) {
      const estimable = Boolean(st.estimable) && st.parentCount > 0;
      const pctParent = estimable ? finiteRoundedOrNull(st.pctParent, 4) : null;
      const pctTotal = st.totalCount > 0 ? finiteRoundedOrNull(st.pctTotal, 4) : null;
      const channelSummaries: Record<string, OsiPopulationChannelSummary> = Object.create(null);
      for (const [chName, cs] of Object.entries(st.channels)) {
        if (!cs) continue;
        const hasEvents = st.count > 0;
        channelSummaries[chName] = {
          mean: hasEvents ? finiteRoundedOrNull(cs.mean, 4) : null,
          gMFI: hasEvents ? finiteRoundedOrNull(cs.gMFI, 4) : null,
          median: hasEvents ? finiteRoundedOrNull(cs.median, 4) : null,
          sd: hasEvents ? finiteRoundedOrNull(cs.sd, 4) : null,
          rSD: hasEvents ? finiteRoundedOrNull(cs.rSD, 4) : null,
          cv: hasEvents ? finiteRoundedOrNull(cs.cv, 4) : null,
          rCV: hasEvents ? finiteRoundedOrNull(cs.rCV, 4) : null,
        };
      }
      rows.push({
        sampleId: ds.sampleId,
        rawSampleId: item.rawSampleId,
        sampleName: item.sampleName,
        unitId: ds.unitId,
        condition: ds.condition,
        role: ds.role,
        batch: ds.batch ?? null,
        timepoint: ds.timepoint ?? null,
        well: item.well,
        technicalRepOf: ds.technicalRepOf ?? null,
        qcPassed: item.qcPassed,
        gateId: st.gateId,
        gateName: st.gateName,
        parentId: st.parentId ?? null,
        count: Math.max(0, Math.trunc(Number.isFinite(st.count) ? st.count : 0)),
        parentCount: Math.max(0, Math.trunc(Number.isFinite(st.parentCount) ? st.parentCount : 0)),
        totalCount: Math.max(0, Math.trunc(Number.isFinite(st.totalCount) ? st.totalCount : 0)),
        pctParent,
        pctTotal,
        estimable,
        maskDigest: typeof st.maskDigest === 'string' ? st.maskDigest : null,
        channels: channelSummaries,
      });
    }
  }

  // Build SigCurve-compatible column tables (% Parent + primary metricChannel MFI)
  const rowTitles = perSampleComputed.map((s) => s.sampleName);
  const gateNameCounts = new Map<string, number>();
  for (const g of gateOrder) {
    gateNameCounts.set(g.gateName, (gateNameCounts.get(g.gateName) ?? 0) + 1);
  }
  const sigcurveTables: OsiSigCurveColumnTable[] = [];
  const pctCols: OsiSigCurveColumnTable['columns'] = [];
  for (let gi = 0; gi < gateOrder.length; gi++) {
    const g = gateOrder[gi];
    const displayName =
      (gateNameCounts.get(g.gateName) ?? 0) > 1 ? `${g.gateName} (${g.gateId})` : g.gateName;
    const values = perSampleComputed.map((item) => {
      const st = item.stats.find((s) => s.gateId === g.gateId);
      if (!st || !st.estimable || st.parentCount <= 0) return null;
      return finiteRoundedOrNull(st.pctParent, 4);
    });
    if (values.some((v) => v !== null)) {
      pctCols.push({
        id: `pct-${stableColumnSlug(g.gateId) || gi + 1}`,
        name: displayName,
        values,
      });
    }
  }
  if (pctCols.length > 0) {
    sigcurveTables.push({
      id: 'fc-pct-parent',
      title: 'Populations - % Parent',
      yTitle: '% of Parent',
      yUnits: '%',
      kind: 'column',
      rowTitles,
      columns: pctCols,
    });
  }

  const chosenMetricChannel =
    options.metricChannel && channelSet.has(options.metricChannel)
      ? options.metricChannel
      : orderedChannels[0];
  if (chosenMetricChannel) {
    const mfiCols: OsiSigCurveColumnTable['columns'] = [];
    for (let gi = 0; gi < gateOrder.length; gi++) {
      const g = gateOrder[gi];
      const displayName =
        (gateNameCounts.get(g.gateName) ?? 0) > 1 ? `${g.gateName} (${g.gateId})` : g.gateName;
      const values = perSampleComputed.map((item) => {
        const st = item.stats.find((s) => s.gateId === g.gateId);
        if (!st || st.count <= 0) return null;
        return finiteRoundedOrNull(st.channels[chosenMetricChannel]?.median, 4);
      });
      if (values.some((v) => v !== null)) {
        mfiCols.push({
          id: `mfi-${stableColumnSlug(g.gateId) || gi + 1}`,
          name: displayName,
          values,
        });
      }
    }
    if (mfiCols.length > 0) {
      sigcurveTables.push({
        id: 'fc-median-mfi',
        title: `Populations - Median MFI (${chosenMetricChannel})`,
        yTitle: `Median MFI (${chosenMetricChannel})`,
        yUnits: 'RFU',
        kind: 'column',
        rowTitles,
        columns: mfiCols,
      });
    }
  }

  const columns: OsiTableColumnSpec[] = [
    { name: 'sample_id', type: 'string' },
    { name: 'raw_sample_id', type: 'string' },
    { name: 'unit_id', type: 'string' },
    { name: 'sample_name', type: 'string' },
    { name: 'condition', type: 'string' },
    { name: 'role', type: 'string' },
    { name: 'batch', type: 'string', nullable: true },
    { name: 'timepoint', type: 'string', nullable: true },
    { name: 'well', type: 'string', nullable: true },
    { name: 'technical_rep_of', type: 'string', nullable: true },
    { name: 'qc_passed', type: 'boolean', nullable: true },
    { name: 'gate_id', type: 'string' },
    { name: 'population', type: 'string' },
    { name: 'parent_id', type: 'string', nullable: true },
    { name: 'count', type: 'integer', unit: 'events' },
    { name: 'parent_count', type: 'integer', unit: 'events' },
    { name: 'total_count', type: 'integer', unit: 'events' },
    { name: 'pct_parent', type: 'number', unit: '%', nullable: true },
    { name: 'pct_total', type: 'number', unit: '%', nullable: true },
    { name: 'estimable', type: 'boolean' },
    { name: 'mask_digest', type: 'string', nullable: true },
    ...orderedChannels.flatMap((c): OsiTableColumnSpec[] => [
      { name: `${c}_mean`, type: 'number', unit: 'RFU', nullable: true },
      { name: `${c}_gmfi`, type: 'number', unit: 'RFU', nullable: true },
      { name: `${c}_median`, type: 'number', unit: 'RFU', nullable: true },
      { name: `${c}_rsd`, type: 'number', unit: 'RFU', nullable: true },
      { name: `${c}_rcv`, type: 'number', unit: '%', nullable: true },
    ]),
  ];

  const comp = options.compensation;
  const inferredPreComp =
    options.compensationApplied === true ||
    Boolean(comp);
  let compCond =
    comp && Number.isFinite(comp.conditionNumber)
      ? finiteRoundedOrNull(comp.conditionNumber, 4)
      : null;
  let compQcStatus: CompensationQcStatus | null = comp ? (comp.qcStatus ?? 'pass') : null;
  if (!comp && inferredPreComp) {
    for (const s of options.samples) {
      const kw = s.dataset?.keywords;
      if (!kw) continue;
      if (compCond === null && kw.FLOWCYTO_COMP_CONDITION_NUMBER) {
        const parsed = Number.parseFloat(kw.FLOWCYTO_COMP_CONDITION_NUMBER);
        if (Number.isFinite(parsed)) compCond = finiteRoundedOrNull(parsed, 4);
      }
      if (
        compQcStatus === null &&
        (kw.FLOWCYTO_COMP_QC_STATUS === 'pass' ||
          kw.FLOWCYTO_COMP_QC_STATUS === 'warn' ||
          kw.FLOWCYTO_COMP_QC_STATUS === 'fail')
      ) {
        compQcStatus = kw.FLOWCYTO_COMP_QC_STATUS;
      }
    }
    if (compQcStatus === null) compQcStatus = 'pass';
  }

  const table: OsiTableV1Document = {
    schemaVersion: OSI_TABLE_V1_CONTRACT,
    sourceApp: 'flowcyto',
    studyTitle: options.studyTitle?.trim() || 'FlowCyto Gated Population Summary',
    experimentalUnit,
    biologicalUnitCount,
    sampleCount: perSampleComputed.length,
    pseudoreplicationWarning,
    qcFilterApplied: Boolean(options.qcFilterApplied),
    compensationQc: {
      applied: inferredPreComp,
      conditionNumber: inferredPreComp ? compCond : null,
      qcStatus: inferredPreComp ? compQcStatus : null,
      warnings: inferredPreComp && comp?.qcWarnings ? [...comp.qcWarnings] : [],
    },
    design: {
      schemaVersion: OSI_DESIGN_V1_SCHEMA,
      experimentalUnit,
      unitVsCondition: isCrossed ? 'crossed' : 'nested',
      source: designSource,
      samples: perSampleComputed.map((s) => s.designSample),
    },
    columns,
    rows,
    sigcurveTables,
  };

  const csv = renderOsiPopulationTableCsv(rows, orderedChannels);
  return { table, csv, computedInputSha256s };
}

export interface BuildOsiHandoffV2EnvelopeOptions {
  fromApp?: string;
  toApp: string;
  payloadContract: OsiHandoffV2PayloadContract;
  mimeType: string;
  fileName: string;
  label: string;
  payload: Uint8Array | string;
  handoffId?: string;
  artifactId?: string;
  createdAtIso?: string;
  sourceSha256?: string;
  rawInputSha256s?: readonly string[] | Record<string, string>;
  reproScriptSha256?: string;
  runId?: string;
  designRef?: string;
  cleanSha256?: string;
  calibration?: OsiCalibration;
  styleContract?: OsiStyleContract;
  /** Optional deterministic seed for reproducible UUIDv4/UUIDv7 generation in tests. */
  deterministicSeed?: string;
}

export interface OsiHandoffV2Bundle<TPayload = unknown> {
  envelope: OsiHandoffV2Envelope;
  /** Exact RFC 8785 (JCS) canonical JSON string of `envelope` (accepted by `osi-core` `accept_handoff`). */
  envelopeCanonicalJson: string;
  /** SHA-256 hex digest of `envelopeCanonicalJson`. */
  envelopeSha256: string;
  /** Exact payload bytes (`payload/<fileName>`). */
  payloadBytes: Uint8Array;
  /** UTF-8 decoded payload text. */
  payloadText: string;
  /** Structured payload object (or string for CSV / SVG). */
  payload: TPayload;
}

function normalizeRawInputSha256List(
  rawInputSha256s: readonly string[] | Record<string, string> | undefined,
  fallbackList: readonly string[] = [],
): string[] {
  const sourceList: string[] = [];
  if (Array.isArray(rawInputSha256s)) {
    for (let i = 0; i < rawInputSha256s.length; i++) {
      sourceList.push(normalizeInputSha256(rawInputSha256s[i], `rawInputSha256s[${i}]`));
    }
  } else if (rawInputSha256s && typeof rawInputSha256s === 'object') {
    const keys = Object.keys(rawInputSha256s).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const k of keys) {
      sourceList.push(normalizeInputSha256((rawInputSha256s as Record<string, string>)[k], `rawInputSha256s["${k}"]`));
    }
  } else {
    for (let i = 0; i < fallbackList.length; i++) {
      sourceList.push(normalizeInputSha256(fallbackList[i], `computedInputSha256s[${i}]`));
    }
  }
  // Deduplicate while preserving deterministic order
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const digest of sourceList) {
    if (!seen.has(digest)) {
      seen.add(digest);
      deduped.push(digest);
    }
  }
  return deduped;
}

function isTextualOsiMimeOrContract(
  payloadContract: OsiHandoffV2PayloadContract,
  mimeType: string,
): boolean {
  if (payloadContract === 'osi.panel.png/1') return false;
  const base = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (base.startsWith('image/') && base !== 'image/svg+xml') return false;
  if (base === 'application/octet-stream') return false;
  return (
    base.startsWith('text/') ||
    base === 'application/json' ||
    base.endsWith('+json') ||
    base === 'application/xml' ||
    base.endsWith('+xml') ||
    payloadContract.startsWith('osi.panel.svg') ||
    payloadContract === 'osi.table/1' ||
    payloadContract === 'osi.plate/1' ||
    payloadContract === 'osi.roi/1' ||
    payloadContract === 'osi.design/1'
  );
}

/**
 * Build and validate a canonical `osi-handoff-v2` envelope and its RFC 8785 JCS manifest string.
 * Supports both textual (JSON/CSV/SVG) and binary (PNG `Uint8Array`) payloads cleanly.
 */
export function buildOsiHandoffV2Envelope(
  options: BuildOsiHandoffV2EnvelopeOptions,
): Omit<OsiHandoffV2Bundle<string>, 'payload'> {
  let payloadBytes: Uint8Array;
  let payloadText: string;
  if (typeof options.payload === 'string') {
    if (hasLoneSurrogate(options.payload)) {
      throw new OsiHandoffError(
        'HANDOFF_INVALID_ENVELOPE',
        'Textual handoff payload contains lone UTF-16 surrogate',
      );
    }
    payloadText = options.payload;
    payloadBytes = textEncoder.encode(options.payload);
  } else if (options.payload instanceof Uint8Array) {
    payloadBytes = options.payload;
    if (isTextualOsiMimeOrContract(options.payloadContract, options.mimeType)) {
      try {
        payloadText = new TextDecoder('utf-8', { fatal: true }).decode(payloadBytes);
      } catch {
        throw new OsiHandoffError(
          'HANDOFF_INVALID_ENVELOPE',
          `Invalid UTF-8 byte sequence in textual payload (${options.payloadContract})`,
        );
      }
    } else {
      // Binary payload (e.g. osi.panel.png/1): validate PNG magic signature when PNG contract/MIME
      const baseMime = options.mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
      if (options.payloadContract === 'osi.panel.png/1' || baseMime === 'image/png') {
        if (
          payloadBytes.byteLength < 8 ||
          payloadBytes[0] !== 0x89 ||
          payloadBytes[1] !== 0x50 ||
          payloadBytes[2] !== 0x4e ||
          payloadBytes[3] !== 0x47 ||
          payloadBytes[4] !== 0x0d ||
          payloadBytes[5] !== 0x0a ||
          payloadBytes[6] !== 0x1a ||
          payloadBytes[7] !== 0x0a
        ) {
          throw new OsiHandoffError(
            'HANDOFF_INVALID_ENVELOPE',
            'Binary PNG handoff payload must begin with valid 8-byte PNG signature',
          );
        }
      }
      payloadText = '';
    }
  } else {
    throw new OsiHandoffError(
      'HANDOFF_INVALID_ENVELOPE',
      'Handoff payload must be a string or Uint8Array',
    );
  }
  const rawSha256 = sha256Hex(payloadBytes);

  const createdAtIso = options.createdAtIso ?? new Date().toISOString();
  const parsedMs = Date.parse(createdAtIso);
  const nowMs = Number.isFinite(parsedMs) ? parsedMs : Date.now();

  const handoffId =
    options.handoffId ??
    generateOsiUuidV4(
      options.deterministicSeed !== undefined ? `${options.deterministicSeed}:${rawSha256}` : undefined,
    );
  const artifactId =
    options.artifactId ??
    generateOsiUuidV7(
      nowMs,
      options.deterministicSeed !== undefined ? `${options.deterministicSeed}:${rawSha256}` : undefined,
    );

  const rawInputList = normalizeRawInputSha256List(options.rawInputSha256s);
  const sourceSha256 = options.sourceSha256
    ? normalizeInputSha256(options.sourceSha256, 'sourceSha256')
    : rawInputList[0] ?? rawSha256;
  const reproScriptSha256 = options.reproScriptSha256
    ? normalizeInputSha256(options.reproScriptSha256, 'reproScriptSha256')
    : undefined;

  const label = options.label.normalize('NFC');
  const envelopeCandidate: OsiHandoffV2Envelope = {
    schemaVersion: OSI_HANDOFF_V2_SCHEMA,
    handoffId,
    fromApp: options.fromApp ?? 'flowcyto',
    toApp: options.toApp,
    payloadContract: options.payloadContract,
    mimeType: options.mimeType,
    label,
    artifactId,
    fileName: options.fileName,
    sizeBytes: payloadBytes.byteLength,
    rawSha256,
    ...(options.cleanSha256 !== undefined
      ? { cleanSha256: normalizeInputSha256(options.cleanSha256, 'cleanSha256') }
      : {}),
    ...(options.calibration !== undefined ? { calibration: options.calibration } : {}),
    styleContract: options.styleContract ?? { ...DEFAULT_OSI_STYLE_CONTRACT },
    provenance: {
      sourceSha256,
      rawInputSha256s: rawInputList,
      ...(reproScriptSha256 ? { reproScriptSha256 } : {}),
      ...(options.runId !== undefined ? { runId: options.runId } : {}),
      ...(options.designRef !== undefined ? { designRef: options.designRef } : {}),
    },
    createdAtIso,
  };

  const envelope = validateOsiHandoffV2Envelope(envelopeCandidate, payloadBytes);
  const envelopeCanonicalJson = rfc8785CanonicalJson(envelope);
  const envelopeSha256 = sha256Hex(envelopeCanonicalJson);

  return {
    envelope,
    envelopeCanonicalJson,
    envelopeSha256,
    payloadBytes,
    payloadText,
  };
}

export interface ExportOsiPopulationHandoffOptions extends BuildOsiPopulationSummaryOptions {
  /** Target consumer app slug (defaults to "sigcurve"). */
  toApp?: string;
  /** Source app slug (defaults to "flowcyto"). */
  fromApp?: string;
  /** Payload wire format inside `osi.table/1`: canonical JSON ("json", default) or tidy CSV ("csv"). */
  payloadFormat?: 'json' | 'csv';
  /** Explicit plain relative fileName (defaults to "gated-populations.osi-table.json" or "gated-populations.csv"). */
  fileName?: string;
  /** Explicit envelope label (defaults to sanitized studyTitle). */
  label?: string;
  handoffId?: string;
  artifactId?: string;
  createdAtIso?: string;
  sourceSha256?: string;
  rawInputSha256s?: readonly string[] | Record<string, string>;
  reproScriptSha256?: string;
  unmixing?: SpectralUnmixingModel;
  runId?: string;
  designRef?: string;
  styleContract?: OsiStyleContract;
  deterministicSeed?: string;
}

/**
 * High-level exporter producing a schema-validated `osi-handoff-v2` (`osi.table/1`) gated-population
 * summary table bundle ready for `SigCurve` and `OpenScienceInfra`.
 */
export function exportOsiPopulationHandoffV2(
  options: ExportOsiPopulationHandoffOptions,
): OsiHandoffV2Bundle<OsiTableV1Document | string> & {
  table: OsiTableV1Document;
  csv: string;
} {
  const { table, csv, computedInputSha256s } = buildOsiPopulationSummaryTable(options);
  const payloadFormat = options.payloadFormat ?? 'json';
  const payloadString = payloadFormat === 'csv' ? csv : rfc8785CanonicalJson(table);
  const mimeType = payloadFormat === 'csv' ? 'text/csv' : 'application/json';
  const defaultFileName =
    payloadFormat === 'csv' ? 'gated-populations.csv' : 'gated-populations.osi-table.json';

  const rawInputs = normalizeRawInputSha256List(options.rawInputSha256s, computedInputSha256s);
  const recipeSha256 =
    options.reproScriptSha256 ??
    (options.gates && options.gates.length > 0
      ? computeRecipeFingerprint({
          gates: options.gates,
          transforms: options.transforms,
          compensation: options.compensation,
          unmixing: options.unmixing,
        })
      : undefined);

  const defaultLabel = sanitizeAutoEnvelopeLabel(
    `${table.studyTitle} (${table.sampleCount} sample${table.sampleCount === 1 ? '' : 's'})`,
  );

  const built = buildOsiHandoffV2Envelope({
    fromApp: options.fromApp ?? 'flowcyto',
    toApp: options.toApp ?? 'sigcurve',
    payloadContract: OSI_TABLE_V1_CONTRACT,
    mimeType,
    fileName: options.fileName ?? defaultFileName,
    label: options.label ?? defaultLabel,
    payload: payloadString,
    handoffId: options.handoffId,
    artifactId: options.artifactId,
    createdAtIso: options.createdAtIso,
    sourceSha256: options.sourceSha256 ?? rawInputs[0],
    rawInputSha256s: rawInputs,
    reproScriptSha256: recipeSha256,
    runId: options.runId,
    designRef: options.designRef,
    styleContract: options.styleContract,
    deterministicSeed: options.deterministicSeed,
  });

  return {
    ...built,
    payload: payloadFormat === 'csv' ? csv : table,
    table,
    csv,
  };
}

function sanitizeAutoEnvelopeLabel(raw: string): string {
  const cleaned = raw
    .normalize('NFC')
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(/\\/g, '-')
    .split(/\s+/)
    .filter((tok) => tok.length > 0)
    .map((tok) => {
      if (tok === '/') return '-';
      if (tok.startsWith('~/')) return tok.slice(2) || 'workspace';
      if (tok.startsWith('/')) return tok.replace(/^\/+/, '') || 'item';
      if (tok.slice(1, 3) === ':/') return tok.slice(3) || 'drive';
      if (/^file:/i.test(tok)) return tok.replace(/^file:\/*/i, '') || 'file';
      return tok;
    })
    .join(' ')
    .trim();
  return (cleaned || 'FlowCyto Summary').slice(0, 512);
}
const ALLOWED_STATIC_SVG_ELEMENTS = new Set([
  'svg',
  'g',
  'defs',
  'symbol',
  'use',
  'title',
  'desc',
  'metadata',
  'style',
  'clippath',
  'mask',
  'lineargradient',
  'radialgradient',
  'stop',
  'pattern',
  'marker',
  'filter',
  'fegaussianblur',
  'feoffset',
  'feblend',
  'fecolormatrix',
  'fecomponenttransfer',
  'fecomposite',
  'feflood',
  'femerge',
  'femergenode',
  'femorphology',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'textpath',
  'image',
  'switch',
]);

const INTERNAL_FRAGMENT_ID_RE = /^#[A-Za-z0-9_.:-]+$/;
const SAFE_RASTER_DATA_URI_RE =
  /^data:image\/(?:png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/;

function getXmlAttrLocalName(attrName: string): string {
  const idx = attrName.indexOf(':');
  return idx >= 0 ? attrName.slice(idx + 1) : attrName;
}

function decodeCssEscapes(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\\([0-9a-fA-F]{1,6})\s?/g, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      if (cp >= 0 && cp <= 0x10ffff) {
        try {
          return String.fromCodePoint(cp);
        } catch {
          return '';
        }
      }
      return '';
    })
    .replace(/\\(.)/g, '$1');
}

function validateSafeSvgCss(cssText: string, context: string): void {
  const decoded = decodeCssEscapes(cssText);
  if (
    /@import\b|@charset\b|@namespace\b|image-set\s*\(|expression\s*\(|-moz-binding\b|behavior\s*:/i.test(
      decoded,
    )
  ) {
    throw new OsiHandoffError(
      'HANDOFF_SVG_FIREWALL',
      `SVG ${context} contains forbidden CSS directive (@import, image-set, expression, or external binding)`,
    );
  }
  if (/(?:https?:|ftp:|file:|javascript:|vbscript:|data:|\/\/)/i.test(decoded)) {
    throw new OsiHandoffError(
      'HANDOFF_SVG_FIREWALL',
      `SVG ${context} contains forbidden external, protocol-relative, or data URI`,
    );
  }
  const lower = decoded.toLowerCase();
  let searchPos = 0;
  while (true) {
    const idx = lower.indexOf('url(', searchPos);
    if (idx < 0) break;
    // Ensure 'url(' is at a token boundary
    if (idx > 0 && /[a-z0-9_-]/i.test(lower[idx - 1])) {
      searchPos = idx + 4;
      continue;
    }
    const closeIdx = decoded.indexOf(')', idx + 4);
    if (closeIdx < 0) {
      throw new OsiHandoffError(
        'HANDOFF_SVG_FIREWALL',
        `SVG ${context} contains unclosed CSS url( reference`,
      );
    }
    let target = decoded.slice(idx + 4, closeIdx).trim();
    if (
      (target.startsWith('"') && target.endsWith('"')) ||
      (target.startsWith("'") && target.endsWith("'"))
    ) {
      target = target.slice(1, -1).trim();
    }
    if (!INTERNAL_FRAGMENT_ID_RE.test(target)) {
      throw new OsiHandoffError(
        'HANDOFF_SVG_FIREWALL',
        `SVG ${context} contains forbidden non-fragment url("${target}") reference`,
      );
    }
    searchPos = closeIdx + 1;
  }
}

function validateSafeImageDataUri(uri: string): void {
  const trimmed = uri.trim();
  const m = SAFE_RASTER_DATA_URI_RE.exec(trimmed);
  if (!m) {
    throw new OsiHandoffError(
      'HANDOFF_SVG_FIREWALL',
      'SVG <image> href must be an inline base64-encoded PNG or JPEG data URI',
    );
  }
  const b64 = m[1];
  if (b64.length < 4 || b64.length % 4 !== 0) {
    throw new OsiHandoffError(
      'HANDOFF_SVG_FIREWALL',
      'SVG <image> base64 data URI has malformed padding or length',
    );
  }
}

function inspectAndValidateOsiSvg(svgText: string): {
  cleanSvg: string;
  cleanSha256: string;
  hasEmbeddedRaster: boolean;
} {
  const trimmed = svgText.trim();
  if (!trimmed.startsWith('<')) {
    throw new OsiHandoffError('HANDOFF_SVG_FIREWALL', 'SVG payload must begin with XML/SVG markup');
  }

  // 1. Raw preflight: block DTD / XXE / ENTITY declarations and non-XML-decl processing instructions (e.g. <?xml-stylesheet?>)
  if (/<![ \t\r\n]*(?:DOCTYPE|ENTITY|ATTLIST|ELEMENT|NOTATION)\b/i.test(trimmed)) {
    throw new OsiHandoffError(
      'HANDOFF_SVG_FIREWALL',
      'SVG contains forbidden DTD / ENTITY declaration',
    );
  }
  const afterXmlDecl = trimmed.replace(/^<\?xml\s[^?]*\?>\s*/i, '');
  if (/<\?/.test(afterXmlDecl)) {
    throw new OsiHandoffError(
      'HANDOFF_SVG_FIREWALL',
      'SVG contains forbidden XML processing instruction',
    );
  }

  // 2. Parse complete XML AST (unescapes all decimal/hex/named XML entities on attributes and text nodes)
  let root: XmlNode;
  try {
    root = parseXml(trimmed);
  } catch (err) {
    throw new OsiHandoffError(
      'HANDOFF_SVG_FIREWALL',
      `Malformed SVG XML: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (root.localName.toLowerCase() !== 'svg') {
    throw new OsiHandoffError(
      'HANDOFF_SVG_FIREWALL',
      `SVG root element must be <svg>, got <${root.tag}>`,
    );
  }

  // 3. Walk every node & attribute (namespace-prefix agnostic!)
  let hasEmbeddedRaster = false;
  const useEdges = new Map<string, string[]>();
  const stack: Array<{ node: XmlNode; insideMeta: boolean; currentId?: string }> = [
    { node: root, insideMeta: false, currentId: root.attrs.id },
  ];

  while (stack.length > 0) {
    const { node, insideMeta, currentId } = stack.pop()!;
    const local = node.localName.toLowerCase();

    if (!ALLOWED_STATIC_SVG_ELEMENTS.has(local)) {
      throw new OsiHandoffError(
        'HANDOFF_SVG_FIREWALL',
        `SVG contains forbidden or active element <${node.tag}>`,
      );
    }
    const isMetaNode = local === 'metadata' || local === 'title' || local === 'desc';
    if (insideMeta && (local === 'style' || local === 'use' || local === 'image')) {
      throw new OsiHandoffError(
        'HANDOFF_SVG_FIREWALL',
        `SVG forbids <${node.tag}> nested inside metadata/title/desc`,
      );
    }
    if (local === 'image') {
      hasEmbeddedRaster = true;
    }
    if (local === 'style' && node.text.length > 0) {
      validateSafeSvgCss(node.text, '<style> block');
    }

    let nodeId = currentId;
    for (const [rawAttrName, attrVal] of Object.entries(node.attrs)) {
      const fullLower = rawAttrName.toLowerCase();
      const attrLocal = getXmlAttrLocalName(fullLower);

      if (attrLocal === 'id' && attrVal.trim().length > 0) {
        nodeId = attrVal.trim();
      }
      if (fullLower.startsWith('on') || attrLocal.startsWith('on')) {
        throw new OsiHandoffError(
          'HANDOFF_SVG_FIREWALL',
          `SVG contains forbidden inline event handler attribute "${rawAttrName}"`,
        );
      }
      if (
        attrLocal === 'href' ||
        attrLocal === 'src' ||
        attrLocal === 'action' ||
        attrLocal === 'formaction'
      ) {
        const trimmedUri = attrVal.trim();
        if (local === 'image') {
          validateSafeImageDataUri(trimmedUri);
        } else if (INTERNAL_FRAGMENT_ID_RE.test(trimmedUri)) {
          if (local === 'use' && nodeId) {
            const targetId = trimmedUri.slice(1);
            const list = useEdges.get(nodeId) ?? [];
            list.push(targetId);
            useEdges.set(nodeId, list);
          }
        } else {
          throw new OsiHandoffError(
            'HANDOFF_SVG_FIREWALL',
            `SVG attribute "${rawAttrName}" on <${node.tag}> contains forbidden external, script, or non-fragment URI`,
          );
        }
      } else if (attrLocal === 'style') {
        validateSafeSvgCss(attrVal, `style attribute on <${node.tag}>`);
      } else if (/url\s*\(/i.test(attrVal) || /javascript:|vbscript:|data:/i.test(attrVal)) {
        validateSafeSvgCss(attrVal, `attribute "${rawAttrName}" on <${node.tag}>`);
        if (/javascript:|vbscript:|data:/i.test(decodeCssEscapes(attrVal))) {
          throw new OsiHandoffError(
            'HANDOFF_SVG_FIREWALL',
            `SVG attribute "${rawAttrName}" contains forbidden URI scheme`,
          );
        }
      }
    }

    for (let i = node.children.length - 1; i >= 0; i--) {
      stack.push({
        node: node.children[i],
        insideMeta: insideMeta || isMetaNode,
        currentId: node.children[i].attrs.id ?? nodeId,
      });
    }
  }

  // 4. Detect cyclic <use> reference chains
  const visitState = new Map<string, 1 | 2>();
  const checkUseCycle = (id: string): void => {
    const st = visitState.get(id);
    if (st === 1) {
      throw new OsiHandoffError('HANDOFF_SVG_FIREWALL', `Cyclic <use> reference involving "#${id}"`);
    }
    if (st === 2) return;
    visitState.set(id, 1);
    for (const next of useEdges.get(id) ?? []) {
      checkUseCycle(next);
    }
    visitState.set(id, 2);
  };
  for (const id of useEdges.keys()) {
    checkUseCycle(id);
  }

  return {
    cleanSvg: svgText,
    cleanSha256: sha256Hex(svgText),
    hasEmbeddedRaster,
  };
}

export interface ExportOsiSvgPanelHandoffOptions {
  /** Either pass pre-rendered SVG XML or pass `dataset` + `plot` to render via `exportPlotSvg`. */
  svg?: string;
  dataset?: FcsDataset;
  rawDataset?: FcsDataset;
  rawFileBytes?: Uint8Array;
  plot?: OsiSvgPlotOptions;
  fromApp?: string;
  toApp?: string;
  payloadContract?: 'osi.panel.svg/1' | 'osi.panel.svg-raster/1';
  fileName?: string;
  label?: string;
  handoffId?: string;
  artifactId?: string;
  createdAtIso?: string;
  sourceSha256?: string;
  rawInputSha256s?: readonly string[] | Record<string, string>;
  reproScriptSha256?: string;
  compensation?: CompensationMatrix;
  unmixing?: SpectralUnmixingModel;
  runId?: string;
  designRef?: string;
  styleContract?: OsiStyleContract;
  deterministicSeed?: string;
}

/**
 * Export a FlowCyto cytometry figure panel as a validated `osi-handoff-v2` (`osi.panel.svg/1`
 * or `osi.panel.svg-raster/1`) bundle with `cleanSha256` and firewall verification.
 */
export function exportOsiSvgPanelHandoffV2(
  options: ExportOsiSvgPanelHandoffOptions,
): OsiHandoffV2Bundle<string> {
  let svg = options.svg;
  if (!svg) {
    if (!options.dataset || !options.plot) {
      throw new OsiHandoffError(
        'HANDOFF_INVALID_ENVELOPE',
        'exportOsiSvgPanelHandoffV2 requires either svg or (dataset + plot)',
      );
    }
    svg = exportPlotSvg(options.dataset, {
      ...options.plot,
      theme: options.plot.theme ?? 'light',
    });
  }

  const checked = inspectAndValidateOsiSvg(svg);
  const contract: 'osi.panel.svg/1' | 'osi.panel.svg-raster/1' =
    options.payloadContract ??
    (checked.hasEmbeddedRaster ? OSI_PANEL_SVG_RASTER_V1_CONTRACT : OSI_PANEL_SVG_V1_CONTRACT);

  if (checked.hasEmbeddedRaster && contract === OSI_PANEL_SVG_V1_CONTRACT) {
    throw new OsiHandoffError(
      'HANDOFF_SVG_FIREWALL',
      'SVG embeds raster <image> pixels; use payloadContract "osi.panel.svg-raster/1"',
    );
  }

  const fallbackInputs: string[] = [];
  if (options.rawFileBytes) {
    fallbackInputs.push(sha256Hex(options.rawFileBytes));
  } else if (options.rawDataset ?? options.dataset) {
    fallbackInputs.push(computeDatasetFingerprint((options.rawDataset ?? options.dataset)!));
  }
  const rawInputs = normalizeRawInputSha256List(options.rawInputSha256s, fallbackInputs);

  const recipeSha256 =
    options.reproScriptSha256 ??
    (options.plot?.gates && options.plot.gates.length > 0
      ? computeRecipeFingerprint({
          gates: options.plot.gates,
          transforms: {
            ...(options.plot.xTransform ? { [options.plot.xChannel]: options.plot.xTransform } : {}),
            ...(options.plot.yChannel && options.plot.yTransform
              ? { [options.plot.yChannel]: options.plot.yTransform }
              : {}),
          },
          compensation: options.compensation,
          unmixing: options.unmixing,
        })
      : undefined);

  const defaultLabel = sanitizeAutoEnvelopeLabel(
    options.plot
      ? `FlowCyto Panel - ${options.plot.xChannel}${options.plot.yChannel ? ` vs ${options.plot.yChannel}` : ''}`
      : 'FlowCyto Cytometry Panel',
  );

  const built = buildOsiHandoffV2Envelope({
    fromApp: options.fromApp ?? 'flowcyto',
    toApp: options.toApp ?? 'figsmith',
    payloadContract: contract,
    mimeType: 'image/svg+xml',
    fileName: options.fileName ?? 'flowcyto-panel.svg',
    label: options.label ?? defaultLabel,
    payload: checked.cleanSvg,
    cleanSha256: checked.cleanSha256,
    handoffId: options.handoffId,
    artifactId: options.artifactId,
    createdAtIso: options.createdAtIso,
    sourceSha256: options.sourceSha256 ?? rawInputs[0],
    rawInputSha256s: rawInputs,
    reproScriptSha256: recipeSha256,
    runId: options.runId,
    designRef: options.designRef,
    styleContract: options.styleContract,
    deterministicSeed: options.deterministicSeed,
  });

  return {
    ...built,
    payload: checked.cleanSvg,
  };
}
