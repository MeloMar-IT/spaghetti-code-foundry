import { createHash } from "node:crypto";
import { PERSON_REF_SOURCE, crossDependencies, dependencies, dependencyRange, foundryDependsOn, mergeDependsOn, removeFromDependsOn, type DepIssue } from "../queue/deps.js";
import { BOT_MARKER } from "../github.js";
import { fenceFor } from "./publish.js";

/** Finding the issues that depend on a split issue, rewriting their "Depends on" text, and the comments about it. Pure: no I/O. */

export interface Rewrite {
  body: string;
  before: string;
  after: string;
}

const refs = (parts: readonly (number | string)[]) => parts.map((p) => (typeof p === "number" ? `#${p}` : p)).join(", ");

/** Replaces every "#<original>" in the "Depends on" text with the parts. Undefined when there is nothing to replace. */
export function rewriteDependsOn(body: string, original: number, parts: readonly (number | string)[]): Rewrite | undefined {
  const range = dependencyRange(body);
  if (!range || !parts.length) return undefined;
  const before = body.slice(range.start, range.end);
  // Match against the whole body, so a reference that runs past the end of a capped range ("#12" + "3") is not cut short.
  let after = "";
  let at = range.start;
  for (const m of body.matchAll(new RegExp(PERSON_REF_SOURCE, "g"))) {
    const from = m.index!;
    if (from < range.start || from + m[0].length > range.end || Number(m[1]) !== original) continue;
    after += body.slice(at, from) + refs(parts);
    at = from + m[0].length;
  }
  after += body.slice(at, range.end);
  if (after === before) return undefined;
  return { body: body.slice(0, range.start) + after + body.slice(range.end), before, after };
}

/**
 * The body of an issue that depended on a split original, moved onto the parts: the original leaves the Foundry's part and the
 * "Depends on" text; the parts stand where it stood, as "#a, #b (parts of #N)". Undefined when the body does not depend on the original.
 * `left`: it still names the original (by its title, or because the text is too long to take the note). `all` must hold the original. Pure.
 */
export function moveDependantToParts(body: string, self: number, original: number, parts: readonly number[], all: readonly DepIssue[]): { body: string; left: boolean } | undefined {
  if (!parts.length) return undefined;
  const before = dependencies(body, self, [...all]);
  if (!before.includes(original)) return undefined;
  // Nothing the text named before may drop out of the (1000-character) range: local numbers and other repositories alike.
  const want = [...new Set([...before.filter((n) => n !== original), ...parts])].filter((n) => n !== self);
  const crossBefore = crossKeys(body);
  const holds = (text: string) => {
    const have = dependencies(text, self, [...all]);
    const crossHave = crossKeys(text);
    return want.every((n) => have.includes(n)) && crossBefore.every((k) => crossHave.includes(k));
  };
  const base = foundryDependsOn(body).includes(original) ? removeFromDependsOn(body, [original]) : body;
  const rewrites = [`${refs(parts)} (parts of #${original})`, refs(parts)];
  let result: string | undefined;
  for (const piece of rewrites) {
    const r = rewriteDependsOn(base, original, [piece])?.body;
    if (r !== undefined && holds(r)) {
      result = r;
      break;
    }
  }
  if (result === undefined) {
    // Not written as a number (named by its title, only in the Foundry's own part), or no room for the note: the original's
    // number leaves the text, and the parts go to the Foundry's part (which is read in full, not within the range).
    result = mergeDependsOn(dropRef(base, original), parts, `the parts of #${original}`);
  }
  if (!holds(result)) throw new Error(`the parts of #${original} would push a dependency of #${self} out of its "Depends on" text`);
  return { body: result, left: dependencies(result, self, [...all]).includes(original) };
}

/**
 * Where a dependant stands after the parts were made. "done": it no longer names the original. "left": it names the original
 * only by its title (the parts are there as numbers already), so a person must change it. "pending": the number is still there,
 * or the parts are not named yet. Pure.
 */
export function partsMoveState(body: string, self: number, original: number, parts: readonly number[], all: readonly DepIssue[]): "done" | "left" | "pending" {
  if (!dependencies(body, self, [...all]).includes(original)) return "done";
  const numeric = dependencies(body, self, []);
  if (numeric.includes(original)) return "pending";
  return parts.every((p) => numeric.includes(p)) ? "left" : "pending";
}

/** The other-repository references ("owner/name#12") of a body's "Depends on" text, as keys. */
const crossKeys = (body: string): string[] => crossDependencies(body).map((c) => `${c.repo.toLowerCase()}#${c.issue}`);

/** The body with the "#N" of `original` taken out of the "Depends on" text, with the comma after it. Other text stays. */
function dropRef(body: string, original: number): string {
  const range = dependencyRange(body);
  if (!range) return body;
  let after = "";
  let at = range.start;
  for (const m of body.matchAll(new RegExp(`${PERSON_REF_SOURCE}(?:[ \\t]*,[ \\t]*)?`, "g"))) {
    const from = m.index!;
    if (from < range.start || from >= range.end || Number(m[1]) !== original) continue;
    after += body.slice(at, from);
    at = from + m[0].length;
  }
  after += body.slice(Math.min(at, range.end), range.end);
  return body.slice(0, range.start) + after + body.slice(range.end);
}

/** SHA-256 of the "Depends on" text, or undefined without one. A change outside the text does not change it. */
export function rangeHash(body: string): string | undefined {
  const range = dependencyRange(body);
  return range ? createHash("sha256").update(body.slice(range.start, range.end)).digest("hex") : undefined;
}

