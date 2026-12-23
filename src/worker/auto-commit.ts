// The auto-commit backstop: publication pushes commits, so whatever a finished agent left
// uncommitted would be lost, silently when it made no commit at all. The worker commits it
// instead, on the job branch, before verification and publication. Every adapter gets the same.
//
// This runs git on the host in a worktree the agent wrote, so it stays with commands that execute
// nothing the agent controls: hooks are off, and files are staged with `git update-index`, not
// `git add`, which runs `git status` inside a changed submodule under that repository's own config
// (see SummaryInput.untrustedWorktree in run-summary.ts).
import { join } from 'node:path';
import type { CommitIdentity } from '../github/credentials.js';
import { commitIdentityEnv } from '../github/credentials.js';
import { GitError, runGit } from '../git/git.js';
import type { AutoCommitSummary } from '../types.js';

const GIT_TIMEOUT_MS = 5 * 60_000;
const MAX_LEFT_OUT = 10;

/**
 * Who an auto-commit is by when github.app.commitAsApp names no App bot. The address is under a
 * reserved domain on purpose: a users.noreply.github.com one could belong to somebody's account.
 */
export const AUTO_COMMIT_IDENTITY: CommitIdentity = { name: 'updraft-bot', email: 'updraft-bot@updraft.invalid' };

export type AutoCommitResult =
  /** Nothing uncommitted (ignored files don't count). */
  | { status: 'clean' }
  | { status: 'committed'; commit: AutoCommitSummary }
  /** Changes that no commit of this repository can hold, on top of commits the agent made. */
  | { status: 'left-out'; leftOut: string[] }
  /** There are changes, or git could not tell, and they are not all committed. */
  | { status: 'failed'; error: string }
  /** `signal` stopped it: the run was canceled or the worker is shutting down. */
  | { status: 'stopped' };

export interface AutoCommitInput {
  worktree: string;
  /** The job branch; the commit is only ever made on it. */
  branch: string;
  baseSha: string;
  issueNumber: number;
  /** The App's bot when github.app.commitAsApp is on, as for the agent's own commits. */
  identity?: CommitIdentity | null;
  git?: string;
  /** The run's cancellation and the worker's shutdown. */
  signal?: AbortSignal;
  /** A contained agent wrote the worktree: don't look inside submodules (run-summary.ts). */
  untrustedWorktree?: boolean;
}

export function autoCommitMessage(issueNumber: number): string {
  return `Updraft auto-commit: agent left uncommitted changes (#${issueNumber})`;
}

const files = (n: number) => `${n} file${n === 1 ? '' : 's'}`;

/** The run.log line for a commit the backstop made. */
export function autoCommitLine(c: AutoCommitSummary): string {
  return `auto-commit: ${files(c.files)} committed by Updraft backstop (${c.sha.slice(0, 12)})`;
}

export function leftOutLine(paths: readonly string[]): string {
  const more = paths.length > MAX_LEFT_OUT ? `, and ${paths.length - MAX_LEFT_OUT} more` : '';
  return `not committed (a nested git repository, or changes inside a submodule): ${paths.slice(0, MAX_LEFT_OUT).map((p) => JSON.stringify(p)).join(', ')}${more}`;
}

/** Git's own first line of complaint; GitError.message leads with the options every command here gets. */
function reason(err: unknown): string {
  if (err instanceof GitError) return err.stderr.split(/\r?\n/).find((l) => /^(fatal|error): /.test(l)) ?? err.message;
  return err instanceof Error ? err.message : String(err);
}

const zList = (out: string) => out.split('\0').filter(Boolean);

