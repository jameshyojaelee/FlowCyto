import type {
  FlowCytoWorkspace,
  GateNode,
  PopulationStats,
  ProvenanceEntry,
  QcResult,
} from '../types.js';

export interface NotionFmoRow {
  gateId?: string;
  gateName?: string;
  channel: string;
  fmoLeakagePct: number;
  maxAllowedPct?: number;
  passed: boolean;
  message?: string;
}

export interface NotionDiagnosticSummary {
  status: 'pass' | 'warn' | 'fail';
  score: number;
  issues: Array<{
    severity: 'error' | 'warn' | 'info';
    category: string;
    channel?: string;
    message: string;
    recommendation: string;
  }>;
}

export interface NotionComparisonShift {
  gateId: string;
  gateName: string;
  baselineMeanPct: number;
  treatmentMeanPct: number;
  deltaPctParent: number;
  log2FoldChange: number | null;
  pValue: number | null;
  qValue?: number | null;
}

export interface NotionReportInput {
  title: string;
  sampleName: string;
  modality: string;
  instrument?: string;
  eventCount: number;
  correctionSummary?: string;
  qc?: Pick<
    QcResult,
    'passed' | 'goodEvents' | 'totalEvents' | 'goodEventFraction' | 'flaggedBinCount' | 'totalBins' | 'flaggedChannels'
  >;
  gates: readonly GateNode[];
  stats: readonly PopulationStats[];
  fmoChecks?: readonly NotionFmoRow[];
  diagnostics?: NotionDiagnosticSummary;
  comparison?: {
    baselineNames: string[];
    treatmentNames: string[];
    topShifts: readonly NotionComparisonShift[];
    findings: readonly string[];
  };
  workspace?: Pick<FlowCytoWorkspace, 'id' | 'name' | 'createdAt' | 'updatedAt' | 'provenance' | 'samples'>;
  embedUrl?: string;
  cliCommand?: string;
  createdAt?: string;
  flowcytoVersion?: string;
  notes?: string;
}

export interface NotionRichTextSegment {
  type: 'text';
  text: { content: string; link?: { url: string } | null };
  annotations?: {
    bold?: boolean;
    italic?: boolean;
    code?: boolean;
  };
}

export type NotionBlock = Record<string, unknown>;

export interface NotionDatabasePropertyMap {
  title?: string;
  modality?: string;
  instrument?: string;
  events?: string;
  qcStatus?: string;
  qcRetainedPct?: string;
  gateCount?: string;
  primaryPopulation?: string;
  primaryPctParent?: string;
  date?: string;
  flowcytoVersion?: string;
}

export interface NotionPlotAttachment {
  filename: string;
  caption?: string;
  pngBytes?: Uint8Array;
  externalUrl?: string;
}

export interface NotionPublishOptions {
  token: string;
  parentPageId?: string;
  databaseId?: string;
  appendToPageId?: string;
  propertyMap?: NotionDatabasePropertyMap;
  plots?: readonly NotionPlotAttachment[];
  apiBaseUrl?: string;
  allowCustomOriginForTesting?: boolean;
  fetchImpl?: typeof fetch;
}

export interface NotionPublishResult {
  pageId: string;
  url?: string;
  targetType: 'parent_page' | 'database' | 'append_page';
  blocksSent: number;
  chunksSent: number;
  uploadedImages: number;
  warnings: string[];
}

const NOTION_VERSION = '2022-06-28';
const MAX_RICH_TEXT_CHARS = 1950;
const MAX_TABLE_ROWS = 95;

