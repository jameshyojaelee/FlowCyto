import { useRef, useState, useEffect, type MouseEvent, type PointerEvent } from 'react';
import {
  forwardTransformValue,
  inverseTransformValue,
  sanitizeLegacyGateNode,
  type FcsDataset,
  type TransformSpec,
  type GateNode,
} from '@flowcyto/cyto-core';
import type { View } from '../../store/model';
import { getState } from '../../store/windowManager';
import { triggerHaptic } from '../../store/desktop';
import { viewFor, type Studio } from '../../store/workspaceStore';
import { num, pct } from '../UI';

type Pt = [number, number];
type Shape = Exclude<GateNode, { type: 'boolean' }>;
const point = ([x, y]: Pt) => [x * 1000, (1 - y) * 1000].join(',');
const clampRange = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

function fmtCoord(v: number): string {
  if (!Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  if (a >= 1e5 || (a > 0 && a < 0.01)) return v.toExponential(1);
  return Math.round(v).toLocaleString('en-US');
}

function handles(g: Shape): Pt[] {
  switch (g.type) {
    case 'polygon':
      return g.vertices;
    case 'quadrant':
      return [[g.cx, g.cy]];
    case 'range':
      return [
        [g.min, 0.5],
        [g.max, 0.5],
      ];
    case 'ellipse':
      return [
        [g.cx + g.rx * Math.cos(g.angleRad), g.cy + g.rx * Math.sin(g.angleRad)],
        [g.cx - g.ry * Math.sin(g.angleRad), g.cy + g.ry * Math.cos(g.angleRad)],
        [g.cx, g.cy],
        [g.cx - g.rx * Math.cos(g.angleRad), g.cy - g.rx * Math.sin(g.angleRad)],
      ];
    case 'rectangle':
      return [
        [g.xMin, g.yMin],
        [g.xMax, g.yMin],
        [g.xMax, g.yMax],
        [g.xMin, g.yMax],
      ];
  }
}
type Bounds = { minX: number; maxX: number; minY: number; maxY: number };

function safeInverse(v: number, spec: TransformSpec): number {
  try {
    return inverseTransformValue(v, spec);
  } catch {
    return NaN;
  }
}

export function move(g: Shape, i: number, [x, y]: Pt): Shape {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return g;
  const minSpan = 1e-4;
  switch (g.type) {
    case 'polygon':
      return { ...g, vertices: g.vertices.map((p, j) => (j === i ? [x, y] : p)) };
    case 'range': {
      const clean = sanitizeLegacyGateNode(g);
      return i
        ? { ...clean, max: Math.max(x, clean.min + minSpan) }
        : { ...clean, min: Math.min(clean.max - minSpan, x) };
    }
    case 'quadrant':
      return { ...g, cx: x, cy: y };
    case 'ellipse': {
      if (i === 3) return { ...g, angleRad: Math.atan2(g.cy - y, g.cx - x) };
      if (i === 2) return { ...g, cx: x, cy: y };
      const dx = x - g.cx,
        dy = y - g.cy;
      const cos = Math.cos(g.angleRad),
        sin = Math.sin(g.angleRad);
      if (i === 0) return { ...g, rx: Math.max(0.001, Math.abs(dx * cos + dy * sin)) };
      return { ...g, ry: Math.max(0.001, Math.abs(-dx * sin + dy * cos)) };
    }
    case 'rectangle': {
      const [u, v] = handles(g)[(i + 2) % 4];
      const xMin = Math.min(u, x),
        xMax = Math.max(u, x),
        yMin = Math.min(v, y),
        yMax = Math.max(v, y);
      return {
        ...g,
        xMin,
        xMax: Math.max(xMax, xMin + minSpan),
        yMin,
        yMax: Math.max(yMax, yMin + minSpan),
      };
    }
  }
}
export function translateGate(
  g: Shape,
  fromSaved: Pt,
  toSaved: Pt,
  bounds?: Bounds,
  map?: (p: Pt, reverse?: boolean) => Pt,
): Shape {
  if (
    !Number.isFinite(fromSaved[0]) ||
    !Number.isFinite(fromSaved[1]) ||
    !Number.isFinite(toSaved[0]) ||
    !Number.isFinite(toSaved[1])
  ) {
    return g;
  }
  // Translate raw-space gates in current [0, 1] display space and inverse-map vertices back to raw
  // so dragging a raw Gating-ML gate across non-linear Hyperlog/Logicle axes preserves visual width.
  if (g.coordinateSpace === 'raw' && map) {
    const [fx, fy] = map(fromSaved);
    const [tx, ty] = map(toSaved);
    if (Number.isFinite(fx) && Number.isFinite(fy) && Number.isFinite(tx) && Number.isFinite(ty)) {
      let dxDisp = tx - fx;
      let dyDisp = ty - fy;
      const clampShift = (pts: Pt[]) => {
        let minX = Infinity,
          maxX = -Infinity,
          minY = Infinity,
          maxY = -Infinity;
        for (const [u, v] of pts) {
          if (u < minX) minX = u;
          if (u > maxX) maxX = u;
          if (v < minY) minY = v;
          if (v > maxY) maxY = v;
        }
        dxDisp = clampRange(dxDisp, Math.min(0, minX) - minX, Math.max(1, maxX) - maxX);
        dyDisp = clampRange(dyDisp, Math.min(0, minY) - minY, Math.max(1, maxY) - maxY);
      };
      switch (g.type) {
        case 'rectangle': {
          const p0 = map([g.xMin, g.yMin]);
          const p1 = map([g.xMax, g.yMax]);
          clampShift([p0, p1]);
          const n0 = map([p0[0] + dxDisp, p0[1] + dyDisp], true);
          const n1 = map([p1[0] + dxDisp, p1[1] + dyDisp], true);
          if (n0.every(Number.isFinite) && n1.every(Number.isFinite)) {
            return {
              ...g,
              xMin: Math.min(n0[0], n1[0]),
              xMax: Math.max(n0[0], n1[0]),
              yMin: Math.min(n0[1], n1[1]),
              yMax: Math.max(n0[1], n1[1]),
            };
          }
          break;
        }
        case 'range': {
          const clean = sanitizeLegacyGateNode(g);
          const p0 = map([clean.min, 0.5]);
          const p1 = map([clean.max, 0.5]);
          clampShift([p0, p1]);
          const n0 = map([p0[0] + dxDisp, 0.5], true)[0];
          const n1 = map([p1[0] + dxDisp, 0.5], true)[0];
          if (Number.isFinite(n0) && Number.isFinite(n1)) {
            return { ...clean, min: Math.min(n0, n1), max: Math.max(n0, n1) };
          }
          break;
        }
        case 'polygon': {
          if (!g.vertices.length) return g;
          const dispVerts = g.vertices.map((v) => map(v));
          clampShift(dispVerts);
          const nextVerts = dispVerts.map(([u, v]) => map([u + dxDisp, v + dyDisp], true));
          if (nextVerts.every((pt) => pt.every(Number.isFinite))) {
            return { ...g, vertices: nextVerts };
          }
          break;
        }
        case 'quadrant': {
          const c = map([g.cx, g.cy]);
          clampShift([c]);
          const nc = map([c[0] + dxDisp, c[1] + dyDisp], true);
          if (nc.every(Number.isFinite)) return { ...g, cx: nc[0], cy: nc[1] };
          break;
        }
        case 'ellipse': {
          const c = map([g.cx, g.cy]);
          const cos = Math.cos(g.angleRad),
            sin = Math.sin(g.angleRad);
          const ax = map([g.cx + g.rx * cos, g.cy + g.rx * sin]);
          const ay = map([g.cx - g.ry * sin, g.cy + g.ry * cos]);
          clampShift([c]);
          const nc = map([c[0] + dxDisp, c[1] + dyDisp], true);
          const nax = map([ax[0] + dxDisp, ax[1] + dyDisp], true);
          const nay = map([ay[0] + dxDisp, ay[1] + dyDisp], true);
          if (nc.every(Number.isFinite) && nax.every(Number.isFinite) && nay.every(Number.isFinite)) {
            const rx = Math.max(1e-6, Math.hypot(nax[0] - nc[0], nax[1] - nc[1]));
            const ry = Math.max(1e-6, Math.hypot(nay[0] - nc[0], nay[1] - nc[1]));
            return { ...g, cx: nc[0], cy: nc[1], rx, ry };
          }
          break;
        }
      }
    }
  }
  let dx = toSaved[0] - fromSaved[0];
  let dy = toSaved[1] - fromSaved[1];
  const clamp = g.coordinateSpace !== 'raw';
  const bMinX = bounds && Number.isFinite(bounds.minX) ? bounds.minX : 0;
  const bMaxX = bounds && Number.isFinite(bounds.maxX) ? bounds.maxX : 1;
  const bMinY = bounds && Number.isFinite(bounds.minY) ? bounds.minY : 0;
  const bMaxY = bounds && Number.isFinite(bounds.maxY) ? bounds.maxY : 1;
  switch (g.type) {
    case 'rectangle':
      if (clamp) {
        const loX = Math.min(bMinX, g.xMin),
          hiX = Math.max(bMaxX, g.xMax);
        const loY = Math.min(bMinY, g.yMin),
          hiY = Math.max(bMaxY, g.yMax);
        dx = clampRange(dx, loX - g.xMin, hiX - g.xMax);
        dy = clampRange(dy, loY - g.yMin, hiY - g.yMax);
      }
      return { ...g, xMin: g.xMin + dx, xMax: g.xMax + dx, yMin: g.yMin + dy, yMax: g.yMax + dy };
    case 'polygon': {
      if (clamp && g.vertices.length) {
        let minX = Infinity,
          maxX = -Infinity,
          minY = Infinity,
          maxY = -Infinity;
        for (const [vx, vy] of g.vertices) {
          if (vx < minX) minX = vx;
          if (vx > maxX) maxX = vx;
          if (vy < minY) minY = vy;
          if (vy > maxY) maxY = vy;
        }
        const loX = Math.min(bMinX, minX),
          hiX = Math.max(bMaxX, maxX);
        const loY = Math.min(bMinY, minY),
          hiY = Math.max(bMaxY, maxY);
        dx = clampRange(dx, loX - minX, hiX - maxX);
        dy = clampRange(dy, loY - minY, hiY - maxY);
      }
      return { ...g, vertices: g.vertices.map(([vx, vy]) => [vx + dx, vy + dy]) };
    }
    case 'ellipse':
      if (clamp) {
        const loX = Math.min(bMinX, g.cx),
          hiX = Math.max(bMaxX, g.cx);
        const loY = Math.min(bMinY, g.cy),
          hiY = Math.max(bMaxY, g.cy);
        dx = clampRange(dx, loX - g.cx, hiX - g.cx);
        dy = clampRange(dy, loY - g.cy, hiY - g.cy);
      }
      return { ...g, cx: g.cx + dx, cy: g.cy + dy };
    case 'range': {
      const clean = sanitizeLegacyGateNode(g);
      if (clamp) {
        const gMin = Math.min(clean.min, clean.max),
          gMax = Math.max(clean.min, clean.max);
        const loX = Math.min(bMinX, gMin),
          hiX = Math.max(bMaxX, gMax);
        dx = clampRange(dx, loX - gMin, hiX - gMax);
      }
      return { ...clean, min: clean.min + dx, max: clean.max + dx };
    }
    case 'quadrant': {
      const loX = Math.min(bMinX, g.cx),
        hiX = Math.max(bMaxX, g.cx);
      const loY = Math.min(bMinY, g.cy),
        hiY = Math.max(bMaxY, g.cy);
      const cx = clamp ? clampRange(g.cx + dx, loX, hiX) : g.cx + dx;
      const cy = clamp ? clampRange(g.cy + dy, loY, hiY) : g.cy + dy;
      return { ...g, cx, cy };
    }
  }
}
function distToSegment([px, py]: Pt, [ax, ay]: Pt, [bx, by]: Pt): number {
  const vx = bx - ax,
    vy = by - ay;
  const len2 = vx * vx + vy * vy;
  const t = len2 > 0 ? clampRange(((px - ax) * vx + (py - ay) * vy) / len2, 0, 1) : 0;
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}
export function hitGateBody(g: Shape, viewPt: Pt, mapFn: (p: Pt, reverse?: boolean) => Pt): boolean {
  const [px, py] = viewPt;
  switch (g.type) {
    case 'rectangle': {
      const [x0, y0] = mapFn([g.xMin, g.yMin]);
      const [x1, y1] = mapFn([g.xMax, g.yMax]);
      const loX = Math.min(x0, x1),
        hiX = Math.max(x0, x1),
        loY = Math.min(y0, y1),
        hiY = Math.max(y0, y1);
      return px >= loX - 0.014 && px <= hiX + 0.014 && py >= loY - 0.014 && py <= hiY + 0.014;
    }
    case 'polygon': {
      const verts = g.vertices.map((v) => mapFn(v));
      if (verts.length < 3) return false;
      let inside = false;
      for (let i = 0, j = verts.length - 1; i < verts.length; j = i++) {
        const [xi, yi] = verts[i];
        const [xj, yj] = verts[j];
        if (distToSegment(viewPt, verts[j], verts[i]) <= 0.015) return true;
        if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
      }
      return inside;
    }
    case 'ellipse': {
      const [sx, sy] = mapFn(viewPt, true);
      const dx = sx - g.cx,
        dy = sy - g.cy;
      const c = Math.cos(g.angleRad),
        s = Math.sin(g.angleRad);
      const u = (dx * c + dy * s) / Math.max(1e-6, g.rx);
      const v = (-dx * s + dy * c) / Math.max(1e-6, g.ry);
      return u * u + v * v <= 1.08;
    }
    case 'range': {
      const [x0] = mapFn([g.min, 0.5]);
      const [x1] = mapFn([g.max, 0.5]);
      return px >= Math.min(x0, x1) - 0.014 && px <= Math.max(x0, x1) + 0.014;
    }
    case 'quadrant': {
      const [cx, cy] = mapFn([g.cx, g.cy]);
      return Math.abs(px - cx) <= 0.022 || Math.abs(py - cy) <= 0.022;
    }
  }
}
function geometry(g: Shape) {
  switch (g.type) {
    case 'polygon':
    case 'rectangle':
      return <polygon points={handles(g).map(point).join(' ')} />;
    case 'ellipse':
      return (
        <ellipse
          cx={g.cx * 1000}
          cy={(1 - g.cy) * 1000}
          rx={g.rx * 1000}
          ry={g.ry * 1000}
          transform={
            'rotate(' + (-180 * g.angleRad) / Math.PI + ' ' + g.cx * 1000 + ' ' + (1 - g.cy) * 1000 + ')'
          }
        />
      );
    case 'quadrant':
      return <path fill="none" d={'M0 ' + (1 - g.cy) * 1000 + 'H1000M' + g.cx * 1000 + ' 0V1000'} />;
    case 'range':
      return <rect x={Math.min(g.min, g.max) * 1000} width={Math.abs(g.max - g.min) * 1000} height={1000} />;
  }
}
// Gate membership always uses the saved coordinates. When viewing a different
// scale, project the outline and map pointer motion back to those coordinates.
function projection(g: Shape | undefined, saved: View, current: View) {
  const raw = g?.coordinateSpace === 'raw';
  const changed = raw || JSON.stringify([saved.tx, saved.ty]) !== JSON.stringify([current.tx, current.ty]);
  function project(v: number, source: TransformSpec, target: TransformSpec, reverse: boolean) {
    if (!changed) return v;
    try {
      if (reverse) {
        const x = inverseTransformValue(v, target);
        return raw ? x : forwardTransformValue(x, source);
      }
      return forwardTransformValue(raw ? v : inverseTransformValue(v, source), target);
    } catch {
      return v;
    }
  }
  function map([x, y]: Pt, reverse = false): Pt {
    return [
      project(x, saved.tx, current.tx, reverse),
      g?.type === 'range' ? 0.5 : project(y, saved.ty, current.ty, reverse),
    ];
  }
  function outline(target: Shape) {
    if (!changed) return geometry(target);
    if (target.type === 'quadrant') {
      const [cx, cy] = map([target.cx, target.cy]);
      return geometry({ ...target, cx, cy });
    }
    if (target.type === 'range')
      return geometry({ ...target, min: map([target.min, 0])[0], max: map([target.max, 0])[0] });
    const path: Pt[] = [];
    if (target.type === 'ellipse') {
      const u = Math.cos(target.angleRad),
        v = Math.sin(target.angleRad);
      for (let j = 0; j < 144; j++) {
        const a = (j * Math.PI) / 72,
          x = target.rx * Math.cos(a),
          y = target.ry * Math.sin(a);
        path.push(map([target.cx + u * x - v * y, target.cy + v * x + u * y]));
      }
    } else {
      const vertices = handles(target);
      vertices.forEach(([x, y], i) => {
        const [u, v] = vertices[(i + 1) % vertices.length];
        const steps = target.type === 'rectangle' ? 1 : 32;
        for (let j = 0; j < steps; j++)
          path.push(map([x + ((u - x) * j) / steps, y + ((v - y) * j) / steps]));
      });
    }
    return <polygon points={path.map(point).join(' ')} />;
  }
  return { map, outline, changed };
}
function anchorFor(g: Shape, mapFn: (p: Pt, reverse?: boolean) => Pt): Pt | null {
  switch (g.type) {
    case 'quadrant':
      return null;
    case 'rectangle': {
      const [x0, y0] = mapFn([g.xMin, g.yMin]);
      const [x1, y1] = mapFn([g.xMax, g.yMax]);
      return [clampRange(Math.min(x0, x1), 0.03, 0.85), clampRange(Math.max(y0, y1), 0.06, 0.96)];
    }
    case 'ellipse': {
      const [cx, cy] = mapFn([g.cx, g.cy]);
      const [, topY] = mapFn([g.cx, g.cy + g.ry]);
      return [clampRange(cx, 0.06, 0.88), clampRange(Math.max(cy, topY), 0.06, 0.96)];
    }
    case 'polygon': {
      const pts = g.vertices.map((v) => mapFn(v));
      if (!pts.length) return null;
      let best = pts[0];
      for (const pt of pts) if (pt[1] > best[1]) best = pt;
      return [clampRange(best[0], 0.06, 0.88), clampRange(best[1], 0.06, 0.96)];
    }
    case 'range': {
      const [x0] = mapFn([g.min, 0.5]);
      const [x1] = mapFn([g.max, 0.5]);
      return [clampRange((x0 + x1) / 2, 0.08, 0.9), 0.94];
    }
  }
}
function handleCursor(g: Shape, i: number): string {
  switch (g.type) {
    case 'rectangle':
      return i === 0 || i === 2 ? 'nesw-resize' : 'nwse-resize';
    case 'range':
      return 'ew-resize';
    case 'ellipse':
      return i === 3 ? 'crosshair' : i === 2 ? 'move' : i === 1 ? 'ns-resize' : 'ew-resize';
    case 'quadrant':
      return 'move';
    case 'polygon':
      return 'grab';
  }
}
function viewBoundsInSaved(map: (p: Pt, reverse?: boolean) => Pt): Bounds {
  const [loX, loY] = map([0, 0], true);
  const [hiX, hiY] = map([1, 1], true);
  if (Number.isFinite(loX) && Number.isFinite(hiX) && Number.isFinite(loY) && Number.isFinite(hiY)) {
    return {
      minX: Math.min(loX, hiX),
      maxX: Math.max(loX, hiX),
      minY: Math.min(loY, hiY),
      maxY: Math.max(loY, hiY),
    };
  }
  return { minX: 0, maxX: 1, minY: 0, maxY: 1 };
}
export function createGateShape(
  tool: Exclude<GateNode['type'], 'boolean'>,
  view: View,
  a: Pt,
  b: Pt,
  options: {
    id?: string;
    name?: string;
    parentId: string | null;
    gateCount: number;
    points?: Pt[];
  },
): Shape {
  const { x, y, tx, ty } = view;
  const common = {
    id: options.id ?? 'gate_' + Date.now(),
    name: options.name ?? tool[0].toUpperCase() + tool.slice(1) + ' ' + (options.gateCount + 1),
    parentId: options.parentId,
    xChannel: x,
    xTransform: tx,
    coordinateSpace: 'display' as const,
  };
  const [u, v] = a,
    [w, z] = b;
  if (tool === 'range') {
    return { ...common, type: 'range', min: Math.min(u, w), max: Math.max(u, w) };
  }
  const base2d = {
    ...common,
    yChannel: y,
    yTransform: ty,
  };
  switch (tool) {
    case 'ellipse':
      return {
        ...base2d,
        type: 'ellipse',
        cx: (u + w) / 2,
        cy: (z + v) / 2,
        rx: Math.abs(u - w) / 2,
        ry: Math.abs(z - v) / 2,
        angleRad: 0,
      };
    case 'polygon':
      return { ...base2d, type: 'polygon', vertices: options.points ?? [] };
    case 'quadrant':
      return {
        ...base2d,
        type: 'quadrant',
        cx: w,
        cy: z,
        region: 'Q2',
        name: options.name ?? 'Quadrant Q2 · ' + (options.gateCount + 1),
      };
    default:
      return {
        ...base2d,
        type: 'rectangle',
        xMin: Math.min(u, w),
        xMax: Math.max(u, w),
        yMin: Math.min(v, z),
        yMax: Math.max(v, z),
      };
  }
}
export function nudge(g: Shape, saved: View, current: View, key: string, step: number) {
  const { map } = projection(g, saved, current);
  const anchor = handles(g)[0],
    [x, y] = map(anchor);
  return translateGate(
    g,
    anchor,
    map(
      [
        x + (key === 'ArrowRight' ? step : key === 'ArrowLeft' ? -step : 0),
        y + (key === 'ArrowUp' ? step : key === 'ArrowDown' ? -step : 0),
      ],
      true,
    ),
    viewBoundsInSaved(map),
    map,
  );
}
let activeGateDrags = 0;
export function isGateDragging(): boolean {
  return activeGateDrags > 0;
}
export function GateOverlay({
  gate,
  siblings = [],
  parentId,
  studio: s,
  data,
  saved,
  current,
}: {
  gate?: Shape;
  siblings?: Shape[];
  parentId?: string | null;
  studio?: Studio;
  data?: FcsDataset;
  saved: View;
  current: View;
}) {
  const { map, outline } = projection(gate, saved, current);
  const ds = s?.data ?? data;
  const hist = current.type === 'histogram' || current.type === 'ridge';
  const tool = s?.tool ?? 'select';
  const [points, setPoints] = useState<Pt[]>([]),
    [preview, setPreview] = useState<Shape>(),
    [hoverBody, setHoverBody] = useState(false),
    [hoverSiblingId, setHoverSiblingId] = useState<string | null>(null),
    [draggingBody, setDraggingBody] = useState(false),
    [hoverPt, setHoverPt] = useState<Pt | null>(null);
  const pointsRef = useRef(points);
  pointsRef.current = points;
  const lastPolyAddRef = useRef<{ time: number; clientX: number; clientY: number } | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressOriginRef = useRef<{ x: number; y: number } | null>(null);
  const [penActive, setPenActive] = useState(false);
  const [contextMenu, setContextMenu] = useState<{
    xPct: number;
    yPct: number;
    targetGate: Shape;
    vertexIndex: number;
  } | null>(null);

  function clearLongPress() {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressOriginRef.current = null;
  }

  function findTouchVertexHandle(e: PointerEvent<HTMLDivElement>, activeGate: Shape): number {
    if (e.pointerType !== 'touch') return -1;
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return -1;
    const pts = handles(activeGate).map((pt) => map(pt));
    let bestIdx = -1;
    let bestDist = 20; // 20px touch hit-slop per OSI mobile contract
    for (let i = 0; i < pts.length; i++) {
      const [nx, ny] = pts[i];
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) continue;
      const sx = rect.left + nx * rect.width;
      const sy = rect.top + (1 - ny) * rect.height;
      const dist = Math.hypot(e.clientX - sx, e.clientY - sy);
      if (dist <= bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    return bestIdx;
  }
  const drag = useRef<{
    from: Pt;
    fromSaved: Pt;
    startClientX: number;
    startClientY: number;
    pointerType: string;
    dragStarted: boolean;
    index: number;
    moveBody: boolean;
    before: GateNode[];
    originStudy: Studio['study'];
    originIndex: number;
    gate?: Shape;
    liveGate?: Shape;
    pointerId: number;
    el: HTMLDivElement;
  }>(null);
  const studioRef = useRef(s);
  studioRef.current = s;
  const lastDragGatesRef = useRef<GateNode[] | null>(null);

  function cancelDrag(revert: boolean) {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    activeGateDrags = Math.max(0, activeGateDrags - 1);
    setDraggingBody(false);
    setPreview(undefined);
    try {
      if (d.el.hasPointerCapture(d.pointerId)) d.el.releasePointerCapture(d.pointerId);
    } catch {
      /* Element may already be detached. */
    }
    if (revert && d.gate && d.liveGate && studioRef.current) {
      lastDragGatesRef.current = studioRef.current.edit(d.gate, false, d.before);
    } else {
      lastDragGatesRef.current = null;
    }
  }

  useEffect(() => {
    // External gate tree change (e.g. Undo/Redo, remote sync, tie-break conflict)
    // cancels any in-flight drag WITHOUT reverting, so deleted gates are never resurrected.
    if (drag.current && s?.gates !== lastDragGatesRef.current) {
      cancelDrag(false);
    }
  }, [s?.gates]);

  useEffect(() => {
    setPoints([]);
    setHoverBody(false);
    setHoverSiblingId(null);
    cancelDrag(true);
  }, [tool, s?.gateId]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && drag.current) {
        e.preventDefault();
        e.stopPropagation();
        cancelDrag(true);
        return;
      }
      if (e.key === 'Escape' && studioRef.current?.tool === 'polygon' && pointsRef.current.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        setPoints([]);
        return;
      }
      if (e.key === 'Backspace' && studioRef.current?.tool === 'polygon' && pointsRef.current.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        setPoints((prev) => prev.slice(0, -1));
      }
    };
    const onBlur = () => cancelDrag(true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', onBlur);
      const d = drag.current;
      if (!d) return;
      const liveState = getState();
      const liveSample = liveState?.study?.samples?.[d.originIndex];
      const sameContext =
        liveState?.study?.fixture === d.originStudy.fixture &&
        liveState?.study?.comp === d.originStudy.comp &&
        liveState?.study?.model === d.originStudy.model &&
        liveState?.study?.workspace === d.originStudy.workspace &&
        liveState?.study?.samples.length === d.originStudy.samples.length &&
        liveState?.study?.samples.every((sample, i) => sample.data === d.originStudy.samples[i]?.data) &&
        liveState?.study?.samples.every(
          (sample, i) => i === d.originIndex || sample.gates === d.originStudy.samples[i]?.gates,
        );
      const stillOwnsActiveDrag =
        sameContext && lastDragGatesRef.current !== null && liveSample?.gates === lastDragGatesRef.current;
      cancelDrag(stillOwnsActiveDrag);
    };
  }, []);

  function position(e: MouseEvent): Pt {
    const r = e.currentTarget.getBoundingClientRect(),
      clip = (v: number) => Math.max(0, Math.min(1, v));
    return [clip((e.clientX - r.left) / r.width), clip(1 - (e.clientY - r.top) / r.height)];
  }
  function shape(a: Pt, b: Pt): Shape {
    const drawTool: Exclude<GateNode['type'], 'boolean'> = tool === 'select' ? 'rectangle' : tool;
    return createGateShape(drawTool, s!.view, a, b, {
      parentId: parentId !== undefined ? parentId : (s!.gate?.id ?? null),
      gateCount: s!.gates.length,
      points,
    });
  }
  function findHitSibling(p: Pt): Shape | undefined {
    if (!s || !siblings.length) return undefined;
    for (const sib of siblings) {
      const sibProj = projection(sib, viewFor(s.data, sib), current);
      if (hitGateBody(sib, p, sibProj.map)) return sib;
    }
    return undefined;
  }
  function down(e: PointerEvent<HTMLDivElement>) {
    if (!s || drag.current) return;
    setContextMenu(null);
    setPenActive(e.pointerType === 'pen');
    let handle = Number((e.target as HTMLElement).dataset.index ?? -1);
    if (handle < 0 && tool === 'select' && gate && e.pointerType === 'touch') {
      handle = findTouchVertexHandle(e, gate);
      if (handle >= 0) triggerHaptic('selection');
    }
    if (tool === 'select' && gate?.type === 'polygon' && (e.altKey || e.button === 2) && handle >= 0) {
      if (gate.vertices.length > 3)
        s.edit({ ...gate, vertices: gate.vertices.filter((_, i) => i !== handle) }, true, s.gates);
      return;
    }
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const from = position(e);
    if (tool === 'polygon') {
      const snapRadius = e.pointerType === 'touch' ? 0.045 : 0.025;
      if (points.length >= 3 && Math.hypot(points[0][0] - from[0], points[0][1] - from[1]) <= snapRadius) {
        triggerHaptic('success');
        s.add(shape(points[0], points[1]));
        setPoints([]);
        setHoverPt(null);
        lastPolyAddRef.current = null;
        return;
      }
      if (!points.length || Math.hypot(points.at(-1)![0] - from[0], points.at(-1)![1] - from[1]) > 0.005) {
        triggerHaptic('light');
        setPoints([...points, from]);
        lastPolyAddRef.current = { time: Date.now(), clientX: e.clientX, clientY: e.clientY };
      }
      return;
    }
    if (tool === 'select' && gate?.type === 'polygon' && e.shiftKey && handle < 0) {
      const vertices = [...gate.vertices];
      const edge = vertices.findIndex(
        (v, i) => distToSegment(from, map(v), map(vertices[(i + 1) % vertices.length])) < 0.02,
      );
      if (edge >= 0) {
        vertices.splice(edge + 1, 0, map(from, true));
        s.edit({ ...gate, vertices }, true, s.gates);
      }
      return;
    }
    const index = handle;
    const moveBody = tool === 'select' && index < 0 && !!gate && hitGateBody(gate, from, map);
    if (e.pointerType === 'touch' && tool === 'select') {
      const targetForMenu = index >= 0 || moveBody ? gate : findHitSibling(from);
      if (targetForMenu) {
        clearLongPress();
        longPressOriginRef.current = { x: e.clientX, y: e.clientY };
        const xPct = clampRange(from[0], 0.12, 0.78) * 100;
        const yPct = clampRange(1 - from[1], 0.1, 0.78) * 100;
        const vertexIdx = index;
        longPressTimerRef.current = window.setTimeout(() => {
          clearLongPress();
          cancelDrag(false);
          triggerHaptic('medium');
          setContextMenu({ xPct, yPct, targetGate: targetForMenu, vertexIndex: vertexIdx });
        }, 500);
      }
    }
    if (tool === 'select' && index < 0 && !moveBody) {
      const sib = findHitSibling(from);
      if (sib) s.select(sib.id, s.gates, current);
      return;
    }
    lastDragGatesRef.current = null;
    activeGateDrags++;
    drag.current = {
      from,
      fromSaved: map(from, true),
      startClientX: e.clientX,
      startClientY: e.clientY,
      pointerType: e.pointerType || 'mouse',
      dragStarted: tool !== 'select',
      index,
      moveBody,
      before: s.gates,
      originStudy: s.study,
      originIndex: s.index,
      gate: tool === 'select' ? gate : undefined,
      pointerId: e.pointerId,
      el: e.currentTarget,
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* Synthetic or non-capturable pointer event */
    }
  }
  function update(e: PointerEvent<HTMLDivElement>, end = false) {
    if (end) clearLongPress();
    else if (longPressOriginRef.current) {
      const moveDist = Math.hypot(
        e.clientX - longPressOriginRef.current.x,
        e.clientY - longPressOriginRef.current.y,
      );
      if (moveDist > 8) clearLongPress();
    }
    if (e.pointerType === 'pen' && !penActive) setPenActive(true);
    const d = drag.current;
    if (!s) return;
    if (d && e.pointerId !== d.pointerId) return;
    const p = position(e);
    setHoverPt(p);
    if (!d) {
      if (tool === 'select') {
        const onHandle = Number((e.target as HTMLElement).dataset.index ?? -1) >= 0;
        const onActive = !onHandle && !!gate && hitGateBody(gate, p, map);
        setHoverBody(onActive);
        setHoverSiblingId(!onHandle && !onActive ? (findHitSibling(p)?.id ?? null) : null);
      } else {
        if (hoverBody) setHoverBody(false);
        if (hoverSiblingId) setHoverSiblingId(null);
      }
      return;
    }
    const isExistingEdit = d.moveBody || d.index >= 0;
    if (isExistingEdit && !d.dragStarted) {
      const threshold = d.pointerType === 'touch' ? 6 : 4;
      const dist = Math.hypot(e.clientX - d.startClientX, e.clientY - d.startClientY);
      if (dist < threshold) {
        if (end) cancelDrag(false);
        return;
      }
      d.dragStarted = true;
      if (d.moveBody) setDraggingBody(true);
    }
    if (d.moveBody && d.gate) {
      const nextShape = translateGate(d.gate, d.fromSaved, map(p, true), viewBoundsInSaved(map), map);
      d.liveGate = nextShape;
      lastDragGatesRef.current = s.edit(nextShape, end, d.before);
    } else if (d.index >= 0 && d.gate) {
      const nextShape = move(d.gate, d.index, map(p, true));
      d.liveGate = nextShape;
      lastDragGatesRef.current = s.edit(nextShape, end, d.before);
    } else {
      const g = shape(d.from, p);
      if (!end) setPreview(g);
      else if (
        g.type === 'quadrant' ||
        (Math.abs(p[0] - d.from[0]) > 0.002 && (g.type === 'range' || Math.abs(p[1] - d.from[1]) > 0.002))
      )
        s.add(g);
    }
    if (end) cancelDrag(false);
  }

  const snapPolyClose =
    tool === 'polygon' &&
    points.length >= 3 &&
    hoverPt !== null &&
    Math.hypot(points[0][0] - hoverPt[0], points[0][1] - hoverPt[1]) <= 0.025;

  const pillItems = s
    ? [
        ...(gate
          ? [{ g: gate, active: true, anchor: anchorFor(gate, map) }]
          : []),
        ...siblings.map((sib) => ({
          g: sib,
          active: false,
          anchor: anchorFor(sib, projection(sib, viewFor(s.data, sib), current).map),
        })),
      ]
        .filter((item): item is { g: Shape; active: boolean; anchor: Pt } => item.anchor !== null)
        .sort((a, b) => s.gates.findIndex((x) => x.id === a.g.id) - s.gates.findIndex((x) => x.id === b.g.id))
    : [];

  const isDragActive = !!drag.current?.gate && !!drag.current.dragStarted && !!hoverPt;
  const dragGate = drag.current?.liveGate ?? gate;

  return (
    <div
      className={
        'gateOverlay' +
        (hoverBody || draggingBody ? ' hover-body' : '') +
        (penActive ? ' pen-active' : '') +
        (s?.peeking ? ' peeking' : '')
      }
      style={{
        ...(gate?.color && { '--gate': gate.color }),
        touchAction: 'none',
        cursor:
          tool !== 'select'
            ? 'crosshair'
            : draggingBody
              ? 'grabbing'
              : hoverBody
                ? 'grab'
                : hoverSiblingId
                  ? 'pointer'
                  : 'default',
      }}
      onContextMenu={(e) => {
        if (gate?.type === 'polygon') e.preventDefault();
      }}
      onPointerDown={down}
      onPointerMove={(e) => update(e)}
      onPointerUp={(e) => update(e, true)}
      onPointerLeave={() => {
        setHoverPt(null);
        if (!drag.current) {
          setHoverBody(false);
          setHoverSiblingId(null);
        }
      }}
      onPointerCancel={(e) => {
        clearLongPress();
        if (!drag.current || e.pointerId === drag.current.pointerId || e.pointerId === 0) cancelDrag(true);
      }}
      onLostPointerCapture={(e) => {
        if (drag.current && e.pointerId === drag.current.pointerId) cancelDrag(true);
      }}
      onDoubleClick={(e) => {
        if (s && tool === 'select') {
          const p = position(e);
          if (gate?.type === 'quadrant') {
            const [x, y] = map(p, true);
            const region = y >= gate.cy ? (x < gate.cx ? 'Q1' : 'Q2') : x < gate.cx ? 'Q4' : 'Q3';
            const target = s.gates.find(
              (g) =>
                g.type === 'quadrant' &&
                g.parentId === gate.parentId &&
                g.xChannel === gate.xChannel &&
                g.yChannel === gate.yChannel &&
                g.region === region,
            );
            if (target) s.drillGate(target.id);
            return;
          }
          if (gate && hitGateBody(gate, p, map)) {
            s.drillGate(gate.id);
            return;
          }
          const sib = findHitSibling(p);
          if (sib) s.drillGate(sib.id);
        }
        if (tool === 'polygon' && points.length >= 3) {
          let finalPoints = points;
          const lastAdd = lastPolyAddRef.current;
          if (
            finalPoints.length >= 4 &&
            lastAdd &&
            Date.now() - lastAdd.time < 350 &&
            Math.hypot(e.clientX - lastAdd.clientX, e.clientY - lastAdd.clientY) < 8
          ) {
            finalPoints = finalPoints.slice(0, -1);
          }
          const poly = shape(finalPoints[0], finalPoints[1]);
          if (poly.type === 'polygon') poly.vertices = finalPoints;
          s?.add(poly);
          setPoints([]);
          setHoverPt(null);
          lastPolyAddRef.current = null;
        }
      }}
    >
      <svg
        viewBox="0 0 1000 1000"
        preserveAspectRatio="none"
        className="absolute inset-0 w-full h-full"
        style={{ clipPath: 'inset(-2px)' }}
      >
        {hoverPt && s && !drag.current && (
          <g className="crosshair">
            <line x1={hoverPt[0] * 1000} x2={hoverPt[0] * 1000} y1={0} y2={1000} />
            {!hist && <line x1={0} x2={1000} y1={(1 - hoverPt[1]) * 1000} y2={(1 - hoverPt[1]) * 1000} />}
          </g>
        )}
        {siblings.map((sib) => {
          const sibProj = projection(sib, ds ? viewFor(ds, sib) : saved, current);
          return (
            <g
              key={sib.id}
              data-sibling-id={sib.id}
              className={'siblingGate' + (hoverSiblingId === sib.id ? ' hovered' : '')}
              style={sib.color ? ({ '--sib': sib.color } as React.CSSProperties) : undefined}
            >
              {sibProj.outline(sib)}
            </g>
          );
        })}
        {gate && outline(gate)}
        {preview && geometry(preview)}
        {points.length > 0 && <polyline points={points.map(point).join(' ')} />}
        {tool === 'polygon' && points.length > 0 && hoverPt && (
          <line
            className="rubberBand"
            x1={points.at(-1)![0] * 1000}
            y1={(1 - points.at(-1)![1]) * 1000}
            x2={hoverPt[0] * 1000}
            y2={(1 - hoverPt[1]) * 1000}
          />
        )}
      </svg>
      {s &&
        !isDragActive &&
        pillItems.map(({ g, active, anchor }) => {
          const inside = anchor[1] > 0.86;
          const alignRight = anchor[0] > 0.72;
          return (
            <button
              type="button"
              key={g.id}
              data-testid={'pill-' + g.id}
              className={
                'gatePill' + (active ? ' active' : '') + (inside ? ' inside' : '') + (alignRight ? ' align-right' : '')
              }
              style={{
                left: anchor[0] * 100 + '%',
                ...(inside ? { top: (1 - anchor[1]) * 100 + '%' } : { bottom: anchor[1] * 100 + '%' }),
                pointerEvents: tool === 'select' && !draggingBody ? 'auto' : 'none',
              }}
              title={active ? 'Double-click to open subset' : 'Click to select · Double-click to open subset'}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                if (!active) s.select(g.id, s.gates, current);
              }}
              onDoubleClick={(e) => {
                e.stopPropagation();
                s.drillGate(g.id);
              }}
            >
              <span>{g.name}</span>
              <code>{pct(s.count(g.id), s.count(parentId))}</code>
            </button>
          );
        })}
      {s &&
        gate &&
        tool === 'select' &&
        handles(gate)
          .map((p) => map(p))
          .map(([x, y], i) =>
            Number.isFinite(x) && Number.isFinite(y) && x >= -0.02 && x <= 1.02 && y >= -0.02 && y <= 1.02 ? (
              <span
                className={gate.type === 'ellipse' && i === 3 ? 'handle rotateHandle' : 'handle'}
                title={
                  gate.type === 'ellipse' && i === 3
                    ? 'Rotate ellipse'
                    : gate.type === 'polygon'
                      ? 'Alt-click to remove · Shift-click edge to insert'
                      : undefined
                }
                data-testid="gate-handle"
                key={i}
                data-index={i}
                style={{ left: x * 100 + '%', bottom: y * 100 + '%', cursor: handleCursor(gate, i) }}
              />
            ) : null,
          )}
      {points.map(([x, y], i) => (
        <span
          className={'handle' + (i === 0 && snapPolyClose ? ' snapClose' : '')}
          key={i}
          style={{ left: x * 100 + '%', bottom: y * 100 + '%' }}
        />
      ))}
      {isDragActive && dragGate && s && (
        <div
          className="dragHud"
          style={{
            left: clampRange(hoverPt[0], 0.08, 0.72) * 100 + '%',
            bottom: clampRange(hoverPt[1] + 0.06, 0.1, 0.9) * 100 + '%',
          }}
        >
          <strong>{dragGate.name}</strong>
          <code>
            {pct(s.count(dragGate.id), s.count(parentId))} · {num(s.count(dragGate.id))}
            {dragGate.type === 'ellipse' && drag.current?.index === 3
              ? ' · ' + Math.round((180 * dragGate.angleRad) / Math.PI) + '°'
              : ''}
          </code>
        </div>
      )}
      {!drag.current && hoverPt && s && (
        <code className={'cursorCoords' + (gate?.type === 'quadrant' ? ' quad-active' : '')}>
          {hist
            ? fmtCoord(safeInverse(hoverPt[0], current.tx))
            : fmtCoord(safeInverse(hoverPt[0], current.tx)) +
              ' × ' +
              fmtCoord(safeInverse(hoverPt[1], current.ty))}
        </code>
      )}
      {contextMenu && s && (
        <div
          className="gateContextMenu card"
          role="menu"
          data-testid="gate-context-menu"
          style={{ left: contextMenu.xPct + '%', top: contextMenu.yPct + '%' }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <strong className="gateContextTitle">{contextMenu.targetGate.name}</strong>
          <button
            type="button"
            role="menuitem"
            className="flat"
            onClick={() => {
              const target = contextMenu.targetGate;
              setContextMenu(null);
              s.select(target.id, s.gates, current);
              s.drillGate(target.id);
            }}
          >
            Enter Subset
          </button>
          {contextMenu.targetGate.type === 'polygon' &&
            contextMenu.vertexIndex >= 0 &&
            contextMenu.targetGate.vertices.length > 3 && (
              <button
                type="button"
                role="menuitem"
                className="flat"
                onClick={() => {
                  const target = contextMenu.targetGate;
                  const vi = contextMenu.vertexIndex;
                  setContextMenu(null);
                  if (target.type === 'polygon') {
                    s.edit({ ...target, vertices: target.vertices.filter((_, i) => i !== vi) }, true, s.gates);
                  }
                }}
              >
                Remove Vertex
              </button>
            )}
          <button
            type="button"
            role="menuitem"
            className="flat warn"
            onClick={() => {
              const target = contextMenu.targetGate;
              setContextMenu(null);
              if (s.gate?.id !== target.id) s.select(target.id, s.gates, current);
              s.remove();
            }}
          >
            Delete Gate
          </button>
        </div>
      )}
    </div>
  );
}
