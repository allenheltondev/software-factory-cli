/**
 * The lifecycle of a job as its runner reports it at the finish: where the review loop left the
 * pull request, and each step the run took (the event's own job, then the reviewer runs and
 * revisions that followed). Shown in the console; checked here (the broker, and again when read
 * back) so it can only ever hold short codes, counts and booleans, and, for a step that did not
 * succeed, one bounded line of why (`error`): redacted, for the installation's members, and never
 * on the Job Finished event (`stepsOfEvent`).
 */

import { redact } from '../tenants/redact.js';
import { CONVERSATION_LINK_PLACEHOLDERS, linkTemplateProblem, TRACE_LINK_PLACEHOLDERS } from '../tenants/otlp-destination.js';

export const STEP_KINDS = ['implement', 'revision', 'review'] as const;
export type StepKind = (typeof STEP_KINDS)[number];

/** The review loop's stages (`updraft status`; docs/run-event.md, `loop.stage`). */
export const LOOP_STAGES = [
  'awaiting-review',
  'reviewing',
  'changes-requested',
  'revising',
  'waiting-for-ci',
  'fixing-ci',
  'ready-to-merge',
  'merging',
  'merged',
  'needs-human',
  'closed',
] as const;
export type LoopStage = (typeof LOOP_STAGES)[number];

export interface JobLoop {
  /** Revision rounds so far, of maxRevisions. */
  rounds: number;
  maxRevisions?: number;
  /** Reviewer verdicts recorded. */
  reviews: number;
  verdict?: 'ready-to-merge' | 'changes-requested';
  stage?: LoopStage;
  merged?: boolean;
}

export interface JobStep {
  kind: StepKind;
  /** The agent profile that ran it, as the tenant's config names it. */
  agent?: string;
  runId?: string;
  adapter?: string;
  model?: string;
  effort?: string;
  modelSource?: 'configured' | 'response';
  failureReason?: 'usage_cap' | 'billing' | 'auth';
  measuredTools?: boolean;
  change?: { files?: number; insertions?: number; deletions?: number; commits?: number };
  usage?: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; costUsd?: number; /** What Kiro bills in: it reports no cost in dollars. */ credits?: number; toolCalls?: number; toolErrors?: number; durationMs?: number };
  /** How the step ended (succeeded, failed, canceled, superseded, ...). */
  outcome?: string;
  /** Why it did not succeed, in its CLI's or the worker's own words: one redacted line. */
  error?: string;
  verificationPassed?: boolean;
  /** published, skipped, failed: its pull request, push or review posting. */
  publication?: string;
  /** A review step's own verdict, from its own record: the pull request and commit it reviewed, and its verdict. */
  review?: { pullRequest: number; headSha: string; verdict: 'ready-to-merge' | 'changes-requested'; rubric?: JobQuality['rubric'] };
}

export const MAX_STEP_ERROR = 500;
/** A step's error as one redacted line without control characters, or undefined when there is none. */
export function stepError(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  // Redacted before it is cut, so a cut never leaves part of a key that no longer looks like one.
  // eslint-disable-next-line no-control-regex
  const line = redact(raw.slice(0, 10_000)).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\s]+/g, ' ').trim();
  return line ? line.slice(0, MAX_STEP_ERROR) : undefined;
}

/** The most steps a job keeps: a loop with maxRevisions 10 is 21. */
export const MAX_STEPS = 24;
export interface JobRouting {
  source: 'pool' | 'tier' | 'fixed';
  pool?: string;
  /** The capability tier that ran (after any escalation). */
  tier?: string;
  /** The tier the router chose at enqueue; differs from `tier` after an escalation. */
  requestedTier?: string;
  /** Why the route is what it is, as the CLI's fixed code (override-label, confident, triage-answered, ...); never free text. */
  reason?: string;
  risk?: string;
  confidence?: number;
  hops?: number;
  /**
   * The issue's difficulty tier at enqueue, recorded whatever chose the pool (a team run's fixed
   * team included), and what decided it: so results can be compared by difficulty.
   */
  assessedTier?: string;
  assessedBy?: 'label' | 'heuristic' | 'triage';
}
const CODE = /^[a-z][a-z_-]{0,39}$/;
const TIERS: readonly string[] = ['routine', 'standard', 'complex', 'high-risk'];
/** The CLI's route reason codes (src/db/metrics.ts routeReasonCode). */
const ROUTE_REASONS: readonly string[] = ['default', 'legacy-label', 'override-label', 'confident', 'low-confidence', 'triage-answered', 'triage-cached', 'triage-unavailable'];
const AGENT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const count = (v: unknown, max: number) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= max ? v : undefined);

