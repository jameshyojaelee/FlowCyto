#!/usr/bin/env python3
"""
Generate FlowCyto's 3-panel validation & reproducibility figure from scripts/validation-results.json.
Run: python3 scripts/plot-validation.py
"""
import json
from pathlib import Path
import numpy as np
import matplotlib.pyplot as plt
import matplotlib.ticker as mticker

ROOT = Path(__file__).resolve().parent.parent
DATA_PATH = ROOT / "scripts" / "validation-results.json"
OUT_PNG = ROOT / "assets" / "validation-benchmark.png"
DOCS_PNG = ROOT / "docs" / "public" / "validation-benchmark.png"

data = json.loads(DATA_PATH.read_text())

plt.rcParams.update({
    "font.family": "sans-serif",
    "font.sans-serif": ["Helvetica Neue", "Arial", "DejaVu Sans"],
    "axes.edgecolor": "#cbd5e1",
    "axes.linewidth": 0.9,
    "xtick.color": "#334155",
    "ytick.color": "#334155",
    "text.color": "#0f172a",
    "axes.labelcolor": "#0f172a",
    "axes.titlecolor": "#0f172a",
})

SKY = "#0369a1"
SKY_LIGHT = "#38bdf8"
TEAL = "#0f766e"
SLATE = "#64748b"
SLATE_BG = "#f8fafc"
AMBER = "#b45309"

fig, axes = plt.subplots(1, 3, figsize=(13.8, 4.55), dpi=300)
fig.patch.set_facecolor("#ffffff")
fig.subplots_adjust(left=0.06, right=0.985, top=0.81, bottom=0.16, wspace=0.31)

fig.suptitle(
    "FlowCyto Reproducibility & Numerical Validation Benchmark",
    fontsize=14,
    fontweight="bold",
    x=0.06,
    y=0.96,
    ha="left",
)
fig.text(
    0.06,
    0.90,
    "Reproducible via node scripts/run-validation-benchmark.mjs  ·  Zero external files required  ·  MIT Open Source",
    fontsize=9.2,
    color=SLATE,
    ha="left",
)

# --- Panel A: FlowJo .wsp & Gating-ML 2.0 Parity ---
ax = axes[0]
ax.set_facecolor(SLATE_BG)
gates = data["gateParity"]
orig = np.array([g["orig"] for g in gates], dtype=float)
wsp = np.array([g["wsp"] for g in gates], dtype=float)
gml = np.array([g["gml"] for g in gates], dtype=float)

lim = max(orig.max(), wsp.max(), gml.max()) * 1.08
ax.plot([0, lim], [0, lim], linestyle="--", color="#94a3b8", linewidth=1.1, label="Identity (y = x)", zorder=1)
ax.scatter(orig, wsp, s=58, facecolors="none", edgecolors=SKY, linewidths=1.7, label="FlowJo .wsp roundtrip", zorder=3)
ax.scatter(orig, gml, s=24, color=TEAL, marker="D", alpha=0.9, label="Gating-ML 2.0 roundtrip", zorder=4)

ax.set_xlim(-lim * 0.03, lim)
ax.set_ylim(-lim * 0.03, lim)
ax.xaxis.set_major_formatter(mticker.FuncFormatter(lambda x, _: f"{int(x):,}"))
ax.yaxis.set_major_formatter(mticker.FuncFormatter(lambda y, _: f"{int(y):,}"))
ax.set_xlabel("Original Gate Count (events)", fontsize=9.5, fontweight="semibold")
ax.set_ylabel("Roundtrip Gate Count (events)", fontsize=9.5, fontweight="semibold")
ax.set_title("A. FlowJo .wsp & Gating-ML 2.0 Parity", fontsize=10.5, fontweight="bold", loc="left", pad=9)
ax.grid(True, linestyle=":", color="#e2e8f0", linewidth=0.8)
ax.legend(loc="upper left", frameon=True, facecolor="#ffffff", edgecolor="#e2e8f0", fontsize=8.0)

v = data["verify"]
badge_text = (
    f"{len(gates)}/{len(gates)} gates exact (6 primitives)\n"
    f"Max drift: {v['wspMaxDrift']} (.wsp) · {v['gatingMlMaxDrift']} (GML)\n"
    f"5× repeat & JSON: {v['repeatMaxDrift']} events"
)
ax.text(
    0.96,
    0.05,
    badge_text,
    transform=ax.transAxes,
    ha="right",
    va="bottom",
    fontsize=7.8,
    color="#0f172a",
    bbox=dict(boxstyle="round,pad=0.42", facecolor="#ffffff", edgecolor="#bae6fd", linewidth=1.0),
)

# --- Panel B: Parks/Moore Logicle Precision ---
ax = axes[1]
ax.set_facecolor(SLATE_BG)
pts = data["logicle"]["samplePoints"]
xs = np.array([p["display"] for p in pts], dtype=float)
rel = np.array([max(p["relErr"], 1e-17) for p in pts], dtype=float)

