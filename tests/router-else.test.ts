import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { asksVerdict, codingStep, failedWhy, handoffText, hasVerdict, resumedTarget, settleElseTry, switchLine, unusableWhy } from "../src/agents/else-switch.js";
import { needsHandoff, sessionToResume } from "../src/agents/run.js";
import { ruleElse, stepElse, toTarget } from "../src/agents/targets.js";
import { ConfigSchema, type Config } from "../src/config.js";
import { RESTART_INTERRUPT } from "../src/engine/running.js";
import { runFlow } from "../src/engine/runner.js";
import { liveLogFile } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import type { ClaudeStep } from "../src/flow/schema.js";

const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
const cfg = (over: Record<string, unknown> = {}): Config => ConfigSchema.parse({ protected_branches: [], ...over });
const withElse = (other = "opus", over: Record<string, unknown> = {}) => cfg({ router: { rules: [{ step: "^a$", model: "haiku", else: other }], ...over } });
const step = (over: Partial<ClaudeStep> = {}) => ({ id: "a", type: "claude", prompt: "do it", ...over }) as ClaudeStep;

beforeAll(() => {
  vi.stubEnv("FACTORY_CODEX_BIN", resolve("tests/fixtures/fake-codex.mjs"));
  vi.stubEnv("CODEX_API_KEY", "");
  vi.stubEnv("FACTORY_TRANSIENT_RETRY_MS", "0");
});
afterAll(() => vi.unstubAllEnvs());

