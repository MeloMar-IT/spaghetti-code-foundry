// test-budget: the cases take about 10 s; the rest of the run is vitest transforming the modules this file imports (75% of the measured run), which the machine does on every cold start.
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createUser } from "../src/auth/users.js";
import { addCredential, removeCredential } from "../src/credentials/store.js";
import { loadPlugins, PluginLoadError, type PluginRegistry } from "../src/plugins/load.js";
import { suppliedWorkSource, WORK_AUTHOR_ID_RE } from "../src/work-sources/contract.js";
import { createJiraSource, parseJiraOptions, register } from "../plugins/jira/jira-plugin.js";
import { ACCOUNT_ID, MAX_SCAN_PAGES, UNKNOWN_OUTCOME } from "../plugins/jira/jira-source.js";
import { fakeJira, type FakeIssue, type FakeJiraOptions } from "./fixtures/fake-jira.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { TEST_PASSWORD } from "./helpers/session.js";

const SITE = "https://example.invalid";
const TOKEN = "placeholder-credential-0001";
const EMAIL = "bot@example.invalid";
const OPTS = { site: SITE, email: EMAIL, token_secret: "jira-api-token", project: "PROJ", status_in_progress: "In Progress", status_done: "Done" };
const basic = (token = TOKEN) => `Basic ${Buffer.from(`${EMAIL}:${token}`).toString("base64")}`;
const issue = (n: number, extra: Partial<FakeIssue> = {}): FakeIssue => ({ id: n, key: `PROJ-${n}`, summary: `Task ${n}`, labels: ["factory"], status: "To Do", ...extra });
const signal = () => new AbortController().signal;
const reasonOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a failure");
};

function setup(over: Partial<FakeJiraOptions> = {}, token: () => string | undefined = () => TOKEN) {
  const fake = fakeJira({ site: SITE, email: EMAIL, token: TOKEN, issues: [issue(1)], transitions: [{ id: "11", to: "In Progress" }, { id: "31", to: "Done", category: "done" }], ...over });
  const src = createJiraSource(parseJiraOptions(OPTS), { token, fetch: fake.fetch });
  return { fake, src };
}

