import type { WatcherConfig } from "../config.js";
import { isBot, withGhEnv, type GhSession } from "../github.js";
import type { ActionDef, StoryAbout } from "../help/contract.js";
import type { OutcomeResult } from "../help/outcome.js";
import { CLOSED_MESSAGE, gateRun } from "../run-gate.js";
import type { LocalStoryFacts } from "../stories/local-store.js";
import { isLocalRepoName, storeFor } from "../stories/store.js";
import { composeComment } from "../turn-actions.js";
import { ActionRefused, type ActionDeps, type Preview } from "./help-actions.js";
import type { StoryFacts } from "./help-story-actions.js";
import type { ApiContext } from "./server.js";
import { MAX_TEXT, RetryPostError, badText, claimRetry, hintOnStory, retryWrites, signerOf } from "./story-retry.js";

/**
 * The `retry-hint` action of Ask Foundry: the asker's own text goes on the story as a comment, then the failed label is
 * removed. Whether the same hint is there already is read from the story's comments before every post, never from the
 * server's memory. The checks of who may act are those of every story action (`help-story-actions.ts`).
 */

/** Every call to GitHub from here gives up after this long. */
const GH_TIMEOUT_MS = 15_000;

const badRequest = (message: string) => new ActionRefused("bad-request", 400, message);

/** The comment for the asker's hint, or the refusal of the hint. */
export function checkHint(text: string | undefined, name: string | undefined): string {
  const hint = text ?? "";
  if (!hint.trim()) throw badRequest("write the hint");
  if (badText(hint)) throw badRequest("the text is too long or holds a Foundry marker");
  const signer = signerOf(name);
  if (isBot({ body: signer })) throw badRequest("the account name holds a Foundry marker");
  const body = composeComment("retry_hint", { name: signer, text: hint });
  if (body.length > MAX_TEXT) throw badRequest("the text is too long for one comment");
  return body;
}

const has = (f: StoryFacts, label: string): boolean => f.labels.some((l) => l.toLowerCase() === label.toLowerCase());

export function hintRefusal(f: StoryFacts, failed: string): string | undefined {
  if (f.pull) return "this is a pull request, not a story";
  if (f.state === "closed") return "the story is closed";
  return has(f, failed) ? undefined : "the story does not have the failed label, so there is no failed try to retry";
}

/** The preview in the server's words (`label` is the quoted failed label). Without a text it asks for one. */
export function hintPreviewOf(def: ActionDef, about: StoryAbout, f: StoryFacts, label: string, who: string, text: string | undefined): Preview {
  return {
    action: def.id,
    title: def.title,
    about: { ...about },
    now: `The story ${about.repo}#${about.issue} is ${f.state}. It has the label ${label}.`,
    changes: text === undefined ? "Write the hint for the next try. Nothing changes until you confirm." : `Your hint is posted as a comment on the story, unless it is there already, and the label ${label} is removed.`,
    impact: def.effect,
    impactLevel: def.impact,
    undo: "You can delete the comment and add the label again. Work that has started is not taken back.",
    undoable: def.undoable,
    who,
    ...(text === undefined ? { needsText: true } : { text }),
  };
}

/** Marks the story as being retried by this server (both entry points share the mark). */
export function claimStory(ctx: ApiContext, about: StoryAbout): (() => void) | undefined {
  return claimRetry(ctx, about.repo, about.issue);
}

/** The check of Your turn before a retry: a closed issue is not retried (see run-gate.ts). */
export async function checkGate(ctx: ApiContext, cfg: WatcherConfig, about: StoryAbout, session: GhSession | undefined, deps: ActionDeps): Promise<void> {
  const { repo, issue } = about;
  if (isLocalRepoName(repo)) {
    let state;
    try {
      state = await storeFor(repo).state(issue, { timeoutMs: GH_TIMEOUT_MS });
    } catch {
      throw new ActionRefused("error", 502, "could not read the story");
    }
    if (state === "closed") throw new ActionRefused("gate", 409, CLOSED_MESSAGE);
  }
  const runId = ctx.watchers.tracked().find((t) => t.watcher.id === cfg.id)?.issues?.find((i) => i.issue === issue)?.runId;
  const found = runId ? ctx.scheduler.get(runId) : undefined;
  const run = { flow: "", source: undefined, owner: undefined, ...found, vars: { ...found?.vars, github_repo: repo, issue: String(issue) } };
  const gate = await withGhEnv(session, () => (deps.gate ?? gateRun)(run, ctx.config(), { timeoutMs: GH_TIMEOUT_MS }));
  if (!gate.ok) throw new ActionRefused("gate", 409, gate.message);
}

