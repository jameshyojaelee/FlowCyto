# FlowCyto Paper — Phase 0 + Phase 1 Pre-Fix Discrepancy Ledger & Phase 2 Triage Report

- **Baseline Commit:** `61d4305fc29cfa6795c941803c913831db8a0feb` (`flowcyto` v0.1.17, clean worktree)
- **Date:** 2026-12-28
- **Host:** `ne1dc6-006.nygenome.org` (HPC `ne1-node0` worker)
- **Frozen Machine-Readable Artifacts:**
  - Dataset manifest: `paper/manifests/datasets.json`
  - Reference environment lock: `paper/manifests/env_versions.json`
  - Unified pre-fix benchmark results: `paper/data/phase1_baseline.json`
  - Reproducible Phase 0 & Phase 1 scripts: `paper/scripts/`

---

## 1. Executive Summary

Phase 0 assembled and SHA-256-verified a multi-track public cytometry benchmark corpus and locked independent Python (`flowkit 1.3.2`, `flowio 1.4.0`, NIST `pyreflow 0.1.1`, `scipy 1.18.1`, `numpy 2.5.5`, `lxml 6.2.1`, `xmlschema 4.3.2`) and R/Bioconductor 3.22 (`R 4.5.2`, `flowCore 2.22.1`, `flowWorkspace 4.22.1`, `CytoML 2.22.0`, `gatingMLData 2.38.0`, `flowWorkspaceData 3.22.0`, `flowPloidyData 1.36.0`, `PeacoQC 1.20.0`, `flowAI 1.40.0`, `CytoNorm 2.0.13`, `FlowSOM 2.18.0`, `CATALYST 1.34.1`, `diffcyt 1.30.0`) reference environments against FlowCyto baseline commit `61d4305` (Node `v20.13.1`, Rust `1.100.1`).

### Dataset Manifest Totals
- **Raw External Datasets (`15` records in `paper/manifests/datasets.json`):**
  - **14 downloaded** (`135` archive/data files totaling **41.70 GB** / `41,697,621,875` bytes; **2,150** extracted members individually SHA-256 hashed across `dev` and `external` partitions).
  - **1 unreachable** (`flowrepository_probe`, 8 FlowRepository accessions unreachable at collection time; documented transparently).
- **Bioconductor Installed Data Packages (`4` packages):** `gatingMLData 2.38.0` (749 files, 51.38 MB), `flowWorkspaceData 3.22.0` (38 files, 94.79 MB), `flowPloidyData 1.36.0` (16 files including 14 `.lmd`, 10.93 MB), and `flowFitExampleData 1.26.0` (2 `.rda` data files + `datalist` = 3 hashed data files, 3.36 MB) — **806** hashed data files (**160.46 MB**).
- **Locked Held-Out Replication Partition (`zenodo_18197940`):**
  - Status: `partition: "locked_held_out"`, `extracted_members: "LOCKED_NOT_EXTRACTED"`.
  - All 4 raw OMIP ZIP archives (`20,145,587,065` bytes / **20.15 GB**) were downloaded and verified via both MD5 and SHA-256 without unzipping, opening, or inspecting any FCS/WSP headers. They remain strictly sealed until final post-fix evaluation.

### Headline Phase 1 Verdict
Running the five decisive pre-fix smoke tests (Tests A–E) directly against commit `61d4305` revealed **four confirmed P0 correctness/integrity defects** (mixed-type FCS 3.2 integer corruption, ISAC Gating-ML 2.0 evaluator/XSD failures, FlowJo v9 `<PolyRect negated="1">` inversion, and three reproducibility-contract violations in `verify`), alongside **three P1 issues/opportunities** and **five genuine domain edge-cases** that must be documented rather than hidden. At the same time, FlowCyto already demonstrated strong core numerical foundations: `0` ULP error across 44 total dialect-matrix files (`28` FCS 2.0/3.0/3.1/3.2 + `16` chained `.lmd` files, excluding mixed-type FCS 3.2 integer channels), `F1 ≥ 0.9998` vs FlowKit across 42 FlowJo v10 ICS gates, `~2.6 × 10⁻⁸` relative Frobenius parity against SciPy 64-bit references across OLS/WLS/NNLS spectral unmixing (and faster than SciPy on OLS), and valid `osi-handoff-v2` SVG+envelope bundles.

---

## 2. Summary Scorecard (Tests A–E vs Pre-Registered Go/No-Go Gates)

