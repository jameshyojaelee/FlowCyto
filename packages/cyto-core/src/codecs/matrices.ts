import {
  buildCompensationMatrix,
  buildSpectralUnmixingModel,
  isAutofluorescenceName,
} from '../compensation.js';
import type {
  CompensationMatrix,
  FlowCytoWorkspace,
  GateNode,
  SpectralUnmixingModel,
  SpilloverMatrixData,
  TransformSpec,
} from '../types.js';
import { parseGatingMl, parseSpectrumMatrixNode } from './gatingml.js';
import { parseFlowJoV9CompensationMatrixNode, parseWsp } from './wsp.js';
import { isXitBytes, parseXit } from './xit.js';
import { escapeXml, findChildren, findDescendants, getAttr, parseXml } from './xml.js';

export type MatrixFormat = 'csv' | 'tsv' | 'mtx' | 'flowjo-xml' | 'cytobank-csv' | 'omiq-csv';

const MATRIX_COMP_PREFIX_RE = /^(?:FJComp-|Comp-|Comp_|Unmixed-)/i;

function normalizeChannelKey(name: string): string {
  return name.trim().replace(MATRIX_COMP_PREFIX_RE, '').toLowerCase();
}

function splitDelimitedLine(line: string, sep: string): string[] {
  if (sep === ' ') {
    // Space-delimited (e.g. R write.table) respecting double quotes
    const out: string[] = [];
    let i = 0;
    const len = line.length;
    while (i < len) {
      while (i < len && /\s/.test(line[i])) i++;
      if (i >= len) break;
      if (line[i] === '"') {
        i++;
        let field = '';
        while (i < len) {
          if (line[i] === '"' && line[i + 1] === '"') {
            field += '"';
            i += 2;
          } else if (line[i] === '"') {
            i++;
            break;
          } else {
            field += line[i++];
          }
        }
        out.push(field.trim());
      } else {
        const start = i;
        while (i < len && !/\s/.test(line[i])) i++;
        out.push(line.slice(start, i).trim());
      }
    }
    return out;
  }

  // RFC 4180 quote-aware splitting for ',', ';', '\t'
  const out: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"' && field.trim().length === 0) {
      inQuotes = true;
      field = '';
    } else if (ch === sep) {
      out.push(field.trim());
      field = '';
    } else {
      field += ch;
    }
  }
  out.push(field.trim());
  return out;
}

function hasOutsideQuote(s: string, ch: string): boolean {
  let inQ = false;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '"') inQ = !inQ;
    else if (!inQ && s[i] === ch) return true;
  }
  return false;
}

const STRICT_MATRIX_NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const EURO_DECIMAL_COMMA_RE = /^[+-]?\d+,\d+(?:[eE][+-]?\d+)?$/;

function parseStrictMatrixCell(
  raw: string,
  allowDecimalComma: boolean,
): { value: number; isPct: boolean } | null {
  let t = raw.trim();
  const isPct = t.endsWith('%');
  if (isPct) t = t.slice(0, -1).trim();
  if (allowDecimalComma && EURO_DECIMAL_COMMA_RE.test(t)) {
    t = t.replace(',', '.');
  }
  if (!STRICT_MATRIX_NUM_RE.test(t)) return null;
  const v = Number(t);
  if (!Number.isFinite(v)) return null;
  return { value: isPct ? v / 100 : v, isPct };
}

function detectDelimiter(lines: readonly string[], format?: MatrixFormat): string {
  if (format === 'tsv') return '\t';
  const sampleLines = lines.slice(0, Math.min(5, lines.length));
  const first = sampleLines[0] ?? '';
  const second = sampleLines[1] ?? '';

  // Prefer a delimiter that produces consistent >= 2 column counts across sampled lines
  // (handles TSV with unquoted commas in headers AND European semicolon CSV with decimal commas).
  if (sampleLines.length >= 2) {
    for (const candidate of ['\t', ';', ','] as const) {
      if (!hasOutsideQuote(first, candidate)) continue;
      const hdrCols = splitDelimitedLine(first, candidate).length;
      if (hdrCols < 2) continue;
      const consistent = sampleLines.slice(1).every((line) => {
        const cols = splitDelimitedLine(line, candidate).length;
        return cols === hdrCols || cols === hdrCols + 1;
      });
      if (consistent) return candidate;
    }
  }

  const sample = sampleLines.join('\n');
  if (!format && sample.includes('\t') && !sample.includes(',')) return '\t';
  if (hasOutsideQuote(first, '\t') && hasOutsideQuote(second, '\t')) return '\t';
  if (hasOutsideQuote(first, ';') && hasOutsideQuote(second, ';')) return ';';
  if (hasOutsideQuote(first, ',') || hasOutsideQuote(second, ',')) return ',';
  if (hasOutsideQuote(first, '\t') || hasOutsideQuote(second, '\t')) return '\t';
  if (hasOutsideQuote(first, ';') || hasOutsideQuote(second, ';')) return ';';
  if (/\s+/.test(first.trim()) && splitDelimitedLine(first, ' ').length >= 2) return ' ';
  return ',';
}

