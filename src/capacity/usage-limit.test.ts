import { describe, expect, it } from 'vitest';
import * as codex from '../../test/codex-stream.js';
import { classifyCliFailure, lastWholeLines } from './usage-limit.js';

const NOW = Date.parse('2026-11-18T10:00:00Z');

describe('classifyCliFailure', () => {
  it('recognizes a Codex usage limit and its stated wait', () => {
    const f = classifyCliFailure('codex', "Reading additional input from stdin...\nERROR: You've hit your usage limit. Try again in 2 hours 30 minutes.", NOW);
    expect(f.kind).toBe('usage-limit');
    expect(f.retryAfterMs).toBe(150 * 60_000);
  });

  it("recognizes Claude's limit line and the legacy epoch form", () => {
    const epoch = Math.floor((NOW + 90 * 60_000) / 1000);
    const f = classifyCliFailure('claude', `Claude AI usage limit reached|${epoch}`, NOW);
    expect(f).toMatchObject({ kind: 'usage-limit', retryAfterMs: 90 * 60_000 });
    expect(classifyCliFailure('claude', '{"type":"result","is_error":true,"result":"5-hour limit reached"}', NOW).kind).toBe('usage-limit');
  });

  it('gives no retry-after when the CLI did not state a reliable one', () => {
    const f = classifyCliFailure('claude', "You've hit your limit · resets 3pm", NOW);
    expect(f.kind).toBe('usage-limit');
    expect(f.retryAfterMs).toBeUndefined();
  });

  it('honors a Retry-After header', () => {
    expect(classifyCliFailure('kiro', 'Error: 429 Too Many Requests\nretry-after: 120', NOW)).toMatchObject({ kind: 'usage-limit', retryAfterMs: 120_000 });
  });

  it('does not treat authentication failures as quota exhaustion', () => {
    expect(classifyCliFailure('claude', 'Not logged in · Please run /login', NOW).kind).toBe('auth');
    expect(classifyCliFailure('codex', 'ERROR: 401 Unauthorized: invalid API key', NOW).kind).toBe('auth');
  });

  it('does not take what a Codex agent read, ran or wrote for the error that stopped it', () => {
    const work = [
      codex.threadStarted(),
      codex.command('i1', 'cat client.ts', 'if (status === 429) throw new Error("Too Many Requests"); // rate limit, try again in 2 hours'),
      codex.command('i2', 'gh auth status', 'You are not logged in', 1),
      codex.agentMessage('i3', 'The client handles the rate limit; without credentials it is not logged in.'),
    ];
    const kind = (...end: Array<Record<string, unknown> | string>) => classifyCliFailure('codex', codex.stream(...work, ...end), NOW);
    expect(kind(codex.errorEvent('model not supported'), codex.turnFailed('unexpected status 400: model not supported')).kind).toBe('other');
    expect(kind(codex.turnFailed('stream disconnected before completion')).kind).toBe('other');
    expect(kind().kind).toBe('other');
    // Codex's own error still counts, with the wait it states and not one the agent read.
    const limit = kind(codex.turnFailed('exceeded retry limit, last status: 429 Too Many Requests'));
    expect(limit).toEqual({ kind: 'usage-limit', detail: 'exceeded retry limit, last status: 429 Too Many Requests' });
    expect(kind(codex.errorEvent("You've hit your usage limit. Try again in 45 minutes."))).toMatchObject({ kind: 'usage-limit', retryAfterMs: 45 * 60_000 });
    // An API key with no paid quota left: time does not bring it back, so it is no limit to wait out.
    expect(kind(codex.turnFailed('Quota exceeded. Check your plan and billing details.'))).toEqual({ kind: 'billing', detail: 'Quota exceeded. Check your plan and billing details.' });
    expect(kind(codex.turnFailed('401 Unauthorized: invalid API key')).kind).toBe('auth');
    // On stderr, after the events.
    expect(kind("ERROR: You've hit your usage limit.").kind).toBe('usage-limit');
  });

  it("does not take a Claude agent's work for the error that stopped it", () => {
    const said = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Handled the rate limit.' }] } });
    const result = (o: object) => `${said}\n${JSON.stringify({ type: 'result', ...o })}`;
    expect(classifyCliFailure('claude', result({ subtype: 'error_max_turns' }), NOW).kind).toBe('other');
    expect(classifyCliFailure('claude', result({ subtype: 'success', is_error: false, result: 'Added a usage limit.' }), NOW).kind).toBe('other');
    expect(classifyCliFailure('claude', result({ subtype: 'success', is_error: true, result: '5-hour limit reached' }), NOW).kind).toBe('usage-limit');
    expect(classifyCliFailure('claude', result({ subtype: 'error_during_execution', errors: ['429 Too Many Requests'] }), NOW).kind).toBe('usage-limit');
  });

  it('ignores an event cut short at either end of the output', () => {
    const event = JSON.stringify(codex.agentMessage('i1', 'mentions a rate limit here'));
    expect(classifyCliFailure('codex', event.slice(0, -3), NOW).kind).toBe('other');
    const output = `${event}\nplain`;
    expect(lastWholeLines(output, output.length - 5)).toBe('plain');
    expect(lastWholeLines(output, 5)).toBe('plain');
    expect(lastWholeLines(output, output.length)).toBe(output);
  });

  it('still reads an error body that is not an event', () => {
    expect(classifyCliFailure('codex', '{"error":{"message":"Rate limit reached. Try again in 20 minutes"}}', NOW)).toMatchObject({ kind: 'usage-limit', retryAfterMs: 20 * 60_000 });
  });

  it('tells an unpaid API key from a limit that passes', () => {
    expect(classifyCliFailure('codex', 'You exceeded your current quota, please check your plan and billing details.', NOW).kind).toBe('billing');
    expect(classifyCliFailure('codex', '{"error":{"message":"429: insufficient_quota"}}', NOW).kind).toBe('billing');
    expect(classifyCliFailure('kiro', 'Monthly quota exceeded', NOW).kind).toBe('usage-limit');
  });

  it('leaves generic failures alone', () => {
    expect(classifyCliFailure('codex', 'error: tests failed\nexit 1', NOW).kind).toBe('other');
    expect(classifyCliFailure('claude', 'the build was throttled at port 4290', NOW).kind).toBe('other');
    expect(classifyCliFailure('claude', '', NOW).kind).toBe('other');
  });
});
