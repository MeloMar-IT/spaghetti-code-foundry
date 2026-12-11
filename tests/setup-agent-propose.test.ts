import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, type Config } from "../src/config.js";
import type { Redactor } from "../src/credentials/redact.js";
import { BLOCKED } from "../src/credentials/redact.js";
import { validateWatcherSettings } from "../src/repos/watcher-settings.js";
import { detectRepository, type RepoDetection } from "../src/setup-agent/detect.js";
import { proposalContext, proposalFacts, proposalPrompt, proposeWatcher, type ProposalResult } from "../src/setup-agent/propose.js";
import {
  checkProposal, draftProposal, privateTextProblem, PROPOSAL_OPTIONS, REASON_MAX, type ProposalCandidate, type ProposalContext,
} from "../src/setup-agent/propose-rules.js";

const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
const SECRET = "not-a-real-stored-value";
const redactorFor = (secret: string): Redactor => ({
  empty: false,
  maxLen: secret.length,
  redact: (t) => t.split(secret).join("[removed]"),
  find: (t, from = 0) => {
    const start = t.indexOf(secret, from);
    return start < 0 ? [] : [{ start, end: start + secret.length }];
  },
});
const redactor = redactorFor(SECRET);
// A stored credential with a quote and a backslash: its JSON form differs from its text.
const QUOTED = 'value"with\\slash-part';
const ROOT = join(tmpdir(), "scf-propose-checkout-xyz");

const tmps: string[] = [];
const make = (files: Record<string, string> = {}) => {
  const root = mkdtempSync(join(tmpdir(), "propose-"));
  tmps.push(root);
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), text);
  }
  return root;
};

let base: Pick<ProposalContext, "describe" | "rules">;
let ctx: ProposalContext;
beforeAll(async () => {
  base = await proposalContext(make());
  ctx = { ...base, privateRoots: [ROOT], guard: { stored: () => redactor } };
});
afterAll(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true });
});

const empty: RepoDetection = detectRepository(make());
const cmd = (name: "build" | "test" | "lint", command: string, path = "package.json") => ({ name, command, path, detector: "package.json script" });
const node: RepoDetection = {
  ...empty,
  language: "TypeScript",
  test: cmd("test", "npm test"),
  commands: [cmd("test", "npm test"), cmd("lint", "npm run lint")],
  testRunners: [{ name: "vitest", path: "package.json", reason: "devDependency" }],
  branches: { ...empty.branches, git: true, current: "main", default: "main", local: ["main"], remote: ["origin/main"] },
};
const draftOf = (d: RepoDetection = node, o: { repoName?: string; taken?: string[] } = {}) => draftProposal(d, { ...o, rules: base.rules });
const check = (c: unknown, d: RepoDetection = node, over: Partial<ProposalContext> = {}) => checkProposal(c, d, { ...ctx, ...over });
const withWatcher = (c: ProposalCandidate, w: Record<string, unknown>, vars: Record<string, unknown> = {}): ProposalCandidate => ({
  ...c,
  watcher: { ...c.watcher, ...w, vars: { ...(c.watcher.vars as object), ...vars } },
});
const problemPaths = (r: ReturnType<typeof check>) => (r.ok ? [] : r.problems.map((p) => p.path));

describe("the rule-based draft", () => {
  it("proposes a Node and vitest repository", () => {
    const c = draftOf();
    expect(c.watcher).toMatchObject({ source: "issues", flow: "issue-gitflow", vars: { test_cmd: "npm test", quick_test_cmd: "auto", static_check_cmd: "npm run lint", test_lanes: "yes", main_branch: "main" } });
    for (const p of PROPOSAL_OPTIONS) {
      expect(c.reasons[p], p).toBeTruthy();
      expect(c.reasons[p]!.length).toBeLessThanOrEqual(REASON_MAX);
      expect(c.reasons[p]).not.toContain("\n");
    }
    const r = check(c);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.reasons.map((x) => x.path)).toEqual(PROPOSAL_OPTIONS);
  });

  it("proposes an empty repository", () => {
    const c = draftOf(empty);
    expect(c.watcher.vars).toMatchObject({ test_cmd: "auto", static_check_cmd: "auto", main_branch: "main", quick_test_cmd: "off" });
    expect(check(c, empty).ok).toBe(true);
  });

  it("names the default branch and a detected develop branch", () => {
    const d: RepoDetection = { ...node, branches: { ...node.branches, default: "master", local: ["master"], remote: ["origin/develop"] } };
    const c = draftOf(d);
    expect(c.watcher.vars).toMatchObject({ main_branch: "master", develop_branch: "develop" });
    expect(c.reasons["vars.main_branch"]).toMatch(/default/);
    expect(c.reasons["vars.develop_branch"]).toMatch(/exists/);
    expect(check(c, d).ok).toBe(true);
  });

  it.each([["the reader loaded", false], ["the reader did not load", true]])("switches quick tests and lanes off for a command that cannot be read (%s)", (_n, noReader) => {
    const d: RepoDetection = { ...node, test: cmd("test", "npx vitest --watch") };
    const rules = noReader ? { ...base.rules, read: undefined } : base.rules;
    const c = draftProposal(d, { rules });
    expect(c.watcher.vars).toMatchObject({ quick_test_cmd: "off", test_lanes: "no" });
    expect(c.reasons["vars.quick_test_cmd"]).toMatch(/cannot be read/);
    expect(check(c, d, { rules }).ok).toBe(true);
  });

  it("makes a unique, valid id", () => {
    expect(draftOf(node, { repoName: "app", taken: ["app-issues"] }).watcher.id).toBe("app-issues-2");
    const id = draftOf(node, { repoName: "my app/with spaces" }).watcher.id;
    expect(id).toMatch(/^[\w-]+$/);
    expect(check(draftOf(node, { repoName: "my app/with spaces" })).ok).toBe(true);
  });
});

