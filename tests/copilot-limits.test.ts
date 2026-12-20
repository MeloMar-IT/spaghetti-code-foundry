// The limits of a Copilot step: no shell, no stray COPILOT_ setting, no token on disk (the fake CLI and Keychain).
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { copilotRefusal, stepShellRules } from "../src/agents/run.js";
import { isAuthError, isLimitError, isTransientError } from "../src/agents/targets.js";
import { setCopilotToken } from "../src/auth/copilot-token.js";
import { ConfigSchema, type Config } from "../src/config.js";
import { runFlow, type RunSummary } from "../src/engine/runner.js";
import { liveLogFile } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import type { ClaudeStep } from "../src/flow/schema.js";
import { removeTokenFiles } from "../src/steps/copilot-home.js";
import { buildCopilotArgs, copilotEnv, runCopilot, type CopilotRunOptions } from "../src/steps/copilot.js";
import { TOOLS_DIR } from "../src/engine/guards.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

const FAKE = resolve("tests/fixtures/fake-copilot.mjs");
// Built at run time, so this file holds no token-shaped string.
const TOKEN = "fake-" + "Cp4".repeat(10);
const VARS = ["FACTORY_HOME", "FACTORY_COPILOT_BIN", "COPILOT_GITHUB_TOKEN", "COPILOT_ALLOW_ALL", "CODEX_HOME"];
const codexBin = resolve("tests/fixtures/fake-codex.mjs");
const base = { isolate_agents: false, protected_branches: [] };
const config = ConfigSchema.parse(base);

