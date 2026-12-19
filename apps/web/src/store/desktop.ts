declare const __APP_VERSION__: string;

export const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0';
export const DOWNLOAD_PORTAL_URL = 'https://jameshyojaelee.github.io/FlowCyto/download/';
const UPDATE_CACHE_KEY = 'flowcyto:desktop-update-check';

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
  if (typeof window === 'undefined' || !window.__TAURI__) return null;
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

export async function openDownloadPage(): Promise<void> {
  if (window.__TAURI__) {
    try {
      await invoke<void>('open_download_page');
      return;
    } catch {
      /* Fall back to browser window.open if command unavailable in test harness. */
    }
  }
  window.open(DOWNLOAD_PORTAL_URL, '_blank', 'noopener,noreferrer');
}

export type OpenedFile = { path: string; name: string };
export type SavedFileResult = { path: string; name: string; directory?: string | null };
export type SigCurveSendResult = {
  delivered: boolean;
  transport: 'desktop-ws' | 'desktop-launch' | 'fallback-web' | 'web-broadcast' | 'web-hash';
  handoffId: string;
};
export async function invoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  if (!window.__TAURI__) throw Error('Desktop command unavailable');
  return (await window.__TAURI__.core.invoke(command, args)) as T;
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
  return invoke<SavedFileResult | null | undefined>('save_file_dialog', {
    defaultName: args.defaultName,
    content: Array.from(args.content),
    filterName: args.filterName,
    extensions: args.extensions,
    initialDir: args.initialDir,
    rememberWorkspace: args.rememberWorkspace,
  });
}
export async function saveWorkspaceToPath(path: string, content: string): Promise<SavedFileResult> {
  return invoke<SavedFileResult>('save_workspace_to_path', { path, content });
}
export async function openedFile({ name, path }: OpenedFile) {
  const bytes = await invoke<number[] | ArrayBuffer>('read_opened_file', { path });
  return { name, path, bytes: new Uint8Array(bytes) };
}
export function watchFiles(load: (entries: OpenedFile[]) => void, warn: (message: string) => void) {
  const native = window.__TAURI__!;
  let disposed = false,
    stop: (() => void) | undefined,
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
    if (native.event)
      stop = await native.event.listen<OpenedFile>('flowcyto:open-file', ({ payload }) => queue([payload]));
    if (disposed) {
      stop?.();
      return;
    }
    queue((await invoke<OpenedFile[]>('get_opened_files')) ?? []);
  })().catch((e) => warn(String(e)));
  return () => {
    disposed = true;
    stop?.();
    clearTimeout(timer);
  };
}
