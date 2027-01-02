import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, type Config } from "../src/config.js";
import { learningsFile, resumeRun, runFlow } from "../src/engine/runner.js";
import { dockerCommand, TOOLS_DIR } from "../src/engine/guards.js";
import { PROJECT_BUDGET_REASON, USER_BUDGET_REASON, liveLogFile, saveRun, withResume } from "../src/engine/state.js";
import { mirrorEnvPrefixes, withScfAliases } from "../src/engine/template.js";
import { dropIssueStates, markIssueCheckFailed, saveIssueStates } from "../src/issue-states.js";
import { notifyRun } from "../src/notify.js";
import { COMMENT_KINDS, REPORT_KINDS, commentFirst, commentText, firstLine, nextStep, reportFirst, runNextStep } from "../src/next-step.js";
import { parseFlow } from "../src/flow/load.js";
import { classifyFailure } from "../src/failure.js";

const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
let tmp: string;
let repo: string;
let runsDir: string;
const baseConfig = (over: Record<string, unknown> = {}): Config => ConfigSchema.parse({ protected_branches: [], ...over });

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "factory-engine-"));
  repo = join(tmp, "repo");
  runsDir = join(tmp, "runs");
  mkdirSync(repo);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const start = (yaml: string, opts: { vars?: Record<string, string>; config?: Config; task?: string; stopBefore?: (id: string) => string | undefined } = {}) =>
  runFlow(parseFlow(yaml), { task: opts.task ?? "t", repo, runsDir, claudeBin, vars: opts.vars, config: opts.config ?? baseConfig(), stopBefore: opts.stopBefore });
const resume = (runId: string, extra: Partial<Parameters<typeof resumeRun>[0]> = {}) =>
  resumeRun({ runId, runsDir, claudeBin, config: baseConfig(), ...extra });

describe("repo_access", () => {
  const saved = { GH_TOKEN: process.env.GH_TOKEN, FACTORY_REPO_URL: process.env.FACTORY_REPO_URL };
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("a run without an owner: marked and plain steps get the same environment", async () => {
    process.env.GH_TOKEN = "x";
    delete process.env.FACTORY_REPO_URL;
    const cmd = `printf '%s|%s|%s' "\${GH_TOKEN:+set}" "\${FACTORY_REPO_URL:-none}" "\${GIT_CONFIG_COUNT:-none}"`;
    const s = await start(`name: t\nworkspace: empty\nsteps:\n  - id: a\n    type: shell\n    repo_access: true\n    run: ${JSON.stringify(cmd)}\n  - id: b\n    type: shell\n    run: ${JSON.stringify(cmd)}`);
    expect(s.status).toBe("succeeded");
    const [a, b] = s.history.map((h) => h.output.trim());
    expect(a).toBe(b);
    expect(a!.startsWith("set|none|")).toBe(true);
  });
});

describe("next-step sentences in the step environment", () => {
  const names = COMMENT_KINDS.map((k) => k.toUpperCase());
  const print = (prefix: string) => names.map((n) => `echo "$${prefix}_NEXT_${n}"`).join("; ");

  it("gives shell steps FACTORY_NEXT_… and SCF_NEXT_… with the module's sentences", async () => {
    const s = await start(`
name: t
workspace: inplace
steps:
  - {id: f, type: shell, run: '${print("FACTORY")}'}
  - {id: s, type: shell, run: '${print("SCF")}'}
`);
    expect(s.status).toBe("succeeded");
    const want = COMMENT_KINDS.map(commentText);
    expect(s.history[0]!.output.trim().split("\n")).toEqual(want);
    expect(s.history[1]!.output.trim().split("\n")).toEqual(want);
  });

  it("gives shell steps FACTORY_FIRST_… and SCF_FIRST_… with the module's first lines", async () => {
    const printFirst = (prefix: string) => [...names, "NOTHING", ...REPORT_KINDS.map((k) => k.toUpperCase())].map((n) => `echo "$${prefix}_FIRST_${n}"`).join("; ");
    const s = await start(`
name: t
workspace: inplace
steps:
  - {id: f, type: shell, run: '${printFirst("FACTORY")}'}
  - {id: s, type: shell, run: '${printFirst("SCF")}'}
`);
    expect(s.status).toBe("succeeded");
    const want = [...COMMENT_KINDS.map(commentFirst), firstLine(nextStep("running")), ...REPORT_KINDS.map(reportFirst)];
    expect(s.history[0]!.output.trim().split("\n")).toEqual(want);
    expect(s.history[1]!.output.trim().split("\n")).toEqual(want);
  });

  it("resumes a run whose stored flow has the old hard-coded text", async () => {
    const s = await start(`
name: t
workspace: inplace
steps:
  - {id: ask, type: shell, run: 'echo "Reply **/approve** to continue or **/reject** to stop (optionally followed by a note)."'}
  - {id: gate, type: approval, message: "Go?"}
  - {id: after, type: shell, run: 'echo "$FACTORY_NEXT_APPROVAL"'}
`);
    expect(s.status).toBe("waiting");
    const r = await resume(s.runId, { decision: { approved: true, by: "marcel" } });
    expect(r.status).toBe("succeeded");
    expect(r.history.find((h) => h.id === "ask")!.output).toContain("Reply **/approve** to continue");
    expect(r.history.find((h) => h.id === "after")!.output.trim()).toBe(commentText("approval"));
  });
});

