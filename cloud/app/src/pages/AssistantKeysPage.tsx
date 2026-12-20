import { useEffect, useState, type FormEvent } from 'react';
import { Alert, Button, Card, CardBody, CardHeader, CardTitle, Input, Skeleton } from '@readysetcloud/ui';
import { api as defaultApi, type ApiClient, type McpKeysView } from '../api/client';
import { relativeTime } from '../lib/time';

type Api = Pick<ApiClient, 'mcpKeys' | 'createMcpKey' | 'revokeMcpKey'>;
type Load = { state: 'loading' } | { state: 'ok'; view: McpKeysView } | { state: 'error'; message: string };

export const SCOPE_HELP: Record<string, string> = {
  'jobs:read': "See what's running, jobs and their logs, workflows, the queue and webhook deliveries",
  'jobs:write': 'Also start work on an issue, retry, stop and resume jobs, cancel queued jobs and resume workflows',
  'config:read': 'Read agents, teams, workflows, repositories, the configuration history, readiness and installation settings',
  'config:write': 'Also change agents, teams, workflows, repositories and who may start work (each previewed, then published once you agree), telemetry, package registries and subscription routing',
  'insights:read': 'Read outcomes over time',
  'all:read': 'Everything read-only',
  'all:write': 'Everything an assistant can do',
};

/** The MCP endpoint on this deployment: the console and the API share an origin (CloudFront sends /api/* to the API). */
const endpoint = () => `${window.location.origin}/api/mcp`;

/**
 * The signed-in person's AI assistant keys (docs/mcp-server.md): what Claude Code, Claude Desktop or
 * any MCP client sends to /api/mcp to act as this person. The key is shown once.
 */
