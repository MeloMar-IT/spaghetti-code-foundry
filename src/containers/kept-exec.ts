import { spawn } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DockerResult } from "./service.js";

/**
 * The `docker exec` of a step, run by a keeper process of its own (#1467; tools/containers/exec-keeper.mjs). The keeper is detached,
 * so a restart of the container service does not end it, and it writes the step's record: `running`, then `finished`
 * with the exit code that Docker reported. Its pid is in a file of its own next to the record (`keeperFileOf`), so the record keeps the format of #1466. The next service reads that file. The arguments are an array: no shell, and only
 * the arguments the service itself built.
 */

const KEEPER_SCRIPT = join(fileURLToPath(new URL("../../tools", import.meta.url)), "containers", "exec-keeper.mjs");
/** How long the service waits for the keeper's first record before it answers the start of the step. */
const START_WAIT_MS = 3000;
const START_POLL_MS = 20;

export interface KeptExecution {
  /** Resolves when the keeper wrote its pid file (or after a few seconds: the record then stays without a pid and reads "lost" in time). */
  started: Promise<void>;
  /** Resolves when the keeper ended. `code` is the keeper's own exit code: the record file, not this, holds the step's result. */
  done: Promise<DockerResult>;
}

export type KeptDockerExec = (args: string[], recordFile: string, timeoutMs: number) => KeptExecution;

/** The file of the keeper's pid next to a record: `<step>.json` gives `<step>.keeper.json` (the keeper has the same rule). */
export function keeperFileOf(recordFile: string): string {
  return `${recordFile.endsWith(".json") ? recordFile.slice(0, -".json".length) : recordFile}.keeper.json`;
}

/** Reads the keeper file it is given (not the record). */
const hasPid = (file: string): boolean => {
  try {
    if (!lstatSync(file).isFile()) return false;
    const rec = JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown };
    return typeof rec.pid === "number";
  } catch {
    return false;
  }
};

/** Starts the keeper for `bin [pre…] <args…>`. The keeper is not tied to this process: it is detached and unref'd. */
export function keptDockerExec(bin: string, pre: string[] = [], env: NodeJS.ProcessEnv = process.env, o: { script?: string; startWaitMs?: number } = {}): KeptDockerExec {
  return (args, recordFile, timeoutMs) => {
    const child = spawn(process.execPath, [o.script ?? KEEPER_SCRIPT, recordFile, String(timeoutMs), "--", bin, ...pre, ...args], { detached: true, stdio: "ignore", env, windowsHide: true });
    child.unref();
    const done = new Promise<DockerResult>((resolve) => {
      child.once("error", () => resolve({ code: 70, stdout: "", stderr: "the keeper did not start", timedOut: false }));
      child.once("close", (code) => resolve({ code: code ?? 70, stdout: "", stderr: "", timedOut: false }));
    });
    const started = new Promise<void>((resolve) => {
      const until = Date.now() + (o.startWaitMs ?? START_WAIT_MS);
      const look = (): void => {
        if (hasPid(keeperFileOf(recordFile)) || Date.now() >= until) return resolve();
        const t = setTimeout(look, START_POLL_MS);
        t.unref();
      };
      void done.then(() => resolve());
      look();
    });
    return { started, done };
  };
}
