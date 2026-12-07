import { isSafeRelativePath } from "../evidence/identity.js";

/**
 * The pure part of the workspace look-ups of Ask Foundry (#972): which paths may be asked for, which files are never
 * shown by name, how a patch of git is read, and how guarded text is cut. Nothing here reads a file or runs a program.
 */

export const PATH_MAX = 500;

/** A path inside a workspace as it may be asked for: relative, with `/`, and without `.` or `..` parts. */
export const isWorkspacePathSyntax = (p: string): boolean => p.length <= PATH_MAX && isSafeRelativePath(p);

/** A file that may hold a secret, by its name: it is never shown. Case does not count. */
export function isSecretName(rel: string): boolean {
  const parts = rel.toLowerCase().split("/");
  const last = parts[parts.length - 1] ?? "";
  return parts.includes(".git") || last.startsWith(".env") || last.startsWith("id_") || last.endsWith(".pem") || last.endsWith(".key");
}

export function checkWorkspacePath(p: string): { ok: true } | { ok: false; why: "bad" | "secret" } {
  if (!isWorkspacePathSyntax(p)) return { ok: false, why: "bad" };
  return isSecretName(p) ? { ok: false, why: "secret" } : { ok: true };
}

/** Whether `target` is the folder `root` or inside it. Both are real, absolute paths with `/`. */
export function isInside(root: string, target: string): boolean {
  const base = root.endsWith("/") ? root : `${root}/`;
  return target === root || target.startsWith(base);
}

// ---- reading a patch of git -----------------------------------------------------------------------------

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/** A name as git writes it: as it is, or in quotes with C escapes. Undefined for bad quoting or bytes that are not UTF-8. */
export function unquoteGitPath(s: string): string | undefined {
  if (!s.startsWith('"')) return s;
  if (s.length < 2 || !s.endsWith('"')) return undefined;
  const body = s.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < body.length; ) {
    const c = String.fromCodePoint(body.codePointAt(i)!);
    if (c === '"') return undefined;
    if (c !== "\\") {
      bytes.push(...Buffer.from(c, "utf8"));
      i += c.length;
      continue;
    }
    const octal = /^[0-3][0-7]{2}/.exec(body.slice(i + 1))?.[0];
    if (octal) {
      bytes.push(Number.parseInt(octal, 8));
      i += 4;
      continue;
    }
    const next = body[i + 1] ?? "";
    if (!Object.hasOwn(ESCAPES, next)) return undefined;
    bytes.push(ESCAPES[next]!);
    i += 2;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return undefined;
  }
}

export interface PatchSection {
  oldPath?: string;
  newPath?: string;
  /** The names of the section could be read. A section with unknown names is never shown. */
  known: boolean;
  text: string;
}

type Name = { ok: true; path?: string } | { ok: false };

/** One side of a `---` / `+++` line, without the `a/` or `b/` before it. */
function sideName(raw: string, prefix: "a/" | "b/"): Name {
  const t = raw.endsWith("\t") ? raw.slice(0, -1) : raw;
  if (t === "/dev/null") return { ok: true };
  const u = unquoteGitPath(t);
  return u !== undefined && u.startsWith(prefix) && u.length > prefix.length ? { ok: true, path: u.slice(prefix.length) } : { ok: false };
}

/** The name of a `diff --git` line whose two sides are the same file (a binary or a mode-only change). */
function sameName(rest: string): string | undefined {
  // both sides have the same length when they name the same file, quoted or not
  const half = (rest.length - 1) / 2;
  if (!Number.isInteger(half) || rest[half] !== " ") return undefined;
  const a = unquoteGitPath(rest.slice(0, half));
  const b = unquoteGitPath(rest.slice(half + 1));
  return a?.startsWith("a/") && b?.startsWith("b/") && a.slice(2) === b.slice(2) && a.length > 2 ? a.slice(2) : undefined;
}