describe("step start time", () => {
  const TWO = `
name: t
workspace: inplace
steps:
  - {id: a, type: shell, run: 'true'}
  - {id: b, type: shell, run: 'true'}
`;
  const collect = (snaps: Array<ReturnType<typeof structuredClone<import("../src/engine/state.js").RunSummary>>>) => (s: import("../src/engine/state.js").RunSummary) => { snaps.push(structuredClone(s)); };

  it("records when the current step started", async () => {
    const snaps: Parameters<ReturnType<typeof collect>>[0][] = [];
    const s = await runFlow(parseFlow(TWO), { task: "t", repo, runsDir, claudeBin, config: baseConfig(), onUpdate: collect(snaps) });
    const a = snaps.find((x) => x.status === "running" && x.state.next === "a" && x.history.length === 0 && x.stepStartedAt);
    const b = snaps.find((x) => x.state.next === "b" && x.history.length === 1 && x.stepStartedAt);
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(Date.parse(b!.stepStartedAt!)).toBeGreaterThanOrEqual(Date.parse(a!.stepStartedAt!));
    for (const x of snaps) {
      if (!x.stepStartedAt) continue;
      expect(["a", "b"].indexOf(x.state.next!)).toBe(x.history.length);
    }
    expect(snaps.some((x) => x.state.next === "a" && x.history.length === 1 && !x.stepStartedAt)).toBe(true);
    expect(s.stepStartedAt).toBeUndefined();
    expect(JSON.parse(readFileSync(join(s.runDir, "run.json"), "utf8")).stepStartedAt).toBeUndefined();
  });

  it("has none at an approval", async () => {
    const s = await start(`
name: t
workspace: inplace
steps:
  - {id: a, type: shell, run: 'true'}
  - {id: gate, type: approval, message: "Go?"}
`);
    expect(s.status).toBe("waiting");
    expect(JSON.parse(readFileSync(join(s.runDir, "run.json"), "utf8")).stepStartedAt).toBeUndefined();
  });

  it("a resume does not show an old step time", async () => {
    const s = await start(`
name: t
workspace: inplace
steps:
  - {id: a, type: shell, run: 'true'}
  - {id: b, type: shell, run: 'test -f ok'}
`);
    expect(s.status).toBe("failed");
    const old = "2020-01-01T00:00:00.000Z";
    saveRun({ ...s, stepStartedAt: old });
    writeFileSync(join(repo, "ok"), "");
    const snaps: Parameters<ReturnType<typeof collect>>[0][] = [];
    const r = await resume(s.runId, { onUpdate: collect(snaps) });
    expect(r.status).toBe("succeeded");
    expect(snaps.length).toBeGreaterThan(0);
    expect(snaps.some((x) => x.stepStartedAt === old)).toBe(false);
  });

  it("a resume adds { at, from } to resumeLog, and the list keeps the last 50", async () => {
    const s = await start(`
name: t
workspace: inplace
steps:
  - {id: a, type: shell, run: 'true'}
  - {id: b, type: shell, run: 'test -f ok'}
`);
    expect(s.resumeLog).toBeUndefined();
    const r = await resume(s.runId);
    expect(r.status).toBe("failed");
    expect(r.resumeLog).toHaveLength(1);
    expect(r.resumeLog![0]).toMatchObject({ from: "b" });
    expect(Number.isNaN(Date.parse(r.resumeLog![0]!.at))).toBe(false);
    const old = Array.from({ length: 50 }, (_, i) => ({ at: `2026-01-01T00:00:${String(i).padStart(2, "0")}.000Z`, from: "a" }));
    saveRun({ ...r, resumeLog: old });
    const again = await resume(r.runId);
    expect(again.resumeLog).toHaveLength(50);
    expect(again.resumeLog![0]!.at).toBe(old[1]!.at);
    expect(again.resumeLog!.at(-1)).toMatchObject({ from: "b" });
  });

});

describe("resume record (#2169)", () => {
  const at = "2026-12-01T00:00:00.000Z";
  const base = { resumeLog: undefined, resumesByRule: undefined, resumesByOwner: undefined };

  it("writes who made the resume into the log and the counts", () => {
    const one = withResume(base, { at, from: "b", by: "rule" });
    expect(one).toEqual({ resumeLog: [{ at, from: "b", by: "rule" }], resumesByRule: 1, resumesByOwner: 0 });
    const two = withResume(one, { at, from: "b", by: "owner" });
    expect(two.resumeLog!.map((e) => e.by)).toEqual(["rule", "owner"]);
    expect([two.resumesByRule, two.resumesByOwner]).toEqual([1, 1]);
  });

  it("keeps the counts beyond the last 50 entries, and keeps an older entry without `by` as it is", () => {
    const old = { at: "2026-01-01T00:00:00.000Z", from: "a" };
    const log = Array.from({ length: 50 }, () => ({ at, from: "a", by: "rule" as const }));
    const capped = withResume({ resumeLog: [old, ...log], resumesByRule: 50, resumesByOwner: 2 }, { at, from: "b", by: "owner" });
    expect(capped.resumeLog).toHaveLength(50);
    expect(capped.resumeLog!.some((e) => e === old)).toBe(false);
    expect(capped.resumeLog!.at(-1)).toMatchObject({ from: "b", by: "owner" });
    expect([capped.resumesByRule, capped.resumesByOwner]).toEqual([50, 3]);
    const mixed = withResume({ resumeLog: [old] }, { at, from: "b", by: "rule" });
    expect(mixed.resumeLog![0]).toEqual(old);
    expect(mixed.resumesByRule).toBe(1);
  });
});

describe("approvals", () => {
  const FLOW = `
name: t
workspace: inplace
steps:
  - {id: before, type: shell, run: echo before}
  - {id: ok_to_push, type: approval, message: "Push {{vars.what}}?", on_failure: rejected}
  - {id: push, type: shell, run: echo pushed, on_success: end}
  - {id: rejected, type: shell, run: echo rejected, jump_only: true}
`;

  it("waits, then continues on approve", async () => {
    const s = await start(FLOW, { vars: { what: "branch x" } });
    expect(s.status).toBe("waiting");
    expect(s.waiting?.message).toBe("Push branch x?");
    expect(s.state.next).toBe("ok_to_push");
    const r = await resume(s.runId, { decision: { approved: true, by: "marcel" } });
    expect(r.status).toBe("succeeded");
    expect(r.history.map((h) => h.id)).toEqual(["before", "ok_to_push", "push"]);
    expect(r.history[1]!.output).toBe("approved by marcel");
  });

  it("follows on_failure on reject", async () => {
    const s = await start(FLOW, { vars: { what: "x" } });
    const r = await resume(s.runId, { decision: { approved: false, by: "marcel", note: "not yet" } });
    expect(r.history.map((h) => h.id)).toEqual(["before", "ok_to_push", "rejected"]);
    expect(r.history[1]!.output).toBe("rejected by marcel: not yet");
  });

  it("refuses a decision for a run that is not waiting", async () => {
    const s = await start("name: t\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: 'true'}");
    await expect(resume(s.runId, { decision: { approved: true } })).rejects.toThrow(/not waiting/);
  });
});

