import { useEffect, useMemo, useState } from 'react';
import type * as c from '@flowcyto/cyto-core';
import { DesktopActions } from './DesktopActions';
import { invoke } from '../store/desktop';
import { popout } from '../store/windowManager';
import { useStudio } from '../store/workspaceStore';
import { run } from '../store/compute';
import { Icon, Modal, num } from './UI';

type PlatformCheck = {
  os?: string;
  nodeAvailable?: boolean;
  nodePath?: string | null;
};

type InstallReport = {
  target?: string;
  configPath: string;
  backupPath?: string | null;
  created?: boolean;
};

const AI_APPS = [
  { id: 'claude-desktop', label: 'Claude Desktop', hint: 'Claude Pro / Max' },
  { id: 'claude-code', label: 'Claude Code', hint: 'Terminal & IDE' },
  { id: 'chatgpt', label: 'ChatGPT', hint: 'Plus / Pro desktop' },
  { id: 'codex', label: 'Codex', hint: 'OpenAI Codex CLI/App' },
  { id: 'cursor', label: 'Cursor', hint: 'AI code editor' },
  { id: 'gemini-cli', label: 'Gemini CLI', hint: 'Google AI plan' },
  { id: 'windsurf', label: 'Windsurf', hint: 'Codeium editor' },
  { id: 'vscode', label: 'VS Code', hint: 'Copilot / MCP' },
  { id: 'antigravity', label: 'Antigravity', hint: 'Google DeepMind' },
  { id: 'all', label: 'All 9 Apps', hint: 'Configure every client' },
] as const;

const ALL_TARGET_IDS = AI_APPS.filter((a) => a.id !== 'all').map((a) => a.id);

