import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { Config } from "../config.js";
import { ranInContainer } from "../containers/workspace-record-read.js";
import { factoryHome } from "../flow/load.js";
import { guardExcerpt, type GuardOptions } from "../help/guard.js";
import type { FixKind } from "../help/workspace-commands.js";
import { isSecretName, patchSections } from "../help/workspace-paths.js";
import { runProcess } from "../steps/process.js";
import { cleanEnv, SAFE_OPTIONS } from "./diff.js";
import { evaluationLimits } from "./eval-limits.js";
import { heldWorkspace, noMachineSignIn } from "./isolation.js";
import { sandboxAvailable, sandboxHomeEnv, stepProfile, stepSandboxPaths } from "./os-sandbox.js";
import { shortEnv } from "./short-env.js";
import type { RunSummary } from "./state.js";
import { compareCodeUnits } from "../code-unit-order.js";

/**
 * Runs the approved commands of `workspace-fix` (#951): in the same OS sandbox as a step of a user's run, always (also
 * for an admin's run), without any sign-in, and with no network except for a package install. A dry check runs them
 * on a throwaway copy of the workspace; the sandbox of the copy cannot read or write the real one.
 */

export const COMMAND_TIMEOUT_MS = 5 * 60_000;
export const FIX_TIMEOUT_MS = 10 * 60_000;
/** The most characters of output kept per command, and of the diff. */
export const OUTPUT_KEEP = 3000;
export const DIFF_KEEP = 8000;
export const CHANGED_MAX = 200;

export const FIX_REFUSALS = {
  team: "Ask Foundry cannot fix the workspace of a run of a team's workspace yet.",
  folder: "This run does not work in a copy of its own, so Ask Foundry does not change its workspace.",
  container: "This run worked in a run container, so Ask Foundry does not change its workspace.",
  missing: "The workspace of this run is no longer there.",
  sandbox: "This computer cannot hold the commands in a sandbox, so Ask Foundry does not run them.",
} as const;

/** Why the workspace of the run cannot be fixed; undefined when it can. Only a clone inside the run's own folder. */
export function fixRefusal(run: RunSummary, available: () => boolean = sandboxAvailable): string | undefined {
  // the agent could write that workspace, and a fix would run git and commands on it from the server (#1473)
  if (ranInContainer(run)) return FIX_REFUSALS.container;
  if (heldWorkspace(run.workspace)) return FIX_REFUSALS.team;
  if (run.flowDef?.workspace === "inplace" || run.flowDef?.workspace === "worktree") return FIX_REFUSALS.folder;
  if (!run.workdir || !existsSync(run.workdir)) return FIX_REFUSALS.missing;
  try {
    const root = realpathSync(run.runDir);
    // a `.git` that is a file or a link leads to another repository: a git command would change that one
    if (!realpathSync(run.workdir).startsWith(root + sep) || !lstatSync(join(run.workdir, ".git")).isDirectory()) return FIX_REFUSALS.folder;
  } catch {
    return FIX_REFUSALS.folder;
  }
  return available() ? undefined : FIX_REFUSALS.sandbox;
}

// ---- what the workspace holds ---------------------------------------------------------------------------

