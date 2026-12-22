# FlowCyto vs. Other Open-Source & Free Flow Cytometry Tools

Several strong local-first cytometry tools exist today, each built around a different workflow. Here is a factual, side-by-side comparison to help you pick the right tool for your lab.

::: info Licensing Note on Floreada.io
**Floreada.io** is completely free to use, but it is **not open source**—its legal notice explicitly states *"Floreada.io is free to use but is not open source and all rights are reserved."* **FlowCyto**, **FlowMate**, and **EasyFlowQ** are all open source under the **MIT License**.
:::

## Feature Matrix

| Dimension | **FlowCyto** | **FlowMate** | **EasyFlowQ** | **Floreada.io** |
| :--- | :--- | :--- | :--- | :--- |
| **License** | **MIT (Open Source)** | **MIT (Open Source)** | **MIT (Open Source)** | **Proprietary** (free to use, closed source) |
| **Runs On** | **Desktop (Mac/Win/Linux) + Web + CLI + MCP** | Browser (or single offline HTML) | Desktop (Python / PySide6 / `pip`) | Browser only (Chromium/Firefox; Safari unsupported) |
| **Data Privacy** | 100% local, zero uploads | 100% local in browser | 100% local desktop | 100% local in browser |
| **Modalities** | **Conventional + Full-Spectrum (OLS/WLS/NNLS + AF) + CyTOF** | Conventional + Spectral (beta) | Conventional | Conventional |
| **QC & Panel Health** | **PeacoQC time-series QC, Roederer SSM, FMO leakage audit, panel diagnostics** | Manual well exclusion | Basic plots | AutoSpill comp (no AutoSpread) |
| **High-Dim & Assays** | **PCA, UMAP, FlowSOM, kNN clustering**, Cell Cycle, CFSE, LEGENDplex/4PL | — | — | Cell Cycle (manual gating focus) |
| **Downstream Stats** | Cohort Welch t-tests w/ BH FDR + **GraphPad Prism `.pzfx` export** | **Built-in Prism-matched t-tests, ANOVA, Tukey/Dunnett & nested mixed models** | Summary stats → `.xlsx` | Summary stats → CSV |
| **AI & Automation** | **BYO AI subscription via 26-tool MCP (9 AI apps), local CLI chat, headless CLI, SHA-256 `verify`** | Browser GUI only (strong public **FlowKit / Prism / `nlme` validation report**) | Desktop GUI only (peer-reviewed *PLoS One* 2024) | Browser GUI only (drag-and-drop pipelines; no CLI/API) |
| **Interop & Formats** | **FCS 2.0–3.2, `.lmd`, `.xit`, `.acs`, FlowJo `.wsp`, Gating-ML 2.0**, `.pzfx`, FlowKit/AnnData, `flowCore`, SVG/PDF, Notion ELN | FCS 2.0–3.1, **FlowJo 10 `.wsp` (w/ count check)**, Gating-ML 2.0, CSV/SVG/PNG/HTML | FCS (FlowCal), `.xlsx` batch rename, **`.csv`/`.npy`/`.npz`/`.mat`** raw export | FCS 2.0–3.1, `.acs`, CSV + **standalone FCS Editor / Merger / Stripper / CSV↔FCS** |

## When to Choose Each Tool

- **Choose FlowMate** (`flowmate-app.github.io`) if your primary workflow is **plate-based conventional assays** where you want to paint conditions onto a 96-well plate map, watch a plate heatmap update live, and run built-in Prism-validated ANOVA, Tukey/Dunnett, or nested mixed-model statistics directly in the browser.
- **Choose EasyFlowQ** (`ym3141.github.io/EasyFlowQ/`) if you want a **peer-reviewed (*PLoS One* 2024), lightweight Python/Qt desktop GUI** for teaching, quick exploratory gating, `.xlsx` sample renaming, and direct `.npy`/`.npz`/`.mat` raw event export for Python or MATLAB.
- **Choose Floreada.io** (`floreada.io`) if you want a **mature, point-and-click web workspace** with AutoSpill compensation and handy standalone browser utilities (FCS keyword editor, file merger, metadata stripper, CSV↔FCS), and closed-source licensing isn’t a concern.
- **Choose FlowCyto** if you want **one MIT-licensed, deterministic engine across Desktop, Web, CLI, and AI agents (MCP)**—handling **full-spectrum unmixing (OLS/WLS/NNLS + Autofluorescence)**, **CyTOF**, **PeacoQC & FMO/SSM diagnostics**, **UMAP/FlowSOM clustering**, **bring-your-own AI subscriptions (no API keys)**, **broad multi-vendor interop** (`.wsp`, `.xit`, `.lmd`, `.acs`, `.pzfx`, FlowKit/`flowCore`), and **SHA-256 `flowcyto verify` reproducibility audits**.
