import { createHash } from "node:crypto";
import type { WatcherConfig } from "../config.js";
import { isBot, withGhEnv, type GhSession } from "../github.js";
import type { ActionDef, StoryAbout } from "../help/contract.js";
import { textDigest } from "../help/grants.js";
import type { OutcomeResult } from "../help/outcome.js";
import { commentDigest, composeComment } from "../turn-actions.js";
import { ActionRefused, type Preview } from "./help-actions.js";
import type { HintWrite } from "./help-story-hint.js";
import type { StoryFacts } from "./help-story-actions.js";
import { HttpError } from "./http.js";
import type { ApiContext } from "./server.js";
import { MAX_TEXT, badText, signerOf } from "./story-retry.js";
import { answersSince, foundryComment, recommendationRefusal } from "./turn-actions.js";

/**
 * The `answer-question` action of Ask Foundry: the asker's own text goes on the story as the answer to the Foundry's open
 * question, then the needs-information label is removed. The question is found and judged as "Your turn" does it. The
 * write is that of the hint (`help-story-hint.ts`). Who may act is checked in `help-story-actions.ts`.
 */

const QUESTION_HOLDS = ["questions", "planner_questions", "owner_action"] as const;

export interface OpenQuestion {
  kind: (typeof QUESTION_HOLDS)[number];
  /** `commentDigest` of the question comment. */
  digest: string;
  body: string;
  /** Someone answered after it. */
  answered: boolean;
}

/** The watcher's hold of the story on a question; undefined when it does not wait for an answer. */
export function questionHold(ctx: ApiContext, cfg: WatcherConfig, issue: number): { kind: OpenQuestion["kind"]; runId?: string } | undefined {
  const holds = ctx.watchers.tracked().find((t) => t.watcher.id === cfg.id)?.status?.holds ?? [];
  for (const h of holds) {
    const kind = QUESTION_HOLDS.find((k) => k === h.next.kind);
    if (h.issue === issue && kind) return { kind, ...(h.next.runId ? { runId: h.next.runId } : {}) };
  }
  return undefined;
}

/** The open question, read now with the watcher's sign-in. */
export async function readQuestion(ctx: ApiContext, cfg: WatcherConfig, about: StoryAbout, session: GhSession | undefined): Promise<OpenQuestion> {
  const hold = questionHold(ctx, cfg, about.issue);
  if (!hold) throw new ActionRefused("not-applies", 409, "the story does not wait for an answer");
  try {
    const { c, list } = await withGhEnv(session, () => foundryComment(about.repo, about.issue, hold.kind, hold.runId));
    return { kind: hold.kind, digest: commentDigest(c), body: c.body, answered: answersSince(hold.kind, c, list).length > 0 };
  } catch (e) {
    if (e instanceof HttpError && e.status === 409) throw new ActionRefused("not-applies", 409, e.message);
    throw new ActionRefused("error", 502, "could not read the comments of the story");
  }
}

const badRequest = (message: string) => new ActionRefused("bad-request", 400, message);

/** The comment for the asker's answer, or the refusal of the answer. */
export function checkAnswer(text: string | undefined, name: string | undefined): string {
  const answer = text ?? "";
  if (!answer.trim()) throw badRequest("write your answer");
  if (badText(answer)) throw badRequest("the text is too long or holds a Foundry marker");
  const signer = signerOf(name);
  if (isBot({ body: signer })) throw badRequest("the account name holds a Foundry marker");
  const body = composeComment("answer", { name: signer, answers: [{ text: answer }] });
  if (body.length > MAX_TEXT) throw badRequest("the text is too long for one comment");
  return body;
}

/** Refuses an answer that cannot do an owner_action. */
export function checkRecommendation(q: OpenQuestion, comment: string): void {
  const no = recommendationRefusal(q.kind, q.body, comment);
  if (no) throw new ActionRefused("not-applies", 409, no);
}

export function answerRefusal(f: StoryFacts, needsInfo: string): string | undefined {
  if (f.pull) return "this is a pull request, not a story";
  if (f.state === "closed") return "the story is closed";
  return f.labels.some((l) => l.toLowerCase() === needsInfo.toLowerCase()) ? undefined : "the story does not have the label that says it needs more information, so there is no question to answer";
}

/** What a confirmation is bound to: the story, the question and the exact comment (so also the signer's name). */
export function answerVersion(story: string, question: string, comment: string): string {
  return createHash("sha256").update(JSON.stringify([story, question, textDigest(comment)])).digest("hex");
}

/** The preview in the server's words (`label` is the quoted label). Without a text it asks for one. */
export function answerPreviewOf(def: ActionDef, about: StoryAbout, f: StoryFacts, label: string, who: string, text: string | undefined, comment?: string): Preview {
  return {
    action: def.id,
    title: def.title,
    about: { ...about },
    now: `The story ${about.repo}#${about.issue} is ${f.state}. It waits for an answer and has the label ${label}.`,
    changes: text === undefined ? "Write your answer. Nothing changes until you press Run it." : `Your answer is posted as the comment shown on the story, and the label ${label} is removed.`,
    impact: def.effect,
    impactLevel: def.impact,
    undo: "You can delete the comment and add the label again. People who follow the story may have been notified already. Work that has started is not taken back.",
    undoable: def.undoable,
    who,
    ...(text === undefined ? { needsText: true } : { text }),
    ...(comment === undefined ? {} : { posted: { repo: about.repo, issue: about.issue, body: comment } }),
  };
}

/** The fixed words of a result. `story` names the story, `label` is the quoted label. */
export function answerWords(result: OutcomeResult, w: HintWrite, story: string, label: string): { words: string; recovery: string } {
  const there = w.post === "before" ? "Your answer was already on" : "Your answer was posted on";
  const check = "Open the story and check its comments and labels.";
  switch (result) {
    case "done":
      return { words: `${there} ${story}, and the label ${label} was removed. The server read it back.`, recovery: "The watcher starts it again when a slot is free. You can delete the comment and add the label again on the story." };
    case "partly":
      return w.post === "not-posted"
        ? { words: `The label ${label} is gone from ${story}, but your answer was not posted.`, recovery: check }
        : { words: `${there} ${story}, but the label ${label} is still there.`, recovery: "The watcher reads the answer at its next check. Open the story to check its labels." };
    case "not-done":
      return { words: `Nothing was changed on ${story}: your answer was not posted and the label ${label} is still there.`, recovery: check };
    case "missing":
      return { words: `Ask Foundry did not find ${story} any more. It cannot confirm what the action did.`, recovery: "Check the stories of the repository." };
    default:
      return { words: `Ask Foundry could not confirm what happened to ${story}.`, recovery: "Open the story and check its comments and labels before you try again." };
  }
}
