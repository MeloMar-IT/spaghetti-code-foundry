import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createGitlabClient, createGitlabPlatform, createGitlabSource } from "../plugins/gitlab/gitlab-plugin.js";
import { httpsFetch, UNKNOWN_OUTCOME } from "../plugins/gitlab/gitlab-client.js";
import { fakeGitlab, sha, type FakeGitlabOptions, type FakeIssue, type FakeJob, type FakeNote } from "./fixtures/fake-gitlab.js";

const ORIGIN = "https://gitlab.example.invalid";
const TOKEN = "placeholder-credential-0001";
const PROJECT = "group/sub/app";
const ENC = "group%2Fsub%2Fapp";
const NOT_VALID = "GitLab gave an answer that is not valid";
const signal = () => new AbortController().signal;
const reasonOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a failure");
};
const issue = (n: number, extra: Partial<FakeIssue> = {}): FakeIssue => ({ iid: n, title: `Task ${n}`, labels: ["factory"], state: "opened", ...extra });

function setup(over: Partial<FakeGitlabOptions> = {}, token: () => string | undefined = () => TOKEN) {
  const fake = fakeGitlab({ origin: ORIGIN, token: TOKEN, project: PROJECT, issues: [issue(1)], ...over });
  const client = createGitlabClient({ origin: ORIGIN }, { token, fetch: fake.fetch });
  return { fake, client, src: createGitlabSource({ project: PROJECT }, client), plat: createGitlabPlatform(client) };
}
const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });
/** The real fake for every route, except those whose URL holds `match`: those answer `body`. */
const routed = (fake: { fetch: typeof fetch }, match: string, body: unknown) =>
  (async (input: string | URL | Request, init?: RequestInit) => (String(input).includes(match) ? json(body) : fake.fetch(input, init))) as unknown as typeof fetch;
const withFetch = (f: typeof fetch) => {
  const client = createGitlabClient({ origin: ORIGIN }, { token: () => TOKEN, fetch: f });
  return { src: createGitlabSource({ project: PROJECT }, client), plat: createGitlabPlatform(client) };
};

describe("httpsFetch with a stub request", () => {
  function stub(status = 200, text = '{"a":1}', silent = false) {
    const calls: { url: URL; options: Record<string, unknown>; written: string[]; destroyed: boolean; res?: Readable }[] = [];
    const request = (url: URL, options: Record<string, unknown>) => {
      const req = new EventEmitter() as EventEmitter & { write: (c: string) => void; end: () => void; destroy: (e?: Error) => void };
      const call: (typeof calls)[number] = { url, options, written: [], destroyed: false };
      calls.push(call);
      req.write = (c) => void call.written.push(c);
      req.destroy = (e) => {
        call.destroyed = true;
        queueMicrotask(() => req.emit("error", e ?? new Error("destroyed")));
      };
      req.end = () => {
        if (silent) return;
        queueMicrotask(() => {
          const res = Readable.from(text === "" ? [] : [Buffer.from(text)]) as Readable & { statusCode: number; headers: Record<string, string> };
          res.statusCode = status;
          res.headers = { "content-type": "application/json" };
          call.res = res;
          req.emit("response", res);
        });
      };
      return req;
    };
    return { request: request as never, calls };
  }
  const ca = ["a-ca"];

  it("reads a JSON answer and writes the JSON body", async () => {
    const s = stub();
    const res = await httpsFetch(ca, s.request)(`${ORIGIN}/x`, { method: "POST", headers: { "private-token": TOKEN }, body: '{"b":2}' });
    expect(await res.json()).toEqual({ a: 1 });
    expect(s.calls[0]!.written).toEqual(['{"b":2}']);
    expect(s.calls[0]!.options).toMatchObject({ method: "POST", ca, headers: { "private-token": TOKEN } });
  });
  it("refuses a redirect and destroys the response", async () => {
    const s = stub(302);
    await expect(httpsFetch(ca, s.request)(`${ORIGIN}/x`)).rejects.toThrow("fetch failed");
    expect(s.calls[0]!.res!.destroyed).toBe(true);
  });
  it("refuses an http address without a request", async () => {
    const s = stub();
    await expect(httpsFetch(ca, s.request)("http://gitlab.example.invalid/x")).rejects.toThrow("fetch failed");
    expect(s.calls).toHaveLength(0);
  });
  it("gives no body for a 204", async () => {
    const res = await httpsFetch(ca, stub(204, "").request)(`${ORIGIN}/x`);
    expect(res.body).toBeNull();
    expect(res.status).toBe(204);
  });
  it("destroys the request when the signal aborts, and rejects with the abort", async () => {
    const s = stub(200, "{}", true);
    const c = new AbortController();
    const p = httpsFetch(ca, s.request)(`${ORIGIN}/x`, { signal: c.signal });
    c.abort();
    expect((await reasonOf(p)).name).toBe("AbortError");
    expect(s.calls[0]!.destroyed).toBe(true);
    expect(s.calls[0]!.options.signal).toBe(c.signal);
  });
});

