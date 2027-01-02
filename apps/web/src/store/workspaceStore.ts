import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import * as c from '@flowcyto/cyto-core';
import type { Fixture, Study, View, jobs } from '../workers/engine';
import {
  getState,
  subscribe,
  uniqueId,
  update,
  query,
  openWindow,
  popout,
  notionEmbed,
  onSyncConflict,
} from './windowManager';
import { invoke, watchFiles, openedFile, saveWorkspaceToPath, type OpenedFile } from './desktop';
import { linked, mergeGates, partition, replaceGate } from './gates';
import { gatesHaveCompRef, snapshot, studioKey, viewKey, type Layout, type SampleNameConfig } from './model';
import {
  DEFAULT_PIXELOGY_WS_URL,
  extractOsiLiveV2Envelope,
  ingestPixelogyCellsIntoStudy,
  isLoopbackOsiUrl,
  MIN_OSI_HMAC_SECRET_BYTES,
  PixelogyBackGatingController,
} from './osiLiveV2';
import { applySampleNaming, resolveSampleName } from './sampleNaming';
import { isGateDragging, nudge } from '../components/plots/GateOverlay';
import { save, writeToFileHandle, type SaveOutcome } from '../components/UI';
import { run, useResult } from './compute';

export const tabs = {
  canvas: 'Canvas',
  layout: 'Layout',
  compensation: 'Compensation',
  stats: 'Stats & Assays',
  highdim: 'High-Dim',
};
export type Tab = keyof typeof tabs;
export type Drawing = 'select' | Exclude<c.GateNode['type'], 'boolean'>;
export type FontPreset = 'native' | 'plex' | 'source' | 'publication';
export const FONT_PRESETS: ReadonlyArray<{ id: FontPreset; label: string }> = [
  { id: 'native', label: 'SF Pro' },
  { id: 'plex', label: 'IBM Plex' },
  { id: 'source', label: 'Source Sans' },
  { id: 'publication', label: 'Helvetica' },
];
const FONT_STORAGE_KEY = 'flowcyto:font-preset';
function resolveFontPreset(raw?: string | null): FontPreset {
  if (raw === 'plex' || raw === 'source' || raw === 'publication' || raw === 'native') return raw;
  return 'native';
}
function useFontPreset(): [FontPreset, (preset: FontPreset) => void] {
  const [preset, setPresetState] = useState<FontPreset>(() => {
    try {
      return resolveFontPreset(localStorage.getItem(FONT_STORAGE_KEY));
    } catch {
      return 'native';
    }
  });
  useEffect(() => {
    document.documentElement.dataset.fontPreset = preset;
  }, [preset]);
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === FONT_STORAGE_KEY) setPresetState(resolveFontPreset(e.newValue));
    };
    window.addEventListener('storage', onStorage);
    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel('flowcyto-font-preset');
        channel.onmessage = (e) => {
          if (typeof e.data === 'string') setPresetState(resolveFontPreset(e.data));
        };
      } catch {
        channel = null;
      }
    }
    return () => {
      window.removeEventListener('storage', onStorage);
      channel?.close();
    };
  }, []);
  const setPreset = (next: FontPreset) => {
    const resolved = resolveFontPreset(next);
    setPresetState(resolved);
    try {
      localStorage.setItem(FONT_STORAGE_KEY, resolved);
    } catch {
      /* ignore storage quota errors */
    }
    try {
      const ch = new BroadcastChannel('flowcyto-font-preset');
      ch.postMessage(resolved);
      ch.close();
    } catch {
      /* ignore BroadcastChannel unavailability */
    }
  };
  return [preset, setPreset];
}
function transformScaleTop(spec: c.TransformSpec): number | undefined {
  if (spec.type === 'linear' || spec.type === 'arcsinh') {
    return typeof spec.max === 'number' && Number.isFinite(spec.max) && spec.max > 0 ? spec.max : undefined;
  }
  if (spec.type === 'logicle' || spec.type === 'hyperlog') {
    return typeof spec.T === 'number' && Number.isFinite(spec.T) && spec.T > 0 ? spec.T : undefined;
  }
  if (spec.type === 'log10') {
    return typeof spec.maxDecade === 'number' && Number.isFinite(spec.maxDecade)
      ? 10 ** spec.maxDecade
      : undefined;
  }
  return undefined;
}
export function adaptViewForSample(
  prevView: View,
  prevDs: c.FcsDataset,
  targetDs: c.FcsDataset,
): View {
  const adaptAxis = (axisName: string, currentSpec: c.TransformSpec): c.TransformSpec => {
    const targetIdx = c.resolveChannelIndex(targetDs, axisName);
    if (targetIdx < 0) return currentSpec;
    const targetCh = targetDs.channels[targetIdx];
    const targetDefault = c.defaultTransformForChannel(targetCh, targetDs.modality, targetDs.columns[targetIdx]);
    if (prevDs.modality !== targetDs.modality) return targetDefault;
    const prevIdx = c.resolveChannelIndex(prevDs, axisName);
    const prevCh = prevIdx >= 0 ? prevDs.channels[prevIdx] : undefined;
    const prevDefault = prevCh
      ? c.defaultTransformForChannel(prevCh, prevDs.modality, prevDs.columns[prevIdx])
      : undefined;
    const prevTop = prevDefault ? transformScaleTop(prevDefault) : undefined;
    const targetTop = transformScaleTop(targetDefault);
    const curTop = transformScaleTop(currentSpec);
    if (prevTop && targetTop) {
      const ratio = Math.max(prevTop, targetTop) / Math.min(prevTop, targetTop);
      if (ratio > 1.5) {
        if (currentSpec.type === targetDefault.type) return targetDefault;
        if (currentSpec.type === 'linear') return { ...currentSpec, min: 0, max: targetTop };
        if (currentSpec.type === 'logicle' || currentSpec.type === 'hyperlog') return { ...currentSpec, T: targetTop };
        if (currentSpec.type === 'arcsinh') return { ...currentSpec, max: targetTop };
        if (currentSpec.type === 'log10') return { ...currentSpec, maxDecade: Math.log10(Math.max(10, targetTop)) };
        return targetDefault;
      }
    }
    if (curTop && targetTop && currentSpec.type === targetDefault.type) {
      const ratio = Math.max(curTop, targetTop) / Math.min(curTop, targetTop);
      if (ratio > 2 && (!prevTop || Math.abs(curTop - prevTop) / prevTop < 0.1)) {
        return targetDefault;
      }
    }
    return currentSpec;
  };
  const tx = adaptAxis(prevView.x, prevView.tx);
  const ty = adaptAxis(prevView.y, prevView.ty);
  if (tx === prevView.tx && ty === prevView.ty) return prevView;
  return { ...prevView, tx, ty };
}
export function viewFor(ds: c.FcsDataset, g?: c.GateNode): View {
  const a = ds.channels;
  const axis = (q?: string) => (q ? a[c.resolveChannelIndex(ds, q)] : undefined);
  const signals = a.filter((ch) => !/^time$|^event #$/i.test(ch.name));
  const fsc = axis('FSC-A'),
    ssc = axis('SSC-A');
  const scatterPair = fsc && ssc && fsc.name !== ssc.name;
  const x =
    axis(g && 'xChannel' in g ? g.xChannel : undefined) ??
    (scatterPair ? fsc : undefined) ??
    signals[0] ??
    a[0];
  const y =
    [
      axis(g && 'yChannel' in g ? g.yChannel : undefined),
      scatterPair ? ssc : undefined,
      ...signals,
      ...a,
    ].find((ch) => ch && ch.name !== x.name) ?? x;
  return {
    x: x.name,
    y: y.name,
    tx: g?.xTransform ?? c.defaultTransformForChannel(x, ds.modality),
    ty: g?.yTransform ?? c.defaultTransformForChannel(y, ds.modality),
    type: g?.type === 'range' || x === y ? 'histogram' : 'density',
  };
}
export function initial(study: Study, index = 0) {
  const { data, gates } = study.samples[index];
  const focus = {
    pbmc: 'ai_cd4_cm',
    cytof: 'ai_cytof_t',
    spectral: 'root',
    cycle: 'root',
    beads: 'root',
    local: gates[0]?.id,
  }[study.fixture];
  const g = gates.find((g) => g.id === focus);
  const v = viewFor(data, g);
  const pair = {
    spectral: ['FITC', 'BV421'],
    cycle: ['PI-A', 'CFSE-A'],
    beads: ['APC-A', 'PE-A'],
    pbmc: [],
    cytof: [],
    local: [],
  }[study.fixture];
  if (pair.length)
    Object.assign(
      v,
      viewFor(data, { type: 'rectangle', xChannel: pair[0], yChannel: pair[1] } as c.RectangleGateNode),
    );
  return { index, gateId: g?.id ?? 'root', view: v, drilled: false };
}
function savedView(study: Study, index: number, id: string) {
  const v = study.views?.[viewKey(index, id)];
  const ds = study.samples[index].data;
  return v && [v.x, v.y].every((name) => ds.channels.some((ch) => ch.name === name)) ? v : undefined;
}
export type NoticeTone = 'info' | 'warn' | 'error';
export const MOD_KEY =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)
    ? '⌘'
    : 'Ctrl+';
