import { createDynamoWorkflowStore } from './workflows/store.js';
import { createWorkflowRecorder } from './workflows/recorder.js';
import { createWorkflowReconciler, type ReconcileReport } from './workflows/reconcile.js';
import { createLabelScanner, type LabelScanReport } from './workflows/label-scan.js';
import { reconcileMetricsLine } from './workflows/metrics.js';
import { waitingId } from './native/sessions.js';
import { commentCanNeverPost, createWaitingNotifier } from './native/waiting-notice.js';
import { LambdaMicrovmsClient, RunMicrovmCommand } from '@aws-sdk/client-lambda-microvms';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GetParameterCommand, ParameterNotFound, SSMClient } from '@aws-sdk/client-ssm';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { createWebhookHandler } from './flows/webhook.js';
import { createMentionHandler } from './control/mentions.js';
import { createRoutineDispatcher } from './routines/dispatch.js';
import { createDynamoRoutineRuleStore } from './routines/rules.js';
import { createGitHubApi, GitHubError } from './github/client.js';
import { appJwt } from './github/jwt.js';
import { createSettingsLoader } from './github/settings.js';
import { createKillSwitch, KILL_SWITCH_PARAMETER } from './jobs/kill-switch.js';
import { createBundleKeys } from './tenants/key-needs.js';
import { configPrefix } from './tenants/paths.js';
import { createLauncher, internetEgressConnector, noIngressConnector, waitingComment, type Launcher, type LaunchRequest } from './jobs/launch.js';
import { createGitHubNotices } from './jobs/notices.js';
import { quotasFromEnv, throttleCommentPermissions, throttledComment, installationPage } from './jobs/quotas.js';
import { createAdmissionQueue, createGitHubRevalidator, createQueueDispatcher, dispatchMetricsLine, isQueueCancelRequest, type DispatchReport, type QueueCancelRequest, type QueueCancelResult, type QueueNotifier } from './jobs/queue.js';
import { createDynamoQueueStore, type QueueEntry } from './jobs/queue-store.js';
import { createRetryHandler, isRetryRequest, type RetryRequest, type RetryResult } from './jobs/retry.js';
import { createDynamoStore } from './store/dynamo.js';
import { nativeAws } from './native/aws.js';
import { providerKeys, type NativeProvider } from './native/provider.js';
import { awsJobStopper } from './jobs/stop-aws.js';
import { BENCHMARK_LABEL } from './benchmarks/config.js';
import { createBenchmarkCatalog } from './benchmarks/catalog.js';
import { createBenchmarkDispatch } from './benchmarks/dispatch.js';
import { createBenchmarkValidation } from './benchmarks/validation.js';
import { apiKeyHeader, authenticateBenchmarkKey, createDynamoBenchmarkKeyStore, type BenchmarkScope } from './benchmarks/api-keys.js';
import { safeMessage } from './tenants/redact.js';

/**
 * The GitHub webhook's Lambda entry point (dist/webhook.mjs): POST /api/webhooks/github, a route
 * with no authorizer. API Gateway passes a JSON body through as the exact string GitHub signed.
 */

const env = process.env;
const store = createDynamoStore(env.TABLE_NAME ?? '');
const workflowStore = createDynamoWorkflowStore(env.TABLE_NAME ?? '');
const workflows = createWorkflowRecorder({ store: workflowStore, pauses: store });

// GitHub waits 10 seconds for a webhook: one retry at most.
const clientOptions = { maxAttempts: 2 };
const s3 = new S3Client(clientOptions);
const ssm = new SSMClient(clientOptions);
const secrets = new SecretsManagerClient(clientOptions);
const microvms = new LambdaMicrovmsClient(clientOptions);
const github = createGitHubApi();
const loadSettings = createSettingsLoader();
const benchmarkInstallationId = Number(env.BENCHMARK_INSTALLATION_ID);
const benchmarkRepositoryId = Number(env.BENCHMARK_REPOSITORY_ID);
const benchmarkInstallationConfigured = Number.isSafeInteger(benchmarkInstallationId) && benchmarkInstallationId > 0;
const benchmarkEnabled = benchmarkInstallationConfigured &&
  Number.isSafeInteger(benchmarkRepositoryId) && benchmarkRepositoryId > 0;

const killSwitch = createKillSwitch({
  read: async () => {
    try {
      return (await ssm.send(new GetParameterCommand({ Name: env.KILL_SWITCH_PARAMETER || KILL_SWITCH_PARAMETER }))).Parameter?.Value ?? null;
    } catch (err) {
      if (err instanceof ParameterNotFound) return null;
      throw err;
    }
  },
});

