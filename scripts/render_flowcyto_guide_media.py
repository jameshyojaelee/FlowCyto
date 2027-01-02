#!/usr/bin/env python3
"""
Render the four animated WebP clips used by the FlowCyto guidebook.

    python3 scripts/render_flowcyto_guide_media.py                    # all four clips
    python3 scripts/render_flowcyto_guide_media.py --only gating qc   # a subset
    python3 scripts/render_flowcyto_guide_media.py --sheets qa/       # also write contact sheets

Needs Python 3.10+, numpy, and Pillow with animated WebP support. IBM Plex is read
from node_modules/@fontsource, so run `npm install` first.

What is measured and what is simulated
  * Events, spectra, and the embedding are simulated from fixed seeds and labelled
    "Simulated" on screen. Percentages, FMO leakage, residuals, and QC flags are
    computed from those events on every frame.
  * Published results are read from scripts/benchmarks/validation-results.json and
    paper/data/phase2_post_fix.json. Nothing audited is typed in by hand.
  * The terminal text in the migration clip is output captured from the CLI on the
    generated PBMC benchmark cohort (10 tubes, 19 gates, .wsp with Comp- channels).

Every frame is checked for text that overlaps other text, leaves the canvas, or uses
a glyph the font lacks, and each file must stay under 2.5 MiB. Any of these stops the
script.
"""
from __future__ import annotations

import argparse
import json
import math
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "docs" / "public" / "media"
FONT_DIR = ROOT / "node_modules" / "@fontsource"
BENCH = json.loads((ROOT / "scripts" / "benchmarks" / "validation-results.json").read_text())
AUDIT = json.loads((ROOT / "paper" / "data" / "phase2_post_fix.json").read_text())["scorecard"]

W, H, FPS = 960, 540, 15
SS = 2  # supersampling factor
MAX_BYTES = int(2.5 * 1024 * 1024)

# Dark tokens from docs/.vitepress/theme/custom.css.
BG, PANEL, ELEV, PLOT = "#0c0c0e", "#121215", "#18181c", "#0e0e11"
INK, TEXT, MUTE = "#f4f4f6", "#d1d1d8", "#8e8e98"
BRAND, TEAL, GATE, SUCCESS, AMBER = "#38bdf8", "#2dd4bf", "#fb7185", "#4ade80", "#f59e0b"
LINE, EDGE, GRID = "#242429", "#303037", "#1c1c21"

TURBO = np.array(
    [[0, 48, 18, 59], [0.2, 65, 118, 240], [0.4, 27, 208, 213], [0.6, 162, 252, 60], [0.8, 251, 126, 33], [1, 122, 4, 3]]
)


def rgb(color: str) -> tuple[int, int, int]:
    return tuple(int(color[i : i + 2], 16) for i in (1, 3, 5))


def mix(a: str, b: str, t: float) -> str:
    return "#%02x%02x%02x" % tuple(round(x + (y - x) * t) for x, y in zip(rgb(a), rgb(b)))


def ease(t: float) -> float:
    t = min(1.0, max(0.0, t))
    return 4 * t**3 if t < 0.5 else 1 - (-2 * t + 2) ** 3 / 2


def span(frame: int, start: int, stop: int) -> float:
    """Eased 0..1 progress of `frame` between two frame numbers."""
    return ease((frame - start) / (stop - start))


_FONTS: dict[tuple[str, int, float], ImageFont.FreeTypeFont] = {}


def font(family: str, weight: int, size: float) -> ImageFont.FreeTypeFont:
    key = (family, weight, size)
    if key not in _FONTS:
        path = FONT_DIR / f"ibm-plex-{family}" / "files" / f"ibm-plex-{family}-latin-{weight}-normal.woff"
        _FONTS[key] = ImageFont.truetype(str(path), round(size * SS))
    return _FONTS[key]


_GLYPHS: dict[tuple[str, str], bool] = {}


def check_glyphs(s: str, family: str) -> None:
    f = font(family, 400, 12)
    for ch in set(s) - {" "}:
        if (family, ch) not in _GLYPHS:
            _GLYPHS[family, ch] = bytes(f.getmask(ch)) != bytes(f.getmask("\uffff"))
        if not _GLYPHS[family, ch]:
            raise RuntimeError(f"IBM Plex {family} has no glyph for {ch!r} in {s!r}")


class Canvas:
    """Supersampled frame that remembers where text was drawn."""

    def __init__(self) -> None:
        self.im = Image.new("RGB", (W * SS, H * SS), BG)
        self.d = ImageDraw.Draw(self.im)
        self.boxes: list[tuple[str, tuple[float, float, float, float]]] = []

    def text(self, x, y, s, size=13, color=TEXT, weight=400, family="sans", anchor="ls") -> float:
        check_glyphs(s, family)
        f = font(family, weight, size)
        self.d.text((x * SS, y * SS), s, font=f, fill=color, anchor=anchor)
        b = self.d.textbbox((x * SS, y * SS), s, font=f, anchor=anchor)
        if s.strip():
            self.boxes.append((s, tuple(v / SS for v in b)))
        return (b[2] - b[0]) / SS

    def mono(self, x, y, s, size=12, color=TEXT, weight=400, anchor="ls") -> float:
        return self.text(x, y, s, size, color, weight, "mono", anchor)

    def rect(self, x, y, w, h, fill=None, outline=None, radius=0, width=1.0) -> None:
        box = [x * SS, y * SS, (x + w) * SS - 1, (y + h) * SS - 1]
        lw = max(1, round(width * SS))
        if radius:
            self.d.rounded_rectangle(box, radius * SS, fill, outline, lw)
        else:
            self.d.rectangle(box, fill, outline, lw)

    def line(self, pts, color, width=1.0) -> None:
        self.d.line([(x * SS, y * SS) for x, y in pts], fill=color, width=max(1, round(width * SS)), joint="curve")

    def dot(self, x, y, r, fill=None, outline=None, width=1.5) -> None:
        self.d.ellipse([(x - r) * SS, (y - r) * SS, (x + r) * SS, (y + r) * SS], fill, outline, round(width * SS))

    def wash(self, pts, color, alpha) -> None:
        """Translucent polygon."""
        xs = [p[0] * SS for p in pts]
        ys = [p[1] * SS for p in pts]
        x0, y0 = math.floor(min(xs)), math.floor(min(ys))
        size = (max(1, math.ceil(max(xs)) - x0 + 1), max(1, math.ceil(max(ys)) - y0 + 1))
        mask = Image.new("L", size, 0)
        ImageDraw.Draw(mask).polygon([(x - x0, y - y0) for x, y in zip(xs, ys)], fill=round(255 * alpha))
        self.im.paste(Image.new("RGB", size, color), (x0, y0), mask)

    def paste(self, array: np.ndarray, x, y) -> None:
        """Paste an RGBA tile, so grid lines stay visible between events."""
        tile = Image.fromarray(array)
        self.im.paste(tile, (round(x * SS), round(y * SS)), tile)

    def finish(self, label: str) -> Image.Image:
        for i, (s, a) in enumerate(self.boxes):
            if a[0] < 4 or a[1] < 4 or a[2] > W - 4 or a[3] > H - 4:
                raise RuntimeError(f"{label}: text leaves the frame: {s!r} {a}")
            for t, b in self.boxes[i + 1 :]:
                if min(a[2], b[2]) - max(a[0], b[0]) > 0.5 and min(a[3], b[3]) - max(a[1], b[1]) > 0.5:
                    raise RuntimeError(f"{label}: text overlaps: {s!r} and {t!r}")
        return self.im.resize((W, H), Image.LANCZOS)


