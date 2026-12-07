import { join } from "node:path";
import { z } from "zod";
import { dataHome, readJsonFile, withAuthLock, writeJsonFile } from "../auth/store.js";

/**
 * "Act alone, then say so" of Ask Foundry (epic #955, `help.act_alone`): the parts that need no server. Which words of a
 * person ask for a change, and how often one run or change may be acted on without a press. The model's answer and
 * everything it read are untrusted, so neither is looked at here.
 */

/** The most actions one question may carry out without a press. */
export const ALONE_PER_QUESTION = 1;
/** The most changes without a press one run, or one story with all its runs, gets within `ALONE_KEEP_DAYS`. */
export const ALONE_PER_TARGET = 2;
export const ALONE_KEEP_DAYS = 30;
const KEYS_MAX = 5000;

export type AloneAction = "resume-run" | "restart-story" | "watch-run";

const VERBS: Record<AloneAction, string> = {
  "resume-run": "resume|restart|retry|re-?run|continue|unstick|fix",
  "restart-story": "restart|retry|re-?run|resume|unstick|fix",
  "watch-run": "watch|follow|keep an eye on",
};
/** Polite words before the verb of a request. */
const BEFORE = "(?:(?:please|pls|ok|okay|yes|now|just|so|also|then|can you|could you|will you|would you|go ahead|i want you to|i'd like you to)[\\s,]+)*";
/** What may follow the verb: an object or nothing. "retry failed" and "resume button" are not requests. */
const AFTER = "(?=$|\\s+(?:it|this|that|these|those|them|the|my|run|story|change|issue|#\\d|[\\w.-]+/[\\w.-]+#\\d|please|now|again|from|for me)\\b|\\s+#\\d)";
/** A sentence that says not to, or only asks about it, is no request. */
const NOT_A_REQUEST = /\b(?:not|never|no|without|dont|cannot)\b|n't\b|^(?:how|should|why|what|when|where|which|is|are|did|does|do i|can i|could i|may i|if)\b/;

/**
 * Whether the person's own question asks Ask Foundry to do this. Cautious on purpose: a request it does not recognise
 * keeps the button, which is the safe side.
 */
export function asksFor(action: AloneAction, question: string): boolean {
  // the question the server asks after a watched run failed is nobody's request
  if (question.startsWith("Watch it:")) return false;
  const request = new RegExp(`^${BEFORE}(?:${VERBS[action]})${AFTER}`);
  return question
    .toLowerCase()
    .replace(/’/g, "'")
    .split(/[.!?;:\n]+(?=\s|$)|\n/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith(">") && !NOT_A_REQUEST.test(s))
    .some((s) => s.split(/,\s*|\s+and\s+|\s+then\s+/).some((clause) => request.test(clause.trim())));
}

// ---- the cap per run and per story -----------------------------------------------------------------

const FileSchema = z.object({ version: z.literal(1), acted: z.array(z.object({ key: z.string().max(300), at: z.iso.datetime() }).strict()) }).strict();
export const alonePath = (): string => join(dataHome(), "help-alone.json");

/**
 * Counts one action without a press against every key (a run, a story), or none of them when one is at its limit.
 * Checked and written under one lock and kept in a file, so a restart does not give new tries. Throws when it cannot be
 * read or written: do nothing then.
 */
export function reserveAlone(keys: readonly string[], now: Date = new Date()): boolean {
  return withAuthLock(() => {
    const from = new Date(now.getTime() - ALONE_KEEP_DAYS * 86_400_000).toISOString();
    const acted = readJsonFile(alonePath(), FileSchema, { version: 1 as const, acted: [] }).acted.filter((a) => a.at >= from);
    if (!keys.length || keys.some((k) => acted.filter((a) => a.key === k).length >= ALONE_PER_TARGET)) return false;
    const next = [...acted, ...keys.map((key) => ({ key, at: now.toISOString() }))];
    // a full list refuses: dropping old entries would give a run new tries
    if (next.length > KEYS_MAX) return false;
    writeJsonFile(alonePath(), { version: 1, acted: next });
    return true;
  });
}
