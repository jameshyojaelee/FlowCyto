<!--
  HeroCytometryPlate: interactive biaxial cytometry and live gating plate.

  Every event is simulated in the browser from a fixed seed; no file is loaded.
  Gates are evaluated in Logicle space and only re-projected for display, so
  switching the display transform never changes a population count.

  Needs docs/.vitepress/theme/custom.css (tokens) and handbook.css (segmented
  controls and buttons). SSR-safe: canvas and dataset work starts in onMounted.

  Props
    initialView       'cascade' | 'subset' | 'umap'          default 'cascade'
    initialTransform  'logicle' | 'arcsinh' | 'linear'       default 'logicle'
    autoplay          play the gate-settling intro once      default true
    seed              dataset seed                           default 20
  Emits
    stats             GateStats, after every gate or view change
    view-change       ViewId
    transform-change  TransformId
  Exposes
    resetGates(), replay(), setView(id), setTransform(id), toggleLoupe(), getStats()
-->
<script lang="ts">
/* Shared cytometry helpers. CytometryLabs.vue imports these named exports. */

export type TransformId = 'logicle' | 'arcsinh' | 'linear';
export type ViewId = 'cascade' | 'subset' | 'umap';

export interface AxisTick {
  value: number;
  /** Power of ten drawn as 10^n. Takes priority over `text`. */
  exp?: number;
  text?: string;
}

/** Maps raw intensity to a 0..1 display position and back. */
export interface DisplayScale {
  fwd(raw: number): number;
  inv(unit: number): number;
  ticks: AxisTick[];
}

export interface GateStats {
  view: ViewId;
  transform: TransformId;
  gate: string;
  parent: string;
  events: number;
  pctParent: number;
  pctTotal: number;
  xChannel: string;
  yChannel: string;
  xMfi: number;
  yMfi: number;
}

/** Top of the 18-bit ADC range used by conventional digital cytometers. */
export const ADC_TOP = 262144;

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gaussianFrom(rand: () => number): () => number {
  return () => {
    const u = Math.max(1e-12, rand());
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
  };
}

const LOG_TICKS: AxisTick[] = [
  { value: -1000, exp: -3 },
  { value: 0, text: '0' },
  { value: 100, exp: 2 },
  { value: 1000, exp: 3 },
  { value: 10000, exp: 4 },
  { value: 100000, exp: 5 },
];

/** Parks/Moore Logicle (T = 262144, M = 4.5, A = 0). Inverse is closed-form; forward uses a dense inverse table. */
export function logicleScale(width = 0.5): DisplayScale {
  const M = 4.5;
  const W = Math.min(Math.max(width, 0), M / 2);
  const w = W / M;
  const b = M * Math.LN10;
  let d = b;
  if (w > 0) {
    let lo = Math.log(b) - w * b;
    let hi = Math.log(b);
    for (let i = 0; i < 80; i++) {
      const mid = (lo + hi) / 2;
      if (2 * (mid - Math.log(b)) + w * (b + Math.exp(mid)) < 0) lo = mid;
      else hi = mid;
    }
    d = Math.exp((lo + hi) / 2);
  }
  const ratio = Math.exp(w * (b + d));
  const top = 1 - w;
  const p = ADC_TOP / (Math.expm1(b * top) - ratio * Math.expm1(-d * top));
  const q = p * ratio;
  const inv = (y: number) => {
    const u = y - w;
    const au = Math.abs(u);
    const mag = p * Math.expm1(b * au) - q * Math.expm1(-d * au);
    return u < 0 ? -mag : mag;
  };
  const N = 2048;
  const Y0 = -0.35;
  const step = (1.05 - Y0) / N;
  const table = new Float64Array(N + 1);
  for (let i = 0; i <= N; i++) table[i] = inv(Y0 + i * step);
  const fwd = (x: number) => {
    if (x <= table[0]) return Y0;
    if (x >= table[N]) return Y0 + N * step;
    let lo = 0;
    let hi = N;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (table[mid] <= x) lo = mid;
      else hi = mid;
    }
    return Y0 + (lo + (x - table[lo]) / (table[hi] - table[lo])) * step;
  };
  return { fwd, inv, ticks: LOG_TICKS };
}

export function arcsinhScale(cofactor = 150, floor = -900): DisplayScale {
  const lo = Math.asinh(floor / cofactor);
  const span = Math.asinh(ADC_TOP / cofactor) - lo;
  return {
    fwd: (x) => (Math.asinh(x / cofactor) - lo) / span,
    inv: (y) => Math.sinh(lo + y * span) * cofactor,
    ticks: LOG_TICKS,
  };
}

export function linearScale(lo = 0, hi = ADC_TOP): DisplayScale {
  return {
    fwd: (x) => (x - lo) / (hi - lo),
    inv: (y) => lo + y * (hi - lo),
    ticks: [0, 50000, 100000, 150000, 200000, 250000].map((value) => ({
      value,
      text: value === 0 ? '0' : `${value / 1000}k`,
    })),
  };
}

/* Same colour stops as the Studio "Turbo" density map. */
const TURBO_STOPS = [
  [0, 48, 18, 59],
  [0.2, 65, 118, 240],
  [0.4, 27, 208, 213],
  [0.6, 162, 252, 60],
  [0.8, 251, 126, 33],
  [1, 122, 4, 3],
];

/** 256 RGB entries; starts at the blue stop so sparse events stay visible on a dark plot. */
export function densityLut(): Uint8Array {
  const lut = new Uint8Array(768);
  for (let i = 0; i < 256; i++) {
    const t = 0.18 + 0.8 * (i / 255);
    let k = 0;
    while (k < TURBO_STOPS.length - 2 && t > TURBO_STOPS[k + 1][0]) k++;
    const a = TURBO_STOPS[k];
    const c = TURBO_STOPS[k + 1];
    const f = (t - a[0]) / (c[0] - a[0]);
    for (let j = 0; j < 3; j++) lut[i * 3 + j] = Math.round(a[j + 1] + (c[j + 1] - a[j + 1]) * f);
  }
  return lut;
}

export interface DensityField {
  n: number;
  grid: Float32Array;
  max: number;
}

/** Blurred 2D histogram over the unit square. */
export function densityField(
  xs: ArrayLike<number>,
  ys: ArrayLike<number>,
  rows: ArrayLike<number>,
  n = 96,
): DensityField {
  let grid = new Float32Array(n * n);
  for (let k = 0; k < rows.length; k++) {
    const x = Math.min(n - 1, Math.max(0, Math.floor(xs[rows[k]] * n)));
    const y = Math.min(n - 1, Math.max(0, Math.floor(ys[rows[k]] * n)));
    grid[y * n + x]++;
  }
  const kernel = [0.061, 0.245, 0.388, 0.245, 0.061];
  for (let pass = 0; pass < 2; pass++) {
    for (const stride of [1, n]) {
      const next = new Float32Array(n * n);
      for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
          const pos = stride === 1 ? x : y;
          let acc = 0;
          for (let o = -2; o <= 2; o++) {
            if (pos + o >= 0 && pos + o < n) acc += kernel[o + 2] * grid[y * n + x + o * stride];
          }
          next[y * n + x] = acc;
        }
      }
      grid = next;
    }
  }
  let max = 0;
  for (let i = 0; i < grid.length; i++) if (grid[i] > max) max = grid[i];
  return { n, grid, max };
}

/** Bilinear read of a field at a unit-square position, as a fraction of its maximum. */
export function sampleField(field: DensityField, x: number, y: number): number {
  const { n, grid, max } = field;
  const fx = Math.min(n - 1.001, Math.max(0, x * n - 0.5));
  const fy = Math.min(n - 1.001, Math.max(0, y * n - 0.5));
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  const tx = fx - ix;
  const ty = fy - iy;
  const k = iy * n + ix;
  const low = grid[k] * (1 - tx) + grid[k + 1] * tx;
  const high = grid[k + n] * (1 - tx) + grid[k + n + 1] * tx;
  return max > 0 ? (low * (1 - ty) + high * ty) / max : 0;
}

/** Marching-squares segments for one iso level, as flat [x1, y1, x2, y2, ...] in unit coordinates. */
export function contourSegments(field: DensityField, level: number): number[] {
  const { n, grid } = field;
  const out: number[] = [];
  const at = (cell: number) => (cell + 0.5) / n;
  for (let y = 0; y < n - 1; y++) {
    for (let x = 0; x < n - 1; x++) {
      const v = [grid[y * n + x], grid[y * n + x + 1], grid[(y + 1) * n + x + 1], grid[(y + 1) * n + x]];
      const corners = [
        [x, y],
        [x + 1, y],
        [x + 1, y + 1],
        [x, y + 1],
      ];
      const hits: number[] = [];
      for (let e = 0; e < 4; e++) {
        const a = v[e];
        const c = v[(e + 1) % 4];
        if (a >= level === c >= level) continue;
        const f = (level - a) / (c - a);
        const p0 = corners[e];
        const p1 = corners[(e + 1) % 4];
        hits.push(at(p0[0] + (p1[0] - p0[0]) * f), at(p0[1] + (p1[1] - p0[1]) * f));
      }
      if (hits.length >= 4) out.push(hits[0], hits[1], hits[2], hits[3]);
      if (hits.length === 8) out.push(hits[4], hits[5], hits[6], hits[7]);
    }
  }
  return out;
}

export interface PlateTokens {
  plot: string;
  panel: string;
  elev: string;
  ink: string;
  text: string;
  mute: string;
  line: string;
  grid: string;
  brand: string;
  teal: string;
  gate: string;
  success: string;
  amber: string;
}

const TOKEN_FALLBACK: PlateTokens = {
  plot: '#ffffff',
  panel: '#fafafa',
  elev: '#ffffff',
  ink: '#111114',
  text: '#3b3b42',
  mute: '#6e6e78',
  line: 'rgba(0,0,0,0.07)',
  grid: 'rgba(0,0,0,0.045)',
  brand: '#0369a1',
  teal: '#0f766e',
  gate: '#be123c',
  success: '#15803d',
  amber: '#9a3412',
};

