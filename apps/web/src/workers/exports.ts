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
