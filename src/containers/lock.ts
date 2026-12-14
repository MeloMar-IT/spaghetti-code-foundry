import { randomBytes } from "node:crypto";
import { chmodSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";

/** The start-up lock and the socket file of the container service (#1450). */

/** A Unix socket path must fit in `sun_path`: 104 bytes on macOS (with the end byte 103). */
export const MAX_SOCKET_PATH_BYTES = 103;
export const PROBE_TIMEOUT_MS = 1000;

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const code = (e: unknown): string | undefined => (typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : undefined);

export function lockPathOf(socketPath: string): string {
  return join(dirname(socketPath), "service.lock");
}

/** The folder of the socket: a real folder with mode 0700, so there is no window between `listen` and `chmod`. */
export function prepareFolder(socketPath: string): void {
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES) throw new Error(`The socket path is longer than ${MAX_SOCKET_PATH_BYTES} bytes; use a shorter data folder.`);
  const dir = dirname(socketPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const s = lstatSync(dir);
  if (!s.isDirectory() || s.isSymbolicLink()) throw new Error("The folder of the container service is not a real folder.");
  chmodSync(dir, 0o700);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return code(e) !== "ESRCH";
  }
}

function readPid(lock: string): number | undefined {
  const n = Number.parseInt(readFileSync(lock, "utf8").trim(), 10);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** Takes the lock (the pid of this process, linked in at once with its content). A lock of a process that is gone is replaced. */
export function acquireLock(socketPath: string): () => void {
  const lock = lockPathOf(socketPath);
  const tmp = `${lock}.${process.pid}.${randomBytes(6).toString("hex")}`;
  writeFileSync(tmp, `${process.pid}\n`, { mode: 0o600, flag: "wx" });
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        linkSync(tmp, lock);
        return () => releaseLock(lock);
      } catch (e) {
        if (code(e) !== "EEXIST") throw e;
      }
      let pid: number | undefined;
      try {
        pid = readPid(lock);
      } catch (e) {
        if (code(e) === "ENOENT") continue;
        throw e;
      }
      if (pid === undefined) throw new Error("The lock file of the container service cannot be read; remove it if no service is running.");
      if (pidAlive(pid)) throw new Error("The container service is already running.");
      if (readPid(lock) === pid) unlinkSync(lock);
    }
    throw new Error("The container service is already running.");
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // the temporary file is gone already
    }
  }
}

function releaseLock(lock: string): void {
  try {
    if (readPid(lock) === process.pid) unlinkSync(lock);
  } catch {
    // no lock left: nothing to release
  }
}

/** True when a service answers on the socket. Only "refused" or "missing" means the file is stale; any other result stops the start. */
function probe(socketPath: string): Promise<"answers" | "stale"> {
  return new Promise((resolve, reject) => {
    const c = connect(socketPath);
    const timer = setTimeout(() => {
      c.destroy();
      reject(new Error("The socket does not answer; it is not removed."));
    }, PROBE_TIMEOUT_MS);
    c.once("connect", () => {
      clearTimeout(timer);
      c.destroy();
      resolve("answers");
    });
    c.once("error", (e) => {
      clearTimeout(timer);
      const c2 = code(e);
      if (c2 === "ECONNREFUSED" || c2 === "ENOENT") resolve("stale");
      else reject(new Error(`The socket cannot be checked (${c2 ?? message(e)}); it is not removed.`));
    });
  });
}

/** Clears the way for `listen`: a stale socket file is removed; a regular file or a live socket stops the start. */
export async function clearStaleSocket(socketPath: string): Promise<void> {
  let isSocket: boolean;
  try {
    isSocket = lstatSync(socketPath).isSocket();
  } catch (e) {
    if (code(e) === "ENOENT") return;
    throw e;
  }
  if (!isSocket) throw new Error("There is a file that is not a socket where the service socket belongs; it is not removed.");
  if ((await probe(socketPath)) === "answers") throw new Error("The container service is already running.");
  unlinkSync(socketPath);
}

export function socketInode(socketPath: string): number | undefined {
  try {
    return lstatSync(socketPath).ino;
  } catch {
    return undefined;
  }
}

/**
 * Closing a Node server unlinks its socket path, whoever made the file there now. When the file is not ours (a newer service
 * took the path), it is moved away for the moment of the close. Returns the way back.
 */
export function shelterForeignSocket(socketPath: string, ino: number | undefined): () => void {
  const now = socketInode(socketPath);
  if (ino === undefined || now === undefined || now === ino) return () => undefined;
  const aside = `${socketPath}.aside-${process.pid}`;
  try {
    renameSync(socketPath, aside);
  } catch {
    return () => undefined;
  }
  return () => {
    try {
      renameSync(aside, socketPath);
    } catch {
      // the path is taken again: the file that was moved is not needed
    }
  };
}

/** Removes the socket only when it is still the one this service made. */
export function removeOwnSocket(socketPath: string, ino: number | undefined): void {
  if (ino === undefined || socketInode(socketPath) !== ino) return;
  try {
    unlinkSync(socketPath);
  } catch {
    // already gone
  }
}
