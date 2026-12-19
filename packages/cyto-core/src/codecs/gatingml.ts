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
  TransformSpec,
} from '../types.js';
import {
  escapeXml,
  findChild,
  findChildren,
  getAttr,
  parseXml,
  type XmlNode,
} from './xml.js';

export interface GatingMlDocument {
  gates: GateNode[];
  transforms: Record<string, TransformSpec>;
}

const COMP_PREFIX_RE = /^(?:FJComp-|Comp-|Unmixed-)/i;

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
    // FlowJo negative width-basis conversion: W = (M - log10(T / |width|)) / 2
    const converted = (M - Math.log10(T / Math.abs(rawW))) / 2;
    W = Math.max(0, Math.min(maxW, converted));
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
  switch (spec.type) {
    case 'logicle':
      return `${indent}<transforms:transformation transforms:id="${eId}">
${indent}  <transforms:logicle transforms:T="${spec.T}" transforms:W="${spec.W}" transforms:M="${spec.M}" transforms:A="${spec.A}"/>
${indent}</transforms:transformation>`;
    case 'arcsinh': {
      const T = spec.max ?? 10000;
      const M = fasinhCofactorToM(T, spec.cofactor);
      const A = fasinhMinToA(spec.cofactor, spec.min);
      return `${indent}<transforms:transformation transforms:id="${eId}">
${indent}  <transforms:fasinh transforms:T="${T}" transforms:M="${M}" transforms:A="${A}"/>
${indent}</transforms:transformation>`;
    }
    case 'linear': {
      const rawA = -(spec.min ?? 0);
      const safeA = Object.is(rawA, -0) ? 0 : rawA;
      return `${indent}<transforms:transformation transforms:id="${eId}">
${indent}  <transforms:flin transforms:T="${spec.max ?? 262144}" transforms:A="${safeA}"/>
${indent}</transforms:transformation>`;
    }
    case 'log10':
      return `${indent}<transforms:transformation transforms:id="${eId}">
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

function convertGateForExport(
  gate: GateNode,
  options: SerializeGateOptions,
): {
  gate: GateNode;
  isRaw: boolean;
  xTxRef?: string;
  yTxRef?: string;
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

  if (gate.type === 'range') {
    if (xFound) {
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

  if (gate.type === 'rectangle') {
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
    const bothLinear = xTx.type === 'linear' && yTx.type === 'linear';
    const rawVerts: Array<[number, number]> = [];
    if (bothLinear) {
      for (const [vx, vy] of gate.vertices) {
        rawVerts.push([inverseTransformValue(vx, xTx), inverseTransformValue(vy, yTx)]);
      }
    } else {
      // Subdivide polygon edges in display space so curved boundaries map faithfully into raw space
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
  const linX = linearScaleSpan(xTx);
  const linY = linearScaleSpan(yTx);
  if (linX && linY) {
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
    // Nonlinearly scaled display ellipse -> sample boundary into a raw polygon for FlowJo fidelity
    const nPts = 36;
    const cos = Math.cos(gate.angleRad);
    const sin = Math.sin(gate.angleRad);
    const vertices: Array<[number, number]> = [];
    for (let i = 0; i < nPts; i++) {
      const th = (2 * Math.PI * i) / nPts;
      const ux = gate.rx * Math.cos(th);
      const uy = gate.ry * Math.sin(th);
      const dx = gate.cx + ux * cos - uy * sin;
      const dy = gate.cy + ux * sin + uy * cos;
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
  const xKey = JSON.stringify(xTx);
  const yKey = JSON.stringify(yTx);
  const xRef = options.transformRefIds?.get(xKey) ?? xFound.id;
  const yRef = options.transformRefIds?.get(yKey) ?? yFound.id;
  return { gate, isRaw: false, xTxRef: xRef, yTxRef: yRef };
}

export function serializeGatingMlGate(
  gate: GateNode,
  indent = '  ',
  options: SerializeGateOptions = {},
): string {
  const { gate: outGate, isRaw, xTxRef, yTxRef } = convertGateForExport(gate, options);
  const id = escapeXml(outGate.id);
  const parentAttr = outGate.parentId ? ` gating:parent_id="${escapeXml(outGate.parentId)}"` : '';
  const minAttr = (v: number): string => (Number.isFinite(v) ? ` gating:min="${v}"` : '');
  const maxAttr = (v: number): string => (Number.isFinite(v) ? ` gating:max="${v}"` : '');
  const xTxAttr = xTxRef ? ` gating:transformation-ref="${escapeXml(xTxRef)}"` : '';
  const yTxAttr = yTxRef ? ` gating:transformation-ref="${escapeXml(yTxRef)}"` : '';

  const customParts: string[] = [`<flowcyto:name>${escapeXml(outGate.name)}</flowcyto:name>`];
  if (outGate.color) {
    customParts.push(`<flowcyto:color>${escapeXml(outGate.color)}</flowcyto:color>`);
  }
  if (!isRaw && !xTxRef && !yTxRef && outGate.type !== 'boolean') {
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
${indent}  <gating:dimension${xTxAttr}><data-type:fcs-dimension data-type:name="${escapeXml(outGate.xChannel)}"/></gating:dimension>
${indent}  <gating:dimension${yTxAttr}><data-type:fcs-dimension data-type:name="${escapeXml(outGate.yChannel)}"/></gating:dimension>
${verts}
${indent}</gating:PolygonGate>`;
    }
    case 'rectangle':
      return `${indent}<gating:RectangleGate gating:id="${id}"${parentAttr}>
${nameCustom}
${indent}  <gating:dimension${minAttr(outGate.xMin)}${maxAttr(outGate.xMax)}${xTxAttr}><data-type:fcs-dimension data-type:name="${escapeXml(outGate.xChannel)}"/></gating:dimension>
${indent}  <gating:dimension${minAttr(outGate.yMin)}${maxAttr(outGate.yMax)}${yTxAttr}><data-type:fcs-dimension data-type:name="${escapeXml(outGate.yChannel)}"/></gating:dimension>
${indent}</gating:RectangleGate>`;
    case 'range':
      return `${indent}<gating:RectangleGate gating:id="${id}"${parentAttr}>
${nameCustom}
${indent}  <gating:dimension${minAttr(outGate.min)}${maxAttr(outGate.max)}${xTxAttr}><data-type:fcs-dimension data-type:name="${escapeXml(outGate.xChannel)}"/></gating:dimension>
${indent}</gating:RectangleGate>`;
    case 'ellipse': {
      const [[c00, c01], [c10, c11]] = ellipseToCovariance(outGate.rx, outGate.ry, outGate.angleRad);
      return `${indent}<gating:EllipsoidGate gating:id="${id}"${parentAttr}>
${nameCustom}
${indent}  <gating:dimension${xTxAttr}><data-type:fcs-dimension data-type:name="${escapeXml(outGate.xChannel)}"/></gating:dimension>
${indent}  <gating:dimension${yTxAttr}><data-type:fcs-dimension data-type:name="${escapeXml(outGate.yChannel)}"/></gating:dimension>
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
${indent}  <gating:divider gating:id="${id}_dx"${xTxAttr}><data-type:fcs-dimension data-type:name="${escapeXml(outGate.xChannel)}"/><gating:value>${outGate.cx}</gating:value></gating:divider>
${indent}  <gating:divider gating:id="${id}_dy"${yTxAttr}><data-type:fcs-dimension data-type:name="${escapeXml(outGate.yChannel)}"/><gating:value>${outGate.cy}</gating:value></gating:divider>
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
 * Per ISAC Gating-ML 2.0 XSD, <transforms:transformation> elements are direct children of <gating:Gating-ML>,
 * and display-space gates are inverse-transformed into raw FCS coordinates whenever channel transforms are supplied.
 */
export function writeGatingMl(
  gates: readonly GateNode[],
  transforms: Record<string, TransformSpec> = {},
): string {
  const emittedTransforms = new Map<string, TransformSpec>();
  const transformRefIds = new Map<string, string>();
  for (const [k, v] of Object.entries(transforms)) {
    emittedTransforms.set(k, v);
    const key = JSON.stringify(v);
    if (!transformRefIds.has(key)) transformRefIds.set(key, k);
  }
  // Ensure any gate-specific transform referenced by nonlinear ellipses is also emitted
  for (const g of gates) {
    if (g.type === 'ellipse') {
      if (g.xTransform) {
        const xKey = JSON.stringify(g.xTransform);
        if (!transformRefIds.has(xKey)) {
          const txId = `tx_${g.id}_x`;
          emittedTransforms.set(txId, g.xTransform);
          transformRefIds.set(xKey, txId);
        }
      }
      if (g.yTransform) {
        const yKey = JSON.stringify(g.yTransform);
        if (!transformRefIds.has(yKey)) {
          const txId = `tx_${g.id}_y`;
          emittedTransforms.set(txId, g.yTransform);
          transformRefIds.set(yKey, txId);
        }
      }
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

export function parseGatingMlGateNode(
  node: XmlNode,
  overrideId?: string,
  overrideParentId?: string | null,
  overrideName?: string,
  transforms?: Record<string, TransformSpec>,
  overrideInverted?: boolean,
): GateNode[] {
  const local = node.localName;
  const rawId = overrideId ?? getAttr(node, 'id') ?? deterministicFallbackGateId(node);
  const parentId =
    overrideParentId !== undefined
      ? overrideParentId
      : getAttr(node, 'parent_id') ?? null;

  const customInfo = findChild(node, 'custom_info');
  const customName = customInfo ? findChild(customInfo, 'name')?.text : undefined;
  const customColor = customInfo ? findChild(customInfo, 'color')?.text : undefined;
  const customSpace = customInfo ? findChild(customInfo, 'coordinateSpace')?.text : undefined;
  const rawSpace = getAttr(node, 'coordinateSpace') ?? customSpace;
  // Standard Gating-ML 2.0 & FlowJo .wsp gates without explicit FlowCyto display tag are in raw FCS coordinates
  const baseCoordinateSpace: GateCoordinateSpace =
    rawSpace === 'display' || rawSpace === 'raw' ? rawSpace : 'raw';
  const name = overrideName ?? customName ?? rawId;
  const isInverted = overrideInverted === true || getAttr(node, 'eventsInside') === '0';

  const getDimName = (dimNode: XmlNode): string => {
    const fcsDim = findChild(dimNode, 'fcs-dimension');
    if (fcsDim) return getAttr(fcsDim, 'name') ?? '';
    const newDim = findChild(dimNode, 'new-dimension');
    if (newDim) return getAttr(newDim, 'name') ?? '';
    return getAttr(dimNode, 'name') ?? '';
  };

  const getDimTransform = (dimNode: XmlNode | undefined): TransformSpec | undefined => {
    if (!dimNode || !transforms) return undefined;
    const ref = getAttr(dimNode, 'transformation-ref');
    if (!ref) return undefined;
    return Object.prototype.hasOwnProperty.call(transforms, ref) ? transforms[ref] : undefined;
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
    const vertices = parseVertices2D(node, rawId, 'PolygonGate');
    if (vertices.length < 3) {
      throw new Error(`Invalid PolygonGate "${rawId}": expected at least 3 vertices, got ${vertices.length}`);
    }
    const axisSpace = resolve2DAxisTransforms(dims[0], dims[1]);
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
        metadata: baseMeta,
      };
      return wrapInvertedIfNeeded([g], isInverted, rawId, name, parentId, customColor, baseMeta);
    }
    const xChannel = dims[0] ? getDimName(dims[0]) : 'FSC-A';
    const yChannel = dims[1] ? getDimName(dims[1]) : 'SSC-A';
    if (!xChannel || !yChannel) return [];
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

    const covNode = findChild(node, 'covarianceMatrix');
    const rows = covNode ? findChildren(covNode, 'row') : [];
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

    const distNode = findChild(node, 'distanceSquare');
    const distRaw = distNode ? getAttr(distNode, 'value') : undefined;
    if (distRaw === undefined) {
      throw new Error(`Invalid EllipsoidGate "${rawId}": missing <distanceSquare>`);
    }
    const distSq = Number.parseFloat(distRaw);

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
        );
      }
    }

    const dividers = findChildren(node, 'divider');
    const divMap = new Map<
      string,
      { channel: string; values: number[]; value: number; axis: number; transform?: TransformSpec }
    >();
    dividers.forEach((d, idx) => {
      const did = getAttr(d, 'id') ?? `d${idx}`;
      const fcsDim = findChild(d, 'fcs-dimension');
      const channel = fcsDim ? getAttr(fcsDim, 'name') ?? '' : getAttr(d, 'name') ?? '';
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
      divMap.set(did, {
        channel,
        values,
        value: values[0],
        axis: idx,
        transform: getDimTransform(d),
      });
    });

    // Support valid 1D Gating-ML 2.0 QuadrantGate (1 divider -> RangeGateNode per Quadrant)
    if (dividers.length === 1 && local === 'QuadrantGate') {
      const d0 = divMap.get(getAttr(dividers[0], 'id') ?? 'd0')!;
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
          // Determine bin [lowerDivider, upperDivider] containing `loc`
          min = -Infinity;
          max = Infinity;
          for (const v of d0.values) {
            if (loc >= v) min = v;
            else {
              max = v;
              break;
            }
          }
        }
        const qAttrId = q ? getAttr(q, 'id') : undefined;
        let qid =
          quads.length <= 1 ? (overrideId ?? qAttrId ?? rawId) : (qAttrId ?? `${overrideId ?? rawId}_bin${qIdx + 1}`);
        if (seenQids.has(qid)) qid = `${qid}_${qIdx + 1}`;
        seenQids.add(qid);
        const qName =
          quads.length <= 1
            ? (overrideName ?? customName ?? qid)
            : overrideName
              ? `${overrideName} (${qIdx + 1})`
              : (qAttrId ?? `${customName ?? rawId} (${qIdx + 1})`);
        const rGate: RangeGateNode = {
          id: qid,
          name: qName,
          parentId,
          type: 'range',
          xChannel: d0.channel || 'X',
          min,
          max,
          color: customColor,
          coordinateSpace: space,
          ...(xTx ? { xTransform: xTx } : {}),
          metadata: baseMeta,
        };
        return rGate;
      });
      return wrapInvertedIfNeeded(out1D, isInverted, rawId, name, parentId, customColor, baseMeta);
    }

    let xChannel: string;
    let yChannel: string;
    let cx: number;
    let cy: number;
    let xTx: TransformSpec | undefined;
    let yTx: TransformSpec | undefined;

    if (dividers.length >= 2) {
      const d0 = divMap.get(getAttr(dividers[0], 'id') ?? 'd0')!;
      const d1 = divMap.get(getAttr(dividers[1], 'id') ?? 'd1')!;
      xChannel = d0.channel || 'X';
      yChannel = d1.channel || 'Y';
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

    const quads = findChildren(node, 'Quadrant');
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
          ? (overrideName ?? customName ?? qid)
          : overrideName
            ? `${overrideName} (${region})`
            : (qAttrId ?? `${customName ?? rawId} (${region})`);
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
          if (ref.length > 0) refs.push(ref);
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
): void {
  for (const tx of txNodes) {
    const id = getAttr(tx, 'id') ?? '';
    if (!id) continue;
    const logicle = findChild(tx, 'logicle') ?? findChild(tx, 'biex');
    const fasinh = findChild(tx, 'fasinh');
    const flin = findChild(tx, 'flin');
    const flog = findChild(tx, 'flog');
    if (logicle) {
      const norm = normalizeLogicleParams(
        Number.parseFloat(getAttr(logicle, 'T') ?? getAttr(logicle, 'maxRange') ?? '262144'),
        Number.parseFloat(getAttr(logicle, 'W') ?? getAttr(logicle, 'width') ?? '0.5'),
        Number.parseFloat(getAttr(logicle, 'M') ?? getAttr(logicle, 'pos') ?? '4.5'),
        Number.parseFloat(getAttr(logicle, 'A') ?? getAttr(logicle, 'neg') ?? '0'),
      );
      transforms[id] = {
        type: 'logicle',
        ...norm,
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
      transforms[id] = {
        type: 'arcsinh',
        cofactor: safeCf,
        min: minVal,
        max: T,
      };
    } else if (flin) {
      // ISAC Gating-ML 2.0 §6.2: f_lin(x, T, A) = (x + A) / (T + A) => x_min = -A
      const rawA = Number.parseFloat(getAttr(flin, 'A') ?? '0');
      const rawMax = Number.parseFloat(getAttr(flin, 'T') ?? '262144');
      const min = Number.isFinite(rawA) ? (rawA === 0 ? 0 : -rawA) : 0;
      const max = Number.isFinite(rawMax) && rawMax > min ? rawMax : Math.max(min + 1, 262144);
      transforms[id] = {
        type: 'linear',
        min,
        max,
      };
    } else if (flog) {
      const rawT = Number.parseFloat(getAttr(flog, 'T') ?? '262144');
      const T = Number.isFinite(rawT) && rawT > 0 ? rawT : 262144;
      const rawM = Number.parseFloat(getAttr(flog, 'M') ?? '4.5');
      const M = Number.isFinite(rawM) && rawM > 0 ? rawM : 4.5;
      const maxD = Math.log10(T);
      transforms[id] = {
        type: 'log10',
        minDecade: maxD - M,
        maxDecade: maxD,
      };
    }
  }
}

/**
 * Parse a Gating-ML 2.0 XML document into GateNode[] and TransformSpec map.
 */
export function parseGatingMl(xml: string): GatingMlDocument {
  const root = parseXml(xml);
  const gates: GateNode[] = [];
  const transforms: Record<string, TransformSpec> = Object.create(null);

  // ISAC Gating-ML 2.0 standard: <transforms:transformation> as direct children of <gating:Gating-ML>
  parseTransformNodeList(findChildren(root, 'transformation'), transforms);
  // Backward-compatible support for legacy <transforms:transformations> wrapper
  const txBlock = findChild(root, 'transformations');
  if (txBlock) {
    parseTransformNodeList(findChildren(txBlock, 'transformation'), transforms);
  }

  for (const child of root.children) {
    if (
      child.localName === 'PolygonGate' ||
      child.localName === 'RectangleGate' ||
      child.localName === 'EllipsoidGate' ||
      child.localName === 'QuadrantGate' ||
      child.localName === 'BooleanGate'
    ) {
      gates.push(...parseGatingMlGateNode(child, undefined, undefined, undefined, transforms));
    }
  }

  // Drop any gates whose parent or boolean references were omitted (e.g., unsupported <new-dimension> ratio gates)
  let pruned = gates;
  let changed = true;
  while (changed) {
    changed = false;
    const validIds = new Set(pruned.map((g) => g.id));
    const next = pruned.filter((g) => {
      if (g.parentId && !validIds.has(g.parentId)) return false;
      if (g.type === 'boolean' && g.refs.some((r) => !validIds.has(r))) return false;
      return true;
    });
    if (next.length !== pruned.length) {
      pruned = next;
      changed = true;
    }
  }

  return { gates: pruned, transforms };
}
