import { createHash } from "node:crypto";

const ALLOWED = ["url", "token_secret"];
/** What the plugin needs (plugin API 0.8): its options and the stored token named in token_secret. */
export const needs = { settings: [...ALLOWED], secrets: [{ option: "token_secret" }] };
const LOCAL_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const SEND_TIMEOUT_MS = 10_000;

const fail = (reason) => new Error(`siem plugin: ${reason}`);

/**
 * Checks the options of the plugin. The errors name option keys only, never a value (a value may be a secret or an address).
 * Returns what createSiemSink needs.
 */
export function parseSiemOptions(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw fail("the options must be an object");
  for (const key of Object.keys(raw)) {
    if (ALLOWED.includes(key)) continue;
    if (/token|password|secret|key/i.test(key)) {
      throw fail("the token is not an option: save it on the Credentials page and name it with token_secret");
    }
    throw fail(`unknown option ${/^[A-Za-z_]{1,40}$/.test(key) ? `"${key}"` : "(invalid name)"}`);
  }
  const o = raw;
  const urlProblem = "url must be an https address of the collector (http only to this computer)";
  if (typeof o.url !== "string") throw fail(urlProblem);
  let url;
  try {
    url = new URL(o.url);
  } catch {
    throw fail(urlProblem);
  }
  const local = url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname);
  if ((url.protocol !== "https:" && !local) || url.username || url.password || url.hash) throw fail(urlProblem);
  const tokenSecret = o.token_secret;
  if (typeof tokenSecret !== "string" || tokenSecret.length < 1 || tokenSecret.length > 100 || tokenSecret !== tokenSecret.trim() || CONTROL.test(tokenSecret) || tokenSecret.toLowerCase().startsWith("repo:")) {
    throw fail("token_secret must be the name of a stored token (1 to 100 characters)");
  }
  return { url: url.href, tokenSecret };
}

/**
 * The audit sink: POSTs the lines as JSON lines with a bearer token. `token` is a function that gives the token for each send.
 * Answers true only for a 2xx answer. A missing token or a 4xx answer other than 408 and 429 needs a person (a wrong token or
 * address): it answers "refused" when the core lists it in `answers`, else false, and its status is given to `warn` once per
 * status until a send works. Any other failure (5xx, 408, 429, a redirect, an error, an abort) answers false; no text of an error or of the receiver reaches a log.
 * A line can be sent twice (an answer that got lost): `idempotency-key` is the SHA-256 of the body, the same for each retry.
 * Each line is sent as it is written. When an admin has turned audit ids on (`scf audit ids on`), a line carries an `id`
 * (a UUID stored in the line, the same in every retry and after a restart): the receiver must drop repeats by that `id`,
 * not by the body or the time (two different events can look alike). A line without an `id` has no reliable key: keep it.
 * The receiver checks the lines it gets itself; the core does not check what the receiver reads.
 */
export function createSiemSink(opts, { token, fetchImpl = fetch, warn = () => undefined }) {
  const warned = new Set();
  return {
    name: "siem-https",
    async send(lines, signal, answers) {
      // "refused" only when the core lists it; an older core passes no list and would call it invalid
      const refusal = Array.isArray(answers) && answers.includes("refused") ? "refused" : false;
      // one controller for the caller's signal and the own deadline (AbortSignal.any is missing on early Node 20 releases)
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      const timer = setTimeout(onAbort, SEND_TIMEOUT_MS);
      timer.unref();
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      try {
        const secret = token();
        if (typeof secret !== "string" || secret === "") return refusal;
        const body = `${lines.join("\n")}\n`;
        const res = await fetchImpl(opts.url, {
          method: "POST",
          headers: {
            "content-type": "application/x-ndjson",
            authorization: `Bearer ${secret}`,
            "idempotency-key": createHash("sha256").update(body).digest("hex"),
          },
          body,
          redirect: "error",
          signal: controller.signal,
        });
        await res.body?.cancel().catch(() => undefined);
        if (res.ok) {
          warned.clear();
          return true;
        }
        const permanent = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
        if (!permanent) return false;
        if (!warned.has(res.status)) {
          warned.add(res.status);
          warn(`siem plugin: the collector refuses the audit lines (HTTP ${res.status}); check the url and the token`);
        }
        return refusal;
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
      }
    },
  };
}

export function register(api) {
  if (typeof api?.auditSink !== "function" || typeof api?.secret !== "function") throw fail("needs a Foundry with api.auditSink");
  const opts = parseSiemOptions(api.options);
  let present = false;
  try {
    present = api.secret(opts.tokenSecret) !== undefined;
  } catch {
    present = false;
  }
  if (!present) console.warn("siem plugin: no token is stored under the name given in token_secret; nothing is sent until an admin saves it on the Credentials page");
  api.auditSink(createSiemSink(opts, { token: () => api.secret(opts.tokenSecret), warn: (m) => console.warn(m) }));
}
