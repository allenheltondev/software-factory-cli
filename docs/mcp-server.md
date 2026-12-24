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
- **Auth:** `Authorization: Bearer …` with a [personal key](#keys) (`updraft_mcp_…`), and
  nothing else: there is no OAuth sign-in, so a client must be able to send that header. The
  route has no API Gateway authorizer; the function checks the key itself.
- **Code:** `cloud/server/src/mcp/`: `endpoint.ts` (the key, person and origin checks, the SDK),
  `server.ts` (assembly, scopes, instructions), `tools.ts` (every tool), `backend.ts` (how tools
  reach the API), `keys.ts` and `key-service.ts` (keys), `directory.ts` (the user pool),
  `grant.ts` (what a caller may do). The console page is
  `cloud/app/src/pages/AssistantKeysPage.tsx`.

## Connecting a client

The console's **Account → AI assistant keys** page has these steps, with the server URL and the
command to copy. Every client sends a key. Apps that can only connect by signing in (custom
connectors in the Claude app, Muse) cannot connect: OAuth was tried and removed as more moving
parts than it was worth (an OAuth server, a consent page, and a Lambda@Edge function to undo API
Gateway renaming `WWW-Authenticate`).

Make a key first: in the console, **Account → AI assistant keys**. The page shows the key once,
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
| `whats_running` | `jobs:read` | Start here. Per installation: jobs running, jobs launched but not started (`waiting`), jobs in the admission queue, and blocked workflows with what to do next. |
| `get_overview` | `jobs:read` | An installation's health, repositories, active config and trigger labels, agent keys and 30-day activity. |
| `list_repositories` | `jobs:read` | The repositories the App reaches. |
| `list_jobs` / `get_job` | `jobs:read` | Recent jobs as compact rows; one job in full. See [Waiting and running](#waiting-and-running). |
| `get_job_log` | `jobs:read` | The end of `updraft.log` or `run.log`. |
| `list_queue` | `jobs:read` | Jobs waiting for capacity. |
| `list_workflows` / `get_workflow` | `jobs:read` | An issue's jobs as one timeline: stage, why it waits, what to do next. |
| `list_deliveries` | `jobs:read` | Webhook deliveries and what Updraft did with each. |
| `start_issue` | `jobs:write` | The App applies a trigger label on an open issue for this person, as the console's **Start work on an issue** does. Runs agents. |
| `retry_job` | `jobs:write` | Run a job that did not finish its work again. Runs agents. |
| `stop_job` | `jobs:write` | Stop a running job and pause its workflow (a team run's job: only that job). |
| `resume_job` / `resume_workflow` | `jobs:write` | Lift a stop's pause (owners only). Runs nothing by itself. |
| `cancel_queued_job` | `jobs:write` | Take a job out of the admission queue (owners only). |
| `get_teams` | `config:read` | Start here for configuration: every agent (provider, model, effort, on or off, key set, teams), every team and the workflows that code or review with it, every workflow and repository, and who may start work. |
| `get_config` / `list_config_versions` / `get_config_version` | `config:read` | The editor's settings, and the published versions. |
| `preview_config` | `config:read` | Validate a whole settings object and see its YAML or every problem. Publishes nothing. |
| `get_readiness` | `config:read` | Per repository: what a job needs, verified, failing with the fix, or unverified. |
| `get_agent_keys` / `get_telemetry` / `get_package_registries` / `get_subscription` | `config:read` | Which agent keys are set (never values), telemetry, registries, Claude or ChatGPT subscription routing. |
| `get_agent_models` | `config:read` | The model ids the installation's Kiro key may use, as `kiro-cli` listed them after its last Kiro job, with the CLI's default and when they were seen: the values for an agent's `model` in `set_agent`. Empty until a Kiro job has run with the key. |
| `set_agent` / `remove_agent` | `config:write` | Add an agent (provider, model, effort) or change or remove one (and from every team). An empty `model` goes back to the CLI's default. |
| `set_team` / `remove_team` | `config:write` | Create a team (a named list of agents taken in turn), or set, add or remove its agents; remove one no workflow uses. |
| `assign_team` | `config:write` | Make a team the coding or review team of some workflows, or all. |
| `set_workflow` / `remove_workflow` | `config:write` | A label that starts work: its teams, review (self-review, acceptance), revisions, time limit, prompts. |
| `set_repository` / `remove_repository` | `config:write` | On or paused, labels, who may start work, branch, draft or ready pull requests, verify commands, auto-merge, CI, notifications, suggestions. |
| `set_allowed_actors` | `config:write` | Who may start work, installation-wide. |
| `publish_config` / `reactivate_config_version` | `config:write` | Publish a whole settings object, or a copy of an earlier version. The concurrency settings, `maxConcurrent` and `agents.<name>.maxConcurrent`, are set here ([Concurrency](../cloud/README.md#concurrency)). |
| `update_telemetry` / `set_package_registries` / `set_subscription_routing` | `config:write` | Telemetry on or off (and content capture), registry hosts (owners), subscription routing on or off. |
| `get_insights` | `insights:read` | Outcomes over a window (`24h`, `7d`, `30d`, `90d`, `all`), as `updraft stats` gives them. |

### Resuming a paused issue

An installation owner with `jobs:write` can call `resume_workflow` with either
`{"installation_id":55,"workflow_id":"9-i12"}` or
`{"installation_id":55,"repository":"acme/web","issue":12}`.
For a `workflow_paused` refusal, pass its `workflowId` as `workflow_id` and copy its `pause`
object unchanged, even if the original job has expired. For example, a pinned request is
`{"installation_id":55,"workflow_id":"9-i12","pause":{"jobId":"job_oldtrial","at":1000,"subject":12}}`.
Retry with the exact same arguments. A newer stop returns a conflict and stays in place.
**Omitting `pause` resumes whichever pause is current. Replaying that call can clear a newer stop.**
An issue pause applies across teams and trials. Resuming it allows future dispatch and starts no job.

The response includes `workflowId`, `priorState` and `resumed`. A cleared pause returns
`"paused"` and `true`. Repeating the call returns `"unpaused"` and `false`. A stop still
in progress or a newer pause detected during resume returns a conflict.

### Comparing jobs

After launch, `get_job` includes `job.benchmark`. Use these nullable measurements for comparisons.
Older telemetry totals can contain zero placeholders or partial sums.

- `launched_at`, `started_at`, and `finished_at` are recorded timestamps. `queue_wait_seconds` covers launch to runner start. `run_duration_seconds` covers runner start to finish.
- `steps` lists each adapter, agent, model and source, duration, outcome, failure reason and redacted error. `tool_calls`, `tool_errors`, `input_tokens`, `output_tokens`, `cost_usd` and `credits` are available per step and summed only when every step reports the metric. `credits` is summed over the Kiro steps alone, since no other agent bills in them, and is null when one of those is unknown. `tool_errors` is null for a Kiro run stopped during a tool call. Kiro reports `credits`, not tokens or a cost in dollars, so its `input_tokens`, `output_tokens` and `cost_usd` are null. A configured model may differ from the model the provider served.
- `review_cycles` and `revision_rounds` mirror the loop’s recorded verdicts and rounds, matching Nimbus. `review_attempts` counts this job’s review steps, including failed and deferred attempts.
- `files_changed`, `additions`, `deletions` and `commits` describe the last implementation or revision diff against its base, including tracked working tree changes. Individual diffs are in `job.detail.steps[].change`.
- `no_submission_reason` explains a finished issue job without a submission, including `billing` for exhausted API credit, `usage_cap` for temporary limits, `auth`, `publication_skipped` and `agent_failure`. The existing `job.result` retains its original meaning.

### Waiting and running

`status: launched` means the job was handed to where it runs, not that an agent is at work. A
subscription job is `launched` once it is queued on the installation's subscription worker, which
runs one job at a time.

| Field | |
|---|---|
| `launchedAt`, `startedAt` | When it was launched, and when its runner started. No `startedAt`: no agent has run. |
| `queuedSeconds`, `durationSeconds` | The time between the two (so far, while it waits; up to its end, for a job that never started), and the run alone. Compare runs by `durationSeconds`. |
| `wait` | Only while it has not started: `reason` (`worker_busy`, `worker_next_poll`, `worker_offline`, `login_required`, `workflow_paused`, `starting`, `unknown`), `message`, `position` of `queued`, `activeJobId` and `deadlineAt`. |
| `activity` | Only while it runs: `state` (`coding`, `reviewing`, `revising`, `working` between agents, `waiting` for a usage limit with `waitUntil`, `stalled`, or `running` when its runner says no more), `message`, `agent`, `lastActivityAt` and `idleSeconds`. Logs, steps and telemetry only arrive when the job finishes. |

A job is `stalled` after 15 minutes with no sign of work: its agent wrote nothing and Updraft logged
no step. On the subscription worker it is stopped at `stopsAt`, 45 minutes in, and ends `stalled`, so
the next job can run; the session stays signed in unless the runner does not stop either.

`position` is the order the worker looks at its queue, which is by job id and not by arrival, so it
can change. `deadlineAt` is the job's time limit; it counts from the launch, so a long wait leaves
less time to run, and a job still waiting then ends `launch_failed`.

`connectionPolicy` in `get_subscription` limits worker **sessions**, not jobs: `tenantLaunchesToday`
of `tenantLaunchesPerDay` environments started this UTC day (`tenantLaunchesRemaining` may still
start, under that count and the daily hours, `tenantDailySeconds`), and `concurrentSessions` across the
whole deployment (an installation has one). Reaching either refuses a new connection; it never
queues a job.

A step of `detail.steps` that did not succeed has its `error`: one redacted line of what the agent's
CLI or the worker said. `get_readiness` has a failing `review-runs` check when a reviewer's latest
three or more reviews to finish all failed, in the workflow's own jobs under the active
configuration. The same in team runs or under an earlier configuration is `review-runs-other`, which
never changes the repository's status.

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
