import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GitError, rejectedRefLines, runGit } from './git.js';

describe('rejectedRefLines', () => {
  it('keeps the refused refs of a push, with or without --porcelain, and nothing else', () => {
    expect(
      rejectedRefLines(
        'To https://github.com/acme/web.git\n' +
          '=\trefs/heads/a:refs/heads/a\t[up to date]\n' +
          '!\tabc:refs/heads/b\t[remote rejected] (refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission)\n' +
          ' ! [rejected]        c -> c (fetch first)\n' +
          'Done\n',
      ),
    ).toEqual([
      '! abc:refs/heads/b [remote rejected] (refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission)',
      '! [rejected]        c -> c (fetch first)',
    ]);
    expect(rejectedRefLines('')).toEqual([]);
  });
});

// A hook is a shell script: Git for Windows runs it, but not every Windows checkout has one.
describe.skipIf(process.platform === 'win32')('runGit on a push the remote refuses', { timeout: 30_000 }, () => {
  it('keeps stdout, where --porcelain reports why the ref was refused, beside stderr', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'updraft-git-'));
    const remote = join(dir, 'remote.git');
    const work = join(dir, 'work');
    await runGit(['init', '--quiet', '--bare', remote], { cwd: dir });
    const hook = join(remote, 'hooks', 'update');
    writeFileSync(hook, '#!/bin/sh\necho "no workflows for you" >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    await runGit(['init', '--quiet', work], { cwd: dir });
    await runGit(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--quiet', '--allow-empty', '-m', 'x'], { cwd: work });

    const err = await runGit(['push', '--porcelain', remote, 'HEAD:refs/heads/b'], { cwd: work }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(GitError);
    if (!(err instanceof GitError)) return;
    // stderr alone ends with git's closing line and never names the refused ref.
    expect(err.stderr).toContain('failed to push some refs');
    expect(err.stderr).toContain('remote: no workflows for you');
    expect(err.stderr).not.toContain('[remote rejected]');
    expect(rejectedRefLines(err.stdout)).toEqual(['! HEAD:refs/heads/b [remote rejected] (hook declined)']);
    expect(err.message).toContain('[remote rejected] (hook declined)');
  });
});
