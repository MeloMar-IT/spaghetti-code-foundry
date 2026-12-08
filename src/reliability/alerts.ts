// Urgent alerts (#1035): a rollback, a server that does not answer, a red `main` and a target far out of budget go through every
// notification channel the owner has set up, at most once for each incident, and say what the Foundry already does about it.
// Pure rules and the small record of what was sent; the channels are the caller's (src/server/alert-service.ts).
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Incident } from "../monitor/incidents.js";
import { noticeText, type SpentTarget } from "./budget.js";

export const ALERTS_FILE = "reliability-alerts.json";
export const alertsFile = (dir: string): string => join(dir, ALERTS_FILE);
/** A target is far out of budget when it used at least this many times what its objective allows (and at least 2 bad events). */
export const FAR_FACTOR = 2;
export const FAR_MIN_USED = 2;
/** The newest alerts that are remembered; an incident older than that is long over. */
export const MAX_REMEMBERED = 300;

export type AlertKind = "rollback" | "no-answer" | "red-main" | "budget";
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

// ---- what was sent

export interface AlertRecord { version: 1; sent: Record<string, string> }
const empty = (): AlertRecord => ({ version: 1, sent: {} });

export function readAlerts(file: string): AlertRecord {
  try {
    const j = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown; sent?: unknown } | null;
    if (!j || j.version !== 1 || !j.sent || typeof j.sent !== "object" || Array.isArray(j.sent)) return empty();
    const sent: Record<string, string> = {};
    for (const [k, v] of Object.entries(j.sent)) if (typeof v === "string" && !Number.isNaN(Date.parse(v))) sent[k] = v;
    return { version: 1, sent };
  } catch {
    return empty();
  }
}

function saveAlerts(file: string, rec: AlertRecord): void {
  const newest = Object.entries(rec.sent).sort((a, b) => Date.parse(b[1]) - Date.parse(a[1])).slice(0, MAX_REMEMBERED);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ version: 1, sent: Object.fromEntries(newest) }), { mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * The alerts that were not sent yet. Each is marked sent before it is returned, so a crash or a failing channel never gives a
 * second one for the same incident. Never throws: when the record cannot be written, nothing is sent (better silent than twice).
 */
export function claimAlerts(file: string, alerts: readonly Alert[], now: Date): Alert[] {
  try {
    const rec = readAlerts(file);
    const fresh: Alert[] = [];
    for (const a of alerts) {
      if (rec.sent[a.key] || fresh.some((f) => f.key === a.key)) continue;
      fresh.push(a);
    }
    if (!fresh.length) return [];
    for (const a of fresh) rec.sent[a.key] = now.toISOString();
    saveAlerts(file, rec);
    return fresh;
  } catch {
    return [];
  }
}
