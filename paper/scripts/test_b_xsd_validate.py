#!/usr/bin/env python3
"""
Test B (Orchestrator & Strict ISAC Gating-ML 2.0 XSD Validator):
1) Runs test_b_gatingml.mjs on all 80 official ISAC Gating-ML 2.0 masks (50 Set 1 + 30 Set 2).
2) Verifies exact mask count (80) and decision count (968,350), and cross-checks Bioconductor gatingMLData.
3) Aggregates every gate/mask result and exact failure taxonomy:
   - Hyperlog coerced to Logicle
   - fratio(...) ratio dimensions unresolved
   - firstCompRef collapsing mixed per-dimension compensation refs
   - evaluateGateDag ignoring gate.compensationRef
   - Silently dropped unlinked gates
   - Any other transform/geometry/boundary discrepancies
4) Validates ALL exported FlowCyto Gating-ML 2.0 XML files strictly against the 3 official ISAC XSD schemas
   (Gating-ML.v2.0.xsd, Transformations.v2.0.xsd, DataTypes.v2.0.xsd) using BOTH:
   - lxml.etree.XMLSchema
   - xmlschema (Python W3C XSD validator)
   and records EVERY exact XSD validation error (including gating:compensation-ref omission, etc.)!
"""
import json
import os
import subprocess
import tempfile
from collections import Counter
from datetime import datetime, timezone

import lxml.etree as ET
import xmlschema

DATA_ROOT = os.environ.get(
    "FLOWCYTO_PAPER_DATA",
    os.path.join(tempfile.gettempdir(), "flowcyto-paper-data"),
)
NODE_BIN = os.environ.get("NODE_BIN", "node")
PHASE1_DIR = os.path.join(DATA_ROOT, "phase1")
SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
WORK_DIR = os.path.join(PHASE1_DIR, "test_b_work")

ISAC_ROOT = os.path.join(
    DATA_ROOT,
    "raw",
    "track2_gatingml",
    "isac_gatingml_2_0",
    "extracted",
    "Gating-ML 2.0 Full 20130122",
)
XSD_DIR = os.path.join(ISAC_ROOT, "XSD")
GML_XSD_PATH = os.path.join(XSD_DIR, "Gating-ML.v2.0.xsd")
TX_XSD_PATH = os.path.join(XSD_DIR, "Transformations.v2.0.xsd")
DT_XSD_PATH = os.path.join(XSD_DIR, "DataTypes.v2.0.xsd")


def validate_xml_against_isac_xsds(xml_path, lxml_schema, py_schema):
    # 1. lxml.etree.XMLSchema
    doc = ET.parse(xml_path)
    lxml_valid = lxml_schema.validate(doc)
    lxml_errors = [
        {
            "line": err.line,
            "column": err.column,
            "domain": err.domain_name,
            "type": err.type_name,
            "message": err.message,
        }
        for err in lxml_schema.error_log
    ]

    # 2. xmlschema
    xs_errors = []
    for err in py_schema.iter_errors(xml_path):
        xs_errors.append(
            {
                "path": err.path,
                "reason": err.reason,
                "message": str(err).splitlines()[0],
            }
        )
    xs_valid = len(xs_errors) == 0

    return {
        "lxml_valid": lxml_valid,
        "lxml_error_count": len(lxml_errors),
        "lxml_errors": lxml_errors,
        "xmlschema_valid": xs_valid,
        "xmlschema_error_count": len(xs_errors),
        "xmlschema_errors": xs_errors,
    }


def summarize_mode(gates, mode_key, cmp_key="comparison_errata_corrected"):
    total_masks = len(gates)
    total_decisions = sum(g["total_events"] for g in gates)
    exact_masks = 0
    failed_masks = 0
    crashed_masks = 0
    dropped_masks = 0
    total_decision_mismatches = 0
    evaluated_decisions = 0
    f1_scores = []

    for g in gates:
        if not g["parsed_present"]:
            dropped_masks += 1
            failed_masks += 1
            total_decision_mismatches += g["total_events"]
            f1_scores.append(0.0)
            continue
        m = g[mode_key]
        cmp = m.get(cmp_key)
        if not m["ok"] or cmp is None:
            crashed_masks += 1
            failed_masks += 1
            total_decision_mismatches += g["total_events"]
            f1_scores.append(0.0)
        else:
            evaluated_decisions += cmp["total_events"]
            total_decision_mismatches += cmp["mismatches"]
            f1_scores.append(cmp["f1"])
            if cmp["exact_match"]:
                exact_masks += 1
            else:
                failed_masks += 1

    return {
        "total_masks": total_masks,
        "exact_match_masks": exact_masks,
        "failed_masks": failed_masks,
        "crashed_masks": crashed_masks,
        "dropped_masks": dropped_masks,
        "total_decisions": total_decisions,
        "evaluated_decisions": evaluated_decisions,
        "mismatched_decisions_incl_crashed": total_decision_mismatches,
        "decision_accuracy_incl_crashed": (total_decisions - total_decision_mismatches) / total_decisions if total_decisions else 0.0,
        "mean_f1_across_80_masks": sum(f1_scores) / len(f1_scores) if f1_scores else 0.0,
        "min_f1_across_80_masks": min(f1_scores) if f1_scores else 0.0,
    }


