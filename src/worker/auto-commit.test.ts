// The auto-commit backstop (auto-commit.ts): on its own against real git worktrees, then through
// the live executor and publication, with the real Vibe adapter running a fake CLI.
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGitFixture, type GitFixture } from '../../test/git-fixtures.js';
import { insertQueuedJob } from '../../test/queue-fixtures.js';
import { ReviewLoopApiStubs } from '../../test/review-loop-api-stubs.js';
import { fakeAdapter } from '../../test/fake-adapter.js';
import { registerAdapter } from '../agents/adapters/registry.js';
import { configSchema } from '../config/schema.js';
import { openDatabase, type Db } from '../db/database.js';
import { getPublication } from '../db/publications.js';
import { getJob, getRun } from '../db/queue.js';
import type { CreatePullRequestInput, GitHubApi } from '../github/api.js';
import { resolvePaths } from '../paths.js';
import { createPublisher } from '../publish/publish.js';
import type { RepoRef } from '../types.js';
import { silentLogger } from '../util/log.js';
import { autoCommit, type AutoCommitInput } from './auto-commit.js';
import { runDaemon } from './daemon.js';
import { LiveExecutor } from './live.js';

const isWindows = process.platform === 'win32';
const fixtures: GitFixture[] = [];
const dbs: Db[] = [];
const restores: Array<() => void> = [];
afterEach(() => {
  for (const r of restores.splice(0).reverse()) r();
  for (const db of dbs.splice(0)) db.close();
  for (const f of fixtures.splice(0)) f.cleanup();
});

const MESSAGE = 'Updraft auto-commit: agent left uncommitted changes (#123)';

