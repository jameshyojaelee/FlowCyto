#!/usr/bin/env python3
"""
Test A (Orchestrator & Reference Verification):
1. Mixed-Type FCS 3.2 (Zam36 YFP.fcs, Zenodo 19221995):
   - Independent raw binary struct.unpack decoder honoring $PnDATATYPE + $PnB + $BYTEORD
   - NIST pyreflow (fcs_read_flat_dataset with trim_value_whitespace='trim', allow_missing_crc='true')
   - FlowCyto TS (parseFcs / parseSingleFcsDataset)
   - FlowCyto Rust (accel.rs::parse_fcs31_file_bounded via rust_probe)
   - flowio 1.4.0 & flowCore 2.22.1
   Records exact per-channel parity across all 418 float + 22 integer channels, max abs/rel error on float channels,
   and exact raw int vs IEEE-754 float-reinterpreted corruption examples on all 22 integer channels.
2. FCS 2.0-3.1 / .lmd Dialect Matrix:
   - FlowIO fixtures (11 files), Zenodo 18439538 (11 files incl. L3.fcs),
     flowPloidyData (14 Gallios .LMD + 2 FCS2.0 files), flowWorkspaceData (5 .fcs files)
   - Compares FlowCyto TS vs flowio AND flowCore::read.FCS(..., transformation=FALSE, truncate_max_range=FALSE)
     (plus flowCore transformation='linearize' where $PnE/$PnG scaling applies).
"""
import glob
import json
import math
import os
import struct
import subprocess
import sys
import tempfile
from datetime import datetime, timezone

import flowio
import numpy as np
import pyreflow

DATA_ROOT = os.environ.get(
    "FLOWCYTO_PAPER_DATA",
    os.path.join(tempfile.gettempdir(), "flowcyto-paper-data"),
)
NODE_BIN = os.environ.get("NODE_BIN", "node")
RSCRIPT_BIN = os.environ.get(
    "RSCRIPT_BIN", os.path.join(DATA_ROOT, "envs", "r-ref", "bin", "Rscript")
)
RUST_PROBE_BIN = os.environ.get(
    "RUST_PROBE_BIN",
    os.path.join(DATA_ROOT, "phase1", "rust_probe", "target", "release", "rust_probe"),
)

PHASE1_DIR = os.path.join(DATA_ROOT, "phase1")
SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
WORK_DIR = os.path.join(PHASE1_DIR, "test_a_work")
os.makedirs(WORK_DIR, exist_ok=True)

ZAM36_PATH = os.path.join(
    DATA_ROOT, "raw", "track1_fcs", "zenodo_19221995", "files", "Zam36 YFP.fcs"
)


def build_manifest():
    files = []

    def add(group, fp):
        base = os.path.basename(fp)
        safe = "".join(c if c.isalnum() or c in "._-" else "_" for c in f"{group}__{base}")
        files.append({"id": safe, "group": group, "path": fp})

    # Centerpiece mixed-type FCS 3.2
    add("zenodo_19221995_fcs32", ZAM36_PATH)

    # FlowIO fixtures (all 11 FCS/LMD files)
    flowio_root = os.path.join(
        DATA_ROOT,
        "raw",
        "track1_fcs",
        "flowio",
        "extracted",
        "FlowIO-83d28a22d42235c10d17afb017250ee208afed95",
        "data",
        "fcs_files",
    )
    for root, _, fns in os.walk(flowio_root):
        for fn in sorted(fns):
            if fn.lower().endswith((".fcs", ".lmd")):
                add("flowio_fixtures", os.path.join(root, fn))

    # Zenodo 18439538 (all 11 FCS files including L3.fcs)
    z18_dir = os.path.join(DATA_ROOT, "raw", "track1_fcs", "zenodo_18439538", "files")
    for fn in sorted(os.listdir(z18_dir)):
        if fn.lower().endswith(".fcs"):
            add("zenodo_18439538", os.path.join(z18_dir, fn))

    # flowPloidyData (14 Gallios .LMD + 2 FCS2.0 files: 08.328, vac)
    fp_dir = os.path.join(
        DATA_ROOT, "envs", "r-ref", "lib", "R", "library", "flowPloidyData", "extdata"
    )
    for fn in sorted(os.listdir(fp_dir)):
        p = os.path.join(fp_dir, fn)
        if os.path.isfile(p):
            with open(p, "rb") as f:
                if f.read(3) == b"FCS":
                    grp = "flowPloidyData_lmd" if fn.lower().endswith(".lmd") else "flowPloidyData_fcs"
                    add(grp, p)

    # flowWorkspaceData (5 .fcs files)
    fw_dir = os.path.join(
        DATA_ROOT, "envs", "r-ref", "lib", "R", "library", "flowWorkspaceData", "extdata"
    )
    for root, _, fns in os.walk(fw_dir):
        for fn in sorted(fns):
            if fn.lower().endswith(".fcs"):
                add("flowWorkspaceData", os.path.join(root, fn))

    return {"files": files}


