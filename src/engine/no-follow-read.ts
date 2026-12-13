import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync, type Stats } from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * The one reader of files in a folder the agent could write to (#1473): the profile walk, Ask Foundry's `read_file` and the eval
 * controls of a run in a run container use it. A link the agent planted must not make the server read a file outside the folder.
 * Never throws.
 */

export type InsideRefusal = "outside" | "too-large" | "other";
export type InsideRead = { ok: true; bytes: Buffer; rel: string } | { ok: false; why: InsideRefusal };

/** For tests only: runs between the checks of the reader, so a test can swap a folder for a link at a known moment. */
export type InsideHook = (moment: "before-open" | "after-read") => void;

const same = (a: Stats, b: Stats): boolean => a.ino === b.ino && a.dev === b.dev;

/** A relative path of plain parts: not empty, not absolute, no NUL, no `.` or `..` part, no empty part. */
function plainRelative(rel: string): boolean {
  if (!rel || rel.includes("\0") || rel.startsWith("/")) return false;
  return rel.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/**
 * Reads `rel` below `root`, at most `max` bytes (one more byte read means the file is too large).
 *  1. `stat` (follows links) gives the identity of the file the name leads to.
 *  2. Its real path must lie inside the real root and be a plain file.
 *  3. The open does not follow a link in the last part and does not block (a FIFO is refused before: it would block the open).
 *  4. The open file must be that same file: a folder swapped for a link to outside gives another file here.
 *  5. After the read the name must still lead to the same real path (a swap that was restored is seen by the identity of step 4
 *     when it happened before the open, and by the real path here when it happened during the read).
 * A link that stays inside the root is read through its real target; `rel` of the answer is that target's path.
 */
export function readInside(root: string, rel: string, max: number, hook?: InsideHook): InsideRead {
  const refused = (why: InsideRefusal): InsideRead => ({ ok: false, why });
  if (!plainRelative(rel)) return refused("outside");
  let fd: number | undefined;
  try {
    const realRoot = realpathSync(root);
    const candidate = join(realRoot, rel);
    const named = statSync(candidate);
    const real = realpathSync(candidate);
    if (!real.startsWith(realRoot + sep)) return refused("outside");
    const at = lstatSync(real);
    if (!at.isFile() || !same(at, named)) return refused("other");
    hook?.("before-open");
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || !same(st, named)) return refused("outside");
    const want = Math.min(st.size, max + 1);
    const bytes = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const n = readSync(fd, bytes, got, want - got, got);
      if (n === 0) break;
      got += n;
    }
    hook?.("after-read");
    if (!same(lstatSync(real), named) || realpathSync(candidate) !== real || realpathSync(root) !== realRoot) return refused("outside");
    if (got > max) return refused("too-large");
    return { ok: true, bytes: bytes.subarray(0, got), rel: relative(realRoot, real).split(sep).join("/") };
  } catch {
    return refused("other");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
