import {
  DEFAULT_OSI_STYLE_CONTRACT,
  exportOsiSvgPanelHandoffV2,
  sha256Hex,
  type OsiHandoffV2Envelope,
  type PopulationStats,
  type SampleMetadataRow,
} from '@flowcyto/cyto-core';
import {
  APP_VERSION,
  bytesToBase64,
  getOsiHost,
  isStrictOfflineDesktop,
  openSigCurveWebDesktop,
  osiCreateHandoff,
  sanitizeOsiBridgeLabel,
  sendToSigCurveDesktop,
  triggerHaptic,
  type SigCurveSendResult,
} from './desktop';

export const OSI_HANDOFF_PROTOCOL = 'osi-handoff-v2' as const;
export const SIGCURVE_HANDOFF_PROTOCOL = 'sigcurve-handoff-v1' as const;
export const SIGCURVE_BROADCAST_CHANNEL = 'biosuite-handoff-v1';
export const DEFAULT_SIGCURVE_WEB_URL = 'https://jameshyojaelee.github.io/SigCurve/';
const MAX_HASH_LENGTH = 60_000;

export type OsiDesignSource = 'user_confirmed' | 'inferred_from_filename';
export type OsiStudySampleRole =
  | 'test'
  | 'control_baseline'
  | 'control_treatment'
  | 'fmo'
  | 'unstained'
  | 'qc_anchor'
  | 'excluded';

export interface OsiDesignSample {
  sampleId: string;
  unitId: string;
  condition: string;
  batch?: string;
  cage?: string;
  timepoint?: string;
  technicalRepOf?: string;
  role?: OsiStudySampleRole;
  exclusionReason?: string;
}

export interface OsiDesignEnvelope {
  schemaVersion?: 'design.v1';
  experimentalUnit: string;
  unitVsCondition: 'nested' | 'crossed';
  source: OsiDesignSource;
  samples: OsiDesignSample[];
}

export interface OsiHandoffSampleMetadata {
  sampleId: string;
  unitId?: string;
  biologicalReplicateId?: string;
  donor?: string;
  condition: string;
  batch?: string;
  cage?: string;
  timepoint?: string;
  technicalRepOf?: string;
  qcPassed?: boolean;
  role?: OsiStudySampleRole;
}

export interface OsiVisualAssetV2 {
  artifactId?: string;
  payloadContract: 'osi.panel.svg/1' | 'osi.panel.svg-raster/1' | 'osi.panel.png/1';
  label: string;
  vaultUri?: string;
  fileName?: string;
  mimeType: string;
  rawSha256: string;
  cleanSha256?: string;
  widthMm?: number;
  heightMm?: number;
}

export interface OsiHandoffProvenance {
  sha256?: string;
  sourceSha256?: string;
  sourceUri?: string;
  sourceRev?: string;
  appVersion?: string;
  recipeSha256?: string;
  rawInputSha256s?: string[];
  attachedFiles?: string[];
  reproScriptSha256?: string;
  runId?: string;
  designRef?: string;
}