describe("resume", () => {
  it("retries a failed step, keeping earlier outputs", async () => {
    const s = await start(`
name: t
workspace: inplace
steps:
  - {id: a, type: shell, run: echo first}
  - {id: b, type: shell, run: test -f ok}
  - {id: c, type: shell, run: 'echo "a said $FACTORY_OUT_A"'}
`);
    expect(s.status).toBe("failed");
    expect(s.state.next).toBe("b");
    writeFileSync(join(repo, "ok"), "");
    const r = await resume(s.runId);
    expect(r.status).toBe("succeeded");
    expect(r.resumes).toBe(1);
    expect(r.history.map((h) => h.id)).toEqual(["a", "b", "b", "c"]);
    expect(r.history.at(-1)!.output.trim()).toBe("a said first");
    expect(readFileSync(liveLogFile(r.runDir), "utf8")).toContain("↻ resuming run");
  });

  it("restarts at resume_from after a stop, or at the step that jumped to the handler", async () => {
    const flow = (resumeFrom: string) => `
name: t
workspace: inplace
steps:
  - {id: fetch, type: shell, run: echo fetched}
  - {id: plan, type: shell, run: test -f answered, on_failure: ask}
  - {id: ask, type: shell, run: echo asking, jump_only: true, on_success: stop${resumeFrom}}
  - {id: build, type: shell, run: echo built}
`;
    const s1 = await start(flow(", resume_from: fetch"));
    expect(s1.status).toBe("stopped");
    expect(s1.state.next).toBe("fetch");
    const s2 = await start(flow(""));
    expect(s2.state.next).toBe("plan");
    writeFileSync(join(repo, "answered"), "");
    const r = await resume(s2.runId);
    expect(r.history.map((h) => h.id)).toEqual(["fetch", "plan", "ask", "plan", "build"]);
  });
});

describe("stopBefore", () => {
  const abc = `
name: t
workspace: inplace
steps:
  - {id: a, type: shell, run: echo a}
  - {id: b, type: shell, run: echo b}
  - {id: c, type: shell, run: echo c}
`;

  it("stops before the asked step, which runs on resume", async () => {
    const s = await start(abc, { stopBefore: (id) => (id === "b" ? "overruled" : undefined) });
    expect(s.status).toBe("stopped");
    expect(s.reason).toBe("overruled");
    expect(s.state.next).toBe("b");
    expect(s.stepStartedAt).toBeUndefined();
    expect(s.history.map((h) => h.id)).toEqual(["a"]);
    expect(readFileSync(liveLogFile(s.runDir), "utf8")).toContain('stopped before "b"');
    const r = await resume(s.runId);
    expect(r.status).toBe("succeeded");
    expect(r.history.map((h) => h.id)).toEqual(["a", "b", "c"]);
  });

  it("does not stop on an empty answer", async () => {
    const s = await start(abc, { stopBefore: (id) => (id === "b" ? "" : undefined) });
    expect(s.status).toBe("succeeded");
    expect(s.history.map((h) => h.id)).toEqual(["a", "b", "c"]);
  });

  it("can stop before the first step", async () => {
    const s = await start(abc, { stopBefore: () => "overruled" });
    expect(s.status).toBe("stopped");
    expect(s.history).toEqual([]);
    expect(s.state.next).toBe("a");
  });
});

describe("control flow", () => {
  it("routes on output", async () => {
    const s = await start(`
name: t
workspace: inplace
steps:
  - id: triage
    type: shell
    run: 'echo "ROUTE: small"'
    routes: [{if: "^ROUTE: big", goto: big}, {if: "^ROUTE: small", goto: small}]
  - {id: big, type: shell, run: echo big, on_success: end}
  - {id: small, type: shell, run: echo small}
`);
    expect(s.history.map((h) => h.id)).toEqual(["triage", "small"]);
  });

  it("runs steps in parallel", async () => {
    const s = await start(`
name: t
workspace: inplace
steps:
  - {id: both, type: parallel, steps: [a, b]}
  - {id: a, type: shell, run: sleep 1 && echo A, jump_only: true}
  - {id: b, type: shell, run: sleep 1 && echo B, jump_only: true}
`);
    expect(s.status).toBe("succeeded");
    // Both ran at the same time: each started before the other finished.
    const [a, b] = ["a", "b"].map((id) => s.history.find((h) => h.id === id)!);
    const end = (h: typeof a) => new Date(h!.startedAt).getTime() + h!.durationMs;
    expect(new Date(a!.startedAt).getTime()).toBeLessThan(end(b));
    expect(new Date(b!.startedAt).getTime()).toBeLessThan(end(a));
    expect(s.history.map((h) => h.id).sort()).toEqual(["a", "b", "both"]);
    expect(s.history.find((h) => h.id === "both")!.output).toContain("## a\nA");
  });

  it("runs a sub-flow in the same workspace with its own vars", async () => {
    mkdirSync(join(repo, ".claude-factory", "flows"), { recursive: true });
    writeFileSync(join(repo, ".claude-factory", "flows", "child.yaml"), `
name: child
workspace: inplace
vars: {greeting: hi}
steps:
  - {id: write, type: shell, run: 'echo "{{vars.greeting}} {{vars.who}}" > sub.txt'}
  - {id: read, type: shell, run: cat sub.txt}
`);
    const s = await start(`
name: t
workspace: inplace
vars: {name: world}
steps:
  - {id: call, type: flow, flow: child, vars: {who: "{{vars.name}}"}}
  - {id: after, type: shell, run: 'echo "got: $FACTORY_OUT_CALL"'}
`);
    expect(s.status).toBe("succeeded");
    expect(s.history.map((h) => h.id)).toEqual(["call/write", "call/read", "call", "after"]);
    expect(s.history.at(-1)!.output.trim()).toBe("got: hi world");
  });
});

