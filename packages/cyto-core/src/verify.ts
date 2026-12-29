import { parseFcs } from './codecs/fcs.js';
import { parseGatingMl, writeGatingMl } from './codecs/gatingml.js';
import { parseLmd } from './codecs/lmd.js';
import {
  createEmptyWorkspace,
  parseWorkspaceJson,
  serializeWorkspaceJson,
} from './codecs/workspace.js';
import { applyCompensation, unmixSpectral } from './compensation.js';
import { evaluateGateDag } from './gating.js';
import type {
  CompensationMatrix,
  FcsDataset,
  FlowCytoWorkspace,
  GateNode,
  SpectralUnmixingModel,
  TransformSpec,
  WorkspaceSampleRef,
} from './types.js';

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const textEncoder = new TextEncoder();

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;

/**
 * Incremental FIPS 180-4 SHA-256 accumulator (zero DOM / Node crypto dependencies).
 * Streams arbitrarily large byte buffers / Float32Array columns in 64-byte blocks
 * with O(1) auxiliary memory, producing bit-identical digests to `sha256Hex`.
 */
export class Sha256Hasher {
  private h0 = 0x6a09e667;
  private h1 = 0xbb67ae85;
  private h2 = 0x3c6ef372;
  private h3 = 0xa54ff53a;
  private h4 = 0x510e527f;
  private h5 = 0x9b05688c;
  private h6 = 0x1f83d9ab;
  private h7 = 0x5be0cd19;
  private readonly w = new Uint32Array(64);
  private readonly block = new Uint8Array(64);
  private readonly blockView = new DataView(this.block.buffer);
  private blockLen = 0;
  private totalBytes = 0;

  private compressBlock(view: DataView, offset: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = this.h0;
    let b = this.h1;
    let c = this.h2;
    let d = this.h3;
    let e = this.h4;
    let f = this.h5;
    let g = this.h6;
    let h = this.h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.h0 = (this.h0 + a) >>> 0;
    this.h1 = (this.h1 + b) >>> 0;
    this.h2 = (this.h2 + c) >>> 0;
    this.h3 = (this.h3 + d) >>> 0;
    this.h4 = (this.h4 + e) >>> 0;
    this.h5 = (this.h5 + f) >>> 0;
    this.h6 = (this.h6 + g) >>> 0;
    this.h7 = (this.h7 + h) >>> 0;
  }

  update(bytes: Uint8Array): this {
    const len = bytes.length;
    if (len === 0) return this;
    this.totalBytes += len;

    let pos = 0;
    if (this.blockLen > 0) {
      const take = Math.min(64 - this.blockLen, len);
      this.block.set(bytes.subarray(0, take), this.blockLen);
      this.blockLen += take;
      pos += take;
      if (this.blockLen === 64) {
        this.compressBlock(this.blockView, 0);
        this.blockLen = 0;
      }
    }

    if (pos + 64 <= len) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      while (pos + 64 <= len) {
        this.compressBlock(view, pos);
        pos += 64;
      }
    }

    if (pos < len) {
      const rem = len - pos;
      this.block.set(bytes.subarray(pos), 0);
      this.blockLen = rem;
    }
    return this;
  }

  digestHex(): string {
    const bitLenHi = Math.floor(this.totalBytes / 0x20000000);
    const bitLenLo = (this.totalBytes << 3) >>> 0;

    this.block[this.blockLen++] = 0x80;
    if (this.blockLen > 56) {
      this.block.fill(0, this.blockLen, 64);
      this.compressBlock(this.blockView, 0);
      this.blockLen = 0;
    }
    this.block.fill(0, this.blockLen, 56);
    this.blockView.setUint32(56, bitLenHi, false);
    this.blockView.setUint32(60, bitLenLo, false);
    this.compressBlock(this.blockView, 0);

    return [this.h0, this.h1, this.h2, this.h3, this.h4, this.h5, this.h6, this.h7]
      .map((n) => n.toString(16).padStart(8, '0'))
      .join('');
  }
}

/**
 * Pure-TS FIPS 180-4 SHA-256 (zero DOM / Node crypto dependencies) so identical
 * digests are computed in Browser, Web Worker, CLI, and MCP Server.
 */
export function sha256Hex(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? textEncoder.encode(input) : input;
  return new Sha256Hasher().update(bytes).digestHex();
}

/**
 * Recursive sorted-key canonical JSON serializer (preserving ±Infinity tokens)
 * so recipe fingerprints are invariant to key insertion order and formatting.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number') {
    if (value === Infinity) return '"Infinity"';
    if (value === -Infinity) return '"-Infinity"';
    if (Number.isNaN(value)) return 'null';
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJsonStringify(item)).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return (
    '{' +
    keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(obj[k])}`).join(',') +
    '}'
  );
}

/**
 * Deterministic SHA-256 fingerprint over a parsed FcsDataset's channel layout and
 * exact IEEE-754 Float32 event matrix (little-endian normalized across CPU architectures).
 */
