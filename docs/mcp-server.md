# MCP server

Updraft Cloud is a [Model Context Protocol](https://modelcontextprotocol.io) server, so an AI
assistant (Claude Code, Claude Desktop, any MCP client) can work with it in conversation: see
what is running, find out why a job failed, read its logs, start work on an issue, stop, retry
or resume jobs, read insights, and read and change the configuration: agents, teams of agents,
workflows, repositories and who may start work.

- **Endpoint:** `POST https://updraft.readysetcloud.io/api/mcp` (on another deployment,
  `https://<its domain>/api/mcp`). It is under `/api/` because that is what CloudFront forwards
  to the API.
- **Transport:** Streamable HTTP, served statelessly by the official TypeScript SDK with plain
  JSON answers. Every request builds a fresh server for its caller, and a client may skip
  `initialize`.
- **Auth:** `Authorization: Bearer …`: a [personal key](#keys) (`updraft_mcp_…`), or an access
  token from [connecting with OAuth](#connecting-with-oauth) (`updraft_mcp_at_…`), which is how the
  Claude app connects. The route has no API Gateway authorizer; the function checks the token
  itself.
- **Code:** `cloud/server/src/mcp/`: `endpoint.ts` (the key, person and origin checks, the SDK),
  `server.ts` (assembly, scopes, instructions), `tools.ts` (every tool), `backend.ts` (how tools
  reach the API), `keys.ts` and `key-service.ts` (keys), `directory.ts` (the user pool),
  `grant.ts` (what a caller may do), `oauth/` (the OAuth server). The console pages are
  `cloud/app/src/pages/AssistantKeysPage.tsx` and `ConnectPage.tsx` (OAuth consent).

## Connecting a client

The console's **Account → AI assistant keys** page has these steps for each kind of client, with
the server URL and the command to copy. It offers the Claude app only when OAuth is on and one of
Claude's callbacks is on the redirect allow list (a custom `MCP_OAUTH_REDIRECT_URIS` replaces the
defaults), and otherwise says why it cannot connect. Claude Code's sign-in without a key uses a
loopback callback, so it is offered whenever OAuth is on.

**The Claude app** (claude.ai, desktop or mobile): add a custom connector with the endpoint URL
and nothing else. It signs in through Updraft; see [connecting with OAuth](#connecting-with-oauth).

**Claude Code and other clients** can use OAuth too, or a key. Make a key first: in the console, **Account → AI assistant keys**. The page shows the key once,
with the command below.

**Claude Code in this repository** picks the server up from the checked-in
[`.mcp.json`](../.mcp.json) as `updraft`. It holds no key, and points at
`https://updraft.readysetcloud.io/api/mcp` unless `UPDRAFT_MCP_URL` says otherwise. Set the key
in your environment before starting Claude Code, approve the project server when asked, and ask
*"whoami"*:

```bash
# macOS / Linux, in your shell profile
export UPDRAFT_MCP_KEY='updraft_mcp_…'
```

```powershell
# Windows, once, as a user environment variable. Paste the key at the prompt so it stays
# out of your command history, then restart Claude (the desktop app too).
[Environment]::SetEnvironmentVariable('UPDRAFT_MCP_KEY', (Read-Host 'Paste your Updraft MCP key'), 'User')
```

**Anywhere else**, add it yourself:

```bash
# Claude Code, outside this repository (the same in PowerShell)
claude mcp add --transport http --scope user updraft https://updraft.readysetcloud.io/api/mcp \
  --header 'Authorization: Bearer ${UPDRAFT_MCP_KEY}'
```

Keep the single quotes. The shell does not expand `${UPDRAFT_MCP_KEY}` inside them, so the key is
never a process argument and is never written to `~/.claude.json`; Claude Code expands it from
the environment each time it connects.

Any client that speaks Streamable HTTP and can send a header works the same way. Then ask, for
example: *"What's running?"*, *"Why did the last job on acme/app fail?"*, *"Show me the end of
job_abc123's run.log"*, *"Start work on acme/app#42 with the ready label"*, *"Is acme/app ready
to run jobs?"*, *"Make a review team of just the Codex agent and use it on every workflow"*,
*"Add acme/api with npm test as its verify command"*.

## Connecting with OAuth

Clients that cannot hold a key, such as the Claude app's custom connectors, connect with OAuth
2.1 instead: Updraft is its own authorization server for the MCP endpoint, and the person signs
in with their Ready, Set, Cloud account. No key is copied anywhere.

1. **Discovery.** Without a token, `/api/mcp` answers 401 with
   `WWW-Authenticate: Bearer resource_metadata="https://<domain>/.well-known/oauth-protected-resource/api/mcp"`.
   That document (RFC 9728) names the resource and this origin as its authorization server, whose
   metadata is at `/.well-known/oauth-authorization-server` (RFC 8414). CloudFront sends
   `/.well-known/*` to the API. API Gateway renames a function's `WWW-Authenticate` header to
   `x-amzn-Remapped-WWW-Authenticate`, so a Lambda@Edge function on `/api/mcp`'s origin
   response (`McpAuthHeaderEdgeFunction`) puts it back. It is Lambda@Edge because CloudFront
   skips viewer-response functions when the origin answers 400 or higher. The deploy's smoke test
   (`cloud/scripts/smoke.mjs`) checks the challenge through CloudFront.
2. **Registration, either way.**
   - **Dynamic client registration** (RFC 7591): `POST /api/oauth/register`. Every client is
     public (`token_endpoint_auth_method: none`), whatever it asked for, and gets an
     `updraft_client_…` id that lapses after 90 days unused.
   - **Client ID Metadata Documents:** the client's id is an `https://` URL serving its metadata,
     which Updraft fetches on authorize: public addresses only (checked after DNS), no redirects,
     5 seconds, 64 KiB, and the document's `client_id` must be its own URL. Cached 5 minutes.

   Either way, every redirect URI must be on the allow list (`MCP_OAUTH_REDIRECT_URIS`, by default
   Claude's callbacks, `https://claude.ai/api/mcp/auth_callback` and
   `https://claude.com/api/mcp/auth_callback`, and Muse's,
   `https://agent.meta.ai/api/hatch/oauth/callback`) or loopback (`http://localhost`, `127.0.0.1` or
   `[::1]`, any port, per RFC 8252). A client can only send a code to a place on that list, so a
   stranger's app cannot receive one.
3. **Consent.** `GET /api/oauth/authorize` needs PKCE (`S256`) and, if `resource` is given, it
   must be the endpoint (RFC 8707). It redirects to the console's `/connect` page, where the
   signed-in person sees the app's name (for a registered client, marked as unchecked; for a
   metadata client, the host that publishes it), where it returns to, and chooses scopes
   (what the app asked for, else `all:read`) and how many days it lasts. Any signed-in session
   may approve: unlike creating a key, approving shows no secret, and the code goes only to an
   allowed redirect the page names. Errors before a trusted redirect is known are shown
   on that page, never sent to an unchecked redirect.
4. **Tokens.** Approving makes a one-time code good for 60 seconds. `POST /api/oauth/token`
   exchanges it (with the PKCE verifier) for an access token (`updraft_mcp_at_…`, 1 hour) and a
   refresh token (`updraft_mcp_rt_…`). Each refresh rotates the refresh token; presenting a used
   one again ends the whole connection, since it means a copy leaked. A refresh may narrow
   scopes, never widen them. `POST /api/oauth/revoke` (RFC 7009) with a refresh token ends the
   connection.
5. **The connection** is a row like a key (`kind: 'oauth'`): it counts toward the 5, appears on
   the **AI assistant keys** page as a connected app with a **Disconnect** button, which ends it
   and every token at once, and cannot itself be used as a key. Tokens are stored only as hashes,
   with their own expiry as the table's TTL. On the endpoint an access token becomes the same
   grant a key does, so scopes, the user-pool check and every tool are unchanged.

OAuth needs `UPDRAFT_CONSOLE_ORIGIN` (the console's `https://` origin, which is also the issuer
and the resource's origin). Without it the OAuth routes are absent and keys still work.

## Keys

A key is `updraft_mcp_<keyId>.<secret>`, shown once when it is made and never stored: its row
(`MCPKEY#<keyId>`) keeps a SHA-256 of the secret, a label, its scopes, the person it acts as,
when it expires (90 days by default, at most 366) and when it was last used. A person holds at
most 5 keys; the ids are a string set on `USER#<sub>` / `MCPKEYS`, added to in the same
transaction as the key with a size check, so the cap holds under concurrent creates. An expired
key gives its place back the next time a key is made.

Keys are made and revoked only in the console, with a Cognito session, within 15 minutes of
signing in (`auth_time`), so a session token lifted from a browser cannot mint a key that
outlives it. No MCP tool can make, list or revoke a key, and a key cannot reach the key routes.

**A key acts as a person.** On every request the server reads the key's row (a revoked key is
refused at once) and then asks the user pool whether that person is still enabled
(`cognito-idp:AdminGetUser`, matching the `sub`), so disabling someone switches off every key
they hold. If the user pool cannot answer, the request is refused (fail closed). Every tool goes
through the same API route the console uses, with its membership checks, validation and
records, as that person, and never with their Cognito groups: an assistant has no admin access.

| Status | When |
|---|---|
| `401` | No key, or one that is malformed, unknown, revoked, expired or wrong (all alike), with `WWW-Authenticate: Bearer`. |
| `403` | The key's person is disabled or gone from the user pool; or a browser `Origin` not in `MCP_ALLOWED_ORIGINS`. |
| `405` | Anything but `POST`: stateless, there is no session to stream to or end. |
| `503` | The user pool or the key store could not answer, or the deployment has no table or user pool. |

Every response carries `x-correlation-id` (yours, if you sent a sensible one), which the
server's logs use for the request and any tool failure.

## Scopes

A key is granted per area: `jobs` and `config` (each `:read` or `:write`) and `insights`
(`:read`); `all:read` / `all:write` grant every area at that level (write where an area has
it). With `jobs:write` a key gets every job tool; with `<area>:read` only the tools annotated
`readOnlyHint`, and that annotation is the single source of truth. A tool a key may not use is
never registered: it is absent from `tools/list`, and calling it is an unknown-tool error.

**`jobs:write` is the only scope that runs agents or touches GitHub; `config:write` the only one
that changes the configuration or the installation's settings.** An `all:read` key can see
everything and change nothing.

## Tools

Every tool but `whoami` and `list_installations` takes an `installation_id`; leave it out when
the person belongs to one installation.

| Tool | Scope | What it does |
|---|---|---|
| `whoami` | every key | This key's label, scopes, expiry and the person it acts as. |
| `list_installations` | every key | The person's installations (id, account, role, status) and their linked GitHub login. |
| `whats_running` | `jobs:read` | Start here. Per installation: jobs running, jobs in the admission queue, and blocked workflows with what to do next. |
| `get_overview` | `jobs:read` | An installation's health, repositories, active config and trigger labels, agent keys and 30-day activity. |
| `list_repositories` | `jobs:read` | The repositories the App reaches. |
| `list_jobs` / `get_job` | `jobs:read` | Recent jobs as compact rows; one job in full. |
| `get_job_log` | `jobs:read` | The end of `updraft.log` or `run.log`. |
| `list_queue` | `jobs:read` | Jobs waiting for capacity. |
| `list_workflows` / `get_workflow` | `jobs:read` | An issue's jobs as one timeline: stage, why it waits, what to do next. |
| `list_deliveries` | `jobs:read` | Webhook deliveries and what Updraft did with each. |
| `start_issue` | `jobs:write` | The App applies a trigger label on an open issue for this person, as the console's **Start work on an issue** does. Runs agents. |
| `retry_job` | `jobs:write` | Run a job that did not finish its work again. Runs agents. |
| `stop_job` | `jobs:write` | Stop a running job and pause its workflow. |
| `resume_job` / `resume_workflow` | `jobs:write` | Lift a stop's pause (owners only). Runs nothing by itself. |
| `cancel_queued_job` | `jobs:write` | Take a job out of the admission queue (owners only). |
| `get_teams` | `config:read` | Start here for configuration: every agent (provider, model, effort, on or off, key set, teams), every team and the workflows that code or review with it, every workflow and repository, and who may start work. |
| `get_config` / `list_config_versions` / `get_config_version` | `config:read` | The editor's settings, and the published versions. |
| `preview_config` | `config:read` | Validate a whole settings object and see its YAML or every problem. Publishes nothing. |
| `get_readiness` | `config:read` | Per repository: what a job needs, verified, failing with the fix, or unverified. |
| `get_agent_keys` / `get_telemetry` / `get_package_registries` / `get_subscription` | `config:read` | Which agent keys are set (never values), telemetry, registries, Claude or ChatGPT subscription routing. |
| `set_agent` / `remove_agent` | `config:write` | Add an agent (provider, model, effort) or change or remove one (and from every team). |
| `set_team` / `remove_team` | `config:write` | Create a team (a named list of agents taken in turn), or set, add or remove its agents; remove one no workflow uses. |
| `assign_team` | `config:write` | Make a team the coding or review team of some workflows, or all. |
| `set_workflow` / `remove_workflow` | `config:write` | A label that starts work: its teams, review (self-review, acceptance), revisions, time limit, prompts. |
| `set_repository` / `remove_repository` | `config:write` | On or paused, labels, who may start work, branch, draft or ready pull requests, verify commands, auto-merge, CI, notifications, suggestions. |
| `set_allowed_actors` | `config:write` | Who may start work, installation-wide. |
| `publish_config` / `reactivate_config_version` | `config:write` | Publish a whole settings object, or a copy of an earlier version. |
| `update_telemetry` / `set_package_registries` / `set_subscription_routing` | `config:write` | Telemetry on or off (and content capture), registry hosts (owners), subscription routing on or off. |
| `get_insights` | `insights:read` | Outcomes over a window (`24h`, `7d`, `30d`, `90d`, `all`), as `updraft stats` gives them. |

## Changing the configuration

A configuration change is never published by surprise. Every change tool (`set_*`, `remove_*`,
`assign_team`) loads the active settings through the console's own route, makes only the change
asked for, and then:

1. **without `confirm`**, previews it with the same validation a publish runs, and returns the
   changes as `path: before → after` lines, any problems (each naming the setting), warnings,
   repositories it would turn auto-merge on for, and the `base_version` it was made against;
   nothing is published;
2. **with `confirm: true`** and that `base_version` (required: `null` when there was no version
   yet), publishes the change applied to that version as a new version. It is refused if
   `base_version` is left out, if another version was published since, or if it turns auto-merge
   on without `confirm_auto_merge: true`. So a person's agreement only ever publishes what they
   saw.

`set_package_registries` works the same way: it needs the `version` that
`get_package_registries` returned with the list it was made from, and is refused if another owner
changed the list since.

The server's instructions tell the assistant to show the person the preview and publish only
once they agree. The version history records the version as published by the person "(via AI
assistant)". A configuration an operator wrote as a config document (tenant-admin) is not edited
by these tools. Agent and telemetry keys are secrets, and are set only in the console.

The server's instructions tell the assistant to confirm with the person before anything that
runs agents. Results come back as `structuredContent` plus the same JSON as text. A route's
refusal reaches the model as an `isError` result with the route's own message (for example
*"This job finished its work; there is nothing to retry"*), so it can correct itself; anything
unexpected is logged with the correlation id and the model sees only *"Internal error"*.