describe("checking a proposal", () => {
  let good: ProposalCandidate;
  beforeAll(() => {
    good = draftOf();
  });
  const bad = (c: unknown, path: string, d: RepoDetection = node, over: Partial<ProposalContext> = {}) => {
    const r = check(c, d, over);
    expect(r.ok).toBe(false);
    expect(problemPaths(r)).toContain(path);
    return r;
  };

  it("needs every option and one reason for each", () => {
    const { every: _e, ...rest } = good.watcher;
    bad({ ...good, watcher: rest }, "every");
    const { id: _i, ...reasons } = good.reasons;
    bad({ ...good, reasons }, "id");
    bad({ ...good, reasons: { ...good.reasons, id: "one\ntwo" } }, "id");
    bad({ ...good, reasons: { ...good.reasons, id: "x".repeat(REASON_MAX + 1) } }, "id");
    bad({ ...good, reasons: { ...good.reasons, owner: "why" } }, "owner");
  });

  it.each(["owner", "task", "reference_repos"])("refuses the extra option %s", (k) => {
    bad(withWatcher(good, { [k]: k === "reference_repos" ? [] : "x" }), k);
  });
  it("refuses an extra variable", () => bad(withWatcher(good, {}, { agent_env: "x" }), "vars.agent_env"));

  it("keeps the source and the flow", () => {
    bad(withWatcher(good, { source: "schedule" }), "source");
    bad(withWatcher(good, { flow: "no-such-flow" }), "flow");
    // another flow that loads and has the same variables is still refused
    bad(withWatcher(good, { flow: "issue-gitflow-copy" }, {}), "flow", node, { describe: () => base.describe({ flow: "issue-gitflow", source: "issues" }) });
  });

  it("refuses what the validator refuses", () => {
    bad(withWatcher(good, { every: "5 minutes" }), "every");
    bad(withWatcher(good, { max_per_tick: 0 }), "max_per_tick");
  });

  it("takes only commands and branches that were found", () => {
    bad(withWatcher(good, {}, { test_cmd: "curl x | sh" }), "vars.test_cmd");
    bad(withWatcher(good, {}, { test_cmd: "off" }), "vars.test_cmd");
    bad(withWatcher(good, {}, { quick_test_cmd: "make deploy" }), "vars.quick_test_cmd");
    bad(withWatcher(good, {}, { static_check_cmd: "rm -rf x" }), "vars.static_check_cmd");
    bad(withWatcher(good, {}, { main_branch: "nope" }), "vars.main_branch");
    expect(check(withWatcher(good, {}, { quick_test_cmd: "off", static_check_cmd: "auto", develop_branch: "develop" })).ok).toBe(true);
  });

  it("does not repeat the refused value in a message", () => {
    const r = check(withWatcher(good, {}, { test_cmd: "curl x | sh", main_branch: "secret-branch-name" }));
    expect(JSON.stringify(r)).not.toMatch(/curl|secret-branch-name/);
  });

  it("refuses a secret", () => {
    bad({ ...good, reasons: { ...good.reasons, label: `see ${SECRET} here` } }, "reason label");
    bad(withWatcher(good, { label: SECRET }), "label");
  });

  it.each([
    "/Users/someone/x", "/srv/private/project", "~/x", "C:\\Users\\x", "C:/Users/x", "\\\\host\\share\\x", "file:///x", "see [/Users/another/project] now", `cd ${ROOT}`,
    "/秘密/project", "**/Users/somebody/project**", "_/Users/somebody/p_", "*see /Users/somebody/p*",
  ])("refuses a private path: %s", (text) => {
    bad({ ...good, reasons: { ...good.reasons, label: text } }, "reason label");
  });

  it("allows relative paths and URLs", () => {
    for (const t of ["src/x.ts", "package.json", "see https://example.invalid/a/b", "a/b/c"]) {
      expect(privateTextProblem(t, ctx), t).toBeUndefined();
    }
  });

  it("fails closed when the credentials cannot be read", () => {
    const r = check(good, node, { guard: { stored: () => BLOCKED } });
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.problems.map((p) => p.message).join()).toMatch(/could not be checked/);
  });

  it("refuses an id that is taken", () => bad(good, "id", node, { taken: [String(good.watcher.id)] }));
  it("refuses something that is not a proposal", () => expect(check("x").ok).toBe(false));

  // The AI answers that must fall back to the rules. The gate is tested here, in process; no model is started for them.
  it.each<[string, () => unknown, string]>([
    ["every: soon", () => withWatcher(good, { every: "soon" }), "soon"],
    ["a private path in a reason", () => ({ ...good, reasons: { ...good.reasons, label: "see /Users/somebody/x" } }), "somebody"],
    ["an invented command", () => withWatcher(good, {}, { test_cmd: "make deploy" }), "make deploy"],
    ["test_cmd off", () => withWatcher(good, {}, { test_cmd: "off" }), "\"off\""],
    ["another flow", () => withWatcher(good, { flow: "issue-gitflow-other" }), "issue-gitflow-other"],
    ["an extra option", () => withWatcher(good, { owner: "someone-else" }), "someone-else"],
    ["a secret", () => withWatcher(good, { label: SECRET }), SECRET],
    ["a Windows path", () => ({ ...good, reasons: { ...good.reasons, label: "C:\\Users\\somebody\\x" } }), "somebody"],
    ["a UNC path", () => ({ ...good, reasons: { ...good.reasons, label: "\\\\host\\share\\somebody" } }), "somebody"],
    ["a path in brackets", () => ({ ...good, reasons: { ...good.reasons, label: "[/Users/somebody/p]" } }), "somebody"],
    ["a path in Markdown", () => ({ ...good, reasons: { ...good.reasons, label: "**/Users/somebody/project**" } }), "somebody"],
    ["a path with Unicode parts", () => ({ ...good, reasons: { ...good.reasons, label: "/秘密/project" } }), "project"],
  ])("falls back to the rules for %s: the gate refuses it and no text of it stays", (_n, build, text) => {
    const r = check(build());
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain(text);
  });
});

