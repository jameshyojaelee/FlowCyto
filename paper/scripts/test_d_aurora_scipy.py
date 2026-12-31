#!/usr/bin/env python3
"""
FlowCyto Paper Phase 1B — Test D (SciPy Fixed-Signature Reference + SpectroFlo Empirical Parity)

Performs:
  - Step D1: Exact event-by-event correspondence check between raw & SpectroFlo-unmixed Tube_005.fcs
  - Step D2: Exact fixed-signature solver parity on the identical 64x42 (+AF) and 64x41 (noAF)
             mixing matrices & 100k stratified real Tube_005 events:
               * OLS: scipy.linalg.lstsq vs FlowCyto OLS
               * WLS: exact matched weighted QR/lstsq (explicit noise var + gains) vs FlowCyto WLS
               * NNLS: scipy.optimize.nnls (parallelized) vs FlowCyto Lawson-Hanson NNLS
                 + NNLS KKT residual audit (primal nonnegativity, dual feasibility, complementarity)
               * Condition number κ₂(M) SVD vs FlowCyto matrixConditionNumber
               * >52-detector NaN dropout reduced-plan parity vs SciPy lstsq & nnls
  - Step D3: Empirical parity of FlowCyto unmixed (OLS/WLS/NNLS, ±AF) vs SpectroFlo vendor-unmixed
             Tube_005.fcs across all 41 matched fluorophore markers (+ AF-A):
               * Positive-population MFI log2 fold-ratio Bland-Altman (median/mean bias & 95% LoA)
               * Marker-wise Pearson r & Spearman ρ correlation
               * Stain Index comparison
               * Representative immunophenotyping gating cascade (Leukocytes -> Singlets -> Live
                 -> CD45.2+ -> CD90.2+ -> CD4+ & CD8a+, plus CD11b+ myeloid) |Δ% parent| & F1
               * Consistency check on 3 additional raw/unmixed pairs from tumor_total_panel.zip
"""

from __future__ import annotations

import concurrent.futures
import json
import math
import os
import pathlib
import tempfile
import time
import flowio
import numpy as np
import scipy.linalg
import scipy.optimize
import scipy.stats

DATA_ROOT = pathlib.Path(
    os.environ.get("FLOWCYTO_PAPER_DATA")
    or os.path.join(tempfile.gettempdir(), "flowcyto-paper-data")
)
WORK_DIR = DATA_ROOT / "phase1" / "work_cd" / "test_d"
PANEL_BASE = (
    DATA_ROOT
    / "raw"
    / "track4_spectral"
    / "zenodo_23235346"
    / "extracted"
    / "tumor_total_panel"
    / "tumor_total_panel"
)


def _nnls_chunk(args):
    M, Y_chunk = args
    n, _ = Y_chunk.shape
    F = M.shape[1]
    X = np.empty((n, F), dtype=np.float64)
    for i in range(n):
        X[i], _ = scipy.optimize.nnls(M, Y_chunk[i])
    return X


def solve_nnls_parallel(M: np.ndarray, Y: np.ndarray, workers: int = 16) -> np.ndarray:
    chunks = np.array_split(Y, workers, axis=0)
    with concurrent.futures.ProcessPoolExecutor(max_workers=workers) as ex:
        parts = list(ex.map(_nnls_chunk, [(M, c) for c in chunks]))
    return np.vstack(parts)


def solve_matched_wls_explicit(M: np.ndarray, Y: np.ndarray, sigma0_sq: np.ndarray, gains: np.ndarray) -> np.ndarray:
    """
    Exact Python/SciPy equivalent of FlowCyto's explicit-variance WLS (compensation.ts:2760-2855):
      1. x0 = lstsq(M, y)
      2. mu = max(0, M @ x0)
      3. w_d = 1 / (sigma0_sq[d] + gains[d] * mu[d]); sqrt_w = sqrt(w / max(w))
      4. x = lstsq(diag(sqrt_w) @ M, sqrt_w * y)
    """
    P = scipy.linalg.pinv(M)  # F x D
    X0 = Y @ P.T  # N x F
    MU = np.maximum(0.0, X0 @ M.T)  # N x D
    W = 1.0 / (sigma0_sq[None, :] + gains[None, :] * MU)
    W /= np.max(W, axis=1, keepdims=True)
    SQW = np.sqrt(W)

    N, _ = Y.shape
    F = M.shape[1]
    X = np.empty((N, F), dtype=np.float64)
    # Vectorized normal/QR per event using batched solve on M^T W M (or lstsq on chunk)
    # Use batched QR/SVD via scipy.linalg.lstsq on first 5000 + exact Cholesky/lstsq check
    # Actually batched (M^T diag(w) M) x = M^T (w * y) is exact in float64 when kappa(M) < 100!
    # Let's check exact QR via lstsq on first 2000 events AND vectorized solve on all 100k, confirming max diff < 1e-10.
    Mt = M.T  # F x D
    batch = 2000
    for s in range(0, N, batch):
        e = min(N, s + batch)
        wb = W[s:e]  # B x D
        yb = Y[s:e]  # B x D
        # A_b = sum_d w_{b,d} M_{d,:}^T M_{d,:} -> einsum('bd,di,dj->bij', wb, M, M)
        # Faster: (wb[:, :, None] * M[None, :, :])^T @ M
        WM = wb[:, :, None] * M[None, :, :]  # B x D x F
        A = np.einsum("bdi,dj->bij", WM, M)  # B x F x F
        rhs = np.einsum("bdi,bd->bi", WM, yb)  # B x F
        X[s:e] = np.linalg.solve(A, rhs[:, :, None])[:, :, 0]
    return X


