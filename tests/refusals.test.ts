import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { setLevel } from "../src/governance/autonomy-store.js";
import { activeRefusals, policyRecord, refusalFor, refusalLifted, refusalOf } from "../src/governance/refusals.js";
import { nextStep } from "../src/next-step.js";
import type { RaisedNotice } from "../src/notices.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher, minutesNow } from "../src/queue/watcher.js";
import { userWords } from "../src/server/next.js";
import { TurnNotifier } from "../src/server/notifier.js";
import type { ApiContext } from "../src/server/server.js";
import { turnFor } from "../src/server/your-turn.js";
import { briefsOf } from "./helpers/briefs.js";
import { connectRepo, refusedRun } from "./helpers/refused-run.js";

// A refusal that would happen again (#922): one Your turn item, no new run until the change, then it starts by itself.

let tmp: string;
let runs: string;
let savedHome: string | undefined;
beforeEach(() => {
  savedHome = process.env.FACTORY_HOME;
  tmp = mkdtempSync(join(tmpdir(), "factory-refusal-"));
  runs = join(tmp, "runs");
  mkdirSync(runs);
  process.env.FACTORY_HOME = join(tmp, "home");
  mkdirSync(process.env.FACTORY_HOME);
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = savedHome;
  rmSync(tmp, { recursive: true, force: true });
});

const raise = (id: string) => setLevel("repos", id, "delivery-handoff", "system:admin");

describe("active refusals", () => {
  it("groups two refused releases into one, and names the change", () => {
    const id = connectRepo("guarded-write");
    const older = refusedRun(runs, "r1", { finishedAt: "2026-01-01T00:00:00.000Z" });
    const newer = refusedRun(runs, "r2", { finishedAt: "2026-01-02T00:00:00.000Z" });
    const list = activeRefusals([older, newer]);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ runIds: ["r2", "r1"], since: "2026-01-01T00:00:00.000Z" });
    expect(list[0]!.facts).toMatchObject({
      what: "a pull request", by: "the autonomy level guarded-write", change: "Raise the autonomy level of the repository acme/app to delivery-handoff",
      command: `scf autonomy promote repos ${id} delivery-handoff --reason "<why>"`, where: { label: "Autonomy page", url: `#/autonomy?focus=repos:${id}` },
    });
    expect(refusalFor(list, "Acme/App", "release-daily")).toBeDefined();
    expect(refusalFor(list, "acme/app", "other")).toBeUndefined();
    raise(id);
    expect(activeRefusals([older, newer])).toEqual([]);
    expect(refusalLifted(newer)).toBe(true);
  });

  it("ignores runs that cannot hold, and holds nothing when it cannot tell", () => {
    connectRepo("guarded-write");
    const out = [
      refusedRun(runs, "a", { archivedAt: "2026-01-01T00:00:00Z" }), refusedRun(runs, "b", { status: "succeeded" }),
      refusedRun(runs, "c", { source: "eval x" }), refusedRun(runs, "d", { refused: { kind: "other" } }), refusedRun(runs, "e", { vars: {} }),
    ];
    expect(activeRefusals(out)).toEqual([]);
    expect(refusalOf(out[3]!)).toBeUndefined();
    const r = refusedRun(runs, "r1");
    writeFileSync(join(process.env.FACTORY_HOME!, "autonomy.json"), "{ broken");
    expect(activeRefusals([r])).toEqual([]);
    expect(refusalLifted(r)).toBe(false);
  });

  it("holds a mandatory policy that cannot be used, until the config changes", () => {
    const config = ConfigSchema.parse({ policy: { mandatory: ["acme.rules"] } });
    const denied = { reason: "x", decision: { policy: { id: "acme.rules", version: "unknown" }, reasonCode: "policy.unavailable", boundary: "agent.write" } } as never;
    const record = policyRecord({ flow: "release-daily", vars: { github_repo: "acme/app" } }, denied, config);
    expect(record).toMatchObject({ kind: "policy", policy: "acme.rules" });
    const r = refusedRun(runs, "r1", { refused: record });
    expect(activeRefusals([r], { config: () => config })[0]!.facts).toMatchObject({ by: "the policy acme.rules, which cannot be used", where: { url: "#/runs/r1" } });
    expect(refusalLifted(r, { config: () => ConfigSchema.parse({}) })).toBe(true);
  });

  it("holds an enforced setup rule only for a watcher's run, and never a rule about one run's facts", () => {
    const config = ConfigSchema.parse({ policy: { enforce: ["workspace-admin-only"] } });
    const of = (rule: string) => policyRecord({ flow: "release-daily", vars: { github_repo: "acme/app" } }, { reason: "x", decision: { policy: { id: "foundry.baseline", version: "1" }, reasonCode: "workspace.admin-only", boundary: "run.start", rule } } as never, config);
    expect(of("budget-run-exceeded")).toBeUndefined();
    const record = of("workspace-admin-only");
    const check = { config: () => config };
    expect(activeRefusals([refusedRun(runs, "r1", { refused: record, source: "ui" })], check)).toEqual([]);
    expect(activeRefusals([refusedRun(runs, "r2", { refused: record, source: "watcher rel schedule" })], check)).toHaveLength(1);
  });

  it("gives a user no command", () => {
    const facts = { hash: "h", what: "a push", by: "the autonomy level observe", change: "Raise it", command: "scf autonomy promote", where: { label: "Autonomy page", url: "#/autonomy" } };
    const n = nextStep("decision", { repo: "acme/app", issue: 4 }, { refusal: facts });
    expect(n).toMatchObject({ status: "waits for your decision", who: "You", where: { url: "#/your-turn" }, change: "Raise it: scf autonomy promote" });
    expect(JSON.stringify(userWords(n))).not.toContain("scf autonomy");
  });
});

