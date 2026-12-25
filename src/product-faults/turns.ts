import type { Config } from "../config.js";
import { nextStep, type NextData } from "../next-step.js";
import type { TurnSource } from "../your-turn.js";
import { productFaultsFile, readProductFaults } from "./store.js";

/**
 * The Your turn items of product faults the investigation judged "for a person" (#1808): one for each open fault of a configured
 * repository. They can be dismissed (stamp = the time of the investigation, so a new investigation shows the item again). They carry
 * only the repository and an id prefix, never fault text. Never throws (any error gives none).
 */
export function faultPersonTurns(config: Config, watcher?: string, file?: string): TurnSource[] {
  try {
    const faults = readProductFaults(file ?? productFaultsFile()).file.faults;
    const configured = new Set(Object.keys(config.product_signals.repositories).map((r) => r.toLowerCase()));
    const out: TurnSource[] = [];
    for (const f of faults) {
      const inv = f.investigation;
      if (inv?.verdict !== "person" || f.state !== "open" || !configured.has(f.repo.toLowerCase())) continue;
      const data: NextData = { reason: `product fault ${f.id.slice(0, 12)} of ${f.repo}`, fault: { id: f.id, person: true } };
      out.push({
        key: `fault|person|${f.id}`,
        next: nextStep("monitor_needs_you", { repo: f.repo, title: "Product fault" }, data),
        since: inv.at,
        stamp: inv.at,
        dismissable: true,
        ...(watcher !== undefined ? { watcher } : {}),
      });
    }
    out.sort((a, b) => {
      const x = a.since ?? "";
      const y = b.since ?? "";
      if (x !== y) return x < y ? -1 : 1;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
    return out;
  } catch {
    return [];
  }
}
