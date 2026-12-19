import { describe, expect, it } from 'vitest';
import {
  FlowCytoMcpEngine,
  formatMcpClientDisplayName,
  type AgentActivityPayload,
  type AgentPresencePayload,
  type WsBridgeBroadcaster,
  type WsBridgeMessage,
} from '../src/index.js';

function createMockBridge() {
  const sent: WsBridgeMessage[] = [];
  const bridge: WsBridgeBroadcaster = {
    broadcast(msg: WsBridgeMessage) {
      sent.push(msg);
      return 1;
    },
  };
  return { bridge, sent };
}

describe('MCP live client presence & activity broadcasts', () => {
  it('formats common MCP client identifiers into readable display names', () => {
    expect(formatMcpClientDisplayName('claude-ai')).toBe('Claude Desktop');
    expect(formatMcpClientDisplayName('claude-desktop')).toBe('Claude Desktop');
    expect(formatMcpClientDisplayName('claude-code')).toBe('Claude Code');
    expect(formatMcpClientDisplayName('cursor')).toBe('Cursor');
    expect(formatMcpClientDisplayName('codex')).toBe('Codex CLI');
    expect(formatMcpClientDisplayName('gemini-cli')).toBe('Gemini CLI');
    expect(formatMcpClientDisplayName('antigravity')).toBe('Antigravity');
    expect(formatMcpClientDisplayName('windsurf')).toBe('Windsurf');
    expect(formatMcpClientDisplayName('my_custom_agent')).toBe('My Custom Agent');
    expect(formatMcpClientDisplayName('   ')).toBe('MCP Client');
  });

  it('broadcasts agent_presence connected on initialize, attaches client metadata to agent_activity, and broadcasts disconnected on close', async () => {
    const { bridge, sent } = createMockBridge();
    const engine = new FlowCytoMcpEngine({
      wsBridge: bridge,
      preloadStarterFixture: true,
    });

    const initResp = await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        clientInfo: { name: 'claude-ai', version: '0.9.1' },
      },
    });
    expect(initResp?.error).toBeUndefined();

    const connectedMsg = sent.find((m) => m.type === 'agent_presence');
    expect(connectedMsg).toBeDefined();
    expect(typeof connectedMsg?.timestamp).toBe('string');
    const presence = connectedMsg?.payload as AgentPresencePayload;
    expect(presence.clientName).toBe('claude-ai');
    expect(presence.displayName).toBe('Claude Desktop');
    expect(presence.clientVersion).toBe('0.9.1');
    expect(presence.state).toBe('connected');
    expect(presence.clientId).toContain('claude-ai-');

    const callResp = await engine.handleRequestAsync({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'inspect',
        arguments: {},
      },
    });
    expect(callResp?.error).toBeUndefined();

    const activityMsg = sent.find((m) => m.type === 'agent_activity');
    expect(activityMsg).toBeDefined();
    const activity = activityMsg?.payload as AgentActivityPayload;
    expect(activity.tool).toBe('inspect');
    expect(activity.clientName).toBe('claude-ai');
    expect(activity.clientDisplayName).toBe('Claude Desktop');

    engine.disconnectClient();
    const presenceMsgs = sent.filter((m) => m.type === 'agent_presence');
    expect(presenceMsgs).toHaveLength(2);
    const disconnected = presenceMsgs[1].payload as AgentPresencePayload;
    expect(disconnected.clientId).toBe(presence.clientId);
    expect(disconnected.displayName).toBe('Claude Desktop');
    expect(disconnected.state).toBe('disconnected');

    // Calling disconnectClient twice is a safe no-op
    engine.disconnectClient();
    expect(sent.filter((m) => m.type === 'agent_presence')).toHaveLength(2);
  });
});
