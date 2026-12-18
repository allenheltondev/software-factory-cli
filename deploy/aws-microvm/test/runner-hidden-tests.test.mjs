// A benchmark case's hidden tests (#224): the spec checks, the outcome, the run against a real
// git repository standing in for GitHub, and runJob's order: nothing of the hidden ref exists
// while run-event (every agent step) runs.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { finalPullRequest, hiddenTestsOutcome, hiddenTestsSpecOf, runHiddenTests, runValidation } from '../image/runner/hidden-tests.mjs';
import { SANDBOX_IMAGE } from '../image/runner/isolation.mjs';
import { installRuntime, requireUnlessAllowedToSkip, sandboxAvailability } from './sandbox-host.mjs';
import { caseFingerprint, finishDetail, runJob } from '../image/runner/job.mjs';

const FAKE_UPDRAFT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-updraft.mjs');
const MARKER = 'HIDDEN-TEST-MARKER-6c1d';
const TOKEN = 'ghs_hiddenTestsToken0123456789';
const spec = (extra = {}) => ({ repository: 'o/r', ref: 'refs/updraft/hidden/case-1', sha: 'a'.repeat(40), paths: ['tests/hidden/'], command: 'sh tests/hidden/run.sh', ...extra });

let root;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'updraft-hidden-tests-'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('the hidden tests spec', () => {
  it('binds the same workflow, starting point, issue revision and grader across arms', () => {
    const summary = { workflowId: 'build', baseSha: 'a'.repeat(40), issueFingerprint: 'b'.repeat(16) };
    const digest = caseFingerprint(summary, spec());
    const pinned = caseFingerprint(summary, spec(), summary.baseSha, 'build');
    expect(pinned).toMatch(/^[a-f0-9]{64}$/);
    expect(caseFingerprint({ ...summary, workflowId: 'other-arm' }, spec(), summary.baseSha, 'build')).toBe(pinned);
    expect(caseFingerprint(summary, spec(), 'wrong', 'build')).toBeUndefined();
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(caseFingerprint({ ...summary, headSha: 'different' }, spec())).toBe(digest);
    expect(caseFingerprint({ ...summary, workflowId: 'other' }, spec())).not.toBe(digest);
    expect(caseFingerprint({ ...summary, baseSha: 'other' }, spec())).not.toBe(digest);
    expect(caseFingerprint(summary, spec({ expectedTotal: 2 }))).not.toBe(digest);
    expect(caseFingerprint({ ...summary, loop: { finalReview: { issueFingerprint: 'changed' } } }, spec())).toBeUndefined();
    const rubric = { implementation: 3, tests: 4, security: 2, conventions: 4 };
    expect(finishDetail({ benchmark: {}, caseFingerprint: digest, summary: { loop: { finalReview: { rubric } } } }).quality)
      .toEqual({ caseFingerprint: digest, rubric });
  });

  it('takes a ref of the repository, relative paths and a command', () => {
    expect(hiddenTestsSpecOf(spec({ paths: ['tests/hidden/', 'fixtures/data.json'] }))).toEqual(spec({ paths: ['tests/hidden/', 'fixtures/data.json'] }));
  });

  it.each([
    ['a path with ..', { paths: ['tests/../src'] }],
    ['an absolute path', { paths: ['/etc/passwd'] }],
    ['a .git path', { paths: ['.git/config'] }],
    ['an option-like path', { paths: ['--force'] }],
    ['a glob', { paths: ['tests/*'] }],
    ['no paths', { paths: [] }],
    ['a branch', { ref: 'refs/heads/hidden' }],
    ['a pull request ref', { ref: 'refs/pull/1/head' }],
    ['a ref with ..', { ref: 'refs/updraft/../x' }],
    ['a short ref', { ref: 'hidden' }],
    ['another repository', { repository: 'https://example.com/o/r' }],
    ['no pinned commit', { sha: undefined }],
    ['a pinned commit that is not a full SHA', { sha: 'main' }],
    ['a multi-line command', { command: 'npm test\nrm -rf /' }],
  ])('refuses %s', (_, extra) => {
    expect(hiddenTestsSpecOf(spec(extra))).toBeNull();
  });
});

