import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { disposeIdentity, REASON_REDIRECT_THREW, redirectIdentity, supplyIdentity } from "../src/auth/identity.js";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { runReadCount, saveRun, spentToday, type RunSummary } from "../src/engine/state.js";
import { briefsOf } from "./helpers/briefs.js";
import { findingsFile, saveFindings, type Finding } from "../src/monitor/findings.js";
import { saveGuard } from "../src/monitor/guard.js";
import { nextStep } from "../src/next-step.js";
import { toHold } from "../src/queue/watcher.js";
import { auditIdsPath } from "../src/auth/audit-ids.js";
import { health, RUN_INDEX_BUILDING } from "../src/server/health.js";
import { nextFor, runSince } from "../src/server/next.js";
import { putAside } from "../src/server/your-turn.js";
import { addSkillPins } from "../src/skills/lock.js";
import { clearSkillRegistryCache, discoverSkills } from "../src/skills/registry.js";
import type { ApiContext } from "../src/server/server.js";

const NOW = new Date("2026-10-01T12:00:00Z");
// GET /api/health carries the version of package.json (#876)
const PKG = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const MIN = 60_000;
const DAY = 86_400_000;

let n = 0;
const run = (over: Partial<RunSummary> = {}): RunSummary =>
  ({
    runId: `r${++n}`, flow: "github-issue", task: "do it", status: "failed", startedAt: ago(10 * MIN), finishedAt: ago(5 * MIN),
    vars: { github_repo: "acme/app", issue: String(100 + n) }, history: [], totalCostUsd: 0, state: { next: null, steps: {}, visits: {} },
    runDir: "/tmp/none", ...over,
  }) as unknown as RunSummary;
const limited = (agent: string | undefined, over: Partial<RunSummary> = {}) =>
  run({ status: "stopped", reason: "usage limit reached — resets 11:52", history: agent ? [{ agent } as never] : [], ...over });
const factoryFailure = (over: Partial<RunSummary> = {}) => run({ status: "failed", reason: "internal error: boom", ...over });

const wcfg = (id: string, repo = "acme/app", over: Record<string, unknown> = {}) => WatcherSchema.parse({ id, github_repo: repo, ...over });
const wstatus = (id: string, over: Record<string, unknown> = {}) => ({ id, lastActions: [], ...over });

interface Setup {
  runs?: RunSummary[];
  active?: string[];
  pending?: string[];
  watchers?: { cfg: ReturnType<typeof wcfg>; status: ReturnType<typeof wstatus> }[];
  restart?: ApiContext["restart"];
  config?: Record<string, unknown>;
  runsDir?: string;
  get?: (id: string) => Partial<RunSummary> | undefined;
  selfUpdate?: ApiContext["selfUpdate"];
  /** The run index is not built yet. */
  building?: boolean;
}
const ctxOf = (s: Setup = {}): ApiContext => {
  const runs = s.runs ?? [];
  const watchers = s.watchers ?? [];
  return {
    opts: { runsDir: s.runsDir ?? "/nonexistent" },
    restart: s.restart,
    selfUpdate: s.selfUpdate,
    config: () => ConfigSchema.parse({ protected_branches: [], ...s.config }),
    scheduler: {
      list: () => runs,
      slimRuns: () => runs,
      runIndexReady: () => !s.building,
      spentToday: (now?: Date) => spentToday(s.runsDir ?? "/nonexistent", now),
      ownerBudgetUsed: () => false,
      statusOf: (id: string) => (s.get?.(id) ?? runs.find((r) => r.runId === id))?.status,
      briefs: () => briefsOf(runs as never),
      get: (id: string) => s.get?.(id) ?? runs.find((r) => r.runId === id),
      slimOf: (id: string) => s.get?.(id) ?? runs.find((r) => r.runId === id),
      whenIndexReady: async () => {},
      queue: () => ({ active: (s.active ?? []).map((runId) => ({ runId })), pending: (s.pending ?? []).map((runId) => ({ runId, kind: "run" })) }),
    },
    watchers: {
      tracked: () => watchers.map((w) => ({ watcher: w.cfg, status: w.status, issues: [] })),
      statuses: () => watchers.map((w) => ({ ...w.cfg, status: w.status })),
    },
  } as unknown as ApiContext;
};
const kinds = (h: ReturnType<typeof health>) => h.problems.map((p) => p.kind);

describe("health(): while the run index is built", () => {
  it("answers with a notice and reads no run", () => {
    const c = ctxOf({ building: true, restart: { why: "update" } as never, config: { daily_budget_usd: 5 } });
    const boom = () => {
      throw new Error("a run was read");
    };
    Object.assign(c.scheduler, { slimRuns: boom, list: boom, briefs: boom, get: boom, statusOf: boom, spentToday: boom, ownerBudgetUsed: boom });
    const reads = runReadCount();
    const h = health(c, NOW);
    expect(h.runIndexBuilding).toBe(RUN_INDEX_BUILDING);
    expect(kinds(h)).toEqual(["restart"]);
    expect(runReadCount()).toBe(reads);
  });

  it("has no notice once the index is built", () => {
    expect(health(ctxOf(), NOW)).not.toHaveProperty("runIndexBuilding");
  });
});

