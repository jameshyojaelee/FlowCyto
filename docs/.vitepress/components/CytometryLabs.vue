<!--
  CytometryLabs: three interactive exhibits behind one `mode` prop.

  mode="spectral"    Spectral autofluorescence residual reducer. Simulates events
                     on 48 virtual detectors and solves them live with OLS, WLS,
                     or NNLS, with or without an autofluorescence (AF) endmember.
    props  method ('ols' | 'wls' | 'nnls'), extractAf (boolean): optional starting values, watched
    emits  spectral-metrics (SpectralMetrics)

  mode="guardrails"  Transform, unmixing and PeacoQC guardrail preview. Draws what
                     the parent's sliders would do; it has no controls of its own.
    props  params (Partial<GuardrailParams>), merged over GUARDRAIL_DEFAULTS
    emits  guardrail-metrics (GuardrailMetrics), including a zone for each setting

  mode="curtain"     Dark/light Studio comparison slider.
    props  darkSrc, lightSrc (site paths; withBase is applied here), start (0..100)
    emits  open-lightbox (LightboxImage)

  All numbers in `spectral` and `guardrails` are computed from seeded simulated
  events. They illustrate behaviour and are not benchmark results.
  Needs custom.css and handbook.css. SSR-safe: canvas work starts in onMounted.
-->
<script lang="ts">
export type LabMode = 'spectral' | 'guardrails' | 'curtain';
export type UnmixMethod = 'ols' | 'wls' | 'nnls';
export type Zone = 'good' | 'warn' | 'bad';

export interface GuardrailParams {
  /** Arcsinh cofactor. */
  cofactor: number;
  /** Logicle linearisation width W, in decades. */
  logicleW: number;
  unmixingMethod: UnmixMethod;
  extractAf: boolean;
  /** MAD multiple beyond which a time bin is flagged. */
  qcMadCutoff: number;
  /** Share of events that must survive QC (0..1). */
  minGoodFraction: number;
  /** FMO events allowed above the positivity cutoff (0..1). */
  fmoAlpha: number;
}

export const GUARDRAIL_DEFAULTS: GuardrailParams = {
  cofactor: 150,
  logicleW: 0.5,
  unmixingMethod: 'ols',
  extractAf: true,
  qcMadCutoff: 6,
  minGoodFraction: 0.85,
  fmoAlpha: 0.01,
};

export interface SpectralMetrics {
  method: UnmixMethod;
  extractAf: boolean;
  /** Mean per-event RMS residual for the current setting. */
  rms: number;
  rmsWithoutAf: number;
  rmsWithAf: number;
  /** Percent reduction from adding the AF endmember. */
  reductionPct: number;
}

export interface GuardrailMetrics {
  /** pileupPct: events at the axis floor or exactly 0. negativeSpread: 10th to 90th percentile width of the
   *  FITC-negative population, as a share of the axis. */
  logicle: { pileupPct: number; negativeSpread: number };
  arcsinh: { pileupPct: number; negativeSpread: number };
  /** FITC intensity at the FMO cutoff. */
  fmoCutoff: number;
  /** Percent of truly FITC-positive events above the cutoff. */
  positiveRecoveredPct: number;
  rms: number;
  flaggedBins: number;
  totalBins: number;
  goodFraction: number;
  qcPass: boolean;
  /** Exit code `flowcyto qc` would return. */
  exitCode: 0 | 3;
  zones: Record<'cofactor' | 'logicleW' | 'unmixing' | 'qcMadCutoff' | 'minGoodFraction' | 'fmoAlpha', Zone>;
  notes: { zone: Zone; text: string }[];
}

export interface LightboxImage {
  src: string;
  alt: string;
  theme: 'dark' | 'light';
}
</script>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { withBase } from 'vitepress';
import {
  MONO,
  SANS,
  arcsinhScale,
  densityField,
  densityLut,
  drawTickLabel,
  fitCanvas,
  gaussianFrom,
  logicleScale,
  mulberry32,
  prefersReducedMotion,
  readTokens,
  sampleField,
  withAlpha,
  type DisplayScale,
  type PlateTokens,
} from './HeroCytometryPlate.vue';

const props = withDefaults(
  defineProps<{
    mode: LabMode;
    method?: UnmixMethod;
    extractAf?: boolean;
    params?: Partial<GuardrailParams>;
    darkSrc?: string;
    lightSrc?: string;
    start?: number;
  }>(),
  {
    method: 'ols',
    extractAf: false,
    params: () => ({}),
    darkSrc: '/media/screenshot-dark.png',
    lightSrc: '/media/screenshot-light.png',
    start: 50,
  },
);

const emit = defineEmits<{
  (e: 'spectral-metrics', value: SpectralMetrics): void;
  (e: 'guardrail-metrics', value: GuardrailMetrics): void;
  (e: 'open-lightbox', value: LightboxImage): void;
}>();

/* ---------- Simulated spectra and solvers ---------- */

const DETECTORS = 48;
const NM_LO = 400;
const NM_HI = 860;
const nmAt = (d: number) => NM_LO + ((d + 0.5) / DETECTORS) * (NM_HI - NM_LO);

const DYES = [
  { name: 'BV421', peak: 424, light: '#0369a1', dark: '#38bdf8' },
  { name: 'FITC', peak: 520, light: '#15803d', dark: '#4ade80' },
  { name: 'PE', peak: 577, light: '#b45309', dark: '#fbbf24' },
  { name: 'APC', peak: 661, light: '#7e22ce', dark: '#c084fc' },
  { name: 'AF', peak: 528, light: '#52525b', dark: '#a1a1aa' },
];
const AF = 4;
const METHODS: { id: UnmixMethod; label: string }[] = [
  { id: 'ols', label: 'OLS' },
  { id: 'wls', label: 'WLS' },
  { id: 'nnls', label: 'NNLS' },
];

const signature: Float64Array[] = DYES.map((dye, f) => {
  const col = new Float64Array(DETECTORS);
  for (let d = 0; d < DETECTORS; d++) {
    const nm = nmAt(d);
    const side = f === AF ? (nm < dye.peak ? 52 : 96) : nm < dye.peak ? 15 : 27;
    col[d] = Math.exp(-0.5 * ((nm - dye.peak) / side) ** 2);
    if (f !== AF) col[d] += 0.16 * Math.exp(-0.5 * ((nm - dye.peak - 58) / 34) ** 2);
  }
  return col;
});

const NOISE_FLOOR = 24;
const SHOT_GAIN = 0.9;

