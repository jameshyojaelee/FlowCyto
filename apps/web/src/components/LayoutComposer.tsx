import { useEffect, useMemo, useState } from 'react';
import { resolveChannelIndex, type FcsDataset } from '@flowcyto/cyto-core';
import { useStudio } from '../store/workspaceStore';
import type { Layout, Sample, Study, View } from '../store/model';
import type { FigureConfig } from '../workers/layout';
import { run } from '../store/compute';
import { sendSvgPanelHandoffToFigSmith } from '../store/sigcurveHandoff';
import { Channel, Icon, save } from './UI';

const JOURNAL_WIDTH_PRESETS = [
  { id: 'single', label: 'Single col (89 mm)', widthMm: 89 },
  { id: 'oneHalf', label: '1.5 col (135 mm)', widthMm: 135 },
  { id: 'full', label: 'Full width (180 mm)', widthMm: 180 },
] as const;

type WidthPresetId = (typeof JOURNAL_WIDTH_PRESETS)[number]['id'];

function pickDefaultMarker(ds: FcsDataset, fallback: string): string {
  const cd25 = ds.channels.find((c) => c.stain === 'CD25');
  if (cd25) return cd25.name;
  const fluor = ds.channels.find((c) => !c.isScatterOrTime && !/^time$|^event/i.test(c.name));
  if (fluor) return fluor.name;
  if (fallback && resolveChannelIndex(ds, fallback) >= 0) return fallback;
  return ds.channels[0]?.name ?? fallback;
}

function formatChannelDescriptor(ds: FcsDataset, channelName: string): string {
  const idx = resolveChannelIndex(ds, channelName);
  const ch = idx >= 0 ? ds.channels[idx] : undefined;
  if (!ch) return channelName;
  return ch.stain && ch.stain.toLowerCase() !== ch.name.toLowerCase()
    ? `${ch.stain} · ${ch.name}`
    : ch.name;
}

function plotModeLabel(type: View['type']): string {
  if (type === 'contour') return 'Contour';
  if (type === 'zebra') return 'Zebra';
  return 'Density';
}

function derivePanelTitle(
  panelIndex: number,
  panel: Layout['panels'][number],
  sample: Sample,
  marker: string,
  view: View,
): string {
  const letter = String.fromCharCode(65 + (panelIndex % 26));
  const descriptor = panel.histogram
    ? formatChannelDescriptor(sample.data, marker)
    : plotModeLabel(view.type);
  const gate = panel.gateId !== 'root' ? sample.gates.find((g) => g.id === panel.gateId) : undefined;
  return `${letter}  ${sample.name} · ${descriptor}${gate ? ` (${gate.name})` : ''}`;
}

function defaults(study: Study, index: number, view: View, gateId: string): Layout {
  const safeIndex = Math.max(0, Math.min(study.samples.length - 1, index));
  const sample = study.samples[safeIndex];
  const marker = pickDefaultMarker(sample.data, view.x);
  const other = study.samples.findIndex(
    (s) =>
      s !== sample &&
      s.role === 'sample' &&
      [view.x, view.y, marker].every((n) => resolveChannelIndex(s.data, n) >= 0),
  );
  return {
    marker,
    view,
    dark: false,
    overlay: false,
    panels: Array.from({ length: 4 }, (_, i) => {
      const id = i % 2 && other >= 0 ? other : safeIndex;
      const gated = i < 2 && study.samples[id].gates.some((g) => g.id === gateId);
      return {
        sample: id,
        gateId: gated ? gateId : 'root',
        histogram: i >= 2,
        // Empty title signals live auto-derived title (panel letter + sample + active channel/mode)
        title: '',
      };
    }),
  };
}

function sanitizeLayout(
  raw: Layout,
  study: Study,
  activeIndex: number,
  activeView: View,
  activeGateId: string,
): Layout {
  const count = study.samples.length;
  const safeIdx = Math.max(0, Math.min(count - 1, activeIndex));
  const activeDs = study.samples[safeIdx].data;

  // If saved layout references channels from a different fixture or has no panels, regenerate cleanly
  const viewValid =
    resolveChannelIndex(activeDs, raw.view.x) >= 0 && resolveChannelIndex(activeDs, raw.view.y) >= 0;
  if (!viewValid || raw.panels.length === 0) {
    return defaults(study, safeIdx, activeView, activeGateId);
  }

  let changed = false;
  const panels = raw.panels.map((p) => {
    const clampedSample = Math.max(0, Math.min(count - 1, p.sample));
    const targetSample = study.samples[clampedSample];
    const gateLostByRemoval =
      clampedSample !== p.sample && p.gateId !== 'root' && !targetSample.gates.some((g) => g.id === p.gateId);
    const nextGateId = gateLostByRemoval ? 'root' : p.gateId;
    if (clampedSample !== p.sample || nextGateId !== p.gateId) {
      changed = true;
      return { ...p, sample: clampedSample, gateId: nextGateId };
    }
    return p;
  });

  const panel0Ds = study.samples[panels[0].sample].data;
  const markerValid = resolveChannelIndex(panel0Ds, raw.marker) >= 0;
  const nextMarker = markerValid ? raw.marker : pickDefaultMarker(panel0Ds, raw.view.x);
  if (nextMarker !== raw.marker) changed = true;

  return changed ? { ...raw, marker: nextMarker, panels } : raw;
}