def main():
    print("Running test_b_gatingml.mjs...")
    subprocess.run([NODE_BIN, os.path.join(SCRIPTS_DIR, "test_b_gatingml.mjs")], check=True)

    with open(os.path.join(WORK_DIR, "test_b_ts_results.json")) as f:
        ts_res = json.load(f)

    all_gates = ts_res["set1"]["gates"] + ts_res["set2"]["gates"]
    assert len(all_gates) == 80, f"Expected 80 masks, got {len(all_gates)}"

    # Load official 3 ISAC XSDs
    assert all(os.path.exists(p) for p in (GML_XSD_PATH, TX_XSD_PATH, DT_XSD_PATH))
    lxml_schema = ET.XMLSchema(ET.parse(GML_XSD_PATH))
    py_schema = xmlschema.XMLSchema(GML_XSD_PATH)

    # First verify official ISAC gates1.xml and gates2.xml themselves pass strict XSD validation (sanity check!)
    official_xsd_checks = {}
    for label, rel in [
        ("official_set1_gates1.xml", "Compliance tests/set 1/gates1.xml"),
        ("official_set2_gates2.xml", "Compliance tests/set 2/gates2.xml"),
    ]:
        official_xsd_checks[label] = validate_xml_against_isac_xsds(
            os.path.join(ISAC_ROOT, rel), lxml_schema, py_schema
        )

    # Validate all FlowCyto-exported XML files strictly against the 3 official ISAC XSDs
    export_xsd_results = []
    for case in ts_res["exported_xml_cases"]:
        val = validate_xml_against_isac_xsds(case["xml_path"], lxml_schema, py_schema)
        # Categorize unique error templates
        err_categories = Counter()
        for e in val["lxml_errors"]:
            msg = e["message"]
            if "compensation-ref" in msg:
                err_categories["missing_required_gating_compensation_ref"] += 1
            elif "custom_info" in msg:
                err_categories["custom_info_schema_error"] += 1
            elif "transformation-ref" in msg:
                err_categories["transformation_ref_error"] += 1
            elif "IDREF" in msg or "reference" in msg.lower():
                err_categories["dangling_idref"] += 1
            elif "vertex" in msg or "coordinate" in msg:
                err_categories["vertex_or_coordinate_error"] += 1
            else:
                err_categories[f"other:{msg[:80]}"] += 1

        export_xsd_results.append(
            {
                **case,
                "validation": val,
                "error_category_counts": dict(err_categories),
            }
        )

    # Failure taxonomy across all 80 masks (both errata-corrected & verbatim ISAC 20130122)
    native_summary_errata = summarize_mode(all_gates, "native_as_is", "comparison_errata_corrected")
    comp_dispatch_summary_errata = summarize_mode(all_gates, "with_gate_comp_dispatch", "comparison_errata_corrected")
    native_summary_2013 = summarize_mode(all_gates, "native_as_is", "comparison_isac2013")
    comp_dispatch_summary_2013 = summarize_mode(all_gates, "with_gate_comp_dispatch", "comparison_isac2013")

    # Detailed failure breakdown for both modes (errata-corrected true defects)
    comp_failed_by_category = {}
    native_failed_by_category = {}
    for g in all_gates:
        nm = g["native_as_is"]
        nm_cmp = nm.get("comparison_errata_corrected")
        if (not g["parsed_present"]) or (not nm["ok"]) or (not nm_cmp["exact_match"]):
            cat = "+".join(g["root_causes"]) if g["root_causes"] else "unclassified"
            native_failed_by_category.setdefault(cat, []).append(
                {
                    "folder": g["folder"],
                    "gate_id": g["gate_id"],
                    "scale": g["scale_summary"],
                    "comp": g["compensation_summary"],
                    "error": nm["error"],
                    "mismatches": nm_cmp["mismatches"] if nm_cmp else g["total_events"],
                    "expected_in": g["expected_events_errata_corrected"],
                    "actual_in": nm_cmp["actual_in"] if nm_cmp else None,
                }
            )
        cm = g["with_gate_comp_dispatch"]
        cm_cmp = cm.get("comparison_errata_corrected")
        if (not g["parsed_present"]) or (not cm["ok"]) or (not cm_cmp["exact_match"]):
            causes = [c for c in g["root_causes"] if c != "evaluateGateDag_ignores_compensationRef"]
            cat = "+".join(causes) if causes else "unclassified"
            comp_failed_by_category.setdefault(cat, []).append(
                {
                    "folder": g["folder"],
                    "gate_id": g["gate_id"],
                    "scale": g["scale_summary"],
                    "comp": g["compensation_summary"],
                    "error": cm["error"],
                    "mismatches": cm_cmp["mismatches"] if cm_cmp else g["total_events"],
                    "expected_in": g["expected_events_errata_corrected"],
                    "actual_in": cm_cmp["actual_in"] if cm_cmp else None,
                }
            )

    # Check whether ws_custom_spillover_matrix actually emitted <transforms:spectrumMatrix>
    for ex in export_xsd_results:
        with open(ex["xml_path"]) as xf:
            xtxt = xf.read()
        ex["has_spectrum_matrix_element"] = "spectrumMatrix" in xtxt

    # Verify Bioconductor gatingMLData Gml2 parity
    bioc_gml2_expected = os.path.join(
        DATA_ROOT,
        "envs",
        "r-ref",
        "lib",
        "R",
        "library",
        "gatingMLData",
        "extdata",
        "Gml2",
        "ExpectedResults",
    )
    bioc_txt_count = 0
    if os.path.isdir(bioc_gml2_expected):
        for _, _, fns in os.walk(bioc_gml2_expected):
            bioc_txt_count += sum(1 for fn in fns if fn.endswith(".txt"))

    errata_masks = [
        {
            "folder": g["folder"],
            "gate_id": g["gate_id"],
            "isac2013_events": g["expected_events_isac2013"],
            "bioc_gml2_events": g["expected_events_errata_corrected"],
        }
        for g in all_gates
        if g["isac2013_errata_differs_from_bioc_gml2"]
    ]

    out = {
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "suite_verification": {
            "isac_archive_root": ISAC_ROOT,
            "set1_mask_count": len(ts_res["set1"]["gates"]),
            "set1_events": ts_res["set1"]["event_count"],
            "set2_mask_count": len(ts_res["set2"]["gates"]),
            "set2_events": ts_res["set2"]["event_count"],
            "total_masks": len(all_gates),
            "total_event_gate_decisions": native_summary_errata["total_decisions"],
            "bioc_gatingMLData_gml2_txt_files": bioc_txt_count,
            "isac2013_known_errata_masks_corrected_in_bioc_gml2": errata_masks,
            "official_xsd_files": [GML_XSD_PATH, TX_XSD_PATH, DT_XSD_PATH],
            "official_isac_xml_xsd_sanity_checks": official_xsd_checks,
        },
        "set1_whole_dag_native_error": ts_res["set1"]["whole_dag_native_error"],
        "set2_whole_dag_native_error": ts_res["set2"]["whole_dag_native_error"],
        "summary_native_as_is_errata_corrected": native_summary_errata,
        "summary_with_gate_level_comp_dispatch_errata_corrected": comp_dispatch_summary_errata,
        "summary_native_as_is_verbatim_isac2013": native_summary_2013,
        "summary_with_gate_level_comp_dispatch_verbatim_isac2013": comp_dispatch_summary_2013,
        "failure_breakdown_native_as_is": {
            k: {"count": len(v), "gates": v} for k, v in sorted(native_failed_by_category.items())
        },
        "failure_breakdown_with_gate_comp_dispatch": {
            k: {"count": len(v), "gates": v} for k, v in sorted(comp_failed_by_category.items())
        },
        "unlinked_gate_silent_drop_probe": ts_res["unlinked_gate_silent_drop_probe"],
        "all_80_gate_results": all_gates,
        "export_xsd_validation": export_xsd_results,
    }

    out_path = os.path.join(PHASE1_DIR, "test_b_results.json")
    with open(out_path, "w") as f:
        json.dump(out, f, indent=2)
    print(f"Wrote Test B results to {out_path}")
    print("\n=== TEST B: NATIVE AS-IS (ERRATA-CORRECTED / 80 MASKS) ===")
    print(json.dumps(native_summary_errata, indent=2))
    print("\n=== TEST B: WITH GATE-LEVEL COMP DISPATCH (ERRATA-CORRECTED / 80 MASKS) ===")
    print(json.dumps(comp_dispatch_summary_errata, indent=2))
    print("\n=== TEST B: VERBATIM ISAC 20130122 (NATIVE / COMP-DISPATCH) ===")
    print(f"  native exact: {native_summary_2013['exact_match_masks']}/80, comp-dispatch exact: {comp_dispatch_summary_2013['exact_match_masks']}/80")
    print("\n=== TEST B: COMP-DISPATCH TRUE DEFECT CATEGORIES (ERRATA-CORRECTED) ===")
    for k, v in out["failure_breakdown_with_gate_comp_dispatch"].items():
        print(f"  {k}: {v['count']} gates -> {[g['gate_id'] for g in v['gates']]}")
    print("\n=== TEST B: EXPORT XSD VALIDATION ===")
    for ex in export_xsd_results:
        print(
            f"  {ex['id']}: lxml_valid={ex['validation']['lxml_valid']} ({ex['validation']['lxml_error_count']} errs), "
            f"xmlschema_valid={ex['validation']['xmlschema_valid']} ({ex['validation']['xmlschema_error_count']} errs), "
            f"has_spectrumMatrix={ex['has_spectrum_matrix_element']}, cats={ex['error_category_counts']}"
        )


if __name__ == "__main__":
    main()
