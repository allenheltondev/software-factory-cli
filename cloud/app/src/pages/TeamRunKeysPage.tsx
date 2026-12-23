import { useEffect, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router';
import { Alert, Button, Card, CardBody, CardHeader, CardTitle, Input, Skeleton } from '@readysetcloud/ui';
import { api as defaultApi, type ApiClient, type TeamRunKeysView, type TeamRunScope } from '../api/client';
import { relativeTime } from '../lib/time';

type Api = Pick<ApiClient, 'teamRunKeys' | 'createTeamRunKey' | 'revokeTeamRunKey'>;
type Load = { state: 'loading' } | { state: 'ok'; view: TeamRunKeysView } | { state: 'error'; message: string };

const SCOPE_HELP: Record<TeamRunScope, string> = {
  'team-runs:read': 'GET /api/team-runs/catalog and /api/team-runs/jobs/:jobId',
  'team-runs:start': 'POST /api/team-runs',
};

/**
 * Team run API keys for an installation (docs/team-runs.md): what a caller that starts team runs
 * (an evaluation harness) sends as `x-api-key` (#241), each shown once.
 */
export function TeamRunKeysPage({ api = defaultApi }: { api?: Api }) {
  const { id } = useParams();
  const installationId = Number(id);
  const valid = Number.isSafeInteger(installationId) && installationId > 0;
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<TeamRunScope[]>([]);
  const [created, setCreated] = useState<{ name: string; plaintext: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!valid) return;
    let live = true;
    void api.teamRunKeys(installationId).then(
      (view) => live && setLoad({ state: 'ok', view }),
      (err: unknown) => live && setLoad({ state: 'error', message: err instanceof Error ? err.message : 'Could not load team run API keys' }),
    );
    return () => { live = false; };
  }, [api, installationId, valid]);

  async function create(event: FormEvent) {
    event.preventDefault();
    if (load.state !== 'ok' || busy) return;
    setBusy(true); setError(null); setCopied(false);
    try {
      const { plaintext, key, ...view } = await api.createTeamRunKey(installationId, { name: name.trim(), scopes });
      setLoad({ state: 'ok', view });
      setCreated({ name: key.name, plaintext });
      setName(''); setScopes([]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create the key');
    } finally { setBusy(false); }
  }

  async function revoke(keyId: string) {
    if (load.state !== 'ok' || busy) return;
    setBusy(true); setError(null);
    try {
      setLoad({ state: 'ok', view: await api.revokeTeamRunKey(installationId, keyId) });
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not revoke the key'); }
    finally { setBusy(false); }
  }

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      // No clipboard (an insecure context): the key is on screen.
    }
  }

  if (!valid) return <Alert variant="error">Invalid installation</Alert>;

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
      <Link to={`/installations/${id}`} className="auth-link">← Installation</Link>
      <h1 className="text-2xl font-semibold">Team run API keys</h1>
      <p>
        A team run starts one job per team on the same issue, from the same commit, so their results can be compared.
        A tool that starts them (such as Nimbus) calls <code>{window.location.origin}/api/team-runs</code> with one of
        these keys in the <code>x-api-key</code> header. A key works for this installation's configured repositories,
        on issues labeled updraft:team-run, and only for the routes its scopes allow.
      </p>
      {load.state === 'loading' && <Skeleton className="h-32" />}
      {load.state === 'error' && <Alert variant="error">{load.message}</Alert>}
      {load.state === 'ok' && (
        <>
          {created && (
            <Alert variant="success" data-testid="team-run-key-created">
              <div className="flex flex-col gap-2">
                <span>Copy the key for {created.name} now. It is never shown again: Updraft keeps only a hash of it.</span>
                <code className="break-all" data-testid="team-run-key-plaintext">{created.plaintext}</code>
                <div className="flex gap-2">
                  <Button variant="secondary" onClick={() => void copy(created.plaintext)}>{copied ? 'Copied' : 'Copy key'}</Button>
                  <Button variant="secondary" onClick={() => setCreated(null)}>Done</Button>
                </div>
              </div>
            </Alert>
          )}
          <Card>
            <CardHeader><CardTitle>Keys ({load.view.keys.length} of {load.view.max})</CardTitle></CardHeader>
            <CardBody>
              {load.view.keys.length === 0 ? <p>No team run API keys yet.</p> : (
                <ul className="flex flex-col gap-3">
                  {load.view.keys.map((k) => (
                    <li key={k.keyId} data-testid={`team-run-key-${k.keyId}`} className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
                      <div className="min-w-0">
                        <div className="font-medium">{k.name}</div>
                        <div className="break-all text-xs text-muted-foreground"><code>{k.prefix}_…</code></div>
                        <div className="text-xs text-muted-foreground">{k.scopes.join(', ')}</div>
                        <div className="text-xs text-muted-foreground">
                          Created {relativeTime(k.createdAt)} by {k.createdBy} · {k.lastUsedAt ? `Last used ${relativeTime(k.lastUsedAt)}` : 'Never used'}
                        </div>
                      </div>
                      <Button variant="secondary" disabled={busy} onClick={() => void revoke(k.keyId)}>Revoke</Button>
                    </li>
                  ))}
                </ul>
              )}
            </CardBody>
          </Card>
          <Card>
              <CardHeader><CardTitle>Create a key</CardTitle></CardHeader>
              <CardBody>
                <form onSubmit={(e) => void create(e)} className="flex flex-col gap-4">
                  <Input label="Name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Nimbus" maxLength={64} required />
                  <fieldset className="flex flex-col gap-2 text-sm">
                    <legend className="mb-1">Scopes</legend>
                    {load.view.scopes.map((scope) => (
                      <label key={scope} className="flex items-baseline gap-2">
                        <input type="checkbox" checked={scopes.includes(scope)}
                          onChange={(e) => setScopes(e.target.checked ? [...scopes, scope] : scopes.filter((s) => s !== scope))} />
                        <span><code>{scope}</code> <span className="text-muted-foreground">({SCOPE_HELP[scope]})</span></span>
                      </label>
                    ))}
                  </fieldset>
                  {error && <Alert variant="error">{error}</Alert>}
                  <p className="text-sm text-muted-foreground">
                    Revoking a key refuses it at once. Treat a key like a password: anyone holding it can start
                    jobs on this installation's agents and keys, within its scopes.
                  </p>
                  <div><Button type="submit" loading={busy} disabled={!name.trim() || scopes.length === 0}>Create key</Button></div>
                </form>
              </CardBody>
          </Card>
        </>
      )}
    </div>
  );
}
