/**
 * The parsers of the git output that the workspace look-ups (workspace-read.ts) and the workspace record (#1473,
 * src/containers/workspace-record.ts) share. No imports: both can load it without the rest of the help code.
 */

export interface Change {
  /** The letter of git: A, M, D, R, C, T or U. */
  status: string;
  path: string;
  /** The old name of a rename or a copy. */
  from?: string;
}

/** The records of `--name-status -z`. */
export function parseChanges(out: string): Change[] {
  const parts = out.split("\0");
  const list: Change[] = [];
  for (let i = 0; i + 1 < parts.length; ) {
    const status = (parts[i++] ?? "").slice(0, 1);
    if (status === "R" || status === "C") {
      const from = parts[i++] ?? "";
      list.push({ status, from, path: parts[i++] ?? "" });
    } else list.push({ status, path: parts[i++] ?? "" });
  }
  return list;
}

export interface Commit {
  sha: string;
  date: string;
  subject: string;
}

/** The records of `log --format=%h%x1f%ad%x1f%s%x1e`. */
export function parseLog(out: string): Commit[] {
  return out.split("\x1e").map((r) => r.replace(/^\n/, "")).filter(Boolean).map((r) => {
    const [sha = "", date = "", ...subject] = r.split("\x1f");
    return { sha, date, subject: subject.join(" ") };
  });
}
