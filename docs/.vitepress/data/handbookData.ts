export interface HeroFact {
  value: string;
  label: string;
}

export interface MediaClip {
  id: string;
  title: string;
  subtitle: string;
  caption: string;
  kind: 'video' | 'image';
  src: string;
  stillSrc: string;
  posterSrc?: string;
  alt: string;
  deepLink: string;
  deepLinkLabel: string;
}

export interface CodeLine {
  tokens: { cls?: string; text: string }[];
}

export interface QuickstartSurface {
  id: 'desktop' | 'web' | 'cli' | 'mcp';
  label: string;
  fileLabel: string;
  steps: { title: string; detail: string }[];
  code: string;
  ctaLabel: string;
  ctaHref: string;
  ctaExternal?: boolean;
  secondaryLabel: string;
  secondaryHref: string;
}

export interface PipelineStage {
  title: string;
  detail: string;
}

export interface WorkflowOption {
  id: string;
  label: string;
  instrument: string;
  goal: string;
  title: string;
  summary: string;
  orderedGuides: string[];
  firstCommand: string;
  links: { label: string; href: string }[];
}

export type VignetteCategory =
  | 'All'
  | 'QC & Gating'
  | 'Comp & Spectral'
  | 'CyTOF & High-Dim'
  | 'Assays & Export'
  | 'Migration & AI';

export type SurfaceTab = 'studio' | 'cli' | 'python' | 'r' | 'mcp';

export interface Vignette {
  id: string;
  category: Exclude<VignetteCategory, 'All'>;
  title: string;
  summary: string;
  readTime: string;
  modality: string;
  thumbSrc: string;
  thumbAlt: string;
  deepLink: string;
  deepLinkLabel: string;
  steps: string[];
  pitfall: string;
  codeBySurface: Record<SurfaceTab, { label: string; code: string }>;
}

export interface GuardrailPreset {
  id: string;
  label: string;
  cofactor: number;
  logicleW: number;
  unmixingMethod: 'ols' | 'wls' | 'nnls';
  extractAf: boolean;
  qcMadCutoff: number;
  minGoodFraction: number;
  fmoAlpha: number;
}

export interface ValidationProof {
  id: string;
  title: string;
  headline: string;
  scope: string;
  detail: string;
  source: string;
}

export interface WhenElseRow {
  situation: string;
  caveat: string;
  alternative: string;
}

export interface MigrationRow {
  tool: string;
  strengths: string;
  flowcytoPath: string;
  watchOut: string;
}

export type ReferenceTab = 'cli' | 'mcp' | 'formats' | 'exports' | 'shortcuts';

export interface ReferenceItem {
  id: string;
  tab: ReferenceTab;
  key: string;
  badge: string;
  description: string;
}

export interface ChapterLink {
  section: string;
  title: string;
  href: string;
  summary: string;
}

export const HERO_FACTS: HeroFact[] = [
  { value: '440 / 440', label: 'FCS 3.2 mixed float + int channels exact (TS & Rust)' },
  { value: '80 / 80', label: 'ISAC Gating-ML 2.0 masks exact · F1 1.0 · XSD 4/4' },
  { value: '190 / 190', label: 'PBMC FlowJo .wsp gates 0-event round-trip' },
  { value: '7 × 78', label: 'BD FACSDiscover S8 spectral model (κ 4.68–5.74)' },
  { value: '0 drift', label: 'Shared engine across Desktop, Web, CLI & 29 MCP tools' },
];

export const MEDIA_CLIPS: MediaClip[] = [
  {
    id: 'walkthrough',
    title: '1080p Studio Walkthrough',
    subtitle: '27.7 s · full end-to-end tour',
    caption:
      'End-to-end tour of FlowCyto Studio: live biaxial gating, spectral unmixing, PeacoQC ribbon, UMAP/FlowSOM clustering, and light/dark inspection.',
    kind: 'video',
    src: '/media/flowcyto-walkthrough-1080p.mp4',
    stillSrc: '/media/screenshot-dark.png',
    posterSrc: '/media/screenshot-dark.png',
    alt: 'FlowCyto 1080p walkthrough video',
    deepLink: '/guide/quickstart',
    deepLinkLabel: 'Open 5-Minute Quickstart',
  },
  {
    id: 'launch-reel',
    title: 'Launch Reel',
    subtitle: 'Animated overview · 1440×810',
    caption:
      'High-resolution launch reel showing multi-gate scatter plots, cohort UMAP/FlowSOM embeddings, panel diagnostics, and theme switching.',
    kind: 'image',
    src: '/media/flowcyto-launch-reel.webp',
    stillSrc: '/media/screenshot-dark.png',
    alt: 'FlowCyto animated launch reel showing gating, UMAP, FlowSOM, and diagnostics',
    deepLink: '/guide/installation',
    deepLinkLabel: 'Install Desktop, Web & CLI',
  },
  {
    id: 'gating-fmo',
    title: 'Live Gating & FMO Audit',
    subtitle: 'DAG hierarchy · <= 1% FMO check',
    caption:
      'Drawing polygon and quadrant gates on Logicle axes, updating child populations in real time, and checking positivity boundaries against an FMO control.',
    kind: 'image',
    src: '/media/demo-live-gating-fmo.webp',
    stillSrc: '/media/demo-live-gating-fmo-still.webp',
    alt: 'Live gating cascade and FMO boundary audit in FlowCyto',
    deepLink: '/workflows/gating',
    deepLinkLabel: 'Read Gating & FMO Guide',
  },
  {
    id: 'spectral-af',
    title: 'Spectral Unmixing + AF',
    subtitle: 'OLS / WLS / NNLS · residual drop',
    caption:
      'Adding an unstained autofluorescence endmember separates cellular background into its own channel and drops per-event RMS residual by 91%–92% on the synthetic Aurora fixture.',
    kind: 'image',
    src: '/media/demo-spectral-unmixing-af.webp',
    stillSrc: '/media/demo-spectral-unmixing-af-still.webp',
    alt: 'Full-spectrum unmixing with and without autofluorescence extraction',
    deepLink: '/workflows/spectral-unmixing',
    deepLinkLabel: 'Read Spectral Unmixing Guide',
  },
  {
    id: 'peacoqc-umap',
    title: 'PeacoQC + UMAP / FlowSOM',
    subtitle: 'Time-series QC · deterministic clusters',
    caption:
      'PeacoQC flags fluidics bursts and signal drift over Time before deterministic seeded UMAP and persistent FlowSOM codebooks map cohort subsets.',
    kind: 'image',
    src: '/media/demo-peacoqc-umap-flowsom.webp',
    stillSrc: '/media/demo-peacoqc-umap-flowsom-still.webp',
    alt: 'PeacoQC time-series filtering paired with UMAP and FlowSOM clustering',
    deepLink: '/workflows/qc-diagnostics',
    deepLinkLabel: 'Read QC & High-Dim Guides',
  },
  {
    id: 'wsp-migration',
    title: 'FlowJo .wsp Migration & Verify',
    subtitle: 'SHA-256 recipe · 0-event drift audit',
    caption:
      'Migrating a legacy FlowJo .wsp workspace to .flowcyto.json and auditing cryptographic SHA-256 fingerprints with flowcyto verify.',
    kind: 'image',
    src: '/media/demo-wsp-migration-verify.webp',
    stillSrc: '/media/demo-wsp-migration-verify-still.webp',
    alt: 'Migrating FlowJo .wsp workspace and verifying zero-drift reproducibility',
    deepLink: '/ai/reproducibility',
    deepLinkLabel: 'Read Reproducibility Guide',
  },
];

export const QUICKSTART_SURFACES: QuickstartSurface[] = [
  {
    id: 'desktop',
    label: 'Desktop App',
    fileLabel: 'macOS · Windows · Linux (native + live AI bridge)',
    steps: [
      {
        title: 'Install native binary & verify checksum',
        detail: 'Download the signed or MIT release installer for macOS, Windows, or Linux and verify against SHA256SUMS.txt.',
      },
      {
        title: 'Drop raw FCS, .lmd, .acs, .xit, or .wsp files',
        detail: 'Files stay on disk. Bulk-rename cryptic $FIL tube IDs, toggle Exclude QC, and drag gates with full undo.',
      },
      {
        title: 'Connect your existing AI app in 2 clicks',
        detail: 'AI Hub writes local MCP configs for 9 assistants and streams live updates over ws://127.0.0.1:47831.',
      },
    ],
    code: `# Verify installer checksum before opening
shasum -a 256 -c SHA256SUMS.txt

# macOS first launch (unsigned MIT build)
xattr -dr com.apple.quarantine /Applications/FlowCyto.app

# Linux Debian / Ubuntu
sudo apt install ./FlowCyto-Linux-x64.deb`,
    ctaLabel: 'Download Desktop App',
    ctaHref: 'https://jameshyojaelee.github.io/FlowCyto/download/',
    ctaExternal: true,
    secondaryLabel: 'Installation notes',
    secondaryHref: '/guide/installation',
  },
  {
    id: 'web',
    label: 'Web Studio',
    fileLabel: 'Browser Web Workers · 0 uploads · instant sandboxes',
    steps: [
      {
        title: 'Open Web Studio with zero installation',
        detail: 'All FCS parsing, compensation, gating, and WebGL2 rendering execute inside your browser tab.',
      },
      {
        title: 'Load a built-in sandbox or local files',
        detail: 'Try PBMC, Spectral, CyTOF, Cell Cycle, or Beads sandboxes — or drag local .fcs / .wsp files onto the canvas.',
      },
      {
        title: 'Export publication figures & handoff bundles',
        detail: 'Export vector SVG, PDF 1.4, CSV, GraphPad Prism .pzfx, or Python FlowKit / R flowCore scripts.',
      },
    ],
    code: `# Run Web Studio locally when you also want live CLI/MCP --sync
git clone https://github.com/jameshyojaelee/FlowCyto.git
cd FlowCyto && npm install && npm run build
npm run dev:web
# Opens local Studio at http://localhost:5173 (live ws://127.0.0.1:47831)`,
    ctaLabel: 'Launch Web Studio',
    ctaHref: 'https://jameshyojaelee.github.io/FlowCyto/',
    ctaExternal: true,
    secondaryLabel: '5-Minute Quickstart',
    secondaryHref: '/guide/quickstart',
  },
  {
    id: 'cli',
    label: 'flowcyto CLI',
    fileLabel: 'Node.js >= 20 · JSON stdout · CI exit codes 0 / 3 / 4',
    steps: [
      {
        title: 'Build and link from source',
        detail: 'CLI and MCP packages build from the monorepo with zero cloud dependencies.',
      },
      {
        title: 'Run QC, unmixing, gating, and stats headlessly',
        detail: 'Pass --json for strict machine-readable stdout and --sync to push updates into an open Studio window.',
      },
      {
        title: 'Enforce deterministic gates in CI or HPC',
        detail: 'flowcyto qc exits 3 on failed samples; flowcyto verify exits 4 if any gate drifts by even 1 event.',
      },
    ],
    code: `git clone https://github.com/jameshyojaelee/FlowCyto.git && cd FlowCyto
npm install && npm run build
npm link -w @flowcyto/cli -w @flowcyto/mcp-server

flowcyto inspect PBMC_Healthy_Donor1.fcs --ascii --x FSC-A --y SSC-A
flowcyto qc *.fcs --min-good 0.85 --json
flowcyto verify *.fcs --workspace study.flowcyto.json --repeats 3 --json`,
    ctaLabel: 'CLI & HPC Pipelines',
    ctaHref: '/ai/cli-pipelines',
    secondaryLabel: 'Reproducibility Audits',
    secondaryHref: '/ai/reproducibility',
  },
  {
    id: 'mcp',
    label: 'Local MCP',
    fileLabel: '29 tools · 7 resources · 5 prompts · 0 API keys',
    steps: [
      {
        title: 'Keep raw .fcs files on your machine',
        detail: 'All event math runs locally in @flowcyto/cyto-core. Your AI only sees summaries and optional 512×512 PNGs.',
      },
      {
        title: 'Register your AI client automatically',
        detail: 'Configure Claude Desktop/Code, ChatGPT, Codex, Cursor, Gemini CLI, Windsurf, VS Code, and Antigravity.',
      },
      {
        title: 'Review every mutation with undo & audit trail',
        detail: 'Every gate or transform written via MCP logs provenance and supports instant Cmd/Ctrl+Z undo in Studio.',
      },
    ],
    code: `# Configure all 9 supported AI apps (writes .bak backups)
flowcyto install-agent --target all --workspace-root ~/CytometryStudies

# Run STDIO MCP server directly (blank session, no fixtures)
flowcyto-mcp --workspace-root ~/CytometryStudies --no-fixtures

# Or origin-hardened local Streamable HTTP transport
export FLOWCYTO_MCP_TOKEN="replace-with-random-secret"
flowcyto-mcp --http --port 47832 --token "$FLOWCYTO_MCP_TOKEN" --workspace-root ~/CytometryStudies`,
    ctaLabel: 'Bring Your Own AI Guide',
    ctaHref: '/ai/byo-ai',
    secondaryLabel: 'Privacy & RUO',
    secondaryHref: '/comparisons/privacy',
  },
];

