// test-budget: the file already runs many whole flows with fake agents; the shell-note cases here are pure calls.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { excusedRefusal, ruleAllows } from "../src/agents/command-allow.js";
import { analystSet, claudeIsolated, codexSandbox, readOnlyNote, sessionShellNote, sessionToResume, withoutAgentTime } from "../src/agents/run.js";
import { isAuthError, isQuotaError, isSignInError, isTransientError, KNOWN_KEY_VARS, needsClaudeSignIn, parseSpec, providerKeyVars, resolveTarget, riskAllows, riskRuleLine, routerRisks, stepRoute, stepRule, toTarget } from "../src/agents/targets.js";
import { aiSignIn, resetAiSignIn } from "../src/auth/ai-sign-in.js";
import { envAiTokenVar } from "../src/auth/ai-token.js";
import { SIGN_IN_REASON } from "../src/errors.js";
import { readStepStats } from "../src/monitor/step-stats.js";
import { ConfigSchema, type Config } from "../src/config.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { PROJECT_BUDGET_REASON, liveLogFile } from "../src/engine/state.js";
import { readTranscript } from "../src/engine/transcript.js";
import { withModel } from "../src/evals.js";
import { parseFlow } from "../src/flow/load.js";
import type { ClaudeStep } from "../src/flow/schema.js";
import { firstModelPick, modelPickOf } from "../src/agents/run.js";
import { buildClaudeArgs, claudeReportedModel, FACTORY_AGENT_NOTE, runClaude, SESSION_DENY_RULES } from "../src/steps/claude.js";
import { buildCodexArgs, CODEX_AGENT_NOTE, codexExecFlags, codexReportedModel, resetCodexFlagsCache } from "../src/steps/codex.js";

const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
const cfg = (over: Record<string, unknown> = {}): Config => ConfigSchema.parse({ protected_branches: [], ...over });
const PROVIDERS = ["anthropic", "openai", "ollama", "lmstudio"];

beforeAll(() => {
  process.env.FACTORY_CODEX_BIN = resolve("tests/fixtures/fake-codex.mjs");
  delete process.env.CODEX_API_KEY;
});

