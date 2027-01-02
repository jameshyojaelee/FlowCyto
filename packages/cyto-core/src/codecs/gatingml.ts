import {
  buildSpectralUnmixingModel,
  invertMatrix,
  invertRectangularUnmixingMatrix,
  isAutofluorescenceName,
} from '../compensation.js';
import {
  factorizeSpdCovariance,
  invertSquareMatrixScaled,
  topologicalSortGates,
} from '../gating.js';
import { forwardTransformValue, inverseTransformValue } from '../transforms.js';
import type {
  BooleanGateNode,
  CompensationMatrix,
  EllipseGateNode,
  GateCoordinateSpace,
  GateNode,
  PolygonGateNode,
  QuadrantGateNode,
  QuadrantRegion,
  RangeGateNode,
  RectangleGateNode,
  SpectralUnmixingModel,
  SpilloverMatrixData,
  TransformSpec,
} from '../types.js';
import {
  escapeXml,
  findChild,
  findChildren,
  findDescendants,
  getAttr,
  parseXml,
  type XmlNode,
} from './xml.js';

export interface GatingMlRatioTransform {
  numerator: string;
  denominator: string;
  A: number;
  B: number;
  C: number;
  boundMin?: number;
  boundMax?: number;
}

export interface GatingMlSpilloverEntry {
  id: string;
  name: string;
  spillover?: SpilloverMatrixData;
  spectralModel?: SpectralUnmixingModel;
  fluorochromeToDetector?: Record<string, string>;
}

export interface ParseGatingMlOptions {
  /**
   * When true (default), throw a descriptive Error if any gate references a missing
   * `parent_id` or missing boolean `gateReference`. Set to `false` to drop unlinked
   * gates and report them via `droppedGateIds` and `warnings`.
   */
  strict?: boolean;
  /**
   * When true, enforce strict ISAC §5.3.3(j) symmetry & Cholesky positive-definiteness on 3D+
   * `<EllipsoidGate>` covariance matrices (throws on asymmetric/indefinite 3D matrices).
   * Defaults to false so legacy official ISAC (`gates1.xml` `Ellipsoid3D`) and Bioconductor
   * (`gates3.xml` `myEllipsoidGate`) 3D compliance gates evaluate with warnings, while non-positive
   * diagonals (`-I`, `diag(1,1,-1)`), singular matrices, and asymmetric/non-PD 2D matrices are ALWAYS rejected.
   */
  strictEllipsoidCovariance?: boolean;
}

export interface WriteGatingMlOptions {
  /** Optional custom compensation / spectrum matrices to serialize as `<transforms:spectrumMatrix>`. */
  spilloverMatrices?: ReadonlyArray<GatingMlSpilloverEntry | CompensationMatrix>;
  /** Alias for `spilloverMatrices` accepting workspace `CompensationMatrix[]` directly. */
  compensationMatrices?: ReadonlyArray<GatingMlSpilloverEntry | CompensationMatrix>;
  /** Optional rectangular spectral unmixing models to serialize as `<transforms:spectrumMatrix>` (ISAC §7.6.2). */
  unmixingModels?: ReadonlyArray<SpectralUnmixingModel>;
  /** Optional explicit `<transforms:fratio>` definitions to serialize. */
  ratioTransforms?: Record<string, GatingMlRatioTransform>;
}

export interface GatingMlDocument {
  gates: GateNode[];
  transforms: Record<string, TransformSpec>;
  spilloverMatrices?: GatingMlSpilloverEntry[];
  unmixingModels?: SpectralUnmixingModel[];
  ratioTransforms?: Record<string, GatingMlRatioTransform>;
  warnings?: string[];
  droppedGateIds?: string[];
}

const COMP_PREFIX_RE = /^(?:FJComp[-_]|Comp[-_]|Unmixed[-_])/i;

function normalizeParentId(parentId: string | null | undefined): string | null {
  if (!parentId || parentId === 'root') return null;
  return parentId;
}

function isTimeChannelName(name: string): boolean {
  return /^(?:time|hdr-?t)$/i.test(name.trim());
}

/**
 * Parse an ISAC Gating-ML 2.0 <transforms:spectrumMatrix> or FlowJo <transforms:spilloverMatrix> XML element.
 */
