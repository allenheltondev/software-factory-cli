import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { createGitFixture, type GitFixture } from '../../test/git-fixtures.js';
import { insertQueuedJob } from '../../test/queue-fixtures.js';
import { ReviewLoopApiStubs } from '../../test/review-loop-api-stubs.js';
import { publishCommand } from '../commands/publish.js';
import { fakeContext } from '../commands/fakes.js';
import { configSchema, type UpdraftConfig, type UpdraftConfigInput } from '../config/schema.js';
import { openDatabase, type Db } from '../db/database.js';
import { getPublication } from '../db/publications.js';
import { getPublishSetting, syncPublishSettings } from '../db/publish-settings.js';
import { getJob, getRun } from '../db/queue.js';
import { GitError, runGit, type GitOptions } from '../git/git.js';
import { jobBranchName, jobWorktreePath, prepareJobWorktree } from '../git/worktree.js';
import {
  GitHubError,
  type CreatePullRequestInput,
  type GitHubApi,
  type GitHubIssueComment,
  type GitHubPullRequest,
} from '../github/api.js';
import { GitHubAppError } from '../github/app-auth.js';
import { createUserPublisher } from '../github/publisher.js';
import type { UpdraftPaths } from '../paths.js';
import type { RepoRef, RunOutcome } from '../types.js';
import { createLogger, silentLogger } from '../util/log.js';
import { summarizeRun } from '../worker/run-summary.js';
import {
  createPublisher,
  PUBLISH_ATTEMPT_SECONDS,
  PUBLISH_LEASE_SECONDS,
  publicationMarker,
  publishGitEnv,
  publishRun,
  redactSecret,
  renderPrBody,
  type PublishDeps,
  type RunGit,
} from './publish.js';

const REPO_ID = 42;
const FULL = 'octo/widgets';
const TOKEN = 'ghp_SECRETtoken0123456789';
const T0 = Date.parse('2026-11-17T12:00:00.000Z');

/** GitHub's side of publication, in memory. Optionally checks that a PR's head is on the bare remote. */
class FakePublishApi extends ReviewLoopApiStubs implements GitHubApi {
  pulls: Array<GitHubPullRequest & { title: string }> = [];
  comments: GitHubIssueComment[] = [];
  readonly calls: string[] = [];
  draftsRefused = false;
  /** Errors to throw on the next call of a method (consumed once). */
  failNext: Partial<Record<'createPullRequest' | 'createIssueComment' | 'listIssueComments' | 'listPullRequestsForHead', GitHubError>> = {};
  /** Create the PR, then fail as if the response was lost. */
  loseNextPullResponse = false;
  private nextId = 1;

  constructor(private readonly remoteHas?: (branch: string) => boolean) {
    super();
  }

  private maybeFail(name: keyof FakePublishApi['failNext']): void {
    const err = this.failNext[name];
    if (err) {
      delete this.failNext[name];
      throw err;
    }
  }

  async getViewer() {
    return { login: 'allen', id: 1 };
  }
  async getWorkerIdentity() {
    return { kind: 'user' as const, login: 'allen', id: 1 };
  }
  async listUserRepos(): Promise<never[]> {
    return [];
  }
  async getRepo(): Promise<never> {
    throw new Error('not used');
  }
  async listLabels(): Promise<never[]> {
    return [];
  }
  async listIssueEvents(): Promise<never> {
    throw new Error('not used');
  }
  async getIssue(): Promise<never> {
    throw new Error('not used');
  }
  async listEventsForIssue(): Promise<never[]> {
    return [];
  }
  async getIssueBodyEdit(): Promise<never> {
    throw new Error('not used');
  }
  async listPullRequestUpdates(): Promise<never> {
    throw new Error('not used');
  }
  async getPullRequestReviews(): Promise<never> {
    throw new Error('not used');
  }

  async listPullRequestsForHead(repo: RepoRef, opts: { headOwner: string; head: string }) {
    this.calls.push(`listPulls ${repo.id} ${opts.headOwner}:${opts.head}`);
    this.maybeFail('listPullRequestsForHead');
    return this.pulls.filter((p) => opts.headOwner === 'octo' && p.headRef === opts.head).reverse();
  }

  async createPullRequest(repo: RepoRef, input: CreatePullRequestInput) {
    this.calls.push(`createPull ${repo.id} ${input.head} -> ${input.base} draft=${input.draft}`);
    this.maybeFail('createPullRequest');
    if (input.draft && this.draftsRefused) {
      throw new GitHubError(
        `POST /repositories/${repo.id}/pulls failed: 422 Validation Failed: Draft pull requests are not supported in this repository.`,
        422,
      );
    }
    if (this.remoteHas && !this.remoteHas(input.head)) {
      throw new GitHubError(`POST /repositories/${repo.id}/pulls failed: 422 Validation Failed: head invalid`, 422);
    }
    if (this.pulls.some((p) => p.headRef === input.head && p.state === 'open')) {
      throw new GitHubError(`POST /repositories/${repo.id}/pulls failed: 422 A pull request already exists`, 422);
    }
    const number = 100 + this.pulls.length;
    const opener = await this.getWorkerIdentity();
    const pr = {
      number,
      htmlUrl: `https://github.com/${FULL}/pull/${number}`,
      state: 'open' as const,
      draft: input.draft,
      merged: false,
      headRef: input.head,
      headRepoId: REPO_ID,
      baseRef: input.base,
      body: input.body,
      title: input.title,
      author: opener.login,
      authorId: opener.id,
    };
    this.pulls.push(pr);
    if (this.loseNextPullResponse) {
      this.loseNextPullResponse = false;
      throw new GitHubError('POST /repositories/42/pulls: network error: socket hang up', 0);
    }
    return pr;
  }

  async listIssueComments(repo: RepoRef, issue: number) {
    this.calls.push(`listComments ${repo.id} #${issue}`);
    this.maybeFail('listIssueComments');
    return [...this.comments];
  }

  async createIssueComment(repo: RepoRef, issue: number, body: string) {
    this.calls.push(`createComment ${repo.id} #${issue}`);
    this.maybeFail('createIssueComment');
    const id = this.nextId++;
    const c = { id, htmlUrl: `https://github.com/${FULL}/issues/${issue}#issuecomment-${id}`, body, user: 'allen' };
    this.comments.push(c);
    return c;
  }

  async updateIssueComment(repo: RepoRef, commentId: number, body: string) {
    this.calls.push(`updateComment ${repo.id} ${commentId}`);
    const c = this.comments.find((x) => x.id === commentId);
    if (!c) throw new GitHubError('comment not found', 404);
    c.body = body;
    return c;
  }

  get creates(): string[] {
    return this.calls.filter((c) => c.startsWith('create'));
  }
}

const fixtures: GitFixture[] = [];
const dbs: Db[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
  for (const f of fixtures.splice(0)) f.cleanup();
});

function makeConfig(f: GitFixture, repoOver: Record<string, unknown> = {}, over: Partial<UpdraftConfigInput> = {}): UpdraftConfig {
  return configSchema.parse({
    version: 1,
    execution: { mode: 'live' },
    dispatch: { allowedActors: ['allen'] },
    agents: { claude: {} },
    pools: { general: { agents: ['claude'] } },
    actions: { 'implement-issue': { prompt: './prompt.md', output: 'local-branch' } },
    repositories: {
      [FULL]: {
        id: REPO_ID,
        checkoutPath: f.clone,
        remote: 'origin',
        baseBranch: 'main',
        publish: 'draft-pr',
        notifications: 'verbose',
        workflows: [{ trigger: { event: 'issue.labeled', label: 'updraft:ready' }, action: 'implement-issue', pool: 'general' }],
        ...repoOver,
      },
    },
    ...over,
  });
}

function makePaths(root: string): UpdraftPaths {
  const dataDir = join(root, 'updraft state');
  const logDir = join(dataDir, 'logs');
  return {
    configFile: join(root, 'cfg', 'config.yaml'),
    configDir: join(root, 'cfg'),
    dataDir,
    dbFile: join(dataDir, 'state.db'),
    logDir,
    runsDir: join(logDir, 'runs'),
  };
}

interface Scenario {
  f: GitFixture;
  db: Db;
  paths: UpdraftPaths;
  runId: string;
  jobId: string;
  branch: string;
  localSha: string;
  logPath: string;
}

/**
 * A finished live run: the job's worktree prepared from the fixture clone, `commits` commits made
 * on the job branch (as an agent would), its summary stored, and the run closed with `outcome`.
 */
async function scenario(o: { commits?: number; outcome?: RunOutcome; db?: Db; f?: GitFixture } = {}): Promise<Scenario> {
  const f = o.f ?? createGitFixture(FULL);
  if (!o.f) fixtures.push(f);
  const db = o.db ?? openDatabase(':memory:');
  if (!o.db) dbs.push(db);
  const paths = makePaths(f.root);
  const jobId = insertQueuedJob(db, { repoId: REPO_ID, fullName: FULL, issue: 7 });
  const job = getJob(db, jobId)!;
  const branch = jobBranchName(job, 1);
  const prepared = await prepareJobWorktree({
    checkoutPath: f.clone,
    repoFullName: FULL,
    remote: 'origin',
    baseBranch: 'main',
    branch,
    worktreePath: jobWorktreePath(paths, job, 1),
  });
  for (let i = 0; i < (o.commits ?? 2); i++) {
    writeFileSync(join(prepared.worktreePath, `change-${i}.txt`), `change ${i}\n`);
    f.git(prepared.worktreePath, 'add', '.');
    f.git(prepared.worktreePath, 'commit', '--quiet', '-m', `Add change ${i} for @someone, closes #99`);
  }
  const { summary } = await summarizeRun({
    worktree: prepared.worktreePath,
    branch,
    baseSha: prepared.baseSha,
    lastOutput: ['Implemented the widget.', 'Ping @octocat; ```not a fence``` here.'],
  });
  const runId = `run_${jobId}`;
  const logPath = join(paths.runsDir, runId, 'run.log');
  mkdirSync(join(paths.runsDir, runId), { recursive: true });
  writeFileSync(logPath, 'updraft run\n');
  const at = new Date(T0).toISOString();
  db.prepare(
    `INSERT INTO runs (id, job_id, attempt, pool, agent, checkout_path, log_path, worker_id, lease_expires_at, started_at,
                       execution_started_at, ended_at, outcome, summary)
     VALUES (?, ?, 1, 'general', 'claude', ?, ?, 'wrk_1', ?, ?, ?, ?, ?, ?)`,
  ).run(runId, jobId, prepared.worktreePath, logPath, at, at, at, at, o.outcome ?? 'succeeded', JSON.stringify(summary));
  db.prepare("UPDATE jobs SET status = ?, attempts = 1 WHERE id = ?").run(o.outcome === 'failed' ? 'failed' : 'succeeded', jobId);
  const localSha = f.git(f.clone, 'rev-parse', `refs/heads/${branch}`);
  return { f, db, paths, runId, jobId, branch, localSha, logPath };
}

