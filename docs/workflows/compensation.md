# Compensation & Roederer SSM

In conventional fluorescence flow cytometry (e.g., BD LSRFortessa, BD FACSymphony A5, Beckman CytoFLEX LX, Thermo Attune NxT, Miltenyi MACSQuant 16), emission spectra overlap into neighboring detectors. Compensation solves a square linear system to subtract spillover from each channel.

## Automatic Spillover Calculation

FlowCyto can:
- Read and apply the embedded `$SPILLOVER` / `$COMP` matrix stored in `.fcs` headers or imported FlowJo `.wsp` / CytExpert `.xit` files.
- **Compute a fresh spillover matrix** from single-stain compensation controls (beads or cells) using robust Logicle-space bimodal positive/negative separation that resists bright aggregate outliers and saturated margin spikes.
- Edit matrices manually in the **Compensation Editor** with live plot previews.

### Headless CLI

```bash
flowcyto compensate sample.fcs \
  --controls ./comp_controls \
  --out sample_comp.fcs
```

## Roederer Spillover Spreading Matrix (SSM)

Even after perfect compensation, photon counting noise (Poisson shot noise) from a bright fluorophore **increases the spread** of dim/negative populations in secondary detectors.

FlowCyto computes the **Roederer Spillover Spreading Matrix (SSM)** directly from your single-stain controls so you can quantify spreading error before locking in a panel:

- **High SSM values** identify detector pairs where a bright primary marker will reduce resolution on a secondary marker.
- **Panel Diagnostics** automatically highlights top SSM hotspots alongside margin clipping and spillover warnings.

::: info Conventional Compensation vs. Full-Spectrum Unmixing
- **Conventional flow** has roughly **1 detector per fluorophore** (square matrix) → use **Compensation**.
- **Full-spectrum flow** (e.g., Cytek Aurora, Sony ID7000) has **many more detectors than fluorophores** (rectangular overdetermined matrix) → use **[Full-Spectrum Unmixing](/workflows/spectral-unmixing)**.
:::