## Being up front on GitHub

When an assistant starts work on an issue, the comment the Updraft App leaves says so: *Updraft
applied the `ready` label at the request of @pat, who started work on this issue through an AI
assistant connected to their Updraft account.* The job is attributed to that person exactly as a
console start is ([cloud README](../cloud/README.md#starting-an-issue-from-the-console)). A stop
from an assistant without a reason is recorded as *"Stopped from an AI assistant"*.

## How tools reach the API

A tool holds no business logic: it calls the Hono app's own `fetch` in-process, with an env that
carries the caller under a `Symbol` (`MCP_CALLER`, `mcp/backend.ts`), which nothing built from a
request can hold. The `/v1/*` middleware takes such a call as that caller (`via: 'assistant'`,
no groups) and lets it reach only `GET /v1/github` and `/v1/installations/:id/…`: never
`/v1/mcp-keys`, `/v1/admin`, `/v1/me` or GitHub linking and installing.

## Configuration

| Setting | Default | |
|---|---|---|
| `MCP_ALLOWED_ORIGINS` | empty | Browser origins allowed to call the endpoint, comma-separated. Assistants send no `Origin`, so the default refuses browsers only. |
| `UPDRAFT_CONSOLE_ORIGIN` | the custom domain, if any | The public origin: OAuth's issuer and the endpoint's. Empty turns OAuth off. |
| `MCP_OAUTH_REDIRECT_URIS` | Claude's and Muse's callbacks | Where OAuth clients may send people back to, comma-separated, besides loopback. |
| `USER_POOL_ID` | the stack's | What a key's person is checked against. Without it the endpoint refuses every request (503). |

The API function's role may read a user in the pool (`cognito-idp:AdminGetUser` on
`AuthUserPoolArn`) and read and write keys in the table (its existing CRUD policy).

## Checking a deployment

```bash
UPDRAFT_MCP_URL=https://updraft.readysetcloud.io/api/mcp UPDRAFT_MCP_KEY=updraft_mcp_… \
  npm run mcp-smoke -w @updraft-cloud/server
```

connects with the official client, calls `whoami` and `whats_running`, lists the tools and checks
that a key with no write scope is offered nothing that changes anything. Use a one-day `all:read`
key and revoke it after.
