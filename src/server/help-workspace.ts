import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ranInContainer, readWorkspaceRecord, type WorkspaceRecord } from "../containers/workspace-record-read.js";
import { DiffTimeout, runDiffAsync } from "../engine/diff.js";
import type { RunSummary } from "../engine/state.js";
import { readWorkspaceFile, readWorkspaceFileNoFollow, workspaceLog, workspaceStatus, type FileRefusal, type ReadOptions, type WorkspaceStatus } from "../engine/workspace-read.js";
import { GUARD_MAX, guardExcerpt, scrub, type GuardOptions } from "../help/guard.js";
import { FILE_LINES_MAX, LOG_DEFAULT, STATUS_ENTRIES, TEXT_CHARS, type ReadFileArgs, type ToolCall, type ToolResult, type WorkspaceDiffArgs, type WorkspaceLogArgs } from "../help/tools.js";
import { EXCERPT_MAX, type Asker, type Source } from "../help/turn.js";
import { changesPage, checkWorkspacePath, cutAtLines, hunkSides, isSecretName, keepsLines, patchSections, selectLines, type PatchSection } from "../help/workspace-paths.js";
import { CHANGES_ADMIN_ONLY, changesHidden, checkedRun } from "./api-runs.js";
import { currentAccount } from "./help-context.js";
import { authorize, findRule } from "./permissions.js";
import type { ApiContext } from "./server.js";

/**
 * The look-ups of Ask Foundry in the workspace of a run (#972): status, diff, log and one file. Each follows the rule
 * of `GET /api/runs/:id/diff` for the account as it is now. A text is guarded as a whole before anything is picked
 * out of it or cut off, and a text that cannot be checked safely is not sent. Nothing is written.
 */

export const NOT_FOUND = "No run with that id was found for this person.";
export const NO_WORKSPACE = "This run has no workspace to look at.";
export const SECRET_FILE = "Foundry does not read files that may hold a secret (.env files, keys and the .git folder), by their name.";
export const NOT_IN_WORKSPACE = "No file with that path was found inside the workspace of this run.";
export const TOO_LARGE = "This is too large to be checked for secrets, so it is not shown.";
export const DIFF_TOO_LARGE = "The diff is too large to be checked for secrets, so it is not shown. Ask for the diff of one path.";
export const BINARY = "This is not a text file, so it is not shown.";
export const NO_CHANGES = "No changes that can be shown were found for this run.";
export const NO_FILE_CHANGES = "No changes of that path were found for this run.";
export const TOO_SLOW = "The look-up took too long.";
export const HELD_TEXT = "The text is held back: it cannot be shown safely.";
export const CANNOT_READ = "The workspace of this run could not be read.";

const DIFF_BUDGET_MS = 15_000;
/** The longest title of a source; a longer path is shortened from the front, so the line numbers stay. */
const TITLE_PATH = 420;

const REFUSED_FILE: Record<FileRefusal, string> = { outside: NOT_IN_WORKSPACE, secret: SECRET_FILE, "too-large": TOO_LARGE, binary: BINARY, "too-slow": TOO_SLOW };

type WorkspaceCall = Extract<ToolCall, { tool: "workspace_status" | "workspace_diff" | "workspace_log" | "read_file" }>;

const nothing = (note: string): ToolResult => ({ note, sources: [] });
const oneLine = (s: string): string => s.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ");

interface Found {
  run: RunSummary;
  dir: string;
  /** A run that used a run container: status, log and diff come from the record the server wrote during the run (#1473). */
  container: boolean;
}

/** The record of a container run, or undefined (also for a run that never had a container). */
const recordOf = (w: Found): WorkspaceRecord | undefined => (w.container ? readWorkspaceRecord(w.run.runDir) : undefined);

/** The status of the record, in the shape of the live reader; undefined when the record has none. */
function recordedStatus(rec: WorkspaceRecord | undefined): WorkspaceStatus | undefined {
  if (!rec?.status) return undefined;
  return { ...(rec.branch ? { branch: rec.branch } : {}), ...(rec.head ? { head: rec.head } : {}), ...rec.status };
}

/** The run and its workspace, when this account may see its changes; else the sentence that says why not. */
async function workspaceOf(ctx: ApiContext, asker: Asker, id: string): Promise<Found | string> {
  await ctx.scheduler.whenIndexReady();
  const user = currentAccount(asker);
  const seg = ["runs", id, "diff"];
  const rule = findRule("GET", seg);
  if (!user || !rule) return NOT_FOUND;
  try {
    authorize(ctx, user, rule, seg);
  } catch {
    return NOT_FOUND;
  }
  const admin = user.role === "admin";
  const run = checkedRun(ctx.scheduler, id, admin ? undefined : user.id);
  if (!run) return NOT_FOUND;
  if (changesHidden(run, admin)) return CHANGES_ADMIN_ONLY;
  if (ranInContainer(run)) {
    // the look-ups of the record do not need the checkout; only `read_file` does
    return readWorkspaceRecord(run.runDir) || (run.workdir && existsSync(join(run.workdir, ".git"))) ? { run, dir: run.workdir ?? "", container: true } : NO_WORKSPACE;
  }
  return run.workdir && existsSync(join(run.workdir, ".git")) ? { run, dir: run.workdir, container: false } : NO_WORKSPACE;
}