describe('the final pull request head', () => {
  it('is where the review loop left it, else the last job with a pull request', () => {
    expect(finalPullRequest({ prNumber: 3, loop: { pullRequest: 9 } })).toBe(9);
    expect(finalPullRequest({ prNumber: 3, followOnJobs: [{ prNumber: 4 }, { prNumber: null }] })).toBe(4);
    expect(finalPullRequest({ outcome: 'succeeded', prUrl: 'https://github.com/o/r/pull/7' })).toBe(7);
    expect(finalPullRequest({ outcome: 'failed' })).toBeUndefined();
    expect(finalPullRequest(null)).toBeUndefined();
  });
});

describe('the hidden tests outcome', () => {
  it('reads passed, failed and harness errors', () => {
    expect(hiddenTestsSpecOf(spec({ expectedTotal: 0 }))).toBeNull();
    expect(hiddenTestsSpecOf(spec({ expectedTotal: 2 }))).toEqual(spec({ expectedTotal: 2 }));
    expect(hiddenTestsOutcome({ code: 0, output: ' Tests  1 passed (1)\n' })).toEqual({ status: 'passed', passed: 1, failed: 0, total: 1 });
    expect(hiddenTestsOutcome({ code: 0, output: ' Tests  1 passed (1)\n', expectedTotal: 2 }).status).toBe('error');
    for (const output of ['', 'No tests found', ' Tests  1 passed | 1 skipped (2)\n']) {
      expect(hiddenTestsOutcome({ code: 0, output }).status).toBe('error');
    }
    expect(hiddenTestsOutcome({ code: 0, output: ' Tests  10 passed (10)\n' })).toEqual({ status: 'passed', passed: 10, failed: 0, total: 10 });
    expect(hiddenTestsOutcome({ code: 1, output: ' Tests  2 failed | 8 passed (10)\n' })).toEqual({ status: 'failed', passed: 8, failed: 2, total: 10 });
    expect(hiddenTestsOutcome({ code: 2, output: 'src/a.ts(1,1): error TS2304' })).toEqual({ status: 'failed' });
    expect(hiddenTestsOutcome({ code: 1, output: ' Tests  3 passed (3)\n' })).toMatchObject({ status: 'error' });
    expect(hiddenTestsOutcome({ code: null, output: '(timed out after 600000 ms)' })).toEqual({ status: 'error' });
    expect(hiddenTestsOutcome({ code: 127, output: 'sh: npm: not found' })).toEqual({ status: 'error' });
  });
});

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).toString().trim();

/** GitHub, standing in: o/r.git with a pull request head and a hidden ref. */
function remote({ hiddenPassing = true } = {}) {
  const work = path.join(root, 'author');
  fs.mkdirSync(work);
  git(work, 'init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(work, 'src'));
  fs.writeFileSync(path.join(work, 'src', 'app.txt'), 'base\n');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'base');
  const base = git(work, 'rev-parse', 'HEAD');
  // The agent's pull request head.
  fs.writeFileSync(path.join(work, 'src', 'app.txt'), 'implemented\n');
  git(work, 'commit', '-q', '-am', 'agent');
  const head = git(work, 'rev-parse', 'HEAD');
  // The hidden tests, on a commit of their own, with a file that must not be overlaid.
  git(work, 'checkout', '-q', base);
  fs.mkdirSync(path.join(work, 'tests', 'hidden'), { recursive: true });
  fs.mkdirSync(path.join(work, 'extra'));
  fs.writeFileSync(path.join(work, 'tests', 'hidden', 'run.sh'), hiddenPassing
    ? `grep -q implemented src/app.txt && test ! -e extra/not-overlaid.txt && echo "${MARKER}" && echo " Tests  2 passed (2)"\n`
    : 'echo " Tests  1 failed | 1 passed (2)"; exit 1\n');
  fs.writeFileSync(path.join(work, 'extra', 'not-overlaid.txt'), 'no\n');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'hidden');
  const hidden = git(work, 'rev-parse', 'HEAD');
  const bare = path.join(root, 'github', 'o', 'r.git');
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  git(root, 'init', '-q', '--bare', bare);
  git(work, 'push', '-q', bare, `${head}:refs/pull/7/head`, `${hidden}:refs/updraft/hidden/case-1`);
  return { bare, base, head, hidden, url: `file://${path.join(root, 'github')}` };
}

