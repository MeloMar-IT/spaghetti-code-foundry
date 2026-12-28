import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { COPILOT_TOKEN_ACCOUNT, COPILOT_TOKEN_SERVICE } from "../src/auth/copilot-token.js";
import * as copilot from "../src/auth/copilot-token.js";
import { StoreError } from "../src/auth/store.js";
import type { User } from "../src/auth/users.js";
import { KeyError, KeyRemoveUnconfirmed, setKeychainBackendForTests } from "../src/credentials/keychain.js";
import { copilotTokenRoutes } from "../src/server/api-copilot-token.js";
import type { Route } from "../src/server/server.js";
import { fakeKeychain, holdKeychainAdd, type FakeKeychain } from "./helpers/keychain.js";
import { agentsWithCopilot, copilotStatus, type AgentStatus } from "../src/agents/health.js";
import { matchRule } from "../src/agents/targets.js";
import { ConfigSchema } from "../src/config.js";
import { adminRoutes } from "../src/server/api-admin.js";
import { budgetFallback, budgetFallbackLine, copilotCostNoter } from "../src/engine/budget-fallback.js";
import type { RunSummary } from "../src/engine/state.js";
import { limitsSet } from "../src/ops/cli.js";
import { copilotSteps, forecast, limitsReport } from "../src/ops/limits.js";
import { installFakeDom, type FakeElement } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let dash: any;
let models: any;
beforeAll(async () => {
  restore = installFakeDom();
  dash = await import("../ui/dashboard.js" as string);
  models = await import("../ui/models.js" as string);
});
afterAll(() => restore());

const config = (router: Record<string, unknown>) => ConfigSchema.parse({ router });

describe("budget fallback (#1697)", () => {
  it("picks GitHub Copilot when it is the first free fallback", () => {
    expect(budgetFallback(config({ fallback: ["copilot", "ollama:x"], fallback_on: ["budget"] }), false)?.agent).toBe("copilot");
  });
  it("skips Copilot in a boxed run, where only a local model is free", () => {
    expect(budgetFallback(config({ fallback: ["copilot", "ollama:x"], fallback_on: ["budget"] }), true)?.label).toContain("ollama");
  });
  it("picks nothing when the budget fallback is off", () => {
    expect(budgetFallback(config({ fallback: ["copilot", "ollama:x"], fallback_on: ["rate_limit"] }), false)).toBeUndefined();
  });
  it("adds the note only for Copilot; the line for others is unchanged", () => {
    expect(budgetFallbackLine("daily", { agent: "copilot", label: "copilot" })).toContain("usage is not reported");
    const other = { agent: "claude" as const, label: "ollama:x" };
    expect(budgetFallbackLine("owner", other)).toBe("⚠ the owner's daily budget reached — agent steps continue on ollama:x");
    expect(budgetFallbackLine("run", other)).toBe("⚠ run budget reached — agent steps continue on ollama:x");
    expect(budgetFallbackLine("daily", other)).toBe("⚠ daily budget reached — agent steps continue on ollama:x");
  });
});

describe("the Copilot cost note (#1697)", () => {
  it("is given once per step, however many tries it takes", () => {
    const note = copilotCostNoter(true);
    const first = note();
    expect(first).toBe("GitHub Copilot reports no cost: this step is not counted in budgets");
    expect(note()).toBeUndefined();
    expect(note()).toBeUndefined();
  });
  it("is never given with cost limits off", () => {
    const note = copilotCostNoter(false);
    expect(note()).toBeUndefined();
    expect(note()).toBeUndefined();
  });
});

describe("the UI (#1697)", () => {
  it("names GitHub Copilot in the budget checkbox", () => {
    expect(models.BUDGET_FALLBACK_LABEL).toContain("GitHub Copilot");
    expect(models.BUDGET_FALLBACK_LABEL).toContain("not reported");
  });
  it("shows the dashboard note with a warning pill, plural and singular", () => {
    const note = dash.unreportedNote({ runs: 2, steps: 3 });
    expect(note.textContent).toContain("GitHub Copilot: 3 steps, cost not reported (not in these totals)");
    expect(note.all("span").some((x: FakeElement) => x.classList.contains("sem-warning"))).toBe(true);
    expect(dash.unreportedNote({ runs: 1, steps: 1 }).textContent).toContain("1 step,");
  });
  it("shows nothing without Copilot steps or without the field", () => {
    expect(dash.unreportedNote({ runs: 0, steps: 0 })).toBeNull();
    expect(dash.unreportedNote(undefined)).toBeNull();
  });
});