export const PIPELINE_STAGES: PipelineStage[] = [
  { title: '1. Ingest', detail: 'FCS 2.0–3.2, .lmd, .xit, .acs, .wsp, Gating-ML 2.0' },
  { title: '2. Time QC', detail: 'PeacoQC flow-rate, drift & margin filtering' },
  { title: '3. Comp / Unmix', detail: 'Spillover + Roederer SSM, or OLS/WLS/NNLS + AF' },
  { title: '4. Gate & Embed', detail: '6-primitive DAG, FMO audit, UMAP/FlowSOM/CytoNorm' },
  { title: '5. Verify & Export', detail: 'SHA-256 verify, Prism .pzfx, FlowKit, R, Notion' },
];

export const WORKFLOW_OPTIONS: WorkflowOption[] = [
  {
    id: 'conventional',
    label: 'Conventional flow (.fcs / .lmd / .xit) → Immunophenotyping',
    instrument: 'BD LSRFortessa, FACSymphony, CytoFLEX, Attune',
    goal: 'Compensate, gate lineages, check FMO & compare groups',
    title: 'Conventional Fluorescence Immunophenotyping',
    summary:
      'Start by checking time-series stability and detector margins, compute or verify your square spillover matrix and Roederer SSM, then gate with Logicle axes and <= 1% FMO boundary checks.',
    orderedGuides: [
      '1. Inspect channels, $SPILLOVER, and sample names (Importing Data)',
      '2. Run PeacoQC and Panel Diagnostics to catch clogs or margin clipping',
      '3. Compute single-stain compensation and review Roederer SSM hotspots',
      '4. Draw or auto-propose a gating DAG and validate dim markers against FMO controls',
      '5. Run cohort statistics (Welch, Mann-Whitney, ANOVA + BH FDR) and export .pzfx or SVG/PDF',
    ],
    firstCommand: `flowcyto diagnose PBMC_Healthy_Donor1.fcs --controls ./comp_controls --json
flowcyto compensate PBMC_Healthy_Donor1.fcs --controls ./comp_controls --out PBMC_comp.fcs
flowcyto gate PBMC_comp.fcs --propose --fmo FMO_CCR7_BV605.fcs --workspace study.flowcyto.json`,
    links: [
      { label: 'Compensation & SSM', href: '/workflows/compensation' },
      { label: 'Gating & FMO', href: '/workflows/gating' },
      { label: 'PeacoQC & Diagnostics', href: '/workflows/qc-diagnostics' },
    ],
  },
  {
    id: 'spectral',
    label: 'Full-spectrum (.fcs from Aurora / ID7000 / S8) → Unmix + AF',
    instrument: 'Cytek Aurora, Sony ID7000, BD FACSDiscover S8',
    goal: 'Unmix rectangular detector arrays with autofluorescence extraction',
    title: 'Full-Spectrum Unmixing with Autofluorescence Extraction',
    summary:
      'Use OLS as your fast default baseline (matches negative population display), enable --autofluorescence whenever cells carry intrinsic background, and inspect per-event RMS residuals before switching to WLS or NNLS diagnostics.',
    orderedGuides: [
      '1. Inspect raw detector count (e.g., 48, 64, or 78 detectors) and reference single-stains',
      '2. Extract reference signatures including the unstained control as an AF endmember',
      '3. Unmix with OLS first; compare against WLS/NNLS only when shot noise or physical non-negativity is under audit',
      '4. Gate on Logicle axes with FMO verification and check RMS residual outliers',
    ],
    firstCommand: `flowcyto unmix aurora_sample.fcs \\
  --controls ./spectral_refs \\
  --method ols \\
  --autofluorescence \\
  --out aurora_unmixed.fcs`,
    links: [
      { label: 'Spectral Unmixing Guide', href: '/workflows/spectral-unmixing' },
      { label: 'Panel Diagnostics', href: '/workflows/qc-diagnostics' },
      { label: 'Export & Interop', href: '/export/handoff' },
    ],
  },
  {
    id: 'cytof',
    label: 'Mass cytometry (.fcs from Helios CyTOF) → Cleanup & High-Dim',
    instrument: 'Standard BioTools Helios (metal isotopes)',
    goal: 'Arcsinh(/5) cleanup, batch alignment, UMAP & FlowSOM',
    title: 'Mass Cytometry (CyTOF) Cleanup & Clustering',
    summary:
      'FlowCyto auto-detects metal isotopes (Ir191, Ir193, Pt195, Event_length), switches directly to Arcsinh(cofactor = 5), skips fluorescence spillover, and hands cleaned cells to cohort UMAP, FlowSOM, and CytoNorm.',
    orderedGuides: [
      '1. Load CyTOF .fcs files — automatic Arcsinh(/5) transform, no fluorescence comp',
      '2. Apply Ir191/Ir193 DNA vs Event_length singlet cleanup and Pt195 Cisplatin viability gate',
      '3. Align multi-batch runs with CytoNorm anchor/bridge controls (batch-norm)',
      '4. Run concatenated cohort UMAP + persistent FlowSOM codebook and donor-level DA/DS tests',
    ],
    firstCommand: `flowcyto inspect helios_donor1.fcs --json
flowcyto batch-norm *.fcs --anchors batch1=Anchor_B1.fcs,batch2=Anchor_B2.fcs --clusters 5 --out-dir ./norm
flowcyto cohort-dimred ./norm/*.fcs --method umap --cluster flowsom --save-codebook cytof.flowcyto.json --json`,
    links: [
      { label: 'Mass Cytometry (CyTOF)', href: '/workflows/cytof' },
      { label: 'High-Dim & CytoNorm', href: '/workflows/high-dim' },
      { label: 'Python / R Handoff', href: '/export/handoff' },
    ],
  },
  {
    id: 'migration',
    label: 'Existing FlowJo .wsp / CytExpert .xit / .acs → Migrate & Audit',
    instrument: 'Legacy commercial workspaces moving to open workflows',
    goal: 'Convert gates, check 3–5 samples for parity, lock SHA-256 recipe',
    title: 'FlowJo .wsp Migration & Cryptographic Parity Audit',
    summary:
      'Convert .wsp, .xit, .acs, or Gating-ML 2.0 into a readable .flowcyto.json workspace, check 3–5 representative samples against FlowJo exports, and lock SHA-256 hashes with flowcyto verify.',
    orderedGuides: [
      '1. Convert the legacy workspace with flowcyto migrate legacy.wsp --out study.flowcyto.json',
      '2. Run flowcyto verify *.fcs --workspace study.flowcyto.json --repeats 3 --json',
      '3. Compare % Parent and counts against FlowJo on 3–5 samples; investigate > 0.1% or > 2 event deltas (Logicle W, Comp- prefix, Time gates)',
      '4. Track .flowcyto.json cleanly in Git with flowcyto git-init .',
    ],
    firstCommand: `flowcyto migrate legacy.wsp --out study.flowcyto.json
flowcyto verify *.fcs --workspace study.flowcyto.json --repeats 3 --json
flowcyto stats *.fcs --workspace study.flowcyto.json --format csv > parity_check.csv`,
    links: [
      { label: 'Reproducibility & Parity Protocol', href: '/ai/reproducibility' },
      { label: 'Importing Data & Formats', href: '/guide/importing-data' },
      { label: 'Compare Alternatives', href: '/comparisons/alternatives' },
    ],
  },
  {
    id: 'assays',
    label: 'Quantitative Assays → Cell Cycle, CFSE or Multiplex Beads',
    instrument: 'PI/DAPI DNA, CFSE/CTV dye dilution, LEGENDplex/CBA',
    goal: 'Fit EM cell-cycle phases, division indices, or 4PL cytokine curves',
    title: 'Quantitative Cell Cycle, Proliferation & Bead Assays',
    summary:
      'Fit broadened-polynomial DNA cell cycle models, Roederer 2011 CFSE generation indices, or multiplex bead 4PL standard curves directly from Studio or headless CLI.',
    orderedGuides: [
      '1. Gate intact singlets first (FSC-A vs FSC-H + PeacoQC time check)',
      '2. Run cell-cycle (G0/G1, S, G2/M), proliferation (Division & Proliferation Index), or bead-assay (4PL)',
      '3. Export tabular results straight to GraphPad Prism .pzfx or Notion ELN',
    ],
    firstCommand: `flowcyto cell-cycle sample_pi.fcs --dna-channel "PI-A" --json
flowcyto proliferation sample_cfse.fcs --dye-channel "FITC-A" --max-generations 8 --json
flowcyto bead-assay beads.fcs --apc-channel "APC-A" --pe-channel "PE-A" --json`,
    links: [
      { label: 'Specialized Assays Guide', href: '/workflows/assays' },
      { label: 'Prism & Notion Export', href: '/export/handoff' },
    ],
  },
  {
    id: 'ai-hpc',
    label: 'Batch Study / AI Assistant → Local MCP + HPC + Notion ELN',
    instrument: 'Multi-donor cohorts, Nextflow/Snakemake, Claude/Codex/Cursor',
    goal: 'Automate QC, stats, figures, and ELN reporting with zero uploads',
    title: 'Local-First AI Copilot & Headless HPC Pipelines',
    summary:
      'Combine deterministic CLI exit codes (0, 3, 4) for HPC/CI with 29 local MCP tools so your paid AI assistant audits panels, drafts comparisons, and publishes Notion ELN reports without ever seeing raw .fcs bytes.',
    orderedGuides: [
      '1. Install MCP configs across your AI apps (flowcyto install-agent --target all)',
      '2. Run batch QC & study analysis with strict JSON outputs and deterministic exit codes',
      '3. Export Prism .pzfx, FlowKit/AnnData, R flowCore scripts, or publish to Notion ELN',
    ],
    firstCommand: `flowcyto analyze *.fcs --workspace study.flowcyto.json --sync --json
flowcyto compare *.fcs --workspace study.flowcyto.json --baseline Healthy --treatment Stimulated --json
flowcyto notion export *.fcs --workspace study.flowcyto.json --out report.md`,
    links: [
      { label: 'Bring Your Own AI (MCP)', href: '/ai/byo-ai' },
      { label: 'CLI & HPC Pipelines', href: '/ai/cli-pipelines' },
      { label: 'Export & Notion ELN', href: '/export/handoff' },
    ],
  },
];