function measure(abundance: number[], g: () => number): Float64Array {
  const y = new Float64Array(DETECTORS);
  for (let d = 0; d < DETECTORS; d++) {
    let mu = 0;
    for (let f = 0; f < DYES.length; f++) mu += abundance[f] * signature[f][d];
    y[d] = mu + Math.sqrt(NOISE_FLOOR ** 2 + SHOT_GAIN * mu) * g();
  }
  return y;
}

/** Weighted normal equations for the chosen endmembers, solved with partial pivoting. */
function leastSquares(y: Float64Array, use: number[], weights: Float64Array | null): number[] {
  const n = use.length;
  const a = use.map((fi) => {
    const row = new Float64Array(n + 1);
    for (let d = 0; d < DETECTORS; d++) {
      const s = signature[fi][d] * (weights ? weights[d] : 1);
      for (let j = 0; j < n; j++) row[j] += s * signature[use[j]][d];
      row[n] += s * y[d];
    }
    return row;
  });
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
    [a[c], a[p]] = [a[p], a[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const k = a[r][c] / a[c][c];
      for (let j = c; j <= n; j++) a[r][j] -= k * a[c][j];
    }
  }
  const x = new Array<number>(DYES.length).fill(0);
  use.forEach((f, i) => (x[f] = a[i][n] / a[i][i]));
  return x;
}

function residuals(y: Float64Array, x: number[]): Float64Array {
  const r = new Float64Array(DETECTORS);
  for (let d = 0; d < DETECTORS; d++) {
    let mu = 0;
    for (let f = 0; f < DYES.length; f++) mu += x[f] * signature[f][d];
    r[d] = y[d] - mu;
  }
  return r;
}

const rmsOf = (r: Float64Array) => Math.sqrt(r.reduce((s, v) => s + v * v, 0) / r.length);

function unmix(y: Float64Array, method: UnmixMethod, withAf: boolean): number[] {
  const use = withAf ? [0, 1, 2, 3, AF] : [0, 1, 2, 3];
  const x = leastSquares(y, use, null);
  if (method === 'wls') {
    const fit = residuals(y, x);
    const w = new Float64Array(DETECTORS);
    for (let d = 0; d < DETECTORS; d++) w[d] = 1 / (NOISE_FLOOR ** 2 + SHOT_GAIN * Math.max(0, y[d] - fit[d]));
    return leastSquares(y, use, w);
  }
  if (method === 'nnls' && use.some((f) => x[f] < 0)) {
    /* At most five endmembers, so checking every active set is exact and cheap. */
    let best = new Array<number>(DYES.length).fill(0);
    let bestRms = rmsOf(y);
    for (let bits = 1; bits < 1 << use.length; bits++) {
      const sub = use.filter((_, i) => bits & (1 << i));
      const cand = leastSquares(y, sub, null);
      if (sub.some((f) => cand[f] < 0)) continue;
      const score = rmsOf(residuals(y, cand));
      if (score < bestRms) {
        bestRms = score;
        best = cand;
      }
    }
    return best;
  }
  return x;
}

/* ---------- Shared canvas plumbing ---------- */

const rootEl = ref<HTMLElement | null>(null);
const canvasA = ref<HTMLCanvasElement | null>(null);
const canvasB = ref<HTMLCanvasElement | null>(null);
const ready = ref(false);
let tokens: PlateTokens;
let dark = false;
let frame = 0;
let tween = 0;
let resizer: ResizeObserver | null = null;
let themeWatch: MutationObserver | null = null;

function requestRender(): void {
  if (!frame && ready.value) {
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (props.mode === 'spectral') drawSpectral();
      else if (props.mode === 'guardrails') {
        drawTransforms();
        drawQc();
      }
    });
  }
}

const dyeColor = (f: number) => (dark ? DYES[f].dark : DYES[f].light);
const fmt = (v: number) => Math.round(v).toLocaleString('en-US');

/* ---------- mode="spectral" ---------- */

const method = ref<UnmixMethod>(props.method);
const extractAf = ref(props.extractAf);
const afLevel = ref(1);
watch(() => props.method, (v) => (method.value = v));
watch(() => props.extractAf, (v) => (extractAf.value = v));

const TRUTH = [5200, 2100, 7400, 4300, 2600];
const truthNow = () => TRUTH.map((v, f) => (f === AF ? v * afLevel.value : v));
const spectral = shallowRef<SpectralMetrics | null>(null);
let shownEvent: Float64Array = new Float64Array(DETECTORS);
let shownFit: number[] = [0, 0, 0, 0, 0];

function spectralEvents(): Float64Array[] {
  const rand = mulberry32(78);
  const g = gaussianFrom(rand);
  const out = [measure(truthNow(), g)];
  for (let e = 0; e < 260; e++) {
    const ab = TRUTH.map((v, f) =>
      f === AF
        ? v * afLevel.value * Math.exp(0.35 * g())
        : rand() < 0.55
          ? v * Math.exp(0.4 * g())
          : 0,
    );
    out.push(measure(ab, g));
  }
  return out;
}

function solveSpectral(animate: boolean): void {
  const events = spectralEvents();
  const mean = (af: boolean) =>
    events.reduce((s, y) => s + rmsOf(residuals(y, unmix(y, method.value, af))), 0) / events.length;
  const off = mean(false);
  const on = mean(true);
  const next: SpectralMetrics = {
    method: method.value,
    extractAf: extractAf.value,
    rms: extractAf.value ? on : off,
    rmsWithoutAf: off,
    rmsWithAf: on,
    reductionPct: 100 * (1 - on / off),
  };
  spectral.value = next;
  emit('spectral-metrics', next);
  shownEvent = events[0];
  const target = unmix(shownEvent, method.value, extractAf.value);
  cancelAnimationFrame(tween);
  if (!animate || prefersReducedMotion()) {
    shownFit = target;
    requestRender();
    return;
  }
  const from = shownFit;
  const began = performance.now();
  const step = (now: number) => {
    const f = Math.min(1, (now - began) / 420);
    const e = 1 - (1 - f) ** 3;
    shownFit = target.map((v, i) => from[i] + (v - from[i]) * e);
    drawSpectral();
    if (f < 1) tween = requestAnimationFrame(step);
  };
  tween = requestAnimationFrame(step);
}

watch([method, extractAf], () => ready.value && solveSpectral(true));
watch(afLevel, () => ready.value && solveSpectral(false));

