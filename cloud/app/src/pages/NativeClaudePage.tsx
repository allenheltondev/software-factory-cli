import { ClaudeNavigation } from '../components/ClaudeNavigation';
import { PackageRegistries, type PackageRegistriesApi } from '../components/PackageRegistries';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import {
  Alert,
  Button,
  Card,
  CardBody,
  CardHeader,
  CardTitle,
  ProgressIndicator,
  Skeleton,
  StatusBadge,
} from '@readysetcloud/ui';
import {
  api as defaultApi,
  ApiError,
  type ApiClient,
  type ClaudeWaitingRequest,
  type NativeClaudeTrigger,
  type NativeClaudeView,
  type NativeRouting,
} from '../api/client';
import { claudeLoginFrame } from './claudeLoginFrame';
import { codexLoginFrame } from './codexLoginFrame';
type Api = Pick<
  ApiClient,
  | 'nativeClaude'
  | 'setNativeClaudeMode'
  | 'nativeClaudeLogin'
  | 'nativeClaudeWaiting'
  | 'nativeClaudeStart'
  | 'nativeClaudeRestart'
>;
type CodexApi = Pick<
  ApiClient,
  'nativeCodex' | 'setNativeCodexMode' | 'nativeCodexLogin' | 'nativeCodexWaiting' | 'nativeCodexStart' | 'nativeCodexRestart'
>;
/** The calls one subscription page makes, whichever provider it is for. */
interface SubscriptionApi {
  view: ApiClient['nativeClaude'];
  setMode: ApiClient['setNativeClaudeMode'];
  login: ApiClient['nativeClaudeLogin'];
  waiting: ApiClient['nativeClaudeWaiting'];
  start: ApiClient['nativeClaudeStart'];
  restart: ApiClient['nativeClaudeRestart'];
}
/** What a subscription page says and which sign-in frame it shows. */
interface Provider {
  id: 'claude' | 'codex';
  title: string;
  connectTitle: string;
  signIn: string;
  reconnect: string;
  frameTitle: string;
  frameKind: string;
  frame: typeof claudeLoginFrame;
  entryState: 'connectClaude' | 'connectCodex';
  waitingLoadError: string;
  generationChanged: string;
  offline: string;
  retired: string;
  startupFailed: string;
  apiKey: string;
  apiKeyText: string;
  subscription: string;
  subscriptionText: string;
  /** Claude's page: the text for every Claude workflow on the subscription (the default). */
  subscriptionAllText?: string;
  confirm: string;
  confirmAll?: string;
  subtitle: string;
  publish: string;
  unavailable: string;
}
const CLAUDE: Provider = {
  id: 'claude',
  title: 'Claude account',
  connectTitle: 'Connect Claude account',
  signIn: 'Sign in to Claude',
  reconnect: 'Reconnect Claude',
  frameTitle: 'Private Claude sign-in',
  frameKind: 'updraft-claude-login',
  frame: claudeLoginFrame,
  entryState: 'connectClaude',
  waitingLoadError: 'Could not load the waiting job. You can still connect your Claude account.',
  generationChanged: 'Your Claude environment changed during sign-in. Reconnect Claude to continue.',
  offline: 'The worker is offline or Claude is not signed in. An operator can sign in through the existing AWS shell route.',
  retired: 'This connection has ended. Reconnect Claude when you are ready; opening this page does not start another environment.',
  startupFailed: 'Your Claude environment did not become ready. Reconnect Claude to replace it safely.',
  apiKey: 'Anthropic API key',
  apiKeyText: 'Keep using the API key saved under Agent keys. Existing Cloud jobs work as before.',
  subscription: 'Claude Code subscription',
  subscriptionText:
    'Run the official Claude CLI signed into your subscription on a dedicated worker. Only the workflow triggers you pick below use it. Other workflows keep their existing execution mode.',
  subscriptionAllText:
    'Run the official Claude CLI signed into your subscription on a dedicated worker. Every workflow that runs Claude uses it, including ones you publish later, unless you keep it on the API key below.',
  confirm: 'Use your Claude subscription for the selected workflows? Other workflows keep their existing billing.',
  confirmAll: 'Use your Claude subscription for every Claude workflow? Workflows you keep on the API key below keep their existing billing.',
  subtitle: 'Connect your subscription once, and every Claude workflow uses it.',
  publish: 'Publish a workflow that uses Claude in',
  unavailable:
    'Claude subscription is unavailable in this deployment. An Updraft operator needs to enable the worker image before you can select triggers.',
};
/** Codex on a ChatGPT plan (#125): the official Codex CLI signs in with its own device code. */
const CODEX: Provider = {
  id: 'codex',
  title: 'ChatGPT account',
  connectTitle: 'Connect ChatGPT',
  signIn: 'Sign in with ChatGPT',
  reconnect: 'Reconnect ChatGPT',
  frameTitle: 'Private ChatGPT sign-in',
  frameKind: 'updraft-codex-login',
  frame: codexLoginFrame,
  entryState: 'connectCodex',
  waitingLoadError: 'Could not load the waiting job. You can still connect your ChatGPT account.',
  generationChanged: 'Your Codex environment changed during sign-in. Reconnect ChatGPT to continue.',
  offline: 'The worker is offline or Codex is not signed in with ChatGPT.',
  retired: 'This connection has ended. Reconnect ChatGPT when you are ready; opening this page does not start another environment.',
  startupFailed: 'Your Codex environment did not become ready. Reconnect ChatGPT to replace it safely.',
  apiKey: 'OpenAI API key',
  apiKeyText: 'Keep using the Codex API key saved under Agent keys. Existing Cloud jobs work as before.',
  subscription: 'ChatGPT plan',
  subscriptionText:
    'Run the official Codex CLI signed in with your ChatGPT account on a dedicated worker. Updraft never sees your ChatGPT sign-in. Choose published workflow triggers below. Other workflows keep their existing execution mode.',
  confirm: 'Use your ChatGPT plan for Codex in the selected workflows? Other workflows keep their existing billing.',
  subtitle: 'Connect your subscription, then choose which workflows use it.',
  publish: 'Publish a workflow in',
  unavailable:
    'Codex with ChatGPT is unavailable in this deployment. An Updraft operator needs to enable the subscription worker image before you can select triggers.',
};
const triggerKey = (t: NativeClaudeTrigger) =>
  JSON.stringify([t.repositoryId, t.repository.toLowerCase(), t.label.toLowerCase()]);
