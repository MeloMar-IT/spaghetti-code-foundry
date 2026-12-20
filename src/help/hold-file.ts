import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { dataHome, readJsonFile, writeJsonFile } from "../auth/store.js";

/**
 * The holds of Ask Foundry: what a model call of a question may cost, kept from before the call until its usage is
 * stored. A file of its own, `help-holds.json`: an older build reads `help.json` strictly, so it gets no new field.
 *
 * Settling a hold changes two files. So the usage is first written into the hold (`settle`), together with the SHA-256 of
 * the `help.json` that will contain it (`after`). The usage is in `help.json` exactly when the file has that hash; any
 * other content means it is not there yet, and the next write of `help.json` adds it. A rewrite of `help.json` by another
 * build can therefore only make a settlement count again (too much), never lose it (too little).
 */

export const holdsPath = (): string => join(dataHome(), "help-holds.json");

const Count = z.number().int().min(0).optional();
const SettleSchema = z
  .object({
    day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    add: z.object({ turns: Count, failed: Count, costUsd: z.number().min(0).optional(), inputTokens: Count, outputTokens: Count }).strict(),
    /** SHA-256 of the `help.json` that holds this usage; absent until that content is named. */
    after: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  })
  .strict();

export const StoredHoldSchema = z
  .object({
    id: z.uuid(),
    owner: z.uuid(),
    message: z.uuid(),
    usd: z.number().min(0),
    at: z.iso.datetime(),
    /** The latest time the call can still run. */
    until: z.iso.datetime().optional(),
    settle: SettleSchema.optional(),
  })
  .strict();
export type StoredHold = z.infer<typeof StoredHoldSchema>;

const HoldFileSchema = z.object({ version: z.literal(1), holds: z.array(StoredHoldSchema) }).strict();

/** The stored holds. A missing file has none; one that cannot be read or has the wrong form is a `StoreError`. */
export function readHoldFile(): StoredHold[] {
  return readJsonFile<z.infer<typeof HoldFileSchema>>(holdsPath(), HoldFileSchema, { version: 1, holds: [] }).holds;
}

/** Only inside withAuthLock. */
export function writeHoldFile(holds: readonly StoredHold[]): void {
  writeJsonFile(holdsPath(), { version: 1, holds });
}

/** SHA-256 of a text, as the hash of a settlement names it. */
export const textHash = (text: string): string => createHash("sha256").update(text).digest("hex");

/** SHA-256 of the file as it is on disk; empty when there is none. */
export function contentHash(path: string): string {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw e;
  }
}
