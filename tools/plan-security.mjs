#!/usr/bin/env node
// Reads the "## Security" section of a plan and prints one summary line for the plan comment (#1715).
// Input (stdin): the plan text, with its canonical SKILL_REQUEST line (the line is only read, never printed).
// Output: one line, "**Security:** …". Exit 0 with one line; exit 1 with a short message on stderr when the plan cannot be read.
// Plan text is untrusted: only fixed category labels and fixed text are printed, never words of the plan.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const SECURITY_CATEGORIES = ["untrusted input", "sign-in and permissions", "personal or secret data", "new dependencies"];
const OTHER = "other risks";

// Matched after trimEnd(), so no whitespace run is left for the pattern to backtrack over.
const HEADING = /^ {0,3}#{2,3}[ \t]+security:?$/i;
const ANY_HEADING = /^ {0,3}#{1,6}[ \t]/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const ITEM = /^ {0,3}[-*+][ \t]+(.*)$/;

/** The lines of the text that are outside fenced code (same fence rule as src/engine/plan-points.ts). */
function linesOutsideFences(text) {
  const out = [];
  let fence;
  for (const line of String(text).split(/\r?\n/)) {
    if (fence) {
      const close = FENCE_OPEN.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length && line.trim() === close[1]) fence = undefined;
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open) {
      fence = { char: open[1][0], length: open[1].length };
      continue;
    }
    out.push(line);
  }
  return out;
}

/** The label of a list item: by keywords in the name before the first ":" or "—". */
function categoryOf(item) {
  const colon = item.indexOf(":");
  const dash = item.indexOf("\u2014");
  const ends = [colon, dash].filter((i) => i >= 0);
  const cut = ends.length ? Math.min(...ends) : item.length;
  const name = item.slice(0, cut).toLowerCase().replaceAll("*", "").replaceAll("`", "");
  if (name.includes("input")) return SECURITY_CATEGORIES[0];
  if (["sign-in", "sign in", "permission", "auth"].some((k) => name.includes(k))) return SECURITY_CATEGORIES[1];
  if (["secret", "personal", "data"].some((k) => name.includes(k))) return SECURITY_CATEGORIES[2];
  if (name.includes("dependenc")) return SECURITY_CATEGORIES[3];
  return OTHER;
}

/** Whether a content line says "none": the word first, after the list marker, bold and backticks. */
function saysNone(line) {
  const text = line.replace(/^ {0,3}[-*+][ \t]+/, "").replaceAll("*", "").replaceAll("`", "").trim().toLowerCase();
  if (!text.startsWith("none")) return false;
  const next = text.charAt(4);
  return next === "" || !/[a-z0-9_-]/.test(next);
}

/**
 * state: "missing" (no heading outside code fences), "none", "risks", "empty".
 * risks: labels in SECURITY_CATEGORIES order, then "other risks", each once.
 */
export function parsePlanSecurity(text) {
  const lines = linesOutsideFences(text);
  const start = lines.findIndex((l) => HEADING.test(l.trimEnd()));
  if (start < 0) return { state: "missing", risks: [] };
  const found = new Set();
  let none = false;
  for (const line of lines.slice(start + 1)) {
    if (ANY_HEADING.test(line)) break;
    if (!line.trim()) continue;
    const item = ITEM.exec(line);
    if (item && !saysNone(line)) found.add(categoryOf(item[1]));
    else if (saysNone(line)) none = true;
  }
  const risks = [...SECURITY_CATEGORIES, OTHER].filter((c) => found.has(c));
  if (risks.length) return { state: "risks", risks };
  if (none) return { state: "none", risks: [] };
  return { state: "empty", risks: [] };
}

/** True when a line starting with "SKILL_REQUEST: " parses as JSON with a skills entry whose id is "security". Never throws. */
export function requestsSecuritySkill(text) {
  try {
    for (const line of String(text).split(/\r?\n/)) {
      if (!line.startsWith("SKILL_REQUEST: ")) continue;
      const data = JSON.parse(line.slice("SKILL_REQUEST: ".length));
      const skills = data && typeof data === "object" ? data.skills : undefined;
      if (Array.isArray(skills) && skills.some((s) => s && typeof s === "object" && s.id === "security")) return true;
    }
  } catch {
    return false;
  }
  return false;
}

/** The one comment line. */
export function securityLine(text) {
  const { state, risks } = parsePlanSecurity(text);
  if (state === "risks") {
    const note = requestsSecuritySkill(text) ? "" : " \u2014 the `security` skill is not requested";
    return `**Security:** ${risks.join(", ")}${note}`;
  }
  if (state === "none") return "**Security:** none";
  if (state === "empty") return "**Security:** the section names no risk and does not say none";
  return "**Security:** the plan has no security section";
}

function main() {
  try {
    const line = securityLine(readFileSync(0, "utf8"));
    process.stdout.write(`${line}\n`);
  } catch (e) {
    // no line: the step shows "Security summary unavailable" and logs this message
    process.stderr.write(`plan-security: ${String(e instanceof Error ? e.message : e).replace(/\s+/g, " ").slice(0, 200)}\n`);
    process.exitCode = 1;
  }
}

let isMain = false;
try {
  isMain = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  isMain = false;
}
if (isMain) main();
