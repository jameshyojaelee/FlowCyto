import { Component, lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { computePopulationStats, exportPrismPzfx, serializeWorkspaceJson } from '@flowcyto/cyto-core';
import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-sans/500.css';
import '@fontsource/ibm-plex-sans/600.css';
import '@fontsource/ibm-plex-sans/700.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import '@fontsource/ibm-plex-mono/600.css';
import '@fontsource/ibm-plex-mono/700.css';
import '@fontsource/source-sans-3/400.css';
import '@fontsource/source-sans-3/500.css';
import '@fontsource/source-sans-3/600.css';
import '@fontsource/source-sans-3/700.css';
import '@fontsource/source-code-pro/400.css';
import '@fontsource/source-code-pro/500.css';
import '@fontsource/source-code-pro/600.css';
import '@fontsource/source-code-pro/700.css';
import { MOD_KEY, useStudio, useWorkspace, Context, tabs, type Tab } from './store/workspaceStore';
import { start, popout, notionEmbed, acceptWaitingUpdate } from './store/windowManager';
import {
  getOsiHost,
  initOsiMobileDocument,
  isOsiMobileHost,
  listenOsiEvent,
  osiSaveOrShareFile,
  triggerHaptic,
} from './store/desktop';
import {
  buildSigCurveHandoff,
  sendHandoffToSigCurve,
  stableHandoffId,
} from './store/sigcurveHandoff';
import { WorkspaceTree } from './components/WorkspaceTree';
import { CanvasWorkspace } from './components/CanvasWorkspace';
import { CytoPlot } from './components/plots/CytoPlot';
import { Overlays, AiConsoleDrawer } from './components/Overlays';
import { Icon, num, pct, save } from './components/UI';
import './style.css';

const CompensationEditor = lazy(() =>
  import('./components/CompensationEditor').then((m) => ({ default: m.CompensationEditor })),
);
const StatsAndAssaysView = lazy(() =>
  import('./components/StatsAndAssaysView').then((m) => ({ default: m.StatsAndAssaysView })),
);
const HighDimExplorer = lazy(() =>
  import('./components/HighDimExplorer').then((m) => ({ default: m.HighDimExplorer })),
);
const LayoutComposer = lazy(() =>
  import('./components/LayoutComposer').then((m) => ({ default: m.LayoutComposer })),
);

function BrandGlyph() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden>
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.6" strokeOpacity="0.28" />
      <path d="M5 14c3.2 0 4.8-5 8-5 2.3 0 3.7 1.6 3.7 3.6 0 2.6-2.4 4.8-5.2 5.4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="13.5" cy="11.5" r="2.1" fill="var(--gate)" />
    </svg>
  );
}

