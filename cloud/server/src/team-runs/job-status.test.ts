import type { GetItemCommand } from '@aws-sdk/client-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import { enrichFinishedJobs } from '../job-finished-lambda.js';
import type { SummaryItem } from '../jobs/job-finished-event.js';
import type { JobSummary } from '../store/store.js';
import { createTeamRunJobStatus, dynamoSummaryReader } from './job-status.js';

const JOB = 'job_FHwqZTUE2ZfQAMeD';
const createdAt = '2026-12-22T18:00:00.000Z';
const teamRun = { runKey: 'pilot:t1:1', team: 'mistral', tags: { benchmarkId: 'pilot', taskId: 't1', trial: 1 } };
const item = (extra: SummaryItem = {}): SummaryItem => ({
  pk: { S: 'TENANT#42' }, sk: { S: `JOB#${createdAt}#${JOB}` }, jobId: { S: JOB }, repository: { S: 'owner/app' },
  createdAt: { S: createdAt }, finishedAt: { S: '2026-12-22T18:10:00.000Z' }, durationSeconds: { N: '600' },
  status: { S: 'finished' }, outcome: { S: 'succeeded' }, issue: { N: '123' },
  teamRun: { M: { runKey: { S: 'pilot:t1:1' }, team: { S: 'mistral' }, tags: { M: { benchmarkId: { S: 'pilot' }, taskId: { S: 't1' }, trial: { N: '1' } } } } },
  detail: { M: { updraftOutcome: { S: 'succeeded' }, logs: { L: [{ S: 'secret-log-path' }] } } },
  ...extra,
});

function status(summary: Partial<JobSummary> | null, stored: SummaryItem | undefined = item()) {
  const getJobSummary = vi.fn(async () => summary && ({ jobId: JOB, createdAt, status: 'finished', teamRun, ...summary }) as JobSummary);
  const readSummary = vi.fn(async (): Promise<SummaryItem | undefined> => stored);
  return { getJobSummary, readSummary, read: createTeamRunJobStatus({ installationId: 42, stack: 'updraft-cloud', store: { getJobSummary }, readSummary }) };
}

describe('team run job status', () => {
  it('answers a finished job with exactly the detail its event has', async () => {
    const pr = item({ detail: { M: { ...item().detail!.M, prUrl: { S: 'https://github.com/owner/app/pull/513' }, prNumber: { N: '513' }, prHeadSha: { S: 'a'.repeat(40) } } } });
    const { read, getJobSummary, readSummary } = status({}, pr);
    const answer = await read(JOB);
    const [event] = await enrichFinishedJobs([{ eventName: 'MODIFY', dynamodb: { NewImage: pr, OldImage: { status: { S: 'launched' } } } }], 'updraft-cloud', async () => true);
    expect(answer).toEqual({ status: 200, jobId: JOB, state: 'finished', job: event });
    expect(answer).toMatchObject({ job: { tenantId: '42', tags: { benchmarkId: 'pilot', team: 'mistral' }, pr: { number: 513, headSha: 'a'.repeat(40) } } });
    expect(JSON.stringify(answer)).not.toContain('secret-log-path');
    expect(getJobSummary).toHaveBeenCalledWith(42, JOB);
    expect(readSummary).toHaveBeenCalledWith(42, createdAt, JOB);
  });

  it('answers a finished job that opened no pull request', async () => {
    const answer = await status({}).read(JOB);
    expect(answer).toMatchObject({ state: 'finished', job: { outcome: 'succeeded' } });
    expect((answer as { job: { pr?: unknown } }).job.pr).toBeUndefined();
  });

  it('says a job is still running', async () => {
    const { read, readSummary } = status({ status: 'launched' });
    expect(await read(JOB)).toEqual({ status: 200, jobId: JOB, state: 'running' });
    expect(readSummary).not.toHaveBeenCalled();
  });

  it('answers the same 404 for a job that is not there, not a team run or gone meanwhile', async () => {
    const notFound = { status: 404, disposition: 'job_not_found' };
    expect(await status(null).read(JOB)).toEqual(notFound);
    expect(await status({ teamRun: undefined }).read(JOB)).toEqual(notFound);
    const gone = status({});
    gone.readSummary.mockResolvedValue(undefined);
    expect(await gone.read(JOB)).toEqual(notFound);
  });

  it.each([undefined, '', 'job_x', '../job_FHwqZTUE2ZfQAMeD', 'META'])('reads nothing for the id %s', async (id) => {
    const { read, getJobSummary } = status({});
    expect(await read(id)).toEqual({ status: 404, disposition: 'job_not_found' });
    expect(getJobSummary).not.toHaveBeenCalled();
  });

  it('reads the summary by its key, in the installation\'s own partition', async () => {
    const send = vi.fn(async (_command: GetItemCommand) => ({ Item: item() }));
    expect(await dynamoSummaryReader('T', { send } as never)(42, createdAt, JOB)).toEqual(item());
    expect(send.mock.calls[0]![0].input).toMatchObject({ TableName: 'T', Key: { pk: { S: 'TENANT#42' }, sk: { S: `JOB#${createdAt}#${JOB}` } } });
  });
});
