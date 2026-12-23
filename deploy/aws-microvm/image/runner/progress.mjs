// What a running job is doing, told to the job broker while it runs (broker.ts, `progress`): its
// logs, steps and telemetry only leave the microVM when it finishes, so without this a job that
// works for an hour and one that hangs look the same from outside.
//
// Read from two places, neither of them the agents' words: Updraft's own JSON log lines (which
// step runs, or that it waits for a usage limit) and when a run's log files last grew (an agent
// at work writes to its transcript). Only the names, codes and ages below are sent.
import fs from 'node:fs/promises';
import path from 'node:path';

export const PROGRESS_INTERVAL_MS = 60_000;
/** Updraft's hourly sign of life says nothing about the work. */
const NOT_ACTIVITY = new Set(['worker alive']);
/** src/worker/drain.ts, COOLDOWN_WAIT_MESSAGE. */
const COOLDOWN_WAIT = 'waiting for a usage-limit cooldown to end';
const STEPS = new Set(['implement', 'review', 'revision']);
const AGENT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const MAX_LINE = 64 * 1024;

/** When any file of any run last changed (epoch ms), or 0. Links are not followed: the job user owns these directories. */
export async function lastRunWrite(runsDir) {
  let latest = 0;
  const list = async (dir) => fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const run of await list(runsDir)) {
    if (!run.isDirectory()) continue;
    const dir = path.join(runsDir, run.name);
    for (const file of await list(dir)) {
      if (!file.isFile()) continue;
      const stat = await fs.lstat(path.join(dir, file.name)).catch(() => null);
      if (stat && stat.mtimeMs > latest) latest = stat.mtimeMs;
    }
  }
  return latest;
}

/**
 * @param {{ send: (report: object) => Promise<unknown>, runsDir: string, now?: () => number,
 *   intervalMs?: number, log?: (message: string) => void }} options
 * `send` failing never affects the job. Ages are sent rather than times: the clocks may differ.
 */
export function createProgressReporter({ send, runsDir, now = Date.now, intervalMs = PROGRESS_INTERVAL_MS, log = () => {} }) {
  let state = { phase: 'working' };
  let lastActivity = now();
  let pending = '';
  let timer;
  let stopped = false;
  let warned = false;
  let sending = Promise.resolve();

  async function report() {
    if (stopped) return;
    const at = now();
    lastActivity = Math.max(lastActivity, Math.min(at, await lastRunWrite(runsDir)));
    const { waitUntil, ...rest } = state;
    try {
      await send({
        ...rest,
        idleSeconds: Math.max(0, Math.round((at - lastActivity) / 1000)),
        ...(waitUntil !== undefined ? { waitSeconds: Math.max(0, Math.round((waitUntil - at) / 1000)) } : {}),
      });
    } catch (error) {
      // A broker from before progress reports answers bad_request: it will not learn meanwhile.
      if (/bad_request/.test(error?.message ?? '')) stop();
      if (!warned) log(`could not report the job's progress: ${error?.message ?? error}`);
      warned = true;
    }
  }
  /** One report at a time, in order. */
  const queueReport = () => (sending = sending.then(report));
  function stop() {
    stopped = true;
    clearInterval(timer);
  }
  function takeLine(line) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      entry = {};
    }
    if (entry === null || typeof entry !== 'object' || NOT_ACTIVITY.has(entry.msg)) return;
    lastActivity = now();
    const agent = typeof entry.agent === 'string' && AGENT.test(entry.agent) ? { agent: entry.agent } : {};
    if (entry.msg === 'run started') {
      state = { phase: 'agent', ...(STEPS.has(entry.kind) ? { step: entry.kind } : {}), ...agent };
    } else if (entry.msg === 'run finished') {
      state = { phase: 'working' };
    } else if (entry.msg === COOLDOWN_WAIT) {
      const until = Date.parse(entry.cooldownEndsAt);
      state = { phase: 'waiting', waitReason: 'usage_limit', ...(Number.isFinite(until) ? { waitUntil: until } : {}) };
    } else return;
    void queueReport();
  }

  return {
    start() {
      void queueReport();
      timer = setInterval(() => void queueReport(), intervalMs);
      timer.unref?.();
    },
    /** Updraft's stderr as it arrives, in whatever pieces. */
    observe(text) {
      if (stopped) return;
      pending += text;
      const lines = pending.split('\n');
      pending = lines.pop().slice(-MAX_LINE);
      for (const line of lines) if (line.trim() !== '') takeLine(line);
    },
    stop,
    /** Resolves when no report is on its way (tests). */
    settled: () => sending,
  };
}
