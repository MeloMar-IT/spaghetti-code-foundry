import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { blockedAddress } from "../../tools/containers/egress-proxy.mjs";

// The built-in `docs-site` plugin (#1942): a read-only connector that searches and reads ONE documentation site. Plain ESM, Node
// built-ins only. The Foundry calls it through the run's plugin endpoint and broker, so grants, refusals, the run log and the
// evidence work as for any connector. A page is untrusted data: it is cut, stripped of markup and redacted before it is returned.

export const apiVersion = "0.13";
/** What the plugin needs: its options, the stored token named in token_secret, and the host of the site. */
export const needs = { settings: ["site", "token_secret"], secrets: [{ option: "token_secret" }], hosts: [{ option: "site" }] };

export const CONNECTOR_NAME = "docs-site";
export const MAX_PAGE_BYTES = 2 * 1024 * 1024;
export const MAX_TEXT_CHARS = 200_000;
export const REQUEST_TIMEOUT_MS = 30_000;
const MAX_URL = 2048;
const MAX_QUERY = 200;
const ALLOWED = ["site", "token_secret"];
const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const fail = (reason) => new Error(`docs-site plugin: ${reason}`);

/**
 * Checks the options. The errors name option keys only, never a value (a value may be an address or a secret's name).
 * Returns `{ base, loopback, tokenSecret? }`; `base` always ends with a slash.
 */
export function parseDocsSiteOptions(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw fail("the options must be an object");
  for (const key of Object.keys(raw)) {
    if (ALLOWED.includes(key)) continue;
    if (/token|password|secret|key/i.test(key)) throw fail("the token is not an option: save it on the Credentials page as a token and name it with token_secret");
    throw fail(`unknown option ${/^[A-Za-z_]{1,40}$/.test(key) ? `"${key}"` : "(invalid name)"}`);
  }
  const site = raw.site;
  const why = "site must be the https address of one documentation site (or plain http for a site on this computer), with no user, query or fragment";
  if (typeof site !== "string" || site.length > MAX_URL || /\s/.test(site) || CONTROL.test(site) || site.includes("?") || site.includes("#")) throw fail(why);
  let url;
  try {
    url = new URL(site);
  } catch {
    throw fail(why);
  }
  if (url.username || url.password || url.search || url.hash) throw fail(why);
  const loopback = url.protocol === "http:";
  if (loopback) {
    if (!LOOPBACK_HOST.test(url.hostname)) throw fail("site: plain http is only allowed for localhost, 127.x.x.x or [::1]");
  } else if (url.protocol === "https:") {
    const bare = url.hostname.replace(/^\[|\]$/g, "");
    if (bare === "localhost" || bare.endsWith(".localhost") || bare === "" || (isIP(bare) && blockedAddress(bare))) throw fail("site: the host must be a public address");
  } else throw fail(why);
  if (!url.pathname.endsWith("/")) url.pathname = `${url.pathname}/`;
  const out = { base: url.href, loopback };
  if (raw.token_secret !== undefined) {
    const t = raw.token_secret;
    if (typeof t !== "string" || t !== t.trim() || t.length < 1 || t.length > 100 || CONTROL.test(t) || t.toLowerCase().startsWith("repo:")) {
      throw fail("token_secret must be the name of a stored token (1 to 100 characters)");
    }
    out.tokenSecret = t;
  }
  return out;
}

/**
 * The address a page request goes to, or undefined when it is not inside the site. `raw` is an absolute address or a path relative
 * to the site. The base ends with a slash, so a sibling prefix (`/docs-private/`) is outside; encoded separators, backslashes and
 * dot segments are refused or resolved before the check; the fragment is dropped.
 */
export function pageUrl(base, raw) {
  if (typeof raw !== "string" || raw.length < 1 || raw.length > MAX_URL) return undefined;
  if (raw.includes("\\") || CONTROL.test(raw) || /%2f|%5c|%00/i.test(raw)) return undefined;
  const b = new URL(base);
  let u;
  try {
    u = new URL(raw, b);
  } catch {
    return undefined;
  }
  u.hash = "";
  if (u.protocol !== b.protocol || u.host !== b.host || u.username || u.password) return undefined;
  return u.pathname.startsWith(b.pathname) ? u : undefined;
}

const BLOCK_TAGS = new Set(["p", "div", "br", "li", "h1", "h2", "h3", "h4", "h5", "h6", "tr", "pre", "section", "article"]);
const isNameChar = (c) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57);
const lowerAscii = (s) => s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };

function decodeEntities(text) {
  return text.replace(/&(#\d{1,7}|#x[0-9a-f]{1,6}|[a-z]{2,8});/gi, (m, e) => {
    if (e[0] !== "#") return NAMED[e.toLowerCase()] ?? m;
    const n = e[1] === "x" || e[1] === "X" ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
    return n >= 1 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : "";
  });
}

