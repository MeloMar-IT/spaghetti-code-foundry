#!/usr/bin/env node
// A copy of tools/area-lock as it was before #2199, kept for the compatibility tests (an older copy on the same lock folder).
// Do not change it: it is the behaviour of the copy that installs still run.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const repo = (process.env.FACTORY_VAR_GITHUB_REPO || "local").replace(/[^\w.-]+/g, "_");
const oldHome = join(homedir(), ".claude-factory"), newHome = join(homedir(), ".spaghetti-code-foundry");
const explicit = process.env.SCF_HOME || process.env.FACTORY_HOME;
const lockDir = process.env.SCF_LOCK_DIR || process.env.FACTORY_LOCK_DIR;
if (!explicit && !lockDir && !existsSync(newHome) && existsSync(join(oldHome, "MOVED-TO-SPAGHETTI-CODE-FOUNDRY.txt")))
  fail(`the data folder was moved to ${newHome}, but that folder is missing. Restore it, or set SCF_HOME.`);
const home = explicit || (existsSync(newHome) || !existsSync(oldHome) ? newHome : oldHome);
const root = lockDir || join(home, "locks");
const dir = join(root, repo);
mkdirSync(dir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(msg) {
  console.error(`area-lock: ${msg}`);
  process.exit(2);
}

const norm = (a) => a.trim().replace(/^\.\//, "").replace(/\/+$/, "");
export function overlaps(a, b) {
  if (a.startsWith("@") || b.startsWith("@")) return a === b;
  if (a === "*" || b === "*") return true;
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

// The server keeps a marker file per running run in <lock folder>/.running (a step in an OS sandbox may not read other runs' folders).
const running = (id) => existsSync(join(root, ".running", id.replace(/[^\w.-]/g, "_")));

function alive(lock) {
  if (lock.marker === true) return running(lock.runId);
  try {
    return JSON.parse(readFileSync(join(lock.runDir, "run.json"), "utf8")).status === "running";
  } catch (e) {
    if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) return false;
    return true; // being written right now, or may not be read: counts as running
  }
}

function locks() {
  const out = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    try {
      const l = JSON.parse(readFileSync(join(dir, f), "utf8"));
      if (alive(l)) out.push({ ...l, file: f });
      else rmSync(join(dir, f), { force: true });
    } catch {
      // half-written; the mutex protects writers, so skip it this round
    }
  }
  return out;
}

// The runs that wait in `acquire` right now. Each rewrites its file on every poll, so an old file is left over.
const waitDir = join(dir, ".waiting");
const pollMs = () => Number(process.env.AREA_LOCK_POLL_MS || 15_000);

function waiters() {
  let files;
  try {
    files = readdirSync(waitDir);
  } catch {
    return [];
  }
  const out = [];
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    try {
      const w = JSON.parse(readFileSync(join(waitDir, f), "utf8"));
      const fresh = Date.now() - Date.parse(w.at) <= Math.max(120_000, 4 * pollMs());
      if (fresh && Array.isArray(w.areas) && alive(w)) out.push(w);
      else rmSync(join(waitDir, f), { force: true });
    } catch {
      // half-written: skip it this round
    }
  }
  return out;
}

const queueDir = join(dir, ".queue");
const KEEP_MAX_SEC = 3600;
const safe = (s) => s.replace(/[^\w.-]/g, "_");
const inQueue = (a) => a.startsWith("@") && !a.startsWith("@run:");
const staleMs = () => Math.max(120_000, 4 * pollMs());
const areaQueue = (a) => join(queueDir, Buffer.from(a).toString("hex")); // hex: two areas never share a folder
const placeFile = (a, runId) => join(areaQueue(a), `${safe(runId)}.json`);

function freshPlace(p, now) {
  const at = Date.parse(p.at), until = Date.parse(p.until);
  return (now - at <= staleMs()) || (now < until && until - now <= KEEP_MAX_SEC * 1000);
}

