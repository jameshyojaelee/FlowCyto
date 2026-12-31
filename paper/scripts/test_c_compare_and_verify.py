#!/usr/bin/env python3
"""
FlowCyto Paper Phase 1B — Test C Three-Engine Comparison & Root-Cause Classifier

Compares FlowCyto (@flowcyto/cyto-core) vs Python FlowKit 1.3.2 vs R CytoML/flowWorkspace 4.22.1
on identical FlowJo workspaces + FCS files:
  - Exact event counts & Δ% parent (percentage points)
  - Exact event-membership F1, precision, recall, and XOR mismatch count from binary masks
  - MFI log2 fold-ratio Bland-Altman (mean/median bias, SD, 95% LoA) across matched fluorescence channels
  - Root-cause classification for EVERY discrepancy
  - Consolidates Reproducibility Contract P0 proofs from FlowCyto output
"""

from __future__ import annotations

import json
import math
import os
import pathlib
import tempfile
import xml.etree.ElementTree as ET
import numpy as np

DATA_ROOT = pathlib.Path(
    os.environ.get("FLOWCYTO_PAPER_DATA")
    or os.path.join(tempfile.gettempdir(), "flowcyto-paper-data")
)
WORK_DIR = DATA_ROOT / "phase1" / "work_cd"
FLOWKIT_8_WSP = (
    DATA_ROOT
    / "raw"
    / "track3_wsp"
    / "flowkit"
    / "extracted"
    / "FlowKit-f2159043b6a56e527d4baacf97490caf8354618e"
    / "data"
    / "8_color_data_set"
    / "8_color_ICS.wsp"
)


def load_mask(path_str: str | None) -> np.ndarray | None:
    if not path_str:
        return None
    p = pathlib.Path(path_str)
    if not p.exists():
        return None
    return np.fromfile(p, dtype=np.uint8) > 0


def mask_metrics(a: np.ndarray | None, b: np.ndarray | None) -> dict:
    if a is None or b is None or len(a) != len(b):
        return {"f1": None, "precision": None, "recall": None, "xor": None, "tp": None, "fp": None, "fn": None}
    tp = int(np.logical_and(a, b).sum())
    fp = int(np.logical_and(a, ~b).sum())
    fn = int(np.logical_and(~a, b).sum())
    xor = fp + fn
    denom = 2 * tp + fp + fn
    f1 = (2.0 * tp / denom) if denom > 0 else 1.0
    prec = (tp / (tp + fp)) if (tp + fp) > 0 else (1.0 if fn == 0 else 0.0)
    rec = (tp / (tp + fn)) if (tp + fn) > 0 else (1.0 if fp == 0 else 0.0)
    return {
        "f1": round(f1, 8),
        "precision": round(prec, 8),
        "recall": round(rec, 8),
        "xor": xor,
        "tp": tp,
        "fp": fp,
        "fn": fn,
    }


def norm_channel_name(ch: str) -> str:
    s = ch.strip()
    if s.startswith("<") and s.endswith(">"):
        s = s[1:-1]
    if s.lower().startswith("comp-"):
        s = s[5:]
    return s


def bland_altman_log2(pairs: list[tuple[float, float]]) -> dict:
    if not pairs:
        return {
            "n_pairs": 0,
            "mean_log2_bias": None,
            "median_log2_bias": None,
            "sd_log2": None,
            "loa_lower": None,
            "loa_upper": None,
            "max_abs_log2_diff": None,
        }
    diffs = np.array([math.log2(a / b) for a, b in pairs], dtype=np.float64)
    mean_b = float(np.mean(diffs))
    med_b = float(np.median(diffs))
    sd = float(np.std(diffs, ddof=1)) if len(diffs) > 1 else 0.0
    return {
        "n_pairs": int(len(diffs)),
        "mean_log2_bias": round(mean_b, 8),
        "median_log2_bias": round(med_b, 8),
        "sd_log2": round(sd, 8),
        "loa_lower": round(mean_b - 1.96 * sd, 8),
        "loa_upper": round(mean_b + 1.96 * sd, 8),
        "max_abs_log2_diff": round(float(np.max(np.abs(diffs))), 8),
    }


