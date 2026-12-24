import { z } from 'zod';
import { ToolError } from './backend.js';
import { DESTRUCTIVE, READ, WRITE, type ScopedRegistrar, type ToolContext } from './server.js';

/**
 * The tools, by area. Each is one or a few of the console's own routes (app.ts), called as the
 * key's person through the in-process backend: no tool decides anything the route does not.
 */

type Row = Record<string, unknown>;

const installationId = z.number().int().positive().optional()
  .describe('The installation id, from list_installations. Leave it out when the person has only one installation.');
const jobId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).describe('The job id, e.g. job_abc123');
const limit = (max: number, what: string) => z.number().int().min(1).max(max).optional().describe(`How many ${what} to return (default 50, at most ${max})`);

/** A job as a list shows it: enough to pick one, without its telemetry and timeline. */
const JOB_FIELDS = ['jobId', 'status', 'result', 'outcome', 'repository', 'issue', 'pullRequest', 'label', 'sender', 'createdAt', 'launchedAt', 'startedAt', 'finishedAt',
  'queuedSeconds', 'durationSeconds', 'wait', 'issueUrl', 'prUrl', 'retryable', 'retriedAs', 'canStop', 'canCancel', 'canResume', 'executionMode'] as const;
const compactJob = (job: Row) => Object.fromEntries(JOB_FIELDS.filter((k) => job[k] !== undefined).map((k) => [k, job[k]]));

const WORKFLOW_FIELDS = ['workflowId', 'repository', 'issue', 'pullRequest', 'prUrl', 'status', 'stage', 'reason', 'message', 'nextAction',
  'lastJobId', 'lastJobAt', 'waitingSince', 'paused', 'updatedAt'] as const;
const compactWorkflow = (w: Row) => Object.fromEntries(WORKFLOW_FIELDS.filter((k) => w[k] !== undefined).map((k) => [k, w[k]]));

interface Tenant { installationId: number; accountLogin: string; status: string; role: string }

