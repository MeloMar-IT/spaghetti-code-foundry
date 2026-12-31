import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPlugins, type PluginRegistry } from "../src/plugins/load.js";
import { disposeWorkSources, suppliedWorkSource } from "../src/work-sources/contract.js";
import { createLinearSource, parseLinearOptions, register, needs, DEFAULT_API_URL } from "../plugins/linear/linear-plugin.mjs";
import { MAX_SCAN_PAGES } from "../plugins/linear/linear-source.mjs";
import { UNKNOWN_OUTCOME, hideToken } from "../plugins/linear/linear-client.mjs";
import { fakeLinear, fakeUuid, issueTime, type FakeLinearIssue, type FakeLinearOptions } from "./fixtures/fake-linear.js";

const TOKEN = "fake-linear-key-for-tests";
const URL_ = "https://linear.example.invalid/graphql";
const OPTS = { token_secret: "linear-key", team: "ENG", api_url: URL_ };
const USER = fakeUuid(6, 2);

afterEach(() => {
  vi.unstubAllGlobals();
  disposeWorkSources("linear-test");
});

const issue = (n: number, o: Partial<FakeLinearIssue> = {}): FakeLinearIssue => ({ number: n, title: `Task ${n}`, state: "Todo", labels: ["factory"], assignee: USER, ...o });
const sig = () => new AbortController().signal;

function setup(over: Partial<FakeLinearOptions> = {}, opts: Record<string, unknown> = OPTS, fetchOf?: (f: typeof fetch) => typeof fetch) {
  const logs: string[] = [];
  const fake = fakeLinear({ token: TOKEN, team: "ENG", issues: [issue(1), issue(2)], ...over });
  const source = createLinearSource(parseLinearOptions(opts), { token: () => TOKEN, fetch: fetchOf ? fetchOf(fake.fetch) : fake.fetch, log: (m) => void logs.push(m) });
  return { fake, source, logs };
}
/** The answer text of a request, rewritten by `fn` (for answers the fake does not make on its own). */
const rewrite = (fn: (operation: string, text: string) => string) => (inner: typeof fetch): typeof fetch => async (input, init) => {
  const res = await inner(input, init);
  const body = typeof init?.body === "string" ? init.body : "";
  const op = /"operationName":"([A-Za-z]+)"/.exec(body)?.[1] ?? "";
  return new Response(fn(op, await res.text()), { status: res.status });
};
const failFirst = (n: number, only?: (op: string) => boolean) => (inner: typeof fetch): typeof fetch => {
  let left = n;
  return async (input, init) => {
    const op = /"operationName":"([A-Za-z]+)"/.exec(typeof init?.body === "string" ? init.body : "")?.[1] ?? "";
    if (left > 0 && (only?.(op) ?? true)) {
      left--;
      throw new TypeError(`fetch failed for ${TOKEN}`);
    }
    return inner(input, init);
  };
};
const ids = (list: { id: number }[]) => list.map((i) => i.id);
const rejection = async (p: unknown): Promise<Error> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof Error) return e;
  }
  throw new Error("expected a rejection");
};

