import { useEffect, useMemo, useRef, useState } from 'react';

export type ScatterPanel = {
  key: string;
  title?: string;
  caption?: string;
  /** Point rows drawn in this panel. Omit to draw every point. */
  rows?: Uint32Array;
};
type Hit = { panel: string; row: number };
type Style = { selected: number; radius: number; ring: [number, number, number] | null; scale: number };

const INSET = 40;
const HIT_RADIUS = 14;
const DIMMED = 0.48;

// ---------------------------------------------------------------------------
// WebGL2. All panels share one off-screen context and are copied onto ordinary 2D canvases. Browsers
// cap live WebGL contexts, and a 2D canvas stays readable for image export.
// ---------------------------------------------------------------------------
const VERTEX = `#version 300 es
layout(location=0) in vec2 position;
layout(location=1) in vec4 color;
layout(location=2) in int group;
uniform int selected;
uniform bool highlight;
uniform float size;
out vec4 fill;
void main() {
  fill = color;
  bool drawn = (group == selected) == highlight;
  gl_Position = drawn ? vec4(position.x * 2.0 - 1.0, 1.0 - position.y * 2.0, 0.0, 1.0) : vec4(2.0, 2.0, 2.0, 1.0);
  gl_PointSize = size;
}`;
const FRAGMENT = `#version 300 es
precision highp float;
in vec4 fill;
uniform float size;
uniform float radius;
uniform float opacity;
uniform vec4 ring;
uniform float ringWidth;
out vec4 result;
void main() {
  float r = length(gl_PointCoord - 0.5) * size;
  float alpha = fill.a * opacity * (1.0 - smoothstep(radius - 0.5, radius + 0.5, r));
  if (alpha <= 0.0) discard;
  float edge = ring.a * smoothstep(radius - ringWidth - 0.5, radius - ringWidth + 0.5, r);
  result = vec4(mix(fill.rgb, ring.rgb, edge) * alpha, alpha);
}`;
type Gpu = {
  canvas: HTMLCanvasElement;
  gl: WebGL2RenderingContext;
  uniform: Record<string, WebGLUniformLocation | null>;
  buffers: Map<ArrayBufferView, WebGLBuffer>;
};
let gpu: Gpu | null | undefined;
let lost = 0;
const redraws = new Set<() => void>();

function createGpu(): Gpu | null {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2', { antialias: false, depth: false });
    if (!gl) return null;
    const program = gl.createProgram();
    for (const [type, source] of [
      [gl.VERTEX_SHADER, VERTEX],
      [gl.FRAGMENT_SHADER, FRAGMENT],
    ] as const) {
      const shader = gl.createShader(type);
      if (!shader) return null;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
    gl.useProgram(program);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    for (const slot of [0, 1, 2]) gl.enableVertexAttribArray(slot);
    const uniform = Object.fromEntries(
      ['selected', 'highlight', 'size', 'radius', 'opacity', 'ring', 'ringWidth'].map((name) => [
        name,
        gl.getUniformLocation(program, name),
      ]),
    );
    canvas.addEventListener('webglcontextlost', () => {
      // Retry a reset GPU twice, then stay on Canvas2D for this session.
      gpu = ++lost > 2 ? null : undefined;
      redraws.forEach((draw) => draw());
    });
    return { canvas, gl, uniform, buffers: new Map() };
  } catch {
    return null;
  }
}
function bind({ gl, buffers }: Gpu, target: number, data: ArrayBufferView) {
  const existing = buffers.get(data);
  if (existing) return gl.bindBuffer(target, existing);
  const buffer = gl.createBuffer();
  gl.bindBuffer(target, buffer);
  gl.bufferData(target, data, gl.STATIC_DRAW);
  buffers.set(data, buffer);
}
function release(...arrays: ArrayBufferView[]) {
  for (const data of arrays) {
    const buffer = gpu?.buffers.get(data);
    if (!buffer) continue;
    gpu!.gl.deleteBuffer(buffer);
    gpu!.buffers.delete(data);
  }
}

