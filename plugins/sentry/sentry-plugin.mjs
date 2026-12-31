// The built-in `sentry` plugin (#1801): a fault source. A Sentry internal integration posts its issue webhooks to the Foundry; the Foundry
// hands each one to webhook() with the stored client secret. The plugin checks `Sentry-Hook-Signature` (the HMAC-SHA256 hex digest of the
// raw body, keyed with the client secret), and maps an `issue` / `created` event to one fault report. Plain ESM, Node built-ins only.
// The body is untrusted data: nothing of it is run or put into a command, and nothing is cut here (the Foundry redacts the full value,
// then cuts); a field that is too long makes the report `invalid`.
import { createHmac, timingSafeEqual } from "node:crypto";

export const version = "0.2.0";
export const apiVersion = "0.16";

export const SOURCE_NAME = "sentry";
/** The shape of a Sentry organization or project slug. */
export const SENTRY_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,49}$/;
const ISSUE_ID_RE = /^\d{1,30}$/;
const SIGNATURE_RE = /^[0-9a-f]{64}$/;
/** The limits the Foundry checks again; a longer field is refused here as `invalid`. */
const LIMITS = { key: 200, title: 2000, text: 8000, frame: 1000, culprit: 1000, link: 2000 };

/** The field with control characters made spaces (a newline and a tab stay when `multiline`). */
const clean = (s, multiline = false) =>
  // eslint-disable-next-line no-control-regex
  (multiline ? s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, " ") : s.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")).trim();

const text = (v) => (typeof v === "string" ? clean(v) : "");
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** True when `header` is the lower-case hex HMAC-SHA256 of `body` with `secret`. Never throws. */
export function sentrySignatureOk(secret, body, header) {
  if (typeof secret !== "string" || secret === "" || typeof header !== "string" || !SIGNATURE_RE.test(header)) return false;
  const want = createHmac("sha256", secret).update(body).digest();
  const given = Buffer.from(header, "hex");
  return given.length === want.length && timingSafeEqual(given, want);
}

/**
 * The organization slug of an issue permalink: `https://<org>.sentry.io/...` or `https://<host>/organizations/<org>/...` (self-hosted).
 * Undefined when the permalink does not show one; an issue without one is not bound to an organization, so it is ignored.
 */
export function organizationOf(permalink) {
  if (typeof permalink !== "string") return undefined;
  let url;
  try {
    url = new URL(permalink);
  } catch {
    return undefined;
  }
  const path = /^\/organizations\/([a-z0-9][a-z0-9_-]{0,49})\//.exec(url.pathname);
  if (path) return path[1];
  const sub = /^([a-z0-9][a-z0-9_-]{0,49})\.sentry\.io$/.exec(url.hostname);
  return sub ? sub[1] : undefined;
}

/** The top frame from the issue's metadata: `at <function> (<filename>)` or `at <filename>`. Empty when there is none. */
function frameOf(metadata) {
  if (!isObject(metadata)) return "";
  const filename = text(metadata.filename);
  if (filename === "") return "";
  const fn = text(metadata.function);
  return fn !== "" && fn !== "?" ? `at ${fn} (${filename})` : `at ${filename}`;
}

/**
 * The answer for a body whose signature is right. Order: JSON, resource, action, settings, the issue, its project, then the report.
 * `headers` has lower-case names. `settings` is { organization, project }.
 */
export function sentryAnswer(headers, body, settings) {
  let json;
  try {
    json = JSON.parse(Buffer.from(body).toString("utf8"));
  } catch {
    return { kind: "invalid" };
  }
  if (!isObject(json)) return { kind: "invalid" };
  if (headers["sentry-hook-resource"] !== "issue") return { kind: "ignored" };
  if (json.action !== "created") return { kind: "ignored" };
  const slugs = slugsOf(settings);
  if (!slugs) return { kind: "settings" };
  const issue = isObject(json.data) ? json.data.issue : undefined;
  return issueAnswer(issue, slugs.organization, slugs.project);
}

