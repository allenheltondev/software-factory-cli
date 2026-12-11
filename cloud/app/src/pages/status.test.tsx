import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, type Delivery, type JobView, type Overview } from '../api/client';
import { fakeApi } from '../test/fakeApi';
import { InstallationPage } from './InstallationPage';
import { JobPage } from './JobPage';

const NOW = new Date().toISOString();
const overview = (over: Partial<Overview> = {}): Overview => ({
  tenant: { installationId: 55, accountLogin: 'acme', accountType: 'Organization', status: 'active', role: 'owner' },
  installation: { status: 'active', checked: true, missingPermissions: [] },
  repositories: [
    { fullName: 'acme/web', htmlUrl: 'https://github.com/acme/web', private: true, reachable: true, configured: true, paused: false },
    { fullName: 'acme/docs', htmlUrl: 'https://github.com/acme/docs', private: false, reachable: true, configured: false, paused: false },
  ],
  config: { activeVersion: 3, publishedAt: NOW, publishedBy: 'pat' },
  keys: [
    { name: 'ANTHROPIC_API_KEY', configured: true, required: true },
    { name: 'CODEX_API_KEY', configured: false, required: false },
  ],
  activity: { window: { deliveries: 3, deliveriesComplete: true, jobs: 2, jobsComplete: true }, deliveries: { launched: 2, filtered: 1 }, jobs: { success: 1, verify_failure: 1 }, running: 0, lastDeliveryAt: NOW },
  ...over,
});
const job = (over: Partial<JobView> = {}): JobView => ({
  jobId: 'job_abcdefgh01',
  repository: 'acme/web',
  issue: 12,
  label: 'updraft',
  sender: 'pat',
  createdAt: NOW,
  status: 'finished',
  outcome: 'failed',
  configVersion: 3,
  durationSeconds: 125,
  deliveryId: 'd-1',
  result: 'verify_failure',
  issueUrl: 'https://github.com/acme/web/issues/12',
  logs: ['updraft.log', 'run.log'],
  ...over,
});
const deliveries: Delivery[] = [
  { at: NOW, deliveryId: 'd-3', event: 'issues', action: 'labeled', repository: 'acme/web', issue: 14, label: 'updraft', sender: 'sam', disposition: 'filtered', reason: 'actor_not_allowed' },
  { at: NOW, deliveryId: 'd-2', event: 'issues', action: 'labeled', repository: 'acme/web', issue: 13, disposition: 'throttled', reason: 'jobs_per_day' },
  { at: NOW, deliveryId: 'd-1', event: 'issues', action: 'labeled', repository: 'acme/web', issue: 12, disposition: 'launched', jobId: 'job_abcdefgh01' },
];

function showInstallation(api: ReturnType<typeof fakeApi>, path = '/installations/55', refreshMs?: number) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/installations/:id" element={<InstallationPage api={api} {...(refreshMs ? { refreshMs } : {})} />} />
      </Routes>
    </MemoryRouter>,
  );
}

const api = (over: Partial<ReturnType<typeof fakeApi>> = {}) =>
  fakeApi({
    overview: vi.fn().mockResolvedValue(overview()),
    jobs: vi.fn().mockResolvedValue({ jobs: [job(), job({ jobId: 'job_abcdefgh02', issue: 11, result: 'success', outcome: 'succeeded', prUrl: 'https://github.com/acme/web/pull/7', telemetry: { traceId: 'ab'.repeat(16), traceUrl: 'https://ui.honeycomb.io/t', conversationUrl: 'https://ui.honeycomb.io/q', spans: 1, exported: 1, failed: 0 } })] }),
    deliveries: vi.fn().mockResolvedValue({ deliveries }),
    ...over,
  });