function quoteCsvCell(cell: string, sep: string): string {
  if (cell.includes(sep) || cell.includes('"') || cell.includes('\n') || cell.includes('\r')) {
    return `"${cell.replaceAll('"', '""')}"`;
  }
  return cell;
}

function formatMatrixNumber(v: number): string {
  if (!Number.isFinite(v)) return '0';
  if (Object.is(v, -0)) return '0';
  return String(v);
}

/**
 * Parse a compensation / spillover matrix from CSV, TSV, FlowJo `.mtx`, FlowJo v10/v9 XML,
 * Gating-ML 2.0 `<spectrumMatrix>`, Cytobank CSV, or OMIQ CSV text.
 */
export function parseCompensationMatrixText(
  content: string,
  format?: MatrixFormat,
): SpilloverMatrixData {
  const trimmed = content.trim();
  const isXmlContent = trimmed.startsWith('<');
  const detected: MatrixFormat =
    format ??
    (isXmlContent
      ? 'flowjo-xml'
      : trimmed.includes('<') && trimmed.includes('>') && !trimmed.includes(',')
        ? 'mtx'
        : content.includes('\t')
          ? 'tsv'
          : 'csv');

  // Support FlowJo v10 XML `.mtx`, FlowJo XML `<spilloverMatrix>`, Gating-ML 2.0 `<spectrumMatrix>`, and FlowJo v9 `<CompensationMatrix>`
  if (detected === 'flowjo-xml' || (detected === 'mtx' && isXmlContent)) {
    const doc = parseXml(trimmed);
    const rootLower = doc.localName.toLowerCase();
    if (rootLower === 'bdfacs') {
      throw new Error('BD FACSDiva XML (<bdfacs>) is not a compensation matrix file');
    }
    if (rootLower === 'winlist') {
      throw new Error('WinList XML (<WinList>) is not a compensation matrix file');
    }

    const spillNodes =
      rootLower === 'spillovermatrix'
        ? [doc]
        : findDescendants(doc, 'spilloverMatrix');
    if (spillNodes.length > 0) {
      const parsed = parseSpectrumMatrixNode(spillNodes[0]);
      if (parsed?.spectralModel) {
        const m = parsed.spectralModel;
        throw new Error(
          `Rectangular ${m.endmembers.length}x${m.detectors.length} spectral matrix cannot be parsed as a square compensation matrix; use parseSpectralMatrixText() instead.`,
        );
      }
      if (parsed?.spillover) return parsed.spillover;
      throw new Error('Invalid FlowJo XML compensation matrix: no <spillover> rows found');
    }

    const spectrumNodes =
      rootLower === 'spectrummatrix'
        ? [doc]
        : findDescendants(doc, 'spectrumMatrix');
    if (spectrumNodes.length > 0) {
      const parsed = parseSpectrumMatrixNode(spectrumNodes[0]);
      if (parsed?.spectralModel) {
        const m = parsed.spectralModel;
        throw new Error(
          `Rectangular ${m.endmembers.length}x${m.detectors.length} spectral matrix cannot be parsed as a square compensation matrix; use parseSpectralMatrixText() instead.`,
        );
      }
      if (parsed?.spillover) return parsed.spillover;
    }

    const v9Nodes =
      rootLower === 'compensationmatrix'
        ? [doc]
        : findDescendants(doc, 'CompensationMatrix');
    if (v9Nodes.length > 0) {
      const parsed = parseFlowJoV9CompensationMatrixNode(v9Nodes[0]);
      if (parsed) return parsed.spillover;
    }

    throw new Error(
      `No <spilloverMatrix>, <spectrumMatrix>, or <CompensationMatrix> element found in XML (root: <${doc.localName}>)`,
    );
  }

  // Normalize CRLF, LF, and classic Mac CR-only (\r) line endings (used by RGLab/flowCore legacy .mtx).
  // Preserve leading/trailing tabs (critical for labeled TSV with an empty top-left corner cell `\tFITC-A\tPE-A`).
  // Also preserve a `#`-prefixed CSV/TSV header line (used by FlowKit / R exports like `# FITC-A,PE-A,...`).
  const allNonEmpty = content
    .split(/\r\n|\r|\n/)
    .filter((l) => l.trim().length > 0);
  const rawLines: string[] = [];
  for (let i = 0; i < allNonEmpty.length; i++) {
    const line = allNonEmpty[i];
    if (line.trim().startsWith('#')) {
      if (rawLines.length === 0) {
        const stripped = line.replace(/^\s*#+\s*/, '');
        const sepHint = detected === 'tsv' ? '\t' : stripped.includes(';') && !stripped.includes(',') ? ';' : ',';
        const cells = splitDelimitedLine(stripped, sepHint).filter((c) => c.length > 0);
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
  // Line 2: <delimiter> (e.g. "<>" or "<\t>")
  // Line 3: channel names separated by delimiter
  // Lines 4..: numeric rows
  if (detected === 'mtx' || (rawLines.length >= 4 && /^<.*>$/.test(rawLines[1].trim()))) {
    const lines = rawLines.map((l) => l.trim());
    if (lines.length < 4) {
      throw new Error(
        `Invalid .mtx compensation matrix: expected at least 4 lines (name, delimiter, channels, rows), got ${lines.length}`,
      );
    }
    const rawDelimMatch = /^<(.*)>$/.exec(rawLines[1].trim());
    const delim = rawDelimMatch && rawDelimMatch[1].length > 0 ? rawDelimMatch[1] : '\t';
    const channels = rawLines[2]
      .split(delim)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const n = channels.length;
    if (n === 0) {
      throw new Error('Invalid .mtx compensation matrix: empty channel header');
    }
    const mtxDataRows = rawLines.length - 3;
    if (mtxDataRows !== n) {
      throw new Error(
        `Rectangular ${mtxDataRows}x${n} .mtx matrix is not a square compensation matrix (expected ${n}x${n}); use parseSpectralMatrixText() for rectangular spectral matrices.`,
      );
    }
    const matrix: number[][] = [];
    for (let r = 0; r < n; r++) {
      const rowStr = rawLines[3 + r] ?? '';
      const vals = rowStr
        .split(delim)
        .map((s) => {
          const t = s.trim();
          const isPct = t.endsWith('%');
          const v = Number.parseFloat(isPct ? t.slice(0, -1) : t);
          return Number.isFinite(v) ? (isPct ? v / 100 : v) : NaN;
        })
        .filter((v) => Number.isFinite(v));
      if (vals.length !== n) {
        throw new Error(`Invalid .mtx row ${r}: expected ${n} numbers, got ${vals.length}`);
      }
      matrix.push(vals);
    }
    const diagAvg = matrix.reduce((acc, row, i) => acc + (row[i] ?? 0), 0) / n;
    if (diagAvg > 50 && diagAvg <= 105) {
      for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) {
          matrix[r][c] = matrix[r][c] / 100;
        }
      }
    }
    return { channels, matrix, sourceKeyword: 'imported' };
  }

  // Skip leading metadata lines (e.g. FCS Express "Compensation Matrix: ...") when line 0 has 1 cell and line 1 has >= 2
  const sep = detectDelimiter(rawLines, format);
  let startIdx = 0;
  while (
    startIdx + 2 < rawLines.length &&
    splitDelimitedLine(rawLines[startIdx], sep).filter(Boolean).length <= 1 &&
    splitDelimitedLine(rawLines[startIdx + 1], sep).length >= 2
  ) {
    startIdx++;
  }
  const tableLines = rawLines.slice(startIdx);

  // CSV / TSV / Space-delimited / Semicolon-delimited / Cytobank CSV / OMIQ CSV
  if (tableLines.length < 2) {
    throw new Error('Invalid compensation matrix: expected header and at least one data row');
  }

  const header = splitDelimitedLine(tableLines[0], sep);
  // Check if first column is row labels (e.g., Cytobank / OMIQ / labeled CSV / R write.table)
  const firstRow = splitDelimitedLine(tableLines[1] ?? '', sep);
  const allowDecimalComma = sep !== ',';
  const firstCellTrimmed = (firstRow[0] ?? '').trim();
  const hasRowLabels =
    header[0] === '' ||
    header.length === firstRow.length - 1 ||
    /^(channel|fluorophore|fluorochrome|marker|endmember|detector|parameter|name|spillover|spectrum|matrix|wavelength|nm|band|filter|bin|sensor|laser|label|row|id)/i.test(
      header[0].trim(),
    ) ||
    parseStrictMatrixCell(firstCellTrimmed, allowDecimalComma) === null;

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
  const dataRowCount = tableLines.length - 1;
  if (dataRowCount !== n) {
    throw new Error(
      `Rectangular ${dataRowCount}x${n} spectral/delimited matrix is not a square compensation matrix (header specifies ${n} columns, found ${dataRowCount} data rows); use parseSpectralMatrixText() for rectangular spectral unmixing matrices.`,
    );
  }

  const parsedRows: Array<{ label: string; values: number[] }> = [];
  for (let r = 0; r < n; r++) {
    const cells = splitDelimitedLine(tableLines[1 + r] ?? '', sep);
    const rowLabel = hasRowLabels ? (cells[0] ?? '').trim() : '';
    const numCells = hasRowLabels ? cells.slice(1) : cells;
    if (numCells.length !== n) {
      throw new Error(
        `Compensation matrix row ${r} has ${numCells.length} entries, expected ${n} (rectangular matrices require parseSpectralMatrixText())`,
      );
    }
    const row = numCells.map((s, cIdx) => {
      const t = s.trim();
      if (t === '' || t === '-') {
        // Common blank/'-' placeholder in exported tables
        return r === cIdx ? 1 : 0;
      }
      const parsedCell = parseStrictMatrixCell(t, allowDecimalComma);
      if (!parsedCell) {
        throw new Error(`Invalid non-numeric compensation matrix entry "${s}" at row ${r}, col ${cIdx}`);
      }
      return parsedCell.value;
    });
    parsedRows.push({ label: rowLabel, values: row });
  }

  // Reject square N x N spectral matrices that contain an Autofluorescence row or column
  // so migrateWorkspace routes them to unmixingModels instead of broken square compensation.
  if (
    channels.some((ch) => isAutofluorescenceName(ch)) ||
    (hasRowLabels && parsedRows.some((p) => isAutofluorescenceName(p.label)))
  ) {
    throw new Error(
      `Square ${n}x${n} spectral matrix containing Autofluorescence cannot be parsed as a conventional compensation matrix; use parseSpectralMatrixText() instead.`,
    );
  }

  // Align rows by row label when row headers are present so reordered rows NEVER corrupt the matrix!
  let matrix: number[][] = parsedRows.map((p) => p.values);
  if (hasRowLabels) {
    const exactCol = new Map<string, number>();
    const lowerCol = new Map<string, number>();
    const normCol = new Map<string, number>();
    channels.forEach((ch, idx) => {
      exactCol.set(ch.trim(), idx);
      lowerCol.set(ch.trim().toLowerCase(), idx);
      normCol.set(normalizeChannelKey(ch), idx);
    });
    const mappedIndices: number[] = [];
    const seenTargets = new Set<number>();
    let allMapped = true;
    for (const pr of parsedRows) {
      const target =
        exactCol.get(pr.label) ??
        lowerCol.get(pr.label.toLowerCase()) ??
        normCol.get(normalizeChannelKey(pr.label));
      if (target === undefined || seenTargets.has(target)) {
        allMapped = false;
        break;
      }
      seenTargets.add(target);
      mappedIndices.push(target);
    }
    if (allMapped && mappedIndices.length === n) {
      const aligned: number[][] = Array.from({ length: n });
      for (let r = 0; r < n; r++) {
        aligned[mappedIndices[r]] = parsedRows[r].values;
      }
      matrix = aligned;
    }
  }

  // Detect percentage-scaled matrices (e.g., Cytobank exports 100 on diagonal instead of 1.0)
  // Preserve full Float64 precision (no toFixed(6) truncation!)
  const diagAvg = matrix.reduce((acc, row, i) => acc + (row[i] ?? 0), 0) / n;
  if (diagAvg > 50 && diagAvg <= 105) {
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        matrix[r][c] = matrix[r][c] / 100;
      }
    }
  }

  return { channels, matrix, sourceKeyword: 'imported' };
}