| Test | Scope & Corpus | Pre-Fix Measured Result (`61d4305`) | Pre-Registered Gate | Status | Blocking Defects |
|---|---|---|---|---|---|
| **Test A** | Mixed-type FCS 3.2 (`Zam36 YFP.fcs`, 440 ch × 10k ev) + 44-file dialect matrix (`28` FCS 2.0/3.0/3.1/3.2 + `16` `.lmd`) | **Dialect matrix:** `44/44` parsed, `16/16` `.lmd` chain counts exact, `0` ULP vs `flowCore` (raw & linearized), `0` spillover/event/channel mismatches. **Mixed FCS 3.2:** `418/418` float32 ch exact (`0` ULP), **`13/13` non-zero `$PnDATATYPE=I` ch silently corrupted** in both TS & Rust (same bug in `flowio 1.4.0` & `flowCore 2.22.1`; NIST `pyreflow 0.1.1` = `0/440` mismatches). | `0` corrupted channels vs NIST `pyreflow` / raw binary spec; `0` ULP across dialect matrix | **FAIL (P0)** | **P0-1** |
| **Test B** | Official ISAC Gating-ML 2.0 suite (`80` masks, `968,350` event-gate decisions) + strict XSD validation (`lxml` & `xmlschema`) | **Native as-is (errata-corrected):** `40/80` exact (`87.56%` decision acc, mean F1 `0.8119`, `3` crashed masks, Set 1 whole-DAG crash on `fratio`). **With `compensationRef` dispatch:** `59/80` exact (`88.97%` acc, mean F1 `0.8462`). **Verbatim ISAC 2013:** `38/80` native / `54/80` dispatched. **XSD export:** `0` errors on compensated exports; **`9` errors** on uncompensated all-gate-types & **`28` errors** on Set 1 roundtrip (`missing gating:compensation-ref`); `<transforms:spectrumMatrix>` not emitted; orphan gates silently dropped. | `80/80` exact masks on errata-corrected suite; `0` XSD errors on all exports; loud orphan-gate error | **FAIL (P0)** | **P0-2** |
| **Test C** | FlowJo `.wsp` parity (`8_color_ICS` v10.6.2, `8_color_ICS_with_ellipse`, `CytoTrol` v9, `20250815.wsp` v10.10 FCS 3.2) + `verify` reproducibility contract | **v10 `8_color_ICS` (42 gates):** vs FlowKit median F1 `1.0000` (min `0.9998`, max `|Δ%p| 0.030 pp`); vs CytoML median F1 `1.0000` (min `0.9333` on 8-ev `IL2+`, max `|Δ%p| 0.010 pp`). **v10 `+ellipse` (45 gates):** vs FlowKit min F1 `0.9996`; vs CytoML max `|Δ%p| 0.546 pp`. **v9 `CytoTrol` (46 gates):** **`F1 = 0.0000` on 46/46 gates** (`XOR = 119,531` root inversion). **v10.10 FCS 3.2:** FlowCyto evaluates 20/20 gates (FlowKit & CytoML both error). **`verify` contract:** 3 critical integrity failures (ignores `sampleGates`, omits `rootMask` from `recipeSha256`, accepts corrupted `0xDE` bytes with `0` drift). | `F1 ≥ 0.999` on v10 & v9 workspaces; strict `verify` sample-gate, recipe-hash, and raw-byte replay integrity | **FAIL (P0)** | **P0-3, P0-4** |
| **Test D** | Cytek Aurora 5L real spectral unmixing (`Tube_005.fcs`, `2,965,560` ev, 64 det × 42 endmembers) vs SciPy 64-bit & SpectroFlo vendor unmixed | **D1 correspondence:** `2,965,560/2,965,560` exact match (`0.0` diff across Time/FSC/SSC). **D2 fixed-signature vs SciPy (100k ev):** `rel_frob ≈ 2.57–2.90 × 10⁻⁸` across OLS, WLS, NNLS, and `>52` NaN dropout; `κ₂` rel diff `5.8 × 10⁻¹⁶`; NNLS KKT dual violation `4.4 × 10⁻⁹`. **D3 vs SpectroFlo (39/41 non-blowup ch):** `OLS (+AF)` median `log₂` MFI bias `+0.0090` (IQR `[-0.029, +0.107]`, 95% LoA `[-0.395, +0.498]`, median `ρ = 0.9602`). **Edge bug:** `meanRmsResidual` returns `0` instead of `NaN` when all events have `NaN` residuals. **Throughput:** OLS+AF `47,571 ev/s` (full 2.97M in `75.64 s`, `39,206 ev/s`); WLS `2,331 ev/s`; NNLS `2,192 ev/s`. | Solver `rel_frob < 1e-6` vs SciPy; `NaN`-safe residual reporting; feasible 2.97M runtime | **PASS (Math) / P1 Edge & Perf** | **P1-1, P1-2** |
| **Test E** | `osi-handoff-v2` CLI handoff smoke test (`flowkit_ics_migrated_wsp` gated & `aurora_tube005_unmixed` ungated) | **2/2 bundles emitted cleanly:** well-formed SVG (`0` `<script>`/`<foreignObject>`), `schemaVersion = "osi-handoff-v2"`, `toApp = "figsmith"`, `styleContract = {fontFloorPt: 7, paletteId: "okabe-ito"}`, `cleanSha256` & `rawSha256` match recomputed payload SHA-256, `provenance.sourceSha256` & `rawInputSha256s` match exact FCS SHA-256, `reproScriptSha256` valid on gated bundle (`5.77 s` ICS / `50.77 s` 2.97M Aurora). Minor doc/schema naming drift (`envelope.json`, nested `provenance.*`, omitted `reproScriptSha256` when ungated). | Valid `osi-handoff-v2` envelope, exact SHA-256 chain, clean SVG | **PASS (Minor P1 Doc)** | **P1-3** |

