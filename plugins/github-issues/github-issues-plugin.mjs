// The built-in `github-issues` plugin (#1938): a read-only connector that lists the issues of allowed repositories, reads one issue
// and reads its comments. Plain ESM, Node built-ins and the global fetch only. The Foundry calls it through the run's plugin endpoint
// and broker, so grants, refusals, the run log and the evidence work as for any connector. Issue text is untrusted data: it is only
// returned as tool output, redacted and cut, and never put into a command.

export const apiVersion = "0.13";
/** What the plugin needs: its options, the stored token named in token_secret, and the host of the GitHub API. */
export const needs = { settings: ["repositories", "token_secret"], secrets: [{ option: "token_secret" }], hosts: ["api.github.com"] };

export const CONNECTOR_NAME = "github-issues";
export const API_ORIGIN = "https://api.github.com";
export const MAX_ANSWER_BYTES = 5 * 1024 * 1024;
export const MAX_TEXT_CHARS = 200_000;
export const MAX_REPOSITORIES = 100;
export const MAX_PAGE = 100;
const MAX_NUMBER = 2_147_483_647;
const ISSUES_PER_PAGE = 30;
const COMMENTS_PER_PAGE = 50;
const ALLOWED = ["repositories", "token_secret"];
const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const STATES = ["open", "closed", "all"];
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// eslint-disable-next-line no-control-regex
const CONTROL_G = /[\u0000-\u001f\u007f-\u009f]/g;

const fail = (reason) => new Error(`github-issues plugin: ${reason}`);

/**
 * Checks the options. The errors name option keys only, never a value. Returns `{ repositories, tokenSecret }`; duplicates
 * (compared without case) are dropped and the first spelling is kept.
 */
export function parseGithubIssuesOptions(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw fail("the options must be an object");
  for (const key of Object.keys(raw)) {
    if (ALLOWED.includes(key)) continue;
    if (/token|password|secret|key/i.test(key)) throw fail("the token is not an option: save it on the Credentials page as a token and name it with token_secret");
    throw fail(`unknown option ${/^[A-Za-z_]{1,40}$/.test(key) ? `"${key}"` : "(invalid name)"}`);
  }
  const list = raw.repositories;
  const why = `repositories must be a list of 1 to ${MAX_REPOSITORIES} names in the form owner/name`;
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_REPOSITORIES) throw fail(why);
  const seen = new Set();
  const repositories = [];
  for (const r of list) {
    if (typeof r !== "string" || !REPOSITORY.test(r)) throw fail(why);
    const name = r.split("/")[1];
    if (name === "." || name === "..") throw fail(why);
    if (seen.has(r.toLowerCase())) continue;
    seen.add(r.toLowerCase());
    repositories.push(r);
  }
  const t = raw.token_secret;
  if (typeof t !== "string" || t !== t.trim() || t.length < 1 || t.length > 100 || CONTROL.test(t) || t.toLowerCase().startsWith("repo:")) {
    throw fail("token_secret must be the name of a stored token (1 to 100 characters)");
  }
  return { repositories, tokenSecret: t };
}

/** The token with its raw, JSON-escaped and URL-encoded forms replaced, longest first. */
function hideToken(text, token) {
  if (!token) return text;
  const forms = [...new Set([token, JSON.stringify(token).slice(1, -1), encodeURIComponent(token)])].sort((a, b) => b.length - a.length);
  return forms.reduce((t, f) => (f ? t.split(f).join("[redacted]") : t), text);
}

const clean = (v, max) => (typeof v === "string" ? v.replace(CONTROL_G, " ").trim().slice(0, max) : "");
const bodyText = (v) => (typeof v === "string" && v.trim() !== "" ? v.replaceAll("\r", "") : "(no description)");
const badAnswer = () => new Error("GitHub gave an answer that is not valid");