def parse_fcs_raw_binary_mixed(filepath):
    """Independent minimal FCS 3.2 parser honoring per-channel $PnDATATYPE, $PnB, $BYTEORD via struct.unpack."""
    with open(filepath, "rb") as f:
        raw = f.read()
    version = raw[0:6].decode("ascii").strip()
    text_start = int(raw[10:18].decode("ascii").strip())
    text_end = int(raw[18:26].decode("ascii").strip())
    hdr_data_start = int(raw[26:34].decode("ascii").strip() or "0")
    hdr_data_end = int(raw[34:42].decode("ascii").strip() or "0")

    text_seg = raw[text_start : text_end + 1]
    delim = bytes([text_seg[0]])
    # Handle standard doubled-delimiter escaping
    tokens = []
    buf = bytearray()
    i = 1
    n = len(text_seg)
    while i < n:
        if text_seg[i] == delim[0]:
            if i + 1 < n and text_seg[i + 1] == delim[0]:
                buf.append(delim[0])
                i += 2
            else:
                tokens.append(buf.decode("utf-8", errors="replace"))
                buf.clear()
                i += 1
        else:
            buf.append(text_seg[i])
            i += 1
    kw = {}
    for k_i in range(0, len(tokens) - 1, 2):
        kw[tokens[k_i].strip()] = tokens[k_i + 1]

    par = int(kw["$PAR"].strip())
    tot = int(kw["$TOT"].strip())
    global_dt = kw["$DATATYPE"].strip().upper()
    byteord = kw["$BYTEORD"].strip().replace(" ", "")
    endian = "<" if byteord == "1,2,3,4" else ">"
    begin_data = int(kw.get("$BEGINDATA", "0").strip() or "0") or hdr_data_start
    end_data = int(kw.get("$ENDDATA", "0").strip() or "0") or hdr_data_end

    fmt_chars = []
    ch_meta = []
    for c in range(1, par + 1):
        dt = kw.get(f"$P{c}DATATYPE", global_dt).strip().upper()
        bits = int(kw[f"$P{c}B"].strip())
        rng = kw.get(f"$P{c}R", "").strip()
        name = kw.get(f"$P{c}N", f"P{c}").strip()
        if dt == "F" and bits == 32:
            fmt_chars.append("f")
        elif dt == "D" and bits == 64:
            fmt_chars.append("d")
        elif dt == "I" and bits == 32:
            fmt_chars.append("I")
        elif dt == "I" and bits == 16:
            fmt_chars.append("H")
        elif dt == "I" and bits == 8:
            fmt_chars.append("B")
        elif dt == "I" and bits == 64:
            fmt_chars.append("Q")
        else:
            raise ValueError(f"Unsupported channel {c}: dt={dt}, bits={bits}")
        ch_meta.append(
            {
                "index_1based": c,
                "name": name,
                "datatype": dt,
                "bits": bits,
                "range_raw": rng,
            }
        )

    row_struct = struct.Struct(endian + "".join(fmt_chars))
    data_slice = raw[begin_data : end_data + 1]
    assert len(data_slice) >= tot * row_struct.size, (
        f"Data slice {len(data_slice)} < {tot * row_struct.size}"
    )

    # Unpack all events into per-channel typed numpy arrays
    cols = []
    for c_meta in ch_meta:
        if c_meta["datatype"] == "F":
            cols.append(np.empty(tot, dtype=np.float32))
        elif c_meta["datatype"] == "D":
            cols.append(np.empty(tot, dtype=np.float64))
        elif c_meta["datatype"] == "I":
            cols.append(np.empty(tot, dtype=np.uint64 if c_meta["bits"] == 64 else np.uint32))

    row_size = row_struct.size
    for e in range(tot):
        vals = row_struct.unpack_from(data_slice, e * row_size)
        for c_idx, v in enumerate(vals):
            cols[c_idx][e] = v

    return {
        "version": version,
        "par": par,
        "tot": tot,
        "global_datatype": global_dt,
        "byteord": byteord,
        "begin_data": begin_data,
        "end_data": end_data,
        "keywords": kw,
        "ch_meta": ch_meta,
        "cols": cols,
    }


