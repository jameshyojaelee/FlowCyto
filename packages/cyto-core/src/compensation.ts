import { formatSpilloverKeyword } from './codecs/fcs.js';
import { detectBimodalThreshold } from './gating.js';
import { computeUnmixingModelFingerprint } from './hash.js';
import { defaultTransformForChannel, transformColumn } from './transforms.js';
import type {
  ChannelMeta,
  CompensationMatrix,
  CompensationQcStatus,
  FcsDataset,
  SpectralUnmixingModel,
  SpilloverMatrixData,
  TransformSpec,
} from './types.js';

/** Default 2-norm condition number above which spillover matrices emit a numerical QC warning. */
export const SPILLOVER_CONDITION_WARN_THRESHOLD = 1_000;

/** Default 2-norm condition number above which spillover matrices are refused as critically ill-conditioned. */
export const SPILLOVER_CONDITION_MAX_THRESHOLD = 1e12;

/** Maximum 2-norm condition number permitted for full or reduced spectral signature matrices before refusal / unobservability flagging. */
export const SPECTRAL_SIGNATURE_MAX_CONDITION_NUMBER = 1e8;

const FLOAT32_MAX_FINITE = 3.4028234663852886e38;

function clampFloat32Finite(val: number): number {
  if (!Number.isFinite(val)) return val;
  if (val > FLOAT32_MAX_FINITE) return FLOAT32_MAX_FINITE;
  if (val < -FLOAT32_MAX_FINITE) return -FLOAT32_MAX_FINITE;
  return val;
}

export type SpilloverErrorCode =
  | 'SPILLOVER_EMPTY'
  | 'SPILLOVER_NON_SQUARE'
  | 'SPILLOVER_DIMENSION_MISMATCH'
  | 'SPILLOVER_DUPLICATE_CHANNEL'
  | 'SPILLOVER_NON_FINITE'
  | 'SPILLOVER_NON_POSITIVE_DIAGONAL'
  | 'SPILLOVER_SINGULAR'
  | 'SPILLOVER_ILL_CONDITIONED';

export class SpilloverMatrixError extends Error {
  readonly code: SpilloverErrorCode;
  readonly qcStatus = 'fail' as const;
  readonly conditionNumber?: number;
  readonly determinant?: number;
  readonly scaledDeterminant?: number;

  constructor(
    code: SpilloverErrorCode,
    message: string,
    meta?: {
      conditionNumber?: number;
      determinant?: number;
      scaledDeterminant?: number;
    },
  ) {
    super(message);
    this.name = 'SpilloverMatrixError';
    this.code = code;
    this.conditionNumber = meta?.conditionNumber;
    this.determinant = meta?.determinant;
    this.scaledDeterminant = meta?.scaledDeterminant;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface SpilloverValidationOptions {
  /** Warning threshold for 2-norm condition number (default 1e3). */
  warnConditionNumber?: number;
  /** Maximum allowed 2-norm condition number before refusal (default 1e12). */
  maxConditionNumber?: number;
}

export interface SpilloverValidationReport {
  valid: boolean;
  qcStatus: CompensationQcStatus;
  code?: SpilloverErrorCode;
  dimension: number;
  conditionNumber: number;
  determinant: number;
  scaledDeterminant: number;
  warnings: string[];
  error?: string;
}

function matrixMaxAbs(M: readonly (readonly number[])[]): number {
  let maxAbs = 0;
  for (let i = 0; i < M.length; i++) {
    const row = M[i];
    if (!row) return Infinity;
    for (let j = 0; j < row.length; j++) {
      const v = row[j];
      if (typeof v !== 'number' || !Number.isFinite(v)) return Infinity;
      const av = Math.abs(v);
      if (av > maxAbs) maxAbs = av;
    }
  }
  return maxAbs;
}

function scaledMatrixInfinityNorm(M: readonly (readonly number[])[], scale: number): number {
  if (!(scale > 0) || !Number.isFinite(scale)) return Infinity;
  let maxRowSum = 0;
  for (let i = 0; i < M.length; i++) {
    const row = M[i];
    if (!row) return Infinity;
    let sum = 0;
    for (let j = 0; j < row.length; j++) {
      const v = row[j];
      if (typeof v !== 'number' || !Number.isFinite(v)) return Infinity;
      sum += Math.abs(v / scale);
    }
    if (sum > maxRowSum) maxRowSum = sum;
  }
  return maxRowSum;
}

function resolveValidationThresholds(options?: SpilloverValidationOptions): {
  warnThreshold: number;
  maxThreshold: number;
} {
  let maxThreshold = SPILLOVER_CONDITION_MAX_THRESHOLD;
  if (options?.maxConditionNumber !== undefined) {
    if (
      typeof options.maxConditionNumber !== 'number' ||
      !Number.isFinite(options.maxConditionNumber) ||
      options.maxConditionNumber < 1
    ) {
      throw new SpilloverMatrixError(
        'SPILLOVER_ILL_CONDITIONED',
        `Invalid maxConditionNumber option (${String(options.maxConditionNumber)}); expected a finite number >= 1`,
      );
    }
    maxThreshold = options.maxConditionNumber;
  }

  let warnThreshold = Math.min(SPILLOVER_CONDITION_WARN_THRESHOLD, maxThreshold);
  if (options?.warnConditionNumber !== undefined) {
    if (
      typeof options.warnConditionNumber !== 'number' ||
      !Number.isFinite(options.warnConditionNumber) ||
      options.warnConditionNumber < 1
    ) {
      throw new SpilloverMatrixError(
        'SPILLOVER_ILL_CONDITIONED',
        `Invalid warnConditionNumber option (${String(options.warnConditionNumber)}); expected a finite number >= 1`,
      );
    }
    warnThreshold = options.warnConditionNumber;
  }
  return { warnThreshold, maxThreshold };
}

function invertMatrixInternal(matrix: readonly (readonly number[])[]): {
  inverse: number[][];
  determinant: number;
  scaledDeterminant: number;
} {
  if (!Array.isArray(matrix) || matrix.length === 0) {
    throw new SpilloverMatrixError('SPILLOVER_EMPTY', 'Cannot invert an empty matrix');
  }
  const n = matrix.length;
  let maxEntry = 0;
  let sumLogRowNorm = 0;
  let zeroRowFound = false;

  const a: Float64Array[] = Array.from({ length: n }, (_, i) => {
    const srcRow = matrix[i];
    if (!Array.isArray(srcRow) || srcRow.length !== n) {
      throw new SpilloverMatrixError(
        'SPILLOVER_NON_SQUARE',
        `Matrix must be square (${n}x${n}), but row ${i} has length ${Array.isArray(srcRow) ? srcRow.length : 0}`,
      );
    }
    const row = new Float64Array(2 * n);
    let rowMax = 0;
    for (let j = 0; j < n; j++) {
      const val = srcRow[j];
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        throw new SpilloverMatrixError(
          'SPILLOVER_NON_FINITE',
          `Matrix contains non-finite value (${String(val)}) at [${i}, ${j}]`,
        );
      }
      const absV = Math.abs(val);
      if (absV > maxEntry) maxEntry = absV;
      if (absV > rowMax) rowMax = absV;
      row[j] = val;
    }
    if (rowMax > 0) {
      let scaledNormSq = 0;
      for (let j = 0; j < n; j++) {
        const u = srcRow[j] / rowMax;
        scaledNormSq += u * u;
      }
      sumLogRowNorm += Math.log(rowMax) + 0.5 * Math.log(scaledNormSq);
    } else {
      zeroRowFound = true;
    }
    row[n + i] = 1;
    return row;
  });

  if (maxEntry === 0 || zeroRowFound) {
    throw new SpilloverMatrixError(
      'SPILLOVER_SINGULAR',
      maxEntry === 0
        ? 'Matrix is singular (all entries are zero)'
        : 'Matrix is singular (contains an all-zero row)',
      { conditionNumber: Infinity, determinant: 0, scaledDeterminant: 0 },
    );
  }
  const pivTol = 1e-14 * maxEntry;
  let swapSign = 1;
  let pivotSign = 1;
  let logAbsDet = 0;

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(a[col][col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(a[r][col]);
      if (v > maxAbs) {
        maxAbs = v;
        pivotRow = r;
      }
    }
    if (!Number.isFinite(maxAbs) || maxAbs < pivTol) {
      throw new SpilloverMatrixError(
        'SPILLOVER_SINGULAR',
        `Matrix is singular or nearly singular at pivot column ${col}`,
        { conditionNumber: Infinity, determinant: 0, scaledDeterminant: 0 },
      );
    }
    if (pivotRow !== col) {
      const tmp = a[col];
      a[col] = a[pivotRow];
      a[pivotRow] = tmp;
      swapSign = -swapSign;
    }
    const pivotVal = a[col][col];
    if (pivotVal < 0) pivotSign = -pivotSign;
    logAbsDet += Math.log(Math.abs(pivotVal));

    const rowCol = a[col];
    for (let j = col; j < 2 * n; j++) {
      rowCol[j] /= pivotVal;
    }
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = a[r][col];
      if (factor === 0) continue;
      const rowR = a[r];
      for (let j = col; j < 2 * n; j++) {
        rowR[j] -= factor * rowCol[j];
      }
    }
  }

  const inverse = Array.from({ length: n }, (_, i) => {
    const out = new Array<number>(n);
    for (let j = 0; j < n; j++) {
      const v = a[i][n + j];
      if (!Number.isFinite(v)) {
        throw new SpilloverMatrixError(
          'SPILLOVER_SINGULAR',
          `Matrix inversion produced non-finite value at [${i}, ${j}]`,
          { conditionNumber: Infinity, determinant: 0, scaledDeterminant: 0 },
        );
      }
      out[j] = Object.is(v, -0) ? 0 : v;
    }
    return out;
  });

  const rawDet = swapSign * pivotSign * Math.exp(logAbsDet);
  const determinant = Number.isFinite(rawDet) ? (Object.is(rawDet, -0) ? 0 : rawDet) : rawDet;
  const hadamardRatio = Math.exp(logAbsDet - sumLogRowNorm);
  const scaledDeterminant = Number.isFinite(hadamardRatio)
    ? Math.max(0, Math.min(1, hadamardRatio))
    : 0;

  return { inverse, determinant, scaledDeterminant };
}

/** Invert a square matrix using Gauss-Jordan elimination with partial pivoting (Float64). */
export function invertMatrix(matrix: readonly (readonly number[])[]): number[][] {
  return invertMatrixInternal(matrix).inverse;
}

/** Symmetric cyclic Jacobi eigendecomposition returning eigenvalues of a real symmetric matrix. */
export function symmetricEigenvalues(mat: readonly (readonly number[])[]): number[] {
  const n = mat.length;
  if (n === 0) return [];
  if (n === 1) return [mat[0][0]];
  const A = mat.map((r) => Float64Array.from(r));

  let globalScale = 0;
  for (let i = 0; i < n; i++) {
    for (let j = i; j < n; j++) {
      const av = Math.abs(A[i][j]);
      if (av > globalScale) globalScale = av;
    }
  }
  if (!(globalScale > 0) || !Number.isFinite(globalScale)) {
    return Array.from({ length: n }, (_, i) => A[i][i]);
  }

  for (let sweep = 0; sweep < 50; sweep++) {
    let maxOff = 0;
    let maxDiag = 0;
    for (let i = 0; i < n; i++) {
      const dAbs = Math.abs(A[i][i]);
      if (dAbs > maxDiag) maxDiag = dAbs;
      for (let j = i + 1; j < n; j++) {
        const v = Math.abs(A[i][j]);
        if (v > maxOff) maxOff = v;
      }
    }
    const diagScale = Math.max(maxDiag, maxOff);
    if (!(diagScale > 0) || maxOff <= 1e-14 * diagScale) break;

    const thresh = sweep < 3 ? (0.2 * maxOff) / (n * n) : 0;
    for (let p = 0; p < n - 1; p++) {
      for (let q = p + 1; q < n; q++) {
        const apq = A[p][q];
        const absApq = Math.abs(apq);
        if (absApq <= 1e-15 * diagScale || absApq < thresh) continue;

        const app = A[p][p];
        const aqq = A[q][q];
        const tau = (aqq - app) / (2 * apq);
        const t = tau >= 0 ? 1 / (tau + Math.hypot(1, tau)) : -1 / (-tau + Math.hypot(1, tau));
        const c = 1 / Math.hypot(1, t);
        const s = t * c;

        A[p][p] = app - t * apq;
        A[q][q] = aqq + t * apq;
        A[p][q] = 0;
        A[q][p] = 0;

        for (let k = 0; k < n; k++) {
          if (k === p || k === q) continue;
          const akp = A[k][p];
          const akq = A[k][q];
          const np = c * akp - s * akq;
          const nq = s * akp + c * akq;
          A[k][p] = np;
          A[p][k] = np;
          A[k][q] = nq;
          A[q][k] = nq;
        }
      }
    }
  }

  return Array.from({ length: n }, (_, i) => A[i][i]);
}

/**
 * Compute exact 2-norm condition number sigma_max(M) / sigma_min(M) via one-sided Hestenes Jacobi SVD
 * directly on M (avoids squaring condition number in M^T M and handles arbitrary matrix scales cleanly).
 */
export function matrixConditionNumber(M: readonly (readonly number[])[]): number {
  if (!Array.isArray(M) || M.length === 0) return Infinity;
  const rows = M.length;
  const cols = Array.isArray(M[0]) ? M[0].length : 0;
  if (cols === 0 || rows < cols) return Infinity; // Empty or underdetermined matrix cannot have full column rank

  // Pre-scan shape, finiteness, and global maxAbs so scaling V by 1/maxAbs prevents x*x overflow/underflow
  // across the entire IEEE-754 Float64 range (e.g. 1e-300 to 1e300).
  let maxAbs = 0;
  for (let r = 0; r < rows; r++) {
    const row = M[r];
    if (!Array.isArray(row) || row.length !== cols) return Infinity;
    for (let c = 0; c < cols; c++) {
      const val = row[c];
      if (typeof val !== 'number' || !Number.isFinite(val)) return Infinity;
      const av = Math.abs(val);
      if (av > maxAbs) maxAbs = av;
    }
  }
  if (!(maxAbs > 0)) return Infinity;

  const V: Float64Array[] = Array.from({ length: cols }, () => new Float64Array(rows));
  for (let r = 0; r < rows; r++) {
    const row = M[r];
    for (let c = 0; c < cols; c++) {
      V[c][r] = row[c] / maxAbs;
    }
  }

  if (cols === 1) {
    return 1;
  }

  // One-sided Hestenes Jacobi orthogonalization of columns
  for (let sweep = 0; sweep < 80; sweep++) {
    let rotated = false;
    for (let p = 0; p < cols - 1; p++) {
      const vp = V[p];
      for (let q = p + 1; q < cols; q++) {
        const vq = V[q];
        let a = 0;
        let b = 0;
        let cDot = 0;
        for (let r = 0; r < rows; r++) {
          const x = vp[r];
          const y = vq[r];
          a += x * x;
          b += y * y;
          cDot += x * y;
        }
        const denomScale = Math.sqrt(a * b);
        if (!(denomScale > 0) || Math.abs(cDot) <= 1e-15 * denomScale) continue;

        rotated = true;
        const tau = (b - a) / (2 * cDot);
        const t = tau >= 0 ? 1 / (tau + Math.hypot(1, tau)) : -1 / (-tau + Math.hypot(1, tau));
        const cs = 1 / Math.hypot(1, t);
        const sn = t * cs;
        for (let r = 0; r < rows; r++) {
          const x = vp[r];
          const y = vq[r];
          vp[r] = cs * x - sn * y;
          vq[r] = sn * x + cs * y;
        }
      }
    }
    if (!rotated) break;
  }

  let maxSigma = 0;
  let minSigma = Infinity;
  for (let c = 0; c < cols; c++) {
    let normSq = 0;
    const vc = V[c];
    for (let r = 0; r < rows; r++) normSq += vc[r] * vc[r];
    const sigma = Math.sqrt(normSq);
    if (sigma > maxSigma) maxSigma = sigma;
    if (sigma < minSigma) minSigma = sigma;
  }
  if (!(maxSigma > 0) || minSigma <= 1e-14 * maxSigma) return Infinity;
  return maxSigma / minSigma;
}

/**
 * Check whether a square spillover matrix is physically valid and numerically invertible
 * (square, finite entries, strictly positive diagonal, non-singular, and conditionNumber <= maxConditionNumber).
 */
export function isSpilloverInvertible(
  matrix: readonly (readonly number[])[],
  options?: SpilloverValidationOptions,
): boolean {
  if (!Array.isArray(matrix) || matrix.length === 0) return false;
  const channels = Array.from({ length: matrix.length }, (_, i) => `CH_${i + 1}`);
  return validateSpilloverMatrix(
    { channels, matrix: matrix.map((r) => (Array.isArray(r) ? [...r] : [])) },
    options,
  ).valid;
}

/**
 * Compute a scale-invariant Tikhonov-regularized Moore-Penrose pseudoinverse (S^T S + λ I)^{-1} S^T
 * for rank-deficient / singular spillover matrices without overflow, underflow, or NaN/Inf.
 */
function computeRegularizedPseudoInverse(matrix: readonly (readonly number[])[]): number[][] {
  const n = matrix.length;
  let maxAbs = 0;
  for (let r = 0; r < n; r++) {
    const row = matrix[r];
    if (!row || row.length !== n) {
      throw new Error(`Spillover matrix row ${r} has invalid length`);
    }
    for (let c = 0; c < n; c++) {
      const v = row[c];
      if (!Number.isFinite(v)) {
        throw new Error(`Spillover matrix contains non-finite value at [${r}, ${c}]`);
      }
      const av = Math.abs(v);
      if (av > maxAbs) maxAbs = av;
    }
  }
  if (!(maxAbs > 0)) {
    throw new Error('Matrix is singular (all entries are zero)');
  }
  const invScale = 1 / maxAbs;
  // Form scale-normalized symmetric Gram matrix G = S_scaled^T S_scaled (n x n)
  const G: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  let maxDiag = 0;
  for (let i = 0; i < n; i++) {
    for (let j = i; j < n; j++) {
      let s = 0;
      for (let k = 0; k < n; k++) {
        const a = matrix[k][i] * invScale;
        const b = matrix[k][j] * invScale;
        s += a * b;
      }
      G[i][j] = s;
      G[j][i] = s;
    }
    if (G[i][i] > maxDiag) maxDiag = G[i][i];
  }
  if (!(maxDiag > 0)) {
    throw new Error('Matrix is singular (all entries are zero)');
  }
  const lambda = 1e-6 * maxDiag;
  for (let i = 0; i < n; i++) G[i][i] += lambda;
  const Ginv = invertMatrix(G);
  // Return (Ginv * S_scaled^T) * invScale
  return Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) => {
      let s = 0;
      for (let k = 0; k < n; k++) s += Ginv[i][k] * (matrix[j][k] * invScale);
      return s * invScale;
    }),
  );
}

/** Diagnose duplicate/collinear channel pairs (e.g. Gallios FL3-H/FL3-A all-1s blocks) for clearer errors. */
function diagnoseSingularity(
  channels: readonly string[],
  matrix: readonly (readonly number[])[],
): string {
  const k = channels.length;
  const dupPairs: string[] = [];
  const nearCollinearPairs: string[] = [];
  for (let i = 0; i < k && dupPairs.length < 3; i++) {
    const ri = matrix[i];
    if (!ri) continue;
    let normI = 0;
    for (let c = 0; c < k; c++) normI += (ri[c] ?? 0) ** 2;
    normI = Math.sqrt(normI);
    for (let j = i + 1; j < k && dupPairs.length < 3; j++) {
      const rj = matrix[j];
      if (!rj) continue;
      let maxDiff = 0;
      let dot = 0;
      let normJ = 0;
      for (let c = 0; c < k; c++) {
        const a = ri[c] ?? 0;
        const b = rj[c] ?? 0;
        const d = Math.abs(a - b);
        if (d > maxDiff) maxDiff = d;
        dot += a * b;
        normJ += b * b;
      }
      normJ = Math.sqrt(normJ);
      if (maxDiff <= 1e-9) {
        dupPairs.push(`${channels[i]}/${channels[j]}`);
      } else if (normI > 0 && normJ > 0 && Math.abs(dot) / (normI * normJ) >= 1 - 1e-6) {
        if (nearCollinearPairs.length < 3) {
          nearCollinearPairs.push(`${channels[i]}/${channels[j]}`);
        }
      }
    }
  }
  if (dupPairs.length > 0) {
    return ` (identical spillover rows for ${dupPairs.join(', ')}; remove redundant Height/Area or duplicate detector channels)`;
  }
  if (nearCollinearPairs.length > 0) {
    return ` (near-collinear spillover rows for ${nearCollinearPairs.join(', ')}; check co-emitting fluorophores or duplicate detectors)`;
  }
  return '';
}

function validateSpilloverStructureAndEntries(spill: SpilloverMatrixData): {
  dimension: number;
  channels: string[];
} {
  if (!spill || !Array.isArray(spill.channels) || !Array.isArray(spill.matrix)) {
    throw new SpilloverMatrixError(
      'SPILLOVER_EMPTY',
      'Spillover matrix input must provide channels and matrix arrays',
    );
  }
  const rows = spill.matrix.length;
  for (let i = 0; i < rows; i++) {
    const r = spill.matrix[i];
    if (!Array.isArray(r) || r.length !== rows) {
      throw new SpilloverMatrixError(
        'SPILLOVER_NON_SQUARE',
        `Spillover matrix must be square (${rows}x${rows}), but row ${i} has length ${Array.isArray(r) ? r.length : 0}`,
      );
    }
  }
  if (spill.channels.length === 0 || rows === 0) {
    throw new SpilloverMatrixError(
      'SPILLOVER_EMPTY',
      'Spillover matrix must contain at least one channel and row (got empty matrix)',
    );
  }
  if (spill.channels.length !== rows) {
    throw new SpilloverMatrixError(
      'SPILLOVER_DIMENSION_MISMATCH',
      `Spillover matrix dimension (${rows}x${rows}) does not match channel count (${spill.channels.length})`,
    );
  }
  const normalizedChannels: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < spill.channels.length; i++) {
    const raw = spill.channels[i];
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed.length === 0) {
      throw new SpilloverMatrixError(
        'SPILLOVER_DUPLICATE_CHANNEL',
        `Spillover matrix channel name at index ${i} must be a non-empty string`,
      );
    }
    if (seen.has(trimmed)) {
      throw new SpilloverMatrixError(
        'SPILLOVER_DUPLICATE_CHANNEL',
        `Spillover matrix contains duplicate channel name "${trimmed}"`,
      );
    }
    seen.add(trimmed);
    normalizedChannels.push(raw);
  }

  for (let i = 0; i < rows; i++) {
    const row = spill.matrix[i];
    for (let j = 0; j < rows; j++) {
      const val = row[j];
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        throw new SpilloverMatrixError(
          'SPILLOVER_NON_FINITE',
          `Spillover matrix contains non-finite value (${String(val)}) at [${i}, ${j}] (${normalizedChannels[i]} -> ${normalizedChannels[j]})`,
        );
      }
    }
  }

  for (let i = 0; i < rows; i++) {
    const diag = spill.matrix[i][i];
    if (!(diag > 0)) {
      throw new SpilloverMatrixError(
        'SPILLOVER_NON_POSITIVE_DIAGONAL',
        `Spillover matrix has non-positive (zero or negative) diagonal entry (${diag}) at [${i}, ${i}] for channel "${normalizedChannels[i]}"; diagonal self-spillover must be strictly positive`,
      );
    }
  }

  return { dimension: rows, channels: normalizedChannels };
}

