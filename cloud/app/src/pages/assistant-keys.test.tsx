import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import type { McpKey, McpKeysView } from '../api/client';
import { fakeApi } from '../test/fakeApi';
import { AssistantKeysPage } from './AssistantKeysPage';

const PLAINTEXT = `updraft_mcp_0123456789abcdef.${'a'.repeat(64)}`;
const KEY: McpKey = { keyId: '0123456789abcdef', label: 'Laptop', scopes: ['all:read'], prefix: 'updraft_mcp_0123456789abcdef',
  createdAt: '2026-12-18T00:00:00.000Z', expiresAt: '2099-03-18T00:00:00.000Z' };
const view = (over: Partial<McpKeysView> = {}): McpKeysView => ({
  keys: [], max: 5, scopes: ['jobs:read', 'jobs:write', 'config:read', 'insights:read', 'all:read', 'all:write'], defaultDays: 90, maxDays: 366, oauth: true, claudeConnectorAvailable: true, ...over,
});
const show = (api: ReturnType<typeof fakeApi>) => render(<MemoryRouter><AssistantKeysPage api={api} /></MemoryRouter>);

describe('AssistantKeysPage', () => {
  it('creates a key, shows it once with the endpoint and a command that keeps it out of argv, until dismissed', async () => {
    const createMcpKey = vi.fn().mockResolvedValue({ ...view({ keys: [KEY] }), key: KEY, plaintext: PLAINTEXT });
    show(fakeApi({ mcpKeys: vi.fn().mockResolvedValue(view()), createMcpKey }));
    const user = userEvent.setup();
    expect(await screen.findByText(`${window.location.origin}/api/mcp`)).toBeInTheDocument();
    await user.type(screen.getByLabelText('Name'), 'Laptop');
    await user.click(screen.getByRole('checkbox', { name: /jobs:write/ }));
    await user.click(screen.getByRole('button', { name: 'Create key' }));
    expect(createMcpKey).toHaveBeenCalledWith({ label: 'Laptop', scopes: ['all:read', 'jobs:write'] });
    expect(await screen.findByTestId('assistant-key-plaintext')).toHaveTextContent(PLAINTEXT);
    expect(screen.getByTestId('assistant-key-command')).toHaveTextContent("--header 'Authorization: Bearer ${UPDRAFT_MCP_KEY}'");
    expect(screen.getByTestId('assistant-key-command')).not.toHaveTextContent(PLAINTEXT);
    const row = screen.getByTestId(`assistant-key-${KEY.keyId}`);
    expect(row).toHaveTextContent('updraft_mcp_0123456789abcdef.…');
    expect(row).not.toHaveTextContent('a'.repeat(64));
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(document.body).not.toHaveTextContent(PLAINTEXT);
  });

  it("shows the server's refusal, such as a sign-in that is too old", async () => {
    const createMcpKey = vi.fn().mockRejectedValue(new Error('For your security, sign out and sign in again, then create the key within 15 minutes'));
    show(fakeApi({ mcpKeys: vi.fn().mockResolvedValue(view()), createMcpKey }));
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('Name'), 'Laptop');
    await user.click(screen.getByRole('button', { name: 'Create key' }));
    expect(await screen.findByText(/sign in again/)).toBeInTheDocument();
  });

  it('revokes a key', async () => {
    const revokeMcpKey = vi.fn().mockResolvedValue(view());
    show(fakeApi({ mcpKeys: vi.fn().mockResolvedValue(view({ keys: [KEY] })), revokeMcpKey }));
    const row = await screen.findByTestId(`assistant-key-${KEY.keyId}`);
    await userEvent.click(within(row).getByRole('button', { name: 'Revoke' }));
    expect(revokeMcpKey).toHaveBeenCalledWith(KEY.keyId);
    await waitFor(() => expect(screen.queryByTestId(`assistant-key-${KEY.keyId}`)).toBeNull());
  });
});

describe('AssistantKeysPage connected apps', () => {
  it('lists an OAuth connection as a connected app, without a key prefix, and disconnects it', async () => {
    const conn: McpKey = { ...KEY, keyId: 'fedcba9876543210', label: 'Claude', prefix: 'updraft_mcp_fedcba9876543210', kind: 'oauth', returnsTo: 'claude.ai' };
    const revokeMcpKey = vi.fn().mockResolvedValue(view());
    show(fakeApi({ mcpKeys: vi.fn().mockResolvedValue(view({ keys: [conn] })), revokeMcpKey }));
    const row = await screen.findByTestId(`assistant-key-${conn.keyId}`);
    expect(row).toHaveTextContent('Connected app · returns to claude.ai');
    expect(row).not.toHaveTextContent('updraft_mcp_');
    await userEvent.setup().click(within(row).getByRole('button', { name: 'Disconnect' }));
    expect(revokeMcpKey).toHaveBeenCalledWith(conn.keyId);
  });
});

describe('AssistantKeysPage connection instructions', () => {
  it('always shows how to connect the Claude app, Claude Code and other clients, before any key exists', async () => {
    show(fakeApi({ mcpKeys: vi.fn().mockResolvedValue(view()) }));
    const card = await screen.findByTestId('assistant-connect');
    expect(within(card).getByTestId('assistant-endpoint')).toHaveTextContent(`${window.location.origin}/api/mcp`);
    expect(within(card).getByTestId('connect-claude-app')).toHaveTextContent('Add custom connector');
    expect(within(card).getByTestId('assistant-add-command')).toHaveTextContent(
      `claude mcp add --transport http --scope user updraft ${window.location.origin}/api/mcp --header 'Authorization: Bearer \${UPDRAFT_MCP_KEY}'`);
    expect(within(card).getByTestId('connect-claude-code-oauth')).toHaveTextContent('/mcp');
    expect(within(card).getByTestId('connect-other')).toHaveTextContent('Authorization: Bearer <your key>');
  });

  it('says the Claude app cannot connect when this deployment has no OAuth sign-in', async () => {
    show(fakeApi({ mcpKeys: vi.fn().mockResolvedValue(view({ oauth: false, claudeConnectorAvailable: false })) }));
    const app = await screen.findByTestId('connect-claude-app');
    expect(app).toHaveTextContent('cannot connect yet');
    expect(app).not.toHaveTextContent('Add custom connector');
    expect(screen.queryByTestId('connect-claude-code-oauth')).not.toBeInTheDocument();
    expect(screen.getByTestId('assistant-add-command')).toBeInTheDocument();
  });
});

describe('AssistantKeysPage with OAuth on but Claude\'s callback not allowed', () => {
  it('does not offer the Claude app, and still offers Claude Code\'s sign-in without a key', async () => {
    show(fakeApi({ mcpKeys: vi.fn().mockResolvedValue(view({ oauth: true, claudeConnectorAvailable: false })) }));
    const app = await screen.findByTestId('connect-claude-app');
    expect(app).toHaveTextContent("does not allow Claude's callback address");
    expect(app).not.toHaveTextContent('Add custom connector');
    expect(screen.getByTestId('connect-claude-code-oauth')).toHaveTextContent('/mcp');
  });
});