describe("budgets", () => {
  it("fails a run over its cost limit", async () => {
    const s = await start(`
name: t
workspace: inplace
limits: {max_cost_usd: 0.015}
steps:
  - {id: a, type: claude, prompt: one}
  - {id: b, type: claude, prompt: two}
  - {id: c, type: claude, prompt: three}
`);
    expect(s.status).toBe("failed");
    expect(s.reason).toMatch(/run budget of \$0.015 reached/);
    expect(s.history).toHaveLength(2);
  });

  it("with cost limits off, records costs but never stops on money (fixed-price subscriptions)", async () => {
    const config = baseConfig({ cost_limits: false, daily_budget_usd: 0.01 });
    const s = await start(`
name: t
workspace: inplace
defaults: {max_budget_usd: 0.5}
limits: {max_cost_usd: 0.015}
steps:
  - {id: a, type: claude, prompt: one}
  - {id: b, type: claude, prompt: two}
  - {id: c, type: claude, prompt: three}
`, { config });
    expect(s.status).toBe("succeeded");
    expect(s.history).toHaveLength(3);
    expect(s.totalCostUsd).toBeCloseTo(0.03); // still recorded
    // Claude Code is not given a budget cap either.
    expect(s.history[0]!.output).not.toContain("--max-budget-usd");
  });

  it("stops (resumably) when the daily budget is spent", async () => {
    const config = baseConfig({ daily_budget_usd: 0.01 });
    const s = await start(`
name: t
workspace: inplace
steps:
  - {id: a, type: claude, prompt: one}
  - {id: b, type: claude, prompt: two}
`, { config });
    expect(s.status).toBe("stopped");
    expect(s.reason).toMatch(/daily budget/);
    expect(s.state.next).toBe("b");
  });

  describe("the daily budget of the owner", () => {
    const two = `
name: t
workspace: empty
steps:
  - {id: a, type: claude, prompt: one}
  - {id: b, type: claude, prompt: two}
`;
    // an account's run needs a commit identity: the bot's
    const baseConfig = (over: Record<string, unknown> = {}): Config => ConfigSchema.parse({ protected_branches: [], bot: { name: "Bot", email: "bot@example.com" }, ...over });
    const mine = (cap: () => number | undefined, config = baseConfig()) =>
      runFlow(parseFlow(two), { task: "t", repo, runsDir, claudeBin, config, owner: "u1", userDailyBudget: cap });

    it("stops before the next agent step, with no amount in the reason", async () => {
      const s = await mine(() => 0.01);
      expect(s.reason).toBe(USER_BUDGET_REASON);
      expect(s.status).toBe("stopped");
      expect(s.reason).not.toContain("$");
      expect(s.state.next).toBe("b");
      expect(s.history).toHaveLength(1);
      expect(runNextStep(s).kind).toBe("user_limit");
    });

    it("still runs shell steps and stops at the next agent step", async () => {
      const s = await runFlow(parseFlow(`
name: t
workspace: empty
steps:
  - {id: a, type: claude, prompt: one}
  - {id: sh, type: shell, run: "echo posted"}
  - {id: c, type: claude, prompt: three}
`), { task: "t", repo, runsDir, claudeBin, config: baseConfig(), owner: "u1", userDailyBudget: () => 0.01 });
      expect(s.status).toBe("stopped");
      expect(s.history.map((h) => h.id)).toEqual(["a", "sh"]);
      expect(s.state.next).toBe("c");
    });

    it("an approval step still runs; the agent step after it is where the run stops", async () => {
      const flow = parseFlow(`
name: t
workspace: empty
steps:
  - {id: a, type: claude, prompt: one}
  - {id: gate, type: approval, message: "Go?"}
  - {id: c, type: claude, prompt: three}
`);
      const s = await runFlow(flow, { task: "t", repo, runsDir, claudeBin, config: baseConfig(), owner: "u1", userDailyBudget: () => 0.01 });
      expect(s.status).toBe("waiting");
      const r = await resumeRun({ runId: s.runId, runsDir, claudeBin, config: baseConfig(), userDailyBudget: () => 0.01, decision: { approved: true, by: "x" } });
      expect(r.status).toBe("stopped");
      expect(r.reason).toBe(USER_BUDGET_REASON);
      expect(r.state.next).toBe("c");
    });

    it("is off with cost_limits: false", async () => {
      const s = await mine(() => 0.01, baseConfig({ cost_limits: false }));
      expect(s.status).toBe("succeeded");
    });

    it("without a cap, or when the callback throws, nothing changes", async () => {
      expect((await mine(() => undefined)).status).toBe("succeeded");
      expect((await mine(() => { throw new Error("x"); })).status).toBe("succeeded");
    });

    it("a run without an owner is not under the cap", async () => {
      const s = await runFlow(parseFlow(two), { task: "t", repo, runsDir, claudeBin, config: baseConfig(), userDailyBudget: () => 0.01 });
      expect(s.status).toBe("succeeded");
    });

    it("the global budget wins when both are reached", async () => {
      const s = await mine(() => 0.01, baseConfig({ daily_budget_usd: 0.01 }));
      expect(s.reason).toMatch(/daily budget/);
    });

    it("can be resumed with a higher cap", async () => {
      const s = await mine(() => 0.01);
      const r = await resumeRun({ runId: s.runId, runsDir, claudeBin, config: baseConfig(), userDailyBudget: () => 5 });
      expect(r.status).toBe("succeeded");
    });
  });

  describe("the daily cap of the project", () => {
    const two = `
name: t
workspace: empty
steps:
  - {id: a, type: claude, prompt: one}
  - {id: sh, type: shell, run: "echo posted"}
  - {id: b, type: claude, prompt: two}
`;
    const baseConfig = (over: Record<string, unknown> = {}): Config => ConfigSchema.parse({ protected_branches: [], bot: { name: "Bot", email: "bot@example.com" }, ...over });
    const vars = { github_repo: "acme/a" };
    const mine = (cap: () => number | undefined, config = baseConfig(), flow = two) =>
      runFlow(parseFlow(flow), { task: "t", repo, runsDir, claudeBin, config, owner: "u1", vars, projectDailyBudget: cap });

    it("stops at the next step boundary with no amount in the reason", async () => {
      const s = await mine(() => 0.01);
      expect(s.status).toBe("stopped");
      expect(s.reason).toBe(PROJECT_BUDGET_REASON);
      expect(s.reason).not.toContain("$");
      expect(s.state.next).toBe("sh");
      expect(s.history.map((h) => h.id)).toEqual(["a"]);
      expect(runNextStep(s).kind).toBe("project_limit");
    });

    it("goes on when the cap is raised, and stops again while it is reached", async () => {
      const s = await mine(() => 0.01);
      const again = await resumeRun({ runId: s.runId, runsDir, claudeBin, config: baseConfig(), projectDailyBudget: () => 0.01 });
      expect(again.reason).toBe(PROJECT_BUDGET_REASON);
      const r = await resumeRun({ runId: s.runId, runsDir, claudeBin, config: baseConfig(), projectDailyBudget: () => 50 });
      expect(r.status).toBe("succeeded");
    });

    it("is off with cost_limits: false, without a cap, without a project, or when the callback throws", async () => {
      expect((await mine(() => 0.01, baseConfig({ cost_limits: false }))).status).toBe("succeeded");
      expect((await mine(() => undefined)).status).toBe("succeeded");
      expect((await mine(() => { throw new Error("x"); })).status).toBe("succeeded");
      const none = await runFlow(parseFlow(two), { task: "t", repo, runsDir, claudeBin, config: baseConfig(), owner: "u1", projectDailyBudget: () => 0.01 });
      expect(none.status).toBe("succeeded");
    });
  });
});