export const VIGNETTE_CATEGORIES: VignetteCategory[] = [
  'All',
  'QC & Gating',
  'Comp & Spectral',
  'CyTOF & High-Dim',
  'Assays & Export',
  'Migration & AI',
];

export const VIGNETTES: Vignette[] = [
  {
    id: 'peacoqc-diagnostics',
    category: 'QC & Gating',
    title: 'PeacoQC Time-Series QC & Panel Diagnostics',
    summary: 'Flag clogged fluidics, pressure bursts, signal drift, and saturated ADC margins before gating.',
    readTime: '4 min',
    modality: 'All modalities',
    thumbSrc: '/media/demo-peacoqc-umap-flowsom-still.webp',
    thumbAlt: 'PeacoQC time-series ribbon and flow-rate diagnostics',
    deepLink: '/workflows/qc-diagnostics',
    deepLinkLabel: 'Open PeacoQC & Diagnostics docs',
    steps: [
      'Segment events along the Time channel into bins and measure robust MAD deviation on log flow rate and peak signal.',
      'Check margin saturation at ADC floor and ceiling alongside spillover condition numbers and SSM hotspots.',
      'Toggle Exclude QC in Studio to mask flagged bins non-destructively, or enforce --min-good 0.85 in CI (exit code 3 on failure).',
    ],
    pitfall:
      'Setting the MAD cutoff below 3 flags normal acquisition jitter; setting it above 14 misses real pressure spikes or air bubbles.',
    codeBySurface: {
      studio: {
        label: 'FlowCyto Studio',
        code: `1. Open sample(s) -> inspect the QC ribbon above the canvas.
2. Toggle "Exclude QC" to mask anomalous time bins non-destructively.
3. Open Panel Diagnostics to review pass/warn/fail margin, SSM, and control checks.`,
      },
      cli: {
        label: 'flowcyto CLI',
        code: `# Gatekeeper for pipelines: exits 3 if goodEventFraction < 0.85
flowcyto qc *.fcs --min-good 0.85 --json

# Full panel health audit (margins, spillover, SSM, transforms, controls)
flowcyto diagnose PBMC_Healthy_Donor1.fcs --controls ./comp_controls --json`,
      },
      python: {
        label: 'Python (subprocess JSON)',
        code: `import json, subprocess

res = subprocess.run(
    ["flowcyto", "qc", "PBMC_Healthy_Donor1.fcs", "--min-good", "0.85", "--json"],
    capture_output=True, text=True, check=False
)
report = json.loads(res.stdout)
sample_qc = report["results"][0]
print(res.returncode, sample_qc["goodEventFraction"], sample_qc["flaggedBinCount"])`,
      },
      r: {
        label: 'R (jsonlite + flowcyto CLI)',
        code: `library(jsonlite)
out <- system2("flowcyto", c("qc", "PBMC_Healthy_Donor1.fcs", "--min-good", "0.85", "--json"), stdout = TRUE)
qc <- fromJSON(paste(out, collapse = "\\n"))
cat(sprintf("Good fraction: %.1f%% (passed=%s)\\n", 100 * qc$results$goodEventFraction[1], qc$results$passed[1]))`,
      },
      mcp: {
        label: 'MCP tool calls',
        code: `[
  { "tool": "qc", "arguments": { "sampleId": "PBMC_Healthy_Donor1", "minGoodFraction": 0.85 } },
  { "tool": "diagnose_panel", "arguments": { "sampleId": "PBMC_Healthy_Donor1" } }
]`,
      },
    },
  },
  {
    id: 'gating-fmo',
    category: 'QC & Gating',
    title: 'Multi-Gate DAG, Offline Auto-Gate & FMO Audits',
    summary: 'Build Polygon, Rectangle, Ellipse, Quadrant, Range, and Boolean hierarchies with <= 1% FMO checks.',
    readTime: '5 min',
    modality: 'Conventional & Spectral',
    thumbSrc: '/media/demo-live-gating-fmo-still.webp',
    thumbAlt: 'Biaxial gating cascade with FMO positivity boundary check',
    deepLink: '/workflows/gating',
    deepLinkLabel: 'Open Gating & FMO docs',
    steps: [
      'Start on FSC-A × SSC-A for lymphocytes and FSC-A × FSC-H for singlets, then drill into lineage and subset plots.',
      'Use offline AI Propose Gates (deterministic, no cloud LLM) or ontology-matched built-in template packs for consistent initial trees.',
      'Audit dim or spreading markers against an FMO control to verify <= 1% leakage past the positivity boundary.',
    ],
    pitfall:
      'Switching display transforms (Logicle vs Arcsinh vs Linear) changes visual layout only; FlowCyto evaluates gates deterministically in gate coordinate space so counts never drift.',
    codeBySurface: {
      studio: {
        label: 'FlowCyto Studio',
        code: `1. Press P (Polygon), R (Rect), E (Ellipse), Q (Quadrant), or G (Range) on canvas.
2. Double-click any gate to drill down; hold Space to peek at parent population.
3. Click "AI Propose Gates" for offline deterministic proposals, then "Apply to Group".`,
      },
      cli: {
        label: 'flowcyto CLI',
        code: `# Propose hierarchical gates and push live to open Desktop Studio
flowcyto gate PBMC_comp.fcs --propose --workspace study.flowcyto.json --sync

# Audit gate boundaries against an FMO control (default <= 1% leakage)
flowcyto gate PBMC_comp.fcs --fmo FMO_CCR7_BV605.fcs --workspace study.flowcyto.json --json

# Apply built-in template pack across a cohort
flowcyto apply-template *.fcs --template pbmc-10color-standard --out ./batch_results`,
      },
      python: {
        label: 'Python (FlowKit handoff)',
        code: `# Export Gating-ML 2.0 XML from CLI:
# flowcyto convert PBMC_comp.fcs --workspace study.flowcyto.json --to gatingml --out study_gatingml.xml
import flowkit as fk

sample = fk.Sample("PBMC_comp.fcs")
g_strategy = fk.parse_gating_xml("study_gatingml.xml")
results = g_strategy.gate_sample(sample)
print(results.report[["gate_name", "count", "relative_percent"]])`,
      },
      r: {
        label: 'R (flowCore handoff)',
        code: `# Generate an R flowCore handoff script directly:
# flowcyto convert PBMC_comp.fcs --workspace study.flowcyto.json --to r-script --out load_study.R
library(flowCore)
ff <- read.FCS("PBMC_comp.fcs", transformation = FALSE, truncate_max_range = FALSE)
summary(ff)`,
      },
      mcp: {
        label: 'MCP tool calls',
        code: `[
  { "tool": "propose_gates", "arguments": { "sampleId": "PBMC_comp" } },
  {
    "tool": "gate",
    "arguments": {
      "action": "check_fmo",
      "sampleId": "PBMC_comp",
      "gateId": "ccr7_pos",
      "fmoSampleId": "FMO_CCR7_BV605",
      "maxFmoLeakagePct": 1.0
    }
  }
]`,
      },
    },
  },
  {
    id: 'comp-ssm',
    category: 'Comp & Spectral',
    title: 'Automatic Spillover & Roederer SSM',
    summary: 'Compute square compensation matrices from single-stain controls and pinpoint spreading hotspots.',
    readTime: '4 min',
    modality: 'Conventional Flow',
    thumbSrc: '/media/screenshot-light.png',
    thumbAlt: 'FlowCyto light mode biaxial scatter and compensation inspection',
    deepLink: '/workflows/compensation',
    deepLinkLabel: 'Open Compensation & SSM docs',
    steps: [
      'Load embedded $SPILLOVER / $COMP keywords automatically, or compute a fresh matrix from bead/cell single-stain controls.',
      'FlowCyto separates positive and negative control peaks in Logicle space to resist bright aggregate outliers and margin spikes.',
      'Inspect the Roederer Spillover Spreading Matrix (SSM) to see where photon shot noise degrades dim marker resolution.',
    ],
    pitfall:
      'Never force a rectangular spectral matrix (e.g., 7×78) through square compensation — FlowCyto rejects misshapen compensation CSVs and routes rectangular panels to SpectralUnmixingModel.',
    codeBySurface: {
      studio: {
        label: 'FlowCyto Studio',
        code: `1. Open Compensation Editor -> choose "Compute from Controls" or load embedded $SPILLOVER.
2. Review matrix condition number and Roederer SSM heatmap for spreading hotspots.
3. Adjust spillover entries interactively with live plot previews (Cmd/Ctrl+Z to undo).`,
      },
      cli: {
        label: 'flowcyto CLI',
        code: `# Compute spillover from single-stain folder and write compensated FCS 3.1
flowcyto compensate sample.fcs \\
  --controls ./comp_controls \\
  --out sample_comp.fcs --json

# Check condition number and top Roederer SSM pairs
flowcyto diagnose sample.fcs --controls ./comp_controls --json`,
      },
      python: {
        label: 'Python (inspect spillover JSON)',
        code: `import json, subprocess

out = subprocess.check_output(
    ["flowcyto", "compensate", "sample.fcs", "--controls", "./comp_controls", "--out", "sample_comp.fcs", "--json"],
    text=True
)
comp = json.loads(out)
print("Condition number:", comp.get("conditionNumber"), "QC:", comp.get("qcStatus"))`,
      },
      r: {
        label: 'R (flowCore apply spillover)',
        code: `library(flowCore)
ff <- read.FCS("sample_comp.fcs", transformation = FALSE, truncate_max_range = FALSE)
spill <- keyword(ff)$"$SPILLOVER"
print(round(spill, 4))`,
      },
      mcp: {
        label: 'MCP tool calls',
        code: `{
  "tool": "compensate",
  "arguments": {
    "sampleId": "PBMC_Healthy_Donor1",
    "unstainedId": "Comp_Unstained",
    "singleStainMap": { "FITC-A": "Comp_FITC", "PE-A": "Comp_PE", "APC-A": "Comp_APC" }
  }
}`,
      },
    },
  },
  {
    id: 'spectral-af',
    category: 'Comp & Spectral',
    title: 'Full-Spectrum Unmixing (OLS / WLS / NNLS + AF)',
    summary: 'Unmix overdetermined 30–78 detector spectra with explicit autofluorescence extraction and RMS residual QC.',
    readTime: '6 min',
    modality: 'Spectral Flow (Aurora / ID7000 / S8)',
    thumbSrc: '/media/demo-spectral-unmixing-af-still.webp',
    thumbAlt: 'Spectral unmixing with autofluorescence endmember and RMS residual reduction',
    deepLink: '/workflows/spectral-unmixing',
    deepLinkLabel: 'Open Spectral Unmixing docs',
    steps: [
      'Supply an unstained control plus single-stain references across all raw detectors (e.g., 64 detectors on 5L Aurora or 78 on BD FACSDiscover S8).',
      'Start with OLS + --autofluorescence: it runs at ~39,206 ev/s on real 64×42 Aurora data and preserves natural negative spread around zero.',
      'Compare per-event RMS residuals to spot unmodeled second AF populations, tandem degradation, or control mismatches.',
    ],
    pitfall:
      'Lawson-Hanson NNLS clamps negative noise to 0, distorting negative-population spread and MFI; WLS is ~17× slower per event than OLS on 64×42 matrices, so benchmark OLS first.',
    codeBySurface: {
      studio: {
        label: 'FlowCyto Studio',
        code: `1. Load raw spectral .fcs + unstained and single-stain reference controls.
2. Open Spectral Unmixing -> select OLS (default), WLS, or NNLS.
3. Toggle "Extract Autofluorescence (AF)" and inspect per-event RMS residual histogram.`,
      },
      cli: {
        label: 'flowcyto CLI',
        code: `# Fast OLS default with Autofluorescence endmember extraction
flowcyto unmix aurora_sample.fcs \\
  --controls ./spectral_refs \\
  --method ols \\
  --autofluorescence \\
  --out aurora_unmixed.fcs --json`,
      },
      python: {
        label: 'Python (audit RMS residual)',
        code: `import json, subprocess

out = subprocess.check_output([
    "flowcyto", "unmix", "aurora_sample.fcs",
    "--controls", "./spectral_refs",
    "--method", "ols", "--autofluorescence",
    "--out", "aurora_unmixed.fcs", "--json"
], text=True)
res = json.loads(out)
print("Mean RMS residual:", res.get("meanRmsResidual"), "Condition #:", res.get("conditionNumber"))`,
      },
      r: {
        label: 'R (read unmixed FCS 3.1)',
        code: `library(flowCore)
ff <- read.FCS("aurora_unmixed.fcs", transformation = FALSE, truncate_max_range = FALSE)
colnames(ff) # Includes extracted Autofluorescence + fluorophore channels`,
      },
      mcp: {
        label: 'MCP tool calls',
        code: `{
  "tool": "unmix",
  "arguments": {
    "sampleId": "Spectral_Aurora_PBMC",
    "unstainedId": "Spectral_Unstained",
    "singleStainMap": { "FITC": "Ref_FITC", "PE": "Ref_PE", "APC": "Ref_APC" },
    "method": "ols",
    "includeAutofluorescence": true
  }
}`,
      },
    },
  },
  {
    id: 'cytof-cleanup',
    category: 'CyTOF & High-Dim',
    title: 'Mass Cytometry (CyTOF) Arcsinh & Cleanup',
    summary: 'Auto-detect metal isotopes, apply Arcsinh(cofactor = 5), and clean DNA / Event_length / Cisplatin.',
    readTime: '4 min',
    modality: 'Mass Cytometry (Helios CyTOF)',
    thumbSrc: '/media/screenshot-dark.png',
    thumbAlt: 'Dark mode workspace ready for CyTOF Arcsinh cleanup and gating',
    deepLink: '/workflows/cytof',
    deepLinkLabel: 'Open Mass Cytometry docs',
    steps: [
      'Open Helios .fcs files: FlowCyto recognizes metal tags (Ir191, Ir193, Pt195, Event_length) and automatically sets Arcsinh(cofactor = 5).',
      'Skip fluorescence compensation and apply DNA intercalator (Ir191/Ir193) vs Event_length gates to strip beads, debris, and doublets.',
      'Exclude dead cells via Pt195 Cisplatin, then continue straight to CytoNorm batch alignment or cohort UMAP/FlowSOM.',
    ],
    pitfall:
      'Fluorescence cofactors (150–200) crush CyTOF ion counts toward zero, while CyTOF cofactor 5 splits fluorescence negative peaks into artificial bimodality.',
    codeBySurface: {
      studio: {
        label: 'FlowCyto Studio',
        code: `1. Drop Helios CyTOF .fcs files -> modality auto-switches to CyTOF (Arcsinh / 5).
2. Apply built-in CyTOF cleanup gates (Ir191/Ir193 DNA vs Event_length, Pt195 live).
3. Switch to High-Dim Explorer for UMAP, FlowSOM, and marker heatmaps.`,
      },
      cli: {
        label: 'flowcyto CLI',
        code: `# Verify CyTOF modality detection and isotope channel metadata
flowcyto inspect helios_sample.fcs --json

# Run cleanup + high-dim UMAP and FlowSOM directly
flowcyto dimred helios_sample.fcs --method umap --json
flowcyto dimred helios_sample.fcs --method flowsom --json`,
      },
      python: {
        label: 'Python (AnnData / Scanpy handoff)',
        code: `# Export cleaned CyTOF matrix for Scanpy / scverse
# flowcyto convert helios_sample.fcs --to anndata --out ./cytof_anndata
# (cd ./cytof_anndata && python3 export_anndata.py)
import anndata as ad
import numpy as np

adata = ad.read_h5ad("./cytof_anndata/helios_sample.h5ad")
adata.layers["arcsinh5"] = np.arcsinh(adata.X / 5.0)`,
      },
      r: {
        label: 'R (CATALYST / flowCore)',
        code: `library(flowCore)
ff <- read.FCS("helios_sample.fcs", transformation = FALSE, truncate_max_range = FALSE)
exprs(ff) <- asinh(exprs(ff) / 5)`,
      },
      mcp: {
        label: 'MCP tool calls',
        code: `[
  { "tool": "inspect", "arguments": { "sampleId": "Helios_CyTOF_Sample1" } },
  { "tool": "propose_gates", "arguments": { "sampleId": "Helios_CyTOF_Sample1" } }
]`,
      },
    },
  },
  {
    id: 'cohort-highdim',
    category: 'CyTOF & High-Dim',
    title: 'Cohort UMAP, Persistent FlowSOM & CytoNorm',
    summary: 'Concatenate multi-donor studies, align batches with PCHIP splines, and save 0-drift FlowSOM codebooks.',
    readTime: '6 min',
    modality: 'High-Parameter & Multi-Batch',
    thumbSrc: '/media/demo-peacoqc-umap-flowsom-still.webp',
    thumbAlt: 'Cohort UMAP embedding and FlowSOM metacluster mapping',
    deepLink: '/workflows/high-dim',
    deepLinkLabel: 'Open High-Dim & CytoNorm docs',
    steps: [
      'Align multi-batch channel shifts first using CytoNorm anchor/bridge controls (95–99% Wasserstein-1D EMD reduction on held-out benchmarks).',
      'Concatenate equal or proportional seeded subsamples across donors and run deterministic NN-Descent UMAP + Leiden or FlowSOM.',
      'Persist FlowSOM codebooks inside .flowcyto.json so reloaded or new samples project with 0-event drift, then test donor-level DA/DS.',
    ],
    pitfall:
      'Cells are not biological replicates: aggregate cluster frequencies to donor level and confirm sample conditions before running inferential DA/DS tests.',
    codeBySurface: {
      studio: {
        label: 'FlowCyto Studio',
        code: `1. Tag sample condition, donor, and batch in Study Metadata.
2. Open High-Dim -> enable Concatenated Cohort Mode -> run UMAP + FlowSOM.
3. Toggle Split-by-Condition WebGL2 facets and inspect DA/DS BH-FDR q-values.`,
      },
      cli: {
        label: 'flowcyto CLI',
        code: `# 1. CytoNorm multi-batch spline alignment from anchor controls
flowcyto batch-norm *.fcs \\
  --anchors batch1=Anchor_B1.fcs,batch2=Anchor_B2.fcs \\
  --clusters 5 --out-dir ./normalized --json

# 2. Concatenated cohort UMAP + FlowSOM with persisted codebook
flowcyto cohort-dimred ./normalized/*.fcs \\
  --workspace study.flowcyto.json \\
  --events-per-sample 2000 --method umap --cluster flowsom \\
  --baseline Healthy --treatment Stimulated \\
  --save-codebook study.flowcyto.json --out cohort_dimred.json --json`,
      },
      python: {
        label: 'Python (parse cohort JSON)',
        code: `import json

with open("cohort_dimred.json") as f:
    res = json.load(f)
for idx, (label, size) in enumerate(zip(res["clusterLabels"], res["clusterSizes"]), start=1):
    print(idx, label, size)`,
      },
      r: {
        label: 'R (downstream diffcyt / ggplot2)',
        code: `library(jsonlite)
cohort <- fromJSON("cohort_dimred.json")
head(cohort$differentialAbundance)`,
      },
      mcp: {
        label: 'MCP tool calls',
        code: `[
  {
    "tool": "batch_normalize",
    "arguments": {
      "anchorBatchMap": { "batch1": "Anchor_B1.fcs", "batch2": "Anchor_B2.fcs" },
      "numClusters": 5
    }
  },
  {
    "tool": "cohort_highdim",
    "arguments": {
      "embeddingMethod": "umap",
      "clusterMethod": "flowsom",
      "eventsPerSample": 2000
    }
  }
]`,
      },
    },
  },
  {
    id: 'specialized-assays',
    category: 'Assays & Export',
    title: 'DNA Cell Cycle, CFSE Proliferation & Multiplex Beads',
    summary: 'Fit broadened-polynomial DNA phases, Roederer 2011 division indices, and 4PL cytokine curves.',
    readTime: '4 min',
    modality: 'Quantitative Assays',
    thumbSrc: '/media/screenshot-light.png',
    thumbAlt: 'Stats and Assays panel in FlowCyto Studio',
    deepLink: '/workflows/assays',
    deepLinkLabel: 'Open Specialized Assays docs',
    steps: [
      'Gate intact singlets first (doublets inflate the G2/M peak in DNA cell-cycle fits and blur CFSE generations).',
      'Choose DNA Cell Cycle (G0/G1, S, G2/M, G2/G1 ratio, CV_G1), CFSE Proliferation (Division, Proliferation, Expansion & Replication Indices), or Multiplex Bead 4PL.',
      'Export summary tables straight to GraphPad Prism .pzfx or CSV.',
    ],
    pitfall:
      'Always acquire DNA dyes (PI, DAPI, 7-AAD) on a linear scale and exclude doublets on DNA-A vs DNA-W/H before fitting cell-cycle compartments.',
    codeBySurface: {
      studio: {
        label: 'FlowCyto Studio',
        code: `1. Gate singlets on the Canvas tab.
2. Open Stats & Assays -> select Cell Cycle, CFSE Proliferation, or Bead Assay.
3. Pick the target dye/bead channels and export summary tables to .pzfx or CSV.`,
      },
      cli: {
        label: 'flowcyto CLI',
        code: `# DNA cell cycle fit (%G0/G1, %S, %G2/M, G2/G1 ratio)
flowcyto cell-cycle pi_sample.fcs --dna-channel "PI-A" --json

# CFSE/CTV halving generations (Roederer 2011 indices)
flowcyto proliferation cfse_sample.fcs --dye-channel "FITC-A" --max-generations 8 --json

# Multiplex bead assay (LEGENDplex / CBA + 4PL)
flowcyto bead-assay beads.fcs --apc-channel "APC-A" --pe-channel "PE-A" --json`,
      },
      python: {
        label: 'Python (extract cell-cycle metrics)',
        code: `import json, subprocess

fit = json.loads(subprocess.check_output(
    ["flowcyto", "cell-cycle", "pi_sample.fcs", "--dna-channel", "PI-A", "--json"],
    text=True
))
print(f"G0/G1={fit['pctG0G1']:.1f}%  S={fit['pctS']:.1f}%  G2/M={fit['pctG2M']:.1f}%")`,
      },
      r: {
        label: 'R (collect CFSE indices)',
        code: `library(jsonlite)
raw <- system2("flowcyto", c("proliferation", "cfse_sample.fcs", "--dye-channel", "FITC-A", "--json"), stdout = TRUE)
cfse <- fromJSON(paste(raw, collapse = "\\n"))
cat("Division index:", cfse$divisionIndex, "Proliferation index:", cfse$proliferationIndex, "\\n")`,
      },
      mcp: {
        label: 'MCP tool calls',
        code: `[
  { "tool": "cell_cycle", "arguments": { "sampleId": "PI_Sample", "dnaChannel": "PI-A" } },
  { "tool": "proliferation", "arguments": { "sampleId": "CFSE_Sample", "dyeChannel": "FITC-A" } },
  { "tool": "bead_assay", "arguments": { "sampleId": "Bead_Sample", "apcChannel": "APC-A", "peChannel": "PE-A" } }
]`,
      },
    },
  },
  {
    id: 'wsp-migration',
    category: 'Migration & AI',
    title: 'FlowJo .wsp Migration & SHA-256 Reproducibility',
    summary: 'Convert legacy FlowJo workspaces, run the 5-check parity protocol, and lock SHA-256 hashes.',
    readTime: '5 min',
    modality: 'Interop & Reproducibility',
    thumbSrc: '/media/demo-wsp-migration-verify-still.webp',
    thumbAlt: 'FlowJo .wsp migration and flowcyto verify SHA-256 audit',
    deepLink: '/ai/reproducibility',
    deepLinkLabel: 'Open Reproducibility docs',
    steps: [
      'Convert legacy.wsp (or .xit, .acs, Gating-ML 2.0) into a human-readable .flowcyto.json workspace.',
      'Run flowcyto verify across 3+ repeats to lock fileSha256, datasetSha256, and canonical recipeSha256 with 0-event drift.',
      'Check 3–5 representative samples against FlowJo exports and investigate any gate differing by > 0.1% or > 2 events.',
    ],
    pitfall:
      'Most FlowJo parity differences trace to Logicle width-basis W, Comp- channel prefixes, or $TIMESTEP Time gates — inspect those first before adjusting vertices.',
    codeBySurface: {
      studio: {
        label: 'FlowCyto Studio',
        code: `1. Drop legacy .wsp + matching .fcs files directly into FlowCyto Studio.
2. Save as canonical .flowcyto.json (Cmd/Ctrl+S).
3. Export population CSV and verify parity on 3-5 representative samples.`,
      },
      cli: {
        label: 'flowcyto CLI',
        code: `# Migrate FlowJo .wsp to canonical .flowcyto.json
flowcyto migrate legacy.wsp --out study.flowcyto.json

# Cryptographic 0-event-drift audit (exits 4 on any mismatch)
flowcyto verify *.fcs --workspace study.flowcyto.json --repeats 3 --json

# Enable semantic Git diffs for .fcs headers & .flowcyto.json
flowcyto git-init .`,
      },
      python: {
        label: 'Python (CI verify assertion)',
        code: `import json, subprocess

res = subprocess.run(
    ["flowcyto", "verify", "Donor1.fcs", "--workspace", "study.flowcyto.json", "--repeats", "3", "--json"],
    capture_output=True, text=True, check=False
)
assert res.returncode == 0, f"Reproducibility drift detected (exit {res.returncode})"
audit = json.loads(res.stdout)
print("recipeSha256:", audit["results"][0]["recipeSha256"])`,
      },
      r: {
        label: 'R (record recipe hash in report)',
        code: `library(jsonlite)
out <- system2("flowcyto", c("verify", "Donor1.fcs", "--workspace", "study.flowcyto.json", "--repeats", "3", "--json"), stdout = TRUE)
audit <- fromJSON(paste(out, collapse = "\\n"))
stopifnot(isTRUE(audit$passed))
cat("Verified recipeSha256:", audit$results$recipeSha256[1], "\\n")`,
      },
      mcp: {
        label: 'MCP tool calls',
        code: `[
  { "tool": "migrate", "arguments": { "filePath": "legacy.wsp" } },
  { "tool": "verify_reproducibility", "arguments": { "repeats": 3 } }
]`,
      },
    },
  },
  {
    id: 'cli-hpc-pipelines',
    category: 'Migration & AI',
    title: 'Headless CLI & HPC Batch Pipelines',
    summary: 'Run deterministic study analysis, cohort comparisons, and Prism exports in Slurm, Nextflow, or CI.',
    readTime: '5 min',
    modality: 'CLI & HPC Automation',
    thumbSrc: '/media/screenshot-dark.png',
    thumbAlt: 'Headless CLI pipeline synced with FlowCyto Studio',
    deepLink: '/ai/cli-pipelines',
    deepLinkLabel: 'Open CLI & HPC docs',
    steps: [
      'Every GUI action maps to a headless flowcyto subcommand with strict --json output on stdout and diagnostics on stderr.',
      'Use deterministic exit codes (0 = pass, 3 = QC fail, 4 = verify drift) to guard Nextflow, Snakemake, or Slurm steps.',
      'Pass --sync when developing locally to watch live results appear in an open Desktop or local Web Studio window.',
    ],
    pitfall:
      'Remember to confirm sample conditions and donor mappings explicitly in metadata before trusting cohort inferential p-values.',
    codeBySurface: {
      studio: {
        label: 'Studio + Live CLI --sync',
        code: `1. Open FlowCyto Desktop (or local npm run dev:web on http://localhost:5173).
2. Run any flowcyto CLI command with --sync to stream live updates over ws://127.0.0.1:47831.
3. Inspect the resulting plots visually and press Cmd/Ctrl+Z if you want to revert.`,
      },
      cli: {
        label: 'flowcyto CLI',
        code: `# One-shot cohort analysis + live Studio sync
flowcyto analyze *.fcs --workspace study.flowcyto.json --sync --json

# Cohort differential statistics (Welch/paired/ANOVA + BH FDR)
flowcyto compare *.fcs --workspace study.flowcyto.json \\
  --baseline Healthy --treatment Stimulated --json

# Direct GraphPad Prism .pzfx export
flowcyto stats *.fcs --workspace study.flowcyto.json --format prism > summary.pzfx`,
      },
      python: {
        label: 'Python (batch stats table)',
        code: `import io, subprocess
import pandas as pd

csv_text = subprocess.check_output(
    ["flowcyto", "stats", "Donor1.fcs", "Donor2.fcs", "--workspace", "study.flowcyto.json", "--format", "csv"],
    text=True
)
df = pd.read_csv(io.StringIO(csv_text))
print(df.head())`,
      },
      r: {
        label: 'R (read stats CSV directly)',
        code: `csv_lines <- system2(
  "flowcyto",
  c("stats", "Donor1.fcs", "Donor2.fcs", "--workspace", "study.flowcyto.json", "--format", "csv"),
  stdout = TRUE
)
df <- read.csv(text = paste(csv_lines, collapse = "\\n"))
head(df)`,
      },
      mcp: {
        label: 'MCP tool calls',
        code: `[
  { "tool": "analyze_study", "arguments": { "minGoodFraction": 0.85 } },
  {
    "tool": "cohort_stats",
    "arguments": {
      "design": "two-group-unpaired",
      "baselineCondition": "Healthy",
      "treatmentCondition": "Stimulated",
      "designSource": "user_confirmed"
    }
  }
]`,
      },
    },
  },
  {
    id: 'mcp-export-notion',
    category: 'Assays & Export',
    title: 'BYO AI (MCP), Publication Figures & Notion ELN',
    summary: 'Connect 9 AI apps with zero API keys, render vector SVG/PDF plots, and publish ELN reports to Notion.',
    readTime: '5 min',
    modality: 'AI Copilot & Reporting',
    thumbSrc: '/media/flowcyto-launch-reel.webp',
    thumbAlt: 'FlowCyto Studio publication figures and Notion ELN handoff',
    deepLink: '/export/handoff',
    deepLinkLabel: 'Open Export & Notion ELN docs',
    steps: [
      'Connect Claude Desktop/Code, ChatGPT, Codex, Cursor, Gemini CLI, Windsurf, VS Code, or Antigravity via local MCP — zero extra AI billing.',
      'Generate editable vector SVG or PDF 1.4 figures, GraphPad Prism .pzfx files, and Python FlowKit / R flowCore scripts.',
      'Export Notion Markdown with zero credentials, or publish pages with 512×512 PNG plot uploads using NOTION_TOKEN from your environment.',
    ],
    pitfall:
      'Never pass raw Notion secrets in tool arguments or commit tokens; always export NOTION_TOKEN in your shell environment. Toggle Strict Offline Mode in Desktop AI Hub when air-gapped.',
    codeBySurface: {
      studio: {
        label: 'FlowCyto Studio',
        code: `1. Open AI Hub -> pick your AI app (or All 9 Apps) -> click Connect.
2. Open Layout -> export vector SVG, PDF 1.4, PNG, Prism .pzfx, or Python/R scripts.
3. Use Export -> Notion Markdown (offline) or publish directly with NOTION_TOKEN.`,
      },
      cli: {
        label: 'flowcyto CLI',
        code: `# Publication vector SVG / PDF plot
flowcyto plot PBMC_comp.fcs --x CD4 --y CD8 --workspace study.flowcyto.json --format svg --out cd4_cd8.svg

# Offline Notion Markdown export (zero credentials)
flowcyto notion export *.fcs --workspace study.flowcyto.json --out report.md

# Publish to Notion with 512x512 PNG plot uploads
export NOTION_TOKEN="ntn_..."
flowcyto notion publish *.fcs --workspace study.flowcyto.json --parent-page <page_id> --plots`,
      },
      python: {
        label: 'Python (schema discovery)',
        code: `import json, subprocess

schema = json.loads(subprocess.check_output(["flowcyto", "schema", "analyze_study"], text=True))
print("Parameters:", schema["inputKeys"])`,
      },
      r: {
        label: 'R (export vector PDF figure)',
        code: `system2("flowcyto", c(
  "plot", "PBMC_comp.fcs", "--x", "CD4", "--y", "CD8",
  "--workspace", "study.flowcyto.json", "--format", "pdf", "--out", "cd4_cd8.pdf"
))`,
      },
      mcp: {
        label: 'MCP tool calls',
        code: `[
  { "tool": "plot", "arguments": { "sampleId": "PBMC_comp", "xChannel": "CD4", "yChannel": "CD8", "format": "svg" } },
  { "tool": "notion_publish", "arguments": { "parentPageId": "<page_id>", "title": "Donor Cohort Summary", "includePlots": true } }
]`,
      },
    },
  },
];

