import { describe, expect, it } from 'vitest';
import { configSchema } from '../../../../src/config/schema.js';
import { BENCHMARK_LABEL, TeamRunError, benchmarkIdentityOf, benchmarkTagsOf, pinTeamRunConfig, teamRunJobIds } from './config.js';

const published = () => configSchema.parse({
  version: 1,
  dispatch: { allowedActors: ['alice'] },
  agents: { fast: { adapter: 'claude', model: 'fast-1' }, deep: { adapter: 'codex', model: 'deep-2', effort: 'high' }, off: { adapter: 'claude', enabled: false } },
  pools: { builders: { agents: ['fast'] }, deep: { agents: ['deep'] }, idle: { agents: ['off'] }, reviewers: { agents: ['deep'] } },
  actions: { build: { prompt: 'prompts/build.md' } },
  repositories: {
    'owner/sandbox': {
      id: 1, publish: 'pr', review: { pool: 'reviewers' }, revise: true, maxRevisions: 2, autoMerge: 'squash', ciFix: true,
      workflows: [
        { id: 'build', action: 'build', pool: 'builders', trigger: { event: 'issue.labeled', label: 'updraft:ready' },
          tiers: { pools: { routine: 'builders', standard: 'builders', complex: 'deep' } } },
        { id: 'other', action: 'build', pool: 'builders', trigger: { event: 'issue.labeled', label: 'updraft:other' } },
      ],
    },
    'owner/elsewhere': { id: 2, workflows: [{ id: 'build', action: 'build', pool: 'builders', trigger: { event: 'issue.labeled', label: 'updraft:ready' } }] },
  },
});

describe('team run configuration', () => {
  it('runs the workflow with the team writing the code, on the benchmark label, and its review loop as published', () => {
    const config = published();
    const pinned = pinTeamRunConfig(config, { repository: 'owner/sandbox', workflowId: 'build', team: 'deep', executionId: 'bench-1' });
    expect(configSchema.parse(pinned)).toMatchObject({
      maxConcurrent: 1,
      repositories: { 'owner/sandbox': { publish: 'pr', review: { pool: 'reviewers' }, revise: true, maxRevisions: 2,
        workflows: [{ id: 'bench-1', pool: 'deep', trigger: { event: 'issue.labeled', label: BENCHMARK_LABEL } }] } },
    });
    const repo = pinned.repositories['owner/sandbox']!;
    // One workflow of one repository; nothing that reaches past the job; routing fixed to the team.
    expect(Object.keys(pinned.repositories)).toEqual(['owner/sandbox']);
    expect(repo.workflows).toHaveLength(1);
    for (const off of ['autoMerge', 'autoMergeRequiredChecks', 'autoMergeWaitMinutes', 'ciFix', 'dependencies']) expect(repo).not.toHaveProperty(off);
    expect(repo.workflows[0]).not.toHaveProperty('tiers');
    // The published config is not changed.
    expect(config).toEqual(published());
  });

  it('refuses a team that is no pool, or has no enabled agent, and a workflow that is not published', () => {
    const config = published();
    expect(() => pinTeamRunConfig(config, { repository: 'owner/sandbox', workflowId: 'build', team: 'missing' })).toThrow(TeamRunError);
    expect(() => pinTeamRunConfig(config, { repository: 'owner/sandbox', workflowId: 'build', team: 'idle' })).toThrow(TeamRunError);
    expect(() => pinTeamRunConfig(config, { repository: 'owner/sandbox', workflowId: 'missing', team: 'deep' })).toThrow('not published');
  });

  it('gives each benchmarkId, taskId, team and trial its own job, and keeps bounded identities only', () => {
    const ids = (team: string, trial?: number) => teamRunJobIds(55, { benchmarkId: 'pilot', taskId: 'task-1', team, ...(trial ? { trial } : {}) }).jobId;
    expect(new Set([ids('a'), ids('b'), ids('a', 2), ids('a', 3)]).size).toBe(4);
    expect(ids('a')).toBe(ids('a'));
    expect(teamRunJobIds(55, { benchmarkId: 'pilot', taskId: 'task-1', team: 'a' }).deliveryId).toMatch(/^bench-[0-9a-f]{40}$/);
    expect(benchmarkIdentityOf({ runId: 'pilot', caseId: 'task-1', arm: 'a', team: 'a', trial: 2 })).toEqual({ runId: 'pilot', caseId: 'task-1', arm: 'a', team: 'a', trial: 2 });
    expect(benchmarkIdentityOf({ runId: 'pilot', caseId: 'task-1', arm: 'a', team: '../x' })).toBeUndefined();
    expect(benchmarkIdentityOf({ runId: 'pilot', caseId: 'task-1', arm: 'a', trial: 21 })).toBeUndefined();
    expect(benchmarkTagsOf({ runId: 'pilot', caseId: 'task-1', arm: 'a', team: 'a', trial: 2 })).toEqual({ benchmarkId: 'pilot', taskId: 'task-1', team: 'a', trial: 2 });
  });
});
