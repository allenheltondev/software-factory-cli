import { imageDecision, type ImagePolicy } from './image-policy.js';
import type { Caller } from '../caller.js';
import { FlowError, type GitHubFlows } from '../flows/github.js';
import type { Store, Tenant } from '../store/store.js';
import { routeWorkerVersion } from './readiness.js';
import { legacyNativeTriggers, sameNativeTrigger, type NativeRoute, type NativeTrigger } from './route.js';
import type { ClaudeSessions } from './sessions.js';
import { loginState, type NativeHold, type NativeModeStore, type NativeStore, type Worker } from './store.js';
import { CODEX_UNAVAILABLE, providerKeys, type NativeProvider } from './provider.js';

/** Per-installation UI state. Claude's native credentials never enter the application. */
export function createNativeSettingsService(d: {
  github: Pick<GitHubFlows, 'member' | 'configContext'>;
  route?: NativeRoute;
  managed?: {
    route(id: number): Promise<NativeRoute>;
    start(id: number): Promise<void>;
    /** Latest image for new sessions; older approved images may remain connected. */
    imageVersion?: string;
    imagePolicy?(version: string): Promise<ImagePolicy>;
    stop?(microvmId: string): Promise<void>;
    vmState?(id: number, generation?: string): Promise<string | null>;
    lifecycle?(id: number, generation?: string): Promise<{ preparing: boolean; startupFailed: boolean; retiring: boolean; retired?: boolean; retirementReason?: string; expiresAt?: string; idleExpiresAt?: string; idleSeconds?: number }>;
    policy?: { maxSessionSeconds: number; idleSeconds: number; concurrentSessions: number; tenantDailySeconds: number; platformDailySeconds: number; tenantLaunchesPerDay: number; platformLaunchesPerDay: number };
    /** Worker environments (sessions, not jobs) started for the installation this UTC day. */
    launchesToday?(id: number): Promise<number>;
    /** The same, with the hours spent and how many more sessions may start this UTC day (admission.ts usageToday). */
    usageToday?(id: number): Promise<{ seconds: number; launchesRemaining: number }>;
    retire?(id: number, generation: string): Promise<boolean>;
    /** Whether the deployed image can run this provider (Codex: verified with Codex, #125). Absent: it can. */
    available?(): Promise<boolean>;
    sessions: Pick<ClaudeSessions, 'get'> & Partial<Pick<ClaudeSessions, 'pending' | 'session'>>;
    /** Whether the installation's live session holds this page's login (a Claude-only one from before does not). */
    holds?(id: number, login: NativeProvider): Promise<boolean>;
    grant(route: NativeRoute): (() => Promise<{ url: string; token: string; port: number; legacyPort?: true; expiresAt?: string }>) | undefined;
  };
  mode: NativeModeStore;
  workers: NativeStore;
  store?: Pick<Store, 'getConfigVersion'>;
  loginGrant?: () => Promise<{ url: string; token: string; port: number; expiresAt?: string }>;
  now?: () => number;
  /** Whose page this is: Claude (the default, as before) or Codex on a ChatGPT plan (#125). */
  provider?: NativeProvider;
  /**
   * The triggers the other provider's subscription has chosen, kept while its routing is off, and
   * whether it is on. A trigger is the list pick of one provider at most, so the console never
   * offers one already taken by the other (dispatch decides Claude first regardless, so a label
   * never starts two jobs), and turning a subscription back on never finds its picks taken.
   */
  otherTriggers?(installationId: number): Promise<NativeHold>;
  /** Claude's page only: whether Connect ChatGPT can be offered on this deployment (#125). */
  codexAvailable?(): Promise<boolean>;
  /**
   * The worker id whose MODE row holds this page's routing. Absent: the route's own worker. Codex
   * on the shared session (docs/shared-subscription-worker.md) keeps its routing where it was,
   * under `managed-codex-<id>`, while its login, session and worker are the shared `managed-<id>`.
   */
  modeWorkerId?(installationId: number): string;
}) {
  const now = d.now ?? Date.now;
  const provider = d.provider ?? 'claude';
  const keys = providerKeys(provider);
  const otherKey = providerKeys(provider === 'claude' ? 'codex' : 'claude').apiKey;
  const name = keys.name;
  const replacementState = (vm: string | null | undefined) =>
    vm === null || vm === 'TERMINATED' ? 'stopped' as const : vm === 'TERMINATING' ? 'stopping' as const : 'required' as const;
  const route = (id: number) => d.route?.installationId === id ? Promise.resolve(d.route) : d.managed?.route(id);
  const modeId = (r: NativeRoute) => r !== d.route && d.modeWorkerId ? d.modeWorkerId(r.installationId) : r.workerId;
  /** This page's login on the worker: on a shared worker each login has its own state. */
  const auth = (w: Worker) => loginState(w, provider);
  /**
   * Published triggers whose workflows need this provider's key; `shared`: some also need the other's.
   * Codex's page offers the rest too, `forTeamRuns`: a team run replaces the workflow's team, and so
   * may bring Codex to a trigger whose own workflow runs none (docs/team-runs.md). Its ordinary jobs are
   * unaffected: dispatch asks what the job itself needs. Claude's page has every Claude workflow for that.
   */
  async function availableTriggers(tenant?: Tenant): Promise<(NativeTrigger & { shared: boolean; forTeamRuns: boolean })[]> {
    if (!d.store || tenant?.activeConfigVersion === undefined) return [];
    const config = await d.store.getConfigVersion(tenant.installationId, tenant.activeConfigVersion, { consistent: true });
    return Object.entries(config?.dispatch?.repositories ?? {}).flatMap(([repository, rule]) => {
      if (rule.paused) return [];
      const mine = rule.triggers.filter((t) => (t.keys ?? rule.keys)?.includes(keys.apiKey));
      return [...new Set((provider === 'codex' ? rule.triggers : mine).map((t) => t.label))].map((label) => ({ repository, repositoryId: rule.id, label,
        forTeamRuns: !mine.some((t) => t.label === label),
        shared: mine.some((t) => t.label === label && !!(t.keys ?? rule.keys)?.includes(otherKey)) }));
    });
  }
  /**
   * Published triggers this provider may take: its workflows', less those the other provider's
   * subscription holds. A hold counts only where the other provider could take the trigger (its
   * workflow needs that provider's key too); the holds are read only while that routing is on.
   */
  /**
   * `offered`: what this provider's list of picks may choose: every available trigger, less those `reserved` (saved picks of the other subscription a workflow
   * there could run on, kept while its routing is off). `eligible`: all of them: Claude's page may
   * keep any on the API key, since a reserved label can also carry another actor's workflow only
   * Claude can take (route.ts, claudeTakes; Codex still takes its own). `held`: the reserved ones
   * that route to the other subscription today (its routing on). `teamRunsOnly`: see availableTriggers.
   */
  async function triggerChoices(tenant?: Tenant): Promise<{ offered: NativeTrigger[]; eligible: NativeTrigger[]; reserved: NativeTrigger[]; held: NativeTrigger[]; teamRunsOnly: NativeTrigger[] }> {
    const all = await availableTriggers(tenant);
    const strip = (list: typeof all) => list.map(({ shared: _shared, forTeamRuns: _forTeamRuns, ...t }) => t);
    const none: NativeHold = { triggers: [], enabled: false };
    // An unreadable hold reserves nothing, and its picks are checked again when it is turned on.
    const hold = d.otherTriggers && tenant ? await d.otherTriggers(tenant.installationId).catch(() => none) : none;
    const isReserved = (t: (typeof all)[number]) => t.shared && hold.triggers.some((other) => !other.teamRunsOnly && sameNativeTrigger(other, t));
    const reserved = strip(all.filter(isReserved));
    return { offered: strip(all.filter((t) => !isReserved(t))), eligible: strip(all), reserved, held: hold.enabled ? reserved : [], teamRunsOnly: strip(all.filter((t) => t.forTeamRuns)) };
  }

  /**
   * A different approved image is an optional update. Only explicit policy blocks dispatch.
   */
  async function upgradeOf(r: NativeRoute, workerVersion?: string) {
    const latest = d.managed?.imageVersion;
    if (r === d.route || !latest || r.microvmId === 'mvm-pending' || !d.managed?.vmState) return undefined;
    const policy = await d.managed.imagePolicy?.(r.imageVersion);
    const decision = policy ? imageDecision(policy, workerVersion) : 'approved';
    if (r.imageVersion === latest && decision === 'approved') return undefined;
    const state = await d.managed.vmState(r.installationId, r.generation);
    const status = state === null || state === 'TERMINATED' ? 'stopped' as const : state === 'TERMINATING' ? 'stopping' as const : 'required' as const;
    return { from: r.imageVersion, to: latest, state: status, optional: decision === 'approved',
      reason: decision === 'protocol-incompatible' ? 'Worker protocol is not supported by this deployment' : policy?.reason ?? 'A newer worker image is available' };
  }

  /** Whether the deployed image can run this provider; a failed read is "not yet", never a launch. */
  const providerReady = async () => !d.managed?.available || await d.managed.available().catch(() => false);
  async function view(caller: Caller, installationId: number) {
    const membership = await d.github.member(caller, installationId);
    const r = await route(installationId);
    const codexAvailable = d.codexAvailable ? { codexAvailable: await d.codexAvailable().catch(() => false) } : {};
    if (!r || r.installationId !== installationId) return { configured: false, enabled: false, worker: null, ...codexAvailable };
    // Codex on an image that cannot run it yet: nothing to connect, and nothing is started.
    if (provider === 'codex' && !(await providerReady())) {
      return { provider, available: false, configured: false, enabled: false, managed: true, worker: null,
        owner: membership?.summary?.role === 'owner' && membership?.tenant?.status === 'active' };
    }
    const [mode, worker, available] = await Promise.all([
      d.mode.snapshot(r.installationId, modeId(r)),
      d.workers.get(r.installationId, r.workerId),
      triggerChoices(membership?.tenant),
    ]);
    const stale = !worker || worker.microvmId !== r.microvmId || worker.imageVersion !== r.imageVersion || worker.fenced === true || now() - worker.heartbeatAt > 60_000;
    const managed = r !== d.route ? d.managed : undefined;
    const [imageUpdate, pending, session, queued, launchesToday, usage] = await Promise.all([
      upgradeOf(r, routeWorkerVersion(r, worker)), managed?.sessions.pending?.(installationId), managed?.sessions.session?.(installationId),
      worker ? d.workers.queued(r.installationId, r.workerId) : Promise.resolve([]),
      // Shown beside the limit it counts against; unread, it is left out.
      managed?.launchesToday?.(installationId).catch(() => undefined),
      managed?.usageToday?.(installationId).catch(() => undefined),
    ]);
    const upgrade = imageUpdate?.optional ? undefined : imageUpdate;
    const lifecycle = await managed?.lifecycle?.(installationId, r.generation);
    // A live session that does not hold this login (Claude-only, from before): the next one will.
    const holdsLogin = managed?.holds && session && !session.retiring ? await managed.holds(installationId, provider) : true;
    // An expired login is signed in again in place (review decision 3); only a lost or fenced
    // worker needs a new environment.
    const recovering = lifecycle?.startupFailed || lifecycle?.retiring || !upgrade && managed && worker?.microvmId === r.microvmId && (worker.fenced || stale);
    const awaitingWorker = !upgrade && !recovering && holdsLogin && managed && session && (!worker || worker.microvmId !== r.microvmId || auth(worker) === 'unavailable');
    const vm = recovering || awaitingWorker ? await managed?.vmState?.(installationId) : undefined;
    const preparing = lifecycle?.preparing ?? Boolean(awaitingWorker && (!session.microvmId || (vm !== null && vm !== 'TERMINATED' && vm !== 'TERMINATING')));
    const recovery = recovering ? { state: lifecycle?.startupFailed && !lifecycle.retiring ? 'required' as const : lifecycle?.retiring && vm !== null && vm !== 'TERMINATED' ? 'stopping' as const : replacementState(vm) } : undefined;
    return {
      ...(provider === 'codex' ? { provider, available: true } : {}),
      ...codexAvailable,
      preparing,
      ...(imageUpdate?.optional ? { updateAvailable: imageUpdate } : {}),
      startupFailed: lifecycle?.startupFailed ?? false,
      retired: lifecycle?.retired ?? false,
      ...(lifecycle?.retirementReason ? { retirementReason: lifecycle.retirementReason } : {}),
      ...(managed?.policy ? { connectionPolicy: { ...managed.policy, ...(lifecycle?.idleSeconds !== undefined ? { idleSeconds: lifecycle.idleSeconds } : {}), ...(launchesToday !== undefined ? { tenantLaunchesToday: launchesToday } : {}), ...(usage ? { tenantLaunchesRemaining: usage.launchesRemaining, tenantSecondsToday: usage.seconds } : {}) } } : {}),
      ...(lifecycle?.idleExpiresAt && !lifecycle.retired ? { idleExpiresAt: lifecycle.idleExpiresAt } : {}),
      ...(recovery ? { recovery } : {}),
      ...(lifecycle?.expiresAt && !lifecycle.retired ? { sessionExpiresAt: lifecycle.expiresAt } : !lifecycle?.retired && session?.microvmId === r.microvmId ? { sessionExpiresAt: new Date(session.requestedAt + 8 * 60 * 60_000).toISOString() } : {}),
      ...(upgrade ? { upgrade, upgradeBlocked: Boolean(worker?.active || worker?.settling) } : {}),
      ...(pending?.[0] ? { pendingRequest: pending[0].id } : {}),
      // The live session holds Claude only: this login needs the next session, which holds both.
      ...(!holdsLogin ? { sessionHoldsLogin: false, restartBlocked: Boolean(worker?.active || worker?.settling || queued.length > 0) } : {}),
      // Restarting and signing in are owner actions; members see the state, not the buttons.
      owner: membership?.summary?.role === 'owner' && membership?.tenant?.status === 'active',
      configured: true,
      enabled: mode.enabled,
      managed: Boolean(d.managed && r !== d.route),
      browserLogin: Boolean(r === d.route ? d.loginGrant : d.managed) && membership?.summary?.role === 'owner' && membership?.tenant?.status === 'active',
      triggers: mode.triggers?.map(({ teamRunsOnly: _teamRunsOnly, ...t }) => t) ?? legacyNativeTriggers(r),
      // Claude's page: every Claude workflow uses the subscription, less these (route.ts, claudeTakes).
      ...(provider === 'claude' ? { all: mode.all === true, excluded: mode.excluded ?? [] } : {}),
      // Claude's page lists every Claude trigger, marking those whose Codex workflows the ChatGPT
      // plan takes; its list of picks may still choose only the others (`update`).
      availableTriggers: provider === 'claude' ? available.eligible : available.offered,
      // `codexHeld`: Codex's workflows there run on the ChatGPT plan now; `codexSaved`: chosen on the
      // ChatGPT page, held for it even while its routing is off, so Claude's picks cannot take them.
      ...(provider === 'claude' ? { codexHeld: available.held, codexSaved: available.reserved } : {
        // As saved, for a pick; as it would be saved, for the rest.
        teamRunsOnly: available.offered.filter((t) => {
          const saved = mode.triggers?.find((pick) => sameNativeTrigger(pick, t));
          return saved ? saved.teamRunsOnly === true : available.teamRunsOnly.some((only) => sameNativeTrigger(only, t));
        }),
      }),
      repository: r.repository,
      labels: r.labels,
      worker: worker ? {
        status: stale ? 'offline' : !holdsLogin ? 'unavailable' : auth(worker),
        online: !stale,
        busy: !!(worker.active || worker.settling || queued.length > 0),
        // One job at a time: what it is on, and how many are queued behind it.
        ...((worker.active ?? worker.settling) ? { activeJobId: (worker.active ?? worker.settling)!.jobId } : {}),
        queuedJobs: queued.length,
        lastHeartbeatAt: new Date(worker.heartbeatAt).toISOString(),
        workerVersion: worker.workerVersion,
        generation: r.generation ?? r.microvmId,
      } : null,
    };
  }
  return {
    view,
    async login(caller: Caller, installationId: number) {
      const membership = await d.github.member(caller, installationId);
      if (membership.summary.role !== 'owner') throw new FlowError('not_authorized', 403, 'Only installation owners can sign in to the worker');
      const r = await route(installationId);
      const grant = r && (r === d.route ? d.loginGrant : d.managed?.grant(r));
      if (!r || !grant || r.installationId !== installationId || membership.tenant.status !== 'active') {
        throw new FlowError('invalid_settings', 409, 'Browser sign-in is unavailable for this installation');
      }
      const worker = await d.workers.get(installationId, r.workerId);
      const image = await d.managed?.imagePolicy?.(r.imageVersion);
      if (image && imageDecision(image, routeWorkerVersion(r, worker)) !== 'approved') throw new FlowError('invalid_settings', 409, `${name} image requires an update: ${image.reason}`);
      if (!worker || worker.microvmId !== r.microvmId || worker.imageVersion !== r.imageVersion || worker.fenced ||
          (provider === 'claude' && (worker.active || worker.settling)) || now() - worker.heartbeatAt > 60_000 || !['auth-required', 'expired'].includes(auth(worker))) {
        throw new FlowError('invalid_settings', 409, 'Wait for the worker to be online and ready for sign-in');
      }
      return { ...await grant(), generation: r.generation ?? r.microvmId };
    },
    async waiting(caller: Caller, installationId: number, requestId: string) {
      await d.github.member(caller, installationId);
      const item = await d.managed?.sessions.get(installationId, requestId);
      if (!item) throw new FlowError('not_found', 404, `This ${name} sign-in request was not found`);
      return {
        status: item.status === 'waiting' && item.expiresAt <= now() ? 'expired' : item.status,
        expiresAt: new Date(item.expiresAt).toISOString(), jobId: item.jobId, reason: item.reason,
      };
    },
    async start(caller: Caller, installationId: number, requestId?: string) {
      const { summary, tenant } = await d.github.member(caller, installationId);
      if (summary.role !== 'owner') throw new FlowError('not_authorized', 403, 'Only an installation owner can start a subscription session');
      const item = requestId ? await d.managed?.sessions.get(installationId, requestId) : undefined;
      const r = await route(installationId);
      if (!d.managed || !r || r.installationId !== installationId || r === d.route || tenant.status !== 'active' || (requestId !== undefined && (!item || item.status !== 'waiting' || item.expiresAt <= now()))) {
        throw new FlowError('invalid_settings', 409, `This installation does not have an active ${name} sign-in request or permission to connect`);
      }
      if (!(await providerReady())) throw new FlowError('invalid_settings', 409, CODEX_UNAVAILABLE);
      await d.managed.start(installationId);
      return view(caller, installationId);
    },
    /** Fences and stops exactly an idle outdated, expired, or lost managed session. */
    async restart(caller: Caller, installationId: number) {
      const { summary, tenant } = await d.github.member(caller, installationId);
      if (summary.role !== 'owner') throw new FlowError('not_authorized', 403, `Only an installation owner can restart the ${name} worker`);
      // First snapshot is the only retirement target, including pending/retiring sessions.
      const session = await d.managed?.sessions.session?.(installationId);
      const r = await route(installationId);
      if (!d.managed?.stop || !r || r.installationId !== installationId || r === d.route || tenant.status !== 'active') {
        throw new FlowError('invalid_settings', 409, `This installation has no ${name} worker to restart`);
      }
      // Capture the target once. Eligibility must never select a different generation later.
      if (d.managed.retire && d.managed.sessions.session && !session) {
        throw new FlowError('invalid_settings', 409, `The ${name} environment changed. Check its current status before reconnecting.`);
      }
      if (session && ((r.generation && r.generation !== session.generation) ||
          (r.microvmId !== 'mvm-pending' && r.microvmId !== session.microvmId))) {
        throw new FlowError('invalid_settings', 409, `The ${name} environment changed. Check its current status before reconnecting.`);
      }
      const previous = await d.workers.get(r.installationId, r.workerId);
      const upgrade = await upgradeOf(r, routeWorkerVersion(r, previous));
      const lifecycle = await d.managed.lifecycle?.(installationId, session?.generation);
      // Restarting to add this login: a live session that does not hold it (only when idle: retire refuses otherwise).
      const addsLogin = !!session && !session.retiring && !!d.managed.holds && !await d.managed.holds(installationId, provider);
      if (!addsLogin && !upgrade && !lifecycle?.startupFailed && !lifecycle?.retiring && (!previous || previous.microvmId !== r.microvmId || (!previous.fenced && auth(previous) !== 'expired' && now() - previous.heartbeatAt <= 60_000))) {
        throw new FlowError('invalid_settings', 409, `The ${name} worker is already up to date and healthy`);
      }
      if (d.managed.retire && session) {
        await d.managed.retire(installationId, session.generation);
        return view(caller, installationId);
      }
      const state = upgrade?.state ?? replacementState(await d.managed.vmState?.(installationId));
      if (state === 'required') {
        // Read the dispatch revision first: an enqueue after this read makes the fence fail.
        const mode = await d.mode.snapshot(r.installationId, r.workerId);
        const worker = await d.workers.get(r.installationId, r.workerId);
        if (!worker || worker.microvmId !== r.microvmId) {
          throw new FlowError('invalid_settings', 409, `The ${name} worker is still starting; try again in a minute`);
        }
        if (worker.active || worker.settling || (await d.workers.queued(r.installationId, r.workerId)).length > 0) {
          throw new FlowError('invalid_settings', 409, 'Wait for the current subscription job to finish before restarting the worker');
        }
        // Fence before stopping: once this commits, no poll can claim and no launch can queue work
        // for this VM. A fenced worker (an earlier restart whose stop failed) needs only the stop.
        if (!worker.fenced && !await d.mode.fenceForRestart(r.installationId, r.workerId, {
          revision: mode.revision, ...(mode.routingVersion !== undefined ? { routingVersion: mode.routingVersion } : {}),
          workerVersion: worker.version, microvmId: r.microvmId,
        })) {
          throw new FlowError('invalid_settings', 409, 'The worker or its queued jobs changed; refresh the status and try again');
        }
        await d.managed.stop(r.microvmId);
      }
      return view(caller, installationId);
    },
    /**
     * `selection`: only these triggers. `everyWorkflow` (Claude only): every Claude workflow, less
     * its `excluded`. Neither: the stored routing; a first Claude enable with nothing chosen yet is
     * every Claude workflow, so choosing the subscription is the whole setup.
     */
    async update(caller: Caller, installationId: number, enabled: boolean, selection?: NativeTrigger[], everyWorkflow?: { excluded: NativeTrigger[] }) {
      if (everyWorkflow && selection) throw new FlowError('invalid_settings', 409, 'Choose either every workflow or a list of triggers, not both');
      if (everyWorkflow && provider !== 'claude') throw new FlowError('invalid_settings', 409, `${name} subscription routing uses the triggers you choose`);
      const context = await d.github.configContext(caller, installationId);
      const r = await route(installationId);
      if (!r || r.installationId !== installationId) {
        throw new FlowError('invalid_settings', 409, `No ${name} subscription worker is provisioned for this installation`);
      }
      // Read the dispatch revision first: any enqueue after this invalidates the commit.
      const mode = await d.mode.snapshot(r.installationId, modeId(r));
      const unique = (list: NativeTrigger[]) => list.filter((item, index) => list.findIndex((trigger) => sameNativeTrigger(trigger, item)) === index);
      const firstChoice = provider === 'claude' && enabled && !selection && !everyWorkflow && !mode.all && mode.triggers === undefined && legacyNativeTriggers(r).length === 0;
      const all = everyWorkflow ? true : selection ? false : mode.all === true || firstChoice;
      let triggers = all ? undefined : selection ? unique(selection) : mode.triggers;
      const excluded = everyWorkflow ? unique(everyWorkflow.excluded) : mode.excluded ?? [];
      if (selection || everyWorkflow) {
        const choices = await triggerChoices(context.tenant);
        const reachable = new Set(context.repositories.map((repo) => repo.id));
        const within = (list: NativeTrigger[]) => (item: NativeTrigger) => reachable.has(item.repositoryId) && list.some((trigger) => sameNativeTrigger(trigger, item));
        const offered = within(choices.offered);
        // Any Claude trigger may be kept on the API key, a held one included (triggerChoices).
        const excludable = within(choices.eligible);
        if (selection?.some((item) => !offered(item))) {
          throw new FlowError('invalid_settings', 409, 'Choose triggers from reachable repositories in the active configuration');
        }
        // A pick saved for ordinary jobs stays one though its workflow runs no Codex now: pull requests
        // it started may still be open, and dispatch keeps those off an API key.
        if (selection && provider === 'codex') {
          triggers = triggers!.map(({ repositoryId, repository, label }) => {
            const t = { repositoryId, repository, label };
            const only = choices.teamRunsOnly.some((x) => sameNativeTrigger(x, t)) && !mode.triggers?.some((x) => !x.teamRunsOnly && sameNativeTrigger(x, t));
            return only ? { ...t, teamRunsOnly: true as const } : t;
          });
        }
        // An exclusion already saved may name a trigger since unpublished: it is kept, never refused.
        if (everyWorkflow?.excluded.some((item) => !excludable(item) && !(mode.excluded ?? []).some((kept) => sameNativeTrigger(kept, item)))) {
          throw new FlowError('invalid_settings', 409, 'Keep on the API key only triggers from reachable repositories in the active configuration');
        }
      }
      if (enabled && !all && (triggers ?? legacyNativeTriggers(r)).length === 0) {
        throw new FlowError('invalid_settings', 409, 'Choose at least one published workflow trigger for subscription jobs');
      }
      // Turning routing on with saved picks (no new list): the other subscription may have chosen
      // some of them since (an earlier deployment, or while this one was off). Both would claim the
      // label, and only Claude's would run, so say which and how to settle it rather than enable.
      if (enabled && !selection && !all && triggers?.length) {
        const { reserved } = await triggerChoices(context.tenant);
        const clash = triggers.filter((t) => !t.teamRunsOnly && reserved.some((other) => sameNativeTrigger(other, t)));
        if (clash.length) {
          const other = provider === 'claude' ? 'ChatGPT' : 'Claude';
          throw new FlowError('invalid_settings', 409, `${clash.map((t) => `${t.repository} · ${t.label}`).join(', ')} ${clash.length > 1 ? 'are' : 'is'} also chosen on the ${other} page. Clear ${clash.length > 1 ? 'them' : 'it'} there or here, then turn this subscription on.`);
        }
      }
      // The workers this routing sends work to: the change commits only if each is unchanged and
      // idle, with nothing queued for it. Claude's routing row sits beside its own worker. A shared
      // session's Codex routing sits beside a Codex-only worker from before (or none), but sends its
      // work to the shared worker (`r.workerId`), so that worker and its queue are fenced too: a
      // Codex job queued or running there must not outlive Codex being turned off. A job enqueued
      // between this check and the commit is refused at admission, where its logins are compared
      // (jobs/launch.ts); one put after the commit fails the routing version fence (store/dynamo.ts).
      const fenceIds = [...new Set([modeId(r), r.workerId])];
      const fenced = await Promise.all(fenceIds.map((id) => d.workers.get(r.installationId, id)));
      const worker = fenced[0];
      if (fenced.some((w) => w?.active || w?.settling)) {
        throw new FlowError('invalid_settings', 409, 'Wait for the current subscription job to finish before changing authentication mode');
      }
      if ((!enabled || selection !== undefined || everyWorkflow !== undefined) &&
          (await Promise.all(fenceIds.map((id) => d.workers.queued(r.installationId, id)))).some((q) => q.length > 0)) {
        throw new FlowError('invalid_settings', 409, 'Wait for queued subscription jobs to finish or expire before changing routing');
      }
      if (enabled && r === d.route && (!worker || worker.fenced || worker.auth !== 'connected' || now() - worker.heartbeatAt > 60_000)) {
        throw new FlowError('invalid_settings', 409, `Sign in directly to ${name} on the worker and ensure it is connected before enabling subscription jobs`);
      }
      const also = fenceIds.slice(1).map((workerId, i) => ({ workerId, workerVersion: fenced[i + 1]?.version ?? null }));
      if (!await d.mode.setEnabled(r.installationId, modeId(r), enabled, { revision: mode.revision, workerVersion: worker?.version ?? null, routingVersion: mode.routingVersion, ...(all ? { all: true, excluded } : triggers ? { triggers } : {}), ...(also.length ? { fence: also } : {}) })) {
        throw new FlowError('invalid_settings', 409, 'Worker or queued jobs changed; refresh the status and try again');
      }
      return view(caller, installationId);
    },
  };
}
export type NativeSettingsService = ReturnType<typeof createNativeSettingsService>;
