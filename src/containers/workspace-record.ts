import { createHash, randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runDiffAsync, pathsBaseOf, type PathsGit } from "../engine/diff.js";
import type { Engine } from "../engine/execute.js";
import { parseChanges, parseLog } from "../engine/workspace-parse.js";
import type { AsyncGitCall } from "../engine/local-git.js";
import { boundContainerGit, containerPathsGit } from "./run-git.js";
import {
  COMMIT_PATCH_BYTES, cutUtf8, DIFF_PATCH_BYTES, PATCH_FILE, RECORD_ENTRIES_MAX, readRecordedPatch, readWorkspaceRecord, WORKSPACE_RECORD_FILE, WORKSPACE_RECORD_VERSION, WorkspaceRecordSchema, type WorkspaceRecord,
} from "./workspace-record-read.js";

/**
 * The workspace record (#1473). While a run in a run container goes, the server asks the container for the facts about the workspace
 * (HEAD, branch, run diff, status, last commits, the commits' patch) after each step and once more before the container is stopped, and
 * writes them into the run folder, which the container does not mount. After the run, the run page, Ask Foundry and the evidence read
 * this record (workspace-record-read.ts): the server never runs git on a workspace the agent could write.
 *
 * Publication: the patch files are written first (their names carry a generation), then `workspace-record.json` is renamed into place
 * (it names the patch files and their sha256), then the patch files of the older generation are removed. A reader sees one whole
 * generation or none. A write that fails removes the old record: no record is better than an older HEAD that looks current.
 * A part that cannot be read is left out, never kept from an earlier capture.
 */

type Recording = Pick<Engine, "summary" | "container" | "signal" | "lost">;

/** For tests: the git calls and the paths-work git to use instead of the run container's. */
export interface RecordDeps {
  git?: AsyncGitCall;
  via?: PathsGit;
}

const PART_TIMEOUT_MS = 20_000;
const TEXT_MAX = 8_000_000;
const LOG_COUNT = 20;
/** The step name of the capture before the container stops. */
export const FINAL_CAPTURE = "(end of run)";

const sha256 = (data: string): string => createHash("sha256").update(data).digest("hex");
const chains = new WeakMap<object, Promise<void>>();

/** Reads one git call of the container as text; undefined when it did not end well. */
async function text(git: AsyncGitCall, args: string[], maxBytes = TEXT_MAX): Promise<string | undefined> {
  const r = await git(args, { timeoutMs: PART_TIMEOUT_MS, maxBytes });
  return r.code === 0 && !r.failed && !r.timedOut && !r.tooLarge ? r.stdout.toString("utf8") : undefined;
}

type Part<T> = T | undefined;
const attempt = async <T>(read: () => Promise<Part<T>>): Promise<Part<T>> => {
  try {
    return await read();
  } catch {
    return undefined;
  }
};

interface Captured {
  record: Omit<WorkspaceRecord, "diff" | "commits"> & { diff?: Omit<NonNullable<WorkspaceRecord["diff"]>, "file" | "sha256"> };
  diffPatch?: string;
  commits?: { base: string; final: string; patch?: string };
}

const OBJECT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The git of the run container, or what a test injects. Undefined when there is neither. */
function gitOf(engine: Recording, workdir: string, signal: AbortSignal | undefined, deps: RecordDeps): { git: AsyncGitCall; via: PathsGit } | undefined {
  const container = engine.container;
  const git = deps.git ?? (container ? boundContainerGit(container, workdir, signal) : undefined);
  const via = deps.via ?? (container ? containerPathsGit(container) : undefined);
  return git && via ? { git, via } : undefined;
}