/** A source of one look-up. The header and the body together are never longer than an excerpt may be. */
function sourceOf(call: WorkspaceCall, title: string, header: string, body: string, observedAt: string): Source {
  const hash = createHash("sha256").update(JSON.stringify([call.tool, call.args])).digest("hex").slice(0, 10);
  return {
    id: `tool-${call.tool.replace("_", "-")}-${hash}`,
    kind: "state",
    title,
    ref: changesPage(call.args.id),
    observedAt,
    excerpt: `Observed by the server at ${observedAt}. ${header}\n${body}`.slice(0, EXCERPT_MAX),
  };
}

/** A list of lines, guarded as a whole and then cut at a line; or the sentence that says why there is none. */
function guardedList(lines: string[], guard: GuardOptions): { text: string; cut: boolean } | string {
  const full = lines.join("\n");
  if (full.length > GUARD_MAX) return TOO_LARGE;
  const g = guardExcerpt(full, guard);
  return g.withheld ? HELD_TEXT : cutAtLines(g.text, TEXT_CHARS);
}

async function status(call:Extract<WorkspaceCall, { tool: "workspace_status" }>, w: Found, guard: GuardOptions, o: ReadOptions): Promise<ToolResult> {
  const rec = recordOf(w);
  const s = w.container ? recordedStatus(rec) : await workspaceStatus(w.dir, o);
  if (!s) return nothing(CANNOT_READ);
  const observedAt = rec?.at ?? new Date().toISOString();
  const named = (kind: string) => (c: { status: string; path: string; from?: string }) => `${kind} ${c.status} ${oneLine(c.from ? `${c.from} -> ${c.path}` : c.path)}`;
  const entries = [...s.staged.map(named("staged")), ...s.unstaged.map(named("not staged")), ...s.untracked.map((p) => `new, untracked ${oneLine(p)}`)];
  const all = guardedList([`branch: ${oneLine(s.branch ?? "(none)")}`, `HEAD: ${s.head?.slice(0, 12) ?? "(no commit yet)"}`, ...entries], guard);
  if (typeof all === "string") return nothing(all);
  // the first two lines are the branch and HEAD; the cap on entries comes after the guard
  const kept = all.text.split("\n").slice(0, 2 + STATUS_ENTRIES);
  const shown = Math.max(0, kept.length - 2);
  const header = `${s.staged.length} staged, ${s.unstaged.length} not staged, ${s.untracked.length} untracked; ${shown} of ${entries.length} entries below.`;
  const source = sourceOf(call, "The uncommitted files in the workspace of a run", header, kept.join("\n"), observedAt);
  return { note: `Read the status: ${entries.length} uncommitted entries.`, sources: [source] };
}

async function log(call:Extract<WorkspaceCall, { tool: "workspace_log" }>, w: Found, guard: GuardOptions, o: ReadOptions): Promise<ToolResult> {
  const args: WorkspaceLogArgs = call.args;
  const rec = recordOf(w);
  const commits = w.container ? rec?.log?.slice(0, Math.max(1, Math.trunc(args.n ?? LOG_DEFAULT))) : await workspaceLog(w.dir, args.n ?? LOG_DEFAULT, o);
  if (!commits) return nothing(CANNOT_READ);
  const observedAt = rec?.at ?? new Date().toISOString();
  if (!commits.length) return nothing("The workspace of this run has no commits yet.");
  const all = guardedList(commits.map((c) => `${c.sha} ${c.date} ${oneLine(c.subject)}`), guard);
  if (typeof all === "string") return nothing(all);
  const header = `The last commits, newest first${all.cut ? " (cut to fit)" : ""}.`;
  const source = sourceOf(call, "The recent commits in the workspace of a run", header, all.text, observedAt);
  return { note: `Read ${commits.length} commit(s).`, sources: [source] };
}

const secretSection = (s: PatchSection): boolean => [s.oldPath, s.newPath].some((p) => p !== undefined && isSecretName(p));

/** Whether no removal of a secret in a hunk would join lines: then the diff cannot show a part of it either. */
const hunksKeepLines = (s: PatchSection, guard: GuardOptions): boolean => hunkSides(s.text).every((side) => keepsLines(side, scrub(side, guard).text));

