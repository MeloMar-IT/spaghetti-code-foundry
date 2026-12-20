/**
 * Copilot writes its session files itself, so the redaction of its output does not cover them. This removes every file
 * of COPILOT_HOME that holds the token. A file is deleted, not rewritten: that also works on a full disk. A scan that
 * is cancelled or goes over its limits stops and reports an error: a scan that did not finish proves nothing.
 */
import { createReadStream, type Dirent } from "node:fs";
import { lstat, readdir, unlink } from "node:fs/promises";
import { join, relative } from "node:path";

export interface TokenFiles {
  /** The deleted files, as paths relative to the folder. */
  removed: string[];
  /** Why the scan stopped before it checked everything: a code, never a path or a value. Absent when it finished. */
  error?: string;
}

export interface ScanLimits {
  /** Stops the scan at once when aborted. Undefined: the scan is only bounded by the limits below. */
  signal: AbortSignal | undefined;
  /** The most entries the scan may look at. */
  maxFiles: number;
  /** The longest the scan may take, in milliseconds. */
  maxMs: number;
}

export const TOKEN_SCAN_MAX_FILES = 5_000;
export const TOKEN_SCAN_MAX_MS = 30_000;

const codeOf = (e: unknown): string => (e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : "error");

/** Reads in chunks, and stops at once (closing the file) when `stop` gives a reason. */
async function holds(file: string, needle: Buffer, stop: () => string | undefined): Promise<boolean> {
  let tail: Buffer = Buffer.alloc(0);
  for await (const chunk of createReadStream(file)) {
    // leaving the loop destroys the stream
    if (stop()) return false;
    const text = Buffer.concat([tail, chunk as Buffer]);
    if (text.includes(needle)) return true;
    // the token may lie across two chunks
    tail = text.subarray(Math.max(0, text.length - needle.length + 1));
  }
  return false;
}

/** Symbolic links are not followed. A file or folder that disappears meanwhile is fine. Never throws. */
export async function removeTokenFiles(home: string, token: string, limits: ScanLimits): Promise<TokenFiles> {
  const needle = Buffer.from(token, "utf8");
  const out: TokenFiles = { removed: [] };
  const deadline = Date.now() + limits.maxMs;
  let files = 0;
  const stop = (): string | undefined => {
    if (limits.signal?.aborted) return "cancelled";
    if (Date.now() >= deadline) return "time limit";
    if (files > limits.maxFiles) return "too many files";
    return undefined;
  };
  const fail = (code: string) => {
    out.error ??= code;
  };
  const failed = (e: unknown) => {
    if (codeOf(e) !== "ENOENT") fail(codeOf(e));
  };
  const walk = async (folder: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(folder, { withFileTypes: true });
    } catch (e) {
      return failed(e);
    }
    for (const entry of entries) {
      const reason = out.error ?? stop();
      if (reason) return fail(reason);
      const path = join(folder, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) {
        files++;
        try {
          if (!(await holds(path, needle, stop))) {
            const interrupted = stop();
            if (interrupted) return fail(interrupted);
            continue;
          }
          await unlink(path);
          // a file name is Copilot's choice, so it is masked too
          out.removed.push(relative(home, path).split(token).join("***"));
        } catch (e) {
          failed(e);
        }
      }
    }
  };
  try {
    if ((await lstat(home)).isDirectory()) await walk(home);
    else fail("ENOTDIR");
  } catch (e) {
    failed(e);
  }
  return out;
}
