// A fake Linear GraphQL endpoint as a `fetch` function: no network, no port. It routes on the operation name, evaluates only the
// filter keys the Linear plugin sends (an unknown key is a GraphQL error), and pages lists with `pageInfo`.
// It cannot tell whether Linear's real schema has these names: a person compares the plugin's queries with it.

export interface FakeLinearComment {
  id?: string;
  body: string;
  createdAt: string;
  /** The Linear user id of the author; none for a bot. */
  user?: string;
  userName?: string;
  botName?: string;
}
export interface FakeLinearIssue {
  number: number;
  title: string;
  description?: string;
  /** The name of the workflow state. */
  state: string;
  /** An archived issue: a lookup answers it only when the query says includeArchived: true (as Linear does). */
  archived?: boolean;
  labels: string[];
  assignee?: string;
  createdAt?: string;
  comments?: FakeLinearComment[];
}
export interface FakeLinearState {
  name: string;
  type: "triage" | "backlog" | "unstarted" | "started" | "completed" | "canceled";
}
export interface FakeLinearLabel {
  name: string;
  /** "team" (the default) or "workspace". */
  scope?: "team" | "workspace" | "other-team";
}
export interface FakeLinearOptions {
  /** What the fake accepts in the authorization header. */
  token: string;
  team: string;
  viewerId?: string;
  states?: FakeLinearState[];
  issues: FakeLinearIssue[];
  /** Labels that exist besides the ones the issues use. */
  labels?: FakeLinearLabel[];
  /** The most nodes a list answers in one page, whatever `first` asks. */
  pageLimit?: number;
  /** Never answers until the signal aborts. */
  stall?: boolean;
  /** Answers 200 with a body that never ends until the signal aborts. */
  stallBody?: boolean;
  /** A write is applied, then the connection drops (with an error that holds the key). */
  loseWriteResponse?: boolean;
  /** A write is applied, then the answer holds data and errors. */
  partialErrorOnWrite?: boolean;
  /** Answers this text instead of JSON. */
  rawAnswer?: string;
  /** Answers that many bytes of filler instead of JSON. */
  hugeAnswer?: boolean;
}
export interface FakeLinearRequest {
  operation: string;
  query: string;
  variables: Record<string, unknown>;
  headers: Record<string, string>;
  redirect: string | undefined;
  url: string;
}

type Json = Record<string, unknown>;
const isRec = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const MUTATIONS = ["LinearCommentCreate", "LinearCommentUpdate", "LinearIssueUpdate", "LinearLabelCreate", "LinearIssueAddLabel", "LinearIssueRemoveLabel"];
const DEFAULT_STATES: FakeLinearState[] = [
  { name: "Todo", type: "unstarted" },
  { name: "In Progress", type: "started" },
  { name: "Done", type: "completed" },
  { name: "Canceled", type: "canceled" },
];

class GraphQlError extends Error {}
const pad = (n: number, len: number) => String(n).padStart(len, "0");
/** A deterministic UUID: the kind (1 issue, 2 comment, 3 label, 4 state, 5 team, 6 user) and a number. */
export const fakeUuid = (kind: number, n: number) => `0000000${kind}-0000-4000-8000-${pad(n, 12)}`;
export const issueTime = (n: number) => new Date(Date.UTC(2026, 0, 1, 10, 0, 0) + n * 60_000).toISOString();

interface Label {
  id: string;
  name: string;
  team: string | null;
}