export const GUARDRAIL_PRESETS: GuardrailPreset[] = [
  {
    id: 'standard-pbmc',
    label: 'Recommended PBMC',
    cofactor: 150,
    logicleW: 0.5,
    unmixingMethod: 'ols',
    extractAf: true,
    qcMadCutoff: 6,
    minGoodFraction: 0.85,
    fmoAlpha: 0.01,
  },
  {
    id: 'strict-ci',
    label: 'Strict CI Gate',
    cofactor: 150,
    logicleW: 0.5,
    unmixingMethod: 'wls',
    extractAf: true,
    qcMadCutoff: 5,
    minGoodFraction: 0.92,
    fmoAlpha: 0.005,
  },
  {
    id: 'nnls-diagnostic',
    label: 'NNLS Check (Clamped 0)',
    cofactor: 180,
    logicleW: 0.5,
    unmixingMethod: 'nnls',
    extractAf: true,
    qcMadCutoff: 6,
    minGoodFraction: 0.85,
    fmoAlpha: 0.01,
  },
  {
    id: 'misconfigured',
    label: 'Misconfigured (Demo Traps)',
    cofactor: 15,
    logicleW: 0.08,
    unmixingMethod: 'ols',
    extractAf: false,
    qcMadCutoff: 2.2,
    minGoodFraction: 0.97,
    fmoAlpha: 0.08,
  },
];

