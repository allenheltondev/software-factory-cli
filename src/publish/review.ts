// What follows a reviewer run (repositories.<repo>.review): its verdict is written down, posted
// on the pull request for people to read, and acted on. See docs/review-loop.md.
//
// GitHub does not let an account approve or request changes on its own pull request, and the
// reviewer runs as the account that opened it. So the verdict is the worker's own record
// (pr_reviews, and the newest one on the PR's row); what GitHub gets is one COMMENT review per
// reviewer run, found again by a hidden marker so a retry never posts a second one. Nothing is
// decided by reading that review back.
//
// Once the review is posted, and only if the verdict is still about the PR's current head:
// - changes-requested queues a revision job from local state, through the same trigger function
//   and the same maxRevisions count as a person's "Request changes" review;
// - ready-to-merge marks a draft PR ready for review. That is the end unless autoMerge is on
//   (merge.ts).
// A verdict for a commit that is no longer the head is recorded as stale and changes nothing.
//
// Same lease and attempt fence around every write as publication and the revision push.
import { branchSha, observeLiveHead } from '../poller/head-lag.js';
import { appendFile } from 'node:fs/promises';
import { DEFAULT_MAX_REVISIONS, autoMergeMethod, ciSettings, reviewActive, reviseActive, suggestionMode, type RepositoryConfig, type UpdraftConfig } from '../config/schema.js';
import { recordError, transaction } from '../db/database.js';
import {
  beginPrReview,
  finishPrReview,
  getLoopPr,
  getPrReview,
  holdPrReview,
  listDuePrReviews,
  markReadyRecorded,
  PrReviewSupersededError,
  recordVerdict,
  REVIEW_MAX_AUTO_ATTEMPTS,
  scheduleAllReviews,
  type PrReview,
  type PrReviewProgress,
  type ReviewOutcome,
} from '../db/pr-reviews.js';
import { getJob, getRun } from '../db/queue.js';
import { recordFindings, reviewRound, threadOf, unverifiedBlockers } from '../db/review-findings.js';
import { readStructuredFindings, type StructuredReview } from '../agents/findings.js';
import { acceptanceGate, assessAcceptance, gateReason, revisionCriteria, type AcceptanceAssessment, type AcceptanceGate } from '../agents/acceptance.js';
import { previousAssessment, renderAcceptanceChecklist } from './acceptance.js';
import { diffIndex } from './anchors.js';
import { answerInThreads, applyFindingState, blockersLeftAfter, inlineComments, revisionFindingsOf, planThreads, recordPostedThreads, overrideEnd, renderStructuredReview, verdictContradiction, withoutInline, type ThreadAnswers, type ThreadPlan } from './threads.js';
import { countRevisions, enqueueRevision, getReviewRequest, revisionJob } from '../db/revisions.js';
import { GitHubError, type PullRequestReviewSummary, type ReviewCommentInput } from '../github/api.js';
import { sameLogin, workerLogin } from '../github/identity.js';
import { verdictTrigger } from '../poller/review-trigger.js';
import { reviewOf, type Job, type ReviewResult, type ReviewRunRequest, type ReviewVerdict, type RevisionFinding, type RevisionRequest, type Run } from '../types.js';
import { findRepoConfig } from '../worker/executor.js';
import { evaluateCiAll, postCiNotices } from './ci.js';
import { resolveVerifiedThreadsAll } from './thread-resolve.js';
import { evaluateSuggestionsAll, queueSuggestions, suggestionStatus, type QueueDecision } from './suggestions.js';
import { verdictStatus } from './verdict-status.js';
import { noteStatus, quietFor } from './status-comment.js';
import { startOf } from './assignment-comment.js';
import { code } from './failure-comment.js';
import { runDetails, selectionLine } from './run-details.js';
import { evaluateAutoMerges, postMergeNotices } from './merge.js';
import { safeMarkdown } from './markdown.js';
import { chooseReviewForm, COMMENT_FORM, reviewFormSentence, type ReviewForm } from './review-form.js';
import { getPublication } from '../db/publications.js';
import {
  cap,
  classifyFailure,
  inline,
  PUBLISH_ATTEMPT_SECONDS,
  PUBLISH_LEASE_SECONDS,
  PublishRefusal,
  TransientError,
  type PublishDeps,
  type Publisher,
} from './publish.js';

const BASE_BACKOFF_SECONDS = 60;
const MAX_BACKOFF_SECONDS = 60 * 60;
const MAX_BODY = 60_000;
const MAX_FINDINGS = 50_000;

export type ReviewPostResult =
  /** The review is on the PR and the verdict was acted on (see `review.outcome`). */
  | { status: 'published'; review: PrReview; already: boolean }
  /** The verdict was recorded but not posted, by design (the PR was closed meanwhile). */
  | { status: 'skipped'; reason: string; review: PrReview }
  /** Not a succeeded reviewer run with a verdict, or reviews no longer apply. Nothing recorded. */
  | { status: 'not-eligible'; reason: string }
  /** Another process is posting this review right now. */
  | { status: 'busy'; reason: string }
  | { status: 'failed'; error: string; retryable: boolean; review: PrReview };

