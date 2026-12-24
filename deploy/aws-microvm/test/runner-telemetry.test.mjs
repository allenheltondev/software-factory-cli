import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as claude from '../../../test/claude-stream.ts';
import * as codex from '../../../test/codex-stream.ts';
import { createRedactor } from '../image/runner/redact.mjs';
import { finishDetail, qualityOf } from '../image/runner/job.mjs';
import { MAX_ATTRIBUTE_CHARS, MAX_QUEUED_SPANS, agentSpanIdFor, createAgentTracer, createExporter, otlpRequest, parseHeaderLine, toOtlpSpan } from '../image/runner/telemetry.mjs';

/** The header the worker writes at the top of run.log (src/worker/live.ts). */
function header({ runId = 'run_1', kind = 'implement', agent = 'claude-opus', adapter = 'claude', model = 'claude-opus-4-1', effort = 'effort "high" (config)' } = {}) {
  return [
    `updraft run ${runId}`,
    'written: 2026-11-21T10:00:00.000Z',
    'mode: live. The routed agent runs in the job worktree.',
    '',
    'job: job_ev9001 (attempt 1)',
    'repository: octo/widgets (id 42)',
    'issue: #7 Add a dark mode toggle',
    'issue url: https://github.com/octo/widgets/issues/7',
    'workflow: wf',
    ...(kind === 'review'
      ? ['trigger: pull_request.review of head abc', 'pull request: #100 https://github.com/octo/widgets/pull/100', 'code written by agent: claude-opus; this run reviews it and publishes nothing']
      : kind === 'revision'
        ? ['trigger: pull_request.changes_requested (updraft_review) by updraft at x', 'pull request: #100 https://github.com/octo/widgets/pull/100', 'review: https://example.invalid/r (2 inline comment(s), as read when it was ingested)']
        : ['trigger: issue.labeled label "updraft:ready" by allen at x']),
    '',
    'pool: deep',
    `agent: ${agent} (adapter ${adapter})`,
    `profile: ${agent} (adapter ${adapter}); model "${model}" (config); ${effort}; as configured, not necessarily what the CLI resolved`,
    'action: implement-issue (output pull-request, timeout 30 min)',
    '',
    '---- agent output (stdout and stderr) ----',
  ].join('\n');
}

function setup({ captureContent = false, keys = [], limits } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'updraft-telemetry-'));
  const runsDir = path.join(dir, 'logs', 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const clock = { t: Date.parse('2026-11-21T10:00:00.000Z') };
  const sent = [];
  const exporter = {
    spans: [],
    stats: { exported: 0, failed: 0, dropped: 0, lastError: null },
    priority: new Map(),
    push(s, { priority } = {}) {
      this.spans.push(s);
      if (priority) this.priority.set(s.spanId, priority);
    },
    async flush() {
      this.stats.exported = this.spans.length;
    },
    accepted(spanId) {
      return this.spans.some((s) => s.spanId === spanId);
    },
    pending: () => 0,
  };
  const tracer = createAgentTracer({ runsDir, exporter, captureContent, redact: createRedactor(keys), now: () => clock.t, pollMs: 1e9, exportMs: 1e9, ...(limits ? { limits } : {}) });
  const write = (run, text) => {
    fs.mkdirSync(path.join(runsDir, run), { recursive: true });
    fs.appendFileSync(path.join(runsDir, run, 'run.log'), text);
  };
  /** Writes, lets time pass, and has the tracer look. */
  const step = async (run, text, ms = 1000) => {
    write(run, text);
    clock.t += ms;
    await tracer.poll();
  };
  return { dir, runsDir, clock, tracer, exporter, sent, write, step };
}

/** A mark without where it is in the job (offsetMs, durationMs) and whether it was sent, to compare the rest. */
const withoutTiming = (m) => {
  const out = { ...m };
  delete out.offsetMs;
  delete out.durationMs;
  delete out.sent;
  return out;
};
const byName = (spans, name) => spans.filter((s) => s.name === name);
const one = (spans, name) => {
  const found = byName(spans, name);
  expect(found, name).toHaveLength(1);
  return found[0];
};

const CLAUDE_CACHED = 1600;

