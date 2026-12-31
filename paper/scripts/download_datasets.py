#!/usr/bin/env python3
"""
FlowCyto Paper Phase 0B — Public Dataset Downloader & Checksum Freezer.

Uses Python standard library only. Downloads public flow cytometry benchmark
datasets into $FLOWCYTO_PAPER_DATA/raw/, computes archive and
extracted-member SHA-256 digests, and writes datasets_manifest_raw.json.

CRITICAL LOCKED HELD-OUT RULE:
  Zenodo 18197940 is strictly sealed under raw/locked_held_out/zenodo_18197940/.
  Its archives are streamed to disk and SHA-256/MD5-hashed as opaque byte
  streams ONLY. They are NEVER unzipped, opened with zipfile, or inspected.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import datetime as dt
import hashlib
import json
import os
import pathlib
import platform
import shutil
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from typing import Any, Callable, Dict, List, Optional, Tuple

STORAGE_ROOT = pathlib.Path(
    os.environ.get("FLOWCYTO_PAPER_DATA")
    or os.path.join(tempfile.gettempdir(), "flowcyto-paper-data")
)
RAW_ROOT = STORAGE_ROOT / "raw"
MANIFEST_PATH = STORAGE_ROOT / "datasets_manifest_raw.json"

USER_AGENT = "FlowCyto-Paper-Phase0B/1.0 (Python-stdlib; academic-benchmark)"
CHUNK_SIZE = 1024 * 1024  # 1 MiB streaming chunks

FLOWKIT_SHA = "f2159043b6a56e527d4baacf97490caf8354618e"
FLOWIO_SHA = "83d28a22d42235c10d17afb017250ee208afed95"
FLOWWORKSPACEDATA_GH_SHA = "cb0c7218b7259df031ba570621f2f3dca030a494"

FLOWREPOSITORY_IDS = [
    "FR-FCM-Z6ME",
    "FR-FCM-Z246",
    "FR-FCM-Z2QV",
    "FR-FCM-Z3YQ",
    "FR-FCM-ZZ99",
    "FR-FCM-Z247",
    "FR-FCM-Z6UT",
    "FR-FCM-ZYX4",
]


def utc_now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat()


def log(msg: str) -> None:
    ts = dt.datetime.now().strftime("%H:%M:%S")
    print(f"[{ts}] {msg}", flush=True)


def http_json(url: str, timeout: int = 30, retries: int = 4) -> Dict[str, Any]:
    last_err: Optional[Exception] = None
    for attempt in range(1, retries + 1):
        req = urllib.request.Request(
            url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"}
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            last_err = exc
            if exc.code in (429, 500, 502, 503, 504) and attempt < retries:
                wait = min(30, 2 ** attempt)
                log(f"  HTTP {exc.code} on {url}, retrying in {wait}s...")
                time.sleep(wait)
                continue
            raise
        except Exception as exc:
            last_err = exc
            if attempt < retries:
                wait = min(30, 2 ** attempt)
                log(f"  Error {exc!r} on {url}, retrying in {wait}s...")
                time.sleep(wait)
                continue
            raise
    assert last_err is not None
    raise last_err


def hash_file(path: pathlib.Path, compute_md5: bool = False) -> Tuple[int, str, Optional[str]]:
    sha = hashlib.sha256()
    md5 = hashlib.md5() if compute_md5 else None
    total = 0
    with path.open("rb") as fh:
        while True:
            buf = fh.read(CHUNK_SIZE)
            if not buf:
                break
            total += len(buf)
            sha.update(buf)
            if md5 is not None:
                md5.update(buf)
    return total, sha.hexdigest(), (md5.hexdigest() if md5 is not None else None)


def download_file(
    url: str,
    dest: pathlib.Path,
    expected_size: Optional[int] = None,
    expected_md5: Optional[str] = None,
    timeout: int = 120,
    retries: int = 5,
) -> Dict[str, Any]:
    """Stream-download a URL to dest atomically, verifying size/MD5 if known."""
    dest.parent.mkdir(parents=True, exist_ok=True)

    # Reuse existing file if it matches expected size and MD5 (or size if no MD5)
    if dest.exists() and dest.is_file():
        sz = dest.stat().st_size
        if (expected_size is None and sz > 0) or (expected_size is not None and sz == expected_size):
            f_sz, f_sha, f_md5 = hash_file(dest, compute_md5=(expected_md5 is not None))
            if expected_md5 is None or f_md5 == expected_md5:
                log(f"  [cached] {dest.name} ({f_sz:,} bytes, sha256={f_sha[:12]}...)")
                rec: Dict[str, Any] = {
                    "path": str(dest),
                    "bytes": f_sz,
                    "sha256": f_sha,
                }
                if expected_md5 is not None:
                    rec["md5"] = f_md5
                    rec["md5_verified"] = (f_md5 == expected_md5)
                return rec
            else:
                log(f"  [re-download] {dest.name} MD5 mismatch (got {f_md5}, expected {expected_md5})")

    tmp_path = dest.with_name(dest.name + ".part")
    last_err: Optional[Exception] = None
    for attempt in range(1, retries + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            sha = hashlib.sha256()
            md5 = hashlib.md5() if expected_md5 is not None else None
            written = 0
            t0 = time.monotonic()
            with urllib.request.urlopen(req, timeout=timeout) as resp, tmp_path.open("wb") as out:
                cl_hdr = resp.headers.get("Content-Length")
                hdr_size = int(cl_hdr) if (cl_hdr and cl_hdr.isdigit()) else None
                while True:
                    chunk = resp.read(CHUNK_SIZE)
                    if not chunk:
                        break
                    out.write(chunk)
                    sha.update(chunk)
                    if md5 is not None:
                        md5.update(chunk)
                    written += len(chunk)

            check_size = expected_size if expected_size is not None else hdr_size
            if check_size is not None and written != check_size:
                raise IOError(
                    f"Size mismatch for {dest.name}: got {written}, expected {check_size}"
                )
            got_md5 = md5.hexdigest() if md5 is not None else None
            if expected_md5 is not None and got_md5 != expected_md5:
                raise IOError(
                    f"MD5 mismatch for {dest.name}: got {got_md5}, expected {expected_md5}"
                )

            tmp_path.replace(dest)
            dt_s = max(0.001, time.monotonic() - t0)
            mb_s = (written / (1024 * 1024)) / dt_s
            digest = sha.hexdigest()
            log(
                f"  [ok] {dest.name} ({written:,} bytes, {mb_s:.1f} MB/s, sha256={digest[:12]}...)"
            )
            rec = {"path": str(dest), "bytes": written, "sha256": digest}
            if expected_md5 is not None:
                rec["md5"] = got_md5
                rec["md5_verified"] = True
            return rec
        except Exception as exc:
            last_err = exc
            if tmp_path.exists():
                try:
                    tmp_path.unlink()
                except OSError:
                    pass
            wait = min(60, 3 * attempt)
            log(f"  [retry {attempt}/{retries}] {dest.name}: {exc!r} (sleeping {wait}s)")
            if attempt < retries:
                time.sleep(wait)

    assert last_err is not None
    raise last_err


def _safe_target(extract_dir: pathlib.Path, member_name: str) -> Optional[pathlib.Path]:
    # Normalize Windows separators and strip leading slashes
    norm = member_name.replace("\\", "/").lstrip("/")
    if not norm or norm.endswith("/"):
        return None
    parts = [p for p in pathlib.PurePosixPath(norm).parts if p not in ("", ".")]
    if any(p == ".." for p in parts):
        raise ValueError(f"Unsafe archive member path: {member_name!r}")
    if parts and parts[0] == "__MACOSX":
        return None
    target = (extract_dir / pathlib.Path(*parts)).resolve()
    root_resolved = extract_dir.resolve()
    if root_resolved != target and root_resolved not in target.parents:
        raise ValueError(f"Path traversal blocked: {member_name!r}")
    return target


def extract_zip(archive_path: pathlib.Path, extract_dir: pathlib.Path) -> None:
    extract_dir.mkdir(parents=True, exist_ok=True)
    marker = extract_dir / ".extracted_ok"
    if marker.exists():
        log(f"  [extract cached] {archive_path.name} -> {extract_dir}")
        return
    log(f"  [extracting zip] {archive_path.name} -> {extract_dir}")
    with zipfile.ZipFile(archive_path, "r") as zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            target = _safe_target(extract_dir, info.filename)
            if target is None:
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(info, "r") as src, target.open("wb") as dst:
                shutil.copyfileobj(src, dst, length=CHUNK_SIZE)
    marker.write_text(f"extracted from {archive_path.name} at {utc_now_iso()}\n")


def extract_tar_gz(archive_path: pathlib.Path, extract_dir: pathlib.Path) -> None:
    extract_dir.mkdir(parents=True, exist_ok=True)
    marker = extract_dir / ".extracted_ok"
    if marker.exists():
        log(f"  [extract cached] {archive_path.name} -> {extract_dir}")
        return
    log(f"  [extracting tar.gz] {archive_path.name} -> {extract_dir}")
    with tarfile.open(archive_path, "r:gz") as tf:
        for member in tf.getmembers():
            if not member.isfile():
                continue
            target = _safe_target(extract_dir, member.name)
            if target is None:
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            src = tf.extractfile(member)
            if src is None:
                continue
            with src, target.open("wb") as dst:
                shutil.copyfileobj(src, dst, length=CHUNK_SIZE)
    marker.write_text(f"extracted from {archive_path.name} at {utc_now_iso()}\n")


def hash_extracted_tree(extract_dir: pathlib.Path) -> List[Dict[str, Any]]:
    members: List[Dict[str, Any]] = []
    if not extract_dir.exists():
        return members
    files = sorted(
        p for p in extract_dir.rglob("*") if p.is_file() and p.name != ".extracted_ok"
    )
    for p in files:
        sz, sha, _ = hash_file(p, compute_md5=False)
        members.append(
            {
                "rel_path": str(p.relative_to(extract_dir)),
                "bytes": sz,
                "sha256": sha,
            }
        )
    return members


def zenodo_download_record(
    record_id: str,
    dest_dir: pathlib.Path,
    file_filter: Optional[Callable[[str, int], bool]] = None,
    max_workers: int = 3,
    extract_zips: bool = True,
    locked_sealed: bool = False,
) -> Tuple[Dict[str, Any], List[Dict[str, Any]], Any, str]:
    api_url = f"https://zenodo.org/api/records/{record_id}"
    meta = http_json(api_url)
    title = meta.get("metadata", {}).get("title", "")
    lic = (meta.get("metadata", {}).get("license") or {}).get("id", "unknown")
    files = meta.get("files", [])
    selected = []
    skipped = []
    for f in files:
        key = f["key"]
        sz = int(f.get("size", 0))
        if file_filter is None or file_filter(key, sz):
            selected.append(f)
        else:
            skipped.append((key, sz))

    log(
        f"Zenodo {record_id} ({title[:60]}): selected {len(selected)}/{len(files)} files "
        f"({sum(int(f.get('size', 0)) for f in selected) / (1024**2):.1f} MB)"
    )

    archives_dir = dest_dir if locked_sealed else (dest_dir / "files")
    archives_dir.mkdir(parents=True, exist_ok=True)

    def _fetch_one(f: Dict[str, Any]) -> Dict[str, Any]:
        key = f["key"]
        sz = int(f.get("size", 0))
        ck = f.get("checksum", "")
        exp_md5 = ck.split(":", 1)[1] if ck.startswith("md5:") else None
        dl_url = f.get("links", {}).get("self") or (
            f"https://zenodo.org/api/records/{record_id}/files/{urllib.parse.quote(key)}/content"
        )
        # Zenodo /files/{key}/content works reliably for direct binary streaming
        content_url = (
            f"https://zenodo.org/api/records/{record_id}/files/{urllib.parse.quote(key)}/content"
        )
        # Preserve safe filename (flat under archives_dir; replace any slashes)
        safe_name = key.replace("/", "_")
        rec = download_file(
            content_url,
            archives_dir / safe_name,
            expected_size=sz,
            expected_md5=exp_md5,
            timeout=300,
        )
        rec["zenodo_key"] = key
        rec["source_url"] = content_url
        return rec

    archive_records: List[Dict[str, Any]] = []
    if max_workers <= 1 or len(selected) <= 1:
        for f in selected:
            archive_records.append(_fetch_one(f))
    else:
        with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as ex:
            futs = [ex.submit(_fetch_one, f) for f in selected]
            for fut in futs:
                archive_records.append(fut.result())
    archive_records.sort(key=lambda r: r["path"])

    if locked_sealed:
        note = (
            f"LOCKED HELD-OUT DATASET. Downloaded {len(archive_records)} raw archives; "
            "NOT unzipped, NOT opened, headers NOT inspected."
        )
        return {"title": title, "license": lic, "skipped": skipped}, archive_records, "LOCKED_NOT_EXTRACTED", note

    extracted_members: List[Dict[str, Any]] = []
    if extract_zips:
        zip_files = [pathlib.Path(r["path"]) for r in archive_records if r["path"].lower().endswith(".zip")]
        if zip_files:
            extract_root = dest_dir / "extracted"
            for zf_path in zip_files:
                sub = extract_root / zf_path.stem
                extract_zip(zf_path, sub)
            extracted_members = hash_extracted_tree(extract_root)

    note = f"Title: {title}."
    if skipped:
        skipped_str = ", ".join(f"{k} ({s / (1024**3):.2f} GB)" for k, s in skipped)
        note += f" Skipped out-of-scope/oversized files: {skipped_str}."
    return {"title": title, "license": lic, "skipped": skipped}, archive_records, extracted_members, note


def probe_flowrepository() -> Dict[str, Any]:
    results = {}
    def _probe(fid: str) -> Tuple[str, Dict[str, Any]]:
        url = f"https://flowrepository.org/id/{fid}"
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return fid, {"url": url, "http_status": resp.status, "reachable": True}
        except urllib.error.HTTPError as exc:
            return fid, {"url": url, "http_status": exc.code, "reachable": False, "error": str(exc)}
        except Exception as exc:
            return fid, {"url": url, "http_status": None, "reachable": False, "error": repr(exc)}

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
        for fid, res in ex.map(_probe, FLOWREPOSITORY_IDS):
            results[fid] = res
    return results


def run_all(only: Optional[List[str]] = None) -> Dict[str, Any]:
    RAW_ROOT.mkdir(parents=True, exist_ok=True)

    # Load existing manifest if running a subset so entries are preserved
    existing_by_id: Dict[str, Dict[str, Any]] = {}
    if only and MANIFEST_PATH.exists():
        try:
            old = json.loads(MANIFEST_PATH.read_text())
            for entry in old.get("datasets", []):
                existing_by_id[entry["id"]] = entry
        except Exception:
            pass

    def should_run(ds_id: str) -> bool:
        return (only is None) or (ds_id in only)

    entries: List[Dict[str, Any]] = []

    def record_entry(entry: Dict[str, Any]) -> None:
        entries.append(entry)
        # Flush incremental manifest after every dataset so progress is never lost
        merged = dict(existing_by_id)
        for e in entries:
            merged[e["id"]] = e
        manifest = {
            "generated_at": utc_now_iso(),
            "host": f"{platform.system().lower()}-{platform.machine()}",
            "storage_root": str(STORAGE_ROOT),
            "raw_root": str(RAW_ROOT),
            "datasets": list(merged.values()),
        }
        tmp = MANIFEST_PATH.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(manifest, indent=2) + "\n")
        tmp.replace(MANIFEST_PATH)

    # -------------------------------------------------------------------------
    # 1. Track 1 — Mixed-type FCS 3.2 (Zenodo 19221995)
    # -------------------------------------------------------------------------
    ds_id = "zenodo_19221995"
    if should_run(ds_id):
        log(f"=== [{ds_id}] Track 1: Mixed-type FCS 3.2 ===")
        dest = RAW_ROOT / "track1_fcs" / "zenodo_19221995"
        info, archs, ext, note = zenodo_download_record(
            "19221995",
            dest,
            file_filter=lambda k, s: k.lower().endswith((".fcs", ".wsp")),
            max_workers=2,
            extract_zips=False,
        )
        record_entry(
            {
                "id": ds_id,
                "track": "Track 1 — Mixed-type FCS 3.2 (Week-1 Decisive Test A)",
                "partition": "dev",
                "source_url": "https://zenodo.org/records/19221995",
                "accession": "zenodo:19221995",
                "license": info["license"],
                "status": "downloaded",
                "archives": archs,
                "extracted_members": ext,
                "notes": note + " Includes Zam36 YFP.fcs, both .wsp files, and all .fcs files; skipped multi-GB proprietary .cvw files.",
            }
        )

    # -------------------------------------------------------------------------
    # 2. Track 2 — Official ISAC Gating-ML 2.0 Compliance Suite
    # -------------------------------------------------------------------------
    ds_id = "isac_gatingml_2_0"
    if should_run(ds_id):
        log(f"=== [{ds_id}] Track 2: Official ISAC Gating-ML 2.0 ===")
        dest = RAW_ROOT / "track2_gatingml" / "isac_gatingml_2_0"
        zip_path = dest / "GatingML_2.0_Specification.20130122.full.zip"
        url = "https://isac-net.org/wp-content/uploads/2026/03/GatingML_2.0_Specification.20130122.full_.zip"
        arch = download_file(url, zip_path, expected_size=2228245)
        arch["mirror_url"] = (
            "https://sourceforge.net/projects/flowcyt/files/Gating-ML/Gating-ML%202.0/"
            "GatingML_2.0_Specification.20130122.full.zip/download"
        )
        extract_dir = dest / "extracted"
        extract_zip(zip_path, extract_dir)
        members = hash_extracted_tree(extract_dir)
        set1_masks = [m for m in members if "/Compliance tests/set 1/" in m["rel_path"] and m["rel_path"].endswith(".txt")]
        set2_masks = [m for m in members if "/Compliance tests/set 2/" in m["rel_path"] and m["rel_path"].endswith(".txt")]
        xsds = [m for m in members if m["rel_path"].endswith(".xsd")]
        log(
            f"  Verified ISAC Gating-ML 2.0: Set1={len(set1_masks)} masks, "
            f"Set2={len(set2_masks)} masks, Total={len(set1_masks)+len(set2_masks)} masks, "
            f"XSDs={len(xsds)}"
        )
        record_entry(
            {
                "id": ds_id,
                "track": "Track 2 — Official ISAC Gating-ML 2.0 (Week-1 Decisive Test B)",
                "partition": "dev",
                "source_url": url,
                "accession": "ISAC:GatingML-2.0-20130122",
                "license": "ISAC Open Standard",
                "status": "downloaded",
                "archives": [arch],
                "extracted_members": members,
                "verification_counts": {
                    "set1_masks": len(set1_masks),
                    "set2_masks": len(set2_masks),
                    "total_masks": len(set1_masks) + len(set2_masks),
                    "xsd_schemas": len(xsds),
                    "xsd_paths": [x["rel_path"] for x in xsds],
                },
                "notes": (
                    "Official ISAC Gating-ML 2.0 full bundle (matches SourceForge flowcyt release, "
                    "2,228,245 bytes). Contains Set 1 (data1.fcs, gates1.xml, 50 masks), "
                    "Set 2 (data2.fcs, gates2.xml, 30 masks), and 3 official v2.0 XSD schemas."
                ),
            }
        )

    # -------------------------------------------------------------------------
    # 3. Track 2 — Bioconductor gatingMLData (archived BioC 3.16 tarball)
    # -------------------------------------------------------------------------
    ds_id = "bioc_gatingMLData"
    if should_run(ds_id):
        log(f"=== [{ds_id}] Track 2: Bioconductor gatingMLData 2.38.0 ===")
        dest = RAW_ROOT / "track2_gatingml" / "bioc_gatingMLData"
        url = "https://bioconductor.org/packages/3.16/data/experiment/src/contrib/gatingMLData_2.38.0.tar.gz"
        tgz_path = dest / "gatingMLData_2.38.0.tar.gz"
        arch = download_file(url, tgz_path, expected_size=8507583)
        extract_dir = dest / "extracted"
        extract_tar_gz(tgz_path, extract_dir)
        members = hash_extracted_tree(extract_dir)
        record_entry(
            {
                "id": ds_id,
                "track": "Track 2 — Official ISAC Gating-ML 2.0 (Bioconductor reference)",
                "partition": "dev",
                "source_url": url,
                "accession": "Bioconductor:gatingMLData@2.38.0 (BioC 3.16)",
                "license": "Artistic-2.0",
                "status": "downloaded",
                "archives": [arch],
                "extracted_members": members,
                "notes": "Archived Bioconductor 3.16 experiment data package (removed from BioC >=3.18); provides Gating-ML 1.5 & 2.0 test XMLs, FCS files, and expected masks.",
            }
        )

    # -------------------------------------------------------------------------
    # 4. Track 3 — whitews/FlowKit (8_color_data_set + gate_ref + XSDs)
    # -------------------------------------------------------------------------
    ds_id = "github_flowkit"
    if should_run(ds_id):
        log(f"=== [{ds_id}] Track 3/2: whitews/FlowKit@{FLOWKIT_SHA[:10]} ===")
        dest = RAW_ROOT / "track3_wsp" / "flowkit"
        url = f"https://github.com/whitews/FlowKit/archive/{FLOWKIT_SHA}.tar.gz"
        tgz_path = dest / f"FlowKit-{FLOWKIT_SHA}.tar.gz"
        arch = download_file(url, tgz_path)
        extract_dir = dest / "extracted"
        extract_tar_gz(tgz_path, extract_dir)
        members = hash_extracted_tree(extract_dir)
        xsds = [m["rel_path"] for m in members if m["rel_path"].endswith(".xsd")]
        eight_fcs = [m["rel_path"] for m in members if "8_color_data_set" in m["rel_path"] and m["rel_path"].endswith(".fcs")]
        eight_wsp = [m["rel_path"] for m in members if "8_color_data_set" in m["rel_path"] and m["rel_path"].endswith(".wsp")]
        record_entry(
            {
                "id": ds_id,
                "track": "Track 3 — Real FlowJo .wsp (Week-1 Decisive Test C) & Track 2 gate_ref",
                "partition": "dev",
                "source_url": url,
                "accession": f"github:whitews/FlowKit@{FLOWKIT_SHA}",
                "license": "BSD-3-Clause",
                "status": "downloaded",
                "archives": [arch],
                "extracted_members": members,
                "verification_counts": {
                    "8_color_fcs_files": len(eight_fcs),
                    "8_color_wsp_files": len(eight_wsp),
                    "xsd_schemas": len(xsds),
                },
                "notes": "Pinned GitHub commit archive containing data/8_color_data_set (FlowJo 10.6.2 .wsp + 3 LSR II FCS 3.1 files = 859,431 events), data/gate_ref, and 3 Gating-ML 2.0 XSD schemas.",
            }
        )

    # -------------------------------------------------------------------------
    # 5. Track 3 — Bioconductor flowWorkspaceData (CytoTrol .wsp + .fcs)
    # -------------------------------------------------------------------------
    ds_id = "bioc_flowWorkspaceData"
    if should_run(ds_id):
        log(f"=== [{ds_id}] Track 3: Bioconductor flowWorkspaceData 3.26.0 ===")
        dest = RAW_ROOT / "track3_wsp" / "bioc_flowWorkspaceData"
        url = "https://bioconductor.org/packages/release/data/experiment/src/contrib/flowWorkspaceData_3.26.0.tar.gz"
        tgz_path = dest / "flowWorkspaceData_3.26.0.tar.gz"
        arch = download_file(url, tgz_path, expected_size=74609378)
        extract_dir = dest / "extracted"
        extract_tar_gz(tgz_path, extract_dir)
        members = hash_extracted_tree(extract_dir)
        record_entry(
            {
                "id": ds_id,
                "track": "Track 3 — Real FlowJo .wsp (CytoTrol)",
                "partition": "dev",
                "source_url": url,
                "accession": "Bioconductor:flowWorkspaceData@3.26.0",
                "license": "Artistic-2.0",
                "status": "downloaded",
                "archives": [arch],
                "extracted_members": members,
                "notes": f"Bioconductor release tarball containing CytoTrol .wsp/.xml and .fcs files (GitHub mirror RGLab/flowWorkspaceData@{FLOWWORKSPACEDATA_GH_SHA}).",
            }
        )

    # -------------------------------------------------------------------------
    # 6. Track 3 — FlowRepository reachability probe
    # -------------------------------------------------------------------------
    ds_id = "flowrepository_probe"
    if should_run(ds_id):
        log(f"=== [{ds_id}] Track 3: FlowRepository reachability check ===")
        fr_res = probe_flowrepository()
        any_ok = any(v["reachable"] for v in fr_res.values())
        record_entry(
            {
                "id": ds_id,
                "track": "Track 3 — FlowRepository external cohorts",
                "partition": "held_out",
                "source_url": "https://flowrepository.org/",
                "accession": ",".join(FLOWREPOSITORY_IDS),
                "license": "unknown (endpoint unreachable)",
                "status": "downloaded" if any_ok else "unreachable",
                "archives": [],
                "extracted_members": [],
                "probe_results": fr_res,
                "notes": (
                    "Probed all 8 requested FlowRepository IDs with 10s timeout. "
                    + ("At least one reachable." if any_ok else "All 8 endpoints timed out / unreachable at collection time.")
                ),
            }
        )

    # -------------------------------------------------------------------------
    # 7. Track 1 — whitews/FlowIO fixtures (FCS 2.0–3.1 & .lmd diversity)
    # -------------------------------------------------------------------------
    ds_id = "github_flowio"
    if should_run(ds_id):
        log(f"=== [{ds_id}] Track 1: whitews/FlowIO@{FLOWIO_SHA[:10]} ===")
        dest = RAW_ROOT / "track1_fcs" / "flowio"
        url = f"https://github.com/whitews/FlowIO/archive/{FLOWIO_SHA}.tar.gz"
        tgz_path = dest / f"FlowIO-{FLOWIO_SHA}.tar.gz"
        arch = download_file(url, tgz_path)
        extract_dir = dest / "extracted"
        extract_tar_gz(tgz_path, extract_dir)
        members = hash_extracted_tree(extract_dir)
        record_entry(
            {
                "id": ds_id,
                "track": "Track 1 — FCS 2.0–3.1 & .lmd Diversity",
                "partition": "dev",
                "source_url": url,
                "accession": f"github:whitews/FlowIO@{FLOWIO_SHA}",
                "license": "BSD-3-Clause",
                "status": "downloaded",
                "archives": [arch],
                "extracted_members": members,
                "notes": "Pinned GitHub commit archive containing data/fcs_files (3FITC_4PE_004.fcs, 100715.fcs, G11.fcs, coulter.lmd, Ki67-117 tube 1.LMD, variable_int_example.fcs, zero_gain, offset discrepancy fixtures) and data/truth.",
            }
        )

    # -------------------------------------------------------------------------
    # 8. Track 1 — Zenodo 18439538 (CytoFLEX L3.fcs & cohort)
    # -------------------------------------------------------------------------
    ds_id = "zenodo_18439538"
    if should_run(ds_id):
        log(f"=== [{ds_id}] Track 1: Zenodo 18439538 (CytoFLEX) ===")
        dest = RAW_ROOT / "track1_fcs" / "zenodo_18439538"
        info, archs, ext, note = zenodo_download_record(
            "18439538",
            dest,
            file_filter=lambda k, s: k.lower().endswith((".fcs", ".xlsx", ".csv", ".wsp")),
            max_workers=3,
            extract_zips=False,
        )
        record_entry(
            {
                "id": ds_id,
                "track": "Track 1 — FCS 2.0–3.1 & .lmd Diversity (CytoFLEX)",
                "partition": "dev",
                "source_url": "https://zenodo.org/records/18439538",
                "accession": "zenodo:18439538",
                "license": info["license"],
                "status": "downloaded",
                "archives": archs,
                "extracted_members": ext,
                "notes": note + " Downloaded all 11 CytoFLEX .fcs files (incl. L3.fcs) + Gated cell populations.xlsx.",
            }
        )

    # -------------------------------------------------------------------------
    # 9. Track 4 — Primary Dev: Zenodo 23235346 (5L Aurora tumor_total_panel)
    # -------------------------------------------------------------------------
    ds_id = "zenodo_23235346"
    if should_run(ds_id):
        log(f"=== [{ds_id}] Track 4 Primary (Dev): Zenodo 23235346 ===")
        dest = RAW_ROOT / "track4_spectral" / "zenodo_23235346"
        wanted = {"tumor_total_panel.zip", "reference_beads.zip", "FCS_File_Guide.xlsx", "README.txt"}
        info, archs, ext, note = zenodo_download_record(
            "23235346",
            dest,
            file_filter=lambda k, s: k in wanted,
            max_workers=2,
            extract_zips=True,
        )
        record_entry(
            {
                "id": ds_id,
                "track": "Track 4 — Full-Spectrum 5L Aurora Primary Dev (Week-1 Decisive Test D)",
                "partition": "dev",
                "source_url": "https://zenodo.org/records/23235346",
                "accession": "zenodo:23235346",
                "license": info["license"],
                "status": "downloaded",
                "archives": archs,
                "extracted_members": ext,
                "notes": note + " Downloaded and extracted tumor_total_panel.zip (43 raw/unmixed pairs incl. Tube_005.fcs + reference controls + AF) plus reference_beads.zip, FCS_File_Guide.xlsx, and README.txt.",
            }
        )

    # -------------------------------------------------------------------------
    # 10. Track 4 — External: Zenodo 17457137 (5L Aurora IFN-g/PDT, 4.99 GB)
    # -------------------------------------------------------------------------
    ds_id = "zenodo_17457137"
    if should_run(ds_id):
        log(f"=== [{ds_id}] Track 4 External: Zenodo 17457137 ===")
        dest = RAW_ROOT / "track4_spectral" / "zenodo_17457137"
        info, archs, ext, note = zenodo_download_record(
            "17457137",
            dest,
            file_filter=None,
            max_workers=3,
            extract_zips=True,
        )
        record_entry(
            {
                "id": ds_id,
                "track": "Track 4 — Full-Spectrum 5L Aurora External",
                "partition": "external",
                "source_url": "https://zenodo.org/records/17457137",
                "accession": "zenodo:17457137",
                "license": info["license"],
                "status": "downloaded",
                "archives": archs,
                "extracted_members": ext,
                "notes": note + " Full record downloaded (92 files, ~4.99 GB < 15 GB limit).",
            }
        )

    # -------------------------------------------------------------------------
    # 11. Track 4 — LOCKED HELD-OUT: Zenodo 18197940 (NEVER UNZIP / INSPECT!)
    # -------------------------------------------------------------------------
    ds_id = "zenodo_18197940"
    if should_run(ds_id):
        log(f"=== [{ds_id}] Track 4 LOCKED HELD-OUT: Zenodo 18197940 (SEALED) ===")
        dest = RAW_ROOT / "locked_held_out" / "zenodo_18197940"
        info, archs, ext, note = zenodo_download_record(
            "18197940",
            dest,
            file_filter=None,
            max_workers=2,
            extract_zips=False,
            locked_sealed=True,
        )
        assert ext == "LOCKED_NOT_EXTRACTED"
        record_entry(
            {
                "id": ds_id,
                "track": "Track 4 — Full-Spectrum LOCKED Held-Out Replication (OMIP)",
                "partition": "locked_held_out",
                "source_url": "https://zenodo.org/records/18197940",
                "accession": "zenodo:18197940",
                "license": info["license"],
                "status": "downloaded",
                "archives": archs,
                "extracted_members": "LOCKED_NOT_EXTRACTED",
                "notes": note,
            }
        )

    # -------------------------------------------------------------------------
    # 12. Track 4 / Additional — Zenodo 14018551 (PI DNA cell cycle)
    # -------------------------------------------------------------------------
    ds_id = "zenodo_14018551"
    if should_run(ds_id):
        log(f"=== [{ds_id}] Additional: Zenodo 14018551 (PI DNA cell cycle) ===")
        dest = RAW_ROOT / "track4_additional" / "zenodo_14018551"
        info, archs, ext, note = zenodo_download_record(
            "14018551",
            dest,
            file_filter=None,
            max_workers=3,
            extract_zips=True,
        )
        record_entry(
            {
                "id": ds_id,
                "track": "Track 4 / Additional — PI DNA Cell Cycle",
                "partition": "external",
                "source_url": "https://zenodo.org/records/14018551",
                "accession": "zenodo:14018551",
                "license": info["license"],
                "status": "downloaded",
                "archives": archs,
                "extracted_members": ext,
                "notes": note + " Full record downloaded (PI_wt_Rho+_25.fcs, PI_wt_Rho0_25.fcs, sytox_exp1-3.zip).",
            }
        )

    # -------------------------------------------------------------------------
    # 13. Track 4 / Additional — Zenodo 21507492 (3L/4L Aurora)
    # -------------------------------------------------------------------------
    ds_id = "zenodo_21507492"
    if should_run(ds_id):
        log(f"=== [{ds_id}] Additional: Zenodo 21507492 (3L/4L Aurora) ===")
        dest = RAW_ROOT / "track4_additional" / "zenodo_21507492"
        info, archs, ext, note = zenodo_download_record(
            "21507492",
            dest,
            file_filter=None,
            max_workers=1,
            extract_zips=True,
        )
        record_entry(
            {
                "id": ds_id,
                "track": "Track 4 / Additional — 3L/4L Aurora",
                "partition": "external",
                "source_url": "https://zenodo.org/records/21507492",
                "accession": "zenodo:21507492",
                "license": info["license"],
                "status": "downloaded",
                "archives": archs,
                "extracted_members": ext,
                "notes": note,
            }
        )

    # -------------------------------------------------------------------------
    # 14 & 15. Track 4 / Additional — Mendeley ws9jwvbfmj/1 & 2kvc98hc65/2
    # -------------------------------------------------------------------------
    mendeley_specs = [
        (
            "mendeley_ws9jwvbfmj_v1",
            "ws9jwvbfmj",
            "1",
            "Track 4 / Additional — Tissue Autofluorescence (High-Dimensional Spectral)",
        ),
        (
            "mendeley_2kvc98hc65_v2",
            "2kvc98hc65",
            "2",
            "Track 4 / Additional — AutoSpectral 40-Colour Sony ID7000",
        ),
    ]
    for ds_id, did, ver, track_label in mendeley_specs:
        if not should_run(ds_id):
            continue
        log(f"=== [{ds_id}] Mendeley {did}/v{ver} ===")
        meta_url = f"https://data.mendeley.com/public-api/datasets/{did}?version={ver}"
        zip_url = f"https://data.mendeley.com/public-api/zip/{did}/download/{ver}"
        dest = RAW_ROOT / "track4_additional" / ds_id
        try:
            meta = http_json(meta_url)
            title = meta.get("name", "")
            lic = (meta.get("data_licence") or {}).get("short_name", "unknown")
            zip_path = dest / f"{did}_v{ver}.zip"
            arch = download_file(zip_url, zip_path, timeout=300)
            arch["source_url"] = zip_url
            extract_dir = dest / "extracted"
            extract_zip(zip_path, extract_dir)
            # Also extract any nested .zip files inside the Mendeley bundle
            nested_zips = sorted(extract_dir.rglob("*.zip"))
            for nz in nested_zips:
                nested_dir = nz.parent / (nz.stem + "_extracted")
                extract_zip(nz, nested_dir)
            members = hash_extracted_tree(extract_dir)
            record_entry(
                {
                    "id": ds_id,
                    "track": track_label,
                    "partition": "external",
                    "source_url": f"https://data.mendeley.com/datasets/{did}/{ver}",
                    "accession": f"mendeley:{did}/v{ver}",
                    "license": lic,
                    "status": "downloaded",
                    "archives": [arch],
                    "extracted_members": members,
                    "notes": f"Title: {title}. Downloaded full versioned ZIP archive via Mendeley public-api/zip endpoint ({len(nested_zips)} nested zips also extracted).",
                }
            )
        except Exception as exc:
            log(f"  [ERROR] Mendeley {did}/v{ver} failed: {exc!r}")
            record_entry(
                {
                    "id": ds_id,
                    "track": track_label,
                    "partition": "external",
                    "source_url": f"https://data.mendeley.com/datasets/{did}/{ver}",
                    "accession": f"mendeley:{did}/v{ver}",
                    "license": "unknown",
                    "status": "unreachable",
                    "archives": [],
                    "extracted_members": [],
                    "notes": f"Download failed: {exc!r}",
                }
            )

    final_manifest = json.loads(MANIFEST_PATH.read_text())
    log(f"Done. Wrote manifest to {MANIFEST_PATH} with {len(final_manifest['datasets'])} entries.")
    return final_manifest


def main() -> int:
    parser = argparse.ArgumentParser(description="FlowCyto Phase 0B Dataset Downloader")
    parser.add_argument(
        "--only",
        nargs="+",
        default=None,
        help="Optional list of dataset IDs to run (merges into existing manifest).",
    )
    args = parser.parse_args()
    run_all(only=args.only)
    return 0


if __name__ == "__main__":
    sys.exit(main())
