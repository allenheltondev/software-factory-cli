import type { JobStep } from './lifecycle.js';

function seconds(start?: string, end?: string) {
  const delta = start && end ? Date.parse(end) - Date.parse(start) : NaN;
  return delta >= 0 ? delta / 1000 : null;
}

// Shared by get_job and the Job Finished contract used for push and polling.
export function measurements(createdAt: string, startedAt: string | undefined, finishedAt: string | undefined, steps: JobStep[]) {
  // Revisions can touch the same files. Keep only the last writer's diff against its base.
  const change = steps.findLast(step => step.kind !== 'review')?.change;
  return {
    queueWaitSeconds: seconds(createdAt, startedAt),
    runSeconds: seconds(startedAt, finishedAt),
    reviewAttempts: steps.length ? steps.filter(step => step.kind === 'review').length : null,
    diff: {
      filesChanged: change?.files ?? null,
      additions: change?.insertions ?? null,
      deletions: change?.deletions ?? null,
      commits: change?.commits ?? null,
    },
  };
}