export function routingOf(raw: unknown): JobRouting | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (r.source !== 'pool' && r.source !== 'tier' && r.source !== 'fixed') return undefined;
  const out: JobRouting = { source: r.source };
  if (typeof r.pool === 'string' && AGENT.test(r.pool)) out.pool = r.pool;
  if (typeof r.tier === 'string' && TIERS.includes(r.tier)) out.tier = r.tier;
  if (typeof r.requestedTier === 'string' && TIERS.includes(r.requestedTier)) out.requestedTier = r.requestedTier;
  if (typeof r.reason === 'string' && ROUTE_REASONS.includes(r.reason)) out.reason = r.reason;
  if (typeof r.risk === 'string' && ['low', 'medium', 'high'].includes(r.risk)) out.risk = r.risk;
  if (typeof r.confidence === 'number' && r.confidence >= 0 && r.confidence <= 1) out.confidence = r.confidence;
  const hops = count(r.hops, 100);
  if (hops !== undefined) out.hops = hops;
  if (typeof r.assessedTier === 'string' && TIERS.includes(r.assessedTier)) out.assessedTier = r.assessedTier;
  if (r.assessedBy === 'label' || r.assessedBy === 'heuristic' || r.assessedBy === 'triage') out.assessedBy = r.assessedBy;
  return out;
}

export function loopOf(raw: unknown): JobLoop | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const l = raw as Record<string, unknown>;
  const rounds = count(l.rounds, 1000);
  const reviews = count(l.reviews, 1000);
  if (rounds === undefined || reviews === undefined) return undefined;
  const out: JobLoop = { rounds, reviews };
  const max = count(l.maxRevisions, 1000);
  if (max !== undefined) out.maxRevisions = max;
  if (l.verdict === 'ready-to-merge' || l.verdict === 'changes-requested') out.verdict = l.verdict;
  if ((LOOP_STAGES as readonly unknown[]).includes(l.stage)) out.stage = l.stage as LoopStage;
  if (typeof l.merged === 'boolean') out.merged = l.merged;
  return out;
}

export function stepsOf(raw: unknown): JobStep[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: JobStep[] = [];
  for (const s of raw.slice(0, MAX_STEPS)) {
    if (typeof s !== 'object' || s === null) continue;
    const r = s as Record<string, unknown>;
    if (!(STEP_KINDS as readonly unknown[]).includes(r.kind)) continue;
    const step: JobStep = { kind: r.kind as StepKind };
    if (typeof r.agent === 'string' && AGENT.test(r.agent)) step.agent = r.agent;
    if (typeof r.runId === 'string' && /^run_[A-Za-z0-9_-]{1,64}$/.test(r.runId)) step.runId = r.runId;
    if (typeof r.adapter === 'string' && CODE.test(r.adapter)) step.adapter = r.adapter;
    if (typeof r.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:@/+[\]-]{0,127}$/.test(r.model)) step.model = r.model;
    if (typeof r.effort === 'string' && AGENT.test(r.effort)) step.effort = r.effort;
    if (step.model && (r.modelSource === 'configured' || r.modelSource === 'response')) step.modelSource = r.modelSource;
    if (r.failureReason === 'billing' || r.failureReason === 'auth' || r.failureReason === 'usage_cap') step.failureReason = r.failureReason;
    if (r.measuredTools === true) step.measuredTools = true;
    if (r.change && typeof r.change === 'object') {
      const change: NonNullable<JobStep['change']> = {};
      for (const key of ['files', 'insertions', 'deletions', 'commits'] as const) {
        const value = count((r.change as Record<string, unknown>)[key], 1_000_000_000);
        if (value !== undefined) change[key] = value;
      }
      if (Object.keys(change).length) step.change = change;
    }
    if (r.usage && typeof r.usage === 'object') {
      const u = r.usage as Record<string, unknown>;
      const usage: NonNullable<JobStep['usage']> = {};
      for (const key of ['inputTokens', 'outputTokens', 'cachedInputTokens', 'toolCalls', 'toolErrors', 'durationMs'] as const) {
        const value = count(u[key], 1_000_000_000);
        if (value !== undefined) usage[key] = value;
      }
      if (typeof u.costUsd === 'number' && u.costUsd >= 0 && u.costUsd <= 100_000) usage.costUsd = u.costUsd;
      if (typeof u.credits === 'number' && u.credits >= 0 && u.credits <= 1e6) usage.credits = u.credits;
      if (Object.keys(usage).length) step.usage = usage;
    }
    if (typeof r.outcome === 'string' && CODE.test(r.outcome)) step.outcome = r.outcome;
    const error = step.outcome === 'succeeded' ? undefined : stepError(r.error);
    if (error) step.error = error;
    if (typeof r.verificationPassed === 'boolean') step.verificationPassed = r.verificationPassed;
    if (typeof r.publication === 'string' && CODE.test(r.publication)) step.publication = r.publication;
    // Whole or not at all: a verdict is never kept apart from the commit it is for.
    const v = step.kind === 'review' && r.review && typeof r.review === 'object' ? (r.review as Record<string, unknown>) : undefined;
    if (v && Number.isSafeInteger(v.pullRequest) && (v.pullRequest as number) >= 1 && (v.pullRequest as number) < 1e10 && typeof v.headSha === 'string' && /^[0-9a-f]{40}$/.test(v.headSha)
      && (v.verdict === 'ready-to-merge' || v.verdict === 'changes-requested')) {
      const rubric = QUALITY_PARTS.rubric(v.rubric);
      step.review = { pullRequest: v.pullRequest as number, headSha: v.headSha, verdict: v.verdict, ...(rubric ? { rubric } : {}) };
    }
    out.push(step);
  }
  return out.length ? out : undefined;
}

