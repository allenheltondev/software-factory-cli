// A benchmark case's hidden tests (#224; cloud/README.md, "Benchmark hidden tests"): a test suite
// the coding agent never sees, run against the job's final pull request head.
//
// runJob (job.mjs) calls runHiddenTests only after `updraft run-event` has exited, so after every
// agent step of the job (its own run, and any review or revision in the same run-event). Nothing
// of the hidden ref exists in the microVM before that: not in the clone or worktree the agents
// worked in, not in the state directory, not in any log. Then, as the job user:
//
//   1. a new, empty scratch repository in the state directory (never the agent's worktree);
//   2. one fetch from the job's own repository (the broker names it, from the job record) of
//      the pull request head (refs/pull/<n>/head) and the hidden ref, with the job's installation
//      token in the environment only (never in argv, a URL or a file); nothing is pushed;
//   3. a check that the hidden ref is at the pinned commit (`sha`), a checkout of the head, then
//      of exactly the given paths from that commit over it; every git step within the one budget;
//   4. the command, in the sandbox runtime with the same arguments the self-test uses for the
//      agents' and verify commands' containers (probeRunArgs): only the scratch checkout bound,
//      no variables but HOME, the microVM's network, under a time limit.
//
// Output goes to the runner's log (redacted there); only a status and counts leave the job.
import { spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { plainEnv, probeRunArgs, runAs } from './isolation.mjs';
import { parseTestOutput } from './telemetry-detail.mjs';

/** The most the hidden tests may take, fetch included; run-event's deadline leaves this much. */
export const HIDDEN_TESTS_TIMEOUT_MS = 10 * 60 * 1000;
const GIT_TIMEOUT_MS = 3 * 60 * 1000;
const MIN_RUN_MS = 30 * 1000;
const LOG_TAIL_CHARS = 4000;

// The same rules as cloud/server/src/benchmarks/hidden-tests.ts, checked again here.
const REF = /^refs\/[A-Za-z0-9._/-]{1,240}$/;
const VISIBLE_REF = /^refs\/(heads|tags|pull)\//;
const SEGMENT = /^[A-Za-z0-9_@+=,.-]+$/;
const REPOSITORY = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
const SHA = /^[0-9a-f]{40}$/;

function refOk(ref) {
  if (typeof ref !== 'string' || !REF.test(ref) || VISIBLE_REF.test(ref) || ref.includes('..')) return false;
  return ref.split('/').every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock'));
}

function pathOk(raw) {
  if (typeof raw !== 'string' || raw.length < 1 || raw.length > 256) return false;
  const parts = raw.endsWith('/') ? raw.slice(0, -1).split('/') : raw.split('/');
  return parts.every((part) => SEGMENT.test(part) && part !== '.' && part !== '..' && part.toLowerCase() !== '.git' && !part.startsWith('-'));
}

/** The spec the broker handed over, or null when it is not one this runner will run. */
export function hiddenTestsSpecOf(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { repository, ref, sha, paths, command, expectedTotal } = raw;
  if (typeof repository !== 'string' || !REPOSITORY.test(repository) || !refOk(ref) || typeof sha !== 'string' || !SHA.test(sha)) return null;
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > 50 || !paths.every(pathOk)) return null;
  if (typeof command !== 'string' || command.trim() === '' || command.length > 1000 || /[\u0000-\u001f\u007f]/.test(command)) return null;
  if (expectedTotal !== undefined && (!Number.isSafeInteger(expectedTotal) || expectedTotal < 1 || expectedTotal > 10_000_000)) return null;
  return { repository, ref, sha, paths: [...paths], command, ...(expectedTotal === undefined ? {} : { expectedTotal }) };
}

/**
 * The pull request whose head is the job's final head: where the review loop left it, else the
 * last job of the run that has one. Undefined when the job opened or updated none.
 */
