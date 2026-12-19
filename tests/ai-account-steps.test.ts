// Agent steps sign in with the owner's shared AI account (#1378): the env decision as unit tests, then the engine with the fakes.
// test-budget: eight engine cases (about 2 s each, a real run with fake agents) are the wiring of a security decision; the rest are unit tests.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountAgentsOf, accountIdFor, aiAccountBusy, aiAccountRefused, aiAccountSignIn, aiAccountUnreadable, claudeSettingsConflict, readRunAccounts, stepAccountSignIn } from "../src/agents/ai-account-env.js";
import { isAuthError, isTransientError, specOf, toTarget } from "../src/agents/targets.js";
import { AI_ACCOUNTS_OWNER, AiAccountError, addAiAccount, aiAccountsPath, setAiAccountOf } from "../src/auth/ai-accounts.js";
import { aiSignIn, resetAiSignIn } from "../src/auth/ai-sign-in.js";
import { setAiToken } from "../src/auth/ai-token.js";
import { addRepo } from "../src/auth/repos.js";
import { createUser } from "../src/auth/users.js";
import { ConfigSchema } from "../src/config.js";
import { redactText, resetRedactCache } from "../src/credentials/redact.js";
import { removeCredential } from "../src/credentials/store.js";
import { resetSandboxCache } from "../src/engine/os-sandbox.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { spentTodayBy } from "../src/engine/state.js";
import { computeStats } from "../src/stats.js";
import { runEndEvents, stepFinishedEvent, UsageEventSchema } from "../src/usage/events.js";
import { parseFlow } from "../src/flow/load.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { TEST_PASSWORD } from "./helpers/session.js";

const codexBin = resolve("tests/fixtures/fake-codex.mjs");
const baseConfig = ConfigSchema.parse({ protected_branches: [] });
const target = (spec: string) => toTarget(specOf(spec, baseConfig), baseConfig);
// built at run time, so this file holds no secret-shaped string
const SECRET = "placeholder-" + "Ac7".repeat(8) + "-not-real";
const stub = (kind: "anthropic-api-key" | "claude-oauth-token" | "openai-api-key") => () => ({ id: "x", name: "Team", kind, secret: SECRET });

