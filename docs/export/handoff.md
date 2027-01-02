# Export & Interop (Prism, Python, R, Figures & Notion ELN)

FlowCyto is designed to fit into your existing lab and bioinformatics stack—never lock your data into a proprietary silo.

## Summary of Export Formats

| Target | Format | Use Case |
| :--- | :--- | :--- |
| **GraphPad Prism** | `.pzfx` | Direct import of population frequencies and MFIs into Prism tables for downstream plotting & hypothesis testing (`flowcyto stats ... --format prism > summary.pzfx`) |
| **Python Ecosystem** | `AnnData` / `FlowKit` bundle | Self-contained handoff bundle + generated `FlowKit 1.x` loader script for Scanpy, scverse, or custom ML pipelines |
| **R / Bioconductor** | `flowCore` script + CSV | Ready-to-run R handoff scripts for `flowCore` / `CATALYST` / `diffcyt` workflows |
| **Cytometry Interop** | FCS 3.1, FlowJo `.wsp`, Gating-ML 2.0, ISAC `.acs`, CSV | Roundtrip with commercial and open-source cytometry suites |
| **Publication Figures** | Vector **SVG**, **PDF 1.4**, **512×512 PNG** | Clean light-surface publication figures with editable vector text/axes for Illustrator or Affinity |
| **Notion ELN** | Markdown, REST API + PNG upload, `?embed=notion` | Publish study summaries, population tables, and figure PNGs directly to your lab’s Notion workspace |

## Publishing to Notion ELN

Export clean Notion-pasteable Markdown with zero credentials:

```bash
flowcyto notion export *.fcs --workspace study.flowcyto.json --out report.md
```

Or publish directly to a Notion page or database (with automatic database schema detection and multipart 512×512 PNG plot uploads):

```bash
export NOTION_TOKEN="ntn_..."   # read from environment; never commit tokens
flowcyto notion publish *.fcs \
  --workspace study.flowcyto.json \
  --plots \
  --parent-page <page_id>   # or --database <database_id> for Notion databases
```

For built-in demo datasets, you can also embed live interactive plots inside Notion `/embed` blocks using `?embed=notion&fixture=...&sample=...&gate=...`. For private local `.fcs` files, use static PNG uploads or Markdown export so raw files stay on your machine.
