// Urgent alerts (#1913): plugin keys in their own file, retention by observation order, backoff, failed alerts, the bounded
// storage log, the retry sweep and `scf alerts`. Unit tests on a temporary data folder; no server.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  alertsFile, failAlert, failedAlerts, failedFile, pendingFile, pluginFile, queueAlerts, readAlerts, releaseDelivery, retryFailed, startDelivery, type Alert,
} from "../src/reliability/alerts.js";
import { alertsCommand } from "../src/reliability/alerts-cli.js";
import { resumeAlerts, sendAlerts, startAlertRetrySweep } from "../src/server/alert-service.js";
import type { ApiContext } from "../src/server/server.js";
import { claimAlerts } from "./helpers/alerts.js";

const NOW = new Date("2026-12-07T06:30:00.000Z");
const sec = (n: number): Date => new Date(NOW.getTime() + n * 1000);
const min = (n: number): Date => sec(n * 60);
const mk = (key: string, kind: Alert["kind"] = "plugin"): Alert => ({ key, kind, title: "t", text: "x" });
const incident: Alert = { key: "incident|abc", kind: "rollback", title: "Foundry · update rolled back", text: "token=fake-secret-value-for-test" };

let dir: string;
let file: string;
let posts: number;
let slackOk: boolean;
const old = { home: process.env.FACTORY_HOME, no: process.env.FACTORY_NO_NOTIFY };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "alerts-record-"));
  file = alertsFile(dir);
  process.env.FACTORY_HOME = dir;
  delete process.env.FACTORY_NO_NOTIFY;
  posts = 0;
  slackOk = true;
  vi.stubGlobal("fetch", vi.fn(async () => {
    posts++;
    return { ok: slackOk };
  }));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (old.home === undefined) delete process.env.FACTORY_HOME; else process.env.FACTORY_HOME = old.home;
  if (old.no === undefined) delete process.env.FACTORY_NO_NOTIFY; else process.env.FACTORY_NO_NOTIFY = old.no;
  vi.unstubAllGlobals();
});

/** A server context with the notice log, and optionally Slack and a notify command. `saved` is what the notice log answers. */
function makeCtx(o: { slack?: boolean; command?: string; saved?: () => boolean }) {
  const logs: string[] = [];
  const notices: unknown[] = [];
  const ctx = {
    config: () => ({ notify: { macos: false, successes: false, throttle_minutes: 5, ...(o.slack ? { slack_webhook: "https://example.invalid/hook" } : {}), ...(o.command ? { command: o.command } : {}) }, server: {} }),
    notices: { record: (r: unknown[]) => { notices.push(...r); return o.saved ? o.saved() : true; } },
    diagLog: (l: string) => logs.push(l),
  } as unknown as ApiContext;
  return { ctx, logs, notices };
}

/** What a build before plugin alerts (#1774) does with the main file: it keeps the newest 300 keys that are not dependency keys. */
function olderWriter(claim: string, at: Date): void {
  const j = JSON.parse(readFileSync(file, "utf8")) as { sent: Record<string, string> };
  const entries = Object.entries({ ...j.sent, [claim]: at.toISOString() });
  const others = entries.filter(([k]) => !k.startsWith("dependency|")).sort((a, b) => Date.parse(b[1]) - Date.parse(a[1])).slice(0, 300);
  writeFileSync(file, JSON.stringify({ version: 1, sent: Object.fromEntries([...entries.filter(([k]) => k.startsWith("dependency|")), ...others]) }));
}

