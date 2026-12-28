// The Jira Cloud work source (REST API v2). Plain ESM, no dependencies, Node's global fetch.
// Rules: the API token is read for each operation and kept nowhere; no header, request or raw error object goes into any
// message; writes are never repeated by this code; every request refuses redirects and has the caller's signal.

const MAX_ANSWER = 10 * 1024 * 1024;
const MAX_TEXT = 100_000;
const PAGE = 100;
const MAX_COMMENTS = 5000;
/** The most search pages one listOpen call reads (with a cursor, the tickets before it are read and left out). */
export const MAX_SCAN_PAGES = 10;
const FIELDS = ["summary", "labels", "status", "created", "updated", "assignee"];
/** A Jira account id as the work source contract accepts it (WORK_AUTHOR_ID_RE in src/work-sources/contract.ts). */
export const ACCOUNT_ID = /^[A-Za-z0-9:_-]{1,128}$/;
/** A status name `assignee:<accountId>`: the issues assigned to that Jira account (listed by JQL, never added or removed). */
const ASSIGNEE = /^assignee:([A-Za-z0-9:_-]{1,90})$/;
// eslint-disable-next-line no-control-regex
const CONTROL_G = /[\u0000-\u001f\u007f-\u009f]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export const UNKNOWN_OUTCOME = "Jira write outcome unknown; check the issue before repeating it";
/** A successful answer whose shape is not what the plugin needs: never turned into an empty or false result. */
const badAnswer = () => new Error("Jira gave an answer that is not valid");

const clean = (v, max) => (typeof v === "string" ? v.replace(CONTROL_G, " ").trim().slice(0, max) : "");
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

