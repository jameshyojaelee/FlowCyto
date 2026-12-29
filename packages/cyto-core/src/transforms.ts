import type { AxisTick, ChannelMeta, TransformSpec } from './types.js';

const LN10 = Math.LN10;
const INV_131072 = 1 / 131072;
const LUT_LIN_N = 512;
const LUT_M_SHIFT = 17; // 23 - 6 mantissa bits -> 64 bins per power-of-2 octave
const LUT_M_MASK = 0x1ffff;
const LUT_SCRATCH_F32 = new Float32Array(1);
const LUT_SCRATCH_U32 = new Uint32Array(LUT_SCRATCH_F32.buffer);

interface LogicleLut {
  xLin: number;
  invLinStep: number;
  linBits: number;
  linTable: Float64Array;
  posBaseSlot: number;
  posMaxBits: number;
  posMaxX: number;
  posTable: Float64Array;
}

function getLinearGain(spec: Extract<TransformSpec, { type: 'linear' }>): number {
  const rawGain = (spec as { gain?: number }).gain;
  return typeof rawGain === 'number' && Number.isFinite(rawGain) && rawGain > 0 ? rawGain : 1;
}

export interface LogicleParams {
  T: number;
  W: number;
  M: number;
  A: number;
}

export const DEFAULT_LOGICLE_PARAMS: LogicleParams = {
  T: 262144,
  W: 0.5,
  M: 4.5,
  A: 0,
};

/**
 * Exact Parks/Roederer/Moore (2006 / 2012) Logicle (Biexponential) Scale.
 *
 * Uses the cancellation-free expm1-centered formulation around x1 = (A + W)/(M + A),
 * with exact Newton/bracketed solver for parameter d and Halley cubic-convergence
 * forward solver achieving < 1e-12 roundtrip accuracy across negative, zero, and positive decades.
 */
export class LogicleScale {
  readonly T: number;
  readonly W: number;
  readonly M: number;
  readonly A: number;

  readonly w: number;
  readonly x2: number;
  readonly x1: number;
  readonly x0: number;
  readonly b: number;
  readonly d: number;
  readonly a: number;
  readonly c: number;
  readonly f: number;
  /** Centered positive exponential coefficient p = a * exp(b * x1) */
  private readonly p: number;
  /** Natural log of p for overflow-free high-M / extreme-x evaluation */
  private readonly lnP: number;
  /** Centered negative exponential coefficient q = c * exp(-d * x1) */
  private readonly q: number;
  /** Slope at zero S'(x1) = p*b + q*d */
  private readonly slopeAtZero: number;
  /** Lazily built piecewise cubic Hermite LUT for O(1) vectorized & scalar warm-started transforms */
  private lut: LogicleLut | null | undefined = undefined;

  constructor(params: Partial<LogicleParams> = {}) {
    const T = params.T ?? DEFAULT_LOGICLE_PARAMS.T;
    const W = params.W ?? DEFAULT_LOGICLE_PARAMS.W;
    const M = params.M ?? DEFAULT_LOGICLE_PARAMS.M;
    const A = params.A ?? DEFAULT_LOGICLE_PARAMS.A;

    if (!Number.isFinite(T) || !(T > 0)) {
      throw new Error(`Logicle T must be finite and > 0, got ${T}`);
    }
    if (!Number.isFinite(M) || !(M > 0)) {
      throw new Error(`Logicle M must be finite and > 0, got ${M}`);
    }
    if (!Number.isFinite(W) || W < 0) {
      throw new Error(`Logicle W must be finite and >= 0, got ${W}`);
    }
    if (!Number.isFinite(A)) {
      throw new Error(`Logicle A must be finite, got ${A}`);
    }
    if (2 * W > M) {
      throw new Error(`Logicle 2*W (${2 * W}) must be <= M (${M})`);
    }
    if (A < -W || A > M - 2 * W) {
      throw new Error(`Logicle A (${A}) must be in [-W, M - 2*W] = [${-W}, ${M - 2 * W}]`);
    }
    const bVal = (M + A) * LN10;
    if (!Number.isFinite(bVal) || bVal > 350) {
      throw new Error(
        `Logicle M + A (${M + A}) is too large and would overflow floating-point exponentials`,
      );
    }

    this.T = T;
    this.W = W;
    this.M = M;
    this.A = A;

    this.w = W / (M + A);
    this.x2 = A / (M + A);
    this.x1 = this.x2 + this.w;
    this.x0 = this.x2 + 2 * this.w;
    this.b = bVal;
    this.d = LogicleScale.solveD(this.b, this.w);

    // Cancellation-free centered coefficients supporting full ISAC range 0 <= W <= M/2 (including 2*W === M):
    // S(1) = p * expm1(b * (1 - x1)) - q * expm1(-d * (1 - x1)), with q = p * exp(w * (b + d)).
    const uTop = 1 - this.x1;
    const qOverP = Math.exp(this.w * (this.b + this.d));
    const topScale = Math.expm1(this.b * uTop) - qOverP * Math.expm1(-this.d * uTop);
    this.p = T / topScale;
    this.q = this.p * qOverP;
    this.a = this.p * Math.exp(-this.b * this.x1);
    this.c = this.q * Math.exp(this.d * this.x1);
    this.f = this.q - this.p;
    this.lnP = Math.log(this.p);
    this.slopeAtZero = this.p * this.b + this.q * this.d;

    if (
      !Number.isFinite(this.a) ||
      !Number.isFinite(this.c) ||
      !Number.isFinite(this.p) ||
      !Number.isFinite(this.lnP) ||
      !Number.isFinite(this.q) ||
      !Number.isFinite(this.slopeAtZero) ||
      !(this.slopeAtZero > 0)
    ) {
      throw new Error(
        `Logicle parameters (T=${T}, W=${W}, M=${M}, A=${A}) produced non-finite or degenerate scale coefficients`,
      );
    }
  }

  /**
   * Solve 2*(ln(d) - ln(b)) + w*(b + d) = 0 for d in (0, b]
   * in log-space u = ln(d) so tiny roots (d < 1e-15 at large W) stay exact.
   */
  private static solveD(b: number, w: number): number {
    if (w === 0) return b;
    const lnB = Math.log(b);
    // Analytic bracket in u = ln(d):
    // g(u) = 2*(u - ln(b)) + w*(b + exp(u))
    // g(ln(b) - w*b) = w*b*(exp(-w*b) - 1) < 0
    // g(ln(b) - 0.5*w*b) = w*b*exp(-0.5*w*b) > 0
    let uLo = lnB - w * b;
    let uHi = lnB - 0.5 * w * b;
    let u = uHi;

    for (let iter = 0; iter < 64; iter++) {
      const eu = Math.exp(u);
      const g = 2 * (u - lnB) + w * (b + eu);
      if (g < 0) {
        uLo = u;
      } else {
        uHi = u;
      }
      if (Math.abs(g) <= 1e-15 || uHi - uLo <= 1e-15 * (1 + Math.abs(u))) {
        return eu;
      }
      const dg = 2 + w * eu;
      const next = u - g / dg;
      if (next > uLo && next < uHi) {
        u = next;
      } else {
        u = 0.5 * (uLo + uHi);
      }
    }
    return Math.exp(u);
  }

  /**
   * Exact inverse transform: display scale y -> data value x.
   * Uses Moore & Parks (2012) / Gating-ML 2.0 §6.5 odd reflection around x1
   * with expm1 formulation to eliminate cancellation near zero.
   */
  inverse(y: number): number {
    if (!Number.isFinite(y)) return y;
    const u = y - this.x1;
    if (u === 0) return 0;
    const neg = u < 0;
    const au = neg ? -u : u;
    const bu = this.b * au;
    const posExp = bu < 0.5 ? this.p * Math.expm1(bu) : Math.exp(bu + this.lnP) - this.p;
    const mag = posExp - this.q * Math.expm1(-this.d * au);
    return neg ? -mag : mag;
  }

