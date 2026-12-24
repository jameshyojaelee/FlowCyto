import * as c from '@flowcyto/cyto-core';
import type { Sample } from '../store/model';

const CSV_FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

const escape = (v: string | number) => {
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  let s = String(v);
  if (CSV_FORMULA_PREFIX_RE.test(s)) s = `'${s}`;
  return '"' + s.replaceAll('"', '""') + '"';
};

export function csv(
  data: c.FcsDataset,
  rows: (c.PopulationStats & { stain: number })[],
  channel: string,
  sampleLabel?: string,
) {
  const header = 'Sample,GateID,Population,ParentID,Count,PctParent,PctTotal';
  const name = sampleLabel?.trim() || data.sampleName;

  const lines = rows.map((r) => {
    const m = r.channels[channel];
    return [
      name,
      r.gateId,
      r.gateName,
      r.parentId ?? 'root',
      r.count,
      r.pctParent ?? NaN,
      r.pctTotal ?? NaN,
      channel,
      m?.mean ?? NaN,
      m?.gMFI ?? NaN,
      m?.median ?? NaN,
      m?.rSD ?? NaN,
      m?.cv ?? NaN,
      m?.rCV ?? NaN,
      r.stain,
    ]
      .map(escape)
      .join(',');
  });
  return [header + ',Channel,MFI,gMFI,Median,rSD,CV,rCV,StainIndex', ...lines].join('\n') + '\n';
}