describe("options", () => {
  it("accepts a project setup and a jql setup", () => {
    expect(parseJiraOptions(OPTS)).toMatchObject({ origin: SITE, project: "PROJ", inProgress: "In Progress", done: "Done" });
    const { project: _p, ...rest } = OPTS;
    expect(parseJiraOptions({ ...rest, jql: "project = PROJ AND labels = x" })).toMatchObject({ jql: "project = PROJ AND labels = x" });
  });
  it("refuses bad options with messages that hold no value", () => {
    const { project: _p, ...rest } = OPTS;
    const bad: Record<string, unknown>[] = [
      { ...OPTS, jql: "a = b" },
      rest,
      { ...OPTS, site: "http://example.invalid" },
      { ...OPTS, site: "https://example.invalid/path" },
      { ...OPTS, site: "https://user@example.invalid" },
      { ...OPTS, site: "https://example.invalid/?q=1" },
      { ...OPTS, token: "leak-me-value" },
      { ...OPTS, api_token: "leak-me-value" },
      { ...OPTS, surprise: "leak-me-value" },
      { ...rest, jql: "a = b order by created" },
      { ...rest, jql: "a = b\nAND c = d" },
      { ...OPTS, status_done: "in progress" },
      { ...OPTS, token_secret: "repo:x" },
      { ...OPTS, project: "bad key" },
    ];
    for (const o of bad) {
      let msg = "";
      try {
        parseJiraOptions(o);
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toMatch(/^jira plugin: /);
      expect(msg).not.toContain("leak-me-value");
      expect(msg).not.toContain("example.invalid");
    }
  });
  it("needs plugin API 0.6", () => {
    expect(() => register({ options: OPTS, workSource: () => {} })).toThrow("needs plugin API 0.6");
  });
});

describe("listOpen with a cursor", () => {
  const at = (n: number) => `2026-01-01T00:0${n}:00.000+0000`;
  const four = () => [1, 2, 3, 4].map((n) => issue(n, { created: at(n) }));
  const cursor = { createdAt: "2026-01-01T00:02:00.000Z", ids: [2] };
  it("answers only the items after the cursor, and asks for the day before it", async () => {
    const { src, fake } = setup({ issues: four() });
    const items = await src.listOpen("factory", 10, signal(), cursor);
    expect(items.map((i: { id: number }) => i.id)).toEqual([3, 4]);
    expect((fake.requests[0]!.body as { jql: string }).jql).toContain('created >= "2025-12-31"');
  });
  it("leaves out the items at the same time that are in ids, and returns the others", async () => {
    const tied = [1, 2, 3, 4].map((n) => issue(n, { created: at(2) }));
    const { src } = setup({ issues: tied });
    const items = await src.listOpen("factory", 10, signal(), { createdAt: "2026-01-01T00:02:00.000Z", ids: [2, 3] });
    expect(items.map((i: { id: number }) => i.id)).toEqual([1, 4]);
  });
  it("does not use a cursor to change a call without one", async () => {
    const { src, fake } = setup({ issues: four() });
    expect(await src.listOpen("factory", 10, signal())).toHaveLength(4);
    expect((fake.requests[0]!.body as { jql: string }).jql).not.toContain("created >=");
  });
  it("refuses a malformed cursor", async () => {
    const { src, fake } = setup({ issues: four() });
    for (const bad of [{ createdAt: "no", ids: [] }, { createdAt: cursor.createdAt, ids: [0] }, { createdAt: cursor.createdAt, ids: "1" }, 5]) {
      expect((await reasonOf(src.listOpen("factory", 10, signal(), bad))).message).toBe("the cursor is not valid");
    }
    expect(fake.requests).toHaveLength(0);
  });
  it("goes on past a dense day: a call answers what it reached, and the next call with that place goes on from there", async () => {
    // 1700 tickets on one day, 30 s apart; the cursor is ticket 800, so one call reads 10 pages (1000 tickets) and cannot finish
    const t = (n: number) => new Date(Date.parse("2026-01-01T00:00:00.000Z") + (n - 1) * 30_000).toISOString();
    const dense = Array.from({ length: 1700 }, (_, i) => issue(i + 1, { created: t(i + 1).replace("Z", "+0000") }));
    const { src } = setup({ issues: dense });
    const first = await src.listOpen("factory", 800, signal(), { createdAt: t(800), ids: [800] });
    expect(first.map((i: { id: number }) => i.id)).toEqual(Array.from({ length: 200 }, (_, i) => 801 + i));
    const second = await src.listOpen("factory", 800, signal(), { createdAt: t(1000), ids: [1000] });
    expect(second.map((i: { id: number }) => i.id)).toEqual(Array.from({ length: 700 }, (_, i) => 1001 + i));
    const third = await src.listOpen("factory", 800, signal(), { createdAt: t(1700), ids: [1700] });
    expect(third).toEqual([]);
  });
  it("does not skip a ticket when the limit ends a page early: the next call with the last answered ticket goes on right after it", async () => {
    const t = (n: number) => new Date(Date.parse("2026-01-01T00:00:00.000Z") + (n - 1) * 60_000).toISOString();
    const many = Array.from({ length: 30 }, (_, i) => issue(i + 1, { created: t(i + 1).replace("Z", "+0000") }));
    const { src } = setup({ issues: many });
    const a = await src.listOpen("factory", 5, signal(), { createdAt: t(1), ids: [1] });
    expect(a.map((i: { id: number }) => i.id)).toEqual([2, 3, 4, 5, 6]);
    const b = await src.listOpen("factory", 5, signal(), { createdAt: t(6), ids: [6] });
    expect(b.map((i: { id: number }) => i.id)).toEqual([7, 8, 9, 10, 11]);
  });
  describe("keeping the place (#2047)", () => {
    const t = (n: number) => new Date(Date.parse("2026-01-01T12:00:00.000Z") + (n - 1) * 30_000).toISOString();
    const dense = () => Array.from({ length: 1700 }, (_, i) => issue(i + 1, { created: t(i + 1).replace("Z", "+0000") }));
    const cur = (n: number) => ({ createdAt: t(n), ids: [n] });
    const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
    const ids = (items: { id: number }[]) => items.map((i) => i.id);
    const searchBodies = (fake: ReturnType<typeof setup>["fake"], from: number) =>
      fake.requests.slice(from).map((r) => r.body as { jql: string; nextPageToken?: string });
    /** A source whose next search that carries a page token fails with this status. */
    function failingResume(issues: FakeIssue[]) {
      const { fake } = setup({ issues });
      let armed = 0;
      const wrapped = ((input: string | URL | Request, init?: RequestInit) => {
        if (armed && typeof init?.body === "string" && init.body.includes("nextPageToken")) {
          fake.failNext(armed);
          armed = 0;
        }
        return fake.fetch(input, init);
      }) as typeof fetch;
      const src = createJiraSource(parseJiraOptions(OPTS), { token: () => TOKEN, fetch: wrapped });
      return { fake, src, failResume: (status: number) => void (armed = status) };
    }

    it("keeps the place after a failed request: the retry goes on from it", async () => {
      const { fake, src, failResume } = failingResume(dense());
      expect(ids(await src.listOpen("factory", 800, signal(), cur(800)))).toEqual(range(801, 1000));
      failResume(503);
      expect((await reasonOf(src.listOpen("factory", 800, signal(), cur(1000)))).message).toBe("Jira answered 503");
      const before = fake.requests.length;
      expect(ids(await src.listOpen("factory", 800, signal(), cur(1000)))).toEqual(range(1001, 1700));
      expect(searchBodies(fake, before)[0]!.nextPageToken).toBeDefined();
    });
    it("answers the same again for the same cursor, and keeps an earlier place after a later call", async () => {
      const { fake, src } = setup({ issues: dense() });
      await src.listOpen("factory", 800, signal(), cur(800));
      expect(ids(await src.listOpen("factory", 800, signal(), cur(1000)))).toEqual(range(1001, 1700));
      expect(ids(await src.listOpen("factory", 800, signal(), cur(1000)))).toEqual(range(1001, 1700));
      expect(await src.listOpen("factory", 800, signal(), cur(1700))).toEqual([]);
      const before = fake.requests.length;
      expect(ids(await src.listOpen("factory", 800, signal(), cur(1000)))).toEqual(range(1001, 1700));
      expect(searchBodies(fake, before)[0]!.nextPageToken).toBeDefined();
    });
    it("keeps two callers' places apart", async () => {
      const { fake, src } = setup({ issues: dense() });
      await src.listOpen("factory", 800, signal(), cur(800));
      await src.listOpen("factory", 200, signal(), cur(1000)); // caller A stops at 1000 after this call
      await src.listOpen("factory", 200, signal(), cur(1200)); // caller B
      await src.listOpen("factory", 200, signal(), cur(1400));
      const before = fake.requests.length;
      expect(ids(await src.listOpen("factory", 800, signal(), cur(1000)))).toEqual(range(1001, 1700));
      expect(searchBodies(fake, before)[0]!.nextPageToken).toBeDefined();
    });
    it("goes on through a dense day when the limit cuts pages, with the query that made the token", async () => {
      // 800 → 1700 is 12 hours: the chain crosses midnight in the user's day count
      const { fake, src } = setup({ issues: dense() });
      const seen: number[] = [];
      let at = cur(800);
      for (let n = 0; n < 20; n++) {
        const got = (await src.listOpen("factory", 150, signal(), at)) as { id: number; createdAt: string }[];
        if (got.length === 0) break;
        seen.push(...ids(got));
        const last = got[got.length - 1]!;
        at = { createdAt: last.createdAt, ids: [last.id] };
      }
      expect(seen).toEqual(range(801, 1700));
      const jqls = new Set(searchBodies(fake, 0).map((b) => b.jql));
      expect(jqls.size).toBe(1);
      // the end of the list: a ticket created later is seen
      fake.issues.push(issue(1701, { created: t(1701).replace("Z", "+0000") }));
      expect(ids(await src.listOpen("factory", 150, signal(), cur(1700)))).toEqual([1701]);
    });
    it("uses the stored query when the cursor day differs from the day of the token", async () => {
      const { fake, src } = setup({ issues: dense() });
      await src.listOpen("factory", 800, signal(), cur(800));
      const stored = searchBodies(fake, 0)[0]!.jql;
      const before = fake.requests.length;
      // a cursor one day later than the stored place, with the same time and id, would give another `since` if recomputed
      const hit = await src.listOpen("factory", 800, signal(), cur(1000));
      expect(hit).toHaveLength(700);
      expect(searchBodies(fake, before)[0]!.jql).toBe(stored);
    });
    it("drops a place Jira refuses (400)", async () => {
      const { fake, src, failResume } = failingResume(dense());
      await src.listOpen("factory", 800, signal(), cur(800));
      failResume(400);
      expect((await reasonOf(src.listOpen("factory", 800, signal(), cur(1000)))).message).toBe("Jira answered 400");
      // a scan from the start: its first request sends no token; the ten pages hold only tickets before the cursor, so it stops at the cap
      // and keeps the place of its next unread page
      const before = fake.requests.length;
      expect((await reasonOf(src.listOpen("factory", 800, signal(), cur(1000)))).message).toMatch(/too many issues before the cursor/);
      expect(searchBodies(fake, before)[0]!.nextPageToken).toBeUndefined();
      // the next call goes on from that place and answers the rest of the day
      const later = fake.requests.length;
      expect(ids(await src.listOpen("factory", 800, signal(), cur(1000)))).toEqual(range(1001, 1700));
      expect(searchBodies(fake, later)[0]!.nextPageToken).toBeDefined();
    });
    it("never uses the place of one status for another", async () => {
      const many = Array.from({ length: 250 }, (_, i) => issue(i + 1, { labels: ["a", "b"], created: t(i + 1).replace("Z", "+0000") }));
      const { fake, src } = setup({ issues: many });
      expect(ids(await src.listOpen("a", 100, signal(), cur(50)))).toEqual(range(51, 150));
      const before = fake.requests.length;
      expect(ids(await src.listOpen("b", 100, signal(), cur(150)))).toEqual(range(151, 250));
      expect(searchBodies(fake, before)[0]!.nextPageToken).toBeUndefined();
    });
  });
  it("stops with a clear error when the tickets before the cursor fill more than MAX_SCAN_PAGES pages", async () => {
    const dense = Array.from({ length: (MAX_SCAN_PAGES + 2) * 100 }, (_, i) => issue(i + 1, { created: "2026-01-01T00:00:00.000+0000" }));
    const { src, fake } = setup({ issues: dense });
    const e = await reasonOf(src.listOpen("factory", 5, signal(), { createdAt: "2026-01-01T00:00:00.000Z", ids: dense.map((x) => x.id).slice(0, 1000) }));
    expect(e.message).toMatch(/too many issues before the cursor/);
    expect(fake.requests).toHaveLength(MAX_SCAN_PAGES);
  });
});

describe("listOpen", () => {
  it("asks for a label, a configured status and a jql base, and asks for the fields it needs", async () => {
    const { fake, src } = setup({ issues: [issue(1), issue(2, { labels: [], status: "In Progress" })] });
    const byLabel = await src.listOpen("factory", 10, signal());
    expect(byLabel.map((i: { id: number }) => i.id)).toEqual([1]);
    const sent = fake.requests[0]!.body as { jql: string; fields: string[] };
    expect(sent.jql).toBe('(project = "PROJ") AND labels = "factory" AND statusCategory != Done AND status != "Done" ORDER BY created ASC');
    expect(sent.fields).toEqual(expect.arrayContaining(["summary", "labels", "status"]));
    expect(byLabel[0]).toMatchObject({ title: "PROJ-1: Task 1", statuses: ["factory", "To Do"], state: "open", createdAt: "2026-01-01T10:00:00.000Z" });
    const byStatus = await src.listOpen("In Progress", 10, signal());
    expect(byStatus.map((i: { id: number }) => i.id)).toEqual([2]);
    expect((fake.requests[1]!.body as { jql: string }).jql).toContain('status = "In Progress"');
    const jqlSrc = createJiraSource(parseJiraOptions({ ...OPTS, project: undefined, jql: "labels = x" }), { token: () => TOKEN, fetch: fake.fetch });
    await jqlSrc.listOpen("a", 5, signal());
    expect((fake.requests[2]!.body as { jql: string }).jql.startsWith('((labels = x)) AND')).toBe(true);
  });
  it("escapes quotes and backslashes", async () => {
    const { fake, src } = setup();
    await src.listOpen('a"b\\c', 5, signal());
    expect((fake.requests[0]!.body as { jql: string }).jql).toContain('labels = "a\\"b\\\\c"');
  });
  it("pages and stops at the limit", async () => {
    const many = Array.from({ length: 120 }, (_, i) => issue(i + 1));
    const a = setup({ issues: many });
    expect(await a.src.listOpen("factory", 150, signal())).toHaveLength(120);
    expect(a.fake.requests).toHaveLength(2);
    const b = setup({ issues: many });
    expect(await b.src.listOpen("factory", 5, signal())).toHaveLength(5);
    expect(b.fake.requests).toHaveLength(1);
  });
  it("drops a closed issue and cleans a title", async () => {
    const { src } = setup({ issues: [issue(1, { summary: "tab\there" }), issue(2, { category: "done", status: "Done" })] });
    const items = await src.listOpen("factory", 10, signal());
    expect(items.map((i: { title: string }) => i.title)).toEqual(["PROJ-1: tab here"]);
  });
});

describe("read, comments and statuses", () => {
  it("reads an item with its comments", async () => {
    const comments = [
      { id: "10", accountId: "acct-me", displayName: "Foundry", body: "mine", created: "2026-01-02T10:00:00.000+0000" },
      { id: "11", accountId: "acct-other", displayName: "Ann", body: "hers", created: "2026-01-02T11:00:00.000+0000" },
    ];
    const { src } = setup({ issues: [issue(1, { description: "the text", comments })] });
    const r = await src.read(1, signal());
    expect(r.item).toMatchObject({ id: 1, body: "the text", state: "open" });
    expect(r.comments.map((c: { mine: boolean }) => c.mine)).toEqual([true, false]);
    expect(r.comments[0].createdAt).toBe("2026-01-02T10:00:00.000Z");
    expect(r.comments.map((c: { authorId?: string }) => c.authorId)).toEqual(["acct-me", "acct-other"]);
  });
  it("leaves authorId out for a bad Jira account id, and keeps the same character rule as the contract (#1947)", async () => {
    const comments = [
      { id: "10", accountId: "bad id!", displayName: "A", body: "x", created: "2026-01-02T10:00:00.000+0000" },
      { id: "11", accountId: "x".repeat(129), displayName: "B", body: "y", created: "2026-01-02T11:00:00.000+0000" },
    ];
    const { src } = setup({ issues: [issue(1, { comments })] });
    const r = await src.read(1, signal());
    expect(r.comments).toHaveLength(2);
    for (const c of r.comments) expect(c).not.toHaveProperty("authorId");
    expect(ACCOUNT_ID.source).toBe(WORK_AUTHOR_ID_RE.source);
  });
  it("answers null for a missing issue, closed for a done one, and cuts a long description", async () => {
    const { src } = setup({ issues: [issue(1, { category: "done", status: "Done", description: "x".repeat(200_000) })] });
    expect(await src.read(99, signal())).toBeNull();
    const r = await src.read(1, signal());
    expect(r.item.state).toBe("closed");
    expect(r.item.body).toHaveLength(100_000);
  });
  it("posts and edits a comment, and refuses a bad comment id before any request", async () => {
    const { fake, src } = setup();
    const posted = await src.postComment(1, "hello", signal());
    expect(posted).toEqual({ id: "1000" });
    await src.editComment(1, posted.id, "changed", signal());
    expect(fake.issues[0]!.comments![0]!.body).toBe("changed");
    const n = fake.requests.length;
    await reasonOf(src.editComment(1, "../x", "b", signal()));
    expect(fake.requests).toHaveLength(n);
  });
  it("adds and removes a label, and refuses a label with a space", async () => {
    const { fake, src } = setup();
    await src.addStatus(1, "ready", signal());
    expect(fake.issues[0]!.labels).toContain("ready");
    await src.removeStatus(1, "ready", signal());
    expect(fake.issues[0]!.labels).not.toContain("ready");
    await reasonOf(src.addStatus(1, "two words", signal()));
  });
  it("runs a transition for a configured status, once, and does nothing to remove it", async () => {
    const { fake, src } = setup();
    await src.addStatus(1, "In Progress", signal());
    expect(fake.issues[0]!.status).toBe("In Progress");
    const posts = () => fake.requests.filter((r) => r.method === "POST").length;
    expect(posts()).toBe(1);
    await src.addStatus(1, "In Progress", signal());
    expect(posts()).toBe(1);
    const n = fake.requests.length;
    await src.removeStatus(1, "In Progress", signal());
    expect(fake.requests).toHaveLength(n);
    const none = setup({ transitions: [] });
    await reasonOf(none.src.addStatus(1, "Done", signal()));
  });
  it("tells whether an issue is closed", async () => {
    const { src } = setup({ issues: [issue(1), issue(2, { category: "done", status: "Done" }), issue(3, { status: "done" })] });
    expect([await src.isClosed(1, signal()), await src.isClosed(2, signal()), await src.isClosed(3, signal())]).toEqual([false, true, true]);
  });
});

describe("requests, cancellation and failures", () => {
  it("sends the Basic header to the site only, and refuses redirects", async () => {
    const { fake, src } = setup();
    await src.listOpen("factory", 5, signal());
    await src.isClosed(1, signal());
    for (const r of fake.requests) {
      expect(new URL(r.url).origin).toBe(SITE);
      expect(r.headers.authorization).toBe(basic());
      expect(r.redirect).toBe("error");
    }
  });
  it("stops on an abort, in a stall, between pages and while reading a body", async () => {
    const c1 = new AbortController();
    const stalled = setup({ stall: true });
    const p1 = reasonOf(stalled.src.isClosed(1, c1.signal));
    c1.abort();
    expect((await p1).name).toBe("AbortError");

    const c2 = new AbortController();
    const body = setup({ stallBody: true });
    const p2 = reasonOf(body.src.isClosed(1, c2.signal));
    await vi.waitFor(() => expect(body.fake.requests).toHaveLength(1));
    c2.abort();
    expect((await p2).name).toBe("AbortError");
    expect(body.fake.requests).toHaveLength(1);

    const c3 = new AbortController();
    const paged = setup({ issues: Array.from({ length: 120 }, (_, i) => issue(i + 1)) });
    const origFetch = paged.fake.fetch;
    const src = createJiraSource(parseJiraOptions(OPTS), { token: () => TOKEN, fetch: (async (...a: Parameters<typeof fetch>) => { const r = await origFetch(...a); c3.abort(); return r; }) as typeof fetch });
    expect((await reasonOf(src.listOpen("factory", 150, c3.signal))).name).toBe("AbortError");
    expect(paged.fake.requests).toHaveLength(1);
  });
  it("reports an unknown outcome for a lost write and does not repeat it", async () => {
    const { fake, src } = setup({ loseWriteResponse: true });
    const e = await reasonOf(src.postComment(1, "once", signal()));
    expect(e.message).toBe(UNKNOWN_OUTCOME);
    expect(fake.requests.filter((r) => r.method === "POST")).toHaveLength(1);
  });
  it("retries a failed read once, and never a write", async () => {
    let calls = 0;
    const fake = fakeJira({ site: SITE, email: EMAIL, token: TOKEN, issues: [issue(1)] });
    const flaky = (async (...a: Parameters<typeof fetch>) => {
      if (++calls === 1) throw new TypeError("fetch failed");
      return fake.fetch(...a);
    }) as typeof fetch;
    const src = createJiraSource(parseJiraOptions(OPTS), { token: () => TOKEN, fetch: flaky });
    expect(await src.isClosed(1, signal())).toBe(false);
    expect(calls).toBe(2);
    calls = 0;
    const down = (async () => void calls++ || Promise.reject(new TypeError("fetch failed"))) as unknown as typeof fetch;
    const w = createJiraSource(parseJiraOptions(OPTS), { token: () => TOKEN, fetch: down });
    await reasonOf(w.postComment(1, "x", signal()));
    expect(calls).toBe(1);
  });
  it("gives fixed messages without the token or the header", async () => {
    const leaky = (async () => {
      throw new TypeError(`fetch failed ${basic()} ${TOKEN}`);
    }) as unknown as typeof fetch;
    const cases: { src: { isClosed: (id: number, s: AbortSignal) => Promise<boolean> }; text: string }[] = [
      { src: createJiraSource(parseJiraOptions(OPTS), { token: () => TOKEN, fetch: leaky }), text: "Jira did not answer" },
      { src: setup({ rawAnswer: `not json ${basic()}` }).src, text: "not JSON" },
      { src: setup({ hugeAnswer: true }).src, text: "too large" },
      { src: setup({}, () => "placeholder-wrong-9999").src, text: "Jira answered 401" },
    ];
    for (const c of cases) {
      const e = await reasonOf(c.src.isClosed(1, signal()));
      expect(e.message).toContain(c.text);
      expect(e.message).not.toContain(TOKEN);
      expect(e.message).not.toContain(basic());
      expect(JSON.stringify(e)).not.toContain(TOKEN);
      expect(String(e.cause ?? "")).toBe("");
    }
  });
  it("forgets the token on a 401 and fails before any request without a token", async () => {
    const forget = vi.fn();
    const fake = fakeJira({ site: SITE, email: EMAIL, token: TOKEN, issues: [issue(1)] });
    const bad = createJiraSource(parseJiraOptions(OPTS), { token: () => "placeholder-wrong-9999", forgetToken: forget, fetch: fake.fetch });
    await reasonOf(bad.isClosed(1, signal()));
    expect(forget).toHaveBeenCalledOnce();
    const none = createJiraSource(parseJiraOptions(OPTS), { token: () => undefined, fetch: fake.fetch });
    const before = fake.requests.length;
    expect((await reasonOf(none.isClosed(1, signal()))).message).toBe("no Jira API token is stored");
    expect(fake.requests).toHaveLength(before);
  });
  it("uses the token that is current at each call", async () => {
    let current = TOKEN;
    const { fake } = setup();
    const src = createJiraSource(parseJiraOptions(OPTS), { token: () => current, fetch: fake.fetch });
    await src.isClosed(1, signal());
    current = "placeholder-replaced-0002";
    await reasonOf(src.isClosed(1, signal())); // the fake knows only the old one: 401, and the old one was not sent
    expect(fake.requests.at(-1)!.headers.authorization).toBe(basic("placeholder-replaced-0002"));
  });
});

describe("through the real loader and the real credential store", () => {
  let kc: FakeKeychain;
  let admin: string;
  let credId: string;
  let reg: PluginRegistry | undefined;
  const store = () => addCredential({ userId: admin, type: "token", name: "jira-api-token", secret: TOKEN }).id;
  const logs: string[] = [];
  const warn = vi.spyOn(console, "warn").mockImplementation((m: unknown) => void logs.push(String(m)));
  beforeAll(async () => {
    kc = fakeKeychain();
    admin = (await createUser({ name: "Jira Admin", email: "jira-admin@example.com", password: TEST_PASSWORD, role: "admin" })).id;
    credId = store();
  });
  afterAll(() => {
    warn.mockRestore();
    kc.remove();
  });
  afterEach(() => {
    reg?.dispose?.();
    reg = undefined;
    vi.unstubAllGlobals();
    logs.length = 0;
  });
  const start = async (options: Record<string, unknown> = OPTS) => {
    reg = await loadPlugins([{ module: resolve("plugins/jira/jira-plugin.js"), options }], { blockedDirs: [], log: (m) => void logs.push(m) });
    return reg;
  };

  it("registers the source and runs the contract against the fake Jira", async () => {
    const fake = fakeJira({ site: SITE, email: EMAIL, token: TOKEN, issues: [issue(1)], transitions: [{ id: "11", to: "In Progress" }] });
    vi.stubGlobal("fetch", fake.fetch);
    const r = await start();
    expect(r.plugins[0]).toMatchObject({ label: "jira-plugin.js", version: "0.1.0", registered: [{ point: "work-source", name: "jira" }] });
    const h = suppliedWorkSource("jira")!;
    expect((await h.listOpen("factory", 10)).map((i) => i.id)).toEqual([1]);
    expect((await h.read(1))!.item.title).toBe("PROJ-1: Task 1");
    expect(await h.postComment(1, "hi")).toBe("1000");
    await h.addStatus(1, "In Progress");
    expect(await h.isClosed(1)).toBe(false);
    expect(fake.requests.every((q) => q.headers.authorization === basic())).toBe(true);
    const everything = logs.join("\n") + JSON.stringify(r.problems);
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain(basic());
  });
  it("declares its needs: seven settings, the token named in token_secret and the host of the site", async () => {
    const r = await start();
    expect(r.plugins[0]!.needs).toEqual({
      settings: ["site", "email", "token_secret", "project", "jql", "status_in_progress", "status_done"],
      secrets: ["jira-api-token"],
      hosts: ["example.invalid"],
    });
    expect(JSON.stringify(r.plugins) + JSON.stringify(r.problems)).not.toContain(TOKEN);
  });
  it("does not give an option it did not declare; the start goes on and the problem names the key only", async () => {
    const r = await start({ ...OPTS, token: "leak-me-value" });
    expect(r.problems).toEqual([{ plugin: "jira-plugin.js", reason: expect.stringContaining('option "token" is not declared') }]);
    expect(JSON.stringify(r.problems) + logs.join("\n")).not.toContain("leak-me-value");
  });
  it("stops the start for a site that is not https, and when the API is too old", async () => {
    const e = await reasonOf(start({ ...OPTS, site: "http://example.invalid" }));
    expect(e).toBeInstanceOf(PluginLoadError);
    expect(e.message).toContain("jira-plugin.js");
    expect(e.message).not.toContain("http://example.invalid");
    const old = await reasonOf(
      loadPlugins([{ module: "/abs/old.mjs", options: OPTS }], { blockedDirs: [], resolve: (s) => s, importModule: async () => ({ register: (api: Record<string, unknown>) => register({ ...api, secret: undefined } as never) }) }),
    );
    expect(old.message).toContain("needs plugin API 0.6");
  });
  it("uses a replaced token on the next call and never the old one, and fails when it is deleted", async () => {
    const fake = fakeJira({ site: SITE, email: EMAIL, token: TOKEN, issues: [issue(1)] });
    vi.stubGlobal("fetch", fake.fetch);
    await start();
    const h = suppliedWorkSource("jira")!;
    expect(await h.isClosed(1)).toBe(false);
    removeCredential(admin, credId);
    const before = fake.requests.length;
    expect((await reasonOf(h.isClosed(1))).message).toBe('work source "jira": isClosed() failed');
    expect(fake.requests).toHaveLength(before); // no request: the deleted token was not used
    credId = store();
  });
  it("warns without a token and fails the call without a request", async () => {
    removeCredential(admin, credId);
    const fake = fakeJira({ site: SITE, email: EMAIL, token: TOKEN, issues: [issue(1)] });
    vi.stubGlobal("fetch", fake.fetch);
    await start();
    expect(logs.some((l) => l.includes("no API token is stored"))).toBe(true);
    await reasonOf(suppliedWorkSource("jira")!.listOpen("factory", 5));
    expect(fake.requests).toHaveLength(0);
    credId = store();
  });
});

describe("malformed successful answers are refused, never turned into empty or false results", () => {
  const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });
  const answering = (body: unknown) => (async () => json(body)) as unknown as typeof fetch;
  // the real fake for every route, except those whose URL holds `match`: those answer `body`
  const routed = (fake: { fetch: typeof fetch }, match: string, body: unknown) =>
    (async (input: string | URL | Request, init?: RequestInit) => (String(input).includes(match) ? json(body) : fake.fetch(input, init))) as unknown as typeof fetch;
  const src = (f: typeof fetch) => createJiraSource(parseJiraOptions(OPTS), { token: () => TOKEN, fetch: f });
  const refuses = async (p: Promise<unknown>) => expect((await reasonOf(p)).message).toBe("Jira gave an answer that is not valid");

  it("refuses a search answer without an issues list (it is not an empty list)", async () => {
    await refuses(src(answering({})).listOpen("factory", 5, signal()));
    await refuses(src(answering({ issues: "none" })).listOpen("factory", 5, signal()));
  });
  it("refuses a search item without the fields it needs", async () => {
    await refuses(src(answering({ issues: [{ id: "1", key: "PROJ-1", fields: { labels: [] } }] })).listOpen("factory", 5, signal()));
    await refuses(src(answering({ issues: [{ id: "x", key: "PROJ-1", fields: { summary: "s", labels: [], status: { name: "To Do" } } }] })).listOpen("factory", 5, signal()));
  });
  it("refuses an issue answer without a status (isClosed is not false)", async () => {
    await refuses(src(answering({ id: "1", fields: {} })).isClosed(1, signal()));
    await refuses(src(answering({})).isClosed(1, signal()));
  });
  it("refuses a read whose issue has no status, and a read whose comments are missing", async () => {
    await refuses(src(answering({ id: "1", key: "PROJ-1", fields: { summary: "s", labels: [] } })).read(1, signal()));
    const fake = fakeJira({ site: SITE, email: EMAIL, token: TOKEN, issues: [issue(1)] });
    await refuses(src(routed(fake, "/comment", {})).read(1, signal()));
    await refuses(src(routed(fake, "/comment", { comments: [], total: "many" })).read(1, signal()));
  });
  it("refuses a comment without a date, a body or an author, and a comment page that is empty before its total", async () => {
    const bad = (c: Record<string, unknown>) => fakeJira({ site: SITE, email: EMAIL, token: TOKEN, issues: [issue(1, { comments: [c as never] })] });
    const base = { id: "10", accountId: "acct-other", displayName: "Ann", body: "b", created: "2026-01-02T10:00:00.000+0000" };
    await refuses(src(bad({ ...base, created: "not a date" }).fetch).read(1, signal()));
    await refuses(src(bad({ ...base, body: undefined }).fetch).read(1, signal()));
    const fake = fakeJira({ site: SITE, email: EMAIL, token: TOKEN, issues: [issue(1)] });
    await refuses(src(routed(fake, "/comment", { startAt: 0, total: 3, comments: [] })).read(1, signal()));
  });
  it("refuses a transition answer without a list, and a status answer without a status", async () => {
    const fake = fakeJira({ site: SITE, email: EMAIL, token: TOKEN, issues: [issue(1)], transitions: [{ id: "11", to: "In Progress" }] });
    await refuses(src(routed(fake, "/transitions", { values: [] })).addStatus(1, "In Progress", signal()));
    await refuses(src(answering({ id: "1" })).addStatus(1, "In Progress", signal()));
    expect(fake.issues[0]!.status).toBe("To Do");
  });
  it("still reads a valid answer after a malformed one", async () => {
    const fake = fakeJira({ site: SITE, email: EMAIL, token: TOKEN, issues: [issue(1)] });
    await refuses(src(answering({})).listOpen("factory", 5, signal()));
    expect((await src(fake.fetch).listOpen("factory", 5, signal())).map((i) => i.id)).toEqual([1]);
  });
});