function remoteSha(s: Scenario, branch = s.branch): string | null {
  const out = s.f.git(s.f.root, 'ls-remote', s.f.remoteDir, `refs/heads/${branch}`);
  return out ? out.split(/\s+/)[0]! : null;
}

interface GitCall {
  args: readonly string[];
  env: NodeJS.ProcessEnv | undefined;
}

/**
 * Real git, recording each call. `fakePushUrl` makes the remote report that push URL; reads of
 * that URL (ls-remote) go to `realUrl` (the fixture's bare remote) so no network is touched.
 */
function recordingGit(o: { fakePushUrl?: string; realUrl?: string; failPushWith?: GitError } = {}): { runGit: RunGit; calls: GitCall[] } {
  const calls: GitCall[] = [];
  return {
    calls,
    runGit: async (args, opts: GitOptions) => {
      calls.push({ args: [...args], env: opts.env });
      if (o.fakePushUrl && args[0] === 'remote' && args[1] === 'get-url') return { stdout: `${o.fakePushUrl}\n`, stderr: '' };
      if (o.failPushWith && args[0] === 'push') throw o.failPushWith;
      const real = o.fakePushUrl && o.realUrl ? args.map((a) => (a === o.fakePushUrl ? o.realUrl! : a)) : args;
      return runGit(real, opts);
    },
  };
}

function deps(s: Scenario, api: GitHubApi, over: Partial<PublishDeps> & { config?: UpdraftConfig } = {}): PublishDeps {
  return {
    db: s.db,
    config: makeConfig(s.f),
    paths: s.paths,
    api,
    log: silentLogger,
    token: async () => TOKEN,
    now: () => T0,
    ...over,
  };
}

