// The cross-process mutex of tools/area-lock, and the whole-file write it uses (#2199). In its own module so it can be tested in-process.
//
// The mutex is the path `m` (<lock folder>/<repo>/.mutex). A process makes it with its owner record {pid, host, token, at} already
// inside: the record goes to a random temporary name and is hard-linked to `m` (the link fails when `m` exists). So `m` never exists
// without an owner. A folder `m` is what older copies of area-lock made (mkdir); it has no record ("legacy").
//
// Breaking happens only when `m` is older than staleMs AND:
//   - it is a legacy folder (older copies, as before: the user guide's drain covers them), or
//   - its record is on this host and the pid no longer exists.
// Never broken: a live pid, a record on another host, and a record that cannot be read or parsed (fail closed: the command exits 2).
//
// Breakers serialise on `<m>.break`, made the same way. Only the holder of `<m>.break` removes `m`, and it checks the token again
// after taking that lock. A live holder of `.break` is never removed, so two breakers cannot interleave. Removing moves the file to
// a private name first, checks the token there, and puts it back when it is not the one judged.
import { randomUUID } from "node:crypto";
import { linkSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/** Is a process with this pid running on this host? EPERM means it exists. */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!e && e.code === "EPERM";
  }
}

/** Writes a file whole: a random temporary name (created exclusively, so a planted link is never followed), then rename. */
export function writeWhole(file, text, tmp = `${file}.${randomUUID()}.tmp`) {
  try {
    writeFileSync(tmp, text, { flag: "wx" });
    renameSync(tmp, file);
  } catch (e) {
    if (!e || e.code !== "EEXIST") {
      try {
        rmSync(tmp, { force: true });
      } catch {}
    }
    throw e;
  }
}

/** What is at `p`: none, legacy (a folder), or a record. Any other failure, and a record that does not parse, throws. */
function readState(p) {
  let st;
  try {
    st = statSync(p);
  } catch (e) {
    if (e && e.code === "ENOENT") return { kind: "none" };
    throw e;
  }
  if (st.isDirectory()) return { kind: "legacy", mtimeMs: st.mtimeMs };
  let text;
  try {
    text = readFileSync(p, "utf8");
  } catch (e) {
    if (e && e.code === "ENOENT") return { kind: "none" };
    throw e;
  }
  let owner;
  try {
    owner = JSON.parse(text);
  } catch {
    throw new Error(`the owner record of ${p} does not parse`);
  }
  if (!owner || typeof owner !== "object" || typeof owner.token !== "string" || typeof owner.host !== "string") {
    throw new Error(`the owner record of ${p} is incomplete`);
  }
  return { kind: "record", owner, mtimeMs: st.mtimeMs };
}

const tokenOf = (s) => (s.kind === "record" ? s.owner.token : s.kind === "legacy" ? null : undefined);

/** Takes `p` with `me` inside: true when it is ours, false when it exists. Any other failure throws. */
function take(p, me) {
  const tmp = `${p}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(me), { flag: "wx" });
    try {
      linkSync(tmp, p);
      return true;
    } catch (e) {
      if (e && e.code === "EEXIST") return false;
      throw e;
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * Removes `p` only when its token is `expected` (null for a legacy folder). Otherwise the file is put back.
 * Returns "removed", "gone" (nothing there) or "other" (not the expected one: left in place).
 */
function removeIf(p, expected) {
  const grave = `${p}.${randomUUID()}.moved`;
  try {
    renameSync(p, grave);
  } catch (e) {
    if (e && e.code === "ENOENT") return "gone";
    throw e;
  }
  let found;
  try {
    found = tokenOf(readState(grave));
  } catch {
    found = undefined; // unreadable: it is not ours to remove
  }
  if (found !== undefined && found === expected) {
    rmSync(grave, { recursive: true, force: true });
    return "removed";
  }
  try {
    linkSync(grave, p);
    rmSync(grave, { recursive: true, force: true });
  } catch {
    try {
      renameSync(grave, `${p}.lost.${randomUUID()}`); // `p` was taken again: keep the evidence, do not delete it
    } catch {}
  }
  return "other";
}

/** May the state be broken? Only when it is older than staleMs and its owner is known to be gone. */
function gone(s, ctx) {
  if (s.kind === "none" || ctx.now() - s.mtimeMs <= ctx.staleMs) return false;
  if (s.kind === "legacy") return true;
  return s.owner.host === ctx.host && !ctx.isAlive(s.owner.pid);
}

/**
 * Breaks the judged stale state of `m`, under `m.break`. Returns true when it removed `m` or a dead breaker's lock.
 * A live breaker holds `m.break`: then this one does nothing and returns false.
 */
async function breakStale(m, judged, ctx) {
  const b = `${m}.break`;
  const me = { pid: process.pid, host: ctx.host, token: randomUUID(), at: new Date(ctx.now()).toISOString() };
  if (!take(b, me)) {
    const held = readState(b);
    if (gone(held, ctx)) removeIf(b, tokenOf(held));
    return false;
  }
  try {
    const now = readState(m);
    if (!gone(now, ctx) || tokenOf(now) !== tokenOf(judged)) return false; // it changed since it was judged
    if (ctx.afterJudge) await ctx.afterJudge();
    if (removeIf(m, tokenOf(now)) === "other") console.error(`area-lock: the mutex ${m} changed while it was broken; left as it is`);
    return true;
  } finally {
    removeIf(b, me.token);
  }
}

/**
 * Runs fn (sync or async) while holding the mutex `m`. Waits up to waitMs, then throws. Only the owner removes the mutex:
 * when the token changed while fn ran, it is left alone and one line goes to stderr.
 * opts (all optional): staleMs (60000), waitMs (60000), stepMs (100), afterJudge (test hook, after judging, before breaking),
 * clock {now, sleep} (tests use a fake clock), isAlive(pid) (tests can stand in for the process table).
 */
export async function withMutex(m, fn, opts) {
  const o = opts ?? {};
  const ctx = {
    staleMs: o.staleMs ?? 60_000,
    stepMs: o.stepMs ?? 100,
    now: o.clock?.now ?? Date.now,
    sleep: o.clock?.sleep ?? sleepMs,
    isAlive: o.isAlive ?? pidAlive,
    afterJudge: o.afterJudge,
    host: hostname(),
  };
  const waitMs = o.waitMs ?? 60_000;
  const me = { pid: process.pid, host: ctx.host, token: randomUUID(), at: new Date(ctx.now()).toISOString() };
  const until = ctx.now() + waitMs;
  for (;;) {
    if (take(m, me)) break;
    const s = readState(m);
    if (s.kind === "none") continue; // released meanwhile: try at once
    if (gone(s, ctx) && (await breakStale(m, s, ctx))) continue;
    if (ctx.now() >= until) {
      const by = s.kind === "record" ? `process ${s.owner.pid} on ${s.owner.host}` : "a process of an older copy";
      throw new Error(`could not get the lock mutex: held by ${by} (${m}). If no area-lock is running, remove it`);
    }
    await ctx.sleep(ctx.stepMs);
  }
  try {
    return await fn();
  } finally {
    if (removeIf(m, me.token) === "other") console.error(`area-lock: the mutex ${m} is no longer ours; left as it is`);
  }
}
