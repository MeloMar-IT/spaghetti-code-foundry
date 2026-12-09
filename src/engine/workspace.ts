import { execFileSync } from "node:child_process";
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { cleanEnv } from "./diff.js";

export interface Workspace {
  workdir: string;
  branch?: string;
}

// no hook and no monitor of the repository runs
const SAFE_OPTIONS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

function git(cwd: string, args: string[]): string {
  return execFileSync("git", [...SAFE_OPTIONS, ...args], { cwd, encoding: "utf8", env: cleanEnv(), stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A file the queue puts into the workspace of a run (e.g. the pictures of a change request): `name` is `dir/file.ext`, `from` an absolute file. */
export interface RunInputFile {
  name: string;
  from: string;
}

/** The fixed reason of a run whose input files could not be copied. */
export const INPUT_FILES_MISSING = "INPUT_FILES_MISSING";
const INPUT_NAME = /^[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\.[a-z0-9]{1,5}$/;

/** Copies the files into the workdir. Any problem throws Error(INPUT_FILES_MISSING). */
export function copyInputFiles(workdir: string, files: readonly RunInputFile[]): void {
  try {
    for (const f of files) {
      if (!INPUT_NAME.test(f.name) || !isAbsolute(f.from) || !lstatSync(f.from).isFile()) throw new Error("bad input file");
      const to = join(workdir, f.name);
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(f.from, to, constants.COPYFILE_EXCL);
    }
  } catch {
    throw new Error(INPUT_FILES_MISSING);
  }
}

/** Removes `pictures/` from each workdir that exists. Never throws. */
export function removeRunPictureCopies(workdirs: readonly string[]): void {
  for (const w of workdirs) {
    try {
      if (existsSync(w)) rmSync(join(w, "pictures"), { recursive: true, force: true });
    } catch {
      // best effort: the copy goes with the workdir
    }
  }
}

export function repoRoot(dir: string): string | undefined {
  try {
    return git(dir, ["rev-parse", "--show-toplevel"]);
  } catch {
    return undefined;
  }
}

export function prepareWorkspace(
  mode: "worktree" | "inplace" | "empty",
  repo: string,
  runDir: string,
  runId: string,
): Workspace {
  if (mode === "inplace") return { workdir: repo };
  if (mode === "empty") {
    const workdir = join(runDir, "workspace");
    mkdirSync(workdir, { recursive: true });
    return { workdir };
  }

  const root = repoRoot(repo);
  if (!root) throw new Error(`workspace "worktree" needs a git repository, but ${repo} is not one`);
  try {
    git(root, ["rev-parse", "--verify", "HEAD"]);
  } catch {
    throw new Error(`workspace "worktree" needs at least one commit in ${root}`);
  }
  const branch = `factory/${runId}`;
  const workdir = join(runDir, "workspace");
  git(root, ["worktree", "add", "-b", branch, workdir, "HEAD"]);
  return { workdir, branch };
}

/**
 * Makes the `workspace/` folder of a run again after the clean-up removed it (see workspace-cleanup.ts). An empty
 * workspace is an empty folder: the clone steps of the flow clone again, because there is no `.git`. A worktree is added
 * again on the run's branch (the branch was kept). Returns true when the folder was made. False: the folder is there, or
 * the run's workspace is not its own `workspace/` folder (then the caller keeps its old error). Throws when a worktree
 * cannot be made.
 */
export function restoreWorkspace(s: { workdir?: string; runDir: string; branch?: string; repo?: string; flowDef?: { workspace?: string } }): boolean {
  if (!s.workdir || existsSync(s.workdir) || resolve(s.workdir) !== resolve(join(s.runDir, "workspace"))) return false;
  const root = s.flowDef?.workspace === "worktree" && s.branch && s.repo ? repoRoot(s.repo) : undefined;
  if (!root) {
    mkdirSync(s.workdir, { recursive: true });
    return true;
  }
  try {
    git(root, ["worktree", "prune"]);
    git(root, ["worktree", "add", s.workdir, s.branch!]);
  } catch (e) {
    throw new Error(`the run's workspace was removed and could not be made again: ${(e as Error).message.split("\n")[0]}`);
  }
  return true;
}

/** The first step of the flow, at or before `from`, that clones the repository (a shell step with `git clone` or `gh repo clone`). */
export function cloneStepBefore(steps: readonly { id: string; type?: string; run?: unknown }[], from: string): string | undefined {
  const end = steps.findIndex((s) => s.id === from);
  if (end < 0) return undefined;
  return steps.slice(0, end + 1).find((s) => s.type === "shell" && typeof s.run === "string" && /\b(git clone|gh repo clone)\b/.test(s.run))?.id;
}
