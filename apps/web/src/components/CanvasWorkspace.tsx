import { useState, useMemo, useEffect, useRef } from 'react';
import {
  defaultTransformForChannel,
  resolveChannelIndex,
  forwardTransformValue,
  type GateNode,
  type ColormapName,
} from '@flowcyto/cyto-core';
import { popout } from '../store/windowManager';
import { isOsiMobileHost } from '../store/desktop';
import { MOD_KEY, useStudio, viewFor, type Drawing } from '../store/workspaceStore';
import { useResult, run } from '../store/compute';
import { AxisScale, GateInspector } from './GateInspector';
import { CytoPlot, isGateCompatible, type FmoGuide } from './plots/CytoPlot';
import { isGateDragging } from './plots/GateOverlay';
import { Channel, HelpTip, Icon, num, pct } from './UI';
import type { Sample, View } from '../workers/engine';

function fmoControlTokens(ctrl: Sample): string[] {
  const sources = [ctrl.fileName, ctrl.name, ctrl.raw.sampleName].filter((v): v is string => !!v?.trim());
  return Array.from(
    new Set(
      sources.flatMap((src) =>
        src
          .replace(/\.(fcs|lmd)$/i, '')
          .split(/[-_/\s]+/)
          .map((t) => t.toLowerCase())
          .filter((t) => t.length >= 2 && !/^(fmo|ctrl|control|donor\d*|sample\d*|tube\d*)$/.test(t)),
      ),
    ),
  );
}

function matchFmoControl(
  fmoSamples: Sample[],
  data: Sample['data'],
  v: View,
): { ctrl: Sample; axis: 'x' | 'y'; channel: string; label: string } | undefined {
  const hist = v.type === 'histogram' || v.type === 'ridge';
  const axesToCheck: Array<{ axis: 'x' | 'y'; name: string }> = hist
    ? [{ axis: 'x', name: v.x }]
    : [
        { axis: 'y', name: v.y },
        { axis: 'x', name: v.x },
      ];
  for (const { axis, name } of axesToCheck) {
    const chIdx = resolveChannelIndex(data, name);
    const ch = chIdx >= 0 ? data.channels[chIdx] : undefined;
    if (!ch) continue;
    const chTokens = [ch.name, ch.name.replace(/-[AWH]$/i, ''), ch.stain?.trim() ?? '']
      .map((t) => t.toLowerCase())
      .filter((t) => t.length >= 2);
    for (const ctrl of fmoSamples) {
      const fmoTokens = fmoControlTokens(ctrl);
      if (fmoTokens.some((ft) => chTokens.some((ct) => ct === ft || ct.startsWith(ft + '-')))) {
        const displayLabel = (ch.stain?.trim() || ch.name) + ' FMO';
        return { ctrl, axis, channel: ch.name, label: displayLabel };
      }
    }
  }
  return undefined;
}
function firstFmoChannel(fmoSamples: Sample[], data: Sample['data']): string | undefined {
  for (const ctrl of fmoSamples) {
    const fmoTokens = fmoControlTokens(ctrl);
    for (const ch of data.channels) {
      const chTokens = [ch.name, ch.name.replace(/-[AWH]$/i, ''), ch.stain?.trim() ?? '']
        .map((t) => t.toLowerCase())
        .filter((t) => t.length >= 2);
      if (fmoTokens.some((ft) => chTokens.some((ct) => ct === ft || ct.startsWith(ft + '-')))) {
        return ch.name;
      }
    }
  }
  return undefined;
}

const modes = {
  density: 'Pseudocolor Density',
  contour: 'Contour',
  zebra: 'Zebra',
  dot: 'Dot / Backgate',
  histogram: '1D Histogram',
  ridge: 'Ridge / Joyplot',
};
const tools: Drawing[] = ['select', 'polygon', 'rectangle', 'ellipse', 'quadrant', 'range'];
const toolLabels: Record<Drawing, string> = {
  select: 'Select / Drag (V)',
  polygon: 'Polygon (P)',
  rectangle: 'Rectangle (R)',
  ellipse: 'Ellipse (E)',
  quadrant: 'Quadrant (Q)',
  range: '1D Range (G)',
};