export function computeDatasetFingerprint(dataset: FcsDataset): string {
  const headerJson = canonicalJsonStringify({
    version: dataset.version,
    modality: dataset.modality,
    eventCount: dataset.eventCount,
    channels: dataset.channels.map((ch) => ({
      name: ch.name,
      stain: ch.stain,
      range: ch.range,
    })),
  });
  const headerBytes = textEncoder.encode(headerJson);
  const hasher = new Sha256Hasher();
  hasher.update(headerBytes);

  const colCountBuf = new Uint8Array(4);
  new DataView(colCountBuf.buffer).setUint32(0, dataset.columns.length, true);
  hasher.update(colCountBuf);

  const eventCount = dataset.eventCount;
  let scratch: Uint8Array | null = null;
  let scratchView: DataView | null = null;

  for (const col of dataset.columns) {
    if (IS_LITTLE_ENDIAN && col.length >= eventCount) {
      hasher.update(new Uint8Array(col.buffer, col.byteOffset, eventCount * 4));
    } else {
      if (!scratch) {
        scratch = new Uint8Array(16384);
        scratchView = new DataView(scratch.buffer);
      }
      const chunkFloats = 4096;
      for (let base = 0; base < eventCount; base += chunkFloats) {
        const take = Math.min(chunkFloats, eventCount - base);
        for (let i = 0; i < take; i++) {
          scratchView!.setFloat32(i * 4, col[base + i], true);
        }
        hasher.update(take === chunkFloats ? scratch : scratch.subarray(0, take * 4));
      }
    }
  }
  return hasher.digestHex();
}

export interface RecipeFingerprintInput {
  gates: readonly GateNode[];
  transforms?: Record<string, TransformSpec>;
  compensation?: CompensationMatrix;
  unmixing?: SpectralUnmixingModel;
  /** Whether automated time-series QC event filtering was applied before gating. */
  excludeQc?: boolean;
  /** Optional QC provenance/config included in the recipe identity when supplied. */
  qcConfig?: Record<string, unknown>;
  /** Optional root event mask (e.g. PeacoQC clean-event mask) included in the recipe identity. */
  rootMask?: Uint8Array;
}

function computeRootMaskFingerprint(mask: Uint8Array): {
  totalCount: number;
  includedCount: number;
  packedBitsSha256: string;
} {
  const totalCount = mask.length;
  let includedCount = 0;
  const packed = new Uint8Array(Math.ceil(totalCount / 8));
  for (let i = 0; i < totalCount; i++) {
    if (mask[i]) {
      includedCount++;
      packed[i >> 3] |= 1 << (i & 7);
    }
  }
  return {
    totalCount,
    includedCount,
    packedBitsSha256: sha256Hex(packed),
  };
}

/**
 * Timestamp-free, workspace-ID-free canonical SHA-256 fingerprint of the gating recipe
 * (gate geometry, hierarchy, axis transforms, compensation/unmixing matrix, and optional
 * QC / root-mask provenance).
 */
export function computeRecipeFingerprint(input: RecipeFingerprintInput): string {
  const canonicalGates = [...input.gates]
    .map((g) => {
      // Strip purely cosmetic color / rationale metadata from mathematical recipe identity
      // while preserving exact ID, parentId, type, channels, coordinates, coordinateSpace, and transforms.
      const { color: _c, metadata: _m, ...mathGate } = g;
      return mathGate;
    })
    .sort((a, b) => a.id.localeCompare(b.id));

  const canonical: Record<string, unknown> = {
    schema: 'flowcyto.recipe.v1',
    gates: canonicalGates,
    transforms: input.transforms ?? {},
    compensation: input.compensation
      ? {
          channels: input.compensation.channels,
          spillover: input.compensation.spillover,
        }
      : null,
    unmixing: input.unmixing
      ? {
          method: input.unmixing.method,
          detectors: input.unmixing.detectors,
          endmembers: input.unmixing.endmembers,
          includeAutofluorescence: input.unmixing.includeAutofluorescence,
          signatures: input.unmixing.signatures,
        }
      : null,
  };
  if (input.excludeQc) {
    canonical.excludeQc = true;
  }
  if (input.qcConfig !== undefined) {
    canonical.qcConfig = input.qcConfig;
  }
  if (input.rootMask !== undefined) {
    canonical.rootMask = computeRootMaskFingerprint(input.rootMask);
  }
  return sha256Hex(canonicalJsonStringify(canonical));
}

export interface ResolvedWorkspaceSample {
  sampleRef?: WorkspaceSampleRef;
  matchedSampleKey?: string;
  gates: GateNode[];
  usingSampleGates: boolean;
  transforms: Record<string, TransformSpec>;
}

const FLUOROPHORE_STOP_TOKENS = new Set([
  'fitc',
  'pe',
  'apc',
  'percp',
  'cy5',
  'cy7',
  'cy55',
  'pcpcy55',
  'apch7',
  'apccy7',
  'pecy7',
  'pecy5',
  'pedazzle',
  'v450',
  'v500',
  'bv421',
  'bv510',
  'bv605',
  'bv650',
  'bv711',
  'bv785',
  'buv395',
  'buv496',
  'buv737',
  'af488',
  'af647',
  'af700',
  'efluor',
  'pacific',
  'blue',
  'violet',
  'red',
  'green',
  'yellow',
  'amcyan',
  'qdot',
  'spark',
  'novafluor',
  'starbright',
  'bb515',
  'bb700',
]);