---

## 3. Confirmed P0 Bugs to Fix in Phase 2

### P0-1 (Test A): Mixed-Type FCS 3.2 `$PnDATATYPE` Dispatch Ignored in Both TS and Rust Parsers

- **Locations:**
  - `packages/cyto-core/src/codecs/fcs.ts:762–766`, `798–823`, `883–887`, `996–1116`
  - `crates/tauri-plugin-flowcyto/src/accel.rs:155–161` (and channel decode loop)
- **Measured Pre-Fix Failure:**
  - Real BD FACSDiscover S8 FCS 3.2 file `Zam36 YFP.fcs` (`zenodo:19221995`, `10,000` events, `440` channels) declares global `$DATATYPE=F` alongside per-channel overrides (`$P1DATATYPE`..`$P440DATATYPE`): `418` float32 (`F`) channels and `22` unsigned 32-bit integer (`I`) channels (`indices 418–436, 438–440`; `13` non-zero, `9` all-zero).
  - Independent raw binary `struct.unpack` and NIST `pyreflow 0.1.1` agree bit-for-bit across all `440/440` channels (`0` mismatches).
  - Both FlowCyto TypeScript (`parseFcs`) and FlowCyto Rust (`accel.rs`) ignore `$PnDATATYPE` and decode every channel using global `$DATATYPE=F`. All **`13/13` non-zero integer channels** (`10,000/10,000` events each) are silently reinterpreted as IEEE-754 float32 bit patterns:
    - Ch 418 (`Protocol`): raw uint32 `402,712,664` (`0x1800e858`) → corrupted to `1.6660916e-24`
    - Ch 419 (`EventLabel`): raw uint32 `3,186,724,541` (`0xbdf18ebd`) → corrupted to `-0.11794803` (`10,000` spurious negative values)
    - Ch 420 (`Regions0`): raw uint32 `1` (`0x00000001`) → corrupted to subnormal `1.4012985e-45` (`10,000` subnormal events)
  - Notably, `flowio 1.4.0` and `flowCore 2.22.1` suffer the exact same `13/13` channel corruption. Fixing this in FlowCyto makes FlowCyto strictly more compliant with FCS 3.2 than both `flowio` and `flowCore` while matching NIST `pyreflow`.
- **Root Cause:** Both parsers resolve a single file-wide `dataType` from `$DATATYPE` rather than a per-channel `channelDataTypes[i]` array inheriting from `$DATATYPE` when `$P{i}DATATYPE` is absent (FCS 3.2 §3.2.21).
- **Exact Fix Specification:**
  1. In `fcs.ts`, parse `$P{i}DATATYPE` (`F`, `D`, `I`, `A`) per channel with fallback to global `$DATATYPE`. Validate `$P{i}B` against channel `i`'s effective data type, compute exact per-event byte stride as `sum(channelBytes[i])`, and branch per-channel in the binary reader (applying `$PnE`/`$PnG` linear/log scaling only to integer channels per FCS 3.2). Store `channelDataTypes` on `FcsDataset` and preserve `$P{i}DATATYPE` on export when heterogeneous.
  2. In `accel.rs`, inspect `$P{i}DATATYPE` for every channel: either support mixed `F`/`I`/`D` decoding directly in the Rayon kernel (converting `uint32`/`uint16`/`uint8` to `f32`/`f64` safely with `$PnR` bitmasking) or cleanly dispatch mixed-type files to a mixed-channel Rust decoder path so TS and Rust stay bit-identical.
- **Proposed PR:** **PR-1 (`fix/fcs32-mixed-datatype`)**

---

### P0-2 (Test B): ISAC Gating-ML 2.0 Evaluator, Transform, Virtual Ratio, and XSD Export Failures

Across the official ISAC Gating-ML 2.0 compliance suite (`Set 1`: 50 masks × `13,367` events; `Set 2`: 30 masks × `10,000` events; total `80` masks / `968,350` event-gate decisions), FlowCyto native as-is passes only **`40/80` exact masks** (`87.56%` decision accuracy, mean F1 `0.8119`) on the errata-corrected reference (`38/80` verbatim ISAC 20130122) and crashes the entire Set 1 DAG evaluation. Every single failure decomposes cleanly into seven concrete defects:

1. **`evaluateGateDag` ignores `gate.compensationRef` (`packages/cyto-core/src/gating.ts:776`, `46`):**
   - *Measured pre-fix failure:* `19` masks fail natively solely because `evaluateGateDag` evaluates all gates on whatever dataset was passed in without dispatching `gate.compensationRef` (`"FCS"`, `"uncompensated"`, or `<transforms:spectrumMatrix>` ID). Dispatching `gate.compensationRef` in the test harness immediately recovers **19 masks** (`40/80 → 59/80` exact, accuracy `87.56% → 88.97%`, mean F1 `0.8119 → 0.8462`), resolving `17` pure `evaluateGateDag_ignores_compensationRef` masks (`Polygon3`, `Rectangle3`, `ScaleRange1c/3c/4c/5c/6c/8c`, `ScaleRect1`, `Poly1c/cl/ca`, `Ellipsecl/ca`, `Rectcl`, `RectclAndRectch`, `NotRectcl`) plus `2` masks (`Rectangle4`, `Rectangle5`).
   - *Fix:* Add optional `compensationMatrices?: Record<string, SpilloverMatrixData>` (plus raw/FCS-compensated views) to `evaluateGateDag` options and resolve compensation per-dimension/per-gate automatically (caching compensated column views per `compensationRef`).

