import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, lstatSync, opendirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { githubKey } from "./auth/repo-url.js";
import type { WatcherConfig } from "./config.js";
import { factoryHome } from "./flow/load.js";
import type { UpdateStep } from "./self-update-state.js";

const ANSI =/\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const FAIL = /^\s*FAIL\s+(?:\|[^|\s]+\|\s+|[\w-]+\s{2,})?(\S+\.(?:test|spec)\.\w+ > .+)$/;
// A × line may hold a bare test name, so the `word  ` form of a project label counts only before a test file.
const CROSS = /^\s*[×✗]\s+(?:\|[^|\s]+\|\s+|[\w-]+\s{2,}(?=\S+\.(?:test|spec)\.\w+))?(?!\s)(.+?)(?<!\s)(?:\s+\d+\s?ms)?(?:\s+\(retry x\d+\))?\s*$/;

/** The names of the failing tests in the output of a vitest run: " FAIL  file > name" and "×" lines, with or without a project label (not part of the name). At most 20; [] when none. */
export function failingTests(output: string): string[] {
  const lines = output.replace(ANSI, "").split("\n");
  const fails = new Set<string>();
  for (const l of lines) {
    const m = FAIL.exec(l);
    if (m?.[1]) fails.add(m[1].trim());
  }
  const all = new Set(fails);
  for (const l of lines) {
    const name = CROSS.exec(l)?.[1]?.trim();
    if (!name) continue;
    // vitest prints the same test in both forms
    if ([...fails].some((f) => f === name || f.endsWith(` > ${name}`))) continue;
    all.add(name);
  }
  return [...all].slice(0, 20);
}

/** A test file name that is safe to pass to a command: no shell characters, relative, no "..", never read as an option. */
const SAFE_FILE = /^[\w./-]+\.(?:test|spec)\.\w+$/;
export const safeTestFile = (file: unknown): file is string =>
  typeof file === "string" && file.length <= 200 && SAFE_FILE.test(file) && !file.includes("..") && !/^[/-]/.test(file);