describe("model specs", () => {
  it("peels agent and provider off the front; the rest is the model", () => {
    expect(parseSpec("sonnet", PROVIDERS)).toEqual({ model: "sonnet" });
    expect(parseSpec("codex", PROVIDERS)).toEqual({ agent: "codex" });
    expect(parseSpec("codex:gpt-5", PROVIDERS)).toEqual({ agent: "codex", model: "gpt-5" });
    expect(parseSpec("ollama:qwen3-coder:30b", PROVIDERS)).toEqual({ provider: "ollama", model: "qwen3-coder:30b" });
    expect(parseSpec("codex:ollama:gpt-oss:20b", PROVIDERS)).toEqual({ agent: "codex", provider: "ollama", model: "gpt-oss:20b" });
    expect(parseSpec("", PROVIDERS)).toEqual({});
  });

  it("fills default providers and rejects impossible pairs", () => {
    const c = cfg();
    expect(toTarget({ agent: "codex" }, c)).toMatchObject({ agent: "codex", providerName: "openai", free: true });
    expect(toTarget({ model: "opus" }, c)).toMatchObject({ agent: "claude", providerName: "anthropic", free: false, label: "claude:anthropic:opus" });
    expect(toTarget({ provider: "ollama", model: "q" }, c)).toMatchObject({ agent: "claude", free: true });
    expect(() => toTarget({ provider: "openai" }, c)).toThrow(/use agent codex/);
    expect(() => toTarget({ agent: "codex", provider: "anthropic" }, c)).toThrow(/can't use/);
    expect(() => toTarget({ provider: "ollama" }, c)).toThrow(/needs a model/);
    expect(() => toTarget({ provider: "nope" }, c)).toThrow(/unknown provider/);
    const withDefault = cfg({ providers: { ollama: { kind: "ollama", default_model: "qwen3-coder" } } });
    expect(toTarget({ provider: "ollama" }, withDefault)).toMatchObject({ model: "qwen3-coder", provider: { base_url: "http://localhost:11434" } });
  });
});

describe("Keychain deny rules", () => {
  it("follow `git push` after --disallowedTools", () => {
    const args = buildClaudeArgs({ prompt: "x", cwd: ".", logFile: "l" });
    const at = args.indexOf("--disallowedTools") + 1;
    expect(args.slice(at, at + 9)).toEqual([
      "Bash(git push*)",
      "Bash(security dump-keychain*)", "Bash(security find-generic-password*)", "Bash(security find-internet-password*)", "Bash(security delete-*)",
      "Bash(/usr/bin/security dump-keychain*)", "Bash(/usr/bin/security find-generic-password*)", "Bash(/usr/bin/security find-internet-password*)", "Bash(/usr/bin/security delete-*)",
    ]);
    expect(args.slice(at, at + 9)).toEqual(SESSION_DENY_RULES);
  });

  // rules and strings only: nothing is run
  it("match the commands, and a refused one is never excused", () => {
    expect(ruleAllows("Bash(/usr/bin/security dump-keychain*)", "/usr/bin/security dump-keychain")).toBe(true);
    expect(ruleAllows("Bash(security delete-*)", "security delete-generic-password -s x")).toBe(true);
    expect(ruleAllows("Bash(security delete-*)", "security list-keychains")).toBe(false);
    expect(excusedRefusal({ source: "claude", tool: "Bash", command: "FOO=1 security dump-keychain" }, ["Bash(security *)"])).toBe(false);
  });
});

describe("read-only note", () => {
  const step = (over: Partial<ClaudeStep>) => ({ id: "r", type: "claude", prompt: "p", ...over }) as ClaudeStep;
  const tools = ["Read", "Glob", "Grep"];
  const note = "you have no shell of your own";

  it("is given to a read-only step without a shell rule", () => {
    expect(readOnlyNote(step({ permission_mode: "dontAsk", allowed_tools: tools }), {}, tools)).toContain(note);
    expect(readOnlyNote(step({ permission_mode: "plan" }), {}, undefined)).toContain(note);
  });

  it("is not given to a step that can write or has a shell rule", () => {
    const rules = ["Read", "Bash(git log*)"];
    expect(readOnlyNote(step({ permission_mode: "acceptEdits" }), {}, undefined)).toBeUndefined();
    expect(readOnlyNote(step({ permission_mode: "dontAsk", allowed_tools: rules }), {}, rules)).toBeUndefined();
    expect(readOnlyNote(step({ permission_mode: "plan" }), {}, ["Bash(git diff*)"])).toBeUndefined();
  });

});

describe("session shell note", () => {
  const step = (over: Partial<ClaudeStep>) => ({ id: "r", type: "claude", prompt: "p", ...over }) as ClaudeStep;
  const writing = step({ permission_mode: "acceptEdits" });
  const readOnly = step({ permission_mode: "dontAsk" });
  const readNote = "you have no shell of your own";

  it("gives a read-only step without a shell rule the read-only note, whatever the sandbox and tools", () => {
    for (const o of [{ sandboxed: false }, { sandboxed: true }, { sandboxed: false, tools: ["Read"] }]) {
      expect(sessionShellNote(readOnly, {}, ["Read"], o)).toContain(readNote);
    }
  });

  it("lists the rules of a step with a limited shell", () => {
    expect(sessionShellNote(writing, {}, ["Bash(npm *)"], { sandboxed: false })).toContain("`npm *`");
    expect(sessionShellNote(writing, {}, ["Bash(npm *)"], { sandboxed: false, tools: ["Read", "Bash"] })).toContain("`npm *`");
    expect(sessionShellNote(readOnly, {}, ["Bash(git diff*)"], { sandboxed: false })).toContain("`git diff*`");
  });

  it("names the commands refused earlier in the run, but not in the sandbox", () => {
    expect(sessionShellNote(writing, {}, ["Bash(npm *)"], { sandboxed: false, refusedBefore: ["rm -rf old"] })).toContain("`rm -rf old`");
    expect(sessionShellNote(writing, {}, ["Bash(npm *)"], { sandboxed: true, refusedBefore: ["rm -rf old"] })).toBeUndefined();
    expect(sessionShellNote(readOnly, {}, ["Read"], { sandboxed: false, refusedBefore: ["rm -rf old"] })).not.toContain("Earlier in this run");
  });

  it("lists nothing in Claude's sandbox or when Bash is not one of the tools", () => {
    expect(sessionShellNote(writing, {}, ["Bash(npm *)"], { sandboxed: true })).toBeUndefined();
    expect(sessionShellNote(writing, {}, ["Bash(npm *)"], { sandboxed: false, tools: ["Read"] })).toBeUndefined();
    expect(sessionShellNote(readOnly, {}, ["Bash(git diff*)"], { sandboxed: true })).toBeUndefined();
  });
});

describe("providerKeyVars", () => {
  it("lists the config's key variables and the well-known ones, once each", () => {
    const c = cfg({ providers: { a: { kind: "anthropic-compatible", base_url: "http://x", api_key_env: "MY_KEY" }, b: { kind: "anthropic-compatible", base_url: "http://y", api_key_env: "OPENAI_API_KEY" } } });
    const names = providerKeyVars(c);
    expect(names).toEqual(expect.arrayContaining(["MY_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY"]));
    expect(new Set(names).size).toBe(names.length);
    expect(providerKeyVars(cfg())).toEqual(KNOWN_KEY_VARS);
  });
});

describe("routing", () => {
  const flow = parseFlow(`
name: f
defaults: {model: sonnet}
steps:
  - {id: review, type: claude, model: opus, prompt: x}
  - {id: fix, type: claude, prompt: x}
  - {id: cross, type: claude, agent: codex, prompt: x}
`);
  const step = (id: string) => flow.steps.find((s) => s.id === id) as ClaudeStep;

  it("uses step model, then flow default; a switched agent doesn't inherit the other agent's model", () => {
    const c = cfg();
    expect(resolveTarget(step("review"), flow, c, 1).label).toBe("claude:anthropic:opus");
    expect(resolveTarget(step("fix"), flow, c, 1).label).toBe("claude:anthropic:sonnet");
    expect(resolveTarget(step("cross"), flow, c, 1).label).toBe("codex:openai");
  });

  it("lets the first matching rule win, even over a model set in the flow", () => {
    const c = cfg({ router: { rules: [
      { step: "^review$", model: "codex:gpt-5" },
      { step: "^fix$", min_visit: 2, model: "ollama:qwen3-coder:30b" },
    ] } });
    expect(resolveTarget(step("review"), flow, c, 1).label).toBe("codex:openai:gpt-5");
    expect(resolveTarget(step("fix"), flow, c, 1).label).toBe("claude:anthropic:sonnet");
    expect(resolveTarget(step("fix"), flow, c, 2).label).toBe("claude:ollama:qwen3-coder:30b");
  });

  it("a rule with `agent` matches only steps whose own target runs on that agent", () => {
    const toClaude = cfg({ router: { rules: [{ agent: "codex", model: "sonnet" }] } });
    expect(resolveTarget(step("cross"), flow, toClaude, 1).label).toBe("claude:anthropic:sonnet");
    expect(resolveTarget(step("review"), flow, toClaude, 1).label).toBe("claude:anthropic:opus");
    expect(resolveTarget(step("fix"), flow, toClaude, 1).label).toBe("claude:anthropic:sonnet");
    const toCodex = cfg({ router: { rules: [{ agent: "claude", model: "codex" }] } });
    expect(resolveTarget(step("review"), flow, toCodex, 1).label).toBe("codex:openai");
    expect(resolveTarget(step("fix"), flow, toCodex, 1).label).toBe("codex:openai");
    expect(resolveTarget(step("cross"), flow, toCodex, 1).label).toBe("codex:openai");
    expect(stepRoute(step("cross"), flow, toClaude, 1)).toBe("sonnet");
    expect(stepRoute(step("fix"), flow, toClaude, 1)).toBeUndefined();
  });

  it("a rule with `agent` leaves a step with a broken own target to report its own error", () => {
    const f = parseFlow("name: f\nsteps:\n  - {id: bad, type: claude, provider: nowhere, prompt: x}\n");
    const bad = f.steps[0] as ClaudeStep;
    const c = cfg({ router: { rules: [{ agent: "claude", model: "codex" }] } });
    expect(stepRoute(bad, f, c, 1)).toBeUndefined();
    expect(() => resolveTarget(bad, f, c, 1)).toThrow(/unknown provider/);
  });

  it("the analyst does not touch a step that an `agent` rule routes", () => {
    const c = cfg({ router: { rules: [{ agent: "claude", model: "codex" }] } });
    expect(analystSet(step("fix"), flow, c, 1)).toEqual({});
  });

  it("maps permissions onto Codex sandboxes", () => {
    const f = parseFlow(`
name: f
steps:
  - {id: plan, type: claude, prompt: x, permission_mode: plan}
  - {id: ro, type: claude, prompt: x, permission_mode: dontAsk, allowed_tools: [Read, Grep]}
  - {id: rw, type: claude, prompt: x}
  - {id: yolo, type: claude, prompt: x, permission_mode: bypassPermissions}
`);
    const scope = { flow: f } as Parameters<typeof codexSandbox>[1];
    const mode = (id: string, sbx = false) => codexSandbox(f.steps.find((s) => s.id === id) as ClaudeStep, scope, sbx);
    expect([mode("plan"), mode("ro"), mode("rw"), mode("yolo"), mode("yolo", true)]).toEqual(["read-only", "read-only", "workspace-write", "danger-full-access", "workspace-write"]);
  });

  it("isolates Claude Code from the user's setup and passes effort", () => {
    const args = buildClaudeArgs({ prompt: "p", cwd: "/w", logFile: "/l", isolated: true, effort: "xhigh", systemPrompt: "extra" });
    expect(args).toEqual(expect.arrayContaining(["--strict-mcp-config", "--setting-sources", "project,local", "--disable-slash-commands", "--effort", "xhigh"]));
    const sys = args[args.indexOf("--append-system-prompt") + 1]!;
    expect(sys).toContain("running unattended as one step of a Spaghetti Code Foundry flow");
    expect(sys).toContain("extra");
    expect(buildClaudeArgs({ prompt: "p", cwd: "/w", logFile: "/l" })).not.toContain("--setting-sources");
    expect(buildCodexArgs({ prompt: "p", cwd: "/w", logFile: "/l", sandbox: "read-only", effort: "max" })).toContain('model_reasoning_effort="xhigh"');
  });

  it("lets Claude read the read-only folders and refuses its edits there, through the settings", () => {
    const base = { prompt: "p", cwd: "/w", logFile: "/l" };
    const args = buildClaudeArgs({ ...base, readOnlyDirs: ["/runs/r 1/context/", "/real/runs/r1/context"], sandbox: true, writableDirs: ["/req"] });
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]!);
    expect(settings.permissions.allow).toEqual(["Read(//runs/r 1/context/**)", "Read(//real/runs/r1/context/**)"]);
    expect(settings.permissions.deny).toEqual(
      ["//runs/r 1/context/**", "//real/runs/r1/context/**"].flatMap((p) => [`Edit(${p})`, `Write(${p})`, `NotebookEdit(${p})`]),
    );
    expect(settings.sandbox.filesystem.allowWrite).toEqual(["/req"]);
    expect(args.filter((a) => a === "--add-dir")).toHaveLength(1); // only the writable folder
    expect(args).not.toContain("--allowedTools");
    expect(buildClaudeArgs({ ...base, sandbox: true })).not.toContain("--add-dir");
    expect(buildClaudeArgs(base)).not.toContain("--settings");
  });

  it("the note allows only the Foundry skill block, and keeps the isolation flags", () => {
    expect(FACTORY_AGENT_NOTE).not.toContain("Do not use skills");
    expect(FACTORY_AGENT_NOTE).toContain("<foundry-skills>");
    expect(FACTORY_AGENT_NOTE).toContain("do not use, load or look for any other skill");
    expect(FACTORY_AGENT_NOTE).toContain("win over it");
    expect(FACTORY_AGENT_NOTE).toContain("running unattended");
    expect(FACTORY_AGENT_NOTE).toContain("an earlier prompt of this session");
    const args = buildClaudeArgs({ prompt: "p", cwd: "/w", logFile: "/l", isolated: true, systemPrompt: "extra" });
    expect(args[args.indexOf("--append-system-prompt") + 1]).toBe(FACTORY_AGENT_NOTE + "\n\nextra");
    expect(args).toEqual(expect.arrayContaining(["--strict-mcp-config", "--setting-sources", "project,local", "--disable-slash-commands", "--disallowedTools", "Bash(git push*)"]));
  });

  it("finds the session a step resumes and the skill block it holds", () => {
    const steps = {
      impl: { agent: "claude:anthropic:opus", session_id: "s1", skills_digest: "sha256:x" },
      old: { agent: "claude:anthropic", session_id: "s2" },
      none: { agent: "claude:anthropic", session_id: "", skills_digest: "sha256:y" },
      odd: { agent: "claude:anthropic", session_id: "s3", skills_digest: 7 },
    };
    expect(sessionToResume({}, steps, "claude")).toEqual({ asked: false });
    expect(sessionToResume({ resume: "impl" }, steps, "claude")).toEqual({ asked: true, id: "s1", prevAgent: "claude", holds: "sha256:x" });
    // another agent cannot continue the session
    expect(sessionToResume({ resume: "impl" }, steps, "codex")).toEqual({ asked: true, id: undefined, prevAgent: "claude" });
    expect(sessionToResume({ resume: "old" }, steps, "claude").holds).toBeUndefined();
    expect(sessionToResume({ resume: "none" }, steps, "claude")).toEqual({ asked: true, id: undefined, prevAgent: "claude" });
    expect(sessionToResume({ resume: "odd" }, steps, "claude").holds).toBeUndefined();
  });

  it.each([
    [true, false, undefined, true],
    [false, false, undefined, false],
    [false, false, { loaded: [], omitted: [] }, false],
    [false, false, { loaded: ["a@1.0.0"], omitted: [] }, true],
    [false, false, { loaded: [], omitted: ["a@1.0.0"] }, true],
    [false, true, undefined, true],
  ])("claudeIsolated(%s, %s, %j) is %s", (setting, user, skills, want) => {
    expect(claudeIsolated(setting, user, skills)).toBe(want);
  });

  it("builds codex exec args for new, local and resumed sessions", () => {
    const base = { prompt: "p", cwd: "/w", logFile: "/l", sandbox: "workspace-write" as const };
    expect(buildCodexArgs({ ...base, model: "gpt-5" })).toEqual(["exec", "--json", "--skip-git-repo-check", "-c", 'sandbox_mode="workspace-write"', "-c", 'approval_policy="never"', "-m", "gpt-5", "-C", "/w", "--color", "never", "-"]);
    expect(buildCodexArgs({ ...base, localProvider: "ollama" })).toContain('model_provider="ollama"');
    const r = buildCodexArgs({ ...base, resumeSessionId: "T1" });
    expect(r.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(r.slice(-2)).toEqual(["T1", "-"]);
  });
});

