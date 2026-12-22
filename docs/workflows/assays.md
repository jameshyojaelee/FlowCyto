# Specialized Assays (Cell Cycle, CFSE, Multiplex Beads)

Beyond standard immunophenotyping, FlowCyto includes dedicated quantitative assay models in the **Stats & Assays** tab and `@flowcyto/cyto-core`.

## 1. DNA Cell Cycle Modeling

Fits a **3-component Expectation-Maximization (EM)** DNA content model (e.g., PI, DAPI, FxCycle, 7-AAD) to report:
- `% G0/G1`
- `% S`
- `% G2/M`
- `G2 / G1` peak ratio

## 2. CFSE / CTV Cell Proliferation

Models dye-dilution halving peaks (CFSE, CellTrace Violet, CellTrace Far Red) across generations to compute standard proliferation metrics:
- **Division Index** (average number of divisions per original cell)
- **Proliferation Index** (average number of divisions among cells that divided)
- **`% Divided`** (fraction of original cells that entered division)

## 3. Multiplex Bead Assays (LEGENDplex / CBA)

Supports bead-based cytokine/analyte immunoassays with **4-Parameter Logistic (4PL)** standard-curve fitting and concentration interpolation via the core assay API.
