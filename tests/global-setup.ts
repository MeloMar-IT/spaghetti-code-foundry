// The check at the end of the suite: it fails the run when a process the tests started is still alive, lists it and kills
// it. The suite's processes are followed while it runs, so one that lost its parents is still known. It also knows the
// stubborn fixtures by this run's tag. Processes of another run on this machine are never touched.
// It also fails the run when a Keychain call was refused (src/credentials/keychain.ts), even if a test caught the error.
import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { TestProject } from "vitest/node";
import { refusalReport } from "./helpers/default-keychain.js";
import { formatStrays, listWithRetry, Owned, processRows, processRowsAsync, strayRows } from "./helpers/stray-procs.js";
import { makeRunFolder, removeLeftFolders, rootMayGo } from "./helpers/test-temp.js";

declare module "vitest" {
  interface ProvidedContext {
    strayTag: string;
    testRunRoot: string;
    keychainRefusals: string;
  }
}

const POLL_MS = 500;
/** How long processes get to go away after the last test. */
const SETTLE_MS = 5000;

/** Follows the suite's processes from now on. The returned check waits, then lists and kills those still alive. */
function followProcesses(tag: string): () => Promise<string | undefined> {
  const owned = new Owned(process.pid);
  let polling = false;
  let ended = false;
  const timer = setInterval(async () => {
    if (polling) return;
    polling = true;
    const rows = await processRowsAsync();
    if (rows && !ended) owned.fold(rows);
    polling = false;
  }, POLL_MS);
  timer.unref();

  return async () => {
    ended = true;
    clearInterval(timer);
    const look = async () => {
      const rows = await listWithRetry(processRows);
      owned.fold(rows);
      return strayRows(rows, { tag, owned, self: process.pid });
    };
    const until = Date.now() + SETTLE_MS;
    let strays = await look();
    while (strays.length && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 200));
      strays = await look();
    }
    if (!strays.length) return undefined;
    const text = `${strays.length} processes started by the tests were still running:\n${formatStrays(strays)}`;
    console.error(text);
    for (const r of strays) {
      try {
        process.kill(r.pid, "SIGKILL");
      } catch {
        // gone
      }
    }
    return text;
  };
}

export default function setup(project: TestProject): () => Promise<void> {
  const tag = `scf-stray-${randomBytes(6).toString("hex")}`;
  project.provide("strayTag", tag);
  // One run folder holds every temporary folder of the test helpers (tests/helpers/test-temp.ts).
  const root = makeRunFolder();
  project.provide("testRunRoot", root);
  const refusals = join(root, "keychain-refusals.jsonl");
  project.provide("keychainRefusals", refusals);
  // Folders left by killed runs go now; the promise gets its catch at once, so a failure never goes unhandled.
  const swept = removeLeftFolders({ keep: [root] }).catch((e: unknown) => {
    console.error(`could not look for left-behind test folders: ${e instanceof Error ? e.message : String(e)}`);
    return [] as string[];
  });
  const strayCheck = process.platform === "win32" ? undefined : followProcesses(tag);

  return async () => {
    await swept;
    let checkFinished = false;
    let strays: string | undefined;
    let refused: string | undefined;
    // The refusals come first: a process check that waits or fails must not hide them.
    let early: string | undefined;
    try {
      early = refusalReport(refusals);
      if (early) {
        console.error(early);
        process.exitCode = 1;
      }
      strays = await strayCheck?.();
      checkFinished = true;
      // A process that ended during the check may have recorded a refusal: the file is read again, last.
      refused = refusalReport(refusals);
      if (refused && refused !== early) console.error(refused);
    } finally {
      // The folder goes only when no process of the suite is left. Otherwise the next run removes it.
      if (rootMayGo(checkFinished, strays)) {
        try {
          await rm(root, { recursive: true, force: true, maxRetries: 2 });
        } catch (e) {
          console.error(`could not remove ${root} (${e instanceof Error ? e.message : String(e)}): a later run removes it`);
        }
      } else {
        console.error(`${root} stays: a later run removes it once no process uses it`);
      }
    }
    const problems = [refused, strays].filter(Boolean);
    if (!problems.length) return;
    process.exitCode = 1;
    throw new Error(problems.join("\n"));
  };
}
