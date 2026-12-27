import type { AlertSource, PluginAlert } from "../../src/alert-sources/contract.js";

/** An in-memory alert source: `poll` answers copies of `alerts` (change the list to change what fires) and logs "poll" in `calls`. */
export function fakeAlertSource(o?: { name?: string; alerts?: PluginAlert[] }) {
  const name = o?.name ?? "fake";
  const alerts: PluginAlert[] = o?.alerts ?? [{ key: "a1", title: "Disk full", text: "The disk of db-1 is full." }];
  const calls: string[] = [];
  const source: AlertSource = {
    name,
    poll() {
      calls.push("poll");
      return alerts.map((a) => ({ ...a }));
    },
  };
  return { source, alerts, calls };
}