export function parseSpectrumMatrixNode(node: XmlNode): GatingMlSpilloverEntry | undefined {
  const local = node.localName.toLowerCase();
  if (local === 'spillovermatrix') {
    const id = getAttr(node, 'id') ?? 'gml_comp';
    const name = getAttr(node, 'name') ?? id;
    const rows = findChildren(node, 'spillover');
    if (rows.length === 0) return undefined;

    const paramInfixMap = new Map<string, string>();
    const paramsNode = findChild(node, 'parameters');
    if (paramsNode) {
      for (const pNode of findChildren(paramsNode, 'parameter')) {
        const pName = (getAttr(pNode, 'name') ?? '').trim();
        const infix = (getAttr(pNode, 'userProvidedCompInfix') ?? '').trim();
        if (pName && infix) paramInfixMap.set(pName, infix);
      }
    }

    const rowParams = rows.map((r) => (getAttr(r, 'parameter') ?? '').trim());
    const detectors: string[] = [];
    const detectorIndex = new Map<string, number>();
    for (let rIdx = 0; rIdx < rows.length; rIdx++) {
      const rowNode = rows[rIdx];
      const seenInRow = new Set<string>();
      for (const coeff of findChildren(rowNode, 'coefficient')) {
        const param = (getAttr(coeff, 'parameter') ?? '').trim();
        if (!param) continue;
        if (seenInRow.has(param)) {
          throw new Error(
            `Duplicate detector coefficient "${param}" in <spilloverMatrix> row "${rowParams[rIdx] || rIdx}"`,
          );
        }
        seenInRow.add(param);
        if (!detectorIndex.has(param)) {
          detectorIndex.set(param, detectors.length);
          detectors.push(param);
        }
      }
    }

    const rowSet = new Set(rowParams);
    const sameSquareChannelSet =
      detectors.length === rowParams.length &&
      rowParams.length > 0 &&
      detectors.every((d) => rowSet.has(d));
    const spectralAttr = (getAttr(node, 'spectral') ?? '').trim().toLowerCase();
    const isSpectralFlag = spectralAttr === '1' || spectralAttr === 'true';
    const isRectangular =
      detectors.length > rowParams.length ||
      (!sameSquareChannelSet && detectors.length >= rowParams.length && detectors.length > 0);

    if (isRectangular || (isSpectralFlag && detectors.length >= rowParams.length && detectors.length > 0)) {
      const seenLabels = new Map<string, number>();
      const endmembers = rows.map((r, idx) => {
        const rowParam = rowParams[idx];
        const rawLabel =
          (getAttr(r, 'userProvidedCompInfix') ?? paramInfixMap.get(rowParam) ?? '').trim() ||
          rowParam ||
          `Endmember_${idx + 1}`;
        const count = seenLabels.get(rawLabel) ?? 0;
        seenLabels.set(rawLabel, count + 1);
        return count === 0 ? rawLabel : `${rawLabel}_${count + 1}`;
      });
      const D = detectors.length;
      const F = endmembers.length;
      const signatures: number[][] = Array.from({ length: D }, () => new Array<number>(F).fill(0));
      rows.forEach((rowNode, fIdx) => {
        for (const coeff of findChildren(rowNode, 'coefficient')) {
          const param = (getAttr(coeff, 'parameter') ?? '').trim();
          const val = Number.parseFloat(getAttr(coeff, 'value') ?? '0');
          const dIdx = detectorIndex.get(param);
          if (dIdx !== undefined && Number.isFinite(val)) {
            signatures[dIdx][fIdx] = val;
          }
        }
      });
      const algo = (getAttr(node, 'weightOptAlgorithmType') ?? '').trim().toUpperCase();
      const method: 'ols' | 'wls' | 'nnls' = algo.includes('WLS')
        ? 'wls'
        : algo.includes('NNLS')
          ? 'nnls'
          : 'ols';
      const spectralModel = buildSpectralUnmixingModel({
        id,
        name,
        detectors,
        endmembers,
        signatures,
        method,
      });
      return { id, name, spectralModel };
    }

    const channels = rowParams;
    const colIndex = new Map(channels.map((c, i) => [c, i]));
    const n = channels.length;
    const matrix: number[][] = Array.from({ length: n }, (_, r) =>
      Array.from({ length: n }, (_, c) => (r === c ? 1 : 0)),
    );
    rows.forEach((rowNode, rIdx) => {
      for (const coeff of findChildren(rowNode, 'coefficient')) {
        const param = (getAttr(coeff, 'parameter') ?? '').trim();
        const val = Number.parseFloat(getAttr(coeff, 'value') ?? '0');
        const cIdx = colIndex.get(param);
        if (cIdx !== undefined && Number.isFinite(val)) {
          matrix[rIdx][cIdx] = val;
        }
      }
    });
    return {
      id,
      name,
      spillover: { channels, matrix, sourceKeyword: 'imported' },
    };
  }

  if (local === 'spectrummatrix') {
    const id = getAttr(node, 'id') ?? 'spectrum_comp';
    const name = getAttr(node, 'name') ?? id;
    const fluorNode = findChild(node, 'fluorochromes');
    const detNode = findChild(node, 'detectors');
    const extractNames = (container: XmlNode | undefined): string[] => {
      if (!container) return [];
      const names: string[] = [];
      for (const ch of container.children) {
        const l = ch.localName.toLowerCase();
        if (l === 'fcs-dimension' || l === 'parameter' || l === 'new-dimension') {
          const nm = (getAttr(ch, 'name') ?? '').trim();
          if (nm) names.push(nm);
        }
      }
      return names;
    };
    const fluorochromes = extractNames(fluorNode);
    const detectors = extractNames(detNode);
    const specRows = findChildren(node, 'spectrum');
    if (specRows.length === 0) return undefined;

    const matrix: number[][] = [];
    for (const row of specRows) {
      const coeffs = findChildren(row, 'coefficient');
      const vals: number[] = [];
      for (const c of coeffs) {
        const v = Number.parseFloat(getAttr(c, 'value') ?? '0');
        vals.push(Number.isFinite(v) ? v : 0);
      }
      if (vals.length > 0) matrix.push(vals);
    }
    const nRows = matrix.length;
    if (nRows === 0) return undefined;
    const nCols = matrix[0].length;
    const uniformCols = matrix.every((r) => r.length === nCols);

    const invAttr = (getAttr(node, 'matrix-inverted-already') ?? '').trim().toLowerCase();
    const isInvertedAlready = invAttr === 'true' || invAttr === '1';

    // Rectangular N x M (or M x N) spectral unmixing matrix OR square N x N spectral matrix
    // containing an Autofluorescence endmember (or explicit spectral="1") -> emit SpectralUnmixingModel
    const isRectangular =
      (detectors.length > 0 && fluorochromes.length > 0 && detectors.length !== fluorochromes.length) ||
      (uniformCols && nCols !== nRows);
    const hasAutofluorescenceFluor = fluorochromes.some((f) => isAutofluorescenceName(f));
    const spectralAttr = (getAttr(node, 'spectral') ?? '').trim().toLowerCase();
    const isSpectralFlag = spectralAttr === '1' || spectralAttr === 'true';
    const isSpectralModel = uniformCols && (isRectangular || hasAutofluorescenceFluor || isSpectralFlag);

    if (isSpectralModel) {
      let detNames: string[];
      let endNames: string[];
      let rawSignatures: number[][]; // [D][F]

      if (nRows === fluorochromes.length && nCols === detectors.length && detectors.length >= fluorochromes.length) {
        // Standard Gating-ML 2.0 layout: N fluorochrome rows x M detector columns -> transpose to [M][N]
        detNames = detectors;
        endNames = fluorochromes;
        rawSignatures = Array.from({ length: nCols }, (_, d) =>
          Array.from({ length: nRows }, (_, f) => matrix[f][d]),
        );
      } else if (nRows === detectors.length && nCols === fluorochromes.length && detectors.length >= fluorochromes.length) {
        // Transposed layout: M detector rows x N fluorochrome columns -> already [M][N]
        detNames = detectors;
        endNames = fluorochromes;
        rawSignatures = matrix.map((r) => [...r]);
      } else if (nCols > nRows) {
        detNames =
          detectors.length === nCols
            ? detectors
            : Array.from({ length: nCols }, (_, i) => `Det_${i + 1}`);
        endNames =
          fluorochromes.length === nRows
            ? fluorochromes
            : Array.from({ length: nRows }, (_, i) => `Fluor_${i + 1}`);
        rawSignatures = Array.from({ length: nCols }, (_, d) =>
          Array.from({ length: nRows }, (_, f) => matrix[f][d]),
        );
      } else {
        detNames =
          detectors.length === nRows
            ? detectors
            : Array.from({ length: nRows }, (_, i) => `Det_${i + 1}`);
        endNames =
          fluorochromes.length === nCols
            ? fluorochromes
            : Array.from({ length: nCols }, (_, i) => `Fluor_${i + 1}`);
        rawSignatures = matrix.map((r) => [...r]);
      }

      // Per ISAC Gating-ML 2.0 §6.6, matrix-inverted-already="true" stores the unmixing matrix
      // W (F x D, x = W*y) rather than forward emission signatures M (D x F). Recover M = W^+
      // so M^+ = W and unmixSpectral computes W*y instead of double-inverting to M^T*y!
      let signatures: number[][];
      if (isInvertedAlready) {
        const D = rawSignatures.length;
        const F = rawSignatures[0]?.length ?? 0;
        const W = Array.from({ length: F }, (_, f) =>
          Array.from({ length: D }, (_, d) => rawSignatures[d][f]),
        );
        signatures = invertRectangularUnmixingMatrix(W);
      } else {
        signatures = rawSignatures;
      }

      const spectralModel = buildSpectralUnmixingModel({
        id,
        name,
        detectors: detNames,
        endmembers: endNames,
        signatures,
        method: 'ols',
      });
      return { id, name, spectralModel };
    }

    const n = nRows;
    let spilloverMatrix = matrix;
    if (isInvertedAlready && matrix.every((r) => r.length === n)) {
      try {
        spilloverMatrix = invertMatrix(matrix);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Invalid <spectrumMatrix> "${id}" (matrix-inverted-already="true"): matrix is singular or non-invertible (${msg})`,
        );
      }
    }
    const channels =
      detectors.length === n
        ? detectors
        : fluorochromes.length === n
          ? fluorochromes
          : detectors.length > 0
            ? detectors
            : fluorochromes;
    if (channels.length === 0) return undefined;

    // If a valid invertible square <spectrumMatrix> has permuted fluorochrome/detector order
    // yielding non-positive diagonal entries (e.g. [[0, 1], [1, 0]] with fluorochromes [PE, FITC],
    // detectors [FL1-A, FL2-A]), permute rows (and fluorochrome labels together) so every diagonal
    // entry is strictly positive while preserving the exact linear map y = S^T f and fluorochromeToDetector.
    let alignedFluors = fluorochromes.length === n ? [...fluorochromes] : [];
    if (
      spilloverMatrix.length === n &&
      spilloverMatrix.every((r) => r.length === n) &&
      spilloverMatrix.some((r, i) => !(r[i] > 0))
    ) {
      // Find a bijection perm[col] = row such that spilloverMatrix[row][col] > 0 (preferring largest entries)
      const colMatch = new Array<number>(n).fill(-1);
      const rowMatch = new Array<number>(n).fill(-1);
      const rowOrderForCol = Array.from({ length: n }, (_, c) =>
        Array.from({ length: n }, (_, r) => r)
          .filter((r) => spilloverMatrix[r][c] > 0)
          .sort((a, b) => spilloverMatrix[b][c] - spilloverMatrix[a][c]),
      );
      const tryAugment = (c: number, visited: boolean[]): boolean => {
        for (const r of rowOrderForCol[c]) {
          if (visited[r]) continue;
          visited[r] = true;
          if (rowMatch[r] === -1 || tryAugment(rowMatch[r], visited)) {
            rowMatch[r] = c;
            colMatch[c] = r;
            return true;
          }
        }
        return false;
      };
      let matched = 0;
      for (let c = 0; c < n; c++) {
        if (tryAugment(c, new Array<boolean>(n).fill(false))) matched++;
      }
      if (matched === n) {
        spilloverMatrix = colMatch.map((r) => spilloverMatrix[r]);
        if (alignedFluors.length === n) {
          alignedFluors = colMatch.map((r) => alignedFluors[r]);
        }
      }
    }

    const fluorochromeToDetector: Record<string, string> = Object.create(null);
    if (alignedFluors.length === detectors.length && alignedFluors.length > 0) {
      for (let i = 0; i < alignedFluors.length; i++) {
        fluorochromeToDetector[alignedFluors[i]] = detectors[i];
      }
    }

    return {
      id,
      name,
      spillover: { channels, matrix: spilloverMatrix, sourceKeyword: 'imported' },
      ...(Object.keys(fluorochromeToDetector).length > 0 ? { fluorochromeToDetector } : {}),
    };
  }

  return undefined;
}

function lookupChannelTransform(
  transforms: Record<string, TransformSpec> | undefined,
  channelName: string,
): { id: string; spec: TransformSpec } | undefined {
  if (!transforms) return undefined;
  if (Object.prototype.hasOwnProperty.call(transforms, channelName)) {
    return { id: channelName, spec: transforms[channelName] };
  }
  const stripped = channelName.replace(COMP_PREFIX_RE, '');
  if (stripped && Object.prototype.hasOwnProperty.call(transforms, stripped)) {
    return { id: stripped, spec: transforms[stripped] };
  }
  const compPrefixed = `Comp-${stripped}`;
  if (Object.prototype.hasOwnProperty.call(transforms, compPrefixed)) {
    return { id: compPrefixed, spec: transforms[compPrefixed] };
  }
  const fjPrefixed = `FJComp-${stripped}`;
  if (Object.prototype.hasOwnProperty.call(transforms, fjPrefixed)) {
    return { id: fjPrefixed, spec: transforms[fjPrefixed] };
  }
  return undefined;
}

/** Convert (rx, ry, angleRad) to 2x2 symmetric covariance matrix [[c00, c01], [c10, c11]] */
export function ellipseToCovariance(
  rx: number,
  ry: number,
  angleRad: number,
): [[number, number], [number, number]] {
  const cos = Math.cos(angleRad);
  const sin = Math.sin(angleRad);
  const rx2 = rx * rx;
  const ry2 = ry * ry;
  const c00 = cos * cos * rx2 + sin * sin * ry2;
  const c11 = sin * sin * rx2 + cos * cos * ry2;
  const c01 = cos * sin * (rx2 - ry2);
  return [
    [c00, c01],
    [c01, c11],
  ];
}

/** Decompose 2x2 symmetric positive-definite covariance matrix (scaled by distanceSquare) into (rx, ry, angleRad) */
export function covarianceToEllipse(
  c00: number,
  c01: number,
  c11: number,
  distanceSquare = 1,
): { rx: number; ry: number; angleRad: number } {
  const trace = c00 + c11;
  const diff = c00 - c11;
  const disc = Math.sqrt(Math.max(0, diff * diff + 4 * c01 * c01));
  const lam1 = Math.max(1e-12, 0.5 * (trace + disc) * distanceSquare);
  const lam2 = Math.max(1e-12, 0.5 * (trace - disc) * distanceSquare);
  const angleRad = 0.5 * Math.atan2(2 * c01, diff);
  return {
    rx: Math.sqrt(lam1),
    ry: Math.sqrt(lam2),
    angleRad,
  };
}

/** ISAC Gating-ML 2.0 §6.4 exact fasinh conversion: M = asinh(T / c) / ln(10). */
export function fasinhCofactorToM(T: number, cofactor: number): number {
  const safeT = Number.isFinite(T) && T > 0 ? T : 10000;
  const safeC = Number.isFinite(cofactor) && cofactor > 0 ? cofactor : 5;
  return Math.asinh(safeT / safeC) / Math.LN10;
}

/** ISAC Gating-ML 2.0 §6.4 exact fasinh inverse conversion: c = T / sinh(M * ln(10)). */
export function fasinhMToCofactor(T: number, M: number): number {
  const safeT = Number.isFinite(T) && T > 0 ? T : 10000;
  const safeM = Number.isFinite(M) && M > 0 ? Math.min(M, 300) : 4.5;
  const cf = safeT / Math.sinh(safeM * Math.LN10);
  return Number.isFinite(cf) && cf > 0 ? cf : 5;
}

/** Convert FlowCyto arcsinh min (data units) into ISAC Gating-ML 2.0 fasinh A (>= 0 negative decades). */
export function fasinhMinToA(cofactor: number, min?: number): number {
  const safeC = Number.isFinite(cofactor) && cofactor > 0 ? cofactor : 5;
  if (min === undefined || !Number.isFinite(min) || min >= 0) return 0;
  const a = Math.asinh(-min / safeC) / Math.LN10;
  return Number.isFinite(a) && a > 0 ? a : 0;
}

/** Convert ISAC Gating-ML 2.0 fasinh A (>= 0 negative decades) into FlowCyto arcsinh min (data units). */
export function fasinhAToMin(cofactor: number, A: number): number {
  const safeC = Number.isFinite(cofactor) && cofactor > 0 ? cofactor : 5;
  if (!Number.isFinite(A) || A <= 0) return 0;
  const clampedA = Math.min(A, 150);
  const minVal = -safeC * Math.sinh(clampedA * Math.LN10);
  return Number.isFinite(minVal) ? minVal : 0;
}

/**
 * Convert Logicle W (decades) into FlowJo v10 negative width-basis: width = -10^(2*W).
 * Matches FlowJo v10, FlowKit (`WSPBiexTransform`), and CytoML (`flowjo_biexp`), where
 * width-basis is independent of T (`maxRange`) and M (`pos`).
 */
export function logicleWToFlowJoWidth(_T: number, W: number, M: number): number {
  const safeM = Number.isFinite(M) && M > 0 ? M : 4.5;
  const safeW = Number.isFinite(W) && W >= 0 ? Math.min(W, safeM / 2) : 0.5;
  const val = -Math.pow(10, 2 * safeW);
  return Number.isFinite(val) ? val : -10;
}

export function normalizeLogicleParams(
  rawT: number,
  rawW: number,
  rawM: number,
  rawA: number,
): { T: number; W: number; M: number; A: number } {
  const T = Number.isFinite(rawT) && rawT > 0 ? rawT : 262144;
  const M = Math.max(1e-9, Math.min(150, Number.isFinite(rawM) && rawM > 0 ? rawM : 4.5));
  const maxW = M / 2;
  let W: number;
  if (!Number.isFinite(rawW)) {
    W = Math.min(0.5, maxW);
  } else if (rawW < 0) {
    // Exact FlowJo / FlowKit / CytoML biexponential width-basis conversion:
    // W = log10(|widthBasis|) / 2 (independent of T and M; 0 when |widthBasis| <= 1).
    const absW = Math.abs(rawW);
    W = absW > 1 ? Math.max(0, Math.min(maxW, Math.log10(absW) / 2)) : 0;
  } else {
    W = Math.max(0, Math.min(maxW, rawW));
  }
  const minA = W === 0 ? 0 : -W;
  const maxA = Math.max(minA, Math.min(M - 2 * W, 150 - M));
  let A = Number.isFinite(rawA) ? rawA : 0;
  A = Math.max(minA, Math.min(maxA, A));
  return { T, W, M, A };
}

/**
 * Validate ISAC Gating-ML 2.0 §6.5 Hyperlog parameters strictly without mutating valid
 * small W (e.g. W = 1e-8) or silently rewriting invalid W <= 0 / out-of-range A.
 */
export function normalizeHyperlogParams(
  rawT: number,
  rawW: number,
  rawM: number,
  rawA: number,
): { T: number; W: number; M: number; A: number } {
  if (!Number.isFinite(rawT) || !(rawT > 0)) {
    throw new Error(`Invalid Hyperlog parameter T=${rawT}: must be finite and > 0`);
  }
  if (!Number.isFinite(rawM) || !(rawM > 0) || rawM > 150) {
    throw new Error(`Invalid Hyperlog parameter M=${rawM}: must be finite and in (0, 150]`);
  }
  if (!Number.isFinite(rawW) || !(rawW > 0)) {
    throw new Error(`Invalid Hyperlog parameter W=${rawW}: must be finite and > 0`);
  }
  if (2 * rawW > rawM) {
    throw new Error(`Invalid Hyperlog parameters: 2*W (${2 * rawW}) must be <= M (${rawM})`);
  }
  if (!Number.isFinite(rawA) || rawA < -rawW || rawA > rawM - 2 * rawW) {
    throw new Error(
      `Invalid Hyperlog parameter A=${rawA}: must be finite and in [-W, M - 2*W] = [${-rawW}, ${rawM - 2 * rawW}]`,
    );
  }
  if ((rawM + rawA) * Math.LN10 > 350) {
    throw new Error(
      `Invalid Hyperlog parameters: M + A (${rawM + rawA}) would overflow floating-point exponentials`,
    );
  }
  return { T: rawT, W: rawW, M: rawM, A: rawA };
}

function formatTransformBoundAttrs(
  boundMin: number | undefined,
  boundMax: number | undefined,
): string {
  let attrs = '';
  if (boundMin !== undefined && Number.isFinite(boundMin)) {
    attrs += ` transforms:boundMin="${boundMin}"`;
  }
  if (boundMax !== undefined && Number.isFinite(boundMax)) {
    attrs += ` transforms:boundMax="${boundMax}"`;
  }
  return attrs;
}

function serializeTransformElement(id: string, spec: TransformSpec, indent = '  '): string {
  const eId = escapeXml(id);
  const boundAttrs = formatTransformBoundAttrs(spec.boundMin, spec.boundMax);
  const wrapChild = (tag: string, attrs: string, customParts: string[] = []): string =>
    customParts.length > 0
      ? `${indent}  <transforms:${tag} ${attrs}>\n${indent}    <data-type:custom_info>${customParts.join('')}</data-type:custom_info>\n${indent}  </transforms:${tag}>`
      : `${indent}  <transforms:${tag} ${attrs}/>`;
  switch (spec.type) {
    case 'logicle':
      return `${indent}<transforms:transformation transforms:id="${eId}"${boundAttrs}>
${wrapChild('logicle', `transforms:T="${spec.T}" transforms:W="${spec.W}" transforms:M="${spec.M}" transforms:A="${spec.A}"`)}
${indent}</transforms:transformation>`;
    case 'hyperlog':
      return `${indent}<transforms:transformation transforms:id="${eId}"${boundAttrs}>
${wrapChild('hyperlog', `transforms:T="${spec.T}" transforms:W="${spec.W}" transforms:M="${spec.M}" transforms:A="${spec.A}"`)}
${indent}</transforms:transformation>`;
    case 'arcsinh': {
      const isUnnormalized = spec.min === undefined && spec.max === undefined;
      const T = spec.max !== undefined && Number.isFinite(spec.max) && spec.max > 0 ? spec.max : 10000;
      const M = Math.max(1e-9, fasinhCofactorToM(T, spec.cofactor));
      const A = fasinhMinToA(spec.cofactor, spec.min);
      const customParts: string[] = [];
      if (isUnnormalized) {
        customParts.push('<flowcyto:arcsinhUnnormalized>true</flowcyto:arcsinhUnnormalized>');
        customParts.push(`<flowcyto:cofactor>${spec.cofactor}</flowcyto:cofactor>`);
      } else if (spec.min !== undefined && Number.isFinite(spec.min) && spec.min > 0) {
        customParts.push(`<flowcyto:arcsinhMin>${spec.min}</flowcyto:arcsinhMin>`);
      }
      return `${indent}<transforms:transformation transforms:id="${eId}"${boundAttrs}>
${wrapChild('fasinh', `transforms:T="${T}" transforms:M="${M}" transforms:A="${A}"`, customParts)}
${indent}</transforms:transformation>`;
    }
    case 'linear': {
      const rawMin = spec.min ?? 0;
      const rawMax = spec.max ?? 262144;
      const gain =
        spec.gain !== undefined && Number.isFinite(spec.gain) && spec.gain > 0 ? spec.gain : 1;
      const customParts: string[] = [];
      let safeT: number;
      let safeA: number;
      if (Number.isFinite(rawMax) && rawMax > 0) {
        safeT = rawMax;
        const rawA = Number.isFinite(rawMin) ? -rawMin : 0;
        safeA = Object.is(rawA, -0) ? 0 : rawA;
      } else {
        // ISAC Transformations.v2.0.xsd requires flin transforms:T > 0 (PFloat64_Type).
        const span = rawMax - rawMin;
        safeT = Number.isFinite(span) && span > 0 ? span : 262144;
        const rawA = Number.isFinite(rawMin) ? -rawMin : 0;
        safeA = Object.is(rawA, -0) ? 0 : rawA;
        if (Number.isFinite(rawMin)) {
          customParts.push(`<flowcyto:linearMin>${rawMin}</flowcyto:linearMin>`);
        }
        if (Number.isFinite(rawMax)) {
          customParts.push(`<flowcyto:linearMax>${rawMax}</flowcyto:linearMax>`);
        }
      }
      if (gain !== 1) {
        customParts.push(`<flowcyto:linearGain>${gain}</flowcyto:linearGain>`);
      }
      return `${indent}<transforms:transformation transforms:id="${eId}"${boundAttrs}>
${wrapChild('flin', `transforms:T="${safeT}" transforms:A="${safeA}"`, customParts)}
${indent}</transforms:transformation>`;
    }
    case 'log10': {
      const maxD = spec.maxDecade ?? 5.5;
      const minD = spec.minDecade ?? 0;
      const rawT = Math.pow(10, maxD);
      const rawM = maxD - minD;
      const safeT = Number.isFinite(rawT) && rawT > 0 ? rawT : 262144;
      const safeM = Number.isFinite(rawM) && rawM > 0 ? rawM : 4.5;
      return `${indent}<transforms:transformation transforms:id="${eId}"${boundAttrs}>
${wrapChild('flog', `transforms:T="${safeT}" transforms:M="${safeM}"`)}
${indent}</transforms:transformation>`;
    }
  }
}

function serializeRatioTransformElement(
  id: string,
  ratio: GatingMlRatioTransform,
  indent = '  ',
): string {
  const eId = escapeXml(id);
  const boundAttrs = formatTransformBoundAttrs(ratio.boundMin, ratio.boundMax);
  return `${indent}<transforms:transformation transforms:id="${eId}"${boundAttrs}>
${indent}  <transforms:fratio transforms:A="${ratio.A}" transforms:B="${ratio.B}" transforms:C="${ratio.C}">
${indent}    <data-type:fcs-dimension data-type:name="${escapeXml(ratio.numerator)}"/>
${indent}    <data-type:fcs-dimension data-type:name="${escapeXml(ratio.denominator)}"/>
${indent}  </transforms:fratio>
${indent}</transforms:transformation>`;
}

function encodeFratioChannelToken(name: string): string {
  return name.replace(/%/g, '%25').replace(/,/g, '%2C');
}

function decodeFratioChannelToken(token: string): string {
  return token.replace(/%2C/gi, ',').replace(/%25/g, '%');
}

function formatFratioChannelString(r: GatingMlRatioTransform, num?: string, den?: string): string {
  const nTok = encodeFratioChannelToken(num ?? r.numerator);
  const dTok = encodeFratioChannelToken(den ?? r.denominator);
  if (r.boundMin !== undefined || r.boundMax !== undefined) {
    return `fratio(${nTok},${dTok},${r.A},${r.B},${r.C},${r.boundMin ?? ''},${r.boundMax ?? ''})`;
  }
  return `fratio(${nTok},${dTok},${r.A},${r.B},${r.C})`;
}

function parseFratioString(channel: string): GatingMlRatioTransform | null {
  const trimmed = channel.trim();
  if (!trimmed.startsWith('fratio(') || !trimmed.endsWith(')')) return null;
  const parts = trimmed.slice(7, -1).split(',');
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
    if (parts[5].trim().length > 0) {
      const v = Number.parseFloat(parts[5]);
      if (Number.isFinite(v)) boundMin = v;
    }
    if (parts[6].trim().length > 0) {
      const v = Number.parseFloat(parts[6]);
      if (Number.isFinite(v)) boundMax = v;
    }
  }
  return {
    numerator,
    denominator,
    A,
    B,
    C,
    ...(boundMin !== undefined ? { boundMin } : {}),
    ...(boundMax !== undefined ? { boundMax } : {}),
  };
}

function serializeSpectralUnmixingMatrixElement(
  model: SpectralUnmixingModel,
  safeId: string,
  indent = '  ',
): { xml: string; id: string; detToFluor: Map<string, string> } | null {
  const endmembers = model.endmembers;
  const detectors = model.detectors;
  const sigs = model.signatures; // [D][F]
  if (
    !safeId ||
    !Array.isArray(endmembers) ||
    endmembers.length < 2 ||
    !Array.isArray(detectors) ||
    detectors.length < 2 ||
    !Array.isArray(sigs) ||
    sigs.length !== detectors.length
  ) {
    return null;
  }
  const F = endmembers.length;
  const D = detectors.length;
  const fluorXml = endmembers
    .map((f) => `${indent}    <data-type:fcs-dimension data-type:name="${escapeXml(f)}"/>`)
    .join('\n');
  const detXml = detectors
    .map((d) => `${indent}    <data-type:fcs-dimension data-type:name="${escapeXml(d)}"/>`)
    .join('\n');
  // ISAC Gating-ML 2.0 §7.6.2: F fluorochrome rows x D detector columns
  const specXml = endmembers
    .map((_, f) => {
      const coeffs = Array.from({ length: D }, (__, d) => {
        const v = sigs[d]?.[f] ?? 0;
        return `${indent}    <transforms:coefficient transforms:value="${Number.isFinite(v) ? v : 0}"/>`;
      }).join('\n');
      return `${indent}  <transforms:spectrum>\n${coeffs}\n${indent}  </transforms:spectrum>`;
    })
    .join('\n');

  const xml = `${indent}<transforms:spectrumMatrix transforms:id="${escapeXml(safeId)}">
${indent}  <transforms:fluorochromes>
${fluorXml}
${indent}  </transforms:fluorochromes>
${indent}  <transforms:detectors>
${detXml}
${indent}  </transforms:detectors>
${specXml}
${indent}</transforms:spectrumMatrix>`;

  return { xml, id: safeId, detToFluor: new Map<string, string>() };
}

function serializeSpectrumMatrixElement(
  entry: GatingMlSpilloverEntry | CompensationMatrix,
  safeId?: string,
  indent = '  ',
): { xml: string; id: string; detToFluor: Map<string, string> } | null {
  const id = (safeId ?? entry.id)?.trim();
  if (!id) return null;
  const isGmlEntry = !Array.isArray(entry.spillover);
  if (isGmlEntry && !(entry as GatingMlSpilloverEntry).spillover) {
    const sm = (entry as GatingMlSpilloverEntry).spectralModel;
    return sm ? serializeSpectralUnmixingMatrixElement(sm, id, indent) : null;
  }
  const detectors: string[] = isGmlEntry
    ? (entry as GatingMlSpilloverEntry).spillover!.channels
    : (entry as CompensationMatrix).channels;
  const matrix: number[][] = isGmlEntry
    ? (entry as GatingMlSpilloverEntry).spillover!.matrix
    : (entry as CompensationMatrix).spillover;
  if (!Array.isArray(detectors) || detectors.length < 2 || !Array.isArray(matrix) || matrix.length === 0) {
    return null;
  }

  const detSet = new Set(detectors);
  const existingDetToFluor = new Map<string, string>();
  if ('fluorochromeToDetector' in entry && entry.fluorochromeToDetector) {
    for (const [fluor, det] of Object.entries(entry.fluorochromeToDetector)) {
      if (fluor && det && !detSet.has(fluor)) {
        existingDetToFluor.set(det, fluor);
      }
    }
  }

  const usedFluor = new Set<string>();
  const fluorochromes: string[] = [];
  const detToFluor = new Map<string, string>();
  for (let i = 0; i < matrix.length; i++) {
    const det = detectors[i] ?? `Det_${i + 1}`;
    let fluor = existingDetToFluor.get(det);
    if (!fluor || detSet.has(fluor) || usedFluor.has(fluor)) {
      fluor = det.startsWith('Comp-') ? `Fluor-${det}` : `Comp-${det}`;
      let suffix = 2;
      while (detSet.has(fluor) || usedFluor.has(fluor)) {
        fluor = `Fluor_${i + 1}_${suffix++}`;
      }
    }
    usedFluor.add(fluor);
    fluorochromes.push(fluor);
    if (detectors[i]) detToFluor.set(detectors[i], fluor);
  }
  if (fluorochromes.length < 2) return null;

  const fluorXml = fluorochromes
    .map((f) => `${indent}    <data-type:fcs-dimension data-type:name="${escapeXml(f)}"/>`)
    .join('\n');
  const detXml = detectors
    .map((d) => `${indent}    <data-type:fcs-dimension data-type:name="${escapeXml(d)}"/>`)
    .join('\n');
  const specXml = matrix
    .map(
      (row) =>
        `${indent}  <transforms:spectrum>\n${row
          .map((v) => `${indent}    <transforms:coefficient transforms:value="${Number.isFinite(v) ? v : 0}"/>`)
          .join('\n')}\n${indent}  </transforms:spectrum>`,
    )
    .join('\n');

  const xml = `${indent}<transforms:spectrumMatrix transforms:id="${escapeXml(id)}">
${indent}  <transforms:fluorochromes>
${fluorXml}
${indent}  </transforms:fluorochromes>
${indent}  <transforms:detectors>
${detXml}
${indent}  </transforms:detectors>
${specXml}
${indent}</transforms:spectrumMatrix>`;

  return { xml, id, detToFluor };
}

const XML_NCNAME_RE = /^[A-Za-z_][A-Za-z0-9._-]*$/;

function sanitizeXmlNcName(raw: string, fallbackPrefix = 'id_'): string {
  const trimmed = raw.trim();
  if (XML_NCNAME_RE.test(trimmed)) return trimmed;
  let cleaned = trimmed.replace(/[^A-Za-z0-9._-]/g, '_');
  if (!cleaned || !/^[A-Za-z_]/.test(cleaned)) {
    cleaned = `${fallbackPrefix}${cleaned}`;
  }
  return cleaned;
}

export interface SerializeGateOptions {
  transforms?: Record<string, TransformSpec>;
  mode?: 'gatingml' | 'wsp';
  /** Optional map of TransformSpec key -> emitted transformation ID for gating:transformation-ref */
  transformRefIds?: Map<string, string>;
  /** Optional map of (compRef + '::' + fratio channel) or fratio channel -> emitted ratio transformation ID */
  ratioRefIds?: Map<string, string>;
  /** Optional map of emitted spectrumMatrix ID -> (detector name -> fluorochrome name) */
  spectrumDetToFluor?: Map<string, Map<string, string>>;
  /** Optional map of raw gate ID -> sanitized unique NCName ID */
  gateIdMap?: Map<string, string>;
  /** Optional map of raw quadrant gate ID -> unique wrapper/divider NCName IDs */
  quadIdMap?: Map<string, { qgId: string; dxId: string; dyId: string }>;
  /** Optional map of raw spectrumMatrix ID -> sanitized unique NCName ID */
  matrixIdMap?: Map<string, string>;
  /** Optional FlowJo v10 compensation prefix (e.g. "Comp-") emitted on compensated dimensions in `mode === 'wsp'` */
  wspCompPrefix?: string;
  /** Optional set of stripped channel names belonging to the sample's spillover matrix in `mode === 'wsp'` */
  wspCompChannels?: ReadonlySet<string>;
  /** Optional emitted spilloverMatrix ID (e.g. "comp_1") for `mode === 'wsp'` */
  wspCompMatrixId?: string;
}

function inverseFinite(val: number, spec: TransformSpec): number {
  if (!Number.isFinite(val)) return val;
  return inverseTransformValue(val, spec);
}

function linearScaleSpan(spec: TransformSpec): { min: number; span: number } | undefined {
  if (spec.type !== 'linear') return undefined;
  const min = spec.min ?? 0;
  const max = spec.max ?? 262144;
  const span = max - min;
  if (!Number.isFinite(min) || !Number.isFinite(span) || span === 0) return undefined;
  return { min, span };
}

function isIdentityLinear(spec: TransformSpec | undefined): boolean {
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

function resolveTxRefId(
  spec: TransformSpec | undefined,
  fallbackId: string | undefined,
  transformRefIds?: Map<string, string>,
): string | undefined {
  if (!spec || isIdentityLinear(spec)) return undefined;
  return transformRefIds?.get(JSON.stringify(spec)) ?? fallbackId;
}

function convertGateForExport(
  gate: GateNode,
  options: SerializeGateOptions,
): {
  gate: GateNode;
  isRaw: boolean;
  xTxRef?: string;
  yTxRef?: string;
  flowjoFoci256?: { foci: Array<[number, number]>; edges: Array<[number, number]> };
} {
  if (gate.type === 'boolean') {
    return { gate, isRaw: (gate.coordinateSpace ?? 'raw') === 'raw' };
  }
  const space = gate.coordinateSpace ?? 'display';
  if (space === 'raw') {
    return { gate, isRaw: true };
  }

  const transforms = options.transforms;
  const xFound = gate.xTransform
    ? { id: gate.xChannel, spec: gate.xTransform }
    : lookupChannelTransform(transforms, gate.xChannel);

  const isGmlMode = options.mode !== 'wsp';

  if (gate.type === 'range') {
    if (xFound) {
      // IDENTITY_LINEAR is an exact no-op transform; emit as raw so re-import never applies Logicle fallback
      if (isIdentityLinear(xFound.spec)) {
        return {
          gate: { ...gate, coordinateSpace: 'raw' },
          isRaw: true,
        };
      }
      // Preserve display space + transformation-ref in Gating-ML 2.0 when gate has an explicit transform
      // or is a Time channel (prevents $TIMESTEP loss on roundtrip!)
      if (isGmlMode && (gate.xTransform || isTimeChannelName(gate.xChannel))) {
        return {
          gate,
          isRaw: false,
          xTxRef: resolveTxRefId(xFound.spec, xFound.id, options.transformRefIds),
        };
      }
      const lo = inverseFinite(gate.min, xFound.spec);
      const hi = inverseFinite(gate.max, xFound.spec);
      return {
        gate: {
          ...gate,
          min: Math.min(lo, hi),
          max: Math.max(lo, hi),
          coordinateSpace: 'raw',
        },
        isRaw: true,
      };
    }
    return { gate, isRaw: false };
  }

  const yFound = gate.yTransform
    ? { id: gate.yChannel, spec: gate.yTransform }
    : lookupChannelTransform(transforms, gate.yChannel);

  if (!xFound || !yFound) {
    return { gate, isRaw: false };
  }

  const xTx = xFound.spec;
  const yTx = yFound.spec;
  const hasExplicitAxisTx = Boolean(gate.xTransform || gate.yTransform);
  const hasNonlinearAxis = xTx.type !== 'linear' || yTx.type !== 'linear';

  if (gate.type === 'rectangle') {
    if (
      isGmlMode &&
      (hasExplicitAxisTx ||
        (gate.extraDimensions && gate.extraDimensions.length > 0) ||
        isTimeChannelName(gate.xChannel) ||
        isTimeChannelName(gate.yChannel))
    ) {
      return {
        gate,
        isRaw: false,
        xTxRef: resolveTxRefId(xTx, xFound.id, options.transformRefIds),
        yTxRef: resolveTxRefId(yTx, yFound.id, options.transformRefIds),
      };
    }
    const x1 = inverseFinite(gate.xMin, xTx);
    const x2 = inverseFinite(gate.xMax, xTx);
    const y1 = inverseFinite(gate.yMin, yTx);
    const y2 = inverseFinite(gate.yMax, yTx);
    return {
      gate: {
        ...gate,
        xMin: Math.min(x1, x2),
        xMax: Math.max(x1, x2),
        yMin: Math.min(y1, y2),
        yMax: Math.max(y1, y2),
        coordinateSpace: 'raw',
      },
      isRaw: true,
    };
  }

  if (gate.type === 'quadrant') {
    if (
      isGmlMode &&
      (hasExplicitAxisTx || isTimeChannelName(gate.xChannel) || isTimeChannelName(gate.yChannel))
    ) {
      return {
        gate,
        isRaw: false,
        xTxRef: resolveTxRefId(xTx, xFound.id, options.transformRefIds),
        yTxRef: resolveTxRefId(yTx, yFound.id, options.transformRefIds),
      };
    }
    return {
      gate: {
        ...gate,
        cx: inverseTransformValue(gate.cx, xTx),
        cy: inverseTransformValue(gate.cy, yTx),
        coordinateSpace: 'raw',
      },
      isRaw: true,
    };
  }

  if (gate.type === 'polygon') {
    // In Gating-ML 2.0, preserve display-space polygon coordinates with gating:transformation-ref
    // whenever either axis is nonlinear or the gate carries explicit axis transforms.
    if (isGmlMode && (hasNonlinearAxis || hasExplicitAxisTx)) {
      return {
        gate,
        isRaw: false,
        xTxRef: resolveTxRefId(xTx, xFound.id, options.transformRefIds),
        yTxRef: resolveTxRefId(yTx, yFound.id, options.transformRefIds),
      };
    }
    const bothLinear = xTx.type === 'linear' && yTx.type === 'linear';
    const rawVerts: Array<[number, number]> = [];
    if (bothLinear || options.mode === 'wsp') {
      // FlowJo v10 parses nonlinear polygons back into display space using channel transforms,
      // so exporting exact inverse-transformed vertices preserves 0-event roundtrip fidelity.
      for (const [vx, vy] of gate.vertices) {
        rawVerts.push([inverseTransformValue(vx, xTx), inverseTransformValue(vy, yTx)]);
      }
    } else {
      const segs = 4;
      const nv = gate.vertices.length;
      for (let i = 0; i < nv; i++) {
        const [x0, y0] = gate.vertices[i];
        const [x1, y1] = gate.vertices[(i + 1) % nv];
        for (let s = 0; s < segs; s++) {
          const t = s / segs;
          rawVerts.push([
            inverseTransformValue(x0 + (x1 - x0) * t, xTx),
            inverseTransformValue(y0 + (y1 - y0) * t, yTx),
          ]);
        }
      }
    }
    return {
      gate: {
        ...gate,
        vertices: rawVerts,
        coordinateSpace: 'raw',
      },
      isRaw: true,
    };
  }

  // Ellipse gate
  if (gate.ndEllipsoid) {
    return {
      gate,
      isRaw: false,
      xTxRef: resolveTxRefId(xTx, xFound.id, options.transformRefIds),
      yTxRef: resolveTxRefId(yTx, yFound.id, options.transformRefIds),
    };
  }

  const linX = linearScaleSpan(xTx);
  const linY = linearScaleSpan(yTx);
  if (linX && linY && !(isGmlMode && hasExplicitAxisTx)) {
    // Exact affine covariance transformation: C_raw = diag(sx, sy) * C_disp * diag(sx, sy)
    const [[c00, c01], [, c11]] = ellipseToCovariance(gate.rx, gate.ry, gate.angleRad);
    const sx = linX.span;
    const sy = linY.span;
    const { rx, ry, angleRad } = covarianceToEllipse(
      sx * sx * c00,
      sx * sy * c01,
      sy * sy * c11,
      1,
    );
    return {
      gate: {
        ...gate,
        cx: linX.min + sx * gate.cx,
        cy: linY.min + sy * gate.cy,
        rx,
        ry,
        angleRad,
        coordinateSpace: 'raw',
      },
      isRaw: true,
    };
  }

  if (options.mode === 'wsp') {
    // FlowJo v10 native 256-bin display-space EllipsoidGate (<foci>/<edge>) preserves analytical geometry with 0 drift
    const a = Math.max(gate.rx, gate.ry);
    const b = Math.min(gate.rx, gate.ry);
    const ang = gate.rx >= gate.ry ? gate.angleRad : gate.angleRad + Math.PI / 2;
    const focalC = Math.sqrt(Math.max(0, a * a - b * b));
    const cos = Math.cos(ang);
    const sin = Math.sin(ang);
    const foci: Array<[number, number]> = [
      [(gate.cx + focalC * cos) * 256, (gate.cy + focalC * sin) * 256],
      [(gate.cx - focalC * cos) * 256, (gate.cy - focalC * sin) * 256],
    ];
    const edges: Array<[number, number]> = [
      [(gate.cx + a * cos) * 256, (gate.cy + a * sin) * 256],
      [(gate.cx - a * cos) * 256, (gate.cy - a * sin) * 256],
      [(gate.cx - b * sin) * 256, (gate.cy + b * cos) * 256],
      [(gate.cx + b * sin) * 256, (gate.cy - b * cos) * 256],
    ];
    const allIn256 = [...foci, ...edges].every(
      ([px, py]) => px >= -64 && px <= 320 && py >= -64 && py <= 320,
    );
    if (allIn256) {
      return { gate, isRaw: false, flowjoFoci256: { foci, edges } };
    }
    // Fallback when ellipse extends outside FlowJo's 256-bin window: dense polygon in raw coordinates
    const nPts = 72;
    const pCos = Math.cos(gate.angleRad);
    const pSin = Math.sin(gate.angleRad);
    const vertices: Array<[number, number]> = [];
    for (let i = 0; i < nPts; i++) {
      const th = (2 * Math.PI * i) / nPts;
      const ux = gate.rx * Math.cos(th);
      const uy = gate.ry * Math.sin(th);
      const dx = gate.cx + ux * pCos - uy * pSin;
      const dy = gate.cy + ux * pSin + uy * pCos;
      vertices.push([inverseTransformValue(dx, xTx), inverseTransformValue(dy, yTx)]);
    }
    const polyGate: PolygonGateNode = {
      id: gate.id,
      name: gate.name,
      parentId: gate.parentId,
      type: 'polygon',
      xChannel: gate.xChannel,
      yChannel: gate.yChannel,
      vertices,
      color: gate.color,
      coordinateSpace: 'raw',
      ...(gate.compensationRef ? { compensationRef: gate.compensationRef } : {}),
      ...(gate.xCompensationRef ? { xCompensationRef: gate.xCompensationRef } : {}),
      ...(gate.yCompensationRef ? { yCompensationRef: gate.yCompensationRef } : {}),
      metadata: gate.metadata,
    };
    return { gate: polyGate, isRaw: true };
  }

  // Gating-ML 2.0 nonlinear ellipse: reference transforms via standard gating:transformation-ref
  return {
    gate,
    isRaw: false,
    xTxRef: resolveTxRefId(xTx, xFound.id, options.transformRefIds),
    yTxRef: resolveTxRefId(yTx, yFound.id, options.transformRefIds),
  };
}

export function serializeGatingMlGate(
  gate: GateNode,
  indent = '  ',
  options: SerializeGateOptions = {},
): string {
  const { gate: outGate, isRaw, xTxRef, yTxRef, flowjoFoci256 } = convertGateForExport(gate, options);
  const isWsp = options.mode === 'wsp';
  const mappedGateId = (rawGateId: string): string => options.gateIdMap?.get(rawGateId) ?? rawGateId;
  const id = escapeXml(mappedGateId(outGate.id));
  const normParent = normalizeParentId(outGate.parentId);
  const parentAttr = normParent ? ` gating:parent_id="${escapeXml(mappedGateId(normParent))}"` : '';
  const minAttr = (v: number | undefined): string =>
    v !== undefined && Number.isFinite(v) ? ` gating:min="${v}"` : '';
  const maxAttr = (v: number | undefined): string =>
    v !== undefined && Number.isFinite(v) ? ` gating:max="${v}"` : '';
  const xTxAttr = xTxRef ? ` gating:transformation-ref="${escapeXml(xTxRef)}"` : '';
  const yTxAttr = yTxRef ? ` gating:transformation-ref="${escapeXml(yTxRef)}"` : '';

  const resolveCompRef = (dimCompRef?: string): string | undefined => {
    const raw = dimCompRef ?? outGate.compensationRef;
    if (!raw || raw === 'uncompensated' || raw === 'FCS') return raw;
    if (raw.trim().toLowerCase() === 'uncompensated') return 'uncompensated';
    if (options.matrixIdMap?.has(raw)) return options.matrixIdMap.get(raw)!;
    if (isWsp && options.wspCompMatrixId) return options.wspCompMatrixId;
    return raw;
  };
  const compAttrFor = (dimCompRef?: string): string => {
    const resolved = resolveCompRef(dimCompRef);
    if (isWsp) {
      return resolved && resolved !== 'uncompensated'
        ? ` gating:compensation-ref="${escapeXml(resolved)}"`
        : '';
    }
    return ` gating:compensation-ref="${escapeXml(resolved ?? 'uncompensated')}"`;
  };
  const wspCompPrefix = isWsp ? options.wspCompPrefix : undefined;
  const wspCompChannels =
    wspCompPrefix && options.wspCompChannels && options.wspCompChannels.size > 0
      ? options.wspCompChannels
      : undefined;
  const wspCompChannelsLower = wspCompChannels
    ? new Set(Array.from(wspCompChannels, (ch) => ch.toLowerCase()))
    : undefined;
  const stripWspCompPrefix = (ch: string): string => {
    const trimmed = ch.trim();
    if (wspCompPrefix && trimmed.startsWith(wspCompPrefix)) {
      return trimmed.slice(wspCompPrefix.length);
    }
    return trimmed.replace(COMP_PREFIX_RE, '');
  };
  const isWspCompChannel = (stripped: string): boolean => {
    if (!wspCompChannels) return false;
    return (
      wspCompChannels.has(stripped) ||
      Boolean(wspCompChannelsLower?.has(stripped.toLowerCase()))
    );
  };
  const dimInnerXml = (channel: string, dimCompRef?: string): string => {
    const resolvedComp = resolveCompRef(dimCompRef);
    if (!isWsp && options.ratioRefIds) {
      const compKey = resolvedComp ? `${resolvedComp}::${channel}` : undefined;
      const ratioId = (compKey ? options.ratioRefIds.get(compKey) : undefined) ?? options.ratioRefIds.get(channel);
      if (ratioId) {
        return `<data-type:new-dimension data-type:transformation-ref="${escapeXml(ratioId)}"/>`;
      }
    }
    let outName = channel;
    if (isWsp && wspCompPrefix && wspCompChannels) {
      const stripped = stripWspCompPrefix(channel);
      if (resolvedComp === 'uncompensated') {
        // Explicitly uncompensated: emit bare channel name (never prepend Comp-; strip accidental Comp- if present)
        outName = stripped;
      } else if (isWspCompChannel(stripped)) {
        // Default (undefined) or explicit matrix compensationRef on a spillover channel -> emit Comp-<channel>
        outName = `${wspCompPrefix}${stripped}`;
      }
    } else if (resolvedComp && options.spectrumDetToFluor?.has(resolvedComp)) {
      const mapped = options.spectrumDetToFluor.get(resolvedComp)!.get(channel);
      if (mapped) outName = mapped;
    }
    return `<data-type:fcs-dimension data-type:name="${escapeXml(outName)}"/>`;
  };

  const xCompAttr = compAttrFor(outGate.xCompensationRef);
  const yCompAttr = compAttrFor(outGate.yCompensationRef);

  const ndHasAnyTxRef =
    outGate.type === 'ellipse' &&
    Boolean(
      outGate.ndEllipsoid &&
        outGate.ndEllipsoid.channels.some((ch, idx) => {
          const tx =
            outGate.ndEllipsoid!.transforms?.[idx] ??
            (outGate.coordinateSpace !== 'raw'
              ? lookupChannelTransform(options.transforms, ch)?.spec
              : undefined);
          return Boolean(resolveTxRefId(tx, undefined, options.transformRefIds));
        }),
    );

  const customParts: string[] = [`<flowcyto:name>${escapeXml(outGate.name)}</flowcyto:name>`];
  if (outGate.color) {
    customParts.push(`<flowcyto:color>${escapeXml(outGate.color)}</flowcyto:color>`);
  }
  if (!isRaw && !xTxRef && !yTxRef && !ndHasAnyTxRef && !flowjoFoci256 && outGate.type !== 'boolean') {
    customParts.push('<flowcyto:coordinateSpace>display</flowcyto:coordinateSpace>');
  }
  if (outGate.compensationRef?.trim().toLowerCase() === 'uncompensated') {
    customParts.push('<flowcyto:compensationRef>uncompensated</flowcyto:compensationRef>');
  }
  const nameCustom = `${indent}  <data-type:custom_info>${customParts.join('')}</data-type:custom_info>`;

  switch (outGate.type) {
    case 'polygon': {
      const verts = outGate.vertices
        .map(
          ([x, y]) =>
            `${indent}  <gating:vertex><gating:coordinate data-type:value="${x}"/><gating:coordinate data-type:value="${y}"/></gating:vertex>`,
        )
        .join('\n');
      return `${indent}<gating:PolygonGate gating:id="${id}"${parentAttr}>
${nameCustom}
${indent}  <gating:dimension${xTxAttr}${xCompAttr}>${dimInnerXml(outGate.xChannel, outGate.xCompensationRef)}</gating:dimension>
${indent}  <gating:dimension${yTxAttr}${yCompAttr}>${dimInnerXml(outGate.yChannel, outGate.yCompensationRef)}</gating:dimension>
${verts}
${indent}</gating:PolygonGate>`;
    }
    case 'rectangle': {
      const extraDimXml = (outGate.extraDimensions ?? [])
        .map((ed) => {
          const eTxRef = resolveTxRefId(ed.transform, undefined, options.transformRefIds);
          const eTxAttr = eTxRef ? ` gating:transformation-ref="${escapeXml(eTxRef)}"` : '';
          const eCompAttr = compAttrFor(ed.compensationRef);
          return `\n${indent}  <gating:dimension${minAttr(ed.min)}${maxAttr(ed.max)}${eTxAttr}${eCompAttr}>${dimInnerXml(ed.channel, ed.compensationRef)}</gating:dimension>`;
        })
        .join('');
      return `${indent}<gating:RectangleGate gating:id="${id}"${parentAttr}>
${nameCustom}
${indent}  <gating:dimension${minAttr(outGate.xMin)}${maxAttr(outGate.xMax)}${xTxAttr}${xCompAttr}>${dimInnerXml(outGate.xChannel, outGate.xCompensationRef)}</gating:dimension>
${indent}  <gating:dimension${minAttr(outGate.yMin)}${maxAttr(outGate.yMax)}${yTxAttr}${yCompAttr}>${dimInnerXml(outGate.yChannel, outGate.yCompensationRef)}</gating:dimension>${extraDimXml}
${indent}</gating:RectangleGate>`;
    }
    case 'range':
      return `${indent}<gating:RectangleGate gating:id="${id}"${parentAttr}>
${nameCustom}
${indent}  <gating:dimension${minAttr(outGate.min)}${maxAttr(outGate.max)}${xTxAttr}${xCompAttr}>${dimInnerXml(outGate.xChannel, outGate.xCompensationRef)}</gating:dimension>
${indent}</gating:RectangleGate>`;
    case 'ellipse': {
      if (flowjoFoci256) {
        const fociXml = flowjoFoci256.foci
          .map(
            ([x, y]) =>
              `${indent}    <gating:vertex><gating:coordinate data-type:value="${x}"/><gating:coordinate data-type:value="${y}"/></gating:vertex>`,
          )
          .join('\n');
        const edgeXml = flowjoFoci256.edges
          .map(
            ([x, y]) =>
              `${indent}    <gating:vertex><gating:coordinate data-type:value="${x}"/><gating:coordinate data-type:value="${y}"/></gating:vertex>`,
          )
          .join('\n');
        return `${indent}<gating:EllipsoidGate gating:id="${id}"${parentAttr}>
${nameCustom}
${indent}  <gating:dimension${xCompAttr}>${dimInnerXml(outGate.xChannel, outGate.xCompensationRef)}</gating:dimension>
${indent}  <gating:dimension${yCompAttr}>${dimInnerXml(outGate.yChannel, outGate.yCompensationRef)}</gating:dimension>
${indent}  <gating:foci>
${fociXml}
${indent}  </gating:foci>
${indent}  <gating:edge>
${edgeXml}
${indent}  </gating:edge>
${indent}</gating:EllipsoidGate>`;
      }
      if (outGate.ndEllipsoid && outGate.ndEllipsoid.channels.length >= 3) {
        const nd = outGate.ndEllipsoid;
        const dimXml = nd.channels
          .map((ch, idx) => {
            const tx =
              nd.transforms?.[idx] ??
              (outGate.coordinateSpace !== 'raw'
                ? lookupChannelTransform(options.transforms, ch)?.spec
                : undefined);
            const txRef = resolveTxRefId(tx, undefined, options.transformRefIds);
            const txAttr = txRef ? ` gating:transformation-ref="${escapeXml(txRef)}"` : '';
            const ndCompRef = nd.compensationRefs?.[idx];
            const ndCompAttr = compAttrFor(ndCompRef);
            return `${indent}  <gating:dimension${txAttr}${ndCompAttr}>${dimInnerXml(ch, ndCompRef)}</gating:dimension>`;
          })
          .join('\n');
        const meanXml = nd.mean
          .map((v) => `<gating:coordinate data-type:value="${v}"/>`)
          .join('');
        const covXml = nd.covariance
          .map(
            (row) =>
              `${indent}    <gating:row>${row.map((v) => `<gating:entry data-type:value="${v}"/>`).join('')}</gating:row>`,
          )
          .join('\n');
        return `${indent}<gating:EllipsoidGate gating:id="${id}"${parentAttr}>
${nameCustom}
${dimXml}
${indent}  <gating:mean>${meanXml}</gating:mean>
${indent}  <gating:covarianceMatrix>
${covXml}
${indent}  </gating:covarianceMatrix>
${indent}  <gating:distanceSquare data-type:value="${nd.distanceSquare}"/>
${indent}</gating:EllipsoidGate>`;
      }
      const [[c00, c01], [c10, c11]] = ellipseToCovariance(outGate.rx, outGate.ry, outGate.angleRad);
      return `${indent}<gating:EllipsoidGate gating:id="${id}"${parentAttr}>
${nameCustom}
${indent}  <gating:dimension${xTxAttr}${xCompAttr}>${dimInnerXml(outGate.xChannel, outGate.xCompensationRef)}</gating:dimension>
${indent}  <gating:dimension${yTxAttr}${yCompAttr}>${dimInnerXml(outGate.yChannel, outGate.yCompensationRef)}</gating:dimension>
${indent}  <gating:mean><gating:coordinate data-type:value="${outGate.cx}"/><gating:coordinate data-type:value="${outGate.cy}"/></gating:mean>
${indent}  <gating:covarianceMatrix>
${indent}    <gating:row><gating:entry data-type:value="${c00}"/><gating:entry data-type:value="${c01}"/></gating:row>
${indent}    <gating:row><gating:entry data-type:value="${c10}"/><gating:entry data-type:value="${c11}"/></gating:row>
${indent}  </gating:covarianceMatrix>
${indent}  <gating:distanceSquare data-type:value="1"/>
${indent}</gating:EllipsoidGate>`;
    }
    case 'quadrant': {
      const qIds = options.quadIdMap?.get(outGate.id);
      const regionId = mappedGateId(outGate.id);
      const qgId = escapeXml(qIds?.qgId ?? `${regionId}_qg`);
      const dxId = escapeXml(qIds?.dxId ?? `${regionId}_dx`);
      const dyId = escapeXml(qIds?.dyId ?? `${regionId}_dy`);
      // Map Q1(-/+), Q2(+/+), Q3(+/-), Q4(-/-) to Gating-ML QuadrantGate divider position
      const xStep = Math.max(1, Math.abs(outGate.cx) * 0.1);
      const yStep = Math.max(1, Math.abs(outGate.cy) * 0.1);
      const xPos = outGate.region === 'Q2' || outGate.region === 'Q3' ? outGate.cx + xStep : outGate.cx - xStep;
      const yPos = outGate.region === 'Q1' || outGate.region === 'Q2' ? outGate.cy + yStep : outGate.cy - yStep;
      return `${indent}<gating:QuadrantGate gating:id="${qgId}"${parentAttr}>
${nameCustom}
${indent}  <gating:divider gating:id="${dxId}"${xTxAttr}${xCompAttr}>${dimInnerXml(outGate.xChannel, outGate.xCompensationRef)}<gating:value>${outGate.cx}</gating:value></gating:divider>
${indent}  <gating:divider gating:id="${dyId}"${yTxAttr}${yCompAttr}>${dimInnerXml(outGate.yChannel, outGate.yCompensationRef)}<gating:value>${outGate.cy}</gating:value></gating:divider>
${indent}  <gating:Quadrant gating:id="${escapeXml(regionId)}">
${indent}    <gating:position gating:divider_ref="${dxId}" gating:location="${xPos}"/>
${indent}    <gating:position gating:divider_ref="${dyId}" gating:location="${yPos}"/>
${indent}  </gating:Quadrant>
${indent}</gating:QuadrantGate>`;
    }
    case 'boolean': {
      const opTag = outGate.op === 'AND' ? 'and' : outGate.op === 'OR' ? 'or' : 'not';
      const refComps = outGate.refComplements;
      const rawRefPairs = outGate.refs.map((r, idx) => ({
        ref: mappedGateId(r),
        comp: Boolean(refComps?.[idx]),
      }));
      // Enforce ISAC TwoAndMoreOperands_BoolGate_Type (minOccurs="2") via idempotent duplication for 1-ref AND/OR
      const effectiveRefs =
        !isWsp && (outGate.op === 'AND' || outGate.op === 'OR') && rawRefPairs.length === 1
          ? [rawRefPairs[0], rawRefPairs[0]]
          : rawRefPairs;
      const refs = effectiveRefs
        .map(
          ({ ref, comp }) =>
            `${indent}    <gating:gateReference gating:ref="${escapeXml(ref)}"${comp ? ' gating:use-as-complement="true"' : ''}/>`,
        )
        .join('\n');
      return `${indent}<gating:BooleanGate gating:id="${id}"${parentAttr}>
${nameCustom}
${indent}  <gating:${opTag}>
${refs}
${indent}  </gating:${opTag}>
${indent}</gating:BooleanGate>`;
    }
  }
}

/**
 * Serialize gates, optional transforms, and optional spectrum matrices into a strict
 * ISAC Gating-ML 2.0 XSD-valid XML string.
 * Per ISAC Gating-ML 2.0 XSD, `<transforms:transformation>` and `<transforms:spectrumMatrix>`
 * elements are direct children of `<gating:Gating-ML>`, and every `<gating:dimension>` and
 * `<gating:divider>` carries the required `gating:compensation-ref` attribute.
 */
export function writeGatingMl(
  gates: readonly GateNode[],
  transforms: Record<string, TransformSpec> = {},
  options: WriteGatingMlOptions = {},
): string {
  const usedIds = new Set<string>();
  const allocUniqueId = (preferred: string, prefix = 'id_'): string => {
    const base = sanitizeXmlNcName(preferred, prefix);
    let id = base;
    let idx = 2;
    while (usedIds.has(id)) {
      id = `${base}_${idx++}`;
    }
    usedIds.add(id);
    return id;
  };

  // 1. Allocate deterministic collision-free NCName IDs for all gates first so QuadrantGate
  // wrapper/divider suffixes (_qg, _dx, _dy) never collide with another gate's ID.
  const gateIdMap = new Map<string, string>();
  for (const g of gates) {
    gateIdMap.set(g.id, allocUniqueId(g.id, 'g_'));
  }
  const quadIdMap = new Map<string, { qgId: string; dxId: string; dyId: string }>();
  for (const g of gates) {
    if (g.type === 'quadrant') {
      const safeId = gateIdMap.get(g.id)!;
      quadIdMap.set(g.id, {
        qgId: allocUniqueId(`${safeId}_qg`, 'qg_'),
        dxId: allocUniqueId(`${safeId}_dx`, 'dx_'),
        dyId: allocUniqueId(`${safeId}_dy`, 'dy_'),
      });
    }
  }

  // 2. Serialize spillover & rectangular spectral unmixing matrices with unique NCName IDs
  const emittedSpectrumXmls: string[] = [];
  const spectrumDetToFluor = new Map<string, Map<string, string>>();
  const matrixIdMap = new Map<string, string>();
  const seenMatrixRawIds = new Set<string>();

  const rawMatrices = [
    ...(options.spilloverMatrices ?? []),
    ...(options.compensationMatrices ?? []),
  ];
  for (const sm of rawMatrices) {
    if (!sm?.id || seenMatrixRawIds.has(sm.id)) continue;
    const safeId = allocUniqueId(sm.id, 'mat_');
    const serialized = serializeSpectrumMatrixElement(sm, safeId, '  ');
    if (serialized) {
      seenMatrixRawIds.add(sm.id);
      matrixIdMap.set(sm.id, serialized.id);
      emittedSpectrumXmls.push(serialized.xml);
      spectrumDetToFluor.set(serialized.id, serialized.detToFluor);
    }
  }
  for (const um of options.unmixingModels ?? []) {
    if (!um?.id || seenMatrixRawIds.has(um.id)) continue;
    const safeId = allocUniqueId(um.id, 'mat_');
    const serialized = serializeSpectralUnmixingMatrixElement(um, safeId, '  ');
    if (serialized) {
      seenMatrixRawIds.add(um.id);
      matrixIdMap.set(um.id, serialized.id);
      emittedSpectrumXmls.push(serialized.xml);
      spectrumDetToFluor.set(serialized.id, serialized.detToFluor);
    }
  }

  // 3. Register explicit & gate-specific transforms with unique NCName IDs
  const emittedTransforms = new Map<string, TransformSpec>();
  const transformRefIds = new Map<string, string>();

  const registerTx = (preferredId: string, spec: TransformSpec | undefined) => {
    if (!spec || isIdentityLinear(spec)) return;
    const key = JSON.stringify(spec);
    if (transformRefIds.has(key)) return;
    const id = allocUniqueId(preferredId, 'tx_');
    emittedTransforms.set(id, spec);
    transformRefIds.set(key, id);
  };

  for (const [k, v] of Object.entries(transforms)) {
    const id = allocUniqueId(k, 'tx_');
    emittedTransforms.set(id, v);
    const key = JSON.stringify(v);
    if (!transformRefIds.has(key)) transformRefIds.set(key, id);
  }

  // 4. Register explicit & virtual fratio(...) ratio transforms (mapping detector aliases back to fluorochromes under custom <spectrumMatrix>)
  const emittedRatios = new Map<string, GatingMlRatioTransform>();
  const ratioRefIds = new Map<string, string>();
  const ratioKeyToId = new Map<string, string>();
  const registerRatio = (preferredId: string, ratio: GatingMlRatioTransform, lookupKeys: string[]) => {
    const rKey = JSON.stringify(ratio);
    let id = ratioKeyToId.get(rKey);
    if (!id) {
      id = allocUniqueId(preferredId, 'fratio_');
      emittedRatios.set(id, ratio);
      ratioKeyToId.set(rKey, id);
    }
    for (const k of lookupKeys) {
      if (k) ratioRefIds.set(k, id);
    }
  };

  if (options.ratioTransforms) {
    for (const [rid, rSpec] of Object.entries(options.ratioTransforms)) {
      const chKey = formatFratioChannelString(rSpec);
      registerRatio(rid, rSpec, [chKey]);
    }
  }

  let ratioAutoIdx = 1;
  const maybeRegisterChannelRatio = (ch: string | undefined, rawCompRef?: string) => {
    if (!ch) return;
    const resolvedComp =
      rawCompRef && rawCompRef !== 'uncompensated' && rawCompRef !== 'FCS'
        ? (matrixIdMap.get(rawCompRef) ?? rawCompRef)
        : rawCompRef;
    const compKey = resolvedComp ? `${resolvedComp}::${ch}` : undefined;
    if ((compKey && ratioRefIds.has(compKey)) || (!resolvedComp && ratioRefIds.has(ch))) return;
    const parsedRatio = parseFratioString(ch);
    if (!parsedRatio) return;
    const detToFluor = resolvedComp ? spectrumDetToFluor.get(resolvedComp) : undefined;
    const mappedNum = detToFluor?.get(parsedRatio.numerator) ?? parsedRatio.numerator;
    const mappedDen = detToFluor?.get(parsedRatio.denominator) ?? parsedRatio.denominator;
    const mappedRatio: GatingMlRatioTransform = {
      ...parsedRatio,
      numerator: mappedNum,
      denominator: mappedDen,
    };
    const lookupKeys = compKey ? [compKey] : [ch];
    if (!detToFluor) lookupKeys.push(ch);
    registerRatio(`fratio_${ratioAutoIdx++}`, mappedRatio, lookupKeys);
  };

  for (const g of gates) {
    if (g.type === 'boolean') continue;
    const safeGateId = gateIdMap.get(g.id) ?? g.id;
    registerTx(`tx_${safeGateId}_x`, g.xTransform);
    registerTx(`tx_${safeGateId}_y`, g.yTransform);
    maybeRegisterChannelRatio(g.xChannel, g.xCompensationRef ?? g.compensationRef);
    if (g.type !== 'range') {
      maybeRegisterChannelRatio(g.yChannel, g.yCompensationRef ?? g.compensationRef);
    }
    if (g.extraDimensions) {
      g.extraDimensions.forEach((ed, idx) => {
        registerTx(`tx_${safeGateId}_d${idx + 3}`, ed.transform);
        maybeRegisterChannelRatio(ed.channel, ed.compensationRef ?? g.compensationRef);
      });
    }
    if (g.ndEllipsoid) {
      g.ndEllipsoid.channels.forEach((ch, idx) => {
        maybeRegisterChannelRatio(ch, g.ndEllipsoid!.compensationRefs?.[idx] ?? g.compensationRef);
        const ndTx =
          g.ndEllipsoid!.transforms?.[idx] ??
          (g.coordinateSpace !== 'raw' ? lookupChannelTransform(transforms, ch)?.spec : undefined);
        registerTx(`tx_${safeGateId}_nd${idx + 1}`, ndTx);
      });
    }
  }

  const transformEntries = Array.from(emittedTransforms.entries());
  const ratioEntries = Array.from(emittedRatios.entries());
  const spectrumBlock = emittedSpectrumXmls.length > 0 ? `${emittedSpectrumXmls.join('\n')}\n` : '';
  const transformBlock =
    transformEntries.length > 0
      ? `${transformEntries.map(([k, v]) => serializeTransformElement(k, v, '  ')).join('\n')}\n`
      : '';
  const ratioBlock =
    ratioEntries.length > 0
      ? `${ratioEntries.map(([k, v]) => serializeRatioTransformElement(k, v, '  ')).join('\n')}\n`
      : '';

  const serializeOpts: SerializeGateOptions = {
    transforms,
    mode: 'gatingml',
    transformRefIds,
    ratioRefIds,
    spectrumDetToFluor,
    gateIdMap,
    quadIdMap,
    matrixIdMap,
  };

  const emitSingleGate = (g: GateNode): string => {
    const safeId = gateIdMap.get(g.id) ?? g.id;
    // Lower complemented gates (including BooleanGate with complement: true) to XSD-valid NOT wrapper
    if (g.complement) {
      const innerId = allocUniqueId(`${safeId}_pos`, 'g_');
      gateIdMap.set(innerId, innerId);
      const innerGate: GateNode =
        g.type === 'boolean'
          ? { ...g, id: innerId, parentId: null, complement: undefined }
          : { ...g, id: innerId, complement: undefined };
      const notGate: BooleanGateNode = {
        id: g.id,
        name: g.name,
        parentId: g.parentId,
        ...(g.color ? { color: g.color } : {}),
        type: 'boolean',
        op: 'NOT',
        refs: [innerId],
      };
      return `${emitSingleGate(innerGate)}\n${serializeGatingMlGate(notGate, '  ', serializeOpts)}`;
    }
    // Lower multi-ref NOT (not(A, B, ...)) to XSD-valid OR helper + single-operand NOT
    if (g.type === 'boolean' && g.op === 'NOT' && g.refs.length > 1) {
      const orId = allocUniqueId(`${safeId}_or`, 'g_');
      gateIdMap.set(orId, orId);
      const orGate: BooleanGateNode = {
        id: orId,
        name: `${g.name} (union)`,
        parentId: null,
        type: 'boolean',
        op: 'OR',
        refs: g.refs,
        ...(g.refComplements ? { refComplements: g.refComplements } : {}),
      };
      const notGate: BooleanGateNode = {
        id: g.id,
        name: g.name,
        parentId: g.parentId,
        ...(g.color ? { color: g.color } : {}),
        type: 'boolean',
        op: 'NOT',
        refs: [orId],
      };
      return `${serializeGatingMlGate(orGate, '  ', serializeOpts)}\n${serializeGatingMlGate(notGate, '  ', serializeOpts)}`;
    }
    return serializeGatingMlGate(g, '  ', serializeOpts);
  };

  const gateBlocks = gates.map(emitSingleGate).join('\n');
  const body = `${spectrumBlock}${transformBlock}${ratioBlock}${gateBlocks ? `${gateBlocks}\n` : ''}`;
  // ISAC Gating-ML_Type requires at least 1 child element (minOccurs="1"); custom_info is XSD-valid for empty docs.
  const finalBody =
    body.trim().length > 0
      ? body
      : '  <data-type:custom_info><flowcyto:empty>true</flowcyto:empty></data-type:custom_info>\n';

  return `<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML
  xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes"
  xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations"
  xmlns:flowcyto="https://flowcyto.org/ns/1.0">
${finalBody}</gating:Gating-ML>
`;
}

function parseVertices2D(parentNode: XmlNode, gateId: string, label: string): Array<[number, number]> {
  const vertices: Array<[number, number]> = [];
  for (const v of findChildren(parentNode, 'vertex')) {
    const coords = findChildren(v, 'coordinate');
    if (coords.length < 2) {
      throw new Error(`Invalid ${label} "${gateId}": vertex missing 2 coordinates`);
    }
    const xRaw = getAttr(coords[0], 'value');
    const yRaw = getAttr(coords[1], 'value');
    if (xRaw === undefined || yRaw === undefined) {
      throw new Error(`Invalid ${label} "${gateId}": vertex coordinate missing value`);
    }
    const x = Number.parseFloat(xRaw);
    const y = Number.parseFloat(yRaw);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error(`Invalid ${label} "${gateId}": non-finite vertex coordinate (${xRaw}, ${yRaw})`);
    }
    vertices.push([x, y]);
  }
  return vertices;
}

function wrapInvertedIfNeeded(
  gates: GateNode[],
  isInverted: boolean,
  rawId: string,
  name: string,
  parentId: string | null,
  customColor: string | undefined,
  baseMeta: { proposedBy: 'gatingml' },
): GateNode[] {
  if (!isInverted || gates.length === 0) return gates;
  if (gates.length === 1) {
    const inner = gates[0];
    return [
      {
        ...inner,
        complement: !inner.complement,
      },
    ];
  }
  const innerIds: string[] = [];
  const out: GateNode[] = [];
  for (const g of gates) {
    const innerId = `${g.id}__inner`;
    innerIds.push(innerId);
    out.push({ ...g, id: innerId, name: `${g.name} (excluded region)` });
  }
  out.push({
    id: rawId,
    name,
    parentId,
    type: 'boolean',
    op: 'NOT',
    refs: innerIds,
    color: customColor,
    coordinateSpace: gates[0].coordinateSpace,
    metadata: baseMeta,
  });
  return out;
}

const IDENTITY_LINEAR: TransformSpec = { type: 'linear', min: 0, max: 1 };

function deterministicFallbackGateId(node: XmlNode): string {
  const serialize = (n: XmlNode): string =>
    `<${n.localName}${Object.entries(n.attrs)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => ` ${k}=${v}`)
      .join('')}>${n.text ?? ''}${n.children.map(serialize).join('')}</${n.localName}>`;
  const raw = serialize(node);
  let hash = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    hash = Math.imul(hash ^ raw.charCodeAt(i), 16777619);
  }
  return `gate_${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

export interface ParseGatingMlGateOptions {
  fromWsp?: boolean;
  strict?: boolean;
  strictEllipsoidCovariance?: boolean;
  spectrumMatrices?: Map<string, Record<string, string>>;
  knownMatrixIds?: Set<string>;
  ratioTransforms?: Record<string, GatingMlRatioTransform>;
  reservedGateIds?: Set<string>;
  droppedGateIds?: string[];
  warnings?: string[];
}

export function parseGatingMlGateNode(
  node: XmlNode,
  overrideId?: string,
  overrideParentId?: string | null,
  overrideName?: string,
  transforms?: Record<string, TransformSpec>,
  overrideInverted?: boolean,
  parseOptions?: ParseGatingMlGateOptions,
): GateNode[] {
  const local = node.localName;
  const fromWsp = parseOptions?.fromWsp === true;
  const strict = parseOptions?.strict === true && !fromWsp;
  const rawId = overrideId ?? getAttr(node, 'id') ?? deterministicFallbackGateId(node);
  const rawParentId =
    overrideParentId !== undefined
      ? overrideParentId
      : getAttr(node, 'parent_id') ?? null;
  const parentId = normalizeParentId(rawParentId);

  const getCustomName = (n: XmlNode | null | undefined): string | undefined => {
    if (!n) return undefined;
    const ci = findChild(n, 'custom_info');
    if (!ci) return undefined;
    return (
      findChild(ci, 'name')?.text?.trim() ||
      findDescendants(ci, 'name')
        .map((el) => el.text.trim())
        .find((t) => t.length > 0)
    );
  };
  const customInfo = findChild(node, 'custom_info');
  const customName = getCustomName(node);
  const customColor = customInfo ? findChild(customInfo, 'color')?.text : undefined;
  const customSpace = customInfo ? findChild(customInfo, 'coordinateSpace')?.text : undefined;
  const customCompRef = customInfo
    ? findChild(customInfo, 'compensationRef')?.text?.trim()
    : undefined;
  const hasFlowCytoCustomMeta = Boolean(customInfo && findChild(customInfo, 'name'));
  const hasExplicitUncompAttr = (dimNode: XmlNode | undefined): boolean =>
    !fromWsp &&
    !hasFlowCytoCustomMeta &&
    Boolean(
      dimNode && (getAttr(dimNode, 'compensation-ref') ?? '').trim().toLowerCase() === 'uncompensated',
    );
  const rawSpace = getAttr(node, 'coordinateSpace') ?? customSpace;
  // Standard Gating-ML 2.0 & FlowJo .wsp gates without explicit FlowCyto display tag are in raw FCS coordinates
  const baseCoordinateSpace: GateCoordinateSpace =
    rawSpace === 'display' || rawSpace === 'raw' ? rawSpace : 'raw';
  const name = overrideName ?? customName ?? rawId;
  const rawEventsInside = (getAttr(node, 'eventsInside') ?? '').trim().toLowerCase();
  const isInverted = overrideInverted === true || rawEventsInside === '0' || rawEventsInside === 'false';

  const getDimCompRefRaw = (dimNode: XmlNode | undefined): string => {
    if (!dimNode) return 'uncompensated';
    const raw = (getAttr(dimNode, 'compensation-ref') ?? '').trim();
    if (!raw || raw.toLowerCase() === 'uncompensated') return 'uncompensated';
    if (
      raw !== 'FCS' &&
      parseOptions?.knownMatrixIds &&
      !parseOptions.knownMatrixIds.has(raw)
    ) {
      if (strict) {
        throw new Error(
          `Gate "${rawId}" references unknown compensation-ref "${raw}" (not "uncompensated", "FCS", or any defined <spectrumMatrix>)`,
        );
      }
      parseOptions.warnings?.push(
        `Gate "${rawId}" references unknown compensation-ref "${raw}"`,
      );
    }
    return raw;
  };

  const getDimCompRef = (dimNode: XmlNode | undefined): string | undefined => {
    const raw = getDimCompRefRaw(dimNode);
    return raw === 'uncompensated' ? undefined : raw;
  };

  const resolveDimCompRefs = (
    dimNodes: readonly (XmlNode | undefined)[],
  ): {
    gateCompRef?: string;
    perDim?: string[];
  } => {
    const rawRefs = dimNodes.map(getDimCompRefRaw);
    const nonUncomp = rawRefs.filter((r) => r !== 'uncompensated');
    if (nonUncomp.length === 0) {
      return customCompRef?.toLowerCase() === 'uncompensated' ||
        (dimNodes.length > 0 && dimNodes.every((d) => hasExplicitUncompAttr(d)))
        ? { gateCompRef: 'uncompensated' }
        : {};
    }
    if (rawRefs.every((r) => r === rawRefs[0])) {
      return { gateCompRef: rawRefs[0] };
    }
    return { gateCompRef: nonUncomp[0], perDim: rawRefs };
  };

  const resolveCompAlias = (chName: string, compRef: string | undefined): string => {
    if (!chName || !compRef || !parseOptions?.spectrumMatrices) return chName;
    const aliasMap = parseOptions.spectrumMatrices.get(compRef);
    if (aliasMap && Object.prototype.hasOwnProperty.call(aliasMap, chName)) {
      return aliasMap[chName];
    }
    return chName;
  };

  const getDimName = (dimNode: XmlNode): string => {
    const compRef = getDimCompRef(dimNode);
    const fcsDim = findChild(dimNode, 'fcs-dimension');
    if (fcsDim) return resolveCompAlias(getAttr(fcsDim, 'name') ?? '', compRef);
    // Gating-ML 1.5 uses <data-type:parameter data-type:name="..."/>
    const paramDim = findChild(dimNode, 'parameter');
    if (paramDim) return resolveCompAlias(getAttr(paramDim, 'name') ?? '', compRef);
    const newDim = findChild(dimNode, 'new-dimension');
    if (newDim) {
      const explicitName = (getAttr(newDim, 'name') ?? '').trim();
      if (explicitName) return explicitName;
      const txRef = (getAttr(newDim, 'transformation-ref') ?? '').trim();
      if (
        txRef &&
        parseOptions?.ratioTransforms &&
        Object.prototype.hasOwnProperty.call(parseOptions.ratioTransforms, txRef)
      ) {
        const r = parseOptions.ratioTransforms[txRef];
        const num = resolveCompAlias(r.numerator, compRef);
        const den = resolveCompAlias(r.denominator, compRef);
        return formatFratioChannelString(r, num, den);
      }
      if (strict) {
        throw new Error(
          `Gate "${rawId}" <new-dimension> references unknown transformation-ref "${txRef || '(empty)'}"`,
        );
      }
      if (parseOptions?.droppedGateIds && !parseOptions.droppedGateIds.includes(rawId)) {
        parseOptions.droppedGateIds.push(rawId);
      }
      parseOptions?.warnings?.push(
        `Gate "${rawId}" dropped: <new-dimension> references unknown transformation-ref "${txRef || '(empty)'}"`,
      );
      return '';
    }
    return resolveCompAlias(getAttr(dimNode, 'name') ?? '', compRef);
  };

  const getDimTransform = (dimNode: XmlNode | undefined): TransformSpec | undefined => {
    if (!dimNode) return undefined;
    const ref = (getAttr(dimNode, 'transformation-ref') ?? '').trim();
    if (!ref) return undefined;
    if (transforms && Object.prototype.hasOwnProperty.call(transforms, ref)) {
      return transforms[ref];
    }
    if (strict) {
      throw new Error(`Gate "${rawId}" references unknown transformation-ref "${ref}"`);
    }
    parseOptions?.warnings?.push(`Gate "${rawId}" references unknown transformation-ref "${ref}"`);
    return undefined;
  };

  const resolve2DAxisTransforms = (
    dimX: XmlNode | undefined,
    dimY: XmlNode | undefined,
  ): {
    coordinateSpace: GateCoordinateSpace;
    xTransform?: TransformSpec;
    yTransform?: TransformSpec;
  } => {
    const xTx = getDimTransform(dimX);
    const yTx = getDimTransform(dimY);
    if (xTx || yTx) {
      return {
        coordinateSpace: 'display',
        xTransform: xTx ?? IDENTITY_LINEAR,
        yTransform: yTx ?? IDENTITY_LINEAR,
      };
    }
    return { coordinateSpace: baseCoordinateSpace };
  };

  const baseMeta = { proposedBy: 'gatingml' as const };
  const VALID_QUADRANT_REGIONS = new Set<QuadrantRegion>(['Q1', 'Q2', 'Q3', 'Q4']);

  if (local === 'PolygonGate') {
    const dims = findChildren(node, 'dimension');
    const xChannel = dims[0] ? getDimName(dims[0]) : 'FSC-A';
    const yChannel = dims[1] ? getDimName(dims[1]) : 'SSC-A';
    if (!xChannel || !yChannel) return [];
    const compInfo = resolveDimCompRefs([dims[0], dims[1]]);
    let vertices = parseVertices2D(node, rawId, 'PolygonGate');
    if (vertices.length < 3) {
      throw new Error(`Invalid PolygonGate "${rawId}": expected at least 3 vertices, got ${vertices.length}`);
    }
    let axisSpace = resolve2DAxisTransforms(dims[0], dims[1]);
    // FlowJo v10 draws PolygonGate edges as straight lines in transformed display space,
    // while storing vertex coordinates in raw compensated units without gating:transformation-ref.
    // Project vertices into display space whenever either axis has a nonlinear channel transform.
    if (
      fromWsp &&
      !axisSpace.xTransform &&
      !axisSpace.yTransform &&
      baseCoordinateSpace === 'raw' &&
      transforms
    ) {
      const chTxX = lookupChannelTransform(transforms, xChannel)?.spec;
      const chTxY = lookupChannelTransform(transforms, yChannel)?.spec;
      if ((chTxX && chTxX.type !== 'linear') || (chTxY && chTxY.type !== 'linear')) {
        const useX = chTxX ?? IDENTITY_LINEAR;
        const useY = chTxY ?? IDENTITY_LINEAR;
        vertices = vertices.map(([vx, vy]): [number, number] => [
          forwardTransformValue(vx, useX),
          forwardTransformValue(vy, useY),
        ]);
        axisSpace = {
          coordinateSpace: 'display',
          xTransform: useX,
          yTransform: useY,
        };
      }
    }
    const g: PolygonGateNode = {
      id: rawId,
      name,
      parentId,
      type: 'polygon',
      xChannel,
      yChannel,
      vertices,
      color: customColor,
      coordinateSpace: axisSpace.coordinateSpace,
      ...(axisSpace.xTransform ? { xTransform: axisSpace.xTransform } : {}),
      ...(axisSpace.yTransform ? { yTransform: axisSpace.yTransform } : {}),
      ...(compInfo.gateCompRef ? { compensationRef: compInfo.gateCompRef } : {}),
      ...(compInfo.perDim ? { xCompensationRef: compInfo.perDim[0], yCompensationRef: compInfo.perDim[1] } : {}),
      metadata: baseMeta,
    };
    return wrapInvertedIfNeeded([g], isInverted, rawId, name, parentId, customColor, baseMeta);
  }

  if (local === 'RectangleGate') {
    const dims = findChildren(node, 'dimension');
    if (dims.length === 0) {
      throw new Error(`Invalid RectangleGate "${rawId}": missing <dimension>`);
    }
    if (dims.length === 1) {
      const xChannel = getDimName(dims[0]);
      if (!xChannel) return [];
      const compRef =
        getDimCompRef(dims[0]) ??
        (customCompRef?.toLowerCase() === 'uncompensated' || hasExplicitUncompAttr(dims[0])
          ? 'uncompensated'
          : undefined);
      const rawMin = getAttr(dims[0], 'min');
      const rawMax = getAttr(dims[0], 'max');
      const min = rawMin !== undefined ? Number.parseFloat(rawMin) : -Infinity;
      const max = rawMax !== undefined ? Number.parseFloat(rawMax) : Infinity;
      if (Number.isNaN(min) || Number.isNaN(max)) {
        throw new Error(`Invalid RectangleGate "${rawId}": NaN bound`);
      }
      if (min > max) {
        throw new Error(`Invalid RectangleGate "${rawId}": min (${min}) > max (${max})`);
      }
      const xTx = getDimTransform(dims[0]);
      const g: RangeGateNode = {
        id: rawId,
        name,
        parentId,
        type: 'range',
        xChannel,
        min,
        max,
        color: customColor,
        coordinateSpace: xTx ? 'display' : baseCoordinateSpace,
        ...(xTx ? { xTransform: xTx } : {}),
        ...(!fromWsp ? { halfOpenMax: true } : {}),
        ...(compRef ? { compensationRef: compRef } : {}),
        metadata: baseMeta,
      };
      return wrapInvertedIfNeeded([g], isInverted, rawId, name, parentId, customColor, baseMeta);
    }
    const xChannel = dims[0] ? getDimName(dims[0]) : 'FSC-A';
    const yChannel = dims[1] ? getDimName(dims[1]) : 'SSC-A';
    if (!xChannel || !yChannel) return [];
    const compInfo = resolveDimCompRefs(dims);
    const rawXMin = dims[0] ? getAttr(dims[0], 'min') : undefined;
    const rawXMax = dims[0] ? getAttr(dims[0], 'max') : undefined;
    const rawYMin = dims[1] ? getAttr(dims[1], 'min') : undefined;
    const rawYMax = dims[1] ? getAttr(dims[1], 'max') : undefined;
    const xMin = rawXMin !== undefined ? Number.parseFloat(rawXMin) : -Infinity;
    const xMax = rawXMax !== undefined ? Number.parseFloat(rawXMax) : Infinity;
    const yMin = rawYMin !== undefined ? Number.parseFloat(rawYMin) : -Infinity;
    const yMax = rawYMax !== undefined ? Number.parseFloat(rawYMax) : Infinity;
    if (Number.isNaN(xMin) || Number.isNaN(xMax) || Number.isNaN(yMin) || Number.isNaN(yMax)) {
      throw new Error(`Invalid RectangleGate "${rawId}": NaN bound`);
    }
    if (xMin > xMax || yMin > yMax) {
      throw new Error(`Invalid RectangleGate "${rawId}": inverted bounds`);
    }
    const extraDimensions: NonNullable<RectangleGateNode['extraDimensions']> = [];
    for (let di = 2; di < dims.length; di++) {
      const ch = getDimName(dims[di]);
      if (!ch) return [];
      const rMin = getAttr(dims[di], 'min');
      const rMax = getAttr(dims[di], 'max');
      const dMin = rMin !== undefined ? Number.parseFloat(rMin) : -Infinity;
      const dMax = rMax !== undefined ? Number.parseFloat(rMax) : Infinity;
      if (Number.isNaN(dMin) || Number.isNaN(dMax)) {
        throw new Error(`Invalid RectangleGate "${rawId}": NaN bound on dimension ${di + 1}`);
      }
      if (dMin > dMax) {
        throw new Error(`Invalid RectangleGate "${rawId}": inverted bounds on dimension ${di + 1}`);
      }
      const dTx = getDimTransform(dims[di]);
      extraDimensions.push({
        channel: ch,
        min: dMin,
        max: dMax,
        ...(dTx ? { transform: dTx } : {}),
        ...(dTx?.boundMin !== undefined ? { boundMin: dTx.boundMin } : {}),
        ...(dTx?.boundMax !== undefined ? { boundMax: dTx.boundMax } : {}),
        ...(compInfo.perDim ? { compensationRef: compInfo.perDim[di] } : {}),
      });
    }
    const axisSpace = resolve2DAxisTransforms(dims[0], dims[1]);
    const g: RectangleGateNode = {
      id: rawId,
      name,
      parentId,
      type: 'rectangle',
      xChannel,
      yChannel,
      xMin,
      xMax,
      yMin,
      yMax,
      color: customColor,
      coordinateSpace: axisSpace.coordinateSpace,
      ...(axisSpace.xTransform ? { xTransform: axisSpace.xTransform } : {}),
      ...(axisSpace.yTransform ? { yTransform: axisSpace.yTransform } : {}),
      ...(!fromWsp ? { halfOpenMax: true } : {}),
      ...(compInfo.gateCompRef ? { compensationRef: compInfo.gateCompRef } : {}),
      ...(compInfo.perDim ? { xCompensationRef: compInfo.perDim[0], yCompensationRef: compInfo.perDim[1] } : {}),
      ...(extraDimensions.length > 0 ? { extraDimensions } : {}),
      metadata: baseMeta,
    };
    return wrapInvertedIfNeeded([g], isInverted, rawId, name, parentId, customColor, baseMeta);
  }

  if (local === 'EllipsoidGate') {
    const dims = findChildren(node, 'dimension');
    if (dims.length < 2) {
      throw new Error(`Invalid EllipsoidGate "${rawId}": expected 2 <dimension> elements`);
    }
    const xChannel = getDimName(dims[0]);
    const yChannel = getDimName(dims[1]);
    if (!xChannel || !yChannel) return [];

    // Support FlowJo v10 <gating:EllipsoidGate> using <gating:foci> and <gating:edge>
    const fociNode = findChild(node, 'foci');
    const edgeNode = findChild(node, 'edge');
    if (fociNode || edgeNode) {
      const compInfo = resolveDimCompRefs([dims[0], dims[1]]);
      const rawFoci = fociNode ? parseVertices2D(fociNode, rawId, 'EllipsoidGate') : [];
      const rawEdges = edgeNode ? parseVertices2D(edgeNode, rawId, 'EllipsoidGate') : [];
      if (rawFoci.length < 2 && rawEdges.length < 2) {
        throw new Error(`Invalid EllipsoidGate "${rawId}": FlowJo ellipse missing <foci> or <edge> vertices`);
      }

      // FlowJo defines foci/edge ellipses in transformed display space when channel transforms exist.
      // Real FlowJo v10 XML omits <mean> and writes foci/edge coordinates in FlowJo's 256-bin display
      // scale [0, 256] (matching graphResolution="256" / transforms:length="256").
      const explicitSpace = resolve2DAxisTransforms(dims[0], dims[1]);
      let useTxX = explicitSpace.xTransform;
      let useTxY = explicitSpace.yTransform;
      let finalSpace: GateCoordinateSpace = explicitSpace.coordinateSpace;
      if (!useTxX && !useTxY && baseCoordinateSpace === 'raw' && transforms) {
        const chTxX = lookupChannelTransform(transforms, xChannel)?.spec;
        const chTxY = lookupChannelTransform(transforms, yChannel)?.spec;
        if (chTxX || chTxY) {
          useTxX = chTxX ?? { type: 'linear', min: 0, max: 262144 };
          useTxY = chTxY ?? { type: 'linear', min: 0, max: 262144 };
          finalSpace = 'display';
        }
      }

      const allRawPts = [...rawFoci, ...rawEdges];
      const hasMeanElem = !!findChild(node, 'mean');
      const allInFlowJo256 =
        !hasMeanElem &&
        allRawPts.length > 0 &&
        allRawPts.every(([px, py]) => px >= -64 && px <= 320 && py >= -64 && py <= 320);
      const axisScaleExceeds256 = (tx: TransformSpec | undefined): boolean => {
        if (!tx) return false;
        if (tx.type !== 'linear') return true;
        return (tx.max ?? 262144) - (tx.min ?? 0) > 512;
      };
      const isFlowJoDisplay256 =
        finalSpace === 'display' &&
        allInFlowJo256 &&
        !explicitSpace.xTransform &&
        (fromWsp || axisScaleExceeds256(useTxX) || axisScaleExceeds256(useTxY));

      const projectPt = ([px, py]: [number, number]): [number, number] => {
        if (isFlowJoDisplay256) {
          return [px / 256, py / 256];
        }
        if (finalSpace === 'display' && useTxX && useTxY && baseCoordinateSpace === 'raw' && !explicitSpace.xTransform) {
          return [forwardTransformValue(px, useTxX), forwardTransformValue(py, useTxY)];
        }
        return [px, py];
      };

      const foci = rawFoci.map(projectPt);
      const edges = rawEdges.map(projectPt);

      let cx: number;
      let cy: number;
      if (foci.length >= 2) {
        cx = 0.5 * (foci[0][0] + foci[1][0]);
        cy = 0.5 * (foci[0][1] + foci[1][1]);
      } else {
        cx = edges.reduce((acc, p) => acc + p[0], 0) / edges.length;
        cy = edges.reduce((acc, p) => acc + p[1], 0) / edges.length;
      }

      let rx: number;
      let ry: number;
      let angleRad: number;

      if (edges.length >= 4) {
        const withDist = edges.map((p) => ({
          p,
          dist: Math.hypot(p[0] - cx, p[1] - cy),
        }));
        withDist.sort((a, b) => a.dist - b.dist);
        ry = 0.5 * (withDist[0].dist + withDist[1].dist);
        rx = 0.5 * (withDist[withDist.length - 1].dist + withDist[withDist.length - 2].dist);
        const majorPt = withDist[withDist.length - 1].p;
        if (foci.length >= 2 && Math.hypot(foci[1][0] - foci[0][0], foci[1][1] - foci[0][1]) > 1e-12) {
          angleRad = Math.atan2(foci[1][1] - foci[0][1], foci[1][0] - foci[0][0]);
        } else {
          angleRad = Math.atan2(majorPt[1] - cy, majorPt[0] - cx);
        }
      } else if (edges.length >= 2) {
        const d0 = Math.hypot(edges[0][0] - cx, edges[0][1] - cy);
        const d1 = Math.hypot(edges[1][0] - cx, edges[1][1] - cy);
        const focalC =
          foci.length >= 2 ? 0.5 * Math.hypot(foci[1][0] - foci[0][0], foci[1][1] - foci[0][1]) : 0;
        rx = Math.max(d0, d1);
        const minD = Math.min(d0, d1);
        ry =
          Math.abs(d0 - d1) < 1e-9 * Math.max(1, rx) && focalC > 0 && rx > focalC
            ? Math.sqrt(Math.max(1e-12, rx * rx - focalC * focalC))
            : minD;
        const majorPt = d0 >= d1 ? edges[0] : edges[1];
        angleRad =
          foci.length >= 2 && focalC > 1e-12
            ? Math.atan2(foci[1][1] - foci[0][1], foci[1][0] - foci[0][0])
            : Math.atan2(majorPt[1] - cy, majorPt[0] - cx);
      } else {
        const focalC = 0.5 * Math.hypot(foci[1][0] - foci[0][0], foci[1][1] - foci[0][1]);
        const rawDist = Number.parseFloat(getAttr(node, 'distance') ?? '');
        const aFromAttr =
          Number.isFinite(rawDist) && rawDist > 0
            ? rawDist > 2 * focalC
              ? rawDist / 2
              : rawDist > focalC
                ? rawDist
                : Math.max(focalC * 1.15, 1e-6)
            : Math.max(focalC * 1.25, 1e-6);
        rx = aFromAttr;
        ry = Math.sqrt(Math.max(1e-12, rx * rx - focalC * focalC));
        angleRad = Math.atan2(foci[1][1] - foci[0][1], foci[1][0] - foci[0][0]);
      }

      rx = Math.max(1e-9, rx);
      ry = Math.max(1e-9, ry);
      if (
        !Number.isFinite(cx) ||
        !Number.isFinite(cy) ||
        !Number.isFinite(rx) ||
        !Number.isFinite(ry) ||
        !Number.isFinite(angleRad)
      ) {
        throw new Error(`Invalid EllipsoidGate "${rawId}": non-finite geometry derived from <foci>/<edge>`);
      }

      const g: EllipseGateNode = {
        id: rawId,
        name,
        parentId,
        type: 'ellipse',
        xChannel,
        yChannel,
        cx,
        cy,
        rx,
        ry,
        angleRad,
        color: customColor,
        coordinateSpace: finalSpace,
        ...(useTxX ? { xTransform: useTxX } : {}),
        ...(useTxY ? { yTransform: useTxY } : {}),
        ...(compInfo.gateCompRef ? { compensationRef: compInfo.gateCompRef } : {}),
        ...(compInfo.perDim ? { xCompensationRef: compInfo.perDim[0], yCompensationRef: compInfo.perDim[1] } : {}),
        metadata: baseMeta,
      };
      return wrapInvertedIfNeeded([g], isInverted, rawId, name, parentId, customColor, baseMeta);
    }

    const meanNode = findChild(node, 'mean');
    const meanCoords = meanNode ? findChildren(meanNode, 'coordinate') : [];
    const compInfo = resolveDimCompRefs(dims);
    const covNode = findChild(node, 'covarianceMatrix');
    const rows = covNode ? findChildren(covNode, 'row') : [];
    const distNode = findChild(node, 'distanceSquare');
    const distRaw = distNode ? getAttr(distNode, 'value') : undefined;
    if (distRaw === undefined) {
      throw new Error(`Invalid EllipsoidGate "${rawId}": missing <distanceSquare>`);
    }
    const distSq = Number.parseFloat(distRaw);

    // Support 3D/ND ISAC Gating-ML 2.0 EllipsoidGate via ndEllipsoid (never crash on 3x3+ covariance matrices)
    if (dims.length >= 3) {
      const d = dims.length;
      const channels = dims.map((dim) => getDimName(dim));
      if (channels.some((ch) => !ch)) return [];
      if (meanCoords.length < d) {
        throw new Error(`Invalid EllipsoidGate "${rawId}": expected ${d} <mean> coordinates, got ${meanCoords.length}`);
      }
      const mean: number[] = [];
      for (let i = 0; i < d; i++) {
        const v = Number.parseFloat(getAttr(meanCoords[i], 'value') ?? '');
        if (!Number.isFinite(v)) {
          throw new Error(`Invalid EllipsoidGate "${rawId}": non-finite <mean> coordinate`);
        }
        mean.push(v);
      }
      if (rows.length < d) {
        throw new Error(`Invalid EllipsoidGate "${rawId}": expected ${d}x${d} <covarianceMatrix>, got ${rows.length} rows`);
      }
      const covariance: number[][] = [];
      for (let r = 0; r < d; r++) {
        const entries = findChildren(rows[r], 'entry');
        if (entries.length < d) {
          throw new Error(`Invalid EllipsoidGate "${rawId}": covariance row ${r} has ${entries.length} entries, expected ${d}`);
        }
        const rowVals: number[] = [];
        for (let c = 0; c < d; c++) {
          const v = Number.parseFloat(getAttr(entries[c], 'value') ?? '');
          if (!Number.isFinite(v)) {
            throw new Error(`Invalid EllipsoidGate "${rawId}": non-finite covariance entry`);
          }
          rowVals.push(v);
        }
        covariance.push(rowVals);
      }
      if (!Number.isFinite(distSq) || distSq <= 0) {
        throw new Error(`Invalid EllipsoidGate "${rawId}": distanceSquare must be > 0`);
      }
      const chol = factorizeSpdCovariance(covariance);
      if (!chol.factor) {
        if (parseOptions?.strictEllipsoidCovariance || !invertSquareMatrixScaled(covariance)) {
          throw new Error(`Invalid EllipsoidGate "${rawId}": ${chol.error}`);
        }
        parseOptions?.warnings?.push(
          `EllipsoidGate "${rawId}" has non-SPD/asymmetric legacy 3D covariance matrix (${chol.error}); preserving for ISAC/FlowKit compatibility`,
        );
      }
      const dimTxs = dims.map((dim) => getDimTransform(dim));
      const hasAnyTx = dimTxs.some((tx) => tx !== undefined);
      const axisSpace = resolve2DAxisTransforms(dims[0], dims[1]);
      // Safe finite 2D projection parameters for display/fallback while exact N-D math lives in ndEllipsoid
      const rxProj = Math.max(1e-6, Math.sqrt(Math.max(1e-12, Math.abs(covariance[0][0]) * distSq)));
      const ryProj = Math.max(1e-6, Math.sqrt(Math.max(1e-12, Math.abs(covariance[1][1]) * distSq)));
      const g: EllipseGateNode = {
        id: rawId,
        name,
        parentId,
        type: 'ellipse',
        xChannel,
        yChannel,
        cx: mean[0],
        cy: mean[1],
        rx: rxProj,
        ry: ryProj,
        angleRad: 0,
        color: customColor,
        coordinateSpace: hasAnyTx ? 'display' : axisSpace.coordinateSpace,
        ...(axisSpace.xTransform ? { xTransform: axisSpace.xTransform } : {}),
        ...(axisSpace.yTransform ? { yTransform: axisSpace.yTransform } : {}),
        ...(compInfo.gateCompRef ? { compensationRef: compInfo.gateCompRef } : {}),
        ...(compInfo.perDim ? { xCompensationRef: compInfo.perDim[0], yCompensationRef: compInfo.perDim[1] } : {}),
        ndEllipsoid: {
          channels,
          mean,
          covariance,
          distanceSquare: distSq,
          ...(hasAnyTx ? { transforms: dimTxs } : {}),
          ...(compInfo.perDim ? { compensationRefs: compInfo.perDim } : {}),
        },
        metadata: baseMeta,
      };
      return wrapInvertedIfNeeded([g], isInverted, rawId, name, parentId, customColor, baseMeta);
    }

    if (meanCoords.length < 2) {
      throw new Error(`Invalid EllipsoidGate "${rawId}": missing <mean> coordinates`);
    }
    const cxRaw = getAttr(meanCoords[0], 'value');
    const cyRaw = getAttr(meanCoords[1], 'value');
    if (cxRaw === undefined || cyRaw === undefined) {
      throw new Error(`Invalid EllipsoidGate "${rawId}": missing <mean> coordinate values`);
    }
    const cx = Number.parseFloat(cxRaw);
    const cy = Number.parseFloat(cyRaw);

    const r0 = rows[0] ? findChildren(rows[0], 'entry') : [];
    const r1 = rows[1] ? findChildren(rows[1], 'entry') : [];
    if (rows.length < 2 || r0.length < 2 || r1.length < 2) {
      throw new Error(`Invalid EllipsoidGate "${rawId}": missing 2x2 <covarianceMatrix>`);
    }
    const c00Raw = getAttr(r0[0], 'value');
    const c01Raw = getAttr(r0[1], 'value');
    const c10Raw = getAttr(r1[0], 'value');
    const c11Raw = getAttr(r1[1], 'value');
    if (c00Raw === undefined || c01Raw === undefined || c10Raw === undefined || c11Raw === undefined) {
      throw new Error(`Invalid EllipsoidGate "${rawId}": missing covariance matrix entry values`);
    }
    const c00 = Number.parseFloat(c00Raw);
    const c01 = Number.parseFloat(c01Raw);
    const c10 = Number.parseFloat(c10Raw);
    const c11 = Number.parseFloat(c11Raw);

    if (
      !Number.isFinite(cx) ||
      !Number.isFinite(cy) ||
      !Number.isFinite(c00) ||
      !Number.isFinite(c01) ||
      !Number.isFinite(c10) ||
      !Number.isFinite(c11) ||
      !Number.isFinite(distSq)
    ) {
      throw new Error(`Invalid EllipsoidGate "${rawId}": non-finite numeric parameter`);
    }
    if (distSq <= 0) {
      throw new Error(`Invalid EllipsoidGate "${rawId}": distanceSquare must be > 0`);
    }
    const chol2 = factorizeSpdCovariance([
      [c00, c01],
      [c10, c11],
    ]);
    if (!chol2.factor) {
      throw new Error(`Invalid EllipsoidGate "${rawId}": ${chol2.error}`);
    }
    const { rx, ry, angleRad } = covarianceToEllipse(c00, 0.5 * (c01 + c10), c11, distSq);
    const axisSpace = resolve2DAxisTransforms(dims[0], dims[1]);

    const g: EllipseGateNode = {
      id: rawId,
      name,
      parentId,
      type: 'ellipse',
      xChannel,
      yChannel,
      cx,
      cy,
      rx,
      ry,
      angleRad,
      color: customColor,
      coordinateSpace: axisSpace.coordinateSpace,
      ...(axisSpace.xTransform ? { xTransform: axisSpace.xTransform } : {}),
      ...(axisSpace.yTransform ? { yTransform: axisSpace.yTransform } : {}),
      ...(compInfo.gateCompRef ? { compensationRef: compInfo.gateCompRef } : {}),
      ...(compInfo.perDim ? { xCompensationRef: compInfo.perDim[0], yCompensationRef: compInfo.perDim[1] } : {}),
      metadata: baseMeta,
    };
    return wrapInvertedIfNeeded([g], isInverted, rawId, name, parentId, customColor, baseMeta);
  }

  if (local === 'QuadrantGate' || local === 'CurlyQuad') {
    // FlowJo <CurlyQuad> may contain polygon vertices instead of dividers
    if (local === 'CurlyQuad') {
      const verts = findChildren(node, 'vertex');
      if (verts.length > 0) {
        return parseGatingMlGateNode(
          { ...node, localName: 'PolygonGate' },
          overrideId,
          overrideParentId,
          overrideName,
          transforms,
          isInverted,
          parseOptions,
        );
      }
    }

    const dividers = findChildren(node, 'divider');
    const divList: Array<{
      id: string;
      channel: string;
      values: number[];
      value: number;
      axis: number;
      transform?: TransformSpec;
      compRef?: string;
    }> = [];
    const divMap = new Map<
      string,
      {
        id: string;
        channel: string;
        values: number[];
        value: number;
        axis: number;
        transform?: TransformSpec;
        compRef?: string;
      }
    >();
    for (let idx = 0; idx < dividers.length; idx++) {
      const d = dividers[idx];
      const did = getAttr(d, 'id') ?? `d${idx}`;
      const channel = getDimName(d);
      if (!channel) return [];
      const valNodes = findChildren(d, 'value');
      const values: number[] = [];
      if (valNodes.length > 0) {
        for (const vn of valNodes) {
          const v = Number.parseFloat(vn.text);
          if (!Number.isFinite(v)) {
            throw new Error(`Invalid ${local} "${rawId}": non-finite divider value "${vn.text}"`);
          }
          values.push(v);
        }
      } else {
        const valStr = getAttr(d, 'value') ?? '';
        const v = Number.parseFloat(valStr);
        if (!Number.isFinite(v)) {
          throw new Error(`Invalid ${local} "${rawId}": non-finite divider value "${valStr}"`);
        }
        values.push(v);
      }
      values.sort((a, b) => a - b);
      const entry = {
        id: did,
        channel,
        values,
        value: values[0],
        axis: idx,
        transform: getDimTransform(d),
        compRef:
          getDimCompRef(d) ?? (hasExplicitUncompAttr(d) ? 'uncompensated' : undefined),
      };
      divList.push(entry);
      divMap.set(did, entry);
    }

    const resolveQuadCompInfo = (
      refs: readonly (string | undefined)[],
    ): { gateCompRef?: string; perDim?: string[] } => {
      const rawRefs = refs.map((r) => (r && r.toLowerCase() !== 'uncompensated' ? r : 'uncompensated'));
      const nonUncomp = rawRefs.filter((r) => r !== 'uncompensated');
      if (nonUncomp.length === 0) {
        return customCompRef?.toLowerCase() === 'uncompensated' ||
          (refs.length > 0 && refs.every((r) => r?.toLowerCase() === 'uncompensated'))
          ? { gateCompRef: 'uncompensated' }
          : {};
      }
      if (rawRefs.every((r) => r === rawRefs[0])) return { gateCompRef: rawRefs[0] };
      return { gateCompRef: nonUncomp[0], perDim: rawRefs };
    };
    const quadCompInfo = resolveQuadCompInfo(divList.slice(0, 2).map((d) => d.compRef));
    const binForLocation = (sortedValues: number[], loc: number): [number, number] => {
      let lo = -Infinity;
      let hi = Infinity;
      for (const v of sortedValues) {
        if (loc >= v) lo = v;
        else {
          hi = v;
          break;
        }
      }
      return [lo, hi];
    };

    // Support valid 1D Gating-ML 2.0 QuadrantGate (1 divider -> RangeGateNode per Quadrant)
    if (divList.length === 1 && local === 'QuadrantGate') {
      const d0 = divList[0];
      const quads = findChildren(node, 'Quadrant');
      const xTx = d0.transform;
      const space: GateCoordinateSpace = xTx ? 'display' : baseCoordinateSpace;
      const seenQids = new Set<string>();
      const out1D: GateNode[] = (quads.length > 0 ? quads : [null]).map((q, qIdx) => {
        let min = d0.value;
        let max = Infinity;
        if (q) {
          const posNode = findChildren(q, 'position')[0];
          const locStr = posNode ? getAttr(posNode, 'location') : undefined;
          const loc = locStr !== undefined ? Number.parseFloat(locStr) : d0.value + 1;
          if (!Number.isFinite(loc)) {
            throw new Error(`Invalid QuadrantGate "${rawId}": non-finite quadrant position "${locStr}"`);
          }
          [min, max] = binForLocation(d0.values, loc);
        }
        const qAttrId = q ? getAttr(q, 'id') : undefined;
        const qCustomName = getCustomName(q);
        let qid =
          quads.length <= 1 ? (overrideId ?? qAttrId ?? rawId) : (qAttrId ?? `${overrideId ?? rawId}_bin${qIdx + 1}`);
        if (seenQids.has(qid)) qid = `${qid}_${qIdx + 1}`;
        seenQids.add(qid);
        const qName =
          quads.length <= 1
            ? (overrideName ?? qCustomName ?? customName ?? qid)
            : overrideName
              ? `${overrideName} (${qIdx + 1})`
              : (qCustomName ?? qAttrId ?? `${customName ?? rawId} (${qIdx + 1})`);
        const rGate: RangeGateNode = {
          id: qid,
          name: qName,
          parentId,
          type: 'range',
          xChannel: d0.channel,
          min,
          max,
          color: customColor,
          coordinateSpace: space,
          ...(xTx ? { xTransform: xTx } : {}),
          ...(!fromWsp ? { halfOpenMax: true } : {}),
          ...((d0.compRef ??
            (customCompRef?.toLowerCase() === 'uncompensated' ? 'uncompensated' : undefined))
            ? {
                compensationRef:
                  d0.compRef ??
                  (customCompRef?.toLowerCase() === 'uncompensated' ? 'uncompensated' : undefined),
              }
            : {}),
          metadata: baseMeta,
        };
        return rGate;
      });
      return wrapInvertedIfNeeded(out1D, isInverted, rawId, name, parentId, customColor, baseMeta);
    }

    // Handle multi-value dividers (>1 value per divider), 3D+ dividers, or partial-position Quadrants via Range/Rectangle + extraDimensions
    const quads = findChildren(node, 'Quadrant');
    const isComplexQuad =
      local === 'QuadrantGate' &&
      quads.length > 0 &&
      (divList.length > 2 ||
        divList.some((d) => d.values.length > 1) ||
        quads.some((q) => !getAttr(q, 'region') && findChildren(q, 'position').length !== 2));

    if (isComplexQuad) {
      const seenQids = new Set<string>();
      const outComplex: GateNode[] = [];
      for (let qIdx = 0; qIdx < quads.length; qIdx++) {
        const q = quads[qIdx];
        const positions = findChildren(q, 'position');
        const axisBounds: Array<{
          channel: string;
          min: number;
          max: number;
          transform?: TransformSpec;
          compRef?: string;
        }> = [];
        for (const p of positions) {
          const ref = getAttr(p, 'divider_ref') ?? '';
          const locStr = getAttr(p, 'location');
          if (locStr === undefined) {
            throw new Error(`Invalid ${local} "${rawId}": quadrant position missing location`);
          }
          const loc = Number.parseFloat(locStr);
          if (!Number.isFinite(loc)) {
            throw new Error(`Invalid ${local} "${rawId}": non-finite quadrant position "${locStr}"`);
          }
          const info = divMap.get(ref);
          if (!info) continue;
          const [lo, hi] = binForLocation(info.values, loc);
          axisBounds.push({
            channel: info.channel,
            min: lo,
            max: hi,
            transform: info.transform,
            compRef: info.compRef,
          });
        }
        if (axisBounds.length === 0) continue;

        const qAttrId = getAttr(q, 'id');
        const qCustomName = getCustomName(q);
        let qid =
          quads.length === 1
            ? (overrideId ?? qAttrId ?? rawId)
            : (qAttrId ?? `${overrideId ?? rawId}_q${qIdx + 1}`);
        if (seenQids.has(qid)) qid = `${qid}_${qIdx + 1}`;
        seenQids.add(qid);
        const qName =
          quads.length === 1
            ? (overrideName ?? qCustomName ?? customName ?? qid)
            : overrideName
              ? `${overrideName} (${qIdx + 1})`
              : (qCustomName ?? qAttrId ?? `${customName ?? rawId} (${qIdx + 1})`);

        if (axisBounds.length === 1) {
          const b0 = axisBounds[0];
          const rGate: RangeGateNode = {
            id: qid,
            name: qName,
            parentId,
            type: 'range',
            xChannel: b0.channel,
            min: b0.min,
            max: b0.max,
            color: customColor,
            coordinateSpace: b0.transform ? 'display' : baseCoordinateSpace,
            ...(b0.transform ? { xTransform: b0.transform } : {}),
            ...(!fromWsp ? { halfOpenMax: true } : {}),
            ...(b0.compRef ? { compensationRef: b0.compRef } : {}),
            metadata: baseMeta,
          };
          outComplex.push(rGate);
        } else {
          const b0 = axisBounds[0];
          const b1 = axisBounds[1];
          const has2DTx = Boolean(b0.transform || b1.transform);
          const qAxisComp = resolveQuadCompInfo(axisBounds.map((b) => b.compRef));
          const extraDims = axisBounds.slice(2).map((b, idx) => ({
            channel: b.channel,
            min: b.min,
            max: b.max,
            ...(b.transform ? { transform: b.transform } : {}),
            ...(b.transform?.boundMin !== undefined ? { boundMin: b.transform.boundMin } : {}),
            ...(b.transform?.boundMax !== undefined ? { boundMax: b.transform.boundMax } : {}),
            ...(qAxisComp.perDim ? { compensationRef: qAxisComp.perDim[idx + 2] } : {}),
          }));
          const rectGate: RectangleGateNode = {
            id: qid,
            name: qName,
            parentId,
            type: 'rectangle',
            xChannel: b0.channel,
            yChannel: b1.channel,
            xMin: b0.min,
            xMax: b0.max,
            yMin: b1.min,
            yMax: b1.max,
            color: customColor,
            coordinateSpace: has2DTx ? 'display' : baseCoordinateSpace,
            ...(has2DTx ? { xTransform: b0.transform ?? IDENTITY_LINEAR, yTransform: b1.transform ?? IDENTITY_LINEAR } : {}),
            ...(!fromWsp ? { halfOpenMax: true } : {}),
            ...(qAxisComp.gateCompRef ? { compensationRef: qAxisComp.gateCompRef } : {}),
            ...(qAxisComp.perDim ? { xCompensationRef: qAxisComp.perDim[0], yCompensationRef: qAxisComp.perDim[1] } : {}),
            ...(extraDims.length > 0 ? { extraDimensions: extraDims } : {}),
            metadata: baseMeta,
          };
          outComplex.push(rectGate);
        }
      }
      return wrapInvertedIfNeeded(outComplex, isInverted, rawId, name, parentId, customColor, baseMeta);
    }

    let xChannel: string;
    let yChannel: string;
    let cx: number;
    let cy: number;
    let xTx: TransformSpec | undefined;
    let yTx: TransformSpec | undefined;

    if (divList.length >= 2) {
      const d0 = divList[0];
      const d1 = divList[1];
      xChannel = d0.channel;
      yChannel = d1.channel;
      cx = d0.value;
      cy = d1.value;
      xTx = d0.transform;
      yTx = d1.transform;
    } else if (local === 'CurlyQuad') {
      // FlowJo CurlyQuad attribute / dimension style fallback
      const dims = findChildren(node, 'dimension');
      xChannel =
        (dims[0] ? getDimName(dims[0]) : undefined) ??
        getAttr(node, 'xAxisName') ??
        getAttr(node, 'xChannel') ??
        '';
      yChannel =
        (dims[1] ? getDimName(dims[1]) : undefined) ??
        getAttr(node, 'yAxisName') ??
        getAttr(node, 'yChannel') ??
        '';
      const cxRaw =
        getAttr(node, 'x') ??
        getAttr(node, 'cx') ??
        getAttr(node, 'xPosition') ??
        (dims[0] ? getAttr(dims[0], 'min') ?? getAttr(dims[0], 'max') : undefined);
      const cyRaw =
        getAttr(node, 'y') ??
        getAttr(node, 'cy') ??
        getAttr(node, 'yPosition') ??
        (dims[1] ? getAttr(dims[1], 'min') ?? getAttr(dims[1], 'max') : undefined);
      cx = cxRaw !== undefined ? Number.parseFloat(cxRaw) : NaN;
      cy = cyRaw !== undefined ? Number.parseFloat(cyRaw) : NaN;
      if (!xChannel || !yChannel || !Number.isFinite(cx) || !Number.isFinite(cy)) {
        throw new Error(`Invalid CurlyQuad "${rawId}": missing channels or finite center coordinates`);
      }
      xTx = getDimTransform(dims[0]);
      yTx = getDimTransform(dims[1]);
    } else {
      throw new Error(`Invalid QuadrantGate "${rawId}": expected at least 1 <divider> element`);
    }

    const qSpace: GateCoordinateSpace = xTx || yTx ? 'display' : baseCoordinateSpace;
    const resolvedXTx = xTx || yTx ? (xTx ?? IDENTITY_LINEAR) : undefined;
    const resolvedYTx = xTx || yTx ? (yTx ?? IDENTITY_LINEAR) : undefined;

    if (quads.length === 0) {
      const explicitRegion = getAttr(node, 'region') ?? getAttr(node, 'quadrant');
      if (explicitRegion !== undefined && !VALID_QUADRANT_REGIONS.has(explicitRegion as QuadrantRegion)) {
        throw new Error(`Invalid ${local} "${rawId}": invalid quadrant region "${explicitRegion}"`);
      }
      const region: QuadrantRegion = (explicitRegion as QuadrantRegion | undefined) ?? 'Q2';
      const single: QuadrantGateNode = {
        id: rawId,
        name,
        parentId,
        type: 'quadrant',
        xChannel,
        yChannel,
        cx,
        cy,
        region,
        color: customColor,
        coordinateSpace: qSpace,
        ...(resolvedXTx ? { xTransform: resolvedXTx } : {}),
        ...(resolvedYTx ? { yTransform: resolvedYTx } : {}),
        ...(quadCompInfo.gateCompRef ? { compensationRef: quadCompInfo.gateCompRef } : {}),
        ...(quadCompInfo.perDim ? { xCompensationRef: quadCompInfo.perDim[0], yCompensationRef: quadCompInfo.perDim[1] } : {}),
        metadata: baseMeta,
      };
      return wrapInvertedIfNeeded([single], isInverted, rawId, name, parentId, customColor, baseMeta);
    }

    const seenQids = new Set<string>();
    const parsedQuads = quads.map((q, qIdx) => {
      const explicitRegion = getAttr(q, 'region');
      if (explicitRegion !== undefined && !VALID_QUADRANT_REGIONS.has(explicitRegion as QuadrantRegion)) {
        throw new Error(`Invalid ${local} "${rawId}": invalid quadrant region "${explicitRegion}"`);
      }
      let region: QuadrantRegion = (explicitRegion as QuadrantRegion | undefined) ?? 'Q2';
      if (!explicitRegion) {
        let xHi = true;
        let yHi = true;
        for (const p of findChildren(q, 'position')) {
          const ref = getAttr(p, 'divider_ref') ?? '';
          const locStr = getAttr(p, 'location');
          if (locStr === undefined) {
            throw new Error(`Invalid ${local} "${rawId}": quadrant position missing location`);
          }
          const loc = Number.parseFloat(locStr);
          if (!Number.isFinite(loc)) {
            throw new Error(`Invalid ${local} "${rawId}": non-finite quadrant position "${locStr}"`);
          }
          const info = divMap.get(ref);
          if (info?.axis === 0) xHi = loc >= info.value;
          else if (info?.axis === 1) yHi = loc >= info.value;
        }
        region = xHi ? (yHi ? 'Q2' : 'Q3') : yHi ? 'Q1' : 'Q4';
      }
      const qAttrId = getAttr(q, 'id');
      const qCustomName = getCustomName(q);
      let qid =
        quads.length === 1
          ? (overrideId ?? qAttrId ?? rawId)
          : (qAttrId ?? `${overrideId ?? rawId}_${region}`);
      if (seenQids.has(qid)) {
        qid = `${qid}_${region}_${qIdx + 1}`;
      }
      seenQids.add(qid);
      const qName =
        quads.length === 1
          ? (overrideName ?? qCustomName ?? customName ?? qid)
          : overrideName
            ? `${overrideName} (${region})`
            : (qCustomName ?? qAttrId ?? `${customName ?? rawId} (${region})`);
      const g: QuadrantGateNode = {
        id: qid,
        name: qName,
        parentId,
        type: 'quadrant',
        xChannel,
        yChannel,
        cx,
        cy,
        region,
        color: customColor,
        coordinateSpace: qSpace,
        ...(resolvedXTx ? { xTransform: resolvedXTx } : {}),
        ...(resolvedYTx ? { yTransform: resolvedYTx } : {}),
        ...(quadCompInfo.gateCompRef ? { compensationRef: quadCompInfo.gateCompRef } : {}),
        ...(quadCompInfo.perDim ? { xCompensationRef: quadCompInfo.perDim[0], yCompensationRef: quadCompInfo.perDim[1] } : {}),
        metadata: baseMeta,
      };
      return g;
    });
    return wrapInvertedIfNeeded(parsedQuads, isInverted, rawId, name, parentId, customColor, baseMeta);
  }

  if (local === 'BooleanGate') {
    const andNode = findChild(node, 'and');
    const orNode = findChild(node, 'or');
    const notNode = findChild(node, 'not');
    const rootOpNode = andNode ?? orNode ?? notNode;
    if (!rootOpNode) {
      throw new Error(`Invalid BooleanGate "${rawId}": missing <and>, <or>, or <not> element`);
    }

    const emitted: GateNode[] = [];
    let subCounter = 0;

    const allocHelperId = (kind: 'comp' | 'sub'): string => {
      subCounter++;
      let cand = `${rawId}__${kind}_${subCounter}`;
      while (parseOptions?.reservedGateIds?.has(cand)) {
        subCounter++;
        cand = `${rawId}__${kind}_${subCounter}`;
      }
      parseOptions?.reservedGateIds?.add(cand);
      return cand;
    };

    const lowerBoolOp = (
      opNode: XmlNode,
      targetId: string,
      targetName: string,
      isRoot: boolean,
    ): string => {
      const opLocal = opNode.localName.toLowerCase();
      const op: BooleanGateNode['op'] =
        opLocal === 'and' ? 'AND' : opLocal === 'or' ? 'OR' : 'NOT';
      const refs: string[] = [];
      for (const ch of opNode.children) {
        const cl = ch.localName.toLowerCase();
        if (cl === 'gatereference') {
          const ref = (getAttr(ch, 'ref') ?? '').trim();
          if (ref.length > 0) {
            const useCompAttr = (getAttr(ch, 'use-as-complement') ?? '').trim().toLowerCase();
            const useComp = useCompAttr === 'true' || useCompAttr === '1';
            if (useComp) {
              const compId = allocHelperId('comp');
              emitted.push({
                id: compId,
                name: `${targetName} (NOT ${ref})`,
                parentId: null,
                type: 'boolean',
                op: 'NOT',
                refs: [ref],
                coordinateSpace: baseCoordinateSpace,
                metadata: baseMeta,
              });
              refs.push(compId);
            } else {
              refs.push(ref);
            }
          }
        } else if (cl === 'and' || cl === 'or' || cl === 'not') {
          const subId = allocHelperId('sub');
          const loweredId = lowerBoolOp(ch, subId, `${targetName} (${cl.toUpperCase()})`, false);
          refs.push(loweredId);
        }
      }
      if (refs.length === 0) {
        throw new Error(`Invalid BooleanGate "${rawId}": <${opLocal}> has no gate references`);
      }
      const g: BooleanGateNode = {
        id: targetId,
        name: targetName,
        parentId: isRoot ? parentId : null,
        type: 'boolean',
        op,
        refs,
        color: isRoot ? customColor : undefined,
        coordinateSpace: baseCoordinateSpace,
        metadata: baseMeta,
      };
      emitted.push(g);
      return targetId;
    };

    lowerBoolOp(rootOpNode, rawId, name, true);
    if (isInverted && emitted.length > 0) {
      const rootGate = emitted[emitted.length - 1];
      const helpers = emitted.slice(0, -1);
      return [
        ...helpers,
        ...wrapInvertedIfNeeded([rootGate], true, rawId, name, parentId, customColor, baseMeta),
      ];
    }
    return emitted;
  }

  return [];
}

function parseTransformNodeList(
  txNodes: readonly XmlNode[],
  transforms: Record<string, TransformSpec>,
  ratioTransforms?: Record<string, GatingMlRatioTransform>,
): void {
  const parseBound = (tx: XmlNode, inner: XmlNode, attr: 'boundMin' | 'boundMax'): number | undefined => {
    const rawAttr = getAttr(tx, attr) ?? getAttr(inner, attr);
    if (rawAttr !== undefined) {
      const v = Number.parseFloat(rawAttr);
      return Number.isFinite(v) ? v : undefined;
    }
    const ci = findChild(inner, 'custom_info') ?? findChild(tx, 'custom_info');
    if (ci) {
      const rawText = findChild(ci, attr)?.text?.trim();
      if (rawText) {
        const v = Number.parseFloat(rawText);
        return Number.isFinite(v) ? v : undefined;
      }
    }
    return undefined;
  };

  for (const tx of txNodes) {
    const id = getAttr(tx, 'id') ?? '';
    if (!id) continue;
    const logicle = findChild(tx, 'logicle') ?? findChild(tx, 'biex');
    const hyperlog = findChild(tx, 'hyperlog');
    const fasinh = findChild(tx, 'fasinh');
    const flin = findChild(tx, 'flin');
    const flog = findChild(tx, 'flog');
    const fratio = findChild(tx, 'fratio');

    if (logicle) {
      const norm = normalizeLogicleParams(
        Number.parseFloat(getAttr(logicle, 'T') ?? getAttr(logicle, 'maxRange') ?? '262144'),
        Number.parseFloat(getAttr(logicle, 'W') ?? getAttr(logicle, 'width') ?? '0.5'),
        Number.parseFloat(getAttr(logicle, 'M') ?? getAttr(logicle, 'pos') ?? '4.5'),
        Number.parseFloat(getAttr(logicle, 'A') ?? getAttr(logicle, 'neg') ?? '0'),
      );
      const boundMin = parseBound(tx, logicle, 'boundMin');
      const boundMax = parseBound(tx, logicle, 'boundMax');
      transforms[id] = {
        type: 'logicle',
        ...norm,
        ...(boundMin !== undefined ? { boundMin } : {}),
        ...(boundMax !== undefined ? { boundMax } : {}),
      };
    } else if (hyperlog) {
      const norm = normalizeHyperlogParams(
        Number.parseFloat(getAttr(hyperlog, 'T') ?? getAttr(hyperlog, 'maxRange') ?? '262144'),
        Number.parseFloat(getAttr(hyperlog, 'W') ?? getAttr(hyperlog, 'width') ?? '0.5'),
        Number.parseFloat(getAttr(hyperlog, 'M') ?? getAttr(hyperlog, 'pos') ?? '4.5'),
        Number.parseFloat(getAttr(hyperlog, 'A') ?? getAttr(hyperlog, 'neg') ?? '0'),
      );
      const boundMin = parseBound(tx, hyperlog, 'boundMin');
      const boundMax = parseBound(tx, hyperlog, 'boundMax');
      transforms[id] = {
        type: 'hyperlog',
        ...norm,
        ...(boundMin !== undefined ? { boundMin } : {}),
        ...(boundMax !== undefined ? { boundMax } : {}),
      };
    } else if (fasinh) {
      const rawT = Number.parseFloat(getAttr(fasinh, 'T') ?? '10000');
      const T = Number.isFinite(rawT) && rawT > 0 ? rawT : 10000;
      const rawM = Number.parseFloat(getAttr(fasinh, 'M') ?? '4.5');
      const M = Number.isFinite(rawM) && rawM > 0 ? rawM : 4.5;
      const rawA = Number.parseFloat(getAttr(fasinh, 'A') ?? '0');
      const A = Number.isFinite(rawA) && rawA >= 0 ? rawA : 0;
      const ci = findChild(fasinh, 'custom_info') ?? findChild(tx, 'custom_info');
      const explicitCf = getAttr(fasinh, 'cofactor') ?? (ci ? findChild(ci, 'cofactor')?.text?.trim() : undefined);
      let cofactor: number;
      if (explicitCf !== undefined) {
        const rawCf = Number.parseFloat(explicitCf);
        cofactor = Number.isFinite(rawCf) && rawCf > 0 ? rawCf : 5;
      } else {
        cofactor = fasinhMToCofactor(T, M);
      }
      const safeCf = Number.isFinite(cofactor) && cofactor > 0 ? cofactor : 5;
      const isUnnorm = (ci ? findChild(ci, 'arcsinhUnnormalized')?.text?.trim().toLowerCase() : '') === 'true';
      const customMinText = ci ? findChild(ci, 'arcsinhMin')?.text?.trim() : undefined;
      const customMin = customMinText !== undefined ? Number.parseFloat(customMinText) : undefined;
      const minVal =
        customMin !== undefined && Number.isFinite(customMin) ? customMin : fasinhAToMin(safeCf, A);
      const boundMin = parseBound(tx, fasinh, 'boundMin');
      const boundMax = parseBound(tx, fasinh, 'boundMax');
      transforms[id] = {
        type: 'arcsinh',
        cofactor: safeCf,
        ...(isUnnorm ? {} : { min: minVal, max: T }),
        ...(boundMin !== undefined ? { boundMin } : {}),
        ...(boundMax !== undefined ? { boundMax } : {}),
      };
    } else if (flin) {
      // ISAC Gating-ML 2.0 §6.2: f_lin(x, T, A) = (x + A) / (T + A) => x_min = -A
      const rawA = Number.parseFloat(getAttr(flin, 'A') ?? '0');
      const rawMax = Number.parseFloat(getAttr(flin, 'T') ?? '262144');
      const ci = findChild(flin, 'custom_info') ?? findChild(tx, 'custom_info');
      const customMinText = ci ? findChild(ci, 'linearMin')?.text?.trim() : undefined;
      const customMaxText = ci ? findChild(ci, 'linearMax')?.text?.trim() : undefined;
      const customGainText = ci ? findChild(ci, 'linearGain')?.text?.trim() : undefined;
      const customMin = customMinText !== undefined ? Number.parseFloat(customMinText) : undefined;
      const customMax = customMaxText !== undefined ? Number.parseFloat(customMaxText) : undefined;
      const customGain = customGainText !== undefined ? Number.parseFloat(customGainText) : undefined;
      const min =
        customMin !== undefined && Number.isFinite(customMin)
          ? customMin
          : Number.isFinite(rawA)
            ? rawA === 0
              ? 0
              : -rawA
            : 0;
      const max =
        customMax !== undefined && Number.isFinite(customMax) && customMax > min
          ? customMax
          : Number.isFinite(rawMax) && rawMax > min
            ? rawMax
            : Math.max(min + 1, 262144);
      const boundMin = parseBound(tx, flin, 'boundMin');
      const boundMax = parseBound(tx, flin, 'boundMax');
      transforms[id] = {
        type: 'linear',
        min,
        max,
        ...(customGain !== undefined && Number.isFinite(customGain) && customGain > 0
          ? { gain: customGain }
          : {}),
        ...(boundMin !== undefined ? { boundMin } : {}),
        ...(boundMax !== undefined ? { boundMax } : {}),
      };
    } else if (flog) {
      const rawT = Number.parseFloat(getAttr(flog, 'T') ?? '262144');
      const T = Number.isFinite(rawT) && rawT > 0 ? rawT : 262144;
      const rawM = Number.parseFloat(getAttr(flog, 'M') ?? '4.5');
      const M = Number.isFinite(rawM) && rawM > 0 ? rawM : 4.5;
      const maxD = Math.log10(T);
      const boundMin = parseBound(tx, flog, 'boundMin');
      const boundMax = parseBound(tx, flog, 'boundMax');
      transforms[id] = {
        type: 'log10',
        minDecade: maxD - M,
        maxDecade: maxD,
        ...(boundMin !== undefined ? { boundMin } : {}),
        ...(boundMax !== undefined ? { boundMax } : {}),
      };
    } else if (fratio && ratioTransforms) {
      const dims = findChildren(fratio, 'fcs-dimension');
      const pDims = dims.length >= 2 ? dims : findChildren(fratio, 'parameter');
      const numerator = pDims[0] ? (getAttr(pDims[0], 'name') ?? '').trim() : '';
      const denominator = pDims[1] ? (getAttr(pDims[1], 'name') ?? '').trim() : '';
      if (numerator && denominator) {
        const rawA = Number.parseFloat(getAttr(fratio, 'A') ?? '1');
        const rawB = Number.parseFloat(getAttr(fratio, 'B') ?? '0');
        const rawC = Number.parseFloat(getAttr(fratio, 'C') ?? '0');
        const boundMin = parseBound(tx, fratio, 'boundMin');
        const boundMax = parseBound(tx, fratio, 'boundMax');
        ratioTransforms[id] = {
          numerator,
          denominator,
          A: Number.isFinite(rawA) ? rawA : 1,
          B: Number.isFinite(rawB) ? rawB : 0,
          C: Number.isFinite(rawC) ? rawC : 0,
          ...(boundMin !== undefined ? { boundMin } : {}),
          ...(boundMax !== undefined ? { boundMax } : {}),
        };
      }
    }
  }
}

/**
 * Parse a Gating-ML 2.0 (and 1.5) XML document into GateNode[], TransformSpec map,
 * optional <transforms:spectrumMatrix> spillover matrices, and optional <transforms:fratio> definitions.
 *
 * By default (`strict: true`), throws a descriptive Error if any gate has an unresolved
 * `parent_id` or missing boolean `gateReference` instead of silently dropping orphan gates.
 * Pass `{ strict: false }` to drop unlinked gates and receive structured `warnings` and `droppedGateIds`.
 */
export function parseGatingMl(xml: string, options: ParseGatingMlOptions = {}): GatingMlDocument {
  const strict = options.strict !== false;
  const root = parseXml(xml);
  const gates: GateNode[] = [];
  const transforms: Record<string, TransformSpec> = Object.create(null);
  const ratioTransforms: Record<string, GatingMlRatioTransform> = Object.create(null);
  const spilloverMatrices: GatingMlSpilloverEntry[] = [];
  const unmixingModels: SpectralUnmixingModel[] = [];
  const spectrumAliasMap = new Map<string, Record<string, string>>();

  // ISAC Gating-ML 2.0 standard: <transforms:transformation> as direct children of <gating:Gating-ML>
  parseTransformNodeList(findChildren(root, 'transformation'), transforms, ratioTransforms);
  // Backward-compatible support for legacy <transforms:transformations> wrapper
  const txBlock = findChild(root, 'transformations');
  if (txBlock) {
    parseTransformNodeList(findChildren(txBlock, 'transformation'), transforms, ratioTransforms);
  }

  // Parse <transforms:spectrumMatrix> and <transforms:spilloverMatrix> (including standalone root elements)
  const matrixNodes: XmlNode[] = [];
  if (root.localName === 'spectrumMatrix' || root.localName === 'spilloverMatrix') {
    matrixNodes.push(root);
  }
  matrixNodes.push(
    ...findDescendants(root, 'spectrumMatrix'),
    ...findDescendants(root, 'spilloverMatrix'),
  );
  const knownMatrixIds = new Set<string>();
  for (const smNode of matrixNodes) {
    const parsed = parseSpectrumMatrixNode(smNode);
    if (parsed) {
      knownMatrixIds.add(parsed.id);
      if (parsed.spectralModel) {
        unmixingModels.push(parsed.spectralModel);
      }
      if (parsed.spillover) {
        spilloverMatrices.push(parsed);
      }
      if (parsed.fluorochromeToDetector) {
        spectrumAliasMap.set(parsed.id, parsed.fluorochromeToDetector);
      }
    }
  }

  const gateTags = new Set([
    'PolygonGate',
    'RectangleGate',
    'EllipsoidGate',
    'QuadrantGate',
    'BooleanGate',
  ]);

  // Pre-collect all declared XML gate IDs so synthetic __comp_* / __sub_* helpers never collide with real gate IDs
  const reservedGateIds = new Set<string>();
  const collectIdsFromContainer = (container: XmlNode) => {
    for (const child of container.children) {
      if (gateTags.has(child.localName)) {
        const gid = (getAttr(child, 'id') ?? '').trim();
        if (gid) reservedGateIds.add(gid);
        if (child.localName === 'QuadrantGate') {
          for (const q of findChildren(child, 'Quadrant')) {
            const qid = (getAttr(q, 'id') ?? '').trim();
            if (qid) reservedGateIds.add(qid);
          }
        }
      } else if (child.localName.toLowerCase() === 'sample') {
        collectIdsFromContainer(child);
      }
    }
  };
  collectIdsFromContainer(root);

  const droppedGateIds: string[] = [];
  const warnings: string[] = [];

  const parseOpts: ParseGatingMlGateOptions = {
    fromWsp: false,
    strict,
    strictEllipsoidCovariance: options.strictEllipsoidCovariance === true,
    spectrumMatrices: spectrumAliasMap.size > 0 ? spectrumAliasMap : undefined,
    knownMatrixIds,
    ratioTransforms: Object.keys(ratioTransforms).length > 0 ? ratioTransforms : undefined,
    reservedGateIds,
    droppedGateIds,
    warnings,
  };

  const collectFromContainer = (container: XmlNode) => {
    for (const child of container.children) {
      if (gateTags.has(child.localName)) {
        gates.push(...parseGatingMlGateNode(child, undefined, undefined, undefined, transforms, undefined, parseOpts));
      } else if (child.localName.toLowerCase() === 'sample') {
        collectFromContainer(child);
      }
    }
  };
  collectFromContainer(root);

  // Detect gates whose parent_id or boolean gateReference points to a missing gate ID
  let pruned = gates;
  let changed = true;
  while (changed) {
    changed = false;
    const validIds = new Set(pruned.map((g) => g.id));
    const next: GateNode[] = [];
    for (const g of pruned) {
      const reasons: string[] = [];
      const normParent = normalizeParentId(g.parentId);
      if (normParent && !validIds.has(normParent)) {
        reasons.push(`missing parent_id "${normParent}"`);
      }
      if (g.type === 'boolean') {
        const missingRefs = g.refs.filter((r) => !validIds.has(r));
        if (missingRefs.length > 0) {
          reasons.push(`missing gateReference ${missingRefs.map((r) => `"${r}"`).join(', ')}`);
        }
      }
      if (reasons.length > 0) {
        if (!droppedGateIds.includes(g.id)) droppedGateIds.push(g.id);
        warnings.push(`Gate "${g.id}" has unresolved reference(s): ${reasons.join('; ')}`);
        changed = true;
      } else {
        next.push(g);
      }
    }
    pruned = next;
  }

  if (droppedGateIds.length > 0 && strict) {
    throw new Error(
      `Unresolved/orphan gate reference(s) in Gating-ML document (${droppedGateIds.length} gate(s): ${droppedGateIds.join(', ')}): ${warnings.join(' | ')}`,
    );
  }

  // Validate DAG acyclicity across both parent_id and boolean gateReference edges
  if (pruned.length > 0) {
    try {
      topologicalSortGates(pruned);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (strict) {
        throw new Error(`Invalid Gating-ML gating DAG: ${msg}`);
      }
      warnings.push(`Invalid Gating-ML gating DAG: ${msg}`);
    }
  }

  return {
    gates: pruned,
    transforms,
    ...(spilloverMatrices.length > 0 ? { spilloverMatrices } : {}),
    ...(unmixingModels.length > 0 ? { unmixingModels } : {}),
    ...(Object.keys(ratioTransforms).length > 0 ? { ratioTransforms } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(droppedGateIds.length > 0 ? { droppedGateIds } : {}),
  };
}