const REPOSITORY_PROP = { type: "string", minLength: 3, maxLength: 140 };
const NUMBER_PROP = { type: "integer", minimum: 1, maximum: MAX_NUMBER };
const PAGE_PROP = { type: "integer", minimum: 1, maximum: MAX_PAGE };
const TOOLS = Object.freeze([
  Object.freeze({
    name: "list_issues",
    access: "read",
    description: "List the issues of an allowed repository, 30 a page (pull requests are left out). state is open (default), closed or all.",
    inputSchema: { type: "object", properties: { repository: REPOSITORY_PROP, state: { type: "string", enum: STATES }, page: PAGE_PROP }, required: ["repository"], additionalProperties: false },
  }),
  Object.freeze({
    name: "read_issue",
    access: "read",
    description: "Read one issue of an allowed repository: title, author, labels, dates and body.",
    inputSchema: { type: "object", properties: { repository: REPOSITORY_PROP, number: NUMBER_PROP }, required: ["repository", "number"], additionalProperties: false },
  }),
  Object.freeze({
    name: "read_comments",
    access: "read",
    description: "Read the comments of one issue of an allowed repository, 50 a page.",
    inputSchema: { type: "object", properties: { repository: REPOSITORY_PROP, number: NUMBER_PROP, page: PAGE_PROP }, required: ["repository", "number"], additionalProperties: false },
  }),
]);

const stopped = () => new Error("the call was stopped");

/** Reads a body up to the size limit. The body is cancelled on every early exit. */
async function readCapped(res, signal) {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    let r = await reader.read();
    while (!r.done) {
      size += r.value.byteLength;
      if (size > MAX_ANSWER_BYTES) throw new Error("GitHub gave an answer that is too large");
      chunks.push(r.value);
      if (signal?.aborted) throw stopped();
      r = await reader.read();
    }
  } catch (e) {
    if (signal?.aborted) throw stopped();
    if (e instanceof Error && e.message === "GitHub gave an answer that is too large") throw e;
    throw new Error("GitHub could not be reached");
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString("utf8");
}

const cancelBody = (res) => {
  res.body?.cancel().catch(() => {});
};

/** One GET. Resolves `{ json, next }`; rejects with a fixed text (never the token or the response body). */
async function request(path, token, signal, doFetch) {
  let res;
  try {
    res = await doFetch(`${API_ORIGIN}${path}`, {
      method: "GET",
      redirect: "error",
      signal,
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "scf-github-issues" },
    });
  } catch {
    throw signal?.aborted ? stopped() : new Error("GitHub could not be reached");
  }
  if (!res.ok) {
    cancelBody(res);
    const s = res.status;
    if (s === 401) throw new Error("GitHub refused the token (HTTP 401)");
    if ((s === 403 || s === 429) && res.headers.get("x-ratelimit-remaining") === "0") throw new Error(`GitHub's rate limit is reached (HTTP ${s})`);
    if (s === 404) throw new Error("not found on GitHub (HTTP 404)");
    throw new Error(`GitHub answered HTTP ${s}`);
  }
  const link = res.headers.get("link") ?? "";
  const next = link.split(",").some((part) => part.includes('rel="next"'));
  let raw;
  try {
    raw = await readCapped(res, signal);
  } catch (e) {
    cancelBody(res);
    throw e;
  }
  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    cancelBody(res);
    throw new Error("GitHub gave an answer that is not JSON");
  }
  return { json, next };
}

const moreLine = (next, page) => {
  if (!next) return [];
  return [page < MAX_PAGE ? `More: page ${page + 1}` : `More: not shown, this tool reads up to page ${MAX_PAGE}`];
};
const login = (u) => clean(u?.login, 100) || "(unknown)";
const labelNames = (labels) => (Array.isArray(labels) ? labels.map((l) => clean(typeof l === "string" ? l : l?.name, 100)).filter(Boolean) : []);

/**
 * The connector. `opts`: the result of parseGithubIssuesOptions. `deps`: `token` (reads the stored token again for each call) and
 * `fetch` (replaces the global fetch). Every refusal happens before any request.
 */
