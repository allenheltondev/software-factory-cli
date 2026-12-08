import type { RepoRef } from '../types.js';
import type { WorkerIdentity } from './credentials.js';

/**
 * The GitHub surface Updraft needs. `client.ts` implements it over the REST
 * API using the active `gh` account's token; tests use in-memory fakes.
 */

export interface GitHubRepo {
  id: number;
  fullName: string;
  owner: string;
  name: string;
  private: boolean;
  archived: boolean;
  defaultBranch: string;
  description: string | null;
  permissions: { admin: boolean; push: boolean; pull: boolean } | null;
  /** Which merge methods the repository allows; absent or null when GitHub did not say. */
  mergeMethods?: { squash: boolean; merge: boolean; rebase: boolean } | null;
}

export interface GitHubLabel {
  name: string;
  color: string;
  description: string | null;
}

export interface GitHubIssueEvent {
  id: number;
  /** e.g. 'labeled', 'unlabeled', 'closed' */
  event: string;
  createdAt: string;
  actor: string | null;
  /** Present for labeled/unlabeled events. */
  label: string | null;
  issue: { number: number; title: string; htmlUrl: string; isPullRequest: boolean } | null;
}

export interface GitHubIssue {
  number: number;
  title: string;
  /** Markdown body; '' when the issue has none. */
  body: string;
  htmlUrl: string;
  state: 'open' | 'closed';
  labels: string[];
  isPullRequest: boolean;
  /** Who opened it, when the client reports it (null: unknown). Anyone can type a marker into an issue, so check it. */
  author?: string | null;
}

/** Who last edited an issue's body, and when. Title changes are `renamed` issue events instead. */
export interface GitHubIssueBodyEdit {
  /** ISO time of the newest body edit; null when the body was never edited. */
  lastEditedAt: string | null;
  /** Login of that edit's author; null when never edited or the account no longer exists. */
  editor: string | null;
}

export interface IssueEventsPage {
  events: GitHubIssueEvent[];
  /** Next page number, or null when this is the last page. */
  nextPage: number | null;
  /** ETag of this response (only meaningful for page 1). */
  etag: string | null;
  /** True when an If-None-Match request returned 304. `events` is empty then. */
  notModified: boolean;
}

export interface GitHubPullRequest {
  number: number;
  htmlUrl: string;
  state: 'open' | 'closed';
  draft: boolean;
  merged: boolean;
  /** Branch name of the head (without refs/heads/). */
  headRef: string;
  /** Stable ID of the head's repository; null when that repository was deleted. */
  headRepoId: number | null;
  baseRef: string;
  /** Markdown body; '' when it has none. */
  body: string;
  /** Login of the account that opened it, as REST reports it; null (or absent) when unknown. */
  author?: string | null;
  /** That account's immutable id; null (or absent) when unknown. */
  authorId?: number | null;
}

export interface CreatePullRequestInput {
  title: string;
  /** Branch in the same repository. */
  head: string;
  base: string;
  body: string;
  draft: boolean;
}

export interface GitHubIssueComment {
  id: number;
  htmlUrl: string;
  body: string;
  user: string | null;
  /** That account's immutable id; null (or absent) when unknown. */
  userId?: number | null;
}