// The published image version (scripts/build-job-image.ts writes it after a successful build).
// Cached briefly, so a new build is picked up within a minute without a deploy.
const IMAGE_VERSION_TTL_MS = 60_000;
let cachedVersion: { value: string | null; at: number } | undefined;
async function imageVersion(): Promise<string | null> {
  if (cachedVersion && Date.now() - cachedVersion.at < IMAGE_VERSION_TTL_MS) return cachedVersion.value;
  let value: string | null = null;
  try {
    const out = await ssm.send(new GetParameterCommand({ Name: env.JOB_IMAGE_VERSION_PARAMETER ?? '' }));
    value = out.Parameter?.Value?.trim() || null;
  } catch (err) {
    if (!(err instanceof ParameterNotFound)) throw err;
  }
  cachedVersion = { value, at: Date.now() };
  return value;
}

const nativeWorker = nativeAws(store);
const stopJob = awsJobStopper(store, nativeWorker.control, workflows);

/** Comments on an issue as the App, with a token for that one repository. Throws when it cannot. */
async function commentOnIssue(installationId: number, repositoryId: number, repository: string, issue: number, body: string) {
  const settings = await loadSettings();
  if (!settings) throw new Error('the App settings are unavailable');
  const { token } = await github.createInstallationToken(appJwt(settings.appId, settings.privateKey, Date.now()), installationId,
    { repositoryIds: [repositoryId], permissions: { issues: 'write' } });
  await github.createIssueComment(token, repository, issue, body);
}

/** A parked Claude job whose wait came to need a sign-in gets its one comment then (#176). */
const notifyWaitingClaude = nativeWorker.managed && nativeWorker.resolveNative ? createWaitingNotifier({
  tenants: store, sessions: nativeWorker.managed.sessions, resolveNative: nativeWorker.resolveNative, workflows,
  // Waits on the shared session may be for Codex's login too.
  ...(nativeWorker.resolveCodex ? { resolveCodex: nativeWorker.resolveCodex } : {}),
  ...(env.CLAUDE_CONSOLE_ORIGIN ? { consoleOrigin: env.CLAUDE_CONSOLE_ORIGIN } : {}),
  comment: (job, body) => commentOnIssue(job.request.installationId, job.subject.repositoryId, job.subject.repository, job.subject.issue, body),
}) : undefined;
/** The same for a Codex job parked on a Codex-only session before sessions held both logins (#125). */
const notifyWaitingCodex = nativeWorker.managedCodex && nativeWorker.resolveCodex ? createWaitingNotifier({
  provider: 'codex', tenants: store, sessions: nativeWorker.managedCodex.sessions, resolveNative: nativeWorker.resolveCodex, workflows,
  ...(env.CLAUDE_CONSOLE_ORIGIN ? { consoleOrigin: env.CLAUDE_CONSOLE_ORIGIN } : {}),
  comment: (job, body) => commentOnIssue(job.request.installationId, job.subject.repositoryId, job.subject.repository, job.subject.issue, body),
}) : undefined;

const putEvent = async (key: string, body: string) => {
  await s3.send(new PutObjectCommand({ Bucket: env.TENANT_BUCKET, Key: key, Body: body, ContentType: 'application/json' }));
};
const readEvent = async (key: string) => {
  try {
    const out = await s3.send(new GetObjectCommand({ Bucket: env.TENANT_BUCKET, Key: key }));
    return (await out.Body?.transformToString('utf8')) ?? null;
  } catch (err) {
    if ((err as { name?: string }).name === 'NoSuchKey') return null;
    throw err;
  }
};

// The admission queue (jobs/queue.ts): its acknowledgement is the App's own comment, written with
// a token for that one repository, allowed only to write issues (and a pull request's conversation).
const queueStore = createDynamoQueueStore(env.TABLE_NAME ?? '');
const consoleOrigin = env.UPDRAFT_CONSOLE_ORIGIN || undefined;
const queueToken = async (entry: QueueEntry) => {
  const settings = await loadSettings();
  if (!settings) throw new Error('the App settings are unavailable');
  const { token } = await github.createInstallationToken(appJwt(settings.appId, settings.privateKey, Date.now()), entry.installationId, {
    repositoryIds: [entry.repositoryId],
    permissions: throttleCommentPermissions(entry.issue === undefined),
  });
  return { token, bot: settings.slug ? `${settings.slug}[bot]` : undefined };
};
const queueNotifier: QueueNotifier = {
  async post(entry, body, marker) {
    const { token, bot } = await queueToken(entry);
    const subject = (entry.issue ?? entry.pullRequest)!;
    // A post whose answer was lost: found again, never posted twice. Only among the App's own
    // comments, so without its login nothing is posted at all (the sync logs and tries again).
    if (!bot) throw new Error('the App slug is unknown');
    const existing = await github.findIssueComment!(token, entry.repository, subject, marker, bot);
    return existing ?? (await github.postIssueComment!(token, entry.repository, subject, body));
  },
  async find(entry, marker) {
    const { token, bot } = await queueToken(entry);
    if (!bot) throw new Error('the App slug is unknown');
    return (await github.findIssueComment!(token, entry.repository, (entry.issue ?? entry.pullRequest)!, marker, bot)) ?? undefined;
  },
  async update(entry, commentId, body) {
    const { token } = await queueToken(entry);
    await github.updateIssueComment!(token, entry.repository, commentId, body);
  },
  async read(entry, commentId) {
    const { token } = await queueToken(entry);
    return github.issueCommentBody!(token, entry.repository, commentId);
  },
};
// Please-act comments (#173): a delivery refused for a missing key, a workflow blocked for a person.
const notices = createGitHubNotices({ github, loadSettings, ...(consoleOrigin ? { consoleOrigin } : {}) });
const admissionQueue = createAdmissionQueue({ store: queueStore, putEvent, notify: queueNotifier, workflows, ...(consoleOrigin ? { consoleOrigin } : {}) });


