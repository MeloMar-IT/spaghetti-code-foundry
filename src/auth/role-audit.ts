import { z } from "zod";
import { intentsPath } from "./role-pending.js";
import { GrantSchema, ROLE_NAME_RE } from "./users.js";
import { readJsonFile, writeJsonFile } from "./store.js";

/**
 * Pending audit lines of role and grant changes (#1702). A change is saved first and its audit line is written second, so a stop
 * between the two (a crash, a full disk) would lose the line. Before the change the intent is saved here, with what the change
 * must leave behind (`expect`). After the line is written the intent is removed. A pending intent is replayed at the start of the
 * server and before every later role or grant change. A committed intent (marked right after the change is saved) is always
 * written, with the time of the change. An intent not marked is written when the saved state still matches `expect` (the change
 * happened but the mark was lost); when it does not match, the change never happened and the intent is dropped.
 * A stop between the line and the removal of the intent writes the line twice, never zero times.
 */

const Expect = z.union([
  z.object({ role: z.string().regex(ROLE_NAME_RE), permissions: z.array(z.string()).max(50).nullable() }).strict(),
  z.object({ userId: z.uuid(), grants: z.array(GrantSchema).max(20) }).strict(),
]);

const IntentSchema = z
  .object({
    id: z.uuid(),
    by: z.string().min(1).max(64),
    time: z.iso.datetime(),
    action: z.enum(["role-create", "role-change", "role-delete", "grant-change"]),
    target: z.string().min(1).max(255),
    detail: z.string().min(1).max(2000).optional(),
    expect: Expect,
    /** Set as soon as the change is saved. A committed intent is replayed whatever the state is later (the account may be deleted since). */
    committed: z.literal(true).optional(),
    /** The id of the audit line, kept so a replay writes the same id (#2132). Only while audit ids are on. */
    eventId: z.uuid().optional(),
  })
  .strict();
export type Intent = z.infer<typeof IntentSchema>;

const FileSchema = z.object({ version: z.literal(1), intents: z.array(IntentSchema).max(1000) }).strict();

export { intentsPath };

/** The pending intents. Throws a StoreError for a file that cannot be used. */
export const readIntents = (): Intent[] => readJsonFile(intentsPath(), FileSchema, { version: 1, intents: [] }).intents;

/** Replaces the list. Only inside withAuthLock. */
export function saveIntentsLocked(intents: readonly Intent[]): void {
  writeJsonFile(intentsPath(), { version: 1, intents });
}
