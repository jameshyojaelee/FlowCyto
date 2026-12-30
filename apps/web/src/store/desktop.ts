declare const __APP_VERSION__: string;

export const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0';
export const DOWNLOAD_PORTAL_URL = 'https://jameshyojaelee.github.io/FlowCyto/download/';
const UPDATE_CACHE_KEY = 'flowcyto:desktop-update-check';
const STUDIO_SLUG = 'flowcyto';

export interface SafeAreaInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface OsiHostContext {
  readonly schemaVersion: 1;
  readonly hostVersion: string;
  readonly platform: 'macos' | 'windows' | 'linux' | 'ios' | 'ipados';
  readonly studioSlug: string;
  readonly vaultRoot: string;
  readonly safeAreaInsets: SafeAreaInsets;
  readonly applePencilConnected: boolean;
  readonly pendingOpenFile?: string | null;
  readonly pendingHandoffId?: string | null;
  readonly returnToHub: () => void;
  readonly openStudio: (
    slug: string,
    options?: { handoffId?: string; filePath?: string },
  ) => Promise<void>;
}

export interface OsiPickedFile {
  path: string;
  name: string;
  extension: string;
  sizeBytes: number;
}

export interface OsiHandoffPayload {
  schemaVersion?: string;
  handoffId: string;
  fromStudio: string;
  toStudio: string;
  fromApp?: string;
  toApp?: string;
  mimeType: string;
  label: string;
  artifactId?: string;
  fileName: string;
  filePath: string;
  createdAtIso: string;
  payloadContract?: string;
  rawSha256?: string;
  cleanSha256?: string;
  metadata?: Record<string, unknown>;
}

export interface OsiCreateHandoffInput {
  fromStudio: string;
  toStudio: string;
  mimeType: string;
  label: string;
  fileName: string;
  bytesBase64: string;
  metadata?: Record<string, unknown>;
  payloadContract?:
    | 'osi.panel.svg/1'
    | 'osi.panel.svg-raster/1'
    | 'osi.panel.png/1'
    | 'osi.table/1'
    | 'osi.plate/1'
    | 'osi.roi/1'
    | 'osi.design/1';
  cleanSha256?: string;
  sourceSha256?: string;
  sourceUri?: string;
  sourceRev?: string;
  appVersion?: string;
  recipeSha256?: string;
  rawInputSha256s?: string[];
  runId?: string;
  designRef?: string;
  calibration?: Record<string, unknown>;
  styleContract?: Record<string, unknown>;
  attachedFiles?: Array<{
    path: string;
    name: string;
    mimeType: string;
    sha256: string;
    sizeBytes: number;
  }>;
}

function isPathLikeOsiToken(tok: string): boolean {
  if (!tok) return false;
  if (tok.includes('\\')) return true;
  if (tok.startsWith('/') || tok.startsWith('~/')) return true;
  if (tok.length >= 3 && /^[A-Za-z]$/.test(tok[0]) && tok.slice(1, 3) === ':/') return true;
  return /^file:/i.test(tok);
}

/**
 * Normalize an OSI v2 handoff label to canonical NFC, free of control characters,
 * lone UTF-16 surrogates, and absolute path/URI prefixes (`osi-core::handoff::has_absolute`).
 */
export function sanitizeOsiBridgeLabel(raw: string, fallback = 'FlowCyto Handoff'): string {
  const safeChars = Array.from(raw)
    .map((ch) => {
      const cp = ch.codePointAt(0) ?? 0;
      return cp >= 0xd800 && cp <= 0xdfff ? '\ufffd' : ch;
    })
    .join('');
  const tokens = safeChars
    .normalize('NFC')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    .replace(/\\/g, '-')
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .map((tok) => {
      let cur = tok;
      for (let pass = 0; pass < 16 && isPathLikeOsiToken(cur); pass++) {
        if (cur === '/' || cur === '~/' || /^file:\/*$/i.test(cur)) {
          cur = 'item';
          break;
        }
        if (cur.startsWith('~/')) cur = cur.slice(2);
        else if (cur.startsWith('/')) cur = cur.replace(/^\/+/, '');
        else if (cur.length >= 3 && /^[A-Za-z]$/.test(cur[0]) && cur.slice(1, 3) === ':/') {
          cur = cur.slice(3);
        } else if (/^file:/i.test(cur)) cur = cur.replace(/^file:\/*/i, '');
        else break;
      }
      return cur && !isPathLikeOsiToken(cur) ? cur : 'item';
    });
  let joined = tokens.join(' ').trim();
  if (!joined) joined = fallback;
  if (joined.length > 512) {
    let end = 512;
    const prev = joined.charCodeAt(end - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) end--;
    joined = joined.slice(0, end).trim() || fallback;
  }
  return joined;
}