describe("running on other agents and providers", () => {
  let tmp: string;
  let repo: string;
  let runsDir: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "factory-agents-"));
    repo = join(tmp, "repo");
    runsDir = join(tmp, "runs");
    mkdirSync(repo);
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));
  const start = (yaml: string, config = cfg()) => runFlow(parseFlow(yaml), { task: "t", repo, runsDir, claudeBin, config });

  it("a Codex step with allow_commands stops on the marker alone, and not without it", async () => {
    const yaml = (say: string) => `
name: t
workspace: inplace
steps:
  - {id: a, type: claude, agent: codex, model: gpt-5, allow_commands: [images], prompt: "SAY ${say}"}
`;
    const stopped = await start(yaml("REFUSED_COMMAND: npx foo"));
    expect(stopped.status).toBe("stopped");
    expect(stopped.reason).toBe('step "a" is blocked by a refused command: npx foo. Allow it in the flow or install the tool, then resume the run.');
    expect((await start(yaml("done"))).status).toBe("succeeded");
  });

  it("keeps the refused calls in full next to the display list of 5, and leaves out git push", async () => {
    const long = (c: string) => `npx ${"p".repeat(85)}${c}`;
    const prompt = ["DENY Bash git push origin", ...Array.from({ length: 5 }, (_, i) => `DENY Bash c${i} x`), `DENY Bash ${long("a")}`, `DENY Bash ${long("b")}`, "DENY Read /x"].join("\n");
    const r = await runClaude({ prompt, cwd: repo, logFile: join(tmp, "c.log"), claudeBin });
    expect(r.refusals).toHaveLength(8);
    expect(r.refusals![5]).toEqual({ tool: "Bash", command: long("a"), source: "claude" });
    expect(r.refusals![7]).toEqual({ tool: "Read", command: "/x", source: "claude" });
    expect(r.refusals!.some((x) => x.command.includes("git push"))).toBe(false);
    expect(r.denied).toHaveLength(5);
    expect(r.denied!.every((d) => d.length <= 86)).toBe(true);
    expect(buildClaudeArgs({ prompt: "x" })).toContain("Bash(git push*)");
  });

  it("runs a codex step, resumes its session, and records tokens and a cost from the price table", async () => {
    const s = await start(`
name: t
workspace: inplace
steps:
  - {id: a, type: claude, agent: codex, model: gpt-5, prompt: "WRITE out.txt hi"}
  - {id: b, type: claude, agent: codex, resume: a, prompt: "SAY again"}
`);
    expect(s.status).toBe("succeeded");
    const [a, b] = s.history;
    expect(a!.agent).toBe("codex:openai:gpt-5");
    expect(a!.tokens).toEqual({ input: 1000, output: 50, cached: 0 });
    expect(a!.costUsd).toBeCloseTo((1000 * 1.25 + 50 * 10) / 1e6, 12);
    expect(a!.output).toContain('sandbox_mode="workspace-write"');
    expect(b!.output).toBe("again");
    expect(b!.sessionId).toBe(a!.sessionId);

    const t = readTranscript(a!.logFile);
    expect(t.map((e) => e.kind)).toEqual(["tool", "tool", "text", "result"]);
    expect(t[0]).toMatchObject({ name: "Edit", input: { file_path: "out.txt" } });
    expect(t[1]).toMatchObject({ name: "Bash", result: "clean\n", isError: false });
  });

  describe("Codex cost and cached tokens", () => {
    const one = (extra: string, config = cfg(), model = "gpt-5") =>
      start(`
name: t
workspace: inplace
steps:
  - {id: a, type: claude, agent: codex, model: ${model}, prompt: "${extra}SAY ok"}
`, config);

    it("prices a Codex step from the built-in table, with the cached tokens at their own rate", async () => {
      const s = await one("CACHED 400\\n");
      expect(s.history[0]!.tokens).toEqual({ input: 1000, output: 50, cached: 400 });
      expect(s.history[0]!.costUsd).toBeCloseTo((600 * 1.25 + 400 * 0.125 + 50 * 10) / 1e6, 12);
      expect(s.totalCostUsd).toBeCloseTo(s.history[0]!.costUsd!, 12);
    });

    it("lets a configured price win over the built-in one", async () => {
      const s = await one("", cfg({ usage: { prices: { "gpt-5": { input_per_mtok: 2, cached_input_per_mtok: 1, output_per_mtok: 4 } } } }));
      expect(s.history[0]!.costUsd).toBeCloseTo((1000 * 2 + 50 * 4) / 1e6, 12);
    });

    it("leaves the cost out for a model with no price, and adds nothing to the total", async () => {
      const s = await one("", cfg(), "gpt-unknown-9");
      expect(s.status).toBe("succeeded");
      expect(s.history[0]!.costUsd).toBeUndefined();
      expect(s.totalCostUsd).toBe(0);
    });

    it("counts a paid failed try once: in the total, and in earlierCostUsd of the fallback that finished the step", async () => {
      const marker = join(mkdtempSync(join(tmpdir(), "lim-")), "seen");
      const s = await one(`PAID_FAIL\\nCODEX_LIMIT_ONCE ${marker}\\n`, cfg({ router: { fallback: ["codex:openai:gpt-5-mini"] } }));
      const rec = s.history[0]!;
      const failed = (2000 * 1.25 + 100 * 10) / 1e6;
      const final = (1000 * 0.25 + 50 * 2) / 1e6;
      expect(rec.agent).toBe("codex:openai:gpt-5-mini");
      expect(rec.retried?.models).toBe(1);
      expect(rec.earlierCostUsd).toBeCloseTo(failed, 12);
      expect(rec.costUsd).toBeCloseTo(final, 12);
      expect(s.totalCostUsd).toBeCloseTo(failed + final, 12);
    });

    it("counts a paid failed try once after a brief outage, too", async () => {
      const marker = join(mkdtempSync(join(tmpdir(), "cap-")), "seen");
      const s = await one(`PAID_FAIL\\nCODEX_CAPACITY_ONCE ${marker}\\n`);
      const failed = (2000 * 1.25 + 100 * 10) / 1e6;
      expect(s.history[0]!.retried).toEqual({ blips: 1, models: 0 });
      expect(s.history[0]!.earlierCostUsd).toBeCloseTo(failed, 12);
      expect(s.history[0]!.netLostMs).toBeGreaterThan(0);
      // the same step left one short line in the step measures, with the time lost to the network
      const lines = readStepStats().filter((l) => l.runId === s.runId);
      expect(lines).toHaveLength(s.history.length);
      expect(lines[0]).toMatchObject({ step: "a", ok: true, retries: 1, netLostMs: s.history[0]!.netLostMs });
      expect(s.totalCostUsd).toBeCloseTo(failed + (1000 * 1.25 + 50 * 10) / 1e6, 12);
    });

    it("does not count the failed try twice when the run is cancelled during the wait before the retry", async () => {
      const marker = join(mkdtempSync(join(tmpdir(), "cap-")), "seen");
      const stop = new AbortController();
      const s = await runFlow(
        parseFlow(`
name: t
workspace: inplace
steps:
  - {id: a, type: claude, agent: codex, model: gpt-5, prompt: "PAID_FAIL\\nCODEX_CAPACITY_ONCE ${marker}\\nSAY ok"}
`),
        { task: "t", repo, runsDir, claudeBin, config: cfg(), signal: stop.signal, log: (l) => void (l.includes("trying again") && stop.abort()) },
      );
      const failed = (2000 * 1.25 + 100 * 10) / 1e6;
      expect(s.status).toBe("cancelled");
      const summed = s.history.reduce((n, r) => n + (r.costUsd ?? 0), 0);
      expect(summed).toBeCloseTo(failed, 12);
      expect(s.totalCostUsd).toBeCloseTo(failed, 12);
    });
  });

  it("points Claude Code at a local provider, without MCP, at $0", async () => {
    const s = await start(`
name: t
workspace: inplace
steps:
  - {id: a, type: claude, model: "ollama:qwen3-coder:30b", prompt: SHOWENV}
`);
    const out = s.history[0]!.output;
    expect(out).toContain("base=http://localhost:11434 token=ollama haiku=qwen3-coder:30b");
    expect(out).toContain("--strict-mcp-config");
    expect(out).toContain("--model qwen3-coder:30b");
    expect(s.history[0]!.costUsd).toBe(0);
    expect(s.history[0]!.agent).toBe("claude:ollama:qwen3-coder:30b");
  });

  it("falls back to the next model when one hits a usage limit", async () => {
    const s = await start(`
name: t
workspace: inplace
steps:
  - {id: a, type: claude, prompt: "CLAUDE_LIMIT\\nSAY from codex"}
`, cfg({ router: { fallback: ["codex"] } }));
    expect(s.status).toBe("succeeded");
    expect(s.history[0]!.agent).toBe("codex:openai");
    expect(s.history[0]!.output).toBe("from codex");
    expect(s.history[0]!.retried?.models).toBe(1);
  });

  it("keeps the tool times and context size of the earlier try when another model takes over", async () => {
    const s = await start(`
name: t
workspace: inplace
steps:
  - {id: a, type: claude, prompt: "WRITE a.txt x\\nCLAUDE_LIMIT\\nSAY from codex"}
`, cfg({ router: { fallback: ["codex"] } }));
    const rec = s.history[0]!;
    expect(rec.agent).toBe("codex:openai");
    expect(rec.retried?.models).toBe(1);
    // the Claude try that hit the limit made one call; the Codex try reports none
    expect(rec.tools?.calls).toBe(1);
    expect(Number.isInteger(rec.tools?.totalMs)).toBe(true);
    expect(rec.contextTokens).toBe(1110);
  });

  it("keeps the timing of a try only when no try ran before it (#1681)", () => {
    const timed = { ok: true, output: "", tools: { calls: 1, totalMs: 1, maxMs: 1 }, agentTime: { turns: 2, modelMs: 9, toolMs: 1, calls: 1 } };
    // a time-out, then the fallback's success: the fallback's figures cover only itself, so they are dropped
    expect(withoutAgentTime(timed)).not.toHaveProperty("agentTime");
    expect(withoutAgentTime(timed).tools).toEqual(timed.tools);
    expect(timed).toHaveProperty("agentTime");
  });

  it("records where the time of a successful Claude step went, from the stream to the record (#1681)", async () => {
    const s = await start(`
name: t
workspace: inplace
steps:
  - {id: a, type: claude, prompt: "TIMED\\nWRITE a.txt x\\nWRITE b.txt y"}
`, cfg());
    const t = s.history[0]!.agentTime!;
    expect(t).toMatchObject({ turns: 2, calls: 2 });
    expect([t.modelMs, t.toolMs].every((ms) => Number.isSafeInteger(ms) && ms >= 0)).toBe(true);
  });

  it("pauses the run on a usage limit when no fallback is left, and resumes where it stopped", async () => {
    const flow = `
name: t
workspace: inplace
steps:
  - {id: a, type: shell, run: echo before}
  - {id: b, type: claude, prompt: "{{vars.p}}"}
`;
    const s = await runFlow(parseFlow(flow), { task: "t", repo, runsDir, claudeBin, config: cfg(), vars: { p: "CLAUDE_LIMIT" } });
    expect(s.status).toBe("stopped");
    expect(s.reason).toMatch(/^usage limit reached: You've hit your limit .* continues automatically/);
    expect(s.state.next).toBe("b");
    const r = await resumeRun({ runId: s.runId, runsDir, claudeBin, config: cfg() });
    expect(r.status).toBe("stopped"); // still limited (same prompt) — but no visits were used up
    expect(r.state.visits.b ?? 0).toBe(0);
  });

  it("tries a step again when the service is briefly at capacity, instead of failing the story", async () => {
    const marker = join(mkdtempSync(join(tmpdir(), "cap-")), "seen");
    const flow = `
name: t
workspace: inplace
steps:
  - {id: review, type: claude, agent: codex, prompt: "CODEX_CAPACITY_ONCE ${marker}\\nSAY looks fine"}
`;
    const s = await runFlow(parseFlow(flow), { task: "t", repo, runsDir, claudeBin, config: cfg() });
    expect(s.status).toBe("succeeded");
    expect(s.history[0]!.output).toContain("looks fine");
    expect(s.history[0]!.retried).toEqual({ blips: 1, models: 0 });
    const log = readFileSync(liveLogFile(s.runDir), "utf8");
    expect(log).toContain("retry 1 of 2");
    expect(log).not.toContain("no retry left");
  });

  it("pauses as unreachable when the AI service cannot be reached, after two brief retries", async () => {
    const flow = `
name: t
workspace: inplace
steps:
  - {id: b, type: claude, prompt: "{{vars.p}}"}
`;
    const s = await runFlow(parseFlow(flow), { task: "t", repo, runsDir, claudeBin, config: cfg(), vars: { p: "CLAUDE_UNREACHABLE" } });
    expect(s.status).toBe("stopped");
    expect(s.reason).toMatch(/^usage limit reached:/);
    expect(s.history[0]).toMatchObject({ limited: true, unreachable: true, retried: { blips: 2, models: 0 } });
    expect(s.history[0]!.netLostMs).toBeGreaterThan(0);
    const log = readFileSync(liveLogFile(s.runDir), "utf8");
    expect(log).toContain("retry 1 of 2");
    expect(log).toContain("retry 2 of 2");
    expect(log).toContain("no retry left");
    expect(readStepStats().find((l) => l.runId === s.runId)).toMatchObject({ ok: false, failure: "network" });
  });

  it("an overloaded service (529) counts as unreachable, a 429 rate limit does not", async () => {
    const flow = `
name: t
workspace: inplace
steps:
  - {id: b, type: claude, prompt: "{{vars.p}}"}
`;
    const o = await runFlow(parseFlow(flow), { task: "t", repo, runsDir, claudeBin, config: cfg(), vars: { p: "CLAUDE_OVERLOADED" } });
    expect(o.history[0]).toMatchObject({ limited: true, unreachable: true });
    expect(isQuotaError("API Error: 429 rate limit", "")).toBe(true);
    expect(isQuotaError("API Error: 529 overloaded_error", "")).toBe(false);
    expect(isTransientError("429 rate limit exceeded: try again later", "")).toBe(true); // overlap: still a quota error
  });

  it("a true usage limit is limited but not unreachable", async () => {
    const flow = `
name: t
workspace: inplace
steps:
  - {id: b, type: claude, prompt: "{{vars.p}}"}
`;
    const s = await runFlow(parseFlow(flow), { task: "t", repo, runsDir, claudeBin, config: cfg(), vars: { p: "CLAUDE_LIMIT" } });
    expect(s.history[0]!.limited).toBe(true);
    expect(s.history[0]!.unreachable).toBeUndefined();
    expect(s.history[0]!.netLostMs).toBeUndefined();
  });

  it("buildClaudeArgs gives the model no tools only when asked", () => {
    const args = buildClaudeArgs({ prompt: "x", cwd: ".", logFile: "l", noTools: true });
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(buildClaudeArgs({ prompt: "x", cwd: ".", logFile: "l" })).not.toContain("--tools");
  });

  it("buildClaudeArgs is unchanged without tools", () => {
    const o = { prompt: "x", cwd: ".", logFile: "l" };
    expect(buildClaudeArgs(o)).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--disallowedTools", ...SESSION_DENY_RULES]);
    const args = buildClaudeArgs({ ...o, isolated: true, sandbox: true });
    expect(args[args.indexOf("--settings") + 1]).toBe('{"sandbox":{"enabled":true,"autoAllowBashIfSandboxed":true}}');
    expect(args.filter((a) => a === "--settings")).toHaveLength(1);
  });

  it("buildClaudeArgs with tools: only those tools, no hooks, no personal setup", () => {
    const o = { prompt: "x", cwd: ".", logFile: "l", tools: ["Read", "Grep"] };
    const args = buildClaudeArgs(o);
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Grep");
    expect(args[args.indexOf("--settings") + 1]).toBe('{"disableAllHooks":true}');
    expect(args).toContain("--strict-mcp-config");
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("project,local");
    expect(args).not.toContain("--append-system-prompt");
    const both = buildClaudeArgs({ ...o, sandbox: true });
    expect(both.filter((a) => a === "--settings")).toHaveLength(1);
    expect(JSON.parse(both[both.indexOf("--settings") + 1]!)).toEqual({ sandbox: { enabled: true, autoAllowBashIfSandboxed: true }, disableAllHooks: true });
    expect(buildClaudeArgs({ ...o, tools: [] })[buildClaudeArgs({ ...o, tools: [] }).indexOf("--tools") + 1]).toBe("");
    const no = buildClaudeArgs({ ...o, tools: ["Read"], noTools: true });
    expect(no.filter((a) => a === "--tools")).toHaveLength(1);
    expect(no[no.indexOf("--tools") + 1]).toBe("");
  });

  it("pauses the run when the agent is signed out, and says how to sign in", async () => {
    const flow = `
name: t
workspace: inplace
steps:
  - {id: b, type: claude, prompt: "{{vars.p}}"}
`;
    const s = await runFlow(parseFlow(flow), { task: "t", repo, runsDir, claudeBin, config: cfg(), vars: { p: "CLAUDE_SIGNED_OUT" } });
    expect(s.status).toBe("stopped"); // paused and retried later, not failed
    expect(s.reason).toBe(SIGN_IN_REASON);
    expect(s.state.next).toBe("b");
  });

  it("stops as waiting, not failed, when the token expired", async () => {
    resetAiSignIn();
    const s = await start(`
name: t
workspace: inplace
steps:
  - {id: b, type: claude, prompt: "CLAUDE_TOKEN_EXPIRED", on_failure: end}
`);
    expect(s).toMatchObject({ status: "stopped", reason: SIGN_IN_REASON, state: { next: "b" } });
    // no token anywhere and an admin's (ownerless) run: the Foundry has no sign-in
    expect(aiSignIn().missing).toBe(!envAiTokenVar(process.env));
    resetAiSignIn();
  });

  it("knows the sign-in errors, but not a long answer that only quotes them", () => {
    for (const m of ["Failed to refresh OAuth token", "Claude Code can't save to the Keychain", "Claude Code can’t save to the Keychain", "OAuth token has expired"]) {
      expect(isSignInError(m, ""), m).toBe(true);
      expect(isAuthError(undefined, m), m).toBe(true);
      expect(isSignInError(undefined, `${"x".repeat(500)} ${m}`), m).toBe(false);
    }
    expect(isSignInError("invalid api key", "")).toBe(false);
  });

  it("knows which flows need the Claude sign-in, sub-flows included", () => {
    const flow = (steps: string, name = "t") => parseFlow(`name: ${name}\nsteps:\n${steps}`);
    const shell = flow('  - {id: a, type: shell, run: "true"}', "shell");
    const claude = flow("  - {id: a, type: claude, prompt: x}", "claude");
    const flows: Record<string, ReturnType<typeof flow>> = {
      shell,
      claude,
      codex: flow("  - {id: a, type: claude, agent: codex, prompt: x}", "codex"),
      loop: flow("  - {id: a, type: flow, flow: loop}", "loop"),
      outer: flow("  - {id: a, type: flow, flow: claude}", "outer"),
    };
    const load = (name: string) => {
      if (!flows[name]) throw new Error("no such flow");
      return { flow: flows[name]!, path: `/flows/${name}.yaml` };
    };
    const needs = (f: ReturnType<typeof flow>, c = cfg()) => needsClaudeSignIn(f, c, "/repo", load);
    expect(needs(shell)).toBe(false);
    expect(needs(claude)).toBe(true);
    for (const model of ["codex", "ollama:q", "nope:codex:ollama"]) expect(needs(flow(`  - {id: a, type: claude, model: "${model}", prompt: x}`)), model).toBe(model.startsWith("nope"));
    expect(needs(flow("  - {id: a, type: claude, provider: nope, prompt: x}"))).toBe(false);
    expect(needs(claude, cfg({ router: { rules: [{ step: "a", model: "codex" }] } }))).toBe(false);
    for (const [sub, want] of [["shell", false], ["codex", false], ["claude", true], ["outer", true], ["loop", false], ["gone", false]] as const) {
      expect(needs(flow(`  - {id: a, type: flow, flow: ${sub}}`)), sub).toBe(want);
    }
  });

  it("recognises every wording of a plan limit (usage, session, weekly)", async () => {
    const { isLimitError } = await import("../src/agents/targets.js");
    for (const m of ["You've hit your limit · resets 3pm", "You've hit your usage limit", "You've hit your session limit · resets 4:20pm (Europe/Amsterdam)", "Weekly limit reached", "5-hour limit reached"]) {
      expect(isLimitError(m, ""), m).toBe(true);
    }
  });

  it("does not treat a long answer that mentions quota as a limit", async () => {
    const long = "x".repeat(500);
    const s = await start(`
name: t
workspace: inplace
steps:
  - {id: a, type: claude, prompt: "SAY quota exceeded ${long}", pass_if: NEVER}
`, cfg({ router: { fallback: ["codex"] } }));
    expect(s.status).toBe("failed");
    expect(s.history).toHaveLength(1);
  });

  it("does not fall back on ordinary failures", async () => {
    const s = await start(`
name: t
workspace: inplace
steps:
  - {id: a, type: claude, prompt: "ERROR"}
`, cfg({ router: { fallback: ["codex"] } }));
    expect(s.status).toBe("failed");
    expect(s.history[0]!.agent).toBe("claude:anthropic");
  });

  it("continues on a free fallback when the run budget is used up", async () => {
    const flow = `
name: t
workspace: inplace
limits: {max_cost_usd: 0.005}
steps:
  - {id: a, type: claude, prompt: "SAY paid"}
  - {id: b, type: claude, prompt: "SAY free"}
`;
    const paused = await start(flow);
    expect(paused.status).toBe("failed");
    expect(paused.reason).toMatch(/run budget/);

    const s = await start(flow, cfg({ router: { fallback: ["sonnet", "codex"] } }));
    expect(s.status).toBe("succeeded");
    expect(s.history.map((h) => h.agent)).toEqual(["claude:anthropic", "codex:openai"]);
    // Resuming keeps honouring it.
    const r = await resumeRun({ runId: s.runId, runsDir, claudeBin, from: "b", config: cfg({ router: { fallback: ["codex"] } }) });
    expect(r.history.at(-1)!.agent).toBe("codex:openai");
  });

  it("continues on a free fallback when the owner's daily budget is used up", async () => {
    const s = await runFlow(parseFlow(`
name: t
workspace: empty
steps:
  - {id: a, type: claude, prompt: "SAY paid"}
  - {id: b, type: claude, prompt: "SAY free"}
`), {
      task: "t", repo, runsDir, claudeBin, owner: "u1", userDailyBudget: () => 0.005,
      config: cfg({ bot: { name: "Bot", email: "bot@example.com" }, router: { fallback: ["codex"] } }),
    });
    expect(s.status).toBe("succeeded");
    expect(s.history.map((h) => h.agent)).toEqual(["claude:anthropic", "codex:openai"]);
    expect(readFileSync(liveLogFile(s.runDir), "utf8")).toMatch(/the owner's daily budget reached — agent steps continue on/);
  });

  it("the daily cap of the project stops the run although a free fallback is configured or already active (#792)", async () => {
    const flow = parseFlow(`
name: t
workspace: empty
steps:
  - {id: a, type: claude, prompt: "SAY paid"}
  - {id: b, type: claude, prompt: "SAY free"}
  - {id: c, type: claude, prompt: "SAY more"}
`);
    const run = (config: Config, cap: () => number | undefined) => runFlow(flow, {
      task: "t", repo, runsDir, claudeBin, owner: "u1", vars: { github_repo: "acme/a" }, projectDailyBudget: cap, config,
    });
    const conf = (over: Record<string, unknown>) => cfg({ bot: { name: "Bot", email: "bot@example.com" }, ...over });
    // a free fallback is configured: the owner budget would use it, the project cap does not
    const s = await run(conf({ router: { fallback: ["codex"] } }), () => 0.005);
    expect(s.status).toBe("stopped");
    expect(s.reason).toBe(PROJECT_BUDGET_REASON);
    expect(s.history).toHaveLength(1);
    // the fallback is already active (the run budget switched to it): the cap of the project still stops the run
    const t = await runFlow(parseFlow(`
name: t
workspace: empty
limits: {max_cost_usd: 0.005}
steps:
  - {id: a, type: claude, prompt: "SAY paid"}
  - {id: b, type: claude, prompt: "SAY free"}
  - {id: c, type: claude, prompt: "SAY more"}
`), { task: "t", repo, runsDir, claudeBin, owner: "u1", vars: { github_repo: "acme/a" }, projectDailyBudget: () => 0.007, config: conf({ router: { fallback: ["codex"] } }) });
    expect(t.status).toBe("stopped");
    expect(t.reason).toBe(PROJECT_BUDGET_REASON);
  });

  it("does not resume a session across agents", async () => {
    const s = await start(`
name: t
workspace: inplace
steps:
  - {id: a, type: claude, prompt: "SAY first"}
  - {id: b, type: claude, agent: codex, resume: a, prompt: "SAY second"}
`);
    expect(s.status).toBe("succeeded");
    expect(s.history[1]!.sessionId).not.toBe(s.history[0]!.sessionId);
  });
});