export function finalPullRequest(summary) {
  if (!summary || typeof summary !== 'object') return undefined;
  const number = (n) => (Number.isSafeInteger(n) && n > 0 ? n : undefined);
  const fromUrl = (url) => (typeof url === 'string' ? number(Number(/\/pull\/([1-9][0-9]{0,9})$/.exec(url)?.[1])) : undefined);
  const loop = number(summary.loop?.pullRequest);
  if (loop) return loop;
  const jobs = [summary, ...(Array.isArray(summary.jobs) ? summary.jobs : []), ...(Array.isArray(summary.followOnJobs) ? summary.followOnJobs : [])];
  for (const job of jobs.reverse()) {
    const found = number(job?.prNumber) ?? fromUrl(job?.prUrl);
    if (found) return found;
  }
  return undefined;
}

/**
 * How a run of the command reads: `error` when it never ran as a test (killed at the time limit,
 * the sandbox could not start it, not found), or it exited non-zero with every counted test
 * passing; `failed` when it exited non-zero otherwise (a failing test, or code that does not
 * build), or printed a failing count. A pass requires positive counts covering the suite.
 */
export function hiddenTestsOutcome({ code, output, expectedTotal }) {
  const parsed = parseTestOutput(output);
  const counts = parsed ? { passed: parsed.passed, failed: parsed.failed, total: parsed.total } : {};
  if (code === null || code === undefined || code === 125 || code === 126 || code === 127) return { status: 'error', ...counts };
  if (code === 0) {
    if (parsed?.failed > 0) return { status: 'failed', ...counts };
    if (expectedTotal !== undefined && parsed?.total !== expectedTotal) return { status: 'error', ...counts };
    // Without a pinned total, a positive summary is descriptive only.
    return { status: parsed?.passed > 0 && parsed.passed === parsed.total ? 'passed' : 'error', ...counts };
  }
  return { status: parsed && parsed.failed === 0 ? 'error' : 'failed', ...counts };
}

const lastLine = (text) => String(text ?? '').trim().split('\n').filter(Boolean).pop() ?? '';

/**
 * Runs the hidden tests once; never throws. Returns the result for the Job Finished event:
 * `{ status, passed?, failed?, total?, durationMs? }`.
 *
 * @param {{ spec: unknown, summary: object | null, commit?: string, stateDir?: string, timeoutMs: number, registerStop?: (stop: () => void) => void, isolationEnforced?: boolean }} input
 *   commit: a case validation's (#236) commit to run them at, in place of the job's pull request head
 *   isolationEnforced: the job's agents ran inside the proven sandbox boundary (result.isolation.enforced); anything else is `error`
 *   registerStop: hands over what stops them (the microVM is terminating): every process killed, nothing more started
 * @param {object} deps runJob's: jobUser, baseEnv, isolation (runtime, image, runtimeEnv),
 *   githubToken, log, now, spawn; `git` and `githubUrl` (tests) default to git and https://github.com
 */
