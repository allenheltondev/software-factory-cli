import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Navigate, Route, Routes, useLocation } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { fakeApi } from '../test/fakeApi';
import type { NativeClaudeView } from '../api/client';
import { NativeClaudePage, NativeCodexPage, SubscriptionsPage } from './NativeClaudePage';
import { codexLoginFrame } from './codexLoginFrame';
import { reasonLabel } from '../components/workflows';

// Connect ChatGPT (#125): Codex on the owner's ChatGPT plan, beside Claude's subscription page.
const trigger = { repositoryId: 9, repository: 'acme/web', label: 'updraft' };
const signedOut: NativeClaudeView = {
  configured: true, enabled: false, owner: true, managed: true, browserLogin: true, triggers: [], availableTriggers: [trigger], worker: null,
};
const grant = { url: 'wss://worker.on.aws/codex-login', token: 'sample', port: 8082, generation: 'one' };

function show(api: ReturnType<typeof fakeApi>, path = '/installations/55/codex') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/installations/:id/codex" element={<NativeCodexPage api={api} />} />
        <Route path="/installations/:id/claude" element={<NativeClaudePage api={api} />} />
      </Routes>
    </MemoryRouter>,
  );
}
const focus = () => act(async () => { window.dispatchEvent(new Event('focus')); });

describe('Connect ChatGPT', () => {
  it('offers a trigger whose own workflow runs no Codex, marked as for team runs only', async () => {
    const bench = { ...trigger, label: 'bench' };
    show(fakeApi({ nativeCodex: async () => ({ ...signedOut, availableTriggers: [trigger, bench], teamRunsOnly: [bench] }) }));
    expect(await screen.findByRole('checkbox', { name: 'acme/web · bench (team runs only: its own workflow runs no Codex)' })).toBeEnabled();
    expect(screen.getByRole('checkbox', { name: 'acme/web · updraft' })).toBeEnabled();
  });

  it('connects through the Codex API only and opens the private device-code frame', async () => {
    const user = userEvent.setup();
    let current: NativeClaudeView = signedOut;
    const nativeCodexStart = vi.fn(async () => {
      current = { ...current, worker: { status: 'auth-required', online: true, busy: false, lastHeartbeatAt: '2026-11-26T10:00:00Z', workerVersion: 'tenant-browser-1', generation: 'one' } };
      return current;
    });
    const nativeCodexLogin = vi.fn().mockResolvedValue(grant);
    const api = fakeApi({ nativeCodex: async () => current, nativeCodexStart, nativeCodexLogin });
    show(api);
    expect(await screen.findByRole('heading', { name: 'ChatGPT account' })).toBeInTheDocument();
    expect(screen.getByText('Connection required')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Connect ChatGPT' }));
    await focus();
    const frame = await screen.findByTitle('Private ChatGPT sign-in');
    expect(frame).toHaveAttribute('sandbox', 'allow-scripts allow-popups allow-popups-to-escape-sandbox');
    const doc = frame.getAttribute('srcdoc') ?? '';
    expect(doc).toContain('connect-src wss://worker.on.aws');
    expect(doc).not.toContain('socket.send');
    expect(nativeCodexStart).toHaveBeenCalledExactlyOnceWith(55);
    expect(nativeCodexLogin).toHaveBeenCalledExactlyOnceWith(55, expect.any(AbortSignal));
    // Claude's calls are never used by the Codex page.
    expect(api.nativeClaude).not.toHaveBeenCalled();
    expect(api.nativeClaudeStart).not.toHaveBeenCalled();
    expect(api.nativeClaudeLogin).not.toHaveBeenCalled();
    // The frame reports only a status, under its own kind; Claude's kind is ignored here.
    await act(async () => window.dispatchEvent(new MessageEvent('message', { source: (frame as HTMLIFrameElement).contentWindow!, origin: 'null',
      data: { kind: 'updraft-claude-login', result: 'connected' } })));
    expect(screen.queryByText(/Verifying your connection with your environment/)).not.toBeInTheDocument();
    await act(async () => window.dispatchEvent(new MessageEvent('message', { source: (frame as HTMLIFrameElement).contentWindow!, origin: 'null',
      data: { kind: 'updraft-codex-login', result: 'connected' } })));
    expect(screen.getByText(/Verifying your connection with your environment/)).toBeInTheDocument();
  });

  it('shows the sanitized connection and Codex routing choices once connected', async () => {
    const connected: NativeClaudeView = { ...signedOut, triggers: [trigger],
      worker: { status: 'connected', online: true, busy: false, lastHeartbeatAt: '2026-11-26T10:00:00Z', workerVersion: 'tenant-browser-1', generation: 'one' } };
    show(fakeApi({ nativeCodex: async () => connected }));
    expect(await screen.findByText('Connected')).toBeInTheDocument();
    expect(screen.getByText('ChatGPT plan')).toBeInTheDocument();
    expect(screen.getByText('OpenAI API key')).toBeInTheDocument();
    // Both providers are on the Subscriptions page now: no cross links.
    expect(screen.queryByRole('link', { name: 'Claude account →' })).not.toBeInTheDocument();
  });

  it('offers nothing to connect while the deployment\'s image cannot run Codex', async () => {
    const nativeCodexStart = vi.fn();
    show(fakeApi({ nativeCodex: async () => ({ provider: 'codex', available: false, configured: false, enabled: false, managed: true, owner: true, worker: null }), nativeCodexStart }));
    expect(await screen.findByText(/not available on this deployment's worker image yet/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect ChatGPT' })).not.toBeInTheDocument();
    expect(nativeCodexStart).not.toHaveBeenCalled();
  });
});

