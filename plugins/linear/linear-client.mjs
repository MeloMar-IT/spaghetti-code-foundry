// The GraphQL transport of the Linear plugin. Plain ESM, Node's global fetch.
// Rules: the API key is only ever sent in the `authorization` header to the configured address; no header, request or raw error
// object goes into any message; a write is sent once and never repeated; every request refuses redirects and has the caller's signal.

const MAX_ANSWER = 10 * 1024 * 1024;

export const UNKNOWN_OUTCOME = "Linear write outcome unknown; check the issue before repeating it";
const NO_ANSWER = "Linear did not answer";
const TOO_LARGE = "Linear gave an answer that is too large";
const NOT_JSON = "Linear gave an answer that is not JSON";
const REFUSED = "Linear refused the request";
export const BAD_ANSWER = "Linear gave an answer that is not valid";

const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** Replaces the key (as it is, JSON-escaped and URL-encoded) in `text`, longest form first. */
export function hideToken(text, token) {
  if (typeof text !== "string" || typeof token !== "string" || token === "") return text;
  const forms = [...new Set([token, JSON.stringify(token).slice(1, -1), encodeURIComponent(token)])].sort((a, b) => b.length - a.length);
  let out = text;
  for (const f of forms) out = out.replaceAll(f, "[redacted]");
  return out;
}

/** The error of a write that may or may not have happened. It logs first: the work source handle hides the message of a plugin. */
export function unknownOutcome(log, operation, why) {
  // fixed words only: the operation name and the reason are constants of the plugin
  log?.(`linear plugin: ${operation} outcome unknown (${why})`);
  return new Error(UNKNOWN_OUTCOME);
}

export function abortReason(signal) {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}

async function readCapped(res, signal) {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    let r = await reader.read();
    while (!r.done) {
      size += r.value.byteLength;
      if (size > MAX_ANSWER) throw new Error(TOO_LARGE);
      chunks.push(r.value);
      if (signal.aborted) throw abortReason(signal);
      r = await reader.read();
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * One request function pair for one operation of the plugin. `read` is tried once more after a network failure (not after an
 * abort or an answer); `write` is sent once. Both give the `data` of the answer.
 */
export function createLinearClient({ url, token, signal, fetch: fetchFn, log }) {
  const unknown = (operation, why) => unknownOutcome(log, operation, why);

  async function once(operation, query, variables, write) {
    const doFetch = fetchFn ?? globalThis.fetch;
    let res;
    try {
      res = await doFetch(url, {
        method: "POST",
        redirect: "error",
        signal,
        headers: { authorization: token, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ operationName: operation, query, variables }),
      });
    } catch {
      if (write) throw unknown(operation, "no answer");
      if (signal.aborted) throw abortReason(signal);
      const e = new Error(NO_ANSWER);
      e.retry = true;
      throw e;
    }
    if (!res.ok) {
      res.body?.cancel().catch(() => {});
      // a server or gateway error can come after Linear made the write: its outcome is unknown, and it is not repeated
      if (write && (res.status >= 500 || res.status === 408 || res.status === 429)) throw unknown(operation, `answer ${res.status}`);
      const e = new Error(`Linear answered ${res.status}`);
      e.status = res.status;
      throw e;
    }
    let raw;
    try {
      raw = await readCapped(res, signal);
    } catch (e) {
      if (write) throw unknown(operation, "answer lost");
      if (signal.aborted) throw abortReason(signal);
      throw new Error(e instanceof Error && e.message === TOO_LARGE ? TOO_LARGE : NO_ANSWER);
    }
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      if (write) throw unknown(operation, "answer is not JSON");
      throw new Error(NOT_JSON);
    }
    const data = isRecord(body) ? body.data : undefined;
    const hasData = isRecord(data);
    const hasErrors = isRecord(body) && body.errors !== undefined && body.errors !== null;
    if (!write) {
      if (hasErrors) throw new Error(REFUSED);
      if (!hasData) throw new Error(BAD_ANSWER);
      return data;
    }
    if (hasErrors) {
      // data next to errors: part of the write may have happened
      if (hasData) throw unknown(operation, "errors next to data");
      throw new Error(REFUSED);
    }
    if (!hasData) throw unknown(operation, "answer is not valid");
    return data;
  }

  return {
    async read(operation, query, variables) {
      try {
        return await once(operation, query, variables, false);
      } catch (e) {
        if (e instanceof Error && e.retry === true && !signal.aborted) return once(operation, query, variables, false);
        throw e;
      }
    },
    write: (operation, query, variables) => once(operation, query, variables, true),
  };
}