def inspect_wsp_biex_params(wsp_path: pathlib.Path) -> list[dict]:
    """Extract raw FlowJo XML <transforms:biex> attributes to diagnose biex vs logicle W mismatch."""
    root = ET.parse(wsp_path).getroot()
    out = []
    seen = set()
    for elem in root.iter():
        tag = elem.tag.split("}")[-1].lower()
        if tag == "biex":
            attrs = {k.split("}")[-1]: v for k, v in elem.attrib.items()}
            pname = None
            for child in elem:
                if child.tag.split("}")[-1].lower() == "parameter":
                    for ak, av in child.attrib.items():
                        if ak.split("}")[-1] == "name":
                            pname = av
            key = (pname, attrs.get("maxRange"), attrs.get("width"), attrs.get("pos"), attrs.get("neg"))
            if key not in seen:
                seen.add(key)
                out.append({"parameter": pname, **attrs})
    return out


def classify_discrepancy(dataset_key: str, fc_gate: dict, ref_count: int, xor: int | None, delta_pct_parent: float) -> list[str]:
    if xor == 0 and fc_gate["count"] == ref_count:
        return ["exact_match"]
    causes = []
    gname = fc_gate.get("gateName", "")
    xch = fc_gate.get("xChannel") or ""
    ych = fc_gate.get("yChannel") or ""
    xtx = fc_gate.get("xTransform") or {}
    ytx = fc_gate.get("yTransform") or {}
    cspace = fc_gate.get("coordinateSpace")

    if dataset_key == "CytoTrol_manual_v9":
        if fc_gate.get("gateName") == "not debris" and xor is not None and fc_gate["count"] + ref_count == xor:
            causes.append("flowjo_v9_polyrect_negated_1_ignored_exact_complement")
        else:
            causes.append("downstream_of_inverted_root_not_debris_gate")
        if "<" in xch or "<" in ych:
            causes.append("flowjo_v9_angle_bracket_comp_channel_syntax")
        if cspace == "raw" and ("<" in xch or "<" in ych):
            causes.append("flowjo_v9_display_vs_raw_coordinate_space_and_biex_transform_missing")
        return causes

    if gname == "Time" or xch == "Time" or ych == "Time":
        causes.append("timestep_or_linear_gain_scaling_on_Time_axis")
    if (xtx.get("type") == "logicle" or ytx.get("type") == "logicle"):
        causes.append("flowjo_biex_vs_logicle_transform_parameterization_W_and_lut")
    if (xch.startswith("Comp-") or ych.startswith("Comp-")) and not causes:
        causes.append("comp_prefix_or_compensation_precision")
    if fc_gate.get("type") == "ellipse":
        causes.append("ellipse_foci_distance_or_transform_space_geometry")
    if not causes:
        if xor is not None and xor <= 25:
            causes.append("boundary_tie_or_upstream_parent_propagation")
        else:
            causes.append("upstream_parent_propagation_or_coordinate_transform")
    return causes