describe("health(): the monitor does not run (#1030)", () => {
  const check = (last: string, config: Record<string, unknown> = {}) => {
    rmSync(join(process.env.FACTORY_HOME!, "monitor-alarm.json"), { force: true });
    const c = ctxOf({ config: { watchers: [{ id: "mon", source: "monitor" }], ...config } });
    Object.assign(c.watchers, { monitorLastCheck: () => last });
    return health(c, NOW);
  };

  it("is a problem after 2 hours without a check", () => {
    const h = check(ago(180 * MIN));
    expect(h.ok).toBe(false);
    expect(kinds(h)).toContain("monitor_silent");
    expect(kinds(check(ago(10 * MIN)))).not.toContain("monitor_silent");
  });

  it("says that the monitor is turned off", () => {
    const h = check(ago(180 * MIN), { monitor: { enabled: false } });
    expect(h.problems.find((p) => p.kind === "monitor_silent")?.text).toContain("turned off");
  });
});

describe("health(): a restart does not end a silence (#1030)", () => {
  it("stays red after a restart without a new check", () => {
    rmSync(join(process.env.FACTORY_HOME!, "monitor-alarm.json"), { force: true });
    const before = ctxOf({ config: { watchers: [{ id: "mon", source: "monitor" }] } });
    Object.assign(before.watchers, { monitorLastCheck: () => ago(180 * MIN) });
    expect(kinds(health(before, NOW))).toContain("monitor_silent");
    const restarted = ctxOf({ config: { watchers: [{ id: "mon", source: "monitor" }] } });
    Object.assign(restarted.watchers, { monitorLastCheck: () => undefined, startedAt: new Date(NOW.getTime() - 1000) });
    const h = health(restarted, NOW);
    expect(h.ok).toBe(false);
    expect(kinds(h)).toContain("monitor_silent");
  });
});

describe("health(): services (#867)", () => {
  const view = (name: string, state: string, over: Record<string, unknown> = {}) => ({ name, state, since: NOW.toISOString(), restarts: 0, ...over });
  it("has no services key without services", () => {
    expect(health(ctxOf())).not.toHaveProperty("services");
    const c = ctxOf();
    c.services = { view: () => [], stop: async () => undefined, stopNow: () => undefined };
    expect(health(c)).not.toHaveProperty("services");
  });

  it("lists the services; a refused one is a problem, a running one is not", () => {
    const c = ctxOf();
    c.services = { view: () => [view("a", "running"), view("b", "refused", { problem: "the signature does not match the program" })] as never, stop: async () => undefined, stopNow: () => undefined };
    const h = health(c);
    expect(h.services).toHaveLength(2);
    expect(h.summary).toBe("1 problem");
    expect(h.ok).toBe(false);
    c.services = { view: () => [view("a", "running")] as never, stop: async () => undefined, stopNow: () => undefined };
    expect(health(c).ok).toBe(true);
  });
});

describe("health(): audit ids switch (#2168)", () => {
  it("shows a damaged switch file as a problem, and clears it when the file is fixed or removed", () => {
    const file = auditIdsPath();
    writeFileSync(file, "{");
    const h = health(ctxOf(), NOW);
    expect(h.auditIdsProblem?.reason).toContain("audit-ids.json cannot be used (not-json)");
    expect(h.ok).toBe(false);
    expect(h.summary).toBe("1 problem");
    writeFileSync(file, JSON.stringify({ version: 1, on: true, changed: "2026-10-01T12:00:00.000Z" }));
    expect(health(ctxOf(), NOW)).not.toHaveProperty("auditIdsProblem");
    writeFileSync(file, "{");
    expect(health(ctxOf(), NOW).ok).toBe(false);
    rmSync(file);
    const fixed = health(ctxOf(), NOW);
    expect(fixed).not.toHaveProperty("auditIdsProblem");
    expect(fixed.ok).toBe(true);
  });
});