describe('InstallationPage (#71)', () => {
  it('shows the status, the numbers, and the jobs with how each ended', async () => {
    showInstallation(api());
    expect(await screen.findByTestId('installation-status')).toHaveTextContent('Active');
    const stats = screen.getByTestId('stats');
    expect(stats).toHaveTextContent('v3');
    expect(stats).toHaveTextContent('1 of 2');
    expect(stats).toHaveTextContent('50%');
    expect(screen.queryByTestId('attention')).not.toBeInTheDocument();
    const failed = screen.getByTestId('job-job_abcdefgh01');
    expect(failed).toHaveTextContent('Verification failed');
    expect(failed).toHaveTextContent('2 min 5 s');
    expect(within(failed).getByRole('link', { name: 'acme/web#12' })).toHaveAttribute('href', '/installations/55/jobs/job_abcdefgh01');
    expect(within(screen.getByTestId('job-job_abcdefgh02')).getByRole('link', { name: /pull request/i })).toHaveAttribute('href', 'https://github.com/acme/web/pull/7');
    expect(within(screen.getByTestId('job-job_abcdefgh02')).getByRole('link', { name: /conversation/i })).toHaveAttribute('href', 'https://ui.honeycomb.io/q');
  });

  it('puts running jobs above recent results without repeating them', async () => {
    showInstallation(api({
      jobs: vi.fn().mockResolvedValue({
        jobs: [job(), job({ jobId: 'job_running', status: 'launched', result: 'running' })],
      }),
    }));
    const running = await screen.findByTestId('job-job_running');
    const recent = screen.getByTestId('job-job_abcdefgh01');
    expect(screen.getByText('Running jobs')).toBeInTheDocument();
    expect(screen.getByText('Recent activity')).toBeInTheDocument();
    expect(running.compareDocumentPosition(recent) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByTestId('job-job_running')).toHaveLength(1);
  });

  it('refreshes repository access without leaving the repositories view', async () => {
    const initial = overview();
    const overviewRequest = vi.fn()
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce({ ...initial, repositories: initial.repositories.slice(0, 1) });
    showInstallation(api({ overview: overviewRequest }), '/installations/55?tab=repositories');
    expect(await screen.findByRole('link', { name: 'acme/docs' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Refresh repositories' }));
    await waitFor(() => expect(screen.queryByRole('link', { name: 'acme/docs' })).not.toBeInTheDocument());
    expect(screen.getByRole('heading', { name: 'Repositories' })).toBeInTheDocument();
  });

  it('says when its counts are of the latest jobs, not all 30 days', async () => {
    showInstallation(api({ overview: vi.fn().mockResolvedValue(overview({ activity: { ...overview().activity, window: { deliveries: 500, deliveriesComplete: false, jobs: 500, jobsComplete: false } } })) }));
    expect(await screen.findByTestId('stats')).toHaveTextContent('Latest 500 jobs');
  });

  it('says what needs attention, and where to fix each', async () => {
    showInstallation(
      api({
        overview: vi.fn().mockResolvedValue(
          overview({
            installation: { status: 'missing_permissions', checked: true, missingPermissions: [{ name: 'contents', needs: 'write', granted: 'read' }] },
            config: { activeVersion: null },
            keys: [{ name: 'ANTHROPIC_API_KEY', configured: false, required: true }],
            repositories: [{ fullName: 'acme/gone', reachable: false, configured: true, paused: false }],
          }),
        ),
      }),
    );
    expect(await screen.findByTestId('installation-status')).toHaveTextContent('Missing permissions');
    // Setting up: the checklist says what is left, step by step, each with where to do it.
    const app = screen.getByTestId('setup-app');
    expect(app).toHaveAttribute('aria-current', 'step');
    expect(app).toHaveTextContent('contents (write)');
    expect(within(app).getByRole('link', { name: /Review permissions/ })).toHaveAttribute('href', 'https://github.com/organizations/acme/settings/installations/55');
    expect(within(screen.getByTestId('setup-config')).getByRole('link', { name: 'Configure' })).toHaveAttribute('href', '/installations/55/config');
    expect(within(screen.getByTestId('setup-keys')).getByRole('link', { name: 'Add keys' })).toHaveAttribute('href', '/installations/55/keys');
    // Needs attention keeps only what the checklist does not say.
    expect(screen.queryByTestId('attention-permissions')).toBeNull();
    expect(screen.queryByTestId('attention-config')).toBeNull();
    expect(screen.getByTestId('attention-unreachable')).toHaveTextContent('acme/gone');
  });

  it('walks a new installation to its first job, the next step open, and leaves once jobs can run', async () => {
    const fresh = overview({
      config: { activeVersion: 2, triggers: [{ repository: 'acme/web', label: 'updraft' }] },
      keys: [
        { name: 'ANTHROPIC_API_KEY', configured: false, required: true },
        { name: 'KIRO_API_KEY', configured: false, required: false },
      ],
      telemetry: { configured: false, enabled: false },
      activity: { window: { deliveries: 0, deliveriesComplete: true, jobs: 0, jobsComplete: true }, deliveries: {}, jobs: {}, running: 0 },
    });
    const { unmount } = showInstallation(api({ overview: vi.fn().mockResolvedValue(fresh), jobs: vi.fn().mockResolvedValue({ jobs: [] }), deliveries: vi.fn().mockResolvedValue({ deliveries: [] }) }));
    expect(await screen.findByTestId('setup-progress')).toHaveTextContent('3 of 5 done');
    const keys = screen.getByTestId('setup-keys');
    expect(keys).toHaveAttribute('aria-current', 'step');
    expect(keys).toHaveTextContent('Your configuration runs Claude: add its key.');
    expect(screen.getByTestId('setup-telemetry')).toHaveTextContent('Optional');
    expect(within(screen.getByTestId('setup-first-job')).getByRole('link', { name: /Open its issues/ })).toHaveAttribute('href', 'https://github.com/acme/web/issues');
    unmount();
    // Keys in, then the first job: the next step says which label to add, where.
    showInstallation(
      api({
        overview: vi.fn().mockResolvedValue({ ...fresh, keys: [{ name: 'ANTHROPIC_API_KEY', configured: true, required: true }] }),
        jobs: vi.fn().mockResolvedValue({ jobs: [] }),
        deliveries: vi.fn().mockResolvedValue({ deliveries: [] }),
      }),
    );
    const first = await screen.findByTestId('setup-first-job');
    expect(first).toHaveAttribute('aria-current', 'step');
    expect(first).toHaveTextContent('Add the label updraft to an issue in acme/web.');
  });

  it("sends the first job to the configuration when no label there is the viewer's to apply, and counts a first job after its record is gone", async () => {
    const ready = overview({
      config: { activeVersion: 2 },
      keys: [{ name: 'ANTHROPIC_API_KEY', configured: true, required: true }],
      telemetry: { configured: false, enabled: false },
      activity: { window: { deliveries: 0, deliveriesComplete: true, jobs: 0, jobsComplete: true }, deliveries: {}, jobs: {}, running: 0 },
    });
    const { unmount } = showInstallation(api({ overview: vi.fn().mockResolvedValue(ready), jobs: vi.fn().mockResolvedValue({ jobs: [] }), deliveries: vi.fn().mockResolvedValue({ deliveries: [] }) }));
    const first = await screen.findByTestId('setup-first-job');
    expect(first).toHaveTextContent('add your GitHub login to the allowed actors');
    expect(within(first).getByRole('link', { name: 'Edit configuration' })).toHaveAttribute('href', '/installations/55/config');
    unmount();
    const again = showInstallation(api({ overview: vi.fn().mockResolvedValue({ ...ready, config: { activeVersion: 2, replaced: ['acme/web'] } }), jobs: vi.fn().mockResolvedValue({ jobs: [] }), deliveries: vi.fn().mockResolvedValue({ deliveries: [] }) }));
    expect(await screen.findByTestId('setup-first-job')).toHaveTextContent('acme/web was recreated on GitHub since the configuration was published: publish it again.');
    again.unmount();
    const retired = showInstallation(api({ overview: vi.fn().mockResolvedValue({ ...ready, config: { activeVersion: 2, retiredAgents: ['kiro'] } }), jobs: vi.fn().mockResolvedValue({ jobs: [] }), deliveries: vi.fn().mockResolvedValue({ deliveries: [] }) }));
    expect(await screen.findByTestId('setup-first-job')).toHaveTextContent('Your workflows run Kiro, which Updraft Cloud no longer runs here: choose another agent and publish again.');
    retired.unmount();
    showInstallation(api({ overview: vi.fn().mockResolvedValue({ ...ready, activity: { ...ready.activity, firstJobAt: '2026-10-01T00:00:00.000Z' } }), jobs: vi.fn().mockResolvedValue({ jobs: [] }), deliveries: vi.fn().mockResolvedValue({ deliveries: [] }) }));
    await screen.findByTestId('installation-status');
    expect(screen.queryByTestId('setup')).toBeNull();
  });

  it("lists a pull request's review-loop job and its events by pull request, with why one started nothing", async () => {
    const prJob = job({ jobId: 'job_pullreq001', issue: undefined, issueUrl: undefined, label: undefined, pullRequest: 40, prUrl: 'https://github.com/acme/web/pull/40', result: 'success', outcome: 'succeeded' });
    const prDeliveries: Delivery[] = [
      { at: NOW, deliveryId: 'p-3', event: 'pull_request_review', action: 'submitted', repository: 'acme/web', pullRequest: 40, sender: 'sam', disposition: 'filtered', reason: 'actor_not_allowed' },
      { at: NOW, deliveryId: 'p-2', event: 'pull_request', action: 'synchronize', repository: 'acme/web', pullRequest: 40, disposition: 'coalesced' },
      { at: NOW, deliveryId: 'p-1', event: 'pull_request_review', action: 'submitted', repository: 'acme/web', pullRequest: 40, disposition: 'filtered', reason: 'comment_review' },
    ];
    showInstallation(api({ jobs: vi.fn().mockResolvedValue({ jobs: [prJob] }), deliveries: vi.fn().mockResolvedValue({ deliveries: prDeliveries }) }), '/installations/55?tab=deliveries');
    const list = await screen.findByTestId('delivery-list');
    expect(within(list).getByTestId('delivery-p-3')).toHaveTextContent('acme/web#40');
    expect(within(list).getByTestId('delivery-p-3')).toHaveTextContent('The person who reviewed or pushed may not start work.');
    expect(within(list).getByTestId('delivery-p-2')).toHaveTextContent('Folded into the job for pull request #40, which sees it.');
    expect(within(list).getByTestId('delivery-p-1')).toHaveTextContent('"Request changes" does');
  });

  it("names a review-loop job by its pull request in the jobs list", async () => {
    const prJob = job({ jobId: 'job_pullreq001', issue: undefined, issueUrl: undefined, label: undefined, pullRequest: 40, prUrl: 'https://github.com/acme/web/pull/40', result: 'success', outcome: 'succeeded' });
    showInstallation(api({ jobs: vi.fn().mockResolvedValue({ jobs: [prJob] }) }));
    const row = await screen.findByTestId('job-job_pullreq001');
    expect(within(row).getByRole('link', { name: 'acme/web#40' })).toHaveAttribute('href', '/installations/55/jobs/job_pullreq001');
    expect(row).toHaveTextContent('Review loop');
  });

  it('shows no checklist once every step jobs need is done, telemetry or not', async () => {
    showInstallation(api({ overview: vi.fn().mockResolvedValue(overview({ telemetry: { configured: false, enabled: false } })) }));
    await screen.findByTestId('installation-status');
    expect(screen.queryByTestId('setup')).toBeNull();
  });

  it('lists deliveries with what became of each, and filters to the problems', async () => {
    showInstallation(api(), '/installations/55?tab=deliveries');
    const list = await screen.findByTestId('delivery-list');
    expect(within(list).getByTestId('delivery-d-3')).toHaveTextContent('The person who applied the label may not start work.');
    expect(within(list).getByTestId('delivery-d-2')).toHaveTextContent('The daily job limit was reached.');
    expect(within(within(list).getByTestId('delivery-d-1')).getByRole('link', { name: 'View job' })).toHaveAttribute('href', '/installations/55/jobs/job_abcdefgh01');
    await userEvent.click(screen.getByRole('button', { name: /problems/i }));
    await waitFor(() => expect(screen.queryByTestId('delivery-d-3')).not.toBeInTheDocument());
    expect(screen.getByTestId('delivery-d-2')).toBeInTheDocument();
  });

  it('shows the repositories with which are configured', async () => {
    showInstallation(api(), '/installations/55?tab=repositories');
    const list = await screen.findByTestId('repository-list');
    expect(list).toHaveTextContent('acme/webPrivateConfigured');
    expect(list).toHaveTextContent('acme/docsNot configured');
  });

  it('refreshes itself while a job runs', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const a = api({ overview: vi.fn().mockResolvedValue(overview({ activity: { window: { deliveries: 3, deliveriesComplete: true, jobs: 2, jobsComplete: true }, deliveries: {}, jobs: {}, running: 1 } })) });
      showInstallation(a, '/installations/55', 1000);
      await screen.findByTestId('installation-status');
      expect(a.overview).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1100);
      });
      await waitFor(() => expect(a.overview).toHaveBeenCalledTimes(2));
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a refusal, and never calls the API for a bad id', async () => {
    const refused = api({ overview: vi.fn().mockRejectedValue(new ApiError(403, 'not_authorized', 'You are not a member of that installation')) });
    showInstallation(refused);
    expect(await screen.findByTestId('installation-error')).toHaveTextContent('not a member');
    const never = api();
    showInstallation(never, '/installations/abc');
    expect(never.overview).not.toHaveBeenCalled();
  });
});

