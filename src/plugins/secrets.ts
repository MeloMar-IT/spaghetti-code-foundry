import { listUsers } from "../auth/users.js";
import { CredentialError, RESERVED_PREFIX, listCredentials, readSecret } from "../credentials/store.js";

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_NAME = 100;

/** The name a plugin asks `api.secret` for. A TypeError for anything else (also repository tokens, which are not for plugins). */
export function checkSecretName(name: unknown): string {
  if (typeof name !== "string" || name !== name.trim() || name.length < 1 || name.length > MAX_NAME || CONTROL.test(name)) {
    throw new TypeError(`secret(name): the name must be 1 to ${MAX_NAME} characters without control characters or outer spaces`);
  }
  if (name.toLowerCase().startsWith(RESERVED_PREFIX)) throw new TypeError("secret(name): this name is not available to plugins");
  return name;
}

/**
 * The value of the stored `token` credential of this name: the one of the oldest active admin that has it. Undefined when there
 * is none. A failure to read the store is reported in fixed words only (no cause, which could carry a value).
 */
export function pluginSecret(name: string): string | undefined {
  const admins = listUsers()
    .filter((u) => u.role === "admin" && u.status === "active")
    .sort((a, b) => Date.parse(a.created) - Date.parse(b.created) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const admin of admins) {
    const c = listCredentials(admin.id).find((x) => x.name === name && x.type === "token");
    if (!c) continue;
    try {
      return readSecret(admin.id, c.id);
    } catch (e) {
      if (e instanceof CredentialError && e.code === "not-found") continue; // removed between the list and the read
      throw new Error("secret(name): the stored credentials cannot be read");
    }
  }
  return undefined;
}