describe("requests", () => {
  it("goes to the origin with no redirect, the token and the encoded project", async () => {
    const { fake, src } = setup();
    await src.isClosed(1, signal());
    expect(fake.requests[0]).toMatchObject({ url: `${ORIGIN}/api/v4/projects/${ENC}/issues/1`, redirect: "error", headers: { "private-token": TOKEN } });
  });
  it("pages the open issues and honours the limit and an offset", async () => {
    const many = Array.from({ length: 150 }, (_, i) => issue(i + 1));
    const a = setup({ issues: many });
    expect(await a.src.listOpen("factory", 120, signal())).toHaveLength(120);
    expect(a.fake.requests).toHaveLength(2);
    const b = setup({ issues: many });
    expect(await b.src.listOpen("factory", 5, signal())).toHaveLength(5);
    expect(b.fake.requests).toHaveLength(1);
    const c = setup({ issues: many });
    expect((await c.src.listOpen("factory", 10, signal(), 150)).map((i: { id: number }) => i.id)).toEqual([]);
    expect(c.fake.requests[0]!.url).toContain("page=2");
    const d = setup({ issues: many });
    expect((await d.src.listOpen("factory", 10, signal(), 140)).map((i: { id: number }) => i.id)).toEqual(Array.from({ length: 10 }, (_, i) => 141 + i));
    const e = setup({ issues: many });
    expect((await e.src.listOpen("factory", 3, signal(), { createdAt: "2026-01-01T00:00:00.000Z", ids: [1] })).map((i: { id: number }) => i.id)).toEqual([1, 2, 3]); // a cursor is ignored
  });
  it("refuses a bad status name before any request", async () => {
    const { fake, src } = setup({ issues: [issue(1, { labels: ["factory", "keep"] })] });
    for (const bad of ["a,b", "None", "any", "x\u0001", "x".repeat(101)]) {
      await expect(src.listOpen(bad, 5, signal()), bad).rejects.toThrow("the status is not a label GitLab can take");
      await expect(src.addStatus(1, bad, signal())).rejects.toThrow("the status is not a label GitLab can take");
      await expect(src.removeStatus(1, bad, signal())).rejects.toThrow("the status is not a label GitLab can take");
    }
    expect(fake.requests).toHaveLength(0);
    expect(fake.issues[0]!.labels).toEqual(["factory", "keep"]);
    await src.addStatus(1, "new", signal());
    await src.removeStatus(1, "factory", signal());
    expect(fake.issues[0]!.labels).toEqual(["keep", "new"]);
  });
  it("leaves system notes out, tells which note is mine, and sets the author id", async () => {
    const note = (id: number, extra: Partial<FakeNote>): FakeNote => ({ id, body: `n${id}`, authorId: 9, username: "someone", name: "Some One", created_at: `2026-01-01T00:00:0${id}.000Z`, ...extra });
    const { src } = setup({ issues: [issue(1, { notes: [note(1, { system: true }), note(2, {}), note(3, { authorId: 7 })] })] });
    const got = await src.read(1, signal());
    expect(got.comments.map((c: { id: string; mine: boolean; authorId: string }) => [c.id, c.mine, c.authorId])).toEqual([["2", false, "9"], ["3", true, "7"]]);
    expect(got.comments[0].author).toBe("Some One");
  });
  it("reads a missing issue as null and keeps at most 5000 notes", async () => {
    const notes = Array.from({ length: 5001 }, (_, i): FakeNote => ({ id: i + 1, body: "x", authorId: 9, username: "u", name: "U", created_at: "2026-01-01T00:00:00.000Z" }));
    const { src } = setup({ issues: [issue(1, { notes })] });
    expect(await src.read(999, signal())).toBeNull();
    expect((await src.read(1, signal())).comments).toHaveLength(5000);
  });
});

