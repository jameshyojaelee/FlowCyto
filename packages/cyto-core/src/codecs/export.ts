import {
  bin1D,
  bin2D,
  extractContourLevels,
  sampleColormap,
  smoothGrid2D,
  type Bin2DResult,
  type ColormapName,
} from '../binning.js';
import { resolveChannelIndex } from '../gating.js';
import {
  defaultTransformForChannel,
  forwardTransformValue,
  generateAxisTicks,
  inverseTransformValue,
} from '../transforms.js';
import type {
  FcsDataset,
  GateNode,
  PopulationStats,
  TransformSpec,
} from '../types.js';
import { crc32 } from './acs.js';
import { escapeXml } from './xml.js';

/** OSI v2 default CVD-safe categorical palette (Okabe-Ito). */
export const OKABE_ITO_PALETTE = [
  '#E69F00',
  '#56B4E9',
  '#009E73',
  '#F0E442',
  '#0072B2',
  '#D55E00',
  '#CC79A7',
  '#000000',
] as const;

const CSV_FORMULA_PREFIX_RE = /^[\s\u0000-\x1f]*[=+\-@]|^[\t\r]/;
const CSV_PLAIN_SIGNED_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const XML_ILLEGAL_CTRL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g;

function escapeXmlSafe(s: string): string {
  return escapeXml(s.replace(XML_ILLEGAL_CTRL_RE, ''));
}

function formatCsvCell(v: string | number, sep: string): string {
  if (typeof v === 'number') {
    return Number.isFinite(v) ? String(v) : '';
  }
  let s = String(v);
  if (CSV_FORMULA_PREFIX_RE.test(s) && !CSV_PLAIN_SIGNED_NUMBER_RE.test(s.trim())) {
    s = `'${s}`;
  }
  if (
    s.includes(sep) ||
    s.includes('"') ||
    s.includes('\n') ||
    s.includes('\r')
  ) {
    return `"${s.replaceAll('"', '""')}"`;
  }
  return s;
}

/** Export population statistics as tidy CSV or TSV. */
export function exportStatsTable(
  stats: readonly PopulationStats[],
  format: 'csv' | 'tsv' = 'csv',
  sampleName = 'Sample',
): string {
  const sep = format === 'tsv' ? '\t' : ',';
  const esc = (v: string | number): string => formatCsvCell(v, sep);

  // Collect all channel names present across stats
  const chNames = new Set<string>();
  for (const s of stats) {
    for (const k of Object.keys(s.channels)) chNames.add(k);
  }
  const orderedChannels = [...chNames];

  const header = [
    'Sample',
    'GateID',
    'Population',
    'ParentID',
    'Count',
    'PctParent',
    'PctTotal',
    ...orderedChannels.flatMap((c) => [`${c}_MFI`, `${c}_gMFI`, `${c}_Median`, `${c}_rSD`]),
  ];

  const fmtNum = (v: number | null | undefined, digits: number): string | number =>
    v !== null && v !== undefined && Number.isFinite(v) ? Number(v.toFixed(digits)) : '';

  const rows = [header.map(esc).join(sep)];
  for (const s of stats) {
    const base: Array<string | number> = [
      sampleName,
      s.gateId,
      s.gateName,
      s.parentId ?? 'root',
      s.count,
      fmtNum(s.pctParent, 3),
      fmtNum(s.pctTotal, 3),
    ];
    for (const c of orderedChannels) {
      const cs = s.channels[c];
      if (cs) {
        base.push(
          fmtNum(cs.mean, 2),
          fmtNum(cs.gMFI, 2),
          fmtNum(cs.median, 2),
          fmtNum(cs.rSD, 2),
        );
      } else {
        base.push('', '', '', '');
      }
    }
    rows.push(base.map(esc).join(sep));
  }
  return rows.join('\n') + '\n';
}

export interface PrismColumnTableSpec {
  id: string;
  title: string;
  rowTitles: string[];
  columns: Array<{
    title: string;
    decimals?: number;
    values: Array<number | string | null | undefined>;
  }>;
}

/**
 * Serialize one or more OneWay column tables into schema-compliant GraphPad Prism 5.00 `.pzfx` XML.
 */
