import { describe, expect, it } from 'vitest';
import {
  CLI_DEFAULT_MODEL,
  CUSTOM_MODEL_SENTINEL,
  DEFAULT_LOCAL_CLI_MODELS,
  LOCAL_CLI_MODEL_OPTIONS,
  getCliModelPresets,
  getDefaultCliModel,
  isClaude56OrRollingSelection,
  resolveCliModelSelection,
  resolveEffectiveCliModel,
} from '../src/store/localCliModels';

describe('local CLI AI model catalog', () => {
  it('defaults Claude to pinned claude-sonnet-5-5 and orders 5.5 & 5.2 ahead of 5.6 and rolling aliases', () => {
    expect(DEFAULT_LOCAL_CLI_MODELS.claude).toBe('claude-sonnet-5-5');
    expect(getDefaultCliModel('claude')).toBe('claude-sonnet-5-5');
    expect(resolveCliModelSelection('claude', {})).toBe('claude-sonnet-5-5');
    // Explicit saved CLI default ('') is preserved
    expect(resolveCliModelSelection('claude', { claude: CLI_DEFAULT_MODEL })).toBe(CLI_DEFAULT_MODEL);

    const claudeIds = LOCAL_CLI_MODEL_OPTIONS.claude.map((m) => m.id);
    for (const id of [
      'claude-sonnet-5-5',
      'claude-opus-5-5',
      'claude-haiku-5-5',
      'claude-fable-5-2',
      'claude-mythos-5-2[1m]',
      'claude-opus-5',
      'claude-sonnet-5',
      'claude-haiku-5',
      'claude-opus-5-6',
      'claude-sonnet-5-6',
      'claude-opus-4-6',
      'claude-sonnet-4-6',
      'sonnet',
      'opus',
      'haiku',
      CLI_DEFAULT_MODEL,
    ]) {
      expect(claudeIds).toContain(id);
    }

    // 5.5 and 5.2 pinned models appear ahead of 5.6 and rolling aliases
    expect(claudeIds.indexOf('claude-sonnet-5-5')).toBeLessThan(claudeIds.indexOf('claude-opus-5-6'));
    expect(claudeIds.indexOf('claude-opus-5-5')).toBeLessThan(claudeIds.indexOf('claude-sonnet-5-6'));
    expect(claudeIds.indexOf('claude-haiku-5-5')).toBeLessThan(claudeIds.indexOf('claude-opus-5-6'));
    expect(claudeIds.indexOf('claude-fable-5-2')).toBeLessThan(claudeIds.indexOf('claude-opus-5-6'));
    expect(claudeIds.indexOf('claude-opus-5')).toBeLessThan(claudeIds.indexOf('claude-opus-5-6'));
    expect(claudeIds.indexOf('claude-sonnet-5')).toBeLessThan(claudeIds.indexOf('claude-sonnet-5-6'));
    expect(claudeIds.indexOf('claude-haiku-5')).toBeLessThan(claudeIds.indexOf('claude-opus-5-6'));
    expect(claudeIds.indexOf('claude-mythos-5-2[1m]')).toBeLessThan(claudeIds.indexOf('sonnet'));
    expect(claudeIds.indexOf('claude-opus-5-6')).toBeLessThan(claudeIds.indexOf('opus'));
  });

  it('flags Claude 5.6 and rolling opus/sonnet aliases for the inline note, but not 5.5, 5.2, 4.6, or other providers', () => {
    expect(isClaude56OrRollingSelection('claude', 'claude-opus-5-6')).toBe(true);
    expect(isClaude56OrRollingSelection('claude', 'claude-sonnet-5-6')).toBe(true);
    expect(isClaude56OrRollingSelection('claude', 'claude-opus-5-6-20261201')).toBe(true);
    expect(isClaude56OrRollingSelection('claude', 'claude-sonnet-5-6[1m]')).toBe(true);
    expect(isClaude56OrRollingSelection('claude', 'opus')).toBe(true);
    expect(isClaude56OrRollingSelection('claude', 'sonnet')).toBe(true);

    expect(isClaude56OrRollingSelection('claude', 'claude-sonnet-5-5')).toBe(false);
    expect(isClaude56OrRollingSelection('claude', 'claude-opus-5-5')).toBe(false);
    expect(isClaude56OrRollingSelection('claude', 'claude-haiku-5-5')).toBe(false);
    expect(isClaude56OrRollingSelection('claude', 'claude-fable-5-2')).toBe(false);
    expect(isClaude56OrRollingSelection('claude', 'claude-mythos-5-2[1m]')).toBe(false);
    expect(isClaude56OrRollingSelection('claude', 'claude-opus-5')).toBe(false);
    expect(isClaude56OrRollingSelection('claude', 'claude-sonnet-5')).toBe(false);
    expect(isClaude56OrRollingSelection('claude', 'claude-haiku-5')).toBe(false);
    expect(isClaude56OrRollingSelection('claude', 'claude-opus-4-6')).toBe(false);
    expect(isClaude56OrRollingSelection('claude', 'claude-sonnet-4-6')).toBe(false);
    expect(isClaude56OrRollingSelection('claude', 'haiku')).toBe(false);
    expect(isClaude56OrRollingSelection('claude', CLI_DEFAULT_MODEL)).toBe(false);
    expect(isClaude56OrRollingSelection('codex', 'gpt-6.3-astra')).toBe(false);
    expect(isClaude56OrRollingSelection('gemini', 'gemini-4-neon')).toBe(false);
  });

  it('exposes the full pinned Codex and Gemini model catalogs', () => {
    const codexIds = LOCAL_CLI_MODEL_OPTIONS.codex.map((m) => m.id);
    expect(codexIds).toEqual([
      'gpt-6.3-astra',
      'gpt-6.2-astra',
      'gpt-6.2-sol',
      'gpt-6.1-terra',
      'gpt-6.1-sol',
      'gpt-6-astra',
      'gpt-6-sol',
      'gpt-6-luna',
      'gpt-5.4',
      'gpt-5.4-mini',
      'gpt-5.3-codex',
      CLI_DEFAULT_MODEL,
    ]);

    const geminiIds = LOCAL_CLI_MODEL_OPTIONS.gemini.map((m) => m.id);
    expect(geminiIds).toEqual([
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-3.8-flash',
      'gemini-3.1-pro-preview',
      'gemini-3.5-flash-lite',
      'gemini-2.5-pro',
      'gemini-2.5-flash',
      CLI_DEFAULT_MODEL,
    ]);

    expect(getCliModelPresets('unknown')).toEqual([{ id: CLI_DEFAULT_MODEL, label: 'CLI default' }]);
  });

  it('resolves pinned, bracketed [1m], blank, and sentinel model selections cleanly', () => {
    expect(resolveEffectiveCliModel('claude-mythos-5-2[1m]')).toBe('claude-mythos-5-2[1m]');
    expect(resolveEffectiveCliModel('  claude-opus-5-5[1m]  ')).toBe('claude-opus-5-5[1m]');
    expect(resolveEffectiveCliModel(CLI_DEFAULT_MODEL)).toBeNull();
    expect(resolveEffectiveCliModel('   ')).toBeNull();
    expect(resolveEffectiveCliModel(CUSTOM_MODEL_SENTINEL)).toBeNull();
  });
});
