import { join } from "node:path";
import { z } from "zod";
import { dataHome, readJsonFile } from "./store.js";

/**
 * The switch for audit line ids (#2132). Older versions skip an audit line with an unknown key, so a line gets an `id`
 * only while this file says `on`: the admin turns it on when no older version reads this data folder. The file is a side
 * file, not a `config.yaml` setting, because an older version refuses a config with an unknown key.
 */
export const auditIdsPath = (): string => join(dataHome(), "audit-ids.json");

export const AuditIdsFileSchema = z.object({ version: z.literal(1), on: z.boolean(), changed: z.iso.datetime() }).strict();
export type AuditIdsFile = z.infer<typeof AuditIdsFileSchema>;

/** The switch file; undefined when it is missing. A damaged or unreadable file throws the StoreError of readJsonFile. */
export function readAuditIds(): AuditIdsFile | undefined {
  return readJsonFile<AuditIdsFile | undefined>(auditIdsPath(), AuditIdsFileSchema, undefined);
}

/** True only when the switch is on. Any problem with the file means off (the safe side); never throws. */
export function auditIdsOn(): boolean {
  try {
    return readAuditIds()?.on === true;
  } catch {
    return false;
  }
}
