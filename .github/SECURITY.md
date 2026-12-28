# Security Policy

## Supported Versions

Security fixes are provided for the latest minor release line of FlowCyto.

| Version | Supported |
| :--- | :--- |
| `0.1.x` (latest) | Yes |

## Reporting a Vulnerability

Please report suspected security vulnerabilities privately rather than opening a public GitHub issue.

1. **Preferred channel:** Submit a private report through GitHub Security Advisories at:
   `https://github.com/jameshyojaelee/FlowCyto/security/advisories/new`
2. **Direct maintainer contact:** If you cannot use GitHub Security Advisories, contact the repository maintainer via the contact information listed on the GitHub profile `https://github.com/jameshyojaelee` with the subject prefix `[FlowCyto Security]`.

Please include:
- A clear description of the vulnerability and its potential impact.
- Minimal steps to reproduce (or a sanitized proof-of-concept file/command).
- Affected FlowCyto version, operating system, and build/installer type.

## Scope

In-scope components include:
- Desktop and mobile Tauri host security boundaries (IPC permissions, OSI Vault path confinement, host picker grants, and update verification).
- Core TypeScript and Rust parsers/serializers (`FCS 2.0/3.0/3.1/3.2`, `LMD`, FlowJo `.wsp`, Gating-ML 2.0, `ACS`, and `osi-handoff-v2` SVG/table firewalls).
- The local `flowcyto-mcp` stdio server and loopback Live Canvas WebSocket Bridge (`127.0.0.1`).
- Release/installer integrity checks and privacy-mode enforcement (`summary_only`, strict offline).

Out of scope:
- Issues originating solely in user-configured external AI providers or third-party APIs.
- Attacks requiring prior local code execution or compromise of the host operating system outside FlowCyto's security boundary.

## Response Targets

- **Acknowledgment:** Within 72 hours of receiving a report.
- **Initial triage and severity assessment:** Within 7 days.
- **Remediation and coordinated disclosure:** Target 30 to 90 days depending on severity and complexity. We will coordinate disclosure timing with the reporter and credit reporters who wish to be acknowledged.
