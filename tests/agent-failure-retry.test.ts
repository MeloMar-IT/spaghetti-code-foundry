// test-budget: the engine cases run the fake claude 9 times and the adapter cases run the fake codex and copilot once each (about 5 s).
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { isAgentCrash } from "../src/errors.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { liveLogFile } from "../src/engine/state.js";
import { isAuthError } from "../src/agents/targets.js";
import { agentFailureRetries, agentOutageRetry, agentOutageSpent, agentOutageStopLine,agentRetryAction, noRetryLeft, shellRetryAction, shellRetryLine, stepRetryAction, type StepRetryAsk } from "../src/engine/transient-retry.js";
import { parseFlow } from "../src/flow/load.js";
import { runCodex } from "../src/steps/codex.js";
import { setCopilotToken } from "../src/auth/copilot-token.js";
import { runCopilot } from "../src/steps/copilot.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

const claudeBin = resolve("tests/fixtures/fake-claude.mjs");

beforeEach(() => {
  vi.stubEnv("FACTORY_TRANSIENT_RETRY_MS", "10,10");
  vi.stubEnv("FACTORY_AGENT_FAILURE_RETRIES", "2");
});
afterEach(() => vi.unstubAllEnvs());

const crash = "claude exited with code 1 and no result. ";
const base: StepRetryAsk = { stepType: "claude", ownFailurePath: false, error: crash, output: "", accessFailed: false, tries: 0, agentRetries: 2 };

describe("isAgentCrash", () => {
  it("is true for a crash and false for anything else", () => {
    for (const e of [crash, "codex exited with code 2. y", "copilot exited with code 1. z", "claude result: error_during_execution"]) expect(isAgentCrash(e), e).toBe(true);
    for (const e of ["timed out", "cancelled", "claude result: error_max_turns", "claude result: error_max_budget_usd", "exit code 1", "", undefined]) expect(isAgentCrash(e), String(e)).toBe(false);
  });
});

describe("agentRetryAction", () => {
  it("retries up to the limit, then stops", () => {
    vi.stubEnv("FACTORY_TRANSIENT_RETRY_MS", "10,20");
    expect(agentRetryAction(base)).toEqual({ attempt: 1, of: 2, waitMs: 10, cause: "agent" });
    expect(agentRetryAction({ ...base, tries: 1 })).toEqual({ attempt: 2, of: 2, waitMs: 20, cause: "agent" });
    expect(agentRetryAction({ ...base, tries: 2 })).toBeUndefined();
  });

  it("does nothing with no limit or with the limit at 0", () => {
    expect(agentRetryAction({ ...base, agentRetries: 0 })).toBeUndefined();
    expect(agentRetryAction({ ...base, agentRetries: undefined })).toBeUndefined();
  });

  it("retries a structured execution failure the text does not name as a crash", () => {
    const turn = { ...base, error: "the fake Codex turn failed mid-work", crashed: true };
    expect(agentRetryAction(turn)).toEqual({ attempt: 1, of: 2, waitMs: 10, cause: "agent" });
    expect(agentRetryAction({ ...base, error: "the fake Codex turn failed mid-work" })).toBeUndefined();
  });

  it("does not retry a structured failure that is a sign-in error", () => {
    expect(agentRetryAction({ ...base, error: "unexpected status 401 Unauthorized", crashed: true })).toBeUndefined();
  });

  it("does not retry a step whose repository or connector effects may have run, and they would repeat", () => {
    expect(agentRetryAction({ ...base, externalEffects: true })).toBeUndefined();
  });

  it("retries a crash of a step with repository operations when none ran, up to the limit", () => {
    const none = { ...base, externalEffects: false };
    expect(agentRetryAction(none)).toEqual({ attempt: 1, of: 2, waitMs: 10, cause: "agent" });
    expect(agentRetryAction({ ...none, tries: 1 })).toMatchObject({ attempt: 2, of: 2 });
    expect(agentRetryAction({ ...none, tries: 2 })).toBeUndefined();
    expect(noRetryLeft({ stepType: "claude", ownFailurePath: false, error: crash, ranAndFailed: true, tries: 2, externalEffects: false })).toBe(true);
  });

  it("does not retry what is not a crash of an agent step", () => {
    const no = (over: Partial<StepRetryAsk>) => expect(agentRetryAction({ ...base, ...over }), JSON.stringify(over)).toBeUndefined();
    no({ stepType: "shell" });
    no({ stepType: "flow" });
    no({ stepType: "parallel" });
    no({ ownFailurePath: true });
    no({ accessFailed: true });
    no({ envFailed: true });
    no({ ranAndFailed: false });
    no({ error: "timed out" });
    no({ error: "cancelled" });
    no({ error: "claude result: error_max_turns" });
    no({ error: "claude result: error_max_budget_usd" });
    no({ error: "claude result: success" });
    no({ output: "HTTP 401: bad credentials" });
  });
});

