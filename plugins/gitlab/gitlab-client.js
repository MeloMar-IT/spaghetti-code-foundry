// The request code shared by the GitLab work source and code platform (REST API v4). Plain ESM, no dependencies.
// Rules: the token is read for each operation and kept nowhere; no header, request or raw error object goes into any message;
// a write is never repeated; every request refuses redirects and has the caller's signal; answers are capped.

import https from "node:https";
import { Readable } from "node:stream";

const MAX_ANSWER = 10 * 1024 * 1024;
/** The bytes of all answers of one operation (one call of the plugin, with its pages): 32 MB. */
const MAX_OPERATION = 32 * 1024 * 1024;
const PAGE = 100;
// eslint-disable-next-line no-control-regex
const CONTROL_G = /[\u0000-\u001f\u007f-\u009f]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const SEGMENT = /^[A-Za-z0-9_.-]{1,100}$/;

export const UNKNOWN_OUTCOME = "GitLab write outcome unknown; check GitLab before repeating it";
/** A successful answer whose shape is not what the plugin needs: never turned into an empty or false result. */
export const badAnswer = () => new Error("GitLab gave an answer that is not valid");

export const clean = (v, max) => (typeof v === "string" ? v.replace(CONTROL_G, " ").trim().slice(0, max) : "");

/** An ISO date from a GitLab date; undefined when it is none. */
export function isoDate(s) {
  if (typeof s !== "string" || s.length > 40) return undefined;
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}

export const projectPath = (p) => `/projects/${encodeURIComponent(p)}`;

/** A GitLab project path: 2 to 20 segments of letters, digits, `_`, `.` and `-`, none of them `.` or `..`. */
export function validProject(p) {
  if (typeof p !== "string" || p.length > 400) return false;
  const parts = p.split("/");
  return parts.length >= 2 && parts.length <= 20 && parts.every((s) => SEGMENT.test(s) && s !== "." && s !== "..");
}

/** A label GitLab can take as one status: a comma would change several labels at once, None and Any are filters. */
export function checkStatusName(v) {
  if (typeof v !== "string" || v.length < 1 || v.length > 100 || CONTROL.test(v) || v.includes(",") || ["none", "any"].includes(v.toLowerCase())) {
    throw new Error("the status is not a label GitLab can take: no comma, control character, None or Any, at most 100 characters");
  }
}

export function abortReason(signal) {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}

/** Reads one answer of at most `cap` bytes; answers the text and its size in bytes. */
export async function readCapped(res, signal, cap = MAX_ANSWER) {
  if (!res.body) return { text: "", size: 0 };
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    let r = await reader.read();
    while (!r.done) {
      size += r.value.byteLength;
      if (size > cap) throw new Error("GitLab gave an answer that is too large");
      chunks.push(r.value);
      if (signal.aborted) throw abortReason(signal);
      r = await reader.read();
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return { text: Buffer.concat(chunks).toString("utf8"), size };
}

/**
 * A fetch-like function over `https.request` that trusts the CA list `ca` (added to the system roots by the caller).
 * It refuses a URL that is not https, and a 3xx answer. TLS checks are never turned off.
 */
export function httpsFetch(ca, request = https.request) {
  return (url, init = {}) =>
    new Promise((resolve, reject) => {
      let u;
      try {
        u = new URL(String(url));
      } catch {
        reject(new TypeError("fetch failed"));
        return;
      }
      if (u.protocol !== "https:") {
        reject(new TypeError("fetch failed"));
        return;
      }
      const signal = init.signal ?? undefined;
      if (signal?.aborted) {
        reject(abortReason(signal));
        return;
      }
      const headers = Object.fromEntries(new Headers(init.headers).entries());
      let done = false;
      const fail = (e) => {
        if (done) return;
        done = true;
        reject(signal?.aborted ? abortReason(signal) : e);
      };
      const req = request(u, { method: init.method ?? "GET", headers, ca, signal });
      const onAbort = () => req.destroy(abortReason(signal));
      signal?.addEventListener("abort", onAbort, { once: true });
      req.on("close", () => signal?.removeEventListener("abort", onAbort));
      req.on("error", () => fail(new TypeError("fetch failed")));
      req.on("response", (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status > 599 || (status >= 300 && status < 400)) {
          res.destroy();
          fail(new TypeError("fetch failed"));
          return;
        }
        res.on("error", () => {}); // a body error reaches the reader through the stream
        const out = new Headers();
        for (const [k, v] of Object.entries(res.headers ?? {})) {
          if (typeof v !== "string") continue;
          try {
            out.set(k, v);
          } catch {
            /* a header name or value Headers refuses is left out */
          }
        }
        try {
          const body = status === 204 || status === 205 ? null : Readable.toWeb(res);
          if (body === null) res.resume();
          done = true;
          resolve(new Response(body, { status, headers: out }));
        } catch {
          res.destroy();
          fail(new TypeError("fetch failed"));
        }
      });
      if (init.body !== undefined) req.write(init.body);
      req.end();
    });
}

