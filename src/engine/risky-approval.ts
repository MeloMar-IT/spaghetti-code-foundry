// Risky paths 4 (#1130): the reliability approval of a story, and what makes it out of date. tools/risky-approval.mjs is the
// command line of this file; no test is run here.
//
// The approval is the code of the working tree at the moment the chain tests and the reliability review passed
// (`approve`). Code that changes afterwards is found in two ways: before the commit the working tree is compared with the
// approval (`tree`); a repair of a merge (conflict resolution, a fix after the merge) writes the files it changed into the
// run's `risky-stale` list (`markStale`), and nothing is pushed while the list holds a file (`events`, `stale`). A file of
// documentation is not code, unless a risky path names it. Only file names are kept; no file text is read.
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configAt, mergeAreas, parseRiskyPaths, planRiskyCheck, riskyGit, safePath, workingConfig, type RiskyArea } from "./risky-paths.js";
import { compareCodeUnits } from "../code-unit-order.js";

export const RISKY_APPROVAL_FILE = "risky-approval.json";
export const RISKY_STALE_FILE = "risky-stale";
/** The files that were in conflict when the merge was made; written by the merge steps, read by `markStale`. */
export const MERGE_CONFLICTS_FILE = "merge-conflicts";
const MAX_FILE_BYTES = 256 * 1024;
const MAX_STALE = 200;

const DOC_NAME = /\.(?:md|mdx|rst|adoc|txt)$|^(?:LICENSE|NOTICE|CHANGELOG|AUTHORS)[^/]*$/i;

/** Documentation by its name: a file under docs/, a text or markup file, or a licence. */
export function isDocName(path: string): boolean {
  return path.startsWith("docs/") || DOC_NAME.test(path.slice(path.lastIndexOf("/") + 1));
}

/** Code is every file that is not documentation, and every file that a risky path names. */
export function isCodeFile(path: string, areas: readonly RiskyArea[]): boolean {
  return !isDocName(path) || areas.some((a) => a.paths.some((p) => path.startsWith(p)));
}

/** The areas of the working tree's and HEAD's config; a config that cannot be read counts for none (the plan reports it). */
export function configuredAreas(cwd: string): RiskyArea[] {
  const read = (text: { text?: string } | { error: string }): RiskyArea[] => {
    try {
      return "text" in text && text.text !== undefined ? parseRiskyPaths(text.text) : [];
    } catch {
      return [];
    }
  };
  return mergeAreas(read(workingConfig(cwd)), read(configAt(riskyGit(cwd), "HEAD")));
}

/**
 * A hash of the code of the working tree: every file that git would add (ignored files stay out), with its mode and blob, as
 * seen through a private index. The real index and the tree are not changed. Undefined when git cannot say.
 */
export function codeFingerprint(cwd: string, areas: readonly RiskyArea[]): string | undefined {
  const dir = mkdtempSync(join(tmpdir(), "risky-index-"));
  try {
    const git = riskyGit(cwd, { GIT_INDEX_FILE: join(dir, "index") });
    if (git(["read-tree", "HEAD"]).status !== 0 || git(["add", "-A", "--", "."]).status !== 0) return undefined;
    const listed = git(["ls-files", "-s", "-z"]);
    if (listed.status !== 0) return undefined;
    const hash = createHash("sha256");
    for (const entry of listed.stdout.toString("utf8").split("\0")) {
      const tab = entry.indexOf("\t");
      if (tab < 0 || !isCodeFile(entry.slice(tab + 1), areas)) continue;
      hash.update(`${entry}\0`);
    }
    return hash.digest("hex");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function readSmall(path: string): string | undefined {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && stat.size <= MAX_FILE_BYTES ? readFileSync(path, "utf8") : undefined;
  } catch {
    return undefined;
  }
}

function writeAtomic(path: string, text: string): void {
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path);
}