describe("routing rules with max_risk", () => {
  const f = parseFlow(`
name: f
defaults: {model: sonnet}
steps:
  - {id: fix, type: claude, prompt: x}
  - {id: cross, type: claude, agent: codex, prompt: x}
`);
  const [fix, cross] = f.steps as ClaudeStep[];
  const rules = (...r: Record<string, unknown>[]) => cfg({ router: { rules: r } });
  const cheap = { step: "^fix$", max_risk: 30, model: "ollama:qwen3-coder:30b" };

  it("allows any risk without max_risk, and needs a score at or below it otherwise", () => {
    expect([undefined, 100].map((r) => riskAllows({}, r))).toEqual([true, true]);
    expect([0, 30, 31, undefined].map((r) => riskAllows({ max_risk: 30 }, r))).toEqual([true, true, false, false]);
    expect([0, 1].map((r) => riskAllows({ max_risk: 0 }, r))).toEqual([true, false]);
  });

  it("picks the rule's model only for a low enough score", () => {
    const c = rules(cheap);
    const label = (risk?: number) => resolveTarget(fix!, f, c, 1, undefined, risk).label;
    expect(label(30)).toBe("claude:ollama:qwen3-coder:30b");
    expect(label(31)).toBe("claude:anthropic:sonnet");
    expect(label()).toBe("claude:anthropic:sonnet");
    expect(resolveTarget(fix!, f, rules(cheap, { model: "opus" }), 1, undefined, 31).label).toBe("claude:anthropic:opus");
  });

  it("names the rule, model, score and limit", () => {
    const match = stepRule(fix!, f, rules({ step: "^other$", model: "opus" }, cheap), 1, undefined, 20)!;
    expect(match.index).toBe(1);
    expect(riskRuleLine(match, 20)).toBe("    · model ollama:qwen3-coder:30b: routing rule 2 (plan risk 20, at or below max_risk 30)");
  });

  it("tries no score and every distinct max_risk before a run has one", () => {
    expect(routerRisks(rules({ model: "opus" }))).toEqual([undefined]);
    expect(routerRisks(rules({ max_risk: 30, model: "a" }, { max_risk: 60, model: "b" }, { max_risk: 30, model: "c" }))).toEqual([undefined, 30, 60]);
  });

  it("the analyst and stepRoute see the same score", () => {
    const c = rules(cheap);
    expect(analystSet(fix!, f, c, 1, undefined, 20)).toEqual({});
    expect(stepRoute(fix!, f, c, 1, undefined, 31)).toBeUndefined();
  });

  it("holds for a Claude sign-in when the rule's model or the step's own model needs it", () => {
    const needs = (step: ClaudeStep, rule: Record<string, unknown>) => needsClaudeSignIn({ ...f, steps: [step] }, rules(rule), "/repo");
    expect(needs(cross!, { max_risk: 30, model: "sonnet" })).toBe(true);
    expect(needs(fix!, { max_risk: 30, model: "codex" })).toBe(true);
    expect(needs(cross!, { max_risk: 30, model: "codex:ollama:x" })).toBe(false);
    expect(needs(cross!, { min_visit: 2, max_risk: 30, model: "sonnet" })).toBe(true);
    expect(needs({ ...cross!, skip_if_signed_out: true }, { max_risk: 30, model: "sonnet" })).toBe(false);
  });

  it("the server's config check takes a whole number from 0 to 100 only", () => {
    const ok = (max_risk: unknown) => ConfigSchema.safeParse({ router: { rules: [{ model: "opus", max_risk }] } }).success;
    expect([0, 50, 100].map(ok)).toEqual([true, true, true]);
    expect([-1, 101, 2.5, "20"].map(ok)).toEqual([false, false, false, false]);
  });
});