  /**
   * Exact forward transform via Halley's method with bracket safeguard (used for LUT construction,
   * extreme parameters, and out-of-range inputs). Exploits odd reflection S(x1 - u) = -S(x1 + u).
   */
  private exactScale(x: number, initialU?: number): number {
    if (!Number.isFinite(x)) return x;
    if (x === 0) return this.x1;

    const neg = x < 0;
    const ax = neg ? -x : x;
    const { p, lnP, q, b, d, slopeAtZero } = this;

    // Asymptotic exact regime: when exp(b*u) dominates p and q beyond Float64 precision,
    // p * exp(b*u) = ax has the closed-form solution u = (ln(ax) - ln(p)) / b to full 53-bit precision
    // without risking exp() overflow near Number.MAX_VALUE (~1.8e308).
    const asymU = (Math.log(ax) - lnP) / b;
    if (
      asymU > 0 &&
      b * asymU >= 45 &&
      p <= 1e-16 * ax &&
      q <= 1e-16 * ax
    ) {
      return neg ? this.x1 - asymU : this.x1 + asymU;
    }

    // Smooth initial guess for u = |y - x1| > 0
    let u: number;
    if (initialU !== undefined && Number.isFinite(initialU) && initialU > 0) {
      u = initialU;
    } else {
      const linearU = ax / slopeAtZero;
      if (linearU < 0.05) {
        u = linearU;
      } else {
        const ratio = ax / p;
        u = Number.isFinite(ratio) && ratio < 1e10 ? Math.log1p(ratio) / b : Math.max(0, asymU);
      }
    }
    const maxSafeU = (709.0 - lnP) / b;
    if (u > maxSafeU) u = maxSafeU;
    if (u < 0) u = 0;

    // Halley's iteration with strict monotonicity-preserving bracket safeguard on u > 0
    let lo = 0;
    let hi = Infinity;
    const tol = 1e-14;

    for (let iter = 0; iter < 64; iter++) {
      const bu = b * u;
      if (bu + lnP > 709.0) {
        hi = Math.min(hi, u);
        u = Number.isFinite(lo) ? 0.5 * (lo + hi) : Math.min(0.5 * u, (700.0 - lnP) / b);
        continue;
      }
      const du = -d * u;
      const peb = Math.exp(bu + lnP);
      const ed = Math.exp(du);
      const posExp = bu < 0.5 ? p * Math.expm1(bu) : peb - p;
      const negExp = -du < 0.5 ? q * Math.expm1(du) : q * (ed - 1);
      const fx = posExp - negExp - ax;

      if (fx < 0) {
        lo = Math.max(lo, u);
      } else if (fx > 0) {
        hi = Math.min(hi, u);
      } else {
        return neg ? this.x1 - u : this.x1 + u;
      }

      const f1 = peb * b + q * d * ed;
      const f2 = peb * b * b - q * d * d * ed;
      const denom = f1 - (0.5 * fx * f2) / f1;
      let step = denom !== 0 && Number.isFinite(denom) ? fx / denom : fx / f1;
      if (!Number.isFinite(step)) {
        step = fx / f1;
      }
      let nextU = u - step;

      // Check step convergence BEFORE bracket-rejection fallback so an already-converged root
      // (where nextU === u or |step| < 0.5 ulp(u)) is never discarded by bisecting against lo=0.
      if (nextU === u || Math.abs(step) <= 1e-15 * (1 + u)) {
        if (nextU >= lo && nextU <= hi) u = nextU;
        break;
      }

      if (!(nextU > lo && nextU < hi)) {
        if (Number.isFinite(lo) && Number.isFinite(hi)) {
          if (hi - lo <= 1e-15 * (1 + u)) {
            u = 0.5 * (lo + hi);
            break;
          }
          nextU = 0.5 * (lo + hi);
        } else {
          const newtonStep = fx / f1;
          if (Number.isFinite(newtonStep) && newtonStep !== 0) {
            nextU = u - Math.max(-2, Math.min(2, newtonStep));
          } else {
            nextU = fx > 0 ? 0.5 * u : u + 1 / b;
          }
        }
      }

      if (nextU > maxSafeU) nextU = maxSafeU;
      if (nextU < 0) nextU = 0;

      const relChange = Math.abs(nextU - u);
      u = nextU;
      const resTol = 1e-13 * (ax + this.T * 1e-15);
      if (
        relChange <= 1e-15 * (1 + u) ||
        (relChange <= tol * (1 + u) && Math.abs(fx) <= resTol)
      ) {
        break;
      }
    }

    return neg ? this.x1 - u : this.x1 + u;
  }

  /**
   * Lazily build direct-indexed piecewise cubic Hermite LUT on x >= 0 (odd-reflected for x < 0):
   * - Linear zone [0, +xLin]: 512 uniform segments
   * - Positive log zone [xLin, posMaxX): IEEE-754 Float32 exponent + top 6 mantissa bits (64 bins/octave)
   * Achieves < 1e-9 accuracy in y with zero transcendentals or binary search per lookup.
   */
  private getLut(): LogicleLut | null {
    if (this.lut !== undefined) return this.lut;

    const { p, q, b, d, x1, slopeAtZero } = this;
    const rawLin = Math.max(1e-12, slopeAtZero * Math.max(0.05, Math.min(0.25, this.w || 0.08)));
    const e0 = Math.ceil(Math.log2(rawLin));
    const posTarget = Math.max(this.T * 16, Math.pow(2, e0 + 4));
    const ePosMax = Math.min(110, Math.max(e0 + 4, Math.ceil(Math.log2(Math.min(1e30, posTarget)))));

    if (
      !Number.isFinite(e0) ||
      !Number.isFinite(ePosMax) ||
      e0 < -80 ||
      e0 > 60 ||
      ePosMax <= e0 ||
      ePosMax - e0 > 64
    ) {
      this.lut = null;
      return null;
    }

    const derivYPos = (y: number): number => {
      const u = y - x1;
      const sp = p * b * Math.exp(b * u) + q * d * Math.exp(-d * u);
      return sp > 0 && Number.isFinite(sp) ? 1 / sp : 0;
    };

    const xLin = Math.pow(2, e0);
    const linBits = (e0 + 127) << 23;
    const linStep = xLin / LUT_LIN_N;
    const invLinStep = 1 / linStep;

    // 1. Build linear zone cubic Hermite table on [0, xLin]
    const linTable = new Float64Array(LUT_LIN_N * 4);
    let prevY = x1;
    let prevDy = 1 / slopeAtZero;
    for (let k = 0; k < LUT_LIN_N; k++) {
      const xNext = k + 1 === LUT_LIN_N ? xLin : (k + 1) * linStep;
      const nextY = this.exactScale(xNext, prevY - x1);
      const nextDy = derivYPos(nextY);
      const m0 = linStep * prevDy;
      const m1 = linStep * nextDy;
      const dY = nextY - prevY;
      const off = k * 4;
      linTable[off] = prevY;
      linTable[off + 1] = m0;
      linTable[off + 2] = 3 * dY - 2 * m0 - m1;
      linTable[off + 3] = m0 + m1 - 2 * dY;
      prevY = nextY;
      prevDy = nextDy;
    }

    // 2. Build positive IEEE-754 octave table on [2^e0, 2^ePosMax)
    const posSegs = (ePosMax - e0) * 64;
    const posBaseSlot = (e0 + 127) << 6;
    const posMaxBits = (ePosMax + 127) << 23;
    const posMaxX = Math.pow(2, ePosMax);
    const posTable = new Float64Array(posSegs * 4);
    prevY = this.exactScale(xLin, prevY - x1);
    prevDy = derivYPos(prevY);
    for (let s = 0; s < posSegs; s++) {
      const oct = e0 + (s >>> 6);
      const mHi = s & 63;
      const step = Math.pow(2, oct - 6);
      const xNext = Math.pow(2, oct) + (mHi + 1) * step;
      const nextY = this.exactScale(xNext, prevY - x1);
      const nextDy = derivYPos(nextY);
      const m0 = step * prevDy;
      const m1 = step * nextDy;
      const dY = nextY - prevY;
      const off = s * 4;
      posTable[off] = prevY;
      posTable[off + 1] = m0;
      posTable[off + 2] = 3 * dY - 2 * m0 - m1;
      posTable[off + 3] = m0 + m1 - 2 * dY;
      prevY = nextY;
      prevDy = nextDy;
    }

    this.lut = {
      xLin,
      invLinStep,
      linBits,
      linTable,
      posBaseSlot,
      posMaxBits,
      posMaxX,
      posTable,
    };
    return this.lut;
  }

