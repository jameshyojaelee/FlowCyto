import type { GatingTemplatePack } from '@flowcyto/cyto-data';
import { bin1D } from './binning.js';
import { applyCompensation, unmixSpectral } from './compensation.js';
import { sanitizeLegacyGateNode } from './codecs/workspace.js';
import {
  defaultTransformForChannel,
  forwardTransformValue,
  inverseTransformValue,
  transformColumn,
  transformColumnF64,
} from './transforms.js';
import type {
  ChannelMeta,
  CompensationMatrix,
  FcsDataset,
  FmoValidationResult,
  GateNode,
  ProposedGate,
  RangeGateNode,
  SpectralUnmixingModel,
  SpilloverMatrixData,
  TransformSpec,
} from './types.js';

export type CompensationMatrixInput =
  | CompensationMatrix
  | SpilloverMatrixData
  | {
      id: string;
      name?: string;
      spillover?: SpilloverMatrixData;
      spectralModel?: SpectralUnmixingModel;
      fluorochromeToDetector?: Record<string, string>;
    };

export interface EvaluateGateDagOptions {
  transforms?: Record<string, TransformSpec>;
  rootMask?: Uint8Array | null;
  /**
   * Optional custom compensation / spectrum matrices (e.g., from `parseGatingMl().spilloverMatrices`
   * or `workspace.compensationMatrices`) keyed by matrix ID or passed as an array of entries with `id`.
   * Automatically dispatched when a gate or dimension specifies `compensationRef` (or `"FCS"`).
   */
  compensationMatrices?:
    | Record<string, SpilloverMatrixData | CompensationMatrix>
    | ReadonlyArray<CompensationMatrixInput>;
  /**
   * Optional spectral unmixing models (e.g., from `parseGatingMl().unmixingModels` for ISAC §7.6.2
   * rectangular `<transforms:spectrumMatrix>` or `workspace.unmixingModels`) keyed by model ID or passed
   * as an array. Automatically dispatched when a gate or dimension specifies a matching `compensationRef`.
   */
  unmixingModels?:
    | Record<string, SpectralUnmixingModel>
    | ReadonlyArray<SpectralUnmixingModel>;
  /**
   * Optional explicit uncompensated dataset to use for dimensions with `compensationRef === 'uncompensated'`
   * when `dataset` itself is already compensated.
   */
  uncompensatedDataset?: FcsDataset;
  /**
   * When true, reject any 3D+ `ndEllipsoid` covariance matrix that is asymmetric or indefinite
   * (strict ISAC Gating-ML 2.0 §5.3.3(j)). Defaults to false for compatibility with legacy official
   * ISAC (`gates1.xml` `Ellipsoid3D`) and Bioconductor (`gates3.xml` `myEllipsoidGate`) 3D fixtures,
   * while STILL always rejecting non-positive diagonals (`-I`, `diag(1,1,-1)`), singular matrices, and
   * non-positive `distanceSquare`.
   */
  strictEllipsoidCovariance?: boolean;
}

export interface GateEvaluationResult {
  order: string[];
  masks: Map<string, Uint8Array>;
  counts: Map<string, number>;
  /** Optional root mask used during evaluation so downstream stats match root filtering */
  rootMask?: Uint8Array | null;
}

type GateExtraDim = {
  channel: string;
  min?: number;
  max?: number;
  transform?: TransformSpec;
  boundMin?: number;
  boundMax?: number;
  compensationRef?: string;
};

type GateNdEllipsoid = {
  channels: string[];
  mean: number[];
  covariance: number[][];
  distanceSquare: number;
  transforms?: Array<TransformSpec | undefined>;
  compensationRefs?: Array<string | undefined>;
};

type GateExt = GateNode & {
  complement?: boolean;
  halfOpenMax?: boolean;
  compensationRef?: string;
  xCompensationRef?: string;
  yCompensationRef?: string;
  extraDimensions?: GateExtraDim[];
  ndEllipsoid?: GateNdEllipsoid;
  refComplements?: boolean[];
};

type TransformSpecExt = TransformSpec & {
  boundMin?: number;
  boundMax?: number;
};

function getOwn<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  return record && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

export interface SpdCovarianceFactor {
  /** Square roots of diagonal variances (for scale-invariant Mahalanobis evaluation). */
  scale: Float64Array;
  /** Lower-triangular Cholesky factor L of the unit-diagonal correlation matrix R = D^-1/2 C D^-1/2. */
  L: Float64Array[];
}

/**
 * Validate that a d x d covariance matrix is finite, symmetric (within 1e-6 * scale),
 * and strictly positive definite via scale-invariant Cholesky factorization on the
 * unit-diagonal correlation matrix R = D^{-1/2} C D^{-1/2}.
 * Returns `{ factor }` on success or `{ error }` with a descriptive reason on failure.
 */
export function factorizeSpdCovariance(
  mat: readonly (readonly number[])[],
): { factor: SpdCovarianceFactor; error?: undefined } | { factor?: undefined; error: string } {
  const d = mat.length;
  if (d === 0) return { error: 'covariance matrix is empty' };

  const scale = new Float64Array(d);
  for (let i = 0; i < d; i++) {
    const row = mat[i];
    if (!row || row.length !== d) {
      return { error: `covariance matrix row ${i} has length ${row?.length ?? 0}, expected ${d}` };
    }
    for (let j = 0; j < d; j++) {
      if (!Number.isFinite(row[j])) {
        return { error: `covariance matrix has non-finite entry at [${i}, ${j}]` };
      }
    }
    const diag = row[i];
    if (!(diag > 0)) {
      return { error: `covariance matrix diagonal entry [${i}, ${i}] (${diag}) must be > 0` };
    }
    scale[i] = Math.sqrt(diag);
    if (!Number.isFinite(scale[i]) || !(scale[i] > 0)) {
      return { error: `covariance matrix diagonal entry [${i}, ${i}] underflowed/overflowed` };
    }
  }

  // Symmetry check: |C[i][j] - C[j][i]| <= 1e-6 * scale
  for (let i = 0; i < d; i++) {
    for (let j = i + 1; j < d; j++) {
      const cij = mat[i][j];
      const cji = mat[j][i];
      const refScale = Math.max(Math.abs(cij), Math.abs(cji), scale[i] * scale[j]);
      if (Math.abs(cij - cji) > 1e-6 * refScale) {
        return {
          error: `covariance matrix is asymmetric at [${i}, ${j}] (${cij}) vs [${j}, ${i}] (${cji})`,
        };
      }
    }
  }

  // Scale-invariant Cholesky on unit-diagonal correlation matrix R = L L^T
  const L: Float64Array[] = Array.from({ length: d }, () => new Float64Array(d));
  const relTol = 1e-12;
  for (let i = 0; i < d; i++) {
    const Li = L[i];
    for (let j = 0; j <= i; j++) {
      const Lj = L[j];
      let sum = i === j ? 1.0 : (0.5 * (mat[i][j] + mat[j][i])) / (scale[i] * scale[j]);
      if (!Number.isFinite(sum)) {
        return { error: `covariance matrix correlation entry [${i}, ${j}] is non-finite` };
      }
      for (let k = 0; k < j; k++) {
        sum -= Li[k] * Lj[k];
      }
      if (i === j) {
        if (!Number.isFinite(sum) || sum <= relTol) {
          return {
            error: `covariance matrix is not positive definite (Cholesky Schur complement ${sum} <= ${relTol} at row ${i})`,
          };
        }
        Li[j] = Math.sqrt(sum);
      } else {
        Li[j] = sum / Lj[j];
      }
    }
  }

  return { factor: { scale, L } };
}

/**
 * Scale-invariant Gauss-Jordan inversion with row equilibration for legacy invertible non-SPD
 * 3D+ Gating-ML covariance matrices (e.g. ISAC `gates1.xml` `Ellipsoid3D`, Bioconductor `gates3.xml`
 * `myEllipsoidGate`). Rejects non-positive diagonals and singular matrices (relative pivot <= 1e-12).
 */
export function invertSquareMatrixScaled(mat: readonly (readonly number[])[]): number[][] | null {
  const d = mat.length;
  if (d === 0) return null;
  const aug: Float64Array[] = new Array(d);
  const rowScale = new Float64Array(d);
  for (let i = 0; i < d; i++) {
    const srcRow = mat[i];
    if (!srcRow || srcRow.length !== d) return null;
    if (!(srcRow[i] > 0)) return null;
    let maxAbs = 0;
    for (let j = 0; j < d; j++) {
      const v = srcRow[j];
      if (!Number.isFinite(v)) return null;
      const a = Math.abs(v);
      if (a > maxAbs) maxAbs = a;
    }
    if (!(maxAbs > 0)) return null;
    rowScale[i] = maxAbs;
    const row = new Float64Array(2 * d);
    for (let j = 0; j < d; j++) row[j] = srcRow[j] / maxAbs;
    row[d + i] = 1 / maxAbs;
    aug[i] = row;
  }

  for (let col = 0; col < d; col++) {
    let pivotRow = col;
    let pivotAbs = Math.abs(aug[col][col]);
    for (let r = col + 1; r < d; r++) {
      const a = Math.abs(aug[r][col]);
      if (a > pivotAbs) {
        pivotAbs = a;
        pivotRow = r;
      }
    }
    if (!Number.isFinite(pivotAbs) || pivotAbs <= 1e-12) return null;
    if (pivotRow !== col) {
      const tmp = aug[col];
      aug[col] = aug[pivotRow];
      aug[pivotRow] = tmp;
    }
    const piv = aug[col][col];
    const rowC = aug[col];
    for (let j = col; j < 2 * d; j++) rowC[j] /= piv;
    for (let r = 0; r < d; r++) {
      if (r === col) continue;
      const factor = aug[r][col];
      if (factor === 0) continue;
      const rowR = aug[r];
      for (let j = col; j < 2 * d; j++) {
        rowR[j] -= factor * rowC[j];
      }
    }
  }

  const inv: number[][] = new Array(d);
  for (let i = 0; i < d; i++) {
    const out = new Array<number>(d);
    for (let j = 0; j < d; j++) {
      const v = aug[i][d + j];
      if (!Number.isFinite(v)) return null;
      out[j] = v;
    }
    inv[i] = out;
  }
  return inv;
}

const COMP_PREFIX_RE = /^(?:FJComp[-_]|Comp[-_]|Unmixed[-_])/i;

function stripCompPrefix(name: string): string {
  let s = name.trim();
  if (s.length >= 3 && s.startsWith('<') && s.endsWith('>')) {
    s = s.slice(1, -1).trim();
  }
  return s.replace(COMP_PREFIX_RE, '');
}

function extractSignalMode(label: string): 'A' | 'H' | 'W' | undefined {
  const cleaned = label.trim().replace(/\s*\([^)]*\)\s*$/, '').trim();
  const m = /(?:^|[\s_-])(?:(a|area)|(h|height)|(w|width))$/i.exec(cleaned);
  if (!m) return undefined;
  if (m[1]) return 'A';
  if (m[2]) return 'H';
  if (m[3]) return 'W';
  return undefined;
}

function isDerivedUnmixQuery(label: string): boolean {
  return /\(\s*(?:sw[-_\s]*)?unmix\w*\s*\)/i.test(label);
}

function isMultiMarkerDumpLabel(label: string): boolean {
  const t = label.trim();
  if (!t) return false;
  if (/(?:^|[^a-z0-9])dump(?:$|[^a-z0-9])/i.test(t)) return true;
  // Multi-marker slash composite like "CD3/CD14/CD19" (but NOT "Live/Dead" or "L/D")
  if (t.includes('/') && !/^(?:live\s*\/\s*dead|l\s*\/\s*d)(?:[\s_-]*[ahw])?$/i.test(t)) {
    const parts = t.split('/').filter((p) => /[a-z]{2,}\d*/i.test(p));
    if (parts.length >= 2) return true;
  }
  return false;
}

/**
 * Token-boundary marker ontology matcher that avoids false positives on:
 * - 2-char detector prefixes (B1-A, B4-A, PB450-A, T4, T8)
 * - Unanchored CD prefixes (CD34/CD38 != CD3, CD40/CD44 != CD4, CD80/CD86 != CD8, CD45-RA != CD45)
 * - Panel-specific CyTOF metal isotopes (Gd156Di != CD3 when $PnS is CXCR3)
 * - Multi-marker dump channels ("Dump (CD3/CD14/CD19)")
 * - Distinct dyes/reagents (7-AAD != Zombie Aqua, CFSE != CellTrace Far Red, PI != PI-3K, DAPI != PI)
 * - Signal-mode collisions (-A vs -H vs -W)
 */
const CANONICAL_MARKER_RULES: ReadonlyArray<{ id: string; patterns: readonly RegExp[] }> = [
  { id: 'FSC-A', patterns: [/^(?:fsc|fs)[\s_-]*a$/i, /^(?:fsc|fs)$/i, /^fs[\s_-]*lin$/i] },
  { id: 'FSC-H', patterns: [/^(?:fsc|fs)[\s_-]*(?:h|height)$/i] },
  { id: 'FSC-W', patterns: [/^(?:fsc|fs)[\s_-]*(?:w|width)$/i] },
  { id: 'SSC-A', patterns: [/^(?:ssc|ss)[\s_-]*a$/i, /^(?:ssc|ss)$/i, /^ss[\s_-]*lin$/i] },
  { id: 'SSC-H', patterns: [/^(?:ssc|ss)[\s_-]*(?:h|height)$/i] },
  { id: 'SSC-W', patterns: [/^(?:ssc|ss)[\s_-]*(?:w|width)$/i] },
  { id: 'DNA1', patterns: [/(?:^|[^a-z0-9])(?:ir191di|191ir|dna1)(?:$|[^a-z0-9])/i] },
  { id: 'DNA2', patterns: [/(?:^|[^a-z0-9])(?:ir193di|193ir|dna2)(?:$|[^a-z0-9])/i] },
  // Generic viability role (matches any viability reagent below)
  {
    id: 'LiveDead',
    patterns: [
      /(?:^|[^a-z0-9])(?:live[\s/_-]*dead|viability|fixable[\s_-]*viab\w*|dead|l\/d)(?:$|[^a-z0-9])/i,
    ],
  },
  // Specific viability dyes (do NOT cross-bind to each other, e.g., 7-AAD != Zombie Aqua)
  { id: 'VIAB:7-AAD', patterns: [/(?:^|[^a-z0-9])7[\s_-]*aad(?:$|[^a-z0-9])/i] },
  { id: 'VIAB:Zombie', patterns: [/(?:^|[^a-z0-9])zombie(?:$|[^a-z0-9])/i] },
  { id: 'VIAB:AquaAmine', patterns: [/(?:^|[^a-z0-9])(?:aqua[\s_-]*amine|fixable[\s_-]*aqua)(?:$|[^a-z0-9])/i] },
  { id: 'VIAB:FVS', patterns: [/(?:^|[^a-z0-9])fvs\d*(?:$|[^a-z0-9])/i] },
  {
    id: 'VIAB:Cisplatin',
    patterns: [/(?:^|[^a-z0-9])(?:cisplatin|pt194(?:di)?|194pt|pt195(?:di)?|195pt|pt198(?:di)?|198pt|rh103(?:di)?|103rh)(?:$|[^a-z0-9])/i],
  },
  { id: 'VIAB:NearIR', patterns: [/(?:^|[^a-z0-9])near[\s_-]*ir(?:$|[^a-z0-9])/i] },
  { id: 'VIAB:eFluor', patterns: [/(?:^|[^a-z0-9])efluor[\s_-]*(?:780|506|450)(?:$|[^a-z0-9])/i] },
  { id: 'VIAB:Sytox', patterns: [/(?:^|[^a-z0-9])sytox(?:$|[^a-z0-9])/i] },
  { id: 'VIAB:DRAQ7', patterns: [/(?:^|[^a-z0-9])draq7(?:$|[^a-z0-9])/i] },
  // Surface / lineage markers (hyphen-aware CD45-RA / CD45-RO before CD45; exclude LCA-FITC lectin)
  { id: 'CD45RA', patterns: [/(?:^|[^a-z0-9])(?:cd45[\s_-]*ra|ptprc[\s_-]*ra)(?:$|[^a-z0-9])/i] },
  { id: 'CD45RO', patterns: [/(?:^|[^a-z0-9])(?:cd45[\s_-]*ro)(?:$|[^a-z0-9])/i] },
  { id: 'CD45', patterns: [/(?:^|[^a-z0-9])cd45(?![\s_-]*r[ao](?:$|[^a-z0-9]))(?:$|[^a-z0-9])/i] },
  { id: 'CD3', patterns: [/(?:^|[^a-z0-9])(?:cd3[edg]?)(?:$|[^a-z0-9])/i] },
  { id: 'CD4', patterns: [/(?:^|[^a-z0-9])(?:cd4)(?:$|[^a-z0-9])/i] },
  { id: 'CD8', patterns: [/(?:^|[^a-z0-9])(?:cd8[ab]?)(?:$|[^a-z0-9])/i] },
  { id: 'CD19', patterns: [/(?:^|[^a-z0-9])(?:cd19)(?:$|[^a-z0-9])/i] },
  { id: 'CD20', patterns: [/(?:^|[^a-z0-9])(?:cd20|ms4a1)(?:$|[^a-z0-9])/i] },
  { id: 'CD56', patterns: [/(?:^|[^a-z0-9])(?:cd56|ncam1?)(?:$|[^a-z0-9])/i] },
  { id: 'CD16', patterns: [/(?:^|[^a-z0-9])(?:cd16|fcgr3a)(?:$|[^a-z0-9])/i] },
  { id: 'CD14', patterns: [/(?:^|[^a-z0-9])(?:cd14)(?:$|[^a-z0-9])/i] },
  { id: 'CCR7', patterns: [/(?:^|[^a-z0-9])(?:ccr7|cd197)(?:$|[^a-z0-9])/i] },
  { id: 'CD25', patterns: [/(?:^|[^a-z0-9])(?:cd25|il[\s_-]*2[\s_-]*ra)(?:$|[^a-z0-9])/i] },
  { id: 'HLA-DR', patterns: [/(?:^|[^a-z0-9])(?:hla[\s_-]*dr|mhc[\s_-]*ii)(?:$|[^a-z0-9])/i] },
  { id: 'PD-1', patterns: [/(?:^|[^a-z0-9])(?:pd[\s_-]*1|cd279|pdcd1)(?:$|[^a-z0-9])/i] },
  // Proliferation dyes separated so CFSE does NOT silently bind to CellTrace Far Red
  { id: 'CFSE', patterns: [/(?:^|[^a-z0-9])cfse(?:$|[^a-z0-9])/i] },
  { id: 'CTV', patterns: [/(?:^|[^a-z0-9])(?:ctv|celltrace[\s_-]*violet)(?:$|[^a-z0-9])/i] },
  { id: 'BeadID', patterns: [/(?:^|[^a-z0-9])(?:bead[\s_-]*apc|apc[\s_-]*bead|beadid|classification)(?:$|[^a-z0-9])/i] },
  { id: 'ReporterPE', patterns: [/(?:^|[^a-z0-9])(?:reporter[\s_-]*pe|pe[\s_-]*reporter|analyte[\s_-]*pe|reporterpe)(?:$|[^a-z0-9])/i] },
  // Generic DNA role vs specific DNA dyes (PI != PI-3K, DAPI != PI, DRAQ5 != PI)
  { id: 'DNA-H', patterns: [/(?:^|[^a-z0-9])dna[\s_-]*(?:h|height)(?:$|[^a-z0-9])/i] },
  { id: 'DNA-A', patterns: [/(?:^|[^a-z0-9])dna[\s_-]*(?:a|area)(?:$|[^a-z0-9])/i] },
  { id: 'DNA', patterns: [/(?:^|[^a-z0-9])dna(?:$|[^a-z0-9])/i] },
  {
    id: 'DYE:PI',
    patterns: [
      /(?:^|[^a-z0-9])propidium[\s_-]*iodide(?:$|[^a-z0-9])/i,
      /(?:^|[\s(])pi(?:[\s_-]*(?:a|h|w|area|height|width))?(?:$|[\s)])/i,
    ],
  },
  { id: 'DYE:DAPI', patterns: [/(?:^|[^a-z0-9])dapi(?:$|[^a-z0-9])/i] },
  { id: 'DYE:Hoechst', patterns: [/(?:^|[^a-z0-9])hoechst\d*(?:$|[^a-z0-9])/i] },
  { id: 'DYE:DRAQ5', patterns: [/(?:^|[^a-z0-9])draq5(?:$|[^a-z0-9])/i] },
];

const SPECIFIC_DNA_DYE_IDS = new Set(['DYE:PI', 'DYE:DAPI', 'DYE:Hoechst', 'DYE:DRAQ5', 'VIAB:7-AAD']);

function matchSafeMarkerId(label: string): string | undefined {
  const trimmed = label.trim();
  if (!trimmed || isMultiMarkerDumpLabel(trimmed)) return undefined;
  for (const rule of CANONICAL_MARKER_RULES) {
    if (rule.patterns.some((re) => re.test(trimmed))) {
      return rule.id;
    }
  }
  return undefined;
}

