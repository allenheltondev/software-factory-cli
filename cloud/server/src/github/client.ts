/**
 * The GitHub calls Updraft Cloud makes, behind an interface so the flows can be tested without
 * GitHub. Two kinds of credential:
 *   - a user-to-server token from the App's user authorization (link) or from "request user
 *     authorization during installation" (install). It proves who the GitHub user is and what they
 *     may see. It is used within the request that obtained it and never stored.
 *   - the App's JWT, and installation tokens minted from it, for the App's own view.
 */

import { repoPermissionOf } from '../../../../src/control/commands.js';

export interface GitHubUser {
  id: number;
  login: string;
}

export interface GitHubAccount {
  id: number;
  login: string;
  type: 'User' | 'Organization' | string;
}

export interface GitHubInstallation {
  id: number;
  account: GitHubAccount;
  suspendedAt: string | null;
  /** What the installation grants the App (`contents: write`, ...). */
  permissions?: Record<string, string>;
  /** The webhook events the installation is subscribed to (`issues`, `check_suite`, ...); absent when GitHub did not say. */
  events?: string[];
}

export interface GitHubRepository {
  id: number;
  fullName: string;
  private: boolean;
  htmlUrl: string;
}

export interface OrgMembership {
  role: 'admin' | 'member' | string;
  state: 'active' | 'pending' | string;
}

export class GitHubError extends Error {
  readonly status: number;
  /** GitHub refused for a rate limit (a 429, or a 403 with Retry-After or no requests left): worth retrying later. */
  readonly rateLimited: boolean;
  constructor(status: number, message: string, rateLimited = false) {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
    this.rateLimited = rateLimited;
  }
}

const rateLimitedResponse = (res: Response) =>
  res.status === 429 || (res.status === 403 && (res.headers?.get('retry-after') != null || res.headers?.get('x-ratelimit-remaining') === '0'));

export interface PullRequestHead {
  state: 'open' | 'closed';
  merged: boolean;
  headSha: string;
  headRef: string;
  /** The head branch's repository id (a fork's differs); null when unknown or deleted. */
  headRepoId?: number | null;
}

export interface LabeledIssue {
  number: number;
  title: string;
  htmlUrl: string;
  labels: string[];
}

export interface LabelEvent {
  id: number;
  actor: string | null;
  createdAt: string;
  label: string;
}

export interface CommitCheckCounts {
  /** Check runs and statuses seen. */
  total: number;
  pending: number;
  failed: number;
  passed: number;
  complete: boolean;
}