  /**
   * Exact forward transform: data value x -> display scale y in ~[0, 1].
   * Uses the precomputed cubic Hermite LUT + single Halley cubic polish step
   * with Moore & Parks (2012) odd reflection around x1 for x < 0.
   */
  scale(x: number): number {
    if (!Number.isFinite(x)) return x;
    if (x === 0) return this.x1;

    const neg = x < 0;
    const absX = neg ? -x : x;
    const lut = this.getLut();
    if (lut) {
      let y0 = Number.NaN;
      if (absX < lut.xLin) {
        const uIdx = absX * lut.invLinStep;
        let idx = uIdx | 0;
        if (idx >= LUT_LIN_N) idx = LUT_LIN_N - 1;
        else if (idx < 0) idx = 0;
        const t = uIdx - idx;
        const off = idx * 4;
        const tbl = lut.linTable;
        y0 = tbl[off] + t * (tbl[off + 1] + t * (tbl[off + 2] + t * tbl[off + 3]));
      } else if (absX < lut.posMaxX) {
        LUT_SCRATCH_F32[0] = absX;
        const bits = LUT_SCRATCH_U32[0];
        if (bits >= lut.linBits && bits < lut.posMaxBits) {
          const slot = (bits >>> LUT_M_SHIFT) - lut.posBaseSlot;
          const t = (bits & LUT_M_MASK) * INV_131072;
          const off = slot * 4;
          const tbl = lut.posTable;
          y0 = tbl[off] + t * (tbl[off + 1] + t * (tbl[off + 2] + t * tbl[off + 3]));
        }
      }

      if (Number.isFinite(y0)) {
        // One cubic-convergence Halley polish step on positive u = y0 - x1 >= 0
        const u = y0 - this.x1;
        const { p, q, b, d } = this;
        const bu = b * u;
        const du = -d * u;
        const eb = Math.exp(bu);
        const ed = Math.exp(du);
        const fx =
          p * (bu < 1e-4 ? Math.expm1(bu) : eb - 1) -
          q * (-du < 1e-4 ? Math.expm1(du) : ed - 1) -
          absX;
        const f1 = p * b * eb + q * d * ed;
        const f2 = p * b * b * eb - q * d * d * ed;
        const denom = f1 - (0.5 * fx * f2) / f1;
        const step = denom !== 0 && Number.isFinite(denom) ? fx / denom : fx / f1;
        if (Number.isFinite(step) && Math.abs(step) <= 1e-4) {
          const uPolished = u - step;
          return neg ? this.x1 - uPolished : this.x1 + uPolished;
        }
        return this.exactScale(x, u);
      }
    }

    return this.exactScale(x);
  }

  /**
   * High-throughput Float32Array column forward transform using direct-indexed cubic Hermite LUT
   * (zero transcendentals, < 1e-9 display accuracy — well below Float32 precision).
   */
  scaleColumn(src: Float32Array, dst: Float32Array): void {
    const n = src.length;
    const lut = this.getLut();
    if (!lut) {
      for (let i = 0; i < n; i++) dst[i] = this.scale(src[i]);
      return;
    }

    const u32 = new Uint32Array(src.buffer, src.byteOffset, n);
    const {
      invLinStep,
      linBits,
      linTable,
      posBaseSlot,
      posMaxBits,
      posTable,
    } = lut;
    const x1 = this.x1;
    const twoX1 = 2 * x1;

    for (let i = 0; i < n; i++) {
      const bits = u32[i];
      const absBits = bits & 0x7fffffff;
      const isNeg = (bits & 0x80000000) !== 0;
      if (absBits < linBits) {
        if (absBits === 0) {
          dst[i] = x1;
        } else {
          const v = src[i];
          const absV = v < 0 ? -v : v;
          const uIdx = absV * invLinStep;
          let idx = uIdx | 0;
          if (idx >= LUT_LIN_N) idx = LUT_LIN_N - 1;
          else if (idx < 0) idx = 0;
          const t = uIdx - idx;
          const off = idx * 4;
          const yPos =
            linTable[off] +
            t * (linTable[off + 1] + t * (linTable[off + 2] + t * linTable[off + 3]));
          dst[i] = isNeg ? twoX1 - yPos : yPos;
        }
      } else if (absBits < posMaxBits) {
        const slot = (absBits >>> LUT_M_SHIFT) - posBaseSlot;
        const t = (absBits & LUT_M_MASK) * INV_131072;
        const off = slot * 4;
        const yPos =
          posTable[off] +
          t * (posTable[off + 1] + t * (posTable[off + 2] + t * posTable[off + 3]));
        dst[i] = isNeg ? twoX1 - yPos : yPos;
      } else {
        dst[i] = this.exactScale(src[i]);
      }
    }
  }
}

const logicleCache = new Map<string, LogicleScale>();

export function getLogicleScale(params: Partial<LogicleParams> = {}): LogicleScale {
  const T = params.T ?? DEFAULT_LOGICLE_PARAMS.T;
  const W = params.W ?? DEFAULT_LOGICLE_PARAMS.W;
  const M = params.M ?? DEFAULT_LOGICLE_PARAMS.M;
  const A = params.A ?? DEFAULT_LOGICLE_PARAMS.A;
  const key = `${T}:${W}:${M}:${A}`;
  let cached = logicleCache.get(key);
  if (!cached) {
    cached = new LogicleScale({ T, W, M, A });
    if (logicleCache.size > 128) logicleCache.clear();
    logicleCache.set(key, cached);
  }
  return cached;
}

export interface HyperlogParams {
  T: number;
  W: number;
  M: number;
  A: number;
}

export const DEFAULT_HYPERLOG_PARAMS: HyperlogParams = {
  T: 262144,
  W: 0.5,
  M: 4.5,
  A: 0,
};

/**
 * Exact Bagwell (2005) / ISAC Gating-ML 2.0 §6.5 Hyperlog Scale.
 *
 * Uses the cancellation-free expm1-centered formulation around x1 = (A + W)/(M + A):
 *   EH(x1 + u) = p * expm1(b * u) + c * u   for u >= 0,
 *   EH(x1 - u) = -EH(x1 + u)                for u > 0 (odd reflection around x1),
 * where p = a * exp(b * x1), mathematically identical to the ISAC Java reference
 * implementation (Hyperlog.java) to full Float64 precision with Halley cubic-convergence root-finding.
 */
export class HyperlogScale {
  readonly T: number;
  readonly W: number;
  readonly M: number;
  readonly A: number;

  readonly w: number;
  readonly x2: number;
  readonly x1: number;
  readonly x0: number;
  readonly b: number;
  readonly a: number;
  readonly c: number;
  readonly f: number;
  /** Centered exponential coefficient p = a * exp(b * x1) */
  private readonly p: number;
  /** Natural log of p for overflow-free high-M / extreme-x evaluation */
  private readonly lnP: number;
  /** Value at x0 = x1 + w used for initial guess switching */
  private readonly inverseX0: number;

  constructor(params: Partial<HyperlogParams> = {}) {
    const T = params.T ?? DEFAULT_HYPERLOG_PARAMS.T;
    const W = params.W ?? DEFAULT_HYPERLOG_PARAMS.W;
    const M = params.M ?? DEFAULT_HYPERLOG_PARAMS.M;
    const A = params.A ?? DEFAULT_HYPERLOG_PARAMS.A;

    if (!Number.isFinite(T) || !(T > 0)) {
      throw new Error(`Hyperlog T must be finite and > 0, got ${T}`);
    }
    if (!Number.isFinite(M) || !(M > 0)) {
      throw new Error(`Hyperlog M must be finite and > 0, got ${M}`);
    }
    if (!Number.isFinite(W) || !(W > 0)) {
      throw new Error(`Hyperlog W must be finite and > 0, got ${W}`);
    }
    if (!Number.isFinite(A)) {
      throw new Error(`Hyperlog A must be finite, got ${A}`);
    }
    if (2 * W > M) {
      throw new Error(`Hyperlog 2*W (${2 * W}) must be <= M (${M})`);
    }
    if (A < -W || A > M - 2 * W) {
      throw new Error(`Hyperlog A (${A}) must be in [-W, M - 2*W] = [${-W}, ${M - 2 * W}]`);
    }
    const bVal = (M + A) * LN10;
    if (!Number.isFinite(bVal) || bVal > 350) {
      throw new Error(
        `Hyperlog M + A (${M + A}) is too large and would overflow floating-point exponentials`,
      );
    }

    this.T = T;
    this.W = W;
    this.M = M;
    this.A = A;

    this.w = W / (M + A);
    this.x2 = A / (M + A);
    this.x1 = this.x2 + this.w;
    this.x0 = this.x2 + 2 * this.w;
    this.b = bVal;

    // Cancellation-free centered coefficients: EH(1) = p * (expm1(b * (1 - x1)) + (exp(b * w) / w) * (1 - x1))
    const uTop = 1 - this.x1;
    const cOverP = Math.exp(this.b * this.w) / this.w;
    const topScale = Math.expm1(this.b * uTop) + cOverP * uTop;
    this.p = T / topScale;
    this.c = this.p * cOverP;
    this.a = this.p * Math.exp(-this.b * this.x1);
    this.f = this.p + this.c * this.x1;
    this.lnP = Math.log(this.p);
    this.inverseX0 = this.p * Math.expm1(this.b * this.w) + this.c * this.w;

    if (
      !Number.isFinite(this.a) ||
      !Number.isFinite(this.c) ||
      !Number.isFinite(this.f) ||
      !Number.isFinite(this.p) ||
      !Number.isFinite(this.lnP) ||
      !Number.isFinite(this.inverseX0) ||
      !(this.p * this.b + this.c > 0)
    ) {
      throw new Error(
        `Hyperlog parameters (T=${T}, W=${W}, M=${M}, A=${A}) produced non-finite or degenerate scale coefficients`,
      );
    }
  }

