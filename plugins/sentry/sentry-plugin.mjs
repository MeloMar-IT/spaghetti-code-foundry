// The built-in `sentry` plugin (#1801): a fault source. A Sentry internal integration posts its issue webhooks to the Foundry; the Foundry
// hands each one to webhook() with the stored client secret. The plugin checks `Sentry-Hook-Signature` (the HMAC-SHA256 hex digest of the
// raw body, keyed with the client secret), and maps an `issue` / `created` event to one fault report. Plain ESM, Node built-ins only.
// The body is untrusted data: nothing of it is run or put into a command, and nothing is cut here (the Foundry redacts the full value,
// then cuts); a field that is too long makes the report `invalid`.
import { createHmac, timingSafeEqual } from "node:crypto";

export const version = "0.1.0";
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
  const organization = settings?.organization;
  const project = settings?.project;
  if (typeof organization !== "string" || typeof project !== "string" || !SENTRY_SLUG_RE.test(organization) || !SENTRY_SLUG_RE.test(project)) return { kind: "settings" };
  const issue = isObject(json.data) ? json.data.issue : undefined;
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

/** The fault source `sentry`. The signature is checked first, before any field of the body is read. */
export function createSentrySource() {
  return {
    name: SOURCE_NAME,
    webhook(request) {
      if (!sentrySignatureOk(request.secret, request.body, request.headers["sentry-hook-signature"])) return { kind: "refused" };
      return sentryAnswer(request.headers, request.body, request.settings);
    },
  };
}

export function register(api) {
  if (typeof api.faultSource !== "function") throw new Error("sentry plugin: needs plugin API 0.16 or later");
  api.faultSource(createSentrySource());
}
