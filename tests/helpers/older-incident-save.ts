// Imitates a save by an older version: it rewrites the product-fault file without the fields that version does not know
// (the logins, the gap-scan place and the old `gapPages`) and never opens the recovery file.
import { readFileSync, writeFileSync } from "node:fs";
import { faultIncidentsFile } from "../../src/monitor/incidents.js";

export function olderIncidentSave(file: string): void {
  const side = faultIncidentsFile(file);
  const j = JSON.parse(readFileSync(side, "utf8")) as { incidents: { postmortem?: Record<string, unknown> }[] };
  for (const i of j.incidents) {
    const pm = i.postmortem;
    if (!pm) continue;
    delete pm.gapScan;
    delete pm.gapPages;
    const attempt = pm.attempt as Record<string, unknown> | undefined;
    if (attempt) delete attempt.by;
    for (const g of (pm.gaps as Record<string, unknown>[] | undefined) ?? []) delete g.by;
  }
  writeFileSync(side, JSON.stringify(j, null, 2) + "\n");
}