/**
 * The text of an HTML page: one linear pass with indexOf (no backtracking on long or broken input). Comments, scripts and styles
 * are dropped, block tags become line breaks, entities are decoded once.
 */
export function htmlToText(html) {
  const lower = lowerAscii(html);
  const n = html.length;
  const out = [];
  let i = 0;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      out.push(html.slice(i));
      break;
    }
    if (lt > i) out.push(html.slice(i, lt));
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    let j = lt + 1;
    const next = html[j];
    if (next === "!" || next === "?") {
      const end = html.indexOf(">", j);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (next === "/") j++;
    let k = j;
    while (k < n && isNameChar(html.charCodeAt(k))) k++;
    if (k === j) {
      out.push("<"); // a "<" in the text, not a tag
      i = lt + 1;
      continue;
    }
    const gt = html.indexOf(">", k);
    if (gt < 0) break; // an unclosed tag: the rest is markup
    const name = lower.slice(j, k);
    i = gt + 1;
    if (next !== "/" && (name === "script" || name === "style")) {
      const close = lower.indexOf(`</${name}`, i);
      if (close < 0) break;
      const end = html.indexOf(">", close);
      i = end < 0 ? n : end + 1;
    } else if (BLOCK_TAGS.has(name)) out.push("\n");
  }
  const lines = decodeEntities(out.join(""))
    .replaceAll("\r", "")
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .split("\n")
    .map((l) => l.trim());
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

const isLoopbackAddress = (a) => {
  const v = a.toLowerCase();
  return v === "::1" || v.startsWith("127.") || v.startsWith("::ffff:127.");
};

/**
 * A `lookup` for http(s).request that checks the address the name resolves to, at connect time. `public`: every address must be
 * public. `loopback`: every address must be loopback. `resolve` is dns.lookup (a test passes its own).
 */
export function safeLookup(resolve = dns.lookup, mode = "public") {
  return (hostname, options, cb) => {
    const wantAll = Boolean(options && typeof options === "object" && options.all);
    resolve(hostname, { all: true }, (err, found) => {
      if (err) return cb(err);
      const list = Array.isArray(found) ? found : [{ address: found, family: isIP(found) }];
      if (!list.length) return cb(Object.assign(new Error("no address"), { code: "ENOTFOUND" }));
      if (mode === "loopback" ? list.some((a) => !isLoopbackAddress(a.address)) : list.some((a) => blockedAddress(a.address))) {
        return cb(Object.assign(new Error("address not allowed"), { code: mode === "loopback" ? "ENOTLOOPBACK" : "EPRIVATE" }));
      }
      return wantAll ? cb(null, list) : cb(null, list[0].address, list[0].family);
    });
  };
}

const TEXT_TYPES = new Set(["application/xhtml+xml", "application/json"]);
const reason = (e) => {
  const code = e && typeof e.code === "string" ? e.code : "";
  if (code === "EPRIVATE") return "the site address is not a public address";
  if (code === "ENOTLOOPBACK") return "the site address is not on this computer";
  return `the site could not be reached${/^[A-Z0-9_]{1,40}$/.test(code) ? ` (${code})` : ""}`;
};

/**
 * Reads one page: never follows a redirect, never accepts compression, and gives up on every early exit by destroying the
 * response. Resolves `{ type, body }`; rejects with a fixed reason (never the token).
 */
export function fetchPage(url, o) {
  return new Promise((resolve, reject) => {
    let done = false;
    let req;
    let timer;
    const onAbort = () => finish(new Error("the call was stopped"));
    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      o.signal?.removeEventListener("abort", onAbort);
      if (err) {
        req?.destroy();
        reject(err);
      } else resolve(value);
    };
    if (o.signal?.aborted) return reject(new Error("the call was stopped"));
    const bare = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(bare) && (o.loopback ? !isLoopbackAddress(bare) : blockedAddress(bare))) return reject(new Error("the site address is not allowed"));
    timer = setTimeout(() => finish(new Error("the site did not answer in time")), o.timeoutMs);
    o.signal?.addEventListener("abort", onAbort, { once: true });
    const headers = { accept: "text/html, text/plain, application/xhtml+xml, application/json;q=0.9", "accept-encoding": "identity", "user-agent": "scf-docs-site" };
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    const lib = url.protocol === "https:" ? https : http;
    try {
      req = lib.request(url, { method: "GET", headers, lookup: o.lookup, agent: false }, (res) => {
        const bail = (msg) => {
          res.destroy();
          finish(new Error(msg));
        };
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) return bail(`the page redirects (HTTP ${status})`);
        if (status < 200 || status >= 300) return bail(`the site answered HTTP ${status}`);
        const encoding = String(res.headers["content-encoding"] ?? "identity").trim().toLowerCase();
        if (encoding !== "identity") return bail("the page is compressed");
        const type = String(res.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
        if (!type) return bail("the page has no type");
        if (!type.startsWith("text/") && !TEXT_TYPES.has(type)) return bail("the page is not text");
        const declared = Number.parseInt(res.headers["content-length"] ?? "", 10);
        if (declared > o.maxBytes) return bail("the page is too large");
        const chunks = [];
        let size = 0;
        res.on("data", (c) => {
          if (done) return;
          size += c.length;
          if (size > o.maxBytes) return bail("the page is too large");
          chunks.push(c);
        });
        res.on("end", () => {
          if (!res.complete || (Number.isFinite(declared) && declared !== size)) finish(new Error("the page was cut off"));
          else finish(undefined, { type, body: Buffer.concat(chunks) });
        });
        res.on("error", () => finish(new Error("the page was cut off")));
        res.on("close", () => finish(new Error("the page was cut off")));
      });
      req.on("error", (e) => finish(new Error(reason(e))));
      req.end();
    } catch (e) {
      finish(new Error(reason(e)));
    }
  });
}