function sameGateGeometry(a: c.GateNode | undefined, b: c.GateNode): boolean {
  if (!a) return false;
  if (a === b) return true;
  if (a.type !== b.type || a.id !== b.id || a.parentId !== b.parentId) return false;
  if (a.type === 'boolean' && b.type === 'boolean') {
    return a.op === b.op && a.refs.length === b.refs.length && a.refs.every((r, i) => r === b.refs[i]);
  }
  const { name: _na, color: _ca, metadata: _ma, ...restA } = a;
  const { name: _nb, color: _cb, metadata: _mb, ...restB } = b;
  return JSON.stringify(restA) === JSON.stringify(restB);
}
function gateVisibleOnView(ds: c.FcsDataset, g: c.GateNode | undefined, v: View): g is Exclude<c.GateNode, { type: 'boolean' }> {
  if (!g || g.type === 'boolean') return false;
  const hist = v.type === 'histogram' || v.type === 'ridge';
  const x = ds.channels[c.resolveChannelIndex(ds, v.x)];
  const y = ds.channels[c.resolveChannelIndex(ds, v.y)];
  return (
    !!x &&
    c.resolveChannelIndex(ds, g.xChannel) === x.index - 1 &&
    (g.type === 'range' || (!hist && !!y && c.resolveChannelIndex(ds, g.yChannel) === y.index - 1))
  );
}
function pruneUnreferencedClusters(sample: Study['samples'][number], keepTrees: c.GateNode[][]): Study['samples'][number] {
  if (!sample.derived?.length) return sample;
  const used = new Set<string>();
  for (const tree of keepTrees) {
    for (const g of tree) {
      if (g.type !== 'boolean') {
        used.add(g.xChannel);
        if ('yChannel' in g && g.yChannel) used.add(g.yChannel);
      }
    }
  }
  const nextDerived = sample.derived.filter((d) => used.has(d.name));
  if (nextDerived.length === sample.derived.length) return sample;
  const dropNames = new Set(sample.derived.filter((d) => !used.has(d.name)).map((d) => d.name));
  const nextChannels: c.ChannelMeta[] = [];
  const nextColumns: Float32Array[] = [];
  sample.data.channels.forEach((ch, idx) => {
    if (!dropNames.has(ch.name)) {
      nextChannels.push({ ...ch, index: nextChannels.length + 1 });
      nextColumns.push(sample.data.columns[idx]);
    }
  });
  return {
    ...sample,
    derived: nextDerived,
    data: { ...sample.data, channels: nextChannels, columns: nextColumns },
  };
}
type Trees = c.GateNode[][];
type OpenedWorkspace = OpenedFile & { directory?: string };
type Proposal = ReturnType<typeof jobs.propose>;
type Dialog = 'palette' | 'migration' | 'ai' | 'notion' | 'agent' | 'guide' | 'sample-names' | null;
type Focus = { index: number; gateId: string; view: View; drilled?: boolean };
function windowFocus(study: Study): Focus {
  const requested = Number(query.get('sample'));
  const hasUrlFocus = query.has('gate') || query.has('x') || query.has('sample');
  const index = (popout || notionEmbed || hasUrlFocus) && study.samples[requested] ? requested : 0;
  if ((!popout && !notionEmbed && !hasUrlFocus) || (!query.has('gate') && !query.has('x'))) {
    return initial(study, index);
  }
  const { gates, data } = study.samples[index];
  const gate = gates.find((g) => g.id === query.get('gate'));
  const view = viewFor(data, gate);
  for (const axis of ['x', 'y'] as const) {
    const channel = data.channels[c.resolveChannelIndex(data, query.get(axis) ?? '')];
    if (!channel) continue;
    view[axis] = channel.name;
    const t = axis === 'x' ? 'tx' : 'ty';
    view[t] = c.defaultTransformForChannel(channel, data.modality);
    try {
      const spec = c.TransformSpecSchema.safeParse(JSON.parse(query.get(t) ?? 'null'));
      if (spec.success) view[t] = spec.data;
    } catch {
      /* Use the channel default for malformed links. */
    }
  }
  const type = query.get('type');
  if (type && ['density', 'dot', 'contour', 'zebra', 'histogram', 'ridge'].includes(type))
    view.type = type as View['type'];
  return { index, gateId: gate?.id ?? 'root', view, drilled: !!gate && query.get('drill') === '1' };
}

