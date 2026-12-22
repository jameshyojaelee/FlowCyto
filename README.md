<div align="center">
  <img src="assets/flowcyto-icon.svg" alt="FlowCyto" width="96" height="96" />
  <h1>FlowCyto</h1>
  <p><strong>Open-source, local-first, AI-native flow, spectral, and mass cytometry workbench.</strong><br/>
  A modern MIT-licensed alternative to FlowJo, FCS Express, Cytobank, and OMIQ — built on one deterministic scientific engine across Desktop, Web, CLI, and MCP.</p>

  <p>
    <a href="https://jameshyojaelee.github.io/FlowCyto/download/"><img src="assets/btn-download.svg" alt="Download Desktop App" height="40" /></a>&nbsp;&nbsp;
    <a href="#cli--ai-agent-quickstart"><img src="assets/btn-cli.svg" alt="Install CLI & MCP" height="40" /></a>&nbsp;&nbsp;
    <a href="https://jameshyojaelee.github.io/FlowCyto/"><img src="assets/btn-web.svg" alt="Launch Web Studio" height="40" /></a>
  </p>

  <p>
    <sub>Direct download: <a href="https://github.com/jameshyojaelee/FlowCyto/releases/latest/download/FlowCyto-macOS.dmg"><strong>Mac (.dmg)</strong></a> · <a href="https://github.com/jameshyojaelee/FlowCyto/releases/latest/download/FlowCyto-Windows-Setup.exe"><strong>Windows (.exe)</strong></a> · <a href="https://jameshyojaelee.github.io/FlowCyto/download/#linux"><strong>Linux (.deb / .AppImage)</strong></a> · <a href="https://github.com/jameshyojaelee/FlowCyto/releases/latest">All releases</a> · <a href="https://jameshyojaelee.github.io/FlowCyto/docs/"><strong>Guidebook &amp; Docs</strong></a></sub>
  </p>

  <p>
    <img src="https://img.shields.io/badge/license-MIT-0284c7.svg" alt="MIT License" />
    <img src="https://img.shields.io/badge/FCS-2.0%20%7C%203.0%20%7C%203.1%20%7C%203.2-0d9488.svg" alt="FCS 2.0-3.2" />
    <img src="https://img.shields.io/badge/Interop-FlowJo%20.wsp%20%7C%20Gating--ML%202.0%20%7C%20ACS-0f766e.svg" alt="Interop" />
    <img src="https://img.shields.io/badge/MCP-STDIO%20%2B%20Streamable%20HTTP-d97706.svg" alt="MCP" />
  </p>
</div>

---

## Workflow & Reproducibility Walkthrough

<div align="center">
  <a href="https://openscienceinfra.com/flowcyto/demos">
    <img src="assets/flowcyto-launch-reel.webp" alt="FlowCyto Workflow Walkthrough — Interactive Multi-Gate Drag, Deterministic UMAP & FlowSOM, Light/Dark Graphite Studio, and AI Agent Hub & Panel Diagnostics" width="100%" />
  </a>
  <br/>
  <sub><strong>28 s Walkthrough</strong> — Interactive multi-gate drag → deterministic UMAP &amp; FlowSOM → Light &amp; Dark Graphite modes → AI Agent Hub &amp; panel diagnostics · <a href="https://openscienceinfra.com/flowcyto/demos"><strong>Watch in 1440p HD (with pause &amp; scrubber)</strong></a> · <a href="https://openscienceinfra.com/flowcyto"><strong>Website</strong></a> · Part of <a href="https://openscienceinfra.com"><strong>Open Science Infra</strong></a></sub>
</div>

<table>
  <tr>
    <td width="50%" align="center">
      <img src="assets/screenshot-light.png" alt="FlowCyto Light Mode" width="100%" /><br/>
      <sub><strong>Light Mode (Default)</strong> — Native scientific paper canvas, FlowJo-style pop-out windows, custom sample naming, vector SVG &amp; PDF 1.4 export</sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/screenshot-dark.png" alt="FlowCyto Dark Graphite" width="100%" /><br/>
      <sub><strong>Dark Graphite</strong> — Neutral high-contrast studio mode with live gating DAG, FMO &amp; PeacoQC ribbon</sub>
    </td>
  </tr>
</table>

---

## Local-First Privacy & Deterministic Gating