export function registerTools(r: ScopedRegistrar, { backend }: ToolContext) {
  const get = (path: string, query?: Record<string, string | number | boolean | undefined>) => backend.request('GET', path, query ? { query } : {}) as Promise<Row>;
  const post = (path: string, json: unknown = {}) => backend.request('POST', path, { json }) as Promise<Row>;

  let tenants: Promise<{ linked: unknown; tenants: Tenant[] }> | undefined;
  const status = () => (tenants ??= get('/v1/github') as unknown as Promise<{ linked: unknown; tenants: Tenant[] }>);
  /** The installation a tool is about: the one given, or the person's only one. */
  const installation = async (id: number | undefined): Promise<number> => {
    if (id !== undefined) return id;
    const { tenants: all } = await status();
    if (all.length === 1) return all[0]!.installationId;
    if (all.length === 0) throw new ToolError('This person has no Updraft installations yet. Install the Updraft GitHub App from the console first.');
    throw new ToolError(`Name the installation_id: ${all.map((t) => `${t.installationId} (${t.accountLogin})`).join(', ')}`);
  };
  const base = async (id: number | undefined) => `/v1/installations/${await installation(id)}`;

  // ---- every key ----
  r.register(null, 'list_installations', {
    title: 'List installations', annotations: READ, input: {},
    description: "The GitHub accounts this person runs Updraft on, with each installation_id, the person's role (owner or member) and its status; and the GitHub login linked to this person.",
    run: async () => status(),
  });

  // ---- jobs: read ----
  r.register('jobs', 'whats_running', {
    title: "What's running", annotations: READ, input: { installation_id: installationId },
    description: 'Start here. Per installation: jobs running now, jobs launched but not started (`waiting`: a subscription worker runs one job at a time; `wait` says why, its place and its deadline), jobs waiting in the admission queue, and workflows that are blocked and need a person (with what to do next). Without installation_id, every installation this person belongs to.',
    run: async ({ installation_id }) => {
      const ids = installation_id !== undefined ? [installation_id] : (await status()).tenants.filter((t) => t.status === 'active').map((t) => t.installationId);
      return {
        installations: await Promise.all(ids.map(async (id) => {
          const [jobs, queue, blocked] = await Promise.all([
            get(`/v1/installations/${id}/jobs`, { limit: 100 }),
            get(`/v1/installations/${id}/queue`),
            get(`/v1/installations/${id}/workflows`, { status: 'blocked', limit: 20 }).catch(() => ({ workflows: [] })),
          ]);
          const launched = ((jobs.jobs as Row[] | undefined) ?? []).filter((j) => j.status === 'launched');
          // Launched with a `wait` has no agent at work yet: never listed as running.
          return {
            installationId: id,
            running: launched.filter((j) => !j.wait).map(compactJob),
            waiting: launched.filter((j) => j.wait).map(compactJob),
            queued: ((queue.queue as Row[] | undefined) ?? []).map(compactJob),
            blockedWorkflows: ((blocked.workflows as Row[] | undefined) ?? []).map(compactWorkflow),
          };
        })),
      };
    },
  });
  r.register('jobs', 'get_overview', {
    title: 'Installation overview', annotations: READ, input: { installation_id: installationId },
    description: "An installation's health: GitHub status and missing permissions, repositories (configured, paused, reachable), the active config version and the trigger labels that start a job per repository, agent keys, telemetry, and 30-day activity counts.",
    run: async ({ installation_id }) => get(`${await base(installation_id)}/overview`),
  });
  r.register('jobs', 'list_repositories', {
    title: 'List repositories', annotations: READ, input: { installation_id: installationId },
    description: 'The repositories the Updraft App can reach in an installation.',
    run: async ({ installation_id }) => get(`${await base(installation_id)}/repositories`),
  });
  r.register('jobs', 'list_jobs', {
    title: 'List jobs', annotations: READ, input: { installation_id: installationId, limit: limit(200, 'jobs') },
    description: 'Recent jobs, newest first, as compact rows: status (launched, finished or queued), result, repository, issue or pull request, who started it, and whether it can be retried, stopped or resumed.',
    run: async ({ installation_id, limit: n }) => {
      const out = await get(`${await base(installation_id)}/jobs`, { limit: n });
      return { jobs: ((out.jobs as Row[] | undefined) ?? []).map(compactJob) };
    },
  });
  r.register('jobs', 'get_job', {
    title: 'Get a job', annotations: READ, input: { installation_id: installationId, job_id: jobId },
    description: 'One job in full: when it was launched and started and why it waits (`wait`), what it is doing now and when it last showed work (`activity`: coding, reviewing, waiting, stalled), how it ended and why (`error` on a step of detail.steps), its deliveries, its logs (by name, for get_job_log), its telemetry timeline and job.benchmark (queue and run seconds, diff, review attempts, per-step model, usage, tools and failure reasons, null when unknown).',
    run: async ({ installation_id, job_id }) => get(`${await base(installation_id)}/jobs/${job_id}`),
  });
  r.register('jobs', 'get_job_log', {
    title: 'Read a job log', annotations: READ,
    input: { installation_id: installationId, job_id: jobId, name: z.enum(['updraft.log', 'run.log']).describe('updraft.log: what Updraft did; run.log: the agents\' output') },
    description: "The end of a job's log, when the job uploaded it and it has not expired.",
    run: async ({ installation_id, job_id, name }) => get(`${await base(installation_id)}/jobs/${job_id}/logs/${name}`),
  });
  r.register('jobs', 'list_queue', {
    title: 'List the admission queue', annotations: READ, input: { installation_id: installationId },
    description: 'Jobs waiting for capacity, in the order they will start.',
    run: async ({ installation_id }) => {
      const out = await get(`${await base(installation_id)}/queue`);
      return { queue: ((out.queue as Row[] | undefined) ?? []).map(compactJob) };
    },
  });
  r.register('jobs', 'list_workflows', {
    title: 'List workflows', annotations: READ,
    input: {
      installation_id: installationId,
      status: z.enum(['active', 'waiting', 'blocked', 'finished']).optional().describe('Only workflows with this status'),
      repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).optional().describe('Only this repository, owner/name'),
      limit: limit(200, 'workflows'),
    },
    description: "Workflows (an issue's jobs, reviews and pull request as one timeline), newest change first: stage, why one waits or is blocked, and what a person can do next.",
    run: async ({ installation_id, status: s, repository, limit: n }) => {
      const out = await get(`${await base(installation_id)}/workflows`, { status: s, repository, limit: n });
      return { workflows: ((out.workflows as Row[] | undefined) ?? []).map(compactWorkflow) };
    },
  });
  r.register('jobs', 'get_workflow', {
    title: 'Get a workflow', annotations: READ,
    input: { installation_id: installationId, workflow_id: z.string().regex(/^[0-9]+-[ip][0-9]+$/).describe('The workflow id, e.g. 123456-i42') },
    description: 'One workflow with its timeline of events and jobs, and its pause if automation was stopped.',
    run: async ({ installation_id, workflow_id }) => get(`${await base(installation_id)}/workflows/${workflow_id}`),
  });
  r.register('jobs', 'list_deliveries', {
    title: 'List webhook deliveries', annotations: READ, input: { installation_id: installationId, limit: limit(200, 'deliveries') },
    description: 'Recent GitHub webhook deliveries and what Updraft did with each (started a job, ignored and why): for "why did nothing happen when I labeled the issue?".',
    run: async ({ installation_id, limit: n }) => get(`${await base(installation_id)}/deliveries`, { limit: n }),
  });

  // ---- jobs: write ----
  r.register('jobs', 'start_issue', {
    title: 'Start work on an issue', annotations: WRITE,
    input: {
      installation_id: installationId,
      repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).describe('owner/name'),
      issue: z.number().int().positive().describe('The issue number'),
      label: z.string().min(1).max(50).describe("A trigger label configured for the repository (get_overview lists them under config.triggers)"),
    },
    description: "Start an agent on an open issue: the Updraft App applies the trigger label on this person's behalf and leaves a comment on the issue saying it did so from an AI assistant at this person's request. " +
      "The job runs as if this person had applied the label, so they must be an allowed actor. Runs agents and spends the installation's quota: confirm the repository, issue and label with the person first.",
    run: async ({ installation_id, repository, issue, label }) => post(`${await base(installation_id)}/issues/start`, { repository, issue, label }),
  });
  r.register('jobs', 'retry_job', {
    title: 'Retry a job', annotations: WRITE, input: { installation_id: installationId, job_id: jobId },
    description: "Run a job that did not finish its work again, as a new job (get_job says whether it is retryable). Runs agents: confirm with the person first.",
    run: async ({ installation_id, job_id }) => post(`${await base(installation_id)}/jobs/${job_id}/retry`),
  });
  r.register('jobs', 'stop_job', {
    title: 'Stop a running job', annotations: DESTRUCTIVE,
    input: { installation_id: installationId, job_id: jobId, reason: z.string().max(500).optional().describe('Why, shown on the job and workflow') },
    description: "Stop a running job and pause its workflow, so later GitHub events do not continue it until it is resumed; stopping a team run's job pauses nothing else on its issue. Its branch and pull request are kept. Confirm with the person first.",
    run: async ({ installation_id, job_id, reason }) => post(`${await base(installation_id)}/jobs/${job_id}/stop`, { reason: reason?.trim() || 'Stopped from an AI assistant' }),
  });
  r.register('jobs', 'resume_job', {
    title: 'Resume after a stop', annotations: WRITE, input: { installation_id: installationId, job_id: jobId },
    description: 'Lift the pause a stopped job left on its workflow, so future GitHub events continue it. Runs nothing by itself.',
    run: async ({ installation_id, job_id }) => post(`${await base(installation_id)}/jobs/${job_id}/resume`),
  });
  r.register('jobs', 'resume_workflow', {
    title: 'Resume a paused workflow', annotations: WRITE,
    input: {
      installation_id: installationId,
      workflow_id: z.string().regex(/^[1-9][0-9]{0,19}-[ip][1-9][0-9]{0,9}$/).optional().describe('The instance id from workflow_paused, e.g. 123456-i42'),
      repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).optional().describe('owner/name, together with issue'),
      issue: z.number().int().positive().max(9_999_999_999).optional(),
      pause: z.object({
        jobId: z.string().min(1),
        at: z.number().int().nonnegative(),
        subject: z.number().int().positive(),
      }).optional().describe('Copy the pause object from workflow_paused unchanged, including on retries.'),
    },
    description: 'Owners only. Resume by workflow_id or repository and issue. Pass pause from the refusal to protect newer stops. Omitting pause resumes the current pause and is unsafe to replay. Returns priorState and starts no job.',
    run: async ({ installation_id, workflow_id, repository, issue, pause }) => {
      if (workflow_id ? repository !== undefined || issue !== undefined : !repository || !issue) {
        throw new ToolError('Provide either workflow_id or both repository and issue.');
      }
      const root = await base(installation_id);
      let id = workflow_id;
      if (repository && issue) {
        const { repositories } = await get(`${root}/repositories`) as { repositories: { id: number; fullName: string }[] };
        const repo = repositories.find(r => r.fullName.toLowerCase() === repository.toLowerCase());
        if (!repo) throw new ToolError('Repository not found in this installation. Use the workflow_id from the refusal.');
        id = `${repo.id}-i${issue}`;
      }
      if (pause && pause.subject !== Number(id?.split('-')[1]?.slice(1))) {
        throw new ToolError('The pause subject must match the workflow being resumed.');
      }
      return post(`${root}/workflows/${id}/resume`, { ...pause, idempotent: true });
    },
  });
  r.register('jobs', 'cancel_queued_job', {
    title: 'Cancel a queued job', annotations: DESTRUCTIVE, input: { installation_id: installationId, job_id: jobId },
    description: 'Take a job out of the admission queue before it starts. Owners only.',
    run: async ({ installation_id, job_id }) => post(`${await base(installation_id)}/jobs/${job_id}/cancel`),
  });

  // ---- config: read ----
  r.register('config', 'get_config', {
    title: 'Get the configuration', annotations: READ, input: { installation_id: installationId },
    description: "The installation's configuration as the console's editor loads it: settings, repositories with their trigger labels and agents, and which agent keys are set (never their values). config.maxConcurrent (jobs at once) and config.agents.<name>.maxConcurrent appear once set; limits.ceilings has the most each may be.",
    run: async ({ installation_id }) => get(`${await base(installation_id)}/config`),
  });
  r.register('config', 'list_config_versions', {
    title: 'List config versions', annotations: READ, input: { installation_id: installationId },
    description: 'The published configuration versions, newest first: who published each and when, and which is active.',
    run: async ({ installation_id }) => get(`${await base(installation_id)}/config/versions`),
  });
  r.register('config', 'get_config_version', {
    title: 'Get a config version', annotations: READ, input: { installation_id: installationId, version: z.number().int().positive() },
    description: "One published version's files.",
    run: async ({ installation_id, version }) => get(`${await base(installation_id)}/config/versions/${version}`),
  });
  r.register('config', 'get_readiness', {
    title: 'Repository readiness', annotations: READ,
    input: { installation_id: installationId, refresh: z.boolean().optional().describe('Check again now instead of using the last minute\'s answer') },
    description: 'Per repository: the prerequisites for a job to run (App permissions, config, agent keys, quotas, job image), each verified, failing with the fix, or unverified.',
    run: async ({ installation_id, refresh }) => get(`${await base(installation_id)}/readiness`, refresh ? { refresh: 1 } : undefined),
  });

  // ---- insights: read ----
  r.register('insights', 'get_insights', {
    title: 'Insights', annotations: READ,
    input: {
      installation_id: installationId,
      window: z.enum(['24h', '7d', '30d', '90d', 'all']).optional().describe('How far back (default 30d)'),
      repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).optional().describe('Only this repository, owner/name'),
    },
    description: 'Outcomes over time, as `updraft stats` gives them: issues worked, review findings, rounds, by repository and by model.',
    run: async ({ installation_id, window, repo }) => get(`${await base(installation_id)}/insights`, { window, repo }),
  });

}