export function exportPrismTablesPzfx(tables: readonly PrismColumnTableSpec[]): string {
  const safeTables = tables.length > 0
    ? tables
    : [{ id: 'Table0', title: 'FlowCyto Summary', rowTitles: [], columns: [] }];

  const seqXml = safeTables
    .map((t, i) => `    <Ref ID="${escapeXmlSafe(t.id)}"${i === 0 ? ' Selected="1"' : ''}/>`)
    .join('\n');

  const tablesXml = safeTables
    .map((t) => {
      const rowTitlesXml = t.rowTitles
        .map((r) => `        <d>${escapeXmlSafe(r)}</d>`)
        .join('\n');
      const yColsXml = t.columns
        .map((col) => {
          const dec = col.decimals ?? 2;
          const valsXml = t.rowTitles
            .map((_, ri) => {
              const raw = col.values[ri];
              if (typeof raw === 'number') {
                return `          <d>${Number.isFinite(raw) ? (dec === 0 ? Math.round(raw).toString() : raw.toFixed(dec)) : ''}</d>`;
              }
              if (raw === null || raw === undefined) return '          <d></d>';
              return `          <d>${escapeXmlSafe(String(raw))}</d>`;
            })
            .join('\n');
          return `      <YColumn Width="90" Decimals="${dec}" Subcolumns="1">
        <Title>${escapeXmlSafe(col.title)}</Title>
        <Subcolumn>
${valsXml}
        </Subcolumn>
      </YColumn>`;
        })
        .join('\n');
      return `  <Table ID="${escapeXmlSafe(t.id)}" XFormat="none" YFormat="replicates" Replicates="1" TableType="OneWay" EVFormat="AsteriskAfterNumber">
    <Title>${escapeXmlSafe(t.title)}</Title>
    <RowTitlesColumn Width="140">
      <Subcolumn>
${rowTitlesXml}
      </Subcolumn>
    </RowTitlesColumn>
${yColsXml}
  </Table>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<GraphPadPrismFile xmlns="http://graphpad.com/prism/Prism.htm" PrismXMLVersion="5.00">
  <Created>
    <OriginalVersion CreatedByProgram="FlowCyto" CreatedByVersion="0.1.17"/>
  </Created>
  <TableSequence Selected="1">
${seqXml}
  </TableSequence>
${tablesXml}
</GraphPadPrismFile>
`;
}

/**
 * Export population statistics in schema-compliant GraphPad Prism 5.00 `.pzfx` XML format
 * (Grouped/TwoWay table), disambiguating duplicate gate names across hierarchy branches by gateId.
 */
export function exportPrismPzfx(
  sampleGroups: Array<{
    groupName: string;
    samples: Array<{ sampleName: string; stats: readonly PopulationStats[] }>;
  }>,
  metric: 'pctParent' | 'pctTotal' | 'count' = 'pctParent',
): string {
  const orderedIds: string[] = [];
  const metaById = new Map<string, { gateName: string; parentId: string | null }>();
  for (const g of sampleGroups) {
    for (const s of g.samples) {
      for (const st of s.stats) {
        if (!metaById.has(st.gateId)) {
          orderedIds.push(st.gateId);
          metaById.set(st.gateId, { gateName: st.gateName, parentId: st.parentId ?? null });
        }
      }
    }
  }

  // Count duplicate gate names so colliding branches are cleanly disambiguated with parent path
  const baseNameCount = new Map<string, number>();
  for (const id of orderedIds) {
    const name = metaById.get(id)!.gateName;
    baseNameCount.set(name, (baseNameCount.get(name) ?? 0) + 1);
  }

  const buildAncestryLabel = (id: string, maxDepth: number): string => {
    const parts: string[] = [];
    let cur: string | null = id;
    const visited = new Set<string>();
    while (cur && parts.length <= maxDepth && !visited.has(cur)) {
      visited.add(cur);
      const meta = metaById.get(cur);
      if (!meta) break;
      parts.unshift(meta.gateName);
      cur = meta.parentId;
    }
    return parts.join(' / ');
  };

  const rawLabels = orderedIds.map((id) => {
    const base = metaById.get(id)!.gateName;
    if ((baseNameCount.get(base) ?? 0) <= 1) return base;
    return buildAncestryLabel(id, 1);
  });

  // If 1-level parent path still collides, deepen ancestry and finally append (gateId)
  const labelCounts = new Map<string, number>();
  for (const l of rawLabels) labelCounts.set(l, (labelCounts.get(l) ?? 0) + 1);

  const deepLabels = orderedIds.map((id, i) => {
    const l = rawLabels[i];
    if ((labelCounts.get(l) ?? 0) <= 1) return l;
    return buildAncestryLabel(id, 8);
  });

  const deepCounts = new Map<string, number>();
  for (const l of deepLabels) deepCounts.set(l, (deepCounts.get(l) ?? 0) + 1);

  const rowLabels = orderedIds.map((id, i) => {
    const l = deepLabels[i];
    return (deepCounts.get(l) ?? 0) > 1 ? `${l} (${id})` : l;
  });

  const maxReplicates = Math.max(
    1,
    ...sampleGroups.map((g) => g.samples.length),
  );
  const decimals = metric === 'count' ? 0 : 2;

  const rowTitlesXml = rowLabels
    .map((p) => `        <d>${escapeXmlSafe(p)}</d>`)
    .join('\n');

  const emptySubCol = `        <Subcolumn>\n${orderedIds.map(() => '          <d></d>').join('\n')}\n        </Subcolumn>`;

  const formatMetricVal = (v: number | null | undefined): string => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return '';
    return metric === 'count' ? Math.round(v).toString() : v.toFixed(3);
  };

  const yColsXml = sampleGroups
    .map((g) => {
      const subCols = g.samples.map((s) => {
        const lookup = new Map(s.stats.map((st) => [st.gateId, st]));
        const vals = orderedIds
          .map((id) => {
            const st = lookup.get(id);
            return `          <d>${formatMetricVal(st ? st[metric] : undefined)}</d>`;
          })
          .join('\n');
        return `        <Subcolumn>\n${vals}\n        </Subcolumn>`;
      });
      // Pad shorter replicate groups so every <YColumn> has exactly maxReplicates <Subcolumn> elements
      while (subCols.length < maxReplicates) {
        subCols.push(emptySubCol);
      }
      return `      <YColumn Width="90" Decimals="${decimals}" Subcolumns="${maxReplicates}">
        <Title>${escapeXmlSafe(g.groupName)}</Title>
${subCols.join('\n')}
      </YColumn>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<GraphPadPrismFile xmlns="http://graphpad.com/prism/Prism.htm" PrismXMLVersion="5.00">
  <Created>
    <OriginalVersion CreatedByProgram="FlowCyto" CreatedByVersion="0.1.17"/>
  </Created>
  <TableSequence Selected="1">
    <Ref ID="Table0" Selected="1"/>
  </TableSequence>
  <Table ID="Table0" XFormat="none" YFormat="replicates" Replicates="${maxReplicates}" TableType="TwoWay" EVFormat="AsteriskAfterNumber">
    <Title>FlowCyto Population Summary (${escapeXmlSafe(metric)})</Title>
    <RowTitlesColumn Width="140">
      <Subcolumn>
${rowTitlesXml}
      </Subcolumn>
    </RowTitlesColumn>
${yColsXml}
  </Table>
</GraphPadPrismFile>
`;
}

/** Export raw or compensated FCS columnar events to CSV. */
export function exportEventsCsv(
  dataset: FcsDataset,
  mask: Uint8Array | null = null,
  maxEvents?: number,
): string {
  const header = dataset.channels.map((c) => formatCsvCell(c.name, ',')).join(',');
  const lines = [header];
  const par = dataset.channels.length;
  let written = 0;
  for (let e = 0; e < dataset.eventCount; e++) {
    if (mask && mask[e] === 0) continue;
    const row = new Array<string>(par);
    for (let c = 0; c < par; c++) {
      const v = dataset.columns[c][e];
      // Nine significant digits are sufficient to round-trip a Float32 event.
      row[c] = Number.isFinite(v) ? String(Number(v.toPrecision(9))) : '';
    }
    lines.push(row.join(','));
    written++;
    if (maxEvents !== undefined && written >= maxEvents) break;
  }
  return lines.join('\n') + '\n';
}

export interface PythonHandoffBundle {
  eventsCsv: string;
  metadataJson: string;
  exportAnnDataScript: string;
  loadFlowKitScript: string;
}

function escapeScriptString(s: string): string {
  return s
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\r', '\\r')
    .replaceAll('\n', '\\n')
    .replaceAll('\t', '\\t')
    .replaceAll('\0', '');
}

/**
 * Generate a self-contained Python AnnData (.h5ad) & FlowKit 1.x handoff bundle.
 */
export function exportPythonHandoff(
  dataset: FcsDataset,
  options: { fcsFileName?: string; wspFileName?: string; maxEvents?: number } = {},
): PythonHandoffBundle {
  const fcsName = options.fcsFileName ?? dataset.sampleName;
  const wspName = options.wspFileName ?? 'workspace.wsp';
  const baseH5ad = fcsName.replace(/^.*[\\/]/, '').replace(/\.fcs$/i, '').replace(/[^\w.-]+/g, '_') || 'sample';
  const escFcs = escapeScriptString(fcsName);
  const escH5ad = escapeScriptString(`${baseH5ad}.h5ad`);
  const escWsp = escapeScriptString(wspName);
  const eventsCsv = exportEventsCsv(dataset, null, options.maxEvents);
  const metadataJson = JSON.stringify(
    {
      sampleName: dataset.sampleName,
      version: dataset.version,
      modality: dataset.modality,
      eventCount: dataset.eventCount,
      channels: dataset.channels.map((c) => ({
        name: c.name,
        stain: c.stain,
        range: c.range,
        voltage: c.voltage,
      })),
      spillover: dataset.spillover ?? null,
    },
    null,
    2,
  );

  const exportAnnDataScript = `#!/usr/bin/env python3
"""Convert FlowCyto exported CSV + metadata.json into a standards-compliant AnnData (.h5ad)."""
import json
import numpy as np
import pandas as pd
import anndata as ad

with open("metadata.json", "r", encoding="utf-8") as f:
    meta = json.load(f)

df = pd.read_csv("events.csv")
var = pd.DataFrame(meta["channels"]).set_index("name")
if df.shape[1] == len(var):
    df.columns = var.index
adata = ad.AnnData(X=df.to_numpy(dtype=np.float32), var=var)
flowcyto_uns = {
    "sampleName": str(meta.get("sampleName", "")),
    "modality": str(meta.get("modality", "")),
}
spill = meta.get("spillover")
if isinstance(spill, dict) and spill.get("matrix") is not None:
    flowcyto_uns["spillover_channels"] = [str(ch) for ch in spill.get("channels", [])]
    flowcyto_uns["spillover_matrix"] = np.asarray(spill["matrix"], dtype=np.float64)
adata.uns["flowcyto"] = flowcyto_uns
adata.write_h5ad("${escH5ad}")
print(f"Wrote {adata.shape[0]} events x {adata.shape[1]} channels to ${escH5ad}")
`;

  const loadFlowKitScript = `#!/usr/bin/env python3
"""Load FlowCyto FCS & FlowJo .wsp workspace using FlowKit 1.x."""
import flowkit as fk

sample = fk.Sample("${escFcs}")
print("Loaded sample:", sample.id, "events:", sample.event_count)
# Uncomment if a .wsp file was exported alongside:
# ws = fk.Workspace("${escWsp}", fcs_samples=[sample])
# ws.analyze_samples()
# print(ws.get_analysis_report())
`;

  return {
    eventsCsv,
    metadataJson,
    exportAnnDataScript,
    loadFlowKitScript,
  };
}

/** Generate an R / Bioconductor (`flowCore` + `flowWorkspace` + `CytoML`) handoff script. */
export function exportRFlowCoreScript(
  dataset: FcsDataset,
  options: { fcsFileName?: string; wspFileName?: string } = {},
): string {
  const fcsName = escapeScriptString(options.fcsFileName ?? dataset.sampleName);
  const wspName = escapeScriptString(options.wspFileName ?? 'workspace.wsp');
  const excludePattern =
    dataset.modality === 'cell_cycle'
      ? '^(FSC|SSC|Time|Event|Center|Offset|Width|Residual|Cluster_|PI-|DAPI|Hoechst|7-?AAD)'
      : '^(FSC|SSC|Time|Event|Center|Offset|Width|Residual|Cluster_)';

  // estimateLogicle() already returns a transformList; arcsinhTransform() returns a single transform
  const txBlock =
    dataset.modality === 'cytof'
      ? `ff_tx <- ff
if (length(fl_cols) > 0) {
  tf <- arcsinhTransform(a = 0, b = 1/5, c = 0)
  ff_tx <- transform(ff, transformList(fl_cols, tf))
}`
      : `ff_tx <- ff
if (length(fl_cols) > 0) {
  tryCatch({
    lgcl <- estimateLogicle(ff, channels = fl_cols)
    ff_tx <- transform(ff, lgcl)
  }, error = function(e) {
    message("estimateLogicle fallback to default logicleTransform: ", conditionMessage(e))
    fallback_tx <- transformList(fl_cols, logicleTransform(w = 0.5, t = 262144, m = 4.5, a = 0))
    ff_tx <<- transform(ff, fallback_tx)
  })
}`;

  return `# FlowCyto -> R / Bioconductor (flowCore / flowWorkspace / CytoML) Handoff Script
library(flowCore)
library(flowWorkspace)
if (requireNamespace("CytoML", quietly = TRUE)) library(CytoML)

ff <- read.FCS("${fcsName}", transformation = FALSE, truncate_max_range = FALSE)
print(ff)

# Apply embedded spillover matrix ($SPILLOVER, $SPILL, or SPILL) if available
sp_list <- spillover(ff)
sp_valid <- sp_list[!vapply(sp_list, is.null, logical(1))]
spill <- if (length(sp_valid) > 0) sp_valid[[1]] else NULL
if (is.null(spill)) {
  kw <- keyword(ff)
  for (k in c("$SPILLOVER", "$SPILL", "SPILL")) {
    if (!is.null(kw[[k]])) {
      spill <- kw[[k]]
      break
    }
  }
}
if (!is.null(spill)) {
  ff <- compensate(ff, spill)
}

fl_cols <- colnames(ff)[!grepl("${excludePattern}", colnames(ff), ignore.case = TRUE)]
${txBlock}

# To import FlowCyto-exported FlowJo .wsp gates:
# library(CytoML)
# ws <- open_flowjo_xml("${wspName}")
# gs <- flowjo_to_gatingset(ws, name = 1)
# print(gs_pop_get_stats(gs))
`;
}

export interface PlotComparatorSpec {
  dataset: FcsDataset;
  label?: string;
  mask?: Uint8Array | null;
  color?: string;
}

export interface PlotGateAnnotation {
  /** Population percentage of parent (e.g. 31.5) */
  pctParent?: number;
  /** Event count inside gate */
  count?: number;
  /** Optional pre-formatted percentage label (e.g. "31.5%") */
  label?: string;
  /** Whether this gate is the active/selected gate (vs sibling context gate) */
  active?: boolean;
}

export interface PlotExportOptions {
  xChannel: string;
  yChannel?: string;
  xTransform?: TransformSpec;
  yTransform?: TransformSpec;
  plotType?: 'density' | 'contour' | 'zebra' | 'histogram';
  theme?: 'light' | 'dark';
  colormap?: ColormapName;
  width?: number;
  height?: number;
  title?: string;
  gates?: readonly GateNode[];
  mask?: Uint8Array | null;
  bins?: number;
  /** Optional comparator dataset to overlay (with automatic legend in SVG and PDF) */
  comparator?: PlotComparatorSpec;
  /** Optional legend label for the primary sample (defaults to dataset.sampleName) */
  primaryLabel?: string;
  /** Optional primary histogram color (default #0284c7) */
  primaryColor?: string;
  /** Optional unique clipPath id (defaults to 'plot-clip' for standalone plots) */
  clipId?: string;
  /** Optional per-gate annotations (% Parent, count, active state) keyed by gate.id */
  gateAnnotations?: Record<string, PlotGateAnnotation>;
  /** Axis title format: 'both' ("CD4 · PE-A"), 'stain' ("CD4"), or 'channel' ("PE-A") */
  axisLabelMode?: 'both' | 'stain' | 'channel';
  /** Optional physical print width in millimeters for journal-ready exports */
  widthMm?: number;
  /** Optional physical print height in millimeters */
  heightMm?: number;
  /** Optional minimum rendered font floor in PostScript points (e.g. 7 pt for OSI/FigSmith) */
  minFontPt?: number;
}

export interface FigurePanelInput {
  ds: FcsDataset;
  options: PlotExportOptions;
}

export interface FigureExportOptions {
  /** Number of grid columns (defaults to 1 for single panel, 2 for multi-panel) */
  cols?: number;
  /** Physical figure width in mm (e.g. 89, 135, 180) */
  widthMm?: number;
  /** Theme for outer canvas background (inferred from first panel if omitted) */
  theme?: 'light' | 'dark';
}

function findChannelIndex(dataset: FcsDataset, query: string): number {
  if (!query || !query.trim()) {
    throw new Error(`Channel query is empty for dataset "${dataset.sampleName}"`);
  }
  const ci = resolveChannelIndex(dataset, query);
  if (ci < 0) {
    throw new Error(`Channel "${query}" not found in dataset "${dataset.sampleName}"`);
  }
  return ci;
}

const SAFE_SVG_COLOR_RE =
  /^(?:#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|(?:rgb|hsl)a?\(\s*[0-9.]+%?(?:\s*,\s*[0-9.]+%?){2}(?:\s*,\s*[0-9.]+%?)?\s*\)|[a-zA-Z]{3,20})$/;

function sanitizeSvgColor(color: string | undefined, fallback: string = OKABE_ITO_PALETTE[4]): string {
  if (!color) return fallback;
  const trimmed = color.trim();
  return SAFE_SVG_COLOR_RE.test(trimmed) ? trimmed : fallback;
}

function allFinite(...vals: number[]): boolean {
  return vals.every((v) => Number.isFinite(v));
}

function sameTransform(a: TransformSpec | undefined, b: TransformSpec | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function projectGateCoord(
  val: number,
  gateTx: TransformSpec | undefined,
  viewTx: TransformSpec | undefined,
  isRaw: boolean,
  isBound = false,
): number {
  if (isBound) {
    if (val === -Infinity) return 0;
    if (val === Infinity) return 1;
  }
  if (!Number.isFinite(val)) return Number.NaN;
  if (!viewTx) return val;
  if (isRaw) return forwardTransformValue(val, viewTx);
  if (gateTx && !sameTransform(gateTx, viewTx)) {
    return forwardTransformValue(inverseTransformValue(val, gateTx), viewTx);
  }
  return val;
}

function formatAxisLabel(
  ch: { name: string; stain: string; label: string },
  mode: 'both' | 'stain' | 'channel' = 'both',
): string {
  if (mode === 'channel') return ch.name;
  if (mode === 'stain') return ch.stain || ch.name;
  if (ch.stain && ch.stain.toLowerCase() !== ch.name.toLowerCase()) {
    return `${ch.stain} · ${ch.name}`;
  }
  return ch.name;
}

function hexToRgbTuple(hex: string, fallback: [number, number, number]): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return fallback;
  const n = Number.parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function hexToPdfRgb(hex: string, fallback = '0.976 0.451 0.086'): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return fallback;
  const n = Number.parseInt(m[1], 16);
  return `${(((n >> 16) & 255) / 255).toFixed(3)} ${(((n >> 8) & 255) / 255).toFixed(3)} ${((n & 255) / 255).toFixed(3)}`;
}

function sampleEllipseDisplayPoints(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  angleRad: number,
  gateXTx: TransformSpec | undefined,
  gateYTx: TransformSpec | undefined,
  xTx: TransformSpec,
  yTx: TransformSpec,
  isRaw: boolean,
  segments = 48,
): Array<[number, number]> {
  const cosA = Math.cos(angleRad);
  const sinA = Math.sin(angleRad);
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < segments; i++) {
    const t = (i / segments) * Math.PI * 2;
    const ex = rx * Math.cos(t);
    const ey = ry * Math.sin(t);
    const gx = cx + ex * cosA - ey * sinA;
    const gy = cy + ex * sinA + ey * cosA;
    pts.push([
      projectGateCoord(gx, gateXTx, xTx, isRaw),
      projectGateCoord(gy, gateYTx, yTx, isRaw),
    ]);
  }
  return pts;
}

// ─── Pure-TS Indexed PNG & PDF Raster Density Helpers ────────────────────────

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function bytesToBase64(bytes: Uint8Array): string {
  const out: string[] = [];
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < len ? bytes[i + 1] : 0;
    const b2 = i + 2 < len ? bytes[i + 2] : 0;
    out.push(
      BASE64_CHARS[b0 >> 2],
      BASE64_CHARS[((b0 & 3) << 4) | (b1 >> 4)],
      i + 1 < len ? BASE64_CHARS[((b1 & 15) << 2) | (b2 >> 6)] : '=',
      i + 2 < len ? BASE64_CHARS[b2 & 63] : '=',
    );
  }
  return out.join('');
}

function adler32(data: Uint8Array): number {
  let s1 = 1;
  let s2 = 0;
  for (let i = 0; i < data.length; i++) {
    s1 = (s1 + data[i]) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  return ((s2 << 16) | s1) >>> 0;
}

function wrapZlibStored(raw: Uint8Array): Uint8Array {
  const maxBlock = 65535;
  const blockCount = Math.max(1, Math.ceil(raw.length / maxBlock));
  const out = new Uint8Array(2 + blockCount * 5 + raw.length + 4);
  let pos = 0;
  // Standard zlib header: CMF=0x78 (deflate 32K), FLG=0x01 (no dict, FCHECK valid: 0x7801 % 31 === 0)
  out[pos++] = 0x78;
  out[pos++] = 0x01;
  let offset = 0;
  for (let b = 0; b < blockCount; b++) {
    const chunkLen = Math.min(maxBlock, raw.length - offset);
    const isFinal = b === blockCount - 1 ? 1 : 0;
    out[pos++] = isFinal;
    out[pos++] = chunkLen & 0xff;
    out[pos++] = (chunkLen >>> 8) & 0xff;
    const nlen = ~chunkLen & 0xffff;
    out[pos++] = nlen & 0xff;
    out[pos++] = (nlen >>> 8) & 0xff;
    if (chunkLen > 0) {
      out.set(raw.subarray(offset, offset + chunkLen), pos);
      pos += chunkLen;
      offset += chunkLen;
    }
  }
  const chk = adler32(raw);
  out[pos++] = (chk >>> 24) & 0xff;
  out[pos++] = (chk >>> 16) & 0xff;
  out[pos++] = (chk >>> 8) & 0xff;
  out[pos++] = chk & 0xff;
  return out;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  const dv = new DataView(chunk.buffer);
  dv.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) chunk[4 + i] = type.charCodeAt(i);
  chunk.set(data, 8);
  const crc = crc32(chunk.subarray(4, 8 + data.length));
  dv.setUint32(8 + data.length, crc, false);
  return chunk;
}

const HALO_ALPHA_LEVELS = [0, 32, 48, 64, 80, 96, 112, 128, 144, 160, 176, 192, 208, 224, 240, 250];

interface IndexedDensityRaster {
  width: number;
  height: number;
  /** Top-to-bottom row-major palette indices (row 0 = top y=1, row height-1 = bottom y=0) */
  indices: Uint8Array;
  /** 256*3 RGB bytes for PNG (index 0 transparent, 1..15 soft halo, 16..255 full colormap) */
  pngPalette: Uint8Array;
  /** 256*3 RGB bytes for PDF (index 0..15 pre-composited onto panelBg) */
  pdfPalette: Uint8Array;
}

function buildIndexedDensityRaster(
  binned: Bin2DResult,
  colormap: ColormapName,
  panelBgHex: string,
): IndexedDensityRaster | null {
  if (binned.totalPlotted <= 0 || binned.width <= 0 || binned.height <= 0) return null;
  const { width, height, counts } = binned;
  const doSmooth = width >= 16 && height >= 16;
  const density = doSmooth
    ? smoothGrid2D(counts, width, height, width >= 128 ? 1.5 : 1.0)
    : Float32Array.from(counts);

  let maxD = 0;
  for (let i = 0; i < density.length; i++) {
    if (density[i] > maxD) maxD = density[i];
  }
  if (!(maxD > 0)) return null;

  const [bgR, bgG, bgB] = hexToRgbTuple(panelBgHex, [248, 250, 252]);
  const [lowR, lowG, lowB] = sampleColormap(colormap, 0.075);

  const pngPalette = new Uint8Array(256 * 3);
  const pdfPalette = new Uint8Array(256 * 3);
  // Index 0 = background/transparent
  pdfPalette[0] = bgR;
  pdfPalette[1] = bgG;
  pdfPalette[2] = bgB;

  for (let i = 1; i < 16; i++) {
    const a = HALO_ALPHA_LEVELS[i] / 255;
    pngPalette[i * 3] = lowR;
    pngPalette[i * 3 + 1] = lowG;
    pngPalette[i * 3 + 2] = lowB;
    pdfPalette[i * 3] = Math.round(lowR * a + bgR * (1 - a));
    pdfPalette[i * 3 + 1] = Math.round(lowG * a + bgG * (1 - a));
    pdfPalette[i * 3 + 2] = Math.round(lowB * a + bgB * (1 - a));
  }
  for (let i = 16; i < 256; i++) {
    const t = 0.075 + 0.925 * ((i - 16) / 239);
    const [r, g, b] = sampleColormap(colormap, t);
    pngPalette[i * 3] = r;
    pngPalette[i * 3 + 1] = g;
    pngPalette[i * 3 + 2] = b;
    pdfPalette[i * 3] = r;
    pdfPalette[i * 3 + 1] = g;
    pdfPalette[i * 3 + 2] = b;
  }

  const indices = new Uint8Array(width * height);
  const logDenom = Math.log1p(maxD * 10);
  const haloFloor = doSmooth ? Math.min(0.042, maxD * 0.008) : 0;

  // Emit top-to-bottom (row 0 = by = height - 1) matching both PNG and PDF Image XObject orientation
  for (let py = 0; py < height; py++) {
    const by = height - 1 - py;
    const srcOff = by * width;
    const dstOff = py * width;
    for (let bx = 0; bx < width; bx++) {
      const c = counts[srcOff + bx];
      const z = density[srcOff + bx];
      if (!z || (c === 0 && z < haloFloor)) continue;
      if (c === 0 && z < maxD * 0.06) {
        const frac = Math.min(1, Math.max(0, z / Math.max(1e-9, maxD * 0.06)));
        indices[dstOff + bx] = Math.max(1, Math.min(15, Math.round(1 + frac * 14)));
      } else {
        const t = Math.log1p(z * 10) / logDenom;
        indices[dstOff + bx] = Math.max(16, Math.min(255, Math.round(16 + t * 239)));
      }
    }
  }

  return { width, height, indices, pngPalette, pdfPalette };
}

function encodeIndexedPngBase64(raster: IndexedDensityRaster): string {
  const { width, height, indices, pngPalette } = raster;
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdrData = new Uint8Array(13);
  const idv = new DataView(ihdrData.buffer);
  idv.setUint32(0, width, false);
  idv.setUint32(4, height, false);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 3; // color type: indexed
  ihdrData[10] = 0; // compression
  ihdrData[11] = 0; // filter
  ihdrData[12] = 0; // interlace

  const scanlines = new Uint8Array(height * (1 + width));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width);
    scanlines[rowStart] = 0; // filter = None
    scanlines.set(indices.subarray(y * width, (y + 1) * width), rowStart + 1);
  }
  const zlibBytes = wrapZlibStored(scanlines);

  const chunks = [
    sig,
    makePngChunk('IHDR', ihdrData),
    makePngChunk('PLTE', pngPalette),
    makePngChunk('tRNS', new Uint8Array(HALO_ALPHA_LEVELS)),
    makePngChunk('IDAT', zlibBytes),
    makePngChunk('IEND', new Uint8Array(0)),
  ];
  const totalLen = chunks.reduce((a, b) => a + b.length, 0);
  const png = new Uint8Array(totalLen);
  let pos = 0;
  for (const ch of chunks) {
    png.set(ch, pos);
    pos += ch.length;
  }
  return bytesToBase64(png);
}

