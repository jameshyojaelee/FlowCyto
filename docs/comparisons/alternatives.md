# FlowCyto vs. Other Open-Source & Free Flow Cytometry Tools

Several strong local-first cytometry tools exist today, each built around a different workflow. Here is a factual, side-by-side comparison to help you pick the right tool for your lab.

::: info Licensing Note on Floreada.io
**Floreada.io** is completely free to use, but it is **not open source**—its legal notice explicitly states *"Floreada.io is free to use but is not open source and all rights are reserved."* **FlowCyto**, **FlowMate**, and **EasyFlowQ** are all open source under the **MIT License**.
:::

## Feature Matrix

| Dimension | **FlowCyto** | **OMIQ (Dotmatics)** | **FlowMate** | **EasyFlowQ** | **Floreada.io** |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **License & Cost** | **MIT Open Source ($0)** | Commercial SaaS (~$395–$2,000+/user/yr) | **MIT Open Source ($0)** | **MIT Open Source ($0)** | **Proprietary** ($0, closed source) |
| **Runs On** | **Desktop (Mac/Win/Linux) + Web + CLI + MCP** | Cloud browser (uploads `.fcs` to cloud) | Browser (or single offline HTML) | Desktop (Python / PySide6 / `pip`) | Browser only (Safari unsupported) |
| **Data Privacy** | **100% local, zero uploads** | Cloud-hosted (ISO 27001 / GxP options) | 100% local in browser | 100% local desktop | 100% local in browser |
| **Modalities** | **Conventional + Full-Spectrum (OLS/WLS/NNLS + AF) + CyTOF** | Conventional + Full-Spectrum + CyTOF | Conventional + Spectral (beta) | Conventional | Conventional |
| **High-Dim & Batch Norm** | **Cohort-concatenated UMAP/FlowSOM/Leiden (WebGL2 + Rust/Rayon 100k cells in 55 ms), persistent codebooks, CytoNorm batch alignment** | **30+ ML algorithms** (opt-SNE, UMAP, FlowSOM, PhenoGraph, PARC, CytoNorm, AdaptiGate) | — | — | Manual gating focus |
| **Downstream Stats** | **Welch, Paired t, Mann-Whitney, Wilcoxon, One-Way ANOVA (exact Tukey & Dunnett), Kruskal-Wallis + BH FDR** + Prism `.pzfx` | edgeR / SAM / diffcyt + Prism/CSV | **Prism-matched t-tests, ANOVA, Tukey/Dunnett & nested mixed models** | Summary stats → `.xlsx` | Summary stats → CSV |
| **AI & Automation** | **BYO AI subscription via 29-tool MCP (9 AI apps), local CLI chat, headless CLI, Visual Pipeline DAG, SHA-256 `verify`** | Cloud visual pipeline DAG (no local CLI / open MCP) | Browser GUI only (strong public FlowKit/Prism validation) | Desktop GUI only (*PLoS One* 2024) | Browser GUI only (no CLI/API) |
| **Interop & Formats** | **FCS 2.0–3.2, `.lmd`, `.xit`, `.acs`, FlowJo `.wsp`, Gating-ML 2.0**, `.pzfx`, FlowKit/AnnData, `flowCore`, SVG/PDF, Notion ELN | FCS, `.wsp`, Prism/CSV in cloud | FCS 2.0–3.1, FlowJo 10 `.wsp`, Gating-ML 2.0 | FCS, `.xlsx`, `.csv`/`.npy`/`.mat` | FCS 2.0–3.1, `.acs`, standalone FCS tools |

## When to Choose Each Tool

- **Choose FlowMate** (`flowmate-app.github.io`) if your primary workflow is **plate-based conventional assays** where you want to paint conditions onto a 96-well plate map, watch a plate heatmap update live, and run built-in Prism-validated ANOVA, Tukey/Dunnett, or nested mixed-model statistics directly in the browser.
- **Choose EasyFlowQ** (`ym3141.github.io/EasyFlowQ/`) if you want a **peer-reviewed (*PLoS One* 2024), lightweight Python/Qt desktop GUI** for teaching, quick exploratory gating, `.xlsx` sample renaming, and direct `.npy`/`.npz`/`.mat` raw event export for Python or MATLAB.
- **Choose Floreada.io** (`floreada.io`) if you want a **mature, point-and-click web workspace** with AutoSpill compensation and handy standalone browser utilities (FCS keyword editor, file merger, metadata stripper, CSV↔FCS), and closed-source licensing isn’t a concern.
- **Choose FlowCyto** if you want **one MIT-licensed, deterministic engine across Desktop, Web, CLI, and AI agents (MCP)**—handling **full-spectrum unmixing (OLS/WLS/NNLS + Autofluorescence)**, **CyTOF**, **PeacoQC & FMO/SSM diagnostics**, **UMAP/FlowSOM clustering**, **bring-your-own AI subscriptions (no API keys)**, **broad multi-vendor interop** (`.wsp`, `.xit`, `.lmd`, `.acs`, `.pzfx`, FlowKit/`flowCore`), and **SHA-256 `flowcyto verify` reproducibility audits**.