describe("parseLinearOptions", () => {
  it("accepts a minimal setup with the default address, and all options", () => {
    expect(parseLinearOptions({ token_secret: "k", team: "ENG" })).toEqual({ url: DEFAULT_API_URL, team: "ENG", tokenSecret: "k" });
    const all = parseLinearOptions({ ...OPTS, status_in_progress: "In Progress", status_done: "Done" });
    expect(all).toMatchObject({ url: URL_, inProgress: "In Progress", done: "Done" });
  });
  it("refuses each bad option with a message that holds no value", () => {
    const bad: Record<string, unknown>[] = [
      { ...OPTS, api_key: "leak-me-value" },
      { ...OPTS, token: "leak-me-value" },
      { ...OPTS, other: "leak-me-value" },
      { ...OPTS, api_url: "http://leak-me-value.example.invalid/graphql" },
      { ...OPTS, api_url: "https://user:leak-me-value@example.invalid/graphql" },
      { ...OPTS, api_url: "https://example.invalid/graphql?x=leak-me-value" },
      { ...OPTS, team: "eng" },
      { ...OPTS, team: "ABCDEFGHIJK" },
      { ...OPTS, token_secret: "repo:leak-me-value" },
      { ...OPTS, status_in_progress: "Same", status_done: "SAME" },
      { team: "ENG" },
    ];
    for (const o of bad) {
      let message = "";
      try {
        parseLinearOptions(o);
      } catch (e) {
        message = e instanceof Error ? e.message : "";
      }
      expect(message).toMatch(/^linear plugin: /);
      expect(message).not.toContain("leak-me-value");
    }
    for (const o of [null, [], "x"]) expect(() => parseLinearOptions(o)).toThrow(/^linear plugin: /);
  });
  it("register needs the secret function", () => {
    expect(() => register({ workSource: () => {}, options: OPTS })).toThrow("needs plugin API 0.8");
  });
});

describe("listOpen", () => {
  it("lists by label, with the title, the statuses and the filter", async () => {
    const { fake, source } = setup();
    const list = await source.listOpen("factory", 10, sig());
    expect(ids(list)).toEqual([1, 2]);
    expect(list[0]).toMatchObject({ title: "ENG-1: Task 1", statuses: [`assignee:${USER}`, "factory", "Todo"], state: "open" });
    const sent = fake.requests.find((r) => r.operation === "LinearIssues");
    expect(JSON.stringify(sent?.variables.filter)).toContain('"labels":{"some":{"name":{"eqIgnoreCase":"factory"}}}');
  });
  it("lists by state name with the state id, and by assignee", async () => {
    const { fake, source } = setup({ issues: [issue(1), issue(2, { state: "In Progress" }), issue(3, { assignee: fakeUuid(6, 3) })] });
    expect(ids(await source.listOpen("In Progress", 10, sig()))).toEqual([2]);
    expect(ids(await source.listOpen(`assignee:${fakeUuid(6, 3)}`, 10, sig()))).toEqual([3]);
    expect(JSON.stringify(fake.requests.filter((r) => r.operation === "LinearIssues")[0]?.variables.filter)).toContain(fakeUuid(4, 2));
  });
  it("leaves out completed and canceled issues and the status_done state", async () => {
    const { fake, source } = setup(
      { states: [{ name: "Todo", type: "unstarted" }, { name: "Shipped", type: "started" }, { name: "Done", type: "completed" }], issues: [issue(1), issue(2, { state: "Shipped" }), issue(3, { state: "Done" })] },
      { ...OPTS, status_done: "Shipped" },
    );
    expect(ids(await source.listOpen("factory", 10, sig()))).toEqual([1]);
    expect(JSON.stringify(fake.requests.find((r) => r.operation === "LinearIssues")?.variables.filter)).toContain(`"neq":"${fakeUuid(4, 2)}"`);
    expect(await source.listOpen("Shipped", 10, sig())).toEqual([]);
  });
  it("pages over 120 issues and stops at the limit", async () => {
    const many = Array.from({ length: 120 }, (_, i) => issue(i + 1));
    const { source } = setup({ issues: many });
    expect(await source.listOpen("factory", 500, sig())).toHaveLength(120);
    expect(await source.listOpen("factory", 7, sig())).toHaveLength(7);
  });
  it("fails, and never answers a part, when the scan cap is reached", async () => {
    const many = Array.from({ length: MAX_SCAN_PAGES * 100 + 1 }, (_, i) => issue(i + 1));
    const { fake, source } = setup({ issues: many });
    expect((await rejection(source.listOpen("factory", 5000, sig()))).message).toContain("too many open issues");
    expect(fake.requests.filter((r) => r.operation === "LinearIssues")).toHaveLength(MAX_SCAN_PAGES);
  });
  it("answers only the issues after a cursor, ties included", async () => {
    const t = issueTime(5);
    const { fake, source } = setup({ issues: [issue(1), issue(2, { createdAt: t }), issue(3, { createdAt: t }), issue(4, { createdAt: t }), issue(9)] });
    expect(ids(await source.listOpen("factory", 10, sig(), { createdAt: t, ids: [2, 3] }))).toEqual([4, 9]);
    expect(JSON.stringify(fake.requests.find((r) => r.operation === "LinearIssues")?.variables.filter)).toContain(`"createdAt":{"gte":"${t}"}`);
  });
  it("refuses a bad cursor without a request, and ignores a number offset", async () => {
    const { fake, source } = setup();
    for (const c of [{ createdAt: "x", ids: [] }, { createdAt: issueTime(1), ids: [0] }, { createdAt: issueTime(1), ids: "1" }]) {
      expect((await rejection(source.listOpen("factory", 5, sig(), c as never))).message).toContain("the cursor is not valid");
    }
    expect(fake.requests).toHaveLength(0);
    expect(ids(await source.listOpen("factory", 5, sig(), 1))).toEqual([1, 2]);
  });
  it("refuses a page whose dates go backwards", async () => {
    const reverse = rewrite((op, text) => {
      if (op !== "LinearIssues") return text;
      const d: unknown = JSON.parse(text);
      const nodes = typeof d === "object" && d !== null && "data" in d ? (d.data as { issues: { nodes: unknown[] } }).issues.nodes : [];
      nodes.reverse();
      return JSON.stringify(d);
    });
    const { source } = setup({}, OPTS, reverse);
    expect((await rejection(source.listOpen("factory", 5, sig()))).message).toContain("wrong order");
  });
  it("fails after exactly the cap when a dense tie hides what comes after the cursor", async () => {
    const t = issueTime(1);
    const dense = Array.from({ length: 1100 }, (_, i) => issue(i + 1, { createdAt: t }));
    const { fake, source } = setup({ issues: dense });
    const cursor = { createdAt: t, ids: Array.from({ length: 1000 }, (_, i) => i + 1) };
    expect((await rejection(source.listOpen("factory", 50, sig(), cursor))).message).toContain("too many issues before the cursor");
    expect(fake.requests.filter((r) => r.operation === "LinearIssues")).toHaveLength(MAX_SCAN_PAGES);
  });
});

