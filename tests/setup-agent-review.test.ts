import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import type { Redactor } from "../src/credentials/redact.js";
import { unreadableTestCommandFix } from "../src/repos/settings-rules.js";
import { validateWatcherSettings } from "../src/repos/watcher-settings.js";
import { proposalContext } from "../src/setup-agent/propose.js";
import { checkAiFindings, privateInputProblem, REVIEW_MAX_FINDINGS, reviewPrompt, reviewWatcher, ruleFindings, type ReviewContext } from "../src/setup-agent/review.js";

const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
const SECRET = "not-a-real-stored-value";
const redactor: Redactor = {
  empty: false,
  maxLen: SECRET.length,
  redact: (t) => t.split(SECRET).join("[removed]"),
  find: (t, from = 0) => {
    const start = t.indexOf(SECRET, from);
    return start < 0 ? [] : [{ start, end: start + SECRET.length }];
  },
};
const aiConfig = ConfigSchema.parse({ default_model: "claude-sonnet-5-5" });

const tmp = mkdtempSync(join(tmpdir(), "review-"));
let base: Pick<ReviewContext, "describe" | "rules">;
let ctx: ReviewContext;
const previewFix = (patch: Record<string, unknown>) => validateWatcherSettings({ ...watcher(), ...patch }, "repo", { describe: base.describe, rules: base.rules, named: Object.keys(patch) }).ok;
beforeAll(async () => {
  base = await proposalContext(tmp);
  ctx = { ...base, privateRoots: [], guard: { stored: () => redactor }, previewFix };
});
const saved = { ...process.env };
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const watcher = (vars: Record<string, unknown> = {}, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "app-issues", enabled: true, source: "issues", flow: "issue-gitflow", label: "claude-factory", every: "5m", max_per_tick: 1,
  vars: { test_cmd: "npm test", quick_test_cmd: "off", test_lanes: "no", ...vars }, ...over,
});
const unreadable = { test_cmd: "npx vitest --watch", quick_test_cmd: "auto", test_lanes: "yes" };
const paths = (fs: { path: string }[]) => fs.map((f) => f.path);

describe("the rule findings", () => {
  it("finds a test command the Foundry cannot read, with a fix the validator accepts", () => {
    const w = watcher(unreadable);
    const f = ruleFindings(w, ctx).find((x) => x.path === "vars.test_cmd")!;
    expect(f).toMatchObject({ level: "wrong", by: "rules" });
    const patch = { vars: { test_cmd: "npx vitest --watch", quick_test_cmd: "off", test_lanes: "no" } };
    expect(f.fix?.patch).toEqual(patch);
    expect(f.fix?.text).toBe("Set quick_test_cmd to off and test_lanes to no");
    expect(validateWatcherSettings({ ...w, ...patch }, "repo", { describe: base.describe, rules: base.rules, named: ["vars"] }).ok).toBe(true);
  });

  it("changes only the setting that needs it", () => {
    const f = ruleFindings(watcher({ ...unreadable, quick_test_cmd: "off" }), ctx).find((x) => x.path === "vars.test_cmd")!;
    expect(f.fix?.patch).toEqual({ vars: { test_cmd: "npx vitest --watch", quick_test_cmd: "off", test_lanes: "no" } });
    expect(f.fix?.text).toBe("Set test_lanes to no");
  });

  it("finds nothing for settings that are fine or a readable command", () => {
    expect(ruleFindings(watcher({ test_cmd: "npx vitest --watch", quick_test_cmd: "off", test_lanes: "no" }), ctx)).toEqual([]);
    expect(paths(ruleFindings(watcher({ test_cmd: "npm test", quick_test_cmd: "auto", test_lanes: "yes" }), ctx))).not.toContain("vars.test_cmd");
  });

  it("offers no fix when the preview says no, or the reader did not load", () => {
    const w = watcher(unreadable);
    expect(ruleFindings(w, { ...ctx, previewFix: () => false }).find((x) => x.path === "vars.test_cmd")).toMatchObject({ level: "wrong" });
    expect(ruleFindings(w, { ...ctx, previewFix: () => false }).find((x) => x.path === "vars.test_cmd")!.fix).toBeUndefined();
    const f = ruleFindings(w, { ...ctx, rules: { ...base.rules, read: undefined } }).find((x) => x.path === "vars.test_cmd");
    expect(f).toBeDefined();
    expect(f!.fix).toBeUndefined();
  });

  it("reports a flow that cannot be loaded and a bad interval", () => {
    const f = ruleFindings(watcher({}, { every: "1x" }), { ...ctx, flowError: () => "the flow cannot be loaded" });
    expect(f.find((x) => x.path === "flow")).toMatchObject({ level: "wrong", message: "the flow cannot be loaded" });
    const every = f.find((x) => x.path === "every")!;
    expect(every.fix).toBeUndefined();
  });

  it("unreadableTestCommandFix is undefined for a readable command, auto and no reader", () => {
    expect(unreadableTestCommandFix(watcher({ test_cmd: "npm test", quick_test_cmd: "auto" }), base.rules)).toBeUndefined();
    expect(unreadableTestCommandFix(watcher({ test_cmd: "auto", quick_test_cmd: "auto" }), base.rules)).toBeUndefined();
    expect(unreadableTestCommandFix(watcher(unreadable), { ...base.rules, read: undefined })).toBeUndefined();
    expect(unreadableTestCommandFix(watcher(unreadable), base.rules)).toMatchObject({ quick_test_cmd: "off", test_lanes: "no" });
  });
});

