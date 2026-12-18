import { buildCompensationMatrix } from '../compensation.js';
import type {
  CompensationMatrix,
  FlowCytoWorkspace,
  GateNode,
  SpilloverMatrixData,
} from '../types.js';
import { parseGatingMl } from './gatingml.js';
import { parseWsp } from './wsp.js';
import { isXitBytes, parseXit } from './xit.js';
import { escapeXml, findChildren, findDescendants, getAttr, parseXml } from './xml.js';

export type MatrixFormat = 'csv' | 'tsv' | 'mtx' | 'flowjo-xml' | 'cytobank-csv' | 'omiq-csv';

/**
 * Parse a compensation / spillover matrix from CSV, TSV, FlowJo `.mtx`, FlowJo XML,
 * Cytobank CSV, or OMIQ CSV text.
 */
export function parseCompensationMatrixText(
  content: string,
  format?: MatrixFormat,
): SpilloverMatrixData {
  const trimmed = content.trim();
  const detected: MatrixFormat =
    format ??
    (trimmed.startsWith('<')
      ? 'flowjo-xml'
      : trimmed.includes('<') && trimmed.includes('>') && !trimmed.includes(',')
        ? 'mtx'
        : content.includes('\t')
          ? 'tsv'
          : 'csv');

  if (detected === 'flowjo-xml') {
    const doc = parseXml(trimmed);
    const matNodes =
      doc.localName === 'spilloverMatrix'
        ? [doc]
        : findDescendants(doc, 'spilloverMatrix');
    if (matNodes.length === 0) {
      throw new Error('No <spilloverMatrix> element found in FlowJo XML');
    }
    const rows = findChildren(matNodes[0], 'spillover');
    if (rows.length === 0) {
      throw new Error('Invalid FlowJo XML compensation matrix: no <spillover> rows found');
    }
    const channels = rows.map((r) => getAttr(r, 'parameter') ?? '');
    const idx = new Map(channels.map((c, i) => [c, i]));
    const n = channels.length;
    const matrix: number[][] = Array.from({ length: n }, (_, r) =>
      Array.from({ length: n }, (_, c) => (r === c ? 1 : 0)),
    );
    rows.forEach((row, r) => {
      for (const coeff of findChildren(row, 'coefficient')) {
        const p = getAttr(coeff, 'parameter') ?? '';
        const v = Number.parseFloat(getAttr(coeff, 'value') ?? '0');
        const c = idx.get(p);
        if (c !== undefined && Number.isFinite(v)) matrix[r][c] = v;
      }
    });
    return { channels, matrix, sourceKeyword: 'imported' };
  }

  // Preserve leading/trailing tabs (critical for labeled TSV with an empty top-left corner cell `\tFITC-A\tPE-A`).
  // Also preserve a `#`-prefixed CSV/TSV header line (used by FlowKit / R exports like `# FITC-A,PE-A,...`)
  // when stripping `#` yields channel labels matching the numeric matrix rows below.
  const allNonEmpty = content
    .split(/\r?\n/)
    .map((l) => l.replace(/\r$/, ''))
    .filter((l) => l.trim().length > 0);
  const rawLines: string[] = [];
  for (let i = 0; i < allNonEmpty.length; i++) {
    const line = allNonEmpty[i];
    if (line.trim().startsWith('#')) {
      if (rawLines.length === 0) {
        const stripped = line.replace(/^\s*#+\s*/, '');
        const sepHint = detected === 'tsv' ? '\t' : ',';
        const cells = stripped
          .split(sepHint)
          .map((c) => c.trim())
          .filter((c) => c.length > 0);
        const nonNumericHeader =
          cells.length >= 2 && cells.some((c) => !Number.isFinite(Number.parseFloat(c)));
        if (nonNumericHeader) {
          rawLines.push(stripped);
        }
      }
      continue;
    }
    rawLines.push(line);
  }

  if (rawLines.length === 0) {
    throw new Error('Empty compensation matrix input');
  }

  // FlowJo legacy `.mtx` format:
  // Line 1: matrix name
  // Line 2: <delimiter> (e.g. "<>" or tab)
  // Line 3: channel names separated by delimiter
  // Lines 4..: numeric rows
  if (detected === 'mtx' || (rawLines.length >= 4 && /^<.*>$/.test(rawLines[1].trim()))) {
    const lines = rawLines.map((l) => l.trim());
    if (lines.length < 4) {
      throw new Error(
        `Invalid .mtx compensation matrix: expected at least 4 lines (name, delimiter, channels, rows), got ${lines.length}`,
      );
    }
    const delim = lines[1].replace(/^</, '').replace(/>$/, '') || '\t';
    const channels = lines[2]
      .split(delim)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const n = channels.length;
    if (n === 0) {
      throw new Error('Invalid .mtx compensation matrix: empty channel header');
    }
    const matrix: number[][] = [];
    for (let r = 0; r < n; r++) {
      const rowStr = lines[3 + r] ?? '';
      const vals = rowStr
        .split(delim)
        .map((s) => Number.parseFloat(s.trim()))
        .filter((v) => Number.isFinite(v));
      if (vals.length < n) {
        throw new Error(`Invalid .mtx row ${r}: expected ${n} numbers, got ${vals.length}`);
      }
      matrix.push(vals.slice(0, n));
    }
    return { channels, matrix, sourceKeyword: 'imported' };
  }

  // CSV / TSV / Cytobank CSV / OMIQ CSV
  if (rawLines.length < 2) {
    throw new Error('Invalid compensation matrix: expected header and at least one data row');
  }
  const sep = detected === 'tsv' ? '\t' : ',';
  const splitLine = (line: string): string[] =>
    line
      .split(sep)
      .map((c) => c.trim().replace(/^"(.*)"$/, '$1'));

  const header = splitLine(rawLines[0]);
  // Check if first column is row labels (e.g., Cytobank / OMIQ / labeled CSV / R write.table)
  const firstRow = splitLine(rawLines[1] ?? '');
  const hasRowLabels =
    header[0] === '' ||
    /^(channel|fluorophore|detector|parameter|name|spillover)/i.test(header[0]) ||
    !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?%?$/i.test((firstRow[0] ?? '').trim());

  let channels: string[];
  if (hasRowLabels) {
    if (header.length === firstRow.length) {
      // Standard corner-labeled header: ["", "FITC-A", "PE-A"] or ["Channel", "FITC-A", "PE-A"]
      channels = header.slice(1);
    } else if (header.length === firstRow.length - 1) {
      // R write.table / FlowJo CSV style: N headers, N+1 body columns (row label + N numbers)
      channels = header;
    } else {
      channels = header[0] === '' ? header.slice(1) : header;
    }
  } else {
    channels = header;
  }

  const n = channels.length;
  if (n === 0) {
    throw new Error('Empty compensation matrix header');
  }
  const dataRowCount = rawLines.length - 1;
  if (dataRowCount < n) {
    throw new Error(
      `Invalid compensation matrix: header specifies ${n} channels, but only ${dataRowCount} data rows found`,
    );
  }

  const matrix: number[][] = [];
  for (let r = 0; r < n; r++) {
    const cells = splitLine(rawLines[1 + r] ?? '');
    const numCells = hasRowLabels ? cells.slice(1) : cells;
    if (numCells.length < n) {
      throw new Error(`Compensation matrix row ${r} has ${numCells.length} entries, expected ${n}`);
    }
    const row = numCells.slice(0, n).map((s) => {
      const isPct = s.endsWith('%');
      const v = Number.parseFloat(isPct ? s.slice(0, -1) : s);
      if (!Number.isFinite(v)) return 0;
      return isPct ? v / 100 : v;
    });
    matrix.push(row);
  }

  // Detect percentage-scaled matrices (e.g., Cytobank exports 100 on diagonal instead of 1.0)
  const diagAvg = matrix.reduce((acc, row, i) => acc + (row[i] ?? 0), 0) / n;
  if (diagAvg > 50 && diagAvg <= 105) {
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        matrix[r][c] = Number((matrix[r][c] / 100).toFixed(6));
      }
    }
  }

  return { channels, matrix, sourceKeyword: 'imported' };
}

