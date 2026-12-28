// Urgent alerts (#1035): the rules, the record of what was sent, and the channels. A temporary folder and a fake config; no server.
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notifyAlertCommand } from "../src/notify.js";
import { checkIncidents } from "../src/monitor/incident-check.js";
import type { Incident } from "../src/monitor/incidents.js";
import { alertFor, alertsFile, budgetAlert, farTargets, markDelivered, pendingFile, queueAlerts, readAlerts, releaseDelivery, settleAlerts, startDelivery } from "../src/reliability/alerts.js";
import { settleBudget } from "../src/reliability/budget-record.js";
import { alertsOfIncidents, resumeAlerts, sendAlerts } from "../src/server/alert-service.js";
import type { ApiContext } from "../src/server/server.js";
import { claimAlerts } from "./helpers/alerts.js";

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

describe("plugin alerts (#1774)", () => {
  let dir: string;
  const old = { home: process.env.FACTORY_HOME, no: process.env.FACTORY_NO_NOTIFY };
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "alerts-plugin-")); process.env.FACTORY_HOME = dir; delete process.env.FACTORY_NO_NOTIFY; });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (old.home === undefined) delete process.env.FACTORY_HOME; else process.env.FACTORY_HOME = old.home;
    if (old.no === undefined) delete process.env.FACTORY_NO_NOTIFY; else process.env.FACTORY_NO_NOTIFY = old.no;
  });
  const mk = (key: string, kind: "plugin" | "budget" = "plugin") => ({ key, kind, title: "t", text: "x" });
  const at = (n: number) => new Date(NOW.getTime() + n * 1000);

  it("never resends a plugin key that keeps firing, across more than 1000 later plugin keys and a reload", () => {
    const file = alertsFile(dir);
    claimAlerts(file, [mk("plugin|fake|a1")], NOW);
    // the alert still fires on every sweep, so each sweep sees it again
    for (let i = 0; i < 11; i++) claimAlerts(file, [mk("plugin|fake|a1"), ...Array.from({ length: 100 }, (_, j) => mk(`plugin|fake|k${i}-${j}`))], at(i + 1));
    expect(claimAlerts(file, [mk("plugin|fake|a1")], at(2000))).toEqual([]);
    expect(Object.keys(readAlerts(file).plugin)).toContain("plugin|fake|a1");
  });

  it("kills a notify command that hangs, and the processes it started (a real shell command)", async () => {
    // not in the data folder: that one only holds what the catalogue knows
    const pidDir = mkdtempSync(join(tmpdir(), "alerts-pid-"));
    const pidFile = join(pidDir, "child.pid");
    const started = performance.now();
    // the shell starts a background sleep, writes its pid and waits for it
    await notifyAlertCommand(`sleep 30 & echo $! > '${pidFile}'; wait`, "x", 1500);
    // generous: the command would run for 30 s if it were not killed
    expect(performance.now() - started).toBeLessThan(15_000);
    const pid = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
    expect(Number.isSafeInteger(pid)).toBe(true);
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    // the kill is already sent; wait for the event (the process is gone), up to a generous limit
    for (let i = 0; i < 100 && alive(); i++) await new Promise((r) => setTimeout(r, 50));
    rmSync(pidDir, { recursive: true, force: true });
    expect(alive()).toBe(false);
  });

  it("kills a background job that a notify command left behind when the shell exited, at the time limit (a real shell command)", async () => {
    const pidDir = mkdtempSync(join(tmpdir(), "alerts-pid-"));
    const pidFile = join(pidDir, "child.pid");
    // the shell starts a background sleep and exits at once
    await notifyAlertCommand(`sleep 30 > /dev/null 2>&1 & echo $! > '${pidFile}'`, "x", 1000);
    const pid = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
    expect(Number.isSafeInteger(pid)).toBe(true);
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    // the kill timer fires at the limit; wait for the event (the process is gone), up to a generous limit
    for (let i = 0; i < 200 && alive(); i++) await new Promise((r) => setTimeout(r, 50));
    rmSync(pidDir, { recursive: true, force: true });
    expect(alive()).toBe(false);
  });

  it("kills a running notify command when its delivery is cancelled, and starts none after (real shell commands)", async () => {
    const pidDir = mkdtempSync(join(tmpdir(), "alerts-pid-"));
    const pidFile = join(pidDir, "child.pid");
    const marker = join(pidDir, "ran");
    const cancel = new AbortController();
    const running = notifyAlertCommand(`sleep 30 & echo $! > '${pidFile}'; wait`, "x", 60_000, cancel.signal);
    // wait for the event: the command wrote its pid
    for (let i = 0; i < 200; i++) {
      try {
        readFileSync(pidFile, "utf8");
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    const started = performance.now();
    cancel.abort();
    await running;
    expect(performance.now() - started).toBeLessThan(15_000);
    const pid = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 100 && alive(); i++) await new Promise((r) => setTimeout(r, 50));
    expect(alive()).toBe(false);
    // an already cancelled delivery starts nothing
    await notifyAlertCommand(`echo x > '${marker}'`, "x", 60_000, cancel.signal);
    expect(() => readFileSync(marker, "utf8")).toThrow();
    rmSync(pidDir, { recursive: true, force: true });
  });

  it("releases the keys of alerts a cancel cut short, so the next start sends them again (a real command, killed)", async () => {
    const pidDir = mkdtempSync(join(tmpdir(), "alerts-pid-"));
    const pidFile = join(pidDir, "child.pid");
    const notices: unknown[] = [];
    const command = `echo $$ > '${pidFile}'; sleep 30`;
    const ctx = { config: () => ({ notify: { macos: false, successes: false, throttle_minutes: 5, command }, server: {} }), notices: { record: (r: unknown[]) => notices.push(...r) }, diagLog: () => {} } as unknown as ApiContext;
    const alerts = [mk("plugin|fake|a1"), mk("plugin|fake|a2")];
    const cancel = new AbortController();
    const sending = sendAlerts(ctx, alerts, NOW, cancel.signal);
    // wait for the event: the first command runs
    for (let i = 0; i < 200; i++) {
      try {
        readFileSync(pidFile, "utf8");
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    cancel.abort();
    // nothing was fully sent: the second alert never started, the first was killed
    expect(await sendAlerts(ctx, [], NOW)).toBe(0);
    expect(await sending).toBe(0);
    rmSync(pidDir, { recursive: true, force: true });
    // the second alert was never claimed (no write needed to give it back), the first one was released
    expect(Object.keys(readAlerts(alertsFile(dir)).sent)).toEqual([]);
    // both keys are free again
    expect(claimAlerts(alertsFile(dir), alerts, at(5)).map((a) => a.key)).toEqual(["plugin|fake|a1", "plugin|fake|a2"]);
    // the notice of the first alert was recorded once; the second never started
    expect(notices).toHaveLength(1);
  });

  it("a cancel does not wait for a slow channel: the key is released at once", async () => {
    // a Slack call that never answers
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    try {
      const ctx = { config: () => ({ notify: { macos: false, successes: false, throttle_minutes: 5, slack_webhook: "https://example.invalid/hook" }, server: {} }), notices: { record: () => {} }, diagLog: () => {} } as unknown as ApiContext;
      const cancel = new AbortController();
      const sending = sendAlerts(ctx, [mk("plugin|fake|a1")], NOW, cancel.signal);
      // wait for the event: the Slack call was started
      while (vi.mocked(fetch).mock.calls.length === 0) await new Promise((r) => setTimeout(r, 5));
      cancel.abort();
      expect(await sending).toBe(0);
      expect(claimAlerts(alertsFile(dir), [mk("plugin|fake|a1")], at(5))).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a record that cannot be written leaves the alert pending, never sent", () => {
    const file = alertsFile(dir);
    queueAlerts(file, [mk("plugin|fake|a1")], NOW);
    startDelivery(file, "plugin|fake|a1", NOW);
    // a folder where the temporary file goes: no save works
    mkdirSync(`${file}.${process.pid}.tmp`);
    expect(settleAlerts(file, ["plugin|fake|a1"])).toBe(false);
    expect(releaseDelivery(file, "plugin|fake|a1")).toBe(false);
    expect(markDelivered(file, "plugin|fake|a1", "slack")).toBe(false);
    expect(startDelivery(file, "plugin|fake|a1", at(3600))).toBe("error");
    expect(queueAlerts(file, [mk("plugin|fake|a2")], NOW)).toBeUndefined();
    expect(readAlerts(file)).toMatchObject({ sent: {}, pending: { "plugin|fake|a1": { attempts: 1, done: [] } } });
  });

  it("does not replace unfinished deliveries when the pending file cannot be read for a moment", () => {
    const file = alertsFile(dir);
    queueAlerts(file, [mk("plugin|fake|a1")], NOW);
    const pending = pendingFile(file);
    const kept = `${pending}.kept`;
    renameSync(pending, kept);
    // a folder where the file is: reading it fails with something other than "not there"
    mkdirSync(pending);
    expect(queueAlerts(file, [mk("plugin|fake|a2")], NOW)).toBeUndefined();
    expect(startDelivery(file, "plugin|fake|a1")).toBe("error");
    rmSync(pending, { recursive: true });
    renameSync(kept, pending);
    // nothing was lost: the first alert is still pending, and the second can be queued now
    expect(Object.keys(readAlerts(file).pending)).toEqual(["plugin|fake|a1"]);
    expect(queueAlerts(file, [mk("plugin|fake|a2")], NOW)).toEqual(["plugin|fake|a2"]);
    expect(Object.keys(readAlerts(file).pending).sort((x, y) => x.localeCompare(y))).toEqual(["plugin|fake|a1", "plugin|fake|a2"]);
  });

  it.each([
    ["sent", "{ not json"],
    ["sent", '{"version":2,"sent":{}}'],
    ["sent", '{"version":1,"sent":{"k":"no time"}}'],
    ["pending", "{ not json"],
    ["pending", ""],
    ["pending", '{"version":1,"pending":{"k":{}}}'],
  ])("changes neither file when the %s file is corrupt: %s", (which, bad) => {
    const file = alertsFile(dir);
    queueAlerts(file, [mk("plugin|fake|a1")], NOW);
    claimAlerts(file, [mk("plugin|fake|a0")], NOW);
    const target = which === "sent" ? file : pendingFile(file);
    writeFileSync(target, bad);
    const both = () => [file, pendingFile(file)].map((f) => readFileSync(f, "utf8"));
    const before = both();
    expect(queueAlerts(file, [mk("plugin|fake|a2")], NOW)).toBeUndefined();
    expect(startDelivery(file, "plugin|fake|a1")).toBe("error");
    expect(settleAlerts(file, ["plugin|fake|a1"])).toBe(false);
    expect(both()).toEqual(before);
  });

  it("does not replace the sent record when it cannot be read (as with a failing disk)", () => {
    const file = alertsFile(dir);
    mkdirSync(file);
    expect(queueAlerts(file, [mk("plugin|fake|a1")], NOW)).toBeUndefined();
    expect(() => readFileSync(pendingFile(file))).toThrow();
    // the data catalogue knows this path as a file only
    rmSync(file, { recursive: true });
  });

  it("changes nothing while another live server holds the lock, and takes over the lock of a dead one", () => {
    const file = alertsFile(dir);
    const lock = `${file}.lock`;
    mkdirSync(lock);
    // a live process that is not this one
    writeFileSync(join(lock, "pid"), String(process.ppid));
    expect(queueAlerts(file, [mk("plugin|fake|a1")], NOW)).toBeUndefined();
    // no process has this pid
    writeFileSync(join(lock, "pid"), "999999999");
    expect(queueAlerts(file, [mk("plugin|fake|a1")], NOW)).toEqual(["plugin|fake|a1"]);
    // left by an earlier process with the pid of this one
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), String(process.pid));
    expect(startDelivery(file, "plugin|fake|a1", NOW)).toMatchObject({ attempts: 1 });
  });

  it("reads a record that stopped between its two files as sent", () => {
    const file = alertsFile(dir);
    queueAlerts(file, [mk("plugin|fake|a1")], NOW);
    writeFileSync(file, JSON.stringify({ version: 1, sent: { "plugin|fake|a1": NOW.toISOString() } }));
    expect(queueAlerts(file, [mk("plugin|fake|a1")], NOW)).toEqual([]);
    expect(startDelivery(file, "plugin|fake|a1")).toBeUndefined();
  });

  it("keeps the newest 300 built-in keys, whatever the plugin keys do", () => {
    const file = alertsFile(dir);
    // 350 built-in keys in 7 batches, each batch newer than the one before, with plugin keys in between
    for (let i = 0; i < 7; i++) claimAlerts(file, [mk(`plugin|fake|p${i}`), ...Array.from({ length: 50 }, (_, j) => mk(`budget|r${i}-${j}|s`, "budget"))], at(i + 1));
    const kept = Object.keys(readAlerts(file).sent).filter((k) => k.startsWith("budget|"));
    expect(kept).toHaveLength(300);
    expect(kept.filter((k) => k.startsWith("budget|r0-"))).toEqual([]);
  });

  it("keeps the newest 1000 plugin keys apart from the built-in ones", () => {
    const file = alertsFile(dir);
    claimAlerts(file, [mk("budget|keep|s", "budget")], NOW);
    claimAlerts(file, Array.from({ length: 1005 }, (_, i) => mk(`plugin|fake|k${i}`)), at(1));
    const rec = readAlerts(file);
    expect(Object.keys(rec.plugin)).toHaveLength(1000);
    expect(Object.keys(rec.sent).filter((k) => k.startsWith("plugin|"))).toEqual([]);
    expect(Object.keys(rec.sent)).toContain("budget|keep|s");
  });

  it("logs the kind and key of an urgent plugin alert, not its text", async () => {
    const logs: string[] = [];
    const notices: { text: string }[] = [];
    const ctx = { config: () => ({ notify: { macos: false, successes: false, throttle_minutes: 5 }, server: {} }), notices: { record: (r: { text: string }[]) => notices.push(...r) }, diagLog: (l: string) => logs.push(l) } as unknown as ApiContext;
    const text = "token=fake-secret-value-for-test";
    expect(await sendAlerts(ctx, [{ key: "plugin|fake|a1", kind: "plugin", title: "fake · t", text }], NOW)).toBe(1);
    // the key of a plugin alert is the plugin's own text: the log has the plugin's name and a fingerprint of the key
    expect(logs.join("\n")).toMatch(/urgent alert \(plugin\): plugin\|fake\|#[0-9a-f]{12}/);
    expect(logs.join("\n")).not.toContain("plugin|fake|a1");
    expect(logs.join("\n")).not.toContain("fake-secret-value-for-test");
    expect(notices).toHaveLength(1);
  });
});

describe("unfinished deliveries", () => {
  let dir: string;
  let outDir: string;
  let posts: number;
  let slackOk: boolean;
  let onPost: () => void;
  const old = { home: process.env.FACTORY_HOME, no: process.env.FACTORY_NO_NOTIFY };
  const a = { key: "incident|abc", kind: "rollback" as const, title: "t", text: "x" };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "alerts-pending-"));
    outDir = mkdtempSync(join(tmpdir(), "alerts-pending-out-"));
    process.env.FACTORY_HOME = dir;
    delete process.env.FACTORY_NO_NOTIFY;
    posts = 0;
    slackOk = true;
    onPost = () => {};
    vi.stubGlobal("fetch", vi.fn(async () => {
      posts++;
      // Slack answers a moment later, after the quick channels
      await new Promise((r) => setImmediate(r));
      onPost();
      return { ok: slackOk };
    }));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
    if (old.home === undefined) delete process.env.FACTORY_HOME; else process.env.FACTORY_HOME = old.home;
    if (old.no === undefined) delete process.env.FACTORY_NO_NOTIFY; else process.env.FACTORY_NO_NOTIFY = old.no;
    vi.unstubAllGlobals();
  });
  const notices: unknown[] = [];
  const ctx = (command?: string) => ({
    config: () => ({ notify: { macos: false, successes: false, throttle_minutes: 5, slack_webhook: "https://example.invalid/hook", ...(command ? { command } : {}) }, server: {} }),
    notices: { record: (r: unknown[]) => notices.push(...r) },
    diagLog: () => {},
  }) as unknown as ApiContext;
  beforeEach(() => { notices.length = 0; });
  const record = () => readAlerts(alertsFile(dir));

  it("records a success it could not save later, without sending that channel again", async () => {
    const tmp = `${alertsFile(dir)}.${process.pid}.tmp`;
    // the disk fills while the alert is on its way
    onPost = () => mkdirSync(tmp);
    await sendAlerts(ctx(), [a], NOW);
    expect(record().sent).toEqual({});
    expect(record().pending[a.key]).toMatchObject({ attempts: 1, done: ["notices"] });
    rmSync(tmp, { recursive: true });
    onPost = () => {};
    expect(await resumeAlerts(ctx())).toBe(1);
    expect(posts).toBe(1);
    expect(notices).toHaveLength(1);
    expect(Object.keys(record().sent)).toEqual([a.key]);
    expect(record().pending).toEqual({});
    expect(await resumeAlerts(ctx())).toBe(0);
  });

  it("tries only the failed channel again", async () => {
    const ran = join(outDir, "ran");
    const command = `echo x >> '${ran}'`;
    slackOk = false;
    await sendAlerts(ctx(command), [a], NOW);
    expect(record().pending[a.key]?.done.sort((x, y) => x.localeCompare(y))).toEqual(["command", "notices"]);
    slackOk = true;
    await resumeAlerts(ctx(command));
    expect(posts).toBe(2);
    expect(readFileSync(ran, "utf8")).toBe("x\n");
    expect(notices).toHaveLength(1);
    expect(Object.keys(record().sent)).toEqual([a.key]);
  });

  it("keeps the alert as failed after 3 attempts, a failing command included", async () => {
    slackOk = false;
    const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
    await sendAlerts(ctx("exit 1"), [a], NOW);
    // the backoff: 1 minute after the first attempt, 5 minutes after the second; later calls find nothing to send
    for (const m of [0.5, 2, 3, 8, 20, 40]) await resumeAlerts(ctx("exit 1"), undefined, minutes(m));
    expect(posts).toBe(3);
    expect(Object.keys(record().sent)).toEqual([a.key]);
    expect(record().pending).toEqual({});
    expect(record().failed[a.key]).toMatchObject({ attempts: 3, done: ["notices"] });
  });

  it("does not send an alert twice at the same time", async () => {
    await Promise.all([sendAlerts(ctx(), [a], NOW), sendAlerts(ctx(), [a], NOW)]);
    expect(posts).toBe(1);
  });

  it("keeps an unfinished delivery when an older build saves the sent file (it never touches the pending file)", async () => {
    slackOk = false;
    await sendAlerts(ctx(), [a], NOW);
    expect(record().pending[a.key]).toMatchObject({ attempts: 1, done: ["notices"] });
    // an older build reads `sent` and writes it back in its own form, with a new claim
    const old = JSON.parse(readFileSync(alertsFile(dir), "utf8")) as { version: number; sent: Record<string, string> };
    writeFileSync(alertsFile(dir), JSON.stringify({ version: 1, sent: { ...old.sent, "incident|older": NOW.toISOString() } }));
    expect(record().pending[a.key]).toMatchObject({ attempts: 1, done: ["notices"] });
    slackOk = true;
    expect(await resumeAlerts(ctx())).toBe(1);
    expect(Object.keys(record().sent).sort((x, y) => x.localeCompare(y))).toEqual([a.key, "incident|older"]);
    expect(record().pending).toEqual({});
  });

  it("reads a record of an older build, and keeps its form while nothing is pending", async () => {
    writeFileSync(alertsFile(dir), JSON.stringify({ version: 1, sent: { [a.key]: NOW.toISOString() } }));
    expect(await sendAlerts(ctx(), [a], NOW)).toBe(0);
    await sendAlerts(ctx(), [{ ...a, key: "incident|def" }], NOW);
    expect(posts).toBe(1);
    expect(Object.keys(JSON.parse(readFileSync(alertsFile(dir), "utf8")) as object)).toEqual(["version", "sent"]);
  });
});