function drawSpectral(): void {
  const fit = fitCanvas(canvasA.value);
  if (!fit) return;
  const { ctx, w, h } = fit;
  const wide = w >= 600;
  const barsW = wide ? Math.min(290, w * 0.34) : w;
  const specW = wide ? w - barsW - 18 : w;
  const barsH = wide ? h : 176;
  const specH = wide ? h : h - barsH - 12;
  const left = 46;
  const top = 26;
  const resH = Math.round(specH * 0.2);
  const plot = { x: left, y: top, w: specW - left - 8, h: specH - top - resH - 62 };
  const res = { x: left, y: plot.y + plot.h + 24, w: plot.w, h: resH };
  const yMax = 11600;
  const X = (d: number) => plot.x + ((d + 0.5) / DETECTORS) * plot.w;
  const Y = (v: number) => plot.y + plot.h - (v / yMax) * plot.h;

  ctx.lineWidth = 1;
  ctx.strokeStyle = tokens.grid;
  ctx.fillStyle = tokens.mute;
  for (const v of [0, 2500, 5000, 7500, 10000]) {
    const y = Math.round(Y(v)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(plot.x, y);
    ctx.lineTo(plot.x + plot.w, y);
    ctx.stroke();
    drawTickLabel(ctx, { value: v, text: v ? `${v / 1000}k` : '0' }, plot.x - 7, y, 'right', 10);
  }

  /* One filled curve per endmember at its current estimate. */
  for (let f = 0; f < DYES.length; f++) {
    const amp = shownFit[f];
    if (Math.abs(amp) < 1) continue;
    ctx.beginPath();
    ctx.moveTo(X(0), Y(0));
    for (let d = 0; d < DETECTORS; d++) ctx.lineTo(X(d), Y(Math.max(0, amp * signature[f][d])));
    ctx.lineTo(X(DETECTORS - 1), Y(0));
    ctx.closePath();
    ctx.fillStyle = withAlpha(dyeColor(f), f === AF ? 0.24 : 0.14);
    ctx.fill();
    ctx.strokeStyle = dyeColor(f);
    ctx.lineWidth = 1.4;
    ctx.setLineDash(f === AF ? [5, 3] : []);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.font = `600 11px ${SANS}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  for (let f = 0; f < AF; f++) {
    ctx.fillStyle = dyeColor(f);
    const x = plot.x + ((DYES[f].peak - NM_LO) / (NM_HI - NM_LO)) * plot.w;
    ctx.fillText(DYES[f].name, Math.max(plot.x + 20, x), top - 10);
  }

  /* Sum of the fitted endmembers, then the measured event on top. */
  const r = residuals(shownEvent, shownFit);
  ctx.beginPath();
  for (let d = 0; d < DETECTORS; d++) {
    const y = Y(shownEvent[d] - r[d]);
    if (d) ctx.lineTo(X(d), y);
    else ctx.moveTo(X(d), y);
  }
  ctx.strokeStyle = tokens.ink;
  ctx.lineWidth = 1.8;
  ctx.stroke();
  for (let d = 0; d < DETECTORS; d++) {
    ctx.beginPath();
    ctx.arc(X(d), Y(shownEvent[d]), 2.6, 0, 2 * Math.PI);
    ctx.fillStyle = tokens.plot;
    ctx.fill();
    ctx.strokeStyle = tokens.brand;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  /* Key for the two event-level marks. */
  ctx.font = `500 11px ${SANS}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  const kx = plot.x + plot.w - 104;
  ctx.beginPath();
  ctx.arc(kx, plot.y + 10, 2.6, 0, 2 * Math.PI);
  ctx.strokeStyle = tokens.brand;
  ctx.stroke();
  ctx.fillStyle = tokens.text;
  ctx.fillText('Measured event', kx + 11, plot.y + 10.5);
  ctx.beginPath();
  ctx.moveTo(kx - 6, plot.y + 27);
  ctx.lineTo(kx + 6, plot.y + 27);
  ctx.strokeStyle = tokens.ink;
  ctx.lineWidth = 1.8;
  ctx.stroke();
  ctx.fillText('Unmixed fit', kx + 11, plot.y + 27.5);

  /* Residual strip on its own fixed scale so the drop is visible. */
  const rMax = 2300;
  const zero = res.y + res.h * 0.5;
  ctx.fillStyle = tokens.text;
  ctx.font = `500 11px ${SANS}`;
  ctx.fillText('Residual per detector', res.x, res.y - 9);
  ctx.strokeStyle = withAlpha(tokens.mute, 0.5);
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(res.x, Math.round(zero) + 0.5);
  ctx.lineTo(res.x + res.w, Math.round(zero) + 0.5);
  ctx.stroke();
  ctx.fillStyle = tokens.mute;
  for (const v of [-2000, 0, 2000]) {
    drawTickLabel(ctx, { value: v, text: v ? `${v < 0 ? '\u2212' : '+'}2k` : '0' }, res.x - 7, zero - (v / rMax) * res.h * 0.5, 'right', 10);
  }
  const bw = Math.max(2, (plot.w / DETECTORS) * 0.62);
  ctx.fillStyle = tokens.gate;
  for (let d = 0; d < DETECTORS; d++) {
    const len = Math.max(-1, Math.min(1, r[d] / rMax)) * res.h * 0.5;
    ctx.fillRect(X(d) - bw / 2, Math.min(zero, zero - len), bw, Math.max(0.75, Math.abs(len)));
  }
  ctx.fillStyle = tokens.mute;
  for (const nm of [450, 550, 650, 750, 850]) {
    const x = plot.x + ((nm - NM_LO) / (NM_HI - NM_LO)) * plot.w;
    drawTickLabel(ctx, { value: nm, text: String(nm) }, Math.min(x, plot.x + plot.w - 10), res.y + res.h + 11, 'center', 10);
  }
  ctx.fillStyle = tokens.text;
  ctx.font = `500 11px ${SANS}`;
  ctx.textAlign = 'center';
  ctx.fillText('Emission (nm)', plot.x + plot.w / 2, res.y + res.h + 28);

  /* Recovered abundance against the simulated truth. */
  const bx = wide ? specW + 18 : 0;
  const by = wide ? 0 : specH + 12;
  const truth = truthNow();
  const rowH = (barsH - 42) / DYES.length;
  const barX = bx + 54;
  const barW = barsW - 54 - 60;
  ctx.textAlign = 'left';
  ctx.fillStyle = tokens.ink;
  ctx.font = `600 12px ${SANS}`;
  ctx.fillText('Recovered abundance', bx + 2, by + 12);
  const keyX = bx + barsW - 74;
  ctx.fillStyle = tokens.ink;
  ctx.fillRect(keyX, by + 5, 2, 13);
  ctx.fillStyle = tokens.mute;
  ctx.font = `400 11px ${SANS}`;
  ctx.fillText('True value', keyX + 8, by + 12);
  for (let f = 0; f < DYES.length; f++) {
    const y = by + 34 + f * rowH + rowH / 2;
    const th = Math.min(16, rowH * 0.5);
    const off = f === AF && shownFit[f] === 0;
    ctx.fillStyle = tokens.grid;
    ctx.fillRect(barX, y - th / 2, barW, th);
    const len = Math.min(1, Math.max(0, shownFit[f] / 9000)) * barW;
    ctx.fillStyle = dyeColor(f);
    ctx.fillRect(barX, y - th / 2, len, th);
    const tx = barX + Math.min(1, truth[f] / 9000) * barW;
    ctx.fillStyle = tokens.ink;
    ctx.fillRect(tx - 1, y - th / 2 - 4, 2, th + 8);
    ctx.textAlign = 'left';
    ctx.font = `600 11.5px ${SANS}`;
    ctx.fillStyle = tokens.text;
    ctx.fillText(DYES[f].name, bx + 2, y + 0.5);
    ctx.textAlign = 'right';
    ctx.font = `500 11px ${MONO}`;
    ctx.fillStyle = off ? tokens.mute : tokens.ink;
    ctx.fillText(off ? 'not fit' : fmt(shownFit[f]), bx + barsW - 2, y + 0.5);
  }
}

/* ---------- mode="guardrails" ---------- */

const settings = computed<GuardrailParams>(() => ({ ...GUARDRAIL_DEFAULTS, ...props.params }));
const guard = shallowRef<GuardrailMetrics | null>(null);
const lut = densityLut();

const N_CELLS = 2600;
const N_FMO = 900;
let cellSpectra: Float64Array[] = [];
let isPositive: boolean[] = [];
let fmoSpectra: Float64Array[] = [];
interface Unmixed {
  pe: Float32Array;
  fitc: Float32Array;
  fmo: Float32Array;
  rms: number;
}
const unmixCache = new Map<string, Unmixed>();

const BINS = 80;
const MEDIAN_RATE = 1200;
let rates: number[] = [];

function simulateGuardrails(): void {
  const rand = mulberry32(190);
  const g = gaussianFrom(rand);
  const cell = (fitcAllowed: boolean) => {
    const pe = rand() < 0.45 ? 9000 * Math.exp(0.38 * g()) : 0;
    const pos = fitcAllowed && rand() < 0.4;
    const fitc = pos ? 1500 * Math.exp(0.5 * g()) : 0;
    const ab = [rand() < 0.5 ? 4200 : 0, fitc, pe, rand() < 0.3 ? 3000 : 0, 520 * Math.exp(0.55 * g())];
    return { y: measure(ab, g), pos };
  };
  const cells = Array.from({ length: N_CELLS }, () => cell(true));
  cellSpectra = cells.map((c) => c.y);
  isPositive = cells.map((c) => c.pos);
  fmoSpectra = Array.from({ length: N_FMO }, () => cell(false).y);
  rates = Array.from({ length: BINS }, (_, i) => {
    const base = MEDIAN_RATE * Math.exp(0.024 * g());
    if (i >= 22 && i <= 24) return base * 1.55;
    if (i >= 47 && i <= 51) return base * 0.42;
    if (i === 65 || i === 66) return base * 1.1;
    return base;
  });
}

function unmixedCells(m: UnmixMethod, af: boolean): Unmixed {
  const key = `${m}${af}`;
  const hit = unmixCache.get(key);
  if (hit) return hit;
  let rms = 0;
  const pe = new Float32Array(N_CELLS);
  const fitc = new Float32Array(N_CELLS);
  cellSpectra.forEach((y, i) => {
    const x = unmix(y, m, af);
    pe[i] = x[2];
    fitc[i] = x[1];
    if (i < 400) rms += rmsOf(residuals(y, x)) / 400;
  });
  const out = { pe, fitc, fmo: Float32Array.from(fmoSpectra, (y) => unmix(y, m, af)[1]), rms };
  unmixCache.set(key, out);
  return out;
}

const medianOf = (v: number[]) => {
  const s = [...v].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Same robust statistic as the engine's flow-rate check: |log rate - median| over a floored MAD. */
function qcState() {
  const logs = rates.map(Math.log);
  const med = medianOf(logs);
  const scale = Math.max(1.4826 * medianOf(logs.map((v) => Math.abs(v - med))), 0.02);
  const cut = settings.value.qcMadCutoff;
  const flags = logs.map((v) => (Math.abs(v - med) / scale > cut ? Math.sign(v - med) : 0));
  const total = rates.reduce((a, b) => a + b, 0);
  const good = rates.reduce((a, b, i) => a + (flags[i] ? 0 : b), 0);
  return { med: Math.exp(med), lo: Math.exp(med - cut * scale), hi: Math.exp(med + cut * scale), flags, goodFraction: good / total };
}

function displayHealth(scale: DisplayScale, data: Unmixed) {
  let pile = 0;
  const neg: number[] = [];
  for (let i = 0; i < N_CELLS; i++) {
    const x = scale.fwd(data.pe[i]);
    const y = scale.fwd(data.fitc[i]);
    if (x <= 0.004 || y <= 0.004 || data.pe[i] === 0 || data.fitc[i] === 0) pile++;
    if (!isPositive[i]) neg.push(Math.max(0, y));
  }
  neg.sort((a, b) => a - b);
  const q = (f: number) => neg[Math.floor(f * (neg.length - 1))];
  return { pileupPct: (100 * pile) / N_CELLS, negativeSpread: q(0.9) - q(0.1) };
}

function computeGuardrails(): void {
  const p = settings.value;
  const data = unmixedCells(p.unmixingMethod, p.extractAf);
  const logicle = displayHealth(logicleScale(p.logicleW), data);
  const arcsinh = displayHealth(arcsinhScale(p.cofactor), data);
  const fmo = Float32Array.from(data.fmo).sort();
  const alpha = Math.min(0.5, Math.max(0, p.fmoAlpha));
  const fmoCutoff = fmo[Math.min(fmo.length - 1, Math.floor((1 - alpha) * fmo.length))];
  let positives = 0;
  let found = 0;
  for (let i = 0; i < N_CELLS; i++) {
    if (!isPositive[i]) continue;
    positives++;
    if (data.fitc[i] > fmoCutoff) found++;
  }
  const qc = qcState();
  const flaggedBins = qc.flags.filter(Boolean).length;
  const qcPass = qc.goodFraction >= p.minGoodFraction;

  const notes: GuardrailMetrics['notes'] = [];
  const note = (zone: Zone, text: string): Zone => {
    if (zone !== 'good') notes.push({ zone, text });
    return zone;
  };
  const zones: GuardrailMetrics['zones'] = {
    logicleW:
      p.logicleW < 0.15
        ? note('bad', 'Logicle W is too narrow: events below zero stack on the axis.')
        : p.logicleW < 0.3
          ? note('warn', 'Logicle W is narrow: part of the negative population is cut off.')
          : p.logicleW > 1.3
            ? note('warn', 'Logicle W is wide: dim positives merge into the negatives.')
            : 'good',
    cofactor:
      p.cofactor < 30
        ? note('bad', 'Arcsinh cofactor is too small for fluorescence: one negative population spreads and can look like two.')
        : p.cofactor < 80
          ? note('warn', 'Arcsinh cofactor is low: background noise is stretched.')
          : p.cofactor > 600
            ? note('warn', 'Arcsinh cofactor is high: dim signal is compressed toward zero.')
            : 'good',
    unmixing: !p.extractAf
      ? note('bad', 'Autofluorescence is not extracted, so it is counted as FITC.')
      : p.unmixingMethod === 'nnls'
        ? note('warn', 'NNLS sets negative values to 0. Use OLS when gating negative populations.')
        : 'good',
    qcMadCutoff:
      p.qcMadCutoff < 3
        ? note('bad', 'The MAD cutoff is so low that it flags stable acquisition.')
        : p.qcMadCutoff < 4.5
          ? note('warn', 'The MAD cutoff is strict: brief, mild rate changes are flagged.')
          : p.qcMadCutoff > 14
            ? note('bad', 'The MAD cutoff is too high and misses a real burst.')
            : p.qcMadCutoff > 9
              ? note('warn', 'The MAD cutoff is loose: moderate instability can pass.')
              : 'good',
    minGoodFraction:
      p.minGoodFraction < 0.6
        ? note('bad', 'The minimum good fraction would accept a badly disrupted tube.')
        : p.minGoodFraction < 0.75 || p.minGoodFraction > 0.95
          ? note('warn', p.minGoodFraction > 0.95 ? 'The minimum good fraction rejects tubes with one short clog.' : 'The minimum good fraction is permissive.')
          : 'good',
    fmoAlpha:
      p.fmoAlpha > 0.05
        ? note('bad', 'FMO leakage above 5% will report background as positive.')
        : p.fmoAlpha > 0.01
          ? note('warn', 'FMO leakage is above the default 1% limit.')
          : 'good',
  };
  const next: GuardrailMetrics = {
    logicle,
    arcsinh,
    fmoCutoff,
    positiveRecoveredPct: (100 * found) / positives,
    rms: data.rms,
    flaggedBins,
    totalBins: BINS,
    goodFraction: qc.goodFraction,
    qcPass,
    exitCode: qcPass ? 0 : 3,
    zones,
    notes,
  };
  guard.value = next;
  emit('guardrail-metrics', next);
  requestRender();
}

watch(settings, () => ready.value && props.mode === 'guardrails' && computeGuardrails(), { deep: true });

function drawTransforms(): void {
  const fit = fitCanvas(canvasA.value);
  const m = guard.value;
  if (!fit || !m) return;
  const { ctx, w, h, dpr } = fit;
  const p = settings.value;
  const data = unmixedCells(p.unmixingMethod, p.extractAf);
  const rows = Uint32Array.from({ length: N_CELLS }, (_, i) => i);
  const gap = 12;
  const left = 42;
  const half = (w - left - gap - 4) / 2;
  const margin = 36;
  const panels: [string, DisplayScale][] = [
    [`Logicle  W ${p.logicleW.toFixed(2)}`, logicleScale(p.logicleW)],
    [`Arcsinh  /${Math.round(p.cofactor)}`, arcsinhScale(p.cofactor)],
  ];
  panels.forEach(([title, scale], k) => {
    const plot = { x: left + k * (half + gap), y: 24 + margin, w: half, h: h - 24 - margin - 38 };
    const clampUnit = (v: number) => Math.min(0.996, Math.max(0.004, v));
    const xs = data.pe.map((v) => clampUnit(scale.fwd(v)));
    const ys = data.fitc.map((v) => clampUnit(scale.fwd(v)));
    ctx.fillStyle = tokens.ink;
    ctx.font = `600 12px ${SANS}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(title, plot.x, 11);

    /* PE marginal: split, clipped, or squeezed negatives show up here first. */
    const bins = 76;
    const hist = new Float32Array(bins);
    for (const v of xs) hist[Math.min(bins - 1, Math.floor(v * bins))]++;
    const peak = Math.max(...hist);
    ctx.beginPath();
    ctx.moveTo(plot.x, 24 + margin - 5);
    hist.forEach((v, i) => {
      const y = 24 + margin - 5 - (v / peak) * (margin - 8);
      ctx.lineTo(plot.x + (i / bins) * plot.w, y);
      ctx.lineTo(plot.x + ((i + 1) / bins) * plot.w, y);
    });
    ctx.lineTo(plot.x + plot.w, 24 + margin - 5);
    ctx.fillStyle = withAlpha(tokens.brand, 0.26);
    ctx.fill();
    ctx.strokeStyle = tokens.brand;
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.fillStyle = tokens.plot;
    ctx.fillRect(plot.x, plot.y, plot.w, plot.h);
    let lastX = -99;
    for (const t of scale.ticks) {
      const at = scale.fwd(t.value);
      if (at < 0.01 || at > 0.99) continue;
      const x = Math.round(plot.x + at * plot.w) + 0.5;
      const y = Math.round(plot.y + (1 - at) * plot.h) + 0.5;
      ctx.strokeStyle = tokens.grid;
      ctx.beginPath();
      ctx.moveTo(x, plot.y);
      ctx.lineTo(x, plot.y + plot.h);
      ctx.moveTo(plot.x, y);
      ctx.lineTo(plot.x + plot.w, y);
      ctx.stroke();
      if (x - lastX < 24) continue;
      lastX = x;
      ctx.fillStyle = tokens.mute;
      drawTickLabel(ctx, t, x, plot.y + plot.h + 10, 'center', 9.5);
      if (k === 0) drawTickLabel(ctx, t, plot.x - 6, y, 'right', 9.5);
    }
    const field = densityField(xs, ys, rows, 72);
    const level = (i: number) => Math.round(255 * Math.pow(sampleField(field, xs[i], ys[i]), 0.6));
    const order = Array.from(rows, (i) => [level(i), i]).sort((a, b) => a[0] - b[0]);
    const s = 1.9;
    const snap = (v: number) => Math.round(v * dpr) / dpr;
    for (const [c, i] of order) {
      ctx.fillStyle = `rgb(${lut[c * 3]},${lut[c * 3 + 1]},${lut[c * 3 + 2]})`;
      ctx.fillRect(snap(plot.x + xs[i] * plot.w - s / 2), snap(plot.y + (1 - ys[i]) * plot.h - s / 2), s, s);
    }
    const cut = plot.y + (1 - clampUnit(scale.fwd(m.fmoCutoff))) * plot.h;
    ctx.strokeStyle = tokens.gate;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(plot.x, cut);
    ctx.lineTo(plot.x + plot.w, cut);
    ctx.stroke();
    ctx.strokeStyle = tokens.line;
    ctx.lineWidth = 1;
    ctx.strokeRect(plot.x + 0.5, plot.y + 0.5, plot.w - 1, plot.h - 1);
    const tag = `FMO ${(p.fmoAlpha * 100).toFixed(p.fmoAlpha < 0.01 ? 1 : 0)}%`;
    ctx.font = `600 10px ${SANS}`;
    const tw = ctx.measureText(tag).width + 10;
    const ty = Math.max(plot.y + 2, cut - 19);
    ctx.fillStyle = tokens.gate;
    ctx.beginPath();
    ctx.roundRect(plot.x + plot.w - tw - 4, ty, tw, 16, 3);
    ctx.fill();
    ctx.fillStyle = dark ? '#0c0c0e' : '#ffffff';
    ctx.textAlign = 'center';
    ctx.fillText(tag, plot.x + plot.w - tw / 2 - 4, ty + 8.5);
    ctx.fillStyle = tokens.text;
    ctx.font = `500 11px ${SANS}`;
    ctx.fillText('PE', plot.x + plot.w / 2, plot.y + plot.h + 28);
    if (k === 0) {
      ctx.save();
      ctx.translate(8, plot.y + plot.h / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.fillText('FITC', 0, 0);
      ctx.restore();
    }
  });
}

function drawQc(): void {
  const fit = fitCanvas(canvasB.value);
  if (!fit) return;
  const { ctx, w, h } = fit;
  const qc = qcState();
  const plot = { x: 42, y: 24, w: w - 42 - 4, h: h - 24 - 38 };
  const top = 2200;
  const bw = plot.w / BINS;
  const X = (i: number) => plot.x + i * bw;
  const Y = (v: number) => plot.y + plot.h - (Math.min(top, v) / top) * plot.h;
  ctx.fillStyle = tokens.ink;
  ctx.font = `600 12px ${SANS}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText('Flow rate over time', plot.x, 11);
  ctx.fillStyle = tokens.plot;
  ctx.fillRect(plot.x, plot.y, plot.w, plot.h);
  for (const v of [0, 500, 1000, 1500, 2000]) {
    const y = Math.round(Y(v)) + 0.5;
    ctx.strokeStyle = tokens.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(plot.x, y);
    ctx.lineTo(plot.x + plot.w, y);
    ctx.stroke();
    ctx.fillStyle = tokens.mute;
    drawTickLabel(ctx, { value: v, text: v ? `${v / 1000}k` : '0' }, plot.x - 6, y, 'right', 9.5);
  }
  /* Accepted band. */
  const bandTop = Y(qc.hi);
  const bandBottom = Y(qc.lo);
  ctx.fillStyle = withAlpha(tokens.success, 0.09);
  ctx.fillRect(plot.x, bandTop, plot.w, bandBottom - bandTop);
  ctx.strokeStyle = withAlpha(tokens.success, 0.7);
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  for (const y of [bandTop, bandBottom]) {
    ctx.moveTo(plot.x, y);
    ctx.lineTo(plot.x + plot.w, y);
  }
  ctx.stroke();
  ctx.setLineDash([]);

  /* Flagged windows: amber for bursts, crimson for drops. */
  let i = 0;
  while (i < BINS) {
    if (!qc.flags[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < BINS && qc.flags[j] === qc.flags[i]) j++;
    const color = qc.flags[i] > 0 ? tokens.amber : tokens.gate;
    ctx.fillStyle = withAlpha(color, 0.2);
    ctx.fillRect(X(i), plot.y, (j - i) * bw, plot.h);
    if (j - i >= 3) {
      ctx.fillStyle = color;
      ctx.font = `600 11px ${SANS}`;
      ctx.textAlign = 'center';
      ctx.fillText(qc.flags[i] > 0 ? 'Burst' : 'Drop', (X(i) + X(j)) / 2, qc.flags[i] > 0 ? plot.y + 11 : plot.y + plot.h - 11);
    }
    i = j;
  }
  ctx.beginPath();
  rates.forEach((v, k) => {
    if (k) ctx.lineTo(X(k), Y(v));
    else ctx.moveTo(X(0), Y(v));
    ctx.lineTo(X(k + 1), Y(v));
  });
  ctx.strokeStyle = tokens.brand;
  ctx.lineWidth = 1.7;
  ctx.lineJoin = 'round';
  ctx.stroke();
  ctx.strokeStyle = tokens.line;
  ctx.lineWidth = 1;
  ctx.strokeRect(plot.x + 0.5, plot.y + 0.5, plot.w - 1, plot.h - 1);
  ctx.fillStyle = tokens.mute;
  for (const t of [0, 20, 40, 60, 80]) {
    drawTickLabel(ctx, { value: t, text: String(t) }, Math.min(X(t), plot.x + plot.w - 7), plot.y + plot.h + 10, 'center', 9.5);
  }
  ctx.fillStyle = tokens.text;
  ctx.font = `500 11px ${SANS}`;
  ctx.textAlign = 'center';
  ctx.fillText('Time bin', plot.x + plot.w / 2, plot.y + plot.h + 28);
  ctx.save();
  ctx.translate(8, plot.y + plot.h / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.fillText('Events / s', 0, 0);
  ctx.restore();
}

/* ---------- mode="curtain" ---------- */

const split = ref(Math.min(100, Math.max(0, props.start)));
const stageEl = ref<HTMLElement | null>(null);
let sliding = false;

function slideTo(ev: PointerEvent): void {
  const box = stageEl.value?.getBoundingClientRect();
  if (!box) return;
  split.value = Math.round(Math.min(100, Math.max(0, (100 * (ev.clientX - box.left)) / box.width)) * 10) / 10;
}
function onSlideStart(ev: PointerEvent): void {
  if (ev.button !== 0) return;
  sliding = true;
  (ev.currentTarget as HTMLElement).setPointerCapture(ev.pointerId);
  slideTo(ev);
}
function onSlideMove(ev: PointerEvent): void {
  if (sliding) slideTo(ev);
}
function onSlideEnd(): void {
  sliding = false;
}
const DARK_ALT = 'FlowCyto Studio in dark mode with the gate hierarchy and QC ribbon';
const LIGHT_ALT = 'FlowCyto Studio in light mode with gated scatter plots';
function openLightbox(theme: 'dark' | 'light'): void {
  emit('open-lightbox', {
    src: withBase(theme === 'dark' ? props.darkSrc : props.lightSrc),
    alt: theme === 'dark' ? DARK_ALT : LIGHT_ALT,
    theme,
  });
}

/* ---------- Lifecycle ---------- */

function refreshTheme(): void {
  if (!rootEl.value) return;
  dark = document.documentElement.classList.contains('dark');
  tokens = readTokens(rootEl.value);
  requestRender();
}

onMounted(() => {
  if (props.mode === 'curtain') return;
  ready.value = true;
  refreshTheme();
  if (props.mode === 'spectral') {
    solveSpectral(false);
  } else {
    simulateGuardrails();
    computeGuardrails();
  }
  resizer = new ResizeObserver(requestRender);
  for (const c of [canvasA.value, canvasB.value]) if (c) resizer.observe(c);
  themeWatch = new MutationObserver(refreshTheme);
  themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  void document.fonts?.ready.then(requestRender);
});

onBeforeUnmount(() => {
  cancelAnimationFrame(frame);
  cancelAnimationFrame(tween);
  resizer?.disconnect();
  themeWatch?.disconnect();
});
</script>

<template>
  <section
    v-if="mode === 'spectral'"
    ref="rootEl"
    class="fc-lab"
    data-testid="spectral-lab"
    :data-method="method"
    :data-extract-af="extractAf"
    aria-label="Spectral unmixing with and without an autofluorescence endmember"
  >
    <div class="fc-lab-bar">
      <div class="fc-segmented has-thumb" role="group" aria-label="Unmixing solver" data-testid="spectral-method-toggle">
        <span
          class="seg-thumb glide"
          aria-hidden="true"
          :style="{ '--seg-w': '33.3333%', '--seg-x': `${METHODS.findIndex((m) => m.id === method) * 100}%` }"
        />
        <button
          v-for="m in METHODS"
          :key="m.id"
          type="button"
          :aria-pressed="method === m.id"
          :data-testid="`spectral-method-${m.id}`"
          @click="method = m.id"
        >
          {{ m.label }}
        </button>
      </div>
      <button
        type="button"
        class="fc-switch"
        role="switch"
        :aria-checked="extractAf"
        data-testid="spectral-af-toggle"
        @click="extractAf = !extractAf"
      >
        <i aria-hidden="true" />Extract AF endmember
      </button>
      <label class="fc-lab-level">
        Cell AF level
        <input
          v-model.number="afLevel"
          class="fc-range"
          type="range"
          min="0"
          max="1.4"
          step="0.1"
          data-testid="spectral-af-level"
        />
      </label>
    </div>
    <canvas
      ref="canvasA"
      class="fc-lab-canvas is-spectral"
      role="img"
      aria-label="Measured spectrum, unmixed endmembers, residual per detector, and recovered abundance"
    />
    <dl class="fc-lab-stats" aria-live="polite">
      <div :class="extractAf ? 'is-low' : 'is-lead'">
        <dt>Mean RMS residual</dt>
        <dd data-testid="spectral-rms">{{ spectral ? fmt(spectral.rms) : '–' }}</dd>
      </div>
      <div>
        <dt>Without AF</dt>
        <dd data-testid="spectral-rms-without-af">{{ spectral ? fmt(spectral.rmsWithoutAf) : '–' }}</dd>
      </div>
      <div>
        <dt>With AF</dt>
        <dd data-testid="spectral-rms-with-af">{{ spectral ? fmt(spectral.rmsWithAf) : '–' }}</dd>
      </div>
      <div>
        <dt>Change with AF</dt>
        <dd data-testid="spectral-rms-change">
          {{ spectral ? `${spectral.reductionPct >= 0 ? '−' : '+'}${Math.abs(spectral.reductionPct).toFixed(0)}%` : '–' }}
        </dd>
      </div>
    </dl>
    <p class="fc-lab-note">Simulated: 261 events, 48 virtual detectors, solved in your browser.</p>
  </section>

  <section
    v-else-if="mode === 'guardrails'"
    ref="rootEl"
    class="fc-lab"
    data-testid="guardrail-lab"
    :data-qc-pass="guard?.qcPass"
    aria-label="Effect of transform, unmixing and QC settings"
  >
    <div class="fc-lab-pair">
      <canvas
        ref="canvasA"
        class="fc-lab-canvas"
        role="img"
        aria-label="PE against FITC under the chosen Logicle and Arcsinh settings, with the FMO cutoff"
        data-testid="guardrail-transform-canvas"
      />
      <canvas
        ref="canvasB"
        class="fc-lab-canvas"
        role="img"
        aria-label="Flow rate per time bin with flagged bursts and drops shaded"
        data-testid="guardrail-qc-canvas"
      />
    </div>
    <dl class="fc-lab-stats">
      <div>
        <dt>Events on the axis</dt>
        <dd data-testid="guardrail-pileup">{{ guard ? `${guard.logicle.pileupPct.toFixed(1)}%` : '–' }}</dd>
      </div>
      <div>
        <dt>FITC+ recovered</dt>
        <dd data-testid="guardrail-recovered">{{ guard ? `${guard.positiveRecoveredPct.toFixed(0)}%` : '–' }}</dd>
      </div>
      <div>
        <dt>Bins flagged</dt>
        <dd data-testid="guardrail-flagged">{{ guard ? `${guard.flaggedBins} / ${guard.totalBins}` : '–' }}</dd>
      </div>
      <div :class="guard && !guard.qcPass ? 'is-lead' : 'is-pass'">
        <dt>Good events</dt>
        <dd data-testid="guardrail-good">
          {{ guard ? `${(guard.goodFraction * 100).toFixed(1)}%` : '–' }}
          <small>{{ guard ? (guard.qcPass ? 'pass' : 'fail, exit 3') : '' }}</small>
        </dd>
      </div>
    </dl>
    <ul class="fc-lab-notes" data-testid="guardrail-notes" aria-live="polite">
      <li v-for="n in guard?.notes ?? []" :key="n.text" :data-zone="n.zone">{{ n.text }}</li>
      <li v-if="guard && !guard.notes.length" data-zone="good">All settings are in the recommended range.</li>
    </ul>
    <p class="fc-lab-note">Simulated events. Use this to see what each setting does, then check your own controls.</p>
  </section>

  <figure v-else class="fc-curtain" data-testid="studio-curtain">
    <div
      ref="stageEl"
      class="fc-compare-stage"
      :style="{ '--split': `${split}%` }"
      @pointerdown="onSlideStart"
      @pointermove="onSlideMove"
      @pointerup="onSlideEnd"
      @pointercancel="onSlideEnd"
    >
      <img :src="withBase(lightSrc)" :alt="LIGHT_ALT" width="1440" height="810" draggable="false" loading="lazy" decoding="async" />
      <img
        class="is-top"
        :src="withBase(darkSrc)"
        :alt="DARK_ALT"
        width="1440"
        height="810"
        draggable="false"
        loading="lazy"
        decoding="async"
      />
      <span class="fc-compare-tag is-left">Dark</span>
      <span class="fc-compare-tag is-right">Light</span>
      <span class="fc-compare-line" aria-hidden="true"><i>↔</i></span>
      <input
        v-model.number="split"
        class="fc-compare-range"
        type="range"
        min="0"
        max="100"
        step="1"
        aria-label="Share of the dark Studio view shown"
        :aria-valuetext="`${Math.round(split)}% dark, ${100 - Math.round(split)}% light`"
        data-testid="curtain-range"
      />
    </div>
    <figcaption>
      <span>Drag the divider, or focus it and use the arrow keys.</span>
      <button type="button" class="fc-link" data-testid="curtain-open-dark" @click="openLightbox('dark')">Dark, full size</button>
      <button type="button" class="fc-link" data-testid="curtain-open-light" @click="openLightbox('light')">Light, full size</button>
    </figcaption>
  </figure>
</template>

<style scoped>
.fc-lab {
  container-type: inline-size;
  min-width: 0;
  color: var(--text);
  background: var(--elev);
  border: 1px solid var(--edge);
  border-radius: 10px;
  font-family: var(--fc-sans);
  font-variant-numeric: tabular-nums;
}
.fc-lab-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 18px;
  align-items: center;
  padding: 10px;
  border-bottom: 1px solid var(--line);
}
.fc-lab-bar .fc-segmented {
  min-width: 210px;
}
.fc-lab-level {
  display: flex;
  gap: 10px;
  align-items: center;
  margin-left: auto;
  font-size: 12.5px;
  white-space: nowrap;
}
.fc-lab-level .fc-range {
  width: 120px;
}
.fc-lab-canvas {
  display: block;
  width: 100%;
  height: 300px;
}
.fc-lab-canvas.is-spectral {
  box-sizing: border-box;
  width: calc(100% - 28px);
  height: 400px;
  margin: 14px;
}
.fc-lab-pair {
  display: grid;
  grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr);
  gap: 22px;
  padding: 14px;
}
.fc-lab-stats {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  margin: 0;
  border-top: 1px solid var(--line);
}
.fc-lab-stats > div {
  min-width: 0;
  padding: 10px 14px;
}
.fc-lab-stats > div + div {
  border-left: 1px solid var(--line);
}
.fc-lab-stats dt {
  color: var(--mute);
  font-size: 11.5px;
}
.fc-lab-stats dd {
  margin: 1px 0 0;
  color: var(--ink);
  font: 600 17px/1.3 var(--fc-mono);
  letter-spacing: -0.02em;
}
.fc-lab-stats dd small {
  font: 500 11.5px var(--fc-sans);
  letter-spacing: 0;
}
.fc-lab-stats .is-lead dd {
  color: var(--gate);
}
.fc-lab-stats .is-low dd,
.fc-lab-stats .is-pass dd small {
  color: var(--success);
}
.fc-lab-notes {
  min-height: 44px;
  margin: 0;
  padding: 10px 14px;
  font-size: 13px;
  line-height: 1.5;
  list-style: none;
  border-top: 1px solid var(--line);
}
.fc-lab-notes li {
  position: relative;
  margin: 2px 0;
  padding-left: 16px;
}
.fc-lab-notes li::before {
  position: absolute;
  top: 0.5em;
  left: 0;
  width: 7px;
  height: 7px;
  content: '';
  background: var(--success);
  border-radius: 50%;
}
.fc-lab-notes li[data-zone='warn']::before {
  background: var(--amber);
  border-radius: 1px;
}
.fc-lab-notes li[data-zone='bad']::before {
  background: var(--gate);
  border-radius: 1px;
  transform: rotate(45deg);
}
.fc-lab-note {
  margin: 0;
  padding: 8px 14px;
  color: var(--mute);
  font-size: 11.5px;
  line-height: 1.5;
  border-top: 1px solid var(--line);
}
.fc-curtain {
  min-width: 0;
  margin: 0;
}
.fc-curtain figcaption {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 16px;
  align-items: center;
  margin-top: 10px;
  color: var(--mute);
  font-size: 13px;
}
.fc-curtain figcaption span {
  margin-right: auto;
}
@container (max-width: 640px) {
  .fc-lab-pair {
    grid-template-columns: minmax(0, 1fr);
  }
  .fc-lab-canvas {
    height: 270px;
  }
  .fc-lab-canvas.is-spectral {
    height: 560px;
  }
  .fc-lab-level {
    width: 100%;
    margin: 0;
  }
  .fc-lab-level .fc-range {
    flex: 1;
  }
  .fc-lab-stats {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .fc-lab-stats > div:nth-child(3) {
    border-left: 0;
  }
  .fc-lab-stats > div:nth-child(n + 3) {
    border-top: 1px solid var(--line);
  }
}
</style>
