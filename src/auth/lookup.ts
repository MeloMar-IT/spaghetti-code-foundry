export type LookupErrorCode = "not-found" | "ambiguous";

/** Thrown when text typed for an id names no account, or more than one. */
export class LookupError extends Error {
  constructor(public code: LookupErrorCode, message: string, public ids: string[] = []) {
    super(message);
    this.name = "LookupError";
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** The typed text in quotes, unless it is long or has control characters (a pasted secret or junk is not echoed). */
function shown(t: string): string {
  return t.length <= 254 && !CONTROL.test(t) ? `"${t}"` : "that text";
}

/** The id of the account `ref` names: its id, or its e-mail (case ignored). UUID-shaped text that matches no id is returned as it is. */
export function findPersonId(ref: string, users: readonly { id: string; email: string }[]): string {
  if (users.some((u) => u.id === ref)) return ref;
  if (UUID.test(ref)) return ref;
  const lower = ref.toLowerCase();
  const ids = users.filter((u) => u.email.toLowerCase() === lower).map((u) => u.id);
  const first = ids[0];
  if (first === undefined) {
    throw new LookupError("not-found", ref.includes("@") ? `no person with the e-mail ${shown(ref)}` : `no person with the id or e-mail ${shown(ref)}`);
  }
  if (ids.length > 1) throw new LookupError("ambiguous", `more than one person has the e-mail ${shown(ref)}: ${ids.join(", ")}; give the id`, ids);
  return first;
}

/** The id of the AI account `ref` names: its id, or its exact name. UUID-shaped text is always read as an id. */
export function findAiAccountId(ref: string, accounts: readonly { id: string; name: string }[]): string {
  if (accounts.some((a) => a.id === ref)) return ref;
  if (UUID.test(ref)) return ref;
  const ids = accounts.filter((a) => a.name === ref).map((a) => a.id);
  const first = ids[0];
  if (first === undefined) throw new LookupError("not-found", `no AI account with the name ${shown(ref)}`);
  if (ids.length > 1) throw new LookupError("ambiguous", `more than one AI account has the name ${shown(ref)}: ${ids.join(", ")}; give the id`, ids);
  return first;
}