export function readTokens(el: Element): PlateTokens {
  const css = getComputedStyle(el);
  const out = { ...TOKEN_FALLBACK };
  for (const key of Object.keys(out) as (keyof PlateTokens)[]) {
    const v = css.getPropertyValue(`--${key}`).trim();
    if (v) out[key] = v;
  }
  return out;
}

export function hexRgb(color: string): [number, number, number] {
  const m = /^#([0-9a-f]{6})$/i.exec(color);
  if (!m) return [128, 128, 128];
  const v = parseInt(m[1], 16);
  return [v >> 16, (v >> 8) & 255, v & 255];
}

export function withAlpha(color: string, alpha: number): string {
  const [r, g, b] = hexRgb(color);
  return `rgba(${r},${g},${b},${alpha})`;
}

export const SANS = "'IBM Plex Sans', -apple-system, BlinkMacSystemFont, 'SF Pro Text', system-ui, sans-serif";
export const MONO = "'IBM Plex Mono', 'SF Mono', ui-monospace, monospace";

/** Match the backing store to the CSS box times devicePixelRatio. Returns null while hidden. */
export function fitCanvas(
  canvas: HTMLCanvasElement | null | undefined,
): { ctx: CanvasRenderingContext2D; w: number; h: number; dpr: number } | null {
  if (!canvas) return null;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx || w < 8 || h < 8) return null;
  const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
  const bw = Math.round(w * dpr);
  const bh = Math.round(h * dpr);
  if (canvas.width !== bw || canvas.height !== bh) {
    canvas.width = bw;
    canvas.height = bh;
  }
  ctx.setTransform(bw / w, 0, 0, bh / h, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h, dpr };
}

/** Draw a tick label, with a raised exponent for powers of ten. */
export function drawTickLabel(
  ctx: CanvasRenderingContext2D,
  tick: AxisTick,
  x: number,
  y: number,
  align: 'center' | 'right',
  size = 10,
): void {
  ctx.textBaseline = 'middle';
  ctx.font = `400 ${size}px ${MONO}`;
  if (tick.exp === undefined) {
    ctx.textAlign = align;
    ctx.fillText(tick.text ?? '', x, y);
    return;
  }
  const base = tick.exp < 0 ? '\u221210' : '10';
  const sup = String(Math.abs(tick.exp));
  const wBase = ctx.measureText(base).width;
  ctx.font = `400 ${size * 0.74}px ${MONO}`;
  const wSup = ctx.measureText(sup).width;
  const left = align === 'right' ? x - wBase - wSup : x - (wBase + wSup) / 2;
  ctx.textAlign = 'left';
  ctx.fillText(sup, left + wBase, y - size * 0.36);
  ctx.font = `400 ${size}px ${MONO}`;
  ctx.fillText(base, left, y);
}

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef } from 'vue';

const props = withDefaults(
  defineProps<{
    initialView?: ViewId;
    initialTransform?: TransformId;
    autoplay?: boolean;
    seed?: number;
  }>(),
  { initialView: 'cascade', initialTransform: 'logicle', autoplay: true, seed: 20 },
);

const emit = defineEmits<{
  (e: 'stats', value: GateStats): void;
  (e: 'view-change', value: ViewId): void;
  (e: 'transform-change', value: TransformId): void;
}>();

/* ---------- Static definitions ---------- */

type ChannelId = 'FSC-A' | 'SSC-A' | 'CD3' | 'CD19' | 'CD4' | 'CD8' | 'UMAP 1' | 'UMAP 2';
type GateId = 'lymph' | 'tcell' | 'cd4' | 'cd8' | 'umap';
type PanelId = 'scatter' | 'lineage' | 'subset' | 'umap' | 'som' | 'hist';
type Point = [number, number];

const N_EVENTS = 12000;
const CHANNELS: ChannelId[] = ['FSC-A', 'SSC-A', 'CD3', 'CD19', 'CD4', 'CD8', 'UMAP 1', 'UMAP 2'];
const isFluor = (c: ChannelId) => c.startsWith('CD');

const CLUSTERS = [
  { name: 'CD4 T', light: '#0369a1', dark: '#38bdf8' },
  { name: 'CD8 T', light: '#4d7c0f', dark: '#a3e635' },
  { name: 'DN T', light: '#a16207', dark: '#fbbf24' },
  { name: 'B cells', light: '#7c3aed', dark: '#a78bfa' },
  { name: 'NK', light: '#0f766e', dark: '#2dd4bf' },
  { name: 'Monocytes', light: '#64748b', dark: '#94a3b8' },
  { name: 'Debris', light: '#a1a1aa', dark: '#52525b' },
];
const DEBRIS = 6;

interface GateDef {
  name: string;
  panel: PanelId;
  parent: GateId | 'cells' | null;
  /** Settled polygon. Fluorescence axes are in Logicle units, others in 0..1 linear units. */
  home: Point[];
  /** Deliberately loose polygon that Replay tightens into `home`. */
  loose: Point[];
}

const GATES: Record<GateId, GateDef> = {
  lymph: {
    name: 'Lymphocytes',
    panel: 'scatter',
    parent: null,
    home: [[0.2, 0.06], [0.28, 0.03], [0.45, 0.045], [0.52, 0.135], [0.42, 0.23], [0.25, 0.2]],
    loose: [[0.04, 0.02], [0.28, 0.01], [0.7, 0.03], [0.78, 0.42], [0.5, 0.56], [0.12, 0.36]],
  },
  tcell: {
    name: 'T cells',
    panel: 'lineage',
    parent: 'lymph',
    home: [[0.6, 0.02], [0.9, 0.02], [0.92, 0.24], [0.76, 0.34], [0.58, 0.25]],
    loose: [[0.3, 0.02], [0.96, 0.02], [0.96, 0.5], [0.7, 0.62], [0.26, 0.44]],
  },
  cd4: {
    name: 'CD4+ T',
    panel: 'subset',
    parent: 'tcell',
    home: [[0.63, 0.02], [0.92, 0.02], [0.94, 0.25], [0.78, 0.34], [0.61, 0.25]],
    loose: [[0.34, 0.02], [0.97, 0.02], [0.97, 0.42], [0.72, 0.56], [0.3, 0.4]],
  },
  cd8: {
    name: 'CD8+ T',
    panel: 'subset',
    parent: 'tcell',
    home: [[0.02, 0.6], [0.25, 0.58], [0.34, 0.76], [0.24, 0.92], [0.02, 0.92]],
    loose: [[0.02, 0.4], [0.3, 0.42], [0.46, 0.74], [0.32, 0.97], [0.02, 0.97]],
  },
  umap: {
    name: 'CD4 island',
    panel: 'umap',
    parent: 'cells',
    home: [[0.1, 0.72], [0.22, 0.89], [0.4, 0.8], [0.5, 0.6], [0.42, 0.45], [0.2, 0.54]],
    loose: [[0.04, 0.62], [0.16, 0.96], [0.66, 0.94], [0.8, 0.62], [0.5, 0.36], [0.1, 0.34]],
  },
};

interface PanelDef {
  title: string;
  x: ChannelId;
  y: ChannelId;
  gates: GateId[];
}

const PANELS: Record<PanelId, PanelDef> = {
  scatter: { title: 'FSC-A × SSC-A', x: 'FSC-A', y: 'SSC-A', gates: ['lymph'] },
  lineage: { title: 'CD3 × CD19', x: 'CD3', y: 'CD19', gates: ['tcell'] },
  subset: { title: 'CD4 × CD8', x: 'CD4', y: 'CD8', gates: ['cd4', 'cd8'] },
  umap: { title: 'UMAP', x: 'UMAP 1', y: 'UMAP 2', gates: ['umap'] },
  som: { title: 'FlowSOM tree', x: 'UMAP 1', y: 'UMAP 2', gates: [] },
  hist: { title: 'Marker histogram', x: 'CD4', y: 'CD4', gates: [] },
};

const VIEWS: { id: ViewId; label: string }[] = [
  { id: 'cascade', label: 'Gating Cascade' },
  { id: 'subset', label: 'CD4 × CD8' },
  { id: 'umap', label: 'UMAP / FlowSOM' },
];
const TRANSFORMS: { id: TransformId; label: string }[] = [
  { id: 'logicle', label: 'Logicle' },
  { id: 'arcsinh', label: 'Arcsinh' },
  { id: 'linear', label: 'Linear' },
];
const LOUPE_ZOOM = 2.5;
const LOUPE_RADIUS = 84;

/* ---------- Reactive UI state ---------- */

const view = ref<ViewId>(props.initialView);
const transform = ref<TransformId>(props.initialTransform);
const activeGate = ref<GateId>('lymph');
const cascadeFocus = ref<'scatter' | 'lineage' | 'subset'>('scatter');
const loupeOn = ref(false);
const animating = ref(false);
const ready = ref(false);
/** Hides the drag hint after the first edit. */
const touched = ref(false);
const stats = shallowRef<GateStats | null>(null);
const spoken = ref('');
const gateCounts = reactive<Record<GateId, { n: number; pct: number }>>({
  lymph: { n: 0, pct: 0 },
  tcell: { n: 0, pct: 0 },
  cd4: { n: 0, pct: 0 },
  cd8: { n: 0, pct: 0 },
  umap: { n: 0, pct: 0 },
});

interface Handle {
  key: string;
  gate: GateId;
  index: number;
  left: number;
  top: number;
  label: string;
}
const handles = reactive<{ list: Handle[] }[]>([{ list: [] }, { list: [] }, { list: [] }]);

const slots = computed<PanelId[]>(() => {
  if (view.value === 'umap') return ['umap', 'som', 'subset'];
  if (view.value === 'subset') return ['subset', 'umap', 'hist'];
  const order: PanelId[] = ['scatter', 'lineage', 'subset'];
  return [cascadeFocus.value, ...order.filter((p) => p !== cascadeFocus.value)];
});

const treeGates = computed<GateId[]>(() =>
  view.value === 'umap' ? ['umap'] : ['lymph', 'tcell', 'cd4', 'cd8'],
);