export function useWorkspace() {
  const shared = useSyncExternalStore(subscribe, getState);
  const { study, exclude, theme, disabledComp, lut, fmo } = shared;
  const light = theme === 'light';
  const setLight = (value: boolean) => update({ theme: value ? 'light' : 'dark' });
  const setExclude = (exclude: boolean) => update({ exclude, dirty: true });
  const setStudy = (study: Study) => update({ study, dirty: true });
  const setLayout = (layout: Layout) => setStudy({ ...study, layout });
  const [fontPreset, setFontPreset] = useFontPreset();
  const [focus, setFocus] = useState<Focus>(() => windowFocus(study));
  const { index, gateId, view, drilled } = focus;
  const sample = study.samples[index] ?? study.samples[0],
    { gates, data, qc } = sample;
  const [tab, setTab] = useState<Tab>('canvas');
  const [dialog, setDialog] = useState<Dialog>(null),
    [importMode, setImportMode] = useState<'replace' | 'append'>('replace'),
    [lastNotice, setLastNotice] = useState<{
      text: string;
      tone: NoticeTone;
      documentId: string;
    } | null>(null),
    [noticePaused, setNoticePaused] = useState(false),
    [busyCount, setBusyCount] = useState(0);
  const noticeState = lastNotice?.documentId === shared.documentId ? lastNotice : null;
  const notice = noticeState?.text ?? '';
  const noticeTone: NoticeTone = noticeState?.tone ?? 'info';
  const notify = (msg: string, tone?: NoticeTone) => {
    if (!msg) {
      setLastNotice(null);
      return;
    }
    const clean = msg.replace(/^Error:\s*/i, '').trim();
    const inferred: NoticeTone = tone ?? (/^Error:/i.test(msg) ? 'error' : 'info');
    setLastNotice({ text: clean, tone: inferred, documentId: getState().documentId });
  };
  const openImport = (mode: 'replace' | 'append' = 'replace') => {
    setImportMode(mode === 'append' && study.fixture === 'local' ? 'append' : 'replace');
    setDialog('migration');
  };
  const busy = busyCount > 0;
  const loadSeq = useRef(0);
  const activeIndexRef = useRef(index);
  activeIndexRef.current = index;
  const osiBridgeSecretRef = useRef<string | null>(null);
  const osiControllerRef = useRef<PixelogyBackGatingController | null>(null);
  const lastBackGateKeyRef = useRef<string>('');
  const resolveOsiLiveController = (): PixelogyBackGatingController | null => {
    if (osiControllerRef.current) return osiControllerRef.current;
    let secret = osiBridgeSecretRef.current;
    let pixelogyUrl: string = DEFAULT_PIXELOGY_WS_URL;
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const qSecret = params.get('osiSecret');
      const qPixelogyUrl = params.get('pixelogyWsUrl');
      try {
        secret = secret ?? qSecret ?? window.localStorage.getItem('flowcyto:osi-live-v2-secret');
        const storedUrl = qPixelogyUrl ?? window.localStorage.getItem('flowcyto:pixelogy-ws-url');
        if (storedUrl && isLoopbackOsiUrl(storedUrl, { allowedProtocols: ['ws:', 'wss:'], requirePort: true })) {
          pixelogyUrl = storedUrl;
        }
      } catch {
        secret = secret ?? qSecret;
      }
    }
    if (!secret || new TextEncoder().encode(secret).byteLength < MIN_OSI_HMAC_SECRET_BYTES) {
      return null;
    }
    const ctrl = new PixelogyBackGatingController({
      hmacSecret: secret,
      pixelogyWsUrl: pixelogyUrl,
    });
    osiControllerRef.current = ctrl;
    return ctrl;
  };
  const nudgeSession = useRef<{ gateId: string; at: number } | null>(null);
  const [tool, setTool] = useState<Drawing>('select');
  const [proposal, setProposal] = useState<Proposal>(),
    [connected, setConnected] = useState(false);
  const [connectedAgents, setConnectedAgents] = useState<
    Array<{
      clientId: string;
      clientName: string;
      displayName: string;
      clientVersion?: string;
      timestamp: string;
    }>
  >([]);
  const [agentActivity, setAgentActivity] = useState<
    Array<{
      tool: string;
      summary: string;
      timestamp: string;
      sampleName?: string;
      clientName?: string;
      clientDisplayName?: string;
    }>
  >([]);
  const activeAgentLabel =
    connectedAgents.length === 0
      ? null
      : connectedAgents.length === 1
        ? connectedAgents[0].displayName
        : `${connectedAgents[0].displayName} +${connectedAgents.length - 1}`;
  const [highlight, setHighlight] = useState<number>(),
    [consoleOpen, setConsole] = useState(false),
    [hoveredGateId, setHoveredGateId] = useState<string | null>(null),
    [zen, setZen] = useState(false),
    [sidebarCollapsed, setSidebarCollapsed] = useState(false),
    [peeking, setPeeking] = useState(false);
  const [history, setHistory] = useState<{ past: Trees[]; future: Trees[] }>({
    past: [],
    future: [],
  });
  // Keep navigation independent. Only explicit axis edits on the same population are linked.
  const [previous, setPrevious] = useState(shared);
  const localStudyRef = useRef<Study | null>(null);
  if (previous !== shared) {
    setPrevious(shared);
    if (shared.documentId !== previous.documentId) setNoticePaused(false);
    const old = previous.study.samples[index];
    if (
      !study.samples[index] ||
      previous.study.fixture !== study.fixture ||
      (old && old.raw !== sample.raw && study.fixture === 'local')
    ) {
      if (popout || !study.samples[index]) setFocus(initial(study));
      setTool('select');
      setHighlight(undefined);
      setDialog(null);
    } else if (gateId !== 'root' && !gates.some((g) => g.id === gateId)) {
      const parent = old?.gates.find((g) => g.id === gateId)?.parentId;
      select(parent ?? 'root');
    } else if (
      shared.axes &&
      shared.axes.index === index &&
      shared.axes.gateId === gateId &&
      JSON.stringify(shared.axes) !== JSON.stringify(previous.axes)
    ) {
      setFocus({ ...focus, view: shared.axes.view });
    } else if (
      !data.channels.some((c) => c.name === view.x) ||
      !data.channels.some((c) => c.name === view.y)
    ) {
      select(gateId);
    }
    if (
      study.samples !== previous.study.samples &&
      study.samples.some((s, i) => s.gates !== previous.study.samples[i]?.gates)
    ) {
      if (study !== localStudyRef.current) setHistory({ past: [], future: [] });
    }
  }
  const root = exclude ? qc.mask : undefined;
  const gate = gates.find((g) => g.id === gateId);
  // Reuse masks when the same immutable node (or cosmetic-only change) and all its dependencies are unchanged.
  // Checking the DAG avoids rescanning millions of mask entries in every plot.
  const evaluated = useRef<{
    data: c.FcsDataset;
    root?: Uint8Array;
    nodes: Map<string, c.GateNode>;
    ev: c.GateEvaluationResult;
  }>(undefined);
  const sampleTransforms = sample.transforms ?? study.workspace.transforms;
  const result = useResult(
    async () => {
      const evalOpts = {
        compensationMatrices: study.workspace.compensationMatrices,
        unmixingModels: study.workspace.unmixingModels,
        ...(gatesHaveCompRef(gates) ? { uncompensatedDataset: sample.raw } : {}),
      };
      const ev = await run('evaluate', data, gates, root, sampleTransforms, evalOpts);
      const prev = evaluated.current;
      const nodes = new Map(gates.map((g) => [g.id, g]));
      if (prev?.data === data && prev.root === root) {
        const same = new Set<string>();
        for (const id of ev.order) {
          const node = nodes.get(id)!;
          if (
            !sameGateGeometry(prev.nodes.get(id), node) ||
            (node.parentId && !same.has(node.parentId)) ||
            (node.type === 'boolean' && !node.refs.every((ref) => same.has(ref)))
          )
            continue;
          same.add(id);
          const reused = prev.ev.masks.get(id);
          if (reused) ev.masks.set(id, reused);
        }
      }
      return { data, root, nodes, ev };
    },
    [
      data,
      sample.raw,
      gates,
      root,
      sampleTransforms,
      study.workspace.compensationMatrices,
      study.workspace.unmixingModels,
    ],
    true,
  );
  useEffect(() => {
    if (result.value) evaluated.current = result.value;
  }, [result.value]);
  const ev = result.value?.data === data && result.value.root === root ? result.value.ev : undefined;
  const mask = (id?: string | null) => (id && id !== 'root' ? ev?.masks.get(id) : root);
  const count = (id?: string | null) => ev?.counts.get(id || 'root') ?? 0;
  useEffect(() => {
    if (result.error) notify(result.error, 'error');
  }, [result.error]);
  useEffect(() => {
    if (popout || !sample.pixelogySource || !ev) return;
    if (!gate && gateId !== 'root') return;
    const ctrl = resolveOsiLiveController();
    if (!ctrl) return;
    const dragging = isGateDragging();
    const gateCount = ev.counts.get(gateId || 'root') ?? 0;
    const emitKey = `${sample.pixelogySource.imageSha256}|${gateId}|${gateCount}|${dragging ? 'd' : 'c'}|${JSON.stringify(gate ?? null)}|${JSON.stringify(gates.map((g) => [g.id, g.parentId, g.name]))}`;
    if (emitKey === lastBackGateKeyRef.current) return;
    lastBackGateKeyRef.current = emitKey;
    void ctrl
      .emitGateSelection({
        sample,
        gates,
        gateId,
        evaluation: ev,
        rootMask: root,
        interactionState: dragging ? 'dragging' : 'committed',
      })
      .catch(() => {
        /* Pixelogy listener may not be running locally; keep FlowCyto gating responsive. */
      });
  }, [sample, gates, gate, gateId, ev, root]);
  useEffect(() => onSyncConflict((message) => notify(message, 'warn')), []);
  useEffect(() => {
    if (!noticeState || noticeState.tone === 'error' || noticePaused) return undefined;
    const ms = noticeState.tone === 'warn' ? 7500 : 3500;
    const t = setTimeout(() => setLastNotice(null), ms);
    return () => clearTimeout(t);
  }, [noticeState, noticePaused]);
  const setView = (v: View, drag = false, syncTransform = false) => {
    setFocus((f) => ({ ...f, view: v }));
    const xTransformChanged = v.x === view.x && JSON.stringify(v.tx) !== JSON.stringify(view.tx);
    const yTransformChanged = v.y === view.y && JSON.stringify(v.ty) !== JSON.stringify(view.ty);
    let nextWorkspace = study.workspace;
    if (syncTransform || xTransformChanged || yTransformChanged) {
      const nextTransforms = { ...study.workspace.transforms };
      if (syncTransform || xTransformChanged) nextTransforms[v.x] = v.tx;
      if (syncTransform || yTransformChanged) nextTransforms[v.y] = v.ty;
      nextWorkspace = { ...study.workspace, transforms: nextTransforms };
    }
    update(
      {
        dirty: true,
        study: {
          ...study,
          workspace: nextWorkspace,
          views: { ...study.views, [viewKey(index, gateId)]: v },
        },
        axes: { index, gateId, view: v },
      },
      drag,
    );
    setTool('select');
  };
  const swapAxes = () => {
    if (view.type === 'histogram' || view.type === 'ridge' || view.x === view.y) return;
    setView({ ...view, x: view.y, y: view.x, tx: view.ty, ty: view.tx });
  };
  const pickTool = (t: Drawing) => {
    if (t !== 'range' && t !== 'select' && ['ridge', 'histogram'].includes(view.type)) {
      notify('Choose a 2D plot to draw a ' + t + ' gate. Range gates work on this plot.');
      return;
    }
    setTool(t);
  };
  function select(id: string, list = gates, custom?: View, nextDrilled = false) {
    const node = list.find((g) => g.id === id);
    setFocus({
      index,
      gateId: node?.id ?? 'root',
      view: custom ?? savedView(study, index, node?.id ?? 'root') ?? viewFor(data, node),
      drilled: !!node && nextDrilled,
    });
    setTool('select');
  }
  function change(
    next: Study,
    i = 0,
    preserveView = false,
    options?: { markDirty: boolean; mode: 'replace' | 'append'; file?: OpenedWorkspace },
  ) {
    notify('');
    const switching = next === study;
    const restored = next.restored;
    if (!switching) {
      const markDirty = options?.markDirty ?? false;
      const replacing = options?.mode !== 'append';
      const documentId = replacing ? uniqueId() : shared.documentId;
      const applied = update({
        documentId,
        study: next,
        disabledComp: restored?.disabledComp,
        axes: undefined,
        fmo: false,
        dirty: markDirty,
        exclude: restored?.exclude ?? (markDirty ? shared.exclude : false),
      });
      if (!applied) return false;
      if (replacing) rememberFile(options?.file ? { ...options.file, documentId } : null);
      setHistory({ past: [], future: [] });
    }
    const id = switching ? gateId : restored?.gateId;
    const target = next.samples[i];
    const node = target.gates.find((g) => g.id === id);
    const fallback = initial(next, i);
    const selected = node?.id ?? (id ? 'root' : fallback.gateId);
    const pinned =
      switching &&
      selected === gateId &&
      [view.x, view.y].every((n) => target.data.channels.some((c) => c.name === n));
    const pinnedView = pinned ? adaptViewForSample(view, data, target.data) : undefined;
    setFocus({
      index: i,
      gateId: selected,
      view:
        preserveView && pinnedView
          ? pinnedView
          : savedView(next, i, selected) ?? (pinnedView ?? (id ? viewFor(target.data, node) : fallback.view)),
      drilled: switching && preserveView ? drilled : false,
    });
    setTool('select');
    setHighlight(undefined);
    return true;
  }
  const workspace = () => snapshot(study, index, exclude, gateId, view, disabledComp);
  // Save destinations stay in this window. Pop-outs only need the document ID.
  const [savedFile, setSavedFile] = useState<
    (Omit<SaveOutcome, 'status'> & { documentId: string }) | null
  >(null);
  const { documentId } = shared;
  const savedFileRef = useRef(savedFile);
  function rememberFile(file: typeof savedFile) {
    // A second shortcut can arrive before React renders the new destination.
    savedFileRef.current = file;
    setSavedFile(file);
  }
  const forDocument = (file: typeof savedFile) => (file?.documentId === documentId ? file : null);
  const savedTarget = forDocument(savedFile);
  const savingWorkspaceRef = useRef(false);
  const markSaved = () => {
    if (getState() === shared) update({ dirty: false });
  };
  const saveWorkspaceFile = async (saveAs = false) => {
    if (getState() !== shared || shared.syncing || shared.syncError) return;
    if (savingWorkspaceRef.current) {
      notify('A save is still in progress. Try again in a moment.', 'warn');
      return;
    }
    savingWorkspaceRef.current = true;
    const stillOpen = () => getState().documentId === documentId;
    try {
      const json = c.serializeWorkspaceJson(workspace());
      const currentTarget = forDocument(savedFileRef.current);
      const defaultName =
        currentTarget?.name ??
        (study.fixture === 'local' ? 'workspace.flowcyto.json' : study.fixture + '.flowcyto.json');
      const formatNotice = (name: string, directory?: string) => {
        const folder = directory ? directory.split(/[\\/]/).filter(Boolean).at(-1) : undefined;
        const label = folder ? `${name} in ${folder}` : name;
        return study.fixture === 'local'
          ? `Saved ${label} (reopen together with your original .fcs files)`
          : `Saved ${label}`;
      };

      let outcome: SaveOutcome | undefined;
      if (!saveAs && currentTarget) {
        try {
          if (window.__TAURI__ && currentTarget.path) {
            const res = await saveWorkspaceToPath(currentTarget.path, json);
            outcome = {
              status: 'saved',
              name: res.name || currentTarget.name,
              path: res.path,
              directory: res.directory ?? currentTarget.directory,
            };
          } else if (currentTarget.handle) {
            await writeToFileHandle(currentTarget.handle, json, 'application/json');
            outcome = { ...currentTarget, status: 'saved' };
          }
        } catch {
          // The destination may have moved or lost permission. Offer Save As if still open.
        }
      }

      if (!stillOpen()) return;
      outcome ??= await save(defaultName, json, 'application/json', {
        initialDir: currentTarget?.directory,
        rememberWorkspace: true,
      });
      if (!stillOpen() || outcome.status === 'cancelled') return;
      if (outcome.status === 'download-requested') {
        notify(`Download requested for ${outcome.name}. Check your downloads before closing.`, 'warn');
        return;
      }
      if (outcome.path || outcome.handle) {
        rememberFile({
          documentId,
          name: outcome.name,
          path: outcome.path,
          directory: outcome.directory,
          handle: outcome.handle,
        });
      }
      markSaved();
      notify(formatNotice(outcome.name, outcome.directory));
    } catch (e) {
      if (!stillOpen()) return;
      notify('Could not save workspace: ' + (e instanceof Error ? e.message : String(e)), 'error');
    } finally {
      savingWorkspaceRef.current = false;
    }
  };
  const setSampleRole = (sampleIndex: number, role: Study['samples'][number]['role']) => {
    if (!study.samples[sampleIndex]) return;
    const samples = study.samples.map((item, i) => (i === sampleIndex ? { ...item, role } : item));
    update({ study: { ...study, samples }, dirty: true });
    notify(`Marked ${study.samples[sampleIndex].name} as ${role.replace('_', ' ')}`);
  };
  const renameSample = (sampleIndex: number, customName: string) => {
    const current = study.samples[sampleIndex];
    if (!current) return;
    const trimmed = customName.trim();
    const nextCustom = trimmed.length > 0 ? trimmed : undefined;
    const nextName = resolveSampleName(
      { ...current, customName: nextCustom },
      study.sampleNaming,
      study.fixture === 'local',
    );
    if (nextCustom === current.customName && nextName === current.name) return;
    const samples = study.samples.map((item, i) =>
      i === sampleIndex ? { ...item, customName: nextCustom, name: nextName } : item,
    );
    update({ study: { ...study, samples }, dirty: true });
    notify(nextCustom ? `Renamed sample to ${nextName}` : `Reset sample name to ${nextName}`);
  };
  const setSampleNaming = (
    config: SampleNameConfig,
    overrides?: Record<number, string | undefined>,
  ) => {
    const isLocal = study.fixture === 'local';
    const baseSamples = overrides
      ? study.samples.map((item, i) => {
          if (!Object.hasOwn(overrides, i)) return item;
          const v = overrides[i]?.trim();
          return { ...item, customName: v ? v : undefined };
        })
      : study.samples;
    const samples = applySampleNaming(baseSamples, config, isLocal);
    update({ study: { ...study, sampleNaming: config, samples }, dirty: true });
  };
  const resetSampleNames = () => {
    const isLocal = study.fixture === 'local';
    const cleared = study.samples.map((item) => ({ ...item, customName: undefined }));
    const samples = applySampleNaming(cleared, { mode: 'auto' }, isLocal);
    update({ study: { ...study, sampleNaming: { mode: 'auto' }, samples }, dirty: true });
    notify('Reset sample display names to default');
  };
  const removeSample = (sampleIndex: number) => {
    if (study.samples.length <= 1 || !study.samples[sampleIndex]) return;
    const removedSample = study.samples[sampleIndex];
    const removedName = removedSample.name;
    const samples = study.samples.filter((_, i) => i !== sampleIndex);
    const nextRemovedEventKeys = removedSample.eventKey
      ? Array.from(new Set([...(study.removedEventKeys ?? []), removedSample.eventKey]))
      : study.removedEventKeys;
    const nextIdx =
      sampleIndex < index ? index - 1 : Math.min(index, samples.length - 1);
    let nextViews: Study['views'] = study.views;
    if (study.views) {
      const reindexed: Record<string, View> = {};
      for (const [k, v] of Object.entries(study.views)) {
        try {
          const parsed = JSON.parse(k);
          if (Array.isArray(parsed) && typeof parsed[0] === 'number' && typeof parsed[1] === 'string') {
            const [sIdx, gId] = parsed;
            if (sIdx === sampleIndex) continue;
            const mappedIdx = sIdx > sampleIndex ? sIdx - 1 : sIdx;
            reindexed[viewKey(mappedIdx, gId)] = v;
            continue;
          }
        } catch {
          /* Preserve non-tuple keys if any exist. */
        }
        reindexed[k] = v;
      }
      nextViews = reindexed;
    }
    let nextLayout: Study['layout'] = study.layout;
    if (study.layout) {
      const reindexedPanels = study.layout.panels
        .filter((p) => p.sample !== sampleIndex)
        .map((p) => (p.sample > sampleIndex ? { ...p, sample: p.sample - 1 } : p));
      nextLayout = reindexedPanels.length ? { ...study.layout, panels: reindexedPanels } : undefined;
    }
    const nextStudy: Study = {
      ...study,
      samples,
      views: nextViews,
      layout: nextLayout,
      removedEventKeys: nextRemovedEventKeys,
    };
    if (!update({ study: nextStudy, axes: undefined, dirty: true })) return;
    setHistory({ past: [], future: [] });
    const target = samples[nextIdx];
    const fallback = initial(nextStudy, nextIdx);
    const nextGateId = target.gates.some((g) => g.id === gateId) ? gateId : fallback.gateId;
    setFocus({
      index: nextIdx,
      gateId: nextGateId,
      view:
        savedView(nextStudy, nextIdx, nextGateId) ??
        viewFor(target.data, target.gates.find((g) => g.id === nextGateId)),
      drilled: false,
    });
    notify('Removed ' + removedName);
  };
  useEffect(() => {
    if (!shared.dirty || popout) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [shared.dirty]);
  async function task(fn: () => Promise<void>) {
    setBusyCount((c) => c + 1);
    try {
      await fn();
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setBusyCount((c) => Math.max(0, c - 1));
    }
  }
  const load = (name: Fixture) =>
    task(async () => {
      const seq = ++loadSeq.current;
      const next = await run('fixture', name);
      if (seq !== loadSeq.current) return;
      change(next);
    });
  const trees = () => study.samples.map((s) => s.gates);
  function write(lists: Trees, drag = false, base = study, _activeIndex = index): boolean {
    const samples = base.samples.map((s, i) => (s.gates === lists[i] ? s : { ...s, gates: lists[i] }));
    const nextStudy: Study = { ...base, samples };
    localStudyRef.current = nextStudy;
    return update({ study: nextStudy, dirty: true }, drag);
  }
  function remember(before: Trees) {
    setHistory((h) => ({ past: [...h.past.slice(-39), before], future: [] }));
  }
  function commit(list: c.GateNode[], before = gates, base = study) {
    if (shared.syncing || shared.syncError) return;
    nudgeSession.current = null;
    const prior = trees();
    prior[index] = before;
    const next = trees();
    next[index] = list;
    const keepForSample = [list, before, ...history.past.map((t) => t[index] ?? [])];
    const prunedBase: Study = {
      ...base,
      samples: base.samples.map((s, i) => (i === index ? pruneUnreferencedClusters(s, keepForSample) : s)),
    };
    if (!write(next, false, prunedBase)) return;
    remember(prior);
  }
  function travel(redo = false) {
    if (busy || shared.syncing || shared.syncError) return;
    nudgeSession.current = null;
    const { past, future } = history;
    const lists = redo ? future[0] : past.at(-1);
    if (!lists) return;
    if (!write(lists)) return;
    setHistory(
      redo
        ? { past: [...past, trees()], future: future.slice(1) }
        : { past: past.slice(0, -1), future: [trees(), ...future] },
    );
    select(gateId, lists[index]);
  }
  function edit(next: c.GateNode, finish: boolean, before: c.GateNode[]) {
    const list = replaceGate(before, next);
    if (finish) commit(list, before);
    else {
      const all = trees();
      all[index] = list;
      write(all, true);
    }
    return list;
  }
  function add(rawGate: c.GateNode) {
    const g = c.sanitizeLegacyGateNode(rawGate);
    const preservedType = (node: c.GateNode): View | undefined => {
      if (node.type === 'boolean') return undefined;
      const base = viewFor(data, node);
      if (node.type === 'range') {
        return { ...base, type: view.type === 'ridge' ? 'ridge' : 'histogram' };
      }
      if (view.type === 'density' || view.type === 'contour' || view.type === 'zebra' || view.type === 'dot') {
        return { ...base, type: view.type };
      }
      return base;
    };
    const existing = gates.find((a) => linked(a, g));
    if (existing && g.type === 'quadrant' && existing.type === 'quadrant') {
      const list = replaceGate(gates, {
        ...existing,
        cx: g.cx,
        cy: g.cy,
        xTransform: g.xTransform,
        yTransform: g.yTransform,
        coordinateSpace: g.coordinateSpace,
      });
      for (const q of partition(g)) {
        if (!list.some((a) => linked(a, q) && a.type === 'quadrant' && a.region === q.region)) list.push(q);
      }
      commit(list);
      select(existing.id, list, preservedType(existing));
      return;
    }
    const added = g.type === 'quadrant' ? partition(g) : [g];
    const list = [...gates, ...added];
    const target = added[1] ?? g;
    commit(list);
    select(target.id, list, preservedType(target));
  }
  function remove() {
    if (!gate) return;
    const removed = new Set(gates.filter((g) => g.id === gate.id || linked(g, gate)).map((g) => g.id));
    const family = removed.size;
    // Remove descendants and dependent Boolean gates even in unordered imports.
    let size;
    do {
      size = removed.size;
      for (const g of gates)
        if (
          (g.parentId && removed.has(g.parentId)) ||
          (g.type === 'boolean' && g.refs.some((r) => removed.has(r)))
        )
          removed.add(g.id);
    } while (removed.size !== size);
    const list = gates.filter((g) => !removed.has(g.id));
    let nextStudy = study;
    if (study.views) {
      const cleanedViews = Object.fromEntries(
        Object.entries(study.views).filter(([k]) => {
          try {
            const parsed = JSON.parse(k);
            if (Array.isArray(parsed) && parsed[0] === index && typeof parsed[1] === 'string') {
              return !removed.has(parsed[1]);
            }
          } catch {
            /* keep */
          }
          return true;
        }),
      );
      nextStudy = { ...study, views: cleanedViews };
    }
    commit(list, gates, nextStudy);
    select(gate.parentId ?? 'root', list);
    notify(
      'Removed ' +
        (family > 1 ? 'linked quadrants' : gate.name) +
        (size > family ? ' (+' + (size - family) + ' child' + (size - family > 1 ? 'ren' : '') + ')' : '') +
        ` · ${MOD_KEY}Z to undo`,
    );
  }
  const toggleComp = () =>
    task(async () => {
      if (!study.comp && !disabledComp) return;
      const origin = study;
      const next = await run('correct', origin, origin.comp ? 'raw' : disabledComp!);
      if (getState().study !== origin) return;
      update({ study: next, disabledComp: origin.comp, dirty: true });
    });
  function openPlot(id = gateId, plot?: View, sampleIndex = index, drill = false, fallbackInPlace = false) {
    const targetSample = study.samples[sampleIndex];
    const node = targetSample.gates.find((g) => g.id === id);
    const resolvedView = plot ?? savedView(study, sampleIndex, id) ?? viewFor(targetSample.data, node);
    void openWindow('plot', sampleIndex, id, resolvedView, drill).catch((e) => {
      if (fallbackInPlace && sampleIndex === index) {
        select(id, targetSample.gates, resolvedView, drill);
        notify('Pop-up blocked — opened subset in-place instead', 'warn');
      } else {
        notify(e instanceof Error ? e.message : String(e), 'error');
      }
    });
  }
  function drillGate(targetId: string, inPlace = false) {
    const target = gates.find((g) => g.id === targetId);
    if (!target) return;
    const children = gates.filter((g) => g.parentId === target.id && g.type !== 'boolean');
    if (children.length > 0) {
      const childView = viewFor(data, children[0]);
      if (inPlace) select(children[0].id, gates, childView, false);
      else openPlot(children[0].id, childView, index, false, true);
      return;
    }
    const subsetView = viewFor(data, target);
    if (inPlace) select(target.id, gates, subsetView, true);
    else openPlot(target.id, subsetView, index, true, true);
  }
  function openStrategy() {
    void openWindow('strategy', index).catch((e) => notify(e instanceof Error ? e.message : String(e), 'error'));
  }
  const propose = () =>
    task(async () => {
      const origin = study;
      const originIndex = activeIndexRef.current;
      const fmoSample = origin.samples.find((x) => x.role === 'fmo');
      const fmoLabels = fmoSample
        ? ([fmoSample.fileName, fmoSample.name, fmoSample.raw.sampleName].filter(Boolean) as string[])
        : undefined;
      const response = await run(
        'propose',
        data,
        fmoSample?.data,
        root,
        origin.samples.find((x) => x.role === 'unstained')?.data,
        fmoLabels,
      );
      if (getState().study !== origin || activeIndexRef.current !== originIndex) return;
      setProposal(response);
      setDialog('ai');
    });
  const batch = () =>
    task(async () => {
      const origin = study;
      const originIndex = activeIndexRef.current;
      const lists = await run('batch', origin, originIndex);
      if (getState().study !== origin || activeIndexRef.current !== originIndex) return;
      const prior = trees();
      if (!write(lists)) return;
      remember(prior);
      const countSamples = origin.samples.filter((s) => s.role === 'sample').length;
      notify(
        'Applied ' +
          gates.length +
          ' gate' +
          (gates.length === 1 ? '' : 's') +
          ' to ' +
          countSamples +
          ' sample' +
          (countSamples === 1 ? '' : 's'),
      );
    });
  const useTemplate = (id: string) =>
    task(async () => {
      const origin = study;
      const originIndex = activeIndexRef.current;
      const list = await run('template', data, id);
      if (!list.length) throw Error('Template has no matching channels');
      await run('validate', data, list, sampleTransforms, {
        compensationMatrices: study.workspace.compensationMatrices,
        unmixingModels: study.workspace.unmixingModels,
        ...(gatesHaveCompRef(list) ? { uncompensatedDataset: sample.raw } : {}),
      });
      if (getState().study !== origin || activeIndexRef.current !== originIndex) return;
      commit(list);
      select(list[0].id, list);
      setTab('canvas');
    });
  async function importFiles(
    input: Parameters<typeof jobs.migrate>[0],
    source?: c.MigrationSourceType,
    mode: 'replace' | 'append' = 'replace',
    openedWorkspaceTarget?: OpenedWorkspace,
  ) {
    const seq = ++loadSeq.current;
    const origin = study;
    const effectiveMode = mode === 'append' && origin.fixture === 'local' ? 'append' : 'replace';
    const allRawEvents = input.length > 0 && input.every((f) => /\.(fcs|lmd)$/i.test(f.name));
    const isMetaOnly = input.length > 0 && !input.some((f) => /\.(fcs|lmd|acs)$/i.test(f.name));
    const isFlowcytoSaved = input.some((f) => /\.(flowcyto|json)$/i.test(f.name));
    // Avoid structured-cloning the old cohort's Float32Arrays when replacing with fresh FCS/LMD files.
    const studyArg: Study =
      effectiveMode === 'replace' && allRawEvents ? { ...origin, samples: [] } : origin;
    const res = await run('migrate', input, studyArg, activeIndexRef.current, source, effectiveMode);
    if (seq !== loadSeq.current) return;
    if ((effectiveMode === 'append' || isMetaOnly) && getState().study !== origin) {
      notify('Workspace changed while importing. Please retry.', 'warn');
      return;
    }
    const keepDirty = effectiveMode === 'append' || (isMetaOnly && !isFlowcytoSaved);
    const applied = change(res.study, res.current, false, {
      markDirty: keepDirty,
      mode: effectiveMode,
      file: openedWorkspaceTarget,
    });
    if (!applied) {
      notify('Workspace changed while importing. Please retry.', 'warn');
      return;
    }
    setDialog(null);
    setTab('canvas');
    const warnMsg = res.warnings.join(' · ');
    notify(warnMsg || 'Import complete', res.warnings.some((w) => /Skipped|Cleared|demo/i.test(w)) ? 'warn' : 'info');
  }
  const upload = (
    files: FileList | File[],
    source?: c.MigrationSourceType,
    mode: 'replace' | 'append' = 'replace',
  ) =>
    task(async () => {
      await importFiles(
        await Promise.all(
          Array.from(files, async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })),
        ),
        source,
        mode,
      );
    });
  const openFiles = useRef((_: OpenedFile[]) => {});
  openFiles.current = (entries) =>
    void task(async () => {
      const wsEntry = entries.find((e) => /\.(flowcyto\.json|flowcyto)$/i.test(e.name));
      const openedWorkspaceTarget = wsEntry
        ? {
            name: wsEntry.name,
            path: wsEntry.path,
            directory: wsEntry.path.replace(/[\\/][^\\/]+$/, '') || undefined,
          }
        : undefined;
      await importFiles(await Promise.all(entries.map(openedFile)), undefined, 'replace', openedWorkspaceTarget);
    });
  useEffect(() => {
    if (!popout && window.__TAURI__) return watchFiles((files) => openFiles.current(files), notify);
    return undefined;
  }, []);

  async function remote(type: string, p: Record<string, unknown>) {
    if (type === 'osi-live-v2') {
      const rawEnvelope = extractOsiLiveV2Envelope(p.envelope ?? p);
      if (!rawEnvelope) {
        throw Error('Invalid osi-live-v2 envelope received on bridge.');
      }
      const ctrl = resolveOsiLiveController();
      if (!ctrl) {
        throw Error('osi-live-v2 HMAC secret is not configured; refusing unauthenticated Pixelogy frame.');
      }
      const originUrl = typeof p.originUrl === 'string' ? p.originUrl : undefined;
      const ingested = await ctrl.ingestPushCellsEnvelope(rawEnvelope, { originUrl });
      if (!ingested.complete || !ingested.merged) {
        notify(
          `Pixelogy: received chunk ${ingested.receivedChunks}/${ingested.totalChunks} for ${ingested.envelope.payload.imageId}`,
        );
        return;
      }
      const { study: nextStudy, sampleIndex } = ingestPixelogyCellsIntoStudy(study, ingested.merged, {
        pixelogyWsUrl: ctrl.targetUrl,
      });
      const applied = change(nextStudy, sampleIndex, false, {
        markDirty: true,
        mode: 'replace',
      });
      if (!applied) {
        throw Error('Workspace changed while ingesting Pixelogy cells. Retry.');
      }
      setTab('canvas');
      notify(
        `Pixelogy: loaded ${ingested.merged.cellIds.length.toLocaleString()} cells from ${ingested.merged.imageId}`,
      );
      return;
    }
    if (type === 'agent_presence') {
      const clientId = String(p.clientId ?? '').trim();
      const clientName = String(p.clientName ?? 'mcp-client').trim() || 'mcp-client';
      const displayName = String(p.displayName ?? clientName).trim() || 'MCP Client';
      const clientVersion = typeof p.clientVersion === 'string' ? p.clientVersion : undefined;
      const state = p.state === 'disconnected' ? 'disconnected' : 'connected';
      const timestamp = typeof p.timestamp === 'string' ? p.timestamp : new Date().toISOString();
      const idKey = clientId || clientName.toLowerCase();
      setConnectedAgents((prev) => {
        const rest = prev.filter((a) => a.clientId !== idKey);
        if (state === 'disconnected') return rest;
        return [...rest, { clientId: idKey, clientName, displayName, clientVersion, timestamp }];
      });
      return;
    }
    if (type === 'agent_activity') {
      const entry = {
        tool: String(p.tool ?? 'mcp'),
        summary: String(p.summary ?? p.tool ?? 'MCP activity'),
        timestamp: typeof p.timestamp === 'string' ? p.timestamp : new Date().toISOString(),
        sampleName: typeof p.sampleName === 'string' ? p.sampleName : undefined,
        clientName: typeof p.clientName === 'string' ? p.clientName : undefined,
        clientDisplayName: typeof p.clientDisplayName === 'string' ? p.clientDisplayName : undefined,
      };
      setAgentActivity((prev) => [entry, ...prev].slice(0, 20));
      if (entry.clientDisplayName) {
        const fallbackId = (entry.clientName ?? entry.clientDisplayName).toLowerCase();
        setConnectedAgents((prev) =>
          prev.some((a) => a.displayName === entry.clientDisplayName || a.clientId === fallbackId)
            ? prev
            : [
                ...prev,
                {
                  clientId: fallbackId,
                  clientName: entry.clientName ?? fallbackId,
                  displayName: entry.clientDisplayName!,
                  timestamp: entry.timestamp,
                },
              ],
        );
      }
      return;
    }
    if (
      ![
        'sample:load',
        'plot:focus',
        'gate:propose',
        'gate:remove',
        'gates:sync',
        'workspace:update',
        'qc:highlight',
      ].includes(type)
    )
      return;
    const editing =
      type === 'workspace:update' ||
      type === 'gates:sync' ||
      type === 'gate:remove' ||
      type === 'gate:propose';
    const transferRefusal =
      'Studio could not apply the bridge edit during a window transfer. Retry once the workspace is available.';
    function checkBridgeWorkspace() {
      const { syncing, syncError, study: currentStudy } = getState();
      if (syncing || syncError) throw Error(transferRefusal);
      if (currentStudy !== study) throw Error('Workspace changed during bridge update. Retry.');
    }
    if (editing) checkBridgeWorkspace();
    const ws = p.workspace as Partial<c.FlowCytoWorkspace> | undefined;
    if (
      type === 'workspace:update' &&
      ws?.schemaVersion &&
      (p.tool === 'load_workspace' || ws.provenance?.some((e) => e.tool === studioKey))
    ) {
      await importFiles([
        { name: 'workspace.flowcyto.json', bytes: new TextEncoder().encode(JSON.stringify(ws)) },
      ]);
      return;
    }
    const path = String(p.samplePath ?? '');
    const name = String(p.sampleName ?? path.split(/[\\/]/).at(-1) ?? '');
    const target = name
      ? (() => {
          const exact = study.samples.findIndex((a) =>
            [a.raw.sampleName, a.data.sampleName, a.fileName].includes(name),
          );
          return exact >= 0 ? exact : study.samples.findIndex((a) => a.name === name);
        })()
      : study.samples.length > 0
        ? Math.min(index, study.samples.length - 1)
        : -1;
    if (target < 0 || !study.samples[target]) {
      if (type === 'sample:load' && path && window.__TAURI__) {
        if (shared.dirty) throw Error('Save changes before loading ' + name);
        await importFiles([await openedFile({ path, name: path.split(/[\\/]/).at(-1)! })]);
        return;
      }
      throw Error('Open ' + (path || name || 'a sample') + ' in Studio to receive bridge updates.');
    }
    const sample = study.samples[target],
      { data, gates } = sample;
    if (!editing && (target !== index || type === 'sample:load')) change(study, target);
    if (type === 'sample:load') {
      setTab('canvas');
      return;
    }
    if (type === 'plot:focus') {
      const x = data.channels[c.resolveChannelIndex(data, String(p.xChannel ?? p.channel ?? ''))];
      const y = data.channels[c.resolveChannelIndex(data, String(p.yChannel ?? ''))];
      if (!x || (p.yChannel && !y)) throw Error('Bridge requested an unavailable channel');
      const v = viewFor(data, {
        type: 'rectangle',
        xChannel: x.name,
        yChannel: y?.name,
      } as c.RectangleGateNode);
      setFocus({ index: target, gateId: 'root', view: { ...v, type: y ? 'density' : 'histogram' } });
      setTool('select');
      setTab('canvas');
      return;
    }
    if (type === 'qc:highlight') {
      const report = Array.isArray(p.results)
        ? (p.results.find((v) => v.sampleName === data.sampleName) ?? p.results[0])
        : (p.qc ?? p);
      const bin = report?.anomalousIntervals?.[0]?.startBin ?? report?.startBin;
      setHighlight(bin == null ? undefined : Number(bin));
      setTab('canvas');
      return;
    }
    function applyBridgeEdit(list: c.GateNode[], node?: c.GateNode, base = study) {
      const prior = trees();
      const lists = prior.slice();
      lists[target] = list;
      if (!write(lists, false, base, target)) throw Error(transferRefusal);
      nudgeSession.current = null;
      remember(prior);
      if (target !== index) change(study, target);
      setFocus({
        index: target,
        gateId: node?.id ?? 'root',
        view: viewFor(base.samples[target].data, node),
      });
      setTab('canvas');
    }
    if (type === 'gate:remove') {
      const removeIds = new Set<string>(
        Array.isArray(p.gateIds)
          ? p.gateIds.map(String)
          : p.gateId
            ? [String(p.gateId)]
            : [],
      );
      if (removeIds.size > 0) {
        let size: number;
        do {
          size = removeIds.size;
          for (const g of gates) {
            if (
              (g.parentId && removeIds.has(g.parentId)) ||
              (g.type === 'boolean' && g.refs.some((r) => removeIds.has(r)))
            ) {
              removeIds.add(g.id);
            }
          }
        } while (removeIds.size !== size);
        const remaining = gates.filter((g) => !removeIds.has(g.id));
        // Every requested item is already gone. Keep history, selection and tab as they are.
        if (remaining.length === gates.length) return;
        applyBridgeEdit(remaining, remaining.find((g) => g.id === gateId));
      }
      return;
    }
    const input =
      type === 'gate:propose'
        ? (p.proposals ?? p.gates ?? ws?.gates)
        : (p.gates ?? ws?.gates ?? (p.gate ? [p.gate] : []));
    if (!Array.isArray(input)) throw Error('Invalid bridge gates');
    const list = input.map((x) => c.GateNodeSchema.parse(x.gate ?? x));
    const shouldReplace =
      p.replace === true ||
      p.action === 'remove' ||
      (type === 'gates:sync' && p.replace !== false);
    const merged = shouldReplace ? list : mergeGates(gates, list);
    let base = study;
    if (type === 'workspace:update') {
      const correction =
        p.unmixingModel ??
        p.compensationMatrix ??
        ws?.unmixingModels?.at(-1) ??
        ws?.compensationMatrices?.at(-1);
      if (correction)
        base = await run('correct', study, correction as c.CompensationMatrix | c.SpectralUnmixingModel);
      if (ws?.schemaVersion) base = { ...base, workspace: c.parseWorkspaceJson(ws) };
    }
    const ds = base.samples[target].data;
    await run('validate', ds, merged, base.samples[target].transforms ?? base.workspace.transforms, {
      compensationMatrices: base.workspace.compensationMatrices,
      unmixingModels: base.workspace.unmixingModels,
      ...(gatesHaveCompRef(merged) ? { uncompensatedDataset: base.samples[target].raw } : {}),
    });
    checkBridgeWorkspace();
    // P0-FC-3: Stage external MCP workspace:update mutations as reviewable proposals instead of silently overwriting active gates.
    const requiresProposalReview =
      type === 'gate:propose' ||
      (type === 'workspace:update' &&
        p.autoApply !== true &&
        (p.source === 'mcp' ||
          p.requiresReview === true ||
          (typeof p.tool === 'string' && p.tool !== 'load_workspace')));
    if (requiresProposalReview) {
      if (target !== index) change(study, target);
      const proposalSource = type === 'gate:propose' ? list : merged;
      setProposal({
        proposals: proposalSource.map((gate, i) => ({
          gate,
          confidence: Number(input[i]?.confidence ?? gate.metadata?.confidence ?? 0.9),
          rationale: String(
            input[i]?.rationale ??
              gate.metadata?.rationale ??
              (typeof p.tool === 'string'
                ? `External MCP "${p.tool}" update staged for review`
                : 'External bridge update staged for review'),
          ),
          estimatedCount: Number(input[i]?.estimatedCount ?? 0),
          estimatedPctParent: Number(input[i]?.estimatedPctParent ?? 0),
        })),
        check: undefined,
      });
      setDialog('ai');
    } else {
      if (
        (type === 'gates:sync' || type === 'workspace:update') &&
        base === study &&
        gates.length === merged.length &&
        JSON.stringify(gates) === JSON.stringify(merged)
      ) return;
      const node = list[0] ?? merged.find((g) => g.id === gateId);
      applyBridgeEdit(merged, node, base);
    }
  }
  const handler = useRef(remote);
  handler.current = remote;
  useEffect(() => {
    if (popout) return;
    let ws: WebSocket | undefined,
      t: number,
      disposed = false;
    let incoming = Promise.resolve();
    async function resolveWsBridgeConnection(): Promise<{ url: string; protocols?: string[] }> {
      const base = 'ws://127.0.0.1:47831';
      try {
        if (typeof window !== 'undefined' && window.__TAURI__) {
          const st = await invoke<{ url?: string; token?: string }>('ws_bridge_status');
          const url = st?.url || base;
          if (st?.token && !osiBridgeSecretRef.current) {
            osiBridgeSecretRef.current = st.token;
          }
          if (st?.token && /^[A-Za-z0-9_.-]+$/.test(st.token)) {
            // P1-FC2-4: Authenticate via WebSocket subprotocol in memory; never leak token into URL query params or localStorage
            return { url, protocols: ['flowcyto-v1', `flowcyto-token.${st.token}`] };
          }
          return { url };
        }
      } catch {
        /* Fall back to base URL */
      }
      return { url: base };
    }
    function connect() {
      void (async () => {
        try {
          const conn = await resolveWsBridgeConnection();
          if (disposed) return;
          ws = conn.protocols ? new WebSocket(conn.url, conn.protocols) : new WebSocket(conn.url);
          ws.onopen = () => setConnected(true);
          ws.onmessage = (e) => {
            try {
              const m = JSON.parse(e.data);
              const osiEnvelope = extractOsiLiveV2Envelope(m);
              incoming = incoming
                .then(async () => {
                  if (disposed) return;
                  if (osiEnvelope) {
                    await handler.current('osi-live-v2', {
                      envelope: osiEnvelope,
                      originUrl: conn.url,
                    });
                  } else {
                    await handler.current(m.type, m.payload ?? m);
                  }
                  // Yield via timer (not rAF) so backgrounded/minimized Studio tabs never stall WS updates.
                  await new Promise<void>((resolve) => setTimeout(resolve, 0));
                })
                .catch((error) => notify(error instanceof Error ? error.message : String(error), 'error'));
            } catch (e) {
              notify(e instanceof Error ? e.message : String(e), 'error');
            }
          };
          ws.onerror = () => {
            setConnected(false);
            setConnectedAgents([]);
          };
          ws.onclose = () => {
            setConnected(false);
            setConnectedAgents([]);
            if (!disposed) t = window.setTimeout(connect, 10000);
          };
        } catch {
          setConnected(false);
        }
      })();
    }
    connect();
    return () => {
      disposed = true;
      window.clearTimeout(t);
      ws?.close();
    };
  }, []);
  const keyHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keyHandlerRef.current = function key(e: KeyboardEvent) {
    if (shared.syncing || shared.syncError) return;
    if (e.key === 'Escape') {
      if (e.defaultPrevented) return;
      const openFlyout = document.querySelector<HTMLDetailsElement>('.flyout[open]');
      if (openFlyout) {
        openFlyout.open = false;
        return;
      }
      if (dialog) {
        setDialog(null);
        return;
      }
      if (peeking) {
        setPeeking(false);
        return;
      }
      if (tool !== 'select') {
        setTool('select');
        return;
      }
      if (consoleOpen) {
        setConsole(false);
        return;
      }
      if (zen) {
        setZen(false);
      }
      return;
    }
    const dragging = isGateDragging();
    const inInput =
      e.target instanceof HTMLElement &&
      (e.target.isContentEditable || !!e.target.closest('input,textarea,select'));
    const onWidget =
      e.target instanceof HTMLElement && !!e.target.closest('button,a,input,textarea,select,summary,[role="button"]');
    if (busy || dragging) {
      const lower = e.key.toLowerCase();
      if (
        ((e.metaKey || e.ctrlKey) &&
          (lower === 'k' || (lower === 'z' && (dragging || (!dialog && !inInput))))) ||
        ((dragging || (!dialog && !inInput)) &&
          (e.key === 'Delete' || e.key === 'Backspace' || e.key.startsWith('Arrow')))
      ) {
        e.preventDefault();
      }
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      setDialog((d) => (d === 'palette' ? null : 'palette'));
      return;
    }
    if (!dialog && !popout && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      openImport('replace');
      return;
    }
    if (!dialog && !popout && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void saveWorkspaceFile(e.shiftKey);
      return;
    }
    if (!popout && (e.metaKey || e.ctrlKey) && e.key === '\\') {
      e.preventDefault();
      setSidebarCollapsed((v) => !v);
      return;
    }
    if (dialog || busy || e.defaultPrevented || inInput) return;
    if (e.key === ' ' && !onWidget && tab === 'canvas' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      setPeeking(true);
      return;
    }
    if (!e.metaKey && !e.ctrlKey && !e.altKey) {
      if (tab === 'canvas') {
        const toolKeys: Record<string, Drawing> = {
          v: 'select',
          p: 'polygon',
          r: 'rectangle',
          e: 'ellipse',
          q: 'quadrant',
          g: 'range',
        };
        const mapped = toolKeys[e.key.toLowerCase()];
        if (mapped) {
          e.preventDefault();
          pickTool(mapped);
          return;
        }
        if (e.key.toLowerCase() === 'x') {
          e.preventDefault();
          swapAxes();
          return;
        }
        if (!popout && e.key.toLowerCase() === 'z') {
          e.preventDefault();
          setZen((v) => !v);
          return;
        }
      }
      if (!popout && e.key === '?' && !onWidget) {
        e.preventDefault();
        setDialog('guide');
        return;
      }
      if ((e.key === '[' || e.key === ']') && study.samples.length > 1) {
        e.preventDefault();
        const delta = e.key === ']' ? 1 : -1;
        const nextIdx = (index + delta + study.samples.length) % study.samples.length;
        change(study, nextIdx, true);
        notify(study.samples[nextIdx].name + ' (' + (nextIdx + 1) + '/' + study.samples.length + ')');
        return;
      }
    }
    if (tab === 'canvas' && gate && tool === 'select') {
      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        remove();
        return;
      }
      if (
        gate.type !== 'boolean' &&
        !drilled &&
        gateVisibleOnView(data, gate, view) &&
        e.key.startsWith('Arrow') &&
        !e.metaKey &&
        !e.ctrlKey
      ) {
        e.preventDefault();
        const nextGate = nudge(gate, viewFor(data, gate), view, e.key, e.shiftKey ? 0.02 : 0.002);
        if (JSON.stringify(nextGate) === JSON.stringify(gate)) return;
        const now = Date.now();
        const sess = nudgeSession.current;
        if (sess && sess.gateId === gate.id && now - sess.at <= 350) {
          nudgeSession.current = { gateId: gate.id, at: now };
          const nextList = replaceGate(gates, nextGate);
          const all = trees();
          all[index] = nextList;
          write(all, true);
        } else {
          edit(nextGate, true, gates);
          nudgeSession.current = { gateId: gate.id, at: now };
        }
        return;
      }
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      travel(e.shiftKey);
      return;
    }
    if (e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      travel(true);
    }
  };
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => keyHandlerRef.current(e);
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === ' ') setPeeking(false);
    };
    const clearPeek = () => setPeeking(false);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', clearPeek);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', clearPeek);
    };
  }, []);
  return {
    study,
    workspace,
    markSaved,
    saveWorkspaceFile,
    savedLocation: savedTarget
      ? { name: savedTarget.name, path: savedTarget.path, directory: savedTarget.directory }
      : null,
    removeSample,
    setSampleRole,
    renameSample,
    setSampleNaming,
    resetSampleNames,
    importMode,
    setImportMode,
    openImport,
    setLayout,
    dirty: shared.dirty,
    lut,
    fmo,
    setLut: (lut: c.ColormapName) => update({ lut }),
    setFmo: (fmo: boolean) => update({ fmo }),
    disabledComp,
    toggleComp,
    remove,
    openPlot,
    drillGate,
    drilled: !!drilled && !!gate,
    openStrategy,
    setStudy,
    index,
    change,
    load,
    sample,
    gates,
    gate,
    gateId,
    select,
    data,
    qc,
    root,
    exclude,
    setExclude,
    ev,
    mask,
    count,
    tool,
    setTool: pickTool,
    view,
    setView,
    swapAxes,
    tab,
    setTab,
    light,
    setLight,
    fontPreset,
    setFontPreset,
    zen,
    setZen,
    sidebarCollapsed,
    setSidebarCollapsed,
    peeking,
    hoveredGateId,
    setHoveredGateId,
    dialog,
    setDialog,
    notice,
    noticeTone,
    notify,
    setNoticePaused,
    task,
    busy: busy || shared.syncing,
    syncError: shared.syncError,
    updateWaiting: shared.updateWaiting,
    history,
    travel,
    edit,
    add,
    commit,
    proposal,
    propose,
    batch,
    useTemplate,
    upload,
    importFiles,
    connected,
    connectedAgents,
    activeAgentLabel,
    agentActivity,
    highlight,
    setHighlight,
    consoleOpen,
    setConsole,
  };
}
export type Studio = ReturnType<typeof useWorkspace>;
export const Context = createContext<Studio>(null!);
export const useStudio = () => useContext(Context);
