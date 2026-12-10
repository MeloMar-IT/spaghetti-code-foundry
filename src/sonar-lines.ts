// Reads the lines of a diff as code, string or comment, for src/sonar-guard.ts. Pure: text in, marks out.

/** One line of a diff: its kind, its text, and its numbers on each side (when it has them). */
export interface DiffLine {
  readonly kind: " " | "+" | "-";
  readonly text: string;
  readonly oldLine?: number;
  readonly newLine?: number;
}

export interface DiffFile {
  /** Not set for a new file. */
  oldPath?: string;
  /** Not set for a deleted file. */
  newPath?: string;
  readonly lines: DiffLine[];
}

export interface Syntax {
  readonly slash: boolean;
  readonly hash: boolean;
  readonly xml: boolean;
  /** SQL comments start with two dashes. */
  readonly dashes: boolean;
}

export const C_LIKE: Syntax = { slash: true, hash: false, xml: false, dashes: false };
export const HASH_LIKE: Syntax = { slash: false, hash: true, xml: false, dashes: false };
// A file of another kind: every comment style counts, so a doubtful line is refused rather than passed.
export const ANY_SYNTAX: Syntax = { slash: true, hash: true, xml: true, dashes: true };

export function syntaxOf(path: string): Syntax {
  if (/\.sql$/i.test(path)) return { slash: false, hash: false, xml: false, dashes: true };
  if (/\.(?:[cm]?[jt]sx?|java|kt|kts|scala|groovy|gradle|cs|go|c|h|cc|cpp|hpp|rs|swift|dart)$/.test(path)) return C_LIKE;
  if (/\.(?:py|rb|sh|bash|yml|yaml|toml|pl|r)$/.test(path)) return HASH_LIKE;
  return ANY_SYNTAX;
}

export interface ScannedLine {
  /** One letter per character: c = code, s = string, m = comment. */
  readonly mask: string;
  /** A block comment, or a template literal, is still open at the end of the line. */
  readonly open: string | undefined;
}

/** The index after the closing quote, or -1. */
function stringEnd(text: string, start: number): number {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === quote) return i + 1;
  }
  return -1;
}

/** Where `closer` ends in `text` from `from` (after it), or -1. A template literal ends at an unescaped backtick. */
function closerEnd(text: string, from: number, closer: string): number {
  if (closer !== "`") {
    const at = text.indexOf(closer, from);
    return at < 0 ? -1 : at + closer.length;
  }
  for (let i = from; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "`") return i + 1;
  }
  return -1;
}

/**
 * Marks each character of one line. `open` is the end of a block comment or template literal left open by the line
 * before. A quote that does not close makes the rest a comment: a doubtful line is refused rather than passed.
 */
export function scanLine(text: string, open: string | undefined, syntax: Syntax): ScannedLine {
  const mask: string[] = [];
  const mark = (letter: string, end: number): void => {
    while (mask.length < Math.min(end, text.length)) mask.push(letter);
  };
  let closer = open;
  const first = text.length - text.trimStart().length;
  while (mask.length < text.length) {
    const i = mask.length;
    if (closer) {
      // A block comment is comment text; a template literal is string text, and it may run on to the next lines.
      const letter = closer === "`" ? "s" : "m";
      const end = closerEnd(text, i, closer);
      if (end < 0) mark(letter, text.length);
      else {
        mark(letter, end);
        closer = undefined;
      }
      continue;
    }
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const end = stringEnd(text, i);
      if (end < 0) mark("m", text.length);
      else mark("s", end);
    } else if (ch === "`") {
      const end = closerEnd(text, i + 1, "`");
      if (end < 0) closer = "`";
      mark("s", end < 0 ? text.length : end);
    } else if (syntax.slash && text.startsWith("/*", i)) {
      closer = "*/";
      mark("m", i + 2);
    } else if (syntax.xml && text.startsWith("<!--", i)) {
      closer = "-->";
      mark("m", i + 4);
    } else if (
      (syntax.slash && (text.startsWith("//", i) || (ch === "*" && i === first))) ||
      (syntax.hash && ch === "#") ||
      (syntax.dashes && text.startsWith("--", i))
    ) {
      mark("m", text.length);
    } else mark("c", ch === "\\" ? i + 2 : i + 1);
  }
  return { mask: mask.join(""), open: closer };
}

export interface NewLine {
  readonly line: DiffLine;
  readonly mask: string;
  /** The line with its comments blanked out. */
  readonly bare: string;
}

/** The new side of a file, in order, so block comments and template literals stay open across lines. */
export function newSide(file: DiffFile, syntax: Syntax): NewLine[] {
  const out: NewLine[] = [];
  let open: string | undefined;
  for (const line of file.lines) {
    if (line.kind === "-") continue;
    const scanned = scanLine(line.text, open, syntax);
    open = scanned.open;
    let bare = line.text;
    if (scanned.mask.includes("m")) bare = line.text.split("").map((c, i) => (scanned.mask[i] === "m" ? " " : c)).join("");
    out.push({ line, mask: scanned.mask, bare });
  }
  return out;
}
