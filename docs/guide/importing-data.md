# Importing Data & Sample Names

FlowCyto reads raw listmode files and existing commercial workspaces directly in memory—no file conversion step required.

## Supported Input Formats

| Format | Extensions | Notes |
| :--- | :--- | :--- |
| **FCS Listmode** | `.fcs` | FCS **2.0, 3.0, 3.1, and 3.2** (`HEADER`/`TEXT`/`DATA`, `F`/`D`/`I`/`A`, little- and big-endian, `$PnE`, multi-dataset `$NEXTDATA`, embedded `$SPILLOVER`) |
| **Beckman Coulter** | `.lmd`, `.xit` | Chained `.lmd` listmode files and CytExpert `.xit` experiment/template/compensation files |
| **FlowJo Workspaces** | `.wsp` | Imports FlowJo v9/v10 gating hierarchies, groups, negated gates, transforms, and square compensation or rectangular spectral matrices (`flowcyto migrate legacy.wsp --out study.flowcyto.json`) |
| **ISAC Standards** | `.acs`, `.xml` | Archival Cytometry Standard (`.acs`) ZIP bundles and **Gating-ML 2.0** XML gate definitions |
| **FlowCyto Workspaces** | `.flowcyto.json` | Canonical, human-readable JSON workspace format with full provenance and deterministic SHA-256 recipe hashing |

## Fixing Cryptic Cytometer Sample Names (`$FIL`)

Many cytometers write numeric or tube-ID `$FIL` keywords (like `99887766.fcs`) that make plots hard to read. FlowCyto solves this automatically:

- **Smart auto-resolution:** Automatically resolves readable names from disk filenames or FCS metadata (`TUBE NAME`, `SPECIMEN NAME`, `GROUPNAME`, `$SMNO`, `@SAMPLEID1`, `WELL ID`).
- **Bulk naming templates:** Open the **Sample Names** modal in the Studio to build bulk naming patterns from FCS keywords, trim prefixes/suffixes, or rename samples inline in the sidebar/header.

## Zero Bundled `.fcs` Binaries

FlowCyto releases ship with **zero bundled `.fcs` files** to keep installers small and legally clean. The optional UI demo sandboxes (`PBMC`, `Spectral`, `CyTOF`, `Cell Cycle`, `Beads`) are synthesized on the fly in memory from procedural TypeScript code.

For regulated or clean-slate sessions on MCP, pass `--no-fixtures`:

```bash
flowcyto-mcp --workspace-root ~/CytometryStudies --no-fixtures
```