  /**
   * Exact inverse Hyperlog transform (EH): display scale y -> data value x.
   * Odd-symmetric around x1 = (A + W)/(M + A).
   */
  inverse(y: number): number {
    if (!Number.isFinite(y)) return y;
    const u = y - this.x1;
    if (u === 0) return 0;
    const neg = u < 0;
    const au = neg ? -u : u;
    const bu = this.b * au;
    const expTerm = bu < 0.5 ? this.p * Math.expm1(bu) : Math.exp(bu + this.lnP) - this.p;
    const mag = expTerm + this.c * au;
    return neg ? -mag : mag;
  }

  /**
   * Exact forward Hyperlog transform: data value x -> display scale y in ~[0, 1].
   * Uses Halley's method with bracket safeguard on odd-reflected u = |y - x1| >= 0.
   */
  scale(x: number): number {
    if (!Number.isFinite(x)) return x;
    if (x === 0) return this.x1;

    const neg = x < 0;
    const ax = neg ? -x : x;
    const { p, lnP, b, c, w, inverseX0 } = this;

    // Asymptotic exact regime: when p*exp(b*u) dominates p and c*u beyond Float64 precision,
    // u = (ln(ax) - ln(p)) / b is exact to full 53-bit precision all the way to +/-1e308.
    const asymU = (Math.log(ax) - lnP) / b;
    if (
      asymU > 0 &&
      b * asymU >= 45 &&
      p <= 1e-16 * ax &&
      c * asymU <= 1e-16 * ax
    ) {
      return neg ? this.x1 - asymU : this.x1 + asymU;
    }

    let u: number;
    if (ax < inverseX0 && inverseX0 > 0) {
      u = (ax * w) / inverseX0;
    } else {
      const ratio = ax / p;
      u = Number.isFinite(ratio) && ratio < 1e10 ? Math.log1p(ratio) / b : Math.max(0, asymU);
    }
    const maxSafeU = (709.0 - lnP) / b;
    if (u > maxSafeU) u = maxSafeU;
    if (u < 0) u = 0;

    let lo = 0;
    let hi = Infinity;
    const tol = 1e-14;

    for (let iter = 0; iter < 64; iter++) {
      const bu = b * u;
      if (bu + lnP > 709.0) {
        hi = Math.min(hi, u);
        u = Number.isFinite(lo) ? 0.5 * (lo + hi) : Math.min(0.5 * u, (700.0 - lnP) / b);
        continue;
      }
      const peb = Math.exp(bu + lnP);
      const expTerm = bu < 0.5 ? p * Math.expm1(bu) : peb - p;
      const fx = expTerm + c * u - ax;

      if (fx < 0) {
        lo = Math.max(lo, u);
      } else if (fx > 0) {
        hi = Math.min(hi, u);
      } else {
        return neg ? this.x1 - u : this.x1 + u;
      }

      const f1 = peb * b + c;
      const f2 = peb * b * b;
      const denom = f1 - (0.5 * fx * f2) / f1;
      let step = denom !== 0 && Number.isFinite(denom) ? fx / denom : fx / f1;
      if (!Number.isFinite(step)) {
        step = fx / f1;
      }
      let nextU = u - step;

      // Check convergence BEFORE bracket fallback so converged roots are never discarded by bisecting against lo=0.
      if (nextU === u || Math.abs(step) <= 1e-15 * (1 + u)) {
        if (nextU >= lo && nextU <= hi) u = nextU;
        break;
      }

      if (!(nextU > lo && nextU < hi)) {
        if (Number.isFinite(lo) && Number.isFinite(hi)) {
          if (hi - lo <= 1e-15 * (1 + u)) {
            u = 0.5 * (lo + hi);
            break;
          }
          nextU = 0.5 * (lo + hi);
        } else {
          const newtonStep = fx / f1;
          if (Number.isFinite(newtonStep) && newtonStep !== 0) {
            nextU = u - Math.max(-2, Math.min(2, newtonStep));
          } else {
            nextU = fx > 0 ? 0.5 * u : u + 1 / b;
          }
        }
      }

      if (nextU > maxSafeU) nextU = maxSafeU;
      if (nextU < 0) nextU = 0;

      const relChange = Math.abs(nextU - u);
      u = nextU;
      const resTol = 1e-13 * (ax + this.T * 1e-15);
      if (
        relChange <= 1e-15 * (1 + u) ||
        (relChange <= tol * (1 + u) && Math.abs(fx) <= resTol)
      ) {
        break;
      }
    }

    return neg ? this.x1 - u : this.x1 + u;
  }

  /** Vectorized Float32Array column forward Hyperlog transform. */
  scaleColumn(src: Float32Array, dst: Float32Array): void {
    const n = src.length;
    for (let i = 0; i < n; i++) {
      dst[i] = this.scale(src[i]);
    }
  }
}

const hyperlogCache = new Map<string, HyperlogScale>();

export function getHyperlogScale(params: Partial<HyperlogParams> = {}): HyperlogScale {
  const T = params.T ?? DEFAULT_HYPERLOG_PARAMS.T;
  const W = params.W ?? DEFAULT_HYPERLOG_PARAMS.W;
  const M = params.M ?? DEFAULT_HYPERLOG_PARAMS.M;
  const A = params.A ?? DEFAULT_HYPERLOG_PARAMS.A;
  const key = `${T}:${W}:${M}:${A}`;
  let cached = hyperlogCache.get(key);
  if (!cached) {
    cached = new HyperlogScale({ T, W, M, A });
    if (hyperlogCache.size > 128) hyperlogCache.clear();
    hyperlogCache.set(key, cached);
  }
  return cached;
}

function safeArcsinhCofactor(cofactor: number): number {
  return Number.isFinite(cofactor) && cofactor > 0 ? cofactor : 5;
}

function resolveLog10Params(spec: Extract<TransformSpec, { type: 'log10' }>): {
  minD: number;
  span: number;
  floor: number | null;
  degenerate: boolean;
} {
  const minD = spec.minDecade ?? 0;
  const maxD = spec.maxDecade ?? 5.5;
  const span = maxD - minD;
  if (!Number.isFinite(span) || span <= 0) {
    return { minD, span, floor: null, degenerate: true };
  }
  if (spec.floor === undefined) {
    // ISAC Gating-ML 2.0 §6.2 Table 6 exact flog semantics: no implicit floor clamp.
    return { minD, span, floor: null, degenerate: false };
  }
  const powMinD = Math.pow(10, minD);
  const fallbackFloor = Number.isFinite(powMinD) && powMinD > 0 ? powMinD : 1e-12;
  const floor = Number.isFinite(spec.floor) && spec.floor > 0 ? spec.floor : fallbackFloor;
  return { minD, span, floor, degenerate: false };
}

function applyTransformBoundsScalar(y: number, spec: TransformSpec): number {
  if (Number.isNaN(y)) return y;
  const bMin = spec.boundMin;
  if (typeof bMin === 'number' && Number.isFinite(bMin) && y < bMin) return bMin;
  const bMax = spec.boundMax;
  if (typeof bMax === 'number' && Number.isFinite(bMax) && y > bMax) return bMax;
  return y;
}