function Ribbon() {
  const s = useStudio(),
    { qc, highlight, setHighlight } = s;
  const [hover, setHover] = useState<number>();
  const [collapsed, setCollapsed] = useState(false);
  const bin = qc.bins[hover ?? highlight ?? -1];
  const max = Math.max(...qc.bins.map((b) => b.flowRate), 0.0001);
  return (
    <section
      className={'ribbon card' + (collapsed ? ' collapsed' : '')}
      title="PeacoQC-style equal-event bins · acquisition time in instrument units"
    >
      <div className="row spread">
        <div className="row">
          <button
            type="button"
            className="flat"
            aria-label={collapsed ? 'Expand QC timeline' : 'Collapse QC timeline'}
            onClick={() => setCollapsed(!collapsed)}
          >
            <Icon name={collapsed ? 'right' : 'down'} size={13} />
            <Icon name="pulse" size={14} />
            <strong>Flow-rate QC</strong>
          </button>
          <HelpTip
            align="left"
            label="Flow-rate QC"
            text="PeacoQC-style flow stability audit across acquisition time bins. Check 'Exclude flagged events' to remove clogs or fluidics spikes from all plots, stats, and exports."
          />
          <span className={qc.flaggedBinCount ? 'warn' : 'good'}>
            {qc.flaggedBinCount} / {qc.totalBins} bins flagged
          </span>
          <code className="muted" data-testid="qc-summary">
            {bin
              ? num(bin.startTime) +
                '–' +
                num(bin.endTime) +
                ' · ' +
                num(bin.flowRate, 2) +
                ' events/unit ' +
                bin.reasons.join(', ')
              : s.exclude
                ? 'Analyzing ' +
                  num(qc.goodEvents) +
                  ' · ' +
                  num(Math.max(0, s.data.eventCount - qc.goodEvents)) +
                  ' excluded (' +
                  num(qc.goodEventFraction * 100, 1) +
                  '% retained)'
                : 'Analyzing all ' +
                  num(s.data.eventCount) +
                  ' · ' +
                  num(Math.max(0, s.data.eventCount - qc.goodEvents)) +
                  ' flagged (' +
                  num(qc.goodEventFraction * 100, 1) +
                  '% clean)'}
          </code>
        </div>
        <label>
          <input
            data-testid="exclude-qc"
            type="checkbox"
            checked={s.exclude}
            onChange={(e) => s.setExclude(e.target.checked)}
          />{' '}
          Exclude flagged events
        </label>
      </div>
      {!collapsed && (
        <>
          <div className="bars" onMouseLeave={() => setHover(undefined)}>
            {qc.bins.map((b, i) => (
              <button
                key={i}
                title={'Bin ' + (i + 1) + ' · ' + num(b.startTime) + '–' + num(b.endTime)}
                aria-label={'QC bin ' + (i + 1)}
                className={(b.flagged ? 'flagged ' : '') + (highlight === i ? 'pin' : '')}
                onMouseEnter={() => setHover(i)}
                onClick={() => setHighlight(highlight === i ? undefined : i)}
              >
                <i style={{ height: Math.max(5, (b.flowRate / max) * 100) + '%' }} />
              </button>
            ))}
          </div>
          <div className="row spread">
            {[0, 0.25, 0.5, 0.75, 1].map((f) => (
              <code key={f}>
                {num(qc.bins[Math.round((qc.totalBins - 1) * f)]?.[f === 1 ? 'endTime' : 'startTime'])}
              </code>
            ))}
          </div>
        </>
      )}
    </section>
  );
}

function History() {
  const s = useStudio();
  return (
    <div className="row" style={{ gap: 2 }}>
      <button
        className="flat iconOnly"
        title={`Undo (${MOD_KEY}Z)`}
        aria-label="Undo"
        disabled={s.busy || !s.history.past.length}
        onClick={() => s.travel()}
      >
        <Icon name="undo" size={15} />
      </button>
      <button
        className="flat iconOnly"
        title={`Redo (${MOD_KEY === '⌘' ? '⇧⌘Z' : 'Ctrl+Y'})`}
        aria-label="Redo"
        disabled={s.busy || !s.history.future.length}
        onClick={() => s.travel(true)}
      >
        <Icon name="redo" size={15} />
      </button>
    </div>
  );
}