export async function runHiddenTests({ spec: raw, summary, commit, stateDir, timeoutMs, registerStop, isolationEnforced }, deps) {
  const now = deps.now ?? Date.now;
  // Every process started here, so that a terminating microVM can stop them (runAs starts each in its own group).
  const children = new Set();
  let stopped = false;
  registerStop?.(() => {
    stopped = true;
    for (const child of children) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // gone
      }
    }
  });
  const tracked = {
    ...deps,
    spawn: (...args) => {
      const child = (deps.spawn ?? nodeSpawn)(...args);
      children.add(child);
      child.on('close', () => children.delete(child));
      return child;
    },
  };
  const started = now();
  const spec = hiddenTestsSpecOf(raw);
  if (!spec) {
    deps.log('hidden tests: error: the spec is not one this runner runs');
    return { status: 'error' };
  }
  // Hidden by the sandbox boundary, not by GitHub permissions: without it the agents could read the
  // job's installation token and fetch the hidden ref themselves, so the result would mean nothing.
  if (isolationEnforced !== true) {
    deps.log('hidden tests: error: agent isolation was not enforced for this job, so the agents could have read the hidden ref; not fetched, not run');
    return { status: 'error' };
  }
  if (commit !== undefined && !SHA.test(commit)) {
    deps.log('hidden tests: error: the commit to run them at is not a sha');
    return { status: 'error' };
  }
  const pr = commit ? undefined : finalPullRequest(summary);
  if ((!pr && !commit) || !stateDir) {
    deps.log('hidden tests: not run, the job reached no pull request head');
    return { status: 'not-run' };
  }
  let token;
  const scrub = (text) => (token ? String(text).split(token).join('[redacted]') : String(text));
  const fail = (why) => {
    deps.log(`hidden tests: error: ${scrub(why)}`);
    return { status: 'error', durationMs: Math.max(0, now() - started) };
  };
  const iso = deps.isolation;
  if (!iso?.runtime || !iso.image) return fail('there is no sandbox runtime to run them in');
  if (!(timeoutMs >= MIN_RUN_MS)) return fail('not enough time is left before the watchdog');
  try {
    token = (await deps.githubToken?.())?.token;
  } catch (error) {
    return fail(`no GitHub token: ${error?.message ?? error}`);
  }
  if (typeof token !== 'string' || token === '') return fail('no GitHub token for the job\'s repository');

  const git = deps.git ?? 'git';
  const base = deps.githubUrl ?? 'https://github.com';
  const tag = randomBytes(6).toString('hex');
  const dir = path.join(stateDir, `hidden-tests-${tag}`);
  // The token reaches git only through these variables, scoped to GitHub; none of git's other config is read.
  const gitEnv = plainEnv(deps, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_LITERAL_PATHSPECS: '1',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${base}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
  });
  try {
    await fs.mkdir(dir, { mode: 0o700 });
    const { uid, gid } = deps.jobUser;
    if (uid !== undefined && gid !== undefined) await fs.chown(dir, uid, gid);
    const head = commit ?? summary.loop?.headSha ?? summary.headSha;
    const steps = [
      ['init', '-q', dir],
      ['-C', dir, 'fetch', '--no-tags', '--depth=1', '--quiet', `${base}/${spec.repository}.git`, commit ? `+${commit}:refs/updraft-hidden/head` : `+refs/pull/${pr}/head:refs/updraft-hidden/head`, `+${spec.ref}:refs/updraft-hidden/tests`],
      // The grader revision is pinned: the ref must still point at the commit the dispatcher named.
      ['-C', dir, 'rev-parse', '--verify', '--quiet', 'refs/updraft-hidden/tests^{commit}'],
      ...(head ? [['-C', dir, 'rev-parse', '--verify', '--quiet', 'refs/updraft-hidden/head^{commit}']] : []),
      ['-C', dir, 'checkout', '-q', '--detach', 'refs/updraft-hidden/head'],
      ['-C', dir, 'checkout', '-q', spec.sha, '--', ...spec.paths],
    ];
    for (const args of steps) {
      const name = args[0] === '-C' ? args[2] : args[0];
      if (stopped) return fail('the microVM is terminating');
      // One budget for the whole step, git included: never more than what is left of it.
      const remaining = timeoutMs - (now() - started);
      if (remaining < MIN_RUN_MS) return fail(`the time limit was reached before git ${name}`);
      const done = await runAs(tracked, git, args, { env: gitEnv, cwd: dir, timeoutMs: Math.min(GIT_TIMEOUT_MS, remaining) });
      if (done.code !== 0) return fail(`git ${name} failed (${done.code === null ? 'no exit code' : `exit ${done.code}`}): ${lastLine(done.stderr)}`);
      if (name === 'rev-parse' && args.at(-1) === 'refs/updraft-hidden/head^{commit}') {
        if (done.stdout.trim() !== head) return fail(commit ? `fetched ${done.stdout.trim().slice(0, 12)}, not ${head.slice(0, 12)}` : 'the pull request changed after the benchmark finished');
        continue;
      }
      if (name === 'rev-parse' && done.stdout.trim() !== spec.sha) return fail(`${spec.ref} is at ${done.stdout.trim().slice(0, 12)}, not the pinned ${spec.sha.slice(0, 12)}`);
    }

    const left = timeoutMs - (now() - started);
    if (stopped) return fail('the microVM is terminating');
    if (left < MIN_RUN_MS) return fail('not enough time is left before the watchdog');
    const user = deps.jobUser.uid !== undefined && deps.jobUser.gid !== undefined ? `${deps.jobUser.uid}:${deps.jobUser.gid}` : undefined;
    // Reserve the captured stdout for the pinned grader's report. The trusted
    // launcher closes fd 3 on submission processes, whose logs go to stderr.
    const pinned = spec.expectedTotal !== undefined;
    const command = pinned ? `exec 3>&1 1>&2\n${spec.command}` : spec.command;
    const args = probeRunArgs({ name: `updraft-hidden-tests-${tag}`, image: iso.image, user, workdir: dir, command: ['/bin/sh', '-c', command] });
    const ranAt = now();
    const ran = await runAs(tracked, iso.runtime, args, { env: plainEnv(deps, { ...iso.runtimeEnv }), cwd: dir, timeoutMs: left });
    const durationMs = Math.max(0, now() - ranAt);
    const output = `${ran.stdout}\n${ran.stderr}`;
    const result = { ...hiddenTestsOutcome({ code: ran.code, output: pinned ? ran.stdout : output, expectedTotal: spec.expectedTotal }), durationMs };
    const counts = result.total !== undefined ? `, ${result.passed} passed, ${result.failed} failed of ${result.total}` : '';
    deps.log(`hidden tests: ${result.status} (${ran.code === null ? 'no exit code: stopped at the time limit or could not start' : `exit ${ran.code}`}${counts}) in ${Math.round(durationMs / 1000)} s`);
    if (stopped) return fail('stopped: the microVM is terminating');
    if (result.status !== 'passed') deps.log(`hidden tests output (tail):\n${scrub(output.slice(-LOG_TAIL_CHARS))}`);
    return result;
  } catch (error) {
    return fail(error?.message ?? String(error));
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * A benchmark case validation (#236): the hidden tests at the base commit, where they must fail,
 * then at the reference commit, where they must pass with every expected test. No agent ran in
 * this job; the same sandbox and rules as grading apply to both runs. Never throws. Returns
 * `{ base, reference }`, each as runHiddenTests reports it; the broker works out the status.
 *
 * @param {{ spec: unknown, validation: unknown, stateDir?: string, timeoutMs: number, registerStop?: (stop: () => void) => void, isolationEnforced?: boolean }} input
 */
export async function runValidation({ spec, validation, stateDir, timeoutMs, registerStop, isolationEnforced }, deps) {
  const now = deps.now ?? Date.now;
  const target = validation && typeof validation === 'object' ? validation : {};
  if (!SHA.test(target.base ?? '') || !SHA.test(target.reference ?? '')) {
    deps.log('validation: error: the base and reference commits are not shas');
    return { base: { status: 'error' }, reference: { status: 'error' } };
  }
  const started = now();
  const at = async (name, commit) => {
    const left = timeoutMs - (now() - started);
    deps.log(`validation: running the hidden tests at the ${name} commit ${commit.slice(0, 12)}`);
    return runHiddenTests({ spec, summary: null, commit, stateDir, timeoutMs: Math.min(HIDDEN_TESTS_TIMEOUT_MS, left), registerStop, isolationEnforced }, deps);
  };
  const base = await at('base', target.base);
  const reference = await at('reference', target.reference);
  return { base, reference };
}