export interface GitHubApi {
  /** Exchange an authorization code for a user-to-server token (POST /login/oauth/access_token). */
  exchangeCode(input: {
    clientId: string;
    clientSecret: string;
    code: string;
    redirectUri?: string;
    codeVerifier?: string;
  }): Promise<string>;
  getUser(userToken: string): Promise<GitHubUser>;
  /** Ids of this App's installations the user can access (GET /user/installations). */
  listUserInstallationIds(userToken: string): Promise<number[]>;
  /** The user's membership in an org, or null when they are not a member (404). */
  getOrgMembership(userToken: string, org: string): Promise<OrgMembership | null>;
  /** The App's view of one installation (GET /app/installations/{id}), or null when it is not ours. */
  getInstallation(appJwt: string, installationId: number): Promise<GitHubInstallation | null>;
  /**
   * An installation token. With `scope`, one that reaches only those repositories and has only
   * those permissions (POST /app/installations/{id}/access_tokens with repository_ids and
   * permissions): what a job gets, so it can touch nothing but its own repository.
   */
  createInstallationToken(
    appJwt: string,
    installationId: number,
    scope?: { repositoryIds: number[]; permissions: Record<string, string> },
  ): Promise<{ token: string; expiresAt: number; permissions?: Record<string, string> }>;
  /** The App's bot user (`<slug>[bot]`), read with any token. */
  getBotUser(token: string, slug: string): Promise<GitHubUser>;
  /** `truncated`: GitHub had more than the pages read, so a repository missing here may still be reachable. */
  listInstallationRepositories(installationToken: string): Promise<GitHubRepository[] & { truncated?: true }>;
  issueState?(installationToken: string, repository: string, issue: number): Promise<{ open: boolean; labels: string[]; pullRequest?: true }>;
  /**
   * A repository's id and visibility as GitHub has it (GET /repos/{owner}/{repo}): `visibility`, or
   * from `private` when GitHub sends no `visibility`; undefined when it says neither.
   */
  repositoryVisibility?(installationToken: string, repository: string): Promise<{ id: number; visibility?: 'private' | 'public' | 'internal' | string }>;
  /**
   * Open issues (not pull requests) carrying `label`, newest first, at most `limit`
   * (GET /repos/{owner}/{repo}/issues?labels=&state=open). `truncated`: more were open.
   */
  openIssuesWithLabel?(installationToken: string, repository: string, label: string, limit: number): Promise<{ issues: { number: number; title: string; body: string }[]; truncated: boolean }>;
  /**
   * The refs under `prefix` (e.g. `updraft/hidden/`) with the commit each points at, at most `limit`
   * (GET /repos/{owner}/{repo}/git/matching-refs/{prefix}). `truncated`: there were more.
   */
  matchingRefs?(installationToken: string, repository: string, prefix: string, limit: number): Promise<{ refs: { ref: string; sha: string }[]; truncated: boolean }>;
  /** The commit a branch, tag or sha names (GET /repos/{owner}/{repo}/commits/{ref}); null when it names none. */
  commitSha?(installationToken: string, repository: string, ref: string): Promise<string | null>;
  /** A pull request's state and head (GET /repos/{owner}/{repo}/pulls/{n}). For the workflow reconciler. */
  pullRequestHead?(installationToken: string, repository: string, pullRequest: number): Promise<PullRequestHead>;
  /**
   * The checks of one commit, check runs and commit statuses together (newest per name or
   * context), as counts. `complete` is false when a listing could not be read to its end: then
   * nothing is known to be finished. For the workflow reconciler.
   */
  commitChecks?(installationToken: string, repository: string, sha: string): Promise<CommitCheckCounts>;
  /**
   * Open issues (not pull requests) carrying `label`, updated since `since` (ISO), newest first, at
   * most `limit`. For the missed-label scan (workflows/label-scan.ts).
   */
  labeledIssues?(installationToken: string, repository: string, label: string, since: string, limit: number): Promise<LabeledIssue[]>;
  /**
   * Branch names starting with `prefix` (GET /repos/{owner}/{repo}/git/matching-refs/heads/{prefix}),
   * at most `limit`. For automatic recovery: whether a lost job may have published anything.
   */
  matchingBranches?(installationToken: string, repository: string, prefix: string, limit: number): Promise<string[]>;
  /**
   * The commit a branch points at (GET /repos/{owner}/{repo}/git/ref/heads/{branch}), or null when
   * there is no such branch. The ref moves with a push itself, where a pull request's head can lag
   * behind it: for the workflow reconciler (#199).
   */
  branchHead?(installationToken: string, repository: string, branch: string): Promise<string | null>;
  /**
   * Pull requests in any state (open, closed, merged) created at or after `since` (ISO) whose head
   * branch starts with `prefix`, newest first (GET /repos/{owner}/{repo}/pulls?state=all&sort=created).
   * `complete` is false when the listing was cut short before reaching `since`: then a match may be missing.
   */
  pullRequestsByHeadPrefix?(installationToken: string, repository: string, prefix: string, since: string): Promise<{ numbers: number[]; complete: boolean }>;
  /** The newest time `label` was applied to an issue: the event's id, who applied it and when; null when it never was. */
  latestLabelEvent?(installationToken: string, repository: string, issue: number, label: string): Promise<LabelEvent | null>;
  /**
   * Adds labels to an issue (POST /repos/{owner}/{repo}/issues/{number}/labels). With a user's
   * token, GitHub records the user as the one who applied them.
   */
  addIssueLabels?(token: string, repository: string, issue: number, labels: string[]): Promise<void>;
  /** Comments on an issue (POST /repos/{owner}/{repo}/issues/{number}/comments). */
  createIssueComment(installationToken: string, repository: string, issue: number, body: string): Promise<void>;
  /** `login`'s permission on the repository now (GitHub's role name), or null when unrecognized (#135). */
  repositoryPermission?(installationToken: string, repository: string, login: string): Promise<import('../../../../src/control/commands.js').RepoPermission | null>;
  /** The same, answering the new comment's id: for a comment edited later (the admission queue's acknowledgement). */
  postIssueComment?(installationToken: string, repository: string, issue: number, body: string): Promise<number>;
  /** Replaces a comment's body (PATCH /repos/{owner}/{repo}/issues/comments/{id}). */
  updateIssueComment?(installationToken: string, repository: string, commentId: number, body: string): Promise<void>;
  /** A comment's body (GET /repos/{owner}/{repo}/issues/comments/{id}), or null when it is gone. */
  issueCommentBody?(installationToken: string, repository: string, commentId: number): Promise<string | null>;
  /** The id of the App's own comment on the issue whose body carries `marker`, or null (newest first, a bounded search). */
  findIssueComment?(installationToken: string, repository: string, issue: number, marker: string, author?: string): Promise<number | null>;
}

