import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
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
const NOW = Date.now();

const rules: DispatchRules = dispatchRules({
  dispatch: { allowedActors: ['pat'] },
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

  const flows = () => {
    const api = {
      async createInstallationToken(_jwt: string, id: number, scope?: { repositoryIds: number[]; permissions: Record<string, string> }) {
        calls.push(`token:${id}:${JSON.stringify(scope)}`);
        return { token: 'inst', expiresAt: NOW + 3_600_000 };
      },
      async issueState(_t: string, repo: string, n: number) {
        if (n === 404) throw new GitHubError(404, 'gone');
        calls.push(`state:${repo}#${n}`);
        return issue;
      },
      async addIssueLabels(_t: string, repo: string, n: number, labels: string[]) {
        if (labelFails) throw new GitHubError(403, 'no');
        calls.push(`label:${repo}#${n}:${labels.join(',')}`);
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
    issue = { open: true, labels: ['bug'] };
    await store.link(PAT.sub, { githubUserId: 1, githubLogin: 'Pat', linkedAt: '' });
    await store.putTenantWithMember(
      { installationId: 55, accountId: 900, accountLogin: 'acme', accountType: 'Organization', status: 'active', createdAt: '', createdBy: PAT.sub },
      { installationId: 55, sub: PAT.sub, role: 'owner', githubUserId: 1, githubLogin: 'Pat', addedAt: '' },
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

  it('refuses a member who is not an allowed actor', async () => {
    await store.unlink(PAT.sub);
    await store.link(PAT.sub, { githubUserId: 1, githubLogin: 'Mallory', linkedAt: '' });
    await refused({ repository: 'acme/web', issue: 12, label: 'updraft' }, 'not_authorized');
  });

  it('refuses an issue that is missing, closed, a pull request, or already labeled', async () => {
    await refused({ repository: 'acme/web', issue: 404, label: 'updraft' }, 'issue_not_found');
    issue = { open: false, labels: [] };
    await refused({ repository: 'acme/web', issue: 12, label: 'updraft' }, 'not_startable');
    issue = { open: true, labels: [], pullRequest: true };
    await refused({ repository: 'acme/web', issue: 12, label: 'updraft' }, 'not_startable');
    issue = { open: true, labels: ['UpDraft'] };
    await refused({ repository: 'acme/web', issue: 12, label: 'updraft' }, 'already_labeled');
  });

  it('drops the start when GitHub does not apply the label', async () => {
    labelFails = true;
    await refused({ repository: 'acme/web', issue: 12, label: 'updraft' }, 'label_failed');
    expect(await store.takeConsoleStart(55, 9, 12, 'updraft', 'delivery-1', NOW)).toBeNull();
  });
});