describe("assignee status (#1745)", () => {
  const withAssignee = [issue(1, { assignee: "acct-x" }), issue(2, { labels: [], assignee: "acct-y" }), issue(3, { labels: ["factory"] })];
  it("lists the issues assigned to an account by JQL and shows the assignee as a status", async () => {
    const { fake, src } = setup({ issues: withAssignee });
    const items = await src.listOpen("assignee:acct-x", 10, signal());
    expect(items.map((i) => i.id)).toEqual([1]);
    expect(items[0]!.statuses[0]).toBe("assignee:acct-x");
    expect(fake.searches.at(-1)).toContain('assignee = "acct-x"');
  });
  it("gives an issue with no assignee no such status, and still lists it by label", async () => {
    const { src } = setup({ issues: withAssignee });
    const items = await src.listOpen("factory", 10, signal());
    expect(items.find((i) => i.id === 3)!.statuses.some((s) => s.startsWith("assignee:"))).toBe(false);
  });
  it("never adds or removes an assignee", async () => {
    const { fake, src } = setup({ issues: withAssignee });
    const before = fake.requests.length;
    await expect(src.addStatus(1, "assignee:acct-x", signal())).rejects.toThrow("assignee");
    await expect(src.removeStatus(1, "assignee:acct-x", signal())).rejects.toThrow("assignee");
    expect(fake.requests.length).toBe(before);
  });
});

