# Gating & Multi-Gate Plots

FlowCyto represents every gating hierarchy as a deterministic **Directed Acyclic Graph (DAG)** supporting 6 gate geometries, multi-gate overlays, live drag-and-undo, and FMO boundary validation.

<figure class="fc-doc-media">
  <img class="is-motion" :src="$withBase('/media/demo-live-gating-fmo.webp')" alt="Live gating cascade and FMO boundary leakage audit in FlowCyto" width="1440" height="810" />
  <img class="is-still" :src="$withBase('/media/demo-live-gating-fmo-still.webp')" alt="Live gating cascade and FMO boundary audit (reduced-motion still)" width="1440" height="810" />
  <figcaption>Interactive biaxial gating cascade and FMO boundary check (static still shown automatically under reduced motion). Practice dragging live polygon vertices on the <a :href="$withBase('/#top')">Hero Cytometry Plate</a> or tune Logicle <code>W</code> and FMO α in the <a :href="$withBase('/#guardrail-lab')">Interactive Guardrail Lab</a>.</figcaption>
</figure>

## Supported Gate Types

1. **Polygon** — Arbitrary multi-vertex regions (e.g., Lymphocytes on `FSC-A` vs `SSC-A`, or singlets on `FSC-A` vs `FSC-H`).
2. **Rectangle** — Axis-aligned 2D boxes.
3. **Rotated Ellipse** — Smooth elliptical gates with arbitrary tilt angle.
4. **Quadrant** — Splits a 2D plot into 4 linked quadrants (`Q1`–`Q4`) with live percentage readouts.
5. **Range (1D)** — Interval gates on histograms/density curves (e.g., `CD3+`, `Live`, or FMO positivity cutoffs).
6. **Boolean** — Logical combinations (`AND`, `OR`, `NOT`) of any existing gates in the DAG.

## Interactive Gating Workflow

- **Multi-gate plots & drill-down:** View multiple sibling gates on the same canvas, drag any vertex or handle live, and double-click a population to drill down into its child plot.
- **Pop-out windows:** Open FlowJo-style pop-out plot windows for side-by-side comparison across markers or samples.
- **Coordinate transforms:** FlowCyto implements exact **Parks/Moore Logicle** (`< 1e-12` numerical precision), **Arcsinh** (default `cofactor = 5` for CyTOF, configurable for fluorescence), **Linear**, and **Log** scales.
- **Batch templating:** Use **Apply to Group** in the Studio, or apply ontology-matched built-in template packs headlessly:

```bash
flowcyto apply-template *.fcs --template pbmc-10color-standard --out ./batch_results
```

## Offline Auto-Gate & FMO Leakage Validation

FlowCyto includes an **offline deterministic Gating Proposer** (no LLM or internet required) that analyzes scatter, doublet, viability, and lineage distributions to propose an initial gating tree:

```bash
# Propose gates and sync live to open Desktop app
flowcyto gate sample_comp.fcs --propose --workspace study.flowcyto.json --sync

# Audit a gate boundary against an FMO control (flags leakage > 1%)
flowcyto gate sample_comp.fcs --fmo FMO_CCR7_BV605.fcs --workspace study.flowcyto.json --json
```

::: tip Why FMO Auditing Matters
When setting positivity cutoffs on dim or heavily spreading channels, an FMO (Fluorescence Minus One) control shows true background spread from all other fluorophores in the panel. FlowCyto’s FMO check measures the exact fraction of FMO events leaking past your gate boundary and flags anything above your threshold (default `<= 1%`).
:::
