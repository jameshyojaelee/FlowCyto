import { useLayoutEffect, useRef, type ReactNode } from 'react';
import type { FcsDataset } from '@flowcyto/cyto-core';
import { saveFileDialog } from '../store/desktop';
const paths = {
  canvas: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  layout: 'M3 3h18v18H3zM3 10h18M13 10v11',
  compensation: 'M5 3v8m0 4v6M3 11h4v4H3zm9-8v3m0 4v11M10 6h4v4h-4zm9-3v10m0 4v4m-2-8h4v4h-4z',
  stats: 'M4 20V10h4v10zm6 0V4h4v16zm6 0v-7h4v7z',
  highdim: 'M4 4v16h17M9 15h.5v.5H9zM14 11h.5v.5H14zM18 6h1v1h-1zM11 8h.5v.5H11zM18 14h1v1h-1z',
  sun: 'M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0',
  moon: 'M20 14a9 9 0 0 1-10-11A9 9 0 1 0 20 14Z',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6',
  import: 'M3 15v4h18v-4M12 15V3m-4.5 4.5L12 3l4.5 4.5',
  export: 'M3 15v4h18v-4M12 3v12m-4.5-4.5L12 15l4.5-4.5',
  ai: 'M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2z',
  popout: 'M13 4h7v7M20 4 10 14M10 5H4v15h15v-6',
  trash: 'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  tree: 'M4 3h5v5H4zm2 5v10h8m0-3h6v6h-6zM6 11h8m0-3h6v6h-6z',
  file: 'M5 3h10l4 4v14H5zM9 16l2-3 2 1 2-4',
  folder: 'M2 6V4h8l2 3h10v13H2z',
  console: 'm4 6 6 6-6 6m8 0h8',
  pulse: 'M2 12h5l3-9 4 18 3-9h5',
  select: 'M5 3l14 8.5-7.5 1.2-3.5 6.8Z',
  polygon: 'm4 9 8-6 8 6-3 11H7z',
  rectangle: 'M3 5h18v14H3z',
  ellipse: 'M21 12a9 7 0 1 1-18 0 9 7 0 1 1 18 0',
  quadrant: 'M4 4h16v16H4zM12 3v18M3 12h18',
  range: 'M5 5v14m14-14v14M5 12h14',
  undo: 'M4 10h10a6 6 0 1 1 0 12M4 10l6-6m-6 6 6 6',
  redo: 'M20 10H10a6 6 0 1 0 0 12M20 10l-6-6m6 6-6 6',
  down: 'm6 9 6 6 6-6',
  right: 'm9 6 6 6-6 6',
  close: 'M6 6l12 12M6 18 18 6',
  grid: 'M2 4h20v16H2zM2 12h20M9 4v16m6-16v16',
  focus: 'M2 4h20v16H2zM13 4v16M13 12h9',
  check: 'm4 12 5 5L20 6',
  layers: 'm2 8 10-5 10 5-10 5zM2 12l10 5 10-5M2 16l10 5 10-5',
  swap: 'M7 16V4m0 0-3 3m3-3 3 3M17 8v12m0 0 3-3m-3 3-3-3',
  sidebar: 'M3 4h18v16H3zM9 4v16',
  expand: 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7',
  back: 'M19 12H5m0 0 6-6m-6 6 6 6',
  plus: 'M12 5v14M5 12h14',
  save: 'M5 3h11l3 3v15H5zM8 3v5h8V3M8 21v-7h8v7',
  edit: 'M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4 11.5-11.5z',
  help: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Zm0-6h.01M9.5 9a2.5 2.5 0 0 1 4.7 1.1c-.2 1.1-1.4 1.5-2.2 2.2v.7',
};
export type IconName = keyof typeof paths;
export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg
      aria-hidden
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={size <= 14 ? '1.4' : '1.5'}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
export function HelpTip({
  label,
  text,
  align = 'right',
}: {
  label: string;
  text: string;
  align?: 'left' | 'right';
}) {
  return (
    <span className={'helpTip ' + align} tabIndex={0} role="note" aria-label={label + ': ' + text}>
      <Icon name="help" size={13} />
      <span className="helpTipBubble" role="tooltip">
        <strong>{label}</strong>
        <span>{text}</span>
      </span>
    </span>
  );
}
export function Channel({
  ds,
  value,
  onChange,
  axis,
}: {
  ds: FcsDataset;
  value: string;
  onChange: (s: string) => void;
  axis: string;
}) {
  return (
    <label className="channel">
      <b>{axis}</b>
      <select aria-label={axis + ' channel'} value={value} onChange={(e) => onChange(e.target.value)}>
        {ds.channels.map((c) => (
          <option key={c.index} value={c.name}>
            {c.stain && c.stain !== c.name ? c.stain + ' · ' : ''}
            {c.name}
          </option>
        ))}
      </select>
    </label>
  );
}
export const num = (n: number, d = 0) =>
  Number.isFinite(n)
    ? n.toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d })
    : '—';