const rootEl = ref<HTMLElement | null>(null);
const canvases: (HTMLCanvasElement | null)[] = [null, null, null];
const setCanvas = (slot: number) => (el: unknown) => {
  canvases[slot] = el as HTMLCanvasElement | null;
};
let loupeCanvas: HTMLCanvasElement | null = null;
const setLoupeCanvas = (el: unknown) => {
  loupeCanvas = el as HTMLCanvasElement | null;
};

/* ---------- Dataset ---------- */

const raw = {} as Record<ChannelId, Float32Array>;
/** Gate-space coordinates: Logicle units for fluorescence, 0..1 linear for the rest. */
const unit = {} as Record<ChannelId, Float32Array>;
const display = {} as Record<TransformId, Partial<Record<ChannelId, Float32Array>>>;
const label = new Uint8Array(N_EVENTS);
const allRows = new Uint32Array(N_EVENTS);
let cellRows = new Uint32Array(0);

const gateScale = logicleScale(0.5);
const scatterScale = linearScale(0, ADC_TOP);
const unitScale: DisplayScale = { fwd: (x) => x, inv: (y) => y, ticks: [] };
const scales: Record<TransformId, DisplayScale> = {
  logicle: gateScale,
  arcsinh: arcsinhScale(150),
  linear: linearScale(-9000, ADC_TOP),
};
const lut = densityLut();

const gates = {} as Record<GateId, Point[]>;
const members = {} as Record<GateId, Uint8Array>;
const gateRows = {} as Record<GateId, Uint32Array>;
const versions: Record<GateId, number> = { lymph: 0, tcell: 0, cd4: 0, cd8: 0, umap: 0 };

interface SomNode {
  x: number;
  y: number;
  count: number;
  cluster: number;
}
let somNodes: SomNode[] = [];
let somEdges: [number, number][] = [];
const somOf = new Int16Array(N_EVENTS).fill(-1);

function simulate(): void {
  const rand = mulberry32(props.seed);
  const g = gaussianFrom(rand);
  for (const c of CHANNELS) raw[c] = new Float32Array(N_EVENTS);
  const neg = () => 20 + 40 * g();
  const pos = (centre: number, sd: number) => centre * Math.exp(sd * g());
  /* [cluster, events, UMAP centre, rotation, length, width, bend] */
  const pops: [number, number, number, number, number, number, number, number][] = [
    [0, 2300, 0.27, 0.72, -0.7, 0.062, 0.03, 1.6],
    [0, 1640, 0.37, 0.58, -0.95, 0.048, 0.024, -1.8],
    [1, 1250, 0.63, 0.8, 0.35, 0.052, 0.026, -2.2],
    [1, 1000, 0.75, 0.69, -0.9, 0.044, 0.022, 1.8],
    [2, 250, 0.56, 0.62, 0.2, 0.022, 0.014, 0],
    [3, 1480, 0.22, 0.24, 0.5, 0.058, 0.03, 2.4],
    [4, 1280, 0.83, 0.42, 1.2, 0.05, 0.024, -2],
    [5, 1900, 0.62, 0.17, 0.15, 0.072, 0.032, 1.9],
    [6, 900, 0.5, 0.4, 0, 0.02, 0.02, 0],
  ];
  let i = 0;
  for (const [cluster, count, cx, cy, rot, len, wid, bend] of pops) {
    for (let k = 0; k < count; k++, i++) {
      label[i] = cluster;
      const mono = cluster === 5;
      const debris = cluster === DEBRIS;
      raw['FSC-A'][i] = Math.max(900, debris ? 24000 + 9500 * g() : mono ? 150000 + 17500 * g() : 92000 + 12500 * g());
      raw['SSC-A'][i] = Math.max(900, debris ? 17000 + 7500 * g() : mono ? 94000 + 17000 * g() : 32000 + 7600 * g());
      const t = cluster <= 2;
      raw.CD3[i] = t ? pos(21500, 0.3) : neg();
      raw.CD19[i] = cluster === 3 ? pos(16500, 0.33) : neg();
      raw.CD4[i] = cluster === 0 ? pos(28500, 0.28) : mono ? pos(1900, 0.45) : neg();
      raw.CD8[i] =
        cluster === 1 ? pos(23500, 0.34) : cluster === 4 && rand() < 0.35 ? pos(2400, 0.5) : neg();
      if (debris) {
        for (const c of ['CD3', 'CD19', 'CD4', 'CD8'] as ChannelId[]) raw[c][i] *= 0.6;
      }
      const u = len * g();
      const v = wid * g() + bend * (u * u - len * len);
      raw['UMAP 1'][i] = cx + Math.cos(rot) * u - Math.sin(rot) * v;
      raw['UMAP 2'][i] = cy + Math.sin(rot) * u + Math.cos(rot) * v;
    }
  }
  for (let k = 0; k < N_EVENTS; k++) allRows[k] = k;
  cellRows = allRows.filter((r) => label[r] !== DEBRIS);

  for (const c of CHANNELS) {
    const s = isFluor(c) ? gateScale : c.startsWith('UMAP') ? unitScale : scatterScale;
    unit[c] = raw[c].map((v) => s.fwd(v));
  }
  for (const id of ['logicle', 'arcsinh', 'linear'] as TransformId[]) display[id] = {};
}

/** Small self-organising map on the six markers, linked by a minimum spanning tree. */
function trainSom(): void {
  const side = 7;
  const dims: ChannelId[] = ['FSC-A', 'SSC-A', 'CD3', 'CD19', 'CD4', 'CD8'];
  const rand = mulberry32(props.seed + 1);
  const K = side * side;
  const code = new Float32Array(K * dims.length);
  for (let k = 0; k < K; k++) {
    const r = cellRows[Math.floor(rand() * cellRows.length)];
    for (let d = 0; d < dims.length; d++) code[k * dims.length + d] = unit[dims[d]][r];
  }
  const nearest = (r: number) => {
    let best = 0;
    let bd = Infinity;
    for (let k = 0; k < K; k++) {
      let s = 0;
      for (let d = 0; d < dims.length; d++) s += (code[k * dims.length + d] - unit[dims[d]][r]) ** 2;
      if (s < bd) {
        bd = s;
        best = k;
      }
    }
    return best;
  };
  const steps = 9000;
  for (let s = 0; s < steps; s++) {
    const f = s / steps;
    const r = cellRows[Math.floor(rand() * cellRows.length)];
    const win = nearest(r);
    const radius = 2.4 * (1 - f) + 0.35;
    const rate = 0.18 * (1 - f) + 0.02;
    for (let k = 0; k < K; k++) {
      const dx = (k % side) - (win % side);
      const dy = Math.floor(k / side) - Math.floor(win / side);
      const h = rate * Math.exp(-(dx * dx + dy * dy) / (2 * radius * radius));
      if (h < 0.002) continue;
      for (let d = 0; d < dims.length; d++) {
        code[k * dims.length + d] += h * (unit[dims[d]][r] - code[k * dims.length + d]);
      }
    }
  }
  const acc = Array.from({ length: K }, () => ({ x: 0, y: 0, n: 0, votes: new Uint32Array(7) }));
  for (const r of cellRows) {
    const k = nearest(r);
    somOf[r] = k;
    acc[k].n++;
    acc[k].votes[label[r]]++;
  }
  const keep = acc.map((a, k) => ({ a, k })).filter((e) => e.a.n >= 12);
  const remap = new Int16Array(K).fill(-1);
  keep.forEach((e, j) => (remap[e.k] = j));
  for (const r of cellRows) {
    somOf[r] = remap[somOf[r]];
    if (somOf[r] >= 0) {
      const a = keep[somOf[r]].a;
      a.x += raw['UMAP 1'][r];
      a.y += raw['UMAP 2'][r];
    }
  }
  somNodes = keep.map(({ a }) => ({
    x: a.x / a.n,
    y: a.y / a.n,
    count: a.n,
    cluster: a.votes.indexOf(Math.max(...a.votes)),
  }));
  const radiusOf = (n: SomNode) => 0.011 + 0.0016 * Math.sqrt(n.count);
  for (let pass = 0; pass < 220; pass++) {
    for (let a = 0; a < somNodes.length; a++) {
      for (let b = a + 1; b < somNodes.length; b++) {
        const dx = somNodes[b].x - somNodes[a].x + 1e-6 * (a - b);
        const dy = somNodes[b].y - somNodes[a].y;
        const dist = Math.hypot(dx, dy) || 1e-6;
        const want = radiusOf(somNodes[a]) + radiusOf(somNodes[b]) + 0.012;
        if (dist >= want) continue;
        const push = (0.5 * (want - dist)) / dist;
        somNodes[a].x -= dx * push;
        somNodes[a].y -= dy * push;
        somNodes[b].x += dx * push;
        somNodes[b].y += dy * push;
      }
    }
    for (const nd of somNodes) {
      nd.x = Math.min(0.95, Math.max(0.05, nd.x));
      nd.y = Math.min(0.95, Math.max(0.05, nd.y));
    }
  }
  /* Prim's tree over codebook distances. */
  const link = (a: number, b: number) => {
    let s = 0;
    for (let d = 0; d < dims.length; d++) {
      s += (code[keep[a].k * dims.length + d] - code[keep[b].k * dims.length + d]) ** 2;
    }
    return s;
  };
  const inTree = new Set([0]);
  somEdges = [];
  while (inTree.size < keep.length) {
    let best: [number, number, number] = [0, 0, Infinity];
    for (const a of inTree) {
      for (let b = 0; b < keep.length; b++) {
        if (inTree.has(b)) continue;
        const dist = link(a, b);
        if (dist < best[2]) best = [a, b, dist];
      }
    }
    inTree.add(best[1]);
    somEdges.push([best[0], best[1]]);
  }
}

function scaleFor(c: ChannelId): DisplayScale {
  if (isFluor(c)) return scales[transform.value];
  return c.startsWith('UMAP') ? unitScale : scatterScale;
}

/** Display coordinates of every event on one channel, clamped to the plot edge like a real axis. */
function coords(c: ChannelId): Float32Array {
  const cache = display[transform.value];
  const hit = cache[c];
  if (hit) return hit;
  const s = scaleFor(c);
  const out = raw[c].map((v) => Math.min(0.998, Math.max(0.002, s.fwd(v))));
  cache[c] = out;
  return out;
}