/** A comment in a repository's issue and pull request conversations, as the repository-wide listing gives it (docs/controls.md). */
export interface RepoIssueComment {
  id: number;
  htmlUrl: string;
  body: string;
  user: string | null;
  /** GitHub's account type (`User`, `Bot`, `Organization`); null when unknown. */
  userType: string | null;
  /** The issue or pull request it is on. */
  issueNumber: number;
  /** Its html_url is a pull request's conversation. */
  onPullRequest: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RepoIssueCommentsPage {
  comments: RepoIssueComment[];
  nextPage: number | null;
}

/** One pull request in the by-update listing: enough to tell whether it changed and whether it is still open. */
export interface PullRequestUpdate {
  number: number;
  state: 'open' | 'closed';
  merged: boolean;
  /** ISO time of the newest change GitHub counts for the PR (a review, a comment, a push...). */
  updatedAt: string;
}

export interface PullRequestUpdatesPage {
  pulls: PullRequestUpdate[];
  nextPage: number | null;
  /** ETag of this response (only meaningful for page 1). */
  etag: string | null;
  /** True when an If-None-Match request returned 304. `pulls` is empty then. */
  notModified: boolean;
}

/** One inline comment of a review. `editor`/`lastEditedAt` are null when it was never edited. */
export interface GitHubReviewComment {
  author: string | null;
  body: string;
  path: string;
  line: number | null;
  diffHunk: string;
  lastEditedAt: string | null;
  editor: string | null;
}

export interface GitHubReview {
  /** GraphQL node id: stable, and unlike the numeric database id not limited to 32 bits. */
  id: string;
  /** PENDING, COMMENTED, APPROVED, CHANGES_REQUESTED or DISMISSED. */
  state: string;
  author: string | null;
  submittedAt: string | null;
  body: string;
  url: string;
  /** ISO time of the newest edit of the body; null when it was never edited. */
  lastEditedAt: string | null;
  /** Who made that edit; null when never edited or the account no longer exists. */
  editor: string | null;
  /** The review's own inline comments, oldest first (at most the first 100). */
  comments: GitHubReviewComment[];
  /** How many inline comments the review has in all. */
  commentCount: number;
  /** The commit the review was submitted against (the pull request's head at that moment); null or absent when GitHub does not say. */
  commitSha?: string | null;
}

/** A pull request with its newest reviews, read in one request. */
export interface PullRequestReviews {
  number: number;
  state: 'open' | 'closed';
  merged: boolean;
  updatedAt: string;
  headRef: string;
  headSha: string;
  /** Oldest first; at most the newest 50. */
  reviews: GitHubReview[];
}

/** One pull request as REST reports it, for the end of the review loop (ready for review, auto-merge). */
export interface PullRequestDetails {
  number: number;
  /** GraphQL node id; the markPullRequestReadyForReview mutation takes it. */
  nodeId: string;
  htmlUrl: string;
  state: 'open' | 'closed';
  merged: boolean;
  draft: boolean;
  headRef: string;
  headSha: string;
  baseRef: string;
  /** Whether GitHub can merge it without conflicts; null while GitHub is still working that out. */
  mergeable: boolean | null;
  /** GitHub's own word for it: clean, dirty, blocked, behind, unstable, draft, unknown... For messages only. */
  mergeableState: string;
  /** Login of the account that opened it, as REST reports it (`<app-slug>[bot]` for an App); null when unknown. */
  author?: string | null;
  /** Account id of that account; null when unknown. */
  authorId?: number | null;
  /** Markdown body; '' when it has none. */
  body?: string;
  /** Stable ID of the head's repository; null when that repository was deleted. */
  headRepoId?: number | null;
  /** Its title; '' when unknown. */
  title?: string;
  /** When it was merged; null when it was not (or GitHub did not say). */
  mergedAt?: string | null;
  /** The commit the merge made on the base branch; null when not merged or unknown. */
  mergeCommitSha?: string | null;
}

/** A submitted review as REST lists it (no editors, no inline comments). */
export interface PullRequestReviewSummary {
  id: number;
  /** COMMENTED, APPROVED, CHANGES_REQUESTED, DISMISSED or PENDING. */
  state: string;
  user: string | null;
  body: string;
  htmlUrl: string;
  submittedAt: string | null;
  /** The commit the review was submitted against. */
  commitId: string | null;
}

/** One file of a pull request's diff against its base, as REST lists it. */
export interface PullRequestFile {
  path: string;
  /** added, removed, modified, renamed, copied, changed, unchanged. */
  status: string;
  /** The unified diff hunks; null when GitHub leaves it out (binary, or too large). */
  patch: string | null;
}

/** An inline comment submitted with a review: on `line` (and from `startLine`) of the diff, on `side`. */
export interface ReviewCommentInput {
  path: string;
  line: number;
  side: 'LEFT' | 'RIGHT';
  startLine?: number;
  startSide?: 'LEFT' | 'RIGHT';
  body: string;
}

/** An inline review comment as REST lists it. */
export interface PullRequestReviewComment {
  id: number;
  /** The review it was submitted with; null when GitHub does not say. */
  reviewId: number | null;
  /** The comment it replies to (the thread's first comment); null for a thread's first comment. */
  inReplyToId: number | null;
  user: string | null;
  body: string;
  path: string;
  htmlUrl: string;
}

/** A review thread (GraphQL): its node id, whether it is resolved, and its first comment. */
export interface ReviewThread {
  id: string;
  isResolved: boolean;
  /** REST id of its first comment; null when GitHub does not say. */
  rootCommentId: number | null;
  /**
   * Login of the first comment's author, as REST spells it: an App is `<slug>[bot]`, which is how
   * the worker's own login and its REST comments read, though GraphQL names a Bot `<slug>` alone.
   */
  rootAuthor: string | null;
}

/**
 * The checks GitHub reports for one commit: commit statuses and check runs together, newest per
 * context or name. A commit with none has `total` 0 and both lists empty.
 */
export interface CommitChecks {
  total: number;
  /** Names of statuses in state failure or error, and of completed check runs that did not conclude success, neutral or skipped. */
  failing: string[];
  /** Names of statuses in state pending and of check runs that have not completed. */
  pending: string[];
  /**
   * Names of statuses in state success and of check runs that concluded success. A skipped or
   * neutral check run is in none of the three lists: it neither failed nor showed anything passed.
   */
  succeeded: string[];
  /**
   * False when a listing could not be read to its end. `failing` and `pending` are then only
   * what was seen, and the commit must not be treated as passing.
   */
  complete: boolean;
  /**
   * Each status and check run seen, with what the CI step (src/publish/ci.ts) needs to tell
   * failures apart and to link to them. Absent from clients that do not report it.
   */
  details?: CheckDetail[];
}

/** One commit status or check run, as getCommitChecks saw it. Names, URLs and summaries are untrusted text. */
export interface CheckDetail {
  kind: 'check-run' | 'status';
  name: string;
  /** pending, success, skipped (skipped or neutral), or failure: for a check run its conclusion decides, for a status its state. */
  outcome: 'pending' | 'success' | 'skipped' | 'failure';
  /** A check run's conclusion (failure, timed_out, cancelled, action_required, stale, startup_failure...) or a status's state (failure, error). */
  conclusion: string | null;
  /** Where a person sees it: a check run's html_url, a status's target_url. */
  url: string | null;
  /** Check runs: their id (for a GitHub Actions check run, also the id of its job) and the App that reported it. */
  checkRunId?: number;
  app?: string | null;
  /** A GitHub Actions check run: the workflow run its job belongs to (read from its URL), which a re-run of its failed jobs names. */
  workflowRunId?: number;
  /** A completed check run: when it completed (ISO 8601), as GitHub reports it. */
  completedAt?: string;
  /** A check run's output title and summary, or a status's description; capped. */
  summary?: string;
}

/** One annotation of a check run. Untrusted text. */
export interface CheckAnnotation {
  path: string;
  line: number | null;
  level: string;
  message: string;
  title: string | null;
}

export interface CheckRunDiagnostics {
  annotations: CheckAnnotation[];
  /** The end of the job's log, for a GitHub Actions check run; null when there is none or it could not be read. */
  logTail: string | null;
  /** Why something could not be read (a permission, a log that expired), in the client's words. */
  problems: string[];
}

export interface MergePullRequestInput {
  /** The head commit the merge is for; GitHub refuses the merge when the head is anything else. */
  sha: string;
  method: 'squash' | 'merge' | 'rebase';
}

export interface GitHubApi {
  /**
   * The person behind the `gh` sign-in. Only for the interactive commands that act as that person
   * (`updraft configure`, `updraft add`); it fails under a GitHub App. For "who is the worker",
   * use getWorkerIdentity.
   */
  getViewer(): Promise<{ login: string; id: number }>;
  /**
   * Who the worker is on GitHub: the `gh` account, or `<app-slug>[bot]` when a GitHub App is
   * configured (github.app). Its pull requests, comments and pushes carry this name; compare a
   * login against it with isWorkerLogin (src/github/credentials.ts).
   */
  getWorkerIdentity(): Promise<WorkerIdentity>;
  /** All repos the account owns, collaborates on, or reaches through an org (paginated internally). */
  listUserRepos(): Promise<GitHubRepo[]>;
  /** Look up by OWNER/REPO; throws GitHubError(404) when inaccessible. */
  getRepo(fullName: string): Promise<GitHubRepo>;
  listLabels(repo: RepoRef): Promise<GitHubLabel[]>;
  /** One page of repository issue events. Page 1 is the newest page. */
  listIssueEvents(repo: RepoRef, opts: { page: number; perPage?: number; etag?: string | null }): Promise<IssueEventsPage>;
  getIssue(repo: RepoRef, issueNumber: number): Promise<GitHubIssue>;
  /** Every event on one issue, oldest first (paginated internally). `issue` is null on these. */
  listEventsForIssue(repo: RepoRef, issueNumber: number): Promise<GitHubIssueEvent[]>;
  /**
   * The newest edit of one issue's body. REST does not expose the editor, so this is a GraphQL
   * query. Throws GitHubError(404) when the issue no longer exists; any other failure (including
   * the repository not resolving to `repo.id`) is an error callers must not read as "not edited".
   */
  getIssueBodyEdit(repo: RepoRef, issueNumber: number): Promise<GitHubIssueBodyEdit>;
  /**
   * Pull requests whose head is `headOwner:head`, in any state (open, closed or merged), newest
   * first (paginated internally).
   */
  listPullRequestsForHead(repo: RepoRef, opts: { headOwner: string; head: string }): Promise<GitHubPullRequest[]>;
  /**
   * One page of the repository's pull requests in any state, most recently updated first. Page 1
   * takes an ETag, like listIssueEvents. Used by the revision loop to notice new reviews and
   * closed PRs with one request per repository.
   */
  listPullRequestUpdates(repo: RepoRef, opts: { page: number; perPage?: number; etag?: string | null }): Promise<PullRequestUpdatesPage>;
  /**
   * One pull request with its newest reviews, their inline comments, and who last edited each
   * text. REST exposes no editor, so this is a GraphQL query with the same repository-id check as
   * getIssueBodyEdit. Throws GitHubError(404) when the pull request no longer exists.
   */
  getPullRequestReviews(repo: RepoRef, pullNumber: number): Promise<PullRequestReviews>;
  /** Write: open a pull request. Used only by the publication step, never by an agent. */
  createPullRequest(repo: RepoRef, input: CreatePullRequestInput): Promise<GitHubPullRequest>;
  /** Write: replace the body of a pull request the worker opened (its merge sentence follows the newest verified head). */
  updatePullRequestBody?(repo: RepoRef, pullNumber: number, body: string): Promise<void>;
  /**
   * The commit a branch points at now, from the git ref (`GET git/ref/heads/<branch>`), or null
   * when there is no such branch. Unlike a pull request's `head.sha`, which GitHub updates some
   * time after a push lands, the ref moves with the push itself (#197).
   */
  getBranchSha?(repo: RepoRef, branch: string): Promise<string | null>;
  /** The full names of the refs starting with `prefix` (`refs/...`), for cleaning up the worker's hidden claim refs. */
  listMatchingRefs?(repo: RepoRef, prefix: string): Promise<string[]>;
  /** Write: delete one ref (`refs/...`) the worker created. */
  deleteRef?(repo: RepoRef, ref: string): Promise<void>;
  /**
   * Write: open an issue. Only for the one follow-up issue of a pull request's suggestions
   * (src/publish/suggestions.ts); a client without it files none.
   */
  openIssue?(repo: RepoRef, input: { title: string; body: string }): Promise<GitHubIssue>;
  /** Write: replace the body of an issue the worker opened (the follow-up issue, when more suggestions are deferred to it). */
  updateIssueBody?(repo: RepoRef, issueNumber: number, body: string): Promise<void>;
  /**
   * The newest issues (not pull requests) opened by `creator`, open and closed, newest first, read
   * page by page up to `maxPages` pages of 100 (default 10). For finding the worker's own follow-up
   * issue by its marker: the caller still checks each one's author.
   */
  listIssuesByCreator?(repo: RepoRef, creator: string, opts?: { maxPages?: number }): Promise<GitHubIssue[]>;
  /** Every comment on one issue, oldest first (paginated internally). */
  listIssueComments(repo: RepoRef, issueNumber: number): Promise<GitHubIssueComment[]>;
  /** Write: comment on an issue. Used only by the publication step. */
  createIssueComment(repo: RepoRef, issueNumber: number, body: string): Promise<GitHubIssueComment>;
  /** Replace the body of an issue or pull request comment the worker posted. */
  updateIssueComment(repo: RepoRef, commentId: number, body: string): Promise<GitHubIssueComment>;
  /**
   * The repository's issue and pull request comments updated at or after `since`, oldest update
   * first (`GET /repos/{o}/{r}/issues/comments`). For human steering (docs/controls.md).
   */
  listRepoIssueComments?(repo: RepoRef, opts: { since: string; page: number; perPage?: number }): Promise<RepoIssueCommentsPage>;
  /**
   * `login`'s permission on the repository now (`GET .../collaborators/{login}/permission`):
   * admin, maintain, write, triage, read or none; null when GitHub's answer was not one of them.
   */
  getRepoPermission?(repo: RepoRef, login: string): Promise<import('../control/commands.js').RepoPermission | null>;
  /** One pull request with its head, base, draft flag and mergeability (REST). Throws GitHubError(404) when it does not exist. */
  getPullRequest(repo: RepoRef, pullNumber: number): Promise<PullRequestDetails>;
  /** Every submitted review of one pull request, oldest first (REST, paginated internally). */
  listPullRequestReviews(repo: RepoRef, pullNumber: number): Promise<PullRequestReviewSummary[]>;
  /**
   * Write: submit a review on a pull request. COMMENT unless `event` says otherwise: the account
   * that opened a pull request may not approve or request changes on it, so APPROVE and
   * REQUEST_CHANGES are only for a reviewer that is not the publisher (src/publish/review-form.ts),
   * and need `commitId`, which pins the review to that commit.
   */
  createPullRequestReview(
    repo: RepoRef,
    pullNumber: number,
    input: { body: string; commitId?: string; comments?: ReviewCommentInput[]; event?: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES' },
  ): Promise<PullRequestReviewSummary>;
  /**
   * Write: dismiss a review the worker itself submitted (an approval of a commit that is no longer
   * the head). Optional: without it an outdated approval is left for GitHub's own rules.
   */
  dismissPullRequestReview?(repo: RepoRef, pullNumber: number, reviewId: number, message: string): Promise<void>;
  // Review threads (docs/review-loop.md, "Findings as threads"). Optional: without them the
  // review is posted as one comment with every finding in its body, and nothing is replied to.
  /** The files of a pull request's diff, with their patches (paginated internally; GitHub lists at most 3000). */
  listPullRequestFiles?(repo: RepoRef, pullNumber: number): Promise<PullRequestFile[]>;
  /** Every inline review comment of a pull request, oldest first (paginated internally). */
  listPullRequestReviewComments?(repo: RepoRef, pullNumber: number): Promise<PullRequestReviewComment[]>;
  /** Write: reply in the thread of an inline review comment. */
  replyToReviewComment?(repo: RepoRef, pullNumber: number, commentId: number, body: string): Promise<PullRequestReviewComment>;
  /** The review threads of a pull request (GraphQL, at most the first 100), with the same repository-id check as getPullRequestReviews. */
  listReviewThreads?(repo: RepoRef, pullNumber: number): Promise<ReviewThread[]>;
  /** Write: resolve a review thread (GraphQL). Only ever called for a thread the worker started. */
  resolveReviewThread?(repo: RepoRef, threadId: string): Promise<void>;
  /** Write: reopen a resolved review thread (GraphQL). Only ever called for a thread the worker started. */
  unresolveReviewThread?(repo: RepoRef, threadId: string): Promise<void>;
  /** Write: turn a draft pull request into one that is ready for review (GraphQL; REST cannot). */
  markPullRequestReady(repo: RepoRef, nodeId: string): Promise<void>;
  /** Commit statuses and check runs of one commit (two REST requests, plus one per further 100 check runs). */
  getCommitChecks(repo: RepoRef, sha: string): Promise<CommitChecks>;
  /**
   * The annotations of one check run (first page) and, for a GitHub Actions check run, the end of
   * its job's log (at most `maxLogBytes`). Used by the CI step for failed checks only. Never throws
   * for a part it cannot read: that is listed in `problems`.
   */
  getCheckRunDiagnostics(repo: RepoRef, checkRunId: number, opts?: { maxLogBytes?: number }): Promise<CheckRunDiagnostics>;
  /**
   * Write: re-run the failed jobs of one GitHub Actions workflow run (`POST .../actions/runs/{id}/rerun-failed-jobs`).
   * Used only by the CI step, at most once per head, for a failure the change cannot have caused
   * (docs/ci-fix.md, "One re-run"). A client without it never re-runs anything.
   */
  rerunFailedJobs?(repo: RepoRef, workflowRunId: number): Promise<void>;
  /**
   * Write: merge a pull request at exactly `sha`. Used only by auto-merge. Throws GitHubError with
   * GitHub's status when the merge is refused: 405 not mergeable (conflicts, branch protection, a
   * draft), 409 the head is no longer `sha`, 403/404 no permission, 422 invalid.
   */
  mergePullRequest(repo: RepoRef, pullNumber: number, input: MergePullRequestInput): Promise<{ merged: boolean; sha: string | null; message: string }>;
}

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Seconds to wait before retrying, from Retry-After or rate-limit reset headers. */
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
    this.name = 'GitHubError';
  }

  get isRateLimit(): boolean {
    return this.status === 429 || (this.status === 403 && this.retryAfterSeconds !== null);
  }
}