/** Hidden marker on the comment review of a reviewer run. */
export function reviewMarker(runId: string): string {
  return `<!-- updraft-review: ${runId} -->`;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const short = (sha: string) => sha.slice(0, 12);

const VERDICT_WORDS: Record<ReviewVerdict, string> = { 'ready-to-merge': 'ready to merge', 'changes-requested': 'changes requested' };

/**
 * The body of the comment review: the verdict, the reviewed commit, the reviewing agent and the
 * findings. The findings are an agent's text about untrusted code, so they are rendered as
 * sanitized Markdown: mentions, closing keywords and HTML comments in them stay inert.
 */
export function renderReview(o: {
  runId: string;
  agent: string;
  verdict: ReviewVerdict;
  headSha: string;
  findings: string;
  /** What the worker does with this verdict under the current config, in its own words. */
  next: string;
  /** Why the reviewer's ready-to-merge is taken as changes requested (the acceptance criteria), if it is. */
  override?: string | null;
  /** The head is held back for a person (only unverified acceptance criteria stand in the way). */
  held?: boolean;
  /** The acceptance checklist (acceptance.ts), if the review had criteria to assess. */
  acceptance?: string | null;
  /** What ran the review (run-details.ts selectionLine): fixed words and inline code only. */
  selection?: string;
  /** How it is submitted on GitHub (review-form.ts). Default: the worker's comment review. */
  form?: ReviewForm;
}): string {
  const marker = reviewMarker(o.runId);
  const body = [
    `**Updraft review: ${VERDICT_WORDS[o.verdict]}**`,
    '',
    `Automated review of commit ${code(short(o.headSha))} by agent ${inline(o.agent)} (run ${code(o.runId)}). ${reviewFormSentence(o.form)}`,
    '',
    ...(o.selection ? [`<sub>${o.selection}</sub>`, ''] : []),
    ...(o.override ? [`Updraft: the reviewer wrote ready to merge, but ${inline(o.override)}, ${overrideEnd(o.held)}`, ''] : []),
    '**Findings**',
    '',
    safeMarkdown(o.findings.trim() || '(the reviewer wrote no findings)', MAX_FINDINGS),
    '',
    ...(o.acceptance ? [o.acceptance, ''] : []),
    o.next,
  ].join('\n');
  return `${cap(body, MAX_BODY - marker.length - 2)}\n\n${marker}`;
}

export { verdictStatus } from './verdict-status.js';

/** The sentence under the findings: what happens next, as far as the config says. */
function nextStep(config: UpdraftConfig, repo: RepositoryConfig, verdict: ReviewVerdict, used: number, held: AcceptanceGate | null = null, suggestions = 0): string {
  if (held && !held.unmet.length && held.pending.length) {
    const person =
      'A person checks the unverified criteria (or clarifies the issue, which a new review then reads) and merges, or pushes a change for a new review.';
    const mode = suggestions ? suggestionMode(config, repo) : null;
    const max = repo.maxRevisions ?? DEFAULT_MAX_REVISIONS;
    if (mode === 'address' && reviseActive(config, repo) && used < max) {
      return (
        `If this is still the head commit, Updraft queues one revision for the suggestions (revision ${used + 1} of at most ${max}, unless this pull request already had one); ` +
        'it cannot provide what the criteria are missing, which is evidence or clarification an agent cannot give. ' +
        `Its push is reviewed again. ${person}`
      );
    }
    if (mode === 'address' || mode === 'follow-up') {
      const why = mode === 'follow-up' ? '' : !reviseActive(config, repo) ? ' (revisions are off for this repository)' : ` (this pull request has used its ${max} automatic revision(s))`;
      return `If this is still the head commit, Updraft queues no revision: the suggestions go to a follow-up issue${why}, and what the criteria are missing is evidence or clarification an agent cannot provide. ${person}`;
    }
    return `If this is still the head commit, Updraft queues no revision: what is missing is evidence or clarification an agent cannot provide. ${person}`;
  }
  if (verdict === 'changes-requested') {
    if (!reviseActive(config, repo)) return 'Revisions are off for this repository, so the changes are up to a person.';
    const max = repo.maxRevisions ?? DEFAULT_MAX_REVISIONS;
    return used >= max
      ? `This pull request has used its ${max} automatic revision(s), so the changes are up to a person.`
      : `If this is still the head commit, Updraft queues a revision for these findings (revision ${used + 1} of at most ${max}).`;
  }
  const method = autoMergeMethod(config, repo);
  const ci = ciSettings(config, repo);
  if (ci) {
    const failure = ci.fix ? 'a failing check gets an automatic fix, which is reviewed again' : 'a failing check is left for a person';
    const then = method ? `Updraft merges it (${method}) once nothing else stands in the way, or says why not here` : 'merging is up to a person';
    return `If this is still the head commit, Updraft waits for its checks: ${failure}. Once they pass, ${then}.`;
  }
  return method
    ? `If this is still the head commit, Updraft merges it (${method}) once its checks have passed and nothing else stands in the way; otherwise it says why here.`
    : 'Merging is up to a person.';
}

// ---------------------------------------------------------------------------
// Eligibility
// ---------------------------------------------------------------------------

interface Eligible {
  run: Run;
  job: Job;
  request: ReviewRunRequest;
  result: ReviewResult;
  repoFullName: string;
  repo: NonNullable<ReturnType<typeof findRepoConfig>>['repo'];
}

function eligibility(deps: PublishDeps, runId: string): { ok: true; e: Eligible } | { ok: false; reason: string } {
  const run = getRun(deps.db, runId);
  if (!run) return { ok: false, reason: `run ${runId} not found` };
  const job = getJob(deps.db, run.jobId);
  if (!job) return { ok: false, reason: `job ${run.jobId} of run ${runId} not found` };
  const request = reviewOf(job);
  if (!request) return { ok: false, reason: `run ${runId} is not a reviewer run` };
  const found = findRepoConfig(deps.config, job);
  if (!found) return { ok: false, reason: `${job.repoFullName} is no longer configured` };
  if (!reviewActive(deps.config, found.repo)) {
    return {
      ok: false,
      reason:
        deps.config.execution.mode !== 'live'
          ? `reviews apply only in live mode (execution.mode is ${deps.config.execution.mode})`
          : `review is off for ${found.fullName} (set repositories.${found.fullName}.review, together with publish)`,
    };
  }
  if (run.outcome !== 'succeeded') {
    return { ok: false, reason: `run ${runId} ${run.outcome ? `ended ${run.outcome}` : 'has not finished'}; only a reviewer run that ended with a verdict is posted` };
  }
  const result = run.summary?.review;
  if (!result) return { ok: false, reason: `run ${runId} recorded no verdict` };
  if (result.headSha !== request.headSha) return { ok: false, reason: `run ${runId} reviewed ${short(result.headSha)}, not the commit ${short(request.headSha)} it was queued for` };
  return { ok: true, e: { run, job, request, result, repoFullName: found.fullName, repo: found.repo } };
}

// ---------------------------------------------------------------------------
// Posting, and what follows from the verdict
// ---------------------------------------------------------------------------

/**
 * Record the verdict of one succeeded reviewer run, post it on the PR and act on it, or resume
 * doing so. Never throws for GitHub problems: the result (and the pr_reviews table) says what
 * happened. Nothing is awaited before the pr_reviews row exists.
 */
export async function postReview(deps: PublishDeps, runId: string, opts: { signal?: AbortSignal } = {}): Promise<ReviewPostResult> {
  const now = deps.now ?? Date.now;
  const check = eligibility(deps, runId);
  if (!check.ok) return { status: 'not-eligible', reason: check.reason };
  const { run, job, request, result, repoFullName, repo } = check.e;
  const selection = selectionLine(runDetails(deps.db, job, run));
  const prNumber = request.pullRequest.number;
  const headSha = result.headSha;
  const repoRef = { id: job.repoId, fullName: repoFullName };
  const log = deps.log.child({ runId, repo: repoFullName, pr: prNumber });

  // Structured findings (findings.ts), and the verdict they must agree with: a ready-to-merge that
  // lists a blocker, or leaves an earlier blocker unresolved or unchecked, is never acted on as
  // ready. It is recorded and acted on as changes requested, and the review says why.
  const reading = readStructuredFindings(result.findings);
  const structured: StructuredReview | null = reading.structured && (reading.structured.findings.length || reading.structured.checks.length) ? reading.structured : null;
  const override = verdictContradiction(result.verdict, structured, {
    runId,
    blockers: unverifiedBlockers(deps.db, job.repoId, prNumber),
    rootOf: (key) => threadOf(deps.db, job.repoId, prNumber, key),
  });
  // Acceptance criteria (docs/acceptance.md): with policy enforce, a ready-to-merge that leaves a
  // mandatory criterion not verified is not ready. Unmet criteria are a revision's to fix; criteria
  // only a person can settle (unverified, unclear) hold the head back without a revision.
  const assessment: AcceptanceAssessment | null = result.acceptance ? assessAcceptance(result.acceptance, result.findings) : null;
  const gate = assessment ? acceptanceGate(assessment) : null;
  const enforced = assessment?.policy === 'enforce' && gate && !gate.passed ? gate : null;
  const acceptanceOverride = !override && result.verdict === 'ready-to-merge' && enforced ? gateReason(enforced) : null;
  /** Held back for a person: the review's ready-to-merge stands in the way of nothing a revision can fix. */
  const holdForPerson = Boolean(acceptanceOverride && enforced && !enforced.unmet.length);
  const verdict: ReviewVerdict = override || acceptanceOverride ? 'changes-requested' : result.verdict;

  const begun = beginPrReview(deps.db, {
    runId,
    jobId: job.id,
    repoId: job.repoId,
    repoFullName,
    issueNumber: job.issueNumber,
    prNumber,
    headSha,
    agent: run.agent,
    verdict,
    findings: result.findings,
    findingsCount: result.findingsCount ?? null,
    leaseSeconds: PUBLISH_LEASE_SECONDS,
    now,
  });
  if (!begun.ok) {
    const r = begun.review;
    if (begun.reason === 'in-progress') {
      return { status: 'busy', reason: `the review of run ${runId} is being posted by another process (lease until ${r.leaseExpiresAt})` };
    }
    return r.state === 'published' ? { status: 'published', review: r, already: true } : { status: 'skipped', reason: r.error ?? 'nothing to post', review: r };
  }
  let rev = begun.review;
  const fence = { attempt: rev.attempts, leaseSeconds: PUBLISH_LEASE_SECONDS, now };
  const attemptStarted = now();
  /** Before each external write: still the owner (renewing the lease), within the deadline, not stopping. */
  const hold = (progress: PrReviewProgress = {}) => {
    holdPrReview(deps.db, runId, fence, progress);
    rev = getPrReview(deps.db, runId)!;
    if (opts.signal?.aborted) throw new TransientError('the worker stopped before the review was posted');
    if (now() - attemptStarted > PUBLISH_ATTEMPT_SECONDS * 1000) {
      throw new TransientError(`review attempt ${fence.attempt} ran past its ${PUBLISH_ATTEMPT_SECONDS / 60}-minute deadline`);
    }
  };
  const runLog = async (lines: string[]) => {
    if (!run.logPath) return;
    try {
      await appendFile(run.logPath, `${lines.map((l) => `review: ${l}`).join('\n')}\n`, 'utf8');
    } catch (err) {
      log.warn('could not write to run.log', { error: message(err) });
    }
  };
  const finish = (r: Parameters<typeof finishPrReview>[3]) => {
    if (!finishPrReview(deps.db, runId, fence.attempt, { ...r, now })) throw new PrReviewSupersededError(runId, fence.attempt);
    return getPrReview(deps.db, runId)!;
  };

  await runLog([`attempt ${rev.attempts} at ${new Date(now()).toISOString()}: verdict ${verdict} for ${short(headSha)} of pull request #${prNumber}`]);
  try {
    const watched = getLoopPr(deps.db, job.repoId, prNumber);
    if (!watched) throw new PublishRefusal(`pull request #${prNumber} is not one this worker published; refusing to review it`);
    if (watched.state !== 'open') {
      recordVerdict(deps.db, { repoId: job.repoId, prNumber, runId, verdict, headSha, now });
      const reason = `pull request #${prNumber} was closed or merged before the review could be posted`;
      hold({ outcome: 'closed', outcomeDetail: reason });
      const done = finish({ state: 'skipped', error: reason });
      await runLog([`not posted: ${reason}`]);
      return { status: 'skipped', reason, review: done };
    }

    // 1. The comment review: recorded, found by its marker among the worker's own reviews, or new.
    // With structured findings, those whose line the reviewed diff has are inline comments of it.
    if (override) await runLog([`verdict: the reviewer wrote ready-to-merge, but ${override}; taken as changes-requested`]);
    if (acceptanceOverride) await runLog([`verdict: the reviewer wrote ready-to-merge, but ${acceptanceOverride}; taken as changes-requested`]);
    if (assessment) {
      const counts = assessment.rows.reduce<Record<string, number>>((m, r) => ({ ...m, [r.status]: (m[r.status] ?? 0) + 1 }), {});
      await runLog([
        `acceptance: ${assessment.rows.length} criteria (${Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(', ') || 'none'}), policy ${assessment.policy}` +
          (assessment.problem ? `; ${assessment.problem}` : ''),
      ]);
    }
    if (reading.problem) await runLog([`findings: ${reading.problem}; the review is posted as written`]);
    const round = structured ? reviewRound(deps.db, runId) : 0;
    const login = await workerLogin(deps.api);
    /**
     * The pull request's head right now: null when it is closed or its branch is gone. The branch's
     * git ref decides where it can be read, since a pull request's head can lag a push (#197);
     * otherwise the pull request's own head.
     */
    const liveHead = async (): Promise<string | null> => {
      hold();
      const live = await deps.api.getPullRequest(repoRef, prNumber);
      if (live.state !== 'open') return null;
      const ref = await branchSha(deps.api, repoRef, request.pullRequest.branch);
      return ref === undefined ? live.headSha : ref;
    };
    /**
     * After a review of the current head that is not an approval: the worker's own approvals of
     * earlier commits are dismissed, so an approval never outlives the commit it was for. Only
     * reviews by the worker that carry its marker; a person's review is never touched. Best effort.
     *
     * The candidates are listed first and the live head is read after that list: only when this
     * review's commit is still the live head then is anything dismissed, and never an approval of
     * it. An approval in the list was on GitHub before the head was read, so with the head still at
     * this review's commit it cannot be for a newer one; a review that finished late, or a push
     * while the list was read (with its approval possibly already in the list), dismisses nothing.
     */
    const dismissOutdatedApprovals = async (posted: PullRequestReviewSummary) => {
      if (posted.state === 'APPROVED' || !deps.api.dismissPullRequestReview) return;
      try {
        hold();
        const candidates = (await deps.api.listPullRequestReviews(repoRef, prNumber)).filter(
          (r) => r.id !== posted.id && r.state === 'APPROVED' && r.commitId !== headSha && sameLogin(r.user, login) && r.body.includes('<!-- updraft-review: '),
        );
        if (!candidates.length) return;
        const live = await liveHead();
        if (live !== headSha) {
          await runLog([`kept earlier approvals: the pull request is at ${live ? short(live) : 'no open head'} now, not the reviewed ${short(headSha)}`]);
          return;
        }
        const stale = candidates.filter((r) => r.commitId !== live);
        for (const r of stale) {
          hold();
          await deps.api.dismissPullRequestReview(repoRef, prNumber, r.id, `Updraft reviewed a newer commit (${short(headSha)}); this approval was for ${r.commitId ? short(r.commitId) : 'an earlier commit'}.`);
          await runLog([`dismissed the earlier approval ${r.htmlUrl} of ${r.commitId ? short(r.commitId) : 'an earlier commit'}`]);
        }
      } catch (err) {
        if (!(err instanceof GitHubError)) throw err;
        await runLog([`could not dismiss earlier approvals (${err.message}); GitHub shows them as outdated`]);
      }
    };
    /**
     * The verdict was recorded as changes requested although the review went out as a formal
     * approval (another review changed a blocker's state in between): the approval is dismissed,
     * so GitHub never shows an approval the worker's own verdict does not stand behind.
     */
    const withdrawApproval = async () => {
      if (!deps.api.dismissPullRequestReview) return;
      try {
        hold();
        const marker = reviewMarker(runId);
        // Only this run's own approval, of the commit it reviewed (approvals are always pinned to it):
        // whatever order reviews finish in, another run's approval, of this head or any other, is never touched.
        const own = (await deps.api.listPullRequestReviews(repoRef, prNumber)).filter(
          (r) => r.state === 'APPROVED' && r.commitId === headSha && r.body.includes(marker) && sameLogin(r.user, login),
        );
        for (const r of own) {
          hold();
          await deps.api.dismissPullRequestReview(repoRef, prNumber, r.id, `Updraft recorded this review's verdict as changes requested: a blocker is still open for ${short(headSha)}.`);
          await runLog([`dismissed this review's approval ${r.htmlUrl}: its verdict was recorded as changes requested`]);
        }
      } catch (err) {
        if (!(err instanceof GitHubError)) throw err;
        await runLog([`could not dismiss this review's approval (${err.message})`]);
      }
    };
    if (!rev.reviewId) {
      hold();
      const marker = reviewMarker(runId);
      const found = (await deps.api.listPullRequestReviews(repoRef, prNumber)).find((r) => r.body.includes(marker) && sameLogin(r.user, login));
      let posted: PullRequestReviewSummary | undefined = found;
      if (!posted) {
        const checklist = assessment && gate
          ? renderAcceptanceChecklist({
              assessment,
              gate,
              headSha,
              prUrl: request.pullRequest.url,
              previous: previousAssessment(deps.db, { repoId: job.repoId, prNumber, runId, createdAt: rev.createdAt }),
            })
          : null;
        const next = nextStep(deps.config, repo, verdict, countRevisions(deps.db, job.repoId, prNumber), holdForPerson ? enforced : null, structured?.findings.filter((f) => f.severity !== 'blocker').length ?? 0);
        // How it is submitted (review-form.ts): a comment review, as always, unless a person
        // published the pull request and this worker (the App) may approve or request changes on it.
        const publisher = getPublication(deps.db, watched.sourceRunId)?.publisher ?? null;
        let form: ReviewForm = COMMENT_FORM;
        if (publisher?.kind === 'user') {
          form = chooseReviewForm({
            publisher,
            reviewer: login,
            verdict,
            liveHead: await liveHead(),
            headSha,
            heldForPerson: holdForPerson,
            // This review's own checks count, as they will when its verdict is recorded for this
            // same head: a review that verifies the last blocker approves.
            openBlockers: blockersLeftAfter(structured, {
              runId,
              blockers: unverifiedBlockers(deps.db, job.repoId, prNumber),
              rootOf: (key) => threadOf(deps.db, job.repoId, prNumber, key),
            }).length,
          });
          await runLog([
            form.event === 'COMMENT'
              ? `submitting as a comment review, not ${form.instead ?? 'a formal review'}: ${form.why ?? 'the worker opened this pull request'}`
              : `submitting as ${form.event} of ${short(headSha)} as ${login} (pull request published by ${publisher.login})`,
          ]);
        }
        const create = async (input: { commitId?: string; comments?: ReviewCommentInput[] }, body: (form: ReviewForm) => string): Promise<PullRequestReviewSummary> => {
          hold(); // the lookup may have outlived the lease
          try {
            return await deps.api.createPullRequestReview(repoRef, prNumber, { ...input, body: body(form), ...(form.event !== 'COMMENT' ? { event: form.event } : {}) });
          } catch (err) {
            if (!(err instanceof GitHubError) || err.status !== 422) throw err;
            // GitHub refused the formal review (the account may not, or a rule says no). It becomes a
            // comment that says so, never a comment that reads as an approval.
            if (form.event !== 'COMMENT') {
              const refused = form.event;
              const formal = form;
              form = { event: 'COMMENT', instead: refused, why: `GitHub refused it as one (${inline(cap(err.message, 200))})` };
              if (!input.comments?.length) {
                await runLog([`GitHub refused the ${refused} review (${err.message}); posting it as a comment review that says so`]);
                return create(input, body);
              }
              // With inline comments the refusal may be the formal event's alone: first the same
              // review, inline comments and all, as a comment, so no thread is lost for it.
              await runLog([`GitHub refused the ${refused} review with ${input.comments.length} inline comment(s) (${err.message}); trying it as a comment review with the same inline comments`]);
              try {
                return await create(input, body);
              } catch (again) {
                if (!(again instanceof GitHubError) || again.status !== 422) throw again;
                // Refused as a comment too: it is about the inline comments. The caller drops them
                // and tries the formal form again, which falls back to a comment if refused once more.
                form = formal;
                throw again;
              }
            }
            // The commit is no longer part of the pull request (its branch was rewritten). The body
            // names the commit, so the review is still worth having, unpinned.
            if (!input.commitId || input.comments?.length) throw err;
            hold();
            const unpinned = await deps.api.createPullRequestReview(repoRef, prNumber, { body: body(form) });
            await runLog([`GitHub refused to attach the review to ${short(headSha)} (${err.message}); posted it without a commit`]);
            return unpinned;
          }
        };
        if (structured) {
          let diff: ReturnType<typeof diffIndex> | null = null;
          let noDiff: string | undefined;
          if (!deps.api.listPullRequestFiles) noDiff = 'this GitHub client cannot post inline comments';
          else {
            hold();
            const pr = await deps.api.getPullRequest(repoRef, prNumber);
            if (pr.headSha !== headSha) noDiff = `the pull request is at ${short(pr.headSha)} now, not the reviewed ${short(headSha)}`;
            else {
              hold();
              diff = diffIndex(await deps.api.listPullRequestFiles(repoRef, prNumber));
            }
          }
          let plan = planThreads(structured, { diff, noDiff, rootOf: (key) => threadOf(deps.db, job.repoId, prNumber, key) });
          const render = (p: ThreadPlan) => (f: ReviewForm) =>
            renderStructuredReview({
              runId,
              agent: run.agent,
              round,
              verdict,
              headSha,
              prose: reading.prose,
              structured,
              plan: p,
              threads: (key) => threadOf(deps.db, job.repoId, prNumber, key),
              override: override ?? acceptanceOverride,
              held: holdForPerson,
              next: checklist ? `${checklist}\n\n${next}` : next,
              marker,
              maxBody: MAX_BODY,
              selection,
              form: f,
            });
          if (plan.inline.length) {
            try {
              posted = await create({ commitId: headSha, comments: inlineComments({ runId, round, headSha, plan }) }, render(plan));
            } catch (err) {
              // GitHub refuses the whole review when it cannot place one comment. Every finding is
              // kept: they all go in the summary instead.
              if (!(err instanceof GitHubError) || err.status !== 422) throw err;
              plan = withoutInline(plan, 'GitHub did not accept it as an inline comment');
              await runLog([`GitHub refused the inline comments (${err.message}); posting every finding in the review summary`]);
            }
          }
          posted ??= await create({ commitId: headSha }, render(plan));
          await runLog([`findings: ${plan.inline.length} inline, ${plan.summary.length} in the summary, ${plan.repeats.length} in earlier threads, ${structured.checks.length} check(s) of earlier findings`]);
        } else {
          // A block that was read (it held only criteria) is not shown as raw JSON: the checklist says it.
          const findings = reading.structured ? reading.prose : result.findings;
          posted = await create({ commitId: headSha }, (f) =>
            renderReview({ runId, agent: run.agent, verdict, headSha, findings, next, override: acceptanceOverride, held: holdForPerson, acceptance: checklist, selection, form: f }),
          );
        }
        if (publisher?.kind === 'user') await dismissOutdatedApprovals(posted);
      }
      hold({ reviewId: posted.id, reviewUrl: posted.htmlUrl });
      await runLog([found ? `review already on pull request #${prNumber}: ${posted.htmlUrl}` : `posted a ${posted.state === 'APPROVED' ? 'formal approval' : posted.state === 'CHANGES_REQUESTED' ? 'formal change request' : 'comment review'} on pull request #${prNumber}: ${posted.htmlUrl}`]);
    }

    // 1b. Structured findings: recorded with the inline comments the review posted, whatever head
    // it is for. What they change about earlier findings waits for step 3.
    const threadDeps = { db: deps.db, api: deps.api, now, guard: () => hold(), repoFullName, runId };
    let revisionFindings: RevisionFinding[] = [];
    let ownComments: Awaited<ReturnType<typeof recordPostedThreads>>['comments'] = null;
    if (structured && rev.reviewId) {
      hold();
      recordFindings(deps.db, { repoId: job.repoId, prNumber, runId, headSha, reviewId: rev.reviewId, findings: structured.findings, now });
      const recorded = await recordPostedThreads(threadDeps, { repo: repoRef, prNumber, runId, reviewId: rev.reviewId, login });
      ownComments = recorded.comments;
      if (recorded.log.length) await runLog(recorded.log);
    }

    // 2. The verdict, from the worker's own record. Only a verdict for the current head acts.
    // A structured review of the current head (as GitHub shows it right before) first makes what
    // it says about earlier findings their state, and records its verdict in the same
    // transaction, checked once more against every blocker as it now stands: a ready verdict is
    // never on record while a blocker is open.
    const stillCurrent = async () => {
      hold();
      const live = await deps.api.getPullRequest(repoRef, prNumber);
      return live.state === 'open' && live.headSha === headSha;
    };
    let answers: ThreadAnswers | null = null;
    let routed: ReviewVerdict = verdict;
    let recorded: { current: boolean; open: boolean };
    if (structured && rev.reviewId && watched.headSha === headSha && (await stillCurrent())) {
      hold();
      recorded = transaction(deps.db, () => {
        answers = applyFindingState(threadDeps, { repoId: job.repoId, prNumber, runId, headSha, at: rev.createdAt, structured });
        if (routed === 'ready-to-merge' && unverifiedBlockers(deps.db, job.repoId, prNumber).length) routed = 'changes-requested';
        revisionFindings = revisionFindingsOf(deps.db, { repoId: job.repoId, prNumber, runId, structured });
        return recordVerdict(deps.db, { repoId: job.repoId, prNumber, runId, verdict: routed, headSha, now });
      });
      if (routed !== verdict) {
        await runLog(['verdict: a blocker is still open after this review\'s checks; taken as changes-requested']);
        await withdrawApproval();
      }
    } else {
      if (structured && rev.reviewId) await runLog(['threads: the pull request moved on from the reviewed commit; this review\'s checks and repeats change nothing']);
      recorded = recordVerdict(deps.db, { repoId: job.repoId, prNumber, runId, verdict, headSha, now });
    }
    const { current, open } = recorded;
    let outcome: ReviewOutcome;
    let detail: string | null = null;
    let revisionJobId: string | undefined;
    const decision = verdictTrigger({
      runId,
      verdict: routed,
      findings: result.findings,
      headSha,
      reviewer: login,
      reviewUrl: rev.reviewUrl ?? request.pullRequest.url,
      recordedAt: rev.createdAt,
    });
    if (!open) {
      outcome = 'closed';
    } else if (!current) {
      outcome = 'stale';
      detail = `the pull request is at ${watched.headSha ? short(watched.headSha) : 'another commit'} now; this verdict was for ${short(headSha)}`;
    } else if (decision.triggers && holdForPerson && !unverifiedBlockers(deps.db, job.repoId, prNumber).length) {
      // Only evidence or clarification is missing: a revision cannot provide either.
      outcome = 'needs-verification';
      detail = acceptanceOverride;
    } else if (decision.triggers) {
      if (!reviseActive(deps.config, repo)) {
        outcome = 'no-revise';
      } else {
        const revision: RevisionRequest = {
          trigger: decision.kind,
          pullRequest: { number: prNumber, url: watched.prUrl, branch: watched.branch },
          sourceRunId: watched.sourceRunId,
          originalEventId: watched.originalEventId,
          review: decision.review,
          reviewedSha: decision.reviewedSha,
          ...(revisionFindings.length ? { findings: revisionFindings } : {}),
          ...(enforced && (enforced.unmet.length || enforced.pending.length) ? { acceptance: revisionCriteria(enforced) } : {}),
        };
        const max = repo.maxRevisions ?? DEFAULT_MAX_REVISIONS;
        const record = {
          repoId: job.repoId,
          reviewId: decision.reviewId,
          prNumber,
          reviewer: login,
          trigger: decision.kind,
          reviewUrl: decision.review.url,
          submittedAt: decision.review.submittedAt,
        };
        const queued = enqueueRevision(deps.db, { ...record, job: revisionJob(repoRef, watched, revision), max }, now);
        // A retry of this step finds the record the first try wrote.
        const recorded = queued.status === 'duplicate' ? getReviewRequest(deps.db, job.repoId, decision.reviewId) : null;
        if (queued.status === 'queued' || recorded?.state === 'queued') {
          outcome = 'revision-queued';
          revisionJobId = queued.status === 'queued' ? queued.job.id : (recorded?.jobId ?? undefined);
          log.info('revision job queued for the reviewer findings', { job: revisionJobId });
        } else {
          outcome = 'over-limit';
          detail = `pull request #${prNumber} has used its ${max} revision(s) (maxRevisions)`;
          log.info('changes requested by the reviewer, but the pull request reached maxRevisions', { max });
        }
      }
    } else {
      outcome = 'ready';
      // 3. Ready for the current head: a draft becomes ready for review. Checked against GitHub
      // first, since someone may have pushed since the worker last looked.
      hold();
      const readAt = new Date(now()).toISOString();
      const pr = await deps.api.getPullRequest(repoRef, prNumber);
      if (pr.state !== 'open') {
        outcome = 'closed';
      } else if (pr.headSha !== headSha) {
        await observeLiveHead(deps, repoRef, { prNumber, branch: request.pullRequest.branch }, pr.headSha, readAt);
        outcome = 'stale';
        detail = `the pull request is at ${short(pr.headSha)} now; this verdict was for ${short(headSha)}`;
      } else if (pr.draft && !ciSettings(deps.config, repo)) {
        // With the CI step on, the draft is marked ready once the checks of this head passed (ci.ts).
        hold();
        await deps.api.markPullRequestReady(repoRef, pr.nodeId);
        markReadyRecorded(deps.db, job.repoId, prNumber, now);
        await runLog([`marked pull request #${prNumber} ready for review`]);
      }
    }
    // 3. The state step 2a recorded, answered in the threads; a thread is resolved only while
    // GitHub still shows the reviewed head (checked right before each resolution).
    if (answers && outcome !== 'stale' && outcome !== 'closed') {
      const answered = await answerInThreads(threadDeps, { repo: repoRef, prNumber, runId, headSha, round, login, comments: ownComments, answers, stillCurrent });
      if (answered.log.length) await runLog(answered.log);
    }
    // 4. Ready for the current head, or held back for a person (needs-verification: no revision
    // answers that, so none would reach its suggestions either), with suggestions open
    // (review.suggestions): their one revision is queued now, from local state, so it runs before
    // anything else happens to this head; the suggestion step (suggestions.ts) settles them
    // otherwise, before the checks and the merge of a ready head. A held head stays held.
    let suggestions: QueueDecision | null = null;
    const held = outcome === 'needs-verification';
    if (outcome === 'ready' || held) {
      hold();
      const fresh = getLoopPr(deps.db, job.repoId, prNumber);
      if (fresh && fresh.headSha === headSha) suggestions = queueSuggestions(deps, repoRef, repo, fresh, { reviewUrl: rev.reviewUrl ?? request.pullRequest.url, worker: login, held });
      if (suggestions?.status === 'queued') {
        revisionJobId = suggestions.jobId;
        await runLog([
          held
            ? `suggestions: revision job ${suggestions.jobId} queued for ${suggestions.count} suggestion(s) of ${short(headSha)}; a person still checks its acceptance criteria`
            : `suggestions: revision job ${suggestions.jobId} queued for ${suggestions.count} suggestion(s), before the checks and the merge of ${short(headSha)}`,
        ]);
      }
    }

    hold({ outcome, outcomeDetail: detail, ...(revisionJobId ? { revisionJobId } : {}) });
    const done = finish({ state: 'published' });
    // Quiet notifications: where the loop rests now. The review itself (its next step) is what
    // asks the person, so no comment is added here.
    const status =
      suggestions?.status === 'queued'
        ? suggestionStatus(prNumber, headSha, suggestions.count, Boolean(autoMergeMethod(deps.config, repo)), held)
        : verdictStatus(deps.config, repo, outcome, prNumber, headSha);
    if (status && quietFor(deps.config, { repoId: job.repoId, repoFullName })) {
      await noteStatus({ api: deps.api, log }, { repo: repoRef, issue: job.issueNumber, target: { pr: prNumber }, sha: headSha, latest: true, ...(startOf(run) !== undefined ? { at: startOf(run)! } : {}), ...status });
    }
    await runLog([`verdict ${verdict}: ${outcome}${detail ? ` (${detail})` : ''}`]);
    log.info('review posted', { verdict, outcome, review: done.reviewUrl });
    return { status: 'published', review: done, already: false };
  } catch (err) {
    if (err instanceof PrReviewSupersededError) {
      log.warn('review attempt superseded', { attempt: fence.attempt });
      await runLog([`attempt ${fence.attempt} stopped: a newer attempt took over`]);
      return { status: 'busy', reason: err.message };
    }
    const classified = classifyFailure(err, { repoFullName, runId, aborted: Boolean(opts.signal?.aborted) });
    const { retryable, retryAfter } = classified;
    const error = classified.error.replace(/^publication was stopped/, 'posting the review was stopped');
    const attempts = rev.attempts;
    let nextAttemptAt: string | null = null;
    if (retryable && attempts < REVIEW_MAX_AUTO_ATTEMPTS) {
      const backoff = retryAfter ?? Math.min(MAX_BACKOFF_SECONDS, BASE_BACKOFF_SECONDS * 2 ** (attempts - 1));
      nextAttemptAt = new Date(now() + backoff * 1000).toISOString();
    }
    if (!finishPrReview(deps.db, runId, fence.attempt, { state: 'failed', error, retryable, nextAttemptAt, now })) {
      log.warn('review attempt superseded', { attempt: fence.attempt, error });
      return { status: 'busy', reason: new PrReviewSupersededError(runId, fence.attempt).message };
    }
    const hint = nextAttemptAt ? `the worker retries at ${nextAttemptAt}; "updraft publish ${runId}" retries now` : `fix the cause, then run "updraft publish ${runId}"`;
    await runLog([`failed: ${error}`, hint]);
    log.warn('review not posted', { error, retryable, attempts });
    try {
      recordError(deps.db, { scope: 'review', repoFullName, jobId: job.id, message: `run ${runId}: ${error} (${hint})`, at: new Date(now()).toISOString() });
    } catch {
      // the pr_reviews row already holds the error
    }
    return { status: 'failed', error, retryable, review: getPrReview(deps.db, runId)! };
  }
}

// ---------------------------------------------------------------------------
// The worker's side
// ---------------------------------------------------------------------------

/**
 * The worker's publisher when the review loop is on. A reviewer run goes to postReview; every
 * other run goes to `inner` (publication and the revision push, when those are on), and whatever
 * that pushed gets its reviewer job right after, from local state. After each poll it also
 * retries review postings that are due and takes the auto-merge step (merge.ts).
 */
export function createReviewLoopPublisher(deps: PublishDeps, inner?: Publisher): Publisher {
  const post = async (runId: string, signal?: AbortSignal) => {
    try {
      const r = await postReview(deps, runId, { signal });
      if (r.status === 'not-eligible') deps.log.debug('reviewer run not posted', { runId, reason: r.reason });
    } catch (err) {
      deps.log.error('posting a review crashed', { runId, error: message(err) });
    }
  };
  const schedule = () => {
    try {
      const only = deps.scope ? (pr: { repoId: number; prNumber: number }) => deps.scope!.pr(pr.repoId, pr.prNumber) : undefined;
      for (const job of scheduleAllReviews(deps.db, deps.config, deps.now, only)) {
        deps.log.info('reviewer job queued', { job: job.id, repo: job.repoFullName, pr: job.envelope.review?.pullRequest.number, head: job.envelope.review?.headSha, pool: job.pool });
      }
    } catch (err) {
      deps.log.error('could not queue reviewer jobs', { error: message(err) });
    }
  };
  const isReviewRun = (runId: string): boolean => {
    try {
      const run = getRun(deps.db, runId);
      const job = run ? getJob(deps.db, run.jobId) : null;
      return job !== null && reviewOf(job) !== null;
    } catch {
      return false;
    }
  };
  return {
    // Not an async function: `inner` (the revision push) must create its row before this returns to the worker.
    afterRun: (runId, signal) => (isReviewRun(runId) ? post(runId, signal) : (inner?.afterRun(runId, signal) ?? Promise.resolve())).then(schedule),
    async sweepUnpublished(signal, opts) {
      await inner?.sweepUnpublished(signal, opts);
    },
    async retryDue(signal) {
      await inner?.retryDue(signal);
      let due: string[] = [];
      try {
        due = listDuePrReviews(deps.db, { now: deps.now }).filter((id) => deps.scope?.run(id) ?? true);
      } catch (err) {
        deps.log.error('could not list reviews to retry', { error: message(err) });
      }
      for (const runId of due) {
        if (signal?.aborted) return;
        await post(runId, signal);
      }
      schedule();
      if (signal?.aborted) return;
      // Verified threads whose resolution did not happen yet (#190): tried on every poll until GitHub confirms it.
      await resolveVerifiedThreadsAll(deps, signal);
      if (signal?.aborted) return;
      // The suggestions of heads found ready (review.suggestions), before their checks and merge.
      await evaluateSuggestionsAll(deps, signal);
      schedule();
      if (signal?.aborted) return;
      // The checks of heads found ready (ciFix), before the merge: a merge needs them passed.
      await evaluateCiAll(deps, signal);
      if (signal?.aborted) return;
      await postCiNotices(deps, signal);
      schedule();
      if (signal?.aborted) return;
      await evaluateAutoMerges(deps, signal);
      if (!signal?.aborted) await postMergeNotices(deps, signal);
    },
  };
}

/** True when reviewer runs happen for any repository. */
export function reviewsEnabled(config: UpdraftConfig): boolean {
  return Object.values(config.repositories).some((r) => reviewActive(config, r));
}
