import { useEffect, useState } from 'react';
import { BUILTIN_GATING_TEMPLATES } from '@flowcyto/cyto-data';
import { resolveChannelIndex, type MigrationSourceType } from '@flowcyto/cyto-core';
import { DesktopActions } from './DesktopActions';
import { NotionModal } from './NotionModal';
import { isOsiMobileHost, pickFilesMobile } from '../store/desktop';
import { AgentHubModal } from './AgentHubModal';
import { SampleNamesModal } from './SampleNamesModal';
import {
  APP_VERSION,
  checkDesktopUpdate,
  installSignedDesktopUpdate,
  openDownloadPage,
} from '../store/desktop';
import { getState, popout } from '../store/windowManager';
import { fixtures, type Fixture } from '../store/model';
import { FONT_PRESETS, MOD_KEY, tabs, useStudio, viewFor, type Tab } from '../store/workspaceStore';
import { mergeGates } from '../store/gates';
import { run } from '../store/compute';
import { Icon, Modal, num } from './UI';

export function Overlays() {
  const s = useStudio(),
    [query, set] = useState(''),
    [position, pick] = useState(0);
  const [source, setSource] = useState<MigrationSourceType>();
  const [pendingMeta, setPendingMeta] = useState<File[] | null>(null);
  const isLocal = s.study.fixture === 'local';
  useEffect(() => {
    if (s.dialog !== 'migration') {
      setSource(undefined);
      setPendingMeta(null);
    }
  }, [s.dialog]);
  const close = () => {
    s.setDialog(null);
    set('');
    pick(0);
    setSource(undefined);
    setPendingMeta(null);
  };
  const actions: Array<{ section: string; label: string; hint?: string; run: () => void }> = [
    ...Object.entries(tabs).map(([k, v]) => ({
      section: 'Navigate',
      label: 'Go to ' + v,
      run: () => s.setTab(k as Tab),
    })),
    { section: 'Actions', label: 'Quick Guide & Shortcuts', hint: '?', run: () => s.setDialog('guide') },
    {
      section: 'Actions',
      label: 'New Workspace / Open FCS Files',
      hint: MOD_KEY + 'O',
      run: () => s.openImport('replace'),
    },
    ...(isLocal
      ? [{ section: 'Actions', label: 'Add Samples to Current Workspace', run: () => s.openImport('append') }]
      : []),
    {
      section: 'Actions',
      label: 'Save Workspace (.flowcyto.json)',
      hint: MOD_KEY + 'S',
      run: () => void s.saveWorkspaceFile(false),
    },
    {
      section: 'Actions',
      label: 'Save Workspace As… (.flowcyto.json)',
      hint: '⇧' + MOD_KEY + 'S',
      run: () => void s.saveWorkspaceFile(true),
    },
    { section: 'Actions', label: 'Auto-Gate', run: s.propose },
    { section: 'Actions', label: 'Import / Migrate', run: () => s.openImport('replace') },
    { section: 'Actions', label: 'Swap X and Y axes', hint: 'X', run: s.swapAxes },
    ...(s.gate
      ? [
          {
            section: 'Actions',
            label: s.drilled ? 'Exit subset view' : 'Enter subset · ' + s.gate.name,
            run: () =>
              s.drilled
                ? s.select(s.gate!.id, s.gates, viewFor(s.data, s.gate!), false)
                : s.drillGate(s.gate!.id, true),
          },
        ]
      : []),
    {
      section: 'Actions',
      label: s.light ? 'Switch to Dark Mode' : 'Switch to Light Mode',
      run: () => s.setLight(!s.light),
    },
    { section: 'Actions', label: 'Toggle Zen Focus Mode', hint: 'Z', run: () => s.setZen(!s.zen) },
    {
      section: 'Actions',
      label: s.sidebarCollapsed ? 'Show Sidebar' : 'Hide Sidebar',
      hint: MOD_KEY + '\\',
      run: () => s.setSidebarCollapsed(!s.sidebarCollapsed),
    },
    { section: 'Actions', label: 'Apply gates to group', run: s.batch },
    {
      section: 'Actions',
      label: 'Customize Sample Display Names…',
      run: () => s.setDialog('sample-names'),
    },
    { section: 'Actions', label: 'Export / Publish to Notion', run: () => s.setDialog('notion') },
    { section: 'Actions', label: 'Open AI Agent Hub & Diagnostics', run: () => s.setDialog('agent') },
    { section: 'Actions', label: 'Open Bio/Cyto console', run: () => s.setConsole(true) },
    ...FONT_PRESETS.map((f) => ({
      section: 'Typography',
      label: 'Font · ' + f.label + (s.fontPreset === f.id ? ' ✓' : ''),
      run: () => s.setFontPreset(f.id),
    })),
    ...s.gates.map((g) => ({
      section: 'Populations',
      label: 'Gate · ' + g.name,
      run: () => {
        s.select(g.id);
        s.setTab('canvas');
      },
    })),
    ...s.study.samples.map((a, i) => ({
      section: 'Samples',
      label: 'Sample · ' + a.name,
      run: () => s.change(s.study, i),
    })),
    ...BUILTIN_GATING_TEMPLATES.map((t) => ({
      section: 'Templates',
      label: 'Template · ' + t.name,
      run: () => s.useTemplate(t.id),
    })),
  ];
  const filtered = actions.filter(
    (item) =>
      (!popout ||
        (!item.label.startsWith('Go to ') &&
          item.label !== 'Open Bio/Cyto console' &&
          item.label !== 'Import / Migrate' &&
          item.label !== 'New Workspace / Open FCS Files' &&
          item.label !== 'Add Samples to Current Workspace' &&
          item.label !== 'Save Workspace (.flowcyto.json)' &&
          item.label !== 'Toggle Zen Focus Mode' &&
          !item.label.endsWith('Sidebar'))) &&
      (item.label + ' ' + item.section).toLowerCase().includes(query.toLowerCase()),
  );
  const choose = (i: number) => {
    close();
    filtered[i]?.run();
  };
  if (s.dialog === 'palette')
    return (
      <Modal id="command-palette" title="Commands" close={close}>
        <input
          autoFocus
          type="search"
          aria-label="Search commands"
          placeholder="Search actions, fonts, samples, gates, templates…"
          value={query}
          onChange={(e) => {
            set(e.target.value);
            pick(0);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              choose(position);
            }
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              const p = Math.max(
                0,
                Math.min(filtered.length - 1, position + (e.key === 'ArrowDown' ? 1 : -1)),
              );
              pick(p);
              document.getElementById('cmd' + p)?.scrollIntoView({ block: 'nearest' });
            }
          }}
        />
        <div className="list" role="listbox" aria-label="Matching commands">
          {filtered.length === 0 ? (
            <p className="emptyState">No matching commands.</p>
          ) : (
            filtered.map((item, i) => {
              const showSection = i === 0 || filtered[i - 1].section !== item.section;
              return (
                <div key={item.section + ':' + item.label + ':' + i}>
                  {showSection && <div className="cmdSection">{item.section}</div>}
                  <button
                    className={'flat ' + (position === i ? 'active' : '')}
                    id={'cmd' + i}
                    role="option"
                    aria-selected={position === i}
                    onClick={() => choose(i)}
                  >
                    <span className="truncate">{item.label}</span>
                    {item.hint && <kbd className="ml-auto">{item.hint}</kbd>}
                  </button>
                </div>
              );
            })
          )}
        </div>
        <div className="cmdShortcuts muted">
          <span>V Select</span>
          <span>P Poly</span>
          <span>R Rect</span>
          <span>E Ellipse</span>
          <span>Q Quad</span>
          <span>G Range</span>
          <span>Space Peek</span>
          <span>[ ] Flip sample</span>
        </div>
      </Modal>
    );
  if (s.dialog === 'migration') {
    const effectiveMode: 'replace' | 'append' = isLocal ? s.importMode : 'replace';
    const handleMigrationFiles = (incoming: FileList | File[]) => {
      const list = Array.from(incoming);
      if (!list.length) return;
      if (effectiveMode === 'replace' && !isLocal) {
        const hasEvents = list.some((f) => /\.(fcs|lmd|acs)$/i.test(f.name));
        const hasFlowcyto = list.some((f) => /\.(flowcyto|json)$/i.test(f.name));
        if (!hasEvents && !hasFlowcyto) {
          setPendingMeta(list);
          return;
        }
      }
      setPendingMeta(null);
      s.upload(list, source, effectiveMode);
    };
    const demoMeta: Record<Fixture, string> = {
      pbmc: '12 tubes · Compensation, FMO & full T/B/NK hierarchy',
      spectral: '16 detectors · OLS / WLS / NNLS spectral unmixing + AF',
      cytof: 'Mass cytometry · Arcsinh cofactor 5 immune panel',
      cycle: 'DNA cell-cycle S-phase fit & CFSE proliferation peaks',
      beads: '6-plex cytokine standard curve & interpolated concentrations',
    };
    return (
      <Modal id="migration-modal" title="New Workspace & Open Data" close={close}>
        <div
          className="importModeBar"
          role="tablist"
          aria-label="Import mode"
          onKeyDown={(e) => {
            if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && isLocal) {
              e.preventDefault();
              s.setImportMode(effectiveMode === 'replace' ? 'append' : 'replace');
            }
          }}
        >
          <button
            type="button"
            role="tab"
            aria-selected={effectiveMode === 'replace'}
            data-testid="import-mode-replace"
            className={effectiveMode === 'replace' ? 'active' : ''}
            onClick={() => s.setImportMode('replace')}
          >
            Start New Workspace
          </button>
          <button
            type="button"
            role="tab"
            disabled={!isLocal}
            aria-selected={effectiveMode === 'append'}
            data-testid="import-mode-append"
            title={
              isLocal
                ? 'Append more .fcs/.lmd files to your current local project'
                : 'Switch to your own files first — starts a fresh local project'
            }
            className={effectiveMode === 'append' ? 'active' : ''}
            onClick={() => {
              if (isLocal) s.setImportMode('append');
            }}
          >
            Add Samples to Current
          </button>
        </div>
        {!isLocal && (
          <p className="smallText">
            Switch to your own files first — uploading below starts a fresh local project separate from demo data.
          </p>
        )}
        <p className="importLead">
          {effectiveMode === 'replace'
            ? 'Load your own FCS/LMD/ACS files, or select a saved FlowCyto (.flowcyto.json), FlowJo (.wsp), or Beckman CytExpert (.xit) file together with its .fcs files.'
            : 'Append additional .fcs or .lmd files to your current local project without losing existing samples or gates.'}
        </p>
        <label
          className="drop"
          onDragOver={(e) => {
            if (e.dataTransfer?.types?.includes('Files')) {
              e.preventDefault();
              e.stopPropagation();
            }
          }}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (e.dataTransfer.files.length) handleMigrationFiles(e.dataTransfer.files);
          }}
        >
          <Icon name="import" size={28} />
          <strong>
            {effectiveMode === 'replace'
              ? 'Drop files here or click to choose from computer'
              : 'Drop additional FCS/LMD files or click to browse'}
          </strong>
          <span>
            {effectiveMode === 'replace'
              ? 'Raw data: .fcs (2.0–3.2), .lmd, .acs · Workspaces: .flowcyto.json, .wsp, .xit, .xml, .csv, .mtx'
              : 'Event files only: .fcs (2.0–3.2), .lmd (existing samples & gates stay intact)'}
          </span>
          <input
            className="sr-only"
            data-testid="file-input"
            type="file"
            multiple
            accept={
              effectiveMode === 'append'
                ? '.fcs,.lmd'
                : '.fcs,.lmd,.acs,.wsp,.xit,.xitm,.xitc,.xml,.csv,.tsv,.mtx,.json,.flowcyto'
            }
            onChange={(e) => {
              if (e.target.files?.length) handleMigrationFiles(e.target.files);
              e.target.value = '';
            }}
          />
        </label>
        {isOsiMobileHost() && (
          <button
            type="button"
            className="primary"
            data-testid="osi-pick-files"
            onClick={() => {
              const exts =
                effectiveMode === 'append'
                  ? ['fcs', 'lmd']
                  : ['fcs', 'lmd', 'acs', 'wsp', 'xit', 'xml', 'csv', 'tsv', 'mtx', 'json', 'flowcyto'];
              void pickFilesMobile(exts, true)
                .then((picked) => {
                  if (!picked.length) return;
                  const files = picked.map(
                    (p) =>
                      new File([new Uint8Array(p.bytes)], p.name, {
                        type: 'application/octet-stream',
                      }),
                  );
                  handleMigrationFiles(files);
                })
                .catch((err) => s.notify(err instanceof Error ? err.message : String(err), 'error'));
            }}
          >
            Browse Files / OSI Vault
          </button>
        )}
        <p className="smallText" style={{ margin: 0 }}>
          100% local — unpublished <code>.fcs</code> files never leave your machine. Want real public datasets to
          stress-test? Download any study from{' '}
          <a href="https://flowrepository.org/" target="_blank" rel="noreferrer">
            FlowRepository
          </a>{' '}
          and drop the files above.
        </p>
        {pendingMeta && (
          <div className="warnBanner" role="note" data-testid="meta-demo-confirm">
            <p style={{ margin: '0 0 8px', color: 'inherit' }}>
              <strong>No .fcs event files were selected</strong> with{' '}
              <code>{pendingMeta.map((f) => f.name).join(', ')}</code>. Choose matching <code>.fcs</code> files
              to start your own local workspace, or explicitly apply its gates/matrix onto the active demo sample (
              <strong>Demo · {s.sample.name}</strong>).
            </p>
            <div className="row wrap">
              <label className="primaryBtnLabel">
                <input
                  className="sr-only"
                  data-testid="meta-attach-fcs"
                  type="file"
                  multiple
                  accept=".fcs,.lmd,.acs"
                  onChange={(e) => {
                    if (e.target.files?.length) {
                      const combined = [...pendingMeta, ...Array.from(e.target.files)];
                      setPendingMeta(null);
                      s.upload(combined, source, 'replace');
                    }
                    e.target.value = '';
                  }}
                />
                Add matching .fcs files
              </label>
              <button
                type="button"
                data-testid="meta-apply-demo"
                onClick={() => {
                  const files = pendingMeta;
                  setPendingMeta(null);
                  s.upload(files, source, 'replace');
                }}
              >
                Apply to Demo ({s.sample.name})
              </button>
              <button type="button" className="flat" onClick={() => setPendingMeta(null)}>
                Cancel
              </button>
            </div>
          </div>
        )}
        {effectiveMode === 'replace' && (
          <details className="advancedImport">
            <summary>Migration source format override (optional)</summary>
            <label style={{ marginTop: 8 }}>
              Source{' '}
              <select
                value={source ?? ''}
                onChange={(e) => setSource((e.target.value as MigrationSourceType) || undefined)}
              >
                <option value="">Detect automatically from file</option>
                {['wsp', 'gatingml', 'matrix', 'cytobank', 'omiq', 'fcs-express'].map((k, i) => (
                  <option key={k} value={k}>
                    {['FlowJo WSP', 'Gating-ML 2.0', 'Compensation matrix', 'Cytobank', 'OMIQ', 'FCS Express'][i]}
                  </option>
                ))}
              </select>
            </label>
          </details>
        )}
        {window.__TAURI__ && !popout && <DesktopActions />}
        <div className="demoSection">
          <div className="row spread">
            <h3>Optional Procedural Sandboxes</h3>
            <span className="smallText">Synthesized in memory · 0 bundled .fcs files</span>
          </div>
          <div className="demoGrid">
            {(Object.entries(fixtures) as [Fixture, string][]).map(([key, title]) => (
              <button
                key={key}
                type="button"
                className={'demoCard ' + (s.study.fixture === key ? 'active' : '')}
                data-testid={'demo-card-' + key}
                onClick={() => {
                  close();
                  void s.load(key);
                }}
              >
                <span className="demoCardTitle">{title}</span>
                <span className="smallText">{demoMeta[key]}</span>
              </button>
            ))}
          </div>
        </div>
      </Modal>
    );
  }
  if (s.dialog === 'ai' && s.proposal) {
    const { proposals, check } = s.proposal;
    const fmoChMeta = check
      ? s.data.channels[resolveChannelIndex(s.data, check.channel)]
      : undefined;
    const fmoLabel = (fmoChMeta?.stain?.trim() || check?.channel || 'FMO') + ' FMO';
    return (
      <Modal id="proposal-modal" title="Proposed gates" close={close}>
        <p>Review core heuristic scores and estimated counts. Confidence is not a calibrated probability.</p>
        {check ? (
          <p className={check.passed && check.fmoTotalCount ? 'good' : 'warn'}>
            {fmoLabel} · {check.fmoTotalCount ? (check.passed ? 'PASS' : 'WARN') : 'insufficient events'} ·{' '}
            {check.fmoPositiveCount}/{check.fmoTotalCount} ({check.fmoLeakagePct}%) · limit{' '}
            {check.maxAllowedPct}%
          </p>
        ) : (
          <p>FMO check unavailable for these proposals.</p>
        )}
        <div className="list">
          {proposals.length === 0 ? (
            <p className="emptyState">
              No automatic gate proposals matched this panel&apos;s channels. You can draw gates directly on the canvas.
            </p>
          ) : (
            proposals.map((p) => (
              <div className="proposal" key={p.gate.id}>
                <div className="row spread">
                  <strong>{p.gate.name}</strong>
                  <code>
                    {num(p.estimatedCount)} events · {num(p.confidence * 100)}% confidence
                  </code>
                </div>
                <p>{p.rationale}</p>
              </div>
            ))
          )}
        </div>
        <button
          className="primary"
          disabled={!proposals.length}
          data-testid="accept-proposals"
          onClick={() =>
            s.task(async () => {
              const originStudy = s.study;
              const merged = mergeGates(
                s.gates,
                proposals.map((p) => p.gate),
              );
              await run('validate', s.data, merged, s.study.workspace.transforms);
              if (getState().study !== originStudy) return;
              s.commit(merged);
              s.select(s.gateId, merged);
              close();
              s.setTab('canvas');
            })
          }
        >
          Apply {proposals.length} proposals
        </button>
      </Modal>
    );
  }
  if (s.dialog === 'notion') return <NotionModal close={close} />;
  if (s.dialog === 'agent') return <AgentHubModal close={close} />;
  if (s.dialog === 'guide') {
    const mod = MOD_KEY;
    return (
      <Modal id="guide-modal" title="Quick Guide & Workflows" close={close}>
        <p className="importLead">
          Everything runs 100% locally on your computer — zero FCS data is ever uploaded. Here is where every core workflow lives:
        </p>
        <div className="guideGrid">
          <div className="guideCard">
            <strong>1. Load Data &amp; Workspaces</strong>
            <span>
              Click <b>Open / New</b> ({mod}O) or drag <code>.fcs</code>, <code>.lmd</code>, <code>.acs</code>, FlowJo <code>.wsp</code>, or <code>.flowcyto.json</code> anywhere. Use <b>+ Add</b> in Samples to append tubes, and <b>Save</b> ({mod}S) or <b>Save As…</b> (⇧{mod}S) to save straight into your project folder.
            </span>
            <button
              type="button"
              className="flat guideJump"
              onClick={() => s.openImport('replace')}
            >
              Open Workspace &amp; Data →
            </button>
          </div>
          <div className="guideCard">
            <strong>2. Gate, Drag &amp; Drill Down</strong>
            <span>
              Pick a tool (<code>P</code> Poly, <code>R</code> Rect, <code>E</code> Ellipse, <code>Q</code> Quad, <code>G</code> Range). Drag any gate by its body to move it, draw sibling gates on one plot, and <b>double-click</b> a gate (or click <b>Enter Subset</b>) to inspect its child population. Use <b>Inspect</b> to rename, recolor, tune Logicle/Arcsinh axes, or build Boolean gates.
            </span>
          </div>
          <div className="guideCard">
            <strong>3. Batch &amp; Compensation</strong>
            <span>
              Click <b>Apply Gates to Group</b> in the left sidebar to copy your gating tree to all biological samples. Open <b>Compensation</b> to edit spillover, auto-compute from single-stain controls, inspect SSM, or run spectral unmixing.
            </span>
            <button
              type="button"
              className="flat guideJump"
              onClick={() => {
                close();
                s.setTab('compensation');
              }}
            >
              Go to Compensation →
            </button>
          </div>
          <div className="guideCard">
            <strong>4. Publication Figures, Stats &amp; UMAP</strong>
            <span>
              Open <b>Layout</b> for multi-panel Illustrator-clean SVG, Vector PDF, or 300 DPI PNG at exact journal widths. Open <b>Stats &amp; Assays</b> for Prism <code>.pzfx</code>, FlowJo <code>.wsp</code>, R/Python scripts, and Notion ELN. Open <b>High-Dim</b> for PCA, UMAP, and FlowSOM.
            </span>
            <div className="row wrap" style={{ gap: 6 }}>
              <button
                type="button"
                className="flat guideJump"
                onClick={() => {
                  close();
                  s.setTab('layout');
                }}
              >
                Open Layout →
              </button>
              <button
                type="button"
                className="flat guideJump"
                onClick={() => {
                  close();
                  s.setTab('stats');
                }}
              >
                Open Stats →
              </button>
            </div>
          </div>
          <div className="guideCard guideCardWide">
            <strong>5. Offline Auto-Gate vs. Connect Your AI Subscription (MCP)</strong>
            <span>
              <b>Auto-Gate</b> runs 100% offline local heuristics (no cloud LLM) suited to standard immune panels. To use your existing Claude, Codex, or Cursor subscription on any custom panel, open <b>AI Agents · Bridge</b> in the bottom-right footer to configure the built-in 29-tool MCP server and live canvas sync.
            </span>
            <div className="row wrap" style={{ gap: 6 }}>
              <button
                type="button"
                className="flat guideJump"
                onClick={() => s.setDialog('agent')}
              >
                Open AI Agent Hub (MCP) →
              </button>
              <a
                className="flat guideJump"
                href="https://jameshyojaelee.github.io/FlowCyto/docs/"
                target="_blank"
                rel="noreferrer"
              >
                Open Full Guidebook (Docs) →
              </a>
            </div>
          </div>
        </div>
        <div className="guideShortcuts">
          <span><kbd>V</kbd> Select/Drag</span>
          <span><kbd>P</kbd> Poly</span>
          <span><kbd>R</kbd> Rect</span>
          <span><kbd>E</kbd> Ellipse</span>
          <span><kbd>Q</kbd> Quad</span>
          <span><kbd>G</kbd> Range</span>
          <span><kbd>X</kbd> Swap axes</span>
          <span><kbd>Space</kbd> Peek parent</span>
          <span><kbd>[</kbd> <kbd>]</kbd> Flip sample</span>
          <span><kbd>{mod}Z</kbd> Undo</span>
          <span><kbd>{mod}O</kbd> Open</span>
          <span><kbd>{mod}S</kbd> Save</span>
          <span><kbd>{mod}K</kbd> Commands</span>
          <span><kbd>Z</kbd> Zen</span>
        </div>
      </Modal>
    );
  }
  if (s.dialog === 'sample-names') {
    return <SampleNamesModal close={close} />;
  }
  return null;
}
function ResultTable({ rows }: { rows: Record<string, unknown>[] }) {
  const keys = Object.keys(rows[0]).filter((k) => typeof rows[0][k] !== 'object');
  return (
    <div className="tableScroll">
      <table>
        <thead>
          <tr>
            {keys.map((k) => (
              <th key={k}>{k}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i}>
              {keys.map((k) => {
                const value = row[k];
                return (
                  <td key={k}>
                    {typeof value === 'number'
                      ? num(value, Number.isInteger(value) ? 0 : 2)
                      : String(value ?? '—')}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
export function AiConsoleDrawer() {
  const s = useStudio();
  const [cmd, set] = useState(''),
    [answer, show] = useState<{ cmd: string; result: unknown }>();
  const [history, record] = useState<string[]>([]),
    [cursor, seek] = useState(-1),
    [raw, toggle] = useState(false);
  const [pending, wait] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<{ version: string; url: string } | null>(null);
  useEffect(() => {
    let active = true;
    void checkDesktopUpdate(APP_VERSION).then((res) => {
      if (active && res) setUpdateInfo(res);
    });
    return () => {
      active = false;
    };
  }, []);
  async function execute(command: string) {
    if (!command.trim() || pending) return;
    record((h) => [command, ...h].slice(0, 100));
    seek(-1);
    wait(true);
    set('');
    try {
      show({ cmd: command, result: await run('repl', s.study, s.index, command, s.exclude) });
    } catch (e) {
      show({ cmd: command, result: { error: String(e) } });
    } finally {
      wait(false);
    }
  }
  return (
    <footer data-testid="repl-drawer">
      <div className="row spread footerBar">
        <button
          className="flat"
          data-testid="repl-toggle"
          aria-expanded={s.consoleOpen}
          onClick={() => s.setConsole(!s.consoleOpen)}
        >
          <Icon name="console" size={14} />
          Bio/Cyto Console <Icon name={s.consoleOpen ? 'down' : 'right'} size={12} />
        </button>
        <div className="row muted">
          <span>
            {s.study.comp && s.data !== s.sample.raw
              ? 'Compensation applied'
              : s.study.model
                ? s.study.model.method.toUpperCase() + ' unmixed'
                : s.data.modality === 'cytof'
                  ? 'Arcsinh · cofactor 5'
                  : 'Raw events'}
          </span>
          <span>·</span>
          <span>{s.data.channels.length} channels</span>
          {updateInfo && (
            <button
              type="button"
              className="updateBadge flat"
              data-testid="desktop-update-badge"
              title={`Install signed FlowCyto ${updateInfo.version} update (or open download page)`}
              onClick={() => {
                void installSignedDesktopUpdate()
                  .then((outcome) => {
                    if (outcome === 'fallback') {
                      return openDownloadPage();
                    }
                    return undefined;
                  })
                  .catch(() => openDownloadPage());
              }}
            >
              Update available: {updateInfo.version}
            </button>
          )}
          <button
            type="button"
            className="bridge flat"
            data-testid="agent-hub-btn"
            title={
              s.activeAgentLabel
                ? `Connected: ${s.activeAgentLabel} (MCP) · ws://127.0.0.1:47831`
                : 'Open AI Agent Hub & Diagnostics · ws://127.0.0.1:47831'
            }
            onClick={() => s.setDialog('agent')}
          >
            <i className={s.activeAgentLabel ? 'online' : ''} />
            {s.activeAgentLabel
              ? `AI · ${s.activeAgentLabel} (MCP)`
              : s.connected
                ? 'AI Bridge ready (:47831)'
                : 'AI Bridge standby'}
          </button>
        </div>
      </div>
      {s.consoleOpen && (
        <div className="drawer">
          <div className="row wrap">
            {['inspect', 'qc', 'verify_reproducibility', 'analyze_study', 'diagnose_panel', 'compare_samples', 'notion_export', 'propose-gates', 'stats', 'dimred', 'help'].map((v) => (
              <button key={v} onClick={() => execute(v)}>
                {v}
              </button>
            ))}
            <span className="muted truncate">
              {s.sample.name} · Stats {s.exclude ? 'QC retained' : 'all events'}
            </span>
            <label>
              <input type="checkbox" checked={raw} onChange={(e) => toggle(e.target.checked)} />
              Raw JSON
            </label>
          </div>
          {answer && (
            <div className="answer">
              <strong>{answer.cmd}</strong>
              {raw ? (
                <pre>{JSON.stringify(answer.result, null, 2)}</pre>
              ) : (
                Object.entries(answer.result ?? {}).map(([k, v]) => {
                  const prettyKey = (key: string) =>
                    ({
                      sampleName: 'Sample',
                      eventCount: 'Events',
                      totalEvents: 'Total events',
                      goodEvents: 'Clean events',
                      goodEventFraction: 'Clean fraction',
                      flaggedBinCount: 'Flagged bins',
                      totalBins: 'Total bins',
                      anomalousIntervals: 'Flagged intervals',
                      channelCount: 'Channels',
                      gateCount: 'Gates',
                    })[key] ??
                    key
                      .replace(/([a-z])([A-Z])/g, '$1 $2')
                      .replace(/_/g, ' ')
                      .replace(/^./, (ch) => ch.toUpperCase());
                  const fmtVal = (key: string, val: unknown) =>
                    typeof val === 'number' && !Number.isFinite(val)
                      ? 'n/a'
                      : key === 'goodEventFraction' && typeof val === 'number'
                        ? num(val * 100, 1) + '%'
                        : String(val);
                  return v === undefined ? null : Array.isArray(v) &&
                    v.length > 0 &&
                    v[0] &&
                    typeof v[0] === 'object' &&
                    ['channels', 'stats', 'anomalousIntervals'].includes(k) ? (
                    <div className="max-w-full" key={k}>
                      {prettyKey(k)} ({v.length})<ResultTable rows={v} />
                    </div>
                  ) : typeof v === 'object' ? (
                    <details key={k}>
                      <summary>
                        {prettyKey(k)} {Array.isArray(v) ? '(' + v.length + ')' : ''}
                      </summary>
                      <pre>{JSON.stringify(v, null, 2)}</pre>
                    </details>
                  ) : (
                    <span key={k}>
                      {prettyKey(k)} <code>{fmtVal(k, v)}</code>
                    </span>
                  );
                })
              )}
            </div>
          )}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              execute(cmd);
            }}
            className="row"
          >
            <Icon name="console" />
            <input
              autoFocus
              aria-label="Bio/Cyto console command"
              data-testid="repl-input"
              onKeyDown={(e) => {
                if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
                e.preventDefault();
                const next = Math.min(
                  history.length - 1,
                  Math.max(-1, cursor + (e.key === 'ArrowUp' ? 1 : -1)),
                );
                seek(next);
                set(history[next] ?? '');
              }}
              placeholder={'Command + optional JSON arguments, e.g. dimred {"method":"pca"}'}
              value={cmd}
              onChange={(e) => set(e.target.value)}
            />
            <button className="primary" disabled={pending}>
              {pending ? 'Running…' : 'Run'}
            </button>
          </form>
        </div>
      )}
    </footer>
  );
}
