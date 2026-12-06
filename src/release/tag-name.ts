/**
 * The names of release tags (#1118): the rules of the `release_tag` pattern and the pick of the next free name.
 * A leaf module: it imports nothing, because `auth/repo-settings.ts` imports it.
 */
export const DEFAULT_RELEASE_TAG = "release-{date}";
export const MAX_RELEASE_TAG_PATTERN = 60;
/** Same as TAG_NAME in src/repos/local-branch.ts (a test keeps them equal). */
export const RELEASE_TAG_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** A usable tag name: RELEASE_TAG_NAME, no "..", not ending in "." or ".lock". */
export function validReleaseTagName(name: string): boolean {
  return RELEASE_TAG_NAME.test(name) && !name.includes("..") && !name.endsWith(".") && !name.endsWith(".lock");
}

/** True for a name the glob v*.*.* matches: it may start a package publishing. */
export function looksLikeVersionTag(name: string): boolean {
  return /^v[^.]*\..*\./.test(name);
}

/** The candidate for number n (1 = first). With {n} it is the number; else the second and later ones get "-n". */
export function tagCandidate(pattern: string, day: string, n: number): string {
  const name = pattern.replaceAll("{date}", day);
  if (pattern.includes("{n}")) return name.replaceAll("{n}", String(n));
  return n === 1 ? name : `${name}-${n}`;
}

/** Why the pattern cannot be used (the rest of a sentence that starts with "release_tag "), or undefined when it is fine. */
export function releaseTagProblem(pattern: unknown): string | undefined {
  if (typeof pattern !== "string") return "must be text";
  if (!pattern || pattern.length > MAX_RELEASE_TAG_PATTERN || CONTROL.test(pattern)) {
    return `must be 1 to ${MAX_RELEASE_TAG_PATTERN} characters, without control characters`;
  }
  const used: string[] = pattern.match(/\{[^{}]*\}/g) ?? [];
  if (used.some((p) => p !== "{date}" && p !== "{n}")) return "may only use {date} and {n}";
  if (new Set(used).size !== used.length) return "may use {date} and {n} only once each";
  const samples = [1, 2, 9999].map((n) => tagCandidate(pattern, "2026-12-02", n));
  if (!samples.every(validReleaseTagName)) {
    return "must make a valid tag name: letters, digits, '.', '_' and '-', starting with a letter or digit, no '..', not ending in '.' or '.lock'";
  }
  // git tag refuses this reserved name
  if (samples.includes("HEAD")) return "must not make the name HEAD, which git does not allow for a tag";
  if (samples.some(looksLikeVersionTag)) return "must not make a name like v1.2.3: that may start your own package publishing";
  return undefined;
}

/** The first candidate that is not in `existing`. Throws on a bad day or pattern. */
export function nextTagName(o: { pattern?: string; day: string; existing: Iterable<string> }): string {
  const pattern = o.pattern ?? DEFAULT_RELEASE_TAG;
  if (!DAY.test(o.day)) throw new Error(`the day must be YYYY-MM-DD, not ${JSON.stringify(o.day)}`);
  const problem = releaseTagProblem(pattern);
  if (problem) throw new Error(`release_tag ${problem}`);
  // A git ref cannot be both "a" and "a/…": a tag "stable/old" blocks "stable", and "stable" blocks nothing below it.
  const blocked = new Set<string>();
  for (const t of o.existing) {
    blocked.add(t);
    for (let i = t.indexOf("/"); i > 0; i = t.indexOf("/", i + 1)) blocked.add(t.slice(0, i));
  }
  // Every n gives another name, so the loop ends after at most blocked.size + 1 tries.
  let n = 1;
  while (blocked.has(tagCandidate(pattern, o.day, n))) n++;
  return tagCandidate(pattern, o.day, n);
}

const escapeRegExp = (t: string): string => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Matches the tag names the (valid) pattern can make, also the "-2", "-3", … ones. */
export function releaseTagMatcher(pattern: string): RegExp {
  const body = escapeRegExp(pattern)
    .replace("\\{date\\}", "\\d{4}-\\d{2}-\\d{2}")
    .replace("\\{n\\}", "[1-9]\\d*");
  return new RegExp(`^${body}${pattern.includes("{n}") ? "" : "(?:-[1-9]\\d*)?"}$`);
}

/** The fixed text every name of the pattern starts with (may be empty). */
export function releaseTagPrefix(pattern: string): string {
  const i = pattern.indexOf("{");
  return i < 0 ? pattern : pattern.slice(0, i);
}

/** Today ("YYYY-MM-DD") in the time zone (undefined: this machine's). Throws RangeError on an unknown zone. */
export function dayIn(timeZone: string | undefined, now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}