describe("blocked agent commands", () => {
  const claude = (prompt: string, extra = "") => `name: t\nworkspace: inplace\nsteps:\n  - id: a\n    type: claude\n    prompt: |\n${prompt.split("\n").map((l) => `      ${l}`).join("\n")}\n${extra}`;

  it("puts a denied tool call on the step record, without pushes", async () => {
    const s = await start(claude("DENY Bash mkdir -p out\nDENY Bash git push origin main\nERROR"));
    expect(s.status).toBe("failed");
    expect(s.history[0]!.denied).toEqual(["Bash: mkdir -p out"]);
    expect(classifyFailure(s).cause).toBe("factory");
    const text = runNextStep(s).text;
    expect(text).toContain("not allowed to run Bash: mkdir");
    expect(text).not.toContain("-p out");
  });

  it("drops every form of git push, keeps other commands", async () => {
    const pushes = [`cd /${"a".repeat(90)} && git push origin main`, "GIT_SSH_COMMAND=ssh git push", "git -C /repo push origin main", "git --no-pager push", "/usr/bin/git push origin main"];
    const s = await start(claude([...pushes.map((p) => `DENY Bash ${p}`), "DENY Bash mkdir x", 'DENY Bash git commit -m "push it"', "DENY Bash echo git push"].join("\n")));
    expect(s.history[0]!.denied).toEqual(["Bash: mkdir x", 'Bash: git commit -m "push it"', "Bash: echo git push"]);
  });

  it("keeps at most five and leaves the key out without denials", async () => {
    const s = await start(claude(Array.from({ length: 6 }, (_, i) => `DENY Bash cmd${i}`).join("\n")));
    expect(s.history[0]!.denied).toHaveLength(5);
    const plain = await start(claude("hi"));
    expect("denied" in plain.history[0]!).toBe(false);
  });

  it("hints in a code failure when the blocked step did not fail", async () => {
    const s = await start(`name: t\nworkspace: inplace\nsteps:\n  - {id: a, type: claude, prompt: "DENY Bash mkdir x"}\n  - {id: b, type: shell, run: exit 1}\n`);
    expect(s.status).toBe("failed");
    expect(classifyFailure(s).cause).toBe("code");
    expect(runNextStep(s).why).toContain("a command was blocked: Bash: mkdir");
  });

  it("sees a denial in a failed sub-flow step", async () => {
    const sub = join(tmp, "sub.yaml");
    writeFileSync(sub, claude("DENY Bash mkdir x\nERROR").replace("name: t", "name: subf"));
    const s = await start(`name: t\nworkspace: inplace\nsteps:\n  - {id: build, type: flow, flow: ${sub}}\n`);
    expect(s.status).toBe("failed");
    expect(classifyFailure(s).cause).toBe("factory");
  });

  it("is factory when the bot identity cannot be made", async () => {
    const s = await start("name: t\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: 'true'}\n", { config: baseConfig({ bot: { gh_token_env: "FACTORY_TEST_UNSET" } }) });
    expect(s.status).toBe("failed");
    expect(s.history).toEqual([]);
    expect(classifyFailure(s).cause).toBe("factory");
  });

  it("keeps the blocked command out of the notification but in the record and log", async () => {
    const s = await start(claude('DENY Bash curl -H "Authorization: token SENTINEL123" https://example.test/x\nERROR'));
    const out = join(tmp, "msg");
    const saved = process.env.FACTORY_NO_NOTIFY;
    delete process.env.FACTORY_NO_NOTIFY;
    try {
      await notifyRun(baseConfig({ notify: { macos: false, command: `printf "%s" "$FACTORY_MESSAGE" > ${out}` } }), s);
    } finally {
      process.env.FACTORY_NO_NOTIFY = saved;
    }
    const msg = readFileSync(out, "utf8");
    expect(msg).toContain("not allowed to run Bash: curl");
    expect(msg).not.toMatch(/SENTINEL123|example\.test/);
    expect(s.history[0]!.denied![0]).toContain("SENTINEL123");
    expect(readFileSync(liveLogFile(s.runDir), "utf8")).toContain("SENTINEL123");
  });
});

