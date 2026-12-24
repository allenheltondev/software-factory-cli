import { expect, it } from 'vitest';
import { benchmark } from './benchmark.js';
import { stepsOf, telemetryOf } from './lifecycle.js';
import type { JobSummary } from '../store/store.js';

const job: JobSummary = {
  jobId: 'test', repository: 'a/b', issue: 1, status: 'finished', outcome: 'failed',
  createdAt: '2026-12-23T00:00:00Z', startedAt: '2026-12-23T01:00:00Z', finishedAt: '2026-12-23T01:02:00Z',
};

it('keeps review attempts separate from verdicts and queue time separate from execution', () => {
  const steps = stepsOf([
    { kind: 'implement', adapter: 'vibe', publication: 'published', usage: { toolCalls: 0 }, change: { files: 2, insertions: 8, deletions: 1, commits: 1 } },
    { kind: 'review', adapter: 'codex', usage: { toolCalls: 4 }, model: 'gpt-5', outcome: 'failed', error: 'authentication required' },
    { kind: 'review', adapter: 'codex', outcome: 'deferred', error: 'waiting' },
  ]);
  expect(benchmark({ ...job, detail: { steps, loop: { reviews: 0, rounds: 0 } } })).toMatchObject({
    queue_wait_seconds: 3600, run_duration_seconds: 120, files_changed: 2, additions: 8, deletions: 1, commits: 1,
    tool_calls: null, review_attempts: 2, review_cycles: 0, revision_rounds: 0, no_submission_reason: null,
    steps: [{ tool_calls: null }, { model: 'gpt-5', failure_reason: 'auth' }, { failure_reason: 'usage_cap' }],
  });
});

it.each([
  ['failed', 'Quota exceeded. Check your plan and billing details.', 'billing'],
  ['failed', '429: insufficient_quota', 'billing'],
  ['failed', "You've hit your usage limit", 'usage_cap'],
  ['failed', 'exit 1', 'agent_failure'],
  ['succeeded', undefined, 'publication_skipped'],
])('reports missing publication for %s %s', (outcome, error, expected) => {
  const steps = stepsOf([{ kind: 'implement', adapter: 'kiro', outcome, error, publication: 'skipped',
    measuredTools: true, usage: { toolCalls: 0 }, change: { files: -2 } }]);
  expect(benchmark({ ...job, detail: { steps } })).toMatchObject({
    no_submission_reason: expected, files_changed: null,
    steps: [{ tool_calls: 0, tool_errors: null, cost_usd: null, input_tokens: null }],
  });
});

it('reports what Kiro reported: its model, credits and tool calls, with tokens and dollars null', () => {
  const steps = stepsOf([{ kind: 'implement', adapter: 'kiro', model: 'claude-sonnet-4.5', modelSource: 'response', outcome: 'succeeded',
    measuredTools: true, usage: { credits: 0.66, toolCalls: 2, toolErrors: 1, durationMs: 1000 } }]);
  expect(benchmark({ ...job, detail: { steps } })).toMatchObject({
    credits: 0.66, tool_calls: 2, tool_errors: 1, input_tokens: null, output_tokens: null, cost_usd: null,
    steps: [{ model: 'claude-sonnet-4.5', model_source: 'response', credits: 0.66, tool_calls: 2, tool_errors: 1, input_tokens: null, cost_usd: null }],
  });
});

it("adds up Kiro's credits in a mixed team, and only leaves them null when a Kiro step's are unknown", () => {
  const kiro = (kind: string, credits?: number) => ({ kind, adapter: 'kiro', measuredTools: true, usage: { ...(credits === undefined ? {} : { credits }), toolCalls: 1, toolErrors: 0 } });
  const codex = { kind: 'review', adapter: 'codex', usage: { inputTokens: 10, outputTokens: 2, toolCalls: 3, toolErrors: 0 } };
  const credits = (steps: unknown[]) => benchmark({ ...job, detail: { steps: stepsOf(steps) } }).credits;
  expect(credits([kiro('implement', 0.1), codex, kiro('revision', 0.2)])).toBe(0.3);
  expect(credits([kiro('implement', 0.66), codex, kiro('revision')])).toBeNull();
  expect(credits([codex])).toBeNull();
});

it('keeps totals a runner left out absent, and reads the ones it sent', () => {
  const report = (totals: object) => telemetryOf({ traceId: 'a'.repeat(32), totals })?.totals;
  expect(report({ runs: 1, credits: 0.66, toolCalls: 2, durationMs: 5 })).toEqual({ runs: 1, credits: 0.66, toolCalls: 2, thrashing: false, durationMs: 5 });
  expect(report({ runs: 1, inputTokens: 0, toolErrors: 0, durationMs: 5 })).toEqual({ runs: 1, inputTokens: 0, toolErrors: 0, thrashing: false, durationMs: 5 });
});