function applyTransformBoundsArray(out: Float32Array | Float64Array, spec: TransformSpec): void {
  const hasMin = typeof spec.boundMin === 'number' && Number.isFinite(spec.boundMin);
  const hasMax = typeof spec.boundMax === 'number' && Number.isFinite(spec.boundMax);
  if (!hasMin && !hasMax) return;
  const bMin = hasMin ? spec.boundMin! : -Infinity;
  const bMax = hasMax ? spec.boundMax! : Infinity;
  for (let i = 0; i < out.length; i++) {
    const v = out[i];
    if (Number.isNaN(v)) continue;
    if (v < bMin) out[i] = bMin;
    else if (v > bMax) out[i] = bMax;
  }
}

/**
 * Scalar forward transform: raw data value -> normalized display coordinate (typically in [0, 1]).
 */
export function forwardTransformValue(x: number, spec: TransformSpec): number {
  if (Number.isNaN(x)) return Number.NaN;
  let y: number;
  switch (spec.type) {
    case 'linear': {
      const min = spec.min ?? 0;
      const max = spec.max ?? 262144;
      const gain = getLinearGain(spec);
      const span = max - min;
      y = Number.isFinite(span) && span !== 0 ? (x * gain - min) / span : 0;
      break;
    }
    case 'log10': {
      const { minD, span, floor, degenerate } = resolveLog10Params(spec);
      if (degenerate) {
        y = 0;
        break;
      }
      if (x === Number.NEGATIVE_INFINITY) {
        y = Number.NEGATIVE_INFINITY;
        break;
      }
      if (x === Number.POSITIVE_INFINITY) {
        y = Number.POSITIVE_INFINITY;
        break;
      }
      if (floor !== null) {
        const val = Math.max(x, floor);
        y = (Math.log10(val) - minD) / span;
      } else if (x < 0) {
        return Number.NaN;
      } else if (x === 0) {
        y = Number.NEGATIVE_INFINITY;
      } else {
        y = (Math.log10(x) - minD) / span;
      }
      break;
    }
    case 'arcsinh': {
      const cf = safeArcsinhCofactor(spec.cofactor);
      const raw = Math.asinh(x / cf);
      if (spec.min !== undefined && spec.max !== undefined) {
        const lo = Math.asinh(spec.min / cf);
        const span = Math.asinh(spec.max / cf) - lo;
        y = Number.isFinite(span) && span !== 0 ? (raw - lo) / span : 0;
      } else {
        y = raw;
      }
      break;
    }
    case 'logicle': {
      y = getLogicleScale(spec).scale(x);
      break;
    }
    case 'hyperlog': {
      y = getHyperlogScale(spec).scale(x);
      break;
    }
  }
  return applyTransformBoundsScalar(y, spec);
}

/**
 * Scalar inverse transform: display coordinate -> raw data value.
 */
export function inverseTransformValue(y: number, spec: TransformSpec): number {
  if (Number.isNaN(y)) return Number.NaN;
  switch (spec.type) {
    case 'linear': {
      const min = spec.min ?? 0;
      const max = spec.max ?? 262144;
      const gain = getLinearGain(spec);
      const span = max - min;
      if (!Number.isFinite(span) || span === 0) {
        return Number.isFinite(min) ? min / gain : 0;
      }
      return (min + y * span) / gain;
    }
    case 'log10': {
      const { minD, span, degenerate } = resolveLog10Params(spec);
      if (degenerate) {
        return Number.isFinite(minD) ? Math.pow(10, minD) : Number.NaN;
      }
      return Math.pow(10, minD + y * span);
    }
    case 'arcsinh': {
      const cf = safeArcsinhCofactor(spec.cofactor);
      if (spec.min !== undefined && spec.max !== undefined) {
        const lo = Math.asinh(spec.min / cf);
        const span = Math.asinh(spec.max / cf) - lo;
        if (Number.isFinite(span) && span !== 0) {
          return cf * Math.sinh(lo + y * span);
        }
        return Number.isFinite(spec.min) ? spec.min : 0;
      }
      return cf * Math.sinh(y);
    }
    case 'logicle': {
      return getLogicleScale(spec).inverse(y);
    }
    case 'hyperlog': {
      return getHyperlogScale(spec).inverse(y);
    }
  }
}

/**
 * Vectorized columnar forward transform operating on Float32Array buffers.
 */
export function transformColumn(
  src: Float32Array,
  spec: TransformSpec,
  dst?: Float32Array,
): Float32Array {
  const n = src.length;
  const out = dst && dst.length === n ? dst : new Float32Array(n);

  switch (spec.type) {
    case 'linear': {
      const min = spec.min ?? 0;
      const max = spec.max ?? 262144;
      const gain = getLinearGain(spec);
      const span = max - min;
      if (!Number.isFinite(span) || span === 0) {
        for (let i = 0; i < n; i++) {
          out[i] = Number.isNaN(src[i]) ? Number.NaN : 0;
        }
      } else {
        const invSpan = 1 / span;
        if (Number.isFinite(invSpan)) {
          if (gain === 1) {
            for (let i = 0; i < n; i++) {
              out[i] = (src[i] - min) * invSpan;
            }
          } else {
            for (let i = 0; i < n; i++) {
              out[i] = (src[i] * gain - min) * invSpan;
            }
          }
        } else {
          for (let i = 0; i < n; i++) {
            out[i] = (src[i] * gain - min) / span;
          }
        }
      }
      break;
    }
    case 'log10': {
      const { minD, span, floor, degenerate } = resolveLog10Params(spec);
      if (degenerate) {
        for (let i = 0; i < n; i++) {
          out[i] = Number.isNaN(src[i]) ? Number.NaN : 0;
        }
        break;
      }
      const invSpan = 1 / span;
      const useInv = Number.isFinite(invSpan);
      if (floor !== null) {
        for (let i = 0; i < n; i++) {
          const raw = src[i];
          if (!Number.isFinite(raw)) {
            out[i] = raw;
          } else {
            const v = raw > floor ? raw : floor;
            out[i] = useInv ? (Math.log10(v) - minD) * invSpan : (Math.log10(v) - minD) / span;
          }
        }
      } else {
        for (let i = 0; i < n; i++) {
          const raw = src[i];
          if (!Number.isFinite(raw)) {
            out[i] = raw;
          } else if (raw < 0) {
            out[i] = Number.NaN;
          } else if (raw === 0) {
            out[i] = Number.NEGATIVE_INFINITY;
          } else {
            out[i] = useInv ? (Math.log10(raw) - minD) * invSpan : (Math.log10(raw) - minD) / span;
          }
        }
      }
      break;
    }
    case 'arcsinh': {
      const cf = safeArcsinhCofactor(spec.cofactor);
      const invCf = 1 / cf;
      const useInvCf = Number.isFinite(invCf);
      if (spec.min !== undefined && spec.max !== undefined) {
        const lo = Math.asinh(spec.min / cf);
        const span = Math.asinh(spec.max / cf) - lo;
        if (Number.isFinite(span) && span !== 0) {
          const invSpan = 1 / span;
          const useInvSpan = Number.isFinite(invSpan);
          for (let i = 0; i < n; i++) {
            const scaled = useInvCf ? src[i] * invCf : src[i] / cf;
            const raw = Math.asinh(scaled) - lo;
            out[i] = useInvSpan ? raw * invSpan : raw / span;
          }
        } else {
          for (let i = 0; i < n; i++) {
            out[i] = Number.isNaN(src[i]) ? Number.NaN : 0;
          }
        }
      } else {
        for (let i = 0; i < n; i++) {
          out[i] = Math.asinh(useInvCf ? src[i] * invCf : src[i] / cf);
        }
      }
      break;
    }
    case 'logicle': {
      const scale = getLogicleScale(spec);
      scale.scaleColumn(src, out);
      break;
    }
    case 'hyperlog': {
      const scale = getHyperlogScale(spec);
      scale.scaleColumn(src, out);
      break;
    }
  }
  applyTransformBoundsArray(out, spec);
  return out;
}

/**
 * Full-precision Float64 columnar forward transform for analytical gate evaluation
 * (eliminates Float32 rounding drift at tight gate boundaries such as ISAC Ellipseuh).
 */