const toDisplay = (c: ChannelId, u: number) => (isFluor(c) ? scaleFor(c).fwd(gateScale.inv(u)) : u);
const toGate = (c: ChannelId, d: number) => (isFluor(c) ? gateScale.fwd(scaleFor(c).inv(d)) : d);

/* ---------- Gate evaluation ---------- */

function insidePolygon(poly: Point[], x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function parentRows(id: GateId): Uint32Array {
  const p = GATES[id].parent;
  return p === null ? allRows : p === 'cells' ? cellRows : gateRows[p];
}

function evaluateGate(id: GateId): void {
  const def = PANELS[GATES[id].panel];
  const poly = gates[id];
  const rows = parentRows(id);
  const xs = unit[def.x];
  const ys = unit[def.y];
  const mask = new Uint8Array(N_EVENTS);
  const kept: number[] = [];
  for (const r of rows) {
    if (insidePolygon(poly, xs[r], ys[r])) {
      mask[r] = 1;
      kept.push(r);
    }
  }
  members[id] = mask;
  gateRows[id] = Uint32Array.from(kept);
  versions[id]++;
  gateCounts[id] = { n: kept.length, pct: rows.length ? (100 * kept.length) / rows.length : 0 };
  for (const child of Object.keys(GATES) as GateId[]) {
    if (GATES[child].parent === id) evaluateGate(child);
  }
}

function median(values: Float32Array, rows: Uint32Array): number {
  if (!rows.length) return NaN;
  const v = new Float32Array(rows.length);
  for (let i = 0; i < rows.length; i++) v[i] = values[rows[i]];
  v.sort();
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

let speakTimer = 0;
function publishStats(): void {
  const id = activeGate.value;
  const def = GATES[id];
  const panel = PANELS[def.panel];
  const umap = id === 'umap';
  const xc: ChannelId = umap ? 'CD4' : panel.x;
  const yc: ChannelId = umap ? 'CD8' : panel.y;
  const rows = gateRows[id];
  const next: GateStats = {
    view: view.value,
    transform: transform.value,
    gate: def.name,
    parent: def.parent === null ? 'All events' : def.parent === 'cells' ? 'Cells' : GATES[def.parent].name,
    events: rows.length,
    pctParent: gateCounts[id].pct,
    pctTotal: (100 * rows.length) / N_EVENTS,
    xChannel: xc,
    yChannel: yc,
    xMfi: median(raw[xc], rows),
    yMfi: median(raw[yc], rows),
  };
  stats.value = next;
  emit('stats', next);
  window.clearTimeout(speakTimer);
  speakTimer = window.setTimeout(() => {
    spoken.value = `${next.gate}: ${next.events} events, ${next.pctParent.toFixed(1)} percent of ${next.parent}.`;
  }, 700);
}

/* ---------- Rendering ---------- */

interface Layer {
  key: string;
  bitmap: HTMLCanvasElement;
  plot: { x: number; y: number; w: number; h: number };
  rows: Uint32Array;
  /** Packed RGB per drawn event, same order as `rows`. */
  colors: Uint8Array;
}
const layers: (Layer | null)[] = [null, null, null];
let tokens: PlateTokens;
let dark = false;
let frame = 0;

function requestRender(): void {
  if (!frame) frame = requestAnimationFrame(render);
}

function plotRect(slot: number, panel: PanelId, w: number, h: number) {
  if (panel === 'som') return { x: 8, y: 8, w: w - 16, h: h - 16 };
  const main = slot === 0;
  const left = panel === 'umap' ? (main ? 30 : 22) : main ? 52 : 40;
  const bottom = panel === 'umap' ? (main ? 28 : 22) : main ? 42 : 34;
  return { x: left, y: main ? 10 : 8, w: w - left - (main ? 12 : 9), h: h - bottom - (main ? 10 : 8) };
}

/** Rows a panel shows, and which gate (if any) is highlighted on it. */
function panelContent(slot: number, panel: PanelId): { rows: Uint32Array; rowKey: string; highlight: GateId | null } {
  if (panel === 'umap') {
    return { rows: cellRows, rowKey: 'cells', highlight: slot === 0 ? null : activeGate.value };
  }
  if (panel === 'subset' && view.value === 'umap') return { rows: cellRows, rowKey: 'cells', highlight: 'umap' };
  const parent = GATES[PANELS[panel].gates[0] ?? 'cd4'].parent as GateId | null;
  return parent
    ? { rows: gateRows[parent], rowKey: `${parent}${versions[parent]}`, highlight: null }
    : { rows: allRows, rowKey: 'all', highlight: null };
}

function buildLayer(slot: number, panel: PanelId, w: number, h: number, dpr: number): Layer {
  const plot = plotRect(slot, panel, w, h);
  const { rows, rowKey, highlight } = panelContent(slot, panel);
  const key = [
    panel, slot, w, h, dpr, dark, transform.value, rowKey, highlight ? `${highlight}${versions[highlight]}` : '-',
  ].join('|');
  const old = layers[slot];
  if (old && old.key === key) return old;

  const def = PANELS[panel];
  const xs = coords(def.x);
  const ys = coords(def.y);
  const bw = Math.max(1, Math.round(plot.w * dpr));
  const bh = Math.max(1, Math.round(plot.h * dpr));
  const bitmap = old?.bitmap ?? document.createElement('canvas');
  bitmap.width = bw;
  bitmap.height = bh;
  const ctx = bitmap.getContext('2d')!;
  const image = ctx.createImageData(bw, bh);
  const px = new Uint32Array(image.data.buffer);
  const order = new Uint32Array(rows.length);
  const colors = new Uint8Array(rows.length * 3);
  const field = panel === 'umap' || highlight ? null : densityField(xs, ys, rows);

  if (field) {
    /* Paint low-density events first so dense cores stay on top. */
    const level = new Uint8Array(rows.length);
    const bins = new Uint32Array(257);
    for (let k = 0; k < rows.length; k++) {
      level[k] = Math.round(255 * Math.pow(sampleField(field, xs[rows[k]], ys[rows[k]]), 0.62));
      bins[level[k] + 1]++;
    }
    for (let b = 0; b < 256; b++) bins[b + 1] += bins[b];
    for (let k = 0; k < rows.length; k++) {
      const at = bins[level[k]]++;
      order[at] = rows[k];
      for (let j = 0; j < 3; j++) colors[at * 3 + j] = lut[level[k] * 3 + j];
    }
  } else {
    const bg = hexRgb(tokens.plot);
    const fade = (rgb: number[], a: number) => rgb.map((c, j) => Math.round(c * a + bg[j] * (1 - a)));
    const gateRgb = hexRgb(tokens.gate);
    const palette = CLUSTERS.map((c) => hexRgb(dark ? c.dark : c.light));
    const mask = highlight ? members[highlight] : null;
    let at = 0;
    for (const want of mask ? [0, 1] : [0]) {
      for (const r of rows) {
        if (mask && mask[r] !== want) continue;
        const rgb = !mask ? palette[label[r]] : want ? gateRgb : fade(hexRgb(tokens.mute), 0.34);
        order[at] = r;
        for (let j = 0; j < 3; j++) colors[at * 3 + j] = rgb[j];
        at++;
      }
    }
  }

  const size = Math.max(1, Math.round((slot === 0 ? 1.7 : 1.3) * dpr));
  for (let k = 0; k < order.length; k++) {
    const r = order[k];
    const x0 = Math.round(xs[r] * bw - size / 2);
    const y0 = Math.round((1 - ys[r]) * bh - size / 2);
    const c = (255 << 24) | (colors[k * 3 + 2] << 16) | (colors[k * 3 + 1] << 8) | colors[k * 3];
    for (let yy = Math.max(0, y0); yy < Math.min(bh, y0 + size); yy++) {
      for (let xx = Math.max(0, x0); xx < Math.min(bw, x0 + size); xx++) px[yy * bw + xx] = c;
    }
  }
  ctx.putImageData(image, 0, 0);

  if (field && slot === 0) {
    ctx.lineWidth = Math.max(1, 0.9 * dpr);
    ctx.lineJoin = 'round';
    for (const f of [0.06, 0.2, 0.45, 0.75]) {
      const seg = contourSegments(field, field.max * f);
      ctx.strokeStyle = withAlpha(tokens.ink, dark ? 0.3 : 0.34);
      ctx.beginPath();
      for (let s = 0; s < seg.length; s += 4) {
        ctx.moveTo(seg[s] * bw, (1 - seg[s + 1]) * bh);
        ctx.lineTo(seg[s + 2] * bw, (1 - seg[s + 3]) * bh);
      }
      ctx.stroke();
    }
  }
  const layer = { key, bitmap, plot, rows: order, colors };
  layers[slot] = layer;
  return layer;
}

/** Gate outline in display units. Edges are subdivided because they bend outside Logicle space. */
function outline(id: GateId): Point[] {
  const def = PANELS[GATES[id].panel];
  const poly = gates[id];
  const bent = isFluor(def.x) && transform.value !== 'logicle';
  const steps = bent ? 14 : 1;
  const out: Point[] = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    for (let s = 0; s < steps; s++) {
      const f = s / steps;
      out.push([toDisplay(def.x, a[0] + (b[0] - a[0]) * f), toDisplay(def.y, a[1] + (b[1] - a[1]) * f)]);
    }
  }
  return out;
}

function drawAxes(ctx: CanvasRenderingContext2D, slot: number, panel: PanelId, plot: Layer['plot']): void {
  const def = PANELS[panel];
  const main = slot === 0;
  const size = main ? 10.5 : 9;
  ctx.lineWidth = 1;
  const place = (c: ChannelId, span: number, gap: number) => {
    let last = -Infinity;
    const s = scaleFor(c);
    return s.ticks.filter((t) => {
      const at = s.fwd(t.value);
      if (at < 0.015 || at > 0.985 || at * span - last < gap) return false;
      last = at * span;
      return true;
    });
  };
  for (const t of place(def.x, plot.w, main ? 30 : 27)) {
    const x = Math.round(plot.x + scaleFor(def.x).fwd(t.value) * plot.w) + 0.5;
    ctx.strokeStyle = tokens.grid;
    ctx.beginPath();
    ctx.moveTo(x, plot.y);
    ctx.lineTo(x, plot.y + plot.h);
    ctx.stroke();
    ctx.fillStyle = tokens.mute;
    drawTickLabel(ctx, t, x, plot.y + plot.h + (main ? 11 : 9), 'center', size);
  }
  for (const t of place(def.y, plot.h, 16)) {
    const y = Math.round(plot.y + (1 - scaleFor(def.y).fwd(t.value)) * plot.h) + 0.5;
    ctx.strokeStyle = tokens.grid;
    ctx.beginPath();
    ctx.moveTo(plot.x, y);
    ctx.lineTo(plot.x + plot.w, y);
    ctx.stroke();
    ctx.fillStyle = tokens.mute;
    drawTickLabel(ctx, t, plot.x - 6, y, 'right', size);
  }
  ctx.fillStyle = tokens.text;
  ctx.font = `500 ${main ? 11.5 : 10}px ${SANS}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(def.x, plot.x + plot.w / 2, plot.y + plot.h + (panel === 'umap' ? 17 : main ? 34 : 27));
  ctx.save();
  ctx.translate(panel === 'umap' ? plot.x - 9 : main ? 12 : 9, plot.y + plot.h / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.fillText(def.y, 0, 0);
  ctx.restore();
}

function drawFrame(ctx: CanvasRenderingContext2D, plot: Layer['plot']): void {
  ctx.strokeStyle = tokens.line;
  ctx.lineWidth = 1;
  ctx.strokeRect(plot.x + 0.5, plot.y + 0.5, plot.w - 1, plot.h - 1);
}

function drawGate(ctx: CanvasRenderingContext2D, id: GateId, plot: Layer['plot'], main: boolean): void {
  const pts = outline(id);
  const active = id === activeGate.value;
  const many = PANELS[GATES[id].panel].gates.length > 1;
  ctx.save();
  ctx.beginPath();
  ctx.rect(plot.x, plot.y, plot.w, plot.h);
  ctx.clip();
  ctx.beginPath();
  pts.forEach(([x, y], i) => {
    const X = plot.x + x * plot.w;
    const Y = plot.y + (1 - y) * plot.h;
    if (i) ctx.lineTo(X, Y);
    else ctx.moveTo(X, Y);
  });
  ctx.closePath();
  ctx.fillStyle = withAlpha(tokens.gate, active ? 0.09 : 0.03);
  ctx.fill();
  ctx.strokeStyle = active || !many ? tokens.gate : withAlpha(tokens.gate, 0.6);
  ctx.lineWidth = main ? 1.75 : 1.4;
  ctx.stroke();
  ctx.restore();

  /* Name and % parent tag, above the gate when there is room, otherwise below. */
  const tag = main ? `${GATES[id].name}  ${gateCounts[id].pct.toFixed(1)}%` : `${gateCounts[id].pct.toFixed(1)}%`;
  const size = main ? 11.5 : 10;
  ctx.font = `600 ${size}px ${SANS}`;
  const tw = ctx.measureText(tag).width + 12;
  const th = size + 8;
  const ys = pts.map((p) => plot.y + (1 - p[1]) * plot.h);
  const xs = pts.map((p) => plot.x + p[0] * plot.w);
  const mid = (Math.min(...xs) + Math.max(...xs)) / 2;
  const topY = Math.min(...ys);
  const gap = main ? 12 : 5;
  const above = topY - th - gap >= plot.y + 2;
  const tx = Math.min(plot.x + plot.w - tw - 4, Math.max(plot.x + 4, mid - tw / 2));
  const ty = above ? topY - th - gap : Math.min(plot.y + plot.h - th - 4, Math.max(...ys) + gap);
  ctx.fillStyle = tokens.gate;
  ctx.beginPath();
  ctx.roundRect(tx, ty, tw, th, 4);
  ctx.fill();
  ctx.fillStyle = dark ? '#0c0c0e' : '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(tag, tx + tw / 2, ty + th / 2 + 0.5);
}

function drawClusterLabels(ctx: CanvasRenderingContext2D, plot: Layer['plot'], main: boolean): void {
  const at: [number, number, number][] = [
    [0, 0.17, 0.465],
    [1, 0.74, 0.9],
    [2, 0.57, 0.555],
    [3, 0.22, 0.36],
    [4, 0.85, 0.27],
    [5, 0.62, 0.055],
  ];
  ctx.font = `600 ${main ? 11.5 : 9.5}px ${SANS}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  for (const [c, x, y] of at) {
    if (!main && c === 2) continue;
    const X = plot.x + x * plot.w;
    const Y = plot.y + (1 - y) * plot.h;
    ctx.strokeStyle = tokens.plot;
    ctx.lineWidth = 3.5;
    ctx.strokeText(CLUSTERS[c].name, X, Y);
    ctx.fillStyle = main ? (dark ? CLUSTERS[c].dark : CLUSTERS[c].light) : tokens.text;
    ctx.fillText(CLUSTERS[c].name, X, Y);
  }
}

function drawSom(ctx: CanvasRenderingContext2D, plot: Layer['plot']): void {
  const counts = new Uint32Array(somNodes.length);
  const mask = members[activeGate.value];
  for (const r of cellRows) if (mask[r] && somOf[r] >= 0) counts[somOf[r]]++;
  const X = (n: SomNode) => plot.x + n.x * plot.w;
  const Y = (n: SomNode) => plot.y + (1 - n.y) * plot.h;
  ctx.strokeStyle = withAlpha(tokens.mute, 0.5);
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (const [a, b] of somEdges) {
    ctx.moveTo(X(somNodes[a]), Y(somNodes[a]));
    ctx.lineTo(X(somNodes[b]), Y(somNodes[b]));
  }
  ctx.stroke();
  const unitPx = Math.min(plot.w, plot.h);
  somNodes.forEach((n, i) => {
    const r = Math.max(2.5, (0.011 + 0.0016 * Math.sqrt(n.count)) * unitPx);
    const colour = dark ? CLUSTERS[n.cluster].dark : CLUSTERS[n.cluster].light;
    ctx.beginPath();
    ctx.arc(X(n), Y(n), r, 0, 2 * Math.PI);
    ctx.fillStyle = tokens.plot;
    ctx.fill();
    ctx.fillStyle = withAlpha(colour, 0.34);
    ctx.fill();
    const f = counts[i] / n.count;
    if (f > 0) {
      ctx.beginPath();
      ctx.moveTo(X(n), Y(n));
      ctx.arc(X(n), Y(n), r, -Math.PI / 2, -Math.PI / 2 + f * 2 * Math.PI);
      ctx.closePath();
      ctx.fillStyle = tokens.gate;
      ctx.fill();
    }
    ctx.beginPath();
    ctx.arc(X(n), Y(n), r, 0, 2 * Math.PI);
    ctx.strokeStyle = colour;
    ctx.lineWidth = 1.3;
    ctx.stroke();
  });
}

const histChannel = computed<ChannelId>(() => (activeGate.value === 'cd8' ? 'CD8' : 'CD4'));

function drawHistogram(ctx: CanvasRenderingContext2D, plot: Layer['plot']): void {
  const c = histChannel.value;
  const xs = coords(c);
  const bins = 110;
  const smooth = (rows: Uint32Array) => {
    const h = new Float32Array(bins);
    for (const r of rows) h[Math.min(bins - 1, Math.floor(xs[r] * bins))]++;
    return h.map((_, i) => {
      let s = 0;
      let k = 0;
      for (let o = -3; o <= 3; o++) {
        const wgt = 4 - Math.abs(o);
        if (i + o >= 0 && i + o < bins) s += wgt * h[i + o];
        k += wgt;
      }
      return s / k;
    });
  };
  const all = smooth(gateRows.tcell);
  const sub = smooth(gateRows[activeGate.value]);
  const top = Math.max(1, ...all) * 1.1;
  const area = (h: Float32Array, fill: string, stroke: string) => {
    ctx.beginPath();
    ctx.moveTo(plot.x, plot.y + plot.h);
    h.forEach((v, i) => ctx.lineTo(plot.x + ((i + 0.5) / bins) * plot.w, plot.y + plot.h - (v / top) * plot.h));
    ctx.lineTo(plot.x + plot.w, plot.y + plot.h);
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1.3;
    ctx.stroke();
  };
  const s = scaleFor(c);
  let last = -Infinity;
  for (const t of s.ticks) {
    const at = s.fwd(t.value);
    if (at < 0.015 || at > 0.985 || at * plot.w - last < 27) continue;
    last = at * plot.w;
    ctx.fillStyle = tokens.mute;
    drawTickLabel(ctx, t, plot.x + at * plot.w, plot.y + plot.h + 9, 'center', 9);
  }
  area(all, withAlpha(tokens.mute, 0.18), withAlpha(tokens.mute, 0.7));
  area(sub, withAlpha(tokens.gate, 0.28), tokens.gate);
  ctx.fillStyle = tokens.text;
  ctx.font = `500 10px ${SANS}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(c, plot.x + plot.w / 2, plot.y + plot.h + 27);
  ctx.save();
  ctx.translate(plot.x - 10, plot.y + plot.h / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.fillText('Events', 0, 0);
  ctx.restore();
}

function render(): void {
  frame = 0;
  if (!ready.value) return;
  slots.value.forEach((panel, slot) => {
    const fit = fitCanvas(canvases[slot]);
    if (!fit) return;
    const { ctx, w, h, dpr } = fit;
    const main = slot === 0;
    const plot = plotRect(slot, panel, w, h);
    ctx.fillStyle = tokens.plot;
    ctx.fillRect(plot.x, plot.y, plot.w, plot.h);
    if (panel === 'hist') {
      drawHistogram(ctx, plot);
      drawFrame(ctx, plot);
    } else if (panel === 'som') {
      drawSom(ctx, plot);
    } else {
      const layer = buildLayer(slot, panel, w, h, dpr);
      drawAxes(ctx, slot, panel, plot);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(layer.bitmap, plot.x, plot.y, plot.w, plot.h);
      drawFrame(ctx, plot);
      if (panel === 'umap') drawClusterLabels(ctx, plot, main);
      if (showsGates(slot, panel)) {
        const ids = [...PANELS[panel].gates].sort(
          (a, b) => Number(a === activeGate.value) - Number(b === activeGate.value),
        );
        for (const id of ids) drawGate(ctx, id, plot, main);
      }
    }
    placeHandles(slot, panel, plot);
  });
  if (loupeOn.value) drawLoupe();
}

function showsGates(slot: number, panel: PanelId): boolean {
  if (view.value === 'cascade') return true;
  return slot === 0 && PANELS[panel].gates.length > 0;
}

function placeHandles(slot: number, panel: PanelId, plot: Layer['plot']): void {
  const list: Handle[] = [];
  if (showsGates(slot, panel)) {
    const def = PANELS[panel];
    for (const id of def.gates) {
      gates[id].forEach(([x, y], index) => {
        list.push({
          key: `${id}-${index}`,
          gate: id,
          index,
          left: plot.x + toDisplay(def.x, x) * plot.w,
          top: plot.y + (1 - toDisplay(def.y, y)) * plot.h,
          label: `${GATES[id].name} gate, vertex ${index + 1} of ${gates[id].length}`,
        });
      });
    }
  }
  handles[slot].list = list;
}

/* ---------- Loupe ---------- */

const loupePos = reactive({ x: 0, y: 0 });

function drawLoupe(): void {
  const layer = layers[0];
  const fit = fitCanvas(loupeCanvas);
  if (!layer || !fit) return;
  const { ctx } = fit;
  const { plot } = layer;
  const panel = slots.value[0];
  const def = PANELS[panel];
  const xs = coords(def.x);
  const ys = coords(def.y);
  const R = LOUPE_RADIUS;
  const X = (u: number) => R + (plot.x + u * plot.w - loupePos.x) * LOUPE_ZOOM;
  const Y = (u: number) => R + (plot.y + (1 - u) * plot.h - loupePos.y) * LOUPE_ZOOM;
  ctx.save();
  ctx.beginPath();
  ctx.arc(R, R, R - 2, 0, 2 * Math.PI);
  ctx.fillStyle = tokens.plot;
  ctx.fill();
  ctx.clip();
  const s = 3.2;
  for (let k = 0; k < layer.rows.length; k++) {
    const x = X(xs[layer.rows[k]]);
    const y = Y(ys[layer.rows[k]]);
    if (x < -s || y < -s || x > 2 * R + s || y > 2 * R + s) continue;
    ctx.fillStyle = `rgb(${layer.colors[k * 3]},${layer.colors[k * 3 + 1]},${layer.colors[k * 3 + 2]})`;
    ctx.fillRect(x - s / 2, y - s / 2, s, s);
  }
  ctx.strokeStyle = tokens.line;
  ctx.lineWidth = 2;
  ctx.strokeRect(X(0), Y(1), plot.w * LOUPE_ZOOM, plot.h * LOUPE_ZOOM);
  for (const id of def.gates) {
    ctx.beginPath();
    outline(id).forEach(([x, y], i) => (i ? ctx.lineTo(X(x), Y(y)) : ctx.moveTo(X(x), Y(y))));
    ctx.closePath();
    ctx.fillStyle = withAlpha(tokens.gate, 0.08);
    ctx.fill();
    ctx.strokeStyle = tokens.gate;
    ctx.lineWidth = 2.5;
    ctx.stroke();
    for (const [gx, gy] of gates[id]) {
      ctx.beginPath();
      ctx.arc(X(toDisplay(def.x, gx)), Y(toDisplay(def.y, gy)), 7, 0, 2 * Math.PI);
      ctx.fillStyle = tokens.plot;
      ctx.fill();
      ctx.stroke();
    }
  }
  ctx.strokeStyle = withAlpha(tokens.ink, 0.5);
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(R - 9, R + 0.5);
  ctx.lineTo(R + 9, R + 0.5);
  ctx.moveTo(R + 0.5, R - 9);
  ctx.lineTo(R + 0.5, R + 9);
  ctx.stroke();
  ctx.fillStyle = withAlpha(tokens.ink, 0.86);
  ctx.fillRect(0, 2 * R - 30, 2 * R, 30);
  ctx.fillStyle = tokens.plot;
  ctx.font = `500 10.5px ${MONO}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('2.5×', R, 2 * R - 18);
  ctx.restore();
}

function onWindowLoupeKey(ev: KeyboardEvent): void {
  if (ev.key === 'Escape' && !ev.defaultPrevented && loupeOn.value) {
    ev.preventDefault();
    ev.stopPropagation();
    setLoupe(false);
  }
}

function setLoupe(on: boolean): void {
  loupeOn.value = on;
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', onWindowLoupeKey);
    if (on) window.addEventListener('keydown', onWindowLoupeKey);
  }
  const layer = layers[0];
  if (on && layer) {
    if (!loupePos.x) {
      loupePos.x = layer.plot.x + layer.plot.w / 2;
      loupePos.y = layer.plot.y + layer.plot.h / 2;
    } else {
      loupePos.x = Math.min(layer.plot.x + layer.plot.w, Math.max(layer.plot.x, loupePos.x));
      loupePos.y = Math.min(layer.plot.y + layer.plot.h, Math.max(layer.plot.y, loupePos.y));
    }
  }
  void nextTick(requestRender);
}
const toggleLoupe = () => setLoupe(!loupeOn.value);

