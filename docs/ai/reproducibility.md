# Reproducibility Verification (`flowcyto verify`)

A chronic pain point in flow cytometry is silent drift between interactive GUI gating and scripted pipelines—different transform constants, rounding differences, or undocumented edits between runs.

Because FlowCyto’s **Desktop App**, **Web Studio**, **CLI**, and **MCP Server** all execute the exact same `@flowcyto/cyto-core` engine, you can cryptographically audit **0-event-drift reproducibility** on any study.

## Running a Verification Audit

```bash
flowcyto verify *.fcs --workspace study.flowcyto.json --repeats 3 --json
```

Or ask your connected AI assistant to call the MCP tool `verify_reproducibility`.

## What `flowcyto verify` Audits

1. **Input integrity (`fileSha256` & `datasetSha256`):** Cryptographic SHA-256 hashes of the raw `.fcs` file bytes and parsed event dataset.
2. **Canonical recipe hash (`recipeSha256`):** Deterministic SHA-256 hash of the workspace transforms, compensation/unmixing parameters, and gating DAG.
3. **Repeated independent runs (`--repeats N`):** Re-evaluates the entire gating DAG from scratch across multiple independent runs and verifies **0-event drift**.
4. **`.flowcyto.json` roundtrip:** Serializes and re-parses the workspace JSON and confirms identical event counts across every gate.
5. **Gating-ML 2.0 XML roundtrip:** Exports the gating tree to ISAC Gating-ML 2.0 XML, re-imports it, and verifies gate-count parity.

If any drift or mismatch occurs, `flowcyto verify` exits with **code `4`** so automated CI or manuscript-reproducibility checks fail loudly instead of silently.