- **Unpublished `.fcs` files never leave your machine:** Desktop, Web Studio, CLI, and `flowcyto-mcp` execute 100% locally with zero telemetry and zero cloud uploads — built for regulated and pre-publication labs.
- **Zero bundled `.fcs` binaries in releases:** Drop your own `.fcs`/`.lmd`/`.acs`/`.wsp`/`.xit` files or test with any public cohort from [FlowRepository](https://flowrepository.org/). The optional UI demo sandboxes are synthesized in memory from ~24 KB of procedural TypeScript code (`flowcyto-mcp --no-fixtures` starts completely blank).
- **Customizable sample display names:** Cytometers that write numeric `$FIL` IDs (e.g. `99887766.fcs`) auto-resolve to readable disk filenames or FCS metadata (`TUBE NAME`, `SPECIMEN NAME`, `GROUPNAME`, `$SMNO`, `@SAMPLEID1`, `WELL ID`), with bulk keyword templates, prefix/suffix trimming, and inline sidebar/header rename.
- **Verifiable 0-event-drift gating across GUI, CLI, and MCP:** Run `flowcyto verify` (or MCP `verify_reproducibility`) on any `.fcs` + `.flowcyto.json` to audit raw `fileSha256`, `datasetSha256`, canonical `recipeSha256`, repeated independent runs, `.flowcyto.json` roundtrips, and Gating-ML 2.0 XML roundtrips.

---

## Validation & FlowJo Migration Checks

<div align="center">
  <img src="assets/validation-benchmark.png" alt="FlowCyto Reproducibility and Numerical Validation Benchmark: FlowJo .wsp and Gating-ML 2.0 0-event parity, Parks/Moore Logicle 1.02e-14 precision, and 91-96% spectral unmixing residual reduction with Autofluorescence extraction" width="100%" />
  <br/>
  <sub>Reproduce locally with <code>node scripts/run-validation-benchmark.mjs</code> (zero external files required) · <a href="https://jameshyojaelee.github.io/FlowCyto/docs/ai/reproducibility">Full Reproducibility &amp; FlowJo Migration Guide</a></sub>
</div>

| Validation Check | Measured Result | Scope |
| :--- | :--- | :--- |
| **FlowJo `.wsp` XML roundtrip** | **0-event max drift** (190 / 190 gates exact) | 10-sample PBMC cohort across all 6 gate primitives (`Polygon`, `Rectangle`, `Ellipse`, `Quadrant`, `Range`, `Boolean`) + spillover + transforms |
| **Gating-ML 2.0 & `.flowcyto.json` roundtrip** | **0-event max drift** (190 / 190 gates exact) | Verified alongside 5× independent repeats + canonical SHA-256 `recipeSha256` |
| **8×8 Automatic Spillover Recovery** | **Pearson `r = 0.9999995`, MAE `0.0032%`** | All 56 off-diagonal spillover pairs vs. ground truth from single-stain controls (max error `0.0178%`) |
| **Full-Spectrum unmixing (`+ AF` extraction)** | **−91% to −96% RMS residual** (11–26× lower) | 16-detector synthetic Cytek Aurora (50,000 events) across OLS, WLS, and Lawson-Hanson NNLS |
| **Parks/Moore Logicle precision** | **Max rel. error `1.51 × 10⁻¹⁴`** | 10,000 points spanning `-10³` to `+2.6×10⁵` (~7 orders below Float32 ADC floor) |
| **Large-file scaling (up to 500k events/file)** | **0.12–0.26 s at 500,000 events (0-event drift)** | Linear `O(n)` scaling across Conventional 19-Gate DAG (`188 ms`), Spectral `+ AF` (`124 ms`), PeacoQC (`142 ms`), and CyTOF (`264 ms`); **2.95M total events validated** |

**Recommended 5-check validation protocol for labs migrating from FlowJo:**
1. **Migrate & freeze inputs:** Convert an existing `.wsp` (`flowcyto migrate legacy.wsp --out study.flowcyto.json`) and record `fileSha256` + `recipeSha256` via `flowcyto verify *.fcs --workspace study.flowcyto.json --repeats 3 --json`.
2. **Event-count & `% Parent` parity:** Compare FlowCyto’s exported population table against FlowJo’s exported CSV on 3–5 representative samples (flagging any gate differing by `> 0.1%` or `> 2` events — most discrepancies come from width-basis / Logicle `W` defaults or `$TIMESTEP` Time gates).
3. **Compensation & transform check:** Confirm the applied `$SPILLOVER` / FlowJo matrix and negative-decade Logicle scaling match before comparing MFI / median fluorescence.
4. **FMO & QC boundary check:** Run `flowcyto qc *.fcs --min-good 0.85` and `flowcyto gate --fmo <fmo.fcs>` so fluidics bursts or spreading shifts don't hide behind raw speed gains.
5. **Cross-surface parity:** Re-run the exact same `.flowcyto.json` in Desktop GUI, CLI, and MCP (`flowcyto verify`) to confirm 0-event drift across every collaborator’s machine.

---

## Modalities & Lossless Interoperability

| Domain | Capabilities & Supported Standards |
| :--- | :--- |
| **Conventional Flow** | BD LSRFortessa, BD FACSymphony A5, Beckman CytoFLEX LX, Thermo Attune NxT, Miltenyi MACSQuant 16; exact Parks/Moore Logicle (`< 1e-12`), auto spillover from single-stain controls, Roederer SSM |
| **Full-Spectrum Flow** | Cytek Aurora (64-detector), Sony ID7000, BD FACSymphony A5 SE; reference extraction with explicit **Autofluorescence** endmember, **OLS**, **Weighted Least Squares (WLS)** &amp; **Lawson-Hanson NNLS** unmixing + per-event RMS residuals |
| **Mass Cytometry (CyTOF)** | Standard BioTools Helios; `Arcsinh(cofactor = 5)`, DNA `Ir191/Ir193` + `Event_length` + `Pt195` Cisplatin cleanup templates |
| **Specialized Assays** | 3-component EM DNA cell-cycle model (`%G0/G1`, `%S`, `%G2/M`, `G2/G1`), CFSE/CTV halving proliferation (`Division Index`, `Proliferation Index`, `% Divided`), LEGENDplex/CBA multiplex beads + 4PL interpolation API |
| **High-Dim, Batch Norm & Stats** | Cohort-concatenated stratified subsampling, **WebGL2 GPU scatter** (250k pts in 3.3 ms), **Split-by-Condition** faceted UMAPs, deterministic seeded **NN-Descent UMAP / Leiden**, **persistent FlowSOM codebooks** (`.flowcyto.json`, 0-event reload drift + **Rust/Rayon 100k-cell FlowSOM in 55 ms**), **CytoNorm-style multi-batch PCHIP alignment** (95–99% EMD reduction), **Visual Pipeline DAG**, editable **Sample Metadata Table**, and **Welch / Paired t / Mann-Whitney / Wilcoxon / One-Way ANOVA (exact Tukey & Dunnett) / Kruskal-Wallis + BH FDR** (matching R to `4×10⁻¹⁴`) |
| **Quality Control &amp; Gating** | PeacoQC/FlowAI time-series flow-rate, signal-drift &amp; margin QC; 6-type hierarchical DAG (`Polygon`, `Rectangle`, `Rotated Ellipse`, `Quadrant`, `Range`, `Boolean`); multi-gate plots + subset drill-down; AI Gating Proposer + FMO leakage validator (`<= 1%`); automated panel diagnostics |
| **File Formats, Notion &amp; Handoff** | **FCS 2.0 / 3.0 / 3.1 / 3.2** listmode (`HEADER`/`TEXT`/`DATA`, `F`/`D`/`I`/`A`, LE/BE, `$PnE`, `$NEXTDATA`), **.lmd**, **.acs**, **FlowJo `.wsp`**, **Gating-ML 2.0**, **GraphPad Prism `.pzfx`**, **Python `AnnData`/`FlowKit`**, **R `flowCore`**, Vector **SVG**, **PDF 1.4**, &amp; **512&times;512 PNG**, **Notion ELN** (Markdown, REST API + PNG upload, live `?embed=notion` for built-in demo datasets) |

## Desktop Apps & Live Web Studio

| Platform | 1-Click Download / Launch | First-Time Install Guide |
| :--- | :--- | :--- |
| **Mac** (Apple Silicon &amp; Intel) | [**FlowCyto-macOS.dmg**](https://github.com/jameshyojaelee/FlowCyto/releases/latest/download/FlowCyto-macOS.dmg) | Drag **FlowCyto** to **Applications**; on macOS Sequoia allow once in **System Settings → Privacy &amp; Security → Open Anyway** (or run `xattr -dr com.apple.quarantine /Applications/FlowCyto.app`) *(unsigned open-source app)* |
| **Windows** (10 / 11 64-bit) | [**FlowCyto-Windows-Setup.exe**](https://github.com/jameshyojaelee/FlowCyto/releases/latest/download/FlowCyto-Windows-Setup.exe) | Run the installer *(if Windows SmartScreen prompts, click **More info → Run anyway**)* · [Enterprise `.msi`](https://github.com/jameshyojaelee/FlowCyto/releases/latest/download/FlowCyto-Windows.msi) |
| **Linux** (x64 &amp; ARM64) | [**Ubuntu / Debian `.deb`**](https://github.com/jameshyojaelee/FlowCyto/releases/latest/download/FlowCyto-Linux-x64.deb) · [**`.AppImage`**](https://github.com/jameshyojaelee/FlowCyto/releases/latest/download/FlowCyto-Linux-x64.AppImage) | `sudo apt install ./FlowCyto-Linux-x64.deb` (for `.AppImage` on Ubuntu 24.04 install `libfuse2t64` or pass `--appimage-extract-and-run`) · [Fedora `.rpm`](https://github.com/jameshyojaelee/FlowCyto/releases/latest/download/FlowCyto-Linux-x64.rpm) · [ARM64 `.deb`](https://github.com/jameshyojaelee/FlowCyto/releases/latest/download/FlowCyto-Linux-arm64.deb) · [ARM64 `.rpm`](https://github.com/jameshyojaelee/FlowCyto/releases/latest/download/FlowCyto-Linux-arm64.rpm) *(NVIDIA DMA-BUF guard built in)* |
| **Browser** (Zero Install) | [**Open FlowCyto Web Studio**](https://jameshyojaelee.github.io/FlowCyto/) | Runs 100% locally inside Chrome, Safari, Edge, or Firefox — your `.fcs` files never leave your computer |

Not sure which file fits your computer? Open the **[guided Download Page](https://jameshyojaelee.github.io/FlowCyto/download/)** — it picks the right installer automatically. Verify any release download with `shasum -a 256 -c SHA256SUMS.txt`.

---

## CLI & AI Agent Quickstart

Every scientific operation lives once in `@flowcyto/cyto-core` and runs identically in the Desktop/Web Studio, headless CLI (`flowcyto`), and MCP server (`flowcyto-mcp`).

> **Setup (Node.js ≥ 20):** The CLI and MCP server (`@flowcyto/cli`, `@flowcyto/mcp-server`) are not yet published as an unscoped `npx flowcyto` npm package. Install from source in two commands (or use the Desktop app):
> ```bash
> git clone https://github.com/jameshyojaelee/FlowCyto.git && cd FlowCyto
> npm install && npm run build && npm link -w @flowcyto/cli -w @flowcyto/mcp-server
> ```
> You can also run without global linking via `./node_modules/.bin/flowcyto`.

```bash
# Inspect headers, channels, modality, embedded $SPILLOVER, and terminal density plot
flowcyto inspect PBMC_Healthy_Donor1.fcs --ascii --x FSC-A --y SSC-A
flowcyto inspect PBMC_Healthy_Donor1.fcs --json

# PeacoQC time-series QC (deterministic exit code 3 on failure for CI / Nextflow / Snakemake)
flowcyto qc *.fcs --min-good 0.85 --json

# Compensate conventional panels or unmix full-spectrum data with Autofluorescence extraction
flowcyto compensate sample.fcs --controls ./comp_controls --out sample_comp.fcs
flowcyto unmix aurora.fcs --controls ./spectral_refs --method nnls --autofluorescence --out unmixed.fcs

# AI gating proposal + FMO leakage audit + live sync to Desktop or local Web Studio (:47831)
flowcyto gate sample_comp.fcs --propose --workspace study.flowcyto.json --sync
flowcyto gate sample_comp.fcs --fmo FMO_CCR7_BV605.fcs --workspace study.flowcyto.json --json

# End-to-end study analysis (QC, comp, gating, FMO audit, cohort diff, diagnostics)
flowcyto analyze *.fcs --workspace study.flowcyto.json --sync --json
flowcyto compare *.fcs --workspace study.flowcyto.json --baseline Healthy --treatment Stimulated --json
flowcyto diagnose PBMC_Healthy_Donor1.fcs --controls ./comp_controls --json

# Export Markdown/JSON or publish report + 512x512 PNG plots directly to Notion ELN
flowcyto notion export *.fcs --workspace study.flowcyto.json --out report.md
export NOTION_TOKEN="ntn_..."   # read from environment; never commit tokens
flowcyto notion publish *.fcs --workspace study.flowcyto.json --parent-page <id> --plots

# Machine-readable JSON Schemas for AI agents
flowcyto schema analyze_study

# Headless batch templating, GraphPad Prism export, and FlowJo .wsp migration
flowcyto apply-template *.fcs --template pbmc-10color-standard --out ./batch_results
flowcyto stats *.fcs --workspace study.flowcyto.json --format prism > summary.pzfx
flowcyto migrate legacy.wsp --out study.flowcyto.json

# Deterministic gating reproducibility audit (SHA-256 input/recipe digests + 0-event drift across repeats, JSON & Gating-ML 2.0; exit code 4 on drift)
flowcyto verify *.fcs --workspace study.flowcyto.json --repeats 3 --json

# Git semantic diff driver for .fcs and .flowcyto.json
flowcyto git-init .
```

### Connect AI Agents (Claude Code/Desktop, Codex, Antigravity, ChatGPT, Cursor, Windsurf, Gemini CLI, VS Code)

```bash
# Non-destructively generate or update SKILL.md and AGENTS.md (creates .bak backups if files exist)
flowcyto init-agent .

# Non-destructively install FlowCyto MCP config across all 9 targets
# Writes absolute Node + resolved @flowcyto/mcp-server paths and --workspace-root (with .bak backups)
flowcyto install-agent --target all --workspace-root ~/CytometryStudies

# Run MCP server (29 tools w/ annotations, cohort_highdim, batch_normalize, cohort_stats & verify_reproducibility, 512x512 vision PNG plots, 7 resources, 5 prompts)
# Pass --no-fixtures to start with an empty session for regulated/local-only folders
flowcyto-mcp --workspace-root ~/CytometryStudies --no-fixtures
export FLOWCYTO_MCP_TOKEN="replace-with-a-random-secret"
flowcyto-mcp --http --port 47832 --token "$FLOWCYTO_MCP_TOKEN" --workspace-root ~/CytometryStudies --no-fixtures
```

When the **Desktop App** or **local Web Studio** (`npm run dev:web` at `http://localhost:5173`) is open, CLI (`--sync`) and MCP mutations stream live updates (`workspace:update`, `gate:propose`, `qc:highlight`, `plot:focus`, `sample:load`) over the origin-hardened localhost WebSocket bridge at `ws://127.0.0.1:47831`. *(Note: the hosted HTTPS GitHub Pages Web Studio cannot connect to `ws://127.0.0.1:47831` due to browser mixed-content security rules and localhost-only Origin allowlisting.)*

---

## Monorepo Architecture

```text
FlowCyto/
├── packages/
│   ├── cyto-data/        # Fluorophore spectra, instrument presets, marker ontologies, template packs, procedural in-memory sandboxes (0 bundled .fcs files)
│   ├── cyto-core/        # Zero-DOM pure-TS columnar Float32Array engine, codecs (inc. Notion ELN), deterministic verify engine, 21-tool Zod registry
│   ├── mcp-server/       # STDIO + Streamable HTTP (JSON POST/DELETE) MCP server (26 tools w/ annotations & 512x512 vision PNGs, 7 resources, 5 prompts) & :47831 WS bridge
│   └── cli/              # Full-parity headless `flowcyto` CLI (verify, analyze, compare, diagnose, notion, schema, 9-target install-agent)
├── apps/
│   ├── web/              # React 19 + Tailwind v4 Cytometry Studio (Web Workers, 2D Canvas, Dark/Light themes, REPL, Cmd+K)
│   └── desktop/          # Thin Tauri v2 native desktop shell (`org.flowcyto.desktop`, Rust vault, WS bridge, native file associations)
└── assets/               # Light-surface vector branding, README action buttons, Dark/Light screenshots & launch reel
```

## Development

```bash
npm install
npm run build        # Builds cyto-data, cyto-core, mcp-server, cli, and web
npm run typecheck    # Strict TypeScript checks across all 5 TS workspaces
npm test             # Full Vitest suite (unit, codec roundtrips, numerical accuracy, CLI & MCP E2E)
npm run test:rust    # Cargo unit & security tests for Tauri desktop vault and WS bridge
npm run dev:web      # Launch local FlowCyto Studio at http://localhost:5173
```

## Trademarks & Research Use Only (RUO)

- **Research Use Only (RUO):** FlowCyto is open-source scientific software intended strictly for **Research Use Only**. It is not a medical device and is not cleared, approved, or intended for clinical diagnosis, therapeutic decision-making, or patient care.
- **Trademarks & Non-Affiliation:** FlowJo®, BD LSRFortessa™, and BD FACSymphony™ are trademarks of Becton, Dickinson and Company; GraphPad Prism® is a trademark of GraphPad Software, LLC; Cytek® Aurora is a trademark of Cytek Biosciences, Inc.; Sony ID7000™ is a trademark of Sony Biotechnology Inc.; CyTOF® and Helios™ are trademarks of Standard BioTools Inc.; LEGENDplex™ is a trademark of BioLegend, Inc.; FCS Express™ and OMIQ™ are trademarks of De Novo Software / Dotmatics; Cytobank® and CytoFLEX™ are trademarks of Beckman Coulter, Inc.; Notion® is a trademark of Notion Labs, Inc. All other product and company names are trademarks of their respective owners. FlowCyto is an independent MIT-licensed project and is not affiliated with, sponsored by, or endorsed by any of these organizations.

## License

MIT — see [LICENSE](LICENSE).