const HEX_PAIR = Array.from({ length: 256 }, (_, i) => i.toString(16).toUpperCase().padStart(2, '0'));

function bytesToPdfHex(bytes: Uint8Array): string {
  const parts = new Array<string>(bytes.length);
  for (let i = 0; i < bytes.length; i++) parts[i] = HEX_PAIR[bytes[i]];
  return parts.join('');
}

// ─── Typography, Text Metrics & PDF Unicode / Superscript Handling ───────────

const SUPERSCRIPT_CHAR_MAP: Record<string, string> = {
  '⁰': '0',
  '¹': '1',
  '²': '2',
  '³': '3',
  '⁴': '4',
  '⁵': '5',
  '⁶': '6',
  '⁷': '7',
  '⁸': '8',
  '⁹': '9',
  '⁺': '+',
  '⁻': '-',
};

const PDF_SYMBOL_MAP: Record<string, string> = {
  '−': '-',
  '–': '-',
  '—': '-',
  '·': '-',
  '•': '-',
  '×': 'x',
  '÷': '/',
  '±': '+/-',
  '°': ' deg',
  '≤': '<=',
  '≥': '>=',
  '≠': '!=',
  '≈': '~',
  '→': '->',
  '←': '<-',
  '↔': '<->',
  '…': '...',
  '‘': "'",
  '’': "'",
  '“': '"',
  '”': '"',
  'α': 'a',
  'β': 'b',
  'γ': 'g',
  'δ': 'd',
  'ε': 'e',
  'ζ': 'z',
  'η': 'h',
  'θ': 'th',
  'ι': 'i',
  'κ': 'k',
  'λ': 'l',
  'μ': 'u',
  'µ': 'u',
  'ν': 'v',
  'ξ': 'x',
  'π': 'pi',
  'ρ': 'r',
  'σ': 's',
  'ς': 's',
  'τ': 't',
  'υ': 'u',
  'φ': 'ph',
  'χ': 'ch',
  'ψ': 'ps',
  'ω': 'w',
  'Α': 'A',
  'Β': 'B',
  'Γ': 'G',
  'Δ': 'D',
  'Θ': 'Th',
  'Λ': 'L',
  'Π': 'Pi',
  'Σ': 'S',
  'Φ': 'Ph',
  'Ψ': 'Ps',
  'Ω': 'Ohm',
};

function transliterateNonSuperscriptToAscii(s: string): string {
  let out = '';
  for (const ch of s) {
    const mapped = PDF_SYMBOL_MAP[ch];
    if (mapped !== undefined) {
      out += mapped;
    } else if (ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) <= 0x7e) {
      out += ch;
    } else {
      // Strip diacritics from accented Latin letters (e.g. é -> e, ñ -> n) before ASCII filter
      const stripped = ch.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
      out += stripped.replace(/[^\x20-\x7E]/g, '');
    }
  }
  return out;
}

function escapePdfLiteral(ascii: string): string {
  return ascii.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)');
}

/**
 * Convert arbitrary scientific Unicode cytometry strings into lossless PDF Type1 Helvetica ASCII:
 * - Preserves positivity/negativity signs (`⁺` -> `+`, `⁻` -> `-`) so `IFN-γ⁺ CD4⁺` NEVER loses `+`/`-`!
 * - Preserves ALL superscript digits `⁰`–`⁹` (including `⁸` and `⁹`!) cleanly (`10⁸` -> `10^8`, `10⁻¹²` -> `10^-12`).
 * - Transliterates Greek markers (`α`, `β`, `γ`, `δ`, `μ`, `µ`, `κ`, `λ`, ...) and math/Latin diacritics.
 */
export function escapePdfText(s: string): string {
  // Replace numeric superscript runs (with optional leading ⁻ when followed by digits) as ^digits
  const withExponents = s.replace(/⁻?[⁰¹²³⁴⁵⁶⁷⁸⁹]+/g, (run) => {
    const digits = [...run].map((c) => SUPERSCRIPT_CHAR_MAP[c] ?? c).join('');
    return `^${digits}`;
  });
  // Preserve standalone superscript positivity/negativity signs (CD4⁺ -> CD4+, CD8⁻ -> CD8-)
  const withSigns = withExponents.replaceAll('⁺', '+').replaceAll('⁻', '-');
  return escapePdfLiteral(transliterateNonSuperscriptToAscii(withSigns));
}

interface RichTextRun {
  text: string;
  sup: boolean;
}

function splitPdfRichRuns(s: string): RichTextRun[] {
  const runs: RichTextRun[] = [];
  let buf = '';
  let inSup = false;
  const flush = () => {
    if (!buf) return;
    const text = inSup ? buf : transliterateNonSuperscriptToAscii(buf);
    if (text) runs.push({ text, sup: inSup });
    buf = '';
  };
  for (const ch of s) {
    const supMapped = SUPERSCRIPT_CHAR_MAP[ch];
    if (supMapped !== undefined) {
      if (!inSup) {
        flush();
        inSup = true;
      }
      buf += supMapped;
    } else {
      if (inSup) {
        flush();
        inSup = false;
      }
      buf += ch;
    }
  }
  flush();
  return runs;
}

function charAdvanceEm(ch: string): number {
  if (ch === ' ') return 0.28;
  if ('ilI!.,:;\'|'.includes(ch)) return 0.28;
  if ('fjrt()[]-/`'.includes(ch)) return 0.34;
  if ('mwMW@%'.includes(ch)) return 0.82;
  if (ch >= 'A' && ch <= 'Z') return 0.67;
  if (ch >= '0' && ch <= '9') return 0.56;
  return 0.54;
}

function estimatePlainWidth(text: string, fontSize: number): number {
  let em = 0;
  for (const ch of text) em += charAdvanceEm(ch);
  return em * fontSize;
}

function estimateRichTextWidth(s: string, fontSize: number): number {
  const runs = splitPdfRichRuns(s);
  let w = 0;
  for (const r of runs) {
    w += estimatePlainWidth(r.text, r.sup ? fontSize * 0.72 : fontSize);
  }
  return w;
}

function fitTextToWidth(
  text: string,
  maxWidth: number,
  baseFontSize: number,
  minFontSize: number,
  ellipsis: string,
): { text: string; fontSize: number; width: number } {
  let fontSize = baseFontSize;
  let w = estimateRichTextWidth(text, fontSize);
  if (w <= maxWidth) return { text, fontSize, width: w };
  const scaled = Math.max(minFontSize, Math.floor((fontSize * (maxWidth / Math.max(1, w))) * 2) / 2);
  fontSize = scaled;
  w = estimateRichTextWidth(text, fontSize);
  if (w <= maxWidth) return { text, fontSize, width: w };

  const chars = [...text];
  let lo = 1;
  let hi = chars.length;
  let best = ellipsis;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = chars.slice(0, mid).join('').trimEnd() + ellipsis;
    if (estimateRichTextWidth(candidate, fontSize) <= maxWidth) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return { text: best, fontSize, width: estimateRichTextWidth(best, fontSize) };
}

function emitPdfRichText(
  s: string,
  x: number,
  y: number,
  fontSize: number,
  align: 'left' | 'center' | 'right' = 'left',
): string {
  const runs = splitPdfRichRuns(s);
  if (runs.length === 0) return '';
  const totalW = runs.reduce((acc, r) => acc + estimatePlainWidth(r.text, r.sup ? fontSize * 0.72 : fontSize), 0);
  const drawX = align === 'center' ? x - totalW / 2 : align === 'right' ? x - totalW : x;
  const supSize = Number((fontSize * 0.72).toFixed(2));
  const rise = Number((fontSize * 0.34).toFixed(2));
  const parts: string[] = [`BT /F1 ${fontSize} Tf ${drawX.toFixed(2)} ${y.toFixed(2)} Td`];
  let curSup = false;
  for (const r of runs) {
    if (r.sup && !curSup) {
      parts.push(`/F1 ${supSize} Tf ${rise} Ts`);
      curSup = true;
    } else if (!r.sup && curSup) {
      parts.push(`/F1 ${fontSize} Tf 0 Ts`);
      curSup = false;
    }
    parts.push(`(${escapePdfLiteral(r.text)}) Tj`);
  }
  if (curSup) parts.push('0 Ts');
  parts.push('ET');
  return parts.join(' ');
}

function emitPdfRotatedText(s: string, x: number, centerY: number, fontSize: number): string {
  const runs = splitPdfRichRuns(s);
  if (runs.length === 0) return '';
  const totalW = runs.reduce((acc, r) => acc + estimatePlainWidth(r.text, r.sup ? fontSize * 0.72 : fontSize), 0);
  const startY = centerY - totalW / 2;
  const supSize = Number((fontSize * 0.72).toFixed(2));
  const rise = Number((fontSize * 0.34).toFixed(2));
  const parts: string[] = [`BT /F1 ${fontSize} Tf 0 1 -1 0 ${x.toFixed(2)} ${startY.toFixed(2)} Tm`];
  let curSup = false;
  for (const r of runs) {
    if (r.sup && !curSup) {
      parts.push(`/F1 ${supSize} Tf ${rise} Ts`);
      curSup = true;
    } else if (!r.sup && curSup) {
      parts.push(`/F1 ${fontSize} Tf 0 Ts`);
      curSup = false;
    }
    parts.push(`(${escapePdfLiteral(r.text)}) Tj`);
  }
  if (curSup) parts.push('0 Ts');
  parts.push('ET');
  return parts.join(' ');
}