/** Records the approval of the working tree and clears the list of repaired files. Throws when git or the folder fails. */
export function approve(cwd: string, runDir: string): void {
  const tree = codeFingerprint(cwd, configuredAreas(cwd));
  if (!tree) throw new Error("the code of the working tree cannot be read");
  writeAtomic(join(runDir, RISKY_APPROVAL_FILE), `${JSON.stringify({ version: 1, tree, at: new Date().toISOString() })}\n`);
  rmSync(join(runDir, RISKY_STALE_FILE), { force: true });
}

/** The recorded fingerprint; undefined when there is no valid approval. */
export function readApproval(runDir: string): string | undefined {
  const text = readSmall(join(runDir, RISKY_APPROVAL_FILE));
  try {
    const doc = text === undefined ? undefined : (JSON.parse(text) as { version?: unknown; tree?: unknown });
    return doc?.version === 1 && typeof doc.tree === "string" && /^[0-9a-f]{64}$/.test(doc.tree) ? doc.tree : undefined;
  } catch {
    return undefined;
  }
}

/** The code files that were repaired after the approval. */
export function readStale(runDir: string): string[] {
  return (readSmall(join(runDir, RISKY_STALE_FILE)) ?? "").split("\n").filter(Boolean);
}

export type StaleSource = "staged" | "conflicts";

/**
 * Notes the code files of a repair: `staged` are the files in the index (the fix about to be committed), `conflicts` the
 * files that were in conflict when the merge was made. Returns the code files that were noted now.
 */
export function markStale(cwd: string, runDir: string, source: StaleSource): string[] {
  const areas = configuredAreas(cwd);
  let names: string[];
  if (source === "staged") {
    const r = riskyGit(cwd)(["diff", "--cached", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", "HEAD", "--"]);
    if (r.status !== 0) throw new Error("the staged files cannot be read");
    names = r.stdout.toString("utf8").split("\0");
  } else {
    names = (readSmall(join(runDir, MERGE_CONFLICTS_FILE)) ?? "").split("\n");
  }
  const code = [...new Set(names.filter((n) => n && safePath(n, false) && isCodeFile(n, areas)))].sort(compareCodeUnits);
  if (!code.length) return [];
  const all = [...new Set([...readStale(runDir), ...code])];
  writeAtomic(join(runDir, RISKY_STALE_FILE), `${all.slice(0, MAX_STALE).join("\n")}\n`);
  return code;
}

export type ApprovalMode = "tree" | "events" | "stale";
export interface ApprovalCheck {
  verdict: "ok" | "recheck" | "cannot-check";
  detail: string;
}

/**
 * Whether the change may go on. Nothing is required when it touches no risky path. `tree` (before a commit): the code must
 * be the approved code. `events` (before develop is pushed): the approval must exist and no repaired file may be waiting.
 * `stale`: only a repaired file counts (the hotfix path, whose story was approved before it went to main).
 */
export function checkApproval(cwd: string, runDir: string, mode: ApprovalMode, env: NodeJS.ProcessEnv = process.env): ApprovalCheck {
  const plan = planRiskyCheck(cwd, env);
  if (plan.status === "cannot-check") return { verdict: "cannot-check", detail: plan.notes[0] ?? "the risky paths cannot be read" };
  if (!plan.touched.length) return { verdict: "ok", detail: "the change touches no risky path" };
  const stale = readStale(runDir);
  const approved = readApproval(runDir);
  const named = plan.touched.map((t) => t.name).join(", ");
  if (mode !== "tree" && stale.length) {
    return { verdict: "recheck", detail: `${stale.length} code file(s) changed after the approval (${stale.slice(0, 5).join(", ")}); risky areas: ${named}` };
  }
  if (mode === "stale") return { verdict: "ok", detail: "no code file was repaired after the approval" };
  if (!approved) return { verdict: "recheck", detail: `the change touches risky areas (${named}) and has no reliability approval` };
  if (mode === "events") return { verdict: "ok", detail: "approved, and nothing was repaired since" };
  const now = codeFingerprint(cwd, configuredAreas(cwd));
  if (!now) return { verdict: "cannot-check", detail: "the code of the working tree cannot be read" };
  return now === approved
    ? { verdict: "ok", detail: "the code is the approved code" }
    : { verdict: "recheck", detail: `the code changed after the approval; risky areas: ${named}` };
}