describe("the private input check", () => {
  it("refuses a secret or a path as a value, a key, or under a secret-looking key", () => {
    expect(privateInputProblem(watcher(), ctx)).toBe(false);
    expect(privateInputProblem(watcher({}, { label: SECRET }), ctx)).toBe(true);
    expect(privateInputProblem(watcher({ [SECRET]: "x" }), ctx)).toBe(true);
    expect(privateInputProblem(watcher({ password: "hunter" }), ctx)).toBe(true);
    expect(privateInputProblem(watcher({ note: "see /srv/data/app" }), ctx)).toBe(true);
  });
});

describe("the findings of the model", () => {
  const item = (over: Record<string, unknown> = {}) => ({ path: "max_per_tick", level: "risky", message: "Many issues at once raise the cost.", ...over });
  const check = (findings: unknown[], w = watcher(), taken: string[] = []) => checkAiFindings({ findings }, w, ctx, taken);

  it("keeps a usable finding with a fix that passed the preview", () => {
    const r = check([item({ fix: { value: 1 } })]);
    expect(r).toEqual([{ path: "max_per_tick", level: "risky", message: "Many issues at once raise the cost.", by: "ai", fix: { patch: { max_per_tick: 1 }, text: "Set max_per_tick to 1" } }]);
  });

  it("drops what cannot be used", () => {
    const r = check([
      item({ message: "see /srv/data/app now" }),
      item({ message: `holds ${SECRET}` }),
      item({ path: "vars.nope" }),
      item({ path: "vars.test_cmd" }),
      item({ message: "two\nlines" }),
      item({ level: "bad" }),
    ], watcher(), ["vars.test_cmd"]);
    expect(r).toEqual([]);
  });

  it("drops a fix that is not allowed but keeps its finding", () => {
    const r = check([
      item({ path: "vars.test_cmd", fix: { value: "rm -rf build" } }),
      item({ path: "vars.main_branch", fix: { value: "x" } }),
      item({ path: "vars.quick_test_cmd", fix: { value: "npm run quick" } }),
    ], watcher({ main_branch: "main" }));
    expect(paths(r!)).toEqual(["vars.test_cmd", "vars.main_branch", "vars.quick_test_cmd"]);
    expect(r!.every((f) => f.fix === undefined)).toBe(true);
    expect(check([item({ fix: { value: 2 } })], watcher(), [])![0]!.fix).toBeDefined();
    expect(checkAiFindings({ findings: [item({ fix: { value: 2 } })] }, watcher(), { ...ctx, previewFix: () => false })![0]!.fix).toBeUndefined();
  });

  it("builds a vars fix from the watcher's own vars, and keeps at most 10", () => {
    const f = check([item({ path: "vars.test_lanes", fix: { value: "yes" } })]);
    expect(f![0]!.fix!.patch).toEqual({ vars: { test_cmd: "npm test", quick_test_cmd: "off", test_lanes: "yes" } });
    const many = Array.from({ length: 15 }, (_, i) => item({ path: i === 0 ? "every" : i === 1 ? "label" : `vars.v${i}` }));
    expect(check(many, watcher(Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`v${i}`, "a"]))))).toHaveLength(REVIEW_MAX_FINDINGS);
  });

  it("treats an answer whose findings all fail the checks as unusable, not as an empty review", () => {
    expect(check([null])).toBeUndefined();
    expect(check([item({ path: "vars.nope" }), 3])).toBeUndefined();
    expect(check([])).toEqual([]);
    // a valid finding that only repeats a rule finding is not an unusable answer
    expect(checkAiFindings({ findings: [item({ path: "vars.test_cmd" })] }, watcher(unreadable), ctx, ["vars.test_cmd"])).toEqual([]);
  });

  it("is unusable unless the answer is { findings: [] }", () => {
    expect(checkAiFindings("no", watcher(), ctx)).toBeUndefined();
    expect(checkAiFindings({ findings: "x" }, watcher(), ctx)).toBeUndefined();
  });
});