function git(cwd: string, args: string[], env: Record<string, string> = {}, extra: string[] = []): Promise<string> {
  const options = [...SAFE_OPTIONS, ...extra, "-c", "protocol.allow=never"];
  return new Promise((done, fail) => {
    execFile("git", [...options, ...args], { cwd, encoding: "utf8", maxBuffer: 50_000_000, timeout: 60_000, killSignal: "SIGKILL", env: cleanEnv({ ...env, GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" }) }, (e, stdout) => (e ? fail(e) : done(stdout)));
  });
}

export interface Snapshot {
  /** What the index holds, by path. */
  index: Map<string, string>;
  /** What the files of the work tree hold, by path (ignored files are not in it). */
  files: Map<string, string>;
  /** The tree of the files, for a diff. */
  tree: string;
  /** One hash of all of it, with HEAD and the repository's settings. */
  digest: string;
}

const entries = (out: string): Map<string, string> => {
  const map = new Map<string, string>();
  for (const record of out.split("\0").filter(Boolean)) {
    const tab = record.indexOf("\t");
    const path = record.slice(tab + 1);
    // an unmerged path has more than one entry
    map.set(path, `${map.get(path) ?? ""}${record.slice(0, tab)};`);
  }
  return map;
};

export interface Watcher {
  take(): Promise<Snapshot>;
  diff(before: Snapshot, after: Snapshot): Promise<string>;
  close(): Promise<void>;
}

/**
 * Looks at a workspace through a private git folder that borrows its objects, so no setting, hook, filter or monitor
 * of the workspace is read or run and its own index is not touched.
 */
export async function watchWorkspace(dir: string): Promise<Watcher> {
  const format = (await git(dir, ["rev-parse", "--show-object-format"])).trim();
  if (format !== "sha1" && format !== "sha256") throw new Error("unknown object format");
  const objects = resolve(dir, (await git(dir, ["rev-parse", "--git-path", "objects"])).trim());
  const tmp = await mkdtemp(join(tmpdir(), "factory-fix-"));
  const priv = join(tmp, "git");
  await git(tmp, ["init", "--quiet", "--bare", "--template=", `--object-format=${format}`, priv]);
  await mkdir(join(priv, "objects", "info"), { recursive: true });
  await writeFile(join(priv, "objects", "info", "alternates"), `${objects}\n`);
  const index = join(priv, "index");
  const env = { GIT_DIR: priv, GIT_WORK_TREE: dir, GIT_INDEX_FILE: index };
  const read = (file: string): Promise<string> => readFile(join(dir, ".git", file), "utf8").catch(() => "");
  return {
    async take() {
      const own = join(dir, ".git", "index");
      await rm(index, { force: true });
      // the copy keeps the time of the index, rounded down, so a change made in the same moment is still seen
      const written = await stat(own).then((s) => Math.floor(s.mtimeMs / 1000), () => undefined);
      if (written !== undefined) {
        await copyFile(own, index);
        await utimes(index, written, written);
      }
      const staged = await git(dir, ["ls-files", "-s", "-z"], env);
      const excludes = join(dir, ".git", "info", "exclude");
      const extra = existsSync(excludes) ? ["-c", `core.excludesFile=${excludes}`] : [];
      await git(dir, ["add", "-A"], env, extra);
      const files = await git(dir, ["ls-files", "-s", "-z"], env);
      const tree = (await git(dir, ["write-tree"], env)).trim();
      const head = await git(dir, ["rev-parse", "--verify", "--quiet", "HEAD"]).catch(() => "");
      const digest = createHash("sha256").update(JSON.stringify([head, await read("HEAD"), await read("config"), await read("MERGE_HEAD"), staged, files])).digest("hex");
      return { index: entries(staged), files: entries(files), tree, digest };
    },
    diff: (before, after) => git(dir, ["diff-tree", "-p", "-r", "--no-ext-diff", "--no-textconv", "--no-color", before.tree, after.tree], env),
    close: () => rm(tmp, { recursive: true, force: true }).catch(() => undefined),
  };
}

const oneLine = (s: string): string => s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").slice(0, 200);

/** The files that differ between two snapshots, as lines a person reads, in a fixed order. */
export function changedFiles(before: Snapshot, after: Snapshot): string[] {
  const out: string[] = [];
  const compare = (a: Map<string, string>, b: Map<string, string>, word: (path: string) => string) => {
    for (const path of new Set([...a.keys(), ...b.keys()])) if (a.get(path) !== b.get(path)) out.push(word(path));
  };
  compare(before.files, after.files, (p) => `${!before.files.has(p) ? "new" : !after.files.has(p) ? "deleted" : "changed"}: ${oneLine(p)}`);
  compare(before.index, after.index, (p) => `staged: ${oneLine(p)}`);
  return out.sort(compareCodeUnits);
}

/** The diff without files that may hold a secret by their name, with secrets taken out, cut to fit. */
export function shownDiff(patch: string, guard: GuardOptions, keep = DIFF_KEEP): string {
  const safe = patchSections(patch).filter((s) => s.known && ![s.oldPath, s.newPath].some((p) => p !== undefined && isSecretName(p)));
  const text = safe.map((s) => s.text).join("");
  return shownText(text, guard, keep);
}

/** Output of a command with secrets taken out, its end kept. A text that cannot be checked is not shown. */
export function shownText(text: string, guard: GuardOptions, keep = OUTPUT_KEEP): string {
  try {
    const g = guardExcerpt(text.slice(-100_000), guard);
    return g.withheld ? "(held back: it cannot be shown safely)" : g.text.length > keep ? `… ${g.text.slice(-keep)}` : g.text;
  } catch {
    return "(held back: it cannot be shown safely)";
  }
}

// ---- running the commands ---------------------------------------------------------------------------------

export interface FixCommand {
  words: string[];
  kind: FixKind;
}

export interface Spawn {
  program: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  profile: string;
  logFile: string;
  timeoutMs: number;
}

export type Runner = (s: Spawn) => Promise<{ ok: boolean; output: string }>;

/** Runs one program (no shell) inside the sandbox; its whole process group is stopped when it ends. */
export const sandboxRunner =
  (priority?: Config["governor"]["priority"]): Runner =>
  async (s) => {
    const r = await runProcess(s.program, s.args, {
      cwd: s.cwd,
      env: s.env,
      cleanEnv: true,
      sandboxProfile: s.profile,
      ownGroup: true,
      groupKill: true,
      timeoutMs: s.timeoutMs,
      logFile: s.logFile,
      keep: { stdout: 100_000, stderr: 100_000 },
      ...(priority ? { priority } : {}),
    });
    const output = [r.stdout, r.stderr].filter(Boolean).join("\n");
    return { ok: r.exitCode === 0 && !r.timedOut && !r.aborted, output: r.timedOut ? `${output}\n(stopped: it took too long)` : output };
  };

const absoluteDirs = (): string[] => (process.env.PATH ?? "").split(delimiter).filter((d) => d && isAbsolute(d));

const under = (dir: string, root: string): boolean => dir === root || dir.startsWith(root + sep);

/**
 * The PATH inside the sandbox: folders it cannot read are left out. The search for a program (`sh` of a script, say)
 * stops at a folder the sandbox refuses, so one such entry would break every script.
 */
export function sandboxPath(config: Pick<Config, "sandbox">, dirs: readonly string[] = absoluteDirs()): string[] {
  const open = [dirname(process.execPath), ...config.sandbox.user_read.filter((p) => isAbsolute(p))];
  return dirs.filter((d) => open.some((o) => under(d, o)) || !(under(d, homedir()) || under(d, tmpdir())));
}

/** Where the program is: looked up in the absolute folders of the server's PATH only, never in the workspace. */
function programPath(name: string): string {
  if (name.startsWith("./")) return name;
  return absoluteDirs().map((d) => join(d, name)).find((f) => existsSync(f)) ?? name;
}

/** The sandbox profile of one command. `box` is the only folder it may write; only an install reaches the network. */
export function fixProfile(box: string, kind: FixKind, config: Config, gh: string): string {
  const paths = stepSandboxPaths({ runDir: box, learnings: join(box, "tmp", "learnings.md"), ghDir: gh, userRead: config.sandbox.user_read, lockDir: join(box, "tmp", "locks") });
  // bubblewrap has no port rules: an install on Linux has the open network, every other command none
  const outbound = kind !== "install" ? [] : evaluationLimits() ? paths.outbound : process.platform === "linux" ? undefined : ["*:443"];
  return stepProfile({ ...paths, outbound });
}

/** The environment of a command: the short one of a step, without any sign-in, key, data folder or admin pass list. */
function fixEnv(box: string, config: Config): Record<string, string> {
  const home = sandboxHomeEnv(box);
  const gh = join(box, "tmp", "gh");
  mkdirSync(gh, { recursive: true });
  const env = shortEnv({ ...noMachineSignIn(config, gh), ...home, CI: "1", NO_COLOR: "1", PATH: sandboxPath(config).join(delimiter) }, { ...config, step_env: { ...config.step_env, pass: [], agent_pass: [] } });
  for (const name of Object.keys(env)) if (/^(FACTORY|SCF)_/.test(name)) delete env[name];
  return env;
}

export interface Ran {
  words: string[];
  ok: boolean;
  output: string;
}

/** Runs the commands one after another and stops at the first one that fails. */
export async function runFix(o: { commands: readonly FixCommand[]; box: string; cwd: string; logs: string; config: Config; runner?: Runner }): Promise<Ran[]> {
  const runner = o.runner ?? sandboxRunner(o.config.governor.priority);
  const env = fixEnv(o.box, o.config);
  const end = Date.now() + FIX_TIMEOUT_MS;
  const ran: Ran[] = [];
  for (const [i, c] of o.commands.entries()) {
    const left = end - Date.now();
    if (left <= 0) {
      ran.push({ words: c.words, ok: false, output: "not started: the fix took too long" });
      break;
    }
    const [name, ...args] = c.words;
    // no hook, monitor or glob of the workspace takes part in a git command
    const hardened = name === "git" ? ["--literal-pathspecs", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "--no-pager", ...args] : args;
    const r = await runner({ program: programPath(name!), args: hardened, cwd: o.cwd, env, profile: fixProfile(o.box, c.kind, o.config, env.GH_CONFIG_DIR!), logFile: join(o.logs, `fix-${i + 1}.log`), timeoutMs: Math.min(left, COMMAND_TIMEOUT_MS) }).catch((e: unknown) => ({ ok: false, output: `could not be started (${e instanceof Error ? e.name : "error"})` }));
    ran.push({ words: c.words, ok: r.ok, output: r.output });
    if (!r.ok) break;
  }
  return ran;
}

export interface DryCheck {
  ran: Ran[];
  ok: boolean;
  files: string[];
  diff: string;
}

/** A copy that a stopped server left behind is removed an hour later, at the next check. */
async function removeOldChecks(root: string): Promise<void> {
  for (const name of await readdir(root).catch(() => [] as string[])) {
    const path = join(root, name);
    const age = await stat(path).then((s) => Date.now() - s.mtimeMs, () => 0);
    if (age > 60 * 60_000) await rm(path, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Runs the commands on a throwaway copy of the workspace and says what changed there. The copy is removed. */
export async function dryCheck(o: { workdir: string; commands: readonly FixCommand[]; config: Config; guard: GuardOptions; runner?: Runner }): Promise<DryCheck> {
  const root = join(process.env.FACTORY_HOME ?? factoryHome(), "ws-fix");
  mkdirSync(root, { recursive: true });
  await removeOldChecks(root);
  const scratch = await mkdtemp(join(root, "check-"));
  try {
    // the box is all the commands may write; their logs lie beside it, so no link planted in it is written through
    const box = join(scratch, "box");
    const logs = join(scratch, "logs");
    const copy = join(box, "workspace");
    await mkdir(box);
    await mkdir(logs);
    await cp(o.workdir, copy, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, mode: constants.COPYFILE_FICLONE });
    const watcher = await watchWorkspace(copy);
    try {
      const before = await watcher.take();
      const ran = await runFix({ commands: o.commands, box, cwd: copy, logs, config: o.config, runner: o.runner });
      // a command that turned `.git` into a link or a file is not looked at
      if (!lstatSync(join(copy, ".git")).isDirectory()) throw new Error("the commands replaced the .git folder");
      const after = await watcher.take();
      return { ran, ok: ran.every((r) => r.ok) && ran.length === o.commands.length, files: changedFiles(before, after), diff: shownDiff(await watcher.diff(before, after), o.guard) };
    } finally {
      await watcher.close();
    }
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}
