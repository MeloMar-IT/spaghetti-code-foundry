import type { CheckRun } from "../delivery/handoff.js";
import type { ThreadSignals } from "../review/acceptance.js";
import type { Comment, Issue, RestIssue, UpsertOptions, UpsertResult } from "../github.js";
import { isLocalRepoName } from "../auth/local-name.js";
import { GitHubStore } from "./github-store.js";

export type StoryState = "open" | "closed";
export type ChangeState = "open" | "merged" | "closed" | "gone" | "unknown";
export type BranchMergeState = "merged" | "not_merged" | "gone" | "unknown";
/** An open pull request found by its branch. */
export interface ChangeRef { number: number; url: string; headRefName: string; state: string }
/** One merged pull request as gh lists it; the caller checks the fields. */
export interface MergedChange { number?: unknown; title?: unknown; url?: unknown; mergedAt?: unknown; baseRefName?: unknown; body?: unknown }
/** A line comment of a review. */
export interface ReviewComment { body: string; created_at: string; user?: { login: string }; path?: string; line?: number | null; original_line?: number | null }
/** A pull request as the pr-review flow reads it. `headRefOid` is the commit the review is for. */
export interface ChangeForReview { number: number; state: string; title: string; body: string; baseRefName: string; headRefOid: string }
/** A review of a pull request: its text, the commit it was made for and its author. */
export interface ChangeReview { body: string; commitId: string; login: string; id?: number; mine?: boolean }
/** A review thread of a pull request; only its first comment is read. `reviewId` is the id of the review that comment belongs to (0 when none). */
export interface ReviewThread extends ThreadSignals { id: string; path: string; line: number; comments: number; author: string; body: string; reviewId: number; mine?: boolean }
/** One review to post: a line comment is on a line of the new file (`RIGHT`). */
export interface ReviewToPost { commitId: string; body: string; comments: { path: string; line: number; side: "RIGHT"; body: string }[] }
/** A commit status to set (the merge check of the pr-review flow). */
export interface CommitStatusToSet { state: "pending" | "success" | "failure" | "error"; context: string; description: string; targetUrl?: string }
/** What the pr-fix flow reads of a pull request. `fork`: its head is in another repository. */
export interface ChangeForFix { number: number; state: string; headRefName: string; headRefOid: string; baseRefName: string; fork: boolean; title: string }
/** A pull request by number, or its https address. */
export type ChangeId = number | string;

/** Runs gh with these arguments (and the text on stdin) and returns its output. It throws when gh fails; the error's `stderr`, or its `message`, carries gh's text. */
export type GhCall = (args: string[], input?: string) => string;

