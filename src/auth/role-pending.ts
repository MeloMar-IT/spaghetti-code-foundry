import { join } from "node:path";
import { z } from "zod";
import { dataHome, readJsonFile } from "./store.js";

/**
 * The link between the account store and the pending audit lines of role and grant changes (#1702). It imports nothing from
 * users.ts or roles.ts, so both can use it without an import cycle. roles.ts registers the function that writes the pending lines.
 */

export const intentsPath = () => join(dataHome(), "role-intents.json");

const PendingFile = z.object({ version: z.literal(1), intents: z.array(z.unknown()) });

/** How many pending lines the file holds. Throws a StoreError for a file that cannot be used. */
export const pendingCount = (): number => readJsonFile(intentsPath(), PendingFile, { version: 1, intents: [] }).intents.length;

let settler: (() => number) | undefined;

/** Registered by roles.ts: writes the pending lines and returns how many are still pending. */
export function setRoleAuditSettler(fn: () => number): void {
  settler = fn;
}

/**
 * Writes the pending audit lines of role and grant changes, and returns how many are still pending. For a change that would
 * take away the state a pending line is checked against (deleting an account). Only inside withAuthLock. Without roles.ts
 * loaded it only counts: a change must not go on while a line is owed.
 */
export const settleRoleAuditsLocked = (): number => (settler ? settler() : pendingCount());