// ─── Shared Gate Formatting & Tick Thinning Helpers ──────────────────────────

function formatGatePct(ann: PlotGateAnnotation | undefined): string {
  if (!ann) return '';
  if (ann.label) return ann.label;
  if (ann.pctParent !== undefined && Number.isFinite(ann.pctParent)) {
    return `${ann.pctParent.toFixed(1)}%`;
  }
  return '';
}

function thinMajorTickLabels<T extends { position: number; label: string; major: boolean }>(
  ticks: readonly T[],
  minSpacing = 0.087,
): Set<number> {
  const show = new Set<number>();
  let last = -1;
  for (let i = 0; i < ticks.length; i++) {
    const t = ticks[i];
    if (!t.major || !t.label) continue;
    if (t.position - last < minSpacing) continue;
    last = t.position;
    show.add(i);
  }
  return show;
}

// ─── SVG Gate Rendering ──────────────────────────────────────────────────────

interface GateSvgOutput {
  shape: string;
  label: string;
}

function renderGateSvg(
  dataset: FcsDataset,
  gate: GateNode,
  xIdx: number,
  yIdx: number | undefined,
  xTx: TransformSpec,
  yTx: TransformSpec | undefined,
  px: (nx: number) => number,
  py: (ny: number) => number,
  pxRaw: (nx: number) => number,
  pyRaw: (ny: number) => number,
  padL: number,
  padT: number,
  pw: number,
  ph: number,
  strokeColor: string,
  bgColor: string,
  clipId: string,
  ann: PlotGateAnnotation | undefined,
  drawnCrosshairs: Set<string>,
  gateFontSize = 10,
): GateSvgOutput {
  const safeStroke = escapeXmlSafe(strokeColor);
  const isRaw = gate.coordinateSpace === 'raw';
  const matchesX = (ch: string) => resolveChannelIndex(dataset, ch) === xIdx;
  const matchesY = (ch: string) => yIdx !== undefined && resolveChannelIndex(dataset, ch) === yIdx;
  const isActive = ann?.active !== false;
  const strokeWidth = isActive ? '1.6' : '1.2';
  const strokeOpacityAttr = isActive ? '' : ' stroke-opacity="0.72"';
  const fillOpacity = isActive ? '0.10' : '0.05';
  const pctStr = formatGatePct(ann);

  const clampLabelX = (x: number, halfW: number) =>
    Math.max(padL + halfW + 4, Math.min(padL + pw - halfW - 4, x));
  const clampLabelY = (y: number) =>
    Math.max(padT + Math.ceil(gateFontSize * 1.4), Math.min(padT + ph - 6, y));

  const renderPillLabel = (
    cx: number,
    cy: number,
    nameText: string,
    pctText: string,
    anchor: 'start' | 'middle' | 'end' = 'middle',
  ): string => {
    const full = pctText ? `${nameText} ${pctText}` : nameText;
    const textW = estimatePlainWidth(full, gateFontSize);
    const padX = 4;
    const boxW = textW + padX * 2;
    const boxH = Math.round(gateFontSize * 1.4);
    const bx =
      anchor === 'middle' ? cx - boxW / 2 : anchor === 'end' ? cx - boxW + padX : cx - padX;
    const tx = anchor === 'middle' ? cx : anchor === 'end' ? cx : cx;
    const tspans = pctText
      ? `<tspan font-weight="${isActive ? '700' : '600'}">${escapeXmlSafe(nameText)}</tspan> <tspan font-weight="500">${escapeXmlSafe(pctText)}</tspan>`
      : `${escapeXmlSafe(nameText)}`;
    return `<g class="gate-label">
      <rect x="${bx.toFixed(1)}" y="${(cy - gateFontSize * 1.05).toFixed(1)}" width="${boxW.toFixed(1)}" height="${boxH}" rx="3" fill="${bgColor}" fill-opacity="0.80"/>
      <text x="${tx.toFixed(1)}" y="${cy.toFixed(1)}" fill="${safeStroke}" font-size="${gateFontSize}" font-weight="${isActive ? '600' : '500'}" text-anchor="${anchor}">${tspans}</text>
    </g>`;
  };

  if (gate.type === 'polygon' && matchesX(gate.xChannel) && matchesY(gate.yChannel) && gate.vertices.length >= 3) {
    const dispVerts = gate.vertices.map(([vx, vy]) => [
      projectGateCoord(vx, gate.xTransform, xTx, isRaw),
      projectGateCoord(vy, gate.yTransform, yTx, isRaw),
    ]);
    if (dispVerts.some(([dx, dy]) => !allFinite(dx, dy))) return { shape: '', label: '' };
    const svgVerts = dispVerts.map(([dx, dy]) => [pxRaw(dx), pyRaw(dy)] as const);
    if (svgVerts.some(([sx, sy]) => !allFinite(sx, sy))) return { shape: '', label: '' };
    const pts = svgVerts.map(([sx, sy]) => `${sx.toFixed(1)},${sy.toFixed(1)}`).join(' ');
    const cx = dispVerts.reduce((a, v) => a + v[0], 0) / dispVerts.length;
    const cy = dispVerts.reduce((a, v) => a + v[1], 0) / dispVerts.length;
    const fullText = pctStr ? `${gate.name} ${pctStr}` : gate.name;
    const halfW = estimatePlainWidth(fullText, 10) / 2 + 4;
    const labelX = clampLabelX(px(cx), halfW);
    const labelY = clampLabelY(pyRaw(cy) - 4);
    if (!allFinite(labelX, labelY)) return { shape: '', label: '' };
    return {
      shape: `<polygon points="${pts}" clip-path="url(#${escapeXmlSafe(clipId)})" fill="${safeStroke}" fill-opacity="${fillOpacity}" stroke="${safeStroke}" stroke-width="${strokeWidth}"${strokeOpacityAttr}/>`,
      label: renderPillLabel(labelX, labelY, gate.name, pctStr, 'middle'),
    };
  }
  if (gate.type === 'rectangle' && matchesX(gate.xChannel) && matchesY(gate.yChannel)) {
    const dx1 = projectGateCoord(gate.xMin, gate.xTransform, xTx, isRaw, true);
    const dx2 = projectGateCoord(gate.xMax, gate.xTransform, xTx, isRaw, true);
    const dy1 = projectGateCoord(gate.yMax, gate.yTransform, yTx, isRaw, true);
    const dy2 = projectGateCoord(gate.yMin, gate.yTransform, yTx, isRaw, true);
    if (!allFinite(dx1, dx2, dy1, dy2)) return { shape: '', label: '' };
    const x1 = px(dx1);
    const x2 = px(dx2);
    const y1 = py(dy1);
    const y2 = py(dy2);
    if (!allFinite(x1, x2, y1, y2)) return { shape: '', label: '' };
    const rx = Math.min(x1, x2);
    const ry = Math.min(y1, y2);
    const rw = Math.abs(x2 - x1);
    const rh = Math.abs(y2 - y1);
    const fullText = pctStr ? `${gate.name} ${pctStr}` : gate.name;
    const halfW = estimatePlainWidth(fullText, 10) / 2 + 4;
    const labelX = clampLabelX((x1 + x2) / 2, halfW);
    const desiredY = ry <= padT + 16 ? ry + 14 : ry - 4;
    const labelY = clampLabelY(desiredY);
    return {
      shape: `<rect x="${rx.toFixed(1)}" y="${ry.toFixed(1)}" width="${rw.toFixed(1)}" height="${rh.toFixed(1)}" clip-path="url(#${escapeXmlSafe(clipId)})" fill="${safeStroke}" fill-opacity="${fillOpacity}" stroke="${safeStroke}" stroke-width="${strokeWidth}"${strokeOpacityAttr}/>`,
      label: renderPillLabel(labelX, labelY, gate.name, pctStr, 'middle'),
    };
  }
  if (gate.type === 'ellipse' && matchesX(gate.xChannel) && matchesY(gate.yChannel) && yTx) {
    if (!allFinite(gate.cx, gate.cy, gate.rx, gate.ry, gate.angleRad) || gate.rx <= 0 || gate.ry <= 0) {
      return { shape: '', label: '' };
    }
    const dispPts = sampleEllipseDisplayPoints(
      gate.cx,
      gate.cy,
      gate.rx,
      gate.ry,
      gate.angleRad,
      gate.xTransform,
      gate.yTransform,
      xTx,
      yTx,
      isRaw,
    );
    if (dispPts.some(([dx, dy]) => !allFinite(dx, dy))) return { shape: '', label: '' };
    const svgPts = dispPts.map(([dx, dy]) => [pxRaw(dx), pyRaw(dy)] as const);
    if (svgPts.some(([sx, sy]) => !allFinite(sx, sy))) return { shape: '', label: '' };
    const pts = svgPts.map(([sx, sy]) => `${sx.toFixed(1)},${sy.toFixed(1)}`).join(' ');
    const dcx = projectGateCoord(gate.cx, gate.xTransform, xTx, isRaw);
    if (!Number.isFinite(dcx)) return { shape: '', label: '' };
    const fullText = pctStr ? `${gate.name} ${pctStr}` : gate.name;
    const halfW = estimatePlainWidth(fullText, 10) / 2 + 4;
    const cx = clampLabelX(px(dcx), halfW);
    const rawTopY = Math.min(...svgPts.map(([, sy]) => sy));
    const labelY = clampLabelY(rawTopY - 4);
    if (!allFinite(cx, labelY)) return { shape: '', label: '' };
    return {
      shape: `<polygon points="${pts}" clip-path="url(#${escapeXmlSafe(clipId)})" fill="${safeStroke}" fill-opacity="${fillOpacity}" stroke="${safeStroke}" stroke-width="${strokeWidth}"${strokeOpacityAttr}/>`,
      label: renderPillLabel(cx, labelY, gate.name, pctStr, 'middle'),
    };
  }
  if (gate.type === 'quadrant' && matchesX(gate.xChannel) && matchesY(gate.yChannel)) {
    const dcx = projectGateCoord(gate.cx, gate.xTransform, xTx, isRaw);
    const dcy = projectGateCoord(gate.cy, gate.yTransform, yTx, isRaw);
    if (!allFinite(dcx, dcy)) return { shape: '', label: '' };
    const cx = px(dcx);
    const cy = py(dcy);
    if (!allFinite(cx, cy)) return { shape: '', label: '' };
    const shapeParts: string[] = [];
    // Highlight active quadrant region subtly
    if (ann?.active) {
      const left = gate.region === 'Q1' || gate.region === 'Q4';
      const top = gate.region === 'Q1' || gate.region === 'Q2';
      const qx = left ? px(0) : cx;
      const qw = left ? cx - px(0) : px(1) - cx;
      const qy = top ? py(1) : cy;
      const qh = top ? cy - py(1) : py(0) - cy;
      shapeParts.push(
        `<rect x="${qx.toFixed(1)}" y="${qy.toFixed(1)}" width="${Math.max(0, qw).toFixed(1)}" height="${Math.max(0, qh).toFixed(1)}" clip-path="url(#${escapeXmlSafe(clipId)})" fill="${safeStroke}" fill-opacity="0.08" stroke="none"/>`,
      );
    }
    const crossKey = `${cx.toFixed(1)}|${cy.toFixed(1)}`;
    if (!drawnCrosshairs.has(crossKey)) {
      drawnCrosshairs.add(crossKey);
      shapeParts.push(
        `<line x1="${px(0).toFixed(1)}" y1="${cy.toFixed(1)}" x2="${px(1).toFixed(1)}" y2="${cy.toFixed(1)}" clip-path="url(#${escapeXmlSafe(clipId)})" stroke="${safeStroke}" stroke-width="1.2" stroke-dasharray="4 3"/>`,
        `<line x1="${cx.toFixed(1)}" y1="${py(0).toFixed(1)}" x2="${cx.toFixed(1)}" y2="${py(1).toFixed(1)}" clip-path="url(#${escapeXmlSafe(clipId)})" stroke="${safeStroke}" stroke-width="1.2" stroke-dasharray="4 3"/>`,
      );
    }
    const region = gate.region ?? 'Q2';
    const isLeft = region === 'Q1' || region === 'Q4';
    const isTop = region === 'Q1' || region === 'Q2';
    const lx = isLeft ? padL + 8 : padL + pw - 8;
    const ly = isTop ? padT + 15 : padT + ph - 8;
    const anchor = isLeft ? 'start' : 'end';
    const label = renderPillLabel(lx, ly, region, pctStr, anchor);
    return { shape: shapeParts.join('\n'), label };
  }
  if (gate.type === 'range' && matchesX(gate.xChannel)) {
    const d1 = projectGateCoord(gate.min, gate.xTransform, xTx, isRaw, true);
    const d2 = projectGateCoord(gate.max, gate.xTransform, xTx, isRaw, true);
    if (!allFinite(d1, d2)) return { shape: '', label: '' };
    const x1 = px(d1);
    const x2 = px(d2);
    const midY = (py(0) + py(1)) / 2;
    if (!allFinite(x1, x2, midY)) return { shape: '', label: '' };
    const fullText = pctStr ? `${gate.name} ${pctStr}` : gate.name;
    const halfW = estimatePlainWidth(fullText, 10) / 2 + 4;
    const labelX = clampLabelX((x1 + x2) / 2, halfW);
    const labelY = clampLabelY(midY - 10);
    return {
      shape: `<line x1="${x1.toFixed(1)}" y1="${midY.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${midY.toFixed(1)}" clip-path="url(#${escapeXmlSafe(clipId)})" stroke="${safeStroke}" stroke-width="2"${strokeOpacityAttr}/>
      <line x1="${x1.toFixed(1)}" y1="${(midY - 8).toFixed(1)}" x2="${x1.toFixed(1)}" y2="${(midY + 8).toFixed(1)}" clip-path="url(#${escapeXmlSafe(clipId)})" stroke="${safeStroke}" stroke-width="2"${strokeOpacityAttr}/>
      <line x1="${x2.toFixed(1)}" y1="${(midY - 8).toFixed(1)}" x2="${x2.toFixed(1)}" y2="${(midY + 8).toFixed(1)}" clip-path="url(#${escapeXmlSafe(clipId)})" stroke="${safeStroke}" stroke-width="2"${strokeOpacityAttr}/>`,
      label: renderPillLabel(labelX, labelY, gate.name, pctStr, 'middle'),
    };
  }
  return { shape: '', label: '' };
}