describe("the decisions of a switch", () => {
  it("switches for a time-out, no result and an unreachable service, and for nothing else", () => {
    const why = (error: string, output = "", noResult?: boolean) => failedWhy({ error, output, noResult });
    expect(why("timed out")).toBe("ran out of time");
    expect(why("claude exited with code 1 and no result. ")).toBe("ended without a result");
    expect(why("codex exited with code 1. ", "", true)).toBe("ended without a result");
    expect(why("claude result: success", "API Error: Connection error (ECONNRESET)")).toBe("could not be reached");
    expect(why("claude result: success", "You've hit your limit", true)).toBeUndefined();
    expect(why("claude result: success", "invalid api key", true)).toBeUndefined();
    expect(why("claude result: error_max_turns")).toBeUndefined();
  });

  it("knows a review by its VERDICT line and a coding step by what it may do", () => {
    expect(asksVerdict(step({ prompt: "End with VERDICT: APPROVE" }))).toBe(true);
    expect(hasVerdict("fine\nVERDICT: APPROVE")).toBe(true);
    expect(hasVerdict(" VERDICT: APPROVE")).toBe(false);
    expect(hasVerdict("VERDICT:")).toBe(false);
    expect(codingStep(step({ permission_mode: "acceptEdits" }), {})).toBe(true);
    expect(codingStep(step({ permission_mode: "plan" }), {})).toBe(false);
    expect(codingStep(step({ permission_mode: "acceptEdits", skill_role: "reviewer" }), {})).toBe(false);
    expect(codingStep(step({ permission_mode: "acceptEdits", repo_ops: ["comment"] as ClaudeStep["repo_ops"] }), {})).toBe(false);
    expect(codingStep(step({ permission_mode: "acceptEdits", prompt: "VERDICT: x" }), {})).toBe(false);
    expect(unusableWhy(step({ permission_mode: "acceptEdits" }), {}, "done", false)).toBe("changed nothing");
    expect(unusableWhy(step({ permission_mode: "acceptEdits" }), {}, "done", undefined)).toBeUndefined();
    expect(unusableWhy(step({ prompt: "VERDICT: x" }), {}, "looks fine", undefined)).toBe("gave no verdict line");
    expect(switchLine("a", "b", "ran out of time", 2)).toBe("    ↪ a ran out of time — the step runs on b (else of routing rule 2)");
  });

  it("reads `else` from the rule and refuses an empty one", () => {
    expect(() => cfg({ router: { rules: [{ model: "haiku", else: "" }] } })).toThrow();
    expect(() => cfg({ router: { rules: [{ model: "haiku", other: "x" }] } })).toThrow();
    const c = withElse("codex");
    expect(ruleElse({}, c)).toBeUndefined();
    expect(ruleElse(c.router.rules[0]!, c)?.label).toBe("codex:openai");
    expect(() => ruleElse({ else: "claude:openai" }, c)).toThrow();
    const flow = parseFlow("name: t\nsteps:\n  - {id: a, type: claude, prompt: p}\n");
    expect(stepElse(flow.steps[0] as ClaudeStep, flow, c, 1)?.label).toBe("codex:openai");
  });

  it("hands over each item the prompt lacks, the answer only when it lacks that too", () => {
    const flow = parseFlow("name: t\nsteps:\n  - {id: implement, type: claude, prompt: \"{{context.index}} {{task}}\"}\n  - {id: fix, type: claude, resume: implement, prompt: \"x\"}\n");
    const steps = { implement: { output: "done", agent: "codex:openai" } };
    const scope = { ctx: { steps, task: "the issue" } as never, flow };
    const fix = { resume: "implement", prompt: "{{steps.implement.output}}" };
    const text = handoffText(fix, scope, steps, [toTarget({ model: "opus" }, cfg())]);
    expect(text).toContain("{{context.index}}");
    expect(text).toContain("{{task}}");
    expect(text).not.toContain("What implement answered:");
    const bare = handoffText({ resume: "implement", prompt: "x" }, scope, steps, [toTarget({ model: "opus" }, cfg())]);
    expect(bare).toContain("What implement answered:");
    expect(handoffText({ resume: "implement", prompt: "{{steps.implement.output}}" }, { ctx: { steps: {} } as never, flow }, {}, [toTarget({ model: "opus" }, cfg())])).toBeUndefined();
  });

  it("restores the try a restart goes on with from the saved label, not from the switch record", () => {
    const primary = toTarget({ model: "haiku" }, cfg());
    const elseTry = toTarget({ model: "opus" }, cfg());
    const fallback = toTarget({ agent: "codex" }, cfg());
    const all = [primary, elseTry, fallback];
    expect(resumedTarget({ active: fallback.label }, all)?.label).toBe(fallback.label);
    expect(resumedTarget({ active: elseTry.label }, all)?.label).toBe(elseTry.label);
    expect(resumedTarget({ active: "claude:anthropic:gone" }, all)).toBeUndefined();
    expect(resumedTarget(undefined, all)).toBeUndefined();
  });

  it("never continues a switched step, and hands over for that or for another agent", () => {
    const records = { a: { agent: "claude:anthropic:opus", session_id: "s", switched: "yes" }, b: { agent: "claude:anthropic:opus", session_id: "t" } };
    expect(sessionToResume({ resume: "a" }, records, "claude")).toEqual({ asked: true, prevAgent: "claude", switched: true });
    expect(needsHandoff({ resume: "a" }, records, "claude")).toBe(true);
    expect(needsHandoff({ resume: "b" }, records, "codex")).toBe(true);
    expect(needsHandoff({ resume: "b" }, records, "claude")).toBe(false);
  });

  it("hands over what a built-in repair step's earlier step was given", () => {
    const flow = parseFlow(readFileSync(resolve("flows/issue-gitflow.yaml"), "utf8"));
    const fix = flow.steps.find((s) => s.id === "fix_guard") as ClaudeStep;
    const steps = { implement: { output: "changed x", agent: "codex:openai" }, risk_gate: { output: "the plan" }, approve_plan: { output: "" } };
    const text = handoffText(fix, { ctx: { steps } as never, flow }, steps, [toTarget({ model: "opus" }, cfg())]);
    expect(text).toContain("{{context.index}}");
    expect(text).toContain("{{steps.risk_gate.output}}");
    expect(text).not.toContain("approve_plan");
    expect(text).toContain("What implement answered:\n\n{{steps.implement.output}}");
    expect(handoffText(fix, { ctx: { steps } as never, flow }, steps, [toTarget({ agent: "codex" }, cfg())])).toBeUndefined();
  });
});

