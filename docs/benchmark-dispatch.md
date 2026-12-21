# Cloud benchmark dispatch

**Who does what.** Updraft executes and measures: it runs each team's agents on the issue,
with the repository's review loop and CI, and reports what happened in Job Finished (outcome,
steps, models, tokens, cost, tool calls and errors, the commit the job started from and the
pull request head it left). The evaluation harness (Nimbus, `llm-eval-harness`) evaluates: it
owns the benchmark's tasks, hidden tests and reference solutions, grades each job, and
compares the teams. Updraft is never given a hidden test, a reference solution, a judge or a
case definition, and decides nothing about a benchmark's result.

The benchmark harness calls Updraft's well-known URL, `https://updraft.<domain>/api/benchmark/...`
(CloudFront forwards `/api/*` to the API), with a **benchmark API key** in the `x-api-key` header
([#241](https://github.com/allenheltondev/software-factory-cli/issues/241)). No AWS credentials, no
SigV4 and no execute-api URL: the harness can run in any account.

## Turning benchmarks on

Benchmarks are a per-installation setting. A member opens **Installation settings → Benchmarks**
(`/installations/<id>/benchmark-keys`) and chooses one of the installation's repositories as its
benchmark repository (`PUT /api/v1/installations/:id/benchmark-repository` with `{ repositoryId }`;
`{ repositoryId: null }` turns them off). It is kept on the tenant (`benchmark`: the repository's id
and name, when and by whom).

Team runs start only in that repository, and a benchmark API key reaches only it. It is not
otherwise special: its ordinary trigger labels and routines work as in any repository, so turn
`autoMerge` off for it if those runs should not merge. Choose a sandbox repository you do not ship
from.

## Benchmark API keys

Once benchmarks are on, a member creates a key on the same page, with a name and one or
more scopes. The key (`updraft_bk_<installationId>_<keyId>_<secret>`) is shown once; Updraft keeps
only a SHA-256 of its secret. The page lists each key's name, scopes, prefix
(`updraft_bk_<installationId>_<keyId>`), creator, creation time and last use (recorded at most once a
minute), and **Revoke** refuses it at once. Up to 10 keys per installation. While benchmarks are off
the installation cannot create keys (`409 benchmark_unavailable`), and the keys it has are refused
(they work again if benchmarks are turned back on).

| Route | Scope |
| --- | --- |
| `GET /api/benchmark/catalog` | `benchmark:read` |
| `POST /api/benchmark/runs` | `benchmark:dispatch` |

```http
POST /api/benchmark/runs HTTP/1.1
Host: updraft.readysetcloud.io
x-api-key: updraft_bk_123_0123456789abcdef_<secret>
content-type: application/json
```

Refusals, before anything is read or started:
- `401 {"disposition":"unauthorized"}`: no key, a malformed, unknown or revoked key, a wrong secret,
  or a key whose installation was uninstalled;
- `403 {"disposition":"installation_not_enabled"}`: a valid key of an installation with benchmarks
  off;
- `403 {"disposition":"scope_missing","scope":"benchmark:dispatch"}`: the key lacks the route's scope
  (`scope` names the one it needs).

A key reaches only its installation and that installation's benchmark repository, which is all any
benchmark route can read or start. The key is never logged; the API's redaction removes
anything shaped like one (`server/src/tenants/redact.ts`). Keys are managed only through the console's
API (`GET`/`POST /api/v1/installations/:id/benchmark-keys`, `DELETE .../benchmark-keys/:keyId`),
members only, with a Ready, Set, Cloud sign-in.

**Cutover from IAM.** Until #241 these routes used `AWS_IAM`. API Gateway allows one authorizer per
route, so the same routes cannot take both, and the IAM routes are gone from the release that adds
keys: a SigV4 request without a key is `401`. To switch a harness over: deploy this release, create a
key in the console, and move the harness to `https://updraft.<domain>/api/benchmark/...` with the key.
Calls made between the deploy and the harness's switch are refused (nothing is started), so deploy
when no benchmark run is in flight. The harness's `execute-api:Invoke` policy can be removed.

## Team runs

A team run starts one ordinary run of a workflow per team on one issue and stamps each job with
tags. Nimbus groups the Job Finished events by those tags and grades them itself. Updraft only
executes the jobs. Use a key with `benchmark:dispatch`.

```http
POST /api/benchmark/runs HTTP/1.1
x-api-key: updraft_bk_123_0123456789abcdef_<secret>
content-type: application/json

{
  "repository": "example/sandbox",
  "issue": 17,
  "workflow": "build",
  "actor": "octocat",
  "teams": ["sonnet-team", "codex-team"],
  "tags": { "benchmarkId": "pilot", "taskId": "issue-17", "trial": 1 }
}
```

The fields:

- `teams` lists 1 to 16 pools of the published config, each with an enabled agent. Each team
  gets its own job, which writes the code from that pool. A pool of one agent fixes the agent;
  a pool of several takes them in turn.
- `tags.benchmarkId` and `tags.taskId` are ids
  (`^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$`). `tags.trial` is optional, an integer from 1 to 20. No
  other tags are accepted.
- `baseSha` is optional. Every team starts from it, or from where the repository's base branch
  (`baseBranch`, else the default branch) is when the request arrives. The answer says which.
- `configVersion` is optional and defaults to the active version.

Each job runs the repository's review loop as published:
- its review, with the workflow's `reviewPool`, else `review.pool`, else the team itself;
- revisions, up to `maxRevisions`;
- acceptance criteria and suggestions.

Three things are turned off, because they would reach past the job:
- **Auto-merge.** A team run is never merged; a head the reviewer finds ready is only marked
  ready for review.
- **`ciFix`.** CI results arrive as later jobs, which would run outside the team's own state.
- **Dependency waits.**

Each job gets its own state, branch and pull request, and the keys of its team and its reviewer.
It runs on API keys, never on a subscription worker.

The answer is `200 { "disposition": "dispatched", "baseSha", "runs": [...] }`, with one entry per
team in the order asked: `{ team, status, disposition, jobId }`. Each entry is `launched` (202),
`duplicate` (200, the job already exists), or what the launcher refused, such as `throttled`
(429) or `missing_key` (409).

A request is idempotent per benchmarkId, taskId, team and trial. If some teams were throttled,
send the same request again: the teams that started answer `duplicate`, and the rest start.
A team whose launch another request is making at that moment answers
`409 benchmark_dispatch_in_progress`; send it again shortly.

The first request for a benchmarkId, taskId and trial pins what every team of it runs on: the
repository, issue, workflow, base commit and config version. Every later request for it uses the
pin, including a retry after a throttle and a team added later, even if the branch has moved or
a new version was published since. A later request whose issue, workflow, `baseSha` or
`configVersion` differs from the pin is refused with `409 team_run_conflict`, and starts nothing.
Another trial number is pinned afresh. Pins are kept 30 days.

Refused as a whole, with nothing started:
- `400 invalid_team_run`: a malformed body.
- `400 invalid_team` with `team`: a team that is not a pool with an enabled agent. Every team is
  checked before any starts.
- `404 benchmark_workflow_not_found`: the repository is not the benchmark repository, or has no
  such workflow in that config version.
- `403 actor_not_allowed`: `actor` may not start that workflow.
- `409 issue_needs_benchmark_label`: the issue is not open, or does not carry the
  `updraft:benchmark` label.
- `409 base_unavailable`: the base commit cannot be found.

Any of the repository's workflows can be a team run's: its pinned copy is triggered by the
`updraft:benchmark` label, which the job matches to that label's application on the issue by
`actor`. So label the issue `updraft:benchmark`, as `actor`, before starting a team run. That label
never starts a job by itself. The dispatch rules of the workflow's own trigger (repository, allowed
actors, pauses) still apply.

A team run's review scores the code on the rubric and holds every acceptance criterion to its
letter (`src/agents/acceptance.ts`); Job Finished reports the scores as `quality.rubric`.

**In Job Finished**, a team run's event has:
- `tags`: `{ benchmarkId, taskId, team, trial? }`;
- `ran`: what the job ran with:
  - `baseSha`, the commit it started from;
  - `issueFingerprint`, the issue's title and body as its agent was given them
    (`src/agents/acceptance.ts`).

**What the harness grades on.** `pr.headSha` is the pull request head the job left. Nimbus
fetches that commit from the benchmark repository, lays its own hidden tests over it and runs
them outside Updraft (`nimbus bench grade`). `ran.baseSha` is the commit it checks its hidden
tests against beforehand, sent as `baseSha` with the task's first request. A job that opened
no pull request has no `pr`, and is graded as not passing.

**Keep the grading material out of reach.** The hidden tests and reference solutions belong
in a repository this installation's GitHub App cannot read: not the benchmark repository, and
not another repository of the same installation. A job's agents work with the installation's
token, so anything that token can fetch is not hidden from them.

Two teams' runs of one task compare when their `ran` values match. Which agents and models
wrote and reviewed the code, and their verdicts and costs, are in `steps`. The review's counts are
in `quality.acceptance` and `quality.findings`. Events of jobs from the removed per-agent dispatch
carry `arm` in place of `team`.

## The catalog

`GET /api/benchmark/catalog`, with a key that has `benchmark:read`, says what a team run can use:
- `repository`: the benchmark repository;
- `configVersion`: the active config version, the one a team run uses unless it names another;
- `workflows`: each workflow of the repository, with `id` and the `actors` allowed to start it;
- `teams`: each pool with an enabled agent, with its `agents` (name, adapter, model, effort);
- `issues`: the open `updraft:benchmark` issues, up to 300, each with `number` and `title`;
  `issuesTruncated` says whether the list was cut short.

Reading it starts nothing. It uses a token scoped to the benchmark repository that can only read
issues.

## Removed

Team runs replaced the per-agent dispatch and everything built for grading inside Updraft. The
evaluation harness owns cases, tests and grading. These are gone, and their routes answer `404`:
- `POST /api/benchmark/jobs` (one arm per request), with its fixed `judge`, `hiddenTests` and
  case pins;
- `POST /api/benchmark/validations` and `GET /api/benchmark/validations/{id}`, the
  `benchmark:validate` scope (a key that had it keeps its other scopes) and the
  `Benchmark Case Validated` event;
- the catalog's `builders`, `judges`, `bodySha256`, `private` and hidden refs;
- Job Finished's `benchmarkBase`, `quality.caseFingerprint` and `quality.hiddenTests`;
- the reservation of the benchmark repository for benchmark jobs.
