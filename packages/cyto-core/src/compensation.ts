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

  for (let sweep = 0; sweep < 50; sweep++) {
    let maxOff = 0;
    let diagScale = 1e-12;
    for (let i = 0; i < n; i++) {
      const dAbs = Math.abs(A[i][i]);
      if (dAbs > diagScale) diagScale = dAbs;
      for (let j = i + 1; j < n; j++) {
        const v = Math.abs(A[i][j]);
        if (v > maxOff) maxOff = v;
      }
    }
    if (maxOff <= 1e-12 * diagScale) break;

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
 * Compute a Tikhonov-regularized Moore-Penrose pseudoinverse (S^T S + λ I)^{-1} S^T
 * for rank-deficient / singular spillover matrices without producing NaN/Inf.
 */
function computeRegularizedPseudoInverse(matrix: readonly (readonly number[])[]): number[][] {
  const n = matrix.length;
  // Form symmetric Gram matrix G = S^T S (n x n)
  const G: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  let maxDiag = 0;
  for (let i = 0; i < n; i++) {
    for (let j = i; j < n; j++) {
      let s = 0;
      for (let k = 0; k < n; k++) {
        const a = matrix[k]?.[i] ?? 0;
        const b = matrix[k]?.[j] ?? 0;
        if (!Number.isFinite(a) || !Number.isFinite(b)) {
          throw new Error(`Spillover matrix contains non-finite value at [${k}, ${i}/${j}]`);
        }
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
  // Return Ginv * S^T
  return Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) => {
      let s = 0;
      for (let k = 0; k < n; k++) s += Ginv[i][k] * matrix[j][k];
      return s;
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
  const satLimit =
    ch && Number.isFinite(ch.range) && ch.range > 0 ? ch.range * 0.999 : Infinity;
  const finiteIndices: number[] = [];
  const unsatIndices: number[] = [];
  for (let e = 0; e < n; e++) {
    if (mask && !mask[e]) continue;
    const raw = values[e];
    if (!Number.isFinite(raw)) continue;
    finiteIndices.push(e);
    if (raw < satLimit) unsatIndices.push(e);
  }
  const useUnsat = unsatIndices.length >= Math.max(20, Math.floor(finiteIndices.length * 0.2));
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
  const baseRange = ch && Number.isFinite(ch.range) && ch.range > 1000 ? ch.range : 262144;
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
  const tx: TransformSpec =
    txBase.type === 'logicle' ? txBase : { type: 'logicle', T: safeTop, W: 0.5, M: 4.5, A: 0 };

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

  // Optional unstained baseline medians per channel
  const unstainedMeds = new Float64Array(k);
  if (options.unstained) {
    for (let j = 0; j < k; j++) {
      const col = options.unstained.columns[getChannelIdx(options.unstained, channels[j])];
      unstainedMeds[j] = medianOf(col);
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
    const primaryIdx = getChannelIdx(ctrl, chName);
    const primaryCol = ctrl.columns[primaryIdx];
    const splitRes = splitControlPositiveNegative(
      primaryCol,
      ctrl.channels[primaryIdx],
      ctrl.modality,
      options.eventMasks?.[chName],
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
    } else {
      // 'auto': trust internal negative only when control is genuinely bimodal and not shifted far above unstained
      useInternalNeg = isBimodal && negIndices.length >= minNegCount;
      if (useInternalNeg && options.unstained && posIndices.length >= 10) {
        const internalNegMed = medianAtIndices(primaryCol, negIndices);
        const internalPosMed = medianAtIndices(primaryCol, posIndices);
        const unMed = unstainedMeds[i];
        if (
          internalPosMed > unMed + 500 &&
          internalNegMed > unMed + 500 &&
          internalNegMed - unMed > 0.25 * (internalPosMed - unMed)
        ) {
          useInternalNeg = false;
        }
      }
      if (!useInternalNeg && options.unstained && allValidIndices.length > 0) {
        // Unimodal positive-only control paired with universal unstained control: use all valid control events!
        posIndices = allValidIndices;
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

    const colIndices = channels.map((c) => getChannelIdx(ctrl, c));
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
        spillover[i][j] = Math.max(0, Math.min(5.0, rawRatio));
      }
    }
  }

  return buildCompensationMatrix(
    { channels, matrix: spillover, sourceKeyword: 'computed' },
    options.id ?? 'auto_comp',
    options.name ?? 'Auto-Computed Compensation Matrix',
  );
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

  const ensureCompensated = (rawDs: FcsDataset): FcsDataset => {
    const subDs = subsampleDatasetDeterministic(rawDs, SSM_SUBSAMPLE_LIMIT);
    const flagged = subDs.keywords?.FLOWCYTO_COMPENSATED?.toLowerCase() === 'true';
    const applied = subDs.keywords?.FLOWCYTO_APPLIED_SPILLOVER;
    if (flagged && (!applied || applied === expectedSpillStr)) {
      return subDs;
    }
    return applyCompensation(subDs, comp);
  };

  // Hoist single-dataset compensation outside the channel loop (avoids k redundant passes)
  const sharedCompDs = isSingleDataset ? ensureCompensated(datasetOrControls as FcsDataset) : null;
  const compUnstained = options?.unstained ? ensureCompensated(options.unstained) : null;
  const negativeMode = options?.negativeMode ?? 'auto';

  // Precompute universal unstained medians and upper-half rSD once per channel (eliminates k-1 redundant sorts)
  const unstainedMeds = compUnstained ? new Float64Array(k) : null;
  const unstainedSigmaNeg = compUnstained ? new Float64Array(k) : null;
  const unstainedHasData = compUnstained ? new Uint8Array(k) : null;
  if (compUnstained && unstainedMeds && unstainedSigmaNeg && unstainedHasData) {
    for (let j = 0; j < k; j++) {
      const sorted = extractFiniteSorted(compUnstained.columns[getChannelIdx(compUnstained, channels[j])]);
      if (sorted.length > 0) {
        const med = quantileOfSorted(sorted, 0.5);
        unstainedMeds[j] = med;
        unstainedSigmaNeg[j] = Math.max(0, quantileOfSorted(sorted, 0.8413) - med);
        unstainedHasData[j] = 1;
      }
    }
  }

  for (let i = 0; i < k; i++) {
    const ds = sharedCompDs
      ? sharedCompDs
      : (() => {
          const rawDs = (datasetOrControls as Record<string, FcsDataset>)[channels[i]];
          return rawDs ? ensureCompensated(rawDs) : null;
        })();
    if (!ds) continue;

    const pIdx = getChannelIdx(ds, channels[i]);
    const pCol = ds.columns[pIdx];
    const split = splitControlPositiveNegative(pCol, ds.channels[pIdx], ds.modality);

    let useUnstainedNeg = false;
    let posIdx = split.posIndices;
    let negIdx = split.negIndices;

    if (compUnstained && (negativeMode === 'universal' || (!split.isBimodal && negativeMode !== 'internal'))) {
      useUnstainedNeg = true;
      posIdx = split.allValidIndices;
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
      ssm[i][j] = Number((Math.sqrt(spreadVar) / sqrtDeltaF).toFixed(4));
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
  if (activeIndices.length >= 40) {
    const unsatIndices: number[] = [];
    for (let i = 0; i < activeIndices.length; i++) {
      const e = activeIndices[i];
      let saturated = false;
      for (let d = 0; d < detCols.length; d++) {
        if (detCols[d][e] >= detRanges[d]) {
          saturated = true;
          break;
        }
      }
      if (!saturated) unsatIndices.push(e);
    }
    const satFrac = 1 - unsatIndices.length / activeIndices.length;
    if (satFrac > 0 && satFrac < 0.25 && unsatIndices.length >= Math.max(20, Math.floor(activeIndices.length * 0.5))) {
      activeIndices = unsatIndices;
    }
  }

  const mask = new Uint8Array(ctrl.eventCount);
  for (let i = 0; i < activeIndices.length; i++) mask[activeIndices[i]] = 1;
  return { mask, indices: activeIndices };
}

/**
 * Extract normalized full-spectrum reference signatures from single-stain controls
 * and an optional unstained control (with explicit Autofluorescence endmember).
 */
export function extractSpectralSignatures(options: {
  unstained?: FcsDataset;
  singleStains: Record<string, FcsDataset>;
  detectors: string[];
  includeAutofluorescence?: boolean;
  id?: string;
  name?: string;
  method?: 'ols' | 'wls' | 'nnls';
  negativeMode?: 'auto' | 'internal' | 'universal';
  eventMasks?: Record<string, Uint8Array>;
}): SpectralUnmixingModel {
  const { detectors, singleStains, unstained } = options;
  const includeAutofluorescence = options.includeAutofluorescence ?? Boolean(unstained);
  const fluorNames = Object.keys(singleStains);
  const endmembers = includeAutofluorescence
    ? [...fluorNames, 'Autofluorescence']
    : [...fluorNames];

  const D = detectors.length;
  const F = endmembers.length;
  if (D === 0) {
    throw new Error('extractSpectralSignatures requires at least one detector channel');
  }
  if (fluorNames.length === 0) {
    throw new Error('extractSpectralSignatures requires at least one single-stain control');
  }
  if (new Set(detectors).size !== D) {
    throw new Error('extractSpectralSignatures received duplicate detector names');
  }
  if (new Set(endmembers).size !== F) {
    throw new Error('extractSpectralSignatures received duplicate endmember names');
  }
  if (F > D) {
    throw new Error(
      `Spectral unmixing model is underdetermined: ${F} endmembers exceed ${D} detectors`,
    );
  }
  const negativeMode = options.negativeMode ?? 'auto';
  if (negativeMode === 'universal' && !unstained) {
    throw new Error('negativeMode "universal" requires an unstained control dataset');
  }

  const signatures: number[][] = Array.from({ length: D }, () => new Array<number>(F).fill(0));

  // Unstained median spectrum (used as AF endmember and fallback background)
  const unstainedVec = new Float64Array(D);
  if (unstained) {
    const unDetIndices = detectors.map((det) => getChannelIdx(unstained, det));
    const unClean = buildSpectralControlCleanMask(
      unstained,
      unDetIndices,
      options.eventMasks?.unstained ?? options.eventMasks?.Autofluorescence,
    );
    for (let d = 0; d < D; d++) {
      const col = unstained.columns[unDetIndices[d]];
      unstainedVec[d] =
        unClean.indices.length > 0 ? medianAtIndices(col, unClean.indices) : medianOf(col);
    }
  }

  // Extract each fluorophore signature by splitting on its peak emission detector (immune to broadband AF/noise & clumps)
  for (let f = 0; f < fluorNames.length; f++) {
    const fName = fluorNames[f];
    const ctrl = singleStains[fName];
    const detChannelIndices = detectors.map((det) => getChannelIdx(ctrl, det));
    const detCols = detChannelIndices.map((idx) => ctrl.columns[idx]);

    // Filter scatter clumps/debris + minority saturated artifacts AND honor caller eventMasks BEFORE peakD selection
    const clean = buildSpectralControlCleanMask(ctrl, detChannelIndices, options.eventMasks?.[fName]);
    const evalIndices = clean.indices;

    // Identify peak emission detector d* = argmax_d (q95(y_d) - baseline_d) over clean/masked events
    let peakD = 0;
    let bestPeakSignal = -Infinity;
    let fallbackD = 0;
    let bestQ95 = -Infinity;
    for (let d = 0; d < D; d++) {
      const q95 =
        evalIndices.length > 0
          ? quantileAtIndices(detCols[d], evalIndices, 0.95)
          : quantileOf(detCols[d], 0.95);
      const bg = unstained
        ? unstainedVec[d]
        : evalIndices.length > 0
          ? quantileAtIndices(detCols[d], evalIndices, 0.1)
          : quantileOf(detCols[d], 0.1);
      const sig = q95 - bg;
      if (Number.isFinite(sig) && sig > bestPeakSignal) {
        bestPeakSignal = sig;
        peakD = d;
      }
      if (Number.isFinite(q95) && q95 > bestQ95) {
        bestQ95 = q95;
        fallbackD = d;
      }
    }
    if (!(bestPeakSignal > 0)) peakD = fallbackD;

    const peakCol = detCols[peakD];
    const splitRes = splitControlPositiveNegative(
      peakCol,
      ctrl.channels[detChannelIndices[peakD]],
      ctrl.modality,
      evalIndices.length > 0 ? clean.mask : options.eventMasks?.[fName],
    );

    let posIdx = splitRes.posIndices;
    let negIdx = splitRes.negIndices;
    const { allValidIndices, isBimodal } = splitRes;
    const minNegCount = Math.max(20, Math.floor(allValidIndices.length * 0.02));

    let useInternalNeg = false;
    if (negativeMode === 'universal') {
      useInternalNeg = false;
      posIdx = allValidIndices;
    } else if (negativeMode === 'internal') {
      useInternalNeg = negIdx.length >= minNegCount;
    } else {
      useInternalNeg = isBimodal && negIdx.length >= minNegCount;
      if (useInternalNeg && unstained && posIdx.length >= 10) {
        const internalNegMed = medianAtIndices(peakCol, negIdx);
        const internalPosMed = medianAtIndices(peakCol, posIdx);
        const unMed = unstainedVec[peakD];
        if (
          internalPosMed > unMed + 500 &&
          internalNegMed > unMed + 500 &&
          internalNegMed - unMed > 0.25 * (internalPosMed - unMed)
        ) {
          useInternalNeg = false;
        }
      }
      if (!useInternalNeg && unstained && allValidIndices.length > 0) {
        posIdx = allValidIndices;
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
      if (!unstained && negIdx.length >= 10) {
        useInternalNeg = true;
      }
    }

    const rawSig = new Float64Array(D);
    let maxVal = 0;
    for (let d = 0; d < D; d++) {
      const col = detCols[d];
      const pMed = medianAtIndices(col, posIdx);

      let nMed: number;
      if (useInternalNeg) {
        nMed = medianAtIndices(col, negIdx);
      } else if (unstained) {
        nMed = unstainedVec[d];
      } else if (negIdx.length >= 10) {
        nMed = medianAtIndices(col, negIdx);
      } else {
        nMed = quantileOf(col, 0.1);
      }
      const diff = Math.max(0, pMed - nMed);
      rawSig[d] = diff;
      if (diff > maxVal) maxVal = diff;
    }

    if (!(maxVal > 1e-9)) {
      throw new Error(
        `Single-stain spectral control "${fName}" produced an all-zero signature across all ${D} detectors`,
      );
    }
    for (let d = 0; d < D; d++) {
      signatures[d][f] = rawSig[d] / maxVal;
    }
  }

  // Autofluorescence endmember column
  if (includeAutofluorescence) {
    const afCol = F - 1;
    let maxAf = 0;
    for (let d = 0; d < D; d++) {
      const v = Math.max(0, unstainedVec[d]);
      if (v > maxAf) maxAf = v;
    }
    if (!(maxAf > 1e-9)) {
      throw new Error(
        'Autofluorescence endmember produced an all-zero signature across all detectors',
      );
    }
    for (let d = 0; d < D; d++) {
      signatures[d][afCol] = Math.max(0, unstainedVec[d]) / maxAf;
    }
  }

  const conditionNumber = matrixConditionNumber(signatures);

  return {
    id: options.id ?? 'spectral_unmix_model',
    name: options.name ?? 'Full-Spectrum Unmixing Model',
    detectors: [...detectors],
    endmembers,
    signatures,
    includeAutofluorescence,
    conditionNumber,
    method: options.method ?? 'ols',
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
 * Solve small symmetric linear system A x = b in-place using a preallocated flat augmented matrix.
 * Zero heap allocations per call.
 */
function solveSmallLinearSystemFlat(
  G: readonly Float64Array[],
  c: Float64Array,
  passive: Int32Array,
  m: number,
  aug: Float64Array,
  solOut: Float64Array,
): void {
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
  const scale = maxDiag > 0 ? maxDiag : 1;
  const pivTol = 1e-14 * scale;
  const reg = 1e-10 * scale;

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
    if (!Number.isFinite(maxV) || maxV < pivTol) {
      // Scale-aware Tikhonov micro-regularization for numerical safety
      const cur = aug[piv * stride + col];
      aug[piv * stride + col] = Number.isFinite(cur) ? cur + (cur < 0 ? -reg : reg) : reg;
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

  for (let i = 0; i < m; i++) solOut[i] = aug[i * stride + m];
}

/**
 * Solve flat F x F linear system A x = b in-place into preallocated flat augmented matrix aug (F x (F+1)).
 */
function solveFlatSystemInPlace(
  Aflat: Float64Array,
  b: Float64Array,
  F: number,
  aug: Float64Array,
  xOut: Float64Array,
): void {
  const stride = F + 1;
  let maxDiag = 0;
  for (let i = 0; i < F; i++) {
    const aOff = i * F;
    const rowOff = i * stride;
    for (let j = 0; j < F; j++) {
      const val = Aflat[aOff + j];
      aug[rowOff + j] = val;
      if (i === j && Number.isFinite(val)) {
        const absD = Math.abs(val);
        if (absD > maxDiag) maxDiag = absD;
      }
    }
    aug[rowOff + F] = b[i];
  }
  const scale = maxDiag > 0 ? maxDiag : 1;
  const pivTol = 1e-14 * scale;
  const reg = 1e-10 * scale;

  for (let col = 0; col < F; col++) {
    let piv = col;
    let maxV = Math.abs(aug[col * stride + col]);
    for (let r = col + 1; r < F; r++) {
      const v = Math.abs(aug[r * stride + col]);
      if (v > maxV) {
        maxV = v;
        piv = r;
      }
    }
    if (!Number.isFinite(maxV) || maxV < pivTol) {
      const cur = aug[piv * stride + col];
      aug[piv * stride + col] = Number.isFinite(cur) ? cur + (cur < 0 ? -reg : reg) : reg;
    }
    if (piv !== col) {
      const offA = col * stride;
      const offB = piv * stride;
      for (let j = col; j <= F; j++) {
        const tmp = aug[offA + j];
        aug[offA + j] = aug[offB + j];
        aug[offB + j] = tmp;
      }
    }
    const colOff = col * stride;
    const invDiv = 1 / aug[colOff + col];
    for (let j = col; j <= F; j++) aug[colOff + j] *= invDiv;
    for (let r = 0; r < F; r++) {
      if (r === col) continue;
      const rOff = r * stride;
      const f = aug[rOff + col];
      if (f === 0) continue;
      for (let j = col; j <= F; j++) aug[rOff + j] -= f * aug[colOff + j];
    }
  }

  for (let i = 0; i < F; i++) xOut[i] = aug[i * stride + F];
}

/**
 * Exact Lawson-Hanson (1974) active-set Non-Negative Least Squares (NNLS) solver:
 * minimizes ||M x - y||_2^2 subject to x >= 0, given precomputed Gram G = M^T M and c = M^T y.
 * Pass a preallocated NnlsScratch from createNnlsScratch(F) for zero-allocation per-event execution.
 */
export function solveNnlsFromGram(
  G: readonly Float64Array[],
  c: Float64Array,
  xOut: Float64Array,
  scratch?: NnlsScratch,
): void {
  const F = c.length;
  xOut.fill(0);
  if (F === 0 || G.length < F) return;

  // Guard non-finite inputs in c or G before active-set iteration
  for (let i = 0; i < F; i++) {
    if (!Number.isFinite(c[i])) return;
    const gi = G[i];
    if (!gi || gi.length < F) return;
    for (let j = 0; j < F; j++) {
      if (!Number.isFinite(gi[j])) return;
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
  const gradTol = 1e-12 * Math.max(1, maxAbsC);
  const diagTol = 1e-15 * Math.max(1, maxDiagG);
  const maxIter = 5 * F;

  for (let iter = 0; iter < maxIter; iter++) {
    // Compute negative gradient w = c - G * x
    let bestJ = -1;
    let maxW = gradTol;
    for (let j = 0; j < F; j++) {
      if (inPassive[j] || blocked[j]) continue;
      // Skip degenerate zero/non-positive diagonal variables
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
    if (bestJ < 0) break; // KKT optimality satisfied!

    inPassive[bestJ] = 1;

    // Inner loop: move x toward unconstrained solution s on passive set P
    for (let inner = 0; inner < maxIter; inner++) {
      let m = 0;
      for (let j = 0; j < F; j++) {
        if (inPassive[j]) passive[m++] = j;
      }
      if (m === 0) break;

      solveSmallLinearSystemFlat(G, c, passive, m, aug, sSub);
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
        break;
      }

      if (minS > 0) {
        for (let j = 0; j < F; j++) xOut[j] = s[j];
        blocked.fill(0);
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
        // Anti-cycling guard: eject and block bestJ if it cannot strictly enter the passive set
        inPassive[bestJ] = 0;
        blocked[bestJ] = 1;
        break;
      }

      blocked.fill(0);
      let maxX = 0;
      for (let idx = 0; idx < m; idx++) {
        const j = passive[idx];
        xOut[j] += alpha * (s[j] - xOut[j]);
        if (xOut[j] > maxX) maxX = xOut[j];
      }
      const zeroTol = 1e-12 * Math.max(1, maxX);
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
  }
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
  xOut: Float64Array,
): boolean {
  // Scale-normalize weighted M by maxAbs so Householder QR never overflows/underflows on extreme scales (e.g. 1e200)
  let maxAbs = 0;
  for (let i = 0; i < m; i++) {
    const d = activeDets ? activeDets[i] : i;
    const sw = sqrtW[d];
    const mOff = d * F;
    const rOff = i * F;
    for (let f = 0; f < F; f++) {
      const v = sw * Mflat[mOff + f];
      Rbuf[rOff + f] = v;
      const av = Math.abs(v);
      if (av > maxAbs) maxAbs = av;
    }
    rhsBuf[i] = sw * y[d];
  }
  if (!(maxAbs > 0) || !Number.isFinite(maxAbs)) return false;
  const invMaxAbs = 1 / maxAbs;
  for (let i = 0; i < m * F; i++) {
    Rbuf[i] *= invMaxAbs;
  }

  for (let k = 0; k < F; k++) {
    let normSq = 0;
    for (let i = k; i < m; i++) {
      const val = Rbuf[i * F + k];
      normSq += val * val;
    }
    const norm = Math.sqrt(normSq);
    if (!(norm > 0)) return false;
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

  let maxDiag = 0;
  let minDiag = Infinity;
  for (let k = 0; k < F; k++) {
    const ad = Math.abs(Rbuf[k * F + k]);
    if (!Number.isFinite(ad)) return false;
    if (ad > maxDiag) maxDiag = ad;
    if (ad < minDiag) minDiag = ad;
  }
  if (!(maxDiag > 0) || minDiag <= 1e-8 * maxDiag) {
    return false;
  }

  for (let i = F - 1; i >= 0; i--) {
    let sum = rhsBuf[i];
    const rRow = i * F;
    for (let j = i + 1; j < F; j++) {
      sum -= Rbuf[rRow + j] * xOut[j];
    }
    const sol = sum / Rbuf[rRow + i];
    if (!Number.isFinite(sol)) return false;
    xOut[i] = sol;
  }
  for (let f = 0; f < F; f++) {
    const scaled = xOut[f] * invMaxAbs;
    if (!Number.isFinite(scaled)) return false;
    xOut[f] = scaled;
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

  const rawCond = matrixConditionNumber(signatures);
  const conditionNumber = Number.isFinite(rawCond) ? rawCond : 1e15;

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
 * two-step Poisson-Gaussian WLS (fitted-intensity variance weights, eliminating Neyman bias),
 * or Lawson-Hanson active-set NNLS (min_{x >= 0} ||M x - y||_2).
 */
export function unmixSpectral(
  dataset: FcsDataset,
  model: SpectralUnmixingModel,
  method: 'ols' | 'wls' | 'nnls' = model.method ?? 'ols',
  options?: {
    detectorNoiseVariance?: readonly number[];
    detectorGains?: readonly number[];
    maxConditionNumber?: number;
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

  // Flat signature matrix Mflat[d * F + f] for cache-friendly inner loops
  const Mflat = new Float64Array(D * F);
  for (let d = 0; d < D; d++) {
    const row = signatures[d];
    const off = d * F;
    for (let f = 0; f < F; f++) {
      const val = row[f];
      if (!Number.isFinite(val)) {
        throw new Error(`Spectral signature matrix contains non-finite value at [${d}, ${f}]`);
      }
      Mflat[off + f] = val;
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

  // Upfront rank & 2-norm condition-number validation across ALL 3 methods (ols, wls, nnls) (P0-FC-2 / P1-FC-3)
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
  const invSigScale = 1 / sigMaxAbs;
  const P = computeQrPseudoinverse(Mflat, D, F);
  const fullConditionNumber = matrixConditionNumber(signatures);
  if (!Number.isFinite(fullConditionNumber)) {
    throw new Error('Spectral signature matrix is singular or rank-deficient');
  }
  if (fullConditionNumber > maxConditionNumber) {
    throw new Error(
      `Spectral signature matrix is critically ill-conditioned (conditionNumber=${fullConditionNumber.toExponential(3)} > ${maxConditionNumber.toExponential(1)}); remove collinear fluorophores before unmixing`,
    );
  }

  const warnings: string[] = [];
  if (model.warnings && model.warnings.length > 0) {
    for (const w of model.warnings) {
      if (!warnings.includes(w)) warnings.push(w);
    }
  }
  const polarityWarn = checkSpectralSignaturePolarityWarning(signatures);
  if (polarityWarn && !warnings.includes(polarityWarn)) {
    warnings.push(polarityWarn);
  }
  if (fullConditionNumber > SPILLOVER_CONDITION_WARN_THRESHOLD) {
    warnings.push(
      `Spectral signature matrix has elevated condition number (${fullConditionNumber.toFixed(1)} > ${SPILLOVER_CONDITION_WARN_THRESHOLD}); expect increased spillover spreading error.`,
    );
  }

  // Precompute scale-normalized Gram matrix G = M_scaled^T M_scaled (F x F) preventing overflow at 1e200
  const G: Float64Array[] = Array.from({ length: F }, () => new Float64Array(F));
  for (let i = 0; i < F; i++) {
    for (let j = i; j < F; j++) {
      let s = 0;
      for (let d = 0; d < D; d++) {
        s += (Mflat[d * F + i] * invSigScale) * (Mflat[d * F + j] * invSigScale);
      }
      G[i][j] = s;
      G[j][i] = s;
    }
  }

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

  if (method === 'ols') {
    const y = new Float64Array(D);
    const x = new Float64Array(F);

    for (let e = 0; e < n; e++) {
      let finiteD = 0;
      for (let d = 0; d < D; d++) {
        const yd = detCols[d][e];
        y[d] = yd;
        if (Number.isFinite(yd)) finiteD++;
      }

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

    let dimIndices: number[] | null = null;
    if (!hasExplicitNoiseVar && n >= 100) {
      const sampleN = Math.min(2000, n);
      const norms: Array<{ idx: number; norm: number }> = [];
      for (let s = 0; s < sampleN; s++) {
        const e = Math.floor((s * n) / sampleN);
        let l1 = 0;
        let ok = true;
        for (let d = 0; d < D; d++) {
          const v = detCols[d][e];
          if (!Number.isFinite(v)) {
            ok = false;
            break;
          }
          l1 += v > 0 ? v : 0;
        }
        if (ok) norms.push({ idx: e, norm: l1 });
      }
      if (norms.length >= 50) {
        norms.sort((a, b) => a.norm - b.norm);
        const dimCount = Math.max(20, Math.floor(norms.length * 0.2));
        dimIndices = norms.slice(0, dimCount).map((r) => r.idx);
      }
    }

    for (let d = 0; d < D; d++) {
      const optVar = options?.detectorNoiseVariance?.[d];
      const chRange = dataset.channels[detChannelIndices[d]]?.range;
      const effRange = Number.isFinite(chRange) && chRange > 0 ? chRange : 262144;
      const rangeScale = effRange > 262144 ? effRange / 262144 : 1;
      const rangeFloor = 400 * rangeScale * rangeScale;

      if (optVar !== undefined && Number.isFinite(optVar) && optVar > 0) {
        sigma0Sq[d] = optVar;
      } else {
        let estVar = rangeFloor;
        if (dimIndices) {
          const col = detCols[d];
          const dimVals = new Float64Array(dimIndices.length);
          for (let i = 0; i < dimIndices.length; i++) dimVals[i] = col[dimIndices[i]];
          dimVals.sort();
          const med = quantileOfSorted(dimVals, 0.5);
          if (Number.isFinite(med) && Math.abs(med) < effRange * 0.05) {
            const absDevs = new Float64Array(dimVals.length);
            for (let i = 0; i < dimVals.length; i++) absDevs[i] = Math.abs(dimVals[i] - med);
            absDevs.sort();
            const rsd = 1.4826 * quantileOfSorted(absDevs, 0.5);
            const empVar = rsd * rsd;
            if (Number.isFinite(empVar) && empVar > estVar) {
              estVar = Math.min(empVar, (effRange * 0.05) ** 2);
            }
          }
        }
        sigma0Sq[d] = estVar;
      }

      const optGain = options?.detectorGains?.[d];
      gains[d] = optGain !== undefined && Number.isFinite(optGain) && optGain > 0 ? optGain : 1;
    }

    const y = new Float64Array(D);
    const muBuf = new Float64Array(D);
    const sqrtW = new Float64Array(D);
    const Rbuf = new Float64Array(D * F);
    const rhsBuf = new Float64Array(D);
    const vBuf = new Float64Array(D);
    const x0 = new Float64Array(F);
    const x = new Float64Array(F);

    for (let e = 0; e < n; e++) {
      let finiteD = 0;
      for (let d = 0; d < D; d++) {
        const yd = detCols[d][e];
        y[d] = yd;
        if (Number.isFinite(yd)) finiteD++;
      }

      if (finiteD === D) {
        for (let f = 0; f < F; f++) {
          let s = 0;
          const off = f * D;
          for (let d = 0; d < D; d++) s += P[off + d] * y[d];
          x0[f] = Number.isFinite(s) ? s : 0;
        }
        let maxWeightedMu = 0;
        for (let d = 0; d < D; d++) {
          let mu = 0;
          const mOff = d * F;
          for (let f = 0; f < F; f++) mu += Mflat[mOff + f] * x0[f];
          const muPos = mu > 0 ? mu : 0;
          muBuf[d] = muPos;
          const gMu = gains[d] * muPos;
          if (gMu > maxWeightedMu) maxWeightedMu = gMu;
        }
        const adaptiveVarFloor = hasExplicitNoiseVar ? 0 : maxWeightedMu * 0.04;
        let maxW = 0;
        for (let d = 0; d < D; d++) {
          const baseVar = sigma0Sq[d] > adaptiveVarFloor ? sigma0Sq[d] : adaptiveVarFloor;
          const wd = 1 / (baseVar + gains[d] * muBuf[d]);
          sqrtW[d] = wd;
          if (wd > maxW) maxW = wd;
        }
        const invMaxW = maxW > 0 ? 1 / maxW : 1;
        for (let d = 0; d < D; d++) {
          sqrtW[d] = Math.sqrt(sqrtW[d] * invMaxW);
        }
        const solved = solveWeightedQrInPlace(Mflat, null, D, F, y, sqrtW, Rbuf, rhsBuf, vBuf, x);
        if (!solved) {
          unobservableEventCount++;
          for (let f = 0; f < F; f++) unmixedCols[f][e] = Number.NaN;
          rmsResiduals[e] = Number.NaN;
          continue;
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
        }
        let maxWeightedMu = 0;
        for (let i = 0; i < m; i++) {
          const d = plan.activeDets[i];
          let mu = 0;
          const mOff = d * F;
          for (let f = 0; f < F; f++) mu += Mflat[mOff + f] * x0[f];
          const muPos = mu > 0 ? mu : 0;
          muBuf[d] = muPos;
          const gMu = gains[d] * muPos;
          if (gMu > maxWeightedMu) maxWeightedMu = gMu;
        }
        const adaptiveVarFloor = hasExplicitNoiseVar ? 0 : maxWeightedMu * 0.04;
        let maxW = 0;
        for (let i = 0; i < m; i++) {
          const d = plan.activeDets[i];
          const baseVar = sigma0Sq[d] > adaptiveVarFloor ? sigma0Sq[d] : adaptiveVarFloor;
          const wd = 1 / (baseVar + gains[d] * muBuf[d]);
          sqrtW[d] = wd;
          if (wd > maxW) maxW = wd;
        }
        const invMaxW = maxW > 0 ? 1 / maxW : 1;
        for (let i = 0; i < m; i++) {
          const d = plan.activeDets[i];
          sqrtW[d] = Math.sqrt(sqrtW[d] * invMaxW);
        }
        const solved = solveWeightedQrInPlace(
          Mflat,
          plan.activeDets,
          m,
          F,
          y,
          sqrtW,
          Rbuf,
          rhsBuf,
          vBuf,
          x,
        );
        if (!solved) {
          unobservableEventCount++;
          for (let f = 0; f < F; f++) unmixedCols[f][e] = Number.NaN;
        } else {
          for (let f = 0; f < F; f++) unmixedCols[f][e] = clampFloat32Finite(x[f]);
        }
        rmsResiduals[e] = Number.NaN;
      } else {
        unobservableEventCount++;
        for (let f = 0; f < F; f++) unmixedCols[f][e] = Number.NaN;
        rmsResiduals[e] = Number.NaN;
      }
    }
  } else {
    // Fast preallocated Lawson-Hanson NNLS per event (zero allocations on finite fast path)
    const y = new Float64Array(D);
    const c = new Float64Array(F);
    const x = new Float64Array(F);
    const scratch = createNnlsScratch(F);

    for (let e = 0; e < n; e++) {
      let finiteD = 0;
      for (let d = 0; d < D; d++) {
        const yd = detCols[d][e];
        y[d] = yd;
        if (Number.isFinite(yd)) finiteD++;
      }

      if (finiteD === D) {
        c.fill(0);
        for (let d = 0; d < D; d++) {
          const yd = y[d];
          const mOff = d * F;
          for (let f = 0; f < F; f++) c[f] += (Mflat[mOff + f] * invSigScale) * yd;
        }
        solveNnlsFromGram(G, c, x, scratch);
        for (let f = 0; f < F; f++) {
          x[f] *= invSigScale;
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
          let redScale = 0;
          for (let i = 0; i < plan.MredFlat.length; i++) {
            const av = Math.abs(plan.MredFlat[i]);
            if (av > redScale) redScale = av;
          }
          const invRedScale = redScale > 0 ? 1 / redScale : 1;
          c.fill(0);
          for (let i = 0; i < m; i++) {
            const yd = y[plan.activeDets[i]];
            const mOff = i * F;
            for (let f = 0; f < F; f++) c[f] += (plan.MredFlat[mOff + f] * invRedScale) * yd;
          }
          solveNnlsFromGram(plan.Gred, c, x, scratch);
          for (let f = 0; f < F; f++) {
            x[f] *= invRedScale;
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
