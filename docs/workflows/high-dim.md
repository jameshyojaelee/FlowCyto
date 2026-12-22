# High-Dimensional Analysis (Cohort UMAP, FlowSOM, CytoNorm & DA/DS)

High-parameter panels (15–50+ markers on spectral flow or CyTOF) quickly outgrow manual 2D biaxial gating alone. FlowCyto includes a **deterministic, local-first high-dimensional engine** across WebGL2 Studio, Rust/Rayon Desktop acceleration, CLI, and MCP — no cloud uploads or Python/R setup required.

## Core Capabilities

- **Single-Sample & Concatenated Cohort Mode:** Equal or proportional seeded subsampling across all biological samples in your study, retaining exact per-event sample, condition, donor, and batch provenance.
- **Deterministic Seeded NN-Descent kNN & UMAP:** Fast seeded approximate kNN (**99.9% recall at 10k PBMC**, ~7× faster than exact brute-force) powering deterministic **UMAP** and **Leiden** clustering, plus exact Jacobi **PCA**.
- **WebGL2 GPU Scatter + Split-by-Condition Facets:** Renders **250,000 points in ~3.3 ms** (with automatic Canvas2D fallback), supporting coloring by Cluster, Condition, Sample, or Marker Expression and side-by-side **Split-by-Condition** faceted UMAP maps.
- **Persistent FlowSOM Codebooks (0-Event Reload Drift):** Save trained FlowSOM codebooks (grid weights, z-score stats, metacluster map, transforms, and seed) directly inside `.flowcyto.json` and project any reloaded or new sample onto them with **0-event drift**. On Desktop, the Rust + Rayon accelerator (`accel_flowsom`) clusters **100,000 events × 12 markers in ~55 ms** bit-identically across thread counts.
- **CytoNorm Multi-Batch Quantile-Spline Alignment:** Fit per-cluster monotone Fritsch-Carlson PCHIP splines across anchor/bridge controls to align multi-batch shifts (**95–99% Wasserstein-1D EMD reduction** on held-out benchmarks), with automatic `clusterAbundanceCv` diagnostics flagging over-clustering.
- **Cluster Differential Abundance (DA) & Differential State (DS):** Automatic per-cluster `% of sample` and median marker comparisons across conditions with Welch/paired t-tests and Benjamini-Hochberg FDR `q`-values, plus offline marker-ontology cluster label suggestions.

## CLI & MCP Usage

```bash
# Multi-sample concatenated cohort UMAP + FlowSOM with persisted codebook
flowcyto cohort-dimred *.fcs --workspace study.flowcyto.json --events-per-sample 2000 --method umap --cluster flowsom --save-codebook study.flowcyto.json --json

# CytoNorm multi-batch quantile-spline alignment from anchor controls
flowcyto batch-norm *.fcs --anchors batch1=Anchor_B1.fcs,batch2=Anchor_B2.fcs --clusters 5 --out-dir ./normalized --json
```