export interface SigCurveHandoffTable {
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

export interface SigCurveConditionAssignment {
  sampleName: string;
  condition: string;
  donor?: string;
  biologicalReplicateId?: string;
  unitId?: string;
  batch?: string;
  timepoint?: string;
}

/**
 * Strict wire-compatible payload matching SigCurve's `.strict()` `SuiteHandoffPayloadSchema` (P0-XS-5).
 */
export interface SigCurveSuiteHandoffV1 {
  protocol: 'osi-handoff-v2';
  sourceApp: 'flowcyto';
  sourceVersion: string;
  handoffId: string;
  sentAt: string;
  studyTitle: string;
  metricChannel?: string;
  payloadContract?: 'osi.table/1';
  tables: SigCurveHandoffTable[];
  conditionAssignments?: SigCurveConditionAssignment[];
  sampleMetadata?: OsiHandoffSampleMetadata[];
  design: OsiDesignEnvelope;
  provenance: OsiHandoffProvenance;
  visualAssets?: OsiVisualAssetV2[];
  pzfxXml?: string;
}

function stableSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

/** Deterministic RFC-4122 UUIDv4-formatted handoffId per study/workspace so re-sending updates SigCurve tables in-place. */
export function stableHandoffId(
  workspaceId: string | undefined,
  fixture: string,
  sampleNames: string[],
): string {
  const seed = `${workspaceId?.trim() || 'workspace'}:${fixture}:${sampleNames.join('|')}`;
  const words = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35];
  for (let i = 0; i < seed.length; i++) {
    const ch = seed.charCodeAt(i);
    const lane = i & 3;
    words[lane] = Math.imul(words[lane] ^ ch, 0x01000193) >>> 0;
    words[(lane + 1) & 3] = (words[(lane + 1) & 3] + words[lane] + i) >>> 0;
  }
  const bytes = new Uint8Array(16);
  const dv = new DataView(bytes.buffer);
  for (let w = 0; w < 4; w++) dv.setUint32(w * 4, words[w], false);
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // UUIDv4 version nibble
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function isPrimaryBiologicalSampleRole(role: OsiStudySampleRole): boolean {
  return role === 'test' || role === 'control_baseline' || role === 'control_treatment';
}

function buildCanonicalUniqueRowIds(
  rawRowTitles: readonly string[],
  sampleStats?: ReadonlyArray<{ sampleId: string; sampleName: string }>,
): string[] {
  const counts = new Map<string, number>();
  for (const raw of rawRowTitles) {
    const base = raw.trim().slice(0, 128) || 'Sample';
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  const used = new Set<string>();
  return rawRowTitles.map((raw, idx) => {
    const base = raw.trim().slice(0, 128) || 'Sample';
    const statId = sampleStats?.[idx]?.sampleId?.trim();
    let candidate = base;
    if ((counts.get(base) ?? 0) > 1 && statId && statId !== base) {
      candidate = statId.slice(0, 128);
    }
    if (used.has(candidate)) {
      let suffix = 2;
      while (true) {
        const tail = `_${suffix}`;
        const next = `${candidate.slice(0, Math.max(1, 128 - tail.length))}${tail}`;
        if (!used.has(next)) {
          candidate = next;
          break;
        }
        suffix++;
      }
    }
    used.add(candidate);
    return candidate;
  });
}

function normalizeStudySampleRole(rawRole?: string): OsiStudySampleRole {
  switch (rawRole) {
    case 'test':
    case 'control_baseline':
    case 'control_treatment':
    case 'fmo':
    case 'unstained':
    case 'qc_anchor':
    case 'excluded':
      return rawRole;
    case 'control':
      return 'control_baseline';
    case 'single_stain':
      return 'qc_anchor';
    default:
      return 'test';
  }
}

/**
 * Conservatively infer condition/donor metadata from sample names (e.g., "Healthy Donor 1" / "Stimulated Donor 1")
 * ONLY when >= 2 distinct conditions appear cleanly; returns undefined otherwise (never fabricates groups).
 */
export function inferConditionAssignments(sampleNames: string[]): SigCurveConditionAssignment[] | undefined {
  if (sampleNames.length < 2) return undefined;
  const parsed: SigCurveConditionAssignment[] = [];
  const conditions = new Set<string>();

  for (const sampleName of sampleNames) {
    const clean = sampleName.replace(/\.(fcs|lmd)$/i, '').trim();
    const donorMatch = /\b(donor\s*[\w-]+|d\d+|patient\s*[\w-]+|subject\s*[\w-]+|mouse\s*[\w-]+)\b/i.exec(clean);
    const repMatch = /(?:[\s_-]+(?:rep|r)?(\d+))$/i.exec(clean);
    let condition = clean;
    let donor: string | undefined;

    if (donorMatch) {
      donor = donorMatch[1].replace(/\s+/g, ' ').trim();
      condition = clean
        .replace(donorMatch[0], '')
        .replace(/^[\s_-]+|[\s_-]+$/g, '')
        .replace(/\s+/g, ' ');
    } else if (repMatch && clean.length > repMatch[0].length) {
      condition = clean.slice(0, clean.length - repMatch[0].length).trim();
    }

    if (!condition) condition = clean;
    conditions.add(condition);
    parsed.push({ sampleName, condition, ...(donor ? { donor } : {}) });
  }

  if (conditions.size < 2 || (conditions.size === sampleNames.length && !parsed.some((p) => p.donor))) {
    return undefined;
  }
  return parsed;
}

export function buildSigCurveHandoff(args: {
  handoffId: string;
  studyTitle: string;
  metricChannel: string;
  groupTable: { headers: string[]; rows: Array<Array<string | number>> };
  pzfxXml?: string;
  /** Confirmed workspace metadata rows (when present, tags design.source = 'user_confirmed'). */
  sampleMetadata?: readonly SampleMetadataRow[];
  /** Full per-sample population stats to preserve counts, % total, gMFI, rSD, hierarchy & mask digests. */
  sampleStats?: ReadonlyArray<{
    sampleId: string;
    sampleName: string;
    role?: string;
    qcPassed?: boolean;
    stats: readonly PopulationStats[];
  }>;
  workspaceId?: string;
  workspaceUri?: string;
  recipeSha256?: string;
  rawInputSha256s?: Record<string, string> | string[];
  qcFilterApplied?: boolean;
  visualAssets?: OsiVisualAssetV2[];
}): SigCurveSuiteHandoffV1 {
  const { handoffId, studyTitle, metricChannel, groupTable, pzfxXml } = args;
  const rawRowTitles = groupTable.rows.map((r) => String(r[0] ?? 'Sample'));
  // Ensure sampleId consistency across rowTitles, design.samples, sampleMetadata, and conditionAssignments (P2-2)
  const rowTitles = buildCanonicalUniqueRowIds(rawRowTitles, args.sampleStats);
  const pctCols: SigCurveHandoffTable['columns'] = [];
  const mfiCols: SigCurveHandoffTable['columns'] = [];

  for (let colIdx = 1; colIdx < groupTable.headers.length; colIdx++) {
    const header = groupTable.headers[colIdx];
    const values = groupTable.rows.map((r) => {
      const v = r[colIdx];
      return typeof v === 'number' && Number.isFinite(v) ? (Object.is(v, -0) ? 0 : v) : null;
    });
    if (!values.some((v) => v !== null)) continue;

    if (header.endsWith(' % Parent')) {
      const popName = header.slice(0, -' % Parent'.length).trim();
      pctCols.push({
        id: `pct-${stableSlug(popName) || colIdx}-${colIdx}`,
        name: popName,
        values,
      });
    } else if (header.includes(' MFI (')) {
      const popName = header.slice(0, header.indexOf(' MFI (')).trim();
      mfiCols.push({
        id: `mfi-${stableSlug(popName) || colIdx}-${colIdx}`,
        name: popName,
        values,
      });
    }
  }

  const tables: SigCurveHandoffTable[] = [];
  if (pctCols.length > 0) {
    tables.push({
      id: 'fc-pct-parent',
      title: 'Populations — % Parent',
      yTitle: '% of Parent',
      yUnits: '%',
      kind: 'column',
      rowTitles,
      columns: pctCols,
    });
  }
  if (mfiCols.length > 0) {
    tables.push({
      id: 'fc-mfi',
      title: `Populations — MFI (${metricChannel})`,
      yTitle: `MFI (${metricChannel})`,
      yUnits: 'RFU',
      kind: 'column',
      rowTitles,
      columns: mfiCols,
    });
  }

  if (tables.length === 0) {
    throw new Error('No population statistics available to send to SigCurve. Draw or load at least one gate first.');
  }

  // P0-FC-8 & P0-XS-5: Explicit user_confirmed vs inferred_from_filename design provenance strictly matching SigCurve
  const metaByKey = new Map<string, SampleMetadataRow>();
  for (const m of args.sampleMetadata ?? []) {
    if (m.sampleId) metaByKey.set(m.sampleId, m);
    if (m.sampleName) metaByKey.set(m.sampleName, m);
  }
  const hasConfirmedMetadata =
    (args.sampleMetadata?.length ?? 0) > 0 &&
    rawRowTitles.some((name, idx) =>
      Boolean(
        (
          metaByKey.get(args.sampleStats?.[idx]?.sampleId ?? name) ??
          metaByKey.get(name) ??
          metaByKey.get(rowTitles[idx])
        )?.condition?.trim(),
      ),
    );

  const inferred = inferConditionAssignments(rawRowTitles);
  const designSource: OsiDesignSource = hasConfirmedMetadata
    ? 'user_confirmed'
    : 'inferred_from_filename';

  const designSamples: OsiDesignSample[] = [];
  const sampleMetadataOut: OsiHandoffSampleMetadata[] = [];
  const conditionsPerUnit = new Map<string, Set<string>>();
  // Link repeated (unitId, condition) primary biological replicate tubes via technicalRepOf (P1-3)
  const primaryParentByUnitCond = new Map<string, string>();

  rowTitles.forEach((canonicalSampleId, idx) => {
    const rawSampleName = rawRowTitles[idx] ?? canonicalSampleId;
    const sampleStat = args.sampleStats?.[idx];
    const meta =
      metaByKey.get(sampleStat?.sampleId ?? rawSampleName) ??
      metaByKey.get(rawSampleName) ??
      metaByKey.get(canonicalSampleId);
    const inf = inferred?.[idx];
    const condition = (
      hasConfirmedMetadata
        ? meta?.condition?.trim() || 'Unassigned'
        : inf?.condition ?? 'Unassigned'
    ).slice(0, 128);
    const donor = hasConfirmedMetadata ? meta?.donor?.trim() : inf?.donor?.trim();
    const unitId = (donor || canonicalSampleId).slice(0, 128);
    const qcPassed = sampleStat?.qcPassed ?? meta?.qcPassed;
    const rawRole = normalizeStudySampleRole(sampleStat?.role ?? meta?.role);
    const role: OsiStudySampleRole = qcPassed === false ? 'excluded' : rawRole;
    const exclusionReason = qcPassed === false ? 'qc_failed' : undefined;

    let technicalRepOf: string | undefined;
    if (isPrimaryBiologicalSampleRole(role)) {
      const condSet = conditionsPerUnit.get(unitId) ?? new Set<string>();
      condSet.add(condition);
      conditionsPerUnit.set(unitId, condSet);

      const ucKey = `${unitId}\u0000${condition}`;
      const primaryId = primaryParentByUnitCond.get(ucKey);
      if (primaryId === undefined) {
        primaryParentByUnitCond.set(ucKey, canonicalSampleId);
      } else {
        technicalRepOf = primaryId;
      }
    }

    designSamples.push({
      sampleId: canonicalSampleId,
      unitId,
      condition,
      ...(meta?.batch ? { batch: meta.batch.slice(0, 128) } : {}),
      ...(meta?.timepoint ? { timepoint: meta.timepoint.slice(0, 128) } : {}),
      ...(technicalRepOf ? { technicalRepOf } : {}),
      ...(exclusionReason ? { exclusionReason } : {}),
      role,
    });

    sampleMetadataOut.push({
      sampleId: canonicalSampleId,
      unitId,
      ...(donor ? { donor: donor.slice(0, 128), biologicalReplicateId: donor.slice(0, 128) } : {}),
      condition,
      ...(meta?.batch ? { batch: meta.batch.slice(0, 128) } : {}),
      ...(meta?.timepoint ? { timepoint: meta.timepoint.slice(0, 128) } : {}),
      ...(technicalRepOf ? { technicalRepOf } : {}),
      ...(qcPassed !== undefined ? { qcPassed } : {}),
      role,
    });
  });

  const isCrossed = [...conditionsPerUnit.values()].some((s) => s.size > 1);
  // Exclude QC-failed (`qcPassed === false`) and `role === 'excluded'` samples from conditionAssignments
  // so they can never leak into SigCurve inferential statistics (Loop 13 P0-1).
  const conditionAssignments: SigCurveConditionAssignment[] | undefined = hasConfirmedMetadata
    ? sampleMetadataOut
        .filter((s) => s.role !== 'excluded' && s.qcPassed !== false)
        .map((s) => ({
          sampleName: s.sampleId,
          condition: s.condition,
          ...(s.donor ? { donor: s.donor, biologicalReplicateId: s.donor } : {}),
          ...(s.unitId ? { unitId: s.unitId } : {}),
          ...(s.batch ? { batch: s.batch } : {}),
          ...(s.timepoint ? { timepoint: s.timepoint } : {}),
        }))
    : inferred
        ?.map((row, idx) => ({ row, meta: sampleMetadataOut[idx], idx }))
        .filter(({ meta }) => meta?.role !== 'excluded' && meta?.qcPassed !== false)
        .map(({ row, idx }) => ({
          sampleName: rowTitles[idx] ?? row.sampleName,
          condition: row.condition,
          ...(row.donor ? { donor: row.donor } : {}),
        }));

  const rawDigests: string[] = Array.isArray(args.rawInputSha256s)
    ? args.rawInputSha256s.filter((h) => /^[0-9a-f]{64}$/i.test(h)).map((h) => h.toLowerCase())
    : args.rawInputSha256s
      ? Object.values(args.rawInputSha256s)
          .filter((h) => /^[0-9a-f]{64}$/i.test(h))
          .map((h) => h.toLowerCase())
      : [];

  const provenance: OsiHandoffProvenance = {
    appVersion: APP_VERSION,
    ...(args.workspaceId ? { runId: `${args.workspaceId}${args.qcFilterApplied ? ':qc-filtered' : ''}`.slice(0, 128) } : {}),
    ...(args.workspaceUri ? { sourceUri: args.workspaceUri.slice(0, 512) } : {}),
    ...(args.recipeSha256 && /^[0-9a-f]{64}$/i.test(args.recipeSha256)
      ? { recipeSha256: args.recipeSha256.toLowerCase() }
      : {}),
    ...(rawDigests.length > 0 ? { rawInputSha256s: rawDigests } : {}),
  };

  return {
    protocol: OSI_HANDOFF_PROTOCOL,
    sourceApp: 'flowcyto',
    sourceVersion: APP_VERSION,
    handoffId,
    sentAt: new Date().toISOString(),
    studyTitle,
    metricChannel,
    payloadContract: 'osi.table/1',
    tables,
    ...(conditionAssignments ? { conditionAssignments } : {}),
    sampleMetadata: sampleMetadataOut,
    design: {
      schemaVersion: 'design.v1',
      experimentalUnit: sampleMetadataOut.some((s) => Boolean(s.donor)) ? 'donor' : 'sample',
      unitVsCondition: isCrossed ? 'crossed' : 'nested',
      source: designSource,
      samples: designSamples,
    },
    provenance,
    ...(args.visualAssets && args.visualAssets.length > 0 ? { visualAssets: args.visualAssets } : {}),
    ...(pzfxXml ? { pzfxXml } : {}),
  };
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function deflateRaw(input: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === 'undefined') {
    throw new Error('CompressionStream("deflate-raw") is unavailable in this browser.');
  }
  const cs = new CompressionStream('deflate-raw');
  const outPromise = new Response(cs.readable).arrayBuffer();
  const writer = cs.writable.getWriter();
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  await writer.write(copy);
  await writer.close();
  const buf = await outPromise;
  return new Uint8Array(buf);
}

/**
 * Encodes a SigCurve handoff payload (omitting bulky pzfxXml) as `z1.<base64url(rawDeflate(json))>`
 * matching SigCurve's `fflate.inflateSync` URL-hash receiver contract.
 */
export async function encodeSigCurveHandoffHash(payload: SigCurveSuiteHandoffV1): Promise<string> {
  const { pzfxXml: _omit, ...compact } = payload;
  const rawBytes = new TextEncoder().encode(JSON.stringify(compact));
  const deflated = await deflateRaw(rawBytes);
  const encoded = `z1.${toBase64Url(deflated)}`;
  if (encoded.length > MAX_HASH_LENGTH) {
    throw new Error(
      `Handoff payload is too large for URL transfer (${Math.round(encoded.length / 1024)} KB > 60 KB). Use Desktop SigCurve or Prism .pzfx export instead.`,
    );
  }
  return encoded;
}

export function isHttpsOrLoopbackHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) return false;
    if (parsed.protocol === 'https:') return true;
    if (parsed.protocol === 'http:') {
      const host = parsed.hostname.toLowerCase();
      return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
    }
    return false;
  } catch {
    return false;
  }
}