function normalizeSampleBaseName(raw: string): string {
  let cleaned = raw.trim().replace(/^file:(?:\/\/|\/)?/i, '');
  try {
    cleaned = decodeURIComponent(cleaned);
  } catch {
    // keep raw string if percent-encoding is malformed
  }
  const parts = cleaned.split(/[/\\]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : cleaned;
}

function stripFlowExtension(name: string): string {
  return name.replace(/\.(fcs|lmd)$/i, '');
}

function normalizeGateChannelName(name: string): string {
  return name
    .trim()
    .replace(/^<(.+)>$/, '$1')
    .replace(/^(?:FJ)?Comp-/i, '')
    .trim();
}

function extractDatasetStainSlots(dataset: FcsDataset): Array<Set<string>> {
  const slots: Array<Set<string>> = [];
  for (const ch of dataset.channels) {
    const stain = (ch.stain ?? '').trim();
    if (!stain || ch.isScatterOrTime) continue;
    const rawTokens = stain
      .split(/[\s/_,;:()]+/)
      .map((t) => t.trim().toLowerCase())
      .filter((t) => t.length >= 2 && !FLUOROPHORE_STOP_TOKENS.has(t));
    if (rawTokens.length === 0) continue;
    const aliases = new Set<string>();
    for (const tok of rawTokens) {
      aliases.add(tok);
      const cdMatch = /^cd(\d+[a-z]*)$/.exec(tok);
      if (cdMatch && cdMatch[1].length >= 2) {
        aliases.add(cdMatch[1]);
      }
      if (tok.includes('-')) {
        for (const sub of tok.split('-')) {
          if (sub.length >= 2 && !FLUOROPHORE_STOP_TOKENS.has(sub)) {
            aliases.add(sub);
          }
        }
      }
    }
    if (aliases.size > 0) slots.push(aliases);
  }
  return slots;
}

function extractGateNameTokens(gates: readonly GateNode[]): Set<string> {
  const tokens = new Set<string>();
  for (const g of gates) {
    const parts = g.name.split(/[\s/_,;:()]+/);
    for (const rawPart of parts) {
      const cleaned = rawPart
        .trim()
        .toLowerCase()
        .replace(/(?:\+|-|lo|hi|low|high|dim|bright|neg|pos)+$/i, '');
      if (cleaned.length >= 2) {
        tokens.add(cleaned);
        if (cleaned.includes('-')) {
          for (const sub of cleaned.split('-')) {
            if (sub.length >= 2) tokens.add(sub);
          }
        }
      }
    }
  }
  return tokens;
}

function gateChannelCompatibilityFraction(
  gates: readonly GateNode[],
  dataset: FcsDataset,
): number {
  const dsChannels = new Set<string>();
  for (const ch of dataset.channels) {
    dsChannels.add(ch.name);
    dsChannels.add(normalizeGateChannelName(ch.name));
    if (ch.stain) dsChannels.add(ch.stain.trim());
  }
  const required = new Set<string>();
  for (const g of gates) {
    if (g.type === 'boolean') continue;
    required.add(g.xChannel);
    if ('yChannel' in g && g.yChannel) required.add(g.yChannel);
    if (g.extraDimensions) {
      for (const dim of g.extraDimensions) required.add(dim.channel);
    }
    if (g.ndEllipsoid) {
      for (const ch of g.ndEllipsoid.channels) required.add(ch);
    }
  }
  if (required.size === 0) return 1;
  let matched = 0;
  for (const ch of required) {
    if (dsChannels.has(ch) || dsChannels.has(normalizeGateChannelName(ch))) {
      matched++;
    }
  }
  return matched / required.size;
}

/**
 * Resolve the sample entry and sample-specific gates (`workspace.sampleGates[key] ?? workspace.gates`)
 * for a dataset, matching by exact sampleId, sampleName, filePath, basename, or stem, and
 * disambiguating multi-panel duplicate sample filenames using eventCount, channel compatibility,
 * and dataset stain-to-gate-name affinity.
 */
export function resolveWorkspaceSampleGates(
  workspace: FlowCytoWorkspace,
  dataset: FcsDataset,
  sampleKey?: string,
): ResolvedWorkspaceSample {
  const sampleGatesMap = workspace.sampleGates;
  const sampleTransformsMap = workspace.sampleTransforms;
  const hasSampleGates = Boolean(sampleGatesMap && Object.keys(sampleGatesMap).length > 0);
  const trimmedKey = sampleKey?.trim() || undefined;
  const transformsFor = (id?: string): Record<string, TransformSpec> =>
    id && sampleTransformsMap && Object.prototype.hasOwnProperty.call(sampleTransformsMap, id)
      ? sampleTransformsMap[id]
      : workspace.transforms;

  // 1. Direct exact sampleId, exact filePath, or sampleGates key match (before basename matching!)
  if (trimmedKey) {
    const exactIdRef = workspace.samples.find((s) => s.id === trimmedKey);
    if (exactIdRef) {
      const hasOverride =
        hasSampleGates && Object.prototype.hasOwnProperty.call(sampleGatesMap, exactIdRef.id);
      const override = hasOverride ? sampleGatesMap![exactIdRef.id] : undefined;
      if (hasOverride && override!.length > 0) {
        return {
          sampleRef: exactIdRef,
          matchedSampleKey: exactIdRef.id,
          gates: override!,
          usingSampleGates: true,
          transforms: transformsFor(exactIdRef.id),
        };
      }
      if (!hasSampleGates) {
        return {
          sampleRef: exactIdRef,
          matchedSampleKey: exactIdRef.id,
          gates: workspace.gates,
          usingSampleGates: false,
          transforms: transformsFor(exactIdRef.id),
        };
      }
      // If workspace.sampleGates exists, fall through so a load_folder-registered entry
      // keyed by filename does not shadow a migrated sample entry (e.g. id="2") carrying sampleGates.
    }
    const exactPathMatches = workspace.samples.filter(
      (s) =>
        s.filePath !== undefined &&
        s.filePath === trimmedKey &&
        (s.filePath.includes('/') || s.filePath.includes('\\')),
    );
    if (exactPathMatches.length === 1) {
      const hit = exactPathMatches[0];
      const hasOverride = hasSampleGates && Object.prototype.hasOwnProperty.call(sampleGatesMap, hit.id);
      return {
        sampleRef: hit,
        matchedSampleKey: hit.id,
        gates: hasOverride ? sampleGatesMap![hit.id] : hasSampleGates ? [] : workspace.gates,
        usingSampleGates: hasOverride,
        transforms: transformsFor(hit.id),
      };
    }
    if (
      hasSampleGates &&
      Object.prototype.hasOwnProperty.call(sampleGatesMap, trimmedKey) &&
      sampleGatesMap![trimmedKey].length > 0
    ) {
      return {
        matchedSampleKey: trimmedKey,
        gates: sampleGatesMap![trimmedKey],
        usingSampleGates: true,
        transforms: transformsFor(trimmedKey),
      };
    }
  }

  const sampleBases = (s: WorkspaceSampleRef): string[] => {
    const out: string[] = [];
    if (s.filePath) out.push(normalizeSampleBaseName(s.filePath));
    if (s.name) out.push(normalizeSampleBaseName(s.name));
    if (s.id) out.push(normalizeSampleBaseName(s.id));
    return out.filter(Boolean);
  };

  // Match primary identifiers (sampleKey, dataset.sampleName) strictly BEFORE falling back to $FIL
  // so a renamed file ("Patient_B.fcs" with stale $FIL="Tube_001.fcs") matches Patient_B.fcs, not Tube_001.fcs.
  const findCandidatesForIdentifiers = (ids: Array<string | undefined>): WorkspaceSampleRef[] => {
    const rawL = new Set<string>();
    const baseL = new Set<string>();
    const baseLowerL = new Set<string>();
    const stemLowerL = new Set<string>();
    for (const val of ids) {
      if (!val) continue;
      const t = val.trim();
      if (!t) continue;
      rawL.add(t);
      const b = normalizeSampleBaseName(t);
      if (b) {
        baseL.add(b);
        baseLowerL.add(b.toLowerCase());
        stemLowerL.add(stripFlowExtension(b).toLowerCase());
      }
    }
    if (rawL.size === 0) return [];

    // Tier A: exact full filePath (when identifier is a path) or exact id match carrying sampleGates
    let hits = workspace.samples.filter((s) => {
      const exactPath =
        s.filePath !== undefined &&
        rawL.has(s.filePath) &&
        (s.filePath.includes('/') || s.filePath.includes('\\'));
      const exactIdWithGates =
        rawL.has(s.id) &&
        (!hasSampleGates || Object.prototype.hasOwnProperty.call(sampleGatesMap, s.id));
      return exactPath || exactIdWithGates;
    });
    if (hits.length > 0) return hits;

    // Tier B: exact name or exact basename match
    hits = workspace.samples.filter(
      (s) => rawL.has(s.name) || sampleBases(s).some((b) => baseL.has(b)),
    );
    if (hits.length > 0) return hits;

    // Tier C: case-insensitive basename match
    hits = workspace.samples.filter((s) =>
      sampleBases(s).some((b) => baseLowerL.has(b.toLowerCase())),
    );
    if (hits.length > 0) return hits;

    // Tier D: case-insensitive stem match
    return workspace.samples.filter((s) =>
      sampleBases(s).some((b) => stemLowerL.has(stripFlowExtension(b).toLowerCase())),
    );
  };

  let candidates = findCandidatesForIdentifiers([trimmedKey, dataset.sampleName]);
  if (candidates.length === 0) {
    candidates = findCandidatesForIdentifiers([dataset.keywords?.$FIL]);
  }

  // Fallback: match keys of workspace.sampleGates directly when workspace.samples has no hit
  if (candidates.length === 0 && hasSampleGates) {
    const rawLookups = new Set<string>();
    const baseLookups = new Set<string>();
    const baseLookupsLower = new Set<string>();
    const stemLookupsLower = new Set<string>();
    for (const val of [trimmedKey, dataset.sampleName, dataset.keywords?.$FIL]) {
      if (!val) continue;
      const t = val.trim();
      if (!t) continue;
      rawLookups.add(t);
      const b = normalizeSampleBaseName(t);
      if (b) {
        baseLookups.add(b);
        baseLookupsLower.add(b.toLowerCase());
        stemLookupsLower.add(stripFlowExtension(b).toLowerCase());
      }
    }
    const gateKeys = Object.keys(sampleGatesMap!).filter((k) => sampleGatesMap![k].length > 0);
    const matchedKey =
      gateKeys.find((k) => rawLookups.has(k) || baseLookups.has(normalizeSampleBaseName(k))) ??
      gateKeys.find((k) => baseLookupsLower.has(normalizeSampleBaseName(k).toLowerCase())) ??
      gateKeys.find((k) =>
        stemLookupsLower.has(stripFlowExtension(normalizeSampleBaseName(k)).toLowerCase()),
      );
    if (matchedKey) {
      return {
        matchedSampleKey: matchedKey,
        gates: sampleGatesMap![matchedKey],
        usingSampleGates: true,
        transforms: transformsFor(matchedKey),
      };
    }
    return {
      gates: workspace.gates,
      usingSampleGates: false,
      transforms: workspace.transforms,
    };
  }

  if (candidates.length === 0) {
    return {
      gates: workspace.gates,
      usingSampleGates: false,
      transforms: workspace.transforms,
    };
  }

  // Disambiguate when multiple workspace sample entries share the same filename (e.g. multi-panel studies)
  let pool = candidates;
  if (pool.length > 1 && hasSampleGates) {
    const withGates = pool.filter(
      (s) =>
        Object.prototype.hasOwnProperty.call(sampleGatesMap, s.id) &&
        sampleGatesMap![s.id].length > 0,
    );
    if (withGates.length > 0) pool = withGates;
  }

  if (pool.length > 1) {
    const byEventCount = pool.filter(
      (s) => typeof s.eventCount === 'number' && s.eventCount === dataset.eventCount,
    );
    if (byEventCount.length > 0) pool = byEventCount;
  }

  let selected = pool[0];
  if (pool.length > 1 && hasSampleGates) {
    const stainSlots = extractDatasetStainSlots(dataset);
    const groupById = new Map(workspace.groups.map((g) => [g.id, g.name.toLowerCase()]));
    const kwPanel = String(
      dataset.keywords?.PANEL ?? dataset.keywords?.['TUBE NAME'] ?? '',
    ).toLowerCase();

    let bestScore = -Infinity;
    for (const cand of pool) {
      const candGates = sampleGatesMap![cand.id] ?? workspace.gates;
      const compat = gateChannelCompatibilityFraction(candGates, dataset);
      const gateTokens = extractGateNameTokens(candGates);
      let stainHits = 0;
      for (const slot of stainSlots) {
        for (const alias of slot) {
          if (gateTokens.has(alias)) {
            stainHits++;
            break;
          }
        }
      }
      const groupName = groupById.get(cand.groupId) ?? '';
      const groupBonus =
        groupName && kwPanel && (kwPanel.includes(groupName) || groupName.includes(kwPanel)) ? 2 : 0;
      const score = compat * 100 + stainHits * 10 + groupBonus;
      if (score > bestScore) {
        bestScore = score;
        selected = cand;
      }
    }
  }

  const hasExactSampleGateEntry =
    hasSampleGates && Object.prototype.hasOwnProperty.call(sampleGatesMap, selected.id);
  const resolvedGates = hasExactSampleGateEntry
    ? sampleGatesMap![selected.id]
    : hasSampleGates
      ? []
      : workspace.gates;

  return {
    sampleRef: selected,
    matchedSampleKey: selected.id,
    gates: resolvedGates,
    usingSampleGates: hasSampleGates,
    transforms: transformsFor(selected.id),
  };
}

export interface ReproducibilityCheckSummary {
  passed: boolean;
  checkedGates: number;
  maxEventDrift: number;
  detail: string;
}

export interface ReproducibilityPopulationRow {
  gateId: string;
  gateName: string;
  parentId: string | null;
  count: number;
  pctParent: number;
  pctTotal: number;
}

export interface ReproducibilityVerificationResult {
  passed: boolean;
  sampleName: string;
  eventCount: number;
  gateCount: number;
  repeats: number;
  fileSha256?: string;
  datasetSha256: string;
  recipeSha256: string;
  checks: {
    deterministicRepeat: ReproducibilityCheckSummary;
    workspaceJsonRoundtrip: ReproducibilityCheckSummary;
    gatingMlRoundtrip: ReproducibilityCheckSummary;
    rawBytesReplay?: ReproducibilityCheckSummary;
  };
  populations: ReproducibilityPopulationRow[];
  summary: string;
}

export interface VerifyGatingReproducibilityOptions {
  /** Dataset to evaluate gates against (already compensated/unmixed if applicable). */
  dataset: FcsDataset;
  /** Optional raw (pre-compensation) dataset for datasetSha256 fingerprinting. */
  rawDataset?: FcsDataset;
  gates: readonly GateNode[];
  transforms?: Record<string, TransformSpec>;
  compensation?: CompensationMatrix;
  unmixing?: SpectralUnmixingModel;
  workspace?: FlowCytoWorkspace;
  /** Optional raw .fcs / .lmd file bytes to record cryptographic input file SHA-256 and replay parsing */
  fileBytes?: Uint8Array;
  /** Optional override for display sample name in report */
  sampleName?: string;
  /** Number of independent evaluation repeats (default 2, max 10) */
  repeats?: number;
  /** Whether automated QC exclusion was enabled (hashed into recipeSha256) */
  excludeQc?: boolean;
  /** Optional QC config/provenance (hashed into recipeSha256 when provided) */
  qcConfig?: Record<string, unknown>;
  /** Optional root mask (e.g., PeacoQC clean-event mask; hashed into recipeSha256) */
  rootMask?: Uint8Array;
}

function compareEvaluations(
  baselineCounts: Map<string, number>,
  baselineMasks: Map<string, Uint8Array>,
  candidateCounts: Map<string, number>,
  candidateMasks: Map<string, Uint8Array>,
  gateIds: readonly string[],
): { maxDrift: number; maskMismatchGates: string[]; missingGates: string[] } {
  let maxDrift = 0;
  const maskMismatchGates: string[] = [];
  const missingGates: string[] = [];

  for (const id of gateIds) {
    if (!candidateCounts.has(id)) {
      missingGates.push(id);
      continue;
    }
    const baseCount = baselineCounts.get(id) ?? 0;
    const candCount = candidateCounts.get(id) ?? 0;
    const drift = Math.abs(baseCount - candCount);
    if (drift > maxDrift) maxDrift = drift;

    const bm = baselineMasks.get(id);
    const cm = candidateMasks.get(id);
    if (bm && cm) {
      if (bm.length !== cm.length) {
        maskMismatchGates.push(id);
      } else {
        for (let i = 0; i < bm.length; i++) {
          if (bm[i] !== cm[i]) {
            maskMismatchGates.push(id);
            break;
          }
        }
      }
    }
  }

  return { maxDrift, maskMismatchGates, missingGates };
}

/**
 * Deterministic gating reproducibility audit:
 * 1. Fingerprints raw input bytes (if provided), parsed Float32 dataset, and canonical gate/transform/comp recipe.
 * 2. Evaluates the gate DAG across `repeats` independent runs and checks 0-event & 0-bit mask drift.
 * 3. Roundtrips `.flowcyto.json` (serialize -> parse -> re-evaluate) and asserts 0-event drift.
 * 4. Roundtrips ISAC Gating-ML 2.0 XML (write -> parse -> re-evaluate) and asserts 0-event drift.
 */
export function verifyGatingReproducibility(
  options: VerifyGatingReproducibilityOptions,
): ReproducibilityVerificationResult {
  const {
    dataset,
    rawDataset,
    gates,
    transforms = {},
    compensation,
    unmixing,
    workspace,
    fileBytes,
    excludeQc,
    qcConfig,
    rootMask,
  } = options;
  const repeats = Math.max(2, Math.min(10, Math.floor(options.repeats ?? 2)));
  const sampleName = options.sampleName?.trim() || dataset.sampleName;
  const evalDataset = dataset;

  const fileSha256 = fileBytes ? sha256Hex(fileBytes) : undefined;
  const datasetSha256 = computeDatasetFingerprint(rawDataset ?? dataset);
  const evalDatasetSha256 = rawDataset ? computeDatasetFingerprint(evalDataset) : datasetSha256;
  const recipeSha256 = computeRecipeFingerprint({
    gates,
    transforms,
    compensation,
    unmixing,
    excludeQc,
    qcConfig,
    rootMask,
  });

  const baseline = evaluateGateDag(evalDataset, gates, { transforms, rootMask });
  const gateIds = gates.map((g) => g.id);

  // 0. Raw fileBytes replay (when raw bytes are provided, re-parse via parseFcs/parseLmd
  //    and re-apply compensation/unmixing instead of blindly trusting the caller's pre-parsed dataset)
  let rawBytesReplay: ReproducibilityCheckSummary | undefined;
  let replayEvalDataset: FcsDataset = evalDataset;
  if (fileBytes) {
    try {
      const parsedFcs = parseFcs(fileBytes);
      let replayedRaw = parsedFcs;
      if (parsedFcs.extraDatasets && parsedFcs.extraDatasets.length > 0) {
        const parsedSha = computeDatasetFingerprint(parsedFcs);
        if (parsedSha !== datasetSha256) {
          replayedRaw = parseLmd(fileBytes).primary;
        }
      }

      const replayedRawSha256 = computeDatasetFingerprint(replayedRaw);
      const rawAlreadyComp = /^(true|1)$/i.test(
        String(
          replayedRaw.keywords.FLOWCYTO_COMPENSATED ??
            replayedRaw.keywords.$FLOWCYTO_COMPENSATED ??
            '',
        ).trim(),
      );
      const rawAlreadyUnmixed = /^(true|1)$/i.test(
        String(replayedRaw.keywords.FLOWCYTO_UNMIXED ?? '').trim(),
      );
      const rawBatchNorm = Boolean(replayedRaw.keywords.FLOWCYTO_BATCH_NORMALIZED);

      let replayedEval: FcsDataset = replayedRaw;
      if (!rawBatchNorm) {
        if (unmixing && !rawAlreadyUnmixed) {
          replayedEval = unmixSpectral(replayedRaw, unmixing).dataset;
        } else if (compensation && !rawAlreadyComp) {
          replayedEval = applyCompensation(replayedRaw, compensation);
        }
      }

      const replayedEvalSha256 = computeDatasetFingerprint(replayedEval);
      const channelsMatch =
        replayedEval.channels.length === evalDataset.channels.length &&
        replayedEval.channels.every((c, idx) => c.name === evalDataset.channels[idx]?.name);
      const rawShaMatches = rawDataset ? replayedRawSha256 === datasetSha256 : true;
      const evalShaMatches = replayedEvalSha256 === evalDatasetSha256;

      if (!rawShaMatches || !evalShaMatches || replayedEval.eventCount !== evalDataset.eventCount || !channelsMatch) {
        let measuredDrift = Math.abs(replayedEval.eventCount - evalDataset.eventCount);
        try {
          if (channelsMatch) {
            const replayMask =
              rootMask && rootMask.length === replayedEval.eventCount ? rootMask : undefined;
            const replayEv = evaluateGateDag(replayedEval, gates, {
              transforms,
              rootMask: replayMask,
            });
            const cmp = compareEvaluations(
              baseline.counts,
              baseline.masks,
              replayEv.counts,
              replayEv.masks,
              gateIds,
            );
            measuredDrift = Math.max(measuredDrift, cmp.maxDrift);
          }
        } catch {
          // keep eventCount delta when channel layout differs
        }
        const reasons: string[] = [];
        if (replayedEval.eventCount !== evalDataset.eventCount) {
          reasons.push(
            `eventCount mismatch (replayed=${replayedEval.eventCount} vs dataset=${evalDataset.eventCount})`,
          );
        }
        if (!channelsMatch) {
          reasons.push(
            `channel layout mismatch (replayed=${replayedEval.channels.length} vs dataset=${evalDataset.channels.length})`,
          );
        }
        if (!rawShaMatches) {
          reasons.push(
            `raw dataset SHA-256 mismatch (replayed=${replayedRawSha256.slice(0, 12)} vs expected=${datasetSha256.slice(0, 12)})`,
          );
        }
        if (!evalShaMatches) {
          reasons.push(
            `evaluated dataset SHA-256 mismatch (replayed=${replayedEvalSha256.slice(0, 12)} vs expected=${evalDatasetSha256.slice(0, 12)})`,
          );
        }
        rawBytesReplay = {
          passed: false,
          checkedGates: gateIds.length,
          maxEventDrift: measuredDrift,
          detail: `Replayed raw fileBytes did not match provided dataset: ${reasons.join('; ')}`,
        };
      } else {
        replayEvalDataset = replayedEval;
        const replayEv = evaluateGateDag(replayedEval, gates, { transforms, rootMask });
        const cmp = compareEvaluations(
          baseline.counts,
          baseline.masks,
          replayEv.counts,
          replayEv.masks,
          gateIds,
        );
        const ok =
          cmp.maxDrift === 0 &&
          cmp.maskMismatchGates.length === 0 &&
          cmp.missingGates.length === 0;
        rawBytesReplay = {
          passed: ok,
          checkedGates: gateIds.length,
          maxEventDrift: cmp.maxDrift,
          detail: ok
            ? `Re-parsed raw fileBytes matched dataset SHA-256 with 0-event, bit-identical gate masks`
            : `Replayed fileBytes gate mismatch: max drift ${cmp.maxDrift}, missing=${cmp.missingGates.length}, maskDiff=${cmp.maskMismatchGates.length}`,
        };
      }
    } catch (err) {
      rawBytesReplay = {
        passed: false,
        checkedGates: gateIds.length,
        maxEventDrift: -1,
        detail: `Raw fileBytes parse/replay failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  // 1. Repeated independent evaluations (using freshly re-parsed dataset whenever fileBytes were supplied)
  let deterministicRepeat: ReproducibilityCheckSummary;
  if (rawBytesReplay && !rawBytesReplay.passed) {
    deterministicRepeat = {
      passed: false,
      checkedGates: gateIds.length,
      maxEventDrift: rawBytesReplay.maxEventDrift,
      detail: `Repeat verification failed raw fileBytes replay: ${rawBytesReplay.detail}`,
    };
  } else {
    let repeatMaxDrift = 0;
    let repeatMaskMismatch = 0;
    for (let r = 1; r < repeats; r++) {
      const again = evaluateGateDag(replayEvalDataset, gates, { transforms, rootMask });
      const cmp = compareEvaluations(
        baseline.counts,
        baseline.masks,
        again.counts,
        again.masks,
        gateIds,
      );
      repeatMaxDrift = Math.max(repeatMaxDrift, cmp.maxDrift);
      repeatMaskMismatch += cmp.maskMismatchGates.length + cmp.missingGates.length;
    }
    deterministicRepeat = {
      passed: repeatMaxDrift === 0 && repeatMaskMismatch === 0,
      checkedGates: gateIds.length,
      maxEventDrift: repeatMaxDrift,
      detail:
        repeatMaxDrift === 0 && repeatMaskMismatch === 0
          ? `0-event, bit-identical masks across ${repeats} independent runs${fileBytes ? ' (replayed from raw fileBytes)' : ''}`
          : `Drift detected (max ${repeatMaxDrift} events, ${repeatMaskMismatch} mask mismatches)`,
    };
  }

  // 2. .flowcyto.json roundtrip check
  let workspaceJsonRoundtrip: ReproducibilityCheckSummary;
  try {
    const baseWs = workspace
      ? {
          ...workspace,
          gates: [...gates],
          transforms: { ...transforms },
          compensationMatrices: compensation ? [compensation] : workspace.compensationMatrices,
          unmixingModels: unmixing ? [unmixing] : workspace.unmixingModels,
        }
      : {
          ...createEmptyWorkspace('Reproducibility Audit'),
          gates: [...gates],
          transforms: { ...transforms },
          compensationMatrices: compensation ? [compensation] : [],
          unmixingModels: unmixing ? [unmixing] : [],
        };
    const serialized = serializeWorkspaceJson(baseWs);
    const reparsed = parseWorkspaceJson(serialized);
    const wsEval = evaluateGateDag(replayEvalDataset, reparsed.gates, {
      transforms: reparsed.transforms,
      rootMask,
    });
    const cmp = compareEvaluations(
      baseline.counts,
      baseline.masks,
      wsEval.counts,
      wsEval.masks,
      gateIds,
    );
    const ok = cmp.maxDrift === 0 && cmp.maskMismatchGates.length === 0 && cmp.missingGates.length === 0;
    workspaceJsonRoundtrip = {
      passed: ok,
      checkedGates: gateIds.length,
      maxEventDrift: cmp.maxDrift,
      detail: ok
        ? `0-event drift after .flowcyto.json serialize -> parse (${gateIds.length} gates)`
        : `Roundtrip mismatch: max drift ${cmp.maxDrift}, missing=${cmp.missingGates.length}, maskDiff=${cmp.maskMismatchGates.length}`,
    };
  } catch (err) {
    workspaceJsonRoundtrip = {
      passed: false,
      checkedGates: gateIds.length,
      maxEventDrift: -1,
      detail: `Workspace JSON roundtrip failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // 3. ISAC Gating-ML 2.0 roundtrip check
  let gatingMlRoundtrip: ReproducibilityCheckSummary;
  try {
    const xml = writeGatingMl(gates, transforms);
    const parsedMl = parseGatingMl(xml);
    const mlEval = evaluateGateDag(replayEvalDataset, parsedMl.gates, {
      transforms: parsedMl.transforms,
      rootMask,
    });
    const cmp = compareEvaluations(
      baseline.counts,
      baseline.masks,
      mlEval.counts,
      mlEval.masks,
      gateIds,
    );
    const ok = cmp.maxDrift === 0 && cmp.maskMismatchGates.length === 0 && cmp.missingGates.length === 0;
    gatingMlRoundtrip = {
      passed: ok,
      checkedGates: gateIds.length,
      maxEventDrift: cmp.maxDrift,
      detail: ok
        ? `0-event drift after Gating-ML 2.0 XML write -> parse (${gateIds.length} gates)`
        : `Gating-ML roundtrip mismatch: max drift ${cmp.maxDrift}, missing=${cmp.missingGates.length}, maskDiff=${cmp.maskMismatchGates.length}`,
    };
  } catch (err) {
    gatingMlRoundtrip = {
      passed: false,
      checkedGates: gateIds.length,
      maxEventDrift: -1,
      detail: `Gating-ML 2.0 roundtrip failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const rootTotal = baseline.counts.get('root') ?? evalDataset.eventCount;
  const populations: ReproducibilityPopulationRow[] = gates.map((g) => {
    const count = baseline.counts.get(g.id) ?? 0;
    const parentCount = baseline.counts.get(g.parentId ?? 'root') ?? rootTotal;
    return {
      gateId: g.id,
      gateName: g.name,
      parentId: g.parentId,
      count,
      pctParent: parentCount > 0 ? Number(((count / parentCount) * 100).toFixed(4)) : 0,
      pctTotal: rootTotal > 0 ? Number(((count / rootTotal) * 100).toFixed(4)) : 0,
    };
  });

  const passed =
    deterministicRepeat.passed &&
    workspaceJsonRoundtrip.passed &&
    gatingMlRoundtrip.passed &&
    (rawBytesReplay ? rawBytesReplay.passed : true);

  const summary = passed
    ? `PASS: ${sampleName} (${evalDataset.eventCount} events, ${gates.length} gates) verified with 0-event drift across ${repeats} runs, .flowcyto.json, and Gating-ML 2.0 (recipe ${recipeSha256.slice(0, 12)})`
    : `FAIL: ${sampleName} failed reproducibility audit (${[
        rawBytesReplay && !rawBytesReplay.passed ? 'raw-bytes-replay' : null,
        !deterministicRepeat.passed ? 'repeat' : null,
        !workspaceJsonRoundtrip.passed ? 'workspace-json' : null,
        !gatingMlRoundtrip.passed ? 'gatingml' : null,
      ]
        .filter(Boolean)
        .join(', ')})`;

  return {
    passed,
    sampleName,
    eventCount: evalDataset.eventCount,
    gateCount: gates.length,
    repeats,
    fileSha256,
    datasetSha256,
    recipeSha256,
    checks: {
      deterministicRepeat,
      workspaceJsonRoundtrip,
      gatingMlRoundtrip,
      ...(rawBytesReplay ? { rawBytesReplay } : {}),
    },
    populations,
    summary,
  };
}