/** Runs the command as the sandbox would, and records how it was called. */
function recordingRuntime() {
  const file = path.join(root, 'runtime.mjs');
  const record = path.join(root, 'runtime-calls.jsonl');
  fs.writeFileSync(file, `#!${process.execPath}
import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(record)}, JSON.stringify({ args, cwd: process.cwd(), env: process.env }) + '\\n');
const at = args.indexOf('${SANDBOX_IMAGE}');
const done = spawnSync(args[at + 1], args.slice(at + 2), { stdio: 'inherit', cwd: args[args.indexOf('--workdir') + 1] });
process.exit(done.status ?? 1);
`, { mode: 0o755 });
  const calls = () => (fs.existsSync(record) ? fs.readFileSync(record, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
  return { runtime: file, calls };
}

function hiddenDeps(extra = {}) {
  const logs = [];
  const { runtime, calls } = recordingRuntime();
  return {
    logs,
    calls,
    deps: {
      jobUser: { home: path.join(root, 'home'), name: 'updraft' },
      baseEnv: { PATH: process.env.PATH },
      isolation: { runtime, image: SANDBOX_IMAGE },
      githubToken: async () => ({ token: TOKEN, expiresAt: '2099-01-01T00:00:00Z' }),
      log: (message) => logs.push(message),
      ...extra,
    },
  };
}

const onLinuxLikeHost = process.platform !== 'win32';

describe.runIf(onLinuxLikeHost)('runHiddenTests', () => {
  it('uses only the pinned grader report, ignoring ordinary passing output', async () => {
    const { hidden, url } = remote();
    const stateDir = fs.mkdtempSync(path.join(root, 'job-'));
    const { deps } = hiddenDeps({ githubUrl: url });
    const run = (command) => runHiddenTests({
      isolationEnforced: true, spec: spec({ sha: hidden, expectedTotal: 2, command }),
      summary: { prNumber: 7 }, stateDir, timeoutMs: 60_000,
    }, deps);
    expect(await run('sh tests/hidden/run.sh 3>&-')).toMatchObject({ status: 'error' });
    expect(await run('sh tests/hidden/run.sh >&3')).toMatchObject({ status: 'passed', total: 2 });
  });

  it('overlays only the given paths onto the pull request head in a scratch checkout and runs the command in the sandbox', async () => {
    const { bare, head, hidden, url } = remote();
    const stateDir = fs.mkdtempSync(path.join(root, 'job-'));
    const { deps, calls, logs } = hiddenDeps({ githubUrl: url });
    const result = await runHiddenTests({ isolationEnforced: true, spec: spec({ sha: hidden }), summary: { prUrl: 'https://github.com/o/r/pull/7' }, stateDir, timeoutMs: 60_000 }, deps);
    expect(result).toEqual({ status: 'passed', passed: 2, failed: 0, total: 2, durationMs: expect.any(Number) });
    const [call] = calls();
    // Only the scratch checkout is bound, and the command gets none of the runner's variables.
    const workdir = call.args[call.args.indexOf('--workdir') + 1];
    expect(path.dirname(workdir)).toBe(stateDir);
    expect(path.basename(workdir)).toMatch(/^hidden-tests-[0-9a-f]{12}$/);
    expect(call.args.filter((a) => a.startsWith('type=bind'))).toEqual([`type=bind,source=${workdir},target=${workdir}`]);
    expect(call.args.slice(-3)).toEqual(['/bin/sh', '-c', 'sh tests/hidden/run.sh']);
    expect(JSON.stringify(call)).not.toContain(TOKEN);
    expect(JSON.stringify(call)).not.toContain(Buffer.from(`x-access-token:${TOKEN}`).toString('base64'));
    // Removed afterwards; the pull request's branch is untouched; the token never logged.
    expect(fs.readdirSync(stateDir)).toEqual([]);
    expect(git(root, '--git-dir', bare, 'rev-parse', 'refs/pull/7/head')).toBe(head);
    expect(logs.join('\n')).not.toContain(TOKEN);
  });

  it('reports failing tests with their counts', async () => {
    const { url, hidden } = remote({ hiddenPassing: false });
    const { deps } = hiddenDeps({ githubUrl: url });
    const result = await runHiddenTests({ isolationEnforced: true, spec: spec({ sha: hidden }), summary: { prNumber: 7 }, stateDir: fs.mkdtempSync(path.join(root, 'job-')), timeoutMs: 60_000 }, deps);
    expect(result).toMatchObject({ status: 'failed', passed: 1, failed: 1, total: 2 });
  });

  it('is an error when the hidden ref is missing, the sandbox is not there or no time is left', async () => {
    const { url, hidden } = remote();
    const stateDir = fs.mkdtempSync(path.join(root, 'job-'));
    const { deps, calls } = hiddenDeps({ githubUrl: url });
    expect(await runHiddenTests({ isolationEnforced: true, spec: spec({ sha: hidden }), summary: { prNumber: 7, headSha: 'f'.repeat(40) }, stateDir, timeoutMs: 60_000 }, deps)).toMatchObject({ status: 'error' });
    expect(await runHiddenTests({ isolationEnforced: true, spec: spec({ sha: hidden, ref: 'refs/updraft/hidden/missing' }), summary: { prNumber: 7 }, stateDir, timeoutMs: 60_000 }, deps)).toMatchObject({ status: 'error' });
    expect(calls()).toEqual([]);
    expect(await runHiddenTests({ isolationEnforced: true, spec: spec({ sha: hidden }), summary: { prNumber: 7 }, stateDir, timeoutMs: 60_000 }, { ...deps, isolation: undefined })).toMatchObject({ status: 'error' });
    expect(await runHiddenTests({ isolationEnforced: true, spec: spec(), summary: { prNumber: 7 }, stateDir, timeoutMs: 1000 }, deps)).toMatchObject({ status: 'error' });
    expect(fs.readdirSync(stateDir)).toEqual([]);
  });

  it('is an error when the hidden ref is not at the pinned commit: every arm is graded by the same tests', async () => {
    const { url } = remote();
    const stateDir = fs.mkdtempSync(path.join(root, 'job-'));
    const { deps, calls, logs } = hiddenDeps({ githubUrl: url });
    expect(await runHiddenTests({ isolationEnforced: true, spec: spec({ sha: 'b'.repeat(40) }), summary: { prNumber: 7 }, stateDir, timeoutMs: 60_000 }, deps)).toMatchObject({ status: 'error' });
    expect(calls()).toEqual([]);
    expect(logs.join('\n')).toContain('not the pinned bbbbbbbbbbbb');
    expect(fs.readdirSync(stateDir)).toEqual([]);
  });

  it('keeps git within the one budget: a fetch that takes most of it leaves no step started past it', async () => {
    const { url, hidden } = remote();
    const stateDir = fs.mkdtempSync(path.join(root, 'job-'));
    let clock = 0;
    const gitCalls = [];
    const { deps, calls } = hiddenDeps({
      githubUrl: url,
      now: () => clock,
      // The fetch takes 9 min 40 s of the 10 on the fake clock.
      spawn: (command, args, options) => {
        gitCalls.push(args.find((a) => ['init', 'fetch', 'rev-parse', 'checkout'].includes(a)));
        const child = spawn(command, args, options);
        if (args.includes('fetch')) child.on('close', () => { clock += 580_000; });
        return child;
      },
    });
    const result = await runHiddenTests({ isolationEnforced: true, spec: spec({ sha: hidden }), summary: { prNumber: 7 }, stateDir, timeoutMs: 600_000 }, deps);
    expect(result).toMatchObject({ status: 'error', durationMs: 580_000 });
    expect(gitCalls).toEqual(['init', 'fetch']);
    expect(calls()).toEqual([]);
    expect(fs.readdirSync(stateDir)).toEqual([]);
  });

  it('is an error, fetching nothing, when agent isolation was not enforced for the job', async () => {
    const { url, hidden } = remote();
    const stateDir = fs.mkdtempSync(path.join(root, 'job-'));
    const spawned = [];
    const { deps, calls, logs } = hiddenDeps({ githubUrl: url, spawn: (...args) => { spawned.push(args); return spawn(...args); } });
    for (const isolationEnforced of [false, undefined]) {
      expect(await runHiddenTests({ isolationEnforced, spec: spec({ sha: hidden }), summary: { prNumber: 7 }, stateDir, timeoutMs: 60_000 }, deps)).toEqual({ status: 'error' });
    }
    expect(spawned).toEqual([]);
    expect(calls()).toEqual([]);
    expect(logs.join('\n')).toContain('agent isolation was not enforced');
  });

  it('is not run when the job reached no pull request head', async () => {
    const { deps, calls } = hiddenDeps();
    expect(await runHiddenTests({ isolationEnforced: true, spec: spec(), summary: { outcome: 'failed' }, stateDir: root, timeoutMs: 60_000 }, deps)).toEqual({ status: 'not-run' });
    expect(calls()).toEqual([]);
  });
});

describe.runIf(onLinuxLikeHost)('runValidation (#236)', () => {
  it('runs the hidden tests at the base commit, where they fail, and at the reference, where they pass', async () => {
    const { base, head, hidden, url } = remote();
    const stateDir = fs.mkdtempSync(path.join(root, 'job-'));
    const { deps, calls, logs } = hiddenDeps({ githubUrl: url });
    const ran = await runValidation({
      isolationEnforced: true, spec: spec({ sha: hidden, expectedTotal: 2, command: 'sh tests/hidden/run.sh >&3' }),
      validation: { base, reference: head }, stateDir, timeoutMs: 120_000,
    }, deps);
    expect(ran.base).toMatchObject({ status: 'failed' });
    expect(ran.reference).toMatchObject({ status: 'passed', passed: 2, failed: 0, total: 2 });
    expect(calls()).toHaveLength(2);
    expect(logs.join('\n')).toContain(`at the base commit ${base.slice(0, 12)}`);
    expect(logs.join('\n')).not.toContain(TOKEN);
    expect(fs.readdirSync(stateDir)).toEqual([]);
  });

  it('is an error at both, running nothing, without two commit shas or with isolation not enforced', async () => {
    const { base, head, hidden, url } = remote();
    const stateDir = fs.mkdtempSync(path.join(root, 'job-'));
    const { deps, calls } = hiddenDeps({ githubUrl: url });
    for (const validation of [undefined, { base: 'main', reference: head }, { base, reference: 'x' }]) {
      expect(await runValidation({ isolationEnforced: true, spec: spec({ sha: hidden }), validation, stateDir, timeoutMs: 60_000 }, deps))
        .toEqual({ base: { status: 'error' }, reference: { status: 'error' } });
    }
    expect(await runValidation({ isolationEnforced: false, spec: spec({ sha: hidden }), validation: { base, reference: head }, stateDir, timeoutMs: 60_000 }, deps))
      .toEqual({ base: { status: 'error' }, reference: { status: 'error' } });
    expect(calls()).toEqual([]);
  });

  it('is an error at a commit the repository does not have', async () => {
    const { head, hidden, url } = remote();
    const { deps, calls } = hiddenDeps({ githubUrl: url });
    const ran = await runValidation({ isolationEnforced: true, spec: spec({ sha: hidden }), validation: { base: 'c'.repeat(40), reference: head }, stateDir: fs.mkdtempSync(path.join(root, 'job-')), timeoutMs: 60_000 }, deps);
    expect(ran.base).toMatchObject({ status: 'error' });
    expect(ran.reference).toMatchObject({ status: 'passed' });
    expect(calls()).toHaveLength(1);
  });
});

const sandbox = requireUnlessAllowedToSkip(onLinuxLikeHost ? sandboxAvailability() : { usable: false, reason: 'needs Linux' });
const okFilter = { install: () => ({ ok: true }), check: () => ({ ok: true, problems: [] }), describe: () => 'stand-in' };

/** A benchmark job with hidden tests through runJob; the fake run-event scans for them while it runs. */
async function benchJob({ enforced, validate = false }) {
  const { url, hidden, base, head } = remote();
  const stateRoot = path.join(root, 'state');
  const home = path.join(root, 'home');
  const scan = path.join(root, 'scan.json');
  const { deps, calls, logs } = hiddenDeps({ githubUrl: url });
  const runtime = enforced ? installRuntime(path.join(root, 'sandbox')).path : undefined;
  const objects = {
    'events/d/event.json': '{"action":"labeled","issue":{"number":12}}',
    'config/config.yaml': 'version: 1\n',
    'config/prompts/implement-issue.md': '# Implement\n',
    // What `updraft validate --json` prints: one agent, contained by the sandbox runtime.
    ...(enforced ? { 'config/fake-validate.json': JSON.stringify({ ok: true, errors: [], warnings: [], config: { agents: { claude: { enabled: true, container: { image: SANDBOX_IMAGE, runtime, env: ['ANTHROPIC_API_KEY'] } } } } }) } : {}),
  };
  const agentEnv = { ANTHROPIC_API_KEY: 'sk-ant-test-value', FAKE_UPDRAFT_MODE: 'success', FAKE_UPDRAFT_SCAN: JSON.stringify({ roots: [stateRoot, home], marker: MARKER, out: scan }) };
  const result = await runJob({
    microvmId: 'mvm-1',
    payload: {
      version: 1, deliveryId: 'd', eventName: 'issues', region: 'eu-test-1', bucket: 'b', eventKey: 'events/d/event.json',
      resultKeyPrefix: 'results/d/', configPrefix: 'config/', secrets: { githubAppPrivateKey: 'key', agentEnv: 'env' },
      maximumDurationSeconds: 7200, watchdogReserveSeconds: 300, launchedAt: new Date().toISOString(),
      ...(enforced ? {} : { agentIsolation: 'disabled' }),
      benchmark: { runId: 'pilot', caseId: 'case-1', arm: 'fast' }, hiddenTests: spec({ sha: hidden, expectedTotal: 2, command: 'sh tests/hidden/run.sh >&3' }),
      ...(validate ? { validation: { base, reference: head } } : {}),
    },
  }, {
    ...deps,
    ...(enforced ? { isolation: { runtime, image: SANDBOX_IMAGE, nodePath: process.execPath, endpoints: [], filter: okFilter, connectTimeoutMs: 500, allowRunnerUser: true } } : {}),
    s3Get: async (_, key) => Buffer.from(objects[key]),
    s3List: async (_, prefix) => Object.keys(objects).filter((k) => k.startsWith(prefix)).map((key) => ({ key, size: objects[key].length })),
    s3Put: async () => {},
    getSecret: async (id) => (id === 'key' ? '-----BEGIN RSA PRIVATE KEY-----\nMIIfake\n-----END RSA PRIVATE KEY-----' : JSON.stringify(agentEnv)),
    terminate: async () => {},
    stateRoot,
    updraftCommand: [process.execPath, FAKE_UPDRAFT],
    logStream: { write: () => {} },
    retryDelayMs: 1,
  });
  return { result, calls, logs, found: fs.existsSync(scan) ? JSON.parse(fs.readFileSync(scan, 'utf8')) : null };
}

describe.runIf(onLinuxLikeHost)('runJob with hidden tests', { timeout: 60_000 }, () => {
  it.runIf(sandbox.usable)('fetches the hidden tests only after run-event, and every agent step in it, has exited, and runs them in the sandbox', async () => {
    const { result, found } = await benchJob({ enforced: true });
    // While run-event ran: no scratch checkout, and no file anywhere in the job's directories or the job user's home holds the hidden tests.
    expect(found).toEqual([]);
    expect(result).toMatchObject({ outcome: 'succeeded', isolation: { enforced: true }, hiddenTests: { status: 'passed', passed: 2, failed: 0, total: 2 } });
    expect(finishDetail(result).hiddenTests).toEqual(result.hiddenTests);
  });

  it('refuses them, fetching nothing, on a job whose agents ran with AgentIsolation disabled', async () => {
    const { result, calls, logs, found } = await benchJob({ enforced: false });
    expect(found).toEqual([]);
    expect(result).toMatchObject({ outcome: 'succeeded', isolation: { mode: 'disabled', enforced: false }, hiddenTests: { status: 'error' } });
    expect(calls()).toEqual([]);
    expect(logs.some((line) => line.includes('agent isolation was not enforced'))).toBe(true);
    expect(finishDetail(result).hiddenTests).toEqual({ status: 'error' });
  });

  it.runIf(sandbox.usable)('runs no agent for a case validation (#236): the hidden tests run at its two commits instead', async () => {
    const { result, found } = await benchJob({ enforced: true, validate: true });
    // run-event never ran: the fake one would have written its scan.
    expect(found).toBeNull();
    expect(result).toMatchObject({ outcome: 'succeeded', isolation: { enforced: true }, validation: { base: { status: 'failed' }, reference: { status: 'passed', total: 2 } } });
    expect(result).not.toHaveProperty('hiddenTests');
    expect(finishDetail(result).validation).toEqual(result.validation);
  });

  it('reports a validation as errors, fetching nothing, when isolation is not enforced', async () => {
    const { result, calls, found } = await benchJob({ enforced: false, validate: true });
    expect(found).toBeNull();
    expect(result.validation).toEqual({ base: { status: 'error' }, reference: { status: 'error' } });
    expect(calls()).toEqual([]);
  });

  it('leaves a job without hidden tests as it was', async () => {
    expect(finishDetail({ updraftOutcome: 'succeeded', summary: { prUrl: 'https://github.com/o/r/pull/7' } })).not.toHaveProperty('hiddenTests');
  });
});

describe('finishDetail routing', () => {
  const routed = { source: 'tier', pool: 'strong', tier: 'hard' };

  it('keeps a benchmark job fixed to the benchmark pool, with or without hidden tests', () => {
    const plain = finishDetail({ updraftOutcome: 'succeeded', benchmark: { runId: 'r', caseId: 'c', arm: 'a' }, summary: { routing: routed } });
    expect(plain.routing).toEqual({ source: 'fixed', pool: 'benchmark' });
    expect(plain).not.toHaveProperty('hiddenTests');
    const hidden = finishDetail({ updraftOutcome: 'succeeded', benchmark: { runId: 'r', caseId: 'c', arm: 'a' }, summary: { routing: routed }, hiddenTests: { status: 'passed', passed: 1, failed: 0, total: 1 } });
    expect(hidden.routing).toEqual({ source: 'fixed', pool: 'benchmark' });
    expect(hidden.hiddenTests).toMatchObject({ status: 'passed' });
  });

  it('reports the summary routing for an ordinary job', () => {
    expect(finishDetail({ updraftOutcome: 'succeeded', summary: { routing: routed } }).routing).toEqual(routed);
  });
});