describe("plugin keys in their own file", () => {
  it("moves plugin keys that a current build wrote into the main file, and loses none", () => {
    writeFileSync(file, JSON.stringify({ version: 1, sent: { "incident|x": NOW.toISOString(), "plugin|f|a": sec(5).toISOString() } }));
    expect(queueAlerts(file, [mk("plugin|f|b")], NOW)).toEqual(["plugin|f|b"]);
    // the main file keeps a copy of the plugin keys, with placeholder times in the first second after 1970
    const main = (JSON.parse(readFileSync(file, "utf8")) as { sent: Record<string, string> }).sent;
    expect(Object.keys(main).filter((k) => !k.startsWith("plugin|"))).toEqual(["incident|x"]);
    expect(Object.keys(main).filter((k) => k.startsWith("plugin|")).every((k) => Date.parse(main[k]!) < 1000)).toBe(true);
    expect(Object.keys((JSON.parse(readFileSync(pluginFile(file), "utf8")) as { sent: object }).sent)).toEqual(["plugin|f|a"]);
    expect(queueAlerts(file, [mk("plugin|f|a")], sec(9))).toEqual([]);
  });

  it("an older writer cannot drop a plugin key, and plugin keys cannot push out built-in keys", () => {
    const plugins = Array.from({ length: 1000 }, (_, i) => mk(`plugin|f|k${i}`));
    claimAlerts(file, plugins, NOW);
    // 300 built-in keys, seen one second apart (written as a build of today does)
    const built = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`budget|r${i}|s`, sec(i + 1).toISOString()]));
    writeFileSync(file, JSON.stringify({ version: 1, sent: built }));
    olderWriter("budget|new|s", sec(1000));
    const main = (JSON.parse(readFileSync(file, "utf8")) as { sent: Record<string, string> }).sent;
    expect(Object.keys(main)).toHaveLength(300);
    expect(main["budget|r0|s"]).toBeUndefined();
    expect(main["budget|new|s"]).toBeDefined();
    expect(Object.keys(main).filter((k) => k.startsWith("plugin|"))).toEqual([]);
    // the current build still knows every plugin key
    expect(queueAlerts(file, plugins, sec(2000))).toEqual([]);
  });

  it("a build from before plugin alerts keeps the built-in keys next to the copy of the plugin keys", () => {
    const plugins = Array.from({ length: 1000 }, (_, i) => mk(`plugin|f|k${i}`));
    claimAlerts(file, plugins, NOW);
    for (let i = 0; i < 300; i++) claimAlerts(file, [mk(`budget|r${i}|s`, "budget")], sec(i + 1));
    olderWriter("budget|new|s", sec(1000));
    const main = Object.keys((JSON.parse(readFileSync(file, "utf8")) as { sent: object }).sent);
    expect(main).toContain("budget|new|s");
    for (let i = 1; i < 300; i++) expect(main).toContain(`budget|r${i}|s`);
    expect(main.some((k) => k.startsWith("plugin|"))).toBe(false);
    expect(queueAlerts(file, plugins, sec(2000))).toEqual([]);
  });

  it("an older writer cannot drop a failed alert or a pending one", () => {
    queueAlerts(file, [incident, mk("incident|other", "rollback")], NOW);
    startDelivery(file, incident.key, NOW);
    expect(failAlert(file, incident.key, sec(1))).toBe(true);
    olderWriter("incident|older", sec(2));
    expect(failedAlerts(file).map((f) => f.alert.key)).toEqual([incident.key]);
    expect(Object.keys(readAlerts(file).pending)).toEqual(["incident|other"]);
    expect(queueAlerts(file, [incident], sec(3))).toEqual([]);
  });

  it("keeps a plugin key that fires again after the clock was set back", () => {
    const first = Array.from({ length: 1000 }, (_, i) => mk(`plugin|f|k${i}`));
    claimAlerts(file, first, min(60 * 24));
    // the clock is set back: k0 is seen again at an earlier time than every other key
    expect(queueAlerts(file, [first[0]!], NOW)).toEqual([]);
    // one more key: the store is over its bound, and the key that was seen longest ago goes (k1), not the one seen again
    expect(claimAlerts(file, [mk("plugin|f|new")], sec(1)).map((a) => a.key)).toEqual(["plugin|f|new"]);
    expect(queueAlerts(file, [first[0]!], sec(1))).toEqual([]);
    expect(queueAlerts(file, [first[1]!], sec(1))).toEqual(["plugin|f|k1"]);
  });

  it("forgets a plugin key after 1000 keys that were seen later", () => {
    claimAlerts(file, [mk("plugin|f|a")], NOW);
    claimAlerts(file, Array.from({ length: 1000 }, (_, i) => mk(`plugin|f|n${i}`)), sec(1));
    expect(queueAlerts(file, [mk("plugin|f|a")], sec(2))).toEqual(["plugin|f|a"]);
  });

  it.each([
    ["plugin", "{ not json"],
    ["plugin", '{"version":1,"next":0,"sent":{"plugin|f|a":-1}}'],
    ["plugin", '{"version":1,"next":1.5,"sent":{}}'],
    ["failed", "{ not json"],
    ["failed", '{"version":1,"failed":{"k":{}}}'],
  ])("does not overwrite a damaged %s file: %s", (which, bad) => {
    claimAlerts(file, [mk("plugin|f|a")], NOW);
    queueAlerts(file, [incident], NOW);
    startDelivery(file, incident.key, NOW);
    failAlert(file, incident.key, NOW);
    const target = which === "plugin" ? pluginFile(file) : failedFile(file);
    writeFileSync(target, bad);
    const all = () => [file, pluginFile(file), pendingFile(file), failedFile(file)].map((f) => (existsSync(f) ? readFileSync(f, "utf8") : ""));
    const before = all();
    expect(queueAlerts(file, [mk("plugin|f|b")], sec(1))).toBeUndefined();
    expect(startDelivery(file, incident.key, sec(1))).toBe("error");
    expect(retryFailed(file, "all", sec(1))).toBeUndefined();
    expect(all()).toEqual(before);
  });
});