describe("code platform", () => {
  const change = { repo: PROJECT, head: "feature/x", base: "main", title: "A change", body: "text" };
  it("starts a draft title with Draft: and refuses rebase before any request", async () => {
    const { fake, plat } = setup();
    await plat.openChange({ ...change, draft: true }, signal());
    expect(fake.mrs[0]!.title).toBe("Draft: A change");
    const before = fake.requests.length;
    await expect(plat.mergeChange(PROJECT, 1, { method: "rebase" }, signal())).rejects.toThrow("rebase");
    expect(fake.requests).toHaveLength(before);
  });
  it("merges with an expected head that is a prefix, and sends the full sha", async () => {
    const { fake, plat } = setup();
    const { id } = await plat.openChange(change, signal());
    expect(await plat.mergeChange(PROJECT, id, { method: "squash", expectedHead: sha(2).slice(0, 7) }, signal())).toEqual({ merged: true, sha: expect.stringMatching(/^[0-9a-f]{40}$/) });
    const put = fake.requests.find((r) => r.method === "PUT" && r.pathname.endsWith("/merge"))!;
    expect(put.body).toEqual({ squash: true, sha: sha(2) });
  });
  it("answers merged: false when GitLab refuses with 409, and when the head moves between the read and the merge", async () => {
    const a = setup();
    const { id } = await a.plat.openChange(change, signal());
    // the GET passes; the PUT answers 409
    const wrapped = (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "PUT" && String(input).endsWith("/merge")) a.fake.failNext(409);
      return a.fake.fetch(input, init);
    };
    expect(await withFetch(wrapped as typeof fetch).plat.mergeChange(PROJECT, id, { method: "merge" }, signal())).toEqual({ merged: false });
    expect(a.fake.mrs[0]!.state).toBe("opened");
    const b = setup();
    const opened = await b.plat.openChange(change, signal());
    const moving = (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "PUT" && String(input).endsWith("/merge")) b.fake.moveHead("feature/x");
      return b.fake.fetch(input, init);
    };
    expect(await withFetch(moving as typeof fetch).plat.mergeChange(PROJECT, opened.id, { method: "merge" }, signal())).toEqual({ merged: false });
    expect(b.fake.mrs[0]!.state).toBe("opened");
  });
  it("refuses a merge answer without a valid state, though the merge took effect", async () => {
    for (const body of [{ message: "merged" }, { state: "weird" }]) {
      const { fake, client } = setup();
      const plat = createGitlabPlatform(client);
      const { id } = await plat.openChange(change, signal());
      const odd = (input: string | URL | Request, init?: RequestInit) =>
        init?.method === "PUT" && String(input).endsWith("/merge") ? fake.fetch(input, init).then(() => json(body)) : fake.fetch(input, init);
      const p = withFetch(odd as typeof fetch).plat;
      expect((await reasonOf(p.mergeChange(PROJECT, id, { method: "merge" }, signal()))).message).toBe(NOT_VALID);
      expect(fake.mrs[0]!.state).toBe("merged");
    }
    const { fake: f2, plat: p2 } = (() => {
      const s = setup({ malformedMergeAnswer: true });
      return { fake: s.fake, plat: s.plat };
    })();
    const { id } = await p2.openChange(change, signal());
    expect((await reasonOf(p2.mergeChange(PROJECT, id, { method: "merge" }, signal()))).message).toBe(NOT_VALID);
    expect(f2.mrs[0]!.state).toBe("merged");
    expect(f2.requests.filter((r) => r.pathname.endsWith("/merge"))).toHaveLength(1);
  });
  it("refuses a merge request read with a missing or unknown state, and sends no merge", async () => {
    for (const body of [{ iid: 1, sha: sha(2) }, { iid: 1, state: "weird", sha: sha(2) }, { iid: 1, state: "opened" }]) {
      const s = setup();
      const f = routed(s.fake, "/merge_requests/1", body);
      expect((await reasonOf(withFetch(f).plat.mergeChange(PROJECT, 1, { method: "merge" }, signal()))).message).toBe(NOT_VALID);
      expect(s.fake.requests.filter((r) => r.method === "PUT")).toHaveLength(0);
    }
  });
  it("maps job states and reads the jobs from the project-scoped pipeline path", async () => {
    const jobs: FakeJob[] = [
      { name: "a", status: "success" },
      { name: "b", status: "failed" },
      { name: "c", status: "failed", allow_failure: true },
      { name: "d", status: "canceled" },
      { name: "e", status: "skipped" },
      { name: "f", status: "manual" },
      { name: "g", status: "manual", allow_failure: true },
      { name: "h", status: "running" },
      { name: "i", status: "something-new", web_url: "https://gitlab.example.invalid/j/9" },
    ];
    const { fake, plat } = setup({ pipelines: [{ id: 3, ref: "old", sha: sha(1), jobs: [] }, { id: 8, ref: "feature/x", sha: sha(2), jobs }] });
    const got = await plat.checks(PROJECT, "feature/x", signal());
    expect(got.map((c: { name: string; state: string }) => `${c.name}:${c.state}`)).toEqual(["a:success", "b:failure", "c:neutral", "d:cancelled", "e:skipped", "f:pending", "g:skipped", "h:pending", "i:pending"]);
    expect(got[8].url).toBe("https://gitlab.example.invalid/j/9");
    expect(fake.requests.at(-1)!.pathname).toBe(`/api/v4/projects/${ENC}/pipelines/8/jobs`);
    expect(await plat.checks(PROJECT, sha(1), signal())).toEqual([]); // a pipeline without jobs
    expect(fake.requests.some((r) => r.url.includes(`sha=${sha(1)}`))).toBe(true);
    expect(fake.requests.some((r) => r.url.includes("ref=feature%2Fx"))).toBe(true);
    expect(await plat.checks(PROJECT, "no-such-branch", signal())).toEqual([]);
  });
  it("refuses more than 500 jobs", async () => {
    const jobs = Array.from({ length: 501 }, (_, i): FakeJob => ({ name: `j${i}`, status: "success" }));
    const { plat } = setup({ pipelines: [{ id: 1, ref: "feature/x", sha: sha(2), jobs }] });
    await expect(plat.checks(PROJECT, "feature/x", signal())).rejects.toThrow("too many jobs");
  });
  it("reads approvals as approved reviews", async () => {
    const { fake, plat } = setup();
    const { id } = await plat.openChange(change, signal());
    fake.mrs[0]!.approvals.push({ id: 4, username: "ann" });
    expect(await plat.reviews(PROJECT, id, signal())).toEqual([{ id: "approval-4", author: "ann", state: "approved", body: "" }]);
  });
});

