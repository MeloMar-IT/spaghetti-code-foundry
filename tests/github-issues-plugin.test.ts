import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectorSchema } from "../src/connectors/schema.js";
import { offeredPluginTools, pluginConnectorFor } from "../src/connectors/plugin-contract.js";
import { loadPlugins, type PluginRegistry } from "../src/plugins/load.js";
import { assembleToolProfile, resolveStepConnectors } from "../src/tool-profile/resolve.js";
import { MAX_ANSWER_BYTES, createGithubIssues, parseGithubIssuesOptions, register } from "../plugins/github-issues/github-issues-plugin.mjs";
import { fakeGithubApi, type FakeGhIssue, type FakeGithubOptions } from "./fixtures/fake-github-api.js";

const PLUGIN = resolve("plugins/github-issues/github-issues-plugin.mjs");
const TOKEN = 'placeholder"token\\with/chars+0001';
const forms = (t: string): string[] => [t, JSON.stringify(t).slice(1, -1), encodeURIComponent(t)];
const reasonOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("expected a rejection");
};

const ISSUES: FakeGhIssue[] = [
  {
    number: 7,
    title: "Crash on start",
    body: "It crashes.\r\nSteps: run it.",
    state: "open",
    user: "alice",
    labels: ["bug", "p1"],
    comments: [
      { id: 1, user: "bob", body: "I see it too", created_at: "2026-01-03T10:00:00Z" },
      { id: 2, user: "carol", body: "Fixed in main", created_at: "2026-01-04T10:00:00Z" },
    ],
  },
  { number: 8, title: "Add a flag", body: null, state: "closed", user: "dave", labels: [] },
  { number: 9, title: "A pull request", body: "pr", state: "open", user: "erin", labels: [], pullRequest: true },
];

function setup(extra: Partial<FakeGithubOptions> = {}, token: () => string | undefined = () => TOKEN) {
  const fake = fakeGithubApi({ token: TOKEN, repos: { "octo/app": ISSUES }, ...extra });
  const tokenCalls = { n: 0 };
  const connector = createGithubIssues(parseGithubIssuesOptions({ repositories: ["octo/app"], token_secret: "gh-token" }), {
    token: () => {
      tokenCalls.n++;
      return token();
    },
    fetch: fake.fetch,
  });
  return { fake, connector, tokenCalls };
}
const run = (c: { call: (t: string, a: unknown, s?: AbortSignal) => Promise<string> }, tool: string, args: unknown, s?: AbortSignal) => c.call(tool, args, s);

describe("parseGithubIssuesOptions", () => {
  it("accepts repositories and a token name, and drops duplicates without case", () => {
    expect(parseGithubIssuesOptions({ repositories: ["octo/app", "Octo/APP", "octo/lib"], token_secret: "gh-token" })).toEqual({ repositories: ["octo/app", "octo/lib"], tokenSecret: "gh-token" });
  });

  it.each([
    ["not an object", ["x"]],
    ["no repositories", { token_secret: "t" }],
    ["an empty list", { repositories: [], token_secret: "t" }],
    ["not a list", { repositories: "octo/app", token_secret: "t" }],
    ["too many entries", { repositories: Array.from({ length: 101 }, (_v, i) => `octo/r${i}`), token_secret: "t" }],
    ["an entry without a slash", { repositories: ["secretname"], token_secret: "t" }],
    ["an entry with two slashes", { repositories: ["a/b/secretname"], token_secret: "t" }],
    ["a dot-dot name", { repositories: ["octo/.."], token_secret: "t" }],
    ["an owner that starts with a dash", { repositories: ["-x/secretname"], token_secret: "t" }],
    ["a number entry", { repositories: [42], token_secret: "t" }],
    ["an unknown key", { repositories: ["octo/app"], token_secret: "t", extra: "valuehere" }],
    ["a token as an option", { repositories: ["octo/app"], token: "valuehere" }],
    ["no token_secret", { repositories: ["octo/app"] }],
    ["a padded token_secret", { repositories: ["octo/app"], token_secret: " bad " }],
    ["a repo: token_secret", { repositories: ["octo/app"], token_secret: "repo:x" }],
  ])("refuses %s, and the message holds no value", (_n, options) => {
    let message = "";
    try {
      parseGithubIssuesOptions(options);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/^github-issues plugin: /);
    for (const v of ["secretname", "valuehere", " bad ", "repo:x", "octo/app"]) expect(message).not.toContain(v);
  });
});

