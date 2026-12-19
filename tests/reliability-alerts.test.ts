// Urgent alerts (#1035): the rules, the record of what was sent, and the channels. A temporary folder and a fake config; no server.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkIncidents } from "../src/monitor/incident-check.js";
import type { Incident } from "../src/monitor/incidents.js";
import { alertFor, alertsFile, budgetAlert, claimAlerts, farTargets, readAlerts } from "../src/reliability/alerts.js";
import { settleBudget } from "../src/reliability/budget-record.js";
import { alertsOfIncidents, sendAlerts } from "../src/server/alert-service.js";
import type { ApiContext } from "../src/server/server.js";

const NOW = new Date("2026-12-07T06:30:00.000Z");
const inc = (kind: Incident["kind"], over: Partial<Incident> = {}, evidence: Incident["evidence"] = {}): Incident => ({
  id: `${kind}0000000000`.slice(0, 12), kind, repo: "acme/app", subject: "s", key: `k-${kind}`, start: NOW.toISOString(), seenAt: NOW.toISOString(), summary: "x", evidence, ...over,
});
const target = (used: number, allowed: number) => ({ id: "branches_green" as const, label: "develop and main not red", used, allowed, over: Math.max(0, used - allowed), counts: "minutes" as const });

describe("which incidents are urgent", () => {
  it("a rollback, a server that did not answer and a red main are; each says what the Foundry does", () => {
    const rollback = alertFor(inc("self-update", {}, { trigger: "rollback", commit: "a".repeat(40) }))!;
    expect(rollback).toMatchObject({ kind: "rollback", key: `incident|${inc("self-update").id}` });
    expect(rollback.text).toContain("aaaaaaa");
    expect(rollback.text).toContain("went back to the version that worked before");
    const stalled = alertFor(inc("watchdog-restart"))!;
    expect(stalled.kind).toBe("no-answer");
    expect(stalled.text).toContain("watchdog restarted it");
    const red = alertFor(inc("red-branch", {}, { branch: "main" }))!;
    expect(red.kind).toBe("red-main");
    expect(red.text).toContain("branch main of acme/app");
    for (const a of [rollback, stalled, red]) expect(a.text).toContain("postmortem");
  });

  it("a red develop, a give-up after tries, a release failure and a failed-runs incident are not", () => {
    expect(alertFor(inc("red-branch", {}, { branch: "develop" }))).toBeUndefined();
    expect(alertFor(inc("self-update", {}, { trigger: "tries" }))).toBeUndefined();
    expect(alertFor(inc("release"))).toBeUndefined();
    expect(alertFor(inc("failed-runs"))).toBeUndefined();
    expect(alertFor(inc("budget"))).toBeUndefined();
  });

  it("puts nothing from a record into the text but plain characters", () => {
    const a = alertFor(inc("red-branch", { repo: "acme/app](http://evil)\n# x" }, { branch: "main" }))!;
    expect(a.text).not.toMatch(/[\]\n(]http/);
    expect(a.text).not.toContain("\n");
  });
});

describe("old news", () => {
  it("a rollback or restart from more than a day ago is not sent; a red main still is", () => {
    const start = new Date(NOW.getTime() - 48 * 3_600_000).toISOString();
    expect(alertsOfIncidents([inc("watchdog-restart", { start })], NOW)).toEqual([]);
    expect(alertsOfIncidents([inc("red-branch", { start }, { branch: "main" })], NOW)).toHaveLength(1);
  });
});

describe("a target far out of budget", () => {
  it("is one that used at least twice what is allowed (and at least 2 bad events)", () => {
    expect(farTargets([target(10, 5), target(9, 5), target(1, 0.1)]).map((t) => t.used)).toEqual([10]);
    expect(budgetAlert("acme/app", "2026-12-01T00:00:00.000Z", [target(9, 5)])).toBeUndefined();
    const a = budgetAlert("Acme/App", "2026-12-01T00:00:00.000Z", [target(10, 5)])!;
    expect(a.key).toBe("budget|acme/app|2026-12-01T00:00:00.000Z");
    expect(a.text).toContain("Bug stories and stories of a reliability epic go first now");
  });
});