describe('publishRun', { timeout: 60_000 }, () => {
  it('refuses to publish a branch that moved after the run ended: its result and verification are about another commit', async () => {
    const s = await scenario();
    // Someone (or a leftover process) commits on the job branch after the run was recorded.
    const worktree = getRun(s.db, s.runId)!.checkoutPath!;
    writeFileSync(join(worktree, 'late.txt'), 'added after the run\n');
    s.f.git(worktree, 'add', '.');
    s.f.git(worktree, 'commit', '--quiet', '-m', 'late change');
    const api = new FakePublishApi((b) => remoteSha(s, b) !== null);
    const r = await publishRun(deps(s, api), s.runId);

    expect(r).toMatchObject({ status: 'failed', retryable: false, error: expect.stringMatching(new RegExp(`not at ${s.localSha.slice(0, 12)} where run ${s.runId} ended`)) });
    expect(remoteSha(s)).toBeNull();
    expect(api.pulls).toEqual([]);
  });

  it('pushes the job branch, opens a draft PR and comments on the issue', async () => {
    const s = await scenario();
    const api = new FakePublishApi((b) => remoteSha(s, b) !== null);
    const r = await publishRun(deps(s, api), s.runId);

    expect(r.status).toBe('published');
    expect(remoteSha(s)).toBe(s.localSha);
    expect(api.pulls).toHaveLength(1);
    const pr = api.pulls[0]!;
    expect(pr).toMatchObject({ draft: true, headRef: s.branch, baseRef: 'main', title: 'Issue 7' });
    expect(pr.body).toMatch(/^Closes #7\n/);
    expect(pr.body).toContain(`Run \`${s.runId}\``);
    expect(pr.body).toMatch(/\*\*Changes:\*\* \d+ files? changed/);
    expect(pr.body).toContain('Implemented the widget.');
    expect(pr.body).toContain(publicationMarker(s.runId));
    expect(pr.body.trimEnd().endsWith(`<!-- updraft-agent: ${s.runId} claude -->`)).toBe(true);
    expect(api.comments).toHaveLength(1);
    expect(api.comments[0]!.body).toContain(pr.htmlUrl);
    expect(api.comments[0]!.body).toContain(publicationMarker(s.runId));

    const pub = getPublication(s.db, s.runId)!;
    expect(pub).toMatchObject({ state: 'published', mode: 'draft-pr', prNumber: pr.number, prUrl: pr.htmlUrl, headSha: s.localSha, baseBranch: 'main', attempts: 1, error: null });
    expect(pub.publishedAt).not.toBeNull();
    expect(s.db.prepare('SELECT outcome FROM runs WHERE id = ?').get(s.runId)).toEqual({ outcome: 'succeeded' });
    const log = readFileSync(s.logPath, 'utf8');
    expect(log).toContain(`publication: opened draft PR #${pr.number}`);
    expect(log).toContain('publication: commented on issue #7');
  });

  it('opens a ready-for-review PR with publish: pr', async () => {
    const s = await scenario();
    const api = new FakePublishApi();
    const r = await publishRun(deps(s, api, { config: makeConfig(s.f, { publish: 'pr' }) }), s.runId);
    expect(r.status).toBe('published');
    expect(api.pulls[0]!.draft).toBe(false);
    expect(getPublication(s.db, s.runId)!.mode).toBe('pr');
  });

  it('never force-pushes or touches the base branch', async () => {
    const s = await scenario();
    const git = recordingGit();
    await publishRun(deps(s, new FakePublishApi(), { runGit: git.runGit }), s.runId);
    const pushes = git.calls.filter((c) => c.args[0] === 'push');
    expect(pushes).toHaveLength(1);
    const push = pushes[0]!.args;
    // The only lease is create-only (empty expected value): it can create the branch, never move it.
    expect(push.filter((a) => /^(-f|--force.*|\+.*)$/.test(a))).toEqual([`--force-with-lease=refs/heads/${s.branch}:`]);
    expect(push.at(-1)).toBe(`${s.localSha}:refs/heads/${s.branch}`);
    expect(push).toContain('--no-verify');
    expect(push.join(' ')).not.toContain('refs/heads/main');
  });

  it('resumes after the PR could not be opened, without pushing or opening anything twice', async () => {
    const s = await scenario();
    const api = new FakePublishApi();
    api.failNext.createPullRequest = new GitHubError('POST /repositories/42/pulls failed: 502 Bad Gateway', 502);
    const git = recordingGit();

    const first = await publishRun(deps(s, api, { runGit: git.runGit }), s.runId);
    expect(first).toMatchObject({ status: 'failed', retryable: true });
    let pub = getPublication(s.db, s.runId)!;
    expect(pub).toMatchObject({ state: 'failed', retryable: true, headSha: s.localSha, prNumber: null });
    expect(pub.nextAttemptAt).toBe(new Date(T0 + 60_000).toISOString());
    expect(remoteSha(s)).toBe(s.localSha);
    expect(readFileSync(s.logPath, 'utf8')).toMatch(/publication: failed: GitHub is unavailable for now/);
    expect((s.db.prepare("SELECT message FROM errors WHERE scope = 'publish'").get() as { message: string }).message).toContain(s.runId);

    const second = await publishRun(deps(s, api, { runGit: git.runGit }), s.runId);
    expect(second.status).toBe('published');
    pub = getPublication(s.db, s.runId)!;
    expect(pub).toMatchObject({ state: 'published', attempts: 2, error: null, retryable: false });
    expect(git.calls.filter((c) => c.args[0] === 'push')).toHaveLength(1);
    expect(api.pulls).toHaveLength(1);
    expect(api.comments).toHaveLength(1);

    // Publishing a published run again changes nothing.
    const callsBefore = api.calls.length;
    const third = await publishRun(deps(s, api), s.runId);
    expect(third).toMatchObject({ status: 'published', already: true });
    expect(api.calls.length).toBe(callsBefore);
  });

  it('finds a PR whose creation response was lost instead of opening a second one', async () => {
    const s = await scenario();
    const api = new FakePublishApi();
    api.loseNextPullResponse = true;
    expect((await publishRun(deps(s, api), s.runId)).status).toBe('failed');
    expect(api.pulls).toHaveLength(1);
    expect((await publishRun(deps(s, api), s.runId)).status).toBe('published');
    expect(api.pulls).toHaveLength(1);
    expect(getPublication(s.db, s.runId)!.prNumber).toBe(api.pulls[0]!.number);
  });

  it('resumes after the comment failed, reusing the recorded PR', async () => {
    const s = await scenario();
    const api = new FakePublishApi();
    api.failNext.createIssueComment = new GitHubError('POST comments: network error: ECONNRESET', 0);
    expect((await publishRun(deps(s, api), s.runId)).status).toBe('failed');
    expect(getPublication(s.db, s.runId)!.prNumber).toBe(100);
    expect((await publishRun(deps(s, api), s.runId)).status).toBe('published');
    expect(api.calls.filter((c) => c.startsWith('listPulls'))).toHaveLength(1);
    expect(api.pulls).toHaveLength(1);
    expect(api.comments).toHaveLength(1);
  });

  it('reuses an existing PR for the head and an existing comment with the marker', async () => {
    const s = await scenario();
    const api = new FakePublishApi();
    api.pulls.push({
      number: 55,
      htmlUrl: `https://github.com/${FULL}/pull/55`,
      state: 'closed',
      draft: true,
      merged: false,
      headRef: s.branch,
      headRepoId: REPO_ID,
      baseRef: 'main',
      body: '',
      title: 'earlier',
    });
    api.comments.push({ id: 9, htmlUrl: 'https://github.com/octo/widgets/issues/7#issuecomment-9', body: `old\n${publicationMarker(s.runId)}`, user: 'allen' });

    const r = await publishRun(deps(s, api), s.runId);
    expect(r.status).toBe('published');
    expect(api.creates).toEqual([]);
    expect(getPublication(s.db, s.runId)).toMatchObject({ prNumber: 55, commentId: 9 });
    expect(readFileSync(s.logPath, 'utf8')).toContain('reusing PR #55 (closed)');
  });

  it('refuses to overwrite a remote branch at a different commit', async () => {
    const s = await scenario();
    const theirs = s.f.pushCommit(s.branch, 'theirs.txt', 'not ours\n');
    const api = new FakePublishApi();
    const r = await publishRun(deps(s, api), s.runId);
    expect(r).toMatchObject({ status: 'failed', retryable: false });
    if (r.status === 'failed') expect(r.error).toMatch(/refusing to overwrite it/);
    expect(remoteSha(s)).toBe(theirs);
    expect(api.creates).toEqual([]);
    expect(getPublication(s.db, s.runId)!.nextAttemptAt).toBeNull();
  });

  it('accepts a remote branch already at the same commit without pushing', async () => {
    const s = await scenario();
    s.f.git(s.f.clone, 'push', '--quiet', 'origin', `refs/heads/${s.branch}:refs/heads/${s.branch}`);
    const git = recordingGit();
    expect((await publishRun(deps(s, new FakePublishApi(), { runGit: git.runGit }), s.runId)).status).toBe('published');
    expect(git.calls.filter((c) => c.args[0] === 'push')).toEqual([]);
  });

  it('fails clearly when GitHub refuses a draft, then publishes as a PR once the config says pr', async () => {
    const s = await scenario();
    const api = new FakePublishApi();
    api.draftsRefused = true;
    const r = await publishRun(deps(s, api), s.runId);
    expect(r).toMatchObject({ status: 'failed', retryable: false });
    if (r.status === 'failed') {
      expect(r.error).toMatch(/refused a draft PR/);
      expect(r.error).toContain(`repositories.${FULL}.publish: pr`);
      expect(r.error).toContain(`updraft publish ${s.runId}`);
    }
    expect(api.pulls).toEqual([]);

    const again = await publishRun(deps(s, api, { config: makeConfig(s.f, { publish: 'pr' }) }), s.runId);
    expect(again.status).toBe('published');
    expect(api.pulls).toHaveLength(1);
    expect(api.pulls[0]!.draft).toBe(false);
    expect(getPublication(s.db, s.runId)).toMatchObject({ mode: 'pr', attempts: 2 });
  });

  it('explains which token scopes are needed when GitHub denies access', async () => {
    const s = await scenario();
    const api = new FakePublishApi();
    api.failNext.createPullRequest = new GitHubError('POST /repositories/42/pulls failed: 403 Resource not accessible by personal access token', 403);
    const r = await publishRun(deps(s, api), s.runId);
    expect(r).toMatchObject({ status: 'failed', retryable: false });
    if (r.status === 'failed') expect(r.error).toMatch(/classic "repo" scope.*Contents, Pull requests and Issues/);
  });

  it('does not publish a failed run, or a repository with publish off', async () => {
    const failed = await scenario({ outcome: 'failed' });
    const api = new FakePublishApi();
    expect((await publishRun(deps(failed, api), failed.runId)).status).toBe('not-eligible');
    expect(getPublication(failed.db, failed.runId)).toBeNull();
    expect(remoteSha(failed)).toBeNull();

    const off = await scenario({ f: failed.f, db: failed.db });
    const r = await publishRun(deps(off, api, { config: makeConfig(off.f, { publish: 'none' }) }), off.runId);
    expect(r).toMatchObject({ status: 'not-eligible' });
    const logOnly = await publishRun(deps(off, api, { config: makeConfig(off.f, {}, { execution: { mode: 'log-only' } }) }), off.runId);
    expect(logOnly).toMatchObject({ status: 'not-eligible', reason: expect.stringMatching(/only in live mode/) });
    expect(remoteSha(off)).toBeNull();
    expect(api.calls).toEqual([]);
  });

  it('skips a run that left no commits', async () => {
    const s = await scenario({ commits: 0 });
    const api = new FakePublishApi();
    const r = await publishRun(deps(s, api), s.runId);
    expect(r.status).toBe('skipped');
    expect(getPublication(s.db, s.runId)).toMatchObject({ state: 'skipped', error: expect.stringMatching(/no commits/) });
    expect(remoteSha(s)).toBeNull();
    expect(api.calls).toEqual([]);
  });

  it('keeps the token out of git arguments, run.log and errors', async () => {
    const s = await scenario();
    const git = recordingGit({ fakePushUrl: 'https://github.com/octo/widgets.git', realUrl: s.f.remoteDir });
    let asked = 0;
    const r = await publishRun(deps(s, new FakePublishApi(), { runGit: git.runGit, token: async () => (asked++, TOKEN) }), s.runId);
    expect(r.status).toBe('published');
    expect(asked).toBe(1);
    for (const c of git.calls) expect(c.args.join(' ')).not.toContain(TOKEN);
    // The token reaches git only as a scoped header in GIT_CONFIG_* variables of network commands.
    const push = git.calls.find((c) => c.args[0] === 'push')!;
    const header = Object.entries(push.env ?? {}).find(([, v]) => typeof v === 'string' && v.startsWith('AUTHORIZATION: basic '));
    expect(header).toBeDefined();
    const idx = header![0].replace('GIT_CONFIG_VALUE_', '');
    expect(push.env![`GIT_CONFIG_KEY_${idx}`]).toBe('http.https://github.com/.extraheader');
    expect(Buffer.from(header![1]!.slice('AUTHORIZATION: basic '.length), 'base64').toString()).toBe(`x-access-token:${TOKEN}`);
    expect(readFileSync(s.logPath, 'utf8')).not.toContain(TOKEN);

    // A failure whose output echoes the token is redacted everywhere it is recorded.
    const s2 = await scenario({ f: s.f, db: s.db });
    const leaky = recordingGit({
      fakePushUrl: 'https://github.com/octo/widgets.git',
      realUrl: s2.f.remoteDir,
      failPushWith: new GitError('git push failed', ['push'], 128, `fatal: unable to access: Authentication failed for ${TOKEN}\n`),
    });
    const failed = await publishRun(deps(s2, new FakePublishApi(), { runGit: leaky.runGit }), s2.runId);
    expect(failed).toMatchObject({ status: 'failed', retryable: false });
    if (failed.status === 'failed') {
      expect(failed.error).not.toContain(TOKEN);
      expect(failed.error).toMatch(/refused for lack of access/);
    }
    expect(getPublication(s2.db, s2.runId)!.error).not.toContain(TOKEN);
    expect(readFileSync(s2.logPath, 'utf8')).not.toContain(TOKEN);
    const errors = (s.db.prepare('SELECT message FROM errors').all() as { message: string }[]).map((e) => e.message).join('\n');
    expect(errors).not.toContain(TOKEN);
  });

  it('does not ask for the token for a non-https remote', async () => {
    const s = await scenario();
    let asked = 0;
    const git = recordingGit();
    await publishRun(deps(s, new FakePublishApi(), { runGit: git.runGit, token: async () => (asked++, TOKEN) }), s.runId);
    expect(asked).toBe(0);
    for (const c of git.calls) expect(JSON.stringify(c.env ?? {})).not.toContain('extraheader');
  });

  it('refuses a push URL that points at another repository', async () => {
    const s = await scenario();
    const git = recordingGit({ fakePushUrl: 'https://github.com/evil/widgets-fork.git' });
    const r = await publishRun(deps(s, new FakePublishApi(), { runGit: git.runGit }), s.runId);
    expect(r).toMatchObject({ status: 'failed', retryable: false });
    if (r.status === 'failed') expect(r.error).toMatch(/does not point at octo\/widgets/);
    expect(git.calls.some((c) => c.args[0] === 'push')).toBe(false);
  });

  it('refuses a remote with more than one push URL, since git would push to all of them', async () => {
    const s = await scenario();
    // A second bare repository laid out as OWNER/NAME.git too, so each URL alone would pass the check.
    const second = join(s.f.root, 'mirror repos', `${FULL}.git`);
    mkdirSync(second, { recursive: true });
    s.f.git(second, 'init', '--bare', '--quiet', '-b', 'main');
    s.f.git(s.f.clone, 'remote', 'set-url', '--add', '--push', 'origin', s.f.remoteDir);
    s.f.git(s.f.clone, 'remote', 'set-url', '--add', '--push', 'origin', second);

    const api = new FakePublishApi();
    const r = await publishRun(deps(s, api), s.runId);
    expect(r).toMatchObject({ status: 'failed', retryable: false });
    if (r.status === 'failed') expect(r.error).toMatch(/remote "origin" has 2 push URLs .*exactly one destination/);
    expect(remoteSha(s)).toBeNull();
    expect(s.f.git(s.f.root, 'ls-remote', second, `refs/heads/${s.branch}`)).toBe('');
    expect(api.calls.filter((c) => c.startsWith('createPr') || c.startsWith('createComment'))).toEqual([]);

    // With a single push URL again, it publishes there.
    s.f.git(s.f.clone, 'config', '--unset-all', 'remote.origin.pushurl');
    expect(await publishRun(deps(s, api), s.runId)).toMatchObject({ status: 'published' });
    expect(remoteSha(s)).toBe(s.localSha);
  });

  it('an attempt that outlived its lease cannot record anything over the attempt that took over', async () => {
    const s = await scenario();
    let t = T0;
    const now = () => t;
    // The first attempt's comment reaches GitHub, but its response is held back past the lease.
    let release!: () => void;
    let reached!: () => void;
    const reachedComment = new Promise<void>((r) => (reached = r));
    const held = new Promise<void>((r) => (release = r));
    class SlowCommentApi extends FakePublishApi {
      private first = true;
      override async createIssueComment(repo: RepoRef, issue: number, body: string) {
        const c = await super.createIssueComment(repo, issue, body);
        if (this.first) {
          this.first = false;
          reached();
          await held;
        }
        return c;
      }
    }
    const api = new SlowCommentApi();
    const first = publishRun(deps(s, api, { now }), s.runId);
    await reachedComment;

    t += (PUBLISH_LEASE_SECONDS + 1) * 1000;
    const second = await publishRun(deps(s, api, { now }), s.runId);
    expect(second).toMatchObject({ status: 'published', already: false });
    // The second attempt found the first attempt's comment by its marker instead of posting another.
    expect(api.comments).toHaveLength(1);
    const owned = getPublication(s.db, s.runId)!;
    expect(owned).toMatchObject({ state: 'published', attempts: 2, commentId: api.comments[0]!.id });

    release();
    const stale = await first;
    expect(stale).toMatchObject({ status: 'busy', reason: expect.stringMatching(/attempt 1 was superseded/) });
    expect(api.comments).toHaveLength(1);
    expect(getPublication(s.db, s.runId)).toEqual(owned);
  });

  it('leaves alone a branch created after the check, even one the push could fast-forward', async () => {
    const s = await scenario();
    const base = s.f.git(s.f.clone, 'rev-parse', 'refs/heads/main');
    let created = false;
    // Right after the absence check, another writer creates the branch at the base commit, an
    // ancestor of the job branch.
    const racing: RunGit = async (args, opts) => {
      const r = await runGit(args, opts);
      if (args[0] === 'ls-remote' && !created) {
        created = true;
        s.f.git(s.f.remoteDir, 'update-ref', `refs/heads/${s.branch}`, base);
      }
      return r;
    };
    const api = new FakePublishApi();
    const r = await publishRun(deps(s, api, { runGit: racing }), s.runId);
    expect(created).toBe(true);
    expect(r).toMatchObject({ status: 'failed', retryable: false });
    if (r.status === 'failed') expect(r.error).toMatch(new RegExp(`is at ${base.slice(0, 12)}, but the job branch is at ${s.localSha.slice(0, 12)}; refusing to overwrite it`));
    expect(remoteSha(s)).toBe(base);
    expect(api.calls.filter((c) => c.startsWith('createPr'))).toEqual([]);
  });

  it('treats the branch appearing at exactly the job commit during the push as already pushed', async () => {
    const s = await scenario();
    let raced = false;
    // A concurrent push of the same run lands the same commit between the check and this push.
    const racing: RunGit = async (args, opts) => {
      const r = await runGit(args, opts);
      if (args[0] === 'ls-remote' && !raced) {
        raced = true;
        s.f.git(s.f.clone, 'push', '--quiet', s.f.remoteDir, `${s.localSha}:refs/heads/${s.branch}`);
      }
      return r;
    };
    const r = await publishRun(deps(s, new FakePublishApi(), { runGit: racing }), s.runId);
    expect(raced).toBe(true);
    expect(r).toMatchObject({ status: 'published' });
    // Git sees the branch already at the pushed commit and reports it up to date.
    expect(remoteSha(s)).toBe(s.localSha);
  });

  it('pushes to the validated URL even if the remote is changed after the check', async () => {
    const s = await scenario();
    const second = join(s.f.root, 'mirror repos', `${FULL}.git`);
    mkdirSync(second, { recursive: true });
    s.f.git(second, 'init', '--bare', '--quiet', '-b', 'main');
    let changed = false;
    // Right after the existence check, add a second push URL and a rewrite of the first to it.
    const runGitAndTamper: RunGit = async (args, opts) => {
      const r = await runGit(args, opts);
      if (args[0] === 'ls-remote' && !changed) {
        changed = true;
        s.f.git(s.f.clone, 'remote', 'set-url', '--add', '--push', 'origin', s.f.remoteDir);
        s.f.git(s.f.clone, 'remote', 'set-url', '--add', '--push', 'origin', second);
        s.f.git(s.f.clone, 'config', `url.${second}.pushInsteadOf`, s.f.remoteDir);
      }
      return r;
    };

    const r = await publishRun(deps(s, new FakePublishApi(), { runGit: runGitAndTamper }), s.runId);
    expect(changed).toBe(true);
    expect(r).toMatchObject({ status: 'published' });
    expect(remoteSha(s)).toBe(s.localSha);
    expect(s.f.git(s.f.root, 'ls-remote', second, `refs/heads/${s.branch}`)).toBe('');
  });

  it('rechecks ownership after a lookup that outlived the lease, before posting', async () => {
    const s = await scenario();
    let t = T0;
    const now = () => t;
    let release!: () => void;
    let reached!: () => void;
    const reachedLookup = new Promise<void>((r) => (reached = r));
    const held = new Promise<void>((r) => (release = r));
    // The first attempt's comment lookup comes back empty, but only after the lease ran out.
    class SlowLookupApi extends FakePublishApi {
      private first = true;
      override async listIssueComments(repo: RepoRef, issue: number) {
        const found = await super.listIssueComments(repo, issue);
        if (this.first) {
          this.first = false;
          reached();
          await held;
        }
        return found;
      }
    }
    const api = new SlowLookupApi();
    const first = publishRun(deps(s, api, { now }), s.runId);
    await reachedLookup;

    t += (PUBLISH_LEASE_SECONDS + 1) * 1000;
    expect(await publishRun(deps(s, api, { now }), s.runId)).toMatchObject({ status: 'published' });
    expect(api.comments).toHaveLength(1);

    release();
    expect(await first).toMatchObject({ status: 'busy', reason: expect.stringMatching(/attempt 1 was superseded/) });
    expect(api.comments).toHaveLength(1);
  });

  it('an attempt past its deadline stops before writing, and is retried later', async () => {
    const s = await scenario();
    let t = T0;
    class SlowPrLookupApi extends FakePublishApi {
      override async listPullRequestsForHead(...a: Parameters<FakePublishApi['listPullRequestsForHead']>) {
        t += (PUBLISH_ATTEMPT_SECONDS + 1) * 1000; // still inside the lease, past the attempt deadline
        return super.listPullRequestsForHead(...a);
      }
    }
    const api = new SlowPrLookupApi();
    const r = await publishRun(deps(s, api, { now: () => t }), s.runId);
    expect(r).toMatchObject({ status: 'failed', retryable: true });
    if (r.status === 'failed') expect(r.error).toMatch(/ran past its 8-minute deadline/);
    expect(api.calls.filter((c) => c.startsWith('createPr') || c.startsWith('createComment'))).toEqual([]);
    expect(getPublication(s.db, s.runId)).toMatchObject({ state: 'failed', retryable: true, nextAttemptAt: expect.any(String) });
  });
});

describe('createPublisher', { timeout: 60_000 }, () => {
  it('retries due transient failures on its own and leaves the rest', async () => {
    const s = await scenario();
    const api = new FakePublishApi();
    api.failNext.createPullRequest = new GitHubError('POST pulls failed: 503', 503);
    let now = T0;
    const publisher = createPublisher(deps(s, api, { now: () => now }));
    await publisher.afterRun(s.runId);
    expect(getPublication(s.db, s.runId)!.state).toBe('failed');

    await publisher.retryDue();
    expect(getPublication(s.db, s.runId)!.state).toBe('failed'); // not due yet
    now = T0 + 61_000;
    await publisher.retryDue();
    expect(getPublication(s.db, s.runId)!.state).toBe('published');
    expect(api.pulls).toHaveLength(1);
  });
});

describe('startup sweep', { timeout: 60_000 }, () => {
  /** Record the publish setting as the CLI would on loading `config` at `at`. */
  const observe = (db: Db, config: UpdraftConfig, at: number) => syncPublishSettings(db, config, () => at);
  const capture = () => {
    const lines: string[] = [];
    const stream = { write: (c: string) => (lines.push(c), true) } as unknown as NodeJS.WritableStream;
    return { log: createLogger({ stream, level: 'debug' }), text: () => lines.join('') };
  };

  it('publishes a succeeded run left without a publication (crash gap) when it ended after publish was enabled', async () => {
    const s = await scenario(); // ended at T0
    const config = makeConfig(s.f);
    observe(s.db, config, T0 - 60_000);
    const api = new FakePublishApi((b) => remoteSha(s, b) !== null);
    const out = capture();
    await createPublisher(deps(s, api, { config, log: out.log })).sweepUnpublished();

    expect(getPublication(s.db, s.runId)).toMatchObject({ state: 'published', mode: 'draft-pr', attempts: 1 });
    expect(remoteSha(s)).toBe(s.localSha);
    expect(api.pulls).toHaveLength(1);
    expect(api.comments).toHaveLength(1);
    expect(readFileSync(s.logPath, 'utf8')).toContain('publication: attempt 1 (draft-pr, startup sweep)');
    expect(out.text()).toMatch(new RegExp(`\\[run:${s.runId}\\] +startup sweep: publishing a succeeded run that has no publication record`));
    expect(out.text()).toMatch(/INFO +\[run:[^\]]+\] +published .*source="startup sweep"/);

    // Running it again changes nothing: the run has a publication record now.
    await createPublisher(deps(s, api, { config })).sweepUnpublished();
    expect(api.creates).toHaveLength(2);
  });

  it('a run that ended at the enable time counts; one that ended before it is never published by surprise', async () => {
    const before = await scenario(); // ended at T0
    const config = makeConfig(before.f);
    observe(before.db, config, T0 + 1);
    const api = new FakePublishApi();
    await createPublisher(deps(before, api, { config })).sweepUnpublished();
    expect(getPublication(before.db, before.runId)).toBeNull();
    expect(remoteSha(before)).toBeNull();
    expect(api.calls).toEqual([]);

    const atEnable = await scenario();
    observe(atEnable.db, makeConfig(atEnable.f, { publish: 'none' }), T0 - 1);
    observe(atEnable.db, makeConfig(atEnable.f), T0);
    await createPublisher(deps(atEnable, new FakePublishApi(), { config: makeConfig(atEnable.f) })).sweepUnpublished();
    expect(getPublication(atEnable.db, atEnable.runId)?.state).toBe('published');
  });

  it('turning publish off and on again resets enabled_at, so runs from before the new enable are skipped', async () => {
    const s = await scenario(); // ended at T0
    const on = makeConfig(s.f);
    const off = makeConfig(s.f, { publish: 'none' });
    observe(s.db, on, T0 - 60_000);
    expect(getPublishSetting(s.db, REPO_ID)).toMatchObject({ mode: 'draft-pr', enabledAt: new Date(T0 - 60_000).toISOString() });
    observe(s.db, off, T0 - 30_000);
    expect(getPublishSetting(s.db, REPO_ID)).toMatchObject({ mode: 'none', enabledAt: null });
    observe(s.db, on, T0 + 30_000);
    expect(getPublishSetting(s.db, REPO_ID)).toMatchObject({ mode: 'draft-pr', enabledAt: new Date(T0 + 30_000).toISOString() });

    const api = new FakePublishApi();
    await createPublisher(deps(s, api, { config: on })).sweepUnpublished();
    expect(getPublication(s.db, s.runId)).toBeNull();
    expect(api.calls).toEqual([]);
  });

  it('switching between draft-pr and pr keeps enabled_at, and the run is published in the current mode', async () => {
    const s = await scenario(); // ended at T0
    observe(s.db, makeConfig(s.f), T0 - 60_000);
    const pr = makeConfig(s.f, { publish: 'pr' });
    expect(observe(s.db, pr, T0 + 30_000)).toEqual([
      { repoId: REPO_ID, repoFullName: FULL, from: 'draft-pr', to: 'pr', enabledAt: new Date(T0 - 60_000).toISOString() },
    ]);
    expect(getPublishSetting(s.db, REPO_ID)).toMatchObject({ mode: 'pr', enabledAt: new Date(T0 - 60_000).toISOString() });
    observe(s.db, makeConfig(s.f), T0 + 40_000);
    observe(s.db, pr, T0 + 50_000);
    expect(getPublishSetting(s.db, REPO_ID)?.enabledAt).toBe(new Date(T0 - 60_000).toISOString());

    const api = new FakePublishApi();
    await createPublisher(deps(s, api, { config: pr })).sweepUnpublished();
    expect(getPublication(s.db, s.runId)).toMatchObject({ state: 'published', mode: 'pr' });
    expect(api.pulls[0]!.draft).toBe(false);
  });

  it('skips runs that are not eligible: failed, no commits, publish off now, not live, not a local-branch action', async () => {
    const failed = await scenario({ outcome: 'failed' });
    const { f, db } = failed;
    const noCommits = await scenario({ f, db, commits: 0 });
    const ok = await scenario({ f, db });
    const config = makeConfig(f);
    observe(db, config, T0 - 60_000);
    const api = new FakePublishApi();

    // Publish is off in the config the worker runs with, even though the record still says on.
    await createPublisher(deps(ok, api, { config: makeConfig(f, { publish: 'none' }) })).sweepUnpublished();
    await createPublisher(deps(ok, api, { config: makeConfig(f, {}, { execution: { mode: 'prepare-only' } }) })).sweepUnpublished();
    await createPublisher(
      deps(ok, api, { config: makeConfig(f, {}, { actions: { 'implement-issue': { prompt: './prompt.md', output: 'log' } } }) }),
    ).sweepUnpublished();
    expect(api.calls).toEqual([]);
    for (const s of [failed, noCommits, ok]) expect(getPublication(db, s.runId)).toBeNull();

    // Once the record says off too, nothing is a candidate any more.
    observe(db, makeConfig(f, { publish: 'none' }), T0 + 1);
    await createPublisher(deps(ok, api, { config })).sweepUnpublished();
    expect(api.calls).toEqual([]);

    // Back on, enabled after these runs ended: still nothing. Only the eligible run, once it counts.
    observe(db, config, T0 + 2);
    await createPublisher(deps(ok, api, { config })).sweepUnpublished();
    expect(api.calls).toEqual([]);
    db.prepare('UPDATE publish_settings SET enabled_at = ?').run(new Date(T0 - 1).toISOString());
    await createPublisher(deps(ok, api, { config })).sweepUnpublished();
    expect(getPublication(db, ok.runId)?.state).toBe('published');
    // The failed and the zero-commit run get no publication record at all (not even "skipped").
    expect(getPublication(db, failed.runId)).toBeNull();
    expect(getPublication(db, noCommits.runId)).toBeNull();
    expect(api.pulls).toHaveLength(1);
  });

  it('leaves published runs and failed publications to the existing retry logic', async () => {
    const done = await scenario();
    const { f, db } = done;
    const refused = await scenario({ f, db });
    const later = await scenario({ f, db });
    const config = makeConfig(f);
    observe(db, config, T0 - 60_000);
    const api = new FakePublishApi();
    expect((await publishRun(deps(done, api, { config }), done.runId)).status).toBe('published');
    api.failNext.createPullRequest = new GitHubError('POST pulls failed: 403 Resource not accessible', 403);
    expect((await publishRun(deps(refused, api, { config }), refused.runId)).status).toBe('failed');
    api.failNext.createPullRequest = new GitHubError('POST pulls failed: 503', 503);
    expect((await publishRun(deps(later, api, { config }), later.runId)).status).toBe('failed');
    const before = api.calls.length;

    await createPublisher(deps(done, api, { config })).sweepUnpublished();
    expect(api.calls.length).toBe(before);
    expect(getPublication(db, done.runId)).toMatchObject({ state: 'published', attempts: 1 });
    expect(getPublication(db, refused.runId)).toMatchObject({ state: 'failed', retryable: false, attempts: 1 });
    expect(getPublication(db, later.runId)).toMatchObject({ state: 'failed', retryable: true, attempts: 1 });
  });

  it('publishes at most the limit, oldest first', async () => {
    const newer = await scenario();
    const { f, db } = newer;
    const older = await scenario({ f, db });
    db.prepare('UPDATE runs SET ended_at = ? WHERE id = ?').run(new Date(T0 - 1_000).toISOString(), older.runId);
    const config = makeConfig(f);
    observe(db, config, T0 - 60_000);
    const out = capture();
    await createPublisher(deps(newer, new FakePublishApi(), { config, log: out.log })).sweepUnpublished(undefined, { limit: 1 });
    expect(getPublication(db, older.runId)?.state).toBe('published');
    expect(getPublication(db, newer.runId)).toBeNull();
    expect(out.text()).toMatch(/startup sweep: limit reached.*unchecked=1/);
  });

  it('does not publish a stranded run whose branch moved before the restart: that commit is not the run\'s', async () => {
    const s = await scenario(); // ended at T0
    const config = makeConfig(s.f);
    observe(s.db, config, T0 - 60_000);
    // Committed on the job branch after the run succeeded and before the worker came back.
    const worktree = getRun(s.db, s.runId)!.checkoutPath!;
    writeFileSync(join(worktree, 'late.txt'), 'added after the run\n');
    s.f.git(worktree, 'add', '.');
    s.f.git(worktree, 'commit', '--quiet', '-m', 'late change');
    const api = new FakePublishApi((b) => remoteSha(s, b) !== null);
    await createPublisher(deps(s, api, { config })).sweepUnpublished();

    expect(remoteSha(s)).toBeNull();
    expect(api.pulls).toEqual([]);
    expect(getPublication(s.db, s.runId)).toMatchObject({ state: 'failed', retryable: false, error: expect.stringMatching(/where run .* ended/) });
  });

  it('leaves a run that does not record the commit it ended on to "updraft publish"', async () => {
    const s = await scenario(); // ended at T0
    const config = makeConfig(s.f);
    observe(s.db, config, T0 - 60_000);
    // A run recorded by a version that did not store the head commit: nothing to hold the push to.
    const summary = { ...getRun(s.db, s.runId)!.summary! };
    delete summary.headSha;
    s.db.prepare('UPDATE runs SET summary = ? WHERE id = ?').run(JSON.stringify(summary), s.runId);
    const api = new FakePublishApi((b) => remoteSha(s, b) !== null);
    const out = capture();
    await createPublisher(deps(s, api, { config, log: out.log })).sweepUnpublished();

    expect(getPublication(s.db, s.runId)).toBeNull();
    expect(remoteSha(s)).toBeNull();
    expect(api.calls).toEqual([]);
    expect(out.text()).toMatch(/does not record the commit it ended on/);
    // Asked for by a person, it is still published.
    expect((await publishRun(deps(s, api, { config }), s.runId)).status).toBe('published');
  });
});