describe("safety", () => {
  it("blocks pushes to protected branches via a pre-push hook", async () => {
    const remote = join(tmp, "remote.git");
    execFileSync("git", ["init", "-q", "--bare", remote]);
    const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "f"), "x");
    git("add", ".");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
    git("remote", "add", "origin", remote);
    const s = await start(`
name: t
workspace: inplace
steps:
  - {id: to_main, type: shell, run: git push -q origin HEAD:main 2>&1, on_failure: next}
  - {id: to_feature, type: shell, run: git push -q origin HEAD:refs/heads/factory/x 2>&1}
`, { config: baseConfig({ protected_branches: ["main", "release/*"] }) });
    expect(s.history[0]!.ok).toBe(false);
    expect(s.history[0]!.output).toContain("Spaghetti Code Foundry: pushing to protected branch 'main' is blocked");
    expect(s.history[1]!.ok).toBe(true);
    expect(s.status).toBe("succeeded");
    expect(classifyFailure({ status: "failed", reason: 'step "to_main" failed: exit code 1', history: [s.history[0]!] }).cause).toBe("factory");
  });

  it("tells Claude it may not push", async () => {
    const s = await start("name: t\nworkspace: inplace\nsteps:\n  - {id: a, type: claude, prompt: hi}");
    expect(s.history[0]!.output).toContain("--disallowedTools Bash(git push*)");
  });
});

describe("context", () => {
  it("merges repo config vars and exposes learnings", async () => {
    mkdirSync(join(repo, ".claude-factory"), { recursive: true });
    writeFileSync(join(repo, ".claude-factory", "config.yaml"), "vars:\n  test_cmd: make test\n");
    const lf = learningsFile({}, repo);
    mkdirSync(join(lf, ".."), { recursive: true });
    writeFileSync(lf, "- tests need a running db\n");
    const s = await start(`
name: t
workspace: inplace
vars: {test_cmd: npm test}
steps:
  - {id: a, type: shell, run: 'echo "{{vars.test_cmd}}"; cat "$FACTORY_LEARNINGS_FILE"'}
  - {id: b, type: claude, prompt: "Known issues: {{learnings}}"}
`);
    expect(s.history[0]!.output).toContain("make test");
    expect(s.history[0]!.output).toContain("running db");
    expect(s.history[1]!.output).toMatch(/Known issues: \n<untrusted-data source="learnings"[^>]*>\n- tests need a running db/);
  });
});

describe("the folder of release records", () => {
  it("is given to shell steps as FACTORY_TESTED_DIR, next to self-update.json", async () => {
    const s = await start(`name: t\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: 'printf %s "$FACTORY_TESTED_DIR"'}\n`);
    expect(s.history[0]!.output.trim()).toBe(join(process.env.FACTORY_HOME!, "tested-v2"));
  });
});

describe("schema", () => {
  it("validates new step types", () => {
    expect(() => parseFlow("name: t\nsteps:\n  - {id: p, type: parallel, steps: [a, nope]}\n  - {id: a, type: shell, run: x}")).toThrow(/unknown step "nope"/);
    expect(() => parseFlow("name: t\nsteps:\n  - {id: a, type: shell, run: x, routes: [{if: '(', goto: a}]}")).toThrow(/invalid regex/);
    expect(existsSync("flows")).toBe(true);
  });
});