function moveLoupe(x: number, y: number): void {
  const plot = layers[0]?.plot;
  if (!plot) return;
  loupePos.x = Math.min(plot.x + plot.w, Math.max(plot.x, x));
  loupePos.y = Math.min(plot.y + plot.h, Math.max(plot.y, y));
  requestRender();
}

function onMainPointer(ev: PointerEvent): void {
  if (!loupeOn.value) return;
  const box = canvases[0]!.getBoundingClientRect();
  moveLoupe(ev.clientX - box.left, ev.clientY - box.top);
}

/* ---------- Gate editing ---------- */

let drag: { gate: GateId; index: number; slot: number; from: Point; start: Point[]; el: HTMLElement } | null = null;

function plotOf(slot: number): Layer['plot'] | null {
  const c = canvases[slot];
  return c ? plotRect(slot, slots.value[slot], c.clientWidth, c.clientHeight) : null;
}

const clamp01 = (v: number) => Math.min(0.995, Math.max(0.005, v));

/** Shift one vertex (index >= 0) or the whole gate (index -1) by a pixel offset from `start`. */
function shiftGate(id: GateId, index: number, start: Point[], dx: number, dy: number, slot: number): void {
  const plot = plotOf(slot);
  if (!plot) return;
  const def = PANELS[GATES[id].panel];
  gates[id] = start.map(([x, y], i): Point => {
    if (index >= 0 && i !== index) return [x, y];
    return [
      toGate(def.x, clamp01(toDisplay(def.x, x) + dx / plot.w)),
      toGate(def.y, clamp01(toDisplay(def.y, y) - dy / plot.h)),
    ];
  });
  activeGate.value = id;
  evaluateGate(id);
  publishStats();
  requestRender();
}