function NotionEmbedView() {
  const s = useStudio();
  const parentId = s.gate?.parentId ?? 'root';
  const parentName =
    parentId === 'root' ? 'All Events' : (s.gates.find((g) => g.id === parentId)?.name ?? 'Parent');
  const parentCount = s.count(parentId);
  const activeCount = s.count(s.gateId);
  const openHref = (() => {
    const u = new URL(window.location.href);
    u.searchParams.delete('embed');
    if (s.study.fixture !== 'local') u.searchParams.set('fixture', s.study.fixture);
    u.searchParams.set('sample', String(s.index));
    if (s.gateId !== 'root') u.searchParams.set('gate', s.gateId);
    else u.searchParams.delete('gate');
    u.searchParams.set('x', s.view.x);
    u.searchParams.set('y', s.view.y);
    u.searchParams.set('theme', s.light ? 'light' : 'dark');
    if (s.exclude) u.searchParams.set('exclude', '1');
    else u.searchParams.delete('exclude');
    return u.toString();
  })();
  return (
    <div className="notionEmbed" data-testid="notion-embed-view">
      <div className="notionEmbedBar row spread">
        <div className="row min-w-0" style={{ gap: 8 }}>
          <BrandGlyph />
          <strong className="truncate">{s.sample.name}</strong>
          <code className="muted" data-testid="gate-count">
            {num(activeCount)} ({pct(activeCount, parentCount)} of {parentName})
          </code>
        </div>
        <div className="row" style={{ gap: 6 }}>
          <select aria-label="Population" value={s.gateId} onChange={(e) => s.select(e.target.value)}>
            <option value="root">All Events</option>
            {s.gates.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="flat iconOnly"
            data-testid="theme-toggle"
            aria-label={s.light ? 'Dark Mode' : 'Light Mode'}
            onClick={() => s.setLight(!s.light)}
          >
            <Icon name={s.light ? 'moon' : 'sun'} size={14} />
          </button>
          <a className="notionOpenLink" href={openHref} target="_blank" rel="noreferrer">
            Open in FlowCyto
          </a>
        </div>
      </div>
      <div className="notionEmbedBody">
        <CytoPlot v={s.view} gate={s.gate} lut={s.lut} />
      </div>
    </div>
  );
}

function SyncError({ s }: { s: ReturnType<typeof useWorkspace> }) {
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  async function saveCopy() {
    setSaving(true);
    setMessage('');
    try {
      // The previous workspace is still in memory. Never reuse or replace either window's save target.
      const json = serializeWorkspaceJson(s.workspace());
      const result = await save('recovered.flowcyto.json', json, 'application/json');
      if (result.status === 'saved') setMessage('Check ' + result.name + ' before reloading.');
      if (result.status === 'download-requested') {
        setMessage('Download requested. Check your downloads for ' + result.name + ' before reloading.');
      }
    } catch (error) {
      setMessage('Could not save a copy: ' + (error instanceof Error ? error.message : String(error)));
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="loading errorScreen" role="alert">
      <p>{s.syncError}</p>
      {s.notice && s.noticeTone === 'error' && <p>{s.notice}</p>}
      {s.dirty && (
        <>
          <p>
            {s.updateWaiting
              ? 'Another window sent an update. Save a copy before switching or reloading to keep your edits.'
              : 'Reloading will discard unsaved changes to the previous workspace.'}
          </p>
          <button type="button" disabled={saving || s.busy} onClick={saveCopy}>
            Save a copy
          </button>
          {message && <p role="status">{message}</p>}
          {s.updateWaiting && (
            <button type="button" disabled={saving || s.busy} onClick={acceptWaitingUpdate}>
              Switch to updated workspace
            </button>
          )}
        </>
      )}
      <button type="button" className="primary" disabled={saving} onClick={() => window.location.reload()}>
        Reload Studio
      </button>
    </div>
  );
}

const OSI_COMPACT_QUERY = '(max-width: 1023px)';

/** True inside the iOS/iPadOS host below 1024px, where the sidebar becomes a slide-over drawer. */
function useOsiCompact(enabled: boolean): boolean {
  const [compact, setCompact] = useState(() => enabled && window.matchMedia(OSI_COMPACT_QUERY).matches);
  useEffect(() => {
    if (!enabled) return undefined;
    const query = window.matchMedia(OSI_COMPACT_QUERY);
    const update = () => setCompact(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, [enabled]);
  return compact;
}

function Studio() {
  const s = useWorkspace();
  const osiHost = getOsiHost();
  const isOsiMobile = isOsiMobileHost();
  const osiCompact = useOsiCompact(isOsiMobile);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerToggleRef = useRef<HTMLButtonElement>(null);
  const drawerCloseRef = useRef<HTMLButtonElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [saveMenuOpen, setSaveMenuOpen] = useState(false);
  const [sendingSigCurve, setSendingSigCurve] = useState(false);
  const saveMenuRef = useRef<HTMLDivElement>(null);
  const dragDepth = useRef(0);

  useEffect(() => {
    initOsiMobileDocument();
  }, []);

  useEffect(() => {
    if (!isOsiMobile) return undefined;
    let stop: (() => void) | undefined;
    void listenOsiEvent('osi:memory-warning', () => {
      window.dispatchEvent(new CustomEvent('flowcyto:clear-plot-cache'));
    }).then((unlisten) => {
      stop = unlisten;
    });
    return () => stop?.();
  }, [isOsiMobile]);

  // Never leave the drawer over a dialog, a newly loaded study, zen mode, or a rotated iPad.
  useEffect(() => {
    setDrawerOpen(false);
  }, [osiCompact, s.dialog, s.study.fixture, s.zen]);

  useEffect(() => {
    if (drawerOpen) drawerCloseRef.current?.focus({ preventScroll: true });
  }, [drawerOpen]);

  useEffect(() => {
    if (!osiCompact) return;
    navRef.current
      ?.querySelector('[aria-current="page"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [osiCompact, s.tab]);

  function closeDrawer() {
    setDrawerOpen(false);
    drawerToggleRef.current?.focus({ preventScroll: true });
  }

  async function handleMobileSendToSigCurve() {
    if (sendingSigCurve) return;
    setSendingSigCurve(true);
    try {
      const metricChannel =
        s.data.channels.find((ch) => !ch.isScatterOrTime)?.name ?? s.data.channels[0]?.name ?? 'FSC-A';
      const samples = s.study.samples.filter((a) => a.role === 'sample');
      const gateList = s.gates;
      if (gateList.length === 0) {
        s.notify('Draw or load at least one gate before sending to SigCurve.', 'warn');
        return;
      }
      const headers = ['Sample'];
      for (const g of gateList) headers.push(`${g.name} % Parent`);
      const prismSamples: Array<{ sampleName: string; stats: ReturnType<typeof computePopulationStats> }> = [];
      const sampleStats: Array<{
        sampleId: string;
        sampleName: string;
        role: string;
        qcPassed: boolean;
        stats: ReturnType<typeof computePopulationStats>;
      }> = [];
      const rows = samples.map((sample) => {
        const stats = computePopulationStats(sample.data, sample.gates, {
          transforms: s.study.workspace.transforms,
          rootMask: s.exclude ? sample.qc.mask : undefined,
        });
        prismSamples.push({ sampleName: sample.name, stats });
        sampleStats.push({
          sampleId: sample.fileName || sample.name,
          sampleName: sample.name,
          role: sample.role,
          qcPassed: sample.qc.passed,
          stats,
        });
        const row: Array<string | number> = [sample.name];
        for (const g of gateList) {
          const st = stats.find((x) => x.gateId === g.id);
          row.push(st && st.pctParent !== null ? st.pctParent : Number.NaN);
        }
        return row;
      });
      const pzfxXml = exportPrismPzfx([{ groupName: s.study.workspace.name || 'FlowCyto', samples: prismSamples }]);
      const handoffId = stableHandoffId(
        s.study.workspace.id,
        s.study.fixture,
        samples.map((x) => x.name),
      );
      const payload = buildSigCurveHandoff({
        handoffId,
        studyTitle: s.study.workspace.name || s.sample.name,
        metricChannel,
        groupTable: { headers, rows },
        pzfxXml,
        sampleMetadata: s.study.workspace.sampleMetadata,
        sampleStats,
        workspaceId: s.study.workspace.id,
        qcFilterApplied: s.exclude,
      });
      await sendHandoffToSigCurve(payload);
    } catch (e) {
      s.notify(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setSendingSigCurve(false);
    }
  }

  async function handleMobileShareWorkspace() {
    try {
      const json = serializeWorkspaceJson(s.workspace());
      const name = `${(s.study.workspace.name || 'flowcyto-study').replace(/[^a-z0-9._-]+/gi, '-')}.flowcyto.json`;
      await osiSaveOrShareFile(name, json, 'application/json');
      triggerHaptic('success');
    } catch (e) {
      s.notify(e instanceof Error ? e.message : String(e), 'error');
    }
  }

  useEffect(() => {
    document.documentElement.dataset.theme = s.light ? 'light' : 'dark';
  }, [s.light]);

  useEffect(() => {
    if (!saveMenuOpen) return undefined;
    const onPointerDown = (e: PointerEvent) => {
      if (saveMenuRef.current && !saveMenuRef.current.contains(e.target as Node)) {
        setSaveMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSaveMenuOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [saveMenuOpen]);

  useEffect(() => {
    dragDepth.current = 0;
    setDraggingFiles(false);
  }, [s.dialog]);

  useEffect(() => {
    const clearDrag = () => {
      dragDepth.current = 0;
      setDraggingFiles(false);
    };
    window.addEventListener('drop', clearDrag, true);
    window.addEventListener('dragend', clearDrag, true);
    window.addEventListener('blur', clearDrag);
    return () => {
      window.removeEventListener('drop', clearDrag, true);
      window.removeEventListener('dragend', clearDrag, true);
      window.removeEventListener('blur', clearDrag);
    };
  }, []);

  if (s.syncError) return <SyncError s={s} />;
  const Page = {
    canvas: CanvasWorkspace,
    layout: LayoutComposer,
    compensation: CompensationEditor,
    stats: StatsAndAssaysView,
    highdim: HighDimExplorer,
  }[s.tab];
  const appClass = [
    'app',
    popout ? 'popout' : '',
    notionEmbed ? 'embed' : '',
    !popout && !notionEmbed && s.sidebarCollapsed ? 'sidebar-collapsed' : '',
    !popout && !notionEmbed && s.zen ? 'zen' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const isLocal = s.study.fixture === 'local';
  return (
    <Context.Provider value={s}>
      <div
        className={appClass}
        data-theme={s.light ? 'light' : 'dark'}
        onDragEnter={(e) => {
          if (e.dataTransfer?.types?.includes('Files')) {
            e.preventDefault();
            dragDepth.current++;
            if (s.dialog !== 'migration') setDraggingFiles(true);
          }
        }}
        onDragOver={(e) => {
          if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
        }}
        onDragLeave={() => {
          dragDepth.current = Math.max(0, dragDepth.current - 1);
          if (dragDepth.current === 0) setDraggingFiles(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          dragDepth.current = 0;
          setDraggingFiles(false);
          if (!e.dataTransfer.files.length) return;
          const files = e.dataTransfer.files;
          let mode: 'replace' | 'append' = 'replace';
          if (s.dialog === 'migration') {
            mode = isLocal ? s.importMode : 'replace';
          } else if (isLocal && Array.from(files).every((f) => /\.(fcs|lmd)$/i.test(f.name))) {
            mode = 'append';
          }
          s.upload(files, undefined, mode);
        }}
      >
        {popout ? (
          <CanvasWorkspace key={s.study.fixture + s.index} />
        ) : notionEmbed ? (
          <NotionEmbedView />
        ) : (
          <>
            {osiHost && (
              <div className="osiMobileBar" data-testid="osi-mobile-host-bar">
                <button
                  type="button"
                  className="osiHubBtn"
                  onClick={() => {
                    triggerHaptic('light');
                    osiHost.returnToHub();
                  }}
                >
                  ← Hub
                </button>
                <span className="osiStudioTitle">FlowCyto</span>
                <div className="osiBarActions">
                  {osiCompact && !s.zen && (
                    <button
                      ref={drawerToggleRef}
                      type="button"
                      className="osiActionBtn"
                      data-testid="osi-drawer-toggle"
                      aria-expanded={drawerOpen}
                      aria-controls="osi-drawer"
                      onClick={() => {
                        triggerHaptic('light');
                        setDrawerOpen(!drawerOpen);
                      }}
                    >
                      <span aria-hidden>☰</span> Samples
                    </button>
                  )}
                  <button
                    type="button"
                    className="osiActionBtn"
                    aria-label="Send to SigCurve"
                    disabled={sendingSigCurve}
                    onClick={() => void handleMobileSendToSigCurve()}
                  >
                    {sendingSigCurve ? 'Sending…' : 'SigCurve'}
                  </button>
                  <button
                    type="button"
                    className="osiActionBtn"
                    onClick={() => void handleMobileShareWorkspace()}
                  >
                    Share
                  </button>
                </div>
              </div>
            )}
            {!s.zen && (
              <header className="row">
                <div className="brand row">
                  <button
                    type="button"
                    className="flat railToggle"
                    title={
                      s.sidebarCollapsed
                        ? `Show sidebar (${MOD_KEY}\\)`
                        : `Hide sidebar (${MOD_KEY}\\)`
                    }
                    aria-label="Toggle sidebar"
                    aria-expanded={!s.sidebarCollapsed}
                    onClick={() => s.setSidebarCollapsed(!s.sidebarCollapsed)}
                  >
                    <Icon name="sidebar" size={15} />
                  </button>
                  <BrandGlyph />
                  <span>FlowCyto</span>
                </div>
                <nav className="row" aria-label="Primary navigation" ref={navRef}>
                  {(Object.keys(tabs) as Tab[]).map((k) => (
                    <button
                      key={k}
                      data-testid={'tab-' + k}
                      aria-current={s.tab === k ? 'page' : undefined}
                      className={s.tab === k ? 'current' : ''}
                      onClick={() => s.setTab(k)}
                    >
                      <Icon name={k} size={15} />
                      {osiCompact && k === 'stats' ? 'Stats' : tabs[k]}
                    </button>
                  ))}
                </nav>
                <div className="row ml-auto headerActions">
                  <button
                    type="button"
                    className="headerOpenBtn"
                    data-testid="header-open-data"
                    title={`New workspace, load FCS/LMD/WSP files, or pick a demo (${MOD_KEY}O)`}
                    onClick={() => s.openImport('replace')}
                  >
                    <Icon name="folder" size={14} />
                    <span>Open / New</span>
                  </button>
                  <div className="headerSaveGroup" ref={saveMenuRef}>
                    <button
                      type="button"
                      className="headerSaveBtn"
                      data-testid="header-save-workspace"
                      aria-label={s.dirty ? 'Save workspace (unsaved changes)' : 'Save workspace'}
                      title={
                        s.savedLocation
                          ? `Save to ${s.savedLocation.path ?? s.savedLocation.name} (${MOD_KEY}S)`
                          : `Save workspace — choose folder & filename (${MOD_KEY}S)`
                      }
                      onClick={() => {
                        setSaveMenuOpen(false);
                        void s.saveWorkspaceFile(false);
                      }}
                    >
                      <Icon name="save" size={14} />
                      <span>Save</span>
                      {s.dirty && <span className="dirtyDot" aria-hidden>•</span>}
                    </button>
                    <button
                      type="button"
                      className="headerSaveCaret"
                      data-testid="header-save-menu"
                      aria-label="Save options"
                      aria-haspopup="menu"
                      aria-expanded={saveMenuOpen}
                      title={`Save As… — choose folder & filename (⇧${MOD_KEY}S)`}
                      onClick={() => setSaveMenuOpen((open) => !open)}
                    >
                      <Icon name="down" size={11} />
                    </button>
                    {saveMenuOpen && (
                      <div className="headerSaveMenu card" role="menu" data-testid="header-save-dropdown">
                        <button
                          type="button"
                          role="menuitem"
                          className="headerSaveMenuItem"
                          data-testid="header-save-direct"
                          onClick={() => {
                            setSaveMenuOpen(false);
                            void s.saveWorkspaceFile(false);
                          }}
                        >
                          <span className="headerSaveMenuRow">
                            <strong>Save</strong>
                            <code>{MOD_KEY}S</code>
                          </span>
                          <span
                            className="headerSaveMenuSub"
                            title={s.savedLocation?.path ?? s.savedLocation?.name}
                          >
                            {s.savedLocation ? s.savedLocation.name : 'Choose folder & filename…'}
                          </span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="headerSaveMenuItem"
                          data-testid="header-save-as"
                          onClick={() => {
                            setSaveMenuOpen(false);
                            void s.saveWorkspaceFile(true);
                          }}
                        >
                          <span className="headerSaveMenuRow">
                            <strong>Save As…</strong>
                            <code>⇧{MOD_KEY}S</code>
                          </span>
                          <span className="headerSaveMenuSub">Choose a new folder &amp; filename</span>
                        </button>
                      </div>
                    )}
                  </div>
                  {!isOsiMobile && (
                    <button
                      type="button"
                      className="headerAiBtn"
                      data-testid="header-connect-ai"
                      title={
                        s.activeAgentLabel
                          ? `Connected: ${s.activeAgentLabel} (MCP) — type prompts there to update FlowCyto live`
                          : 'Connect Claude, ChatGPT, Codex, Cursor, or Gemini — no API key needed'
                      }
                      onClick={() => s.setDialog('agent')}
                    >
                      <Icon name="ai" size={14} />
                      <span>{s.activeAgentLabel ?? 'Connect AI'}</span>
                      {s.activeAgentLabel && <span className="aiLiveDot" data-testid="header-ai-live-dot" aria-hidden />}
                    </button>
                  )}
                  <button
                    type="button"
                    className="cmdTrigger"
                    aria-label="Command palette"
                    onClick={() => s.setDialog('palette')}
                  >
                    <Icon name="search" size={14} />
                    <span>Commands</span>
                    <code>{MOD_KEY}K</code>
                  </button>
                  <button
                    type="button"
                    className="flat iconOnly"
                    data-testid="header-guide"
                    aria-label="Quick Guide & Shortcuts"
                    title="Quick Guide & Shortcuts (?)"
                    onClick={() => s.setDialog('guide')}
                  >
                    <Icon name="help" size={15} />
                  </button>
                  <button
                    type="button"
                    className="flat iconOnly"
                    data-testid="theme-toggle"
                    aria-label={s.light ? 'Dark Mode' : 'Light Mode'}
                    title={s.light ? 'Switch to Dark Mode' : 'Switch to Light Mode'}
                    onClick={() => s.setLight(!s.light)}
                  >
                    <Icon name={s.light ? 'moon' : 'sun'} size={15} />
                  </button>
                </div>
              </header>
            )}
            {osiCompact
              ? !s.zen && (
                  <>
                    <div
                      className={'osiDrawerBackdrop' + (drawerOpen ? ' open' : '')}
                      data-testid="osi-drawer-backdrop"
                      aria-hidden
                      onClick={closeDrawer}
                    />
                    <div
                      id="osi-drawer"
                      className={'osiDrawer' + (drawerOpen ? ' open' : '')}
                      data-testid="osi-drawer"
                      role="dialog"
                      aria-label="Workspace, samples and populations"
                      inert={!drawerOpen}
                      onKeyDown={(e) => {
                        if (e.key !== 'Escape' || e.defaultPrevented) return;
                        e.stopPropagation();
                        closeDrawer();
                      }}
                      onClick={(e) => {
                        // Picking a sample or population returns to the plot; row actions keep the drawer open.
                        if ((e.target as HTMLElement).closest('button.sample, button.population')) closeDrawer();
                      }}
                    >
                      <div className="osiDrawerHead row spread">
                        <strong>FlowCyto</strong>
                        <div className="row">
                          <button
                            type="button"
                            className="flat iconOnly"
                            aria-label="Quick Guide"
                            onClick={() => s.setDialog('guide')}
                          >
                            <Icon name="help" size={18} />
                          </button>
                          <button
                            type="button"
                            className="flat iconOnly"
                            aria-label={s.light ? 'Dark Mode' : 'Light Mode'}
                            onClick={() => s.setLight(!s.light)}
                          >
                            <Icon name={s.light ? 'moon' : 'sun'} size={18} />
                          </button>
                          <button
                            ref={drawerCloseRef}
                            type="button"
                            className="flat iconOnly"
                            data-testid="osi-drawer-close"
                            aria-label="Close samples"
                            onClick={closeDrawer}
                          >
                            <Icon name="close" size={18} />
                          </button>
                        </div>
                      </div>
                      <WorkspaceTree />
                    </div>
                  </>
                )
              : !s.sidebarCollapsed && !s.zen && <WorkspaceTree />}
            <main>
              <Suspense fallback={<p className="page">Loading view…</p>}>
                <Page
                  key={
                    s.study.fixture +
                    '|' +
                    s.data.channels.map((c) => c.name).join('|')
                  }
                />
              </Suspense>
            </main>
            {!s.zen && <AiConsoleDrawer />}
          </>
        )}
        <Overlays />
        {draggingFiles && s.dialog !== 'migration' && (
          <div className="dropVeil" aria-hidden>
            <div className="card dropCard">
              <Icon name="import" size={26} />
              <strong>
                {isLocal
                  ? 'Drop FCS/LMD files to add to current project'
                  : 'Drop files to start a local workspace'}
              </strong>
              <span className="muted">.fcs · .lmd · .acs · .wsp · .xml · .flowcyto</span>
            </div>
          </div>
        )}
        {s.notice && (
          <div
            className={'toast toast-' + s.noticeTone}
            role={s.noticeTone === 'error' ? 'alert' : 'status'}
            onMouseEnter={() => s.setNoticePaused(true)}
            onMouseLeave={() => s.setNoticePaused(false)}
          >
            <span className="toastText">{s.notice}</span>
            <button
              type="button"
              className="flat iconOnly toastClose"
              aria-label="Dismiss notification"
              onClick={() => s.notify('')}
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        )}
        {s.busy && (
          <div className="busy" aria-label="Computing">
            <div />
          </div>
        )}
      </div>
    </Context.Provider>
  );
}
class StudioErrorBoundary extends Component<
  { children: ReactNode },
  { hasError: boolean; error: unknown }
> {
  state: { hasError: boolean; error: unknown } = { hasError: false, error: null };
  static getDerivedStateFromError(error: unknown) {
    return { hasError: true, error };
  }
  render() {
    if (this.state.hasError) {
      const message =
        this.state.error instanceof Error ? this.state.error.message : String(this.state.error);
      return (
        <div className="loading errorScreen" role="alert">
          <p>FlowCyto encountered a rendering error: {message}</p>
          <button
            type="button"
            className="primary"
            onClick={() => {
              this.setState({ hasError: false, error: null });
              window.location.reload();
            }}
          >
            Reload Studio
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

const root = createRoot(document.getElementById('root')!);

// Cookie-free Web Studio session ping (strictly browser-only on deployed OSI HTTPS origins)
try {
  const isTauri = '__TAURI_INTERNALS__' in window || '__TAURI__' in window;
  const host = window.location.hostname;
  const isDeployedWeb =
    window.location.protocol === 'https:' &&
    (host === 'jameshyojaelee.github.io' ||
      host === 'openscienceinfra.com' ||
      host === 'app.openscienceinfra.com');
  if (!isTauri && isDeployedWeb && !window.sessionStorage.getItem('osi:studio_open:flowcyto')) {
    window.sessionStorage.setItem('osi:studio_open:flowcyto', '1');
    void fetch('https://openscienceinfra.com/api/event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app: 'flowcyto', event: 'studio_open', surface: 'web-studio', detail: 'web' }),
      keepalive: true,
    }).catch(() => {});
  }
} catch {
  /* ignore storage/network errors */
}

root.render(
  <div className="loading">
    <img src="./flowcyto-icon.svg" width="42" alt="" />
    Opening FlowCyto…
  </div>,
);
start()
  .then(() =>
    root.render(
      <StudioErrorBoundary>
        <Studio />
      </StudioErrorBoundary>,
    ),
  )
  .catch((e) =>
    root.render(
      <div className="loading errorScreen" role="alert">
        <p>{e instanceof Error ? e.message : String(e)}</p>
        <button type="button" className="primary" onClick={() => window.location.reload()}>
          Reload Studio
        </button>
      </div>,
    ),
  );