describe("work source writes", () => {
  it("creates an issue with one POST and the labels", async () => {
    const { fake, src } = setup();
    const it = await src.create({ title: "New", body: "text", statuses: ["a", "b"] }, signal());
    expect(it).toMatchObject({ id: 2, state: "open", title: "New", body: "text", statuses: ["a", "b"] });
    const posts = fake.requests.filter((r) => r.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.pathname).toBe(`/api/v4/projects/${ENC}/issues`);
    expect(posts[0]!.body).toEqual({ title: "New", description: "text", labels: "a,b" });
    await src.create({ title: "Bare", body: "", statuses: [] }, signal());
    expect(fake.requests.filter((r) => r.method === "POST").at(-1)!.body).not.toHaveProperty("labels");
  });
  it("refuses a status with a comma, the name None or a control character, without a request", async () => {
    const { fake, src } = setup();
    for (const st of ["a,b", "None", "x\u0001"]) await reasonOf(src.create({ title: "t", body: "", statuses: [st] }, signal()));
    expect(fake.requests).toHaveLength(0);
  });
  it("edits the text, and the title only when it is given", async () => {
    const { fake, src } = setup();
    await src.edit(1, { title: "T2", body: "B2" }, signal());
    expect(fake.requests.at(-1)).toMatchObject({ method: "PUT", pathname: `/api/v4/projects/${ENC}/issues/1`, body: { description: "B2", title: "T2" } });
    await src.edit(1, { body: "B3" }, signal());
    expect(fake.requests.at(-1)!.body).toEqual({ description: "B3" });
    expect(fake.issues[0]).toMatchObject({ title: "T2", description: "B3" });
  });
  it("closes with either reason, reopens, and refuses another reason without a request", async () => {
    const { fake, src } = setup();
    for (const reason of ["completed", "not_planned"]) {
      await src.close(1, reason, signal());
      expect(fake.requests.at(-1)!.body).toEqual({ state_event: "close" });
      expect(fake.issues[0]!.state).toBe("closed");
      await src.reopen(1, signal());
      expect(fake.requests.at(-1)!.body).toEqual({ state_event: "reopen" });
      expect(fake.issues[0]!.state).toBe("opened");
    }
    const before = fake.requests.length;
    await reasonOf(src.close(1, "x", signal()));
    expect(fake.requests).toHaveLength(before);
  });
  it("sends a write once when its answer is lost", async () => {
    const a = setup({ loseWriteResponse: true });
    expect((await reasonOf(a.src.create({ title: "New", body: "", statuses: [] }, signal()))).message).toBe(UNKNOWN_OUTCOME);
    expect(a.fake.requests.filter((r) => r.method === "POST")).toHaveLength(1);
    expect(a.fake.issues.map((i) => i.title)).toContain("New");
    const reader = setup({ issues: a.fake.issues }).src;
    expect((await reader.read(2, signal())).item.title).toBe("New");
    const b = setup({ loseWriteResponse: true });
    expect((await reasonOf(b.src.close(1, "completed", signal()))).message).toBe(UNKNOWN_OUTCOME);
    expect(b.fake.requests.filter((r) => r.method === "PUT")).toHaveLength(1);
    expect(b.fake.issues[0]!.state).toBe("closed");
  });
  it("says so when the issue is not there", async () => {
    const { src } = setup();
    expect((await reasonOf(src.close(999, "completed", signal()))).message).toBe("GitLab answered 404");
  });
});