export const VALIDATION_PROOFS: ValidationProof[] = [
  {
    id: 'fcs32-mixed',
    title: 'FCS 3.2 mixed-datatype parity (TS & Rust)',
    headline: '440 / 440 exact',
    scope: '418 float + 22 integer channels · 0.0 max abs error',
    detail:
      'Per-channel $PnDATATYPE dispatch verified in both TypeScript and Rust parsers (phase2_post_fix.json: test_a_fcs32_mixed_datatype). Previously 13 integer channels were corrupted; post-fix all 418 float and 22 integer channels match reference values with 0.0 max error.',
    source: 'paper/data/phase2_post_fix.json · test_a_fcs32_mixed_datatype',
  },
  {
    id: 'gatingml-2',
    title: 'ISAC Gating-ML 2.0 conformance & XSD export',
    headline: '80 / 80 exact · F1 1.0',
    scope: '4 / 4 strict XSD exports · orphan gate rejected',
    detail:
      'Errata-corrected ISAC Gating-ML 2.0 suite achieves 80/80 exact event masks (decision accuracy 1.0, mean F1 1.0), 4/4 strict XSD-valid XML exports, and strict rejection of orphan gate references.',
    source: 'paper/data/phase2_post_fix.json · test_b_gatingml_2_0',
  },
  {
    id: 'wsp-parity',
    title: 'FlowJo .wsp parity vs FlowKit & CytoML + 10-sample PBMC',
    headline: 'F1 1.0 / 0.9964 · 190/190',
    scope: '8-color ICS (42 gates) · CytoTrol v9 (46 gates) · PBMC round-trip',
    detail:
      'On 8-color ICS vs FlowKit (42 gates): median F1 = 1.0, mean F1 = 0.999976, max delta = 0.030 pp. On CytoTrol v9 vs CytoML (46 gates): median F1 = 0.996405, max delta = 0.562 pp. On the 10-sample PBMC round-trip benchmark: 190/190 gates keep identical event counts (0-event max drift). Reproducibility audit confirms CLI/MCP parity and rejects corrupted 0xDE or swapped FCS bytes.',
    source: 'paper/data/phase2_post_fix.json · test_c_wsp_and_reproducibility + README.md',
  },
  {
    id: 'spectral-af-rms',
    title: 'Full-spectrum unmixing (+ AF) & BD FACSDiscover S8 (7×78)',
    headline: '−91% to −92% RMS · κ 4.68',
    scope: 'OLS 317.4 → 28.5 (WLS w/o AF: 362) · Aurora 64×42 · S8 7×78',
    detail:
      'Current HEAD on the 16-detector synthetic Aurora fixture achieves −91% to −92% RMS residual reduction across OLS, WLS, and NNLS (OLS 317.4 → 28.5; WLS without AF is 362 after baseline weighting updates — note that validation-benchmark.png predates this WLS refresh). Real 10k Aurora OLS mean RMS = 652.8 (0 unobservable events; all-NaN dropout safely returns NaN). Rectangular BD FACSDiscover S8 7×78 workspaces parse as SpectralUnmixingModel with condition numbers 4.681 and 5.7426 (never truncated to 7×7).',
    source: 'paper/data/phase2_post_fix.json · test_d + pr5_bd_facsdiscover_s8_7x78_spectral',
  },
  {
    id: 'logicle-scaling',
    title: 'Parks/Moore Logicle precision & real 5L Aurora throughput',
    headline: '1.51 × 10⁻¹⁴ · 39.2k ev/s',
    scope: 'Logicle 10k-point check · 2.97M real Aurora events (64×42)',
    detail:
      'Logicle forward/inverse round-trip hits max relative error 1.51 × 10⁻¹⁴ across −10³ to +2.6×10⁵. On real 5-laser Cytek Aurora Tube_005.fcs (2,965,560 events, 64 detectors × 42 endmembers, single-threaded JS), OLS + AF sustains ~39,206 ev/s (75.6 s total; ~2.6 × 10⁻⁸ Frobenius parity vs 64-bit SciPy), while WLS runs ~2,331 ev/s and NNLS ~2,192 ev/s.',
    source: 'docs/ai/reproducibility.md · run-validation-benchmark.mjs',
  },
];