function onHandleDown(ev: PointerEvent, slot: number, h: Handle): void {
  if (ev.button !== 0) return;
  stopIntro();
  touched.value = true;
  const el = ev.currentTarget as HTMLElement;
  el.setPointerCapture(ev.pointerId);
  drag = { gate: h.gate, index: h.index, slot, from: [ev.clientX, ev.clientY], start: gates[h.gate], el };
  selectGate(h.gate);
}

function onCanvasDown(ev: PointerEvent, slot: number): void {
  /* Touch keeps its native page scroll here; vertices remain draggable by touch. */
  if (ev.button !== 0 || ev.pointerType === 'touch') return;
  const panel = slots.value[slot];
  const plot = plotOf(slot);
  if (!plot || !showsGates(slot, panel)) return;
  const el = ev.currentTarget as HTMLElement;
  const box = el.getBoundingClientRect();
  const def = PANELS[panel];
  const x = toGate(def.x, (ev.clientX - box.left - plot.x) / plot.w);
  const y = toGate(def.y, 1 - (ev.clientY - box.top - plot.y) / plot.h);
  const hit = def.gates.find((id) => insidePolygon(gates[id], x, y));
  if (!hit) return;
  stopIntro();
  el.setPointerCapture(ev.pointerId);
  drag = { gate: hit, index: -1, slot, from: [ev.clientX, ev.clientY], start: gates[hit], el };
  selectGate(hit);
}

function onDragMove(ev: PointerEvent): void {
  if (!drag) return;
  shiftGate(drag.gate, drag.index, drag.start, ev.clientX - drag.from[0], ev.clientY - drag.from[1], drag.slot);
}

function onDragEnd(ev: PointerEvent): void {
  if (!drag) return;
  if (drag.el.hasPointerCapture(ev.pointerId)) drag.el.releasePointerCapture(ev.pointerId);
  drag = null;
}

const ARROWS: Record<string, Point> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

function onHandleKey(ev: KeyboardEvent, slot: number, h: Handle): void {
  const dir = ARROWS[ev.key];
  if (!dir) return;
  ev.preventDefault();
  ev.stopPropagation();
  stopIntro();
  touched.value = true;
  const step = ev.shiftKey ? 12 : 3;
  shiftGate(h.gate, h.index, gates[h.gate], dir[0] * step, dir[1] * step, slot);
  if (loupeOn.value && slot === 0) moveLoupe(h.left + dir[0] * step, h.top + dir[1] * step);
}

function onRootKey(ev: KeyboardEvent): void {
  if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
  if (ev.key === 'l' || ev.key === 'L') {
    ev.preventDefault();
    toggleLoupe();
  } else if (ev.key === 'Escape' && loupeOn.value) {
    ev.preventDefault();
    ev.stopPropagation();
    setLoupe(false);
  } else if (loupeOn.value && ARROWS[ev.key]) {
    ev.preventDefault();
    const step = ev.shiftKey ? 24 : 8;
    moveLoupe(loupePos.x + ARROWS[ev.key][0] * step, loupePos.y + ARROWS[ev.key][1] * step);
  }
}

