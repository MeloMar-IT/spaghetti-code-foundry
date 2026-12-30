// The worker of one secret-file operation (#2040); see secret-file-runner.ts. It takes `auth.lock` itself, so the wait for
// the lock blocks only this thread. It never logs; an error goes back as a kind or code with its fixed text.
import { parentPort, workerData } from "node:worker_threads";
import { withAuthLock } from "../auth/store.js";
import { setFactoryHome } from "../home.js";
import type { FileOp } from "./keychain.js";
import { fileAdd, fileFind, fileHas, fileRemove } from "./secret-file.js";
import { encodeError, parseFileOp } from "./secret-file-runner.js";

function run(op: FileOp): boolean | string | undefined {
  switch (op.op) {
    case "has":
      return fileHas(op.service, op.account);
    case "find":
      return fileFind(op.service, op.account);
    case "add":
      fileAdd(op.service, op.account, op.value);
      return undefined;
    case "remove":
      return fileRemove(op.service, op.account);
    default: {
      const never: never = op;
      return never;
    }
  }
}

function answer(m: unknown): { ok: true; value: boolean | string | undefined } | { ok: false; error: ReturnType<typeof encodeError> } {
  try {
    const op = parseFileOp(m);
    if (!op) return { ok: false, error: { type: "other" } };
    const data: unknown = workerData;
    const home = typeof data === "object" && data !== null && "home" in data ? data.home : undefined;
    if (typeof home === "string" && home) setFactoryHome(home);
    // a lock left behind after the work is done: the outcome is kept
    return { ok: true, value: withAuthLock(() => run(op), undefined, () => {}) };
  } catch (e) {
    return { ok: false, error: encodeError(e) };
  }
}

const port = parentPort;
// `once`: no listener is left, so the thread ends after the answer
if (port) port.once("message", (m: unknown) => port.postMessage(answer(m)));