describe("health(): plugins", () => {
  it("adds nothing without plugins, or when the file matches", () => {
    expect(health(ctxOf())).not.toHaveProperty("pluginProblems");
    const c = ctxOf();
    c.plugins = { entries: [], plugins: [], problems: [] };
    const h = health(c);
    expect(h).not.toHaveProperty("pluginProblems");
    expect(h.ok).toBe(true);
  });
  it("lists a plugin problem and counts it", () => {
    const c = ctxOf();
    c.plugins = { entries: [], plugins: [], problems: [{ plugin: "acme", reason: "late failure" }] };
    const h = health(c);
    expect(h.pluginProblems).toEqual([{ plugin: "acme", reason: "late failure" }]);
    expect(h.ok).toBe(false);
    expect(h.summary).toBe("1 problem");
  });
  it("a refused sign-in keeps the health green; a fault turns it red until a proven call works (#2150)", async () => {
    let step: "refuse" | "throw" | "unproven" | "good" = "refuse";
    const provider = {
      resolve: () => null,
      redirect: () => {
        if (step === "refuse") throw Object.assign(new Error("no"), { signInRefused: true });
        if (step === "throw") throw new Error("down");
        return step === "unproven" ? { location: "/", unproven: true } : { location: "/" };
      },
    };
    expect(supplyIdentity({ owner: "h", plugin: "idp", provider, report: () => undefined })).toBe("ok");
    try {
      const c = ctxOf();
      c.plugins = { entries: [], plugins: [], problems: [] };
      const req = { method: "GET", url: "/", headers: {}, remoteAddress: "127.0.0.1" };
      await redirectIdentity("callback", req);
      expect(health(c).ok).toBe(true);
      expect(health(c)).not.toHaveProperty("pluginProblems");
      step = "throw";
      await redirectIdentity("callback", req);
      expect(health(c).ok).toBe(false);
      expect(health(c).pluginProblems).toEqual([{ plugin: "idp", reason: REASON_REDIRECT_THREW }]);
      step = "unproven";
      await redirectIdentity("callback", req);
      expect(health(c).ok).toBe(false);
      step = "good";
      await redirectIdentity("callback", req);
      expect(health(c).ok).toBe(true);
    } finally {
      disposeIdentity("h");
    }
  });
});

describe("health(): plugin connectors (#1941)", () => {
  it("lists a plugin connector whose plugin is not loaded", () => {
    const c = ctxOf({ config: { connectors: [{ id: "docs", title: "Docs", transport: { type: "plugin", plugin: "docs.mjs" }, hosts: [], tools: [{ name: "docs/search", access: "read" }] }] } });
    const h = health(c);
    expect(h.pluginProblems?.[0]?.reason).toContain('no loaded plugin is named "docs.mjs"');
    expect(h.ok).toBe(false);
  });
});

describe("health(): skills", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    clearSkillRegistryCache();
  });
  const tmpDir = () => {
    const d = mkdtempSync(join(tmpdir(), "health-skills-"));
    dirs.push(d);
    return d;
  };

  it("adds nothing by default", () => {
    const h = health(ctxOf(), NOW);
    expect(h.ok).toBe(true);
    expect("skillProblems" in h).toBe(false);
    expect("skillProblemsMore" in h).toBe(false);
  });

  it("a missing configured root is a problem, with a label and no path", () => {
    const missing = join(tmpDir(), "nope");
    const h = health(ctxOf({ config: { skills: { releases: { allow_unreleased: true }, roots: [missing] } } }), NOW);
    expect(h.ok).toBe(false);
    expect(h.summary).toBe("1 problem");
    expect(h.skillProblems?.[0]).toMatchObject({ root: "skills.roots[0]" });
    expect(JSON.stringify(h)).not.toContain(missing);
  });

  it("an invalid package names its folder; the list is capped and the rest is counted", () => {
    const root = tmpDir();
    for (let i = 0; i < 25; i++) mkdirSync(join(root, `bad${String(i).padStart(2, "0")}`));
    const h = health(ctxOf({ config: { skills: { releases: { allow_unreleased: true }, roots: [root] } } }), NOW);
    expect(h.summary).toBe("25 problems");
    expect(h.skillProblems).toHaveLength(20);
    expect(h.skillProblems?.[0]).toMatchObject({ root: "skills.roots[0]", package: "bad00" });
    expect(h.skillProblemsMore).toBe(5);
  });

  it("a missing root after a noisy root is still named", () => {
    const noisy = tmpDir();
    for (let i = 0; i < 25; i++) mkdirSync(join(noisy, `bad${String(i).padStart(2, "0")}`));
    const h = health(ctxOf({ config: { skills: { releases: { allow_unreleased: true }, roots: [noisy, join(tmpDir(), "nope")] } } }), NOW);
    expect(h.skillProblems?.[0]).toMatchObject({ root: "skills.roots[1]" });
    expect(h.skillProblems).toHaveLength(20);
  });

  describe("integrity and lock", () => {
    let savedHome: string | undefined;
    let home: string;
    beforeEach(() => {
      savedHome = process.env.FACTORY_HOME;
      home = tmpDir();
      process.env.FACTORY_HOME = home;
      clearSkillRegistryCache();
    });
    afterEach(() => {
      if (savedHome === undefined) delete process.env.FACTORY_HOME;
      else process.env.FACTORY_HOME = savedHome;
    });
    const pkg = (root: string, id: string, version = "1.0.0", note = "") => {
      const d = join(root, id);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "SKILL.md"), `---\nname: ${id}\ndescription: A test skill.\n---\n\nDo it.${note}\n`);
      writeFileSync(join(d, "skill.yaml"), `id: ${id}\nversion: ${version}\n`);
    };
    const pinned = (root: string, id: string, version = "1.0.0") => {
      pkg(root, id, version);
      const reg = discoverSkills(ConfigSchema.parse({ skills: { releases: { allow_unreleased: true }, roots: [root] } }).skills, {});
      const e = reg.byKey.get(`${id}@${version}`)!;
      addSkillPins([{ key: e.key, digest: e.digest }]);
      pkg(root, id, version, " Changed.");
      clearSkillRegistryCache();
      return e.digest;
    };
    const ctx = (roots: string[]) => ctxOf({ config: { skills: { releases: { allow_unreleased: true }, roots } } });

    it("a tampered pinned package is a problem with both digests", () => {
      const root = tmpDir();
      const old = pinned(root, "tamper");
      const h = health(ctx([root]), NOW);
      expect(h.skillProblems).toHaveLength(1);
      expect(h.skillProblems![0]).toMatchObject({ source: "admin", root: "skills.roots[0]", package: "tamper" });
      expect(h.skillProblems![0]!.reason).toContain(old);
      expect(h.skillProblems![0]!.reason).toMatch(/actual sha256:[0-9a-f]{64}\)$/);
    });

    it("keeps the actual digest when id and version are 64 characters", () => {
      const root = tmpDir();
      const id = "a".repeat(64);
      const version = "1.0.0-" + "b".repeat(58);
      expect(version).toHaveLength(64);
      pinned(root, id, version);
      const r = health(ctx([root]), NOW).skillProblems![0]!.reason;
      expect(r.length).toBeLessThanOrEqual(400);
      expect(r).toMatch(/actual sha256:[0-9a-f]{64}\)$/);
    });

    it("shows the integrity problem before the root problems and the package errors", () => {
      const root = tmpDir();
      for (let i = 0; i < 25; i++) mkdirSync(join(root, `bad${String(i).padStart(2, "0")}`));
      pinned(root, "zz-tampered");
      const h = health(ctx([root, join(tmpDir(), "nope")]), NOW);
      expect(h.skillProblems).toHaveLength(20);
      expect(h.skillProblems![0]).toMatchObject({ package: "zz-tampered" });
      expect(h.skillProblems![1]).toMatchObject({ root: "skills.roots[1]" });
      expect(h.skillProblemsMore).toBe(7);
    });

    it("a corrupt lock is one problem without a path", () => {
      writeFileSync(join(home, "skills.lock.json"), "{");
      const h = health(ctxOf(), NOW);
      expect(h.skillProblems).toMatchObject([{ root: "skill lock" }]);
      expect(JSON.stringify(h)).not.toContain(home);
    });

    it("never creates a lock file", () => {
      health(ctxOf(), NOW);
      expect(existsSync(join(home, "skills.lock.json"))).toBe(false);
    });
  });

  it("covers an enabled repository source", () => {
    const repo = tmpDir();
    mkdirSync(join(repo, ".claude-factory", "skills", "broken"), { recursive: true });
    const ctx = ctxOf({ config: { skills: { repository: true } } });
    (ctx as unknown as { opts: { repo: string } }).opts.repo = repo;
    const h = health(ctx, NOW);
    expect(h.skillProblems).toMatchObject([{ source: "repository", package: "broken" }]);
  });
});

