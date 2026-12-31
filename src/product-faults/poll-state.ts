// Where polling of each fault source stopped (#2038), kept per repository in `product-fault-polls.json` so a restart goes on from there.
// The cursor is the plugin's own text (the core does not read it); `started` is the time polling began for the repository. Only the
// fault poll sweep of this process writes the file. A damaged file is kept first (keepDamaged), never written over.
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { dataHome } from "../auth/store.js";
import { writeAtomic } from "../engine/policy-store.js";
import { keepDamaged } from "./store.js";

export interface PollMark {
  /** The fault source the mark belongs to: a mark of another source is not used. */
  source: string;
  /** The cursor the plugin answered last. Undefined until the first poll was recorded. */
  cursor?: string | undefined;
  /** When polling began for this repository (ISO time): the first poll reads from here. */
  started: string;
  /** When the mark was saved (ISO time). */
  at: string;
}

export interface PollState {
  marks: Map<string, PollMark>;
  /** The file is not a file of version 1 or not JSON. */
  broken: boolean;
  /** Some entries were left out because they were not valid. */
  partial: boolean;
}

/** The most repositories kept; the newest marks win. */
export const MAX_POLL_MARKS = 200;
const MAX_CURSOR = 200;
export const pollStateFile = (): string => join(dataHome(), "product-fault-polls.json");

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isTime = (v: unknown): v is string => typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v));

function asMark(v: unknown): PollMark | undefined {
  if (!isObject(v)) return undefined;
  const { source, cursor, started, at } = v;
  if (typeof source !== "string" || source === "" || source.length > 40 || !isTime(started) || !isTime(at)) return undefined;
  if (cursor !== undefined && (typeof cursor !== "string" || cursor === "" || cursor.length > MAX_CURSOR)) return undefined;
  return { source, ...(cursor === undefined ? {} : { cursor }), started, at };
}

/**
 * The stored marks by repository. Missing file: none. Not JSON or not version 1: none, and `broken`. A bad entry is left out
 * (`partial`). Other read errors throw. A reader only reads; a writer keeps a damaged file first.
 */
export function readPollState(file: string = pollStateFile()): PollState {
  const marks = new Map<string, PollMark>();
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { marks, broken: false, partial: false };
    throw e;
  }
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return { marks, broken: true, partial: false };
  }
  if (!isObject(j) || j.version !== 1 || !isObject(j.marks)) return { marks, broken: true, partial: false };
  const entries = Object.entries(j.marks);
  for (const [repo, v] of entries) {
    const m = repo.length <= 201 ? asMark(v) : undefined;
    if (m) marks.set(repo, m);
  }
  return { marks, broken: false, partial: marks.size < entries.length };
}

/**
 * Sets the mark of `repo`: reads the file fresh, keeps a damaged file first, then writes the whole file atomically. Throws, and writes
 * nothing, when the file cannot be read or the damaged one cannot be kept.
 */
export function savePollMark(repo: string, mark: PollMark, now: Date, file: string = pollStateFile()): void {
  const state = readPollState(file);
  keepDamaged(file, state.broken, state.partial, now);
  state.marks.set(repo, mark);
  const newest = [...state.marks].sort((a, b) => (a[1].at < b[1].at ? 1 : a[1].at > b[1].at ? -1 : a[0] < b[0] ? -1 : 1)).slice(0, MAX_POLL_MARKS);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeAtomic(file, JSON.stringify({ version: 1, marks: Object.fromEntries(newest) }, null, 2) + "\n");
}
