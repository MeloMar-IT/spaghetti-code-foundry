import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { UpdateStep } from "./self-update-state.js";

const ANSI =/\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const FAIL = /^\s*FAIL\s+(\S+\.(?:test|spec)\.\w+ > .+)$/;
const CROSS = /^\s*[×✗]\s+(.+?)(?:\s+\d+\s?ms)?(?:\s+\(retry x\d+\))?\s*$/;

/** The names of the failing tests in the output of a vitest run: " FAIL  file > name" and "×" lines. At most 20; [] when none. */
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

/** " FAIL  file > name", or " FAIL  file [ file ]" for a file that did not load. */
const FAIL_FILE = /^\s*FAIL\s+(\S+\.(?:test|spec)\.\w+)(?=\s+(?:>|\[)|\s*$)/;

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

/** The key of a test record: as the flows compute it, `printf '%s\n%s\n' tree cmd | shasum | cut -c1-40`. */
export function testedKey(tree: string, cmd: string): string {
  return createHash("sha1").update(`${tree}\n${cmd}\n`).digest("hex");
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

/** True when the code in `cwd` may pin its test command: .claude-factory/config.yaml mentions `test_cmd`, or cannot be read. Never throws. */
export function pinsTests(cwd: string): boolean {
  try {
    return readFileSync(join(cwd, ".claude-factory", "config.yaml"), "utf8").includes("test_cmd");
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    return !(code === "ENOENT" || code === "ENOTDIR"); // nothing there: nothing pinned
  }
}

const SAFE_PART = /^[A-Za-z0-9_.\/:=@%+-]+$/;

/** True only when `cmd` is the step's own command, alone or after "npm ci && ". */
export function sameTests(step: UpdateStep | undefined, cmd: string | undefined): boolean {
  if (!step || !cmd) return false;
  const parts = [step.cmd, ...step.args];
  if (!parts.every((p) => SAFE_PART.test(p))) return false;
  const base = parts.join(" ");
  return cmd === base || cmd === `npm ci && ${base}`;
}

/**
 * The same step, run through tools/test-slot under the silence watchdog (`envTool silence`); it prints a start mark right before
 * the command starts. The updater diagnoses a failure itself, so the watchdog is told not to.
 */
export function slotStep(
  step: UpdateStep,
  o: { tool: string; envTool: string; slotsDir: string; waitDir?: string; slots?: number; waitSec?: number; pollMs?: number; silenceSec?: number },
): UpdateStep {
  const mark = `scf-tests-start-${randomBytes(8).toString("hex")}`; // letters, digits and "-" only: safe inside the shell text
  const waitSec = o.waitSec ?? 900;
  return {
    ...step,
    cmd: "node",
    args: [o.envTool, "silence", "node", o.tool, o.slotsDir, "sh", "-c", `echo ${mark}; exec "$@"`, "sh", step.cmd, ...step.args],
    env: {
      ...step.env,
      FACTORY_VAR_TEST_SLOTS: String(o.slots ?? 2),
      FACTORY_TEST_SLOT_WAIT_SEC: String(waitSec),
      FACTORY_TEST_SLOT_POLL_MS: String(o.pollMs ?? 2000),
      FACTORY_SELF_TEST_DIAGNOSE: "no",
      ...(o.silenceSec !== undefined ? { FACTORY_TEST_SILENCE_SEC: String(o.silenceSec) } : {}),
    },
    waitMs: waitSec * 1000,
    startMark: mark,
    slotsDir: o.slotsDir,
    ...(o.waitDir ? { waitDir: o.waitDir } : {}),
  };
}
