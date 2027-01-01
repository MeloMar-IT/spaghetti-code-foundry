// The built-in `pagerduty` plugin (#1802): a fault source. A PagerDuty v3 webhook subscription posts incident events to the Foundry; the
// Foundry hands each one to webhook() with the stored signing secret of the subscription. The plugin checks `X-PagerDuty-Signature`
// (one or more comma-separated `v1=<hex>` values, each the HMAC-SHA256 of the raw body keyed with the signing secret), then maps
// `incident.triggered` to one fault report and `incident.resolved` to a `resolved` answer. Plain ESM, Node built-ins only.
// The body is untrusted data: nothing of it is run or put into a command, and nothing is cut here (the Foundry redacts the full value,
// then cuts); a field that is too long makes the report `invalid`.
import { createHmac, timingSafeEqual } from "node:crypto";

export const version = "0.1.0";
export const apiVersion = "0.16";

export const SOURCE_NAME = "pagerduty";
/** The shape of a PagerDuty id (an incident or a service). */
export const PAGERDUTY_ID_RE = /^[A-Z0-9]{2,30}$/;
const SIGNATURE_PART_RE = /^v1=([0-9a-f]{64})$/;
const MAX_SIGNATURE_HEADER = 1024;
const MAX_SIGNATURES = 10;
/** The limits the Foundry checks again; a longer field is refused here as `invalid`. */
const LIMITS = { key: 200, title: 2000, text: 8000, link: 2000 };

/** The field with control characters made spaces. */
const clean = (s) =>
  // eslint-disable-next-line no-control-regex
  s.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();

const text = (v) => (typeof v === "string" ? clean(v) : "");
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * True when one `v1=` value of `header` is the lower-case hex HMAC-SHA256 of `body` with `secret`. Never throws. A header that is not a
 * string, is longer than 1024 characters or has more than 10 parts is refused.
 */
export function pagerDutySignatureOk(secret, body, header) {
  if (typeof secret !== "string" || secret === "" || typeof header !== "string" || header.length > MAX_SIGNATURE_HEADER) return false;
  const parts = header.split(",");
  if (parts.length > MAX_SIGNATURES) return false;
  let want;
  try {
    want = createHmac("sha256", secret).update(body).digest();
  } catch {
    return false;
  }
  let ok = false;
  for (const part of parts) {
    const m = SIGNATURE_PART_RE.exec(part.trim());
    if (!m) continue;
    const given = Buffer.from(m[1], "hex");
    // no early exit: every part is compared
    if (given.length === want.length && timingSafeEqual(given, want)) ok = true;
  }
  return ok;
}

/** The fault report of an incident (`event.data`). Undefined when a field is longer than the contract allows. */
export function incidentReport(data) {
  const number = Number.isSafeInteger(data.number) ? data.number : undefined;
  const label = `PagerDuty incident ${number !== undefined ? `#${number} (${data.id})` : data.id}`;
  const title = text(data.title) || (number !== undefined ? `PagerDuty incident #${number}` : `PagerDuty incident ${data.id}`);
  const service = isObject(data.service) ? text(data.service.summary) : "";
  const urgency = text(data.urgency);
  const priority = isObject(data.priority) ? text(data.priority.summary) : "";
  const lines = [
    title,
    service !== "" ? `Service: ${service}` : "",
    urgency !== "" ? `Urgency: ${urgency}` : "",
    priority !== "" ? `Priority: ${priority}` : "",
    label,
  ].filter((l) => l !== "");
  const link = typeof data.html_url === "string" && data.html_url.startsWith("https://") ? clean(data.html_url) : "";
  const report = { key: data.id, title, text: lines.join("\n"), ...(link !== "" ? { link } : {}) };
  for (const [field, max] of Object.entries(LIMITS)) {
    const v = report[field];
    if (typeof v === "string" && v.length > max) return undefined;
  }
  return report;
}

const SUPPORTED = new Set(["incident.triggered", "incident.resolved"]);

/**
 * The answer for a body whose signature is right. Order: JSON, the event and its type, settings, the incident, its service, then the
 * report. `answers` is the list of answer kinds the core accepts: `resolved` is answered only when it is listed (an older core
 * does not know it).
 */
export function pagerDutyAnswer(body, settings, answers) {
  let json;
  try {
    json = JSON.parse(Buffer.from(body).toString("utf8"));
  } catch {
    return { kind: "invalid" };
  }
  if (!isObject(json)) return { kind: "invalid" };
  const event = json.event;
  if (!isObject(event) || event.resource_type !== "incident" || typeof event.event_type !== "string" || !SUPPORTED.has(event.event_type)) return { kind: "ignored" };
  const serviceId = settings?.service_id;
  if (typeof serviceId !== "string" || !PAGERDUTY_ID_RE.test(serviceId)) return { kind: "settings" };
  const data = event.data;
  if (!isObject(data) || typeof data.id !== "string" || !PAGERDUTY_ID_RE.test(data.id)) return { kind: "invalid" };
  if (!isObject(data.service) || data.service.id !== serviceId) return { kind: "ignored" };
  if (event.event_type === "incident.resolved") {
    return Array.isArray(answers) && answers.includes("resolved") ? { kind: "resolved", key: data.id } : { kind: "ignored" };
  }
  const report = incidentReport(data);
  return report ? { kind: "fault", fault: report } : { kind: "invalid" };
}

/** The fault source `pagerduty`. The signature is checked first, before any field of the body is read. */
export function createPagerDutySource() {
  return {
    name: SOURCE_NAME,
    webhook(request) {
      if (!pagerDutySignatureOk(request.secret, request.body, request.headers["x-pagerduty-signature"])) return { kind: "refused" };
      return pagerDutyAnswer(request.body, request.settings, request.answers);
    },
  };
}

export function register(api) {
  if (typeof api.faultSource !== "function") throw new Error("pagerduty plugin: needs plugin API 0.16 or later");
  api.faultSource(createPagerDutySource());
}