describe("a run with a max_risk rule", () => {
  let tmp: string;
  let repo: string;
  let runsDir: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "factory-risk-"));
    repo = join(tmp, "repo");
    runsDir = join(tmp, "runs");
    mkdirSync(repo);
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const config = cfg({ router: { rules: [{ step: "^a$", max_risk: 30, model: "codex" }] } });
  const start = (steps: string, conf = config, limits = "") => runFlow(parseFlow(`
name: t
workspace: inplace
${limits}
steps:
${steps}`), { task: "t", repo, runsDir, claudeBin, config: conf });
  const gate = (out: string) => `  - {id: risk_gate, type: shell, run: 'echo "${out}"'}
  - {id: a, type: claude, prompt: "SAY done"}
`;
  const log = (runDir: string) => readFileSync(liveLogFile(runDir), "utf8");
  const line = "routing rule 1 (plan risk 20, at or below max_risk 30)";

  it("routes by the stored score, also after a resume", async () => {
    const s = await start(gate("RISK: 20"));
    expect(s.history.at(-1)!.agent).toBe("codex:openai");
    expect(log(s.runDir)).toContain(line);
    const r = await resumeRun({ runId: s.runId, runsDir, claudeBin, from: "a", config });
    expect(r.history.at(-1)!.agent).toBe("codex:openai");
    expect(log(r.runDir).split(line)).toHaveLength(3);
  });

  it("does not name the rule when the budget fallback picked the model", async () => {
    const conf = cfg({ router: { rules: config.router.rules, fallback: ["codex:gpt-5"] } });
    const s = await start(`  - {id: paid, type: claude, prompt: "SAY paid"}\n${gate("RISK: 20")}`, conf, "limits: {max_cost_usd: 0.005}");
    expect(s.history.at(-1)!.agent).toBe("codex:openai:gpt-5");
    expect(log(s.runDir)).not.toContain("routing rule");
  });
});