describe("what a stop between two files leaves", () => {
  it("a failed alert whose pending entry was not removed yet is still failed, and is never sent again", () => {
    queueAlerts(file, [incident], NOW);
    const main = readFileSync(file, "utf8");
    const pending = readFileSync(pendingFile(file), "utf8");
    startDelivery(file, incident.key, NOW);
    failAlert(file, incident.key, sec(1));
    // the stop came after the failed file: the main and pending files are as they were before
    writeFileSync(file, main);
    writeFileSync(pendingFile(file), pending);
    expect(failedAlerts(file).map((f) => f.alert.key)).toEqual([incident.key]);
    expect(readAlerts(file).pending).toEqual({});
    expect(queueAlerts(file, [incident], sec(2))).toEqual([]);
    // the next change puts it right
    expect(retryFailed(file, [incident.key], sec(3))).toEqual([incident.key]);
    expect(Object.keys(readAlerts(file).pending)).toEqual([incident.key]);
  });

  it("a failed write at the first file changes nothing: the alert stays pending and can be failed later", () => {
    queueAlerts(file, [incident], NOW);
    startDelivery(file, incident.key, NOW);
    mkdirSync(`${file}.${process.pid}.tmp`);
    expect(failAlert(file, incident.key, sec(1))).toBe(false);
    expect(existsSync(failedFile(file))).toBe(false);
    expect(readAlerts(file).pending[incident.key]).toMatchObject({ attempts: 1 });
    rmSync(`${file}.${process.pid}.tmp`, { recursive: true });
    expect(failAlert(file, incident.key, sec(2))).toBe(true);
    expect(failedAlerts(file)).toHaveLength(1);
  });

  it("a retry that stopped after the sent key was removed still reads as failed", () => {
    queueAlerts(file, [incident], NOW);
    startDelivery(file, incident.key, NOW);
    failAlert(file, incident.key, sec(1));
    writeFileSync(file, JSON.stringify({ version: 1, sent: {} }));
    expect(queueAlerts(file, [incident], sec(2))).toEqual([]);
    expect(failedAlerts(file)).toHaveLength(1);
  });
});

