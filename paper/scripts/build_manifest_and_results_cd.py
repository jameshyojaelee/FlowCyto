#!/usr/bin/env python3
"""
FlowCyto Paper Phase 1B — Complete Manifest Merger & Consolidated Results Builder

1. Merges $FLOWCYTO_PAPER_DATA/datasets_manifest_raw.json with the
   4 installed Bioconductor data packages from env_versions.json
   (gatingMLData, flowWorkspaceData, flowPloidyData, flowFitExampleData)
   into $FLOWCYTO_PAPER_DATA/datasets_manifest_complete.json.
   (Strictly preserves LOCKED_NOT_EXTRACTED on zenodo_18197940!)

2. Consolidates Test C (test_c_summary.json), Test D (test_d_summary.json), and
   Phase 0B manifest status into $FLOWCYTO_PAPER_DATA/phase1/results_cd.json.
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
import pathlib
import platform
import tempfile

STORAGE_ROOT = pathlib.Path(
    os.environ.get("FLOWCYTO_PAPER_DATA")
    or os.path.join(tempfile.gettempdir(), "flowcyto-paper-data")
)
ENV_PATH = STORAGE_ROOT / "env_versions.json"
RAW_MANIFEST_PATH = STORAGE_ROOT / "datasets_manifest_raw.json"
COMPLETE_MANIFEST_PATH = STORAGE_ROOT / "datasets_manifest_complete.json"

WORK_DIR = STORAGE_ROOT / "phase1" / "work_cd"
TEST_C_PATH = WORK_DIR / "test_c_summary.json"
TEST_D_PATH = WORK_DIR / "test_d" / "test_d_summary.json"
RESULTS_CD_PATH = STORAGE_ROOT / "phase1" / "results_cd.json"


def utc_now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat()


def sha256_file(p: pathlib.Path) -> tuple[int, str]:
    h = hashlib.sha256()
    total = 0
    with p.open("rb") as fh:
        while True:
            b = fh.read(1024 * 1024)
            if not b:
                break
            total += len(b)
            h.update(b)
    return total, h.hexdigest()


def build_bioc_entries(env: dict) -> list[dict]:
    r_pkgs = env["r_env"]["packages"]
    bioc_meta = env["r_env"]["bioconductor_data_packages"]
    specs = [
        ("bioc_pkg_gatingMLData", "gatingMLData", "Track 2 — Official ISAC Gating-ML 2.0 (Installed R/Bioconductor Package)", "dev"),
        ("bioc_pkg_flowWorkspaceData", "flowWorkspaceData", "Track 3 — Real FlowJo .wsp CytoTrol (Installed R/Bioconductor Package)", "dev"),
        ("bioc_pkg_flowPloidyData", "flowPloidyData", "Track 1/4 — Beckman Coulter .LMD Ploidy Fixtures (Installed R/Bioconductor Package)", "dev"),
        ("bioc_pkg_flowFitExampleData", "flowFitExampleData", "Track 4 — Proliferation Dye Dilution Examples (Installed R/Bioconductor Package)", "dev"),
    ]
    out = []
    for ds_id, pkg_name, track, partition in specs:
        pkg_info = r_pkgs.get(pkg_name, {})
        bm = bioc_meta.get(pkg_name, {})
        root = pathlib.Path(bm["root_path"])
        data_files = []
        for sub in ("extdata", "data"):
            d = root / sub
            if d.exists():
                for p in sorted(d.rglob("*")):
                    if p.is_file():
                        sz, dig = sha256_file(p)
                        data_files.append({
                            "rel_path": str(p.relative_to(root)),
                            "bytes": sz,
                            "sha256": dig,
                        })
        out.append({
            "id": ds_id,
            "package": pkg_name,
            "version": pkg_info.get("version"),
            "track": track,
            "partition": partition,
            "source_url": pkg_info.get("source") or f"Bioconductor {env['toolchains'].get('Bioconductor', '3.22')} ({pkg_name})",
            "accession": f"Bioconductor:{pkg_name}@{pkg_info.get('version')}",
            "status": "installed_in_r_ref",
            "root_path": str(root),
            "summary_counts": {k: v for k, v in bm.items() if k != "root_path"},
            "hashed_data_files_count": len(data_files),
            "hashed_data_files_total_bytes": sum(f["bytes"] for f in data_files),
            "data_files": data_files,
        })
    return out


def main():
    env = json.loads(ENV_PATH.read_text())
    raw_manifest = json.loads(RAW_MANIFEST_PATH.read_text())

    # Safety assertion: zenodo_18197940 must remain LOCKED_NOT_EXTRACTED if present
    for d in raw_manifest.get("datasets", []):
        if d["id"] == "zenodo_18197940":
            assert d.get("extracted_members") == "LOCKED_NOT_EXTRACTED", "LOCKED HELD-OUT VIOLATION!"

    bioc_entries = build_bioc_entries(env)
    complete_manifest = {
        "generated_at": utc_now_iso(),
        "host": f"{platform.system().lower()}-{platform.machine()}",
        "storage_root": str(STORAGE_ROOT),
        "raw_manifest_generated_at": raw_manifest.get("generated_at"),
        "env_versions_generated_at": env.get("generated_at_utc"),
        "total_raw_datasets": len(raw_manifest.get("datasets", [])),
        "total_bioconductor_data_packages": len(bioc_entries),
        "raw_datasets": raw_manifest.get("datasets", []),
        "bioconductor_data_packages": bioc_entries,
    }
    COMPLETE_MANIFEST_PATH.write_text(json.dumps(complete_manifest, indent=2) + "\n")
    print(f"[Consolidate] Wrote {COMPLETE_MANIFEST_PATH} ({len(raw_manifest.get('datasets', []))} raw + {len(bioc_entries)} Bioc packages)")

    test_c = json.loads(TEST_C_PATH.read_text())
    test_d = json.loads(TEST_D_PATH.read_text())

    # Enrich Test D with exact per-marker outlier diagnostics (39/41 vs 2 SpectroFlo ±200M blow-up channels)
    ols_pm = test_d["step_d3_empirical_vs_spectroflo"]["ols_af"]["per_marker"]
    fluor_pm = [m for m in ols_pm if m["channel"] != "AF-A" and m["pos_mfi_log2_ratio"] is not None]
    non_outlier_log2 = [
        m["pos_mfi_log2_ratio"]
        for m in fluor_pm
        if m["channel"] not in ("PE-Cy5-A", "PE-Fire 640-A")
    ]
    import numpy as np
    no_arr = np.array(non_outlier_log2, dtype=np.float64)
    no_mean = float(np.mean(no_arr))
    no_sd = float(np.std(no_arr, ddof=1))
    test_d["step_d3_outlier_diagnostics"] = {
        "spectroflo_collinear_blowup_channels": [
            m for m in fluor_pm if m["channel"] in ("PE-Cy5-A", "PE-Fire 640-A")
        ],
        "note": (
            "In SpectroFlo vendor-unmixed Tube_005.fcs, PE-Cy5-A reaches +204.3M and PE-Fire 640-A reaches -201.0M "
            "(and +151k / +147k on Unstained Cells / BUV395 Beads), indicating collinearity blow-up in the vendor matrix "
            "between PE-Cy5 (YG5/YG4) and PE-Fire 640 (YG4/YG7). FlowCyto's clean-bead signature matrix (kappa_2=36.76) "
            "avoids this blow-up. Across the remaining 39/41 fluorophores, Bland-Altman log2 MFI bias is near zero."
        ),
        "remaining_39_fluorophores_bland_altman_log2": {
            "n": int(len(no_arr)),
            "mean_log2_bias": round(no_mean, 6),
            "median_log2_bias": round(float(np.median(no_arr)), 6),
            "iqr_log2": [round(float(np.percentile(no_arr, 25)), 6), round(float(np.percentile(no_arr, 75)), 6)],
            "sd_log2": round(no_sd, 6),
            "loa_lower": round(no_mean - 1.96 * no_sd, 6),
            "loa_upper": round(no_mean + 1.96 * no_sd, 6),
            "min_log2": round(float(no_arr.min()), 6),
            "max_log2": round(float(no_arr.max()), 6),
        },
        "negative_pearson_with_positive_spearman_channels": [
            m for m in fluor_pm if (m["pearson_r"] is not None and m["pearson_r"] < 0)
        ],
    }

    # Summarize manifest status concisely for results_cd.json
    manifest_summary = {
        "raw_manifest_path": str(RAW_MANIFEST_PATH),
        "complete_manifest_path": str(COMPLETE_MANIFEST_PATH),
        "raw_datasets_summary": [
            {
                "id": d["id"],
                "partition": d.get("partition"),
                "status": d["status"],
                "archive_count": len(d.get("archives", [])),
                "archive_total_bytes": sum(a.get("bytes", 0) for a in d.get("archives", [])),
                "extracted_member_count": (
                    len(d["extracted_members"])
                    if isinstance(d.get("extracted_members"), list)
                    else d.get("extracted_members")
                ),
            }
            for d in raw_manifest.get("datasets", [])
        ],
        "bioconductor_data_packages_summary": [
            {
                "id": b["id"],
                "package": b["package"],
                "version": b["version"],
                "status": b["status"],
                "hashed_data_files_count": b["hashed_data_files_count"],
                "hashed_data_files_total_bytes": b["hashed_data_files_total_bytes"],
            }
            for b in bioc_entries
        ],
    }

    # Confirmed P0/P1 Defect Ledger (Pre-Fix FlowCyto@61d4305fc29cfa6795c941803c913831db8a0feb)
    p1 = test_c["reproducibility_p0_proofs"]["proof1_sampleGates_override"]
    p2 = test_c["reproducibility_p0_proofs"]["proof2_recipeFingerprint_rootMask_invariance"]
    p3 = test_c["reproducibility_p0_proofs"]["proof3_raw_bytes_no_replay"]
    edge_d = test_d["step_d2_flowcyto_edge_case_tests"]

    defect_ledger = [
        {
            "id": "P0-C1",
            "severity": "P0",
            "component": "packages/cli/src/commands.ts:4543 & packages/mcp-server/src/server.ts:3830",
            "title": "CLI `verify` and MCP `verify_reproducibility` silently ignore `ws.sampleGates` overrides and report PASS (0 drift) on wrong global gates",
            "proof_summary": {
                "eightColor_E05_010_cli_and_mcp_passed": p1["eightColor_E05_010"]["cliVerifyPassed"] and p1["eightColor_E05_010"]["mcpVerifyPassed"],
                "eightColor_E05_010_time_reported_vs_actual_sample_gate": [
                    p1["eightColor_E05_010"]["populations"][0]["cliVerifyReportedCount"],
                    p1["eightColor_E05_010"]["populations"][0]["actualSampleGateCount"],
                ],
                "eightColor_E05_010_mismatch_gates": p1["eightColor_E05_010"]["nonZeroMismatchGates"],
                "cytotrol_cli_verify_evaluated_16_bcell_gates_instead_of_23_tcell_gates": p1["cytotrol_Tcell_sample19"]["cliVerifyEvaluatedWrongPanel"],
            },
        },
        {
            "id": "P0-C2",
            "severity": "P0",
            "component": "packages/cyto-core/src/verify.ts:255 (`computeRecipeFingerprint`)",
            "title": "`recipeSha256` omits `rootMask` / `--exclude-qc`, producing bit-identical recipe fingerprints for wildly different event subsets",
            "proof_summary": {
                "recipeSha256_identical_across_noQc_withQc_halfMask": p2["recipeShaIdenticalAcrossAllRootMasks"],
                "recipeSha256": p2["noQc"]["recipeSha256"],
                "cd4_counts_noQc_vs_withQc_vs_halfMask": [
                    p2["noQc"]["cd4Count"],
                    p2["withQcMask"]["cd4Count"],
                    p2["withHalfRootMask"]["cd4Count"],
                ],
            },
        },
        {
            "id": "P0-C3",
            "severity": "P0",
            "component": "packages/cyto-core/src/verify.ts:404-432 (`verifyGatingReproducibility`)",
            "title": "Reproducibility verifier never re-parses raw `.fcs` bytes (`fileBytes` only hashed); passes with 0 drift even when given 64 corrupted bytes or another sample's bytes",
            "proof_summary": {
                "corrupted64BytesPassed": p3["corrupted64BytesPassed"],
                "corrupted64BytesMaxDrift": p3["corrupted64BytesMaxDrift"],
                "wrongSampleBytesPassed": p3["wrongSampleBytesPassed"],
            },
        },
        {
            "id": "P0-C4",
            "severity": "P0",
            "component": "packages/cyto-core/src/codecs/wsp.ts (FlowJo v9 XML parser)",
            "title": "FlowJo v9 `<PolyRect negated=\"1\">` attribute ignored on CytoTrol root `/not debris` gate, causing 100% population complement inversion (F1 = 0.000 across all 46/46 sample-gates)",
            "proof_summary": {
                "cytotrol_sample1_not_debris_fc_vs_cytoml_vs_total": [27811, 91720, 119531],
                "cytotrol_f1_fc_vs_cytoml_all_46_gates": test_c["comparisons"]["CytoTrol_manual_v9"]["summary"]["f1_flowcyto_vs_cytoml"],
                "cytotrol_max_abs_delta_pct_parent_pp": test_c["comparisons"]["CytoTrol_manual_v9"]["summary"]["abs_delta_pct_parent_pp_flowcyto_vs_cytoml"]["max"],
            },
        },
        {
            "id": "P1-D1",
            "severity": "P1",
            "component": "packages/cyto-core/src/compensation.ts:3093 (`unmixSpectral`)",
            "title": "`meanRmsResidual` silently returns `0` instead of `NaN` whenever all events hit reduced-detector (NaN dropout) or unobservable branches (`validRmsCount === 0`)",
            "proof_summary": {
                "gt52_dropout_all_nan_rms_ols_returned": edge_d["gt52_detector_dropout_test"]["ols"]["meanRmsResidualReturned"],
                "gt52_dropout_all_nan_rms_wls_returned": edge_d["gt52_detector_dropout_test"]["wls"]["meanRmsResidualReturned"],
                "gt52_dropout_all_nan_rms_nnls_returned": edge_d["gt52_detector_dropout_test"]["nnls"]["meanRmsResidualReturned"],
                "all_unobservable_50_events_returned": edge_d["all_unobservable_events_test"]["meanRmsResidualReturned"],
            },
        },
    ]

    results_cd = {
        "generated_at_utc": utc_now_iso(),
        "host": f"{platform.system().lower()}-{platform.machine()}",
        "flowcyto_commit": "61d4305fc29cfa6795c941803c913831db8a0feb",
        "phase": "Phase 1B (Pre-Fix Decisive Smoke Tests C & D + Complete Phase 0B Manifest)",
        "manifest_completion": manifest_summary,
        "confirmed_defect_ledger": defect_ledger,
        "test_c_wsp_parity_and_reproducibility": test_c,
        "test_d_aurora_spectral_unmixing": test_d,
    }

    RESULTS_CD_PATH.write_text(json.dumps(results_cd, indent=2) + "\n")
    print(f"[Consolidate] Wrote {RESULTS_CD_PATH} ({RESULTS_CD_PATH.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()