describe("aiAccountSignIn", () => {
  it("gives a Claude API-key account ANTHROPIC_API_KEY and removes the other two variables", () => {
    const r = aiAccountSignIn({ claude: "id" }, target("claude:anthropic"), stub("anthropic-api-key"));
    expect(r).toEqual({ name: "Team", env: { ANTHROPIC_API_KEY: SECRET, CLAUDE_CODE_OAUTH_TOKEN: undefined, ANTHROPIC_AUTH_TOKEN: undefined } });
    // toEqual ignores keys that are undefined: the removal needs the keys to be there
    expect(r && "env" in r && Object.keys(r.env).sort((a, b) => a.localeCompare(b))).toEqual(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_VERTEX", "OPENAI_BASE_URL"]);
  });

  it("gives an OAuth-token account CLAUDE_CODE_OAUTH_TOKEN and removes the other two", () => {
    const r = aiAccountSignIn({ claude: "id" }, target("claude:anthropic"), stub("claude-oauth-token"));
    expect(r).toEqual({ name: "Team", env: { CLAUDE_CODE_OAUTH_TOKEN: SECRET, ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined } });
    expect(r && "env" in r && Object.keys(r.env)).toHaveLength(8);
  });

  it("gives Codex on openai both Codex variables", () => {
    const r = aiAccountSignIn({ codex: "id" }, target("codex"), stub("openai-api-key"));
    expect(r).toEqual({ name: "Team", env: { OPENAI_API_KEY: SECRET, CODEX_API_KEY: SECRET } });
  });

  it("removes the endpoint variables, so a key never goes to an endpoint the environment names", () => {
    const claude = aiAccountSignIn({ claude: "id" }, target("claude:anthropic"), stub("anthropic-api-key"));
    expect(claude && "env" in claude && "ANTHROPIC_BASE_URL" in claude.env).toBe(true);
    expect(claude && "env" in claude && claude.env.ANTHROPIC_BASE_URL).toBeUndefined();
    const codex = aiAccountSignIn({ codex: "id" }, target("codex"), stub("openai-api-key"));
    expect(codex && "env" in codex && "OPENAI_BASE_URL" in codex.env).toBe(true);
    expect(codex && "env" in codex && codex.env.OPENAI_BASE_URL).toBeUndefined();
  });

  it("removes the switches to another cloud, which would use that cloud's credentials", () => {
    const inherited = { CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_USE_VERTEX: "1", CLAUDE_CODE_USE_FOUNDRY: "1", FOO: "1" };
    const r = aiAccountSignIn({ claude: "id" }, target("claude:anthropic"), stub("anthropic-api-key"));
    const merged: Record<string, string | undefined> = r && "env" in r ? { ...inherited, ...r.env } : {};
    for (const v of ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]) {
      expect(v in merged).toBe(true);
      expect(merged[v]).toBeUndefined();
    }
    expect(merged.FOO).toBe("1");
  });

  it("overrides an endpoint brought by the inherited environment or the flow when merged", () => {
    const inherited = { ANTHROPIC_BASE_URL: "https://example.invalid/proxy", OPENAI_BASE_URL: "https://example.invalid/proxy", FOO: "1" };
    const claude = aiAccountSignIn({ claude: "id" }, target("claude:anthropic"), stub("claude-oauth-token"));
    const merged = claude && "env" in claude ? { ...inherited, ...claude.env } : {};
    expect(merged.ANTHROPIC_BASE_URL).toBeUndefined();
    expect("ANTHROPIC_BASE_URL" in merged).toBe(true);
    expect(merged.FOO).toBe("1");
    const codex = aiAccountSignIn({ codex: "id" }, target("codex"), stub("openai-api-key"));
    const mergedCodex = codex && "env" in codex ? { ...inherited, ...codex.env } : {};
    expect(mergedCodex.OPENAI_BASE_URL).toBeUndefined();
    expect(mergedCodex.FOO).toBe("1");
  });

  it("is not applicable to other providers, to no accounts or to an agent without an id, and reads nothing then", () => {
    let reads = 0;
    const read = () => {
      reads++;
      return stub("claude-oauth-token")();
    };
    expect(aiAccountSignIn({ claude: "id" }, target("claude:ollama:m"), read)).toBeUndefined();
    expect(aiAccountSignIn({ codex: "id" }, target("codex:ollama:m"), read)).toBeUndefined();
    expect(aiAccountSignIn(undefined, target("claude:anthropic"), read)).toBeUndefined();
    expect(aiAccountSignIn({ codex: "id" }, target("claude:anthropic"), read)).toBeUndefined();
    expect(aiAccountSignIn({ claude: "id" }, target("codex"), read)).toBeUndefined();
    expect(reads).toBe(0);
  });

  it("refuses a snapshot that was unreadable at start, a failing read and a kind that does not fit", () => {
    const t = target("claude:anthropic");
    expect(aiAccountSignIn({ unreadable: true }, t, stub("claude-oauth-token"))).toEqual({ refused: aiAccountUnreadable("claude") });
    const failing = aiAccountSignIn({ claude: "id" }, t, () => {
      throw new Error(`broken ${SECRET}`);
    });
    expect(failing).toEqual({ refused: aiAccountUnreadable("claude") });
    expect(JSON.stringify(failing)).not.toContain(SECRET);
    expect(aiAccountSignIn({ claude: "id" }, t, stub("openai-api-key"))).toEqual({ refused: aiAccountUnreadable("claude") });
    expect(aiAccountSignIn({ codex: "id" }, target("codex"), stub("anthropic-api-key"))).toEqual({ refused: aiAccountUnreadable("codex") });
  });

  it("accountIdFor gives the id, 'unreadable' or nothing", () => {
    expect(accountIdFor({ claude: "a", codex: "b" }, target("claude:anthropic"))).toBe("a");
    expect(accountIdFor({ claude: "a", codex: "b" }, target("codex"))).toBe("b");
    expect(accountIdFor({ unreadable: true }, target("codex"))).toBe("unreadable");
    expect(accountIdFor({ claude: "a" }, target("codex"))).toBeUndefined();
    expect(accountIdFor(undefined, target("codex"))).toBeUndefined();
  });
});

const busyRead = (): never => {
  throw new AiAccountError("busy", "busy");
};
const goneRead = (): never => {
  throw new AiAccountError("unreadable", "gone");
};