describe("evals", () => {
  it("withModel overrides agent and provider on every agent step", () => {
    const f = withModel(parseFlow(`
name: f
defaults: {agent: codex}
steps:
  - {id: a, type: claude, agent: codex, provider: openai, prompt: x}
`), "ollama:qwen3-coder");
    expect(f.name).toBe("f@ollama:qwen3-coder");
    const s = f.steps[0] as ClaudeStep;
    expect([s.agent, s.provider, s.model, f.defaults.agent]).toEqual([undefined, undefined, "ollama:qwen3-coder", undefined]);
  });
});

describe("Codex isolation arguments", () => {
  const base = { prompt: "p", cwd: "/w", logFile: "/l", sandbox: "workspace-write" as const };
  const withFlag = (a: string[], at: number) => [...a.slice(0, at), "--ignore-user-config", ...a.slice(at)];
  const only = (a: string[], p: string) => a.filter((x) => x.startsWith(p));

  it("ignoreUserConfig adds only the flag, right after --skip-git-repo-check", () => {
    const plain = buildCodexArgs(base);
    const on = buildCodexArgs({ ...base, ignoreUserConfig: true });
    expect(on).toEqual(withFlag(plain, 3));
    expect(on[2]).toBe("--skip-git-repo-check");
    const rPlain = buildCodexArgs({ ...base, resumeSessionId: "T1" });
    const rOn = buildCodexArgs({ ...base, resumeSessionId: "T1", ignoreUserConfig: true });
    expect(rOn).toEqual(withFlag(rPlain, 4));
    for (const a of [on, rOn]) {
      expect(only(a, "sandbox_mode=")).toEqual(only(plain, "sandbox_mode="));
      expect(only(a, "approval_policy=")).toEqual(only(plain, "approval_policy="));
    }
  });

  it("a reviewer has the flag once, unless ignoreUserConfig is false", () => {
    for (const ignoreUserConfig of [undefined, true]) {
      expect(buildCodexArgs({ ...base, reviewer: true, ignoreUserConfig }).filter((x) => x === "--ignore-user-config")).toHaveLength(1);
    }
    const off = buildCodexArgs({ ...base, reviewer: true, ignoreUserConfig: false });
    expect(off).not.toContain("--ignore-user-config");
    expect(off).toContain("mcp_servers={}");
    expect(off).toContain("features.codex_hooks=false");
  });

  it("a clean session adds the two overrides once (also for a reviewer) and no flag", () => {
    for (const reviewer of [false, true]) {
      const a = buildCodexArgs({ ...base, clean: true, reviewer, ignoreUserConfig: false });
      expect(a.filter((x) => x === "mcp_servers={}")).toHaveLength(1);
      expect(a.filter((x) => x === "features.codex_hooks=false")).toHaveLength(1);
      expect(a).not.toContain("--ignore-user-config");
    }
    expect(buildCodexArgs(base)).not.toContain("mcp_servers={}");
  });

  it("noNetwork switches off the network of the workspace-write sandbox only", () => {
    const net = "sandbox_workspace_write.network_access=false";
    expect(buildCodexArgs({ ...base, noNetwork: true })).toContain(net);
    expect(buildCodexArgs({ ...base, noNetwork: false })).not.toContain(net);
    for (const sandbox of ["read-only", "danger-full-access"] as const) expect(buildCodexArgs({ ...base, sandbox, noNetwork: true })).not.toContain(net);
  });

  it("no combination passes --ignore-rules", () => {
    for (const reviewer of [false, true]) for (const clean of [false, true]) for (const ignoreUserConfig of [undefined, false, true]) for (const agentNote of [false, true]) for (const resumeSessionId of [undefined, "T"]) for (const localProvider of [undefined, "ollama"]) {
      expect(buildCodexArgs({ ...base, reviewer, clean, ignoreUserConfig, agentNote, resumeSessionId, localProvider })).not.toContain("--ignore-rules");
    }
  });

  it("CODEX_AGENT_NOTE names the setup and the skills block, and is about Codex", () => {
    expect(CODEX_AGENT_NOTE).toContain("unattended");
    expect(CODEX_AGENT_NOTE).toContain("<foundry-skills>");
    expect(CODEX_AGENT_NOTE).toContain("~/.codex");
    expect(CODEX_AGENT_NOTE).not.toContain("~/.claude");
  });
});

