import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { Alert, Button, Card, CardBody, CardHeader, CardTitle, Input, Skeleton } from '@readysetcloud/ui';
import { useAuth } from '@readysetcloud/ui/auth';
import { api as defaultApi, ApiError, type ApiClient, type OAuthConsent } from '../api/client';
import { SCOPE_HELP } from './AssistantKeysPage';

type Api = Pick<ApiClient, 'oauthRequest' | 'approveOAuthRequest' | 'denyOAuthRequest'>;
type Load = { state: 'loading' } | { state: 'ok'; consent: OAuthConsent } | { state: 'error'; message: string };

/** Where the browser goes next: the app's redirect. A test replaces it. */
export type Go = (url: string) => void;
const leave: Go = (url) => window.location.assign(url);

/**
 * The consent page of Updraft's OAuth server (docs/mcp-server.md#connecting-with-oauth). An AI assistant
 * such as the Claude app sends the person here to connect; they see which app is asking, where it sends
 * them back to and what it may do, and approve or deny. Approving sends the browser back to the app,
 * which then acts as this person within the chosen scopes until the connection expires or is removed.
 */
export function ConnectPage({ api = defaultApi, go = leave }: { api?: Api; go?: Go }) {
  const [params] = useSearchParams();
  const requestId = params.get('request') ?? '';
  const failed = params.get('error');
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [scopes, setScopes] = useState<string[]>([]);
  const [days, setDays] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; signInAgain: boolean } | null>(null);
  const { signOut } = useAuth();
  const navigate = useNavigate();

  useEffect(() => {
    if (failed || !requestId) return;
    let live = true;
    void api.oauthRequest(requestId).then(
      (consent) => {
        if (!live) return;
        setLoad({ state: 'ok', consent });
        // What the app asked for, if it is something we offer; otherwise the least: read-only.
        const asked = consent.requestedScopes.filter((s) => consent.scopes.includes(s));
        setScopes(asked.length ? asked : ['all:read']);
      },
      (err: unknown) => live && setLoad({ state: 'error', message: err instanceof Error ? err.message : 'Could not load this connection request' }),
    );
    return () => { live = false; };
  }, [api, requestId, failed]);

  async function answer(event: FormEvent | null, approve: boolean) {
    event?.preventDefault();
    if (busy) return;
    setBusy(true); setError(null);
    try {
      const { redirect } = approve
        ? await api.approveOAuthRequest(requestId, { scopes, ...(days.trim() ? { days: Number(days) } : {}) })
        : await api.denyOAuthRequest(requestId);
      go(redirect);
    } catch (err) {
      setError({ message: err instanceof Error ? err.message : 'Could not answer the request', signInAgain: err instanceof ApiError && err.code === 'sign_in_again' });
      setBusy(false);
    }
  }

  function signInAgain() {
    const from = `/connect?${new URLSearchParams({ request: requestId })}`;
    void signOut().then(() => navigate('/login', { replace: true, state: { from } }));
  }

  if (failed || !requestId) {
    return (
      <Shell>
        <Alert variant="error" data-testid="connect-error">
          {params.get('error_description') ?? 'This connection request is not valid.'} Start connecting again from your assistant.
        </Alert>
      </Shell>
    );
  }

  return (
    <Shell>
      {load.state === 'loading' && <Skeleton className="h-48" />}
      {load.state === 'error' && <Alert variant="error">{load.message}</Alert>}
      {load.state === 'ok' && (
        <Card>
          <CardHeader>
            <CardTitle>
              {load.consent.clientName} wants to act as you in Updraft
            </CardTitle>
          </CardHeader>
          <CardBody>
            <form onSubmit={(e) => void answer(e, true)} className="flex flex-col gap-4">
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm" data-testid="connect-client">
                <dt className="text-muted-foreground">App</dt>
                <dd>
                  {load.consent.clientKind === 'metadata'
                    ? <>{load.consent.clientName}, published by <strong>{load.consent.clientHost}</strong></>
                    : <>{load.consent.clientName} <span className="text-muted-foreground">(the name the app gave itself; Updraft has not checked it)</span></>}
                </dd>
                <dt className="text-muted-foreground">Sends you back to</dt>
                <dd><strong>{load.consent.returnsTo}</strong></dd>
              </dl>
              <p className="text-sm">
                Only approve if you just started connecting from an assistant you trust, and it sends you back to the place above.
                It will act as you, on every installation you belong to, through the same API this console uses, and only
                within the scopes you choose. When it starts work on an issue, the Updraft App's comment says it was through an AI
                assistant, at your request.
              </p>
              <fieldset className="flex flex-col gap-2 text-sm">
                <legend className="mb-1">It may</legend>
                {load.consent.scopes.map((scope) => (
                  <label key={scope} className="flex items-baseline gap-2">
                    <input type="checkbox" checked={scopes.includes(scope)}
                      onChange={(e) => setScopes(e.target.checked ? [...scopes, scope] : scopes.filter((s) => s !== scope))} />
                    <span><code>{scope}</code> <span className="text-muted-foreground">({SCOPE_HELP[scope] ?? scope})</span></span>
                  </label>
                ))}
              </fieldset>
              <Input label={`Days until the connection ends (default ${load.consent.defaultDays}, at most ${load.consent.maxDays})`} type="number"
                min={1} max={load.consent.maxDays} value={days} onChange={(e) => setDays(e.target.value)} placeholder={String(load.consent.defaultDays)} />
              <p className="text-sm text-muted-foreground">
                You can disconnect it at any time on the AI assistant keys page, which ends it at once.
              </p>
              {error && (
                <Alert variant="error">
                  <div className="flex flex-col gap-2">
                    <span>{error.message}</span>
                    {error.signInAgain && <div><Button variant="secondary" onClick={signInAgain}>Sign out and sign in again</Button></div>}
                  </div>
                </Alert>
              )}
              <div className="flex gap-2">
                <Button type="submit" loading={busy} disabled={scopes.length === 0}>Approve</Button>
                <Button variant="secondary" disabled={busy} onClick={() => void answer(null, false)}>Deny</Button>
              </div>
            </form>
          </CardBody>
        </Card>
      )}
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className="mx-auto flex w-full max-w-xl flex-col gap-6 p-6">
      <h1 className="text-2xl font-semibold">Connect an AI assistant</h1>
      {children}
    </main>
  );
}
