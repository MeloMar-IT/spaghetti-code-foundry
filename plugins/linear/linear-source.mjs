// The Linear work source (GraphQL API) for one team. Plain ESM, no dependencies, Node's global fetch.
// Rules: the API key is read for each operation and kept nowhere; every query is a constant and every value goes in `variables`;
// writes are never repeated by this code; a listing that cannot be finished fails instead of answering a part as the whole.
import { abortReason, BAD_ANSWER, createLinearClient, hideToken, unknownOutcome } from "./linear-client.mjs";

const MAX_TEXT = 100_000;
const PAGE = 100;
export const MAX_COMMENTS = 5000;
/** The most issue pages one listOpen call reads. */
export const MAX_SCAN_PAGES = 10;
/** The most pages one label lookup reads. */
export const MAX_LOOKUP_PAGES = 10;
/** A Linear user id as the work source contract accepts it (WORK_AUTHOR_ID_RE in src/work-sources/contract.ts). */
export const USER_ID = /^[A-Za-z0-9:_-]{1,128}$/;
export const COMMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A status name `assignee:<user id>`: the issues assigned to that user (listed, never added or removed). */
const ASSIGNEE = /^assignee:([A-Za-z0-9:_-]{1,90})$/;
// eslint-disable-next-line no-control-regex
const CONTROL_G = /[\u0000-\u001f\u007f-\u009f]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const ISSUE_FIELDS = "id number title description createdAt updatedAt state { id name type } assignee { id } labels(first: 100) { nodes { name } }";
const PAGE_INFO = "pageInfo { hasNextPage endCursor }";
const BY_NUMBER = "filter: { team: { key: { eq: $team } }, number: { eq: $number } }";

const Q_TEAM = "query LinearTeam($key: String!) { teams(first: 1, filter: { key: { eq: $key } }) { nodes { id key states(first: 100) { nodes { id name type } pageInfo { hasNextPage } } } } }";
const Q_ISSUES = `query LinearIssues($filter: IssueFilter!, $first: Int!, $after: String) { issues(filter: $filter, first: $first, after: $after, sort: [{ createdAt: { order: Ascending } }]) { nodes { ${ISSUE_FIELDS} } ${PAGE_INFO} } }`;
// includeArchived: an archived issue is still an issue of the team (a closed one stays closed); the lists leave archived ones out.
const Q_LOOKUP = `query LinearIssueLookup($team: String!, $number: Float!) { issues(first: 1, includeArchived: true, ${BY_NUMBER}) { nodes { ${ISSUE_FIELDS} } } }`;
const Q_TARGET = `query LinearIssueTarget($team: String!, $number: Float!, $name: String!) { issues(first: 1, includeArchived: true, ${BY_NUMBER}) { nodes { id number state { id } labels(first: 10, filter: { name: { eqIgnoreCase: $name } }) { nodes { id name } } } } }`;
const Q_COMMENTS = `query LinearComments($id: String!, $first: Int!, $after: String) { viewer { id } issue(id: $id) { comments(first: $first, after: $after) { nodes { id body createdAt user { id name } botActor { name } } ${PAGE_INFO} } } }`;
const Q_LABELS = `query LinearLabels($name: String!, $first: Int!, $after: String) { issueLabels(first: $first, after: $after, filter: { name: { eqIgnoreCase: $name } }) { nodes { id name team { id } } ${PAGE_INFO} } }`;
const Q_COMMENT = "query LinearComment($id: String!) { comment(id: $id) { id issue { number team { key } } } }";
const M_COMMENT_CREATE = "mutation LinearCommentCreate($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id } } }";
const M_COMMENT_UPDATE = "mutation LinearCommentUpdate($id: String!, $input: CommentUpdateInput!) { commentUpdate(id: $id, input: $input) { success } }";
const M_ISSUE_UPDATE = "mutation LinearIssueUpdate($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }";
const M_LABEL_CREATE = "mutation LinearLabelCreate($input: IssueLabelCreateInput!) { issueLabelCreate(input: $input) { success issueLabel { id } } }";
const M_ADD_LABEL = "mutation LinearIssueAddLabel($id: String!, $labelId: String!) { issueAddLabel(id: $id, labelId: $labelId) { success } }";
const M_REMOVE_LABEL = "mutation LinearIssueRemoveLabel($id: String!, $labelId: String!) { issueRemoveLabel(id: $id, labelId: $labelId) { success } }";