export function NativeClaudePage({ api = defaultApi }: { api?: Api }) {
  const { id } = useParams();
  const calls = useMemo(() => claudeCalls(api), [api]);
  return <SubscriptionConnectionPage key={id} api={calls} source={api} provider={CLAUDE} />;
}
function claudeCalls(api: Api): SubscriptionApi {
  return {
    view: (...a) => api.nativeClaude(...a),
    setMode: (...a) => api.setNativeClaudeMode(...a),
    login: (...a) => api.nativeClaudeLogin(...a),
    waiting: (...a) => api.nativeClaudeWaiting(...a),
    start: (...a) => api.nativeClaudeStart(...a),
    restart: (...a) => api.nativeClaudeRestart(...a),
  };
}
function codexCalls(api: CodexApi): SubscriptionApi {
  return {
    view: (...a) => api.nativeCodex(...a),
    // Codex's routing is always a list of triggers.
    setMode: (installationId, enabled, routing) => api.setNativeCodexMode(installationId, enabled, Array.isArray(routing) ? routing : undefined),
    login: (...a) => api.nativeCodexLogin(...a),
    waiting: (...a) => api.nativeCodexWaiting(...a),
    start: (...a) => api.nativeCodexStart(...a),
    restart: (...a) => api.nativeCodexRestart(...a),
  };
}

/** Connect ChatGPT (#125): the Codex CLI on the owner's ChatGPT plan, beside Claude's page. */
export function NativeCodexPage({ api = defaultApi }: { api?: CodexApi }) {
  const { id } = useParams();
  const calls = useMemo(() => codexCalls(api), [api]);
  return <SubscriptionConnectionPage key={id} api={calls} source={api} provider={CODEX} />;
}

/**
 * One Subscriptions page (#123): the installation's shared session holds the Claude login and
 * the ChatGPT login (docs/shared-subscription-worker.md), each signed in and routed on its own.
 * While one is signing in, the other is hidden so the sign-in has the page to itself.
 */
