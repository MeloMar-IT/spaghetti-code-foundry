#!/usr/bin/env node
// The keeper of one step of a run container (#1467). Plain JavaScript, Node built-ins only; it runs on the host, started by the
// container service as a detached process.
//
//   exec-keeper.mjs <recordFile> <timeoutMs> -- <bin> <args...>
//
// It runs `<bin> <args...>` (the `docker exec ... step <id>` of the service) and writes the state of the step to <recordFile>:
// `{"v":1,"state":"running"}` first, `{"v":1,"state":"finished","code":<exit code>}` when the command ended. The record stays in the
// strict version-1 format of #1466, so an older service that is rolled back still reads it. The keeper's own pid is in a file next
// to the record, `<step>.keeper.json` = `{"v":1,"pid":<its own pid>}`, written after the record and before the command starts.
// The service keeps no process of its own for the step, so a restart of the service loses nothing: the next service reads the file.
// The code is the one Docker reported for the exec, never one that a container wrote. A timeout gives 125. When the finished record
// cannot be written (after a few tries) the keeper exits with 70 and writes none: the record then stays "running" and reads "lost",
// and the step runs again. A code that was not seen is never made up. The record is not written when its folder is gone (the
// service removed the container and forgot its steps): that removal is never undone.
import { spawn } from "node:child_process";
import { existsSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";

/** The code of a step that Docker reported none for (the call timed out, or the code is not 0 to 255). */
export const STEP_FAILED = 125;
/** The keeper's own exit code when it could not do its work (usage, record not written). */
export const KEEPER_FAILED = 70;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The file of the keeper's own data (its pid) next to a record: `<step>.json` gives `<step>.keeper.json`. The service has the same rule. */
export function keeperFileOf(recordFile) {
  return `${recordFile.endsWith(".json") ? recordFile.slice(0, -".json".length) : recordFile}.keeper.json`;
}

/** Writes the record (temp file, then rename; mode 0600). The folder must exist: it is never made here. */
function writeRecord(file, rec) {
  if (!existsSync(dirname(file))) throw Object.assign(new Error("the record folder is gone"), { code: "ENOENT" });
  const tmp = `${file}.keeper.tmp`;
  writeFileSync(tmp, JSON.stringify(rec), { mode: 0o600 });
  renameSync(tmp, file);
}

/**
 * Runs the command and keeps the record. `o`: recordFile, timeoutMs, bin, args; for tests: pid, tries, retryMs.
 * Returns the keeper's exit code: the step's code, or 125 for a timeout and for a command that did not run, or 70 when no record could be written.
 */
export async function runKeeper(o) {
  const tries = o.tries ?? 5;
  const retryMs = o.retryMs ?? 200;
  try {
    writeRecord(o.recordFile, { v: 1, state: "running" });
    writeRecord(keeperFileOf(o.recordFile), { v: 1, pid: o.pid ?? process.pid });
  } catch {
    return KEEPER_FAILED;
  }
  const code = await new Promise((resolve) => {
    let child;
    try {
      child = spawn(o.bin, o.args, { stdio: "ignore", windowsHide: true });
    } catch {
      return resolve(STEP_FAILED);
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, o.timeoutMs);
    child.once("error", () => {
      clearTimeout(timer);
      resolve(STEP_FAILED);
    });
    child.once("close", (c) => {
      clearTimeout(timer);
      resolve(!timedOut && Number.isInteger(c) && c >= 0 && c <= 255 ? c : STEP_FAILED);
    });
  });
  for (let i = 0; i < tries; i++) {
    try {
      // a folder that is gone is not written to: the service forgot the step on purpose
      if (!existsSync(dirname(o.recordFile))) return code;
      writeRecord(o.recordFile, { v: 1, state: "finished", code });
      return code;
    } catch {
      if (i + 1 < tries) await sleep(retryMs);
    }
  }
  return KEEPER_FAILED;
}

async function main(argv) {
  const [recordFile, timeout, dashes, bin, ...args] = argv;
  const timeoutMs = Number.parseInt(timeout ?? "", 10);
  if (!recordFile || !isAbsolute(recordFile) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || dashes !== "--" || !bin) {
    process.stderr.write("usage: exec-keeper.mjs <recordFile> <timeoutMs> -- <bin> <args...>\n");
    return KEEPER_FAILED;
  }
  return runKeeper({ recordFile, timeoutMs, bin, args });
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.exitCode = KEEPER_FAILED;
    },
  );
}
