import { describe, expect, it } from 'vitest';
import { configSchema } from '../../../../src/config/schema.js';
import { TEAM_RUN_LABEL, TeamRunError, isRunKey, jobTagsOf, pinTeamRunConfig, storedPinnedBaseShaOf, storedTeamRunOf, teamRunIdentityOf, teamRunJobIds, teamRunTagsOf } from './config.js';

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

describe('a job stored before team runs', () => {
  it('is read as the team run it was', () => {
    expect(storedTeamRunOf({ benchmark: { runId: 'pilot', caseId: 'task-1', arm: 'alpha', team: 'alpha', trial: 2 } })).toEqual({
      runKey: 'pilot:task-1:2', team: 'alpha', tags: { benchmarkId: 'pilot', taskId: 'task-1', trial: 2 },
      legacy: { runId: 'pilot', caseId: 'task-1', arm: 'alpha', team: 'alpha', trial: 2 },
    });
    // No trial was the first; no team was the per-agent dispatch, named by its arm.
    const arm = storedTeamRunOf({ benchmark: { runId: 'pilot', caseId: 'task-1', arm: 'fast' } })!;
    expect(arm).toMatchObject({ runKey: 'pilot:task-1:1', team: 'fast', tags: { benchmarkId: 'pilot', taskId: 'task-1' } });
    expect(jobTagsOf(arm)).toEqual({ benchmarkId: 'pilot', taskId: 'task-1', arm: 'fast' });
  });

  it('is not one when its identity is not whole, and a team run identity wins', () => {
    for (const benchmark of [undefined, null, 'x', [], {}, { runId: 'pilot', caseId: 'task-1' }, { runId: 'pilot', caseId: 'task-1', arm: 'a b' },
      { runId: 'pilot', caseId: 'task-1', arm: 'a', team: 7 }, { runId: 'pilot', caseId: 'task-1', arm: 'a', trial: 0 }, { runId: 'pilot', caseId: 'task-1', arm: 'a', trial: 21 }]) {
      expect(storedTeamRunOf({ benchmark })).toBeUndefined();
    }
    const stored = storedTeamRunOf({ teamRun: { runKey: 'r1', team: 'beta' }, benchmark: { runId: 'pilot', caseId: 'task-1', arm: 'alpha' } });
    expect(stored).toEqual({ runKey: 'r1', team: 'beta', tags: {} });
  });

  it('keeps the commit it was pinned to', () => {
    expect(storedPinnedBaseShaOf({ benchmarkBaseSha: 'a'.repeat(40) })).toBe('a'.repeat(40));
    expect(storedPinnedBaseShaOf({ pinnedBaseSha: 'b'.repeat(40), benchmarkBaseSha: 'a'.repeat(40) })).toBe('b'.repeat(40));
    expect(storedPinnedBaseShaOf({ benchmarkBaseSha: 7 })).toBeUndefined();
  });
});

describe('team run configuration', () => {
  it('runs the workflow with the team writing the code, on the team run label, and its review loop as published', () => {
    const config = { ...published(), maxConcurrent: 9 };
    const pinned = pinTeamRunConfig(config, { repository: 'owner/sandbox', workflowId: 'build', team: 'deep', executionId: 'team-1' });
    expect(configSchema.parse(pinned)).toMatchObject({
      // As published, not a 1 of its own.
      maxConcurrent: 9,
      repositories: { 'owner/sandbox': { publish: 'pr', review: { pool: 'reviewers' }, revise: true, maxRevisions: 2,
        workflows: [{ id: 'team-1', pool: 'deep', trigger: { event: 'issue.labeled', label: TEAM_RUN_LABEL } }] } },
    });
    const repo = pinned.repositories['owner/sandbox']!;
    // One workflow of one repository; nothing that reaches past the job; routing fixed to the team.
    expect(Object.keys(pinned.repositories)).toEqual(['owner/sandbox']);
    expect(repo.workflows).toHaveLength(1);
    for (const off of ['autoMerge', 'autoMergeRequiredChecks', 'autoMergeWaitMinutes', 'ciFix', 'dependencies']) expect(repo).not.toHaveProperty(off);
    expect(repo.workflows[0]).not.toHaveProperty('tiers');
    // The published config is not changed.
    expect(config).toEqual({ ...published(), maxConcurrent: 9 });
  });

  it('refuses a team that is no pool, or has no enabled agent, and a workflow that is not published', () => {
    const config = published();
    expect(() => pinTeamRunConfig(config, { repository: 'owner/sandbox', workflowId: 'build', team: 'missing' })).toThrow(TeamRunError);
    expect(() => pinTeamRunConfig(config, { repository: 'owner/sandbox', workflowId: 'build', team: 'idle' })).toThrow(TeamRunError);
    expect(() => pinTeamRunConfig(config, { repository: 'owner/sandbox', workflowId: 'missing', team: 'deep' })).toThrow('not published');
  });

  it('gives each run key and team its own job, the same one every time', () => {
    const ids = (runKey: string, team: string) => teamRunJobIds(55, { runKey, team }).jobId;
    expect(new Set([ids('pilot:task-1:1', 'a'), ids('pilot:task-1:1', 'b'), ids('pilot:task-1:2', 'a'), ids('pilot:task-2:1', 'a')]).size).toBe(4);
    expect(ids('pilot:task-1:1', 'a')).toBe(ids('pilot:task-1:1', 'a'));
    expect(teamRunJobIds(56, { runKey: 'pilot:task-1:1', team: 'a' }).jobId).not.toBe(ids('pilot:task-1:1', 'a'));
    expect(teamRunJobIds(55, { runKey: 'pilot:task-1:1', team: 'a' }).deliveryId).toMatch(/^team-[0-9a-f]{40}$/);
    expect(isRunKey('pilot:task-1:1')).toBe(true);
    for (const bad of ['', ':x', 'a b', 'x'.repeat(201), 7]) expect(isRunKey(bad)).toBe(false);
  });

  it('keeps a caller\'s tags as given, and only tags', () => {
    expect(teamRunTagsOf(undefined)).toEqual({});
    expect(teamRunTagsOf({ benchmarkId: 'pilot', taskId: 'task-1', trial: 2, note: 'first pass' })).toEqual({ benchmarkId: 'pilot', taskId: 'task-1', trial: 2, note: 'first pass' });
    const many = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`t${i}`, i]));
    for (const bad of [null, [], 'x', { team: 'a' }, { '1x': 'a' }, { a: '' }, { a: 'x'.repeat(129) }, { a: 'line\nbreak' }, { a: 1.5 }, { a: true }, { a: {} }, many]) {
      expect(teamRunTagsOf(bad)).toBeUndefined();
    }
  });

  it('reads a stored identity back, and reports its tags with the team', () => {
    const identity = { runKey: 'pilot:task-1:2', team: 'a', tags: { benchmarkId: 'pilot', taskId: 'task-1', trial: 2 } };
    expect(teamRunIdentityOf(identity)).toEqual(identity);
    expect(teamRunIdentityOf({ runKey: 'pilot', team: 'a' })).toEqual({ runKey: 'pilot', team: 'a', tags: {} });
    for (const bad of [null, [], { runKey: 'pilot', team: '../x' }, { runKey: ' ', team: 'a' }, { runKey: 'pilot', team: 'a', tags: { team: 'b' } }, { runId: 'pilot', caseId: 't', arm: 'a' }]) {
      expect(teamRunIdentityOf(bad)).toBeUndefined();
    }
    expect(jobTagsOf(identity)).toEqual({ benchmarkId: 'pilot', taskId: 'task-1', trial: 2, team: 'a' });
  });
});