/** Resolve a channel name/stain/ontology alias to its 0-based column index in a dataset. */
export function resolveChannelIndex(dataset: FcsDataset, query: string): number {
  if (!query || !query.trim()) return -1;
  const trimmed = query.trim();

  const exact = dataset.channels.findIndex(
    (c) =>
      c.name === trimmed ||
      (c.stain.length > 0 && c.stain === trimmed) ||
      c.label === trimmed,
  );
  if (exact >= 0) return exact;

  const stripped = stripCompPrefix(trimmed);
  if (stripped && stripped !== trimmed) {
    const exactStripped = dataset.channels.findIndex(
      (c) =>
        c.name === stripped ||
        stripCompPrefix(c.name) === stripped ||
        (c.stain.length > 0 && c.stain === stripped) ||
        c.label === stripped,
    );
    if (exactStripped >= 0) return exactStripped;
  }

  const norm = trimmed.toLowerCase().replace(/[^a-z0-9]/g, '');
  const strippedNorm = stripped.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (norm.length > 0) {
    const ci = dataset.channels.findIndex((c) => {
      const cNameNorm = c.name.toLowerCase().replace(/[^a-z0-9]/g, '');
      const cNameStrippedNorm = stripCompPrefix(c.name).toLowerCase().replace(/[^a-z0-9]/g, '');
      const cStainNorm = c.stain.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
      return (
        cNameNorm === norm ||
        (strippedNorm.length > 0 &&
          (cNameNorm === strippedNorm || cNameStrippedNorm === strippedNorm)) ||
        (cStainNorm.length > 0 &&
          (cStainNorm === norm || (strippedNorm.length > 0 && cStainNorm === strippedNorm)))
      );
    });
    if (ci >= 0) return ci;
  }

  // Never silently substitute a hardware channel for a missing derived/software-unmixed channel
  if (isDerivedUnmixQuery(trimmed)) return -1;

  // Detector-token match for cytometers (e.g., Beckman CytoFLEX) that prepend custom stain labels
  // onto the detector name in $PnS: query "B525-FITC-A" matches stain "GFP B525-FITC-A" on whitespace/paren boundaries.
  // Never treat '-' / '_' / '/' as token boundaries so CD45 != CD45-RA, PE-Cy5 != PE-Cy5-5, IL-2 != IL-2-RA.
  const qLower = stripped.toLowerCase();
  const qMode = extractSignalMode(stripped);
  if (qLower.length >= 4) {
    const tokenRe = new RegExp(
      `(?:^|[\\s(])${qLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[\\s)])`,
      'i',
    );
    const tokenIdx = dataset.channels.findIndex((c) => {
      const s = c.stain.trim();
      if (!s || isMultiMarkerDumpLabel(s)) return false;
      if (!tokenRe.test(s)) return false;
      const cMode = extractSignalMode(s) ?? extractSignalMode(c.name);
      if (qMode && cMode && cMode !== qMode) return false;
      return true;
    });
    if (tokenIdx >= 0) return tokenIdx;
  }

  // Hardened token-boundary ontology fallback (never overrides an explicit biological $PnS stain with $PnN)
  const targetOntId =
    matchSafeMarkerId(trimmed) ?? (stripped !== trimmed ? matchSafeMarkerId(stripped) : undefined);
  if (targetOntId) {
    const isScatterTarget =
      targetOntId === 'FSC-A' ||
      targetOntId === 'FSC-H' ||
      targetOntId === 'FSC-W' ||
      targetOntId === 'SSC-A' ||
      targetOntId === 'SSC-H' ||
      targetOntId === 'SSC-W';
    const isDnaTarget = targetOntId === 'DNA' || targetOntId === 'DNA-A' || targetOntId === 'DNA-H';
    const requiredMode: 'A' | 'H' | 'W' | undefined =
      targetOntId === 'DNA-H' ? 'H' : targetOntId === 'DNA-A' ? 'A' : qMode;

    const isCompatible = (chOntId: string | undefined, chMode: 'A' | 'H' | 'W' | undefined): boolean => {
      if (!chOntId) return false;
      // Enforce signal-mode compatibility (-A vs -H vs -W) on all non-scatter channels
      if (!isScatterTarget) {
        if (requiredMode) {
          if (chMode && chMode !== requiredMode) return false;
          // DNA-H must explicitly match a Height channel
          if (targetOntId === 'DNA-H' && chMode !== 'H') return false;
        } else if (chMode === 'H' || chMode === 'W') {
          // Never bind an unsuffixed marker/dye query (e.g. "7-AAD", "DRAQ5", "DNA") to Height (-H) or Width (-W)
          return false;
        }
      }
      if (chOntId === targetOntId) return true;
      // Generic Live/Dead query may match any specific viability dye
      if (targetOntId === 'LiveDead' && chOntId.startsWith('VIAB:')) return true;
      // Generic DNA / DNA-A / DNA-H queries may match DNA or specific DNA dyes (with mode already enforced above)
      if (targetOntId === 'DNA' && (chOntId === 'DNA-A' || chOntId === 'DNA1' || SPECIFIC_DNA_DYE_IDS.has(chOntId))) {
        return true;
      }
      if (targetOntId === 'DNA-A' && (chOntId === 'DNA' || SPECIFIC_DNA_DYE_IDS.has(chOntId))) {
        return true;
      }
      if (targetOntId === 'DNA-H' && (chOntId === 'DNA' || SPECIFIC_DNA_DYE_IDS.has(chOntId))) {
        return true;
      }
      return false;
    };

    for (let i = 0; i < dataset.channels.length; i++) {
      const ch = dataset.channels[i];
      const stainTrim = ch.stain.trim();
      const stainDiffersFromName =
        stainTrim.length > 0 &&
        stainTrim.toLowerCase() !== ch.name.trim().toLowerCase();

      const chMode = extractSignalMode(stainTrim) ?? extractSignalMode(ch.name);
      const stainOnt = stainTrim ? matchSafeMarkerId(stainTrim) : undefined;
      if (isCompatible(stainOnt, chMode)) return i;

      // If $PnS carries an explicit distinct biological marker name (e.g. "CD3", "GFP", "CXCR3", "Viability"),
      // NEVER fall back to matching the detector/isotope $PnN name (e.g. PI-A [$PnS="CD3"] must NOT match DNA-A/PI/DAPI).
      if (stainDiffersFromName) {
        const allowNameFallback =
          isScatterTarget ||
          targetOntId === 'DNA1' ||
          targetOntId === 'DNA2' ||
          (isDnaTarget && !stainOnt && /^(?:dna|pi|dapi|hoechst|draq5|7[\s_-]*aad)/i.test(stainTrim));
        if (!allowNameFallback) continue;
      }

      const nameOnt =
        matchSafeMarkerId(ch.name) ?? matchSafeMarkerId(stripCompPrefix(ch.name));
      const nameMode = extractSignalMode(ch.name);
      if (isCompatible(nameOnt, nameMode)) return i;
    }
  }
  return -1;
}

const VALID_BOOL_OPS = new Set(['AND', 'OR', 'NOT']);
const VALID_QUAD_REGIONS = new Set(['Q1', 'Q2', 'Q3', 'Q4']);

/** Topological sort of GateNode DAG with explicit reserved-ID, duplicate-ID, boolean/quadrant, and cycle checks. */
export function topologicalSortGates(gates: readonly GateNode[]): GateNode[] {
  const byId = new Map<string, GateNode>();
  for (const g of gates) {
    if (g.id === 'root') {
      throw new Error('Reserved gate ID "root" cannot be used in gating DAG');
    }
    if (byId.has(g.id)) {
      throw new Error(`Duplicate gate ID "${g.id}" in gating DAG`);
    }
    if (g.type === 'boolean') {
      if (!VALID_BOOL_OPS.has(g.op)) {
        throw new Error(`Invalid boolean gate "${g.id}": unsupported operator "${String(g.op)}"`);
      }
      if (!Array.isArray(g.refs) || g.refs.length === 0) {
        throw new Error(`Invalid boolean gate "${g.id}": refs must contain at least one gate ID`);
      }
    }
    if (g.type === 'quadrant' && g.region !== undefined && !VALID_QUAD_REGIONS.has(g.region)) {
      throw new Error(`Invalid quadrant gate "${g.id}": unsupported region "${String(g.region)}"`);
    }
    byId.set(g.id, g);
  }

  const state = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
  const order: GateNode[] = [];

  const visit = (g: GateNode) => {
    const st = state.get(g.id) ?? 0;
    if (st === 2) return;
    if (st === 1) {
      throw new Error(`Cycle detected in gating DAG involving gate "${g.id}"`);
    }
    state.set(g.id, 1);

    if (g.parentId && byId.has(g.parentId)) {
      visit(byId.get(g.parentId)!);
    }
    if (g.type === 'boolean') {
      for (const ref of g.refs) {
        if (byId.has(ref)) visit(byId.get(ref)!);
      }
    }

    state.set(g.id, 2);
    order.push(g);
  };

  for (const g of gates) visit(g);
  return order;
}

/** Point-in-polygon with inclusive boundary check and exact division-free ray casting. */
function pointInPolygon(
  x: number,
  y: number,
  vx: Float64Array,
  vy: Float64Array,
  nVerts: number,
): boolean {
  let inside = false;
  for (let i = 0, j = nVerts - 1; i < nVerts; j = i++) {
    const xi = vx[i];
    const yi = vy[i];
    const xj = vx[j];
    const yj = vy[j];

    // Explicit inclusive boundary/vertex check (matches rectangle/range/ellipse closed-set semantics)
    const minEx = xi < xj ? xi : xj;
    const maxEx = xi > xj ? xi : xj;
    const minEy = yi < yj ? yi : yj;
    const maxEy = yi > yj ? yi : yj;
    if (x >= minEx - 1e-12 && x <= maxEx + 1e-12 && y >= minEy - 1e-12 && y <= maxEy + 1e-12) {
      const dx = xj - xi;
      const dy = yj - yi;
      const cross = (x - xi) * dy - (y - yi) * dx;
      const lenSq = dx * dx + dy * dy;
      if (lenSq === 0) {
        if (Math.hypot(x - xi, y - yi) <= 1e-12) return true;
      } else if (cross * cross <= 1e-24 * lenSq) {
        return true;
      }
    }

    // yi > y !== yj > y guarantees yj - yi !== 0 (no 1e-18 perturbation needed)
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function evaluateSingleGate(
  n: number,
  gate: GateNode,
  parentMask: Uint8Array | null,
  masks: Map<string, Uint8Array>,
  getColumn: (
    channelName: string,
    space: 'display' | 'raw',
    explicitTransform?: TransformSpec,
    compRef?: string,
  ) => Float32Array | Float64Array,
  strictEllipsoidCovariance = false,
): { mask: Uint8Array; count: number } {
  const out = new Uint8Array(n);
  let count = 0;
  const ext = gate as GateExt;
  const space = gate.coordinateSpace ?? 'display';
  const halfOpen = ext.halfOpenMax === true;
  const xCompRef = ext.xCompensationRef ?? ext.compensationRef;
  const yCompRef = ext.yCompensationRef ?? ext.compensationRef;

  if (gate.type === 'boolean') {
    const refMasks = gate.refs.map((r) => {
      const m = masks.get(r);
      if (!m) {
        throw new Error(`Boolean gate "${gate.id}" references unknown gate "${r}"`);
      }
      return m;
    });
    const refComps = ext.refComplements;
    if (gate.op === 'AND') {
      for (let i = 0; i < n; i++) {
        if (parentMask && !parentMask[i]) continue;
        let ok = 1;
        for (let r = 0; r < refMasks.length; r++) {
          const val = refComps?.[r] ? (refMasks[r][i] === 0 ? 1 : 0) : refMasks[r][i];
          if (val === 0) {
            ok = 0;
            break;
          }
        }
        if (ok) {
          out[i] = 1;
          count++;
        }
      }
    } else if (gate.op === 'OR') {
      for (let i = 0; i < n; i++) {
        if (parentMask && !parentMask[i]) continue;
        let ok = 0;
        for (let r = 0; r < refMasks.length; r++) {
          const val = refComps?.[r] ? (refMasks[r][i] === 0 ? 1 : 0) : refMasks[r][i];
          if (val !== 0) {
            ok = 1;
            break;
          }
        }
        if (ok) {
          out[i] = 1;
          count++;
        }
      }
    } else {
      // NOT (exclude union of refs, constrained to parent)
      for (let i = 0; i < n; i++) {
        if (parentMask && !parentMask[i]) continue;
        let inAny = 0;
        for (let r = 0; r < refMasks.length; r++) {
          const val = refComps?.[r] ? (refMasks[r][i] === 0 ? 1 : 0) : refMasks[r][i];
          if (val !== 0) {
            inAny = 1;
            break;
          }
        }
        if (!inAny) {
          out[i] = 1;
          count++;
        }
      }
    }
  } else if (ext.ndEllipsoid) {
    const nd = ext.ndEllipsoid;
    const d = nd.channels.length;
    if (
      d < 1 ||
      nd.mean.length !== d ||
      nd.covariance.length !== d ||
      !Number.isFinite(nd.distanceSquare) ||
      !(nd.distanceSquare > 0) ||
      !nd.mean.every((v) => Number.isFinite(v))
    ) {
      throw new Error(
        `Invalid EllipsoidGate "${gate.id}": expected finite mean/covariance matching ${d} dimensions and distanceSquare > 0`,
      );
    }
    const chol = factorizeSpdCovariance(nd.covariance);
    const cols = nd.channels.map((chName, idx) => {
      const dimCompRef = nd.compensationRefs?.[idx] ?? ext.compensationRef;
      const dimSpace: 'display' | 'raw' = nd.transforms
        ? nd.transforms[idx]
          ? 'display'
          : 'raw'
        : space;
      return getColumn(chName, dimSpace, nd.transforms?.[idx], dimCompRef);
    });
    const distSq = nd.distanceSquare;
    if (chol.factor) {
      const { scale, L } = chol.factor;
      const yVec = new Float64Array(d);
      for (let i = 0; i < n; i++) {
        if (parentMask && !parentMask[i]) continue;
        let valid = true;
        let quad = 0;
        for (let r = 0; r < d; r++) {
          const v = cols[r][i];
          if (Number.isNaN(v)) {
            valid = false;
            break;
          }
          let acc = (v - nd.mean[r]) / scale[r];
          const Lr = L[r];
          for (let c = 0; c < r; c++) {
            acc -= Lr[c] * yVec[c];
          }
          const yr = acc / Lr[r];
          yVec[r] = yr;
          quad += yr * yr;
        }
        if (valid && Number.isFinite(quad) && quad <= distSq) {
          out[i] = 1;
          count++;
        }
      }
    } else {
      if (strictEllipsoidCovariance) {
        throw new Error(`Invalid EllipsoidGate "${gate.id}": ${chol.error}`);
      }
      const inv = invertSquareMatrixScaled(nd.covariance);
      if (!inv) {
        throw new Error(`Invalid EllipsoidGate "${gate.id}": ${chol.error}`);
      }
      const dx = new Float64Array(d);
      for (let i = 0; i < n; i++) {
        if (parentMask && !parentMask[i]) continue;
        let valid = true;
        for (let k = 0; k < d; k++) {
          const v = cols[k][i];
          if (Number.isNaN(v)) {
            valid = false;
            break;
          }
          dx[k] = v - nd.mean[k];
        }
        if (!valid) continue;
        let quad = 0;
        for (let r = 0; r < d; r++) {
          const dr = dx[r];
          const invR = inv[r];
          let acc = 0;
          for (let c = 0; c < d; c++) {
            acc += invR[c] * dx[c];
          }
          quad += dr * acc;
        }
        if (Number.isFinite(quad) && quad <= distSq) {
          out[i] = 1;
          count++;
        }
      }
    }
  } else if (gate.type === 'range') {
    const xCol = getColumn(gate.xChannel, space, gate.xTransform, xCompRef);
    const lo = Math.min(gate.min, gate.max);
    const hi = Math.max(gate.min, gate.max);
    if (!Number.isNaN(lo) && !Number.isNaN(hi)) {
      const strictHi = halfOpen && Number.isFinite(hi);
      for (let i = 0; i < n; i++) {
        if (parentMask && !parentMask[i]) continue;
        const x = xCol[i];
        if (Number.isNaN(x)) continue;
        if (x >= lo && (strictHi ? x < hi : x <= hi)) {
          out[i] = 1;
          count++;
        }
      }
    }
  } else if (gate.type === 'rectangle') {
    const xCol = getColumn(gate.xChannel, space, gate.xTransform, xCompRef);
    const yCol = getColumn(gate.yChannel, space, gate.yTransform, yCompRef);
    const xLo = Math.min(gate.xMin, gate.xMax);
    const xHi = Math.max(gate.xMin, gate.xMax);
    const yLo = Math.min(gate.yMin, gate.yMax);
    const yHi = Math.max(gate.yMin, gate.yMax);
    if (
      !Number.isNaN(xLo) &&
      !Number.isNaN(xHi) &&
      !Number.isNaN(yLo) &&
      !Number.isNaN(yHi)
    ) {
      const strictXHi = halfOpen && Number.isFinite(xHi);
      const strictYHi = halfOpen && Number.isFinite(yHi);
      for (let i = 0; i < n; i++) {
        if (parentMask && !parentMask[i]) continue;
        const x = xCol[i];
        const y = yCol[i];
        if (Number.isNaN(x) || Number.isNaN(y)) continue;
        if (
          x >= xLo &&
          (strictXHi ? x < xHi : x <= xHi) &&
          y >= yLo &&
          (strictYHi ? y < yHi : y <= yHi)
        ) {
          out[i] = 1;
          count++;
        }
      }
    }
  } else if (gate.type === 'polygon') {
    const xCol = getColumn(gate.xChannel, space, gate.xTransform, xCompRef);
    const yCol = getColumn(gate.yChannel, space, gate.yTransform, yCompRef);
    const nv = gate.vertices.length;
    if (nv >= 3) {
      const vx = new Float64Array(nv);
      const vy = new Float64Array(nv);
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      let validVerts = true;
      for (let k = 0; k < nv; k++) {
        const px = gate.vertices[k][0];
        const py = gate.vertices[k][1];
        if (!Number.isFinite(px) || !Number.isFinite(py)) {
          validVerts = false;
          break;
        }
        vx[k] = px;
        vy[k] = py;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
      }
      if (validVerts) {
        for (let i = 0; i < n; i++) {
          if (parentMask && !parentMask[i]) continue;
          const x = xCol[i];
          const y = yCol[i];
          if (!(x >= minX && x <= maxX && y >= minY && y <= maxY)) continue;
          if (pointInPolygon(x, y, vx, vy, nv)) {
            out[i] = 1;
            count++;
          }
        }
      }
    }
  } else if (gate.type === 'ellipse') {
    const xCol = getColumn(gate.xChannel, space, gate.xTransform, xCompRef);
    const yCol = getColumn(gate.yChannel, space, gate.yTransform, yCompRef);
    if (
      Number.isFinite(gate.cx) &&
      Number.isFinite(gate.cy) &&
      Number.isFinite(gate.angleRad) &&
      Number.isFinite(gate.rx) &&
      Number.isFinite(gate.ry) &&
      gate.rx > 0 &&
      gate.ry > 0
    ) {
      const cos = Math.cos(gate.angleRad);
      const sin = Math.sin(gate.angleRad);
      const invRx = 1 / gate.rx;
      const invRy = 1 / gate.ry;
      const cx = gate.cx;
      const cy = gate.cy;

      for (let i = 0; i < n; i++) {
        if (parentMask && !parentMask[i]) continue;
        const x = xCol[i];
        const y = yCol[i];
        if (Number.isNaN(x) || Number.isNaN(y)) continue;
        const dx = x - cx;
        const dy = y - cy;
        const u = (dx * cos + dy * sin) * invRx;
        const v = (-dx * sin + dy * cos) * invRy;
        if (u * u + v * v <= 1.0) {
          out[i] = 1;
          count++;
        }
      }
    }
  } else if (gate.type === 'quadrant') {
    const xCol = getColumn(gate.xChannel, space, gate.xTransform, xCompRef);
    const yCol = getColumn(gate.yChannel, space, gate.yTransform, yCompRef);
    const cx = gate.cx;
    const cy = gate.cy;
    const reg = gate.region ?? 'Q2';
    if (!Number.isNaN(cx) && !Number.isNaN(cy)) {
      for (let i = 0; i < n; i++) {
        if (parentMask && !parentMask[i]) continue;
        const x = xCol[i];
        const y = yCol[i];
        if (Number.isNaN(x) || Number.isNaN(y)) continue;
        const match =
          reg === 'Q1'
            ? x < cx && y >= cy
            : reg === 'Q2'
              ? x >= cx && y >= cy
              : reg === 'Q3'
                ? x >= cx && y < cy
                : x < cx && y < cy;
        if (match) {
          out[i] = 1;
          count++;
        }
      }
    }
  }

  // Apply 3rd/4th+ dimension bounds and boundMin/boundMax clipping when present (ISAC Gating-ML 2.0)
  if (gate.type !== 'boolean' && ext.extraDimensions && ext.extraDimensions.length > 0 && count > 0) {
    const hasExplicit2DTx = Boolean(gate.xTransform || gate.yTransform);
    const extraSpecs = ext.extraDimensions.map((dim) => {
      const dimSpace: 'display' | 'raw' = dim.transform
        ? 'display'
        : hasExplicit2DTx
          ? 'raw'
          : space;
      const dimCompRef = dim.compensationRef ?? ext.compensationRef;
      const col = getColumn(dim.channel, dimSpace, dim.transform, dimCompRef);
      const dMin = dim.min !== undefined ? dim.min : -Infinity;
      const dMax = dim.max !== undefined ? dim.max : Infinity;
      const bMin =
        dim.boundMin !== undefined && Number.isFinite(dim.boundMin) ? dim.boundMin : -Infinity;
      const bMax =
        dim.boundMax !== undefined && Number.isFinite(dim.boundMax) ? dim.boundMax : Infinity;
      const strictMax = halfOpen && Number.isFinite(dMax);
      return { col, dMin, dMax, bMin, bMax, strictMax };
    });
    for (let i = 0; i < n; i++) {
      if (out[i] === 0) continue;
      for (let d = 0; d < extraSpecs.length; d++) {
        const s = extraSpecs[d];
        let v = s.col[i];
        if (Number.isNaN(v)) {
          out[i] = 0;
          count--;
          break;
        }
        if (v < s.bMin) v = s.bMin;
        if (v > s.bMax) v = s.bMax;
        if (!(v >= s.dMin && (s.strictMax ? v < s.dMax : v <= s.dMax))) {
          out[i] = 0;
          count--;
          break;
        }
      }
    }
  }

  // Invert gate membership within parentMask when ISAC complement flag is enabled
  if (ext.complement === true) {
    count = 0;
    for (let i = 0; i < n; i++) {
      if (parentMask && !parentMask[i]) {
        out[i] = 0;
        continue;
      }
      const next = out[i] ? 0 : 1;
      out[i] = next;
      if (next) count++;
    }
  }

  return { mask: out, count };
}

interface ParsedFratioSpec {
  numerator: string;
  denominator: string;
  A: number;
  B: number;
  C: number;
  boundMin?: number;
  boundMax?: number;
}

function decodeFratioChannelToken(token: string): string {
  return token.replace(/%2C/gi, ',').replace(/%25/g, '%');
}

/** Parse a virtual ISAC Gating-ML 2.0 §8.1 ratio channel string `fratio(num,den,A,B,C[,boundMin,boundMax])`. */
function parseFratioChannelSpec(channelName: string): ParsedFratioSpec | null {
  const trimmed = channelName.trim();
  if (!trimmed.startsWith('fratio(') || !trimmed.endsWith(')')) return null;
  const inner = trimmed.slice(7, -1);
  const parts = inner.split(',');
  if (parts.length !== 5 && parts.length !== 7) return null;
  const numerator = decodeFratioChannelToken(parts[0].trim());
  const denominator = decodeFratioChannelToken(parts[1].trim());
  const A = Number.parseFloat(parts[2]);
  const B = Number.parseFloat(parts[3]);
  const C = Number.parseFloat(parts[4]);
  if (!numerator || !denominator || !Number.isFinite(A) || !Number.isFinite(B) || !Number.isFinite(C)) {
    return null;
  }
  let boundMin: number | undefined;
  let boundMax: number | undefined;
  if (parts.length === 7) {
    const bMinStr = parts[5].trim();
    const bMaxStr = parts[6].trim();
    if (bMinStr.length > 0) {
      const v = Number.parseFloat(bMinStr);
      if (Number.isFinite(v)) boundMin = v;
    }
    if (bMaxStr.length > 0) {
      const v = Number.parseFloat(bMaxStr);
      if (Number.isFinite(v)) boundMax = v;
    }
  }
  return { numerator, denominator, A, B, C, boundMin, boundMax };
}

function isIdentityLinearTransform(spec: TransformSpec | undefined): boolean {
  return (
    spec !== undefined &&
    spec.type === 'linear' &&
    (spec.min ?? 0) === 0 &&
    (spec.max ?? 1) === 1 &&
    spec.gain === undefined &&
    spec.boundMin === undefined &&
    spec.boundMax === undefined
  );
}

function createColumnAccessor(
  dataset: FcsDataset,
  options: EvaluateGateDagOptions = {},
): (
  channelName: string,
  space: 'display' | 'raw',
  explicitTransform?: TransformSpec,
  compRef?: string,
) => Float32Array | Float64Array {
  const transforms = options.transforms;
  const baseUncompDs = options.uncompensatedDataset ?? dataset;

  const compEntries = new Map<
    string,
    {
      matrix: CompensationMatrix | SpilloverMatrixData;
      fluorToDet?: Record<string, string>;
    }
  >();
  const unmixEntries = new Map<string, SpectralUnmixingModel>();

  if (options.compensationMatrices) {
    if (Array.isArray(options.compensationMatrices)) {
      for (const entry of options.compensationMatrices) {
        if (!entry || typeof entry !== 'object') continue;
        if ('id' in entry && typeof entry.id === 'string' && entry.id.length > 0) {
          if ('spectralModel' in entry && entry.spectralModel) {
            unmixEntries.set(entry.id, entry.spectralModel);
          }
          if ('spillover' in entry && entry.spillover && !Array.isArray(entry.spillover)) {
            compEntries.set(entry.id, {
              matrix: entry.spillover,
              fluorToDet: 'fluorochromeToDetector' in entry ? entry.fluorochromeToDetector : undefined,
            });
          } else if ('spillover' in entry && Array.isArray(entry.spillover)) {
            compEntries.set(entry.id, {
              matrix: entry as CompensationMatrix,
              fluorToDet: 'fluorochromeToDetector' in entry ? entry.fluorochromeToDetector : undefined,
            });
          }
        }
      }
    } else {
      for (const [id, val] of Object.entries(options.compensationMatrices)) {
        if (!val) continue;
        if ('spectralModel' in val && (val as { spectralModel?: SpectralUnmixingModel }).spectralModel) {
          unmixEntries.set(id, (val as { spectralModel: SpectralUnmixingModel }).spectralModel);
        }
        if ('spillover' in val && val.spillover && !Array.isArray(val.spillover)) {
          compEntries.set(id, {
            matrix: val.spillover,
            fluorToDet: 'fluorochromeToDetector' in val ? val.fluorochromeToDetector : undefined,
          });
        } else if ('spillover' in val || 'matrix' in val) {
          compEntries.set(id, {
            matrix: val as CompensationMatrix | SpilloverMatrixData,
            fluorToDet: 'fluorochromeToDetector' in val ? (val as CompensationMatrix).fluorochromeToDetector : undefined,
          });
        }
      }
    }
  }

  if (options.unmixingModels) {
    if (Array.isArray(options.unmixingModels)) {
      for (const model of options.unmixingModels) {
        if (model && typeof model === 'object' && typeof model.id === 'string' && model.id.length > 0) {
          unmixEntries.set(model.id, model);
        }
      }
    } else {
      for (const [id, model] of Object.entries(options.unmixingModels)) {
        if (model && typeof model === 'object') {
          unmixEntries.set(id, model);
          if (model.id && !unmixEntries.has(model.id)) {
            unmixEntries.set(model.id, model);
          }
        }
      }
    }
  }

  const compDsCache = new Map<string, FcsDataset>();
  const txCache = new Map<string, Float64Array>();

  const resolveDataset = (
    compRef?: string,
  ): { ds: FcsDataset; dsKey: string; fluorToDet?: Record<string, string> } => {
    if (!compRef) {
      return { ds: dataset, dsKey: '__default__' };
    }
    const trimmed = compRef.trim();
    if (!trimmed || trimmed.toLowerCase() === 'uncompensated') {
      return { ds: baseUncompDs, dsKey: 'uncompensated' };
    }
    if (trimmed === 'FCS') {
      let cached = compDsCache.get('FCS');
      if (!cached) {
        cached = baseUncompDs.spillover
          ? applyCompensation(baseUncompDs, baseUncompDs.spillover)
          : dataset;
        compDsCache.set('FCS', cached);
      }
      return { ds: cached, dsKey: 'FCS' };
    }
    const entry = compEntries.get(trimmed);
    if (entry) {
      let cached = compDsCache.get(trimmed);
      if (!cached) {
        cached = applyCompensation(baseUncompDs, entry.matrix);
        compDsCache.set(trimmed, cached);
      }
      return { ds: cached, dsKey: `comp:${trimmed}`, fluorToDet: entry.fluorToDet };
    }
    const unmixModel =
      unmixEntries.get(trimmed) ??
      (baseUncompDs.spectralModel?.id === trimmed ? baseUncompDs.spectralModel : undefined);
    if (unmixModel) {
      const cacheId = `unmix:${trimmed}`;
      let cached = compDsCache.get(cacheId);
      if (!cached) {
        cached = unmixSpectral(baseUncompDs, unmixModel, unmixModel.method ?? 'ols').dataset;
        compDsCache.set(cacheId, cached);
      }
      return { ds: cached, dsKey: cacheId };
    }
    // Preserve backward compatibility when caller pre-compensated `dataset` without passing `compensationMatrices`
    return { ds: dataset, dsKey: '__default__' };
  };

  const applyBounds = (arr: Float64Array, tx: TransformSpecExt): Float64Array => {
    const hasBoundMin = typeof tx.boundMin === 'number' && Number.isFinite(tx.boundMin);
    const hasBoundMax = typeof tx.boundMax === 'number' && Number.isFinite(tx.boundMax);
    if (hasBoundMin || hasBoundMax) {
      const bMin = hasBoundMin ? tx.boundMin! : -Infinity;
      const bMax = hasBoundMax ? tx.boundMax! : Infinity;
      for (let i = 0; i < arr.length; i++) {
        const v = arr[i];
        if (Number.isNaN(v)) continue;
        if (v < bMin) arr[i] = bMin;
        else if (v > bMax) arr[i] = bMax;
      }
    }
    return arr;
  };

  return (
    channelName: string,
    space: 'display' | 'raw',
    explicitTransform?: TransformSpec,
    compRef?: string,
  ): Float32Array | Float64Array => {
    const { ds: targetDs, dsKey, fluorToDet } = resolveDataset(compRef);
    const mapAlias = (name: string): string =>
      fluorToDet && Object.prototype.hasOwnProperty.call(fluorToDet, name) ? fluorToDet[name] : name;

    const ratioSpec = parseFratioChannelSpec(channelName);
    if (ratioSpec) {
      const rawRatioKey = `${dsKey}:fratio:${channelName}`;
      let rawRatio = txCache.get(rawRatioKey);
      if (!rawRatio) {
        const numName = mapAlias(ratioSpec.numerator);
        const denName = mapAlias(ratioSpec.denominator);
        const numIdx = resolveChannelIndex(targetDs, numName);
        if (numIdx < 0) {
          throw new Error(
            `Ratio numerator channel "${numName}" not found in dataset "${targetDs.sampleName}"`,
          );
        }
        const denIdx = resolveChannelIndex(targetDs, denName);
        if (denIdx < 0) {
          throw new Error(
            `Ratio denominator channel "${denName}" not found in dataset "${targetDs.sampleName}"`,
          );
        }
        const numCol = targetDs.columns[numIdx];
        const denCol = targetDs.columns[denIdx];
        const n = targetDs.eventCount;
        const out = new Float64Array(n);
        const { A, B, C, boundMin, boundMax } = ratioSpec;
        const hasMin = boundMin !== undefined && Number.isFinite(boundMin);
        const hasMax = boundMax !== undefined && Number.isFinite(boundMax);
        const bMin = hasMin ? boundMin! : -Infinity;
        const bMax = hasMax ? boundMax! : Infinity;
        for (let i = 0; i < n; i++) {
          const xv = numCol[i];
          const yv = denCol[i];
          const denom = yv - C;
          if (!Number.isFinite(xv) || !Number.isFinite(yv) || denom === 0) {
            out[i] = Number.NaN;
            continue;
          }
          let val = (A * (xv - B)) / denom;
          if (hasMin && val < bMin) val = bMin;
          if (hasMax && val > bMax) val = bMax;
          out[i] = val;
        }
        rawRatio = out;
        txCache.set(rawRatioKey, rawRatio);
      }
      if (space === 'raw') return rawRatio;

      const tx: TransformSpecExt | undefined =
        explicitTransform ?? getOwn(transforms, channelName);
      if (!tx) return rawRatio;
      const cacheKey = `${rawRatioKey}:${JSON.stringify(tx)}`;
      let cached = txCache.get(cacheKey);
      if (!cached) {
        cached = applyBounds(transformColumnF64(rawRatio, tx), tx);
        txCache.set(cacheKey, cached);
      }
      return cached;
    }

    const resolvedName = mapAlias(channelName);
    const idx = resolveChannelIndex(targetDs, resolvedName);
    if (idx < 0) {
      throw new Error(`Channel "${channelName}" not found in dataset "${targetDs.sampleName}"`);
    }
    const rawCol = targetDs.columns[idx];
    if (space === 'raw') return rawCol;

    const ch: ChannelMeta = targetDs.channels[idx];
    const strippedChName = stripCompPrefix(ch.name);
    const strippedQueryName = stripCompPrefix(channelName);
    const tx: TransformSpecExt =
      explicitTransform ??
      getOwn(transforms, channelName) ??
      getOwn(transforms, ch.name) ??
      getOwn(transforms, strippedQueryName) ??
      getOwn(transforms, strippedChName) ??
      getOwn(transforms, `Comp-${strippedChName}`) ??
      getOwn(transforms, `FJComp-${strippedChName}`) ??
      defaultTransformForChannel(ch, targetDs.modality);
    // Gating-ML 2.0 Time transforms (e.g. FlowKit flin T=72s) operate in $TIMESTEP-scaled seconds.
    // Never trigger on injected IDENTITY_LINEAR ({ type: 'linear', min: 0, max: 1 }) for an untransformed Time axis.
    let sourceCol: ArrayLike<number> = rawCol;
    let timeScaled = false;
    if (
      /^(?:time|hdr-?t)$/i.test(ch.name.trim()) &&
      typeof targetDs.timestep === 'number' &&
      Number.isFinite(targetDs.timestep) &&
      targetDs.timestep > 0 &&
      targetDs.timestep !== 1 &&
      explicitTransform?.type === 'linear' &&
      !isIdentityLinearTransform(explicitTransform) &&
      typeof explicitTransform.max === 'number' &&
      explicitTransform.max > 0
    ) {
      let maxVal = -Infinity;
      for (let i = 0; i < rawCol.length; i++) {
        if (rawCol[i] > maxVal) maxVal = rawCol[i];
      }
      if (maxVal > explicitTransform.max * 2 && maxVal * targetDs.timestep <= explicitTransform.max * 2) {
        const scaled = new Float64Array(rawCol.length);
        const ts = targetDs.timestep;
        for (let i = 0; i < rawCol.length; i++) scaled[i] = rawCol[i] * ts;
        sourceCol = scaled;
        timeScaled = true;
      }
    }
    const cacheKey = `${dsKey}:${idx}:${timeScaled ? 'ts:' : ''}${JSON.stringify(tx)}`;
    let cached = txCache.get(cacheKey);
    if (!cached) {
      cached = applyBounds(transformColumnF64(sourceCol, tx), tx);
      txCache.set(cacheKey, cached);
    }
    return cached;
  };
}

/**
 * Evaluate a complete hierarchical gating DAG against a columnar FcsDataset.
 * Uses transformed Float32Array column caching, automatic per-dimension compensation dispatch,
 * virtual `fratio(...)` channel evaluation, and compact Uint8Array event masks.
 */
export function evaluateGateDag(
  dataset: FcsDataset,
  gates: readonly GateNode[],
  options: EvaluateGateDagOptions = {},
): GateEvaluationResult {
  const n = dataset.eventCount;
  const sorted = topologicalSortGates(gates);
  const masks = new Map<string, Uint8Array>();
  const counts = new Map<string, number>();

  const rootMask = options.rootMask ?? null;
  if (rootMask && rootMask.length !== n) {
    throw new Error(
      `Invalid rootMask length (${rootMask.length}): expected ${n} to match dataset "${dataset.sampleName}"`,
    );
  }
  let rootCount = n;
  if (rootMask) {
    rootCount = 0;
    for (let i = 0; i < n; i++) if (rootMask[i]) rootCount++;
  }
  counts.set('root', rootCount);

  const getColumn = createColumnAccessor(dataset, options);

  for (const gate of sorted) {
    let parentMask: Uint8Array | null;
    if (!gate.parentId || gate.parentId === 'root') {
      parentMask = rootMask;
    } else {
      const resolved = masks.get(gate.parentId);
      if (!resolved) {
        throw new Error(`Gate "${gate.id}" references unknown parent gate "${gate.parentId}"`);
      }
      parentMask = resolved;
    }
    const { mask, count } = evaluateSingleGate(
      n,
      gate,
      parentMask,
      masks,
      getColumn,
      options.strictEllipsoidCovariance === true,
    );
    masks.set(gate.id, mask);
    counts.set(gate.id, count);
  }

  return {
    order: sorted.map((g) => g.id),
    masks,
    counts,
    rootMask,
  };
}

export interface BimodalSplit {
  threshold: number;
  separation: number;
  lowPeak: number;
  highPeak: number;
  valleyDepth: number;
  lowFraction: number;
  highFraction: number;
  isBimodal: boolean;
}

const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));