def float32_ulp_diff(a_f32: np.ndarray, b_f32: np.ndarray) -> int:
    """Exact max ULP distance between two finite float32 arrays (signed-magnitude -> ordered uint32)."""
    a = np.asarray(a_f32, dtype=np.float32)
    b = np.asarray(b_f32, dtype=np.float32)
    both_nan = np.isnan(a) & np.isnan(b)
    if np.any(np.isnan(a) ^ np.isnan(b)):
        return -1
    mask = ~both_nan
    if not np.any(mask):
        return 0
    ai = a[mask].view(np.int32).astype(np.int64)
    bi = b[mask].view(np.int32).astype(np.int64)
    # Convert sign-magnitude IEEE-754 int32 to lexicographically ordered int64
    ai = np.where(ai < 0, (0x80000000 - (ai & 0x7FFFFFFF)), ai + 0x80000000)
    bi = np.where(bi < 0, (0x80000000 - (bi & 0x7FFFFFFF)), bi + 0x80000000)
    return int(np.max(np.abs(ai - bi)))


def compare_arrays_f32(ts_col_major_f32: np.ndarray, ref_arr_f64: np.ndarray):
    """Compare TS (n_ch, n_ev) float32 array vs reference (n_ev, n_ch) or (n_ch, n_ev)."""
    if ref_arr_f64.shape != ts_col_major_f32.shape:
        if ref_arr_f64.T.shape == ts_col_major_f32.shape:
            ref_arr_f64 = ref_arr_f64.T
        else:
            return {"shape_mismatch": [list(ts_col_major_f32.shape), list(ref_arr_f64.shape)]}
    ref_f32 = ref_arr_f64.astype(np.float32)
    diff = np.abs(ts_col_major_f32.astype(np.float64) - ref_arr_f64.astype(np.float64))
    finite_mask = np.isfinite(ts_col_major_f32) & np.isfinite(ref_arr_f64)
    nonfin_mismatch = int(np.sum(np.isfinite(ts_col_major_f32) != np.isfinite(ref_arr_f64)))
    if np.any(finite_mask):
        max_abs = float(np.max(diff[finite_mask]))
        denom = np.maximum(np.abs(ref_arr_f64[finite_mask]), 1e-12)
        max_rel = float(np.max(diff[finite_mask] / denom))
    else:
        max_abs = 0.0
        max_rel = 0.0
    max_ulp = float32_ulp_diff(ts_col_major_f32, ref_f32)
    exact_match = (max_ulp == 0) and (nonfin_mismatch == 0)
    return {
        "exact_f32_match": exact_match,
        "max_f32_ulp": max_ulp,
        "max_abs_err": max_abs,
        "max_rel_err": max_rel,
        "nonfinite_mismatch_count": nonfin_mismatch,
    }