describe("limits and GitHub Copilot (#1697)", () => {
  const NOW = new Date("2026-10-12T12:00:00Z");
  const step = (hoursAgo: number, agent: string) => ({ runId: `r${hoursAgo}${agent}`, history: [{ id: "s", agent, startedAt: new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString() }] }) as unknown as RunSummary;
  const fs = [forecast([], "claude", undefined, NOW, 6), forecast([], "codex", undefined, NOW, 6)];

  it("keeps the report for runs without Copilot exactly as it was", () => {
    expect(limitsReport(fs, false)).toBe([
      "# Usage limits", "",
      "## Claude", "",
      "- Pace: 0k tokens per hour over the last 24 hours.",
      "- no reading yet: scf limits set claude <percent used> <next reset>", "",
      "## Codex", "",
      "- Pace: 0k tokens per hour over the last 24 hours.",
      "- no reading yet: scf limits set codex <percent used> <next reset>", "",
      "Slowing down is off (`scf limits auto on`): this is a forecast only.", "",
    ].join("\n"));
  });

  it("adds a Copilot section only when its steps ran", () => {
    const text = limitsReport(fs, false, undefined, 2);
    expect(text).toContain("## GitHub Copilot");
    expect(text).toContain("its 2 steps of the last 24 hours are not in these forecasts");
    expect(limitsReport(fs, false, undefined, 1)).toContain("its 1 step of the last 24 hours is not");
    expect(limitsReport(fs, false, undefined, 0)).not.toContain("Copilot");
  });

  it("counts Copilot steps inside the window only, and leaves the forecasts alone", () => {
    const runs = [step(2, "copilot:github"), step(3, "copilot:github:gpt-5"), step(30, "copilot:github"), step(1, "claude:anthropic:x")];
    expect(copilotSteps(runs, NOW.getTime() - 86_400_000, NOW.getTime())).toBe(2);
    expect(forecast(runs, "claude", undefined, NOW, 6)).toEqual(forecast([step(1, "claude:anthropic:x")], "claude", undefined, NOW, 6));
  });

  it("refuses `limits set copilot` with a reason and writes nothing", () => {
    const said: string[] = [];
    expect(() => limitsSet(["copilot", "40", "2026-10-14"], (l) => said.push(l), NOW)).toThrow(/reports no token counts/);
    expect(said).toEqual([]);
    expect(() => limitsSet(["claude", "40", "2026-10-12T11:00"], (l) => said.push(l), NOW)).toThrow(/usage:/);
  });
});

// The Copilot token routes (#1694), called as functions: no server. The secret store is the fake Keychain.
// Lets a test make the call fail after the real change was made (a lock that does not release).
vi.mock("../src/auth/copilot-token.js", async (orig) => {
  const m = await orig<typeof import("../src/auth/copilot-token.js")>();
  return { ...m, setCopilotTokenAsync: vi.fn(m.setCopilotTokenAsync), clearCopilotTokenAsync: vi.fn(m.clearCopilotTokenAsync) };
});

// Built at run time, so this file holds no token-shaped string.
const TOKEN = "fake-" + "Cq5".repeat(10);
// Only the Copilot probe is real in this file: the other probes of the providers route answer with fixed rows.
vi.mock("../src/agents/health.js", async (original) => ({
  ...(await original<typeof import("../src/agents/health.js")>()),
  agentStatuses: async () => [
    { agent: "claude", installed: true, detail: "Claude Code CLI" },
    { agent: "codex", installed: true, loggedIn: true, detail: "ok" },
  ],
  providerStatuses: async () => [],
}));

const VARS = ["FACTORY_HOME", "FACTORY_COPILOT_BIN", "COPILOT_GITHUB_TOKEN", "SCF_SECURITY_BIN", "SCF_CREDENTIAL_KEY_FILE", "SCF_CREDENTIAL_OLD_KEY_FILE"];
const ADMIN_ID = "6f1f2f4e-3c1a-4c53-9a53-0a4b8d0a1111";
type Ctx = Parameters<Route>[0];
type Req = Parameters<Route>[1];
type Res = Parameters<Route>[2];

/** The test doubles of the route: it reads only `diagLog` of the context, the body and headers of the request, and `writeHead`/`end` of the answer. */
const doubles = (logs: string[], body?: unknown) => ({
  ctx: { diagLog: (m: string) => void logs.push(m) } as unknown as Ctx,
  req: Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { headers: { "content-type": "application/json" } }) as unknown as Req,
});
const admin = { id: ADMIN_ID, role: "admin" } as unknown as User;