describe("read", () => {
  const comments = [
    { body: "second", createdAt: "2026-02-02T10:00:00.000Z", user: USER, userName: "Ann" },
    { body: "first", createdAt: "2026-02-01T10:00:00.000Z", user: fakeUuid(6, 1), userName: "Me" },
    { body: "bot", createdAt: "2026-02-03T10:00:00.000Z", botName: "Deploy bot" },
  ];
  it("answers the comments oldest first with mine and authorId", async () => {
    const { source } = setup({ issues: [issue(1, { comments, description: "the body" })] });
    const got = await source.read(1, sig());
    expect(got?.item).toMatchObject({ id: 1, title: "ENG-1: Task 1", body: "the body" });
    expect(got?.comments.map((c) => c.body)).toEqual(["first", "second", "bot"]);
    expect(got?.comments.map((c) => c.mine)).toEqual([true, false, false]);
    expect(got?.comments[1]).toMatchObject({ author: "Ann", authorId: USER });
    expect(got?.comments[2]).toMatchObject({ author: "Deploy bot" });
    expect(got?.comments[2]).not.toHaveProperty("authorId");
  });
  it("pages more than 100 comments, answers null for a missing issue and cuts a long description", async () => {
    const many = Array.from({ length: 130 }, (_, i) => ({ body: `c${i}`, createdAt: new Date(Date.UTC(2026, 1, 1) + i * 1000).toISOString(), user: USER }));
    const { fake, source } = setup({ issues: [issue(1, { comments: many, description: "x".repeat(200_000) })] });
    const got = await source.read(1, sig());
    expect(got?.comments).toHaveLength(130);
    expect(got?.comments[0]?.body).toBe("c0");
    expect(got?.item.body).toHaveLength(100_000);
    expect(fake.requests.filter((r) => r.operation === "LinearComments")).toHaveLength(2);
    expect(await source.read(99, sig())).toBeNull();
  });
  it("reads an archived completed issue, which stays closed after archival", async () => {
    const { fake, source } = setup({ issues: [issue(1, { state: "Done", archived: true })] });
    expect((await source.read(1, sig()))?.item.state).toBe("closed");
    expect(await source.isClosed(1, sig())).toBe(true);
    const lookups = fake.requests.filter((r) => r.operation === "LinearIssueLookup");
    expect(lookups.length).toBeGreaterThan(0);
    expect(lookups.every((r) => r.query.includes("includeArchived: true"))).toBe(true);
  });
  it("keeps the assignee and the state when a long label list is cut to 100 statuses", async () => {
    const labels = Array.from({ length: 99 }, (_, i) => `label-${i}`);
    const { source } = setup({ issues: [issue(1, { state: "In Progress", labels })] });
    const got = await source.read(1, sig());
    expect(got?.item.statuses).toHaveLength(100);
    expect(got?.item.statuses).toEqual(expect.arrayContaining([`assignee:${USER}`, "In Progress"]));
  });
  it("hides the key in every returned text", async () => {
    const { source } = setup({ issues: [issue(1, { title: `t ${TOKEN}`, description: `d ${TOKEN}`, labels: [`l-${TOKEN}`], comments: [{ body: `c ${TOKEN}`, createdAt: "2026-02-01T10:00:00.000Z", user: USER, userName: TOKEN }] })] });
    const got = await source.read(1, sig());
    expect(JSON.stringify(got)).not.toContain(TOKEN);
    expect(got?.comments[0]?.body).toBe("c [redacted]");
    expect(hideToken(`a ${encodeURIComponent(`${TOKEN}/x`)}`, `${TOKEN}/x`)).toBe("a [redacted]");
  });
});