export function transformColumnF64(
  src: ArrayLike<number>,
  spec: TransformSpec,
  dst?: Float64Array,
): Float64Array {
  const n = src.length;
  const out = dst && dst.length === n ? dst : new Float64Array(n);

  switch (spec.type) {
    case 'linear': {
      const min = spec.min ?? 0;
      const max = spec.max ?? 262144;
      const gain = getLinearGain(spec);
      const span = max - min;
      if (!Number.isFinite(span) || span === 0) {
        for (let i = 0; i < n; i++) {
          out[i] = Number.isNaN(src[i]) ? Number.NaN : 0;
        }
      } else if (gain === 1) {
        for (let i = 0; i < n; i++) {
          out[i] = (src[i] - min) / span;
        }
      } else {
        for (let i = 0; i < n; i++) {
          out[i] = (src[i] * gain - min) / span;
        }
      }
      break;
    }
    case 'log10': {
      const { minD, span, floor, degenerate } = resolveLog10Params(spec);
      if (degenerate) {
        for (let i = 0; i < n; i++) {
          out[i] = Number.isNaN(src[i]) ? Number.NaN : 0;
        }
        break;
      }
      if (floor !== null) {
        for (let i = 0; i < n; i++) {
          const raw = src[i];
          if (!Number.isFinite(raw)) {
            out[i] = raw;
          } else {
            const v = raw > floor ? raw : floor;
            out[i] = (Math.log10(v) - minD) / span;
          }
        }
      } else {
        for (let i = 0; i < n; i++) {
          const raw = src[i];
          if (!Number.isFinite(raw)) {
            out[i] = raw;
          } else if (raw < 0) {
            out[i] = Number.NaN;
          } else if (raw === 0) {
            out[i] = Number.NEGATIVE_INFINITY;
          } else {
            out[i] = (Math.log10(raw) - minD) / span;
          }
        }
      }
      break;
    }
    case 'arcsinh': {
      const cf = safeArcsinhCofactor(spec.cofactor);
      if (spec.min !== undefined && spec.max !== undefined) {
        const lo = Math.asinh(spec.min / cf);
        const span = Math.asinh(spec.max / cf) - lo;
        if (Number.isFinite(span) && span !== 0) {
          for (let i = 0; i < n; i++) {
            out[i] = (Math.asinh(src[i] / cf) - lo) / span;
          }
        } else {
          for (let i = 0; i < n; i++) {
            out[i] = Number.isNaN(src[i]) ? Number.NaN : 0;
          }
        }
      } else {
        for (let i = 0; i < n; i++) {
          out[i] = Math.asinh(src[i] / cf);
        }
      }
      break;
    }
    case 'logicle': {
      const scale = getLogicleScale(spec);
      for (let i = 0; i < n; i++) {
        out[i] = scale.scale(src[i]);
      }
      break;
    }
    case 'hyperlog': {
      const scale = getHyperlogScale(spec);
      for (let i = 0; i < n; i++) {
        out[i] = scale.scale(src[i]);
      }
      break;
    }
  }
  applyTransformBoundsArray(out, spec);
  return out;
}

/**
 * Vectorized columnar inverse transform operating on Float32Array buffers.
 */
export function inverseTransformColumn(
  src: Float32Array,
  spec: TransformSpec,
  dst?: Float32Array,
): Float32Array {
  const n = src.length;
  const out = dst && dst.length === n ? dst : new Float32Array(n);

  switch (spec.type) {
    case 'linear': {
      const min = spec.min ?? 0;
      const gain = getLinearGain(spec);
      const invGain = 1 / gain;
      const span = (spec.max ?? 262144) - min;
      if (!Number.isFinite(span) || span === 0) {
        const val = Number.isFinite(min) ? min * invGain : 0;
        for (let i = 0; i < n; i++) {
          out[i] = Number.isNaN(src[i]) ? Number.NaN : val;
        }
      } else if (gain === 1) {
        for (let i = 0; i < n; i++) {
          out[i] = min + src[i] * span;
        }
      } else {
        for (let i = 0; i < n; i++) {
          out[i] = (min + src[i] * span) * invGain;
        }
      }
      break;
    }
    case 'log10': {
      const { minD, span, degenerate } = resolveLog10Params(spec);
      if (degenerate) {
        const val = Number.isFinite(minD) ? Math.pow(10, minD) : Number.NaN;
        for (let i = 0; i < n; i++) {
          out[i] = Number.isNaN(src[i]) ? Number.NaN : val;
        }
      } else {
        for (let i = 0; i < n; i++) {
          out[i] = Math.pow(10, minD + src[i] * span);
        }
      }
      break;
    }
    case 'arcsinh': {
      const cf = safeArcsinhCofactor(spec.cofactor);
      if (spec.min !== undefined && spec.max !== undefined) {
        const lo = Math.asinh(spec.min / cf);
        const span = Math.asinh(spec.max / cf) - lo;
        if (Number.isFinite(span) && span !== 0) {
          for (let i = 0; i < n; i++) {
            out[i] = cf * Math.sinh(lo + src[i] * span);
          }
        } else {
          const val = Number.isFinite(spec.min) ? spec.min : 0;
          for (let i = 0; i < n; i++) {
            out[i] = Number.isNaN(src[i]) ? Number.NaN : val;
          }
        }
      } else {
        for (let i = 0; i < n; i++) {
          out[i] = cf * Math.sinh(src[i]);
        }
      }
      break;
    }
    case 'logicle': {
      const scale = getLogicleScale(spec);
      for (let i = 0; i < n; i++) {
        out[i] = scale.inverse(src[i]);
      }
      break;
    }
    case 'hyperlog': {
      const scale = getHyperlogScale(spec);
      for (let i = 0; i < n; i++) {
        out[i] = scale.inverse(src[i]);
      }
      break;
    }
  }
  return out;
}

/**
 * Suggest an appropriate default TransformSpec for a channel given its metadata and modality.
 * Scales Logicle M dynamically for high-range instruments (e.g., Cytek Aurora 4.19M, CytoFLEX 16.7M),
 * honors $PnE log-decoded ranges, checks marker stain for DNA dyes, and handles Time/CyTOF cleanly.
 */