describe("the tools", () => {
  it("are three read tools with closed argument schemas, and no write tool", () => {
    const { connector } = setup();
    expect(connector.name).toBe("github-issues");
    expect(connector.tools.map((t: { name: string }) => t.name)).toEqual(["list_issues", "read_issue", "read_comments"]);
    for (const t of connector.tools as { access: string; inputSchema: { additionalProperties: boolean } }[]) {
      expect(t.access).toBe("read");
      expect(t.inputSchema.additionalProperties).toBe(false);
    }
  });
});

describe("reading", () => {
  it("reads an issue with its comments, and the requests are as documented", async () => {
    const { fake, connector } = setup();
    const issue = await run(connector, "read_issue", { repository: "octo/app", number: 7 });
    expect(issue).toContain("Title: Crash on start");
    expect(issue).toContain("Author: alice");
    expect(issue).toContain("Labels: bug, p1");
    expect(issue).toContain("It crashes.\nSteps: run it.");
    const comments = await run(connector, "read_comments", { repository: "octo/app", number: 7 });
    expect(comments).toContain("--- comment by bob at 2026-01-03T10:00:00Z\nI see it too");
    expect(comments).toContain("--- comment by carol");
    expect(comments).toContain("Fixed in main");
    expect(fake.requests.map((r) => r.url)).toEqual(["https://api.github.com/repos/octo/app/issues/7", "https://api.github.com/repos/octo/app/issues/7/comments?per_page=50&page=1"]);
    expect(fake.requests[0]).toMatchObject({ method: "GET", redirect: "error" });
    expect(fake.requests[0]!.headers).toMatchObject({ authorization: `Bearer ${TOKEN}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" });
  });

  it("shows an issue with no body, and refuses a pull request number", async () => {
    const { connector } = setup();
    expect(await run(connector, "read_issue", { repository: "octo/app", number: 8 })).toContain("(no description)");
    expect(await reasonOf(run(connector, "read_issue", { repository: "octo/app", number: 9 }))).toBe("that number is a pull request, not an issue");
  });

  it("lists issues without pull requests, passes the state, and says when there are none", async () => {
    const { fake, connector } = setup({ repos: { "octo/app": ISSUES, "octo/empty": [] } });
    const all = await run(connector, "list_issues", { repository: "octo/app", state: "all" });
    expect(all).toContain("#7 [open] Crash on start · labels: bug, p1");
    expect(all).toContain("#8 [closed] Add a flag");
    expect(all).not.toContain("A pull request");
    expect(fake.requests[0]!.url).toBe("https://api.github.com/repos/octo/app/issues?state=all&per_page=30&page=1");
    const empty = createGithubIssues(parseGithubIssuesOptions({ repositories: ["octo/empty"], token_secret: "t" }), { token: () => TOKEN, fetch: fake.fetch });
    expect(await run(empty, "list_issues", { repository: "octo/empty" })).toContain("(no issues)");
  });

  it("matches the repository without case and asks with the configured spelling", async () => {
    const { fake, connector } = setup();
    await run(connector, "read_issue", { repository: "OCTO/App", number: 7 });
    expect(fake.requests[0]!.url).toBe("https://api.github.com/repos/octo/app/issues/7");
  });
});

describe("paging", () => {
  it("offers page 100 from page 99, and says the limit at page 100", async () => {
    const { connector } = setup({ alwaysNext: true });
    expect(await run(connector, "list_issues", { repository: "octo/app", page: 99 })).toContain("More: page 100");
    const last = await run(connector, "list_issues", { repository: "octo/app", page: 100 });
    expect(last).toContain("this tool reads up to page 100");
    expect(last).not.toContain("page 101");
    const comments = await run(connector, "read_comments", { repository: "octo/app", number: 7, page: 100 });
    expect(comments).toContain("this tool reads up to page 100");
    expect(comments).not.toContain("page 101");
  });

  it("offers the next page when GitHub has one", async () => {
    const many = Array.from({ length: 31 }, (_v, i): FakeGhIssue => ({ number: i + 1, title: `t${i}`, body: "", state: "open", user: "u", labels: [] }));
    const { connector } = setup({ repos: { "octo/app": many } });
    expect(await run(connector, "list_issues", { repository: "octo/app" })).toContain("More: page 2");
    expect(await run(connector, "list_issues", { repository: "octo/app", page: 2 })).not.toContain("More:");
  });
});

describe("refusals make no request", () => {
  it.each([
    ["another repository", { repository: "octo/other", number: 7 }],
    ["a repository with the name as a prefix", { repository: "octo/app-other", number: 7 }],
    ["another owner", { repository: "evil/app", number: 7 }],
    ["a path in the name", { repository: "octo/app/../x", number: 7 }],
    ["no repository", { number: 7 }],
    ["a repository that is not text", { repository: 5, number: 7 }],
    ["number 0", { repository: "octo/app", number: 0 }],
    ["a negative number", { repository: "octo/app", number: -1 }],
    ["a fraction", { repository: "octo/app", number: 1.5 }],
    ["a text number", { repository: "octo/app", number: "7" }],
    ["a number over 32 bits", { repository: "octo/app", number: 2147483648 }],
    ["no arguments", undefined],
  ])("refuses %s", async (_n, args) => {
    const { fake, connector } = setup();
    await expect(run(connector, "read_issue", args)).rejects.toThrow();
    expect(fake.requests).toEqual([]);
  });

  it.each([{ page: 0 }, { page: 101 }, { page: 1.5 }, { state: "merged" }])("refuses list_issues with %j", async (extra) => {
    const { fake, connector } = setup();
    await expect(run(connector, "list_issues", { repository: "octo/app", ...extra })).rejects.toThrow();
    expect(fake.requests).toEqual([]);
  });

  it("refuses a repository outside the list with a clear reason", async () => {
    const { fake, connector } = setup();
    expect(await reasonOf(run(connector, "list_issues", { repository: "octo/other" }))).toBe("the repository is not in the list of this connector");
    expect(fake.requests).toEqual([]);
  });

  it("refuses a missing token, also when reading it throws", async () => {
    for (const token of [() => undefined, () => { throw new Error("no keychain"); }]) {
      const { fake, connector } = setup({}, token);
      expect(await reasonOf(run(connector, "read_issue", { repository: "octo/app", number: 7 }))).toBe("no token is stored under the name in token_secret");
      expect(fake.requests).toEqual([]);
    }
  });

  it("has no write tool: create_issue and add_comment throw", async () => {
    const { fake, connector } = setup();
    for (const tool of ["create_issue", "add_comment"]) expect(await reasonOf(run(connector, tool, { repository: "octo/app", title: "x" }))).toBe("unknown tool");
    expect(fake.requests).toEqual([]);
  });

  it("refuses when the signal is already aborted", async () => {
    const { fake, connector } = setup();
    const ac = new AbortController();
    ac.abort();
    expect(await reasonOf(run(connector, "read_issue", { repository: "octo/app", number: 7 }, ac.signal))).toBe("the call was stopped");
    expect(fake.requests).toEqual([]);
  });
});

describe("cancelling", () => {
  it("stops a call while the request is in flight", async () => {
    const { fake, connector } = setup({ hangUntilAbort: true });
    const ac = new AbortController();
    const p = run(connector, "read_issue", { repository: "octo/app", number: 7 }, ac.signal);
    await vi.waitFor(() => expect(fake.requests).toHaveLength(1));
    ac.abort();
    expect(await reasonOf(p)).toBe("the call was stopped");
  });

  it.each([404, 401, 500])("cancels the body of a rejected answer (HTTP %i)", async (status) => {
    const { fake, connector } = setup({ status });
    await expect(run(connector, "read_issue", { repository: "octo/app", number: 7 })).rejects.toThrow();
    expect(fake.counts.bodiesCancelled).toBe(1);
  });

  it("cancels the body of an answer that is too large", async () => {
    const { fake, connector } = setup({ hugeAnswer: true });
    expect(await reasonOf(run(connector, "read_issue", { repository: "octo/app", number: 7 }))).toBe("GitHub gave an answer that is too large");
    expect(MAX_ANSWER_BYTES).toBeLessThan(6 * 1024 * 1024);
    expect(fake.counts.bodiesCancelled).toBe(1);
  });
});

describe("answers and errors", () => {
  it("reads the token again for each call", async () => {
    let current = TOKEN;
    const { fake, connector, tokenCalls } = setup({}, () => current);
    await run(connector, "read_issue", { repository: "octo/app", number: 7 });
    expect(tokenCalls.n).toBe(1);
    current = "another-placeholder";
    expect(await reasonOf(run(connector, "read_issue", { repository: "octo/app", number: 7 }))).toBe("GitHub refused the token (HTTP 401)");
    expect(tokenCalls.n).toBe(2);
    expect(fake.requests[1]!.headers.authorization).toBe("Bearer another-placeholder");
  });

  it("gives fixed messages for HTTP errors, never holding the token", async () => {
    const cases: [Partial<FakeGithubOptions>, number | undefined, string][] = [
      [{}, 99, "not found on GitHub (HTTP 404)"],
      [{ status: 500 }, 7, "GitHub answered HTTP 500"],
      [{ rateLimited: true }, 7, "GitHub's rate limit is reached (HTTP 403)"],
    ];
    for (const [extra, number, expected] of cases) {
      const { connector } = setup(extra);
      const message = await reasonOf(run(connector, "read_issue", { repository: "octo/app", number }));
      expect(message).toBe(expected);
      for (const f of forms(TOKEN)) expect(message).not.toContain(f);
    }
  });

  it("refuses an answer that is not JSON, or has the wrong shape", async () => {
    expect(await reasonOf(run(setup({ rawAnswer: "not json" }).connector, "read_issue", { repository: "octo/app", number: 7 }))).toBe("GitHub gave an answer that is not JSON");
    expect(await reasonOf(run(setup({ rawAnswer: "{}" }).connector, "list_issues", { repository: "octo/app" }))).toBe("GitHub gave an answer that is not valid");
    expect(await reasonOf(run(setup({ rawAnswer: "[]" }).connector, "read_issue", { repository: "octo/app", number: 7 }))).toBe("GitHub gave an answer that is not valid");
  });

  it("redacts the token from the answer in all three forms", async () => {
    const { connector } = setup({ echoToken: true });
    const text = await run(connector, "read_issue", { repository: "octo/app", number: 7 });
    for (const f of forms(TOKEN)) expect(text).not.toContain(f);
    expect(text).toContain("[redacted]");
  });
});

describe("register", () => {
  it("registers one connector with the three tools", () => {
    const seen: { name: string; tools: { name: string }[] }[] = [];
    register({ options: { repositories: ["octo/app"], token_secret: "gh-token" }, secret: () => TOKEN, connector: (c: { name: string; tools: { name: string }[] }) => seen.push(c) });
    expect(seen.map((c) => c.name)).toEqual(["github-issues"]);
    expect(seen[0]!.tools.map((t) => t.name)).toEqual(["list_issues", "read_issue", "read_comments"]);
  });

  it("needs plugin API 0.13", () => {
    expect(() => register({ options: { repositories: ["octo/app"], token_secret: "t" } })).toThrow(/needs plugin API 0\.13/);
  });

  it("warns when no token is stored", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      register({ options: { repositories: ["octo/app"], token_secret: "t" }, secret: () => undefined, connector: () => {} });
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("through the loader and the grant", () => {
  let reg: PluginRegistry | undefined;
  afterEach(() => {
    reg?.dispose?.();
    reg = undefined;
    vi.unstubAllGlobals();
  });

  it("records its needs, registers the connector, and answers through pluginConnectorFor", async () => {
    const fake = fakeGithubApi({ token: TOKEN, repos: { "octo/app": ISSUES } });
    vi.stubGlobal("fetch", fake.fetch);
    reg = await loadPlugins([{ module: PLUGIN, options: { repositories: ["octo/app"], token_secret: "gh-token" } }], { blockedDirs: [], secret: () => TOKEN });
    expect(reg.problems).toEqual([]);
    expect(reg.plugins[0]!.needs).toMatchObject({ secrets: ["gh-token"], hosts: ["api.github.com"] });
    expect(reg.plugins[0]!.registered).toContainEqual({ point: "connector", name: "github-issues" });
    const c = pluginConnectorFor({ id: "github-issues", transport: { type: "plugin", plugin: "github-issues-plugin.mjs" } });
    expect(c).toBeDefined();
    expect(await c!.call("read_issue", { repository: "octo/app", number: 7 }, new AbortController().signal)).toContain("Title: Crash on start");
  });

  it("never grants a write tool, also under a profile that allows github-issues/*", async () => {
    reg = await loadPlugins([{ module: PLUGIN, options: { repositories: ["octo/app"], token_secret: "gh-token" } }], { blockedDirs: [], secret: () => TOKEN });
    const connector = ConnectorSchema.parse({
      id: "github-issues",
      title: "GitHub issues",
      transport: { type: "plugin", plugin: "github-issues-plugin.mjs" },
      hosts: [],
      tools: [
        { name: "github-issues/list_issues", access: "read" },
        { name: "github-issues/read_issue", access: "read" },
        { name: "github-issues/read_comments", access: "read" },
        { name: "github-issues/create_issue", access: "write" },
      ],
    });
    const g = (kind: "builtin" | "mcp", t: string[]) => ({ kind, operation: "call", targets: t, dataClassification: "restricted", credential: "none", timeoutMs: null, maxConcurrent: null, outputCapBytes: null, approval: "none" }) as const;
    const profile = assembleToolProfile({ id: "p", version: "1" }, [g("builtin", ["*"]), g("mcp", ["github-issues/*"])]);
    const r = resolveStepConnectors({ step: ["github-issues"], approved: [connector], allowed: { workspace: ["github-issues"], repository: [] }, offered: offeredPluginTools, profile });
    expect(r.ok && r.grant.mcp).toEqual(["github-issues/list_issues", "github-issues/read_comments", "github-issues/read_issue"]);
    expect(r.ok && r.grant.withheld).toContain("github-issues/create_issue");
  });
});