export function fakeLinear(o: FakeLinearOptions) {
  const requests: FakeLinearRequest[] = [];
  const failures: number[] = [];
  let refusals = 0;
  let clock = 0;
  const viewerId = o.viewerId ?? fakeUuid(6, 1);
  const states = (o.states ?? DEFAULT_STATES).map((s, i) => ({ ...s, id: fakeUuid(4, i + 1) }));
  const teamId = fakeUuid(5, 1);
  const issues = o.issues;
  const labels: Label[] = [];
  const addLabel = (name: string, team: string | null) => {
    const hit = labels.find((l) => l.name === name && l.team === team);
    if (hit) return hit;
    const l = { id: fakeUuid(3, labels.length + 1), name, team };
    labels.push(l);
    return l;
  };
  for (const i of issues) for (const name of i.labels) addLabel(name, teamId);
  // listed labels are not merged: a test can have many labels of one name
  for (const l of o.labels ?? []) labels.push({ id: fakeUuid(3, labels.length + 1), name: l.name, team: l.scope === "workspace" ? null : l.scope === "other-team" ? fakeUuid(5, 2) : teamId });
  let commentSeq = 0;
  for (const i of issues) for (const c of i.comments ?? []) c.id ??= fakeUuid(2, ++commentSeq);

  const issueId = (i: FakeLinearIssue) => fakeUuid(1, i.number);
  const createdMs = (i: FakeLinearIssue) => Date.parse(i.createdAt ?? issueTime(i.number));
  const stateOf = (i: FakeLinearIssue) => {
    const s = states.find((x) => x.name === i.state);
    if (!s) throw new Error(`the fake has no state ${i.state}`);
    return s;
  };

  const issueNode = (i: FakeLinearIssue, labelName?: string) => {
    const s = stateOf(i);
    const mine = labels.filter((l) => i.labels.includes(l.name) && (l.team === teamId || l.team === null));
    const shown = labelName === undefined ? mine : mine.filter((l) => l.name.toLowerCase() === labelName.toLowerCase());
    return {
      id: issueId(i),
      number: i.number,
      title: i.title,
      description: i.description ?? null,
      createdAt: i.createdAt ?? issueTime(i.number),
      updatedAt: issueTime(i.number + 1),
      state: { id: s.id, name: s.name, type: s.type },
      assignee: i.assignee ? { id: i.assignee } : null,
      labels: { nodes: shown.map((l) => ({ id: l.id, name: l.name })) },
    };
  };

  const rec = (v: unknown, what: string): Json => {
    if (!isRec(v)) throw new GraphQlError(`${what} must be an object`);
    return v;
  };
  const only = (v: Json, allowed: string[], what: string) => {
    for (const k of Object.keys(v)) if (!allowed.includes(k)) throw new GraphQlError(`unknown filter key ${what}.${k}`);
  };
  /** Does the issue match the filter the plugin sends? */
  const matches = (i: FakeLinearIssue, filter: Json): boolean => {
    only(filter, ["team", "number", "state", "assignee", "labels", "createdAt"], "filter");
    for (const [key, raw] of Object.entries(filter)) {
      const c = rec(raw, key);
      if (key === "team") {
        if (rec(c.key, "team.key").eq !== o.team) return false;
      } else if (key === "number") {
        only(c, ["eq"], "number");
        if (c.eq !== i.number) return false;
      } else if (key === "state") {
        only(c, ["type", "id"], "state");
        const s = stateOf(i);
        if (c.type !== undefined) {
          const t = rec(c.type, "state.type");
          only(t, ["nin"], "state.type");
          if (!Array.isArray(t.nin) || t.nin.includes(s.type)) return false;
        }
        if (c.id !== undefined) {
          const t = rec(c.id, "state.id");
          only(t, ["eq", "neq"], "state.id");
          if (t.eq !== undefined && t.eq !== s.id) return false;
          if (t.neq !== undefined && t.neq === s.id) return false;
        }
      } else if (key === "assignee") {
        const a = rec(c.id, "assignee.id");
        only(a, ["eq"], "assignee.id");
        if (a.eq !== i.assignee) return false;
      } else if (key === "labels") {
        only(c, ["some"], "labels");
        const n = rec(rec(rec(c.some, "labels.some").name, "labels.some.name"), "name");
        only(n, ["eqIgnoreCase"], "labels.some.name");
        const want = String(n.eqIgnoreCase).toLowerCase();
        if (!i.labels.some((l) => l.toLowerCase() === want)) return false;
      } else if (key === "createdAt") {
        only(c, ["gte"], "createdAt");
        if (createdMs(i) < Date.parse(String(c.gte))) return false;
      }
    }
    return true;
  };

  /** One page of a list: `first` and `after` (an index), cut to the page limit. */
  const page = <T>(list: T[], v: Json) => {
    const first = typeof v.first === "number" ? Math.min(v.first, o.pageLimit ?? Number.POSITIVE_INFINITY) : 50;
    const start = typeof v.after === "string" ? Number.parseInt(v.after, 10) : 0;
    const end = Math.min(list.length, start + first);
    return { nodes: list.slice(start, end), pageInfo: { hasNextPage: end < list.length, endCursor: end < list.length ? String(end) : null } };
  };

  const find = (id: unknown) => issues.find((i) => issueId(i) === id);
  const allComments = () => issues.flatMap((i) => (i.comments ?? []).map((c) => ({ issue: i, comment: c })));
  const need = (v: Json, name: string, type: "string" | "object" | "number") => {
    if (typeof v[name] !== type) throw new GraphQlError(`variable ${name} is missing`);
  };

  const query = (op: string, v: Json, text: string): Json => {
    if (op === "LinearTeam") {
      need(v, "key", "string");
      if (v.key !== o.team) return { teams: { nodes: [] } };
      return { teams: { nodes: [{ id: teamId, key: o.team, states: { nodes: states.map((s) => ({ id: s.id, name: s.name, type: s.type })), pageInfo: { hasNextPage: false } } }] } };
    }
    if (op === "LinearIssues") {
      const sorted = issues.filter((i) => matches(i, rec(v.filter, "filter"))).sort((a, b) => createdMs(a) - createdMs(b));
      const p = page(sorted, v);
      return { issues: { nodes: p.nodes.map((i) => issueNode(i)), pageInfo: p.pageInfo } };
    }
    if (op === "LinearIssueLookup" || op === "LinearIssueTarget") {
      need(v, "team", "string");
      need(v, "number", "number");
      const hit = issues.filter((i) => v.team === o.team && i.number === v.number && (!i.archived || /includeArchived:\s*true/.test(text)));
      return { issues: { nodes: hit.map((i) => issueNode(i, op === "LinearIssueTarget" ? String(v.name) : undefined)) } };
    }
    if (op === "LinearComments") {
      const issue = find(v.id);
      if (!issue) throw new GraphQlError("issue not found");
      // newest first, as a list a plugin must not rely on
      const list = [...(issue.comments ?? [])].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
      const p = page(list, v);
      const nodes = p.nodes.map((c) => ({
        id: c.id,
        body: c.body,
        createdAt: c.createdAt,
        user: c.user ? { id: c.user, name: c.userName ?? `User ${c.user.slice(-2)}` } : null,
        botActor: c.botName ? { name: c.botName } : null,
      }));
      return { viewer: { id: viewerId }, issue: { comments: { nodes, pageInfo: p.pageInfo } } };
    }
    if (op === "LinearLabels") {
      need(v, "name", "string");
      const want = String(v.name).toLowerCase();
      const p = page(labels.filter((l) => l.name.toLowerCase() === want), v);
      return { issueLabels: { nodes: p.nodes.map((l) => ({ id: l.id, name: l.name, team: l.team === null ? null : { id: l.team } })), pageInfo: p.pageInfo } };
    }
    if (op === "LinearComment") {
      const hit = allComments().find((x) => x.comment.id === v.id);
      return { comment: hit ? { id: hit.comment.id, issue: { number: hit.issue.number, team: { key: o.team } } } : null };
    }
    throw new GraphQlError(`unknown operation ${op}`);
  };

  const mutate = (op: string, v: Json): Json => {
    if (op === "LinearCommentCreate") {
      const input = rec(v.input, "input");
      const issue = find(input.issueId);
      if (!issue || typeof input.body !== "string") throw new GraphQlError("bad comment input");
      const c: FakeLinearComment = { id: fakeUuid(2, 1000 + ++commentSeq), body: input.body, createdAt: new Date(Date.UTC(2026, 5, 1) + ++clock * 1000).toISOString(), user: viewerId };
      (issue.comments ??= []).push(c);
      return { commentCreate: { success: true, comment: { id: c.id } } };
    }
    if (op === "LinearCommentUpdate") {
      const hit = allComments().find((x) => x.comment.id === v.id);
      const input = rec(v.input, "input");
      if (!hit || typeof input.body !== "string") throw new GraphQlError("bad comment update");
      hit.comment.body = input.body;
      return { commentUpdate: { success: true } };
    }
    if (op === "LinearIssueUpdate") {
      const issue = find(v.id);
      const input = rec(v.input, "input");
      const s = states.find((x) => x.id === input.stateId);
      if (!issue || !s) throw new GraphQlError("bad issue update");
      issue.state = s.name;
      return { issueUpdate: { success: true } };
    }
    if (op === "LinearLabelCreate") {
      const input = rec(v.input, "input");
      if (typeof input.name !== "string" || input.teamId !== teamId) throw new GraphQlError("bad label input");
      const l = addLabel(input.name, teamId);
      return { issueLabelCreate: { success: true, issueLabel: { id: l.id } } };
    }
    const issue = find(v.id);
    const label = labels.find((l) => l.id === v.labelId);
    if (!issue || !label) throw new GraphQlError("bad label change");
    if (op === "LinearIssueAddLabel") {
      if (!issue.labels.includes(label.name)) issue.labels.push(label.name);
      return { issueAddLabel: { success: true } };
    }
    if (op === "LinearIssueRemoveLabel") {
      issue.labels = issue.labels.filter((n) => n !== label.name);
      return { issueRemoveLabel: { success: true } };
    }
    throw new GraphQlError(`unknown operation ${op}`);
  };

  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
  const stalled = (signal: AbortSignal | undefined) =>
    new Promise<never>((_, reject) => {
      const stop = () => reject(signal?.reason ?? new DOMException("aborted", "AbortError"));
      if (signal?.aborted) stop();
      signal?.addEventListener("abort", stop, { once: true });
    });

  const fetchFake = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const signal = init.signal ?? undefined;
    const headers = Object.fromEntries(Object.entries(init.headers instanceof Headers ? Object.fromEntries(init.headers) : init.headers ?? {}).map(([k, val]) => [k.toLowerCase(), String(val)]));
    let body: Json = {};
    try {
      body = rec(JSON.parse(typeof init.body === "string" ? init.body : ""), "body");
    } catch {
      return json({ errors: [{ message: "bad request body" }] }, 400);
    }
    const operation = typeof body.operationName === "string" ? body.operationName : "";
    const variables = isRec(body.variables) ? body.variables : {};
    requests.push({ operation, query: typeof body.query === "string" ? body.query : "", variables, headers, redirect: init.redirect, url });
    if (o.stall) return stalled(signal);
    if (o.stallBody) {
      const stream = new ReadableStream<Uint8Array>({ start: (c) => void signal?.addEventListener("abort", () => c.error(signal.reason ?? new Error("aborted")), { once: true }) });
      return new Response(stream, { status: 200 });
    }
    const status = failures.shift();
    if (status !== undefined) return json({ errors: [{ message: "failed on purpose" }] }, status);
    if (headers.authorization !== o.token) return json({ errors: [{ message: `authentication failed for ${headers.authorization ?? ""}` }] }, 400);
    if (o.hugeAnswer) return new Response("x".repeat(11 * 1024 * 1024), { status: 200 });
    if (o.rawAnswer !== undefined) return new Response(o.rawAnswer, { status: 200 });
    if (refusals > 0) {
      refusals--;
      return json({ data: null, errors: [{ message: `refused for ${headers.authorization ?? ""}` }] });
    }
    const write = MUTATIONS.includes(operation);
    try {
      const data = write ? mutate(operation, variables) : query(operation, variables, typeof body.query === "string" ? body.query : "");
      if (write && o.loseWriteResponse) throw new TypeError(`fetch failed for ${headers.authorization ?? ""}`);
      if (write && o.partialErrorOnWrite) return json({ data, errors: [{ message: "partly failed" }] });
      return json({ data });
    } catch (e) {
      if (e instanceof GraphQlError) return json({ data: null, errors: [{ message: e.message }] });
      throw e;
    }
  };

  return {
    fetch: fetchFake,
    requests,
    issues,
    labels,
    teamId,
    viewerId,
    /** The writes the fake has received. */
    writes: () => requests.filter((r) => MUTATIONS.includes(r.operation)),
    /** The next request answers this HTTP status. */
    failNext: (status: number) => void failures.push(status),
    /** The next request answers errors and no data. */
    refuseNext: () => void refusals++,
  };
}