def compare_dataset(dataset_key: str, fc_ds: dict, fk_ds: dict | None, cml_ds: dict | None) -> dict:
    samples_out = {}
    all_fc_vs_fk_f1 = []
    all_fc_vs_cml_f1 = []
    all_fk_vs_cml_f1 = []
    all_fc_vs_fk_dp = []
    all_fc_vs_cml_dp = []
    all_fk_vs_cml_dp = []

    mfi_pairs_fc_fk: list[tuple[float, float]] = []
    mfi_pairs_fc_cml: list[tuple[float, float]] = []
    mfi_pairs_fk_cml: list[tuple[float, float]] = []
    mfi_skipped_nonpos = {"fc_fk": 0, "fc_cml": 0, "fk_cml": 0}
    root_cause_counts: dict[str, int] = {}

    fc_samples = fc_ds.get("samples", {})
    fk_samples = (fk_ds or {}).get("samples", {}) if (fk_ds and fk_ds.get("status") == "ok") else {}
    cml_samples = (cml_ds or {}).get("samples", {}) if (cml_ds and cml_ds.get("status") == "ok") else {}

    for sname, fc_s in fc_samples.items():
        if "parseError" in fc_s:
            samples_out[sname] = {"flowcyto_parse_error": fc_s["parseError"]}
            continue

        fk_s = fk_samples.get(sname)
        cml_s = cml_samples.get(sname)

        fc_gates_sp = {g["gatePath"]: g for g in fc_s["evaluations"]["sample_specific"]["gates"]}
        fc_gates_gl = {g["gatePath"]: g for g in fc_s["evaluations"]["global_ws_gates"]["gates"]}
        fk_gates = {g["gatePath"]: g for g in fk_s["gates"]} if fk_s else {}
        cml_gates = {g["gatePath"]: g for g in cml_s["gates"]} if cml_s else {}

        all_paths = list(dict.fromkeys(list(fc_gates_sp.keys()) + list(fk_gates.keys()) + list(cml_gates.keys())))
        gate_rows = []
        for gpath in all_paths:
            fg = fc_gates_sp.get(gpath)
            fgg = fc_gates_gl.get(gpath)
            kg = fk_gates.get(gpath)
            cg = cml_gates.get(gpath)

            fm = load_mask(fg["maskFile"]) if fg else None
            km = load_mask(kg["maskFile"]) if kg else None
            cm = load_mask(cg["maskFile"]) if cg else None

            m_fc_fk = mask_metrics(fm, km)
            m_fc_cml = mask_metrics(fm, cm)
            m_fk_cml = mask_metrics(km, cm)

            dp_fc_fk = round(fg["pctParent"] - kg["pctParent"], 6) if (fg and kg) else None
            dp_fc_cml = round(fg["pctParent"] - cg["pctParent"], 6) if (fg and cg) else None
            dp_fk_cml = round(kg["pctParent"] - cg["pctParent"], 6) if (kg and cg) else None

            if m_fc_fk["f1"] is not None:
                all_fc_vs_fk_f1.append(m_fc_fk["f1"])
            if m_fc_cml["f1"] is not None:
                all_fc_vs_cml_f1.append(m_fc_cml["f1"])
            if m_fk_cml["f1"] is not None:
                all_fk_vs_cml_f1.append(m_fk_cml["f1"])
            if dp_fc_fk is not None:
                all_fc_vs_fk_dp.append(abs(dp_fc_fk))
            if dp_fc_cml is not None:
                all_fc_vs_cml_dp.append(abs(dp_fc_cml))
            if dp_fk_cml is not None:
                all_fk_vs_cml_dp.append(abs(dp_fk_cml))

            # MFI pairs across matched fluorescence channels
            if fg and kg and fg.get("mfis") and kg.get("mfis"):
                fk_norm = {norm_channel_name(k): v for k, v in kg["mfis"].items() if v is not None}
                for ch, v_fc in fg["mfis"].items():
                    if v_fc is None:
                        continue
                    v_fk = fk_norm.get(norm_channel_name(ch))
                    if v_fk is not None:
                        if v_fc > 0 and v_fk > 0:
                            mfi_pairs_fc_fk.append((v_fc, v_fk))
                        else:
                            mfi_skipped_nonpos["fc_fk"] += 1

            if fg and cg and fg.get("mfis") and cg.get("mfis"):
                cml_norm = {norm_channel_name(k): v for k, v in cg["mfis"].items() if v is not None}
                for ch, v_fc in fg["mfis"].items():
                    if v_fc is None:
                        continue
                    v_cm = cml_norm.get(norm_channel_name(ch))
                    if v_cm is not None:
                        if v_fc > 0 and v_cm > 0:
                            mfi_pairs_fc_cml.append((v_fc, v_cm))
                        else:
                            mfi_skipped_nonpos["fc_cml"] += 1

            if kg and cg and kg.get("mfis") and cg.get("mfis"):
                cml_norm = {norm_channel_name(k): v for k, v in cg["mfis"].items() if v is not None}
                for ch, v_fk in kg["mfis"].items():
                    if v_fk is None:
                        continue
                    v_cm = cml_norm.get(norm_channel_name(ch))
                    if v_cm is not None:
                        if v_fk > 0 and v_cm > 0:
                            mfi_pairs_fk_cml.append((v_fk, v_cm))
                        else:
                            mfi_skipped_nonpos["fk_cml"] += 1

            ref_cnt = kg["count"] if kg else (cg["count"] if cg else None)
            ref_xor = m_fc_fk["xor"] if kg else (m_fc_cml["xor"] if cg else None)
            ref_dp = dp_fc_fk if kg else (dp_fc_cml if cg else 0.0)
            if fg and ref_cnt is not None:
                causes = classify_discrepancy(dataset_key, fg, ref_cnt, ref_xor, ref_dp or 0.0)
            elif not fg and (kg or cg):
                causes = ["missing_gate_in_flowcyto_migration"]
            else:
                causes = ["no_reference_engine"]

            for c in causes:
                root_cause_counts[c] = root_cause_counts.get(c, 0) + 1

            gate_rows.append({
                "gatePath": gpath,
                "gateName": (fg or kg or cg)["gateName"],
                "gateType": fg["type"] if fg else (kg.get("gateType") if kg else None),
                "xChannel": fg.get("xChannel") if fg else None,
                "yChannel": fg.get("yChannel") if fg else None,
                "xTransform": fg.get("xTransform") if fg else None,
                "yTransform": fg.get("yTransform") if fg else None,
                "counts": {
                    "flowcyto_sample_gates": fg["count"] if fg else None,
                    "flowcyto_global_gates": fgg["count"] if fgg else None,
                    "flowkit": kg["count"] if kg else None,
                    "cytoml": cg["count"] if cg else None,
                },
                "pct_parent": {
                    "flowcyto_sample_gates": round(fg["pctParent"], 6) if fg else None,
                    "flowcyto_global_gates": round(fgg["pctParent"], 6) if fgg else None,
                    "flowkit": round(kg["pctParent"], 6) if kg else None,
                    "cytoml": round(cg["pctParent"], 6) if cg else None,
                },
                "delta_pct_parent_pp": {
                    "flowcyto_minus_flowkit": dp_fc_fk,
                    "flowcyto_minus_cytoml": dp_fc_cml,
                    "flowkit_minus_cytoml": dp_fk_cml,
                },
                "mask_parity": {
                    "flowcyto_vs_flowkit": m_fc_fk,
                    "flowcyto_vs_cytoml": m_fc_cml,
                    "flowkit_vs_cytoml": m_fk_cml,
                },
                "root_causes": causes,
            })

        samples_out[sname] = {
            "eventCount": fc_s["eventCount"],
            "compApplied": fc_s["compApplied"],
            "hasSampleGatesOverride": fc_s["hasSampleGatesOverride"],
            "gates": gate_rows,
        }

    def summarize_vals(arr):
        if not arr:
            return {"n": 0, "min": None, "median": None, "mean": None, "max": None}
        a = np.array(arr, dtype=np.float64)
        return {
            "n": int(len(a)),
            "min": round(float(a.min()), 8),
            "median": round(float(np.median(a)), 8),
            "mean": round(float(a.mean()), 8),
            "max": round(float(a.max()), 8),
        }

    return {
        "datasetKey": dataset_key,
        "engine_status": {
            "flowcyto": "ok",
            "flowkit": (fk_ds or {}).get("status", "not_run"),
            "flowkit_error": (fk_ds or {}).get("error"),
            "cytoml": (cml_ds or {}).get("status", "not_run"),
            "cytoml_error": (cml_ds or {}).get("error"),
            "cytoml_raw_error_without_fil_shim": (cml_ds or {}).get("rawErrorWithoutFilShim"),
            "cytoml_fil_shim_used": (cml_ds or {}).get("filShimUsed", False),
        },
        "summary": {
            "f1_flowcyto_vs_flowkit": summarize_vals(all_fc_vs_fk_f1),
            "f1_flowcyto_vs_cytoml": summarize_vals(all_fc_vs_cml_f1),
            "f1_flowkit_vs_cytoml": summarize_vals(all_fk_vs_cml_f1),
            "abs_delta_pct_parent_pp_flowcyto_vs_flowkit": summarize_vals(all_fc_vs_fk_dp),
            "abs_delta_pct_parent_pp_flowcyto_vs_cytoml": summarize_vals(all_fc_vs_cml_dp),
            "abs_delta_pct_parent_pp_flowkit_vs_cytoml": summarize_vals(all_fk_vs_cml_dp),
            "mfi_bland_altman_log2_flowcyto_vs_flowkit": bland_altman_log2(mfi_pairs_fc_fk),
            "mfi_bland_altman_log2_flowcyto_vs_cytoml": bland_altman_log2(mfi_pairs_fc_cml),
            "mfi_bland_altman_log2_flowkit_vs_cytoml": bland_altman_log2(mfi_pairs_fk_cml),
            "mfi_skipped_nonpositive_pairs": mfi_skipped_nonpos,
            "root_cause_counts": root_cause_counts,
        },
        "samples": samples_out,
    }


