import { GetMicrovmCommand, LambdaMicrovmsClient, ResourceNotFoundException, TerminateMicrovmCommand } from '@aws-sdk/client-lambda-microvms';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import type { Store } from '../store/store.js';
import { createNativeControl } from './control.js';
import { managedClaude } from './managed.js';
import { nativeRoute, type NativeRoute } from './route.js';
import type { NativeLaunch, NativeReadiness } from '../jobs/launch.js';
import { createNativeModeStore, createNativeStore } from './store.js';
import { classifyReadiness, needsVmState, sessionPhase } from './readiness.js';
import { createImagePolicies, createImageTeamRuns } from './image-policy.js';
import { STARTUP_MS } from './admission.js';
import { CODEX_IMAGE_UNSUPPORTED, managedWorkerId, parseManagedWorkerId, type NativeProvider } from './provider.js';

export { classifyReadiness, HEARTBEAT_FRESH_MS, WORKER_LOST_MS } from './readiness.js';

/** Resolves the legacy pinned route or the current managed session for an installation. */
export function nativeAws(store: Store, disabled?: () => Promise<boolean>) {
  const e = process.env;
  const pinned = nativeRoute(e.NATIVE_WORKER_ROUTE);
  const managed = managedClaude(e, disabled ? { disabled } : {});
  // Codex on a ChatGPT plan (#125) signs in on Claude's session, which holds both logins
  // (docs/shared-subscription-worker.md). Its own stack is kept only to end Codex-only sessions
  // started before (cleanup, their pinned work, their waits); it never starts one.
  const managedCodex = managedClaude(e, { ...(disabled ? { disabled } : {}), provider: 'codex' });
  const managedOf = (provider: NativeProvider) => provider === 'codex' ? managedCodex : managed;
  /** The managed stack of a managed worker id, or undefined (a pinned route, or none deployed). */
  const managedFor = (workerId: string | undefined) => {
    const parsed = parseManagedWorkerId(workerId);
    return parsed ? { ...parsed, managed: managedOf(parsed.provider) } : undefined;
  };
  const imagePolicy = createImagePolicies(e.TABLE_NAME ?? '', e.NATIVE_MANAGED_IMAGE_VERSION ?? '');
  const runsTeamRuns = createImageTeamRuns(e.TABLE_NAME ?? '');
  const mode = createNativeModeStore(e.TABLE_NAME ?? '');
  const workers = createNativeStore(e.TABLE_NAME ?? '');
  const secrets = new SecretsManagerClient({});
  const microvms = new LambdaMicrovmsClient({});
  const secret = async (route?: NativeRoute) => {
    if (!route) throw new Error('native worker route is disabled');
    const own = managedFor(route.workerId)?.managed;
    if (route.generation && own) return own.secret(route.installationId, route.generation);
    if (own) throw new Error('Managed worker has not started');
    const value = (await secrets.send(new GetSecretValueCommand({ SecretId: route.controlSecretArn }))).SecretString;
    if (!value || value.length < 32 || value.length > 256) throw new Error('invalid worker control credential');
    return value;
  };
  async function microvmState(id: string): Promise<string | null> {
    try { return (await microvms.send(new GetMicrovmCommand({ microvmIdentifier: id }))).state ?? 'UNKNOWN'; }
    catch (e) { if (e instanceof ResourceNotFoundException) return null; throw e; }
  }
  /** Whether any routing sends work to a worker: a shared one serves Claude's routing and Codex's. */
  const routingOn = async (route: NativeRoute) => await mode.enabled(route.installationId, route.workerId) ||
    (route.workerId === managedWorkerId(route.installationId) && await mode.enabled(route.installationId, managedWorkerId(route.installationId, 'codex')));
  const makeControl = (route?: NativeRoute) => createNativeControl({ store, workers, route, secret: () => secret(route), disabled: disabled ?? (() => managed?.disabled() ?? Promise.resolve(false)),
    imagePolicy: route?.generation ? () => imagePolicy(route.imageVersion) : undefined,
    enabled: async () => !!route && routingOn(route),
    settings: { region: e.AWS_REGION ?? '', bucket: e.TENANT_BUCKET ?? '', imageArn: '', executionRoleArn: '', ingressConnectorArn: '', egressConnectorArn: '', logGroup: '',
      brokerFunctionName: e.BROKER_FUNCTION_NAME ?? e.AWS_LAMBDA_FUNCTION_NAME ?? '', consoleOrigin: e.UPDRAFT_CONSOLE_ORIGIN || undefined, maximumDurationSeconds: Number(e.MAX_DURATION_SECONDS ?? 10800), watchdogReserveSeconds: Number(e.WATCHDOG_RESERVE_SECONDS ?? 600) },
    async terminateMicrovm(id) { await microvms.send(new TerminateMicrovmCommand({ microvmIdentifier: id })); },
    microvmState,
  });
  // Latest image selection and exact compatibility approval are independent.
  /** `login`: the login a shared session is judged for, and whose routing (MODE row) applies. */
  const forLaunch = (route: NativeRoute, latestImageVersion?: string, login?: NativeProvider) => {
    const readiness = () => readinessOf(route, latestImageVersion, login);
    const modeOf = login === 'codex' ? managedWorkerId(route.installationId, 'codex') : route.workerId;
    return {
      route, secret: () => secret(route), mode: () => mode.snapshot(route.installationId, modeOf),
      workerMode: () => mode.snapshot(route.installationId, route.workerId),
      async ready() { return (await readiness()) === 'ready'; },
      readiness,
      async activeJob() {
        const worker = await workers.get(route.installationId, route.workerId);
        return (worker?.active ?? worker?.settling)?.jobId;
      },
      async sessionsRemaining() { return (await managedFor(route.workerId)?.managed?.usageToday(route.installationId))?.launchesRemaining; },
      // The image this session's VM runs, which a rollout does not change; a reconnect starts on the latest.
      async teamRuns() {
        // An operator-pinned route (no managed image version) may be on another image altogether, where
        // the same version number names a different build: the managed image's records say nothing of it.
        if (latestImageVersion === undefined) return 'unsupported' as const;
        if (await runsTeamRuns(route.imageVersion)) return 'supported' as const;
        return latestImageVersion !== route.imageVersion && await runsTeamRuns(latestImageVersion) ? 'reconnect' as const : 'unsupported' as const;
      },
      ...(managedFor(route.workerId)?.managed ? {
        provider: login ?? managedFor(route.workerId)!.provider,
        async retirement() {
          const session = await managedFor(route.workerId)!.managed!.sessions.session(route.installationId);
          return session?.retiring ? session.retirementReason ?? 'reconnect' : undefined;
        },
      } : {}),
    };
  };
  async function readinessOf(route: NativeRoute, latestImageVersion?: string, login?: NativeProvider): Promise<NativeReadiness> {
    const worker = await workers.get(route.installationId, route.workerId);
    // A managed route is judged against the session record itself: route() leaves out the
    // generation of a session that has not bound a VM yet, which is starting, not lost.
    const own = managedFor(route.workerId)?.managed;
    const record = own ? await own.sessions.session(route.installationId) : undefined;
    // A live session that does not hold this login (a Claude-only one from before): the login is
    // not connected, and signing in starts the next session, which holds both.
    if (login && record && !record.retiring && !(record.logins ?? [managedFor(route.workerId)!.provider]).includes(login)) return 'not-connected';
    const session = own ? sessionPhase(record, route, STARTUP_MS) : undefined;
    const context = { session, ...(login ? { login } : {}) };
    const first = classifyReadiness(route, worker, Date.now(), latestImageVersion, { ...context, ...(latestImageVersion ? { imagePolicy: await imagePolicy(route.imageVersion) } : {}) });
    if (!needsVmState(first, route, session)) return first;
    // Only on these paths does dispatch ask AWS: it tells a suspended or ended environment from a
    // worker that is starting, briefly silent, or lost. An unreadable state leaves the first
    // answer: the job waits or asks for a reconnect, and is never sent to a silent worker.
    const vmState = await microvmState(route.microvmId).catch(() => undefined);
    return vmState === undefined ? first : classifyReadiness(route, worker, Date.now(), latestImageVersion, { ...context, vmState, ...(latestImageVersion ? { imagePolicy: await imagePolicy(route.imageVersion) } : {}) });
  }

  const control = makeControl(pinned);
  return {
    control: { ...control,
      async canServe(job: import('../store/store.js').Job) {
        const own = managedFor(job.native?.workerId);
        if (own) return own.managed
          ? makeControl(await own.managed.route(job.installationId)).canServe(job) : false;
        return control.canServe(job);
      },
      async reconcile(job: import('../store/store.js').Job) {
        const own = managedFor(job.native?.workerId)?.managed;
        return own ? makeControl(await own.route(job.installationId)).reconcile(job) : control.reconcile(job);
      },
      async handle(event: unknown) {
      // A managed worker's id names its installation and provider (`managed-<id>`, `managed-codex-<id>`).
      const own = managedFor((event as { workerId?: unknown } | null)?.workerId as string | undefined);
      if (!own?.managed) return control.handle(event);
      const route = await own.managed.route(own.installationId);
      if (!route.generation) return { ok: false };
      return makeControl(route).handle(event);
    } },
    launch: pinned ? forLaunch(pinned) : undefined,
    resolveNative: managed ? async (id: number) => forLaunch(await managed.route(id), managed.imageVersion, 'claude') : undefined,
    /**
     * Codex on the ChatGPT plan, as dispatch sees it: the installation's shared session (Claude's
     * route, `managed-<id>`), judged for the Codex login, with Codex's own routing.
     * On an image not verified to hold both logins, the route is still resolved with Codex's mode
     * and triggers, marked unavailable: a ChatGPT-plan trigger is refused as unavailable, never
     * moved to an API key, and no session is started for it.
     */
    resolveCodex: managed && managedCodex ? async (id: number): Promise<NativeLaunch> => {
      const launch = forLaunch(await managed.route(id), managed.imageVersion, 'codex');
      // The version the capability check judged (the deployed image), not a retained session's own.
      const checked = managed.imageVersion!;
      return (await managed.shared(checked)) ? launch : { ...launch, unavailable: CODEX_IMAGE_UNSUPPORTED, unavailableImage: checked };
    } : undefined,
    managed,
    managedCodex,
    managedOf,
  };
}
