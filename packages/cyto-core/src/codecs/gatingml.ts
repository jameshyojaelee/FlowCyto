import { forwardTransformValue, inverseTransformValue } from '../transforms.js';
import type {
  BooleanGateNode,
  EllipseGateNode,
  GateCoordinateSpace,
  GateNode,
  PolygonGateNode,
  QuadrantGateNode,
  QuadrantRegion,
  RangeGateNode,
  RectangleGateNode,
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
  spillover: SpilloverMatrixData;
  fluorochromeToDetector?: Record<string, string>;
}

export interface GatingMlDocument {
  gates: GateNode[];
  transforms: Record<string, TransformSpec>;
  spilloverMatrices?: GatingMlSpilloverEntry[];
  ratioTransforms?: Record<string, GatingMlRatioTransform>;
}

const COMP_PREFIX_RE = /^(?:FJComp-|Comp-|Comp_|Unmixed-)/i;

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
    const channels = rows.map((r) => getAttr(r, 'parameter') ?? '');
    const colIndex = new Map(channels.map((c, i) => [c, i]));
    const n = channels.length;
    const matrix: number[][] = Array.from({ length: n }, (_, r) =>
      Array.from({ length: n }, (_, c) => (r === c ? 1 : 0)),
    );
    rows.forEach((rowNode, rIdx) => {
      for (const coeff of findChildren(rowNode, 'coefficient')) {
        const param = getAttr(coeff, 'parameter') ?? '';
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
    const n = matrix.length;
    if (n === 0) return undefined;
    const channels =
      detectors.length === n
        ? detectors
        : fluorochromes.length === n
          ? fluorochromes
          : detectors.length > 0
            ? detectors
            : fluorochromes;
    if (channels.length === 0) return undefined;

    const fluorochromeToDetector: Record<string, string> = Object.create(null);
    if (fluorochromes.length === detectors.length && fluorochromes.length > 0) {
      for (let i = 0; i < fluorochromes.length; i++) {
        fluorochromeToDetector[fluorochromes[i]] = detectors[i];
      }
    }

    return {
      id,
      name,
      spillover: { channels, matrix, sourceKeyword: 'imported' },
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

/** Convert Logicle W (decades) into FlowJo v10 negative width-basis: width = -T * 10^{-(M - 2W)}. */
export function logicleWToFlowJoWidth(T: number, W: number, M: number): number {
  const safeT = Number.isFinite(T) && T > 0 ? T : 262144;
  const safeM = Number.isFinite(M) && M > 0 ? M : 4.5;
  const safeW = Number.isFinite(W) && W >= 0 ? Math.min(W, safeM / 2 - 1e-6) : 0.5;
  const val = -safeT * Math.pow(10, -(safeM - 2 * safeW));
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
  const maxW = Math.max(0, M / 2 - 1e-6);
  let W: number;
  if (!Number.isFinite(rawW)) {
    W = Math.min(0.5, maxW);
  } else if (rawW < 0) {
    // FlowJo negative width-basis conversion:
    // Standard formula: W = (M - log10(T / |width|)) / 2.
    // Note: FlowJo v10 exports pos = log10(T) - 1 (e.g. 4.418539922 for T=262144) with width=-10 or -7.943282,
    // where (M - log10(T/|width|))/2 <= 0; in that case use FlowJo/CytoML width_decades = log10(|width|)/2.
    const absW = Math.abs(rawW);
    const converted = (M - Math.log10(T / absW)) / 2;
    if (converted <= 1e-4 && absW > 1) {
      W = Math.max(0, Math.min(maxW, Math.log10(absW) / 2));
    } else {
      W = Math.max(0, Math.min(maxW, converted));
    }
  } else {
    W = Math.max(0, Math.min(maxW, rawW));
  }
  const minA = W === 0 ? 0 : -W;
  const maxA = Math.max(minA, Math.min(M - 2 * W, 150 - M));
  let A = Number.isFinite(rawA) ? rawA : 0;
  A = Math.max(minA, Math.min(maxA, A));
  return { T, W, M, A };
}

function serializeTransformElement(id: string, spec: TransformSpec, indent = '  '): string {
  const eId = escapeXml(id);
  const boundAttrs =
    (spec.boundMin !== undefined && Number.isFinite(spec.boundMin)
      ? ` transforms:boundMin="${spec.boundMin}"`
      : '') +
    (spec.boundMax !== undefined && Number.isFinite(spec.boundMax)
      ? ` transforms:boundMax="${spec.boundMax}"`
      : '');
  switch (spec.type) {
    case 'logicle':
      return `${indent}<transforms:transformation transforms:id="${eId}"${boundAttrs}>
${indent}  <transforms:logicle transforms:T="${spec.T}" transforms:W="${spec.W}" transforms:M="${spec.M}" transforms:A="${spec.A}"/>
${indent}</transforms:transformation>`;
    case 'arcsinh': {
      const T = spec.max ?? 10000;
      const M = fasinhCofactorToM(T, spec.cofactor);
      const A = fasinhMinToA(spec.cofactor, spec.min);
      return `${indent}<transforms:transformation transforms:id="${eId}"${boundAttrs}>
${indent}  <transforms:fasinh transforms:T="${T}" transforms:M="${M}" transforms:A="${A}"/>
${indent}</transforms:transformation>`;
    }
    case 'linear': {
      const rawA = -(spec.min ?? 0);
      const safeA = Object.is(rawA, -0) ? 0 : rawA;
      return `${indent}<transforms:transformation transforms:id="${eId}"${boundAttrs}>
${indent}  <transforms:flin transforms:T="${spec.max ?? 262144}" transforms:A="${safeA}"/>
${indent}</transforms:transformation>`;
    }
    case 'log10':
      return `${indent}<transforms:transformation transforms:id="${eId}"${boundAttrs}>
${indent}  <transforms:flog transforms:T="${Math.pow(10, spec.maxDecade ?? 5.5)}" transforms:M="${(spec.maxDecade ?? 5.5) - (spec.minDecade ?? 0)}"/>
${indent}</transforms:transformation>`;
  }
}

export interface SerializeGateOptions {
  transforms?: Record<string, TransformSpec>;
  mode?: 'gatingml' | 'wsp';
  /** Optional map of TransformSpec key -> emitted transformation ID for gating:transformation-ref */
  transformRefIds?: Map<string, string>;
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
  const id = escapeXml(outGate.id);
  const normParent = normalizeParentId(outGate.parentId);
  const parentAttr = normParent ? ` gating:parent_id="${escapeXml(normParent)}"` : '';
  const minAttr = (v: number | undefined): string =>
    v !== undefined && Number.isFinite(v) ? ` gating:min="${v}"` : '';
  const maxAttr = (v: number | undefined): string =>
    v !== undefined && Number.isFinite(v) ? ` gating:max="${v}"` : '';
  const xTxAttr = xTxRef ? ` gating:transformation-ref="${escapeXml(xTxRef)}"` : '';
  const yTxAttr = yTxRef ? ` gating:transformation-ref="${escapeXml(yTxRef)}"` : '';
  const compAttr = outGate.compensationRef
    ? ` gating:compensation-ref="${escapeXml(outGate.compensationRef)}"`
    : '';

  const customParts: string[] = [`<flowcyto:name>${escapeXml(outGate.name)}</flowcyto:name>`];
  if (outGate.color) {
    customParts.push(`<flowcyto:color>${escapeXml(outGate.color)}</flowcyto:color>`);
  }
  if (!isRaw && !xTxRef && !yTxRef && !flowjoFoci256 && outGate.type !== 'boolean') {
    customParts.push('<flowcyto:coordinateSpace>display</flowcyto:coordinateSpace>');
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
${indent}  <gating:dimension${xTxAttr}${compAttr}><data-type:fcs-dimension data-type:name="${escapeXml(outGate.xChannel)}"/></gating:dimension>
${indent}  <gating:dimension${yTxAttr}${compAttr}><data-type:fcs-dimension data-type:name="${escapeXml(outGate.yChannel)}"/></gating:dimension>
${verts}
${indent}</gating:PolygonGate>`;
    }
    case 'rectangle': {
      const extraDimXml = (outGate.extraDimensions ?? [])
        .map((ed) => {
          const eTxRef = resolveTxRefId(ed.transform, undefined, options.transformRefIds);
          const eTxAttr = eTxRef ? ` gating:transformation-ref="${escapeXml(eTxRef)}"` : '';
          return `\n${indent}  <gating:dimension${minAttr(ed.min)}${maxAttr(ed.max)}${eTxAttr}${compAttr}><data-type:fcs-dimension data-type:name="${escapeXml(ed.channel)}"/></gating:dimension>`;
        })
        .join('');
      return `${indent}<gating:RectangleGate gating:id="${id}"${parentAttr}>
${nameCustom}
${indent}  <gating:dimension${minAttr(outGate.xMin)}${maxAttr(outGate.xMax)}${xTxAttr}${compAttr}><data-type:fcs-dimension data-type:name="${escapeXml(outGate.xChannel)}"/></gating:dimension>
${indent}  <gating:dimension${minAttr(outGate.yMin)}${maxAttr(outGate.yMax)}${yTxAttr}${compAttr}><data-type:fcs-dimension data-type:name="${escapeXml(outGate.yChannel)}"/></gating:dimension>${extraDimXml}
${indent}</gating:RectangleGate>`;
    }
    case 'range':
      return `${indent}<gating:RectangleGate gating:id="${id}"${parentAttr}>
${nameCustom}
${indent}  <gating:dimension${minAttr(outGate.min)}${maxAttr(outGate.max)}${xTxAttr}${compAttr}><data-type:fcs-dimension data-type:name="${escapeXml(outGate.xChannel)}"/></gating:dimension>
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
${indent}  <gating:dimension${compAttr}><data-type:fcs-dimension data-type:name="${escapeXml(outGate.xChannel)}"/></gating:dimension>
${indent}  <gating:dimension${compAttr}><data-type:fcs-dimension data-type:name="${escapeXml(outGate.yChannel)}"/></gating:dimension>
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
            const tx = nd.transforms?.[idx];
            const txRef = resolveTxRefId(tx, undefined, options.transformRefIds);
            const txAttr = txRef ? ` gating:transformation-ref="${escapeXml(txRef)}"` : '';
            return `${indent}  <gating:dimension${txAttr}${compAttr}><data-type:fcs-dimension data-type:name="${escapeXml(ch)}"/></gating:dimension>`;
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
${indent}  <gating:dimension${xTxAttr}${compAttr}><data-type:fcs-dimension data-type:name="${escapeXml(outGate.xChannel)}"/></gating:dimension>
${indent}  <gating:dimension${yTxAttr}${compAttr}><data-type:fcs-dimension data-type:name="${escapeXml(outGate.yChannel)}"/></gating:dimension>
${indent}  <gating:mean><gating:coordinate data-type:value="${outGate.cx}"/><gating:coordinate data-type:value="${outGate.cy}"/></gating:mean>
${indent}  <gating:covarianceMatrix>
${indent}    <gating:row><gating:entry data-type:value="${c00}"/><gating:entry data-type:value="${c01}"/></gating:row>
${indent}    <gating:row><gating:entry data-type:value="${c10}"/><gating:entry data-type:value="${c11}"/></gating:row>
${indent}  </gating:covarianceMatrix>
${indent}  <gating:distanceSquare data-type:value="1"/>
${indent}</gating:EllipsoidGate>`;
    }
    case 'quadrant': {
      const regionId = `${outGate.id}`;
      // Map Q1(-/+), Q2(+/+), Q3(+/-), Q4(-/-) to Gating-ML QuadrantGate divider position
      const xStep = Math.max(1, Math.abs(outGate.cx) * 0.1);
      const yStep = Math.max(1, Math.abs(outGate.cy) * 0.1);
      const xPos = outGate.region === 'Q2' || outGate.region === 'Q3' ? outGate.cx + xStep : outGate.cx - xStep;
      const yPos = outGate.region === 'Q1' || outGate.region === 'Q2' ? outGate.cy + yStep : outGate.cy - yStep;
      return `${indent}<gating:QuadrantGate gating:id="${id}_qg"${parentAttr}>
${nameCustom}
${indent}  <gating:divider gating:id="${id}_dx"${xTxAttr}${compAttr}><data-type:fcs-dimension data-type:name="${escapeXml(outGate.xChannel)}"/><gating:value>${outGate.cx}</gating:value></gating:divider>
${indent}  <gating:divider gating:id="${id}_dy"${yTxAttr}${compAttr}><data-type:fcs-dimension data-type:name="${escapeXml(outGate.yChannel)}"/><gating:value>${outGate.cy}</gating:value></gating:divider>
${indent}  <gating:Quadrant gating:id="${escapeXml(regionId)}">
${indent}    <gating:position gating:divider_ref="${id}_dx" gating:location="${xPos}"/>
${indent}    <gating:position gating:divider_ref="${id}_dy" gating:location="${yPos}"/>
${indent}  </gating:Quadrant>
${indent}</gating:QuadrantGate>`;
    }
    case 'boolean': {
      const opTag = outGate.op === 'AND' ? 'and' : outGate.op === 'OR' ? 'or' : 'not';
      const refs = outGate.refs
        .map((r) => `${indent}    <gating:gateReference gating:ref="${escapeXml(r)}"/>`)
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
 * Serialize gates and optional transforms into a standards-compliant Gating-ML 2.0 XML string.
 * Per ISAC Gating-ML 2.0 XSD, <transforms:transformation> elements are direct children of <gating:Gating-ML>.
 * Preserves display-space coordinates with gating:transformation-ref for gates with explicit or nonlinear transforms.
 */
export function writeGatingMl(
  gates: readonly GateNode[],
  transforms: Record<string, TransformSpec> = {},
): string {
  const emittedTransforms = new Map<string, TransformSpec>();
  const transformRefIds = new Map<string, string>();
  const registerTx = (preferredId: string, spec: TransformSpec | undefined) => {
    if (!spec || isIdentityLinear(spec)) return;
    const key = JSON.stringify(spec);
    if (transformRefIds.has(key)) return;
    let id = preferredId;
    let idx = 2;
    while (emittedTransforms.has(id)) {
      id = `${preferredId}_${idx++}`;
    }
    emittedTransforms.set(id, spec);
    transformRefIds.set(key, id);
  };

  for (const [k, v] of Object.entries(transforms)) {
    emittedTransforms.set(k, v);
    const key = JSON.stringify(v);
    if (!transformRefIds.has(key)) transformRefIds.set(key, k);
  }

  // Ensure any gate-specific transform across all gate types is emitted so transformation-ref resolves cleanly
  for (const g of gates) {
    if (g.type === 'boolean') continue;
    registerTx(`tx_${g.id}_x`, g.xTransform);
    registerTx(`tx_${g.id}_y`, g.yTransform);
    if (g.extraDimensions) {
      g.extraDimensions.forEach((ed, idx) => registerTx(`tx_${g.id}_d${idx + 3}`, ed.transform));
    }
    if (g.ndEllipsoid?.transforms) {
      g.ndEllipsoid.transforms.forEach((tx, idx) => registerTx(`tx_${g.id}_nd${idx + 1}`, tx));
    }
  }

  const transformEntries = Array.from(emittedTransforms.entries());
  const transformBlock =
    transformEntries.length > 0
      ? `${transformEntries.map(([k, v]) => serializeTransformElement(k, v, '  ')).join('\n')}\n`
      : '';

  const gateBlocks = gates
    .map((g) => serializeGatingMlGate(g, '  ', { transforms, mode: 'gatingml', transformRefIds }))
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<gating:Gating-ML
  xmlns:gating="http://www.isac-net.org/std/Gating-ML/v2.0/gating"
  xmlns:data-type="http://www.isac-net.org/std/Gating-ML/v2.0/datatypes"
  xmlns:transforms="http://www.isac-net.org/std/Gating-ML/v2.0/transformations"
  xmlns:flowcyto="https://flowcyto.org/ns/1.0">
${transformBlock}${gateBlocks}
</gating:Gating-ML>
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
    const innerId = `${inner.id}__inner`;
    const baseGate: GateNode = {
      ...inner,
      id: innerId,
      name: `${inner.name} (excluded region)`,
    };
    const notGate: BooleanGateNode = {
      id: inner.id,
      name: inner.name,
      parentId: inner.parentId,
      type: 'boolean',
      op: 'NOT',
      refs: [innerId],
      color: customColor ?? inner.color,
      coordinateSpace: inner.coordinateSpace,
      metadata: baseMeta,
    };
    return [baseGate, notGate];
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
  spectrumMatrices?: Map<string, Record<string, string>>;
  ratioTransforms?: Record<string, GatingMlRatioTransform>;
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
  const rawSpace = getAttr(node, 'coordinateSpace') ?? customSpace;
  // Standard Gating-ML 2.0 & FlowJo .wsp gates without explicit FlowCyto display tag are in raw FCS coordinates
  const baseCoordinateSpace: GateCoordinateSpace =
    rawSpace === 'display' || rawSpace === 'raw' ? rawSpace : 'raw';
  const name = overrideName ?? customName ?? rawId;
  const isInverted = overrideInverted === true || getAttr(node, 'eventsInside') === '0';

  const getDimCompRef = (dimNode: XmlNode | undefined): string | undefined => {
    if (!dimNode) return undefined;
    const raw = (getAttr(dimNode, 'compensation-ref') ?? '').trim();
    if (!raw || raw.toLowerCase() === 'uncompensated') return undefined;
    return raw;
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
        return `fratio(${r.numerator},${r.denominator},${r.A},${r.B},${r.C})`;
      }
      return '';
    }
    return resolveCompAlias(getAttr(dimNode, 'name') ?? '', compRef);
  };

  const getDimTransform = (dimNode: XmlNode | undefined): TransformSpec | undefined => {
    if (!dimNode || !transforms) return undefined;
    const ref = getAttr(dimNode, 'transformation-ref');
    if (!ref) return undefined;
    return Object.prototype.hasOwnProperty.call(transforms, ref) ? transforms[ref] : undefined;
  };

  const firstCompRef = (dimNodes: readonly (XmlNode | undefined)[]): string | undefined => {
    for (const d of dimNodes) {
      const c = getDimCompRef(d);
      if (c) return c;
    }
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
    const compRef = firstCompRef([dims[0], dims[1]]);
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
      ...(compRef ? { compensationRef: compRef } : {}),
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
      const compRef = getDimCompRef(dims[0]);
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
    const compRef = firstCompRef(dims);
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
      ...(compRef ? { compensationRef: compRef } : {}),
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
        if (chTxX && chTxY) {
          useTxX = chTxX;
          useTxY = chTxY;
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
        (axisScaleExceeds256(useTxX) || axisScaleExceeds256(useTxY));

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
        metadata: baseMeta,
      };
      return wrapInvertedIfNeeded([g], isInverted, rawId, name, parentId, customColor, baseMeta);
    }

    const meanNode = findChild(node, 'mean');
    const meanCoords = meanNode ? findChildren(meanNode, 'coordinate') : [];
    const compRef = firstCompRef(dims);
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
        ...(compRef ? { compensationRef: compRef } : {}),
        ndEllipsoid: {
          channels,
          mean,
          covariance,
          distanceSquare: distSq,
          ...(hasAnyTx ? { transforms: dimTxs } : {}),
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
    const c11Raw = getAttr(r1[1], 'value');
    if (c00Raw === undefined || c01Raw === undefined || c11Raw === undefined) {
      throw new Error(`Invalid EllipsoidGate "${rawId}": missing covariance matrix entry values`);
    }
    const c00 = Number.parseFloat(c00Raw);
    const c01 = Number.parseFloat(c01Raw);
    const c11 = Number.parseFloat(c11Raw);

    if (
      !Number.isFinite(cx) ||
      !Number.isFinite(cy) ||
      !Number.isFinite(c00) ||
      !Number.isFinite(c01) ||
      !Number.isFinite(c11) ||
      !Number.isFinite(distSq)
    ) {
      throw new Error(`Invalid EllipsoidGate "${rawId}": non-finite numeric parameter`);
    }
    if (distSq <= 0 || c00 <= 0 || c11 <= 0 || c00 * c11 - c01 * c01 <= 0) {
      throw new Error(`Invalid EllipsoidGate "${rawId}": covariance matrix must be positive definite and distanceSquare > 0`);
    }
    const { rx, ry, angleRad } = covarianceToEllipse(c00, c01, c11, distSq);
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
      ...(compRef ? { compensationRef: compRef } : {}),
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
        compRef: getDimCompRef(d),
      };
      divList.push(entry);
      divMap.set(did, entry);
    }

    const quadCompRef = divList.find((d) => d.compRef)?.compRef;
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
          ...(quadCompRef ? { compensationRef: quadCompRef } : {}),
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
            ...(quadCompRef ? { compensationRef: quadCompRef } : {}),
            metadata: baseMeta,
          };
          outComplex.push(rGate);
        } else {
          const b0 = axisBounds[0];
          const b1 = axisBounds[1];
          const has2DTx = Boolean(b0.transform || b1.transform);
          const extraDims = axisBounds.slice(2).map((b) => ({
            channel: b.channel,
            min: b.min,
            max: b.max,
            ...(b.transform ? { transform: b.transform } : {}),
            ...(b.transform?.boundMin !== undefined ? { boundMin: b.transform.boundMin } : {}),
            ...(b.transform?.boundMax !== undefined ? { boundMax: b.transform.boundMax } : {}),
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
            ...(quadCompRef ? { compensationRef: quadCompRef } : {}),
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
        ...(quadCompRef ? { compensationRef: quadCompRef } : {}),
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
        ...(quadCompRef ? { compensationRef: quadCompRef } : {}),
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
            const useComp = (getAttr(ch, 'use-as-complement') ?? '').trim().toLowerCase() === 'true';
            if (useComp) {
              subCounter++;
              const compId = `${rawId}__comp_${subCounter}`;
              emitted.push({
                id: compId,
                name: `${targetName} (NOT ${ref})`,
                parentId,
                type: 'boolean',
                op: 'NOT',
                refs: [ref],
                complement: true,
                coordinateSpace: baseCoordinateSpace,
                metadata: baseMeta,
              });
              refs.push(compId);
            } else {
              refs.push(ref);
            }
          }
        } else if (cl === 'and' || cl === 'or' || cl === 'not') {
          subCounter++;
          const subId = `${rawId}__sub_${subCounter}`;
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
        parentId,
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
    const raw = getAttr(inner, attr) ?? getAttr(tx, attr);
    if (raw === undefined) return undefined;
    const v = Number.parseFloat(raw);
    return Number.isFinite(v) ? v : undefined;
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

    if (logicle || hyperlog) {
      const el = (logicle ?? hyperlog)!;
      const norm = normalizeLogicleParams(
        Number.parseFloat(getAttr(el, 'T') ?? getAttr(el, 'maxRange') ?? '262144'),
        Number.parseFloat(getAttr(el, 'W') ?? getAttr(el, 'width') ?? '0.5'),
        Number.parseFloat(getAttr(el, 'M') ?? getAttr(el, 'pos') ?? '4.5'),
        Number.parseFloat(getAttr(el, 'A') ?? getAttr(el, 'neg') ?? '0'),
      );
      const boundMin = parseBound(tx, el, 'boundMin');
      const boundMax = parseBound(tx, el, 'boundMax');
      transforms[id] = {
        type: 'logicle',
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
      const explicitCf = getAttr(fasinh, 'cofactor');
      let cofactor: number;
      if (explicitCf !== undefined) {
        const rawCf = Number.parseFloat(explicitCf);
        cofactor = Number.isFinite(rawCf) && rawCf > 0 ? rawCf : 5;
      } else {
        cofactor = fasinhMToCofactor(T, M);
      }
      const safeCf = Number.isFinite(cofactor) && cofactor > 0 ? cofactor : 5;
      const minVal = fasinhAToMin(safeCf, A);
      const boundMin = parseBound(tx, fasinh, 'boundMin');
      const boundMax = parseBound(tx, fasinh, 'boundMax');
      transforms[id] = {
        type: 'arcsinh',
        cofactor: safeCf,
        min: minVal,
        max: T,
        ...(boundMin !== undefined ? { boundMin } : {}),
        ...(boundMax !== undefined ? { boundMax } : {}),
      };
    } else if (flin) {
      // ISAC Gating-ML 2.0 §6.2: f_lin(x, T, A) = (x + A) / (T + A) => x_min = -A
      const rawA = Number.parseFloat(getAttr(flin, 'A') ?? '0');
      const rawMax = Number.parseFloat(getAttr(flin, 'T') ?? '262144');
      const min = Number.isFinite(rawA) ? (rawA === 0 ? 0 : -rawA) : 0;
      const max = Number.isFinite(rawMax) && rawMax > min ? rawMax : Math.max(min + 1, 262144);
      const boundMin = parseBound(tx, flin, 'boundMin');
      const boundMax = parseBound(tx, flin, 'boundMax');
      transforms[id] = {
        type: 'linear',
        min,
        max,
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
 */
export function parseGatingMl(xml: string): GatingMlDocument {
  const root = parseXml(xml);
  const gates: GateNode[] = [];
  const transforms: Record<string, TransformSpec> = Object.create(null);
  const ratioTransforms: Record<string, GatingMlRatioTransform> = Object.create(null);
  const spilloverMatrices: GatingMlSpilloverEntry[] = [];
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
  for (const smNode of matrixNodes) {
    const parsed = parseSpectrumMatrixNode(smNode);
    if (parsed) {
      spilloverMatrices.push(parsed);
      if (parsed.fluorochromeToDetector) {
        spectrumAliasMap.set(parsed.id, parsed.fluorochromeToDetector);
      }
    }
  }

  const parseOpts: ParseGatingMlGateOptions = {
    fromWsp: false,
    spectrumMatrices: spectrumAliasMap.size > 0 ? spectrumAliasMap : undefined,
    ratioTransforms: Object.keys(ratioTransforms).length > 0 ? ratioTransforms : undefined,
  };

  const gateTags = new Set([
    'PolygonGate',
    'RectangleGate',
    'EllipsoidGate',
    'QuadrantGate',
    'BooleanGate',
  ]);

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

  // Drop any gates whose parent or boolean references were omitted (e.g., unresolved <new-dimension> gates)
  let pruned = gates;
  let changed = true;
  while (changed) {
    changed = false;
    const validIds = new Set(pruned.map((g) => g.id));
    const next = pruned.filter((g) => {
      const normParent = normalizeParentId(g.parentId);
      if (normParent && !validIds.has(normParent)) return false;
      if (g.type === 'boolean' && g.refs.some((r) => !validIds.has(r))) return false;
      return true;
    });
    if (next.length !== pruned.length) {
      pruned = next;
      changed = true;
    }
  }

  return {
    gates: pruned,
    transforms,
    ...(spilloverMatrices.length > 0 ? { spilloverMatrices } : {}),
    ...(Object.keys(ratioTransforms).length > 0 ? { ratioTransforms } : {}),
  };
}
