import { DynamoDBClient, GetItemCommand } from '@aws-sdk/client-dynamodb';
import { jobFinishedDetail, type JobFinishedDetail, type SummaryItem } from '../jobs/job-finished-event.js';
import type { Store } from '../store/store.js';

/**
 * One team run job, for the caller that started it (docs/team-runs.md): whether it has finished
 * and, once it has, the very detail its Job Finished event has. The caller can therefore learn how
 * its own jobs went without the installation's events being on, or after missing one.
 */

const JOB_ID = /^job_[A-Za-z0-9_-]{8,64}$/;

export type TeamRunJobStatus =
  | { status: 200; jobId: string; state: 'running' }
  | { status: 200; jobId: string; state: 'finished'; job: JobFinishedDetail }
  | { status: 404; disposition: 'job_not_found' };

export interface TeamRunJobStatusDeps {
  /** The key's installation: the only one whose jobs are read. */
  installationId: number;
  /** The stack name the job's events carry. */
  stack: string;
  store: Pick<Store, 'getJobSummary'>;
  /** The job's summary as DynamoDB holds it, which is what the event is built from. */
  readSummary(installationId: number, createdAt: string, jobId: string): Promise<SummaryItem | undefined>;
}

export function createTeamRunJobStatus({ installationId, stack, store, readSummary }: TeamRunJobStatusDeps) {
  const notFound = { status: 404, disposition: 'job_not_found' } as const;
  return async (jobId: string | undefined): Promise<TeamRunJobStatus> => {
    if (!jobId || !JOB_ID.test(jobId)) return notFound;
    const summary = await store.getJobSummary(installationId, jobId);
    // A team run key says nothing about the installation's other jobs, not even that one exists.
    if (!summary?.teamRun) return notFound;
    if (summary.status !== 'finished') return { status: 200, jobId, state: 'running' };
    const item = await readSummary(installationId, summary.createdAt, jobId);
    const job = item && jobFinishedDetail(item, stack);
    return job ? { status: 200, jobId, state: 'finished', job } : notFound;
  };
}

export function dynamoSummaryReader(tableName: string, client: Pick<DynamoDBClient, 'send'> = new DynamoDBClient({})): TeamRunJobStatusDeps['readSummary'] {
  return async (installationId, createdAt, jobId) => {
    const { Item } = await client.send(new GetItemCommand({
      TableName: tableName,
      Key: { pk: { S: `TENANT#${installationId}` }, sk: { S: `JOB#${createdAt}#${jobId}` } },
      // The summary was just read as finished: never an older copy of it.
      ConsistentRead: true,
    }));
    return Item as SummaryItem | undefined;
  };
}
