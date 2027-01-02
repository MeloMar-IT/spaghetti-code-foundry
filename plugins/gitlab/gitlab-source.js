// The GitLab work source (REST API v4): item id = issue iid in one project, statuses = labels.

import { badAnswer, checkStatusName, clean, isoDate, projectPath } from "./gitlab-client.js";

const MAX_TEXT = 100_000;
const MAX_NOTES = 5000;
/** Raw notes read before the system notes are left out. */
const MAX_RAW_NOTES = 10_000;
const AUTHOR_ID = /^[A-Za-z0-9:_-]{1,128}$/;
const safeId = (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;

/** `opts`: { project }. `client`: from createGitlabClient. Returns the eleven functions of the work source contract (seven, and the four writes), named "gitlab". */
export function createGitlabSource(opts, client) {
  const base = projectPath(opts.project);
  const issuePath = (id) => `${base}/issues/${safeId(id) ? id : 0}`;

  /** An item from an issue answer; undefined when a field the plugin needs is missing or has the wrong type. */
  const itemOf = (issue) => {
    if (!issue || typeof issue !== "object" || !safeId(issue.iid) || typeof issue.title !== "string") return undefined;
    if (!Array.isArray(issue.labels) || !issue.labels.every((l) => typeof l === "string")) return undefined;
    if (issue.description !== undefined && issue.description !== null && typeof issue.description !== "string") return undefined;
    if (issue.state !== "opened" && issue.state !== "closed") return undefined;
    const labels = [...new Set(issue.labels.map((l) => clean(l, 100)).filter(Boolean))].slice(0, 100);
    const created = isoDate(issue.created_at);
    const updated = isoDate(issue.updated_at);
    return {
      id: issue.iid,
      title: clean(issue.title, 1000) || `Issue ${issue.iid}`,
      body: typeof issue.description === "string" ? issue.description.slice(0, MAX_TEXT) : "",
      statuses: labels,
      state: issue.state === "closed" ? "closed" : "open",
      ...(created ? { createdAt: created } : {}),
      ...(updated ? { updatedAt: updated } : {}),
    };
  };

  async function listOpen(status, limit, signal, from) {
    checkStatusName(status);
    // a number is an offset; a cursor is ignored (the contract allows it)
    const offset = typeof from === "number" && Number.isSafeInteger(from) && from > 0 ? from : 0;
    const api = client.begin(signal);
    const { list } = await api.pages(`${base}/issues?state=opened&labels=${encodeURIComponent(status)}&scope=all&order_by=created_at&sort=asc`, limit, offset);
    return list.map((issue) => {
      const it = itemOf(issue);
      if (!it || it.state !== "open") throw badAnswer();
      return it;
    });
  }

  async function read(id, signal) {
    const api = client.begin(signal);
    let issue;
    try {
      issue = await api.read(issuePath(id));
    } catch (e) {
      if (e?.status === 404) return null;
      throw e;
    }
    const item = itemOf(issue);
    if (!item || item.id !== id) throw badAnswer();
    const { list } = await api.pages(`${issuePath(id)}/notes?sort=asc&order_by=created_at`, MAX_RAW_NOTES);
    const notes = [];
    for (const n of list) {
      if (!n || typeof n !== "object") throw badAnswer();
      if (n.system === true) continue;
      const created = isoDate(n.created_at);
      if (!safeId(n.id) || typeof n.body !== "string" || !n.author || typeof n.author !== "object" || !created || !safeId(n.author.id)) throw badAnswer();
      notes.push({ n, created });
      if (notes.length >= MAX_NOTES) break;
    }
    let me;
    if (notes.length > 0) {
      const who = await api.read("/user");
      if (!safeId(who?.id)) throw badAnswer();
      me = who.id;
    }
    const comments = notes.map(({ n, created }) => ({
      id: String(n.id),
      author: clean(n.author.name, 100) || clean(n.author.username, 100) || "unknown",
      body: n.body.slice(0, MAX_TEXT),
      createdAt: created,
      mine: n.author.id === me,
      ...(AUTHOR_ID.test(String(n.author.id)) ? { authorId: String(n.author.id) } : {}),
    }));
    return { item, comments };
  }

  async function postComment(id, body, signal) {
    const r = await client.begin(signal).write("POST", `${issuePath(id)}/notes`, { body });
    if (!safeId(r?.id)) throw badAnswer();
    return { id: String(r.id) };
  }

  async function editComment(id, commentId, body, signal) {
    if (!/^\d{1,20}$/.test(commentId)) throw new Error("the comment id is not a GitLab note id");
    await client.begin(signal).write("PUT", `${issuePath(id)}/notes/${commentId}`, { body });
    return true;
  }

  async function addStatus(id, status, signal) {
    checkStatusName(status);
    await client.begin(signal).write("PUT", issuePath(id), { add_labels: status });
    return true;
  }

  async function removeStatus(id, status, signal) {
    checkStatusName(status);
    await client.begin(signal).write("PUT", issuePath(id), { remove_labels: status });
    return true;
  }

  async function isClosed(id, signal) {
    const issue = await client.begin(signal).read(issuePath(id));
    if (issue?.state === "closed") return true;
    if (issue?.state === "opened") return false;
    throw badAnswer();
  }

  // the four writes (plugin API 0.18): each is sent once and never repeated
  async function create(item, signal) {
    for (const st of item.statuses) checkStatusName(st);
    const body = { title: item.title, description: item.body, ...(item.statuses.length > 0 ? { labels: item.statuses.join(",") } : {}) };
    const r = await client.begin(signal).write("POST", `${base}/issues`, body);
    const it = itemOf(r);
    if (!it || it.state !== "open") throw badAnswer();
    return it;
  }

  async function edit(id, change, signal) {
    const body = { description: change.body, ...(typeof change.title === "string" ? { title: change.title } : {}) };
    await client.begin(signal).write("PUT", issuePath(id), body);
    return true;
  }

  /** Sends the state change and checks that the issue in the answer has the new state. */
  async function setState(id, event, state, signal) {
    const r = await client.begin(signal).write("PUT", issuePath(id), { state_event: event });
    if (itemOf(r)?.state !== state) throw badAnswer();
    return true;
  }

  // GitLab keeps no close reason for an issue: both reasons just close it
  async function close(id, reason, signal) {
    if (reason !== "completed" && reason !== "not_planned") throw new Error("the close reason is not completed or not_planned");
    return setState(id, "close", "closed", signal);
  }

  async function reopen(id, signal) {
    return setState(id, "reopen", "open", signal);
  }

  return { name: "gitlab", listOpen, read, postComment, editComment, addStatus, removeStatus, isClosed, create, edit, close, reopen };
}
