export type LocalCliId = 'claude' | 'codex' | 'gemini';

export type CliModelOption = {
  id: string;
  label: string;
};

export const CLI_DEFAULT_MODEL = '';
export const CUSTOM_MODEL_SENTINEL = '__custom__';
export const CLI_MODEL_STORAGE_KEY = 'flowcyto:local-cli-models';

/**
 * Default model per local CLI provider.
 *
 * Claude defaults to pinned `claude-sonnet-5-5` so researchers avoid Claude 5.6
 * false-positive bio/science warnings on routine flow cytometry prompts.
 */
export const DEFAULT_LOCAL_CLI_MODELS: Record<LocalCliId, string> = {
  claude: 'claude-sonnet-5-5',
  codex: 'gpt-6.3-astra',
  gemini: 'gemini-4-neon',
};

/**
 * Curated per-provider model presets matching FigSmith's pinned model catalog.
 *
 * For Claude, explicit 5.5 and 5.2 series IDs appear ahead of 5.6 and rolling
 * aliases (`sonnet`/`opus`/`haiku`).
 */
export const LOCAL_CLI_MODEL_OPTIONS: Record<LocalCliId, readonly CliModelOption[]> = {
  claude: [
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (Recommended · pinned 5.5)' },
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 (5.5 Flagship)' },
    { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 (5.5 Fast)' },
    { id: 'claude-fable-5-2', label: 'Claude Fable 5.2 (5.2)' },
    { id: 'claude-mythos-5-2[1m]', label: 'Claude Mythos 5.2 (1M)' },
    { id: 'claude-opus-5', label: 'Claude Opus 5 (5 Series)' },
    { id: 'claude-sonnet-5', label: 'Claude Sonnet 5 (5 Series)' },
    { id: 'claude-haiku-5', label: 'Claude Haiku 5 (5 Series Fast)' },
    { id: 'claude-opus-5-6', label: 'Claude Opus 5.6' },
    { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6' },
    { id: 'claude-opus-4-6', label: 'Claude Opus 4.6 (Legacy)' },
    { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6 (Legacy)' },
    { id: 'sonnet', label: 'Claude Sonnet (latest alias)' },
    { id: 'opus', label: 'Claude Opus (latest alias)' },
    { id: 'haiku', label: 'Claude Haiku (latest alias)' },
    { id: CLI_DEFAULT_MODEL, label: 'CLI default (inherit ~/.claude/settings.json)' },
  ],
  codex: [
    { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra (Flagship)' },
    { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' },
    { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
    { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
    { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
    { id: 'gpt-6-astra', label: 'GPT-6 Astra' },
    { id: 'gpt-6-sol', label: 'GPT-6 Sol' },
    { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
    { id: 'gpt-5.4', label: 'GPT-5.4' },
    { id: 'gpt-5.4-mini', label: 'GPT-5.4 Mini' },
    { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex' },
    { id: CLI_DEFAULT_MODEL, label: 'CLI default (inherit ~/.codex/config.toml)' },
  ],
  gemini: [
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon' },
    { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
    { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
    { id: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro Preview' },
    { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite' },
    { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
    { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
    { id: CLI_DEFAULT_MODEL, label: 'CLI default (inherit ~/.gemini/settings.json)' },
  ],
};

export function getCliModelPresets(cliId: string): readonly CliModelOption[] {
  return (LOCAL_CLI_MODEL_OPTIONS as Record<string, readonly CliModelOption[]>)[cliId] ?? [
    { id: CLI_DEFAULT_MODEL, label: 'CLI default' },
  ];
}

export function getDefaultCliModel(cliId: string): string {
  return (DEFAULT_LOCAL_CLI_MODELS as Record<string, string>)[cliId] ?? CLI_DEFAULT_MODEL;
}

export function resolveCliModelSelection(cliId: string, savedModels: Record<string, string>): string {
  return savedModels[cliId] ?? getDefaultCliModel(cliId);
}

export function resolveEffectiveCliModel(selection: string): string | null {
  const trimmed = selection.trim();
  if (!trimmed || trimmed === CUSTOM_MODEL_SENTINEL) return null;
  return trimmed;
}

/**
 * Returns true when the active Claude selection targets 5.6 or a rolling alias
 * (`opus`/`sonnet`) that resolves to 5.6, so the UI can show a quiet inline note
 * with one-click switches to pinned 5.5 models.
 */
export function isClaude56OrRollingSelection(cliId: string, modelValue: string): boolean {
  if (cliId !== 'claude') return false;
  const eff = resolveEffectiveCliModel(modelValue);
  if (!eff) return false;
  const norm = eff.toLowerCase();
  return (
    norm === 'opus' ||
    norm === 'sonnet' ||
    norm.startsWith('claude-opus-5-6') ||
    norm.startsWith('claude-sonnet-5-6')
  );
}

export function loadSavedCliModels(): Record<string, string> {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(CLI_MODEL_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return Object.fromEntries(
        Object.entries(parsed as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      );
    }
  } catch {
    // ignore storage errors
  }
  return {};
}

export function saveCliModels(map: Record<string, string>): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(CLI_MODEL_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}
