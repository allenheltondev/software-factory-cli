// What a running job is doing, told to the job broker while it runs (broker.ts, `progress`): its
// logs, steps and telemetry only leave the microVM when it finishes, so without this a job that
// works for an hour and one that hangs look the same from outside.
//
// Read from two places, neither of them the agents' words: Updraft's own JSON log file (which
// step runs, or that it waits for a usage limit; its stderr has the same lines, but laid out for
// people) and when a run's log files last grew (an agent at work writes to its transcript). Only
// the names, codes and ages below are sent.
import { constants as fsConstants, lstatSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

export const PROGRESS_INTERVAL_MS = 60_000;
/** How often the log is looked at, so that a new step is reported soon after it starts. */
export const PROGRESS_POLL_MS = 5_000;
/** Updraft's hourly sign of life says nothing about the work. */
const NOT_ACTIVITY = new Set(['worker alive']);
/** src/worker/drain.ts, COOLDOWN_WAIT_MESSAGE. */
const COOLDOWN_WAIT = 'waiting for a usage-limit cooldown to end';
const STEPS = new Set(['implement', 'review', 'revision']);
const AGENT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const MAX_LINE = 64 * 1024;
const MAX_READ = 4 * 1024 * 1024;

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
 * What was appended to the file since `offset`, and the offset after it. The job user owns the
 * directory, so only a regular file at that very place is read: no link, and nothing that blocks.
 */
async function readAppended(file, offset) {
  const nothing = { text: Buffer.alloc(0), offset };
  let handle;
  try {
    const dir = path.dirname(file);
    if ((await fs.realpath(dir)) !== path.join(await fs.realpath(path.dirname(dir)), path.basename(dir))) return nothing;
    handle = await fs.open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile()) return nothing;
    const from = stat.size < offset ? 0 : offset; // replaced or cut: from its start
    const buffer = Buffer.alloc(Math.min(stat.size - from, MAX_READ));
    const { bytesRead } = buffer.length ? await handle.read(buffer, 0, buffer.length, from) : { bytesRead: 0 };
    return { text: buffer.subarray(0, bytesRead), offset: from + bytesRead };
  } catch {
    return nothing; // not written yet
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * @param {{ send: (report: object) => Promise<unknown>, logFile: string, runsDir: string, now?: () => number,
 *   intervalMs?: number, pollMs?: number, log?: (message: string) => void }} options
 * `logFile` is Updraft's JSON-lines log (logs/updraft.log); what it holds already is an earlier
 * command's and is skipped. `send` failing never affects the job. Ages are sent rather than times:
 * the clocks may differ.
 */
export function createProgressReporter({ send, logFile, runsDir, now = Date.now, intervalMs = PROGRESS_INTERVAL_MS, pollMs = PROGRESS_POLL_MS, log = () => {} }) {
  let state = { phase: 'working' };
  let lastActivity = now();
  let offset = lstatSync(logFile, { throwIfNoEntry: false })?.size ?? 0;
  let pending = Buffer.alloc(0);
  let reportedAt = -Infinity;
  let timer;
  let stopped = false;
  let warned = false;
  let sending = Promise.resolve();

  async function report() {
    const at = now();
    reportedAt = at;
    lastActivity = Math.max(lastActivity, Math.min(at, await lastRunWrite(runsDir)));
    const { waitUntil, ...rest } = state;
    try {
      await send({
        ...rest,
        idleSeconds: Math.max(0, Math.round((at - lastActivity) / 1000)),
        // Negative once it is over: the end stays the same moment in every report, so a job that
        // hangs after its wait is found.
        ...(waitUntil !== undefined ? { waitSeconds: Math.round((waitUntil - at) / 1000) } : {}),
      });
    } catch (error) {
      // A broker from before progress reports answers bad_request: it will not learn meanwhile.
      if (/bad_request/.test(error?.message ?? '')) stop();
      if (!warned) log(`could not report the job's progress: ${error?.message ?? error}`);
      warned = true;
    }
  }
  /** Reads what is new in the log, and reports if the phase changed or a report is due. */
  async function poll(due) {
    if (stopped) return;
    const read = await readAppended(logFile, offset);
    offset = read.offset;
    let changed = false;
    if (read.text.length) {
      const text = Buffer.concat([pending, read.text]);
      const end = text.lastIndexOf(10) + 1;
      pending = Buffer.from(text.subarray(Math.max(end, text.length - MAX_LINE)));
      for (const line of text.subarray(0, end).toString('utf8').split('\n')) if (line.trim() !== '' && takeLine(line)) changed = true;
    }
    if (!stopped && (due || changed || now() - reportedAt >= intervalMs)) await report();
  }
  /** One at a time, in order. */
  const queuePoll = (due) => (sending = sending.then(() => poll(due)));
  function stop() {
    stopped = true;
    clearInterval(timer);
  }
  /** Whether the line changed what the job is doing. */
  function takeLine(line) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      return false;
    }
    if (entry === null || typeof entry !== 'object' || NOT_ACTIVITY.has(entry.msg)) return false;
    // When it was logged, by this machine's clock; never later than now.
    const at = Date.parse(entry.at);
    lastActivity = Math.max(lastActivity, Number.isFinite(at) ? Math.min(at, now()) : now());
    const agent = typeof entry.agent === 'string' && AGENT.test(entry.agent) ? { agent: entry.agent } : {};
    if (entry.msg === 'run started') {
      state = { phase: 'agent', ...(STEPS.has(entry.kind) ? { step: entry.kind } : {}), ...agent };
    } else if (entry.msg === 'run finished') {
      state = { phase: 'working' };
    } else if (entry.msg === COOLDOWN_WAIT) {
      const until = Date.parse(entry.cooldownEndsAt);
      state = { phase: 'waiting', waitReason: 'usage_limit', ...(Number.isFinite(until) ? { waitUntil: until } : {}) };
    } else return false;
    return true;
  }

  return {
    start() {
      void queuePoll(true);
      timer = setInterval(() => void queuePoll(false), Math.min(pollMs, intervalMs));
      timer.unref?.();
    },
    stop,
    /** Looks at the log now rather than at the next poll (tests). */
    poll: () => queuePoll(false),
  };
}
