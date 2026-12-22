# Local-First Privacy, Security & RUO

FlowCyto is built from the ground up for pre-publication academic labs, biotech R&D teams, and regulated environments where raw cytometry data cannot touch third-party cloud servers.

## Local-First Guarantees

- **Zero `.fcs` uploads:** Desktop App, Web Studio, CLI, and `flowcyto-mcp` parse and process every `.fcs`/`.lmd`/`.acs`/`.wsp`/`.xit` file 100% locally on your machine.
- **Zero telemetry in core analysis:** No background tracking of your samples, gates, or experiment names.
- **Origin-hardened local bridge:** The live Studio WebSocket bridge (`ws://127.0.0.1:47831`) and Streamable HTTP MCP server (`127.0.0.1:47832`) bind exclusively to loopback (`127.0.0.1`) with strict Origin checks and optional bearer-token authentication (`FLOWCYTO_MCP_TOKEN`).
- **Strict Offline Mode:** Desktop users can toggle **Strict Offline Mode** in the AI Hub to block all cloud-backed local AI CLIs (`claude`, `codex`, `gemini`) while keeping offline Auto-Gate, PeacoQC, Panel Diagnostics, and full Studio functionality active.
- **Zero bundled `.fcs` binaries:** Release installers contain no bundled third-party `.fcs` files; use `--no-fixtures` on `flowcyto-mcp` for completely blank sessions.

## Research Use Only (RUO)

FlowCyto is MIT-licensed open-source scientific software intended strictly for **Research Use Only (RUO)**. It is not a medical device and is not cleared, approved, or intended for clinical diagnosis, therapeutic decision-making, or patient care.

## Trademarks

FlowJo®, BD LSRFortessa™, and BD FACSymphony™ are trademarks of Becton, Dickinson and Company; GraphPad Prism® is a trademark of GraphPad Software, LLC; Cytek® Aurora is a trademark of Cytek Biosciences, Inc.; Sony ID7000™ is a trademark of Sony Biotechnology Inc.; CyTOF® and Helios™ are trademarks of Standard BioTools Inc.; LEGENDplex™ is a trademark of BioLegend, Inc.; FCS Express™ and OMIQ™ are trademarks of De Novo Software / Dotmatics; Cytobank® and CytoFLEX™ are trademarks of Beckman Coulter, Inc.; Notion® is a trademark of Notion Labs, Inc. FlowCyto is an independent MIT-licensed project and is not affiliated with, sponsored by, or endorsed by any of these organizations.