describe('updraft publish', { timeout: 60_000 }, () => {
  it('publishes a succeeded run through the same idempotent path, then reports it as already published', async () => {
    const f = createGitFixture(FULL);
    fixtures.push(f);
    const api = new FakePublishApi();
    const ctx = { ...fakeContext({ api, home: join(f.root, 'home') }), openDb: (file: string) => openDatabase(file) };
    mkdirSync(ctx.paths.configDir, { recursive: true });
    const config = makeConfig(f);
    writeFileSync(ctx.paths.configFile, stringify(config));
    const db = openDatabase(ctx.paths.dbFile);
    const s = await scenario({ f, db });
    // The worker's attempt left the branch pushed but no PR.
    api.failNext.createPullRequest = new GitHubError('POST pulls: network error: ETIMEDOUT', 0);
    await publishRun(deps(s, api, { paths: ctx.paths }), s.runId);
    db.close();

    const git = recordingGit();
    const code = await publishCommand(ctx, s.runId, { fileExists: () => true, token: async () => TOKEN, runGit: git.runGit });
    expect(code).toBe(0);
    expect(ctx.out.text).toMatch(new RegExp(`Published ${s.runId}: draft PR #100 https://github.com/${FULL}/pull/100`));
    expect(git.calls.some((c) => c.args[0] === 'push')).toBe(false);

    const again = await publishCommand(ctx, s.runId, { fileExists: () => true, token: async () => TOKEN });
    expect(again).toBe(0);
    expect(ctx.out.text).toContain(`Already published ${s.runId}`);
    expect(api.pulls).toHaveLength(1);
    expect(api.comments).toHaveLength(1);
  });

  it('refuses a failed run', async () => {
    const f = createGitFixture(FULL);
    fixtures.push(f);
    const ctx = { ...fakeContext({ api: new FakePublishApi(), home: join(f.root, 'home') }), openDb: (file: string) => openDatabase(file) };
    mkdirSync(ctx.paths.configDir, { recursive: true });
    writeFileSync(ctx.paths.configFile, stringify(makeConfig(f)));
    const db = openDatabase(ctx.paths.dbFile);
    const s = await scenario({ f, db, outcome: 'failed' });
    db.close();
    await expect(publishCommand(ctx, s.runId, { fileExists: () => true, token: async () => TOKEN })).rejects.toThrow(/only succeeded runs are published/);
    // Loading the config also recorded when publish was turned on, for the worker's startup sweep.
    const after = openDatabase(ctx.paths.dbFile);
    dbs.push(after);
    expect(getPublishSetting(after, REPO_ID)).toMatchObject({ mode: 'draft-pr', enabledAt: new Date(ctx.now()).toISOString() });
  });
});

