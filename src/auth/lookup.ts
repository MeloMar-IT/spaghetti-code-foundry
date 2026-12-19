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

/** Put before an AI account's name, it says the text is a name, also when it looks like an id. */
export const AI_ACCOUNT_NAME_PREFIX = "name:";

type AiAccountRef = readonly { id: string; name: string }[];

function idsNamed(name: string, accounts: AiAccountRef): string[] {
  return accounts.filter((a) => a.name === name).map((a) => a.id);
}

/** The one id of `ids` (the accounts named `name`); none or several are errors. */
function one(name: string, ids: string[]): string {
  const first = ids[0];
  if (first === undefined) throw new LookupError("not-found", `no AI account with the name ${shown(name)}`);
  if (ids.length > 1) throw new LookupError("ambiguous", `more than one AI account has the name ${shown(name)}: ${ids.join(", ")}; give the id`, ids);
  return first;
}

/**
 * `name:<text>`: the account named `<text>`, never another one (an account literally named `name:<text>` is written
 * `name:name:<text>`). When both exist, the text is ambiguous and the id is asked for.
 */
function byPrefixedName(ref: string, accounts: AiAccountRef): string {
  const name = ref.slice(AI_ACCOUNT_NAME_PREFIX.length);
  const named = idsNamed(name, accounts);
  const literal = idsNamed(ref, accounts);
  if (named.length > 0 && literal.length > 0) {
    throw new LookupError("ambiguous", `${shown(ref)} is the name of an AI account, and so is ${shown(name)}; give the id`, [...named, ...literal]);
  }
  return one(name, named);
}

/**
 * The id of the AI account `ref` names: its id, or its exact name. UUID-shaped text is always read as an id, so that a
 * retry by id never reaches another account; `name:<name>` is read as a name (see byPrefixedName).
 */
export function findAiAccountId(ref: string, accounts: AiAccountRef): string {
  if (ref.startsWith(AI_ACCOUNT_NAME_PREFIX)) return byPrefixedName(ref, accounts);
  if (accounts.some((a) => a.id === ref)) return ref;
  if (UUID.test(ref)) return ref;
  return one(ref, idsNamed(ref, accounts));
}
