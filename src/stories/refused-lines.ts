// Lines of a story, split, plan or criteria list that ask the coding agent for an action it is refused (#1073, part 2).
// The patterns follow the "never" list of the writers' prompts (AGENT_NEVER in scripts/build-flows.mjs): CPU or memory load,
// long-running processes, the Keychain. Pure: text in, findings out. Used by tools/refused-lines.

/** The one fixed text that marks a line a person checks. A marked line is never found again, and the coding agent does not try it. */
export const PERSON_MARK = "— a person checks this";

export interface RefusedLine {
  /** The line, without the mark. */
  line: string;
  /** The heading of the section the line is in ("Acceptance criteria", "Done when", "Tests"). */
  section: string;
  reason: string;
}

const PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\bbusy[\s-]+(?:cpu[\s-]+)?(?:loops?|threads?|processes)\b|\bcpu[\s-]+(?:loops?|load|hogs?|stress|burners?)\b|\b(?:memory|cpu)[\s-]+(?:load|pressure|hogs?)\b/i, reason: "agents may never make CPU or memory load" },
  { re: /`stress(?:-ng)?(?:\s[^`]*)?`|\bstress(?:-ng)?\s+(?:--?[a-z]|\d)/i, reason: "agents may never run stress tools" },
  { re: /\byes\s*>\s*\/dev\/null/i, reason: "agents may never make CPU load (`yes > /dev/null`)" },
  { re: /dump-keychain/i, reason: "agents may never touch the system Keychain" },
  { re: /\b(?:run(?:s|ning)?|loop(?:s|ing)?|soak(?:s|ing)?|for)\s+(?:at least |about |more than |over )?(?:\d+|several|many|a few|an|one|two|three|four|five|six|twelve)\s+hours?\b/i, reason: "agents may not run for hours (a step has a time limit)" },
  { re: /\b\d+\s*(?:times\s+)?(?:out\s+of|of|\/)\s*\d+(?:\s+times)?[^.\n]*\bunder\s+(?:(?:heavy|high|cpu|memory)\s+)*load\b|\bunder\s+(?:(?:heavy|high|cpu|memory)\s+)+load\b/i, reason: "agents may never make load to test under it" },
];

const WANTED = /^(?:done when|acceptance criteria|tests?(?: plan)?)\b/i;

/** The title of a heading line (`## Tests — …`, `**Done when**`, `Done when:`), else undefined. */
function headingOf(line: string): string | undefined {
  const h = /^#{1,6}\s*(.*?)\s*#*$/.exec(line) ?? /^\*\*(.+?)\*\*:?\s*$/.exec(line) ?? /^(done when|acceptance criteria|tests?)\s*:?\s*$/i.exec(line);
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
