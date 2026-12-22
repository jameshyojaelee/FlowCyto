# High-Dimensional Analysis (PCA, UMAP, FlowSOM)

High-parameter panels (15–50+ markers on spectral flow or CyTOF) quickly outgrow manual 2D biaxial gating alone. FlowCyto includes a **pure-TypeScript, deterministic high-dimensional engine** that runs locally in Web Workers and CLI/MCP without requiring Python or R setup.

## Included Algorithms

- **Deterministic Seeded Stratified Subsampling:** Samples evenly across cohorts/conditions with a fixed PRNG seed so re-runs produce identical embeddings.
- **Exact Jacobi PCA:** Principal Component Analysis for fast linear variance inspection and initialization.
- **Pure-TS Deterministic UMAP:** Nonlinear 2D manifold projection colored by marker expression or cluster ID.
- **FlowSOM:** Self-Organizing Map (SOM) grid + metaclustering for fast, interpretable immune-subset discovery.
- **kNN Modularity Clustering:** Louvain/Leiden-style graph clustering directly in transformed marker space.
- **Cluster × Marker Expression Heatmaps:** Inspect median marker intensity across every discovered cluster to annotate cell types quickly.

## Promoting Clusters to Gates

In the Studio’s **High-Dim** tab, you can promote discovered clusters into gates for inspection and summary statistics.

::: warning Session-Local Cluster Gates
Because cluster gates map sampled event IDs to a derived channel, save your statistics or export your gated CSV/AnnData before closing the session—a standalone `.flowcyto.json` workspace file without derived event assignments cannot reconstruct session-local cluster IDs on its own. For permanent, reproducible downstream pipelines, export to **Python `AnnData` / `FlowKit`** or **R `flowCore`**.
:::