describe("writes", () => {
  it("postComment answers the new id and editComment changes the body", async () => {
    const { fake, source } = setup();
    const r = await source.postComment(1, "hello", sig());
    const id = (r as { id: string }).id;
    expect(fake.issues[0]?.comments?.[0]).toMatchObject({ id, body: "hello" });
    await source.editComment(1, id, "changed", sig());
    expect(fake.issues[0]?.comments?.[0]?.body).toBe("changed");
  });
  it("editComment makes no request for a bad id and refuses a comment of another issue", async () => {
    const { fake, source } = setup({ issues: [issue(1), issue(2, { comments: [{ body: "x", createdAt: "2026-02-01T10:00:00.000Z" }] })] });
    expect((await rejection(Promise.resolve(source.editComment(1, "12", "b", sig())))).message).toContain("not a Linear comment id");
    expect(fake.requests).toHaveLength(0);
    const other = fake.issues[1]?.comments?.[0]?.id ?? "";
    expect((await rejection(Promise.resolve(source.editComment(1, other, "b", sig())))).message).toContain("not on that issue");
    expect(fake.writes()).toHaveLength(0);
  });
  it("addStatus moves the issue to a state with one write, and a second call writes nothing", async () => {
    const { fake, source } = setup();
    await source.addStatus(1, "in progress", sig());
    expect(fake.issues[0]?.state).toBe("In Progress");
    await source.addStatus(1, "In Progress", sig());
    expect(fake.writes().map((w) => w.operation)).toEqual(["LinearIssueUpdate"]);
  });
  it("addStatus makes a team label, reuses a workspace label, and does not repeat itself", async () => {
    const { fake, source } = setup({ labels: [{ name: "shared", scope: "workspace" }, { name: "away", scope: "other-team" }] });
    await source.addStatus(1, "factory-test", sig());
    await source.addStatus(1, "factory-test", sig());
    await source.addStatus(1, "shared", sig());
    await source.addStatus(1, "away", sig());
    expect(fake.issues[0]?.labels).toEqual(["factory", "factory-test", "shared", "away"]);
    expect(fake.writes().map((w) => w.operation)).toEqual(["LinearLabelCreate", "LinearIssueAddLabel", "LinearIssueAddLabel", "LinearLabelCreate", "LinearIssueAddLabel"]);
  });
  it("removeStatus removes a label by a lookup, leaves a state alone and refuses an assignee", async () => {
    const { fake, source } = setup({ issues: [issue(1, { labels: Array.from({ length: 150 }, (_, i) => `l${i}`).concat("factory") })] });
    await source.removeStatus(1, "factory", sig());
    expect(fake.issues[0]?.labels).not.toContain("factory");
    expect(fake.issues[0]?.labels).toHaveLength(150);
    const writes = fake.writes().length;
    await source.removeStatus(1, "Todo", sig());
    await source.removeStatus(1, "gone", sig());
    expect(fake.writes()).toHaveLength(writes);
    expect((await rejection(Promise.resolve(source.removeStatus(1, `assignee:${USER}`, sig())))).message).toContain("assignee");
    expect((await rejection(Promise.resolve(source.addStatus(1, `assignee:${USER}`, sig())))).message).toContain("assignee");
  });
  it("fails a label lookup that reaches its cap instead of creating a second label", async () => {
    const same = Array.from({ length: 15 }, () => ({ name: "dup", scope: "other-team" as const }));
    const { fake, source } = setup({ labels: same, pageLimit: 1 });
    expect((await rejection(Promise.resolve(source.addStatus(1, "dup", sig())))).message).toContain("too many labels");
    expect(fake.writes()).toHaveLength(0);
  });
  it("isClosed is true for completed, canceled and the status_done state", async () => {
    const { source } = setup(
      { states: [{ name: "Todo", type: "unstarted" }, { name: "Shipped", type: "started" }, { name: "Done", type: "completed" }, { name: "Canceled", type: "canceled" }], issues: [issue(1), issue(2, { state: "Shipped" }), issue(3, { state: "Done" }), issue(4, { state: "Canceled" })] },
      { ...OPTS, status_done: "Shipped" },
    );
    expect([await source.isClosed(1, sig()), await source.isClosed(2, sig()), await source.isClosed(3, sig()), await source.isClosed(4, sig())]).toEqual([false, true, true, true]);
    expect((await rejection(Promise.resolve(source.isClosed(9, sig())))).message).toContain("no issue");
  });
  it("warns once, with the option key only, when a configured state does not exist", async () => {
    const { source, logs } = setup({}, { ...OPTS, status_in_progress: "Doing" });
    await source.listOpen("factory", 5, sig());
    await source.listOpen("factory", 5, sig());
    expect(logs).toEqual(["linear plugin: status_in_progress names no workflow state of the team"]);
  });
});