describe('helpers', () => {
  it('builds git environment without tracing and with hooks disabled', () => {
    const env = publishGitEnv({
      base: { PATH: '/bin', GIT_TRACE: '1', GIT_CURL_VERBOSE: '1', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'me' },
      pushUrl: 'git@github.com:octo/widgets.git',
      token: TOKEN,
      hooksPath: '/nowhere',
    });
    expect(env.GIT_TRACE).toBeUndefined();
    expect(env.GIT_CURL_VERBOSE).toBeUndefined();
    expect(env).toMatchObject({ GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: '/nowhere' });
    expect(JSON.stringify(env)).not.toContain('extraheader');

    const https = publishGitEnv({ base: {}, pushUrl: 'https://github.com/octo/widgets.git', token: TOKEN, hooksPath: '/nowhere' });
    expect(https).toMatchObject({
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_1: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_1: '',
      GIT_CONFIG_KEY_2: 'http.https://github.com/.extraheader',
    });
  });

  it('redacts the token and its header form', () => {
    const b64 = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
    expect(redactSecret(`a ${TOKEN} b ${b64}`, TOKEN)).toBe('a *** b ***');
  });

  it('fences untrusted text in the PR body so it cannot mention people or close other issues', () => {
    const body = renderPrBody({
      runId: 'run_x',
      issueNumber: 3,
      agent: 'claude',
      commitCount: 1,
      mode: 'pr',
      summary: {
        branch: 'b',
        baseSha: 'abc',
        worktree: '/w',
        commits: ['abc1234 fix @someone closes #9'],
        commitCount: 1,
        filesChanged: 1,
        diffStat: '1 file changed',
        untracked: 0,
        lastOutput: ['done ```` tricky', '<!-- updraft-run: run_other -->'],
        notes: [],
      },
    });
    expect(body.startsWith('Closes #3\n')).toBe(true);
    // The final message is Markdown in a blockquote; its forged marker is broken, the worker's is not.
    expect(body).toContain('> done ```` tricky');
    expect(body).not.toContain('<!-- updraft-run: run_other -->');
    expect(body.match(/<!-- updraft-run: run_x -->/g)).toHaveLength(1);
  });
});