describe("backoff and failed alerts", () => {
  it("waits 1 minute, then 5 minutes, and keeps the alert as failed after 3 attempts", () => {
    queueAlerts(file, [incident], NOW);
    expect(startDelivery(file, incident.key, NOW)).toMatchObject({ attempts: 1 });
    expect(startDelivery(file, incident.key, sec(30))).toBeUndefined();
    expect(readAlerts(file).pending[incident.key]?.attempts).toBe(1);
    expect(startDelivery(file, incident.key, sec(61))).toMatchObject({ attempts: 2 });
    expect(startDelivery(file, incident.key, min(2))).toBeUndefined();
    expect(startDelivery(file, incident.key, min(7))).toMatchObject({ attempts: 3 });
    expect(startDelivery(file, incident.key, min(8))).toMatchObject({ exhausted: { attempts: 3 } });
    expect(failAlert(file, incident.key, min(8))).toBe(true);
    expect(startDelivery(file, incident.key, min(60))).toBeUndefined();
    const rec = readAlerts(file);
    expect(rec.pending).toEqual({});
    expect(Object.keys(rec.sent)).toEqual([incident.key]);
    expect(rec.failed[incident.key]).toMatchObject({ attempts: 3, failedAt: min(8).toISOString() });
    expect(rec.failed[incident.key]).not.toHaveProperty("next");
  });

  it("a wait that ends far ahead of the clock counts as over (the clock was set back)", () => {
    queueAlerts(file, [incident], NOW);
    startDelivery(file, incident.key, NOW);
    expect(startDelivery(file, incident.key, min(-60))).toMatchObject({ attempts: 2 });
  });

  it("a cut attempt is given back and does not wait", () => {
    queueAlerts(file, [incident], NOW);
    startDelivery(file, incident.key, NOW);
    expect(releaseDelivery(file, incident.key)).toBe(true);
    expect(startDelivery(file, incident.key, sec(1))).toMatchObject({ attempts: 1 });
  });

  it("an older pending entry without a wait is due at once", () => {
    writeFileSync(pendingFile(file), JSON.stringify({ version: 1, pending: { [incident.key]: { alert: incident, at: NOW.toISOString(), attempts: 1, done: [] } } }));
    expect(startDelivery(file, incident.key, NOW)).toMatchObject({ attempts: 2 });
  });

  it("never drops a failed alert for a limit or a newer dependency period", () => {
    const full = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`incident|f${i}`, { alert: mk(`incident|f${i}`, "rollback"), at: NOW.toISOString(), attempts: 3, done: [], failedAt: NOW.toISOString() }]));
    writeFileSync(failedFile(file), JSON.stringify({ version: 1, failed: full }));
    queueAlerts(file, [mk("incident|f100", "rollback")], NOW);
    expect(failAlert(file, "incident|f100", NOW)).toBe(true);
    expect(failedAlerts(file)).toHaveLength(101);
    const dep = (since: string): Alert => ({ key: `dependency|docker|${since}`, kind: "dependency", title: "d", text: "x" });
    queueAlerts(file, [dep("1")], NOW);
    startDelivery(file, dep("1").key, NOW);
    failAlert(file, dep("1").key, NOW);
    // the next down period of the same dependency does not remove the failed record of the first
    queueAlerts(file, [dep("2")], sec(5));
    expect(failedAlerts(file).map((f) => f.alert.key)).toContain(dep("1").key);
  });

  it("hands a used-up alert to the owner of the delivery to decide, and does not change the record by the look", () => {
    queueAlerts(file, [incident], NOW);
    startDelivery(file, incident.key, NOW);
    startDelivery(file, incident.key, min(1));
    expect(startDelivery(file, incident.key, min(7))).toMatchObject({ attempts: 3 });
    expect(readAlerts(file).pending[incident.key]).not.toHaveProperty("next");
    expect(startDelivery(file, incident.key, min(7))).toMatchObject({ exhausted: { attempts: 3 } });
    expect(Object.keys(readAlerts(file).pending)).toEqual([incident.key]);
    expect(failedAlerts(file)).toEqual([]);
  });

  it("retry makes failed alerts pending again with the channels that got them; an unknown key changes nothing", () => {
    queueAlerts(file, [incident, mk("incident|two", "rollback")], NOW);
    startDelivery(file, incident.key, NOW);
    expect(failAlert(file, incident.key, NOW)).toBe(true);
    startDelivery(file, "incident|two", NOW);
    failAlert(file, "incident|two", NOW);
    const before = readFileSync(failedFile(file), "utf8");
    expect(retryFailed(file, ["incident|nope"], sec(1))).toEqual([]);
    expect(readFileSync(failedFile(file), "utf8")).toBe(before);
    expect(retryFailed(file, [incident.key], sec(1))).toEqual([incident.key]);
    const rec = readAlerts(file);
    expect(rec.pending[incident.key]).toMatchObject({ attempts: 0, done: [] });
    expect(rec.sent[incident.key]).toBeUndefined();
    expect(Object.keys(rec.failed)).toEqual(["incident|two"]);
    expect(retryFailed(file, "all", sec(2))).toEqual(["incident|two"]);
    expect(failedAlerts(file)).toEqual([]);
    expect(existsSync(failedFile(file))).toBe(false);
  });
});