describe("failures", () => {
  it("a lost answer to a write gives the outcome-unknown error once, logged without the key, and is not repeated", async () => {
    const { fake, source, logs } = setup({ loseWriteResponse: true });
    const e = await rejection(Promise.resolve(source.postComment(1, "hi", sig())));
    expect(e.message).toBe(UNKNOWN_OUTCOME);
    expect(fake.issues[0]?.comments).toHaveLength(1);
    expect(logs.join("\n")).toContain("outcome unknown");
    expect(logs.join("\n") + JSON.stringify(e) + e.message).not.toContain(TOKEN);
    await rejection(Promise.resolve(source.postComment(1, "hi", sig()))); // a rerun posts a second comment: the owner checks first
    expect(fake.issues[0]?.comments).toHaveLength(2);
  });
  it("a write answered with a gateway error after Linear made it is outcome unknown, logged and not repeated", async () => {
    const gateway = (inner: typeof fetch): typeof fetch => async (input, init) => {
      const res = await inner(input, init);
      const op = /"operationName":"([A-Za-z]+)"/.exec(typeof init?.body === "string" ? init.body : "")?.[1] ?? "";
      if (op !== "LinearCommentCreate") return res;
      await res.text();
      return new Response("bad gateway", { status: 502 });
    };
    const { fake, source, logs } = setup({}, OPTS, gateway);
    expect((await rejection(Promise.resolve(source.postComment(1, "hi", sig())))).message).toBe(UNKNOWN_OUTCOME);
    expect(fake.issues[0]?.comments).toHaveLength(1);
    expect(fake.writes()).toHaveLength(1);
    expect(logs.join("\n")).toContain("answer 502");
  });
  it("data next to errors on a write is outcome unknown; errors and no data is a refusal", async () => {
    const partial = setup({ partialErrorOnWrite: true });
    expect((await rejection(Promise.resolve(partial.source.postComment(1, "hi", sig())))).message).toBe(UNKNOWN_OUTCOME);
    expect(partial.fake.writes()).toHaveLength(1);
    const refused = setup();
    const only = rewrite((op, text) => (op === "LinearCommentCreate" ? JSON.stringify({ data: null, errors: [{ message: `no ${TOKEN}` }] }) : text));
    const s = setup({}, OPTS, only);
    expect((await rejection(Promise.resolve(s.source.postComment(1, "hi", sig())))).message).toBe("Linear refused the request");
    expect(refused.fake.writes()).toHaveLength(0);
  });
  it("success false is 'did not make the change'", async () => {
    const no = rewrite((op, text) => (op === "LinearCommentUpdate" ? JSON.stringify({ data: { commentUpdate: { success: false } } }) : text));
    const { fake, source } = setup({ issues: [issue(1, { comments: [{ body: "x", createdAt: "2026-02-01T10:00:00.000Z" }] })] }, OPTS, no);
    const id = fake.issues[0]?.comments?.[0]?.id ?? "";
    expect((await rejection(Promise.resolve(source.editComment(1, id, "b", sig())))).message).toBe("Linear did not make the change");
  });
  it("tries a read once more after a network failure, and a write never", async () => {
    const read = setup({}, OPTS, failFirst(1));
    expect(ids(await read.source.listOpen("factory", 5, sig()))).toEqual([1, 2]);
    const twice = setup({}, OPTS, failFirst(2));
    const e = await rejection(Promise.resolve(twice.source.listOpen("factory", 5, sig())));
    expect(e.message).toBe("Linear did not answer");
    expect(JSON.stringify(e)).not.toContain(TOKEN);
    const write = setup({}, OPTS, failFirst(1, (op) => op === "LinearCommentCreate"));
    expect((await rejection(Promise.resolve(write.source.postComment(1, "x", sig())))).message).toBe(UNKNOWN_OUTCOME);
    expect(write.fake.requests.filter((r) => r.operation === "LinearCommentCreate")).toHaveLength(0); // the fake never saw it: sent once
  });
  it("an abort while the call stalls and while the body stalls gives an AbortError", async () => {
    for (const stall of [{ stall: true }, { stallBody: true }]) {
      const { fake, source } = setup(stall);
      const ac = new AbortController();
      const done = expect(Promise.resolve(source.listOpen("factory", 5, ac.signal))).rejects.toMatchObject({ name: "AbortError" });
      await vi.waitFor(() => expect(fake.requests).toHaveLength(1));
      ac.abort();
      await done;
    }
  });
  it("refuses an answer that is not JSON, too large, refused, or from a wrong key, with no key in the message", async () => {
    const cases: [Partial<FakeLinearOptions>, string][] = [
      [{ rawAnswer: `<html>${TOKEN}</html>` }, "not JSON"],
      [{ hugeAnswer: true }, "too large"],
    ];
    for (const [over, text] of cases) {
      const { source } = setup(over);
      const e = await rejection(Promise.resolve(source.listOpen("factory", 5, sig())));
      expect(e.message).toContain(text);
    }
    const refuse = setup();
    refuse.fake.refuseNext();
    expect((await rejection(Promise.resolve(refuse.source.listOpen("factory", 5, sig())))).message).toBe("Linear refused the request");
    const wrong = createLinearSource(parseLinearOptions(OPTS), { token: () => "wrong-key", fetch: refuse.fake.fetch });
    const e = await rejection(Promise.resolve(wrong.listOpen("factory", 5, sig())));
    expect(e.message).toBe("Linear answered 400");
    expect(JSON.stringify(e)).not.toContain("wrong-key");
  });
  it("fails before any request when no key is stored, and uses a replaced key on the next call", async () => {
    const fake = fakeLinear({ token: TOKEN, team: "ENG", issues: [issue(1)] });
    let key: string | undefined;
    const source = createLinearSource(parseLinearOptions(OPTS), { token: () => key, fetch: fake.fetch });
    expect((await rejection(Promise.resolve(source.isClosed(1, sig())))).message).toContain("no Linear API key");
    expect(fake.requests).toHaveLength(0);
    key = "stale-key";
    await rejection(Promise.resolve(source.isClosed(1, sig())));
    key = TOKEN;
    expect(await source.isClosed(1, sig())).toBe(false);
  });
  it("sends every request to the address with no redirects, the key only in the header, and constant query text", async () => {
    const { fake, source } = setup();
    await source.listOpen("a-very-odd-label", 5, sig());
    await source.addStatus(1, "other-odd-label", sig());
    await source.postComment(2, "comment text", sig());
    expect(fake.requests.length).toBeGreaterThan(5);
    for (const r of fake.requests) {
      expect(r.url).toBe(URL_);
      expect(r.redirect).toBe("error");
      expect(r.headers.authorization).toBe(TOKEN);
      expect(JSON.stringify(r.variables)).not.toContain(TOKEN);
      expect(r.query).not.toMatch(/odd-label|comment text/);
    }
  });
});

