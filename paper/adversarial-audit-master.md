# FlowCyto@`a17d578` — Master Adversarial Reviewer #2 Audit Report

**Audit Date:** 2026-12-28  
**Target Commit:** `a17d578ad6f269e7b464d8a8dbd2d65b4ce89538` (`FlowCyto` v0.1.17, strictly read-only; `raw/locked_held_out/zenodo_18197940/` untouched)  
**Review Panel:** 15 independent adversarial auditors on HPC `ne1-node0` (10 `gemini-4-neon` `xhigh` + 5 `gemini-4-carbon` `high`, split across `agy1` and `agy2`, run in 2 waves), backed by live reproduction scripts against 786 real FCS/LMD files, R/Bioconductor 3.22 (`flowCore 2.22.1`, `flowWorkspace 4.22.1`, `CytoML 2.22.0`, `PeacoQC 1.20.0`, `flowAI 1.40.0`, `CytoNorm 2.0.13`, `FlowSOM 2.18.0`, `igraph`), Python (`flowkit 1.3.2`, `flowio 1.4.0`, NIST `pyreflow 0.1.1`, `scipy 1.18.1`, `lxml 6.2.1`, `xmlschema 4.3.2`), and Stanford `Logicle.java`/`Hyperlog.java`.

> **Editorial Verdict (Lior Pachter / Reviewer #2 Standard):** **DO NOT SUBMIT TO bioRxiv OR UNSEAL `zenodo_18197940` YET.**  
> Core numerical kernels are genuinely strong where verified (`LogicleScale` matches Stanford `Logicle.java` to `< 3.4e-14`; `unmixSpectral` OLS/WLS/NNLS match 64-bit SciPy to `~2.6e-8`; Jacobi PCA matches NumPy SVD to `1.67e-16`; Dunnett/Tukey quadrature hits 11–13 digits; Nguyen 2013 SSM matches NumPy to `< 3e-5`; path-traversal & HTTP/WS auth hold). However, the 15-agent audit uncovered **80 raw P0 / 97 raw P1 / 56 raw P2** findings that deduplicate into **12 major P0 workstreams** — several independently corroborated by 2–3 reviewers — that would trigger an immediate desk-reject or devastating public critique if left unfixed.

---

## 1. Reviewer Tally & Corroboration Matrix

| ID | Model / Pool | Domain Audited | P0 | P1 | P2 | Full Report (`ne1-node0`) |
| :--- | :--- | :--- |---:|---:|---:| :--- |
| **R01** | agy1 Neon `xhigh` | FCS 2.0–3.2 / `.lmd` TS & Rust (786 real files) | 5 | 8 | 5 | `/scratch/jameslee/paper-data/flowcyto/adversarial_review/R01.md` |
| **R02** | agy1 Neon `xhigh` | ISAC Gating-ML 2.0 & Transforms | 7 | 8 | 4 | `/scratch/jameslee/paper-data/flowcyto/adversarial_review/R02.md` |
| **R03** | agy1 Neon `xhigh` | FlowJo `.wsp` & CytExpert `.xit` | 8 | 7 | 5 | `/scratch/jameslee/paper-data/flowcyto/adversarial_review/R03.md` |
| **R04** | agy1 Neon `xhigh` | Compensation, SSM & Spectral Math | 5 | 5 | 4 | `/scratch/jameslee/paper-data/flowcyto/adversarial_review/R04.md` |
| **R05** | agy1 Neon `xhigh` | Reproducibility Contract (`verify`) & `osi-handoff-v2` | 9 | 9 | 6 | `/scratch/jameslee/paper-data/flowcyto/adversarial_review/R05.md` |
| **R06** | agy2 Neon `xhigh` | PeacoQC / Acquisition QC vs R `PeacoQC 1.20.0` | 5 | 8 | 3 | `/scratch/jameslee/paper-data/flowcyto/adversarial_review/R06.md` |
| **R07** | agy2 Neon `xhigh` | CytoNorm vs R `CytoNorm 2.0.13` | 4 | 6 | 5 | `/scratch/jameslee/paper-data/flowcyto/adversarial_review/R07.md` |
| **R08** | agy2 Neon `xhigh` | UMAP, FlowSOM, Leiden & NN-Descent | 4 | 5 | 3 | `/scratch/jameslee/paper-data/flowcyto/adversarial_review/R08.md` |
| **R09** | agy2 Neon `xhigh` | Cohort Biostatistics & Population Stats | 3 | 7 | 5 | `/scratch/jameslee/paper-data/flowcyto/adversarial_review/R09.md` |
| **R10** | agy2 Neon `xhigh` | Cell Cycle, CFSE Proliferation & Bead Assays | 7 | 8 | 4 | `/scratch/jameslee/paper-data/flowcyto/adversarial_review/R10.md` |
| **R11** | agy1 Carbon `high` | PR-5 Rectangular `7×78` Spectral Matrix | 3 | 5 | 2 | `/scratch/jameslee/paper-data/flowcyto/adversarial_review/R11.md` |
| **R12** | agy1 Carbon `high` | CLI, MCP Server, Security & Privacy | 4 | 8 | 4 | `/scratch/jameslee/paper-data/flowcyto/adversarial_review/R12.md` |
| **R13** | agy1 Carbon `high` | Web Studio & Cross-Surface Parity | 5 | 4 | 1 | `/scratch/jameslee/paper-data/flowcyto/adversarial_review/R13.md` |
| **R16** | agy2 Carbon `high` | Lior Pachter Methodology & Manuscript Audit | 6 | 5 | 3 | `/scratch/jameslee/paper-data/flowcyto/adversarial_review/R16.md` |
| **R18** | agy1 Carbon `high` | Aurora 5L & Sony ID7000 Empirical Spectral | 5 | 4 | 2 | `/scratch/jameslee/paper-data/flowcyto/adversarial_review/R18.md` |
| **Total** | **10 Neon + 5 Carbon** | **Full-stack scientific, math, code & security audit** | **80** | **97** | **56** | **233 raw proven findings** |

---

## 2. Verified Strengths (Cleared Under Hostile Probing)

Before fixing bugs, preserve what passed hostile testing cleanly:
- **Exact Logicle negative-branch odd reflection (`ca5871f`):** Agrees with Stanford `Logicle.java` and `flowutils 1.2.2` C to `< 3.4e-14` across 15 parameter configurations (R02).
- **Fixed-signature spectral linear algebra (`unmixSpectral`):** OLS/WLS/NNLS match 64-bit SciPy to `~2.6e-8` Float32 floor on well-conditioned real Aurora data; `D > 52` cache keys (`52, 53, 64, 186`) are collision-free (R04, R18).
- **BD FACSDiscover S8 forward-matrix orientation & `AF488`/`AF647` safety:** Real `Zam36 YFP.fcs` and `20250815.wsp` store forward $M^T$ (not inverse $M^+$), and `isAutofluorescenceName` correctly rejects 3-digit Alexa Fluor dyes (`AF488`, `AF647`, `AF700`) (R11).
- **Forensic vindication on `Zenodo 23235346` (`Tube_005.fcs`):** R18 proved SpectroFlo's `+214.5M / -212.8M` blow-up and `78%–83%` Treg `CD4` erasure came from physical `16%–18%` reciprocal bead contamination in wells `H2`/`H3` of the published Zenodo dataset (which SpectroFlo locked onto at `cos = 0.999835`).
- **Core math & security islands:** Jacobi PCA matches `numpy.linalg.svd` to `1.67e-16` (R08); Nguyen 2013 SSM matches NumPy to `< 3e-5` on clean bimodal controls (R04); exact Dunnett/Tukey quadrature hits 11–13 digits at `df=1..20` and gamma $J(m)$ hits 15 digits (R09); `resolveSafeWorkspacePath` (`7/7` traversal/symlink escapes blocked), HTTP/WS Origin+Bearer (`403`/`401`), and `$NOTION_TOKEN` redaction held (R12).
- **Josef Spidlen's ISAC Gating-ML 2.0 errata confirmed genuine:** Verified via primary-source signed XML comment in `gatingMLData 2.38.0` and 64-bit Stanford `Hyperlog.java`/`Logicle.java` (R02, R16).

---

## 3. Deduplicated Master P0 Workstreams (Ranked by Severity & Cross-Reviewer Corroboration)

### Tier 1 — Immediate Scientific Integrity & "Reviewer #2 Kill-Shot" Blockers

#### W1. Algorithmic Misrepresentation ("PeacoQC", "Leiden", "Watson Pragmatic / Dean-Jett-Fox", "4PL") — **R06, R08, R10, R16**
A Reviewer #2 will reject the paper on sight if named algorithms are actually simplified surrogates:
1. **`PeacoQC` (`packages/cyto-core/src/qc.ts:101-563`) — R06-P0-1..5:** Has **zero** KDE peak extraction, **zero** IsolationTree, **zero** overlapping bins, and **zero** spline-MAD (unweighted arithmetic bin-mean across `≤ 80` disjoint bins; median anomaly `F1 = 0.2689` vs R `PeacoQC 1.20.0` across 20 real files / 2.57M events). Hardcoded `0.015` MAD floor disables `signal_drift` on `82%` of real channels (`+86%–139%` MFI blindspot), while `flow_rate` kills `16.64%` of clean `CytoTrol_1` (vs R `0.026%`), and sorting non-monotonic `Time` corrupts wrapped `.lmd` / concatenated tubes.  
   *Action:* Either implement real KDE peak extraction + IsolationTree + MAD (verified against R `PeacoQC 1.20.0` on real files) OR remove the `"PeacoQC"` name everywhere and fix the `0.015` floor, flow-rate FPR, and monotonic-time handling.
2. **`Leiden` (`packages/cyto-core/src/dimred.ts:1520-1672`) — R08-P0-1:** Omits Traag et al. (2019) `RefinePartition`; runs Louvain + no-op BFS (`0/23` splits), violating local node-optimality (`18–55` nodes) and $\gamma$-well-connectedness (`0` violations for C `igraph::cluster_leiden`).  
   *Action:* Implement real Traag et al. (2019) `RefinePartition` (singleton sub-partition + $\gamma$-connected merging + unrefined aggregate init) or label strictly as Louvain.
3. **`analyzeCellCycle` & `fit4PL` (`packages/cyto-core/src/assays.ts`) — R10-P0-1..7:**
   - Cell cycle is a flat-rectangle S-phase model (not Watson Pragmatic / Dean-Jett-Fox), has a broken EM M-step denominator (66% mismatch, 32/39 non-monotonic LL drops), and **inverts G2/M → G0/G1 (`~88 pp` error) on 17/26 (`65.4%`) real `zenodo_14018551` files**.
   - Proliferation G0 auto-detection collapses when `≥ 65%` precursors divide (`-53% to -59%` DI error stamped `"good"`) and mismatches real `QuahAndParish` CPD/CFSE (`-21.7%` DI error).
   - **No `fit4PL` regression solver exists** anywhere in FlowCyto (and MCP `bead_assay` rejects `standardCurves`), and LEGENDplex 13-plex scrambles (`5,532%` PE error on 51/49 recovery tilt).  
   *Action:* Fix the EM M-step denominator, paired `2×` peak scoring, honest model naming (or real Watson Pragmatic polynomial S-phase), proliferation non-2× halving/G0 guards, real weighted `1/y^2` 4PL solver + LLOQ/ULOQ, and LEGENDplex 2D clustering.

#### W2. Cross-Surface Parity & Reproducibility Contract Failures — **R05, R12, R13, R16 (4-reviewer consensus!)**
The headline *"0-event XOR across Desktop, Web, CLI, MCP"* and *"cryptographic reproducibility verification"* claims currently break in 7 proven ways:
1. **`verify` drops `workspace.compensationMatrices` & `uncompensatedDataset` (`verify.ts:815,832,1032`) — R05-P0-1, R16-P0-4:** Silent `20,549`-event error on ISAC `gates4.xml` and `1,297`-event error on `Poly1u`, still returning `passed: true, maxEventDrift: 0`.
2. **Web Studio `engine.ts` omits PR-2 `compensationMatrices`/`uncompensatedDataset`, ignores `workspace.sampleGates`, and `exports.ts`/`layout.ts`/`fmoCheck` drop `workspace.transforms` — R13-P0-1..5:** Causes `179–429` XOR events on Gating-ML, `319/500` XOR between Web Studio and CLI on Web Studio's own saved `.flowcyto.json`, `71.97 pp` mismatch between Single-Sample Stats (`28.03%`) and Batch Group Table (`100.00%`), CLI crashes on promoted `Cluster_*` gates, and `+86.8%` gate jump when CytoNorm is lost on save/reopen.
3. **`sampleGates` collision, `$FIL` hijack & CLI/MCP `stats`/`plot`/`convert` ignoring `sampleGates` — R05-P0-5, R05-P0-7, R12-P1-3, R03-P1-4:** `plate2/A01.fcs` evaluates `plate1/A01.fcs`'s gates; `8_color_ICS_sample_without_gates.wsp` fabricates 4 gates onto a 0-gate sample; CLI/MCP `stats` disagree 2× with `verify`.
4. **`verify` replay & fingerprint bypasses (`verify.ts:194-270,852-871`) — R05-P0-2..4, R05-P0-6:** `FLOWCYTO_COMPENSATED=true` skips replay without checking `FLOWCYTO_APPLIED_SPILLOVER` (`647`-event forged-matrix bypass); `computeDatasetFingerprint` omits `timestep`/`spillover`/`spectralModel` (`750`-event / `362`-event bypass); `comp.inverse` tamper escapes `recipeSha256`; MCP `verify_reproducibility` silently skips `rawBytesReplay` if file is deleted and serves stale `compensatedCache`.

#### W3. Privacy & Security Contract Violations (`summary_only` & `osi-handoff-v2`) — **R05, R12**
1. **Raw single-cell reconstruction under default `privacyTier="summary_only"` (`tools.ts:2063`, `server.ts:4054,4392`) — R12-P0-1:** `cohort_highdim({ includeEventData: true, embeddingMethod: "pca", saveCodebook: true })` returns `120/120` single-cell rows inline and reconstructs raw Float32 intensities to `< 4e-7` relative error; `gate`+`stats` has no $k$-anonymity floor (`count = 1`); `convert(to: "anndata")` dumps 2.93 MB inline bypassing `MAX_INLINE_CONVERT_BYTES`.
2. **PII redaction bypasses under `summary_only` (`fcs.ts:1531`, `server.ts:2520,4650`) — R12-P0-2:** `$SMNO` leaks into `sampleName` when `$FIL` is absent; `load_workspace`, `migrate`, `cohort_stats`, `stats(osi-handoff-v2)` leak unredacted `filePath` and `sampleMetadata[].donor`.
3. **`osi-handoff-v2` SVG/JPEG DoS & envelope contract bypasses (`handoff.ts:436-582,2362-2435,2722-2781`) — R05-P0-8..9:** Mutual `<use>` cycle & 2M-node `<use>` bomb bypass `countUseExpansion`; 38-byte `65535×65535` (12.88 GB) JPEG passes `sanitizeJpegDataBytes`; vector-only `osi.panel.svg/1` accepts raster `<image>`; HTML passes `osi.panel.png/1`; `<metadata><script>` and `javascript:` links survive raw payload checks; `exportOsiPopulationHandoffV2` omits `excludeQc`/`rootMask` from `reproScriptSha256`.

#### W4. Biostatistics & Cohort Tool Parameter-Drop Bugs — **R09, R12 (corroborated!)**
1. **`cohort_stats` silently drops `aggregateByDonor: true` (`tools.ts:742,2282-2290`) — R09-P0-1, R12-P0-3:** Causes **20.7× to 88,300×** pseudoreplication $p$-value inflation (`28.3%` empirical FPR at $\alpha=0.05$ under unaggregated default vs `5.0%` donor-aggregated).
2. **`analyze_study` silently drops all 5 explicit cohort & QC schema args (`tools.ts:1697-1708`) — R12-P0-4:** `baselineIds`, `treatmentIds`, `baselinePattern`, `treatmentPattern`, and `excludeQc` are ignored.
3. **Small-$n$ tied rank tests fabricate $p < 0.05$ below exact combinatorial bounds + float-equality Wilcoxon bug (`cohort-stats.ts:482-541`) — R09-P0-2:** `mannWhitneyU([1,1,1],[0,0,0])` returns `p = 0.04685` (exact lower bound `0.1000`); `wilcoxonSignedRank(rep(0.1+0.2,6), rep(0.3,6))` returns `p = 0.01966` on identical floats!
4. **Compositional closure on `% parent` / cluster shares — R09-P0-3, R08-P2-1:** Fabricates `q = 1.96e-9` false positives on unchanged sibling subsets with zero warning and no CLR/ALR log-ratio option.

---

### Tier 2 — Core Engine & Codec Correctness Blockers (FCS, Gating-ML, FlowJo `.wsp`, Spectral, CytoNorm, FlowSOM)

#### W5. Spectral Unmixing, BD S8 `7×78`, Reference Extraction & WLS/NNLS Numerical Bugs — **R04, R11, R13, R16, R18 (5-reviewer consensus!)**
1. **BD S8 PR-5 blockers (`gatingml.ts:285`, `compensation.ts:3118`, `fcs.ts:1521`, `engine.ts:712`, `CompensationEditor.tsx`) — R11-P0-1..3, R13-P1-7, R16-P0-4:**
   - Rectangular `<spectrumMatrix matrix-inverted-already="true">` double-inverts $((M^+)^T)^+ = M^T$ (`r = -0.82`, `98.2%` fake GFP bleed).
   - `unmixSpectral(zam36, zam36.spectralModel)` appends 6 duplicate `$PnN` names colliding with hardware-unmixed columns `16..21` (silently shadowing new unmixed outputs) and leaves stale `spectralModel`/`$UNMIXING` unstripped.
   - `parseFcs` leaves fake 78×78 padded `SPILL` on `ds.spillover` while Web Studio ignores `raw.spectralModel`, mounting 6,084 `<input>`s and clipping `62/78` detectors in the `420×300` SVG with invisible 6th/7th curves.
2. **WLS & NNLS linear algebra defects (`compensation.ts:1948-2270,2868-2977`) — R04-P0-1..3, R11-P1-1, R16-P1-1:**
   - `rangeFloor = 400 * rangeScale^2` scales as $c^2$ vs hardcoded `gains = 1`, collapsing WLS to OLS on 32-bit BD S8 and making default WLS **1.515×–2.699× noisier than OLS** on 22/24-bit Aurora; `adaptiveVarFloor` inflates quiet detectors 50×; unpivoted QR `minDiag <= 1e-8 * maxDiag` wipes 100%-finite events to `NaN` with a false dropout warning.
   - `solveNnlsFromGram` forms $M^T M$ ($\kappa_2^2$), zeroes small-scale vectors via absolute `gradTol = 1e-12`, and non-symmetric `reg = 1e-10` inverts active sets (`134%` L2 error, KKT = `2,500`) with no warning.
3. **Reference signature extraction & CLI `unmix --controls` (`compensation.ts:1061-1903`, `commands.ts:2151`) — R04-P0-4..5, R18-P0-1..5:**
   - `extractSpectralSignatures` crashes `7/48` controls on Liver tissue AF, locks onto Violet AF on `<5%`-positive Sony ID7000 PBMC controls (`r = -0.18..0.35` vs `0.96–0.998` with clean spectra), ignores multi-date `$PnV` gain shifts (`0.54×–1.29×`), pools cross-contaminated beads into unwarned chimeras, and fails on multi-AF tissues (`100%` false-positive FITC/PE on macrophages).
   - `computeSpilloverFromControls` ignores `eventMasks.unstained` (`100%` error) and crashes/explodes (`+682%`) on 1.5%-positive / bead-vs-cell controls; CLI `unmix --controls` silently ingests 34 stained tumor tubes as single-stain controls.

#### W6. FlowJo `.wsp` / `.xit` & Channel Resolution Bugs — **R03, R16**
1. **Wrong FlowJo `biex → Logicle W` formula (`gatingml.ts:395-431`, `wsp.ts:92,504`) — R03-P0-1:** Uses `(M - log10(T/|w|))/2` instead of `log10(|w|)/2` with a 24× cliff; corrupts **160/160 `biex` channels** in real `ID7000 examples.wsp` and misclassifies `-20.4%` (`-22,964`) ellipsoid events on real PBMC vs FlowKit.
2. **Dangerous fuzzy `resolveChannelIndex` (`gating.ts:156-312`) — R03-P0-4:** Misbinds **14/15** hostile queries (`CD45→CD45-RA`, `PE-Cy5→PE-Cy5-5`, `CD3-BV421-A→CD3-H`) and silently causes a `2.04×` error (`2,447` vs `1,198`) on real `Zam37 mCherry.fcs`!
3. **Real v9 `A2004Analysis.xml` drops 63.2% (`24/38`) gates (`<PolygonGate><Range>`) & ignores `<CalibrationTables>` LUTs (`-14.1%`) — R03-P0-2**; `Time` double-gain `10,000×` collapse (`wsp.ts:1744`) — **R03-P0-3**; `Comp-` prefix ignored & `<EllipsoidGate>` drops `compensationRef` — **R03-P0-6**; `writeWsp` strips `complement: true` (inverting v9 `negated="1"` gates) — **R03-P0-7**; CytExpert `.xit` MS-NRBF `WeakSet` nullifies shared DAG refs + 100× spillover division + log-ellipse `0` events — **R03-P0-5, R03-P0-8**.

#### W7. ISAC Gating-ML 2.0 & Transforms Edge Bugs — **R02, R16**
1. **`flog` negative floor-clamping (`transforms.ts:744-774`) — R02-P0-1:** Violates ISAC §6.2 Table 6 (clamps `-1, 0, 0.5, 1` to `0.0`).
2. **Official Bioconductor `gates3.xml` non-square `<spectrumMatrix>` crashes `evaluateGateDag` (`0/56` on Set 3) & dropped on `writeGatingMl` — R02-P0-2, R16-P0-2.**
3. **`writeGatingMl` fails 3 ISAC XSDs on unsanitized `xs:ID` (`530/30-A`, `CD4+ Gate`), boolean arity, `flin max <= 0`, empty export — R02-P0-3.**
4. **`ndEllipsoid` accepts `-I` (`100%` FP), indefinite, singular, asymmetric covariances while zeroing valid `1e-16 * I` — R02-P0-4.**
5. **`boundMin`/`boundMax` written to proprietary `<flowcyto:boundMin>` instead of `transforms:boundMin` and ignored in `transforms.ts` — R02-P0-5.**
6. **Raw `Time` `$TIMESTEP` 100× corruption in mixed 2D gates — R02-P0-6; Halley-bracket non-monotonicity at extreme `x`/`M=100` — R02-P0-7.**

#### W8. FCS 2.0–3.2 / `.lmd` TS & Rust Codec Bugs — **R01**
1. **Stale `$PnR` & `$PnG` after `writeFcs`/`applyCompensation` to `$DATATYPE=F` (`fcs.ts:1941`, `compensation.ts:1404`) — R01-P0-2:** Causes Bioconductor `flowCore` to clip `FL4-H` **9.68×** and Python `FlowIO` to double-divide `FSC-H`/`SSC-H` (**3.67×/8× too small**).
2. **`writeFcs` truncates homogeneous `$PnDATATYPE=F` overrides under `$DATATYPE=I` into unsigned integers (`fcs.ts:1794`) — R01-P0-3.**
3. **Rust `accel.rs`/`vault.rs` (desktop + mobile) ignore `$NEXTDATA` on `.lmd` (`coulter.lmd` 1,035× divergence) and corrupt Bio-Rad S3 `STEXT` on `M0_WM278_S1.fcs` (181 garbage keys) — R01-P0-4..5.**
4. **`Float32` precision loss on `uint32 > 2^24` & `float64` (`D`) — R01-P0-1:** Collapses 59%–100% of `DropId`/`EventLabel`/`SaturatedChannels` in BD S8 `Zam47` & Bio-Rad S3 `M0_WM278_S1.fcs` (needs documented Float64/BigInt sidecar or explicit precision-loss warning + lossless passthrough for integer metadata channels).

#### W9. CytoNorm & High-Dim (FlowSOM / NN-Descent / UMAP) Bugs — **R07, R08**
1. **CytoNorm (`batch-norm.ts`) — R07-P0-1..4:** Stage-1 pre-alignment hallucinates `219/2000` phantom cells under anchor dropout (and worsens study Monocytes 4.97×); `tailSlope = 1` without `limit` pinning inflicts `72.7×` bright-cell error (`5.8×–7.5×` fake fold-changes) on anchor-negative markers; missing `clusterChannels` (`colsToUse`) separation causes `87.2%` cluster-switching under confounded shifts; sparse `<50` goal-frame mismatch + `20k` pre-subsampling worsens `<0.5%` rare pops `18×–26×` vs R `CytoNorm 2.0.13`.
2. **FlowSOM & NN-Descent (`dimred.ts`, `cohort-dimred.ts`, `highdim_accel.rs`) — R08-P0-2..4:** TS vs Rust FlowSOM are non-equivalent (`ARI = 0.574`), both swallow `0.3%` rare pops (vs R `FlowSOM 2.18.0` 5/5 `F1 = 1.000`), Rust `highdim_accel.rs` is unwired dead code; FlowSOM codebooks drop `stains` & compensation provenance (`100%` silent T/B swap); TS NN-Descent shatters zero-variance data into 32 cliques ($Q=0.975$) and propagates 1 `NaN` into 100% `NaN` UMAP.

#### W10. Manuscript Provenance, Licenses & Dev-Set Discipline — **R16**
1. Reconcile `phase2_post_fix.json` orphaned pre-rebase SHAs (`7f7a211` → `main` SHAs), commit all Phase 2 runner scripts into `paper/scripts/`, explicitly disclose Bioconductor errata alongside verbatim ISAC 2013 scores (`69/80`), fix `datasets.json` mislabeled licenses (`GPL`/`GPL-2` labeled `Artistic-2.0`; ISAC 2013 no-modification license), remove CytoTrol-overfit `FLUOROPHORE_STOP_TOKENS` regex (`verify.ts:331`), and run Phase 3 on **fresh external held-out datasets** before unsealing `zenodo_18197940`.

---

## 4. Recommended Remediation Roadmap (Before Phase 3 / bioRxiv)

Group fixes into **4 focused hardening sprints on `ne1-node0`** (ordered by impact):
- **Sprint A (Interop & Data Integrity — W5, W6, W7, W8):** Fix `writeFcs` `$PnR`/`$PnG`/`$PnDATATYPE`, Rust `.lmd` `$NEXTDATA` & `STEXT`, BD S8 PR-5 duplicate channels + `matrix-inverted-already` + Web Studio `raw.spectralModel`, FlowJo `biex` `W` formula + strict `resolveChannelIndex` + v9 `<Range>`, ISAC `flog` + `gates3.xml` + XSD `xs:ID` + `ndEllipsoid` PD checks.
- **Sprint B (Reproducibility, Cross-Surface Parity & Privacy — W2, W3, W4):** Wire `compensationMatrices`/`uncompensatedDataset`/`sampleGates` consistently across `verify`, CLI, MCP, and Web Studio; fix `verify` replay/fingerprint bypasses; close `summary_only` raw-event & PII leaks + `handoff.ts` SVG/JPEG DoS; fix `cohort_stats` `aggregateByDonor`, `analyze_study` arg forwarding, exact small-$n$ rank tests, and compositional closure warnings/CLR.
- **Sprint C (Algorithmic Fidelity — W1, W5-math, W9):** Fix WLS variance model + NNLS QR/convergence + multi-AF/control extraction; implement true PeacoQC (KDE + IsolationTree + MAD) or honest naming; implement true Traag et al. Leiden `RefinePartition`, unify TS/Rust FlowSOM (unweighted consensus/Ward preserving 0.3% rare pops) + codebook `stains` + NN-Descent tie-breaking; fix CytoNorm `colsToUse`/`limit` pinning/sparse goal frame; fix Cell Cycle EM/peak-pairing + Proliferation + weighted 4PL + LEGENDplex 2D clustering.
- **Sprint D (Phase 3 Fresh External Validation & Paper Freeze — W10):** Re-run full verification on fresh external studies (incl. Sony ID7000, Liver AF, FlowCAP IV, CyTOF `HDCytoData`, real CytoNorm bridge controls, 12 negative mutations, macOS vs Linux cross-OS), fix `datasets.json` licenses/SHAs, and ONLY THEN unseal `zenodo_18197940` once for final locked replication.