function namesOf(text: string): Omit<PatchSection, "text"> {
  // names are read from the header only: a line of the content cannot pose as one
  const lines = text.split("\n");
  const hunk = lines.findIndex((l) => l.startsWith("@@"));
  const header = hunk < 0 ? lines : lines.slice(0, hunk);
  const unknown = { known: false };
  const after = (prefix: string): string | undefined => header.find((l) => l.startsWith(prefix))?.slice(prefix.length);
  for (const kind of ["rename", "copy"]) {
    const from = after(`${kind} from `);
    const to = after(`${kind} to `);
    if (from === undefined && to === undefined) continue;
    const oldPath = from === undefined ? undefined : unquoteGitPath(from);
    const newPath = to === undefined ? undefined : unquoteGitPath(to);
    return oldPath && newPath ? { oldPath, newPath, known: true } : unknown;
  }
  const minus = after("--- ");
  const plus = after("+++ ");
  if (minus !== undefined || plus !== undefined) {
    if (minus === undefined || plus === undefined) return unknown;
    const a = sideName(minus, "a/");
    const b = sideName(plus, "b/");
    if (!a.ok || !b.ok || (a.path === undefined && b.path === undefined)) return unknown;
    return { ...(a.path !== undefined ? { oldPath: a.path } : {}), ...(b.path !== undefined ? { newPath: b.path } : {}), known: true };
  }
  const same = sameName((header[0] ?? "").slice("diff --git ".length));
  if (same === undefined) return unknown;
  const added = header.some((l) => l.startsWith("new file mode "));
  const deleted = header.some((l) => l.startsWith("deleted file mode "));
  return { ...(added ? {} : { oldPath: same }), ...(deleted ? {} : { newPath: same }), known: true };
}

/** The patch of `git diff`, one section for each file. */
export function patchSections(patch: string): PatchSection[] {
  return patch
    .split(/^(?=diff --git )/m)
    .filter((t) => t !== "")
    .map((text) => (text.startsWith("diff --git ") ? { ...namesOf(text), text } : { known: false, text }));
}

/**
 * The old and the new text of every hunk of a section, without the `+`, `-` and space before each line, so a secret
 * of several lines is seen as it stands in the file.
 */
export function hunkSides(section: string): string[] {
  const out: string[] = [];
  let hunk: { before: string[]; after: string[] } | undefined;
  const close = () => {
    if (hunk) out.push(hunk.before.join("\n"), hunk.after.join("\n"));
  };
  for (const line of section.split("\n")) {
    if (line.startsWith("@@")) {
      close();
      hunk = { before: [], after: [] };
      continue;
    }
    if (!hunk) continue;
    const mark = line[0];
    if (mark === " " || mark === "-") hunk.before.push(line.slice(1));
    if (mark === " " || mark === "+") hunk.after.push(line.slice(1));
  }
  close();
  return out;
}

// ---- cutting guarded text -------------------------------------------------------------------------------

const newlines = (s: string): number => s.split("\n").length - 1;

/** Whether a text with removals still has all its lines: a removal that holds a newline joins lines. */
export const keepsLines = (raw: string, clean: string): boolean => newlines(raw) === newlines(clean);

/** At most `max` characters, cut at the end of a line when one fits. */
export function cutAtLines(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text, cut: false };
  const end = text.lastIndexOf("\n", max);
  return { text: text.slice(0, end > 0 ? end : Math.max(0, max)), cut: true };
}

export interface SelectedLines {
  text: string;
  /** The first and the last line the text holds; undefined when it holds none. */
  from?: number;
  to?: number;
  /** How many lines the file has. */
  total: number;
}

/** The lines `from` to `to` (counted from 1), each with its number, as many whole lines as fit in `maxChars`. */
export function selectLines(text: string, from: number, to: number, maxChars: number): SelectedLines {
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const total = lines.length;
  const out: string[] = [];
  let length = 0;
  for (let n = from; n <= Math.min(to, total); n++) {
    const line = `${n}| ${lines[n - 1]!.replace(/\r$/, "")}`;
    const next = length + line.length + (out.length ? 1 : 0);
    if (next > maxChars) break;
    out.push(line);
    length = next;
  }
  return { text: out.join("\n"), ...(out.length ? { from, to: from + out.length - 1 } : {}), total };
}

/** The address a source of a workspace look-up links to: the run page on "What changed". */
export const changesPage = (runId: string): string => `#/runs/${encodeURIComponent(runId)}/changes`;
