import type { Comment } from "./github.js";
import { listAllRunIdsStrict, loadRunStrict, type RunSummary } from "./engine/state.js";
import { githubKey } from "./auth/repo-url.js";
import { isLocalRepoName } from "./auth/local-name.js";
import { looksLikeGithubRepo } from "./run-target.js";

/**
 * `scf size <issue | run-id | plan-file>` (#1821): how big a story is, from the SIZE: line of its plan.
 * It only reads: local run data, a plan file and the plan comment. It starts no run, calls no agent and writes nothing.
 * The numbers and the "over the limit" decision come from tools/story-size.mjs, the code the size_gate step of the story flow uses too.
 */

export const SIZE_USAGE = "usage: scf size <issue-number | run-id | plan-file> [--repo <owner/name>] [--json] [--runs-dir <dir>]";

export interface SizeSettings { small_files: number; small_lines: number; normal_files: number; normal_lines: number }
export interface StorySizeTool {
  parseSizeLine(text: string): { found: boolean; files?: string; lines?: string };
  storySize(
    size: { found: boolean; files?: string; lines?: string },
    limits: { smallFiles: number; smallLines: number; normalFiles: number; normalLines: number; maxFiles: string | number; maxLines: string | number },
  ): { size: "small" | "normal" | "large" | "split" } | { size: "unknown"; reason: string };
  isMechanical(text: string): boolean;
}
/** What the command needs of a run: its id, its folder name, when it started, and the repository and issue it belongs to. */
export interface SizeBrief { runId: string; dirName: string; startedAt: string; githubRepo?: string; issue?: string }
export interface SizeDeps {
  runs(): SizeBrief[];
  loadRun(id: string): Pick<RunSummary, "runId" | "vars" | "history"> | undefined;
  /** The text of a plan file; undefined when the path is not a file; throws when the file is too large. */
  readFile(path: string): string | undefined;
  issueComments(repo: string, issue: number): Promise<Comment[]>;
  settings(): SizeSettings;
  /** The build limits of the watchers of a repository. */
  repoLimits(repo: string): { maxFiles?: number; maxCodeLines?: number };
  /** The limits of the built-in story flow. */
  defaultLimits(): { maxFiles: number; maxCodeLines: number };
  /** Logins (besides the account gh acts as) that write the Foundry's comments, for example `<app>[bot]`. */
  foundryLogins?(): string[];
  tool?: StorySizeTool;
}

export const MAX_PLAN_FILE_BYTES = 1_000_000;
const COMMENT_MARKER = /^<!-- claude-factory run=[\w-]+ (plan|approval) -->$/;
const RUN_ID = /^[\w-]{1,128}$/;
const READY = /^PLAN_STATUS: READY/m;

const loadTool = async (): Promise<StorySizeTool> => (await import(new URL("../tools/story-size.mjs", import.meta.url).href)) as StorySizeTool;

/**
 * Every run of the runs folders, read strictly: a run.json that cannot be read, or a folder that cannot be listed, throws.
 * Then the newest run of an issue is known for sure; a damaged run never lets an older plan count as the current one.
 */
export function briefsOfRuns(runsDir: string): SizeBrief[] {
  const listing = listAllRunIdsStrict(runsDir);
  if (listing.incomplete > 0) throw new Error(`${listing.incomplete} run folder(s) could not be read: the newest run cannot be told for sure. Fix the access to the runs folder.`);
  return listing.runs.map(({ id }) => {
    const s = loadRunStrict(runsDir, id);
    if (!s) throw new Error(`run ${id} could not be read`);
    return { runId: id, dirName: id, startedAt: s.startedAt, githubRepo: s.vars.github_repo, issue: s.vars.issue };
  });
}

/** The plan part of a plan comment: the review notes the Foundry appends after it are not the plan, so a size in them does not count. */
export function planPartOfComment(body: string): string {
  const lines = body.split("\n");
  const at = lines.findIndex((l) => l.trimEnd().startsWith("## ") && l.trimEnd().endsWith("review notes (not yet worked in)"));
  return at < 0 ? body : lines.slice(0, at).join("\n");
}

