// Copilot as an agent: targets, refusals, resume decisions and the engine around the runner (the fake CLI and Keychain).
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { accountIdFor } from "../src/agents/ai-account-env.js";
import { refusedCommand } from "../src/agents/command-allow.js";
import { copilotStatus, testSpec } from "../src/agents/health.js";
import { specReadiness, type ReadinessFacts } from "../src/agents/readiness.js";
import { copilotRefusal, copilotResume, copilotSessionGone, needsHandoff } from "../src/agents/run.js";
import { agentName, isAuthError, isLimitError, isTransientError, specOf, toTarget } from "../src/agents/targets.js";
import { setCopilotToken } from "../src/auth/copilot-token.js";
import { ConfigSchema, type Config } from "../src/config.js";
import { shortEnv } from "../src/engine/short-env.js";
import { resumeRun, runFlow, type RunSummary } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";
import type { ClaudeStep } from "../src/flow/schema.js";
import { runCopilot } from "../src/steps/copilot.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

const FAKE = resolve("tests/fixtures/fake-copilot.mjs");
// Built at run time, so this file holds no token-shaped string.
const TOKEN = "fake-" + "Cp4".repeat(10);
const STRAY = "stray-" + "Zz1".repeat(10);
const VARS = ["FACTORY_HOME", "FACTORY_COPILOT_BIN", "COPILOT_GITHUB_TOKEN", "CODEX_HOME"];
const codexBin = resolve("tests/fixtures/fake-codex.mjs");
const base = { isolate_agents: false, protected_branches: [] };
const config = ConfigSchema.parse(base);

let dir: string;
let bin: string;
let started: string;
let kc: FakeKeychain;
let n = 0;
const saved: Record<string, string | undefined> = {};