describe('agent telemetry: Claude Code', () => {
  it('turns a run log into invoke_workflow, invoke_agent, chat and execute_tool spans with real timing and token usage', async () => {
    const t = setup();
    await t.step('run_1', `${header()}\n`, 0);
    await t.step('run_1', claude.stream(claude.init()), 500);
    await t.step('run_1', claude.stream(claude.assistantToolUse('toolu_1', 'npm test')), 4000);
    await t.step('run_1', claude.stream(claude.toolResult('toolu_1', '12 passing')), 9000);
    await t.step('run_1', claude.stream(claude.assistantText('All tests pass.')), 3000);
    await t.step('run_1', claude.stream(claude.success('Done: added the toggle.')), 100);
    await t.step('run_1', ['---- end of agent output ----', 'exit: code 0 after 17s', ''].join('\n'), 100);
    await t.step(
      'run_1',
      ['', '---- verification (run by the worker: 1 command(s), 10 min in total) ----', '---- verify 1/1: npm test ----', 'command: ["npm","test"]', 'exit: code 0 after 6s', '---- end of verification: passed ----', 'outcome: succeeded', ''].join('\n'),
      6000,
    );
    const out = await t.tracer.stop({ outcome: 'succeeded', summary: { outcome: 'succeeded', prNumber: 100, prUrl: 'https://github.com/octo/widgets/pull/100', loop: { stage: 'awaiting-review', rounds: 0, reviews: 0, merged: false } }, deliveryId: 'd-1', eventName: 'issues' });
    const spans = t.exporter.spans;

    const root = one(spans, 'invoke_workflow updraft');
    const agent = one(spans, 'invoke_agent implement / claude-opus');
    const tool = one(spans, 'execute_tool Bash');
    const chats = byName(spans, 'chat claude-sonnet-4-5');
    expect(chats).toHaveLength(2);

    // One trace, one conversation per issue, every span in it.
    expect(new Set(spans.map((s) => s.traceId))).toEqual(new Set([out.traceId]));
    for (const s of spans) expect(s.attributes['gen_ai.conversation.id'], s.name).toBe('octo/widgets#7');
    expect(out.conversationIds).toEqual(['octo/widgets#7']);

    expect(root.parentSpanId).toBeUndefined();
    expect(root).toMatchObject({ attributes: { 'gen_ai.operation.name': 'invoke_workflow', 'gen_ai.agent.name': 'updraft', 'updraft.pull_request': 100, 'updraft.loop.stage': 'awaiting-review' } });
    expect(agent).toMatchObject({
      parentSpanId: root.spanId,
      attributes: {
        'gen_ai.operation.name': 'invoke_agent',
        'gen_ai.agent.name': 'implement / claude-opus', 'updraft.agent.profile': 'claude-opus', 'updraft.agent.role': 'coding',
        'gen_ai.agent.id': claude.SESSION,
        'gen_ai.provider.name': 'anthropic',
        'gen_ai.request.model': 'claude-opus-4-1',
        'updraft.job.kind': 'implement',
        'updraft.run.outcome': 'succeeded',
        'updraft.agent.tool_calls': 1,
      },
    });
    expect(agent.error).toBeFalsy();

    // The first model response asked for the tool; it started when the agent did.
    const [first, second] = chats;
    expect(first.parentSpanId).toBe(agent.spanId);
    expect(first.kind).toBe(3);
    expect(first.end - first.start).toBe(4500);
    expect(first.attributes).toMatchObject({
      'gen_ai.operation.name': 'chat',
      'gen_ai.response.model': 'claude-sonnet-4-5',
      // Anthropic's input count excludes cache reads; the conventions' includes them.
      'gen_ai.usage.input_tokens': 2000,
      'gen_ai.usage.cache_read.input_tokens': 800,
      'gen_ai.usage.output_tokens': 340,
      'gen_ai.response.finish_reasons': ['tool_call'],
    });
    // The tool ran from its call to its result.
    expect(tool).toMatchObject({ parentSpanId: agent.spanId, attributes: { 'gen_ai.tool.name': 'Bash', 'gen_ai.tool.call.id': 'toolu_1', 'gen_ai.tool.type': 'function' } });
    expect(tool.end - tool.start).toBe(9000);
    // The second response started when the tool's result came back.
    expect(second.start).toBe(tool.end);
    expect(second.attributes['gen_ai.response.finish_reasons']).toEqual(['stop']);

    // Verification is Updraft's own step, on the "updraft" lane.
    const verify = one(spans, 'execute_tool verify');
    expect(verify).toMatchObject({ attributes: { 'gen_ai.agent.name': 'updraft', 'updraft.verify.command': 'npm test', 'updraft.tool.exit_code': 0 } });
    expect(one(spans, 'invoke_workflow verify').attributes['updraft.verify.result']).toBe('passed');

    // Content is not recorded unless asked for.
    for (const s of spans) {
      for (const k of ['gen_ai.input.messages', 'gen_ai.output.messages', 'gen_ai.tool.call.arguments', 'gen_ai.tool.call.result']) expect(s.attributes[k], `${s.name} ${k}`).toBeUndefined();
    }
    expect(out).toMatchObject({ spans: spans.length, exported: spans.length, failed: 0 });
    expect(out.runs).toEqual([expect.objectContaining({ runId: 'run_1', kind: 'implement', agent: 'claude-opus', chats: 2, tools: 1, inputTokens: 4000, outputTokens: 680 })]);
    // The prompt cache's share of the input, per run and for the job (part of inputTokens, not added to it).
    expect(out.runs[0]).toMatchObject({ cachedInputTokens: CLAUDE_CACHED, usage: { inputTokens: 4000, cachedInputTokens: CLAUDE_CACHED } });
    expect(out.totals).toMatchObject({ inputTokens: 4000, cachedInputTokens: CLAUDE_CACHED });
  });

  it('records content when asked, redacted and cut to size', async () => {
    const key = 'sk-ant-api03-THISISASECRETVALUE0123456789';
    const t = setup({ captureContent: true, keys: [key] });
    fs.mkdirSync(path.join(t.runsDir, 'run_1'), { recursive: true });
    fs.writeFileSync(path.join(t.runsDir, 'run_1', 'prompt.md'), 'Implement issue #7.');
    await t.step('run_1', `${header()}\n`, 0);
    await t.step('run_1', claude.stream(claude.assistantToolUse('toolu_1', `echo ${key}`)), 1000);
    await t.step('run_1', claude.stream(claude.toolResult('toolu_1', 'x'.repeat(MAX_ATTRIBUTE_CHARS + 50))), 1000);
    await t.step('run_1', claude.stream(claude.assistantText('done'), claude.success('Added it.')), 1000);
    await t.step('run_1', '---- end of agent output ----\noutcome: succeeded\n', 10);
    await t.tracer.stop({ outcome: 'succeeded' });
    const spans = t.exporter.spans;
    const tool = one(spans, 'execute_tool Bash');
    expect(tool.attributes['gen_ai.tool.call.arguments']).toBe('{"command":"echo [redacted]"}');
    expect(tool.attributes['gen_ai.tool.call.result']).toMatch(/… \[50 more characters\]$/);
    const agent = one(spans, 'invoke_agent implement / claude-opus');
    expect(JSON.parse(agent.attributes['gen_ai.input.messages'])).toEqual([{ role: 'user', parts: [{ type: 'text', content: 'Implement issue #7.' }] }]);
    expect(JSON.parse(agent.attributes['gen_ai.output.messages'])[0].parts[0].content).toBe('Added it.');
    const [, second] = byName(spans, 'chat claude-sonnet-4-5');
    expect(JSON.parse(second.attributes['gen_ai.input.messages'])[0]).toMatchObject({ role: 'tool', parts: [{ type: 'tool_call_response', id: 'toolu_1' }] });
    expect(JSON.parse(second.attributes['gen_ai.output.messages'])).toEqual([{ role: 'assistant', parts: [{ type: 'text', content: 'done' }], finish_reason: 'stop' }]);
    expect(JSON.stringify(spans)).not.toContain(key);
  });

  it('gives a subagent its own invoke_agent span and name, under the tool call that started it', async () => {
    const t = setup();
    const task = {
      type: 'assistant',
      parent_tool_use_id: null,
      message: { id: 'msg_task', model: 'claude-sonnet-4-5', content: [{ type: 'tool_use', id: 'toolu_task', name: 'Task', input: { subagent_type: 'Explore', description: 'find the theme code', prompt: 'look' } }], stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 } },
    };
    await t.step('run_1', `${header()}\n`, 0);
    await t.step('run_1', claude.stream(task), 1000);
    await t.step('run_1', claude.stream(claude.assistantText('found it in theme.ts', 'toolu_task')), 2000);
    await t.step('run_1', claude.stream({ ...claude.toolResult('toolu_task', 'theme.ts') }), 500);
    await t.step('run_1', '---- end of agent output ----\noutcome: succeeded\n', 10);
    await t.tracer.stop({ outcome: 'succeeded' });
    const spans = t.exporter.spans;
    const tool = one(spans, 'execute_tool Task');
    const sub = one(spans, 'invoke_agent implement / claude-opus / Explore');
    expect(sub.parentSpanId).toBe(tool.spanId);
    expect(sub.attributes['gen_ai.agent.name']).toBe('implement / claude-opus / Explore');
    const subChat = spans.find((s) => s.name.startsWith('chat') && s.parentSpanId === sub.spanId);
    expect(subChat.attributes['gen_ai.agent.name']).toBe('implement / claude-opus / Explore');
  });

  /** Every sent span's parent was sent too (or it is the root): no span hangs from nothing. */
  const expectCompleteAncestry = (spans) => {
    const ids = new Set(spans.map((s) => s.spanId));
    const orphans = spans.filter((s) => s.parentSpanId && !ids.has(s.parentSpanId)).map((s) => s.name);
    expect(orphans).toEqual([]);
    expect(spans.filter((s) => !s.parentSpanId).map((s) => s.name)).toEqual(['invoke_workflow updraft']);
  };
  const taskCall = (id, type = 'Explore') => ({
    type: 'assistant',
    parent_tool_use_id: null,
    message: { id: `msg_${id}`, model: 'claude-sonnet-4-5', content: [{ type: 'tool_use', id, name: 'Task', input: { subagent_type: type, description: 'look', prompt: 'look' } }], stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 } },
  });

  it('sends a subagent and the Task call that started it past the span cap, so its spans keep their whole ancestry', async () => {
    const t = setup({ limits: { spansPerRun: 3 } });
    await t.step('run_1', `${header()}\n`, 0);
    for (let i = 0; i < 5; i++) {
      await t.step('run_1', claude.stream(claude.assistantToolUse(`toolu_${i}`, 'ls')), 100);
      await t.step('run_1', claude.stream(claude.toolResult(`toolu_${i}`, 'ok')), 100);
    }
    await t.step('run_1', claude.stream(taskCall('toolu_task')), 100);
    await t.step('run_1', claude.stream(claude.assistantText('found it', 'toolu_task')), 100);
    await t.step('run_1', claude.stream(claude.toolResult('toolu_task', 'theme.ts')), 100);
    await t.step('run_1', '---- end of agent output ----\noutcome: succeeded\n', 10);
    await t.tracer.stop({ outcome: 'succeeded' });
    const spans = t.exporter.spans;
    const tool = one(spans, 'execute_tool Task');
    const sub = one(spans, 'invoke_agent implement / claude-opus / Explore');
    const agent = one(spans, 'invoke_agent implement / claude-opus');
    expect(sub.parentSpanId).toBe(tool.spanId);
    expect(byName(spans, 'execute_tool ls').length).toBeLessThan(5);
    const p = t.exporter.priority;
    expect([p.get(one(spans, 'invoke_workflow updraft').spanId), p.get(agent.spanId), p.get(sub.spanId), p.get(tool.spanId)]).toEqual(['top', 'top', 'parent', 'parent']);
    expectCompleteAncestry(spans);
  });

  it('gives subagents past the per-run budget no span of their own: their spans hang from the agent span', async () => {
    const t = setup({ limits: { subagentsPerRun: 1 } });
    await t.step('run_1', `${header()}\n`, 0);
    for (const id of ['toolu_a', 'toolu_b']) {
      await t.step('run_1', claude.stream(taskCall(id, id === 'toolu_a' ? 'Explore' : 'Plan')), 100);
      await t.step('run_1', claude.stream(claude.assistantText('done', id)), 100);
      await t.step('run_1', claude.stream(claude.toolResult(id, 'ok')), 100);
    }
    await t.step('run_1', '---- end of agent output ----\noutcome: succeeded\n', 10);
    await t.tracer.stop({ outcome: 'succeeded' });
    const spans = t.exporter.spans;
    const agent = one(spans, 'invoke_agent implement / claude-opus');
    one(spans, 'invoke_agent implement / claude-opus / Explore');
    expect(byName(spans, 'invoke_agent implement / claude-opus / Plan')).toHaveLength(0);
    const planChat = spans.find((s) => s.name.startsWith('chat') && s.attributes['gen_ai.agent.name'] === 'implement / claude-opus / Plan');
    expect(planChat.parentSpanId).toBe(agent.spanId);
    // Only the budgeted subagent's Task call jumps the queue.
    const tasks = byName(spans, 'execute_tool Task');
    expect(tasks.filter((s) => t.exporter.priority.get(s.spanId) === 'parent')).toHaveLength(1);
    expectCompleteAncestry(spans);
  });

  it('names an Updraft MCP exec call by its shell operation and counts it like native Bash', async () => {
    const t = setup();
    const mcp = (id, command) => {
      const ev = claude.assistantToolUse(id, command);
      ev.message.content[0].name = 'mcp__updraft__exec';
      return ev;
    };
    const other = claude.assistantToolUse('toolu_3', 'whatever');
    other.message.content[0].name = 'mcp__github__search';
    const failing = claude.toolResult('toolu_2', 'Tests  1 failed | 4 passed (5)\nexit=1');
    await t.step('run_1', `${header()}\n`, 0);
    await t.step('run_1', claude.stream(claude.init(), mcp('toolu_1', 'git status --porcelain secret-path'), claude.toolResult('toolu_1', 'ok\nexit=0')), 500);
    await t.step('run_1', claude.stream(mcp('toolu_2', 'npm test'), failing), 500);
    await t.step('run_1', claude.stream(mcp('toolu_4', 'grep -r TOKEN=abc . | sed s/a/b/; ./mystery --key=sk-123; cat /etc/x'), claude.toolResult('toolu_4', 'x')), 500);
    await t.step('run_1', claude.stream(mcp('toolu_5', 'echo $(whoami)'), claude.toolResult('toolu_5', 'x')), 500);
    await t.step('run_1', claude.stream(other, claude.toolResult('toolu_3', 'x')), 500);
    await t.tracer.stop({ outcome: 'succeeded' });
    const spans = t.exporter.spans;
    const status = one(spans, 'execute_tool git status');
    expect(status.attributes).toMatchObject({ 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'mcp__updraft__exec', 'gen_ai.tool.call.id': 'toolu_1', 'gen_ai.tool.type': 'extension', 'updraft.tool.category': 'git', 'updraft.tool.exit_code': 0 });
    expect(one(spans, 'execute_tool npm test').attributes).toMatchObject({ 'updraft.tool.category': 'test', 'updraft.tool.exit_code': 1, 'updraft.test.failed': 1, 'updraft.test.passed': 4 });
    expect(one(spans, 'execute_tool grep / sed / cat')).toBeTruthy();
    expect(one(spans, 'execute_tool mcp__updraft__exec').attributes['gen_ai.tool.call.id']).toBe('toolu_5');
    expect(one(spans, 'execute_tool mcp__github__search').attributes['updraft.tool.category']).toBe('mcp');
    for (const s of spans) expect(s.name).not.toMatch(/secret|TOKEN|sk-123|mystery|etc/);
    const agent = one(spans, 'invoke_agent implement / claude-opus');
    expect(agent.attributes['updraft.agent.test_runs']).toBe(1);
    expect(agent.attributes['updraft.agent.test_runs_failed']).toBe(1);
  });

  it('marks failures: a tool error, a failed run, a failed verify command', async () => {
    const t = setup();
    const err = claude.toolResult('toolu_1', 'command not found');
    err.message.content[0].is_error = true;
    await t.step('run_1', `${header()}\n`, 0);
    await t.step('run_1', claude.stream(claude.assistantToolUse('toolu_1', 'nmp test'), err, claude.errorResult('error_max_turns')), 1000);
    await t.step('run_1', '---- end of agent output ----\n---- verification (x) ----\n---- verify 1/1: npm test ----\nexit: code 1 after 3s\n---- end of verification: failed ----\noutcome: failed\n', 1000);
    await t.tracer.stop({ outcome: 'failed' });
    const spans = t.exporter.spans;
    expect(one(spans, 'execute_tool Bash')).toMatchObject({ error: true, attributes: { 'error.type': 'tool_error' } });
    expect(one(spans, 'invoke_agent implement / claude-opus')).toMatchObject({ error: true, attributes: { 'error.type': 'error_max_turns' } });
    expect(one(spans, 'execute_tool verify')).toMatchObject({ error: true, attributes: { 'error.type': 'exit_code', 'updraft.tool.exit_code': 1 } });
    expect(one(spans, 'invoke_workflow updraft')).toMatchObject({ error: true, attributes: { 'error.type': 'failed' } });
  });
});

describe('agent telemetry: quality counts of the last verification', () => {
  const body = `${claude.stream(claude.assistantText('done'))}---- end of agent output ----\n`;
  const verification = (...commands) => [
    '---- verification (run by the worker) ----',
    ...commands.flatMap(([command, output, code], i) => [`---- verify ${i + 1}/${commands.length}: ${command} ----`, ...output, `exit: code ${code} after 1s`]),
    `---- end of verification: ${commands.some(([, , code]) => code) ? 'failed' : 'passed'} ----`,
    'outcome: succeeded',
    '',
  ].join('\n');

  it("keeps each run's last verification as counts, and the job's quality is the last run's", async () => {
    const t = setup();
    await t.step('run_1', `${header()}\n${body}${verification(
      ['npm run lint', ['✖ 5 problems (1 error, 4 warnings)'], 1],
      ['npm test', [' FAIL  src/a.test.ts > a > b', '      Tests  1 failed | 11 passed (12)'], 1],
    )}`, 1000);
    await t.step('run_2', `${header({ runId: 'run_2', kind: 'revision' })}\n${body}${verification(
      ['npm run typecheck', ['Found 2 errors in 1 file.'], 1],
      ['npm test', ['      Tests  12 passed | 1 skipped (13)'], 0],
      ['npm run test:e2e', ['      Tests  3 passed (3)'], 0],
    )}`, 1000);
    await t.step('run_3', `${header({ runId: 'run_3', kind: 'review' })}\n${body}outcome: succeeded\n`, 1000);
    const out = await t.tracer.stop({ outcome: 'succeeded' });
    expect(out.runs.map((r) => r.verify)).toEqual([
      { tests: { passed: 11, failed: 1, skipped: 0, total: 12 }, checks: { errors: 1, warnings: 4 } },
      { tests: { passed: 15, failed: 0, skipped: 1, total: 16 }, checks: { errors: 2, warnings: 0 } },
      undefined,
    ]);
    // Counts only: no test names.
    expect(JSON.stringify(out.runs)).not.toContain('src/a.test.ts');
    expect(qualityOf({ telemetry: out })).toEqual({ tests: { passed: 15, failed: 0, skipped: 1, total: 16 }, checks: { errors: 2, warnings: 0 } });
  });

  it('leaves out what the last verification did not report, and is nothing for a job without one', async () => {
    const t = setup();
    await t.step('run_1', `${header()}\n${body}${verification(['npm test', ['      Tests  2 passed (2)'], 0])}`, 1000);
    await t.step('run_2', `${header({ runId: 'run_2', kind: 'revision' })}\n${body}${verification(['make build', ['built'], 0])}`, 1000);
    const out = await t.tracer.stop({ outcome: 'succeeded' });
    expect(out.runs.map((r) => r.verify)).toEqual([{ tests: { passed: 2, failed: 0, skipped: 0, total: 2 } }, {}]);
    expect(qualityOf({ telemetry: out })).toBeUndefined();
    expect(qualityOf({})).toBeUndefined();
  });
});