describe("health(): version and update", () => {
  it("shows the version and the update line, and they are not problems", () => {
    const view = { version: { commit: "a".repeat(40), date: "2026-10-01T10:00:00Z" }, update: { waiting: true, commit: "b".repeat(40), text: "An update is waiting (bbbbbbb): the checkout has local changes." } };
    const h = health(ctxOf({ selfUpdate: { view: () => view } }), NOW);
    expect(h.ok).toBe(true);
    expect(h.summary).toBe("All good");
    expect(h.problems).toEqual([]);
    expect(h.version).toEqual(view.version);
    expect(h.update).toEqual(view.update);
  });

  it("names every run a tested update waits for, also more than ten", () => {
    const active = Array.from({ length: 12 }, (_, i) => `run-${i}`);
    const status = { checkedAt: ago(MIN), stage: { kind: "tested" as const, commit: "b".repeat(40), since: ago(MIN) } };
    const h = health(ctxOf({ active, selfUpdate: { view: () => ({ status }) } }), NOW);
    expect(h.selfUpdate).toEqual({ ...status, stage: { ...status.stage, runs: active } });
    expect(status.stage).not.toHaveProperty("runs"); // a copy: the updater's own status is not changed
  });

  it("gives no runs to another stage", () => {
    const status = { stage: { kind: "building" as const, commit: "b".repeat(40), since: ago(MIN) } };
    expect(health(ctxOf({ active: ["a"], selfUpdate: { view: () => ({ status }) } }), NOW).selfUpdate).toEqual(status);
  });

  it("leaves both out when the server has no updater", () => {
    const h = health(ctxOf(), NOW);
    expect("selfUpdate" in h).toBe(false);
    expect("version" in h).toBe(false);
    expect("update" in h).toBe(false);
  });
});

describe("health(): the supervisor (#1027)", () => {
  it("shows it when the server is supervised, and it is never a problem", () => {
    const without = health(ctxOf(), NOW);
    expect(without).not.toHaveProperty("supervisor");
    const supervisor = { commit: "a".repeat(40), code: "b".repeat(12), current: false, canRestartItself: false };
    const h = health({ ...ctxOf(), supervisor }, NOW);
    expect(h.supervisor).toEqual(supervisor);
    expect([h.ok, h.summary, h.problems]).toEqual([without.ok, without.summary, without.problems]);
  });
});

