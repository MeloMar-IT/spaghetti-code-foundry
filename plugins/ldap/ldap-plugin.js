import { openLdap } from "./ldap-client.js";

export { openLdap };

/** The plugin API this plugin needs: `api.directory` came with 0.12. */
export const apiVersion = "0.12";

const ALLOWED = ["url", "bind_dn", "bind_password_secret", "base_dn", "user_attribute", "id_attribute", "name_attribute", "group_attribute"];
/** What the plugin needs (plugin API 0.8): its options and the stored token named in bind_password_secret. */
export const needs = { settings: [...ALLOWED], secrets: [{ option: "bind_password_secret" }] };

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// eslint-disable-next-line no-control-regex
const CONTROL_ALL = /[\u0000-\u001f\u007f-\u009f]/g;
const ATTRIBUTE_RE = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_GROUPS = 1000;
const MAX_GROUP_LENGTH = 1024;
const DISABLED = 2; // userAccountControl bit 2: the Active Directory account is disabled

const fail = (reason) => new Error(`ldap plugin: ${reason}`);
const text = (v, max) => typeof v === "string" && v.length >= 1 && v.length <= max && v === v.trim() && !CONTROL.test(v);

/**
 * Checks the options of the plugin. The errors name option keys only, never a value (a value may be an address or a secret).
 * Returns what createLdapDirectory needs.
 */
export function parseLdapOptions(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw fail("the options must be an object");
  for (const key of Object.keys(raw)) {
    if (ALLOWED.includes(key)) continue;
    if (/password|secret|token|key/i.test(key)) {
      throw fail("the bind password is not an option: save it on the Credentials page as a token and name it with bind_password_secret");
    }
    throw fail(`unknown option ${/^[A-Za-z_]{1,40}$/.test(key) ? `"${key}"` : "(invalid name)"}`);
  }
  const o = raw;
  let url;
  try {
    url = new URL(typeof o.url === "string" ? o.url : "");
  } catch {
    throw fail("url must be an ldaps:// or ldap:// address of the directory");
  }
  if ((url.protocol !== "ldaps:" && url.protocol !== "ldap:") || url.hostname === "" || url.username || url.password || url.search || url.hash || (url.pathname !== "" && url.pathname !== "/")) {
    throw fail("url must be an ldaps:// or ldap:// address with a host and no user, path or query, such as ldaps://ldap.example.invalid");
  }
  if (!text(o.bind_dn, 1024)) throw fail("bind_dn must be the name (DN) of the service account");
  if (!text(o.base_dn, 1024)) throw fail("base_dn must be the DN where people are searched");
  const secretName = o.bind_password_secret;
  if (!text(secretName, 100) || secretName.toLowerCase().startsWith("repo:")) throw fail("bind_password_secret must be the name of a stored token (1 to 100 characters)");
  const attribute = (key, fallback) => {
    const v = o[key] ?? fallback;
    if (typeof v !== "string" || !ATTRIBUTE_RE.test(v)) throw fail(`${key} must be an attribute name`);
    return v;
  };
  const idAttribute = attribute("id_attribute", "entryUUID");
  if (idAttribute !== "entryUUID" && idAttribute !== "objectGUID") throw fail("id_attribute must be entryUUID or objectGUID");
  return {
    url,
    bindDn: o.bind_dn,
    baseDn: o.base_dn,
    secretName,
    userAttribute: attribute("user_attribute", "uid"),
    idAttribute,
    nameAttribute: attribute("name_attribute", "displayName"),
    groupAttribute: attribute("group_attribute", "memberOf"),
  };
}

const hex = (b) => b.toString("hex");