/**
 * Serialize a spillover matrix to CSV, TSV, FlowJo `.mtx`, FlowJo XML, Cytobank CSV, or OMIQ CSV.
 */
export function writeCompensationMatrixText(
  spill: SpilloverMatrixData,
  format: MatrixFormat = 'csv',
  name = 'FlowCyto_Compensation',
): string {
  const n = spill.channels.length;
  if (format === 'flowjo-xml') {
    const rows = spill.channels.map((ch, r) => {
      const coeffs = spill.channels
        .map(
          (det, c) =>
            `    <transforms:coefficient data-type:parameter="${escapeXml(det)}" transforms:value="${spill.matrix[r][c]}"/>`,
        )
        .join('\n');
      return `  <transforms:spillover data-type:parameter="${escapeXml(ch)}">\n${coeffs}\n  </transforms:spillover>`;
    });
    return `<?xml version="1.0" encoding="UTF-8"?>
<transforms:spilloverMatrix xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations" xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes" name="${escapeXml(name)}" id="comp_export">
${rows.join('\n')}
</transforms:spilloverMatrix>
`;
  }

  if (format === 'mtx') {
    const header = [name, '<\t>', spill.channels.join('\t')];
    const body = spill.matrix.map((row) => row.map((v) => v.toFixed(6)).join('\t'));
    return [...header, ...body].join('\n') + '\n';
  }

  const sep = format === 'tsv' ? '\t' : ',';
  const scale = format === 'cytobank-csv' ? 100 : 1;
  const header = ['Channel', ...spill.channels].join(sep);
  const rows = spill.channels.map((ch, r) => {
    const vals = spill.matrix[r].map((v) => (v * scale).toFixed(scale === 100 ? 3 : 6));
    return [ch, ...vals].join(sep);
  });
  return [header, ...rows].join('\n') + '\n';
}