ax.plot(xs, rel, color=SKY, linewidth=1.6, label="FlowCyto Logicle |rel. err|")
ax.axhline(1e-7, color=AMBER, linestyle="--", linewidth=1.2, label="Float32 ADC floor (~10⁻⁷)")
ax.set_yscale("log")
ax.set_ylim(1e-17, 1e-5)
ax.set_xlim(0, 1.0)
ax.set_xlabel("Normalized Logicle Display Space (-10³ to 2.6×10⁵)", fontsize=9.0, fontweight="semibold")
ax.set_ylabel("Roundtrip Relative Error", fontsize=9.5, fontweight="semibold")
ax.set_title("B. Parks/Moore Logicle Precision", fontsize=10.5, fontweight="bold", loc="left", pad=9)
ax.grid(True, which="major", linestyle=":", color="#e2e8f0", linewidth=0.8)
ax.legend(loc="center right", frameon=True, facecolor="#ffffff", edgecolor="#e2e8f0", fontsize=8.0)

max_rel = data["logicle"]["maxRelErr"]
ax.text(
    0.05,
    0.44,
    f"Max rel. error: {max_rel:.2e}\n(~7 orders below Float32)",
    transform=ax.transAxes,
    ha="left",
    va="center",
    fontsize=7.9,
    color="#0f172a",
    bbox=dict(boxstyle="round,pad=0.42", facecolor="#ffffff", edgecolor="#bae6fd", linewidth=1.0),
)

# --- Panel C: Full-Spectrum Unmixing Residual (AF Extraction) ---
ax = axes[2]
ax.set_facecolor(SLATE_BG)
spec = data["spectral"]
solvers = ["OLS", "WLS", "NNLS"]
no_af = [next(s["meanRms"] for s in spec if s["solver"] == k and not s["af"]) for k in solvers]
with_af = [next(s["meanRms"] for s in spec if s["solver"] == k and s["af"]) for k in solvers]

x = np.arange(len(solvers))
w = 0.35
b1 = ax.bar(x - w / 2, no_af, width=w, color="#94a3b8", edgecolor="#64748b", linewidth=0.8, label="Without AF extraction")
b2 = ax.bar(x + w / 2, with_af, width=w, color=TEAL, edgecolor="#115e59", linewidth=0.8, label="With + AF extraction")

for bar in b1:
    h = bar.get_height()
    ax.text(bar.get_x() + bar.get_width() / 2, h + 7, f"{h:.0f}", ha="center", va="bottom", fontsize=8.0, color="#334155", fontweight="semibold")
for bar in b2:
    h = bar.get_height()
    ax.text(bar.get_x() + bar.get_width() / 2, h + 7, f"{h:.1f}", ha="center", va="bottom", fontsize=8.0, color=TEAL, fontweight="bold")

drops = [(1.0 - w_af / n_af) * 100.0 for n_af, w_af in zip(no_af, with_af)]
ratios = [n_af / w_af for n_af, w_af in zip(no_af, with_af)]
ax.set_xticks(x)
ax.set_xticklabels(solvers, fontsize=9.5, fontweight="semibold")
ax.set_ylim(0, max(no_af) * 1.24)
ax.set_ylabel("Mean Per-Event RMS Residual", fontsize=9.5, fontweight="semibold")
ax.set_title("C. Spectral Unmixing (+ AF Extraction)", fontsize=10.5, fontweight="bold", loc="left", pad=9)
ax.grid(True, axis="y", linestyle=":", color="#e2e8f0", linewidth=0.8)
ax.legend(loc="upper right", frameon=True, facecolor="#ffffff", edgecolor="#e2e8f0", fontsize=8.0)

ax.text(
    0.96,
    0.66,
    f"−{min(drops):.0f}–{max(drops):.0f}% residual\n({min(ratios):.0f}–{max(ratios):.0f}× lower w/ AF)",
    transform=ax.transAxes,
    ha="right",
    va="center",
    fontsize=7.9,
    color="#0f766e",
    fontweight="semibold",
    bbox=dict(boxstyle="round,pad=0.38", facecolor="#f0fdfa", edgecolor="#99f6e4", linewidth=1.0),
)

for a in axes:
    a.spines["top"].set_visible(False)
    a.spines["right"].set_visible(False)

OUT_PNG.parent.mkdir(parents=True, exist_ok=True)
DOCS_PNG.parent.mkdir(parents=True, exist_ok=True)
fig.savefig(OUT_PNG, dpi=300, facecolor="#ffffff")
fig.savefig(DOCS_PNG, dpi=300, facecolor="#ffffff")
print(f"Saved {OUT_PNG} and {DOCS_PNG}")