export function LayoutComposer() {
  const s = useStudio(),
    { study, exclude } = s;

  const [widthPreset, setWidthPreset] = useState<WidthPresetId>('full');
  const [images, set] = useState<string[]>([]);
  const [error, report] = useState('');

  const studySig = useMemo(
    () =>
      study.fixture +
      '|' +
      study.samples.map((x) => `${x.name}:${x.data.channels.map((c) => c.name).join(',')}`).join(';'),
    [study.fixture, study.samples],
  );

  const fallbackLayout = useMemo(() => {
    if (!study.samples.length) return undefined;
    return defaults(study, s.index, s.view, s.gateId);
    // Recompute clean defaults when the study/fixture/sample channels change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [studySig]);

  const layout = useMemo(() => {
    if (!study.samples.length || !fallbackLayout) return undefined;
    return sanitizeLayout(study.layout ?? fallbackLayout, study, s.index, s.view, s.gateId);
  }, [study, fallbackLayout, s.index, s.view, s.gateId]);

  const widthMm =
    JOURNAL_WIDTH_PRESETS.find((p) => p.id === widthPreset)?.widthMm ?? 180;

  const exportConfig = useMemo<FigureConfig>(
    () => ({
      widthMm,
      colormap: s.lut,
      cols: layout && layout.panels.length <= 1 ? 1 : 2,
      transforms: study.workspace.transforms,
      compensationMatrices: study.workspace.compensationMatrices,
      unmixingModels: study.workspace.unmixingModels,
    }),
    [
      widthMm,
      s.lut,
      layout?.panels.length,
      study.workspace.transforms,
      study.workspace.compensationMatrices,
      study.workspace.unmixingModels,
    ],
  );

  useEffect(() => {
    if (!layout || !study.samples.length) {
      set([]);
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      run('figure', study.samples, layout, exclude, 'preview', exportConfig).then(
        (result) => {
          if (live) {
            set(result.images!);
            report('');
          }
        },
        (e) => {
          if (live) {
            report(String(e));
            set([]);
          }
        },
      );
    }, 180);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [study.samples, layout, exclude, exportConfig]);

  if (!layout || !study.samples.length) {
    return (
      <div className="page">
        <h1>Layout Composer</h1>
        <p>Load at least one FCS sample to compose a publication figure.</p>
      </div>
    );
  }

  const { panels, overlay, dark, marker } = layout;
  const update = (patch: Partial<Layout>) => s.setLayout({ ...layout, ...patch });
  const change = (i: number, patch: Partial<Layout['panels'][number]>) =>
    update({ panels: panels.map((p, j) => (j === i ? { ...p, ...patch } : p)) });

  function handleMarkerChange(nextMarker: string) {
    // Also clear any legacy saved titles that had the previous channel name baked into them
    const nextPanels = panels.map((p) => {
      if (!p.histogram || !p.title) return p;
      if (p.title.endsWith(' / ' + marker)) {
        return { ...p, title: '' };
      }
      return p;
    });
    update({ marker: nextMarker, panels: nextPanels });
  }

  function download(format: 'svg' | 'pdf') {
    void s.task(async () => {
      const { file } = await run('figure', study.samples, layout!, exclude, format, exportConfig);
      await save('figure.' + format, file!, format === 'svg' ? 'image/svg+xml' : 'application/pdf');
    });
  }

  function handoffToFigSmith() {
    void s.task(async () => {
      const { file } = await run('figure', study.samples, layout!, exclude, 'svg', exportConfig);
      const svgText = String(file ?? '');
      const dispatched = await sendSvgPanelHandoffToFigSmith({
        svg: svgText,
        label: `${study.workspace.name || 'FlowCyto Figure'} (${panels.length} panel${panels.length === 1 ? '' : 's'})`,
        fileName: 'flowcyto-figure.svg',
        runId: study.workspace.id,
      });
      if (!dispatched.delivered) {
        await save('flowcyto-figure.svg', dispatched.cleanSvg, 'image/svg+xml');
      }
    });
  }

  function downloadPng() {
    void s.task(async () => {
      const { file } = await run('figure', study.samples, layout!, exclude, 'svg', exportConfig);
      const svgText = String(file ?? '');
      const vbMatch = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(svgText);
      const vbW = vbMatch ? Number.parseFloat(vbMatch[1]) : 960;
      const vbH = vbMatch ? Number.parseFloat(vbMatch[2]) : 760;
      const pxW = Math.max(300, Math.round((widthMm / 25.4) * 300));
      const pxH = Math.max(200, Math.round((pxW * vbH) / Math.max(1, vbW)));
      const svgBlob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
      const svgUrl = URL.createObjectURL(svgBlob);
      try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error('Failed to rasterize figure SVG for 300 DPI PNG'));
          el.src = svgUrl;
        });
        const canvas = document.createElement('canvas');
        canvas.width = pxW;
        canvas.height = pxH;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Canvas 2D context unavailable');
        ctx.fillStyle = dark ? '#0f172a' : '#ffffff';
        ctx.fillRect(0, 0, pxW, pxH);
        ctx.drawImage(img, 0, 0, pxW, pxH);
        const pngBlob = await new Promise<Blob>((resolve, reject) =>
          canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG encoding failed'))), 'image/png'),
        );
        const bytes = new Uint8Array(await pngBlob.arrayBuffer());
        await save(`figure-${widthMm}mm-300dpi.png`, bytes, 'image/png');
      } finally {
        URL.revokeObjectURL(svgUrl);
      }
    });
  }

  const firstSample = study.samples[panels[0].sample] ?? study.samples[0];

  return (
    <div className="page">
      <div className="row spread wrap">
        <div>
          <h1>Layout Composer</h1>
          <p className="tabSubtitle">
            Assemble multi-panel publication figures and export Illustrator/Figma-clean SVG, Vector PDF, or 300 DPI PNG at exact journal widths.
          </p>
        </div>
        <div className="row wrap">
          <button
            onClick={() =>
              update({
                panels: [
                  ...panels,
                  {
                    ...panels[0],
                    sample: Math.max(0, Math.min(study.samples.length - 1, s.index)),
                    gateId: s.gateId,
                    // Empty title automatically assigns next sequential panel letter + live channel/gate
                    title: '',
                  },
                ],
              })
            }
          >
            Add panel
          </button>
          <button
            onClick={() => s.setLayout(defaults(study, s.index, s.view, s.gateId))}
            title="Reset layout panels to active Canvas view and gate"
          >
            Reset
          </button>
          <button onClick={() => update({ dark: !dark })}>{dark ? 'Light Print' : 'Dark Studio'}</button>
          <select
            aria-label="Journal width preset"
            data-testid="journal-width"
            value={widthPreset}
            onChange={(e) => setWidthPreset(e.target.value as WidthPresetId)}
          >
            {JOURNAL_WIDTH_PRESETS.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {preset.label}
              </option>
            ))}
          </select>
          <button data-testid="export-png" onClick={downloadPng}>
            <Icon name="export" />
            300 DPI PNG
          </button>
          <button data-testid="export-svg" onClick={() => download('svg')}>
            <Icon name="export" />
            Export Vector SVG
          </button>
          <button data-testid="handoff-figsmith" onClick={handoffToFigSmith}>
            <Icon name="export" />
            Send to FigSmith
          </button>
          <button data-testid="export-pdf" className="primary" onClick={() => download('pdf')}>
            <Icon name="export" />
            Export PDF
          </button>
          <button onClick={() => s.setDialog('notion')}>
            <Icon name="export" />
            Share to Notion
          </button>
        </div>
      </div>
      <div className="row spread wrap">
        <p>{exclude ? 'QC retained' : 'All acquired events'} · Choose a population per panel</p>
        {study.samples.filter((x) => x.role === 'sample').length > 1 && (
          <label>
            <input
              type="checkbox"
              checked={overlay}
              onChange={(e) => update({ overlay: e.target.checked })}
            />
            Overlay other sample · dashed, peak normalized
          </label>
        )}
        <Channel
          ds={firstSample.data}
          value={marker}
          onChange={handleMarkerChange}
          axis="Histogram"
        />
      </div>
      {error && <p role="alert">{error}</p>}
      <div className={'figure grid gap-3 ' + (panels.length === 1 ? 'grid-cols-1' : 'grid-cols-2')}>
        {panels.map((p, i) => {
          const label = 'Panel ' + (i + 1) + ' ';
          const sample = study.samples[p.sample] ?? study.samples[0];
          const autoTitle = derivePanelTitle(i, p, sample, marker, layout.view);
          const displayTitle = p.title || autoTitle;
          return (
            <div key={i} className="min-w-0">
              <div className="row">
                <input
                  aria-label={label + 'title'}
                  value={displayTitle}
                  placeholder={autoTitle}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    change(i, { title: nextVal === autoTitle ? '' : nextVal });
                  }}
                />
                <select
                  aria-label={label + 'population'}
                  value={p.gateId}
                  onChange={(e) => change(i, { gateId: e.target.value })}
                >
                  <option value="root">All Events</option>
                  {p.gateId !== 'root' && !sample.gates.some((g) => g.id === p.gateId) && (
                    <option disabled value={p.gateId}>
                      Missing gate
                    </option>
                  )}
                  {sample.gates.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </select>
                <button
                  disabled={panels.length === 1}
                  aria-label={'Remove panel ' + (i + 1)}
                  onClick={() => update({ panels: panels.filter((_, j) => i !== j) })}
                >
                  <Icon name="trash" />
                </button>
              </div>
              {images[i] && (
                <img
                  alt={displayTitle || label}
                  src={'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(images[i])}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