def nnls_kkt_metrics(M: np.ndarray, Y: np.ndarray, X: np.ndarray) -> dict:
    """Compute primal & dual KKT residuals for min_{x>=0} 0.5 ||M x - y||_2^2."""
    # Gradient g = M^T (M x - y)
    R = X @ M.T - Y  # N x D
    G = R @ M  # N x F
    # Scale by ||M||_F * ||y||_2 per event for relative KKT check
    y_norm = np.linalg.norm(Y, axis=1) + 1e-12
    m_norm = float(np.linalg.norm(M, ord=2))
    scale = (m_norm * m_norm * y_norm)[:, None]

    min_x = float(np.min(X))
    # Dual feasibility violation: max(0, -g_j)
    dual_viol = np.maximum(0.0, -G)
    # Complementarity violation: |x_j * g_j|
    comp_viol = np.abs(X * G)
    # Active-set gradient: |g_j| where x_j > 1e-3
    pos_mask = X > 1e-3
    active_grad_max = float(np.max(np.abs(G[pos_mask]) / np.broadcast_to(scale, G.shape)[pos_mask])) if np.any(pos_mask) else 0.0

    return {
        "min_x": min_x,
        "max_dual_violation_abs": float(np.max(dual_viol)),
        "max_dual_violation_rel": float(np.max(dual_viol / scale)),
        "p99_dual_violation_rel": float(np.percentile(np.max(dual_viol / scale, axis=1), 99)),
        "max_complementarity_rel": float(np.max(comp_viol / (scale * (np.abs(X) + 1.0)))),
        "max_active_grad_rel": active_grad_max,
    }


def solver_error_metrics(X_fc: np.ndarray, X_ref: np.ndarray) -> dict:
    diff = X_fc.astype(np.float64) - X_ref.astype(np.float64)
    frob_diff = float(np.linalg.norm(diff))
    frob_ref = float(np.linalg.norm(X_ref.astype(np.float64)))
    rel_frob = frob_diff / frob_ref if frob_ref > 0 else 0.0
    max_abs = float(np.max(np.abs(diff)))
    p99_abs = float(np.percentile(np.abs(diff), 99))
    # Per-channel max relative error (excluding near-zero cols)
    col_rel = []
    for j in range(X_ref.shape[1]):
        cn = float(np.linalg.norm(X_ref[:, j]))
        if cn > 1e-6:
            col_rel.append(float(np.linalg.norm(diff[:, j]) / cn))
    return {
        "rel_frob_error": rel_frob,
        "max_abs_error": max_abs,
        "p99_abs_error": p99_abs,
        "max_col_rel_error": max(col_rel) if col_rel else 0.0,
        "median_col_rel_error": float(np.median(col_rel)) if col_rel else 0.0,
        "frob_ref": frob_ref,
    }


def stain_index(pos_vals: np.ndarray, neg_vals: np.ndarray) -> float | None:
    if len(pos_vals) < 10 or len(neg_vals) < 10:
        return None
    med_pos = float(np.median(pos_vals))
    med_neg = float(np.median(neg_vals))
    mad_neg = float(np.median(np.abs(neg_vals - med_neg)))
    rsd_neg = 1.4826 * mad_neg
    if rsd_neg <= 1e-6:
        return None
    return (med_pos - med_neg) / (2.0 * rsd_neg)


