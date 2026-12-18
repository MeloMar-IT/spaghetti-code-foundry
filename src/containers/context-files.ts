import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, posix } from "node:path";
import { ContextSourceIdSchema } from "../context/schema.js";
import { CONTEXT_SOURCES_DIR } from "../context/version.js";
import { MOUNTS } from "./args.js";

/**
 * The context files of an agent step in a run container (#1574): the server copies them into the request folder, which only the
 * server writes and the container mounts read-only. The step runner opens its request files by name and never lists the folder.
 */

export const CONTEXT_IN_REQUESTS = "context";
export const CONTEXT_IN_CONTAINER = posix.join(MOUNTS.requests.target, CONTEXT_IN_REQUESTS);

export interface GivenSource {
  readonly id: string;
  readonly bytes: number;
}

/** Copies one plain file of exactly `bytes` bytes without following a link: a new temp file, then a rename over the name. */
function copyOne(from: string, to: string, bytes: number): boolean {
  let fd: number | undefined;
  const tmp = join(to, "..", `.scf-${randomBytes(8).toString("hex")}`);
  try {
    fd = openSync(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const s = fstatSync(fd);
    if (!s.isFile() || s.size !== bytes) return false;
    writeFileSync(tmp, readFileSync(fd), { flag: "wx", mode: 0o600 });
    renameSync(tmp, to);
    return true;
  } catch {
    rmSync(tmp, { force: true });
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Makes the sources of `<run>/context` readable in the run container. Returns why it could not, in words without a host path,
 * or undefined. Files of other ids stay: a parallel step may be reading them. Never throws.
 */
export function giveContextFiles(c: { readonly runDir: string; readonly requestsDir: string }, sources: readonly GivenSource[]): string | undefined {
  try {
    const dir = join(c.requestsDir, CONTEXT_IN_REQUESTS);
    const there = lstatSync(dir, { throwIfNoEntry: false });
    if (there && !there.isDirectory()) rmSync(dir, { force: true }); // a link goes, never what it points to
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const { id, bytes } of sources) {
      if (!ContextSourceIdSchema.safeParse(id).success) return "a context file of the run has a name that is not a source id";
      if (!copyOne(join(c.runDir, CONTEXT_SOURCES_DIR, id), join(dir, id), bytes)) return `the context file ${id} could not be given to the run container`;
    }
    return undefined;
  } catch {
    return "the context files could not be given to the run container";
  }
}