/** Runs one gh call for a caller that owns its process: its exact environment, sign-in and limits. The text goes on stdin. */
export type GhRunner<R> = (args: string[], stdin: string) => Promise<R>;
/** Runs one call of the platform CLI with the caller's own process settings (sign-in, time limit, stop). `input` goes on stdin; undefined for a read. Rejects when the call fails; the store passes the error on unchanged. */
export type PlatformRunner = (args: string[], input?: string) => Promise<string>;
/** Tags and releases of the repository, each call on the caller's runner. Reads return the platform's text unchanged. A release is always made as a draft. */
export interface ReleaseCalls {
  /** One JSON object per line. */
  list(): Promise<string>;
  get(id: number): Promise<string>;
  /** The newest published release (not a draft, not a pre-release), as GitHub picks it. */
  latest(): Promise<string>;
  create(o: { tag: string; body: string; prerelease: boolean; commit?: string; latest?: "false" | "legacy" }): Promise<string>;
  remove(id: number): Promise<string>;
  removeAsset(id: number): Promise<string>;
  /** Replaces the notes (the body) of a draft release. */
  updateNotes(id: number, body: string): Promise<string>;
  /** Renames one asset of a release and clears its label (a finished file is no longer a temporary one); the answer is the asset's JSON. */
  renameAsset(id: number, name: string): Promise<string>;
  /** Uploads a file as an asset; `label` is stored with the asset (the upload code marks its temporary files with it). */
  upload(uploadUrl: string, name: string, file: string, label?: string): Promise<string>;
  tagObject(sha: string): Promise<string>;
  /** "<ref> <type> <sha>" lines. */
  tagRefs(prefix: string): Promise<string>;
  tagRef(name: string): Promise<string>;
  createTagObject(o: { tag: string; message: string; commit: string }): Promise<string>;
  createTagRef(name: string, tagSha: string): Promise<string>;
}
/** A story as the synchronous part sees it. `state` is upper case. */
export interface SyncStory { number: number; title: string; state: string; body: string }
/** The synchronous view of the stories, bound to the runner of the caller (for tools that run gh themselves). */
export interface SyncStories {
  /** undefined only for a confirmed not-found; a malformed answer or another gh error throws. */
  get(issue: number): SyncStory | undefined;
  /** Malformed entries are dropped; an answer that is not a list throws. */
  list(limit: number): SyncStory[];
  /** The body goes on stdin. */
  setBody(issue: number, body: string): void;
  // The rest return the text of gh, unchanged: the caller parses it and keeps its own handling of a bad answer.
  /** `fields` is a comma list of JSON field names. */
  view(issue: number, fields: string): string;
  openList(limit: number, fields: string): string;
  create(o: { title: string; body: string; labels: string[] }): string;
  comment(issue: number, body: string): string;
  /** Removals come first. */
  setLabels(issue: number, add: string | undefined, remove: string[]): void;
  close(issue: number, reason: "completed" | "not planned"): void;
  /** The login gh acts as. */
  viewer(): string;
  listChanges(o: { state: "open" | "all"; limit: number; fields: string; head?: string }): string;
  viewChange(pr: ChangeId, fields: string): string;
  openChange(o: { head: string; base?: string; title: string; body: string; draft?: boolean }): string;
  updateChange(pr: ChangeId, o: { title?: string; body: string }): void;
  requestReview(pr: ChangeId, who: string): void;
}
/** An open pull request as the watcher lists it. */
export interface OpenChange { number: number; headRefName: string; state: string; url?: string; title?: string; createdAt?: string }
/** The conversation of a pull request. */
export interface ChangeActivity {
  comments: Comment[];
  reviews: { author: { login: string }; body: string; state: string; submittedAt: string }[];
  commits: { committedDate: string }[];
}

/**
 * Everything the Foundry does with the stories (issues) of one repository and with their change requests (pull requests).
 * A store is bound to one repository. It keeps no gh session: each call runs in the session of the caller (`withGhEnv`).
 */
/** A file kept next to a story (a local project only): `name` is relative to the stories folder, `from` is the absolute file to copy. */
export interface StoryFileCopy {
  name: string;
  from: string;
}

