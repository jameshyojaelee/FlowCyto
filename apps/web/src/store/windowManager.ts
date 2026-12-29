import { getCytoNormProvenance, type ColormapName, type GateNode } from '@flowcyto/cyto-core';
import { run } from './compute';
import { isOsiMobileHost } from './desktop';
import type { Fixture, Sample, Study, View } from './model';

interface Tauri {
  core: { invoke(command: string, args: Record<string, unknown>): Promise<unknown> };
  event: { listen<T = Snapshot>(name: string, fn: (event: { payload: T }) => void): Promise<() => void> };
}
declare global {
  interface Window {
    __TAURI__?: Tauri;
  }
}

type Settings = {
  // Replaced on open, retained across edits (including changes to the underlying data).
  documentId: string;
  dirty: boolean;
  views?: Study['views'];
  layout?: Study['layout'];
  theme: 'light' | 'dark';
  exclude: boolean;
  lut: ColormapName;
  fmo: boolean;
  disabledComp?: Study['comp'];
  axes?: { index: number; gateId: string; view: View };
};
type State = Settings & {
  study: Study;
  syncing?: boolean;
  syncError?: string;
  updateWaiting?: boolean;
};
type Snapshot = Settings &
  Pick<Study, 'fixture' | 'comp' | 'model' | 'sampleNaming'> & {
    session: string;
    senderId: string;
    rev: number;
    dataset: string;
    liveData: boolean;
    gates: GateNode[][];
    sampleLists: number[];
    sampleNames?: string[];
    customNames?: (string | null)[];
    sampleRoles?: Sample['role'][];
  };

type WindowMessage = Snapshot | { request: string; to: string | null };
const key = 'flowcyto:live-state-snapshot';
// Some embedded webviews expose getRandomValues but not randomUUID.
export const uniqueId = () =>
  Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(36)).join('-');
const senderId = uniqueId();
export const query = new URLSearchParams(globalThis.location?.search);
export const popout =
  query.get('view') === 'popout' ? (query.get('mode') === 'strategy' ? 'strategy' : 'plot') : null;
export const notionEmbed = query.get('embed') === 'notion';
const channel =
  typeof window !== 'undefined' && typeof BroadcastChannel === 'function'
    ? new BroadcastChannel('flowcyto-sync-v1')
    : null;
const native = globalThis.window?.__TAURI__;
const listeners = new Set<() => void>();
const conflictListeners = new Set<(message: string) => void>();
let state: State;
let latest: Snapshot;
let dataset: string;
let session: string;
let loading: Promise<Study> | undefined;
let loadingId: string | undefined;
let unlistenNative: (() => void) | undefined;

export const getState = () => state;
export function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
export function onSyncConflict(fn: (message: string) => void) {
  conflictListeners.add(fn);
  return () => {
    conflictListeners.delete(fn);
  };
}
function render(next: State) {
  state = next;
  listeners.forEach((fn) => fn());
}
function save(payload: Snapshot) {
  try {
    localStorage.setItem(key, JSON.stringify(payload));
  } catch {
    // Evict stale snapshot so pop-outs request live state instead of reading an outdated rev.
    try {
      localStorage.removeItem(key);
    } catch {
      // ignore storage unavailability
    }
  }
}
function broadcast(payload: WindowMessage) {
  channel?.postMessage(payload);
  if (!isOsiMobileHost()) {
    native?.core.invoke('sync_window_state', { payload }).catch(console.error);
  }
}