describe("failure rules", () => {
  it("sends a write once when its answer is lost, and the written result is there afterwards", async () => {
    const { fake, src } = setup({ loseWriteResponse: true });
    expect((await reasonOf(src.postComment(1, "hello", signal()))).message).toBe(UNKNOWN_OUTCOME);
    expect(fake.requests.filter((r) => r.method === "POST")).toHaveLength(1);
    expect(fake.issues[0]!.notes).toHaveLength(1);
    const reader = setup({ issues: fake.issues }).src;
    expect((await reader.read(1, signal())).comments.map((c: { body: string }) => c.body)).toEqual(["hello"]);
  });
  it("tries a read once more after a network failure, and never a write", async () => {
    const a = setup();
    a.fake.failReadOnce();
    expect(await a.src.isClosed(1, signal())).toBe(false);
    expect(a.fake.requests).toHaveLength(2);
    const b = setup();
    b.fake.failReadOnce();
    b.fake.failReadOnce();
    // a write is not a GET: the pending read failure does not touch it, and it is sent once
    await b.src.postComment(1, "x", signal());
    expect(b.fake.requests.filter((r) => r.method === "POST")).toHaveLength(1);
    const c = setup();
    c.fake.failNext(500);
    await reasonOf(c.src.postComment(1, "x", signal()));
    expect(c.fake.requests).toHaveLength(1);
  });
  it("ends on an abort during a stalled request and a stalled body", async () => {
    for (const over of [{ stall: true }, { stallBody: true }]) {
      const { fake } = setup(over);
      const c = new AbortController();
      // the abort follows the hand-over to the fake: the fake's stall listener is already in place, so no timer is needed
      const aborting = (input: string | URL | Request, init?: RequestInit) => {
        const pending = fake.fetch(input, init);
        c.abort();
        return pending;
      };
      const { src } = withFetch(aborting as typeof fetch);
      expect((await reasonOf(src.isClosed(1, c.signal))).name, JSON.stringify(over)).toBe("AbortError");
    }
  });
  it("refuses a read whose pages add up to more than the operation's budget", async () => {
    // 100 notes of 90 KB a page: each answer is under the 10 MB cap, but the fourth page takes the total past 32 MB
    const note = { id: 1, body: "x".repeat(90_000), system: false, author: { id: 9, username: "u", name: "U" }, created_at: "2026-01-01T00:00:00.000Z" };
    const page = Array.from({ length: 100 }, (_, i) => ({ ...note, id: i + 1 }));
    let pages = 0;
    const { fake } = setup({ issues: [issue(1)] });
    const counting = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).includes("/notes")) return fake.fetch(input, init);
      pages++;
      return json(page);
    }) as unknown as typeof fetch;
    const e = await reasonOf(withFetch(counting).src.read(1, signal()));
    expect(e.message).toBe("GitLab gave an answer that is too large");
    expect(pages).toBe(4);
  });
  it("gives fixed messages for huge, non-JSON and refused answers, never holding the token", async () => {
    const want: [Partial<FakeGitlabOptions>, string][] = [
      [{ hugeAnswer: true }, "GitLab gave an answer that is too large"],
      [{ rawAnswer: "<html>" }, "GitLab gave an answer that is not JSON"],
      [{ token: "another-placeholder-0002" }, "GitLab answered 401"],
    ];
    for (const [over, message] of want) {
      const { src } = setup(over);
      const e = await reasonOf(src.isClosed(1, signal()));
      expect(e.message).toBe(message);
      expect(e.message + JSON.stringify(e) + String(e.stack).split("\n")[0]).not.toContain(TOKEN);
    }
  });
  it("fails without a request when no token is stored, and uses the token current at each call", async () => {
    const none = setup({}, () => undefined);
    expect((await reasonOf(none.src.isClosed(1, signal()))).message).toBe("no GitLab token is stored");
    expect(none.fake.requests).toHaveLength(0);
    let current = TOKEN;
    const { fake, src } = setup({}, () => current);
    await src.isClosed(1, signal());
    current = "placeholder-replaced-0002";
    await reasonOf(src.isClosed(1, signal()));
    expect(fake.requests.at(-1)!.headers["private-token"]).toBe("placeholder-replaced-0002");
  });
});

