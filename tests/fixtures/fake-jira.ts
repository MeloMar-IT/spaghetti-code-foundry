// A fake Jira Cloud REST API (v2) as a `fetch` function: no network, no port. It answers only the routes the Jira plugin uses,
// and a search only answers the fields the request asked for (as Jira does), so a plugin that asks for none fails its tests.

export interface FakeComment {
  id: string;
  accountId: string;
  displayName: string;
  body: string;
  created: string;
}
export interface FakeIssue {
  id: number;
  key: string;
  summary: string;
  description?: string;
  labels: string[];
  status: string;
  category?: "new" | "indeterminate" | "done";
  created?: string;
  comments?: FakeComment[];
  /** The Jira account id the issue is assigned to. */
  assignee?: string;
}
export interface FakeRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  redirect: string | undefined;
}
export interface FakeJiraOptions {
  site: string;
  email: string;
  /** What the fake accepts as the API token. */
  token: string;
  accountId?: string;
  issues: FakeIssue[];
  /** The transitions every issue offers: the id and the status it leads to. */
  transitions?: { id: string; to: string; category?: "new" | "indeterminate" | "done" }[];
  /** Never answers until the signal aborts. */
  stall?: boolean;
  /** Answers 200 with a body that never ends until the signal aborts. */
  stallBody?: boolean;
  /** A write is applied, then the connection drops. */
  loseWriteResponse?: boolean;
  /** Answers that many bytes of filler instead of JSON. */
  hugeAnswer?: boolean;
  /** Answers this text instead of JSON. */
  rawAnswer?: string;
}

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

