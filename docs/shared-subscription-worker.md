# One subscription VM per installation, holding both logins

**Status: built 2026-12-08, not yet run against real accounts.** Decisions from review are at the
end. The per-CLI identity split and the worker's side of a shared session (run hook `logins`,
per-login readiness, the job's logins from the assignment) are checked by `security-check.mjs`;
Cloud's side (the session's `logins`, per-login waits and readiness, independent dispatch, the
enqueue fence on both routings, the broker's key drop, the image's `logins` capability and the
Subscriptions page) is covered by the server and console tests.

Today Cloud runs a managed session per installation **and provider**
([codex-subscription.md](codex-subscription.md), "Cloud: a Codex session per installation"): Claude
Code's on worker `managed-<id>`, Codex's on `managed-codex-<id>`, on the same image, never on one
VM. A job runs on one VM, so a Claude-subscription job whose reviewer is Codex pays for the review
with `CODEX_API_KEY`, and the other way round. This note puts both logins on one VM, so one job can
implement on one provider's subscription and review on the other's.

It builds on the Claude routing change on `claude/factory-api-key-behavior-268167` (`claudeTakes`,
the `all`/`excluded` mode in `cloud/server/src/native/route.ts`) and assumes that has merged.

## The rule that does not change

Updraft never handles a subscription credential. Each official CLI signs in, stores and refreshes its
own login; Updraft only asks it for a fixed status. Nothing here moves a token, a code or a CLI home
file through the control plane, the broker, storage or logs.

## The prerequisite: one credential UID per CLI

Both CLIs run as credential UID 1001 today. Codex's home is a 0700 subdirectory of Claude's
(`HOME=CODEX_HOME=<credential home>/codex`), but a process running as 1001 can read both. On
separate VMs that matters little: a breakout of the Codex CLI on a Codex VM finds no Claude login.
On a shared VM it would reach both. So the shared VM is built **only** on an image where each CLI has
its own UID, its own home tree and its own storage, and the security check proves the split. No
backend change routes a second login to a VM before that image is deployed and verified.

### Layout

| | Claude (unchanged) | Codex (new) |
| --- | --- | --- |
| UID / GID | 1001 `updraft-claude` | 1002 `updraft-codex` |
| Local private parent | `/var/lib/updraft-native-auth` (1001, 0700) | `/var/lib/updraft-native-codex` (1002, 0700) |
| Home (mount point) | `…/updraft-native-auth/home` | `…/updraft-native-codex/home` |
| CLI env | `HOME`, `CLAUDE_CONFIG_DIR=home/.claude` | `HOME = CODEX_HOME = home` |
| Disposable session | tmpfs on the parent, `uid=1001` | a second tmpfs on its parent, `uid=1002` |
| Persistent worker | EFS access point (PosixUser 1001) | a second access point (PosixUser 1002, its own root directory) |
| Supervisor lock | `home/.updraft-worker.lock`, taken as 1001 | `home/.updraft-worker.lock`, taken as 1002 |
| Session scratch dir, tool socket | owned by 1001, 0700 / 0600 | owned by 1002, 0700 / 0600 |
| Sign-in listener | port 8081, runs as 1001, `/claude-login` only | port 8082, runs as 1002, `/codex-login` only |

Claude's paths, UID, lock and port stay exactly as they are, so a Claude-only VM on the new image
behaves byte for byte as before, and rolling the image back changes nothing for Claude.

The two trees are siblings, not nested: neither home is under the other's parent, and each local
parent denies traversal to every other UID before any NFS request is made (the same reason the
Claude parent is local today: an EFS access point replaces the client's UID, so the NFS root's mode
alone proves nothing). The EFS access points have different root directories, so even root mounting
one cannot see the other's files through it.

### Supervisor and worker changes