/** The organization and project of the settings; undefined when one is missing or not a slug. */
function slugsOf(settings) {
  const organization = settings?.organization;
  const project = settings?.project;
  if (typeof organization !== "string" || typeof project !== "string" || !SENTRY_SLUG_RE.test(organization) || !SENTRY_SLUG_RE.test(project)) return undefined;
  return { organization, project };
}

/**
 * The answer for one Sentry issue (the same for a webhook and for a poll, so both make the same report): `invalid` when it is not
 * usable, `ignored` when it belongs to another project or organization, else the `fault` report. The key is the Sentry issue id.
 */
export function issueAnswer(issue, organization, project) {
  if (!isObject(issue)) return { kind: "invalid" };
  const id = typeof issue.id === "string" ? issue.id : Number.isSafeInteger(issue.id) ? String(issue.id) : "";
  if (!ISSUE_ID_RE.test(id)) return { kind: "invalid" };
  // Sentry posts every project of the organization to one address: an issue of another project is not ours
  if (!isObject(issue.project) || issue.project.slug !== project) return { kind: "ignored" };
  // The same project slug can exist in another organization: the issue must belong to the configured one, shown by its permalink.
  if (organizationOf(issue.permalink) !== organization) return { kind: "ignored" };

  const metadata = isObject(issue.metadata) ? issue.metadata : undefined;
  const shortId = text(issue.shortId);
  const label = `Sentry issue ${shortId !== "" ? shortId : id}`;
  const title = text(issue.title) || text(metadata?.type) || label;
  const culprit = text(issue.culprit);
  const frame = frameOf(metadata);
  const level = text(issue.level);
  const type = text(metadata?.type);
  const value = text(metadata?.value);
  const lines = [
    type !== "" || value !== "" ? `${type}${type !== "" && value !== "" ? ": " : ""}${value}` : "",
    culprit !== "" ? `Culprit: ${culprit}` : "",
    level !== "" ? `Level: ${level}` : "",
    label,
  ].filter((l) => l !== "");
  const link = typeof issue.permalink === "string" && issue.permalink.startsWith("https://") ? clean(issue.permalink) : "";
  const report = { key: id, title, text: lines.join("\n"), ...(frame !== "" ? { frame } : {}), ...(culprit !== "" ? { culprit } : {}), ...(link !== "" ? { link } : {}) };
  for (const [field, max] of Object.entries(LIMITS)) {
    const v = report[field];
    if (typeof v === "string" && v.length > max) return { kind: "invalid" };
  }
  return { kind: "fault", fault: report };
}

// ---- polling (#2038) ----

export const DEFAULT_SENTRY_API = "https://sentry.io";
/** Each poll reads this much before its cursor: Sentry may index an issue late, and the clocks differ. A repeat is a no-op (the key is the issue id). */
const POLL_OVERLAP_MS = 600_000;
/** At most this many pages of 100 issues a poll; when more is left, the cursor keeps the unread window. */
const MAX_POLL_PAGES = 5;
const MAX_POLL_REPORTS = 500;
const MAX_PAGE_BYTES = 4_194_304;
const MAX_LINK_HEADER = 8192;
/** Sentry's own page cursor, kept in the poll cursor. */
const MAX_PAGE_CURSOR = 200;

/** The https origin of the Sentry API (`api_url`; default sentry.io), or undefined when the setting is not one. */
export function sentryApiBase(v) {
  if (v === undefined) return DEFAULT_SENTRY_API;
  if (typeof v !== "string") return undefined;
  let url;
  try {
    url = new URL(v);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || url.pathname !== "/") return undefined;
  return url.origin;
}

/** A time as Sentry's search takes it: `YYYY-MM-DDTHH:mm:ss`, UTC. */
export function sentryQueryTime(ms) {
  return new Date(ms).toISOString().slice(0, 19);
}

/** The address of the next page in Sentry's `Link` header (`rel="next"` with `results="true"`); undefined when there is none. */
export function nextLink(header) {
  if (typeof header !== "string" || header.length > MAX_LINK_HEADER) return undefined;
  for (const part of header.split(",")) {
    if (!/;\s*rel="next"/.test(part) || !/;\s*results="true"/.test(part)) continue;
    const m = /^\s*<([^>]{1,2048})>/.exec(part);
    if (m) return m[1];
  }
  return undefined;
}