// Raw event columns stay out of storage, native JSON messages and the drag path.
// Imported and derived data are cloned once from a live peer via structured clone.
const requests = new Map<string, (study: Study) => void>();
function readStudy(snapshot: Snapshot): Promise<Study> {
  const { fixture, comp, model, dataset } = snapshot;
  if (!snapshot.liveData && fixture !== 'local') return run('restore', fixture, comp, model);
  return new Promise((resolve, reject) => {
    let fallbackTimer = 0;
    const timer = window.setTimeout(() => {
      clearTimeout(fallbackTimer);
      requests.delete(dataset);
      reject(Error('Open this sample again from its original workspace to load the event data.'));
    }, 10000);
    requests.set(dataset, (study) => {
      clearTimeout(timer);
      clearTimeout(fallbackTimer);
      requests.delete(dataset);
      resolve(study);
    });
    const to = (!state && query.get('opener')) || snapshot.senderId;
    channel?.postMessage({ fetch: dataset, to, from: senderId });
    fallbackTimer = window.setTimeout(() => {
      if (requests.has(dataset)) {
        channel?.postMessage({ fetch: dataset, to: null, from: senderId });
      }
    }, 500);
  });
}
async function receive(payload: WindowMessage) {
  if ('request' in payload) {
    if (latest && payload.request === session && (payload.to ?? latest.senderId) === senderId)
      broadcast(latest);
    return;
  }
  if (
    payload.session !== session ||
    payload.senderId === senderId ||
    (latest &&
      (payload.rev < latest.rev || (payload.rev === latest.rev && payload.senderId <= latest.senderId)))
  )
    return;
  const supersededLocal =
    !!latest && latest.senderId === senderId && payload.rev === latest.rev && payload.senderId > latest.senderId;
  latest = payload;
  // A failed transfer leaves the previous workspace as the only copy of any unsaved edits.
  // Keep tracking revisions while the user saves a copy or decides to discard those edits.
  if (state?.syncError && state.dirty && !state.syncing) {
    if (!state.updateWaiting) render({ ...state, updateWaiting: true });
    return;
  }
  return applySnapshot(payload, supersededLocal);
}

export function acceptWaitingUpdate() {
  if (!state?.updateWaiting || state.syncing) return;
  return applySnapshot(latest, false);
}

async function applySnapshot(payload: Snapshot, supersededLocal: boolean) {
  const documentId = payload.documentId ?? payload.dataset;
  // Notices are scoped to a document. Warn only once the incoming document is current.
  const warnSuperseded = () => {
    if (!supersededLocal) return;
    conflictListeners.forEach((fn) =>
      fn('Concurrent edit from another window superseded a simultaneous change.'),
    );
  };
  const switching = dataset !== payload.dataset;
  let base = state?.study;
  if (switching) {
    if (!loading || loadingId !== payload.dataset) {
      loadingId = payload.dataset;
      loading = readStudy(payload);
    }
    // Retire the previous save destination before waiting for the incoming data.
    if (state && (!state.syncing || state.documentId !== documentId)) {
      render({ ...state, documentId, syncing: true });
    }
    warnSuperseded();
    try {
      base = await loading;
    } catch (error) {
      if (latest !== payload) return;
      loading = undefined;
      if (!state) throw error;
      const syncError = state.updateWaiting
        ? 'Could not load the update. Your edits are still available. ' + String(error)
        : String(error);
      render({ ...state, syncing: false, syncError });
      return;
    }
    if (latest !== payload) return;
    loading = undefined;
    dataset = payload.dataset;
  }
  const {
    theme,
    exclude,
    lut,
    fmo,
    disabledComp,
    axes,
    gates,
    sampleLists,
    sampleNaming,
    sampleNames,
    customNames,
    sampleRoles,
  } = payload;
  // Keep identical trees referentially stable. A theme change must not invalidate
  // the evaluation cache or a local undo stack.
  const same = new Map<GateNode[], GateNode[]>();
  const samples = base.samples.map((sample, i) => {
    const list = gates[sampleLists[i]];
    let nextGates = sample.gates;
    if (same.get(sample.gates) !== list) {
      if (JSON.stringify(sample.gates) !== JSON.stringify(list)) nextGates = list;
      else same.set(sample.gates, list);
    }
    const nextName = sampleNames?.[i] ?? sample.name;
    const nextCustom = customNames ? (customNames[i] ?? undefined) : sample.customName;
    const nextRole = sampleRoles?.[i] ?? sample.role;
    if (
      nextGates === sample.gates &&
      nextName === sample.name &&
      nextCustom === sample.customName &&
      nextRole === sample.role
    ) {
      return sample;
    }
    return { ...sample, gates: nextGates, name: nextName, customName: nextCustom, role: nextRole };
  });
  const namingChanged = JSON.stringify(base.sampleNaming) !== JSON.stringify(sampleNaming);
  const study =
    samples.every((s, i) => s === base.samples[i]) && !namingChanged
      ? base
      : { ...base, samples, sampleNaming };
  render({
    study: { ...study, views: payload.views, layout: payload.layout },
    documentId,
    dirty: payload.dirty,
    theme,
    exclude,
    lut,
    fmo,
    disabledComp,
    axes,
  });
  if (!switching) warnSuperseded();
}

