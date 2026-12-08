import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, type AgentKeysView } from '../api/client';
import { fakeApi } from '../test/fakeApi';
import { AgentKeysPage } from './AgentKeysPage';

const KEY = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123';
const view = (over: Partial<AgentKeysView> = {}): AgentKeysView => ({
  keys: [
    { name: 'ANTHROPIC_API_KEY', configured: true, required: true, lastRotatedAt: '2026-11-20T10:00:00.000Z', lastRotatedBy: 'pat', lastUsed: { at: '2026-11-21T10:00:00.000Z', ok: false } },
    { name: 'CODEX_API_KEY', configured: false, required: false },
  ],
  refusals: [],
  ...over,
});

const show = (api: ReturnType<typeof fakeApi>) =>
  render(
    <MemoryRouter initialEntries={['/installations/55/keys']}>
      <Routes>
        <Route path="/installations/:id/keys" element={<AgentKeysPage api={api} />} />
      </Routes>
    </MemoryRouter>,
  );

describe('AgentKeysPage', () => {
  it('shows what a key is for, whether it works, and where the value is never shown', async () => {
    show(fakeApi({ agentKeys: async () => view({ refusals: [{ at: '2026-11-21T09:00:00.000Z', deliveryId: 'd', repository: 'acme/web', issue: 3, reason: 'CODEX_API_KEY is not set' }] }) }));
    const claude = await screen.findByTestId('key-ANTHROPIC_API_KEY');
    expect(within(claude).getByText('Last job failed')).toBeInTheDocument();
    expect(within(claude).getByText('Used by your configuration')).toBeInTheDocument();
    expect(within(claude).getByText(/Last rotated/)).toHaveTextContent('by pat');
    expect(screen.getByTestId('key-failed-ANTHROPIC_API_KEY')).toHaveTextContent('often not the key');
    // A key that is set shows no input until it is rotated.
    expect(within(claude).queryByLabelText('New key')).toBeNull();
    // An agent the configuration does not use waits under "Other agents", with the steps to get its key.
    const codex = within(screen.getByTestId('other-agents')).getByTestId('key-CODEX_API_KEY');
    expect(within(codex).getByText('Not set')).toBeInTheDocument();
    expect(within(codex).getByRole('link', { name: /API keys on the OpenAI platform/ })).toHaveAttribute('href', 'https://platform.openai.com/api-keys');
    expect(within(codex).getByTestId('key-steps-CODEX_API_KEY')).toHaveTextContent('Paste it here.');
    expect(within(codex).getByRole('link', { name: /Get API key/ })).toHaveAttribute('href', 'https://platform.openai.com/api-keys');
    expect(within(codex).getByRole('link', { name: /Setup guide/ })).toHaveAttribute('href', 'https://learn.chatgpt.com/docs/auth#sign-in-with-an-api-key');
    expect(within(codex).getByRole('link', { name: /OpenAI API key creation/ })).toHaveAttribute('href', 'https://developers.openai.com/api/docs/quickstart#create-and-export-an-api-key');
    // The guide stays when a key is already saved, for rotation.
    expect(within(claude).getByRole('link', { name: /Get API key/ })).toHaveAttribute('href', 'https://platform.claude.com/settings/keys');
    expect(within(claude).getByRole('link', { name: /Setup guide/ })).toHaveAttribute('href', 'https://platform.claude.com/docs/en/get-api-key');
    expect(screen.getByTestId('refusals')).toHaveTextContent('acme/web#3: CODEX_API_KEY is not set');
    expect(screen.getByTestId('keys-privacy')).toHaveTextContent('never shown again');
  });

  it('says up front when a required key is missing, puts it first with its steps, and says when all are set', async () => {
    show(
      fakeApi({
        agentKeys: async () =>
          view({ keys: [{ name: 'CODEX_API_KEY', configured: false, required: false }, { name: 'KIRO_API_KEY', configured: false, required: false }, { name: 'ANTHROPIC_API_KEY', configured: false, required: true }] }),
      }),
    );
    expect(await screen.findByTestId('keys-needed')).toHaveTextContent('Add your Anthropic key to start running jobs');
    const cards = screen.getAllByTestId(/^key-[A-Z_]+$/);
    expect(cards[0]).toHaveAttribute('data-testid', 'key-ANTHROPIC_API_KEY');
    expect(screen.getByTestId('key-steps-ANTHROPIC_API_KEY')).toHaveTextContent('Create key');
    expect(screen.getByTestId('other-agents')).toHaveTextContent('Other agents (Codex, Kiro)');
  });

  it('lists the Kiro key like any other, with no not-enabled notice', async () => {
    show(fakeApi({ agentKeys: async () => view({ keys: [{ name: 'ANTHROPIC_API_KEY', configured: false, required: true }, { name: 'KIRO_API_KEY', configured: false, required: false }] }) }));
    expect(await screen.findByTestId('key-KIRO_API_KEY')).toBeInTheDocument();
    expect(screen.queryByTestId('kiro-not-enabled')).toBeNull();
  });

  it('says so when every agent the configuration runs has its key', async () => {
    show(fakeApi({ agentKeys: async () => view({ keys: [{ name: 'ANTHROPIC_API_KEY', configured: true, required: true, lastRotatedAt: '2026-11-20T10:00:00.000Z', lastUsed: { at: '2026-11-21T10:00:00.000Z', ok: true } }, { name: 'CODEX_API_KEY', configured: false, required: false }] }) }));
    expect(await screen.findByTestId('keys-ready')).toHaveTextContent('Every agent your configuration runs has its key');
    expect(within(screen.getByTestId('key-ANTHROPIC_API_KEY')).getByText('Working')).toBeInTheDocument();
  });

  it("guides a Kiro key, including the organization's admin step, and saves it without a provider check", async () => {
    const calls: unknown[][] = [];
    const user = userEvent.setup();
    const kiro = { name: 'KIRO_API_KEY', configured: false, required: true };
    show(
      fakeApi({
        agentKeys: async () => view({ keys: [kiro, { name: 'ANTHROPIC_API_KEY', configured: false, required: false }] }),
        setAgentKey: async (...args) => {
          calls.push(args);
          return view({ keys: [{ ...kiro, configured: true, lastRotatedAt: new Date().toISOString(), lastRotatedBy: 'pat' }, { name: 'ANTHROPIC_API_KEY', configured: false, required: false }] });
        },
      }),
    );
    const card = await screen.findByTestId('key-KIRO_API_KEY');
    expect(within(card).getByTestId('key-steps-KIRO_API_KEY')).toHaveTextContent('IAM Identity Center');
    // The guide links are on the Kiro card too, and the unchecked-key messaging is kept.
    expect(within(card).getByRole('link', { name: /Get API key/ })).toHaveAttribute('href', 'https://app.kiro.dev/');
    expect(within(card).getByRole('link', { name: /Setup guide/ })).toHaveAttribute('href', 'https://kiro.dev/docs/getting-started/authentication/#generate-an-api-key');
    expect(within(card).getByRole('link', { name: /Enable API keys for an organization/ })).toHaveAttribute('href', 'https://kiro.dev/docs/enterprise/governance/api-keys/');
    const field = within(card).getByLabelText('Kiro API key');
    await user.type(field, KEY);
    expect(within(card).getByText(/looks like an Anthropic key/)).toBeInTheDocument();
    await user.clear(field);
    await user.type(field, 'kiro_abcdefghijklmnopqrstuvwxyz012345');
    await user.click(within(card).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls).toEqual([[55, 'KIRO_API_KEY', 'kiro_abcdefghijklmnopqrstuvwxyz012345']]));
    expect(await screen.findByTestId('key-saved-KIRO_API_KEY')).toHaveTextContent('Your next Kiro job will use it');
    expect(within(screen.getByTestId('key-KIRO_API_KEY')).getByText(/the first job is the check/)).toBeInTheDocument();
  });

  it('catches a key pasted under the wrong provider before sending anything', async () => {
    const setAgentKey = vi.fn();
    const user = userEvent.setup();
    show(fakeApi({ agentKeys: async () => view(), setAgentKey }));
    const codex = await screen.findByTestId('key-CODEX_API_KEY');
    await user.type(within(codex).getByLabelText('OpenAI API key'), KEY);
    expect(within(codex).getByText(/looks like an Anthropic key/)).toBeInTheDocument();
    expect(within(codex).getByRole('button', { name: 'Check and save' })).toBeDisabled();
    expect(setAgentKey).not.toHaveBeenCalled();
  });

  it('rotates: the form opens on demand, the key is sent once, cleared, and confirmed', async () => {
    const calls: unknown[][] = [];
    const user = userEvent.setup();
    show(
      fakeApi({
        agentKeys: async () => view(),
        setAgentKey: async (...args) => {
          calls.push(args);
          return view({ keys: [{ name: 'ANTHROPIC_API_KEY', configured: true, required: true, lastRotatedAt: new Date().toISOString(), lastRotatedBy: 'pat' }, { name: 'CODEX_API_KEY', configured: false, required: false }] });
        },
      }),
    );
    const row = await screen.findByTestId('key-ANTHROPIC_API_KEY');
    await user.click(within(row).getByRole('button', { name: 'Rotate key' }));
    const field = within(row).getByLabelText('New key');
    expect(field).toHaveFocus();
    expect(field).toHaveAttribute('type', 'password');
    await user.type(field, KEY);
    await user.click(within(row).getByRole('button', { name: 'Check and replace' }));
    await waitFor(() => expect(calls).toEqual([[55, 'ANTHROPIC_API_KEY', KEY]]));
    expect(await screen.findByTestId('key-saved-ANTHROPIC_API_KEY')).toHaveTextContent('Anthropic accepted the key');
    expect(screen.queryByLabelText('New key')).toBeNull();
    expect(document.body.textContent).not.toContain(KEY);
  });

  it('removes a key after a confirmation that says what stops working, and points to revoking it with the provider', async () => {
    const calls: unknown[][] = [];
    const user = userEvent.setup();
    show(
      fakeApi({
        agentKeys: async () => view(),
        removeAgentKey: async (...args) => {
          calls.push(args);
          return view({ keys: [{ name: 'ANTHROPIC_API_KEY', configured: false, required: true }, { name: 'CODEX_API_KEY', configured: false, required: false }] });
        },
      }),
    );
    const row = await screen.findByTestId('key-ANTHROPIC_API_KEY');
    await user.click(within(row).getByRole('button', { name: 'Remove key' }));
    const confirm = within(row).getByTestId('key-confirm-remove-ANTHROPIC_API_KEY');
    expect(confirm).toHaveTextContent('will not start until you save a key again');
    expect(confirm).toHaveTextContent('does not revoke the key with Anthropic');
    // Cancel changes nothing.
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(calls).toEqual([]);
    await user.click(within(row).getByRole('button', { name: 'Remove key' }));
    await user.click(within(within(row).getByTestId('key-confirm-remove-ANTHROPIC_API_KEY')).getByRole('button', { name: 'Remove key' }));
    // Sent with the "last rotated" the page showed, so a key rotated meanwhile is kept.
    await waitFor(() => expect(calls).toEqual([[55, 'ANTHROPIC_API_KEY', '2026-11-20T10:00:00.000Z']]));
    const removed = await screen.findByTestId('key-removed-ANTHROPIC_API_KEY');
    expect(within(removed).getByRole('link', { name: /API keys/ })).toHaveAttribute('href', 'https://platform.claude.com/settings/keys');
    expect(within(screen.getByTestId('key-ANTHROPIC_API_KEY')).getByText('Not set')).toBeInTheDocument();
    expect(screen.getByTestId('keys-needed')).toHaveTextContent('Add your Anthropic key');
  });

  it('says why when a removal is refused, and keeps the key', async () => {
    const user = userEvent.setup();
    show(fakeApi({ agentKeys: async () => view(), removeAgentKey: async () => { throw new ApiError(409, 'key_changed', 'the ANTHROPIC_API_KEY was replaced since this page loaded; nothing was removed. Reload and try again'); } }));
    const row = await screen.findByTestId('key-ANTHROPIC_API_KEY');
    await user.click(within(row).getByRole('button', { name: 'Remove key' }));
    await user.click(within(within(row).getByTestId('key-confirm-remove-ANTHROPIC_API_KEY')).getByRole('button', { name: 'Remove key' }));
    expect(await screen.findByTestId('keys-remove-error')).toHaveTextContent('replaced since this page loaded');
    expect(within(row).getByText('Last job failed')).toBeInTheDocument();
  });

  it('keeps what was typed when the provider refuses it, and says why next to the field', async () => {
    const user = userEvent.setup();
    show(fakeApi({ agentKeys: async () => view(), setAgentKey: async () => { throw new ApiError(400, 'invalid_key', 'Anthropic rejected that key; nothing was changed'); } }));
    const row = await screen.findByTestId('key-CODEX_API_KEY');
    await user.type(within(row).getByLabelText('OpenAI API key'), 'sk-whatever-1234567890123456');
    await user.click(within(row).getByRole('button', { name: 'Check and save' }));
    expect(await screen.findByTestId('keys-save-error')).toHaveTextContent('rejected that key');
    expect(within(row).getByLabelText('OpenAI API key')).toHaveValue('sk-whatever-1234567890123456');
  });

  describe('Connect ChatGPT account', () => {
    const base = { configured: true, enabled: true, worker: null };
    const link = () => screen.queryByRole('link', { name: 'Connect ChatGPT account →' });

    it('links to the Codex page when the deployment can run Codex on a ChatGPT plan, and leaves Claude\'s link as it was', async () => {
      show(fakeApi({ agentKeys: async () => view(), nativeClaude: async () => ({ ...base, codexAvailable: true }) }));
      expect(await screen.findByRole('link', { name: 'Connect ChatGPT account →' })).toHaveAttribute('href', '/installations/55/subscriptions');
      expect(screen.getByRole('link', { name: 'Connect Claude account →' })).toHaveAttribute('href', '/installations/55/subscriptions');
    });

    it('is hidden when Codex is not available, and when the read fails', async () => {
      for (const nativeClaude of [async () => ({ ...base, codexAvailable: false }), async () => base, async () => { throw new Error('down'); }]) {
        const { unmount } = show(fakeApi({ agentKeys: async () => view(), nativeClaude }));
        await screen.findByTestId('agent-keys');
        await waitFor(() => expect(link()).toBeNull());
        expect(screen.getByRole('link', { name: 'Connect Claude account →' })).toBeInTheDocument();
        unmount();
      }
    });

    it('says Connected or Needs sign-in, as words only', async () => {
      const worker = (status: 'connected' | 'auth-required') => ({ ...base, worker: { status, online: true, busy: false, lastHeartbeatAt: '2026-11-26T10:00:00Z', workerVersion: 'v1' } });
      const { unmount } = show(fakeApi({ agentKeys: async () => view(), nativeClaude: async () => ({ ...base, codexAvailable: true }), nativeCodex: async () => worker('connected') }));
      expect(await screen.findByText('Connected')).toBeInTheDocument();
      unmount();
      show(fakeApi({ agentKeys: async () => view(), nativeClaude: async () => ({ ...base, codexAvailable: true }), nativeCodex: async () => worker('auth-required') }));
      expect(await screen.findByText('Needs sign-in')).toBeInTheDocument();
    });
  });
});