describe('agent telemetry: role-qualified agent lanes', () => {
  it('separates implement, review, revision and CI repair of one profile, down to chat and tool spans', async () => {
    const t = setup();
    const body = `${claude.stream(claude.assistantText('done'))}---- end of agent output ----\noutcome: succeeded\n`;
    await t.step('run_1', `${header()}\n${body}`, 1000);
    await t.step('run_2', `${header({ runId: 'run_2', kind: 'review' })}\n${body}`, 1000);
    await t.step('run_3', `${header({ runId: 'run_3', kind: 'revision' })}\n${body}`, 1000);
    await t.step('run_4', `${header({ runId: 'run_4', kind: 'revision' }).replace('(updraft_review)', '(ci_failure)')}\n${body}`, 1000);
    await t.tracer.stop({ outcome: 'succeeded' });
    const spans = t.exporter.spans;
    for (const [name, role, detail, kind] of [
      ['implement / claude-opus', 'coding', 'implement', 'implement'],
      ['review / claude-opus', 'reviewing', 'review', 'review'],
      ['revision / claude-opus', 'coding', 'revision', 'revision'],
      ['ci_repair / claude-opus', 'coding', 'ci_repair', 'revision'],
    ]) {
      const agent = one(spans, `invoke_agent ${name}`);
      expect(agent.attributes).toMatchObject({ 'gen_ai.agent.name': name, 'updraft.agent.profile': 'claude-opus', 'updraft.agent.role': role, 'updraft.agent.role.detail': detail, 'updraft.job.kind': kind });
      const children = spans.filter((s) => s.parentSpanId === agent.spanId);
      expect(children.length).toBeGreaterThan(0);
      for (const c of children) expect(c.attributes['gen_ai.agent.name']).toBe(name);
    }
    // Updraft's own spans stay on its lane, with no agent role.
    const root = spans.find((s) => s.name.startsWith('invoke_workflow'));
    expect(root.attributes['gen_ai.agent.name']).toBe('updraft');
    expect(root.attributes['updraft.agent.role']).toBeUndefined();
  });
});

describe('agent telemetry: role attribution edge cases', () => {
  const body = `${claude.stream(claude.assistantText('done'))}---- end of agent output ----\noutcome: succeeded\n`;
  const task = {
    type: 'assistant',
    parent_tool_use_id: null,
    message: { id: 'msg_task', model: 'claude-sonnet-4-5', content: [{ type: 'tool_use', id: 'toolu_task', name: 'Task', input: { subagent_type: 'Explore', description: 'look around', prompt: 'look' } }], stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 } },
  };

  it('keeps the role on spans and names with capture content on, and never puts prompt text in a name', async () => {
    const t = setup({ captureContent: true });
    await t.step('run_1', `${header({ kind: 'review' })}\n${body}`, 1000);
    await t.tracer.stop({ outcome: 'succeeded' });
    const spans = t.exporter.spans;
    const agent = one(spans, 'invoke_agent review / claude-opus');
    expect(agent.attributes).toMatchObject({ 'gen_ai.agent.name': 'review / claude-opus', 'updraft.agent.profile': 'claude-opus', 'updraft.agent.role': 'reviewing', 'updraft.job.kind': 'review' });
    const chats = spans.filter((s) => s.name.startsWith('chat'));
    expect(chats).toHaveLength(1);
    expect(chats[0].attributes['gen_ai.agent.name']).toBe('review / claude-opus');
    expect(chats[0].attributes['gen_ai.input.messages'] ?? chats[0].attributes['gen_ai.output.messages']).toBeDefined();
    // One agent span per run: nothing is duplicated.
    expect(spans.filter((s) => s.name.startsWith('invoke_agent'))).toHaveLength(1);
    for (const s of spans) if (s.name.startsWith('invoke_agent')) expect(s.name).not.toContain('done');
  });

  it('does not guess a reviewer from a legacy header with no kind, and never labels it reviewing', async () => {
    const t = setup();
    const legacy = ['updraft run run_1', 'job: job_ev9001 (attempt 1)', 'repository: octo/widgets (id 42)', 'issue: #7 Title', 'agent: claude-opus (adapter claude)', '', '---- agent output (stdout and stderr) ----'].join('\n');
    await t.step('run_1', `${legacy}\n${body}`, 1000);
    await t.tracer.stop({ outcome: 'succeeded' });
    const agent = t.exporter.spans.find((s) => s.name.startsWith('invoke_agent'));
    expect(agent.attributes['updraft.agent.role']).toBe('coding');
    expect(agent.attributes['updraft.agent.role']).not.toBe('reviewing');
    expect(agent.name).not.toMatch(/review/);
  });

  it('gives a Claude subagent the role of its parent run, for review and revision', async () => {
    const t = setup();
    for (const [run, kind] of [['run_1', 'review'], ['run_2', 'revision']]) {
      await t.step(run, `${header({ runId: run, kind })}\n`, 0);
      await t.step(run, claude.stream(task), 1000);
      await t.step(run, claude.stream(claude.assistantText('found it', 'toolu_task')), 1000);
      await t.step(run, claude.stream(claude.toolResult('toolu_task', 'ok')), 500);
      await t.step(run, '---- end of agent output ----\noutcome: succeeded\n', 10);
    }
    await t.tracer.stop({ outcome: 'succeeded' });
    const spans = t.exporter.spans;
    for (const [kind, role] of [['review', 'reviewing'], ['revision', 'coding']]) {
      const sub = one(spans, `invoke_agent ${kind} / claude-opus / Explore`);
      expect(sub.attributes).toMatchObject({ 'gen_ai.agent.name': `${kind} / claude-opus / Explore`, 'updraft.agent.profile': 'claude-opus', 'updraft.agent.role': role, 'updraft.job.kind': kind });
      const subChat = spans.find((s) => s.name.startsWith('chat') && s.parentSpanId === sub.spanId);
      expect(subChat.attributes['gen_ai.agent.name']).toBe(`${kind} / claude-opus / Explore`);
    }
  });

  it('keeps updraft.job.kind as revision for a CI repair, whose lane is ci_repair', async () => {
    const t = setup();
    await t.step('run_1', `${header({ kind: 'revision' }).replace('(updraft_review)', '(ci_failure)')}\n${body}`, 1000);
    await t.tracer.stop({ outcome: 'succeeded' });
    const agent = one(t.exporter.spans, 'invoke_agent ci_repair / claude-opus');
    expect(agent.attributes).toMatchObject({ 'updraft.job.kind': 'revision', 'updraft.agent.role': 'coding', 'updraft.agent.role.detail': 'ci_repair' });
  });

  it('attributes a mixed Claude and Codex loop to the right lane, each with its own profile', async () => {
    const t = setup();
    await t.step('run_1', `${header({ agent: 'codex', adapter: 'codex', model: 'gpt-5-codex' })}\n`, 0);
    await t.step('run_1', codex.stream(codex.threadStarted(), codex.turnStarted()), 100);
    await t.step('run_1', codex.stream(codex.agentMessage('item_1', 'implemented'), codex.turnCompleted()), 1000);
    await t.step('run_1', '---- end of agent output ----\noutcome: succeeded\n', 10);
    await t.step('run_2', `${header({ runId: 'run_2', kind: 'review' })}\n${body}`, 1000);
    await t.tracer.stop({ outcome: 'succeeded' });
    const spans = t.exporter.spans;
    expect(one(spans, 'invoke_agent implement / codex').attributes).toMatchObject({ 'updraft.agent.role': 'coding', 'gen_ai.provider.name': 'openai', 'updraft.agent.profile': 'codex' });
    expect(one(spans, 'invoke_agent review / claude-opus').attributes).toMatchObject({ 'updraft.agent.role': 'reviewing', 'updraft.agent.profile': 'claude-opus' });
    const codexChat = one(spans, 'chat gpt-5-codex');
    expect(codexChat.attributes['gen_ai.agent.name']).toBe('implement / codex');
  });
});

describe('agent telemetry: Codex and the review loop', () => {
  it('reads codex exec --json, and puts the review and the revision in the same conversation', async () => {
    const t = setup();
    await t.step('run_1', `${header()}\n${claude.stream(claude.assistantText('done'), claude.success('ok'))}---- end of agent output ----\noutcome: succeeded\n`, 2000);
    const run2 = header({ runId: 'run_2', kind: 'review', agent: 'codex', adapter: 'codex', model: 'gpt-5-codex' });
    await t.step('run_2', `${run2}\n`, 0);
    await t.step('run_2', codex.stream(codex.threadStarted(), codex.turnStarted()), 100);
    await t.step('run_2', codex.stream({ type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: 'git diff', status: 'in_progress' } }), 1500);
    await t.step('run_2', codex.stream(codex.command('item_1', 'git diff', 'diff --git ...')), 2500);
    await t.step('run_2', codex.stream(codex.agentMessage('item_2', 'UPDRAFT-VERDICT: changes-requested'), codex.turnCompleted()), 4000);
    await t.step('run_2', '---- end of agent output ----\noutcome: succeeded\n', 10);
    await t.step('run_3', `${header({ runId: 'run_3', kind: 'revision' })}\n${claude.stream(claude.assistantText('fixed'))}---- end of agent output ----\noutcome: succeeded\n`, 3000);
    const out = await t.tracer.stop({ outcome: 'succeeded' });
    const spans = t.exporter.spans;

    const review = one(spans, 'invoke_agent review / codex');
    expect(review.attributes).toMatchObject({ 'gen_ai.provider.name': 'openai', 'updraft.job.kind': 'review', 'gen_ai.agent.id': codex.THREAD, 'updraft.pull_request': 100 });
    const turn = one(spans, 'chat gpt-5-codex');
    expect(turn.parentSpanId).toBe(review.spanId);
    // OpenAI's input count already includes the cached tokens.
    expect(turn.attributes).toMatchObject({ 'gen_ai.usage.input_tokens': 24763, 'gen_ai.usage.cache_read.input_tokens': 24448, 'gen_ai.usage.output_tokens': 122, 'gen_ai.response.finish_reasons': ['tool_call'] });
    expect(out.runs.find((r) => r.runId === 'run_2')).toMatchObject({ cachedInputTokens: 24448, usage: { cachedInputTokens: 24448 } });
    const shell = one(spans, 'execute_tool shell');
    expect(shell.end - shell.start).toBe(2500);
    expect(shell.attributes['updraft.tool.exit_code']).toBe(0);

    expect(byName(spans, 'invoke_agent implement / claude-opus')).toHaveLength(1);
    const revision = one(spans, 'invoke_agent revision / claude-opus');
    expect(revision.attributes).toMatchObject({ 'updraft.job.kind': 'revision', 'updraft.agent.role': 'coding', 'updraft.agent.role.detail': 'revision', 'updraft.agent.profile': 'claude-opus' });
    expect(review.attributes).toMatchObject({ 'gen_ai.agent.name': 'review / codex', 'updraft.agent.role': 'reviewing', 'updraft.agent.profile': 'codex' });
    expect(turn.attributes['gen_ai.agent.name']).toBe('review / codex');
    expect(shell.attributes['gen_ai.agent.name']).toBe('review / codex');
    expect(out.conversationIds).toEqual(['octo/widgets#7']);
    expect(out.runs.map((r) => r.kind)).toEqual(['implement', 'review', 'revision']);
    // The agents that ran, whose keys the job used.
    expect(out.adapters).toEqual(['claude', 'codex']);
  });

  it('leaves cached input tokens unknown, per run and for the job, when a run reports none', async () => {
    const codexRun = async (t, runId, usage) => {
      await t.step(runId, `${header({ runId, kind: 'review', agent: 'codex', adapter: 'codex', model: 'gpt-5-codex' })}\n`, 0);
      await t.step(runId, codex.stream(codex.threadStarted(), codex.turnStarted()), 100);
      await t.step(runId, codex.stream(codex.agentMessage('item_1', 'ok'), codex.turnCompleted(usage)), 1000);
      await t.step(runId, '---- end of agent output ----\noutcome: succeeded\n', 10);
    };
    // No run says how much came from the cache: no zero is made up.
    const none = setup();
    await codexRun(none, 'run_1', { cached_input_tokens: undefined });
    const unknown = await none.tracer.stop({ outcome: 'succeeded' });
    expect(unknown.runs[0].cachedInputTokens).toBeNull();
    expect(unknown.runs[0].usage.cachedInputTokens).toBeUndefined();
    expect(unknown.totals).not.toHaveProperty('cachedInputTokens');
    expect(unknown.totals.inputTokens).toBe(24763);

    // One run reported, one did not: a sum over the one would read as the job's.
    const partial = setup();
    await codexRun(partial, 'run_1', {});
    await codexRun(partial, 'run_2', { cached_input_tokens: undefined });
    const out = await partial.tracer.stop({ outcome: 'succeeded' });
    expect(out.runs.find((r) => r.runId === 'run_1').cachedInputTokens).toBe(24448);
    expect(out.totals).not.toHaveProperty('cachedInputTokens');
  });

  it('times a line by when it was written, across polls, and ignores what is not a run', async () => {
    const t = setup();
    fs.mkdirSync(path.join(t.runsDir, '..weird name'), { recursive: true });
    await t.step('run_1', `${header()}\n`, 0);
    // Half a line now, the rest later: it is read whole, and timed when complete.
    const line = JSON.stringify(claude.assistantText('hi'));
    await t.step('run_1', line.slice(0, 20), 1000);
    await t.step('run_1', `${line.slice(20)}\n`, 1000);
    await t.step('run_1', '---- end of agent output ----\n', 1000);
    await t.tracer.stop({ outcome: 'succeeded' });
    const chat = t.exporter.spans.find((s) => s.name.startsWith('chat'));
    expect(chat.end - chat.start).toBe(2000);
    expect(t.tracer.stats.runs).toBe(1);
  });

  it("sends the job's span and its runner steps when no agent ran, a failed step marked", async () => {
    const t = setup();
    const at = t.clock.t;
    const out = await t.tracer.stop({ outcome: 'runner_error', deliveryId: 'd-9', steps: [{ name: 'isolation', start: at - 5000, end: at - 4000 }, { name: 'restore_state', start: at - 4000, end: at - 3000, error: 'state object unreadable' }] });
    const spans = t.exporter.spans;
    const root = one(spans, 'invoke_workflow updraft');
    expect(root).toMatchObject({ error: true, attributes: { 'gen_ai.conversation.id': 'delivery/d-9', 'updraft.job.outcome': 'runner_error', 'updraft.runs': 0 } });
    expect(one(spans, 'runner restore_state')).toMatchObject({ parentSpanId: root.spanId, error: true, errorMessage: 'state object unreadable' });
    expect(one(spans, 'runner isolation').error).toBe(false);
    expect(out.spans).toBe(3);
    // The finish names the conversation the spans went in, and links the failed step.
    expect(out.conversationId).toBe('delivery/d-9');
    expect(out.marks.map(withoutTiming)).toEqual([{ kind: 'step_failed', spanId: one(spans, 'runner restore_state').spanId, step: 'runner_restore_state' }]);
  });

  it('sends nothing for a job that ran no agent', async () => {
    const t = setup();
    const out = await t.tracer.stop({ outcome: 'succeeded' });
    expect(t.exporter.spans).toEqual([]);
    expect(out.spans).toBe(0);
  });
});