describe("delivery through the service", () => {
  it("keeps an alert as failed after 3 attempts, then sends only the missing channel after a retry", async () => {
    slackOk = false;
    const { ctx, logs, notices } = makeCtx({ slack: true });
    await sendAlerts(ctx, [incident], NOW);
    await resumeAlerts(ctx, undefined, min(2));
    await resumeAlerts(ctx, undefined, min(8));
    expect(posts).toBe(3);
    expect(logs.filter((l) => l.includes("kept as failed"))).toHaveLength(1);
    expect(logs.join("\n")).not.toContain("fake-secret-value-for-test");
    expect(failedAlerts(file)).toMatchObject([{ done: ["notices"] }]);
    // nothing more is tried on its own
    await resumeAlerts(ctx, undefined, min(60));
    expect(posts).toBe(3);
    slackOk = true;
    expect(retryFailed(file, [incident.key], min(61))).toEqual([incident.key]);
    expect(await resumeAlerts(ctx, undefined, min(62))).toBe(1);
    expect(posts).toBe(4);
    expect(notices).toHaveLength(1);
    expect(failedAlerts(file)).toEqual([]);
    expect(Object.keys(readAlerts(file).sent)).toEqual([incident.key]);
  });

  it("a notice that could not be saved is not done, and is recorded again on the next attempt", async () => {
    let saved = false;
    const { ctx, notices } = makeCtx({ saved: () => saved });
    await sendAlerts(ctx, [incident], NOW);
    expect(readAlerts(file).pending[incident.key]).toMatchObject({ attempts: 1, done: [] });
    saved = true;
    expect(await resumeAlerts(ctx, undefined, min(2))).toBe(1);
    expect(notices).toHaveLength(2);
    expect(readAlerts(file).pending).toEqual({});
  });

  it("passes the same alert id to the notify command on every attempt", async () => {
    const ids = join(dir, "..", `ids-${process.pid}-${Date.now()}`);
    const { ctx } = makeCtx({ command: `echo "$FACTORY_ALERT_ID" >> '${ids}'; exit 1` });
    try {
      await sendAlerts(ctx, [incident], NOW);
      await resumeAlerts(ctx, undefined, min(2));
      const lines = readFileSync(ids, "utf8").trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(lines[0]).toBeTruthy();
      expect(new Set(lines).size).toBe(1);
    } finally {
      rmSync(ids, { force: true });
    }
  });

  it("logs a record that cannot be used once, and once when it works again", async () => {
    const { ctx, logs } = makeCtx({});
    mkdirSync(file);
    for (let i = 0; i < 5; i++) await sendAlerts(ctx, [incident], sec(i));
    for (let i = 0; i < 3; i++) await resumeAlerts(ctx, undefined, sec(10 + i));
    expect(logs.filter((l) => l.startsWith("! urgent alerts"))).toHaveLength(1);
    expect(logs.join("\n")).not.toContain("fake-secret-value-for-test");
    rmSync(file, { recursive: true });
    await sendAlerts(ctx, [incident], sec(20));
    await resumeAlerts(ctx, undefined, sec(21));
    expect(logs.filter((l) => l.includes("can be read and written again"))).toHaveLength(1);
    expect(logs.filter((l) => l.startsWith("! urgent alerts"))).toHaveLength(1);
  });

  it("logs when only the pending file cannot be read, also from the retry sweep", async () => {
    const { ctx, logs } = makeCtx({});
    writeFileSync(pendingFile(file), "{ not json");
    await resumeAlerts(ctx, undefined, NOW);
    await resumeAlerts(ctx, undefined, sec(1));
    expect(logs.filter((l) => l.startsWith("! urgent alerts"))).toHaveLength(1);
  });
});