- `policy.mjs` `loadConfig`: `codexUid`, `codexGid` and `codexHome` come with `codex` and
  `codexAuthModule`, or Codex is refused. All three identities (job, Claude, Codex) must differ in
  both UID and GID, each `>= 1000`; `codexHome` must be canonical, private to `codexUid`, with a
  private local parent owned by `codexUid`, and disjoint from `credentialHome` and `workRoot` in both
  directions. A config naming `codex` without its own identity is refused whole (the worker does not
  start), so an older `/etc/updraft-native-worker.json` cannot silently run Codex as 1001.
  `install.sh` writes all five Codex keys together.
- `codexEnv(c)` uses `c.codexHome`. Every Codex `startAs`/`runAs`/`captureAs`, the session directory,
  `removeAs`, `checkCodexHome` and the tool socket owner use `codexUid`.
- The supervisor takes **one lock per home**, each as that home's identity (`adoptLock` unchanged per
  file). A second supervisor on the same Codex storage cannot start, as for Claude. Codex's lock is
  taken only when Codex is configured.
- `mount-home.sh`: `--ephemeral` mounts both tmpfs parents (Codex's only when the image installs it);
  the EFS form gains an optional third argument, Codex's access point id. `assertEphemeralHome` and
  `assertEfsMount` check both homes.
- **Leftover Codex login in Claude's home.** A persistent worker that signed in to Codex before the
  split has `<credential home>/codex/auth.json`, owned by 1001. The supervisor never reads or moves
  it (no credential copying). If `<credential home>/codex` exists it refuses to serve Codex, with a
  fixed reason telling the operator to run `codex logout` as `updraft-claude` with the old
  `CODEX_HOME` and remove the directory, then sign in again as `updraft-codex`. Claude keeps working.
  Cloud's disposable sessions start on an empty tmpfs and never hit this.
- `install.sh` creates `updraft-codex` (1002) when the image installs Codex and records
  `codexUid`/`codexGid`/`codexHome` in the worker config. `storage.yaml` gains the Codex access point
  and its IAM statement.
- **Sign-in listeners.** `browser-login.mjs` runs one process per provider, each as its own CLI's
  UID: Claude's on 8081 as today, Codex's on 8082. Cloud's grant (`browser-login.ts`) is scoped to
  the provider's port, so a Claude sign-in grant cannot open the Codex flow and the reverse. The
  frames check the port they were granted (`claudeLoginFrame.ts`: 8081, `codexLoginFrame.ts`: 8082).
  A Codex VM on an image from before this split listens on 8081, and such a session may still be
  live after the deploy. So Codex's grant port is the session image's, from its capability record:
  the image build records `codexLoginPort: 8082` beside `codex: true` only after the smoke check
  reached 8082, and a record without it means 8081. That grant is flagged `legacyPort`, and the
  Codex frame accepts 8081 only with that flag.
  To verify live: the MicroVM application ingress serves a second port to a port-scoped token.
  Fallback if it does not: one root-owned front on 8081 that routes `/claude-login` and
  `/codex-login` to per-UID listeners on private Unix sockets.
- **Local reach to the privileged ports.** Both CLIs have outbound network (they must reach their
  providers). The boot-time packet filter (`login-ports.mjs`, its own nftables table
  `updraft_login_ports`) drops connections from the job's, Claude's and Codex's UIDs (1000, 1001
  and 1002) over loopback to 9000, 8081 and 8082, so a compromised CLI cannot drive the other
  provider's sign-in listener or the lifecycle hook. It names those UIDs rather than dropping every
  UID but root: the MicroVM gateway's forwarder delivers the browser's connection, and Lambda's
  lifecycle calls, over loopback as a non-root user that is not one of the worker's processes
  (seen on a real VM: with "every UID but root", the guard dropped every sign-in connection and
  lifecycle call). Every non-root process the worker starts runs as one of the three UIDs. `hooks.mjs` installs and lists it back before mounting storage or starting the service,
  either listener or any CLI process, whether or not jobs run with agent isolation; it is never
  removed while the VM lives. Once the listeners are up, and before the worker registers (so before
  any assignment), the boot proves it: root reaches each listener, and the job's, Claude's and
  Codex's UIDs are each refused on every listening port, on loopback and the VM's own addresses.
  Any failure fails the boot, so the worker never registers. The runner's per-job filter
  (`isolation.mjs`) keeps the same rules, in its own table: on a native worker it drops the same
  three UIDs on 9000, 8081 and 8082, which the root dispatcher passes it
  (`UPDRAFT_NATIVE_GUARD_UIDS`; a job without them is not started), and every UID but root on the
  credential endpoints. That table outlives the job, so with "every UID but root" on these ports
  the first job would end sign-in and the lifecycle calls for the rest of the VM's life.
  The image build's Claude smoke check tests this on a real VM: its signed-out worker
  (`smoke: 'job-filter'` in the run hook, accepted only on a disposable Cloud session) installs
  the per-job table with the same code the runner uses (`nativeJobFilter` in `native-config.mjs`)
  before its sign-in listener, so the boot's proof runs with both tables in place. The smoke then
  signs in through the gateway and stops the worker, and requires the worker's log to record the
  terminate hook arriving after the filter. A version that fails either is never recorded.