export interface StoryStore {
  readonly repo: string;
  // stories
  listByLabel(label: string, timeoutMs?: number): Promise<RestIssue[]>;
  listOpenWithLabel(label: string, o: { limit: number; timeoutMs?: number }): Promise<Issue[]>;
  listOpenWithAnyLabel(label: string, anyOf: string[], o: { limit: number; timeoutMs?: number }): Promise<Issue[]>;
  listClosedWithAnyLabel(anyOf: string[], o: { limit: number; timeoutMs?: number }): Promise<Issue[]>;
  listWithBodies(limit: number, timeoutMs?: number): Promise<Issue[]>;
  isClosed(issue: number, timeoutMs?: number): Promise<boolean>;
  stateAndLabels(issue: number, timeoutMs?: number): Promise<{ state: string; labels: { name: string }[] }>;
  searchOverrules(o: { since: string; limit: number; timeoutMs?: number }): Promise<{ number: number; updatedAt?: string }[]>;
  listOpenByLabelPages(label: string, o: { fromPage: number; pages: number; timeoutMs?: number }): Promise<{ pages: Map<number, RestIssue[]>; next: number }>;
  listOpen(o: { pages: number; timeoutMs?: number }): Promise<{ issues: RestIssue[]; cut: boolean }>;
  /**
   * `fromPage` (default 1) is the first page read, 100 per page; `pages` pages are read from there. `cut`: there is more after the last
   * page read. `pulls`: a GitHub store keeps pull requests in the answer (marked by `pull_request`).
   */
  listAll(o: { pages: number; fromPage?: number; pulls?: boolean; timeoutMs?: number }): Promise<{ issues: RestIssue[]; cut: boolean }>;
  listNewest(timeoutMs?: number): Promise<RestIssue[]>;
  listNewestCut(timeoutMs?: number): Promise<{ issues: RestIssue[]; cut: boolean }>;
  get(issue: number, timeoutMs?: number): Promise<RestIssue | undefined>;
  states(numbers: number[], o?: { timeoutMs?: number; before?: () => void; env?: NodeJS.ProcessEnv }): Promise<Map<number, StoryState>>;
  state(issue: number, o?: { timeoutMs?: number; env?: NodeJS.ProcessEnv }): Promise<StoryState>;
  /** `guard` (local stores only) runs under the lock before the first write; it throws to stop the write. */
  create(o: { title: string; body: string; labels: string[]; files?: readonly StoryFileCopy[] }, timeoutMs?: number, guard?: () => void): Promise<RestIssue>;
  /**
   * Local stores only: commit a created story (and the number file, and `files`) that was saved but whose commit failed. `guard` runs
   * under the lock, before any write. A GitHub store never gets files.
   */
  commitCreated?(issue: number, timeoutMs?: number, guard?: () => void, files?: readonly StoryFileCopy[]): Promise<void>;
  edit(issue: number, o: { title?: string; body: string }, timeoutMs?: number): Promise<RestIssue>;
  /** `guard` (local stores only) runs under the story lock, right before the write; it throws to stop it. */
  setLabels(issue: number, add: string | undefined, remove: string[], timeoutMs?: number, guard?: () => void): Promise<void>;
  ensureLabel(name: string, color: string, description: string): Promise<void>;
  createLabelIfMissing(name: string, color: string, description: string, timeoutMs?: number): Promise<void>;
  labels(timeoutMs?: number): Promise<string[]>;
  comments(issue: number, timeoutMs?: number): Promise<Comment[]>;
  comment(issue: number, body: string, timeoutMs?: number): Promise<string | undefined>;
  // What flow steps save and print (tools/story): the text of gh, unchanged. A later store makes the same text itself.
  stepIssue(issue: number, timeoutMs?: number): Promise<string>;
  stepBody(issue: number, timeoutMs?: number): Promise<string>;
  stepText(issue: number, timeoutMs?: number): Promise<string>;
  stepComments(issue: number, timeoutMs?: number): Promise<string>;
  stepFoundryComments(issue: number, timeoutMs?: number): Promise<string>;
  stepComment(issue: number, body: string, timeoutMs?: number): Promise<string>;
  stepCreate(o: { title: string; body: string; labels: string[] }, timeoutMs?: number): Promise<string>;
  // Those returning a number run gh with the stdout and stderr of this process and return its exit status (a shell's: 128 + the signal).
  stepTitle(issue: number, timeoutMs?: number): Promise<string>;
  stepLabels(issue: number, timeoutMs?: number): Promise<string>;
  stepCommentsAndLabels(issue: number, timeoutMs?: number): Promise<string>;
  stepPlainText(issue: number, timeoutMs?: number): Promise<string>;
  stepAuthors(issue: number, timeoutMs?: number): Promise<string>;
  stepClose(issue: number, reason: "completed" | "not planned", timeoutMs?: number): Promise<string>;
  stepFindChange(branch: string, timeoutMs?: number): Promise<string>;
  stepReviewDecision(branch: string, timeoutMs?: number): Promise<string>;
  stepListChanges(o: { head: string; base: string }, timeoutMs?: number): Promise<string>;
  stepCommentOnChange(pr: ChangeId, body: string, timeoutMs?: number): Promise<string>;
  /** Keeps one comment per marker on a pull request (story pr-comment --marker). GitHub only. */
  stepKeepCommentOnChange?(pr: number, body: string, marker: string, timeoutMs?: number): Promise<string>;
  /** Keeps one comment of ours on the issue whose last line is `marker` (story comment --marker): updates it, or posts it. Prints its link. GitHub only. */
  stepKeepComment?(issue: number, body: string, marker: string, timeoutMs?: number): Promise<string>;
  /** Did the account the tool acts as write the issue? "true" or "false" (story issue-mine). GitHub only. */
  stepIssueMine?(issue: number, timeoutMs?: number): Promise<string>;
  /** The strict writer (story comment --exact): posts when no comment of ours ends with `marker`, does nothing when it holds exactly `body`, throws when it holds other text; never edits. GitHub only. */
  stepCommentExact?(issue: number, body: string, marker: string, timeoutMs?: number): Promise<string>;
  stepSetReady(pr: ChangeId, ready: boolean, timeoutMs?: number): Promise<string>;
  stepChangeText(pr: number, timeoutMs?: number): Promise<string>;
  stepReviewComments(pr: number, timeoutMs?: number): Promise<string>;
  stepReviews(pr: number, timeoutMs?: number): Promise<string>;
  /**
   * `state: "all"`: closed stories too. With a `limit`, each has its `state` (#1758). Without one, every story is listed, with its state,
   * address and author (the author of a local story is the store's own). `timeoutMs` is for the GitHub store only.
   */
  stepOpenStories(o: { limit?: number; comments: boolean; state?: "open" | "all"; timeoutMs?: number }): Promise<number>;
  stepOpenChange(o: { head: string; base?: string; title: string; body: string; draft?: boolean }, timeoutMs?: number): Promise<number>;
  /** The newest completed CI run of every workflow on a branch, as JSON (see ci-last.ts). GitHub only. */
  stepLastCi?(branch: string, timeoutMs?: number): Promise<string>;
  /** The open pull requests for the pr-review watcher: up to `pages` pages of 100, oldest first, entries unchecked (the caller checks each one). `more`: the bound stopped the reading. `firstPage` (default 1): the first page to read, so the watcher and the /fix sweep read a long list in windows. GitHub only. */
  openChangesForReview?(pages: number, timeoutMs?: number, firstPage?: number): Promise<{ entries: unknown[]; more: boolean }>;
  /** The review threads of a pull request (up to 1000), malformed entries left out. GitHub only. The timeout is not optional. */
  reviewThreads?(pr: number, timeoutMs: number): Promise<ReviewThread[]>;
  /** One page (up to 100) of the review threads from the cursor `after` (none: the first page); `next` is the cursor of the following page, absent on the last. GitHub only. The timeout is not optional. */
  reviewThreadPage?(pr: number, after: string | undefined, timeoutMs: number): Promise<{ threads: ReviewThread[]; next?: string }>;
  /** The ids of the reviews of a pull request that the account gh acts as wrote (GitHub's viewerDidAuthor): for a GitHub App token, which has no login. GitHub only. */
  ownReviewIds?(pr: number, timeoutMs?: number): Promise<number[]>;
  /** Marks one review thread as resolved; throws unless GitHub says it is. GitHub only. The timeout is not optional. */
  resolveReviewThread?(threadId: string, timeoutMs: number): Promise<void>;
  /** Prints workflow, commit, branch and address of one CI run, as gh does (live gh: its output and exit status). GitHub only. */
  stepCiRun?(runId: number, timeoutMs?: number): Promise<number>;
  /** Prints the log of the failed jobs of one CI run, as `gh run view --log-failed` (live gh). GitHub only. */
  stepCiFailedLog?(runId: number, timeoutMs?: number): Promise<number>;
  /** The review comments of the repository created since `since` (ISO time), newest first, up to `pages` pages of 100; entries unchecked. GitHub only (the /fix command). */
  recentReviewComments?(o: { since: string; pages: number }, timeoutMs?: number): Promise<{ entries: unknown[]; more: boolean }>;
  /** The review comments of one pull request (replies included), up to `pages` pages of 100; entries unchecked. `more`: the bound stopped the reading. GitHub only. */
  changeReviewComments?(pr: number, pages: number, timeoutMs?: number, fromPage?: number): Promise<{ entries: unknown[]; more: boolean }>;
  /** One review comment of the repository, as the REST API gives it (unchecked). GitHub only. */
  reviewComment?(id: number, timeoutMs?: number): Promise<unknown>;
  /** One review of a pull request by its id. GitHub only. */
  changeReviewById?(pr: number, reviewId: number, timeoutMs?: number): Promise<{ body: string; login: string }>;
  /** Replies in the thread of a review comment. Never retried: a lost answer may still have posted it. GitHub only. */
  replyToReviewComment?(pr: number, commentId: number, body: string, timeoutMs?: number): Promise<{ id: number; url: string }>;
  /** The fields the pr-fix flow needs of a pull request. GitHub only. */
  changeForFix?(pr: number, timeoutMs?: number): Promise<ChangeForFix>;
  /** The login the store acts as (`gh api user`). */
  stepLogin?(timeoutMs?: number): Promise<string>;
  /** The author's login of one comment by its id, in the form the issue list uses. GitHub only. */
  stepCommentAuthor?(commentId: number, timeoutMs?: number): Promise<string>;
  stepChecks(branch: string): Promise<number>;
  stepCheckout(pr: ChangeId): Promise<number>;
  /** Squash-merges the pull request of a branch. `matchHead`: GitHub refuses the merge when the head is another commit (`--match-head-commit`). */
  stepMerge(branch: string, matchHead?: string, timeoutMs?: number): Promise<number>;
  /** One line `<head> <base> <decision> <yes|no> <OPEN|MERGED>` of the branch's pull request (see merge-state.ts). GitHub only. The timeout is not optional. */
  stepMergeState?(branch: string, timeoutMs: number): Promise<string>;
  upsertStatusComment(issue: number, body: string, o: UpsertOptions): Promise<UpsertResult>;
  close(issue: number, reason: "completed" | "not_planned", timeoutMs?: number): Promise<RestIssue>;
  reopen(issue: number, timeoutMs?: number): Promise<RestIssue>;
  // change requests (pull requests)
  findChange(branch: string, timeoutMs?: number): Promise<ChangeRef | undefined>;
  changeState(pr: number, timeoutMs?: number): Promise<ChangeState>;
  /** Is `head` (a branch name or a commit SHA) contained in `base`? */
  branchMerged(base: string, head: string, timeoutMs?: number): Promise<BranchMergeState>;
  openChange(o: { head: string; base?: string; title: string; body: string; draft?: boolean }, timeoutMs?: number): Promise<string>;
  openChangeWith<R>(o: { head: string; base: string; title: string; body: string; draft?: boolean }, run: GhRunner<R>): Promise<R>;
  updateChange(pr: ChangeId, o: { title?: string; body: string }, timeoutMs?: number): Promise<void>;
  mergeChange(pr: ChangeId, timeoutMs?: number): Promise<void>;
  closeChange(pr: ChangeId, timeoutMs?: number): Promise<void>;
  changeComments(pr: number, timeoutMs?: number): Promise<Comment[]>;
  commentOnChange(pr: number, body: string, timeoutMs?: number): Promise<string | undefined>;
  mergedChanges(limit: number, timeoutMs?: number): Promise<MergedChange[]>;
  /** The merged pull requests of branch `head` into `base`, as gh lists them: the caller checks the fields. */
  mergedBetween(o: { base: string; head: string; limit: number }, timeoutMs?: number): Promise<unknown>;
  checks(sha: string, timeoutMs?: number): Promise<CheckRun[]>;
  reviewComments(pr: number, timeoutMs?: number): Promise<ReviewComment[]>;
  openChanges(limit: number, timeoutMs?: number): Promise<OpenChange[]>;
  changeActivity(pr: number, timeoutMs?: number): Promise<ChangeActivity>;
  // review of a pull request (the pr-review flow)
  changeForReview(pr: number, timeoutMs?: number): Promise<ChangeForReview>;
  /** Every review of the pull request (all pages). */
  changeReviews(pr: number, timeoutMs?: number): Promise<ChangeReview[]>;
  /** Posts one review (event COMMENT). Never retried: a lost answer may still have posted it. */
  postReview(pr: number, review: ReviewToPost, timeoutMs?: number): Promise<{ id: number; url: string }>;
  /** Sets a commit status. GitHub only. */
  setCommitStatus?(sha: string, status: CommitStatusToSet, timeoutMs?: number): Promise<void>;
  // synchronous part
  sync(run: GhCall): SyncStories;
  /** Reads one page of the stories and of the pull requests with the caller's runner; one failing does not stop the other. */
  probeAccess<R>(run: GhRunner<R>, host?: string): Promise<{ stories: PromiseSettledResult<R>; changes: PromiseSettledResult<R> }>;
  // code platform: commits, CI, releases (the platform's text, unchanged; the caller parses it)
  branchHead(branch: string, timeoutMs?: number): Promise<string>;
  fileAt(path: string, commit: string, timeoutMs?: number): Promise<string>;
  compareCommits(from: string, to: string, timeoutMs?: number): Promise<string>;
  ciRuns(branch: string, timeoutMs?: number): Promise<string>;
  ciJobs(runId: number, timeoutMs?: number): Promise<string>;
  ciJobLog(jobId: number, timeoutMs?: number): Promise<string>;
  /** The fields of one workflow run. */
  ciRun(runId: number, timeoutMs?: number): Promise<string>;
  /** The log of a whole workflow run (all its jobs) as plain text, as `gh run view --log` prints it: one line per log line, after the job and step names. */
  ciRunLog(runId: number, timeoutMs?: number): Promise<string>;
  /** The newest completed run of a branch that failed (the caller still checks which one counts). */
  ciLatestFailed(branch: string, timeoutMs?: number): Promise<string>;
  ciWorkflowRuns(workflow: string, o: { page: number; perPage: number }, timeoutMs?: number): Promise<string>;
  /** "admin", "maintain", "write", "read", … Rejects when the platform cannot tell. */
  permission(login: string, timeoutMs?: number): Promise<string>;
  /** Tags and releases on the caller's runner. */
  releases(run: PlatformRunner): ReleaseCalls;
}

