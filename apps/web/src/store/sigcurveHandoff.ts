import {
  APP_VERSION,
  bytesToBase64,
  getOsiHost,
  openSigCurveWebDesktop,
  osiCreateHandoff,
  sendToSigCurveDesktop,
  triggerHaptic,
  type SigCurveSendResult,
} from './desktop';

export const SIGCURVE_HANDOFF_PROTOCOL = 'sigcurve-handoff-v1' as const;
export const SIGCURVE_BROADCAST_CHANNEL = 'biosuite-handoff-v1';
export const DEFAULT_SIGCURVE_WEB_URL = 'https://jameshyojaelee.github.io/SigCurve/';
const MAX_HASH_LENGTH = 60_000;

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
}

export interface SigCurveSuiteHandoffV1 {
  protocol: 'sigcurve-handoff-v1';
  sourceApp: 'FlowCyto';
  sourceVersion: string;
  handoffId: string;
  sentAt: string;
  studyTitle: string;
  metricChannel?: string;
  tables: SigCurveHandoffTable[];
  conditionAssignments?: SigCurveConditionAssignment[];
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

/** Deterministic handoffId per study/workspace so re-sending updates SigCurve tables in-place. */
export function stableHandoffId(workspaceId: string | undefined, fixture: string, sampleNames: string[]): string {
  if (workspaceId && workspaceId.trim().length > 0 && fixture === 'local') {
    return `fc-${stableSlug(workspaceId) || 'local'}`;
  }
  const seed = `${fixture}:${sampleNames.join('|')}`;
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `fc-${stableSlug(fixture) || 'study'}-${(h >>> 0).toString(36)}`;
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

  if (conditions.size < 2 || conditions.size === sampleNames.length && !parsed.some((p) => p.donor)) {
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
}): SigCurveSuiteHandoffV1 {
  const { handoffId, studyTitle, metricChannel, groupTable, pzfxXml } = args;
  const rowTitles = groupTable.rows.map((r) => String(r[0] ?? 'Sample'));
  const pctCols: SigCurveHandoffTable['columns'] = [];
  const mfiCols: SigCurveHandoffTable['columns'] = [];

  for (let colIdx = 1; colIdx < groupTable.headers.length; colIdx++) {
    const header = groupTable.headers[colIdx];
    const values = groupTable.rows.map((r) => {
      const v = r[colIdx];
      return typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(4)) : null;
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

  const conditionAssignments = inferConditionAssignments(rowTitles);
  return {
    protocol: SIGCURVE_HANDOFF_PROTOCOL,
    sourceApp: 'FlowCyto',
    sourceVersion: APP_VERSION,
    handoffId,
    sentAt: new Date().toISOString(),
    studyTitle,
    metricChannel,
    tables,
    ...(conditionAssignments ? { conditionAssignments } : {}),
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

function resolveSigCurveWebBaseUrl(): string {
  try {
    const custom = localStorage.getItem('flowcyto.sigcurveUrl')?.trim();
    if (custom && /^https?:\/\//i.test(custom)) {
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
  // 0. OpenScienceInfra-iOS native cross-studio handoff (1-tap FlowCyto -> SigCurve)
  const osiHost = getOsiHost();
  if (osiHost) {
    const hasPzfx = typeof payload.pzfxXml === 'string' && payload.pzfxXml.length > 0;
    const rawStr = hasPzfx ? payload.pzfxXml! : JSON.stringify(payload);
    const bytesBase64 = bytesToBase64(new TextEncoder().encode(rawStr));
    const created = await osiCreateHandoff({
      fromStudio: 'flowcyto',
      toStudio: 'sigcurve',
      mimeType: hasPzfx ? 'application/x-prism-pzfx' : 'application/vnd.sigcurve.handoff+json',
      label: payload.studyTitle || 'FlowCyto Population Stats',
      fileName: `${payload.handoffId}.${hasPzfx ? 'pzfx' : 'sigcurve.json'}`,
      bytesBase64,
      metadata: {
        handoffId: payload.handoffId,
        protocol: payload.protocol,
        metricChannel: payload.metricChannel ?? null,
        tableCount: payload.tables.length,
      },
    });
    // Also persist plugin-local handoff copy when available
    void sendToSigCurveDesktop(JSON.stringify(payload)).catch(() => {});
    triggerHaptic('success');
    await osiHost.openStudio('sigcurve', { handoffId: created.handoffId });
    return { delivered: true, transport: 'osi-handoff', handoffId: created.handoffId };
  }

  // 1. Desktop-to-Desktop transport (Rust loopback WS -> installed Desktop launch -> Web fallback)
  if (typeof window !== 'undefined' && window.__TAURI__) {
    const res = await sendToSigCurveDesktop(JSON.stringify(payload));
    if (res && res.delivered) {
      return res;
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
