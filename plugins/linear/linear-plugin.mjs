import { createLinearSource } from "./linear-source.mjs";

export { createLinearSource };

export const version = "0.1.0";
export const apiVersion = "0.8";
export const DEFAULT_API_URL = "https://api.linear.app/graphql";

const ALLOWED = ["token_secret", "team", "api_url", "status_in_progress", "status_done"];
/** What the plugin needs (plugin API 0.8): its options, the stored token named in token_secret, and the host of the API. */
export const needs = { settings: [...ALLOWED], secrets: [{ option: "token_secret" }], hosts: ["api.linear.app", { option: "api_url" }] };
const TEAM_RE = /^[A-Z][A-Z0-9]{0,9}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const fail = (reason) => new Error(`linear plugin: ${reason}`);
const text = (v, max) => typeof v === "string" && v.length >= 1 && v.length <= max && v === v.trim() && !CONTROL.test(v);

/**
 * Checks the options of the plugin. The errors name option keys only, never a value (a value may be a secret or an address).
 * Returns what createLinearSource needs.
 */
export function parseLinearOptions(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw fail("the options must be an object");
  for (const key of Object.keys(raw)) {
    if (ALLOWED.includes(key)) continue;
    if (/token|password|secret|key/i.test(key)) {
      throw fail("the API key is not an option: save it on the Credentials page as a token and name it with token_secret");
    }
    throw fail(`unknown option ${/^[A-Za-z_]{1,40}$/.test(key) ? `"${key}"` : "(invalid name)"}`);
  }
  const o = raw;
  const tokenSecret = o.token_secret;
  if (!text(tokenSecret, 100) || tokenSecret.toLowerCase().startsWith("repo:")) throw fail("token_secret must be the name of a stored token (1 to 100 characters)");
  if (typeof o.team !== "string" || !TEAM_RE.test(o.team)) throw fail("team must be a Linear team key in capital letters, such as ENG");
  let url = DEFAULT_API_URL;
  if (o.api_url !== undefined) {
    let parsed;
    try {
      parsed = typeof o.api_url === "string" ? new URL(o.api_url) : undefined;
    } catch {
      parsed = undefined;
    }
    if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw fail("api_url must be an https address with no user, query or fragment");
    }
    url = parsed.href;
  }
  if (o.status_in_progress !== undefined && !text(o.status_in_progress, 100)) throw fail("status_in_progress must be a state name");
  if (o.status_done !== undefined && !text(o.status_done, 100)) throw fail("status_done must be a state name");
  if (o.status_in_progress !== undefined && o.status_done !== undefined && o.status_in_progress.toLowerCase() === o.status_done.toLowerCase()) {
    throw fail("status_in_progress and status_done must be different");
  }
  return {
    url,
    team: o.team,
    tokenSecret,
    ...(o.status_in_progress !== undefined ? { inProgress: o.status_in_progress } : {}),
    ...(o.status_done !== undefined ? { done: o.status_done } : {}),
  };
}

export function register(api) {
  if (typeof api?.workSource !== "function" || typeof api?.secret !== "function") throw fail("needs plugin API 0.8 or later");
  const opts = parseLinearOptions(api.options);
  let present = false;
  try {
    present = api.secret(opts.tokenSecret) !== undefined;
  } catch {
    present = false;
  }
  const log = typeof api.log === "function" ? (m) => api.log(m) : undefined;
  if (!present) log?.("linear plugin: no API key is stored under the name given in token_secret; calls fail until an admin saves it on the Credentials page");
  api.workSource(createLinearSource(opts, { token: () => api.secret(opts.tokenSecret), log }));
}