function quantileSorted(sorted: Float32Array, q: number): number {
  const n = sorted.length;
  if (n === 0) return 0.5;
  const pos = clamp01(q) * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(n - 1, lo + 1);
  const frac = pos - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

function collectTransformedSorted(
  col: Float32Array,
  mask: Uint8Array | null,
  tx: TransformSpec,
): Float32Array {
  const txCol = transformColumn(col, tx);
  let count = 0;
  for (let i = 0; i < txCol.length; i++) {
    if (!mask || mask[i]) {
      const v = txCol[i];
      if (Number.isFinite(v)) count++;
    }
  }
  const out = new Float32Array(count);
  let k = 0;
  for (let i = 0; i < txCol.length; i++) {
    if (!mask || mask[i]) {
      const v = txCol[i];
      if (Number.isFinite(v)) out[k++] = clamp01(v);
    }
  }
  out.sort();
  return out;
}

/** Find a bimodal valley / Otsu threshold in display space for a transformed column. */
export function detectBimodalThreshold(
  col: Float32Array,
  mask: Uint8Array | null,
  tx: TransformSpec,
): BimodalSplit {
  const txCol = transformColumn(col, tx);
  let validCount = 0;
  let belowZeroCount = 0;
  let aboveOneCount = 0;
  for (let i = 0; i < txCol.length; i++) {
    if (mask && !mask[i]) continue;
    const v = txCol[i];
    if (!Number.isFinite(v)) continue;
    validCount++;
    if (v < 0) belowZeroCount++;
    else if (v > 1) aboveOneCount++;
  }
  if (validCount === 0) {
    return {
      threshold: 0.5,
      separation: 0,
      lowPeak: 0.2,
      highPeak: 0.7,
      valleyDepth: 0,
      lowFraction: 0.5,
      highFraction: 0.5,
      isBimodal: false,
    };
  }

  const isUnnormalizedArcsinh =
    tx.type === 'arcsinh' && (tx.min === undefined || tx.max === undefined);
  const belowZeroFrac = belowZeroCount / validCount;
  const aboveOneFrac = aboveOneCount / validCount;

  // Use exact [0, 1] range when events sit cleanly inside [0, 1]; expand to the empirical display span
  // whenever significant out-of-range events (>= 2% below 0 or above 1, or unnormalized arcsinh)
  // would otherwise pile up into bin 0 / bin N-1 and hallucinate a bimodal peak on zero-mean negatives.
  let loSpan = 0;
  let hiSpan = 1;
  if (isUnnormalizedArcsinh || belowZeroFrac >= 0.02 || aboveOneFrac >= 0.02) {
    const vals = new Float32Array(validCount);
    let k = 0;
    for (let i = 0; i < txCol.length; i++) {
      if (mask && !mask[i]) continue;
      const v = txCol[i];
      if (Number.isFinite(v)) vals[k++] = v;
    }
    vals.sort();
    const pLow = quantileSorted(vals, 0.005);
    const pHigh = quantileSorted(vals, 0.995);
    if (isUnnormalizedArcsinh) {
      loSpan = pLow;
      hiSpan = pHigh > pLow + 1e-6 ? pHigh : pLow + 1;
    } else {
      loSpan = Math.min(0, pLow - 0.01);
      hiSpan = Math.max(1, pHigh + 0.01);
    }
  }
  const span = Math.max(1e-9, hiSpan - loSpan);

  const h = bin1D(txCol, mask, { bins: 128, range: [loSpan, hiSpan], kdeSigma: 2.2 });
  const kde = h.kde;

  // Otsu variance split on 1D KDE
  let total = 0;
  let sumAll = 0;
  for (let i = 0; i < kde.length; i++) {
    total += kde[i];
    sumAll += i * kde[i];
  }
  if (total <= 0) {
    return {
      threshold: 0.5,
      separation: 0,
      lowPeak: 0.2,
      highPeak: 0.7,
      valleyDepth: 0,
      lowFraction: 0.5,
      highFraction: 0.5,
      isBimodal: false,
    };
  }

  let wB = 0;
  let sumB = 0;
  let bestBin = 64;
  let maxBetween = -1;
  let bestMB = 30;
  let bestMF = 90;

  // Pre-accumulate lower edge bins 0..5 into background class before Otsu split scan
  const startBin = Math.min(6, kde.length);
  for (let i = 0; i < startBin; i++) {
    wB += kde[i];
    sumB += i * kde[i];
  }

  for (let i = startBin; i < kde.length - 6; i++) {
    wB += kde[i];
    sumB += i * kde[i];
    if (wB <= 0) continue;
    const wF = total - wB;
    if (wF <= 0) break;
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const between = (wB / total) * (wF / total) * (mB - mF) ** 2;
    if (between > maxBetween) {
      maxBetween = between;
      bestBin = i;
      bestMB = mB;
      bestMF = mF;
    }
  }

  // Locate actual mode peaks on each side of the Otsu split
  let lowModeBin = Math.max(0, Math.min(kde.length - 1, Math.round(bestMB)));
  let lowModeVal = -1;
  for (let i = 0; i <= bestBin; i++) {
    if (kde[i] > lowModeVal) {
      lowModeVal = kde[i];
      lowModeBin = i;
    }
  }
  let highModeBin = Math.max(0, Math.min(kde.length - 1, Math.round(bestMF)));
  let highModeVal = -1;
  for (let i = bestBin; i < kde.length; i++) {
    if (kde[i] > highModeVal) {
      highModeVal = kde[i];
      highModeBin = i;
    }
  }

  // Refine to deepest local valley between lowModeBin and highModeBin
  const left = Math.max(2, Math.min(lowModeBin, Math.floor(bestMB)));
  const right = Math.min(kde.length - 3, Math.max(highModeBin, Math.ceil(bestMF)));
  let valleyBin = bestBin;
  let minVal = kde[bestBin];
  for (let i = left; i <= right; i++) {
    if (kde[i] < minVal) {
      minVal = kde[i];
      valleyBin = i;
    }
  }

  let lowMass = 0;
  for (let i = 0; i <= valleyBin; i++) lowMass += kde[i];
  const lowFraction = lowMass / total;
  const highFraction = 1 - lowFraction;

  const threshold = loSpan + ((valleyBin + 0.5) / kde.length) * span;
  const lowPeak = loSpan + ((lowModeBin + 0.5) / kde.length) * span;
  const highPeak = loSpan + ((highModeBin + 0.5) / kde.length) * span;
  const separation = Math.max(0, highPeak - lowPeak);
  const normSeparation = isUnnormalizedArcsinh ? separation / span : separation;
  const smallerPeak = Math.min(lowModeVal, highModeVal);
  const valleyDepth = smallerPeak > 1e-12 ? clamp01(1 - minVal / smallerPeak) : 0;

  // Guard against the classic Logicle / Arcsinh Jacobian zero-pinch artifact:
  // when compensated zero-mean negative noise N(0, sigma) has sigma wider than the linear width near 0,
  // dy/dx peaks at 0 and splits the symmetric negative cloud into mirror lobes around raw 0 (-c*sigma vs +c*sigma).
  // Distinguish true Jacobian pinch (unimodal in raw space, high raw density between the peaks) from
  // genuinely bimodal baseline-subtracted distributions (e.g. neg=-150, pos=+300 with a deep raw-space valley).
  let isSymmetricZeroPinch = false;
  if (tx.type === 'logicle' || tx.type === 'hyperlog' || tx.type === 'arcsinh') {
    const rawLow = inverseTransformValue(lowPeak, tx);
    const rawHigh = inverseTransformValue(highPeak, tx);
    if (Number.isFinite(rawLow) && Number.isFinite(rawHigh)) {
      if (rawHigh <= 0) {
        isSymmetricZeroPinch = true;
      } else if (rawLow < 0 && rawHigh <= Math.abs(rawLow) * 2.5) {
        // Verify whether raw-space density actually has a valley between rawLow and rawHigh.
        // Partition [rawLow, rawHigh] into 3 equal raw-space thirds and compare middle vs outer thirds.
        const rawSpan = rawHigh - rawLow;
        const rawThird = rawSpan / 3;
        const midLo = rawLow + rawThird;
        const midHi = rawHigh - rawThird;
        const lowBandLo = rawLow - rawThird * 0.5;
        const lowBandHi = rawLow + rawThird * 0.5;
        const highBandLo = rawHigh - rawThird * 0.5;
        const highBandHi = rawHigh + rawThird * 0.5;
        let lowBandCount = 0;
        let midBandCount = 0;
        let highBandCount = 0;
        for (let i = 0; i < col.length; i++) {
          if (mask && !mask[i]) continue;
          const rv = col[i];
          if (!Number.isFinite(rv)) continue;
          if (rv >= lowBandLo && rv <= lowBandHi) lowBandCount++;
          if (rv > midLo && rv < midHi) midBandCount++;
          if (rv >= highBandLo && rv <= highBandHi) highBandCount++;
        }
        const minOuter = Math.min(lowBandCount, highBandCount);
        // True zero-pinch has raw middle density comparable to or exceeding the outer lobes;
        // a genuine baseline-subtracted bimodal control has a clear raw valley (mid < 0.55 * minOuter).
        if (minOuter <= 0 || midBandCount >= 0.55 * minOuter) {
          isSymmetricZeroPinch = true;
        }
      }
    }
  }

  const isBimodal =
    !isSymmetricZeroPinch &&
    normSeparation >= 0.14 &&
    valleyDepth >= 0.22 &&
    lowFraction >= 0.02 &&
    highFraction >= 0.02;

  return {
    threshold,
    separation,
    lowPeak,
    highPeak,
    valleyDepth,
    lowFraction,
    highFraction,
    isBimodal,
  };
}

/**
 * Data-fitted non-debris scatter polygon for any cell size or instrument voltage.
 * Detects a low-FSC debris valley when present and wraps the true cell envelope on FSC-A/SSC-A.
 */
function fitScatterCellsPolygon(
  xCol: Float32Array,
  yCol: Float32Array,
  mask: Uint8Array | null,
  xTx: TransformSpec,
  yTx: TransformSpec,
): {
  vertices: Array<[number, number]>;
  confidence: number;
  rationale: string;
} {
  const txX = transformColumn(xCol, xTx);
  const txY = transformColumn(yCol, yTx);
  const hX = bin1D(xCol, mask, { bins: 128, transform: xTx, range: [0, 1], kdeSigma: 2.0 });
  const kde = hX.kde;

  // Locate dominant cell mode (prefer non-origin peak if substantial, else global peak for small microbes)
  let globalMax = 0;
  let globalModeBin = 32;
  for (let i = 0; i < kde.length; i++) {
    if (kde[i] > globalMax) {
      globalMax = kde[i];
      globalModeBin = i;
    }
  }
  let cellModeBin = globalModeBin;
  let cellModeVal = globalMax;
  if (globalModeBin < 16) {
    let upperMax = 0;
    let upperBin = globalModeBin;
    for (let i = 16; i < kde.length; i++) {
      if (kde[i] > upperMax) {
        upperMax = kde[i];
        upperBin = i;
      }
    }
    if (upperMax >= globalMax * 0.35) {
      cellModeBin = upperBin;
      cellModeVal = upperMax;
    }
  }

  // Scan strictly left of the main cell mode for a low-FSC debris peak + valley
  let hasLowDebrisPeak = false;
  let debrisValleyX = 0.04;
  let valleyDepth = 0;
  if (cellModeBin >= 24) {
    let minBin = -1;
    let minVal = Infinity;
    const scanStart = 6;
    const scanEnd = Math.min(cellModeBin - 6, 44);
    for (let i = scanStart; i <= scanEnd; i++) {
      if (kde[i] < minVal) {
        minVal = kde[i];
        minBin = i;
      }
    }
    if (minBin > scanStart) {
      let leftPeak = 0;
      for (let i = 0; i < minBin; i++) {
        if (kde[i] > leftPeak) leftPeak = kde[i];
      }
      if (leftPeak > cellModeVal * 0.03 && minVal < leftPeak * 0.72 && minVal < cellModeVal * 0.35) {
        let total = 0;
        let lowMass = 0;
        for (let i = 0; i < kde.length; i++) {
          total += kde[i];
          if (i <= minBin) lowMass += kde[i];
        }
        const lowFrac = total > 0 ? lowMass / total : 0;
        if (lowFrac >= 0.015 && lowFrac <= 0.45) {
          hasLowDebrisPeak = true;
          debrisValleyX = (minBin + 0.5) / kde.length;
          valleyDepth = clamp01(1 - minVal / Math.max(1e-12, leftPeak));
        }
      }
    }
  }

  const allX = collectTransformedSorted(xCol, mask, xTx);
  const isSmallParticleCloud = cellModeBin < 12;
  const xMin = hasLowDebrisPeak
    ? clamp01(Math.max(0.03, Math.min(0.35, debrisValleyX)))
    : isSmallParticleCloud
      ? clamp01(Math.max(0, quantileSorted(allX, 0.005) - 0.002))
      : clamp01(Math.max(0.02, quantileSorted(allX, 0.015) - 0.015));

  const keptX: number[] = [];
  const keptY: number[] = [];
  for (let i = 0; i < txX.length; i++) {
    if (mask && mask[i] === 0) continue;
    const rawX = txX[i];
    const rawY = txY[i];
    if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) continue;
    const x = clamp01(rawX);
    const y = clamp01(rawY);
    if (x >= xMin) {
      keptX.push(x);
      keptY.push(y);
    }
  }
  if (keptX.length < 20) {
    const allY = collectTransformedSorted(yCol, mask, yTx);
    if (allX.length > 0 && allY.length > 0) {
      const fxMin = clamp01(quantileSorted(allX, 0.01) - 0.005);
      const fxMax = clamp01(Math.max(fxMin + 0.02, quantileSorted(allX, 0.99) + 0.01));
      const fyMin = clamp01(quantileSorted(allY, 0.01) - 0.005);
      const fyMax = clamp01(Math.max(fyMin + 0.02, quantileSorted(allY, 0.99) + 0.01));
      return {
        vertices: [
          [Number(fxMin.toFixed(4)), Number(fyMin.toFixed(4))],
          [Number(fxMax.toFixed(4)), Number(fyMin.toFixed(4))],
          [Number(fxMax.toFixed(4)), Number(fyMax.toFixed(4))],
          [Number(fxMin.toFixed(4)), Number(fyMax.toFixed(4))],
        ],
        confidence: 0.45,
        rationale: 'Empirical broad scatter envelope covering small/sparse cell cloud (review recommended).',
      };
    }
    return {
      vertices: [
        [0.0, 0.0],
        [1.0, 0.0],
        [1.0, 1.0],
        [0.0, 1.0],
      ],
      confidence: 0.35,
      rationale: 'Fallback broad scatter envelope (insufficient events for debris valley fit).',
    };
  }
  const sX = Float32Array.from(keptX).sort();
  const sY = Float32Array.from(keptY).sort();
  const xMax = clamp01(
    Math.max(xMin + (isSmallParticleCloud ? 0.02 : 0.15), quantileSorted(sX, 0.995) + (isSmallParticleCloud ? 0.01 : 0.03)),
  );
  const yMin = clamp01(
    Math.max(isSmallParticleCloud ? 0 : 0.01, quantileSorted(sY, 0.005) - (isSmallParticleCloud ? 0.005 : 0.02)),
  );
  const yMax = clamp01(
    Math.max(yMin + (isSmallParticleCloud ? 0.02 : 0.15), quantileSorted(sY, 0.995) + (isSmallParticleCloud ? 0.01 : 0.04)),
  );

  const conf = hasLowDebrisPeak
    ? Number(Math.min(0.97, 0.85 + 0.11 * valleyDepth).toFixed(2))
    : 0.86;
  return {
    vertices: [
      [Number(xMin.toFixed(4)), Number(yMin.toFixed(4))],
      [Number(xMax.toFixed(4)), Number(yMin.toFixed(4))],
      [Number(xMax.toFixed(4)), Number(yMax.toFixed(4))],
      [Number(xMin.toFixed(4)), Number(yMax.toFixed(4))],
    ],
    confidence: conf,
    rationale: hasLowDebrisPeak
      ? `Data-fitted scatter envelope excluding low-FSC debris below valley x=${xMin.toFixed(2)} (cell envelope x=[${xMin.toFixed(2)}, ${xMax.toFixed(2)}], y=[${yMin.toFixed(2)}, ${yMax.toFixed(2)}]).`
      : `Data-fitted scatter envelope hugging main cell cloud x=[${xMin.toFixed(2)}, ${xMax.toFixed(2)}], y=[${yMin.toFixed(2)}, ${yMax.toFixed(2)}].`,
  };
}