describe('agent telemetry: structural detail, without content', () => {
  const ready = ['source clone: /src/widgets', 'remote: origin (https://github.com/octo/widgets.git)', 'base: main at 0123456789abcdef0123456789abcdef01234567', 'branch: updraft/7-dark-mode', 'checkout: /work/tree', 'timeout: 30 min'].join('\n');

  it('records the preparation, what each tool was about, the run summary and the publication', async () => {
    const t = setup();
    await t.step('run_1', `${header().replace('\n---- agent output (stdout and stderr) ----', '')}\n`, 0);
    await t.step('run_1', `${ready}\n---- agent output (stdout and stderr) ----\n`, 7000);
    const edit = { type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_e', model: 'claude-sonnet-4-5', content: [{ type: 'tool_use', id: 'toolu_e', name: 'Edit', input: { file_path: '/work/tree/src/theme.ts', old_string: 'SECRET-OLD', new_string: 'SECRET-NEW\nmore' } }], stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 } } };
    const todo = { type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_t', model: 'claude-sonnet-4-5', content: [{ type: 'tool_use', id: 'toolu_t', name: 'TodoWrite', input: { todos: [{ content: 'PLAN-ITEM', status: 'in_progress' }, { content: 'x', status: 'pending' }] } }], stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 } } };
    const testFail = claude.toolResult('toolu_1', 'Exit code 1\n FAIL  src/theme.test.ts > theme > toggles\n      Tests  1 failed | 4 passed (5)\n');
    testFail.message.content[0].is_error = true;
    await t.step('run_1', claude.stream(claude.init('/work/tree'), todo, claude.toolResult('toolu_t', 'ok')), 500);
    await t.step('run_1', claude.stream(edit, claude.toolResult('toolu_e', 'edited')), 1000);
    await t.step('run_1', claude.stream({ type: 'system', subtype: 'compact_boundary', session_id: claude.SESSION, compact_metadata: { trigger: 'auto', pre_tokens: 155000 } }), 100);
    await t.step('run_1', claude.stream(claude.assistantToolUse('toolu_1', 'npm test'), testFail), 3000);
    await t.step(
      'run_1',
      claude.stream(
        claude.assistantText('done'),
        claude.success('ok', { permission_denials: [{ tool_name: 'WebFetch', tool_use_id: 'x', tool_input: {} }], modelUsage: { 'claude-sonnet-4-5': { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 900, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0.42 } } }),
      ),
      1000,
    );
    await t.step('run_1', '---- end of agent output ----\nexit: code 0 after 12s\n', 100);
    await t.step(
      'run_1',
      [
        '',
        '---- verification (run by the worker: 1 command(s), 10 min in total) ----',
        '---- verify 1/1: npm test ----',
        'command: ["npm","test"]',
        ' FAIL  src/theme.test.ts > theme > persists',
        '      Tests  1 failed | 11 passed (12)',
        'exit: code 1 after 6s',
        '---- end of verification: failed ----',
        '',
        'summary:',
        '  branch: updraft/7-dark-mode (base 0123456789ab)',
        '  commits since base: 2',
        '  changed files (git diff --stat 0123456789ab, committed and uncommitted): 2',
        '  src/theme.ts      | 10 ++++++----',
        '  src/theme.test.ts | 20 ++++++++++++++++++++',
        '  2 files changed, 26 insertions(+), 4 deletions(-)',
        '  untracked files: 0',
        '  last agent output:',
        '  | src/fake.ts | 99 +++',
        '',
        'outcome: succeeded',
        'publication: attempt 1 (auto) at 2026-11-21T10:01:00.000Z',
        'publication: pushing updraft/7-dark-mode (abcdef012345, 2 commit(s)) to origin (https://github.com/octo/widgets.git)',
        'publication: opened draft PR #100: https://github.com/octo/widgets/pull/100',
        '',
      ].join('\n'),
      6000,
    );
    await t.tracer.stop({ outcome: 'succeeded', steps: [{ name: 'isolation', start: t.clock.t - 60_000, end: t.clock.t - 59_000 }] });
    const spans = t.exporter.spans;

    const prepare = one(spans, 'updraft prepare');
    expect(prepare.end - prepare.start).toBe(7000);
    expect(prepare.attributes).toMatchObject({ 'gen_ai.agent.name': 'updraft', 'updraft.base.branch': 'main', 'updraft.branch': 'updraft/7-dark-mode', 'updraft.agent.timeout_minutes': 30, 'updraft.job.attempt': 1 });

    expect(one(spans, 'execute_tool Edit').attributes).toMatchObject({ 'updraft.tool.file.path': 'src/theme.ts', 'updraft.tool.category': 'edit', 'updraft.tool.lines_added': 2, 'updraft.tool.lines_removed': 1 });
    expect(one(spans, 'execute_tool Bash').attributes).toMatchObject({ 'updraft.tool.command.program': 'npm', 'updraft.tool.category': 'test', 'updraft.tool.exit_code': 1, 'updraft.test.failed': 1, 'updraft.test.passed': 4, 'updraft.test.failed_tests': ['src/theme.test.ts > theme > toggles'] });

    const agent = one(spans, 'invoke_agent implement / claude-opus');
    expect(agent.attributes).toMatchObject({
      'updraft.agent.cli_version': '2.1.289',
      'updraft.agent.permission_mode': 'bypassPermissions',
      'updraft.agent.duration_ms': 95000,
      'updraft.agent.api_duration_ms': 61000,
      'updraft.agent.permission_denials': 1,
      'updraft.agent.permission_denied_tools': ['WebFetch'],
      'updraft.agent.models': ['claude-sonnet-4-5'],
      'updraft.agent.compactions': 1,
      'updraft.agent.exit_code': 0,
      'updraft.change.commits': 2,
      'updraft.change.files': 2,
      'updraft.change.insertions': 26,
      'updraft.change.deletions': 4,
      'updraft.change.test_files': 1,
      'updraft.change.test_lines': 20,
      'updraft.change.source_lines': 10,
      'updraft.change.paths': ['src/theme.ts', 'src/theme.test.ts'],
    });
    const names = agent.events.map((e) => e.name);
    expect(names).toEqual(expect.arrayContaining(['todo.update', 'compaction', 'model_usage']));
    expect(agent.events.find((e) => e.name === 'compaction').attributes).toMatchObject({ 'updraft.compaction.trigger': 'auto', 'updraft.compaction.pre_tokens': 155000 });
    expect(agent.events.find((e) => e.name === 'model_usage').attributes).toMatchObject({ 'gen_ai.response.model': 'claude-sonnet-4-5', 'updraft.usage.cost_usd': 0.42 });

    const verify = one(spans, 'execute_tool verify');
    expect(verify.attributes).toMatchObject({ 'updraft.test.framework': 'vitest', 'updraft.test.failed': 1, 'updraft.test.passed': 11, 'updraft.test.failed_tests': ['src/theme.test.ts > theme > persists'], 'updraft.verify.output_lines': 2 });
    expect(one(spans, 'invoke_workflow verify').attributes).toMatchObject({ 'updraft.test.failed': 1, 'updraft.test.passed': 11 });

    const publish = one(spans, 'updraft publish');
    expect(publish.attributes).toMatchObject({ 'updraft.step.attempt': 1, 'updraft.push.commits': 2, 'updraft.pull_request': 100, 'updraft.pull_request.draft': true });
    expect(publish.events.map((e) => e.name)).toEqual(['attempt', 'push', 'pull_request.opened']);

    const runner = one(spans, 'runner isolation');
    const root = one(spans, 'invoke_workflow updraft');
    expect(runner.parentSpanId).toBe(root.spanId);
    expect(root.attributes).toMatchObject({ 'updraft.change.commits': 2, 'updraft.agent.reported_cost_usd': 0.4213, 'updraft.runs.kinds': ['implement'] });

    // Content stays out: the edit's text, the plan's items.
    const all = JSON.stringify(spans);
    for (const secret of ['SECRET-OLD', 'SECRET-NEW', 'PLAN-ITEM', 'src/fake.ts']) expect(all).not.toContain(secret);
  });

  it('records a review verdict and its findings count, and the review it posted', async () => {
    const t = setup();
    await t.step('run_1', `${header({ kind: 'review' })}\n`, 0);
    await t.step('run_1', claude.stream(claude.assistantText('UPDRAFT-VERDICT: changes-requested'), claude.success('ok')), 1000);
    await t.step(
      'run_1',
      [
        '---- end of agent output ----',
        'review verdict for abcdef0123456789: changes-requested',
        'review findings count: 3',
        'outcome: succeeded',
        'review: attempt 1 at 2026-11-21T10:01:00.000Z: verdict changes-requested for abcdef012345 of pull request #100',
        'review: posted a comment review on pull request #100: https://github.com/octo/widgets/pull/100#r1',
        'review: verdict changes-requested: revision-queued',
        '',
      ].join('\n'),
      1000,
    );
    await t.tracer.stop({ outcome: 'succeeded' });
    const spans = t.exporter.spans;
    expect(one(spans, 'invoke_agent review / claude-opus').attributes).toMatchObject({ 'updraft.review.verdict': 'changes-requested', 'updraft.review.findings': 3 });
    expect(one(spans, 'updraft post_review').attributes).toMatchObject({ 'updraft.review.verdict': 'changes-requested', 'updraft.review.outcome': 'revision-queued' });
    expect(one(spans, 'invoke_workflow updraft').attributes).toMatchObject({ 'updraft.review.verdict': 'changes-requested', 'updraft.review.findings': 3, 'updraft.review.outcome': 'revision-queued' });
  });

  it('marks a preparation that failed, and the failure comment; the error text only with content', async () => {
    const quiet = setup();
    await quiet.step('run_1', `${header().replace('\n---- agent output (stdout and stderr) ----', '')}\n`, 0);
    await quiet.step('run_1', 'source clone: /src/widgets\nerror: could not prepare the worktree: fatal: private_fixture_value\noutcome: failed\nfailure comment: not posted: GitHub said private_fixture_value (retry later)\n', 2000);
    await quiet.tracer.stop({ outcome: 'failed' });
    expect(one(quiet.exporter.spans, 'updraft prepare')).toMatchObject({ error: true, attributes: { 'error.type': 'failed' } });
    expect(one(quiet.exporter.spans, 'updraft prepare').errorMessage).toBeUndefined();
    expect(one(quiet.exporter.spans, 'updraft failure_comment').events.map((e) => e.name)).toEqual(['not_posted']);
    expect(JSON.stringify(quiet.exporter.spans)).not.toContain('private_fixture_value');

    const t = setup({ captureContent: true });
    await t.step('run_1', `${header().replace('\n---- agent output (stdout and stderr) ----', '')}\n`, 0);
    await t.step('run_1', 'source clone: /src/widgets\nerror: could not prepare the worktree: fatal: bad object\noutcome: failed\nfailure comment: commented on issue #7: https://github.com/octo/widgets/issues/7#c1\n', 2000);
    await t.tracer.stop({ outcome: 'failed' });
    const spans = t.exporter.spans;
    expect(one(spans, 'updraft prepare')).toMatchObject({ error: true, errorMessage: 'could not prepare the worktree: fatal: bad object', attributes: { 'error.type': 'failed' } });
    expect(one(spans, 'updraft failure_comment').events.map((e) => e.name)).toEqual(['comment.posted']);
    expect(byName(spans, 'invoke_agent implement / claude-opus')).toHaveLength(0);
  });

  it('reads Codex commands, patches and todo lists', async () => {
    const t = setup();
    await t.step('run_1', `${header({ agent: 'codex', adapter: 'codex', model: 'gpt-5-codex' }).replace('\n---- agent output (stdout and stderr) ----', '')}\ncheckout: /work/tree\n---- agent output (stdout and stderr) ----\n`, 0);
    await t.step(
      'run_1',
      codex.stream(
        codex.threadStarted(),
        codex.turnStarted(),
        { type: 'item.updated', item: { id: 'todo_1', type: 'todo_list', items: [{ text: 'a', completed: true }, { text: 'b', completed: false }] } },
        codex.command('item_1', "bash -lc 'npx vitest run'", ' Tests  2 failed | 8 passed (10)\n', 1),
        codex.fileChange('item_2', '/work/tree/src/theme.test.ts'),
        codex.turnCompleted({ reasoning_output_tokens: 64 }),
      ),
      2000,
    );
    await t.step('run_1', '---- end of agent output ----\noutcome: succeeded\n', 10);
    await t.tracer.stop({ outcome: 'succeeded' });
    const spans = t.exporter.spans;
    expect(one(spans, 'execute_tool shell').attributes).toMatchObject({ 'updraft.tool.command.program': 'vitest', 'updraft.tool.category': 'test', 'updraft.test.failed': 2, 'updraft.tool.exit_code': 1 });
    expect(one(spans, 'execute_tool apply_patch').attributes).toMatchObject({ 'updraft.tool.file.path': 'src/theme.test.ts', 'updraft.tool.file.test': true, 'updraft.tool.category': 'edit' });
    expect(one(spans, 'chat gpt-5-codex').attributes['updraft.usage.reasoning_output_tokens']).toBe(64);
    expect(one(spans, 'invoke_agent implement / codex').events.find((e) => e.name === 'todo.update').attributes).toMatchObject({ 'updraft.todo.total': 2, 'updraft.todo.completed': 1 });
  });
});

describe('agent telemetry: how the agent worked', () => {
  const edit = (id, file) => ({ type: 'assistant', parent_tool_use_id: null, message: { id: `msg_${id}`, model: 'claude-sonnet-4-5', content: [{ type: 'tool_use', id, name: 'Edit', input: { file_path: `/work/tree/${file}`, old_string: 'a', new_string: 'b' } }], stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0 } } });
  const bash = (id, command) => ({ ...claude.assistantToolUse(id, command), message: { ...claude.assistantToolUse(id, command).message, id: `msg_${id}` } });
  const failedResult = (id, text) => {
    const r = claude.toolResult(id, text);
    r.message.content[0].is_error = true;
    return r;
  };

  it('times the first edit, test and green run, counts edit→test cycles and repeats, and splits the time', async () => {
    const t = setup();
    await t.step('run_1', `${header()}\n`, 0);
    await t.step('run_1', claude.stream(claude.init('/work/tree')), 1000);
    await t.step('run_1', claude.stream(bash('t0', 'ls src')), 2000); // model: 3s since the start
    await t.step('run_1', claude.stream(claude.toolResult('t0', 'a.ts')), 1000);
    await t.step('run_1', claude.stream(bash('t1', 'npm test')), 1000);
    await t.step('run_1', claude.stream(failedResult('t1', 'Exit code 1\n Tests  1 failed | 1 passed (2)')), 4000);
    await t.step('run_1', claude.stream(bash('t2', 'npm test')), 1000);
    await t.step('run_1', claude.stream(failedResult('t2', 'Exit code 1\n Tests  1 failed | 1 passed (2)')), 4000);
    for (const [i, id] of ['e1', 'e2', 'e3'].entries()) {
      await t.step('run_1', claude.stream(edit(id, 'src/theme.ts')), 1000);
      await t.step('run_1', claude.stream(claude.toolResult(id, 'ok')), 100 + i);
    }
    await t.step('run_1', claude.stream(bash('t3', 'npm test')), 1000);
    await t.step('run_1', claude.stream(claude.toolResult('t3', ' Tests  2 passed (2)')), 4000);
    await t.step('run_1', claude.stream(claude.assistantText('done'), claude.success('ok')), 1000);
    await t.step('run_1', '---- end of agent output ----\noutcome: succeeded\n', 0);
    await t.tracer.stop({ outcome: 'succeeded' });
    const agent = one(t.exporter.spans, 'invoke_agent implement / claude-opus');
    expect(agent.attributes).toMatchObject({
      'updraft.agent.tools.search': 1,
      'updraft.agent.tools.test': 3,
      'updraft.agent.tools.edit': 3,
      'updraft.agent.time_to_first_tool_ms': 3000,
      'updraft.agent.test_runs': 3,
      'updraft.agent.test_runs_failed': 2,
      'updraft.agent.test_runs_until_green': 3,
      // npm test, npm test with no edit between: one repeat; the third came after edits.
      'updraft.agent.repeated_commands': 1,
      'updraft.agent.edit_test_cycles': 1,
      'updraft.agent.files_edited': 1,
      'updraft.agent.max_edits_one_file': 3,
      'updraft.agent.hot_file': 'src/theme.ts',
      'updraft.agent.max_consecutive_tool_errors': 2,
      'updraft.agent.thrashing': false,
      'updraft.agent.peak_context_tokens': 2000,
    });
    const a = agent.attributes;
    expect(a['updraft.agent.time_to_first_edit_ms']).toBeGreaterThan(a['updraft.agent.time_to_first_test_ms']);
    expect(a['updraft.agent.time_to_first_green_ms']).toBe(agent.end - agent.start - 1000);
    expect(a['updraft.agent.model_ms'] + a['updraft.agent.tool_ms'] + a['updraft.agent.idle_ms']).toBe(agent.end - agent.start);
    const chats = t.exporter.spans.filter((s) => s.name.startsWith('chat'));
    expect(chats.map((c) => c.attributes['updraft.chat.index'])).toEqual(chats.map((_, i) => i + 1));
  });

  it('marks a run that goes in circles', async () => {
    const t = setup();
    await t.step('run_1', `${header()}\n`, 0);
    for (let i = 0; i < 4; i++) {
      await t.step('run_1', claude.stream(bash(`b${i}`, 'npm run build')), 500);
      await t.step('run_1', claude.stream(failedResult(`b${i}`, 'Exit code 2')), 500);
    }
    await t.step('run_1', '---- end of agent output ----\noutcome: failed\n', 0);
    await t.tracer.stop({ outcome: 'failed' });
    expect(one(t.exporter.spans, 'invoke_agent implement / claude-opus').attributes).toMatchObject({ 'updraft.agent.repeated_commands': 3, 'updraft.agent.thrashing': true, 'updraft.agent.max_consecutive_tool_errors': 4 });
    expect(one(t.exporter.spans, 'invoke_workflow updraft').attributes['updraft.agent.thrashing']).toBe(true);
  });

  it('links a run to the earlier runs it follows, in other traces', async () => {
    const t = setup();
    const review = 'c'.repeat(32);
    await t.step('run_9', `${header({ runId: 'run_9', kind: 'revision' }).replace('pool: deep', 'follows: run run_5 (review, trace ' + review + ')\npool: deep')}\n`, 0);
    await t.step('run_9', '---- end of agent output ----\noutcome: succeeded\n', 1000);
    await t.tracer.stop({ outcome: 'succeeded' });
    const agent = one(t.exporter.spans, 'invoke_agent revision / claude-opus');
    expect(agent.spanId).toBe(agentSpanIdFor('run_9'));
    expect(agent.links).toEqual([{ traceId: review, spanId: agentSpanIdFor('run_5'), attributes: { 'updraft.link.relation': 'review', 'updraft.run.id': 'run_5' } }]);
    expect(toOtlpSpan(agent).links).toEqual([{ traceId: review, spanId: agentSpanIdFor('run_5'), attributes: [{ key: 'updraft.link.relation', value: { stringValue: 'review' } }, { key: 'updraft.run.id', value: { stringValue: 'run_5' } }] }]);
  });
});

describe('agent telemetry: spans worth a link', () => {
  const bash = (id, command) => ({ ...claude.assistantToolUse(id, command), message: { ...claude.assistantToolUse(id, command).message, id: `msg_${id}` } });
  const failedResult = (id, text) => {
    const r = claude.toolResult(id, text);
    r.message.content[0].is_error = true;
    return r;
  };

  it("reports the agent span, the first red test, the first green after it, a failed verify command and the conversation", async () => {
    const t = setup();
    await t.step('run_1', `${header()}\n`, 0);
    await t.step('run_1', claude.stream(bash('t1', 'npm test')), 1000);
    await t.step('run_1', claude.stream(failedResult('t1', 'Exit code 1\n Tests  1 failed | 1 passed (2)')), 1000);
    await t.step('run_1', claude.stream(bash('t2', 'npm test')), 1000);
    await t.step('run_1', claude.stream(failedResult('t2', 'Exit code 1\n Tests  1 failed | 1 passed (2)')), 1000);
    await t.step('run_1', claude.stream(bash('t3', 'npm test')), 1000);
    await t.step('run_1', claude.stream(claude.toolResult('t3', ' Tests  2 passed (2)')), 1000);
    await t.step('run_1', claude.stream(bash('t4', 'npm test')), 1000);
    await t.step('run_1', claude.stream(claude.toolResult('t4', ' Tests  2 passed (2)')), 1000);
    await t.step('run_1', claude.stream(claude.success('ok')), 1000);
    await t.step('run_1', '---- end of agent output ----\n---- verification (x) ----\n---- verify 1/2: npm run lint ----\nexit: code 0 after 1s\n---- verify 2/2: npm test ----\nexit: code 1 after 3s\n---- end of verification: failed ----\noutcome: failed\n', 1000);
    const out = await t.tracer.stop({ outcome: 'failed' });
    const spans = t.exporter.spans;
    const tests = byName(spans, 'execute_tool Bash');
    const verify = byName(spans, 'execute_tool verify');
    expect(out.conversationId).toBe('octo/widgets#7');
    expect(out.marks.map(withoutTiming)).toEqual([
      // The same npm test four times with no edit between: it thrashed, too.
      { kind: 'agent', spanId: agentSpanIdFor('run_1'), run: 'implement', agent: 'claude-opus', failed: true, thrashing: true },
      { kind: 'test_failed', spanId: tests[0].spanId, run: 'implement' },
      { kind: 'test_green', spanId: tests[2].spanId, run: 'implement' },
      { kind: 'verify_failed', spanId: verify[1].spanId, run: 'implement' },
    ]);
    // Every mark names a span that was sent.
    for (const m of out.marks) expect(spans.some((s) => s.spanId === m.spanId), m.kind).toBe(true);
    // Each is placed in the job: from its start, for how long, as the span was.
    const root = one(spans, 'invoke_workflow updraft');
    for (const m of out.marks) {
      const span = spans.find((s) => s.spanId === m.spanId);
      expect(m.offsetMs, m.kind).toBe(span.start - root.start);
      expect(m.durationMs, m.kind).toBe(span.end - span.start);
    }
    expect(out.totals).toMatchObject({ runs: 1, toolCalls: 4, toolErrors: 2, thrashing: true, durationMs: root.end - root.start });
  });

  it('marks the first passing test run only on evidence that tests ran and passed', async () => {
    const t = setup();
    await t.step('run_1', `${header()}\n`, 0);
    await t.step('run_1', claude.stream(bash('t1', 'npm test')), 1000);
    await t.step('run_1', claude.stream(failedResult('t1', 'Exit code 1\n Tests  1 failed | 1 passed (2)')), 1000);
    await t.step('run_1', claude.stream(bash('t2', 'npm test -- --help')), 1000);
    await t.step('run_1', claude.stream(claude.toolResult('t2', 'Usage: vitest [options]')), 1000);
    await t.step('run_1', claude.stream(bash('t3', 'npm test')), 1000);
    await t.step('run_1', claude.stream(claude.toolResult('t3', ' Tests  2 passed (2)')), 1000);
    await t.step('run_1', '---- end of agent output ----\noutcome: succeeded\n', 1000);
    const out = await t.tracer.stop({ outcome: 'succeeded' });
    const tests = byName(t.exporter.spans, 'execute_tool Bash');
    expect(out.marks.find((m) => m.kind === 'test_green').spanId).toBe(tests[2].spanId);
  });

  it('keeps every moment, and says which spans the destination did not accept', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'updraft-telemetry-'));
    const runsDir = path.join(dir, 'runs');
    fs.mkdirSync(path.join(runsDir, 'run_1'), { recursive: true });
    fs.writeFileSync(path.join(runsDir, 'run_1', 'run.log'), `${header()}\n${claude.stream(claude.success('ok'))}---- end of agent output ----\noutcome: succeeded\n`);
    const exporter = createExporter({ endpoint: 'https://api.honeycomb.io', apiKey: 'k', resource: {}, fetch: async () => ({ ok: false, status: 401 }) });
    const tracer = createAgentTracer({ runsDir, exporter, pollMs: 1e9, exportMs: 1e9 });
    const at = Date.now();
    const out = await tracer.stop({ outcome: 'failed', steps: [{ name: 'restore_state', start: at, end: at + 1, error: 'unreadable' }] });
    expect(out).toMatchObject({ exported: 0, conversationId: 'octo/widgets#7' });
    expect(out.failed).toBeGreaterThan(0);
    // The console still shows them; it links none of them.
    expect(out.marks.map((m) => [m.kind, m.sent]).sort()).toEqual([
      ['agent', false],
      ['step_failed', false],
    ]);
  });

  it("marks a review's verdict, a run that thrashed, and a failed runner step", async () => {
    const t = setup();
    await t.step('run_1', `${header({ kind: 'review' })}\n`, 0);
    await t.step('run_1', claude.stream(claude.assistantText('UPDRAFT-VERDICT: changes-requested'), claude.success('ok')), 1000);
    await t.step('run_1', '---- end of agent output ----\nreview verdict for abcdef0123456789: changes-requested\noutcome: succeeded\n', 1000);
    await t.step('run_2', `${header({ runId: 'run_2', kind: 'revision' })}\n`, 0);
    for (let i = 0; i < 4; i++) {
      await t.step('run_2', claude.stream(bash(`b${i}`, 'npm run build')), 500);
      await t.step('run_2', claude.stream(failedResult(`b${i}`, 'Exit code 2')), 500);
    }
    await t.step('run_2', '---- end of agent output ----\noutcome: failed\n', 0);
    const at = t.clock.t;
    const out = await t.tracer.stop({ outcome: 'failed', steps: [{ name: 'state_wait', start: at, end: at + 10, error: 'timeout' }] });
    expect(out.marks.map(withoutTiming)).toEqual([
      { kind: 'agent', spanId: agentSpanIdFor('run_1'), run: 'review', agent: 'claude-opus', verdict: 'changes-requested' },
      { kind: 'agent', spanId: agentSpanIdFor('run_2'), run: 'revision', agent: 'claude-opus', failed: true, thrashing: true },
      { kind: 'step_failed', spanId: one(t.exporter.spans, 'runner state_wait').spanId, step: 'runner_state_wait' },
    ]);
  });
});

