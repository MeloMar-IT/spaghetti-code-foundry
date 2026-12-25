import { factoryHome } from "../home.js";
import type { Incident } from "../monitor/incidents.js";
import { builtInChannels, notifyAlertCommand, type Notice } from "../notify.js";
import { suppliedNoticeChannels } from "../notice-channels/contract.js";
import { refOf } from "../notices.js";
import { appBase } from "../public-url.js";
import { alertFor, alertsFile, markDelivered, MAX_ATTEMPTS, pendingFile, queueAlerts, readAlerts, releaseDelivery, settleAlerts, startDelivery, type Alert } from "../reliability/alerts.js";
import type { ApiContext } from "./server.js";

const MAX_MESSAGE = 600;

/** Settles when `signal` is aborted; never settles without a signal. */
const cancelled = (signal: AbortSignal | undefined): Promise<void> =>
  new Promise((resolve) => {
    if (!signal) return;
    if (signal.aborted) return resolve();
    signal.addEventListener("abort", () => resolve(), { once: true });
  });

/** The deliveries this process is busy with, so the same alert is not sent twice at the same time. */
const inFlight = new Set<string>();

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
          notices.record([{ kind: "alert", title: a.title, text: a.text, ...(base ? { link: base } : {}), ref: refOf(`alert|${a.key}`) }]);
          return true;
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
  if (command) out.push({ id: "command", send: () => notifyAlertCommand(command, `${a.title}: ${a.text}`.slice(0, MAX_MESSAGE), undefined, signal) });
  return out;
}

/**
 * One attempt to deliver a pending alert through the channels that did not get it yet. False when a stop cut it short. The alert
 * counts as sent when every channel got it, or after the last attempt; else it stays pending.
 */
async function deliverAlert(ctx: ApiContext, file: string, key: string, signal: AbortSignal | undefined): Promise<boolean | undefined> {
  const pending = startDelivery(file, key);
  if (!pending) return undefined;
  const channels = channelsOf(ctx, pending.alert, signal).filter((c) => !pending.done.includes(c.id));
  let failed = channels.length;
  // each success is recorded as soon as it is known, so a crash does not send that channel again
  const jobs = channels.map(async (c) => {
    if (!(await c.send())) return;
    failed--;
    markDelivered(file, key, c.id);
  });
  // A cancel does not wait for a slow channel (a Slack call can take 10 s), so a shutdown that waits for this cleanup is never
  // held longer than the command kill takes.
  await Promise.race([Promise.allSettled(jobs), cancelled(signal)]);
  if (signal?.aborted) {
    // without this write the cut attempt stays counted; the alert stays pending either way
    if (!releaseDelivery(file, key)) ctx.diagLog?.(`! urgent alerts: the attempt cut short by a stop could not be given back (${key.slice(0, 300)})`);
    return false;
  }
  ctx.diagLog?.(`urgent alert (${pending.alert.kind}): ${key}`);
  if (failed && pending.attempts < MAX_ATTEMPTS) return true;
  if (failed) ctx.diagLog?.(`! urgent alerts: not every channel got ${key.slice(0, 300)} after ${MAX_ATTEMPTS} attempts; it is not tried again`);
  settleAlerts(file, [key]);
  return true;
}

/**
 * Sends urgent alerts (#1035) through every channel the owner has set up: macOS, Slack, the notice log for programs and the
 * notify command. At once: quiet hours and the throttle of other notices do not hold them back. Each alert is recorded as
 * pending before anything is sent, and as sent when its channels got it; a failed channel is tried again when the alert is
 * offered again or the server starts (MAX_ATTEMPTS in all). Never throws. Returns how many alerts were tried and not cut short.
 */
export async function sendAlerts(ctx: ApiContext, alerts: readonly Alert[], now: Date = new Date(), signal?: AbortSignal): Promise<number> {
  try {
    if (process.env.FACTORY_NO_NOTIFY === "1" || !alerts.length || signal?.aborted) return 0;
    const file = recordFile();
    let sent = 0;
    // the whole batch is queued first: what a stop or a crash leaves unsent is sent after the next start
    const keys = queueAlerts(file, alerts, now);
    if (!keys) ctx.diagLog?.(`! urgent alerts: nothing is sent, the record cannot be read or written (${file} and ${pendingFile(file)})`);
    for (const key of keys ?? []) {
      if (signal?.aborted) break;
      const flight = `${file}\n${key}`;
      if (inFlight.has(flight)) continue;
      inFlight.add(flight);
      try {
        if (await deliverAlert(ctx, file, key, signal)) sent++;
      } finally {
        inFlight.delete(flight);
      }
    }
    return sent;
  } catch {
    return 0;
  }
}

/** Sends what an earlier server did not finish. Called once at the start. Never throws. */
export function resumeAlerts(ctx: ApiContext, signal?: AbortSignal, now: Date = new Date()): Promise<number> {
  return sendAlerts(ctx, Object.values(readAlerts(recordFile()).pending).map((p) => p.alert), now, signal);
}

/** A rollback or restart that began longer ago than this is history (a first check after an upgrade), not news. */
export const STALE_MS = 24 * 3_600_000;

/** The alerts of new incidents. A red branch is still red when it is recorded, so its start may be older. */
export const alertsOfIncidents = (fresh: readonly Incident[], now: Date = new Date()): Alert[] =>
  fresh.filter((i) => i.kind === "red-branch" || !(now.getTime() - Date.parse(i.start) > STALE_MS)).flatMap((i) => alertFor(i) ?? []);
