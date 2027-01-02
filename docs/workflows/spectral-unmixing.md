# Full-Spectrum Unmixing (OLS / WLS / NNLS + AF)

**Full-spectrum flow cytometers** (such as the Cytek Aurora, Sony ID7000, BD FACSymphony A5 SE, and BD FACSDiscover S8) record every cell’s **entire emission spectrum** across dozens of detectors (e.g., 30–78 detectors across multiple lasers) instead of assigning one detector per fluorophore.

<figure class="fc-doc-media">
  <img class="is-motion" :src="$withBase('/media/demo-spectral-unmixing-af.webp')" alt="Full-spectrum unmixing comparing OLS, WLS, and NNLS with autofluorescence extraction" width="1440" height="810" />
  <img class="is-still" :src="$withBase('/media/demo-spectral-unmixing-af-still.webp')" alt="Full-spectrum unmixing with autofluorescence extraction (reduced-motion still)" width="1440" height="810" />
  <figcaption>Adding an unstained autofluorescence endmember isolates intrinsic background and collapses per-event RMS residuals (static still shown under reduced motion). Toggle OLS/WLS/NNLS and AF live in the <a :href="$withBase('/#how-it-works')">Interactive Spectral Lab</a> or test downstream gating impact in the <a :href="$withBase('/#guardrail-lab')">Guardrail Lab</a>.</figcaption>
</figure>

Because there are **more detectors than fluorophores**, you solve an overdetermined linear system (`y = M·x + ε`) to **unmix** each cell’s raw multi-detector spectrum `y` into fluorophore abundances `x` using reference spectral signatures `M` extracted from single-stain controls.

## Choosing an Unmixing Solver

FlowCyto implements three exact unmixing solvers so you can match standard instrument behavior or diagnose spectral fit quality:

| Solver | Full Name | How It Works | When to Use |
| :--- | :--- | :--- | :--- |
| **OLS** | Ordinary Least Squares | Minimizes squared error equally across all detectors. Allows small negative values around zero from normal photon noise. | **Default / fastest.** Standard baseline unmixing matching conventional display of negative populations (`~39,206 ev/s` on real 64-detector × 42-endmember 5L Aurora data; `75.6 s` for 2.97M events, vs `~4.0M ev/s` on 16-detector synthetic benchmarks). |
| **WLS** | Weighted Least Squares | Weights each detector by its estimated variance (Poisson photon shot noise + electronic baseline floor). | **Diagnostic / variance-weighted comparison** on panels where detector noise scales strongly with intensity. Because WLS solves a per-event weighted least-squares system (`O(D·F²)` per event), single-threaded JS throughput on real 64×42 Aurora data is `~2,331 ev/s` (~17× slower than OLS); validate against OLS on your instrument before adopting as default. |
| **NNLS** | Non-Negative Least Squares (Lawson-Hanson) | Solves least-squares under the physical constraint `x ≥ 0` (no negative fluorophore abundances). | **Physical abundance estimation & diagnostics** (`~2,192 ev/s` on real 64×42 Aurora data). Clamping negatives to `0` distorts negative-population spread and MFI, so prefer OLS for standard negative-population gating/display. |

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
  --method ols \
  --autofluorescence \
  --out aurora_unmixed.fcs
```

*(Supported `--method` values: `ols`, `wls`, `nnls`.)*