function launcher(): Launcher | undefined {
  if (!env.JOB_IMAGE_ARN || !env.BROKER_FUNCTION_NAME) return undefined;
  const region = env.AWS_REGION ?? '';
  const partition = env.PARTITION ?? 'aws';
  return createLauncher({
    store,
    stopJob: stopJob.advance,
    workflows,
    ...(benchmarkInstallationConfigured ? { benchmarkInstallationId } : {}),
    native: nativeWorker.launch,
    resolveNative: nativeWorker.resolveNative,
    ...(nativeWorker.resolveCodex ? { resolveCodex: nativeWorker.resolveCodex } : {}),
    ...(nativeWorker.managed || nativeWorker.managedCodex ? {
      async parkedClaude(request, provider = 'claude') {
        const managed = nativeWorker.managedOf(provider);
        if (!managed) return undefined;
        const id = waitingId(request.installationId, request.deliveryId, provider);
        return (await managed.sessions.get(request.installationId, id))?.id;
      },
      async waitForClaude(request, repository, repositoryId, issue, reason, retirement, provider = 'claude', logins) {
        // A job on the shared session parks on its waits (Claude's keys), with the logins it runs on.
        const parkOn = logins ? 'claude' : provider;
        const managed = nativeWorker.managedOf(parkOn);
        if (!managed) throw new Error('No managed session for this provider');
        const keys = providerKeys(parkOn);
        const { installationId, deliveryId, eventName, appBot } = request;
        const id = waitingId(installationId, deliveryId, parkOn);
        // One folder and retention tag for every provider's waiting events (provider.ts).
        const eventKey = `tenants/${installationId}/events/${keys.eventFolder}/${id}.json`;
        await s3.send(new PutObjectCommand({ Bucket: env.TENANT_BUCKET, Key: eventKey, Body: request.body, Tagging: 'updraft-retention=claude-wait' }));
        const sessions = managed.sessions;
        const waiting = await sessions.park({ installationId, deliveryId, eventName, appBot }, eventKey, Date.now(), { repository, repositoryId, issue }, logins);
        // Only a wait a person must end (a sign-in) is commented on now; one that ends by itself is
        // not, and gets its notice later only if it comes to need a sign-in (waiting-notice.ts, #176).
        let comment: string | undefined;
        try {
          if (env.CLAUDE_CONSOLE_ORIGIN) comment = waitingComment(new URL(`/installations/${installationId}/${keys.consolePage}?request=${id}`, env.CLAUDE_CONSOLE_ORIGIN).href, reason, retirement, provider, logins);
        } catch { comment = undefined; }
        const at = Date.now();
        if (waiting.created && comment && await sessions.claimNotice(installationId, waiting.id, at)) {
          try {
            await commentOnIssue(installationId, repositoryId, repository, issue, comment);
          } catch (error) {
            // A comment GitHub will never take keeps its claim; only a passing failure is retried later.
            if (!commentCanNeverPost(error)) await sessions.releaseNotice(installationId, waiting.id, at).catch(() => undefined);
            console.error(JSON.stringify({ claudeWaiting: 'issue comment failed', name: (error as Error)?.name }));
          }
        }
        return waiting.id;
      },
    } : {}),
    settings: {
      region,
      bucket: env.TENANT_BUCKET ?? '',
      imageArn: env.JOB_IMAGE_ARN,
      executionRoleArn: env.EXECUTION_ROLE_ARN ?? '',
      ingressConnectorArn: noIngressConnector(partition, region),
      egressConnectorArn: internetEgressConnector(partition, region),
      logGroup: env.MICROVM_LOG_GROUP ?? '',
      brokerFunctionName: env.BROKER_FUNCTION_NAME,
      consoleOrigin: env.UPDRAFT_CONSOLE_ORIGIN || undefined,
      maximumDurationSeconds: Number(env.MAX_DURATION_SECONDS ?? 10800),
      watchdogReserveSeconds: Number(env.WATCHDOG_RESERVE_SECONDS ?? 600),
    },
    imageVersion,
    bundleKeys: createBundleKeys(async (key) => {
      try {
        const out = await s3.send(new GetObjectCommand({ Bucket: env.TENANT_BUCKET, Key: key }));
        return (await out.Body?.transformToString('utf8')) ?? null;
      } catch (err) {
        if ((err as { name?: string }).name === 'NoSuchKey') return null;
        throw err;
      }
    }, configPrefix),
    putEvent,
    queue: admissionQueue,
    runMicrovm: async (input) => {
      const out = await microvms.send(new RunMicrovmCommand(input));
      return { microvmId: out.microvmId };
    },
    quotas: quotasFromEnv(env),
    killSwitch,
    // The App's own token for that one repository, allowed only to write issues (and a pull request's conversation).
    notifyRefused: (n) => notices.refused(n),
    notifyThrottled: async ({ installationId, repository, repositoryId, issue, pullRequest, limit, quotas }) => {
      const settings = await loadSettings();
      if (!settings) return;
      const { token } = await github.createInstallationToken(appJwt(settings.appId, settings.privateKey, Date.now()), installationId, {
        repositoryIds: [repositoryId],
        permissions: throttleCommentPermissions(pullRequest),
      });
      await github.createIssueComment(token, repository, issue, throttledComment(limit, quotas, pullRequest, installationPage(process.env.UPDRAFT_CONSOLE_ORIGIN, installationId)));
    },
  });
}