/** The steps as the Job Finished event has them: without `error`, whose text stays in the console. */
export function stepsOfEvent(raw: unknown): Omit<JobStep, 'error'>[] | undefined {
  return stepsOf(raw)?.map(({ error: _error, ...step }) => step);
}

/**
 * How good the job's result was, as counts only (the Job Finished event's `quality`): never a
 * criterion, a finding or a test name. Each part is there only when the job produced it.
 */
export interface JobQuality {
  startingSha?: string;
  /** A team run job's issue as its agent was given it: the title and body's fingerprint (src/agents/acceptance.ts). */
  issueFingerprint?: string;
  rubric?: { implementation: number; tests: number; security: number; conventions: number };
  /** The final review's mandatory criteria by status, and its optional ones (not-applicable in none). */
  acceptance?: { total: number; met: number; unmet: number; unverified: number; needsClarification: number; optionalTotal: number; optionalMet: number };
  /** The final review's structured findings, by severity. */
  findings?: { blocker: number; suggestion: number };
  /** The last verification's test counts, added up over its commands. */
  tests?: { passed: number; failed: number; skipped: number; total: number };
  /** The last verification's type checker and linter counts (tsc, eslint, mypy, ruff). */
  checks?: { errors: number; warnings: number };
}

const QUALITY_MAX = 1_000_000;
/** Every key of `keys` as a count, or undefined when any is missing or not one. */
function countsOf<K extends string>(raw: unknown, keys: readonly K[]): Record<K, number> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const out = {} as Record<K, number>;
  for (const key of keys) {
    const n = count(r[key], QUALITY_MAX);
    if (n === undefined) return undefined;
    out[key] = n;
  }
  return out;
}

/** One builder per part of what the runner reports under `detail.quality`. */
const QUALITY_PARTS = {
  startingSha: (raw: unknown) => typeof raw === 'string' && /^[a-f0-9]{40}$/.test(raw) ? raw : undefined,
  issueFingerprint: (raw: unknown) => typeof raw === 'string' && /^[a-f0-9]{16}$/.test(raw) ? raw : undefined,
  rubric: (raw: unknown) => {
    const scores = countsOf(raw, ['implementation', 'tests', 'security', 'conventions']);
    return scores && Object.values(scores).every((score) => score <= 4) ? scores : undefined;
  },
  acceptance: (raw: unknown) => countsOf(raw, ['total', 'met', 'unmet', 'unverified', 'needsClarification', 'optionalTotal', 'optionalMet']),
  findings: (raw: unknown) => countsOf(raw, ['blocker', 'suggestion']),
  tests: (raw: unknown) => countsOf(raw, ['passed', 'failed', 'skipped', 'total']),
  checks: (raw: unknown) => countsOf(raw, ['errors', 'warnings']),
} satisfies { [K in keyof JobQuality]-?: (raw: unknown) => JobQuality[K] | undefined };