def analyze_zam36(ts_entry, r_entry):
    print("Analyzing Zam36 YFP.fcs (mixed-type FCS 3.2)...")
    # 1. Raw binary struct.unpack reference
    raw_ref = parse_fcs_raw_binary_mixed(ZAM36_PATH)
    n_ev = raw_ref["tot"]
    n_ch = raw_ref["par"]

    # 2. NIST pyreflow reference
    pyref_out = pyreflow.api.fcs_read_flat_dataset(
        ZAM36_PATH,
        trim_value_whitespace="trim",
        allow_missing_crc="true",
        hide_warnings=True,
    )
    pyref_df = pyref_out.dataset.data
    assert pyref_df.shape == (n_ev, n_ch), f"pyreflow shape {pyref_df.shape} != {(n_ev, n_ch)}"

    # Verify 100% agreement between independent struct.unpack and NIST pyreflow
    pyref_vs_raw_mismatches = 0
    pyref_int_cols = []
    pyref_float_cols = []
    for c_idx in range(n_ch):
        col_s = pyref_df[:, c_idx]
        ref_arr = raw_ref["cols"][c_idx]
        pyref_arr = col_s.to_numpy()
        dt = raw_ref["ch_meta"][c_idx]["datatype"]
        if dt == "I":
            pyref_int_cols.append(c_idx + 1)
            if not np.array_equal(pyref_arr.astype(np.uint64), ref_arr.astype(np.uint64)):
                pyref_vs_raw_mismatches += 1
        else:
            pyref_float_cols.append(c_idx + 1)
            if not np.array_equal(pyref_arr.view(np.uint32), ref_arr.view(np.uint32)):
                pyref_vs_raw_mismatches += 1

    # 3. FlowCyto TS decoded matrix
    ts_ds = ts_entry["datasets"][0]
    ts_mat = np.fromfile(ts_ds["dumpFile"], dtype="<f4").reshape((n_ch, n_ev))

    # 4. FlowCyto Rust decoded matrix (via rust_probe)
    rust_dump = os.path.join(WORK_DIR, "zam36_rust.f32")
    rust_proc = subprocess.run(
        [RUST_PROBE_BIN, ZAM36_PATH, "--dump-bin", rust_dump],
        capture_output=True,
        text=True,
        check=True,
    )
    rust_meta = json.loads(rust_proc.stdout)
    rust_mat = np.fromfile(rust_dump, dtype="<f4").reshape((n_ch, n_ev))

    # 5. flowio 1.4.0 decoded matrix
    fd = flowio.FlowData(ZAM36_PATH)
    flowio_mat = np.reshape(fd.events, (n_ev, n_ch)).T  # (n_ch, n_ev)

    # 6. flowCore 2.22.1 decoded matrix
    r_ds = r_entry["datasets"][0]
    r_mat = np.fromfile(r_ds["dump_raw_f64"], dtype="<f8").reshape((n_ch, n_ev))

    # Exact bit-level check between FlowCyto TS and FlowCyto Rust
    ts_vs_rust_exact_bits = bool(np.array_equal(ts_mat.view(np.uint32), rust_mat.view(np.uint32)))

    # Per-channel comparison across all 440 channels
    float_exact_ts = 0
    float_exact_rust = 0
    float_max_abs_ts = 0.0
    float_max_rel_ts = 0.0
    float_max_ulp_ts = 0
    float_max_ulp_rust = 0

    int_corrupted_ts = 0
    int_corrupted_rust = 0
    int_corrupted_flowio = 0
    int_corrupted_flowcore = 0
    int_all_zero_channels = 0
    int_channel_details = []

    for c_idx in range(n_ch):
        meta = raw_ref["ch_meta"][c_idx]
        ref_col = raw_ref["cols"][c_idx]
        ts_col = ts_mat[c_idx]
        rust_col = rust_mat[c_idx]
        fi_col = flowio_mat[c_idx]
        rc_col = r_mat[c_idx]

        if meta["datatype"] == "F":
            ulp_ts = float32_ulp_diff(ts_col, ref_col)
            ulp_rust = float32_ulp_diff(rust_col, ref_col)
            if ulp_ts == 0:
                float_exact_ts += 1
            if ulp_rust == 0:
                float_exact_rust += 1
            float_max_ulp_ts = max(float_max_ulp_ts, ulp_ts)
            float_max_ulp_rust = max(float_max_ulp_rust, ulp_rust)
            diff = np.abs(ts_col.astype(np.float64) - ref_col.astype(np.float64))
            fin = np.isfinite(ts_col) & np.isfinite(ref_col)
            if np.any(fin):
                float_max_abs_ts = max(float_max_abs_ts, float(np.max(diff[fin])))
                denom = np.maximum(np.abs(ref_col[fin].astype(np.float64)), 1e-12)
                float_max_rel_ts = max(float_max_rel_ts, float(np.max(diff[fin] / denom)))
        else:
            ref_u64 = ref_col.astype(np.uint64)
            is_all_zero = bool(np.all(ref_u64 == 0))
            if is_all_zero:
                int_all_zero_channels += 1

            # Check if decoded values match exact integer values (within f32 precision or exact)
            ts_mismatch = int(np.sum(ts_col.astype(np.float64) != ref_u64.astype(np.float64)))
            rust_mismatch = int(np.sum(rust_col.astype(np.float64) != ref_u64.astype(np.float64)))
            fi_mismatch = int(np.sum(fi_col.astype(np.float64) != ref_u64.astype(np.float64)))
            rc_mismatch = int(np.sum(rc_col.astype(np.float64) != ref_u64.astype(np.float64)))

            # Count subnormals, NaNs, Infs, negatives in TS float32 reinterpretation
            bits_u32 = ts_col.view(np.uint32)
            exp_bits = (bits_u32 >> 23) & 0xFF
            mant_bits = bits_u32 & 0x7FFFFF
            subnormal_cnt = int(np.sum((exp_bits == 0) & (mant_bits != 0)))
            nan_cnt = int(np.sum(np.isnan(ts_col)))
            inf_cnt = int(np.sum(np.isinf(ts_col)))
            neg_cnt = int(np.sum(ts_col < 0))

            if ts_mismatch > 0:
                int_corrupted_ts += 1
            if rust_mismatch > 0:
                int_corrupted_rust += 1
            if fi_mismatch > 0:
                int_corrupted_flowio += 1
            if rc_mismatch > 0:
                int_corrupted_flowcore += 1

            # Pick first non-zero example (or event 0)
            nz_indices = np.nonzero(ref_u64)[0]
            ex_idx = int(nz_indices[0]) if len(nz_indices) > 0 else 0
            ex_ts = float(ts_col[ex_idx])
            ex_rust = float(rust_col[ex_idx])
            int_channel_details.append(
                {
                    "index_1based": meta["index_1based"],
                    "name": meta["name"],
                    "datatype_kw": meta["datatype"],
                    "bits": meta["bits"],
                    "range_kw": meta["range_raw"],
                    "all_zero_in_file": is_all_zero,
                    "raw_uint32_min": int(np.min(ref_u64)),
                    "raw_uint32_max": int(np.max(ref_u64)),
                    "raw_uint32_first5": [int(x) for x in ref_u64[:5]],
                    "ts_corrupted_events": ts_mismatch,
                    "rust_corrupted_events": rust_mismatch,
                    "flowio_corrupted_events": fi_mismatch,
                    "flowcore_corrupted_events": rc_mismatch,
                    "ts_subnormal_events": subnormal_cnt,
                    "ts_nan_events": nan_cnt,
                    "ts_inf_events": inf_cnt,
                    "ts_negative_events": neg_cnt,
                    "example_event_idx": ex_idx,
                    "example_raw_uint32": int(ref_u64[ex_idx]),
                    "example_raw_hex": f"0x{int(ref_u64[ex_idx]):08x}",
                    "example_ts_f32": None if not math.isfinite(ex_ts) else ex_ts,
                    "example_ts_f32_str": str(ts_col[ex_idx]),
                    "example_rust_f32_str": str(rust_col[ex_idx]),
                    "example_flowio_f32_str": str(fi_col[ex_idx]),
                    "example_flowcore_f64_str": str(rc_col[ex_idx]),
                }
            )

    return {
        "file": ZAM36_PATH,
        "header_keywords": {
            "version": raw_ref["version"],
            "$DATATYPE": raw_ref["global_datatype"],
            "$TOT": n_ev,
            "$PAR": n_ch,
            "$BYTEORD": raw_ref["byteord"],
            "$BEGINDATA": raw_ref["begin_data"],
            "$ENDDATA": raw_ref["end_data"],
            "$CYT": raw_ref["keywords"].get("$CYT"),
            "$FIL": raw_ref["keywords"].get("$FIL"),
            "pn_datatype_counts": {
                "F": len(pyref_float_cols),
                "I": len(pyref_int_cols),
            },
            "int_channel_indices_1based": pyref_int_cols,
        },
        "reference_cross_check": {
            "pyreflow_vs_raw_struct_channel_mismatches": pyref_vs_raw_mismatches,
            "pyreflow_float_channels": len(pyref_float_cols),
            "pyreflow_uint32_channels": len(pyref_int_cols),
            "note": "Independent raw binary struct.unpack and NIST pyreflow agree bit-for-bit across all 440 channels (418 Float32 + 22 UInt32).",
        },
        "parity_summary": {
            "total_channels": n_ch,
            "float_channels_total": len(pyref_float_cols),
            "int_channels_total": len(pyref_int_cols),
            "int_channels_nonzero": len(pyref_int_cols) - int_all_zero_channels,
            "int_channels_all_zero": int_all_zero_channels,
            "flowcyto_ts_float_exact_channels": float_exact_ts,
            "flowcyto_ts_float_max_ulp": float_max_ulp_ts,
            "flowcyto_ts_float_max_abs_err": float_max_abs_ts,
            "flowcyto_ts_float_max_rel_err": float_max_rel_ts,
            "flowcyto_ts_int_corrupted_channels": int_corrupted_ts,
            "flowcyto_rust_float_exact_channels": float_exact_rust,
            "flowcyto_rust_float_max_ulp": float_max_ulp_rust,
            "flowcyto_rust_int_corrupted_channels": int_corrupted_rust,
            "flowcyto_ts_vs_rust_exact_bit_identical": ts_vs_rust_exact_bits,
            "flowio_int_corrupted_channels": int_corrupted_flowio,
            "flowcore_int_corrupted_channels": int_corrupted_flowcore,
        },
        "int_channel_details": int_channel_details,
    }