/** The plan of a run, chosen as the size_gate step chooses it: a READY fitted plan (fit_plan) newer than the draft and the revision, else a READY revision newer than the last draft, else the last draft. */
export function planOfRun(run: Pick<RunSummary, "history">): string | undefined {
  const history = Array.isArray(run.history) ? run.history : [];
  const last = (id: string) => {
    for (let i = history.length - 1; i >= 0; i--) if (history[i]?.id === id && typeof history[i]?.output === "string") return i;
    return -1;
  };
  const plan = last("plan");
  const revise = last("revise_plan");
  const fit = last("fit_plan");
  if (fit >= 0 && fit > plan && fit > revise && READY.test(history[fit]?.output ?? "")) return history[fit]?.output;
  if (revise >= 0 && revise > plan && READY.test(history[revise]?.output ?? "")) return history[revise]?.output;
  return plan >= 0 ? history[plan]?.output : undefined;
}

/** A comment the Foundry wrote with a plan: its marker as the last line, and an author that is the Foundry (not a copy of the marker). */
function isPlanComment(c: Comment, logins: readonly string[]): boolean {
  const last = c.body.split("\n").map((l) => l.trim()).filter(Boolean).at(-1);
  if (last === undefined || !COMMENT_MARKER.test(last)) return false;
  return c.viewerDidAuthor === true || logins.includes(c.author?.login ?? "");
}

interface Found { text?: string; source: string; vars?: Record<string, string>; repo?: string; fromComment?: boolean; reason?: string }

async function findPlan(target: string, o: { repo?: string }, d: SizeDeps): Promise<Found> {
  const asIssue = /^#?(\d{1,9})$/.exec(target);
  if (asIssue) {
    const issue = Number(asIssue[1]);
    const want = o.repo && !isLocalRepoName(o.repo) ? githubKey(o.repo) : undefined;
    const matching = d
      .runs()
      .filter((b) => Number(b.issue) === issue && (o.repo === undefined || (isLocalRepoName(o.repo) ? b.githubRepo === o.repo : b.githubRepo !== undefined && githubKey(b.githubRepo) === want)))
      .sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
    // the repositories are checked over every matching run, not only the newest ones
    const repos = [...new Set(matching.map((b) => b.githubRepo ?? ""))];
    if (o.repo === undefined && repos.length > 1) throw new Error(`issue ${issue} has runs in more than one repository: add --repo <owner/name>`);
    // The newest run of the issue gives the plan. Only when it has none is the plan comment looked at.
    const newest = matching[0];
    const repo = o.repo ?? newest?.githubRepo;
    if (newest) {
      const run = d.loadRun(newest.runId);
      const text = run ? planOfRun(run) : undefined;
      if (run && text !== undefined) return { text, source: `run ${run.runId}`, vars: run.vars, repo };
    }
    if (!repo) return { source: "", reason: "no plan yet (no run of this issue; add --repo <owner/name> to read the plan comment)" };
    if (isLocalRepoName(repo)) return { source: "", repo, reason: "no plan yet" };
    const logins = d.foundryLogins?.() ?? [];
    const comments = await d.issueComments(repo, issue);
    const hit = comments
      .filter((c) => isPlanComment(c, logins))
      .sort((a, b) => ((a.createdAt ?? "") < (b.createdAt ?? "") ? 1 : (a.createdAt ?? "") > (b.createdAt ?? "") ? -1 : 0))[0];
    if (!hit) return { source: "", repo, reason: "no plan yet" };
    return { text: planPartOfComment(hit.body), source: `comment ${hit.url ?? "of the issue"}`, repo, fromComment: true };
  }
  if (RUN_ID.test(target)) {
    const run = d.loadRun(target);
    if (run) {
      const text = planOfRun(run);
      const repo = run.vars.github_repo;
      return text === undefined ? { source: "", vars: run.vars, repo, reason: "no plan yet" } : { text, source: `run ${run.runId}`, vars: run.vars, repo };
    }
  }
  const text = d.readFile(target);
  if (text !== undefined) return { text, source: `file ${target}`, repo: o.repo };
  throw new Error(`${target} is not an issue number, a run id or a plan file. ${SIZE_USAGE}`);
}