export function AssistantKeysPage({ api = defaultApi }: { api?: Api }) {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [label, setLabel] = useState('');
  const [scopes, setScopes] = useState<string[]>(['all:read']);
  const [days, setDays] = useState('');
  const [created, setCreated] = useState<{ label: string; plaintext: string } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // What "expired" is measured against: when the page opened.
  const [now] = useState(() => Date.now());

  useEffect(() => {
    let live = true;
    void api.mcpKeys().then(
      (view) => live && setLoad({ state: 'ok', view }),
      (err: unknown) => live && setLoad({ state: 'error', message: err instanceof Error ? err.message : 'Could not load your assistant keys' }),
    );
    return () => { live = false; };
  }, [api]);

  async function create(event: FormEvent) {
    event.preventDefault();
    if (load.state !== 'ok' || busy) return;
    setBusy(true); setError(null); setCopied(null);
    try {
      const { plaintext, key, ...view } = await api.createMcpKey({ label: label.trim(), scopes, ...(days.trim() ? { days: Number(days) } : {}) });
      setLoad({ state: 'ok', view });
      setCreated({ label: key.label, plaintext });
      setLabel(''); setDays('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create the key');
    } finally { setBusy(false); }
  }

  async function revoke(keyId: string) {
    if (load.state !== 'ok' || busy) return;
    setBusy(true); setError(null);
    try {
      setLoad({ state: 'ok', view: await api.revokeMcpKey(keyId) });
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not revoke the key'); }
    finally { setBusy(false); }
  }

  async function copy(what: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(what);
    } catch {
      // No clipboard (an insecure context): it is on screen.
    }
  }

  // Single quotes: the shell leaves ${UPDRAFT_MCP_KEY} alone, so the key is never a process argument
  // and never written to Claude Code's settings; Claude Code expands it from the environment.
  const addCommand = `claude mcp add --transport http --scope user updraft ${endpoint()} --header 'Authorization: Bearer \${UPDRAFT_MCP_KEY}'`;

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
      <h1 className="text-2xl font-semibold">AI assistant keys</h1>
      <p>
        Connect Claude or any MCP client to Updraft, and ask it things like
        {' '}<em>"What's running?"</em>, <em>"Why did job_… fail?"</em> or <em>"Start work on acme/app#42"</em>.
      </p>
      <p className="text-sm text-muted-foreground">
        A key or connected app acts as you, on every installation you belong to, through the same API this console uses, and
        only within its scopes. When an assistant starts work on an issue, the comment the Updraft App leaves says it was
        through an AI assistant, at your request. No assistant can create, list or revoke keys.
      </p>
      {load.state === 'loading' && <Skeleton className="h-32" />}
      {load.state === 'error' && <Alert variant="error">{load.message}</Alert>}
      {load.state === 'ok' && (
        <>
          <ConnectCard oauth={load.view.oauth} claudeApp={load.view.claudeConnectorAvailable} addCommand={addCommand} copied={copied} onCopy={(what, value) => void copy(what, value)} />
          {created && (
            <Alert variant="success" data-testid="assistant-key-created">
              <div className="flex flex-col gap-2">
                <span>Copy the key for {created.label} now. It is never shown again: Updraft keeps only a hash of it.</span>
                <code className="break-all" data-testid="assistant-key-plaintext">{created.plaintext}</code>
                <div className="flex gap-2">
                  <Button variant="secondary" onClick={() => void copy('key', created.plaintext)}>{copied === 'key' ? 'Copied' : 'Copy key'}</Button>
                  <Button variant="secondary" onClick={() => setCreated(null)}>Done</Button>
                </div>
                <span>Then, with Claude Code: set <code>UPDRAFT_MCP_KEY</code> to the key in your shell profile, and run once (as under Connect an assistant):</span>
                <code className="break-all" data-testid="assistant-key-command">{addCommand}</code>
                <div><Button variant="secondary" onClick={() => void copy('command', addCommand)}>{copied === 'command' ? 'Copied' : 'Copy command'}</Button></div>
                <span className="text-sm">Keep the single quotes: Claude Code reads the key from your environment each time it connects, so it is never saved in its settings.</span>
              </div>
            </Alert>
          )}
          <Card>
            <CardHeader><CardTitle>Your keys and connected apps ({load.view.keys.length} of {load.view.max})</CardTitle></CardHeader>
            <CardBody>
              {load.view.keys.length === 0 ? <p>No assistant keys yet.</p> : (
                <ul className="flex flex-col gap-3">
                  {load.view.keys.map((k) => {
                    const expired = Date.parse(k.expiresAt) <= now;
                    return (
                      <li key={k.keyId} data-testid={`assistant-key-${k.keyId}`} className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
                        <div className="min-w-0">
                          <div className="font-medium">{k.label}</div>
                          {k.kind === 'oauth'
                            ? <div className="text-xs text-muted-foreground">Connected app · returns to {k.returnsTo === 'localhost' ? 'an app on your computer' : k.returnsTo}</div>
                            : <div className="break-all text-xs text-muted-foreground"><code>{k.prefix}.…</code></div>}
                          <div className="text-xs text-muted-foreground">{k.scopes.join(', ')}</div>
                          <div className="text-xs text-muted-foreground">
                            Created {relativeTime(k.createdAt)} · {expired ? 'Expired' : `Expires ${new Date(k.expiresAt).toLocaleDateString()}`} · {k.lastUsedAt ? `Last used ${relativeTime(k.lastUsedAt)}` : 'Never used'}
                          </div>
                        </div>
                        <Button variant="secondary" disabled={busy} onClick={() => void revoke(k.keyId)}>{k.kind === 'oauth' ? 'Disconnect' : 'Revoke'}</Button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </CardBody>
          </Card>
          <Card>
            <CardHeader><CardTitle>Create a key</CardTitle></CardHeader>
            <CardBody>
              <form onSubmit={(e) => void create(e)} className="flex flex-col gap-4">
                <Input label="Name" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Claude Code on my laptop" maxLength={64} required />
                <fieldset className="flex flex-col gap-2 text-sm">
                  <legend className="mb-1">Scopes</legend>
                  {load.view.scopes.map((scope) => (
                    <label key={scope} className="flex items-baseline gap-2">
                      <input type="checkbox" checked={scopes.includes(scope)}
                        onChange={(e) => setScopes(e.target.checked ? [...scopes, scope] : scopes.filter((s) => s !== scope))} />
                      <span><code>{scope}</code> <span className="text-muted-foreground">({SCOPE_HELP[scope] ?? scope})</span></span>
                    </label>
                  ))}
                </fieldset>
                <Input label={`Days until it expires (default ${load.view.defaultDays}, at most ${load.view.maxDays})`} type="number" min={1} max={load.view.maxDays}
                  value={days} onChange={(e) => setDays(e.target.value)} placeholder={String(load.view.defaultDays)} />
                {error && <Alert variant="error">{error}</Alert>}
                <p className="text-sm text-muted-foreground">
                  For your security, a key can only be created within 15 minutes of signing in. Revoking a key refuses it at once.
                  Treat a key like a password: with <code>jobs:write</code>, anyone holding it can start agents as you.
                </p>
                <div><Button type="submit" loading={busy} disabled={!label.trim() || scopes.length === 0}>Create key</Button></div>
              </form>
            </CardBody>
          </Card>
        </>
      )}
    </div>
  );
}

/**
 * How to connect each kind of client, always on the page: the Claude app signs in with OAuth (when this
 * deployment offers it and allows Claude's callback), Claude Code and other clients send a key, or Claude
 * Code signs in through its own loopback callback whenever OAuth is on.
 */
function ConnectCard({ oauth, claudeApp, addCommand, copied, onCopy }: { oauth: boolean; claudeApp: boolean; addCommand: string; copied: string | null; onCopy: (what: string, value: string) => void }) {
  return (
    <Card data-testid="assistant-connect">
      <CardHeader><CardTitle>Connect an assistant</CardTitle></CardHeader>
      <CardBody>
        <div className="flex flex-col gap-5 text-sm">
          <div className="flex flex-col gap-1">
            <span>Server URL</span>
            <div className="flex flex-wrap items-center gap-2">
              <code className="break-all" data-testid="assistant-endpoint">{endpoint()}</code>
              <Button variant="secondary" onClick={() => onCopy('url', endpoint())}>{copied === 'url' ? 'Copied' : 'Copy URL'}</Button>
            </div>
          </div>

          <section className="flex flex-col gap-1" data-testid="connect-claude-app">
            <h2 className="font-medium">Claude app (web, desktop and mobile)</h2>
            {claudeApp ? (
              <ol className="list-decimal pl-5">
                <li>In Claude, open <strong>Settings → Connectors</strong> and choose <strong>Add custom connector</strong>.</li>
                <li>Name it <em>Updraft</em> and paste the server URL above. Leave the OAuth fields empty.</li>
                <li>Choose <strong>Connect</strong>. Claude sends you to Updraft, where you see what it asks for, choose its scopes and approve.</li>
                <li>It then appears below as a connected app. Disconnect it there at any time.</li>
              </ol>
            ) : (
              <p className="text-muted-foreground">
                {oauth
                  ? "This deployment's sign-in does not allow Claude's callback address (MCP_OAUTH_REDIRECT_URIS), so the Claude app cannot connect yet."
                  : 'This deployment does not offer sign-in for custom connectors (it has no public console address set), so the Claude app cannot connect yet.'}
                {' '}Claude Code and other clients can, with a key.
              </p>
            )}
          </section>

          <section className="flex flex-col gap-1" data-testid="connect-claude-code">
            <h2 className="font-medium">Claude Code</h2>
            <ol className="list-decimal pl-5">
              <li>Create a key below.</li>
              <li>Set <code>UPDRAFT_MCP_KEY</code> to it in your shell profile, e.g. <code>{"export UPDRAFT_MCP_KEY='updraft_mcp_…'"}</code>.</li>
              <li>Run once:</li>
            </ol>
            <code className="break-all" data-testid="assistant-add-command">{addCommand}</code>
            <div><Button variant="secondary" onClick={() => onCopy('add', addCommand)}>{copied === 'add' ? 'Copied' : 'Copy command'}</Button></div>
            <p className="text-muted-foreground">
              Keep the single quotes: Claude Code reads the key from your environment each time it connects, so it is never saved
              in its settings. Then ask <em>"whoami"</em> to check.
            </p>
            {oauth && (
              <p className="text-muted-foreground" data-testid="connect-claude-code-oauth">
                Or skip the key: run the command without the <code>--header</code> part, then run <code>/mcp</code> in Claude Code,
                choose Updraft and authenticate. You approve it in Updraft like the Claude app.
              </p>
            )}
          </section>

          <section className="flex flex-col gap-1" data-testid="connect-other">
            <h2 className="font-medium">Other MCP clients</h2>
            <p>
              Use the Streamable HTTP transport with the server URL above and the header
              {' '}<code>Authorization: Bearer &lt;your key&gt;</code>. Keep the key in an environment variable or secret store
              rather than in a file you share.
            </p>
          </section>
        </div>
      </CardBody>
    </Card>
  );
}