export function defaultTransformForChannel(
  channel: Pick<ChannelMeta, 'name' | 'range' | 'isScatterOrTime' | 'display'> &
    Partial<Pick<ChannelMeta, 'stain' | 'amplification'>>,
  modality: string = 'conventional',
  values?: Float32Array,
): TransformSpec {
  const hasFiniteRange = Number.isFinite(channel.range) && channel.range > 0;
  const r = hasFiniteRange ? channel.range : 262144;
  const trimmedName = channel.name.trim();
  const isTime = /^(?:time(?:[\s_-]*[ah])?|hdr-?t)$/i.test(trimmedName);
  const isEventLength = /^(?:event|cell)[\s_-]*length$/i.test(trimmedName);

  if (channel.isScatterOrTime || isTime || isEventLength) {
    if ((isTime || isEventLength) && values && values.length > 0) {
      let minV = Infinity;
      let maxV = -Infinity;
      for (let i = 0; i < values.length; i++) {
        const v = values[i];
        if (!Number.isFinite(v)) continue;
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }
      if (Number.isFinite(maxV) && maxV > 0) {
        if (isTime) {
          return { type: 'linear', min: Math.min(0, minV), max: maxV };
        }
        // Event_length / Cell_length: fit tightly to data (avoid $PnR=4096 squishing [10..43] into [0.002..0.01])
        let upper = maxV;
        if (upper > 256 && values.length >= 20) {
          const sampleN = Math.min(4096, values.length);
          const sample: number[] = [];
          for (let s = 0; s < sampleN; s++) {
            const v = values[Math.floor((s * values.length) / sampleN)];
            if (Number.isFinite(v)) sample.push(v);
          }
          if (sample.length >= 20) {
            sample.sort((a, b) => a - b);
            const p995 = sample[Math.min(sample.length - 1, Math.floor(0.995 * (sample.length - 1)))];
            if (p995 > 0 && p995 * 1.25 < upper) {
              upper = Math.max(p995 * 1.25, 100);
            }
          }
        }
        return { type: 'linear', min: Math.min(0, minV), max: Math.max(upper, minV + 1) };
      }
    }
    if (isEventLength && modality === 'cytof') {
      // CyTOF Event_length / Cell_length is ion push duration (~10..150); never squish via $PnR=4096
      return { type: 'linear', min: 0, max: Math.min(r, 150) };
    }
    return { type: 'linear', min: 0, max: r };
  }

  if (modality === 'cell_cycle') {
    const labelStr = `${channel.name} ${channel.stain ?? ''}`;
    const isDnaDye =
      /(?:^|[^a-z0-9])(PI|DAPI|DNA|7-?AAD|Hoechst|DRAQ5|FxCycle)(?:$|[^a-z0-9])/i.test(labelStr) &&
      !/viab|live|dead/i.test(channel.stain ?? '');
    if (isDnaDye) {
      return { type: 'linear', min: 0, max: r };
    }
  }

  if (modality === 'cytof') {
    if (values && values.length > 0) {
      let minV = Infinity;
      let maxV = -Infinity;
      for (let i = 0; i < values.length; i++) {
        const v = values[i];
        if (!Number.isFinite(v)) continue;
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }
      if (Number.isFinite(minV) && Number.isFinite(maxV) && maxV > minV) {
        // Use robust p999 upper bound so a single 1e6 ion-burst artifact does not crush arcsinh dynamic range
        let robustMax = maxV;
        if (values.length >= 200) {
          const sampleN = Math.min(8192, values.length);
          const sample: number[] = [];
          for (let s = 0; s < sampleN; s++) {
            const v = values[Math.floor((s * values.length) / sampleN)];
            if (Number.isFinite(v)) sample.push(v);
          }
          if (sample.length >= 200) {
            sample.sort((a, b) => a - b);
            const p999 = sample[Math.min(sample.length - 1, Math.floor(0.999 * (sample.length - 1)))];
            if (p999 > 0 && p999 * 1.15 < robustMax) {
              robustMax = Math.max(200, p999 * 1.15);
            }
          }
        }
        return {
          type: 'arcsinh',
          cofactor: 5,
          min: Math.min(-10, minV),
          max: Math.max(200, robustMax * 1.05),
        };
      }
    }
    return {
      type: 'arcsinh',
      cofactor: 5,
      min: -10,
      max: hasFiniteRange ? Math.max(channel.range, 10000) : 10000,
    };
  }

  // Handle FCS 2.0/3.0 $PnE log-decoded channels whose linearized values reach f2 * 10^f1 > $PnR
  let T = r;
  if (
    channel.amplification &&
    Number.isFinite(channel.amplification[0]) &&
    channel.amplification[0] > 0
  ) {
    const f1 = channel.amplification[0];
    const f2 =
      Number.isFinite(channel.amplification[1]) && channel.amplification[1] > 0
        ? channel.amplification[1]
        : 1;
    const logTop = f2 * Math.pow(10, f1);
    if (Number.isFinite(logTop) && logTop > 0) {
      T = Math.max(T, logTop);
    }
  }

  // Scale Logicle M with T so linear zone T*10^-M stays ~8-10 FI across 18-bit (262k), 22-bit (4.19M), and 24-bit (16.7M)
  let M: number;
  if (T > 262144) {
    M = Math.max(4.5, Math.min(8, Number((Math.log10(T) - 0.92).toFixed(2))));
  } else if (T === 262144) {
    M = 4.5;
  } else {
    M = Math.max(2.5, Math.min(4.5, Number((Math.log10(T) - 0.5).toFixed(2))));
  }

  return {
    type: 'logicle',
    T,
    W: 0.5,
    M,
    A: 0,
  };
}

function formatCompactLinear(v: number, step?: number): string {
  const abs = Math.abs(v);
  if (abs === 0 || (step !== undefined && Number.isFinite(step) && step > 0 && abs < step * 1e-9)) {
    return '0';
  }
  const decimalsFor = (unitScale: number, defaultDec: number): number => {
    if (step === undefined || !Number.isFinite(step) || step <= 0) return defaultDec;
    const scaledStep = step / unitScale;
    if (scaledStep >= 1) {
      if (Math.abs(scaledStep - Math.round(scaledStep)) < 1e-9) return 0;
      for (let d = 1; d <= 4; d++) {
        const mult = scaledStep * Math.pow(10, d);
        if (Math.abs(mult - Math.round(mult)) < 1e-6) return d;
      }
      return 2;
    }
    const leading = Math.max(0, -Math.floor(Math.log10(scaledStep) + 1e-12));
    for (let d = leading; d <= Math.min(6, leading + 2); d++) {
      const mult = scaledStep * Math.pow(10, d);
      if (Math.abs(mult - Math.round(mult)) < 1e-6) return d;
    }
    return Math.min(6, leading + 1);
  };

  if (abs >= 1_000_000) {
    const d = decimalsFor(1_000_000, 1);
    return `${Number((v / 1_000_000).toFixed(d))}M`;
  }
  if (abs >= 1_000) {
    const d = decimalsFor(1_000, 1);
    return `${Number((v / 1_000).toFixed(d))}k`;
  }
  const d = decimalsFor(1, 1);
  return String(Number(v.toFixed(d)));
}

function formatDecadeLabel(exp: number, sign: 1 | -1 = 1): string {
  const superscripts: Record<string, string> = {
    '0': '⁰',
    '1': '¹',
    '2': '²',
    '3': '³',
    '4': '⁴',
    '5': '⁵',
    '6': '⁶',
    '7': '⁷',
    '8': '⁸',
    '9': '⁹',
    '-': '⁻',
  };
  const expStr = String(exp)
    .split('')
    .map((c) => superscripts[c] ?? c)
    .join('');
  return `${sign < 0 ? '-' : ''}10${expStr}`;
}

/**
 * Generate clean scientific axis ticks (major + minor) in normalized [0, 1] display space.
 * Pass optional `displayRange` (in transformed space) for unbounded `arcsinh` axes to align with binned plots.
 */
