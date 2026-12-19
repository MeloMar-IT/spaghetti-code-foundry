import { findOwnComment, isBot, isStatusComment, sameBody } from "../github.js";
import { StoryCommitError, type LocalStore, type LocalStoryFacts } from "../stories/local-store.js";
import { isLocalRepoName, storeFor } from "../stories/store.js";

/** Every call to GitHub from a retry gives up after this long. */
const READ_MS = 15_000;

/**
 * Whether the account the Foundry posts as wrote this comment after its latest Foundry comment (a failure, say; the
 * status comment does not count). Rejects when that cannot be told. Shared by Your turn and Ask Foundry, so a hint
 * is never posted twice whichever one retries it.
 */
export async function hintOnStory(repo: string, issue: number, body: string): Promise<boolean> {
  const list = await storeFor(repo).comments(issue, READ_MS);
  const latest = await findOwnComment([...list].reverse(), (c) => isBot(c) && !isStatusComment(c), READ_MS);
  const since = latest ? list.slice(list.indexOf(latest) + 1) : list;
  return (await findOwnComment(since, (c) => sameBody(c.body, body), READ_MS)) !== undefined;
}

const claims = new WeakMap<object, Set<string>>();

/**
 * Marks a story as being retried by this server, under one key for both entry points. Returns the release, or
 * undefined when another retry holds it. Synchronous: no await between the check and the claim.
 */
export function claimRetry(owner: object, repo: string, issue: number): (() => void) | undefined {
  const busy = claims.get(owner) ?? claims.set(owner, new Set()).get(owner)!;
  const key = `${repo.toLowerCase()}#${issue}`;
  if (busy.has(key)) return undefined;
  busy.add(key);
  return () => void busy.delete(key);
}

/**
 * The two writes of "retry with a hint", for Your turn and for Ask Foundry: post the comment, then remove the watcher's
 * failed label. It keeps no state and opens no GitHub session: the caller says whether the comment is there already,
 * runs this with the watcher's sign-in and puts the result into its own words.
 */

/** GitHub's comment limit is 65 536 characters; the text also travels in a command line. */
export const MAX_TEXT = 60_000;

/** Whether a text a person typed may not be posted: too long, or it holds a Foundry marker. */
export const badText = (t: string): boolean => t.length > MAX_TEXT || isBot({ body: t });

/** The name a comment is signed with. */
export const signerOf = (name: string | undefined): string => (name ?? "").replace(/\s+/g, " ").trim() || "a Foundry user";

/** The comment could not be posted (as far as the call says); the label was not touched. */
export class RetryPostError extends Error {
  constructor(cause: unknown) {
    super("the comment could not be posted", { cause });
    this.name = "RetryPostError";
  }
}

export interface RetryResult {
  /** "before": it was there already, so nothing was posted. */
  comment: "none" | "posted" | "before";
  /** A local story: the comment is saved but git did not commit it. The label was not touched. */
  uncommitted?: true;
  labelError?: Error;
}

export interface RetryWrites {
  repo: string;
  issue: number;
  /** The watcher's failed label. */
  failed: string;
  /** The comment to post first; without one only the label is removed. */
  body?: string;
  /** The comment is on the story already. */
  posted?: boolean;
  /** Called as soon as the comment is saved, also when its commit failed. */
  onPosted?: () => void;
  /** A local story only: runs under the story lock before each write; it throws to change nothing. */
  guard?: (story: LocalStoryFacts) => void;
  /** Runs right before each write. A throw before the comment is passed on; before the label it is the label's error. */
  before?: () => void;
  timeoutMs: number;
}

export async function retryWrites(o: RetryWrites): Promise<RetryResult> {
  const local = isLocalRepoName(o.repo);
  let comment: RetryResult["comment"] = "none";
  if (o.body) {
    if (o.posted) comment = "before";
    else {
      // outside the `try`: a refusal is no failed post
      o.before?.();
      try {
        if (local && o.guard) await (storeFor(o.repo) as LocalStore).comment(o.issue, o.body, o.timeoutMs, o.guard);
        else await storeFor(o.repo).comment(o.issue, o.body, o.timeoutMs);
      } catch (e) {
        if (local && e instanceof StoryCommitError) {
          o.onPosted?.();
          return { comment: "posted", uncommitted: true };
        }
        throw new RetryPostError(e);
      }
      o.onPosted?.();
      comment = "posted";
    }
  }
  try {
    o.before?.();
    if (local && o.guard) await (storeFor(o.repo) as LocalStore).setLabels(o.issue, undefined, [o.failed], o.timeoutMs, o.guard);
    else await storeFor(o.repo).setLabels(o.issue, undefined, [o.failed], o.timeoutMs);
  } catch (e) {
    return { comment, labelError: e as Error };
  }
  return { comment };
}