/**
 * Data-fitted diagonal singlet polygon along Area vs Height (FSC-A/FSC-H, SSC-A/SSC-H, PI-A/PI-H).
 * Finds the upper-mode H/A ridge slope and fits a robust upper-tail MAD band so doublets never widen the gate.
 */
function fitSingletDiagonalPolygon(
  xCol: Float32Array,
  yCol: Float32Array,
  mask: Uint8Array | null,
  xTx: TransformSpec,
  yTx: TransformSpec,
): {
  vertices: Array<[number, number]>;
  confidence: number;
  rationale: string;
} {
  const txX = transformColumn(xCol, xTx);
  const txY = transformColumn(yCol, yTx);

  const xs: number[] = [];
  const ys: number[] = [];
  const ratios: number[] = [];
  for (let i = 0; i < txX.length; i++) {
    if (mask && mask[i] === 0) continue;
    const rawX = txX[i];
    const rawY = txY[i];
    if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) continue;
    const x = clamp01(rawX);
    const y = clamp01(rawY);
    if (x > 0.03 && y > 0.01) {
      xs.push(x);
      ys.push(y);
      ratios.push(y / x);
    }
  }

  if (xs.length < 30) {
    return {
      vertices: [
        [0.08, 0.04],
        [0.95, 0.85],
        [0.90, 0.98],
        [0.04, 0.16],
      ],
      confidence: 0.72,
      rationale: 'Fallback diagonal singlet gate (too few events for ridge regression).',
    };
  }

  // Histogram ratios in [0.2, 2.0] (or dynamic empirical [p05, p95] when non-standard H/A scales fall outside)
  let rMin = 0.2;
  let rMax = 2.0;
  let inStdRange = 0;
  for (const r of ratios) {
    if (r >= rMin && r <= rMax) inStdRange++;
  }
  if (inStdRange < ratios.length * 0.25) {
    const sortedRatios = Float32Array.from(ratios).sort();
    const p05 = quantileSorted(sortedRatios, 0.05);
    const p95 = quantileSorted(sortedRatios, 0.95);
    rMin = Math.max(1e-4, p05 * 0.8);
    rMax = Math.max(rMin + 0.2, p95 * 1.2);
  }
  const nBins = 120;
  const hist = new Float64Array(nBins);
  for (const r of ratios) {
    if (r < rMin || r > rMax) continue;
    const b = Math.min(nBins - 1, Math.floor(((r - rMin) / (rMax - rMin)) * nBins));
    hist[b] += 1;
  }
  // Light 3-tap smoothing
  const smooth = new Float64Array(nBins);
  let maxH = 0;
  let globalModeBin = Math.floor(nBins * 0.45);
  for (let i = 0; i < nBins; i++) {
    const v =
      (i > 0 ? hist[i - 1] * 0.25 : 0) +
      hist[i] * 0.5 +
      (i < nBins - 1 ? hist[i + 1] * 0.25 : 0);
    smooth[i] = v;
    if (v > maxH) {
      maxH = v;
      globalModeBin = i;
    }
  }
  if (maxH <= 0) {
    return {
      vertices: [
        [0.02, 0.02],
        [0.98, 0.02],
        [0.98, 0.98],
        [0.02, 0.98],
      ],
      confidence: 0.4,
      rationale: 'Could not identify a singlet H/A diagonal ridge — broad fallback gate (review recommended).',
    };
  }
  // Prefer the highest-ratio local peak with at least 35% of max density (singlets have higher H/A than doublets)
  let ridgeBin = globalModeBin;
  for (let i = nBins - 2; i >= 1; i--) {
    if (smooth[i] >= maxH * 0.35 && smooth[i] >= smooth[i - 1] && smooth[i] >= smooth[i + 1]) {
      ridgeBin = i;
      break;
    }
  }
  const slope = rMin + ((ridgeBin + 0.5) / nBins) * (rMax - rMin);
  const invNorm = 1 / Math.hypot(1, slope);

  // Perpendicular residuals around the singlet ridge
  const res: number[] = [];
  const ridgeX: number[] = [];
  for (let i = 0; i < xs.length; i++) {
    const d = (ys[i] - slope * xs[i]) * invNorm;
    if (Math.abs(d) < 0.25) {
      res.push(d);
    }
  }
  res.sort((a, b) => a - b);
  const medD = res.length > 0 ? res[Math.floor(res.length * 0.5)] : 0;
  // Estimate clean singlet spread from upper half (d >= medD) so doublets below the ridge don't inflate width
  const upperAbs: number[] = [];
  for (const d of res) {
    if (d >= medD) upperAbs.push(d - medD);
  }
  upperAbs.sort((a, b) => a - b);
  const madUpper = upperAbs.length > 5 ? upperAbs[Math.floor(upperAbs.length * 0.5)] : 0.015;
  const sigma = 1.4826 * madUpper;
  const halfWidthPerp = Math.max(0.032, Math.min(0.11, 3.5 * sigma));
  const dy = halfWidthPerp * Math.hypot(1, slope);
  const intercept = medD * Math.hypot(1, slope);

  for (let i = 0; i < xs.length; i++) {
    const d = (ys[i] - slope * xs[i]) * invNorm - medD;
    if (Math.abs(d) <= halfWidthPerp * 1.4) ridgeX.push(xs[i]);
  }
  const sRidgeX = Float32Array.from(ridgeX.length >= 10 ? ridgeX : xs).sort();
  const xLo = clamp01(Math.max(0.02, quantileSorted(sRidgeX, 0.004) - 0.02));
  const xHi = clamp01(Math.min(0.99, quantileSorted(sRidgeX, 0.996) + 0.02));

  const yAt = (x: number, delta: number) => clamp01(slope * x + intercept + delta);
  const vertices: Array<[number, number]> = [
    [Number(xLo.toFixed(4)), Number(yAt(xLo, -dy).toFixed(4))],
    [Number(xHi.toFixed(4)), Number(yAt(xHi, -dy).toFixed(4))],
    [Number(xHi.toFixed(4)), Number(yAt(xHi, dy).toFixed(4))],
    [Number(xLo.toFixed(4)), Number(yAt(xLo, dy).toFixed(4))],
  ];

  const tightness = clamp01(1 - sigma / 0.08);
  const confidence = Number((0.86 + 0.1 * tightness).toFixed(2));
  return {
    vertices,
    confidence,
    rationale: `Data-fitted diagonal singlet ridge (H/A slope=${slope.toFixed(2)}, ±${dy.toFixed(3)} band) removing off-diagonal doublets.`,
  };
}

/**
 * Data-fitted lymphocyte low-SSC polygon when SSC-A separates lymphoid vs myeloid/granulocyte populations.
 */
function fitLymphocyteScatterPolygon(
  xCol: Float32Array,
  yCol: Float32Array,
  mask: Uint8Array | null,
  xTx: TransformSpec,
  yTx: TransformSpec,
): {
  vertices: Array<[number, number]>;
  confidence: number;
  rationale: string;
} {
  const txX = transformColumn(xCol, xTx);
  const txY = transformColumn(yCol, yTx);
  const sscSplit = detectBimodalThreshold(yCol, mask, yTx);

  const yCut = sscSplit.isBimodal ? sscSplit.threshold : 0.98;
  const lx: number[] = [];
  const ly: number[] = [];
  for (let i = 0; i < txX.length; i++) {
    if (mask && mask[i] === 0) continue;
    const rawX = txX[i];
    const rawY = txY[i];
    if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) continue;
    const x = clamp01(rawX);
    const y = clamp01(rawY);
    if (y <= yCut) {
      lx.push(x);
      ly.push(y);
    }
  }
  const sX = Float32Array.from(lx.length >= 20 ? lx : []).sort();
  const sY = Float32Array.from(ly.length >= 20 ? ly : []).sort();
  if (sX.length < 20) {
    return {
      vertices: [
        [0.15, 0.02],
        [0.60, 0.02],
        [0.60, 0.30],
        [0.15, 0.30],
      ],
      confidence: 0.78,
      rationale: 'Fallback lymphoid scatter gate.',
    };
  }
  const xMin = clamp01(Math.max(0.02, quantileSorted(sX, 0.008) - 0.02));
  const xMax = clamp01(Math.min(0.98, quantileSorted(sX, 0.992) + 0.03));
  const yMin = clamp01(Math.max(0.01, quantileSorted(sY, 0.005) - 0.015));
  const yMax = sscSplit.isBimodal
    ? clamp01(yCut)
    : clamp01(Math.min(0.98, quantileSorted(sY, 0.995) + 0.02));

  return {
    vertices: [
      [Number(xMin.toFixed(4)), Number(yMin.toFixed(4))],
      [Number(xMax.toFixed(4)), Number(yMin.toFixed(4))],
      [Number(xMax.toFixed(4)), Number(yMax.toFixed(4))],
      [Number(xMin.toFixed(4)), Number(yMax.toFixed(4))],
    ],
    confidence: sscSplit.isBimodal
      ? Number(Math.min(0.95, 0.84 + 0.1 * sscSplit.valleyDepth).toFixed(2))
      : 0.82,
    rationale: sscSplit.isBimodal
      ? `Data-fitted low-SSC lymphoid cluster separated at SSC valley y=${yMax.toFixed(2)}.`
      : `Unimodal SSC distribution — fitted lymphoid envelope around active cell cloud (y<=${yMax.toFixed(2)}).`,
  };
}

/**
 * Compute the (1 - maxAllowedPct/100) quantile display threshold from an FMO or unstained control.
 * When `parentMask` or `parentGates` + `parentGateId` is supplied, evaluates parent cleanup/lineage
 * gates on the control dataset first so debris, doublets, and dead cells do not bias the cutoff.
 */
function computeControlThreshold(
  control: FcsDataset | undefined,
  channelName: string,
  tx: TransformSpec,
  maxAllowedPct = 1.0,
  options: {
    parentMask?: Uint8Array | null;
    parentGates?: readonly GateNode[];
    parentGateId?: string | null;
    transforms?: Record<string, TransformSpec>;
  } = {},
): number | undefined {
  if (!control) return undefined;
  const idx = resolveChannelIndex(control, channelName);
  if (idx < 0) return undefined;

  let ctrlMask = options.parentMask ?? null;
  if (!ctrlMask && options.parentGates && options.parentGates.length > 0 && options.parentGateId) {
    // Collect ancestor chain of parentGateId so only relevant parent gates are evaluated on the control
    const byId = new Map(options.parentGates.map((g) => [g.id, g]));
    const needed: GateNode[] = [];
    const seen = new Set<string>();
    const collect = (id: string) => {
      if (seen.has(id)) return;
      const g = byId.get(id);
      if (!g) return;
      seen.add(id);
      if (g.parentId) collect(g.parentId);
      if (g.type === 'boolean') {
        for (const r of g.refs) collect(r);
      }
      needed.push(g);
    };
    collect(options.parentGateId);
    if (needed.length > 0) {
      try {
        const ev = evaluateGateDag(control, needed, { transforms: options.transforms });
        // Walk backward up parentId chain to pick the deepest populated ancestor (>= 20 events)
        // so unstained/upstream-FMO controls still exclude debris/doublets/dead cells.
        let cursor: string | null = options.parentGateId;
        const visitedWalk = new Set<string>();
        while (cursor && !visitedWalk.has(cursor)) {
          visitedWalk.add(cursor);
          const m = ev.masks.get(cursor);
          const cnt = ev.counts.get(cursor) ?? 0;
          if (m && cnt >= 20) {
            ctrlMask = m;
            break;
          }
          cursor = byId.get(cursor)?.parentId ?? null;
        }
      } catch {
        // Control may lack an upstream lineage channel; try evaluating cleanup-only ancestors if possible
        const cleanupNeeded = needed.filter((g) => {
          if (g.type === 'boolean') return false;
          const xOk = resolveChannelIndex(control, g.xChannel) >= 0;
          const yOk = g.type === 'range' || resolveChannelIndex(control, g.yChannel) >= 0;
          return xOk && yOk;
        });
        const validSet = new Set(cleanupNeeded.map((g) => g.id));
        const safeSub = cleanupNeeded.filter((g) => !g.parentId || g.parentId === 'root' || validSet.has(g.parentId));
        if (safeSub.length > 0) {
          try {
            const ev = evaluateGateDag(control, safeSub, { transforms: options.transforms });
            for (let i = ev.order.length - 1; i >= 0; i--) {
              const gid = ev.order[i];
              const m = ev.masks.get(gid);
              const cnt = ev.counts.get(gid) ?? 0;
              if (m && cnt >= 20) {
                ctrlMask = m;
                break;
              }
            }
          } catch {
            // Fall back to ungated control
          }
        }
      }
    }
  }

  const sorted = collectTransformedSorted(control.columns[idx], ctrlMask, tx);
  if (sorted.length < 20) return undefined;
  return quantileSorted(sorted, Math.max(0.5, Math.min(0.999, 1 - maxAllowedPct / 100)));
}

const CYTOF_BIO_STAIN_RE =
  /(?:^|[^a-z0-9])(?:cd\d+|hla[\s_-]*dr|foxp3|ccr\d+|cxcr\d+|il[\s_-]*\d+|ifn|tnf|pd[\s_-]*1|ctla|tim[\s_-]*3|lag[\s_-]*3|ki[\s_-]*67|igm|igd|igg|tcr|bcr|ps6|perk|pstat|pplc|pnfkb|akt|mapk|s6|erk|stat|nfkb|creb|zap|slp|gata|tbet|ror|bcl|granz|perf|ic[o0]s|klrg|nkg|siglec|ly6|f4\/80|mhc|b220|thy1|nk1)/i;

function isScatterOrMetaChannel(ch: ChannelMeta, modality?: string): boolean {
  const nameLower = ch.name.trim().toLowerCase();
  const stainTrim = ch.stain.trim();
  const combined = `${ch.name} ${ch.stain}`.toLowerCase();
  if (/^cluster_/i.test(nameLower)) return true;
  if (
    /^(?:time|hdr-?t|event[\s_-]*#|event[\s_-]*num(?:ber)?|event[\s_-]*id|event[\s_-]*length|cell[\s_-]*length|bead[\s_-]*dist|file[\s_-]*num(?:ber)?|index|sample[\s_-]*id|center|offset|width|residual|tof|barcode)/i.test(
      nameLower,
    )
  ) {
    return true;
  }
  if (
    /(?:^|[^a-z0-9])(?:fsc|ssc|fs|ss|time|hdr-?t|event[\s_-]*length|cell[\s_-]*length|bead[\s_-]*dist|file[\s_-]*num(?:ber)?|event[\s_-]*#|center|offset|width|residual|autofluorescence|tof|barcode)(?:$|[^a-z0-9])/i.test(
      combined,
    ) ||
    // Match standalone AF (autofluorescence) ONLY when NOT followed by Alexa Fluor wavelength digits (e.g. AF-488, AF 647)
    /(?:^|[^a-z0-9])af(?![\s_-]*\d{3})(?:$|[^a-z0-9])/i.test(combined)
  ) {
    return true;
  }
  // Exclude CyTOF mass-tag barcodes (BC1..BC7, Pd102..110), DNA/Iridium, Ba138/BCKG190 contaminants, and EQ calibration beads
  if (
    /(?:^|[^a-z0-9])(?:bc\d+|pd10[24568](?:d[id])?|pd110(?:d[id])?|10[24568]pd|110pd)(?:$|[^a-z0-9])/i.test(
      combined,
    ) &&
    !CYTOF_BIO_STAIN_RE.test(stainTrim)
  ) {
    return true;
  }
  if (
    /(?:^|[^a-z0-9])(?:ir191(?:d[id])?|191ir|ir193(?:d[id])?|193ir|ba138(?:d[id])?|138ba|bckg\d*(?:d[id])?|190bckg|xe131(?:d[id])?|131xe|pb208(?:d[id])?|208pb)(?:$|[^a-z0-9])/i.test(
      combined,
    ) ||
    (modality === 'cytof' && /(?:^|[^a-z0-9])dna(?:[\s_-]*[12])?(?:$|[^a-z0-9])/i.test(combined))
  ) {
    return true;
  }
  if (
    /(?:^|[^a-z0-9])(?:ce14[02](?:d[id])?|14[02]ce|eu15[13](?:d[id])?|15[13]eu|ho165(?:d[id])?|165ho|lu175(?:d[id])?|175lu)(?:$|[^a-z0-9])/i.test(
      combined,
    )
  ) {
    if (/(?:ce14[02]|14[02]ce)/i.test(combined) && !CYTOF_BIO_STAIN_RE.test(stainTrim)) {
      return true;
    }
    const stainIsBareOrBead =
      stainTrim.length === 0 ||
      stainTrim.toLowerCase() === ch.name.trim().toLowerCase() ||
      /(?:^|[^a-z0-9])(?:bead\w*|eq\d*|norm\w*)(?:$|[^a-z0-9])/i.test(stainTrim) ||
      /^\(?[a-z]{1,2}\d{2,3}\)?d?[id]?$/i.test(stainTrim) ||
      /^\d{2,3}[a-z]{1,2}$/i.test(stainTrim);
    if (stainIsBareOrBead) return true;
  }
  return false;
}

function isViabilityChannel(ch: ChannelMeta): boolean {
  const n = (ch.stain + ' ' + ch.name).toLowerCase();
  return /(?:^|[^a-z0-9])(?:live\/?dead|viab\w*|zombie|fvs\d*|cisplatin|pt19[458](?:di)?|19[458]pt|rh103(?:di)?|103rh|aqua[\s_-]*amine|fixable[\s_-]*aqua|near[\s_-]*ir|efluor[\s_-]*(?:780|506|450)|sytox|draq7|7-?aad|dead|fixable[\s_-]*viab\w*|l\/d)(?:$|[^a-z0-9])/i.test(
    n,
  );
}

function slugId(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 28);
}

/**
 * FMO (Fluorescence Minus One) boundary validator:
 * evaluates a gate or threshold on an FMO control dataset to verify spillover leakage <= maxAllowedPct.
 */