function AutoGate() {
  const s = useStudio();
  return (
    <div className="row" style={{ gap: 4 }}>
      <button
        className="primary"
        data-testid="ai-propose-gates"
        title="Offline local heuristic gating for standard immune panels (no cloud AI). Review before applying."
        onClick={s.propose}
      >
        <Icon name="ai" size={14} /> Auto-Gate
      </button>
      <HelpTip
        label="Offline Auto-Gate"
        text="Runs 100% locally using marker-name & bimodal valley heuristics (no cloud LLM). Best on standard PBMC/immune panels; for custom panels, connect Claude/Codex via AI Agents (MCP) in the bottom-right footer."
      />
    </div>
  );
}

function WindowHeader() {
  const s = useStudio();
  useEffect(() => {
    document.title =
      (popout === 'strategy' ? 'Gating Strategy' : (s.gate?.name ?? 'All Events')) +
      ' · ' +
      s.sample.name +
      ' · FlowCyto';
  }, [s.sample.name, s.gate?.name]);
  return (
    <div className="row windowHeader wrap">
      <select aria-label="Sample" value={s.index} onChange={(e) => s.change(s.study, Number(e.target.value))}>
        {s.study.samples.map((a, i) => (
          <option value={i} key={i}>
            {a.name}
          </option>
        ))}
      </select>
      {popout === 'strategy' && <strong>Gating Strategy</strong>}
      <label className="ml-auto">
        <input
          type="checkbox"
          data-testid="exclude-qc"
          checked={s.exclude}
          onChange={(e) => s.setExclude(e.target.checked)}
        />
        Exclude flagged events
      </label>
      <History />
      <AutoGate />
      <button
        className="flat iconOnly"
        data-testid="theme-toggle"
        aria-label={s.light ? 'Dark Mode' : 'Light Mode'}
        title={s.light ? 'Dark Mode' : 'Light Mode'}
        onClick={() => s.setLight(!s.light)}
      >
        <Icon name={s.light ? 'moon' : 'sun'} size={15} />
      </button>
    </div>
  );
}

function Breadcrumbs() {
  const s = useStudio();
  const path: GateNode[] = [];
  for (let g = s.gate; g; g = s.gates.find((n) => n.id === g?.parentId)) path.unshift(g);
  const crumbsRef = useRef<HTMLDivElement>(null);
  // Phones show the path on one scrolling line, so keep the active population in view.
  useEffect(() => {
    if (isOsiMobileHost() && crumbsRef.current) crumbsRef.current.scrollLeft = crumbsRef.current.scrollWidth;
  }, [s.gateId, s.gate?.name]);
  return (
    <div className="row crumbs" ref={crumbsRef}>
      <button onClick={() => s.select('root')}>All Events</button>
      {path.map((g) => (
        <span className="row" key={g.id}>
          <Icon name="right" size={11} />
          <button onDoubleClick={() => s.drillGate(g.id)} onClick={() => s.select(g.id)}>
            {g.name}
          </button>
        </span>
      ))}
    </div>
  );
}