// ─── SVG Panel Builder & Multi-Panel Composition ─────────────────────────────

interface BuiltSvgPanel {
  width: number;
  height: number;
  bg: string;
  clipDef: string;
  innerMarkup: string;
}

function buildPlotSvgParts(dataset: FcsDataset, options: PlotExportOptions): BuiltSvgPanel {
  const width = options.width ?? 520;
  const height = options.height ?? 460;
  const theme = options.theme ?? 'light';
  const colormap: ColormapName = options.colormap ?? 'viridis';
  const plotType = options.plotType ?? (options.yChannel ? 'density' : 'histogram');
  const clipId = (options.clipId ?? 'plot-clip').replace(/[^A-Za-z0-9_.:-]/g, '_') || 'plot-clip';
  const axisLabelMode = options.axisLabelMode ?? 'both';
  const hasComparator = Boolean(options.comparator);

  // Compute physical user-unit font floor when `minFontPt` (or `widthMm` with `minFontPt`) is requested
  const ptPerUu =
    options.widthMm && Number.isFinite(options.widthMm) && options.widthMm > 0
      ? ((options.widthMm * 72) / 25.4) / width
      : 0.75;
  const minFontUu =
    options.minFontPt && Number.isFinite(options.minFontPt) && options.minFontPt > 0
      ? Math.ceil((options.minFontPt / ptPerUu) * 10) / 10
      : 0;
  const tickFontSize = Math.max(10, minFontUu);
  const gateFontSize = Math.max(10, minFontUu);
  const histYLabelFontSize = Math.max(11.5, Number((minFontUu * 1.05).toFixed(1)));
  const axisLabelFontSize = Math.max(12, Number((minFontUu * 1.1).toFixed(1)));
  const titleFontMax = Math.max(13, Number((minFontUu * 1.15).toFixed(1)));
  const titleFontMin = Math.max(9.5, minFontUu);
  const legFontMax = Math.max(10, minFontUu);
  const legFontMin = Math.max(8.5, minFontUu);
  const fontScaleExtra = Math.max(0, tickFontSize - 10);

  const padL = Math.round(64 + fontScaleExtra * 1.8);
  const padR = 24;
  // Reserve clean header strip above plot box when comparator legend is shown (never overlaps peaks!)
  const padT = Math.round((hasComparator ? 54 : 36) + fontScaleExtra * 1.1);
  const padB = Math.round(52 + fontScaleExtra * 1.6);
  const pw = width - padL - padR;
  const ph = height - padT - padB;

  const bg = theme === 'dark' ? '#0f172a' : '#ffffff';
  const panelBg = theme === 'dark' ? '#111827' : '#f8fafc';
  const fg = theme === 'dark' ? '#e2e8f0' : '#0f172a';
  const muted = theme === 'dark' ? '#475569' : '#cbd5e1';
  const gateStroke = theme === 'dark' ? '#38bdf8' : '#0284c7';
  const primaryColor = sanitizeSvgColor(options.primaryColor, '#0284c7');

  const xIdx = findChannelIndex(dataset, options.xChannel);
  const xCh = dataset.channels[xIdx];
  const xTx = options.xTransform ?? defaultTransformForChannel(xCh, dataset.modality);
  const xTicks = generateAxisTicks(xTx);

  const px = (nx: number) => padL + Math.max(0, Math.min(1, nx)) * pw;
  const py = (ny: number) => padT + (1 - Math.max(0, Math.min(1, ny))) * ph;
  const pxRaw = (nx: number) => padL + nx * pw;
  const pyRaw = (ny: number) => padT + (1 - ny) * ph;

  const dataEls: string[] = [];
  const gateShapeEls: string[] = [];
  const gateLabelEls: string[] = [];
  const axisEls: string[] = [];
  const labelEls: string[] = [];
  let legendEl = '';

  let yLabelText: string | undefined;
  let resolvedYIdx: number | undefined;
  let resolvedYTx: TransformSpec | undefined;

  if (plotType === 'histogram' || !options.yChannel) {
    const histBins = options.bins ?? 128;
    const peakHeadroom = 0.9; // Reserve 10% headroom so peaks never clip against top border
    const h = bin1D(dataset.columns[xIdx], options.mask ?? null, {
      bins: histBins,
      transform: xTx,
    });
    const maxV = Math.max(1e-6, h.maxKde);
    const pts: string[] = [`${px(0).toFixed(1)},${py(0).toFixed(1)}`];
    for (let i = 0; i < h.bins; i++) {
      const nx = (i + 0.5) / h.bins;
      const ny = (h.kde[i] / maxV) * peakHeadroom;
      pts.push(`${px(nx).toFixed(1)},${py(ny).toFixed(1)}`);
    }
    pts.push(`${px(1).toFixed(1)},${py(0).toFixed(1)}`);
    dataEls.push(
      `<polygon points="${pts.join(' ')}" fill="${escapeXmlSafe(primaryColor)}" fill-opacity="0.28" stroke="${escapeXmlSafe(primaryColor)}" stroke-width="1.6"/>`,
    );

    if (options.comparator) {
      const compColor = sanitizeSvgColor(options.comparator.color, '#f97316');
      const compIdx = findChannelIndex(options.comparator.dataset, options.xChannel);
      const compH = bin1D(options.comparator.dataset.columns[compIdx], options.comparator.mask ?? null, {
        bins: histBins,
        transform: xTx,
      });
      const compMax = Math.max(1e-6, compH.maxKde);
      const compPolyPts: string[] = [`${px(0).toFixed(1)},${py(0).toFixed(1)}`];
      const compLinePts: string[] = [];
      for (let i = 0; i < compH.bins; i++) {
        const nx = (i + 0.5) / compH.bins;
        const ny = (compH.kde[i] / compMax) * peakHeadroom;
        const pt = `${px(nx).toFixed(1)},${py(ny).toFixed(1)}`;
        compPolyPts.push(pt);
        compLinePts.push(pt);
      }
      compPolyPts.push(`${px(1).toFixed(1)},${py(0).toFixed(1)}`);
      dataEls.push(
        `<polygon points="${compPolyPts.join(' ')}" fill="${escapeXmlSafe(compColor)}" fill-opacity="0.10" stroke="none"/>`,
        `<polyline points="${compLinePts.join(' ')}" fill="none" stroke="${escapeXmlSafe(compColor)}" stroke-width="1.8" stroke-dasharray="5 3"/>`,
      );
    }

    // Histogram Y-axis ticks (0%, 50%, 100% of peak) & normalization label
    for (const [frac, tickText] of [
      [0, '0%'],
      [0.5, '50%'],
      [1, '100%'],
    ] as const) {
      const yy = py(frac * peakHeadroom);
      axisEls.push(
        `<line x1="${(padL - 5).toFixed(1)}" y1="${yy.toFixed(1)}" x2="${padL}" y2="${yy.toFixed(1)}" stroke="${fg}" stroke-width="1"/>`,
        `<text x="${(padL - 8).toFixed(1)}" y="${(yy + tickFontSize * 0.35).toFixed(1)}" fill="${fg}" font-size="${tickFontSize}" text-anchor="end">${tickText}</text>`,
      );
    }
    labelEls.push(
      `<text x="16" y="${(padT + ph / 2).toFixed(1)}" fill="${fg}" font-size="${histYLabelFontSize}" font-weight="600" text-anchor="middle" transform="rotate(-90 16 ${(padT + ph / 2).toFixed(1)})">Norm. Count (% Max)</text>`,
    );
  } else {
    const yIdx = findChannelIndex(dataset, options.yChannel);
    const yCh = dataset.channels[yIdx];
    yLabelText = formatAxisLabel(yCh, axisLabelMode);
    const yTx = options.yTransform ?? defaultTransformForChannel(yCh, dataset.modality);
    resolvedYIdx = yIdx;
    resolvedYTx = yTx;
    const isContour = plotType === 'contour' || plotType === 'zebra';
    const defaultBins = isContour ? 128 : 200;
    const bins = options.bins !== undefined ? options.bins : defaultBins;
    const binned = bin2D(dataset.columns[xIdx], dataset.columns[yIdx], options.mask ?? null, {
      bins,
      xTransform: xTx,
      yTransform: yTx,
    });

    if (plotType === 'contour' || plotType === 'zebra') {
      const smooth = smoothGrid2D(binned.counts, binned.width, binned.height, 1.4);
      const contours = extractContourLevels(smooth, binned.width, binned.height);
      contours.forEach((c, idx) => {
        const stroke =
          plotType === 'zebra'
            ? idx % 2 === 0
              ? fg
              : muted
            : `rgb(${sampleColormap(colormap, c.quantile).join(',')})`;
        const strokeW = plotType === 'zebra' ? '1.8' : '1.15';
        const pathParts: string[] = [];
        for (const [x1, y1, x2, y2] of c.segments) {
          pathParts.push(`M${px(x1).toFixed(1)} ${py(y1).toFixed(1)}L${px(x2).toFixed(1)} ${py(y2).toFixed(1)}`);
        }
        if (pathParts.length > 0) {
          dataEls.push(
            `<path d="${pathParts.join('')}" fill="none" stroke="${stroke}" stroke-width="${strokeW}"/>`,
          );
        }
      });
    } else {
      const raster = buildIndexedDensityRaster(binned, colormap, panelBg);
      if (raster) {
        const pngB64 = encodeIndexedPngBase64(raster);
        dataEls.push(
          `<image x="${padL}" y="${padT}" width="${pw}" height="${ph}" href="data:image/png;base64,${pngB64}" xlink:href="data:image/png;base64,${pngB64}" preserveAspectRatio="none"/>`,
        );
      }
    }

    // 2D comparator overlay (dashed contour lines so legend always reflects plotted data)
    if (options.comparator) {
      const compColor = sanitizeSvgColor(options.comparator.color, '#f97316');
      const cxIdx = findChannelIndex(options.comparator.dataset, options.xChannel);
      const cyIdx = findChannelIndex(options.comparator.dataset, options.yChannel);
      const compBinned = bin2D(
        options.comparator.dataset.columns[cxIdx],
        options.comparator.dataset.columns[cyIdx],
        options.comparator.mask ?? null,
        { bins: Math.min(128, Math.max(32, Math.floor(bins || 64))), xTransform: xTx, yTransform: yTx },
      );
      const compSmooth = smoothGrid2D(compBinned.counts, compBinned.width, compBinned.height, 1.4);
      const compContours = extractContourLevels(compSmooth, compBinned.width, compBinned.height, [0.25, 0.55, 0.8]);
      const pathParts: string[] = [];
      for (const c of compContours) {
        for (const [x1, y1, x2, y2] of c.segments) {
          pathParts.push(`M${px(x1).toFixed(1)} ${py(y1).toFixed(1)}L${px(x2).toFixed(1)} ${py(y2).toFixed(1)}`);
        }
      }
      if (pathParts.length > 0) {
        dataEls.push(
          `<path d="${pathParts.join('')}" fill="none" stroke="${escapeXmlSafe(compColor)}" stroke-width="1.3" stroke-dasharray="4 2"/>`,
        );
      }
    }

    // Y ticks and label (with collision thinning matching Canvas)
    const yTicks = generateAxisTicks(yTx);
    const showYLabels = thinMajorTickLabels(yTicks);
    yTicks.forEach((t, idx) => {
      const yy = py(t.position);
      axisEls.push(
        `<line x1="${(padL - (t.major ? 5 : 3)).toFixed(1)}" y1="${yy.toFixed(1)}" x2="${padL}" y2="${yy.toFixed(1)}" stroke="${fg}" stroke-width="1"/>`,
      );
      if (showYLabels.has(idx)) {
        axisEls.push(
          `<text x="${(padL - 8).toFixed(1)}" y="${(yy + tickFontSize * 0.35).toFixed(1)}" fill="${fg}" font-size="${tickFontSize}" text-anchor="end">${escapeXmlSafe(t.label)}</text>`,
        );
      }
    });
    labelEls.push(
      `<text x="16" y="${(padT + ph / 2).toFixed(1)}" fill="${fg}" font-size="${axisLabelFontSize}" font-weight="600" text-anchor="middle" transform="rotate(-90 16 ${(padT + ph / 2).toFixed(1)})">${escapeXmlSafe(yLabelText)}</text>`,
    );
  }

  // Comparator legend in clean header strip ABOVE plot area (never obscures peaks!)
  if (options.comparator) {
    const compColor = sanitizeSvgColor(options.comparator.color, '#f97316');
    const maxItemW = Math.max(60, (pw - 68) / 2);
    const primaryFit = fitTextToWidth(
      options.primaryLabel ?? dataset.sampleName,
      maxItemW,
      legFontMax,
      legFontMin,
      '…',
    );
    const compFit = fitTextToWidth(
      options.comparator.label ?? options.comparator.dataset.sampleName,
      maxItemW,
      legFontMax,
      legFontMin,
      '…',
    );
    const legFont = Math.min(primaryFit.fontSize, compFit.fontSize);
    const item1W = 22 + primaryFit.width;
    const item2W = 22 + compFit.width;
    const gap = 14;
    const legW = Math.min(pw, item1W + gap + item2W + 16);
    const legH = 18;
    const legX = padL + (pw - legW) / 2;
    const legY = 30;
    const x1 = legX + 8;
    const x2 = x1 + item1W + gap;
    legendEl = `<g data-layer="legend" class="comparator-legend">
      <rect x="${legX.toFixed(1)}" y="${legY.toFixed(1)}" width="${legW.toFixed(1)}" height="${legH}" rx="4" fill="${panelBg}" stroke="${muted}" stroke-width="0.9"/>
      <line x1="${x1.toFixed(1)}" y1="${(legY + 9).toFixed(1)}" x2="${(x1 + 16).toFixed(1)}" y2="${(legY + 9).toFixed(1)}" stroke="${escapeXmlSafe(primaryColor)}" stroke-width="2"/>
      <text x="${(x1 + 21).toFixed(1)}" y="${(legY + 12.5).toFixed(1)}" fill="${fg}" font-size="${legFont}">${escapeXmlSafe(primaryFit.text)}</text>
      <line x1="${x2.toFixed(1)}" y1="${(legY + 9).toFixed(1)}" x2="${(x2 + 16).toFixed(1)}" y2="${(legY + 9).toFixed(1)}" stroke="${escapeXmlSafe(compColor)}" stroke-width="2" stroke-dasharray="4 2"/>
      <text x="${(x2 + 21).toFixed(1)}" y="${(legY + 12.5).toFixed(1)}" fill="${fg}" font-size="${legFont}">${escapeXmlSafe(compFit.text)}</text>
    </g>`;
  }

  // X ticks and label (with collision thinning matching Canvas)
  const showXLabels = thinMajorTickLabels(xTicks);
  xTicks.forEach((t, idx) => {
    const xx = px(t.position);
    axisEls.push(
      `<line x1="${xx.toFixed(1)}" y1="${padT + ph}" x2="${xx.toFixed(1)}" y2="${(padT + ph + (t.major ? 5 : 3)).toFixed(1)}" stroke="${fg}" stroke-width="1"/>`,
    );
    if (showXLabels.has(idx)) {
      axisEls.push(
        `<text x="${xx.toFixed(1)}" y="${(padT + ph + Math.round(14 + tickFontSize * 0.4)).toFixed(1)}" fill="${fg}" font-size="${tickFontSize}" text-anchor="middle">${escapeXmlSafe(t.label)}</text>`,
      );
    }
  });

  // Gate overlays (shapes in gates layer, labels in labels layer)
  if (options.gates && options.gates.length > 0) {
    const drawnCrosshairs = new Set<string>();
    for (const g of options.gates) {
      const resolvedColor = g.color !== undefined ? sanitizeSvgColor(g.color, '#2563eb') : gateStroke;
      const ann = options.gateAnnotations?.[g.id];
      const rendered = renderGateSvg(
        dataset,
        g,
        xIdx,
        resolvedYIdx,
        xTx,
        resolvedYTx,
        px,
        py,
        pxRaw,
        pyRaw,
        padL,
        padT,
        pw,
        ph,
        resolvedColor,
        bg,
        clipId,
        ann,
        drawnCrosshairs,
        gateFontSize,
      );
      if (rendered.shape) gateShapeEls.push(rendered.shape);
      if (rendered.label) gateLabelEls.push(rendered.label);
    }
  }

  const xLabelText = formatAxisLabel(xCh, axisLabelMode);
  const rawTitle = options.title ?? `${dataset.sampleName} — ${xLabelText}${yLabelText ? ` vs ${yLabelText}` : ''}`;
  const fittedTitle = fitTextToWidth(rawTitle, width - 24, titleFontMax, titleFontMin, '…');
  const titleY = hasComparator ? 19 : 22;

  labelEls.unshift(
    `<text x="${(padL + pw / 2).toFixed(1)}" y="${titleY}" fill="${fg}" font-size="${fittedTitle.fontSize}" font-weight="600" text-anchor="middle">${escapeXmlSafe(fittedTitle.text)}</text>`,
  );
  labelEls.push(
    `<text x="${(padL + pw / 2).toFixed(1)}" y="${height - 12}" fill="${fg}" font-size="${axisLabelFontSize}" font-weight="600" text-anchor="middle">${escapeXmlSafe(xLabelText)}</text>`,
  );

  const clipDef = `<clipPath id="${escapeXmlSafe(clipId)}"><rect x="${padL}" y="${padT}" width="${pw}" height="${ph}"/></clipPath>`;
  const innerMarkup = [
    `<rect width="${width}" height="${height}" fill="${bg}"/>`,
    `<rect x="${padL}" y="${padT}" width="${pw}" height="${ph}" fill="${panelBg}" stroke="${muted}" stroke-width="1"/>`,
    `<g data-layer="data" clip-path="url(#${escapeXmlSafe(clipId)})">\n    ${dataEls.join('\n    ')}\n  </g>`,
    `<g data-layer="gates">\n    ${gateShapeEls.join('\n    ')}\n  </g>`,
    `<g data-layer="axes">\n    <rect x="${padL}" y="${padT}" width="${pw}" height="${ph}" fill="none" stroke="${fg}" stroke-width="1.2"/>\n    ${axisEls.join('\n    ')}\n  </g>`,
    `<g data-layer="labels">\n    ${[...labelEls, ...gateLabelEls].join('\n    ')}\n  </g>`,
    legendEl,
  ]
    .filter(Boolean)
    .join('\n  ');

  return { width, height, bg, clipDef, innerMarkup };
}