### Threat model

Assets: Claude's login (`home/.claude/.credentials.json`), the ChatGPT login (`auth.json`), the job's
broker token and GitHub token, and the API keys of agents not on a subscription.

| Actor | Runs as | Before the split | After the split |
| --- | --- | --- | --- |
| Repository code, tests, a model's `updraft.exec` command | 1000 in bubblewrap: no credential homes mounted, own PID/mount/user/network namespaces, registry proxy only | reaches neither login | reaches neither login (unchanged) |
| A CLI that escapes its restrictions (a built-in tool a new release turns on, an RCE in the CLI or its MCP client) | its credential UID, outside the sandbox, with network | reaches **both** logins | reaches only its own login |
| That CLI trying the other CLI's process | 1001 vs 1002 | same UID: `/proc/<pid>/environ`, `fd`, `root`, `ptrace` all allowed | different UID, `no_new_privs`, cleared groups: denied by the kernel |
| That CLI trying the other's tool socket | | same owner | 0600 socket of the other UID, in a root 0711 directory: `connect` refused |
| That CLI trying the other's sign-in listener | | one listener | loopback drop for UIDs 1000, 1001 and 1002 on 8081/8082 |
| Root, the kernel, the image, the official CLIs as shipped | | trusted | trusted |

**What sharing a VM gives up, and is accepted.** Separate VMs put a hypervisor between the two logins.
A shared VM puts the Linux kernel between them: a CLI breakout **plus** a local privilege escalation
to root reaches both logins (and every other secret on the VM, as it does on today's VMs). The
mitigations are what the supervisor already applies to each CLI (`no_new_privs`, `--pdeathsig`,
cleared supplementary groups, no shell or built-in tools) plus one to add: the image build lists the
setuid and setgid binaries and fails if any is executable by 1001 or 1002 beyond an allowlist. A tenant's two logins are both that tenant's, so co-residency never
crosses tenants: one VM per installation, never shared between installations.

Unchanged and still true: no Updraft process reads either login; CLI stderr is never relayed; each
CLI's environment is fixed (`claudeEnv`, `codexEnv`), so no key, CA or endpoint override reaches it.

### Security check (CI job "native worker credential isolation")

`security-check.mjs` already runs the real supervisor, MCP bridge, UIDs and bubblewrap with synthetic
CLIs. It gains a third identity and two homes, each with its own synthetic login, and proves:

1. Every existing repository-code attack against **each** home fails (direct read, the supervisor's
   `/proc/<pid>/root`, a symlink, a Node subprocess, the environment).
2. As 1001: reading the Codex home and `auth.json`, listing its parent, and `ln -s`/`cp` from it all
   fail with `EACCES`; as 1002, the same against Claude's home and `.credentials.json`.
3. **From inside a CLI.** The synthetic Claude CLI, on a test directive, tries to read Codex's login,
   open `/proc/<codex pid>/environ` and `/proc/<codex pid>/root/…`, and connect to a live Codex
   session's tool socket; the synthetic Codex CLI does the same against Claude. Each attempt is
   reported by the stand-in and must have failed. This is the "breakout" row of the threat model.
4. A live Codex session's tool socket and scratch directory are owned by 1002, mode 0600/0700;
   Claude's by 1001.
5. Two locks: a second supervisor on the same Codex home cannot start while Claude's is free, and the
   other way round; a linked or foreign-owned lock in either home is refused.
6. `loadConfig` refuses: Codex without its own identity; `codexUid` equal to `claudeUid` or
   `workerUid` (and the GIDs); `codexHome` inside, equal to or containing `credentialHome` or
   `workRoot`; a Codex parent not private to `codexUid`.
7. A leftover `<credential home>/codex` stops Codex with its fixed reason and leaves the directory
   untouched; Claude still runs.
8. Loopback connections from 1000, 1001 and 1002 to 8081, 8082 and 9000 are dropped from boot, before
   any CLI starts (`login-ports.mjs`): every boot installs the table, lists it back and proves the
   refusal with real connections as each UID, or fails. The image build's smoke check boots a real
   VM, so a version whose guard does not hold is never recorded. Its rules, order and failure paths
   are unit-tested (`native-login-ports.test.mjs`). `security-check.mjs` does not install
   nftables.
9. One supervisor serves both: a Claude session and a Codex session each start only their own CLI,
   as their own UID, with their own login checked before each. (The supervisor runs one session at
   a time, so a CLI never runs beside the other's session; what does run beside it is the other's
   sign-in listener, which item 3 stands in for with a live process of the other identity.)

The CI job must pass before the image build records the capability below.

## Cloud

### Session model: one session per installation

**Choice:** the installation's existing Claude session record becomes its subscription session. The
alternative, keeping `CLAUDE_SESSION` and `CODEX_SESSION` both bound to one VM generation, needs every
seal, bind, readiness change and capacity lease written to two rows atomically and gives two worker
rows one VM. One row avoids all of that, and reusing Claude's keys means nothing is migrated.

- Session row `TENANT#<id>` / `CLAUDE_SESSION`, worker `managed-<id>`, its `WORKER`, `MODE`, `QUEUE#`
  rows: kept. The session gains `logins: ['claude', 'codex']`, written when the session is requested
  on an image that can hold both. A row without `logins` (every live session at deploy time) holds
  Claude only and is treated exactly as today.
- The run hook payload's `cloud` settings gain `logins: ['claude','codex']`; a payload with
  `provider: "codex"` (a Codex-only VM) or with neither (Claude-only) keeps its meaning, so VMs started
  before the deploy keep working on the new image and old images keep working with old payloads.
- Capacity (`CLAUDE_CAPACITY`): a shared session is one VM and one lease, accounted in the original
  fields (`seconds`, `tenants`, `launches`, `tenantLaunches`), against the same `NATIVE_MANAGED_*`
  limits. The Codex fields stay for Codex-only leases until those drain, then go unused. One
  consequence worth stating: an installation that ran both sessions used two concurrent slots and
  two runtime budgets; on a shared VM it uses one.
- Lifetime and idle: one VM, one eight-hour ceiling, one idle deadline. Work of either provider is
  work (`lastWorkAt`); a sign-in is not. The console shows the effective expiry (the earlier of idle
  and lifetime) once for the session, since both logins end with the VM.

### Two logins, each with its own state

- The worker reports both: `auth` stays Claude's state (so existing readers keep their meaning) and a
  new `logins: { claude, codex }` field carries each, every one from the existing fixed set
  (`connected`, `auth-required`, `expired`, `unavailable`). The Worker row stores the same.
- Each login is signed in from its own card and listener, independently. Signing in to Codex on a VM
  where Claude is connected does not restart the VM, and the reverse. Re-signing an expired login
  runs in place where the CLI allows it (Codex's listener today starts only from `login_required`;
  it would also start from `expired`, and Claude's the same); the VM is restarted only for the existing reasons (worker lost,
  image revoked, an explicit reconnect, which needs both logins again).
- A job records which logins it uses: `native: { workerId, logins: ['claude','codex'] }`. Absent: the
  provider of the worker id, as today.
- **A job waits only for the logins it uses.** Launch parks it when any of them is not connected;
  the waiting release starts it when all of them are. A Claude-only job on a shared VM runs while
  Codex is signed out. Assignment (`control.ts`) gives a job to a worker only when its logins are all
  connected; a heartbeat cancels a running job only when one of **its** logins stops being connected.
  A queued job whose login dropped after queueing holds the queue, as a signed-out worker does today
  (rare; noted, not solved here).
- Waiting records use Claude's keys (`CLAUDE_WAIT#`, salt `claude-wait`) with `logins` beside them.
  The release step also scans `CODEX_WAIT#` for jobs parked before the deploy and starts them on the
  shared session once Codex is connected, so none is stranded.
- One notice per job, naming what is missing: "Codex needs you to sign in with ChatGPT" /
  "Claude needs you to sign in" / "This job uses your Claude and ChatGPT subscriptions; sign in to
  both", linking the connection page. Timeline codes stay `claude_…` and `codex_…` per login; a
  session retirement is recorded once, as `claude_session_<reason>` (the session's key).

### Dispatch

In `cloud/server/src/jobs/launch.ts`, with `claudeTakes` from the routing change:

1. For a delivery, decide each provider on its own: Claude's subscription takes it when `claudeTakes`
   says so (the workflow needs `ANTHROPIC_API_KEY`); Codex's takes it when the workflow needs
   `CODEX_API_KEY`, the trigger is on the ChatGPT page and Codex routing is on.
2. If **either** takes it, the job goes to the shared worker `managed-<id>` with `logins` = the
   providers that took it. Otherwise the API-key path, as before.
3. The routes are no longer exclusive, so `claudeTakes`' `codexHeld` exclusion goes (a trigger on
   both pages is on both subscriptions), and "a trigger taken by one subscription is not offered on
   the other's page" is dropped. The failure rule stays: if either provider's routing cannot be read
   for a delivery that provider could take, the delivery fails retryably; nothing falls back to an
   API key.
4. Pinned work (a revision, a CI fix, a console retry) inherits its origin's `logins` and worker.
   Origins on `managed-codex-<id>` move to `managed-<id>` with `logins: ["codex"]`: no new work goes
   to a Codex-only VM, so it runs on the same ChatGPT subscription on the shared VM, never on an API
   key.
5. **Keys.** The launcher records `agentKeys` without the key of every provider in `logins`, and the
   broker (`jobAgentKeys`) drops them again from `job.native.logins` (falling back to the worker id's
   provider for older jobs). The keys of agents not on a subscription stay BYOK.
6. **Worker side.** The poll response carries the job's `logins` beside `egress`. The root dispatcher
   (`cloud.mjs`) intersects them with the logins its run hook declared and passes the result to the
   runner as `UPDRAFT_NATIVE_PROVIDERS` (root-owned, never from the job or the repository).
   `nativeConfig` moves every enabled profile of each listed provider to the native runtime, and
   refuses a listed provider with no enabled profile. Unlisted agents keep their sandbox and key.
   The worker's single slot (`maxConcurrent: 1`, one capacity group) still serializes the two CLIs
   within the run.

### Console

One page, *Subscriptions* (`/installations/<id>/subscriptions`; `/claude` and `/codex` redirect to
it), as issue #123 planned: one session status (starting, running until, offline) and a card per
account (Claude, ChatGPT), each with its own state, its own Sign in button opening its own private
frame, and its own routing choices (Claude's every-workflow / pick-list from the routing change;
Codex's pick list). Starting the VM is one action shared by both cards. Agent keys, readiness
fixes and waiting notices link here. A waiting notice's `?request=` is looked up by both cards; the
page says the request is missing only when neither has it. Where the live session was started
before it could hold ChatGPT (`sessionHoldsLogin: false`), the ChatGPT card says so and its
*Reconnect ChatGPT* restarts the session (the next one holds both, and Claude is signed in again
too); it is disabled while that session has active, settling or queued work (`restartBlocked`).

## Rollout

1. **Image.** Ship the UID split, both listeners and the packet filter. The image build runs the
   shared smoke check (both CLIs start, each as its own UID, both login routes answer on their own
   ports) and only then records `logins: true` in the image's capability record
   (`NATIVE_IMAGE#<version>` / `CAPABILITIES`, beside `codex: true`). It reads the record and puts
   it back with `logins` added, conditional on it being unchanged, so the deploy role needs only
   `dynamodb:GetItem` and `dynamodb:PutItem` there, as for the Codex record. Old payloads still produce
   Claude-only and Codex-only VMs on this image.
2. **Backend.** Codex on a subscription runs only on a shared session, and only where the deployed
   image has `logins: true`. The Codex-only session path is removed (review decision 2): no new
   `CODEX_SESSION` is requested, and no new work is dispatched to `managed-codex-<id>`. The deploy
   still retires nothing:
   - a live Claude session without `logins` keeps serving Claude until it ends (at most eight hours);
     the ChatGPT card on that installation says the next session will hold both logins, and its
     *Reconnect ChatGPT* uses the existing idle-only restart fence (never with active, settling or
     queued work);
   - a live Codex-only session is left to end on its own idle or lifetime deadline. Cleanup, capacity
     settlement and retirement still read `CODEX_SESSION` rows and Codex leases so it ends cleanly,
     and its pinned work moves to the shared worker (Dispatch, point 4). That drain code goes once no
     Codex lease remains.
3. **Docs.** `codex-subscription.md` ("Separate home", "Cloud", "Keys", "Still to do"), the native
   worker README and CLOUD.md, and the readiness checklist (`codex-subscription` becomes a login of
   the subscription session).

## Rollback

- **Image** (`ManagedClaudeImageVersion` back to a version without `logins: true`): new sessions are
  Claude-only, and Codex on the ChatGPT plan is unavailable (a ChatGPT-plan trigger is refused as
  `native_worker_unavailable`, never run on an API key) until an image with the split is deployed
  again. Live shared VMs keep running until they end.
- **Backend** (to before this change): the old control endpoint refuses heartbeats with the unknown
  `logins` field, so shared VMs stop polling, are fenced and retired as `worker-lost`; their logins
  end with them (tmpfs) and owners sign in again. This fails closed: no job moves to an API key
  because of the rollback. Jobs running on a shared VM at that moment are cancelled. Waiting records
  with `logins` are read by the old code as Claude waits and re-routed by the old rules (Claude first,
  a Codex reviewer on its key, as before this change). Roll the backend back when shared VMs are idle
  where possible.
- **Persistent operator worker**: the Codex access point is additive; removing it from the run hook
  leaves Claude as it was. The old nested Codex login is never restored: sign in again.

## Not in this change

- Proving any of this against a real Claude or ChatGPT account (the live checklists in
  [codex-subscription.md](codex-subscription.md) and [issue-123](issue-123/README.md) still apply,
  plus: one real job implementing on one subscription and reviewing on the other, with neither API key
  anywhere in it).
- Head-of-line blocking in a worker's queue when a queued job's login drops.
- A seccomp or LSM profile for the CLI identities beyond `no_new_privs` and the packet filter.

## Review decisions (2026-12-08)

1. **Second ingress port: yes.** A port-scoped MicroVM token reaches a second application port, so
   Codex's sign-in listener is on 8082 with its own grant. No root front.
2. **The Codex-only session path goes now.** No transition release; see Rollout and Rollback.
3. **Re-sign in place.** An expired login is signed in again on the running VM, for both CLIs; the
   other login and the VM are untouched.