let dir: string;
let home: string;
let kc: FakeKeychain;
let logs: string[];
let seen: string[];
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of VARS) saved[k] = process.env[k];
  delete process.env.COPILOT_GITHUB_TOKEN;
  delete process.env.SCF_CREDENTIAL_KEY_FILE;
  delete process.env.SCF_CREDENTIAL_OLD_KEY_FILE;
  dir = mkdtempSync(join(tmpdir(), "copilot-settings-"));
  home = join(dir, "data");
  mkdirSync(home);
  process.env.FACTORY_HOME = home;
  kc = fakeKeychain();
  logs = [];
  seen = [];
});
afterEach(() => {
  kc.remove();
  for (const k of VARS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(dir, { recursive: true, force: true });
});

const auditText = () => (existsSync(join(home, "audit.jsonl")) ? readFileSync(join(home, "audit.jsonl"), "utf8") : "");
const auditLines = () => auditText().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
const stored = () => kc.items()[`${COPILOT_TOKEN_SERVICE}\0${COPILOT_TOKEN_ACCOUNT}`];

/** Calls the route. An HttpError becomes `{ status, body: message }`; `handled: false` when the route let the request pass. */
async function call(method: string, seg: string[], body?: unknown): Promise<{ status?: number; body?: unknown; handled: boolean }> {
  const { ctx, req } = doubles(logs, body);
  const out: { status?: number; body?: string } = {};
  const res = { writeHead: (s: number) => void (out.status = s), end: (b: string) => void (out.body = b) } as unknown as Res;
  try {
    const handled = await copilotTokenRoutes(ctx, req, res, seg, method, admin);
    if (out.body !== undefined) seen.push(out.body);
    return { status: out.status, body: out.body === undefined ? undefined : JSON.parse(out.body), handled };
  } catch (e) {
    const status = typeof e === "object" && e !== null && "status" in e && typeof e.status === "number" ? e.status : 500;
    const message = e instanceof Error ? e.message : "";
    seen.push(message);
    return { status, body: message, handled: true };
  }
}
const put = (token: unknown) => call("PUT", ["admin", "copilot", "token"], { token });
const get = () => call("GET", ["admin", "copilot"]);
const del = () => call("DELETE", ["admin", "copilot", "token"]);

/** Every answer, every diagnostic line and the audit log of this test: none holds the token. */
const expectNoLeak = () => {
  expect(seen.join("\n")).not.toContain(TOKEN);
  expect(logs.join("\n")).not.toContain(TOKEN);
  expect(auditText()).not.toContain(TOKEN);
};

describe("GET /api/admin/copilot", () => {
  it("says that no token is stored, and nothing else", async () => {
    const r = await get();
    expect(r).toMatchObject({ status: 200, body: { tokenSet: false } });
    expect(Object.keys(r.body as object)).toEqual(["tokenSet"]);
  });

  it("says no token when the system has no secret store, and logs nothing", async () => {
    setKeychainBackendForTests({
      bin: process.env.SCF_SECURITY_BIN ?? "",
      run: () => {
        throw new KeyError("unsupported", "no secret store");
      },
    });
    try {
      expect(await get()).toMatchObject({ status: 200, body: { tokenSet: false } });
      expect(logs).toEqual([]);
    } finally {
      setKeychainBackendForTests(undefined);
    }
  });

  it("answers 500 in fixed words when the store cannot be read", async () => {
    kc.fail("find");
    const r = await get();
    expect(r.status).toBe(500);
    expect(r.body).toBe("the secret store could not be read; see the server log");
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^copilot token: /);
  });
});

