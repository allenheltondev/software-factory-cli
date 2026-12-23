// What a running job tells the broker about itself (runner/progress.mjs).
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBrokerClient } from '../image/runner/broker.mjs';
import { createProgressReporter } from '../image/runner/progress.mjs';
import { COOLDOWN_WAIT_MESSAGE } from '../../../src/worker/drain.js';

const line = (msg, extra = {}) => `${JSON.stringify({ at: 'x', level: 'info', msg, ...extra })}\n`;

describe('createProgressReporter', () => {
  let runsDir;
  let clock;
  let sent;
  beforeEach(async () => {
    runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'updraft-progress-'));
    clock = Date.now();
    sent = [];
  });
  afterEach(() => fs.rm(runsDir, { recursive: true, force: true }));
  const reporter = (over = {}) => createProgressReporter({ send: async (r) => { sent.push(r); }, runsDir, now: () => clock, intervalMs: 3_600_000, ...over });

  it('follows the steps from Updraft\'s log, in whatever pieces it arrives, and sends none of its text', async () => {
    const p = reporter();
    const started = line('run started', { kind: 'review', agent: 'codex', issue: 12, logPath: '/secret/path' });
    p.observe(`not json\n${started.slice(0, 20)}`);
    p.observe(started.slice(20));
    p.observe(line('run finished', { agent: 'codex' }));
    p.observe(line(COOLDOWN_WAIT_MESSAGE, { cooldownEndsAt: new Date(clock + 600_000).toISOString() }));
    await p.settled();
    expect(sent).toHaveLength(3);
    // Reports are read when they are sent; the last is the wait, with its end as an age.
    expect(sent.at(-1)).toEqual({ phase: 'waiting', waitReason: 'usage_limit', waitSeconds: 600, idleSeconds: 0 });
    p.observe(started);
    await p.settled();
    expect(sent.at(-1)).toEqual({ phase: 'agent', step: 'review', agent: 'codex', idleSeconds: 0 });
  });

  it('counts an agent writing its transcript as work, and Updraft\'s hourly sign of life not', async () => {
    const p = reporter();
    p.observe(line('run started', { kind: 'implement', agent: 'claude' }));
    await p.settled();
    const from = clock;
    clock = from + 1_200_000;
    p.observe(line('worker alive'));
    p.start();
    await p.settled();
    expect(sent.at(-1)).toMatchObject({ phase: 'agent', step: 'implement', idleSeconds: 1200 });
    await fs.mkdir(path.join(runsDir, 'run_1'));
    const file = path.join(runsDir, 'run_1', 'run.log');
    await fs.writeFile(file, 'x');
    await fs.utimes(file, new Date(clock - 60_000), new Date(clock - 60_000));
    p.start();
    await p.settled();
    expect(sent.at(-1).idleSeconds).toBe(60);
    p.stop();
  });

  it('never fails the job, and stops asking a broker that does not know reports', async () => {
    const logs = [];
    let calls = 0;
    const client = createBrokerClient({ functionName: 'b', jobId: 'job_abc12345', jobToken: 'a'.repeat(43), region: 'r' }, { invoke: async (_fn, body) => { calls++; expect(body).toMatchObject({ action: 'progress', progress: { phase: 'agent' } }); return { ok: false, error: 'bad_request' }; } });
    const p = reporter({ send: client.progress, log: (m) => logs.push(m) });
    p.observe(line('run started', { agent: 'claude' }));
    await p.settled();
    p.observe(line('run started', { agent: 'claude' }));
    await p.settled();
    expect(calls).toBe(1);
    expect(logs).toHaveLength(1);
  });
});
