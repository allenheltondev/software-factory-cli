// What a running job tells the broker about itself (runner/progress.mjs), read from the log file
// that Updraft's own logger writes.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBrokerClient } from '../image/runner/broker.mjs';
import { createProgressReporter } from '../image/runner/progress.mjs';
import { createLogger } from '../../../src/util/log.js';
import { COOLDOWN_WAIT_MESSAGE } from '../../../src/worker/drain.js';

describe('createProgressReporter', () => {
  let dir;
  let runsDir;
  let logFile;
  let clock;
  let sent;
  let stderr;
  let updraft;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'updraft-progress-'));
    logFile = path.join(dir, 'logs', 'updraft.log');
    runsDir = path.join(dir, 'logs', 'runs');
    await fs.mkdir(runsDir, { recursive: true });
    clock = Date.now();
    sent = [];
    stderr = '';
    // As run-event makes it: stderr for people, JSON to the file.
    updraft = createLogger({ stream: { write: (s) => { stderr += s; } }, file: logFile, env: {} }).child({ delivery: 'd-1' });
  });
  afterEach(() => fs.rm(dir, { recursive: true, force: true }));
  const reporter = (over = {}) => createProgressReporter({ send: async (r) => { sent.push(r); }, logFile, runsDir, now: () => clock, intervalMs: 60_000, ...over });

  it('follows the steps through Updraft\'s real logger, whose stderr is not JSON, and sends none of its text', async () => {
    const p = reporter();
    updraft.info('run started', { kind: 'implement', agent: 'claude', issue: 12, logPath: '/secret/path' });
    clock = Date.now();
    await p.poll();
    expect(() => JSON.parse(stderr)).toThrow();
    expect(sent.at(-1)).toEqual({ phase: 'agent', step: 'implement', agent: 'claude', idleSeconds: 0 });
    updraft.info('run finished', { agent: 'claude' });
    await p.poll();
    expect(sent.at(-1)).toEqual({ phase: 'working', idleSeconds: 0 });
    updraft.info('run started', { kind: 'review', agent: 'codex' });
    await p.poll();
    expect(sent.at(-1)).toMatchObject({ phase: 'agent', step: 'review', agent: 'codex' });
    // Nothing new: nothing is sent before the next report is due.
    const count = sent.length;
    await p.poll();
    expect(sent).toHaveLength(count);
    clock += 61_000;
    await p.poll();
    expect(sent).toHaveLength(count + 1);
  });

  it('keeps the end of a usage-limit wait where it is, in every report, before and after it', async () => {
    const p = reporter();
    updraft.info(COOLDOWN_WAIT_MESSAGE, { cooldownEndsAt: new Date(clock + 600_000).toISOString(), jobs: ['j'] });
    const ends = [];
    for (const minutes of [0, 5, 10, 30, 70]) {
      const at = clock + minutes * 60_000;
      const from = clock;
      clock = at;
      await p.poll();
      expect(sent.at(-1)).toMatchObject({ phase: 'waiting', waitReason: 'usage_limit' });
      ends.push(at + sent.at(-1).waitSeconds * 1000 - from);
      clock = from;
    }
    expect(new Set(ends.map((e) => Math.round(e / 1000)))).toEqual(new Set([600]));
    expect(sent.at(-1).waitSeconds).toBe(600 - 70 * 60);
  });

  it('counts an agent writing its transcript as work; Updraft\'s hourly sign of life and an earlier command\'s log not', async () => {
    updraft.info('run started', { kind: 'review', agent: 'codex' }); // before this command
    const p = reporter();
    clock += 1_200_000;
    updraft.info('worker alive', { polls: 3 });
    await p.poll();
    expect(sent).toEqual([{ phase: 'working', idleSeconds: 1200 }]);
    await fs.mkdir(path.join(runsDir, 'run_1'));
    const file = path.join(runsDir, 'run_1', 'run.log');
    await fs.writeFile(file, 'x');
    clock += 61_000;
    await fs.utimes(file, new Date(clock - 60_000), new Date(clock - 60_000));
    await p.poll();
    expect(sent.at(-1).idleSeconds).toBe(60);
  });

  it('takes up a line written in pieces, and a log that was cut', async () => {
    const p = reporter();
    const text = `${JSON.stringify({ msg: 'run started', kind: 'implement', agent: 'claude' })}\n`;
    await fs.writeFile(logFile, `x\n${text.slice(0, 20)}`);
    await p.poll();
    await fs.appendFile(logFile, text.slice(20));
    await p.poll();
    expect(sent.at(-1)).toMatchObject({ step: 'implement' });
    await fs.writeFile(logFile, `${JSON.stringify({ msg: 'run finished' })}\n`);
    await p.poll();
    expect(sent.at(-1)).toMatchObject({ phase: 'working' });
  });

  it.runIf(process.platform !== 'win32')('never follows a link in place of the log or its directory', async () => {
    const elsewhere = path.join(dir, 'elsewhere');
    await fs.mkdir(elsewhere);
    await fs.writeFile(path.join(elsewhere, 'updraft.log'), `${JSON.stringify({ msg: 'run started', kind: 'review' })}\n`);
    const p = reporter();
    await fs.symlink(path.join(elsewhere, 'updraft.log'), logFile);
    await p.poll();
    await fs.rm(path.join(dir, 'logs'), { recursive: true });
    await fs.symlink(elsewhere, path.join(dir, 'logs'));
    await p.poll();
    expect(sent).toEqual([{ phase: 'working', idleSeconds: 0 }]);
  });

  it('never fails the job, and stops asking a broker that does not know reports', async () => {
    const logs = [];
    let calls = 0;
    const client = createBrokerClient({ functionName: 'b', jobId: 'job_abc12345', jobToken: 'a'.repeat(43), region: 'r' }, { invoke: async (_fn, body) => { calls++; expect(body).toMatchObject({ action: 'progress', progress: { phase: 'agent' } }); return { ok: false, error: 'bad_request' }; } });
    const p = reporter({ send: client.progress, log: (m) => logs.push(m) });
    updraft.info('run started', { agent: 'claude' });
    await p.poll();
    updraft.info('run started', { agent: 'claude' });
    await p.poll();
    expect(calls).toBe(1);
    expect(logs).toHaveLength(1);
  });
});
