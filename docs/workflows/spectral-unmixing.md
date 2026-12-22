# Full-Spectrum Unmixing (OLS / WLS / NNLS + AF)

**Full-spectrum flow cytometers** (such as the Cytek Aurora, Sony ID7000, and BD FACSymphony A5 SE) record every cell’s **entire emission spectrum** across dozens of detectors (e.g., 30–64 detectors across multiple lasers) instead of assigning one detector per fluorophore.

Because there are **more detectors than fluorophores**, you solve an overdetermined linear system (`y = M·x + ε`) to **unmix** each cell’s raw multi-detector spectrum `y` into fluorophore abundances `x` using reference spectral signatures `M` extracted from single-stain controls.

## Choosing an Unmixing Solver

FlowCyto implements three exact unmixing solvers so you can match standard instrument behavior or diagnose spectral fit quality:

| Solver | Full Name | How It Works | When to Use |
| :--- | :--- | :--- | :--- |
| **OLS** | Ordinary Least Squares | Minimizes squared error equally across all detectors. Allows small negative values around zero from normal photon noise. | **Default / fastest.** Standard baseline unmixing matching conventional display of negative populations. |
| **WLS** | Weighted Least Squares | Weights each detector by its estimated variance (brighter detectors carry more Poisson photon shot noise than dim ones). | **Best resolution on high-complexity panels** with closely overlapping fluorophores; reduces spread compared to unweighted OLS. |
| **NNLS** | Non-Negative Least Squares (Lawson-Hanson) | Solves least-squares under the physical constraint `x ≥ 0` (no negative fluorophore abundances). | **Physical abundance estimation & diagnostics.** Note that clamping negatives to `0` compresses negative distributions, so prefer OLS/WLS for standard negative-population MFI/display. |

## Autofluorescence Extraction (`+ AF`)

Cells naturally emit fluorescence (**autofluorescence**) even when unstained—especially macrophages, hepatocytes, tumor digests, stem cells, and cultured cell lines.

When you enable **Autofluorescence Extraction (`--autofluorescence` / AF toggle)**, FlowCyto extracts the unstained control’s spectrum as an explicit extra endmember column in `M`. During unmixing, cellular autofluorescence is separated into its own **Autofluorescence channel** instead of leaking into dim fluorescent markers, dramatically improving resolution of dim populations.

## Per-Event RMS Residuals (Fit Quality QC)

Every unmixed event also receives a **Root-Mean-Square (RMS) residual** measuring how closely `M·x̂` reconstructs the cell’s actual raw spectrum `y`.

- **Low RMS residual:** Your reference panel cleanly explains the cell’s spectrum.
- **High RMS residual:** Flags potential issues—such as an unmodeled second autofluorescence signature, tandem-dye degradation, or a mismatched single-stain control.

## CLI Example

```bash
flowcyto unmix aurora_sample.fcs \
  --controls ./spectral_refs \
  --method wls \
  --autofluorescence \
  --out aurora_unmixed.fcs
```

*(Supported `--method` values: `ols`, `wls`, `nnls`.)*