export function checkFmoBoundary(options: {
  fmoDataset: FcsDataset;
  gate: GateNode;
  allGates?: readonly GateNode[];
  channel?: string;
  maxAllowedPct?: number;
  transforms?: Record<string, TransformSpec>;
}): FmoValidationResult {
  const { fmoDataset, gate } = options;
  const maxAllowedPct = options.maxAllowedPct ?? 1.0;

  // Evaluate ONLY the target gate and its required ancestor/reference subgraph so unrelated workspace
  // gates (e.g. sample-local Cluster_* gates or panel channels absent from the FMO tube) never crash FMO checks.
  const evalGates: GateNode[] = [];
  if (options.allGates && options.allGates.length > 0) {
    const byId = new Map(options.allGates.map((g) => [g.id, g]));
    byId.set(gate.id, gate);
    const seen = new Set<string>();
    const collect = (id: string) => {
      if (seen.has(id)) return;
      const g = byId.get(id);
      if (!g) return;
      seen.add(id);
      if (g.parentId && g.parentId !== 'root') collect(g.parentId);
      if (g.type === 'boolean') {
        for (const r of g.refs) collect(r);
      }
      evalGates.push(g);
    };
    collect(gate.id);
  } else {
    evalGates.push(gate);
  }

  const res = evaluateGateDag(fmoDataset, evalGates, { transforms: options.transforms });

  const fmoPositiveCount = res.counts.get(gate.id) ?? 0;
  const fmoTotalCount =
    gate.parentId && gate.parentId !== 'root'
      ? res.counts.get(gate.parentId) ?? 0
      : fmoDataset.eventCount;

  const targetChannel =
    options.channel ?? (gate.type !== 'boolean' ? gate.xChannel : '');

  if (fmoTotalCount === 0) {
    return {
      gateId: gate.id,
      channel: targetChannel,
      fmoPositiveCount: 0,
      fmoTotalCount: 0,
      fmoLeakagePct: Number.NaN,
      maxAllowedPct,
      passed: false,
      suggestedThresholdRaw: undefined,
      suggestedThresholdDisplay: undefined,
      message: `FMO check FAILED: 0 events in parent population for ${targetChannel || gate.name} — cannot verify boundary leakage.`,
    };
  }

  const fmoLeakagePct = (fmoPositiveCount / fmoTotalCount) * 100;
  const passed = fmoTotalCount > 0 && fmoLeakagePct <= maxAllowedPct;

  let suggestedThresholdDisplay: number | undefined;
  let suggestedThresholdRaw: number | undefined;

  const chIdx = targetChannel ? resolveChannelIndex(fmoDataset, targetChannel) : -1;
  if (chIdx >= 0) {
    const parentMask =
      gate.parentId && gate.parentId !== 'root' ? res.masks.get(gate.parentId) ?? null : null;
    const rawCol = fmoDataset.columns[chIdx];
    const ch = fmoDataset.channels[chIdx];
    let gateAxisTx: TransformSpec | undefined;
    if (gate.type !== 'boolean') {
      if (resolveChannelIndex(fmoDataset, gate.xChannel) === chIdx && gate.xTransform) {
        gateAxisTx = gate.xTransform;
      } else if (
        'yChannel' in gate &&
        resolveChannelIndex(fmoDataset, gate.yChannel) === chIdx &&
        gate.yTransform
      ) {
        gateAxisTx = gate.yTransform;
      }
    }
    const tx =
      gateAxisTx ??
      getOwn(options.transforms, ch.name) ??
      getOwn(options.transforms, targetChannel) ??
      defaultTransformForChannel(ch, fmoDataset.modality);
    const vals: number[] = [];
    for (let i = 0; i < fmoDataset.eventCount; i++) {
      if (parentMask && !parentMask[i]) continue;
      const v = rawCol[i];
      if (Number.isFinite(v)) vals.push(v);
    }
    if (vals.length > 0) {
      vals.sort((a, b) => a - b);
      const q = Math.max(0.5, Math.min(0.999, 1 - maxAllowedPct / 100));
      // Use Math.ceil so applying a >= threshold satisfies <= maxAllowedPct even on small parent counts
      suggestedThresholdRaw = vals[Math.min(vals.length - 1, Math.ceil(q * (vals.length - 1)))];
      suggestedThresholdDisplay = forwardTransformValue(suggestedThresholdRaw, tx);
    }
  }

  return {
    gateId: gate.id,
    channel: targetChannel,
    fmoPositiveCount,
    fmoTotalCount,
    fmoLeakagePct: Number(fmoLeakagePct.toFixed(3)),
    maxAllowedPct,
    passed,
    suggestedThresholdRaw,
    suggestedThresholdDisplay,
    message: passed
      ? `FMO check PASSED: ${fmoLeakagePct.toFixed(2)}% positive leakage in ${targetChannel || gate.name} (<= ${maxAllowedPct}%)${fmoTotalCount < 20 ? ` [low event count: ${fmoTotalCount}]` : ''}.`
      : `FMO check WARNING: ${fmoLeakagePct.toFixed(2)}% positive leakage in ${targetChannel || gate.name} (> ${maxAllowedPct}%). Suggested display cutoff >= ${suggestedThresholdDisplay?.toFixed(3) ?? 'N/A'}.`,
  };
}

/**
 * Data-fitted, panel-agnostic Auto-Gate proposer:
 * fits scatter/singlet cleanup boundaries directly to the sample's cell cloud and diagonal ridge,
 * supports optional FMO/unstained threshold anchoring, handles CyTOF/Cell-Cycle/Bead/Immune hierarchies,
 * and automatically discovers bimodal/quadrant gates across arbitrary non-immune marker panels.
 */