describe("the else state at the end of a step", () => {
  const record = { requestId: "0123456789abcdef0123456789abcdef", stepId: "a", stdoutBytes: 0, stderrBytes: 0 };
  const settle = (o: { kept?: boolean; abort?: unknown; of?: string } = {}) => {
    const controller = new AbortController();
    if ("abort" in o) controller.abort(o.abort);
    const summary = { elseTry: { step: o.of ?? "a" }, ...(o.kept ? { containerStep: record } : {}) };
    settleElseTry({ signal: controller.signal, summary: summary as never }, "a");
    return (summary as { elseTry?: { step: string; recorded?: boolean } }).elseTry;
  };

  it("stays while the kept step still waits to be picked up (#1618)", () => {
    expect(settle({ kept: true })).toEqual({ step: "a" });
  });

  it("goes after another abort, and without a record", () => {
    expect(settle({ kept: true, abort: "cancelled by user" })).toBeUndefined();
    expect(settle()).toBeUndefined();
  });

  it("is marked as recorded after a restart, and another step's state is left alone", () => {
    expect(settle({ kept: true, abort: RESTART_INTERRUPT })).toEqual({ step: "a", recorded: true });
    expect(settle({ of: "b" })).toEqual({ step: "b" });
  });
});

describe("a run with a routing rule that has `else`", () => {
  let tmp: string;
  let repo: string;
  let runsDir: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "factory-else-"));
    repo = join(tmp, "repo");
    runsDir = join(tmp, "runs");
    mkdirSync(repo);
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const flowOf = (steps: object[]) => parseFlow(JSON.stringify({ name: "t", workspace: "inplace", steps }));
  const run = async (steps: object[], config: Config = withElse()) => {
    const s = await runFlow(flowOf(steps), { task: "t", repo, runsDir, claudeBin, config });
    return { s, rec: s.history[0]!, log: readFileSync(liveLogFile(s.runDir), "utf8") };
  };
  const agentStep = (prompt: string, over: object = {}) => ({ id: "a", type: "claude", prompt, ...over });
  const switchLines = (log: string) => log.split("\n").filter((l) => l.includes("↪"));

  it("switches when the model cannot be reached, after the short retries", async () => {
    const { s, rec, log } = await run([agentStep("MODEL haiku CLAUDE_UNREACHABLE\nSAY done")]);
    expect(s.status).toBe("succeeded");
    expect(rec.agent).toBe("claude:anthropic:opus");
    expect(rec.switched).toEqual({ from: "claude:anthropic:haiku", to: "claude:anthropic:opus", why: "could not be reached", rule: 1 });
    expect(rec.retried?.blips).toBe(1);
    expect(switchLines(log)).toHaveLength(1);
    expect(log).toContain("claude:anthropic:haiku could not be reached — the step runs on claude:anthropic:opus (else of routing rule 1)");
  });

  it("judges the else try against the work tree it starts from, so an idle else model after partial edits fails", async () => {
    execFileSync("git", ["init", "--quiet", repo]);
    const { s, rec } = await run([agentStep("MODEL haiku WRITE partial.txt half\nMODEL haiku NO_RESULT\nSAY done")]);
    expect(rec.switched?.why).toBe("ended without a result");
    expect(s.status).toBe("failed");
    expect(rec.error).toBe("the else model claude:anthropic:opus changed nothing");
  });

  it("switches to Codex when there is no result, and back from a Codex model to Claude", async () => {
    const first = await run([agentStep("NO_RESULT\nSAY done")], withElse("codex"));
    expect(first.rec.agent).toBe("codex:openai");
    expect(first.rec.switched?.why).toBe("ended without a result");
    const second = await run([agentStep("CODEX_NO_RESULT\nSAY done")], cfg({ router: { rules: [{ step: "^a$", model: "codex", else: "opus" }] } }));
    // the Claude fake ignores the Codex directive
    expect(second.rec.agent).toBe("claude:anthropic:opus");
    expect(second.rec.switched?.why).toBe("ended without a result");
  });

  it("switches a review without its verdict line, and counts both costs", async () => {
    const { s, rec } = await run([agentStep("Review it. End with one line: VERDICT: OK\nSAY looks fine\nMODEL opus SAY VERDICT: OK", { permission_mode: "plan" })]);
    expect(rec.switched?.why).toBe("gave no verdict line");
    expect(rec.earlierCostUsd).toBeCloseTo(0.01);
    expect(rec.costUsd).toBeCloseTo(0.01);
    expect(s.totalCostUsd).toBeCloseTo(0.02);
  });

  it("fails when the else model gives no verdict line either", async () => {
    const { s, rec, log } = await run([agentStep("Review it. End with one line: VERDICT: OK\nSAY looks fine", { permission_mode: "plan" })]);
    expect(s.status).toBe("failed");
    expect(rec.error).toBe("the else model claude:anthropic:opus gave no verdict line");
    expect(switchLines(log)).toHaveLength(1);
  });

  it("switches a coding step that changed nothing, and fails it when the else model changes nothing either", async () => {
    execFileSync("git", ["init", "--quiet", repo]);
    const fixed = await run([agentStep("SAY done\nMODEL opus WRITE out.txt hi")]);
    expect(fixed.s.status).toBe("succeeded");
    expect(fixed.rec.switched?.why).toBe("changed nothing");
    expect(existsSync(join(repo, "out.txt"))).toBe(true);
    const idle = await run([agentStep("SAY done")]);
    expect(idle.s.status).toBe("failed");
    expect(idle.rec.error).toBe("the else model claude:anthropic:opus changed nothing");
    const busy = await run([agentStep("WRITE other.txt hi")]);
    expect(busy.rec.switched).toBeUndefined();
    expect(busy.rec.agent).toBe("claude:anthropic:haiku");
  });

  it("does not judge the work tree of a folder without git", async () => {
    const { s, rec } = await run([agentStep("SAY done")]);
    expect(s.status).toBe("succeeded");
    expect(rec.switched).toBeUndefined();
  });

  it("fails with the else model's error when that fails too", async () => {
    const { s, rec, log } = await run([agentStep("NO_RESULT")]);
    expect(s.status).toBe("failed");
    expect(rec.error).toMatch(/no result/);
    expect(rec.switched?.to).toBe("claude:anthropic:opus");
    expect(switchLines(log)).toHaveLength(1);
  });

  it("leaves limits to the fallback: after the switch, and without one", async () => {
    const config = withElse("opus", { fallback: ["codex"] });
    const after = await run([agentStep("MODEL haiku NO_RESULT\nMODEL opus CLAUDE_LIMIT\nSAY done")], config);
    expect(after.rec.agent).toBe("codex:openai");
    expect(after.rec.switched?.why).toBe("ended without a result");
    const without = await run([agentStep("MODEL haiku CLAUDE_LIMIT\nSAY done")], config);
    expect(without.rec.agent).toBe("codex:openai");
    expect(without.rec.switched).toBeUndefined();
  });

  it("behaves as before for a rule without `else`", async () => {
    const { s, rec, log } = await run([agentStep("NO_RESULT")], cfg({ router: { rules: [{ step: "^a$", model: "haiku" }] } }));
    expect(s.status).toBe("failed");
    expect(rec.switched).toBeUndefined();
    expect(switchLines(log)).toHaveLength(0);
  });

  it("starts a new session with the earlier answer for a step that resumes a switched step", async () => {
    const { s, log } = await run([agentStep("MODEL haiku NO_RESULT\nSAY plan A"), { id: "b", type: "claude", resume: "a", prompt: "SHOWPROMPT" }]);
    const b = s.history[1]!;
    expect(log).toContain("not resuming a: it switched to the else model of its routing rule");
    expect(b.output).not.toContain("--resume");
    expect(b.output).toContain("What a answered:");
    expect(b.output).toContain("plan A");
  });

  it("hands over what the prompt lacks even when it already has the answer", async () => {
    const first = { id: "a", type: "claude", agent: "codex", prompt: "SAY plan A" };
    const named = await run([first, { id: "b", type: "claude", resume: "a", prompt: "SHOWPROMPT\n{{steps.a.output}}" }], cfg());
    expect(named.s.history[1]!.output).not.toContain("What a answered:");
    expect(named.s.history[1]!.output).toContain("plan A");
  });

  it("hands over from a step on another agent, unless the prompt already has the answer", async () => {
    const first = { id: "a", type: "claude", agent: "codex", prompt: "SAY plan A" };
    const plain = await run([first, { id: "b", type: "claude", resume: "a", prompt: "SHOWPROMPT" }], cfg());
    expect(plain.s.history[1]!.output).toContain("What a answered:");
    const named = await run([first, { id: "b", type: "claude", resume: "a", prompt: "SHOWPROMPT\n{{steps.a.output}}" }], cfg());
    expect(named.s.history[1]!.output).not.toContain("What a answered:");
  });
});
