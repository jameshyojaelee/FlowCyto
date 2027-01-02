# Desktop, Web & CLI Installation

FlowCyto ships the exact same `@flowcyto/cyto-core` scientific engine across four surfaces: **Desktop App**, **Web Studio**, **CLI**, and **MCP Server**.

## Desktop App (macOS, Windows, Linux)

Use the **[guided Download Page](https://jameshyojaelee.github.io/FlowCyto/download/)** to pick the right installer automatically, or download directly from [GitHub Releases](https://github.com/jameshyojaelee/FlowCyto/releases/latest).

| Platform | Installer | First-Time Notes |
| :--- | :--- | :--- |
| **macOS** (Apple Silicon & Intel) | `FlowCyto-macOS.dmg` | Drag **FlowCyto** to **Applications**. Because this is an unsigned MIT open-source build, macOS Sequoia may ask you to allow it once in **System Settings → Privacy & Security → Open Anyway**, or run:<br>`xattr -dr com.apple.quarantine /Applications/FlowCyto.app` |
| **Windows** (10 / 11 64-bit) | `FlowCyto-Windows-Setup.exe` or `.msi` | If Windows SmartScreen prompts on an unsigned build, click **More info → Run anyway**. |
| **Linux** (x64 & ARM64) | `.deb`, `.rpm`, `.AppImage` | Debian/Ubuntu: `sudo apt install ./FlowCyto-Linux-x64.deb`. For `.AppImage` on Ubuntu 24.04+, install `libfuse2t64` or pass `--appimage-extract-and-run`. Built-in NVIDIA DMA-BUF guard included. |

Verify any release download against `SHA256SUMS.txt`:

```bash
shasum -a 256 -c SHA256SUMS.txt
```

## Web Studio (Zero Install)

Open **[https://jameshyojaelee.github.io/FlowCyto/](https://jameshyojaelee.github.io/FlowCyto/)** in Chrome, Safari, Edge, or Firefox.

::: info Web vs. Desktop Bridge
The hosted HTTPS GitHub Pages Web Studio cannot connect to the localhost WebSocket bridge (`ws://127.0.0.1:47831`) because of browser mixed-content security rules. For live MCP/CLI studio sync, use the **Desktop App** or run the local dev studio (`npm run dev:web` at `http://localhost:5173`).
:::

## CLI & MCP Server (Node.js ≥ 20)

`@flowcyto/cli` and `@flowcyto/mcp-server` are built from the monorepo:

```bash
git clone https://github.com/jameshyojaelee/FlowCyto.git
cd FlowCyto
npm install
npm run build
npm link -w @flowcyto/cli -w @flowcyto/mcp-server
```

Verify installation:

```bash
flowcyto --help
command -v flowcyto-mcp
```

*(You can also run without global linking via `./node_modules/.bin/flowcyto`.)*