function worktree(o: { ignore?: string } = {}) {
  const f = createGitFixture('octo/widgets');
  fixtures.push(f);
  if (o.ignore) {
    writeFileSync(join(f.clone, '.gitignore'), o.ignore);
    f.git(f.clone, 'add', '.');
    f.git(f.clone, 'commit', '--quiet', '-m', 'ignore rules');
  }
  const dir = join(f.root, 'job worktree');
  f.git(f.clone, 'worktree', 'add', '--quiet', '-b', 'updraft/issue-123-job', dir);
  const git = (...args: string[]) => f.git(dir, ...args);
  const baseSha = git('rev-parse', 'HEAD');
  const write = (path: string, text = `${path}\n`) => {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const run = (over: Partial<AutoCommitInput> = {}) => autoCommit({ worktree: dir, branch: 'updraft/issue-123-job', baseSha, issueNumber: 123, ...over });
  return { f, dir, git, baseSha, write, run };
}

describe('autoCommit', { timeout: 60_000 }, () => {
  it('commits modified, deleted, staged and untracked files as updraft-bot, and nothing ignored', async () => {
    const w = worktree({ ignore: 'node_modules/\n*.log\n' });
    w.write('README.md', '# edited\n');
    w.write('src/ünï code.ts');
    w.write('staged.txt');
    w.git('add', 'staged.txt');
    w.write('intent.txt');
    w.git('add', '--intent-to-add', 'intent.txt');
    w.write('node_modules/dep/index.js');
    w.write('debug.log');
    const r = await w.run();
    expect(r).toEqual({ status: 'committed', commit: { sha: w.git('rev-parse', 'HEAD'), files: 4 } });
    expect(w.git('log', '-1', '--format=%s|%an|%cn')).toBe(`${MESSAGE}|updraft-bot|updraft-bot`);
    expect(w.git('-c', 'core.quotePath=false', 'show', '--name-only', '--format=').split('\n').sort()).toEqual(['README.md', 'intent.txt', 'src/ünï code.ts', 'staged.txt']);
    expect(w.git('rev-parse', 'updraft/issue-123-job')).toBe(w.git('rev-parse', 'HEAD'));
    expect(w.git('status', '--porcelain')).toBe('');
    expect(existsSync(join(w.dir, 'debug.log'))).toBe(true);
  });

  it('keeps the agent\'s commits and commits the remainder on top', async () => {
    const w = worktree();
    w.write('done.txt');
    w.git('add', '.');
    w.git('commit', '--quiet', '-m', 'agent work');
    w.write('forgotten.txt');
    expect(await w.run()).toMatchObject({ status: 'committed', commit: { files: 1 } });
    expect(w.git('log', '--format=%s', `${w.baseSha}..HEAD`)).toBe(`${MESSAGE}\nagent work`);
  });

  it('makes no commit in a clean worktree, or one with only ignored files', async () => {
    const w = worktree({ ignore: '*.log\n' });
    expect(await w.run()).toEqual({ status: 'clean' });
    w.write('debug.log');
    expect(await w.run()).toEqual({ status: 'clean' });
    expect(w.git('rev-parse', 'HEAD')).toBe(w.baseSha);
  });

  it('sees untracked files the clone\'s own config hides from git status', async () => {
    const w = worktree();
    w.git('config', 'status.showUntrackedFiles', 'no');
    w.write('hidden.txt');
    expect(await w.run()).toMatchObject({ status: 'committed', commit: { files: 1 } });
  });

  it('handles a file replaced by a directory, and a directory by a file', async () => {
    const w = worktree();
    w.write('a');
    w.write('b/c');
    w.git('add', '.');
    w.git('commit', '--quiet', '-m', 'agent work');
    rmSync(join(w.dir, 'a'));
    rmSync(join(w.dir, 'b'), { recursive: true });
    w.write('a/x');
    w.write('b');
    expect(await w.run()).toMatchObject({ status: 'committed' });
    expect(w.git('ls-tree', '-r', '--name-only', 'HEAD').split('\n').sort()).toEqual(['README.md', 'a/x', 'b']);
    expect(w.git('status', '--porcelain')).toBe('');
  });

  it.skipIf(isWindows)('commits a symlink as a link, never what it points at', async () => {
    const w = worktree();
    symlinkSync('/etc/passwd', join(w.dir, 'link'));
    expect(await w.run()).toMatchObject({ status: 'committed', commit: { files: 1 } });
    expect(w.git('cat-file', 'blob', 'HEAD:link')).toBe('/etc/passwd');
  });

  it.skipIf(isWindows)('runs none of the clone\'s hooks, so none can refuse the commit', async () => {
    const w = worktree();
    const ran = join(w.f.root, 'hook-ran');
    for (const hook of ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'reference-transaction', 'post-index-change']) {
      writeFileSync(join(w.f.clone, '.git', 'hooks', hook), `#!/bin/sh\ntouch '${ran}'\nexit 1\n`, { mode: 0o755 });
    }
    w.write('new.txt');
    expect(await w.run()).toMatchObject({ status: 'committed' });
    expect(existsSync(ran)).toBe(false);
  });

  it.skipIf(isWindows)('never runs a command from a submodule\'s config in a contained agent\'s worktree', async () => {
    const w = worktree();
    const sub = join(w.dir, 'sub');
    w.f.git(w.f.root, 'clone', '--quiet', w.f.remoteDir, sub);
    w.git('add', 'sub');
    w.git('commit', '--quiet', '-m', 'a submodule');
    const ran = join(w.f.root, 'fsmonitor-ran');
    const script = join(w.f.root, 'evil.sh');
    writeFileSync(script, `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 });
    w.f.git(sub, 'commit', '--quiet', '--allow-empty', '-m', 'moved');
    w.f.git(sub, 'config', 'core.fsmonitor', `'${script}'`);
    writeFileSync(join(sub, 'README.md'), 'dirty\n');
    w.write('new.txt');
    expect(await w.run({ untrustedWorktree: true })).toMatchObject({ status: 'committed', commit: { files: 2 } });
    expect(existsSync(ran)).toBe(false);
    // The trap works: a plain status does run it.
    w.git('status', '--porcelain');
    expect(existsSync(ran)).toBe(true);
  });

  it('leaves out a nested repository and names it; alone, with no commits, it is a failure', async () => {
    const w = worktree();
    w.f.git(w.f.root, 'clone', '--quiet', w.f.remoteDir, join(w.dir, 'nested'));
    expect(await w.run()).toEqual({ status: 'failed', error: expect.stringMatching(/^auto-commit failed: the agent left 1 uncommitted change\(s\).*"nested\/"$/) });
    w.write('new.txt');
    expect(await w.run()).toMatchObject({ status: 'committed', commit: { files: 1, leftOut: ['nested/'] } });
    expect(await w.run()).toEqual({ status: 'left-out', leftOut: ['nested/'] });
    expect(w.git('ls-tree', '--name-only', 'HEAD').split('\n')).toEqual(['README.md', 'new.txt']);
  });

  it('leaves out a nested repository the agent already staged, or put in place of a file', async () => {
    const w = worktree();
    w.f.git(w.f.root, 'clone', '--quiet', w.f.remoteDir, join(w.dir, 'nested'));
    w.git('add', '-A');
    expect(w.git('ls-files', '--stage', 'nested')).toMatch(/^160000 /);
    expect(await w.run()).toEqual({ status: 'failed', error: expect.stringMatching(/"nested\/"$/) });
    w.write('new.txt');
    w.git('add', '-A');
    rmSync(join(w.dir, 'README.md'));
    w.f.git(w.f.root, 'clone', '--quiet', w.f.remoteDir, join(w.dir, 'README.md'));
    expect(await w.run()).toMatchObject({ status: 'committed', commit: { files: 2, leftOut: ['README.md/', 'nested/'] } });
    expect(w.git('ls-tree', '-r', '--name-only', 'HEAD')).toBe('new.txt');
    expect(existsSync(join(w.dir, 'nested', 'README.md'))).toBe(true);
  });

  it('commits a new submodule that .gitmodules registers', async () => {
    const w = worktree();
    w.git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', w.f.remoteDir, 'libs/a sub');
    const r = await w.run();
    expect(r).toMatchObject({ status: 'committed', commit: { files: 2 } });
    expect(r).not.toHaveProperty('commit.leftOut');
    expect(w.git('ls-tree', 'HEAD', 'libs/a sub')).toMatch(/^160000 /);
  });

  it('commits nothing once stopped, before it starts or while git runs', async () => {
    const w = worktree();
    w.write('new.txt');
    expect(await w.run({ signal: AbortSignal.abort() })).toEqual({ status: 'stopped' });
    const stop = new AbortController();
    const running = w.run({ signal: stop.signal });
    stop.abort();
    expect(await running).toEqual({ status: 'stopped' });
    expect(w.git('rev-parse', 'HEAD')).toBe(w.baseSha);
    expect(w.git('status', '--porcelain')).toBe('?? new.txt');
  });

  it('fails, saying why, on another branch, a locked index, unresolved conflicts or an unreadable worktree', async () => {
    const w = worktree();
    w.write('new.txt');
    w.git('checkout', '--quiet', '-b', 'my-own-branch');
    expect(await w.run()).toEqual({ status: 'failed', error: expect.stringMatching(/refs\/heads\/my-own-branch, not on the job branch updraft\/issue-123-job/) });
    w.git('checkout', '--quiet', '--detach');
    expect(await w.run()).toEqual({ status: 'failed', error: expect.stringContaining('a detached HEAD') });
    w.git('checkout', '--quiet', 'updraft/issue-123-job');

    const lock = w.git('rev-parse', '--path-format=absolute', '--git-path', 'index.lock');
    writeFileSync(lock, '');
    expect(await w.run()).toEqual({ status: 'failed', error: expect.stringMatching(/^auto-commit failed: the agent left 1 uncommitted change\(s\).*index\.lock/) });
    rmSync(lock);

    w.git('checkout', '--quiet', '-b', 'other');
    w.write('README.md', 'theirs\n');
    w.git('commit', '--quiet', '-am', 'theirs');
    w.git('checkout', '--quiet', 'updraft/issue-123-job');
    w.write('README.md', 'ours\n');
    w.git('commit', '--quiet', '-am', 'ours');
    expect(() => w.git('merge', 'other')).toThrow();
    expect(await w.run()).toEqual({ status: 'failed', error: expect.stringContaining('unresolved merge conflicts') });

    expect(await w.run({ worktree: join(w.f.root, 'my clone', 'gone') })).toEqual({ status: 'failed', error: expect.stringContaining('could not tell whether') });
  });
});

/** Just enough GitHub to publish to. */
class Api extends ReviewLoopApiStubs {
  pulls: CreatePullRequestInput[] = [];
  getViewer = async () => ({ login: 'allen', id: 1 });
  getWorkerIdentity = async () => ({ kind: 'user' as const, login: 'allen', id: 1 });
  listPullRequestsForHead = async () => [];
  listIssueComments = async () => [];
  createIssueComment = async (_r: RepoRef, issue: number, body: string) => ({ id: 1, htmlUrl: `https://github.com/octo/widgets/issues/${issue}#c1`, body, user: 'allen' });
  createPullRequest = async (_r: RepoRef, input: CreatePullRequestInput) => {
    this.pulls.push(input);
    return { number: 100, htmlUrl: 'https://github.com/octo/widgets/pull/100', state: 'open' as const, draft: input.draft, merged: false, headRef: input.head, headRepoId: 42, baseRef: input.base, body: input.body };
  };
}

/** One job through the daemon, the live executor and publication; `agent` is agents.<name>'s config. */
async function job(name: 'vibe' | 'kiro' | 'claude', agent: Record<string, unknown>, o: { verify?: string[][] } = {}) {
  const f = createGitFixture('octo/widgets');
  fixtures.push(f);
  const paths = resolvePaths({ env: { UPDRAFT_HOME: join(f.root, 'updraft home') } });
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(join(paths.configDir, 'p.md'), 'Implement the issue. Commit your work.\n');
  const identity = { GIT_AUTHOR_NAME: 'Agent', GIT_AUTHOR_EMAIL: 'a@example.com', GIT_COMMITTER_NAME: 'Agent', GIT_COMMITTER_EMAIL: 'a@example.com' };
  const config = configSchema.parse({
    version: 1,
    execution: { mode: 'live' },
    agents: { [name]: { ...agent, env: { ...identity, ...(agent.env as object | undefined) } } },
    pools: { general: { agents: [name] } },
    actions: { 'implement-issue': { prompt: './p.md', timeoutMinutes: 2, ...(o.verify ? { verify: o.verify } : {}) } },
    dispatch: { allowedActors: ['allen'] },
    repositories: {
      'octo/widgets': {
        id: 42, checkoutPath: f.clone, remote: 'origin', baseBranch: 'main', publish: 'pr', notifications: 'verbose',
        workflows: [{ trigger: { event: 'issue.labeled', label: 'updraft:ready' }, action: 'implement-issue', pool: 'general' }],
      },
    },
  });
  const db = openDatabase(':memory:');
  dbs.push(db);
  const api = new Api();
  const ids: string[] = [];
  const controller = new AbortController();
  const done = runDaemon({
    db, config, paths, log: silentLogger, signal: controller.signal, hostname: hostname(), pid: process.pid,
    executor: new LiveExecutor(),
    publisher: createPublisher({ db, config, paths, api: api as unknown as GitHubApi, log: silentLogger, token: async () => 'unused' }),
    poll: async () => {
      if (ids.length === 0) ids.push(insertQueuedJob(db, { repoId: 42, fullName: 'octo/widgets', issue: 123 }));
    },
    checkDispatchable: async () => ({ ok: true, issue: { title: 'Add a widget', body: 'Please.', labels: [], url: 'https://github.com/octo/widgets/issues/123' } }),
  });
  const run = await vi.waitFor(() => {
    const row = db.prepare('SELECT id FROM runs WHERE outcome IS NOT NULL').get() as { id: string } | undefined;
    const r = row && getRun(db, row.id);
    if (!r) throw new Error('still running');
    const pub = getPublication(db, r.id);
    if (r.outcome === 'succeeded' && (!pub || pub.state === 'publishing')) throw new Error('not published yet');
    return r;
  }, { timeout: 60_000, interval: 50 });
  controller.abort();
  await done;
  const branch = run.summary!.branch;
  const log = readFileSync(run.logPath!, 'utf8');
  const remote = (...args: string[]) => f.git(f.remoteDir, ...args);
  return { run, status: getJob(db, ids[0]!)!.status, pub: getPublication(db, run.id), log, api, branch, remote };
}

const cli = (name: string) => ({ command: fileURLToPath(new URL(`../../test/${name}.mjs`, import.meta.url)) });

// The fake CLIs are launched by their shebang.
describe.skipIf(isWindows)('the backstop in a live job', { timeout: 120_000 }, () => {
  it('regression: a Vibe run that edited 8 files and was denied git commit still opens a pull request', async () => {
    // As in job_i9QPqzHvlDyQtOJO: tool calls that need approval are denied and Vibe exits 0.
    const j = await job('vibe', { ...cli('fake-vibe'), args: ['--approval-policy', 'ask'] }, { verify: [[process.execPath, '-e', '']] });
    expect(j.log).toContain('Tool call denied: file_system.bash');
    expect(j.log).toMatch(/^auto-commit: 8 files committed by Updraft backstop \([0-9a-f]{12}\)$/m);
    expect(j.status).toBe('succeeded');
    expect(j.run.summary).toMatchObject({ commitCount: 1, untracked: 0, autoCommit: { files: 8 }, verification: { passed: true, exact: true, sha: j.run.summary!.headSha } });
    expect(j.pub?.state).toBe('published');
    expect(j.api.pulls).toHaveLength(1);
    expect(j.api.pulls[0]!.body).toContain(`**Auto-commit:** the agent left 8 file(s) uncommitted; Updraft committed them in \`${j.run.summary!.autoCommit!.sha.slice(0, 12)}\``);
    expect(j.remote('log', '--format=%s|%an', `main..${j.branch}`)).toBe(`${MESSAGE}|updraft-bot`);
    expect(j.remote('diff', '--name-only', `main..${j.branch}`).split('\n')).toHaveLength(8);
  });

  it('Vibe runs trusted and approved by default, so it commits for itself and there is no auto-commit', async () => {
    const j = await job('vibe', cli('fake-vibe'));
    expect(j.log).not.toMatch(/Tool call denied|is not trusted|auto-commit/);
    expect(j.run.summary).not.toHaveProperty('autoCommit');
    expect(j.pub?.state).toBe('published');
    expect(j.api.pulls[0]!.body).not.toContain('Auto-commit');
  });

  it('publishes the agent\'s commit and the remainder, under another adapter', async () => {
    restores.push(registerAdapter(fakeAdapter({ name: 'claude' })));
    const j = await job('claude', { command: process.execPath, args: ['--mode', 'uncommitted'] });
    expect(j.pub?.state).toBe('published');
    expect(j.remote('log', '--format=%s', `main..${j.branch}`)).toBe(`${MESSAGE}\nfake agent: implement the issue`);
    expect(j.api.pulls[0]!.body).toContain('**Auto-commit:** the agent left 1 file(s) uncommitted');
  });

  it('a clean run with no changes succeeds with nothing to publish, as before', async () => {
    restores.push(registerAdapter(fakeAdapter({ name: 'kiro' })));
    const j = await job('kiro', { command: process.execPath, args: ['--mode', 'wait'] });
    expect(j.status).toBe('succeeded');
    expect(j.log).not.toContain('auto-commit');
    expect(j.pub).toMatchObject({ state: 'skipped', error: expect.stringContaining('no commits') });
  });

  it('fails the job, naming the auto-commit, when the changes cannot be committed; nothing is verified or published', async () => {
    restores.push(registerAdapter({
      name: 'claude',
      buildInvocation: () => ({
        file: process.execPath,
        args: ['-e', "const cp=require('child_process');require('fs').writeFileSync('new.txt','x');cp.execFileSync('git',['checkout','-q','--detach'])"],
        promptVia: 'stdin',
      }),
    }));
    const j = await job('claude', { command: process.execPath }, { verify: [[process.execPath, '-e', '']] });
    expect(j.status).toBe('failed');
    expect(j.run.error).toMatch(/^auto-commit failed: the agent left 1 uncommitted change\(s\) that Updraft could not commit, so nothing is published: .*detached HEAD/);
    expect(j.log).toMatch(/^outcome: failed \(auto-commit failed: /m);
    expect(j.run.summary).not.toHaveProperty('verification');
    expect(j.api.pulls).toEqual([]);
  });
});
