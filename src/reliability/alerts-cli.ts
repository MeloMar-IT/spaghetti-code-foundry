// `scf alerts list|retry` (#1913): the urgent alerts that not every channel got after their last attempt, and sending them again.
// It works on the record files under the same lock as the server. It never prints the text of an alert, and it hides secrets in
// the key and the title (a plugin supplies them).
import { redactText } from "../credentials/redact.js";
import { factoryHome } from "../home.js";
import { alertsFile, failedAlerts, retryFailed, type FailedAlert } from "./alerts.js";

const USAGE = "usage: scf alerts list [--json]\n       scf alerts retry <key>|all";

const shown = (f: FailedAlert) => ({
  key: redactText(f.alert.key),
  kind: f.alert.kind,
  title: redactText(f.alert.title),
  at: f.at,
  failedAt: f.failedAt,
  attempts: f.attempts,
  done: f.done,
});

/** Exit code: 0, or 1 when the record cannot be read or written or a key is not a failed alert. A wrong command throws the usage. */
export function alertsCommand(positionals: string[], o: { json?: boolean; file?: string }, out: (line: string) => void): number {
  const [sub, key] = positionals;
  const file = o.file ?? alertsFile(process.env.FACTORY_HOME ?? factoryHome());
  if (sub === "list" && positionals.length === 1) {
    let failed: FailedAlert[];
    try {
      failed = failedAlerts(file);
    } catch {
      out(`the record of urgent alerts cannot be read (${file} and the files next to it)`);
      return 1;
    }
    if (o.json) out(JSON.stringify({ version: 1, failed: failed.map(shown) }, null, 2));
    else if (!failed.length) out("no failed alerts");
    else {
      for (const f of failed.map(shown)) {
        out(`${f.key}  ${f.kind}  ${f.title}`);
        out(`  failed ${f.failedAt}; got it: ${f.done.length ? f.done.join(", ") : "no channel"}`);
      }
    }
    return 0;
  }
  if (sub === "retry" && key && positionals.length === 2) {
    const queued = retryFailed(file, key === "all" ? "all" : [key]);
    if (!queued) {
      out(`the record of urgent alerts cannot be read or written (${file} and the files next to it)`);
      return 1;
    }
    if (!queued.length) {
      out(key === "all" ? "no failed alerts" : "that key is not a failed alert (scf alerts list shows them)");
      return key === "all" ? 0 : 1;
    }
    out(`${queued.length} alert${queued.length === 1 ? "" : "s"} queued again; the server sends ${queued.length === 1 ? "it" : "them"} within a minute (or at its next start)`);
    return 0;
  }
  throw new Error(USAGE);
}
