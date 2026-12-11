import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addAiAccount, setAiAccountOf } from "../src/auth/ai-accounts.js";
import { createUser } from "../src/auth/users.js";
import { ConfigSchema, type Config } from "../src/config.js";
import { loadRun, saveRun, spentTodayBy } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { Scheduler, type Job } from "../src/queue/scheduler.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { TEST_PASSWORD } from "./helpers/session.js";
import { waitForFile } from "./helpers/gate-wait.js";

// The per-user limits (#1379) count a person's runs whatever AI account they use: A has accounts, B has none, both are held the same way.
const PLAIN = parseFlow(`name: plain
workspace: empty
steps:
  - {id: a, type: shell, run: "true"}
`);
const gateFlow = (dir: string) => parseFlow(`name: slow
workspace: empty
steps:
  - {id: a, type: shell, run: '${waitForFile(dir, "$FACTORY_RUN_ID")}'}
`);

describe("per-user limits with AI accounts", () => {
  let A = "", B = "";
  let tmp: string;
  let kc: FakeKeychain;
  let limits: Record<string, { maxConcurrent?: number; maxRunsPerDay?: number; dailyBudgetUsd?: number }> = {};
  let s: Scheduler;
  let gate = PLAIN;
  const cfg = (): Config => ({ ...ConfigSchema.parse({}), concurrency: 5 });
  const mk = () => (s = new Scheduler({ runsDir: join(tmp, "runs"), config: cfg, userLimits: (id) => limits[id] ?? {} }));
  const job = (flow = gate): Job => ({ kind: "run", flow, task: "t", repo: tmp, vars: {} });
  const waitFor = async (fn: () => boolean) => {
    for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 50));
    expect(fn()).toBe(true);
  };
  const open = (runId: string) => writeFileSync(join(tmp, "gates", runId), "");
  const idle = () => waitFor(() => s.queue().active.length === 0 && s.list().length > 0);

  beforeAll(async () => {
    kc = fakeKeychain();
    A = (await createUser({ name: "Ann", email: "ann@example.com", password: TEST_PASSWORD, role: "admin" })).id;
    B = (await createUser({ name: "Bob", email: "bob@example.com", password: TEST_PASSWORD, role: "admin" })).id;
    const claude = addAiAccount({ name: "Team Claude", kind: "claude-oauth-token", secret: "placeholder-" + "Fa3".repeat(8) });
    setAiAccountOf(A, { claude: claude.id });
  });
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "factory-acct-limits-"));
    mkdirSync(join(tmp, "runs"));
    mkdirSync(join(tmp, "gates"));
    gate = gateFlow(join(tmp, "gates"));
    limits = {};
  });
  afterEach(async () => {
    for (const p of s.queue().pending) s.cancel(p.runId);
    for (const a of s.queue().active) open(a.runId);
    await waitFor(() => s.queue().active.length === 0);
    rmSync(tmp, { recursive: true, force: true });
  });

  it("holds a second run at maxConcurrent for the owner with an account and the owner without", async () => {
    mk();
    limits[A] = { maxConcurrent: 1 };
    limits[B] = { maxConcurrent: 1 };
    for (const [id, name] of [[A, "a"], [B, "b"]] as const) {
      s.submit(job(), { source: `${name}1`, owner: id });
      s.submit(job(), { source: `${name}2`, owner: id });
    }
    expect(s.queue().active.map((x) => x.source).sort()).toEqual(["a1", "b1"]);
    expect(s.queue().pending.map((p) => [p.source, p.limit]).sort()).toEqual([["a2", "concurrent"], ["b2", "concurrent"]]);
    const first = s.queue().active.find((x) => x.source === "a1")!;
    open(first.runId);
    await waitFor(() => s.queue().active.some((x) => x.source === "a2"));
  });

  it("holds a run at maxRunsPerDay, counted from the run files", async () => {
    mk();
    for (const [id, name] of [[A, "a"], [B, "b"]] as const) s.submit(job(PLAIN), { source: `${name}1`, owner: id });
    await idle();
    limits[A] = { maxRunsPerDay: 1 };
    limits[B] = { maxRunsPerDay: 1 };
    for (const [id, name] of [[A, "a"], [B, "b"]] as const) s.submit(job(PLAIN), { source: `${name}2`, owner: id });
    expect(s.queue().pending.map((p) => [p.source, p.limit]).sort()).toEqual([["a2", "per_day"], ["b2", "per_day"]]);
  });

  it("holds a run at dailyBudgetUsd, spend read from the run files", async () => {
    mk();
    for (const [id, name] of [[A, "a"], [B, "b"]] as const) s.submit(job(PLAIN), { source: `${name}1`, owner: id });
    await idle();
    for (const r of s.list()) {
      const run = loadRun(join(tmp, "runs"), r.runId)!;
      run.totalCostUsd = 2;
      saveRun(run);
    }
    expect(spentTodayBy(join(tmp, "runs"), A)).toBe(2);
    expect(spentTodayBy(join(tmp, "runs"), B)).toBe(2);
    limits[A] = { dailyBudgetUsd: 1 };
    limits[B] = { dailyBudgetUsd: 1 };
    for (const [id, name] of [[A, "a"], [B, "b"]] as const) s.submit(job(PLAIN), { source: `${name}2`, owner: id });
    expect(s.queue().pending.map((p) => [p.source, p.limit]).sort()).toEqual([["a2", "budget"], ["b2", "budget"]]);
  });

  afterAll(() => kc.remove());
});