function WorkspaceHeader({ grid, toggle }: { grid: boolean; toggle: () => void }) {
  const s = useStudio();
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const cancelHeaderRenameRef = useRef(false);
  useEffect(() => {
    setEditingTitle(false);
  }, [s.index, s.study.fixture]);
  const startHeaderRename = () => {
    cancelHeaderRenameRef.current = false;
    setTitleDraft(s.sample.name);
    setEditingTitle(true);
  };
  const commitHeaderRename = () => {
    if (cancelHeaderRenameRef.current) {
      cancelHeaderRenameRef.current = false;
      setEditingTitle(false);
      return;
    }
    setEditingTitle(false);
    const trimmed = titleDraft.trim();
    if (!trimmed) {
      if (s.sample.customName) s.renameSample(s.index, '');
      return;
    }
    if (trimmed !== s.sample.name) {
      s.renameSample(s.index, trimmed);
    }
  };
  if (popout)
    return (
      <>
        <WindowHeader />
        <div className="row ancestry">
          <Breadcrumbs />
          <select aria-label="Population" value={s.gateId} onChange={(e) => s.select(e.target.value)}>
            <option value="root">All Events</option>
            {s.gates.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
        </div>
      </>
    );
  return (
    <div className="row spread pageTitle">
      <div className="min-w-0">
        <div className="row" style={{ gap: 6, minWidth: 0 }}>
          {editingTitle ? (
            <input
              autoFocus
              type="text"
              className="headerRenameInput"
              data-testid="header-rename-sample-input"
              aria-label="Rename active sample"
              value={titleDraft}
              placeholder={s.sample.fileName ?? s.sample.raw.sampleName}
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={commitHeaderRename}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitHeaderRename();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  cancelHeaderRenameRef.current = true;
                  setEditingTitle(false);
                }
              }}
            />
          ) : (
            <>
              <h1
                className="truncate"
                title="Double-click to rename this sample"
                onDoubleClick={startHeaderRename}
              >
                {s.sample.name}
              </h1>
              <button
                type="button"
                className="flat headerRenameBtn"
                data-testid="header-rename-sample-btn"
                aria-label="Rename active sample"
                title="Rename this sample (or click Names in sidebar for FCS keyword templates)"
                onClick={startHeaderRename}
              >
                <Icon name="edit" size={12} />
              </button>
            </>
          )}
          <span className={'badge ' + (s.study.fixture === 'local' ? 'badgeLocal' : '')}>
            {s.study.fixture === 'local' ? 'Local' : 'Demo · simulated'}
          </span>
        </div>
        <Breadcrumbs />
      </div>
      <div className="row" style={{ gap: 6 }}>
        <History />
        <button
          className="flat"
          title="Zen focus mode (Z)"
          aria-label="Zen focus mode"
          onClick={() => s.setZen(!s.zen)}
        >
          <Icon name="expand" size={14} />
        </button>
        <button className="flat" title="Toggle progression grid" data-testid="grid-toggle" onClick={toggle}>
          <Icon name={grid ? 'grid' : 'focus'} size={15} />
          <span className="gridToggleLabel">{grid ? '2 × 3' : '2 × 2'}</span>
        </button>
        {!isOsiMobileHost() && (
          <button
            className="flat"
            data-testid="popout-strategy"
            title="Open the full gating hierarchy progression in a separate window"
            onClick={s.openStrategy}
          >
            Strategy <Icon name="popout" size={14} />
          </button>
        )}
        <AutoGate />
      </div>
    </div>
  );
}