const stores = new Map<string, StoryStore>();

// The local store needs packages (zod, yaml) and the repository registry. It is loaded once, here, and only used for a `local:`
// name: a process that has no node_modules (the story tool in a container) still serves every GitHub repository, and says why
// when it is asked for a local one.
let local: typeof import("./local-binding.js") | undefined;
let localProblem = "";
try {
  local = await import("./local-binding.js");
} catch (e) {
  localProblem = e instanceof Error ? e.message : String(e);
}

export const LOCAL_DIR_ENV = "FACTORY_LOCAL_REPO_DIR";
export { isLocalRepoName } from "../auth/local-name.js";

/** Is this a name the story tools accept: a GitHub `owner/repo` or a connected local repository's name? */
export function isStoryRepoName(repo: string): boolean {
  return typeof repo === "string" && (/^[\w.-]+\/[\w.-]+$/.test(repo) || isLocalRepoName(repo));
}

const bound = new Map<string, string>();

/**
 * The store for a tool process. A GitHub name is the same as `storeFor`. A local name is bound to the folder in
 * `FACTORY_LOCAL_REPO_DIR` (set by the engine), not to the repository registry; later `storeFor` calls in this process get it too.
 */
export function storeForTool(repo: string, env: NodeJS.ProcessEnv = process.env): StoryStore {
  if (!isLocalRepoName(repo)) return storeFor(repo);
  if (!local) throw new Error(`local repositories are not available in this process: ${localProblem}`);
  const dir = env[LOCAL_DIR_ENV];
  if (!dir) throw new Error(`${LOCAL_DIR_ENV} is not set: the Foundry sets it for a run on a local repository`);
  const have = stores.get(repo);
  if (have && bound.get(repo) === dir) return have;
  const s = local.localStoreAt(dir, repo);
  stores.set(repo, s);
  bound.set(repo, dir);
  return s;
}

/**
 * The store of a repository. A `local:<slug>-<id8>` string is a connected local repository (a `LocalStore` on its folder);
 * every other string is a GitHub repository. One instance per repository string; a failed lookup caches nothing.
 */
export function storeFor(repo: string): StoryStore {
  let s = stores.get(repo);
  if (!s) {
    if (isLocalRepoName(repo)) {
      if (!local) throw new Error(`local repositories are not available in this process: ${localProblem}`);
      s = local.localStoreFor(repo);
    } else {
      s = new GitHubStore(repo);
    }
    stores.set(repo, s);
  }
  return s;
}