describe("health()", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  it("a monitor adds no repository; a failing monitor check is a problem with no repository", () => {
    const cfg = WatcherSchema.parse({ id: "mon", source: "monitor" });
    const withMonitor = (status: ReturnType<typeof wstatus>) => {
      const ctx = ctxOf();
      // the manager does not track a monitor, but lists its status
      (ctx.watchers as unknown as { statuses: () => unknown }).statuses = () => [{ ...cfg, status }];
      return health(ctx, NOW);
    };
    const good = withMonitor(wstatus("mon", { lastOk: ago(MIN), lastTick: ago(MIN) }));
    expect(good).toEqual({ ok: true, summary: "All good", problems: [], repos: [], package: PKG });
    const bad = withMonitor(wstatus("mon", { lastError: "disk is gone" }));
    expect(bad.problems.map((p) => p.kind)).toEqual(["watcher_error"]);
    expect(bad.problems[0]!.repo).toBe("");
    expect(bad.repos).toEqual([]);
  });

  it("says All good when nothing is wrong", () => {
    expect(health(ctxOf(), NOW)).toEqual({ ok: true, summary: "All good", problems: [], repos: [], package: PKG });
  });

  it("a server that waits to restart says how many runs it waits for", () => {
    const h = health(ctxOf({ restart: { why: "new_version", since: ago(MIN) }, active: ["a"], pending: ["b"] }), NOW);
    expect(h.summary).toBe("1 problem");
    expect(h.problems[0]!.text).toBe("A new version is waiting — it restarts after 2 runs.");
  });

  it("skips the stale check while restarting, but keeps a watcher error", () => {
    const cfg = wcfg("a");
    const stale = { cfg, status: wstatus("a", { startedAt: ago(DAY), lastTick: ago(DAY) }) };
    const restart = { why: "new_version" as const, since: ago(MIN) };
    expect(kinds(health(ctxOf({ restart, watchers: [stale] }), NOW))).toEqual(["restart"]);
    expect(kinds(health(ctxOf({ watchers: [stale] }), NOW))).toEqual(["watcher_stale"]);
    const err = { cfg, status: wstatus("a", { lastError: "boom" }) };
    expect(kinds(health(ctxOf({ restart, watchers: [err] }), NOW))).toEqual(["restart", "watcher_error"]);
  });

  describe("usage limit", () => {
    it("is one problem per agent, with the newest run", () => {
      const a = limited("codex:openai:gpt-5", { finishedAt: ago(20 * MIN), reason: "usage limit reached — resets 10:00" });
      const b = limited("codex:openai:gpt-5", { finishedAt: ago(5 * MIN), reason: "usage limit reached — resets 11:52" });
      const c = limited("claude:anthropic:sonnet", { finishedAt: ago(8 * MIN) });
      const h = health(ctxOf({ runs: [a, b, c] }), NOW);
      expect(h.problems.map((p) => p.why)).toEqual(["The Codex usage limit is reached", "The Claude usage limit is reached"]);
      expect(h.problems[0]!.until).toBe("11:52");
      expect(h.problems[0]!.where.url).toBe("#/runs");
    });

    it("ignores old, superseded and failed runs, and names an unknown agent AI", () => {
      const old = limited("codex", { finishedAt: ago(61 * MIN) });
      const first = limited("claude", { vars: { github_repo: "acme/app", issue: "9" }, startedAt: ago(30 * MIN) });
      const newer = run({ status: "succeeded", vars: { github_repo: "acme/app", issue: "9" }, startedAt: ago(20 * MIN) });
      const failed = run({ status: "failed", reason: "usage limit reached", history: [{ agent: "codex" } as never] });
      // A failed run is no usage-limit problem (it counts as a Foundry failure, with its own sentence).
      expect(kinds(health(ctxOf({ runs: [old, newer, first, failed] }), NOW)).filter((k) => k === "usage_limit")).toEqual([]);
      expect(health(ctxOf({ runs: [limited(undefined)] }), NOW).problems[0]!.why).toBe("The AI usage limit is reached");
    });
  });

  it("a used-up daily budget is a problem, when limits are on", () => {
    const runsDir = mkdtempSync(join(tmpdir(), "health-"));
    dirs.push(runsDir);
    const runDir = join(runsDir, "r-cost");
    mkdirSync(runDir);
    saveRun(run({ runId: "r-cost", runDir, status: "succeeded", startedAt: NOW.toISOString(), totalCostUsd: 6 }));
    const h = health(ctxOf({ runsDir, config: { daily_budget_usd: 5 } }), NOW);
    expect(h.problems).toHaveLength(1);
    expect(h.problems[0]).toMatchObject({ kind: "daily_budget", where: { url: "#/settings" } });
    expect(kinds(health(ctxOf({ runsDir, config: { daily_budget_usd: 5, cost_limits: false } }), NOW))).toEqual([]);
    expect(kinds(health(ctxOf({ runsDir }), NOW))).toEqual([]);
  });

  describe("watcher error", () => {
    it("names the repository and a connection problem", () => {
      const h = health(ctxOf({ watchers: [{ cfg: wcfg("a"), status: wstatus("a", { lastError: "cannot access acme/app with gh: boom", errorCount: 3 }) }] }), NOW);
      expect(h.problems[0]!.why).toBe("The watcher for acme/app can't reach GitHub: GitHub did not answer or did not let it in");
    });

    it("shows equal sentences once and different ones for the same repository both", () => {
      const conn = (id: string) => ({ cfg: wcfg(id), status: wstatus(id, { lastError: "cannot access acme/app with gh: boom", errorCount: 3 }) });
      expect(health(ctxOf({ watchers: [conn("a"), conn("b")] }), NOW).problems).toHaveLength(1);
      const bad = { cfg: wcfg("b"), status: wstatus("b", { lastError: 'invalid interval "soon"' }) };
      expect(health(ctxOf({ watchers: [conn("a"), bad] }), NOW).problems).toHaveLength(2);
    });
  });

  it("a closed issue with a busy run is listed once, until the run is not busy", () => {
    const hold = toHold(nextStep("closed_elsewhere", { repo: "acme/app", issue: 4, runId: "r-busy" }, { issueUrl: "https://github.com/acme/app/issues/4" }));
    const two = [{ cfg: wcfg("a"), status: wstatus("a", { holds: [hold] }) }, { cfg: wcfg("b"), status: wstatus("b", { holds: [hold] }) }];
    const busy = health(ctxOf({ watchers: two, get: () => ({ status: "running" }) }), NOW);
    expect(kinds(busy)).toEqual(["closed_elsewhere"]);
    expect(busy.problems[0]!.runId).toBe("r-busy");
    expect(kinds(health(ctxOf({ watchers: two, get: () => ({ status: "cancelled" }) }), NOW))).toEqual([]);
  });

  describe("Foundry failures", () => {
    afterEach(() => rmSync(join(process.env.FACTORY_HOME!, "your-turn.json"), { force: true }));
    const putAsideNow = (ctx: ApiContext, r: RunSummary) => putAside(nextFor(ctx, [r])(r), runSince(r), NOW);

    it("leaves out a put-aside failure until it has something new", () => {
      const r = factoryFailure();
      const ctx = ctxOf({ runs: [r] });
      expect(health(ctx, NOW).problems).toHaveLength(1);
      putAsideNow(ctx, r);
      expect(health(ctx, NOW)).toMatchObject({ ok: true, problems: [] });
      const again = { ...r, finishedAt: ago(MIN) };
      expect(health(ctxOf({ runs: [again] }), NOW).problems.map((p) => p.runId)).toEqual([r.runId]);
    });

    it("lists the 5 others when the newest of 6 is put aside", () => {
      const runs = Array.from({ length: 6 }, (_, i) => factoryFailure({ startedAt: ago((i + 1) * MIN), finishedAt: ago(i * MIN + 30_000) }));
      const ctx = ctxOf({ runs });
      putAsideNow(ctx, runs[0]!);
      expect(health(ctx, NOW).problems.map((p) => p.runId)).toEqual(runs.slice(1).map((r) => r.runId));
    });

    it("shows the 5 newest of 7", () => {
      const runs = Array.from({ length: 7 }, (_, i) => factoryFailure({ startedAt: ago((i + 1) * MIN), finishedAt: ago(i * MIN + 30_000) }));
      const h = health(ctxOf({ runs }), NOW);
      expect(h.problems).toHaveLength(5);
      expect(h.problems.map((p) => p.runId)).toEqual(runs.slice(0, 5).map((r) => r.runId));
    });

    it("leaves out a failed read of the architect: its session shows it", () => {
      const read = factoryFailure({ source: "refinement 11111111-1111-4111-8111-111111111111" });
      expect(kinds(health(ctxOf({ runs: [read] }), NOW))).toEqual([]);
      expect(health(ctxOf({ runs: [read, factoryFailure()] }), NOW).problems).toHaveLength(1);
    });

    it("leaves out old, replaced, code and interrupted failures", () => {
      const oldRun = factoryFailure({ startedAt: ago(8 * DAY + MIN), finishedAt: ago(8 * DAY) });
      const first = factoryFailure({ vars: { github_repo: "acme/app", issue: "9" }, startedAt: ago(30 * MIN) });
      const newer = run({ status: "running", vars: { github_repo: "acme/app", issue: "9" }, startedAt: ago(20 * MIN) });
      const code = run({ status: "failed", reason: 'step "x" failed: exit code 1' });
      const interrupted = run({ status: "failed", reason: "interrupted — the server stopped" });
      expect(kinds(health(ctxOf({ runs: [oldRun, newer, first, code, interrupted] }), NOW))).toEqual([]);
    });
  });

  describe("repos", () => {
    it("gives the oldest last check, none for a repository with a watcher that never succeeded, and skips disabled ones", () => {
      const ws = [
        { cfg: wcfg("a"), status: wstatus("a", { lastOk: ago(5 * MIN), lastTick: ago(MIN) }) },
        { cfg: wcfg("b"), status: wstatus("b", { lastOk: ago(9 * MIN), lastTick: ago(MIN) }) },
        { cfg: wcfg("c", "acme/web"), status: wstatus("c", { lastTick: ago(MIN) }) },
        { cfg: wcfg("d", "acme/off", { enabled: false }), status: wstatus("d", { lastOk: ago(MIN) }) },
      ];
      expect(health(ctxOf({ watchers: ws }), NOW).repos).toEqual([{ repo: "acme/app", lastOk: ago(9 * MIN) }, { repo: "acme/web" }]);
    });
  });

  describe("only safe text", () => {
    it("has exactly the four keys and no paths, tokens or settings", () => {
      const local = factoryFailure({
        repo: "/work/app", vars: {}, task: "Fix /work/app/x.ts ghp_task456",
        reason: "internal error: ENOENT: open '/work/app/.env' ghp_abc123",
      } as never);
      const env = factoryFailure({ vars: {}, reason: 'bot.gh_token_env is "MY_TOKEN_ENV" but that env var is not set' });
      const runsDir = "/secret/runs/dir";
      const h = health(ctxOf({ runs: [local, env], runsDir }), NOW);
      expect(Object.keys(h).sort()).toEqual(["ok", "package", "problems", "repos", "summary"]);
      expect(h.problems[0]).toMatchObject({ repo: "", title: "", why: "The Foundry failed, not the code" });
      expect(h.problems[1]!.action).toContain("Set that environment variable");
      const json = JSON.stringify(h);
      for (const s of [runsDir, "/work/app", "ghp_", "MY_TOKEN_ENV", "ENOENT"]) expect(json).not.toContain(s);
    });

    it("makes a watched failure brief too", () => {
      const r = factoryFailure({ vars: { github_repo: "acme/app", issue: "5" } });
      const hold = toHold(nextStep("failed", { repo: "acme/app", issue: 5, runId: r.runId }, { reason: r.reason, cause: "factory", what: "internal error: boom", fix: "restart or update the Foundry", watched: true }));
      const h = health(ctxOf({ runs: [r], watchers: [{ cfg: wcfg("a"), status: wstatus("a", { holds: [hold] }) }] }), NOW);
      expect(h.problems).toHaveLength(1);
      expect(JSON.stringify(h)).not.toContain("boom");
    });

    it("keeps no issue title and no free text in a limit's reset time", () => {
      const hold = toHold(nextStep("closed_elsewhere", { repo: "acme/app", issue: 4, title: "Fix /work/app ghp_title789", runId: "r-busy" }));
      const w = { cfg: wcfg("a"), status: wstatus("a", { holds: [hold] }) };
      const bad = limited("codex", { reason: "usage limit reached — resets /work/app/.env ghp_reset123" });
      const ok = limited("claude", { reason: "usage limit reached — resets 3:50pm (Europe/Amsterdam)" });
      const h = health(ctxOf({ watchers: [w], active: ["r-busy"], runs: [bad, ok] }), NOW);
      expect(h.problems.find((p) => p.kind === "closed_elsewhere")!.title).toBe("");
      const [codex, claude] = h.problems.filter((p) => p.kind === "usage_limit");
      expect(claude!.until).toBe("3:50pm (Europe/Amsterdam)");
      expect(codex!.until).toMatch(/^(\d\d:\d\d|the next check)$/); // the calculated retry time
      const json = JSON.stringify(h);
      for (const s of ["ghp_", "/work/app"]) expect(json).not.toContain(s);
    });

    it("only links https or in-page", () => {
      const hold = toHold({ ...nextStep("closed_elsewhere", { repo: "acme/app", issue: 4, runId: "r-busy" }), where: { label: "x", url: "http://example.test/x" } });
      const w = { cfg: wcfg("a"), status: wstatus("a", { holds: [hold], lastError: "boom" }) };
      const h = health(ctxOf({ watchers: [w], active: ["r-busy"], restart: { why: "data_folder", since: ago(MIN) } }), NOW);
      expect(h.problems.find((p) => p.kind === "closed_elsewhere")!.where.url).toBe("#/runs");
      for (const p of h.problems) expect(p.where.url).toMatch(/^(https:\/\/|#\/)/);
    });
  });

  describe("the findings of the monitor", () => {
    const f = (id: string, over: Partial<Finding> = {}): Finding => ({
      detector: "restart-loop", fingerprint: `restart-loop|${id}`, severity: "major", summary: "other-owner/secret-repo", about: "foundry", evidence: {},
      firstSeen: ago(MIN), lastSeen: ago(MIN), count: 1, gone: false, ...over,
    });
    const story = (over: Record<string, unknown> = {}) => ({ repo: "acme/app", issue: 3, url: "https://github.com/acme/app/issues/3", at: ago(MIN), seen: 1, ...over });
    const config = { monitor: { report_to: "acme/app" } };

    it("counts the open and the stored findings, and nothing else changes", () => {
      const before = health(ctxOf({ config }), NOW);
      saveFindings([f("a"), f("b", { gone: true }), f("c", { report: story({ muted: true }) }), f("d", { report: story({ closedAt: ago(MIN) }) })]);
      saveGuard({ version: 1, mutes: [{ id: "0123456789abcdef", kind: "finding", detector: "restart-loop", fingerprint: "restart-loop|d", reason: "r", since: ago(MIN), by: "cli" }] });
      const h = health(ctxOf({ config }), NOW);
      expect(h.monitorFindings).toEqual({ open: 1, total: 4 });
      expect({ ok: h.ok, summary: h.summary }).toEqual({ ok: before.ok, summary: before.summary });
      expect(JSON.stringify(h)).not.toContain("secret-repo");
    });
    it("is open 0 when only gone or muted findings are stored", () => {
      saveFindings([f("a", { gone: true }), f("b", { report: story({ muted: true }) })]);
      expect(health(ctxOf({ config }), NOW).monitorFindings).toEqual({ open: 0, total: 2 });
    });
    it("says so when the findings file cannot be read", () => {
      writeFileSync(findingsFile(), "{ nope");
      expect(health(ctxOf({ config }), NOW).monitorFindings).toEqual({ open: 0, total: 0, unreadable: true });
      expect(existsSync(`${findingsFile()}.broken`)).toBe(false);
    });
    it("is absent when no finding is stored", () => {
      saveFindings([]);
      expect(health(ctxOf({ config }), NOW)).not.toHaveProperty("monitorFindings");
    });
  });
});

describe("health(): load governor", () => {
  const dir = () => join(process.env.FACTORY_HOME!, "governor");
  afterEach(() => rmSync(dir(), { recursive: true, force: true }));

  it("counts the changes of today, as information only", () => {
    const now = new Date(2026, 9, 1, 12, 0);
    mkdirSync(dir(), { recursive: true });
    const line = (d: Date) => `${d.toISOString()} runs at once 4 → 3 (load 3.0 per core)\n`;
    writeFileSync(join(dir(), "changes.log"), line(new Date(2026, 8, 30, 23, 30)) + line(new Date(2026, 9, 1, 8, 0)) + line(new Date(2026, 9, 1, 11, 0)));
    const h = health(ctxOf(), now);
    expect(h.governor).toEqual({ changesToday: 2 });
    expect([h.ok, h.summary]).toEqual([true, "All good"]);
  });

  it("has no governor field without changes", () => {
    expect(health(ctxOf(), NOW)).not.toHaveProperty("governor");
  });
});

describe("health(): a late schedule run", () => {
  const sched = (over: Record<string, unknown> = {}) => wcfg("rel", "acme/app", { source: "schedule", flow: "release-daily", at: "10:00", timezone: "UTC", task: "release", ...over });
  const status = wstatus("rel", { lastTick: ago(2 * MIN), lastOk: ago(2 * MIN), startedAt: ago(3 * DAY) });
  const choreJob = { runId: "q1", kind: "run", source: "watcher rel schedule", enqueuedAt: "2026-10-01T10:00:00Z", choreDay: "2026-10-01" };

  it("a run that waits for a working schedule run is no problem for 6 hours", () => {
    const ctx = ctxOf({ watchers: [{ cfg: sched(), status }] });
    (ctx.scheduler as unknown as { queue: () => unknown }).queue = () => ({ active: [{ runId: "a1", source: "watcher other schedule" }], pending: [choreJob], concurrency: 2 });
    expect(health(ctx, NOW)).toMatchObject({ ok: true, summary: "All good", problems: [] });
    // six hours later the watcher's last check is old too: only the late run matters here
    expect(kinds(health(ctx, new Date("2026-10-01T16:01:00Z")))).toContain("chore_late");
  });

  it("a queued run that is an hour late is a problem", () => {
    const ctx = ctxOf({ watchers: [{ cfg: sched(), status }] });
    (ctx.scheduler as unknown as { queue: () => unknown }).queue = () => ({ active: [], pending: [choreJob], concurrency: 2 });
    const h = health(ctx, NOW);
    expect(h.ok).toBe(false);
    expect(h.summary).toBe("1 problem");
    expect(h.problems[0]).toMatchObject({ kind: "chore_late", repo: "acme/app" });
  });

  it("an overdue run that was never queued stays visible while a restart waits, from tracked() alone", () => {
    const ctx = ctxOf({ watchers: [{ cfg: sched(), status }], restart: { why: "new_version", since: ago(MIN) } });
    (ctx.watchers as unknown as { statuses: () => unknown }).statuses = () => [sched()];
    const h = health(ctx, NOW);
    expect(kinds(h)).toEqual(["restart", "chore_late"]);
    expect(h.problems[1]!.why).toContain("the server waits to restart");
  });

  it("a watcher with an empty time zone leaves health() answering", () => {
    const h = health(ctxOf({ watchers: [{ cfg: sched({ timezone: "" }), status }] }), NOW);
    expect(h.summary).toMatch(/problem|All good/);
  });
});
