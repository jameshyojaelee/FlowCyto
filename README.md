<div align="center">
  <img src="assets/flowcyto-icon.svg" alt="FlowCyto" width="96" height="96" />
  <h1>FlowCyto</h1>
  <p><strong>Open-source software for flow, spectral, and mass cytometry.</strong><br/>
  Open FCS files or an existing FlowJo workspace, then compensate, gate, and compare samples on your own computer.</p>

  <p>
    <a href="https://jameshyojaelee.github.io/FlowCyto/download/"><img src="assets/btn-download.svg" alt="Download Desktop App" height="40" /></a>&nbsp;&nbsp;
    <a href="#cli-and-ai-agents"><img src="assets/btn-cli.svg" alt="Install CLI &amp; MCP" height="40" /></a>&nbsp;&nbsp;
    <a href="https://jameshyojaelee.github.io/FlowCyto/"><img src="assets/btn-web.svg" alt="Launch Web Studio" height="40" /></a>
  </p>

  <p>
    <img src="https://img.shields.io/badge/license-MIT-0284c7.svg" alt="MIT License" />
    <img src="https://img.shields.io/badge/FCS-2.0%20%7C%203.0%20%7C%203.1%20%7C%203.2-0d9488.svg" alt="FCS 2.0-3.2" />
    <img src="https://img.shields.io/badge/Interop-FlowJo%20.wsp%20%7C%20Gating--ML%202.0%20%7C%20ACS-0f766e.svg" alt="Works with FlowJo .wsp, Gating-ML 2.0, and ACS" />
  </p>

  <a href="https://openscienceinfra.com/flowcyto/demos">
    <img src="assets/flowcyto-launch-reel.webp" alt="FlowCyto walkthrough: dragging gates across plots, UMAP and FlowSOM, light and dark modes, and panel diagnostics" width="100%" />
  </a>
  <br/>
  <sub>28 s walkthrough · <a href="https://openscienceinfra.com/flowcyto/demos">Watch in 1440p</a> · <a href="https://jameshyojaelee.github.io/FlowCyto/docs/">Documentation</a> · <a href="https://openscienceinfra.com/flowcyto">Website</a></sub>
</div>

## Install

