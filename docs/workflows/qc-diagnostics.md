# PeacoQC & Panel Diagnostics

Bad acquisition segments—clogged fluidics, air bubbles, unstable laser power, or margin-clipped detectors—silently corrupt downstream gating and clustering if left unchecked. FlowCyto runs time-series QC and panel health checks automatically.

<figure class="fc-doc-media">
  <img class="is-motion" :src="$withBase('/media/demo-peacoqc-umap-flowsom.webp')" alt="PeacoQC time-series anomaly ribbon paired with UMAP and FlowSOM clustering" width="1440" height="810" />
  <img class="is-still" :src="$withBase('/media/demo-peacoqc-umap-flowsom-still.webp')" alt="PeacoQC time-series QC and UMAP/FlowSOM overview (reduced-motion still)" width="1440" height="810" />
  <figcaption>PeacoQC highlights fluidics bursts and signal drift before UMAP/FlowSOM embedding (static still shown under reduced motion). Sweep MAD cutoffs and <code>--min-good</code> exit-code thresholds live in the <a :href="$withBase('/#guardrail-lab')">Interactive Guardrail Lab</a>.</figcaption>
</figure>

## Time-Series Quality Control (PeacoQC / FlowAI Style)

FlowCyto segments acquisition over the `Time` channel into bins and checks for:
- **Flow-rate anomalies** (clogs, pressure spikes, dropouts)
- **Signal-drift anomalies** (fluorescence or mass-signal shifts over time)
- **Margin events** (saturated values piled up at ADC minimum/maximum boundaries)

In the Studio, the **QC ribbon** highlights flagged time intervals, and toggling **Exclude QC** cleanly masks bad events from downstream gate counts and statistics without deleting raw data.

### Headless CLI (CI / Pipeline Gatekeeper)

`flowcyto qc` returns **exit code `3`** whenever a sample falls below `--min-good`, making it easy to enforce automated QC gates in Nextflow, Snakemake, or CI pipelines:

```bash
flowcyto qc *.fcs --min-good 0.85 --json
```

## Automated Panel Diagnostics

Run **Panel Diagnostics** in the Studio (or `flowcyto diagnose` in the CLI / `diagnose_panel` via MCP) to get a structured health score (`pass` / `warn` / `fail`) with actionable recommendations covering:

- **Margin clipping:** Flags channels with excessive low- or high-edge saturation.
- **Spillover & Roederer SSM hotspots:** Identifies fluorophore pairs causing excessive spreading error.
- **Transform suitability:** Checks for channels that need Logicle/Arcsinh tuning.
- **Control completeness & QC health:** Verifies unstained, single-stain, and FMO controls.

```bash
flowcyto diagnose PBMC_Healthy_Donor1.fcs --controls ./comp_controls --json
```
