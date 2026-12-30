#!/usr/bin/env node
// How big a story is, read from the "SIZE:" line of its plan (#1821).
// One decision for two users: the size_gate step of the story flow (`story-size.mjs gate`) and `scf size` (src/story-size.ts).
// Plan text is untrusted: only numbers are taken from it, by scanning (no regular expression runs over the plan text).
// Stdin of `gate`: the plan text. Output: one line, "<files|-> <lines|-> <yes|no>" ("-" = no number; yes = over a limit).
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const INT64_MAX = 9223372036854775807n;
const INT64_MIN = -9223372036854775808n;

const isDigit = (c) => c !== undefined && c >= "0" && c <= "9";

// The text after "SIZE:" and its spaces on the last line that starts with "SIZE:" (the size_gate step used sed and tail for this).
function lastSizeValue(text) {
  const lines = String(text).split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.startsWith("SIZE:")) continue;
    let p = 5;
    while (line[p] === " ") p++;
    return line.slice(p);
  }
  return undefined;
}

/** The digits at the start of the value, when "files" follows (spaces between are allowed). */
function filesOf(value) {
  let p = 0;
  while (isDigit(value[p])) p++;
  if (p === 0) return undefined;
  const digits = value.slice(0, p);
  while (value[p] === " ") p++;
  return value.startsWith("files", p) ? digits : undefined;
}

/** The digits before the last "lines" that has digits before it, and a "," or a space before those digits. */
function linesOf(value) {
  let at = value.length;
  for (;;) {
    at = value.lastIndexOf("lines", at - 1);
    if (at < 0) return undefined;
    let p = at;
    while (value[p - 1] === " ") p--;
    const end = p;
    while (isDigit(value[p - 1])) p--;
    if (p < end && p > 0 && (value[p - 1] === "," || value[p - 1] === " ")) return value.slice(p, end);
    if (at === 0) return undefined;
  }
}

/** `{ found, files?, lines? }`: the numbers of the last SIZE: line, as digit strings. */
export function parseSizeLine(text) {
  const value = lastSizeValue(text);
  if (value === undefined) return { found: false };
  const files = filesOf(value);
  const lines = linesOf(value);
  return { found: true, ...(files === undefined ? {} : { files }), ...(lines === undefined ? {} : { lines }) };
}

/** A whole number the way `[ a -gt b ]` reads it: blanks around, an optional sign, digits, within 64 bits. */
function asInteger(s) {
  const t = String(s).trim();
  const p = t[0] === "+" || t[0] === "-" ? 1 : 0;
  if (p >= t.length) return undefined;
  for (let i = p; i < t.length; i++) if (!isDigit(t[i])) return undefined;
  const n = BigInt(t);
  return n >= INT64_MIN && n <= INT64_MAX ? n : undefined;
}

/** Is the count above the maximum? Like `[ "$count" -gt "$max" ]` that fails on anything it cannot read: then it is "not over". */
export function isOver(count, max) {
  if (count === undefined || count === "") return false;
  const c = asInteger(count);
  const m = asInteger(max ?? "");
  return c !== undefined && m !== undefined && c > m;
}

/** Is a plan over the build limits? `size` is the result of parseSizeLine. */
export function overLimits(size, { maxFiles, maxLines }) {
  return isOver(size.files, maxFiles) || isOver(size.lines, maxLines);
}

const within = (count, max) => {
  const c = asInteger(count);
  return c !== undefined && c <= BigInt(max);
};

/**
 * The size of a story: "small", "normal", "large" or "split" (over the build limits), or "unknown" with a reason.
 * A story takes the larger size of its two numbers.
 */
export function storySize(size, l) {
  if (overLimits(size, l)) return { size: "split" };
  const { files, lines } = size;
  if (!size.found) return { size: "unknown", reason: "the plan has no SIZE: line" };
  if (files === undefined && lines === undefined) return { size: "unknown", reason: "the SIZE: line has no numbers" };
  if (files === undefined) return { size: "unknown", reason: "the SIZE: line has no file count" };
  if (lines === undefined) return { size: "unknown", reason: "the SIZE: line has no line count" };
  if (asInteger(files) === undefined || asInteger(lines) === undefined) return { size: "unknown", reason: "a number on the SIZE: line is too large to read" };
  if (within(files, l.smallFiles) && within(lines, l.smallLines)) return { size: "small" };
  if (within(files, l.normalFiles) && within(lines, l.normalLines)) return { size: "normal" };
  return { size: "large" };
}

const MECHANICAL = /^MECHANICAL: *[Yy][Ee][Ss]([^A-Za-z]|$)/;
const COMMENT_MECHANICAL = "**Size:** over the size limit, but mechanical";

/** Does the plan say `MECHANICAL: yes` (or show the line the plan comment has in its place)? */
export function isMechanical(text) {
  return String(text)
    .split("\n")
    .some((line) => MECHANICAL.test(line) || line.startsWith(COMMENT_MECHANICAL));
}

function main(argv) {
  const [cmd, maxFiles, maxLines, ...rest] = argv;
  if (cmd !== "gate" || maxFiles === undefined || maxLines === undefined || rest.length > 0) {
    process.stderr.write("usage: story-size.mjs gate <max_files> <max_code_lines>  (plan text on stdin)\n");
    process.exitCode = 1;
    return;
  }
  const chunks = [];
  process.stdin.on("data", (c) => chunks.push(c));
  process.stdin.on("error", (e) => {
    process.stderr.write(`story-size: ${String(e instanceof Error ? e.message : e).replace(/\s+/g, " ").slice(0, 200)}\n`);
    process.exitCode = 1;
  });
  process.stdin.on("end", () => {
    const size = parseSizeLine(Buffer.concat(chunks).toString("utf8"));
    const over = overLimits(size, { maxFiles, maxLines });
    process.stdout.write(`${size.files ?? "-"} ${size.lines ?? "-"} ${over ? "yes" : "no"}\n`);
  });
}

let isMain = false;
try {
  isMain = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  isMain = false;
}
if (isMain) main(process.argv.slice(2));
