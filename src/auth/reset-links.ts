import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { dataHome, readJsonFile, writeJsonFile } from "./store.js";

/**
 * The pending password reset links (#1374), in `reset-links.json` and not in `users.json`: an older build reads
 * `users.json` with a strict rule that refuses a hash together with a link, so the reset state lives in its own file
 * that the older build ignores. A link is valid only while its account is still the one it was mailed for: active, not
 * break-glass, with the same password (the fingerprint of its hash) and the same e-mail. A password or e-mail change
 * therefore ends a link without any write here. Only inside withAuthLock.
 */
export const resetLinksPath = () => join(dataHome(), "reset-links.json");

const Entry = z
  .object({
    userId: z.uuid(),
    /** The SHA-256 of the token, as for every link. */
    id: z.string().regex(/^[0-9a-f]{64}$/),
    expires: z.iso.datetime(),
    /** The e-mail the link was mailed to. */
    email: z.string(),
    /** The SHA-256 of the account's password hash at the time. */
    passwordFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
const FileSchema = z.object({ version: z.literal(1), links: z.array(Entry) }).strict();
export type ResetLink = z.infer<typeof Entry>;

export const passwordFingerprint = (passwordHash: string): string => createHash("sha256").update(passwordHash).digest("hex");

/** The stored reset links. A missing file has none; a file that cannot be read is a StoreError (nothing is guessed). */
export const readResetLinks = (): ResetLink[] => readJsonFile(resetLinksPath(), FileSchema, { version: 1, links: [] }).links;

/** Replaces the stored reset links. Only inside withAuthLock. */
export function writeResetLinks(links: ResetLink[]): void {
  writeJsonFile(resetLinksPath(), { version: 1, links });
}
