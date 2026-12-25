import { useEffect, useMemo, useRef, useState } from 'react';
import type * as c from '@flowcyto/cyto-core';
import { DesktopActions } from './DesktopActions';
import { invoke, isOsiMobileHost, listenOsiEvent } from '../store/desktop';
import {
  CUSTOM_MODEL_SENTINEL,
  getCliModelPresets,
  isClaude56OrRollingSelection,
  loadSavedCliModels,
  resolveCliModelSelection,
  resolveEffectiveCliModel,
  saveCliModels,
} from '../store/localCliModels';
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

type AgentStatus = {
  target: string;
  configured: boolean;
  configPath: string;
  command?: string | null;
  mcpScriptValid: boolean;
};

type BridgeStatus = {
  running?: boolean;
  connectedClients?: number;
};

type LocalAiCliInfo = {
  id: string;
  label: string;
  available: boolean;
  path?: string | null;
};

type LocalCliPromptResult = {
  ok: boolean;
  cliId: string;
  model?: string | null;
  stdout: string;
  stderr: string;
  exitCode?: number | null;
};

type LocalCliStreamEvent = {
  requestId: string;
  kind: 'status' | 'tool_start' | 'delta' | 'done' | 'error';
  phase?: string | null;
  tool?: string | null;
  text?: string | null;
};

const AI_APPS = [
  { id: 'claude-desktop', label: 'Claude Desktop', hint: 'Claude Pro / Max', cliCheck: null },
  { id: 'claude-code', label: 'Claude Code', hint: 'Terminal & IDE', cliCheck: 'claude mcp list' },
  { id: 'chatgpt', label: 'ChatGPT', hint: 'Plus / Pro desktop', cliCheck: null },
  { id: 'codex', label: 'Codex', hint: 'OpenAI Codex CLI/App', cliCheck: null },
  { id: 'cursor', label: 'Cursor', hint: 'AI code editor', cliCheck: null },
  { id: 'gemini-cli', label: 'Gemini CLI', hint: 'Google AI plan', cliCheck: 'gemini mcp list' },
  { id: 'windsurf', label: 'Windsurf', hint: 'Codeium editor', cliCheck: null },
  { id: 'vscode', label: 'VS Code', hint: 'Copilot / MCP', cliCheck: null },
  { id: 'antigravity', label: 'Antigravity', hint: 'Google DeepMind', cliCheck: null },
  { id: 'all', label: 'All 9 Apps', hint: 'Configure every client', cliCheck: null },
] as const;

const ALL_TARGET_IDS = AI_APPS.filter((a) => a.id !== 'all').map((a) => a.id);