export function AgentHubModal({ close }: { close: () => void }) {
  const s = useStudio();
  const isDesktop = typeof window !== 'undefined' && Boolean(window.__TAURI__) && !popout;
  const [diag, setDiag] = useState<c.PanelDiagnosticsResult | null>(null);
  const [cmp, setCmp] = useState<c.CohortComparisonResult | null>(null);
  const [busy, setBusy] = useState(false);

  // Desktop 2-step AI subscription connect state
  const [selectedApp, setSelectedApp] = useState<string>('claude-desktop');
  const [platformInfo, setPlatformInfo] = useState<PlatformCheck | null>(null);
  const [previewReports, setPreviewReports] = useState<InstallReport[] | null>(null);
  const [connectedAppLabel, setConnectedAppLabel] = useState<string | null>(null);
  const [connectError, setConnectError] = useState<string>('');

  useEffect(() => {
    if (!isDesktop) return;
    void invoke<PlatformCheck>('get_platform_info')
      .then((info) => {
        if (info) setPlatformInfo(info);
      })
      .catch(() => {});
  }, [isDesktop]);

  const selectedMeta = AI_APPS.find((a) => a.id === selectedApp) ?? AI_APPS[0];
  const resolvedTargets = selectedApp === 'all' ? ALL_TARGET_IDS : [selectedApp];

  const bioIndices = useMemo(
    () =>
      s.study.samples
        .map((sample, i) => ({ sample, i }))
        .filter((x) => x.sample.role === 'sample')
        .map((x) => x.i),
    [s.study.samples],
  );
  const [armMap, setArmMap] = useState<Record<number, 'baseline' | 'treatment'>>(() => {
    const mid = Math.ceil(bioIndices.length / 2);
    return Object.fromEntries(bioIndices.map((idx, pos) => [idx, pos < mid ? 'baseline' : 'treatment']));
  });
  useEffect(() => {
    const mid = Math.ceil(bioIndices.length / 2);
    setArmMap((prev) => {
      const next: Record<number, 'baseline' | 'treatment'> = {};
      bioIndices.forEach((idx, pos) => {
        next[idx] = prev[idx] ?? (pos < mid ? 'baseline' : 'treatment');
      });
      return next;
    });
  }, [bioIndices]);

  const baselineIndices = bioIndices.filter((i) => armMap[i] === 'baseline');
  const treatmentIndices = bioIndices.filter((i) => armMap[i] === 'treatment');

  async function previewConnect() {
    setConnectError('');
    setConnectedAppLabel(null);
    setBusy(true);
    try {
      const reports = await invoke<InstallReport[]>('install_agent_configs', {
        targets: resolvedTargets,
        dryRun: true,
      });
      setPreviewReports(reports ?? []);
    } catch (e) {
      setConnectError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function confirmConnect() {
    setConnectError('');
    setBusy(true);
    try {
      await invoke<InstallReport[]>('install_agent_configs', {
        targets: resolvedTargets,
        dryRun: false,
      });
      setPreviewReports(null);
      setConnectedAppLabel(selectedMeta.label);
      s.notify(`Connected FlowCyto to ${selectedMeta.label} — restart it to activate`);
    } catch (e) {
      setConnectError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function runDiagnostics() {
    setBusy(true);
    try {
      setDiag(await run('diagnose', s.study, s.index));
    } catch (e) {
      s.notify(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function runCompare() {
    if (bioIndices.length < 2) {
      s.notify('Need at least 2 biological samples to compare', 'warn');
      return;
    }
    if (!baselineIndices.length || !treatmentIndices.length) {
      s.notify('Assign at least 1 sample to Baseline and 1 sample to Treatment', 'warn');
      return;
    }
    setBusy(true);
    try {
      setCmp(await run('compare', s.study, s.index, baselineIndices, treatmentIndices, s.exclude));
    } catch (e) {
      s.notify(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setBusy(false);
    }
  }

  function buildContextSnapshot() {
    return {
      workspace: s.study.workspace.name,
      activeSample: s.sample.name,
      modality: s.data.modality,
      events: s.exclude ? s.qc.goodEvents : s.data.eventCount,
      qcFiltered: s.exclude,
      qcCleanPct: Number((s.qc.goodEventFraction * 100).toFixed(1)),
      activeGate: s.gate ? { id: s.gate.id, name: s.gate.name, type: s.gate.type, count: s.count(s.gate.id) } : null,
      populations: s.gates.map((g) => ({
        name: g.name,
        type: g.type,
        count: s.count(g.id),
        parent: g.parentId ? (s.gates.find((p) => p.id === g.parentId)?.name ?? 'All Events') : 'All Events',
      })),
      channels: s.data.channels.map((ch) => ({ name: ch.name, stain: ch.stain })),
      wsBridge: 'ws://127.0.0.1:47831',
      mcpEndpoint: 'http://127.0.0.1:47832/mcp',
    };
  }

  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard?.writeText(text);
      s.notify(label);
    } catch {
      s.notify('Clipboard unavailable in this browser context', 'warn');
    }
  }

  async function copyContextSnapshot() {
    await copyText(JSON.stringify(buildContextSnapshot(), null, 2), 'Copied AI agent context JSON');
  }

  async function copyWebPrompt() {
    const snap = buildContextSnapshot();
    const text = [
      `I am analyzing a ${snap.modality} flow cytometry sample ("${snap.activeSample}", ${num(snap.events)} events, QC ${snap.qcCleanPct}% clean) in FlowCyto.`,
      `Please review my channel panel and gating hierarchy below, flag any potential compensation/gating issues, and suggest next populations or statistical checks:`,
      '',
      '```json',
      JSON.stringify(snap, null, 2),
      '```',
    ].join('\n');
    await copyText(text, 'Copied ready-to-paste prompt for Claude / ChatGPT');
  }

  const starterPrompts = [
    {
      title: 'QC & propose gates',
      text: `Use FlowCyto MCP to inspect "${s.sample.name}", run flow-rate QC and panel diagnostics, and propose a step-by-step gating strategy with plots.`,
    },
    {
      title: 'Compare cohorts',
      text: `Use FlowCyto MCP to compare my baseline vs. treatment samples, report percentage-point shifts and p-values, and highlight any QC or spillover warnings.`,
    },
    {
      title: 'Draft Notion ELN report',
      text: `Use FlowCyto MCP to summarize all gated populations in "${s.sample.name}" and prepare a Notion Electronic Lab Notebook report with key findings.`,
    },
  ];

  return (
    <Modal id="agent-hub-modal" title="Connect Your AI Subscription" close={close}>
      <div className="aiHero">
        <div className="row spread wrap">
          <strong>Use Claude, ChatGPT, Codex, Cursor, or Gemini — no API keys needed</strong>
          <span className="bridge" style={{ marginLeft: 0 }}>
            <i className={s.connected ? 'online' : ''} />
            Live canvas {s.connected ? 'connected' : 'standby'}
          </span>
        </div>
        <p className="smallText" style={{ margin: 0 }}>
          FlowCyto never asks for your AI password or API key. It links directly to the AI app you already pay for
          so your assistant can inspect plots, run QC, propose gates, and draft reports locally on your data.
        </p>
      </div>

      {isDesktop ? (
        <section className="agentCard" data-testid="desktop-ai-wizard">
          <div className="row spread wrap">
            <strong>Step 1 · Choose your AI app</strong>
            {platformInfo && (
              <span
                className={'nodePill ' + (platformInfo.nodeAvailable ? 'ok' : 'missing')}
                title={
                  platformInfo.nodeAvailable
                    ? `Node.js detected at ${platformInfo.nodePath}`
                    : 'Node.js is needed for Claude/Cursor/Codex to launch FlowCyto MCP'
                }
              >
                {platformInfo.nodeAvailable ? '✓ Node.js ready' : 'Node.js required (nodejs.org)'}
              </span>
            )}
          </div>
          {platformInfo && !platformInfo.nodeAvailable && (
            <div className="warnBanner" role="note">
              <strong>One quick prerequisite:</strong> install the free LTS version of <strong>Node.js</strong> from{' '}
              <code>nodejs.org</code> so your AI app can launch FlowCyto&apos;s bundled MCP server locally.
            </div>
          )}
          <div className="aiAppGrid" role="radiogroup" aria-label="Choose AI app">
            {AI_APPS.map((app) => (
              <button
                key={app.id}
                type="button"
                role="radio"
                aria-checked={selectedApp === app.id}
                data-testid={'ai-app-' + app.id}
                className={'aiAppBtn ' + (selectedApp === app.id ? 'active' : '')}
                onClick={() => {
                  setSelectedApp(app.id);
                  setPreviewReports(null);
                  setConnectedAppLabel(null);
                  setConnectError('');
                }}
              >
                <span>{app.label}</span>
                <small>{app.hint}</small>
              </button>
            ))}
          </div>

          <div className="row spread wrap" style={{ marginTop: 4 }}>
            <strong>Step 2 · Link FlowCyto&apos;s 26-tool MCP server</strong>
            <button
              type="button"
              className="primary"
              data-testid="wizard-preview-connect"
              disabled={busy}
              onClick={() => void previewConnect()}
            >
              Connect {selectedMeta.label}
            </button>
          </div>

          {connectError && <p className="warn smallText">{connectError}</p>}

          {previewReports && (
            <div className="diagBox" data-testid="wizard-connect-preview">
              <div className="row spread wrap">
                <strong>
                  Ready to update {previewReports.length} config file{previewReports.length === 1 ? '' : 's'} for{' '}
                  {selectedMeta.label}
                </strong>
                <small>Existing settings kept · automatic .bak backup</small>
              </div>
              <div className="list">
                {previewReports.map((r, i) => (
                  <div key={i}>
                    <code>{r.configPath}</code>{' '}
                    <small>{r.created ? '(new file)' : '(safe merge + backup)'}</small>
                  </div>
                ))}
              </div>
              <div className="row wrap">
                <button
                  type="button"
                  className="primary"
                  data-testid="wizard-confirm-connect"
                  disabled={busy}
                  onClick={() => void confirmConnect()}
                >
                  Confirm &amp; Connect
                </button>
                <button type="button" onClick={() => setPreviewReports(null)}>
                  Cancel
                </button>
              </div>
            </div>
          )}

          {connectedAppLabel && (
            <div className="infoBanner" role="status" data-testid="wizard-connect-done">
              <strong>Connected to {connectedAppLabel}!</strong> Quit and reopen{' '}
              <strong>{connectedAppLabel}</strong> once, then paste any starter prompt below.
            </div>
          )}

          <div style={{ marginTop: 4 }}>
            <div className="smallText" style={{ marginBottom: 6 }}>
              <strong>Step 3 · Copy a starter prompt</strong> (paste into your AI app after restarting it):
            </div>
            <div className="aiPromptGrid">
              {starterPrompts.map((p) => (
                <button
                  key={p.title}
                  type="button"
                  className="aiPromptChip"
                  title={p.text}
                  onClick={() => void copyText(p.text, `Copied "${p.title}" prompt`)}
                >
                  <span>{p.title}</span>
                  <small>Copy prompt</small>
                </button>
              ))}
            </div>
          </div>
        </section>
      ) : (
        <div className="aiWebGrid">
          <div className="agentCard">
            <strong>Option 1 · Paste into Claude or ChatGPT web right now</strong>
            <span className="smallText">
              Copies a plain-English prompt + your current sample channels, QC score, and population counts so any
              web AI chat can advise on your experiment immediately.
            </span>
            <button
              type="button"
              className="primary"
              data-testid="copy-web-ai-prompt"
              onClick={() => void copyWebPrompt()}
            >
              <Icon name="ai" size={14} />
              Copy Prompt for Claude / ChatGPT
            </button>
          </div>
          <div className="agentCard">
            <strong>Option 2 · 1-Click Live AI Control (Desktop App)</strong>
            <span className="smallText">
              The free FlowCyto Desktop app bundles the 26-tool MCP server and links directly to Claude Desktop,
              ChatGPT, Codex, Cursor, and Gemini in 2 clicks — with live plot sync and vision PNGs.
            </span>
            <a className="aiDownloadLink" href="./download/" target="_blank" rel="noreferrer">
              Get Free Desktop App (Mac / Win / Linux) →
            </a>
          </div>
        </div>
      )}

      <div className="agentCards">
        {bioIndices.length >= 2 && (
          <div className="agentCard">
            <strong>Built-in Cohort Comparison Arms ({s.exclude ? 'QC-filtered' : 'All events'})</strong>
            <div className="row wrap" style={{ gap: 6 }}>
              {bioIndices.map((idx) => {
                const arm = armMap[idx] ?? 'baseline';
                return (
                  <button
                    key={idx}
                    type="button"
                    className={'armChip ' + arm}
                    title="Click to toggle between Baseline and Treatment arm"
                    onClick={() =>
                      setArmMap((prev) => ({
                        ...prev,
                        [idx]: prev[idx] === 'baseline' ? 'treatment' : 'baseline',
                      }))
                    }
                  >
                    <span>{s.study.samples[idx].name}</span>
                    <code>{arm === 'baseline' ? 'Base' : 'Treat'}</code>
                  </button>
                );
              })}
            </div>
          </div>
        )}
        <div className="row wrap">
          <button
            type="button"
            className="primary"
            data-testid="run-panel-diagnostics"
            disabled={busy}
            onClick={() => void runDiagnostics()}
          >
            <Icon name="ai" size={14} />
            Run Panel Diagnostics
          </button>
          <button
            type="button"
            data-testid="run-cohort-compare"
            disabled={busy || bioIndices.length < 2 || !baselineIndices.length || !treatmentIndices.length}
            onClick={() => void runCompare()}
          >
            <Icon name="stats" size={14} />
            Compare Cohort Samples
          </button>
          <button type="button" data-testid="copy-agent-context" onClick={() => void copyContextSnapshot()}>
            <Icon name="console" size={14} />
            Copy AI Context Snapshot
          </button>
        </div>
      </div>

      {diag && (
        <section className="diagBox" data-testid="panel-diagnostics-result">
          <div className="row spread">
            <strong>
              Panel Health · {diag.sampleName} ({diag.modality})
            </strong>
            <span className={'diagBadge ' + diag.status}>
              {diag.status.toUpperCase()} · {diag.score}/100
            </span>
          </div>
          {diag.issues.length === 0 ? (
            <p className="good">All margin, spillover, transform, and control audits passed cleanly.</p>
          ) : (
            <div className="list">
              {diag.issues.map((iss, i) => (
                <div className="proposal" key={i}>
                  <div className="row spread">
                    <strong>{iss.channel ?? iss.category}</strong>
                    <code>{iss.severity.toUpperCase()}</code>
                  </div>
                  <p>
                    {iss.message} — {iss.recommendation}
                  </p>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {cmp && (
        <section className="diagBox" data-testid="cohort-compare-result">
          <strong>Cohort Population Shifts</strong>
          <p className="smallText">
            Baseline ({cmp.baselineIds.map((id) => s.study.samples[Number(id)]?.name ?? id).join(', ')}) vs
            Treatment ({cmp.treatmentIds.map((id) => s.study.samples[Number(id)]?.name ?? id).join(', ')})
          </p>
          {cmp.topShifts.length === 0 ? (
            <p className="smallText">
              No gated populations to compare yet. Draw gates or run Auto-Gate first.
            </p>
          ) : (
            <div className="tableScroll">
              <table>
                <thead>
                  <tr>
                    <th>Population</th>
                    <th>Baseline % parent</th>
                    <th>Treatment % parent</th>
                    <th>Δ (pp)</th>
                    <th>log2 FC</th>
                    <th>p-value</th>
                  </tr>
                </thead>
                <tbody>
                  {cmp.topShifts.slice(0, 8).map((sh) => (
                    <tr key={sh.gateId}>
                      <td>{sh.gateName}</td>
                      <td>{num(sh.baselineMeanPct, 2)}%</td>
                      <td>{num(sh.treatmentMeanPct, 2)}%</td>
                      <td>
                        {sh.deltaPctParent >= 0 ? '+' : ''}
                        {num(sh.deltaPctParent, 2)} pp
                      </td>
                      <td>{sh.log2FoldChange === null ? '—' : num(sh.log2FoldChange, 2)}</td>
                      <td>{sh.pValue === null ? '—' : sh.pValue < 0.001 ? '<0.001' : num(sh.pValue, 3)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      <details className="advancedImport">
        <summary>Advanced: CLI, HTTP MCP &amp; Bridge Details</summary>
        <div className="agentCard" style={{ marginTop: 8 }}>
          <span className="smallText">
            WS Bridge: <code>ws://127.0.0.1:47831</code> · HTTP MCP: <code>http://127.0.0.1:47832/mcp</code> · 26
            MCP tools + Vision PNG
          </span>
          <code>flowcyto install-agent --target all</code>
          <code>flowcyto analyze *.fcs --workspace study.flowcyto.json --sync</code>
          <code>flowcyto-mcp --http --port 47832</code>
        </div>
        {isDesktop && <DesktopActions />}
      </details>
    </Modal>
  );
}
