#!/usr/bin/env python3
"""
FlowCyto Paper Phase 1B — Test C (Python FlowKit 1.3.2 Reference Engine)

Evaluates real FlowJo workspaces on identical FCS files:
  1. whitews/FlowKit 8_color_ICS.wsp (3 LSR II FCS 3.1 files = 859,431 events)
  2. whitews/FlowKit 8_color_ICS_with_ellipse.wsp (same 3 files)
  3. Bioconductor flowWorkspaceData CytoTrol manual.xml (records v9 error)
  4. Zenodo 19221995 20250815.wsp & 20250307.wsp (records FCS 3.2 / derived-channel status)

Exports exact event counts, binary uint8 membership masks, and compensated-channel MFIs.
"""

from __future__ import annotations

import json
import os
import pathlib
import re
import tempfile
import numpy as np
import flowkit as fk

DATA_ROOT = pathlib.Path(
    os.environ.get("FLOWCYTO_PAPER_DATA")
    or os.path.join(tempfile.gettempdir(), "flowcyto-paper-data")
)
WORK_DIR = DATA_ROOT / "phase1" / "work_cd"
MASK_DIR = WORK_DIR / "masks_fk"
MASK_DIR.mkdir(parents=True, exist_ok=True)

FLOWKIT_8_DIR = (
    DATA_ROOT
    / "raw"
    / "track3_wsp"
    / "flowkit"
    / "extracted"
    / "FlowKit-f2159043b6a56e527d4baacf97490caf8354618e"
    / "data"
    / "8_color_data_set"
)
CYTOTROL_DIR = (
    DATA_ROOT
    / "envs"
    / "r-ref"
    / "lib"
    / "R"
    / "library"
    / "flowWorkspaceData"
    / "extdata"
)
ZENODO_19221995_DIR = DATA_ROOT / "raw" / "track1_fcs" / "zenodo_19221995" / "files"


def sanitize_id(s: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "_", str(s))


def run_flowkit_wsp(dataset_key: str, wsp_path: pathlib.Path, fcs_dir: pathlib.Path, mask_prefix: str):
    out = {
        "datasetKey": dataset_key,
        "wspPath": str(wsp_path),
        "status": "ok",
        "error": None,
        "samples": {},
    }
    try:
        ws = fk.Workspace(str(wsp_path), fcs_samples=str(fcs_dir))
        ws.analyze_samples(use_mp=False)
    except Exception as exc:
        out["status"] = "error"
        out["error"] = f"{type(exc).__name__}: {exc}"
        return out

    for sid in ws.get_sample_ids():
        sample = ws.get_sample(sid)
        comp_mat = ws.get_comp_matrix(sid)
        if comp_mat is not None:
            sample.apply_compensation(comp_mat)
            comp_events = sample.get_events(source="comp")
        else:
            comp_events = sample.get_events(source="raw")
        pnn_labels = list(sample.pnn_labels)
        pns_labels = list(sample.pns_labels)
        fluor_indices = [
            i for i, pnn in enumerate(pnn_labels)
            if not re.match(r"^(FSC|SSC|Time)", pnn, re.IGNORECASE)
        ]

        res = ws.get_gating_results(sid)
        rep = res.report
        n_events = int(sample.event_count)

        # Also extract FlowKit transforms & comp info for root-cause analysis
        tx_info = {}
        try:
            for ch, tx in ws.get_transforms(sid).items():
                tx_info[ch] = repr(tx)
        except Exception:
            pass

        gate_rows = []
        for _, row in rep.iterrows():
            gate_name = str(row["gate_name"])
            gate_path_tuple = tuple(row["gate_path"])
            # Construct canonical slash path excluding 'root'
            ancestors = [p for p in gate_path_tuple if p != "root"]
            full_path = "/" + "/".join(ancestors + [gate_name])

            mask_bool = res.get_gate_membership(gate_name, gate_path=gate_path_tuple)
            mask_u8 = np.asarray(mask_bool, dtype=np.uint8)
            count = int(mask_u8.sum())
            assert count == int(row["count"]), f"Count mismatch for {sid} {full_path}: {count} vs {row['count']}"

            parent_count = n_events
            if ancestors:
                p_name = ancestors[-1]
                p_path = tuple(gate_path_tuple[:-1])
                p_mask = res.get_gate_membership(p_name, gate_path=p_path)
                parent_count = int(np.asarray(p_mask, dtype=np.uint8).sum())

            mask_file = MASK_DIR / f"{mask_prefix}__{sanitize_id(sid)}__{sanitize_id(full_path)}.u8"
            mask_u8.tofile(mask_file)

            mfis = {}
            if count > 0:
                sub = comp_events[mask_bool]
                for idx in fluor_indices:
                    vals = sub[:, idx]
                    vals = vals[np.isfinite(vals)]
                    mfis[pnn_labels[idx]] = float(np.median(vals)) if len(vals) > 0 else None

            gate_rows.append({
                "gateName": gate_name,
                "gatePath": full_path,
                "gateType": str(row.get("gate_type", "")),
                "count": count,
                "parentCount": parent_count,
                "pctParent": (count / parent_count * 100.0) if parent_count > 0 else 0.0,
                "pctTotal": (count / n_events * 100.0) if n_events > 0 else 0.0,
                "maskFile": str(mask_file),
                "mfis": mfis,
            })

        out["samples"][sid] = {
            "eventCount": n_events,
            "pnnLabels": pnn_labels,
            "pnsLabels": pns_labels,
            "transforms": tx_info,
            "gates": gate_rows,
        }
    return out


def main():
    print("[FlowKit Test C] Running FlowKit 1.3.2 reference engine...")
    payload = {
        "engine": "FlowKit",
        "version": fk.__version__,
        "datasets": {
            "8_color_ICS": run_flowkit_wsp(
                "8_color_ICS",
                FLOWKIT_8_DIR / "8_color_ICS.wsp",
                FLOWKIT_8_DIR / "fcs_files",
                "8color",
            ),
            "8_color_ICS_with_ellipse": run_flowkit_wsp(
                "8_color_ICS_with_ellipse",
                FLOWKIT_8_DIR / "8_color_ICS_with_ellipse.wsp",
                FLOWKIT_8_DIR / "fcs_files",
                "8color_ell",
            ),
            "CytoTrol_manual_v9": run_flowkit_wsp(
                "CytoTrol_manual_v9",
                CYTOTROL_DIR / "manual.xml",
                CYTOTROL_DIR,
                "cytotrol",
            ),
            "zenodo_19221995_20250815": run_flowkit_wsp(
                "zenodo_19221995_20250815",
                ZENODO_19221995_DIR / "20250815.wsp",
                ZENODO_19221995_DIR,
                "zen0815",
            ),
            "zenodo_19221995_20250307": run_flowkit_wsp(
                "zenodo_19221995_20250307",
                ZENODO_19221995_DIR / "20250307.wsp",
                ZENODO_19221995_DIR,
                "zen0307",
            ),
        },
    }
    out_path = WORK_DIR / "test_c_flowkit.json"
    out_path.write_text(json.dumps(payload, indent=2) + "\n")
    print(f"[FlowKit Test C] Wrote {out_path}")


if __name__ == "__main__":
    main()