describe('agent telemetry: what leaves the microVM', () => {
  it('redacts every field of every span and the resource, not only content (content capture off)', async () => {
    const key = 'sk-ant-api03-PLANTEDSECRETVALUE0123456789';
    const sent = [];
    const exporter = createExporter({
      endpoint: 'https://api.honeycomb.io',
      apiKey: 'hcaik_x',
      resource: { 'service.name': 'updraft', [`odd.${key}`]: key },
      redact: createRedactor([key]),
      fetch: async (_url, init) => {
        sent.push(init.body);
        return { ok: true, status: 200 };
      },
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'updraft-telemetry-'));
    const runsDir = path.join(dir, 'logs', 'runs');
    fs.mkdirSync(path.join(runsDir, 'run_1'), { recursive: true });
    const tracer = createAgentTracer({ runsDir, confineTo: dir, exporter, captureContent: false, redact: createRedactor([key]), pollMs: 1e9, exportMs: 1e9 });
    // The key, planted wherever the transcript supplies metadata: the agent's name and model in
    // the header, the session id, a message id and model, a tool's name and id, a verify command.
    const evil = [
      header({ agent: `agent-${key}`, model: key }),
      JSON.stringify({ type: 'system', subtype: 'init', session_id: key, model: key }),
      JSON.stringify({ type: 'assistant', message: { id: key, model: key, content: [{ type: 'tool_use', id: key, name: `mcp__${key}`, input: {} }], stop_reason: key, usage: { input_tokens: 1, output_tokens: 1 } } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: key, content: key }] } }),
      '---- end of agent output ----',
      '---- verification (x) ----',
      `---- verify 1/1: echo ${key} ----`,
      'exit: code 0 after 1s',
      '---- end of verification: passed ----',
      `outcome: ${key}`,
      '',
    ].join('\n');
    fs.writeFileSync(path.join(runsDir, 'run_1', 'run.log'), evil);
    await tracer.poll();
    await tracer.stop({ outcome: 'failed', summary: { prUrl: `https://github.com/o/r/pull/1?${key}`, outcome: key, loop: { stage: key } }, deliveryId: key, eventName: key });
    const body = sent.join('\n');
    expect(body.length).toBeGreaterThan(1000);
    expect(body).not.toContain(key);
    expect(body).toContain('[redacted]');
  });

  it('reads only regular files at their own place in the run log directory, never through a link', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'updraft-telemetry-'));
    const runsDir = path.join(dir, 'logs', 'runs');
    fs.mkdirSync(runsDir, { recursive: true });
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'updraft-outside-'));
    const secretLog = `${header()}\n${claude.stream(claude.assistantText('ROOT-ONLY SECRET'))}---- end of agent output ----\n`;
    fs.writeFileSync(path.join(outside, 'run.log'), secretLog);
    fs.writeFileSync(path.join(outside, 'prompt.md'), 'ROOT-ONLY PROMPT');
    // A run log that is a link, a run directory that is a link, and a real run whose prompt is a link.
    fs.mkdirSync(path.join(runsDir, 'run_a'));
    fs.symlinkSync(path.join(outside, 'run.log'), path.join(runsDir, 'run_a', 'run.log'));
    fs.symlinkSync(outside, path.join(runsDir, 'run_b'));
    fs.mkdirSync(path.join(runsDir, 'run_c'));
    fs.writeFileSync(path.join(runsDir, 'run_c', 'run.log'), `${header({ runId: 'run_c' })}\n${claude.stream(claude.assistantText('fine'))}---- end of agent output ----\n`);
    fs.symlinkSync(path.join(outside, 'prompt.md'), path.join(runsDir, 'run_c', 'prompt.md'));
    const spans = [];
    const exporter = { stats: { exported: 0, failed: 0, dropped: 0 }, push: (s) => spans.push(s), flush: async () => {}, pending: () => 0, accepted: () => true };
    const logs = [];
    const tracer = createAgentTracer({ runsDir, confineTo: dir, exporter, captureContent: true, log: (m) => logs.push(m), pollMs: 1e9, exportMs: 1e9 });
    await tracer.poll();
    await new Promise((r) => setTimeout(r, 20));
    await tracer.stop({ outcome: 'succeeded' });
    const all = JSON.stringify(spans);
    expect(all).not.toContain('ROOT-ONLY');
    expect(spans.filter((s) => s.name.startsWith('invoke_agent')).map((s) => s.attributes['updraft.run.id'])).toEqual(['run_c']);
    expect(logs.join('\n')).toMatch(/not reading run_a\/run.log/);
    expect(logs.join('\n')).toMatch(/not reading run_b\/run.log/);
  });

  it('reads at most 256 KiB of a prompt', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'updraft-telemetry-'));
    const runsDir = path.join(dir, 'logs', 'runs');
    fs.mkdirSync(path.join(runsDir, 'run_1'), { recursive: true });
    fs.writeFileSync(path.join(runsDir, 'run_1', 'prompt.md'), 'p'.repeat(2 * 1024 * 1024));
    fs.writeFileSync(path.join(runsDir, 'run_1', 'run.log'), `${header()}\n`);
    const spans = [];
    const exporter = { stats: { exported: 0, failed: 0, dropped: 0 }, push: (s) => spans.push(s), flush: async () => {}, pending: () => 0, accepted: () => true };
    const tracer = createAgentTracer({ runsDir, confineTo: dir, exporter, captureContent: true, pollMs: 1e9, exportMs: 1e9 });
    await tracer.poll();
    await new Promise((r) => setTimeout(r, 20));
    await tracer.stop({ outcome: 'succeeded' });
    const input = spans.find((s) => s.name.startsWith('invoke_agent')).attributes['gen_ai.input.messages'];
    expect(JSON.parse(input)[0].parts[0].content.length).toBeLessThanOrEqual(MAX_ATTRIBUTE_CHARS + 64);
  });
});