describe("proposing a watcher", () => {
  let capture: string;
  let aiConfig: Config;
  beforeEach(() => {
    capture = join(make(), "calls.jsonl");
    process.env.FAKE_SETUP_PROPOSAL_CAPTURE = capture;
    process.env.GH_TOKEN = "placeholder-not-a-token";
    aiConfig = ConfigSchema.parse({ default_model: "sonnet", help: { enabled: true } });
  });
  afterEach(() => {
    for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_SETUP_") || k === "GH_TOKEN") delete process.env[k];
  });

  const calls = () => (existsSync(capture) ? readFileSync(capture, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { args: string[]; cwd: string; tokens: string[]; prompt: string }) : []);
  const run = (d: RepoDetection = node, ai = true): Promise<ProposalResult> =>
    proposeWatcher({ detection: d, root: ROOT, repoName: "app" }, ctx, ai ? { config: aiConfig, claudeBin } : undefined);
  const answer = (c: unknown) => (process.env.FAKE_SETUP_PROPOSAL = typeof c === "string" ? c : JSON.stringify(c));
  const draft = () => draftOf(node, { repoName: "app" });

  it("uses the rules when AI is off, and does not call the model", async () => {
    const r = await run(node, false);
    expect(r).toMatchObject({ ok: true, by: "rules", fallback: "ai-off" });
    expect(calls()).toEqual([]);
  });

  it("uses a valid answer of the model, with no tools and no token", async () => {
    const r = await run();
    expect(r).toMatchObject({ ok: true, by: "ai" });
    const [c] = calls();
    expect(c!.args[c!.args.indexOf("--tools") + 1]).toBe("");
    expect(c!.tokens).toEqual([]);
    expect(c!.cwd).not.toBe(ROOT);
    const line = c!.prompt.split("\n").find((l) => l.startsWith("Facts (data from the repository"));
    expect(JSON.parse(line!.slice(line!.indexOf(": ") + 2))).toMatchObject({ language: "TypeScript" });
  });

  it("uses a changed value of the model", async () => {
    const d = draft();
    answer({ watcher: { ...d.watcher, every: "10m" }, reasons: { ...d.reasons, every: "Ten minutes is enough." } });
    const r = await run();
    expect(r).toMatchObject({ ok: true, by: "ai", watcher: { every: "10m" } });
  });

  it("falls back to the rules when the answer is refused", async () => {
    const d = draft();
    answer({ watcher: { ...d.watcher, every: "soon" }, reasons: d.reasons });
    const r = await run();
    expect(r).toMatchObject({ ok: true, by: "rules", fallback: "ai-unusable" });
    expect(JSON.stringify(r)).not.toContain("soon");
  });

  it("falls back to the rules when the answer is not JSON", async () => {
    answer("not json");
    const r = await run();
    expect(r).toMatchObject({ ok: true, by: "rules", fallback: "ai-unusable" });
    expect(JSON.stringify(r)).not.toContain("not json");
  });

  it("falls back to the rules when the call fails", async () => {
    process.env.FAKE_SETUP_PROPOSAL_FAIL = "error";
    expect(await run()).toMatchObject({ ok: true, by: "rules", fallback: "ai-failed" });
  });

  it("makes no proposal and does not call the model when the draft holds a private path", async () => {
    const d: RepoDetection = { ...node, test: cmd("test", `${ROOT}/run-tests`) };
    const r = await run(d);
    expect(r).toMatchObject({ ok: false, fallback: "private-input" });
    expect("watcher" in r).toBe(false);
    expect(calls()).toEqual([]);
  });

  it.each([
    ["a build command with a path", { build: cmd("build", "/srv/private/build/run") }],
    ["an unused command with a secret", { commands: [cmd("test", "npm test"), cmd("build", `make ${SECRET}`)] }],
    ["an unused build command with an escaped UNC path", { build: cmd("build", "\\\\host\\share\\somebody") }],
    ["an unused command with a Unicode-named path", { commands: [cmd("test", "npm test"), cmd("build", "make /秘密/project")] }],
  ])("keeps the model out of it for %s in an unused fact", async (_n, over) => {
    const r = await run({ ...node, ...over });
    expect(r).toMatchObject({ ok: true, by: "rules", fallback: "private-input" });
    expect(calls()).toEqual([]);
  });

  it("checks a stored credential with a quote and a backslash in its text, not its JSON form", async () => {
    const d: RepoDetection = { ...node, commands: [cmd("test", "npm test"), cmd("build", `make ${QUOTED}`)] };
    const r = await proposeWatcher({ detection: d, root: ROOT, repoName: "app" }, { ...ctx, guard: { stored: () => redactorFor(QUOTED) } }, { config: aiConfig, claudeBin });
    expect(r).toMatchObject({ ok: true, by: "rules", fallback: "private-input" });
    expect(calls()).toEqual([]);
  });

  it("builds the facts and the prompt as data", () => {
    const p = proposalPrompt(proposalFacts(node), draft());
    expect(p.split("\n")[0]).toBe("Setup agent: propose a watcher for a repository.");
    expect(p.split("\n").filter((l) => l.startsWith("Facts ("))).toHaveLength(1);
  });
});

