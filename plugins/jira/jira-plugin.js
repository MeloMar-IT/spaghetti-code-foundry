import { createJiraSource } from "./jira-source.js";

export { createJiraSource };

const ALLOWED = ["site", "email", "token_secret", "project", "jql", "status_in_progress", "status_done"];
/** What the plugin needs (plugin API 0.8): its options, the stored token named in token_secret, and the host of the Jira site. */
export const needs = { settings: [...ALLOWED], secrets: [{ option: "token_secret" }], hosts: [{ option: "site" }] };
const PROJECT_RE = /^[A-Za-z][A-Za-z0-9_]{0,29}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const fail = (reason) => new Error(`jira plugin: ${reason}`);
const text = (v, max) => typeof v === "string" && v.length >= 1 && v.length <= max && v === v.trim() && !CONTROL.test(v);

/**
 * Checks the options of the plugin. The errors name option keys only, never a value (a value may be a secret or an address).
 * Returns what createJiraSource needs.
 */
export function parseJiraOptions(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw fail("the options must be an object");
  for (const key of Object.keys(raw)) {
    if (ALLOWED.includes(key)) continue;
    if (/token|password|secret|key/i.test(key)) {
      throw fail("the API token is not an option: save it on the Credentials page as a token and name it with token_secret");
    }
    throw fail(`unknown option ${/^[A-Za-z_]{1,40}$/.test(key) ? `"${key}"` : "(invalid name)"}`);
  }
  const o = raw;
  if (typeof o.site !== "string") throw fail("site must be the https address of your Jira Cloud site");
  let url;
  try {
    url = new URL(o.site);
  } catch {
    throw fail("site must be the https address of your Jira Cloud site");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw fail("site must be an https address with no path, user or query, such as https://example.atlassian.net");
  }
  if (!text(o.email, 254) || !o.email.includes("@")) throw fail("email must be the email address of the Jira account");
  const tokenSecret = o.token_secret;
  if (!text(tokenSecret, 100) || tokenSecret.toLowerCase().startsWith("repo:")) throw fail("token_secret must be the name of a stored token (1 to 100 characters)");
  if ((o.project === undefined) === (o.jql === undefined)) throw fail("set exactly one of project and jql");
  if (o.project !== undefined && (typeof o.project !== "string" || !PROJECT_RE.test(o.project))) throw fail("project must be a Jira project key such as PROJ");
  if (o.jql !== undefined) {
    if (!text(o.jql, 2000) || /[\r\n]/.test(o.jql)) throw fail("jql must be one line of at most 2000 characters");
    if (/\border\s+by\b/i.test(o.jql)) throw fail("jql must not have an ORDER BY part");
  }
  if (!text(o.status_in_progress, 100)) throw fail("status_in_progress must be a status name");
  if (!text(o.status_done, 100)) throw fail("status_done must be a status name");
  if (o.status_in_progress.toLowerCase() === o.status_done.toLowerCase()) throw fail("status_in_progress and status_done must be different");
  return {
    origin: url.origin,
    email: o.email,
    tokenSecret,
    ...(o.project !== undefined ? { project: o.project } : {}),
    ...(o.jql !== undefined ? { jql: o.jql } : {}),
    inProgress: o.status_in_progress,
    done: o.status_done,
  };
}

export function register(api) {
  if (typeof api?.workSource !== "function" || typeof api?.secret !== "function") throw fail("needs plugin API 0.6 or later");
  const opts = parseJiraOptions(api.options);
  let present = false;
  try {
    present = api.secret(opts.tokenSecret) !== undefined;
  } catch {
    present = false;
  }
  if (!present) console.warn("jira plugin: no API token is stored under the name given in token_secret; calls fail until an admin saves it on the Credentials page");
  api.workSource(createJiraSource(opts, { token: () => api.secret(opts.tokenSecret) }));
}