describe("PUT /api/admin/copilot/token", () => {
  it("stores the token, GET says so, and one audit line is written", async () => {
    expect(await put(TOKEN)).toMatchObject({ status: 200, body: { tokenSet: true } });
    expect(stored()).toBe(TOKEN);
    expect(await get()).toMatchObject({ status: 200, body: { tokenSet: true } });
    const lines = auditLines().filter((l) => l.action === "copilot-token-set");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ result: "ok", by: ADMIN_ID });
    expectNoLeak();
  });

  it("refuses bad values with 400, without storing or auditing", async () => {
    expect(await put(42)).toMatchObject({ status: 400, body: "the token must be text" });
    for (const bad of ["short77", "has a space in it-xxxxxxxx", "x".repeat(4097)]) {
      const r = await put(bad);
      expect(r.status).toBe(400);
      expect(String(r.body)).toContain("the token must");
    }
    expect(stored()).toBeUndefined();
    expect(auditLines()).toEqual([]);
  });

  it("answers 500 in fixed words when the store refuses", async () => {
    kc.fail("add");
    const r = await put(TOKEN);
    expect(r).toMatchObject({ status: 500, body: "the token was not stored; see the server log" });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^copilot token: keychain /);
    expectNoLeak();
  });

  it("does not claim 'not stored' when the write was made but could not be read back (real chain)", async () => {
    kc.fail("find"); // the add works, the read back fails: the real code throws KeyWriteUnconfirmed
    const r = await put(TOKEN);
    expect(r.status).toBe(500);
    expect(r.body).toBe("the token may have been stored, but the change could not be confirmed; see the server log");
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^copilot token: keychain /);
    expect(stored()).toBe(TOKEN);
    expectNoLeak();
  });

  it("does not claim 'not stored' when the lock could not be released after the change", async () => {
    const real = vi.mocked(copilot.setCopilotTokenAsync).getMockImplementation();
    vi.mocked(copilot.setCopilotTokenAsync).mockImplementationOnce(async (...a) => {
      await real?.(...a);
      throw new StoreError("cannot-write", join(home, "auth.lock"), "cannot be unlocked (EACCES)");
    });
    const r = await put(TOKEN);
    expect(r.status).toBe(500);
    expect(r.body).toBe("the token may have been stored, but the change could not be confirmed; see the server log");
    expect(logs).toEqual(["copilot token: auth.lock cannot-write"]);
    expect(stored()).toBe(TOKEN);
    expectNoLeak();
  });

  it("answers 409 in fixed words to a second change while one is running, and touches nothing", async () => {
    const hold = holdKeychainAdd();
    const first = put(TOKEN);
    try {
      await hold.started;
      const second = await put(TOKEN);
      expect(second).toMatchObject({ status: 409, body: "another change of the Copilot token is in progress; try again in a moment" });
      expect(await del()).toMatchObject({ status: 409 });
      expect(logs).toEqual([`copilot token: change in progress; marker: ${join(home, "copilot-token-busy.json")}`, `copilot token: change in progress; marker: ${join(home, "copilot-token-busy.json")}`]);
      expect(auditLines()).toEqual([]);
      expect(await get()).toMatchObject({ status: 200 });
    } finally {
      hold.open();
    }
    expect(await first).toMatchObject({ status: 200, body: { tokenSet: true } });
    expect(auditLines().filter((l) => l.action === "copilot-token-set")).toHaveLength(1);
    expect(existsSync(join(home, "copilot-token-busy.json"))).toBe(false);
    expect(existsSync(join(home, "copilot-token-pending.json"))).toBe(false);
    expectNoLeak();
  });
});

describe("DELETE /api/admin/copilot/token", () => {
  it("removes the token, can be repeated, and audits each call", async () => {
    await put(TOKEN);
    expect(await del()).toMatchObject({ status: 200, body: { removed: true } });
    expect(await del()).toMatchObject({ status: 200, body: { removed: false } });
    expect(stored()).toBeUndefined();
    expect(auditLines().filter((l) => l.action === "copilot-token-clear")).toHaveLength(2);
    expectNoLeak();
  });

  it("answers 500 in fixed words when the store refuses", async () => {
    await put(TOKEN);
    kc.fail("delete");
    const r = await del();
    expect(r).toMatchObject({ status: 500, body: "the token was not removed; see the server log" });
    expect(logs).toHaveLength(1);
    expectNoLeak();
  });

  it("does not claim 'not removed' when the removal was not confirmed by the secret store", async () => {
    await put(TOKEN);
    const real = vi.mocked(copilot.clearCopilotTokenAsync).getMockImplementation();
    vi.mocked(copilot.clearCopilotTokenAsync).mockImplementationOnce(async (...a) => {
      await real?.(...a);
      throw new KeyRemoveUnconfirmed("the Keychain did not confirm the removal");
    });
    const r = await del();
    expect(r.status).toBe(500);
    expect(r.body).toBe("the token may have been removed, but the change could not be confirmed; see the server log");
    expect(logs).toEqual(["copilot token: keychain failed"]);
    expectNoLeak();
  });

  it("does not claim 'not removed' when the lock could not be released after the change", async () => {
    await put(TOKEN);
    const real = vi.mocked(copilot.clearCopilotTokenAsync).getMockImplementation();
    vi.mocked(copilot.clearCopilotTokenAsync).mockImplementationOnce(async (...a) => {
      await real?.(...a);
      throw new StoreError("cannot-write", join(home, "auth.lock"), "cannot be unlocked (EACCES)");
    });
    const r = await del();
    expect(r.status).toBe(500);
    expect(r.body).toBe("the token may have been removed, but the change could not be confirmed; see the server log");
    expectNoLeak();
  });
});