function alignWspSampleName(wsp: string, fcsFileName: string): string {
  const safeAttr = c.escapeXml(fcsFileName);
  return wsp
    .replace(/(<DataSet\b[^>]*\buri=")[^"]*(")/i, `$1file:///${safeAttr}$2`)
    .replace(/(<SampleNode\b[^>]*\bname=")[^"]*(")/i, `$1${safeAttr}$2`);
}

export function python(data: c.FcsDataset, raw: c.FcsDataset, wsp: string) {
  const fcsFileName = 'sample.fcs';
  const bundle = c.exportPythonHandoff(data, { fcsFileName, wspFileName: 'workspace.wsp' });
  const alignedWsp = alignWspSampleName(wsp, fcsFileName);
  // Write unmixed dataset when spectral unmixing altered channel layout; otherwise retain raw + spillover
  const fcsSource =
    data.channels.length !== raw.channels.length
      ? data
      : raw.spillover || !data.spillover
        ? raw
        : { ...raw, spillover: data.spillover };
  const files = {
    'events.csv': bundle.eventsCsv,
    'metadata.json': bundle.metadataJson,
    'anndata_export.py': bundle.exportAnnDataScript,
    'flowkit_load.py': bundle.loadFlowKitScript,
    'workspace.wsp': alignedWsp,
  };
  return c.createZipArchive([
    ...Object.entries(files).map(([name, content]) => ({
      name,
      data: new TextEncoder().encode(content),
    })),
    { name: fcsFileName, data: c.writeFcs(fcsSource) },
  ]);
}

export function groupStats(samples: Sample[], channel: string, exclude: boolean) {
  const meta = new Map<string, { name: string; parentId: string | null }>();
  const group = samples
    .filter((s) => s.role === 'sample')
    .map(({ name, data, gates, qc }) => {
      const rootMask = exclude ? qc.mask : undefined;
      const stats = c.computePopulationStats(data, gates, { rootMask, channels: [channel] });
      const values = new Map<string, number[]>();
      for (const row of stats) {
        if (!meta.has(row.gateId)) {
          meta.set(row.gateId, { name: row.gateName, parentId: row.parentId ?? null });
        }
        values.set(row.gateId, [
          row.parentCount && row.pctParent !== null ? row.pctParent : NaN,
          row.channels[channel]?.mean ?? NaN,
        ]);
      }
      return { name: name || data.sampleName, values };
    });

  const ids = Array.from(meta.keys());
  const baseCounts = new Map<string, number>();
  for (const id of ids) {
    const n = meta.get(id)!.name;
    baseCounts.set(n, (baseCounts.get(n) ?? 0) + 1);
  }
  const preliminary = ids.map((id) => {
    const entry = meta.get(id)!;
    if ((baseCounts.get(entry.name) ?? 0) <= 1) return entry.name;
    const parent = entry.parentId ? meta.get(entry.parentId)?.name : undefined;
    return parent ? `${parent} / ${entry.name}` : entry.name;
  });
  const prelimCounts = new Map<string, number>();
  for (const label of preliminary) prelimCounts.set(label, (prelimCounts.get(label) ?? 0) + 1);

  const headers = [
    'Sample',
    ...ids.flatMap((id, idx) => {
      const label = preliminary[idx];
      const title = (prelimCounts.get(label) ?? 0) > 1 ? `${label} (${id})` : label;
      return [title + ' % Parent', title + ' MFI (' + channel + ')'];
    }),
  ];
  const rows = group.map(({ name, values }) => [
    name,
    ...ids.flatMap((id) => values.get(id) ?? [NaN, NaN]),
  ]);
  return { headers, rows };
}

export function batchExport(table: ReturnType<typeof groupStats>, format: 'csv' | 'prism') {
  const { headers, rows } = table;
  if (format === 'csv') return [headers, ...rows].map((row) => row.map(escape).join(',')).join('\n') + '\n';

  const rowTitles = rows.map((r) => String(r[0] ?? ''));
  const pctIndices: number[] = [];
  const mfiIndices: number[] = [];
  const otherIndices: number[] = [];

  for (let i = 1; i < headers.length; i++) {
    const h = headers[i];
    if (h.endsWith(' % Parent')) pctIndices.push(i);
    else if (h.includes(' MFI (')) mfiIndices.push(i);
    else otherIndices.push(i);
  }

  const makeCols = (indices: number[], decimals: number) =>
    indices.map((ci) => ({
      title: headers[ci],
      decimals,
      values: rows.map((r) => r[ci]),
    }));

  const tables: c.PrismColumnTableSpec[] = [];
  if (pctIndices.length > 0 && mfiIndices.length > 0) {
    tables.push({
      id: 'Table0',
      title: 'Group statistics — % Parent',
      rowTitles,
      columns: makeCols(pctIndices, 2),
    });
    tables.push({
      id: 'Table1',
      title: 'Group statistics — MFI',
      rowTitles,
      columns: makeCols(mfiIndices, 2),
    });
    if (otherIndices.length > 0) {
      tables.push({
        id: 'Table2',
        title: 'Group statistics — Additional metrics',
        rowTitles,
        columns: makeCols(otherIndices, 2),
      });
    }
  } else {
    tables.push({
      id: 'Table0',
      title: 'Group statistics',
      rowTitles,
      columns: makeCols(
        headers.slice(1).map((_, idx) => idx + 1),
        2,
      ),
    });
  }

  return c.exportPrismTablesPzfx(tables);
}

function sanitizeFileSlug(raw: string, fallback = 'sample'): string {
  const cleaned = raw
    .replace(/\.(fcs|lmd)$/i, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned.slice(0, 80) || fallback;
}

export interface FcsExportOptions {
  gateId?: string | null;
  excludeQc?: boolean;
  rawEvents?: boolean;
  sampleLabel?: string;
}

export interface FcsExportResult {
  bytes: Uint8Array;
  fileName: string;
  eventCount: number;
  parentEventCount: number;
  gateId: string | null;
  gateName: string | null;
  excludeQc: boolean;
  compensated: boolean;
}

/**
 * Export a single sample as a standard FCS 3.1 file, optionally pre-gated to any population
 * in the gating hierarchy, QC-filtered via PeacoQC, and with compensation/spectral unmixing
 * baked into float32 channels (with $SPILLOVER stripped so Python/R never double-compensate).
 */
export function fcsExport(
  data: c.FcsDataset,
  raw: c.FcsDataset,
  gates: readonly c.GateNode[],
  transforms: Record<string, c.TransformSpec>,
  qcMask: Uint8Array | null | undefined,
  options: FcsExportOptions = {},
): FcsExportResult {
  const excludeQc = Boolean(options.excludeQc);
  const rawEvents = Boolean(options.rawEvents);
  const rootMask = excludeQc && qcMask ? qcMask : null;
  const gateId = options.gateId && options.gateId !== 'root' ? options.gateId : null;
  const gateNode = gateId ? gates.find((g) => g.id === gateId) : undefined;
  if (gateId && !gateNode) {
    throw new Error(`Gate "${gateId}" not found in workspace`);
  }

  let mask: Uint8Array | null = rootMask;
  if (gateId) {
    const ev = c.evaluateGateDag(data, gates, { transforms, rootMask });
    mask = ev.masks.get(gateId) ?? rootMask;
  }

  const baseDs = rawEvents ? raw : data;
  const isCompensated =
    !rawEvents &&
    (data !== raw ||
      data.keywords.FLOWCYTO_COMPENSATED?.toLowerCase() === 'true' ||
      data.channels.length !== raw.channels.length);

  const sampleStem = sanitizeFileSlug(options.sampleLabel || raw.sampleName || 'sample', 'sample');
  const gateSlug = gateNode ? `_${sanitizeFileSlug(gateNode.name, gateId ?? 'gate')}` : '';
  const qcSlug = excludeQc ? '_qc' : '';
  const modeSlug = rawEvents ? '_raw' : isCompensated ? '_comp' : '';
  const fileName = `${sampleStem}${gateSlug}${qcSlug}${modeSlug}.fcs`;

  const subset =
    mask || gateNode || excludeQc
      ? c.subsetDataset(baseDs, mask, {
          gateName: gateNode?.name,
          gateId: gateId ?? undefined,
          qcExcluded: excludeQc,
          sampleName: fileName,
        })
      : { ...baseDs, sampleName: fileName };

  const bytes = c.writeFcs(subset, { version: 'FCS3.1' });
  return {
    bytes,
    fileName,
    eventCount: subset.eventCount,
    parentEventCount: raw.eventCount,
    gateId,
    gateName: gateNode?.name ?? null,
    excludeQc,
    compensated: isCompensated,
  };
}

export interface BatchFcsExportResult {
  bytes: Uint8Array;
  fileName: string;
  sampleCount: number;
  totalEvents: number;
}

/**
 * Batch-export pre-gated and/or compensated FCS 3.1 files across all biological samples
 * into a single ZIP archive ready for Python/R downstream algorithms.
 */
export function batchFcsExport(
  samples: readonly Sample[],
  transforms: Record<string, c.TransformSpec>,
  options: Omit<FcsExportOptions, 'sampleLabel'> = {},
): BatchFcsExportResult {
  const bio = samples.filter((s) => s.role === 'sample');
  const targets = bio.length > 0 ? bio : [...samples];
  if (targets.length === 0) {
    throw new Error('No samples loaded to export');
  }
  const usedNames = new Set<string>();
  const entries: Array<{ name: string; data: Uint8Array }> = [];
  let totalEvents = 0;
  let sharedGateSlug = '';

  for (const sm of targets) {
    const gateId =
      options.gateId && options.gateId !== 'root' && sm.gates.some((g) => g.id === options.gateId)
        ? options.gateId
        : null;
    const res = fcsExport(sm.data, sm.raw, sm.gates, transforms, sm.qc.mask, {
      ...options,
      gateId,
      sampleLabel: sm.name || sm.fileName || sm.raw.sampleName,
    });
    if (!sharedGateSlug && res.gateName) {
      sharedGateSlug = `_${sanitizeFileSlug(res.gateName, 'gated')}`;
    }
    let name = res.fileName;
    if (usedNames.has(name)) {
      let n = 2;
      const stem = name.replace(/\.fcs$/i, '');
      while (usedNames.has(`${stem}_${n}.fcs`)) n++;
      name = `${stem}_${n}.fcs`;
    }
    usedNames.add(name);
    entries.push({ name, data: res.bytes });
    totalEvents += res.eventCount;
  }

  const modeSlug = options.rawEvents ? '_raw' : '_comp';
  const qcSlug = options.excludeQc ? '_qc' : '';
  return {
    bytes: c.createZipArchive(entries),
    fileName: `flowcyto-fcs${sharedGateSlug}${qcSlug}${modeSlug}.zip`,
    sampleCount: entries.length,
    totalEvents,
  };
}