function program(name: string, body: string): string {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "copilot-agent-"));
  started = join(dir, "started");
  bin = program("copilot", `echo run >> "${started}"\nexec "${process.execPath}" "${FAKE}" "$@"`);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  for (const k of VARS) saved[k] = process.env[k];
  for (const k of VARS) delete process.env[k];
  process.env.FACTORY_HOME = join(dir, `data-${++n}`);
  process.env.FACTORY_COPILOT_BIN = bin;
  process.env.CODEX_HOME = join(dir, `codex-${n}`);
  kc = fakeKeychain();
  rmSync(started, { force: true });
});
afterEach(() => {
  kc.remove();
  for (const k of VARS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("Copilot targets", () => {
  const target = (spec: string, c: Config = config) => toTarget(specOf(spec, c), c);

  it("resolves the three spec forms, with the implied github provider", () => {
    expect(target("copilot")).toMatchObject({ label: "copilot:github", free: true, provider: { kind: "github" } });
    expect(target("copilot:gpt-5").label).toBe("copilot:github:gpt-5");
    expect(target("copilot:github:gpt-5")).toMatchObject({ label: "copilot:github:gpt-5", model: "gpt-5", free: true });
    const own = ConfigSchema.parse({ providers: { github: { kind: "github", default_model: "m" } } });
    expect(target("copilot", own).label).toBe("copilot:github:m");
  });

  it("refuses a wrong agent and provider pair", () => {
    expect(() => toTarget({ agent: "codex", provider: "github" }, config)).toThrow("use agent copilot");
    expect(() => toTarget({ agent: "claude" }, config, { provider: "github" })).toThrow("use agent copilot");
    expect(() => target("copilot:openai:x")).toThrow("GitHub Copilot can only use the github provider");
  });

  it("names the agent, and leaves a spec without copilot as it was", () => {
    expect(agentName("copilot:github:x")).toBe("Copilot");
    expect(specOf("github:x", config)).toEqual({ model: "github:x" });
  });
});

describe("what the rest of the code knows about Copilot", () => {
  it("counts the refused-command marker alone, as for Codex", () => {
    expect(refusedCommand({ agent: "copilot", output: "done\nREFUSED_COMMAND: make all" })).toBe("make all");
  });

  it("uses no AI account", () => {
    expect(accountIdFor({ claude: "a", codex: "b" }, toTarget({ agent: "copilot" }, config))).toBeUndefined();
  });

  it("gets no login variable in the short environment", () => {
    const source = { PATH: "/bin", ANTHROPIC_API_KEY: "x", OPENAI_API_KEY: "x", CODEX_API_KEY: "x", COPILOT_GITHUB_TOKEN: "x", CODEX_HOME: "/c" };
    expect(shortEnv({}, config, { agent: "copilot", kind: "github" }, source)).toEqual({ PATH: "/bin" });
  });

  it("is ready only when installed and signed in", () => {
    const facts = (copilot?: ReadinessFacts["copilot"]): ReadinessFacts => ({ setup: { items: [] }, providers: [], ...(copilot ? { copilot } : {}) });
    const state = (copilot?: ReadinessFacts["copilot"]) => specReadiness("copilot", config, facts(copilot));
    expect(state().state).toBe("not-checked");
    expect(state({ installed: false }).state).toBe("not-installed");
    expect(state({ installed: true, loggedIn: false })).toMatchObject({ state: "signed-out", detail: expect.stringContaining("scf auth set-copilot-token") });
    expect(state({ installed: true, loggedIn: true })).toMatchObject({ state: "ready", ready: true });
  });

  it("checks the program without the server's Copilot variable", async () => {
    process.env.FACTORY_COPILOT_BIN = program(`version-${n}`, 'if [ -n "$COPILOT_GITHUB_TOKEN" ]; then echo leaked; else echo 1.0.0; fi');
    process.env.COPILOT_GITHUB_TOKEN = STRAY;
    expect(await copilotStatus()).toMatchObject({ installed: true, version: "1.0.0", loggedIn: false });
    setCopilotToken(TOKEN);
    expect(await copilotStatus()).toMatchObject({ loggedIn: true });
  });

  it("shows an unreadable secret store in the status and the readiness, without asking for a new token", async () => {
    process.env.FACTORY_COPILOT_BIN = program(`readable-${n}`, "echo 1.0.0");
    setCopilotToken(TOKEN);
    kc.fail("find");
    const status = await copilotStatus();
    expect(status).toMatchObject({ loggedIn: false, detail: expect.stringContaining("secret store could not be read") });
    const readiness = specReadiness("copilot", config, { setup: { items: [] }, providers: [], copilot: status });
    expect(readiness).toMatchObject({ state: "signed-out", detail: status.detail });
    expect(readiness.detail).not.toContain("set-copilot-token");
  });

  it("starts nothing in the provider test without a token", async () => {
    expect((await testSpec("copilot", config)).error).toContain("scf auth set-copilot-token");
    expect(existsSync(started)).toBe(false);
  });
});

describe("copilotRefusal", () => {
  const step = (over: Partial<ClaudeStep> = {}) => ({ id: "a", type: "claude", prompt: "p", ...over }) as ClaudeStep;
  const refusal = (o: { step?: Partial<ClaudeStep>; owner?: string; workspace?: string; container?: boolean; flow?: boolean; config?: boolean } = {}) =>
    copilotRefusal(
      step(o.step),
      { flow: { sandbox: { claude: o.flow }, defaults: {} } } as unknown as Parameters<typeof copilotRefusal>[1],
      {
        summary: { owner: o.owner, workspace: o.workspace },
        container: o.container ? {} : undefined,
        config: { sandbox: { claude: o.config } },
      } as unknown as Parameters<typeof copilotRefusal>[2],
    );

  it("allows a plain admin step", () => {
    expect(refusal()).toBeUndefined();
  });

  it("refuses every run that is not safe yet, in words no retry rule matches", () => {
    const cases = [
      { owner: "someone@example.invalid" },
      { workspace: "team-a" },
      { container: true },
      { step: { repo_ops: ["commit"] } as Partial<ClaudeStep> },
      { step: { sandbox: true } },
      { flow: true },
      { config: true },
    ];
    for (const c of cases) {
      const why = refusal(c);
      expect(why, JSON.stringify(c)).toContain("GitHub Copilot steps cannot run");
      expect([isLimitError(why, ""), isAuthError(why, ""), isTransientError(why, "")]).toEqual([false, false, false]);
    }
  });
});

describe("copilotResume", () => {
  const rec = (over: Record<string, unknown> = {}) => ({ agent: "copilot:github", session_id: "s1", ...over });
  const step = { id: "b", resume: "a" as string | undefined, skills: undefined as ClaudeStep["skills"] };

  it("continues an earlier Copilot session", () => {
    expect(copilotResume({ ...step, resume: undefined }, {})).toEqual({});
    expect(copilotResume(step, { a: rec() })).toEqual({ id: "s1" });
  });

  it("keeps the handoff after another agent or a switched model", () => {
    for (const a of [rec({ agent: "claude:anthropic" }), rec({ switched: "yes" })]) {
      expect(copilotResume(step, { a })).toHaveProperty("note");
      expect(needsHandoff(step, { a }, "copilot")).toBe(true);
    }
  });

  it("fails, and starts nothing, when the step it resumes has no record", () => {
    expect(copilotResume(step, {})).toEqual({ refused: "cannot resume a: that step has no record in this run" });
    expect(copilotResume({ ...step, resume: "other" }, { a: rec() })).toHaveProperty("refused");
  });

  it("fails when the session cannot be continued", () => {
    expect(copilotResume(step, { a: rec({ session_id: "" }) })).toEqual({ refused: "cannot resume a: it kept no session id" });
    for (const skills of ["off", "catalog"] as const) {
      expect(copilotResume({ ...step, skills }, { a: rec() })).toHaveProperty("refused", expect.stringContaining(`skills: ${skills}`));
    }
  });

  it("starts a new session instead, only when going on after its own time-out", () => {
    const own = { ...step, resume: "b" };
    for (const b of [rec({ session_id: "", error: "timed out" }), rec({ error: "timed out" })]) {
      expect(copilotResume({ ...own, skills: "off" }, { b })).toHaveProperty("note");
    }
    expect(copilotResume(own, { b: rec({ session_id: "" }) })).toHaveProperty("refused");
  });

  it("knows the runner's answer for a session that is not there", async () => {
    setCopilotToken(TOKEN);
    const r = await runCopilot({ prompt: "go on", cwd: dir, logFile: join(dir, `gone-${n}.log`), copilotHome: join(dir, `home-${n}`), write: false, resumeSessionId: "no-such" });
    expect(copilotSessionGone("no-such", r.error)).toBe(true);
    expect(copilotSessionGone("no-such", "something broke")).toBe(false);
  });
});

describe("the engine and Copilot", () => {
  const runsDir = () => join(dir, `runs-${n}`);
  const run = (steps: string, o: { config?: Config; signal?: AbortSignal; log?: (line: string) => void } = {}) => {
    const repo = join(dir, `repo-${n}`);
    mkdirSync(repo, { recursive: true });
    return runFlow(parseFlow(`name: t\nworkspace: inplace\nsteps:\n${steps}`), { task: "t", repo, runsDir: runsDir(), codexBin, config, ...o });
  };
  const last = (s: RunSummary, id: string) => s.history.filter((h) => h.id === id).at(-1)!;
  const starts = () => (existsSync(started) ? readFileSync(started, "utf8").trim().split("\n").length : 0);

  it("fails an explicit resume it cannot keep, without a new session", async () => {
    setCopilotToken(TOKEN);
    const two = (more: string) => `
  - {id: first, type: claude, agent: copilot, prompt: "SAY one"}
  - {id: second, type: claude, agent: copilot, resume: first, ${more} prompt: "SAY two"}
`;
    const s = await run(two(""));
    expect(s.status, s.reason).toBe("succeeded");
    const file = join(s.runDir, "run.json");
    const stored = JSON.parse(readFileSync(file, "utf8"));
    delete stored.state.steps.first.session_id;
    writeFileSync(file, JSON.stringify(stored));
    const before = starts();
    const noId = await resumeRun({ runId: s.runId, runsDir: runsDir(), codexBin, config, from: "second" });
    expect(noId.status).toBe("failed");
    expect(last(noId, "second").error).toContain("it kept no session id");
    expect(starts()).toBe(before);

    for (const skills of ["off", "catalog"]) {
      const had = starts();
      // a catalog step must be read-only
      const r = await run(two(`skills: "${skills}", permission_mode: plan,`));
      expect(r.status).toBe("failed");
      expect(last(r, "second").error).toContain(`skills: ${skills}`);
      expect(starts()).toBe(had + 1); // the first step only
    }
  });

  it("starts no Copilot process for a refused step, also one a rule or a fallback sent there", async () => {
    setCopilotToken(TOKEN);
    const routed = ConfigSchema.parse({ ...base, router: { rules: [{ step: "^a$", model: "copilot" }] } });
    const fallback = ConfigSchema.parse({ ...base, router: { fallback: ["copilot"] } });
    const cases: [string, Config][] = [
      [`  - {id: a, type: claude, agent: copilot, sandbox: true, prompt: "SAY hi"}\n`, config],
      [`  - {id: a, type: claude, sandbox: true, prompt: "SAY hi"}\n`, routed],
      [`  - {id: a, type: claude, agent: codex, sandbox: true, prompt: "CODEX_LIMIT"}\n`, fallback],
    ];
    for (const [steps, c] of cases) {
      const s = await run(steps, { config: c });
      expect(s.status).toBe("failed");
      expect(last(s, "a").error).toContain("with the agent's own sandbox");
      expect(existsSync(started)).toBe(false);
    }
  });

  it("says once in the run log that a Copilot step is not counted in budgets, and records no cost", async () => {
    setCopilotToken(TOKEN);
    const NOTE = "GitHub Copilot reports no cost: this step is not counted in budgets";
    const on: string[] = [];
    const s = await run(`  - {id: a, type: claude, agent: copilot, prompt: "SAY hi"}\n`, { log: (line) => on.push(line) });
    expect(s.status, s.reason).toBe("succeeded");
    expect(on.filter((l) => l.includes(NOTE))).toHaveLength(1);
    expect(last(s, "a").costUsd).toBeFalsy();
    expect(last(s, "a").tokens).toBeUndefined();
  });

  it("ends the run and the Copilot process on a stop", async () => {
    setCopilotToken(TOKEN);
    const stop = new AbortController();
    const s = await run(
      `  - {id: a, type: claude, agent: copilot, prompt: "SLEEP"}\n  - {id: b, type: claude, agent: copilot, prompt: "SAY no"}\n`,
      { signal: stop.signal, log: (line) => { if (line.includes("Tool: view")) stop.abort(); } },
    );
    // the fake sleeps 60 s: a run that ends long before that has ended the process
    expect(s.status).toBe("cancelled");
    expect(starts()).toBe(1);
  }, 30_000);

  it("waits for a person on a refused token, and an advisory review follows on_failure", async () => {
    setCopilotToken("bad-" + "Cp4".repeat(10));
    const stopped = await run(`  - {id: a, type: claude, agent: copilot, prompt: "SAY hi"}\n`);
    expect(stopped.reason).toMatch(/^signed out — GitHub Copilot is not signed in: it refused.*scf auth set-copilot-token/);

    const advisory = `
  - {id: review, type: claude, agent: copilot, skip_if_signed_out: true, on_failure: note, prompt: "SAY hi"}
  - {id: skipped, type: shell, run: "echo skipped"}
  - {id: note, type: shell, run: "echo followed"}
`;
    for (const token of ["refused", "none"]) {
      if (token === "none") kc.remove(), (kc = fakeKeychain());
      const s = await run(advisory);
      expect(s.status, `${token}: ${s.reason}`).toBe("succeeded");
      expect(last(s, "review").error).toBe("the GitHub Copilot reviewer is signed out");
      expect(s.history.map((h) => h.id)).toEqual(["review", "note"]);
      expect(last(s, "note").output).toContain("followed");
    }
  });
});