const launch = launcher();
const dispatcher = launch
  ? createQueueDispatcher({
      queue: queueStore,
      jobs: store,
      launch,
      readEvent,
      revalidate: createGitHubRevalidator({ github, loadSettings }),
      notify: queueNotifier,
      workflows,
      killSwitch,
      capacity: { store, quotas: quotasFromEnv(env) },
      ...(consoleOrigin ? { consoleOrigin } : {}),
    })
  : undefined;
const dispatchBenchmark = benchmarkEnabled && launch ? createBenchmarkDispatch({
  installationId: benchmarkInstallationId,
  repositoryId: benchmarkRepositoryId,
  store,
  launch,
  async readConfig(installationId, version) {
    try {
      const result = await s3.send(new GetObjectCommand({ Bucket: env.TENANT_BUCKET, Key: `${configPrefix(installationId, version)}config.yaml` }));
      return (await result.Body?.transformToString('utf8')) ?? null;
    } catch (error) {
      if ((error as Error)?.name === 'NoSuchKey') return null;
      throw error;
    }
  },
  async commitAvailable(installationId, repository, repositoryId, sha) {
    const settings = await loadSettings();
    if (!settings || !github.repositoryVisibility || !github.commitSha) return false;
    const { token } = await github.createInstallationToken(appJwt(settings.appId, settings.privateKey, Date.now()), installationId,
      { repositoryIds: [repositoryId], permissions: { metadata: 'read', contents: 'read' } });
    return (await github.repositoryVisibility(token, repository)).id === repositoryId &&
      (await github.commitSha(token, repository, sha)) === sha;
  },
  async issueOpenWithMarker(installationId, repository, repositoryId, issue) {
    const settings = await loadSettings();
    if (!settings || !github.issueState) return false;
    try {
      const { token } = await github.createInstallationToken(appJwt(settings.appId, settings.privateKey, Date.now()), installationId,
        { repositoryIds: [repositoryId], permissions: { issues: 'read' } });
      const state = await github.issueState(token, repository, issue);
      return state.open && !state.pullRequest && state.labels.some((label) => label.toLowerCase() === BENCHMARK_LABEL);
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return false;
      throw error;
    }
  },
  async repositoryIsPrivate(installationId, repository, repositoryId) {
    const settings = await loadSettings();
    if (!settings || !github.repositoryVisibility) return false;
    const { token } = await github.createInstallationToken(appJwt(settings.appId, settings.privateKey, Date.now()), installationId,
      { repositoryIds: [repositoryId], permissions: { metadata: 'read' } });
    const repo = await github.repositoryVisibility(token, repository);
    return repo.id === repositoryId && repo.visibility === 'private';
  },
}) : undefined;
/**
 * What the benchmark installation can run, for building benchmarks elsewhere (#235). GitHub is
 * read with a token that reaches only the benchmark repository and can only read it.
 */