function places(area, now = Date.now()) {
  const folder = areaQueue(area);
  let files;
  try {
    files = readdirSync(folder);
  } catch (e) {
    if (e && e.code === "ENOENT") return [];
    throw e;
  }
  const holding = new Set(locks().map((l) => l.runId));
  const out = [];
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    const file = join(folder, f);
    let p;
    try {
      p = JSON.parse(readFileSync(file, "utf8"));
    } catch (e) {
      if (e instanceof SyntaxError || (e && e.code === "ENOENT")) continue; // half-written or already gone
      throw e;
    }
    const since = Date.parse(p.since);
    if (p.area !== area || typeof p.runId !== "string" || Number.isNaN(since)) continue; // not ours to judge: skip it
    if (holding.has(p.runId)) continue;
    if (freshPlace(p, now) && alive(p)) out.push({ ...p, sinceMs: since });
    else rmSync(file, { force: true });
  }
  return out.sort((a, b) => a.sinceMs - b.sinceMs || (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0));
}

function writePlace(area, runId, runDir, until) {
  mkdirSync(areaQueue(area), { recursive: true });
  const file = placeFile(area, runId), now = Date.now();
  let prev;
  try {
    prev = JSON.parse(readFileSync(file, "utf8"));
  } catch {}
  const mine = prev && prev.runId === runId && !Number.isNaN(Date.parse(prev.since)) && freshPlace(prev, now);
  const rec = { runId, runDir, area, since: mine ? prev.since : new Date(now).toISOString(), ...(running(runId) ? { marker: true } : {}) };
  if (until) rec.until = new Date(until).toISOString();
  else {
    rec.at = new Date(now).toISOString();
    if (mine && Date.parse(prev.until) > now) rec.until = prev.until;
  }
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(rec));
  renameSync(tmp, file);
}

const dropPlace = (area, runId) => rmSync(placeFile(area, runId), { force: true });