export const pct = (n: number, total: number) => (total ? num((n / total) * 100, 1) + '%' : '—');
export function Modal({
  title,
  children,
  close,
  id,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
  id: string;
}) {
  const ref = useRef<HTMLElement>(null);
  const opener = useRef(document.activeElement);
  useLayoutEffect(() => {
    const node = ref.current!;
    const previous = opener.current;
    const controls = () =>
      Array.from(
        node.querySelectorAll<HTMLElement>(
          'button:enabled,input:enabled,select:enabled,textarea:enabled,[tabindex="0"]',
        ),
      ).filter((el) => el.getClientRects().length);
    const focus = () =>
      (node.querySelector<HTMLInputElement>('input[type="search"]') ?? controls()[0])?.focus();
    focus();
    const trap = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;
      const list = controls(),
        i = list.indexOf(document.activeElement as HTMLElement);
      e.preventDefault();
      list[(i + (e.shiftKey ? -1 : 1) + list.length) % list.length]?.focus();
    };
    const redirect = (e: FocusEvent) => {
      if (!node.contains(e.target as Node)) focus();
    };
    document.addEventListener('keydown', trap);
    document.addEventListener('focusin', redirect);
    return () => {
      document.removeEventListener('keydown', trap);
      document.removeEventListener('focusin', redirect);
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, [id]);
  return (
    <div
      className="shade"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <section
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="modal card"
        data-testid={id}
      >
        <div className="row spread">
          <h2>{title}</h2>
          <button aria-label="Close" onClick={close}>
            <Icon name="close" />
          </button>
        </div>
        {children}
      </section>
    </div>
  );
}
export interface FileSystemWritableFileStreamLike {
  write(data: Blob | Uint8Array | string): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
}

export interface FileSystemFileHandleLike {
  name: string;
  createWritable(): Promise<FileSystemWritableFileStreamLike>;
}

type ShowSaveFilePickerFn = (options?: {
  suggestedName?: string;
  types?: Array<{ description?: string; accept: Record<string, string[]> }>;
}) => Promise<FileSystemFileHandleLike>;

export type SaveOutcome = {
  status: 'saved' | 'cancelled' | 'download-requested';
  name: string;
  path?: string;
  directory?: string;
  handle?: FileSystemFileHandleLike;
};

export type SaveOptions = {
  initialDir?: string;
  rememberWorkspace?: boolean;
};

function inferFileFilter(
  name: string,
): { filterName: string; extensions: string[]; accept: Record<string, string[]> } | undefined {
  const lower = name.toLowerCase();
  if (lower.endsWith('.flowcyto.json')) {
    return {
      filterName: 'FlowCyto Workspace',
      extensions: ['json'],
      accept: { 'application/json': ['.flowcyto.json', '.json'] },
    };
  }
  if (lower.endsWith('.json')) {
    return {
      filterName: 'JSON File',
      extensions: ['json'],
      accept: { 'application/json': ['.json'] },
    };
  }
  if (lower.endsWith('.wsp')) {
    return {
      filterName: 'FlowJo Workspace',
      extensions: ['wsp'],
      accept: { 'application/xml': ['.wsp'] },
    };
  }
  if (lower.endsWith('.xml')) {
    return {
      filterName: 'Gating-ML XML',
      extensions: ['xml'],
      accept: { 'application/xml': ['.xml'] },
    };
  }
  if (lower.endsWith('.csv')) {
    return {
      filterName: 'CSV Table',
      extensions: ['csv'],
      accept: { 'text/csv': ['.csv'] },
    };
  }
  if (lower.endsWith('.pzfx')) {
    return {
      filterName: 'GraphPad Prism',
      extensions: ['pzfx'],
      accept: { 'application/xml': ['.pzfx'] },
    };
  }
  if (lower.endsWith('.svg')) {
    return {
      filterName: 'SVG Vector',
      extensions: ['svg'],
      accept: { 'image/svg+xml': ['.svg'] },
    };
  }
  if (lower.endsWith('.pdf')) {
    return {
      filterName: 'PDF Document',
      extensions: ['pdf'],
      accept: { 'application/pdf': ['.pdf'] },
    };
  }
  if (lower.endsWith('.png')) {
    return {
      filterName: 'PNG Image',
      extensions: ['png'],
      accept: { 'image/png': ['.png'] },
    };
  }
  if (lower.endsWith('.zip')) {
    return {
      filterName: 'ZIP Archive',
      extensions: ['zip'],
      accept: { 'application/zip': ['.zip'] },
    };
  }
  if (lower.endsWith('.r')) {
    return {
      filterName: 'R Script',
      extensions: ['R'],
      accept: { 'text/plain': ['.R'] },
    };
  }
  if (lower.endsWith('.md')) {
    return {
      filterName: 'Markdown',
      extensions: ['md'],
      accept: { 'text/markdown': ['.md'] },
    };
  }
  return undefined;
}

export async function writeToFileHandle(
  handle: FileSystemFileHandleLike,
  content: string | Uint8Array,
  type = 'application/octet-stream',
): Promise<void> {
  const writable = await handle.createWritable();
  try {
    const blob = new Blob([typeof content === 'string' ? content : Uint8Array.from(content)], { type });
    await writable.write(blob);
  } catch (err) {
    // Closing a stream that already failed rejects with a TypeError and would hide the real cause.
    try {
      await writable.abort?.(err);
    } catch {
      // Preserve the write error if the stream is already closed or errored.
    }
    throw err;
  }
  await writable.close();
}

function downloadFallback(name: string, content: string | Uint8Array, type = 'application/octet-stream'): SaveOutcome {
  const url = URL.createObjectURL(
    new Blob([typeof content === 'string' ? content : Uint8Array.from(content)], { type }),
  );
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  return { status: 'download-requested', name };
}

export async function save(
  name: string,
  content: string | Uint8Array,
  type = 'application/octet-stream',
  options?: SaveOptions,
): Promise<SaveOutcome> {
  const filter = inferFileFilter(name);

  if (typeof window !== 'undefined' && window.__TAURI__) {
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : Uint8Array.from(content);
    const saved = await saveFileDialog({
      defaultName: name,
      content: bytes,
      filterName: filter?.filterName,
      extensions: filter?.extensions,
      initialDir: options?.initialDir,
      rememberWorkspace: options?.rememberWorkspace,
    });
    if (saved === null) return { status: 'cancelled', name };
    if (saved && typeof saved === 'object' && 'path' in saved && typeof saved.path === 'string') {
      return {
        status: 'saved',
        name: saved.name || name,
        path: saved.path,
        directory: saved.directory ?? undefined,
      };
    }
    return downloadFallback(name, content, type);
  }

  const picker =
    typeof window !== 'undefined'
      ? (window as Window & { showSaveFilePicker?: ShowSaveFilePickerFn }).showSaveFilePicker
      : undefined;
  const isAutomatedNativePicker =
    typeof navigator !== 'undefined' &&
    Boolean(navigator.webdriver) &&
    typeof picker === 'function' &&
    Function.prototype.toString.call(picker).includes('[native code]');

  if (typeof picker === 'function' && !isAutomatedNativePicker) {
    let handle: FileSystemFileHandleLike;
    try {
      handle = await picker({
        suggestedName: name,
        types: filter ? [{ description: filter.filterName, accept: filter.accept }] : undefined,
      });
    } catch (err) {
      const errName = err && typeof err === 'object' && 'name' in err ? String((err as { name?: string }).name) : '';
      if (errName === 'AbortError') return { status: 'cancelled', name };
      if (['SecurityError', 'NotAllowedError', 'TypeError'].includes(errName)) {
        return downloadFallback(name, content, type);
      }
      throw err;
    }
    // Only a picker that cannot open falls back to a download. A failed write is reported to the caller.
    await writeToFileHandle(handle, content, type);
    return { status: 'saved', name: handle.name || name, handle };
  }

  return downloadFallback(name, content, type);
}
