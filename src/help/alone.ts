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

/** Stands where quoted text was. No pattern below matches it, so a sentence with a quote in it is no request. */
const QUOTE = "\u0000";
const QUOTED = [/```[\s\S]*?(?:```|$)/g, /`[^`]*`?/g, /"[^"]*"?/g, /“[^”]*”?/g, /«[^»]*»?/g];
/** Text in single marks. The closing mark is optional here, so that a mark left open is read only once; nothing is taken out then. */
const SINGLE_QUOTED = /(?<!\w)['‘][^'’]*(['’](?!\w))?/g;

/** The question in the person's own words: lower case, without quoted lines and quoted spans. */
export function ownWords(question: string): string {
  const lines = question.toLowerCase().split(/\r?\n/).filter((l) => !/^\s*>/.test(l)).join("\n");
  const rest = QUOTED.reduce((text, quoted) => text.replace(quoted, ` ${QUOTE} `), lines);
  return rest.replace(SINGLE_QUOTED, (found, closed?: string) => (closed ? ` ${QUOTE} ` : found)).replace(/’/g, "'").trim();
}

/** A run id: the Foundry's own form, or one word with a digit and a hyphen. */
const ID = "(?=[a-z0-9_-]*\\d)[a-z0-9_]+(?:-[a-z0-9_]+)+";
const RUN = `(?:it|this|that|(?:(?:the|this|that|my) )?(?:failed )?run(?: ${ID})?|${ID})`;
const STORY_NUMBER = "(?:local:[\\w.-]+|[\\w.-]+/[\\w.-]+)?#\\d+";
const A_STORY = `(?:(?:(?:the|this|that|my) )?(?:failed )?story(?: ${STORY_NUMBER})?|${STORY_NUMBER})`;
const REQUESTS: Record<AloneAction, string> = {
  "resume-run": `(?:resume|restart|retry|re-?run|continue) ${RUN}`,
  // "resume it" means the run, never a restart: a restart is a new run and does not keep the old one's work
  "restart-story": `(?:(?:restart|retry|re-?run) (?:it|this|that|${A_STORY})|resume ${A_STORY})`,
  "watch-run": `(?:watch|follow|keep an eye on) ${RUN}`,
};
const BEFORE = "(?:(?:please|pls|ok|okay|yes|now|and|then|also) )*";
const AFTER = "(?: (?:please|now|again|for me))*";
/** A part that asks for nothing and changes nothing about the rest. */
const FILLER = /^(?:please|pls|ok|okay|yes|go ahead|thanks|thank you)$/;
const QUESTION_MAX = 200;

/**
 * Whether the person's own question asks Ask Foundry to do this. An allow-list: the whole question must be short, plain
 * orders about the run or story ("resume it", "retry the run and watch it"). A question mark, a quote, a second thought or
 * any other word means nobody asked, and the button stays.
 */
export function asksFor(action: AloneAction, question: string): boolean {
  // the question the server asks after a watched run failed is nobody's request
  if (question.startsWith("Watch it:")) return false;
  const text = ownWords(question);
  if (!text || text.length > QUESTION_MAX || text.includes("?")) return false;
  const parts = text
    .split(/[.!;]+(?=\s|$)|[,\n]|(?<![^\S\n])\s+(?:and|then)\s+/)
    .map((p) => p.trim().replace(/[ \t]+/g, " "))
    .filter(Boolean);
  const is = (part: string, request: string) => new RegExp(`^${BEFORE}${request}${AFTER}$`).test(part);
  return (
    parts.every((p) => FILLER.test(p) || Object.values(REQUESTS).some((r) => is(p, r))) && parts.some((p) => is(p, REQUESTS[action]))
  );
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
