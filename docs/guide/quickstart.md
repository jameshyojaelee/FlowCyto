# 5-Minute Quickstart

Go from raw `.fcs` files (or a built-in synthetic demo sandbox) to gated populations, QC checks, and publication-ready exports in under five minutes.

<figure class="fc-doc-media">
  <img class="is-motion" :src="$withBase('/media/flowcyto-launch-reel.webp')" alt="FlowCyto Studio launch reel: live gating cascade, UMAP/FlowSOM clustering, diagnostics, and light/dark themes" width="1440" height="810" />
  <img class="is-still" :src="$withBase('/media/screenshot-dark.png')" alt="FlowCyto Studio in dark mode with gate hierarchy and QC ribbon (reduced-motion still)" width="1440" height="810" />
  <figcaption>FlowCyto Studio overview (reduced-motion browsers automatically display the static still frame). Want to try live gating or copy commands per surface? Jump to the <a :href="$withBase('/#quickstart')">Interactive Handbook Quickstart</a> or drag gates in the <a :href="$withBase('/#top')">Live Cytometry Plate</a>.</figcaption>
</figure>

## Option A · Try Instantly in Your Browser (Zero Install)

1. Open **[FlowCyto Web Studio](https://jameshyojaelee.github.io/FlowCyto/)** in Chrome, Safari, Edge, or Firefox.
2. **Explore immediately** using the built-in procedural demo datasets (`PBMC`, `Spectral`, `CyTOF`, `Cell Cycle`, `Beads`) in the left sidebar — or **drag and drop your own `.fcs`, `.lmd`, `.acs`, `.wsp`, or `.xit` files** directly onto the canvas.
3. **Run QC & inspect:** Toggle **Exclude QC** on the canvas to filter time-series flow-rate or signal-drift anomalies flagged by PeacoQC.
4. **Gate your populations:**
   - Pick a drawing tool (`Polygon`, `Rectangle`, `Ellipse`, `Quadrant`, `Range`) and draw directly on the plot, **or**
   - Click **AI Propose Gates** to run FlowCyto’s offline deterministic gating proposer and review/accept suggested populations.
   - Drag handles live; use `⌘Z` / `Ctrl+Z` to undo any edit.
5. **Apply across samples & export:**
   - Click **Apply to Group** to propagate gates across your cohort.
   - Switch to **Stats & Assays** to inspect counts, `% Parent`, `% Total`, median/MFI, and cohort comparisons.
   - Switch to **Layout** to export vector **SVG**, **PDF 1.4**, **CSV**, **GraphPad Prism `.pzfx`**, or **Python/R handoff scripts**.

::: tip Local-First Guarantee
Even in the hosted Web Studio, all parsing, compensation, gating, and rendering execute 100% inside your browser tab via Web Workers. Your `.fcs` files are never uploaded to a server.
:::

## Option B · Native Desktop App (Recommended for Daily Lab Work + Live AI)

Download the native app for **macOS, Windows, or Linux** from the **[guided Download Page](https://jameshyojaelee.github.io/FlowCyto/download/)**.

Why use Desktop over Web?
- **Native file associations** and faster local workspace persistence.
- **2-click Bring-Your-Own AI connection** to Claude Desktop/Code, ChatGPT, Codex, Cursor, Gemini CLI, Windsurf, VS Code, and Antigravity via the bundled local MCP server.
- **Live WebSocket sync (`ws://127.0.0.1:47831`)** so AI agents and CLI scripts update plots and gates live inside your open window.
- **In-app Local CLI chat** (`claude`, `codex`, `gemini`) plus a **Strict Offline Mode** switch.

## Option C · Headless CLI (Scripts, CI, HPC)

```bash
git clone https://github.com/jameshyojaelee/FlowCyto.git && cd FlowCyto
npm install && npm run build
npm link -w @flowcyto/cli -w @flowcyto/mcp-server

# Inspect headers, channels, modality, and ASCII density plot
flowcyto inspect sample.fcs --ascii --x FSC-A --y SSC-A

# End-to-end study analysis (QC, comp, gating, FMO audit, cohort diff, diagnostics)
flowcyto analyze *.fcs --workspace study.flowcyto.json --json
```

Next: see [Desktop, Web & CLI Install](/guide/installation) or jump straight to [Bring Your Own AI Subscription](/ai/byo-ai).