const benchmarkCatalog = benchmarkEnabled ? createBenchmarkCatalog({
  installationId: benchmarkInstallationId,
  repositoryId: benchmarkRepositoryId,
  store,
  async readConfig(installationId, version) {
    try {
      const result = await s3.send(new GetObjectCommand({ Bucket: env.TENANT_BUCKET, Key: `${configPrefix(installationId, version)}config.yaml` }));
      return (await result.Body?.transformToString('utf8')) ?? null;
    } catch (error) {
      if ((error as Error)?.name === 'NoSuchKey') return null;
      throw error;
    }
  },
  github: (() => {
    let cached: { token: string; expiresAt: number } | undefined;
    const token = async () => {
      // An installation token lasts an hour: reuse one with a few minutes to spare.
      if (cached && cached.expiresAt - Date.now() > 5 * 60_000) return cached.token;
      const settings = await loadSettings();
      if (!settings) throw new Error('GitHub App settings are not configured');
      cached = await github.createInstallationToken(appJwt(settings.appId, settings.privateKey, Date.now()), benchmarkInstallationId,
        { repositoryIds: [benchmarkRepositoryId], permissions: { metadata: 'read', issues: 'read', contents: 'read' } });
      return cached.token;
    };
    return {
      async repositoryIsPrivate(repository: string) {
        const repo = await github.repositoryVisibility!(await token(), repository);
        return repo.id === benchmarkRepositoryId && repo.visibility === 'private';
      },
      async openIssuesWithLabel(repository: string, label: string, limit: number) {
        return github.openIssuesWithLabel!(await token(), repository, label, limit);
      },
      async matchingRefs(repository: string, prefix: string, limit: number) {
        return github.matchingRefs!(await token(), repository, prefix, limit);
      },
    };
  })(),
}) : undefined;
/**
 * Benchmark case validations (#236): the hidden tests run on a base and a reference commit, no
 * agent. GitHub is read as the catalog reads it; the job is launched as a dispatch is.
 */
const benchmarkValidation = benchmarkEnabled && launch ? createBenchmarkValidation({
  installationId: benchmarkInstallationId,
  repositoryId: benchmarkRepositoryId,
  store,
  launch,
  async readConfig(installationId, version) {
    try {
      const result = await s3.send(new GetObjectCommand({ Bucket: env.TENANT_BUCKET, Key: `${configPrefix(installationId, version)}config.yaml` }));
      return (await result.Body?.transformToString('utf8')) ?? null;
    } catch (error) {
      if ((error as Error)?.name === 'NoSuchKey') return null;
      throw error;
    }
  },
  github: (() => {
    let cached: { token: string; expiresAt: number } | undefined;
    const token = async () => {
      if (cached && cached.expiresAt - Date.now() > 5 * 60_000) return cached.token;
      const settings = await loadSettings();
      if (!settings) throw new Error('GitHub App settings are not configured');
      cached = await github.createInstallationToken(appJwt(settings.appId, settings.privateKey, Date.now()), benchmarkInstallationId,
        { repositoryIds: [benchmarkRepositoryId], permissions: { metadata: 'read', contents: 'read' } });
      return cached.token;
    };
    return {
      async repositoryIsPrivate(repository: string) {
        const repo = await github.repositoryVisibility!(await token(), repository);
        return repo.id === benchmarkRepositoryId && repo.visibility === 'private';
      },
      async commitSha(repository: string, ref: string) {
        return github.commitSha!(await token(), repository, ref);
      },
    };
  })(),
}) : undefined;
/**
 * A benchmark route's caller (#241): an `x-api-key` of the benchmark installation with the route's
 * scope. The routes have no API Gateway authorizer, so they are reachable through CloudFront's
 * /api/* behaviour; this is their authentication. null when the call may go ahead.
 */
const benchmarkKeys = createDynamoBenchmarkKeyStore(env.TABLE_NAME ?? '');
async function benchmarkCaller(event: APIGatewayProxyEvent, scope: BenchmarkScope): Promise<{ status: number; body: object } | null> {
  const auth = await authenticateBenchmarkKey(apiKeyHeader(event.headers), scope, {
    keys: benchmarkKeys, tenants: store, installationId: benchmarkInstallationId,
    logError: (err) => console.error(JSON.stringify({ benchmarkKey: 'last used not recorded', message: safeMessage(err) })),
  });
  return auth.ok ? null : { status: auth.status, body: auth.body };
}

