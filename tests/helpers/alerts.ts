// Marks alerts as sent without sending them, as a finished delivery does.
import { queueAlerts, settleAlerts, type Alert } from "../../src/reliability/alerts.js";

/** The given alerts that were not sent yet; they are recorded as sent. */
export function claimAlerts(file: string, alerts: readonly Alert[], now: Date): Alert[] {
  const keys = queueAlerts(file, alerts, now) ?? [];
  if (!settleAlerts(file, keys)) return [];
  return keys.map((k) => alerts.find((a) => a.key === k)!);
}