describe("delivery edge cases", () => {
  const leftover = (done: string[]) => writeFileSync(pendingFile(file), JSON.stringify({ version: 1, pending: { [incident.key]: { alert: incident, at: NOW.toISOString(), attempts: 3, done } } }));

  it("an alert whose last attempt was over and whose channels all got it is sent, not failed", async () => {
    leftover(["notices"]);
    const { ctx } = makeCtx({});
    await resumeAlerts(ctx, undefined, min(1));
    expect(failedAlerts(file)).toEqual([]);
    expect(Object.keys(readAlerts(file).sent)).toEqual([incident.key]);
    expect(readAlerts(file).pending).toEqual({});
  });

  it("an alert whose last attempt was over and that a channel did not get is kept as failed", async () => {
    leftover(["notices"]);
    const { ctx, logs } = makeCtx({ slack: true });
    await resumeAlerts(ctx, undefined, min(1));
    expect(failedAlerts(file).map((f) => f.alert.key)).toEqual([incident.key]);
    expect(posts).toBe(0);
    expect(logs.filter((l) => l.includes("kept as failed"))).toHaveLength(1);
  });

  it("hides a secret in a plugin's alert key from the log", async () => {
    const secretKey = "plugin|f|token=fake-secret-value-for-test";
    const { ctx, logs } = makeCtx({ command: "exit 1" });
    await sendAlerts(ctx, [mk(secretKey)], NOW);
    await resumeAlerts(ctx, undefined, min(2));
    await resumeAlerts(ctx, undefined, min(8));
    expect(logs.filter((l) => l.includes("kept as failed"))).toHaveLength(1);
    expect(logs.join("\n")).not.toContain("fake-secret-value-for-test");
  });

  it("logs once while the record can be read but not written, and says it works again only after a write worked", async () => {
    const { ctx, logs } = makeCtx({});
    queueAlerts(file, [incident], NOW);
    const tmpBlock = `${file}.${process.pid}.tmp`;
    // a folder where the temporary file goes: every read works, every save fails
    mkdirSync(tmpBlock);
    for (let i = 1; i <= 4; i++) await resumeAlerts(ctx, undefined, sec(i));
    expect(logs.filter((l) => l.startsWith("! urgent alerts"))).toHaveLength(1);
    expect(logs.filter((l) => l.includes("can be read and written again"))).toHaveLength(0);
    rmSync(tmpBlock, { recursive: true });
    expect(await resumeAlerts(ctx, undefined, sec(5))).toBe(1);
    expect(logs.filter((l) => l.includes("can be read and written again"))).toHaveLength(1);
  });

  it("leaves no listener on a long-lived signal after a delivery", async () => {
    const { getEventListeners } = await import("node:events");
    const { ctx } = makeCtx({});
    const cancel = new AbortController();
    queueAlerts(file, [incident], NOW);
    expect(await resumeAlerts(ctx, cancel.signal, sec(1))).toBe(1);
    expect(getEventListeners(cancel.signal, "abort")).toHaveLength(0);
  });
});