const API = 'https://api.github.com';
const MAX_PAGES = 10;

type Json = Record<string, unknown>;

export function createGitHubApi(fetchImpl: typeof fetch = (...a) => fetch(...a)): GitHubApi {
  async function call(path: string, token: string, init: RequestInit = {}, scheme = 'Bearer'): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('accept', 'application/vnd.github+json');
    headers.set('x-github-api-version', '2022-11-28');
    headers.set('authorization', `${scheme} ${token}`);
    headers.set('user-agent', 'updraft-cloud');
    return fetchImpl(`${API}${path}`, { ...init, headers });
  }

  async function json<T>(res: Response, what: string): Promise<T> {
    if (!res.ok) throw new GitHubError(res.status, `${what} failed (${res.status})`, rateLimitedResponse(res));
    return (await res.json()) as T;
  }

  return {
    async exchangeCode({ clientId, clientSecret, code, redirectUri, codeVerifier }) {
      const body: Json = { client_id: clientId, client_secret: clientSecret, code };
      if (redirectUri) body.redirect_uri = redirectUri;
      if (codeVerifier) body.code_verifier = codeVerifier;
      const res = await fetchImpl('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'updraft-cloud' },
        body: JSON.stringify(body),
      });
      const out = await json<Json>(res, 'code exchange');
      // GitHub answers 200 with { error } for a bad, used or expired code.
      if (typeof out.access_token !== 'string' || !out.access_token) {
        throw new GitHubError(400, `code exchange refused (${typeof out.error === 'string' ? out.error : 'no token'})`);
      }
      return out.access_token;
    },

    async getUser(userToken) {
      const u = await json<Json>(await call('/user', userToken), 'GET /user');
      return { id: Number(u.id), login: String(u.login) };
    },

    async listUserInstallationIds(userToken) {
      const ids: number[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const out = await json<{ installations?: Json[] }>(
          await call(`/user/installations?per_page=100&page=${page}`, userToken),
          'GET /user/installations',
        );
        const batch = out.installations ?? [];
        ids.push(...batch.map((i) => Number(i.id)));
        if (batch.length < 100) break;
      }
      return ids;
    },

    async getOrgMembership(userToken, org) {
      const res = await call(`/user/memberships/orgs/${encodeURIComponent(org)}`, userToken);
      if (res.status === 404 || res.status === 403) return null;
      const m = await json<Json>(res, 'GET /user/memberships/orgs');
      return { role: String(m.role), state: String(m.state) };
    },

    async getInstallation(jwt, installationId) {
      const res = await call(`/app/installations/${installationId}`, jwt);
      if (res.status === 404) return null;
      const i = await json<Json>(res, 'GET /app/installations');
      const account = (i.account ?? {}) as Json;
      return {
        id: Number(i.id),
        account: { id: Number(account.id), login: String(account.login), type: String(account.type) },
        suspendedAt: typeof i.suspended_at === 'string' ? i.suspended_at : null,
        ...(i.permissions && typeof i.permissions === 'object'
          ? { permissions: Object.fromEntries(Object.entries(i.permissions as Json).filter(([, v]) => typeof v === 'string')) as Record<string, string> }
          : {}),
        ...(Array.isArray(i.events) ? { events: (i.events as unknown[]).filter((e): e is string => typeof e === 'string') } : {}),
      };
    },

    async createInstallationToken(jwt, installationId, scope) {
      const init: RequestInit = { method: 'POST' };
      if (scope) {
        init.body = JSON.stringify({ repository_ids: scope.repositoryIds, permissions: scope.permissions });
        init.headers = { 'content-type': 'application/json' };
      }
      const out = await json<Json>(await call(`/app/installations/${installationId}/access_tokens`, jwt, init), 'POST /app/installations/access_tokens');
      const permissions = out.permissions && typeof out.permissions === 'object' ? (out.permissions as Record<string, string>) : undefined;
      return { token: String(out.token), expiresAt: Date.parse(String(out.expires_at)), ...(permissions ? { permissions } : {}) };
    },

    async getBotUser(token, slug) {
      const login = `${slug}[bot]`;
      const u = await json<Json>(await call(`/users/${encodeURIComponent(login)}`, token), 'GET /users/<bot>');
      return { id: Number(u.id), login: String(u.login ?? login) };
    },

    async issueState(token, repository, issue) {
      const [owner = '', repo = ''] = repository.split('/');
      const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issue}`;
      const out = await json<Json>(await call(path, token), 'GET /repos/issues');
      const labels = Array.isArray(out.labels) ? out.labels.flatMap((label: unknown) =>
        label && typeof label === 'object' && 'name' in label && typeof label.name === 'string' ? [label.name] : []) : [];
      return { open: out.state === 'open', labels, ...(out.pull_request ? { pullRequest: true as const } : {}) };
    },

    async repositoryVisibility(token, repository) {
      const [owner = '', repo = ''] = repository.split('/');
      const out = await json<Json>(await call(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, token), 'GET /repos');
      const visibility = typeof out.visibility === 'string' ? out.visibility : typeof out.private === 'boolean' ? (out.private ? 'private' : 'public') : undefined;
      return { id: Number(out.id), ...(visibility ? { visibility } : {}) };
    },

    async openIssuesWithLabel(token, repository, label, limit) {
      const [owner = '', repo = ''] = repository.split('/');
      const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?state=open&labels=${encodeURIComponent(label)}&sort=created&direction=desc&per_page=100`;
      const issues: { number: number; title: string; body: string }[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const batch = await json<Json[]>(await call(`${base}&page=${page}`, token), 'GET /repos/issues');
        for (const item of batch) {
          // The issues listing includes pull requests; a team run starts on an issue.
          if (item.pull_request || typeof item.number !== 'number') continue;
          if (issues.length === limit) return { issues, truncated: true };
          // A missing body is '', as the worker reads it (src/github/client.ts).
          issues.push({ number: item.number, title: typeof item.title === 'string' ? item.title : '', body: typeof item.body === 'string' ? item.body : '' });
        }
        if (batch.length < 100) return { issues, truncated: false };
      }
      return { issues, truncated: true };
    },

    async matchingRefs(token, repository, prefix, limit) {
      const [owner = '', repo = ''] = repository.split('/');
      const path = prefix.split('/').map(encodeURIComponent).join('/');
      const res = await call(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/matching-refs/${path}`, token);
      const batch = await json<Json[]>(res, 'GET /repos/git/matching-refs');
      const refs = batch.flatMap((item) => {
        const object = (item.object ?? {}) as Json;
        return typeof item.ref === 'string' && typeof object.sha === 'string' ? [{ ref: item.ref, sha: object.sha }] : [];
      });
      return { refs: refs.slice(0, limit), truncated: refs.length > limit };
    },

    async commitSha(token, repository, ref) {
      const [owner = '', repo = ''] = repository.split('/');
      const path = ref.split('/').map(encodeURIComponent).join('/');
      const res = await call(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${path}`, token);
      if (res.status === 404 || res.status === 422) return null;
      const out = await json<Json>(res, 'GET /repos/commits');
      return typeof out.sha === 'string' && /^[0-9a-f]{40}$/.test(out.sha) ? out.sha : null;
    },

    async repositoryPermission(token, repository, login) {
      const [owner = '', repo = ''] = repository.split('/');
      const out = await json<Json>(await call(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/collaborators/${encodeURIComponent(login)}/permission`, token), 'GET /repos/collaborators/permission');
      return repoPermissionOf(out as { permission?: unknown; role_name?: unknown });
    },

    async pullRequestHead(token, repository, pullRequest) {
      const [owner = '', repo = ''] = repository.split('/');
      const out = await json<Json>(await call(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullRequest}`, token), 'GET /repos/pulls');
      const head = (out.head ?? {}) as Json;
      const headRepo = head.repo as Json | null | undefined;
      return { state: out.state === 'open' ? 'open' : 'closed', merged: out.merged === true, headSha: String(head.sha ?? ''), headRef: String(head.ref ?? ''),
        headRepoId: typeof headRepo?.id === 'number' ? headRepo.id : null };
    },

    async commitChecks(token, repository, sha) {
      const [owner = '', repo = ''] = repository.split('/');
      const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}`;
      const counts = { total: 0, pending: 0, failed: 0, passed: 0, complete: true };
      // Check runs: the newest per name (GitHub's default filter=latest).
      let seenRuns = 0;
      let totalRuns = 0;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const out = await json<{ total_count?: number; check_runs?: Json[] }>(await call(`${base}/check-runs?per_page=100&page=${page}`, token), 'GET /repos/commits/check-runs');
        totalRuns = Number(out.total_count ?? 0);
        const runs = out.check_runs ?? [];
        for (const r of runs) {
          seenRuns++;
          counts.total++;
          if (r.status !== 'completed') counts.pending++;
          else if (['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale'].includes(String(r.conclusion))) counts.failed++;
          else counts.passed++;
        }
        if (runs.length < 100) break;
      }
      if (seenRuns < totalRuns) counts.complete = false;
      // Commit statuses: the combined view lists the newest per context.
      const status = await json<{ statuses?: Json[]; total_count?: number }>(await call(`${base}/status?per_page=100`, token), 'GET /repos/commits/status');
      const statuses = status.statuses ?? [];
      for (const st of statuses) {
        counts.total++;
        if (st.state === 'pending') counts.pending++;
        else if (st.state === 'success') counts.passed++;
        else counts.failed++;
      }
      if (typeof status.total_count === 'number' && status.total_count > statuses.length) counts.complete = false;
      return counts;
    },

    async labeledIssues(token, repository, label, since, limit) {
      const [owner = '', repo = ''] = repository.split('/');
      const q = new URLSearchParams({ state: 'open', labels: label, since, sort: 'updated', direction: 'desc', per_page: String(Math.min(100, limit)) });
      const out = await json<Json[]>(await call(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?${q}`, token), 'GET /repos/issues');
      return (Array.isArray(out) ? out : [])
        .filter((i) => !i.pull_request && typeof i.number === 'number')
        .slice(0, limit)
        .map((i) => ({
          number: Number(i.number),
          title: String(i.title ?? ''),
          htmlUrl: String(i.html_url ?? ''),
          labels: Array.isArray(i.labels) ? (i.labels as Json[]).flatMap((l) => (typeof l?.name === 'string' ? [l.name] : [])) : [],
        }));
    },

    async latestLabelEvent(token, repository, issue, label) {
      const [owner = '', repo = ''] = repository.split('/');
      let newest: LabelEvent | null = null;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const out = await json<Json[]>(await call(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issue}/events?per_page=100&page=${page}`, token), 'GET /repos/issues/events');
        const events = Array.isArray(out) ? out : [];
        for (const e of events) {
          const name = (e.label as Json | undefined)?.name;
          if (e.event !== 'labeled' || typeof name !== 'string' || name.toLowerCase() !== label.toLowerCase() || typeof e.id !== 'number') continue;
          const at = String(e.created_at ?? '');
          if (!newest || at >= newest.createdAt) newest = { id: e.id, actor: typeof (e.actor as Json | undefined)?.login === 'string' ? String((e.actor as Json).login) : null, createdAt: at, label: name };
        }
        if (events.length < 100) break;
      }
      return newest;
    },

    async branchHead(token, repository, branch) {
      const [owner = '', repo = ''] = repository.split('/');
      const ref = branch.split('/').map(encodeURIComponent).join('/');
      const res = await call(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${ref}`, token);
      if (res.status === 404) return null;
      const out = await json<Json>(res, 'GET /repos/git/ref');
      const object = (out.object ?? {}) as Json;
      return out.ref === `refs/heads/${branch}` && typeof object.sha === 'string' ? object.sha : null;
    },

    async matchingBranches(token, repository, prefix, limit) {
      const [owner = '', repo = ''] = repository.split('/');
      const ref = prefix.split('/').map(encodeURIComponent).join('/');
      const out = await json<Json[]>(await call(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/matching-refs/heads/${ref}`, token), 'GET /repos/git/matching-refs');
      const names: string[] = [];
      for (const r of Array.isArray(out) ? out : []) {
        const name = typeof r.ref === 'string' && r.ref.startsWith('refs/heads/') ? r.ref.slice('refs/heads/'.length) : null;
        if (name && name.startsWith(prefix)) names.push(name);
        if (names.length >= limit) break;
      }
      return names;
    },

    async pullRequestsByHeadPrefix(token, repository, prefix, since) {
      const [owner = '', repo = ''] = repository.split('/');
      const numbers: number[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const out = await json<Json[]>(await call(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=all&sort=created&direction=desc&per_page=100&page=${page}`, token), 'GET /repos/pulls');
        const pulls = Array.isArray(out) ? out : [];
        for (const p of pulls) {
          if (String(p.created_at ?? '') < since) return { numbers, complete: true };
          const ref = (p.head as Json | undefined)?.ref;
          if (typeof ref === 'string' && ref.startsWith(prefix) && typeof p.number === 'number') numbers.push(p.number);
        }
        if (pulls.length < 100) return { numbers, complete: true };
      }
      return { numbers, complete: false };
    },

    async addIssueLabels(token, repository, issue, labels) {
      const [owner = '', repo = ''] = repository.split('/');
      const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issue}/labels`;
      const res = await call(path, token, { method: 'POST', body: JSON.stringify({ labels }), headers: { 'content-type': 'application/json' } });
      await json<unknown>(res, 'POST /repos/issues/labels');
    },

    async createIssueComment(token, repository, issue, body) {
      const [owner = '', repo = ''] = repository.split('/');
      const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issue}/comments`;
      const res = await call(path, token, { method: 'POST', body: JSON.stringify({ body }), headers: { 'content-type': 'application/json' } });
      await json<Json>(res, 'POST /repos/issues/comments');
    },

    async postIssueComment(token, repository, issue, body) {
      const [owner = '', repo = ''] = repository.split('/');
      const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issue}/comments`;
      const out = await json<Json>(await call(path, token, { method: 'POST', body: JSON.stringify({ body }), headers: { 'content-type': 'application/json' } }), 'POST /repos/issues/comments');
      const id = Number(out.id);
      if (!Number.isSafeInteger(id) || id <= 0) throw new GitHubError(502, 'POST /repos/issues/comments answered no comment id');
      return id;
    },

    async updateIssueComment(token, repository, commentId, body) {
      const [owner = '', repo = ''] = repository.split('/');
      const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/comments/${commentId}`;
      await json<Json>(await call(path, token, { method: 'PATCH', body: JSON.stringify({ body }), headers: { 'content-type': 'application/json' } }), 'PATCH /repos/issues/comments');
    },

    async issueCommentBody(token, repository, commentId) {
      const [owner = '', repo = ''] = repository.split('/');
      const res = await call(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/comments/${commentId}`, token);
      if (res.status === 404 || res.status === 410) return null;
      const out = await json<Json>(res, 'GET /repos/issues/comments');
      return typeof out.body === 'string' ? out.body : '';
    },

    async findIssueComment(token, repository, issue, marker, author) {
      const [owner = '', repo = ''] = repository.split('/');
      const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issue}/comments`;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const out = await json<Json[]>(await call(`${base}?per_page=100&page=${page}`, token), 'GET /repos/issues/comments');
        const comments = Array.isArray(out) ? out : [];
        const found = comments.find((c) => typeof c.body === 'string' && c.body.includes(marker) && (author === undefined || (c.user as Json | undefined)?.login === author));
        if (found && Number.isSafeInteger(found.id)) return Number(found.id);
        if (comments.length < 100) break;
      }
      return null;
    },

    async listInstallationRepositories(token) {
      const repos: GitHubRepository[] & { truncated?: true } = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const out = await json<{ repositories?: Json[] }>(
          await call(`/installation/repositories?per_page=100&page=${page}`, token),
          'GET /installation/repositories',
        );
        const batch = out.repositories ?? [];
        repos.push(
          ...batch.map((r) => ({
            id: Number(r.id),
            fullName: String(r.full_name),
            private: r.private === true,
            htmlUrl: String(r.html_url),
          })),
        );
        if (batch.length < 100) break;
        if (page === MAX_PAGES) repos.truncated = true;
      }
      return repos;
    },
  };
}