function Options({
  hasFmo,
  fmoMatch,
  firstFmoCh,
}: {
  hasFmo: boolean;
  fmoMatch: boolean;
  firstFmoCh?: string;
}) {
  const s = useStudio();
  const { data, gates, view: v, setView, lut, setLut, fmo, setFmo } = s;
  const hist = v.type === 'histogram' || v.type === 'ridge';
  function axis(k: 'x' | 'y', ch: string) {
    const t =
      (s.sample.transforms ?? s.study.workspace.transforms)[ch] ??
      defaultTransformForChannel(data.channels[resolveChannelIndex(data, ch)], data.modality);
    setView({ ...v, [k]: ch, ['t' + k]: t });
  }
  return (
    <div className="row options">
      <div className="axisControls">
        <div className="axisPair">
          <Channel axis="X" ds={data} value={v.x} onChange={(a) => axis('x', a)} />
          <AxisScale axis="x" />
        </div>
        <button
          type="button"
          className="flat iconOnly swapBtn"
          title={hist ? 'Swap unavailable on 1D plots' : 'Swap X and Y axes (X)'}
          aria-label="Swap axes"
          disabled={hist}
          onClick={s.swapAxes}
        >
          <Icon name="swap" size={14} />
        </button>
        <div className={'axisPair' + (hist ? ' disabled' : '')}>
          <label className="channel">
            <b>Y</b>
            <select
              aria-label="Y channel"
              disabled={hist}
              value={v.y}
              onChange={(e) => axis('y', e.target.value)}
            >
              {data.channels.map((c) => (
                <option key={c.index} value={c.name}>
                  {c.stain && c.stain !== c.name ? c.stain + ' · ' : ''}
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <AxisScale axis="y" disabled={hist} />
        </div>
      </div>
      <div className="displayControls">
        <select
          aria-label="Plot type"
          data-testid="plot-type"
          value={v.type}
          onChange={(e) => setView({ ...v, type: e.target.value as View['type'] })}
        >
          {Object.entries(modes).map(([k, l]) => (
            <option key={k} value={k}>
              {l}
            </option>
          ))}
        </select>
        <select
          aria-label="Colormap"
          data-testid="lut-select"
          value={lut}
          onChange={(e) => setLut(e.target.value as ColormapName)}
        >
          {['Viridis', 'Turbo', 'Plasma', 'Magma', 'Jet'].map((a) => (
            <option key={a} value={a.toLowerCase()}>
              {a}
            </option>
          ))}
        </select>
        <label
          title={
            hasFmo
              ? 'Fluorescence minus-one (FMO) control · 99th percentile threshold in parent population'
              : 'Load an FMO control tube to overlay the 99th percentile boundary'
          }
        >
          <input
            type="checkbox"
            data-testid="fmo-toggle"
            disabled={!hasFmo}
            checked={hasFmo && fmo && fmoMatch}
            onChange={(e) => {
              setFmo(e.target.checked);
              if (e.target.checked && !fmoMatch && firstFmoCh) {
                const targetGate = gates.find(
                  (g) =>
                    g.type !== 'boolean' &&
                    (g.xChannel === firstFmoCh || ('yChannel' in g && g.yChannel === firstFmoCh)),
                );
                if (targetGate) {
                  s.select(targetGate.id);
                } else {
                  const t = defaultTransformForChannel(
                    data.channels[resolveChannelIndex(data, firstFmoCh)],
                    data.modality,
                  );
                  setView(hist ? { ...v, x: firstFmoCh, tx: t } : { ...v, y: firstFmoCh, ty: t });
                }
              }
            }}
          />{' '}
          FMO
        </label>

        {(s.study.comp || s.disabledComp) && (
          <label title="Apply compensation matrix">
            <input type="checkbox" data-testid="comp-toggle" checked={!!s.study.comp} onChange={s.toggleComp} />
            Compensate
          </label>
        )}
      </div>
    </div>
  );
}

function Progression({ grid = false }: { grid?: boolean }) {
  const s = useStudio();
  const { gates, gate, data, lut } = s;
  const strategy = popout === 'strategy';
  const pref = [
    'ai_cells',
    'ai_singlets',
    'ai_live',
    'ai_lymphocytes',
    'ai_t_cells',
    'ai_cd4_t',
    'ai_cd4_cm',
  ];
  const order = [...new Set([...pref.map((id) => gates.find((g) => g.id === id)), ...gates])].filter(
    (g): g is GateNode => !!g && (strategy || (g.type !== 'boolean' && g.id !== gate?.id)),
  );
  const panelCount = strategy && order.length ? order.length : grid ? 6 : 4;
  const subset = grid || strategy ? order : [order[0], order[1], order[4], order[5], ...order];
  const panels: Array<{ g?: GateNode; view: View; title: string }> = [...new Set(subset)]
    .filter(Boolean)
    .slice(0, panelCount)
    .map((g) => ({ g, view: viewFor(data, g), title: g.name }));
  const unique = data.channels.filter((c) => !/^time$/i.test(c.name));
  for (let i = 0; panels.length < panelCount && unique.length; i++) {
    const a = unique[(i + 2) % unique.length],
      b = unique[(i + 3) % unique.length];
    panels.push({
      title: a.stain || a.name,
      view: {
        x: a.name,
        y: b.name,
        tx: defaultTransformForChannel(a, data.modality),
        ty: defaultTransformForChannel(b, data.modality),
        type: i % 2 ? 'histogram' : 'density',
      },
    });
  }

  return (
    <div className="progression">
      {panels.map(({ g, view, title }, i) => {
        const id = g?.id ?? 'root';
        const focus = () => s.select(id, gates, g ? undefined : view);
        const open = () => s.openPlot(id, g ? undefined : view);
        const selected = strategy && (g ? g.id === gate?.id : s.view.x === view.x && s.view.y === view.y);
        return (
          <section
            key={g?.id ?? i}
            className={'card mini' + (selected ? ' focused' : '')}
            role="button"
            tabIndex={0}
            aria-label={'Focus ' + title}
            aria-pressed={strategy ? !!selected : undefined}
            onKeyDown={(e) => {
              if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                e.preventDefault();
                focus();
              }
            }}
            onClick={focus}
            onDoubleClick={(e) => {
              e.stopPropagation();
              open();
            }}
          >
            <div className="row plotHeader">
              <strong className="truncate" title={title}>
                {title}
              </strong>
              <code className="ml-auto">
                {g ? pct(s.count(g.id), s.count(g.parentId)) : modes[view.type].split(' ').at(-1)}
              </code>
              <button
                className="flat popButton"
                data-testid={'popout-mini-' + i}
                title={'Pop out ' + title}
                onClick={(e) => {
                  e.stopPropagation();
                  open();
                }}
              >
                <Icon name="popout" size={14} />
              </button>
            </div>
            <CytoPlot v={view} gate={g} lut={lut} small />
          </section>
        );
      })}
    </div>
  );
}

function Metrics() {
  const s = useStudio();
  const { data, view: v, gate } = s;
  const hist = v.type === 'histogram' || v.type === 'ridge';
  const x = data.columns[resolveChannelIndex(data, v.x)];
  const y = data.columns[resolveChannelIndex(data, v.y)];
  const selected = s.mask(gate?.id);
  const ready = !!s.ev && (!gate || !!selected);
  const cachedMfi = useRef<[number, number]>([NaN, NaN]);
  const [mx, my] = useMemo(() => {
    if (!ready || !x || !y) return [NaN, NaN];
    if (isGateDragging()) return cachedMfi.current;
    let sumX = 0,
      sumY = 0,
      nx = 0,
      ny = 0;
    for (let i = 0; i < x.length; i++)
      if (!selected || selected[i]) {
        const xv = x[i],
          yv = y[i];
        if (Number.isFinite(xv)) {
          sumX += xv;
          nx++;
        }
        if (Number.isFinite(yv)) {
          sumY += yv;
          ny++;
        }
      }
    const next: [number, number] = [nx ? sumX / nx : NaN, ny ? sumY / ny : NaN];
    cachedMfi.current = next;
    return next;
  }, [x, y, selected, ready]);
  const count = s.count(gate?.id);
  return (
    <div className="metrics">
      <div>
        <h3>Events</h3>
        <code data-testid="gate-count">{num(count)}</code>
      </div>
      <div>
        <h3>
          {gate?.parentId?.startsWith('Cluster_')
            ? '% of ' + num(s.count(gate.parentId)) + ' sampled'
            : '% Parent'}
        </h3>
        <code>{pct(count, s.count(gate?.parentId))}</code>
      </div>
      <div>
        <h3>% Total</h3>
        <code>{pct(count, s.count())}</code>
      </div>
      <div title={'Mean intensity · ' + v.x}>
        <h3>X MFI</h3>
        <code>{num(mx, 1)}</code>
      </div>
      <div className={hist ? 'muted' : undefined} title={hist ? 'Unused on 1D plots' : 'Mean intensity · ' + v.y}>
        <h3>Y MFI</h3>
        <code>{hist ? '—' : num(my, 1)}</code>
      </div>
    </div>
  );
}

function PlotHeader({ onFullscreen }: { onFullscreen?: () => void }) {
  const s = useStudio();
  const { data, gate, gates, view: v, setView } = s;
  const children = gates.filter((g) => g.parentId === (gate?.id ?? null));
  const child = children[0];
  const native = viewFor(data, gate);
  const customView =
    gate &&
    (v.x !== native.x ||
      v.y !== native.y ||
      JSON.stringify(v.tx) !== JSON.stringify(native.tx) ||
      JSON.stringify(v.ty) !== JSON.stringify(native.ty));

  return (
    <div className="row plotHeader">
      {s.zen && !popout && (
        <button
          type="button"
          className="flat"
          title="Exit Zen mode (Esc / Z)"
          onClick={() => s.setZen(false)}
        >
          <Icon name="back" size={14} /> Exit Zen
        </button>
      )}
      <strong
        title="Double-click to open this population"
        className="truncate"
        onDoubleClick={() => s.openPlot(s.gateId, v, s.index, s.drilled)}
      >
        {gate?.name ?? 'All Events'}
      </strong>
      {gate && !s.drilled && isGateCompatible(data, gate, v) && (
        <span
          className="plotContext"
          title="The plot renders all events in the parent population so you can see and edit this gate in context"
        >
          on {gate.parentId ? (gates.find((g) => g.id === gate.parentId)?.name ?? 'All Events') : 'All Events'} (
          {num(s.count(gate.parentId ?? 'root'))})
        </span>
      )}
      {s.drilled && gate ? (
        <button
          type="button"
          className="flat drillBadge"
          title="Currently viewing events inside this gate · click to return to parent axes"
          onClick={() => s.select(gate.id, gates, native, false)}
        >
          Subset ←
        </button>
      ) : (
        gate && (
          <button
            type="button"
            className="flat drillAction"
            title="Inspect events inside this gate in-place (double-click gate on plot to open pop-out)"
            onClick={() => s.drillGate(gate.id, true)}
          >
            Enter Subset
          </button>
        )
      )}
      {customView && (
        <button className="flat" onClick={() => setView(native)}>
          Reset axes
        </button>
      )}
      {popout && children.length > 0 && (
        <select
          className="childPicker"
          aria-label="Child population"
          value=""
          onChange={(e) => s.select(e.target.value)}
        >
          <option disabled value="">
            Children ({children.length})
          </option>
          {children.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}
            </option>
          ))}
        </select>
      )}
      <div className="ml-auto" />
      <GateInspector />
      <div className="row tools" role="toolbar" aria-label="Gate tools">
        {tools.map((t) => (
          <button
            key={t}
            data-testid={'tool-' + t}
            className={s.tool === t ? 'active' : ''}
            title={toolLabels[t]}
            aria-label={t}
            onClick={() => s.setTool(t)}
          >
            <Icon name={t} size={15} />
          </button>
        ))}
      </div>
      <span className="toolSep" aria-hidden />
      <button
        className="flat deleteBtn"
        data-testid="delete-gate"
        title={gate?.type === 'quadrant' ? 'Delete linked quadrants (Del)' : 'Delete gate (Del)'}
        disabled={!gate}
        onClick={s.remove}
      >
        <Icon name="trash" size={15} />
      </button>

      {popout ? (
        <button
          data-testid="popout-child"
          aria-label="Open Child Window"
          title={'Open Child Window · ' + (child?.name ?? gate?.name ?? 'All Events')}
          onClick={() => (child ? s.openPlot(child.id) : s.openPlot(s.gateId, v, s.index, true))}
        >
          Pop Out Child <Icon name="popout" size={14} />
        </button>
      ) : isOsiMobileHost() ? (
        <button
          className="flat popButton"
          data-testid="mobile-fullscreen-plot"
          title="Full-screen plot"
          onClick={onFullscreen}
        >
          <Icon name="expand" size={15} />
        </button>
      ) : (
        <button
          className="flat popButton"
          data-testid="popout-primary"
          title="Pop out graph"
          onClick={() => s.openPlot(s.gateId, v, s.index, s.drilled)}
        >
          <Icon name="popout" size={15} />
        </button>
      )}
    </div>
  );
}