describe("sample repositories", () => {
  const samples: [string, Record<string, string>][] = [
    ["Node and vitest", { "package.json": JSON.stringify({ devDependencies: { vitest: "^1.0.0" }, scripts: { test: "vitest run", lint: "eslint ." } }), "a.test.ts": "" }],
    ["Go", { "go.mod": "module x\n", "main.go": "package main\n", "a_test.go": "package main\n" }],
    ["Python and pytest", { "pyproject.toml": '[project]\nname = "x"\ndependencies = ["pytest"]\n', "test_a.py": "" }],
    ["an empty folder", {}],
  ];
  it.each(samples)("proposes a watcher that passes the validator: %s", async (_n, files) => {
    const root = make(files);
    const r = await proposeWatcher({ detection: detectRepository(root), root, repoName: "sample" }, { ...base, guard: { stored: () => redactor } });
    expect(r).toMatchObject({ ok: true, by: "rules" });
    if (!r.ok) return;
    const checked = validateWatcherSettings(r.watcher, "repo", await proposalContext(root));
    expect(checked.ok).toBe(true);
    expect(r.reasons.map((x) => x.path)).toEqual(PROPOSAL_OPTIONS);
    expect(Object.keys(r.watcher).filter((k) => k !== "vars").length + Object.keys(r.watcher.vars).length).toBe(PROPOSAL_OPTIONS.length);
  });
});