describe("codexExecFlags", () => {
  const calls: string[][] = [];
  const run = (_b: string, a: string[]) => {
    calls.push(a);
    return "  --json\n  --ignore-user-config  Skip\n -m";
  };
  beforeEach(() => {
    resetCodexFlagsCache();
    calls.length = 0;
  });

  it("parses the help text", async () => {
    const f = await codexExecFlags("c1", { run });
    expect(f.has("--json")).toBe(true);
    expect(f.has("--ignore-user-config")).toBe(true);
    expect(f.has("-m")).toBe(false);
  });

  it("gives an empty set on a throw and caches it", async () => {
    let n = 0;
    const bad = () => {
      n++;
      throw new Error("x");
    };
    expect((await codexExecFlags("c2", { run: bad })).size).toBe(0);
    expect((await codexExecFlags("c2", { run: bad })).size).toBe(0);
    expect(n).toBe(1);
  });

  it("reads each form once and keeps them apart", async () => {
    await codexExecFlags("c3", { run });
    await codexExecFlags("c3", { run });
    await codexExecFlags("c3", { run, resume: true });
    await codexExecFlags("c3", { run, resume: true });
    expect(calls).toEqual([["exec", "--help"], ["exec", "resume", "--help"]]);
  });

  it("reads again after a reset or after 10 minutes", async () => {
    const t0 = 1_000_000;
    await codexExecFlags("c4", { run, now: t0 });
    await codexExecFlags("c4", { run, now: t0 + 599_999 });
    expect(calls).toHaveLength(1);
    await codexExecFlags("c4", { run, now: t0 + 600_000 });
    expect(calls).toHaveLength(2);
    resetCodexFlagsCache();
    await codexExecFlags("c4", { run, now: t0 + 600_000 });
    expect(calls).toHaveLength(3);
  });
});