function evaluateValidatedSpillover(
  spill: SpilloverMatrixData,
  options?: SpilloverValidationOptions & { singularHandling?: 'throw' | 'pseudoinverse' },
): {
  inverse: number[][];
  conditionNumber: number;
  determinant: number;
  scaledDeterminant: number;
  qcStatus: CompensationQcStatus;
  warnings: string[];
  regularized: boolean;
} {
  const { warnThreshold, maxThreshold } = resolveValidationThresholds(options);
  const { dimension: n, channels } = validateSpilloverStructureAndEntries(spill);
  const warnings: string[] = [];

  for (let i = 0; i < n; i++) {
    const diag = spill.matrix[i][i];
    if (Math.abs(diag - 1) > 0.05) {
      warnings.push(
        `Spillover diagonal entry [${i}, ${i}] (${channels[i]}) is ${Number(diag.toPrecision(6))} instead of 1.0.`,
      );
    }
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const v = spill.matrix[i][j];
      if (v < -1e-6) {
        warnings.push(
          `Negative off-diagonal spillover entry (${Number(v.toPrecision(6))}) at [${i}, ${j}] (${channels[i]} -> ${channels[j]}).`,
        );
      } else if (v > 1.5) {
        warnings.push(
          `High secondary spillover entry (${Number(v.toPrecision(6))} > 1.5) at [${i}, ${j}] (${channels[i]} -> ${channels[j]}); verify primary detector assignment.`,
        );
      }
    }
  }

  const svdConditionNumber = matrixConditionNumber(spill.matrix);

  try {
    if (!Number.isFinite(svdConditionNumber)) {
      throw new SpilloverMatrixError(
        'SPILLOVER_SINGULAR',
        `Spillover matrix is singular or rank-deficient${diagnoseSingularity(channels, spill.matrix)}`,
        { conditionNumber: Infinity, determinant: 0, scaledDeterminant: 0 },
      );
    }
    if (svdConditionNumber > maxThreshold) {
      throw new SpilloverMatrixError(
        'SPILLOVER_ILL_CONDITIONED',
        `Spillover matrix is critically ill-conditioned / nearly singular (conditionNumber = ${svdConditionNumber.toExponential(2)} exceeds maximum ${maxThreshold.toExponential(0)})${diagnoseSingularity(channels, spill.matrix)}`,
        { conditionNumber: svdConditionNumber },
      );
    }

    const invRes = invertMatrixInternal(spill.matrix);
    const maxS = matrixMaxAbs(spill.matrix);
    const maxInv = matrixMaxAbs(invRes.inverse);
    const scaledNormS = scaledMatrixInfinityNorm(spill.matrix, maxS);
    const scaledNormInv = scaledMatrixInfinityNorm(invRes.inverse, maxInv);
    const scaleProd = maxS * maxInv;
    const infLowerBound = Number.isFinite(scaleProd)
      ? (scaledNormS * scaledNormInv * scaleProd) / n
      : Infinity;
    const conditionNumber = Math.max(svdConditionNumber, infLowerBound);

    if (!Number.isFinite(conditionNumber) || !isConsistentInverse(spill.matrix, invRes.inverse)) {
      throw new SpilloverMatrixError(
        'SPILLOVER_SINGULAR',
        `Spillover matrix is singular or numerically non-invertible${diagnoseSingularity(channels, spill.matrix)}`,
        {
          conditionNumber: Infinity,
          determinant: invRes.determinant,
          scaledDeterminant: invRes.scaledDeterminant,
        },
      );
    }

    if (conditionNumber > maxThreshold) {
      throw new SpilloverMatrixError(
        'SPILLOVER_ILL_CONDITIONED',
        `Spillover matrix is critically ill-conditioned / nearly singular (conditionNumber = ${conditionNumber.toExponential(2)} exceeds maximum ${maxThreshold.toExponential(0)})${diagnoseSingularity(channels, spill.matrix)}`,
        {
          conditionNumber,
          determinant: invRes.determinant,
          scaledDeterminant: invRes.scaledDeterminant,
        },
      );
    }

    if (conditionNumber > warnThreshold) {
      warnings.push(
        `Spillover matrix is ill-conditioned (conditionNumber = ${conditionNumber.toFixed(1)} > ${warnThreshold}); collinear fluorophores will amplify compensation spreading and noise.`,
      );
    }

    return {
      inverse: invRes.inverse,
      conditionNumber,
      determinant: invRes.determinant,
      scaledDeterminant: invRes.scaledDeterminant,
      qcStatus: warnings.length > 0 ? 'warn' : 'pass',
      warnings,
      regularized: false,
    };
  } catch (err) {
    const isSingularOrIllCond =
      err instanceof SpilloverMatrixError &&
      (err.code === 'SPILLOVER_SINGULAR' || err.code === 'SPILLOVER_ILL_CONDITIONED');
    if (options?.singularHandling === 'pseudoinverse' && isSingularOrIllCond) {
      const pseudoInv = computeRegularizedPseudoInverse(spill.matrix);
      warnings.push(
        `Spillover matrix was rank-deficient or ill-conditioned; applied Tikhonov-regularized pseudoinverse${diagnoseSingularity(channels, spill.matrix)}.`,
      );
      return {
        inverse: pseudoInv,
        conditionNumber: svdConditionNumber,
        determinant: err.determinant ?? 0,
        scaledDeterminant: err.scaledDeterminant ?? 0,
        qcStatus: 'warn',
        warnings,
        regularized: true,
      };
    }
    if (err instanceof SpilloverMatrixError && err.code === 'SPILLOVER_SINGULAR') {
      const hint = diagnoseSingularity(channels, spill.matrix);
      if (hint && !err.message.includes(hint)) {
        throw new SpilloverMatrixError('SPILLOVER_SINGULAR', `${err.message}${hint}`, {
          conditionNumber: err.conditionNumber ?? Infinity,
          determinant: err.determinant ?? 0,
          scaledDeterminant: err.scaledDeterminant ?? 0,
        });
      }
    }
    throw err;
  }
}

/**
 * Validate a spillover matrix without throwing, returning exact 2-norm `conditionNumber`,
 * `determinant`, `scaledDeterminant`, `qcStatus` ('pass' | 'warn' | 'fail'), structured `code`, and `warnings`.
 */