/**
 * Export a publication-grade vector SVG cytometry plot (Light Print or Dark Studio theme)
 * with semantic Illustrator/Figma layers, smoothed density raster, contour rendering, and gate overlays.
 */
export function exportPlotSvg(dataset: FcsDataset, options: PlotExportOptions): string {
  const built = buildPlotSvgParts(dataset, options);
  const widthAttr = options.widthMm ? `${options.widthMm.toFixed(1)}mm` : String(built.width);
  const heightAttr = options.heightMm
    ? `${options.heightMm.toFixed(1)}mm`
    : options.widthMm
      ? `${((options.widthMm * built.height) / built.width).toFixed(2)}mm`
      : String(built.height);
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${widthAttr}" height="${heightAttr}" viewBox="0 0 ${built.width} ${built.height}" font-family="Helvetica, Arial, sans-serif">
  <defs>
    ${built.clipDef}
  </defs>
  ${built.innerMarkup}
</svg>
`;
}

/**
 * Export a multi-panel publication vector SVG with a single root <svg>, single <defs>
 * containing unique per-panel clipPath IDs (`plot-clip-p0`, `plot-clip-p1`, ...), and
 * Illustrator/Figma-clean `<g id="panel-..." transform="translate(...)">` groups.
 */
export function exportFigureSvg(
  panels: readonly FigurePanelInput[],
  options: FigureExportOptions = {},
): string {
  const safePanels = panels;
  const cols = Math.max(1, options.cols ?? (safePanels.length <= 1 ? 1 : 2));
  const rows = Math.max(1, Math.ceil(Math.max(1, safePanels.length) / cols));
  const cellW = safePanels[0]?.options.width ?? 480;
  const cellH = safePanels[0]?.options.height ?? 380;
  const totalW = cols * cellW;
  const totalH = rows * cellH;
  const theme = options.theme ?? safePanels[0]?.options.theme ?? 'light';
  const outerBg = theme === 'dark' ? '#0f172a' : '#ffffff';

  const clipDefs: string[] = [];
  const panelGroups: string[] = [];

  safePanels.forEach(({ ds, options: pOpts }, i) => {
    const built = buildPlotSvgParts(ds, {
      ...pOpts,
      width: pOpts.width ?? cellW,
      height: pOpts.height ?? cellH,
      clipId: `plot-clip-p${i}`,
    });
    const tx = (i % cols) * cellW;
    const ty = Math.floor(i / cols) * cellH;
    clipDefs.push(`    ${built.clipDef}`);
    panelGroups.push(
      `  <g id="panel-${i}" data-panel="${i}" transform="translate(${tx}, ${ty})">\n    ${built.innerMarkup}\n  </g>`,
    );
  });

  const widthAttr = options.widthMm ? `${options.widthMm.toFixed(1)}mm` : String(totalW);
  const heightAttr = options.widthMm
    ? `${((options.widthMm * totalH) / totalW).toFixed(2)}mm`
    : String(totalH);

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${widthAttr}" height="${heightAttr}" viewBox="0 0 ${totalW} ${totalH}" font-family="Helvetica, Arial, sans-serif">
  <defs>
${clipDefs.join('\n')}
  </defs>
  <rect width="${totalW}" height="${totalH}" fill="${outerBg}"/>
${panelGroups.join('\n')}
</svg>
`;
}

// ─── PDF 1.4 Panel & Multi-Panel Exporter ────────────────────────────────────

interface PdfImageResource {
  name: string;
  width: number;
  height: number;
  paletteHex: string;
  hexData: string;
}

interface BuiltPdfPanel {
  width: number;
  height: number;
  theme: 'light' | 'dark';
  cmds: string[];
  images: PdfImageResource[];
}