/** A JQL string value: quoted, with backslash and quote escaped. */
export function jqlQuote(v) {
  return `"${String(v).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/** An ISO date from a Jira date such as 2026-01-01T10:00:00.000+0000; undefined when it is none. */
export function isoDate(s) {
  if (typeof s !== "string" || s.length > 40) return undefined;
  const t = Date.parse(s.replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}

function abortReason(signal) {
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
      if (size > MAX_ANSWER) throw new Error("Jira gave an answer that is too large");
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
 * `opts`: { origin, email, project?, jql?, inProgress, done }. `deps`: { token: () => string | undefined, forgetToken?, fetch? }.
 * Returns the seven functions of the work source contract, named "jira".
 */
export function createJiraSource(opts, deps) {
  const configured = (s) => same(s, opts.inProgress) || same(s, opts.done);
  const base = opts.project !== undefined ? `project = ${jqlQuote(opts.project)}` : `(${opts.jql})`;

  /** One operation: reads the token once and gives a request function. Nothing is kept after the operation. */
  function begin(signal) {
    const token = deps.token();
    if (typeof token !== "string" || token === "") throw new Error("no Jira API token is stored");
    const auth = `Basic ${Buffer.from(`${opts.email}:${token}`, "utf8").toString("base64")}`;
    const once = async (method, path, body, write) => {
      const doFetch = deps.fetch ?? globalThis.fetch;
      let res;
      try {
        res = await doFetch(`${opts.origin}/rest/api/2${path}`, {
          method,
          redirect: "error",
          signal,
          headers: { authorization: auth, accept: "application/json", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
      } catch {
        if (signal.aborted && !write) throw abortReason(signal);
        throw new Error(write ? UNKNOWN_OUTCOME : "Jira did not answer");
      }
      if (!res.ok) {
        res.body?.cancel().catch(() => {});
        if (res.status === 401) deps.forgetToken?.();
        const e = new Error(`Jira answered ${res.status}`);
        e.status = res.status;
        throw e;
      }
      let raw;
      try {
        raw = await readCapped(res, signal);
      } catch (e) {
        if (!write && signal.aborted) throw abortReason(signal);
        throw new Error(write ? UNKNOWN_OUTCOME : e instanceof Error && e.message === "Jira gave an answer that is too large" ? e.message : "Jira did not answer");
      }
      if (raw === "") return null;
      try {
        return JSON.parse(raw);
      } catch {
        throw new Error("Jira gave an answer that is not JSON");
      }
    };
    return {
      /** A read: tried once more after a network failure (not after an abort or an answer). */
      async read(path, method = "GET", body = undefined) {
        try {
          return await once(method, path, body, false);
        } catch (e) {
          if (e instanceof Error && e.message === "Jira did not answer" && !signal.aborted) return once(method, path, body, false);
          throw e;
        }
      },
      /** A write: sent once, never repeated. */
      write: (method, path, body) => once(method, path, body, true),
    };
  }

  /** An item from an issue answer; undefined when a field the plugin needs is missing or has the wrong type. */
  const itemOf = (issue) => {
    const f = issue?.fields;
    if (!f || typeof f !== "object" || typeof f.summary !== "string" || !Array.isArray(f.labels)) return undefined;
    if (!f.labels.every((l) => typeof l === "string")) return undefined;
    if (!f.status || typeof f.status !== "object" || typeof f.status.name !== "string") return undefined;
    if (typeof issue.key !== "string" || typeof issue.id !== "string") return undefined;
    if (f.description !== undefined && f.description !== null && typeof f.description !== "string") return undefined;
    const id = Number.parseInt(issue.id, 10);
    if (!Number.isSafeInteger(id) || id < 1 || String(id) !== issue.id) return undefined;
    const statusName = clean(f.status.name, 100);
    const labels = f.labels.map((l) => clean(l, 100)).filter(Boolean);
    // any other assignee value (none, a user without an account id) is ignored, not a bad answer
    const who = typeof f.assignee?.accountId === "string" && ASSIGNEE.test(`assignee:${f.assignee.accountId}`) ? [`assignee:${f.assignee.accountId}`] : [];
    const statuses = [...new Set([...who, ...labels, ...(statusName ? [statusName] : [])])].slice(0, 100);
    const closed = f.status?.statusCategory?.key === "done" || (statusName !== "" && same(statusName, opts.done));
    const key = clean(issue?.key, 60);
    const created = isoDate(f.created);
    const updated = isoDate(f.updated);
    return {
      id,
      title: clean(`${key}: ${clean(f.summary, 900)}`, 1000) || `Issue ${id}`,
      body: typeof f.description === "string" ? f.description.slice(0, MAX_TEXT) : "",
      statuses,
      state: closed ? "closed" : "open",
      ...(created ? { createdAt: created } : {}),
      ...(updated ? { updatedAt: updated } : {}),
    };
  };

  const path = (id) => `/issue/${encodeURIComponent(String(id))}`;

  /**
   * Where a cursor listing went on, keyed by the status clause and the id of the last ticket it answered: the Jira page token of the
   * page that holds that ticket, and the `since` of the query that made the token. The next check with that cursor resumes there
   * (the cursor filter drops what was answered). It survives failures and repeated calls; the map is bounded, oldest out first.
   */
  const resume = new Map();
  const RESUME_MAX = 16;
  const keyOf = (clause, id) => JSON.stringify([clause, id]);
  const remember = (clause, last, token, since) => {
    const key = keyOf(clause, last.id);
    resume.delete(key);
    if (resume.size >= RESUME_MAX) resume.delete(resume.keys().next().value);
    resume.set(key, { at: Date.parse(last.createdAt), token, since });
  };

  /** `after`: { createdAt, ids } — only the items after that place (a later time, or the same time with an id not in `ids`). */
  async function listOpen(status, limit, signal, after) {
    const who = ASSIGNEE.exec(status);
    const clause = who ? `assignee = ${jqlQuote(who[1])}` : configured(status) ? `status = ${jqlQuote(status)}` : `labels = ${jqlQuote(status)}`;
    let since = "";
    let afterAt = 0;
    let taken = new Set();
    let resumeAt;
    let hitKey;
    if (after !== undefined) {
      afterAt = typeof after?.createdAt === "string" && after.createdAt.length <= 40 ? Date.parse(after.createdAt) : Number.NaN;
      const ok = Array.isArray(after?.ids) && after.ids.length <= 1000 && after.ids.every((x) => Number.isSafeInteger(x) && x >= 1);
      if (!Number.isFinite(afterAt) || !ok) throw new Error("the cursor is not valid");
      taken = new Set(after.ids);
      // one day of slack: Jira reads a date in the time zone of the user
      since = ` AND created >= ${jqlQuote(new Date(afterAt - 86_400_000).toISOString().slice(0, 10))}`;
      hitKey = after.ids.map((id) => keyOf(clause, id)).find((k) => resume.get(k)?.at === afterAt);
      const hit = hitKey === undefined ? undefined : resume.get(hitKey);
      if (hit) {
        resumeAt = hit.token;
        since = hit.since; // a page token goes back with the query it came from
      }
    }
    const jql = `(${base}) AND ${clause} AND statusCategory != Done AND status != ${jqlQuote(opts.done)}${since} ORDER BY created ASC`;
    const isAfter = (it) => {
      if (after === undefined) return true;
      const t = it.createdAt === undefined ? Number.NaN : Date.parse(it.createdAt);
      return t > afterAt || (t === afterAt && !taken.has(it.id));
    };
    const api = begin(signal);
    const items = [];
    let next = resumeAt;
    let pages = 0;
    let capped = false;
    let cut = false; // the limit stopped a page before its last ticket
    let lastPage; // the page token of the page that holds the last answered ticket
    do {
      if (signal.aborted) throw abortReason(signal);
      if (after !== undefined && pages === MAX_SCAN_PAGES) {
        capped = true; // this call has read its share: the rest is read at the next check, from the place kept below
        break;
      }
      pages++;
      const asked = next;
      let page;
      try {
        page = await api.read("/search/jql", "POST", { jql, fields: FIELDS, maxResults: after === undefined ? Math.min(PAGE, limit - items.length) : PAGE, ...(next ? { nextPageToken: next } : {}) });
      } catch (e) {
        // Jira refuses a kept token: drop the place, so the next call scans from the start (and keeps the progress of that scan).
        // Other failures keep it.
        if (hitKey !== undefined && e?.status === 400) resume.delete(hitKey);
        throw e;
      }
      const issues = page?.issues;
      if (!Array.isArray(issues)) throw badAnswer();
      for (const issue of issues) {
        const it = itemOf(issue);
        if (!it) throw badAnswer();
        if (it.state !== "open" || !isAfter(it)) continue;
        if (items.length >= limit) {
          cut = true;
          break;
        }
        items.push(it);
        lastPage = asked;
      }
      next = typeof page.nextPageToken === "string" && page.isLast !== true ? page.nextPageToken : undefined;
    } while (next && items.length < limit && !cut);
    // nothing answered before the cap: the pages read so far held only tickets before the cursor, so the next call with this cursor
    // goes on from the next unread page instead of scanning from the start again
    if (capped && items.length === 0) {
      if (after !== undefined && next !== undefined && after.ids.length > 0) remember(clause, { id: after.ids[0], createdAt: after.createdAt }, next, since);
      throw new Error("Jira has too many issues before the cursor to find the next ones");
    }
    // the page of the last ticket answered (also after a cut page or the end of the list): the next check with its cursor reads it again
    if (after !== undefined && items.length > 0 && lastPage !== undefined) remember(clause, items[items.length - 1], lastPage, since);
    return items;
  }

  async function read(id, signal) {
    const api = begin(signal);
    let issue;
    try {
      issue = await api.read(`${path(id)}?fields=${[...FIELDS, "description"].join(",")}`);
    } catch (e) {
      if (e?.status === 404) return null;
      throw e;
    }
    const item = itemOf(issue);
    if (!item || item.id !== id) throw new Error("Jira gave an answer that is not valid");
    const comments = [];
    let me;
    let start = 0;
    let total = 0;
    do {
      if (signal.aborted) throw abortReason(signal);
      const page = await api.read(`${path(id)}/comment?startAt=${start}&maxResults=${PAGE}&orderBy=created`);
      if (!Array.isArray(page?.comments) || !Number.isSafeInteger(page.total) || page.total < 0) throw badAnswer();
      const list = page.comments;
      total = page.total;
      if (list.length > 0 && me === undefined) {
        const who = await api.read("/myself");
        if (typeof who?.accountId !== "string" || who.accountId === "") throw badAnswer();
        me = who.accountId;
      }
      for (const c of list) {
        if (comments.length >= MAX_COMMENTS) break;
        const cid = c?.id;
        const created = isoDate(c?.created);
        if (typeof cid !== "string" || cid === "" || cid.length > 100 || CONTROL.test(cid)) throw badAnswer();
        if (!created || typeof c.body !== "string" || !c.author || typeof c.author !== "object") throw badAnswer();
        comments.push({
          id: cid,
          author: clean(c.author.displayName, 100) || clean(c.author.accountId, 100) || "unknown",
          body: c.body.slice(0, MAX_TEXT),
          createdAt: created,
          mine: typeof c.author.accountId === "string" && c.author.accountId === me,
          ...(typeof c.author.accountId === "string" && ACCOUNT_ID.test(c.author.accountId) ? { authorId: c.author.accountId } : {}),
        });
      }
      start += list.length;
      // a page with nothing on it while the total says more is an answer that does not add up
      if (list.length === 0 && start < total) throw badAnswer();
    } while (start < total && comments.length < MAX_COMMENTS);
    return { item, comments };
  }

  async function postComment(id, body, signal) {
    const r = await begin(signal).write("POST", `${path(id)}/comment`, { body });
    const cid = String(r?.id ?? "");
    if (!cid) throw new Error("Jira gave an answer that is not valid");
    return { id: cid };
  }

  async function editComment(id, commentId, body, signal) {
    if (!/^\d{1,20}$/.test(commentId)) throw new Error("the comment id is not a Jira comment id");
    await begin(signal).write("PUT", `${path(id)}/comment/${commentId}`, { body });
    return true;
  }

  async function addStatus(id, status, signal) {
    if (ASSIGNEE.test(status)) throw new Error("the Foundry does not change the assignee of a Jira issue");
    if (!configured(status)) {
      if (/\s/.test(status)) throw new Error("a Jira label must not contain spaces");
      await begin(signal).write("PUT", path(id), { update: { labels: [{ add: status }] } });
      return true;
    }
    const api = begin(signal);
    const now = await api.read(`${path(id)}?fields=status`);
    if (typeof now?.fields?.status?.name !== "string") throw badAnswer();
    if (same(now.fields.status.name, status)) return true;
    const t = await api.read(`${path(id)}/transitions`);
    if (!Array.isArray(t?.transitions)) throw badAnswer();
    const hit = t.transitions.find((x) => typeof x?.to?.name === "string" && same(x.to.name, status));
    const tid = String(hit?.id ?? "");
    if (!/^\d{1,10}$/.test(tid)) throw new Error("no Jira transition leads to that status");
    await api.write("POST", `${path(id)}/transitions`, { transition: { id: tid } });
    return true;
  }

  async function removeStatus(id, status, signal) {
    if (ASSIGNEE.test(status)) throw new Error("the Foundry does not change the assignee of a Jira issue");
    if (configured(status)) return true; // a workflow status is left by a transition, not removed
    if (/\s/.test(status)) throw new Error("a Jira label must not contain spaces");
    await begin(signal).write("PUT", path(id), { update: { labels: [{ remove: status }] } });
    return true;
  }

  async function isClosed(id, signal) {
    const issue = await begin(signal).read(`${path(id)}?fields=status`);
    const s = issue?.fields?.status;
    if (!s || typeof s !== "object" || typeof s.name !== "string") throw badAnswer();
    return s.statusCategory?.key === "done" || same(s.name, opts.done);
  }

  return { name: "jira", listOpen, read, postComment, editComment, addStatus, removeStatus, isClosed };
}