export const WHEN_ELSE_ROWS: WhenElseRow[] = [
  {
    situation: 'You need live CLI / MCP studio updates from the hosted Web app',
    caveat:
      'Browsers block HTTPS pages from connecting to ws://127.0.0.1:47831 (mixed-content security), so the hosted GitHub Pages Web Studio cannot receive live --sync updates.',
    alternative: 'Use the native FlowCyto Desktop App or run local Web Studio (npm run dev:web at http://localhost:5173).',
  },
  {
    situation: 'Clinical diagnosis, patient care, or regulated GxP sign-off',
    caveat:
      'FlowCyto is MIT open-source Research Use Only (RUO) software. It is not a medical device and does not ship 21 CFR Part 11 or ISO 27001 clinical certification.',
    alternative: 'Use validated clinical diagnostic software or certified GxP enterprise suites for patient-facing workflows.',
  },
  {
    situation: 'Migrating an active FlowJo study mid-manuscript',
    caveat:
      'Small gate differences can arise from Logicle width-basis W, Comp- channel prefixes, or $TIMESTEP Time gates. Do not swap engines blindly without checking.',
    alternative: 'Compare 3–5 representative samples against FlowJo exports first; inspect any gate differing by > 0.1% or > 2 events.',
  },
  {
    situation: '96-well plate heatmaps & nested mixed-model statistics in browser',
    caveat: 'FlowCyto focuses on study cohorts, Welch/paired/nonparametric/ANOVA + BH FDR, and Prism .pzfx export rather than interactive 96-well plate painting.',
    alternative: 'FlowMate (MIT, browser-only) excels at 96-well plate maps, live plate heatmaps, and nested mixed models.',
  },
  {
    situation: 'Lightweight Python/Qt teaching GUI with direct .npy/.mat raw export',
    caveat: 'FlowCyto exports AnnData/FlowKit, R flowCore, CSV, and FCS 3.1 rather than raw MATLAB .mat binaries.',
    alternative: 'EasyFlowQ (MIT, PLoS One 2024) offers a compact PySide6 desktop GUI with direct .npy/.npz/.mat export.',
  },
  {
    situation: 'Cloud multi-user collaboration with 30+ specialized ML algorithms',
    caveat: 'FlowCyto is strictly local-first (zero cloud uploads) and provides deterministic PCA, UMAP, FlowSOM, Leiden, and CytoNorm.',
    alternative: 'OMIQ (commercial SaaS) provides cloud-hosted workspaces with opt-SNE, PhenoGraph, PARC, and AdaptiGate.',
  },
];

export const MIGRATION_ROWS: MigrationRow[] = [
  {
    tool: 'FlowJo (.wsp)',
    strengths: 'Industry standard GUI, mature workspace ecosystem, commercial plugins.',
    flowcytoPath: 'flowcyto migrate legacy.wsp --out study.flowcyto.json + flowcyto verify --repeats 3',
    watchOut: 'Verify 3–5 samples for Logicle W, Comp- channel prefixes, and $TIMESTEP Time gates.',
  },
  {
    tool: 'Cytobank / OMIQ',
    strengths: 'Cloud-hosted team collaboration, 30+ ML algorithms (opt-SNE, PARC, PhenoGraph).',
    flowcytoPath: 'Export FCS + Gating-ML 2.0 / CSV, migrate into local .flowcyto.json, run local cohort-dimred & CytoNorm.',
    watchOut: 'FlowCyto keeps all raw .fcs files local (no cloud server); share .flowcyto.json via Git.',
  },
  {
    tool: 'R flowCore / Bioconductor',
    strengths: 'Full Bioconductor scripting ecosystem (CATALYST, diffcyt, PeacoQC, flowWorkspace).',
    flowcytoPath: 'Use FlowCyto for interactive gating/QC, then flowcyto convert --to r-script or read flowcyto stats CSV.',
    watchOut: 'Confirm Arcsinh cofactor (5 for CyTOF vs 150 for fluorescence) matches your R scripts.',
  },
  {
    tool: 'FlowMate / EasyFlowQ / Floreada',
    strengths: 'Strong free/MIT conventional tools (plate maps in FlowMate, Qt/.mat in EasyFlowQ, web utilities in Floreada).',
    flowcytoPath: 'Import shared FCS 2.0–3.2, .acs, or Gating-ML 2.0 XML directly into FlowCyto Desktop, Web, CLI, or MCP.',
    watchOut: 'Floreada.io is free but proprietary/closed-source; FlowCyto, FlowMate, and EasyFlowQ are MIT.',
  },
];

