import { describe, expect, it } from 'vitest';
import { createGitHubApi, GitHubError } from './client.js';

describe('the GitHub client', () => {
  it('comments on an issue with the installation token', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const api = createGitHubApi(async (url, init) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ id: 1 }), { status: 201 });
    });
    await api.createIssueComment('ghs_x', 'acme/web', 12, 'over quota');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.github.com/repos/acme/web/issues/12/comments');
    expect(calls[0]!.init.method).toBe('POST');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ body: 'over quota' });
    expect(new Headers(calls[0]!.init.headers).get('authorization')).toBe('Bearer ghs_x');
  });

  it('says whether a refused comment was a rate limit, or a refusal for good', async () => {
    const refusing = (status: number, headers: Record<string, string> = {}) =>
      createGitHubApi(async () => new Response('{}', { status, headers })).createIssueComment('ghs_x', 'acme/web', 12, 'x').catch((e: GitHubError) => e);
    expect(await refusing(403)).toMatchObject({ status: 403, rateLimited: false });
    expect(await refusing(403, { 'x-ratelimit-remaining': '0' })).toMatchObject({ status: 403, rateLimited: true });
    expect(await refusing(403, { 'retry-after': '60' })).toMatchObject({ status: 403, rateLimited: true });
    expect(await refusing(429)).toMatchObject({ status: 429, rateLimited: true });
    expect(await refusing(404)).toMatchObject({ status: 404, rateLimited: false });
  });

  it("reads a repository's visibility, failing closed when GitHub says nothing", async () => {
    const reading = (body: object) => createGitHubApi(async (url) => {
      expect(String(url)).toBe('https://api.github.com/repos/acme/web');
      return new Response(JSON.stringify(body), { status: 200 });
    }).repositoryVisibility!('ghs_x', 'acme/web');
    expect(await reading({ id: 9, private: true, visibility: 'private' })).toEqual({ id: 9, visibility: 'private' });
    expect(await reading({ id: 9, private: true, visibility: 'internal' })).toEqual({ id: 9, visibility: 'internal' });
    expect(await reading({ id: 9, private: false })).toEqual({ id: 9, visibility: 'public' });
    expect(await reading({ id: 9 })).toEqual({ id: 9 });
  });

  it('lists the open issues with a label, leaving out pull requests and stopping at the limit', async () => {
    const urls: string[] = [];
    const page = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({ number: from + i, title: `Issue ${from + i}`, body: i === 2 ? null : `Body ${from + i}`, ...(i === 0 ? { pull_request: {} } : {}) }));
    const api = createGitHubApi(async (url) => {
      urls.push(String(url));
      return new Response(JSON.stringify(urls.length === 1 ? page(1, 100) : page(101, 3)), { status: 200 });
    });
    const all = await api.openIssuesWithLabel!('ghs_x', 'acme/web', 'updraft:benchmark', 300);
    expect(urls[0]).toBe('https://api.github.com/repos/acme/web/issues?state=open&labels=updraft%3Abenchmark&sort=created&direction=desc&per_page=100&page=1');
    expect(urls[1]).toContain('&page=2');
    expect(all.issues).toHaveLength(99 + 2);
    expect(all.issues[0]).toEqual({ number: 2, title: 'Issue 2', body: 'Body 2' });
    // No body: '', as the worker reads it.
    expect(all.issues[1]).toEqual({ number: 3, title: 'Issue 3', body: '' });
    expect(all.truncated).toBe(false);

    urls.length = 0;
    const capped = await api.openIssuesWithLabel!('ghs_x', 'acme/web', 'updraft:benchmark', 5);
    expect(capped.issues.map((issue) => issue.number)).toEqual([2, 3, 4, 5, 6]);
    expect(capped.truncated).toBe(true);
  });

  it('lists the refs under a prefix with the commit each points at', async () => {
    const api = createGitHubApi(async (url) => {
      expect(String(url)).toBe('https://api.github.com/repos/acme/web/git/matching-refs/updraft/hidden/');
      return new Response(JSON.stringify([
        { ref: 'refs/updraft/hidden/a', object: { sha: 'a'.repeat(40), type: 'commit' } },
        { ref: 'refs/updraft/hidden/b', object: { sha: 'b'.repeat(40), type: 'commit' } },
        { ref: 'refs/updraft/hidden/broken' },
      ]), { status: 200 });
    });
    expect(await api.matchingRefs!('ghs_x', 'acme/web', 'updraft/hidden/', 10)).toEqual({
      refs: [{ ref: 'refs/updraft/hidden/a', sha: 'a'.repeat(40) }, { ref: 'refs/updraft/hidden/b', sha: 'b'.repeat(40) }],
      truncated: false,
    });
    expect(await api.matchingRefs!('ghs_x', 'acme/web', 'updraft/hidden/', 1)).toEqual({
      refs: [{ ref: 'refs/updraft/hidden/a', sha: 'a'.repeat(40) }],
      truncated: true,
    });
  });

  it('resolves a branch, tag or sha to its commit, and says when it names none (#236)', async () => {
    const urls: string[] = [];
    const api = createGitHubApi(async (url) => {
      urls.push(String(url));
      if (String(url).endsWith('/gone')) return new Response('{}', { status: 404 });
      if (String(url).endsWith('/bad')) return new Response('{}', { status: 422 });
      if (String(url).endsWith('/odd')) return new Response(JSON.stringify({ sha: 'not-a-sha' }), { status: 200 });
      if (String(url).endsWith('/down')) return new Response('{}', { status: 500 });
      return new Response(JSON.stringify({ sha: 'c'.repeat(40) }), { status: 200 });
    });
    expect(await api.commitSha!('ghs_x', 'acme/web', 'solution/retry')).toBe('c'.repeat(40));
    expect(urls[0]).toBe('https://api.github.com/repos/acme/web/commits/solution/retry');
    expect(await api.commitSha!('ghs_x', 'acme/web', 'gone')).toBeNull();
    expect(await api.commitSha!('ghs_x', 'acme/web', 'bad')).toBeNull();
    expect(await api.commitSha!('ghs_x', 'acme/web', 'odd')).toBeNull();
    await expect(api.commitSha!('ghs_x', 'acme/web', 'down')).rejects.toThrow('GET /repos/commits failed (500)');
  });

  it('reads an installation with its permissions and the events it is subscribed to', async () => {
    const api = createGitHubApi(async () => new Response(JSON.stringify({ id: 7, account: { id: 1, login: 'acme', type: 'Organization' }, suspended_at: null,
      permissions: { contents: 'write', bogus: 3 }, events: ['issues', 'check_suite', 4] }), { status: 200 }));
    expect(await api.getInstallation('jwt', 7)).toEqual({ id: 7, account: { id: 1, login: 'acme', type: 'Organization' }, suspendedAt: null,
      permissions: { contents: 'write' }, events: ['issues', 'check_suite'] });
    const silent = createGitHubApi(async () => new Response(JSON.stringify({ id: 7, account: { id: 1, login: 'acme', type: 'User' }, suspended_at: null }), { status: 200 }));
    expect(await silent.getInstallation('jwt', 7)).not.toHaveProperty('events');
  });

  it('says when the installation reaches more repositories than it lists', async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ id: i, full_name: `acme/r${i}`, private: false, html_url: '' }));
    const many = createGitHubApi(async () => new Response(JSON.stringify({ repositories: full }), { status: 200 }));
    const listed = await many.listInstallationRepositories('ghs_x');
    expect(listed).toHaveLength(1000);
    expect(listed.truncated).toBe(true);
    const few = createGitHubApi(async () => new Response(JSON.stringify({ repositories: full.slice(0, 3) }), { status: 200 }));
    expect((await few.listInstallationRepositories('ghs_x')).truncated).toBeUndefined();
  });

  it('fails on a refused comment', async () => {
    const api = createGitHubApi(async () => new Response('{}', { status: 403 }));
    await expect(api.createIssueComment('ghs_x', 'acme/web', 12, 'x')).rejects.toBeInstanceOf(GitHubError);
  });

  it('posts a comment it can edit later, finds it again by its marker, and edits it in place', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const api = createGitHubApi(async (url, init) => {
      calls.push({ url: String(url), init: init ?? {} });
      if (String(url).includes('/comments?')) {
        return new Response(JSON.stringify([{ id: 5, body: 'someone else <!-- updraft-queue: job_a -->', user: { login: 'mallory' } }, { id: 6, body: 'x <!-- updraft-queue: job_a -->', user: { login: 'updraft[bot]' } }]), { status: 200 });
      }
      return new Response(JSON.stringify({ id: 77 }), { status: 201 });
    });
    expect(await api.postIssueComment!('ghs_x', 'acme/web', 12, 'queued')).toBe(77);
    // Only the App's own comment counts: anyone can paste a marker.
    expect(await api.findIssueComment!('ghs_x', 'acme/web', 12, '<!-- updraft-queue: job_a -->', 'updraft[bot]')).toBe(6);
    expect(await api.findIssueComment!('ghs_x', 'acme/web', 12, '<!-- updraft-queue: job_b -->', 'updraft[bot]')).toBeNull();
    await api.updateIssueComment!('ghs_x', 'acme/web', 77, 'started');
    expect(calls.at(-1)!.url).toBe('https://api.github.com/repos/acme/web/issues/comments/77');
    expect(calls.at(-1)!.init.method).toBe('PATCH');
  });

  it('reads a pull request\'s state and head', async () => {
    const api = createGitHubApi(async () => new Response(JSON.stringify({ state: 'closed', merged: true, head: { sha: 'abc', ref: 'updraft/x' } }), { status: 200 }));
    expect(await api.pullRequestHead!('ghs_x', 'acme/web', 12)).toEqual({ state: 'closed', merged: true, headSha: 'abc', headRef: 'updraft/x', headRepoId: null });
    const own = createGitHubApi(async () => new Response(JSON.stringify({ state: 'open', merged: false, head: { sha: 'abc', ref: 'updraft/x', repo: { id: 9 } } }), { status: 200 }));
    expect(await own.pullRequestHead!('ghs_x', 'acme/web', 12)).toMatchObject({ headRepoId: 9 });
  });

  it('counts a commit\'s check runs and statuses together, and says when a listing was not read to its end', async () => {
    const urls: string[] = [];
    const api = createGitHubApi(async (url) => {
      urls.push(String(url));
      if (String(url).includes('/check-runs')) {
        return new Response(JSON.stringify({ total_count: 3, check_runs: [{ status: 'completed', conclusion: 'success' }, { status: 'completed', conclusion: 'failure' }, { status: 'in_progress' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ total_count: 2, statuses: [{ state: 'success' }, { state: 'error' }] }), { status: 200 });
    });
    expect(await api.commitChecks!('ghs_x', 'acme/web', 'abc')).toEqual({ total: 5, pending: 1, failed: 2, passed: 2, complete: true });
    expect(urls[0]).toBe('https://api.github.com/repos/acme/web/commits/abc/check-runs?per_page=100&page=1');

    const partial = createGitHubApi(async (url) =>
      String(url).includes('/check-runs')
        ? new Response(JSON.stringify({ total_count: 5, check_runs: [{ status: 'completed', conclusion: 'success' }] }), { status: 200 })
        : new Response(JSON.stringify({ total_count: 0, statuses: [] }), { status: 200 }),
    );
    expect((await partial.commitChecks!('ghs_x', 'acme/web', 'abc')).complete).toBe(false);
  });

  it('lists open labeled issues without pull requests, and finds the newest application of a label', async () => {
    const urls: string[] = [];
    const api = createGitHubApi(async (url) => {
      urls.push(String(url));
      if (String(url).includes('/events')) {
        return new Response(JSON.stringify([
          { id: 1, event: 'labeled', label: { name: 'Updraft' }, actor: { login: 'old' }, created_at: '2026-11-20T00:00:00Z' },
          { id: 2, event: 'unlabeled', label: { name: 'updraft' }, actor: { login: 'x' }, created_at: '2026-11-21T00:00:00Z' },
          { id: 3, event: 'labeled', label: { name: 'updraft' }, actor: { login: 'pat' }, created_at: '2026-11-22T00:00:00Z' },
          { id: 4, event: 'labeled', label: { name: 'other' }, actor: { login: 'y' }, created_at: '2026-11-23T00:00:00Z' },
        ]), { status: 200 });
      }
      return new Response(JSON.stringify([
        { number: 7, title: 'a', html_url: 'u7', labels: [{ name: 'updraft' }] },
        { number: 8, title: 'pr', html_url: 'u8', labels: [], pull_request: {} },
      ]), { status: 200 });
    });
    expect(await api.labeledIssues!('ghs_x', 'acme/web', 'updraft', '2026-11-24T00:00:00Z', 20)).toEqual([{ number: 7, title: 'a', htmlUrl: 'u7', labels: ['updraft'] }]);
    expect(urls[0]).toContain('/repos/acme/web/issues?state=open&labels=updraft&since=2026-11-24T00%3A00%3A00Z');
    expect(await api.latestLabelEvent!('ghs_x', 'acme/web', 7, 'UPDRAFT')).toEqual({ id: 3, actor: 'pat', createdAt: '2026-11-22T00:00:00Z', label: 'updraft' });
  });

  it('lists the branches under a prefix, and nothing else', async () => {
    const urls: string[] = [];
    const api = createGitHubApi(async (url) => {
      urls.push(String(url));
      return new Response(JSON.stringify([{ ref: 'refs/heads/updraft/issue-7-job_a' }, { ref: 'refs/heads/updraft/issue-7-job_b-2' }, { ref: 'refs/tags/updraft/issue-7-x' }]), { status: 200 });
    });
    expect(await api.matchingBranches!('ghs_x', 'acme/web', 'updraft/issue-7-', 5)).toEqual(['updraft/issue-7-job_a', 'updraft/issue-7-job_b-2']);
    expect(urls[0]).toBe('https://api.github.com/repos/acme/web/git/matching-refs/heads/updraft/issue-7-');
    expect(await api.matchingBranches!('ghs_x', 'acme/web', 'updraft/issue-7-', 1)).toHaveLength(1);
    await expect(createGitHubApi(async () => new Response('{}', { status: 403 })).matchingBranches!('ghs_x', 'acme/web', 'updraft/issue-7-', 5)).rejects.toBeInstanceOf(GitHubError);
  });

  it("reads a branch's commit from its git ref (#199): null for no such branch, an error otherwise", async () => {
    const urls: string[] = [];
    const sha = 'b'.repeat(40);
    const api = createGitHubApi(async (url) => {
      urls.push(String(url));
      return String(url).endsWith('/gone') ? new Response('{}', { status: 404 }) : new Response(JSON.stringify({ ref: 'refs/heads/updraft/issue-7-job_a', object: { sha, type: 'commit' } }), { status: 200 });
    });
    expect(await api.branchHead!('ghs_x', 'acme/web', 'updraft/issue-7-job_a')).toBe(sha);
    expect(urls[0]).toBe('https://api.github.com/repos/acme/web/git/ref/heads/updraft/issue-7-job_a');
    expect(await api.branchHead!('ghs_x', 'acme/web', 'gone')).toBeNull();
    // Another ref than the one asked for is not that branch.
    expect(await api.branchHead!('ghs_x', 'acme/web', 'updraft/issue-7')).toBeNull();
    await expect(createGitHubApi(async () => new Response('{}', { status: 403 })).branchHead!('ghs_x', 'acme/web', 'x')).rejects.toBeInstanceOf(GitHubError);
  });

  it('finds pull requests in any state from a head prefix since a time, and says when it could not look that far', async () => {
    const urls: string[] = [];
    const page = (n: number) => Array.from({ length: 100 }, (_, i) => ({ number: n * 100 + i, created_at: '2026-11-25T00:00:00Z', head: { ref: i === 3 ? 'updraft/issue-7-job_x-2' : 'feature' } }));
    const api = createGitHubApi(async (url) => {
      urls.push(String(url));
      return new Response(JSON.stringify([
        { number: 21, created_at: '2026-11-25T10:00:00Z', state: 'closed', merged_at: 'x', head: { ref: 'updraft/issue-7-job_a' } },
        { number: 20, created_at: '2026-11-25T09:00:00Z', head: { ref: 'updraft/issue-70-job_b' } },
        { number: 19, created_at: '2026-11-24T00:00:00Z', head: { ref: 'updraft/issue-7-job_old' } },
      ]), { status: 200 });
    });
    expect(await api.pullRequestsByHeadPrefix!('ghs_x', 'acme/web', 'updraft/issue-7-', '2026-11-25T00:00:00Z')).toEqual({ numbers: [21], complete: true });
    expect(urls[0]).toBe('https://api.github.com/repos/acme/web/pulls?state=all&sort=created&direction=desc&per_page=100&page=1');
    let n = 0;
    const endless = createGitHubApi(async () => new Response(JSON.stringify(page(n++)), { status: 200 }));
    const out = await endless.pullRequestsByHeadPrefix!('ghs_x', 'acme/web', 'updraft/issue-7-', '2026-11-01T00:00:00Z');
    expect(out.complete).toBe(false);
    expect(out.numbers).toContain(3);
  });
});