let frame = 0,
  timer = 0;
function publish(drag: boolean) {
  clearTimeout(timer);
  if (drag) {
    if (!frame)
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (latest.senderId === senderId) channel?.postMessage(latest);
      });
    timer = window.setTimeout(() => publish(false), 150);
    return;
  }
  cancelAnimationFrame(frame);
  frame = 0;
  if (latest.senderId !== senderId) return;
  save(latest);
  broadcast(latest);
}

export function update(changes: Partial<State>, drag = false): boolean {
  if (state?.syncing || state?.syncError) return false;
  const next = { ...state, ...changes };
  const { study, ...settings } = next;
  const { samples, fixture, comp, model } = study;
  if (
    !state ||
    samples.length !== state.study.samples.length ||
    samples.some((s, i) => s.data !== state.study.samples[i].data)
  ) {
    dataset = uniqueId();
  }
  // Most samples share the same initial gate tree. Send each unique list once.
  const gates: GateNode[][] = [];
  const ids = new Map<GateNode[], number>();
  const sampleLists = samples.map((s) => {
    if (!ids.has(s.gates)) ids.set(s.gates, gates.push(s.gates) - 1);
    return ids.get(s.gates)!;
  });
  const liveData =
    fixture === 'local' ||
    samples.some(
      (s) =>
        Boolean(s.cytoNorm) ||
        Boolean(getCytoNormProvenance(s.data)) ||
        s.data.channels.some((c) => c.name.startsWith('Cluster_')),
    );
  latest = {
    ...settings,
    views: study.views,
    layout: study.layout,
    sampleNaming: study.sampleNaming,
    fixture,
    comp,
    model,
    session,
    senderId,
    rev: (latest?.rev ?? 0) + 1,
    dataset,
    liveData,
    gates,
    sampleLists,
    sampleNames: samples.map((s) => s.name),
    customNames: samples.map((s) => s.customName ?? null),
    sampleRoles: samples.map((s) => s.role),
  };
  publish(drag);
  render(next);
  return true;
}