describe("other requests", () => {
  it("are not handled", async () => {
    expect((await call("POST", ["admin", "copilot", "token"])).handled).toBe(false);
    expect((await call("GET", ["admin", "copilot", "x"])).handled).toBe(false);
    expect((await call("GET", ["admin", "mail"])).handled).toBe(false);
  });
});

describe("GET /api/providers and GitHub Copilot (#1695)", () => {
  const claudeRow: AgentStatus = { agent: "claude", installed: true, detail: "Claude Code CLI" };
  const codexRow: AgentStatus = { agent: "codex", installed: true, loggedIn: true, detail: "ok" };
  const rows = [claudeRow, codexRow];

  /** A fake Copilot program that prints a version. */
  const fakeCopilot = () => {
    const file = join(dir, "copilot-fake");
    writeFileSync(file, "#!/bin/sh\necho 1.0.0\n");
    chmodSync(file, 0o755);
    return file;
  };

  /** Calls the providers route; `agentStatuses` and `providerStatuses` are the fakes of the mock at the top. */
  async function providers(): Promise<{ agents: AgentStatus[] }> {
    const out: { status?: number; body?: string } = {};
    const res = { writeHead: (s: number) => void (out.status = s), end: (b: string) => void (out.body = b) } as unknown as Res;
    const ctx = { config: () => ConfigSchema.parse({}) } as unknown as Ctx;
    const req = doubles(logs).req;
    expect(await adminRoutes(ctx, req, res, ["providers"], "GET", admin)).toBe(true);
    expect(out.status).toBe(200);
    return JSON.parse(out.body ?? "{}") as { agents: AgentStatus[] };
  }

  it("leaves the list as it is when Copilot is not installed", () => {
    const missing: AgentStatus = { agent: "copilot", installed: false, detail: "not found" };
    expect(agentsWithCopilot(rows, missing)).toEqual(rows);
  });

  it("appends the Copilot row when it is installed", () => {
    const row: AgentStatus = { agent: "copilot", installed: true, loggedIn: false, tokenState: "missing", detail: "no token" };
    expect(agentsWithCopilot(rows, row)).toEqual([...rows, row]);
  });

  it("answers without a Copilot row when the program is missing", async () => {
    process.env.FACTORY_COPILOT_BIN = join(dir, "no-such-copilot");
    expect((await copilotStatus()).installed).toBe(false);
    expect((await providers()).agents).toEqual(rows);
  });

  it("answers with a Copilot row that says no token is stored", async () => {
    process.env.FACTORY_COPILOT_BIN = fakeCopilot();
    const { agents } = await providers();
    expect(agents.slice(0, 2)).toEqual(rows);
    expect(agents).toHaveLength(3);
    expect(agents[2]).toMatchObject({ agent: "copilot", installed: true, loggedIn: false, tokenState: "missing" });
  });

  it("answers with a ready row when a token is stored", async () => {
    process.env.FACTORY_COPILOT_BIN = fakeCopilot();
    expect(await put(TOKEN)).toMatchObject({ status: 200 });
    const { agents } = await providers();
    expect(agents[2]).toMatchObject({ agent: "copilot", loggedIn: true, tokenState: "stored" });
    expect(JSON.stringify(agents)).not.toContain(TOKEN);
  });

  it("shows an unreadable secret store as such, not as a missing token", async () => {
    process.env.FACTORY_COPILOT_BIN = fakeCopilot();
    kc.fail("find");
    const { agents } = await providers();
    expect(agents[2]).toMatchObject({ agent: "copilot", loggedIn: false, tokenState: "unreadable" });
  });

  it("accepts the copilot agent in a routing rule and matches a Copilot step", () => {
    const config = ConfigSchema.parse({ router: { rules: [{ agent: "copilot", model: "sonnet" }] } });
    expect(matchRule(config, "f", "s", 1, () => "copilot")).toBeDefined();
    expect(matchRule(config, "f", "s", 1, () => "claude")).toBeUndefined();
    expect(() => ConfigSchema.parse({ router: { rules: [{ agent: "gemini", model: "sonnet" }] } })).toThrow();
  });
});