const handleWebhook = createWebhookHandler({
  store,
  github,
  loadSettings,
  launch,
  // Declared below, with the retry it resumes through; called only once a delivery arrives.
  mentions: (event) => mentionHandler(event),
  ...(dispatcher ? { queueEvents: dispatcher } : {}),
  ...(benchmarkInstallationConfigured ? { benchmarkInstallationId } : {}),
  routines: createRoutineDispatcher({
    store, rules: createDynamoRoutineRuleStore(env.TABLE_NAME ?? ''), killSwitch,
    readToken: async (name) => (await secrets.send(new GetSecretValueCommand({ SecretId: name }))).SecretString ?? null,
    notifyRun: async (installationId, repository, repositoryId, issue, sessionUrl) => {
      const settings = await loadSettings();
      if (!settings) return;
      const token = (await github.createInstallationToken(appJwt(settings.appId, settings.privateKey, Date.now()), installationId,
        { repositoryIds: [repositoryId], permissions: { issues: 'write' } })).token;
      await github.createIssueComment(token, repository, issue, `Claude Code scheduled task started: ${sessionUrl}`);
    },
  }),
});

// A retry from the console (jobs/retry.ts): the API function invokes this one directly, since
// the launcher's permissions are here. Only a caller allowed to invoke the function can send it.
const retryJob = launch
  ? createRetryHandler({
      store,
      launch,
      readEvent,
      appBot: async () => {
        const settings = await loadSettings();
        return settings?.slug ? `${settings.slug}[bot]` : undefined;
      },
    })
  : undefined;

// Commands by mention (control/mentions.ts, #135). Every call uses a token for that one
// repository, with only the permission the call needs.
const scopedToken = async (installationId: number, repositoryId: number, permissions: Record<string, string>) => {
  const settings = await loadSettings();
  if (!settings) throw new Error('the App settings are unavailable');
  return (await github.createInstallationToken(appJwt(settings.appId, settings.privateKey, Date.now()), installationId, { repositoryIds: [repositoryId], permissions })).token;
};
const mentionHandler = createMentionHandler({
  store,
  slug: async () => (await loadSettings())?.slug || undefined,
  github: {
    async permission(installationId, repositoryId, repository, login) {
      return github.repositoryPermission!(await scopedToken(installationId, repositoryId, { metadata: 'read' }), repository, login);
    },
    async pullRequest(installationId, repositoryId, repository, number) {
      return github.pullRequestHead!(await scopedToken(installationId, repositoryId, { pull_requests: 'read' }), repository, number);
    },
    async issueOpen(installationId, repositoryId, repository, number) {
      return (await github.issueState!(await scopedToken(installationId, repositoryId, { issues: 'read' }), repository, number)).open;
    },
    async reply(installationId, repositoryId, repository, number, body) {
      // A pull request's conversation takes pull request access as well (quotas.ts throttleCommentPermissions).
      await github.createIssueComment(await scopedToken(installationId, repositoryId, throttleCommentPermissions(true)), repository, number, body);
    },
  },
  stopJob: (installationId, jobId, by, reason) => stopJob.request(installationId, jobId, by, reason),
  ...(dispatcher ? { queue: { waitingFor: (id: number, repositoryId: number, subject: { issue?: number; pullRequest?: number }) => queueStore.waitingFor(id, repositoryId, subject), cancel: (id: number, jobId: string, by: string) => dispatcher.cancel(id, jobId, by) } } : {}),
  ...(retryJob ? { retry: retryJob } : {}),
  issueOfPullRequest: (installationId, repositoryId, pullRequest) => workflows.issueOfPullRequest(installationId, repositoryId, pullRequest),
  // A workflow record (kept 90 days after its last change) or a pause (kept until resumed).
  managedPullRequest: async (installationId, repositoryId, pullRequest) =>
    (await workflowStore.workflowOfPullRequest(installationId, repositoryId, pullRequest)) !== null || (await store.getWorkflowPause(installationId, repositoryId, pullRequest)) !== null,
  managedIssue: async (installationId, repositoryId, issue) =>
    (await workflowStore.getWorkflow(installationId, `${repositoryId}-i${issue}`)) !== null || (await store.getWorkflowPause(installationId, repositoryId, issue)) !== null,
  ...(consoleOrigin ? { consoleOrigin } : {}),
  workflows,
});