function showJob(a: ReturnType<typeof fakeApi>, path = '/installations/55/jobs/job_abcdefgh01') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/installations/:id/jobs/:jobId" element={<JobPage api={a} />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('JobPage (#71)', () => {
  it('says how the job ended and what to do, with its facts, deliveries and the agent transcript first', async () => {
    const jobLog = vi.fn().mockImplementation(async (_id: number, _job: string, name: string) => ({ name, text: `${name} contents\nnpm test failed\n`, size: 40, truncated: false }));
    showJob(fakeApi({ job: vi.fn().mockResolvedValue({ job: job(), deliveries: [deliveries[2]] }), jobLog }));
    expect(await screen.findByTestId('job-result')).toHaveTextContent('Verification failed');
    expect(screen.getByTestId('job-help')).toHaveTextContent("verify commands");
    expect(screen.getByTestId('job-facts')).toHaveTextContent('2 min 5 s');
    expect(within(screen.getByTestId('job-facts')).getByRole('link', { name: 'v3' })).toHaveAttribute('href', '/installations/55/config/history');
    expect(screen.getByTestId('job-deliveries')).toHaveTextContent('Launched');
    expect(await screen.findByTestId('log-text')).toHaveTextContent('run.log contents');
    expect(jobLog).toHaveBeenCalledWith(55, 'job_abcdefgh01', 'run.log');
    await userEvent.click(screen.getByText('Updraft log'));
    await waitFor(() => expect(screen.getByTestId('log-text')).toHaveTextContent('updraft.log contents'));
    const logLink = screen.getByRole('link', { name: 'View run log' });
    expect(logLink).toHaveAttribute('href', '#job-logs');
    await userEvent.click(logLink);
    await waitFor(() => expect(screen.getByTestId('log-text')).toHaveTextContent('run.log contents'));
  });

  it('says when a log was cut to its end, and when it has expired', async () => {
    const size = 5 * 1024 * 1024;
    const jobLog = vi
      .fn()
      .mockResolvedValueOnce({ name: 'run.log', text: 'tail\n', size, start: size - 5, end: size, truncated: true })
      .mockRejectedValue(new ApiError(410, 'log_expired', 'expired'));
    showJob(fakeApi({ job: vi.fn().mockResolvedValue({ job: job(), deliveries: [] }), jobLog }));
    expect(await screen.findByTestId('log-size')).toHaveTextContent('of 5.0 MB');
    await userEvent.click(screen.getByText('Updraft log'));
    expect(await screen.findByText('This log has expired')).toBeInTheDocument();
  });

  describe('a long log, a page at a time', () => {
    // A log of 30 bytes in three pages: 'one\ntwo\n' (0-8), 'three\nfour\n' (8-19), 'five\nsix\nseven\n' (19-35).
    const pages = [
      { text: 'one\ntwo\n', start: 0, end: 8 },
      { text: 'three\nfour\n', start: 8, end: 19 },
      { text: 'five\nsix\nseven\n', start: 19, end: 35 },
    ];
    const pageApi = () =>
      vi.fn().mockImplementation(async (_id: number, _job: string, name: string, page: { before?: number } = {}) => {
        const p = page.before === undefined ? pages[2]! : pages.find((x) => x.end === page.before)!;
        return { name, ...p, size: 35, truncated: p.start > 0 };
      });

    it('reads only the last page at first, and an earlier one only when asked, above what is shown', async () => {
      const jobLog = pageApi();
      showJob(fakeApi({ job: vi.fn().mockResolvedValue({ job: job(), deliveries: [] }), jobLog }));
      expect(await screen.findByTestId('log-text')).toHaveTextContent('five six seven');
      expect(jobLog).toHaveBeenCalledTimes(1);
      expect(jobLog).toHaveBeenLastCalledWith(55, 'job_abcdefgh01', 'run.log');
      expect(screen.getByTestId('log-size')).toHaveTextContent('The last 16 bytes of 35 bytes');
      await userEvent.click(screen.getByTestId('log-earlier'));
      await waitFor(() => expect(screen.getByTestId('log-text').textContent).toBe('three\nfour\nfive\nsix\nseven\n'));
      expect(jobLog).toHaveBeenLastCalledWith(55, 'job_abcdefgh01', 'run.log', { before: 19 });
      await userEvent.click(screen.getByTestId('log-earlier'));
      await waitFor(() => expect(screen.getByTestId('log-text').textContent).toBe('one\ntwo\nthree\nfour\nfive\nsix\nseven\n'));
      // At the start: nothing earlier to load.
      expect(screen.queryByTestId('log-earlier')).toBeNull();
      expect(screen.getByTestId('log-size')).toHaveTextContent('35 bytes');
    });

    it('downloads the whole log only when asked, reading the rest a page at a time without showing it', async () => {
      const jobLog = pageApi();
      const blobs: Blob[] = [];
      const create = vi.fn((b: Blob) => (blobs.push(b), 'blob:x'));
      Object.assign(URL, { createObjectURL: create, revokeObjectURL: vi.fn() });
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      try {
        showJob(fakeApi({ job: vi.fn().mockResolvedValue({ job: job(), deliveries: [] }), jobLog }));
        const button = await screen.findByTestId('log-download');
        expect(button).toHaveTextContent('Download full log (35 bytes)');
        expect(jobLog).toHaveBeenCalledTimes(1);
        await userEvent.click(button);
        await waitFor(() => expect(click).toHaveBeenCalled());
        expect(jobLog).toHaveBeenCalledWith(55, 'job_abcdefgh01', 'run.log', { before: 19, limit: 1024 * 1024 });
        expect(jobLog).toHaveBeenCalledWith(55, 'job_abcdefgh01', 'run.log', { before: 8, limit: 1024 * 1024 });
        expect(await blobs[0]!.text()).toBe('one\ntwo\nthree\nfour\nfive\nsix\nseven\n');
        // What is shown is still the last page.
        expect(screen.getByTestId('log-text').textContent).toBe('five\nsix\nseven\n');
      } finally {
        click.mockRestore();
      }
    });
  });

  describe('retrying', () => {
    it('offers it for a job that did not finish its work, and opens the new job', async () => {
      const retryJob = vi.fn().mockResolvedValue({ jobId: 'job_newjob0001' });
      const jobApi = vi.fn().mockImplementation(async (_id: number, jobId: string) =>
        jobId === 'job_newjob0001' ? { job: job({ jobId, status: 'launched', result: 'running', retryable: false, logs: [], durationSeconds: undefined }), deliveries: [] } : { job: job({ retryable: true }), deliveries: [] },
      );
      showJob(fakeApi({ job: jobApi, jobLog: vi.fn().mockResolvedValue({ name: 'run.log', text: 'x', size: 1, truncated: false }), retryJob }));
      await userEvent.click(await screen.findByRole('button', { name: 'Retry job' }));
      expect(retryJob).toHaveBeenCalledWith(55, 'job_abcdefgh01');
      // The new job's page: running, so nothing to retry. The old page has a result too, so wait for the text itself.
      await waitFor(() => expect(screen.getByTestId('job-result')).toHaveTextContent('Running'));
      expect(jobApi).toHaveBeenCalledWith(55, 'job_newjob0001');
      expect(screen.queryByTestId('job-retry')).not.toBeInTheDocument();
    });

    it("says why when it could not start, and lets the person try again", async () => {
      const retryJob = vi.fn().mockRejectedValueOnce(new ApiError(429, 'throttled', 'Your installation is over a usage limit right now; try again later')).mockResolvedValue({ jobId: 'job_newjob0001' });
      showJob(fakeApi({ job: vi.fn().mockResolvedValue({ job: job({ retryable: true }), deliveries: [] }), jobLog: vi.fn().mockResolvedValue({ name: 'run.log', text: 'x', size: 1, truncated: false }), retryJob }));
      await userEvent.click(await screen.findByRole('button', { name: 'Retry job' }));
      expect(await screen.findByTestId('job-retry-error')).toHaveTextContent('over a usage limit');
      expect(screen.getByRole('button', { name: 'Retry job' })).toBeEnabled();
    });

    it('links a job that was retried to the job that retry started, and offers no second retry', async () => {
      showJob(fakeApi({ job: vi.fn().mockResolvedValue({ job: job({ retryable: false, retriedAs: 'job_newjob0001' }), deliveries: [] }), jobLog: vi.fn().mockResolvedValue({ name: 'run.log', text: 'x', size: 1, truncated: false }), retryJob: vi.fn() }));
      expect(await screen.findByRole('link', { name: 'job_newjob0001' })).toHaveAttribute('href', '/installations/55/jobs/job_newjob0001');
      expect(screen.queryByRole('button', { name: 'Retry job' })).not.toBeInTheDocument();
    });
    it('directs finished benchmark jobs to the harness', async () => {
      const benchmark = { runId: 'pilot', caseId: 'issue-17', arm: 'fast' };
      showJob(fakeApi({ job: vi.fn().mockResolvedValue({ job: job({ benchmark, retryable: false, logs: [] }), deliveries: [] }), retryJob: vi.fn() }));
      expect(await screen.findByText('To rerun this benchmark, submit a fresh arm through the benchmark harness.')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Retry job' })).not.toBeInTheDocument();
    });

    it('is not offered for a job that is running, succeeded, or cannot be retried', async () => {
      showJob(fakeApi({ job: vi.fn().mockResolvedValue({ job: job({ retryable: false }), deliveries: [] }), jobLog: vi.fn().mockResolvedValue({ name: 'run.log', text: 'x', size: 1, truncated: false }), retryJob: vi.fn() }));
      await screen.findByTestId('job-result');
      expect(screen.queryByRole('button', { name: 'Retry job' })).not.toBeInTheDocument();
    });
  });

  describe('the summary at the top', () => {
    const jobLog = vi.fn().mockResolvedValue({ name: 'run.log', text: 'x', size: 1, truncated: false });
    it('counts the elapsed time up while the job runs, from its start, and labels it so', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date', 'setInterval', 'clearInterval'] });
      try {
        const startedAt = new Date(Date.now() - 65_000).toISOString();
        showJob(fakeApi({ job: vi.fn().mockResolvedValue({ job: job({ status: 'launched', result: 'running', logs: [], durationSeconds: undefined, createdAt: startedAt }), deliveries: [] }), jobLog }));
        const facts = await screen.findByTestId('job-facts');
        expect(facts).toHaveTextContent('Elapsed (live)');
        expect(facts).toHaveTextContent('Running… 1:05');
        // findBy resolves when the DOM commits, but React flushes the interval's passive effect a moment later;
        // advancing the clock before then ticks nothing (the flake). Flush effects so the interval is registered first.
        await act(async () => {});
        await act(async () => {
          vi.advanceTimersByTime(3000);
        });
        expect(facts).toHaveTextContent('Running… 1:08');
      } finally {
        vi.useRealTimers();
      }
    });

    it('shows review counts only when the runner reported them, and a dash otherwise', async () => {
      const loop = { rounds: 1, maxRevisions: 3, reviews: 2 };
      showJob(fakeApi({ job: vi.fn().mockResolvedValue({ job: job({ detail: { loop } }), deliveries: [] }), jobLog }));
      const facts = await screen.findByTestId('job-facts');
      expect(facts).toHaveTextContent('2 reviews');
      expect(facts).toHaveTextContent('1 revision round of 3');
      cleanup();
      showJob(fakeApi({ job: vi.fn().mockResolvedValue({ job: job(), deliveries: [] }), jobLog }));
      expect(await screen.findByTestId('job-facts')).toHaveTextContent(/Review\s*—/);
    });

    it('puts the main links in one row at the top, with the conversation link when the trace was sent', async () => {
      const telemetry = { traceId: 'ab'.repeat(16), timelineUrl: 'https://ui.example.com/c', timelineLabel: 'Open in Agent Timeline', spans: 3, exported: 3, failed: 0 };
      showJob(fakeApi({ job: vi.fn().mockResolvedValue({ job: job({ prUrl: 'https://github.com/acme/web/pull/7', telemetry }), deliveries: [] }), jobLog }));
      const actions = await screen.findByTestId('job-actions');
      expect(within(actions).getByRole('link', { name: 'View run log' })).toHaveAttribute('href', '#job-logs');
      expect(within(actions).getByRole('link', { name: /Issue/ })).toHaveAttribute('href', 'https://github.com/acme/web/issues/12');
      expect(within(actions).getByRole('link', { name: /Pull request/ })).toHaveAttribute('href', 'https://github.com/acme/web/pull/7');
      expect(within(actions).getByRole('link', { name: /Open in Agent Timeline/ })).toHaveAttribute('href', 'https://ui.example.com/c');
    });

    it('offers no conversation link for a job that only collected telemetry locally', async () => {
      const telemetry = { traceId: 'ab'.repeat(16), local: true, timelineUrl: 'https://ui.example.com/c', spans: 0, exported: 0, failed: 0 };
      showJob(fakeApi({ job: vi.fn().mockResolvedValue({ job: job({ telemetry }), deliveries: [] }), jobLog }));
      await screen.findByTestId('job-actions');
      expect(screen.queryByTestId('job-hero-conversation')).not.toBeInTheDocument();
    });

    it('keeps the job id and raw outcome as quiet, copyable identifiers', async () => {
      const user = userEvent.setup();
      showJob(fakeApi({ job: vi.fn().mockResolvedValue({ job: job(), deliveries: [] }), jobLog }));
      const ids = await screen.findByTestId('job-identifiers');
      expect(ids).toHaveTextContent('job_abcdefgh01');
      expect(ids).toHaveTextContent('Outcome failed');
      await user.click(within(ids).getByRole('button', { name: 'Copy job' }));
      expect(await navigator.clipboard.readText()).toBe('job_abcdefgh01');
    });
  });

  it('shows a running job without logs yet, and refuses a bad job id without asking', async () => {
    showJob(fakeApi({ job: vi.fn().mockResolvedValue({ job: job({ status: 'launched', result: 'running', logs: [], durationSeconds: undefined }), deliveries: [] }) }));
    expect(await screen.findByText('Logs appear when the job ends')).toBeInTheDocument();
    expect(screen.getByTestId('job-facts')).toHaveTextContent('Running…');
    const never = fakeApi();
    showJob(never, '/installations/55/jobs/not-a-job');
    expect(await screen.findByTestId('job-error')).toBeInTheDocument();
    expect(never.job).not.toHaveBeenCalled();
  });
});

