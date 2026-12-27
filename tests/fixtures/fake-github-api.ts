// A fake GitHub REST API as a `fetch` function: no network, no port. It answers only the issue routes the github-issues plugin uses.
// Response bodies are streams whose cancel() is counted, so a test can see that a rejected or oversized body was cancelled.

export interface FakeGhComment {
  id: number;
  user: string;
  body: string;
  created_at: string;
}
export interface FakeGhIssue {
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  user: string;
  labels: string[];
  pullRequest?: boolean;
  comments?: FakeGhComment[];
}
export interface FakeGhRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  redirect: string | undefined;
}
export interface FakeGithubOptions {
  /** What the fake accepts as the bearer token. */
  token: string;
  repos: Record<string, FakeGhIssue[]>;
  /** The issue body holds the token in raw, JSON-escaped and URL-encoded form. */
  echoToken?: boolean;
  /** Answers this text instead of JSON. */
  rawAnswer?: string;
  /** Answers a body over the size limit. */
  hugeAnswer?: boolean;
  /** Answers this status with a small body. */
  status?: number;
  /** Answers 403 with x-ratelimit-remaining: 0. */
  rateLimited?: boolean;
  /** The fetch never resolves until its signal aborts. */
  hangUntilAbort?: boolean;
  /** Every list answer says there is a next page. */
  alwaysNext?: boolean;
}

const PAGE_ISSUES = 30;

export function fakeGithubApi(o: FakeGithubOptions) {
  const requests: FakeGhRequest[] = [];
  const state = { bodiesCancelled: 0 };
  const repos = new Map(Object.entries(o.repos).map(([k, v]) => [k.toLowerCase(), v]));

  const stream = (text: string, keepOpen = false): ReadableStream<Uint8Array> => {
    const bytes = new TextEncoder().encode(text);
    let sent = false;
    return new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent) return keepOpen ? new Promise<void>(() => {}) : c.close(); // a body that never ends is only closed by cancel()
        sent = true;
        c.enqueue(bytes);
      },
      cancel() {
        state.bodiesCancelled++;
      },
    });
  };
  const answer = (text: string, status = 200, headers: Record<string, string> = {}, keepOpen = false) => new Response(stream(text, keepOpen),{ status, headers: { "content-type": "application/json", ...headers } });
  const json = (v: unknown, status = 200, headers: Record<string, string> = {}) => answer(JSON.stringify(v), status, headers);
  const rawIssue = (i: FakeGhIssue, body: string | null) => ({
    number: i.number,
    title: i.title,
    body,
    state: i.state,
    user: { login: i.user },
    labels: i.labels.map((name) => ({ name })),
    created_at: "2026-01-01T10:00:00Z",
    updated_at: "2026-01-02T10:00:00Z",
    comments: i.comments?.length ?? 0,
    ...(i.pullRequest ? { pull_request: { url: "https://example.invalid/pr" } } : {}),
  });
  const echoed = (token: string): string => `raw ${token} json ${JSON.stringify(token).slice(1, -1)} url ${encodeURIComponent(token)}`;

  const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v;
    requests.push({ method: init?.method ?? "GET", url: url.href, headers, redirect: init?.redirect });
    const signal = init?.signal ?? undefined;
    if (url.origin !== "https://api.github.com") throw new TypeError("fetch failed");
    if (signal?.aborted) throw new DOMException("aborted", "AbortError");
    if (o.hangUntilAbort) {
      return new Promise<Response>((_res, rej) => {
        signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), { once: true });
      });
    }
    if (o.rateLimited) return answer("{}", 403, { "x-ratelimit-remaining": "0" });
    if (o.status) return answer("{}", o.status);
    if (headers.authorization !== `Bearer ${o.token}`) return answer('{"message":"Bad credentials"}', 401);
    if (o.rawAnswer !== undefined) return answer(o.rawAnswer);
    if (o.hugeAnswer) return answer(`"${"x".repeat(6 * 1024 * 1024)}"`, 200, {}, true);
    const m = /^\/repos\/([^/]+)\/([^/]+)\/issues(?:\/(\d+)(\/comments)?)?$/.exec(url.pathname);
    const issues = m ? repos.get(`${m[1]}/${m[2]}`.toLowerCase()) : undefined;
    if (!m || !issues) return answer('{"message":"Not Found"}', 404);
    const page = Number.parseInt(url.searchParams.get("page") ?? "1", 10);
    const perPage = Number.parseInt(url.searchParams.get("per_page") ?? String(PAGE_ISSUES), 10);
    const link = (more: boolean): Record<string, string> => (more ? { link: `<https://api.github.com/x?page=${page + 1}>; rel="next"` } : {});
    if (m[3] === undefined) {
      const wanted = url.searchParams.get("state") ?? "open";
      const all = issues.filter((i) => wanted === "all" || i.state === wanted);
      const slice = all.slice((page - 1) * perPage, page * perPage);
      return json(slice.map((i) => rawIssue(i, i.body)), 200, link(o.alwaysNext === true || page * perPage < all.length));
    }
    const issue = issues.find((i) => i.number === Number.parseInt(m[3] ?? "", 10));
    if (!issue) return answer('{"message":"Not Found"}', 404);
    if (m[4]) {
      const all = issue.comments ?? [];
      const slice = all.slice((page - 1) * perPage, page * perPage);
      return json(slice.map((c) => ({ id: c.id, user: { login: c.user }, body: c.body, created_at: c.created_at })), 200, link(o.alwaysNext === true || page * perPage < all.length));
    }
    return json(rawIssue(issue, o.echoToken ? echoed(o.token) : issue.body));
  };
  return { fetch: fakeFetch as typeof fetch, requests, counts: state };
}