export function proposeGatingStrategy(
  dataset: FcsDataset,
  options: {
    transforms?: Record<string, TransformSpec>;
    rootMask?: Uint8Array | null;
    unstainedDataset?: FcsDataset;
    fmoDatasets?: Record<string, FcsDataset>;
  } = {},
): ProposedGate[] {
  if (dataset.eventCount === 0 || dataset.channels.length === 0) {
    return [];
  }

  // Deterministically stride-subsample very large datasets (>200k events) to 100k events for
  // threshold/polygon fitting, then evaluate exact final gate counts on the full dataset once at the end.
  const SUBSAMPLE_THRESHOLD = 200_000;
  const SUBSAMPLE_TARGET = 100_000;
  const fullRootMask = options.rootMask ?? null;
  let fullRootCount = dataset.eventCount;
  if (fullRootMask) {
    fullRootCount = 0;
    for (let i = 0; i < dataset.eventCount; i++) if (fullRootMask[i]) fullRootCount++;
  }
  if (fullRootCount === 0) {
    return [];
  }

  let workDataset = dataset;
  let workRootMask: Uint8Array | null = fullRootMask;
  const didSubsample = dataset.eventCount > SUBSAMPLE_THRESHOLD && fullRootCount > SUBSAMPLE_TARGET;
  if (didSubsample) {
    const step = dataset.eventCount / SUBSAMPLE_TARGET;
    const sampleIdx = new Uint32Array(SUBSAMPLE_TARGET);
    for (let k = 0; k < SUBSAMPLE_TARGET; k++) {
      sampleIdx[k] = Math.min(dataset.eventCount - 1, Math.floor(k * step));
    }
    const subCols = dataset.columns.map((col) => {
      const sub = new Float32Array(SUBSAMPLE_TARGET);
      for (let k = 0; k < SUBSAMPLE_TARGET; k++) sub[k] = col[sampleIdx[k]];
      return sub;
    });
    workDataset = {
      ...dataset,
      eventCount: SUBSAMPLE_TARGET,
      columns: subCols,
    };
    if (fullRootMask) {
      const subMask = new Uint8Array(SUBSAMPLE_TARGET);
      for (let k = 0; k < SUBSAMPLE_TARGET; k++) subMask[k] = fullRootMask[sampleIdx[k]];
      workRootMask = subMask;
    }
  }

  const proposed: ProposedGate[] = [];
  const builtGates: GateNode[] = [];
  const usedGateIds = new Set<string>();
  const coveredChannels = new Set<string>();
  const txMemo = new Map<string, TransformSpec>();
  const fittedCytofTransforms = new Map<string, TransformSpec>();

  const uniqueGateId = (base: string): string => {
    const safe = base || 'ai_gate';
    if (!usedGateIds.has(safe)) {
      usedGateIds.add(safe);
      return safe;
    }
    let idx = 2;
    while (usedGateIds.has(`${safe}_${idx}`)) idx++;
    const next = `${safe}_${idx}`;
    usedGateIds.add(next);
    return next;
  };

  const getCh = (query: string): ChannelMeta | undefined => {
    const idx = resolveChannelIndex(workDataset, query);
    return idx >= 0 ? workDataset.channels[idx] : undefined;
  };

  const getTx = (ch: ChannelMeta): TransformSpec => {
    const cached = txMemo.get(ch.name);
    if (cached) return cached;
    const explicit = getOwn(options.transforms, ch.name);
    if (explicit) {
      txMemo.set(ch.name, explicit);
      return explicit;
    }
    const baseTx = defaultTransformForChannel(ch, workDataset.modality);
    if (workDataset.modality === 'cytof' && !ch.isScatterOrTime) {
      const fittedTx = defaultTransformForChannel(
        ch,
        workDataset.modality,
        workDataset.columns[ch.index - 1],
      );
      if (JSON.stringify(fittedTx) !== JSON.stringify(baseTx)) {
        fittedCytofTransforms.set(ch.name, fittedTx);
      }
      txMemo.set(ch.name, fittedTx);
      return fittedTx;
    }
    txMemo.set(ch.name, baseTx);
    return baseTx;
  };

  const fmoFor = (ch: ChannelMeta): FcsDataset | undefined => {
    if (!options.fmoDatasets) return undefined;
    const direct =
      getOwn(options.fmoDatasets, ch.name) ??
      (ch.stain ? getOwn(options.fmoDatasets, ch.stain) : undefined) ??
      Object.entries(options.fmoDatasets).find(
        ([k]) =>
          k.toLowerCase() === ch.name.toLowerCase() ||
          (ch.stain && k.toLowerCase() === ch.stain.toLowerCase()),
      )?.[1];
    if (direct) return direct;
    const targetIdx = ch.index - 1;
    for (const [k, fmoDs] of Object.entries(options.fmoDatasets)) {
      if (resolveChannelIndex(workDataset, k) === targetIdx) {
        return fmoDs;
      }
    }
    return undefined;
  };

  const anchoredThreshold = (
    ch: ChannelMeta,
    parentGateId: string | null,
    split: BimodalSplit,
  ): { threshold: number; anchoredBy?: string; anchorSource?: 'fmo' | 'unstained' } => {
    const tx = getTx(ch);
    const fmoCut = computeControlThreshold(fmoFor(ch), ch.name, tx, 1.0, {
      parentGates: builtGates,
      parentGateId,
      transforms: options.transforms,
    });
    if (fmoCut !== undefined) {
      return {
        threshold: clamp01(Math.max(split.threshold, fmoCut)),
        anchoredBy: `FMO P99 (${fmoCut.toFixed(2)})`,
        anchorSource: 'fmo',
      };
    }
    const unstainedCut = computeControlThreshold(options.unstainedDataset, ch.name, tx, 1.0, {
      parentGates: builtGates,
      parentGateId,
      transforms: options.transforms,
    });
    if (unstainedCut !== undefined && !split.isBimodal) {
      return {
        threshold: clamp01(unstainedCut),
        anchoredBy: `Unstained P99 (${unstainedCut.toFixed(2)})`,
        anchorSource: 'unstained',
      };
    }
    return { threshold: clamp01(split.threshold) };
  };

  /**
   * Assess whether a fluorescence channel has a genuine positive population (bimodal, control-anchored
   * with real positive excess, or unimodal bright positive like a purified CAR-T product) vs unimodal
   * background negative (like an unstained control or unexpressed marker).
   */
  const assessMarkerState = (
    ch: ChannelMeta,
    mask: Uint8Array | null,
    split: BimodalSplit,
    threshold: number,
    anchoredBy?: string,
  ): {
    mode: 'bimodal' | 'unimodal_positive' | 'unimodal_negative';
    confidence: number;
    p02: number;
    p98: number;
    posFractionAboveCut: number;
  } => {
    const sorted = collectTransformedSorted(workDataset.columns[ch.index - 1], mask, getTx(ch));
    const p02 = quantileSorted(sorted, 0.02);
    const p50 = quantileSorted(sorted, 0.5);
    const p98 = quantileSorted(sorted, 0.98);
    let aboveCut = 0;
    for (let i = 0; i < sorted.length; i++) {
      if (sorted[i] >= threshold) aboveCut++;
    }
    const posFractionAboveCut = sorted.length > 0 ? aboveCut / sorted.length : 0;

    if (split.isBimodal) {
      const quality = split.valleyDepth * 0.65 + Math.min(1, split.separation / 0.45) * 0.35;
      const conf = Number(Math.min(0.96, Math.max(0.65, 0.72 + 0.24 * quality)).toFixed(2));
      return { mode: 'bimodal', confidence: conf, p02, p98, posFractionAboveCut };
    }
    if (anchoredBy && posFractionAboveCut >= 0.03) {
      return {
        mode: 'bimodal',
        confidence: Number(Math.min(0.84, 0.65 + 0.2 * Math.min(1, posFractionAboveCut * 3)).toFixed(2)),
        p02,
        p98,
        posFractionAboveCut,
      };
    }
    // Unimodal bright positive population (e.g. purified CD3+ or CD8+ CAR-T where almost all cells are bright+)
    if (sorted.length >= 20 && p02 >= 0.35 && p50 >= 0.48) {
      return { mode: 'unimodal_positive', confidence: 0.62, p02, p98, posFractionAboveCut };
    }
    return { mode: 'unimodal_negative', confidence: 0.3, p02, p98, posFractionAboveCut };
  };

  // Incremental DAG evaluation cache: O(G * N) instead of O(G^2 * N)
  const rootMask = workRootMask;
  let rootCount = workDataset.eventCount;
  if (rootMask) {
    rootCount = 0;
    for (let i = 0; i < workDataset.eventCount; i++) if (rootMask[i]) rootCount++;
  }
  if (rootCount === 0) {
    return [];
  }
  const incMasks = new Map<string, Uint8Array>();
  const incCounts = new Map<string, number>([['root', rootCount]]);
  const incGetColumn = createColumnAccessor(workDataset, options.transforms);

  const normalizeProposedGate = (g: GateNode): GateNode => {
    let out: GateNode = g;
    if (out.type === 'rectangle') {
      let xMin = out.xMin;
      let xMax = out.xMax;
      let yMin = out.yMin;
      let yMax = out.yMax;
      if (Number.isFinite(xMin) && Number.isFinite(xMax) && xMin >= xMax) {
        if (xMax >= 0.01) {
          xMin = Number(Math.max(0, xMax - 0.01).toFixed(6));
        } else {
          xMax = Number(Math.min(1, xMin + 0.01).toFixed(6));
        }
      }
      if (Number.isFinite(yMin) && Number.isFinite(yMax) && yMin >= yMax) {
        if (yMax >= 0.01) {
          yMin = Number(Math.max(0, yMax - 0.01).toFixed(6));
        } else {
          yMax = Number(Math.min(1, yMin + 0.01).toFixed(6));
        }
      }
      if (xMin !== out.xMin || xMax !== out.xMax || yMin !== out.yMin || yMax !== out.yMax) {
        out = { ...out, xMin, xMax, yMin, yMax };
      }
    } else if (out.type === 'range') {
      let min = out.min;
      let max = out.max;
      if (Number.isFinite(min) && Number.isFinite(max) && min >= max) {
        if (max >= 0.01) min = Number(Math.max(0, max - 0.01).toFixed(6));
        else max = Number(Math.min(1, min + 0.01).toFixed(6));
        out = { ...out, min, max };
      }
    }
    if (out.type !== 'boolean' && fittedCytofTransforms.size > 0) {
      const fx = !out.xTransform ? fittedCytofTransforms.get(out.xChannel) : undefined;
      const fy =
        'yChannel' in out && !out.yTransform ? fittedCytofTransforms.get(out.yChannel) : undefined;
      if (fx || fy) {
        out = {
          ...out,
          ...(fx ? { xTransform: fx } : {}),
          ...(fy ? { yTransform: fy } : {}),
        };
      }
    }
    return out;
  };

  const register = (gate: GateNode, confidence: number, rationale: string): Uint8Array => {
    const dedupId = uniqueGateId(gate.id);
    const normalized = normalizeProposedGate(dedupId === gate.id ? gate : { ...gate, id: dedupId });
    builtGates.push(normalized);
    const parentMask = normalized.parentId ? incMasks.get(normalized.parentId) ?? rootMask : rootMask;
    const { mask, count } = evaluateSingleGate(
      workDataset.eventCount,
      normalized,
      parentMask,
      incMasks,
      incGetColumn,
    );
    incMasks.set(normalized.id, mask);
    incCounts.set(normalized.id, count);
    const parentCount = normalized.parentId
      ? incCounts.get(normalized.parentId) ?? workDataset.eventCount
      : incCounts.get('root') ?? workDataset.eventCount;
    proposed.push({
      gate: {
        ...normalized,
        metadata: {
          confidence,
          rationale,
          proposedBy: 'ai',
        },
      },
      confidence,
      rationale,
      estimatedCount: count,
      estimatedPctParent: parentCount > 0 ? Number(((count / parentCount) * 100).toFixed(2)) : 0,
    });
    return mask;
  };

  const finalizeProposed = (): ProposedGate[] => {
    if (!didSubsample || proposed.length === 0) return proposed;
    const exactEval = evaluateGateDag(
      dataset,
      proposed.map((p) => p.gate),
      { transforms: options.transforms, rootMask: fullRootMask },
    );
    const exactRoot = exactEval.counts.get('root') ?? dataset.eventCount;
    for (const p of proposed) {
      const count = exactEval.counts.get(p.gate.id) ?? 0;
      const parentCount = p.gate.parentId
        ? (exactEval.counts.get(p.gate.parentId) ?? exactRoot)
        : exactRoot;
      p.estimatedCount = count;
      p.estimatedPctParent =
        parentCount > 0 ? Number(((count / parentCount) * 100).toFixed(2)) : 0;
    }
    return proposed;
  };

  const discoverGenericMarkerGates = (
    parentId: string | null,
    parentMask: Uint8Array | null,
    yRefChannel?: ChannelMeta,
    maxGates = 6,
    strictExtraMode = false,
  ): void => {
    // Identify detector prefixes that have an Area (-A) channel so duplicate -H/-W fluorescence channels are skipped
    const areaPrefixes = new Set<string>();
    for (const ch of dataset.channels) {
      const m = ch.name.trim().match(/^(.+)-A$/i);
      if (m) areaPrefixes.add(m[1].toLowerCase());
    }

    const candidates: Array<{
      ch: ChannelMeta;
      split: BimodalSplit;
      threshold: number;
      anchoredBy?: string;
      score: number;
    }> = [];

    for (const ch of workDataset.channels) {
      if (coveredChannels.has(ch.name)) continue;
      if (isScatterOrMetaChannel(ch, workDataset.modality) || isViabilityChannel(ch)) continue;
      // Skip duplicate -H / -W fluorescence channels when a corresponding -A channel exists
      const hwMatch = ch.name.trim().match(/^(.+)-[HW]$/i);
      if (hwMatch && areaPrefixes.has(hwMatch[1].toLowerCase())) continue;

      const col = workDataset.columns[ch.index - 1];
      const split = detectBimodalThreshold(col, parentMask, getTx(ch));
      const { threshold, anchoredBy, anchorSource } = anchoredThreshold(ch, parentId, split);

      if (strictExtraMode) {
        // Post-canonical discovery for clearly bimodal non-canonical markers (e.g. CAR-GFP in a PBMC/CAR-T panel)
        if (
          !split.isBimodal ||
          split.valleyDepth < 0.4 ||
          split.lowFraction < 0.08 ||
          split.highFraction < 0.08
        ) {
          continue;
        }
      }

      let accept = split.isBimodal;
      if (!accept && anchoredBy) {
        // Require genuine positive excess above unstained/FMO control (not ~1% background noise)
        const sorted = collectTransformedSorted(col, parentMask, getTx(ch));
        let posAbove = 0;
        for (let i = 0; i < sorted.length; i++) {
          if (sorted[i] >= threshold) posAbove++;
        }
        const posFrac = sorted.length > 0 ? posAbove / sorted.length : 0;
        accept = anchorSource === 'fmo' ? posFrac >= 0.02 : posFrac >= 0.03;
      }

      if (accept) {
        const score = split.isBimodal
          ? split.valleyDepth * 0.65 + Math.min(1, split.separation / 0.45) * 0.35
          : 0.45;
        candidates.push({ ch, split, threshold, anchoredBy, score });
      }
    }

    candidates.sort((a, b) => b.score - a.score);
    if (candidates.length === 0) return;

    // Pair the top 2 strongly bimodal markers into a 2D quadrant gate when both have clean separation
    let startIdx = 0;
    if (
      !strictExtraMode &&
      candidates.length >= 2 &&
      candidates[0].split.isBimodal &&
      candidates[1].split.isBimodal
    ) {
      const a = candidates[0];
      const b = candidates[1];
      const aLabel = a.ch.stain || a.ch.name;
      const bLabel = b.ch.stain || b.ch.name;
      const cx = a.threshold;
      const cy = b.threshold;
      const pairConf = Number(
        Math.min(0.95, 0.72 + 0.22 * ((a.score + b.score) / 2)).toFixed(2),
      );
      const regions: Array<{ region: 'Q1' | 'Q2' | 'Q3' | 'Q4'; suffix: string }> = [
        { region: 'Q2', suffix: `${aLabel}+ ${bLabel}+` },
        { region: 'Q1', suffix: `${aLabel}- ${bLabel}+` },
        { region: 'Q3', suffix: `${aLabel}+ ${bLabel}-` },
        { region: 'Q4', suffix: `${aLabel}- ${bLabel}-` },
      ];
      for (const r of regions) {
        register(
          {
            id: `ai_auto_${slugId(aLabel)}_${slugId(bLabel)}_${r.region.toLowerCase()}`,
            name: `${r.suffix} (${r.region})`,
            parentId,
            type: 'quadrant',
            xChannel: a.ch.name,
            yChannel: b.ch.name,
            cx,
            cy,
            region: r.region,
            coordinateSpace: 'display',
          },
          pairConf,
          `Panel-agnostic bimodal quadrant ${r.region} on ${aLabel} vs ${bLabel} (valley thresholds x=${cx.toFixed(2)}, y=${cy.toFixed(2)}${a.anchoredBy ? `, ${a.anchoredBy}` : ''}${b.anchoredBy ? `, ${b.anchoredBy}` : ''}).`,
        );
      }
      coveredChannels.add(a.ch.name);
      coveredChannels.add(b.ch.name);
      startIdx = 2;
    }

    // Add positive gates for remaining informative markers (up to maxGates total)
    let added = 0;
    for (let i = startIdx; i < candidates.length && added < maxGates; i++) {
      const c = candidates[i];
      const label = c.ch.stain || c.ch.name;
      const conf = Number(Math.min(0.94, 0.70 + 0.22 * c.score).toFixed(2));
      const note = c.anchoredBy
        ? `anchored via ${c.anchoredBy}`
        : `valley depth ${(c.split.valleyDepth * 100).toFixed(0)}%, peak separation ${c.split.separation.toFixed(2)}`;
      if (yRefChannel) {
        register(
          {
            id: `ai_auto_${slugId(label)}_pos`,
            name: `${label}+`,
            parentId,
            type: 'rectangle',
            xChannel: c.ch.name,
            yChannel: yRefChannel.name,
            xMin: c.threshold,
            xMax: 1.0,
            yMin: 0.0,
            yMax: 0.98,
            coordinateSpace: 'display',
          },
          conf,
          `Panel-agnostic ${label}+ gate at display threshold ${c.threshold.toFixed(2)} (${note}).`,
        );
      } else {
        register(
          {
            id: `ai_auto_${slugId(label)}_pos`,
            name: `${label}+`,
            parentId,
            type: 'range',
            xChannel: c.ch.name,
            min: c.threshold,
            max: 1.0,
            coordinateSpace: 'display',
          },
          conf,
          `Panel-agnostic 1D ${label}+ gate at display threshold ${c.threshold.toFixed(2)} (${note}).`,
        );
      }
      coveredChannels.add(c.ch.name);
      added++;
    }
  };

  // =========================================================================
  // 1. Mass Cytometry (CyTOF / Helios)
  // =========================================================================
  if (workDataset.modality === 'cytof') {
    const dna1 = getCh('Ir191Di') ?? getCh('DNA1') ?? getCh('DNA');
    const dna2 = getCh('Ir193Di') ?? getCh('DNA2');
    const evLen = getCh('Event_length') ?? getCh('Cell_length');
    const findCytofViabilityChannel = (): ChannelMeta | undefined => {
      // 1. Prefer explicit biological viability stains (e.g. 198Pt_Dead, Cisplatin, Live/Dead, Aqua Amine)
      const explicitStainCandidates = workDataset.channels.filter((c) =>
        /(?:^|[^a-z0-9])(?:dead|live[\s/_-]*dead|viab\w*|cisplatin|zombie|aqua[\s_-]*amine|fixable[\s_-]*aqua)(?:$|[^a-z0-9])/i.test(
          c.stain,
        ),
      );
      if (explicitStainCandidates.length === 1) return explicitStainCandidates[0];
      if (explicitStainCandidates.length > 1) {
        return explicitStainCandidates.reduce((best, cand) => {
          const bestCol = workDataset.columns[best.index - 1];
          const candCol = workDataset.columns[cand.index - 1];
          let bestMax = 0;
          let candMax = 0;
          for (let i = 0; i < bestCol.length; i++) if (bestCol[i] > bestMax) bestMax = bestCol[i];
          for (let i = 0; i < candCol.length; i++) if (candCol[i] > candMax) candMax = candCol[i];
          return candMax > bestMax ? cand : best;
        });
      }
      // 2. Prioritize Pt198Di/198Pt_Dead, Pt194, Rh103, Aqua Amine before fallback Pt195Di (often unstained on Krieg/Helios)
      const prioritized = [
        getCh('Pt198Di'),
        getCh('198Pt'),
        getCh('Pt194Di'),
        getCh('194Pt'),
        getCh('Rh103Di'),
        getCh('103Rh'),
        getCh('Aqua Amine'),
        getCh('Live/Dead'),
        getCh('Pt195Di'),
      ].filter((c): c is ChannelMeta => Boolean(c));
      if (prioritized.length === 0) return undefined;
      // Pick the first prioritized candidate that actually carries non-trivial signal; fall back to first match
      for (const cand of prioritized) {
        const col = workDataset.columns[cand.index - 1];
        let nonzero = 0;
        for (let i = 0; i < col.length; i++) {
          if (Number.isFinite(col[i]) && col[i] > 1e-3) nonzero++;
        }
        if (col.length > 0 && nonzero / col.length > 0.05) return cand;
      }
      return prioritized[0];
    };
    const cis = findCytofViabilityChannel();
    const cd45 = getCh('CD45');
    const cd3 = getCh('CD3');
    const cd19 = getCh('CD19');
    const cd4 = getCh('CD4');
    const cd8 = getCh('CD8');

    let lastId: string | null = null;
    let lastMask: Uint8Array | null = workRootMask;

    if (dna1 && dna2 && dna1.name !== dna2.name) {
      const s1 = collectTransformedSorted(workDataset.columns[dna1.index - 1], lastMask, getTx(dna1));
      const s2 = collectTransformedSorted(workDataset.columns[dna2.index - 1], lastMask, getTx(dna2));
      const xMin = clamp01(Math.max(0.15, quantileSorted(s1, 0.02) - 0.04));
      const xMax = clamp01(Math.min(0.99, quantileSorted(s1, 0.99) + 0.04));
      const yMin = clamp01(Math.max(0.15, quantileSorted(s2, 0.02) - 0.04));
      const yMax = clamp01(Math.min(0.99, quantileSorted(s2, 0.99) + 0.04));
      lastMask = register(
        {
          id: 'ai_dna_intact',
          name: 'Intact Nucleated (DNA+)',
          parentId: null,
          type: 'rectangle',
          xChannel: dna1.name,
          yChannel: dna2.name,
          xMin: Number(xMin.toFixed(4)),
          xMax: Number(xMax.toFixed(4)),
          yMin: Number(yMin.toFixed(4)),
          yMax: Number(yMax.toFixed(4)),
          coordinateSpace: 'display',
        },
        0.91,
        `Data-fitted Ir191+/Ir193+ nucleated cell box x=[${xMin.toFixed(2)}, ${xMax.toFixed(2)}], y=[${yMin.toFixed(2)}, ${yMax.toFixed(2)}].`,
      );
      lastId = 'ai_dna_intact';
      coveredChannels.add(dna1.name);
      coveredChannels.add(dna2.name);
    }
    if (evLen && dna1) {
      const evSplit = detectBimodalThreshold(workDataset.columns[evLen.index - 1], lastMask, getTx(evLen));
      const evSorted = collectTransformedSorted(
        workDataset.columns[evLen.index - 1],
        lastMask,
        getTx(evLen),
      );
      const dnaSorted = collectTransformedSorted(
        workDataset.columns[dna1.index - 1],
        lastMask,
        getTx(dna1),
      );
      const evQ005 = quantileSorted(evSorted, 0.005);
      const evQ92 = quantileSorted(evSorted, 0.92);
      const evQ99 = quantileSorted(evSorted, 0.99);
      const evSpan = Math.max(1e-4, evQ99 - evQ005);
      // Data-adaptive Event_length / Cell_length quantiles (never hardcode xMin >= 0.02, which collapses Helios $PnR=4096 to 0 singlets)
      const xMin = clamp01(Math.max(0, evQ005 - Math.min(0.02, evSpan * 0.1)));
      const rawXMax =
        evSplit.isBimodal && evSplit.threshold > xMin + evSpan * 0.15
          ? clamp01(evSplit.threshold)
          : clamp01(Math.min(0.95, evQ92 + Math.min(0.03, evSpan * 0.15)));
      const xMax = clamp01(Math.max(xMin + Math.max(1e-4, evSpan * 0.1), rawXMax));
      const dnaQ01 = quantileSorted(dnaSorted, 0.01);
      const dnaQ96 = quantileSorted(dnaSorted, 0.96);
      const yMin = clamp01(Math.min(dnaQ96, Math.max(0.15, dnaQ01 - 0.03)));
      const yMax = clamp01(Math.max(yMin + 0.02, Math.min(0.98, dnaQ96 + 0.03)));
      const prec = xMax < 0.05 ? 6 : 4;
      lastMask = register(
        {
          id: 'ai_cytof_singlets',
          name: `Singlets (${evLen.name})`,
          parentId: lastId,
          type: 'rectangle',
          xChannel: evLen.name,
          yChannel: dna1.name,
          xMin: Number(xMin.toFixed(prec)),
          xMax: Number(xMax.toFixed(prec)),
          yMin: Number(yMin.toFixed(4)),
          yMax: Number(yMax.toFixed(4)),
          coordinateSpace: 'display',
        },
        evSplit.isBimodal ? Number(Math.min(0.95, 0.8 + 0.14 * evSplit.valleyDepth).toFixed(2)) : 0.78,
        `Data-fitted ${evLen.name} singlet gate (x=[${xMin.toFixed(prec)}, ${xMax.toFixed(prec)}]) removing extended ion-cloud doublets.`,
      );
      lastId = 'ai_cytof_singlets';
      coveredChannels.add(evLen.name);
    }
    if (cis && cd45) {
      const cisSplit = detectBimodalThreshold(workDataset.columns[cis.index - 1], lastMask, getTx(cis));
      const cd45Sorted = collectTransformedSorted(
        workDataset.columns[cd45.index - 1],
        lastMask,
        getTx(cd45),
      );
      const cisMax = cisSplit.isBimodal
        ? clamp01(cisSplit.threshold)
        : clamp01(Math.max(0.28, Math.min(0.55, cisSplit.threshold)));
      const cd45Min = clamp01(Math.max(0.15, quantileSorted(cd45Sorted, 0.02) - 0.04));
      lastMask = register(
        {
          id: 'ai_cytof_live',
          name: 'Live CD45+ Leukocytes',
          parentId: lastId,
          type: 'rectangle',
          xChannel: cis.name,
          yChannel: cd45.name,
          xMin: 0.0,
          xMax: Number(cisMax.toFixed(4)),
          yMin: Number(cd45Min.toFixed(4)),
          yMax: 1.0,
          coordinateSpace: 'display',
        },
        cisSplit.isBimodal ? Number(Math.min(0.95, 0.8 + 0.14 * cisSplit.valleyDepth).toFixed(2)) : 0.76,
        `Data-fitted ${cis.stain || cis.name}-negative (x<=${cisMax.toFixed(2)}) CD45+ viable leukocytes.`,
      );
      lastId = 'ai_cytof_live';
      coveredChannels.add(cis.name);
      coveredChannels.add(cd45.name);
    }
    if (cd3 && cd19) {
      const cd3Split = detectBimodalThreshold(workDataset.columns[cd3.index - 1], lastMask, getTx(cd3));
      const cd19Split = detectBimodalThreshold(workDataset.columns[cd19.index - 1], lastMask, getTx(cd19));
      const cd3State = assessMarkerState(cd3, lastMask, cd3Split, cd3Split.threshold);
      const cd19State = assessMarkerState(cd19, lastMask, cd19Split, cd19Split.threshold);
      if (cd3State.mode !== 'unimodal_negative') {
        const xMinT = cd3State.mode === 'bimodal' ? cd3Split.threshold : clamp01(Math.max(0.05, cd3State.p02 - 0.04));
        const yMaxT = cd19State.mode === 'bimodal' ? cd19Split.threshold : clamp01(Math.max(0.35, cd19State.p98 + 0.05));
        const tMask = register(
          {
            id: 'ai_cytof_t',
            name: 'CD3+ T Cells',
            parentId: lastId,
            type: 'rectangle',
            xChannel: cd3.name,
            yChannel: cd19.name,
            xMin: xMinT,
            xMax: 1.0,
            yMin: 0.0,
            yMax: yMaxT,
            coordinateSpace: 'display',
          },
          cd3State.confidence,
          cd3State.mode === 'bimodal'
            ? 'Bimodal Otsu/valley separation of CD3+ CD19- T lymphocytes.'
            : 'Unimodal bright CD3+ T-cell population (review recommended).',
        );
        coveredChannels.add(cd3.name);
        coveredChannels.add(cd19.name);
        if (cd4 && cd8) {
          const cd4Split = detectBimodalThreshold(workDataset.columns[cd4.index - 1], tMask, getTx(cd4));
          const cd8Split = detectBimodalThreshold(workDataset.columns[cd8.index - 1], tMask, getTx(cd8));
          const cd4State = assessMarkerState(cd4, tMask, cd4Split, cd4Split.threshold);
          const cd8State = assessMarkerState(cd8, tMask, cd8Split, cd8Split.threshold);
          if (cd4State.mode !== 'unimodal_negative') {
            register(
              {
                id: 'ai_cytof_cd4',
                name: 'CD4+ T Cells',
                parentId: 'ai_cytof_t',
                type: 'rectangle',
                xChannel: cd4.name,
                yChannel: cd8.name,
                xMin: cd4State.mode === 'bimodal' ? cd4Split.threshold : clamp01(Math.max(0.05, cd4State.p02 - 0.04)),
                xMax: 1.0,
                yMin: 0.0,
                yMax: cd8State.mode === 'bimodal' ? cd8Split.threshold : clamp01(Math.max(0.35, cd8State.p98 + 0.05)),
                coordinateSpace: 'display',
              },
              cd4State.confidence,
              'CD4+ CD8- helper T cell subset.',
            );
          }
          if (cd8State.mode !== 'unimodal_negative') {
            register(
              {
                id: 'ai_cytof_cd8',
                name: 'CD8+ T Cells',
                parentId: 'ai_cytof_t',
                type: 'rectangle',
                xChannel: cd4.name,
                yChannel: cd8.name,
                xMin: 0.0,
                xMax: cd4State.mode === 'bimodal' ? cd4Split.threshold : clamp01(Math.max(0.35, cd4State.p98 + 0.05)),
                yMin: cd8State.mode === 'bimodal' ? cd8Split.threshold : clamp01(Math.max(0.05, cd8State.p02 - 0.04)),
                yMax: 1.0,
                coordinateSpace: 'display',
              },
              cd8State.confidence,
              'CD4- CD8+ cytotoxic T cell subset.',
            );
          }
          coveredChannels.add(cd4.name);
          coveredChannels.add(cd8.name);
        }
      }
      discoverGenericMarkerGates(lastId, lastMask, dna1, 4, true);
    } else {
      discoverGenericMarkerGates(lastId, lastMask, dna1);
    }
    return finalizeProposed();
  }

  const fscA = getCh('FSC-A');
  const fscH = getCh('FSC-H');
  const sscA = getCh('SSC-A');
  const sscH = getCh('SSC-H');

  // =========================================================================
  // 2. Cell Cycle (DNA) & Proliferation (CFSE/CTV)
  // =========================================================================
  if (workDataset.modality === 'cell_cycle') {
    const dnaA = getCh('PI-A') ?? getCh('DAPI-A') ?? getCh('DNA');
    const dnaH = getCh('PI-H') ?? getCh('DAPI-H');
    const cfse = getCh('CFSE') ?? getCh('CTV');
    let curParent: string | null = null;
    let curMask: Uint8Array | null = workRootMask;

    if (fscA && sscA) {
      const fit = fitScatterCellsPolygon(
        workDataset.columns[fscA.index - 1],
        workDataset.columns[sscA.index - 1],
        curMask,
        getTx(fscA),
        getTx(sscA),
      );
      curMask = register(
        {
          id: 'ai_cells',
          name: 'Cells (Non-Debris)',
          parentId: null,
          type: 'polygon',
          xChannel: fscA.name,
          yChannel: sscA.name,
          vertices: fit.vertices,
          coordinateSpace: 'display',
        },
        fit.confidence,
        fit.rationale,
      );
      curParent = 'ai_cells';
    }
    if (dnaA && dnaH && dnaA.name !== dnaH.name) {
      const fit = fitSingletDiagonalPolygon(
        workDataset.columns[dnaA.index - 1],
        workDataset.columns[dnaH.index - 1],
        curMask,
        getTx(dnaA),
        getTx(dnaH),
      );
      curMask = register(
        {
          id: 'ai_dna_singlets',
          name: 'DNA Singlets',
          parentId: curParent,
          type: 'polygon',
          xChannel: dnaA.name,
          yChannel: dnaH.name,
          vertices: fit.vertices,
          coordinateSpace: 'display',
        },
        fit.confidence,
        fit.rationale,
      );
      curParent = 'ai_dna_singlets';
    }
    if (dnaA) {
      const dnaTx = getTx(dnaA);
      const h = bin1D(workDataset.columns[dnaA.index - 1], curMask, {
        bins: 128,
        transform: dnaTx,
        range: [0, 1],
        kdeSigma: 2.0,
      });
      // Locate 2N (G0/G1) dominant peak and verify whether a genuine 4N (G2/M) peak exists around 2x G1
      let g1Bin = 20;
      let g1Max = -1;
      for (let i = 4; i < 85; i++) {
        if (h.kde[i] > g1Max) {
          g1Max = h.kde[i];
          g1Bin = i;
        }
      }
      const g1Pos = (g1Bin + 0.5) / 128;
      const expectedG2Bin = Math.min(122, Math.round(g1Bin * 2));
      let g2Bin = expectedG2Bin;
      let g2Max = -1;
      const g2LoSearch = Math.max(g1Bin + 8, expectedG2Bin - 18);
      const g2HiSearch = Math.min(124, expectedG2Bin + 18);
      for (let i = g2LoSearch; i <= g2HiSearch; i++) {
        if (h.kde[i] > g2Max) {
          g2Max = h.kde[i];
          g2Bin = i;
        }
      }
      let valleyMin = g2Max;
      for (let i = g1Bin + 3; i < g2Bin; i++) {
        if (h.kde[i] < valleyMin) valleyMin = h.kde[i];
      }
      const has4NPeak = g1Max > 0 && g2Max >= g1Max * 0.04 && g2Max > valleyMin * 1.05;
      const g2Pos = (g2Bin + 0.5) / 128;
      const g1Half = Math.max(0.03, Math.min(0.06, (g2Pos - g1Pos) * 0.19));
      const g2Half = Math.max(0.035, Math.min(0.08, (g2Pos - g1Pos) * 0.24));
      const g1Lo = clamp01(g1Pos - g1Half);
      const g1Hi = clamp01(g1Pos + g1Half);
      const g2Lo = clamp01(Math.max(g1Hi + 0.01, g2Pos - g2Half));
      const g2Hi = clamp01(g2Pos + g2Half);

      register(
        {
          id: 'ai_g0g1',
          name: 'G0/G1 (2N)',
          parentId: curParent,
          type: 'range',
          xChannel: dnaA.name,
          min: Number(g1Lo.toFixed(4)),
          max: Number(g1Hi.toFixed(4)),
          coordinateSpace: 'display',
        },
        has4NPeak ? 0.91 : 0.72,
        `Data-fitted 2N diploid G0/G1 DNA peak centered at x=${g1Pos.toFixed(2)}.`,
      );
      if (has4NPeak) {
        register(
          {
            id: 'ai_s_phase',
            name: 'S Phase',
            parentId: curParent,
            type: 'range',
            xChannel: dnaA.name,
            min: Number(g1Hi.toFixed(4)),
            max: Number(g2Lo.toFixed(4)),
            coordinateSpace: 'display',
          },
          0.85,
          `DNA synthesis S-phase region spanning between G0/G1 (${g1Hi.toFixed(2)}) and G2/M (${g2Lo.toFixed(2)}).`,
        );
        register(
          {
            id: 'ai_g2m',
            name: 'G2/M (4N)',
            parentId: curParent,
            type: 'range',
            xChannel: dnaA.name,
            min: Number(g2Lo.toFixed(4)),
            max: Number(g2Hi.toFixed(4)),
            coordinateSpace: 'display',
          },
          0.89,
          `Data-fitted 4N tetraploid G2/M DNA peak centered at x=${g2Pos.toFixed(2)} (G2/G1 ratio ${(g2Pos / Math.max(0.01, g1Pos)).toFixed(2)}).`,
        );
      }
      coveredChannels.add(dnaA.name);
      if (dnaH) coveredChannels.add(dnaH.name);
    }
    if (cfse) {
      const sorted = collectTransformedSorted(workDataset.columns[cfse.index - 1], curMask, getTx(cfse));
      const p10 = quantileSorted(sorted, 0.1);
      const p50 = quantileSorted(sorted, 0.5);
      const p90 = quantileSorted(sorted, 0.9);
      const spread = p90 - p10;
      const leftTailAsym = (p50 - p10) / Math.max(1e-6, p90 - p50);
      const hasDividedSignal = spread >= 0.14 || leftTailAsym >= 1.35;
      if (hasDividedSignal) {
        const g0Cutoff = clamp01(Math.max(0.2, quantileSorted(sorted, 0.88) - 0.04));
        register(
          {
            id: 'ai_divided',
            name: 'Divided (CFSE-low)',
            parentId: curParent,
            type: 'range',
            xChannel: cfse.name,
            min: 0.0,
            max: Number(g0Cutoff.toFixed(4)),
            coordinateSpace: 'display',
          },
          Number(Math.min(0.9, 0.72 + Math.min(0.18, spread * 0.5)).toFixed(2)),
          `Proliferating cell generations below undivided G0 CFSE peak (x<=${g0Cutoff.toFixed(2)}).`,
        );
      }
      coveredChannels.add(cfse.name);
    }
    discoverGenericMarkerGates(curParent, curMask, sscA, 4, true);
    return finalizeProposed();
  }

  // =========================================================================
  // 3. Multiplex Cytokine Bead Assay (LEGENDplex / CBA)
  // =========================================================================
  if (workDataset.modality === 'bead') {
    let curParent: string | null = null;
    let curMask: Uint8Array | null = workRootMask;
    if (fscA && sscA) {
      const fscSplit = detectBimodalThreshold(workDataset.columns[fscA.index - 1], curMask, getTx(fscA));
      if (fscSplit.isBimodal) {
        const sX = collectTransformedSorted(workDataset.columns[fscA.index - 1], curMask, getTx(fscA));
        const sY = collectTransformedSorted(workDataset.columns[sscA.index - 1], curMask, getTx(sscA));
        const yMin = clamp01(Math.max(0.01, quantileSorted(sY, 0.01) - 0.02));
        const yMax = clamp01(Math.min(0.99, quantileSorted(sY, 0.99) + 0.02));
        const xLo = clamp01(Math.max(0.01, quantileSorted(sX, 0.005) - 0.02));
        const xHi = clamp01(Math.min(0.99, quantileSorted(sX, 0.995) + 0.02));
        const beadConf = Number(Math.min(0.95, 0.8 + 0.14 * fscSplit.valleyDepth).toFixed(2));
        register(
          {
            id: 'ai_beads_a',
            name: 'Bead Class A',
            parentId: null,
            type: 'rectangle',
            xChannel: fscA.name,
            yChannel: sscA.name,
            xMin: Number(xLo.toFixed(4)),
            xMax: Number(fscSplit.threshold.toFixed(4)),
            yMin: Number(yMin.toFixed(4)),
            yMax: Number(yMax.toFixed(4)),
            coordinateSpace: 'display',
          },
          beadConf,
          `Data-fitted lower-FSC multiplex bead class A (x<=${fscSplit.threshold.toFixed(2)}).`,
        );
        register(
          {
            id: 'ai_beads_b',
            name: 'Bead Class B',
            parentId: null,
            type: 'rectangle',
            xChannel: fscA.name,
            yChannel: sscA.name,
            xMin: Number(fscSplit.threshold.toFixed(4)),
            xMax: Number(xHi.toFixed(4)),
            yMin: Number(yMin.toFixed(4)),
            yMax: Number(yMax.toFixed(4)),
            coordinateSpace: 'display',
          },
          beadConf,
          `Data-fitted higher-FSC multiplex bead class B (x>=${fscSplit.threshold.toFixed(2)}).`,
        );
      } else {
        const fit = fitScatterCellsPolygon(
          workDataset.columns[fscA.index - 1],
          workDataset.columns[sscA.index - 1],
          curMask,
          getTx(fscA),
          getTx(sscA),
        );
        curMask = register(
          {
            id: 'ai_beads_all',
            name: 'Singlet Beads',
            parentId: null,
            type: 'polygon',
            xChannel: fscA.name,
            yChannel: sscA.name,
            vertices: fit.vertices,
            coordinateSpace: 'display',
          },
          fit.confidence,
          fit.rationale,
        );
        curParent = 'ai_beads_all';
      }
    }
    const apc = getCh('Bead-APC') ?? getCh('APC-A') ?? getCh('APC');
    const pe = getCh('Reporter-PE') ?? getCh('PE-A') ?? getCh('PE');
    if (apc && pe) {
      const peSplit = detectBimodalThreshold(workDataset.columns[pe.index - 1], curMask, getTx(pe));
      const peState = assessMarkerState(pe, curMask, peSplit, peSplit.threshold);
      if (peState.mode !== 'unimodal_negative') {
        register(
          {
            id: 'ai_bead_reporter_hi',
            name: 'Reporter-PE High',
            parentId: curParent,
            type: 'rectangle',
            xChannel: apc.name,
            yChannel: pe.name,
            xMin: 0.05,
            xMax: 0.99,
            yMin: Number(peSplit.threshold.toFixed(4)),
            yMax: 1.0,
            coordinateSpace: 'display',
          },
          peState.confidence,
          `Multiplex analyte beads above PE reporter threshold y=${peSplit.threshold.toFixed(2)}.`,
        );
      }
    }
    return finalizeProposed();
  }

  // =========================================================================
  // 4. Conventional, Spectral & Arbitrary Custom Cell Panels
  // =========================================================================
  const liveDead =
    getCh('Live/Dead') ?? workDataset.channels.find((c) => isViabilityChannel(c));
  const cd3 = getCh('CD3');
  const cd19 = getCh('CD19');
  const cd56 = getCh('CD56');
  const cd14 = getCh('CD14');
  const cd4 = getCh('CD4');
  const cd8 = getCh('CD8');
  const cd45ra = getCh('CD45RA');
  const ccr7 = getCh('CCR7');

  let curParent: string | null = null;
  let curMask: Uint8Array | null = workRootMask;

  if (fscA && sscA) {
    const fit = fitScatterCellsPolygon(
      workDataset.columns[fscA.index - 1],
      workDataset.columns[sscA.index - 1],
      curMask,
      getTx(fscA),
      getTx(sscA),
    );
    curMask = register(
      {
        id: 'ai_cells',
        name: 'Cells (Non-Debris)',
        parentId: null,
        type: 'polygon',
        xChannel: fscA.name,
        yChannel: sscA.name,
        vertices: fit.vertices,
        coordinateSpace: 'display',
      },
      fit.confidence,
      fit.rationale,
    );
    curParent = 'ai_cells';
  }

  const singletPair: [ChannelMeta, ChannelMeta] | undefined =
    fscA && fscH && fscA.name !== fscH.name
      ? [fscA, fscH]
      : sscA && sscH && sscA.name !== sscH.name
        ? [sscA, sscH]
        : undefined;
  if (singletPair) {
    const [sx, sy] = singletPair;
    const fit = fitSingletDiagonalPolygon(
      workDataset.columns[sx.index - 1],
      workDataset.columns[sy.index - 1],
      curMask,
      getTx(sx),
      getTx(sy),
    );
    curMask = register(
      {
        id: 'ai_singlets',
        name: 'Singlets',
        parentId: curParent,
        type: 'polygon',
        xChannel: sx.name,
        yChannel: sy.name,
        vertices: fit.vertices,
        coordinateSpace: 'display',
      },
      fit.confidence,
      fit.rationale,
    );
    curParent = 'ai_singlets';
  }

  if (liveDead) {
    const ldSplit = detectBimodalThreshold(
      workDataset.columns[liveDead.index - 1],
      curMask,
      getTx(liveDead),
    );
    const ldSorted = collectTransformedSorted(
      workDataset.columns[liveDead.index - 1],
      curMask,
      getTx(liveDead),
    );
    // If unimodal (all live cells), avoid cutting through the live peak — place cutoff above P98
    const cutoff = ldSplit.isBimodal
      ? clamp01(Math.max(0.24, Math.min(0.75, ldSplit.threshold)))
      : clamp01(Math.min(0.85, quantileSorted(ldSorted, 0.98) + 0.04));
    const ldConf = ldSplit.isBimodal
      ? Number(Math.min(0.96, 0.84 + 0.12 * ldSplit.valleyDepth).toFixed(2))
      : 0.84;
    if (sscA) {
      curMask = register(
        {
          id: 'ai_live',
          name: 'Live Cells',
          parentId: curParent,
          type: 'rectangle',
          xChannel: liveDead.name,
          yChannel: sscA.name,
          xMin: 0.0,
          xMax: Number(cutoff.toFixed(4)),
          yMin: 0.0,
          yMax: 0.98,
          coordinateSpace: 'display',
        },
        ldConf,
        ldSplit.isBimodal
          ? `Data-fitted viability gate excluding dead cells above valley x=${cutoff.toFixed(2)}.`
          : `Unimodal viability profile — retaining live population below P98 cutoff x=${cutoff.toFixed(2)}.`,
      );
    } else {
      curMask = register(
        {
          id: 'ai_live',
          name: 'Live Cells',
          parentId: curParent,
          type: 'range',
          xChannel: liveDead.name,
          min: 0.0,
          max: Number(cutoff.toFixed(4)),
          coordinateSpace: 'display',
        },
        ldConf,
        `1D viability gate retaining live events below x=${cutoff.toFixed(2)}.`,
      );
    }
    curParent = 'ai_live';
    coveredChannels.add(liveDead.name);
  }

  // Canonical Immune Hierarchy (when immune lineage markers are detected AND actually expressed)
  let lymphParent = curParent;
  let lymphMask = curMask;
  const hasImmuneMarkers = Boolean(cd3 || cd19 || cd14);

  // Pre-check whether any immune marker has signal (avoids fabricating PBMC gates on Unstained_Control.fcs!)
  const cd14PreSplit =
    cd14 && sscA
      ? detectBimodalThreshold(workDataset.columns[cd14.index - 1], curMask, getTx(cd14))
      : undefined;
  const cd14PreAnchor =
    cd14 && cd14PreSplit ? anchoredThreshold(cd14, curParent, cd14PreSplit) : undefined;
  const cd14State =
    cd14 && cd14PreSplit && cd14PreAnchor
      ? assessMarkerState(cd14, curMask, cd14PreSplit, cd14PreAnchor.threshold, cd14PreAnchor.anchoredBy)
      : undefined;

  const cd3PreSplit = cd3
    ? detectBimodalThreshold(workDataset.columns[cd3.index - 1], curMask, getTx(cd3))
    : undefined;
  const cd19PreSplit = cd19
    ? detectBimodalThreshold(workDataset.columns[cd19.index - 1], curMask, getTx(cd19))
    : undefined;
  const cd3PreState =
    cd3 && cd3PreSplit ? assessMarkerState(cd3, curMask, cd3PreSplit, cd3PreSplit.threshold) : undefined;
  const cd19PreState =
    cd19 && cd19PreSplit ? assessMarkerState(cd19, curMask, cd19PreSplit, cd19PreSplit.threshold) : undefined;

  const hasExpressedImmuneSignal =
    cd14State?.mode !== 'unimodal_negative' ||
    cd3PreState?.mode !== 'unimodal_negative' ||
    cd19PreState?.mode !== 'unimodal_negative';

  if (fscA && sscA && hasImmuneMarkers && hasExpressedImmuneSignal) {
    const fit = fitLymphocyteScatterPolygon(
      workDataset.columns[fscA.index - 1],
      workDataset.columns[sscA.index - 1],
      curMask,
      getTx(fscA),
      getTx(sscA),
    );
    lymphMask = register(
      {
        id: 'ai_lymphocytes',
        name: 'Lymphocytes',
        parentId: curParent,
        type: 'polygon',
        xChannel: fscA.name,
        yChannel: sscA.name,
        vertices: fit.vertices,
        coordinateSpace: 'display',
      },
      fit.confidence,
      fit.rationale,
    );
    lymphParent = 'ai_lymphocytes';
  }

  if (cd14 && sscA && cd14PreSplit && cd14PreAnchor && cd14State) {
    if (cd14State.mode !== 'unimodal_negative') {
      const cd14Cut =
        cd14State.mode === 'bimodal'
          ? cd14PreAnchor.threshold
          : clamp01(Math.max(0.05, cd14State.p02 - 0.04));
      const sscSorted = collectTransformedSorted(workDataset.columns[sscA.index - 1], curMask, getTx(sscA));
      const sscP12 = quantileSorted(sscSorted, 0.12);
      const yHi = clamp01(Math.min(0.95, Math.max(0.03, quantileSorted(sscSorted, 0.995) + 0.03)));
      const rawYLo = Math.max(0.08, sscP12);
      const yLo = clamp01(rawYLo < yHi - 0.01 ? rawYLo : Math.max(0, Math.min(sscP12, yHi - 0.02)));
      register(
        {
          id: 'ai_monocytes',
          name: 'Monocytes (CD14+)',
          parentId: curParent,
          type: 'rectangle',
          xChannel: cd14.name,
          yChannel: sscA.name,
          xMin: Number(cd14Cut.toFixed(4)),
          xMax: 1.0,
          yMin: Number(yLo.toFixed(4)),
          yMax: Number(yHi.toFixed(4)),
          coordinateSpace: 'display',
        },
        cd14State.confidence,
        `Data-fitted CD14+ myeloid monocytes (x>=${cd14Cut.toFixed(2)}).`,
      );
    }
    coveredChannels.add(cd14.name);
  }

  let emittedCanonicalImmune = false;
  if (cd3 && cd19) {
    const cd3Split = detectBimodalThreshold(
      workDataset.columns[cd3.index - 1],
      lymphMask,
      getTx(cd3),
    );
    const cd19Split = detectBimodalThreshold(
      workDataset.columns[cd19.index - 1],
      lymphMask,
      getTx(cd19),
    );
    const cd3Anchor = anchoredThreshold(cd3, lymphParent, cd3Split);
    const cd19Anchor = anchoredThreshold(cd19, lymphParent, cd19Split);
    const cd3State = assessMarkerState(cd3, lymphMask, cd3Split, cd3Anchor.threshold, cd3Anchor.anchoredBy);
    const cd19State = assessMarkerState(cd19, lymphMask, cd19Split, cd19Anchor.threshold, cd19Anchor.anchoredBy);

    const cd3Cut =
      cd3State.mode === 'bimodal'
        ? cd3Anchor.threshold
        : cd3State.mode === 'unimodal_positive'
          ? clamp01(Math.max(0.05, cd3State.p02 - 0.04))
          : clamp01(Math.max(0.35, cd3State.p98 + 0.05));
    const cd19Cut =
      cd19State.mode === 'bimodal'
        ? cd19Anchor.threshold
        : cd19State.mode === 'unimodal_positive'
          ? clamp01(Math.max(0.05, cd19State.p02 - 0.04))
          : clamp01(Math.max(0.35, cd19State.p98 + 0.05));

    let tMask: Uint8Array | null = null;
    if (cd3State.mode !== 'unimodal_negative') {
      emittedCanonicalImmune = true;
      tMask = register(
        {
          id: 'ai_t_cells',
          name: 'T Cells (CD3+)',
          parentId: lymphParent,
          type: 'rectangle',
          xChannel: cd3.name,
          yChannel: cd19.name,
          xMin: cd3Cut,
          xMax: 1.0,
          yMin: 0.0,
          yMax: cd19Cut,
          coordinateSpace: 'display',
        },
        cd3State.confidence,
        cd3State.mode === 'bimodal'
          ? `CD3+ CD19- T cell lineage (valley threshold x=${cd3Cut.toFixed(2)}).`
          : `Unimodal bright CD3+ T cell population (x>=${cd3Cut.toFixed(2)}; review recommended).`,
      );
    }

    if (cd19State.mode !== 'unimodal_negative' && cd3State.mode !== 'unimodal_positive') {
      emittedCanonicalImmune = true;
      register(
        {
          id: 'ai_b_cells',
          name: 'B Cells (CD19+)',
          parentId: lymphParent,
          type: 'rectangle',
          xChannel: cd3.name,
          yChannel: cd19.name,
          xMin: 0.0,
          xMax: cd3Cut,
          yMin: cd19Cut,
          yMax: 1.0,
          coordinateSpace: 'display',
        },
        cd19State.confidence,
        cd19State.mode === 'bimodal'
          ? `CD3- CD19+ B cell lineage (valley threshold y=${cd19Cut.toFixed(2)}).`
          : `Unimodal bright CD19+ B cell population (y>=${cd19Cut.toFixed(2)}; review recommended).`,
      );
    }
    coveredChannels.add(cd3.name);
    coveredChannels.add(cd19.name);

    if (cd56 && cd3State.mode !== 'unimodal_positive') {
      const cd56Split = detectBimodalThreshold(
        workDataset.columns[cd56.index - 1],
        lymphMask,
        getTx(cd56),
      );
      const cd56Anchor = anchoredThreshold(cd56, lymphParent, cd56Split);
      const cd56State = assessMarkerState(
        cd56,
        lymphMask,
        cd56Split,
        cd56Anchor.threshold,
        cd56Anchor.anchoredBy,
      );
      if (cd56State.mode !== 'unimodal_negative' && cd3State.mode !== 'unimodal_negative') {
        const cd56Cut =
          cd56State.mode === 'bimodal'
            ? cd56Anchor.threshold
            : clamp01(Math.max(0.05, cd56State.p02 - 0.04));
        register(
          {
            id: 'ai_nk_cells',
            name: 'NK Cells (CD3- CD56+)',
            parentId: lymphParent,
            type: 'rectangle',
            xChannel: cd3.name,
            yChannel: cd56.name,
            xMin: 0.0,
            xMax: cd3Cut,
            yMin: cd56Cut,
            yMax: 1.0,
            coordinateSpace: 'display',
          },
          cd56State.confidence,
          'CD3- CD56+ Natural Killer cell population.',
        );
      }
      coveredChannels.add(cd56.name);
    }

    if (cd4 && cd8 && tMask) {
      const cd4Split = detectBimodalThreshold(
        workDataset.columns[cd4.index - 1],
        tMask,
        getTx(cd4),
      );
      const cd8Split = detectBimodalThreshold(
        workDataset.columns[cd8.index - 1],
        tMask,
        getTx(cd8),
      );
      const cd4Anchor = anchoredThreshold(cd4, 'ai_t_cells', cd4Split);
      const cd8Anchor = anchoredThreshold(cd8, 'ai_t_cells', cd8Split);
      const cd4State = assessMarkerState(cd4, tMask, cd4Split, cd4Anchor.threshold, cd4Anchor.anchoredBy);
      const cd8State = assessMarkerState(cd8, tMask, cd8Split, cd8Anchor.threshold, cd8Anchor.anchoredBy);

      const cd4Cut =
        cd4State.mode === 'bimodal'
          ? cd4Anchor.threshold
          : cd4State.mode === 'unimodal_positive'
            ? clamp01(Math.max(0.05, cd4State.p02 - 0.04))
            : clamp01(Math.max(0.35, cd4State.p98 + 0.05));
      const cd8Cut =
        cd8State.mode === 'bimodal'
          ? cd8Anchor.threshold
          : cd8State.mode === 'unimodal_positive'
            ? clamp01(Math.max(0.05, cd8State.p02 - 0.04))
            : clamp01(Math.max(0.35, cd8State.p98 + 0.05));

      let cd4Mask: Uint8Array | null = null;
      if (cd4State.mode !== 'unimodal_negative') {
        cd4Mask = register(
          {
            id: 'ai_cd4_t',
            name: 'CD4+ Helper T',
            parentId: 'ai_t_cells',
            type: 'rectangle',
            xChannel: cd4.name,
            yChannel: cd8.name,
            xMin: cd4Cut,
            xMax: 1.0,
            yMin: 0.0,
            yMax: cd8Cut,
            coordinateSpace: 'display',
          },
          cd4State.confidence,
          cd4State.mode === 'bimodal'
            ? 'CD4+ CD8- helper T cell subset.'
            : 'Unimodal bright CD4+ helper T cell population (review recommended).',
        );
      }

      if (cd8State.mode !== 'unimodal_negative') {
        register(
          {
            id: 'ai_cd8_t',
            name: 'CD8+ Cytotoxic T',
            parentId: 'ai_t_cells',
            type: 'rectangle',
            xChannel: cd4.name,
            yChannel: cd8.name,
            xMin: 0.0,
            xMax: cd4Cut,
            yMin: cd8Cut,
            yMax: 1.0,
            coordinateSpace: 'display',
          },
          cd8State.confidence,
          cd8State.mode === 'bimodal'
            ? 'CD4- CD8+ cytotoxic T cell subset.'
            : 'Unimodal bright CD8+ cytotoxic T cell population (review recommended).',
        );
      }
      coveredChannels.add(cd4.name);
      coveredChannels.add(cd8.name);

      if (cd45ra && ccr7 && cd4Mask) {
        const raSplit = detectBimodalThreshold(
          workDataset.columns[cd45ra.index - 1],
          cd4Mask,
          getTx(cd45ra),
        );
        const ccr7Split = detectBimodalThreshold(
          workDataset.columns[ccr7.index - 1],
          cd4Mask,
          getTx(ccr7),
        );
        const { threshold: cx, anchoredBy: raAnchor } = anchoredThreshold(cd45ra, 'ai_cd4_t', raSplit);
        const { threshold: cy, anchoredBy: ccr7Anchor } = anchoredThreshold(ccr7, 'ai_cd4_t', ccr7Split);
        const raState = assessMarkerState(cd45ra, cd4Mask, raSplit, cx, raAnchor);
        const ccr7State = assessMarkerState(ccr7, cd4Mask, ccr7Split, cy, ccr7Anchor);
        if (raState.mode !== 'unimodal_negative' || ccr7State.mode !== 'unimodal_negative') {
          const quadConf = Number(((raState.confidence + ccr7State.confidence) / 2).toFixed(2));
          const quads: Array<{ id: string; name: string; region: 'Q1' | 'Q2' | 'Q3' | 'Q4' }> = [
            { id: 'ai_cd4_naive', name: 'CD4 Naive (RA+ CCR7+)', region: 'Q2' },
            { id: 'ai_cd4_cm', name: 'CD4 Central Memory (RA- CCR7+)', region: 'Q1' },
            { id: 'ai_cd4_em', name: 'CD4 Effector Memory (RA- CCR7-)', region: 'Q4' },
            { id: 'ai_cd4_temra', name: 'CD4 TEMRA (RA+ CCR7-)', region: 'Q3' },
          ];
          const anchorNote =
            raAnchor || ccr7Anchor ? ` [${[raAnchor, ccr7Anchor].filter(Boolean).join(', ')}]` : '';
          for (const q of quads) {
            register(
              {
                id: q.id,
                name: q.name,
                parentId: 'ai_cd4_t',
                type: 'quadrant',
                xChannel: cd45ra.name,
                yChannel: ccr7.name,
                cx,
                cy,
                region: q.region,
                coordinateSpace: 'display',
              },
              quadConf,
              `CD45RA/CCR7 memory quadrant ${q.region} centered at (${cx.toFixed(2)}, ${cy.toFixed(2)})${anchorNote}.`,
            );
          }
        }
        coveredChannels.add(cd45ra.name);
        coveredChannels.add(ccr7.name);
      }
    }

    // Also discover strongly bimodal non-canonical reporters/markers (e.g., CAR-GFP) on remaining uncovered channels
    const genericParent = tMask && emittedCanonicalImmune && !proposed.some((p) => p.gate.id === 'ai_b_cells')
      ? 'ai_t_cells'
      : curParent;
    const genericMask = genericParent === 'ai_t_cells' ? tMask : curMask;
    discoverGenericMarkerGates(genericParent, genericMask, sscA, 4, true);
  } else {
    // Panel-agnostic discovery for ANY non-PBMC / custom / spectral / reporter cell panel!
    discoverGenericMarkerGates(curParent, curMask, sscA);
  }

  return finalizeProposed();
}