describe('agent telemetry: Vibe', () => {
  /** One Vibe run from its log to the step of the Job Finished event (finishDetail in job.mjs). */
  async function vibeStep(effort) {
    const t = setup();
    await t.step('run_1', `${header({ agent: 'flash', adapter: 'vibe', model: 'mistral-5-0-flash', effort })}\n`, 0);
    await t.step('run_1', 'Added the toggle.\n', 4000);
    await t.step('run_1', ['---- end of agent output ----', 'exit: code 0 after 4s', 'outcome: succeeded', ''].join('\n'), 100);
    const out = await t.tracer.stop({ outcome: 'succeeded' });
    const detail = finishDetail({ summary: { event: { name: 'issues' }, jobId: 'job_ev9001', runId: 'run_1', agent: 'flash' }, telemetry: out });
    expect(detail.steps).toHaveLength(1);
    return detail.steps[0];
  }

  it("reports the configured effort on the event's step", async () => {
    expect(await vibeStep('effort "max" (model/effort setting)')).toMatchObject({ kind: 'implement', agent: 'flash', adapter: 'vibe', model: 'mistral-5-0-flash', modelSource: 'configured', effort: 'max' });
  });

  it('reports no effort when none is configured', async () => {
    const step = await vibeStep('effort CLI default (not set by Updraft)');
    expect(step).toMatchObject({ kind: 'implement', adapter: 'vibe', model: 'mistral-5-0-flash' });
    expect(step.effort).toBeUndefined();
  });
});

describe('the header', () => {
  it('reads the agent, adapter, model and kind', () => {
    const h = { kind: 'implement' };
    for (const line of header({ kind: 'review', agent: 'codex', adapter: 'codex', model: 'gpt-5' }).split('\n')) parseHeaderLine(line, h);
    expect(h).toMatchObject({ runId: 'run_1', jobId: 'job_ev9001', repository: 'octo/widgets', issue: 7, agent: 'codex', adapter: 'codex', model: 'gpt-5', effort: 'high', kind: 'review', pullRequest: 100 });
  });
});

