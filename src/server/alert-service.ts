import { factoryHome } from "../flow/load.js";
import type { Incident } from "../monitor/incidents.js";
import { deliver, notifyAlertCommand, type Notice } from "../notify.js";
import { refOf } from "../notices.js";
import { appBase } from "../public-url.js";
import { alertFor, alertsFile, claimAlerts, type Alert } from "../reliability/alerts.js";
import type { ApiContext } from "./server.js";

const MAX_MESSAGE = 600;

/**
 * Sends urgent alerts (#1035) through every channel the owner has set up: macOS, Slack, the notice log for programs and the
 * notify command. At once: quiet hours and the throttle of other notices do not hold them back. Each alert key is sent at most
 * once (see claimAlerts). Never throws. Returns how many alerts were sent.
 */
export async function sendAlerts(ctx: ApiContext, alerts: readonly Alert[], now: Date = new Date()): Promise<number> {
  try {
    if (process.env.FACTORY_NO_NOTIFY === "1" || !alerts.length) return 0;
    const fresh = claimAlerts(alertsFile(process.env.FACTORY_HOME ?? factoryHome()), alerts, now);
    const cfg = ctx.config();
    const base = appBase(cfg.server.public_url);
    for (const a of fresh) {
      const n: Notice = { title: a.title, message: a.text.slice(0, MAX_MESSAGE), ...(base ? { url: base } : {}) };
      try {
        ctx.notices?.record([{ kind: "alert", title: a.title, text: a.text, ...(base ? { link: base } : {}), ref: refOf(`alert|${a.key}`) }]);
      } catch (e) {
        ctx.diagLog?.(`alert notice failed: ${(e as Error).message}`);
      }
      const jobs: Promise<unknown>[] = [deliver(n, cfg.notify)];
      if (cfg.notify.command) jobs.push(notifyAlertCommand(cfg.notify.command, `${a.title}: ${a.text}`.slice(0, MAX_MESSAGE)));
      await Promise.allSettled(jobs);
      ctx.diagLog?.(`urgent alert (${a.kind}): ${a.text}`);
    }
    return fresh.length;
  } catch {
    return 0;
  }
}

/** A rollback or restart that began longer ago than this is history (a first check after an upgrade), not news. */
export const STALE_MS = 24 * 3_600_000;

/** The alerts of new incidents. A red branch is still red when it is recorded, so its start may be older. */
export const alertsOfIncidents = (fresh: readonly Incident[], now: Date = new Date()): Alert[] =>
  fresh.filter((i) => i.kind === "red-branch" || !(now.getTime() - Date.parse(i.start) > STALE_MS)).flatMap((i) => alertFor(i) ?? []);