describe("code platform lookups (#2202)", () => {
  const mr = (iid: number, over: Record<string, unknown> = {}) => ({ iid, state: "opened", source_branch: "feature/x", project_id: 1, source_project_id: 1, web_url: `${ORIGIN}/${PROJECT}/-/merge_requests/${iid}`, ...over });
  const open = (s: ReturnType<typeof setup>) => s.plat.openChange({ repo: PROJECT, head: "feature/x", base: "main", title: "t", body: "b" }, signal());
  const refuses = async (p: Promise<unknown>) => expect((await reasonOf(p)).message).toBe(NOT_VALID);

  it("findChange asks for the open merge requests of the source branch, and answers id and url", async () => {
    const s = setup();
    expect(await s.plat.findChange(PROJECT, "feature/x", signal())).toBeNull();
    const opened = await open(s);
    expect(await s.plat.findChange(PROJECT, "feature/x", signal())).toEqual(opened);
    const asked = s.fake.requests.filter((r) => r.pathname.endsWith("/merge_requests") && r.method === "GET");
    expect(asked[0]!.url).toContain(`/projects/${ENC}/merge_requests?`);
    expect(asked[0]!.url).toContain("source_branch=feature%2Fx");
    expect(asked[0]!.url).toContain("state=opened");
  });
  it("findChange answers null after a close and after a merge", async () => {
    const s = setup();
    const opened = await open(s);
    await s.plat.updateChange(PROJECT, opened.id, { state: "closed" }, signal());
    expect(await s.plat.findChange(PROJECT, "feature/x", signal())).toBeNull();
    const t = setup();
    const second = await open(t);
    await t.plat.mergeChange(PROJECT, second.id, { method: "merge" }, signal());
    expect(await t.plat.findChange(PROJECT, "feature/x", signal())).toBeNull();
  });
  it("findChange skips a fork and an entry of another branch, and takes the newest match", async () => {
    const s = setup({ mrs: [{ iid: 1, source_branch: "feature/x", target_branch: "main", title: "a", description: "", state: "opened", notes: [], approvals: [] }, { iid: 2, source_branch: "feature/x", target_branch: "main", title: "b", description: "", state: "opened", notes: [], approvals: [], source_project_id: 2 }] });
    expect((await s.plat.findChange(PROJECT, "feature/x", signal()))?.id).toBe(1);
    const other = withFetch(routed(s.fake, "/merge_requests?", [mr(5, { source_branch: "other" }), mr(4, { state: "closed" })]));
    expect(await other.plat.findChange(PROJECT, "feature/x", signal())).toBeNull();
    const newest = withFetch(routed(s.fake, "/merge_requests?", [mr(9), mr(8)]));
    expect((await newest.plat.findChange(PROJECT, "feature/x", signal()))?.id).toBe(9);
  });
  it("findChange finds a match behind more than one page of other merge requests", async () => {
    const forks = Array.from({ length: 120 }, (_, i) => ({ iid: i + 2, source_branch: "feature/x", target_branch: "main", title: "f", description: "", state: "opened" as const, notes: [], approvals: [], source_project_id: 2 }));
    const own = { iid: 1, source_branch: "feature/x", target_branch: "main", title: "own", description: "", state: "opened" as const, notes: [], approvals: [] };
    const s = setup({ mrs: [own, ...forks] });
    expect((await s.plat.findChange(PROJECT, "feature/x", signal()))?.id).toBe(1);
    const pages = s.fake.requests.filter((r) => r.url.includes("source_branch="));
    expect(pages.length).toBe(2);
    expect(pages[1]!.url).toContain("page=2");
  });
  it("findChange fails, not null, when the scan is cut short", async () => {
    const forks = Array.from({ length: 520 }, (_, i) => ({ iid: i + 2, source_branch: "feature/x", target_branch: "main", title: "f", description: "", state: "opened" as const, notes: [], approvals: [], source_project_id: 2 }));
    const s = setup({ mrs: forks });
    expect((await reasonOf(s.plat.findChange(PROJECT, "feature/x", signal()))).message).toBe("GitLab has too many open merge requests to search");
  });
  it("findChange refuses malformed entries, also those that would be skipped", async () => {
    const s = setup();
    const via = (body: unknown) => withFetch(routed(s.fake, "/merge_requests?", body)).plat.findChange(PROJECT, "feature/x", signal());
    await refuses(via({}));
    await refuses(via([{}]));
    await refuses(via([{ source_branch: "feature/x", state: "opened" }]));
    await refuses(via([mr(1, { iid: undefined })]));
    await refuses(via([mr(1, { source_branch: undefined })]));
    await refuses(via([mr(1, { state: undefined })]));
    await refuses(via([mr(1, { state: "weird" })]));
    await refuses(via([mr(1, { project_id: undefined })]));
    await refuses(via([mr(1, { source_project_id: "1" })]));
    await refuses(via([mr(2, { source_branch: "other" }), {}]));
    await refuses(via([mr(1, { web_url: "ftp://example.invalid/x" })]));
  });
  it("findChange refuses a bad head before any request", async () => {
    const s = setup();
    await reasonOf(s.plat.findChange(PROJECT, "", signal()));
    await reasonOf(s.plat.findChange(PROJECT, "x".repeat(256), signal()));
    expect(s.fake.requests).toHaveLength(0);
  });
  it("changeState maps the states of a merge request, and a 404 to gone", async () => {
    const s = setup();
    const opened = await open(s);
    expect(await s.plat.changeState(PROJECT, opened.id, signal())).toBe("open");
    s.fake.mrs[0]!.state = "locked";
    expect(await s.plat.changeState(PROJECT, opened.id, signal())).toBe("open");
    await s.plat.updateChange(PROJECT, opened.id, { state: "closed" }, signal());
    expect(await s.plat.changeState(PROJECT, opened.id, signal())).toBe("closed");
    s.fake.mrs[0]!.state = "merged";
    expect(await s.plat.changeState(PROJECT, opened.id, signal())).toBe("merged");
    expect(await s.plat.changeState(PROJECT, 999, signal())).toBe("gone");
  });
  it("changeState lets other failures through, and refuses an unknown state", async () => {
    const s = setup();
    const opened = await open(s);
    s.fake.failNext(500);
    expect((await reasonOf(s.plat.changeState(PROJECT, opened.id, signal()))).message).toBe("GitLab answered 500");
    s.fake.failNext(403);
    expect((await reasonOf(s.plat.changeState(PROJECT, opened.id, signal()))).message).toBe("GitLab answered 403");
    await refuses(withFetch(routed(s.fake, `/merge_requests/${opened.id}`, { state: "weird" })).plat.changeState(PROJECT, opened.id, signal()));
    await refuses(withFetch(routed(s.fake, `/merge_requests/${opened.id}`, [])).plat.changeState(PROJECT, opened.id, signal()));
  });
  it("branchMerged calls the compare route, and tells not_merged before and merged after a merge", async () => {
    const s = setup();
    expect(await s.plat.branchMerged(PROJECT, "main", "feature/x", signal())).toBe("not_merged");
    const compare = s.fake.requests.find((r) => r.pathname.endsWith("/repository/compare"))!;
    expect(compare.pathname).toBe(`/api/v4/projects/${ENC}/repository/compare`);
    expect(new URL(compare.url).searchParams.get("from")).toBe("main");
    expect(new URL(compare.url).searchParams.get("to")).toBe("feature/x");
    expect(await s.plat.branchMerged(PROJECT, "main", sha(2), signal())).toBe("not_merged");
    const opened = await open(s);
    await s.plat.mergeChange(PROJECT, opened.id, { method: "merge" }, signal());
    expect(await s.plat.branchMerged(PROJECT, "main", "feature/x", signal())).toBe("merged");
    expect(await s.plat.branchMerged(PROJECT, "main", sha(2), signal())).toBe("merged");
  });
  it("branchMerged answers gone for a 404 and lets other failures through", async () => {
    const s = setup();
    expect(await s.plat.branchMerged(PROJECT, "main", "no/such", signal())).toBe("gone");
    expect(await s.plat.branchMerged(PROJECT, "nobase", "feature/x", signal())).toBe("gone");
    s.fake.failNext(500);
    expect((await reasonOf(s.plat.branchMerged(PROJECT, "main", "feature/x", signal()))).message).toBe("GitLab answered 500");
    s.fake.failNext(401);
    expect((await reasonOf(s.plat.branchMerged(PROJECT, "main", "feature/x", signal()))).message).toBe("GitLab answered 401");
    await refuses(withFetch(routed(s.fake, "/repository/compare", {})).plat.branchMerged(PROJECT, "main", "feature/x", signal()));
    await refuses(withFetch(routed(s.fake, "/repository/compare", { commits: "none" })).plat.branchMerged(PROJECT, "main", "feature/x", signal()));
  });
  it("answers a 401 or 403 of a wrong token as a failure for each lookup, never as absence", async () => {
    const s = setup({ token: "placeholder-other-0003" });
    for (const p of [s.plat.findChange(PROJECT, "feature/x", signal()), s.plat.changeState(PROJECT, 1, signal()), s.plat.branchMerged(PROJECT, "main", "feature/x", signal())]) {
      expect((await reasonOf(p)).message).toBe("GitLab answered 401");
    }
  });
  it("sends no request for a bad id or repository, and for a missing token", async () => {
    const s = setup();
    await reasonOf(s.plat.changeState(PROJECT, 0, signal()));
    await reasonOf(s.plat.changeState("nope", 1, signal()));
    await reasonOf(s.plat.branchMerged(PROJECT, "", "feature/x", signal()));
    expect(s.fake.requests).toHaveLength(0);
    const none = setup({}, () => undefined);
    await reasonOf(none.plat.findChange(PROJECT, "feature/x", signal()));
    expect(none.fake.requests).toHaveLength(0);
  });
});