async function capture(engine: Recording, stepId: string, runDir: string, workdir: string, deps: RecordDeps): Promise<Captured | undefined> {
  const signal = stepId === FINAL_CAPTURE ? undefined : engine.signal;
  const tools = gitOf(engine, workdir, signal, deps);
  if (!tools) return undefined;
  const { git, via } = tools;
  const base: Captured["record"] = { version: WORKSPACE_RECORD_VERSION, at: new Date().toISOString(), step: stepId.slice(0, 400) };
  const out: Captured = { record: base };
  try {
    lstatSync(join(workdir, ".git"));
  } catch {
    return out; // no repository yet: a record with no part in it
  }
  const head = await attempt(async () => {
    const h = (await text(git, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], 4096))?.trim();
    return h && OBJECT.test(h) ? h : undefined;
  });
  if (head) base.head = head;
  const ref = await attempt(async () => (await text(git, ["rev-parse", "--symbolic-full-name", "HEAD"], 4096))?.trim());
  if (ref?.startsWith("refs/heads/")) base.branch = ref.slice("refs/heads/".length);

  const diff = await attempt(() => runDiffAsync(engine.summary, { via, ...(signal ? { signal } : {}) }));
  if (diff?.base) {
    // the record keeps at most DIFF_PATCH_BYTES of UTF-8: a longer patch is cut at a character, and says so
    const kept = cutUtf8(diff.patch, DIFF_PATCH_BYTES);
    out.diffPatch = kept.text;
    base.diff = { base: diff.base, stat: diff.stat, truncated: diff.truncated || kept.cut };
  }

  const status = await attempt(async () => {
    const flags = ["--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty", "--name-status", "-z"];
    const staged = head ? await text(git, ["diff", "--cached", ...flags, head]) : await text(git, ["ls-files", "-z", "--cached"]);
    const unstaged = await text(git, ["diff", ...flags]);
    const untracked = await text(git, ["ls-files", "-z", "--others", "--exclude-standard"]);
    if (staged === undefined || unstaged === undefined || untracked === undefined) return undefined;
    const stagedList = head ? parseChanges(staged) : staged.split("\0").filter(Boolean).map((path) => ({ status: "A", path }));
    const found = { staged: stagedList, unstaged: parseChanges(unstaged), untracked: untracked.split("\0").filter(Boolean) };
    return Object.values(found).some((l) => l.length > RECORD_ENTRIES_MAX) ? undefined : found;
  });
  if (status) base.status = status;

  if (head) {
    const log = await attempt(async () => {
      const raw = await text(git, ["log", "--no-color", "--no-decorate", "--no-show-signature", "--no-mailmap", `--max-count=${LOG_COUNT}`, "--date=iso-strict", "--format=%h%x1f%ad%x1f%s%x1e", head]);
      return raw === undefined ? undefined : parseLog(raw);
    });
    if (log) base.log = log;
  } else base.log = [];

  const from = pathsBaseOf(engine.summary);
  if (from && head && OBJECT.test(from)) {
    const before = readWorkspaceRecord(runDir)?.commits;
    const reused = before && before.base === from && before.final === head ? readRecordedPatch(runDir, before.file, before.sha256, COMMIT_PATCH_BYTES) : undefined;
    // a patch over the limit is not kept at all (git's output is cut by `maxBytes`, and `text` then gives nothing)
    const patch = reused ?? (await attempt(() => text(git, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", from, head, "--"], COMMIT_PATCH_BYTES)));
    if (patch !== undefined) out.commits = { base: from, final: head, patch };
  }
  return out;
}

const tempName = (name: string): string => `${name}.tmp-${randomBytes(6).toString("hex")}`;

async function put(runDir: string, name: string, data: string): Promise<void> {
  const tmp = join(runDir, tempName(name));
  try {
    await writeFile(tmp, data, { mode: 0o600, flag: "wx" });
    await rename(tmp, join(runDir, name));
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

/** Removes the patch files (and leftovers of a write) that the published record does not name. Never rejects. */
async function sweep(runDir: string, keep: ReadonlySet<string>): Promise<void> {
  try {
    for (const name of await readdir(runDir)) {
      if (keep.has(name)) continue;
      if (PATCH_FILE.test(name) || (name.startsWith("workspace-record") && name.includes(".tmp-"))) await rm(join(runDir, name), { force: true });
    }
  } catch {
    // a file that stays is not named by the record, so nothing reads it
  }
}

async function nextGeneration(runDir: string): Promise<number> {
  let top = 0;
  for (const name of await readdir(runDir).catch(() => [] as string[])) {
    const n = /^workspace-record-(\d{1,12})\.diff$/.exec(name)?.[1];
    if (n) top = Math.max(top, Number.parseInt(n, 10));
  }
  return top + 1;
}

async function publish(runDir: string, got: Captured): Promise<void> {
  const files: [string, string][] = [];
  const record: Record<string, unknown> = { ...got.record };
  if (got.record.diff && got.diffPatch !== undefined) {
    const file = `workspace-record-${await nextGeneration(runDir)}.diff`;
    files.push([file, got.diffPatch]);
    record.diff = { ...got.record.diff, file, sha256: sha256(got.diffPatch) };
  } else delete record.diff;
  if (got.commits?.patch !== undefined) {
    const file = `workspace-record-${got.commits.base.slice(0, 16)}-${got.commits.final}.diff`;
    files.push([file, got.commits.patch]);
    record.commits = { base: got.commits.base, final: got.commits.final, file, sha256: sha256(got.commits.patch) };
  }
  const checked = WorkspaceRecordSchema.parse(record);
  const keep = new Set(files.map(([name]) => name));
  try {
    for (const [name, data] of files) await put(runDir, name, data);
    await put(runDir, WORKSPACE_RECORD_FILE, `${JSON.stringify(checked)}\n`);
  } catch (e) {
    await rm(join(runDir, WORKSPACE_RECORD_FILE), { force: true }).catch(() => undefined);
    await sweep(runDir, new Set());
    throw e;
  }
  await sweep(runDir, keep);
}

/**
 * Records the workspace of a run in a run container into its run folder. Calls of one run are chained, so two writes never overlap
 * (parallel children end at the same time). Never rejects. Writes nothing when the run has another owner now; a capture of a step
 * that ends while the run is cancelled writes nothing either (the capture before the container stops follows).
 */
export function recordWorkspace(engine: Recording, stepId: string, deps: RecordDeps = {}): Promise<void> {
  const run = async (): Promise<void> => {
    const { summary } = engine;
    if (!summary.workdir || engine.lost?.()) return;
    try {
      const got = await capture(engine, stepId, summary.runDir, summary.workdir, deps);
      if (!got || engine.lost?.()) return;
      if (stepId !== FINAL_CAPTURE && engine.signal?.aborted) return;
      await publish(summary.runDir, got);
    } catch {
      // never fails a step; an older record must not look current, so it goes
      await rm(join(summary.runDir, WORKSPACE_RECORD_FILE), { force: true }).catch(() => undefined);
      await sweep(summary.runDir, new Set());
    }
  };
  const next = (chains.get(engine) ?? Promise.resolve()).then(run);
  chains.set(engine, next);
  return next;
}