export const REFERENCE_ITEMS: ReferenceItem[] = [
  // CLI Commands (27 real commands from packages/cli/src/commands.ts)
  { id: 'cli-inspect', tab: 'cli', key: 'flowcyto inspect <file-or-dir>', badge: 'CLI', description: 'Inspect FCS/LMD/ACS headers, channels, modality, spillover, and optional --ascii density plot.' },
  { id: 'cli-qc', tab: 'cli', key: 'flowcyto qc <files...>', badge: 'Exit 3 fail', description: 'PeacoQC time-series QC over flow rate, signal drift, and margins (--min-good 0.85, exits 3 on fail).' },
  { id: 'cli-compensate', tab: 'cli', key: 'flowcyto compensate <sample>', badge: 'CLI', description: 'Compute spillover from --controls <dir> or apply --matrix <file> / embedded $SPILLOVER.' },
  { id: 'cli-unmix', tab: 'cli', key: 'flowcyto unmix <sample>', badge: 'Spectral', description: 'Full-spectrum OLS, WLS, or NNLS unmixing (--controls <dir> --method ols --autofluorescence).' },
  { id: 'cli-gate', tab: 'cli', key: 'flowcyto gate <sample>', badge: 'CLI', description: 'Propose (--propose), add, evaluate gates, or audit FMO boundary leakage (--fmo <file>).' },
  { id: 'cli-analyze', tab: 'cli', key: 'flowcyto analyze <files...>', badge: 'Pipeline', description: 'One-shot study pipeline: QC, compensation, gating, FMO audit, cohort comparison, diagnostics.' },
  { id: 'cli-compare', tab: 'cli', key: 'flowcyto compare <files...>', badge: 'Stats', description: 'Compare conditions with Welch/paired t, Mann-Whitney/Wilcoxon, ANOVA (Tukey/Dunnett), Kruskal-Wallis + BH FDR.' },
  { id: 'cli-diagnose', tab: 'cli', key: 'flowcyto diagnose <sample>', badge: 'QC', description: 'Audit detector margin clipping, spillover condition number, Roederer SSM hotspots, transforms, and controls.' },
  { id: 'cli-apply-template', tab: 'cli', key: 'flowcyto apply-template <files...>', badge: 'Batch', description: 'Headless batch template pipeline (--template <id|json> --out <dir> [--raw]) with ontology matching.' },
  { id: 'cli-stats', tab: 'cli', key: 'flowcyto stats <files...>', badge: 'Export', description: 'Export hierarchical population stats (--format table|csv|tsv|prism|json [--raw]).' },
  { id: 'cli-dimred', tab: 'cli', key: 'flowcyto dimred <sample>', badge: 'High-Dim', description: 'Single-sample deterministic PCA, UMAP, FlowSOM, or Leiden (--method pca|umap|flowsom|leiden).' },
  { id: 'cli-cohort-dimred', tab: 'cli', key: 'flowcyto cohort-dimred <files...>', badge: 'High-Dim', description: 'Concatenated multi-sample UMAP/PCA + FlowSOM/Leiden with --save-codebook <ws> for 0-drift reload.' },
  { id: 'cli-batch-norm', tab: 'cli', key: 'flowcyto batch-norm <files...>', badge: 'CytoNorm', description: 'CytoNorm PCHIP quantile-spline batch alignment (--anchors batch1=file,... --clusters 5 --out-dir <dir>).' },
  { id: 'cli-cell-cycle', tab: 'cli', key: 'flowcyto cell-cycle <sample>', badge: 'Assay', description: 'Broadened-polynomial DNA cell-cycle fit (--dna-channel <ch> [--gate <id>]): %G0/G1, %S, %G2/M, G2/G1.' },
  { id: 'cli-proliferation', tab: 'cli', key: 'flowcyto proliferation <sample>', badge: 'Assay', description: 'CFSE/CTV generation proliferation model (--dye-channel <ch> [--max-generations <n>]).' },
  { id: 'cli-bead-assay', tab: 'cli', key: 'flowcyto bead-assay <sample>', badge: 'Assay', description: 'Multiplex cytokine bead assay (--apc-channel <ch> --pe-channel <ch>) with 4PL curve interpolation.' },
  { id: 'cli-plot', tab: 'cli', key: 'flowcyto plot <sample>', badge: 'Figure', description: 'Render vector SVG, PDF 1.4, PNG, or terminal ASCII plot (--x <ch> [--y <ch>] --format svg|png|pdf|ascii).' },
  { id: 'cli-convert', tab: 'cli', key: 'flowcyto convert <input>', badge: 'Interop', description: 'Convert to fcs31, csv, anndata, r-script, wsp, gatingml, or acs.' },
  { id: 'cli-migrate', tab: 'cli', key: 'flowcyto migrate <input>', badge: 'Interop', description: 'Migrate FlowJo .wsp, CytExpert .xit, Gating-ML, or matrices into canonical .flowcyto.json.' },
  { id: 'cli-diff', tab: 'cli', key: 'flowcyto diff <a> <b>', badge: 'Diff', description: 'Semantic structural diff between two FCS files or two .flowcyto.json workspaces.' },
  { id: 'cli-verify', tab: 'cli', key: 'flowcyto verify <files...>', badge: 'Exit 4 fail', description: 'Cryptographic SHA-256 + 0-event drift audit across repeated runs, JSON, and Gating-ML 2.0 round-trips.' },
  { id: 'cli-notion', tab: 'cli', key: 'flowcyto notion <export|publish>', badge: 'ELN', description: 'Export offline Notion Markdown or publish rich ELN pages with 512×512 PNG plots via NOTION_TOKEN.' },
  { id: 'cli-schema', tab: 'cli', key: 'flowcyto schema [tool]', badge: 'AI', description: 'Print machine-readable JSON Schemas and flags for any FlowCyto tool.' },
  { id: 'cli-mcp', tab: 'cli', key: 'flowcyto mcp', badge: 'AI', description: 'Launch the FlowCyto MCP server over STDIO or origin-hardened Streamable HTTP (--http --port 47832).' },
  { id: 'cli-git-init', tab: 'cli', key: 'flowcyto git-init [dir]', badge: 'Git', description: 'Configure .gitattributes and Git semantic diff drivers for .fcs and .flowcyto.json files.' },
  { id: 'cli-init-agent', tab: 'cli', key: 'flowcyto init-agent [dir]', badge: 'AI', description: 'Generate SKILL.md and AGENTS.md workspace guides for local AI coding assistants.' },
  { id: 'cli-install-agent', tab: 'cli', key: 'flowcyto install-agent', badge: 'AI', description: 'Register flowcyto-mcp across 9 supported AI clients with automatic .bak backups.' },

  // MCP Tools (all 29 tools: 24 CYTO_TOOLS + 5 WORKSPACE_TOOLS)
  { id: 'mcp-inspect', tab: 'mcp', key: 'inspect', badge: 'Core', description: 'Inspect FCS version, modality, event count, channels, embedded spillover, keywords, and optional ASCII plot.' },
  { id: 'mcp-qc', tab: 'mcp', key: 'qc', badge: 'Core', description: 'Run PeacoQC time-series QC (KDE peaks, Isolation Tree + spline MAD drift, margin and flow-rate fault checks).' },
  { id: 'mcp-compensate', tab: 'mcp', key: 'compensate', badge: 'Core', description: 'Compute spillover matrix from single-stain controls or apply embedded $SPILLOVER.' },
  { id: 'mcp-unmix', tab: 'mcp', key: 'unmix', badge: 'Core', description: 'Extract full-spectrum signatures (optional AF endmember) and unmix via OLS, WLS, or Lawson-Hanson NNLS.' },
  { id: 'mcp-gate', tab: 'mcp', key: 'gate', badge: 'Core', description: 'Add, update, remove, evaluate gates in the hierarchical DAG, or audit boundaries against an FMO control.' },
  { id: 'mcp-propose-gates', tab: 'mcp', key: 'propose_gates', badge: 'Core', description: 'Propose modality-aware hierarchical gating strategies offline with confidence scores and rationale.' },
  { id: 'mcp-apply-template', tab: 'mcp', key: 'apply_template', badge: 'Core', description: 'Apply built-in or workspace gating template packs with ontology-based channel matching.' },
  { id: 'mcp-stats', tab: 'mcp', key: 'stats', badge: 'Core', description: 'Compute count, % parent, % total, MFI, gMFI, median, rSD, CV, rCV, or export osi-handoff-v2 tables.' },
  { id: 'mcp-dimred', tab: 'mcp', key: 'dimred', badge: 'Core', description: 'Deterministic PCA, UMAP, FlowSOM, or Leiden clustering with cluster × marker heatmaps.' },
  { id: 'mcp-cell-cycle', tab: 'mcp', key: 'cell_cycle', badge: 'Core', description: 'Fit broadened-polynomial DNA cell-cycle model (%G0/G1, %S, %G2/M, G2/G1 ratio, CV_G1).' },
  { id: 'mcp-proliferation', tab: 'mcp', key: 'proliferation', badge: 'Core', description: 'Fit CFSE/CTV halving generations and compute Roederer 2011 proliferation indices.' },
  { id: 'mcp-bead-assay', tab: 'mcp', key: 'bead_assay', badge: 'Core', description: 'Cluster multiplex cytokine beads (LEGENDplex/CBA) and interpolate 4PL standard curves.' },
  { id: 'mcp-plot', tab: 'mcp', key: 'plot', badge: 'Core', description: 'Render publication vector SVG, PDF 1.4, 512×512 PNG, or ASCII density plots.' },
  { id: 'mcp-convert', tab: 'mcp', key: 'convert', badge: 'Core', description: 'Export FCS 3.1, CSV, Python AnnData/FlowKit, R flowCore script, .wsp, Gating-ML 2.0, or .acs.' },
  { id: 'mcp-migrate', tab: 'mcp', key: 'migrate', badge: 'Core', description: 'Migrate FlowJo .wsp, CytExpert .xit, .acs, Gating-ML 2.0, FCS Express, Cytobank, or OMIQ artifacts.' },
  { id: 'mcp-diff', tab: 'mcp', key: 'diff', badge: 'Core', description: 'Semantic structural diff between two FCS files or two .flowcyto.json workspaces.' },
  { id: 'mcp-analyze-study', tab: 'mcp', key: 'analyze_study', badge: 'Core', description: 'End-to-end automated study pipeline: modality, PeacoQC, comp, gating, FMO audit, comparison, diagnostics.' },
  { id: 'mcp-compare-samples', tab: 'mcp', key: 'compare_samples', badge: 'Core', description: 'Compare population frequencies, log2 fold-changes, MFI ratios, and Welch t-test p-values across groups.' },
  { id: 'mcp-diagnose-panel', tab: 'mcp', key: 'diagnose_panel', badge: 'Core', description: 'Audit detector margin saturation, spillover condition number, SSM hotspots, transforms, and FMO coverage.' },
  { id: 'mcp-notion-export', tab: 'mcp', key: 'notion_export', badge: 'Core', description: 'Generate structured Notion ELN Markdown and validated API block payloads.' },
  { id: 'mcp-verify', tab: 'mcp', key: 'verify_reproducibility', badge: 'Core', description: 'Compute SHA-256 dataset and gate-recipe hashes and verify 0-event drift across repeats and round-trips.' },
  { id: 'mcp-cohort-highdim', tab: 'mcp', key: 'cohort_highdim', badge: 'Core', description: 'Concatenated cohort UMAP/PCA + FlowSOM/Leiden with reusable codebooks and donor-level DA/DS.' },
  { id: 'mcp-batch-norm', tab: 'mcp', key: 'batch_normalize', badge: 'Core', description: 'Fit CytoNorm PCHIP spline batch correction from per-batch anchor controls and report EMD reduction.' },
  { id: 'mcp-cohort-stats', tab: 'mcp', key: 'cohort_stats', badge: 'Core', description: 'Parametric/nonparametric cohort suite (Welch, paired, Mann-Whitney, Wilcoxon, ANOVA, Kruskal-Wallis + BH FDR).' },
  { id: 'mcp-list-files', tab: 'mcp', key: 'list_files', badge: 'Workspace', description: 'Safely list .fcs, .lmd, .acs, .wsp, and .flowcyto.json files inside the allowed workspace root.' },
  { id: 'mcp-load-folder', tab: 'mcp', key: 'load_folder', badge: 'Workspace', description: 'Load .fcs and .lmd files from a workspace directory into the active MCP session (LRU-capped).' },
  { id: 'mcp-load-workspace', tab: 'mcp', key: 'load_workspace', badge: 'Workspace', description: 'Load a .flowcyto.json or .flowcyto workspace file into the active MCP session.' },
  { id: 'mcp-save-workspace', tab: 'mcp', key: 'save_workspace', badge: 'Workspace', description: 'Atomically save the active MCP session state to a .flowcyto.json file inside workspace root.' },
  { id: 'mcp-notion-publish', tab: 'mcp', key: 'notion_publish', badge: 'Workspace', description: 'Publish or append a Notion ELN report with optional 512×512 PNG figures via NOTION_TOKEN env var.' },

  // Supported Input & Interop Formats
  { id: 'fmt-fcs', tab: 'formats', key: 'FCS 2.0 / 3.0 / 3.1 / 3.2 (.fcs)', badge: 'Listmode', description: 'Per-channel $PnDATATYPE (F/D/I/A), little/big-endian, $PnE, multi-dataset $NEXTDATA, embedded $SPILLOVER.' },
  { id: 'fmt-lmd', tab: 'formats', key: 'Beckman Coulter (.lmd)', badge: 'Listmode', description: 'Chained Beckman Coulter listmode datasets parsed directly in memory.' },
  { id: 'fmt-xit', tab: 'formats', key: 'CytExpert (.xit)', badge: 'Workspace', description: 'Beckman Coulter CytExpert experiment, template, and compensation matrix files.' },
  { id: 'fmt-wsp', tab: 'formats', key: 'FlowJo Workspace (.wsp)', badge: 'Workspace', description: 'FlowJo v9/v10 hierarchies, groups, negated gates, transforms, and square or rectangular spectral matrices.' },
  { id: 'fmt-gatingml', tab: 'formats', key: 'ISAC Gating-ML 2.0 (.xml)', badge: 'Standard', description: '80/80 errata-corrected exact event parity and 4/4 strict XSD-valid XML import/export.' },
  { id: 'fmt-acs', tab: 'formats', key: 'ISAC Archival Cytometry (.acs)', badge: 'Archive', description: 'Archival Cytometry Standard ZIP bundles containing listmode data and gating metadata.' },
  { id: 'fmt-fcjson', tab: 'formats', key: 'FlowCyto Workspace (.flowcyto.json)', badge: 'Canonical', description: 'Human-readable JSON workspace with transforms, matrices, DAG, FlowSOM codebooks, and SHA-256 provenance.' },

  // Export Targets
  { id: 'exp-prism', tab: 'exports', key: 'GraphPad Prism (.pzfx)', badge: 'Stats', description: 'Direct import of population frequencies and MFIs into Prism data tables.' },
  { id: 'exp-python', tab: 'exports', key: 'Python AnnData & FlowKit 1.x', badge: 'Python', description: 'Handoff bundle + generated FlowKit loader script for Scanpy, scverse, or custom notebooks.' },
  { id: 'exp-r', tab: 'exports', key: 'R flowCore Script + CSV', badge: 'R / Bioc', description: 'Ready-to-run R handoff script compatible with flowCore, CATALYST, and diffcyt.' },
  { id: 'exp-figures', tab: 'exports', key: 'Vector SVG, PDF 1.4 & 512×512 PNG', badge: 'Figures', description: 'Editable light-surface publication figures with crisp vector text and axes for Illustrator/Affinity.' },
  { id: 'exp-interop', tab: 'exports', key: 'FCS 3.1, FlowJo .wsp, Gating-ML 2.0, .acs', badge: 'Round-trip', description: 'Export pre-gated, QC-filtered, or unmixed FCS 3.1 files and standard gating XML/workspaces.' },
  { id: 'exp-notion', tab: 'exports', key: 'Notion ELN (Markdown & REST API)', badge: 'ELN', description: 'Zero-credential Markdown export or API publishing with automatic database schema detection and PNG uploads.' },

  // Studio Keyboard Shortcuts (verified in apps/web/src/components/Overlays.tsx & workspaceStore.ts)
  { id: 'key-v', tab: 'shortcuts', key: 'V', badge: 'Canvas', description: 'Select / drag gates and polygon vertices.' },
  { id: 'key-p', tab: 'shortcuts', key: 'P', badge: 'Canvas', description: 'Draw Polygon gate.' },
  { id: 'key-r', tab: 'shortcuts', key: 'R', badge: 'Canvas', description: 'Draw Rectangle gate.' },
  { id: 'key-e', tab: 'shortcuts', key: 'E', badge: 'Canvas', description: 'Draw rotated Ellipse gate.' },
  { id: 'key-q', tab: 'shortcuts', key: 'Q', badge: 'Canvas', description: 'Draw Quadrant gate (Q1–Q4).' },
  { id: 'key-g', tab: 'shortcuts', key: 'G', badge: 'Canvas', description: 'Draw 1D Range gate on histogram or density curve.' },
  { id: 'key-x', tab: 'shortcuts', key: 'X', badge: 'Canvas', description: 'Swap X and Y plot axes.' },
  { id: 'key-space', tab: 'shortcuts', key: 'Space (hold)', badge: 'Canvas', description: 'Peek at parent population behind active gate.' },
  { id: 'key-brackets', tab: 'shortcuts', key: '[  /  ]', badge: 'Study', description: 'Step to previous / next sample in the study.' },
  { id: 'key-arrows', tab: 'shortcuts', key: 'Arrow keys (+ Shift)', badge: 'Canvas', description: 'Nudge selected gate in fine (0.2%) or coarse (2%) steps.' },
  { id: 'key-undo', tab: 'shortcuts', key: '⌘Z / Ctrl+Z', badge: 'History', description: 'Undo last gate, compensation, or live MCP edit (Shift+Z or Ctrl+Y to redo).' },
  { id: 'key-cmdk', tab: 'shortcuts', key: '⌘K / Ctrl+K', badge: 'Global', description: 'Open Command Palette (and Spotlight Search in this Handbook).' },
  { id: 'key-open-save', tab: 'shortcuts', key: '⌘O / ⌘S', badge: 'File', description: 'Open files or save canonical .flowcyto.json workspace.' },
  { id: 'key-zen', tab: 'shortcuts', key: 'Z  /  ⌘\\  /  ?', badge: 'View', description: 'Toggle Zen canvas mode, collapse sidebar, or open Quick Guide & Shortcuts.' },
];