describe("stepAccountSignIn", () => {
  const t = target("claude:anthropic");

  it("tells a busy store from a refusal", () => {
    expect(stepAccountSignIn({ claude: "id" }, t, busyRead)).toEqual({ busy: aiAccountBusy("claude") });
    expect(stepAccountSignIn({ claude: "id" }, t, goneRead)).toEqual({ refused: aiAccountUnreadable("claude") });
  });

  it("gives what aiAccountSignIn gives for a working read, and reads nothing without accounts", () => {
    const ok = stub("claude-oauth-token");
    expect(stepAccountSignIn({ claude: "id" }, t, ok)).toEqual(aiAccountSignIn({ claude: "id" }, t, ok));
    const read = vi.fn(busyRead);
    expect(stepAccountSignIn(undefined, t, read)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it("words a busy store as a brief outage, never as a sign-in error", () => {
    for (const agent of ["claude", "codex"] as const) {
      expect(isTransientError(aiAccountBusy(agent), aiAccountBusy(agent))).toBe(true);
      expect(isAuthError(aiAccountBusy(agent), aiAccountBusy(agent))).toBe(false);
    }
  });
});

describe("readRunAccounts", () => {
  const log = () => {};
  const account = stub("claude-oauth-token")();
  const waits = (v: string) => vi.stubEnv("FACTORY_TRANSIENT_RETRY_MS", v);
  afterEach(() => void vi.unstubAllEnvs());

  it("tries again while the store is busy and replays the good read", async () => {
    waits("0,0");
    const read = vi.fn().mockImplementationOnce(busyRead).mockReturnValue(account);
    const r = await readRunAccounts({ claude: "id" }, { log, read });
    expect("read" in r && r.read("id", "claude")).toEqual(account);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("says busy when the tries run out", async () => {
    waits("0,0");
    const read = vi.fn(busyRead);
    expect(await readRunAccounts({ claude: "id" }, { log, read })).toEqual({ busy: true, agent: "claude" });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("stops the wait on a cancel", async () => {
    waits("600000");
    const stop = new AbortController();
    const r = await readRunAccounts({ claude: "id" }, { log: () => stop.abort(), signal: stop.signal, read: busyRead });
    expect(r).toEqual({ cancelled: true });
  });

  it("reads only the agents the flow uses: a busy account nobody uses neither waits nor stops", async () => {
    waits("0,0");
    const read = vi.fn(busyRead);
    const r = await readRunAccounts({ claude: "id", codex: "id" }, { log, read, agents: [] });
    expect("read" in r).toBe(true);
    expect(read).not.toHaveBeenCalled();
    const codexOnly = vi.fn((id: string, agent: "claude" | "codex") => (agent === "claude" ? busyRead() : { id, name: "C", kind: "openai-api-key" as const, secret: SECRET }));
    const only = await readRunAccounts({ claude: "id", codex: "id" }, { log, read: codexOnly, agents: ["codex"] });
    expect("read" in only && only.read("id", "codex").name).toBe("C");
    expect(codexOnly).toHaveBeenCalledTimes(1);
    expect(codexOnly.mock.calls[0]?.[1]).toBe("codex");
  });

  it("names the agents whose targets read an account: none for a local model, another provider or a flow without agents", () => {
    const accounts = { claude: "id", codex: "id" };
    expect(accountAgentsOf(accounts, [])).toEqual([]);
    expect(accountAgentsOf(accounts, [target("claude:ollama:m")])).toEqual([]);
    expect(accountAgentsOf(accounts, [target("claude:anthropic")])).toEqual(["claude"]);
    expect(accountAgentsOf(accounts, [target("codex")])).toEqual(["codex"]);
    expect(accountAgentsOf({ unreadable: true }, [target("claude:anthropic")])).toEqual([]);
  });

  it("does not try an unreadable account again, and the reader gives that error", async () => {
    waits("0");
    const read = vi.fn(goneRead);
    const r = await readRunAccounts({ codex: "id" }, { log, read });
    expect(read).toHaveBeenCalledTimes(1);
    expect(() => "read" in r && r.read("id", "codex")).toThrow("gone");
  });
});

describe("claudeSettingsConflict", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "claude-settings-"));
    mkdirSync(join(dir, ".claude"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const put = (file: string, content: string) => writeFileSync(join(dir, ".claude", file), content);

  it("sees apiKeyHelper and credential env entries in either file", () => {
    put("settings.json", JSON.stringify({ apiKeyHelper: "./key.sh" }));
    expect(claudeSettingsConflict(dir)).toBe(true);
    put("settings.json", "{}");
    put("settings.local.json", JSON.stringify({ env: { ANTHROPIC_API_KEY: "x" } }));
    expect(claudeSettingsConflict(dir)).toBe(true);
    put("settings.local.json", JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: "x" } }));
    expect(claudeSettingsConflict(dir)).toBe(true);
    put("settings.local.json", JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://example.invalid" } }));
    expect(claudeSettingsConflict(dir)).toBe(true);
    put("settings.local.json", JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: "1" } }));
    expect(claudeSettingsConflict(dir)).toBe(true);
  });

  it("accepts harmless, missing and invalid settings", () => {
    put("settings.json", JSON.stringify({ env: { FOO: "1" }, permissions: {} }));
    expect(claudeSettingsConflict(dir)).toBe(false);
    put("settings.json", "{ not json");
    expect(claudeSettingsConflict(dir)).toBe(false);
    put("settings.json", "null");
    expect(claudeSettingsConflict(dir)).toBe(false);
    expect(claudeSettingsConflict(join(dir, "nowhere"))).toBe(false);
  });
});

describe("steps of runs with an AI account", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let kc: FakeKeychain;
  let user: { id: string };
  let savedHome: string | undefined;
  const saved: Record<string, string | undefined> = {};
  const VARS = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_HOME", "SCF_USER_SANDBOX", "CLAUDE_CODE_USE_BEDROCK"];
  const A = "placeholder-" + "Fa3".repeat(8) + "-account-a";
  const B = "placeholder-" + "Gb4".repeat(8) + "-account-b";
  const FOUNDRY = "placeholder-" + "Hc5".repeat(8) + "-foundry";

  beforeEach(async () => {
    for (const k of VARS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    savedHome = process.env.FACTORY_HOME;
    gh = fakeGithub();
    process.env.FACTORY_HOME = join(gh.tmp, "home");
    mkdirSync(process.env.FACTORY_HOME, { recursive: true });
    kc = fakeKeychain();
    resetRedactCache();
    resetAiSignIn();
    process.env.SCF_USER_SANDBOX = "off";
    user = await createUser({ name: "User", email: "user@example.com", password: TEST_PASSWORD, role: "user" });
    addRepo(user.id, { url: "acme/app", method: "none" });
    const codex = join(gh.tmp, "codex-home");
    mkdirSync(codex);
    writeFileSync(join(codex, "auth.json"), JSON.stringify({ tokens: { access_token: "fake-test-token" } }));
    process.env.CODEX_HOME = codex;
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (savedHome === undefined) delete process.env.FACTORY_HOME;
    else process.env.FACTORY_HOME = savedHome;
    resetRedactCache();
    resetSandboxCache();
    kc.remove();
    gh.restore();
    resetAiSignIn();
  });

  const step = (id: string, prompt: string, extra = "") => `  - id: ${id}\n    type: claude\n${extra}    prompt: ${JSON.stringify(prompt)}\n`;
  const shell = (id: string, run: string) => `  - id: ${id}\n    type: shell\n    run: ${JSON.stringify(run)}\n`;
  const flowOf = (steps: string) => parseFlow(`name: acct\nworkspace: empty\nvars: { github_repo: acme/app }\nsteps:\n${steps}`, "acct.yaml");
  const conf = (over: Record<string, unknown> = {}) => ConfigSchema.parse({ protected_branches: [], ...over });
  const go = (flow: ReturnType<typeof flowOf>, owner: string, over: Record<string, unknown> = {}, vars: Record<string, string> = {}) =>
    runFlow(flow, { task: "idea", repo: gh.tmp, runsDir: join(gh.tmp, "runs"), claudeBin, codexBin, vars: { github_repo: "acme/app", ...vars }, config: conf(over), owner });
  const resume = (s: { runId: string }) => resumeRun({ runId: s.runId, runsDir: join(gh.tmp, "runs"), claudeBin, codexBin, config: conf() });
  const out = (s: { history: { id: string; output: string }[] }, id: string) => (s.history.find((h) => h.id === id)?.output ?? "").trim();
  const hash = (name: string, v: string) => `hash of ${name}: ${createHash("sha256").update(v).digest("hex")}`;
  const unset = (name: string) => `hash of ${name}: (unset)`;
  const read = (path: string) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return "";
    }
  };
  const written = (s: { runDir: string }) => [read(join(s.runDir, "live.log")), read(join(s.runDir, "run.json")), read(join(process.env.FACTORY_HOME!, "audit.log"))].join("\n");
  const SHOW3 = "SHOWHASH CLAUDE_CODE_OAUTH_TOKEN\nSHOWHASH ANTHROPIC_API_KEY\nSHOWHASH ANTHROPIC_AUTH_TOKEN";
  const asked = () => kc.calls().filter((c) => c.includes("spaghetti-code-foundry"));

  it("an OAuth-token account is the only sign-in, whatever the server, the owner and agent_env bring", async () => {
    const acc = addAiAccount({ name: "Team OAuth", kind: "claude-oauth-token", secret: A });
    setAiAccountOf(user.id, { claude: acc.id });
    setAiToken(FOUNDRY);
    kc.clearLog();
    process.env.ANTHROPIC_API_KEY = "owner-" + "k".repeat(20);
    process.env.CLAUDE_CODE_USE_BEDROCK = "1";
    const s = await go(flowOf(step("a", SHOW3 + "\nSHOWHASH CLAUDE_CODE_USE_BEDROCK")), user.id, {}, { agent_env: `CLAUDE_CODE_OAUTH_TOKEN=${"t".repeat(20)}` });
    expect(s.status, s.reason).toBe("succeeded");
    expect(out(s, "a")).toContain(unset("CLAUDE_CODE_USE_BEDROCK"));
    expect(out(s, "a")).toContain(hash("CLAUDE_CODE_OAUTH_TOKEN", A));
    expect(out(s, "a")).toContain(unset("ANTHROPIC_API_KEY"));
    expect(out(s, "a")).toContain(unset("ANTHROPIC_AUTH_TOKEN"));
    expect(asked()).toEqual([]);
    expect(s.aiAccounts).toEqual({ claude: acc.id });
    // #1379: the step records the account; the usage events and the stats carry it, and the owner's spend still counts it
    expect(s.history[0]!.aiAccount).toBe(acc.id);
    const started = stepFinishedEvent(s, s.history[0]!, 0, ConfigSchema.parse({ protected_branches: [] }));
    expect(started).toMatchObject({ aiAccount: acc.id });
    expect(UsageEventSchema.safeParse(started).success).toBe(true);
    expect(runEndEvents(s)[0]).toMatchObject({ name: "run.finished", aiAccount: acc.id });
    expect(computeStats([s]).byAccount.map((l) => l.account)).toContain(acc.id);
    expect(spentTodayBy(s.runDir.replace(/[\\/][^\\/]+$/, ""), user.id)).toBe(s.totalCostUsd);
    const log = written(s);
    expect(log).toContain('signs in with the AI account "Team OAuth"');
    expect(log).not.toContain(A);
    expect(redactText(A)).toBe("[redacted]");
  });

  it.skipIf(process.platform !== "darwin")("a boxed user run signs in with the account, not with the server's key", async () => {
    // the boxed (OS sandbox) mode is on only on macOS, as in agent-sandbox.test.ts
    const acc = addAiAccount({ name: "Team Key", kind: "anthropic-api-key", secret: B });
    setAiAccountOf(user.id, { claude: acc.id });
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "owner-" + "o".repeat(20);
    delete process.env.SCF_USER_SANDBOX;
    resetSandboxCache(true);
    const s = await go(flowOf(step("a", SHOW3)), user.id, {}, { agent_env: `CLAUDE_CODE_OAUTH_TOKEN=${"t".repeat(20)}` });
    expect(s.status, s.reason).toBe("succeeded");
    expect(out(s, "a")).toContain(hash("ANTHROPIC_API_KEY", B));
    expect(out(s, "a")).toContain(unset("CLAUDE_CODE_OAUTH_TOKEN"));
    expect(written(s)).not.toContain(B);
  });

  it("a Codex step gets the OpenAI account in both variables and the run's own Codex folder", async () => {
    const acc = addAiAccount({ name: "Team Codex", kind: "openai-api-key", secret: A });
    setAiAccountOf(user.id, { codex: acc.id });
    const s = await go(flowOf(step("a", "SHOWHASH OPENAI_API_KEY\nSHOWHASH CODEX_API_KEY\nSHOWVARS CODEX_HOME", "    agent: codex\n")), user.id);
    expect(s.status, s.reason).toBe("succeeded");
    expect(out(s, "a")).toContain(hash("OPENAI_API_KEY", A));
    expect(out(s, "a")).toContain(hash("CODEX_API_KEY", A));
    expect(out(s, "a")).toContain(`CODEX_HOME=${s.runDir}`);
    expect(out(s, "a")).not.toContain(join(gh.tmp, "codex-home"));
  });

  it("a removed secret fails the step with a fixed sentence, no agent runs and no fallback happens", async () => {
    const acc = addAiAccount({ name: "Gone", kind: "claude-oauth-token", secret: A });
    setAiAccountOf(user.id, { claude: acc.id });
    removeCredential(AI_ACCOUNTS_OWNER, acc.id);
    const s = await go(flowOf(step("a", "SAY zzmarker")), user.id, { router: { fallback: ["codex"] } });
    expect(s.status).toBe("failed");
    expect(s.reason).toContain(aiAccountUnreadable("claude"));
    expect(s.history).toHaveLength(1);
    expect(out(s, "a")).not.toContain("zzmarker");
    expect(written(s)).not.toContain("retrying on");
  });

  it("a busy credential store pauses the run after a retry: no agent runs and no other model is tried", async () => {
    const acc = addAiAccount({ name: "Busy", kind: "claude-oauth-token", secret: A });
    setAiAccountOf(user.id, { claude: acc.id });
    vi.stubEnv("FACTORY_TRANSIENT_RETRY_MS", "0");
    const lock = join(process.env.FACTORY_HOME!, "auth.lock");
    try {
      const router = { rules: [{ step: "^a$", model: "opus", else: "codex" }], fallback: ["codex"] };
      const s = await go(flowOf(shell("lock", `mkdir '${lock}' && echo 1 > '${lock}/pid'`) + step("a", "SAY zzmarker")), user.id, { router });
      expect(s.status, s.reason).toBe("stopped");
      expect(s.reason).toMatch(/^usage limit reached: .*credential store is temporarily unavailable/);
      const a = s.history.find((h) => h.id === "a")!;
      expect(a.retried?.blips).toBeGreaterThanOrEqual(1);
      expect(a.switched).toBeUndefined();
      expect(out(s, "a")).not.toContain("zzmarker");
      expect(written(s)).not.toContain("retrying on");
      expect(written(s)).not.toContain(A);
    } finally {
      vi.unstubAllEnvs();
      rmSync(lock, { recursive: true, force: true });
    }
  });

  it("a resume keeps the recorded account although the assignment changed", async () => {
    const first = addAiAccount({ name: "First", kind: "claude-oauth-token", secret: A });
    const second = addAiAccount({ name: "Second", kind: "claude-oauth-token", secret: B });
    setAiAccountOf(user.id, { claude: first.id });
    const marker = join(gh.tmp, "fixed");
    const look = "SHOWHASH CLAUDE_CODE_OAUTH_TOKEN";
    const s = await go(flowOf(step("one", look) + shell("gate", `test -f '${marker}'`) + step("two", look)), user.id);
    expect(s.status).toBe("failed");
    setAiAccountOf(user.id, { claude: second.id });
    writeFileSync(marker, "");
    const r = await resume(s);
    expect(r.status, r.reason).toBe("succeeded");
    expect(r.aiAccounts).toEqual({ claude: first.id });
    expect(out(r, "two")).toContain(hash("CLAUDE_CODE_OAUTH_TOKEN", A));
  });

  it("a file that was broken at start stays unreadable on resume, whatever happens to it", async () => {
    writeFileSync(aiAccountsPath(), "{");
    setAiToken(FOUNDRY);
    kc.clearLog();
    const marker = join(gh.tmp, "fixed");
    const s = await go(flowOf(shell("gate", `test -f '${marker}'`) + step("a", SHOW3)), user.id);
    expect(s.status).toBe("failed");
    expect(s.aiAccounts).toEqual({ unreadable: true });
    // the file is deleted (which reads as an empty store) and the gate now passes
    rmSync(aiAccountsPath());
    writeFileSync(marker, "");
    const r = await resume(s);
    expect(r.aiAccounts).toEqual({ unreadable: true });
    expect(r.status).toBe("failed");
    expect(r.reason).toContain(aiAccountUnreadable("claude"));
    expect(asked()).toEqual([]);
    expect(written(r)).not.toContain(FOUNDRY);
  });

  it("an authentication error ends the run with the refused sentence instead of a sign-in pause", async () => {
    const acc = addAiAccount({ name: "Bad", kind: "claude-oauth-token", secret: A });
    setAiAccountOf(user.id, { claude: acc.id });
    const s = await go(flowOf(step("a", "CLAUDE_BAD_KEY")), user.id);
    expect(s.status).toBe("failed");
    expect(s.reason).toContain(aiAccountRefused("claude"));
    expect(aiSignIn().missing).toBe(false);
  });

});