export function createGithubIssues(opts, deps) {
  const allowed = new Map(opts.repositories.map((r) => [r.toLowerCase(), r]));
  const argError = (what) => new Error(`${what} is not valid`);
  const integer = (v, min, max, what) => {
    if (!Number.isInteger(v) || v < min || v > max) throw argError(what);
    return v;
  };
  return {
    name: CONNECTOR_NAME,
    tools: TOOLS,
    async call(tool, args, signal) {
      if (!TOOLS.some((t) => t.name === tool)) throw new Error("unknown tool");
      const a = args && typeof args === "object" && !Array.isArray(args) ? args : {};
      if (typeof a.repository !== "string" || a.repository.length > 140) throw argError("repository");
      const repository = allowed.get(a.repository.toLowerCase());
      if (!repository) throw new Error("the repository is not in the list of this connector");
      const number = tool === "list_issues" ? 0 : integer(a.number, 1, MAX_NUMBER, "number");
      const page = a.page === undefined ? 1 : integer(a.page, 1, MAX_PAGE, "page");
      if (tool === "read_issue" && a.page !== undefined) throw argError("page");
      let state = "open";
      if (tool === "list_issues" && a.state !== undefined) {
        if (typeof a.state !== "string" || !STATES.includes(a.state)) throw argError("state");
        state = a.state;
      }
      if (signal?.aborted) throw stopped();
      let token;
      try {
        token = deps.token();
      } catch {
        token = undefined;
      }
      if (typeof token !== "string" || token === "") throw new Error("no token is stored under the name in token_secret");
      const doFetch = deps.fetch ?? globalThis.fetch;
      const base = `/repos/${repository}/issues`;
      let text;
      if (tool === "list_issues") {
        const { json, next } = await request(`${base}?state=${state}&per_page=${ISSUES_PER_PAGE}&page=${page}`, token, signal, doFetch);
        if (!Array.isArray(json)) throw badAnswer();
        const lines = [];
        for (const i of json) {
          if (!i || typeof i !== "object" || !Number.isInteger(i.number) || typeof i.title !== "string") throw badAnswer();
          if (i.pull_request) continue;
          const labels = labelNames(i.labels);
          lines.push(`#${i.number} [${clean(i.state, 20)}] ${clean(i.title, 500)}${labels.length ? ` · labels: ${labels.join(", ")}` : ""} · updated ${clean(i.updated_at, 40)}`);
        }
        text = [`Repository: ${repository} (${state} issues, page ${page}; pull requests are left out)`, ...(lines.length ? lines : ["(no issues)"]), ...moreLine(next, page)].join("\n");
      } else if (tool === "read_issue") {
        const { json: i } = await request(`${base}/${number}`, token, signal, doFetch);
        if (!i || typeof i !== "object" || Array.isArray(i) || !Number.isInteger(i.number) || typeof i.title !== "string") throw badAnswer();
        if (i.pull_request) throw new Error("that number is a pull request, not an issue");
        text = [
          `Issue ${repository}#${i.number} [${clean(i.state, 20)}]`,
          `Title: ${clean(i.title, 500)}`,
          `Author: ${login(i.user)}`,
          `Labels: ${labelNames(i.labels).join(", ") || "(none)"}`,
          `Created: ${clean(i.created_at, 40)}`,
          `Updated: ${clean(i.updated_at, 40)}`,
          `Comments: ${Number.isInteger(i.comments) ? i.comments : 0} (read them with read_comments)`,
          "",
          bodyText(i.body),
        ].join("\n");
      } else {
        const { json, next } = await request(`${base}/${number}/comments?per_page=${COMMENTS_PER_PAGE}&page=${page}`, token, signal, doFetch);
        if (!Array.isArray(json)) throw badAnswer();
        const parts = [];
        for (const c of json) {
          if (!c || typeof c !== "object") throw badAnswer();
          parts.push(`--- comment by ${login(c.user)} at ${clean(c.created_at, 40)}\n${bodyText(c.body)}`);
        }
        text = [`Comments of ${repository}#${number}, page ${page}`, ...(parts.length ? parts : ["(no comments)"]), ...moreLine(next, page)].join("\n");
      }
      const safe = hideToken(text, token);
      return safe.length > MAX_TEXT_CHARS ? `${safe.slice(0, MAX_TEXT_CHARS)}\n(cut at ${MAX_TEXT_CHARS} characters)` : safe;
    },
  };
}

export function register(api) {
  if (typeof api?.connector !== "function") throw fail("needs plugin API 0.13 or later");
  const opts = parseGithubIssuesOptions(api.options);
  const { tokenSecret } = opts;
  let present = false;
  try {
    present = api.secret(tokenSecret) !== undefined;
  } catch {
    present = false;
  }
  if (!present) console.warn("github-issues plugin: no token is stored under the name given in token_secret; calls fail until an admin saves it on the Credentials page");
  api.connector(createGithubIssues(opts, { token: () => api.secret(tokenSecret) }));
}