const timeOf = (v) => {
  const t = typeof v === "string" ? Date.parse(v) : Number.NaN;
  return Number.isNaN(t) ? undefined : t;
};
const maxOf = (...v) => v.reduce((a, b) => (b === undefined ? a : a === undefined || b > a ? b : a), undefined);

/**
 * The cursor this plugin wrote: JSON with `since` (every issue up to it is read) and, while a window is half read, `top` (the upper
 * bound of that window) and `page` (Sentry's own cursor of the next page). Undefined when it is not one.
 */
function parseCursor(text) {
  if (typeof text !== "string") return undefined;
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(j)) return undefined;
  const since = timeOf(j.since);
  if (since === undefined) return undefined;
  const page = typeof j.page === "string" && j.page !== "" && j.page.length <= MAX_PAGE_CURSOR ? j.page : undefined;
  const top = page !== undefined ? timeOf(j.top) : undefined;
  return { since, top, page };
}

function showCursor(c) {
  const iso = (ms) => new Date(ms).toISOString();
  return JSON.stringify({ since: iso(c.since), ...(c.top !== undefined ? { top: iso(c.top) } : {}), ...(c.page !== undefined ? { page: c.page } : {}) });
}

/** Drops an answer's body that is not read (an error, a page that is too large): the connection is released, not kept open. */
async function dropBody(response) {
  try {
    await response.body?.cancel();
  } catch {
    /* the body is closed already */
  }
}

/** The key (Sentry issue id) of an issue, when it is one this plugin can key; undefined otherwise. */
function issueKey(issue) {
  const id = typeof issue.id === "string" ? issue.id : Number.isSafeInteger(issue.id) ? String(issue.id) : "";
  return ISSUE_ID_RE.test(id) ? id : undefined;
}

/** True when the issue belongs to the configured project and organization. */
function ownIssue(issue, organization, project) {
  return issueKey(issue) !== undefined && isObject(issue.project) && issue.project.slug === project && organizationOf(issue.permalink) === organization;
}

/**
 * The report of one issue of a poll. An issue of this project that cannot be stored in full (its text is too long) becomes a short
 * report with the same key, so the cursor can move past it and the fault is still recorded. Other issues: no report.
 */
function reportOfIssue(issue, organization, project) {
  const a = issueAnswer(issue, organization, project);
  if (a.kind === "fault") return a.fault;
  if (a.kind !== "invalid" || !ownIssue(issue, organization, project)) return undefined;
  const label = `Sentry issue ${text(issue.shortId).slice(0, 100) || issueKey(issue)}`;
  const link = typeof issue.permalink === "string" && issue.permalink.startsWith("https://") ? clean(issue.permalink) : "";
  return {
    key: issueKey(issue),
    title: label.slice(0, LIMITS.title),
    text: `${label}\nThe details of this issue are too long to store here; open it in Sentry.`,
    ...(link !== "" && link.length <= LIMITS.link ? { link } : {}),
  };
}