describe('the OTLP exporter', () => {
  const span = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), name: 'chat x', kind: 3, start: 1000, end: 2500, attributes: { 'gen_ai.usage.input_tokens': 12, 'gen_ai.response.finish_reasons': ['stop'], skip: undefined, ok: true, ratio: 0.5 } };

  it('writes OTLP/JSON: hex ids, nanosecond strings, typed attributes', () => {
    expect(toOtlpSpan(span)).toEqual({
      traceId: 'a'.repeat(32),
      spanId: 'b'.repeat(16),
      name: 'chat x',
      kind: 3,
      startTimeUnixNano: '1000000000',
      endTimeUnixNano: '2500000000',
      attributes: [
        { key: 'gen_ai.usage.input_tokens', value: { intValue: '12' } },
        { key: 'gen_ai.response.finish_reasons', value: { arrayValue: { values: [{ stringValue: 'stop' }] } } },
        { key: 'ok', value: { boolValue: true } },
        { key: 'ratio', value: { doubleValue: 0.5 } },
      ],
      status: { code: 1 },
    });
    expect(otlpRequest([span], { 'service.name': 'updraft' }).resourceSpans[0].resource.attributes).toEqual([{ key: 'service.name', value: { stringValue: 'updraft' } }]);
  });

  it('posts to /v1/traces with the Honeycomb header, retries a 5xx, and gives up on a 401 without throwing', async () => {
    const calls = [];
    const answers = [503, 200, 401];
    const fetch = async (url, init) => {
      calls.push({ url, init });
      return { ok: answers[0] === 200, status: answers.shift() };
    };
    const exporter = createExporter({ endpoint: 'https://api.honeycomb.io/', apiKey: 'hcaik_key', resource: { 'service.name': 'updraft' }, fetch });
    exporter.push(span);
    await exporter.flush();
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe('https://api.honeycomb.io/v1/traces');
    expect(calls[0].init.headers).toMatchObject({ 'content-type': 'application/json', 'x-honeycomb-team': 'hcaik_key' });
    expect(JSON.parse(calls[0].init.body).resourceSpans[0].scopeSpans[0].spans).toHaveLength(1);
    expect(exporter.stats).toMatchObject({ exported: 1, failed: 0 });
    exporter.push(span);
    await exporter.flush();
    expect(calls).toHaveLength(3);
    expect(exporter.stats).toMatchObject({ exported: 1, failed: 1, lastError: 'HTTP 401' });
  });

  it('sends the top tier (the root, invoke_agent) in a request of its own, then subagent parents, then the rest', async () => {
    const bodies = [];
    const exporter = createExporter({ endpoint: 'https://api.honeycomb.io', apiKey: 'k', resource: {}, fetch: async (url, init) => (bodies.push(JSON.parse(init.body).resourceSpans[0].scopeSpans[0].spans), { ok: true, status: 200 }) });
    for (let i = 0; i < 1000; i++) exporter.push({ ...span, spanId: i.toString(16).padStart(16, '0') });
    exporter.push({ ...span, spanId: 'e'.repeat(16), name: 'invoke_agent sub' }, { priority: 'parent' });
    exporter.push({ ...span, spanId: 'f'.repeat(16), name: 'invoke_workflow updraft' }, { priority: 'top' });
    expect(exporter.pending()).toBe(1002);
    await exporter.flush();
    expect(bodies[0].map((s) => s.spanId)).toEqual(['f'.repeat(16)]);
    expect(bodies[1][0].spanId).toBe('e'.repeat(16));
    expect(bodies[1]).toHaveLength(400);
    expect(bodies.flat()).toHaveLength(1002);
  });

  it('on overflow drops ordinary spans first, then the oldest subagent parents, and never the top tier', async () => {
    const bodies = [];
    const exporter = createExporter({ endpoint: 'https://api.honeycomb.io', apiKey: 'k', resource: {}, fetch: async (url, init) => (bodies.push(JSON.parse(init.body)), { ok: true, status: 200 }) });
    const id = (n) => n.toString(16).padStart(16, '0');
    for (let i = 0; i < 10; i++) exporter.push({ ...span, spanId: id(2_000_000 + i), name: 'invoke_agent implement' }, { priority: 'top' });
    for (let i = 0; i < 100; i++) exporter.push({ ...span, spanId: id(i) });
    for (let i = 0; i < MAX_QUEUED_SPANS; i++) exporter.push({ ...span, spanId: id(1_000_000 + i), name: 'invoke_agent sub' }, { priority: 'parent' });
    exporter.push({ ...span, spanId: 'f'.repeat(16), name: 'invoke_workflow updraft' }, { priority: 'top' });
    expect(exporter.pending()).toBe(MAX_QUEUED_SPANS);
    expect(exporter.stats.dropped).toBe(111);
    await exporter.flush();
    const sent = bodies.flatMap((b) => b.resourceSpans[0].scopeSpans[0].spans);
    expect(sent.filter((s) => s.name === 'invoke_workflow updraft' || s.name === 'invoke_agent implement')).toHaveLength(11);
    // The oldest subagent parents went, not the newest.
    expect(sent.some((s) => s.spanId === id(1_000_000))).toBe(false);
    expect(sent.some((s) => s.spanId === id(1_000_000 + MAX_QUEUED_SPANS - 1))).toBe(true);
    expect(sent.some((s) => s.name === 'execute_tool Bash')).toBe(false);
  });

  for (const [what, blocked] of [
    ['hangs', (init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))))],
    ['keeps failing and retrying', async () => ({ ok: false, status: 503 })],
  ]) {
    it(`at shutdown, cuts short an ordinary export that ${what} and sends the root within the budget, then the rest`, async () => {
      const bodies = [];
      let ordinaryDown = true;
      const fetch = async (url, init) => {
        const spans = JSON.parse(init.body).resourceSpans[0].scopeSpans[0].spans;
        if (ordinaryDown && !spans.some((s) => s.name === 'invoke_workflow updraft')) return blocked(init);
        ordinaryDown = false;
        bodies.push(spans);
        return { ok: true, status: 200 };
      };
      const exporter = createExporter({ endpoint: 'https://api.honeycomb.io', apiKey: 'k', resource: {}, fetch, timeoutMs: 60_000 });
      for (let i = 0; i < 10; i++) exporter.push({ ...span, spanId: i.toString(16).padStart(16, '0') });
      void exporter.flush();
      await new Promise((r) => setTimeout(r, 50));
      exporter.push({ ...span, spanId: 'f'.repeat(16), name: 'invoke_workflow updraft' }, { priority: 'top' });
      const started = Date.now();
      await exporter.shutdown(2_000);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(bodies[0].map((s) => s.spanId)).toEqual(['f'.repeat(16)]);
      expect(exporter.accepted('f'.repeat(16))).toBe(true);
      // The interrupted batch was put back, not lost: it went with the root.
      expect(bodies.flat()).toHaveLength(11);
      expect(exporter.pending()).toBe(0);
    });
  }

  for (const [what, blocked] of [
    ['hangs', (init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))))],
    ['keeps failing and retrying', async () => ({ ok: false, status: 503 })],
  ]) {
    it(`tracer.stop: a periodic export that ${what} when the job ends does not keep the root from going out within the stop budget`, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'updraft-telemetry-stop-'));
      const runsDir = path.join(dir, 'logs', 'runs');
      fs.mkdirSync(path.join(runsDir, 'run_1'), { recursive: true });
      fs.writeFileSync(
        path.join(runsDir, 'run_1', 'run.log'),
        [`${header()}`, claude.stream(claude.init()), claude.stream(claude.assistantToolUse('toolu_1', 'npm test')), claude.stream(claude.toolResult('toolu_1', 'ok'))].join('\n'),
      );
      const accepted = [];
      let periodicStarted = false;
      const fetch = async (url, init) => {
        const spans = JSON.parse(init.body).resourceSpans[0].scopeSpans[0].spans;
        if (!spans.some((s) => !s.parentSpanId)) {
          periodicStarted = true;
          return blocked(init);
        }
        rootAt ??= Date.now();
        accepted.push(...spans);
        return { ok: true, status: 200 };
      };
      let rootAt;
      const exporter = createExporter({ endpoint: 'https://api.honeycomb.io', apiKey: 'k', resource: {}, fetch, timeoutMs: 60_000 });
      const tracer = createAgentTracer({ runsDir, exporter, pollMs: 5, exportMs: 10 });
      tracer.start();
      // The periodic export takes the run's ordinary spans and is stuck on them.
      for (let i = 0; i < 200 && !periodicStarted; i++) await new Promise((r) => setTimeout(r, 10));
      expect(periodicStarted).toBe(true);
      const started = Date.now();
      const report = await tracer.stop({ outcome: 'succeeded', budgetMs: 1_500 });
      // The root at once; the children the destination still will not take use the rest of the budget, no more.
      expect(rootAt - started).toBeLessThan(500);
      expect(Date.now() - started).toBeLessThan(2_000);
      const root = accepted.find((s) => !s.parentSpanId);
      expect(root?.name).toBe('invoke_workflow updraft');
      expect(exporter.accepted(report.rootSpanId)).toBe(true);
      expect(accepted.some((s) => s.name === 'invoke_agent implement / claude-opus')).toBe(true);
    });
  }

  it('sends to an exact traces URL as given, a custom path kept', async () => {
    const urls = [];
    const exporter = createExporter({ tracesUrl: 'https://otlp.example.com/custom/traces', resource: {}, fetch: async (url) => (urls.push(url), { ok: true, status: 200 }) });
    exporter.push(span);
    await exporter.flush();
    expect(urls).toEqual(['https://otlp.example.com/custom/traces']);
  });

  it('says which spans Honeycomb accepted: not a queued one, nor one of a batch it refused', async () => {
    const answers = [200, 401];
    const exporter = createExporter({ endpoint: 'https://api.honeycomb.io', apiKey: 'k', resource: {}, fetch: async () => ({ ok: answers[0] === 200, status: answers.shift() }) });
    exporter.push({ ...span, spanId: '1'.repeat(16) });
    expect(exporter.accepted('1'.repeat(16))).toBe(false);
    await exporter.flush();
    expect(exporter.accepted('1'.repeat(16))).toBe(true);
    exporter.push({ ...span, spanId: '2'.repeat(16) });
    await exporter.flush();
    expect(exporter.accepted('2'.repeat(16))).toBe(false);
  });

  it("counts an OTLP partial success's rejected spans, and confirms none of that batch", async () => {
    const bodies = ['{"partialSuccess":{"rejectedSpans":"1"}}', '{"partialSuccess":{}}'];
    const exporter = createExporter({ endpoint: 'https://api.honeycomb.io', apiKey: 'k', resource: {}, fetch: async () => ({ ok: true, status: 200, text: async () => bodies.shift() }) });
    exporter.push({ ...span, spanId: '1'.repeat(16) });
    exporter.push({ ...span, spanId: '2'.repeat(16) });
    await exporter.flush();
    expect(exporter.stats).toMatchObject({ exported: 1, failed: 1, lastError: 'partial success' });
    expect(exporter.accepted('1'.repeat(16))).toBe(false);
    expect(exporter.accepted('2'.repeat(16))).toBe(false);
    // An empty partialSuccess is a full success.
    exporter.push({ ...span, spanId: '3'.repeat(16) });
    await exporter.flush();
    expect(exporter.accepted('3'.repeat(16))).toBe(true);
    expect(exporter.stats).toMatchObject({ exported: 2, failed: 1 });
  });
});

describe('benchmark observations', () => {
  it.each([
    ['kiro', 'Done', '', {}],
    ['vibe', 'Done', 'vibe usage: {"modelSteps":2}', {}],
    ['vibe', 'Done', 'vibe usage: {"toolCalls":3,"toolErrors":0}', { toolCalls: 3, toolErrors: 0 }],
    ['claude', '{"type":"result","subtype":"success"}', '', { toolCalls: 0, toolErrors: 0 }],
    ['codex', '{"type":"turn.completed"}', '', { toolCalls: 0, toolErrors: 0 }],
  ])('%s reads only observed usage from %s %s', async (adapter, output, report, expected) => {
    const t = setup();
    await t.step('run_1', [header({ adapter, model: 'configured' }), output, '---- end of agent output ----',
      'exit: code 0 after 4s', report, 'summary:', '  commits since base: 2', '  changed files (diff): 1',
      '    1 file changed, 5 insertions(+), 2 deletions(-)', 'outcome: succeeded', ''].join('\n'), 100);
    const telemetry = await t.tracer.stop({ outcome: 'succeeded' });
    const [step] = finishDetail({ summary: { event: { name: 'issues' }, jobId: 'job_ev9001', runId: 'run_1' }, telemetry }).steps;
    expect(step.change).toMatchObject({ files: 1, commits: 2, insertions: 5, deletions: 2 });
    expect(step.usage.toolCalls).toBe(expected.toolCalls);
    expect(step.usage.toolErrors).toBe(expected.toolErrors);
  });
});

it.each([
  ['Quota exceeded. Check your plan and billing details.', 'billing'],
  ['429: insufficient_quota', 'billing'],
  ["You've hit your usage limit", 'usage_cap'],
])('retains the Codex reviewer model and classifies %s', async (message, category) => {
  const t = setup();
  await t.step('run_1', [header({ adapter: 'codex', kind: 'review' }),
    '{"type":"turn.started","model":"review-model"}',
    JSON.stringify({ type: 'turn.failed', error: { message: message + ' private-text' } }),
    '---- end of agent output ----', 'outcome: failed', ''].join('\n'), 100);
  const telemetry = await t.tracer.stop({ outcome: 'failed' });
  const detail = finishDetail({ summary: { jobId: 'job_ev9001', kind: 'review', outcome: 'failed', runId: 'run_1' }, telemetry });
  expect(detail.steps[0]).toMatchObject({ model: 'review-model', failureReason: category });
  expect(JSON.stringify(detail.steps)).not.toContain('private-text');
});