describe("reviewWatcher", () => {
  const capture = join(tmp, "capture.jsonl");
  const ai = { config: aiConfig, claudeBin };
  const run = (w: Record<string, unknown> = watcher(unreadable)) => reviewWatcher(w, ctx, ai);
  const calls = () => (existsSync(capture) ? readFileSync(capture, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { tokens: string[]; prompt: string; args: string[] }) : []);
  const setEnv = (env: Record<string, string>) => Object.assign(process.env, { FAKE_SETUP_REVIEW_CAPTURE: capture, ...env });
  afterEach(() => rmSync(capture, { force: true }));

  it("gives the rule findings with ai-off when there is no AI", async () => {
    const r = await reviewWatcher(watcher(unreadable), ctx);
    expect(r).toMatchObject({ by: "rules", fallback: "ai-off", costUsd: 0 });
    expect(paths(r.findings)).toContain("vars.test_cmd");
  });

  it("keeps the rule findings when the model fails, answers nonsense or cannot start", async () => {
    setEnv({ FAKE_SETUP_REVIEW_FAIL: "error" });
    const failed = await run();
    expect(failed.fallback).toBe("ai-failed");
    expect(paths(failed.findings)).toContain("vars.test_cmd");
    delete process.env.FAKE_SETUP_REVIEW_FAIL;
    setEnv({ FAKE_SETUP_REVIEW: "this is not json" });
    expect((await run()).fallback).toBe("ai-unusable");
    delete process.env.FAKE_SETUP_REVIEW;
    process.env.TMPDIR = join(tmp, "missing-folder");
    const nodir = await run();
    expect(nodir.fallback).toBe("ai-failed");
    expect(paths(nodir.findings)).toContain("vars.test_cmd");
  });

  it("adds the findings of a usable answer after the rule findings, and sends no token", async () => {
    setEnv({ GH_TOKEN: "x", FAKE_SETUP_REVIEW: JSON.stringify({ findings: [{ path: "max_per_tick", level: "risky", message: "Many issues at once raise the cost.", fix: { value: 1 } }] }) });
    const r = await run();
    expect(r.by).toBe("ai");
    expect(r.fallback).toBeUndefined();
    expect(paths(r.findings)).toEqual(["vars.test_cmd", "max_per_tick"]);
    const [call] = calls();
    expect(call!.tokens).toEqual([]);
    expect(call!.prompt.startsWith("Setup agent: review a watcher.")).toBe(true);
    expect(call!.prompt).toBe(reviewPrompt(watcher(unreadable), ruleFindings(watcher(unreadable), ctx)));
  });

  it.each([
    ["a secret in a value", watcher(unreadable, { label: SECRET })],
    ["a secret as a key", watcher({ ...unreadable, [SECRET]: "x" })],
    ["a value under a password key", watcher({ ...unreadable, password: "hunter" })],
  ])("never calls the model for %s", async (_name, w) => {
    setEnv({});
    const r = await run(w);
    expect(r.fallback).toBe("private-input");
    expect(r.by).toBe("rules");
    expect(calls()).toEqual([]);
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });
});