type Points = { position: Float32Array; rgba: Uint8Array; groups: Int32Array };
function drawGl(target: HTMLCanvasElement, points: Points, order: Uint32Array, style: Style): boolean {
  if (gpu === undefined) gpu = createGpu();
  const ctx = target.getContext('2d');
  if (!gpu || !ctx) return false;
  const { gl, canvas, uniform } = gpu;
  const { width, height } = target;
  // Grow only: resizing reallocates the drawing buffer.
  if (canvas.width < width) canvas.width = width;
  if (canvas.height < height) canvas.height = height;
  gl.viewport(0, canvas.height - height, width, height);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  bind(gpu, gl.ARRAY_BUFFER, points.position);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  bind(gpu, gl.ARRAY_BUFFER, points.rgba);
  gl.vertexAttribPointer(1, 4, gl.UNSIGNED_BYTE, true, 0, 0);
  bind(gpu, gl.ARRAY_BUFFER, points.groups);
  gl.vertexAttribIPointer(2, 1, gl.INT, 0, 0);
  bind(gpu, gl.ELEMENT_ARRAY_BUFFER, order);
  gl.uniform1i(uniform.selected, style.selected);
  gl.uniform1f(uniform.ringWidth, 1.4 * style.scale);
  for (const highlight of [false, true]) {
    const radius = style.radius * style.scale * (highlight ? 1.58 : 1);
    const [r, g, b] = style.ring ?? [0, 0, 0];
    gl.uniform1i(uniform.highlight, +highlight);
    gl.uniform1f(uniform.radius, radius);
    gl.uniform1f(uniform.size, radius * 2 + 2);
    gl.uniform1f(uniform.opacity, highlight ? 1 : DIMMED);
    gl.uniform4f(uniform.ring, r / 255, g / 255, b / 255, highlight && style.ring ? 1 : 0);
    gl.drawElements(gl.POINTS, order.length, gl.UNSIGNED_INT, 0);
  }
  if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) return false;
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(canvas, 0, 0, width, height, 0, 0, width, height);
  return true;
}
function drawCanvas2d(target: HTMLCanvasElement, points: Points, order: Uint32Array, style: Style) {
  const ctx = target.getContext('2d');
  if (!ctx) return;
  const { position, rgba, groups } = points;
  const { width, height } = target;
  ctx.clearRect(0, 0, width, height);
  for (const highlight of [false, true]) {
    const radius = style.radius * style.scale * (highlight ? 1.58 : 1);
    ctx.globalAlpha = highlight ? 1 : DIMMED;
    ctx.lineWidth = 1.4 * style.scale;
    if (style.ring) ctx.strokeStyle = `rgb(${style.ring.join(',')})`;
    for (const row of order) {
      if ((groups[row] === style.selected) !== highlight) continue;
      const px = position[row * 2];
      const py = position[row * 2 + 1];
      if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
      ctx.fillStyle = `rgba(${rgba[row * 4]},${rgba[row * 4 + 1]},${rgba[row * 4 + 2]},${rgba[row * 4 + 3] / 255})`;
      ctx.beginPath();
      ctx.arc(px * width, py * height, radius, 0, Math.PI * 2);
      ctx.fill();
      if (highlight && style.ring) ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------
/** Scale both axes to the shared bounds of all points, in 0-1 canvas units with y pointing down. */
function normalize(x: Float32Array, y: Float32Array, width: number, height: number) {
  const place = (values: Float32Array, size: number, flip: boolean, out: Float32Array, offset: number) => {
    let min = Infinity,
      max = -Infinity;
    for (const v of values) {
      if (!Number.isFinite(v)) continue;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    const inset = INSET / size;
    const validBounds = Number.isFinite(min) && Number.isFinite(max);
    const span = validBounds && max - min > 0 ? max - min : 1;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (!validBounds || !Number.isFinite(v)) {
        out[i * 2 + offset] = Number.NaN;
        continue;
      }
      const unit = (v - min) / span;
      out[i * 2 + offset] = inset + (1 - 2 * inset) * (flip ? 1 - unit : unit);
    }
  };
  const position = new Float32Array(x.length * 2);
  place(x, width, false, position, 0);
  place(y, height, true, position, 1);
  return position;
}
/** Fixed pseudo-random draw order, so the sample listed last never paints over the others. */
function shuffled(rows: Uint32Array | undefined, n: number) {
  const order = rows ? rows.slice() : Uint32Array.from({ length: n }, (_, i) => i);
  let state = 42;
  for (let i = order.length - 1; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = Math.floor((state / 2 ** 32) * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}
/** Bucket rows into square cells as wide as the hit radius, so a lookup reads only nine cells. */
function buildGrid(position: Float32Array, rows: Uint32Array, width: number, height: number) {
  const columns = Math.ceil(width / HIT_RADIUS),
    lines = Math.ceil(height / HIT_RADIUS);
  const cell = (row: number) => {
    const px = position[row * 2];
    const py = position[row * 2 + 1];
    if (!Number.isFinite(px) || !Number.isFinite(py)) return -1;
    const cx = Math.max(0, Math.min(columns - 1, Math.floor((px * width) / HIT_RADIUS)));
    const cy = Math.max(0, Math.min(lines - 1, Math.floor((py * height) / HIT_RADIUS)));
    return cy * columns + cx;
  };
  const starts = new Uint32Array(columns * lines + 1);
  let validCount = 0;
  for (const row of rows) {
    const c = cell(row);
    if (c >= 0) {
      starts[c + 1]++;
      validCount++;
    }
  }
  for (let i = 1; i < starts.length; i++) starts[i] += starts[i - 1];
  const next = starts.slice(),
    members = new Uint32Array(validCount);
  for (const row of rows) {
    const c = cell(row);
    if (c >= 0) members[next[c]++] = row;
  }
  return (px: number, py: number): number | undefined => {
    const cx = Math.floor(px / HIT_RADIUS),
      cy = Math.floor(py / HIT_RADIUS);
    let best = HIT_RADIUS,
      hit: number | undefined;
    for (let l = Math.max(0, cy - 1); l <= Math.min(lines - 1, cy + 1); l++)
      for (let k = Math.max(0, cx - 1); k <= Math.min(columns - 1, cx + 1); k++)
        for (let i = starts[l * columns + k]; i < starts[l * columns + k + 1]; i++) {
          const row = members[i];
          const d = Math.hypot(position[row * 2] * width - px, position[row * 2 + 1] * height - py);
          if (d < best) {
            best = d;
            hit = row;
          }
        }
    return hit;
  };
}

/** Scatter plot of up to a few hundred thousand points, as one map or as panels with shared axes. */
export function WebGlScatter({
  x,
  y,
  rgba,
  groups,
  selected,
  ring = null,
  panels,
  width = 900,
  height = 720,
  label,
  describe,
  onSelect,
}: {
  x: Float32Array;
  y: Float32Array;
  /** Four bytes per point */
  rgba: Uint8Array;
  /** Cluster of each point */
  groups: Int32Array;
  /** Cluster drawn on top at full opacity */
  selected: number;
  /** Outline of the selected cluster, for color scales that do not show the cluster itself */
  ring?: [number, number, number] | null;
  panels: ScatterPanel[];
  width?: number;
  height?: number;
  label: string;
  describe?: (row: number) => string;
  onSelect: (group: number, row: number) => void;
}) {
  const canvases = useRef(new Map<string, HTMLCanvasElement>());
  const [hover, setHover] = useState<Hit | null>(null);
  const position = useMemo(() => normalize(x, y, width, height), [x, y, width, height]);
  const views = useMemo(
    () =>
      panels.map((panel) => {
        const order = shuffled(panel.rows, x.length);
        return { ...panel, order, find: buildGrid(position, order, width, height) };
      }),
    [panels, position, x.length, width, height],
  );
  const scale = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  const [r, g, b] = ring ?? [-1, -1, -1];
  useEffect(() => {
    const draw = () => {
      for (const { key, order } of views) {
        const canvas = canvases.current.get(key);
        if (!canvas) continue;
        const points = { position, rgba, groups };
        const radius = Math.max(1, 3.3 * Math.min(1, (3000 / Math.max(1, order.length)) ** 0.35));
        const style: Style = { selected, radius, ring: r < 0 ? null : [r, g, b], scale };
        const accelerated = drawGl(canvas, points, order, style);
        if (!accelerated) drawCanvas2d(canvas, points, order, style);
        canvas.dataset.renderer = accelerated ? 'webgl2' : 'canvas2d';
      }
    };
    draw();
    redraws.add(draw);
    return () => {
      redraws.delete(draw);
    };
  }, [views, position, rgba, groups, selected, r, g, b, scale]);
  useEffect(() => () => release(position), [position]);
  useEffect(() => () => release(rgba), [rgba]);
  useEffect(() => () => release(groups), [groups]);
  useEffect(() => () => release(...views.map((v) => v.order)), [views]);

  // A hovered row may belong to a panel or run that is no longer shown.
  const shown = hover && hover.row < x.length && views.some((v) => v.key === hover.panel) ? hover : null;
  const locate = (e: React.MouseEvent<HTMLCanvasElement>, view: (typeof views)[number]) => {
    const box = e.currentTarget.getBoundingClientRect();
    return view.find(
      ((e.clientX - box.left) * width) / box.width,
      ((e.clientY - box.top) * height) / box.height,
    );
  };
  return (
    <div className={'scatterPanels' + (views.length > 1 ? ' split' : '')}>
      {views.map((view) => (
        <figure className="scatterPanel" key={view.key}>
          {(view.title || view.caption) && (
            <figcaption>
              <strong>{view.title}</strong>
              <span>{view.caption}</span>
            </figcaption>
          )}
          <div className="scatterStage">
            <canvas
              className="embedding"
              ref={(el) => {
                if (el) canvases.current.set(view.key, el);
                else canvases.current.delete(view.key);
              }}
              role="img"
              aria-label={view.title ? label + ', ' + view.title : label}
              width={Math.round(width * scale)}
              height={Math.round(height * scale)}
              onMouseMove={(e) => {
                const row = locate(e, view);
                if (row === undefined) setHover(null);
                else if (row !== hover?.row || view.key !== hover.panel) setHover({ panel: view.key, row });
              }}
              onMouseLeave={() => setHover(null)}
              onClick={(e) => {
                const row = locate(e, view);
                if (row !== undefined) onSelect(groups[row], row);
              }}
            />
            {shown?.panel === view.key && (
              <span
                className={'scatterHover' + (position[shown.row * 2] > 0.6 ? ' left' : '')}
                style={{ left: position[shown.row * 2] * 100 + '%', top: position[shown.row * 2 + 1] * 100 + '%' }}
              >
                {describe && <span className="scatterTip">{describe(shown.row)}</span>}
              </span>
            )}
          </div>
        </figure>
      ))}
    </div>
  );
}