export interface DependantSource {
  number: number;
  title: string;
  body?: string | null;
  state?: string;
}

export interface Dependant {
  issue: number;
  title: string;
  byHand: boolean;
  before?: string;
  after?: string;
}

/** The open issues that depend on the original, by number. `exclude` are the parts on GitHub: they are skipped. `shown` is what the rewrite writes for the original (a number as `#n`, a string as it is). */
export function findDependants(
  open: readonly DependantSource[],
  original: { number: number; title: string },
  exclude: readonly number[],
  shown: readonly (number | string)[] = exclude,
): Dependant[] {
  // The title given for the original wins over the one in the list: it is the live one.
  const all = open.filter((i) => i.number !== original.number).map(({ number, title, state }) => ({ number, title, state }));
  all.push({ number: original.number, title: original.title, state: undefined });
  const out: Dependant[] = [];
  for (const i of open) {
    if (i.number === original.number || exclude.includes(i.number)) continue;
    if (i.state && i.state.toLowerCase() !== "open") continue;
    const body = i.body ?? "";
    if (!dependencies(body, i.number, all).includes(original.number)) continue;
    const r = rewriteDependsOn(body, original.number, shown);
    out.push(r ? { issue: i.number, title: i.title, byHand: false, before: r.before, after: r.after } : { issue: i.number, title: i.title, byHand: true });
  }
  return out.sort((a, b) => a.issue - b.issue);
}

/** The last line of a comment about a replaced issue. It holds a hash, never the ids. */
export const replaceMarker = (sessionId: string, issue: number): string =>
  `${BOT_MARKER} replaced=${createHash("sha256").update(`replaced\n${sessionId}\n${issue}`).digest("hex")} -->`;

export type DependantKind = "rewritten" | "byHand" | "check";

/** The comment on an issue that depends on the split issue. The last line is the marker. */
export function dependantComment(o: { kind: DependantKind; original: number; parts: readonly number[]; by: string; before?: string; after?: string; marker: string }): string {
  const lines = [`**Spaghetti Code Foundry:** #${o.original} was split into ${refs(o.parts)} by ${o.by}.`];
  if (o.kind === "rewritten") {
    const before = o.before ?? "";
    const after = o.after ?? "";
    const fence = fenceFor(before, after);
    lines.push('The "Depends on" text of this issue now names the parts.', "", "**Before**", `${fence}text`, before, fence, "", "**After**", `${fence}text`, after, fence);
  } else if (o.kind === "byHand") {
    lines.push(`This issue names #${o.original} by its title under "Depends on", so the text was not changed. Please change it by hand to name the parts.`);
  } else {
    lines.push('The "Depends on" text of this issue was changed in the meantime, so it was not rewritten. Please check that it names the parts.');
  }
  return [...lines, "", o.marker].join("\n");
}

/** The "Depends on" text of a body (as `rewriteDependsOn` sees it), or undefined without one. */
export function dependsOnText(body: string): string | undefined {
  const range = dependencyRange(body);
  return range ? body.slice(range.start, range.end) : undefined;
}

/** The line of the comment on the original that announces the close. It is the second line of the generated comment. */
export const CLOSES_LINE = "This issue will be closed as not planned.";

/** Does this comment on the original announce the close? Only the generated line in its place counts, not a criterion that repeats it. */
export const announcesClose = (body: string): boolean => body.split("\n")[1] === CLOSES_LINE;

/** A comment on GitHub holds at most 65,536 characters; the list of criteria stays well below that. */
const COMMENT_MAX = 60_000;
const oneLine = (t: string) => t.replace(/\s+/g, (run) => (/[\r\n]/.test(run) ? " " : run)).trim();

/**
 * The comment on the split issue itself. The last line is the marker. `labels` are the trigger labels that were taken off. `leftBehind` are
 * the acceptance criteria that stay on the original; when the comment would be longer than `max`, one fixed sentence replaces the list.
 */
export function originalComment(o: {
  ending: "closes" | "staysOpen" | "closedAlready";
  parts: readonly number[];
  by: string;
  marker: string;
  cut?: boolean;
  labels?: readonly string[];
  leftBehind?: readonly string[];
  max?: number;
}): string {
  const lines = [`**Spaghetti Code Foundry:** This issue was split into ${refs(o.parts)} by ${o.by}. The work continues there.`];
  if (o.ending === "closes") lines.push(CLOSES_LINE);
  else if (o.ending === "staysOpen") lines.push("This issue stays open. Please check it, and close it by hand when nothing is left to do here.");
  else lines.push("This issue was closed already, so it was left as it is.");
  if (o.labels?.length) lines.push(`The ${o.labels.length === 1 ? "label" : "labels"} ${o.labels.map((l) => `\`${l}\``).join(", ")} ${o.labels.length === 1 ? "was" : "were"} taken off this issue, so that it is not built as well.`);
  if (o.cut) lines.push("Only 1,000 open issues were read, so an issue that depends on this one may have been missed. Please check.");
  const list = (o.leftBehind ?? []).map(oneLine).filter(Boolean);
  const tail = ["", o.marker];
  if (list.length) {
    const full = [...lines, "", "These acceptance criteria were left on this issue and are not in any of the new issues:", ...list.map((c) => `- ${c}`), ...tail].join("\n");
    if (full.length <= (o.max ?? COMMENT_MAX)) return full;
    lines.push("", "Some acceptance criteria were left on this issue and are not in any of the new issues. Please check them.");
  }
  return [...lines, ...tail].join("\n");
}