/** " FAIL  file > name", or " FAIL  file [ file ]" for a file that did not load, with or without a project label. */
const FAIL_FILE = /^\s*FAIL\s+(?:\|[^|\s]+\|\s+|[\w-]+\s{2,})?(\S+\.(?:test|spec)\.\w+)(?=\s+(?:>|\[)|\s*$)/;

const plainLines = (output: string): string[] => output.replace(ANSI, "").split("\n").map((l) => l.replace(/\r$/, ""));

/** The distinct safe test files that have a FAIL line. */
export function failingFiles(output: string): string[] {
  const out = new Set<string>();
  for (const l of plainLines(output)) {
    const file = FAIL_FILE.exec(l)?.[1];
    if (safeTestFile(file)) out.add(file);
  }
  return [...out];
}

/** The number in vitest's last "Test Files  N failed" summary line; undefined when there is none. */
export function failedFileCount(output: string): number | undefined {
  let n: number | undefined;
  for (const l of plainLines(output)) {
    const m = /^\s*Test Files\s+(\d+) failed\b/.exec(l);
    if (m) n = Number(m[1]);
  }
  return n;
}

/** True when vitest's summary counts errors outside any test ("Errors  1 error"). */
export const hasUnhandledErrors = (output: string): boolean => plainLines(output).some((l) => /^\s*Errors\s+\d+ errors?\b/.test(l));

/** For each FAIL block of `file`: its FAIL line and the first line of its error. At most `max` lines. */
export function failureLines(output: string, file: string, max = 5): string[] {
  const out = new Set<string>();
  let mine = false;
  for (const l of plainLines(output)) {
    const other = FAIL_FILE.exec(l)?.[1];
    if (other !== undefined) {
      if (other === file) {
        out.add(l.trim().slice(0, 300));
        mine = true;
      }
      continue;
    }
    if (!mine || !l.trim()) continue;
    if (!/^\s*⎯/.test(l)) out.add(l.trim().slice(0, 300));
    mine = false;
  }
  return [...out].slice(0, max);
}

/** The output of the last attempt of a run under the silence watchdog: what follows its "run once more" line, without start marks. */
export function lastAttempt(output: string): string {
  const again = [...output.matchAll(/^test-silence: no output for .*run once more\r?$/gm)].at(-1);
  const tail = again ? output.slice(again.index + again[0].length).replace(/^\n/, "") : output;
  return tail.replace(/^scf-tests-start-[0-9a-f]{16}(?:\n|$)/gm, "");
}

/** True when the silence watchdog finally stopped the tests. */
export const hung = (output: string): boolean => /^test-silence: stopped\b/m.test(output);

const MAX_LINE = 4_096;
const MAX_NAME = 300;
const MAX_FILES = 10_000;
/** A finished test file in vitest's output: "✓ file", "× file > test", "❯ file (…)", with or without a project label. */
const FILE_LINE = /^\s*[✓✔×✗↓❯]\s+(?:\|[^|\s]+\|\s+|[\w-]+\s{2,})?(\S+\.(?:test|spec)\.\w+)(?:\s|$)/;
/** A string of its own: a slice would keep the whole piece it was cut from in memory. */
const copy = (s: string) => Buffer.from(s, "utf8").toString("utf8");

/**
 * Counts the test files a vitest run has finished, from its stdout in pieces. Memory is bounded: a line over 4,096 characters
 * and a name over 300 are skipped. After more than 10,000 files `done()` is undefined for good.
 */
export function testProgress(): { push(piece: string): void; done(): number | undefined } {
  const files = new Set<string>();
  let tail = "";
  let skipping = false;
  let over = false;
  const take = (line: string) => {
    const name = FILE_LINE.exec(line.replace(ANSI, ""))?.[1];
    if (!name || name.length > MAX_NAME || files.has(name)) return;
    if (files.size >= MAX_FILES) {
      over = true;
      files.clear();
    } else files.add(copy(name));
  };
  return {
    push(piece) {
      let from = 0;
      while (!over && from < piece.length) {
        const i = piece.indexOf("\n", from);
        const end = i < 0 ? piece.length : i;
        if (!skipping) {
          if (tail.length + (end - from) > MAX_LINE) {
            skipping = true;
            tail = "";
          } else tail += piece.slice(from, end);
        }
        if (i < 0) break;
        if (!skipping) take(tail);
        tail = "";
        skipping = false;
        from = i + 1;
      }
      tail = over ? "" : copy(tail);
    },
    done: () => (over ? undefined : files.size),
  };
}

/** The number of `.test.ts` files under `dir`/tests. Undefined when there are none, on an error, or past 10,000 entries. Never throws. */
export function countTestFiles(dir: string): number | undefined {
  try {
    const root = join(dir, "tests");
    if (!lstatSync(root).isDirectory()) return undefined;
    const todo = [root];
    let entries = 0;
    let found = 0;
    for (let folder = todo.pop(); folder !== undefined; folder = todo.pop()) {
      const open = opendirSync(folder);
      try {
        for (let e = open.readSync(); e; e = open.readSync()) {
          if (++entries > MAX_FILES) return undefined;
          if (e.isDirectory()) {
            if (e.name !== "node_modules") todo.push(join(folder, e.name));
          } else if (e.isFile() && e.name.endsWith(".test.ts")) found++;
        }
      } finally {
        open.closeSync();
      }
    }
    return found || undefined;
  } catch {
    return undefined;
  }
}

/** Removes the first line that is exactly `mark` from a stream that comes in pieces. Holds back only a tail that could still be the start of the mark. */
export function markFinder(mark: string): { push(piece: string): string; found(): boolean; rest(): string } {
  const needle = `${mark}\n`;
  let held = "";
  let done = false;
  let lineStart = true;
  return {
    push(piece) {
      if (done) return piece;
      const atStart = held ? true : lineStart;
      const s = held + piece;
      held = "";
      let from = 0;
      for (;;) {
        const i = s.indexOf(needle, from);
        if (i < 0) break;
        if (i === 0 ? atStart : s[i - 1] === "\n") {
          done = true;
          return s.slice(0, i) + s.slice(i + needle.length);
        }
        from = i + 1;
      }
      const last = s.lastIndexOf("\n");
      const tail = s.slice(last + 1);
      let out = s;
      if ((last >= 0 || atStart) && tail.length > 0 && tail.length < needle.length && needle.startsWith(tail)) {
        held = tail;
        out = s.slice(0, last + 1);
      }
      if (out) lineStart = out.endsWith("\n");
      return out;
    },
    found: () => done,
    rest() {
      const h = held;
      held = "";
      return h;
    },
  };
}

/**
 * The folder (next to `runs/`) of the records of passed tests. The number goes up when what a record promises changes: since
 * 2, container tests that were skipped never count as passed, so the records in the old `tested/` are not read any more.
 */
export const TESTED_DIR = "tested-v2";

/** The folder of the release records the self-update reads: next to self-update.json in the data folder. Steps get it as FACTORY_TESTED_DIR. */
export function testedDir(): string {
  return join(process.env.FACTORY_HOME ?? factoryHome(), TESTED_DIR);
}

/** The key of a test record: as the flows compute it, `printf '%s\n%s\n' tree cmd | shasum -a 256 | cut -c1-64`. */
export function testedKey(tree: string, cmd: string): string {
  return createHash("sha256").update(`${tree}\n${cmd}\n`).digest("hex");
}

const RECORD = /^run ([A-Za-z0-9_-]{1,64}), (\d{4}-\d\d-\d\dT\d\d:\d\dZ), tree ([0-9a-f]{40})\n?$/;

/** "run <id>, <time>" when the release check recorded a pass of `cmd` on `tree` in `dir`; else undefined. Never throws. */
export function passedBefore(dir: string, tree: string, cmd: string): string | undefined {
  try {
    if (!/^[0-9a-f]{40}$/.test(tree) || cmd === "") return undefined;
    const p = join(dir, testedKey(tree, cmd));
    const st = lstatSync(p); // a symlink or a folder is not a record
    if (!st.isFile() || st.size > 200) return undefined;
    const m = RECORD.exec(readFileSync(p, "utf8"));
    if (!m || m[3] !== tree) return undefined;
    return `run ${m[1]}, ${m[2]}`;
  } catch {
    return undefined;
  }
}

/** What tools/detect-commands of the running version prints for `test` in `cwd`; undefined when nothing, more than one line, an error or a timeout. Never throws. */
export function detectTestCmd(cwd: string, tool = fileURLToPath(new URL("../tools/detect-commands", import.meta.url))): Promise<string | undefined> {
  return new Promise((resolve) => {
    try {
      execFile("sh", [tool, "test"], { cwd, timeout: 10_000, maxBuffer: 10_000, env: { PATH: process.env.PATH ?? "" } }, (err, stdout) => {
        if (err) return resolve(undefined);
        const out = String(stdout).replace(/\n$/, "");
        resolve(out === "" || /[\r\n]/.test(out) ? undefined : out);
      });
    } catch {
      resolve(undefined);
    }
  });
}

const SAFE_PART = /^[A-Za-z0-9_.\/:=@%+-]+$/;

/** The step's own command as shell text; undefined when a part of it is not plain text. */
function stepText(step: UpdateStep): string | undefined {
  const parts = [step.cmd, ...step.args];
  return parts.every((p) => SAFE_PART.test(p)) ? parts.join(" ") : undefined;
}

/** The commands of the updater's own test step: alone and after "npm ci && ". None for an unsafe step. */
export function updaterCmds(step: UpdateStep): string[] {
  const base = stepText(step);
  return base === undefined ? [] : [base, `npm ci && ${base}`];
}

/** True only when `cmd` is the step's own command, alone or after "npm ci && ". */
export function sameTests(step: UpdateStep | undefined, cmd: string | undefined): boolean {
  return !!step && !!cmd && updaterCmds(step).includes(cmd);
}

/** What a configured test command may run next to the step's own command. */
const BESIDE_TESTS = [/^npm ci( --[a-z][a-z-]*)*$/, /^npm install( --[a-z][a-z-]*)*$/, /^npm run build$/];
const MAX_PARTS = 4;

export type Judgement = { ok: true } | { ok: false; why: string };

/**
 * May a pass of `cmd` stand for the self-update's own test step? Yes for that step, alone or after "npm ci && ". Else only for
 * a configured test command (`project`) that runs the step's command unchanged, exactly once, joined with " && " to nothing but
 * an install or a build. Never throws.
 */
export function judgeTestCmd(step: UpdateStep | undefined, cmd: string | undefined, project: readonly string[]): Judgement {
  const no = (why: string): Judgement => ({ ok: false, why });
  if (!step || !cmd) return no("no test command");
  if (sameTests(step, cmd)) return { ok: true };
  if (!project.includes(cmd)) return no("not the updater's test step nor the project's test command");
  const base = stepText(step);
  const parts = cmd.split(" && ");
  const full = base !== undefined && parts.length <= MAX_PARTS && parts.filter((p) => p === base).length === 1
    && parts.every((p) => p === base || BESIDE_TESTS.some((r) => r.test(p)));
  return full ? { ok: true } : no("it does not run the full test suite");
}

/** The tests of the short check: they start the CLI, read the settings and answer the health check. Only files that exist in the commit run. */
export const SMOKE_TESTS: readonly string[] = ["tests/health.test.ts", "tests/cli.test.ts", "tests/config-save.test.ts", "tests/self-update-start.test.ts"];

/**
 * The step of the short check: the project's own vitest on `SMOKE_TESTS`, with the time limit and environment of the test step (at most 10 minutes).
 * Undefined when the commit has no vitest or none of the files: the build is then the check.
 */
export function smokeStep(step: UpdateStep, dir: string): UpdateStep | undefined {
  const vitest = join(dir, "node_modules", ".bin", "vitest");
  const files = SMOKE_TESTS.filter((f) => existsSync(join(dir, f)));
  if (!files.length || !existsSync(vitest)) return undefined;
  return { name: "test", cmd: vitest, args: ["run", ...files], timeoutMs: Math.min(step.timeoutMs ?? 600_000, 600_000), ...(step.env ? { env: step.env } : {}) };
}

/** The release record in `dir` that lets the self-update skip `step` on `tree`: made with one of `cmds` that is accepted. Else why not. Never throws. */
export function releaseRecord(
  dir: string,
  tree: string,
  step: UpdateStep,
  cmds: readonly string[],
  project: readonly string[],
): { by: string } | { why: string } {
  try {
    if (!/^[0-9a-f]{40}$/.test(tree)) return { why: "the tree of this commit is not known" };
    if (!cmds.length) return { why: "no test command is known for this code" };
    let refused: string | undefined;
    for (const cmd of cmds) {
      const by = passedBefore(dir, tree, cmd);
      if (!by) continue;
      const j = judgeTestCmd(step, cmd, project);
      if (j.ok) return { by };
      refused ??= `record made with another command: ${cmd} (${j.why})`;
    }
    return { why: refused ?? "no record for this tree" };
  } catch {
    return { why: "the record could not be read" };
  }
}

/** The test commands that watchers of `repo` (enabled or not) set in `vars.test_cmd`. "auto", more than one line and over 1000 characters are left out. */
export function watcherTestCmds(watchers: readonly Pick<WatcherConfig, "github_repo" | "vars">[], repo: string | undefined): string[] {
  if (!repo) return [];
  const key = githubKey(repo);
  const cmds = watchers.filter((w) => w.github_repo !== "" && githubKey(w.github_repo) === key).map((w) => w.vars.test_cmd ?? "");
  return [...new Set(cmds.filter((c) => c !== "" && c !== "auto" && c.length <= 1000 && !/[\r\n]/.test(c)))];
}

/** The longest wait of the self-update's tests for a test slot; past it they are postponed. */
export const SELF_UPDATE_SLOT_WAIT_SEC = 5400;

const DEFAULT_SLOTS = 2;

/** `v` as a number of test slots: a whole number of 1 or more; else undefined. */
function slotCount(v: string | undefined): number | undefined {
  return v !== undefined && /^\d{1,3}$/.test(v) && Number(v) >= 1 ? Number(v) : undefined;
}

/** The slot count of the self-update's tests: the smallest `test_slots` of 1 or more of the enabled watchers, else the server's
 *  FACTORY_VAR_TEST_SLOTS when it is 1 or more, else 2. Never 0: the whole suite never runs without a slot. Never throws. */
export function configuredTestSlots(
  watchers: ReadonlyArray<{ enabled?: boolean; vars?: Record<string, string> }>,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const counts = watchers
    .filter((w) => w.enabled)
    .map((w) => slotCount(w.vars?.test_slots))
    .filter((n): n is number => n !== undefined);
  return counts.length ? Math.min(...counts) : (slotCount(env.FACTORY_VAR_TEST_SLOTS) ?? DEFAULT_SLOTS);
}

/** Every test slot that may be in use: the largest `test_slots` of the enabled watchers, the server's variable or 2. For a run
 *  that must have the machine to itself. Never throws. */
export function allTestSlots(
  watchers: ReadonlyArray<{ enabled?: boolean; vars?: Record<string, string> }>,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const counts = watchers.filter((w) => w.enabled).map((w) => slotCount(w.vars?.test_slots) ?? 0);
  return Math.max(DEFAULT_SLOTS, slotCount(env.FACTORY_VAR_TEST_SLOTS) ?? 0, ...counts);
}

/** True when tools/test-slot gave no slot and so never started the command (exit 75 before the start mark). */
export function slotPostponed(r: { ok: boolean; killed?: boolean; timedOut?: boolean; code?: number | null; started?: boolean }): boolean {
  return !r.ok && !r.killed && !r.timedOut && r.code === 75 && r.started === false;
}

/**
 * The same step, run through tools/test-slot in strict mode (never without a slot) under the silence watchdog (`envTool silence`);
 * it prints a start mark right before the command starts. The updater diagnoses a failure itself, so the watchdog is told not to.
 */
export function slotStep(
  step: UpdateStep,
  o: { tool: string; envTool: string; slotsDir: string; waitDir?: string; slots?: number; waitSec?: number; pollMs?: number; silenceSec?: number },
): UpdateStep {
  const mark = `scf-tests-start-${randomBytes(8).toString("hex")}`; // letters, digits and "-" only: safe inside the shell text
  const waitSec = o.waitSec ?? SELF_UPDATE_SLOT_WAIT_SEC;
  // 0 would mean "no limit" to test-slot, which skips the slot even in strict mode
  const slots = o.slots !== undefined && Number.isInteger(o.slots) && o.slots >= 1 ? o.slots : DEFAULT_SLOTS;
  return {
    ...step,
    cmd: "node",
    args: [o.envTool, "silence", "node", o.tool, o.slotsDir, "sh", "-c", `echo ${mark}; exec "$@"`, "sh", step.cmd, ...step.args],
    env: {
      ...step.env,
      FACTORY_VAR_TEST_SLOTS: String(slots),
      FACTORY_TEST_SLOT_WAIT_SEC: String(waitSec),
      FACTORY_TEST_SLOT_POLL_MS: String(o.pollMs ?? 2000),
      FACTORY_TEST_SLOT_STRICT: "1",
      FACTORY_SELF_TEST_DIAGNOSE: "no",
      ...(o.silenceSec !== undefined ? { FACTORY_TEST_SILENCE_SEC: String(o.silenceSec) } : {}),
    },
    waitMs: waitSec * 1000,
    startMark: mark,
    slotsDir: o.slotsDir,
    ...(o.waitDir ? { waitDir: o.waitDir } : {}),
  };
}
