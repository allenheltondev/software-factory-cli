import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, type OAuthConsent } from '../api/client';
import { fakeApi } from '../test/fakeApi';
import { ConnectPage } from './ConnectPage';

const signOut = vi.fn().mockResolvedValue(undefined);
vi.mock('@readysetcloud/ui/auth', async (importOriginal) => ({ ...(await importOriginal<object>()), useAuth: () => ({ signOut }) }));

const REQUEST = 'a'.repeat(32);
const consent = (over: Partial<OAuthConsent> = {}): OAuthConsent => ({
  requestId: REQUEST, clientName: 'Claude', clientKind: 'registered', returnsTo: 'claude.ai', requestedScopes: ['jobs:read'],
  scopes: ['jobs:read', 'jobs:write', 'config:read', 'insights:read', 'all:read', 'all:write'], defaultDays: 90, maxDays: 366,
  expiresAt: '2099-01-01T00:00:00.000Z', ...over,
});

function LoginProbe() {
  const { state } = useLocation() as { state: { from?: string } | null };
  return <div data-testid="login">{state?.from}</div>;
}

const show = (api: ReturnType<typeof fakeApi>, url = `/connect?request=${REQUEST}`, go = vi.fn()) => {
  render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/connect" element={<ConnectPage api={api} go={go} />} />
        <Route path="/login" element={<LoginProbe />} />
      </Routes>
    </MemoryRouter>,
  );
  return go;
};

describe('ConnectPage', () => {
  it('shows who is asking and where it returns to, preselects what it asked for, and sends the browser back on approval', async () => {
    const approveOAuthRequest = vi.fn().mockResolvedValue({ redirect: 'https://claude.ai/api/mcp/auth_callback?code=c&state=s' });
    const go = show(fakeApi({ oauthRequest: vi.fn().mockResolvedValue(consent()), approveOAuthRequest }));
    const user = userEvent.setup();
    expect(await screen.findByText('Claude wants to act as you in Updraft')).toBeInTheDocument();
    expect(screen.getByTestId('connect-client')).toHaveTextContent('has not checked it');
    expect(screen.getByTestId('connect-client')).toHaveTextContent('claude.ai');
    expect(screen.getByRole('checkbox', { name: /^jobs:read/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /^jobs:write/ })).not.toBeChecked();
    await user.click(screen.getByRole('checkbox', { name: /^config:read/ }));
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    expect(approveOAuthRequest).toHaveBeenCalledWith(REQUEST, { scopes: ['jobs:read', 'config:read'] });
    expect(go).toHaveBeenCalledWith('https://claude.ai/api/mcp/auth_callback?code=c&state=s');
  });

  it("names a metadata client's verified host, and defaults to read-only when it asked for nothing we offer", async () => {
    show(fakeApi({ oauthRequest: vi.fn().mockResolvedValue(consent({ clientKind: 'metadata', clientHost: 'client.example.com', requestedScopes: ['openid'] })) }));
    expect(await screen.findByTestId('connect-client')).toHaveTextContent('published by client.example.com');
    expect(screen.getByRole('checkbox', { name: /^all:read/ })).toBeChecked();
  });

  it('sends the browser back with a denial', async () => {
    const denyOAuthRequest = vi.fn().mockResolvedValue({ redirect: 'https://claude.ai/cb?error=access_denied' });
    const go = show(fakeApi({ oauthRequest: vi.fn().mockResolvedValue(consent()), denyOAuthRequest }));
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Deny' }));
    expect(denyOAuthRequest).toHaveBeenCalledWith(REQUEST);
    expect(go).toHaveBeenCalledWith('https://claude.ai/cb?error=access_denied');
  });

  it('offers to sign in again when the sign-in is too old, coming back to this request', async () => {
    const approveOAuthRequest = vi.fn().mockRejectedValue(new ApiError(403, 'sign_in_again', 'For your security, sign out and sign in again'));
    const go = show(fakeApi({ oauthRequest: vi.fn().mockResolvedValue(consent()), approveOAuthRequest }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('For your security, sign out and sign in again')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Sign out and sign in again' }));
    expect(signOut).toHaveBeenCalled();
    expect(await screen.findByTestId('login')).toHaveTextContent(`/connect?request=${REQUEST}`);
    expect(go).not.toHaveBeenCalled();
  });

  it('explains an error the server sent here, without loading anything', async () => {
    const oauthRequest = vi.fn();
    show(fakeApi({ oauthRequest }), '/connect?error=invalid_client&error_description=This+assistant+is+not+registered');
    expect(await screen.findByTestId('connect-error')).toHaveTextContent('This assistant is not registered');
    expect(oauthRequest).not.toHaveBeenCalled();
  });
});