export type HapticStyle = 'light' | 'medium' | 'heavy' | 'selection' | 'success' | 'warning';

declare global {
  interface Window {
    __OSI_HOST__?: OsiHostContext;
    __TAURI_INTERNALS__?: {
      invoke?: <T = unknown>(command: string, args?: Record<string, unknown>) => Promise<T>;
    };
  }
}

export function getOsiHost(): OsiHostContext | null {
  if (typeof window === 'undefined') return null;
  return window.__OSI_HOST__ ?? null;
}

export function isOsiMobileHost(): boolean {
  return getOsiHost() !== null;
}

export function initOsiMobileDocument(): OsiHostContext | null {
  const host = getOsiHost();
  if (host && typeof document !== 'undefined') {
    document.documentElement.classList.add('osi-mobile-host');
    document.body.classList.add('osi-mobile-host');
    document.documentElement.dataset.osiStudio = STUDIO_SLUG;
  }
  return host;
}

function getRawInvoke():
  | ((command: string, args: Record<string, unknown>) => Promise<unknown>)
  | null {
  if (typeof window === 'undefined') return null;
  const fn = window.__TAURI__?.core?.invoke ?? window.__TAURI_INTERNALS__?.invoke;
  return fn ? (cmd, args) => fn(cmd, args) : null;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export async function invokeOsiPlatform<T>(
  command: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const raw = getRawInvoke();
  if (!raw) throw Error(`OSI platform IPC unavailable for ${command}`);
  return (await raw(`plugin:osi-platform|${command}`, args)) as T;
}

export function triggerHaptic(style: HapticStyle = 'light'): void {
  if (!isOsiMobileHost()) return;
  void invokeOsiPlatform<void>('trigger_haptic', { style }).catch(() => {});
}

export async function listenOsiEvent<T = unknown>(
  eventName: string,
  handler: (payload: T) => void,
): Promise<() => void> {
  if (typeof window === 'undefined') return () => {};
  const listen = window.__TAURI__?.event?.listen;
  if (listen) {
    return listen<T>(eventName, (ev) => handler(ev.payload));
  }
  const domHandler = (ev: Event) => {
    handler((ev as CustomEvent<T>).detail);
  };
  window.addEventListener(eventName, domHandler);
  return () => window.removeEventListener(eventName, domHandler);
}

export async function pickFilesMobile(
  extensions = ['fcs', 'lmd', 'acs', 'wsp', 'xit', 'xml', 'flowcyto', 'json'],
  multiple = true,
): Promise<Array<{ name: string; path: string; bytes: Uint8Array }>> {
  const picked = await invokeOsiPlatform<OsiPickedFile[]>('pick_files', { extensions, multiple });
  const loaded: Array<{ name: string; path: string; bytes: Uint8Array }> = [];
  for (const item of picked ?? []) {
    const read = await invokeOsiPlatform<{ bytesBase64: string; sizeBytes: number }>(
      'vault_read_bytes',
      { path: item.path },
    );
    loaded.push({
      name: item.name,
      path: item.path,
      bytes: base64ToBytes(read.bytesBase64),
    });
  }
  return loaded;
}

export async function osiSaveOrShareFile(
  suggestedName: string,
  content: Uint8Array | string,
  mimeType = 'application/octet-stream',
): Promise<{ path: string; shared: boolean }> {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  return invokeOsiPlatform<{ path: string; shared: boolean }>('save_or_share_file', {
    suggestedName,
    bytesBase64: bytesToBase64(bytes),
    mimeType,
    anchorRect: null,
  });
}

export async function osiCreateHandoff(
  input: OsiCreateHandoffInput,
): Promise<OsiHandoffPayload> {
  const sanitizedInput: OsiCreateHandoffInput = {
    ...input,
    label: sanitizeOsiBridgeLabel(input.label),
  };
  return invokeOsiPlatform<OsiHandoffPayload>('create_handoff', { input: sanitizedInput });
}

export function isNewerVersion(latestTag: string, currentVersion: string): boolean {
  const parse = (raw: string) =>
    raw
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10));
  const a = parse(latestTag);
  const b = parse(currentVersion);
  if (a.length === 0 || b.length === 0 || a.some(Number.isNaN) || b.some(Number.isNaN)) return false;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av > bv;
  }
  return false;
}