export type MigrationSourceType = 'wsp' | 'xit' | 'gatingml' | 'matrix' | 'cytobank' | 'omiq' | 'fcs-express';

export interface MigrationReport {
  sourceType: MigrationSourceType;
  workspace: FlowCytoWorkspace;
  importedGates: number;
  importedMatrices: number;
  importedSamples: number;
  warnings: string[];
  /** Per-sample gate hierarchies preserved from multi-sample FlowJo `.wsp` files */
  sampleGates?: Record<string, GateNode[]>;
}

/**
 * Migration Wizard: unify FlowJo `.wsp`, Gating-ML 2.0, FCS Express XML, Cytobank,
 * and OMIQ compensation/gating artifacts into a canonical `.flowcyto.json` FlowCytoWorkspace.
 */
export function migrateWorkspace(options: {
  sourceType?: MigrationSourceType;
  fileName?: string;
  content: string;
  contentBytes?: Uint8Array;
  workspaceName?: string;
}): MigrationReport {
  const { content, contentBytes, fileName = 'imported', workspaceName } = options;
  const trimmed = content.trim();
  const warnings: string[] = [];

  let sourceType: MigrationSourceType = options.sourceType ?? 'wsp';
  if (!options.sourceType) {
    const lower = fileName.toLowerCase();
    if (lower.endsWith('.xit') || lower.endsWith('.xitm') || lower.endsWith('.xitc') || (contentBytes && isXitBytes(contentBytes))) {
      sourceType = 'xit';
    } else if (lower.endsWith('.wsp') || trimmed.includes('<Workspace')) {
      sourceType = 'wsp';
    } else if (trimmed.includes('Gating-ML')) {
      sourceType = 'gatingml';
    } else if (lower.includes('cytobank')) {
      sourceType = 'cytobank';
    } else if (lower.includes('omiq')) {
      sourceType = 'omiq';
    } else if (lower.endsWith('.fey') || trimmed.includes('<FCSExpress')) {
      sourceType = 'fcs-express';
    } else {
      sourceType = 'matrix';
    }
  }

  const now = new Date().toISOString();
  const workspace: FlowCytoWorkspace = {
    schemaVersion: '1.0.0',
    id: `ws_${Date.now().toString(36)}`,
    name: workspaceName ?? `Migrated from ${fileName}`,
    createdAt: now,
    updatedAt: now,
    description: `Migrated from ${sourceType} (${fileName})`,
    groups: [
      { id: 'all_samples', name: 'All Samples', color: '#3b82f6' },
    ],
    samples: [],
    gates: [],
    compensationMatrices: [],
    unmixingModels: [],
    layouts: [],
    transforms: {},
    provenance: [
      {
        timestamp: now,
        tool: 'migrate',
        actor: 'user',
        summary: `Migrated ${sourceType} artifact "${fileName}" into FlowCyto workspace`,
      },
    ],
  };

  const MAX_FINITE_CONDITION_NUMBER = 1e15;
  const toCompEntry = (id: string, name: string, spill: SpilloverMatrixData): CompensationMatrix => {
    try {
      const built = buildCompensationMatrix(spill, id, name);
      return {
        ...built,
        conditionNumber: Number.isFinite(built.conditionNumber)
          ? built.conditionNumber
          : MAX_FINITE_CONDITION_NUMBER,
      };
    } catch (err) {
      warnings.push(
        `Compensation matrix "${name}" could not be inverted (${err instanceof Error ? err.message : String(err)}).`,
      );
      return {
        id,
        name,
        channels: [...spill.channels],
        spillover: spill.matrix.map((r) => [...r]),
        inverse: spill.matrix.map((r, ri) => r.map((_, ci) => (ri === ci ? 1 : 0))),
        conditionNumber: MAX_FINITE_CONDITION_NUMBER,
      };
    }
  };

  let sampleGates: Record<string, GateNode[]> | undefined;

  if (sourceType === 'xit') {
    if (!contentBytes || contentBytes.length === 0) {
      throw new Error(`CytExpert "${fileName}" requires binary bytes (pass contentBytes).`);
    }
    const xit = parseXit(contentBytes, fileName);
    workspace.gates = xit.gates;
    workspace.transforms = xit.transforms;
    if (xit.cytometer?.model) {
      workspace.description = `Migrated from Beckman Coulter CytExpert (${xit.cytometer.model}, ${fileName})`;
    }
    if (xit.warnings.length > 0) warnings.push(...xit.warnings);
    for (const s of xit.samples) {
      workspace.samples.push({
        id: s.uid,
        name: s.name,
        filePath: s.fileName,
        groupId: workspace.groups[0]?.id ?? 'all_samples',
        modality: 'conventional',
      });
    }
    for (const m of xit.spilloverMatrices) {
      workspace.compensationMatrices.push(toCompEntry(m.id, m.name, m.spillover));
    }
  } else if (sourceType === 'wsp') {
    const wsp = parseWsp(trimmed);
    workspace.gates = wsp.gates;
    workspace.transforms = wsp.transforms;
    if (wsp.groups && wsp.groups.length > 0) {
      workspace.groups = wsp.groups;
    }
    if (wsp.warnings && wsp.warnings.length > 0) {
      warnings.push(...wsp.warnings);
    }

    const perSampleMap: Record<string, GateNode[]> = {};
    const primarySig = JSON.stringify(wsp.gates);
    let overrideSamples = 0;

    for (const s of wsp.samples) {
      workspace.samples.push({
        id: s.sampleId,
        name: s.name,
        filePath: s.uri,
        groupId: s.groupId ?? workspace.groups[0]?.id ?? 'all_samples',
        modality: 'conventional',
        ...(s.spilloverMatrixId ? { compensationId: s.spilloverMatrixId } : {}),
      });
      if (s.gates.length > 0) {
        perSampleMap[s.sampleId] = s.gates;
        if (JSON.stringify(s.gates) !== primarySig) {
          overrideSamples++;
        }
      }
    }
    if (Object.keys(perSampleMap).length > 0) {
      sampleGates = perSampleMap;
    }
    if (overrideSamples > 0) {
      warnings.push(
        `${overrideSamples} sample(s) contain sample-specific gate overrides differing from the primary workspace hierarchy; preserved in MigrationReport.sampleGates.`,
      );
    }
    for (const m of wsp.spilloverMatrices) {
      workspace.compensationMatrices.push(toCompEntry(m.id, m.name, m.spillover));
    }
  } else if (sourceType === 'gatingml' || sourceType === 'fcs-express') {
    if (trimmed.includes('Gating-ML') || trimmed.includes('PolygonGate') || trimmed.includes('RectangleGate')) {
      const gml = parseGatingMl(trimmed);
      workspace.gates = gml.gates;
      workspace.transforms = gml.transforms;
    } else {
      // Basic FCS Express XML gate extraction fallback
      const doc = parseXml(trimmed);
      const gates: GateNode[] = [];
      for (const rect of findDescendants(doc, 'RectangleGate')) {
        const id = getAttr(rect, 'id') ?? `fcsx_${gates.length + 1}`;
        gates.push({
          id,
          name: getAttr(rect, 'name') ?? id,
          parentId: null,
          type: 'rectangle',
          xChannel: getAttr(rect, 'xChannel') ?? 'FSC-A',
          yChannel: getAttr(rect, 'yChannel') ?? 'SSC-A',
          xMin: Number.parseFloat(getAttr(rect, 'xMin') ?? '0'),
          xMax: Number.parseFloat(getAttr(rect, 'xMax') ?? '1'),
          yMin: Number.parseFloat(getAttr(rect, 'yMin') ?? '0'),
          yMax: Number.parseFloat(getAttr(rect, 'yMax') ?? '1'),
        });
      }
      workspace.gates = gates;
      if (gates.length === 0) {
        warnings.push('No standard Gating-ML or FCS Express gate nodes detected in XML input.');
      }
    }
  } else {
    const fmt: MatrixFormat =
      sourceType === 'cytobank'
        ? 'cytobank-csv'
        : sourceType === 'omiq'
          ? 'omiq-csv'
          : undefined!;
    const spill = parseCompensationMatrixText(trimmed, fmt);
    workspace.compensationMatrices.push(
      toCompEntry('migrated_comp_1', `${fileName} Matrix`, spill),
    );
  }

  return {
    sourceType,
    workspace,
    importedGates: workspace.gates.length,
    importedMatrices: workspace.compensationMatrices.length,
    importedSamples: workspace.samples.length,
    warnings,
    ...(sampleGates ? { sampleGates } : {}),
  };
}