export interface HintWrite {
  /** "unknown": the post failed and the story could not tell whether it landed. */
  post: "posted" | "before" | "not-posted" | "unknown";
  read: { ok: boolean; facts?: StoryFacts };
}

/** Posts the hint (unless it is there) and removes the label, with the watcher's sign-in, then reads the story back. */
export async function writeHint(o: {
  session: GhSession | undefined;
  about: StoryAbout;
  failed: string;
  body: string;
  /** The check under the lock of a local story; it throws an `ActionRefused`. */
  check: (story: LocalStoryFacts) => void;
  read: () => Promise<StoryFacts | undefined>;
  diag?: (m: string) => void;
  /** The action named in the diagnostic lines. */
  action?: "retry-hint" | "answer-question";
  /** Asked right before each write; it throws an `ActionRefused` to write nothing more. */
  before?: () => void;
}): Promise<HintWrite> {
  const { repo, issue } = o.about;
  const unclean = `help: action ${o.action ?? "retry-hint"} did not end cleanly`;
  return withGhEnv(o.session, async () => {
    let there: boolean;
    try {
      there = await hintOnStory(repo, issue, o.body);
    } catch {
      throw new ActionRefused("error", 502, "could not read the comments of the story");
    }
    let saved = false;
    /** A refusal of the check under the lock before the comment was saved: nothing was changed. */
    let locked: ActionRefused | undefined;
    const guard = (story: LocalStoryFacts) => {
      try {
        o.check(story);
      } catch (e) {
        // after the comment, a refusal only keeps the label
        if (!saved && !there && e instanceof ActionRefused) locked = e;
        throw e;
      }
    };
    let post: HintWrite["post"];
    try {
      const done = await retryWrites({ repo, issue, failed: o.failed, body: o.body, posted: there, onPosted: () => void (saved = true), guard, before: o.before, timeoutMs: GH_TIMEOUT_MS });
      post = done.comment === "before" ? "before" : "posted";
      if (done.uncommitted || done.labelError) o.diag?.(unclean);
    } catch (e) {
      if (!(e instanceof RetryPostError)) throw e;
      if (locked) throw locked;
      o.diag?.(unclean);
      // a post can fail after the comment was saved: the story says what happened
      try {
        post = (await hintOnStory(repo, issue, o.body)) ? "posted" : "not-posted";
      } catch {
        post = "unknown";
      }
    }
    try {
      return { post, read: { ok: true, facts: await o.read() } };
    } catch {
      return { post, read: { ok: false } };
    }
  });
}

export function decideHint(w: HintWrite, failed: string): OutcomeResult {
  if (!w.read.ok || w.post === "unknown") return "unconfirmed";
  if (!w.read.facts) return "missing";
  const posted = w.post === "posted" || w.post === "before";
  const removed = !has(w.read.facts, failed);
  return posted && removed ? "done" : posted || removed ? "partly" : "not-done";
}

/** The fixed words of a result. `story` names the story, `label` is the quoted failed label. */
export function hintWords(result: OutcomeResult, w: HintWrite, story: string, label: string): { words: string; recovery: string } {
  const there = w.post === "before" ? "Your hint was already on" : "Your hint was posted on";
  const check = "Open the story and check its comments and labels.";
  switch (result) {
    case "done":
      return { words: `${there} ${story}, and the label ${label} was removed. The server read it back.`, recovery: "The watcher starts it again when a slot is free. You can delete the comment and add the label again on the story." };
    case "partly":
      return w.post === "not-posted"
        ? { words: `The label ${label} is gone from ${story}, but your hint was not posted.`, recovery: check }
        : { words: `${there} ${story}, but the label ${label} is still there.`, recovery: "Ask for the change again with the same hint to remove the label: the same hint is not posted twice." };
    case "not-done":
      return { words: `Nothing was changed on ${story}: your hint was not posted and the label ${label} is still there.`, recovery: check };
    case "missing":
      return { words: `Ask Foundry did not find ${story} any more. It cannot confirm what the action did.`, recovery: "Check the stories of the repository." };
    default:
      return { words: `Ask Foundry could not confirm what happened to ${story}.`, recovery: "Open the story and check its comments and labels before you try again." };
  }
}