function buildPlotPdfPanel(
  dataset: FcsDataset,
  options: PlotExportOptions,
  imgPrefix: string,
): BuiltPdfPanel {
  const width = options.width ?? 520;
  const height = options.height ?? 460;
  const theme = options.theme ?? 'light';
  const colormap: ColormapName = options.colormap ?? 'viridis';
  const plotType = options.plotType ?? (options.yChannel ? 'density' : 'histogram');
  const axisLabelMode = options.axisLabelMode ?? 'both';
  const hasComparator = Boolean(options.comparator);

  const padL = 64;
  const padR = 24;
  const padT = hasComparator ? 54 : 36;
  const padB = 52;
  const pw = width - padL - padR;
  const ph = height - padT - padB;

  const xIdx = findChannelIndex(dataset, options.xChannel);
  const xCh = dataset.channels[xIdx];
  const xTx = options.xTransform ?? defaultTransformForChannel(xCh, dataset.modality);
  const xTicks = generateAxisTicks(xTx);

  // PDF origin is bottom-left!
  const px = (nx: number) => padL + Math.max(0, Math.min(1, nx)) * pw;
  const py = (ny: number) => padB + Math.max(0, Math.min(1, ny)) * ph;
  const pxRaw = (nx: number) => padL + nx * pw;
  const pyRaw = (ny: number) => padB + ny * ph;

  const panelBgHex = theme === 'dark' ? '#111827' : '#f8fafc';
  const bgRgb = theme === 'dark' ? '0.059 0.090 0.165' : '1 1 1';
  const panelRgb = theme === 'dark' ? '0.067 0.094 0.153' : '0.973 0.980 0.988';
  const fgRgb = theme === 'dark' ? '0.886 0.910 0.941' : '0.059 0.090 0.165';
  const mutedRgb = theme === 'dark' ? '0.278 0.333 0.412' : '0.796 0.835 0.882';
  const primaryRgb = hexToPdfRgb(sanitizeSvgColor(options.primaryColor, '#0284c7'), '0.008 0.518 0.780');
  const defaultGateRgb = theme === 'dark' ? '0.220 0.741 0.973' : '0.008 0.518 0.780';

  const cmds: string[] = [];
  const images: PdfImageResource[] = [];

  // Page background & plot panel
  cmds.push(`${bgRgb} rg 0 0 ${width} ${height} re f`);
  cmds.push(`${panelRgb} rg ${padL} ${padB} ${pw} ${ph} re f`);
  let yLabelText: string | undefined;
  let resolvedYIdx: number | undefined;
  let resolvedYTx: TransformSpec | undefined;

  if (!options.yChannel || plotType === 'histogram') {
    const histBins = options.bins ?? 128;
    const peakHeadroom = 0.9;
    const h = bin1D(dataset.columns[xIdx], options.mask ?? null, {
      bins: histBins,
      transform: xTx,
    });
    const maxV = Math.max(1e-6, h.maxKde);

    // Translucent primary fill via /GSFill ExtGState + crisp opaque stroke
    cmds.push(`q ${padL} ${padB} ${pw} ${ph} re W n`);
    cmds.push(`q /GSFill gs ${primaryRgb} rg`);
    cmds.push(`${px(0).toFixed(2)} ${py(0).toFixed(2)} m`);
    for (let i = 0; i < h.bins; i++) {
      cmds.push(`${px((i + 0.5) / h.bins).toFixed(2)} ${py((h.kde[i] / maxV) * peakHeadroom).toFixed(2)} l`);
    }
    cmds.push(`${px(1).toFixed(2)} ${py(0).toFixed(2)} l f Q`);

    cmds.push(`q ${primaryRgb} RG 1.5 w`);
    cmds.push(`${px(0).toFixed(2)} ${py(0).toFixed(2)} m`);
    for (let i = 0; i < h.bins; i++) {
      cmds.push(`${px((i + 0.5) / h.bins).toFixed(2)} ${py((h.kde[i] / maxV) * peakHeadroom).toFixed(2)} l`);
    }
    cmds.push(`${px(1).toFixed(2)} ${py(0).toFixed(2)} l S Q`);

    if (options.comparator) {
      const compRgb = hexToPdfRgb(sanitizeSvgColor(options.comparator.color, '#f97316'), '0.976 0.451 0.086');
      const compIdx = findChannelIndex(options.comparator.dataset, options.xChannel);
      const compH = bin1D(options.comparator.dataset.columns[compIdx], options.comparator.mask ?? null, {
        bins: histBins,
        transform: xTx,
      });
      const compMax = Math.max(1e-6, compH.maxKde);
      // Translucent comparator fill + crisp dashed stroke so primary remains visible behind it
      cmds.push(`q /GSGate gs ${compRgb} rg`);
      cmds.push(`${px(0).toFixed(2)} ${py(0).toFixed(2)} m`);
      for (let i = 0; i < compH.bins; i++) {
        cmds.push(`${px((i + 0.5) / compH.bins).toFixed(2)} ${py((compH.kde[i] / compMax) * peakHeadroom).toFixed(2)} l`);
      }
      cmds.push(`${px(1).toFixed(2)} ${py(0).toFixed(2)} l f Q`);

      cmds.push(`q ${compRgb} RG 1.6 w [4 2] 0 d`);
      cmds.push(`${px(0.5 / compH.bins).toFixed(2)} ${py((compH.kde[0] / compMax) * peakHeadroom).toFixed(2)} m`);
      for (let i = 1; i < compH.bins; i++) {
        cmds.push(`${px((i + 0.5) / compH.bins).toFixed(2)} ${py((compH.kde[i] / compMax) * peakHeadroom).toFixed(2)} l`);
      }
      cmds.push('S Q');
    }
    cmds.push('Q');

    // Histogram Y-axis ticks (0%, 50%, 100%) and normalization label
    cmds.push(`${fgRgb} RG ${fgRgb} rg 0.8 w`);
    for (const [frac, tickText] of [
      [0, '0%'],
      [0.5, '50%'],
      [1, '100%'],
    ] as const) {
      const yy = py(frac * peakHeadroom);
      cmds.push(`${(padL - 5).toFixed(2)} ${yy.toFixed(2)} m ${padL} ${yy.toFixed(2)} l S`);
      cmds.push(emitPdfRichText(tickText, padL - 8, yy - 3, 9, 'right'));
    }
    cmds.push(emitPdfRotatedText('Norm. Count (% Max)', 16, padB + ph / 2, 10));
  } else {
    const yIdx = findChannelIndex(dataset, options.yChannel);
    const yCh = dataset.channels[yIdx];
    yLabelText = formatAxisLabel(yCh, axisLabelMode);
    const yTx = options.yTransform ?? defaultTransformForChannel(yCh, dataset.modality);
    resolvedYIdx = yIdx;
    resolvedYTx = yTx;
    const defaultBins = plotType === 'density' ? 200 : 128;
    const bins = options.bins !== undefined ? options.bins : defaultBins;
    const binned = bin2D(dataset.columns[xIdx], dataset.columns[yIdx], options.mask ?? null, {
      bins,
      xTransform: xTx,
      yTransform: yTx,
    });

    cmds.push(`q ${padL} ${padB} ${pw} ${ph} re W n`);
    if (plotType === 'contour' || plotType === 'zebra') {
      const smooth = smoothGrid2D(binned.counts, binned.width, binned.height, 1.4);
      const contours = extractContourLevels(smooth, binned.width, binned.height);
      contours.forEach((c, idx) => {
        if (c.segments.length === 0) return;
        if (plotType === 'zebra') {
          cmds.push(`${idx % 2 === 0 ? fgRgb : mutedRgb} RG 1.6 w`);
        } else {
          const [r, g, b] = sampleColormap(colormap, c.quantile);
          cmds.push(`${(r / 255).toFixed(3)} ${(g / 255).toFixed(3)} ${(b / 255).toFixed(3)} RG 1.05 w`);
        }
        for (const [x1, y1, x2, y2] of c.segments) {
          cmds.push(`${px(x1).toFixed(2)} ${py(y1).toFixed(2)} m ${px(x2).toFixed(2)} ${py(y2).toFixed(2)} l`);
        }
        cmds.push('S');
      });
    } else {
      const raster = buildIndexedDensityRaster(binned, colormap, panelBgHex);
      if (raster) {
        const imgName = `${imgPrefix}D`;
        images.push({
          name: imgName,
          width: raster.width,
          height: raster.height,
          paletteHex: bytesToPdfHex(raster.pdfPalette),
          hexData: bytesToPdfHex(raster.indices) + '>',
        });
        cmds.push(`q ${pw.toFixed(2)} 0 0 ${ph.toFixed(2)} ${padL.toFixed(2)} ${padB.toFixed(2)} cm /${imgName} Do Q`);
      }
    }

    // 2D comparator overlay (dashed contours)
    if (options.comparator) {
      const compRgb = hexToPdfRgb(sanitizeSvgColor(options.comparator.color, '#f97316'), '0.976 0.451 0.086');
      const cxIdx = findChannelIndex(options.comparator.dataset, options.xChannel);
      const cyIdx = findChannelIndex(options.comparator.dataset, options.yChannel);
      const compBinned = bin2D(
        options.comparator.dataset.columns[cxIdx],
        options.comparator.dataset.columns[cyIdx],
        options.comparator.mask ?? null,
        { bins: Math.min(128, Math.max(32, Math.floor(bins || 64))), xTransform: xTx, yTransform: yTx },
      );
      const compSmooth = smoothGrid2D(compBinned.counts, compBinned.width, compBinned.height, 1.4);
      const compContours = extractContourLevels(compSmooth, compBinned.width, compBinned.height, [0.25, 0.55, 0.8]);
      cmds.push(`q ${compRgb} RG 1.2 w [4 2] 0 d`);
      for (const c of compContours) {
        for (const [x1, y1, x2, y2] of c.segments) {
          cmds.push(`${px(x1).toFixed(2)} ${py(y1).toFixed(2)} m ${px(x2).toFixed(2)} ${py(y2).toFixed(2)} l`);
        }
      }
      cmds.push('S Q');
    }
    cmds.push('Q');

    // Y ticks (right-aligned with real superscript exponents and collision thinning)
    const yTicks = generateAxisTicks(yTx);
    const showYLabels = thinMajorTickLabels(yTicks);
    cmds.push(`${fgRgb} RG ${fgRgb} rg 0.8 w`);
    yTicks.forEach((t, idx) => {
      const yy = py(t.position);
      cmds.push(`${(padL - (t.major ? 5 : 2.5)).toFixed(2)} ${yy.toFixed(2)} m ${padL} ${yy.toFixed(2)} l S`);
      if (showYLabels.has(idx)) {
        cmds.push(emitPdfRichText(t.label, padL - 8, yy - 3, 9, 'right'));
      }
    });
    cmds.push(emitPdfRotatedText(yLabelText, 16, padB + ph / 2, 10));
  }

  // Comparator legend in clean header strip ABOVE plot area (never obscures peaks!)
  if (options.comparator) {
    const compRgb = hexToPdfRgb(sanitizeSvgColor(options.comparator.color, '#f97316'), '0.976 0.451 0.086');
    const maxItemW = Math.max(60, (pw - 68) / 2);
    const primaryFit = fitTextToWidth(options.primaryLabel ?? dataset.sampleName, maxItemW, 9, 8, '...');
    const compFit = fitTextToWidth(
      options.comparator.label ?? options.comparator.dataset.sampleName,
      maxItemW,
      9,
      8,
      '...',
    );
    const legFont = Math.min(primaryFit.fontSize, compFit.fontSize);
    const item1W = 22 + primaryFit.width;
    const item2W = 22 + compFit.width;
    const gap = 14;
    const legW = Math.min(pw, item1W + gap + item2W + 16);
    const legH = 16;
    const legX = padL + (pw - legW) / 2;
    const legY = height - 47;
    const x1 = legX + 8;
    const x2 = x1 + item1W + gap;
    cmds.push(`q ${panelRgb} rg ${mutedRgb} RG 0.7 w ${legX.toFixed(2)} ${legY.toFixed(2)} ${legW.toFixed(2)} ${legH} re B`);
    cmds.push(`${primaryRgb} RG 1.8 w ${x1.toFixed(2)} ${(legY + 8).toFixed(2)} m ${(x1 + 16).toFixed(2)} ${(legY + 8).toFixed(2)} l S`);
    cmds.push(`${fgRgb} rg ${emitPdfRichText(primaryFit.text, x1 + 20, legY + 5, legFont, 'left')}`);
    cmds.push(`${compRgb} RG 1.8 w [4 2] 0 d ${x2.toFixed(2)} ${(legY + 8).toFixed(2)} m ${(x2 + 16).toFixed(2)} ${(legY + 8).toFixed(2)} l S`);
    cmds.push(`[] 0 d ${fgRgb} rg ${emitPdfRichText(compFit.text, x2 + 20, legY + 5, legFont, 'left')} Q`);
  }

  // Gate overlays (shapes, translucent fills, dashed quadrants, range endcaps, and gate labels + % Parent)
  if (options.gates && options.gates.length > 0) {
    const matchesX = (ch: string) => resolveChannelIndex(dataset, ch) === xIdx;
    const matchesY = (ch: string) =>
      resolvedYIdx !== undefined && resolveChannelIndex(dataset, ch) === resolvedYIdx;
    const drawnCrosshairs = new Set<string>();
    const gateLabelCmds: string[] = [];

    const clampPdfLabelX = (x: number, halfW: number) =>
      Math.max(padL + halfW + 4, Math.min(padL + pw - halfW - 4, x));
    const clampPdfLabelY = (y: number) =>
      Math.max(padB + 6, Math.min(padB + ph - 13, y));

    const pushPdfGateLabel = (
      text: string,
      x: number,
      y: number,
      rgb: string,
      align: 'left' | 'center' | 'right' = 'center',
    ) => {
      const fontSize = 8.5;
      const w = estimateRichTextWidth(text, fontSize);
      const padX = 3;
      const boxW = w + padX * 2;
      const boxH = 12;
      const bx = align === 'center' ? x - boxW / 2 : align === 'right' ? x - boxW + padX : x - padX;
      gateLabelCmds.push(
        `q /GSLegend gs ${bgRgb} rg ${bx.toFixed(2)} ${(y - 2.5).toFixed(2)} ${boxW.toFixed(2)} ${boxH} re f Q`,
        `${rgb} rg ${emitPdfRichText(text, x, y, fontSize, align)}`,
      );
    };

    cmds.push(`q ${padL} ${padB} ${pw} ${ph} re W n`);
    for (const g of options.gates) {
      const isRaw = g.coordinateSpace === 'raw';
      const gateRgb = g.color
        ? hexToPdfRgb(sanitizeSvgColor(g.color, '#2563eb'), defaultGateRgb)
        : defaultGateRgb;
      const ann = options.gateAnnotations?.[g.id];
      const isActive = ann?.active !== false;
      const lineW = isActive ? 1.5 : 1.1;
      const pctStr = formatGatePct(ann);

      if (g.type === 'polygon' && matchesX(g.xChannel) && matchesY(g.yChannel) && g.vertices.length >= 3) {
        const dispVerts = g.vertices.map(([vx, vy]) => [
          projectGateCoord(vx, g.xTransform, xTx, isRaw),
          projectGateCoord(vy, g.yTransform, resolvedYTx, isRaw),
        ]);
        if (dispVerts.some(([dx, dy]) => !allFinite(dx, dy))) continue;
        const pdfPts = dispVerts.map(([dx, dy]) => [pxRaw(dx), pyRaw(dy)] as const);
        if (pdfPts.some(([x, y]) => !allFinite(x, y))) continue;
        // Translucent fill
        cmds.push(`q /GSGate gs ${gateRgb} rg`);
        cmds.push(`${pdfPts[0][0].toFixed(2)} ${pdfPts[0][1].toFixed(2)} m`);
        for (let i = 1; i < pdfPts.length; i++) cmds.push(`${pdfPts[i][0].toFixed(2)} ${pdfPts[i][1].toFixed(2)} l`);
        cmds.push('h f Q');
        // Crisp stroke
        cmds.push(`${gateRgb} RG ${lineW} w`);
        cmds.push(`${pdfPts[0][0].toFixed(2)} ${pdfPts[0][1].toFixed(2)} m`);
        for (let i = 1; i < pdfPts.length; i++) cmds.push(`${pdfPts[i][0].toFixed(2)} ${pdfPts[i][1].toFixed(2)} l`);
        cmds.push('s');

        const cx = dispVerts.reduce((a, v) => a + v[0], 0) / dispVerts.length;
        const cy = dispVerts.reduce((a, v) => a + v[1], 0) / dispVerts.length;
        const label = pctStr ? `${g.name} ${pctStr}` : g.name;
        const halfW = estimateRichTextWidth(label, 8.5) / 2 + 3;
        pushPdfGateLabel(label, clampPdfLabelX(px(cx), halfW), clampPdfLabelY(pyRaw(cy) + 3), gateRgb, 'center');
      } else if (g.type === 'rectangle' && matchesX(g.xChannel) && matchesY(g.yChannel)) {
        const dx1 = projectGateCoord(g.xMin, g.xTransform, xTx, isRaw, true);
        const dx2 = projectGateCoord(g.xMax, g.xTransform, xTx, isRaw, true);
        const dy1 = projectGateCoord(g.yMin, g.yTransform, resolvedYTx, isRaw, true);
        const dy2 = projectGateCoord(g.yMax, g.yTransform, resolvedYTx, isRaw, true);
        if (!allFinite(dx1, dx2, dy1, dy2)) continue;
        const x1 = px(dx1);
        const x2 = px(dx2);
        const y1 = py(dy1);
        const y2 = py(dy2);
        if (!allFinite(x1, x2, y1, y2)) continue;
        const rx = Math.min(x1, x2);
        const ry = Math.min(y1, y2);
        const rw = Math.abs(x2 - x1);
        const rh = Math.abs(y2 - y1);
        cmds.push(`q /GSGate gs ${gateRgb} rg ${rx.toFixed(2)} ${ry.toFixed(2)} ${rw.toFixed(2)} ${rh.toFixed(2)} re f Q`);
        cmds.push(`${gateRgb} RG ${lineW} w`);
        cmds.push(`${rx.toFixed(2)} ${ry.toFixed(2)} ${rw.toFixed(2)} ${rh.toFixed(2)} re S`);

        const label = pctStr ? `${g.name} ${pctStr}` : g.name;
        const halfW = estimateRichTextWidth(label, 8.5) / 2 + 3;
        const topY = ry + rh;
        const desiredY = topY >= padB + ph - 14 ? topY - 12 : topY + 3;
        pushPdfGateLabel(label, clampPdfLabelX((x1 + x2) / 2, halfW), clampPdfLabelY(desiredY), gateRgb, 'center');
      } else if (g.type === 'ellipse' && matchesX(g.xChannel) && matchesY(g.yChannel) && resolvedYTx) {
        if (!allFinite(g.cx, g.cy, g.rx, g.ry, g.angleRad) || g.rx <= 0 || g.ry <= 0) continue;
        const pts = sampleEllipseDisplayPoints(
          g.cx,
          g.cy,
          g.rx,
          g.ry,
          g.angleRad,
          g.xTransform,
          g.yTransform,
          xTx,
          resolvedYTx,
          isRaw,
        );
        if (pts.some(([dx, dy]) => !allFinite(dx, dy))) continue;
        const pdfPts = pts.map(([dx, dy]) => [pxRaw(dx), pyRaw(dy)] as const);
        if (pdfPts.some(([x, y]) => !allFinite(x, y))) continue;
        cmds.push(`q /GSGate gs ${gateRgb} rg`);
        cmds.push(`${pdfPts[0][0].toFixed(2)} ${pdfPts[0][1].toFixed(2)} m`);
        for (let i = 1; i < pdfPts.length; i++) cmds.push(`${pdfPts[i][0].toFixed(2)} ${pdfPts[i][1].toFixed(2)} l`);
        cmds.push('h f Q');
        cmds.push(`${gateRgb} RG ${lineW} w`);
        cmds.push(`${pdfPts[0][0].toFixed(2)} ${pdfPts[0][1].toFixed(2)} m`);
        for (let i = 1; i < pdfPts.length; i++) cmds.push(`${pdfPts[i][0].toFixed(2)} ${pdfPts[i][1].toFixed(2)} l`);
        cmds.push('s');

        const dcx = projectGateCoord(g.cx, g.xTransform, xTx, isRaw);
        const topPdfY = Math.max(...pdfPts.map(([, y]) => y));
        const label = pctStr ? `${g.name} ${pctStr}` : g.name;
        const halfW = estimateRichTextWidth(label, 8.5) / 2 + 3;
        if (Number.isFinite(dcx)) {
          pushPdfGateLabel(label, clampPdfLabelX(px(dcx), halfW), clampPdfLabelY(topPdfY + 3), gateRgb, 'center');
        }
      } else if (g.type === 'quadrant' && matchesX(g.xChannel) && matchesY(g.yChannel)) {
        const dcx = projectGateCoord(g.cx, g.xTransform, xTx, isRaw);
        const dcy = projectGateCoord(g.cy, g.yTransform, resolvedYTx, isRaw);
        if (!allFinite(dcx, dcy)) continue;
        const cx = px(dcx);
        const cy = py(dcy);
        if (!allFinite(cx, cy)) continue;
        if (ann?.active) {
          const left = g.region === 'Q1' || g.region === 'Q4';
          const top = g.region === 'Q1' || g.region === 'Q2';
          const qx = left ? px(0) : cx;
          const qw = left ? cx - px(0) : px(1) - cx;
          const qy = top ? cy : py(0);
          const qh = top ? py(1) - cy : cy - py(0);
          cmds.push(`q /GSGate gs ${gateRgb} rg ${qx.toFixed(2)} ${qy.toFixed(2)} ${Math.max(0, qw).toFixed(2)} ${Math.max(0, qh).toFixed(2)} re f Q`);
        }
        const crossKey = `${cx.toFixed(1)}|${cy.toFixed(1)}`;
        if (!drawnCrosshairs.has(crossKey)) {
          drawnCrosshairs.add(crossKey);
          cmds.push(`q ${gateRgb} RG 1.2 w [4 3] 0 d`);
          cmds.push(`${px(0).toFixed(2)} ${cy.toFixed(2)} m ${px(1).toFixed(2)} ${cy.toFixed(2)} l S`);
          cmds.push(`${cx.toFixed(2)} ${py(0).toFixed(2)} m ${cx.toFixed(2)} ${py(1).toFixed(2)} l S Q`);
        }
        const region = g.region ?? 'Q2';
        const isLeft = region === 'Q1' || region === 'Q4';
        const isTop = region === 'Q1' || region === 'Q2';
        const lx = isLeft ? padL + 8 : padL + pw - 8;
        const ly = isTop ? padB + ph - 14 : padB + 7;
        const label = pctStr ? `${region} ${pctStr}` : region;
        pushPdfGateLabel(label, lx, ly, gateRgb, isLeft ? 'left' : 'right');
      } else if (g.type === 'range' && matchesX(g.xChannel)) {
        const d1 = projectGateCoord(g.min, g.xTransform, xTx, isRaw, true);
        const d2 = projectGateCoord(g.max, g.xTransform, xTx, isRaw, true);
        if (!allFinite(d1, d2)) continue;
        const x1 = px(d1);
        const x2 = px(d2);
        const midY = (py(0) + py(1)) / 2;
        if (!allFinite(x1, x2, midY)) continue;
        cmds.push(`${gateRgb} RG 1.8 w`);
        cmds.push(`${x1.toFixed(2)} ${midY.toFixed(2)} m ${x2.toFixed(2)} ${midY.toFixed(2)} l S`);
        cmds.push(`${x1.toFixed(2)} ${(midY - 8).toFixed(2)} m ${x1.toFixed(2)} ${(midY + 8).toFixed(2)} l S`);
        cmds.push(`${x2.toFixed(2)} ${(midY - 8).toFixed(2)} m ${x2.toFixed(2)} ${(midY + 8).toFixed(2)} l S`);
        const label = pctStr ? `${g.name} ${pctStr}` : g.name;
        const halfW = estimateRichTextWidth(label, 8.5) / 2 + 3;
        pushPdfGateLabel(label, clampPdfLabelX((x1 + x2) / 2, halfW), clampPdfLabelY(midY + 11), gateRgb, 'center');
      }
    }
    cmds.push(...gateLabelCmds);
    cmds.push('Q');
  }

  // Plot frame + X ticks + metric-centered superscript labels
  cmds.push(`${fgRgb} RG ${fgRgb} rg 1.1 w ${padL} ${padB} ${pw} ${ph} re S`);
  const showXLabels = thinMajorTickLabels(xTicks);
  xTicks.forEach((t, idx) => {
    const xx = px(t.position);
    cmds.push(`${xx.toFixed(2)} ${padB} m ${xx.toFixed(2)} ${(padB - (t.major ? 5 : 2.5)).toFixed(2)} l S`);
    if (showXLabels.has(idx)) {
      cmds.push(emitPdfRichText(t.label, xx, padB - 16, 9, 'center'));
    }
  });

  const xLabelText = formatAxisLabel(xCh, axisLabelMode);
  const rawTitle = options.title ?? `${dataset.sampleName} — ${xLabelText}${yLabelText ? ` vs ${yLabelText}` : ''}`;
  const fittedTitle = fitTextToWidth(rawTitle, width - 24, 11, 8.5, '...');
  const titlePdfY = hasComparator ? height - 19 : height - 22;
  cmds.push(emitPdfRichText(fittedTitle.text, padL + pw / 2, titlePdfY, fittedTitle.fontSize, 'center'));
  cmds.push(emitPdfRichText(xLabelText, padL + pw / 2, 14, 10, 'center'));

  return { width, height, theme, cmds, images };
}