describe("stepRetryAction", () => {
  it("sends a shell step to the shell rules and an agent step to the agent rules", () => {
    const shell: StepRetryAsk = { stepType: "shell", ownFailurePath: false, error: "exit code 1", output: "503 Service Unavailable", accessFailed: false, tries: 0 };
    expect(stepRetryAction(shell)).toEqual(shellRetryAction(shell));
    expect(stepRetryAction(shell)?.cause).toBe("outage");
    expect(stepRetryAction(base)).toEqual(agentRetryAction(base));
    expect(shellRetryAction(base)).toBeUndefined();
  });
});

describe("noRetryLeft", () => {
  it("tells when the last line is due", () => {
    const o = { stepType: "shell" as const, ownFailurePath: false, error: "exit code 1", ranAndFailed: true, tries: 1 };
    expect(noRetryLeft(o)).toBe(true);
    expect(noRetryLeft({ ...o, ownFailurePath: true })).toBe(false);
    expect(noRetryLeft({ ...o, ownFailurePath: true, notRun: true })).toBe(true);
    const a = { ...o, stepType: "claude" as const, error: crash };
    expect(noRetryLeft(a)).toBe(true);
    expect(noRetryLeft({ ...a, error: "timed out" })).toBe(false);
    expect(noRetryLeft({ ...a, tries: 0 })).toBe(false);
    expect(noRetryLeft({ ...a, ownFailurePath: true })).toBe(false);
    expect(noRetryLeft({ ...a, externalEffects: true })).toBe(false);
    expect(noRetryLeft({ ...a, error: "the fake Codex turn failed mid-work", crashed: true })).toBe(true);
  });
});

describe("agentFailureRetries", () => {
  it("reads 0 to 5 and falls back to 2", () => {
    const read = (v: string): number => {
      vi.stubEnv("FACTORY_AGENT_FAILURE_RETRIES", v);
      return agentFailureRetries();
    };
    expect(read("0")).toBe(0);
    expect(read("5")).toBe(5);
    for (const v of ["", "x", "-1", "9", " 1 "]) expect(read(v), v).toBe(2);
  });
});

describe("the retry line", () => {
  it("shows the first line of the error", () => {
    const a = { attempt: 1, of: 2, waitMs: 60000, cause: "agent" as const };
    expect(shellRetryLine("x", "claude exited with code 1 and no result. boom", "", a)).toBe("    ↻ x: claude exited with code 1 and no result. boom — trying again in 60s (retry 1 of 2)");
  });
});

describe("the adapters report a crash with a structured flag", () => {
  let tmp: string;
  let kc: FakeKeychain;
  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "agent-crash-adapters-"));
    vi.stubEnv("FACTORY_HOME", join(tmp, "data"));
    kc = fakeKeychain();
    await setCopilotToken("fake-" + "Cp4".repeat(10)); // a fake token, built at run time
    // the fake Copilot is a script, not a program: a shell wrapper runs it with node
    const wrapper = join(tmp, "copilot");
    writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${resolve("tests/fixtures/fake-copilot.mjs")}" "$@"\n`);
    chmodSync(wrapper, 0o755);
  });
  afterAll(() => {
    kc.remove();
    vi.unstubAllEnvs();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("Codex: a turn that fails with its own message is a crash", async () => {
    const r = await runCodex({ codexBin: resolve("tests/fixtures/fake-codex.mjs"), prompt: "FAIL_TURN", cwd: tmp, sandbox: "read-only", logFile: join(tmp, "codex.log") });
    expect(r.ok).toBe(false);
    expect(r.error).toBe("the fake Codex turn failed mid-work");
    expect(r.crashed).toBe(true);
    expect(agentRetryAction({ ...base, error: r.error, crashed: r.crashed })).toBeDefined();
  });

  it("Copilot: a session error is a crash", async () => {
    mkdirSync(join(tmp, "copilot-home"), { recursive: true });
    const r = await runCopilot({ prompt: "ERROR", cwd: tmp, logFile: join(tmp, "copilot.log"), copilotHome: join(tmp, "copilot-home"), write: false, copilotBin: join(tmp, "copilot") });
    expect(r.ok).toBe(false);
    expect(r.error).toBe("something broke");
    expect(r.crashed).toBe(true);
  });
});