/**
 * `opts`: { origin }. `deps`: { token: () => string | undefined, fetch?, ca?: string[], request? }.
 * `begin(signal)` reads the token once and gives { read, write, upload, pages }. `origin` is the address of the server.
 */
export function createGitlabClient(opts, deps) {
  let viaHttps;
  const transport = () => {
    if (deps.fetch) return deps.fetch;
    if (deps.ca) return (viaHttps ??= httpsFetch(deps.ca, deps.request));
    return globalThis.fetch;
  };

  function begin(signal) {
    const token = deps.token();
    if (typeof token !== "string" || token === "") throw new Error("no GitLab token is stored");
    // the bytes of all answers of this operation: a page list cannot add up to more than this
    let consumed = 0;
    // a Uint8Array body is sent as it is (a file); any other body is JSON
    const once = async (method, path, body, write) => {
      let res;
      const isFile = body instanceof Uint8Array;
      try {
        res = await transport()(`${opts.origin}/api/v4${path}`, {
          method,
          redirect: "error",
          signal,
          headers: { "private-token": token, accept: "application/json", ...(body !== undefined ? { "content-type": isFile ? "application/octet-stream" : "application/json" } : {}) },
          ...(body !== undefined ? { body: isFile ? body : JSON.stringify(body) } : {}),
        });
      } catch {
        if (signal.aborted && !write) throw abortReason(signal);
        throw new Error(write ? UNKNOWN_OUTCOME : "GitLab did not answer");
      }
      if (!res.ok) {
        res.body?.cancel().catch(() => {});
        const e = new Error(`GitLab answered ${res.status}`);
        e.status = res.status;
        throw e;
      }
      let got;
      try {
        got = await readCapped(res, signal, Math.min(MAX_ANSWER, MAX_OPERATION - consumed));
      } catch (e) {
        if (!write && signal.aborted) throw abortReason(signal);
        throw new Error(write ? UNKNOWN_OUTCOME : e instanceof Error && e.message === "GitLab gave an answer that is too large" ? e.message : "GitLab did not answer");
      }
      consumed += got.size;
      const raw = got.text;
      if (raw === "") return null;
      try {
        return JSON.parse(raw);
      } catch {
        throw new Error("GitLab gave an answer that is not JSON");
      }
    };
    /** A read: tried once more after a network failure (not after an abort or an answer). */
    const read = async (path) => {
      try {
        return await once("GET", path, undefined, false);
      } catch (e) {
        if (e instanceof Error && e.message === "GitLab did not answer" && !signal.aborted) return once("GET", path, undefined, false);
        throw e;
      }
    };
    return {
      read,
      /** A write: sent once, never repeated. */
      write: (method, path, body) => once(method, path, body ?? {}, true),
      /** A file upload (a PUT of raw bytes): a write, sent once, never repeated. */
      upload: (path, bytes) => once("PUT", path, bytes, true),
      /**
       * A list read page by page (100 a page). `from` entries are skipped; at most `max` are answered.
       * Answers { list, more }: `more` is true when the list may go on.
       */
      async pages(path, max, from = 0) {
        const list = [];
        let skip = from % PAGE;
        let page = Math.floor(from / PAGE) + 1;
        let more = false;
        for (;;) {
          if (signal.aborted) throw abortReason(signal);
          const got = await read(`${path}${path.includes("?") ? "&" : "?"}per_page=${PAGE}&page=${page}`);
          if (!Array.isArray(got) || got.length > PAGE) throw badAnswer();
          list.push(...got.slice(skip));
          skip = 0;
          if (got.length < PAGE) break;
          if (list.length >= max) {
            more = true;
            break;
          }
          page++;
        }
        if (list.length > max) {
          list.length = max;
          more = true;
        }
        return { list, more };
      },
    };
  }

  return { begin, origin: opts.origin };
}