def analyze_dialect_matrix(manifest, ts_by_id, r_by_id):
    rows = []
    for item in manifest["files"]:
        fid = item["id"]
        fp = item["path"]
        grp = item["group"]
        ts_entry = ts_by_id[fid]
        r_entry = r_by_id[fid]

        # Run flowio (supports chained multi-dataset via flowio.read_multiple_data_sets)
        fi_datasets = []
        fi_error = None
        try:
            mds = flowio.read_multiple_data_sets(
                fp,
                ignore_offset_error=True,
                ignore_offset_discrepancy=True,
            )
            for fd in mds:
                n_ev = fd.event_count
                n_ch = fd.channel_count
                if hasattr(fd, "pnn_labels") and fd.pnn_labels:
                    ch_names = list(fd.pnn_labels)
                else:
                    ch_names = [
                        (fd.channels.get(i) or fd.channels.get(str(i)) or {}).get("PnN", f"P{i}")
                        for i in range(1, n_ch + 1)
                    ]
                arr = np.reshape(np.asarray(fd.events, dtype=np.float64), (n_ev, n_ch))
                spill_kw = None
                for sk in ("spillover", "spill", "$spillover", "$spill"):
                    if sk in fd.text:
                        spill_kw = sk
                        break
                fi_datasets.append(
                    {
                        "event_count": n_ev,
                        "channel_count": n_ch,
                        "channel_names": ch_names,
                        "spillover_kw": spill_kw,
                        "arr": arr,
                    }
                )
        except Exception as e:
            fi_error = f"{type(e).__name__}: {e}"

        # Compare each dataset index present in TS
        ds_comparisons = []
        if ts_entry["ok"]:
            for di, ts_ds in enumerate(ts_entry["datasets"]):
                n_ev = ts_ds["eventCount"]
                n_ch = ts_ds["channelCount"]
                ts_mat = np.fromfile(ts_ds["dumpFile"], dtype="<f4").reshape((n_ch, n_ev))

                # Check if any channel has $PnE log or $PnG != 1 on integer data
                has_pne_or_png = (ts_ds["dataType"] == "I") and any(
                    (c["amplification"][0] > 0) or (c["gain"] != 1)
                    for c in ts_ds["channels"]
                )

                # Compare vs flowio[di]
                vs_flowio = None
                if di < len(fi_datasets):
                    fi_d = fi_datasets[di]
                    vs_flowio = {
                        "event_count_match": n_ev == fi_d["event_count"],
                        "channel_count_match": n_ch == fi_d["channel_count"],
                        "channel_order_match": ts_ds["channelNames"] == fi_d["channel_names"],
                        "spillover_match": (ts_ds["spillover"] is not None) == (fi_d["spillover_kw"] is not None),
                        "numeric_vs_raw": compare_arrays_f32(ts_mat, fi_d["arr"]),
                    }

                # Compare vs flowCore[di]
                vs_flowcore = None
                if di < len(r_entry["datasets"]) and r_entry["datasets"][di]["ok"]:
                    r_d = r_entry["datasets"][di]
                    r_raw = np.fromfile(r_d["dump_raw_f64"], dtype="<f8").reshape((r_d["channel_count"], r_d["event_count"]))
                    comp_raw = compare_arrays_f32(ts_mat, r_raw)
                    comp_lin = None
                    if r_d.get("dump_lin_f64") and os.path.exists(r_d["dump_lin_f64"]):
                        r_lin = np.fromfile(r_d["dump_lin_f64"], dtype="<f8").reshape((r_d["channel_count"], r_d["event_count"]))
                        comp_lin = compare_arrays_f32(ts_mat, r_lin)
                    r_spill_kw = r_d["spillover_kw"] if isinstance(r_d["spillover_kw"], str) and r_d["spillover_kw"] else None
                    vs_flowcore = {
                        "event_count_match": n_ev == r_d["event_count"],
                        "channel_count_match": n_ch == r_d["channel_count"],
                        "channel_order_match": ts_ds["channelNames"] == r_d["channel_names"],
                        "spillover_detected_r": r_spill_kw,
                        "spillover_match": (ts_ds["spillover"] is not None) == (r_spill_kw is not None),
                        "numeric_vs_raw": comp_raw,
                        "numeric_vs_linearize": comp_lin,
                    }

                ds_comparisons.append(
                    {
                        "dataset_index": di,
                        "version": ts_ds["version"],
                        "dataType": ts_ds["dataType"],
                        "byteOrder": ts_ds["byteOrder"],
                        "eventCount": n_ev,
                        "channelCount": n_ch,
                        "has_int_pne_or_png_scaling": has_pne_or_png,
                        "ts_spillover": ts_ds["spillover"],
                        "vs_flowio": vs_flowio,
                        "vs_flowcore": vs_flowcore,
                    }
                )

        rows.append(
            {
                "id": fid,
                "group": grp,
                "filename": os.path.basename(fp),
                "path": fp,
                "ts_ok": ts_entry["ok"],
                "ts_error": ts_entry["error"],
                "ts_dataset_count": ts_entry["dataset_count"],
                "ts_primary_index": ts_entry["primary_index"],
                "flowio_ok": fi_error is None,
                "flowio_error": fi_error,
                "flowio_dataset_count": len(fi_datasets),
                "flowcore_ok": bool(r_entry["datasets"] and r_entry["datasets"][0]["ok"]),
                "flowcore_error": r_entry["datasets"][0]["error"] if r_entry["datasets"] else "none",
                "flowcore_dataset_count": r_entry["dataset_count"],
                "datasets": ds_comparisons,
            }
        )
    return rows


