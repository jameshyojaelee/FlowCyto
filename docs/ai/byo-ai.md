# Bring Your Own AI Subscription (MCP)

FlowCyto is **AI-native with zero API keys and zero extra AI fees**: instead of charging for a separate AI subscription, FlowCyto connects directly to the AI assistant you **already pay for** using the open **Model Context Protocol (MCP)**.

## Privacy First: What Your AI Sees (and Never Sees)

All event-level math (FCS parsing, compensation, spectral unmixing, PeacoQC, gating DAG evaluation, UMAP/FlowSOM) runs **100% locally** inside `@flowcyto/cyto-core`.

- **Raw `.fcs` files never leave your computer.**
- Your AI assistant calls local FlowCyto tools and only sees **structured summaries** (channel names, QC fractions, population counts/MFIs, panel diagnostics) and optional **512×512 PNG plots** with axes and gate overlays so multimodal models can visually verify gates.
- Every live mutation pushed to the FlowCyto Desktop canvas supports instant **`⌘Z` / `Ctrl+Z` undo**.

---

## Method 1 · 2-Click Setup in FlowCyto Desktop (Recommended)

Open **AI Hub** in the FlowCyto Desktop app:

1. **Choose your AI app** (or select **All 9 Apps**):
   - **Claude Desktop** (Claude Pro / Max)
   - **Claude Code**
   - **ChatGPT** (Plus / Pro desktop)
   - **OpenAI Codex**
   - **Cursor**
   - **Gemini CLI** (Google AI plan)
   - **Windsurf**
   - **VS Code** (Copilot / MCP)
   - **Antigravity**
2. **Click Connect:** FlowCyto previews the exact config file path, safely merges the local `flowcyto-mcp` entry (saving an automatic `.bak` backup), and verifies Node.js availability.
3. **Quit & reopen your AI app once**, then ask it to analyze your open study—changes stream live into FlowCyto over `ws://127.0.0.1:47831`.

### Example Prompts to Try

- *"Use FlowCyto MCP to inspect my active sample, run flow-rate QC and panel diagnostics, and propose a step-by-step gating strategy with plots."*
- *"Compare my baseline vs. treatment samples, report percentage-point shifts and FDR-adjusted q-values, and flag any spillover or FMO warnings."*
- *"Summarize all gated populations and draft a Notion Electronic Lab Notebook report with key findings."*

---

## Method 2 · Chat Directly Inside FlowCyto Desktop (Local CLI)

If you already have `claude` (Claude Code), `codex`, or `gemini` CLI installed in your `PATH`, FlowCyto Desktop auto-detects it in the **AI Hub** so you can prompt your AI **without switching windows**—optionally attaching only current sample metadata and gate counts (never raw `.fcs` events).

### Strict Offline Mode

Working with regulated or strictly air-gapped data? Flip on **Strict Offline Mode** inside the AI Hub to block all cloud-backed local CLIs. You can still use FlowCyto’s built-in **Offline Auto-Gate**, **Panel Diagnostics**, **Cohort Comparison**, and **Bio/Cyto Console** completely offline.

---

## Method 3 · Web Studio (Zero Install)

In the browser version, open **AI Hub** and click **Copy Prompt for Claude / ChatGPT** to copy a structured snapshot of your channels, QC score, and gating hierarchy ready to paste into any web AI chat.

---

## Method 4 · Manual CLI & HTTP MCP Setup

Configure all 9 targets from the terminal:

```bash
# Generate/update SKILL.md and AGENTS.md (with .bak backups)
flowcyto init-agent .

# Install MCP config across all 9 supported AI clients
flowcyto install-agent --target all --workspace-root ~/CytometryStudies
```

Run the MCP server directly (26 tools with official MCP annotations, 7 live workspace resources, 5 prompts):

```bash
# STDIO transport (default for Claude Desktop, Cursor, etc.)
flowcyto-mcp --workspace-root ~/CytometryStudies --no-fixtures

# Origin-hardened Streamable HTTP transport (for ChatGPT Desktop / remote local clients)
export FLOWCYTO_MCP_TOKEN="replace-with-a-random-secret"
flowcyto-mcp --http --port 47832 --token "$FLOWCYTO_MCP_TOKEN" --workspace-root ~/CytometryStudies --no-fixtures
```