let dir: string;
let bin: string;
let started: string;
let kc: FakeKeychain;
let n = 0;
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "copilot-limits-"));
  started = join(dir, "started");
  bin = join(dir, "copilot");
  writeFileSync(bin, `#!/bin/sh\necho run >> "${started}"\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
  chmodSync(bin, 0o755);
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

const retried = (why: string | undefined) => [isLimitError(why, ""), isAuthError(why, ""), isTransientError(why, "")];
/** The paths of the files under `folder` that hold the token. */
const holding = (folder: string): string[] =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
    .filter((file) => readFileSync(file).includes(TOKEN));

describe("the refusal of shell commands", () => {
  const step = (over: Partial<ClaudeStep>) => ({ id: "a", type: "claude", prompt: "p", ...over }) as ClaudeStep;
  const refusal = (over: Partial<ClaudeStep>, defaults: { allowed_tools?: string[] } = {}) =>
    copilotRefusal(
      step(over),
      { flow: { sandbox: {}, defaults } } as unknown as Parameters<typeof copilotRefusal>[1],
      { summary: {}, config: { sandbox: {} } } as unknown as Parameters<typeof copilotRefusal>[2],
    );

  it("refuses Bash rules and allow_commands, in words no retry rule matches", () => {
    const cases = [
      refusal({ allowed_tools: ["Read", "Bash(npm test)"] }),
      refusal({}, { allowed_tools: ["Bash(git diff *)"] }),
      refusal({ allowed_tools: ["Bash"] }),
      refusal({ allowed_tools: [" Bash(x) "] }),
      refusal({ allow_commands: ["read_only"] }),
    ];
    for (const why of cases) {
      expect(why).toMatch(/^GitHub Copilot steps cannot run .*runs no shell commands.*Claude or Codex/);
      expect(retried(why)).toEqual([false, false, false]);
    }
  });

  it("does not quote the rule, and lets a step without Bash rules through", () => {
    expect(refusal({ allowed_tools: ["Bash(npm run quota)"] })).not.toContain("quota");
    expect(refusal({ allowed_tools: ["Read", "Bashful"] })).toBeUndefined();
    expect(refusal({ allowed_tools: ["Read"] }, { allowed_tools: ["Bash"] })).toBeUndefined();
    expect(refusal({ allow_commands: [] })).toBeUndefined();
    expect(stepShellRules(step({}), { allowed_tools: ["Read", "Bash(a)"] })).toEqual(["Bash(a)"]);
  });
});

describe("the arguments and environment of Copilot", () => {
  it("always denies the shell and never allows everything", () => {
    for (const write of [true, false]) {
      const args = buildCopilotArgs({ prompt: "p", write });
      expect(args.join(" ")).toContain("--deny-tool shell");
      expect(args.join(" ").includes("--deny-tool write")).toBe(!write);
      expect(args.filter((a) => a.startsWith("--allow-all"))).toEqual([]);
    }
  });

  it("drops every other COPILOT_ variable and the GitHub tokens", () => {
    const given = { COPILOT_ALLOW_ALL: "true", copilot_model: "m", COPILOT_HOME: "/elsewhere", COPILOT_GITHUB_TOKEN: undefined, GH_ENTERPRISE_TOKEN: "x", KEEP: "1" };
    const { env, dropped } = copilotEnv(given, { COPILOT_CUSTOM: "x", GITHUB_TOKEN: "x" }, "/home-of-run", TOKEN);
    expect(dropped).toEqual(["COPILOT_ALLOW_ALL", "copilot_model"]);
    expect(env).toEqual({ KEEP: "1", NO_COLOR: "1", COPILOT_HOME: "/home-of-run", COPILOT_GITHUB_TOKEN: TOKEN, COPILOT_AUTO_UPDATE: "false" });
    for (const name of ["COPILOT_ALLOW_ALL", "copilot_model", "COPILOT_CUSTOM", "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]) {
      expect(Object.hasOwn(env, name), name).toBe(true);
      expect(env[name]).toBeUndefined();
    }
  });
});

describe("removeTokenFiles", () => {
  const limits = { signal: undefined, maxFiles: 100, maxMs: 10_000 };

  it("deletes only the files that hold the token, and follows no link", async () => {
    const home = join(dir, `clean-${n}`);
    const outside = join(dir, `outside-${n}`);
    mkdirSync(join(home, "a", "b"), { recursive: true });
    writeFileSync(outside, TOKEN);
    symlinkSync(outside, join(home, "link"));
    // across the boundary of the first chunk of a read
    writeFileSync(join(home, "a", "b", "events.jsonl"), "x".repeat(65_530) + TOKEN);
    writeFileSync(join(home, "a", "other"), "nothing");
    expect(await removeTokenFiles(home, TOKEN, limits)).toEqual({ removed: [join("a", "b", "events.jsonl")] });
    expect(existsSync(join(home, "a", "b", "events.jsonl"))).toBe(false);
    expect(existsSync(join(home, "a", "other"))).toBe(true);
    expect(readFileSync(outside, "utf8")).toBe(TOKEN);
  });

  it("takes a missing folder, and reports one that cannot be checked", async () => {
    expect(await removeTokenFiles(join(dir, "not-there"), TOKEN, limits)).toEqual({ removed: [] });
    const file = join(dir, `file-${n}`);
    writeFileSync(file, "x");
    expect(await removeTokenFiles(file, TOKEN, limits)).toEqual({ removed: [], error: "ENOTDIR" });
  });

  it("stops at once when cancelled, and leaves the file in place", async () => {
    const home = join(dir, `cancel-${n}`);
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "events.jsonl"), TOKEN);
    const stop = new AbortController();
    stop.abort();
    const r = await removeTokenFiles(home, TOKEN, { ...limits, signal: stop.signal });
    expect(r).toEqual({ removed: [], error: "cancelled" });
    expect(existsSync(join(home, "events.jsonl"))).toBe(true);
  });

  it("reports an incomplete scan when it goes over its entry or time limit", async () => {
    const home = join(dir, `limits-${n}`);
    mkdirSync(home, { recursive: true });
    for (const name of ["a", "b", "c"]) writeFileSync(join(home, name), "nothing");
    expect(await removeTokenFiles(home, TOKEN, { ...limits, maxFiles: 1 })).toEqual({ removed: [], error: "too many files" });
    // a limit of zero milliseconds is over at once: no clock is needed
    expect(await removeTokenFiles(home, TOKEN, { ...limits, maxMs: 0 })).toEqual({ removed: [], error: "time limit" });
  });

  it("gives codes that no retry rule matches", () => {
    for (const code of ["cancelled", "time limit", "too many files", "ENOTDIR"]) {
      expect(retried(`COPILOT_HOME could not be checked for the stored Copilot token (${code})`)).toEqual([false, false, false]);
    }
  });
});

describe("runCopilot", () => {
  const messages: string[] = [];
  const call = (prompt: string, more: Partial<CopilotRunOptions> = {}) =>
    runCopilot({ prompt, cwd: dir, logFile: join(dir, `step-${n}.log`), copilotHome: join(dir, `home-${n}`), write: false, onProgress: (m) => messages.push(m), ...more });
  beforeEach(() => {
    messages.length = 0;
    setCopilotToken(TOKEN);
  });

  it("gives Copilot no COPILOT_ setting of the flow or the server, and the stored token", async () => {
    process.env.COPILOT_ALLOW_ALL = "true";
    const seen = JSON.parse((await call("SHOWENV", { env: { COPILOT_MODEL: "m" } })).output) as { names: string[] };
    expect(seen.names.filter((k) => k.startsWith("COPILOT_"))).toEqual(["COPILOT_AUTO_UPDATE", "COPILOT_GITHUB_TOKEN", "COPILOT_HOME"]);
    expect(messages.join("\n")).toContain("COPILOT_MODEL ignored");
    expect((await call("TOKEN_HASH")).output).toBe(createHash("sha256").update(TOKEN).digest("hex"));
  });

  it.each(["LEAK_TOKEN", "LEAK_TOKEN FAIL"])("leaves no file with the token after %s", async (prompt) => {
    const r = await call(prompt);
    expect(r.ok).toBe(prompt === "LEAK_TOKEN");
    expect(holding(join(dir, `home-${n}`))).toEqual([]);
    expect(messages.join("\n")).toContain("events.jsonl");
    expect(messages.join("\n")).not.toContain(TOKEN);
  });

  it("removes a token file that a killed call left behind, before it starts", async () => {
    const home = join(dir, `restart-${n}`);
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "events.jsonl"), TOKEN);
    const r = await call("SAY hi", { copilotHome: home });
    expect(r).toMatchObject({ ok: true, output: "hi" });
    expect(existsSync(join(home, "events.jsonl"))).toBe(false);
    expect(messages.join("\n")).toContain("removed events.jsonl from COPILOT_HOME");
  });

  it("starts nothing when COPILOT_HOME cannot be checked", async () => {
    const real = join(dir, `real-${n}`);
    mkdirSync(real);
    symlinkSync(real, join(dir, `home-${n}`));
    const r = await call("SAY hi");
    expect(r.error).toContain("could not be checked");
    expect(retried(r.error)).toEqual([false, false, false]);
    expect(existsSync(started)).toBe(false);
  });

  it("calls a failed write that was allowed not blocked", async () => {
    const r = await call("FAILWRITE", { write: true });
    expect(r.failed).toEqual(["write"]);
    expect(r.denied).toBeUndefined();
  });
});

describe("a flow run with a Copilot step", () => {
  beforeEach(() => setCopilotToken(TOKEN));
  const run = (steps: string, o: { config?: Config; head?: string } = {}) => {
    const repo = join(dir, `repo-${n}`);
    mkdirSync(repo, { recursive: true });
    return runFlow(parseFlow(`name: t\nworkspace: inplace\n${o.head ?? ""}steps:\n${steps}`), { task: "t", repo, runsDir: join(dir, `runs-${n}`), codexBin, config: o.config ?? config });
  };
  const last = (s: RunSummary, id: string) => s.history.filter((h) => h.id === id).at(-1)!;
  const liveLog = (s: RunSummary) => readFileSync(liveLogFile(s.runDir), "utf8");

  it("does not start a step that a router rule sent to Copilot with shell commands", async () => {
    // the rule combinations are unit-tested through copilotRefusal; this one checks the routing and the error
    const routed = ConfigSchema.parse({ ...base, router: { rules: [{ step: "^a$", model: "copilot" }] } });
    const s = await run(`  - {id: a, type: claude, allowed_tools: ["Bash(ls)"], prompt: "SAY hi"}\n`, { config: routed });
    expect(s.status).toBe("failed");
    expect(last(s, "a").error).toContain("runs no shell commands");
    expect(liveLog(s)).toContain("runs no shell commands");
    expect(existsSync(started)).toBe(false);
  });

  it("reports a denied shell call as blocked, and a failed write as failed or refused", async () => {
    const marker = join(dir, `marker-${n}`);
    const s = await run(`
  - {id: shell, type: claude, agent: copilot, prompt: "SHELL ${marker}"}
  - {id: write, type: claude, agent: copilot, prompt: "FAILWRITE"}
`);
    expect(s.status, s.reason).toBe("succeeded");
    expect(existsSync(marker)).toBe(false);
    expect(last(s, "shell").denied).toEqual(["shell"]);
    expect(last(s, "write").denied).toBeUndefined();
    expect(liveLog(s)).toContain("⚠ blocked: shell");
    expect(liveLog(s)).toContain("⚠ failed or refused: write");
    expect(liveLog(s)).not.toContain("⚠ blocked: write");
  });

  it("lets a read-only step change no file", async () => {
    const file = join(dir, `written-${n}`);
    const s = await run(`
  - {id: plan, type: claude, agent: copilot, permission_mode: plan, prompt: "WRITE ${file} text"}
  - {id: review, type: claude, agent: copilot, skill_role: reviewer, permission_mode: plan, prompt: "ARGS"}
`);
    expect(s.status, s.reason).toBe("succeeded");
    expect(existsSync(file)).toBe(false);
    expect(liveLog(s)).toContain("⚠ blocked: write");
    const args = (JSON.parse(last(s, "review").output!) as string[]).join(" ");
    expect(args).toContain("--deny-tool write");
    expect(args).toContain("--deny-tool shell");
  });

  it("keeps the guards, ignores a flow's COPILOT_ setting and stores no token", async () => {
    const s = await run(
      `
  - {id: env, type: claude, agent: copilot, prompt: "SHOWENV"}
  - {id: leak, type: claude, agent: copilot, prompt: "LEAK_TOKEN"}
  - {id: echo, type: claude, agent: copilot, prompt: "ECHO_TOKEN"}
`,
      { head: 'vars: {agent_env: "COPILOT_ALLOW_ALL=true"}\n' },
    );
    // the last step fails: the fake also prints the token on a line that is no event
    expect(last(s, "leak").error).toBeUndefined();
    expect(last(s, "echo").output).toContain("echo ");
    const seen = JSON.parse(last(s, "env").output!) as { pathHead: string; slots?: string; names: string[] };
    expect(seen.pathHead).toBe(join(TOOLS_DIR, "agent-bin"));
    expect(seen.slots).toBeTruthy();
    expect(seen.names).not.toContain("COPILOT_ALLOW_ALL");
    expect(liveLog(s)).toContain("COPILOT_ALLOW_ALL ignored");
    expect(holding(s.runDir)).toEqual([]);
    expect(liveLog(s)).not.toContain(TOKEN);
  });
});