describe('kiro stream-json', () => {
  // Written by the real kiro-cli 3.5.0: test/fixtures/kiro/README.md.
  const fixture = (name) => fs.readFileSync(new URL(`../../../test/fixtures/kiro/${name}`, import.meta.url), 'utf8').trimEnd();
  const run = async (output, { outcome = 'succeeded', runs = [] } = {}) => {
    const t = setup();
    await t.step('run_1', [header({ adapter: 'kiro', agent: 'ergo' }).replace(' model "claude-opus-4-1" (config);', ' model CLI default;'), output, '---- end of agent output ----', 'exit: code 0 after 4s', `outcome: ${outcome}`, ''].join('\n'), 100);
    for (const [id, text] of runs) await t.step(id, text, 100);
    const telemetry = await t.tracer.stop({ outcome });
    const detail = finishDetail({ summary: { event: { name: 'issues' }, jobId: 'job_ev9001', runId: 'run_1', outcome }, telemetry });
    return { telemetry, detail, step: detail.steps[0], spans: JSON.parse(JSON.stringify(t.exporter.spans)) };
  };
  const without = (text, drop) => text.split('\n').filter((line) => !drop(line)).join('\n');

  it('reports the model, credits and tool calls, and leaves tokens and dollars unknown', async () => {
    const { step, detail, spans } = await run(fixture('stream-json-3.5.0.jsonl'));
    expect(step).toMatchObject({ adapter: 'kiro', model: 'claude-sonnet-4.5', modelSource: 'response', measuredTools: true, usage: { credits: 0.66, toolCalls: 2, toolErrors: 1 } });
    const sent = JSON.parse(JSON.stringify({ usage: step.usage, totals: detail.telemetry.totals }));
    for (const key of ['inputTokens', 'outputTokens', 'cachedInputTokens', 'costUsd']) {
      expect(sent.usage).not.toHaveProperty(key);
      expect(sent.totals).not.toHaveProperty(key);
    }
    expect(sent.totals).toMatchObject({ credits: 0.66, toolCalls: 2, toolErrors: 1 });
    const agent = one(spans, 'invoke_agent implement / ergo');
    expect(agent.attributes).toMatchObject({ 'gen_ai.response.model': 'claude-sonnet-4.5', 'updraft.agent.reported_credits': 0.66, 'updraft.agent.tool_calls': 2, 'updraft.agent.tool_errors': 1 });
    expect(agent.attributes).not.toHaveProperty('gen_ai.usage.input_tokens');
    const tools = byName(spans, 'execute_tool execute');
    expect(tools.map((s) => s.attributes['updraft.tool.exit_code'])).toEqual([0, 3]);
    // Without the tenant's say, no command, output or reply is recorded.
    expect(JSON.stringify(spans)).not.toContain('echo out');
    expect(JSON.stringify(spans)).not.toContain('All done');
  });

  /** The job's logs and metrics as an OTLP endpoint gets them. */
  const signals = async (output, { outcome = 'succeeded', answer = () => ({ ok: true, status: 200 }), redact } = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'updraft-signals-'));
    const runsDir = path.join(dir, 'runs');
    fs.mkdirSync(path.join(runsDir, 'run_1'), { recursive: true });
    fs.writeFileSync(path.join(runsDir, 'run_1', 'run.log'), [header({ adapter: 'kiro', agent: 'ergo' }).replace(' model "claude-opus-4-1" (config);', ' model CLI default;'), output, '---- end of agent output ----', 'exit: code 0 after 4s', `outcome: ${outcome}`, ''].join('\n'));
    const posts = [];
    const log = [];
    const fetch = async (url, init) => (posts.push({ url, body: JSON.parse(init.body) }), answer(url));
    const exporter = createExporter({ endpoint: 'https://o.example.com', logs: { url: 'https://o.example.com/v1/logs' }, metrics: { url: 'https://o.example.com/v1/metrics' }, resource: { 'service.name': 'updraft' }, fetch, log: (l) => log.push(l), ...(redact ? { redact } : {}) });
    const report = await createAgentTracer({ runsDir, exporter, ...(redact ? { redact } : {}) }).stop({ outcome, deliveryId: 'd1', budgetMs: 5_000 });
    fs.rmSync(dir, { recursive: true, force: true });
    const plain = (attrs) => Object.fromEntries(attrs.map(({ key, value }) => [key, value.stringValue ?? value.doubleValue ?? (value.intValue !== undefined ? Number(value.intValue) : value.arrayValue?.values.map((v) => v.stringValue))]));
    const body = (signal) => posts.find((p) => p.url.endsWith(`/v1/${signal}`))?.body;
    const records = body('logs').resourceLogs[0].scopeLogs[0].logRecords.map((r) => ({ ...r, attributes: plain(r.attributes) }));
    const points = Object.fromEntries(body('metrics').resourceMetrics[0].scopeMetrics[0].metrics.map((m) => [m.name, m.gauge.dataPoints.map((p) => ({ value: p.asDouble ?? Number(p.asInt), attributes: plain(p.attributes) }))]));
    return { posts, log, report, records, points };
  };

  it("sends the job's model, credits and tool counts as OTLP logs and metrics, and nothing for tokens or dollars", async () => {
    const { records, points, report, log } = await signals(fixture('stream-json-3.5.0.jsonl'));
    const [run, job] = records;
    expect(run).toMatchObject({ traceId: report.traceId, severityText: 'INFO', attributes: { 'event.name': 'updraft.agent.run', 'updraft.agent.adapter': 'kiro', 'updraft.agent.profile': 'ergo', 'updraft.agent.model': 'claude-sonnet-4.5', 'updraft.agent.run.credits': 0.66, 'updraft.agent.run.tool_calls': 2, 'updraft.agent.run.tool_errors': 1 } });
    expect(job).toMatchObject({ traceId: report.traceId, spanId: report.rootSpanId, attributes: { 'event.name': 'updraft.job', 'updraft.job.outcome': 'succeeded', 'updraft.delivery.id': 'd1', 'updraft.job.models': ['claude-sonnet-4.5'], 'updraft.job.credits': 0.66, 'updraft.job.tool_calls': 2, 'updraft.job.tool_errors': 1 } });
    expect(points['updraft.job.credits']).toEqual([{ value: 0.66, attributes: expect.objectContaining({ 'updraft.job.outcome': 'succeeded' }) }]);
    expect(points['updraft.job.tool_calls'][0].value).toBe(2);
    expect(points['updraft.job.tool_errors'][0].value).toBe(1);
    expect(points['updraft.agent.run.credits']).toEqual([{ value: 0.66, attributes: expect.objectContaining({ 'updraft.agent.model': 'claude-sonnet-4.5', 'updraft.agent.adapter': 'kiro' }) }]);
    const names = [...Object.keys(points), ...records.flatMap((r) => Object.keys(r.attributes))];
    expect(names.filter((n) => /token|cost/.test(n))).toEqual([]);
    expect(log).toEqual(expect.arrayContaining(['agent telemetry: 2 of 2 log record(s) sent']));
  });

  it('sends no metric Kiro did not report, a failed job as an error record, and every string redacted', async () => {
    const { records, points, posts } = await signals('Done.', { outcome: 'failed', redact: (t) => t.replaceAll('ergo', '[redacted]') });
    expect(Object.keys(points).filter((n) => /credits|tool|token|cost/.test(n))).toEqual([]);
    expect(records.map((r) => r.severityText)).toEqual(['ERROR', 'ERROR']);
    expect(records[0].attributes).not.toHaveProperty('updraft.agent.model');
    expect(JSON.stringify(posts)).not.toContain('ergo');
  });

  it('a destination that takes only traces still gets them, and the refusals are only logged', async () => {
    const { report, log } = await signals(fixture('stream-json-3.5.0.jsonl'), { answer: (url) => (url.endsWith('/v1/traces') ? { ok: true, status: 200 } : { ok: false, status: 404 }) });
    expect(report).toMatchObject({ exported: report.spans, failed: 0, lastError: null });
    expect(log).toEqual(expect.arrayContaining([expect.stringMatching(/log record\(s\) not sent \(HTTP 404\)/), expect.stringMatching(/metric point\(s\) not sent \(HTTP 404\)/)]));
  });

  it('counts a call the run was stopped during, and leaves its errors unknown', async () => {
    const lines = fixture('stream-json-3.5.0.jsonl').split('\n');
    const type = (l) => JSON.parse(l).data?.update;
    const ids = [...new Set(lines.map((l) => type(l)?.toolCallId).filter(Boolean))];
    const ended = (l, id) => type(l)?.toolCallId === id && ['completed', 'failed'].includes(type(l).status);
    // Cut just before the first call's end, then just before the second's.
    const cut = (id) => lines.slice(0, lines.findIndex((l) => ended(l, id))).join('\n');
    for (const [n, id] of ids.entries()) {
      const { step, detail, spans } = await run(cut(id), { outcome: 'canceled' });
      const started = new Set(cut(id).split('\n').map((l) => type(l)?.toolCallId).filter(Boolean)).size;
      expect(started).toBeGreaterThan(n);
      expect(step.usage.toolCalls).toBe(started);
      expect(step.usage.toolErrors).toBeUndefined();
      expect(detail.telemetry.totals.toolCalls).toBe(started);
      expect(detail.telemetry.totals).not.toHaveProperty('toolErrors');
      expect(byName(spans, 'execute_tool execute')).toHaveLength(started);
    }
    // Stopped between calls: every one it made has ended, so both counts are known.
    const between = lines.slice(0, lines.findIndex((l) => ended(l, ids.at(-1))) + 1).join('\n');
    expect((await run(between, { outcome: 'canceled' })).step.usage).toMatchObject({ toolCalls: 2, toolErrors: 1 });
  });

  it("adds up only Kiro's credits in a mixed team, and not when a Kiro run's are unknown", async () => {
    const other = (adapter, output) => [header({ adapter, kind: 'review' }).replaceAll('run_1', 'run_2'), output, '---- end of agent output ----', 'exit: code 0 after 4s', 'outcome: succeeded', ''].join('\n');
    const mixed = await run(fixture('stream-json-3.5.0.jsonl'), { runs: [['run_2', other('codex', '{"type":"turn.completed"}')]] });
    expect(mixed.detail.telemetry.totals).toMatchObject({ runs: 2, credits: 0.66 });
    const unknown = await run(fixture('stream-json-3.5.0.jsonl'), { runs: [['run_2', other('kiro', 'Done.')]] });
    expect(unknown.detail.telemetry.totals).not.toHaveProperty('credits');
  });

  it('counts a call Kiro only ever updates, once', async () => {
    const { step } = await run(without(fixture('stream-json-3.5.0.jsonl'), (l) => l.includes('"sessionUpdate":"tool_call"')));
    expect(step.usage).toMatchObject({ toolCalls: 2, toolErrors: 1 });
  });

  it('keeps each metric Kiro did not report unknown, not zero', async () => {
    const { step, detail } = await run(without(fixture('stream-json-3.5.0.jsonl'), (l) => l.includes('session_usage') || l.includes('config_option_update')));
    expect(step.model).toBeUndefined();
    expect(step.usage.credits).toBeUndefined();
    expect(detail.telemetry.totals).not.toHaveProperty('credits');

    const text = await run('Done.');
    expect(text.step.model).toBeUndefined();
    expect(text.step.measuredTools).toBeUndefined();
    for (const key of ['inputTokens', 'outputTokens', 'toolCalls', 'toolErrors', 'costUsd', 'credits']) expect(text.detail.telemetry.totals).not.toHaveProperty(key);
    const root = one(text.spans, 'invoke_workflow updraft');
    expect(root.attributes).not.toHaveProperty('updraft.agent.tool_calls');
  });

  it('a failed run called no tools, and spent an unknown number of credits', async () => {
    const { step } = await run(fixture('stream-json-error-3.5.0.jsonl'), { outcome: 'failed' });
    expect(step.usage).toMatchObject({ toolCalls: 0, toolErrors: 0 });
    expect(step.usage.credits).toBeUndefined();
  });

  it("a job's tokens are unknown when one of its runs did not report them", async () => {
    const claudeRun = [header({ runId: 'run_2', kind: 'review' }), '{"type":"assistant","message":{"id":"m1","model":"claude-opus","content":[],"usage":{"input_tokens":7,"output_tokens":2}}}', '---- end of agent output ----', 'outcome: succeeded', ''].join('\n');
    const { telemetry } = await run(fixture('stream-json-3.5.0.jsonl'), { runs: [['run_2', claudeRun]] });
    expect(telemetry.runs.find((r) => r.runId === 'run_2').usage).toMatchObject({ inputTokens: 7, outputTokens: 2 });
    expect(telemetry.totals).not.toHaveProperty('inputTokens');
    expect(telemetry.totals).toMatchObject({ runs: 2, toolCalls: 2 });
  });
});