| Platform | Download | First launch |
| :--- | :--- | :--- |
| macOS (Apple Silicon and Intel) | [FlowCyto-macOS.dmg](https://github.com/jameshyojaelee/FlowCyto/releases/latest/download/FlowCyto-macOS.dmg) | The app is unsigned. Allow it once in System Settings → Privacy & Security → Open Anyway, or run `xattr -dr com.apple.quarantine /Applications/FlowCyto.app` |
| Windows 10/11 (64-bit) | [FlowCyto-Windows-Setup.exe](https://github.com/jameshyojaelee/FlowCyto/releases/latest/download/FlowCyto-Windows-Setup.exe) or [.msi](https://github.com/jameshyojaelee/FlowCyto/releases/latest/download/FlowCyto-Windows.msi) | If SmartScreen appears, click More info → Run anyway |
| Linux (x64) | [.deb](https://github.com/jameshyojaelee/FlowCyto/releases/latest/download/FlowCyto-Linux-x64.deb) or [.AppImage](https://github.com/jameshyojaelee/FlowCyto/releases/latest/download/FlowCyto-Linux-x64.AppImage) | `sudo apt install ./FlowCyto-Linux-x64.deb` |
| Browser | [Open Web Studio](https://jameshyojaelee.github.io/FlowCyto/) | Works in Chrome, Safari, Edge, and Firefox. Files stay on your computer |

The [download page](https://jameshyojaelee.github.io/FlowCyto/download/) picks the right installer for you and has the `.rpm` and ARM64 Linux builds.

## What it does

- Reads FCS 2.0 to 3.2, `.lmd`, `.acs`, FlowJo `.wsp`, and Gating-ML 2.0.
- Calculates spillover from single-stain controls. Full-spectrum data can be unmixed with OLS, WLS, or NNLS, with autofluorescence as its own component.
- Draws polygon, rectangle, ellipse, quadrant, range, and Boolean gates in a hierarchy. You can check gates against FMO controls and flag unstable acquisition with PeacoQC-style QC.
- Runs UMAP, Leiden, and FlowSOM with fixed seeds, aligns batches, and compares conditions with t-tests, nonparametric tests, or ANOVA.
- Fits cell-cycle and CFSE/CTV proliferation models. CyTOF cleanup templates cover DNA, event length, and cisplatin.
- Exports SVG, PDF, and PNG figures, GraphPad Prism `.pzfx` tables, and files for Python (`AnnData`, `FlowKit`) and R (`flowCore`). It can also publish a report to Notion.

FlowCyto handles conventional instruments such as the LSRFortessa and CytoFLEX, spectral instruments such as the Aurora and ID7000, and Helios mass cytometry data. If your cytometer saves files under numeric IDs, you can rename samples in bulk from FCS keywords.

<table>
  <tr>
    <td width="50%" align="center">
      <img src="assets/screenshot-light.png" alt="FlowCyto in light mode with gated scatter plots" width="100%" /><br/>
      <sub>Light mode</sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/screenshot-dark.png" alt="FlowCyto in dark mode with the gate hierarchy and QC ribbon" width="100%" /><br/>
      <sub>Dark mode with the gate hierarchy and QC ribbon</sub>
    </td>
  </tr>
</table>

## Moving from FlowJo

Convert a workspace with `flowcyto migrate legacy.wsp --out study.flowcyto.json`. In our 10-sample PBMC test, all 190 gates kept the same event counts after a round trip through `.wsp`.

Before you switch a real study, compare population counts with a FlowJo export for 3–5 representative samples. Look into any gate that differs by more than 0.1% or 2 events. Most differences come from Logicle width settings or Time gates. The [migration and reproducibility guide](https://jameshyojaelee.github.io/FlowCyto/docs/ai/reproducibility) has the full checklist and benchmark results.

<p align="center">
  <img src="assets/validation-benchmark.png" alt="FlowCyto numerical validation benchmark: FlowJo .wsp and Gating-ML 2.0 event parity, Logicle precision, and spectral unmixing residual reduction with autofluorescence extraction" width="100%" />
</p>

## CLI and AI agents

The CLI and MCP server install from source (Node.js 20 or later). They aren't on npm yet.

```bash
git clone https://github.com/jameshyojaelee/FlowCyto.git && cd FlowCyto
npm install && npm run build && npm link -w @flowcyto/cli -w @flowcyto/mcp-server
```

```bash
# Look at channels, metadata, and a quick density plot
flowcyto inspect PBMC_Healthy_Donor1.fcs --ascii --x FSC-A --y SSC-A

# Run QC on a folder (exit code 3 on failure, for pipelines)
flowcyto qc *.fcs --min-good 0.85 --json

# Check that a gating workspace gives the same counts on every run
flowcyto verify *.fcs --workspace study.flowcyto.json --repeats 3 --json

# Connect Claude, Codex, Cursor, and other MCP clients
flowcyto install-agent --target all --workspace-root ~/CytometryStudies
```

Calculations run locally. A connected assistant sees summaries such as channel names, population counts, and optional plot images, but not the raw `.fcs` files. Live updates from the CLI or an agent need the desktop app or a local web server, since the hosted web app can't connect to them. See [CLI pipelines](https://jameshyojaelee.github.io/FlowCyto/docs/ai/cli-pipelines) and [AI setup](https://jameshyojaelee.github.io/FlowCyto/docs/ai/byo-ai).

## Development

```bash
npm install
npm run build        # Builds cyto-data, cyto-core, mcp-server, cli, and web
npm test             # Full Vitest suite (unit, codec roundtrips, numerical accuracy, CLI & MCP E2E)
npm run dev:web      # Launch local FlowCyto Studio at http://localhost:5173
```

## Citation

If you use FlowCyto in your research, please cite it:

> Lee, J. H., & FlowCyto Contributors. *FlowCyto* [Computer software]. Zenodo. https://doi.org/10.5281/zenodo.25661940

This DOI covers all versions. To cite the exact version you used, take its DOI from the [Zenodo page](https://doi.org/10.5281/zenodo.25661940).

## License

[MIT](LICENSE). FlowCyto is part of [Open Science Infra](https://openscienceinfra.com).

<sub>For research use only. FlowCyto is not a medical device and is not intended for clinical diagnosis or patient care. Product names are trademarks of their respective owners. FlowCyto is not affiliated with or endorsed by any of them.</sub>