def main():
    fc = json.loads((WORK_DIR / "test_c_flowcyto.json").read_text())
    fk = json.loads((WORK_DIR / "test_c_flowkit.json").read_text())
    cml = json.loads((WORK_DIR / "test_c_cytoml.json").read_text())

    biex_8 = inspect_wsp_biex_params(FLOWKIT_8_WSP)

    comparisons = {}
    for key in ["8_color_ICS", "8_color_ICS_with_ellipse", "CytoTrol_manual_v9", "zenodo_19221995_20250815"]:
        comparisons[key] = compare_dataset(
            key,
            fc["datasets"][key],
            fk["datasets"].get(key),
            cml["datasets"].get(key),
        )

    out = {
        "engines": {
            "FlowCyto": fc["commit"],
            "FlowKit": fk["version"],
            "CytoML": cml["versions"],
        },
        "wsp_8color_raw_biex_xml_params": biex_8[:12],
        "comparisons": comparisons,
        "reproducibility_p0_proofs": fc["reproducibility_p0_proofs"],
    }

    out_path = WORK_DIR / "test_c_summary.json"
    out_path.write_text(json.dumps(out, indent=2) + "\n")
    print(f"[Compare Test C] Wrote {out_path}")

    # Concise stdout table
    for key, comp in comparisons.items():
        s = comp["summary"]
        print(f"\n=== {key} ===")
        print("  Engine status:", comp["engine_status"])
        print("  F1 FC vs FK:", s["f1_flowcyto_vs_flowkit"])
        print("  F1 FC vs CML:", s["f1_flowcyto_vs_cytoml"])
        print("  F1 FK vs CML:", s["f1_flowkit_vs_cytoml"])
        print("  |Δ%parent| pp FC vs FK:", s["abs_delta_pct_parent_pp_flowcyto_vs_flowkit"])
        print("  |Δ%parent| pp FC vs CML:", s["abs_delta_pct_parent_pp_flowcyto_vs_cytoml"])
        print("  MFI BA log2 FC vs FK:", s["mfi_bland_altman_log2_flowcyto_vs_flowkit"])
        print("  MFI BA log2 FC vs CML:", s["mfi_bland_altman_log2_flowcyto_vs_cytoml"])
        print("  Root causes:", s["root_cause_counts"])


if __name__ == "__main__":
    main()