describe("the engine", () => {
  let tmp: string;
  let repo: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "agent-retry-"));
    repo = join(tmp, "repo");
    mkdirSync(repo);
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const cfg = ConfigSchema.parse({ isolate_agents: false, protected_branches: [] });
  const runsDir = (): string => join(tmp, "runs");
  const flowOf = (prompt: string) => parseFlow(`
name: t
workspace: inplace
steps:
  - {id: x, type: claude, prompt: ${JSON.stringify(prompt)}}
`);
  const go = (prompt: string, more: Record<string, unknown> = {}) =>
    runFlow(flowOf(prompt), { task: "t", repo, runsDir: runsDir(), claudeBin, config: cfg, ...more });
  const recordsOf = (s: { history: { id: string; ok: boolean }[] }) => s.history.filter((r) => r.id === "x");
  const logOf = (s: { runDir: string }): string => readFileSync(liveLogFile(s.runDir), "utf8");

  it("retries a crash once, keeping the work the crashed try left, and then succeeds", async () => {
    const once = join(tmp, "once");
    const s = await go(`WRITE partial.txt half-done\nNO_RESULT_ONCE ${once}\nSAY done`);
    expect(s.status).toBe("succeeded");
    expect(recordsOf(s).map((r) => r.ok)).toEqual([false, true]);
    expect(existsSync(join(repo, "partial.txt"))).toBe(true);
    expect(logOf(s)).toContain("↻ x:");
    expect(logOf(s)).toContain("retry 1 of 2");
  });

  it("stops after the limit and fails as before", async () => {
    const s = await go("NO_RESULT");
    expect(s.status).toBe("failed");
    expect(recordsOf(s)).toHaveLength(3);
    expect(logOf(s)).toContain("retry 2 of 2");
    expect(logOf(s)).toContain("no retry left");
  });

  it("does not retry an agent step inside a sub-flow", async () => {
    const dir = join(repo, ".claude-factory", "flows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "sub.yaml"), 'name: sub\nworkspace: inplace\nsteps:\n  - {id: x, type: claude, prompt: "NO_RESULT"}\n');
    const f = parseFlow("name: t\nworkspace: inplace\nsteps:\n  - {id: s, type: flow, flow: sub}\n");
    const s = await runFlow(f, { task: "t", repo, runsDir: runsDir(), claudeBin, config: cfg });
    expect(s.status).toBe("failed");
    expect(s.history.filter((r) => r.id.endsWith("x"))).toHaveLength(1);
    expect(logOf(s)).not.toContain("↻");
  });

  it("keeps the retries used when a restart happens during the wait", async () => {
    vi.stubEnv("FACTORY_TRANSIENT_RETRY_MS", "60000,60000");
    const ac = new AbortController();
    const first = await go("NO_RESULT", { signal: ac.signal, log: (line: string) => { if (line.includes("↻")) ac.abort(); } });
    expect(first.status).toBe("cancelled");
    expect(recordsOf(first)).toHaveLength(1);

    vi.stubEnv("FACTORY_TRANSIENT_RETRY_MS", "10,10");
    const s = await resumeRun({ runId: first.runId, runsDir: runsDir(), claudeBin, config: cfg });
    expect(s.status).toBe("failed");
    expect(recordsOf(s)).toHaveLength(3);
    expect(logOf(s).split("retry 1 of 2").length - 1).toBe(1);
  });
});

describe("agentOutageRetry", () => {
  const waits = [10, 20];
  const error = "API Error: 529 overloaded_error";

  it("retries up to the limit, then stops", () => {
    expect(agentOutageRetry({ error, output: "", used: 0, waits })).toEqual({ attempt: 1, of: 2, waitMs: 10, cause: "outage" });
    expect(agentOutageRetry({ error, output: "", used: 1, waits })).toEqual({ attempt: 2, of: 2, waitMs: 20, cause: "outage" });
    expect(agentOutageRetry({ error, output: "", used: 2, waits })).toBeUndefined();
  });

  it("finds the transient text in the output", () => {
    expect(agentOutageRetry({ error: "exit code 1", output: "503 Service Unavailable", used: 0, waits })).toBeDefined();
  });

  it("does not retry a real failure", () => {
    for (const e of ["claude result: error_max_turns", "claude exited with code 1 and no result. boom", "timed out", "", undefined]) {
      expect(agentOutageRetry({ error: e, output: "", used: 0, waits })).toBeUndefined();
    }
  });

  it("does not retry a sign-in error", () => {
    const o = { error: "503 Service Unavailable", output: "HTTP 401: bad credentials", used: 0, waits };
    expect(isAuthError(o.error, o.output)).toBe(true);
    expect(agentOutageRetry(o)).toBeUndefined();
  });

  it("does not retry with no waits", () => {
    expect(agentOutageRetry({ error, output: "", used: 0, waits: [] })).toBeUndefined();
  });

  it("says when the retries are spent", () => {
    expect(agentOutageSpent({ error, output: "", used: 2, waits })).toBe(true);
    expect(agentOutageSpent({ error, output: "", used: 1, waits })).toBe(false);
    expect(agentOutageSpent({ error, output: "", used: 0, waits })).toBe(false);
    expect(agentOutageSpent({ error: "timed out", output: "", used: 2, waits })).toBe(false);
    expect(agentOutageSpent({ error, output: "HTTP 401: bad credentials", used: 2, waits })).toBe(false);
  });

  it("writes the lines in the shared format", () => {
    expect(shellRetryLine("claude:anthropic", error, "", { attempt: 1, of: 2, waitMs: 60000, cause: "outage" })).toBe(
      "    ↻ claude:anthropic: API Error: 529 overloaded_error — trying again in 60s (retry 1 of 2)",
    );
    expect(agentOutageStopLine("claude:anthropic")).toBe("    ! claude:anthropic: still unavailable — no retry left, the run pauses");
  });
});
