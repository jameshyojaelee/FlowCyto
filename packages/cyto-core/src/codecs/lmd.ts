import type { FcsDataset } from '../types.js';
import { detectModality, parseFcs, writeMultiDatasetFcs, type WriteFcsOptions } from './fcs.js';

export interface LmdArchive {
  /** All datasets contained in the Beckman Coulter .lmd file (ordered as stored) */
  datasets: FcsDataset[];
  /** Primary listmode dataset (typically the highest-version / 32-bit float dataset, e.g. FCS 3.0+) */
  primary: FcsDataset;
  /** Index of primary dataset in `datasets` */
  primaryIndex: number;
}

const LMD_STRUCTURAL_KW_RE =
  /^(?:\$BEGIN.*|\$END.*|\$NEXTDATA|\$PAR|\$TOT|\$BYTEORD|\$DATATYPE|\$MODE|\$P\d+.*|\$SPILLOVER|\$SPILL|SPILL|\$COMP|\$DFC\d+TO\d+|\$TIMESTEP)$/i;

function getKwCI(keywords: Record<string, string>, name: string): string | undefined {
  if (Object.prototype.hasOwnProperty.call(keywords, name)) return keywords[name];
  const upper = name.toUpperCase();
  for (const [k, v] of Object.entries(keywords)) {
    if (k.toUpperCase() === upper) return v;
  }
  return undefined;
}

/**
 * Parse a Beckman Coulter `.lmd` file (multi-dataset FCS chained via `$NEXTDATA`,
 * commonly storing an FCS 2.0 compatibility dataset followed by an FCS 3.0/3.1 high-resolution dataset).
 */
export function parseLmd(input: Uint8Array | ArrayBuffer): LmdArchive {
  const first = parseFcs(input);
  const extras = first.extraDatasets ? [...first.extraDatasets] : [];
  const cleanFirst: FcsDataset = { ...first };
  delete cleanFirst.extraDatasets;

  const datasets = [cleanFirst, ...extras];

  // Prefer FCS 3.x float dataset over FCS 2.0 integer (standard Beckman Coulter LMD convention);
  // break ties by dataType (F > D > other), then largest eventCount, then latest dataset.
  const rankDataset = (ds: FcsDataset): [number, number, number] => [
    ds.version.startsWith('FCS3') ? 1 : 0,
    ds.dataType === 'F' ? 2 : ds.dataType === 'D' ? 1 : 0,
    ds.eventCount,
  ];
  let primaryIndex = 0;
  let bestRank = rankDataset(datasets[0]);
  for (let i = 1; i < datasets.length; i++) {
    const r = rankDataset(datasets[i]);
    if (
      r[0] > bestRank[0] ||
      (r[0] === bestRank[0] && r[1] > bestRank[1]) ||
      (r[0] === bestRank[0] && r[1] === bestRank[1] && r[2] >= bestRank[2])
    ) {
      primaryIndex = i;
      bestRank = r;
    }
  }

  // Beckman Coulter multi-dataset .lmd files store acquisition/sample metadata ($FIL, $CYT, $SMNO,
  // $DATE, $BTIM, $ETIM, $SRC, $INST, $OP, @SAMPLEID1, @SAMPLEID2, etc.) only in datasets[0] (FCS 2.0).
  // Merge missing non-structural metadata keywords into the primary dataset so sampleName & modality survive.
  if (primaryIndex !== 0 && datasets.length > 1) {
    const primary = datasets[primaryIndex];
    const headerDs = datasets[0];
    const mergedKeywords: Record<string, string> = {};
    const existingNonEmptyUpper = new Set<string>();

    for (const [k, v] of Object.entries(primary.keywords)) {
      Object.defineProperty(mergedKeywords, k, {
        value: v,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      if (v.trim().length > 0) {
        existingNonEmptyUpper.add(k.toUpperCase());
      }
    }

    let mergedAny = false;
    for (const [k, v] of Object.entries(headerDs.keywords)) {
      if (LMD_STRUCTURAL_KW_RE.test(k)) continue;
      if (!v || v.trim().length === 0) continue;
      const upper = k.toUpperCase();
      if (existingNonEmptyUpper.has(upper)) continue;
      Object.defineProperty(mergedKeywords, k, {
        value: v,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      existingNonEmptyUpper.add(upper);
      mergedAny = true;
    }

    if (mergedAny) {
      const sampleName =
        getKwCI(mergedKeywords, '$FIL')?.trim() ||
        getKwCI(mergedKeywords, '$SMNO')?.trim() ||
        primary.sampleName;
      const modality = detectModality(mergedKeywords, primary.channels);
      datasets[primaryIndex] = {
        ...primary,
        keywords: mergedKeywords,
        sampleName,
        modality,
      };
    }
  }

  return {
    datasets,
    primary: datasets[primaryIndex],
    primaryIndex,
  };
}

/**
 * Serialize one or more datasets into a Beckman Coulter `.lmd` multi-dataset file.
 * If only a single dataset is provided and `includeFcs20Header` is true, creates a classic
 * 2-dataset LMD (FCS 2.0 integer preview + FCS 3.0 float listmode dataset).
 */
export function writeLmd(
  datasets: readonly FcsDataset[],
  options: WriteFcsOptions & { includeFcs20Header?: boolean } = {},
): Uint8Array {
  if (datasets.length === 0) {
    throw new Error('writeLmd requires at least one dataset');
  }
  if (datasets.length === 1 && options.includeFcs20Header) {
    const ds = datasets[0];
    const n = ds.eventCount;
    const compatChannels = ds.channels.map((ch) => {
      const srcRange = Number.isFinite(ch.range) && ch.range > 0 ? ch.range : 65536;
      const targetRange = Math.min(65536, Math.max(2, Math.round(srcRange)));
      return {
        ...ch,
        bits: 16,
        dataType: 'I' as const,
        range: targetRange,
        gain: 1,
        amplification: [0, 0] as [number, number],
      };
    });
    const compatColumns = ds.columns.map((col, idx) => {
      const ch = ds.channels[idx];
      const srcRange = Number.isFinite(ch.range) && ch.range > 0 ? ch.range : 65536;
      const targetRange = compatChannels[idx].range;
      const maxVal = targetRange - 1;
      const scale = srcRange > targetRange ? maxVal / srcRange : 1;
      const out = new Float32Array(n);
      for (let e = 0; e < n; e++) {
        const v = col[e];
        if (!Number.isFinite(v) || v <= 0) {
          out[e] = 0;
        } else {
          const scaled = v * scale;
          out[e] = scaled >= maxVal ? maxVal : Math.round(scaled);
        }
      }
      return out;
    });
    const fcs20Compat: FcsDataset = {
      ...ds,
      version: 'FCS2.0',
      dataType: 'I',
      channels: compatChannels,
      columns: compatColumns,
      keywords: { ...ds.keywords, $SYS: 'FlowCyto LMD FCS2.0 Compat' },
    };
    const fcs30Main: FcsDataset = {
      ...ds,
      version: 'FCS3.0',
      dataType: 'F',
      channels: ds.channels.map((ch) => ({
        ...ch,
        amplification: [0, 0] as [number, number],
      })),
    };
    return writeMultiDatasetFcs([fcs20Compat, fcs30Main], {
      byteOrder: options.byteOrder ?? 'LE',
      delimiter: options.delimiter,
    });
  }
  return writeMultiDatasetFcs(datasets, options);
}