async function withMutex(fn) {
  const m = join(dir, ".mutex");
  for (let i = 0; ; i++) {
    try {
      mkdirSync(m);
      break;
    } catch {
      try {
        if (Date.now() - statSync(m).mtimeMs > 60_000) rmSync(m, { recursive: true, force: true });
      } catch {}
      if (i > 600) fail("could not get the lock mutex");
      await sleep(100);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(m, { recursive: true, force: true });
  }
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "acquire") {
  const wi = rest.indexOf("--wait-sec");
  const waitSec = wi >= 0 ? Number(rest[wi + 1]) : 7200;
  const args = wi >= 0 ? rest.filter((_, i) => i !== wi && i !== wi + 1) : rest;
  const [runId, runDir, ...raw] = args;
  if (!runId || !runDir) fail("usage: area-lock acquire <run-id> <run-dir> <area>...");
  const ignorable = (a) => /\.md$/i.test(a) || /(^|\/)docs$/.test(a) || /(^|\/)(tests?|__tests__|specs?)$/.test(a);
  const asked = [...new Set((raw.length ? raw : ["*"]).flatMap((a) => a.split(",")).map(norm).filter(Boolean))];
  const ignored = asked.filter(ignorable);
  let areas = asked.filter((a) => !ignorable(a));
  if (ignored.length) console.log(`not locked (merge safely): ${ignored.join(", ")}`);
  if (!areas.length) areas = [`@run:${runId}`];
  const queued = areas.filter(inQueue);
  if (queued.length > 1) fail(`one "@" area per request (${queued.join(", ")}): acquire them in separate calls`);
  const deadline = Date.now() + waitSec * 1000;
  let told = "";
  const waitFile = join(runDir, "area-wait.json");
  const waiterFile = join(waitDir, `${runId.replace(/[^\w.-]/g, "_")}.json`);
  const clearWait = () => {
    for (const f of [waitFile, waiterFile]) {
      try {
        rmSync(f, { force: true });
      } catch {}
    }
  };
  process.on("exit", clearWait);
  const began = Date.now();
  let blocked = false;
  const lockWaitDir = process.env.FACTORY_TEST_SLOT_WAIT_DIR || "";
  const noteWait = () => {
    if (!blocked || !lockWaitDir) return;
    const ms = Date.now() - began;
    if (!(ms > 0)) return;
    try {
      const file = join(lockWaitDir, `${began}-${process.pid}.lockwait`);
      writeFileSync(`${file}.tmp`, `${Math.trunc(ms)}\n`);
      renameSync(`${file}.tmp`, file);
    } catch {}
  };
  for (;;) {
    let blocker;
    try {
      blocker = await withMutex(() => {
        const all = locks();
        const others = all.filter((l) => l.runId !== runId);
        const holdsAny = all.some((l) => l.runId === runId);
        const queueArea = holdsAny ? undefined : areas.find(inQueue);
        let found = others.find((l) => l.areas.some((x) => areas.some((a) => overlaps(a, x))));
        if (!found && queueArea) {
          const line = places(queueArea);
          const own = line.find((p) => p.runId === runId);
          const ahead = line.find((p) => p.runId !== runId && (!own || own.sinceMs - p.sinceMs > 0 || (own.sinceMs === p.sinceMs && p.runId < runId)));
          if (ahead) found = { runId: ahead.runId, areas: [queueArea], at: ahead.since, inLine: true };
        }
        if (found) {
          if (queueArea) writePlace(queueArea, runId, runDir);
          return found;
        }
        const name = `${runId.replace(/[^\w.-]/g, "_")}__${Date.now()}.json`;
        const issue = /^[1-9]\d{0,9}$/.test(process.env.FACTORY_VAR_ISSUE ?? "") ? Number(process.env.FACTORY_VAR_ISSUE) : undefined;
        writeFileSync(join(dir, name), JSON.stringify({ runId, runDir, areas, ...(issue ? { issue } : {}), at: new Date().toISOString(), ...(running(runId) ? { marker: true } : {}) }));
        if (queueArea) {
          try {
            dropPlace(queueArea, runId);
          } catch {}
        }
        return undefined;
      });
    } catch (e) {
      clearWait();
      console.error(`area-lock: could not read or keep the line for ${areas.join(", ")} (${e && e.message}); run the step again`);
      process.exit(2);
    }
    if (!blocker) {
      noteWait();
      clearWait();
      console.log(`LOCKED: ${areas.join(", ")}`);
      process.exit(0);
    }
    blocked = true;
    const msg = blocker.inLine ? `waiting for run ${blocker.runId}, which is ahead in line (${blocker.areas.join(", ")})` : `waiting for run ${blocker.runId} (${blocker.areas.join(", ")})`;
    if (msg !== told) console.log(msg);
    told = msg;
    try {
      const tmp = `${waitFile}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ runId, waitingFor: blocker.runId, areas: blocker.areas, ...(blocker.issue ? { issue: blocker.issue } : {}), since: blocker.at, at: new Date().toISOString() }));
      renameSync(tmp, waitFile);
    } catch {}
    noteWait();
    try {
      mkdirSync(waitDir, { recursive: true });
      const tmp = `${waiterFile}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ runId, runDir, areas, at: new Date().toISOString(), ...(running(runId) ? { marker: true } : {}) }));
      renameSync(tmp, waiterFile);
    } catch {}
    if (Date.now() > deadline) {
      noteWait();
      clearWait();
      console.log(`TIMEOUT: ${msg}`);
      process.exit(1);
    }
    await sleep(pollMs());
  }
} else if (cmd === "release") {
  const [runId, ...only] = rest;
  if (!runId) fail("usage: area-lock release <run-id> [area...]");
  const prefix = `${runId.replace(/[^\w.-]/g, "_")}__`;
  const drop = only.flatMap((a) => a.split(",")).map(norm).filter(Boolean);
  await withMutex(() => {
    for (const f of readdirSync(dir)) {
      if (!f.startsWith(prefix)) continue;
      if (!drop.length) {
        rmSync(join(dir, f), { force: true });
        continue;
      }
      let l;
      try {
        l = JSON.parse(readFileSync(join(dir, f), "utf8"));
      } catch {
        continue; // half-written or unreadable: leave it
      }
      const keep = l.areas.filter((a) => !drop.includes(a));
      if (keep.length === l.areas.length) continue;
      if (keep.length) writeFileSync(join(dir, f), JSON.stringify({ ...l, areas: keep }));
      else rmSync(join(dir, f), { force: true });
    }
  });
  console.log(drop.length ? `released: ${drop.join(", ")}` : "released");
} else if (cmd === "busy") {
  const [runId, ...raw] = rest;
  const areas = raw.flatMap((a) => a.split(",")).map(norm).filter(Boolean);
  if (!runId || !areas.length) fail("usage: area-lock busy <run-id> <area>...");
  const hits = (l) => l.runId !== runId && l.areas.some((x) => areas.some((a) => overlaps(a, x)));
  console.log(await withMutex(() => {
    const held = locks().find(hits);
    if (held) return `BUSY: run ${held.runId} holds ${held.areas.join(", ")}`;
    const waits = waiters().find(hits);
    if (waits) return `BUSY: run ${waits.runId} waits for ${waits.areas.join(", ")}`;
    const now = Date.now();
    for (const a of areas.filter(inQueue)) {
      const kept = places(a).find((p) => p.runId !== runId && Date.parse(p.until) > now);
      if (kept) return `BUSY: run ${kept.runId} waits for ${a}`;
    }
    return "QUIET";
  }));
} else if (cmd === "waiting") {
  const [runId, area] = rest;
  if (!runId || !area) fail("usage: area-lock waiting <run-id> <area>");
  const ids = await withMutex(() => {
    const now = Date.now();
    const out = waiters().filter((w) => w.runId !== runId && w.areas.some((x) => overlaps(norm(area), x))).map((w) => w.runId);
    if (inQueue(norm(area))) for (const p of places(norm(area))) if (p.runId !== runId && Date.parse(p.until) > now && !out.includes(p.runId)) out.push(p.runId);
    return out;
  });
  for (const id of ids) console.log(id);
} else if (cmd === "keep-place") {
  const [runId, runDir, rawArea, secs] = rest;
  const area = norm(rawArea ?? "");
  if (!runId || !runDir || !area || !/^[1-9]\d{0,9}$/.test(secs ?? "")) fail("usage: area-lock keep-place <run-id> <run-dir> <area> <seconds>");
  if (!inQueue(area)) fail(`keep-place takes an area that starts with "@" (not @run:…), not "${area}"`);
  const sec = Math.min(Number.parseInt(secs, 10), KEEP_MAX_SEC);
  let text;
  try {
    text = await withMutex(() => {
      if (locks().some((l) => l.runId === runId && l.areas.includes(area))) return `HELD: ${area}`;
      const until = Date.now() + sec * 1000;
      writePlace(area, runId, runDir, until);
      return `KEPT: ${area} until ${new Date(until).toISOString()}${Number(secs) > KEEP_MAX_SEC ? ` (at most ${KEEP_MAX_SEC} s)` : ""}`;
    });
  } catch (e) {
    fail(`could not keep the place for ${area}: ${e && e.message}`);
  }
  console.log(text);
} else if (cmd === "queue") {
  const [area] = rest;
  if (!area) fail("usage: area-lock queue <area>");
  for (const id of await withMutex(() => places(norm(area)).map((p) => p.runId))) console.log(id);
} else if (cmd === "list") {
  for (const l of locks()) console.log(`${l.runId}  ${l.areas.join(", ")}  since ${l.at}`);
} else {
  fail("usage: area-lock acquire <run-id> <run-dir> <area>... [--wait-sec N] | release <run-id> [area...] | busy <run-id> <area>... | waiting <run-id> <area> | keep-place <run-id> <run-dir> <area> <seconds> | queue <area> | list");
}