describe("malformed successful answers are refused", () => {
  const refuses = async (p: Promise<unknown>) => expect((await reasonOf(p)).message).toBe(NOT_VALID);
  it("work source answers", async () => {
    await refuses(withFetch((async () => json({})) as never).src.listOpen("factory", 5, signal()));
    await refuses(withFetch((async () => json([{ title: "x", labels: [], state: "opened" }])) as never).src.listOpen("factory", 5, signal()));
    await refuses(withFetch((async () => json([{ iid: 1, title: "x", labels: [], state: "weird" }])) as never).src.listOpen("factory", 5, signal()));
    await refuses(withFetch((async () => json({ iid: 1 })) as never).src.isClosed(1, signal()));
    const s = setup();
    await refuses(withFetch(routed(s.fake, "/notes", {})).src.read(1, signal()));
    await refuses(withFetch(routed(s.fake, "/notes", [{ id: 1, body: "x", author: {}, created_at: "2026-01-01T00:00:00.000Z" }])).src.read(1, signal()));
  });
  it("work source write answers", async () => {
    const s = setup();
    const made = { title: "t", body: "b", statuses: [] };
    await expect(withFetch(routed(s.fake, "/issues", {})).src.create(made, signal())).rejects.toThrow(NOT_VALID);
    await expect(withFetch(routed(s.fake, "/issues", { iid: 5, title: "t", labels: [], state: "closed" })).src.create(made, signal())).rejects.toThrow(NOT_VALID);
    await expect(withFetch(routed(s.fake, "/issues/1", { iid: 1, title: "t", labels: [], state: "opened" })).src.close(1, "completed", signal())).rejects.toThrow(NOT_VALID);
    await expect(withFetch(routed(s.fake, "/issues/1", { iid: 1, title: "t", labels: [], state: "closed" })).src.reopen(1, signal())).rejects.toThrow(NOT_VALID);
  });
  it("code platform answers", async () => {
    const s = setup({ pipelines: [{ id: 1, ref: "feature/x", sha: sha(2), jobs: [] }] });
    const opened = await s.plat.openChange({ repo: PROJECT, head: "feature/x", base: "main", title: "t", body: "b" }, signal());
    await refuses(withFetch(routed(s.fake, "merge_requests", { web_url: "https://x.invalid/1" })).plat.openChange({ repo: PROJECT, head: "feature/x", base: "main", title: "t", body: "b" }, signal()));
    await refuses(withFetch(routed(s.fake, "merge_requests", { iid: 1 })).plat.openChange({ repo: PROJECT, head: "feature/x", base: "main", title: "t", body: "b" }, signal()));
    await refuses(withFetch(routed(s.fake, "/pipelines?", [{ ref: "x" }])).plat.checks(PROJECT, "feature/x", signal()));
    await refuses(withFetch(routed(s.fake, "/approvals", {})).plat.reviews(PROJECT, opened.id, signal()));
    await refuses(withFetch(routed(s.fake, "/notes", {})).plat.comment(PROJECT, opened.id, "x", signal()));
  });
});
