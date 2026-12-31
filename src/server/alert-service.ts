import { redactText } from "../credentials/redact.js";
import { factoryHome } from "../home.js";
import type { Incident } from "../monitor/incidents.js";
import { builtInChannels, notifyAlertCommand, type Notice } from "../notify.js";
import { suppliedNoticeChannels } from "../notice-channels/contract.js";
import { refOf } from "../notices.js";
import { appBase } from "../public-url.js";
import { claimDelivery } from "../reliability/alert-owner.js";
import { alertFor, alertsFile, backfillMirror, failAlert, markDelivered, MAX_ATTEMPTS, pendingAlerts, pendingFile, queueAlerts, releaseDelivery, settleAlerts, startDelivery, type Alert } from "../reliability/alerts.js";
import type { ApiContext } from "./server.js";

const MAX_MESSAGE = 600;

/** `done` settles when `signal` is aborted (never without a signal). `dispose` removes the listener: call it when the wait is over, or a long-lived signal collects one per delivery. */
function cancelled(signal: AbortSignal | undefined): { done: Promise<void>; dispose: () => void } {
  let onAbort: (() => void) | undefined;
  const done = new Promise<void>((resolve) => {
    if (!signal) return;
    if (signal.aborted) return resolve();
    onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return { done, dispose: () => { if (onAbort) signal?.removeEventListener("abort", onAbort); } };
}

/** The deliveries this process is busy with, so the same alert is not sent twice at the same time. */
const inFlight = new Set<string>();
/** Ownership kept after an attempt, because a success is not recorded yet: no other server may finalize that alert without it. */
const owned = new Map<string, () => void>();

const recordFile = (): string => alertsFile(process.env.FACTORY_HOME ?? factoryHome());

/** A channel of one alert, ready to send. `send` answers true when the channel got it. */
type Channel = { id: string; send: () => Promise<boolean> };

/** Every channel the owner has set up, for one alert. */
function channelsOf(ctx: ApiContext, a: Alert, signal: AbortSignal | undefined): Channel[] {
  const cfg = ctx.config();
  const base = appBase(cfg.server.public_url);
  const n: Notice = { title: a.title, message: a.text.slice(0, MAX_MESSAGE), ...(base ? { url: base } : {}) };
  const out: Channel[] = [];
  const notices = ctx.notices;
  if (notices) {
    out.push({
      id: "notices",
      send: async () => {
        try {
          // false when the notice could not be saved: the channel is then not done, and the next attempt records it (the ref keeps it single)
          return notices.record([{ kind: "alert", title: a.title, text: a.text, ...(base ? { link: base } : {}), ref: refOf(`alert|${a.key}`) }]) !== false;
        } catch (e) {
          ctx.diagLog?.(`alert notice failed: ${(e as Error).message}`);
          return false;
        }
      },
    });
  }
  for (const c of builtInChannels(cfg.notify)) {
    out.push({
      id: c.name,
      send: async () => {
        try {
          return (await c.send(n, signal ?? new AbortController().signal)) === true;
        } catch {
          return false;
        }
      },
    });
  }
  for (const h of suppliedNoticeChannels()) out.push({ id: `plugin:${h.name}`, send: () => h.send(n) });
  const command = cfg.notify.command;
  if (command) out.push({ id: "command", send: () => notifyAlertCommand(command, `${a.title}: ${a.text}`.slice(0, MAX_MESSAGE), undefined, signal, refOf(`alert|${a.key}`)) });
  return out;
}

/** The contexts whose record could not be used at the last look: the failure is logged when it starts and when it ends, not each time. */
const recordFailing = new WeakSet<ApiContext>();

/**
 * Tells the log, once, that the record of alerts cannot be used, and once that it can be again. `ok` is the result of a read or
 * write. Only a write that really changed the record (`wrote`) ends the failure: a read that works says nothing about a full disk.
 */
function recordOk(ctx: ApiContext, file: string, ok: boolean, wrote = false): boolean {
  if (ok && wrote && recordFailing.delete(ctx)) ctx.diagLog?.("urgent alerts: the record can be read and written again");
  else if (!ok && !recordFailing.has(ctx)) {
    recordFailing.add(ctx);
    ctx.diagLog?.(`! urgent alerts: nothing is sent, the record cannot be read or written (${file} and ${pendingFile(file)}); this is logged once, until it works again`);
  }
  return ok;
}

/**
 * A key as it goes into a log. A plugin supplies the key of its alerts and it can hold anything, so the log gets the plugin's name
 * and a short fingerprint of the key (`scf alerts list` shows the key itself). Other keys are made by the Foundry; stored secrets are hidden.
 */
function shownKey(key: string): string {
  if (!key.startsWith("plugin|")) return redactText(key).slice(0, 300);
  const name = key.split("|")[1] ?? "";
  return `plugin|${redactText(name).slice(0, 100)}|#${refOf(key).slice(0, 12)}`;
}

/** Channels that got an alert while the record could not be written, per record file and key: they are recorded before the alert is failed. */
const unsaved = new Map<string, Set<string>>();
const flightOf = (file: string, key: string): string => `${file}\n${key}`;

/** Records that a channel got the alert; when that cannot be saved, this process remembers it. */
function saveDelivered(ctx: ApiContext, file: string, key: string, channel: string): boolean {
  const flight = flightOf(file, key);
  const ids = unsaved.get(flight);
  if (recordOk(ctx, file, markDelivered(file, key, channel), true)) {
    ids?.delete(channel);
    if (!ids?.size) unsaved.delete(flight);
    return true;
  }
  unsaved.set(flight, (ids ?? new Set<string>()).add(channel));
  return false;
}

/** Records the successes that could not be saved before. False when one still cannot be: the alert is then not to be failed yet. */
const saveUnsaved = (ctx: ApiContext, file: string, key: string): boolean =>
  [...(unsaved.get(flightOf(file, key)) ?? [])].every((channel) => saveDelivered(ctx, file, key, channel));

/** Every channel got the alert: it is sent. */
function settle(ctx: ApiContext, file: string, key: string): void {
  if (recordOk(ctx, file, settleAlerts(file, [key]), true)) unsaved.delete(flightOf(file, key));
}

/** Ends a delivery. The ownership stays with this process while it knows of a success that the record does not. */
function handBack(flight: string, release: () => void): void {
  inFlight.delete(flight);
  if (unsaved.has(flight)) owned.set(flight, release);
  else {
    owned.delete(flight);
    release();
  }
}

/**
 * Delivers one alert when no one else is delivering it, in this process or another on the same data folder. The ownership is
 * given back only when every channel has answered, also after a stop, so a late success is recorded before anyone else decides.
 */
async function deliverOwned(ctx: ApiContext, file: string, key: string, clock: () => Date, signal: AbortSignal | undefined): Promise<boolean | undefined> {
  const flight = flightOf(file, key);
  if (inFlight.has(flight)) return undefined;
  const release = owned.get(flight) ?? claimDelivery(file, key);
  if (release === "error") return void recordOk(ctx, file, false);
  if (!release) return undefined;
  inFlight.add(flight);
  const running: Promise<unknown>[] = [];
  try {
    return await deliverAlert(ctx, file, key, clock, signal, running);
  } finally {
    if (signal?.aborted) void Promise.allSettled(running).then(() => handBack(flight, release));
    else handBack(flight, release);
  }
}

/**
 * One attempt to deliver a pending alert through the channels that did not get it yet. False when a stop cut it short. The alert
 * counts as sent when every channel got it. After the last attempt it is kept as failed (sent, so it is not sent again on its own,
 * and listed for `scf alerts retry`); else it stays pending, and the next attempt waits for its backoff. `clock` is read when the
 * attempt starts: in a batch the deliveries before this one may have taken minutes, and the wait counts from the real start.
 * The channel calls go into `running`, which may still answer after a stop.
 */
async function deliverAlert(ctx: ApiContext, file: string, key: string, clock: () => Date, signal: AbortSignal | undefined, running: Promise<unknown>[]): Promise<boolean | undefined> {
  const kept = `! urgent alerts: not every channel got ${shownKey(key)} after ${MAX_ATTEMPTS} attempts; it is kept as failed (scf alerts list, scf alerts retry)`;
  saveUnsaved(ctx, file, key);
  const pending = startDelivery(file, key, clock());
  if (pending === "error") return void recordOk(ctx, file, false);
  if (pending && "exhausted" in pending) {
    // the last attempt is over, and its outcome was not recorded: sent when every channel got it, else failed
    const got = new Set([...pending.exhausted.done, ...(unsaved.get(flightOf(file, key)) ?? [])]);
    if (channelsOf(ctx, pending.exhausted.alert, undefined).every((c) => got.has(c.id))) settle(ctx, file, key);
    else if (saveUnsaved(ctx, file, key) && recordOk(ctx, file, failAlert(file, key, clock()), true)) ctx.diagLog?.(kept);
    return true;
  }
  if (!pending) return undefined;
  recordOk(ctx, file, true, true);
  // a channel whose success could not be saved yet got it too: it is not used again
  const got = new Set([...pending.done, ...(unsaved.get(flightOf(file, key)) ?? [])]);
  const channels = channelsOf(ctx, pending.alert, signal).filter((c) => !got.has(c.id));
  let failed = channels.length;
  // each success is recorded as soon as it is known, so a crash does not send that channel again
  const jobs = channels.map(async (c) => {
    if (!(await c.send())) return;
    failed--;
    saveDelivered(ctx, file, key, c.id);
  });
  running.push(...jobs);
  // A cancel does not wait for a slow channel (a Slack call can take 10 s), so a shutdown that waits for this cleanup is never
  // held longer than the command kill takes.
  const cancel = cancelled(signal);
  try {
    await Promise.race([Promise.allSettled(jobs), cancel.done]);
  } finally {
    cancel.dispose();
  }
  if (signal?.aborted) {
    // without this write the cut attempt stays counted; the alert stays pending either way
    if (!recordOk(ctx, file, releaseDelivery(file, key), true)) ctx.diagLog?.(`! urgent alerts: the attempt cut short by a stop could not be given back (${shownKey(key)})`);
    return false;
  }
  ctx.diagLog?.(`urgent alert (${pending.alert.kind}): ${shownKey(key)}`);
  if (failed && pending.attempts < MAX_ATTEMPTS) return true;
  // when this write fails the alert stays pending with its attempts used up, and the next sweep decides
  if (!failed) settle(ctx, file, key);
  else if (saveUnsaved(ctx, file, key) && recordOk(ctx, file, failAlert(file, key, clock()), true)) ctx.diagLog?.(kept);
  return true;
}

/**
 * Sends urgent alerts (#1035) through every channel the owner has set up: macOS, Slack, the notice log for programs and the
 * notify command. At once: quiet hours and the throttle of other notices do not hold them back. Each alert is recorded as
 * pending before anything is sent, and as sent when its channels got it; a failed channel is tried again by the retry sweep
 * (startAlertRetrySweep) after 1 and then 5 minutes, MAX_ATTEMPTS in all, then the alert is kept as failed. A receiver that cannot
 * drop a repeat (`FACTORY_ALERT_ID` and the notice ref are the stable ids) can still get one twice when a crash comes between its
 * success and the write that records it. Never throws. Returns how many alerts were tried and not cut short.
 */
export async function sendAlerts(ctx: ApiContext, alerts: readonly Alert[], now: Date = new Date(), signal?: AbortSignal): Promise<number> {
  try {
    if (process.env.FACTORY_NO_NOTIFY === "1" || !alerts.length || signal?.aborted) return 0;
    const file = recordFile();
    const began = performance.now();
    const clock = () => new Date(now.getTime() + (performance.now() - began));
    let sent = 0;
    // the whole batch is queued first: what a stop or a crash leaves unsent is sent after the next start
    const keys = queueAlerts(file, alerts, now);
    recordOk(ctx, file, !!keys);
    for (const key of keys ?? []) {
      if (signal?.aborted) break;
      if (await deliverOwned(ctx, file, key, clock, signal)) sent++;
    }
    return sent;
  } catch {
    return 0;
  }
}

/** Sends the pending alerts whose backoff is over, whether or not a source offers them again. A record that cannot be read is logged once. Never throws. */
export async function resumeAlerts(ctx: ApiContext, signal?: AbortSignal, now: Date = new Date()): Promise<number> {
  try {
    if (process.env.FACTORY_NO_NOTIFY === "1" || signal?.aborted) return 0;
    const file = recordFile();
    const due = pendingAlerts(file, now);
    if (!recordOk(ctx, file, !!due) || !due?.length) return 0;
    return await sendAlerts(ctx, due, now, signal);
  } catch {
    return 0;
  }
}

/** How often the server tries the pending alerts (the backoff decides which are due). */
export const ALERT_RETRY_SWEEP_MS = 60_000;

/**
 * Tries the pending alerts now and then every `everyMs`. One sweep at a time: a tick while one runs answers that one. `stop()` cancels
 * a delivery in progress and settles when its cleanup is done. `tick` never rejects.
 */
export function startAlertRetrySweep(
  ctx: ApiContext,
  o: { off?: () => boolean; everyMs?: number | undefined; now?: () => Date },
): { stop: () => Promise<void>; tick: () => Promise<number> } {
  let stopped = false;
  let current: Promise<number> | undefined;
  const cancel = new AbortController();
  // The copy of the plugin keys for older builds (#2032) is written until it succeeds: an install of the old layout gets it at the first
  // check that can write, and a failure is logged once, not at every check.
  let mirrored = false;
  let mirrorFailing = false;
  const mirror = (): void => {
    if (mirrored) return;
    mirrored = backfillMirror(recordFile());
    if (mirrored && mirrorFailing) ctx.diagLog?.("urgent alerts: the copy of the plugin keys for older builds is now in place");
    if (!mirrored && !mirrorFailing) ctx.diagLog?.("! urgent alerts: the copy of the plugin keys for older builds could not be written; it is tried again at each check");
    mirrorFailing = !mirrored;
  };
  const tick = (): Promise<number> => {
    if (current) return current;
    if (stopped || o.off?.() === true) return Promise.resolve(0);
    mirror();
    const run: Promise<number> = resumeAlerts(ctx, cancel.signal, o.now?.() ?? new Date())
      .catch(() => 0)
      .finally(() => {
        if (current === run) current = undefined;
      });
    current = run;
    return run;
  };
  void tick();
  const timer = setInterval(() => void tick(), o.everyMs ?? ALERT_RETRY_SWEEP_MS);
  timer.unref();
  return {
    stop: async (): Promise<void> => {
      stopped = true;
      clearInterval(timer);
      cancel.abort();
      await current;
    },
    tick,
  };
}

/** A rollback or restart that began longer ago than this is history (a first check after an upgrade), not news. */
export const STALE_MS = 24 * 3_600_000;

/** The alerts of new incidents. A red branch is still red when it is recorded, so its start may be older. */
export const alertsOfIncidents = (fresh: readonly Incident[], now: Date = new Date()): Alert[] =>
  fresh.filter((i) => i.kind === "red-branch" || !(now.getTime() - Date.parse(i.start) > STALE_MS)).flatMap((i) => alertFor(i) ?? []);
