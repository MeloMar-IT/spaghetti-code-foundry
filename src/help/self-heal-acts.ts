import { join } from "node:path";
import { z } from "zod";
import { dataHome, readJsonFile, withAuthLock, writeJsonFile } from "../auth/store.js";
import type { RunSummary } from "../engine/state.js";
import { ENTRIES_MAX, HEAL_KEEP_DAYS, type HealQuestion } from "./self-heal.js";

/**
 * What self-healing did by itself (#1603): the intent, saved before the change, then what came of it and the repair line
 * that is still owed. A file of its own, so the format of `help-self-heal.json` stays and an older build still reads it.
 * The status comment reads this module, so it imports nothing of Ask Foundry.
 */

const EntrySchema = z
  .object({
    /** The key of the failure in `help-self-heal.json`. */
    key: z.string().max(400),
    run: z.string().max(200),
    /** "owner/name#12" of a story run. */
    story: z.string().max(300).optional(),
    /** The proposed action. */
    name: z.string().max(40),
    at: z.iso.datetime(),
    cause: z.string().max(600),
    confirmed: z.boolean(),
    /** "started" until the outcome is known. */
    result: z.string().max(40),
    /** What was done, in the server's words. */
    note: z.string().max(600),
    repair: z.object({ what: z.string().max(200), where: z.string().max(300), subject: z.string().max(400) }).strict(),
    /** The repair line was written. */
    logged: z.boolean(),
  })
  .strict();
export type ActEntry = z.infer<typeof EntrySchema>;

const FileSchema = z.object({ version: z.literal(1), acts: z.array(EntrySchema) }).strict();
type ActFile = z.infer<typeof FileSchema>;

export const actsPath = (): string => join(dataHome(), "help-self-heal-actions.json");

/** A missing file is empty; one that cannot be read or has the wrong form is a `StoreError`. */
export const readActStore = (): ActEntry[] => readJsonFile<ActFile>(actsPath(), FileSchema, { version: 1, acts: [] }).acts;

/** The entries for showing only: none when the file cannot be read. */
export function readActs(): ActEntry[] {
  try {
    return readActStore();
  } catch {
    return [];
  }
}

function mutate(fn: (acts: ActEntry[]) => ActEntry[] | undefined): void {
  withAuthLock(() => {
    const next = fn(readActStore());
    if (next) writeJsonFile(actsPath(), { version: 1, acts: next });
  });
}

export const UNCONFIRMED_NOTE = "It could not confirm what happened. Check the run and its story before you act yourself.";

/** Saves the intent. False when it cannot be saved: then nothing may be done. */
export function intendAct(entry: ActEntry, now: Date): boolean {
  try {
    let saved = false;
    mutate((acts) => {
      const from = new Date(now.getTime() - HEAL_KEEP_DAYS * 86_400_000).toISOString();
      const kept = acts.filter((a) => !a.logged || a.at >= from);
      if (kept.length >= ENTRIES_MAX || kept.some((a) => a.key === entry.key)) return undefined;
      saved = true;
      return [...kept, entry];
    });
    return saved;
  } catch {
    return false;
  }
}

/** The outcome of a saved intent. Throws when it cannot be written. */
export function finishAct(key: string, outcome: Pick<ActEntry, "result" | "note">): void {
  mutate((acts) => acts.map((a) => (a.key === key ? { ...a, ...outcome } : a)));
}

/** Takes an intent back: the action was refused before any write. */
export function dropAct(key: string): void {
  mutate((acts) => acts.filter((a) => a.key !== key));
}

/** Intents a stopped server left open: what happened is not known, and the action is never repeated. */
export function recoverActs(): void {
  if (!readActStore().some((a) => a.result === "started")) return;
  // a resume from a step keeps its own note: it names the step
  mutate((acts) =>
    acts.map((a) => {
      if (a.result !== "started") return a;
      const note = a.name === "resume-from-step" && a.note ? `${a.note} ${UNCONFIRMED_NOTE}` : `It started an action by itself. ${UNCONFIRMED_NOTE}`;
      return { ...a, result: "unconfirmed", note: note.slice(0, 600) };
    }),
  );
}

export const owedRepairs = (): ActEntry[] => readActStore().filter((a) => a.result !== "started" && !a.logged);

export function markLogged(key: string): void {
  mutate((acts) => acts.map((a) => (a.key === key ? { ...a, logged: true } : a)));
}

const storyOf = (run: Pick<RunSummary, "vars">): string | undefined => {
  const { github_repo: repo, issue } = run.vars ?? {};
  return repo && issue ? `${repo}#${issue}`.toLowerCase() : undefined;
};

/**
 * The note about a run (or its story) in the status comment: the newest action, shown until a run of the story ends
 * after it. `block` holds the model's cause and is only shown as literal text.
 */
export function actedFor(acts: readonly ActEntry[], run: Pick<RunSummary, "runId" | "vars" | "finishedAt">): HealQuestion | undefined {
  const story = storyOf(run);
  const act = acts.filter((a) => a.result !== "started" && (a.run === run.runId || (!!story && a.story === story))).at(-1);
  // shown until a run of the story ends after the action: a later failure (another step, say) has its own question
  if (!act || (run.finishedAt ?? "") > act.at) return undefined;
  return {
    lead: `The Foundry looked into the failure by itself. ${act.note}`,
    block: act.cause ? `Cause${act.confirmed ? "" : " (not confirmed)"}: ${act.cause}` : "",
  };
}