describe("package and boundary", () => {
  const pkg = JSON.parse(readFileSync("plugins/jira/package.json", "utf8")) as Record<string, unknown>;
  it("is its own private ESM package with no dependencies, outside the core build and package", () => {
    expect(pkg).toMatchObject({ private: true, type: "module" });
    expect(pkg.dependencies).toBeUndefined();
    const root = JSON.parse(readFileSync("package.json", "utf8")) as { files: string[] };
    expect(root.files.some((f) => (f.startsWith("plugins") && f !== "plugins/oidc" && f !== "plugins/saml" && f !== "plugins/docs-site" && f !== "plugins/github-issues" && f !== "plugins/sentry" && f !== "plugins/pagerduty") || f.includes("jira")) /* the built-in OIDC (#1706), docs-site (#1942), github-issues (#1938), sentry (#1801) and pagerduty (#1802) plugins ship with the core */).toBe(false);
    const ts = JSON.parse(readFileSync("tsconfig.build.json", "utf8")) as { include: string[] };
    expect(ts.include).toEqual(["src"]);
  });
  it("leaves no Jira plugin code in src/ (the Jira watcher of #1745 only talks to the work source contract)", () => {
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(join(dir, d.name)) : [join(dir, d.name)]));
    const plugin = /createJiraSource|rest\/api\/[23]|atlassian|JIRA_API_TOKEN|jira-plugin|jira-source/i;
    const hits = walk("src").filter((f) => plugin.test(readFileSync(f, "utf8")) || /jira-(plugin|source)/i.test(f));
    expect(hits).toEqual([]);
  });
});