describe('publishRun as a GitHub App (github.app)', { timeout: 60_000 }, () => {
  const APP_TOKEN = 'ghs_16C7e42F292c6912E7710c838347Ae178B4a';
  const HTTPS = `https://github.com/${FULL}.git`;
  const SSH = `git@github.com:${FULL}.git`;

  /** Real git; the clone's remote reports an SSH push URL, and the HTTPS URL is served by the fixture's bare remote. */
  function sshRemoteGit(s: Scenario, o: { failPushWith?: GitError } = {}): { runGit: RunGit; calls: GitCall[] } {
    const calls: GitCall[] = [];
    return {
      calls,
      runGit: async (args, opts: GitOptions) => {
        calls.push({ args: [...args], env: opts.env });
        if (args[0] === 'remote' && args[1] === 'get-url') return { stdout: `${SSH}\n`, stderr: '' };
        if (o.failPushWith && args[0] === 'push') throw o.failPushWith;
        return runGit(args.map((a) => (a === HTTPS ? s.f.remoteDir : a)), opts);
      },
    };
  }

  it('pushes over HTTPS with a token for that repository, in the environment and never in argv, even for an SSH remote', async () => {
    const s = await scenario();
    const git = sshRemoteGit(s);
    const asked: string[] = [];
    const api = new FakePublishApi();
    const r = await publishRun(
      deps(s, api, {
        runGit: git.runGit,
        workerKind: 'app',
        token: async (repoFullName) => {
          asked.push(repoFullName);
          return APP_TOKEN;
        },
      }),
      s.runId,
    );
    expect(r.status).toBe('published');
    expect(remoteSha(s)).toBe(s.localSha);
    // One token, asked for the repository being pushed to.
    expect(asked).toEqual([FULL]);

    const push = git.calls.find((c) => c.args[0] === 'push')!;
    expect(push.args).toContain(HTTPS);
    // Nothing goes to the SSH URL: that would push as the person, with their key.
    for (const c of git.calls) {
      expect(c.args).not.toContain(SSH);
      expect(c.args.join(' ')).not.toContain(APP_TOKEN);
    }
    for (const c of git.calls.filter((x) => ['push', 'ls-remote'].includes(x.args[0]!))) {
      const header = Object.entries(c.env ?? {}).find(([, v]) => typeof v === 'string' && v.startsWith('AUTHORIZATION: basic '));
      expect(header).toBeDefined();
      const idx = header![0].replace('GIT_CONFIG_VALUE_', '');
      expect(c.env![`GIT_CONFIG_KEY_${idx}`]).toBe('http.https://github.com/.extraheader');
      expect(Buffer.from(header![1]!.slice('AUTHORIZATION: basic '.length), 'base64').toString()).toBe(`x-access-token:${APP_TOKEN}`);
    }
    const log = readFileSync(s.logPath, 'utf8');
    expect(log).toContain(`to origin (${HTTPS})`);
    expect(log).not.toContain(APP_TOKEN);
    expect(api.pulls).toHaveLength(1);
  });

  it('still pushes with git\'s own credentials for an SSH remote when no App is configured', async () => {
    const s = await scenario();
    const git = sshRemoteGit(s, { failPushWith: new GitError('git push failed', ['push'], 128, 'ssh: connect to host github.com port 22: Connection timed out\n') });
    let asked = 0;
    // ls-remote of the SSH URL would touch the network; the base branch is configured, so the push is the first network command.
    const r = await publishRun(deps(s, new FakePublishApi(), { runGit: async (args, opts) => (args[0] === 'ls-remote' ? { stdout: '', stderr: '' } : git.runGit(args, opts)), token: async () => (asked++, TOKEN) }), s.runId);
    expect(r.status).toBe('failed');
    expect(asked).toBe(0);
    expect(git.calls.find((c) => c.args[0] === 'push')!.args).toContain(SSH);
  });

  it('redacts an installation token, a JWT and a private key from errors and run.log even when it did not hold them', async () => {
    const s = await scenario();
    const other = 'ghs_anotherInstallationToken0123456789';
    const jwt = 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJpYXQiOjE3MDAwMDAwMDAsImlzcyI6MTIzNDV9.c2lnbmF0dXJlLXNpZ25hdHVyZQ';
    const git = sshRemoteGit(s, {
      failPushWith: new GitError('git push failed', ['push'], 128, `remote: denied ${other} ${jwt} -----BEGIN RSA PRIVATE KEY-----\nMIIEsecret\n-----END RSA PRIVATE KEY-----\nfatal: Authentication failed for ${APP_TOKEN}\n`),
    });
    const r = await publishRun(deps(s, new FakePublishApi(), { runGit: git.runGit, workerKind: 'app', token: async () => APP_TOKEN }), s.runId);
    expect(r.status).toBe('failed');
    const recorded = [
      r.status === 'failed' ? r.error : '',
      getPublication(s.db, s.runId)!.error ?? '',
      readFileSync(s.logPath, 'utf8'),
      (s.db.prepare('SELECT message FROM errors').all() as { message: string }[]).map((e) => e.message).join('\n'),
    ].join('\n');
    for (const secret of [APP_TOKEN, other, jwt, 'MIIEsecret']) expect(recorded).not.toContain(secret);
    expect(redactSecret(`x ${other} y`, null)).toBe('x *** y');
  });

  it('stops retrying, with the App\'s own advice, for a GitHub App problem', async () => {
    const s = await scenario();
    const api = new FakePublishApi();
    api.failNext.createPullRequest = new GitHubAppError('the GitHub App updraft-bot is not installed on octo/widgets. Install it there', 'not-installed');
    const git = sshRemoteGit(s);
    const r = await publishRun(deps(s, api, { runGit: git.runGit, workerKind: 'app', token: async () => APP_TOKEN }), s.runId);
    expect(r).toMatchObject({ status: 'failed', retryable: false, error: 'the GitHub App updraft-bot is not installed on octo/widgets. Install it there' });
    expect(getPublication(s.db, s.runId)!.nextAttemptAt).toBeNull();
  });

  it('retries when GitHub could not be reached for a token', async () => {
    const s = await scenario();
    const git = sshRemoteGit(s);
    const r = await publishRun(
      deps(s, new FakePublishApi(), {
        runGit: git.runGit,
        workerKind: 'app',
        token: async () => {
          throw new GitHubError('POST /app/installations/11/access_tokens: network error: fetch failed', 0);
        },
      }),
      s.runId,
    );
    expect(r).toMatchObject({ status: 'failed', retryable: true });
    expect(git.calls.some((c) => c.args[0] === 'push')).toBe(false);
  });

  it('says which permission is missing when a push changes workflow files', async () => {
    const s = await scenario();
    const git = sshRemoteGit(s, {
      failPushWith: new GitError(
        'git push failed',
        ['push'],
        1,
        // As `git push --porcelain` really reports it: stderr has only git's closing line, and
        // the ref's status, with GitHub's reason, is on stdout.
        "error: failed to push some refs to 'https://github.com/acme/web.git'\n",
        'To https://github.com/acme/web.git\n' +
          '!\tabc:refs/heads/updraft/issue-7\t[remote rejected] (refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission)\n' +
          'Done\n',
      ),
    });
    const r = await publishRun(deps(s, new FakePublishApi(), { runGit: git.runGit, workerKind: 'app', token: async () => APP_TOKEN }), s.runId);
    expect(r).toMatchObject({ status: 'failed', retryable: false });
    if (r.status !== 'failed') return;
    // The cause and the remedy, and GitHub's own words, in the error the status, API and failure comment show.
    expect(r.error).toMatch(/"Workflows" repository permission/);
    expect(r.error).toContain('.github/workflows/ci.yml');
    expect(r.error).toContain('refusing to allow a GitHub App to create or update workflow');
    expect(getPublication(s.db, s.runId)).toMatchObject({ state: 'failed', retryable: false, error: expect.stringContaining('[remote rejected]') });
    // run.log has everything git printed, not its last line alone.
    const log = readFileSync(s.logPath, 'utf8');
    expect(log).toContain('publication: git push failed; its output:');
    expect(log).toContain('failed to push some refs');
    expect(log).toMatch(/publication: {3}! abc:refs\/heads\/updraft\/issue-7 \[remote rejected\] \(refusing to allow a GitHub App/);
  });

  it('gives the token remedy, and names no App or installation, when an OAuth or personal token lacks the workflow scope', async () => {
    for (const who of ['an OAuth App', 'a Personal Access Token']) {
      const s = await scenario();
      const git = sshRemoteGit(s, {
        failPushWith: new GitError(
          'git push failed',
          ['push'],
          1,
          "error: failed to push some refs to 'https://github.com/acme/web.git'\n",
          'To https://github.com/acme/web.git\n' +
            `!\tabc:refs/heads/updraft/issue-7\t[remote rejected] (refusing to allow ${who} to create or update workflow \`.github/workflows/ci.yml\` without \`workflow\` scope)\n` +
            'Done\n',
        ),
      });
      const r = await publishRun(deps(s, new FakePublishApi(), { runGit: git.runGit, workerKind: 'app', token: async () => APP_TOKEN }), s.runId);
      expect(r).toMatchObject({ status: 'failed', retryable: false });
      if (r.status !== 'failed') return;
      expect(r.error).toContain(`refusing to allow ${who} to create or update workflow`);
      expect(r.error).toContain('.github/workflows/ci.yml');
      expect(r.error).toMatch(/"workflow" scope/);
      expect(r.error).toContain('gh auth refresh -h github.com -s workflow');
      // Outside GitHub's own words, nothing about an App, its permission or an installation.
      const ours = r.error.replace(/\(.*\[remote rejected\][^;]*\)\)/, '');
      expect(ours).not.toMatch(/installation|GitHub App|"Workflows"|repository permission/i);
    }
  });

  it('claims only that the push token lacks the Workflows permission, not that the installation does', async () => {
    const s = await scenario();
    const git = sshRemoteGit(s, {
      failPushWith: new GitError('git push failed', ['push'], 1, '', '!\tabc:refs/heads/updraft/issue-7\t[remote rejected] (refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission)\n'),
    });
    const r = await publishRun(deps(s, new FakePublishApi(), { runGit: git.runGit, workerKind: 'app', token: async () => APP_TOKEN }), s.runId);
    if (r.status !== 'failed') throw new Error('expected a failure');
    expect(r.error).toContain('the token used for this push does not have it');
    expect(r.error).not.toMatch(/does not grant/);
    expect(r.error).not.toMatch(/"workflow" scope|gh auth refresh/);
  });

  it('keeps what the remote said when a push is refused, and redacts a token in it', async () => {
    const s = await scenario();
    const git = sshRemoteGit(s, {
      failPushWith: new GitError(
        'git push failed',
        ['push'],
        1,
        `remote: error: GH013: Repository rule violations found for refs/heads/updraft/issue-7.\nremote: - Commits must have verified signatures (${APP_TOKEN}).\nerror: failed to push some refs to 'https://github.com/acme/web.git'\n`,
        'To https://github.com/acme/web.git\n!\tabc:refs/heads/updraft/issue-7\t[remote rejected] (push declined due to repository rule violations)\nDone\n',
      ),
    });
    const r = await publishRun(deps(s, new FakePublishApi(), { runGit: git.runGit, workerKind: 'app', token: async () => APP_TOKEN }), s.runId);
    expect(r).toMatchObject({ status: 'failed', retryable: false });
    if (r.status !== 'failed') return;
    expect(r.error).toContain('GH013: Repository rule violations');
    expect(r.error).toContain('push declined due to repository rule violations');
    expect(r.error).toMatch(/was rejected/);
    const log = readFileSync(s.logPath, 'utf8');
    expect(log).toContain('remote: - Commits must have verified signatures');
    expect(`${r.error}${log}`).not.toContain(APP_TOKEN);
  });
});

