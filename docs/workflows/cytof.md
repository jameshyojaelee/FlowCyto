# Mass Cytometry (CyTOF)

FlowCyto natively detects and supports **Mass Cytometry (CyTOF)** listmode data (such as Standard BioTools Helios) alongside conventional and full-spectrum fluorescence flow.

## Automatic CyTOF Defaults

When FlowCyto detects metal-isotope channels (e.g., `Ir191`, `Ir193`, `Pt195`, `Event_length`, lanthanide tags):

- **Transform:** Automatically applies **`Arcsinh(cofactor = 5)`** rather than fluorescence Logicle, matching standard CyTOF analysis conventions.
- **No fluorescence compensation required:** Avoids applying fluorescence spillover assumptions to mass channels.
- **Cleanup templates:** Built-in cleanup workflows for standard CyTOF QC channels:
  - **DNA intercalator (`Ir191` / `Ir193`)** vs. **`Event_length`** to remove debris, calibration beads, and doublets.
  - **Viability (`Pt195` Cisplatin)** to exclude dead cells.

## Downstream High-Dimensional Analysis

Once cleaned, CyTOF datasets flow directly into FlowCyto’s deterministic **[High-Dim Explorer](/workflows/high-dim)** (stratified subsampling, PCA, UMAP, FlowSOM, and kNN modularity clustering with cluster × marker heatmaps) and can be exported straight to **Python `AnnData`/`FlowKit`** or **R `flowCore`** for further single-cell analysis.
