import { CANNOT_READ } from "../credentials/redact.js";
import type { RunSummary } from "../engine/state.js";
import { stepIs } from "../next-step.js";
import { redactTokens, safeBlock } from "../review/stories.js";
import { NOTE_LIMITS, type Campaign, type CampaignRepo } from "./model.js";

/**
 * What one repository of a campaign learned (#1765): a short, cleaned note from the report of its story's run, and the section the
 * stories filed later carry. Pure: it reads no file. The run record is passed in.
 */

export const LEARNED_HEADING = "### What earlier repositories learned";

/** What reading a note gave: its text, or why there is none. `unreadable` is the only reason that is worth a diagnostic. */
export type NoteResult = { text: string } | { none: "no-report" | "unreadable" | "empty" };

/**
 * `file:///x` is a path too: its scheme goes first, so the rule below sees `/x`. A URL with a scheme (`https://…`) is not a path.
 */
const FILE_URL_RE = /file:\/\/(?=\/)/gi;
/**
 * An absolute path: from `/`, `~/`, `C:\`, `C:/` or `\\` to the end of the line (or a quote or bracket). A `/` after a colon counts
 * (`path:/x`), but not the `//` of a scheme, and a `/` that a word, `.`, `~`, `-` or another slash comes before does not count.
 */
const ABS_PATH_RE = /(?<![\w.~\/\\-])(?:~\/|[A-Za-z]:[\\/]|\\\\|\/(?=[^\s"'`<>\/]))[^\n"'`<>]*/g;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const length = (s: string): number => Array.from(s).length;
const cut = (s: string, max: number): string => Array.from(s).slice(0, max).join("");

/** The text with every absolute path (and the rest of its line) replaced by `[path]`. */
export function withoutPaths(text: string): string {
  return text.replace(FILE_URL_RE, "").replace(ABS_PATH_RE, "[path]");
}

/**
 * Cleans the output of a run for a note: stored secrets and token shapes, then paths, then what an issue body must not carry (a marker,
 * a heading, a mention, a "Depends on" line), then at most 1,500 code points.
 */
export function cleanNote(raw: string): NoteResult {
  const redacted = redactTokens(raw).replace(/\r\n?/g, "\n");
  if (redacted.includes(CANNOT_READ)) return { none: "unreadable" };
  const plain = withoutPaths(redacted);
  // the explicit length stops the default cut of safeBlock, which could split a surrogate pair
  const safe = safeBlock(plain, plain.length).replace(CONTROL_RE, " ");
  const text = cut(safe, NOTE_LIMITS.note).trim();
  return text === "" ? { none: "empty" } : { text };
}

type RunLike = Pick<RunSummary, "vars" | "history">;

/**
 * The note of a finished run: needs an `ok` `report` step, then takes the output of the last `ok` `implement` step (what the report posts
 * as "What was done"). A run of another repository or issue gives none.
 */
export function reportNoteOf(run: RunLike, r: Pick<CampaignRepo, "name" | "issue">): NoteResult {
  const none = { none: "no-report" } as const;
  const repo = run.vars?.github_repo;
  const issue = run.vars?.issue;
  if (typeof repo !== "string" || repo.toLowerCase() !== r.name.toLowerCase() || issue !== String(r.issue)) return none;
  const history = Array.isArray(run.history) ? run.history : [];
  if (!history.some((h) => h.ok && stepIs(h.id, ["report"]))) return none;
  const done = history.filter((h) => h.ok && stepIs(h.id, ["implement"]) && typeof h.output === "string");
  const out = done.at(-1)?.output;
  return typeof out === "string" ? cleanNote(out) : none;
}

export type PickedNote = { name: string; text: string };

/**
 * The newest notes of the campaign's other repositories that `mayUse` allows, newest first, at most `NOTE_LIMITS.notes`. Equal times keep
 * the stored order.
 */
export function pickNotes(c: Campaign, forRepoId: string, mayUse: (r: CampaignRepo) => boolean): PickedNote[] {
  const withNote = c.repos
    .map((r, i) => ({ r, i }))
    .filter((x) => x.r.note !== undefined && x.r.repoId !== forRepoId);
  withNote.sort((a, b) => {
    const x = a.r.note?.at ?? "";
    const y = b.r.note?.at ?? "";
    return x === y ? a.i - b.i : x < y ? 1 : -1;
  });
  const out: PickedNote[] = [];
  for (const { r } of withNote) {
    if (out.length >= NOTE_LIMITS.notes) break;
    if (r.note && mayUse(r)) out.push({ name: r.name, text: r.note.text });
  }
  return out;
}

const MIN_ROOM = 200;
const quote = (t: string): string => t.split("\n").map((l) => `> ${l}`).join("\n");

/**
 * The section for a story: the heading, then each note under its repository's name, every line quoted. The whole section is at most
 * `NOTE_LIMITS.total` code points; a note that does not fit whole is cut (ending in "…") when at least 200 characters of room are left,
 * else it is left out, and no later note is added. "" for no notes.
 */
export function learnedSection(notes: readonly PickedNote[]): string {
  if (notes.length === 0) return "";
  let out = LEARNED_HEADING;
  for (const n of notes) {
    const head = `\n\nFrom \`${n.name.replace(/[`\r\n]/g, "")}\`:\n\n`;
    const body = quote(n.text);
    const room = NOTE_LIMITS.total - length(out) - length(head);
    if (length(body) <= room) {
      out += head + body;
      continue;
    }
    if (room >= MIN_ROOM) out += head + `${cut(body, room - 1).trimEnd()}…`;
    break;
  }
  return out;
}
