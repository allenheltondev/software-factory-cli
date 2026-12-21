# Cloud benchmark dispatch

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

That one repository is reserved for benchmark jobs: an ordinary trigger label there starts nothing
(the launcher skips it as `not_dispatched`, reason `benchmark_repository`) and no routine runs there.
Every other repository of the installation works as usual. A benchmark job runs only in the
installation's benchmark repository. Choose a sandbox repository you do not ship from; hidden tests
need it to be private.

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
| `POST /api/benchmark/jobs` | `benchmark:dispatch` |
| `POST /api/benchmark/runs` | `benchmark:dispatch` |
| `POST /api/benchmark/validations` | `benchmark:validate` |
| `GET /api/benchmark/validations/{validationId}` | `benchmark:validate` |

```http
POST /api/benchmark/jobs HTTP/1.1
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
- `404 benchmark_workflow_not_found`, `403 actor_not_allowed`, `409 issue_needs_benchmark_label`
  and `409 base_unavailable`, as for a benchmark job.

For now a team run uses the installation's benchmark repository, a workflow triggered by
`updraft:benchmark` and an issue that carries that label, as a benchmark job does. Judges, hidden
tests and validations are not part of team runs.

**In Job Finished**, a team run's event has:
- `tags`: `{ benchmarkId, taskId, team, trial? }`;
- `ran`: what the job ran with:
  - `baseSha`, the commit it started from;
  - `issueFingerprint`, the issue's title and body as its agent was given them
    (`src/agents/acceptance.ts`).

Two teams' runs of one task compare when their `ran` values match. Which agents and models
wrote and reviewed the code, and their verdicts and costs, are in `steps`. A job of the per-agent
dispatch below carries `tags` too, with `arm` in place of `team`.

## The catalog

A tool that builds benchmarks can first ask what there is to build from:
`GET /api/benchmark/catalog`, with a key that has `benchmark:read`. It answers with:
- the benchmark repository and whether GitHub reports it `private`;
- the active `configVersion`, which is the one to pin;
- each workflow the `updraft:benchmark` label triggers. For each workflow:
  - `builders`: agents that can be an arm, with adapter, model and effort;
  - `judges`: agents that can review it, none when the action has no `reviewPrompt`;
  - `actors`: logins allowed to dispatch it;
- the open `updraft:benchmark` issues, up to 300, each with `number`, `title` and `bodySha256`:
  the lowercase hex SHA-256 of the issue body (UTF-8) as the implementing agent is given it,
  that is trimmed, with `\r\n` and `\r` as `\n` and `<untrusted-` tags neutralised as the prompt
  quotes it. An empty body is the digest of `""` (the prompt shows it as `(empty)`). It changes when
  the body is edited in a way the agent would see, so a tool can tell whether a case's task text
  changed since it was captured. The body itself is not returned;
- the `refs/updraft/hidden/*` refs, each with its commit to pin `hiddenTests.sha` to, up to 500.

`issuesTruncated` and `hiddenRefsTruncated` say whether either list was cut short. Reading it
starts nothing. It uses a token scoped to the benchmark repository that can only read.

## Validating a case

Before agents are spent on a case, check its hidden tests: `POST /api/benchmark/validations`,
with a key that has `benchmark:validate` (which also reads the result).

```json
{
  "repository": "example/sandbox",
  "issue": 17,
  "workflow": "build",
  "actor": "octocat",
  "hiddenTests": { "ref": "refs/updraft/hidden/issue-17", "sha": "<the commit the ref is at>", "paths": ["tests/hidden/"], "command": "npm test -- tests/hidden", "expectedTotal": 8 },
  "base": "main",
  "reference": "solution/issue-17"
}
```

`base` is what an arm starts from and `reference` a known-good solution: a branch, a tag or a
commit, each resolved to its commit when you ask. `expectedTotal` is required. No agent runs.
The job runs the hidden tests in the same sandbox and with the same rules as grading, twice:
- at `base`, where they must fail;
- at `reference`, where they must pass with exactly `expectedTotal` tests.

It answers `202` with a `validationId`. Asking again for the same repository and issue
with the same tests and commits answers the same validation (`200`), pending or finished.
The one exception is a validation that finished with `error` (it could not run). Add `"retry": true` and it runs again as a new attempt with
its own `validationId`, up to 10 attempts (`409 validation_retries_exhausted` after that). Read it with `GET /api/benchmark/validations/<validationId>`:
`state` is `pending`, then `finished` with a `result`:
- `status`: `valid`, `passes_on_base`, `fails_on_reference`, `count_mismatch` (a clean pass of
  another number of tests), or `error` (it could not run, with a `reason` when the job reported nothing).
  `valid` needs counts: every one of exactly `expectedTotal` tests passed and none failed. A
  report of "passed" without counts that add up is an `error`;
- `base` and `reference`: each run's status and counts.

With Job Finished events turned on, a finished validation is also published as a
`Benchmark Case Validated` event with the same `validationId` and `result`. A validation is never
a Job Finished event. Refusals: `400 invalid_validation`, `404 benchmark_workflow_not_found`,
`404 commit_not_found`, `400 base_is_reference`, `409 hidden_tests_need_private_repo`.

1. Turn benchmarks on for the installation with its sandbox repository (see above), and
   publish that repository's workflow with an explicit ID, an `issue.labeled` trigger on
   `updraft:benchmark`, and the allowed GitHub actors. Give each candidate builder
   profile an explicit model and configure its provider API key on the installation.
2. Deploy a benchmark-capable microVM image. Turn on Job Finished events for the installation if
   the harness consumes results from EventBridge.
3. An allowed GitHub actor applies `updraft:benchmark` to an open sandbox issue.
   Use that actor's login in the request. The runner checks the label's GitHub
   history before doing work. The label is reserved even when benchmark dispatch
   is disabled.

```json
{
  "repository": "example/sandbox",
  "issue": 17,
  "workflow": "build",
  "agent": "claude-sonnet",
  "actor": "octocat",
  "configVersion": 7,
  "baseSha": "0123456789abcdef0123456789abcdef01234567",
  "benchmark": { "runId": "pilot", "caseId": "issue-17", "arm": "sonnet" }
}
```

Add `"hiddenTests": { "ref": "refs/updraft/hidden/issue-17", "sha": "<the commit the ref is at>", "paths": ["tests/hidden/"], "command": "npm test -- tests/hidden" }`
to run a test suite the agent never sees against the arm's final pull request head; the Job Finished
event reports it as `quality.hiddenTests`. See
[Benchmark hidden tests](../cloud/README.md#benchmark-hidden-tests) for setting up the ref.

To repeat a case and arm, add `"trial"` to `benchmark`: an integer from 1 to 20, for example
`"benchmark": { "runId": "pilot", "caseId": "issue-17", "arm": "sonnet", "trial": 2 }`. Each trial is
its own job. `trial` is part of the job's identity only when it is sent, so a request without it
keeps the job ID it always had, and is a different job from trial 1. Anything else in `trial`
is refused with HTTP 400 `invalid_benchmark`.

## A fixed judge

Without a judge a benchmark job runs no review, so its Job Finished event has no
`quality.acceptance` or `quality.findings`. Add `"judge": { "agent": "<profile>" }` to have one
agent review every arm:

```json
{
  "repository": "example/sandbox",
  "issue": 17,
  "workflow": "build",
  "agent": "claude-sonnet",
  "actor": "octocat",
  "configVersion": 7,
  "baseSha": "0123456789abcdef0123456789abcdef01234567",
  "benchmark": { "runId": "pilot", "caseId": "issue-17", "arm": "sonnet", "trial": 1 },
  "judge": { "agent": "codex-judge" }
}
```

- `judge.agent` is an agent profile of the published config: enabled, with an explicit model,
  and not the arm's own `agent`. It need not be in a pool. The workflow's action needs a
  `reviewPrompt`. Anything else is refused with HTTP 400: `invalid_benchmark` for a `judge` that
  is not `{ "agent": "<name>" }`, `invalid_benchmark_judge` for an agent the config cannot run
  as the judge.
- The job's private configuration then has the judge as its only reviewer
  (`review: { pool: benchmark-judge, acceptance: enforce, suggestions: ignore }`). It reviews
  the arm's pull request head once, with the issue's
  [acceptance criteria](acceptance.md). Nothing acts on the verdict: `revise` stays off, so no
  revision is queued for a change request or for suggestions, there is no CI step and no merge.
  The arm is graded as written. A head the judge finds ready is marked ready for review (it is
  no longer a draft), which is all a ready verdict does.
- The judge's provider key must be set on the installation, like each arm's. The job is handed
  the arm's key and the judge's, and each agent's sandbox is passed only its own, so neither
  step sees the other's key. A judge on the arm's own provider (another model of it) uses the
  tenant's one key for that provider. Dispatch refuses a judge (`invalid_benchmark_judge`) when
  the published config would not keep the two keys apart.
- The judge is part of the arm's identity: resubmitting an arm with another judge, with a judge
  it did not have, or without the one it had, returns HTTP 409 `benchmark_identity_conflict`.
  It is not part of the job ID, so use a new `runId` (or `trial`) to judge an arm again.
- The Job Finished event's `steps` ends with the judge's review: `kind: review`, with the
  judge's `agent` and its run's `adapter`, `model`, `modelSource`, `effort` and `usage`.
  `quality.acceptance` and `quality.findings` are that review's counts, and `loop` has
  `reviews: 1`, `rounds: 0` and the judge's `verdict`. As for any job, they are reported only
  when the review was of the pull request's head when the job finished, `acceptance` only when
  the issue has criteria, and `findings` only when the review has a structured findings block.
  A judge whose run fails leaves the job without them, and the job ends as failed although the
  arm did not: the arm's own result is its `implement` step's `outcome`. Hidden tests, when the dispatch has them
  too, run after the judge's review, against the same head.

Use the same judge for every arm and trial of a run.

### Starting commit and Nimbus rollout

For each new case, Nimbus must resolve the commit once and send the same top-level
`baseSha` (40 lowercase hex digits) on every arm, trial and retry. When using
validation, copy the returned `base` and send the optional top-level `validationId`
with the identical `hiddenTests`. Dispatch checks that the validation succeeded
for this installation, repository, issue, suite and commit. Without a validation
ID, dispatch verifies commit availability only. Use the same published
`configVersion` throughout. Omitting it selects the active version at launch.

A missing or malformed pin returns 400 `invalid_base_sha`. A repository or commit
lookup failure returns 409 `base_unavailable`. An incompatible validation returns
409 `validation_mismatch`. The first accepted pin reserves the installation,
run and case for that repository, issue and SHA before launch, even if launch
is throttled. Conflicts return 409 `benchmark_base_conflict` or, for an existing
job, `benchmark_identity_conflict`. Reservations expire after 30 days of inactivity.
Use fresh run IDs. The builder branches at the pin and verifies HEAD before work.
The configured branch remains the draft PR target and can advance independently.
If checkout fails, the arm cannot fall back to the target's current tip.

Pause Nimbus dispatch while upgrading the broker and dispatch service, then
deploy the runner image with its matching CLI and enable the new Nimbus request.
Pinned jobs require broker protocol 2. Protocol 1 can still run legacy jobs and
validations. Existing unpinned job IDs still answer identical duplicate requests.
Existing validation IDs remain readable. The first validation request for each
issue after upgrading uses the new cache key and runs again.
Start a new run after upgrading. On Job Finished, compare only arms with
`benchmarkBase.status` equal to `verified`, matching `benchmarkBase.sha` and
`quality.startingSha`, and identical nonempty `quality.caseFingerprint` values.
The v2 digest uses the shared workflow ID and observed starting SHA. Exclude
`legacy_unpinned`, missing status, and `incomparable` (missing or different actual
SHA). The event omits the fingerprint for incomparable jobs.

A successful launch returns HTTP 202 and a `jobId`. Resubmitting the same
request while the backend job record is retained returns the same ID with
`duplicate`. Submit a fresh arm through the harness for another agent, and a
fresh trial for an intentional rerun. Conflicts return HTTP 409. A dispatch
still being registered returns `benchmark_dispatch_in_progress` and can be
retried. Quota throttling returns HTTP 429.

Each arm, and each trial of an arm, gets its own state database, branch, and draft PR. The job keeps the
published prompt and verification commands, and uses a private configuration
with one builder and, with a judge, one reviewer. Revision, dependency waits, and auto-merge are disabled.
Benchmark jobs count against their installation's quotas like its other jobs, and all jobs
share the platform concurrency limit. Benchmark state stays out of ordinary
tenant Insights. The saved job summary and Job Finished event both carry
`benchmark.runId`, `benchmark.caseId`, and `benchmark.arm`, and `benchmark.trial`
when the request had one.

## Comparable grades (v1)

Give every arm an identical issue checklist, base commit, published configuration,
workflow, judge and hidden suite. Use one explicit mandatory item per behavior.
Reserve the pool name `benchmark-judge` for these reviews. The reviewer receives
no builder acceptance report. It cannot add or waive scored items. A live check
remains unverified until a person supplies evidence. Only use locally verifiable
mandatory items for fully automated comparisons.

Use a pinned entry point from the hidden ref and include its configuration in
`paths`. For example, set `command` to `sh tests/hidden/run.sh` and
`expectedTotal` to the known positive test count inside `hiddenTests`.
An empty, unrecognized or partially skipped zero-exit summary returns `error`.
Ranked comparisons require `expectedTotal` (an integer from 1 through 10,000,000).
A shorter passing suite returns `error`. The broker takes the expected count
from the stored dispatch and publishes it in `quality.hiddenTests.expectedTotal`.
Without it, observed results are descriptive only.
For pinned runs the launcher must write the test summary to file descriptor 3.
Ordinary stdout and stderr are diagnostic only. Use a trusted launcher from
the hidden ref. Close descriptor 3 on submission processes and derive the
summary from the launcher's own checks. For example, a hidden shell script
testing two exit statuses can use the following pattern.

```sh
passed=0
for scenario in empty populated; do
  if ./app "$scenario" 3>&-; then passed=$((passed + 1)); fi
done
printf 'Tests: %s failed, %s passed, 2 total\n' "$((2 - passed))" "$passed" >&3
test "$passed" -eq 2
```

Descriptor separation prevents accidental log matches. It does not isolate
a malicious process from a grader running under the same user.

The reviewer scores implementation, tests, security and conventions from 0 to 4.
Each dimension needs a recognized evidence reference. The event carries only
these scores in `quality.rubric` and a SHA-256 digest in `quality.caseFingerprint`
covering the grading version, base commit, issue fingerprint and hidden suite
settings. The runner withholds both fields if builder and reviewer saw different
issue revisions. Review text stays in the review. Redeploy the CLI, runner
image and Cloud handlers together before starting a new graded run.