export async function start() {
  let saved: Snapshot | undefined;
  if (popout) {
    try {
      saved = JSON.parse(localStorage.getItem(key) ?? 'null');
    } catch {
      /* Request a fresh copy below. */
    }
  }
  session = query.get('session') ?? saved?.session ?? uniqueId();
  const onMessage = (payload: WindowMessage) => {
    void receive(payload).catch((error) => console.error('Window synchronization failed', error));
  };
  if (channel)
    channel.onmessage = ({ data }) => {
      if (data.fetch) {
        if ((!data.to || data.to === senderId) && data.fetch === dataset && state?.study)
          channel.postMessage({ provide: dataset, to: data.from, study: state.study });
      } else if (data.provide) {
        if (data.to === senderId) requests.get(data.provide)?.(data.study);
      } else onMessage(data);
    };
  if (native?.event) {
    unlistenNative?.();
    unlistenNative = await native.event
      .listen('flowcyto:window-sync', ({ payload }) => onMessage(payload))
      .catch((error) => {
        console.error('Native event listener unavailable', error);
        return undefined;
      });
    if (typeof window !== 'undefined' && unlistenNative) {
      window.addEventListener(
        'pagehide',
        () => {
          unlistenNative?.();
          unlistenNative = undefined;
        },
        { once: true },
      );
    }
  }
  if (popout && query.has('session')) {
    broadcast({ request: session, to: query.get('opener') });
    if (saved?.session === session && !saved.liveData) {
      try {
        await receive(saved);
      } catch {
        /* Ignore stale localStorage fetch failure; live opener response will hydrate. */
      }
    }
  } else if (saved?.session === session) {
    try {
      await receive(saved);
    } catch {
      /* Ignore stale localStorage fetch failure. */
    }
  } else {
    const reqFix = query.get('fixture');
    const validFixtures: Fixture[] = ['pbmc', 'spectral', 'cytof', 'cycle', 'beads'];
    if (notionEmbed && (!reqFix || !validFixtures.includes(reqFix as Fixture))) {
      throw Error(
        'Live Notion embeds only support built-in demo datasets. Local FCS files remain private on your computer — export Markdown or static PNG figures instead.',
      );
    }
    const initialFixture =
      reqFix && validFixtures.includes(reqFix as Fixture) ? (reqFix as Fixture) : 'pbmc';
    update({
      documentId: uniqueId(),
      dirty: false,
      study: await run('fixture', initialFixture),
      theme: query.get('theme') === 'dark' ? 'dark' : 'light',
      exclude: query.get('exclude') === '1',
      lut: 'turbo',
      fmo: false,
    });
  }
  // A newer revision may have arrived while the worker was rebuilding the dataset.
  if (!state)
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        stop();
        reject(Error('Workspace unavailable. Reopen this window from the studio.'));
      }, 12000);
      const stop = subscribe(() => {
        clearTimeout(timeout);
        stop();
        resolve();
      });
    });
}

const opened = new Map<string, Window>();
export async function openWindow(
  mode: 'plot' | 'strategy',
  sample: number,
  gate?: string,
  view?: View,
  drill = false,
) {
  for (const [k, win] of opened) {
    if (win.closed) opened.delete(k);
  }
  save(latest);
  const identity = JSON.stringify([session, mode, sample, gate, view, drill]);
  let hash = 0;
  for (const ch of identity) hash = (Math.imul(31, hash) + ch.charCodeAt(0)) >>> 0;
  const label = 'plot-' + hash.toString(36);
  const existing = opened.get(label);
  if (existing && !existing.closed) {
    existing.focus();
    return;
  }
  const params = new URLSearchParams({
    view: 'popout',
    mode,
    sample: String(sample),
    session,
    opener: senderId,
  });
  if (gate) params.set('gate', gate);
  if (drill) params.set('drill', '1');
  if (view) {
    params.set('x', view.x);
    params.set('y', view.y);
    params.set('type', view.type);
    params.set('tx', JSON.stringify(view.tx));
    params.set('ty', JSON.stringify(view.ty));
  }
  const query = params.toString().replaceAll('..', '%2E%2E');
  const width = mode === 'plot' ? 840 : 1120;
  const height = mode === 'plot' ? 700 : 800;
  const targetSample = state.study.samples[sample] ?? state.study.samples[0];
  const title = (targetSample?.name ?? 'Sample') + (mode === 'plot' ? ' · Graph' : ' · Gating Strategy');
  if (native) await native.core.invoke('open_plot_window', { label, title, query, width, height });
  else {
    const win = window.open('?' + query, label, 'width=' + width + ',height=' + height + ',resizable=yes');
    if (!win) throw Error('Allow pop-up windows for FlowCyto to open the graph.');
    opened.set(label, win);
  }
}
