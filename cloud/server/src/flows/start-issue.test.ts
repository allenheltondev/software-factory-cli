import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Caller } from '../caller.js';
import { GitHubError, type GitHubApi } from '../github/client.js';
import type { AppSettings } from '../github/settings.js';
import { createMemoryStore, type DispatchRules } from '../store/store.js';
import { dispatchRules } from '../tenants/dispatch.js';
import { consoleStartNote, createGitHubFlows, FlowError } from './github.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const SETTINGS: AppSettings = {
  appId: '123', clientId: 'Iv1.client', slug: 'updraft-test', appUrl: 'https://updraft.example',
  privateKey: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(), clientSecret: 's', webhookSecret: 'w',
};
const PAT: Caller = { sub: 'sub-pat' };
const SAM: Caller = { sub: 'sub-sam' };
const NOW = Date.now();

const rules: DispatchRules = dispatchRules({
  dispatch: { allowedActors: ['pat', 'sam'] },
  repositories: {
    'acme/web': { id: 9, workflows: [{ trigger: { label: 'Updraft' } }] },
    'acme/quiet': { id: 10, workflows: [{ trigger: { label: 'updraft' } }] },
  },
}, { keysFor: () => [] });
rules.repositories['acme/quiet']!.paused = true;

describe('starting an issue from the console', () => {
  let store: ReturnType<typeof createMemoryStore>;
  let issue: { open: boolean; labels: string[]; pullRequest?: true };
  let calls: string[];
  let labelFails: boolean;
  /** When set, applying the label waits for it (a slow GitHub). */
  let labelGate: Promise<void> | null;

  const flows = () => {
    const api = {
      async createInstallationToken(_jwt: string, id: number, scope?: { repositoryIds: number[]; permissions: Record<string, string> }) {
        calls.push(`token:${id}:${JSON.stringify(scope)}`);
        return { token: 'inst', expiresAt: NOW + 3_600_000 };
      },
      async issueState(_t: string, repo: string, n: number) {
        if (n === 404) throw new GitHubError(404, 'gone');
        if (n === 500) throw new GitHubError(500, 'GitHub is down');
        calls.push(`state:${repo}#${n}`);
        return issue;
      },
      async addIssueLabels(_t: string, repo: string, n: number, labels: string[]) {
        if (labelGate) await labelGate;
        if (labelFails) throw new GitHubError(403, 'no');
        calls.push(`label:${repo}#${n}:${labels.join(',')}`);
        issue = { ...issue, labels: [...issue.labels, ...labels] }; // GitHub has it from now on
      },
      async createIssueComment(_t: string, repo: string, n: number, body: string) {
        calls.push(`comment:${repo}#${n}:${body}`);
      },
    } as unknown as GitHubApi;
    return createGitHubFlows({ store, github: api, loadSettings: async () => SETTINGS, now: () => NOW });
  };

  beforeEach(async () => {
    store = createMemoryStore();
    calls = [];
    labelFails = false;
    labelGate = null;
    issue = { open: true, labels: ['bug'] };
    await store.link(PAT.sub, { githubUserId: 1, githubLogin: 'Pat', linkedAt: '' });
    await store.link(SAM.sub, { githubUserId: 2, githubLogin: 'Sam', linkedAt: '' });
    await store.putTenantWithMember(
      { installationId: 55, accountId: 900, accountLogin: 'acme', accountType: 'Organization', status: 'active', createdAt: '', createdBy: PAT.sub },
      { installationId: 55, sub: PAT.sub, role: 'owner', githubUserId: 1, githubLogin: 'Pat', addedAt: '' },
    );
    await store.putTenantWithMember(
      { installationId: 55, accountId: 900, accountLogin: 'acme', accountType: 'Organization', status: 'active', createdAt: '', createdBy: PAT.sub },
      { installationId: 55, sub: SAM.sub, role: 'owner', githubUserId: 2, githubLogin: 'Sam', addedAt: '' },
    );
    const v = await store.createConfigVersion(55, { sha256: 'x', files: [], publishedBy: 's', publishedAt: '', dispatch: rules });
    await store.markConfigReady(55, v as number);
    await store.activateConfig(55, v as number);
  });

  it('records the start, has the App apply the label, and says so on the issue', async () => {
    const out = await flows().startIssue(PAT, 55, { repository: 'Acme/Web', issue: 12, label: 'UPDRAFT' });
    expect(out).toEqual({ repository: 'Acme/Web', issue: 12, label: 'updraft', requestedBy: 'Pat', appliedBy: 'updraft-test[bot]' });
    expect(calls).toEqual([
      `token:55:${JSON.stringify({ repositoryIds: [9], permissions: { issues: 'write' } })}`,
      'state:acme/web#12',
      'label:acme/web#12:updraft',
      `comment:acme/web#12:${consoleStartNote('Pat', 'updraft')}`,
    ]);
    expect(await store.takeConsoleStart(55, 9, 12, 'Updraft', 'delivery-1', NOW)).toMatchObject({ requestedBy: 'pat' });
  });

  const refused = async (input: { repository: string; issue: number; label: string }, code: string, caller = PAT) => {
    const err = await flows().startIssue(caller, 55, input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FlowError);
    expect((err as FlowError).code).toBe(code);
    expect(calls.some((c) => c.startsWith('label:'))).toBe(false);
  };

  it('starts only what the member could start by labeling the issue themselves', async () => {
    await refused({ repository: 'acme/other', issue: 12, label: 'updraft' }, 'not_startable');
    await refused({ repository: 'acme/quiet', issue: 12, label: 'updraft' }, 'not_startable');
    await refused({ repository: 'acme/web', issue: 12, label: 'bug' }, 'not_startable');
    await refused({ repository: 'acme/web', issue: 12, label: 'updraft' }, 'not_authorized', { sub: 'stranger' });
  });

  it('refuses the benchmark repository and the benchmark label before touching GitHub', async () => {
    await store.setTenantBenchmark(55, { repositoryId: 9, repository: 'acme/web', enabledAt: '', enabledBy: 'pat' });
    await refused({ repository: 'acme/web', issue: 12, label: 'updraft' }, 'not_startable');
    expect(calls).toEqual([]);
    expect(await store.putConsoleStart({ installationId: 55, repositoryId: 9, issue: 12, label: 'updraft', requestedBy: 'sam', requestId: 'probe', expiresAt: NOW + 60_000 }, NOW)).toBe(true);
    await store.setTenantBenchmark(55, null);
    const bench = dispatchRules({ dispatch: { allowedActors: ['pat'] }, repositories: { 'acme/web': { id: 9, workflows: [{ trigger: { label: 'updraft:benchmark' } }] } } }, { keysFor: () => [] });
    const v = await store.createConfigVersion(55, { sha256: 'b', files: [], publishedBy: 's', publishedAt: '', dispatch: bench });
    await store.markConfigReady(55, v as number);
    await store.activateConfig(55, v as number);
    await refused({ repository: 'acme/web', issue: 13, label: 'updraft:benchmark' }, 'not_startable');
    expect(calls).toEqual([]);
  });

  it('refuses a member who is not an allowed actor', async () => {
    await store.unlink(PAT.sub);
    await store.link(PAT.sub, { githubUserId: 1, githubLogin: 'Mallory', linkedAt: '' });
    await refused({ repository: 'acme/web', issue: 12, label: 'updraft' }, 'not_authorized');
  });

  it('refuses an issue that is missing, closed, a pull request, or already labeled', async () => {
    await refused({ repository: 'acme/web', issue: 404, label: 'updraft' }, 'issue_not_found');
    await expect(flows().startIssue(PAT, 55, { repository: 'acme/web', issue: 500, label: 'updraft' })).rejects.toBeInstanceOf(GitHubError);
    issue = { open: false, labels: [] };
    await refused({ repository: 'acme/web', issue: 12, label: 'updraft' }, 'not_startable');
    issue = { open: true, labels: [], pullRequest: true };
    await refused({ repository: 'acme/web', issue: 12, label: 'updraft' }, 'not_startable');
    issue = { open: true, labels: ['UpDraft'] };
    await refused({ repository: 'acme/web', issue: 12, label: 'updraft' }, 'already_labeled');
    // Every refusal, and a read that failed, released its reservation: the issue can be started.
    issue = { open: true, labels: [] };
    for (const n of [12, 404, 500]) expect(await store.putConsoleStart({ installationId: 55, repositoryId: 9, issue: n, label: 'updraft', requestedBy: 'sam', requestId: `probe-${n}`, expiresAt: NOW + 60_000 }, NOW)).toBe(true);
  });

  it('keeps the first of two overlapping starts: the second is refused and cannot take it over', async () => {
    let release!: () => void;
    labelGate = new Promise((r) => { release = r; });
    const f = flows();
    // Both saw the issue unlabeled; Pat's request is still waiting on GitHub when Sam's arrives.
    const first = f.startIssue(PAT, 55, { repository: 'acme/web', issue: 12, label: 'updraft' });
    await new Promise((r) => setTimeout(r, 0));
    const second = await f.startIssue(SAM, 55, { repository: 'acme/web', issue: 12, label: 'updraft' }).catch((e: unknown) => e);
    expect(second).toBeInstanceOf(FlowError);
    expect((second as FlowError).code).toBe('start_pending');
    release();
    expect(await first).toMatchObject({ requestedBy: 'Pat' });
    expect(calls.filter((c) => c.startsWith('label:'))).toHaveLength(1);
    expect(await store.takeConsoleStart(55, 9, 12, 'updraft', 'delivery-1', NOW)).toMatchObject({ requestedBy: 'pat' });
  });

  it('reads the issue under the reservation: a start delayed past a taken one is refused, and blocks nothing', async () => {
    const f = flows();
    // Sam's request pauses just before it reserves, while Pat's start runs to the end and its
    // delivery takes it (which frees the issue's pending slot).
    const put = store.putConsoleStart.bind(store);
    vi.spyOn(store, 'putConsoleStart').mockImplementation(async (start, at) => {
      if (start.requestedBy === 'sam') {
        await f.startIssue(PAT, 55, { repository: 'acme/web', issue: 12, label: 'updraft' });
        expect(await store.takeConsoleStart(55, 9, 12, 'updraft', 'delivery-pat', NOW)).toMatchObject({ requestedBy: 'pat' });
      }
      return put(start, at);
    });
    const late = await f.startIssue(SAM, 55, { repository: 'acme/web', issue: 12, label: 'updraft' }).catch((e: unknown) => e);
    expect((late as FlowError).code).toBe('already_labeled');
    // One label and one note: Pat's. Sam got no second note and no success without a job.
    expect(calls.filter((c) => c.startsWith('label:') || c.startsWith('comment:'))).toHaveLength(2);
    vi.restoreAllMocks();
    // Sam's reservation was released: once the label is removed, the issue can be started again at once.
    issue = { open: true, labels: [] };
    expect(await f.startIssue(SAM, 55, { repository: 'acme/web', issue: 12, label: 'updraft' })).toMatchObject({ requestedBy: 'Sam' });
  });

  it('a late failure drops only its own start, never the one that replaced it', async () => {
    let release!: () => void;
    labelGate = new Promise((r) => { release = r; });
    labelFails = true;
    const first = flows().startIssue(PAT, 55, { repository: 'acme/web', issue: 12, label: 'updraft' }).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 0));
    // Pat's start expired while GitHub was slow, and Sam started the issue meanwhile.
    const lateNow = NOW + 11 * 60 * 1000;
    expect(await store.putConsoleStart({ installationId: 55, repositoryId: 9, issue: 12, label: 'updraft', requestedBy: 'sam', requestId: 'r-sam', expiresAt: lateNow + 60_000 }, lateNow)).toBe(true);
    release();
    expect(((await first) as FlowError).code).toBe('label_failed');
    expect(await store.takeConsoleStart(55, 9, 12, 'updraft', 'delivery-1', lateNow)).toMatchObject({ requestedBy: 'sam' });
  });

  it('drops the start when GitHub does not apply the label', async () => {
    labelFails = true;
    await refused({ repository: 'acme/web', issue: 12, label: 'updraft' }, 'label_failed');
    expect(await store.takeConsoleStart(55, 9, 12, 'updraft', 'delivery-1', NOW)).toBeNull();
  });
});
