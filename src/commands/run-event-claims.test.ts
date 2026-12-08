// revisionAnsweredElsewhere: the pre-dispatch look for another run's revision of a review. A pull
// request a person published (publishAs user) has its revisions' claims written as that person,
// so those are the claims that count, matched against the recorded identity, never the App's.
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type Db } from '../db/database.js';
import type { GitHubApi, GitHubIssueComment } from '../github/api.js';
import { revisionClaimMarker } from '../publish/revision.js';
import type { Job, PublisherRecord } from '../types.js';
import { revisionAnsweredElsewhere } from './run-event.js';

const REPO = { id: 42, fullName: 'octo/widgets' };
const PR = 5;
const SOURCE_RUN = 'run_source';
const REVIEW = 'review-1';
const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const AT = '2026-01-01T00:00:00.000Z';

const dbs: Db[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

/** A state database with the pull request on record, published as `publisher` (null: nothing recorded). */
function state(publisher: PublisherRecord | null): Db {
  const db = openDatabase(':memory:');
  dbs.push(db);
  // Only the publication and its watch row matter here, not the run that made them.
  db.exec('PRAGMA foreign_keys = OFF;');
  db.prepare(
    `INSERT INTO publications (run_id, job_id, repo_id, repo_full_name, issue_number, mode, state, branch, base_branch, pr_number, pr_url,
                               attempts, retryable, created_at, updated_at, publisher_kind, publisher_login, publisher_id)
     VALUES (?, 'job_source', ?, ?, 7, 'pr', 'published', 'updraft/issue-7', 'main', ?, 'https://github.com/octo/widgets/pull/5', 1, 0, ?, ?, ?, ?, ?)`,
  ).run(SOURCE_RUN, REPO.id, REPO.fullName, PR, AT, AT, publisher?.kind ?? null, publisher?.login ?? null, publisher?.id ?? null);
  db.prepare(
    `INSERT INTO revision_prs (repo_id, pr_number, pr_url, source_run_id, original_event_id, workflow_id, issue_number, issue_title, issue_url,
                               label, labels, action, pool, branch, base_branch, state, created_at, updated_at)
     VALUES (?, ?, 'https://github.com/octo/widgets/pull/5', ?, 'ev', 'wf', 7, 't', 'u', 'go', '[]', 'implement', 'general', 'updraft/issue-7', 'main', 'open', ?, ?)`,
  ).run(REPO.id, PR, SOURCE_RUN, AT, AT);
  return db;
}

const job = {
  repoId: REPO.id,
  repoFullName: REPO.fullName,
  envelope: {
    type: 'pull_request.changes_requested',
    revision: {
      trigger: 'updraft_review',
      pullRequest: { number: PR, url: 'https://github.com/octo/widgets/pull/5', branch: 'updraft/issue-7' },
      sourceRunId: SOURCE_RUN,
      originalEventId: 'ev',
      review: { id: REVIEW, headSha: BASE },
    },
  },
} as unknown as Job;

/** The App's API: the pull request is at HEAD, and its comments are `comments`. No person's sign-in in sight. */
function appApi(comments: GitHubIssueComment[]) {
  let identityReads = 0;
  const api = {
    async getPullRequest() {
      return { headSha: HEAD };
    },
    async listIssueComments() {
      return comments;
    },
    async getWorkerIdentity() {
      identityReads++;
      return { kind: 'app', login: 'updraft[bot]', id: 9, appSlug: 'updraft' };
    },
  } as unknown as Pick<GitHubApi, 'getPullRequest' | 'listIssueComments' | 'getWorkerIdentity'>;
  return { api, identityReads: () => identityReads };
}

const claim = (user: string, userId: number | null): GitHubIssueComment => ({
  id: 100,
  htmlUrl: 'https://github.com/octo/widgets/pull/5#issuecomment-100',
  body: `Revising.\n<!-- updraft-revision: run_other -->\n${revisionClaimMarker(REVIEW, BASE, HEAD)}`,
  user,
  userId,
});

const ALICE: PublisherRecord = { kind: 'user', login: 'alice', id: 7 };

describe('revisionAnsweredElsewhere', () => {
  it('finds the claim the recorded person wrote, with the App\'s credentials, and starts no second agent', async () => {
    const { api, identityReads } = appApi([claim('alice', 7)]);
    expect(await revisionAnsweredElsewhere(api, state(ALICE), job)).toMatch(/^superseded: another run already answered this review on pull request #5 .*run run_other/);
    // Matched against the recorded identity: the App's own identity is not what decides.
    expect(identityReads()).toBe(0);
  });

  it('does not count a claim by another account: the App, a same-named account with another id, or anyone else', async () => {
    for (const c of [claim('updraft[bot]', 9), claim('alice', 8), claim('mallory', 66)]) {
      const { api } = appApi([c]);
      expect(await revisionAnsweredElsewhere(api, state(ALICE), job), c.user!).toBeNull();
    }
  });

  it('keeps counting the worker\'s claims for a pull request the worker published, and not a person\'s', async () => {
    for (const recorded of [null, { kind: 'worker' as const, login: 'updraft[bot]', id: null }]) {
      expect(await revisionAnsweredElsewhere(appApi([claim('updraft[bot]', 9)]).api, state(recorded), job)).toMatch(/^superseded: /);
      expect(await revisionAnsweredElsewhere(appApi([claim('alice', 7)]).api, state(recorded), job)).toBeNull();
    }
  });
});