describe("the retry sweep", () => {
  it("sends a pending alert that no source returns, after its backoff and not before", async () => {
    slackOk = false;
    const { ctx } = makeCtx({ slack: true });
    await sendAlerts(ctx, [incident], NOW);
    let clock = sec(30);
    const sweep = startAlertRetrySweep(ctx, { everyMs: 3_600_000, now: () => clock });
    try {
      // the first sweep starts at once; it finds the wait not over
      expect(await sweep.tick()).toBe(0);
      expect(posts).toBe(1);
      slackOk = true;
      clock = min(2);
      expect(await sweep.tick()).toBe(1);
      expect(posts).toBe(2);
      expect(readAlerts(file).pending).toEqual({});
    } finally {
      await sweep.stop();
    }
  });

  it("does nothing while it is switched off", async () => {
    const { ctx } = makeCtx({ slack: true });
    queueAlerts(file, [incident], NOW);
    const sweep = startAlertRetrySweep(ctx, { everyMs: 3_600_000, off: () => true });
    try {
      expect(await sweep.tick()).toBe(0);
      expect(posts).toBe(0);
    } finally {
      await sweep.stop();
    }
  });

  it("stop() cancels a delivery in progress, gives the attempt back and settles", async () => {
    const pidDir = mkdtempSync(join(tmpdir(), "alerts-sweep-pid-"));
    const pidFile = join(pidDir, "child.pid");
    const { ctx } = makeCtx({ command: `echo $$ > '${pidFile}'; sleep 30` });
    queueAlerts(file, [incident], NOW);
    const sweep = startAlertRetrySweep(ctx, { everyMs: 3_600_000, now: () => sec(1) });
    try {
      // wait for the event: the command runs
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 10_000 });
    } finally {
      // the sweep (and so the command) ends before its folder goes, also when the wait failed
      await sweep.stop();
      rmSync(pidDir, { recursive: true, force: true });
    }
    expect(readAlerts(file).pending[incident.key]).toMatchObject({ attempts: 0 });
    expect(await sweep.tick()).toBe(0);
  });
});

describe("scf alerts", () => {
  const run = (args: string[], json = false) => {
    const lines: string[] = [];
    const code = alertsCommand(args, { file, ...(json ? { json } : {}) }, (l) => lines.push(l));
    return { code, lines };
  };
  const failOne = () => {
    queueAlerts(file, [{ ...incident, key: "incident|x" }], NOW);
    startDelivery(file, "incident|x", NOW);
    failAlert(file, "incident|x", sec(5));
  };

  it("says there are no failed alerts", () => {
    expect(run(["list"])).toEqual({ code: 0, lines: ["no failed alerts"] });
    expect(run(["retry", "all"]).code).toBe(0);
  });

  it("lists a failed alert without its text, in both forms", () => {
    failOne();
    const text = run(["list"]);
    expect(text.code).toBe(0);
    expect(text.lines.join("\n")).toContain("incident|x");
    expect(text.lines.join("\n")).toContain("rollback");
    expect(text.lines.join("\n")).not.toContain("fake-secret-value-for-test");
    const j = run(["list"], true);
    const parsed = JSON.parse(j.lines.join("\n")) as { failed: Record<string, unknown>[] };
    expect(parsed.failed).toHaveLength(1);
    expect(parsed.failed[0]).toMatchObject({ key: "incident|x", kind: "rollback", title: "Foundry · update rolled back", failedAt: sec(5).toISOString(), done: [] });
    expect(parsed.failed[0]).not.toHaveProperty("text");
    expect(j.lines.join("\n")).not.toContain("fake-secret-value-for-test");
  });

  it("retry queues a failed alert again; an unknown key exits 1", () => {
    failOne();
    expect(run(["retry", "incident|nope"]).code).toBe(1);
    const r = run(["retry", "incident|x"]);
    expect(r.code).toBe(0);
    expect(r.lines[0]).toContain("1 alert queued again");
    expect(readAlerts(file).pending["incident|x"]).toMatchObject({ attempts: 0 });
    expect(run(["list"]).lines).toEqual(["no failed alerts"]);
  });

  it("exits 1 when the record cannot be read, and throws the usage for a wrong command", () => {
    writeFileSync(failedFile(file), "{ not json");
    expect(run(["list"]).code).toBe(1);
    expect(run(["retry", "all"]).code).toBe(1);
    expect(() => run([])).toThrow(/usage: scf alerts/);
    expect(() => run(["retry"])).toThrow(/usage: scf alerts/);
    expect(() => run(["list", "x"])).toThrow(/usage: scf alerts/);
  });
});