/**
 * Batch group templating: apply either a GatingTemplatePack (matching channels via marker ontology)
 * or a list of GateNode templates onto a target FcsDataset.
 */
export function applyGateTemplate(
  dataset: FcsDataset,
  template: GatingTemplatePack | readonly GateNode[],
  options: {
    transforms?: Record<string, TransformSpec>;
    rootMask?: Uint8Array | null;
  } = {},
): { gates: GateNode[]; evaluation: GateEvaluationResult; skippedSteps: string[] } {
  if (Array.isArray(template)) {
    // Topologically sort template gates (parents before children) before remapping channels
    const orderedTemplate = topologicalSortGates(template as readonly GateNode[]);
    const mapped: GateNode[] = [];
    const skippedSteps: string[] = [];
    const validIds = new Set<string>();

    for (const g of orderedTemplate) {
      if (g.parentId && g.parentId !== 'root' && !validIds.has(g.parentId)) {
        skippedSteps.push(g.id);
        continue;
      }
      if (g.type === 'boolean') {
        if (g.refs.every((r) => validIds.has(r))) {
          mapped.push({ ...g });
          validIds.add(g.id);
        } else {
          skippedSteps.push(g.id);
        }
        continue;
      }
      const xIdx = resolveChannelIndex(dataset, g.xChannel);
      if (xIdx < 0) {
        skippedSteps.push(g.id);
        continue;
      }
      const xName = dataset.channels[xIdx].name;
      if (g.type === 'range') {
        mapped.push({ ...(sanitizeLegacyGateNode(g) as RangeGateNode), xChannel: xName });
        validIds.add(g.id);
      } else {
        const yIdx = resolveChannelIndex(dataset, g.yChannel);
        if (yIdx < 0) {
          skippedSteps.push(g.id);
          continue;
        }
        mapped.push({ ...g, xChannel: xName, yChannel: dataset.channels[yIdx].name });
        validIds.add(g.id);
      }
    }

    const evaluation = evaluateGateDag(dataset, mapped, options);
    return { gates: mapped, evaluation, skippedSteps };
  }

  // Instantiate GatingTemplatePack steps with ontology channel resolution, adaptive thresholds,
  // and incremental mask caching.
  const pack = template as GatingTemplatePack;
  const gates: GateNode[] = [];
  const skippedSteps: string[] = [];
  const validIds = new Set<string>();
  const tplMasks = new Map<string, Uint8Array>();
  const tplCounts = new Map<string, number>();
  const tplRootMask = options.rootMask ?? null;
  let tplRootCount = dataset.eventCount;
  if (tplRootMask) {
    tplRootCount = 0;
    for (let i = 0; i < dataset.eventCount; i++) if (tplRootMask[i]) tplRootCount++;
  }
  tplCounts.set('root', tplRootCount);
  const tplGetColumn = createColumnAccessor(dataset, options.transforms);
  const addTemplateGate = (g: GateNode) => {
    gates.push(g);
    const pMask = g.parentId ? tplMasks.get(g.parentId) ?? tplRootMask : tplRootMask;
    const { mask, count } = evaluateSingleGate(dataset.eventCount, g, pMask, tplMasks, tplGetColumn);
    tplMasks.set(g.id, mask);
    tplCounts.set(g.id, count);
    validIds.add(g.id);
  };

  // Topologically sort template pack steps (parents & boolean refs before dependents)
  const stepById = new Map(pack.steps.map((s) => [s.id, s]));
  for (const s of pack.steps) {
    if (s.gateType === 'quadrant') {
      for (const qSuffix of ['_q1', '_q2', '_q3', '_q4']) {
        const qId = `${s.id}${qSuffix}`;
        if (!stepById.has(qId)) stepById.set(qId, s);
      }
    }
  }
  const stepState = new Map<string, 0 | 1 | 2>();
  const orderedSteps: Array<(typeof pack.steps)[number]> = [];
  const visitStep = (s: (typeof pack.steps)[number]) => {
    const st = stepState.get(s.id) ?? 0;
    if (st === 1) {
      throw new Error(`Cycle detected in gating template "${pack.id}" involving step "${s.id}"`);
    }
    if (st === 2) return;
    stepState.set(s.id, 1);
    if (s.parentId && stepById.has(s.parentId)) {
      visitStep(stepById.get(s.parentId)!);
    }
    if (s.gateType === 'boolean' && s.booleanRefs) {
      for (const ref of s.booleanRefs) {
        if (stepById.has(ref)) visitStep(stepById.get(ref)!);
      }
    }
    stepState.set(s.id, 2);
    orderedSteps.push(s);
  };
  for (const s of pack.steps) visitStep(s);

  const escapeRegex = (str: string) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const inferAxisPolarity = (
    markerQuery: string,
    ch: ChannelMeta,
    stepText: string,
    defaultPolarity: 'pos' | 'neg' | 'all',
  ): 'pos' | 'neg' | 'all' => {
    if (/event[\s_-]*length/i.test(`${markerQuery} ${ch.name} ${ch.stain}`)) {
      return 'neg';
    }
    if (ch.isScatterOrTime) {
      return 'all';
    }
    const tokens = new Set<string>();
    for (const raw of [markerQuery, ch.stain, ch.name]) {
      const cleaned = raw.trim().replace(/-[AHW]$/i, '').trim();
      if (cleaned.length >= 2) tokens.add(cleaned);
      // Also split composite marker names like "Live/Dead" or "CD3 FITC"
      for (const piece of cleaned.split(/[\s/()]+/)) {
        if (piece.length >= 2) tokens.add(piece);
      }
    }
    for (const tok of tokens) {
      const esc = escapeRegex(tok);
      const negRe = new RegExp(`(?:^|[^a-z0-9])${esc}(?:\\s*-|\\s+neg(?:ative)?)(?:$|[^a-z0-9])`, 'i');
      const posRe = new RegExp(`(?:^|[^a-z0-9])${esc}(?:\\s*\\+|\\s+pos(?:itive)?)(?:$|[^a-z0-9])`, 'i');
      if (negRe.test(stepText)) return 'neg';
      if (posRe.test(stepText)) return 'pos';
    }
    if (isViabilityChannel(ch) || /live\/?dead|cisplatin|viab|zombie/i.test(markerQuery)) {
      if (/dead/i.test(stepText) && !/live|viab.*neg|cisplatin-/i.test(stepText)) return 'pos';
      return 'neg';
    }
    return defaultPolarity;
  };

  const fitDataEllipse = (
    xs: number[],
    ys: number[],
  ): { cx: number; cy: number; rx: number; ry: number; angleRad: number } => {
    if (xs.length < 5) {
      return { cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2, angleRad: 0 };
    }
    const sx = Float32Array.from(xs).sort();
    const sy = Float32Array.from(ys).sort();
    const cx = quantileSorted(sx, 0.5);
    const cy = quantileSorted(sy, 0.5);
    const devX = Float32Array.from(xs, (v) => Math.abs(v - cx)).sort();
    const devY = Float32Array.from(ys, (v) => Math.abs(v - cy)).sort();
    const rSdX = 1.4826 * quantileSorted(devX, 0.5);
    const rSdY = 1.4826 * quantileSorted(devY, 0.5);
    const spanX = (quantileSorted(sx, 0.96) - quantileSorted(sx, 0.04)) * 0.55;
    const spanY = (quantileSorted(sy, 0.96) - quantileSorted(sy, 0.04)) * 0.55;
    const rx = Math.max(0.04, Math.min(0.45, Math.max(2.6 * rSdX, spanX)));
    const ry = Math.max(0.04, Math.min(0.45, Math.max(2.6 * rSdY, spanY)));
    let varX = 0;
    let varY = 0;
    let covXY = 0;
    for (let i = 0; i < xs.length; i++) {
      const dx = xs[i] - cx;
      const dy = ys[i] - cy;
      varX += dx * dx;
      varY += dy * dy;
      covXY += dx * dy;
    }
    const angleRad =
      Math.hypot(varX - varY, 2 * covXY) > 1e-9 ? 0.5 * Math.atan2(2 * covXY, varX - varY) : 0;
    return {
      cx: Number(clamp01(cx).toFixed(4)),
      cy: Number(clamp01(cy).toFixed(4)),
      rx: Number(rx.toFixed(4)),
      ry: Number(ry.toFixed(4)),
      angleRad: Number(angleRad.toFixed(4)),
    };
  };

  for (const step of orderedSteps) {
    if (step.parentId && step.parentId !== 'root' && !validIds.has(step.parentId)) {
      skippedSteps.push(step.id);
      continue;
    }
    if (step.gateType === 'boolean') {
      const refs = step.booleanRefs ?? [];
      if (refs.length > 0 && refs.every((r) => validIds.has(r))) {
        addTemplateGate({
          id: step.id,
          name: step.name,
          parentId: step.parentId,
          type: 'boolean',
          op: step.booleanOp ?? 'AND',
          refs,
          metadata: { proposedBy: 'template', rationale: step.description },
        });
      } else {
        skippedSteps.push(step.id);
      }
      continue;
    }

    const xIdx = resolveChannelIndex(dataset, step.xMarker);
    if (xIdx < 0) {
      skippedSteps.push(step.id);
      continue;
    }
    const xCh = dataset.channels[xIdx];
    const xTx = getOwn(options.transforms, xCh.name) ?? defaultTransformForChannel(xCh, dataset.modality);
    const parentMask =
      step.parentId && step.parentId !== 'root' ? tplMasks.get(step.parentId) ?? tplRootMask : tplRootMask;
    const parentCount =
      step.parentId && step.parentId !== 'root' ? (tplCounts.get(step.parentId) ?? 0) : tplRootCount;
    const stepText = `${step.id} ${step.name} ${step.description}`;

    if (step.gateType === 'range' || !step.yMarker) {
      const hasExplicitRange =
        step.defaultBounds?.xMin !== undefined || step.defaultBounds?.xMax !== undefined;
      if (parentCount === 0 && !hasExplicitRange) {
        skippedSteps.push(step.id);
        continue;
      }

      let autoMin: number;
      let autoMax: number;

      const isDnaG1 = /\b(?:g0\/?g1|g1|2n|diploid)\b/i.test(stepText);
      const isDnaG2 = /\b(?:g2\/?m|g2|4n|tetraploid)\b/i.test(stepText);
      const isDnaS = /\bs[\s_-]*phase\b/i.test(stepText);
      const isCfseUndiv = /\bundivided\b|\bg0\b/i.test(stepText) && /cfse|ctv|celltrace|prolif|div/i.test(`${pack.id} ${stepText}`);
      const isCfseDiv = /\bdivided\b|\bg1\b/i.test(stepText) && !isCfseUndiv && /cfse|ctv|celltrace|prolif|div/i.test(`${pack.id} ${stepText}`);

      if (isDnaG1 || isDnaG2 || isDnaS) {
        const sortedX = collectTransformedSorted(dataset.columns[xIdx], parentMask, xTx);
        const nBins = 120;
        const hist = new Float64Array(nBins);
        for (let i = 0; i < sortedX.length; i++) {
          const b = Math.min(nBins - 1, Math.max(0, Math.floor(clamp01(sortedX[i]) * nBins)));
          hist[b] += 1;
        }
        const smooth = new Float64Array(nBins);
        for (let i = 0; i < nBins; i++) {
          let acc = 0;
          let wSum = 0;
          for (let k = -3; k <= 3; k++) {
            const bi = Math.max(0, Math.min(nBins - 1, i + k));
            const w = Math.exp(-0.5 * (k / 1.4) ** 2);
            acc += hist[bi] * w;
            wSum += w;
          }
          smooth[i] = acc / wSum;
        }
        let g1Bin = 2;
        let g1Peak = -1;
        for (let i = 2; i < Math.floor(nBins * 0.65); i++) {
          if (smooth[i] > g1Peak) {
            g1Peak = smooth[i];
            g1Bin = i;
          }
        }
        let lh = g1Bin;
        while (lh > 0 && smooth[lh] > g1Peak * 0.5) lh--;
        const p1 = (g1Bin + 0.5) / nBins;
        const s1 = Math.max(0.015, ((g1Bin - lh) / nBins) / Math.sqrt(2 * Math.LN2));
        const raw1 = inverseTransformValue(p1, xTx);
        const expP2 = Number.isFinite(raw1) && raw1 > 0
          ? clamp01(forwardTransformValue(raw1 * 2, xTx))
          : clamp01(p1 * 2);
        const lo2 = Math.max(g1Bin + Math.max(6, Math.ceil(3 * s1 * nBins)), Math.floor((expP2 - 0.14) * nBins));
        const hi2 = Math.min(nBins - 2, Math.ceil((expP2 + 0.14) * nBins));
        let g2Bin = Math.min(nBins - 2, Math.max(lo2, Math.round(expP2 * nBins)));
        let g2Peak = -1;
        for (let i = lo2; i <= hi2; i++) {
          if (smooth[i] > g2Peak) {
            g2Peak = smooth[i];
            g2Bin = i;
          }
        }
        let rh = g2Bin;
        while (rh < nBins - 1 && smooth[rh] > g2Peak * 0.5) rh++;
        const p2 = (g2Bin + 0.5) / nBins;
        const s2 = Math.max(s1, ((rh - g2Bin) / nBins) / Math.sqrt(2 * Math.LN2));
        const mid = 0.5 * (p1 + p2);
        const g1Hi = clamp01(Math.min(mid - 0.01, p1 + 2.6 * s1));
        const g2Lo = clamp01(Math.max(mid + 0.01, p2 - 2.6 * s2));
        if (isDnaG1) {
          autoMin = clamp01(p1 - 2.6 * s1);
          autoMax = g1Hi;
        } else if (isDnaG2) {
          autoMin = g2Lo;
          autoMax = clamp01(p2 + 2.8 * s2);
        } else {
          autoMin = g1Hi;
          autoMax = Math.max(g1Hi + 0.01, g2Lo);
        }
      } else if (isCfseUndiv || isCfseDiv) {
        const sortedX = collectTransformedSorted(dataset.columns[xIdx], parentMask, xTx);
        const nBins = 120;
        const hist = new Float64Array(nBins);
        for (let i = 0; i < sortedX.length; i++) {
          const b = Math.min(nBins - 1, Math.max(0, Math.floor(clamp01(sortedX[i]) * nBins)));
          hist[b] += 1;
        }
        const smooth = new Float64Array(nBins);
        let maxK = 0;
        for (let i = 0; i < nBins; i++) {
          let acc = 0;
          let wSum = 0;
          for (let k = -3; k <= 3; k++) {
            const bi = Math.max(0, Math.min(nBins - 1, i + k));
            const w = Math.exp(-0.5 * (k / 1.5) ** 2);
            acc += hist[bi] * w;
            wSum += w;
          }
          smooth[i] = acc / wSum;
          if (smooth[i] > maxK) maxK = smooth[i];
        }
        let g0Bin = Math.floor(nBins * 0.85);
        for (let i = nBins - 3; i >= 2; i--) {
          if (smooth[i] >= maxK * 0.12 && smooth[i] >= smooth[i - 1] && smooth[i] >= smooth[i + 1]) {
            g0Bin = i;
            break;
          }
        }
        let rh = g0Bin;
        while (rh < nBins - 1 && smooth[rh] > smooth[g0Bin] * 0.5) rh++;
        const g0 = (g0Bin + 0.5) / nBins;
        const s0 = Math.max(0.018, ((rh - g0Bin) / nBins) / Math.sqrt(2 * Math.LN2));
        const g0Cut = clamp01(g0 - Math.max(0.035, 2.4 * s0));
        if (isCfseUndiv) {
          autoMin = g0Cut;
          autoMax = 1.0;
        } else {
          autoMin = 0.0;
          autoMax = g0Cut;
        }
      } else {
        const split = detectBimodalThreshold(dataset.columns[xIdx], parentMask, xTx);
        const pol = inferAxisPolarity(step.xMarker, xCh, stepText, 'pos');
        if (pol === 'neg') {
          autoMin = 0.0;
          autoMax = clamp01(split.threshold);
        } else {
          autoMin = clamp01(split.threshold);
          autoMax = 1.0;
        }
      }

      const min = step.defaultBounds?.xMin ?? Number(autoMin.toFixed(4));
      const max = step.defaultBounds?.xMax ?? Number(autoMax.toFixed(4));
      addTemplateGate({
        id: step.id,
        name: step.name,
        parentId: step.parentId,
        type: 'range',
        xChannel: xCh.name,
        min,
        max,
        coordinateSpace: 'display',
        metadata: { proposedBy: 'template', rationale: step.description },
      });
      continue;
    }

    const yIdx = resolveChannelIndex(dataset, step.yMarker);
    if (yIdx < 0) {
      skippedSteps.push(step.id);
      continue;
    }
    const yCh = dataset.channels[yIdx];
    const yTx = options.transforms?.[yCh.name] ?? defaultTransformForChannel(yCh, dataset.modality);

    if (step.gateType === 'polygon') {
      if (parentCount === 0 && !step.defaultBounds?.polygon) {
        skippedSteps.push(step.id);
        continue;
      }
      let verts: Array<[number, number]>;
      if (step.defaultBounds?.polygon) {
        verts = step.defaultBounds.polygon;
      } else if (/singlet/i.test(stepText)) {
        verts = fitSingletDiagonalPolygon(
          dataset.columns[xIdx],
          dataset.columns[yIdx],
          parentMask,
          xTx,
          yTx,
        ).vertices;
      } else if (/blast|non-?debris|^cells\b|\bcells\b/i.test(`${step.id} ${step.name}`)) {
        verts = fitScatterCellsPolygon(
          dataset.columns[xIdx],
          dataset.columns[yIdx],
          parentMask,
          xTx,
          yTx,
        ).vertices;
      } else if (/lymph/i.test(`${step.id} ${step.name}`)) {
        verts = fitLymphocyteScatterPolygon(
          dataset.columns[xIdx],
          dataset.columns[yIdx],
          parentMask,
          xTx,
          yTx,
        ).vertices;
      } else {
        verts = fitScatterCellsPolygon(
          dataset.columns[xIdx],
          dataset.columns[yIdx],
          parentMask,
          xTx,
          yTx,
        ).vertices;
      }
      addTemplateGate({
        id: step.id,
        name: step.name,
        parentId: step.parentId,
        type: 'polygon',
        xChannel: xCh.name,
        yChannel: yCh.name,
        vertices: verts,
        coordinateSpace: 'display',
        metadata: { proposedBy: 'template', rationale: step.description },
      });
    } else if (step.gateType === 'ellipse') {
      if (parentCount === 0) {
        skippedSteps.push(step.id);
        continue;
      }
      const xSplit = detectBimodalThreshold(dataset.columns[xIdx], parentMask, xTx);
      const ySplit = detectBimodalThreshold(dataset.columns[yIdx], parentMask, yTx);
      const txX = transformColumn(dataset.columns[xIdx], xTx);
      const txY = transformColumn(dataset.columns[yIdx], yTx);
      const isBeadA = /beads?_a\b|class\s*a\b|population\s*a\b|smaller\s*bead/i.test(stepText);
      const isBeadB = /beads?_b\b|class\s*b\b|population\s*b\b|larger\s*bead/i.test(stepText);
      const isDoublePos = /\+\s*[a-z0-9_-]+\+|double-?positive|intact/i.test(stepText);

      const xs: number[] = [];
      const ys: number[] = [];
      let beadCut = xSplit.threshold;
      if ((isBeadA || isBeadB) && !xSplit.isBimodal) {
        const sortedAllX = collectTransformedSorted(dataset.columns[xIdx], parentMask, xTx);
        beadCut = quantileSorted(sortedAllX, 0.5);
      }

      for (let i = 0; i < dataset.eventCount; i++) {
        if (parentMask && !parentMask[i]) continue;
        const vx = txX[i];
        const vy = txY[i];
        if (!Number.isFinite(vx) || !Number.isFinite(vy)) continue;
        const cxv = clamp01(vx);
        const cyv = clamp01(vy);
        if (isBeadA && cxv > beadCut) continue;
        if (isBeadB && cxv <= beadCut) continue;
        if (isDoublePos) {
          if (xSplit.isBimodal && cxv < xSplit.threshold) continue;
          if (ySplit.isBimodal && cyv < ySplit.threshold) continue;
        }
        xs.push(cxv);
        ys.push(cyv);
      }

      const fitted = fitDataEllipse(xs, ys);
      addTemplateGate({
        id: step.id,
        name: step.name,
        parentId: step.parentId,
        type: 'ellipse',
        xChannel: xCh.name,
        yChannel: yCh.name,
        cx: fitted.cx,
        cy: fitted.cy,
        rx: fitted.rx,
        ry: fitted.ry,
        angleRad: fitted.angleRad,
        coordinateSpace: 'display',
        metadata: { proposedBy: 'template', rationale: step.description },
      });
    } else if (step.gateType === 'quadrant') {
      if (parentCount === 0 && !step.defaultBounds?.quadrantCenter) {
        skippedSteps.push(step.id);
        continue;
      }
      const xSplit = detectBimodalThreshold(dataset.columns[xIdx], parentMask, xTx);
      const ySplit = detectBimodalThreshold(dataset.columns[yIdx], parentMask, yTx);
      const [cx, cy] = step.defaultBounds?.quadrantCenter ?? [
        clamp01(xSplit.threshold),
        clamp01(ySplit.threshold),
      ];
      const xLabel = xCh.stain || xCh.name;
      const yLabel = yCh.stain || yCh.name;
      const quadSpecs: Array<{ region: 'Q1' | 'Q2' | 'Q3' | 'Q4'; suffix: string }> = [
        { region: 'Q1', suffix: `${xLabel}- ${yLabel}+` },
        { region: 'Q2', suffix: `${xLabel}+ ${yLabel}+` },
        { region: 'Q3', suffix: `${xLabel}+ ${yLabel}-` },
        { region: 'Q4', suffix: `${xLabel}- ${yLabel}-` },
      ];
      for (const q of quadSpecs) {
        addTemplateGate({
          id: `${step.id}_${q.region.toLowerCase()}`,
          name: `${step.name} ${q.region} (${q.suffix})`,
          parentId: step.parentId,
          type: 'quadrant',
          xChannel: xCh.name,
          yChannel: yCh.name,
          cx,
          cy,
          region: q.region,
          coordinateSpace: 'display',
          metadata: { proposedBy: 'template', rationale: step.description },
        });
      }
    } else {
      const hasExplicitRect =
        step.defaultBounds?.xMin !== undefined ||
        step.defaultBounds?.xMax !== undefined ||
        step.defaultBounds?.yMin !== undefined ||
        step.defaultBounds?.yMax !== undefined;
      if (parentCount === 0 && !hasExplicitRect) {
        skippedSteps.push(step.id);
        continue;
      }

      const xSplit = detectBimodalThreshold(dataset.columns[xIdx], parentMask, xTx);
      const ySplit = detectBimodalThreshold(dataset.columns[yIdx], parentMask, yTx);
      const xPol = inferAxisPolarity(step.xMarker, xCh, stepText, 'pos');
      const yPol = inferAxisPolarity(
        step.yMarker,
        yCh,
        stepText,
        yCh.isScatterOrTime ? 'all' : /event[\s_-]*length/i.test(step.xMarker) ? 'all' : 'neg',
      );

      const resolveAxisBounds = (
        col: Float32Array,
        ch: ChannelMeta,
        tx: TransformSpec,
        split: BimodalSplit,
        pol: 'pos' | 'neg' | 'all',
        isEventLength: boolean,
      ): [number, number] => {
        if (pol === 'all') {
          if (ch.isScatterOrTime) return [0.0, 0.99];
          const sorted = collectTransformedSorted(col, parentMask, tx);
          if (sorted.length < 10) return [0.0, 1.0];
          return [
            clamp01(Math.max(0, quantileSorted(sorted, 0.01) - 0.03)),
            clamp01(Math.min(1, quantileSorted(sorted, 0.99) + 0.03)),
          ];
        }
        if (isEventLength) {
          if (split.isBimodal) return [0.0, clamp01(split.threshold)];
          const sorted = collectTransformedSorted(col, parentMask, tx);
          if (sorted.length < 10) return [0.0, 0.75];
          const p50 = quantileSorted(sorted, 0.5);
          const devs = Float32Array.from(sorted, (v) => Math.abs(v - p50)).sort();
          const rsd = 1.4826 * quantileSorted(devs, 0.5);
          const hi = Math.min(quantileSorted(sorted, 0.96) + 0.01, p50 + Math.max(0.06, 2.5 * rsd));
          const lo = Math.max(0, quantileSorted(sorted, 0.005) - 0.01);
          return [clamp01(lo), clamp01(Math.max(lo + 0.05, hi))];
        }
        if (pol === 'neg') {
          if (split.isBimodal) return [0.0, clamp01(split.threshold)];
          const sorted = collectTransformedSorted(col, parentMask, tx);
          if (sorted.length >= 20 && quantileSorted(sorted, 0.98) < 0.45) {
            return [0.0, clamp01(Math.min(0.6, quantileSorted(sorted, 0.98) + 0.05))];
          }
          return [0.0, clamp01(split.threshold)];
        }
        // pol === 'pos'
        if (split.isBimodal) return [clamp01(split.threshold), 1.0];
        const sorted = collectTransformedSorted(col, parentMask, tx);
        if (sorted.length >= 20 && quantileSorted(sorted, 0.02) >= 0.35 && quantileSorted(sorted, 0.5) >= 0.45) {
          // Unimodal bright positive (e.g. CD45+ on pure leukocytes)
          return [clamp01(Math.max(0.15, quantileSorted(sorted, 0.02) - 0.04)), 1.0];
        }
        return [clamp01(split.threshold), 1.0];
      };

      const [autoXMin, autoXMax] = resolveAxisBounds(
        dataset.columns[xIdx],
        xCh,
        xTx,
        xSplit,
        xPol,
        /event[\s_-]*length/i.test(`${step.xMarker} ${xCh.name}`),
      );
      const [autoYMin, autoYMax] = resolveAxisBounds(
        dataset.columns[yIdx],
        yCh,
        yTx,
        ySplit,
        yPol,
        /event[\s_-]*length/i.test(`${step.yMarker} ${yCh.name}`),
      );

      const xMin = step.defaultBounds?.xMin ?? Number(autoXMin.toFixed(4));
      const xMax = step.defaultBounds?.xMax ?? Number(autoXMax.toFixed(4));
      const yMin = step.defaultBounds?.yMin ?? Number(autoYMin.toFixed(4));
      const yMax = step.defaultBounds?.yMax ?? Number(autoYMax.toFixed(4));
      addTemplateGate({
        id: step.id,
        name: step.name,
        parentId: step.parentId,
        type: 'rectangle',
        xChannel: xCh.name,
        yChannel: yCh.name,
        xMin,
        xMax,
        yMin,
        yMax,
        coordinateSpace: 'display',
        metadata: { proposedBy: 'template', rationale: step.description },
      });
    }
  }

  const evaluation: GateEvaluationResult = {
    order: gates.map((g) => g.id),
    masks: tplMasks,
    counts: tplCounts,
    rootMask: tplRootMask,
  };
  return { gates, evaluation, skippedSteps };
}

export { inverseTransformValue };