describe("the daily release after a refusal", () => {
  const cfg = WatcherSchema.parse({ id: "rel", github_repo: "acme/app", source: "schedule", flow: "release-daily", at: "00:00", timezone: "UTC", task: "release" });
  const make = () => {
    const scheduler = new Scheduler({ runsDir: runs, config: () => ConfigSchema.parse({ concurrency: 1 }) });
    scheduler.drain(); // what the watcher queues stays in the queue
    const watcher = new Watcher(cfg, { scheduler, runsDir: runs, repo: tmp, log: () => undefined });
    const tick = () => (watcher as unknown as { tickChore(): Promise<void> }).tickChore();
    return { scheduler, watcher, tick };
  };
  const release = (runId: string, day: string) => refusedRun(runs, runId, { vars: { github_repo: "acme/app", chore_watcher: "rel", chore_day: day }, source: "watcher rel schedule" });
  const yesterday = minutesNow("UTC", new Date(Date.now() - 86_400_000)).day;
  const today = minutesNow("UTC").day;

  it("is not started while the level is unchanged, and starts by itself after the raise", async () => {
    const id = connectRepo("guarded-write");
    release("20260101-000000-aaaa", yesterday);
    release("20260102-000000-bbbb", yesterday);
    const { scheduler, watcher, tick } = make();
    await tick();
    expect(scheduler.queue().pending).toHaveLength(0);
    expect(watcher.status.holds?.map((h) => h.next.kind)).toEqual(["decision"]);
    raise(id);
    await tick();
    expect(scheduler.queue().pending).toHaveLength(1);
    expect(watcher.status.holds).toBeUndefined();
  });

  it("does not count today's refused run as today's release", async () => {
    const id = connectRepo("guarded-write");
    release("20260101-000000-aaaa", today);
    const { scheduler, tick } = make();
    raise(id);
    await tick();
    expect(scheduler.queue().pending).toHaveLength(1);
  });
});

describe("Your turn", () => {
  const NOW = new Date();
  const ctxOf = (list: ReturnType<typeof refusedRun>[]) => {
    const config = ConfigSchema.parse({ notify: { macos: false } });
    return {
      config: () => config,
      scheduler: {
        list: () => list, slimRuns: () => list, refusedRuns: () => list.filter((r) => r.refused),
        get: (id: string) => list.find((r) => r.runId === id), slimOf: (id: string) => list.find((r) => r.runId === id),
        briefs: () => briefsOf(list), queue: () => ({ pending: [], active: [] }), ownerOf: () => undefined,
      },
      watchers: { tracked: () => [], statuses: () => [] },
    } as unknown as ApiContext;
  };

  it("shows two refused releases as one item and tells it once", async () => {
    const id = connectRepo("guarded-write");
    const list = [refusedRun(runs, "r1")];
    const recorded: RaisedNotice[] = [];
    const notifier = new TurnNotifier(ctxOf(list), { baseUrl: "http://x", timeZone: "UTC", record: (n) => (recorded.push(...n), true) });
    await notifier.check(NOW);
    list.push(refusedRun(runs, "r2", { finishedAt: new Date().toISOString() }));
    await notifier.check(new Date(NOW.getTime() + 3_600_000));
    const turn = turnFor(ctxOf(list), NOW);
    expect(turn.data.groups.flatMap((g) => g.items)).toMatchObject([{ dismissable: false, next: { kind: "decision" } }]);
    expect(turn.data.groups[0]!.items[0]!.next.change).toContain("scf autonomy promote");
    expect(recorded.filter((n) => n.kind === "turn")).toHaveLength(1);
    raise(id);
    expect(turnFor(ctxOf(list), NOW).data.groups.flatMap((g) => g.items).map((i) => i.next.kind)).not.toContain("decision");
  });
});
