# Team runs

A team run starts one job per team on the same issue, from the same commit, and stamps each job
with the caller's tags. It exists so that teams of agents can be compared on the same work.

**Who does what.** Updraft executes and measures: it runs each team's agents on the issue,
with the repository's review loop and CI, and reports what happened in Job Finished (outcome,
steps, models, tokens, cost, tool calls and errors, the commit the job started from and the
pull request head it left). Whoever starts the runs decides what they mean. An evaluation
harness (Nimbus, `llm-eval-harness`) owns its benchmarks: their tasks, hidden tests and
reference solutions, the grading of each job, and the comparison of the teams. Updraft has no
notion of a benchmark. It is never given a hidden test, a reference solution, a judge or a
case definition; it keeps the caller's tags as given and reads none of them.

The caller uses Updraft's well-known URL, `https://updraft.<domain>/api/team-runs`
(CloudFront forwards `/api/*` to the API), with a **team run API key** in the `x-api-key` header
([#241](https://github.com/allenheltondev/software-factory-cli/issues/241)). No AWS credentials, no
SigV4 and no execute-api URL: the caller can run in any account.

## Team run API keys

A member opens **Installation settings → Team runs** (`/installations/<id>/team-run-keys`) and
creates a key with a name and one or more scopes. The key
(`updraft_tr_<installationId>_<keyId>_<secret>`) is shown once; Updraft keeps only a SHA-256 of
its secret. The page lists each key's name, scopes, prefix
(`updraft_tr_<installationId>_<keyId>`), creator, creation time and last use (recorded at most once a
minute), and **Revoke** refuses it at once. Up to 10 keys per installation.

| Route | Scope |
| --- | --- |
| `GET /api/team-runs/catalog` | `team-runs:read` |
| `GET /api/team-runs/jobs/{jobId}` | `team-runs:read` |
| `POST /api/team-runs` | `team-runs:start` |

```http
POST /api/team-runs HTTP/1.1
Host: updraft.readysetcloud.io
x-api-key: updraft_tr_123_0123456789abcdef_<secret>
content-type: application/json
```

Refusals, before anything is read or started:
- `401 {"disposition":"unauthorized"}`: no key, a malformed, unknown or revoked key, a wrong secret,
  or a key whose installation was uninstalled;
- `403 {"disposition":"scope_missing","scope":"team-runs:start"}`: the key lacks the route's scope
  (`scope` names the one it needs).

A key reaches only its installation: the repositories of its published config. The key is never
logged; the API's redaction removes anything shaped like one (`server/src/tenants/redact.ts`).
Keys are managed only through the console's API (`GET`/`POST
/api/v1/installations/:id/team-run-keys`, `DELETE .../team-run-keys/:keyId`), members only, with a
Ready, Set, Cloud sign-in. Treat a key like a password: anyone holding one with `team-runs:start`
can start jobs on the installation's agents and keys.

## Starting a team run

Use a key with `team-runs:start`.

```http
POST /api/team-runs HTTP/1.1
x-api-key: updraft_tr_123_0123456789abcdef_<secret>
content-type: application/json

{
  "repository": "example/sandbox",
  "issue": 17,
  "workflow": "build",
  "actor": "octocat",
  "teams": ["sonnet-team", "codex-team"],
  "runKey": "pilot:issue-17:1",
  "tags": { "benchmarkId": "pilot", "taskId": "issue-17", "trial": 1 }
}
```

The fields:

- `repository` is any repository of the published config, and `workflow` one of its workflows.
- `teams` lists 1 to 16 pools of the published config, each with an enabled agent. Each team
  gets its own job, which writes the code from that pool. A pool of one agent fixes the agent;
  a pool of several takes them in turn.
- `runKey` names the run (`^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$`). There is one job per run key
  and team, so the same key sent again starts nothing twice, and a new key is a new run.
- `tags` is optional: up to 16 of the caller's own names
  (`^[A-Za-z][A-Za-z0-9_.-]{0,63}$`), each a printable string of up to 128 characters or a whole
  number. Updraft stores them and reports them in Job Finished unchanged. `team` is not accepted:
  Updraft adds it.
- `baseSha` is optional. Every team starts from it, or from where the repository's base branch
  (`baseBranch`, else the default branch) is when the request arrives. The answer says which.
- `configVersion` is optional and defaults to the active version.

Each job runs the repository's review loop as published:
- its review, with the workflow's `reviewPool`, else `review.pool`, else the team itself;
- revisions, up to `maxRevisions`;
- acceptance criteria and suggestions, assessed as for any other job.

Three things are turned off, because they would reach past the job:
- **Auto-merge.** A team run's job is never merged; a head the reviewer finds ready is only
  marked ready for review.
- **`ciFix`.** CI results arrive as later jobs, which would run outside the team's own state.
- **Dependency waits.**

Each job gets its own state, branch and pull request, and the keys of its team and its reviewer.
It runs on API keys, with one exception for Claude and one for Codex:
- when the job needs Claude and no `ANTHROPIC_API_KEY` is set, Claude runs on the installation's
  Claude subscription if the workflow's trigger is routed to it;
- when it needs Codex and no `CODEX_API_KEY` is set, Codex runs on the installation's ChatGPT plan if
  the workflow's trigger is one chosen for it. The console's ChatGPT page offers every published
  trigger for this. One whose own workflow runs no Codex is chosen for team runs only, and never routes
  that workflow's ordinary jobs: if it gains Codex later, save the list again to include them.

A trigger that is not routed there is refused with `missing_key`. **A set key is always used instead of
the subscription**, whatever the routing says, so remove it under Agent keys to use the plan. Each is
decided on its own, and a job never moves from a subscription to a key. Subscription jobs share one
worker, which runs whole jobs one at a time: a workflow reviewed by Codex on the ChatGPT plan runs
every team's job there. A job is not retried from the console: start the run again under a new run key.

The answer is `200 { "disposition": "dispatched", "stack", "baseSha", "runs": [...] }`. `stack` is this
deployment's name, the same as in its Job Finished events: two deployments that are sent the same run
give its jobs the same ids, and `stack` tells them apart. `runs` has one entry per team in the order
asked: `{ team, status, disposition, jobId }`. Each entry is `launched` (202),
`duplicate` (200, the job already exists), or what the launcher refused, such as `throttled`
(429) or `missing_key` (409).

Each team is admitted on its own: only the keys of its agents and of its **reviewer** count. A
workflow reviewed by Claude therefore needs Claude for every team, whatever the team itself runs;
the refusal's `message` says whether the team or its reviewer needs it. A job on a Claude or Codex
subscription that cannot start answers `409 not_dispatched`, with a `message` and one of these as
`reason`:
- `reconnect_required` or `sign_in_required`: an owner reconnects the one `message` names (Claude or Codex) at `fixUrl`, the console's
  Subscriptions page (`/installations/<id>/subscriptions`; absent when the deployment has no console
  origin).
- `worker_image_unsupported`: the subscription is connected, but neither its session's worker image nor
  the deployed one is verified to run team runs, so a reconnect now would not help. Once a deployment
  has published a verified image, reconnect at `fixUrl`. An operator-pinned worker
  (`NATIVE_WORKER_ROUTE`) is never verified, since only the managed image's build records support:
  there `fixUrl` is the Agent keys page, to set `ANTHROPIC_API_KEY`. Also, without a `fixUrl`: the
  deployed image is not verified to run Codex on the ChatGPT plan.
- `native_worker_unavailable`: the worker is starting, or the subscription could not be read just now.
  Send the request again shortly.

Those refusals, and a subscription job's `agent_concurrency`, also carry `subscription`: the state that
caused them. `provider` (`claude` or `codex`), `readiness` (the session or worker state, such as
`environment-retiring`, `auth-required` or `worker-starting`), `retirement` (why a session ended, such as
`lifetime`), `activeJobId` (the team run job that has the worker, or is about to start on it), `sessionsRemaining` (how many more sessions
may start today) and `ownerAction`, whose move it is:

| `ownerAction` | Reasons | What to do |
|---|---|---|
| `reconnect` | `reconnect_required`: the session ended or is ending (at most 8 hours, or idle) | An owner reconnects at `fixUrl` |
| `sign-in` | `sign_in_required`: the environment runs, its CLI is not signed in | An owner finishes the sign-in at `fixUrl` |
| `wait` | `native_worker_unavailable`, or `agent_concurrency` | Send the request again later |

One reconnect passes through all three: `reconnect_required` while the old environment goes,
`native_worker_unavailable` while the new one starts, `sign_in_required` until the owner has signed in.
That takes a minute or more, so wait for the sign-in to finish before sending a large batch.

Two more refusals are not about the subscription:
- `workflow_paused` (409) means a durable pause holds the issue. Give the returned `workflowId`
  to an installation owner. They can use the workflow page or call MCP `resume_workflow` with
  `installation_id`, that value as `workflow_id` and the returned `pause` object unchanged.
  Keep that same pause identity on retries so a newer stop stays in place.
  Then resend the same team-run request with the same
  `runKey`. A refused team has no job to retry. **Stopping a team run's job leaves its issue open
  to other trials**, but an older pause remains until an owner clears it.
- `kill_switch` (disposition, 200): the platform starts no jobs. `reason` is `kill_switch_on` when its
  operator paused it, or `kill_switch_unreadable` when the switch could not be read just then, which
  counts as on; send the request again shortly.

**A subscription runs one job at a time**, the whole job: coding, review and revisions. The slot is
taken when the job is accepted, so at most one team run job per subscription is admitted, whatever
`maxConcurrent` says, and the rest answer `429 agent_concurrency`. It is freed when the job finishes, is
stopped, or is found [stalled](mcp-server.md). A team run job there waits at most ten minutes for a
usage limit (its coder's or its reviewer's) and then ends, rather than hold the worker.
`tenantLaunchesPerDay` counts **sessions**, not jobs: one session runs jobs for up to 8 hours. An
operator raises it with `NATIVE_MANAGED_TENANT_LAUNCHES_PER_DAY`, and the daily hours, usually the
tighter limit, with `NATIVE_MANAGED_TENANT_DAILY_HOURS`.

A connected session keeps the worker image it started on. One from before team runs still runs
ordinary jobs, but answers a team run `reconnect_required`: the image build records which versions
support team runs (`NATIVE_IMAGE#<version>` / `TEAM_RUNS`), and an unrecorded one is taken not to.
Repository readiness says the same as `subscription-team-runs`, an optional check beside `subscription`:
it never changes a repository's status, since other jobs run there. It is given wherever a Claude team
would be routed to the subscription, even if the published workflow itself runs no Claude.

Nothing is kept waiting for it: send the request again.

Team runs share the installation's concurrency with its other jobs: its quota, `maxConcurrent` and
each agent's own ([Concurrency](../cloud/README.md#concurrency)), across all pools. A team over one
is `throttled`, with `reason` `concurrent_jobs`, `platform_concurrency` or `agent_concurrency`.
**It is not queued**: nothing is kept, and it starts only when it is sent again. A harness with more
jobs than slots keeps sending the requests that still have a throttled team until none has.
`jobs_per_day` and `microvm_minutes` are throttled the same way, but free up only with the day or
the month (or when running jobs give back the minutes they did not use).

If some teams were throttled, send the same request again: the teams that started answer
`duplicate`, and the rest start. A team whose launch another request is making at that moment
answers `409 team_run_in_progress`; send it again shortly.

The first request for a run key pins what every team of it runs on: the repository, issue,
workflow, base commit and config version. Every later request for it uses the pin, including a
retry after a throttle and a team added later, even if the branch has moved or a new version was
published since. A later request whose repository, issue, workflow, `baseSha` or `configVersion`
differs from the pin is refused with `409 team_run_conflict`, and starts nothing. Pins are kept
30 days.

Refused as a whole, with nothing started:
- `400 invalid_team_run`: a malformed body, run key or tags.
- `400 invalid_base_sha`: `baseSha` is not a full commit id.
- `400 invalid_team` with `team` and `message`: a team that is not a pool with an enabled agent, or
  that the workflow cannot run as published, such as one whose only agent is also the only
  reviewer. The published review policy is never relaxed for a team run. Every team is checked
  before any starts.
- `404 workflow_not_found`: the published config has no such repository, or no such workflow
  in it.
- `403 actor_not_allowed`: `actor` may not start that workflow.
- `409 issue_needs_team_run_label`: the issue is not open, or does not carry the
  `updraft:team-run` label.
- `409 base_unavailable`: the base commit cannot be found.

### The `updraft:team-run` label

Label the issue `updraft:team-run`, as `actor`, before starting a team run on it. Updraft starts
no job without a label that an allowed actor applied: the job matches itself to that label's
application on the issue, as an ordinary job does to its trigger label's, and checks that the
issue has not been edited since by anyone who may not start the workflow. The label never starts
a job by itself, so any of the repository's workflows can be a team run's without its own
trigger label starting an ordinary job as well. The dispatch rules of the workflow's own trigger
(repository, allowed actors, pauses) still apply.

A repository team runs start in is not otherwise special: its ordinary trigger labels and
routines work as in any repository.

## In Job Finished

A team run job's event has:
- `tags`: the caller's tags as given, and `team`;
- `ran`: what the job ran with:
  - `baseSha`, the commit it started from;
  - `issueFingerprint`, the issue's title and body as its agent was given them
    (`src/agents/acceptance.ts`), when the repository's review assesses acceptance criteria.

A job that is no team run's has neither. Two teams' jobs of one run compare when their `ran`
values match. Which agents and models wrote and reviewed the code, and their verdicts and costs,
are in `steps`. The review's counts are in `quality.acceptance` and `quality.findings`, and a
team run job's review also scores the code on the rubric (`quality.rubric`: `implementation`,
`tests`, `security`, `conventions`, 0 to 4 each).

Both the event and the finished job status include `queueWaitSeconds` from launch to runner
start and `runSeconds` from runner start to finish. Missing timestamps give null intervals.
`reviewAttempts` counts this job’s reviewer steps, including failures and deferrals. Use
`loop.reviews` for recorded verdicts and `loop.rounds` for revision rounds.
`pr.filesChanged`, `pr.additions`, `pr.deletions` and `pr.commits` describe the last writer’s
diff against its base, including tracked working tree changes. Unknown counts are null.

`pr.headSha` is the pull request head the job left. A harness that grades the work fetches that
commit and runs its own tests on it, outside Updraft. A job that opened no pull request has no
`pr`.

**Keep grading material out of reach.** Hidden tests and reference solutions belong in a
repository this installation's GitHub App cannot read. A job's agents work with the
installation's token, so anything that token can fetch is not hidden from them.

## How a job went

`GET /api/team-runs/jobs/{jobId}`, with a key that has `team-runs:read`, answers for one job by the
`jobId` its team run was given:
- `{ "status": 200, "jobId", "state": "running" }` until it finishes;
- `{ "status": 200, "jobId", "state": "finished", "job": {...} }` after: `job` is exactly the detail of its
  Job Finished event;
- `404 job_not_found` for any other id: one of another installation, a job that is no team run, or a
  job whose summary has expired (they are kept 30 days).

It reads only, and works whether or not the installation publishes Job Finished events
([cloud/README.md](../cloud/README.md#job-finished-events-v1)): that setting decides what goes on the
account's event bus, and this answers only a holder of the installation's own key about team runs.
A caller that missed an event asks here.

## The catalog

`GET /api/team-runs/catalog`, with a key that has `team-runs:read`, says what a team run can use:
- `configVersion`: the active config version, the one a team run uses unless it names another;
- `teams`: each pool with an enabled agent, whether or not a workflow uses it, with its enabled
  `agents` (name, adapter, model, effort). These are the names a team run can give;
- `pools`: every pool, with every agent it holds and whether each is `enabled`. It says why a pool
  is not among `teams`: naming one whose agents are all off is refused with `400 invalid_team`;
- `repositories`: each repository of the config, with its `workflows` (`id` and the `actors`
  allowed to start it).

With `?repository=owner/name`, or when the config has only one repository, it also has, for that
repository:
- `repository` and `workflows`;
- `issues`: its open `updraft:team-run` issues, up to 300, each with `number` and `title`;
  `issuesTruncated` says whether the list was cut short.

Settings upgraded from version 1 also list their old pool names (`implement`,
`implement.review`), each with the agents of the pool that replaced it.

A version published before Updraft kept unused pools in the published config lacks them, in the
catalog and for team runs alike: publish the settings again to add them.

A repository the config does not have is `404 repository_not_found`. Reading the catalog starts
nothing. Issues are read with a token scoped to that repository that can only read issues.

## What this replaced

Team runs were first built as "benchmark mode". Updraft no longer has that concept, and these
are gone:
- the `/api/benchmark/*` routes, the `benchmark:read` and `benchmark:dispatch` scopes and the
  `updraft_bk_` keys (create a team run key in their place);
- the per-installation benchmark repository, and with it the limit of one repository;
- the `updraft:benchmark` label (now `updraft:team-run`);
- the fixed `benchmarkId`, `taskId` and `trial` tags (any tags are kept; the run is named by
  `runKey`), and Job Finished's `benchmark` field;
- the stricter acceptance assessment of benchmark jobs (no added criteria, none waived);
- everything built for grading inside Updraft: per-agent jobs, judges, hidden tests and case
  validations.

Jobs started before the change keep working and keep their meaning:
- A job stored as a benchmark job (a `benchmark` identity, a `benchmarkBaseSha`) is read as the
  team run it was. One still queued starts from its pinned commit with its own state and
  config, where they were put then; one that finishes, or whose event an admin replays, is
  reported with the tags it had (`benchmarkId`, `taskId`, `team` or `arm`, `trial`) and its
  `benchmark` field, so a reader never files it as a production job.
- A job whose microVM was already running that time's runner when the broker was updated is
  answered as that runner expects (its `benchmarkProtocol` handshake; `benchmark`,
  `benchmarkBaseSha` and `benchmarkConfigKey` in its descriptor), so it runs to its end. Only
  a job stored as a benchmark job is answered this way; a team run needs the current runner.
- Job identities are not carried over. A job of the old routes was named from its benchmark,
  task, team and trial; a team run's is named from its run key and team, and its pin is kept
  under the run key. Sending an old benchmark's cells to `/api/team-runs` therefore starts new
  jobs. The caller must not resume across the change: Nimbus refuses to, and says to run what
  is left under a new benchmark id.