async function diff(call: Extract<WorkspaceCall, { tool: "workspace_diff" }>, w: Found, guard: GuardOptions, o: ReadOptions): Promise<ToolResult> {
  const { path }: WorkspaceDiffArgs = call.args;
  if (path !== undefined) {
    const asked = checkWorkspacePath(path);
    if (!asked.ok) return nothing(asked.why === "secret" ? SECRET_FILE : NOT_IN_WORKSPACE);
  }
  // a one-path request keeps only the sections that name the path (either side), before the cap of the whole diff applies
  const only = path === undefined ? undefined : (patch: string) => patchSections(patch).filter((s) => s.known && (s.oldPath === path || s.newPath === path)).map((s) => s.text).join("");
  const rec = recordOf(w);
  // a run in a container is read from its record only; a record with no diff in it could not be read
  if (w.container && !rec?.diff) return nothing(CANNOT_READ);
  const observedAt = rec?.at ?? new Date().toISOString();
  const result = await runDiffAsync(w.run, { budgetMs: o.budgetMs ?? DIFF_BUDGET_MS, ...(o.gitBin ? { gitBin: o.gitBin } : {}), ...(only ? { select: only } : {}) });
  let sections = patchSections(result.patch);
  // the last section of a cut patch is not whole
  if (result.truncated) sections = sections.slice(0, -1);
  const wasCut = result.truncated ? " The diff of the run is very large and was cut, so some files are missing." : "";
  const wanted = sections;
  if (path !== undefined) {
    if (!wanted.length) return nothing(`${NO_FILE_CHANGES}${wasCut}`);
    if (wanted.some(secretSection)) return nothing(SECRET_FILE);
  }
  const named = wanted.filter((s) => s.known && !secretSection(s));
  const size = (list: PatchSection[]) => list.reduce((n, s) => n + s.text.length, 0);
  if (size(named) > GUARD_MAX) return nothing(path === undefined ? DIFF_TOO_LARGE : TOO_LARGE);
  const kept = named.filter((s) => hunksKeepLines(s, guard));
  const leftOut = wanted.length - kept.length;
  const left = leftOut ? ` ${leftOut} file(s) are left out: their name or content cannot be shown safely.` : "";
  if (!kept.length) return nothing(`${path !== undefined ? HELD_TEXT : NO_CHANGES}${left}${wasCut}`);
  const g = guardExcerpt(kept.map((s) => s.text).join(""), guard);
  if (g.withheld) return nothing(HELD_TEXT);
  const body = cutAtLines(g.text, TEXT_CHARS);
  const header = `Changes of ${kept.length} file(s) since the run started${body.cut ? " (cut to fit)" : ""}.${left}${wasCut}`;
  const title = path === undefined ? "What a run changed" : "What a run changed in one file";
  return { note: `Read the diff of ${kept.length} file(s).${left}`, sources: [sourceOf(call, title, header, body.text, observedAt)] };
}

async function file(call: Extract<WorkspaceCall, { tool: "read_file" }>, w: Found, guard: GuardOptions, o: ReadOptions): Promise<ToolResult> {
  const args: ReadFileArgs = call.args;
  // a container run's workspace was written by the agent: one no-follow reader in this process (#1473)
  const read = w.container ? readWorkspaceFileNoFollow(w.dir, args.path) : await readWorkspaceFile(w.dir, args.path, o);
  if (read.kind === "refused") return nothing(REFUSED_FILE[read.why]);
  // the whole file is guarded first; lines are picked from the cleaned text only, and only when no line was joined
  const whole = guardExcerpt(read.text, guard);
  if (whole.withheld || !keepsLines(read.text, whole.text)) return nothing(HELD_TEXT);
  const from = args.from ?? 1;
  const picked = selectLines(whole.text, from, args.to ?? from + FILE_LINES_MAX - 1, TEXT_CHARS);
  if (picked.from === undefined || picked.to === undefined) return nothing(from > picked.total ? `The file has ${picked.total} line(s): there is nothing from line ${from}.` : `Line ${from} is too long to be shown.`);
  const checked = guardExcerpt(picked.text, guard);
  if (checked.withheld || !keepsLines(picked.text, checked.text)) return nothing(HELD_TEXT);
  const name = oneLine(args.path);
  const lines = picked.from === picked.to ? `line ${picked.from}` : `lines ${picked.from}–${picked.to}`;
  const title = `File ${name.length > TITLE_PATH ? `…${name.slice(-TITLE_PATH)}` : name}, ${lines}`;
  const source = sourceOf(call, title, `The file has ${picked.total} line(s); below: ${lines}, each with its number.`, checked.text, new Date().toISOString());
  return { note: `Read ${lines} of the file.`, sources: [source] };
}

/** Carries out one look-up in a workspace. A `GuardError` goes on to the caller. */
export async function workspaceLook(ctx: ApiContext, asker: Asker, call: WorkspaceCall, guard: GuardOptions, o: ReadOptions = {}): Promise<ToolResult> {
  const w = await workspaceOf(ctx, asker, call.args.id);
  if (typeof w === "string") return nothing(w);
  try {
    switch (call.tool) {
      case "workspace_status":
        return await status(call, w, guard, o);
      case "workspace_log":
        return await log(call, w, guard, o);
      case "workspace_diff":
        return await diff(call, w, guard, o);
      case "read_file":
        return await file(call, w, guard, o);
    }
  } catch (e) {
    if (e instanceof DiffTimeout) return nothing(TOO_SLOW);
    throw e;
  }
}
