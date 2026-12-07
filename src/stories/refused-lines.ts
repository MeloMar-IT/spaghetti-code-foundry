// Lines of a story, split, plan or criteria list that ask the coding agent for an action it is refused (#1073, part 2).
// The patterns follow the "never" list of the writers' prompts (AGENT_NEVER in scripts/build-flows.mjs): CPU or memory load,
// long-running processes, the Keychain. Pure: text in, findings out. Used by tools/refused-lines.

import { LINE_END } from "../heading-text.js";

/** The one fixed text that marks a line a person checks. A marked line is never found again, and the coding agent does not try it. */
export const PERSON_MARK = "— a person checks this";

export interface RefusedLine {
  /** The line, without the mark. */
  line: string;
  /** The heading of the section the line is in ("Acceptance criteria", "Done when", "Tests"). */
  section: string;
  reason: string;
}

const NAMED_LOAD = /\bunder\s+(?:(?:heavy|high|cpu|memory)\s+)+load\b/i;
const COUNT = /\b\d+\s*(?:times\s+)?(?:out\s+of|of|\/)\s*\d/i;
const ANY_LOAD = /\bunder\s+(?:(?:heavy|high|cpu|memory)\s+)*load\b/gi;

/** "under heavy load" anywhere, or "under load" after a count such as "3 of 5" in the same sentence. */
const underLoad = {
  test: (line: string): boolean =>
    NAMED_LOAD.test(line) ||
    line.split(/[.\n]/).some((sentence) => {
      const count = COUNT.exec(sentence);
      if (!count) return false;
      ANY_LOAD.lastIndex = count.index + count[0].length;
      return ANY_LOAD.test(sentence);
    }),
};

const PATTERNS: Array<{ re: Pick<RegExp, "test">; reason: string; /** The same refused action as a command an agent was refused. */ command?: RegExp }> = [
  { re: /\bbusy[\s-]+(?:cpu[\s-]+)?(?:loops?|threads?|processes)\b|\bcpu[\s-]+(?:loops?|load|hogs?|stress|burners?)\b|\b(?:memory|cpu)[\s-]+(?:load|pressure|hogs?)\b/i, reason: "agents may never make CPU or memory load", command: /\bstress(?:-ng)?\b|\byes\b\s*>\s*\/dev\/null|while\s+true|\bdd\s+if=\/dev\/(?:zero|urandom)|openssl\s+speed/i },
  { re: /`stress(?:-ng)?(?:\s[^`]*)?`|\bstress(?:-ng)?\s+(?:--?[a-z]|\d)/i, reason: "agents may never run stress tools", command: /\bstress(?:-ng)?\b/i },
  { re: /\byes\s*>\s*\/dev\/null/i, reason: "agents may never make CPU load (`yes > /dev/null`)", command: /\byes\b/ },
  { re: /dump-keychain/i, reason: "agents may never touch the system Keychain", command: /dump-keychain|\bsecurity\b/i },
  { re: /\b(?:run(?:s|ning)?|loop(?:s|ing)?|soak(?:s|ing)?|for)\s+(?:at least |about |more than |over )?(?:\d+|several|many|a few|an|one|two|three|four|five|six|twelve)\s+hours?\b/i, reason: "agents may not run for hours (a step has a time limit)" },
  { re: underLoad, reason: "agents may never make load to test under it" },
];

const WANTED = /^(?:done when|acceptance criteria|tests?(?: plan)?)\b/i;

/** The title of a heading line (`## Tests — …`, `**Done when**`, `Done when:`), else undefined. */
function headingOf(line: string): string | undefined {
  const hashed = /^#{1,6}([^]*)$/.exec(line)?.[1]?.trimStart().replace(/(?<!#)#+$/, "").trim();
  if (hashed !== undefined && !LINE_END.test(hashed)) return hashed;
  const h = /^\*\*(.+?)\*\*:?\s*$/.exec(line) ?? /^(done when|acceptance criteria|tests?)\s*(?::\s*)?$/i.exec(line);
  return h?.[1]?.trim();
}

const bare = (line: string) => line.replace(new RegExp(`\\s*${PERSON_MARK}\\s*$`), "");
const isMarked = (line: string) => line.trimEnd().endsWith(PERSON_MARK);

function scan(text: string): Array<RefusedLine & { index: number }> {
  const out: Array<RefusedLine & { index: number }> = [];
  let section = "";
  for (const [index, line] of text.split("\n").entries()) {
    const head = headingOf(line);
    if (head !== undefined) {
      section = WANTED.test(head) ? head : "";
      continue;
    }
    if (!section || isMarked(line)) continue;
    const hit = PATTERNS.find((p) => p.re.test(line));
    if (hit) out.push({ index, line: line.trim(), section, reason: hit.reason });
  }
  return out;
}

/** The lines of the "Done when", "Acceptance criteria" and "Tests" sections that match a pattern, and are not marked yet. */
export function findRefusedLines(text: string): RefusedLine[] {
  return scan(text).map(({ index: _i, ...f }) => f);
}

/** Puts the mark at the end of every line `findRefusedLines` finds. A marked line is left as it is, so marking twice changes nothing. */
export function markRefusedLines(text: string): { text: string; marked: string[] } {
  const at = new Set(scan(text).map((f) => f.index));
  const result = text.split("\n").map((l, i) => (at.has(i) ? `${l.trimEnd()} ${PERSON_MARK}` : l)).join("\n");
  return { text: result, marked: markedLines(result) };
}

/** The lines that carry the mark (without it), also those a person marked. */
export function markedLines(text: string): string[] {
  return text.split("\n").filter(isMarked).map((l) => bare(l).trim());
}

/**
 * The line of the "Done when", "Acceptance criteria" and "Tests" sections that asks for what a refused command does, or undefined.
 * A line with the person mark counts too: the agent was told not to try it. Used for the note of a run that a refused command stopped.
 */
export function lineForCommand(text: string, command: string): string | undefined {
  const lines = text.split("\n").map(bare).join("\n");
  const out: string[] = [];
  let section = "";
  for (const line of lines.split("\n")) {
    const head = headingOf(line);
    if (head !== undefined) {
      section = WANTED.test(head) ? head : "";
      continue;
    }
    if (section) out.push(line);
  }
  return out.find((l) => PATTERNS.some((p) => p.command?.test(command) && p.re.test(l)))?.trim();
}