describe("Keychain commands in a Codex step", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "cx-keychain-"));
    for (const d of ["repo", "bin", "codex"]) mkdirSync(join(tmp, d));
    // a fake Keychain: no test reaches the real `security`
    writeFileSync(join(tmp, "bin", "security"), `#!/bin/sh\necho "$*" >> "${join(tmp, "security.log")}"\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${join(tmp, "bin")}${delimiter}${process.env.PATH}`);
    vi.stubEnv("CODEX_HOME", join(tmp, "codex"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(tmp, { recursive: true, force: true });
  });

  it.each([["workspace-write", ""], ["danger-full-access", "permission_mode: bypassPermissions, "]])("are refused by the wrapper (%s)", async (mode, extra) => {
    const commands = ["security dump-keychain", "security find-generic-password -s x", "security find-internet-password -s h", "security delete-generic-password -s x", "security -q find-generic-password -s x", "security -i", "security list-keychains"];
    const prompt = commands.map((c) => `RUN ${c}`).join("\n");
    const flow = parseFlow(`
name: t
workspace: inplace
steps:
  - {id: a, type: claude, agent: codex, ${extra}prompt: ${JSON.stringify(prompt)}}
`);
    const s = await runFlow(flow, { task: "t", repo: join(tmp, "repo"), runsDir: join(tmp, "runs"), claudeBin, config: cfg({ isolate_agents: false }) });
    expect(s.status, s.reason).toBe("succeeded");
    const out = s.history[0]!.output;
    expect(out).toContain(`sandbox_mode="${mode}"`);
    for (const c of commands.slice(0, -1)) expect(out).toContain(`ran 1 ${c}`);
    expect(out).toContain("ran 0 security list-keychains");
    expect(readFileSync(join(tmp, "security.log"), "utf8")).toBe("list-keychains\n");
  });
});

describe("why a model was picked (#2109)", () => {
  it("picks the first target by the budget fallback, then the analyst's trial, then a matching router rule, else the flow", () => {
    expect(firstModelPick({ budgetFallback: true, tuned: true, ruleModel: "sonnet" })).toBe("fallback");
    expect(firstModelPick({ budgetFallback: false, tuned: true, ruleModel: "sonnet" })).toBe("trial");
    expect(firstModelPick({ budgetFallback: false, tuned: false, ruleModel: "sonnet" })).toBe("routing-rule");
    expect(firstModelPick({ budgetFallback: false, tuned: false, ruleModel: undefined })).toBe("flow");
  });

  it("gives a target that took over from an earlier one the pick fallback, whatever the first pick was", () => {
    expect(modelPickOf("routing-rule", "claude:anthropic:opus")).toBe("fallback");
    expect(modelPickOf("trial", "claude:anthropic:opus")).toBe("fallback");
    expect(modelPickOf("flow", undefined)).toBe("flow");
    expect(modelPickOf("routing-rule", undefined)).toBe("routing-rule");
  });
});

describe("the model id an agent reports (#2109)", () => {
  it("reads it from the Claude init line, or the first main-session assistant line, and from the Codex thread.started line", () => {
    expect(claudeReportedModel({ type: "system", subtype: "init", model: "claude-opus-4-5-20251101" })).toBe("claude-opus-4-5-20251101");
    expect(claudeReportedModel({ type: "assistant", message: { model: "claude-sonnet-4-5" } })).toBe("claude-sonnet-4-5");
    // a sub-agent line, another line type, a system line that is not init, and a value that is not a model label say nothing
    expect(claudeReportedModel({ type: "assistant", parent_tool_use_id: "toolu_1", message: { model: "claude-haiku" } })).toBeUndefined();
    expect(claudeReportedModel({ type: "user", message: { model: "claude-sonnet-4-5" } })).toBeUndefined();
    expect(claudeReportedModel({ type: "system", subtype: "hook", model: "claude-sonnet-4-5" })).toBeUndefined();
    expect(claudeReportedModel({ type: "system", subtype: "init", model: "two words" })).toBeUndefined();
    expect(claudeReportedModel({ type: "system", subtype: "init", model: 7 })).toBeUndefined();
    expect(claudeReportedModel(null)).toBeUndefined();
    expect(claudeReportedModel("text")).toBeUndefined();
    expect(codexReportedModel({ type: "thread.started", thread_id: "t", model: "gpt-5-codex" })).toBe("gpt-5-codex");
    expect(codexReportedModel({ type: "turn.started", model: "gpt-5-codex" })).toBeUndefined();
    expect(codexReportedModel({ type: "thread.started", thread_id: "t" })).toBeUndefined();
    expect(codexReportedModel({ type: "thread.started", model: "a\nb" })).toBeUndefined();
    expect(codexReportedModel(undefined)).toBeUndefined();
  });
});