def header(c: Canvas, title: str, tag: str) -> None:
    c.text(24, 36, title, 19, INK, 600)
    c.text(W - 24, 35, tag, 12.5, MUTE, 400, anchor="rs")


def cursor(c: Canvas, x: float, y: float) -> None:
    pts = [(0, 0), (0, 16.5), (4.2, 12.8), (7, 19), (9.8, 17.8), (7.1, 11.8), (12.4, 11.4)]
    p = [((x + a) * SS, (y + b) * SS) for a, b in pts]
    c.d.polygon(p, fill="#ffffff")
    c.d.line(p + [p[0]], fill="#0c0c0e", width=2 * SS // 2, joint="curve")


# ---------------------------------------------------------------------------
# Cytometry helpers
# ---------------------------------------------------------------------------


class Logicle:
    """Parks/Moore Logicle, T = 262144, M = 4.5, A = 0. Forward reads a dense inverse table."""

    def __init__(self, width: float = 0.5, top: float = 262144.0, decades: float = 4.5) -> None:
        w = width / decades
        b = decades * math.log(10)
        lo, hi = math.log(b) - w * b, math.log(b)
        for _ in range(80):
            mid = (lo + hi) / 2
            if 2 * (mid - math.log(b)) + w * (b + math.exp(mid)) < 0:
                lo = mid
            else:
                hi = mid
        d = math.exp((lo + hi) / 2)
        ratio = math.exp(w * (b + d))
        p = top / (math.expm1(b * (1 - w)) - ratio * math.expm1(-d * (1 - w)))
        self.y = np.linspace(-0.3, 1.05, 4001)
        u = np.abs(self.y - w)
        self.x = np.sign(self.y - w) * (p * np.expm1(b * u) - p * ratio * np.expm1(-d * u))

    def __call__(self, v):
        return np.interp(v, self.x, self.y)

    def inverse(self, y):
        return np.interp(y, self.y, self.x)


LOGICLE = Logicle()


def inside(poly: np.ndarray, x: np.ndarray, y: np.ndarray) -> np.ndarray:
    hit = np.zeros(len(x), bool)
    for (xi, yi), (xj, yj) in zip(poly, np.roll(poly, 1, axis=0)):
        if yi == yj:
            continue
        hit ^= ((yi > y) != (yj > y)) & (x < (xj - xi) * (y - yi) / (yj - yi) + xi)
    return hit


def blur(a: np.ndarray, sigma: float) -> np.ndarray:
    r = int(3 * sigma) + 1
    k = np.exp(-0.5 * (np.arange(-r, r + 1) / sigma) ** 2)
    k /= k.sum()
    for axis in (0, 1):
        a = np.apply_along_axis(np.convolve, axis, a, k, "same")
    return a


def scatter(x, y, w, h, colors=None, size=1.7) -> np.ndarray:
    """Rasterise unit-square events into a transparent RGBA tile. Density-coloured unless colours are given."""
    pw, ph = round(w * SS), round(h * SS)
    tile = np.zeros((ph, pw, 4), np.uint8)
    if not len(x):
        return tile
    if colors is None:
        n = 96
        grid = blur(np.histogram2d(y, x, n, [[0, 1], [0, 1]])[0], 1.7)
        gx, gy = np.clip(x * n - 0.5, 0, n - 1.001), np.clip(y * n - 0.5, 0, n - 1.001)
        ix, iy, tx, ty = gx.astype(int), gy.astype(int), gx % 1, gy % 1
        level = (grid[iy, ix] * (1 - tx) + grid[iy, ix + 1] * tx) * (1 - ty)
        level += (grid[iy + 1, ix] * (1 - tx) + grid[iy + 1, ix + 1] * tx) * ty
        level = (level / grid.max()) ** 0.62
        order = np.argsort(level, kind="stable")
        t = 0.18 + 0.8 * level
        colors = np.stack([np.interp(t, TURBO[:, 0], TURBO[:, i]) for i in (1, 2, 3)], 1)
        x, y, colors = x[order], y[order], colors[order]
    s = max(1, round(size * SS))
    px, py = np.round(x * pw - s / 2).astype(int), np.round((1 - y) * ph - s / 2).astype(int)
    for dy in range(s):
        for dx in range(s):
            ok = (px + dx >= 0) & (px + dx < pw) & (py + dy >= 0) & (py + dy < ph)
            tile[py[ok] + dy, px[ok] + dx, :3] = colors[ok]
            tile[py[ok] + dy, px[ok] + dx, 3] = 255
    return tile


def pow_tick(c: Canvas, x: float, y: float, exp: int, anchor: str) -> None:
    """10 with a raised exponent, drawn as one label."""
    base, sup = font("mono", 400, 10), font("mono", 400, 7.5)
    wb, ws = base.getlength("10") / SS, sup.getlength(str(exp)) / SS
    left = x - wb - ws if anchor == "right" else x - (wb + ws) / 2
    c.d.text((left * SS, y * SS), "10", font=base, fill=MUTE, anchor="lm")
    c.d.text(((left + wb) * SS, (y - 3.6) * SS), str(exp), font=sup, fill=MUTE, anchor="lm")
    c.boxes.append((f"10^{exp}", (left, y - 7, left + wb + ws, y + 5)))


def axes(c: Canvas, x, y, w, h, xlabel, ylabel, xlog=True, ylog=True) -> None:
    for log, horizontal in ((xlog, True), (ylog, False)):
        if log is None:
            continue
        ticks = [(0, 0), (1e3, 3), (1e4, 4), (1e5, 5)] if log else [(v, v) for v in (50e3, 100e3, 150e3, 200e3, 250e3)]
        for v, name in ticks:
            at = float(LOGICLE(v)) if log else v / 262144
            if horizontal:
                px = x + at * w
                c.line([(px, y), (px, y + h)], GRID)
                if log and v:
                    pow_tick(c, px, y + h + 11, name, "center")
                else:
                    c.mono(px, y + h + 11, "0" if log else f"{int(v / 1e3)}k", 10, MUTE, anchor="mm")
            else:
                py = y + (1 - at) * h
                c.line([(x, py), (x + w, py)], GRID)
                if log and v:
                    pow_tick(c, x - 6, py, name, "right")
                else:
                    c.mono(x - 6, py, "0" if log else f"{int(v / 1e3)}k", 10, MUTE, anchor="rm")
    c.text(x + w / 2, y + h + 32, xlabel, 11.5, TEXT, 500, anchor="ms")
    f = font("sans", 500, 11.5)
    tw = int(f.getlength(ylabel)) + 4
    tag = Image.new("L", (tw, round(17 * SS)), 0)
    ImageDraw.Draw(tag).text((2, 12.5 * SS), ylabel, font=f, fill=255, anchor="ls")
    tag = tag.rotate(90, expand=True)
    at = (round((x - 46) * SS), round((y + h / 2) * SS - tw / 2))
    c.im.paste(Image.new("RGB", tag.size, TEXT), at, tag)


def gate_shape(c: Canvas, poly, x, y, w, h, active=-1) -> None:
    pts = [(x + a * w, y + (1 - b) * h) for a, b in poly]
    c.wash(pts, GATE, 0.1)
    c.line([*pts, pts[0]], GATE, 1.8)
    for i, (a, b) in enumerate(pts):
        c.dot(a, b, 5.4 if i == active else 4.2, mix(PLOT, GATE, 0.45 if i == active else 0.12), GATE, 1.8)


def simulate_pbmc(seed: int = 20, fmo: bool = False) -> dict[str, np.ndarray]:
    """12,000 events from eight populations. In the FMO tube CCR7 carries background only."""
    r = np.random.default_rng(seed)
    pops = [  # cluster, events, UMAP centre, rotation, length, width, bend, CCR7+ share
        (0, 2300, 0.25, 0.72, -0.7, 0.062, 0.030, 1.6, 0.92),
        (0, 1640, 0.35, 0.58, -0.95, 0.048, 0.024, -1.8, 0.32),
        (1, 1250, 0.62, 0.80, 0.35, 0.052, 0.026, -2.2, 0.85),
        (1, 1000, 0.74, 0.69, -0.9, 0.044, 0.022, 1.8, 0.08),
        (2, 1480, 0.20, 0.24, 0.5, 0.058, 0.030, 2.4, 0.9),
        (3, 1530, 0.83, 0.42, 1.2, 0.050, 0.024, -2.0, 0.05),
        (4, 1900, 0.56, 0.20, 0.15, 0.072, 0.032, 1.9, 0.0),
        (5, 900, 0.50, 0.42, 0.0, 0.020, 0.020, 0.0, 0.0),
    ]
    cols: dict[str, list] = {k: [] for k in ("cluster", "fsc", "ssc", "cd3", "cd4", "ccr7", "u1", "u2")}
    for cl, n, cx, cy, rot, length, width, bend, share in pops:
        mono, debris = cl == 4, cl == 5
        cols["cluster"].append(np.full(n, cl))
        cols["fsc"].append(np.maximum(900, r.normal(*((24e3, 9.5e3) if debris else (150e3, 17.5e3) if mono else (92e3, 12.5e3)), n)))
        cols["ssc"].append(np.maximum(900, r.normal(*((17e3, 7.5e3) if debris else (94e3, 17e3) if mono else (32e3, 7.6e3)), n)))
        cols["cd3"].append(21500 * np.exp(0.3 * r.normal(size=n)) if cl <= 1 else r.normal(20, 40, n))
        cols["cd4"].append(28500 * np.exp(0.28 * r.normal(size=n)) if cl == 0 else r.normal(20, 40, n))
        background = r.normal(95, 95, n)
        stained = 2600 * np.exp(0.55 * r.normal(size=n))
        cols["ccr7"].append(background if fmo else np.where(r.random(n) < share, stained, background))
        u = length * r.normal(size=n)
        v = width * r.normal(size=n) + bend * (u**2 - length**2)
        cols["u1"].append(cx + math.cos(rot) * u - math.sin(rot) * v)
        cols["u2"].append(cy + math.sin(rot) * u + math.cos(rot) * v)
    return {k: np.concatenate(v) for k, v in cols.items()}


# ---------------------------------------------------------------------------
# Clip 1: live gating and FMO
# ---------------------------------------------------------------------------

LYMPH_HOME = np.array([[0.2, 0.06], [0.28, 0.03], [0.45, 0.045], [0.52, 0.135], [0.42, 0.23], [0.25, 0.2]])
LYMPH_LOOSE = np.array([[0.2, 0.06], [0.28, 0.03], [0.45, 0.045], [0.52, 0.135], [0.70, 0.58], [0.25, 0.2]])


def clip_gating():
    pbmc, fmo = simulate_pbmc(20), simulate_pbmc(21, fmo=True)
    f, s = pbmc["fsc"] / 262144, pbmc["ssc"] / 262144
    cd3, cd4 = LOGICLE(pbmc["cd3"]), LOGICLE(pbmc["cd4"])
    home = inside(LYMPH_HOME, fmo["fsc"] / 262144, fmo["ssc"] / 262144)
    fmo_cd4 = home & (LOGICLE(fmo["cd3"]) > 0.55) & (LOGICLE(fmo["cd4"]) > 0.55)
    background = np.sort(fmo["ccr7"][fmo_cd4])
    cut_end = float(LOGICLE(np.quantile(background, 0.991)))
    cut_start = float(LOGICLE(np.quantile(background, 0.86)))
    ax1, ay, aw, ah = 76, 88, 262, 330
    ax2 = 416
    base = scatter(f, s, aw, ah)
    for frame in range(112):
        c = Canvas()
        header(c, "Drag a gate, then check the cutoff against an FMO control", "Simulated PBMC, 12,000 events")
        t = span(frame, 12, 48)
        q = span(frame, 62, 90)
        poly = LYMPH_LOOSE + (LYMPH_HOME - LYMPH_LOOSE) * t
        lymph = inside(poly, f, s)
        tcell = lymph & (cd3 > 0.55)
        helper = tcell & (cd4 > 0.55)
        cut = cut_start + (cut_end - cut_start) * q
        leak = float(np.mean(background > LOGICLE.inverse(cut)))
        memory = helper & (pbmc["ccr7"] > LOGICLE.inverse(cut))

        c.text(ax1, 74, "FSC-A × SSC-A", 13, INK, 600)
        c.rect(ax1, ay, aw, ah, fill=PLOT)
        axes(c, ax1, ay, aw, ah, "FSC-A", "SSC-A", False, False)
        c.paste(base, ax1, ay)
        c.rect(ax1, ay, aw, ah, outline=EDGE)
        gate_shape(c, poly, ax1, ay, aw, ah, 4 if 8 <= frame < 54 else -1)
        if 4 <= frame < 58:
            cursor(c, ax1 + poly[4, 0] * aw + 1, ay + (1 - poly[4, 1]) * ah + 1)

        # CCR7 histogram on the live CD4+ subset, with the FMO tube behind it.
        c.text(ax2, 74, "CCR7 on CD4+ T cells", 13, INK, 600)
        c.rect(ax2, ay, aw, ah, fill=PLOT)
        axes(c, ax2, ay, aw, ah, "CCR7 BV605", "Share of peak", True, None)
        edges = np.linspace(0, 1, 121)
        for values, color, alpha in ((fmo["ccr7"][fmo_cd4], MUTE, 0.32), (pbmc["ccr7"][helper], BRAND, 0.24)):
            hist = np.histogram(np.clip(LOGICLE(values), 0, 1), edges)[0].astype(float)
            hist = np.convolve(hist, np.hanning(9) / np.hanning(9).sum(), "same")
            hist *= (0.78 if color == BRAND else 0.66) / hist.max()
            pts = [(ax2 + (i + 0.5) / 120 * aw, ay + ah - v * ah) for i, v in enumerate(hist)]
            c.wash([(ax2, ay + ah), *pts, (ax2 + aw, ay + ah)], color, alpha)
            c.line(pts, color, 1.7)
        px = ax2 + cut * aw
        c.line([(px, ay + 1), (px, ay + ah - 1)], GATE, 2)
        c.dot(px, ay + ah * 0.5, 5, mix(PLOT, GATE, 0.45), GATE, 1.8)
        c.rect(ax2, ay, aw, ah, outline=EDGE)
        for i, (name, color) in enumerate((("Stained sample", BRAND), ("FMO control", MUTE))):
            c.line([(ax2 + aw - 110, ay + 18 + 17 * i), (ax2 + aw - 97, ay + 18 + 17 * i)], color, 2.4)
            c.text(ax2 + aw - 91, ay + 22 + 17 * i, name, 11.5, TEXT)
        if 58 <= frame < 96:
            cursor(c, px + 1, ay + ah * 0.5 + 1)

        # Live cascade.
        x0, bw = 716, 220
        c.text(x0, 74, "% of parent", 13, INK, 600)
        rows = [
            ("Lymphocytes", lymph.sum(), lymph.mean()),
            ("T cells", tcell.sum(), tcell.sum() / lymph.sum()),
            ("CD4+ T", helper.sum(), helper.sum() / tcell.sum()),
            ("CCR7+", memory.sum(), memory.sum() / helper.sum()),
        ]
        for i, (name, n, share) in enumerate(rows):
            y = 103 + i * 52
            c.text(x0, y, name, 13.5, TEXT, 500)
            c.mono(x0 + bw, y, f"{share * 100:.1f}%", 16, GATE, 600, "rs")
            c.rect(x0, y + 8, bw, 5, fill=LINE, radius=2.5)
            c.rect(x0, y + 8, max(6, bw * share), 5, fill=GATE, radius=2.5)
            c.mono(x0, y + 27, f"{n:,} events", 11, MUTE)
        ok = leak <= 0.01
        c.line([(x0, 306), (x0 + bw, 306)], EDGE)
        c.text(x0, 332, "FMO events above cutoff", 13.5, TEXT, 500)
        c.mono(x0, 367, f"{leak * 100:.1f}%", 29, SUCCESS if ok else AMBER, 600)
        c.text(x0, 392, "Within the 1% limit" if ok else "Above the 1% limit", 13, SUCCESS if ok else AMBER, 500)
        c.line([(24, 476), (W - 24, 476)], LINE)
        c.mono(24, 504, "flowcyto gate sample_comp.fcs --fmo FMO_CCR7_BV605.fcs --workspace study.flowcyto.json --json", 12.5, TEXT)
        yield c


# ---------------------------------------------------------------------------
# Clip 2: spectral unmixing with an autofluorescence endmember
# ---------------------------------------------------------------------------


def simulated_signatures() -> tuple[list[str], np.ndarray]:
    """Seven emission signatures across 78 virtual detectors in five laser blocks."""
    blocks = [(355, 16, 370), (405, 18, 420), (488, 16, 500), (561, 16, 570), (640, 12, 655)]
    dyes = [("BUV395", 355, 395, 22), ("BV421", 405, 421, 24), ("FITC", 488, 520, 26), ("PE", 561, 577, 27), ("PE-Cy7", 561, 781, 36), ("APC", 640, 661, 28)]
    cols = []
    for _, excitation, peak, width in dyes:
        parts = []
        for laser, n, lo in blocks:
            nm = np.linspace(lo, 830, n)
            drive = math.exp(-(((laser - excitation) / 62) ** 2)) + 0.035
            side = np.where(nm < peak, width * 0.62, width * 1.25)
            parts.append(drive * (np.exp(-0.5 * ((nm - peak) / side) ** 2) + 0.14 * np.exp(-0.5 * ((nm - peak - 55) / 42) ** 2)))
        cols.append(np.concatenate(parts))
    af = []
    for laser, n, lo in blocks:
        nm = np.linspace(lo, 830, n)
        af.append({355: 0.8, 405: 1.0, 488: 0.62, 561: 0.26, 640: 0.1}[laser] * np.exp(-0.5 * ((nm - 525) / np.where(nm < 525, 62, 105)) ** 2))
    cols.append(np.concatenate(af))
    m = np.array(cols).T
    return [d[0] for d in dyes] + ["AF"], m / m.max(0)


def clip_spectral():
    names, m = simulated_signatures()
    assert m.shape == (78, 7)
    r = np.random.default_rng(78)
    truth = np.array([4200, 5200, 2400, 6800, 3300, 4600, 3000.0])
    mu = m @ truth
    event = mu + np.sqrt(24**2 + 0.9 * mu) * r.normal(size=78)
    without, *_ = np.linalg.lstsq(m[:, :6], event, rcond=None)
    full, *_ = np.linalg.lstsq(m, event, rcond=None)
    ols = {bool(s["af"]): s["meanRms"] for s in BENCH["spectral"]["solvers"] if s["solver"] == "OLS"}
    s8 = AUDIT["pr5_bd_facsdiscover_s8_7x78_spectral"]["post_fix"]
    cond = (s8["real_20250815_wsp"]["condition_number"], s8["real_20250307_wsp"]["condition_number"])
    aurora = AUDIT["test_d_aurora_spectral_and_p1_1"]["post_fix"]["aurora_10k_ols_mean_rms_residual"]
    rms_off = float(np.sqrt(np.mean((event - m[:, :6] @ without) ** 2)))

    px, pw = 82, 556
    step = pw / 78
    for frame in range(100):
        c = Canvas()
        header(c, "Give autofluorescence its own endmember and the residual collapses", "Simulated event, 78 detectors")
        t = span(frame, 24, 58)
        # Refit the dyes for the share of AF admitted so far, so each frame is a real least-squares solution.
        af = full[6] * t
        dyes, *_ = np.linalg.lstsq(m[:, :6], event - m[:, 6] * af, rcond=None)
        fit = m[:, :6] @ dyes + m[:, 6] * af
        res = event - fit
        rms = float(np.sqrt(np.mean(res**2)))

        c.text(px, 72, "Reference signatures", 13, INK, 600)
        for i, name in enumerate(names):
            y = 82 + i * 17
            shown = 1 if i < 6 else t
            c.text(px - 9, y + 12, name, 11.5, TEXT if shown > 0.5 else mix(BG, MUTE, 0.7), 500, anchor="rs")
            for d in range(78):
                lit = mix(PLOT, TEAL if i == 6 else BRAND, float(m[d, i]) ** 0.75 * shown)
                c.rect(px + d * step, y, step - 0.5, 15, fill=lit)
        if t < 0.04:
            c.text(px + pw / 2, 82 + 6 * 17 + 12, "not extracted", 11.5, MUTE, 400, anchor="ms")

        top, ph = 238, 138
        c.text(px, 226, "Measured spectrum and unmixed fit", 13, INK, 600)
        c.rect(px, top, pw, ph, fill=PLOT)
        ymax = 9400
        for v in (0, 4000, 8000):
            y = top + ph - v / ymax * ph
            c.line([(px, y), (px + pw, y)], GRID)
            c.mono(px - 7, y, "0" if v == 0 else f"{v // 1000}k", 10, MUTE, anchor="rm")
        xs = [px + (d + 0.5) * step for d in range(78)]
        af_pts = [(x, top + ph - max(0, v) / ymax * ph) for x, v in zip(xs, m[:, 6] * af)]
        if t > 0.02:
            c.wash([(xs[0], top + ph), *af_pts, (xs[-1], top + ph)], TEAL, 0.26)
            c.line(af_pts, TEAL, 1.4)
        c.line([(x, top + ph - max(0, v) / ymax * ph) for x, v in zip(xs, fit)], INK, 1.8)
        for x, v in zip(xs, event):
            c.dot(x, top + ph - max(0, v) / ymax * ph, 2.5, PLOT, BRAND, 1.3)
        c.rect(px, top, pw, ph, outline=EDGE)
        c.dot(px + pw - 196, 222, 2.7, PLOT, BRAND, 1.3)
        c.text(px + pw - 189, 226, "Measured", 11.5, TEXT)
        c.line([(px + pw - 120, 222), (px + pw - 107, 222)], INK, 1.8)
        c.text(px + pw - 102, 226, "Fit", 11.5, TEXT)
        c.line([(px + pw - 66, 222), (px + pw - 53, 222)], TEAL, 1.8)
        c.text(px + pw - 48, 226, "AF part", 11.5, TEXT)

        mid, half, rmax = 431, 27, 2500
        c.text(px, 397, "Residual per detector", 13, INK, 600)
        c.line([(px, mid), (px + pw, mid)], EDGE)
        for v, label in ((2000, "+2k"), (0, "0"), (-2000, "-2k")):
            c.mono(px - 7, mid - v / rmax * half, label, 10, MUTE, anchor="rm")
        for x, v in zip(xs, res):
            top_y = mid - min(1, max(-1, v / rmax)) * half
            c.rect(x - step * 0.34, min(mid, top_y), step * 0.68, max(0.7, abs(mid - top_y)), fill=GATE)

        x0, bw = 676, 260
        c.text(x0, 72, "RMS residual, this event", 13, INK, 600)
        color = mix(GATE, SUCCESS, t)
        c.mono(x0, 116, f"{rms:,.0f}", 40, color, 600)
        c.rect(x0, 130, bw, 6, fill=LINE, radius=3)
        c.rect(x0, 130, max(6, bw * rms / rms_off), 6, fill=color, radius=3)
        c.text(x0, 158, "AF endmember on" if t > 0.5 else "AF endmember off", 13, TEAL if t > 0.5 else MUTE, 500)
        c.line([(x0, 180), (x0 + bw, 180)], EDGE)
        c.text(x0, 206, "Benchmark results", 13, INK, 600)
        facts = [
            (f"{ols[False]:.1f} to {ols[True]:.1f}", "OLS RMS without and with AF,", f"{BENCH['spectral']['events']:,} events on {BENCH['spectral']['detectors']} synthetic detectors"),
            (f"{cond[0]:.3f} and {cond[1]:.4f}", "Condition numbers of two 7 × 78", "BD FACSDiscover S8 models"),
            (f"{aurora:.1f}", "Mean OLS RMS residual,", "10,000 real Aurora events"),
        ]
        for i, (value, a, b) in enumerate(facts):
            y = 236 + i * 74
            c.mono(x0, y, value, 17, INK, 600)
            c.text(x0, y + 19, a, 12.5, MUTE)
            c.text(x0, y + 35, b, 12.5, MUTE)
        c.line([(24, 476), (W - 24, 476)], LINE)
        c.mono(24, 504, "flowcyto unmix aurora_sample.fcs --controls ./spectral_refs --method ols --autofluorescence", 12.5, TEXT)
        yield c


# ---------------------------------------------------------------------------
# Clip 3: PeacoQC-style QC, then UMAP and FlowSOM
# ---------------------------------------------------------------------------

CLUSTERS = [("CD4 T", "#38bdf8"), ("CD8 T", "#a3e635"), ("B cells", "#a78bfa"), ("NK", "#2dd4bf"), ("Monocytes", "#94a3b8")]


def train_som(features: np.ndarray, seed: int, side: int = 6, steps: int = 9000) -> np.ndarray:
    """Online self-organising map. Returns the winning node of every event."""
    r = np.random.default_rng(seed)
    code = features[r.choice(len(features), side * side, replace=False)].copy()
    gy, gx = np.divmod(np.arange(side * side), side)
    for i, k in enumerate(r.integers(0, len(features), steps)):
        f = i / steps
        win = int(np.argmin(((code - features[k]) ** 2).sum(1)))
        h = np.exp(-((gx - gx[win]) ** 2 + (gy - gy[win]) ** 2) / (2 * (2.2 * (1 - f) + 0.35) ** 2))
        code += (0.18 * (1 - f) + 0.02) * h[:, None] * (features[k] - code)
    return np.argmin(((features[:, None] - code[None]) ** 2).sum(2), 1)


def spanning_tree(points: np.ndarray) -> list[tuple[int, int]]:
    dist = ((points[:, None] - points[None]) ** 2).sum(2)
    tree, edges = [0], []
    while len(tree) < len(points):
        rest = [i for i in range(len(points)) if i not in tree]
        sub = dist[np.ix_(tree, rest)]
        a, b = np.unravel_index(sub.argmin(), sub.shape)
        edges.append((tree[a], rest[b]))
        tree.append(rest[b])
    return edges


def clip_qc():
    d = simulate_pbmc(20)
    n, bins = len(d["cluster"]), 80
    r = np.random.default_rng(3)
    time_bin = r.permutation(np.repeat(np.arange(bins), n // bins))
    bad = np.arange(48, 54)
    # Equal-event bins: a clog makes the same 150 events take longer, so the rate drops.
    rate = 1200 * np.exp(0.024 * r.normal(size=bins))
    rate[bad] *= np.array([0.62, 0.45, 0.38, 0.41, 0.5, 0.66])
    logs = np.log(rate)
    scale = max(1.4826 * np.median(np.abs(logs - np.median(logs))), 0.02)
    flagged = np.abs(logs - np.median(logs)) / scale > 6
    assert flagged.sum() == 6 and np.array_equal(np.flatnonzero(flagged), bad)
    event_bad = flagged[time_bin]
    good = 1 - event_bad.mean()
    # During the clog, signal drifts and events smear away from their population.
    u1, u2 = d["u1"].copy(), d["u2"].copy()
    u1[event_bad] += r.normal(0, 0.075, event_bad.sum())
    u2[event_bad] += r.normal(0, 0.075, event_bad.sum())
    cells = d["cluster"] < 5
    keep = cells & ~event_bad
    colors = np.array([rgb(x[1]) for x in CLUSTERS] + [(0, 0, 0)], float)
    grey = np.array(rgb(mix(PLOT, MUTE, 0.62)), float)
    features = np.stack([d["fsc"] / 262144, d["ssc"] / 262144, LOGICLE(d["cd3"]), LOGICLE(d["cd4"]), d["u1"], d["u2"]], 1)[keep]
    node = train_som(features, 5)
    ids = [k for k in range(36) if (node == k).sum() >= 15]
    pos = np.array([[d["u1"][keep][node == k].mean(), d["u2"][keep][node == k].mean()] for k in ids])
    count = np.array([(node == k).sum() for k in ids])
    kind = np.array([np.bincount(d["cluster"][keep][node == k], minlength=5).argmax() for k in ids])
    radius = 3 + 0.5 * np.sqrt(count)
    px, py, pw, ph = 62, 84, 874, 108
    qx, qy, qw, qh = 24, 250, 436, 212
    sx = 500
    place = pos * [qw, qh]
    for _ in range(300):  # push overlapping nodes apart
        for a in range(len(ids)):
            for b in range(a + 1, len(ids)):
                delta = place[b] - place[a] + 1e-6
                gap = np.hypot(*delta)
                want = radius[a] + radius[b] + 3.5
                if gap < want:
                    place[a] -= delta / gap * (want - gap) / 2
                    place[b] += delta / gap * (want - gap) / 2
        place = np.clip(place, 14, [qw - 14, qh - 14])
    edges = spanning_tree(pos)
    top = 1500

    for frame in range(112):
        c = Canvas()
        header(c, "Remove the clog first, then cluster what is left", "Simulated PBMC, 12,000 events")
        shown = min(bins, 10 + round((bins - 10) * min(1, frame / 34)))
        drop = span(frame, 46, 60)
        tint = span(frame, 62, 78)
        grow = span(frame, 76, 94)
        c.text(px, 72, "Flow rate, events per second", 13, INK, 600)
        seen = int(flagged[:shown].sum())
        if shown:
            note = "No bins flagged" if not seen else f"{seen} / {bins} bins flagged"
            c.text(W - 24, 72, f"{note}, {good * 100:.1f}% good" if shown == bins else note, 13, AMBER if seen else MUTE, 500, anchor="rs")
        c.rect(px, py, pw, ph, fill=PLOT)
        for v in (0, 500, 1000, 1500):
            y = py + ph - v / top * ph
            c.line([(px, y), (px + pw, y)], GRID)
            c.mono(px - 7, y, "0" if not v else f"{v / 1000:g}k", 10, MUTE, anchor="rm")
        bw = pw / bins
        for i in range(shown):
            hgt = rate[i] / top * ph
            color = mix(AMBER, PLOT, 0.68 * drop) if flagged[i] else mix(PLOT, BRAND, 0.72)
            c.rect(px + i * bw + 0.8, py + ph - hgt, bw - 1.6, hgt, fill=color)
        if shown < bins:
            c.line([(px + shown * bw, py), (px + shown * bw, py + ph)], INK, 1.2)
        c.rect(px, py, pw, ph, outline=EDGE)
        if drop > 0.5:
            c.text(px + 51 * bw, py + 22, "Excluded", 12, AMBER, 600, anchor="ms")
        c.text(px + pw / 2, py + ph + 18, "Acquisition order, 80 bins of 150 events", 11.5, TEXT, 500, anchor="ms")

        # Embedding: amber events come from the flagged bins.
        c.text(qx, 240, "UMAP", 13, INK, 600)
        arrived = cells & (time_bin < shown)
        clean = arrived & ~event_bad
        smear = arrived & event_bad & (r.random(n) > drop if 0 < drop < 1 else np.full(n, drop == 0))
        both = np.concatenate([np.flatnonzero(clean), np.flatnonzero(smear)])
        col = np.concatenate([grey + (colors[d["cluster"][clean]] - grey) * tint, np.tile(np.array(rgb(AMBER), float), (int(smear.sum()), 1))])
        c.text(qx + qw, 240, f"{len(both):,} cells", 12, MUTE, anchor="rs")
        c.rect(qx, qy, qw, qh, fill=PLOT)
        c.paste(scatter(u1[both], u2[both], qw, qh, col, 1.35), qx, qy)
        c.rect(qx, qy, qw, qh, outline=EDGE)
        if tint > 0.6:
            for (name, color), (lx, ly) in zip(CLUSTERS, ((0.12, 0.55), (0.72, 0.92), (0.1, 0.38), (0.93, 0.6), (0.56, 0.05))):
                c.text(qx + lx * qw, qy + (1 - ly) * qh, name, 12, color, 600, anchor="mm")

        c.text(sx, 240, "FlowSOM tree", 13, INK, 600)
        if grow > 0.5:
            c.text(sx + qw, 240, f"{len(CLUSTERS)} metaclusters, {len(ids)} nodes", 12, MUTE, anchor="rs")
        c.rect(sx, qy, qw, qh, fill=PLOT)
        for a, b in edges:
            if grow > 0.05:
                c.line([(sx + place[a][0], qy + qh - place[a][1]), (sx + place[b][0], qy + qh - place[b][1])], mix(PLOT, MUTE, 0.55 * grow), 1.1)
        for (x, y), rad, k in zip(place, radius, kind):
            if grow > 0.05:
                c.dot(sx + x, qy + qh - y, rad * grow, mix(PLOT, CLUSTERS[k][1], 0.42), CLUSTERS[k][1], 1.5)
        c.rect(sx, qy, qw, qh, outline=EDGE)
        if grow < 0.05:
            c.text(sx + qw / 2, qy + qh / 2, "Waiting for clean events" if drop < 1 else "Training", 13, MUTE, anchor="mm")
        c.line([(24, 484), (W - 24, 484)], LINE)
        c.mono(24, 510, "flowcyto qc *.fcs --min-good 0.85 --json", 12.5, TEXT)
        yield c


# ---------------------------------------------------------------------------
# Clip 4: FlowJo migration and verification
# ---------------------------------------------------------------------------

TERMINAL = [
    # (first frame, kind, text). Output comes from the CLI. Digests are cut with "…",
    # and the detail text after each PASS is left out.
    (-5, "cmd", "flowcyto migrate legacy.wsp --out study.flowcyto.json"),
    (16, "out", "Migrated wsp: 19 gates, 1 matrices -> study.flowcyto.json"),
    (60, "cmd", "flowcyto verify PBMC_Healthy_Donor1.fcs \\"),
    (71, "more", "  --workspace study.flowcyto.json --repeats 3"),
    (84, "pass", "[PASS] PBMC_Healthy_Donor1.fcs (50000 events, 19 gates)"),
    (86, "key", "  fileSha256:    e42a2a16a44acf92d3717488d147718c…"),
    (88, "key", "  datasetSha256: 40c12d382fa905fc72793470064629da…"),
    (90, "sha", "  recipeSha256:  8b1799bc4ee285d8ac6489a3b966bb29…"),
    (93, "ok", "  rawReplay:     PASS"),
    (95, "ok", "  repeat (3x):   PASS"),
    (97, "ok", "  workspaceJSON: PASS"),
    (99, "ok", "  gatingML 2.0:  PASS"),
]


def clip_migrate():
    parity = BENCH["cohort"]["gateParity"]
    samples = list(dict.fromkeys(g["sample"] for g in parity))
    by = {s: [g for g in parity if g["sample"] == s] for s in samples}
    exact = [g["wspDrift"] == 0 and g["orig"] == g["wsp"] for g in parity]
    assert len(parity) == 190 and all(exact) and len(samples) == 10
    conform = AUDIT["test_b_gatingml_2_0"]["post_fix"]["exact_match_masks_errata_corrected"]
    parts = AUDIT["test_c_wsp_and_reproducibility"]["post_fix"]
    ics, cytotrol = parts["8_color_ICS_vs_FlowKit"], parts["CytoTrol_v9_vs_CytoML"]
    tx, ty, tw = 24, 58, 536
    gx, gy, cell, pitch = 742, 104, 7.6, 10.2
    for frame in range(132):
        c = Canvas()
        header(c, "Move a FlowJo workspace over and check the counts match", "Simulated PBMC cohort, 10 samples")
        c.rect(tx, ty, tw, 402, fill=PANEL, outline=EDGE, radius=8)
        y = ty + 32
        for start, kind, text in TERMINAL:
            if frame < start:
                break
            if kind in ("cmd", "more"):
                typed = text[: round((frame - start + 1) * 4.2)]
                if kind == "cmd":
                    y += 14 if y > ty + 40 else 0
                    c.mono(tx + 18, y, "$", 12.5, MUTE)
                wide = c.mono(tx + 33, y, typed, 12.5, INK, 500)
                if len(typed) < len(text) and typed.strip():
                    c.rect(tx + 35 + wide, y - 11, 7, 14, fill=BRAND)
            else:
                color = {"pass": SUCCESS, "out": TEXT, "key": MUTE, "sha": TEAL, "ok": TEXT}[kind]
                c.mono(tx + 18, y, text, 12.5, color, 500 if kind in ("pass", "sha") else 400)
            y += 25

        done = min(190, max(0, round(190 * (frame - 28) / 30)))
        c.text(584, 72, "Event counts after the .wsp round trip", 13, INK, 600)
        for i, s in enumerate(samples):
            cy = gy + i * 13.4
            name = s.replace(".fcs", "").replace("PBMC_", "").replace("_", " ")
            c.text(gx - 10, cy + 8, name, 11, MUTE, anchor="rs")
            for j in range(len(by[s])):
                hit = i * 19 + j < done
                c.rect(gx + j * pitch, cy, cell, cell, fill=BRAND if hit else LINE, radius=1.5)
        c.text(gx, 96, "19 gates per sample", 11, MUTE)
        c.mono(584, 282, f"{done} / 190", 30, SUCCESS if done == 190 else INK, 600)
        c.text(584, 303, "gates with identical event counts", 13, TEXT)

        rows = [
            (conform.replace("/", " / "), "Gating-ML 2.0 conformance masks"),
            (f"{ics['median_f1']:.1f}", f"median F1, {ics['n_gates_compared']} ICS gates vs FlowKit"),
            (f"{cytotrol['median_f1']:.4f}", f"median F1, {cytotrol['n_gates_compared']} CytoTrol v9 gates vs CytoML"),
        ]
        head = span(frame, 58, 66)
        if head > 0.02:
            c.line([(584, 324), (W - 24, 324)], mix(BG, EDGE, head))
            c.text(584, 350, "Independent conformance tests", 13, mix(BG, INK, head), 600)
        for i, (value, label) in enumerate(rows):
            a = span(frame, 64 + 7 * i, 72 + 7 * i)
            if a > 0.02:
                c.mono(584, 381 + i * 31, value, 16, mix(BG, INK, a), 600)
                c.text(672, 380 + i * 31, label, 12.5, mix(BG, TEXT, a))
        c.line([(24, 484), (W - 24, 484)], LINE)
        c.text(24, 510, "Compare 3 to 5 of your own samples with a FlowJo export before you switch a study.", 13, MUTE)
        yield c


# ---------------------------------------------------------------------------
# Output
# ---------------------------------------------------------------------------

CLIPS = {
    "gating": ("demo-live-gating-fmo.webp", clip_gating, 22),
    "spectral": ("demo-spectral-unmixing-af.webp", clip_spectral, 24),
    "qc": ("demo-peacoqc-umap-flowsom.webp", clip_qc, 24),
    "migrate": ("demo-wsp-migration-verify.webp", clip_migrate, 30),
}


def render(key: str, sheets: Path | None) -> str:
    name, clip, hold = CLIPS[key]
    frames = [c.finish(f"{name} frame {i}") for i, c in enumerate(clip())]
    durations = [round(1000 / FPS)] * len(frames)
    durations[-1] += round(1000 * hold / FPS)
    path = OUT_DIR / name
    for quality in (86, 80, 74, 66, 58):
        # Pillow repeats animated WebP forever unless told otherwise.
        frames[0].save(path, save_all=True, append_images=frames[1:], duration=durations, quality=quality, method=4)
        if path.stat().st_size <= MAX_BYTES:
            break
    else:
        raise RuntimeError(f"{name} is over the size limit at the lowest quality")
    frames[-1].save(path.with_name(path.stem + "-still.webp"), quality=88, method=6)
    if sheets:
        sheets.mkdir(parents=True, exist_ok=True)
        with Image.open(path) as made:  # read back the encoded file, not the source frames
            picks = [round(i * (made.n_frames - 1) / 5) for i in range(6)]
            sheet = Image.new("RGB", (2 * W + 12, 3 * H + 24), "#3f3f46")
            for i, p in enumerate(picks):
                made.seek(p)
                sheet.paste(made.convert("RGB"), ((i % 2) * (W + 12), (i // 2) * (H + 12)))
            sheet.save(sheets / f"{path.stem}-contact.png")
    size = path.stat().st_size / 1024 / 1024
    return f"{name}: {len(frames)} frames, {sum(durations) / 1000:.1f} s, quality {quality}, {size:.2f} MiB"


def main() -> None:
    ap = argparse.ArgumentParser(description="Render the guidebook's animated WebP clips.")
    ap.add_argument("--only", nargs="+", choices=CLIPS, default=list(CLIPS))
    ap.add_argument("--sheets", type=Path, help="directory for 6-frame contact sheets")
    args = ap.parse_args()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    with ProcessPoolExecutor(len(args.only)) as pool:
        for line in pool.map(render, args.only, [args.sheets] * len(args.only)):
            print(line, flush=True)


if __name__ == "__main__":
    main()