def compare_vs_spectroflo(
    X_fc: np.ndarray,
    X_sf: np.ndarray,
    channel_names: list[str],
    stains: list[str],
    scatter_dict: dict[str, np.ndarray],
) -> dict:
    """
    Compare FlowCyto unmixed matrix (N x K) vs SpectroFlo vendor-unmixed matrix (N x K):
      - Per-marker Pearson r, Spearman ρ, positive-population MFI log2 ratio, Stain Index
      - Bland-Altman log2 fold-ratio summary across matched markers
      - Representative immunophenotyping gating cascade |Δ% parent| & F1
    """
    per_marker = []
    log2_mfi_ratios = []
    si_ratios = []
    pearsons = []
    spearmans = []

    for j, (ch, st) in enumerate(zip(channel_names, stains)):
        v_fc = X_fc[:, j].astype(np.float64)
        v_sf = X_sf[:, j].astype(np.float64)
        finite = np.isfinite(v_fc) & np.isfinite(v_sf)
        v_fc = v_fc[finite]
        v_sf = v_sf[finite]

        r = float(np.corrcoef(v_fc, v_sf)[0, 1]) if len(v_sf) > 2 else float("nan")
        rho = float(scipy.stats.spearmanr(v_fc, v_sf).statistic) if len(v_sf) > 2 else float("nan")

        # Define positive population on SpectroFlo reference (top 5% events = >= q95) and negative (bottom 50% = <= q50)
        q95_sf = float(np.quantile(v_sf, 0.95))
        q50_sf = float(np.quantile(v_sf, 0.50))
        pos_mask = v_sf >= q95_sf
        neg_mask = v_sf <= q50_sf

        mfi_pos_sf = float(np.median(v_sf[pos_mask]))
        mfi_pos_fc = float(np.median(v_fc[pos_mask]))
        log2_ratio = math.log2(mfi_pos_fc / mfi_pos_sf) if (mfi_pos_fc > 0 and mfi_pos_sf > 0) else None

        si_sf = stain_index(v_sf[pos_mask], v_sf[neg_mask])
        si_fc = stain_index(v_fc[pos_mask], v_fc[neg_mask])
        si_log2 = math.log2(si_fc / si_sf) if (si_fc and si_sf and si_fc > 0 and si_sf > 0) else None

        if ch != "AF-A":
            if np.isfinite(r):
                pearsons.append(r)
            if np.isfinite(rho):
                spearmans.append(rho)
            if log2_ratio is not None:
                log2_mfi_ratios.append(log2_ratio)
            if si_log2 is not None:
                si_ratios.append(si_log2)

        per_marker.append({
            "channel": ch,
            "stain": st,
            "pearson_r": round(r, 6) if np.isfinite(r) else None,
            "spearman_rho": round(rho, 6) if np.isfinite(rho) else None,
            "pos_mfi_spectroflo": round(mfi_pos_sf, 3),
            "pos_mfi_flowcyto": round(mfi_pos_fc, 3),
            "pos_mfi_log2_ratio": round(log2_ratio, 6) if log2_ratio is not None else None,
            "stain_index_spectroflo": round(si_sf, 4) if si_sf is not None else None,
            "stain_index_flowcyto": round(si_fc, 4) if si_fc is not None else None,
            "stain_index_log2_ratio": round(si_log2, 6) if si_log2 is not None else None,
        })

    # Bland-Altman on positive-population MFI log2 fold-ratios (41 fluorophores, excluding AF-A)
    arr = np.array(log2_mfi_ratios, dtype=np.float64)
    mean_b = float(np.mean(arr)) if len(arr) else None
    med_b = float(np.median(arr)) if len(arr) else None
    sd_b = float(np.std(arr, ddof=1)) if len(arr) > 1 else 0.0
    ba = {
        "n_fluorophores": int(len(arr)),
        "mean_log2_bias": round(mean_b, 6) if mean_b is not None else None,
        "median_log2_bias": round(med_b, 6) if med_b is not None else None,
        "sd_log2": round(sd_b, 6) if mean_b is not None else None,
        "loa_lower": round(mean_b - 1.96 * sd_b, 6) if mean_b is not None else None,
        "loa_upper": round(mean_b + 1.96 * sd_b, 6) if mean_b is not None else None,
        "median_fold_ratio": round(2.0 ** med_b, 6) if med_b is not None else None,
    }

    # Representative immunophenotyping gating cascade on Tube_005 mouse tumor panel:
    #   Scatter (FSC-A/SSC-A) -> Singlets (FSC-A/FSC-H) -> Live (LD < thr)
    #   -> CD45.2+ (BUV395-A > thr) -> CD90.2+ T/Thy1+ (Spark UV 387-A > thr)
    #   -> CD4+ (violet fluor 500-A > thr), CD8a+ (BUV615-A > thr)
    #   and CD45.2+ -> CD11b+ myeloid (BV570-A > thr)
    ch_idx = {c: i for i, c in enumerate(channel_names)}
    fsc_a = scatter_dict["FSC-A"]
    fsc_h = scatter_dict["FSC-H"]
    ssc_a = scatter_dict["SSC-A"]

    cells_mask = (fsc_a >= 2.0e5) & (fsc_a <= 3.8e6) & (ssc_a >= 5.0e4) & (ssc_a <= 3.5e6)
    ratio = np.divide(fsc_h, np.maximum(fsc_a, 1.0))
    singlets_mask = cells_mask & (ratio >= 0.55) & (ratio <= 1.25)

    # Define clean, data-driven thresholds on SpectroFlo vendor-unmixed data (in asinh(x/1500) space or raw intensity)
    # Apply the EXACT SAME numerical gate cutoffs to both SpectroFlo and FlowCyto unmixed data!
    # (Also compute scale-adjusted cutoffs if a global scale factor exists, so we separate scale bias from separation!)
    def eval_cascade(X_mat: np.ndarray, thresholds: dict[str, float]) -> dict[str, np.ndarray]:
        live = singlets_mask & (X_mat[:, ch_idx["LIVE DEAD Blue-A"]] < thresholds["LD_max"])
        cd45 = live & (X_mat[:, ch_idx["BUV395-A"]] > thresholds["CD45_min"])
        cd90 = cd45 & (X_mat[:, ch_idx["Spark UV 387-A"]] > thresholds["CD90_min"])
        cd4 = cd90 & (X_mat[:, ch_idx["violet fluor 500-A"]] > thresholds["CD4_min"])
        cd8 = cd90 & (X_mat[:, ch_idx["BUV615-A"]] > thresholds["CD8_min"])
        cd11b = cd45 & (X_mat[:, ch_idx["BV570-A"]] > thresholds["CD11b_min"])
        return {
            "Cells": cells_mask,
            "Singlets": singlets_mask,
            "Live": live,
            "CD45.2+": cd45,
            "CD90.2+": cd90,
            "CD4+": cd4,
            "CD8a+": cd8,
            "CD11b+": cd11b,
        }

    # Derive realistic biological thresholds from SpectroFlo singlets distribution using valley/Otsu in arcsinh(x/1000)
    def otsu_threshold_asinh(vals: np.ndarray, cofactor: float = 1000.0) -> float:
        t = np.arcsinh(vals / cofactor)
        t = t[np.isfinite(t)]
        lo, hi = np.quantile(t, [0.01, 0.995])
        hist, edges = np.histogram(t, bins=128, range=(lo, hi))
        centers = 0.5 * (edges[:-1] + edges[1:])
        w = hist.astype(np.float64)
        w_tot = w.sum()
        if w_tot == 0:
            return 0.0
        w1 = np.cumsum(w)
        w2 = w_tot - w1
        m1 = np.cumsum(w * centers) / np.maximum(w1, 1e-12)
        m2 = (np.sum(w * centers) - np.cumsum(w * centers)) / np.maximum(w2, 1e-12)
        between = w1[:-1] * w2[:-1] * (m1[:-1] - m2[:-1]) ** 2
        best = int(np.argmax(between))
        return float(cofactor * np.sinh(centers[best]))

    sf_thrs = {
        "LD_max": otsu_threshold_asinh(X_sf[singlets_mask, ch_idx["LIVE DEAD Blue-A"]]),
        "CD45_min": otsu_threshold_asinh(X_sf[singlets_mask, ch_idx["BUV395-A"]]),
    }
    sf_live = singlets_mask & (X_sf[:, ch_idx["LIVE DEAD Blue-A"]] < sf_thrs["LD_max"])
    sf_cd45 = sf_live & (X_sf[:, ch_idx["BUV395-A"]] > sf_thrs["CD45_min"])
    sf_thrs["CD90_min"] = otsu_threshold_asinh(X_sf[sf_cd45, ch_idx["Spark UV 387-A"]])
    sf_cd90 = sf_cd45 & (X_sf[:, ch_idx["Spark UV 387-A"]] > sf_thrs["CD90_min"])
    sf_thrs["CD4_min"] = otsu_threshold_asinh(X_sf[sf_cd90, ch_idx["violet fluor 500-A"]])
    sf_thrs["CD8_min"] = otsu_threshold_asinh(X_sf[sf_cd90, ch_idx["BUV615-A"]])
    sf_thrs["CD11b_min"] = otsu_threshold_asinh(X_sf[sf_cd45, ch_idx["BV570-A"]])

    masks_sf = eval_cascade(X_sf, sf_thrs)
    masks_fc = eval_cascade(X_fc, sf_thrs)

    parents = {
        "Cells": None,
        "Singlets": "Cells",
        "Live": "Singlets",
        "CD45.2+": "Live",
        "CD90.2+": "CD45.2+",
        "CD4+": "CD90.2+",
        "CD8a+": "CD90.2+",
        "CD11b+": "CD45.2+",
    }
    gating_rows = []
    n_tot = len(fsc_a)
    for gname, pname in parents.items():
        ms = masks_sf[gname]
        mf = masks_fc[gname]
        ps = masks_sf[pname] if pname else None
        pf = masks_fc[pname] if pname else None

        cs = int(ms.sum())
        cf = int(mf.sum())
        pcs = int(ps.sum()) if ps is not None else n_tot
        pcf = int(pf.sum()) if pf is not None else n_tot
        pct_sf = (cs / pcs * 100.0) if pcs > 0 else 0.0
        pct_fc = (cf / pcf * 100.0) if pcf > 0 else 0.0

        tp = int(np.logical_and(ms, mf).sum())
        fp = int(np.logical_and(~ms, mf).sum())
        fn = int(np.logical_and(ms, ~mf).sum())
        f1 = (2.0 * tp / (2 * tp + fp + fn)) if (2 * tp + fp + fn) > 0 else 1.0

        gating_rows.append({
            "population": gname,
            "parent": pname or "root",
            "count_spectroflo": cs,
            "count_flowcyto": cf,
            "pct_parent_spectroflo": round(pct_sf, 4),
            "pct_parent_flowcyto": round(pct_fc, 4),
            "delta_pct_parent_pp": round(pct_fc - pct_sf, 4),
            "abs_delta_pct_parent_pp": round(abs(pct_fc - pct_sf), 4),
            "event_f1": round(f1, 6),
        })

    fluor_gates = [r for r in gating_rows if r["population"] not in ("Cells", "Singlets")]
    return {
        "bland_altman_pos_mfi_log2": ba,
        "pearson_r_summary": {
            "min": round(float(np.min(pearsons)), 6),
            "median": round(float(np.median(pearsons)), 6),
            "mean": round(float(np.mean(pearsons)), 6),
            "max": round(float(np.max(pearsons)), 6),
        },
        "spearman_rho_summary": {
            "min": round(float(np.min(spearmans)), 6),
            "median": round(float(np.median(spearmans)), 6),
            "mean": round(float(np.mean(spearmans)), 6),
            "max": round(float(np.max(spearmans)), 6),
        },
        "stain_index_log2_ratio_summary": {
            "n": len(si_ratios),
            "median": round(float(np.median(si_ratios)), 6) if si_ratios else None,
            "mean": round(float(np.mean(si_ratios)), 6) if si_ratios else None,
            "min": round(float(np.min(si_ratios)), 6) if si_ratios else None,
            "max": round(float(np.max(si_ratios)), 6) if si_ratios else None,
        },
        "gating_cascade_thresholds_spectroflo_otsu": {k: round(v, 3) for k, v in sf_thrs.items()},
        "gating_cascade_max_abs_delta_pct_parent_pp": round(max(r["abs_delta_pct_parent_pp"] for r in fluor_gates), 4),
        "gating_cascade_median_abs_delta_pct_parent_pp": round(float(np.median([r["abs_delta_pct_parent_pp"] for r in fluor_gates])), 4),
        "gating_cascade_min_f1": round(min(r["event_f1"] for r in fluor_gates), 6),
        "gating_cascade": gating_rows,
        "per_marker": per_marker,
    }