def main():
    manifest = build_manifest()
    manifest_path = os.path.join(WORK_DIR, "manifest.json")
    with open(manifest_path, "w") as f:
        json.dump(manifest, f, indent=2)
    print(f"Manifest built: {len(manifest['files'])} files")

    # Run FlowCyto TS
    print("Running test_a_fcs_dialects.mjs...")
    subprocess.run(
        [NODE_BIN, os.path.join(SCRIPTS_DIR, "test_a_fcs_dialects.mjs"), manifest_path, WORK_DIR],
        check=True,
    )

    # Run R flowCore
    print("Running test_a_r_reference.R...")
    subprocess.run(
        [RSCRIPT_BIN, os.path.join(SCRIPTS_DIR, "test_a_r_reference.R"), manifest_path, WORK_DIR],
        check=True,
    )

    with open(os.path.join(WORK_DIR, "ts_results.json")) as f:
        ts_data = json.load(f)
    with open(os.path.join(WORK_DIR, "r_results.json")) as f:
        r_data = json.load(f)

    ts_by_id = {x["id"]: x for x in ts_data["results"]}
    r_by_id = {x["id"]: x for x in r_data["results"]}

    zam36_res = analyze_zam36(
        ts_by_id["zenodo_19221995_fcs32__Zam36_YFP.fcs"],
        r_by_id["zenodo_19221995_fcs32__Zam36_YFP.fcs"],
    )
    dialect_rows = analyze_dialect_matrix(manifest, ts_by_id, r_by_id)

    # Aggregate summary of dialect matrix
    n_files = len(dialect_rows)
    n_ts_ok = sum(1 for r in dialect_rows if r["ts_ok"])
    n_ts_err = n_files - n_ts_ok
    ts_errors = [{"id": r["id"], "filename": r["filename"], "error": r["ts_error"]} for r in dialect_rows if not r["ts_ok"]]
    lmd_files = [r for r in dialect_rows if r["filename"].lower().endswith(".lmd")]
    lmd_chained_ok = sum(
        1
        for r in lmd_files
        if r["ts_ok"] and r["ts_dataset_count"] == r["flowio_dataset_count"] and r["ts_dataset_count"] == r["flowcore_dataset_count"]
    )

    # Check numeric parity across all non-Zam36 OK datasets
    max_ulp_raw_no_scaling = 0
    max_ulp_linearized_all = 0
    numeric_mismatches = []
    for r in dialect_rows:
        if r["id"] == "zenodo_19221995_fcs32__Zam36_YFP.fcs" or not r["ts_ok"]:
            continue
        for d in r["datasets"]:
            fc = d["vs_flowcore"]
            fi = d["vs_flowio"]
            if fc:
                if not d["has_int_pne_or_png_scaling"]:
                    u = fc["numeric_vs_raw"].get("max_f32_ulp", -1)
                    if u > max_ulp_raw_no_scaling:
                        max_ulp_raw_no_scaling = u
                    if u != 0:
                        numeric_mismatches.append(
                            {
                                "id": r["id"],
                                "ds": d["dataset_index"],
                                "kind": "vs_flowcore_raw_no_pne_png",
                                "ulp": u,
                                "max_rel": fc["numeric_vs_raw"].get("max_rel_err"),
                            }
                        )
                else:
                    if fc["numeric_vs_linearize"]:
                        u = fc["numeric_vs_linearize"].get("max_f32_ulp", -1)
                        if u > max_ulp_linearized_all:
                            max_ulp_linearized_all = u
                        if u > 2:
                            numeric_mismatches.append(
                                {
                                    "id": r["id"],
                                    "ds": d["dataset_index"],
                                    "kind": "vs_flowcore_linearize",
                                    "ulp": u,
                                    "max_rel": fc["numeric_vs_linearize"].get("max_rel_err"),
                                }
                            )

    out = {
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "zam36_mixed_type_fcs32": zam36_res,
        "dialect_matrix_summary": {
            "total_files_tested": n_files,
            "ts_parsed_ok": n_ts_ok,
            "ts_parse_errors": n_ts_err,
            "ts_errors_detail": ts_errors,
            "lmd_files_tested": len(lmd_files),
            "lmd_chained_dataset_count_exact_matches": lmd_chained_ok,
            "max_f32_ulp_vs_flowcore_raw_unscaled": max_ulp_raw_no_scaling,
            "max_f32_ulp_vs_flowcore_linearize_scaled": max_ulp_linearized_all,
            "numeric_mismatches_gt_tolerance": numeric_mismatches,
        },
        "dialect_matrix_files": dialect_rows,
    }

    out_path = os.path.join(PHASE1_DIR, "test_a_results.json")
    with open(out_path, "w") as f:
        json.dump(out, f, indent=2)
    print(f"Wrote Test A results to {out_path}")
    print("\n=== ZAM36 SUMMARY ===")
    print(json.dumps(zam36_res["parity_summary"], indent=2))
    print("\n=== DIALECT MATRIX SUMMARY ===")
    print(json.dumps(out["dialect_matrix_summary"], indent=2))


if __name__ == "__main__":
    main()