/**
 * The build limits: the run's own values, else the repository's watchers', else the built-in story flow's. A run's values are kept
 * as written, so the command reads them the way size_gate does (signed, blank or wrong values included). A failed lookup throws.
 */
function buildLimits(f: Found, d: SizeDeps): { maxFiles: string | number; maxLines: string | number } {
  const own = { maxFiles: f.vars?.max_files, maxLines: f.vars?.max_code_lines };
  const repo = own.maxFiles === undefined || own.maxLines === undefined ? (f.repo ? d.repoLimits(f.repo) : {}) : {};
  const def = d.defaultLimits();
  return { maxFiles: own.maxFiles ?? repo.maxFiles ?? def.maxFiles, maxLines: own.maxLines ?? repo.maxCodeLines ?? def.maxCodeLines };
}

/** A count as a JSON number; the digits as written when it is too large for one; null when missing. */
const countOf = (s: string | undefined): number | string | null => (s === undefined ? null : Number.isSafeInteger(Number(s)) ? Number(s) : s);

/**
 * `scf size <target>`. Prints through `out`; returns the exit code: 0 a size is given, 2 unknown (no plan, or no readable SIZE: line).
 * Throws (exit 1 in the CLI) on a usage error, an unknown target, or a plan that could not be read.
 */
export async function sizeCommand(positionals: string[], o: { repo?: string; json?: boolean }, deps: SizeDeps, out: (line: string) => void): Promise<number> {
  const [target, ...rest] = positionals;
  if (!target || rest.length) throw new Error(SIZE_USAGE);
  if (o.repo !== undefined && !looksLikeGithubRepo(o.repo) && !isLocalRepoName(o.repo)) throw new Error("--repo must be owner/name");
  const tool = deps.tool ?? (await loadTool());
  const s = deps.settings();
  const found = await findPlan(target, o, deps);
  const limits = buildLimits(found, deps);
  const view = {
    small: { files: s.small_files, lines: s.small_lines },
    normal: { files: s.normal_files, lines: s.normal_lines },
    large: { files: countOf(String(limits.maxFiles)), lines: countOf(String(limits.maxLines)) },
  };
  const limitText = `limits: small ${s.small_files}/${s.small_lines}, normal ${s.normal_files}/${s.normal_lines}, large ${limits.maxFiles}/${limits.maxLines}`;
  const text = found.text;
  const parsed = text === undefined ? { found: false } : tool.parseSizeLine(text);
  const verdict =
    text === undefined
      ? { size: "unknown" as const, reason: found.reason ?? "no plan yet" }
      : tool.storySize(parsed, { smallFiles: s.small_files, smallLines: s.small_lines, normalFiles: s.normal_files, normalLines: s.normal_lines, maxFiles: limits.maxFiles, maxLines: limits.maxLines });
  // A plan comment keeps no MECHANICAL line (only a note when the plan was over the limit): without the note nothing is known.
  const mechanicalYes = text !== undefined && tool.isMechanical(text);
  const mechanical: boolean | null = found.fromComment && !mechanicalYes ? null : mechanicalYes;
  const files = "files" in parsed ? parsed.files : undefined;
  const lines = "lines" in parsed ? parsed.lines : undefined;
  if (o.json) {
    out(JSON.stringify({ size: verdict.size, files: countOf(files), lines: countOf(lines), mechanical, source: found.source || null, limits: view, ...("reason" in verdict ? { reason: verdict.reason } : {}) }));
  } else if ("reason" in verdict) {
    out(`unknown — ${verdict.reason}`);
  } else {
    out(`${verdict.size} — ${files ?? "?"} files, ${lines ?? "?"} lines${mechanical ? ", mechanical" : ""} (${limitText})`);
  }
  return verdict.size === "unknown" ? 2 : 0;
}