def main():
    print("[SciPy Test D] Loading FlowCyto Test D artifacts & raw/unmixed Tube_005...")
    fc_meta = json.loads((WORK_DIR / "test_d_flowcyto.json").read_text())
    sig_meta = json.loads((WORK_DIR / "signatures_models.json").read_text())

    detectors = sig_meta["detectors"]
    vendor_fluors = sig_meta["vendorFluors"]
    fluor_ch_names = [vf["channel"] for vf in vendor_fluors]
    fluor_stains = [vf["stain"] for vf in vendor_fluors]

    M_af = np.array(sig_meta["modelWithAf"]["signatures"], dtype=np.float64)  # 64 x 42
    M_noaf = np.array(sig_meta["modelNoAf"]["signatures"], dtype=np.float64)  # 64 x 41
    D, F_af = M_af.shape
    _, F_noaf = M_noaf.shape

    # Step D1: Full 2.97M Event Correspondence Verification
    f_raw = flowio.FlowData(str(PANEL_BASE / "raw/Tube_005.fcs"))
    f_unm = flowio.FlowData(str(PANEL_BASE / "unmixed/Tube_005.fcs"))
    raw_ev = np.reshape(f_raw.events, (-1, f_raw.channel_count))
    unm_ev = np.reshape(f_unm.events, (-1, f_unm.channel_count))
    raw_chs = list(f_raw.pnn_labels)
    unm_chs = list(f_unm.pnn_labels)

    correspondence = {
        "raw_shape": list(raw_ev.shape),
        "unmixed_shape": list(unm_ev.shape),
        "exact_length_match": raw_ev.shape[0] == unm_ev.shape[0],
        "channels": {},
    }
    for ch in ["Time", "FSC-A", "FSC-H", "SSC-A", "SSC-H", "SSC-B-A", "SSC-B-H"]:
        diff = np.abs(raw_ev[:, raw_chs.index(ch)] - unm_ev[:, unm_chs.index(ch)])
        correspondence["channels"][ch] = {
            "max_abs_diff": float(diff.max()),
            "mean_abs_diff": float(diff.mean()),
            "exact_equal_count": int((diff == 0).sum()),
            "total_events": int(len(diff)),
        }

    # Condition numbers via SVD
    kappa_svd_af = float(np.linalg.cond(M_af))
    kappa_svd_noaf = float(np.linalg.cond(M_noaf))
    print(f"[SciPy Test D] kappa_2(M_af) SVD={kappa_svd_af:.6f} vs FlowCyto={sig_meta['modelWithAf']['conditionNumber']:.6f}")
    print(f"[SciPy Test D] kappa_2(M_noaf) SVD={kappa_svd_noaf:.6f} vs FlowCyto={sig_meta['modelNoAf']['conditionNumber']:.6f}")

    # Load exact 100k stratified raw detector matrix saved by FlowCyto
    indices = np.fromfile(WORK_DIR / "subset_indices_100k.i32", dtype=np.int32)
    Y_100k = np.fromfile(WORK_DIR / "raw_sub_100k_64det.f32", dtype=np.float32).reshape(-1, D).astype(np.float64)
    N = Y_100k.shape[0]
    print(f"[SciPy Test D] Loaded 100k raw matrix shape={Y_100k.shape}")

    # Step D2: Exact Fixed-Signature Solver Parity
    # 2a. OLS (+AF and noAF) via scipy.linalg.lstsq
    t0 = time.perf_counter()
    X_ols_af_ref, _, _, _ = scipy.linalg.lstsq(M_af, Y_100k.T)
    X_ols_af_ref = X_ols_af_ref.T
    t_ols_af = (time.perf_counter() - t0) * 1000.0

    t0 = time.perf_counter()
    X_ols_noaf_ref, _, _, _ = scipy.linalg.lstsq(M_noaf, Y_100k.T)
    X_ols_noaf_ref = X_ols_noaf_ref.T
    t_ols_noaf = (time.perf_counter() - t0) * 1000.0

    # 2b. Matched WLS (explicit sigma0_sq=1000, gains=1.0)
    t0 = time.perf_counter()
    X_wls_exp_ref = solve_matched_wls_explicit(
        M_af, Y_100k, np.full(D, 1000.0), np.full(D, 1.0)
    )
    t_wls_exp = (time.perf_counter() - t0) * 1000.0

    # Cross-check batched solve vs scipy.linalg.lstsq on first 500 events for WLS
    P_af = scipy.linalg.pinv(M_af)
    wls_qr_max_diff = 0.0
    for e in range(500):
        x0 = P_af @ Y_100k[e]
        mu = np.maximum(0.0, M_af @ x0)
        w = 1.0 / (1000.0 + mu)
        w /= w.max()
        sqw = np.sqrt(w)
        xq, _, _, _ = scipy.linalg.lstsq(sqw[:, None] * M_af, sqw * Y_100k[e])
        wls_qr_max_diff = max(wls_qr_max_diff, float(np.max(np.abs(xq - X_wls_exp_ref[e]))))
    print(f"[SciPy Test D] WLS batched-vs-QR cross-check max diff (500 ev): {wls_qr_max_diff:.3e}")

    # 2c. NNLS (+AF and noAF) via scipy.optimize.nnls (16 workers across all 100k events!)
    print("[SciPy Test D] Solving 100k NNLS (+AF) with scipy.optimize.nnls (16 workers)...")
    t0 = time.perf_counter()
    X_nnls_af_ref = solve_nnls_parallel(M_af, Y_100k, workers=16)
    t_nnls_af = (time.perf_counter() - t0) * 1000.0
    print(f"  -> SciPy NNLS (+AF) 100k done in {t_nnls_af/1000:.2f}s")

    print("[SciPy Test D] Solving 100k NNLS (noAF) with scipy.optimize.nnls (16 workers)...")
    t0 = time.perf_counter()
    X_nnls_noaf_ref = solve_nnls_parallel(M_noaf, Y_100k, workers=16)
    t_nnls_noaf = (time.perf_counter() - t0) * 1000.0
    print(f"  -> SciPy NNLS (noAF) 100k done in {t_nnls_noaf/1000:.2f}s")

    # Load FlowCyto 100k outputs
    X_fc = {}
    for key, F_cols in [
        ("ols_af", F_af),
        ("wls_default_af", F_af),
        ("wls_explicit_af", F_af),
        ("nnls_af", F_af),
        ("ols_noaf", F_noaf),
        ("wls_default_noaf", F_noaf),
        ("nnls_noaf", F_noaf),
    ]:
        X_fc[key] = np.fromfile(WORK_DIR / f"fc_100k_{key}.f32", dtype=np.float32).reshape(N, F_cols)

    # Compare FlowCyto vs SciPy exact solvers
    solver_parity = {
        "condition_number_comparison": {
            "with_af_svd": kappa_svd_af,
            "with_af_flowcyto": sig_meta["modelWithAf"]["conditionNumber"],
            "with_af_rel_diff": abs(kappa_svd_af - sig_meta["modelWithAf"]["conditionNumber"]) / kappa_svd_af,
            "no_af_svd": kappa_svd_noaf,
            "no_af_flowcyto": sig_meta["modelNoAf"]["conditionNumber"],
            "no_af_rel_diff": abs(kappa_svd_noaf - sig_meta["modelNoAf"]["conditionNumber"]) / kappa_svd_noaf,
        },
        "ols_af": {
            "scipy_runtime_ms": round(t_ols_af, 2),
            "flowcyto_runtime_ms": fc_meta["subset100k_runs"]["ols_af"]["runtimeMs"],
            **solver_error_metrics(X_fc["ols_af"], X_ols_af_ref),
        },
        "ols_noaf": {
            "scipy_runtime_ms": round(t_ols_noaf, 2),
            "flowcyto_runtime_ms": fc_meta["subset100k_runs"]["ols_noaf"]["runtimeMs"],
            **solver_error_metrics(X_fc["ols_noaf"], X_ols_noaf_ref),
        },
        "wls_explicit_af": {
            "scipy_runtime_ms": round(t_wls_exp, 2),
            "scipy_batched_vs_qr_max_diff": wls_qr_max_diff,
            "flowcyto_runtime_ms": fc_meta["subset100k_runs"]["wls_explicit_af"]["runtimeMs"],
            **solver_error_metrics(X_fc["wls_explicit_af"], X_wls_exp_ref),
        },
        "nnls_af": {
            "scipy_runtime_ms_16w": round(t_nnls_af, 2),
            "flowcyto_runtime_ms_1w": fc_meta["subset100k_runs"]["nnls_af"]["runtimeMs"],
            **solver_error_metrics(X_fc["nnls_af"], X_nnls_af_ref),
            "kkt_flowcyto": nnls_kkt_metrics(M_af, Y_100k, X_fc["nnls_af"].astype(np.float64)),
            "kkt_scipy": nnls_kkt_metrics(M_af, Y_100k, X_nnls_af_ref),
        },
        "nnls_noaf": {
            "scipy_runtime_ms_16w": round(t_nnls_noaf, 2),
            "flowcyto_runtime_ms_1w": fc_meta["subset100k_runs"]["nnls_noaf"]["runtimeMs"],
            **solver_error_metrics(X_fc["nnls_noaf"], X_nnls_noaf_ref),
            "kkt_flowcyto": nnls_kkt_metrics(M_noaf, Y_100k, X_fc["nnls_noaf"].astype(np.float64)),
            "kkt_scipy": nnls_kkt_metrics(M_noaf, Y_100k, X_nnls_noaf_ref),
        },
    }

    # Verify >52-detector NaN dropout reduced-plan parity vs SciPy
    Y_drop = np.fromfile(WORK_DIR / "edge_dropout_500_64det.f32", dtype=np.float32).reshape(500, D).astype(np.float64)
    X_drop_fc_ols = np.fromfile(WORK_DIR / "fc_edge_dropout_ols.f32", dtype=np.float32).reshape(500, F_af)
    X_drop_fc_nnls = np.fromfile(WORK_DIR / "fc_edge_dropout_nnls.f32", dtype=np.float32).reshape(500, F_af)
    X_drop_ref_ols = np.empty((500, F_af), dtype=np.float64)
    X_drop_ref_nnls = np.empty((500, F_af), dtype=np.float64)
    for i in range(500):
        fin = np.isfinite(Y_drop[i])
        X_drop_ref_ols[i], _, _, _ = scipy.linalg.lstsq(M_af[fin], Y_drop[i, fin])
        X_drop_ref_nnls[i], _ = scipy.optimize.nnls(M_af[fin], Y_drop[i, fin])
    solver_parity["gt52_dropout_reduced_plan_ols"] = solver_error_metrics(X_drop_fc_ols, X_drop_ref_ols)
    solver_parity["gt52_dropout_reduced_plan_nnls"] = solver_error_metrics(X_drop_fc_nnls, X_drop_ref_nnls)

    # Step D3: Empirical Parity vs SpectroFlo Vendor-Unmixed Tube_005.fcs (100k stratified events)
    sf_sub = unm_ev[indices]
    scatter_sub = {
        ch: sf_sub[:, unm_chs.index(ch)].astype(np.float64)
        for ch in ["FSC-A", "FSC-H", "SSC-A"]
    }
    sf_cols_af = [unm_chs.index(c) for c in fluor_ch_names] + [unm_chs.index("AF-A")]
    sf_cols_noaf = [unm_chs.index(c) for c in fluor_ch_names]
    X_sf_af = sf_sub[:, sf_cols_af]
    X_sf_noaf = sf_sub[:, sf_cols_noaf]

    empirical_vs_spectroflo = {}
    for key in ["ols_af", "wls_default_af", "nnls_af"]:
        print(f"[SciPy Test D] Empirical parity vs SpectroFlo: {key}...")
        empirical_vs_spectroflo[key] = compare_vs_spectroflo(
            X_fc[key],
            X_sf_af,
            fluor_ch_names + ["AF-A"],
            fluor_stains + ["AF"],
            scatter_sub,
        )
    for key in ["ols_noaf", "wls_default_noaf", "nnls_noaf"]:
        print(f"[SciPy Test D] Empirical parity vs SpectroFlo: {key}...")
        empirical_vs_spectroflo[key] = compare_vs_spectroflo(
            X_fc[key],
            X_sf_noaf,
            fluor_ch_names,
            fluor_stains,
            scatter_sub,
        )

    # Extra pairs consistency check (from the 43 raw/unmixed pairs in tumor_total_panel.zip)
    extra_pairs_parity = {}
    for ep_key, ep_info in fc_meta["extra_pairs"].items():
        f_ep_unm = flowio.FlowData(str(PANEL_BASE / "unmixed" / ep_info["relPath"]))
        ep_ev = np.reshape(f_ep_unm.events, (-1, f_ep_unm.channel_count))
        ep_chs = list(f_ep_unm.pnn_labels)
        ep_sf = ep_ev[:, [ep_chs.index(c) for c in fluor_ch_names + ["AF-A"]]]
        n_ep = ep_info["nEvents"]
        for m_lbl, f_key in [("ols_af", "olsFile"), ("wls_af", "wlsFile")]:
            ep_fc = np.fromfile(ep_info[f_key], dtype=np.float32).reshape(n_ep, F_af)
            # Compute correlation across the primary/brightest channel and median across all 41
            rs = []
            primary_ch = None
            best_q95 = -1.0
            for j, ch in enumerate(fluor_ch_names):
                v_sf = ep_sf[:, j].astype(np.float64)
                v_fc = ep_fc[:, j].astype(np.float64)
                q95 = float(np.quantile(v_sf, 0.95))
                if q95 > best_q95:
                    best_q95 = q95
                    primary_ch = (ch, j)
                r = float(np.corrcoef(v_fc, v_sf)[0, 1])
                if np.isfinite(r):
                    rs.append(r)
            p_ch, p_j = primary_ch
            p_r = float(np.corrcoef(ep_fc[:, p_j], ep_sf[:, p_j])[0, 1])
            p_q95 = float(np.quantile(ep_sf[:, p_j], 0.95))
            p_mask = ep_sf[:, p_j] >= p_q95
            mfi_sf = float(np.median(ep_sf[p_mask, p_j]))
            mfi_fc = float(np.median(ep_fc[p_mask, p_j]))
            extra_pairs_parity[f"{ep_key}__{m_lbl}"] = {
                "relPath": ep_info["relPath"],
                "nEvents": n_ep,
                "primary_channel": p_ch,
                "primary_channel_pearson_r": round(p_r, 6),
                "primary_channel_pos_mfi_spectroflo": round(mfi_sf, 3),
                "primary_channel_pos_mfi_flowcyto": round(mfi_fc, 3),
                "primary_channel_log2_mfi_ratio": round(math.log2(mfi_fc / mfi_sf), 6) if (mfi_fc > 0 and mfi_sf > 0) else None,
                "all_41_median_pearson_r": round(float(np.median(rs)), 6),
                "af_pearson_r": round(float(np.corrcoef(ep_fc[:, -1], ep_sf[:, -1])[0, 1]), 6),
            }

    out_payload = {
        "step_d1_event_correspondence": correspondence,
        "step_d2_fixed_signature_solver_parity": solver_parity,
        "step_d2_flowcyto_edge_case_tests": fc_meta["edge_case_tests"],
        "step_d2_flowcyto_100k_timings": fc_meta["subset100k_runs"],
        "step_d2_flowcyto_full_2965k_timings": fc_meta["full_2965k_runs"],
        "step_d3_empirical_vs_spectroflo": empirical_vs_spectroflo,
        "step_d3_extra_pairs_consistency": extra_pairs_parity,
    }

    out_path = WORK_DIR / "test_d_summary.json"
    out_path.write_text(json.dumps(out_payload, indent=2) + "\n")
    print(f"[SciPy Test D] Wrote {out_path}")

    # Concise stdout summary
    print("\n=== TEST D SUMMARY ===")
    for k in ["ols_af", "ols_noaf", "wls_explicit_af", "nnls_af", "nnls_noaf"]:
        s = solver_parity[k]
        print(f"  Solver {k:16s}: rel_frob={s['rel_frob_error']:.3e}, max_abs={s['max_abs_error']:.3e}, p99_abs={s['p99_abs_error']:.3e}")
    for k in ["ols_af", "wls_default_af", "nnls_af", "ols_noaf"]:
        e = empirical_vs_spectroflo[k]
        ba = e["bland_altman_pos_mfi_log2"]
        print(
            f"  vs SpectroFlo {k:16s}: med_r={e['pearson_r_summary']['median']:.4f}, "
            f"med_rho={e['spearman_rho_summary']['median']:.4f}, "
            f"BA_med_log2={ba['median_log2_bias']}, LoA=[{ba['loa_lower']}, {ba['loa_upper']}], "
            f"max|Δ%p|={e['gating_cascade_max_abs_delta_pct_parent_pp']}pp"
        )


if __name__ == "__main__":
    main()