describe("loaded as a plugin", () => {
  it("registers the work source, runs against the fake and declares its needs", async () => {
    const fake = fakeLinear({ token: TOKEN, team: "ENG", issues: [issue(1)] });
    vi.stubGlobal("fetch", fake.fetch);
    const logs: string[] = [];
    const reg: PluginRegistry = await loadPlugins([{ module: resolve("plugins/linear/linear-plugin.mjs"), options: OPTS }], { blockedDirs: [], secret: () => TOKEN, log: (m) => void logs.push(m) });
    try {
      expect(reg.plugins[0]).toMatchObject({ version: "0.1.0", registered: [{ point: "work-source", name: "linear" }] });
      expect(reg.plugins[0]?.needs).toEqual({ settings: ["token_secret", "team", "api_url", "status_in_progress", "status_done"], secrets: ["linear-key"], hosts: ["api.linear.app", "linear.example.invalid"] });
      expect(needs.hosts).toHaveLength(2);
      const h = suppliedWorkSource("linear");
      expect(ids((await h?.listOpen("factory", 5)) ?? [])).toEqual([1]);
      expect(logs.join("\n") + JSON.stringify(reg.problems) + JSON.stringify(reg.plugins)).not.toContain(TOKEN);
    } finally {
      reg.dispose?.();
    }
  });
});

describe("boundary", () => {
  it("is not in the npm package files, and no code in src knows it", () => {
    const pkg: unknown = JSON.parse(readFileSync("package.json", "utf8"));
    const files = typeof pkg === "object" && pkg !== null && "files" in pkg && Array.isArray(pkg.files) ? pkg.files : [];
    expect(files.some((f) => String(f).includes("linear"))).toBe(false);
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(`${dir}/${d.name}`) : d.name.endsWith(".ts") ? [`${dir}/${d.name}`] : []));
    const hits = walk("src").filter((f) => /createLinearSource|linear-plugin|linear-source|api\.linear\.app/i.test(readFileSync(f, "utf8")));
    expect(hits).toEqual([]);
  });
});