function redactToken(text: string, token: string): string {
  let out = text;
  if (token && token.length >= 4) {
    out = out.split(token).join('[REDACTED]');
    const encTok = encodeURIComponent(token);
    if (encTok.length >= 4 && encTok !== token) {
      out = out.split(encTok).join('[REDACTED]');
    }
  }
  out = out.replace(/Bearer\s+[^\s"'`,;)}\]]+/gi, 'Bearer [REDACTED]');
  out = out.replace(/(?:ntn_|secret_|sk-ant-|sk-|AIza)[A-Za-z0-9_-]{8,}/g, '[REDACTED]');
  return out;
}

function chunkText(input: string, maxLen = MAX_RICH_TEXT_CHARS): string[] {
  if (input.length <= maxLen) return [input];
  const out: string[] = [];
  for (let i = 0; i < input.length; i += maxLen) {
    out.push(input.slice(i, i + maxLen));
  }
  return out;
}

function richText(
  content: string,
  options?: { bold?: boolean; italic?: boolean; code?: boolean; linkUrl?: string },
): NotionRichTextSegment[] {
  const safe = content.length > 0 ? content : '—';
  const annotations =
    options?.bold || options?.italic || options?.code
      ? {
          ...(options.bold ? { bold: true } : {}),
          ...(options.italic ? { italic: true } : {}),
          ...(options.code ? { code: true } : {}),
        }
      : undefined;
  return chunkText(safe, MAX_RICH_TEXT_CHARS).map((part) => ({
    type: 'text',
    text: {
      content: part,
      ...(options?.linkUrl ? { link: { url: options.linkUrl } } : {}),
    },
    ...(annotations ? { annotations } : {}),
  }));
}

function headingBlock(level: 2 | 3, text: string): NotionBlock {
  const key = level === 2 ? 'heading_2' : 'heading_3';
  return {
    object: 'block',
    type: key,
    [key]: { rich_text: richText(text) },
  };
}

function paragraphBlock(text: string, options?: { bold?: boolean; code?: boolean }): NotionBlock {
  return {
    object: 'block',
    type: 'paragraph',
    paragraph: { rich_text: richText(text, options) },
  };
}

function bulletBlock(text: string): NotionBlock {
  return {
    object: 'block',
    type: 'bulleted_list_item',
    bulleted_list_item: { rich_text: richText(text) },
  };
}

function tableBlocks(headers: string[], rows: string[][]): NotionBlock[] {
  const width = headers.length;
  const maxDataRows = Math.max(1, MAX_TABLE_ROWS - 1);
  const slices: string[][][] = [];
  if (rows.length === 0) {
    slices.push([]);
  } else {
    for (let i = 0; i < rows.length; i += maxDataRows) {
      slices.push(rows.slice(i, i + maxDataRows));
    }
  }
  return slices.map((chunk) => ({
    object: 'block',
    type: 'table',
    table: {
      table_width: width,
      has_column_header: true,
      has_row_header: false,
      children: [headers, ...chunk].map((row) => ({
        object: 'block',
        type: 'table_row',
        table_row: {
          cells: Array.from({ length: width }, (_, idx) => richText(String(row[idx] ?? '—'))),
        },
      })),
    },
  }));
}

function formatNum(value: number | null | undefined, digits = 1): string {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : '—';
}

function primaryPopulation(stats: readonly PopulationStats[]): PopulationStats | undefined {
  const gated = stats.filter((s) => s.gateId !== 'root');
  if (gated.length === 0) return stats[0];
  return [...gated].sort((a, b) => b.count - a.count)[0];
}

function pickSummaryChannels(stats: readonly PopulationStats[]): string[] {
  const first = stats[0];
  if (!first) return [];
  const entries = Object.values(first.channels);
  const nonScatter = entries.filter((ch) => !/^(FSC|SSC|Time|Event_length)/i.test(ch.channel));
  const picked = (nonScatter.length > 0 ? nonScatter : entries).slice(0, 3);
  return picked.map((ch) => ch.channel);
}

function buildHierarchyLines(gates: readonly GateNode[], stats: readonly PopulationStats[]): string[] {
  const byId = new Map(stats.map((s) => [s.gateId, s]));
  const lines: string[] = [];
  const rootStat = byId.get('root');
  if (rootStat) {
    lines.push(`- **All Events** — ${rootStat.count.toLocaleString()} events (100.0%)`);
  }
  function walk(parentId: string | null, depth: number) {
    const children = gates.filter((g) => (g.parentId ?? null) === parentId);
    for (const gate of children) {
      const st = byId.get(gate.id);
      const countStr = st ? st.count.toLocaleString() : '0';
      const pctParent = st ? `${formatNum(st.pctParent, 1)}% parent` : '—';
      const pctTotal = st ? `${formatNum(st.pctTotal, 1)}% total` : '—';
      const indent = '  '.repeat(depth + 1);
      lines.push(`${indent}- **${gate.name}** (\`${gate.type}\`) — ${countStr} (${pctParent} · ${pctTotal})`);
      walk(gate.id, depth + 1);
    }
  }
  walk(null, 0);
  return lines;
}

/** Validate a 32-character Notion page/database UUID (with or without hyphens). */
export function validateNotionId(rawId: string): string {
  const trimmed = rawId.trim();
  if (!trimmed || /[/\\?#\s]/.test(trimmed) || trimmed.includes('..')) {
    throw new Error('Invalid Notion ID: must be a 32-character hex UUID without paths or queries');
  }
  const clean = trimmed.replace(/-/g, '');
  if (!/^[0-9a-fA-F]{32}$/.test(clean)) {
    throw new Error(`Invalid Notion ID "${trimmed}": expected 32 hexadecimal characters`);
  }
  const isAlreadyHyphenated = trimmed.includes('-');
  if (
    isAlreadyHyphenated &&
    !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(trimmed)
  ) {
    throw new Error(`Invalid Notion UUID hyphenation: "${trimmed}"`);
  }
  const lower = clean.toLowerCase();
  return `${lower.slice(0, 8)}-${lower.slice(8, 12)}-${lower.slice(12, 16)}-${lower.slice(16, 20)}-${lower.slice(20)}`;
}

/** Build a shareable Notion `/embed` URL for live interactive FlowCyto plot embeds. */
export function buildNotionEmbedUrl(
  baseUrl: string,
  params: {
    fixture?: string;
    sample?: number;
    gate?: string;
    x?: string;
    y?: string;
    theme?: 'light' | 'dark';
    exclude?: boolean;
  } = {},
): string {
  const url = new URL(baseUrl);
  url.searchParams.set('embed', 'notion');
  if (params.fixture) url.searchParams.set('fixture', params.fixture);
  if (params.sample !== undefined && Number.isFinite(params.sample)) {
    url.searchParams.set('sample', String(Math.max(0, Math.floor(params.sample))));
  }
  if (params.gate) url.searchParams.set('gate', params.gate);
  if (params.x) url.searchParams.set('x', params.x);
  if (params.y) url.searchParams.set('y', params.y);
  if (params.theme) url.searchParams.set('theme', params.theme);
  if (params.exclude) url.searchParams.set('exclude', '1');
  return url.toString();
}

function escapeMdCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/** Export a clean, Notion-pasteable Markdown Electronic Lab Notebook report. */
export function exportNotionMarkdown(input: NotionReportInput): string {
  const dateIso = (input.createdAt ?? new Date().toISOString()).slice(0, 10);
  const qcStatus = input.qc ? (input.qc.passed ? 'PASS' : 'WARN') : 'N/A';
  const qcPct = input.qc ? `${formatNum(input.qc.goodEventFraction * 100, 1)}%` : '—';
  const correction = input.correctionSummary ?? 'Raw acquisition';
  const lines: string[] = [
    `# ${input.title}`,
    '',
    `> 🧪 **FlowCyto Cytometry Report** · **${input.sampleName}** (${input.modality}) · ${input.eventCount.toLocaleString()} events · QC **${qcStatus}** (${qcPct}) · ${correction} · ${input.gates.length} gates`,
    '',
  ];

  if (input.notes) {
    lines.push(input.notes, '');
  }

  lines.push(
    '## Experiment Overview',
    '',
    '| Field | Value |',
    '| :--- | :--- |',
    `| Sample | ${escapeMdCell(input.sampleName)} |`,
    `| Modality | ${escapeMdCell(input.modality)} |`,
    `| Instrument | ${escapeMdCell(input.instrument ?? 'Standard Cytometer')} |`,
    `| Total Events | ${input.eventCount.toLocaleString()} |`,
    `| QC Status | ${qcStatus} (${qcPct} retained) |`,
    `| Correction | ${escapeMdCell(correction)} |`,
    `| Gate Count | ${input.gates.length} |`,
    `| Date | ${dateIso} |`,
    '',
  );

  const hierarchy = buildHierarchyLines(input.gates, input.stats);
  if (hierarchy.length > 0) {
    lines.push('## Gating Hierarchy', '', ...hierarchy, '');
  }

  const summaryCols = pickSummaryChannels(input.stats);
  if (input.stats.length > 0) {
    const colHeaders = summaryCols.map((c) => `${escapeMdCell(c)} MFI`);
    lines.push(
      '## Population Statistics',
      '',
      `| Population | Count | % Parent | % Total |${colHeaders.length ? ' ' + colHeaders.join(' | ') + ' |' : ''}`,
      `| :--- | ---: | ---: | ---: |${colHeaders.map(() => ' ---: |').join('')}`,
    );
    for (const row of input.stats) {
      const mfiVals = summaryCols.map((c) => {
        const ch = row.channels[c];
        return ch ? formatNum(ch.mean, 1) : '—';
      });
      lines.push(
        `| ${escapeMdCell(row.gateName)} | ${row.count.toLocaleString()} | ${formatNum(row.pctParent, 1)}% | ${formatNum(row.pctTotal, 1)}% |${mfiVals.length ? ' ' + mfiVals.join(' | ') + ' |' : ''}`,
      );
    }
    lines.push('');
  }

  if (input.fmoChecks && input.fmoChecks.length > 0) {
    lines.push(
      '## FMO Boundary Validation',
      '',
      '| Gate | Channel | FMO Leakage | Limit | Status |',
      '| :--- | :--- | ---: | ---: | :--- |',
    );
    for (const row of input.fmoChecks) {
      lines.push(
        `| ${escapeMdCell(row.gateName ?? row.gateId ?? 'Gate')} | ${escapeMdCell(row.channel)} | ${formatNum(row.fmoLeakagePct, 2)}% | <= ${formatNum(row.maxAllowedPct ?? 1.0, 2)}% | ${row.passed ? 'PASS' : 'WARN'} |`,
      );
    }
    lines.push('');
  }

  if (input.comparison && input.comparison.topShifts.length > 0) {
    lines.push(
      '## Cohort Comparison',
      '',
      `Baseline (${input.comparison.baselineNames.map(escapeMdCell).join(', ')}) vs Treatment (${input.comparison.treatmentNames.map(escapeMdCell).join(', ')})`,
      '',
      '| Population | Baseline Mean % | Treatment Mean % | Δ (% Parent) | log2 FC | p-value | q-value |',
      '| :--- | ---: | ---: | ---: | ---: | ---: | ---: |',
    );
    for (const sh of input.comparison.topShifts) {
      const sign = sh.deltaPctParent >= 0 ? '+' : '';
      lines.push(
        `| ${escapeMdCell(sh.gateName)} | ${formatNum(sh.baselineMeanPct, 2)}% | ${formatNum(sh.treatmentMeanPct, 2)}% | ${sign}${formatNum(sh.deltaPctParent, 2)}% | ${sh.log2FoldChange === null ? '—' : formatNum(sh.log2FoldChange, 2)} | ${sh.pValue === null ? '—' : sh.pValue.toExponential(2)} | ${sh.qValue === null || sh.qValue === undefined ? '—' : sh.qValue.toExponential(2)} |`,
      );
    }
    lines.push('');
  }

  if (input.diagnostics && input.diagnostics.issues.length > 0) {
    lines.push(
      `## Panel Diagnostics (${input.diagnostics.status.toUpperCase()} · ${input.diagnostics.score}/100)`,
      '',
      ...input.diagnostics.issues.map(
        (iss) =>
          `- **${iss.severity.toUpperCase()}** (${iss.category}${iss.channel ? ` · ${iss.channel}` : ''}): ${iss.message} — *${iss.recommendation}*`,
      ),
      '',
    );
  }

  if (input.cliCommand || input.embedUrl) {
    lines.push('## Reproducibility & Interactive Embed', '');
    if (input.embedUrl) {
      lines.push(`- **Interactive FlowCyto Embed**: ${input.embedUrl}`, '');
    }
    if (input.cliCommand) {
      lines.push('```bash', input.cliCommand, '```', '');
    }
  }

  if (input.workspace && input.workspace.provenance.length > 0) {
    const recent = input.workspace.provenance.slice(-8);
    lines.push(
      '<details>',
      `<summary>Workspace Provenance (${input.workspace.name} · ${input.workspace.provenance.length} audit steps)</summary>`,
      '',
      ...recent.map((p: ProvenanceEntry) => `- \`${p.timestamp}\` [${p.actor}] **${p.tool}**: ${p.summary}`),
      '',
      '</details>',
      '',
    );
  }

  return lines.join('\n');
}

/** Build validated Notion API blocks (with <=1950-char text segments and <=95-row tables). */
export function buildNotionBlockTree(
  input: NotionReportInput,
  uploadedFileIds?: Array<{ fileUploadId?: string; externalUrl?: string; caption?: string }>,
): NotionBlock[] {
  const qcStatus = input.qc ? (input.qc.passed ? 'PASS' : 'WARN') : 'N/A';
  const qcPct = input.qc ? `${formatNum(input.qc.goodEventFraction * 100, 1)}%` : '—';
  const correction = input.correctionSummary ?? 'Raw acquisition';
  const summaryCallout = `${input.sampleName} (${input.modality}) · ${input.eventCount.toLocaleString()} events · QC ${qcStatus} (${qcPct}) · ${correction} · ${input.gates.length} gates`;

  const blocks: NotionBlock[] = [
    {
      object: 'block',
      type: 'callout',
      callout: {
        icon: { type: 'emoji', emoji: '🧪' },
        color: 'gray_background',
        rich_text: richText(summaryCallout),
      },
    },
  ];

  if (input.notes) {
    blocks.push(paragraphBlock(input.notes));
  }

  blocks.push(
    headingBlock(2, 'Experiment Overview'),
    ...tableBlocks(
      ['Field', 'Value'],
      [
        ['Sample', input.sampleName],
        ['Modality', input.modality],
        ['Instrument', input.instrument ?? 'Standard Cytometer'],
        ['Total Events', input.eventCount.toLocaleString()],
        ['QC Status', `${qcStatus} (${qcPct} retained)`],
        ['Correction', correction],
        ['Gates', String(input.gates.length)],
        ['Report Date', (input.createdAt ?? new Date().toISOString()).slice(0, 10)],
      ],
    ),
  );

  if (uploadedFileIds && uploadedFileIds.length > 0) {
    blocks.push(headingBlock(2, 'Gating Figures'));
    for (const img of uploadedFileIds) {
      if (img.fileUploadId) {
        blocks.push({
          object: 'block',
          type: 'image',
          image: {
            type: 'file_upload',
            file_upload: { id: img.fileUploadId },
            ...(img.caption ? { caption: richText(img.caption) } : {}),
          },
        });
      } else if (img.externalUrl && img.externalUrl.startsWith('https://')) {
        blocks.push({
          object: 'block',
          type: 'image',
          image: {
            type: 'external',
            external: { url: img.externalUrl },
            ...(img.caption ? { caption: richText(img.caption) } : {}),
          },
        });
      }
    }
  }

  const hierarchy = buildHierarchyLines(input.gates, input.stats);
  if (hierarchy.length > 0) {
    blocks.push(headingBlock(2, 'Gating Hierarchy'));
    for (const line of hierarchy.slice(0, 40)) {
      blocks.push(bulletBlock(line.replace(/^\s*-\s*/, '').replace(/\*\*/g, '').replace(/`/g, '')));
    }
  }

  if (input.stats.length > 0) {
    const summaryCols = pickSummaryChannels(input.stats);
    blocks.push(
      headingBlock(2, 'Population Statistics'),
      ...tableBlocks(
        ['Population', 'Count', '% Parent', '% Total', ...summaryCols.map((c) => `${c} MFI`)],
        input.stats.map((row) => [
          row.gateName,
          row.count.toLocaleString(),
          `${formatNum(row.pctParent, 1)}%`,
          `${formatNum(row.pctTotal, 1)}%`,
          ...summaryCols.map((c) => {
            const ch = row.channels[c];
            return ch ? formatNum(ch.mean, 1) : '—';
          }),
        ]),
      ),
    );
  }

  if (input.fmoChecks && input.fmoChecks.length > 0) {
    blocks.push(
      headingBlock(2, 'FMO Boundary Validation'),
      ...tableBlocks(
        ['Gate', 'Channel', 'Leakage %', 'Status'],
        input.fmoChecks.map((r) => [
          r.gateName ?? r.gateId ?? 'Gate',
          r.channel,
          `${formatNum(r.fmoLeakagePct, 2)}%`,
          r.passed ? 'PASS' : 'WARN',
        ]),
      ),
    );
  }

  if (input.comparison && input.comparison.topShifts.length > 0) {
    blocks.push(
      headingBlock(2, 'Cohort Comparison'),
      paragraphBlock(
        `Baseline (${input.comparison.baselineNames.join(', ')}) vs Treatment (${input.comparison.treatmentNames.join(', ')})`,
      ),
      ...tableBlocks(
        ['Population', 'Baseline %', 'Treatment %', 'Δ (% Parent)', 'log2 FC', 'p-value', 'q-value'],
        input.comparison.topShifts.map((sh) => [
          sh.gateName,
          `${formatNum(sh.baselineMeanPct, 2)}%`,
          `${formatNum(sh.treatmentMeanPct, 2)}%`,
          `${sh.deltaPctParent >= 0 ? '+' : ''}${formatNum(sh.deltaPctParent, 2)}%`,
          sh.log2FoldChange === null ? '—' : formatNum(sh.log2FoldChange, 2),
          sh.pValue === null ? '—' : sh.pValue.toExponential(2),
          sh.qValue === null || sh.qValue === undefined ? '—' : sh.qValue.toExponential(2),
        ]),
      ),
    );
  }

  if (input.diagnostics && input.diagnostics.issues.length > 0) {
    blocks.push(headingBlock(2, `Panel Diagnostics (${input.diagnostics.score}/100)`));
    for (const iss of input.diagnostics.issues.slice(0, 15)) {
      blocks.push(
        bulletBlock(
          `[${iss.severity.toUpperCase()}] ${iss.channel ? `${iss.channel}: ` : ''}${iss.message} (${iss.recommendation})`,
        ),
      );
    }
  }

  if (input.embedUrl) {
    blocks.push(headingBlock(3, 'Interactive Plot Embed'), {
      object: 'block',
      type: 'bookmark',
      bookmark: { url: input.embedUrl },
    });
  }

  if (input.cliCommand) {
    blocks.push(headingBlock(3, 'Reproducibility Command'), {
      object: 'block',
      type: 'code',
      code: {
        language: 'bash',
        rich_text: richText(input.cliCommand),
      },
    });
  }

  if (input.workspace && input.workspace.provenance.length > 0) {
    const provChildren = input.workspace.provenance
      .slice(-10)
      .map((p) => bulletBlock(`${p.timestamp} [${p.actor}] ${p.tool}: ${p.summary}`));
    blocks.push({
      object: 'block',
      type: 'toggle',
      toggle: {
        rich_text: richText(`Workspace Provenance (${input.workspace.name})`),
        children: provChildren,
      },
    });
  }

  return blocks;
}

/** Partition Notion blocks cleanly into chunks under the 100-block API ceiling. */
export function chunkNotionBlocks(blocks: readonly NotionBlock[], maxPerRequest = 95): NotionBlock[][] {
  const limit = Math.max(1, Math.min(100, Math.floor(maxPerRequest)));
  const chunks: NotionBlock[][] = [];
  for (let i = 0; i < blocks.length; i += limit) {
    chunks.push(blocks.slice(i, i + limit));
  }
  return chunks;
}

/** Build typed Notion Database properties matching common Notion ELN columns. */
export function buildNotionDatabaseProperties(
  input: NotionReportInput,
  propertyMap: NotionDatabasePropertyMap = {},
): Record<string, unknown> {
  const top = primaryPopulation(input.stats);
  const dateIso = (input.createdAt ?? new Date().toISOString()).slice(0, 10);
  const props: Record<string, unknown> = {
    [propertyMap.title ?? 'Name']: {
      title: richText(input.title),
    },
    [propertyMap.modality ?? 'Modality']: {
      select: { name: input.modality },
    },
    [propertyMap.events ?? 'Events']: {
      number: input.eventCount,
    },
    [propertyMap.gateCount ?? 'Gate Count']: {
      number: input.gates.length,
    },
    [propertyMap.date ?? 'Date']: {
      date: { start: dateIso },
    },
    [propertyMap.flowcytoVersion ?? 'FlowCyto Version']: {
      rich_text: richText(input.flowcytoVersion ?? '0.1.5'),
    },
  };

  if (input.instrument) {
    props[propertyMap.instrument ?? 'Instrument'] = {
      rich_text: richText(input.instrument),
    };
  }
  if (input.qc) {
    props[propertyMap.qcStatus ?? 'QC Status'] = {
      select: { name: input.qc.passed ? 'PASS' : 'WARN' },
    };
    props[propertyMap.qcRetainedPct ?? 'QC Retained %'] = {
      number: Number((input.qc.goodEventFraction * 100).toFixed(2)),
    };
  }
  if (top && top.gateId !== 'root') {
    props[propertyMap.primaryPopulation ?? 'Primary Population'] = {
      rich_text: richText(top.gateName),
    };
    if (top.pctParent !== null && Number.isFinite(top.pctParent)) {
      props[propertyMap.primaryPctParent ?? 'Primary % Parent'] = {
        number: Number(top.pctParent.toFixed(2)),
      };
    }
  }
  return props;
}

/** Construct a Notion `/v1/pages` JSON request payload for a Parent Page or Database target. */
export function buildNotionPagePayload(
  input: NotionReportInput,
  options: {
    parentPageId?: string;
    databaseId?: string;
    propertyMap?: NotionDatabasePropertyMap;
    uploadedImages?: Array<{ fileUploadId?: string; externalUrl?: string; caption?: string }>;
  },
): { payload: Record<string, unknown>; remainingChunks: NotionBlock[][]; totalBlocks: number } {
  const hasPage = typeof options.parentPageId === 'string' && options.parentPageId.trim().length > 0;
  const hasDb = typeof options.databaseId === 'string' && options.databaseId.trim().length > 0;
  if (hasPage === hasDb) {
    throw new Error('Specify exactly one of parentPageId or databaseId when creating a Notion page');
  }

  const allBlocks = buildNotionBlockTree(input, options.uploadedImages);
  const chunks = chunkNotionBlocks(allBlocks, 95);
  const firstChunk = chunks[0] ?? [];
  const remainingChunks = chunks.slice(1);

  if (hasDb) {
    const dbId = validateNotionId(options.databaseId!);
    return {
      payload: {
        parent: { type: 'database_id', database_id: dbId },
        properties: buildNotionDatabaseProperties(input, options.propertyMap),
        children: firstChunk,
      },
      remainingChunks,
      totalBlocks: allBlocks.length,
    };
  }

  const pageId = validateNotionId(options.parentPageId!);
  return {
    payload: {
      parent: { type: 'page_id', page_id: pageId },
      properties: {
        title: {
          title: richText(input.title),
        },
      },
      children: firstChunk,
    },
    remainingChunks,
    totalBlocks: allBlocks.length,
  };
}

function assertSafeNotionApiBase(
  apiBaseUrl?: string,
  allowCustomOriginForTesting?: boolean,
): string {
  const base = (apiBaseUrl ?? 'https://api.notion.com').replace(/\/+$/, '');
  const parsed = new URL(base);
  if (!allowCustomOriginForTesting && parsed.origin !== 'https://api.notion.com') {
    throw new Error(`Refusing untrusted Notion API origin "${parsed.origin}"`);
  }
  return base;
}

/** Upload a PNG byte buffer using Notion's two-step File Upload API (`/v1/file_uploads`). */
export async function uploadPngToNotion(options: {
  token: string;
  filename: string;
  pngBytes: Uint8Array;
  apiBaseUrl?: string;
  allowCustomOriginForTesting?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<{ fileUploadId: string }> {
  const token = options.token.trim();
  if (!token) throw new Error('Notion integration token is required');
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('Global fetch() is unavailable in this runtime');
  }
  const base = assertSafeNotionApiBase(options.apiBaseUrl, options.allowCustomOriginForTesting);
  const safeName = options.filename.replace(/[^a-zA-Z0-9._-]/g, '_') || 'flowcyto-plot.png';

  const createRes = await fetchFn(`${base}/v1/file_uploads`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Notion-Version': NOTION_VERSION,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      mode: 'single_part',
      filename: safeName,
      content_type: 'image/png',
    }),
  });
  if (!createRes.ok) {
    const errText = redactToken(await createRes.text().catch(() => ''), token);
    throw new Error(`Notion file upload create failed (${createRes.status}): ${errText.slice(0, 240)}`);
  }
  const created = (await createRes.json()) as { id?: string };
  if (!created.id) {
    throw new Error('Notion file upload response omitted upload id');
  }

  const form = new FormData();
  const copy = new Uint8Array(options.pngBytes.byteLength);
  copy.set(options.pngBytes);
  form.append('file', new Blob([copy.buffer], { type: 'image/png' }), safeName);

  const sendRes = await fetchFn(`${base}/v1/file_uploads/${encodeURIComponent(created.id)}/send`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Notion-Version': NOTION_VERSION,
    },
    body: form,
  });
  if (!sendRes.ok) {
    const errText = redactToken(await sendRes.text().catch(() => ''), token);
    throw new Error(`Notion file upload send failed (${sendRes.status}): ${errText.slice(0, 240)}`);
  }

  return { fileUploadId: created.id };
}

/** Publish or append a cytometry analysis report (plus optional PNG plots) to Notion. */
export async function publishReportToNotion(
  input: NotionReportInput,
  options: NotionPublishOptions,
): Promise<NotionPublishResult> {
  const token = options.token.trim();
  if (!token) {
    throw new Error('Notion integration token is missing (set NOTION_TOKEN or FLOWCYTO_NOTION_TOKEN)');
  }
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('Global fetch() is unavailable in this runtime');
  }
  const base = assertSafeNotionApiBase(options.apiBaseUrl, options.allowCustomOriginForTesting);

  const targets = [options.parentPageId, options.databaseId, options.appendToPageId].filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  );
  if (targets.length !== 1) {
    throw new Error('Specify exactly one target: parentPageId, databaseId, or appendToPageId');
  }

  const warnings: string[] = [];
  const uploadedImages: Array<{ fileUploadId?: string; externalUrl?: string; caption?: string }> = [];
  if (options.plots) {
    for (const plot of options.plots.slice(0, 6)) {
      if (plot.pngBytes && plot.pngBytes.byteLength > 0) {
        try {
          const uploaded = await uploadPngToNotion({
            token,
            filename: plot.filename,
            pngBytes: plot.pngBytes,
            apiBaseUrl: base,
            fetchImpl: fetchFn,
          });
          uploadedImages.push({ fileUploadId: uploaded.fileUploadId, caption: plot.caption });
        } catch (err) {
          warnings.push(
            `Skipped image upload for ${plot.filename}: ${redactToken(err instanceof Error ? err.message : String(err), token)}`,
          );
        }
      } else if (plot.externalUrl && plot.externalUrl.startsWith('https://')) {
        uploadedImages.push({ externalUrl: plot.externalUrl, caption: plot.caption });
      }
    }
  }

  const jsonHeaders = {
    Authorization: `Bearer ${token}`,
    'Notion-Version': NOTION_VERSION,
    'Content-Type': 'application/json',
  };

  let pageId: string;
  let url: string | undefined;
  let targetType: NotionPublishResult['targetType'];
  let remainingChunks: NotionBlock[][] = [];
  let totalBlocks = 0;

  if (options.appendToPageId) {
    targetType = 'append_page';
    pageId = validateNotionId(options.appendToPageId);
    const allBlocks = [
      headingBlock(2, input.title),
      ...buildNotionBlockTree(input, uploadedImages),
    ];
    totalBlocks = allBlocks.length;
    remainingChunks = chunkNotionBlocks(allBlocks, 95);
  } else {
    targetType = options.databaseId ? 'database' : 'parent_page';
    const built = buildNotionPagePayload(input, {
      parentPageId: options.parentPageId,
      databaseId: options.databaseId,
      propertyMap: options.propertyMap,
      uploadedImages,
    });
    totalBlocks = built.totalBlocks;
    remainingChunks = built.remainingChunks;

    const pageRes = await fetchFn(`${base}/v1/pages`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(built.payload),
    });
    if (!pageRes.ok) {
      const errText = redactToken(await pageRes.text().catch(() => ''), token);
      throw new Error(`Notion create page failed (${pageRes.status}): ${errText.slice(0, 280)}`);
    }
    const created = (await pageRes.json()) as { id?: string; url?: string };
    if (!created.id) {
      throw new Error('Notion API returned page response without an id');
    }
    pageId = created.id;
    url = created.url;
  }

  let chunksSent = options.appendToPageId ? 0 : 1;
  for (const chunk of remainingChunks) {
    const appendRes = await fetchFn(
      `${base}/v1/blocks/${encodeURIComponent(validateNotionId(pageId))}/children`,
      {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({ children: chunk }),
      },
    );
    if (!appendRes.ok) {
      const errText = redactToken(await appendRes.text().catch(() => ''), token);
      throw new Error(`Notion append blocks failed (${appendRes.status}): ${errText.slice(0, 280)}`);
    }
    chunksSent++;
  }

  return {
    pageId,
    url,
    targetType,
    blocksSent: totalBlocks,
    chunksSent,
    uploadedImages: uploadedImages.length,
    warnings,
  };
}