function selectGate(id: GateId): void {
  stopIntro();
  activeGate.value = id;
  publishStats();
  requestRender();
}

/** Breadcrumb click: select the gate and bring its plot into the main slot. */
function openGate(id: GateId): void {
  stopIntro();
  const panel = GATES[id].panel;
  if (view.value !== 'umap' && panel !== slots.value[0]) {
    if (view.value !== 'cascade') setView('cascade');
    cascadeFocus.value = panel as 'scatter' | 'lineage' | 'subset';
  }
  selectGate(id);
  void nextTick(requestRender);
}

function focusPanel(panel: PanelId): void {
  openGate(PANELS[panel].gates[0]);
  void nextTick(() => {
    render();
    void nextTick(() => {
      const firstVertex = rootEl.value?.querySelector<HTMLElement>(
        '[data-testid="cytometry-panel-0"] .fc-vertex',
      );
      (firstVertex ?? canvases[0])?.focus();
    });
  });
}

function setView(id: ViewId): void {
  stopIntro();
  view.value = id;
  activeGate.value = id === 'umap' ? 'umap' : id === 'subset' ? 'cd4' : 'lymph';
  cascadeFocus.value = 'scatter';
  loupePos.x = 0;
  if (loupeOn.value) setLoupe(true);
  emit('view-change', id);
  publishStats();
  void nextTick(requestRender);
}

function setTransform(id: TransformId): void {
  transform.value = id;
  emit('transform-change', id);
  publishStats();
  requestRender();
}

function evaluateAll(): void {
  evaluateGate('lymph');
  evaluateGate('umap');
}

function resetGates(): void {
  stopIntro();
  for (const id of Object.keys(GATES) as GateId[]) gates[id] = GATES[id].home.map((p): Point => [...p]);
  evaluateAll();
  publishStats();
  requestRender();
}

/* ---------- Replay ---------- */

let introFrame = 0;

function stopIntro(): void {
  if (!animating.value) return;
  cancelAnimationFrame(introFrame);
  animating.value = false;
}

/** Tighten each visible gate from its loose starting shape to the settled one. */
function replay(): void {
  resetGates();
  if (prefersReducedMotion()) return;
  const ids: GateId[] = view.value === 'umap' ? ['umap'] : view.value === 'subset' ? ['cd4', 'cd8'] : ['lymph', 'tcell', 'cd4', 'cd8'];
  const stagger = 320;
  const span = 1150;
  const began = performance.now();
  animating.value = true;
  const step = (now: number) => {
    let done = true;
    ids.forEach((id, k) => {
      const f = Math.min(1, Math.max(0, (now - began - 260 - k * stagger) / span));
      if (f < 1) done = false;
      const e = f < 0.5 ? 4 * f ** 3 : 1 - (-2 * f + 2) ** 3 / 2;
      const { home, loose } = GATES[id];
      gates[id] = home.map((p, i): Point => [
        loose[i][0] + (p[0] - loose[i][0]) * e,
        loose[i][1] + (p[1] - loose[i][1]) * e,
      ]);
    });
    evaluateGate(ids[0]);
    if (ids[1] === 'cd8') evaluateGate('cd8');
    publishStats();
    requestRender();
    if (done) animating.value = false;
    else introFrame = requestAnimationFrame(step);
  };
  introFrame = requestAnimationFrame(step);
}

/* ---------- Lifecycle ---------- */

let resizer: ResizeObserver | null = null;
let themeWatch: MutationObserver | null = null;
let sight: IntersectionObserver | null = null;

function refreshTheme(): void {
  if (!rootEl.value) return;
  dark = document.documentElement.classList.contains('dark');
  tokens = readTokens(rootEl.value);
  requestRender();
}

onMounted(() => {
  simulate();
  trainSom();
  for (const id of Object.keys(GATES) as GateId[]) gates[id] = GATES[id].home.map((p): Point => [...p]);
  evaluateAll();
  activeGate.value = view.value === 'umap' ? 'umap' : view.value === 'subset' ? 'cd4' : 'lymph';
  ready.value = true;
  refreshTheme();
  publishStats();
  resizer = new ResizeObserver(requestRender);
  for (const c of canvases) if (c) resizer.observe(c);
  themeWatch = new MutationObserver(refreshTheme);
  themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  void document.fonts?.ready.then(requestRender);
  if (props.autoplay && !prefersReducedMotion()) {
    sight = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        sight?.disconnect();
        replay();
      },
      { threshold: 0.35 },
    );
    sight.observe(rootEl.value!);
  }
});

onBeforeUnmount(() => {
  cancelAnimationFrame(frame);
  cancelAnimationFrame(introFrame);
  window.clearTimeout(speakTimer);
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', onWindowLoupeKey);
  }
  resizer?.disconnect();
  themeWatch?.disconnect();
  sight?.disconnect();
});

const panelContext = (slot: number, panel: PanelId): string => {
  if (panel === 'som') return 'share inside gate';
  if (panel === 'hist') return `${histChannel.value} on T cells`;
  if (panel === 'umap') return slot === 0 ? 'on Cells' : `${GATES[activeGate.value].name} highlighted`;
  if (view.value === 'umap') return 'gate highlighted';
  const parent = GATES[PANELS[panel].gates[0]].parent as GateId | null;
  return parent ? `on ${GATES[parent].name}` : 'on All events';
};

const count = (n: number) => n.toLocaleString('en-US');
const mfi = (n: number) => (Number.isFinite(n) ? Math.round(n).toLocaleString('en-US') : 'n/a');

defineExpose({ resetGates, replay, setView, setTransform, toggleLoupe, getStats: () => stats.value });
</script>

<template>
  <section
    ref="rootEl"
    class="fc-plate"
    data-testid="hero-cytometry-plate"
    :data-view="view"
    :data-transform="transform"
    :data-ready="ready"
    :data-animating="animating"
    aria-label="Interactive cytometry plate with simulated PBMC events"
    @keydown="onRootKey"
  >
    <div class="fc-plate-bar">
      <div class="fc-segmented has-thumb" role="group" aria-label="Plot view" data-testid="cytometry-view-toggle">
        <span
          class="seg-thumb glide"
          aria-hidden="true"
          :style="{ '--seg-w': '33.3333%', '--seg-x': `${VIEWS.findIndex((v) => v.id === view) * 100}%` }"
        />
        <button
          v-for="v in VIEWS"
          :key="v.id"
          type="button"
          :aria-pressed="view === v.id"
          :data-testid="`cytometry-view-${v.id}`"
          @click="setView(v.id)"
        >
          {{ v.label }}
        </button>
      </div>
      <div
        class="fc-segmented has-thumb"
        role="group"
        aria-label="Fluorescence display transform"
        data-testid="cytometry-transform-toggle"
      >
        <span
          class="seg-thumb glide"
          aria-hidden="true"
          :style="{ '--seg-w': '33.3333%', '--seg-x': `${TRANSFORMS.findIndex((t) => t.id === transform) * 100}%` }"
        />
        <button
          v-for="t in TRANSFORMS"
          :key="t.id"
          type="button"
          :aria-pressed="transform === t.id"
          :data-testid="`cytometry-transform-${t.id}`"
          @click="setTransform(t.id)"
        >
          {{ t.label }}
        </button>
      </div>
    </div>

    <div class="fc-plate-grid">
      <figure
        v-for="(panel, slot) in slots"
        :key="slot"
        class="fc-plot"
        :class="slot === 0 ? 'is-main' : 'is-side'"
        :data-testid="`cytometry-panel-${slot}`"
        :data-panel="panel"
      >
        <figcaption>
          <b>{{ PANELS[panel].title }}</b>
          <span>{{ panelContext(slot, panel) }}</span>
          <div v-if="slot === 0" class="fc-plate-tools">
            <button
              type="button"
              class="fc-tool"
              :aria-pressed="loupeOn"
              data-testid="cytometry-loupe-toggle"
              title="2.5× loupe. Press L to toggle, arrow keys to move, Esc to close."
              @click="toggleLoupe"
            >
              Loupe <kbd>L</kbd>
            </button>
            <button type="button" class="fc-tool" aria-label="Reset gates" data-testid="cytometry-reset" @click="resetGates">
              Reset
            </button>
            <button type="button" class="fc-tool" data-testid="cytometry-replay" @click="replay">Replay ↻</button>
          </div>
          <button
            v-if="slot > 0 && view === 'cascade'"
            type="button"
            class="fc-plot-open"
            :aria-label="`Open ${PANELS[panel].title} in the main plot`"
            @click="focusPanel(panel)"
          >
            Open
          </button>
        </figcaption>
        <div class="fc-plot-stage">
          <canvas
            :ref="setCanvas(slot)"
            :tabindex="slot === 0 ? 0 : undefined"
            role="img"
            :aria-label="`${PANELS[panel].title}, ${panelContext(slot, panel)}`"
            @pointerdown="onCanvasDown($event, slot)"
            @pointermove="(e) => { onDragMove(e); if (slot === 0) onMainPointer(e); }"
            @pointerup="onDragEnd"
            @pointercancel="onDragEnd"
          />
          <button
            v-for="h in handles[slot].list"
            :key="h.key"
            type="button"
            class="fc-vertex"
            :class="{ 'is-active': h.gate === activeGate }"
            :style="{ transform: `translate(${h.left}px, ${h.top}px)` }"
            :tabindex="slot === 0 ? 0 : -1"
            :aria-label="`${h.label}. Arrow keys move it.`"
            :data-testid="`gate-vertex-${h.key}`"
            @pointerdown="onHandleDown($event, slot, h)"
            @pointermove="(e) => { onDragMove(e); if (slot === 0) onMainPointer(e); }"
            @pointerup="onDragEnd"
            @pointercancel="onDragEnd"
            @keydown="onHandleKey($event, slot, h)"
            @focus="selectGate(h.gate)"
          />
          <span v-if="slot === 0 && !touched" class="fc-plot-hint" aria-hidden="true">Drag any vertex</span>
          <canvas
            v-if="slot === 0 && loupeOn"
            :ref="setLoupeCanvas"
            class="fc-loupe"
            data-testid="cytometry-loupe"
            aria-hidden="true"
            :style="{ transform: `translate(${loupePos.x - LOUPE_RADIUS}px, ${loupePos.y - LOUPE_RADIUS}px)` }"
          />
        </div>
      </figure>
    </div>

    <dl class="fc-gate-stats" data-testid="gate-stats-readout">
      <div>
        <dt>Event count</dt>
        <dd data-testid="gate-stat-events">{{ stats ? count(stats.events) : '–' }}</dd>
      </div>
      <div class="is-lead">
        <dt>% Parent</dt>
        <dd data-testid="gate-stat-pct-parent">{{ stats ? `${stats.pctParent.toFixed(1)}%` : '–' }}</dd>
      </div>
      <div>
        <dt>% Total</dt>
        <dd data-testid="gate-stat-pct-total">{{ stats ? `${stats.pctTotal.toFixed(1)}%` : '–' }}</dd>
      </div>
      <div>
        <dt>{{ stats?.xChannel ?? 'X' }} MFI</dt>
        <dd data-testid="gate-stat-mfi-x">{{ stats ? mfi(stats.xMfi) : '–' }}</dd>
      </div>
      <div>
        <dt>{{ stats?.yChannel ?? 'Y' }} MFI</dt>
        <dd data-testid="gate-stat-mfi-y">{{ stats ? mfi(stats.yMfi) : '–' }}</dd>
      </div>
    </dl>

    <div class="fc-gate-tree" data-testid="gate-tree">
      <span class="fc-gate-root">{{ view === 'umap' ? 'Cells' : 'All events' }}</span>
      <button
        v-for="id in treeGates"
        :key="id"
        type="button"
        :class="{ 'is-sibling': id === 'cd8' }"
        :aria-pressed="activeGate === id"
        :data-testid="`gate-node-${id}`"
        @click="openGate(id)"
      >
        {{ GATES[id].name }} <b>{{ ready ? `${gateCounts[id].pct.toFixed(1)}%` : '–' }}</b>
      </button>
      <span class="fc-plate-note">Simulated<i>, 12,000 events</i></span>
    </div>
    <p class="fc-sr" role="status">{{ spoken }}</p>
  </section>