/** Starts the parked jobs of an installation's session once it is signed in: Claude's, or with `provider`, Codex's. */
async function resumeClaude(installationId: number, provider: NativeProvider = 'claude') {
  const sessions = nativeWorker.managedOf(provider)?.sessions;
  if (!sessions || !launch) return;
  for (const pending of await sessions.pending(installationId)) {
    const key = `tenants/${installationId}/events/${providerKeys(provider).eventFolder}/${pending.id}.json`;
    if (pending.eventKey !== key || pending.request.installationId !== installationId) continue;
    const existing = await store.getJob(pending.id);
    if (existing) {
      await sessions.finish(installationId, pending.id, 'started', existing.jobId);
      continue;
    }
    const out = await s3.send(new GetObjectCommand({ Bucket: env.TENANT_BUCKET, Key: key }));
    const body = await out.Body?.transformToString('utf8');
    if (!body) throw new Error('Waiting job event unavailable');
    const payload = JSON.parse(body) as LaunchRequest['payload'];
    const repository = payload.repository?.full_name;
    const repositoryId = payload.repository?.id;
    const issue = payload.issue?.number;
    const label = payload.label?.name;
    if (typeof repository !== 'string' || typeof repositoryId !== 'number' || typeof issue !== 'number' || typeof label !== 'string') {
      await sessions.finish(installationId, pending.id, 'canceled', 'The original issue or label is unavailable.');
      continue;
    }
    const settings = await loadSettings();
    if (!settings || !github.issueState) throw new Error('GitHub issue status is unavailable');
    let current;
    try {
      const { token } = await github.createInstallationToken(appJwt(settings.appId, settings.privateKey, Date.now()), installationId,
        { repositoryIds: [repositoryId], permissions: { issues: 'read' } });
      current = await github.issueState(token, repository, issue);
    } catch (error) {
      if (!(error instanceof GitHubError) || error.status !== 404) throw error;
      await sessions.finish(installationId, pending.id, 'canceled', 'The issue or repository is no longer accessible.');
      continue;
    }
    if (!current.open || !current.labels.some((name) => name.toLowerCase() === label.toLowerCase())) {
      await sessions.finish(installationId, pending.id, 'canceled', 'The issue was closed or its start label was removed.');
      continue;
    }
    // The logins it was parked for; a wait from before the shared session, its store's provider.
    const result = await launch({ ...pending.request, body, payload, jobId: pending.id, resumeClaude: true, resumeLogins: pending.logins ?? [provider] });
    if (result.disposition === 'launched' && result.jobId) await sessions.finish(installationId, pending.id, 'started', result.jobId);
    else if (['not_dispatched', 'tenant_inactive', 'no_config', 'missing_key'].includes(result.disposition) &&
      result.reason !== 'native_worker_unavailable') {
      await sessions.finish(installationId, pending.id, 'canceled', result.message ?? 'This job is no longer eligible to start. Check the installation configuration.');
    }
  }
}

// Workflow reconciliation (workflows/reconcile.ts), on its own schedule. It reports what it
// finds, and recovers what is safe to (workflows/recovery.ts): only through the launcher (and the
// admission queue behind it) and the console retry, with their fences.
const appBot = async () => {
  const settings = await loadSettings();
  return settings?.slug ? `${settings.slug}[bot]` : undefined;
};
const reconcileWorkflows = createWorkflowReconciler({
  store: workflowStore, controls: store, jobs: store, github, loadSettings, killSwitch, notifyBlocked: notices.blocked,
  ...(launch && retryJob ? { recovery: { launch, retry: retryJob, appBot, queue: queueStore } } : {}),
});

const scanLabels = createLabelScanner({ tenants: store, store: workflowStore, github, loadSettings });

const isStreamWake = (event: object): event is { Records: unknown[] } => 'Records' in event && Array.isArray((event as { Records?: unknown }).Records);

/** A dispatch run: on the schedule, or woken by the table stream (a slot freed, work queued). */
async function dispatchQueue(trigger: 'schedule' | 'wake'): Promise<DispatchReport | undefined> {
  if (!dispatcher) return undefined;
  const report = await dispatcher.dispatch();
  console.log(dispatchMetricsLine(report, trigger, Date.now()));
  return report;
}