export function AgentHubModal({ close }: { close: () => void }) {
  const s = useStudio();
  const isOsiMobile = isOsiMobileHost();
  const isDesktop = typeof window !== 'undefined' && Boolean(window.__TAURI__) && !popout && !isOsiMobile;
  const [diag, setDiag] = useState<c.PanelDiagnosticsResult | null>(null);
  const [cmp, setCmp] = useState<c.CohortComparisonResult | null>(null);
  const [busy, setBusy] = useState(false);

  // Desktop 2-step AI subscription connect state
  const [selectedApp, setSelectedApp] = useState<string>('claude-desktop');
  const [platformInfo, setPlatformInfo] = useState<PlatformCheck | null>(null);
  const [agentStatuses, setAgentStatuses] = useState<Record<string, AgentStatus>>({});
  const [previewReports, setPreviewReports] = useState<InstallReport[] | null>(null);
  const [connectedAppLabel, setConnectedAppLabel] = useState<string | null>(null);
  const [connectError, setConnectError] = useState<string>('');

  // Desktop direct in-app Local CLI chat state
  const [localClis, setLocalClis] = useState<LocalAiCliInfo[]>([]);
  const [selectedCli, setSelectedCli] = useState<string>('claude');
  const [cliModels, setCliModels] = useState<Record<string, string>>(() => loadSavedCliModels());
  const [customModelOpen, setCustomModelOpen] = useState<Record<string, boolean>>({});
  const [strictOffline, setStrictOffline] = useState<boolean>(false);
  const [cliPrompt, setCliPrompt] = useState<string>('');
  const [includeContext, setIncludeContext] = useState<boolean>(true);
  const [cliRunning, setCliRunning] = useState<boolean>(false);
  const [cliPhase, setCliPhase] = useState<string>('Thinking…');
  const [cliElapsedMs, setCliElapsedMs] = useState<number>(0);
  const [cliReply, setCliReply] = useState<string>('');
  const [cliReplyModel, setCliReplyModel] = useState<string | null>(null);
  const [cliError, setCliError] = useState<string>('');
  const activeCliReqIdRef = useRef<string | null>(null);
  const cliOutputRef = useRef<HTMLPreElement | null>(null);

  const activeModelPresets = getCliModelPresets(selectedCli);
  const currentCliModel = resolveCliModelSelection(selectedCli, cliModels);
  const isPresetModel = activeModelPresets.some((opt) => opt.id === currentCliModel);
  const usingCustomModel = Boolean(customModelOpen[selectedCli]) || (currentCliModel !== '' && !isPresetModel);
  const showClaude56Hint = isClaude56OrRollingSelection(selectedCli, currentCliModel);

  function updateCliModel(cliId: string, nextModel: string) {
    setCliModels((prev) => {
      const next = { ...prev, [cliId]: nextModel };
      saveCliModels(next);
      return next;
    });
  }

  async function refreshAgentStatuses() {
    try {
      const list = await invoke<AgentStatus[]>('get_agent_statuses');
      if (Array.isArray(list)) {
        setAgentStatuses(Object.fromEntries(list.map((item) => [item.target, item])));
      }
    } catch {
      // Ignore on web or older desktop mocks
    }
  }

  useEffect(() => {
    if (!isDesktop) return;
    void invoke<PlatformCheck>('get_platform_info')
      .then((info) => {
        if (info) setPlatformInfo(info);
      })
      .catch(() => {});
    void invoke<BridgeStatus>('ws_bridge_status').catch(() => {});
    void invoke<LocalAiCliInfo[]>('detect_local_ai_clis')
      .then((list) => {
        if (Array.isArray(list)) {
          setLocalClis(list);
          const firstAvail = list.find((item) => item.available);
          if (firstAvail) setSelectedCli(firstAvail.id);
        }
      })
      .catch(() => {});
    void invoke<boolean>('get_strict_offline_mode')
      .then((flag) => {
        if (typeof flag === 'boolean') setStrictOffline(flag);
      })
      .catch(() => {});
    void refreshAgentStatuses();
  }, [isDesktop]);

  useEffect(() => {
    if (!isDesktop) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listenOsiEvent<LocalCliStreamEvent>('flowcyto://local-cli-stream', (ev) => {
      if (disposed || !activeCliReqIdRef.current || ev.requestId !== activeCliReqIdRef.current) {
        return;
      }
      if (ev.kind === 'status' && ev.phase) {
        setCliPhase(ev.phase);
      } else if (ev.kind === 'tool_start') {
        setCliPhase(ev.tool ? `Running ${ev.tool}…` : (ev.phase ?? 'Running tool…'));
      } else if (ev.kind === 'delta' && ev.text) {
        setCliPhase('Responding…');
        setCliReply((prev) => prev + ev.text);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [isDesktop]);

  useEffect(() => {
    if (!cliRunning) {
      setCliElapsedMs(0);
      return;
    }
    const started = performance.now();
    setCliElapsedMs(0);
    const id = window.setInterval(() => {
      setCliElapsedMs(Math.max(0, performance.now() - started));
    }, 100);
    return () => window.clearInterval(id);
  }, [cliRunning]);

  useEffect(() => {
    if (cliRunning && cliOutputRef.current) {
      cliOutputRef.current.scrollTop = cliOutputRef.current.scrollHeight;
    }
  }, [cliReply, cliRunning]);

  async function toggleStrictOffline(next: boolean) {
    setStrictOffline(next);
    try {
      await invoke<boolean>('set_strict_offline_mode', { enabled: next });
    } catch {
      // ignore on older mock
    }
  }

  async function submitLocalCliPrompt() {
    const trimmed = cliPrompt.trim();
    if (!trimmed || cliRunning) return;
    const requestId = `fc-cli-${Date.now().toString(36)}`;
    activeCliReqIdRef.current = requestId;
    setCliError('');
    setCliReply('');
    setCliReplyModel(null);
    setCliPhase('Thinking…');
    setCliRunning(true);
    try {
      const fullPrompt = includeContext
        ? `${trimmed}\n\nCurrent FlowCyto sample context (metadata & counts only, no raw FCS uploaded):\n\`\`\`json\n${JSON.stringify(buildContextSnapshot(), null, 2)}\n\`\`\``
        : trimmed;
      const chosenModel = resolveEffectiveCliModel(currentCliModel);
      const res = await invoke<LocalCliPromptResult>('run_local_cli_prompt', {
        cliId: selectedCli,
        prompt: fullPrompt,
        requestId,
        ...(chosenModel ? { model: chosenModel } : {}),
      });
      if (!res) {
        setCliError('Local CLI returned no response.');
      } else if (!res.ok) {
        setCliError(res.stderr?.trim() || `CLI exited with code ${res.exitCode ?? 'unknown'}.`);
        if (res.stdout?.trim()) {
          setCliReply(res.stdout.trim());
          setCliReplyModel(res.model ?? (chosenModel || null));
        }
      } else {
        setCliReply(res.stdout?.trim() || '(Empty response)');
        setCliReplyModel(res.model ?? (chosenModel || null));
      }
    } catch (e) {
      setCliError(e instanceof Error ? e.message : String(e));
    } finally {
      activeCliReqIdRef.current = null;
      setCliRunning(false);
    }
  }

  const selectedMeta = AI_APPS.find((a) => a.id === selectedApp) ?? AI_APPS[0];
  const resolvedTargets = selectedApp === 'all' ? ALL_TARGET_IDS : [selectedApp];
  const linkedApps = AI_APPS.filter(
    (app) => app.id !== 'all' && agentStatuses[app.id]?.configured && agentStatuses[app.id]?.mcpScriptValid,
  );
  const linkedCount = linkedApps.length;
  const selectedStatus = selectedApp === 'all' ? null : (agentStatuses[selectedApp] ?? null);
  const selectedLinked =
    selectedApp === 'all'
      ? linkedCount === ALL_TARGET_IDS.length
      : Boolean(selectedStatus?.configured && selectedStatus?.mcpScriptValid);
  const selectedNeedsRepair =
    selectedApp !== 'all' && Boolean(selectedStatus?.configured && !selectedStatus?.mcpScriptValid);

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
      await refreshAgentStatuses();
      setPreviewReports(null);
      setConnectedAppLabel(selectedMeta.label);
      s.notify(
        selectedApp === 'all'
          ? 'Linked FlowCyto to all 9 AI apps — quit & reopen your AI app once to load tools'
          : `Linked FlowCyto to ${selectedMeta.label} — quit & reopen ${selectedMeta.label} once (not FlowCyto)`,
      );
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

  const bridgeLabel = s.activeAgentLabel
    ? `Connected: ${s.activeAgentLabel} (MCP)`
    : s.connected
      ? 'Bridge Ready (:47831) · Waiting for AI'
      : 'Bridge Standby';
  const bridgeTitle = s.activeAgentLabel
    ? `Connected to ${s.activeAgentLabel} via MCP on ws://127.0.0.1:47831 — prompts typed there update FlowCyto live`
    : s.connected
      ? 'Local WebSocket bridge (:47831) is listening — open Claude Desktop, Cursor, or another linked MCP app to sync plots live'
      : 'Local WebSocket canvas bridge (ws://127.0.0.1:47831) is not active';
  const availableLocalClis = localClis.filter((c) => c.available);
  const activeCliInfo = localClis.find((c) => c.id === selectedCli);

  return (
    <Modal id="agent-hub-modal" title="Connect Your AI Subscription" close={close}>
      <div className="aiHero">
        <div className="row spread wrap">
          <strong>How AI works with FlowCyto (no API keys needed)</strong>
          <span
            className="bridge"
            style={{ marginLeft: 0 }}
            title={bridgeTitle}
            data-testid="agent-hub-bridge-badge"
          >
            <i className={s.activeAgentLabel ? 'online' : ''} />
            {bridgeLabel}
          </span>
        </div>
        {s.activeAgentLabel ? (
          <div className="aiConnectedStrip" data-testid="wizard-live-agent">
            <span className="nodePill ok">● Live MCP</span>
            <span className="smallText" style={{ color: 'var(--ink)' }}>
              <strong>Connected: {s.activeAgentLabel} (MCP)</strong> — Type prompts in{' '}
              <strong>{s.activeAgentLabel}</strong>; changes appear live in FlowCyto (<code>⌘Z</code> to undo).
            </span>
          </div>
        ) : (
          isDesktop &&
          linkedApps.length > 0 && (
            <div className="aiConnectedStrip" data-testid="wizard-connected-apps">
              <span className="nodePill ok">✓ Configured</span>
              <span className="smallText" style={{ color: 'var(--ink)' }}>
                <strong>{linkedApps.map((a) => a.label).join(' · ')}</strong>
              </span>
            </div>
          )
        )}
        <div className="aiHowGrid">
          <div className="aiHowItem">
            <strong>1. Chat in Claude Desktop / Cursor / Gemini (MCP)</strong>
            <span className="smallText">
              Open your linked AI app side-by-side and type prompts there — it calls FlowCyto&apos;s 29 local MCP
              tools and updates plots &amp; gates live here (<code>⌘Z</code> to undo).
            </span>
          </div>
          <div className="aiHowItem">
            <strong>2. Or chat &amp; automate directly inside FlowCyto</strong>
            <span className="smallText">
              {isDesktop
                ? 'Prompt your installed Local CLI (Claude Code, Codex, or Gemini CLI) directly below without switching windows, or use Offline Auto-Gate & Bio/Cyto Console.'
                : 'Use Auto-Gate, Panel Diagnostics, Compare Cohorts below, or the built-in Bio/Cyto Console — no external AI app needed.'}
            </span>
          </div>
        </div>
        {s.agentActivity.length > 0 && (
          <div className="aiActivityList" data-testid="agent-activity-feed">
            <small className="muted">Recent live MCP activity:</small>
            {s.agentActivity.slice(0, 4).map((ev, idx) => (
              <div key={idx} className="row spread smallText">
                <span>
                  <strong>{ev.clientDisplayName ?? 'MCP'}</strong> · <code>{ev.tool}</code> — {ev.summary}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {isDesktop && (
        <section className="agentCard" data-testid="desktop-local-cli-chat">
          <div className="row spread wrap">
            <div className="row wrap" style={{ gap: 8 }}>
              <strong>Chat Directly Inside FlowCyto (Local CLI)</strong>
              {cliRunning && (
                <span className="aiWorkingPill" data-testid="local-cli-working-pill">
                  <span className="aiWorkingDot" aria-hidden="true" />
                  Working · {(cliElapsedMs / 1000).toFixed(1)}s
                </span>
              )}
            </div>
            <label className="smallText row" style={{ gap: 5, cursor: 'pointer' }}>
              <input
                type="checkbox"
                data-testid="strict-offline-toggle"
                checked={strictOffline}
                onChange={(e) => void toggleStrictOffline(e.target.checked)}
              />
              Strict Offline Mode
            </label>
          </div>
          <div className="row wrap" style={{ gap: 6 }}>
            {localClis.map((cli) => (
              <button
                key={cli.id}
                type="button"
                data-testid={'local-cli-' + cli.id}
                disabled={!cli.available}
                className={selectedCli === cli.id && cli.available ? 'active' : ''}
                title={cli.available ? `Detected at ${cli.path}` : `${cli.label} not found in PATH`}
                onClick={() => setSelectedCli(cli.id)}
              >
                {cli.available ? '✓ ' : ''}
                {cli.label}
              </button>
            ))}
            {localClis.length > 0 && availableLocalClis.length === 0 && (
              <span className="smallText">
                No local CLI (<code>claude</code>, <code>codex</code>, <code>gemini</code>) found in PATH — use
                Claude Desktop via MCP below or the built-in Bio/Cyto Console.
              </span>
            )}
          </div>
          {strictOffline ? (
            <div className="warnBanner" role="status" data-testid="strict-offline-notice">
              <strong>Strict Offline Mode enabled:</strong> cloud-backed local AI CLIs are blocked. Use{' '}
              <strong>Offline Auto-Gate</strong>, <strong>Panel Diagnostics</strong>, or the built-in{' '}
              <strong>Bio/Cyto Console</strong>.
            </div>
          ) : (
            availableLocalClis.length > 0 && (
              <>
                <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
                  <label className="smallText row" style={{ gap: 6, alignItems: 'center' }}>
                    <span>Model</span>
                    <select
                      data-testid="local-cli-model-select"
                      aria-label="Select AI model"
                      value={usingCustomModel ? CUSTOM_MODEL_SENTINEL : currentCliModel}
                      onChange={(e) => {
                        const val = e.target.value;
                        if (val === CUSTOM_MODEL_SENTINEL) {
                          setCustomModelOpen((prev) => ({ ...prev, [selectedCli]: true }));
                        } else {
                          setCustomModelOpen((prev) => ({ ...prev, [selectedCli]: false }));
                          updateCliModel(selectedCli, val);
                        }
                      }}
                    >
                      {activeModelPresets.map((opt) => (
                        <option key={opt.id || 'default'} value={opt.id}>
                          {opt.label}
                        </option>
                      ))}
                      <option value={CUSTOM_MODEL_SENTINEL}>Custom model ID…</option>
                    </select>
                  </label>
                  {usingCustomModel && (
                    <input
                      type="text"
                      data-testid="local-cli-custom-model-input"
                      aria-label="Custom model ID"
                      placeholder={
                        selectedCli === 'claude'
                          ? 'e.g. claude-opus-5-5[1m] or claude-mythos-5-2[1m]'
                          : selectedCli === 'codex'
                            ? 'e.g. gpt-6.3-astra'
                            : 'e.g. gemini-4-neon'
                      }
                      value={currentCliModel}
                      onChange={(e) => updateCliModel(selectedCli, e.target.value)}
                      style={{ minWidth: 220, flex: '1 1 220px' }}
                    />
                  )}
                </div>
                {showClaude56Hint && (
                  <div
                    className="infoBanner"
                    role="note"
                    data-testid="claude-56-hint"
                    style={{
                      padding: '7px 9px',
                      fontSize: 11.5,
                      lineHeight: 1.4,
                      color: 'var(--mute)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                    }}
                  >
                    <span>
                      Note: Claude 5.6 (and latest aliases) can trigger extra bio/science warnings on routine cytometry
                      prompts.
                    </span>
                    <div className="row wrap" style={{ gap: 6 }}>
                      <button
                        type="button"
                        className="flat"
                        data-testid="claude-switch-sonnet-5-5"
                        style={{ fontSize: 11, padding: '2px 8px' }}
                        onClick={() => {
                          setCustomModelOpen((prev) => ({ ...prev, claude: false }));
                          updateCliModel('claude', 'claude-sonnet-5-5');
                        }}
                      >
                        Use Sonnet 5.5
                      </button>
                      <button
                        type="button"
                        className="flat"
                        data-testid="claude-switch-opus-5-5"
                        style={{ fontSize: 11, padding: '2px 8px' }}
                        onClick={() => {
                          setCustomModelOpen((prev) => ({ ...prev, claude: false }));
                          updateCliModel('claude', 'claude-opus-5-5');
                        }}
                      >
                        Use Opus 5.5
                      </button>
                    </div>
                  </div>
                )}
                <textarea
                  className="aiCliInput"
                  rows={2}
                  data-testid="local-cli-prompt-input"
                  placeholder={`Ask ${activeCliInfo?.label ?? 'Local CLI'} about "${s.sample.name}" (e.g., review my gating strategy or suggest FMO checks)...`}
                  value={cliPrompt}
                  onChange={(e) => setCliPrompt(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                      e.preventDefault();
                      void submitLocalCliPrompt();
                    }
                  }}
                />
                <div className="row spread wrap">
                  <label className="smallText row" style={{ gap: 5, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={includeContext}
                      onChange={(e) => setIncludeContext(e.target.checked)}
                    />
                    Include current sample metadata &amp; gate counts (no raw FCS)
                  </label>
                  <button
                    type="button"
                    className="primary"
                    data-testid="local-cli-send"
                    disabled={cliRunning || !cliPrompt.trim() || !activeCliInfo?.available}
                    onClick={() => void submitLocalCliPrompt()}
                  >
                    {cliRunning ? `Asking ${activeCliInfo?.label ?? 'CLI'}...` : `Ask ${activeCliInfo?.label ?? 'CLI'}`}
                  </button>
                </div>
                {cliRunning && (
                  <div
                    className="aiThinkingBar"
                    role="status"
                    aria-live="polite"
                    data-testid="local-cli-thinking"
                  >
                    <span className="aiThinkingDots" aria-hidden="true">
                      <span />
                      <span />
                      <span />
                    </span>
                    <span className="aiThinkingPhase">
                      <strong>{activeCliInfo?.label ?? selectedCli}</strong> · {cliPhase}
                    </span>
                    <span className="aiThinkingTimer">{(cliElapsedMs / 1000).toFixed(1)}s</span>
                  </div>
                )}
                {cliError && (
                  <p className="warn smallText" data-testid="local-cli-error" style={{ margin: 0 }}>
                    {cliError}
                  </p>
                )}
                {cliReply && (
                  <div
                    className={`diagBox${cliRunning ? ' aiReplyStreaming' : ''}`}
                    data-testid="local-cli-reply"
                  >
                    <div className="row spread">
                      <strong>
                        {activeCliInfo?.label ?? selectedCli}
                        {cliReplyModel ? ` (${cliReplyModel})` : ''} response
                      </strong>
                      <button
                        type="button"
                        className="flat"
                        onClick={() => void copyText(cliReply, 'Copied AI response')}
                      >
                        Copy
                      </button>
                    </div>
                    <pre ref={cliOutputRef} className="aiCliOutput">
                      {cliReply}
                      {cliRunning && <span className="aiStreamCursor" aria-hidden="true" />}
                    </pre>
                  </div>
                )}
              </>
            )
          )}
        </section>
      )}

      {isDesktop ? (
        <section className="agentCard" data-testid="desktop-ai-wizard">
          <div className="row spread wrap">
            <strong>Step 1 · Choose your AI app</strong>
            <div className="row wrap" style={{ gap: 6 }}>
              {linkedCount > 0 && (
                <span className="nodePill ok" data-testid="wizard-linked-summary">
                  ✓ {linkedCount} of {ALL_TARGET_IDS.length} linked
                </span>
              )}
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
          </div>
          {platformInfo && !platformInfo.nodeAvailable && (
            <div className="warnBanner" role="note">
              <strong>One quick prerequisite:</strong> install the free LTS version of <strong>Node.js</strong> from{' '}
              <code>nodejs.org</code> so your AI app can launch FlowCyto&apos;s bundled MCP server locally.
            </div>
          )}
          <div className="aiAppGrid" role="radiogroup" aria-label="Choose AI app">
            {AI_APPS.map((app) => {
              const st = app.id === 'all' ? null : agentStatuses[app.id];
              const isLinked =
                app.id === 'all'
                  ? linkedCount === ALL_TARGET_IDS.length
                  : Boolean(st?.configured && st?.mcpScriptValid);
              const needsRepair = app.id !== 'all' && Boolean(st?.configured && !st?.mcpScriptValid);
              return (
                <button
                  key={app.id}
                  type="button"
                  role="radio"
                  aria-checked={selectedApp === app.id}
                  data-testid={'ai-app-' + app.id}
                  className={
                    'aiAppBtn ' +
                    (selectedApp === app.id ? 'active ' : '') +
                    (isLinked ? 'linked' : needsRepair ? 'needsRepair' : '')
                  }
                  onClick={() => {
                    setSelectedApp(app.id);
                    setPreviewReports(null);
                    setConnectedAppLabel(null);
                    setConnectError('');
                  }}
                >
                  <span className="aiAppHead">
                    <span>{app.label}</span>
                    {isLinked && (
                      <em className="aiLinkedBadge" data-testid={'ai-linked-' + app.id}>
                        ✓ Linked
                      </em>
                    )}
                    {needsRepair && (
                      <em className="aiRepairBadge" data-testid={'ai-repair-' + app.id}>
                        ! Re-link
                      </em>
                    )}
                  </span>
                  <small>
                    {app.id === 'all' && linkedCount > 0 ? `${linkedCount}/9 linked` : app.hint}
                  </small>
                </button>
              );
            })}
          </div>

          <div className="row spread wrap" style={{ marginTop: 4 }}>
            <strong>Step 2 · Link FlowCyto&apos;s 26-tool MCP server</strong>
            <button
              type="button"
              className={selectedLinked ? '' : 'primary'}
              data-testid="wizard-preview-connect"
              disabled={busy}
              onClick={() => void previewConnect()}
            >
              {selectedNeedsRepair
                ? `Repair ${selectedMeta.label}`
                : selectedLinked
                  ? `Re-apply ${selectedMeta.label} Config`
                  : `Connect ${selectedMeta.label}`}
            </button>
          </div>

          {connectError && <p className="warn smallText">{connectError}</p>}

          {selectedNeedsRepair && !previewReports && !connectedAppLabel && (
            <div className="warnBanner" role="status" data-testid="wizard-needs-repair">
              <strong>{selectedMeta.label} config points to a moved FlowCyto path.</strong> Click{' '}
              <strong>Repair {selectedMeta.label}</strong> above to update{' '}
              <code>{selectedStatus?.configPath}</code>.
            </div>
          )}

          {selectedLinked && !previewReports && !connectedAppLabel && (
            <div className="infoBanner" role="status" data-testid="wizard-already-linked">
              <strong>✓ {selectedMeta.label} is already linked to FlowCyto.</strong> No need to reconnect or
              restart FlowCyto — just open <strong>{selectedMeta.label}</strong> (if it was already open before you
              linked it, quit &amp; reopen <strong>{selectedMeta.label}</strong> once) and paste a prompt in Step 3.
              {selectedStatus?.configPath && (
                <div className="smallText" style={{ marginTop: 4 }}>
                  Verified config: <code>{selectedStatus.configPath}</code>
                  {selectedMeta.cliCheck && (
                    <>
                      {' '}
                      · Terminal check: <code>{selectedMeta.cliCheck}</code>
                    </>
                  )}
                </div>
              )}
            </div>
          )}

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
              <strong>Connected to {connectedAppLabel}!</strong> One-time step: quit and reopen{' '}
              <strong>{connectedAppLabel}</strong> once <em>(you do not need to restart FlowCyto)</em>, then paste
              any prompt below directly into <strong>{connectedAppLabel}</strong>.
              {selectedMeta.cliCheck && (
                <div className="smallText" style={{ marginTop: 4 }}>
                  Verify anytime in terminal with <code>{selectedMeta.cliCheck}</code>.
                </div>
              )}
            </div>
          )}

          <div style={{ marginTop: 4 }}>
            <div className="smallText" style={{ marginBottom: 6 }}>
              <strong>
                Step 3 · Try it in {selectedApp === 'all' ? 'your AI app' : selectedMeta.label}
              </strong>{' '}
              (copy a prompt and paste it inside {selectedApp === 'all' ? 'your AI app' : selectedMeta.label}):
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
          <button
            type="button"
            data-testid="open-builtin-console"
            onClick={() => {
              s.setConsole(true);
              close();
            }}
          >
            <Icon name="console" size={14} />
            Open Built-in Bio/Cyto Console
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
