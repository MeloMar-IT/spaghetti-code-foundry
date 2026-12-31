// Urgent alerts (#1035): a rollback, a server that does not answer, a red `main` and a target far out of budget go through every
// notification channel the owner has set up, at most once for each incident, and say what the Foundry already does about it.
// Pure rules and the small record of what was sent; the channels are the caller's (src/server/alert-service.ts).
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { acquireLock, lockHolder, releaseLock } from "../home-migrate.js";
import type { Incident } from "../monitor/incidents.js";
import { noticeText, type SpentTarget } from "./budget.js";

export const ALERTS_FILE = "reliability-alerts.json";
export const alertsFile = (dir: string): string => join(dir, ALERTS_FILE);
/** A target is far out of budget when it used at least this many times what its objective allows (and at least 2 bad events). */
export const FAR_FACTOR = 2;
export const FAR_MIN_USED = 2;
/**
 * The newest alerts that are remembered; an incident older than that is long over. Dependency keys do not count and are never
 * dropped for being old (#1611): an outage can stay open for any time. A newer period of the same dependency replaces its key.
 */
export const MAX_REMEMBERED = 300;

/** Plugin alerts (#1774) have their own group of remembered keys, so built-in keys and plugin keys never push each other out. */
export const MAX_REMEMBERED_PLUGIN = 1000;
export const PLUGIN_KEY_PREFIX = "plugin|";

export type AlertKind = "rollback" | "no-answer" | "red-main" | "budget" | "dependency" | "plugin";
export interface Alert {
  /** One per incident: it is never sent twice. */
  key: string;
  kind: AlertKind;
  title: string;
  /** What happened, and what the Foundry already does about it. */
  text: string;
}