/** The body of a response as text; stops reading (and throws) when it is longer than `max` bytes. */
async function readLimited(response, max) {
  const declared = Number.parseInt(response.headers.get("content-length") ?? "", 10);
  if (!Number.isNaN(declared) && declared > max) {
    await dropBody(response);
    throw new Error("a Sentry page is too large");
  }
  if (!response.body) {
    const t = await response.text();
    if (t.length > max) throw new Error("a Sentry page is too large");
    return t;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    let r = await reader.read();
    while (!r.done) {
      size += r.value.byteLength;
      if (size > max) throw new Error("a Sentry page is too large");
      chunks.push(r.value);
      r = await reader.read();
    }
  } catch (e) {
    await reader.cancel().catch(() => {});
    throw e;
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * One poll. A window reads the issues of the project from `since - 10 min` up to `top` (the time the window started), newest first,
 * at most 5 pages. Sentry's own page cursor is kept, so the next poll continues the same window at the same place, also when many issues
 * share one time. When the window is read to its end, `since` becomes `top`; the answer holds the reports oldest first and
 * is `truncated` while pages are left. The token goes only in the header of a request to the configured https origin
 * (`redirect: "error"`; a next page on another host is not called); no error text holds it.
 */
export async function sentryPoll(request, signal, fetchFn) {
  const slugs = slugsOf(request.settings);
  const base = sentryApiBase(request.settings?.api_url);
  if (!slugs || !base) return { kind: "settings" };
  if (typeof request.token !== "string" || request.token === "") return { kind: "refused" };
  const now = timeOf(request.now) ?? Date.now();
  const saved = parseCursor(request.cursor);
  const since = saved?.since ?? timeOf(request.started) ?? now;
  const top = saved?.top ?? now;
  const first = new URL(`/api/0/projects/${slugs.organization}/${slugs.project}/issues/`, base);
  first.searchParams.set("query", `firstSeen:>=${sentryQueryTime(since - POLL_OVERLAP_MS)} firstSeen:<=${sentryQueryTime(Math.ceil(top / 1000) * 1000)}`);
  first.searchParams.set("sort", "new");
  first.searchParams.set("limit", "100");
  if (saved?.page !== undefined) first.searchParams.set("cursor", saved.page);

  const found = new Map();
  let next = first.href;
  let pages = 0;
  while (next !== undefined && pages < MAX_POLL_PAGES) {
    pages++;
    const res = await fetchFn(next, { method: "GET", headers: { authorization: `Bearer ${request.token}`, accept: "application/json" }, redirect: "error", signal });
    if (res.status === 401 || res.status === 403) {
      await dropBody(res);
      return { kind: "refused" };
    }
    if (res.status === 404) {
      await dropBody(res);
      return { kind: "settings" };
    }
    if (!res.ok) {
      await dropBody(res);
      throw new Error(`Sentry answered ${res.status}`);
    }
    const list = JSON.parse(await readLimited(res, MAX_PAGE_BYTES));
    if (!Array.isArray(list)) throw new Error("Sentry gave a page that is not a list");
    for (const issue of list) {
      if (!isObject(issue)) continue;
      const at = timeOf(issue.firstSeen) ?? 0;
      const report = reportOfIssue(issue, slugs.organization, slugs.project);
      if (report && !found.has(report.key)) found.set(report.key, { report, at });
    }
    if (found.size > MAX_POLL_REPORTS) throw new Error("Sentry gave more issues than one poll takes");
    const link = nextLink(res.headers.get("link"));
    if (link === undefined) next = undefined;
    else {
      const url = new URL(link, next);
      if (url.origin !== base) throw new Error("the next Sentry page is on another host");
      next = url.href;
    }
  }
  const faults = [...found.values()].sort((a, b) => a.at - b.at).map((x) => x.report);
  if (next === undefined) {
    // the window was read to its start: everything up to `top` is known, so the next window starts there
    return { kind: "reports", faults, cursor: showCursor({ since: Math.max(since, top) }) };
  }
  // Sentry's cursor of the page that follows: the next poll starts there, with the same window
  const page = new URL(next).searchParams.get("cursor");
  if (page === null || page === "" || page.length > MAX_PAGE_CURSOR) throw new Error("Sentry gave a next page without a usable cursor");
  return { kind: "reports", faults, cursor: showCursor({ since, top, page }), truncated: true };
}

/** The fault source `sentry`. The signature is checked first, before any field of the body is read. `deps.fetch` is for tests. */
export function createSentrySource(deps) {
  const fetchFn = deps?.fetch ?? globalThis.fetch;
  return {
    name: SOURCE_NAME,
    webhook(request) {
      if (!sentrySignatureOk(request.secret, request.body, request.headers["sentry-hook-signature"])) return { kind: "refused" };
      return sentryAnswer(request.headers, request.body, request.settings);
    },
    poll(request, signal) {
      return sentryPoll(request, signal, fetchFn);
    },
  };
}

export function register(api) {
  if (typeof api.faultSource !== "function") throw new Error("sentry plugin: needs plugin API 0.16 or later");
  api.faultSource(createSentrySource());
}