export async function checkDesktopUpdate(
  currentVersion = APP_VERSION,
): Promise<{ version: string; url: string } | null> {
  if (typeof window === 'undefined' || !window.__TAURI__ || isOsiMobileHost()) return null;
  try {
    const cached = sessionStorage.getItem(UPDATE_CACHE_KEY);
    if (cached) {
      const parsed = JSON.parse(cached) as { tag?: string | null; checkedFor?: string };
      if (parsed.checkedFor === currentVersion) {
        if (parsed.tag && isNewerVersion(parsed.tag, currentVersion)) {
          return { version: parsed.tag.replace(/^v?/i, 'v'), url: DOWNLOAD_PORTAL_URL };
        }
        return null;
      }
    }
  } catch {
    /* Ignore sessionStorage errors in restricted contexts. */
  }
  try {
    const raw = await invoke<string | null | undefined>('check_latest_release');
    const tag = typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
    try {
      sessionStorage.setItem(UPDATE_CACHE_KEY, JSON.stringify({ tag, checkedFor: currentVersion }));
    } catch {
      /* Ignore storage quota errors. */
    }
    if (tag && isNewerVersion(tag, currentVersion)) {
      return { version: tag.replace(/^v?/i, 'v'), url: DOWNLOAD_PORTAL_URL };
    }
    return null;
  } catch {
    return null;
  }
}

export async function isStrictOfflineDesktop(): Promise<boolean> {
  if (typeof window === 'undefined' || !window.__TAURI__ || isOsiMobileHost()) return false;
  try {
    return Boolean(await invoke<boolean>('get_strict_offline_mode'));
  } catch {
    return false;
  }
}

export async function openDownloadPage(): Promise<void> {
  if (isOsiMobileHost()) return;
  if (typeof window !== 'undefined' && window.__TAURI__) {
    await invoke<void>('open_download_page');
    return;
  }
  window.open(DOWNLOAD_PORTAL_URL, '_blank', 'noopener,noreferrer');
}

export async function installSignedDesktopUpdate(): Promise<
  'installed' | 'fallback' | 'up-to-date'
> {
  if (isOsiMobileHost()) return 'fallback';
  if (typeof window === 'undefined' || !window.__TAURI__) return 'fallback';
  try {
    await invoke<void>('install_signed_update');
    return 'installed';
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith('NO_SIGNED_MANIFEST:')) return 'fallback';
    if (msg.startsWith('UP_TO_DATE:')) return 'up-to-date';
    throw err instanceof Error ? err : new Error(msg);
  }
}