export async function handler(
  event: APIGatewayProxyEvent | RetryRequest | QueueCancelRequest | { action: 'resumeClaude'; installationId: number; provider?: NativeProvider } | { action: 'reconcileWorkflows' } | { action: 'dispatchQueue' } | { Records: unknown[] },
): Promise<APIGatewayProxyResult | RetryResult | QueueCancelResult | DispatchReport | (ReconcileReport & { labels: LabelScanReport }) | void> {
  // The table stream (template.yaml QueueWake): a slot was given back, or work was queued. Only a
  // wakeup: the scheduled run catches anything this misses, so it never fails (no stream retries).
  if (isStreamWake(event)) {
    try {
      await dispatchQueue('wake');
    } catch (err) {
      console.error(JSON.stringify({ queueDispatch: 'wake failed', name: (err as Error)?.name, message: (err as Error)?.message }));
    }
    return;
  }
  if ('action' in event && event.action === 'dispatchQueue') {
    const report = await dispatchQueue('schedule');
    if (report && report.failed > 0) throw new Error(`queue dispatch failed for ${report.failed} entr${report.failed === 1 ? 'y' : 'ies'}`);
    return report;
  }
  if (isQueueCancelRequest(event)) {
    if (!dispatcher) return { ok: false, status: 404, code: 'not_found', message: 'Jobs are not configured' };
    const { installationId, jobId, by } = event.updraftQueue;
    return dispatcher.cancel(installationId, jobId, by);
  }
  if ('action' in event && event.action === 'reconcileWorkflows') {
    const report = await reconcileWorkflows();
    // Labeled issues whose delivery never came (workflows/label-scan.ts): reported, never started.
    const labels = !(await killSwitch.engaged()) ? await scanLabels() : { tenants: 0, flagged: 0, failed: 0 };
    // Parked Claude jobs whose wait now needs a sign-in: one comment each (native/waiting-notice.ts).
    const none = { tenants: 0, noticed: 0, unpostable: 0, failed: 0 };
    const notices = notifyWaitingClaude ? await notifyWaitingClaude() : none;
    // Codex's waits get their own one notice each (#125), whatever Claude's run did.
    const codexNotices = notifyWaitingCodex ? await notifyWaitingCodex() : none;
    const combined = { ...report, labels };
    // Metrics first, whatever follows: a failing run is what the alarms look for.
    console.log(reconcileMetricsLine(report, labels, Date.now()));
    console.log(JSON.stringify({ claudeWaitingNotices: notices, ...(notifyWaitingCodex ? { codexWaitingNotices: codexNotices } : {}) }));
    // The next run (five minutes on) retries what failed; fail this one so alarms see it.
    if (report.failed > 0 || labels.failed > 0 || notices.failed > 0 || codexNotices.failed > 0) {
      throw new Error(`workflow reconciliation failed for ${report.failed} workflow(s), ${labels.failed} tenant label scan(s) and ${notices.failed + codexNotices.failed} subscription sign-in notice(s)`);
    }
    return combined;
  }
  if ('action' in event) {
    if (event.action === 'resumeClaude' && Number.isSafeInteger(event.installationId) && event.installationId > 0) {
      await resumeClaude(event.installationId, (event as { provider?: unknown }).provider === 'codex' ? 'codex' : 'claude');
    }
    return;
  }
  if (isRetryRequest(event)) {
    return retryJob ? retryJob(event) : { ok: false, status: 503, code: 'jobs_off', message: 'Jobs are not configured' };
  }
  const body = event.isBase64Encoded && event.body ? Buffer.from(event.body, 'base64').toString('utf8') : (event.body ?? '');
  if (event.resource === '/api/benchmark/catalog' && event.httpMethod === 'GET') {
    const reply = (statusCode: number, data: object) => ({ statusCode, headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
    if (!benchmarkCatalog) return reply(404, { disposition: 'benchmark_unavailable' });
    const refused = await benchmarkCaller(event, 'benchmark:read');
    if (refused) return reply(refused.status, refused.body);
    const result = await benchmarkCatalog();
    return reply(result.status, result);
  }
  if (event.resource === '/api/benchmark/jobs' && event.httpMethod === 'POST') {
    const reply = (statusCode: number, data: object) => ({ statusCode, headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
    if (!dispatchBenchmark) return reply(404, { disposition: 'benchmark_unavailable' });
    const refused = await benchmarkCaller(event, 'benchmark:dispatch');
    if (refused) return reply(refused.status, refused.body);
    if (Buffer.byteLength(body) > 8192) return reply(400, { disposition: 'invalid_benchmark' });
    let request: unknown;
    try { request = JSON.parse(body); } catch { return reply(400, { disposition: 'invalid_benchmark' }); }
    const result = await dispatchBenchmark(request);
    return reply(result.status, result);
  }
  if (event.resource === '/api/benchmark/validations' && event.httpMethod === 'POST') {
    const reply = (statusCode: number, data: object) => ({ statusCode, headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
    if (!benchmarkValidation) return reply(404, { disposition: 'benchmark_unavailable' });
    const refused = await benchmarkCaller(event, 'benchmark:validate');
    if (refused) return reply(refused.status, refused.body);
    if (Buffer.byteLength(body) > 8192) return reply(400, { disposition: 'invalid_validation' });
    let request: unknown;
    try { request = JSON.parse(body); } catch { return reply(400, { disposition: 'invalid_validation' }); }
    const result = await benchmarkValidation.request(request);
    return reply(result.status, result);
  }
  if (event.resource === '/api/benchmark/validations/{validationId}' && event.httpMethod === 'GET') {
    const reply = (statusCode: number, data: object) => ({ statusCode, headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
    if (!benchmarkValidation) return reply(404, { disposition: 'benchmark_unavailable' });
    const refused = await benchmarkCaller(event, 'benchmark:validate');
    if (refused) return reply(refused.status, refused.body);
    const result = await benchmarkValidation.view(String(event.pathParameters?.validationId ?? ''));
    return reply(result.status, result);
  }
  const res = await handleWebhook({ body, headers: event.headers ?? {} });
  return { statusCode: res.status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(res.body) };
}
