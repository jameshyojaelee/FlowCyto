# Reproducibility Verification (`flowcyto verify`)

A chronic pain point in flow cytometry is silent drift between interactive GUI gating and scripted pipelines—different transform constants, rounding differences, or undocumented edits between runs.

Because FlowCyto’s **Desktop App**, **Web Studio**, **CLI**, and **MCP Server** all execute the exact same `@flowcyto/cyto-core` engine, you can cryptographically audit **0-event-drift reproducibility** on any study.

<figure class="fc-doc-media">
  <img class="is-motion" :src="$withBase('/media/demo-wsp-migration-verify.webp')" alt="Migrating a FlowJo .wsp workspace and verifying SHA-256 zero-event drift" width="1440" height="810" />
  <img class="is-still" :src="$withBase('/media/demo-wsp-migration-verify-still.webp')" alt="FlowJo .wsp migration and verification audit (reduced-motion still)" width="1440" height="810" />
  <figcaption>Converting a legacy FlowJo <code>.wsp</code> workspace and locking SHA-256 fingerprints with <code>flowcyto verify</code> (static still shown under reduced motion). Explore the full audited scorecard in the <a :href="$withBase('/#validation')">Interactive Validation Explorer</a>.</figcaption>
</figure>

## Running a Verification Audit

```bash
flowcyto verify *.fcs --workspace study.flowcyto.json --repeats 3 --json
```

Or ask your connected AI assistant to call the MCP tool `verify_reproducibility`.

## What `flowcyto verify` Audits

1. **Input integrity (`fileSha256` & `datasetSha256`):** Cryptographic SHA-256 hashes of the raw `.fcs` file bytes and parsed event dataset.
2. **Canonical recipe hash (`recipeSha256`):** Deterministic SHA-256 hash of the workspace transforms, compensation/unmixing parameters, and gating DAG.
3. **Repeated independent runs (`--repeats N`):** Re-evaluates the entire gating DAG from scratch across multiple independent runs and verifies **0-event drift**.
4. **`.flowcyto.json` roundtrip:** Serializes and re-parses the workspace JSON and confirms identical event counts across every gate.
5. **Gating-ML 2.0 XML roundtrip:** Exports the gating tree to ISAC Gating-ML 2.0 XML, re-imports it, and verifies gate-count parity.

If any drift or mismatch occurs, `flowcyto verify` exits with **code `4`** so automated CI or manuscript-reproducibility checks fail loudly instead of silently.

## Benchmark Results

<figure class="fc-doc-media">
  <img :src="$withBase('/media/validation-benchmark.png')" alt="FlowCyto Reproducibility & Numerical Validation Benchmark" />
  <figcaption>Numerical validation benchmark suite. <strong>Note:</strong> this static PNG predates the current HEAD WLS baseline refresh (on HEAD, WLS without AF is <code>362</code> rather than <code>1,025</code>, yielding <strong>−91% to −92%</strong> RMS reduction across OLS, WLS, and NNLS; OLS drops from <code>317.4</code> to <code>28.5</code>).</figcaption>
</figure>

Reproduce these measurements locally with `node scripts/run-validation-benchmark.mjs` (zero external files required), and inspect the full Phase 2 post-fix audit in `paper/data/phase2_post_fix.json`:

| Validation Check | Measured Result | Scope |
| :--- | :--- | :--- |
| **FCS 3.2 mixed-datatype parity** | **440 / 440 channels exact** (`0.0` max abs error) | 418 float + 22 integer per-channel `$PnDATATYPE` dispatch in both TypeScript and Rust (`phase2_post_fix.json`) |
| **ISAC Gating-ML 2.0 conformance** | **80 / 80 masks exact** (F1 `1.0`, `4 / 4` XSD exports) | Errata-corrected ISAC suite + strict rejection of orphan gate references (`phase2_post_fix.json`) |
| **FlowJo `.wsp` parity vs FlowKit & CytoML** | **8-color ICS: median F1 `1.0`** (42 gates, max Δ `0.030 pp`); **CytoTrol v9: median F1 `0.996405`** (46 gates, max Δ `0.562 pp`) | Cross-engine `.wsp` evaluation + CLI/MCP reproducibility & corrupted/swapped byte rejection (`phase2_post_fix.json`) |
| **FlowJo `.wsp` & `.flowcyto.json` roundtrip** | **0-event max drift** (190 / 190 gates exact) | 10-sample PBMC cohort across all 6 gate primitives (`Polygon`, `Rectangle`, `Ellipse`, `Quadrant`, `Range`, `Boolean`) + spillover + transforms |
| **8×8 Automatic Spillover Recovery** | **Pearson `r = 0.9999995`, MAE `0.0032%`** | All 56 off-diagonal spillover pairs vs. ground truth from single-stain controls (max error `0.0178%`) |
| **Full-Spectrum unmixing (`+ AF`) — Synthetic 16-detector** | **−91% to −92% RMS residual** (OLS `317.4 → 28.5`; WLS without AF `362`) | Current HEAD on synthetic 16-detector Cytek Aurora fixture (50,000 events) across OLS, WLS, and Lawson-Hanson NNLS *(note: `validation-benchmark.png` predates this WLS baseline refresh)* |
| **BD FACSDiscover S8 (`7×78`) spectral parsing** | **`7×78` `SpectralUnmixingModel`**, condition numbers `4.681` & `5.7426` | Real `.wsp` and `.fcs` rectangular spectral matrices parsed without 7×7 truncation; 10k Aurora OLS mean RMS `652.8` (`phase2_post_fix.json`) |
| **Parks/Moore Logicle precision** | **Max rel. error `1.51 × 10⁻¹⁴`** | 10,000 points spanning `-10³` to `+2.6×10⁵` (~7 orders below Float32 ADC floor) |
| **Synthetic scaling (16-detector / 500k events)** | **0.12–0.26 s at 500,000 events (0-event drift)** | Synthetic fixtures (`~4.0M ev/s` on 16-detector Spectral `+ AF` in `124 ms`; 19-Gate DAG `188 ms`; PeacoQC `142 ms`; CyTOF `264 ms`); **2.95M total synthetic events** |
| **Real 5L Aurora scaling (64 detectors × 42 endmembers)** | **OLS `+ AF`: `39,206 ev/s` (`75.6 s` for 2.97M events); WLS: `2,331 ev/s`; NNLS: `2,192 ev/s`** | Real 5-laser Cytek Aurora `Tube_005.fcs` (`2,965,560` events, 64×42 matrix, single-threaded JS; `~2.6 × 10⁻⁸` relative Frobenius parity vs 64-bit SciPy). Real 64×42 spectral matrices scale as `O(D·F²)` and are ~100× heavier per event than the 16-detector synthetic benchmark above. |

## Recommended 5-Check Protocol for Labs Moving from FlowJo

Before trusting speed gains on a new study, we recommend running this 5-step validation on 3–5 representative `.fcs` files from an existing FlowJo `.wsp`:

1. **Migrate & fingerprint:** Run `flowcyto migrate legacy.wsp --out study.flowcyto.json` followed by `flowcyto verify *.fcs --workspace study.flowcyto.json --repeats 3 --json` to lock `fileSha256`, `datasetSha256`, and `recipeSha256`.
2. **Population count & `% Parent` parity:** Compare FlowCyto’s exported stats CSV against FlowJo’s exported table across every gate in the hierarchy. Investigate any population differing by `> 0.1%` or `> 2` events (typically caused by Logicle width-basis `W`, `Comp-` channel prefixes, or `$TIMESTEP` Time gates).
3. **Compensation & MFI parity:** Verify the exact spillover matrix applied and compare Median / Geometric Mean fluorescence on key positive and negative subsets.
4. **QC & FMO boundary audit:** Run `flowcyto qc *.fcs --min-good 0.85` and `flowcyto gate sample.fcs --fmo <fmo.fcs> --workspace study.flowcyto.json` to ensure fluidics artifacts or spillover spread aren't masked.
5. **Cross-machine / cross-surface check:** Share the `.flowcyto.json` + `.fcs` pair with a colleague and re-run `flowcyto verify` across Desktop GUI, CLI, and MCP to confirm **0-event drift**.