export function CanvasWorkspace() {
  const s = useStudio();
  const { gate, data, view: v, lut, fmo } = s;
  const [grid, setGrid] = useState(false);
  const [fullscreenPlot, setFullscreenPlot] = useState(false);
  const fmoSamples = useMemo(
    () => s.study.samples.filter((a) => a.role === 'fmo'),
    [s.study.samples],
  );
  const matchedFmo = useMemo(
    () => matchFmoControl(fmoSamples, data, v),
    [fmoSamples, data, v.x, v.y, v.type],
  );
  const firstFmoCh = useMemo(() => firstFmoChannel(fmoSamples, data), [fmoSamples, data]);
  const fmoParentId =
    s.drilled && gate
      ? gate.id
      : isGateCompatible(data, gate, v)
        ? (gate?.parentId ?? null)
        : (gate?.id ?? null);
  const fmoTransforms = s.sample.transforms ?? s.study.workspace.transforms;
  const threshold = useResult(
    async () =>
      matchedFmo && fmo
        ? (
            await run(
              'fmoCheck',
              matchedFmo.ctrl.data,
              matchedFmo.channel,
              s.gates,
              fmoParentId,
              s.exclude ? matchedFmo.ctrl.qc.mask : undefined,
              fmoTransforms,
              {
                compensationMatrices: s.study.workspace.compensationMatrices,
                unmixingModels: s.study.workspace.unmixingModels,
                uncompensatedDataset: matchedFmo.ctrl.raw,
              },
            )
          )?.thresholdRaw
        : undefined,
    [
      matchedFmo?.ctrl.data,
      matchedFmo?.ctrl.raw,
      matchedFmo?.channel,
      fmo,
      s.gates,
      fmoParentId,
      s.exclude,
      fmoTransforms,
      s.study.workspace.compensationMatrices,
      s.study.workspace.unmixingModels,
    ],
  );
  const fmoGuide: FmoGuide | undefined =
    fmo && matchedFmo && threshold.value !== undefined
      ? {
          axis: matchedFmo.axis,
          label: matchedFmo.label,
          pos: forwardTransformValue(threshold.value, matchedFmo.axis === 'x' ? v.tx : v.ty),
        }
      : undefined;

  if (popout === 'strategy')
    return (
      <main className="strategyWindow" data-testid="popout-strategy-window">
        <WindowHeader />
        <div className="row strategyFocus">
          <Breadcrumbs />
          <code className="ml-auto" data-testid="gate-count">
            {num(s.count(s.gateId))} events
          </code>
          <button onClick={() => s.openPlot(s.gateId, s.view, s.index, s.drilled)}>
            Open Graph <Icon name="popout" size={14} />
          </button>
        </div>
        <Progression grid />
      </main>
    );
  return (
    <div
      className={popout ? 'graphWindow' : 'workspace'}
      data-testid={popout ? 'popout-graph-window' : undefined}
    >
      {!s.zen && <WorkspaceHeader grid={grid} toggle={() => setGrid(!grid)} />}
      {!s.zen && <Options hasFmo={fmoSamples.length > 0} fmoMatch={!!matchedFmo} firstFmoCh={firstFmoCh} />}
      <div className={'plots ' + (grid && !s.zen ? 'six' : '')}>
        <section className="card primaryPlot">
          <PlotHeader onFullscreen={() => setFullscreenPlot(true)} />
          <CytoPlot v={v} gate={gate} lut={lut} fmo={fmoGuide} />
          {s.tool !== 'select' ? (
            <div className="drawHint">
              {s.tool === 'polygon'
                ? 'Click vertices · Backspace undoes · Click start vertex to close'
                : s.tool === 'quadrant'
                  ? 'Click to split into Q1–Q4'
                  : 'Drag to draw'}{' '}
              · Child of{' '}
              {(() => {
                const parentId =
                  s.drilled && gate
                    ? gate.id
                    : isGateCompatible(data, gate, v)
                      ? (gate?.parentId ?? null)
                      : (gate?.id ?? null);
                return parentId ? (s.gates.find((g) => g.id === parentId)?.name ?? 'All Events') : 'All Events';
              })()}{' '}
              · Esc cancels
            </div>
          ) : (
            <Metrics />
          )}
        </section>
        {!popout && !s.zen && <Progression grid={grid} />}
      </div>
      {!popout && !s.zen && <Ribbon />}
      {fullscreenPlot && (
        <div
          className="osiFullscreenModal"
          role="dialog"
          aria-modal="true"
          aria-label="Full-screen plot"
          data-testid="osi-fullscreen-plot-modal"
        >
          <div className="osiFullscreenBar row spread">
            <strong>{gate?.name ?? 'All Events'} · {s.sample.name}</strong>
            <button
              type="button"
              className="primary"
              onClick={() => setFullscreenPlot(false)}
            >
              Done
            </button>
          </div>
          <div className="osiFullscreenBody">
            <CytoPlot v={v} gate={gate} lut={lut} fmo={fmoGuide} />
          </div>
        </div>
      )}
    </div>
  );
}