export function validateSpilloverMatrix(
  spill: SpilloverMatrixData,
  options?: SpilloverValidationOptions,
): SpilloverValidationReport {
  const dimension = Array.isArray(spill?.matrix) ? spill.matrix.length : 0;
  try {
    const res = evaluateValidatedSpillover(spill, options);
    return {
      valid: true,
      qcStatus: res.qcStatus,
      dimension,
      conditionNumber: res.conditionNumber,
      determinant: res.determinant,
      scaledDeterminant: res.scaledDeterminant,
      warnings: res.warnings,
    };
  } catch (err) {
    if (err instanceof SpilloverMatrixError) {
      return {
        valid: false,
        qcStatus: 'fail',
        code: err.code,
        dimension,
        conditionNumber: err.conditionNumber ?? Infinity,
        determinant: err.determinant ?? Number.NaN,
        scaledDeterminant: err.scaledDeterminant ?? 0,
        warnings: [],
        error: err.message,
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      valid: false,
      qcStatus: 'fail',
      code: 'SPILLOVER_SINGULAR',
      dimension,
      conditionNumber: Infinity,
      determinant: Number.NaN,
      scaledDeterminant: 0,
      warnings: [],
      error: msg,
    };
  }
}

/** Build a CompensationMatrix object with precomputed inverse, condition number, and numerical QC guardrails. */
export function buildCompensationMatrix(
  spill: SpilloverMatrixData,
  id = 'comp_matrix',
  name = 'Compensation Matrix',
  options?: SpilloverValidationOptions & { singularHandling?: 'throw' | 'pseudoinverse' },
): CompensationMatrix {
  const evaluated = evaluateValidatedSpillover(spill, options);
  return {
    id,
    name,
    channels: [...spill.channels],
    spillover: spill.matrix.map((r) => [...r]),
    inverse: evaluated.inverse,
    conditionNumber: evaluated.conditionNumber,
    ...(Number.isFinite(evaluated.determinant) ? { determinant: evaluated.determinant } : {}),
    scaledDeterminant: evaluated.scaledDeterminant,
    qcStatus: evaluated.qcStatus,
    ...(evaluated.warnings.length > 0 ? { qcWarnings: evaluated.warnings } : {}),
    ...(evaluated.regularized ? { regularized: true } : {}),
  };
}

/**
 * Safely attempt to build a CompensationMatrix, returning a structured warning and error code instead of
 * throwing on singular/rank-deficient/ill-conditioned vendor $SPILLOVER matrices (e.g. Gallios FL3-H/FL3-A).
 */
export function buildCompensationMatrixSafe(
  spill: SpilloverMatrixData,
  id = 'comp_matrix',
  name = 'Compensation Matrix',
  options?: SpilloverValidationOptions,
): {
  matrix: CompensationMatrix | null;
  singular: boolean;
  code?: SpilloverErrorCode;
  qcStatus: CompensationQcStatus;
  conditionNumber?: number;
  warnings?: string[];
  warning?: string;
} {
  try {
    const matrix = buildCompensationMatrix(spill, id, name, options);
    return {
      matrix,
      singular: false,
      qcStatus: matrix.qcStatus ?? 'pass',
      conditionNumber: matrix.conditionNumber,
      ...(matrix.qcWarnings && matrix.qcWarnings.length > 0
        ? { warnings: matrix.qcWarnings, warning: matrix.qcWarnings[0] }
        : {}),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = err instanceof SpilloverMatrixError ? err.code : undefined;
    const isSingular =
      code === 'SPILLOVER_SINGULAR' ||
      code === 'SPILLOVER_ILL_CONDITIONED' ||
      /singular|ill-conditioned/i.test(msg);
    return {
      matrix: null,
      singular: isSingular,
      ...(code ? { code } : {}),
      qcStatus: 'fail',
      ...(err instanceof SpilloverMatrixError && err.conditionNumber !== undefined
        ? { conditionNumber: err.conditionNumber }
        : {}),
      warning: `Skipped invalid compensation matrix "${name}": ${msg}`,
    };
  }
}

function extractFiniteSorted(arr: Float32Array | number[]): Float64Array {
  const n = arr.length;
  if (n === 0) return new Float64Array(0);
  const out = new Float64Array(n);
  let k = 0;
  for (let i = 0; i < n; i++) {
    const v = arr[i];
    if (Number.isFinite(v)) out[k++] = v;
  }
  const view = k === n ? out : out.subarray(0, k);
  view.sort();
  return view;
}

function quantileOfSorted(sorted: Float64Array, q: number): number {
  if (sorted.length === 0) return 0;
  const pos = Math.max(0, Math.min(sorted.length - 1, q * (sorted.length - 1)));
  const lo = Math.floor(pos);
  const hi = Math.min(sorted.length - 1, lo + 1);
  return sorted[lo] + (pos - lo) * (sorted[hi] - sorted[lo]);
}

function medianOf(arr: Float32Array | number[]): number {
  const copy = extractFiniteSorted(arr);
  if (copy.length === 0) return 0;
  const mid = copy.length >>> 1;
  return copy.length % 2 === 1 ? copy[mid] : 0.5 * (copy[mid - 1] + copy[mid]);
}

function quantileOf(arr: Float32Array | number[], q: number): number {
  const copy = extractFiniteSorted(arr);
  return quantileOfSorted(copy, q);
}

function quantileAtIndices(col: Float32Array, indices: readonly number[], q: number): number {
  const n = indices.length;
  if (n === 0) return 0;
  const out = new Float64Array(n);
  let k = 0;
  for (let i = 0; i < n; i++) {
    const v = col[indices[i]];
    if (Number.isFinite(v)) out[k++] = v;
  }
  const view = k === n ? out : out.subarray(0, k);
  view.sort();
  return quantileOfSorted(view, q);
}

/** Trimmed 1D Otsu split on [p01, p995] range so single bright outliers never collapse peaks into bin 0. */
function trimmedOtsuThreshold(values: Float32Array): number {
  const n = values.length;
  if (n === 0) return 0;
  const lo = quantileOf(values, 0.01);
  const hi = quantileOf(values, 0.995);
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return lo;
  const bins = 128;
  const hist = new Uint32Array(bins);
  const scale = (bins - 1) / (hi - lo);
  let total = 0;
  for (let i = 0; i < n; i++) {
    const v = values[i];
    if (!Number.isFinite(v) || v < lo || v > hi) continue;
    const b = Math.max(0, Math.min(bins - 1, Math.floor((v - lo) * scale)));
    hist[b]++;
    total++;
  }
  if (total === 0) return 0.5 * (lo + hi);
  let sumAll = 0;
  for (let i = 0; i < bins; i++) sumAll += i * hist[i];
  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let bestBin = Math.floor(bins / 2);
  for (let i = 0; i < bins; i++) {
    wB += hist[i];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += i * hist[i];
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const between = wB * wF * (mB - mF) ** 2;
    if (between > maxVar) {
      maxVar = between;
      bestBin = i;
    }
  }
  return lo + ((bestBin + 0.5) / bins) * (hi - lo);
}

function channelSaturationLimit(ch?: ChannelMeta, frac = 0.999): number {
  if (!ch) return Infinity;
  if (ch.amplification && Number.isFinite(ch.amplification[0]) && ch.amplification[0] > 0) {
    const f1 = ch.amplification[0];
    const f2 =
      Number.isFinite(ch.amplification[1]) && ch.amplification[1] > 0 ? ch.amplification[1] : 1;
    const logTop = f2 * Math.pow(10, f1);
    if (Number.isFinite(logTop) && logTop > 0) return logTop * frac;
  }
  return Number.isFinite(ch.range) && ch.range > 0 ? ch.range * frac : Infinity;
}

function robustLowerRsdFromSorted(sorted: Float64Array, med: number): number {
  if (sorted.length < 4) return 0;
  const mid = sorted.length >>> 1;
  // Lower-half median absolute deviation (immune to up to 49% positive subpopulations)
  const lowCount = Math.max(1, mid + (sorted.length % 2));
  const devs = new Float64Array(lowCount);
  for (let i = 0; i < lowCount; i++) devs[i] = Math.abs(med - sorted[i]);
  devs.sort();
  return 1.4826 * quantileOfSorted(devs, 0.5);
}

function robustGlobalRsdFromSorted(sorted: Float64Array, med: number): number {
  if (sorted.length < 4) return 0;
  const devs = new Float64Array(sorted.length);
  for (let i = 0; i < sorted.length; i++) devs[i] = Math.abs(sorted[i] - med);
  devs.sort();
  return 1.4826 * quantileOfSorted(devs, 0.5);
}

/**
 * When Logicle bimodal valley detection returns `isBimodal === false`, classify whether the
 * control is (a) a genuine unimodal 100%-positive population (when `externalNegMed` is well below
 * the control's entire body), (b) a mostly-negative control with a bright rare/dim positive tail
 * (0.05%-45% positive, e.g., rare Treg/pDC subsets or dim linear-space markers), or (c) flat/unimodal noise.
 */
function detectTailOrUnimodalPositive(
  values: Float32Array,
  allValidIndices: readonly number[],
  externalNegMed?: number,
  externalNegRsd?: number,
  externalNegHigh?: number,
):
  | { kind: 'unimodal_positive' }
  | { kind: 'rare_tail'; posIndices: number[]; negIndices: number[] }
  | { kind: 'none' } {
  const n = allValidIndices.length;
  if (n < 20) return { kind: 'none' };

  const sorted = new Float64Array(n);
  let k = 0;
  for (let i = 0; i < n; i++) {
    const v = values[allValidIndices[i]];
    if (Number.isFinite(v)) sorted[k++] = v;
  }
  const view = k === n ? sorted : sorted.subarray(0, k);
  if (view.length < 20) return { kind: 'none' };
  view.sort();

  const q10 = quantileOfSorted(view, 0.1);
  const q50 = quantileOfSorted(view, 0.5);
  const q95 = quantileOfSorted(view, 0.95);
  const q995 = quantileOfSorted(view, 0.995);
  const q998 = quantileOfSorted(view, 0.998);
  const lowerRsd = robustLowerRsdFromSorted(view, q50);
  const globalRsd = robustGlobalRsdFromSorted(view, q50);
  const negSigma = Math.max(lowerRsd, 0.5 * globalRsd, 1e-6);

  // 1. First check for a bright rare or dim internal positive tail / linear bimodal split sitting above
  //    a majority negative body (0.05%-48% positive). Checking this BEFORE `unimodal_positive` ensures
  //    bimodal capture beads with higher baseline AF than unstained cells (e.g. neg=900, pos=2900 vs
  //    unstained cells=100) are NEVER misclassified as unimodal all-positive!
  const lowerSpread = Math.max(q50 - q10, negSigma);
  let tailCutoff = q50 + Math.max(6 * negSigma, 3.0 * lowerSpread);
  if (
    externalNegHigh !== undefined &&
    Number.isFinite(externalNegHigh) &&
    externalNegHigh > tailCutoff &&
    q998 > externalNegHigh + 3 * negSigma
  ) {
    tailCutoff = externalNegHigh;
  }

  const rawTail: number[] = [];
  const negIndices: number[] = [];
  const negUpper = q50 + 3 * negSigma;
  for (let i = 0; i < n; i++) {
    const idx = allValidIndices[i];
    const v = values[idx];
    if (!Number.isFinite(v)) continue;
    if (v > tailCutoff) rawTail.push(idx);
    if (v <= negUpper) negIndices.push(idx);
  }

  const minTailCount = Math.max(8, Math.min(20, Math.floor(n * 0.002)));
  if (rawTail.length >= minTailCount && negIndices.length >= Math.max(20, Math.floor(n * 0.25))) {
    const tailMed = medianAtIndices(values, rawTail);
    if (tailMed > q50 + 6 * negSigma) {
      let posIndices = rawTail;
      // On heavily right-skewed large rare-subset controls (e.g. 0.05% pDCs in 250k PBMCs),
      // isolate the bright upper core so low-level dim shoulder events don't dilute the true fluorophore peak.
      if (rawTail.length > 200 && q998 > q50 + 3 * (tailMed - q50) && q995 > tailCutoff) {
        const coreCut = Math.max(tailCutoff, q50 + 0.35 * (q998 - q50));
        const brightCore = rawTail.filter((idx) => values[idx] >= coreCut);
        if (brightCore.length >= 10) {
          posIndices = brightCore;
        }
      }
      return { kind: 'rare_tail', posIndices, negIndices };
    }
  }

  // Moderate dim or close-peak linear bimodal subpopulation (e.g. 20-48% positive separated by >6 sigma
  // in linear space when Logicle separation fell just below 0.14): check q95 - q50 > 5 * lowerRsd.
  // Note: for any unimodal Gaussian, (q95 - q50) / lowerRsd = 1.645 << 5.0!
  if (q95 - q50 > 5 * Math.max(lowerRsd, 1e-6)) {
    const linCut = q50 + Math.max(4.5 * lowerRsd, 0.35 * (q95 - q50));
    const linPos: number[] = [];
    const linNeg: number[] = [];
    for (let i = 0; i < n; i++) {
      const idx = allValidIndices[i];
      const v = values[idx];
      if (!Number.isFinite(v)) continue;
      if (v >= linCut) linPos.push(idx);
      else if (v <= q50 + 2.5 * lowerRsd) linNeg.push(idx);
    }
    if (linPos.length >= 15 && linNeg.length >= Math.max(20, Math.floor(n * 0.25))) {
      const pMed = medianAtIndices(values, linPos);
      const nMed = medianAtIndices(values, linNeg);
      if (pMed - nMed > 6 * Math.max(lowerRsd, 1e-6)) {
        return { kind: 'rare_tail', posIndices: linPos, negIndices: linNeg };
      }
    }
  }

  // 2. Unimodal 100%-positive population paired with external unstained control:
  //    Entire lower decile sits clearly above external negative baseline with no internal bimodal tail.
  if (externalNegMed !== undefined && Number.isFinite(externalNegMed)) {
    const refSigma = Math.max(externalNegRsd ?? 0, negSigma, 1e-6);
    const bodyShift = q50 - externalNegMed;
    if (
      bodyShift > 6 * refSigma &&
      q10 > externalNegMed + Math.max(3.5 * refSigma, 0.1 * bodyShift)
    ) {
      return { kind: 'unimodal_positive' };
    }
  }

  return { kind: 'none' };
}

/**
 * Robustly split positive vs negative populations in single-stain / spectral controls
 * using Logicle display-space bimodal valley detection (immune to bright aggregate outliers
 * and saturated margin spikes). Exposes `isBimodal` and `allValidIndices` so unimodal
 * positive-only controls can cleanly pair with a universal unstained control.
 */
function splitControlPositiveNegative(
  values: Float32Array,
  ch?: ChannelMeta,
  modality = 'conventional',
  mask?: Uint8Array | null,
): {
  posIndices: number[];
  negIndices: number[];
  allValidIndices: number[];
  isBimodal: boolean;
} {
  const n = mask ? Math.min(values.length, mask.length) : values.length;
  const posIndices: number[] = [];
  const negIndices: number[] = [];
  const allValidIndices: number[] = [];
  if (n === 0) return { posIndices, negIndices, allValidIndices, isBimodal: false };

  // Collect finite indices and optionally exclude saturated margin events (>= 0.999 * range)
  // when sufficient unsaturated events remain.
  const satLimit = channelSaturationLimit(ch, 0.999);
  const finiteIndices: number[] = [];
  const unsatIndices: number[] = [];
  for (let e = 0; e < n; e++) {
    if (mask && !mask[e]) continue;
    const raw = values[e];
    if (!Number.isFinite(raw)) continue;
    finiteIndices.push(e);
    if (raw < satLimit) unsatIndices.push(e);
  }
  let useUnsat = false;
  if (unsatIndices.length === finiteIndices.length) {
    useUnsat = true;
  } else if (unsatIndices.length >= Math.max(20, Math.floor(finiteIndices.length * 0.2))) {
    // Only drop saturated events if the remaining unsaturated events preserve >= 25% of the dynamic
    // range above the median (prevents erasing all 10% clipped bright positives in a control!).
    const finSubLen = Math.min(finiteIndices.length, 8192);
    const finSub = new Float64Array(finSubLen);
    for (let i = 0; i < finSubLen; i++) {
      finSub[i] = values[finiteIndices[Math.floor((i * finiteIndices.length) / finSubLen)]];
    }
    finSub.sort();
    const finSpread = quantileOfSorted(finSub, 0.995) - quantileOfSorted(finSub, 0.5);

    const unsSubLen = Math.min(unsatIndices.length, 8192);
    const unsSub = new Float64Array(unsSubLen);
    for (let i = 0; i < unsSubLen; i++) {
      unsSub[i] = values[unsatIndices[Math.floor((i * unsatIndices.length) / unsSubLen)]];
    }
    unsSub.sort();
    const unsSpread = quantileOfSorted(unsSub, 0.995) - quantileOfSorted(unsSub, 0.5);
    useUnsat = !(finSpread > 0) || unsSpread >= 0.25 * finSpread;
  }
  const chosen = useUnsat ? unsatIndices : finiteIndices;
  for (let i = 0; i < chosen.length; i++) allValidIndices.push(chosen[i]);
  if (allValidIndices.length === 0) {
    return { posIndices, negIndices, allValidIndices, isBimodal: false };
  }

  const validMask = new Uint8Array(values.length);
  const validValues = new Float32Array(allValidIndices.length);
  for (let i = 0; i < allValidIndices.length; i++) {
    const idx = allValidIndices[i];
    validMask[idx] = 1;
    validValues[i] = values[idx];
  }

  const p995 = quantileOf(validValues, 0.995);
  // Honor native instrument ADC range (including 10-bit/12-bit 1000/1024/4096 instruments!)
  const baseRange = ch && Number.isFinite(ch.range) && ch.range >= 10 ? ch.range : 262144;
  const safeTop = Math.max(
    baseRange,
    Math.min(1e7, Number.isFinite(p995) && p995 > 0 ? p995 * 1.15 : baseRange),
  );
  const txBase = defaultTransformForChannel(
    {
      name: ch?.name ?? 'FL',
      range: safeTop,
      isScatterOrTime: false,
      display: ch?.display,
      amplification: ch?.amplification,
    },
    modality === 'cytof' ? 'conventional' : modality,
  );
  let tx: TransformSpec =
    txBase.type === 'logicle' ? txBase : { type: 'logicle', T: safeTop, W: 0.5, M: 4.5, A: 0 };
  if (tx.type === 'logicle' && safeTop <= 4096) {
    tx = { ...tx, W: Math.min(tx.W, 0.35), M: Math.max(2.5, Math.min(tx.M, Math.log10(safeTop))) };
  }

  const txVals = transformColumn(values, tx);
  const split = detectBimodalThreshold(values, validMask, tx);
  let thresh = split.threshold;
  if (!split.isBimodal) {
    const validTx = new Float32Array(allValidIndices.length);
    for (let i = 0; i < allValidIndices.length; i++) {
      validTx[i] = txVals[allValidIndices[i]];
    }
    thresh = trimmedOtsuThreshold(validTx);
  }

  for (let i = 0; i < allValidIndices.length; i++) {
    const e = allValidIndices[i];
    const txVal = txVals[e];
    if (!Number.isFinite(txVal)) continue;
    if (txVal >= thresh) posIndices.push(e);
    else negIndices.push(e);
  }
  return { posIndices, negIndices, allValidIndices, isBimodal: split.isBimodal };
}

function getChannelIdx(ds: FcsDataset, name: string): number {
  const trimmed = name.trim();
  const unbracketed =
    trimmed.length >= 3 && trimmed.startsWith('<') && trimmed.endsWith('>')
      ? trimmed.slice(1, -1).trim()
      : trimmed;
  // 1. Exact $PnN match (raw, angle-bracket stripped, and Comp-/Comp_/FJComp-/FJComp_/Unmixed- stripped)
  let idx = ds.channels.findIndex((c) => c.name === name || c.name === unbracketed);
  if (idx >= 0) return idx;
  const stripped = unbracketed.replace(/^(?:(?:FJ)?Comp|Unmixed)[-_]/i, '');
  if (stripped !== name) {
    idx = ds.channels.findIndex((c) => c.name === stripped);
    if (idx >= 0) return idx;
  }

  // 2. Case-insensitive $PnN match
  const lowerRaw = unbracketed.toLowerCase();
  const lowerStripped = stripped.toLowerCase();
  idx = ds.channels.findIndex((c) => {
    const cn = c.name.trim().toLowerCase();
    return cn === lowerRaw || cn === lowerStripped;
  });
  if (idx >= 0) return idx;

  // 3. Custom compensation prefix fallback (e.g. "CustomComp-FITC-A" matching exact $PnN "FITC-A")
  const sepIdx = unbracketed.search(/[-_]/);
  if (sepIdx > 0 && sepIdx < unbracketed.length - 1) {
    const afterPrefix = unbracketed.slice(sepIdx + 1).trim();
    const afterLower = afterPrefix.toLowerCase();
    idx = ds.channels.findIndex(
      (c) => c.name === afterPrefix || c.name.trim().toLowerCase() === afterLower,
    );
    if (idx >= 0) return idx;
  }

  // 4. Exact / case-insensitive $PnS (stain / CytoFLEX detector name) match
  idx = ds.channels.findIndex((c) => {
    const st = c.stain?.trim().toLowerCase();
    return Boolean(st) && (st === lowerRaw || st === lowerStripped);
  });
  if (idx >= 0) return idx;

  // 5. Whitespace/delimiter token or suffix match in $PnS (e.g. "GFP B525-FITC-A" matches "B525-FITC-A")
  if (lowerStripped.length > 0) {
    idx = ds.channels.findIndex((c) => {
      const st = c.stain?.trim().toLowerCase();
      if (!st) return false;
      if (st.endsWith(` ${lowerStripped}`) || st.endsWith(`_${lowerStripped}`)) return true;
      const tokens = st.split(/\s+/);
      return tokens.includes(lowerStripped) || tokens.includes(lowerRaw);
    });
    if (idx >= 0) return idx;
  }

  // 6. Legacy FCS 3.0 1-based numeric parameter index
  if (/^\d+$/.test(unbracketed)) {
    const oneBased = Number.parseInt(unbracketed, 10) - 1;
    if (oneBased >= 0 && oneBased < ds.channels.length) return oneBased;
  }
  throw new Error(`Channel "${name}" not found in "${ds.sampleName}"`);
}

function medianAtIndices(col: Float32Array, indices: readonly number[]): number {
  const buf = new Float32Array(indices.length);
  for (let i = 0; i < indices.length; i++) buf[i] = col[indices[i]];
  return medianOf(buf);
}

function buildUnsaturatedMaskForChannels(
  ds: FcsDataset,
  colIndices: readonly number[],
  userMask?: Uint8Array | null,
): Uint8Array | null {
  const n = userMask ? Math.min(ds.eventCount, userMask.length) : ds.eventCount;
  if (n === 0) return userMask ?? null;
  const cols = colIndices.map((idx) => ds.columns[idx]);
  const satLimits = colIndices.map((idx) => channelSaturationLimit(ds.channels[idx], 0.999));
  let finiteCount = 0;
  let unsatCount = 0;
  const unsatMask = new Uint8Array(ds.eventCount);
  for (let e = 0; e < n; e++) {
    if (userMask && !userMask[e]) continue;
    let allFinite = true;
    let anySat = false;
    for (let c = 0; c < cols.length; c++) {
      const v = cols[c][e];
      if (!Number.isFinite(v)) {
        allFinite = false;
        break;
      }
      if (v >= satLimits[c]) anySat = true;
    }
    if (!allFinite) continue;
    finiteCount++;
    if (!anySat) {
      unsatMask[e] = 1;
      unsatCount++;
    }
  }
  if (unsatCount >= Math.max(20, Math.floor(finiteCount * 0.2))) {
    return unsatMask;
  }
  return userMask ?? null;
}

/**
 * Compute an N x N fluorescence spillover matrix from an optional unstained control
 * and per-channel single-stain compensation controls.
 */
export function computeSpilloverFromControls(options: {
  unstained?: FcsDataset;
  singleStains: Record<string, FcsDataset>;
  channels?: string[];
  id?: string;
  name?: string;
  negativeMode?: 'auto' | 'internal' | 'universal';
  eventMasks?: Record<string, Uint8Array>;
}): CompensationMatrix {
  const channels = options.channels ?? Object.keys(options.singleStains);
  const k = channels.length;
  if (k === 0) {
    throw new Error('computeSpilloverFromControls requires at least one channel');
  }
  if (new Set(channels).size !== k) {
    throw new Error('computeSpilloverFromControls received duplicate channel names');
  }

  const negativeMode = options.negativeMode ?? 'auto';
  if (negativeMode === 'universal' && !options.unstained) {
    throw new Error('negativeMode "universal" requires an unstained control dataset');
  }

  const extraWarnings: string[] = [];

  // Optional unstained baseline medians & robust SDs per channel (honoring options.eventMasks.unstained!)
  const unstainedMeds = new Float64Array(k);
  const unstainedRsds = new Float64Array(k);
  const unstainedQ99 = new Float64Array(k);
  if (options.unstained) {
    const unColIndices = channels.map((c) => getChannelIdx(options.unstained!, c));
    if (new Set(unColIndices).size !== k) {
      throw new Error('computeSpilloverFromControls channels map to duplicate columns in unstained control');
    }
    const rawUnMask = options.eventMasks?.unstained ?? options.eventMasks?.Unstained;
    const effUnMask = buildUnsaturatedMaskForChannels(options.unstained, unColIndices, rawUnMask);
    const unIndices: number[] = [];
    const uN = effUnMask ? Math.min(options.unstained.eventCount, effUnMask.length) : options.unstained.eventCount;
    for (let e = 0; e < uN; e++) {
      if (!effUnMask || effUnMask[e]) unIndices.push(e);
    }
    for (let j = 0; j < k; j++) {
      const col = options.unstained.columns[unColIndices[j]];
      const vals = unIndices.length > 0 ? new Float64Array(unIndices.length) : extractFiniteSorted(col);
      let view: Float64Array;
      if (unIndices.length > 0) {
        let m = 0;
        for (let u = 0; u < unIndices.length; u++) {
          const v = col[unIndices[u]];
          if (Number.isFinite(v)) vals[m++] = v;
        }
        view = m === vals.length ? vals : vals.subarray(0, m);
        view.sort();
      } else {
        view = vals;
      }
      const med = quantileOfSorted(view, 0.5);
      unstainedMeds[j] = med;
      unstainedRsds[j] = robustGlobalRsdFromSorted(view, med);
      unstainedQ99[j] = quantileOfSorted(view, 0.99);
    }
  }

  const spillover: number[][] = Array.from({ length: k }, (_, i) =>
    Array.from({ length: k }, (_, j) => (i === j ? 1.0 : 0.0)),
  );

  for (let i = 0; i < k; i++) {
    const chName = channels[i];
    const ctrl = options.singleStains[chName];
    if (!ctrl) {
      throw new Error(`Missing single-stain control for channel "${chName}"`);
    }
    const colIndices = channels.map((c) => getChannelIdx(ctrl, c));
    if (new Set(colIndices).size !== k) {
      throw new Error(`Single-stain control "${chName}" maps channels to duplicate dataset columns`);
    }
    const primaryIdx = colIndices[i];
    const primaryCol = ctrl.columns[primaryIdx];
    const primaryMeta = ctrl.channels[primaryIdx];
    const effRange = Number.isFinite(primaryMeta?.range) && primaryMeta.range > 0 ? primaryMeta.range : 262144;
    const ctrlMask = buildUnsaturatedMaskForChannels(ctrl, colIndices, options.eventMasks?.[chName]);

    const splitRes = splitControlPositiveNegative(
      primaryCol,
      primaryMeta,
      ctrl.modality,
      ctrlMask,
    );

    let posIndices = splitRes.posIndices;
    let negIndices = splitRes.negIndices;
    const { allValidIndices, isBimodal } = splitRes;
    const minNegCount = Math.max(20, Math.floor(allValidIndices.length * 0.02));

    let useInternalNeg = false;
    if (negativeMode === 'universal') {
      useInternalNeg = false;
      posIndices = allValidIndices;
    } else if (negativeMode === 'internal') {
      useInternalNeg = negIndices.length >= minNegCount;
      if (!isBimodal) {
        const tail = detectTailOrUnimodalPositive(primaryCol, allValidIndices);
        if (tail.kind === 'rare_tail') {
          posIndices = tail.posIndices;
          negIndices = tail.negIndices;
          useInternalNeg = true;
        }
      }
    } else {
      // 'auto': trust internal negative when control is genuinely bimodal, unless the internal negative
      // is a clearly stained dim-positive peak on the SAME carrier (not higher-AF beads vs low-AF cells!).
      useInternalNeg = isBimodal && negIndices.length >= minNegCount;
      if (useInternalNeg && options.unstained && posIndices.length >= 10) {
        const internalNegMed = medianAtIndices(primaryCol, negIndices);
        const internalPosMed = medianAtIndices(primaryCol, posIndices);
        const unMed = unstainedMeds[i];
        const unRsd = unstainedRsds[i];
        const primaryShift = internalNegMed - unMed;
        // Check if secondary channels ALSO jumped relative to unstained (bead-vs-cell carrier AF mismatch!)
        let maxSecondaryJump = 0;
        for (let j = 0; j < k; j++) {
          if (j === i) continue;
          const secNegMed = medianAtIndices(ctrl.columns[colIndices[j]], negIndices);
          const secJump = Math.abs(secNegMed - unstainedMeds[j]);
          if (secJump > maxSecondaryJump) maxSecondaryJump = secJump;
        }
        const carrierMismatch = maxSecondaryJump > 0.5 * Math.max(primaryShift, 1);
        const shiftedFloor = Math.max(0.01 * effRange, 10 * unRsd);
        if (
          !carrierMismatch &&
          primaryShift > shiftedFloor &&
          internalPosMed > unMed + shiftedFloor &&
          primaryShift > 0.25 * (internalPosMed - unMed)
        ) {
          useInternalNeg = false;
          // Keep the bright positive mode `posIndices` — NEVER mix dim+bright into `allValidIndices`!
        }
      } else if (!useInternalNeg) {
        // Not Logicle-bimodal: distinguish genuine unimodal 100%-positive control vs rare/dim positive tail!
        const tail = detectTailOrUnimodalPositive(
          primaryCol,
          allValidIndices,
          options.unstained ? unstainedMeds[i] : undefined,
          options.unstained ? unstainedRsds[i] : undefined,
          options.unstained ? unstainedQ99[i] : undefined,
        );
        if (tail.kind === 'rare_tail') {
          posIndices = tail.posIndices;
          negIndices = tail.negIndices;
          useInternalNeg = true;
        } else if (tail.kind === 'unimodal_positive' && options.unstained && allValidIndices.length > 0) {
          posIndices = allValidIndices;
          useInternalNeg = false;
        } else if (options.unstained && allValidIndices.length > 0) {
          const allMed = medianAtIndices(primaryCol, allValidIndices);
          if (allMed > unstainedMeds[i] + Math.max(3 * unstainedRsds[i], 1e-6)) {
            posIndices = allValidIndices;
            useInternalNeg = false;
          } else {
            extraWarnings.push(
              `Single-stain control for "${chName}" showed weak or unimodal separation from unstained baseline.`,
            );
          }
        } else if (!options.unstained) {
          extraWarnings.push(
            `Single-stain control for "${chName}" is unimodal without an unstained reference control; spillover estimate may suffer regression dilution or noise bias.`,
          );
        }
      }
    }

    // Disjoint upper/lower quartile fallback only when we don't have a valid positive set
    if (posIndices.length < 10 && allValidIndices.length > 0) {
      const validPrimary = new Float32Array(allValidIndices.length);
      for (let u = 0; u < allValidIndices.length; u++) validPrimary[u] = primaryCol[allValidIndices[u]];
      const q75 = quantileOf(validPrimary, 0.75);
      const q25 = quantileOf(validPrimary, 0.25);
      posIndices = [];
      negIndices = [];
      for (let u = 0; u < allValidIndices.length; u++) {
        const e = allValidIndices[u];
        const v = primaryCol[e];
        if (v >= q75) posIndices.push(e);
        else if (v <= q25) negIndices.push(e);
      }
      if (!options.unstained && negIndices.length >= 10) {
        useInternalNeg = true;
      }
    }

    const posMed = new Float64Array(k);
    const negMed = new Float64Array(k);

    for (let j = 0; j < k; j++) {
      const col = ctrl.columns[colIndices[j]];
      posMed[j] = medianAtIndices(col, posIndices);

      if (useInternalNeg) {
        negMed[j] = medianAtIndices(col, negIndices);
      } else if (options.unstained) {
        negMed[j] = unstainedMeds[j];
      } else if (negIndices.length >= 10) {
        negMed[j] = medianAtIndices(col, negIndices);
      } else {
        negMed[j] = quantileOf(col, 0.1);
      }
    }

    const primaryDelta = posMed[i] - negMed[i];
    if (!Number.isFinite(primaryDelta) || primaryDelta <= 1e-6) {
      throw new Error(
        `Single-stain control for "${chName}" has non-positive or invalid primary signal delta (${primaryDelta})`,
      );
    }

    for (let j = 0; j < k; j++) {
      if (i === j) {
        spillover[i][j] = 1.0;
      } else {
        const rawRatio = (posMed[j] - negMed[j]) / primaryDelta;
        if (!Number.isFinite(rawRatio)) {
          throw new Error(
            `Single-stain control for "${chName}" produced non-finite spillover ratio into "${channels[j]}"`,
          );
        }
        if (rawRatio < -0.05 || rawRatio > 5.0) {
          extraWarnings.push(
            `Spillover ratio from "${chName}" into "${channels[j]}" (${rawRatio.toFixed(4)}) was clamped to [0, 5.0]; verify control staining and primary detector assignment.`,
          );
        }
        spillover[i][j] = Math.max(0, Math.min(5.0, rawRatio));
      }
    }
  }

  const built = buildCompensationMatrix(
    { channels, matrix: spillover, sourceKeyword: 'computed' },
    options.id ?? 'auto_comp',
    options.name ?? 'Auto-Computed Compensation Matrix',
  );
  if (extraWarnings.length > 0) {
    built.qcWarnings = [...(built.qcWarnings ?? []), ...extraWarnings];
    if (built.qcStatus === 'pass') built.qcStatus = 'warn';
  }
  return built;
}

function isConsistentInverse(
  S: readonly (readonly number[])[],
  inv: readonly (readonly number[])[],
): boolean {
  const k = S.length;
  if (inv.length !== k) return false;
  const maxS = matrixMaxAbs(S);
  const maxInv = matrixMaxAbs(inv);
  if (!(maxS > 0) || !(maxInv > 0) || !Number.isFinite(maxS) || !Number.isFinite(maxInv)) {
    return false;
  }
  for (let i = 0; i < k; i++) {
    if (!S[i] || S[i].length !== k || !inv[i] || inv[i].length !== k) return false;
  }
  const scaledNormS = scaledMatrixInfinityNorm(S, maxS);
  const scaledNormInv = scaledMatrixInfinityNorm(inv, maxInv);
  const condInf = scaledNormS * scaledNormInv * (maxS * maxInv);
  if (!Number.isFinite(condInf)) return false;
  const tol = 1e-9 * Math.max(1, condInf);
  if (!Number.isFinite(tol)) return false;
  for (let i = 0; i < k; i++) {
    for (let j = 0; j < k; j++) {
      let sum = 0;
      for (let m = 0; m < k; m++) {
        // Group scale factors (S[i][m] / maxS) * (inv[m][j] / maxInv) * (maxS * maxInv) when extreme
        sum += (S[i][m] / maxS) * (inv[m][j] / maxInv);
      }
      sum *= maxS * maxInv;
      const target = i === j ? 1 : 0;
      if (!Number.isFinite(sum) || Math.abs(sum - target) > tol) return false;
    }
  }
  return true;
}

/**
 * Apply fluorescence compensation (x = (S^{-1})^T y) across all events in an FcsDataset.
 * Operates strictly on columnar Float32Array buffers without mutating the input dataset.
 */
export function applyCompensation(
  dataset: FcsDataset,
  comp: CompensationMatrix | SpilloverMatrixData,
  options?: SpilloverValidationOptions,
): FcsDataset {
  const channels = comp?.channels;
  const spillover = comp && 'spillover' in comp ? comp.spillover : comp?.matrix;
  const isRegularized = Boolean(comp && 'regularized' in comp && comp.regularized === true);
  const evaluated = evaluateValidatedSpillover(
    { channels: channels ?? [], matrix: spillover ?? [] },
    {
      ...options,
      ...(isRegularized ? { singularHandling: 'pseudoinverse' as const } : {}),
    },
  );
  const k = channels.length;
  // Always use the freshly validated deterministic inverse from spillover so tampered/stale
  // caller-supplied `comp.inverse` matrices can never alter compensated intensities.
  const inv = evaluated.inverse;

  const colIdx = channels.map((c) => getChannelIdx(dataset, c));
  if (new Set(colIdx).size !== k) {
    throw new SpilloverMatrixError(
      'SPILLOVER_DUPLICATE_CHANNEL',
      'Compensation channels map to duplicate dataset columns',
    );
  }
  const n = dataset.eventCount;

  // Clone columns array; allocate fresh Float32Arrays for compensated channels
  const newColumns = dataset.columns.map((col, idx) =>
    colIdx.includes(idx) ? new Float32Array(n) : col,
  );

  // Pre-extract flat inverse transposed matrix: invT[i * k + j] = inv[j][i]
  const invT = new Float64Array(k * k);
  for (let i = 0; i < k; i++) {
    for (let j = 0; j < k; j++) {
      const v = inv[j]?.[i];
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        throw new SpilloverMatrixError(
          'SPILLOVER_NON_FINITE',
          `Compensation inverse contains non-finite value (${String(v)}) at [${j}, ${i}]`,
        );
      }
      invT[i * k + j] = v;
    }
  }

  const srcCols = colIdx.map((idx) => dataset.columns[idx]);
  const dstCols = colIdx.map((idx) => newColumns[idx]);
  const yBuf = new Float64Array(k);

  for (let e = 0; e < n; e++) {
    let allFiniteEvent = true;
    for (let j = 0; j < k; j++) {
      const raw = srcCols[j][e];
      yBuf[j] = raw;
      if (!Number.isFinite(raw)) allFiniteEvent = false;
    }
    if (!allFiniteEvent) {
      for (let i = 0; i < k; i++) {
        dstCols[i][e] = Number.NaN;
      }
      continue;
    }
    for (let i = 0; i < k; i++) {
      const rowOff = i * k;
      let sum = 0;
      for (let j = 0; j < k; j++) {
        sum += invT[rowOff + j] * yBuf[j];
      }
      // Guard Float64 -> Float32 narrowing so finite events NEVER overflow Float32Array to +/-Infinity
      if (sum > FLOAT32_MAX_FINITE) sum = FLOAT32_MAX_FINITE;
      else if (sum < -FLOAT32_MAX_FINITE) sum = -FLOAT32_MAX_FINITE;
      dstCols[i][e] = sum;
    }
  }

  // Strip $SPILLOVER / SPILLOVER / $SPILL / SPILL and $PnG from returned compensated float dataset
  // to prevent double-compensation or double-gain division on re-import in FlowIO / flowCore.
  const outDataType: FcsDataset['dataType'] = dataset.dataType === 'D' ? 'D' : 'F';
  const outVersion: FcsDataset['version'] = dataset.version === 'FCS2.0' ? 'FCS3.1' : dataset.version;
  const newChannels = dataset.channels.map((ch, idx) => {
    let outRange = Number.isFinite(ch.range) && ch.range > 0 ? ch.range : 262144;
    const f1 = Number.isFinite(ch.amplification?.[0]) ? ch.amplification[0] : 0;
    const f2 = Number.isFinite(ch.amplification?.[1]) ? ch.amplification[1] : 0;
    if (f1 > 0) {
      const f2Eff = f2 > 0 ? f2 : 1;
      const theoreticalMax = f2Eff * Math.pow(10, f1);
      if (Number.isFinite(theoreticalMax) && theoreticalMax <= FLOAT32_MAX_FINITE) {
        outRange = Math.max(outRange, theoreticalMax);
      }
    }
    const col = newColumns[idx];
    if (col && col.length > 0) {
      let maxObserved = -Infinity;
      for (let e = 0; e < col.length; e++) {
        const v = col[e];
        if (Number.isFinite(v) && v > maxObserved) maxObserved = v;
      }
      if (maxObserved > outRange) {
        outRange = Math.min(FLOAT32_MAX_FINITE, Math.ceil(maxObserved + 1));
      }
    }
    return {
      ...ch,
      range: outRange,
      bits: outDataType === 'D' ? 64 : 32,
      dataType: outDataType,
      amplification: [0, 0] as [number, number],
      gain: 1,
    };
  });

  const newKeywords: Record<string, string> = {};
  for (const [key, val] of Object.entries(dataset.keywords)) {
    const upper = key.toUpperCase();
    if (
      upper === '$SPILLOVER' ||
      upper === 'SPILLOVER' ||
      upper === '$SPILL' ||
      upper === 'SPILL' ||
      /^\$P\d+G$/.test(upper)
    ) {
      continue;
    }
    newKeywords[key] = val;
  }
  newKeywords.FLOWCYTO_COMPENSATED = 'true';
  if (evaluated.regularized) {
    newKeywords.FLOWCYTO_COMP_REGULARIZED = 'true';
  }
  newKeywords.FLOWCYTO_COMP_CONDITION_NUMBER = Number.isFinite(evaluated.conditionNumber)
    ? evaluated.conditionNumber.toFixed(4)
    : 'Infinity';
  newKeywords.FLOWCYTO_COMP_QC_STATUS = evaluated.qcStatus;
  newKeywords.FLOWCYTO_APPLIED_SPILLOVER = formatSpilloverKeyword({
    channels: [...channels],
    matrix: spillover.map((r) => [...r]),
    sourceKeyword: '$SPILLOVER',
  });

  return {
    ...dataset,
    version: outVersion,
    dataType: outDataType,
    channels: newChannels,
    keywords: newKeywords,
    columns: newColumns,
    spillover: undefined,
  };
}

const SSM_SUBSAMPLE_LIMIT = 50_000;

/** Deterministic uniform stratified subsampling across event order when eventCount exceeds limit. */
function subsampleDatasetDeterministic(ds: FcsDataset, maxEvents: number): FcsDataset {
  const n = ds.eventCount;
  if (n <= maxEvents) return ds;
  const indices = new Int32Array(maxEvents);
  for (let u = 0; u < maxEvents; u++) {
    indices[u] = Math.floor((u * n) / maxEvents);
  }
  const newColumns = ds.columns.map((col) => {
    const sub = new Float32Array(maxEvents);
    for (let u = 0; u < maxEvents; u++) sub[u] = col[indices[u]];
    return sub;
  });
  return {
    ...ds,
    eventCount: maxEvents,
    columns: newColumns,
  };
}

/**
 * Compute Nguyen/Roederer (2013) Spillover Spreading Matrix (SSM) on compensated single-stain controls
 * or a compensated dataset: SSM[i][j] = sqrt(max(0, σ_pos(j)^2 - σ_neg(j)^2)) / sqrt(ΔF_i).
 * Uses bimodal positive/negative separation (with optional universal unstained control), deterministic
 * stratified subsampling above 50k events, single-sort quantiles, and leaves rows at 0 whenever ΔF_i <= 0.
 */
export function computeSpilloverSpreadingMatrix(
  datasetOrControls: FcsDataset | Record<string, FcsDataset>,
  comp: CompensationMatrix,
  options?: { unstained?: FcsDataset; negativeMode?: 'auto' | 'internal' | 'universal' },
): number[][] {
  const channels = comp.channels;
  const k = channels.length;
  const ssm: number[][] = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  const isSingleDataset = 'columns' in datasetOrControls;
  const expectedSpillStr = formatSpilloverKeyword({
    channels: [...channels],
    matrix: comp.spillover.map((r) => [...r]),
    sourceKeyword: '$SPILLOVER',
  });

  const ensureCompensatedWithPreMask = (
    rawDs: FcsDataset,
  ): { ds: FcsDataset; preUnsatMask: Uint8Array | null } => {
    const subDs = subsampleDatasetDeterministic(rawDs, SSM_SUBSAMPLE_LIMIT);
    const flagged = subDs.keywords?.FLOWCYTO_COMPENSATED?.toLowerCase() === 'true';
    const applied = subDs.keywords?.FLOWCYTO_APPLIED_SPILLOVER;
    const rawColIndices = channels.map((c) => getChannelIdx(subDs, c));
    // Check raw detector saturation BEFORE compensation so clipped primary detectors cannot slip
    // below 0.999 * range after spillover subtraction!
    const preUnsatMask = flagged ? null : buildUnsaturatedMaskForChannels(subDs, rawColIndices);
    if (flagged && (!applied || applied === expectedSpillStr)) {
      return { ds: subDs, preUnsatMask: null };
    }
    return { ds: applyCompensation(subDs, comp), preUnsatMask };
  };

  // Hoist single-dataset compensation outside the channel loop (avoids k redundant passes)
  const sharedComp = isSingleDataset ? ensureCompensatedWithPreMask(datasetOrControls as FcsDataset) : null;
  const compUnstEntry = options?.unstained ? ensureCompensatedWithPreMask(options.unstained) : null;
  const compUnstained = compUnstEntry?.ds ?? null;
  const negativeMode = options?.negativeMode ?? 'auto';

  // Precompute universal unstained medians and upper-half rSD once per channel (eliminates k-1 redundant sorts)
  const unstainedMeds = compUnstained ? new Float64Array(k) : null;
  const unstainedRsds = compUnstained ? new Float64Array(k) : null;
  const unstainedSigmaNeg = compUnstained ? new Float64Array(k) : null;
  const unstainedHasData = compUnstained ? new Uint8Array(k) : null;
  if (compUnstained && unstainedMeds && unstainedRsds && unstainedSigmaNeg && unstainedHasData) {
    const uMask = compUnstEntry?.preUnsatMask ?? null;
    for (let j = 0; j < k; j++) {
      const col = compUnstained.columns[getChannelIdx(compUnstained, channels[j])];
      let sorted: Float64Array;
      if (uMask) {
        const buf = new Float64Array(compUnstained.eventCount);
        let m = 0;
        for (let e = 0; e < compUnstained.eventCount; e++) {
          if (uMask[e] && Number.isFinite(col[e])) buf[m++] = col[e];
        }
        sorted = buf.subarray(0, m);
        sorted.sort();
      } else {
        sorted = extractFiniteSorted(col);
      }
      if (sorted.length > 0) {
        const med = quantileOfSorted(sorted, 0.5);
        unstainedMeds[j] = med;
        unstainedRsds[j] = robustGlobalRsdFromSorted(sorted, med);
        unstainedSigmaNeg[j] = Math.max(0, quantileOfSorted(sorted, 0.8413) - med);
        unstainedHasData[j] = 1;
      }
    }
  }

  for (let i = 0; i < k; i++) {
    const entry = sharedComp
      ? sharedComp
      : (() => {
          const rawDs = (datasetOrControls as Record<string, FcsDataset>)[channels[i]];
          return rawDs ? ensureCompensatedWithPreMask(rawDs) : null;
        })();
    if (!entry) continue;
    const { ds, preUnsatMask } = entry;

    const pIdx = getChannelIdx(ds, channels[i]);
    const pCol = ds.columns[pIdx];
    const pMeta = ds.channels[pIdx];
    const effRange = Number.isFinite(pMeta?.range) && pMeta.range > 0 ? pMeta.range : 262144;
    const split = splitControlPositiveNegative(pCol, pMeta, ds.modality, preUnsatMask);

    let useUnstainedNeg = false;
    let posIdx = split.posIndices;
    let negIdx = split.negIndices;

    if (compUnstained && negativeMode === 'universal') {
      useUnstainedNeg = true;
      posIdx = split.allValidIndices;
    } else if (compUnstained && split.isBimodal && negativeMode === 'auto' && posIdx.length >= 10 && negIdx.length >= 10) {
      // Shifted-internal-negative guard: if the lower mode sits far above unstained on the compensated primary
      // channel (dim-positive + bright-positive bimodal control), use universal unstained as negative while
      // keeping the bright positive mode as posIdx!
      const internalNegMed = medianAtIndices(pCol, negIdx);
      const internalPosMed = medianAtIndices(pCol, posIdx);
      const unMed = unstainedMeds![i];
      const unRsd = unstainedRsds![i];
      const shiftedFloor = Math.max(0.01 * effRange, 10 * unRsd);
      if (
        internalNegMed - unMed > shiftedFloor &&
        internalPosMed > unMed + shiftedFloor
      ) {
        useUnstainedNeg = true;
      }
    } else if (compUnstained && !split.isBimodal && negativeMode !== 'internal') {
      const tail = detectTailOrUnimodalPositive(pCol, split.allValidIndices, unstainedMeds![i], unstainedRsds![i]);
      if (tail.kind === 'rare_tail') {
        posIdx = tail.posIndices;
        negIdx = tail.negIndices;
      } else {
        useUnstainedNeg = true;
        posIdx = split.allValidIndices;
      }
    } else if (split.isBimodal && posIdx.length >= 10 && negIdx.length >= 10) {
      // Exact bimodal separation per Nguyen et al. (2013)
    } else if (posIdx.length < 10 || negIdx.length < 10) {
      // Disjoint quartile fallback if Otsu split was too skewed
      const validP = new Float32Array(split.allValidIndices.length);
      for (let u = 0; u < split.allValidIndices.length; u++) validP[u] = pCol[split.allValidIndices[u]];
      const sortedP = extractFiniteSorted(validP);
      const q75 = quantileOfSorted(sortedP, 0.75);
      const q25 = quantileOfSorted(sortedP, 0.25);
      posIdx = [];
      negIdx = [];
      for (let u = 0; u < split.allValidIndices.length; u++) {
        const e = split.allValidIndices[u];
        const v = pCol[e];
        if (v >= q75) posIdx.push(e);
        else if (v <= q25) negIdx.push(e);
      }
    }

    if (posIdx.length < 10) continue;
    if (!useUnstainedNeg && negIdx.length < 10) continue;

    const pPosMed = medianAtIndices(pCol, posIdx);
    const pNegMed = useUnstainedNeg
      ? unstainedMeds![i]
      : medianAtIndices(pCol, negIdx);
    const deltaF = pPosMed - pNegMed;
    if (!Number.isFinite(deltaF) || deltaF <= 1e-6) {
      // Never clamp deltaF <= 0 to 1 (avoids fabricating huge bogus SSM spikes on dim/failed controls)
      continue;
    }
    const sqrtDeltaF = Math.sqrt(deltaF);

    for (let j = 0; j < k; j++) {
      if (i === j) {
        ssm[i][j] = 0;
        continue;
      }
      const sCol = ds.columns[getChannelIdx(ds, channels[j])];
      const posBuf = new Float64Array(posIdx.length);
      let pk = 0;
      for (let u = 0; u < posIdx.length; u++) {
        const v = sCol[posIdx[u]];
        if (Number.isFinite(v)) posBuf[pk++] = v;
      }
      if (pk === 0) continue;
      const posSorted = pk === posBuf.length ? posBuf : posBuf.subarray(0, pk);
      posSorted.sort();
      const sigmaPos = Math.max(0, quantileOfSorted(posSorted, 0.8413) - quantileOfSorted(posSorted, 0.5));

      let sigmaNeg: number;
      if (useUnstainedNeg) {
        if (!unstainedHasData![j]) continue;
        sigmaNeg = unstainedSigmaNeg![j];
      } else {
        const negBuf = new Float64Array(negIdx.length);
        let nk = 0;
        for (let u = 0; u < negIdx.length; u++) {
          const v = sCol[negIdx[u]];
          if (Number.isFinite(v)) negBuf[nk++] = v;
        }
        if (nk === 0) continue;
        const negSorted = nk === negBuf.length ? negBuf : negBuf.subarray(0, nk);
        negSorted.sort();
        sigmaNeg = Math.max(0, quantileOfSorted(negSorted, 0.8413) - quantileOfSorted(negSorted, 0.5));
      }

      const spreadVar = Math.max(0, sigmaPos * sigmaPos - sigmaNeg * sigmaNeg);
      const val = Math.sqrt(spreadVar) / sqrtDeltaF;
      ssm[i][j] = Number.isFinite(val) ? (val === 0 ? 0 : val) : 0;
    }
  }

  return ssm;
}

/**
 * Build a clean event mask for spectral reference control signature extraction:
 * 1. Respects caller-supplied `userMask` when provided.
 * 2. When no `userMask` is provided, excludes scatter-saturated off-scale bead clumps
 *    (FSC/SSC >= 0.98 * range) and low-scatter debris.
 * 3. Excludes minority off-scale saturated detector artifact events (e.g. Aurora UV9-A clumps)
 *    when they represent < 25% of remaining events so they never hijack `peakD`.
 */
function buildSpectralControlCleanMask(
  ctrl: FcsDataset,
  detChannelIndices: readonly number[],
  userMask?: Uint8Array,
): { mask: Uint8Array; indices: number[] } {
  const n = userMask ? Math.min(ctrl.eventCount, userMask.length) : ctrl.eventCount;
  const detCols = detChannelIndices.map((idx) => ctrl.columns[idx]);
  const detRanges = detChannelIndices.map((idx) => {
    const r = ctrl.channels[idx]?.range;
    return Number.isFinite(r) && r > 0 ? r * 0.995 : Infinity;
  });

  // Step 1: Collect finite base events honoring userMask
  const baseIndices: number[] = [];
  for (let e = 0; e < n; e++) {
    if (userMask && !userMask[e]) continue;
    let allFinite = true;
    for (let d = 0; d < detCols.length; d++) {
      if (!Number.isFinite(detCols[d][e])) {
        allFinite = false;
        break;
      }
    }
    if (allFinite) baseIndices.push(e);
  }

  let activeIndices = baseIndices;

  // Step 2: Automatic scatter clump & debris exclusion when caller did not supply a scatter mask
  if (!userMask && activeIndices.length >= 40) {
    const findScatter = (reArea: RegExp, reAny: RegExp): number => {
      const aIdx = ctrl.channels.findIndex((c) => reArea.test(c.name.trim()));
      if (aIdx >= 0) return aIdx;
      return ctrl.channels.findIndex((c) => reAny.test(c.name.trim()));
    };
    const fscIdx = findScatter(/^(?:FSC|FS)-?A$/i, /^(?:FSC|FS)(?:-[AHW])?$/i);
    const sscIdx = findScatter(/^(?:SSC|SS)-?A$/i, /^(?:SSC|SS)(?:-[AHW])?$/i);

    if (fscIdx >= 0 || sscIdx >= 0) {
      const fscCol = fscIdx >= 0 ? ctrl.columns[fscIdx] : null;
      const sscCol = sscIdx >= 0 ? ctrl.columns[sscIdx] : null;
      const fscRange =
        fscIdx >= 0 && Number.isFinite(ctrl.channels[fscIdx].range) && ctrl.channels[fscIdx].range > 0
          ? ctrl.channels[fscIdx].range
          : Infinity;
      const sscRange =
        sscIdx >= 0 && Number.isFinite(ctrl.channels[sscIdx].range) && ctrl.channels[sscIdx].range > 0
          ? ctrl.channels[sscIdx].range
          : Infinity;
      const fscHi = fscRange * 0.98;
      const sscHi = sscRange * 0.98;

      let fscLo = 0;
      if (fscCol) {
        const fscMed = quantileAtIndices(fscCol, activeIndices, 0.5);
        if (Number.isFinite(fscMed) && fscMed > 0) {
          const rangeFloor = Number.isFinite(fscRange) ? fscRange * 0.02 : Infinity;
          fscLo = Math.min(rangeFloor, fscMed * 0.15);
        }
      }

      const scatterFiltered: number[] = [];
      for (let i = 0; i < activeIndices.length; i++) {
        const e = activeIndices[i];
        if (fscCol) {
          const fv = fscCol[e];
          if (!Number.isFinite(fv) || fv <= fscLo || fv >= fscHi) continue;
        }
        if (sscCol) {
          const sv = sscCol[e];
          if (!Number.isFinite(sv) || sv <= 0 || sv >= sscHi) continue;
        }
        scatterFiltered.push(e);
      }
      if (scatterFiltered.length >= Math.max(20, Math.floor(activeIndices.length * 0.2))) {
        activeIndices = scatterFiltered;
      }
    }
  }

  // Step 3: Exclude minority off-scale saturated detector artifact events (< 25% of events)
  // ONLY when removing them preserves bright single-stain positive signal (never delete all 10%
  // bright positive cells just because they clip their peak detector!). Always remove extreme
  // multi-detector off-scale clump artifacts saturating many detectors simultaneously.
  if (activeIndices.length >= 40) {
    const unsatIndices: number[] = [];
    const nonClumpIndices: number[] = [];
    const clumpDetThreshold = Math.max(3, Math.min(8, Math.ceil(detCols.length * 0.25)));
    for (let i = 0; i < activeIndices.length; i++) {
      const e = activeIndices[i];
      let satDetCount = 0;
      for (let d = 0; d < detCols.length; d++) {
        if (detCols[d][e] >= detRanges[d]) {
          satDetCount++;
        }
      }
      if (satDetCount === 0) unsatIndices.push(e);
      if (satDetCount < clumpDetThreshold) nonClumpIndices.push(e);
    }
    const satFrac = 1 - unsatIndices.length / activeIndices.length;
    if (satFrac > 0 && satFrac < 0.25 && unsatIndices.length >= Math.max(20, Math.floor(activeIndices.length * 0.5))) {
      // Verify unsaturated events retain substantial dynamic range (at least 25% of full positive excess)
      // using a single deterministic strided subsample (<= 16,384 events) per detector for O(1) speed on 147-det files.
      const subFull =
        activeIndices.length > 16384
          ? Array.from({ length: 16384 }, (_, s) => activeIndices[Math.floor((s * activeIndices.length) / 16384)])
          : activeIndices;
      const subUnsat =
        unsatIndices.length > 16384
          ? Array.from({ length: 16384 }, (_, s) => unsatIndices[Math.floor((s * unsatIndices.length) / 16384)])
          : unsatIndices;
      const bufFull = new Float64Array(subFull.length);
      const bufUnsat = new Float64Array(subUnsat.length);
      let fullMaxExcess = 0;
      let unsatMaxExcess = 0;
      for (let d = 0; d < detCols.length; d++) {
        const col = detCols[d];
        let kf = 0;
        for (let i = 0; i < subFull.length; i++) {
          const v = col[subFull[i]];
          if (Number.isFinite(v)) bufFull[kf++] = v;
        }
        const vf = kf === bufFull.length ? bufFull : bufFull.subarray(0, kf);
        vf.sort();
        const fEx = quantileOfSorted(vf, 0.995) - quantileOfSorted(vf, 0.5);
        if (fEx > fullMaxExcess) fullMaxExcess = fEx;

        let ku = 0;
        for (let i = 0; i < subUnsat.length; i++) {
          const v = col[subUnsat[i]];
          if (Number.isFinite(v)) bufUnsat[ku++] = v;
        }
        const vu = ku === bufUnsat.length ? bufUnsat : bufUnsat.subarray(0, ku);
        vu.sort();
        const uEx = quantileOfSorted(vu, 0.995) - quantileOfSorted(vu, 0.5);
        if (uEx > unsatMaxExcess) unsatMaxExcess = uEx;
      }
      if (fullMaxExcess <= 1e-6 || unsatMaxExcess >= 0.25 * fullMaxExcess) {
        activeIndices = unsatIndices;
      } else if (
        nonClumpIndices.length < activeIndices.length &&
        nonClumpIndices.length >= Math.max(20, Math.floor(activeIndices.length * 0.5))
      ) {
        activeIndices = nonClumpIndices;
      }
    }
  }

  const mask = new Uint8Array(ctrl.eventCount);
  for (let i = 0; i < activeIndices.length; i++) mask[activeIndices[i]] = 1;
  return { mask, indices: activeIndices };
}

function getDetectorVoltage(ds: FcsDataset, chIdx: number): number {
  const ch = ds.channels[chIdx];
  if (ch && typeof ch.voltage === 'number' && Number.isFinite(ch.voltage) && ch.voltage > 0) {
    return ch.voltage;
  }
  const pNum = ch?.index ?? chIdx + 1;
  const raw =
    ds.keywords[`$P${pNum}V`] ??
    ds.keywords[`P${pNum}V`] ??
    ds.keywords[`$p${pNum}v`];
  if (raw !== undefined) {
    const parsed = Number.parseFloat(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return Number.NaN;
}

function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const denom = Math.sqrt(na * nb);
  return denom > 0 ? dot / denom : 0;
}

/**
 * Deterministic spherical k-means++ on unit-normalized non-negative spectral vectors.
 * Used for both cross-contamination detection (K=2) and multi-AF component extraction.
 */
function runSphericalKMeans(
  vectors: readonly Float64Array[],
  D: number,
  K: number,
): { centroids: Float64Array[]; counts: number[]; assignments: Int32Array } {
  const n = vectors.length;
  const assignments = new Int32Array(n);
  if (n === 0 || K <= 1) {
    const mean = new Float64Array(D);
    for (let i = 0; i < n; i++) {
      const v = vectors[i];
      for (let d = 0; d < D; d++) mean[d] += v[d];
    }
    let norm = 0;
    for (let d = 0; d < D; d++) norm += mean[d] * mean[d];
    norm = Math.sqrt(norm);
    if (norm > 0) for (let d = 0; d < D; d++) mean[d] /= norm;
    return { centroids: [mean], counts: [n], assignments };
  }

  // Compute global mean direction, seed c0 as farthest point from mean (deterministic),
  // then greedily pick subsequent seeds maximizing minimum cosine distance (deterministic k-means++).
  const globalMean = new Float64Array(D);
  for (let i = 0; i < n; i++) {
    const v = vectors[i];
    for (let d = 0; d < D; d++) globalMean[d] += v[d];
  }
  let gNorm = 0;
  for (let d = 0; d < D; d++) gNorm += globalMean[d] * globalMean[d];
  gNorm = Math.sqrt(gNorm);
  if (gNorm > 0) for (let d = 0; d < D; d++) globalMean[d] /= gNorm;

  const centroids: Float64Array[] = [];
  let firstIdx = 0;
  let minCosMean = Infinity;
  for (let i = 0; i < n; i++) {
    const c = cosineSimilarity(vectors[i], globalMean);
    if (c < minCosMean) {
      minCosMean = c;
      firstIdx = i;
    }
  }
  centroids.push(Float64Array.from(vectors[firstIdx]));

  while (centroids.length < K) {
    let bestIdx = 0;
    let bestDist = -1;
    for (let i = 0; i < n; i++) {
      let maxSim = -Infinity;
      for (let c = 0; c < centroids.length; c++) {
        const sim = cosineSimilarity(vectors[i], centroids[c]);
        if (sim > maxSim) maxSim = sim;
      }
      const dist = 1 - maxSim;
      if (dist > bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    centroids.push(Float64Array.from(vectors[bestIdx]));
  }

  const counts = new Array<number>(K).fill(0);
  const sums = Array.from({ length: K }, () => new Float64Array(D));

  for (let iter = 0; iter < 15; iter++) {
    counts.fill(0);
    for (let c = 0; c < K; c++) sums[c].fill(0);
    let changed = false;
    for (let i = 0; i < n; i++) {
      const v = vectors[i];
      let bestC = 0;
      let bestSim = -Infinity;
      for (let c = 0; c < K; c++) {
        const sim = cosineSimilarity(v, centroids[c]);
        if (sim > bestSim) {
          bestSim = sim;
          bestC = c;
        }
      }
      if (assignments[i] !== bestC) {
        assignments[i] = bestC;
        changed = true;
      }
      counts[bestC]++;
      const sc = sums[bestC];
      for (let d = 0; d < D; d++) sc[d] += v[d];
    }
    for (let c = 0; c < K; c++) {
      if (counts[c] === 0) continue;
      let norm = 0;
      const sc = sums[c];
      for (let d = 0; d < D; d++) norm += sc[d] * sc[d];
      norm = Math.sqrt(norm);
      if (norm > 0) {
        for (let d = 0; d < D; d++) centroids[c][d] = sc[d] / norm;
      }
    }
    if (!changed && iter >= 1) break;
  }

  // Sort clusters by descending size for deterministic ordering
  const order = Array.from({ length: K }, (_, c) => c).sort((a, b) => counts[b] - counts[a]);
  const invOrder = new Int32Array(K);
  for (let i = 0; i < K; i++) invOrder[order[i]] = i;
  for (let i = 0; i < n; i++) assignments[i] = invOrder[assignments[i]];

  return {
    centroids: order.map((c) => centroids[c]),
    counts: order.map((c) => counts[c]),
    assignments,
  };
}

/**
 * Extract normalized full-spectrum reference signatures from single-stain controls
 * and an optional unstained control (with explicit single or multi-component Autofluorescence).
 */
export function extractSpectralSignatures(options: {
  unstained?: FcsDataset;
  /** Optional bead-specific unstained control when `unstained` is cellular tissue/PBMC */
  unstainedBeads?: FcsDataset;
  /** Optional target sample dataset used to detect (or rescale) multi-date $PnV detector voltage shifts */
  referenceDataset?: FcsDataset;
  /** When true and `referenceDataset` has valid $PnV voltages, linearly rescale control signatures by V_sample / V_ctrl */
  normalizeDetectorGains?: boolean;
  /** Number of autofluorescence endmembers to extract when `includeAutofluorescence` is true (default 1; pass 'auto' or 2..N for multi-AF tissues) */
  numAutofluorescenceComponents?: number | 'auto';
  singleStains: Record<string, FcsDataset>;
  detectors: string[];
  includeAutofluorescence?: boolean;
  id?: string;
  name?: string;
  method?: 'ols' | 'wls' | 'nnls';
  negativeMode?: 'auto' | 'internal' | 'universal';
  eventMasks?: Record<string, Uint8Array>;
}): SpectralUnmixingModel {
  const { detectors, singleStains, unstained, unstainedBeads, referenceDataset } = options;
  const includeAutofluorescence = options.includeAutofluorescence ?? Boolean(unstained);
  const fluorNames = Object.keys(singleStains);

  const D = detectors.length;
  if (D === 0) {
    throw new Error('extractSpectralSignatures requires at least one detector channel');
  }
  if (fluorNames.length === 0) {
    throw new Error('extractSpectralSignatures requires at least one single-stain control');
  }
  if (new Set(detectors.map((d) => d.trim())).size !== D) {
    throw new Error('extractSpectralSignatures received duplicate detector names');
  }
  const negativeMode = options.negativeMode ?? 'auto';
  if (negativeMode === 'universal' && !unstained) {
    throw new Error('negativeMode "universal" requires an unstained control dataset');
  }
  if (includeAutofluorescence && !unstained) {
    throw new Error('includeAutofluorescence requires an unstained control dataset');
  }

  const modelWarnings: string[] = [];

  const summarizeUnstained = (
    ds: FcsDataset,
    userMask?: Uint8Array,
  ): {
    detIndices: number[];
    cleanIndices: number[];
    med: Float64Array;
    q95: Float64Array;
    q99: Float64Array;
    q995: Float64Array;
    q998: Float64Array;
    rsd: Float64Array;
    voltages: Float64Array;
  } => {
    const detIndices = detectors.map((det) => getChannelIdx(ds, det));
    if (new Set(detIndices).size !== D) {
      throw new Error(
        `extractSpectralSignatures detectors map to duplicate dataset columns in "${ds.sampleName}"`,
      );
    }
    const clean = buildSpectralControlCleanMask(ds, detIndices, userMask);
    const statIndices =
      clean.indices.length > 50_000
        ? Array.from({ length: 50_000 }, (_, s) => clean.indices[Math.floor((s * clean.indices.length) / 50_000)])
        : clean.indices;
    const med = new Float64Array(D);
    const q95 = new Float64Array(D);
    const q99 = new Float64Array(D);
    const q995 = new Float64Array(D);
    const q998 = new Float64Array(D);
    const rsd = new Float64Array(D);
    const voltages = new Float64Array(D);
    for (let d = 0; d < D; d++) {
      const col = ds.columns[detIndices[d]];
      voltages[d] = getDetectorVoltage(ds, detIndices[d]);
      const vals = statIndices.length > 0 ? new Float64Array(statIndices.length) : extractFiniteSorted(col);
      let view: Float64Array;
      if (statIndices.length > 0) {
        let m = 0;
        for (let i = 0; i < statIndices.length; i++) {
          const v = col[statIndices[i]];
          if (Number.isFinite(v)) vals[m++] = v;
        }
        view = m === vals.length ? vals : vals.subarray(0, m);
        view.sort();
      } else {
        view = vals;
      }
      const mVal = quantileOfSorted(view, 0.5);
      med[d] = mVal;
      q95[d] = quantileOfSorted(view, 0.95);
      q99[d] = quantileOfSorted(view, 0.99);
      q995[d] = quantileOfSorted(view, 0.995);
      q998[d] = quantileOfSorted(view, 0.998);
      rsd[d] = robustGlobalRsdFromSorted(view, mVal);
    }
    return { detIndices, cleanIndices: clean.indices, med, q95, q99, q995, q998, rsd, voltages };
  };

  const unstainedStats = unstained
    ? summarizeUnstained(unstained, options.eventMasks?.unstained ?? options.eventMasks?.Autofluorescence)
    : null;
  const unstainedBeadsStats = unstainedBeads
    ? summarizeUnstained(unstainedBeads, options.eventMasks?.unstainedBeads)
    : null;

  // Target reference voltages if referenceDataset provided
  let refSampleVoltages: Float64Array | null = null;
  if (referenceDataset) {
    const refDetIdx = detectors.map((det) => getChannelIdx(referenceDataset, det));
    refSampleVoltages = new Float64Array(D);
    for (let d = 0; d < D; d++) {
      refSampleVoltages[d] = getDetectorVoltage(referenceDataset, refDetIdx[d]);
    }
  }

  // Decide Autofluorescence component count & extract AF signature vector(s) first so dimensions are exact
  const afColumns: Float64Array[] = [];
  const afNames: string[] = [];
  if (includeAutofluorescence && unstained && unstainedStats) {
    const requestedAf = options.numAutofluorescenceComponents ?? 1;
    let targetK = requestedAf === 'auto' ? 1 : Math.max(1, Math.floor(requestedAf));

    // Sample unit-normalized unstained spectra above dark noise to inspect heterogeneity / extract multi-AF
    const unDetCols = unstainedStats.detIndices.map((idx) => unstained.columns[idx]);
    const unIdx = unstainedStats.cleanIndices;
    const sampleCap = Math.min(2000, unIdx.length);
    const darkNormFloor = (() => {
      let minDetRsd = Infinity;
      for (let d = 0; d < D; d++) {
        const r = unstainedStats.rsd[d];
        if (Number.isFinite(r) && r > 0 && r < minDetRsd) minDetRsd = r;
      }
      return Number.isFinite(minDetRsd) ? Math.sqrt(D) * minDetRsd : 1e-6;
    })();
    const afUnitVecs: Float64Array[] = [];
    const afSampleIdx: number[] = [];
    for (let s = 0; s < sampleCap; s++) {
      const e = unIdx[Math.floor((s * unIdx.length) / sampleCap)];
      const vec = new Float64Array(D);
      let normSq = 0;
      for (let d = 0; d < D; d++) {
        const v = Math.max(0, unDetCols[d][e]);
        vec[d] = v;
        normSq += v * v;
      }
      const norm = Math.sqrt(normSq);
      if (norm > Math.max(1e-6, darkNormFloor * 2.5)) {
        for (let d = 0; d < D; d++) vec[d] /= norm;
        afUnitVecs.push(vec);
        afSampleIdx.push(e);
      }
    }

    if (afUnitVecs.length >= 40) {
      const probe2 = runSphericalKMeans(afUnitVecs, D, 2);
      const frac0 = probe2.counts[0] / afUnitVecs.length;
      const frac1 = probe2.counts[1] / afUnitVecs.length;
      const cos12 = cosineSimilarity(probe2.centroids[0], probe2.centroids[1]);
      if (frac0 >= 0.12 && frac1 >= 0.12 && cos12 < 0.90) {
        if (requestedAf === 'auto') {
          targetK = Math.min(2, Math.max(1, D - fluorNames.length));
        } else if (targetK === 1) {
          modelWarnings.push(
            `Unstained control exhibits heterogeneous multi-population autofluorescence (2 distinct populations of ${(frac0 * 100).toFixed(0)}% and ${(frac1 * 100).toFixed(0)}%, inter-cluster cosine=${cos12.toFixed(3)} < 0.90); single-AF median may produce chimeric spectra. Consider passing numAutofluorescenceComponents: 2 or 'auto'.`,
          );
        }
      }
    }

    if (targetK > 1 && afUnitVecs.length >= targetK * 15) {
      if (fluorNames.length + targetK > D) {
        throw new Error(
          `Spectral unmixing model is underdetermined: ${fluorNames.length + targetK} endmembers exceed ${D} detectors`,
        );
      }
      const km = runSphericalKMeans(afUnitVecs, D, targetK);
      for (let c = 0; c < targetK; c++) {
        const clusterEvents: number[] = [];
        for (let i = 0; i < afSampleIdx.length; i++) {
          if (km.assignments[i] === c) clusterEvents.push(afSampleIdx[i]);
        }
        if (clusterEvents.length < 5) continue;
        const rawAf = new Float64Array(D);
        let maxAf = 0;
        for (let d = 0; d < D; d++) {
          const v = Math.max(0, medianAtIndices(unDetCols[d], clusterEvents));
          rawAf[d] = v;
          if (v > maxAf) maxAf = v;
        }
        if (maxAf > 1e-9) {
          for (let d = 0; d < D; d++) rawAf[d] /= maxAf;
          afColumns.push(rawAf);
          afNames.push(`Autofluorescence_${afColumns.length}`);
        }
      }
    }

    if (afColumns.length === 0) {
      const rawAf = new Float64Array(D);
      let maxAf = 0;
      for (let d = 0; d < D; d++) {
        const v = Math.max(0, unstainedStats.med[d]);
        rawAf[d] = v;
        if (v > maxAf) maxAf = v;
      }
      if (!(maxAf > 1e-9)) {
        throw new Error(
          'Autofluorescence endmember produced an all-zero signature across all detectors',
        );
      }
      for (let d = 0; d < D; d++) rawAf[d] /= maxAf;
      afColumns.push(rawAf);
      afNames.push('Autofluorescence');
    }
  }

  const endmembers = [...fluorNames, ...afNames];
  const F = endmembers.length;
  if (new Set(endmembers).size !== F) {
    throw new Error('extractSpectralSignatures received duplicate endmember names');
  }
  if (F > D) {
    throw new Error(
      `Spectral unmixing model is underdetermined: ${F} endmembers exceed ${D} detectors`,
    );
  }

  const signatures: number[][] = Array.from({ length: D }, () => new Array<number>(F).fill(0));
  const controlVoltages: Float64Array[] = [];

  // Extract each fluorophore signature cleanly across bead, cell, rare (<5%), saturated, and high-AF tissue controls
  for (let f = 0; f < fluorNames.length; f++) {
    const fName = fluorNames[f];
    const ctrl = singleStains[fName];
    const detChannelIndices = detectors.map((det) => getChannelIdx(ctrl, det));
    if (new Set(detChannelIndices).size !== D) {
      throw new Error(
        `extractSpectralSignatures detectors map to duplicate dataset columns in control "${fName}"`,
      );
    }
    const detCols = detChannelIndices.map((idx) => ctrl.columns[idx]);

    // Record detector voltages ($PnV) for gain-drift audit
    const ctrlV = new Float64Array(D);
    for (let d = 0; d < D; d++) {
      ctrlV[d] = getDetectorVoltage(ctrl, detChannelIndices[d]);
    }
    controlVoltages.push(ctrlV);

    // Filter scatter clumps/debris + safe saturation filter AND honor caller eventMasks BEFORE peakD selection
    const clean = buildSpectralControlCleanMask(ctrl, detChannelIndices, options.eventMasks?.[fName]);
    const evalIndices = clean.indices;

    // Pick carrier-appropriate external unstained stats (beads vs cells)
    const looksLikeBeadCtrl = /\bbeads?\b/i.test(fName) || /\bbeads?\b/i.test(ctrl.sampleName);
    const extUns = looksLikeBeadCtrl && unstainedBeadsStats ? unstainedBeadsStats : unstainedStats;

    // Single-sort per-detector quantiles for this control (deterministic subsample <= 50k for fast 147-det scaling)
    const ctrlStatIndices =
      evalIndices.length > 50_000
        ? Array.from({ length: 50_000 }, (_, s) => evalIndices[Math.floor((s * evalIndices.length) / 50_000)])
        : evalIndices;
    const ctrlQ10 = new Float64Array(D);
    const ctrlQ50 = new Float64Array(D);
    const ctrlQ95 = new Float64Array(D);
    const ctrlQ995 = new Float64Array(D);
    const ctrlQ998 = new Float64Array(D);
    const ctrlLowerRsd = new Float64Array(D);
    for (let d = 0; d < D; d++) {
      const col = detCols[d];
      const vals = ctrlStatIndices.length > 0 ? new Float64Array(ctrlStatIndices.length) : extractFiniteSorted(col);
      let view: Float64Array;
      if (ctrlStatIndices.length > 0) {
        let m = 0;
        for (let i = 0; i < ctrlStatIndices.length; i++) {
          const v = col[ctrlStatIndices[i]];
          if (Number.isFinite(v)) vals[m++] = v;
        }
        view = m === vals.length ? vals : vals.subarray(0, m);
        view.sort();
      } else {
        view = vals;
      }
      const med = quantileOfSorted(view, 0.5);
      ctrlQ10[d] = quantileOfSorted(view, 0.1);
      ctrlQ50[d] = med;
      ctrlQ95[d] = quantileOfSorted(view, 0.95);
      ctrlQ995[d] = quantileOfSorted(view, 0.995);
      ctrlQ998[d] = quantileOfSorted(view, 0.998);
      ctrlLowerRsd[d] = robustLowerRsdFromSorted(view, med);
    }

    // Check whether external unstained is carrier-compatible with this control
    // (Prevents high-AF tissue unstained like Liver/Lung from crushing splenocyte or bead controls to all-zero!)
    let extUnsCompatible = Boolean(extUns);
    if (extUns) {
      let higherCount = 0;
      const diffs = new Float64Array(D);
      for (let d = 0; d < D; d++) {
        const diff = extUns.med[d] - ctrlQ50[d];
        diffs[d] = diff;
        if (diff > Math.max(50, 3 * Math.max(ctrlLowerRsd[d], 10))) {
          higherCount++;
        }
      }
      diffs.sort();
      const medExcess = quantileOfSorted(diffs, 0.5);
      if (higherCount >= Math.max(2, Math.ceil(D * 0.25)) && medExcess > 25) {
        extUnsCompatible = false;
        modelWarnings.push(
          `Single-stain control "${fName}" has systematically lower baseline intensity than the provided unstained sample (${higherCount}/${D} detectors lower; likely bead/splenocyte control vs high-AF tissue unstained); using control-internal baseline instead of external unstained.`,
        );
      }
    }

    // Peak emission detector selection supporting BOTH standard bimodal/unimodal controls AND rare (<5%) PBMC subsets!
    // Requiring excess > 0.40 * (extUnsQ - extUnsMed) rejects tube-to-tube monocyte/granulocyte AF fluctuations
    // on high-AF channels (e.g. Sony ID7000 405CH14-A, 488CH7-A, 561CH11-A) so true rare peaks win cleanly.
    let peakD = 0;
    let peakD95 = 0;
    let bestExcess95 = -Infinity;
    let peakD95Sig = -1;
    let bestExcess95Sig = -Infinity;
    let peakD995Sig = -1;
    let bestExcess995Sig = -Infinity;
    let peakD998 = 0;
    let bestExcess998 = -Infinity;
    let peakD998Sig = -1;
    let bestExcess998Sig = -Infinity;
    let fallbackD = 0;
    let bestRaw95 = -Infinity;

    for (let d = 0; d < D; d++) {
      const q95 = ctrlQ95[d];
      const q995 = ctrlQ995[d];
      const q998 = ctrlQ998[d];
      if (Number.isFinite(q95) && q95 > bestRaw95) {
        bestRaw95 = q95;
        fallbackD = d;
      }
      if (extUnsCompatible && extUns) {
        const ex95 = q95 - extUns.q95[d];
        const ex995 = q995 - extUns.q995[d];
        const ex998 = q998 - extUns.q998[d];
        const floor95 = Math.max(0.4 * Math.max(0, extUns.q95[d] - extUns.med[d]), 3 * Math.max(extUns.rsd[d], 10));
        const floor995 = Math.max(0.4 * Math.max(0, extUns.q995[d] - extUns.med[d]), 3 * Math.max(extUns.rsd[d], 10));
        const floor998 = Math.max(0.4 * Math.max(0, extUns.q998[d] - extUns.med[d]), 3 * Math.max(extUns.rsd[d], 10));
        if (Number.isFinite(ex95) && ex95 > bestExcess95) {
          bestExcess95 = ex95;
          peakD95 = d;
        }
        if (Number.isFinite(ex95) && ex95 > floor95 && ex95 > bestExcess95Sig) {
          bestExcess95Sig = ex95;
          peakD95Sig = d;
        }
        if (Number.isFinite(ex995) && ex995 > floor995 && ex995 > bestExcess995Sig) {
          bestExcess995Sig = ex995;
          peakD995Sig = d;
        }
        if (Number.isFinite(ex998) && ex998 > bestExcess998) {
          bestExcess998 = ex998;
          peakD998 = d;
        }
        if (Number.isFinite(ex998) && ex998 > floor998 && ex998 > bestExcess998Sig) {
          bestExcess998Sig = ex998;
          peakD998Sig = d;
        }
      } else {
        const ex95 = q95 - ctrlQ50[d];
        const ex998 = q998 - ctrlQ50[d];
        if (Number.isFinite(ex95) && ex95 > bestExcess95) {
          bestExcess95 = ex95;
          peakD95 = d;
        }
        if (Number.isFinite(ex998) && ex998 > bestExcess998) {
          bestExcess998 = ex998;
          peakD998 = d;
        }
      }
    }

    if (extUnsCompatible && extUns) {
      const eff95 = peakD95Sig >= 0 ? bestExcess95Sig : bestExcess95;
      const effD95 = peakD95Sig >= 0 ? peakD95Sig : peakD95;
      const effTailSig =
        peakD998Sig >= 0 && bestExcess998Sig >= bestExcess995Sig
          ? { d: peakD998Sig, ex: bestExcess998Sig, qArr: extUns.q998 }
          : peakD995Sig >= 0
            ? { d: peakD995Sig, ex: bestExcess995Sig, qArr: extUns.q995 }
            : { d: peakD998, ex: bestExcess998, qArr: extUns.q998 };
      const snr95 =
        eff95 / Math.max(extUns.q95[effD95] - extUns.med[effD95], extUns.rsd[effD95], 20);
      const snrTail =
        effTailSig.ex /
        Math.max(effTailSig.qArr[effTailSig.d] - extUns.med[effTailSig.d], extUns.rsd[effTailSig.d], 20);
      // If rare positive (<5%), q95 sits inside negative cells while q995/q998 captures the bright positive tail!
      const rareTailDominates =
        effTailSig.ex > 0 &&
        (eff95 <= 0 ||
          eff95 < 0.25 * effTailSig.ex ||
          (effTailSig.ex > 2 * eff95 && snrTail > 1.2 * snr95));
      if (rareTailDominates) {
        peakD = effTailSig.d;
      } else if (eff95 > 0) {
        peakD = effD95;
      } else {
        // Unimodal positive where ctrlQ95 > extUns.med even if q95 vs q95 was close
        let bestMedSig = -Infinity;
        for (let d = 0; d < D; d++) {
          const s = ctrlQ95[d] - extUns.med[d];
          if (Number.isFinite(s) && s > bestMedSig) {
            bestMedSig = s;
            peakD = d;
          }
        }
        if (!(bestMedSig > 0)) peakD = fallbackD;
      }
    } else {
      // Internal-only (no unstained or incompatible high-AF tissue unstained):
      // Prefer strong rare-tail/bimodal excess above internal median; if unimodal all-positive, pick highest raw q95!
      let bestZ998 = -Infinity;
      for (let d = 0; d < D; d++) {
        const z = (ctrlQ998[d] - ctrlQ50[d]) / Math.max(ctrlLowerRsd[d], 10);
        if (Number.isFinite(z) && z > bestZ998) bestZ998 = z;
      }
      if (bestZ998 > 6 && bestExcess998 > 0) {
        peakD = bestExcess95 >= 0.25 * bestExcess998 && bestExcess95 > 0 ? peakD95 : peakD998;
      } else {
        peakD = fallbackD;
      }
    }

    const peakCol = detCols[peakD];
    const peakMeta = ctrl.channels[detChannelIndices[peakD]];
    const peakEffRange = Number.isFinite(peakMeta?.range) && peakMeta.range > 0 ? peakMeta.range : 262144;
    const splitRes = splitControlPositiveNegative(
      peakCol,
      peakMeta,
      ctrl.modality,
      evalIndices.length > 0 ? clean.mask : options.eventMasks?.[fName],
    );

    let posIdx = splitRes.posIndices;
    let negIdx = splitRes.negIndices;
    const { allValidIndices, isBimodal } = splitRes;
    const minNegCount = Math.max(20, Math.floor(allValidIndices.length * 0.02));

    let useInternalNeg = false;
    let useZeroDarkFallback = false;
    if (negativeMode === 'universal' && extUnsCompatible) {
      useInternalNeg = false;
      posIdx = allValidIndices;
    } else if (negativeMode === 'internal') {
      useInternalNeg = negIdx.length >= minNegCount;
      if (!isBimodal) {
        const tail = detectTailOrUnimodalPositive(peakCol, allValidIndices);
        if (tail.kind === 'rare_tail') {
          posIdx = tail.posIndices;
          negIdx = tail.negIndices;
          useInternalNeg = true;
        }
      }
    } else {
      useInternalNeg = isBimodal && negIdx.length >= minNegCount;
      if (useInternalNeg && extUnsCompatible && extUns && posIdx.length >= 10) {
        const internalNegMed = medianAtIndices(peakCol, negIdx);
        const internalPosMed = medianAtIndices(peakCol, posIdx);
        const unMed = extUns.med[peakD];
        const unRsd = extUns.rsd[peakD];
        const primaryShift = internalNegMed - unMed;
        const shiftedFloor = Math.max(0.01 * peakEffRange, 10 * unRsd);
        if (
          primaryShift > shiftedFloor &&
          internalPosMed > unMed + shiftedFloor &&
          primaryShift > 0.25 * (internalPosMed - unMed)
        ) {
          // Verify this isn't bead-vs-cell broadband baseline mismatch before abandoning internal negative
          let broadbandJump = 0;
          for (let d = 0; d < D; d++) {
            if (d === peakD) continue;
            const dJump = Math.abs(medianAtIndices(detCols[d], negIdx) - extUns.med[d]);
            if (dJump > 0.5 * primaryShift) broadbandJump++;
          }
          if (broadbandJump < Math.max(2, Math.floor(D * 0.2))) {
            useInternalNeg = false;
          }
        }
      } else if (!useInternalNeg) {
        const tail = detectTailOrUnimodalPositive(
          peakCol,
          allValidIndices,
          extUnsCompatible && extUns ? extUns.med[peakD] : undefined,
          extUnsCompatible && extUns ? extUns.rsd[peakD] : undefined,
          extUnsCompatible && extUns ? extUns.q99[peakD] : undefined,
        );
        if (tail.kind === 'rare_tail') {
          posIdx = tail.posIndices;
          negIdx = tail.negIndices;
          useInternalNeg = true;
        } else if (tail.kind === 'unimodal_positive' && extUnsCompatible && allValidIndices.length > 0) {
          posIdx = allValidIndices;
          useInternalNeg = false;
        } else if (extUnsCompatible && extUns && allValidIndices.length > 0) {
          const allMed = medianAtIndices(peakCol, allValidIndices);
          if (allMed > extUns.med[peakD] + Math.max(3 * extUns.rsd[peakD], 1e-6)) {
            posIdx = allValidIndices;
            useInternalNeg = false;
          }
        } else if (!extUnsCompatible && allValidIndices.length > 0) {
          // Unimodal 100%-positive control (e.g. BioLegend positive beads) with incompatible high-AF tissue unstained:
          // do NOT subtract high-AF tissue baseline! Use dark-detector floor of the control itself.
          posIdx = allValidIndices;
          useInternalNeg = false;
          useZeroDarkFallback = true;
        }
      }
    }

    // Disjoint upper/lower quartile fallback if needed
    if (posIdx.length < 10 && allValidIndices.length > 0) {
      const validPeak = new Float32Array(allValidIndices.length);
      for (let u = 0; u < allValidIndices.length; u++) validPeak[u] = peakCol[allValidIndices[u]];
      const q75 = quantileOf(validPeak, 0.75);
      const q25 = quantileOf(validPeak, 0.25);
      posIdx = [];
      negIdx = [];
      for (let u = 0; u < allValidIndices.length; u++) {
        const e = allValidIndices[u];
        const v = peakCol[e];
        if (v >= q75) posIdx.push(e);
        else if (v <= q25) negIdx.push(e);
      }
      if ((!extUnsCompatible || !extUns) && negIdx.length >= 10) {
        useInternalNeg = true;
      }
    }

    // Check peak saturation among selected positive events: prefer unsaturated positives if abundant,
    // otherwise keep clipped positives and emit an explicit saturation warning!
    const peakSatLimit = channelSaturationLimit(peakMeta, 0.995);
    if (Number.isFinite(peakSatLimit) && posIdx.length > 0) {
      const unsatPos: number[] = [];
      for (let i = 0; i < posIdx.length; i++) {
        const e = posIdx[i];
        if (peakCol[e] < peakSatLimit) unsatPos.push(e);
      }
      const posSatFrac = 1 - unsatPos.length / posIdx.length;
      if (posSatFrac > 0.05) {
        if (unsatPos.length >= Math.max(20, Math.floor(posIdx.length * 0.2))) {
          posIdx = unsatPos;
        } else {
          modelWarnings.push(
            `Single-stain control "${fName}" has ${(posSatFrac * 100).toFixed(1)}% saturated positive events on peak detector "${detectors[peakD]}"; peak clipping may distort flanking detector ratios.`,
          );
        }
      }
    }

    // Compute per-detector dark floor for incompatible unimodal bead fallback
    let darkOffset = 0;
    if (useZeroDarkFallback) {
      const pMeds = new Float64Array(D);
      for (let d = 0; d < D; d++) pMeds[d] = medianAtIndices(detCols[d], posIdx);
      pMeds.sort();
      darkOffset = Math.max(0, quantileOfSorted(pMeds, 0.1));
    }

    const negVec = new Float64Array(D);
    const rawSig = new Float64Array(D);
    let maxVal = 0;
    for (let d = 0; d < D; d++) {
      const col = detCols[d];
      const pMed = medianAtIndices(col, posIdx);

      let nMed: number;
      if (useInternalNeg) {
        nMed = medianAtIndices(col, negIdx);
      } else if (extUnsCompatible && extUns) {
        nMed = extUns.med[d];
      } else if (useZeroDarkFallback) {
        nMed = darkOffset;
      } else if (negIdx.length >= 10) {
        nMed = medianAtIndices(col, negIdx);
      } else {
        nMed = quantileOf(col, 0.1);
      }
      negVec[d] = nMed;
      let diff = Math.max(0, pMed - nMed);
      if (
        options.normalizeDetectorGains === true &&
        refSampleVoltages &&
        Number.isFinite(refSampleVoltages[d]) &&
        refSampleVoltages[d] > 0 &&
        Number.isFinite(ctrlV[d]) &&
        ctrlV[d] > 0
      ) {
        diff *= refSampleVoltages[d] / ctrlV[d];
      }
      rawSig[d] = diff;
      if (diff > maxVal) maxVal = diff;
    }

    // Fallback safety: if external unstained unexpectedly wiped out a positive control to 0, retry with internal/dark floor
    if (!(maxVal > 1e-9) && extUnsCompatible) {
      maxVal = 0;
      const fallbackNegs = new Float64Array(D);
      for (let d = 0; d < D; d++) {
        fallbackNegs[d] = negIdx.length >= 10 ? medianAtIndices(detCols[d], negIdx) : ctrlQ10[d];
      }
      for (let d = 0; d < D; d++) {
        const pMed = medianAtIndices(detCols[d], posIdx);
        const diff = Math.max(0, pMed - fallbackNegs[d]);
        rawSig[d] = diff;
        negVec[d] = fallbackNegs[d];
        if (diff > maxVal) maxVal = diff;
      }
      if (maxVal > 1e-9) {
        modelWarnings.push(
          `Single-stain control "${fName}" was below external unstained on all detectors; recovered signature using control-internal baseline.`,
        );
      }
    }

    if (!(maxVal > 1e-9)) {
      throw new Error(
        `Single-stain spectral control "${fName}" produced an all-zero signature across all ${D} detectors`,
      );
    }

    // Cross-contamination / bimodal spectral purity QC check among positive events (catches reciprocal bead swaps like PE-Fire 640 / PE-Cy5!)
    if (posIdx.length >= 40 && D >= 3) {
      const sampleK = Math.min(1000, posIdx.length);
      const posUnitVecs: Float64Array[] = [];
      const peakCounts = new Int32Array(D);
      const peakSums = Array.from({ length: D }, () => new Float64Array(D));
      const minSigNorm = maxVal * 0.15;
      for (let s = 0; s < sampleK; s++) {
        const e = posIdx[Math.floor((s * posIdx.length) / sampleK)];
        const vec = new Float64Array(D);
        let normSq = 0;
        let ePeakD = 0;
        let ePeakV = -Infinity;
        for (let d = 0; d < D; d++) {
          const v = Math.max(0, detCols[d][e] - negVec[d]);
          vec[d] = v;
          normSq += v * v;
          if (v > ePeakV) {
            ePeakV = v;
            ePeakD = d;
          }
        }
        const norm = Math.sqrt(normSq);
        if (norm >= minSigNorm && norm > 1e-6) {
          for (let d = 0; d < D; d++) vec[d] /= norm;
          posUnitVecs.push(vec);
          peakCounts[ePeakD]++;
          const ps = peakSums[ePeakD];
          for (let d = 0; d < D; d++) ps[d] += vec[d];
        }
      }
      if (posUnitVecs.length >= 30) {
        // Check 1: Peak-detector split (>= 15% of bright positives peaking on two distinct detectors with cos < 0.97)
        let topD1 = 0;
        let topD2 = -1;
        for (let d = 0; d < D; d++) {
          if (peakCounts[d] > peakCounts[topD1]) {
            topD2 = topD1;
            topD1 = d;
          } else if (d !== topD1 && (topD2 < 0 || peakCounts[d] > peakCounts[topD2])) {
            topD2 = d;
          }
        }
        let flaggedContam = false;
        if (
          topD2 >= 0 &&
          peakCounts[topD1] >= 0.15 * posUnitVecs.length &&
          peakCounts[topD2] >= 0.15 * posUnitVecs.length
        ) {
          const cosSplit = cosineSimilarity(peakSums[topD1], peakSums[topD2]);
          if (cosSplit < 0.97) {
            flaggedContam = true;
            modelWarnings.push(
              `Single-stain control "${fName}" appears cross-contaminated or spectrally bimodal among positive events: ${((peakCounts[topD1] / posUnitVecs.length) * 100).toFixed(1)}% peak on "${detectors[topD1]}" vs ${((peakCounts[topD2] / posUnitVecs.length) * 100).toFixed(1)}% on "${detectors[topD2]}" (inter-cluster cosine=${cosSplit.toFixed(4)} < 0.97).`,
            );
          }
        }
        // Check 2: General 2-means cosine split (catches same-peak tandem degradation / contamination)
        if (!flaggedContam) {
          const km2 = runSphericalKMeans(posUnitVecs, D, 2);
          const f0 = km2.counts[0] / posUnitVecs.length;
          const f1 = km2.counts[1] / posUnitVecs.length;
          const cos2 = cosineSimilarity(km2.centroids[0], km2.centroids[1]);
          if (f0 >= 0.12 && f1 >= 0.12 && cos2 < 0.95) {
            modelWarnings.push(
              `Single-stain control "${fName}" contains two distinct positive spectral subpopulations (${(f0 * 100).toFixed(1)}% vs ${(f1 * 100).toFixed(1)}%, inter-cluster cosine=${cos2.toFixed(4)} < 0.95); inspect control purity or tandem dye stability.`,
            );
          }
        }
      }
    }

    for (let d = 0; d < D; d++) {
      signatures[d][f] = rawSig[d] / maxVal;
    }
  }

  // Write AF endmember column(s)
  for (let a = 0; a < afColumns.length; a++) {
    const colIdx = fluorNames.length + a;
    const afVec = afColumns[a];
    for (let d = 0; d < D; d++) {
      signatures[d][colIdx] = afVec[d];
    }
  }

  // Audit multi-date $PnV detector voltage / gain consistency across controls & target sample
  const referenceVoltages = new Array<number>(D);
  let hasAnyReferenceVoltage = false;
  let ctrlMismatchDets = 0;
  let ctrlMinRatio = Infinity;
  let ctrlMaxRatio = -Infinity;
  let sampleMismatchDets = 0;
  let sampleMinRatio = Infinity;
  let sampleMaxRatio = -Infinity;

  const allVoltageRows: Float64Array[] = [...controlVoltages];
  if (unstainedStats) allVoltageRows.push(unstainedStats.voltages);

  for (let d = 0; d < D; d++) {
    const validVs: number[] = [];
    for (let r = 0; r < allVoltageRows.length; r++) {
      const v = allVoltageRows[r][d];
      if (Number.isFinite(v) && v > 0) validVs.push(v);
    }
    if (validVs.length === 0) {
      referenceVoltages[d] = Number.NaN;
      continue;
    }
    validVs.sort((a, b) => a - b);
    const medV = validVs[validVs.length >>> 1];
    referenceVoltages[d] = options.normalizeDetectorGains === true && refSampleVoltages && Number.isFinite(refSampleVoltages[d]) && refSampleVoltages[d] > 0
      ? refSampleVoltages[d]
      : medV;
    hasAnyReferenceVoltage = true;
    const minV = validVs[0];
    const maxV = validVs[validVs.length - 1];
    if (minV > 0 && maxV / minV > 1.01) {
      ctrlMismatchDets++;
      if (minV / maxV < ctrlMinRatio) ctrlMinRatio = minV / maxV;
      if (maxV / minV > ctrlMaxRatio) ctrlMaxRatio = maxV / minV;
    }
    if (refSampleVoltages && Number.isFinite(refSampleVoltages[d]) && refSampleVoltages[d] > 0 && medV > 0) {
      const ratio = refSampleVoltages[d] / medV;
      if (ratio < 0.99 || ratio > 1.01) {
        sampleMismatchDets++;
        if (ratio < sampleMinRatio) sampleMinRatio = ratio;
        if (ratio > sampleMaxRatio) sampleMaxRatio = ratio;
      }
    }
  }
  if (ctrlMismatchDets > 0) {
    modelWarnings.push(
      `Detector voltage ($PnV) mismatch detected across single-stain reference controls on ${ctrlMismatchDets}/${D} detector(s) (ratio range ${ctrlMinRatio.toFixed(3)}x-${ctrlMaxRatio.toFixed(3)}x); controls may have been acquired on different dates/settings.`,
    );
  }
  if (sampleMismatchDets > 0) {
    modelWarnings.push(
      options.normalizeDetectorGains === true
        ? `Detector voltage ($PnV) differed between controls and target sample on ${sampleMismatchDets}/${D} detector(s) (${sampleMinRatio.toFixed(3)}x-${sampleMaxRatio.toFixed(3)}x); linear $PnV gain rescaling was applied.`
        : `Detector voltage ($PnV) mismatch between reference controls and target sample on ${sampleMismatchDets}/${D} detector(s) (sample/control ratio ${sampleMinRatio.toFixed(3)}x-${sampleMaxRatio.toFixed(3)}x); verify acquisition gain consistency or enable normalizeDetectorGains.`,
    );
  }

  const conditionNumber = matrixConditionNumber(signatures);
  const autofluorescenceSignatures =
    afColumns.length > 0 ? afColumns.map((vec) => Array.from(vec)) : undefined;
  const autofluorescenceSignature = autofluorescenceSignatures?.[0];

  return {
    id: options.id ?? 'spectral_unmix_model',
    name: options.name ?? 'Full-Spectrum Unmixing Model',
    detectors: [...detectors],
    endmembers,
    fluorophores: [...fluorNames],
    signatures,
    includeAutofluorescence: afColumns.length > 0,
    ...(autofluorescenceSignature ? { autofluorescenceSignature } : {}),
    ...(autofluorescenceSignatures ? { autofluorescenceSignatures } : {}),
    ...(hasAnyReferenceVoltage ? { referenceVoltages } : {}),
    conditionNumber,
    method: options.method ?? 'ols',
    ...(modelWarnings.length > 0 ? { warnings: modelWarnings } : {}),
  };
}

/** Preallocated flat typed scratch buffers for zero-allocation per-event Lawson-Hanson NNLS. */
export interface NnlsScratch {
  inPassive: Uint8Array;
  passive: Int32Array;
  s: Float64Array;
  aug: Float64Array;
  sSub: Float64Array;
  blocked?: Uint8Array;
}

export function createNnlsScratch(F: number): NnlsScratch {
  return {
    inPassive: new Uint8Array(F),
    passive: new Int32Array(F),
    s: new Float64Array(F),
    aug: new Float64Array(F * (F + 1)),
    sSub: new Float64Array(F),
    blocked: new Uint8Array(F),
  };
}

/**
 * Solve small symmetric linear system G_PP x = c_P in-place using a preallocated flat augmented matrix.
 * Uses partial pivoting with NO artificial pivot regularization (`reg = 1e-10` removed to preserve KKT
 * exactness and active-set integrity); returns `false` when the active submatrix is numerically singular.
 */
function solveSmallLinearSystemFlat(
  G: readonly Float64Array[],
  c: Float64Array,
  passive: Int32Array,
  m: number,
  aug: Float64Array,
  solOut: Float64Array,
): boolean {
  const stride = m + 1;
  let maxDiag = 0;
  for (let i = 0; i < m; i++) {
    const rowOff = i * stride;
    const gi = G[passive[i]];
    for (let j = 0; j < m; j++) {
      const val = gi[passive[j]];
      aug[rowOff + j] = val;
      if (i === j && Number.isFinite(val)) {
        const absD = Math.abs(val);
        if (absD > maxDiag) maxDiag = absD;
      }
    }
    aug[rowOff + m] = c[passive[i]];
  }
  if (!(maxDiag > 0)) return false;
  const pivTol = 1e-15 * maxDiag;

  for (let col = 0; col < m; col++) {
    let piv = col;
    let maxV = Math.abs(aug[col * stride + col]);
    for (let r = col + 1; r < m; r++) {
      const v = Math.abs(aug[r * stride + col]);
      if (v > maxV) {
        maxV = v;
        piv = r;
      }
    }
    if (!Number.isFinite(maxV) || maxV <= pivTol) {
      return false;
    }
    if (piv !== col) {
      const offA = col * stride;
      const offB = piv * stride;
      for (let j = col; j <= m; j++) {
        const tmp = aug[offA + j];
        aug[offA + j] = aug[offB + j];
        aug[offB + j] = tmp;
      }
    }
    const colOff = col * stride;
    const invDiv = 1 / aug[colOff + col];
    for (let j = col; j <= m; j++) aug[colOff + j] *= invDiv;
    for (let r = 0; r < m; r++) {
      if (r === col) continue;
      const rOff = r * stride;
      const f = aug[rOff + col];
      if (f === 0) continue;
      for (let j = col; j <= m; j++) aug[rOff + j] -= f * aug[colOff + j];
    }
  }

  for (let i = 0; i < m; i++) {
    const v = aug[i * stride + m];
    if (!Number.isFinite(v)) return false;
    solOut[i] = v;
  }
  return true;
}

/**
 * Solve exact Lawson-Hanson (1974) active-set Non-Negative Least Squares (NNLS):
 * minimizes ||M x - y||_2^2 subject to x >= 0, given precomputed Gram G = M^T M and c = M^T y.
 * Uses strictly scale-invariant tolerances (handles inputs across 1e-200..1e+200) and returns
 * `true` if KKT optimality converged within `maxIter`, or `false` otherwise.
 */
export function solveNnlsFromGram(
  G: readonly Float64Array[],
  c: Float64Array,
  xOut: Float64Array,
  scratch?: NnlsScratch,
): boolean {
  const F = c.length;
  xOut.fill(0);
  if (F === 0 || G.length < F) return true;

  // Guard non-finite inputs in c or G before active-set iteration
  for (let i = 0; i < F; i++) {
    if (!Number.isFinite(c[i])) return false;
    const gi = G[i];
    if (!gi || gi.length < F) return false;
    for (let j = 0; j < F; j++) {
      if (!Number.isFinite(gi[j])) return false;
    }
  }

  const buf = scratch ?? createNnlsScratch(F);
  const { inPassive, passive, s, aug, sSub } = buf;
  const blocked = buf.blocked && buf.blocked.length >= F ? buf.blocked : new Uint8Array(F);
  inPassive.fill(0);
  blocked.fill(0);

  let maxAbsC = 0;
  let maxDiagG = 0;
  for (let j = 0; j < F; j++) {
    const ac = Math.abs(c[j]);
    if (ac > maxAbsC) maxAbsC = ac;
    const dg = G[j][j];
    if (dg > maxDiagG) maxDiagG = dg;
  }
  if (!(maxAbsC > 0) || !(maxDiagG > 0)) return true;

  const gradTol = 1e-15 * maxAbsC;
  const diagTol = 1e-15 * maxDiagG;
  const maxIter = Math.max(10 * F, 50);
  let converged = false;

  for (let iter = 0; iter < maxIter; iter++) {
    // Compute negative gradient w = c - G * x
    let bestJ = -1;
    let maxW = gradTol;
    for (let j = 0; j < F; j++) {
      if (inPassive[j] || blocked[j]) continue;
      if (!(G[j][j] > diagTol)) continue;
      let gx = 0;
      const gj = G[j];
      for (let k = 0; k < F; k++) gx += gj[k] * xOut[k];
      const wj = c[j] - gx;
      if (Number.isFinite(wj) && wj > maxW) {
        maxW = wj;
        bestJ = j;
      }
    }
    if (bestJ < 0) {
      converged = true;
      break;
    }

    inPassive[bestJ] = 1;

    // Inner loop: move x toward unconstrained solution s on passive set P
    let innerConverged = false;
    for (let inner = 0; inner < maxIter; inner++) {
      let m = 0;
      for (let j = 0; j < F; j++) {
        if (inPassive[j]) passive[m++] = j;
      }
      if (m === 0) {
        innerConverged = true;
        break;
      }

      const solved = solveSmallLinearSystemFlat(G, c, passive, m, aug, sSub);
      if (!solved) {
        inPassive[bestJ] = 0;
        blocked[bestJ] = 1;
        innerConverged = true;
        break;
      }
      s.fill(0);
      let minS = Infinity;
      let allFinite = true;
      for (let idx = 0; idx < m; idx++) {
        const val = sSub[idx];
        if (!Number.isFinite(val)) {
          allFinite = false;
          break;
        }
        s[passive[idx]] = val;
        if (val < minS) minS = val;
      }
      if (!allFinite) {
        inPassive[bestJ] = 0;
        blocked[bestJ] = 1;
        innerConverged = true;
        break;
      }

      if (minS > 0) {
        for (let j = 0; j < F; j++) xOut[j] = s[j];
        blocked.fill(0);
        innerConverged = true;
        break;
      }

      // Interpolate to boundary, tracking exact blocking index to eliminate cancellation stalls
      let alpha = Infinity;
      let blockingIdx = -1;
      for (let idx = 0; idx < m; idx++) {
        const j = passive[idx];
        if (s[j] <= 0) {
          const denom = xOut[j] - s[j];
          if (denom > 0) {
            const ratio = xOut[j] / denom;
            if (ratio < alpha) {
              alpha = ratio;
              blockingIdx = j;
            }
          }
        }
      }
      if (!Number.isFinite(alpha) || alpha <= 0) {
        inPassive[bestJ] = 0;
        blocked[bestJ] = 1;
        innerConverged = true;
        break;
      }

      blocked.fill(0);
      let maxX = 0;
      for (let idx = 0; idx < m; idx++) {
        const j = passive[idx];
        xOut[j] += alpha * (s[j] - xOut[j]);
        if (xOut[j] > maxX) maxX = xOut[j];
      }
      const zeroTol = 1e-14 * maxX;
      if (blockingIdx >= 0) {
        xOut[blockingIdx] = 0;
        inPassive[blockingIdx] = 0;
      }
      for (let idx = 0; idx < m; idx++) {
        const j = passive[idx];
        if (xOut[j] <= zeroTol) {
          xOut[j] = 0;
          inPassive[j] = 0;
        }
      }
    }
    if (!innerConverged) {
      return false;
    }
  }
  return converged;
}

interface NnlsQrScratch {
  inPassive: Uint8Array;
  blocked: Uint8Array;
  passive: Int32Array;
  s: Float64Array;
  sSub: Float64Array;
  res: Float64Array;
  colNorms: Float64Array;
  Rbuf: Float64Array;
  rhsBuf: Float64Array;
  vBuf: Float64Array;
  eqNorms: Float64Array;
  houseV: Float64Array;
  houseBeta: Float64Array;
}

function createNnlsQrScratch(D: number, F: number): NnlsQrScratch {
  return {
    inPassive: new Uint8Array(F),
    blocked: new Uint8Array(F),
    passive: new Int32Array(F),
    s: new Float64Array(F),
    sSub: new Float64Array(F),
    res: new Float64Array(D),
    colNorms: new Float64Array(F),
    Rbuf: new Float64Array(D * F),
    rhsBuf: new Float64Array(D),
    vBuf: new Float64Array(D),
    eqNorms: new Float64Array(F),
    houseV: new Float64Array(D * F),
    houseBeta: new Float64Array(F),
  };
}

/**
 * Solve passive-set least-squares subproblem min ||M_P s_P - y||_2 directly via column-equilibrated
 * Householder QR on M_P (m_rows x m_cols) without forming normal equations M_P^T M_P.
 * Also stores the Householder reflectors in (houseV, houseBeta) so the exact orthogonal residual
 * r = Q [0_m; (Q^T y)_{m:D}] can be reconstructed to O(eps * ||r||) precision!
 */
function solveSubsetQrInPlace(
  Mflat: Float64Array,
  activeDets: Int32Array | null,
  mRows: number,
  F: number,
  passive: Int32Array,
  mCols: number,
  y: Float64Array,
  invMScale: number,
  invYScale: number,
  Rbuf: Float64Array,
  rhsBuf: Float64Array,
  vBuf: Float64Array,
  eqNorms: Float64Array,
  houseV: Float64Array,
  houseBeta: Float64Array,
  solOut: Float64Array,
): boolean {
  for (let j = 0; j < mCols; j++) {
    const f = passive[j];
    let normSq = 0;
    for (let i = 0; i < mRows; i++) {
      const d = activeDets ? activeDets[i] : i;
      const v = Mflat[d * F + f] * invMScale;
      Rbuf[i * mCols + j] = v;
      normSq += v * v;
    }
    const norm = Math.sqrt(normSq);
    if (!(norm > 0) || !Number.isFinite(norm)) return false;
    eqNorms[j] = norm;
    const invN = 1 / norm;
    for (let i = 0; i < mRows; i++) {
      Rbuf[i * mCols + j] *= invN;
    }
  }
  for (let i = 0; i < mRows; i++) {
    const d = activeDets ? activeDets[i] : i;
    rhsBuf[i] = y[d] * invYScale;
  }

  for (let k = 0; k < mCols; k++) {
    let normSq = 0;
    for (let i = k; i < mRows; i++) {
      const val = Rbuf[i * mCols + k];
      normSq += val * val;
    }
    const norm = Math.sqrt(normSq);
    if (!(norm > 0)) return false;
    const x0 = Rbuf[k * mCols + k];
    const alpha = x0 >= 0 ? -norm : norm;
    const v0 = x0 - alpha;
    vBuf[k] = v0;
    const hOff = k * mRows;
    houseV[hOff + k] = v0;
    let vNormSq = v0 * v0;
    for (let i = k + 1; i < mRows; i++) {
      const vi = Rbuf[i * mCols + k];
      vBuf[i] = vi;
      houseV[hOff + i] = vi;
      vNormSq += vi * vi;
    }
    if (!(vNormSq > 0)) {
      houseBeta[k] = 0;
      continue;
    }
    const beta = 2 / vNormSq;
    houseBeta[k] = beta;
    Rbuf[k * mCols + k] = alpha;
    for (let i = k + 1; i < mRows; i++) Rbuf[i * mCols + k] = 0;
    for (let j = k + 1; j < mCols; j++) {
      let dot = 0;
      for (let i = k; i < mRows; i++) dot += vBuf[i] * Rbuf[i * mCols + j];
      const scale = beta * dot;
      for (let i = k; i < mRows; i++) Rbuf[i * mCols + j] -= scale * vBuf[i];
    }
    let rhsDot = 0;
    for (let i = k; i < mRows; i++) rhsDot += vBuf[i] * rhsBuf[i];
    const rhsScale = beta * rhsDot;
    for (let i = k; i < mRows; i++) rhsBuf[i] -= rhsScale * vBuf[i];
  }

  let maxDiag = 0;
  let minDiag = Infinity;
  for (let k = 0; k < mCols; k++) {
    const ad = Math.abs(Rbuf[k * mCols + k]);
    if (!Number.isFinite(ad)) return false;
    if (ad > maxDiag) maxDiag = ad;
    if (ad < minDiag) minDiag = ad;
  }
  if (!(maxDiag > 0) || minDiag <= 1e-14 * maxDiag) return false;

  for (let i = mCols - 1; i >= 0; i--) {
    let sum = rhsBuf[i];
    const rOff = i * mCols;
    for (let j = i + 1; j < mCols; j++) {
      sum -= Rbuf[rOff + j] * solOut[j];
    }
    const val = sum / Rbuf[rOff + i];
    if (!Number.isFinite(val)) return false;
    solOut[i] = val;
  }
  for (let j = 0; j < mCols; j++) {
    solOut[j] /= eqNorms[j];
    if (!Number.isFinite(solOut[j])) return false;
  }
  return true;
}

/**
 * Exact QR-based Lawson-Hanson (1974) NNLS solver directly on tall matrix M (mRows x F) and y:
 * avoids squaring condition number via M^T M, reconstructs exact Householder orthogonal residual
 * r = Q [0_m; (Q^T y)_{m:D}] for full Float64 precision up to kappa_2(M) >= 1e8, uses scale-invariant
 * tolerances across 1e-200..1e+200, and returns `converged: boolean`.
 */
function solveNnlsQr(
  Mflat: Float64Array,
  activeDets: Int32Array | null,
  mRows: number,
  F: number,
  y: Float64Array,
  xOut: Float64Array,
  scratch: NnlsQrScratch,
): boolean {
  xOut.fill(0);
  if (F === 0 || mRows === 0) return true;

  let maxAbsY = 0;
  for (let i = 0; i < mRows; i++) {
    const d = activeDets ? activeDets[i] : i;
    const yd = y[d];
    if (!Number.isFinite(yd)) return false;
    const ay = Math.abs(yd);
    if (ay > maxAbsY) maxAbsY = ay;
  }
  if (!(maxAbsY > 0)) return true;

  let maxAbsM = 0;
  for (let i = 0; i < mRows; i++) {
    const d = activeDets ? activeDets[i] : i;
    const mOff = d * F;
    for (let f = 0; f < F; f++) {
      const av = Math.abs(Mflat[mOff + f]);
      if (av > maxAbsM) maxAbsM = av;
    }
  }
  if (!(maxAbsM > 0) || !Number.isFinite(maxAbsM)) return false;

  const invMScale = 1 / maxAbsM;
  const invYScale = 1 / maxAbsY;
  const {
    inPassive,
    blocked,
    passive,
    s,
    sSub,
    res,
    colNorms,
    Rbuf,
    rhsBuf,
    vBuf,
    eqNorms,
    houseV,
    houseBeta,
  } = scratch;
  inPassive.fill(0);
  blocked.fill(0);

  for (let f = 0; f < F; f++) {
    let nSq = 0;
    for (let i = 0; i < mRows; i++) {
      const d = activeDets ? activeDets[i] : i;
      const v = Mflat[d * F + f] * invMScale;
      nSq += v * v;
    }
    colNorms[f] = Math.sqrt(nSq);
  }

  const maxIter = Math.max(10 * F, 50);
  let converged = false;
  let hasQrResidual = false;
  let lastQrCols = 0;

  for (let iter = 0; iter < maxIter; iter++) {
    // Reconstruct orthogonal residual r = Q [0_m; (Q^T y)_{m:D}] when available (eliminates O(eps*||y||)
    // cancellation along span(M_P) so collinear twins up to kappa_2(M) = 1e8 stay exact!), else direct y - M x.
    let resNormSq = 0;
    if (hasQrResidual && lastQrCols > 0) {
      for (let i = 0; i < lastQrCols; i++) res[i] = 0;
      for (let i = lastQrCols; i < mRows; i++) res[i] = rhsBuf[i];
      for (let k = lastQrCols - 1; k >= 0; k--) {
        const beta = houseBeta[k];
        if (!(beta > 0)) continue;
        const hOff = k * mRows;
        let dot = 0;
        for (let i = k; i < mRows; i++) dot += houseV[hOff + i] * res[i];
        const sc = beta * dot;
        for (let i = k; i < mRows; i++) res[i] -= sc * houseV[hOff + i];
      }
      for (let i = 0; i < mRows; i++) resNormSq += res[i] * res[i];
    } else {
      for (let i = 0; i < mRows; i++) {
        const d = activeDets ? activeDets[i] : i;
        const mOff = d * F;
        let pred = 0;
        for (let f = 0; f < F; f++) {
          if (xOut[f] !== 0) pred += (Mflat[mOff + f] * invMScale) * xOut[f];
        }
        const ri = y[d] * invYScale - pred;
        res[i] = ri;
        resNormSq += ri * ri;
      }
    }
    const resNorm = Math.sqrt(resNormSq);
    if (!(resNorm > 0)) {
      converged = true;
      break;
    }

    // Compute exact dual gradient w_j = M_j^T r for j not in passive set
    let bestJ = -1;
    let bestScore = 0;
    for (let j = 0; j < F; j++) {
      if (inPassive[j] || blocked[j]) continue;
      const cn = colNorms[j];
      if (!(cn > 1e-15)) continue;
      let wj = 0;
      for (let i = 0; i < mRows; i++) {
        const d = activeDets ? activeDets[i] : i;
        wj += (Mflat[d * F + j] * invMScale) * res[i];
      }
      const tolJ = 1e-14 * cn * resNorm;
      if (Number.isFinite(wj) && wj > tolJ && wj > bestScore) {
        bestScore = wj;
        bestJ = j;
      }
    }
    if (bestJ < 0) {
      converged = true;
      break;
    }

    inPassive[bestJ] = 1;
    hasQrResidual = false;

    let innerConverged = false;
    for (let inner = 0; inner < maxIter; inner++) {
      let mCols = 0;
      for (let j = 0; j < F; j++) {
        if (inPassive[j]) passive[mCols++] = j;
      }
      if (mCols === 0) {
        innerConverged = true;
        break;
      }

      const solved = solveSubsetQrInPlace(
        Mflat,
        activeDets,
        mRows,
        F,
        passive,
        mCols,
        y,
        invMScale,
        invYScale,
        Rbuf,
        rhsBuf,
        vBuf,
        eqNorms,
        houseV,
        houseBeta,
        sSub,
      );
      if (!solved) {
        inPassive[bestJ] = 0;
        blocked[bestJ] = 1;
        innerConverged = true;
        break;
      }

      s.fill(0);
      let minS = Infinity;
      let allFinite = true;
      for (let idx = 0; idx < mCols; idx++) {
        const val = sSub[idx];
        if (!Number.isFinite(val)) {
          allFinite = false;
          break;
        }
        s[passive[idx]] = val;
        if (val < minS) minS = val;
      }
      if (!allFinite) {
        inPassive[bestJ] = 0;
        blocked[bestJ] = 1;
        innerConverged = true;
        break;
      }

      if (minS > 0) {
        for (let j = 0; j < F; j++) xOut[j] = s[j];
        blocked.fill(0);
        hasQrResidual = true;
        lastQrCols = mCols;
        innerConverged = true;
        break;
      }

      let alpha = Infinity;
      let blockingIdx = -1;
      for (let idx = 0; idx < mCols; idx++) {
        const j = passive[idx];
        if (s[j] <= 0) {
          const denom = xOut[j] - s[j];
          if (denom > 0) {
            const ratio = xOut[j] / denom;
            if (ratio < alpha) {
              alpha = ratio;
              blockingIdx = j;
            }
          }
        }
      }
      if (!Number.isFinite(alpha) || alpha <= 0) {
        inPassive[bestJ] = 0;
        blocked[bestJ] = 1;
        innerConverged = true;
        break;
      }

      blocked.fill(0);
      let maxX = 0;
      for (let idx = 0; idx < mCols; idx++) {
        const j = passive[idx];
        xOut[j] += alpha * (s[j] - xOut[j]);
        if (xOut[j] > maxX) maxX = xOut[j];
      }
      const zeroTol = 1e-14 * maxX;
      if (blockingIdx >= 0) {
        xOut[blockingIdx] = 0;
        inPassive[blockingIdx] = 0;
      }
      for (let idx = 0; idx < mCols; idx++) {
        const j = passive[idx];
        if (xOut[j] <= zeroTol) {
          xOut[j] = 0;
          inPassive[j] = 0;
        }
      }
    }
    if (!innerConverged) {
      converged = false;
      break;
    }
  }

  // Restore original units: x = x_scaled * (maxAbsY / maxAbsM)
  const scaleFactor = maxAbsY * invMScale;
  for (let f = 0; f < F; f++) {
    xOut[f] *= scaleFactor;
  }
  return converged;
}

export interface SpectralUnmixResult {
  dataset: FcsDataset;
  method: 'ols' | 'wls' | 'nnls';
  /** Per-event RMS spectral unmixing residual */
  rmsResiduals: Float32Array;
  meanRmsResidual: number;
  /** 2-norm condition number of the full D x F signature matrix */
  conditionNumber: number;
  /** Count of events with partial detector dropouts that rendered endmembers unobservable or ill-conditioned */
  unobservableEventCount: number;
  /** Metrology & numerical conditioning warnings */
  warnings: string[];
}

interface ReducedDetectorPlan {
  valid: boolean;
  activeDets: Int32Array;
  MredFlat: Float64Array;
  Pred: Float64Array;
  Gred: Float64Array[];
  conditionNumber: number;
}

const MAX_REDUCED_PATTERN_CACHE = 4096;

/**
 * Solve weighted least squares min ||W^{1/2}(M x - y)||_2 via column-equilibrated,
 * column-pivoted Householder QR (Businger-Golub) in-place with zero heap allocations.
 */
function solveWeightedQrInPlace(
  Mflat: Float64Array,
  activeDets: Int32Array | null,
  m: number,
  F: number,
  y: Float64Array,
  sqrtW: Float64Array,
  Rbuf: Float64Array,
  rhsBuf: Float64Array,
  vBuf: Float64Array,
  colNorms: Float64Array,
  perm: Int32Array,
  zBuf: Float64Array,
  xOut: Float64Array,
): boolean {
  // Build A = W^{1/2} M and column-equilibrate so every column has unit 2-norm
  for (let f = 0; f < F; f++) {
    perm[f] = f;
    let normSq = 0;
    for (let i = 0; i < m; i++) {
      const d = activeDets ? activeDets[i] : i;
      const v = sqrtW[d] * Mflat[d * F + f];
      Rbuf[i * F + f] = v;
      normSq += v * v;
    }
    const norm = Math.sqrt(normSq);
    if (!(norm > 0) || !Number.isFinite(norm)) return false;
    colNorms[f] = norm;
    const invNorm = 1 / norm;
    for (let i = 0; i < m; i++) {
      Rbuf[i * F + f] *= invNorm;
    }
  }
  for (let i = 0; i < m; i++) {
    const d = activeDets ? activeDets[i] : i;
    rhsBuf[i] = sqrtW[d] * y[d];
  }

  // Column-pivoted Householder QR
  for (let k = 0; k < F; k++) {
    // Select pivot column with maximum remaining column norm
    let bestP = k;
    let bestNormSq = -1;
    for (let j = k; j < F; j++) {
      let nSq = 0;
      for (let i = k; i < m; i++) {
        const val = Rbuf[i * F + j];
        nSq += val * val;
      }
      if (nSq > bestNormSq) {
        bestNormSq = nSq;
        bestP = j;
      }
    }
    if (!(bestNormSq > 0) || !Number.isFinite(bestNormSq)) return false;

    if (bestP !== k) {
      for (let i = 0; i < m; i++) {
        const idxA = i * F + k;
        const idxB = i * F + bestP;
        const tmp = Rbuf[idxA];
        Rbuf[idxA] = Rbuf[idxB];
        Rbuf[idxB] = tmp;
      }
      const pTmp = perm[k];
      perm[k] = perm[bestP];
      perm[bestP] = pTmp;
    }

    const norm = Math.sqrt(bestNormSq);
    const x0 = Rbuf[k * F + k];
    const alpha = x0 >= 0 ? -norm : norm;
    const v0 = x0 - alpha;
    vBuf[k] = v0;
    let vNormSq = v0 * v0;
    for (let i = k + 1; i < m; i++) {
      const vi = Rbuf[i * F + k];
      vBuf[i] = vi;
      vNormSq += vi * vi;
    }
    if (!(vNormSq > 0)) continue;
    const beta = 2 / vNormSq;

    Rbuf[k * F + k] = alpha;
    for (let i = k + 1; i < m; i++) Rbuf[i * F + k] = 0;
    for (let j = k + 1; j < F; j++) {
      let dot = 0;
      for (let i = k; i < m; i++) dot += vBuf[i] * Rbuf[i * F + j];
      const scale = beta * dot;
      for (let i = k; i < m; i++) Rbuf[i * F + j] -= scale * vBuf[i];
    }
    let rhsDot = 0;
    for (let i = k; i < m; i++) rhsDot += vBuf[i] * rhsBuf[i];
    const rhsScale = beta * rhsDot;
    for (let i = k; i < m; i++) rhsBuf[i] -= rhsScale * vBuf[i];
  }

  // With column pivoting, |R[0,0]| >= |R[1,1]| >= ... >= |R[F-1,F-1]|
  const maxDiag = Math.abs(Rbuf[0]);
  let minDiag = Infinity;
  for (let k = 0; k < F; k++) {
    const ad = Math.abs(Rbuf[k * F + k]);
    if (!Number.isFinite(ad)) return false;
    if (ad < minDiag) minDiag = ad;
  }
  if (!(maxDiag > 0) || minDiag <= 1e-13 * maxDiag) {
    return false;
  }

  for (let i = F - 1; i >= 0; i--) {
    let sum = rhsBuf[i];
    const rRow = i * F;
    for (let j = i + 1; j < F; j++) {
      sum -= Rbuf[rRow + j] * zBuf[j];
    }
    const sol = sum / Rbuf[rRow + i];
    if (!Number.isFinite(sol)) return false;
    zBuf[i] = sol;
  }
  for (let k = 0; k < F; k++) {
    const origF = perm[k];
    const val = zBuf[k] / colNorms[origF];
    if (!Number.isFinite(val)) return false;
    xOut[origF] = val;
  }
  return true;
}

function buildReducedDetectorPlan(
  Mflat: Float64Array,
  F: number,
  activeDets: Int32Array,
  maxCond: number,
): ReducedDetectorPlan {
  const m = activeDets.length;
  const empty = (): ReducedDetectorPlan => ({
    valid: false,
    activeDets,
    MredFlat: new Float64Array(0),
    Pred: new Float64Array(0),
    Gred: [],
    conditionNumber: Infinity,
  });
  if (m < F) return empty();

  const MredFlat = new Float64Array(m * F);
  const MredRows: number[][] = new Array(m);
  for (let i = 0; i < m; i++) {
    const d = activeDets[i];
    const srcOff = d * F;
    const dstOff = i * F;
    const row = new Array<number>(F);
    for (let f = 0; f < F; f++) {
      const v = Mflat[srcOff + f];
      MredFlat[dstOff + f] = v;
      row[f] = v;
    }
    MredRows[i] = row;
  }

  let redScale = 0;
  for (let f = 0; f < F; f++) {
    let colMax = 0;
    for (let i = 0; i < m; i++) {
      const av = Math.abs(MredFlat[i * F + f]);
      if (av > colMax) colMax = av;
    }
    if (!(colMax > 0)) return empty();
    if (colMax > redScale) redScale = colMax;
  }

  const cond = matrixConditionNumber(MredRows);
  if (!Number.isFinite(cond) || cond > maxCond) {
    return empty();
  }

  let Pred: Float64Array;
  try {
    Pred = computeQrPseudoinverse(MredFlat, m, F);
  } catch {
    return empty();
  }

  // Scale-normalize reduced MredFlat so Gram Gred = Mscaled^T Mscaled never overflows on extreme scales
  const invRedScale = 1 / redScale;
  const Gred: Float64Array[] = Array.from({ length: F }, () => new Float64Array(F));
  for (let i = 0; i < F; i++) {
    for (let j = i; j < F; j++) {
      let s = 0;
      for (let r = 0; r < m; r++) {
        s += (MredFlat[r * F + i] * invRedScale) * (MredFlat[r * F + j] * invRedScale);
      }
      Gred[i][j] = s;
      Gred[j][i] = s;
    }
  }

  return {
    valid: true,
    activeDets,
    MredFlat,
    Pred,
    Gred,
    conditionNumber: cond,
  };
}

/**
 * Compute full-precision pseudoinverse P = R^{-1} Q^T (F x D) of tall matrix M (D x F, D >= F)
 * via scale-normalized Householder QR decomposition without forming normal equations M^T M.
 */
function computeQrPseudoinverse(Mflat: Float64Array, D: number, F: number): Float64Array {
  let maxAbs = 0;
  for (let i = 0; i < Mflat.length; i++) {
    const av = Math.abs(Mflat[i]);
    if (av > maxAbs) maxAbs = av;
  }
  if (!(maxAbs > 0) || !Number.isFinite(maxAbs)) {
    throw new Error('Spectral signature matrix is singular (rank 0)');
  }
  const invScale = 1 / maxAbs;
  const R = new Float64Array(Mflat.length); // D x F, scaled to maxAbs === 1
  for (let i = 0; i < Mflat.length; i++) {
    R[i] = Mflat[i] * invScale;
  }
  // Apply Householder reflections simultaneously to R and to Q^T (initialized to I_D)
  const Qt = new Float64Array(D * D);
  for (let d = 0; d < D; d++) Qt[d * D + d] = 1;
  const v = new Float64Array(D);

  for (let k = 0; k < F; k++) {
    let normSq = 0;
    for (let i = k; i < D; i++) {
      const val = R[i * F + k];
      normSq += val * val;
    }
    const norm = Math.sqrt(normSq);
    if (!(norm > 0)) continue;
    const x0 = R[k * F + k];
    const alpha = x0 >= 0 ? -norm : norm;
    const v0 = x0 - alpha;
    v[k] = v0;
    let vNormSq = v0 * v0;
    for (let i = k + 1; i < D; i++) {
      const vi = R[i * F + k];
      v[i] = vi;
      vNormSq += vi * vi;
    }
    if (!(vNormSq > 0)) continue;
    const beta = 2 / vNormSq;

    // Apply H = I - beta v v^T to remaining columns of R
    R[k * F + k] = alpha;
    for (let i = k + 1; i < D; i++) R[i * F + k] = 0;
    for (let j = k + 1; j < F; j++) {
      let dot = 0;
      for (let i = k; i < D; i++) dot += v[i] * R[i * F + j];
      const scale = beta * dot;
      for (let i = k; i < D; i++) R[i * F + j] -= scale * v[i];
    }
    // Apply H to Qt (rows k..D-1)
    for (let j = 0; j < D; j++) {
      let dot = 0;
      for (let i = k; i < D; i++) dot += v[i] * Qt[i * D + j];
      const scale = beta * dot;
      for (let i = k; i < D; i++) Qt[i * D + j] -= scale * v[i];
    }
  }

  let maxDiag = 0;
  for (let k = 0; k < F; k++) {
    const ad = Math.abs(R[k * F + k]);
    if (ad > maxDiag) maxDiag = ad;
  }
  if (!(maxDiag > 0)) {
    throw new Error('Spectral signature matrix is singular (rank 0)');
  }
  const tol = 1e-12 * maxDiag;
  for (let k = 0; k < F; k++) {
    const rk = R[k * F + k];
    if (!Number.isFinite(rk) || Math.abs(rk) < tol) {
      throw new Error(`Spectral signature matrix is singular or rank-deficient at column ${k}`);
    }
  }

  // Back-substitute R (F x F upper triangular) * P_scaled (F x D) = Qt[0..F-1, :], then rescale by 1/maxAbs
  const P = new Float64Array(F * D);
  for (let col = 0; col < D; col++) {
    for (let i = F - 1; i >= 0; i--) {
      let sum = Qt[i * D + col];
      for (let j = i + 1; j < F; j++) {
        sum -= R[i * F + j] * P[j * D + col];
      }
      P[i * D + col] = sum / R[i * F + i];
    }
  }
  for (let i = 0; i < P.length; i++) {
    P[i] *= invScale;
  }
  return P;
}

const AUTOFLUORESCENCE_WORD_RE =
  /(?:^|[\s_\-,/(\[])(?:autofluorescence|auto[-_\s]?fluor(?:escence)?|autofl|unstained)(?:$|[\s_\-,/)*\]])/i;

/**
 * Identify autofluorescence / unstained endmember labels (including multi-AF descriptors such as
 * `"Autofluorescence, Cells"`, `"AF - Lymphocytes"`, `"Lymphocyte AF"`, `"AF*-A (SW-unmix)"`,
 * `"Comp-AF-A"`, `"Unmixed-AF1"`, `"AutoFl"`) while avoiding false positives on Alexa Fluor dyes
 * (`AF488`, `AF594`, `AF647`, `AF700`, `AF750`) and gene/protein markers (`AF4`, `AF6-A`, `AF9`, `AF10`).
 */
export function isAutofluorescenceName(name: string): boolean {
  const cleaned = name
    .trim()
    .replace(/\s*\(SW-unmix\)\s*$/i, '')
    .replace(/^(?:FJComp-|Comp[-_]|Unmixed[-_])/i, '')
    .replace(/\*?-[AHW]$/i, '')
    .replace(/\*+$/, '')
    .trim();
  if (!cleaned) return false;
  if (AUTOFLUORESCENCE_WORD_RE.test(cleaned)) return true;
  // Exact "AF", numbered multi-AF ("AF1".."AF3", "AF-1".."AF_3"), or qualified "AF - Lymphocytes" / "AF_Myeloid" / "AF (Lymphocytes)"
  if (/^af$/i.test(cleaned)) return true;
  if (/^af(?:[\s_-]?[1-3])$/i.test(cleaned)) return true;
  if (/^af(?:\s*[-_]\s*[a-z(].*|\s*\([^)]*\))$/i.test(cleaned)) return true;
  // Trailing standalone AF token (e.g. "Lymphocyte AF", "Myeloid AF", "Tissue AF")
  if (/(?:^|[\s_\-,/(])af(?:[\s_-]?[1-3])?$/i.test(cleaned)) return true;
  return false;
}

/**
 * Convert an already-inverted rectangular unmixing matrix `W` of shape `[endmembers][detectors]`
 * (`x = W * y`, e.g. ISAC Gating-ML 2.0 `matrix-inverted-already="true"`) into its forward
 * right-pseudoinverse mixing signature matrix `M = W^+` of shape `[detectors][endmembers]`
 * so that `M^+ = W` and `unmixSpectral` applies `W * y` without double-inverting.
 */
export function invertRectangularUnmixingMatrix(
  unmixingMatrix: readonly (readonly number[])[],
): number[][] {
  const F = unmixingMatrix.length;
  if (F === 0) {
    throw new Error('Cannot invert empty rectangular unmixing matrix');
  }
  const D = unmixingMatrix[0]?.length ?? 0;
  if (D === 0 || unmixingMatrix.some((row) => !row || row.length !== D)) {
    throw new Error('Rectangular unmixing matrix has inconsistent row lengths');
  }
  if (F > D) {
    throw new Error(
      `Rectangular unmixing matrix is underdetermined: ${F} endmembers exceed ${D} detectors`,
    );
  }
  // A = W^T has shape D x F. Its left pseudoinverse Q = A^+ has shape F x D,
  // and M = Q^T = (W^T)^{+T} = W^+ has shape D x F with M^+ = W.
  const Aflat = new Float64Array(D * F);
  for (let f = 0; f < F; f++) {
    for (let d = 0; d < D; d++) {
      const v = unmixingMatrix[f][d];
      if (!Number.isFinite(v)) {
        throw new Error(`Non-finite entry in pre-inverted unmixing matrix at [${f}, ${d}]`);
      }
      Aflat[d * F + f] = v;
    }
  }
  const Q = computeQrPseudoinverse(Aflat, D, F); // shape F x D
  return Array.from({ length: D }, (_, d) =>
    Array.from({ length: F }, (_, f) => Q[f * D + d]),
  );
}

/**
 * Detect substantial negative entries in a putative forward emission signature matrix `M`
 * (`> 20%` negative entries or `min < -0.15`), which strongly indicates a pre-inverted
 * unmixing weight matrix `W = M^+` passed where forward emission spectra were expected.
 */
export function checkSpectralSignaturePolarityWarning(
  signatures: readonly (readonly number[])[],
): string | undefined {
  let total = 0;
  let negCount = 0;
  let minVal = Infinity;
  let maxAbs = 0;
  for (let d = 0; d < signatures.length; d++) {
    const row = signatures[d];
    for (let f = 0; f < row.length; f++) {
      const v = row[f];
      if (!Number.isFinite(v)) continue;
      total++;
      if (v < 0) negCount++;
      if (v < minVal) minVal = v;
      const av = Math.abs(v);
      if (av > maxAbs) maxAbs = av;
    }
  }
  if (total === 0 || negCount === 0) return undefined;
  const negFrac = negCount / total;
  const relMin = maxAbs > 0 ? minVal / maxAbs : minVal;
  if (negFrac > 0.2 || minVal < -0.15 || relMin < -0.15) {
    return `Spectral signature matrix contains ${negCount}/${total} (${(negFrac * 100).toFixed(1)}%) negative entries (min=${minVal.toFixed(4)}), suggesting a pre-inverted unmixing matrix rather than forward emission signatures; verify matrix orientation or set matrix-inverted-already="true" to avoid double-inversion.`;
  }
  return undefined;
}

/**
 * Build a validated `SpectralUnmixingModel` from a rectangular detector x endmember
 * signature matrix (shape `[detectors.length][endmembers.length]`), automatically
 * identifying any Autofluorescence/AF/Unstained endmember and computing the exact
 * 2-norm SVD condition number.
 */
export function buildSpectralUnmixingModel(options: {
  id: string;
  name: string;
  detectors: readonly string[];
  endmembers: readonly string[];
  /** Signature matrix M of shape [detectors.length][endmembers.length] */
  signatures: readonly (readonly number[])[];
  method?: 'ols' | 'wls' | 'nnls';
}): SpectralUnmixingModel {
  const detectors = options.detectors.map((d) => d.trim());
  const endmembers = options.endmembers.map((e) => e.trim());
  const D = detectors.length;
  const F = endmembers.length;
  if (D === 0) {
    throw new Error('Spectral unmixing model requires at least one detector');
  }
  if (F === 0) {
    throw new Error('Spectral unmixing model requires at least one endmember');
  }
  if (F > D) {
    throw new Error(
      `Spectral unmixing model is underdetermined: ${F} endmembers exceed ${D} detectors`,
    );
  }
  const seenDetectors = new Set<string>();
  for (const det of detectors) {
    if (!det) {
      throw new Error('Spectral unmixing model contains an empty detector name');
    }
    if (seenDetectors.has(det)) {
      throw new Error(`Spectral unmixing model contains duplicate detector name "${det}"`);
    }
    seenDetectors.add(det);
  }
  const seenEndmembers = new Set<string>();
  for (const em of endmembers) {
    if (!em) {
      throw new Error('Spectral unmixing model contains an empty endmember name');
    }
    if (seenEndmembers.has(em)) {
      throw new Error(`Spectral unmixing model contains duplicate endmember name "${em}"`);
    }
    seenEndmembers.add(em);
  }
  if (options.signatures.length !== D || options.signatures.some((row) => !row || row.length !== F)) {
    throw new Error(
      `Spectral signature matrix shape mismatch: expected ${D}x${F} (detectors x endmembers)`,
    );
  }

  const signatures: number[][] = options.signatures.map((row, d) =>
    row.map((v, f) => {
      if (!Number.isFinite(v)) {
        throw new Error(`Non-finite spectral signature value at detector ${d}, endmember ${f}`);
      }
      return v;
    }),
  );

  for (let f = 0; f < F; f++) {
    let colMax = 0;
    for (let d = 0; d < D; d++) {
      const av = Math.abs(signatures[d][f]);
      if (av > colMax) colMax = av;
    }
    if (!(colMax > 0)) {
      throw new Error(
        `Spectral signature matrix is singular: endmember "${endmembers[f]}" (column ${f}) is all zeros`,
      );
    }
  }

  const afIndices: number[] = [];
  const fluorophores: string[] = [];
  for (let f = 0; f < F; f++) {
    if (isAutofluorescenceName(endmembers[f])) {
      afIndices.push(f);
    } else {
      fluorophores.push(endmembers[f]);
    }
  }
  const includeAutofluorescence = afIndices.length > 0;
  const autofluorescenceSignatures = includeAutofluorescence
    ? afIndices.map((idx) => signatures.map((row) => row[idx]))
    : undefined;
  const autofluorescenceSignature = autofluorescenceSignatures?.[0];

  const modelWarnings: string[] = [];
  const polarityWarning = checkSpectralSignaturePolarityWarning(signatures);
  if (polarityWarning) {
    modelWarnings.push(polarityWarning);
  }

  // Preserve exact Infinity on rank-deficient matrices rather than clamping to a fake finite 1e15
  const conditionNumber = matrixConditionNumber(signatures);

  return {
    id: options.id,
    name: options.name,
    detectors,
    endmembers,
    fluorophores,
    signatures,
    includeAutofluorescence,
    ...(autofluorescenceSignature ? { autofluorescenceSignature } : {}),
    ...(autofluorescenceSignatures ? { autofluorescenceSignatures } : {}),
    conditionNumber,
    method: options.method ?? 'ols',
    ...(modelWarnings.length > 0 ? { warnings: modelWarnings } : {}),
  };
}

/**
 * Unmix a full-spectrum FcsDataset using QR-based OLS,
 * scale-invariant 2-step IRLS Poisson-Gaussian WLS (per-detector noise variance & gain),
 * or QR-based Lawson-Hanson active-set NNLS (min_{x >= 0} ||M x - y||_2).
 */
export function unmixSpectral(
  dataset: FcsDataset,
  model: SpectralUnmixingModel,
  method: 'ols' | 'wls' | 'nnls' = model.method ?? 'ols',
  options?: {
    detectorNoiseVariance?: readonly number[];
    detectorGains?: readonly number[];
    maxConditionNumber?: number;
    /** When true and model.referenceVoltages + dataset $PnV are finite, linearly scale signatures by V_sample / V_ctrl */
    normalizeDetectorGains?: boolean;
  },
): SpectralUnmixResult {
  const { detectors, endmembers, signatures } = model;
  const D = detectors.length;
  const F = endmembers.length;
  const n = dataset.eventCount;

  if (D === 0) {
    throw new Error('unmixSpectral requires at least one detector channel');
  }
  if (F === 0) {
    throw new Error('unmixSpectral requires at least one endmember in the spectral model');
  }
  if (new Set(detectors).size !== D) {
    throw new Error('Spectral model contains duplicate detector names');
  }
  if (new Set(endmembers).size !== F) {
    throw new Error('Spectral model contains duplicate endmember names');
  }
  if (F > D) {
    throw new Error(
      `Spectral unmixing model is underdetermined: ${F} endmembers exceed ${D} detectors`,
    );
  }
  if (signatures.length !== D || signatures.some((row) => !row || row.length !== F)) {
    throw new Error(
      `Spectral signature matrix dimensions do not match ${D} detectors x ${F} endmembers`,
    );
  }

  const detIdxSet = new Set<number>();
  const detChannelIndices = detectors.map((det) => {
    const idx = getChannelIdx(dataset, det);
    detIdxSet.add(idx);
    return idx;
  });
  if (detIdxSet.size !== D) {
    throw new Error('Spectral model detectors map to duplicate dataset columns');
  }
  const detCols = detChannelIndices.map((idx) => dataset.columns[idx]);

  const warnings: string[] = [];

  // Audit target sample $PnV detector voltages against model.referenceVoltages (and optionally apply linear scaling)
  const voltageScales = new Float64Array(D).fill(1);
  if (model.referenceVoltages && model.referenceVoltages.length === D) {
    let mismatchDets = 0;
    let minRatio = Infinity;
    let maxRatio = -Infinity;
    for (let d = 0; d < D; d++) {
      const refV = model.referenceVoltages[d];
      const sampV = getDetectorVoltage(dataset, detChannelIndices[d]);
      if (Number.isFinite(refV) && refV > 0 && Number.isFinite(sampV) && sampV > 0) {
        const ratio = sampV / refV;
        if (ratio < 0.99 || ratio > 1.01) {
          mismatchDets++;
          if (ratio < minRatio) minRatio = ratio;
          if (ratio > maxRatio) maxRatio = ratio;
        }
        if (options?.normalizeDetectorGains === true) {
          voltageScales[d] = ratio;
        }
      }
    }
    if (mismatchDets > 0) {
      warnings.push(
        options?.normalizeDetectorGains === true
          ? `Target sample detector voltages ($PnV) differed from reference controls on ${mismatchDets}/${D} detector(s) (${minRatio.toFixed(3)}x-${maxRatio.toFixed(3)}x); applied linear $PnV gain rescaling.`
          : `Target sample detector voltages ($PnV) differ from reference controls on ${mismatchDets}/${D} detector(s) (ratio ${minRatio.toFixed(3)}x-${maxRatio.toFixed(3)}x); verify gain consistency or enable normalizeDetectorGains.`,
      );
    }
  }

  // Flat signature matrix Mflat[d * F + f] for cache-friendly inner loops
  const Mflat = new Float64Array(D * F);
  const effectiveSignatures: number[][] = Array.from({ length: D }, () => new Array<number>(F));
  for (let d = 0; d < D; d++) {
    const row = signatures[d];
    const off = d * F;
    const vs = voltageScales[d];
    for (let f = 0; f < F; f++) {
      const val = row[f];
      if (!Number.isFinite(val)) {
        throw new Error(`Spectral signature matrix contains non-finite value at [${d}, ${f}]`);
      }
      const scaled = val * vs;
      Mflat[off + f] = scaled;
      effectiveSignatures[d][f] = scaled;
    }
  }
  if (options?.normalizeDetectorGains === true) {
    // Re-normalize columns to max 1 after voltage rescaling so endmember units match peak detector intensity
    for (let f = 0; f < F; f++) {
      let colMax = 0;
      for (let d = 0; d < D; d++) {
        const av = Math.abs(Mflat[d * F + f]);
        if (av > colMax) colMax = av;
      }
      if (colMax > 0) {
        const inv = 1 / colMax;
        for (let d = 0; d < D; d++) {
          Mflat[d * F + f] *= inv;
          effectiveSignatures[d][f] *= inv;
        }
      }
    }
  }

  const maxConditionNumber =
    options?.maxConditionNumber !== undefined
      ? options.maxConditionNumber
      : SPECTRAL_SIGNATURE_MAX_CONDITION_NUMBER;
  if (!Number.isFinite(maxConditionNumber) || maxConditionNumber < 1) {
    throw new Error(
      `Invalid maxConditionNumber option (${String(options?.maxConditionNumber)}); expected finite number >= 1`,
    );
  }

  // Upfront rank & 2-norm condition-number validation across ALL 3 methods (ols, wls, nnls)
  let sigMaxAbs = 0;
  for (let f = 0; f < F; f++) {
    let colMax = 0;
    for (let d = 0; d < D; d++) {
      const av = Math.abs(Mflat[d * F + f]);
      if (av > colMax) colMax = av;
    }
    if (!(colMax > 0)) {
      throw new Error(
        `Spectral signature matrix is singular: endmember "${endmembers[f]}" (column ${f}) is all zeros`,
      );
    }
    if (colMax > sigMaxAbs) sigMaxAbs = colMax;
  }
  const P = computeQrPseudoinverse(Mflat, D, F);
  const fullConditionNumber = matrixConditionNumber(effectiveSignatures);
  if (!Number.isFinite(fullConditionNumber)) {
    throw new Error('Spectral signature matrix is singular or rank-deficient');
  }
  if (fullConditionNumber > maxConditionNumber) {
    throw new Error(
      `Spectral signature matrix is critically ill-conditioned (conditionNumber=${fullConditionNumber.toExponential(3)} > ${maxConditionNumber.toExponential(1)}); remove collinear fluorophores before unmixing`,
    );
  }

  if (model.warnings && model.warnings.length > 0) {
    for (const w of model.warnings) {
      if (!warnings.includes(w)) warnings.push(w);
    }
  }
  const polarityWarn = checkSpectralSignaturePolarityWarning(effectiveSignatures);
  if (polarityWarn && !warnings.includes(polarityWarn)) {
    warnings.push(polarityWarn);
  }
  if (fullConditionNumber > SPILLOVER_CONDITION_WARN_THRESHOLD) {
    warnings.push(
      `Spectral signature matrix has elevated condition number (${fullConditionNumber.toFixed(1)} > ${SPILLOVER_CONDITION_WARN_THRESHOLD}); expect increased spillover spreading error.`,
    );
  }

  // Per-detector finite saturation limits for hardware clipping diagnostics
  const detSatLimits = detChannelIndices.map((idx) =>
    channelSaturationLimit(dataset.channels[idx], 0.9999),
  );
  let saturatedEventCount = 0;

  const reducedPlanCache = new Map<string | number, ReducedDetectorPlan>();
  const activeDetScratch = new Int32Array(D);
  const getReducedPlan = (yVec: Float64Array, finiteCount: number): ReducedDetectorPlan => {
    let key: string | number;
    if (D <= 52) {
      let maskNum = 0;
      let bit = 1;
      let k = 0;
      for (let d = 0; d < D; d++) {
        if (Number.isFinite(yVec[d])) {
          maskNum += bit;
          activeDetScratch[k++] = d;
        }
        bit *= 2;
      }
      key = maskNum;
    } else {
      let k = 0;
      const parts: number[] = [];
      for (let d = 0; d < D; d++) {
        if (Number.isFinite(yVec[d])) {
          activeDetScratch[k++] = d;
          parts.push(d);
        }
      }
      key = parts.join(',');
    }
    const cached = reducedPlanCache.get(key);
    if (cached) return cached;
    const activeCopy = Int32Array.from(activeDetScratch.subarray(0, finiteCount));
    const plan = buildReducedDetectorPlan(Mflat, F, activeCopy, maxConditionNumber);
    if (reducedPlanCache.size < MAX_REDUCED_PATTERN_CACHE) {
      reducedPlanCache.set(key, plan);
    }
    return plan;
  };

  // Allocate unmixed endmember columns
  const unmixedCols: Float32Array[] = Array.from({ length: F }, () => new Float32Array(n));
  const rmsResiduals = new Float32Array(n);
  const invSqrtD = 1 / Math.sqrt(Math.max(1, D));
  let sumRms = 0;
  let validRmsCount = 0;
  let unobservableEventCount = 0;
  let wlsConditionFallbackCount = 0;
  let nnlsNonConvergedCount = 0;

  if (method === 'ols') {
    const y = new Float64Array(D);
    const x = new Float64Array(F);

    for (let e = 0; e < n; e++) {
      let finiteD = 0;
      let anySat = false;
      for (let d = 0; d < D; d++) {
        const yd = detCols[d][e];
        y[d] = yd;
        if (Number.isFinite(yd)) {
          finiteD++;
          if (yd >= detSatLimits[d]) anySat = true;
        }
      }
      if (anySat) saturatedEventCount++;

      if (finiteD === D) {
        for (let f = 0; f < F; f++) {
          let s = 0;
          const off = f * D;
          for (let d = 0; d < D; d++) s += P[off + d] * y[d];
          x[f] = s;
          unmixedCols[f][e] = clampFloat32Finite(s);
        }
        let sqErr = 0;
        for (let d = 0; d < D; d++) {
          let pred = 0;
          const mOff = d * F;
          for (let f = 0; f < F; f++) pred += Mflat[mOff + f] * x[f];
          const diff = y[d] - pred;
          sqErr += diff * diff;
        }
        const rms = Math.sqrt(sqErr) * invSqrtD;
        rmsResiduals[e] = clampFloat32Finite(rms);
        if (Number.isFinite(rms)) {
          sumRms += rms;
          validRmsCount++;
        }
      } else if (finiteD >= F) {
        const plan = getReducedPlan(y, finiteD);
        if (!plan.valid) {
          unobservableEventCount++;
          for (let f = 0; f < F; f++) unmixedCols[f][e] = Number.NaN;
          rmsResiduals[e] = Number.NaN;
        } else {
          const m = plan.activeDets.length;
          for (let f = 0; f < F; f++) {
            let s = 0;
            const off = f * m;
            for (let i = 0; i < m; i++) s += plan.Pred[off + i] * y[plan.activeDets[i]];
            x[f] = s;
            unmixedCols[f][e] = clampFloat32Finite(s);
          }
          rmsResiduals[e] = Number.NaN;
        }
      } else {
        unobservableEventCount++;
        for (let f = 0; f < F; f++) unmixedCols[f][e] = Number.NaN;
        rmsResiduals[e] = Number.NaN;
      }
    }
  } else if (method === 'wls') {
    const sigma0Sq = new Float64Array(D);
    const gains = new Float64Array(D);
    const hasExplicitNoiseVar = Boolean(options?.detectorNoiseVariance);
    const hasExplicitGains = Boolean(options?.detectorGains);

    // Estimate scale-invariant per-detector dark variance sigma0Sq[d] and shot-noise gain[d]
    // directly from leverage-corrected OLS residuals r = y - M x_OLS (eliminating biological variance
    // leakage, bottom-20% truncation bias, and the catastrophic 400 * rangeScale^2 scale inversion!).
    let estDarkFloor = Number.NaN;
    let estGain = Number.NaN;
    const estDetVar = new Float64Array(D).fill(Number.NaN);
    const estDetMu = new Float64Array(D);

    if ((!hasExplicitNoiseVar || !hasExplicitGains) && n >= 20 && D > F) {
      const Hdiag = new Float64Array(D);
      for (let d = 0; d < D; d++) {
        let hd = 0;
        const mOff = d * F;
        for (let f = 0; f < F; f++) hd += Mflat[mOff + f] * P[f * D + d];
        Hdiag[d] = hd;
      }

      const sampleCap = Math.min(2000, n);
      const validSampleIdx: number[] = [];
      for (let s = 0; s < sampleCap; s++) {
        const e = Math.floor((s * n) / sampleCap);
        let ok = true;
        for (let d = 0; d < D; d++) {
          if (!Number.isFinite(detCols[d][e])) {
            ok = false;
            break;
          }
        }
        if (ok) validSampleIdx.push(e);
      }

      const S = validSampleIdx.length;
      if (S >= 20) {
        const sampleMu = Array.from({ length: D }, () => new Float64Array(S));
        const sampleRes = Array.from({ length: D }, () => new Float64Array(S));
        const tmpY = new Float64Array(D);
        const tmpX = new Float64Array(F);
        let maxAbsSampleY = 0;

        for (let s = 0; s < S; s++) {
          const e = validSampleIdx[s];
          for (let d = 0; d < D; d++) {
            const yd = detCols[d][e];
            tmpY[d] = yd;
            const ay = Math.abs(yd);
            if (ay > maxAbsSampleY) maxAbsSampleY = ay;
          }
          for (let f = 0; f < F; f++) {
            let acc = 0;
            const pOff = f * D;
            for (let d = 0; d < D; d++) acc += P[pOff + d] * tmpY[d];
            tmpX[f] = Number.isFinite(acc) ? acc : 0;
          }
          for (let d = 0; d < D; d++) {
            let mu = 0;
            const mOff = d * F;
            for (let f = 0; f < F; f++) mu += Mflat[mOff + f] * tmpX[f];
            sampleMu[d][s] = mu > 0 ? mu : 0;
            sampleRes[d][s] = tmpY[d] - mu;
          }
        }

        const pairMu: number[] = [];
        const pairVar: number[] = [];
        for (let d = 0; d < D; d++) {
          const oneMinusH = 1 - Hdiag[d];
          if (!(oneMinusH > 0.05)) continue;
          const muArr = sampleMu[d];
          const resArr = sampleRes[d];
          const sortedMu = Float64Array.from(muArr).sort();
          const medMu = quantileOfSorted(sortedMu, 0.5);
          estDetMu[d] = medMu;

          const sortedRes = Float64Array.from(resArr).sort();
          const medR = quantileOfSorted(sortedRes, 0.5);
          const rsd = robustGlobalRsdFromSorted(sortedRes, medR);
          const fullVar = (rsd * rsd) / oneMinusH;
          estDetVar[d] = fullVar;

          const q25Mu = quantileOfSorted(sortedMu, 0.25);
          const q75Mu = quantileOfSorted(sortedMu, 0.75);
          if (q75Mu > Math.max(4 * q25Mu, 1e-6) && S >= 80) {
            const darkR: number[] = [];
            const darkM: number[] = [];
            const brightR: number[] = [];
            const brightM: number[] = [];
            for (let s = 0; s < S; s++) {
              if (muArr[s] <= q25Mu) {
                darkR.push(resArr[s]);
                darkM.push(muArr[s]);
              } else if (muArr[s] >= q75Mu) {
                brightR.push(resArr[s]);
                brightM.push(muArr[s]);
              }
            }
            if (darkR.length >= 20) {
              const dSorted = Float64Array.from(darkR).sort();
              const dRsd = robustGlobalRsdFromSorted(dSorted, quantileOfSorted(dSorted, 0.5));
              pairMu.push(medianOf(darkM));
              pairVar.push((dRsd * dRsd) / oneMinusH);
            }
            if (brightR.length >= 20) {
              const bSorted = Float64Array.from(brightR).sort();
              const bRsd = robustGlobalRsdFromSorted(bSorted, quantileOfSorted(bSorted, 0.5));
              pairMu.push(medianOf(brightM));
              pairVar.push((bRsd * bRsd) / oneMinusH);
            }
          } else {
            pairMu.push(medMu);
            pairVar.push(fullVar);
          }
        }

        if (pairMu.length > 0) {
          const ord = Array.from({ length: pairMu.length }, (_, i) => i).sort(
            (a, b) => pairMu[a] - pairMu[b],
          );
          const kDark = Math.max(2, Math.min(pairMu.length, Math.ceil(pairMu.length * 0.25)));
          const darkPosVars: number[] = [];
          for (let i = 0; i < kDark; i++) {
            const v = pairVar[ord[i]];
            if (Number.isFinite(v) && v > 0) darkPosVars.push(v);
          }
          if (darkPosVars.length > 0) {
            estDarkFloor = medianOf(darkPosVars);
          }
          let maxPairMu = 0;
          for (let i = 0; i < pairMu.length; i++) {
            if (pairMu[i] > maxPairMu) maxPairMu = pairMu[i];
          }
          if (Number.isFinite(estDarkFloor) && estDarkFloor > 0) {
            const slopes: number[] = [];
            const muCut = Math.max(1e-12, 0.02 * maxPairMu);
            for (let i = 0; i < pairMu.length; i++) {
              if (pairMu[i] > muCut && pairVar[i] > 1.5 * estDarkFloor) {
                const sl = (pairVar[i] - estDarkFloor) / pairMu[i];
                if (Number.isFinite(sl) && sl > 0) slopes.push(sl);
              }
            }
            if (slopes.length > 0) {
              estGain = medianOf(slopes);
            } else {
              // Dimensionally consistent scale-invariant fallback: sqrt(c^2) / 20 has units c!
              estGain = Math.sqrt(estDarkFloor) / 20;
            }
          } else if (maxAbsSampleY > 0) {
            // Exact noiseless dataset fallback (scale-invariant)
            estDarkFloor = Math.max(1e-24, (1e-4 * maxAbsSampleY) ** 2);
            estGain = Math.max(1e-12, 1e-5 * maxAbsSampleY);
          }
        }
      }
    }

    // Fallback scale when n < 20 or D === F (scale-invariant from data magnitude, NOT 400 * rangeScale^2)
    let fallbackScaleY = 0;
    if (!Number.isFinite(estDarkFloor) || !(estDarkFloor > 0)) {
      const scanN = Math.min(256, n);
      for (let s = 0; s < scanN; s++) {
        const e = Math.floor((s * n) / scanN);
        for (let d = 0; d < D; d++) {
          const av = Math.abs(detCols[d][e]);
          if (Number.isFinite(av) && av > fallbackScaleY) fallbackScaleY = av;
        }
      }
      const dataUnit = fallbackScaleY > 0 ? fallbackScaleY / 1e4 : 1;
      estDarkFloor = Math.max(1e-24, 400 * dataUnit * dataUnit);
      estGain = Math.max(1e-12, dataUnit);
    }

    let maxSigma0Sq = 0;
    for (let d = 0; d < D; d++) {
      const optGain = options?.detectorGains?.[d];
      const gVal =
        optGain !== undefined && Number.isFinite(optGain) && optGain > 0
          ? optGain
          : hasExplicitNoiseVar && !hasExplicitGains
            ? 1
            : Number.isFinite(estGain) && estGain > 0
              ? estGain
              : 1;
      gains[d] = gVal;

      const optVar = options?.detectorNoiseVariance?.[d];
      if (optVar !== undefined && Number.isFinite(optVar) && optVar > 0) {
        sigma0Sq[d] = optVar;
      } else if (
        Number.isFinite(estDetVar[d]) &&
        estDetVar[d] > 0 &&
        gVal * estDetMu[d] < 0.5 * estDarkFloor
      ) {
        sigma0Sq[d] = Math.max(0.25 * estDarkFloor, estDetVar[d] - gVal * estDetMu[d]);
      } else {
        sigma0Sq[d] = estDarkFloor;
      }
      if (sigma0Sq[d] > maxSigma0Sq) maxSigma0Sq = sigma0Sq[d];
    }
    const minSigma0Floor = Math.max(1e-30, 1e-12 * maxSigma0Sq);
    for (let d = 0; d < D; d++) {
      if (!(sigma0Sq[d] > minSigma0Floor)) sigma0Sq[d] = minSigma0Floor;
    }

    const halfGainSq = new Float64Array(D);
    for (let d = 0; d < D; d++) halfGainSq[d] = 0.5 * gains[d] * gains[d];

    const y = new Float64Array(D);
    const varBuf = new Float64Array(D);
    const sqrtW = new Float64Array(D);
    const Rbuf = new Float64Array(D * F);
    const rhsBuf = new Float64Array(D);
    const vBuf = new Float64Array(D);
    const colNorms = new Float64Array(F);
    const perm = new Int32Array(F);
    const zBuf = new Float64Array(F);
    const x0 = new Float64Array(F);
    const x = new Float64Array(F);

    for (let e = 0; e < n; e++) {
      let finiteD = 0;
      let anySat = false;
      for (let d = 0; d < D; d++) {
        const yd = detCols[d][e];
        y[d] = yd;
        if (Number.isFinite(yd)) {
          finiteD++;
          if (yd >= detSatLimits[d]) anySat = true;
        }
      }
      if (anySat) saturatedEventCount++;

      if (finiteD === D) {
        for (let f = 0; f < F; f++) {
          let s = 0;
          const off = f * D;
          for (let d = 0; d < D; d++) s += P[off + d] * y[d];
          x0[f] = Number.isFinite(s) ? s : 0;
          x[f] = x0[f];
        }

        let solved = false;
        // 2-step IRLS with per-detector variance model sigma0Sq[d] + gain[d]*max(0, mu_d) + 0.5*gain[d]^2
        // (eliminates cross-laser adaptiveVarFloor corruption AND dim/high-gain downward shot-noise bias!).
        for (let irlsStep = 0; irlsStep < 2; irlsStep++) {
          let maxW = 0;
          for (let d = 0; d < D; d++) {
            let mu = 0;
            const mOff = d * F;
            for (let f = 0; f < F; f++) mu += Mflat[mOff + f] * x[f];
            const muPos = mu > 0 ? mu : 0;
            const vd = sigma0Sq[d] + gains[d] * muPos + halfGainSq[d];
            varBuf[d] = vd;
            const wd = 1 / vd;
            sqrtW[d] = wd;
            if (wd > maxW) maxW = wd;
          }
          const invMaxW = maxW > 0 ? 1 / maxW : 1;
          for (let d = 0; d < D; d++) {
            sqrtW[d] = Math.sqrt(sqrtW[d] * invMaxW);
          }
          const stepOk = solveWeightedQrInPlace(
            Mflat,
            null,
            D,
            F,
            y,
            sqrtW,
            Rbuf,
            rhsBuf,
            vBuf,
            colNorms,
            perm,
            zBuf,
            x,
          );
          if (!stepOk) {
            solved = false;
            break;
          }
          solved = true;
          if (irlsStep === 0) {
            // Early exit when weights are already converged within 5% (preserves 1-step throughput on bright events)
            let maxRelDelta = 0;
            for (let d = 0; d < D; d++) {
              let mu = 0;
              const mOff = d * F;
              for (let f = 0; f < F; f++) mu += Mflat[mOff + f] * x[f];
              const muPos = mu > 0 ? mu : 0;
              const newVar = sigma0Sq[d] + gains[d] * muPos + halfGainSq[d];
              const rel = Math.abs(newVar - varBuf[d]) / varBuf[d];
              if (rel > maxRelDelta) maxRelDelta = rel;
            }
            if (maxRelDelta < 0.05) break;
          }
        }

        if (!solved) {
          // On a 100%-finite event whose unweighted M passed cond(M) <= maxConditionNumber,
          // NEVER wipe to NaN with a false dropout warning — fall back to validated OLS x0 and warn!
          wlsConditionFallbackCount++;
          for (let f = 0; f < F; f++) x[f] = x0[f];
        }
        for (let f = 0; f < F; f++) unmixedCols[f][e] = clampFloat32Finite(x[f]);

        let sqErr = 0;
        for (let d = 0; d < D; d++) {
          let pred = 0;
          const mOff = d * F;
          for (let f = 0; f < F; f++) pred += Mflat[mOff + f] * x[f];
          const diff = y[d] - pred;
          sqErr += diff * diff;
        }
        const rms = Math.sqrt(sqErr * (1 / D));
        rmsResiduals[e] = clampFloat32Finite(rms);
        if (Number.isFinite(rms)) {
          sumRms += rms;
          validRmsCount++;
        }
      } else if (finiteD >= F) {
        const plan = getReducedPlan(y, finiteD);
        if (!plan.valid) {
          unobservableEventCount++;
          for (let f = 0; f < F; f++) unmixedCols[f][e] = Number.NaN;
          rmsResiduals[e] = Number.NaN;
          continue;
        }
        const m = plan.activeDets.length;
        for (let f = 0; f < F; f++) {
          let s = 0;
          const off = f * m;
          for (let i = 0; i < m; i++) s += plan.Pred[off + i] * y[plan.activeDets[i]];
          x0[f] = Number.isFinite(s) ? s : 0;
          x[f] = x0[f];
        }
        let solved = false;
        for (let irlsStep = 0; irlsStep < 2; irlsStep++) {
          let maxW = 0;
          for (let i = 0; i < m; i++) {
            const d = plan.activeDets[i];
            let mu = 0;
            const mOff = d * F;
            for (let f = 0; f < F; f++) mu += Mflat[mOff + f] * x[f];
            const muPos = mu > 0 ? mu : 0;
            const vd = sigma0Sq[d] + gains[d] * muPos + halfGainSq[d];
            varBuf[d] = vd;
            const wd = 1 / vd;
            sqrtW[d] = wd;
            if (wd > maxW) maxW = wd;
          }
          const invMaxW = maxW > 0 ? 1 / maxW : 1;
          for (let i = 0; i < m; i++) {
            const d = plan.activeDets[i];
            sqrtW[d] = Math.sqrt(sqrtW[d] * invMaxW);
          }
          const stepOk = solveWeightedQrInPlace(
            Mflat,
            plan.activeDets,
            m,
            F,
            y,
            sqrtW,
            Rbuf,
            rhsBuf,
            vBuf,
            colNorms,
            perm,
            zBuf,
            x,
          );
          if (!stepOk) {
            solved = false;
            break;
          }
          solved = true;
          if (irlsStep === 0) {
            let maxRelDelta = 0;
            for (let i = 0; i < m; i++) {
              const d = plan.activeDets[i];
              let mu = 0;
              const mOff = d * F;
              for (let f = 0; f < F; f++) mu += Mflat[mOff + f] * x[f];
              const muPos = mu > 0 ? mu : 0;
              const newVar = sigma0Sq[d] + gains[d] * muPos + halfGainSq[d];
              const rel = Math.abs(newVar - varBuf[d]) / varBuf[d];
              if (rel > maxRelDelta) maxRelDelta = rel;
            }
            if (maxRelDelta < 0.05) break;
          }
        }
        if (!solved) {
          wlsConditionFallbackCount++;
          for (let f = 0; f < F; f++) x[f] = x0[f];
        }
        for (let f = 0; f < F; f++) unmixedCols[f][e] = clampFloat32Finite(x[f]);
        rmsResiduals[e] = Number.NaN;
      } else {
        unobservableEventCount++;
        for (let f = 0; f < F; f++) unmixedCols[f][e] = Number.NaN;
        rmsResiduals[e] = Number.NaN;
      }
    }
  } else {
    // QR-based Lawson-Hanson NNLS directly on tall M_P (no M^T M squaring, full Float64 precision up to kappa >= 1e8)
    const y = new Float64Array(D);
    const x = new Float64Array(F);
    const qrScratch = createNnlsQrScratch(D, F);

    for (let e = 0; e < n; e++) {
      let finiteD = 0;
      let anySat = false;
      for (let d = 0; d < D; d++) {
        const yd = detCols[d][e];
        y[d] = yd;
        if (Number.isFinite(yd)) {
          finiteD++;
          if (yd >= detSatLimits[d]) anySat = true;
        }
      }
      if (anySat) saturatedEventCount++;

      if (finiteD === D) {
        const converged = solveNnlsQr(Mflat, null, D, F, y, x, qrScratch);
        if (!converged) nnlsNonConvergedCount++;
        for (let f = 0; f < F; f++) {
          unmixedCols[f][e] = clampFloat32Finite(x[f]);
        }

        let sqErr = 0;
        for (let d = 0; d < D; d++) {
          let pred = 0;
          const mOff = d * F;
          for (let f = 0; f < F; f++) pred += Mflat[mOff + f] * x[f];
          const diff = y[d] - pred;
          sqErr += diff * diff;
        }
        const rms = Math.sqrt(sqErr) * invSqrtD;
        rmsResiduals[e] = clampFloat32Finite(rms);
        if (Number.isFinite(rms)) {
          sumRms += rms;
          validRmsCount++;
        }
      } else if (finiteD >= F) {
        const plan = getReducedPlan(y, finiteD);
        if (!plan.valid) {
          unobservableEventCount++;
          for (let f = 0; f < F; f++) unmixedCols[f][e] = Number.NaN;
          rmsResiduals[e] = Number.NaN;
        } else {
          const m = plan.activeDets.length;
          const converged = solveNnlsQr(Mflat, plan.activeDets, m, F, y, x, qrScratch);
          if (!converged) nnlsNonConvergedCount++;
          for (let f = 0; f < F; f++) {
            unmixedCols[f][e] = clampFloat32Finite(x[f]);
          }
          rmsResiduals[e] = Number.NaN;
        }
      } else {
        unobservableEventCount++;
        for (let f = 0; f < F; f++) unmixedCols[f][e] = Number.NaN;
        rmsResiduals[e] = Number.NaN;
      }
    }
  }

  if (unobservableEventCount > 0) {
    warnings.push(
      `${unobservableEventCount} event(s) had non-finite detector dropouts that rendered one or more endmembers unobservable or ill-conditioned (output set to NaN).`,
    );
  }
  if (wlsConditionFallbackCount > 0) {
    warnings.push(
      `${wlsConditionFallbackCount} event(s) encountered extreme WLS weight-induced ill-conditioning and fell back to unweighted OLS.`,
    );
  }
  if (nnlsNonConvergedCount > 0) {
    warnings.push(
      `${nnlsNonConvergedCount} event(s) reached Lawson-Hanson NNLS maxIter without full KKT convergence.`,
    );
  }
  if (saturatedEventCount > 0) {
    warnings.push(
      `${saturatedEventCount} event(s) had finite hardware detector saturation (>= $PnR); clipped detectors can bias unmixed abundances.`,
    );
  }

  // Construct new dataset keeping non-detector channels (e.g. FSC-A, SSC-A, Time) + unmixed endmembers.
  // Replace/drop any pre-existing non-detector channels whose $PnN name collides with newly unmixed
  // endmembers (e.g. BD FACSDiscover S8 hardware-unmixed channels) so $PnN names stay 100% unique
  // and resolveChannelIndex always resolves the freshly unmixed columns.
  const endmemberNamesLower = new Set(endmembers.map((e) => e.trim().toLowerCase()));
  const replacedChannelNames: string[] = [];
  const outChannels: ChannelMeta[] = [];
  const outColumns: Float32Array[] = [];

  for (let i = 0; i < dataset.channels.length; i++) {
    if (detIdxSet.has(i)) continue;
    const ch = dataset.channels[i];
    if (endmemberNamesLower.has(ch.name.trim().toLowerCase())) {
      replacedChannelNames.push(ch.name);
      continue;
    }
    outChannels.push({ ...ch, index: outChannels.length + 1 });
    outColumns.push(dataset.columns[i]);
  }
  if (replacedChannelNames.length > 0) {
    warnings.push(
      `Replaced ${replacedChannelNames.length} pre-existing channel(s) colliding with unmixed endmember names (${replacedChannelNames.join(', ')}) to prevent duplicate-channel shadowing.`,
    );
  }

  let refRange = 0;
  for (let d = 0; d < detChannelIndices.length; d++) {
    const chRange = dataset.channels[detChannelIndices[d]]?.range;
    if (Number.isFinite(chRange) && chRange > refRange) refRange = chRange;
  }
  if (!(refRange > 0)) refRange = 262144;
  for (let f = 0; f < F; f++) {
    const name = endmembers[f];
    outChannels.push({
      index: outChannels.length + 1,
      name,
      stain: name,
      label: name,
      range: refRange,
      bits: 32,
      dataType: 'F',
      amplification: [0, 0],
      gain: 1,
      isScatterOrTime: false,
    });
    outColumns.push(unmixedCols[f]);
  }

  // Strip all stale per-parameter ($P{k}*), spillover, unmixing, BDSPECTRAL*, and analysis keywords
  // so re-export never inherits old detector gains, spillover, or a stale spectralModel
  const outKeywords: Record<string, string> = {};
  for (const [key, val] of Object.entries(dataset.keywords)) {
    const upper = key.toUpperCase();
    if (/^\$P\d+/i.test(upper)) continue;
    if (
      upper === '$SPILL' ||
      upper === '$SPILLOVER' ||
      upper === 'SPILL' ||
      upper === '$UNMIXING' ||
      upper === 'UNMIXING' ||
      upper.startsWith('BDSPECTRAL') ||
      upper === '$BEGINANALYSIS' ||
      upper === '$ENDANALYSIS'
    ) {
      continue;
    }
    outKeywords[key] = val;
  }
  outKeywords.$PAR = String(outChannels.length);
  outKeywords.FLOWCYTO_UNMIXED = 'true';
  outKeywords.FLOWCYTO_UNMIX_METHOD = method;
  outKeywords.FLOWCYTO_UNMIX_AF = String(model.includeAutofluorescence);
  outKeywords.FLOWCYTO_UNMIX_CONDITION_NUMBER = fullConditionNumber.toPrecision(8);
  outKeywords.FLOWCYTO_APPLIED_UNMIXING_SHA256 = computeUnmixingModelFingerprint({
    method,
    detectors,
    endmembers,
    includeAutofluorescence: model.includeAutofluorescence,
    signatures,
    autofluorescenceSignature: model.autofluorescenceSignature,
  });
  if (unobservableEventCount > 0) {
    outKeywords.FLOWCYTO_UNMIX_UNOBSERVABLE_EVENTS = String(unobservableEventCount);
  }

  const outDataset: FcsDataset = {
    ...dataset,
    version: dataset.version === 'FCS2.0' ? 'FCS3.1' : dataset.version,
    dataType: dataset.dataType === 'D' ? 'D' : 'F',
    channels: outChannels,
    columns: outColumns,
    keywords: outKeywords,
    spillover: undefined,
    spectralModel: undefined,
  };

  const meanRmsResidual = validRmsCount > 0 ? sumRms / validRmsCount : Number.NaN;
  if (validRmsCount === 0) {
    warnings.push(
      n === 0
        ? 'No events to unmix; meanRmsResidual is NaN.'
        : 'No finite per-event RMS residuals were computed (all events had detector dropouts or unobservable endmembers); meanRmsResidual is NaN.',
    );
  }

  return {
    dataset: outDataset,
    method,
    rmsResiduals,
    meanRmsResidual,
    conditionNumber: fullConditionNumber,
    unobservableEventCount,
    warnings,
  };
}