2. **`gating:use-as-complement="true"` double-negation bug (`packages/cyto-core/src/codecs/gatingml.ts:1963–1981`):**
   - *Measured pre-fix failure:* Corrupts **`5` masks** (`And3`, `Or2`, `ParAnd3`, `RectclAgain`, and `RectchAndNotRectcl` compounded with Hyperlog). On `RectclAgain`, it produces **`10,000/10,000` mismatches** (`expected_in=4,056`, `actual_in=5,944`, `F1 = 0.0000`) under comp dispatch (`9,976/10,000` native).
   - *Root cause:* Emitted helper gate at lines `1971–1974` sets BOTH `op: 'NOT'` AND `complement: true`, so `evaluateGateDag` negates the mask twice (turning `NOT(ref)` into an identity no-op).
   - *Fix:* Remove `complement: true` on the `op: 'NOT'` helper gate (or drop the redundant wrapper and use a single negation convention consistently).

3. **Hyperlog coerced to Logicle (`packages/cyto-core/src/codecs/gatingml.ts:2031`, `2037–2052`):**
   - *Measured pre-fix failure:* Corrupts **`14` masks** (`10` direct: `ScaleRange2`, `ScaleRange2c`, `ScalePar1`, `ScaleRange7c`, `Poly1uh`, `Poly1ch`, `Ellipseuh`, `Ellipsech`, `Rectuh`, `Rectch`; `1` compounded with mixed-dim comp: `HyperCube1`; `3` downstream boolean gates: `RectclOrRectch`, `RectchAndNotRectcl2`, `RectchAndNotRectcl`).
   - *Root cause:* `if (logicle || hyperlog)` emits `type: 'logicle'`, ignoring the mathematical difference between Bagwell's Hyperlog (`eh(y; T, W, M, A) = 10^((M+A)*y - A) + b*y - c` inverted via Newton/bisection) and Parks' Logicle (`sinh`-based).
   - *Fix:* Add a first-class `'hyperlog'` variant to `TransformSpec` implementing exact ISAC Gating-ML 2.0 §6.5 `fhyperlog(x, T, W, M, A)` (with `boundMin`/`boundMax` clipping), parse `<transforms:hyperlog>` to `type: 'hyperlog'`, and serialize it back to `<transforms:hyperlog>` on export.