export function SubscriptionsPage({ api = defaultApi }: { api?: Api & CodexApi }) {
  const { id } = useParams();
  const installationId = Number(id);
  const claude = useMemo(() => claudeCalls(api), [api]);
  const codex = useMemo(() => codexCalls(api), [api]);
  const [active, setActive] = useState<Provider['id']>();
  const [missing, setMissing] = useState<Record<Provider['id'], boolean>>({ claude: false, codex: false });
  const [params] = useSearchParams();
  const candidate = api as Partial<PackageRegistriesApi>;
  const registriesApi = candidate.packageRegistries && candidate.setPackageRegistries ? (candidate as PackageRegistriesApi) : undefined;
  const section = useMemo(() => (provider: Provider['id']): Section => ({
    onFlow: (on) => setActive((current) => (on ? provider : current === provider ? undefined : current)),
    onRequestMissing: (gone) => setMissing((m) => (m[provider] === gone ? m : { ...m, [provider]: gone })),
  }), []);
  const sections = useMemo(() => ({ claude: section('claude'), codex: section('codex') }), [section]);
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
      {!active && <ClaudeNavigation />}
      {!active && (
        <Link className="auth-link" to={`/installations/${id}/keys`}>
          ← Agent keys
        </Link>
      )}
      {!active && (
        <header>
          <h1 className="text-2xl font-semibold">Subscriptions</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            Run Claude and Codex on your own Claude and ChatGPT plans instead of API keys. One environment holds both
            sign-ins; each is connected and routed on its own, so a job can implement on one and review on the other.
          </p>
        </header>
      )}
      {params.get('request') && missing.claude && missing.codex && (
        <Alert variant="error">Could not load the waiting job. You can still connect your accounts.</Alert>
      )}
      <div hidden={active !== undefined && active !== 'claude'}>
        <SubscriptionConnectionPage key={`claude-${id}`} api={claude} source={api} provider={CLAUDE} section={sections.claude} />
      </div>
      <div hidden={active !== undefined && active !== 'codex'}>
        <SubscriptionConnectionPage key={`codex-${id}`} api={codex} source={api} provider={CODEX} section={sections.codex} />
      </div>
      {!active && registriesApi && Number.isSafeInteger(installationId) && installationId > 0 && (
        <PackageRegistries api={registriesApi} installationId={installationId} />
      )}
    </div>
  );
}

/** A provider drawn inside the Subscriptions page rather than as a page of its own. */
interface Section {
  onFlow(active: boolean): void;
  /** The `?request=` job is not this provider's (the page says so once, if neither has it). */
  onRequestMissing(missing: boolean): void;
}

