// A PATH for the child processes of a test: a git that works first, then node's folder, then the rest (#2091).
// Node's folder can hold a `git` that cannot run (for example an old Intel Homebrew git); it must not win.
// Trust: PATH is the test process's own PATH (set by the developer or CI), never input from a test run or a repository.
import { spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { testTempFolder } from "./test-temp.js";

/** What `findWorkingGit` asks the machine: a fake of it lets the selection be tested without processes or files. */
export interface ToolProbe {
  /** Is there an executable file here? */
  executable(file: string): boolean;
  /** Runs `file` with `args`. `error` is set when it could not start or timed out. */
  run(file: string, args: string[]): { error: string | undefined; status: number | null };
}

const PROBES: string[][] = [
  ["--version"],
  // a diff in a folder outside any workspace: a read-only gate (a step of an agent has one first on its PATH) refuses it with exit 126
  ["diff", "--no-index", "--quiet", "--", "/dev/null", "/dev/null"],
];

const realProbe: ToolProbe = {
  executable(file) {
    try {
      accessSync(file, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
  run(file, args) {
    const r = spawnSync(file, args, { encoding: "utf8", timeout: 10_000, cwd: tmpdir() });
    return { error: r.error?.message, status: r.status };
  },
};

/** The reason this git does not work, or undefined when every probe passes. */
function checkGit(candidate: string, probe: ToolProbe): string | undefined {
  for (const args of PROBES) {
    const r = probe.run(candidate, args);
    if (r.error !== undefined) return r.error;
    if (r.status !== 0) return `${args[0] ?? ""} exit ${String(r.status)}`;
  }
  return undefined;
}

/** The first `git` on `path` that works, as an absolute path. Throws when none does. */
export function findWorkingGit(path: string = process.env.PATH ?? "", probe: ToolProbe = realProbe): string {
  const tried: string[] = [];
  for (const dir of path.split(delimiter)) {
    if (dir === "") continue;
    const candidate = resolve(dir, "git");
    if (!probe.executable(candidate)) continue;
    const why = checkGit(candidate, probe);
    if (why === undefined) return candidate;
    tried.push(`${candidate} (${why})`);
  }
  throw new Error(`no working git on PATH: ${tried.length > 0 ? tried.join(", ") : "none found"}`);
}

let realGitPath: string | undefined;
let gitDir: string | undefined;

/** The working git of this machine, found once per process. */
export function realGit(): string {
  realGitPath ??= findWorkingGit();
  return realGitPath;
}

/** A folder that holds only a `git` that runs the working git. */
export function gitFirstDir(): string {
  if (gitDir === undefined) {
    const git = realGit();
    if (git.includes("'") || git.includes("\n")) throw new Error(`git path cannot be quoted safely: ${git}`);
    const dir = testTempFolder("tools-");
    const file = join(dir, "git");
    writeFileSync(file, `#!/bin/sh\nexec '${git}' "$@"\n`);
    chmodSync(file, 0o755);
    gitDir = dir;
  }
  return gitDir;
}

/** `front` folders, the working git, node's folder, then `rest`. */
export function toolPath(rest: string, ...front: string[]): string {
  return [...front, gitFirstDir(), dirname(process.execPath), rest].filter(Boolean).join(delimiter);
}