/**
 * Pure-TypeScript valid PDF 1.4 multi-panel figure exporter with:
 * - ExtGState alpha transparency for overlaid histograms & gate fills
 * - Raised smaller-font PDF superscripts for 10²–10⁹ decade ticks and positivity signs (`⁺`, `⁻`)
 * - Crisp smoothed 2D density Image XObjects (pure 7-bit ASCII via /ASCIIHexDecode)
 * - Vector contour/zebra paths, gate labels & `% Parent` annotations, and per-panel clipping
 */
export function exportFigurePdf(
  panels: readonly FigurePanelInput[],
  options: FigureExportOptions = {},
): Uint8Array {
  const cols = Math.max(1, options.cols ?? (panels.length <= 1 ? 1 : 2));
  const rows = Math.max(1, Math.ceil(Math.max(1, panels.length) / cols));
  const cellW = panels[0]?.options.width ?? 480;
  const cellH = panels[0]?.options.height ?? 380;
  const totalW = cols * cellW;
  const totalH = rows * cellH;
  const theme = options.theme ?? panels[0]?.options.theme ?? 'light';
  const outerBgRgb = theme === 'dark' ? '0.059 0.090 0.165' : '1 1 1';

  const scale = options.widthMm ? ((options.widthMm * 72) / 25.4) / totalW : 1;
  const pageW = Number((totalW * scale).toFixed(2));
  const pageH = Number((totalH * scale).toFixed(2));

  const allImages: PdfImageResource[] = [];
  const streamParts: string[] = [];
  if (scale !== 1) {
    streamParts.push(`q ${scale.toFixed(6)} 0 0 ${scale.toFixed(6)} 0 0 cm`);
  }
  streamParts.push(`${outerBgRgb} rg 0 0 ${totalW} ${totalH} re f`);

  panels.forEach(({ ds, options: pOpts }, i) => {
    const built = buildPlotPdfPanel(
      ds,
      { ...pOpts, width: pOpts.width ?? cellW, height: pOpts.height ?? cellH },
      `Im${i}`,
    );
    allImages.push(...built.images);
    const tx = (i % cols) * cellW;
    const ty = (rows - 1 - Math.floor(i / cols)) * cellH;
    streamParts.push(
      `q 1 0 0 1 ${tx} ${ty} cm 0 0 ${built.width} ${built.height} re W n\n${built.cmds.join('\n')}\nQ`,
    );
  });

  if (scale !== 1) {
    streamParts.push('Q');
  }

  const streamContent = streamParts.join('\n') + '\n';
  const enc = new TextEncoder();
  const streamBytes = enc.encode(streamContent);

  // Objects: 1=Catalog, 2=Pages, 3=Page, 4=Font, 5..8=ExtGStates, 9..(8+N)=Images, (9+N)=Contents
  const firstImgObjId = 9;
  const contentObjId = firstImgObjId + allImages.length;
  const xObjDict =
    allImages.length > 0
      ? ` /XObject << ${allImages.map((im, idx) => `/${im.name} ${firstImgObjId + idx} 0 R`).join(' ')} >>`
      : '';

  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Resources << /Font << /F1 4 0 R >> /ExtGState << /GSFill 5 0 R /GSGate 6 0 R /GSLegend 7 0 R /GSOpaque 8 0 R >>${xObjDict} >> /Contents ${contentObjId} 0 R >>\nendobj\n`,
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    '5 0 obj\n<< /Type /ExtGState /ca 0.28 /CA 1 >>\nendobj\n',
    '6 0 obj\n<< /Type /ExtGState /ca 0.12 /CA 1 >>\nendobj\n',
    '7 0 obj\n<< /Type /ExtGState /ca 0.85 /CA 1 >>\nendobj\n',
    '8 0 obj\n<< /Type /ExtGState /ca 1 /CA 1 >>\nendobj\n',
  ];

  allImages.forEach((im, idx) => {
    const objId = firstImgObjId + idx;
    const hexBytes = enc.encode(im.hexData);
    objects.push(
      `${objId} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${im.width} /Height ${im.height} /ColorSpace [/Indexed /DeviceRGB 255 <${im.paletteHex}>] /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${hexBytes.length} >>\nstream\n${im.hexData}\nendstream\nendobj\n`,
    );
  });

  objects.push(
    `${contentObjId} 0 obj\n<< /Length ${streamBytes.length} >>\nstream\n${streamContent}endstream\nendobj\n`,
  );

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(enc.encode(pdf).length);
    pdf += obj;
  }
  const xrefPos = enc.encode(pdf).length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;

  return enc.encode(pdf);
}

/**
 * Pure-TypeScript valid PDF 1.4 vector exporter (Light Print or Dark Studio theme)
 * with embedded vector axes, raised superscript ticks, alpha-blended histograms,
 * smoothed density / vector contours, and labeled gate overlays.
 */
export function exportPlotPdf(dataset: FcsDataset, options: PlotExportOptions): Uint8Array {
  return exportFigurePdf([{ ds: dataset, options }], {
    cols: 1,
    widthMm: options.widthMm,
    theme: options.theme,
  });
}

/**
 * Render an ASCII/Unicode block density scatter plot or 1D histogram for headless CLI inspection.
 */
export function renderAsciiPlot(
  dataset: FcsDataset,
  options: {
    xChannel: string;
    yChannel?: string;
    width?: number;
    height?: number;
    xTransform?: TransformSpec;
    yTransform?: TransformSpec;
    mask?: Uint8Array | null;
  },
): string {
  const width = options.width ?? 56;
  const height = options.height ?? 20;
  const ramp = ' .:-=+*#%@';
  const xIdx = findChannelIndex(dataset, options.xChannel);
  const xCh = dataset.channels[xIdx];
  const xTx = options.xTransform ?? defaultTransformForChannel(xCh, dataset.modality);

  if (!options.yChannel) {
    const h = bin1D(dataset.columns[xIdx], options.mask ?? null, {
      bins: width,
      transform: xTx,
    });
    const maxV = Math.max(1, h.maxCount);
    const lines: string[] = [`${dataset.sampleName} | 1D Histogram: ${xCh.label}`];
    for (let row = height - 1; row >= 0; row--) {
      const thresh = ((row + 0.5) / height) * maxV;
      let line = '│';
      for (let col = 0; col < width; col++) {
        line += h.counts[col] >= thresh ? '█' : ' ';
      }
      lines.push(line);
    }
    lines.push('└' + '─'.repeat(width));
    return lines.join('\n');
  }

  const yIdx = findChannelIndex(dataset, options.yChannel);
  const yCh = dataset.channels[yIdx];
  const yTx = options.yTransform ?? defaultTransformForChannel(yCh, dataset.modality);
  const binned = bin2D(dataset.columns[xIdx], dataset.columns[yIdx], options.mask ?? null, {
    width,
    height,
    xTransform: xTx,
    yTransform: yTx,
  });

  const logMax = Math.log1p(Math.max(1, binned.maxCount));
  const lines: string[] = [
    `${dataset.sampleName} | ${xCh.label} (x) vs ${yCh.label} (y) [n=${binned.totalPlotted}]`,
    '┌' + '─'.repeat(binned.width) + '┐',
  ];
  for (let row = binned.height - 1; row >= 0; row--) {
    let line = '│';
    for (let col = 0; col < binned.width; col++) {
      const c = binned.counts[row * binned.width + col];
      if (c === 0) {
        line += ' ';
      } else {
        const idx = Math.min(ramp.length - 1, Math.max(1, Math.ceil((Math.log1p(c) / logMax) * (ramp.length - 1))));
        line += ramp[idx];
      }
    }
    line += '│';
    lines.push(line);
  }
  lines.push('└' + '─'.repeat(binned.width) + '┘');
  return lines.join('\n');
}