describe("SCF_ names", () => {
  it("gives steps every FACTORY_ variable also as SCF_", async () => {
    const s = await start(`
name: t
workspace: inplace
vars: {x: hello}
steps:
  - {id: a, type: shell, run: 'echo first'}
  - {id: b, type: shell, run: 'printf "%s|%s|%s|%s|%s" "$SCF_TASK" "$SCF_RUN_ID" "$SCF_VAR_X" "$SCF_OUT_A" "$SCF_TOOLS"'}
  - {id: c, type: shell, run: 'printf "%s|%s|%s|%s|%s" "$FACTORY_TASK" "$FACTORY_RUN_ID" "$FACTORY_VAR_X" "$FACTORY_OUT_A" "$FACTORY_TOOLS"'}
`);
    const b = s.history.find((h) => h.id === "b")!.output;
    expect(b).toBe(s.history.find((h) => h.id === "c")!.output);
    expect(b).toContain(s.runId);
    expect(b).toContain("hello");
    expect(b.startsWith("|")).toBe(false);
  });

  it("copes with large step outputs under both names", async () => {
    const steps = Array.from({ length: 20 }, (_, i) => `  - {id: s${i + 1}, type: shell, run: "printf '%020000d' 0"}`).join("\n");
    const s = await start(`name: t\nworkspace: inplace\nsteps:\n${steps}\n  - {id: last, type: shell, run: 'echo "\${#SCF_OUT_S1} \${#FACTORY_OUT_S20}"'}\n`);
    expect(s.status).toBe("succeeded");
    expect(s.history.at(-1)!.output.trim()).toBe("20000 20000");
  });

  it("withScfAliases adds SCF_ copies without touching the input", () => {
    const input = { FACTORY_A: "1", SCF_A: "stale", OTHER: "x" };
    expect(withScfAliases(input)).toEqual({ FACTORY_A: "1", SCF_A: "1", OTHER: "x" });
    expect(input.SCF_A).toBe("stale");
  });

  it("mirrorEnvPrefixes lets SCF_ win and fills the gaps", () => {
    const env: NodeJS.ProcessEnv = { SCF_HOME: "/new", FACTORY_HOME: "/old", FACTORY_NO_OPEN: "1", SCF_CLAUDE_BIN: "/c", PATH: "/bin" };
    expect(mirrorEnvPrefixes(env)).toBe(env);
    expect(env.SCF_HOME).toBe("/new");
    expect(env.FACTORY_HOME).toBe("/new");
    expect(env.SCF_NO_OPEN).toBe("1");
    expect(env.FACTORY_CLAUDE_BIN).toBe("/c");
    expect(env.PATH).toBe("/bin");
  });

  it("dockerCommand passes SCF_TOOLS itself and the other names through", () => {
    const { args } = dockerCommand("img", "/w", "c", ["FACTORY_TASK", "SCF_TASK", "FACTORY_TOOLS", "SCF_TOOLS"]);
    expect(args).toContain("SCF_TOOLS=/factory-tools");
    expect(args).toContain("FACTORY_TOOLS=/factory-tools");
    const i = args.indexOf("SCF_TASK");
    expect(args[i - 1]).toBe("-e");
    expect(args).not.toContain("SCF_TOOLS");
    expect(args).not.toContain("FACTORY_TOOLS");
  });

  it("dockerCommand mounts the compiled store where tools/story looks for it in the container", () => {
    const { args } = dockerCommand("img", "/w", "c", []);
    const mounts = args.flatMap((a, i) => (args[i - 1] === "-v" ? [a] : []));
    // tools/story imports ../dist/stories/store.js from /factory-tools/story: the container path is /dist/stories/store.js.
    const inContainer = new URL("../dist/stories/store.js", "file:///factory-tools/story").pathname;
    expect(inContainer).toBe("/dist/stories/store.js");
    if (existsSync(resolve("dist/stories/store.js"))) expect(mounts).toContain(`${resolve("dist")}:/dist:ro`);
    if (existsSync(resolve("package.json"))) expect(mounts).toContain(`${resolve("package.json")}:/package.json:ro`);
    expect(mounts).toContain(`${TOOLS_DIR}:/factory-tools:ro`);
    // dist loads yaml and zod from /node_modules (tools/flow-check).
    for (const name of ["yaml", "zod"]) expect(mounts.some((m) => m.endsWith(`/node_modules/${name}:/node_modules/${name}:ro`)), name).toBe(true);
  });

  it("notify commands get both names", async () => {
    const s = await start("name: t\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: 'true'}\n");
    const out = join(tmp, "n");
    const saved = process.env.FACTORY_NO_NOTIFY;
    delete process.env.FACTORY_NO_NOTIFY;
    try {
      await notifyRun(baseConfig({ notify: { macos: false, command: `printf "%s %s" "$SCF_STATUS" "$FACTORY_STATUS" > ${out}` } }), s);
    } finally {
      process.env.FACTORY_NO_NOTIFY = saved;
    }
    expect(readFileSync(out, "utf8")).toBe("succeeded succeeded");
  });

  it("notifyRun writes nothing for a run of a refinement session", async () => {
    const s = await start("name: t\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: 'true'}\n");
    const out = join(tmp, "quiet");
    const saved = process.env.FACTORY_NO_NOTIFY;
    delete process.env.FACTORY_NO_NOTIFY;
    try {
      await notifyRun(baseConfig({ notify: { macos: false, command: `printf x > ${out}` } }), { ...s, source: "refinement 11111111-1111-4111-8111-111111111111" } as typeof s);
      expect(existsSync(out)).toBe(false);
      await notifyRun(baseConfig({ notify: { macos: false, command: `printf x > ${out}` } }), s);
      expect(existsSync(out)).toBe(true);
    } finally {
      process.env.FACTORY_NO_NOTIFY = saved;
    }
  });

  it("notifyRun writes nothing for a run of a closed issue, but does when the state is open or unknown", async () => {
    const s = await start("name: t\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: 'true'}\n");
    const out = join(tmp, "closed");
    const saved = process.env.FACTORY_NO_NOTIFY;
    delete process.env.FACTORY_NO_NOTIFY;
    const failed = { ...s, status: "failed", vars: { ...s.vars, github_repo: "acme/app", issue: "7" } } as typeof s;
    const config = baseConfig({ notify: { macos: false, on: ["failed", "succeeded"], command: `printf x > ${out}` } });
    const wrote = async (run: typeof s) => {
      rmSync(out, { force: true });
      await notifyRun(config, run);
      return existsSync(out);
    };
    try {
      saveIssueStates("acme/app", new Map([[7, "closed"]]));
      expect(await wrote(failed)).toBe(false);
      expect(await wrote({ ...failed, status: "succeeded" } as typeof s)).toBe(false);
      saveIssueStates("acme/app", new Map());
      markIssueCheckFailed("acme/app");
      expect(await wrote(failed)).toBe(true);
      saveIssueStates("acme/app", new Map([[7, "open"]]));
      expect(await wrote(failed)).toBe(true);
    } finally {
      dropIssueStates("acme/app");
      process.env.FACTORY_NO_NOTIFY = saved;
    }
  });

  it("FACTORY_MESSAGE says who has to do what", async () => {
    const s = await start("name: t\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: 'true'}\n");
    const out = join(tmp, "msg");
    const messageFor = async (run: typeof s) => {
      const saved = process.env.FACTORY_NO_NOTIFY;
      delete process.env.FACTORY_NO_NOTIFY;
      try {
        await notifyRun(baseConfig({ notify: { macos: false, command: `printf "%s" "$FACTORY_MESSAGE" > ${out}` } }), run);
      } finally {
        process.env.FACTORY_NO_NOTIFY = saved;
      }
      return readFileSync(out, "utf8");
    };
    const waiting = { ...s, status: "waiting", waiting: { stepId: "gate", message: "Deploy now?", since: "x" } } as typeof s;
    const w = await messageFor(waiting);
    expect(w).toContain("approve or reject it on the run page");
    expect(w.endsWith(runNextStep(waiting).text)).toBe(true);
    const stopAt = { ...s.state, next: "a" }; // a failed run keeps the step to resume at
    const failed = { ...s, state: stopAt, status: "failed", reason: 'step "a" failed: boom' } as typeof s;
    const f = await messageFor(failed);
    expect(f).toContain("resume the run on its page");
    expect(f.endsWith(runNextStep(failed).text)).toBe(true);

    // A long task and a long reason are shortened; the action stays whole.
    const long = { ...s, state: stopAt, task: "t".repeat(400), status: "failed", reason: `step "a" failed: ${"boom ".repeat(100)}` } as typeof s;
    const l = await messageFor(long);
    expect(l.length).toBeLessThanOrEqual(300);
    expect(l.endsWith("resume the run on its page.")).toBe(true);

    // The message starts with the plain text, not the raw reason.
    const shell = { ...s, status: "failed", reason: 'step "a" failed: exit code 1' } as typeof s;
    const p = await messageFor(shell);
    expect(p).toContain(" — The step a failed: its command ended with an error — ");
    expect(p).not.toContain('step "a" failed');
    expect(p).not.toContain("exit code");

    // The longest advice for a watched issue with a long reference still ends whole.
    const rec = nextStep("failed", {}, { watched: true, failedLabel: "factory:failed", reason: 'step "a" exceeded max_visits (3)' });
    expect(rec.text.endsWith("to continue at the failed step.")).toBe(true);
    for (const [reason, end] of [['step "a" exceeded max_visits (3)', "resume the run on its page."], ['step "a" failed: timed out', "it continues at the step that timed out."]] as const) {
      const longRef = { ...s, state: stopAt, task: "t".repeat(400), status: "failed", reason, vars: { github_repo: "acme/" + "r".repeat(30), issue: "7" } } as typeof s;
      const lr = await messageFor(longRef);
      expect(lr.length).toBeLessThanOrEqual(300);
      expect(lr.endsWith(end)).toBe(true);
    }
  });

  it("notifyRun does not post to Slack, but still runs the command", async () => {
    const s = await start("name: t\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: 'true'}\n");
    let posts = 0;
    const server = createServer((req, res) => {
      posts++;
      res.end("ok");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const out = join(tmp, "cmd");
    const saved = process.env.FACTORY_NO_NOTIFY;
    delete process.env.FACTORY_NO_NOTIFY;
    try {
      const slack_webhook = `http://127.0.0.1:${port}/hook`;
      await notifyRun(baseConfig({ notify: { macos: false, slack_webhook } }), s);
      await notifyRun(baseConfig({ notify: { macos: false, slack_webhook } }), { ...s, status: "failed" } as typeof s);
      expect(posts).toBe(0);
      await notifyRun(baseConfig({ notify: { macos: false, slack_webhook, command: `printf ran > ${out}` } }), s);
      expect(posts).toBe(0);
      expect(readFileSync(out, "utf8")).toBe("ran");
    } finally {
      process.env.FACTORY_NO_NOTIFY = saved;
      server.close();
    }
  });

  it("names the product when a run is too old to resume", async () => {
    const s = await start("name: t\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: 'true'}\n");
    saveRun({ ...s, flowDef: undefined } as unknown as typeof s);
    await expect(resume(s.runId)).rejects.toThrow("older version of Spaghetti Code Foundry");
  });
});

describe("the failure note", () => {
  const FAIL = "name: t\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: 'echo boom; exit 1'}\n";
  let guard: string | undefined;
  beforeEach(() => {
    guard = process.env.FACTORY_NO_FAILURE_MODEL;
    delete process.env.FACTORY_NO_FAILURE_MODEL;
  });
  afterEach(() => {
    if (guard === undefined) delete process.env.FACTORY_NO_FAILURE_MODEL;
    else process.env.FACTORY_NO_FAILURE_MODEL = guard;
    delete process.env.FAKE_EXPLAIN;
  });

  it("is written to a failed run, costs money and is in the live log", async () => {
    const s = await start(FAIL);
    expect(s.status).toBe("failed");
    expect(s.failureNote).toEqual({ kind: "code", why: "the tests still fail after the fixes", by: "claude:anthropic:haiku" });
    expect(s.totalCostUsd).toBeCloseTo(0.002);
    expect(JSON.parse(readFileSync(join(s.runDir, "run.json"), "utf8")).failureNote.why).toBe("the tests still fail after the fixes");
    expect(readFileSync(liveLogFile(s.runDir), "utf8")).toContain("✎ why it failed: the tests still fail after the fixes");
  });

  it("does not change the kind a fixed rule gives, when the model says environment", async () => {
    process.env.FAKE_EXPLAIN = "KIND: environment\nWHY: Java is not installed";
    const s = await start(FAIL);
    expect(classifyFailure(s)).toEqual({ cause: "code" });
    const n = runNextStep(s);
    expect(n.cause).toBe("code");
    expect(n.why).toBe("The step a failed: its command ended with an error");
    expect(n.failure?.byModel).toBeUndefined();
  });

  it("saves the failed state before the model call, so a crash in it keeps the failure", async () => {
    const seen: string[] = [];
    await runFlow(parseFlow(FAIL), {
      task: "t", repo, runsDir, claudeBin, config: baseConfig(),
      onUpdate: (s) => seen.push(`${s.status}:${s.failureNote ? "note" : "plain"}`),
    });
    expect(seen.slice(-2)).toEqual(["failed:plain", "failed:note"]);
  });

  it("is gone when the run is resumed to success", async () => {
    const flag = join(tmp, "flag");
    const s = await start(`name: t\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: 'test -e ${flag}'}\n`);
    expect(s.failureNote).toBeDefined();
    writeFileSync(flag, "");
    const r = await resume(s.runId);
    expect(r.status).toBe("succeeded");
    expect(r.failureNote).toBeUndefined();
  });

  it("is not asked for when the run succeeds, waits or stops", async () => {
    const ok = await start("name: t\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: 'true'}\n");
    const wait = await start("name: t\nworkspace: inplace\nsteps:\n  - {id: a, type: approval, message: ok}\n");
    const stop = await start("name: t\nworkspace: inplace\nsteps:\n  - {id: a, type: shell, run: 'exit 1', on_failure: stop}\n");
    for (const r of [ok, wait, stop]) {
      expect(r.failureNote).toBeUndefined();
      expect(r.totalCostUsd).toBe(0);
      expect(existsSync(join(r.runDir, "logs", "failure-summary.log"))).toBe(false);
    }
  });
});

describe("the cost a shell step reports", () => {
  it("adds the FACTORY_STEP_COST_USD lines of a shell step to the run, and the run budget sees it", async () => {
    const run = "echo 'FACTORY_STEP_COST_USD: 1.25'; echo 'FACTORY_STEP_COST_USD: 0.75'; echo 'FACTORY_STEP_COST_USD: -5'; echo '  FACTORY_STEP_COST_USD: 9'; echo 'FACTORY_STEP_COST_USD: abc'";
    const yaml = `name: t\nworkspace: empty\nlimits:\n  max_cost_usd: 1.5\nsteps:\n  - id: measure\n    type: shell\n    run: ${JSON.stringify(run)}\n  - id: review\n    type: claude\n    prompt: review it`;
    const s = await start(yaml);
    expect(s.history[0]!.costUsd).toBeCloseTo(2);
    expect(s.totalCostUsd).toBeCloseTo(2);
    // the next agent step is not started: the run budget is used up
    expect(s.status).toBe("failed");
    expect(s.reason).toMatch(/run budget of \$1\.5 reached/);
    expect(s.history.map((h) => h.id)).toEqual(["measure"]);
  });
});