/** The job's `quality`: the parts under `detail.quality` that check out. Undefined when there is none. */
export function qualityOf(raw: unknown): JobQuality | undefined {
  const r = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  for (const [key, part] of Object.entries(QUALITY_PARTS)) {
    const value = part(r[key]);
    if (value) out[key] = value;
  }
  return Object.keys(out).length ? (out as JobQuality) : undefined;
}

/** What a job's runner sent to the tenant's telemetry: the trace, for a link, and how many spans got there. */
export interface JobTelemetryReport {
  traceId: string;
  spans: number;
  exported: number;
  failed: number;
  /** When the trace started (ISO), for the link's time range. */
  startedAt?: string;
  /** A short code (HTTP 401, timeout, ...). */
  lastError?: string;
  /** The job's root span (invoke_workflow updraft): a custom destination's trace link opens at it. */
  rootSpanId?: string;
  /** The conversation the job's spans were sent in: `owner/repo#issue`, `delivery/<id>`, or a run's own id. */
  conversationId?: string;
  /** Spans worth a link of their own (the runner's telemetry.mjs), in the order they started. */
  marks?: TelemetryMark[];
  /** Read for the console only: there was no destination, nothing was sent, and no link can open it. */
  local?: true;
  /** What the job's runs added up to. */
  totals?: TelemetryTotals;
  /** Where the runner sent the spans: its destination kind and host. */
  sentTo?: { provider: 'honeycomb' | 'cloudwatch' | 'otlp'; host: string };
  /**
   * What links to the trace are built from: the installation's destination when the job finished,
   * kept only when it is where the runner says it sent. Set by the broker, never by the runner.
   */
  destination?: LinkDestination;
}

/** Where a job sends its agent telemetry (the runner's telemetry.mjs): what its descriptor holds. */
export interface JobTelemetryDescriptor {
  /** honeycomb (the default, for runners from before custom destinations), cloudwatch or otlp. */
  provider?: 'honeycomb' | 'cloudwatch' | 'otlp';
  region: 'us' | 'eu';
  /** cloudwatch and otlp: where to send, and the header the key goes in, as saved with the key's version. */
  endpoint?: string;
  header?: string;
  /** The key's secret, which the job's credentials can read (it is under the agent-keys prefix). */
  secret: string;
  serviceName: string;
  captureContent: boolean;
  /** The secret's version that holds the key the settings were checked with; the runner reads exactly it. */
  secretVersion?: string;
}

/**
 * What a job's first `start` handed it for telemetry, kept with the job so every later `start` or
 * `credentials` answer is the same: the descriptor (none: telemetry was off), and the link
 * settings of that destination, what its trace is linked from.
 */
export interface JobTelemetrySnapshot {
  descriptor?: JobTelemetryDescriptor;
  links?: LinkDestination;
}

export function jobTelemetrySnapshotOf(raw: unknown): JobTelemetrySnapshot | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const out: JobTelemetrySnapshot = {};
  const d = r.descriptor as Record<string, unknown> | undefined;
  if (d && typeof d === 'object' && typeof d.secret === 'string' && typeof d.serviceName === 'string') {
    out.descriptor = {
      ...(typeof d.provider === 'string' && (PROVIDERS as readonly string[]).includes(d.provider) && d.provider !== 'honeycomb' ? { provider: d.provider as 'cloudwatch' | 'otlp' } : {}),
      region: d.region === 'eu' ? 'eu' : 'us',
      ...(typeof d.endpoint === 'string' ? { endpoint: d.endpoint } : {}),
      ...(typeof d.header === 'string' ? { header: d.header } : {}),
      secret: d.secret,
      serviceName: d.serviceName,
      captureContent: d.captureContent === true,
      ...(typeof d.secretVersion === 'string' ? { secretVersion: d.secretVersion } : {}),
    };
  }
  const links = destinationOf(r.links);
  if (links) out.links = links;
  return out;
}

/** A destination's link settings, as they were for one job: never a key, never a secret. */
export interface LinkDestination {
  provider: 'honeycomb' | 'cloudwatch' | 'otlp';
  region: 'us' | 'eu';
  serviceName: string;
  team?: { name: string; slug: string };
  environment?: { name: string; slug: string };
  aws?: { region: string };
  links?: { trace?: string; conversation?: string };
  /** A custom destination's host, for its name in the console. */
  host?: string;
}

