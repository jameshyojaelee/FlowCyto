import { defineConfig } from 'vitepress';

export default defineConfig({
  title: 'FlowCyto',
  description: 'Open-source, local-first, AI-native flow, spectral, and mass cytometry guidebook.',
  base: '/FlowCyto/docs/',
  outDir: '../apps/web/dist/docs',
  cleanUrls: true,
  lastUpdated: true,

  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: '/FlowCyto/docs/flowcyto-icon.svg' }],
    ['meta', { name: 'theme-color', content: '#0369a1' }],
  ],

  themeConfig: {
    logo: '/flowcyto-icon.svg',
    siteTitle: 'FlowCyto Guidebook',

    nav: [
      { text: 'Handbook', link: '/' },
      { text: 'Quickstart', link: '/guide/quickstart' },
      { text: 'Workflows', link: '/workflows/spectral-unmixing' },
      { text: 'BYO AI (MCP)', link: '/ai/byo-ai' },
      { text: 'Compare', link: '/comparisons/alternatives' },
      {
        text: 'App',
        items: [
          { text: 'Launch Web Studio', link: 'https://jameshyojaelee.github.io/FlowCyto/' },
          { text: 'Download Desktop App', link: 'https://jameshyojaelee.github.io/FlowCyto/download/' },
          { text: 'GitHub Releases', link: 'https://github.com/jameshyojaelee/FlowCyto/releases/latest' },
        ],
      },
    ],

    sidebar: [
      {
        text: 'Getting Started',
        items: [
          { text: '5-Minute Quickstart', link: '/guide/quickstart' },
          { text: 'Desktop, Web & CLI Install', link: '/guide/installation' },
          { text: 'Importing Data & Sample Names', link: '/guide/importing-data' },
        ],
      },
      {
        text: 'Core Cytometry Workflows',
        items: [
          { text: 'Gating & Multi-Gate Plots', link: '/workflows/gating' },
          { text: 'Compensation & Roederer SSM', link: '/workflows/compensation' },
          { text: 'Full-Spectrum Unmixing (OLS / WLS / NNLS + AF)', link: '/workflows/spectral-unmixing' },
          { text: 'Mass Cytometry (CyTOF)', link: '/workflows/cytof' },
          { text: 'PeacoQC & Panel Diagnostics', link: '/workflows/qc-diagnostics' },
          { text: 'High-Dim (PCA, UMAP, FlowSOM)', link: '/workflows/high-dim' },
          { text: 'Assays (Cell Cycle, CFSE, Beads)', link: '/workflows/assays' },
        ],
      },
      {
        text: 'AI & Automation',
        items: [
          { text: 'Bring Your Own AI Subscription (MCP)', link: '/ai/byo-ai' },
          { text: 'Headless CLI & HPC Pipelines', link: '/ai/cli-pipelines' },
          { text: 'Reproducibility Audits (verify)', link: '/ai/reproducibility' },
        ],
      },
      {
        text: 'Export & Interop',
        items: [
          { text: 'Prism, Python, R, Figures & Notion ELN', link: '/export/handoff' },
        ],
      },
      {
        text: 'Comparisons & Trust',
        items: [
          { text: 'Compare: FlowMate, EasyFlowQ, Floreada & FlowJo', link: '/comparisons/alternatives' },
          { text: 'Local-First Privacy & RUO', link: '/comparisons/privacy' },
        ],
      },
    ],

    socialLinks: [
      { icon: 'github', link: 'https://github.com/jameshyojaelee/FlowCyto' },
    ],

    search: {
      provider: 'local',
    },

    editLink: {
      pattern: 'https://github.com/jameshyojaelee/FlowCyto/edit/main/docs/:path',
      text: 'Edit this page on GitHub',
    },

    footer: {
      message: 'Released under the MIT License · Research Use Only (RUO).',
      copyright: 'FlowCyto · Part of Open Science Infra',
    },
  },
});