export function resolveSigCurveWebBaseUrl(): string {
  try {
    const custom = localStorage.getItem('flowcyto.sigcurveUrl')?.trim();
    if (custom && isHttpsOrLoopbackHttpUrl(custom)) {
      return custom.endsWith('/') ? custom : `${custom}/`;
    }
  } catch {
    /* ignore storage errors */
  }
  return DEFAULT_SIGCURVE_WEB_URL;
}

async function tryBroadcastHandoff(payload: SigCurveSuiteHandoffV1, timeoutMs = 300): Promise<boolean> {
  if (typeof BroadcastChannel === 'undefined') return false;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const ch = new BroadcastChannel(SIGCURVE_BROADCAST_CHANNEL);
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ch.close();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    ch.onmessage = (event) => {
      const msg = event.data as { type?: string; handoffId?: string; ok?: boolean } | null;
      if (
        msg &&
        msg.type === 'suite_handoff_ack' &&
        msg.ok === true &&
        (!msg.handoffId || msg.handoffId === payload.handoffId)
      ) {
        finish(true);
      }
    };
    ch.postMessage({ type: 'suite_handoff', payload });
  });
}

export async function sendHandoffToSigCurve(payload: SigCurveSuiteHandoffV1): Promise<SigCurveSendResult> {
  // 0. OpenScienceInfra-iOS native cross-studio handoff: forward ALL top-level OSI v2 provenance & contract fields (P0-4)
  const osiHost = getOsiHost();
  if (osiHost) {
    const rawStr = JSON.stringify(payload);
    const rawBytes = new TextEncoder().encode(rawStr);
    const bytesBase64 = bytesToBase64(rawBytes);
    const payloadSha256 = sha256Hex(rawBytes);
    const rawInputSha256s = payload.provenance.rawInputSha256s ?? [];
    const sourceSha256 =
      payload.provenance.sourceSha256 ?? rawInputSha256s[0] ?? payloadSha256;
    const recipeSha256 =
      payload.provenance.recipeSha256 ?? payload.provenance.reproScriptSha256;
    const safeLabel = sanitizeOsiBridgeLabel(
      payload.studyTitle || 'FlowCyto Population Stats',
      'FlowCyto Population Stats',
    );
    const created = await osiCreateHandoff({
      fromStudio: 'flowcyto',
      toStudio: 'sigcurve',
      mimeType: 'application/vnd.sigcurve.handoff+json',
      label: safeLabel,
      fileName: `${payload.handoffId}.sigcurve.json`,
      bytesBase64,
      payloadContract: payload.payloadContract ?? 'osi.table/1',
      sourceSha256,
      rawInputSha256s,
      ...(recipeSha256 ? { recipeSha256 } : {}),
      ...(payload.provenance.runId ? { runId: payload.provenance.runId } : {}),
      ...(payload.provenance.designRef ? { designRef: payload.provenance.designRef } : {}),
      ...(payload.provenance.sourceUri ? { sourceUri: payload.provenance.sourceUri } : {}),
      ...(payload.provenance.sourceRev ? { sourceRev: payload.provenance.sourceRev } : {}),
      appVersion: payload.provenance.appVersion ?? APP_VERSION,
      styleContract: { ...DEFAULT_OSI_STYLE_CONTRACT },
      metadata: {
        handoffId: payload.handoffId,
        protocol: payload.protocol,
        payloadContract: payload.payloadContract ?? 'osi.table/1',
        metricChannel: payload.metricChannel ?? null,
        tableCount: payload.tables.length,
        designSource: payload.design.source,
      },
    });
    // Also persist plugin-local handoff copy when available
    void sendToSigCurveDesktop(rawStr).catch(() => {});
    triggerHaptic('success');
    await osiHost.openStudio('sigcurve', { handoffId: created.handoffId });
    return { delivered: true, transport: 'osi-handoff', handoffId: created.handoffId };
  }

  // 1. Desktop-to-Desktop transport (Rust loopback WS -> installed Desktop launch -> Web fallback if not strict_offline)
  if (typeof window !== 'undefined' && window.__TAURI__) {
    const res = await sendToSigCurveDesktop(JSON.stringify(payload));
    if (res && res.delivered) {
      return res;
    }
    if (await isStrictOfflineDesktop()) {
      throw new Error(
        'Blocked by Strict Offline Mode: SigCurve Desktop is not running locally and external SigCurve Web handoff is disabled.',
      );
    }
    const hash = await encodeSigCurveHandoffHash(payload);
    await openSigCurveWebDesktop(hash);
    return { delivered: true, transport: 'web-hash', handoffId: payload.handoffId };
  }

  // 2. Web-to-Web live same-origin tab sync via BroadcastChannel('biosuite-handoff-v1')
  const syncedLive = await tryBroadcastHandoff(payload, 300);
  if (syncedLive) {
    return { delivered: true, transport: 'web-broadcast', handoffId: payload.handoffId };
  }

  // 3. Web-to-Web new tab via compressed URL hash (#handoff=z1.<base64url>)
  const hash = await encodeSigCurveHandoffHash(payload);
  const url = `${resolveSigCurveWebBaseUrl()}#handoff=${hash}`;
  window.open(url, '_blank', 'noopener,noreferrer');
  return { delivered: true, transport: 'web-hash', handoffId: payload.handoffId };
}