const PROVIDERS = ['honeycomb', 'cloudwatch', 'otlp'] as const;
const HOST = /^[a-z0-9.-]{1,253}(?::\d{1,5})?$/;
const SLUG = /^[A-Za-z0-9_.-]{1,128}$/;

function sentToOf(raw: unknown): JobTelemetryReport['sentTo'] {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.provider !== 'string' || !(PROVIDERS as readonly string[]).includes(r.provider) || typeof r.host !== 'string' || !HOST.test(r.host)) return undefined;
  return { provider: r.provider as LinkDestination['provider'], host: r.host };
}

/** A destination snapshot as stored, with every field checked again. */
export function destinationOf(raw: unknown): LinkDestination | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.provider !== 'string' || !(PROVIDERS as readonly string[]).includes(r.provider)) return undefined;
  if (typeof r.serviceName !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(r.serviceName)) return undefined;
  const named = (v: unknown) => {
    const o = (v ?? {}) as Record<string, unknown>;
    return typeof o.slug === 'string' && SLUG.test(o.slug) ? { name: String(o.name ?? o.slug).slice(0, 128), slug: o.slug } : undefined;
  };
  const out: LinkDestination = { provider: r.provider as LinkDestination['provider'], region: r.region === 'eu' ? 'eu' : 'us', serviceName: r.serviceName };
  const team = named(r.team);
  if (team) out.team = team;
  const environment = named(r.environment);
  if (environment) out.environment = environment;
  const aws = r.aws as Record<string, unknown> | undefined;
  if (aws && typeof aws.region === 'string' && /^[a-z]{2}(?:-gov)?-[a-z]+-\d{1,2}$/.test(aws.region)) out.aws = { region: aws.region };
  const links = r.links as Record<string, unknown> | undefined;
  if (links && typeof links === 'object') {
    const kept: { trace?: string; conversation?: string } = {};
    if (typeof links.trace === 'string' && !linkTemplateProblem(links.trace, TRACE_LINK_PLACEHOLDERS, 'trace_id')) kept.trace = links.trace;
    if (typeof links.conversation === 'string' && !linkTemplateProblem(links.conversation, CONVERSATION_LINK_PLACEHOLDERS, 'conversation')) kept.conversation = links.conversation;
    if (kept.trace || kept.conversation) out.links = kept;
  }
  if (typeof r.host === 'string' && HOST.test(r.host)) out.host = r.host;
  return out;
}

export interface TelemetryTotals {
  runs: number;
  /** Token and tool counts are absent when a run's agent did not report them: unknown, never zero. */
  inputTokens?: number;
  outputTokens?: number;
  /** Of inputTokens, those served from the provider's prompt cache. Absent on jobs from before it was counted. */
  cachedInputTokens?: number;
  /** What the agent CLIs reported it cost, when any did. */
  costUsd?: number;
  /** Credits the agent CLIs reported (Kiro), when any did. */
  credits?: number;
  toolCalls?: number;
  toolErrors?: number;
  thrashing: boolean;
  durationMs: number;
}

export const TELEMETRY_MARK_KINDS = ['agent', 'test_failed', 'test_green', 'verify_failed', 'step_failed'] as const;
export type TelemetryMarkKind = (typeof TELEMETRY_MARK_KINDS)[number];

/** One span of a job's trace worth opening the trace at. */
export interface TelemetryMark {
  kind: TelemetryMarkKind;
  spanId: string;
  /** The run it is in: implement, review, revision. */
  run?: string;
  /** agent: the profile that ran. */
  agent?: string;
  /** agent: the run did not succeed. */
  failed?: boolean;
  /** agent: it went in circles (repeated commands, one file over and over, errors in a row). */
  thrashing?: boolean;
  /** agent of a review: its verdict (approved, changes-requested, ...). */
  verdict?: string;
  /** step_failed: which step (publish, prepare, runner_restore_state, ...). */
  step?: string;
  /** When the span started, from the job's start, and how long it took. */
  offsetMs?: number;
  durationMs?: number;
  /** false: the destination did not accept its span, so nothing links to it (it is still a moment of the job). */
  sent?: boolean;
}