/** A value from a record, as plain text. */
const plain = (v: string | undefined, fallback: string): string => (v ?? "").replace(/[^\w./:@#-]/g, "").slice(0, 100) || fallback;

const DOES_POSTMORTEM = "It writes a postmortem for it.";

/** The alert for a new incident, or undefined when its kind is not urgent. Pure. */
export function alertFor(i: Incident): Alert | undefined {
  const key = `incident|${i.id}`;
  if (i.kind === "self-update" && i.evidence.trigger === "rollback") {
    const sha = plain(i.evidence.commit, "an update").slice(0, 7);
    return { key, kind: "rollback", title: "Foundry · update rolled back", text: `The self-update to ${sha} was rolled back. The Foundry went back to the version that worked before and stays on it. ${DOES_POSTMORTEM}` };
  }
  if (i.kind === "watchdog-restart") {
    return { key, kind: "no-answer", title: "Foundry · server did not answer", text: `The server stopped answering and the watchdog restarted it. Work goes on from where it stopped. ${DOES_POSTMORTEM}` };
  }
  if (i.kind === "red-branch" && i.evidence.branch === "main") {
    const repo = plain(i.repo, "a repository");
    return { key, kind: "red-main", title: "Foundry · main is red", text: `The branch main of ${repo} has been red for more than an hour. The Foundry makes a bug story for the red build and keeps watching it. ${DOES_POSTMORTEM}` };
  }
  return undefined;
}

/** The targets that are far out of budget: a spent target that used at least twice what its objective allows. */
export function farTargets(targets: readonly SpentTarget[]): SpentTarget[] {
  return targets.filter((t) => t.used >= FAR_MIN_USED && t.used >= FAR_FACTOR * t.allowed);
}

/** The alert for a repository whose error budget is far overspent, once for each budget period (`since`). Undefined when no target is far out. */
export function budgetAlert(repo: string, since: string, targets: readonly SpentTarget[]): Alert | undefined {
  const far = farTargets(targets);
  if (!far.length) return undefined;
  return { key: `budget|${repo.toLowerCase()}|${since}`, kind: "budget", title: "Foundry · far out of error budget", text: noticeText(repo, far) };
}

/** Why the Foundry did not get a dependency back. Unset: there is no repair for it. */
export type RepairOutcome = "remote" | "not-installed" | "start-failed" | "still-down";

const DID: Record<RepairOutcome, string> = {
  remote: "The service runs outside this server, so the Foundry does not start it.",
  "not-installed": "The service is not installed, so the Foundry cannot start it.",
  "start-failed": "The Foundry tried to start the service and that failed.",
  "still-down": "The Foundry started the service and it still does not answer.",
};

const FIXES: Record<string, string> = {
  "container-service": "scf containers install",
  docker: "start Docker",
  "claude-sign-in": "claude setup-token",
  "codex-sign-in": "codex login",
  "gh-sign-in": "install gh, then run gh auth login",
  disk: "free space on the disk of the data folder, or lower limits.min_free_gb",
};

const MAX_DEPENDENCY_TEXT = 500;

/** The alert for something runs depend on that is down (#1599), once for each down period (`since`). */
export function dependencyAlert(d: { id: string; name: string; reason: string; fix?: string; since: string; did?: RepairOutcome }): Alert {
  const holds = d.id === "container-service" || d.id === "docker";
  const fix = d.did === "remote" ? "run `scf containers install` on the host computer" : (d.fix ?? FIXES[d.id]);
  const about = [
    d.reason.endsWith(".") ? d.reason : `${d.reason}.`,
    d.did ? DID[d.did] : "The Foundry cannot fix this itself.",
    ...(holds ? ["New runs wait until it is back."] : []),
  ].join(" ");
  const tail = fix ? ` Fix: ${fix}` : "";
  // the fix is never cut off: the reason gives way
  const text = `${about.slice(0, MAX_DEPENDENCY_TEXT - tail.length)}${tail}`;
  return { key: `dependency|${d.id}|${d.since}`, kind: "dependency", title: `Foundry · ${d.name} is down`, text };
}

// ---- what was sent, and what is still being sent

/** A delivery is tried this often, the first time included; then the alert is kept as failed. */
export const MAX_ATTEMPTS = 3;
/** The wait after the first attempt; each next wait is 5 times longer (1 min, then 5 min). */
export const RETRY_BASE_MS = 60_000;
export const retryDelayMs = (attempts: number): number => RETRY_BASE_MS * 5 ** (attempts - 1);

/** An alert that not every channel got yet. */
export interface PendingAlert {
  alert: Alert;
  /** When it was first queued. */
  at: string;
  /** Attempts started; counted on disk before anything is sent, so the bound holds when a later save fails. */
  attempts: number;
  /** The channels that got it: they are not used again for this alert. */
  done: string[];
  /** The earliest time of the next attempt (backoff). Not set: due now. */
  next?: string;
}

/** An alert that not every channel got after its last attempt. A person can send it again (`scf alerts retry`). */
export interface FailedAlert extends Omit<PendingAlert, "next"> { failedAt: string }

/**
 * Four files. What was sent is in `reliability-alerts.json`, in the form of every older build, with built-in keys only. The plugin
 * keys, the pending alerts and the failed alerts each have their own file: an older build never reads or writes them, so its saves
 * cannot drop a plugin key, an unfinished delivery or a failed alert. The main file also holds a copy of the plugin keys with
 * placeholder times in 1970, so 0.14.0 (which reads plugin keys there) reads them as sent after a rollback. `plugin` numbers the plugin keys in the order they were seen
 * (`next` is the next number), so a changed clock cannot change which key is forgotten.
 */
export interface AlertRecord {
  version: 1;
  sent: Record<string, string>;
  plugin: Record<string, number>;
  next: number;
  pending: Record<string, PendingAlert>;
  failed: Record<string, FailedAlert>;
}
/** `reliability-alerts-pending.json` next to `reliability-alerts.json`. */
export const pendingFile = (file: string): string => file.replace(/\.json$/, "-pending.json");
export const pluginFile = (file: string): string => file.replace(/\.json$/, "-plugin.json");
export const failedFile = (file: string): string => file.replace(/\.json$/, "-failed.json");

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isTime = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function pendingOf(key: string, v: unknown): PendingAlert | undefined {
  if (!isObject(v) || !isObject(v.alert) || !isTime(v.at) || !Number.isInteger(v.attempts) || !Array.isArray(v.done)) return undefined;
  const a = v.alert;
  if (a.key !== key || typeof a.kind !== "string" || typeof a.title !== "string" || typeof a.text !== "string") return undefined;
  if (!v.done.every((c): c is string => typeof c === "string")) return undefined;
  if (v.next !== undefined && !isTime(v.next)) return undefined;
  return { alert: { key, kind: a.kind as AlertKind, title: a.title, text: a.text }, at: v.at, attempts: v.attempts as number, done: v.done, ...(v.next !== undefined ? { next: v.next } : {}) };
}

function failedOf(key: string, v: unknown): FailedAlert | undefined {
  const p = pendingOf(key, v);
  if (!p || !isObject(v) || !isTime(v.failedAt)) return undefined;
  const { next: _next, ...rest } = p;
  return { ...rest, failedAt: v.failedAt };
}

/** The parsed file, or undefined when it is not there. Anything else is thrown, so a change never replaces a file it did not read. */
function readJson(file: string): unknown {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  return JSON.parse(text);
}

/** The `name` entries of one record file; a file that is not there is empty. One entry that is not valid is thrown. */
function readPart<T>(file: string, name: "sent" | "pending" | "failed", entry: (key: string, v: unknown) => T | undefined): Record<string, T> {
  const j = readJson(file);
  if (j === undefined) return {};
  const part = isObject(j) && j.version === 1 ? j[name] : undefined;
  if (!isObject(part)) throw new Error("not an alert record");
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(part)) {
    const e = entry(k, v);
    if (e === undefined) throw new Error("not an alert record");
    out[k] = e;
  }
  return out;
}

const isPluginKey = (k: string): boolean => k.startsWith(PLUGIN_KEY_PREFIX);

/** A copy of a plugin key in the main file has a time in the first second after 1970: one placeholder per kept key. */
const MIRROR_SPAN_MS = MAX_REMEMBERED_PLUGIN;
const isMirrorTime = (t: string): boolean => Date.parse(t) < MIRROR_SPAN_MS;

/** `isSent` and `markSent` hide that plugin keys have their own numbered list. */
const isSent = (rec: AlertRecord, key: string): boolean => (isPluginKey(key) ? rec.plugin[key] !== undefined : rec.sent[key] !== undefined);
function markSent(rec: AlertRecord, key: string, at: string): void {
  if (isPluginKey(key)) rec.plugin[key] = rec.next++;
  else rec.sent[key] = at;
}
const forget = (rec: AlertRecord, key: string): void => {
  delete rec.sent[key];
  delete rec.plugin[key];
};

/** What each file held when it was read, so a save writes the plugin and failed files only when they changed. */
const loaded = new WeakMap<AlertRecord, { plugin: string; failed: string }>();

/** All files. Throws when one of them is there and cannot be read as a record. */
function loadRecord(file: string): AlertRecord {
  const sent = readPart(file, "sent", (_, v) => (isTime(v) ? v : undefined));
  const pj = readJson(pluginFile(file));
  const plugin: Record<string, number> = {};
  let next = 0;
  if (pj !== undefined) {
    if (!isObject(pj) || pj.version !== 1 || !isObject(pj.sent) || !isCount(pj.next)) throw new Error("not an alert record");
    for (const [k, v] of Object.entries(pj.sent)) {
      if (!isCount(v)) throw new Error("not an alert record");
      plugin[k] = v;
    }
    next = pj.next;
  }
  const rec: AlertRecord = { version: 1, sent, plugin, next, pending: readPart(pendingFile(file), "pending", pendingOf), failed: readPart(failedFile(file), "failed", failedOf) };
  loaded.set(rec, { plugin: pluginBody(rec) ?? "", failed: failedBody(rec) ?? "" });
  // Plugin keys in the main file move over, oldest first. A copy (placeholder time) is a claim only when the plugin file lacks the key;
  // a real time means an older build sent or saw the key again, so it is the newest.
  rec.next = Math.max(rec.next, ...Object.values(rec.plugin).map((n) => n + 1));
  const moved = Object.entries(sent).filter(([k]) => isPluginKey(k)).sort((a, b) => Date.parse(a[1]) - Date.parse(b[1]));
  for (const [k, t] of moved) {
    delete sent[k];
    if (!isMirrorTime(t) || rec.plugin[k] === undefined) rec.plugin[k] = rec.next++;
  }
  rec.next = Math.max(rec.next, ...Object.values(rec.plugin).map((n) => n + 1));
  // a failed alert is sent and not pending, also when a change stopped between two files
  for (const [k, f] of Object.entries(rec.failed)) {
    delete rec.pending[k];
    if (!isSent(rec, k)) markSent(rec, k, f.at);
  }
  // a pending alert that is also recorded as sent is done (a save that stopped between the files)
  for (const k of Object.keys(rec.pending)) if (isSent(rec, k)) delete rec.pending[k];
  return rec;
}

const emptyRecord = (): AlertRecord => ({ version: 1, sent: {}, plugin: {}, next: 0, pending: {}, failed: {} });

/** The record for a plain look; empty when it cannot be read. Never saved. */
export function readAlerts(file: string): AlertRecord {
  try {
    return loadRecord(file);
  } catch {
    return emptyRecord();
  }
}

/**
 * The pending alerts that are due at `now`, or undefined when the record cannot be read: that is not "nothing is pending", and the
 * caller says so. Without a lock; the delivery itself starts under the lock.
 */
export function pendingAlerts(file: string, now: Date): Alert[] | undefined {
  try {
    return Object.values(loadRecord(file).pending).filter((p) => isDue(p, now.getTime())).map((p) => p.alert);
  } catch {
    return undefined;
  }
}

/** The failed alerts, oldest first. Throws when the record cannot be read, so a caller can say so. */
export function failedAlerts(file: string): FailedAlert[] {
  return Object.values(loadRecord(file).failed);
}

/** `dependency|<id>|` for the key of a dependency alert: what the keys of all its down periods start with. */
const dependencyGroup = (key: string): string | undefined => (key.startsWith("dependency|") ? key.slice(0, key.lastIndexOf("|") + 1) : undefined);

/** The plugin keys that were seen last, newest first, with their number. */
function keptPlugin(rec: AlertRecord): [string, number][] {
  return Object.entries(rec.plugin).sort((a, b) => b[1] - a[1]).slice(0, MAX_REMEMBERED_PLUGIN);
}

/** The plugin file: the plugin keys that were seen last, by their number; null when there are none. */
function pluginBody(rec: AlertRecord): string | null {
  const kept = keptPlugin(rec);
  return kept.length ? JSON.stringify({ version: 1, next: rec.next, sent: Object.fromEntries(kept) }) : null;
}
const failedBody = (rec: AlertRecord): string | null => (Object.keys(rec.failed).length ? JSON.stringify({ version: 1, failed: rec.failed }) : null);

/** The copy of the plugin keys in the main file: placeholder times in the first second after 1970, the oldest key first. */
function mirrorOf(rec: AlertRecord): Record<string, string> {
  return Object.fromEntries(keptPlugin(rec).reverse().map(([k], i) => [k, new Date(i).toISOString()]));
}

/**
 * The main file, in the form every older build reads: `sent` with times. It holds the newest 300 built-in keys, every dependency key,
 * and a copy of the plugin keys with placeholder times near 1970. A build from before plugin alerts then drops the copies first,
 * never a built-in key; 0.14.0 reads them as sent. This build trusts the plugin file, not the copy times.
 */
function mainBody(rec: AlertRecord): string {
  const entries = Object.entries(rec.sent);
  const others = entries.filter(([k]) => !dependencyGroup(k)).sort((a, b) => Date.parse(b[1]) - Date.parse(a[1])).slice(0, MAX_REMEMBERED);
  return JSON.stringify({ version: 1, sent: { ...Object.fromEntries([...entries.filter(([k]) => dependencyGroup(k)), ...others]), ...mirrorOf(rec) } });
}

/**
 * Rewrites the copy of the plugin keys in the main file when it does not match the plugin keys (a record of the old layout).
 * Under the lock; writes nothing when the copy is right. False when the record could not be read, locked or saved.
 */
export function backfillMirror(file: string): boolean {
  return update(file, (rec) => {
    const j = readJson(file);
    const have: Record<string, unknown> = {};
    if (isObject(j) && isObject(j.sent)) for (const [k, v] of Object.entries(j.sent)) if (isPluginKey(k)) have[k] = v;
    const want = mirrorOf(rec);
    const same = Object.keys(want).length === Object.keys(have).length && Object.entries(want).every(([k, v]) => have[k] === v);
    return !same;
  });
}

/**
 * How a change is saved. The order is what a stop between two files leaves behind:
 * - normal: built-in keys with the copy of the plugin keys (main file), plugin file, pending, failed. A key is sent before it stops
 *   being pending, and a claim is in the main file (which 0.14.0 reads) before it is only in the plugin file.
 * - fail: the failed alert first. The payload is then on disk before the alert counts as sent, and a stop in between leaves it pending.
 * A manual retry uses the normal order: a stop after the key left `sent` but before `failed` changed still reads as failed.
 */
type Change = boolean | "fail";

function saveAlerts(file: string, rec: AlertRecord, how: Change): void {
  const tmp = `${file}.${process.pid}.tmp`;
  const put = (to: string, body: string | null) => {
    try {
      if (body === null) return void rmSync(to, { force: true });
      // flushed before the rename: a power cut must not leave an empty record, which would stop every alert
      writeFileSync(tmp, body, { mode: 0o600, flush: true });
      renameSync(tmp, to);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  };
  const before = loaded.get(rec);
  const changedOnly = (to: string, body: string | null, was: string | undefined) => {
    if ((body ?? "") !== was) put(to, body);
  };
  const steps = [
    () => put(file, mainBody(rec)),
    () => changedOnly(pluginFile(file), pluginBody(rec), before?.plugin),
    () => put(pendingFile(file), Object.keys(rec.pending).length ? JSON.stringify({ version: 1, pending: rec.pending }) : null),
    () => changedOnly(failedFile(file), failedBody(rec), before?.failed),
  ];
  const order = how === "fail" ? [3, 0, 1, 2] : [0, 1, 2, 3];
  // steps: 0 main (with the copy), 1 plugin file, 2 pending, 3 failed
  for (const i of order) steps[i]?.();
}

/** How long a change waits for another server on the same data folder. */
const LOCK_WAIT_MS = 1000;

/**
 * Reads the record, changes it and saves it when `change` says so, under a lock so two servers never save over each other.
 * False when it could not be read, locked or saved. Never throws.
 */
function update(file: string, change: (rec: AlertRecord) => Change): boolean {
  const lock = `${file}.lock`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    // no change spans a wait, so a lock with this pid is left from an earlier process that had the same one
    if (lockHolder(lock) === process.pid) rmSync(lock, { recursive: true, force: true });
    if (!acquireLock(lock, LOCK_WAIT_MS)) return false;
    try {
      const rec = loadRecord(file);
      const how = change(rec);
      if (how) saveAlerts(file, rec, how);
      return true;
    } finally {
      releaseLock(lock);
    }
  } catch {
    return false;
  }
}

/**
 * Records new alerts as pending, before any of them is sent, and answers the keys of the given alerts that still have to be
 * delivered. Undefined when the record cannot be read or written: nothing is then to be sent (better silent than twice). Never throws.
 */
export function queueAlerts(file: string, alerts: readonly Alert[], now: Date): string[] | undefined {
  const keys = new Set<string>();
  const saved = update(file, (rec) => {
    let changed = false;
    for (const a of alerts) {
      if (isSent(rec, a.key)) {
        // a plugin alert that still fires is seen again: it gets the next number, so the record forgets it only after 1000 other
        // plugin keys were seen since. The number counts observations, not time: a changed clock cannot reorder them.
        if (isPluginKey(a.key)) {
          rec.plugin[a.key] = rec.next++;
          changed = true;
        }
        continue;
      }
      keys.add(a.key);
      if (rec.pending[a.key]) continue;
      // the period that ended is never claimed again: its key can go. Not by time, which a changed clock would get wrong.
      const group = dependencyGroup(a.key);
      if (group) for (const list of [rec.sent, rec.pending]) for (const k of Object.keys(list)) if (k.startsWith(group)) delete list[k];
      rec.pending[a.key] = { alert: { key: a.key, kind: a.kind, title: a.title, text: a.text }, at: now.toISOString(), attempts: 0, done: [] };
      changed = true;
    }
    return changed;
  });
  return saved ? [...keys] : undefined;
}

/** Whether a pending alert may be tried at `nowMs`. A wait that ends more than the longest backoff ahead is a changed clock: it counts as over. */
function isDue(p: PendingAlert, nowMs: number): boolean {
  if (p.next === undefined) return true;
  const at = Date.parse(p.next);
  return nowMs >= at || at - nowMs > retryDelayMs(MAX_ATTEMPTS - 1);
}

/**
 * The alert moves from pending to sent and failed. A failed alert is never dropped by a limit or a newer period: it stays until a
 * person retries it (`scf alerts retry`), so its payload is not lost.
 */
function failIn(rec: AlertRecord, p: PendingAlert, now: Date): void {
  const { next: _next, ...rest } = p;
  rec.failed[p.alert.key] = { ...rest, failedAt: now.toISOString() };
  markSent(rec, p.alert.key, p.at);
  delete rec.pending[p.alert.key];
}

/** Attempts used up, and the owner of the last one is done with it (or gone): the caller decides between sent and failed. */
export interface ExhaustedDelivery { exhausted: PendingAlert }

/**
 * Counts an attempt for a pending alert and saves that, before it is sent, and sets the earliest time of the next attempt (the last
 * attempt has no next one). The caller holds the delivery (`claimDelivery`). Undefined when there is nothing to send: it is not
 * pending or its wait is not over. `{ exhausted }`: the attempts are used up; nothing was changed, and the caller settles the alert
 * (every channel got it) or fails it (`failAlert`). "error": the record cannot be read or written.
 */
export function startDelivery(file: string, key: string, now: Date = new Date()): PendingAlert | ExhaustedDelivery | "error" | undefined {
  let out: PendingAlert | ExhaustedDelivery | undefined;
  const saved = update(file, (rec) => {
    const p = rec.pending[key];
    if (!p) return false;
    if (p.attempts >= MAX_ATTEMPTS) {
      out = { exhausted: p };
      return false;
    }
    if (!isDue(p, now.getTime())) return false;
    p.attempts++;
    if (p.attempts >= MAX_ATTEMPTS) delete p.next;
    else p.next = new Date(now.getTime() + retryDelayMs(p.attempts)).toISOString();
    out = p;
    return true;
  });
  return saved ? out : "error";
}

/** After the last attempt: the alert is kept as failed, with the channels that got it. False when the record could not be written. Never throws. */
export function failAlert(file: string, key: string, now: Date = new Date()): boolean {
  return update(file, (rec) => {
    const p = rec.pending[key];
    if (!p) return false;
    failIn(rec, p, now);
    return "fail";
  });
}

/**
 * Failed alerts become pending again, with no attempts and the channels that got them kept. The keys that were queued again; undefined
 * when the record cannot be read or written. Never throws.
 */
export function retryFailed(file: string, which: readonly string[] | "all", now: Date = new Date()): string[] | undefined {
  const out: string[] = [];
  const saved = update(file, (rec) => {
    for (const k of which === "all" ? Object.keys(rec.failed) : which) {
      const f = rec.failed[k];
      if (!f) continue;
      delete rec.failed[k];
      forget(rec, k);
      const { failedAt: _failedAt, ...rest } = f;
      rec.pending[k] = { ...rest, attempts: 0, at: now.toISOString() };
      out.push(k);
    }
    return out.length > 0;
  });
  return saved ? out : undefined;
}

/** Records that one channel got a pending alert. False when the record could not be written. Never throws. */
export function markDelivered(file: string, key: string, channel: string): boolean {
  return update(file, (rec) => {
    const p = rec.pending[key];
    if (!p || p.done.includes(channel)) return false;
    p.done.push(channel);
    return true;
  });
}

/** Pending alerts become sent. False when the record could not be written: they then stay pending. Never throws. */
export function settleAlerts(file: string, keys: readonly string[]): boolean {
  return update(file, (rec) => {
    let changed = false;
    for (const k of keys) {
      const p = rec.pending[k];
      if (!p) continue;
      markSent(rec, k, p.at);
      delete rec.pending[k];
      changed = true;
    }
    return changed;
  });
}

/** Gives back the attempt of a delivery that a stop cut short. False when the record could not be written. Never throws. */
export function releaseDelivery(file: string, key: string): boolean {
  return update(file, (rec) => {
    const p = rec.pending[key];
    if (!p || p.attempts < 1) return false;
    p.attempts--;
    delete p.next; // the cut attempt did not count, so it is not waited for
    return true;
  });
}