const isRec = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const badAnswer = () => new Error(BAD_ANSWER);
const clean = (v, max) => (typeof v === "string" ? v.replace(CONTROL_G, " ").trim().slice(0, max) : "");
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const isoDate = (s) => {
  if (typeof s !== "string" || s.length > 40) return undefined;
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
};
/** The nodes of a connection and whether a page follows; throws when the answer has another shape. */
function connection(c) {
  if (!isRec(c) || !Array.isArray(c.nodes)) throw badAnswer();
  const info = c.pageInfo;
  if (info === undefined) return { nodes: c.nodes, more: false, end: undefined };
  if (!isRec(info) || typeof info.hasNextPage !== "boolean") throw badAnswer();
  if (info.hasNextPage && (typeof info.endCursor !== "string" || info.endCursor === "")) throw badAnswer();
  return { nodes: c.nodes, more: info.hasNextPage, end: info.endCursor };
}

/**
 * `opts`: { url, team, inProgress?, done? }. `deps`: { token: () => string | undefined, fetch?, log? }.
 * Returns the seven functions of the work source contract, named "linear".
 */
export function createLinearSource(opts, deps) {
  const warned = new Set();

  /** One operation: reads the key once and gives the client and the function that hides the key. Nothing is kept. */
  function begin(signal) {
    const token = deps.token();
    if (typeof token !== "string" || token === "") throw new Error("no Linear API key is stored");
    const client = createLinearClient({ url: opts.url, token, signal, fetch: deps.fetch, log: deps.log });
    return { client, signal, hide: (s) => hideToken(s, token) };
  }

  /** The team with its workflow states. */
  async function teamOf(ctx) {
    const data = await ctx.client.read("LinearTeam", Q_TEAM, { key: opts.team });
    const nodes = data.teams?.nodes;
    if (!Array.isArray(nodes)) throw badAnswer();
    const t = nodes[0];
    if (t === undefined) throw new Error("Linear has no team with that key");
    if (!isRec(t) || typeof t.id !== "string" || !isRec(t.states) || !Array.isArray(t.states.nodes)) throw badAnswer();
    if (t.states.pageInfo?.hasNextPage === true) throw new Error("the Linear team has too many workflow states");
    const states = t.states.nodes.map((s) => {
      if (!isRec(s) || typeof s.id !== "string" || typeof s.name !== "string" || typeof s.type !== "string") throw badAnswer();
      return { id: s.id, name: s.name, type: s.type };
    });
    for (const [key, name] of [["status_in_progress", opts.inProgress], ["status_done", opts.done]]) {
      if (name !== undefined && !states.some((s) => same(s.name, name)) && !warned.has(key)) {
        warned.add(key);
        deps.log?.(`linear plugin: ${key} names no workflow state of the team`);
      }
    }
    return { id: t.id, states };
  }

  const closedState = (s) => s.type === "completed" || s.type === "canceled" || (opts.done !== undefined && same(s.name, opts.done));

  /** An issue from an answer node: { item, uuid, createdMs }; undefined when a field the plugin needs is missing or wrong. */
  function issueOf(n, hide) {
    if (!isRec(n) || typeof n.id !== "string" || typeof n.title !== "string" || !Number.isSafeInteger(n.number) || n.number < 1) return undefined;
    const st = n.state;
    if (!isRec(st) || typeof st.name !== "string" || typeof st.type !== "string") return undefined;
    const labels = n.labels?.nodes;
    if (!Array.isArray(labels) || !labels.every((l) => isRec(l) && typeof l.name === "string")) return undefined;
    if (n.description !== undefined && n.description !== null && typeof n.description !== "string") return undefined;
    const created = isoDate(n.createdAt);
    if (!created) return undefined;
    const updated = isoDate(n.updatedAt);
    const stateName = clean(hide(st.name), 100);
    const who = isRec(n.assignee) && typeof n.assignee.id === "string" && ASSIGNEE.test(`assignee:${n.assignee.id}`) ? [`assignee:${hide(n.assignee.id)}`] : [];
    // the assignee and the state always fit: a long label list is cut to the room they leave
    const names = [...new Set(labels.map((l) => clean(hide(l.name), 100)).filter(Boolean))];
    const room = 100 - who.length - (stateName ? 1 : 0);
    const statuses = [...new Set([...who, ...names.slice(0, room), ...(stateName ? [stateName] : [])])];
    const title = clean(hide(`${opts.team}-${n.number}: ${clean(n.title, 900)}`), 1000);
    return {
      uuid: n.id,
      createdMs: Date.parse(created),
      item: {
        id: n.number,
        title: title || `Issue ${n.number}`,
        body: typeof n.description === "string" ? hide(n.description).slice(0, MAX_TEXT) : "",
        statuses,
        state: closedState(st) ? "closed" : "open",
        createdAt: created,
        ...(updated ? { updatedAt: updated } : {}),
      },
    };
  }

  function commentOf(c, me, hide) {
    if (!isRec(c) || typeof c.id !== "string" || c.id === "" || c.id.length > 100 || CONTROL.test(c.id) || typeof c.body !== "string") throw badAnswer();
    const created = isoDate(c.createdAt);
    if (!created) throw badAnswer();
    const user = isRec(c.user) ? c.user : undefined;
    const userId = typeof user?.id === "string" ? user.id : undefined;
    const bot = isRec(c.botActor) && typeof c.botActor.name === "string" ? c.botActor.name : "";
    return {
      id: hide(c.id),
      author: clean(hide(typeof user?.name === "string" ? user.name : ""), 100) || clean(hide(bot), 100) || clean(hide(userId ?? ""), 100) || "unknown",
      body: hide(c.body).slice(0, MAX_TEXT),
      createdAt: created,
      mine: userId !== undefined && userId === me,
      ...(userId !== undefined && USER_ID.test(userId) ? { authorId: hide(userId) } : {}),
    };
  }

  /** The issue with that number in the team; null when there is none. */
  async function lookup(ctx, id) {
    const data = await ctx.client.read("LinearIssueLookup", Q_LOOKUP, { team: opts.team, number: id });
    const nodes = data.issues?.nodes;
    if (!Array.isArray(nodes) || nodes.length > 1) throw badAnswer();
    if (nodes.length === 0) return null;
    const found = issueOf(nodes[0], ctx.hide);
    if (!found || found.item.id !== id) throw badAnswer();
    return found;
  }
  async function needIssue(ctx, id) {
    const found = await lookup(ctx, id);
    if (!found) throw new Error("Linear has no issue with that number in the team");
    return found;
  }

  /** The issue id, its state id and the labels of that name it has (a lookup by name, so a long label list is never cut). */
  async function target(ctx, id, name) {
    const data = await ctx.client.read("LinearIssueTarget", Q_TARGET, { team: opts.team, number: id, name });
    const nodes = data.issues?.nodes;
    if (!Array.isArray(nodes) || nodes.length > 1) throw badAnswer();
    const n = nodes[0];
    if (n === undefined) throw new Error("Linear has no issue with that number in the team");
    if (!isRec(n) || typeof n.id !== "string" || n.number !== id || !isRec(n.state) || typeof n.state.id !== "string") throw badAnswer();
    const labels = n.labels?.nodes;
    if (!Array.isArray(labels) || !labels.every((l) => isRec(l) && typeof l.id === "string" && typeof l.name === "string" && same(l.name, name))) throw badAnswer();
    return { uuid: n.id, stateId: n.state.id, labelIds: labels.map((l) => l.id) };
  }

  /** The answer of a mutation: its object when it says success; "did not make the change" when it says no; unknown when it has no shape. */
  function done(ctx, operation, data, key) {
    const r = data[key];
    if (!isRec(r) || typeof r.success !== "boolean") throw unknownOutcome(deps.log, operation, "answer is not valid");
    if (!r.success) throw new Error("Linear did not make the change");
    return r;
  }

  /** The id of a label of that name on the team or on the whole workspace; undefined when there is none. */
  async function findLabel(ctx, team, name) {
    let after = null;
    for (let pages = 0; pages < MAX_LOOKUP_PAGES; pages++) {
      if (ctx.signal.aborted) throw abortReason(ctx.signal);
      const data = await ctx.client.read("LinearLabels", Q_LABELS, { name, first: PAGE, after });
      const c = connection(data.issueLabels);
      for (const l of c.nodes) {
        if (!isRec(l) || typeof l.id !== "string" || typeof l.name !== "string") throw badAnswer();
        if (!same(l.name, name)) continue;
        const own = l.team === null || l.team === undefined || (isRec(l.team) && l.team.id === team.id);
        if (own) return l.id;
      }
      if (!c.more) return undefined;
      after = c.end;
    }
    throw new Error("Linear has too many labels of that name to look through");
  }

  const refuseAssignee = (status) => {
    if (ASSIGNEE.test(status)) throw new Error("the Foundry does not change the assignee of a Linear issue");
  };
  const refuseLabel = (status) => {
    if (status.length > 100 || CONTROL.test(status)) throw new Error("a Linear label must be at most 100 characters with no control character");
  };

  /** `from`: a cursor { createdAt, ids }; a number (an offset) is ignored, as the contract allows. */
  async function listOpen(status, limit, signal, from) {
    let afterAt;
    let taken = new Set();
    if (isRec(from)) {
      afterAt = typeof from.createdAt === "string" && from.createdAt.length <= 40 ? Date.parse(from.createdAt) : Number.NaN;
      const ok = Array.isArray(from.ids) && from.ids.length <= 1000 && from.ids.every((x) => Number.isSafeInteger(x) && x >= 1);
      if (!Number.isFinite(afterAt) || !ok) throw new Error("the cursor is not valid");
      taken = new Set(from.ids);
    }
    const ctx = begin(signal);
    const team = await teamOf(ctx);
    const who = ASSIGNEE.exec(status);
    const asState = who ? undefined : team.states.find((s) => same(s.name, status));
    const doneState = opts.done === undefined ? undefined : team.states.find((s) => same(s.name, opts.done));
    if (asState && doneState && asState.id === doneState.id) return [];
    const state = { type: { nin: ["completed", "canceled"] } };
    if (asState) state.id = { eq: asState.id };
    else if (doneState) state.id = { neq: doneState.id };
    const filter = {
      team: { key: { eq: opts.team } },
      state,
      ...(who ? { assignee: { id: { eq: who[1] } } } : {}),
      ...(!who && !asState ? { labels: { some: { name: { eqIgnoreCase: status } } } } : {}),
      ...(afterAt === undefined ? {} : { createdAt: { gte: new Date(afterAt).toISOString() } }),
    };
    const isAfter = (it) => afterAt === undefined || it.createdMs > afterAt || (it.createdMs === afterAt && !taken.has(it.item.id));
    const items = [];
    let cursor = null;
    let more = true;
    let last = Number.NEGATIVE_INFINITY;
    for (let pages = 0; more && pages < MAX_SCAN_PAGES; pages++) {
      if (signal.aborted) throw abortReason(signal);
      const data = await ctx.client.read("LinearIssues", Q_ISSUES, { filter, first: PAGE, after: cursor });
      const c = connection(data.issues);
      for (const n of c.nodes) {
        const it = issueOf(n, ctx.hide);
        if (!it) throw badAnswer();
        if (it.createdMs < last) throw new Error("Linear gave the issues in the wrong order");
        last = it.createdMs;
        if (it.item.state === "open" && isAfter(it) && items.length < limit) items.push(it.item);
      }
      if (items.length >= limit) return items;
      more = c.more;
      cursor = c.end ?? null;
    }
    if (!more) return items;
    // the scan cap is reached before the end of the matches: a part is never answered as the whole
    if (afterAt !== undefined) {
      if (items.length > 0) return items; // the next check goes on from the cursor after these
      throw new Error("Linear has too many issues before the cursor to find the next ones");
    }
    throw new Error("Linear has too many open issues to list in one scan");
  }

  async function read(id, signal) {
    const ctx = begin(signal);
    const found = await lookup(ctx, id);
    if (!found) return null;
    const comments = [];
    let me;
    let after = null;
    let more = true;
    while (more) {
      if (signal.aborted) throw abortReason(signal);
      const data = await ctx.client.read("LinearComments", Q_COMMENTS, { id: found.uuid, first: PAGE, after });
      if (!isRec(data.viewer) || typeof data.viewer.id !== "string" || data.viewer.id === "" || !isRec(data.issue)) throw badAnswer();
      me = data.viewer.id;
      const c = connection(data.issue.comments);
      for (const n of c.nodes) comments.push(commentOf(n, me, ctx.hide));
      if (comments.length > MAX_COMMENTS) throw new Error("the Linear issue has too many comments to read");
      more = c.more;
      after = c.end ?? null;
    }
    comments.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { item: found.item, comments };
  }

  async function postComment(id, body, signal) {
    const ctx = begin(signal);
    const found = await needIssue(ctx, id);
    const data = await ctx.client.write("LinearCommentCreate", M_COMMENT_CREATE, { input: { issueId: found.uuid, body } });
    const r = done(ctx, "LinearCommentCreate", data, "commentCreate");
    const cid = r.comment?.id;
    if (typeof cid !== "string" || cid === "" || cid.length > 100 || CONTROL.test(cid)) throw unknownOutcome(deps.log, "LinearCommentCreate", "answer is not valid");
    return { id: ctx.hide(cid) };
  }

  async function editComment(id, commentId, body, signal) {
    if (!COMMENT_ID.test(commentId)) throw new Error("the comment id is not a Linear comment id");
    const ctx = begin(signal);
    // commentUpdate works on any comment of the workspace: first check that this one is on the issue of this team
    const data = await ctx.client.read("LinearComment", Q_COMMENT, { id: commentId });
    const c = data.comment;
    if (c === null || c === undefined) throw new Error("Linear has no comment with that id");
    if (!isRec(c) || !isRec(c.issue) || !isRec(c.issue.team)) throw badAnswer();
    if (c.issue.number !== id || c.issue.team.key !== opts.team) throw new Error("that comment is not on that issue");
    done(ctx, "LinearCommentUpdate", await ctx.client.write("LinearCommentUpdate", M_COMMENT_UPDATE, { id: commentId, input: { body } }), "commentUpdate");
    return true;
  }

  async function addStatus(id, status, signal) {
    refuseAssignee(status);
    const ctx = begin(signal);
    const team = await teamOf(ctx);
    const state = team.states.find((s) => same(s.name, status));
    if (!state) refuseLabel(status);
    const t = await target(ctx, id, status);
    if (state) {
      if (t.stateId === state.id) return true;
      done(ctx, "LinearIssueUpdate", await ctx.client.write("LinearIssueUpdate", M_ISSUE_UPDATE, { id: t.uuid, input: { stateId: state.id } }), "issueUpdate");
      return true;
    }
    if (t.labelIds.length > 0) return true;
    let labelId = await findLabel(ctx, team, status);
    if (labelId === undefined) {
      const made = done(ctx, "LinearLabelCreate", await ctx.client.write("LinearLabelCreate", M_LABEL_CREATE, { input: { name: status, teamId: team.id } }), "issueLabelCreate");
      labelId = made.issueLabel?.id;
      if (typeof labelId !== "string" || labelId === "") throw unknownOutcome(deps.log, "LinearLabelCreate", "answer is not valid");
    }
    done(ctx, "LinearIssueAddLabel", await ctx.client.write("LinearIssueAddLabel", M_ADD_LABEL, { id: t.uuid, labelId }), "issueAddLabel");
    return true;
  }

  async function removeStatus(id, status, signal) {
    refuseAssignee(status);
    const ctx = begin(signal);
    const team = await teamOf(ctx);
    if (team.states.some((s) => same(s.name, status))) return true; // a workflow state is left by moving the issue, not removed
    refuseLabel(status);
    const t = await target(ctx, id, status);
    for (const labelId of t.labelIds) {
      done(ctx, "LinearIssueRemoveLabel", await ctx.client.write("LinearIssueRemoveLabel", M_REMOVE_LABEL, { id: t.uuid, labelId }), "issueRemoveLabel");
    }
    return true;
  }

  async function isClosed(id, signal) {
    const found = await needIssue(begin(signal), id);
    return found.item.state === "closed";
  }

  return { name: "linear", listOpen, read, postComment, editComment, addStatus, removeStatus, isClosed };
}
