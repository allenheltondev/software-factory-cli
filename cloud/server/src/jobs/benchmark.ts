import { measurements } from './measurements.js';
import type { JobSummary } from '../store/store.js';
import type { JobStep } from './lifecycle.js';
import { jobResult } from './status.js';

function failure(step: JobStep) {
  if (step.failureReason) return step.failureReason;
  const error = step.error ?? '';
  if (/\binsufficient_quota\b|\bquota\b.*\bcheck your plan and billing\b/i.test(error)) return 'billing';
  if (/unauthorized|authentication|invalid api key|not logged in|\b401\b/i.test(error)) return 'auth';
  if (/quota|usage (cap|limit)|rate.limit|out of credits|\b429\b/i.test(error) || step.outcome === 'deferred') return 'usage_cap';
  if (step.verificationPassed === false) return 'verify_failure';
  if (step.publication === 'failed') return 'publish_failure';
  if (step.outcome === 'failed') return 'agent_failure';
  if (step.kind !== 'review' && step.publication === 'skipped') return 'publication_skipped';
  return step.error ? 'other' : null;
}

function metrics(step: JobStep) {
  const u = step.usage;
  // Older runners wrote zero for adapters without tool telemetry.
  const tools = step.measuredTools || step.adapter === 'claude' || step.adapter === 'codex';
  return {
    kind: step.kind, adapter: step.adapter ?? null, agent: step.agent ?? null,
    model: step.model ?? null, model_source: step.modelSource ?? null,
    input_tokens: u?.inputTokens ?? null, output_tokens: u?.outputTokens ?? null, cost_usd: u?.costUsd ?? null, credits: u?.credits ?? null,
    tool_calls: tools ? u?.toolCalls ?? null : null, tool_errors: tools ? u?.toolErrors ?? null : null,
    duration_seconds: u?.durationMs === undefined ? null : u.durationMs / 1000,
    outcome: step.outcome ?? null, failure_reason: failure(step), error: step.error ?? null,
  };
}

export function benchmark(job: JobSummary) {
  const d = job.detail;
  const steps = d?.steps ?? [];
  const writers = steps.filter(s => s.kind !== 'review');
  const reviews = steps.filter(s => s.kind === 'review');
  const { queueWaitSeconds, runSeconds, reviewAttempts, diff } = measurements(job.createdAt, job.startedAt, job.finishedAt, steps);
  const result = jobResult(job);
  const submitted = d?.prUrl || d?.prNumber || job.pullRequest || writers.some(s => s.publication === 'published');
  const writer = writers.at(-1);
  let reason = null;
  if (job.status === 'finished' && !submitted && (writer || (job.issue && !reviews.length))) {
    reason = writer && failure(writer);
    reason ??= result === 'deferred' ? 'usage_cap' : result === 'success' ? 'unknown' : result;
  }
  const observations = steps.map(metrics);
  function total(key: 'tool_calls' | 'tool_errors' | 'input_tokens' | 'output_tokens' | 'cost_usd' | 'credits', of = observations) {
    if (!of.length || of.some(s => s[key] === null)) return null;
    return of.reduce((sum, s) => sum + (s[key] ?? 0), 0);
  }
  // Only Kiro bills in credits: another agent's step has none, which is not the same as unknown.
  // The runner adds them up the same way (creditsOf, deploy/aws-microvm/image/runner/telemetry.mjs).
  const credits = total('credits', observations.filter(s => s.adapter === 'kiro'));
  return {
    launched_at: job.createdAt, started_at: job.startedAt ?? null, finished_at: job.finishedAt ?? null,
    queue_wait_seconds: queueWaitSeconds,
    run_duration_seconds: runSeconds,
    files_changed: diff.filesChanged, additions: diff.additions,
    deletions: diff.deletions, commits: diff.commits,
    steps: observations,
    tool_calls: total('tool_calls'), tool_errors: total('tool_errors'),
    input_tokens: total('input_tokens'), output_tokens: total('output_tokens'), cost_usd: total('cost_usd'), credits: credits === null ? null : Math.round(credits * 10_000) / 10_000,
    review_cycles: d?.loop?.reviews ?? null,
    review_attempts: reviewAttempts,
    revision_rounds: d?.loop?.rounds ?? null,
    no_submission_reason: reason,
  };
}