describe("at most once for each incident", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "alerts-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("claims an alert once, also for another process or after a restart", () => {
    const file = alertsFile(dir);
    const a = alertFor(inc("watchdog-restart"))!;
    expect(claimAlerts(file, [a, a], NOW)).toHaveLength(1);
    expect(claimAlerts(file, [a], NOW)).toEqual([]);
    expect(Object.keys(readAlerts(file).sent)).toEqual([a.key]);
  });

  it("remembers only the newest 300", () => {
    const file = alertsFile(dir);
    const many = Array.from({ length: 305 }, (_, i) => ({ key: `k${i}`, kind: "rollback" as const, title: "t", text: "x" }));
    claimAlerts(file, many, NOW);
    expect(Object.keys(readAlerts(file).sent)).toHaveLength(300);
  });

  const alert = (key: string) => ({ key, kind: "dependency" as const, title: "t", text: "x" });
  const newer = (file: string, at: Date) => claimAlerts(file, Array.from({ length: 305 }, (_, i) => alert(`k${i}`)), at);
  const later = (ms: number) => new Date(NOW.getTime() + ms);

  it("never drops the key of a dependency for being old", () => {
    const file = alertsFile(dir);
    const docker = alert("dependency|docker|2026-12-01T00:00:00.000Z");
    claimAlerts(file, [docker], NOW);
    newer(file, later(60_000));
    expect(Object.keys(readAlerts(file).sent)).toHaveLength(301);
    expect(claimAlerts(file, [docker], later(120_000))).toEqual([]);
  });

  it("drops the key of a dependency only for a newer period of it, also after the clock was set back", () => {
    const file = alertsFile(dir);
    claimAlerts(file, [alert("dependency|docker|old"), alert("dependency|disk|one")], NOW);
    claimAlerts(file, [alert("dependency|docker|new")], later(-3_600_000));
    newer(file, NOW);
    const keys = Object.keys(readAlerts(file).sent).filter((k) => k.startsWith("dependency|"));
    expect(keys.sort((a, b) => a.localeCompare(b))).toEqual(["dependency|disk|one", "dependency|docker|new"]);
  });

  it("the monitor check tells of each new incident once", async () => {
    const budget = join(dir, "reliability-budget.json");
    settleBudget(budget, "acme/app", [target(10, 5)], NOW);
    const told: Incident[][] = [];
    const run = (now: Date) => checkIncidents({ now, briefs: [], load: () => undefined, findings: [], sources: { file: join(dir, "i.json"), budgetFile: budget, repairsFile: join(dir, "r.json"), fresh: (f) => told.push(f) }, log: () => {}, act: () => {} });
    await run(NOW);
    await run(new Date(NOW.getTime() + 3_600_000));
    expect(told).toHaveLength(1);
    expect(told[0]![0]!.kind).toBe("budget");
    // a check that throws in the callback goes on
    await expect(checkIncidents({ now: NOW, briefs: [], load: () => undefined, findings: [], sources: { file: join(dir, "j.json"), budgetFile: budget, repairsFile: join(dir, "r.json"), fresh: () => { throw new Error("x"); } }, log: () => {}, act: () => {} })).resolves.toBeDefined();
  });
});

describe("the channels", () => {
  let dir: string;
  const old = { home: process.env.FACTORY_HOME, no: process.env.FACTORY_NO_NOTIFY };
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "alerts-send-")); process.env.FACTORY_HOME = dir; delete process.env.FACTORY_NO_NOTIFY; });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (old.home === undefined) delete process.env.FACTORY_HOME; else process.env.FACTORY_HOME = old.home;
    if (old.no === undefined) delete process.env.FACTORY_NO_NOTIFY; else process.env.FACTORY_NO_NOTIFY = old.no;
    vi.unstubAllGlobals();
  });
  const ctxOf = (notify: object, notices: unknown[], logs: string[]) => ({
    config: () => ({ notify: { macos: false, successes: false, throttle_minutes: 5, ...notify }, server: {} }),
    notices: { record: (r: unknown[]) => notices.push(...r) },
    diagLog: (l: string) => logs.push(l),
  }) as unknown as ApiContext;

  it("goes to Slack, the notices for programs and the notify command, ignoring quiet hours, and only once", async () => {
    const posts: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init: { body: string }) => { posts.push(init.body); return { ok: true }; }));
    const outDir = mkdtempSync(join(tmpdir(), "alerts-out-"));
    const out = join(outDir, "command.txt");
    const notices: { kind: string; text: string }[] = [];
    const logs: string[] = [];
    const ctx = ctxOf({ slack_webhook: "https://hooks.slack.test/x", command: `echo "$FACTORY_EVENT" > '${out}'`, quiet_hours: { from: "00:00", to: "23:59" } }, notices, logs);
    const alerts = alertsOfIncidents([inc("watchdog-restart"), inc("release")], NOW);
    expect(alerts).toHaveLength(1);
    expect(await sendAlerts(ctx, alerts, NOW)).toBe(1);
    expect(await sendAlerts(ctx, alerts, NOW)).toBe(0);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain("server did not answer");
    expect(notices).toMatchObject([{ kind: "alert" }]);
    expect(readFileSync(out, "utf8").trim()).toBe("reliability.alert");
    rmSync(outDir, { recursive: true, force: true });
    expect(logs.join("\n")).toContain("urgent alert (no-answer)");
  });

  it("sends and records nothing while notifications are off", async () => {
    process.env.FACTORY_NO_NOTIFY = "1";
    const notices: unknown[] = [];
    expect(await sendAlerts(ctxOf({}, notices, []), alertsOfIncidents([inc("watchdog-restart")], NOW), NOW)).toBe(0);
    expect(notices).toEqual([]);
    delete process.env.FACTORY_NO_NOTIFY;
    expect(await sendAlerts(ctxOf({}, notices, []), alertsOfIncidents([inc("watchdog-restart")], NOW), NOW)).toBe(1);
  });
});
