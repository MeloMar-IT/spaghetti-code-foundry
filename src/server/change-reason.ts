import { REASON_MAX } from "../repos/setting-backups.js";
import { HttpError } from "./http.js";

/**
 * The optional `?reason=` of a save: why a setting is changed. Control characters become spaces and the ends are trimmed;
 * undefined when it is not given or empty. More than REASON_MAX characters or a second `reason` answers 400 (the message never
 * quotes the text). A stored secret in it is replaced when the backup is made, not here.
 */
export function reasonOf(req: { url?: string }): string | undefined {
  const q = new URL(req.url ?? "/", "http://x").searchParams;
  const all = q.getAll("reason");
  if (all.length > 1) throw new HttpError(400, '"reason" is given more than once');
  const raw = all[0];
  if (raw === undefined) return undefined;
  if (raw.length > REASON_MAX) throw new HttpError(400, `"reason" may have at most ${REASON_MAX} characters`);
  return raw.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").trim() || undefined;
}