export function fakeJira(o: FakeJiraOptions) {
  const requests: FakeRequest[] = [];
  /** The JQL of every search. */
  const searches: string[] = [];
  const issues = o.issues;
  const accountId = o.accountId ?? "acct-me";
  const failures: number[] = [];
  const decode = (s: string) => s.replace(/\\(.)/g, "$1");
  const createdMs = (i: FakeIssue) => Date.parse((i.created ?? "2026-01-01T10:00:00.000+0000").replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
  const find = (id: string) => issues.find((i) => String(i.id) === id);
  const shape = (i: FakeIssue, fields: string[]) => {
    const all: Record<string, unknown> = {
      summary: i.summary,
      description: i.description ?? null,
      labels: i.labels,
      status: { name: i.status, statusCategory: { key: i.category ?? "new" } },
      created: i.created ?? "2026-01-01T10:00:00.000+0000",
      updated: "2026-01-02T10:00:00.000+0000",
      assignee: i.assignee ? { accountId: i.assignee } : null,
    };
    return Object.fromEntries(fields.filter((f) => f in all).map((f) => [f, all[f]]));
  };

  const fetchFake = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init.method ?? "GET";
    const signal = init.signal ?? undefined;
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    requests.push({ method, url: url.href, headers, body, redirect: init.redirect });
    if (url.origin !== new URL(o.site).origin) throw new TypeError("fetch failed");
    if (signal?.aborted) throw signal.reason;
    if (o.stall) {
      await new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }
    const want = `Basic ${Buffer.from(`${o.email}:${o.token}`).toString("base64")}`;
    if (headers.authorization !== want) return json({ message: "no" }, 401);
    const failure = failures.shift();
    if (failure) return json({ message: "failed" }, failure);
    const isWrite = method !== "GET" && !url.pathname.endsWith("/search/jql");
    const done = (r: Response) => {
      if (isWrite && o.loseWriteResponse) throw new TypeError("fetch failed");
      return r;
    };
    if (o.rawAnswer !== undefined) return new Response(o.rawAnswer, { status: 200 });
    if (o.hugeAnswer) return new Response("x".repeat(11 * 1024 * 1024), { status: 200 });
    if (o.stallBody) {
      return new Response(new ReadableStream({ start: (c) => signal?.addEventListener("abort", () => c.error(signal.reason), { once: true }) }), { status: 200 });
    }
    const p = url.pathname.replace(/^\/rest\/api\/2/, "");
    if (p === "/myself") return json({ accountId });
    if (p === "/search/jql" && method === "POST") {
      const b = body as { jql: string; fields?: string[]; maxResults: number; nextPageToken?: string };
      searches.push(b.jql);
      const m = /\b(labels|status|assignee) = "((?:[^"\\]|\\.)*)"/.exec(b.jql);
      // created >= "YYYY-MM-DD": from the start of that day (UTC)
      const day = /created >= "(\d{4}-\d{2}-\d{2})"/.exec(b.jql)?.[1];
      const since = day ? Date.parse(`${day}T00:00:00.000Z`) : undefined;
      const hits = issues.filter((i) => {
        if ((i.category ?? "new") === "done") return false;
        if (since !== undefined && createdMs(i) < since) return false;
        if (!m) return true;
        const v = decode(m[2]!);
        if (m[1] === "assignee") return i.assignee === v;
        return m[1] === "labels" ? i.labels.includes(v) : i.status === v;
      }).sort((a, c) => createdMs(a) - createdMs(c)); // ORDER BY created ASC; a tie keeps the order of the list
      const from = b.nextPageToken ? Number.parseInt(b.nextPageToken, 10) : 0;
      const page = hits.slice(from, from + b.maxResults);
      const more = from + page.length < hits.length;
      return json({
        issues: page.map((i) => ({ id: String(i.id), key: i.key, ...(b.fields ? { fields: shape(i, b.fields) } : {}) })),
        ...(more ? { nextPageToken: String(from + page.length) } : { isLast: true }),
      });
    }
    const m = /^\/issue\/(\d+)(\/.*)?$/.exec(p);
    if (!m) return json({ message: "unknown route" }, 404);
    const issue = find(m[1]!);
    if (!issue) return json({ message: "no issue" }, 404);
    const sub = m[2] ?? "";
    if (sub === "" && method === "GET") {
      const fields = (url.searchParams.get("fields") ?? "").split(",").filter(Boolean);
      return json({ id: String(issue.id), key: issue.key, fields: shape(issue, fields) });
    }
    if (sub === "" && method === "PUT") {
      const upd = (body as { update?: { labels?: { add?: string; remove?: string }[] } }).update?.labels ?? [];
      for (const u of upd) {
        if (u.add && !issue.labels.includes(u.add)) issue.labels.push(u.add);
        if (u.remove) issue.labels = issue.labels.filter((l) => l !== u.remove);
      }
      return done(new Response(null, { status: 204 }));
    }
    if (sub === "/comment" && method === "GET") {
      const start = Number.parseInt(url.searchParams.get("startAt") ?? "0", 10);
      const max = Number.parseInt(url.searchParams.get("maxResults") ?? "50", 10);
      const all = issue.comments ?? [];
      return json({
        startAt: start,
        total: all.length,
        comments: all.slice(start, start + max).map((c) => ({ id: c.id, author: { accountId: c.accountId, displayName: c.displayName }, body: c.body, created: c.created })),
      });
    }
    if (sub === "/comment" && method === "POST") {
      const c: FakeComment = { id: String(1000 + (issue.comments?.length ?? 0)), accountId, displayName: "Foundry", body: (body as { body: string }).body, created: "2026-01-03T10:00:00.000+0000" };
      (issue.comments ??= []).push(c);
      return done(json({ id: c.id }, 201));
    }
    const cm = /^\/comment\/(\d+)$/.exec(sub);
    if (cm && method === "PUT") {
      const c = issue.comments?.find((x) => x.id === cm[1]);
      if (!c) return json({ message: "no comment" }, 404);
      c.body = (body as { body: string }).body;
      return done(json({ id: c.id }));
    }
    if (sub === "/transitions" && method === "GET") {
      return json({ transitions: (o.transitions ?? []).map((t) => ({ id: t.id, to: { name: t.to } })) });
    }
    if (sub === "/transitions" && method === "POST") {
      const t = (o.transitions ?? []).find((x) => x.id === (body as { transition: { id: string } }).transition.id);
      if (!t) return json({ message: "no transition" }, 400);
      issue.status = t.to;
      issue.category = t.category ?? "indeterminate";
      return done(new Response(null, { status: 204 }));
    }
    return json({ message: "unknown route" }, 404);
  };

  return {
    fetch: fetchFake as typeof fetch,
    requests,
    searches,
    issues,
    /** The next request (after the sign-in check) answers with this status. */
    failNext: (status: number) => void failures.push(status),
    options: o,
  };
}