export type OpenedFile = { path: string; name: string };
export type SavedFileResult = { path: string; name: string; directory?: string | null };
export type SigCurveSendResult = {
  delivered: boolean;
  transport:
    | 'desktop-ws'
    | 'desktop-launch'
    | 'fallback-web'
    | 'web-broadcast'
    | 'web-hash'
    | 'osi-handoff';
  handoffId: string;
};
export async function invoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  const raw = getRawInvoke();
  if (!raw) throw Error('Desktop command unavailable');
  const qualified =
    isOsiMobileHost() && !command.startsWith('plugin:') ? `plugin:${STUDIO_SLUG}|${command}` : command;
  return (await raw(qualified, args)) as T;
}
export async function sendToSigCurveDesktop(payloadJson: string): Promise<SigCurveSendResult> {
  return invoke<SigCurveSendResult>('send_to_sigcurve', { payloadJson });
}
export async function openSigCurveWebDesktop(hashFragment: string): Promise<void> {
  return invoke<void>('open_sigcurve_web', { hashFragment });
}
export async function saveFileDialog(args: {
  defaultName: string;
  content: Uint8Array;
  filterName?: string;
  extensions?: string[];
  initialDir?: string;
  rememberWorkspace?: boolean;
}): Promise<SavedFileResult | null | undefined> {
  if (isOsiMobileHost()) {
    const ext = args.defaultName.split('.').pop()?.toLowerCase();
    const mime =
      ext === 'json' || ext === 'flowcyto'
        ? 'application/json'
        : ext === 'svg'
          ? 'image/svg+xml'
          : ext === 'pdf'
            ? 'application/pdf'
            : ext === 'png'
              ? 'image/png'
              : ext === 'csv'
                ? 'text/csv'
                : ext === 'pzfx'
                  ? 'application/xml'
                  : 'application/octet-stream';
    const res = await osiSaveOrShareFile(args.defaultName, args.content, mime);
    return { path: res.path, name: args.defaultName, directory: null };
  }
  return invoke<SavedFileResult | null | undefined>('save_file_dialog', {
    defaultName: args.defaultName,
    contentBase64: bytesToBase64(args.content),
    filterName: args.filterName,
    extensions: args.extensions,
    initialDir: args.initialDir,
    rememberWorkspace: args.rememberWorkspace,
  });
}
export async function saveWorkspaceToPath(path: string, content: string): Promise<SavedFileResult> {
  if (isOsiMobileHost()) {
    const name = path.split(/[\\/]/).pop() || 'workspace.flowcyto.json';
    const res = await osiSaveOrShareFile(name, content, 'application/json');
    return { path: res.path, name, directory: null };
  }
  return invoke<SavedFileResult>('save_workspace_to_path', { path, content });
}
export async function openedFile({ name, path }: OpenedFile) {
  if (isOsiMobileHost()) {
    try {
      const read = await invokeOsiPlatform<{ bytesBase64: string; sizeBytes: number }>(
        'vault_read_bytes',
        { path },
      );
      return { name, path, bytes: base64ToBytes(read.bytesBase64) };
    } catch {
      /* Fall back to plugin:flowcyto|read_opened_file */
    }
  }
  const bytes = await invoke<number[] | ArrayBuffer>('read_opened_file', { path });
  return { name, path, bytes: new Uint8Array(bytes) };
}
export function watchFiles(load: (entries: OpenedFile[]) => void, warn: (message: string) => void) {
  const native = window.__TAURI__;
  let disposed = false,
    stop: (() => void) | undefined,
    stopOsi: (() => void) | undefined,
    timer = 0;
  const pending = new Map<string, OpenedFile>();
  const queue = (entries: OpenedFile[]) => {
    for (const entry of entries) pending.set(entry.path, entry);
    clearTimeout(timer);
    timer = window.setTimeout(() => {
      if (!disposed && pending.size) load([...pending.values()]);
      pending.clear();
    }, 100);
  };
  void (async () => {
    if (native?.event)
      stop = await native.event.listen<OpenedFile>('flowcyto:open-file', ({ payload }) => queue([payload]));
    if (isOsiMobileHost()) {
      stopOsi = await listenOsiEvent<{ path: string; extension?: string; targetStudio?: string }>(
        'osi:open-file',
        (payload) => {
          if (!payload?.path) return;
          if (payload.targetStudio && payload.targetStudio !== STUDIO_SLUG) return;
          const name = payload.path.split(/[\\/]/).pop() || 'sample.fcs';
          queue([{ path: payload.path, name }]);
        },
      );
      const pendingPath = getOsiHost()?.pendingOpenFile;
      if (pendingPath) {
        const name = pendingPath.split(/[\\/]/).pop() || 'sample.fcs';
        queue([{ path: pendingPath, name }]);
      }
    }
    if (disposed) {
      stop?.();
      stopOsi?.();
      return;
    }
    if (native || isOsiMobileHost()) {
      queue((await invoke<OpenedFile[]>('get_opened_files')) ?? []);
    }
  })().catch((e) => warn(String(e)));
  return () => {
    disposed = true;
    stop?.();
    stopOsi?.();
    clearTimeout(timer);
  };
}