export function generateAxisTicks(
  spec: TransformSpec,
  displayRange?: [number, number],
): AxisTick[] {
  const ticks: AxisTick[] = [];

  if (spec.type === 'linear') {
    const min = spec.min ?? 0;
    const max = spec.max ?? 262144;
    if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
    const span = max - min;
    if (!Number.isFinite(span) || span === 0) {
      return [{ position: 0, value: min, label: formatCompactLinear(min), major: true }];
    }
    const lo = Math.min(min, max);
    const hi = Math.max(min, max);
    const absSpan = hi - lo;
    // Choose clean step (~5 ticks)
    const rawStep = absSpan / 5;
    const pow = Math.pow(10, Math.floor(Math.log10(rawStep)));
    const mult = rawStep / pow;
    const step = (mult <= 1.5 ? 1 : mult <= 3.5 ? 2.5 : mult <= 7 ? 5 : 10) * pow;
    if (!Number.isFinite(step) || step <= 0) {
      return [
        { position: 0, value: min, label: formatCompactLinear(min), major: true },
        { position: 1, value: max, label: formatCompactLinear(max), major: true },
      ];
    }
    const start = Math.ceil(lo / step) * step;
    const maxTicks = 64;
    let iter = 0;
    for (let v = start; v <= hi + step * 1e-6 && iter < maxTicks; iter++) {
      const pos = (v - min) / span;
      if (pos >= -1e-6 && pos <= 1 + 1e-6) {
        ticks.push({
          position: Math.max(0, Math.min(1, pos)),
          value: Math.abs(v) < step * 1e-9 ? 0 : v,
          label: formatCompactLinear(v, step),
          major: true,
        });
      }
      const next = v + step;
      if (!(next > v)) break;
      v = next;
    }
    if (span < 0) ticks.sort((a, b) => a.position - b.position);
    return ticks;
  }

  if (spec.type === 'log10') {
    const { minD: rawMinD, span, floor, degenerate } = resolveLog10Params(spec);
    if (degenerate) return [];
    const rawMaxD = rawMinD + span;
    const minD = Math.max(-300, Math.floor(rawMinD));
    const maxD = Math.min(300, Math.ceil(rawMaxD));
    const floorCut = floor !== null ? floor * (1 - 1e-12) : 0;
    for (let exp = minD; exp <= maxD; exp++) {
      const val = Math.pow(10, exp);
      // Use unclamped exact log position and skip candidates below explicit floor to avoid stacked phantom ticks
      const pos = (exp - rawMinD) / span;
      if (val >= floorCut && pos >= -1e-6 && pos <= 1 + 1e-6) {
        ticks.push({
          position: Math.max(0, Math.min(1, pos)),
          value: val,
          label: formatDecadeLabel(exp),
          major: true,
        });
      }
      for (let m = 2; m <= 9; m++) {
        const mv = m * val;
        const mp = (exp + Math.log10(m) - rawMinD) / span;
        if (mv >= floorCut && mp > 0 && mp < 1) {
          ticks.push({ position: mp, value: mv, label: '', major: false });
        }
      }
    }
    return ticks;
  }

  // Handle arcsinh (bounded [min, max], reversed bounds, or unbounded with optional displayRange)
  if (spec.type === 'arcsinh') {
    const cf = safeArcsinhCofactor(spec.cofactor);
    let effMin: number;
    let effMax: number;
    if (spec.min !== undefined && spec.max !== undefined) {
      if (!Number.isFinite(spec.min) || !Number.isFinite(spec.max)) {
        return [];
      }
      if (spec.max === spec.min) {
        return [
          {
            position: 0,
            value: spec.min,
            label: formatCompactLinear(spec.min),
            major: true,
          },
        ];
      }
      effMin = spec.min;
      effMax = spec.max;
    } else if (
      displayRange &&
      Number.isFinite(displayRange[0]) &&
      Number.isFinite(displayRange[1]) &&
      displayRange[1] !== displayRange[0]
    ) {
      effMin = cf * Math.sinh(displayRange[0]);
      effMax = cf * Math.sinh(displayRange[1]);
      if (!Number.isFinite(effMin) || !Number.isFinite(effMax)) {
        effMin = spec.min ?? -cf;
        effMax = spec.max ?? cf * 2000;
      }
    } else {
      // Scale default display bounds sensibly with cofactor (cf=5 -> [-5, 10k], cf=150 -> [-150, 300k])
      effMin = spec.min !== undefined && Number.isFinite(spec.min) ? spec.min : -cf;
      effMax = spec.max !== undefined && Number.isFinite(spec.max) ? spec.max : cf * 2000;
      if (effMax === effMin) {
        effMax = effMin + cf * 2000;
      }
    }

    const normalizedSpec: TransformSpec = {
      type: 'arcsinh',
      cofactor: cf,
      min: effMin,
      max: effMax,
    };

    const loVal = Math.min(effMin, effMax);
    const hiVal = Math.max(effMin, effMax);
    const maxPosVal = Math.max(10, Math.abs(hiVal));
    const maxExp = Math.max(6, Math.min(12, Math.ceil(Math.log10(maxPosVal))));
    const maxNegVal = Math.max(100, Math.abs(Math.min(0, loVal)));
    const maxNegExp = Math.max(3, Math.min(12, Math.ceil(Math.log10(maxNegVal))));

    const candidates: Array<{ value: number; label: string; major: boolean }> = [];
    for (let exp = maxNegExp; exp >= 2; exp--) {
      candidates.push({ value: -Math.pow(10, exp), label: formatDecadeLabel(exp, -1), major: true });
    }
    if (cf <= 10) {
      candidates.push({ value: -10, label: formatDecadeLabel(1, -1), major: true });
    }
    candidates.push({ value: 0, label: '0', major: true });
    const tenIsMajor = cf <= 10;
    candidates.push({ value: 10, label: formatDecadeLabel(1), major: tenIsMajor });
    if (tenIsMajor) {
      for (let m = 2; m <= 9; m++) {
        candidates.push({ value: m * 10, label: '', major: false });
      }
    }
    for (let exp = 2; exp <= maxExp; exp++) {
      candidates.push({ value: Math.pow(10, exp), label: formatDecadeLabel(exp), major: true });
    }
    for (let exp = 2; exp <= maxExp; exp++) {
      const base = Math.pow(10, exp);
      for (let m = 2; m <= 9; m++) {
        candidates.push({ value: m * base, label: '', major: false });
      }
    }

    const zeroPos = forwardTransformValue(0, normalizedSpec);
    for (const c of candidates) {
      const pos = forwardTransformValue(c.value, normalizedSpec);
      if (pos >= -0.001 && pos <= 1.001) {
        if (c.major && c.value !== 0 && Math.abs(pos - zeroPos) < 0.055) {
          continue;
        }
        ticks.push({
          position: Math.max(0, Math.min(1, pos)),
          value: c.value,
          label: c.label,
          major: c.major,
        });
      }
    }

    ticks.sort((a, b) => a.position - b.position);
    return ticks;
  }

  // Logicle & Hyperlog: dynamically cover decades up to T (including > 10^6 and small T <= 10) and visible negative decades
  const maxPosVal = Number.isFinite(spec.T) && spec.T > 0 ? spec.T : 262144;
  const maxExp = Math.max(6, Math.min(12, Math.ceil(Math.log10(maxPosVal))));
  const scale = spec.type === 'hyperlog' ? getHyperlogScale(spec) : getLogicleScale(spec);
  const minNegVal = Math.abs(Math.min(0, scale.inverse(0)));
  const maxNegExp = Math.max(3, Math.min(12, Math.ceil(Math.log10(Math.max(100, minNegVal)))));

  const zeroPos = scale.scale(0);
  const tenPos = scale.scale(10);
  const tenIsMajor = maxPosVal <= 10000 && tenPos - zeroPos >= 0.08;
  const negTenPos = scale.scale(-10);
  const negTenIsMajor = maxPosVal <= 10000 && zeroPos - negTenPos >= 0.08;

  const candidates: Array<{ value: number; label: string; major: boolean }> = [];
  for (let exp = maxNegExp; exp >= 2; exp--) {
    candidates.push({ value: -Math.pow(10, exp), label: formatDecadeLabel(exp, -1), major: true });
  }
  if (negTenIsMajor) {
    candidates.push({ value: -10, label: formatDecadeLabel(1, -1), major: true });
  }
  if (maxPosVal <= 10) {
    const topSmallExp = Math.ceil(Math.log10(maxPosVal));
    const minSmallExp = Math.max(-12, topSmallExp - Math.max(2, Math.ceil(spec.M)));
    for (let exp = 0; exp >= minSmallExp; exp--) {
      const v = Math.pow(10, exp);
      const negPos = scale.scale(-v);
      if (negPos >= -0.001 && negPos <= 1.001 && zeroPos - negPos >= 0.055) {
        candidates.push({ value: -v, label: formatDecadeLabel(exp, -1), major: true });
      }
    }
  }
  candidates.push({ value: 0, label: '0', major: true });
  if (maxPosVal <= 10) {
    const topSmallExp = Math.min(1, Math.ceil(Math.log10(maxPosVal)));
    const minSmallExp = Math.max(-12, topSmallExp - Math.max(2, Math.ceil(spec.M)));
    for (let exp = minSmallExp; exp <= topSmallExp; exp++) {
      const v = Math.pow(10, exp);
      if (v >= 10) continue;
      candidates.push({ value: v, label: formatDecadeLabel(exp), major: true });
      for (let m = 2; m <= 9; m++) {
        candidates.push({ value: m * v, label: '', major: false });
      }
    }
  }
  candidates.push({ value: 10, label: formatDecadeLabel(1), major: tenIsMajor });
  if (tenIsMajor) {
    for (let m = 2; m <= 9; m++) {
      candidates.push({ value: m * 10, label: '', major: false });
    }
  }
  for (let exp = 2; exp <= maxExp; exp++) {
    candidates.push({ value: Math.pow(10, exp), label: formatDecadeLabel(exp), major: true });
  }
  for (let exp = 2; exp <= maxExp; exp++) {
    const base = Math.pow(10, exp);
    for (let m = 2; m <= 9; m++) {
      candidates.push({ value: m * base, label: '', major: false });
    }
  }

  for (const c of candidates) {
    const pos = scale.scale(c.value);
    if (pos >= -0.001 && pos <= 1.001) {
      // Avoid crowding negative or dim positive major ticks right next to 0
      if (c.major && c.value !== 0 && Math.abs(pos - zeroPos) < 0.055) {
        continue;
      }
      ticks.push({
        position: Math.max(0, Math.min(1, pos)),
        value: c.value,
        label: c.label,
        major: c.major,
      });
    }
  }

  ticks.sort((a, b) => a.position - b.position);
  return ticks;
}