describe('queued jobs (#141)', () => {
  const queued = (over: Partial<JobView> = {}): JobView => job({
    jobId: 'job_queued0001', issue: 13, status: 'queued', result: 'queued', outcome: undefined, durationSeconds: undefined, logs: [], canCancel: true,
    queue: { state: 'queued', reason: 'concurrent_jobs', waitMessage: "Your account's current execution slot is occupied.", enqueuedAt: NOW, expiresAt: NOW, waitedSeconds: 125, position: 1, attempts: 0, deliveries: 1, eventName: 'issues', route: 'standard' },
    ...over,
  });

  it('lists queued work on its own, in order, as queued and never as running, and lets an owner cancel it', async () => {
    const cancelQueuedJob = vi.fn().mockResolvedValue({ jobId: 'job_queued0001', state: 'canceled' });
    showInstallation(api({
      jobs: vi.fn().mockResolvedValue({ jobs: [queued(), job({ jobId: 'job_running', status: 'launched', result: 'running' }), job()] }),
      cancelQueuedJob,
    }));
    const card = await screen.findByTestId('queued-jobs');
    const row = within(card).getByTestId('job-job_queued0001');
    expect(row).toHaveTextContent('Queued');
    expect(row).toHaveTextContent('#1 in line');
    expect(row).toHaveTextContent('Waiting 2 min 5 s');
    expect(row).toHaveTextContent("Your account's current execution slot is occupied. It starts automatically; no action is needed.");
    expect(row).not.toHaveTextContent('Running');
    // Not repeated among the running or the recent jobs.
    expect(screen.getAllByTestId('job-job_queued0001')).toHaveLength(1);
    await userEvent.click(within(row).getByLabelText('Actions for acme/web#13'));
    await userEvent.click(within(row).getByRole('button', { name: 'Cancel queued job' }));
    expect(cancelQueuedJob).toHaveBeenCalledWith(55, 'job_queued0001');
  });

  it('opens a queued job at its stable link before it starts: why it waits, its place, no estimated start', async () => {
    showJob(fakeApi({ job: vi.fn().mockResolvedValue({ job: queued(), deliveries: [] }) }), '/installations/55/jobs/job_queued0001');
    expect(await screen.findByTestId('job-result')).toHaveTextContent('Queued');
    const card = screen.getByTestId('job-queue');
    expect(within(card).getByTestId('job-queue-state')).toHaveTextContent('Waiting for capacity');
    expect(card).toHaveTextContent('#1');
    expect(card).toHaveTextContent("Your account's current execution slot is occupied.");
    expect(screen.getByTestId('job-facts')).toHaveTextContent('Not started');
    expect(card).not.toHaveTextContent(/estimated|ETA/i);
  });

  it('shows why queued work ended without starting, and what to do', async () => {
    showJob(fakeApi({ job: vi.fn().mockResolvedValue({ job: queued({ status: 'finished', result: 'not_run', canCancel: false, queue: { ...queued().queue!, state: 'refused', position: undefined, outcome: { at: NOW, reason: 'jobs_per_day', message: "the account's jobs for today (UTC) are used.", nextAction: 'Apply the label again tomorrow (UTC).' } } }), deliveries: [] }) }), '/installations/55/jobs/job_queued0001');
    const outcome = await screen.findByTestId('job-queue-outcome');
    expect(outcome).toHaveTextContent("The account's jobs for today (UTC) are used.");
    expect(outcome).toHaveTextContent('Apply the label again tomorrow (UTC).');
    expect(screen.getByTestId('job-queue-state')).toHaveTextContent('Not started');
  });
});