function SubscriptionConnectionPage({ api, source, provider: t, section }: { api: SubscriptionApi; source: object; provider: Provider; section?: Section }) {
  const { id } = useParams();
  // Inside the Subscriptions page, a deployment without this provider's endpoints shows nothing for it.
  const [absent, setAbsent] = useState(false);
  // Shown when the client can load the list (the real one always can).
  const candidate = source as Partial<PackageRegistriesApi>;
  const registriesApi = candidate.packageRegistries && candidate.setPackageRegistries ? (candidate as PackageRegistriesApi) : undefined;
  const location = useLocation();
  const navigate = useNavigate();
  const connectRequested = (location.state as Record<string, unknown> | null)?.[t.entryState] === true;
  const [params] = useSearchParams();
  const requestId = params.get('request');
  const installationId = Number(id);
  const [view, setView] = useState<NativeClaudeView>();
  const [error, setError] = useState<string>();
  const [pollError, setPollError] = useState<string>();
  const [request, setRequest] = useState<ClaudeWaitingRequest>();
  const [phase, setPhase] = useState<'idle' | 'preparing' | 'signin' | 'verifying'>('idle');
  const [loginPage, setLoginPage] = useState<string>();
  const [frameHeight, setFrameHeight] = useState(416);
  const revision = useRef(0);
  const [busy, setBusy] = useState(false);
  // Unsaved routing: every Claude workflow less `list` (`all`), or only `list`.
  const [draft, setDraft] = useState<{ all: boolean; list: NativeClaudeTrigger[] } | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const restoreFocus = useRef(false);
  const flow = useRef(false);
  const mutationPending = useRef(false);
  const canceled = useRef(false);
  const recoveryRequested = useRef(false);
  const [generationChanged, setGenerationChanged] = useState(false);
  const grantRequested = useRef(false);
  const generation = useRef<string | undefined>(undefined);
  useEffect(() => {
    section?.onFlow(phase !== 'idle');
  }, [section, phase]);
  useEffect(() => {
    if (phase === 'idle' && restoreFocus.current) {
      restoreFocus.current = false;
      title.current?.focus();
    } else if (phase !== 'idle') {
      restoreFocus.current = true;
    }
  }, [phase]);
  useEffect(() => {
    let live = true;
    const controller = new AbortController();
    let checking = false;
    let terminal = false;
    let requestMissing = false;
    let restored = false;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      if (!live || checking || terminal) return;
      checking = true;
      const version = revision.current;
      try {
        const next = await api.view(installationId, controller.signal);
        if (!live || version !== revision.current) return;
        setView(next);
        if (!restored) {
          restored = true;
          if (
            next.owner &&
            !canceled.current &&
            ((next.managed && connectRequested) ||
              (!next.retired && (next.preparing || (next.upgrade ?? next.updateAvailable ?? next.recovery)?.state === 'stopping')))
          ) {
            flow.current = true;
            recoveryRequested.current = Boolean(connectRequested && (next.startupFailed || next.retired));
            setPhase('preparing');
            try {
              const replacement = next.upgrade ?? next.updateAvailable ?? next.recovery;
              if (connectRequested && replacement?.state === 'required') await api.restart(installationId);
              else if (next.preparing || (connectRequested && replacement?.state !== 'stopping'))
                await api.start(installationId);
            } catch (err) {
              flow.current = false;
              setPhase('idle');
              setError(err instanceof Error ? err.message : 'Could not connect. Try again.');
            }
            if (!live || version !== revision.current) return;
          }
        }

        // Consume entry intent before opening a grant: replacing router state cancels this effect.
        if (connectRequested) {
          void navigate({ pathname: location.pathname, search: location.search }, { replace: true, state: null });
          return;
        }
        if (requestId && !requestMissing) {
          try {
            const waiting = await api.waiting(installationId, requestId, controller.signal);
            if (!live || version !== revision.current) return;
            setRequest(waiting);
          } catch (err) {
            if (err instanceof ApiError && [401, 403].includes(err.status)) throw err;
            requestMissing = err instanceof ApiError && err.status === 404;
            if (live && section && requestMissing) section.onRequestMissing(true);
            else if (live) setError(t.waitingLoadError);
          }
        }
        if (!next.startupFailed && !next.retired) recoveryRequested.current = false;
        if (flow.current && (next.startupFailed || next.retired) && !recoveryRequested.current) {
          flow.current = false;
          grantRequested.current = false;
          setLoginPage(undefined);
          setPhase('idle');
        } else if (
          flow.current &&
          !mutationPending.current &&
          generation.current &&
          next.worker?.generation &&
          next.worker.generation !== generation.current
        ) {
          flow.current = false;
          grantRequested.current = false;
          setLoginPage(undefined);
          setPhase('idle');
          setGenerationChanged(true);
          setError(t.generationChanged);
        } else if (flow.current && !mutationPending.current && (next.upgrade ?? next.updateAvailable ?? next.recovery)?.state === 'stopped') {
          await api.start(installationId);
        } else if (flow.current && !mutationPending.current && !next.upgrade && !next.recovery && next.worker?.online) {
          if (
            next.worker.status === 'connected' &&
            (!generation.current || generation.current === next.worker.generation)
          ) {
            flow.current = false;
            setPhase('idle');
            setLoginPage(undefined);
          } else if (['auth-required', 'expired'].includes(next.worker.status) && !grantRequested.current) {
            grantRequested.current = true;
            generation.current = next.worker.generation;
            const grant = await api.login(installationId, controller.signal).catch((err) => {
              if (live && version === revision.current) grantRequested.current = false;
              throw err;
            });
            if (!live || !flow.current || version !== revision.current) {
              if (!live && version === revision.current) grantRequested.current = false;
              return;
            }
            generation.current = grant.generation ?? generation.current;
            setLoginPage(
              t.frame(
                grant,
                document.documentElement.dataset.theme === 'dark'
                  ? 'dark'
                  : document.documentElement.dataset.theme === 'light'
                    ? 'light'
                    : undefined,
              ),
            );
            setPhase('signin');
          }
        }
        failures = 0;
        setPollError(undefined);
      } catch (err) {
        if (live) {
          terminal = err instanceof ApiError && [401, 403, 404].includes(err.status);
          if (terminal && section && err instanceof ApiError && err.status === 404 && t.id === 'codex') {
            setAbsent(true);
            return;
          }
          if (terminal) {
            flow.current = false;
            setPhase('idle');
            setLoginPage(undefined);
          }
          failures++;
          setPollError(
            (err instanceof Error ? err.message + ' ' : '') +
              (terminal ? 'Check your installation access.' : 'Retrying automatically.'),
          );
        }
      } finally {
        checking = false;
        if (live && !terminal)
          timer = setTimeout(() => void check(), Math.min(30000, 2500 * 2 ** Math.min(failures, 4)));
      }
    }
    const wake = () => {
      clearTimeout(timer);
      void check();
    };
    if (Number.isSafeInteger(installationId) && installationId > 0) void check();
    window.addEventListener('focus', wake);
    document.addEventListener('visibilitychange', wake);
    return () => {
      live = false;
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener('focus', wake);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [api, t, section, installationId, requestId, connectRequested, navigate, location.pathname, location.search]);
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (
        event.source !== frame.current?.contentWindow ||
        event.origin !== 'null' ||
        event.data?.kind !== t.frameKind
      )
        return;
      if (
        event.data.result === 'resize' &&
        Number.isSafeInteger(event.data.height) &&
        event.data.height >= 100 &&
        event.data.height <= 1200
      ) {
        setFrameHeight(event.data.height);
        return;
      }
      if (event.data.result === 'connected') setPhase('verifying');
      else if (['expired', 'failed'].includes(event.data.result)) {
        grantRequested.current = false;
        flow.current = false;
        setPhase('idle');
        setLoginPage(undefined);
        setError('Sign-in expired or was interrupted. Connect again to retry.');
      }
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [t.frameKind]);
  async function connect() {
    const version = ++revision.current;
    mutationPending.current = true;
    canceled.current = false;
    recoveryRequested.current = Boolean(view?.startupFailed || view?.retired);
    setGenerationChanged(false);
    setError(undefined);
    setPhase('preparing');
    setLoginPage(undefined);
    flow.current = true;
    grantRequested.current = false;
    generation.current = undefined;
    try {
      const replacement = view?.upgrade ?? view?.updateAvailable ?? view?.recovery;
      if (replacement?.state === 'stopping') return;
      const updated =
        replacement?.state === 'required' || view?.sessionHoldsLogin === false
          ? await api.restart(installationId)
          : await api.start(installationId);
      if (version === revision.current) setView(updated);
    } catch (err) {
      if (version === revision.current) {
        flow.current = false;
        setPhase('idle');
        setError(err instanceof Error ? err.message : 'Could not connect. Try again.');
      }
    } finally {
      if (version === revision.current) mutationPending.current = false;
    }
  }
  async function choose(enabled: boolean, routing?: NativeRouting) {
    revision.current++;
    setBusy(true);
    setError(undefined);
    try {
      setView(await api.setMode(installationId, enabled, routing));
      setDraft(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save routing.');
    } finally {
      setBusy(false);
    }
  }
  const ready =
    !generationChanged &&
    !view?.upgrade &&
    !view?.recovery &&
    (!view?.updateAvailable || view.updateAvailable.state === 'required') &&
    view?.worker?.online === true &&
    view.worker.status === 'connected' &&
    phase === 'idle';
  const upgradeBusy = view?.upgrade
    ? (view.upgradeBlocked ?? Boolean(view.worker?.busy))
    : view?.sessionHoldsLogin === false
      ? Boolean(view.restartBlocked ?? view.worker?.busy)
      : Boolean(view?.worker?.busy);
  const other = t.id === 'claude' ? 'ChatGPT' : 'Claude';
  if (absent) return null;
  // Claude's page defaults to every Claude workflow: a saved list (an earlier choice) is kept as it is.
  const everyWorkflow = t.id === 'claude' && (view?.all === true || (view?.triggers ?? []).length === 0);
  const routing = draft ?? (everyWorkflow ? { all: true, list: view?.excluded ?? [] } : { all: false, list: view?.triggers ?? [] });
  const selection = routing.list;
  const routingToSave = (): NativeRouting => (routing.all ? { all: true, excluded: routing.list } : routing.list);
  const available = new Map((view?.availableTriggers ?? []).map((t) => [triggerKey(t), t]));
  const codexHeld = new Set((view?.codexHeld ?? []).map(triggerKey));
  const codexSaved = new Set((view?.codexSaved ?? view?.codexHeld ?? []).map(triggerKey));
  const teamRunsOnly = new Set((view?.teamRunsOnly ?? []).map(triggerKey));
  // Saved entries no longer published stay listed, so they can be cleared.
  const options = new Map([...((routing.all ? view?.excluded : view?.triggers) ?? []).map((t) => [triggerKey(t), t] as const), ...available]);
  return (
    <div className={section ? 'flex flex-col gap-6' : 'mx-auto flex w-full max-w-3xl flex-col gap-6'}>
      {phase === 'idle' && !section && t.id === 'claude' && <ClaudeNavigation />}
      {phase === 'idle' && !section && (
        <Link className="auth-link" to={`/installations/${id}/keys`}>
          ← Agent keys
        </Link>
      )}
      {phase === 'idle' && !section && (
        <header>
          <h1 ref={title} tabIndex={-1} className="text-2xl font-semibold">
            {t.title}
          </h1>
          <p className="mt-2 text-sm text-muted-foreground">
            {t.subtitle}
          </p>
        </header>
      )}
      {phase === 'idle' && section && (
        <header className="border-t border-border pt-6 first:border-t-0 first:pt-0">
          <h2 ref={title} tabIndex={-1} className="text-xl font-semibold">
            {t.title}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">{t.subtitle}</p>
        </header>
      )}
      {error && <Alert variant="error">{error}</Alert>}
      {pollError && <Alert variant="error">{pollError}</Alert>}
      {!Number.isSafeInteger(installationId) || installationId <= 0 ? (
        <Alert variant="error">There is no installation at this address.</Alert>
      ) : !view && !pollError ? (
        <Skeleton className="h-40" />
      ) : null}
      {view && t.id === 'codex' && view.available === false && (
        <Alert variant="info">
          Connect ChatGPT is not available on this deployment&apos;s worker image yet. An Updraft operator needs to publish a
          subscription worker image verified with Codex.
        </Alert>
      )}
      {view && !(t.id === 'codex' && view.available === false) && (
        <>
          <Card>
            <CardHeader>
              <CardTitle>{phase === 'idle' ? 'Connection' : t.connectTitle}</CardTitle>
            </CardHeader>
            <CardBody className="flex flex-col gap-4">
              {phase === 'idle' && (
                <>
                  <StatusBadge tone={ready ? 'success' : 'warning'}>
                    {view.retired ? 'Session ended' : view.upgrade ? 'Update required' : ready ? 'Connected' : 'Connection required'}
                  </StatusBadge>
                  <p className="text-sm text-muted-foreground">
                    Your dedicated connection lasts up to {(view.connectionPolicy?.maxSessionSeconds ?? 28800) / 3600}{' '}
                    hours, including normal breaks. An environment with no work may close after{' '}
                    {(view.connectionPolicy?.idleSeconds ?? 28800) >= 3600
                      ? `${(view.connectionPolicy?.idleSeconds ?? 28800) / 3600} hours`
                      : `${(view.connectionPolicy?.idleSeconds ?? 28800) / 60} minutes`}{' '}
                    idle. Your API key stays saved. Choose the subscription under Execution mode below.
                  </p>
                  {view.connectionPolicy && (
                    <p className="text-sm text-muted-foreground">
                      Up to {view.connectionPolicy.tenantLaunchesPerDay} new environments per UTC day, within a{' '}
                      {view.connectionPolicy.tenantDailySeconds / 3600}-hour runtime budget. Unused runtime is released
                      only after the environment has stopped. One environment runs many jobs, one at a time.
                      {view.connectionPolicy.tenantLaunchesRemaining !== undefined && ` ${view.connectionPolicy.tenantLaunchesRemaining} more can start today.`}
                    </p>
                  )}
                  {view.sessionExpiresAt && !view.retired && (
                    <p className="text-sm text-muted-foreground">
                      Current connection expires{' '}
                      {new Date(view.sessionExpiresAt).toLocaleString(undefined, { timeZoneName: 'short' })}.
                    </p>
                  )}
                  {ready && (
                    <p>
                      {view.enabled
                        ? 'Subscription routing is enabled.'
                        : 'Your account is connected but no workflows use it yet.'}
                    </p>
                  )}
                  {!view.owner && <p>An installation owner can connect this account.</p>}
                  {view.owner && !view.managed && view.browserLogin && !ready && phase === 'idle' && (
                    <Button
                      onClick={() => {
                        flow.current = true;
                        grantRequested.current = false;
                        setPhase('preparing');
                      }}
                    >
                      {t.signIn}
                    </Button>
                  )}
                  {view.configured && !view.browserLogin && !ready && (
                    <p>{t.offline}</p>
                  )}
                  {view.owner && view.managed && !ready && phase === 'idle' && (
                    <div>
                      <Button disabled={upgradeBusy} onClick={() => void connect()}>
                        {view.upgrade
                          ? 'Update and reconnect'
                          : view.worker || view.startupFailed || view.retired
                            ? t.reconnect
                            : t.connectTitle}
                      </Button>
                    </div>
                  )}
                  {phase === 'idle' && view.updateAvailable && (
                    <div>
                      <p>Update available: image {view.updateAvailable.from} → {view.updateAvailable.to}.
                        Your current connection can continue until it expires. Updating requires signing in again.</p>
                      {view.owner && <Button disabled={Boolean(view.worker?.busy)} onClick={() => void connect()}>
                        Update and reconnect
                      </Button>}
                    </div>
                  )}
                  {view.upgrade?.reason && <p role="status">Update required: {view.upgrade.reason}</p>}
                  {view.retired && (
                    <p role="status">{t.retired}</p>
                  )}
                  {view.startupFailed && (
                    <Alert variant="error">{t.startupFailed}</Alert>
                  )}
                  {view.sessionHoldsLogin === false && !view.retired && (
                    <p role="status">
                      Your current environment was started before it could hold both sign-ins, so it has only your{' '}
                      {other} login. {t.reconnect} restarts it: the next environment holds both, and you sign in to{' '}
                      {other} again too.
                    </p>
                  )}
                  {upgradeBusy && !ready && (
                    <p role="status">Wait for the current job to finish before reconnecting.</p>
                  )}
                </>
              )}
              {phase !== 'idle' && (
                <section
                  tabIndex={-1}
                  ref={(node) => {
                    if (node && !node.contains(document.activeElement)) node.focus();
                  }}
                  aria-label={t.connectTitle}
                  className="flex flex-col gap-4"
                >
                  <ProgressIndicator
                    aria-label="Connection progress"
                    steps={['Preparing your environment', t.signIn, 'Verifying connection', 'Connected'].map(
                      (label, i) => ({
                        id: String(i),
                        label,
                        status:
                          i < ['preparing', 'signin', 'verifying'].indexOf(phase)
                            ? 'completed'
                            : i === ['preparing', 'signin', 'verifying'].indexOf(phase)
                              ? 'in-progress'
                              : 'pending',
                      }),
                    )}
                  />
                  <p role="status">
                    {phase === 'preparing'
                      ? 'Preparing your environment…'
                      : phase === 'verifying'
                        ? 'Verifying your connection with your environment…'
                        : 'Continue below to sign in.'}
                  </p>
                  {loginPage && (
                    <iframe
                      ref={frame}
                      title={t.frameTitle}
                      style={{ height: frameHeight }}
                      className="w-full rounded-lg border border-border"
                      sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
                      srcDoc={loginPage}
                    />
                  )}
                  <div>
                    <Button
                      variant="ghost"
                      onClick={() => {
                        revision.current++;
                        canceled.current = true;
                        mutationPending.current = false;
                        flow.current = false;
                        setLoginPage(undefined);
                        setPhase('idle');
                      }}
                    >
                      Cancel sign-in
                    </Button>
                  </div>
                </section>
              )}
              {request && (
                <p>
                  {request.status === 'waiting'
                    ? 'Your GitHub job will resume automatically when eligible.'
                    : request.reason}
                </p>
              )}
              {request?.status === 'started' && request.jobId && (
                <Link className="auth-link" to={`/installations/${installationId}/jobs/${request.jobId}`}>
                  View resumed job
                </Link>
              )}
            </CardBody>
          </Card>
          {phase === 'idle' && (
            <>
              <Card>
                <CardHeader>
                  <CardTitle>Execution mode</CardTitle>
                </CardHeader>
                <CardBody>
                  <div className="flex flex-col gap-4">
                    <section className="rounded-lg border border-border p-4">
                      <div className="flex flex-wrap items-center gap-2">
                        <strong>{t.apiKey}</strong>
                        {!view.enabled && <StatusBadge tone="success">Selected</StatusBadge>}
                      </div>
                      <p className="my-2 text-sm text-muted-foreground">{t.apiKeyText}</p>
                      <Button
                        type="button"
                        variant="secondary"
                        disabled={!view.owner || busy || !view.enabled || Boolean(view.worker?.busy)}
                        onClick={() => void choose(false)}
                      >
                        Use API key
                      </Button>
                    </section>
                    <section className="rounded-lg border border-border p-4">
                      <div className="flex flex-wrap items-center gap-2">
                        <strong>{t.subscription}</strong>
                        {view.enabled && <StatusBadge tone="success">Selected</StatusBadge>}
                      </div>
                      <p className="my-2 text-sm text-muted-foreground">
                        {routing.all && t.subscriptionAllText ? t.subscriptionAllText : t.subscriptionText}
                      </p>
                      <Button
                        type="button"
                        disabled={
                          !view.owner ||
                          busy ||
                          view.enabled ||
                          !view.configured ||
                          (!view.managed && !ready) ||
                          (!routing.all && view.triggers !== undefined && selection.length === 0) ||
                          Boolean(view.worker?.busy)
                        }
                        onClick={() => {
                          if (window.confirm(routing.all && t.confirmAll ? t.confirmAll : t.confirm))
                            void choose(true, draft || routing.all ? routingToSave() : undefined);
                        }}
                      >
                        Use subscription
                      </Button>
                    </section>
                  </div>
                </CardBody>
              </Card>
              {view.configured && view.availableTriggers !== undefined && (
                <Card>
                  <CardHeader>
                    <CardTitle>{t.id === 'claude' ? 'Workflows on your subscription' : 'Workflow triggers'}</CardTitle>
                  </CardHeader>
                  <CardBody className="flex flex-col gap-3">
                    {t.id === 'claude' && (
                      <fieldset className="flex flex-col gap-2" aria-label="Which Claude workflows use the subscription">
                        <label className="flex items-baseline gap-2 text-sm">
                          <input
                            type="radio"
                            name="claude-routing"
                            checked={routing.all}
                            disabled={!view.owner || busy || Boolean(view.worker?.busy)}
                            onChange={() => setDraft({ all: true, list: view.excluded ?? [] })}
                          />
                          <span>
                            <strong>Every Claude workflow</strong> (recommended): new repositories and labels use it as
                            soon as you publish them.
                          </span>
                        </label>
                        <label className="flex items-baseline gap-2 text-sm">
                          <input
                            type="radio"
                            name="claude-routing"
                            checked={!routing.all}
                            disabled={!view.owner || busy || Boolean(view.worker?.busy)}
                            onChange={() => setDraft({ all: false, list: view.all ? [] : view.triggers ?? [] })}
                          />
                          <span>
                            <strong>Only the ones I pick</strong>: anything else stays on the API key.
                          </span>
                        </label>
                      </fieldset>
                    )}
                    <p className="text-sm text-muted-foreground">
                      {routing.all
                        ? 'Clear a workflow to keep it on the API key. Existing subscription pull requests keep their execution mode.'
                        : 'Select the repository and label combinations that use this worker. Existing subscription pull requests keep their execution mode.'}
                    </p>
                    {options.size === 0 && (
                      <p className="text-sm">
                        {t.publish}{' '}
                        <Link className="auth-link" to={`/installations/${installationId}/config`}>
                          Configuration
                        </Link>{' '}
                        to add a trigger here.
                      </p>
                    )}
                    {[...options].map(([key, trigger]) => {
                      // Checked: this workflow uses the subscription. With every workflow chosen, `list` is the exceptions.
                      const listed = selection.some((item) => triggerKey(item) === key);
                      const checked = routing.all ? !listed : listed;
                      return (
                        <label key={key} className="flex items-baseline gap-2 text-sm">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={
                              !view.owner ||
                              busy ||
                              Boolean(view.worker?.busy) ||
                              (!available.has(key) && !listed) ||
                              // A list of picks never takes a trigger chosen on the ChatGPT page, even while it is off.
                              (!routing.all && codexSaved.has(key) && !listed)
                            }
                            onChange={(event) => {
                              const add = routing.all ? !event.target.checked : event.target.checked;
                              setDraft({
                                all: routing.all,
                                list: add ? [...selection, trigger] : selection.filter((item) => triggerKey(item) !== key),
                              });
                            }}
                          />
                          <span>
                            {trigger.repository} · {trigger.label}
                            {!available.has(key) && ' (no longer published)'}
                            {teamRunsOnly.has(key) && ' (team runs only)'}
                            {available.has(key) &&
                              (routing.all
                                ? codexHeld.has(key) && ' · its Codex workflows use the ChatGPT plan'
                                : codexHeld.has(key)
                                  ? ' (on the ChatGPT plan)'
                                  : codexSaved.has(key) && ' (chosen on the ChatGPT page, which is off)')}
                          </span>
                        </label>
                      );
                    })}
                    <div>
                      <Button
                        type="button"
                        variant="secondary"
                        disabled={
                          !view.owner ||
                          busy ||
                          !draft ||
                          Boolean(view.worker?.busy) ||
                          (view.enabled && ((!view.managed && !ready) || (!routing.all && selection.length === 0)))
                        }
                        onClick={() => void choose(view.enabled, routingToSave())}
                      >
                        {t.id === 'claude' ? 'Save' : 'Save workflow triggers'}
                      </Button>
                    </div>
                  </CardBody>
                </Card>
              )}
              {view.configured && registriesApi && !section && (
                <PackageRegistries api={registriesApi} installationId={installationId} />
              )}
              {!view.configured && (
                <Alert variant="info">
                  {t.unavailable}
                  <a
                    className="auth-link ml-1"
                    href="https://github.com/allenheltondev/software-factory-cli/blob/main/deploy/aws-microvm/native-worker/CLOUD.md"
                    target="_blank"
                    rel="noreferrer"
                  >
                    Worker setup guide ↗
                  </a>
                </Alert>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