/**
 * Validate & dispatch a FlowCyto SVG figure panel handoff (`osi.panel.svg/1` or `osi.panel.svg-raster/1`)
 * to FigSmith via the native OSI v2 handoff bridge when hosted in OpenScienceInfra, or return the
 * canonical firewall-sanitized bundle for local Vault/file save (P1-4).
 */
export async function sendSvgPanelHandoffToFigSmith(options: {
  svg: string;
  label?: string;
  fileName?: string;
  rawInputSha256s?: string[];
  recipeSha256?: string;
  runId?: string;
  designRef?: string;
}): Promise<{
  delivered: boolean;
  transport: 'osi-handoff' | 'local-bundle';
  handoffId: string;
  envelope: OsiHandoffV2Envelope;
  envelopeCanonicalJson: string;
  cleanSvg: string;
}> {
  const safeLabel = options.label
    ? sanitizeOsiBridgeLabel(options.label, 'FlowCyto Cytometry Panel')
    : undefined;
  const bundle = exportOsiSvgPanelHandoffV2({
    svg: options.svg,
    toApp: 'figsmith',
    fileName: options.fileName ?? 'flowcyto-panel.svg',
    label: safeLabel,
    rawInputSha256s: options.rawInputSha256s,
    reproScriptSha256: options.recipeSha256,
    runId: options.runId,
    designRef: options.designRef,
  });

  const osiHost = getOsiHost();
  if (osiHost) {
    const created = await osiCreateHandoff({
      fromStudio: 'flowcyto',
      toStudio: 'figsmith',
      mimeType: bundle.envelope.mimeType,
      label: bundle.envelope.label,
      fileName: bundle.envelope.fileName,
      bytesBase64: bytesToBase64(bundle.payloadBytes),
      payloadContract: bundle.envelope.payloadContract,
      cleanSha256: bundle.envelope.cleanSha256,
      sourceSha256: bundle.envelope.provenance.sourceSha256,
      rawInputSha256s: bundle.envelope.provenance.rawInputSha256s,
      ...(bundle.envelope.provenance.reproScriptSha256
        ? { recipeSha256: bundle.envelope.provenance.reproScriptSha256 }
        : {}),
      ...(bundle.envelope.provenance.runId ? { runId: bundle.envelope.provenance.runId } : {}),
      ...(bundle.envelope.provenance.designRef
        ? { designRef: bundle.envelope.provenance.designRef }
        : {}),
      appVersion: APP_VERSION,
      styleContract: bundle.envelope.styleContract
        ? { ...bundle.envelope.styleContract }
        : { ...DEFAULT_OSI_STYLE_CONTRACT },
    });
    triggerHaptic('success');
    await osiHost.openStudio('figsmith', { handoffId: created.handoffId });
    return {
      delivered: true,
      transport: 'osi-handoff',
      handoffId: created.handoffId,
      envelope: bundle.envelope,
      envelopeCanonicalJson: bundle.envelopeCanonicalJson,
      cleanSvg: bundle.payload,
    };
  }

  return {
    delivered: false,
    transport: 'local-bundle',
    handoffId: bundle.envelope.handoffId,
    envelope: bundle.envelope,
    envelopeCanonicalJson: bundle.envelopeCanonicalJson,
    cleanSvg: bundle.payload,
  };
}
