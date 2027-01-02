import { join } from "node:path";
import { z } from "zod";
import { dataHome, readJsonFile, StoreError, type StoreErrorKind } from "./store.js";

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

/** Why the switch file cannot be used, and since when (the first failure of the current run of failures). */
export interface AuditIdsProblem {
  kind: StoreErrorKind;
  since: string;
}

let problem: AuditIdsProblem | undefined;

/**
 * True only when the switch is on. Any problem with the file means off (the safe side); never throws.
 * The problem is remembered (see `auditIdsProblem`) and forgotten at the next successful read; a missing file is a successful read.
 */
export function auditIdsOn(): boolean {
  try {
    const on = readAuditIds()?.on === true;
    problem = undefined;
    return on;
  } catch (e) {
    problem ??= { kind: e instanceof StoreError ? e.kind : "unreadable", since: new Date().toISOString() };
    return false;
  }
}

/** Reads the switch again and says why it cannot be used; undefined when it can. Never throws. */
export function auditIdsProblem(): AuditIdsProblem | undefined {
  auditIdsOn();
  return problem;
}