export const CHAPTER_LINKS: ChapterLink[] = [
  { section: 'Getting Started', title: '5-Minute Quickstart', href: '/guide/quickstart', summary: 'Zero-install Web Studio, Desktop App, and first CLI commands.' },
  { section: 'Getting Started', title: 'Desktop, Web & CLI Install', href: '/guide/installation', summary: 'macOS, Windows, Linux installers, checksums, and Node.js >= 20 CLI build.' },
  { section: 'Getting Started', title: 'Importing Data & Sample Names', href: '/guide/importing-data', summary: 'FCS 2.0–3.2, .lmd, .xit, .acs, .wsp, and bulk $FIL sample renaming.' },
  { section: 'Core Workflows', title: 'Gating & Multi-Gate Plots', href: '/workflows/gating', summary: '6 gate primitives, Logicle/Arcsinh axes, offline auto-gate, and <= 1% FMO audits.' },
  { section: 'Core Workflows', title: 'Compensation & Roederer SSM', href: '/workflows/compensation', summary: 'Single-stain spillover recovery and spreading error hotspot diagnostics.' },
  { section: 'Core Workflows', title: 'Full-Spectrum Unmixing', href: '/workflows/spectral-unmixing', summary: 'OLS, WLS, NNLS solvers, autofluorescence endmembers, and per-event RMS residuals.' },
  { section: 'Core Workflows', title: 'Mass Cytometry (CyTOF)', href: '/workflows/cytof', summary: 'Automatic Arcsinh(/5) defaults and DNA / Event_length / Cisplatin cleanup.' },
  { section: 'Core Workflows', title: 'PeacoQC & Panel Diagnostics', href: '/workflows/qc-diagnostics', summary: 'Time-series flow-rate & drift QC (exit code 3) and panel health scores.' },
  { section: 'Core Workflows', title: 'High-Dim (UMAP, FlowSOM, CytoNorm)', href: '/workflows/high-dim', summary: 'WebGL2 + Rust/Rayon clustering, persistent codebooks, and PCHIP batch alignment.' },
  { section: 'Core Workflows', title: 'Assays (Cell Cycle, CFSE, Beads)', href: '/workflows/assays', summary: 'DNA cell cycle, Roederer proliferation indices, and 4PL multiplex beads.' },
  { section: 'AI & Automation', title: 'Bring Your Own AI (MCP)', href: '/ai/byo-ai', summary: 'Connect 9 AI apps with 29 local tools, 7 resources, and zero API keys.' },
  { section: 'AI & Automation', title: 'Headless CLI & HPC Pipelines', href: '/ai/cli-pipelines', summary: 'JSON stdout, live --sync bridge, exit codes 0/3/4, and Git diff driver.' },
  { section: 'AI & Automation', title: 'Reproducibility Audits (verify)', href: '/ai/reproducibility', summary: 'SHA-256 recipe fingerprints, audited benchmarks, and 5-check FlowJo parity protocol.' },
  { section: 'Export & Trust', title: 'Prism, Python, R, Figures & Notion', href: '/export/handoff', summary: 'Export .pzfx, AnnData/FlowKit, flowCore scripts, vector SVG/PDF, and Notion ELN.' },
  { section: 'Export & Trust', title: 'Compare Alternatives', href: '/comparisons/alternatives', summary: 'Factual matrix comparing FlowCyto, OMIQ, FlowMate, EasyFlowQ, and Floreada.io.' },
  { section: 'Export & Trust', title: 'Local-First Privacy & RUO', href: '/comparisons/privacy', summary: 'Zero-upload architecture, 127.0.0.1 bridge hardening, Strict Offline Mode, and RUO scope.' },
];