/** Commit everything uncommitted in a finished agent's worktree. Never throws. */
export async function autoCommit(o: AutoCommitInput): Promise<AutoCommitResult> {
  const timeout = AbortSignal.timeout(GIT_TIMEOUT_MS);
  const signal = o.signal ? AbortSignal.any([o.signal, timeout]) : timeout;
  const git = async (args: string[], input?: string): Promise<string> => {
    // `.git` is a file in a linked worktree, so nothing can exist below it: no hook is found.
    const config = ['-c', `core.hooksPath=${join(o.worktree, '.git', 'no-hooks')}`, '-c', 'gc.auto=0', '-c', 'maintenance.auto=false'];
    const env = { ...process.env, ...commitIdentityEnv(o.identity ?? AUTO_COMMIT_IDENTITY) };
    return (await runGit([...config, ...args], { cwd: o.worktree, git: o.git, signal, env, ...(input !== undefined ? { input } : {}) })).stdout;
  };
  /** Paths `git status` reports, whatever the user's status.* settings hide. */
  const uncommitted = async (): Promise<string[]> => {
    const out = await git(['status', '--porcelain', '-z', '--no-renames', '--untracked-files=normal', `--ignore-submodules=${o.untrustedWorktree ? 'dirty' : 'none'}`]);
    return zList(out).map((e) => e.slice(3));
  };
  /**
   * Staged gitlinks HEAD does not have and the staged .gitmodules does not register: nested
   * repositories, staged by the agent's own `git add` or found where a tracked file was.
   */
  const strayGitlinks = async (): Promise<string[]> => {
    // ":<old mode> <new mode> <old> <new> <status>", then the path.
    const raw = zList(await git(['diff-index', '--cached', '--raw', '--no-renames', '-z', 'HEAD']));
    const added = raw.filter((_, i) => i % 2 === 1 && /^:(?!160000)\d+ 160000 /.test(raw[i - 1]!));
    if (!added.length) return [];
    const registered = new Set<string>();
    if (await git(['ls-files', '-z', '--', '.gitmodules'])) {
      const entries = await git(['config', '--blob', ':.gitmodules', '-z', '--get-regexp', '^submodule\\..*\\.path$']).catch((err: unknown) => {
        if (err instanceof GitError && err.exitCode === 1) return ''; // no submodule has a path
        throw err;
      });
      for (const e of zList(entries)) registered.add(e.slice(e.indexOf('\n') + 1));
    }
    return added.filter((p) => !registered.has(p));
  };
  let found = 0;
  try {
    found = (await uncommitted()).length;
    if (found === 0) return { status: 'clean' };

    const head = (await git(['rev-parse', '--symbolic-full-name', 'HEAD'])).trim();
    if (head !== `refs/heads/${o.branch}`) {
      throw new Error(`the agent left the worktree on ${head === 'HEAD' ? 'a detached HEAD' : head}, not on the job branch ${o.branch}`);
    }
    if (await git(['ls-files', '--unmerged', '-z'])) throw new Error('the agent left unresolved merge conflicts');

    const tracked = zList(await git(['diff-files', '--name-only', '-z', '--ignore-submodules=dirty']));
    // A nested repository is listed with a trailing slash. Committing one would publish a pointer
    // to a commit nobody else has, not its files.
    const untracked = zList(await git(['ls-files', '--others', '--exclude-standard', '-z'])).filter((p) => !p.endsWith('/'));
    const paths = [...tracked, ...untracked];
    if (paths.length) await git(['update-index', '--add', '--remove', '--replace', '-z', '--stdin'], paths.map((p) => `${p}\0`).join(''));
    const strays = await strayGitlinks();
    // Out of the index only; the files stay, and `leftOut` below names them.
    if (strays.length) await git(['update-index', '--force-remove', '-z', '--stdin'], strays.map((p) => `${p}\0`).join(''));

    const staged = zList(await git(['diff-index', '--cached', '--name-only', '-z', 'HEAD']));
    if (staged.length) await git(['commit', '--quiet', '--no-verify', '--no-gpg-sign', '-m', autoCommitMessage(o.issueNumber)]);
    const leftOut = await uncommitted();
    if (staged.length) {
      const sha = (await git(['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
      return { status: 'committed', commit: { sha, files: staged.length, ...(leftOut.length ? { leftOut } : {}) } };
    }
    // Only a stale index: git says nothing is uncommitted after all.
    if (!leftOut.length) return { status: 'clean' };
    if (Number((await git(['rev-list', '--count', `${o.baseSha}..HEAD`])).trim()) > 0) return { status: 'left-out', leftOut };
    throw new Error(leftOutLine(leftOut));
  } catch (err) {
    if (o.signal?.aborted) return { status: 'stopped' };
    const why = reason(err);
    return {
      status: 'failed',
      error: found
        ? `auto-commit failed: the agent left ${found} uncommitted change(s) that Updraft could not commit, so nothing is published: ${why}`
        : `auto-commit failed: Updraft could not tell whether the agent left uncommitted changes, so nothing is published: ${why}`,
    };
  }
}
