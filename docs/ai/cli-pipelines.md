# Headless CLI & HPC Pipelines

Every operation in FlowCyto’s Desktop and Web Studio is exposed identically through the `flowcyto` CLI with `--json` output, deterministic exit codes, and optional `--sync` to live-update an open Desktop or local Web Studio window.

## Common Commands

```bash
# Inspect FCS headers, channels, modality, $SPILLOVER, and terminal ASCII density plot
flowcyto inspect PBMC_Healthy_Donor1.fcs --ascii --x FSC-A --y SSC-A
flowcyto inspect PBMC_Healthy_Donor1.fcs --json

# PeacoQC time-series QC (exit code 3 if below --min-good)
flowcyto qc *.fcs --min-good 0.85 --json

# Conventional compensation from single-stain controls
flowcyto compensate sample.fcs --controls ./comp_controls --out sample_comp.fcs

# Full-spectrum unmixing with Autofluorescence extraction (ols | wls | nnls)
flowcyto unmix aurora.fcs --controls ./spectral_refs --method wls --autofluorescence --out unmixed.fcs

# Propose gates + FMO leakage check
flowcyto gate sample_comp.fcs --propose --workspace study.flowcyto.json --sync
flowcyto gate sample_comp.fcs --fmo FMO_CCR7_BV605.fcs --workspace study.flowcyto.json --json

# End-to-end study analysis, cohort comparison (Welch t-test + BH FDR), and panel diagnostics
flowcyto analyze *.fcs --workspace study.flowcyto.json --sync --json
flowcyto compare *.fcs --workspace study.flowcyto.json --baseline Healthy --treatment Stimulated --json
flowcyto diagnose PBMC_Healthy_Donor1.fcs --controls ./comp_controls --json

# Batch gating templates & legacy FlowJo .wsp migration
flowcyto apply-template *.fcs --template pbmc-10color-standard --out ./batch_results
flowcyto migrate legacy.wsp --out study.flowcyto.json

# Export GraphPad Prism .pzfx directly from CLI
flowcyto stats *.fcs --workspace study.flowcyto.json --format prism > summary.pzfx

# Machine-readable JSON Schemas for any tool
flowcyto schema analyze_study
```

## Deterministic Exit Codes (CI / Nextflow / Snakemake)

| Exit Code | Meaning |
| :--- | :--- |
| `0` | Success / all checks passed |
| `3` | `flowcyto qc` failed `--min-good` threshold |
| `4` | `flowcyto verify` detected gating drift or roundtrip mismatch |

## Git Semantic Diff Driver

Track `.fcs` metadata and `.flowcyto.json` workspace changes cleanly in Git repositories:

```bash
flowcyto git-init .
```