const MAX_MARKS = 32;
/** `owner/repo#issue`; `delivery/<id>` for a job that ran no agent; a run's own id (its job's) for a run of no issue. */
const CONVERSATION_ID = /^(?:[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}#[1-9][0-9]{0,9}|delivery\/[A-Za-z0-9_.-]{1,128}|[A-Za-z0-9_.-]{1,128})$/;

function markOf(raw: unknown): TelemetryMark | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const m = raw as Record<string, unknown>;
  if (typeof m.kind !== 'string' || !(TELEMETRY_MARK_KINDS as readonly string[]).includes(m.kind)) return undefined;
  if (typeof m.spanId !== 'string' || !/^[0-9a-f]{16}$/.test(m.spanId)) return undefined;
  const out: TelemetryMark = { kind: m.kind as TelemetryMarkKind, spanId: m.spanId };
  const word = (v: unknown, max: number) => (typeof v === 'string' && new RegExp(`^[a-z][a-z0-9_-]{0,${max - 1}}$`).test(v) ? v : undefined);
  const run = word(m.run, 24);
  if (run) out.run = run;
  if (typeof m.agent === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(m.agent)) out.agent = m.agent;
  if (m.failed === true) out.failed = true;
  if (m.thrashing === true) out.thrashing = true;
  const verdict = word(m.verdict, 32);
  if (verdict) out.verdict = verdict;
  const step = word(m.step, 48);
  if (step) out.step = step;
  const offsetMs = count(m.offsetMs, DAY_MS);
  if (offsetMs !== undefined) out.offsetMs = offsetMs;
  const durationMs = count(m.durationMs, DAY_MS);
  if (durationMs !== undefined) out.durationMs = durationMs;
  if (typeof m.sent === 'boolean') out.sent = m.sent;
  return out;
}

const DAY_MS = 24 * 3600 * 1000;

function totalsOf(raw: unknown): TelemetryTotals | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const t = raw as Record<string, unknown>;
  const n = (v: unknown, max: number) => count(v, max) ?? 0;
  const out: TelemetryTotals = {
    runs: n(t.runs, 1000),
    thrashing: t.thrashing === true,
    durationMs: n(t.durationMs, DAY_MS),
  };
  for (const [key, max] of [['inputTokens', 1e12], ['outputTokens', 1e12], ['cachedInputTokens', 1e12], ['toolCalls', 10_000_000], ['toolErrors', 10_000_000]] as const) {
    const value = count(t[key], max);
    if (value !== undefined) out[key] = value;
  }
  if (typeof t.costUsd === 'number' && Number.isFinite(t.costUsd) && t.costUsd >= 0 && t.costUsd < 1e6) out.costUsd = Math.round(t.costUsd * 10_000) / 10_000;
  if (typeof t.credits === 'number' && Number.isFinite(t.credits) && t.credits >= 0 && t.credits < 1e6) out.credits = Math.round(t.credits * 10_000) / 10_000;
  return out;
}

export function telemetryOf(raw: unknown): JobTelemetryReport | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const t = raw as Record<string, unknown>;
  if (typeof t.traceId !== 'string' || !/^[0-9a-f]{32}$/.test(t.traceId)) return undefined;
  const n = (v: unknown) => count(v, 10_000_000) ?? 0;
  const out: JobTelemetryReport = { traceId: t.traceId, spans: n(t.spans), exported: n(t.exported), failed: n(t.failed) };
  if (typeof t.startedAt === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(t.startedAt)) out.startedAt = t.startedAt;
  if (typeof t.lastError === 'string' && /^[A-Za-z0-9 ._-]{1,40}$/.test(t.lastError)) out.lastError = t.lastError;
  if (typeof t.conversationId === 'string' && CONVERSATION_ID.test(t.conversationId)) out.conversationId = t.conversationId;
  if (Array.isArray(t.marks)) {
    const marks = t.marks.slice(0, MAX_MARKS).map(markOf).filter((m): m is TelemetryMark => m !== undefined);
    if (marks.length) out.marks = marks;
  }
  if (t.local === true) out.local = true;
  if (typeof t.rootSpanId === 'string' && /^[0-9a-f]{16}$/.test(t.rootSpanId)) out.rootSpanId = t.rootSpanId;
  const sentTo = sentToOf(t.sentTo);
  if (sentTo) out.sentTo = sentTo;
  const destination = destinationOf(t.destination);
  if (destination) out.destination = destination;
  const totals = totalsOf(t.totals);
  if (totals) out.totals = totals;
  return out;
}