/** A GUID of 16 bytes, as Active Directory stores it (the first three parts little-endian), to its text. */
function guidText(b) {
  const o = [3, 2, 1, 0, 5, 4, 7, 6, 8, 9, 10, 11, 12, 13, 14, 15].map((i) => b[i]);
  const h = hex(Buffer.from(o));
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** The text of a GUID to the 16 bytes AD stores (the other way round). */
function guidBytes(t) {
  const b = Buffer.from(t.replaceAll("-", ""), "hex");
  return Buffer.from([3, 2, 1, 0, 5, 4, 7, 6, 8, 9, 10, 11, 12, 13, 14, 15].map((i) => b[i]));
}

const first = (entry, name) => entry.attrs.get(name.toLowerCase())?.[0];
const utf8 = (b) => b.toString("utf8");

function idOf(entry, opts) {
  const v = first(entry, opts.idAttribute);
  if (opts.idAttribute === "objectGUID") {
    if (v?.length === 16) return guidText(v);
  } else if (v) {
    const t = utf8(v).trim().toLowerCase();
    if (UUID_RE.test(t)) return t;
  }
  throw fail("the entry has no usable id");
}

function nameOf(entry, opts) {
  const v = first(entry, opts.nameAttribute) ?? first(entry, "cn");
  const t = v ? utf8(v).replace(CONTROL_ALL, "").trim().slice(0, 100).trim() : "";
  return t === "" ? "Directory user" : t;
}

function groupsOf(entry, opts) {
  const out = new Set();
  for (const v of entry.attrs.get(opts.groupAttribute.toLowerCase()) ?? []) {
    const g = utf8(v).trim();
    // a partial list could drop the one group a row needs: refuse the whole answer instead
    if (g === "" || g.length > MAX_GROUP_LENGTH || CONTROL.test(g)) throw fail("a group of the entry is not valid");
    out.add(g);
    if (out.size > MAX_GROUPS) throw fail("the entry has more groups than the limit allows");
  }
  return [...out];
}

function disabled(entry) {
  const v = first(entry, "userAccountControl");
  if (!v) return false;
  const n = Number.parseInt(utf8(v), 10);
  return Number.isNaN(n) ? false : (n & DISABLED) !== 0;
}

/**
 * The directory the Foundry asks (plugin API 0.12). `deps.password()` gives the stored bind password each time it is needed (it is
 * never kept); `deps.tls` adds TLS options such as a CA (never turns the certificate check off); `deps.connect` replaces openLdap.
 * Errors are fixed texts: no password, user name or directory text.
 */
export function createLdapDirectory(opts, deps) {
  const connect = deps.connect ?? openLdap;
  const wanted = [opts.idAttribute, opts.nameAttribute, "cn", opts.groupAttribute, "userAccountControl"];

  async function withService(signal, fn) {
    const password = deps.password();
    if (typeof password !== "string" || password === "") throw fail("no bind password is stored");
    const conn = await connect(opts.url, signal, deps.tls);
    try {
      if (!(await conn.bind(opts.bindDn, password))) throw fail("the service account was refused");
      return await fn(conn);
    } finally {
      conn.close();
    }
  }

  /** The one entry for the search, null for none; two or more is a failure (a non-unique attribute must not pick a person). */
  async function findOne(conn, attribute, value) {
    const entries = await conn.search({ base: opts.baseDn, attribute, value, attributes: wanted });
    if (entries.length === 0) return null;
    if (entries.length > 1) throw fail("the search matched more than one entry");
    return entries[0];
  }

  const answer = (entry) => ({ id: idOf(entry, opts), name: nameOf(entry, opts), groups: groupsOf(entry, opts) });

  return {
    async signIn(credentials, signal) {
      const { username, password } = credentials ?? {};
      if (typeof username !== "string" || username === "" || typeof password !== "string" || password === "") return null;
      return await withService(signal, async (conn) => {
        const entry = await findOne(conn, opts.userAttribute, username);
        if (!entry || disabled(entry)) return null;
        if (!(await conn.bind(entry.dn, password))) return null;
        return answer(entry);
      });
    },
    async lookup(id, signal) {
      if (typeof id !== "string" || !UUID_RE.test(id.toLowerCase())) return null;
      const value = opts.idAttribute === "objectGUID" ? guidBytes(id.toLowerCase()) : id.toLowerCase();
      return await withService(signal, async (conn) => {
        const entry = await findOne(conn, opts.idAttribute, value);
        if (!entry || disabled(entry)) return null;
        return answer(entry);
      });
    },
  };
}

export function register(api) {
  if (typeof api?.directory !== "function" || typeof api?.secret !== "function") throw fail("needs plugin API 0.12 or later");
  const opts = parseLdapOptions(api.options);
  let present = false;
  try {
    present = api.secret(opts.secretName) !== undefined;
  } catch {
    present = false;
  }
  if (!present) console.warn("ldap plugin: no bind password is stored under the name given in bind_password_secret; sign-in fails until an admin saves it on the Credentials page");
  api.directory(createLdapDirectory(opts, { password: () => api.secret(opts.secretName) }));
}