</template>

<style scoped>
.fc-plate {
  container-type: inline-size;
  min-width: 0;
  color: var(--text);
  background: var(--panel);
  border: 1px solid var(--edge);
  border-radius: 10px;
  font-family: var(--fc-sans);
  font-variant-numeric: tabular-nums;
}
.fc-plate-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  padding: 10px;
  border-bottom: 1px solid var(--line);
}
.fc-plate-tools {
  display: flex;
  gap: 1px;
  margin: 0 -6px 0 auto;
}
.fc-tool {
  min-height: 28px;
  padding: 0 7px;
  color: var(--text);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  border-radius: 6px;
}
.fc-tool:hover {
  color: var(--ink);
  background: var(--hover-bg);
}
.fc-tool[aria-pressed='true'] {
  color: var(--gate);
  background: color-mix(in srgb, var(--gate) 10%, transparent);
}
.fc-tool kbd {
  margin-left: 3px;
  padding: 1px 4px;
  color: var(--mute);
  font: 500 10.5px var(--fc-mono);
  border: 1px solid var(--edge);
  border-radius: 3px;
}
.fc-plate-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.72fr) minmax(0, 1fr);
  grid-template-rows: 1fr 1fr;
  gap: 1px;
  background: var(--line);
}
.fc-plot {
  display: flex;
  flex-direction: column;
  min-width: 0;
  margin: 0;
  background: var(--elev);
}
.fc-plot.is-main {
  grid-row: 1 / 3;
}
.fc-plot figcaption {
  display: flex;
  gap: 7px;
  align-items: center;
  height: 32px;
  margin: 0;
  padding: 0 10px;
  color: var(--mute);
  font-size: 11.5px;
  white-space: nowrap;
}
.fc-plot figcaption b {
  color: var(--ink);
  font-size: 12.5px;
  font-weight: 600;
}
.fc-plot figcaption span {
  overflow: hidden;
  text-overflow: ellipsis;
}
.fc-plot-open {
  margin-left: auto;
  padding: 3px 7px;
  color: var(--brand);
  font-size: 11.5px;
  font-weight: 500;
  border-radius: 4px;
}
.fc-plot-open:hover {
  background: var(--hover-bg);
}
.fc-plot-stage {
  position: relative;
  flex: 1;
  min-height: 0;
}
.fc-plot-stage > canvas:first-child {
  position: absolute;
  inset: 0;
  display: block;
  width: 100%;
  height: 100%;
}
.fc-plot-stage > canvas:focus-visible {
  outline-offset: -2px;
}
.is-main .fc-plot-stage {
  min-height: clamp(300px, 64cqw, 430px);
}
.fc-vertex {
  position: absolute;
  top: -14px;
  left: -14px;
  width: 28px;
  height: 28px;
  cursor: grab;
  touch-action: none;
  border-radius: 50%;
}
.fc-vertex::after {
  position: absolute;
  inset: 8.5px;
  content: '';
  background: var(--plot);
  border: 2px solid var(--gate);
  border-radius: 50%;
  transition: inset 0.12s ease-out;
}
.is-side .fc-vertex::after {
  inset: 10.5px;
  border-width: 1.5px;
}
.fc-vertex:hover::after,
.fc-vertex:active::after {
  inset: 7px;
}
.fc-vertex.is-active::after {
  background: color-mix(in srgb, var(--gate) 30%, var(--plot));
}
.fc-vertex:active {
  z-index: 2;
  cursor: grabbing;
}
.fc-vertex:focus-visible {
  z-index: 2;
  outline: 2px solid var(--brand);
  outline-offset: -3px;
}
.fc-plot-hint {
  position: absolute;
  top: 19px;
  right: 22px;
  color: var(--mute);
  font-size: 12px;
  pointer-events: none;
}
.fc-loupe {
  position: absolute;
  top: 0;
  left: 0;
  z-index: 3;
  width: 168px;
  height: 168px;
  pointer-events: none;
  border: 2px solid var(--ink);
  border-radius: 50%;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.3);
}
.fc-gate-stats {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  margin: 0;
  border-top: 1px solid var(--line);
}
.fc-gate-stats > div {
  min-width: 0;
  padding: 10px 12px;
}
.fc-gate-stats > div + div {
  border-left: 1px solid var(--line);
}
.fc-gate-stats dt {
  overflow: hidden;
  color: var(--mute);
  font-size: 11.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fc-gate-stats dd {
  margin: 1px 0 0;
  color: var(--ink);
  font: 600 17px/1.3 var(--fc-mono);
  letter-spacing: -0.02em;
}
.fc-gate-stats .is-lead dd {
  color: var(--gate);
}
.fc-gate-tree {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 2px;
  align-items: center;
  padding: 7px 10px;
  font-size: 12px;
  border-top: 1px solid var(--line);
}
.fc-gate-root {
  padding-right: 4px;
  color: var(--mute);
}
.fc-gate-tree button {
  position: relative;
  min-height: 28px;
  padding: 0 7px 0 17px;
  color: var(--text);
  border-radius: 5px;
}
.fc-gate-tree button::before {
  position: absolute;
  left: 5px;
  color: var(--mute);
  content: '›';
}
.fc-gate-tree button.is-sibling::before {
  content: '/';
}
.fc-gate-tree button b {
  font: 500 11.5px var(--fc-mono);
}
.fc-gate-tree button:hover {
  background: var(--hover-bg);
}
.fc-gate-tree button[aria-pressed='true'] {
  color: var(--gate);
  background: color-mix(in srgb, var(--gate) 9%, transparent);
}
.fc-plate-note {
  margin-left: auto;
  padding-left: 8px;
  color: var(--mute);
  font-size: 11.5px;
}
.fc-sr {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: 0;
  overflow: hidden;
  clip-path: inset(50%);
}
.fc-plate-note i {
  font-style: normal;
}
@container (min-width: 561px) and (max-width: 700px) {
  .fc-plate-note i {
    display: none;
  }
}
@container (max-width: 560px) {
  .fc-plate-bar .fc-segmented {
    width: 100%;
  }
  .fc-plate-bar .fc-segmented button {
    padding-inline: 2px;
    font-size: 12.5px;
    letter-spacing: -0.01em;
  }
  .fc-plot.is-main figcaption {
    height: 44px;
  }
  .fc-tool {
    min-height: 40px;
  }
  .fc-tool kbd,
  .is-main figcaption > span {
    display: none;
  }
  .fc-plate-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    grid-template-rows: auto auto;
  }
  .fc-plot.is-main {
    grid-row: auto;
    grid-column: 1 / 3;
  }
  .is-main .fc-plot-stage {
    min-height: 320px;
  }
  .is-side .fc-plot-stage {
    min-height: 168px;
  }
  .is-side figcaption span {
    display: none;
  }
  .fc-gate-stats {
    grid-template-columns: repeat(6, minmax(0, 1fr));
  }
  .fc-gate-stats > div {
    grid-column: span 2;
    padding: 8px 10px;
  }
  .fc-gate-stats > div:nth-child(n + 4) {
    grid-column: span 3;
    border-top: 1px solid var(--line);
  }
  .fc-gate-stats > div:nth-child(4) {
    border-left: 0;
  }
  .fc-gate-stats dd {
    font-size: 16px;
  }
  .fc-gate-tree button {
    min-height: 36px;
  }
  .fc-plate-note {
    width: 100%;
    margin: 0;
    padding: 2px 0;
  }
}
@media (prefers-reduced-motion: reduce) {
  .fc-vertex::after {
    transition: none;
  }
}
@media print {
  .fc-plate-bar,
  .fc-vertex,
  .fc-loupe {
    display: none;
  }
}
</style>