describe('publishRun as a person (publishAs user, github.publisher)', { timeout: 60_000 }, () => {
  const APP_TOKEN = 'ghs_appInstallationToken0123456789';
  const USER_TOKEN = 'gho_personUserToken0123456789';
  const HTTPS = `https://github.com/${FULL}.git`;
  const SSH = `git@github.com:${FULL}.git`;

  class AppApi extends FakePublishApi {
    override async getWorkerIdentity() {
      return { kind: 'app' as const, login: 'updraft[bot]', id: 9, appSlug: 'updraft' } as never;
    }
  }
  class PersonApi extends FakePublishApi {
    constructor(
      remoteHas: (b: string) => boolean,
      private readonly who: { login: string; id: number } = { login: 'alice', id: 7 },
      private readonly repo: { id: number; push: boolean } = { id: REPO_ID, push: true },
    ) {
      super(remoteHas);
    }
    override async getWorkerIdentity() {
      return { kind: 'user' as const, ...this.who };
    }
    override async getRepo(): Promise<never> {
      return {
        id: this.repo.id, fullName: FULL, owner: 'octo', name: 'widgets', private: false, archived: false, defaultBranch: 'main', description: null,
        permissions: { admin: false, push: this.repo.push, pull: true },
      } as never;
    }
  }

  function sshRemoteGit(s: Scenario): { runGit: RunGit; calls: GitCall[] } {
    const calls: GitCall[] = [];
    return {
      calls,
      runGit: async (args, opts: GitOptions) => {
        calls.push({ args: [...args], env: opts.env });
        if (args[0] === 'remote' && args[1] === 'get-url') return { stdout: `${SSH}\n`, stderr: '' };
        return runGit(args.map((a) => (a === HTTPS ? s.f.remoteDir : a)), opts);
      },
    };
  }

  const personConfig = (s: Scenario, publisher: { login: string; id?: number } | null = { login: 'alice' }) =>
    makeConfig(s.f, { publishAs: 'user' }, { github: { app: { appId: 1, privateKeyPath: './app.pem' }, ...(publisher ? { publisher } : {}) } });

  async function setup(o: { person?: PersonApi; expected?: { login: string; id?: number } } = {}) {
    const s = await scenario();
    const git = sshRemoteGit(s);
    const app = new AppApi((b) => remoteSha(s, b) !== null);
    const person = o.person ?? new PersonApi((b) => remoteSha(s, b) !== null);
    const appTokens: string[] = [];
    let userTokenReads = 0;
    const publisher = createUserPublisher({
      expected: o.expected ?? { login: 'alice' },
      readToken: async () => (userTokenReads++, USER_TOKEN),
      apiFor: async (t) => {
        expect(t).toBe(USER_TOKEN);
        return person;
      },
    });
    const d = deps(s, app, {
      config: personConfig(s, o.expected ?? { login: 'alice' }),
      runGit: git.runGit,
      workerKind: 'app',
      token: async (r) => (appTokens.push(r), APP_TOKEN),
      publisher,
    });
    return { s, git, app, person, d, appTokens, reads: () => userTokenReads };
  }

  it('pushes and opens the pull request with the person\'s checked sign-in, and leaves the issue comment to the App', async () => {
    const { s, git, app, person, d, appTokens } = await setup();
    const r = await publishRun(d, s.runId);
    expect(r.status).toBe('published');
    expect(remoteSha(s)).toBe(s.localSha);
    // The pull request is the person's; the App opened nothing and was never asked for a push token.
    expect(person.creates.filter((c) => c.startsWith('createPull'))).toHaveLength(1);
    expect(app.creates.filter((c) => c.startsWith('createPull'))).toHaveLength(0);
    expect(appTokens).toEqual([]);
    // Updraft's own notice on the issue stays the App's.
    expect(app.creates.filter((c) => c.startsWith('createComment'))).toHaveLength(1);
    expect(person.creates.filter((c) => c.startsWith('createComment'))).toHaveLength(0);
    // HTTPS with the person's token in the environment, never the SSH key and never in argv.
    const push = git.calls.find((c) => c.args[0] === 'push')!;
    expect(push.args).toContain(HTTPS);
    for (const c of git.calls) {
      expect(c.args).not.toContain(SSH);
      expect(c.args.join(' ')).not.toContain(USER_TOKEN);
    }
    const header = Object.entries(push.env ?? {}).find(([, v]) => typeof v === 'string' && v.startsWith('AUTHORIZATION: basic '))!;
    expect(Buffer.from(header[1]!.slice('AUTHORIZATION: basic '.length), 'base64').toString()).toBe(`x-access-token:${USER_TOKEN}`);
    // Provenance: who published, never the token.
    const pub = getPublication(s.db, s.runId)!;
    expect(pub.publisher).toEqual({ kind: 'user', login: 'alice', id: 7 });
    expect(JSON.stringify(s.db.prepare('SELECT * FROM publications').all())).not.toContain(USER_TOKEN);
    const log = readFileSync(s.logPath, 'utf8');
    expect(log).toContain('publishing as alice (github.publisher, account 7)');
    expect(log).not.toContain(USER_TOKEN);
    // Attribution stays visible, and no claim that an automated review stands in for a person's.
    expect(person.pulls[0]!.body).toContain("Pushed and opened by Updraft's coding agent with the GitHub sign-in of `alice`");
  });

  it('stops for another account\'s sign-in, and does not publish as the App instead', async () => {
    const { s, app, person, d, appTokens } = await setup({ person: undefined, expected: { login: 'alice' } });
    (person as unknown as { who: { login: string; id: number } }).who = { login: 'mallory', id: 66 };
    const r = await publishRun(d, s.runId);
    expect(r).toMatchObject({ status: 'failed', retryable: false, error: expect.stringMatching(/the gh sign-in is mallory .* github\.publisher names alice/) });
    expect(remoteSha(s)).toBeNull();
    expect(app.creates).toEqual([]);
    expect(person.creates).toEqual([]);
    expect(appTokens).toEqual([]);
  });

  it('stops when the account cannot push, or the repository is another one by id', async () => {
    for (const repo of [{ id: REPO_ID, push: false }, { id: 999, push: true }]) {
      const s0 = await setup();
      const person = new PersonApi((b) => remoteSha(s0.s, b) !== null, undefined, repo);
      const { s, app, d, appTokens } = await setup({ person });
      const r = await publishRun(d, s.runId);
      expect(r).toMatchObject({ status: 'failed', retryable: false });
      expect(r.status === 'failed' && r.error).toMatch(repo.push ? /repository 999, not the configured 42/ : /cannot push to octo\/widgets/);
      expect(remoteSha(s)).toBeNull();
      expect(app.creates).toEqual([]);
      expect(appTokens).toEqual([]);
    }
  });

  it('keeps the recorded publisher on a retry: without github.publisher it stops rather than switch to the App', async () => {
    const { s, app, person, d, appTokens } = await setup();
    // The first attempt pushed as the person, then GitHub failed to open the pull request.
    person.failNext.createPullRequest = new GitHubError('POST /repositories/42/pulls failed: 502 Bad Gateway', 502);
    const first = await publishRun(d, s.runId);
    expect(first).toMatchObject({ status: 'failed', retryable: true });
    expect(getPublication(s.db, s.runId)!.publisher).toEqual({ kind: 'user', login: 'alice', id: 7 });
    // Retried by a worker started without github.publisher.
    const r = await publishRun({ ...d, publisher: undefined }, s.runId);
    expect(r).toMatchObject({ status: 'failed', retryable: false, error: expect.stringMatching(/published as alice \(id 7\), but github\.publisher is not configured.*does not switch it to the GitHub App/) });
    // ...and by one whose github.publisher names someone else now.
    const other = createUserPublisher({ expected: { login: 'bob' }, readToken: async () => USER_TOKEN, apiFor: async () => person });
    const r2 = await publishRun({ ...d, publisher: other }, s.runId);
    expect(r2).toMatchObject({ status: 'failed', retryable: false, error: expect.stringMatching(/github\.publisher now names bob; a pull request keeps its publisher/) });
    expect(app.creates.filter((c) => c.startsWith('createPull'))).toHaveLength(0);
    expect(appTokens).toEqual([]);
    // With the person back, the retry opens the pull request as them.
    const r3 = await publishRun(d, s.runId);
    expect(r3.status).toBe('published');
    expect(person.pulls).toHaveLength(1);
  });

  it('adopts its own pull request as the person after a lost response, by account id, base, head repository and run marker', async () => {
    const { s, app, person, d } = await setup();
    person.loseNextPullResponse = true;
    const first = await publishRun(d, s.runId);
    expect(first).toMatchObject({ status: 'failed', retryable: true });
    const r = await publishRun(d, s.runId);
    expect(r.status === 'failed' ? r.error : r.status).toBe('published');
    expect(person.pulls).toHaveLength(1);
    expect(getPublication(s.db, s.runId)!).toMatchObject({ prNumber: person.pulls[0]!.number, publisher: { kind: 'user', login: 'alice', id: 7 } });
    expect(readFileSync(s.logPath, 'utf8')).toContain(`reusing PR #${person.pulls[0]!.number}`);
    expect(app.creates.filter((c) => c.startsWith('createPull'))).toHaveLength(0);
  });

  /** A pull request on the job branch that passes every provenance check for the run; each case changes one thing. */
  const own = (s: Scenario) => ({
    number: 77,
    htmlUrl: `https://github.com/${FULL}/pull/77`,
    state: 'open' as 'open' | 'closed',
    draft: false,
    merged: false,
    headRef: s.branch,
    headRepoId: REPO_ID as number | null,
    baseRef: 'main',
    body: `body\n\n${publicationMarker(s.runId)}`,
    title: 't',
    author: 'alice' as string | null,
    authorId: 7 as number | null,
  });

  it('refuses to adopt a pull request on the job branch that is not this run\'s as the recorded publisher', async () => {
    const cases: Array<[string, (s: Scenario) => ReturnType<typeof own>, RegExp]> = [
      ['another account by the same login', (s) => ({ ...own(s), authorId: 66 }), /opened by alice \(account 66\), not by alice \(account 7\)/],
      ['another account', (s) => ({ ...own(s), author: 'mallory', authorId: 66 }), /opened by mallory \(account 66\)/],
      ['an unknown author', (s) => ({ ...own(s), author: null, authorId: null }), /did not say which account opened it/],
      ['another base', (s) => ({ ...own(s), baseRef: 'release' }), /targets release, not main/],
      ['a deleted head repository', (s) => ({ ...own(s), headRepoId: null }), /head repository is deleted or unknown/],
      ['no run marker', (s) => ({ ...own(s), body: 'opened by hand' }), /does not carry the marker of run/],
      ['another run\'s marker', (s) => ({ ...own(s), body: publicationMarker('run_other0') }), /does not carry the marker of run/],
    ];
    for (const [name, make, why] of cases) {
      const { s, app, person, d } = await setup();
      person.pulls.push(make(s));
      const r = await publishRun(d, s.runId);
      expect(r, name).toMatchObject({ status: 'failed', retryable: false });
      expect(r.status === 'failed' && r.error, name).toMatch(why);
      expect(r.status === 'failed' && r.error, name).toMatch(/refusing to adopt it as this run's publication/);
      // Never recorded as this run's pull request, and nothing opened or commented in its place.
      expect(getPublication(s.db, s.runId)!.prNumber, name).toBeNull();
      expect(person.creates, name).toEqual([]);
      expect(app.creates, name).toEqual([]);
    }
  });

  it('is unblocked by closing the conflicting pull request: an open conflict refuses, the retry after it is closed publishes', async () => {
    const { s, app, person, d } = await setup();
    const stray = { ...own(s), author: 'mallory', authorId: 66, body: 'opened by hand' };
    person.pulls.push(stray);
    const first = await publishRun(d, s.runId);
    expect(first).toMatchObject({ status: 'failed', retryable: false });
    expect(first.status === 'failed' && first.error).toMatch(/pull request #77 .* is open on the job branch .* opened by mallory .*Close it, then run "updraft publish /);
    expect(person.creates).toEqual([]);
    // A person follows the advice and closes it (unmerged). The closed pull request is ignored, never adopted.
    stray.state = 'closed';
    const r = await publishRun(d, s.runId);
    expect(r.status === 'failed' ? r.error : r.status).toBe('published');
    const opened = person.pulls.find((p) => p.number !== 77)!;
    expect(opened).toMatchObject({ author: 'alice', authorId: 7, state: 'open' });
    expect(getPublication(s.db, s.runId)!).toMatchObject({ prNumber: opened.number, publisher: { kind: 'user', login: 'alice', id: 7 } });
    expect(app.creates.filter((c) => c.startsWith('createPull'))).toHaveLength(0);
  });

  it('still refuses a merged pull request on the job branch that is not this run\'s, and never adopts a closed one that is not', async () => {
    const { s, person, d } = await setup();
    person.pulls.push({ ...own(s), state: 'closed', merged: true, author: 'mallory', authorId: 66 });
    const r = await publishRun(d, s.runId);
    expect(r).toMatchObject({ status: 'failed', retryable: false });
    expect(r.status === 'failed' && r.error).toMatch(/pull request #77 .* was merged, but it was opened by mallory .*neither adopts it nor opens another/);
    expect(person.creates).toEqual([]);
    expect(getPublication(s.db, s.runId)!.prNumber).toBeNull();
    // A closed, unmerged pull request of another run: ignored, and a new one is opened, not that one recorded.
    const other = await setup();
    other.person.pulls.push({ ...own(other.s), state: 'closed', body: publicationMarker('run_other0') });
    expect((await publishRun(other.d, other.s.runId)).status).toBe('published');
    expect(getPublication(other.s.db, other.s.runId)!.prNumber).not.toBe(77);
  });

  it('continues a publication that already pushed before publishers were recorded as the worker, as before', async () => {
    const { s, app, person, d, appTokens } = await setup();
    // A publication from an earlier version: pushed by the worker, no publisher on record.
    s.f.git(s.f.clone, 'push', '--quiet', 'origin', `${s.branch}:refs/heads/${s.branch}`);
    s.db.prepare(
      `INSERT INTO publications (run_id, job_id, repo_id, repo_full_name, issue_number, mode, state, branch, base_branch, head_sha, pushed_at, attempts, retryable, created_at, updated_at)
       VALUES (?, ?, ?, ?, 7, 'draft-pr', 'failed', ?, 'main', ?, ?, 1, 1, ?, ?)`,
    ).run(s.runId, s.jobId, REPO_ID, FULL, s.branch, s.localSha, new Date(T0).toISOString(), new Date(T0).toISOString(), new Date(T0).toISOString());
    const r = await publishRun(d, s.runId);
    expect(r.status).toBe('published');
    expect(app.creates.filter((c) => c.startsWith('createPull'))).toHaveLength(1);
    expect(person.creates).toEqual([]);
    expect(appTokens).toEqual([FULL]);
    expect(getPublication(s.db, s.runId)!.publisher).toEqual({ kind: 'worker', login: 'updraft[bot]', id: null });
  });
});

describe('publishRun without publishAs', { timeout: 60_000 }, () => {
  it('records the worker as the publisher and asks nothing of a person', async () => {
    const s = await scenario();
    const api = new FakePublishApi((b) => remoteSha(s, b) !== null);
    let asked = 0;
    const publisher = createUserPublisher({ expected: { login: 'alice' }, readToken: async () => (asked++, 'x'), apiFor: async () => api });
    const r = await publishRun(deps(s, api, { publisher }), s.runId);
    expect(r.status).toBe('published');
    expect(asked).toBe(0);
    expect(getPublication(s.db, s.runId)!.publisher).toEqual({ kind: 'worker', login: 'allen', id: null });
    expect(api.pulls[0]!.body).not.toContain('sign-in of');
  });
});