/**
 * Parse a rectangular (or square) spectral unmixing signature matrix from CSV, TSV,
 * FlowJo XML `<spilloverMatrix>`, or ISAC Gating-ML 2.0 `<spectrumMatrix>`.
 *
 * Automatically accepts either orientation for delimited tables:
 * - `N` fluorophore/endmember rows × `M` detector columns (e.g. BD FACSDiscover S8 `7 × 78`)
 * - `M` detector rows × `N` fluorophore/endmember columns (e.g. `78 × 7`)
 *
 * Detects Autofluorescence/AF/Unstained endmembers and returns a validated
 * `SpectralUnmixingModel` with `signatures` in `[detectors.length][endmembers.length]` shape.
 */
export function parseSpectralMatrixText(
  content: string,
  format?: MatrixFormat,
  options?: { id?: string; name?: string; method?: 'ols' | 'wls' | 'nnls' },
): SpectralUnmixingModel {
  const trimmed = content.trim();
  if (!trimmed) {
    throw new Error('Empty spectral matrix input');
  }

  const defaultId = options?.id ?? 'imported_spectral';
  const defaultName = options?.name ?? 'Imported Spectral Matrix';

  if (trimmed.startsWith('<')) {
    const doc = parseXml(trimmed);
    const rootLower = doc.localName.toLowerCase();
    const matrixNodes =
      rootLower === 'spillovermatrix' || rootLower === 'spectrummatrix'
        ? [doc]
        : [
            ...findDescendants(doc, 'spilloverMatrix'),
            ...findDescendants(doc, 'spectrumMatrix'),
          ];
    for (const node of matrixNodes) {
      const parsed = parseSpectrumMatrixNode(node);
      if (parsed?.spectralModel) {
        return {
          ...parsed.spectralModel,
          ...(options?.id ? { id: options.id } : {}),
          ...(options?.name ? { name: options.name } : {}),
          ...(options?.method ? { method: options.method } : {}),
        };
      }
      if (parsed?.spillover) {
        const sp = parsed.spillover;
        const n = sp.channels.length;
        const signatures = Array.from({ length: n }, (_, d) =>
          Array.from({ length: n }, (_, f) => sp.matrix[f][d]),
        );
        return buildSpectralUnmixingModel({
          id: options?.id ?? parsed.id,
          name: options?.name ?? parsed.name,
          detectors: sp.channels,
          endmembers: sp.channels,
          signatures,
          method: options?.method ?? 'ols',
        });
      }
    }
    throw new Error(
      `No <spilloverMatrix> or <spectrumMatrix> element found in XML (root: <${doc.localName}>)`,
    );
  }

  const allNonEmpty = content
    .split(/\r\n|\r|\n/)
    .filter((l) => l.trim().length > 0);
  const rawLines: string[] = [];
  for (const line of allNonEmpty) {
    if (line.trim().startsWith('#')) {
      if (rawLines.length === 0) {
        const stripped = line.replace(/^\s*#+\s*/, '');
        const sepHint =
          format === 'tsv' || hasOutsideQuote(stripped, '\t')
            ? '\t'
            : hasOutsideQuote(stripped, ';') && !hasOutsideQuote(stripped, ',')
              ? ';'
              : ',';
        const cells = splitDelimitedLine(stripped, sepHint).filter((c) => c.length > 0);
        if (cells.length >= 2 && cells.some((c) => parseStrictMatrixCell(c, sepHint !== ',') === null)) {
          rawLines.push(stripped);
        }
      }
      continue;
    }
    rawLines.push(line);
  }

  if (rawLines.length < 2) {
    throw new Error('Invalid spectral matrix: expected header and at least one data row');
  }

  const sep = detectDelimiter(rawLines, format);
  let startIdx = 0;
  while (
    startIdx + 2 < rawLines.length &&
    splitDelimitedLine(rawLines[startIdx], sep).filter(Boolean).length <= 1 &&
    splitDelimitedLine(rawLines[startIdx + 1], sep).length >= 2
  ) {
    startIdx++;
  }
  const tableLines = rawLines.slice(startIdx);
  if (tableLines.length < 2) {
    throw new Error('Invalid spectral matrix: expected header and at least one data row');
  }

  const header = splitDelimitedLine(tableLines[0], sep);
  const firstRow = splitDelimitedLine(tableLines[1], sep);
  const allowDecimalComma = sep !== ',';
  const hasRowLabels =
    header[0] === '' ||
    header.length === firstRow.length - 1 ||
    /^(channel|fluorophore|fluorochrome|marker|endmember|detector|parameter|name|spillover|spectrum|matrix|wavelength|nm|band|filter|bin|sensor|laser|label|row|id)/i.test(
      header[0].trim(),
    ) ||
    parseStrictMatrixCell((firstRow[0] ?? '').trim(), allowDecimalComma) === null;

  let colLabels: string[];
  if (hasRowLabels) {
    if (header.length === firstRow.length) {
      colLabels = header.slice(1);
    } else if (header.length === firstRow.length - 1) {
      colLabels = header;
    } else {
      colLabels = header[0] === '' ? header.slice(1) : header;
    }
  } else {
    colLabels = header;
  }

  const nCols = colLabels.length;
  const nRows = tableLines.length - 1;
  if (nCols === 0 || nRows === 0) {
    throw new Error('Invalid spectral matrix: empty dimensions');
  }

  const rowLabels: string[] = [];
  const values: number[][] = [];
  let maxAbsVal = 0;
  let sawPercentSign = false;

  for (let r = 0; r < nRows; r++) {
    const cells = splitDelimitedLine(tableLines[1 + r], sep);
    const label = hasRowLabels ? (cells[0] ?? '').trim() : `Row_${r + 1}`;
    const numCells = hasRowLabels ? cells.slice(1) : cells;
    if (numCells.length !== nCols) {
      throw new Error(
        `Spectral matrix row ${r} ("${label}") has ${numCells.length} entries, expected ${nCols}`,
      );
    }
    rowLabels.push(label || `Row_${r + 1}`);
    const rowVals = numCells.map((s, cIdx) => {
      const t = s.trim();
      if (t === '' || t === '-') return 0;
      const parsedCell = parseStrictMatrixCell(t, allowDecimalComma);
      if (!parsedCell) {
        throw new Error(
          `Invalid non-numeric spectral matrix entry "${s}" at row ${r}, col ${cIdx}`,
        );
      }
      if (parsedCell.isPct) sawPercentSign = true;
      const scaled = parsedCell.value;
      if (Math.abs(scaled) > maxAbsVal) maxAbsVal = Math.abs(scaled);
      return scaled;
    });
    values.push(rowVals);
  }

  // If exported in percentage scale (peaks near 100 instead of 1.0, without '%' suffix), normalize by 100
  if (!sawPercentSign && maxAbsVal > 50 && maxAbsVal <= 105) {
    for (let r = 0; r < nRows; r++) {
      for (let c = 0; c < nCols; c++) {
        values[r][c] /= 100;
      }
    }
  }

  let detectors: string[];
  let endmembers: string[];
  let signatures: number[][];

  if (nCols > nRows) {
    // N endmember rows x M detector columns (e.g. 7 x 78) -> transpose to [M][N]
    detectors = colLabels;
    endmembers = rowLabels;
    signatures = Array.from({ length: nCols }, (_, d) =>
      Array.from({ length: nRows }, (_, f) => values[f][d]),
    );
  } else if (nRows > nCols) {
    // M detector rows x N endmember columns (e.g. 78 x 7) -> already [M][N]
    detectors = rowLabels;
    endmembers = colLabels;
    signatures = values;
  } else {
    // Square N x N spectral matrix: infer orientation from corner header label & AF endmember placement
    const corner = (header[0] ?? '').trim();
    const cornerSaysDetectorRows = /^(?:detector|wavelength|nm|band|filter|bin|sensor|laser)/i.test(
      corner,
    );
    const cornerSaysEndmemberRows = /^(?:endmember|fluorophore|fluorochrome|marker|dye|stain|probe)/i.test(
      corner,
    );
    const colsHaveAf = colLabels.some((lbl) => isAutofluorescenceName(lbl));
    const rowsHaveAf = rowLabels.some((lbl) => isAutofluorescenceName(lbl));
    const rowsAreDetectors =
      (cornerSaysDetectorRows && !rowsHaveAf) ||
      (colsHaveAf && !rowsHaveAf && !cornerSaysEndmemberRows);
    if (rowsAreDetectors) {
      detectors = rowLabels;
      endmembers = colLabels;
      signatures = values;
    } else {
      detectors = colLabels;
      endmembers = rowLabels;
      signatures = Array.from({ length: nCols }, (_, d) =>
        Array.from({ length: nRows }, (_, f) => values[f][d]),
      );
    }
  }

  return buildSpectralUnmixingModel({
    id: defaultId,
    name: defaultName,
    detectors,
    endmembers,
    signatures,
    method: options?.method ?? 'ols',
  });
}

/**
 * Serialize a spillover matrix to CSV, TSV, FlowJo `.mtx`, FlowJo XML, Cytobank CSV, or OMIQ CSV.
 * Preserves full floating-point precision and RFC 4180 quoting for channel names containing delimiters.
 */
export function writeCompensationMatrixText(
  spill: SpilloverMatrixData,
  format: MatrixFormat = 'csv',
  name = 'FlowCyto_Compensation',
): string {
  if (format === 'flowjo-xml') {
    const rows = spill.channels.map((ch, r) => {
      const coeffs = spill.channels
        .map(
          (det, c) =>
            `    <transforms:coefficient data-type:parameter="${escapeXml(det)}" transforms:value="${formatMatrixNumber(spill.matrix[r][c])}"/>`,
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
    const body = spill.matrix.map((row) => row.map((v) => formatMatrixNumber(v)).join('\t'));
    return [...header, ...body].join('\n') + '\n';
  }

  const sep = format === 'tsv' ? '\t' : ',';
  const scale = format === 'cytobank-csv' ? 100 : 1;
  const header = ['Channel', ...spill.channels.map((c) => quoteCsvCell(c, sep))].join(sep);
  const rows = spill.channels.map((ch, r) => {
    const vals = spill.matrix[r].map((v) =>
      formatMatrixNumber(scale === 1 ? v : Number((v * scale).toPrecision(15))),
    );
    return [quoteCsvCell(ch, sep), ...vals].join(sep);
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
    const isXml = trimmed.startsWith('<');
    if (lower.endsWith('.xit') || lower.endsWith('.xitm') || lower.endsWith('.xitc') || (contentBytes && isXitBytes(contentBytes))) {
      sourceType = 'xit';
    } else if (lower.endsWith('.wlx') || (isXml && /<WinList[\s>]/i.test(trimmed))) {
      throw new Error(
        `Unsupported workspace format: WinList XML ("${fileName}") is not a FlowJo/Gating-ML workspace or compensation matrix.`,
      );
    } else if (isXml && /<bdfacs[\s>]/i.test(trimmed)) {
      throw new Error(
        `Unsupported workspace format: BD FACSDiva XML ("${fileName}") is not a FlowJo/Gating-ML workspace or compensation matrix.`,
      );
    } else if (lower.endsWith('.wsp') || trimmed.includes('<Workspace')) {
      sourceType = 'wsp';
    } else if (trimmed.includes('Gating-ML')) {
      sourceType = 'gatingml';
    } else if (lower.endsWith('.fey') || trimmed.includes('<FCSExpress')) {
      sourceType = 'fcs-express';
    } else if (isXml) {
      // XML compensation matrices (e.g. cytobank_spillover.xml, FlowJo .mtx XML) must not be overridden by filename heuristics
      sourceType = 'matrix';
    } else if (lower.endsWith('.tsv') || (content.includes('\t') && !content.includes(','))) {
      sourceType = 'matrix';
    } else if (lower.includes('cytobank')) {
      sourceType = 'cytobank';
    } else if (lower.includes('omiq')) {
      sourceType = 'omiq';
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

    const gateStructuralSignature = (gates: readonly GateNode[]): string => {
      const idToName = new Map(gates.map((g) => [g.id, g.name]));
      return JSON.stringify(
        gates.map((g) => {
          const { id: _id, parentId, ...rest } = g;
          const parentKey = parentId ? (idToName.get(parentId) ?? parentId) : null;
          if (rest.type === 'boolean') {
            return {
              ...rest,
              parentKey,
              refs: rest.refs.map((r) => idToName.get(r) ?? r),
            };
          }
          return { ...rest, parentKey };
        }),
      );
    };

    const perSampleMap: Record<string, GateNode[]> = {};
    const perSampleTransforms: Record<string, Record<string, TransformSpec>> = {};
    const primarySig = gateStructuralSignature(wsp.gates);
    let overrideSamples = 0;

    for (const s of wsp.samples) {
      workspace.samples.push({
        id: s.sampleId,
        name: s.name,
        filePath: s.uri,
        groupId: s.groupId ?? workspace.groups[0]?.id ?? 'all_samples',
        modality:
          s.unmixingModelId || (wsp.unmixingModels && wsp.unmixingModels.length > 0)
            ? 'spectral'
            : 'conventional',
        ...(s.eventCount !== undefined ? { eventCount: s.eventCount } : {}),
        ...(s.spilloverMatrixId ? { compensationId: s.spilloverMatrixId } : {}),
        ...(s.unmixingModelId ? { unmixingId: s.unmixingModelId } : {}),
      });
      if (Object.keys(s.transforms).length > 0) {
        perSampleTransforms[s.sampleId] = { ...s.transforms };
      }
      // Preserve explicit 0-gate controls in perSampleMap so ungated samples don't inherit stained gates
      perSampleMap[s.sampleId] = s.gates;
      if (s.gates.length > 0 && gateStructuralSignature(s.gates) !== primarySig) {
        overrideSamples++;
      }
    }
    if (Object.keys(perSampleMap).length > 0 && wsp.samples.some((s) => s.gates.length > 0)) {
      sampleGates = perSampleMap;
      workspace.sampleGates = perSampleMap;
    }
    if (Object.keys(perSampleTransforms).length > 0) {
      workspace.sampleTransforms = perSampleTransforms;
    }
    if (overrideSamples > 0) {
      warnings.push(
        `${overrideSamples} sample(s) contain sample-specific gate overrides differing from the primary workspace hierarchy; preserved in workspace.sampleGates and MigrationReport.sampleGates.`,
      );
    }
    for (const m of wsp.spilloverMatrices) {
      workspace.compensationMatrices.push(toCompEntry(m.id, m.name, m.spillover));
    }
    if (wsp.unmixingModels && wsp.unmixingModels.length > 0) {
      workspace.unmixingModels.push(...wsp.unmixingModels);
    }
  } else if (sourceType === 'gatingml' || sourceType === 'fcs-express') {
    if (trimmed.includes('Gating-ML') || trimmed.includes('PolygonGate') || trimmed.includes('RectangleGate')) {
      const gml = parseGatingMl(trimmed);
      workspace.gates = gml.gates;
      workspace.transforms = gml.transforms;
      if (gml.spilloverMatrices) {
        for (const m of gml.spilloverMatrices) {
          if (m.spillover) {
            const entry = toCompEntry(m.id, m.name, m.spillover);
            if (m.fluorochromeToDetector) {
              entry.fluorochromeToDetector = { ...m.fluorochromeToDetector };
            }
            workspace.compensationMatrices.push(entry);
          }
        }
      }
      if (gml.unmixingModels && gml.unmixingModels.length > 0) {
        workspace.unmixingModels.push(...gml.unmixingModels);
      }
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
    const isTsvContent =
      fileName.toLowerCase().endsWith('.tsv') || (content.includes('\t') && !content.includes(','));
    const fmt: MatrixFormat | undefined = trimmed.startsWith('<')
      ? undefined
      : isTsvContent
        ? 'tsv'
        : sourceType === 'cytobank'
          ? 'cytobank-csv'
          : sourceType === 'omiq'
            ? 'omiq-csv'
            : undefined;
    try {
      const spill = parseCompensationMatrixText(trimmed, fmt);
      workspace.compensationMatrices.push(
        toCompEntry('migrated_comp_1', `${fileName} Matrix`, spill),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/rectangular|spectral matrix/i.test(msg)) {
        const spectralModel = parseSpectralMatrixText(trimmed, fmt, {
          id: 'migrated_spectral_1',
          name: `${fileName} Spectral Matrix`,
        });
        workspace.unmixingModels.push(spectralModel);
        if (spectralModel.warnings && spectralModel.warnings.length > 0) {
          warnings.push(...spectralModel.warnings);
        }
      } else {
        throw err;
      }
    }
  }

  return {
    sourceType,
    workspace,
    importedGates: workspace.gates.length,
    importedMatrices: workspace.compensationMatrices.length + workspace.unmixingModels.length,
    importedSamples: workspace.samples.length,
    warnings,
    ...(sampleGates ? { sampleGates } : {}),
  };
}