describe('isolated ChatGPT device-code document', () => {
  it("accepts Claude's port 8081 only for a session the server flags as on an image before the split", () => {
    expect(() => codexLoginFrame({ ...grant, port: 8081, legacyPort: true })).not.toThrow();
    expect(() => codexLoginFrame({ ...grant, port: 8082, legacyPort: true })).not.toThrow();
    expect(() => codexLoginFrame({ ...grant, port: 9000, legacyPort: true })).toThrow();
  });
  it.each([
    { url: 'wss://worker.on.aws/claude-login' },
    { url: 'https://worker.on.aws/codex-login' },
    { url: 'wss://worker.on.aws.evil.test/codex-login' },
    { url: 'wss://worker.on.aws/codex-login?x=1' },
    // Claude's sign-in port: a Codex frame opens only Codex's listener.
    { port: 8081 },
    { token: '</script><script>alert(1)</script>' },
  ])('rejects an untrusted worker grant %j', (override) => {
    expect(() => codexLoginFrame({ ...grant, ...override })).toThrow();
  });
  it('shows only the official verification page and the code, and sends nothing back', () => {
    const html = codexLoginFrame(grant);
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("page.href !== 'https://auth.openai.com/codex/device'");
    expect(html).not.toContain('socket.send');
    expect(html).not.toMatch(/<input/);
    expect(html).not.toMatch(/postMessage\([^;]*userCode/);
    expect(html).not.toContain('localStorage');
    expect(html).toContain("kind: 'updraft-codex-login'");
  });
});

describe('Codex wait codes on the timeline', () => {
  it('words codex_* codes as Codex, Claude\'s unchanged', () => {
    expect(reasonLabel('codex_session_idle')).toBe('The Codex session ended because it was idle for its whole idle limit; a new one needs a sign-in');
    expect(reasonLabel('codex_session_disabled')).toBe('The Codex session ended because an operator paused Codex connections; a new one needs a sign-in');
    expect(reasonLabel('codex_auth_required')).toBe('Codex needs a sign-in');
    expect(reasonLabel('codex_sign_in_uncommented')).toBe('Codex needs a ChatGPT sign-in; GitHub would not take the comment asking for it, so sign in from Updraft');
    expect(reasonLabel('codex_expired_uncommented')).toBe('The Codex sign-in expired; GitHub would not take the comment asking for it, so sign in from Updraft');
    expect(reasonLabel('codex_sign_in')).toBeUndefined();
    expect(reasonLabel('claude_auth_required')).toBe('Claude needs a sign-in');
    expect(reasonLabel('kiro_auth_required')).toBeUndefined();
  });
});

// One Subscriptions page (#123): both logins of the installation's shared session, each on its own.
function Redirect() {
  const { search, state } = useLocation();
  return <Navigate replace to={{ pathname: '/installations/55/subscriptions', search }} state={state} />;
}
function Where() {
  const { pathname, search } = useLocation();
  return <output data-testid="where">{pathname + search}</output>;
}
function showAll(api: ReturnType<typeof fakeApi>, path = '/installations/55/subscriptions') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/installations/:id/subscriptions" element={<><SubscriptionsPage api={api} /><Where /></>} />
        <Route path="/installations/:id/codex" element={<Redirect />} />
        <Route path="/installations/:id/claude" element={<Redirect />} />
      </Routes>
    </MemoryRouter>,
  );
}
const connectedWorker = { status: 'connected', online: true, busy: false, lastHeartbeatAt: '2026-11-26T10:00:00Z', workerVersion: 'tenant-browser-1', generation: 'one' } as const;