4. **`fratio(...)` virtual ratio-dimension unresolved (`packages/cyto-core/src/codecs/gatingml.ts:2035` + evaluator):**
   - *Measured pre-fix failure:* Crashes **`3` masks** (`RatRange1`, `RatRange2`, `RatRange1a`) and aborts Set 1 whole-DAG evaluation with `Channel "fratio(FL2-H,FL2-A,1,0,-1)" not found in dataset "B07"`.
   - *Fix:* Evaluate `<transforms:fratio>` virtual dimensions (`A * (x - B) / (y - C)` per ISAC Gating-ML 2.0 §6.6, applying each operand's own `compensation-ref` and handling zero denominator cleanly) inside `evaluateGateDag` when a gate channel references a parsed `fratio` transform/virtual channel.

5. **Per-dimension `compensation-ref` collapsed by `firstCompRef` (`packages/cyto-core/src/codecs/gatingml.ts:1041–1047`):**
   - *Measured pre-fix failure:* Corrupts `HyperCube1` (`143` mismatches under comp dispatch, `135` native; `expected_in=5,215`, `actual_in=5,072`, `F1 = 0.9861`) and misassigns mixed compensated/uncompensated dimensions on `Rectangle4` and `Rectangle5`.
   - *Fix:* Store optional per-dimension compensation refs (`xCompensationRef`, `yCompensationRef`, `extraDimensions[k].compensationRef`) on gate nodes instead of collapsing all dimensions through `firstCompRef`, and dispatch per-dimension compensation inside `evaluateGateDag`.

6. **Strict XSD-valid Gating-ML 2.0 export (`packages/cyto-core/src/codecs/gatingml.ts:646–648` and workspace export):**
   - *Measured pre-fix failure:* Validated against official ISAC `Gating-ML.v2.0.xsd`, `Transformations.v2.0.xsd`, and `DataTypes.v2.0.xsd` with both `lxml 6.2.1` and `xmlschema 4.3.2` (which both pass official `gates1.xml` and `gates2.xml` with `0` errors):
     - `ws_uncompensated_all_gate_types` (7 gates): **`9` XSD errors** (`missing required attribute gating:compensation-ref` on `<gating:dimension>` and `<gating:divider>`).
     - `ws_roundtrip_isac_set1` (53 gates): **`28` XSD errors** (same missing `gating:compensation-ref`).
     - `ws_custom_spillover_matrix` (1 gate): `0` XSD errors, but `has_spectrum_matrix_element: false` — custom spillover matrix was omitted instead of serialized as `<transforms:spectrumMatrix>`.
   - *Fix:* Default `gating:compensation-ref="uncompensated"` on every exported `<gating:dimension>` and `<gating:divider>` when no compensation ref is specified, and serialize workspace custom spillover matrices as valid `<transforms:spectrumMatrix>` elements referenced by matching `gating:compensation-ref` IDs.

7. **Silent dropping of unlinked/orphan gates (`packages/cyto-core/src/codecs/gatingml.ts:2199–2215`):**
   - *Measured pre-fix failure:* Probe feeding `["RootOK", "OrphanChild", "OrphanBool"]` returned `["RootOK"]` with `silently_dropped_ids: ["OrphanChild", "OrphanBool"]` and `threw_error: false`.
   - *Fix:* Throw a descriptive error (or surface explicit structured diagnostics when `strict: false` is opt-in, with `strict: true` default) naming every orphan/unresolved gate ID and missing reference rather than silently pruning them.

- **Proposed PR:** **PR-2 (`fix/gatingml-2.0-conformance`)**

---

### P0-3 (Test C): FlowJo v9 `<PolyRect negated="1">` Inversion, Angle-Bracket Channels, & v9 Biex Parameters

- **Locations:**
  - `packages/cyto-core/src/codecs/wsp.ts:503–605`, `768–809` (FlowJo v9 gate & channel parser)
- **Measured Pre-Fix Failure:**
  - On Bioconductor `flowWorkspaceData` CytoTrol T-cell workspace (`manual.xml`, FlowJo v9, 2 samples × 23 gates = `46` sample-gates):
    - Root gate `/not debris` is encoded in FlowJo v9 as `<PolyRect negated="1">` inside `<PolygonGate>`. FlowCyto ignores `negated="1"` (checking only v10 `eventsInside="0"` at `wsp.ts:786–788`) and evaluates the exact complement: **`27,811` events** vs CytoML `91,720` events (`27,811 + 91,720 = 119,531` total events on `CytoTrol_CytoTrol_1.fcs`, `XOR = 119,531`).
    - Because every downstream gate descends from `/not debris`, all **`46/46` CytoTrol gates fail with `F1 = 0.0000`** (`min = median = mean = max = 0.0000`, max `|Δ%parent| = 89.25 pp`).
    - Additionally, FlowJo v9 workspaces wrap compensated parameter names in angle brackets (e.g., `<V450-A>`, `<B710-A>`) and store v9 biexponential calibration tables/parameters differently from v10 `<transforms:biex>`.
- **Exact Fix Specification:**
  1. In `tryParseFlowJoV9Gate` (`wsp.ts:503–726`) and `collectPopulations` (`wsp.ts:786–809`), inspect `negated="1"` / `negated="true"` on `<PolyRect>`, `<PolygonGate>`, `<Polygon>`, `<Rect>`, `<Ellipse>`, and `<Gate>`/`<Population>` wrappers, emitting an inner geometry gate + `op: 'NOT'` boolean complement gate (matching the v10 `eventsInside="0"` pattern).
  2. Normalize FlowJo v9 angle-bracket channel identifiers (`<V450-A>` → compensated `V450-A`) cleanly during v9 axis extraction and compensation-channel matching.
  3. Parse FlowJo v9 biexponential transform parameters (including `<CalibrationTables>` / v9 `Biex` attributes) into matched `TransformSpec` entries so downstream fluorescent gates in CytoTrol match `CytoML` to `F1 ≥ 0.999`.
- **Proposed PR:** **PR-3 (`fix/flowjo-v9-wsp-parity`)**

---

### P0-4 (Test C): Three Reproducibility Contract Violations in `verify` (CLI, MCP, and `cyto-core`)

- **Locations:**
  - `packages/cli/src/commands.ts:4543–4555`
  - `packages/mcp-server/src/server.ts:3830–3841`
  - `packages/cyto-core/src/verify.ts:255–275` (`computeRecipeFingerprint`)
  - `packages/cyto-core/src/verify.ts:404–433` (`verifyGatingReproducibility`)
- **Measured Pre-Fix Failures:**
  1. **CLI & MCP `verify` ignore per-sample `ws.sampleGates[sampleId]` and per-sample transforms (`commands.ts:4546–4547`, `server.ts:3833–3834`):**
     - On FlowKit `101_DEN084Y5_15_E05_010_clean.fcs` (`8_color_ICS.wsp`), both CLI and MCP report **`PASS (0 drift)`** while silently evaluating global `ws.gates` instead of sample-specific overrides — misreporting **`6/14` gates** (e.g., `/Time`: reported `284,870` vs actual sample gate `284,933`; max count error `63` events).
     - On `CytoTrol_CytoTrol_1.fcs` (sample ID `"19"`, a 23-gate T-cell panel), CLI `verify` outputs:
       `PASS: CytoTrol_CytoTrol_1.fcs (119531 events, 16 gates) verified with 0-event drift across 2 runs, .flowcyto.json, and Gating-ML 2.0 (recipe 95c656ae3f57)` — silently evaluating the **wrong 16-gate B-cell global panel** (`19+ 20+`, `plasmablasts`, `IgD+ 27+`) on a T-cell sample!
  2. **`computeRecipeFingerprint` omits `excludeQc` / `rootMask` (`verify.ts:255–275`, `409–414`):**
     - Evaluating `101_DEN084Y5_15_E01_008_clean.fcs` (`290,172` events) under three radically different event masks yields the **exact same** `recipeSha256 = 67b23a5ed2612ae04144c84e4600143ff56e02334513689153b889e9bcdb6a7d` and `datasetSha256`:
       - `noQc`: `/Time = 290,167`, `CD4+ = 82,484`
       - `withQcMask` (`25,942` QC-flagged events removed): `/Time = 264,230`, `CD4+ = 76,483`
       - `withHalfRootMask` (50% events masked): `/Time = 145,081`, `CD4+ = 41,240`
  3. **`verifyGatingReproducibility` never re-parses raw `fileBytes` (`verify.ts:404–433`):**
     - `parseFcs` is never imported or called in `verify.ts`; `fileBytes` is only hashed with `sha256Hex`, and the caller's in-memory `evalDataset` is reused on every repeat and roundtrip.
     - Passing `64` corrupted `0xDE` bytes (`fileSha256 = 66f415f1...`) returns **`passed: true, maxEventDrift: 0, CD4+ = 82,484`**.
     - Passing another sample's FCS bytes (`fileSha256 = 3eec1cb3...`) also returns **`passed: true, maxEventDrift: 0`**.
- **Exact Fix Specification:**
  1. In both `packages/cli/src/commands.ts:4530–4555` and `packages/mcp-server/src/server.ts:3829–3841`, resolve sample-specific gates (`ws.sampleGates[sampleId] ?? ws.gates`) and sample-specific transforms via a shared helper before calling `verifyGatingReproducibility` (and fail loudly if a multi-panel workspace has no matching sample gate entry when a sample matches by filename/ID).
  2. In `computeRecipeFingerprint` (`verify.ts:255–275`), include explicit QC/root-mask parameters (e.g., `excludeQc`, QC algorithm/config digest, and a deterministic hash of `rootMask` bitset + included event count when provided) in the canonical JSON hashed into `recipeSha256`.
  3. In `verifyGatingReproducibility` (`verify.ts:404–433`), when `fileBytes` is provided, independently re-parse `fileBytes` via `parseFcs` (and re-apply compensation/unmixing from raw bytes) for at least one replay pass, verifying both dataset fingerprint equivalence (`replayedDatasetSha256 === datasetSha256`) and `0`-event gate drift — immediately failing with `passed: false` if `fileBytes` fails to parse or disagrees with `dataset`.
- **Proposed PR:** **PR-4 (`fix/verify-reproducibility-contract`)**

---

## 4. Confirmed P1 Bugs & Performance Opportunities

### P1-1 (Test D): `unmixSpectral` Returns `meanRmsResidual = 0` Instead of `NaN` When All Events Have `NaN` Residuals
- **Location:** `packages/cyto-core/src/compensation.ts:3094`
- **Measured Pre-Fix Failure:** `meanRmsResidual: validRmsCount > 0 ? sumRms / validRmsCount : 0` silently returns `0` (indistinguishable from a mathematically perfect zero-residual fit!) on:
  - `500`-event `>52`-detector dropout stress test (`nanRmsResidualsCount = 500`): OLS, WLS, and NNLS all return `meanRmsResidual = 0`.
  - `50`-event all-unobservable test (`unobservableEventCount = 50`): returns `meanRmsResidual = 0`.
- **Fix:** Return `validRmsCount > 0 ? sumRms / validRmsCount : Number.NaN` (and emit an explicit warning when `validRmsCount === 0`). Can be bundled cleanly into PR-4 or a small spectral polish commit.

### P1-2 (Test D): Single-Threaded JS WLS & NNLS Throughput on 64×42 Aurora Scaling
- **Measured Throughput (`Tube_005.fcs`, 64 detectors × 42 endmembers):**
  - **OLS (+AF):** `47,571 ev/s` on 100k (`2.10 s` vs SciPy `5.10 s` — **2.4× faster than SciPy**); full **`2,965,560` events completed in `75.64 s`** (`39,206 ev/s`, `2,063.3 MB` RSS).
  - **WLS (+AF):** `2,331 ev/s` (`42.91 s` for 100k; projected `1,272 s` ≈ `21.2 min` for 2.97M) due to per-event 64×42 Householder QR in single-threaded JS.
  - **NNLS (+AF):** `2,192 ev/s` (`45.62 s` for 100k vs SciPy 16-worker `3.59 s`).
- **Opportunity:** Add a Rayon-parallel WLS/NNLS kernel in `crates/tauri-plugin-flowcyto` (or SIMD/WASM worker pool) if full-file 2.97M interactive WLS/NNLS benchmarks are targeted in Phase 3.

### P1-3 (Test E): Minor `osi-handoff-v2` Contract Documentation Alignment
- **Measured Behavior (`2/2` smoke cases passed):**
  - Emits `envelope.json` (not `manifest.json`) alongside `payload/flowcyto-panel.svg`.
  - Provenance digests live under nested `provenance.sourceSha256`, `provenance.rawInputSha256s`, and `provenance.reproScriptSha256` (not top-level `sourceDataSha256` / `recipeSha256`).
  - `provenance.reproScriptSha256` is populated on gated workspace handoffs (`flowkit_ics_migrated_wsp`, valid 64-hex SHA-256) and omitted when no `--workspace`/`--gate` is passed (`aurora_tube005_unmixed`).
- **Action:** Align paper/contract docs with the actual `osi-handoff-v2` envelope schema (or optionally populate a plot-only recipe digest for ungated panels if desired).

---

## 5. Honest Domain Edge-Cases (Documented, Not Hidden)

1. **Official ISAC Gating-ML 2.0 `20130122` Errata & `Polygon3`/`Polygon4` ID Alias:**
   - The official `GatingML_2.0_Specification.20130122.full.zip` archive contains **7 known errata mask files** whose expected masks were subsequently corrected in Bioconductor `gatingMLData/extdata/Gml2`:
     - Set 1: `ScaleRange6c` (ISAC 2013: `6,647` ev vs BioC: `4,113` ev — FlowCyto with comp dispatch matches BioC `4,113/4,113` with `0` mismatches)
     - Set 2: `Poly1ul` (`2,267` vs `1,810`), `Poly1cl` (`3,620` vs `3,147`), `Poly1uh` (`2,218` vs `1,714`), `Poly1ch` (`3,343` vs `2,832`), `Poly1ua` (`2,095` vs `1,834`), `Poly1ca` (`3,520` vs `3,259`).
   - Additionally, Set 1 `Summary.csv` lists row `Polygon4` (`Results_Polygon4.txt`) while `gates1.xml` uses `gating:id="Polygon3"` (and Bioconductor later added a synthetic uncompensated `Polygon4`). Benchmarks must report **both** errata-corrected and verbatim ISAC 20130122 figures side by side.

2. **`8_color_ICS.wsp` Cross-Engine Quirks (`$FIL`, `$TIMESTEP`, Tiny-Population Ties):**
   - `8_color_ICS.wsp` omits `<Keyword name="$FIL"/>`, causing R `CytoML 2.22.0` to abort (`"$FIL keyword not found!"`) unless a `$FIL` XML shim is injected; FlowCyto and FlowKit both load it natively.
   - On `101_DEN084Y5_15_E05_010_clean.fcs` `/Time`, `FlowKit 1.3.2` differs by **`87` events** (`284,846`) from both `FlowCyto` (`284,933`) and `CytoML` (`284,933`, `FlowCyto vs CytoML XOR = 0`, `F1 = 1.0000`) due to `$TIMESTEP` gain scaling (`4`-event difference on `E01_008`).
   - On the tiny `8`-event gate `E05_010 /Time/Singlets/aAmine-/CD3+/CD4+/IL2+`, a single boundary event separates `FlowCyto = 8` / `FlowKit = 8` (`XOR = 0, F1 = 1.0000`) from `CytoML = 7` (`XOR = 1, F1 = 0.9333`).

3. **Real Aurora `Tube_005.fcs` SpectroFlo Collinearity Blow-Up, NNLS Clipping, & Autofluorescence Necessity:**
   - In the vendor-unmixed `Tube_005.fcs` (`zenodo:23235346`), SpectroFlo suffers severe collinearity blow-up between `PE-Cy5-A` (CD11c, reaching **`+204.3M`**) and `PE-Fire 640-A` (ICOS, reaching **`-201.0M`**; and `+151k` / `+147k` on unstained cells / BUV395 beads). FlowCyto's clean single-stain bead signature matrix (`κ₂ = 36.756`) avoids this blow-up completely.
   - Across the remaining **`39/41` non-blowup fluorophores**, FlowCyto `OLS (+AF)` agrees closely with SpectroFlo: median `log₂` positive-MFI bias **`+0.0090`** (IQR `[-0.029, +0.107]`, 95% LoA `[-0.395, +0.498]`; all-41 median Spearman `ρ = 0.9602`, median Pearson `r = 0.9406`). Three channels (`Spark Blue 574-A`, `PE-eFluor 610-A`, `PE Fire810-A`) show negative Pearson `r` (`-0.39` to `-0.80`) despite strong positive Spearman `ρ` (`0.69` to `0.85`), driven by extreme SpectroFlo outlier tails.
   - **Algorithmic ablations on real Aurora data:**
     - **NNLS zero-clipping** destroys negative-spread populations (`median ρ = 0.6356`, max downstream gate `|Δ%parent| = 70.01 pp`, min F1 `0.3265`) and should not be used as a default unmixing method for negatively spread spectral data.
     - **Autofluorescence extraction (`+AF`) is essential:** omitting AF degrades max downstream gate `|Δ%parent|` from **`17.81 pp`** (`OLS +AF`, median `0.98 pp`) to **`55.62 pp`** (`OLS no-AF`, median `5.07 pp`; `WLS no-AF` `53.88 pp`).

4. **FlowJo v10.10 `20250815.wsp` on FCS 3.2 (`Zam47.fcs`, 440 Channels):**
   - Both `FlowKit 1.3.2` (`LookupError: LiveDead Calcein Violet AM*-A (SW-unmix) is not found`) and `CytoML 2.22.0` (`colname not found: LiveDead Calcein Violet AM*-A (SW-unmix)`, plus `cytolib` lacks official FCS 3.2 support) fail to evaluate `20250815.wsp`, whereas FlowCyto fuzzy-resolves the channel label and evaluates all 20 gates without error.

5. **Archived `flowFit` Incompatibility with Bioconductor 3.22:**
   - `flowFit 1.25.0` (deprecated after BioC 3.11) fails to install under `flowCore 2.22.1` (`object 'Data' is not exported by 'namespace:flowCore'`, removed in `flowCore >= 2.0`). `flowFitExampleData 1.26.0` installed cleanly with both `.rda` proliferation datasets (`PKH26data.rda`, `QuahAndParish.rda`) intact for direct reference testing.

---

## 6. Proposed Phase 2 PR Plan

All Phase 2 fixes split cleanly into **4 tightly scoped PRs** with zero overlap and direct automated regression tests grounded in the frozen Phase 1 baseline:

| PR | Branch / Title | Targets | Required Regression Tests |
|---|---|---|---|
| **PR-1** | `fix/fcs32-mixed-datatype` — Per-channel `$PnDATATYPE` support in TS & Rust | **P0-1**: `packages/cyto-core/src/codecs/fcs.ts`, `crates/tauri-plugin-flowcyto/src/accel.rs` | 1. Synthetic mixed `F`+`I`+`D` FCS 3.2 fixture testing TS & Rust bit-identity.<br>2. Real `Zam36 YFP.fcs` parity test (`0/440` mismatches vs NIST `pyreflow`, `0` ULP on 418 floats, exact uint32 on 22 int channels).<br>3. Full 44-file dialect + 16 `.lmd` regression check (`0` ULP). |
| **PR-2** | `fix/gatingml-2.0-conformance` — Full ISAC Gating-ML 2.0 evaluator, Hyperlog, `fratio`, & XSD export | **P0-2**: `packages/cyto-core/src/gating.ts`, `packages/cyto-core/src/codecs/gatingml.ts`, `packages/cyto-core/src/transforms.ts` | 1. Full 80-mask ISAC Gating-ML 2.0 compliance check (`80/80` exact matches, `968,350/968,350` decisions on errata-corrected suite; `0` whole-DAG crashes).<br>2. Unit tests for `Hyperlog`, `fratio`, per-dimension `compensation-ref` (`HyperCube1`), `use-as-complement="true"` (`RectclAgain`), and loud orphan-gate rejection.<br>3. `lxml` + `xmlschema` strict XSD validation (`0` errors on uncompensated, FCS-compensated, custom `<transforms:spectrumMatrix>`, and Set 1 roundtrip exports). |
| **PR-3** | `fix/flowjo-v9-wsp-parity` — FlowJo v9 `<PolyRect negated="1">`, angle-bracket channels, & v9 biex | **P0-3**: `packages/cyto-core/src/codecs/wsp.ts` | 1. Unit test for FlowJo v9 `<PolyRect negated="1">` complement inversion and `<V450-A>` channel normalization.<br>2. Real CytoTrol `manual.xml` parity check vs R `CytoML` across all `46/46` gates (`F1 ≥ 0.999`, `/not debris` exact `91,720` events).<br>3. Non-regression check on v10 `8_color_ICS.wsp` & `8_color_ICS_with_ellipse.wsp`. |
| **PR-4** | `fix/verify-reproducibility-contract` — Sample-gate resolution, `rootMask` fingerprinting, raw-byte replay, & `NaN`-safe unmix RMS | **P0-4 & P1-1**: `packages/cli/src/commands.ts`, `packages/mcp-server/src/server.ts`, `packages/cyto-core/src/verify.ts`, `packages/cyto-core/src/compensation.ts` | 1. CLI + MCP `verify` tests on `8_color_ICS` (`E05_010` sample-gate override = `284,933`) and `CytoTrol_1` (23 T-cell gates, never 16 B-cell global gates).<br>2. `computeRecipeFingerprint` sensitivity test (`noQc` ≠ `withQcMask` ≠ `withHalfRootMask`).<br>3. `verifyGatingReproducibility` raw-byte tamper tests (64 `0xDE` bytes and wrong-sample bytes MUST return `passed: false`).<br>4. `unmixSpectral` all-NaN / all-unobservable test returning `Number.isNaN(meanRmsResidual) === true`. |

After PR-1 through PR-4 merge, re-run Tests A–E on the post-fix commit to record the pre-fix vs post-fix delta table, and only after all dev/external tracks freeze, unseal `zenodo_18197940` (`locked_held_out`) for single-shot held-out replication.