/** The token with its raw, JSON-escaped and URL-encoded forms replaced, longest first. */
function hideToken(text, token) {
  if (!token) return text;
  const forms = [...new Set([token, JSON.stringify(token).slice(1, -1), encodeURIComponent(token)])].sort((a, b) => b.length - a.length);
  return forms.reduce((t, f) => (f ? t.split(f).join("[redacted]") : t), text);
}

const TOOLS = Object.freeze([
  Object.freeze({
    name: "search",
    access: "read",
    description: "Search the documentation site. Gives the text of the site's search page for the query.",
    inputSchema: { type: "object", properties: { query: { type: "string", minLength: 1, maxLength: MAX_QUERY } }, required: ["query"], additionalProperties: false },
  }),
  Object.freeze({
    name: "read_page",
    access: "read",
    description: "Read one page of the documentation site, as text. The url is a path of the site or a full address inside it.",
    inputSchema: { type: "object", properties: { url: { type: "string", minLength: 1, maxLength: MAX_URL } }, required: ["url"], additionalProperties: false },
  }),
]);

/**
 * The connector. `deps`: `token` (reads the stored token again for each call), `lookup` (replaces dns.lookup), `maxPageBytes`, `timeoutMs`.
 * Arguments are checked before any request. A page is returned as `Page: <address>` and the text.
 */
export function createDocsSite(opts, deps = {}) {
  const baseUrl = new URL(opts.base);
  const lookup = safeLookup(deps.lookup ?? dns.lookup, opts.loopback ? "loopback" : "public");
  return {
    name: CONNECTOR_NAME,
    tools: TOOLS,
    async call(tool, args, signal) {
      let url;
      if (tool === "search") {
        const q = args?.query;
        if (typeof q !== "string" || q.trim().length < 1 || q.trim().length > MAX_QUERY || CONTROL.test(q)) throw new Error(`query must be 1 to ${MAX_QUERY} characters`);
        url = new URL(`search?q=${encodeURIComponent(q.trim())}`, baseUrl);
      } else if (tool === "read_page") {
        url = pageUrl(opts.base, args?.url);
        if (!url) throw new Error("the address is outside the site");
      } else throw new Error("unknown tool");
      let token;
      if (opts.tokenSecret) {
        token = deps.token?.();
        if (!token) throw new Error("no token is stored under the name in token_secret");
      }
      const page = await fetchPage(url, { signal, token, lookup, loopback: opts.loopback, maxBytes: deps.maxPageBytes ?? MAX_PAGE_BYTES, timeoutMs: deps.timeoutMs ?? REQUEST_TIMEOUT_MS });
      const raw = new TextDecoder("utf-8").decode(page.body);
      const text = page.type === "text/html" || page.type === "application/xhtml+xml" ? htmlToText(raw) : raw;
      const safe = hideToken(`Page: ${url.href}\n\n${text}`, token);
      return safe.length > MAX_TEXT_CHARS ? `${safe.slice(0, MAX_TEXT_CHARS)}\n(cut at ${MAX_TEXT_CHARS} characters)` : safe;
    },
  };
}

export function register(api) {
  if (typeof api?.connector !== "function") throw fail("needs plugin API 0.13 or later");
  const opts = parseDocsSiteOptions(api.options);
  const { tokenSecret } = opts;
  if (tokenSecret) {
    let present = false;
    try {
      present = api.secret(tokenSecret) !== undefined;
    } catch {
      present = false;
    }
    if (!present) console.warn("docs-site plugin: no token is stored under the name given in token_secret; calls fail until an admin saves it on the Credentials page");
  }
  api.connector(createDocsSite(opts, { token: tokenSecret ? () => api.secret(tokenSecret) : undefined }));
}