describe('Subscriptions page', () => {
  it('shows the Claude and ChatGPT logins together, each with its own status and routing', async () => {
    showAll(fakeApi({
      nativeClaude: async () => ({ ...signedOut, worker: connectedWorker }),
      nativeCodex: async () => ({ ...signedOut, provider: 'codex', worker: { ...connectedWorker, status: 'expired' } }),
    }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Subscriptions' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { level: 2, name: 'Claude account' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { level: 2, name: 'ChatGPT account' })).toBeInTheDocument();
    expect(await screen.findByText('Connected')).toBeInTheDocument();
    expect(screen.getByText('Connection required')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reconnect ChatGPT' })).toBeInTheDocument();
    expect(screen.getByText('Anthropic API key')).toBeInTheDocument();
    expect(screen.getByText('OpenAI API key')).toBeInTheDocument();
  });

  it.each(['claude', 'codex'])('sends an old /%s link, its sign-in request included, to the Subscriptions page', async (old) => {
    const nativeClaudeWaiting = vi.fn().mockResolvedValue({ status: 'waiting', expiresAt: '2026-11-26T12:00:00Z' });
    const nativeCodexWaiting = vi.fn().mockResolvedValue({ status: 'waiting', expiresAt: '2026-11-26T12:00:00Z' });
    showAll(fakeApi({ nativeClaude: async () => signedOut, nativeCodex: async () => ({ ...signedOut, provider: 'codex' }), nativeClaudeWaiting, nativeCodexWaiting }),
      `/installations/55/${old}?request=job_1`);
    expect(await screen.findByTestId('where')).toHaveTextContent('/installations/55/subscriptions?request=job_1');
    expect(await screen.findAllByText('Your GitHub job will resume automatically when eligible.')).not.toHaveLength(0);
  });

  it('says once that a sign-in request is missing only when neither login has it', async () => {
    const { ApiError } = await import('../api/client');
    const gone = () => Promise.reject(new ApiError(404, 'not_found'));
    const { unmount } = showAll(fakeApi({ nativeClaude: async () => signedOut, nativeCodex: async () => ({ ...signedOut, provider: 'codex' }),
      nativeClaudeWaiting: vi.fn().mockResolvedValue({ status: 'waiting', expiresAt: '2026-11-26T12:00:00Z' }), nativeCodexWaiting: vi.fn(gone) }),
      '/installations/55/subscriptions?request=job_1');
    expect(await screen.findByText('Your GitHub job will resume automatically when eligible.')).toBeInTheDocument();
    expect(screen.queryByText(/Could not load the waiting job/)).not.toBeInTheDocument();
    unmount();
    showAll(fakeApi({ nativeClaude: async () => signedOut, nativeCodex: async () => ({ ...signedOut, provider: 'codex' }),
      nativeClaudeWaiting: vi.fn(gone), nativeCodexWaiting: vi.fn(gone) }), '/installations/55/subscriptions?request=job_1');
    expect(await screen.findAllByText('Could not load the waiting job. You can still connect your accounts.')).toHaveLength(1);
  });

  it('restarts a session that holds only the Claude login, so the next one holds both', async () => {
    const user = userEvent.setup();
    const nativeCodexRestart = vi.fn(async () => ({ ...signedOut, provider: 'codex' as const }));
    const nativeCodexStart = vi.fn();
    const claudeOnly: NativeClaudeView = { ...signedOut, provider: 'codex', sessionHoldsLogin: false, restartBlocked: false,
      worker: { ...connectedWorker, status: 'unavailable' } };
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    showAll(fakeApi({ nativeClaude: async () => ({ ...signedOut, worker: connectedWorker }), nativeCodex: async () => claudeOnly, nativeCodexRestart, nativeCodexStart }));
    expect(await screen.findByText(/started before it could hold both sign-ins/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Reconnect ChatGPT' }));
    expect(nativeCodexRestart).toHaveBeenCalledWith(55);
    expect(nativeCodexStart).not.toHaveBeenCalled();
  });

  it('waits for the job on that session before restarting it', async () => {
    showAll(fakeApi({ nativeClaude: async () => signedOut,
      nativeCodex: async () => ({ ...signedOut, provider: 'codex', sessionHoldsLogin: false, restartBlocked: true, worker: { ...connectedWorker, status: 'unavailable' } }) }));
    expect(await screen.findByRole('button', { name: 'Reconnect ChatGPT' })).toBeDisabled();
    expect(screen.getByText('Wait for the current job to finish before reconnecting.')).toBeInTheDocument();
  });

  it('shows only Claude where the deployment has no ChatGPT endpoints', async () => {
    const { ApiError } = await import('../api/client');
    showAll(fakeApi({ nativeClaude: async () => signedOut, nativeCodex: () => Promise.reject(new ApiError(404, 'not_found')) }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Claude account' })).toBeInTheDocument();
    await focus();
    expect(screen.queryByRole('heading', { name: 'ChatGPT account' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Check your installation access/)).not.toBeInTheDocument();
  });
});
