import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import {
  FAILS_TO_OPEN, HealthCheckListSchema, healthChecksOf, isDue, judgeProbe, nextTrack, redirectStep, repoChecksPaused,
  type CheckTrack, type HealthCheck, type ProbeResult,
} from "../src/product-faults/health.js";
import { faultFingerprint, healthFingerprint, markRecovered, mergeHealthFailure, FaultsFullError, type ProductFault } from "../src/product-faults/model.js";
import { fileJournal } from "../src/product-faults/pending.js";
import { probeCheck, probeOnce } from "../src/product-faults/probe.js";
import { listProductFaults, productHealthFile, readProductFaults, recordAlert, recordHealthFailure, recordHealthPass } from "../src/product-faults/store.js";
import { dataHome, StoreError } from "../src/auth/store.js";
import { committedInStore, HealthWriteHeldError, lockedRecorder, runHealthChecks, startHealthSweep, type HealthRecorder, type HealthSweepDeps } from "../src/server/health-sweep.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { matchItem } from "../src/data/catalogue.js";

// Health checks of a product (#1800): the schema, the pure rules, the record, the probe and the sweep.

const AT = new Date("2026-01-01T00:00:00.000Z");
const same = (s: string) => s;
const check = (over: Partial<HealthCheck> = {}): HealthCheck => ({ url: "https://example.invalid/health", expected_status: 200, interval_seconds: 60, timeout_seconds: 10, ...over });
const parseChecks = (health: unknown) => ConfigSchema.safeParse({ product_signals: { repositories: { "acme/shop": { health } } } });

describe("the health check schema", () => {
  it("fills in the defaults and parses a repository with only health", () => {
    const r = parseChecks([{ url: "https://example.invalid/h" }]);
    expect(r.success).toBe(true);
    expect(r.data?.product_signals.repositories["acme/shop"]?.health).toEqual([{ url: "https://example.invalid/h", expected_status: 200, interval_seconds: 300, timeout_seconds: 10 }]);
  });
  it("accepts plain http only for this computer", () => {
    for (const u of ["http://127.0.0.1:8080/h", "http://localhost/h", "http://[::1]/h"]) expect(parseChecks([{ url: u }]).success, u).toBe(true);
  });
  it("refuses what is not allowed", () => {
    const many = Array.from({ length: 11 }, (_, i) => ({ url: `https://example.invalid/${i}` }));
    const bad: unknown[] = [
      many,
      [{ url: "http://example.com/h" }],
      [{ url: "https://user:pw@example.invalid/x" }],
      [{ url: "https://example.invalid/x?a=1" }],
      [{ url: "https://example.invalid/x#y" }],
      [{ url: "https://example.invalid/x", interval_seconds: 59 }],
      [{ url: "https://example.invalid/x", timeout_seconds: 0 }],
      [{ url: "https://example.invalid/x", timeout_seconds: 61 }],
      [{ url: "https://example.invalid/x", expected_status: 99 }],
      [{ url: "https://example.invalid/x", expected_status: 600 }],
      [{ url: "https://example.invalid/x" }, { url: "https://example.invalid/x" }],
      [{ url: "https://example.invalid/x", extra: 1 }],
    ];
    for (const b of bad) expect(parseChecks(b).success, JSON.stringify(b).slice(0, 60)).toBe(false);
    expect(HealthCheckListSchema.safeParse(many.slice(0, 10)).success).toBe(true);
  });
});

describe("judgeProbe", () => {
  it("passes on the expected status and words each failure with a fixed sentence", () => {
    expect(judgeProbe({ kind: "status", status: 200 }, 200, 10)).toEqual({ ok: true });
    expect(judgeProbe({ kind: "status", status: 503 }, 200, 10)).toEqual({ ok: false, reason: "expected status 200, got 503" });
    expect(judgeProbe({ kind: "timeout" }, 200, 7)).toEqual({ ok: false, reason: "no answer within 7 s" });
    expect(judgeProbe({ kind: "error", code: "ECONNREFUSED" }, 200, 7)).toEqual({ ok: false, reason: "could not connect (ECONNREFUSED)" });
    expect(judgeProbe({ kind: "error", code: "bad <b>code</b>" }, 200, 7)).toEqual({ ok: false, reason: "could not connect (error)" });
    expect(judgeProbe({ kind: "redirect-away" }, 200, 7)).toEqual({ ok: false, reason: "redirected to another host" });
    expect(judgeProbe({ kind: "too-many-redirects" }, 200, 7)).toEqual({ ok: false, reason: "too many redirects" });
  });
});

describe("redirectStep", () => {
  const from = new URL("https://example.invalid/a");
  it("follows the same host, also a relative address", () => {
    expect(redirectStep(from, 302, "/b")).toEqual({ follow: new URL("https://example.invalid/b") });
    expect(redirectStep(from, 301, "https://example.invalid/c/")).toEqual({ follow: new URL("https://example.invalid/c/") });
  });
  it("stops at another host or port, a step down to http, a query and an address that is none", () => {
    const stop = { stop: "redirect-away" };
    expect(redirectStep(from, 302, "https://other.invalid/a")).toEqual(stop);
    expect(redirectStep(from, 302, "https://example.invalid:8443/a")).toEqual(stop);
    expect(redirectStep(from, 302, "/b?x=1")).toEqual(stop);
    expect(redirectStep(new URL("http://127.0.0.1:80/a"), 302, "http://localhost/a")).toEqual(stop);
    expect(redirectStep(new URL("https://localhost/a"), 302, "http://localhost/a")).toEqual(stop);
    expect(redirectStep(from, 302, "http://[bad")).toEqual(stop);
    expect(redirectStep(from, 302, "x".repeat(3000))).toEqual(stop);
  });
  it("is none for an answer that is not a redirect", () => {
    expect(redirectStep(from, 200, "/b")).toBeUndefined();
    expect(redirectStep(from, 302, undefined)).toBeUndefined();
    expect(redirectStep(from, 304, "/b")).toBeUndefined();
  });
});

describe("nextTrack, isDue and repoChecksPaused", () => {
  it("opens at the second failure in a row and recovers at the first pass", () => {
    let t: CheckTrack = { fails: 0, open: false };
    const seen: string[] = [];
    for (const ok of [false, false, false, true, true]) {
      const r = nextTrack(t, ok);
      seen.push(r.action);
      t = r.track;
    }
    expect(seen).toEqual(["none", "open", "none", "recover", "none"]);
    expect(FAILS_TO_OPEN).toBe(2);
  });
  it("does not know the stored state after a start: a pass tries to recover", () => {
    expect(nextTrack({ fails: 0, open: undefined }, true).action).toBe("recover");
    expect(nextTrack({ fails: 1, open: undefined }, false).action).toBe("open");
    expect(nextTrack({ fails: 1, open: true, lastRun: 5 }, false)).toEqual({ track: { fails: 2, open: true, lastRun: 5 }, action: "none" });
  });
  it("is due after the interval", () => {
    expect(isDue(undefined, 5, 1000)).toBe(true);
    expect(isDue(0, 1000, 1000)).toBe(true);
    expect(isDue(0, 999, 1000)).toBe(false);
  });
  it("is paused only when every watcher of the repository is off or waits for its owner", () => {
    const w = (over: object) => ({ github_repo: "acme/shop", ...over });
    expect(repoChecksPaused("acme/shop", [], [])).toBe(false);
    expect(repoChecksPaused("acme/shop", [w({ enabled: false })], [])).toBe(true);
    expect(repoChecksPaused("ACME/Shop", [w({ enabled: false })], [])).toBe(true);
    expect(repoChecksPaused("acme/shop", [], [w({ paused: true })])).toBe(true);
    expect(repoChecksPaused("acme/shop", [w({ enabled: false }), w({ enabled: true })], [])).toBe(false);
    expect(repoChecksPaused("acme/shop", [w({ enabled: false, source: "monitor" }), w({ enabled: true })], [])).toBe(false);
    expect(repoChecksPaused("acme/shop", [w({ enabled: false, source: "monitor" })], [])).toBe(false);
    expect(repoChecksPaused("acme/shop", [w({ enabled: false })], [w({})])).toBe(false);
    expect(repoChecksPaused("acme/other", [w({ enabled: false })], [])).toBe(false);
    expect(repoChecksPaused("acme/shop", [], [w({ enabled: false })])).toBe(true);
    expect(repoChecksPaused("acme/shop", [w({ enabled: true })], [w({ enabled: false })])).toBe(false);
    expect(repoChecksPaused("acme/shop", [w({ enabled: false })], [w({ enabled: false })])).toBe(true);
    expect(repoChecksPaused("acme/shop", [], [w({ enabled: false, source: "monitor" })])).toBe(false);
  });
  it("lists the checks by repository name", () => {
    const c = check();
    const list = healthChecksOf({ repositories: { "b/b": { health: [c] }, "a/a": { health: [c, c] }, "c/c": {} } });
    expect(list.map((x) => `${x.repo}#${x.index}`)).toEqual(["a/a#0", "a/a#1", "b/b#0"]);
  });
});

describe("the health fault in the model", () => {
  const f = { repo: "acme/shop", url: "https://example.invalid/health", reason: "expected status 200, got 503" };
  it("creates, leaves an open one alone and reopens a recovered one with count 2", () => {
    const a = mergeHealthFailure([], f, AT, same);
    expect(a).toMatchObject({ changed: true, created: true, fault: { kind: "health", state: "open", count: 1, text: f.reason } });
    const open = mergeHealthFailure(a.faults, f, new Date(AT.getTime() + 1000), same);
    expect(open).toMatchObject({ changed: false, created: false });
    expect(open.faults).toEqual(a.faults);
    const rec = markRecovered(a.faults, a.fault.id, new Date(AT.getTime() + 2000));
    expect(rec.fault).toMatchObject({ state: "recovered", recoveredAt: "2026-01-01T00:00:02.000Z" });
    const again = mergeHealthFailure(rec.faults, f, new Date(AT.getTime() + 3000), same);
    expect(again.fault).toMatchObject({ state: "open", count: 2, lastSeen: "2026-01-01T00:00:03.000Z", firstSeen: AT.toISOString() });
    expect(again.fault).not.toHaveProperty("recoveredAt");
    expect(again.created).toBe(false);
  });
  it("touches an open fault for a replay that is newer than it, and leaves it alone otherwise", () => {
    const open = mergeHealthFailure([], f, AT, same).faults;
    const later = new Date(AT.getTime() + 60_000).toISOString();
    const touched = mergeHealthFailure(open, { ...f, at: later }, new Date(AT.getTime() + 61_000), same);
    expect(touched).toMatchObject({ changed: true, created: false, fault: { state: "open", count: 1, lastSeen: "2026-01-01T00:01:01.000Z", firstSeen: AT.toISOString() } });
    // the clock behind the owed time: lastSeen still reaches it
    expect(mergeHealthFailure(open, { ...f, at: later }, AT, same).fault.lastSeen).toBe(later);
    // a fault seen since: nothing to acknowledge
    expect(mergeHealthFailure(touched.faults, { ...f, at: later }, new Date(AT.getTime() + 99_000), same).changed).toBe(false);
    expect(mergeHealthFailure(open, { ...f, at: AT.toISOString() }, AT, same).changed).toBe(false);
  });
  it("does not change its input and refuses a new fault in a full record", () => {
    const a = mergeHealthFailure([], f, AT, same);
    const before = JSON.stringify(a.faults);
    mergeHealthFailure(a.faults, { ...f, url: "https://example.invalid/other" }, AT, same);
    expect(JSON.stringify(a.faults)).toBe(before);
    expect(() => mergeHealthFailure(a.faults, { ...f, url: "https://example.invalid/other" }, AT, same, 1)).toThrow(FaultsFullError);
  });
  it("recovers only an open health fault", () => {
    const a = mergeHealthFailure([], f, AT, same).faults;
    const alert: ProductFault = { ...a[0]!, id: "a".repeat(64), kind: "alert" };
    expect(markRecovered([alert], alert.id, AT).changed).toBe(false);
    expect(markRecovered(a, "b".repeat(64), AT).changed).toBe(false);
    const done = markRecovered(a, a[0]!.id, AT).faults;
    expect(markRecovered(done, a[0]!.id, AT).changed).toBe(false);
  });
  it("keys a health fault apart from an alert", () => {
    expect(healthFingerprint("acme/shop", "u")).not.toBe(faultFingerprint("acme/shop", "health", "u"));
    expect(healthFingerprint("acme/shop", "u")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("the health fault file", () => {
  let dir: string;
  let kc: FakeKeychain;
  let n = 0;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "product-health-"));
    kc = fakeKeychain();
  });
  afterAll(() => {
    kc.remove();
    rmSync(dir, { recursive: true, force: true });
  });
  const fresh = () => join(dir, `health-${n++}.json`);
  const f = { repo: "acme/shop", url: "https://example.invalid/health", reason: "no answer within 10 s" };

  it("opens once, recovers, and opens again with count 2", () => {
    const file = fresh();
    expect(recordHealthFailure(f, AT, file)).toMatchObject({ changed: true, created: true });
    expect(recordHealthFailure(f, AT, file)).toMatchObject({ changed: false, created: false });
    expect(recordHealthPass(f.repo, f.url, AT, file).changed).toBe(true);
    expect(readProductFaults(file).file.faults[0]).toMatchObject({ state: "recovered", kind: "health" });
    expect(recordHealthPass(f.repo, f.url, AT, file).changed).toBe(false);
    expect(recordHealthFailure(f, AT, file).fault).toMatchObject({ state: "open", count: 2 });
  });
  it("a broken health file is reset: partial, a mark, and the list reports it", () => {
    const file = fresh();
    const alerts = fresh();
    writeFileSync(file, "not json");
    expect(recordHealthFailure(f, AT, file)).toMatchObject({ partial: true, created: true });
    expect(existsSync(`${file}.lost`)).toBe(true);
    expect(listProductFaults("acme/shop", alerts, file, AT).lostAt).toBe(AT.toISOString());
  });
  it("writes nothing for a pass without an open fault", () => {
    const file = fresh();
    expect(recordHealthPass(f.repo, f.url, AT, file)).toEqual({ changed: false });
    expect(existsSync(file)).toBe(false);
  });
  it("reads a record without kind as an alert, and a recovered record back", () => {
    const file = fresh();
    const base = { repo: "acme/shop", title: "t", text: "x", count: 1, firstSeen: AT.toISOString(), lastSeen: AT.toISOString() };
    writeFileSync(file, JSON.stringify({ version: 1, faults: [
      { ...base, id: "a".repeat(64), state: "open" },
      { ...base, id: "b".repeat(64), state: "recovered", kind: "health", recoveredAt: AT.toISOString() },
      { ...base, id: "c".repeat(64), state: "open", kind: "other" },
    ] }));
    const r = readProductFaults(file);
    expect(r.partial).toBe(true);
    expect(r.file.faults.map((x) => [x.kind, x.state])).toEqual([["alert", "open"], ["health", "recovered"]]);
  });
  it("keeps health faults apart from the alert file, so an alert write by an older Foundry cannot strip them", () => {
    const alerts = fresh();
    const health = join(dir, "product-health.json");
    // the rewrite an older Foundry does: it keeps only the fields it knows
    recordHealthFailure(f, AT, health);
    recordAlert({ repo: "acme/shop", title: "T", frame: "", text: "boom" }, AT, alerts);
    const old = readProductFaults(alerts);
    writeFileSync(alerts, JSON.stringify({ version: 1, faults: old.file.faults.map(({ kind: _k, recoveredAt: _r, ...rest }) => rest) }));
    recordAlert({ repo: "acme/shop", title: "T2", frame: "", text: "boom" }, AT, alerts);
    const list = listProductFaults("acme/shop", alerts, health).faults;
    expect(list.map((x) => `${x.kind}:${x.state}`).sort((a, b) => a.localeCompare(b))).toEqual(["alert:open", "alert:open", "health:open"]);
    expect(recordHealthPass(f.repo, f.url, AT, health).changed).toBe(true);
    expect(listProductFaults("acme/shop", alerts, health).faults.find((x) => x.kind === "health")?.recoveredAt).toBeDefined();
  });
});

describe("probeCheck against a local server", () => {
  let a: Server;
  let b: Server;
  let base: string;
  let other: string;
  let otherHits = 0;
  const listen = (s: Server) => new Promise<number>((res) => s.listen(0, "127.0.0.1", () => res((s.address() as AddressInfo).port)));
  beforeAll(async () => {
    b = createServer((_q, r) => {
      otherHits++;
      r.end("x");
    });
    const bp = await listen(b);
    other = `http://localhost:${bp}`;
    a = createServer((q, r) => {
      const p = q.url ?? "";
      if (p === "/ok") r.end("body that is never read");
      else if (p === "/down") r.writeHead(503).end();
      else if (p === "/hang") return;
      else if (p === "/move") r.writeHead(302, { location: "/ok" }).end();
      else if (p === "/loop") r.writeHead(302, { location: "/loop" }).end();
      else if (p === "/away") r.writeHead(302, { location: `${other}/ok` }).end();
      else if (p === "/bad") r.writeHead(302, { location: "http://[bad" }).end();
      else r.writeHead(404).end();
    });
    base = `http://127.0.0.1:${await listen(a)}`;
  });
  afterAll(() => {
    a.closeAllConnections();
    a.close();
    b.close();
  });
  const run = (path: string, over: Partial<HealthCheck> = {}) => probeCheck(check({ url: base + path, timeout_seconds: 5, ...over }));

  it("passes on 200 and fails on 503", async () => {
    expect(await run("/ok")).toEqual({ kind: "status", status: 200 });
    expect(await run("/down")).toEqual({ kind: "status", status: 503 });
    expect(await run("/down", { expected_status: 503 })).toEqual({ kind: "status", status: 503 });
  });
  it("gives no answer for a server that does not reply", async () => {
    expect((await probeOnce(new URL(base + "/hang"), 100)).result).toEqual({ kind: "timeout" });
  });
  it("follows a redirect on the same host", async () => {
    expect(await run("/move")).toEqual({ kind: "status", status: 200 });
  });
  it("refuses a redirect to another host and never requests it", async () => {
    expect(await run("/away")).toEqual({ kind: "redirect-away" });
    expect(await run("/bad")).toEqual({ kind: "redirect-away" });
    expect(otherHits).toBe(0);
  });
  it("stops after 3 hops", async () => {
    expect(await run("/loop")).toEqual({ kind: "too-many-redirects" });
  });
  it("reports a closed port as an error", async () => {
    const s = createServer();
    const port = await listen(s);
    await new Promise((r) => s.close(r));
    const r = await probeCheck(check({ url: `http://127.0.0.1:${port}/x`, timeout_seconds: 5 }));
    expect(r).toEqual({ kind: "error", code: "ECONNREFUSED" });
  });
  it("aborts a call that is out when the signal fires", async () => {
    const c = new AbortController();
    const p = probeCheck(check({ url: base + "/hang", timeout_seconds: 30 }), probeOnce, c.signal);
    c.abort();
    expect((await p).kind).toBe("timeout");
  });
  it("works on a Node.js without AbortSignal.any, and still stops on the signal and on the deadline", async () => {
    const desc = Object.getOwnPropertyDescriptor(AbortSignal, "any");
    Reflect.deleteProperty(AbortSignal, "any");
    try {
      expect(typeof AbortSignal.any).toBe("undefined");
      expect((await run("/ok")).kind).toBe("status");
      const c = new AbortController();
      const p = probeOnce(new URL(base + "/hang"), 30_000, c.signal);
      c.abort();
      expect((await p).result).toEqual({ kind: "timeout" });
      expect((await probeOnce(new URL(base + "/hang"), 50)).result).toEqual({ kind: "timeout" });
    } finally {
      if (desc) Object.defineProperty(AbortSignal, "any", desc);
    }
  });

  it("runs the whole chain when the first write fails: the outage is still recorded, then recovered", async () => {
    const dir = mkdtempSync(join(tmpdir(), "product-health-chain-"));
    const kc = fakeKeychain();
    try {
      const file = join(dir, "product-health.json");
      let status = 503;
      const srv = createServer((_q, r) => void r.writeHead(status).end());
      const port = await listen(srv);
      try {
        const cfg = ConfigSchema.parse({ product_signals: { repositories: { "acme/shop": { health: [{ url: `http://127.0.0.1:${port}/health`, timeout_seconds: 5 }] } } } });
        let failWrite = true;
        const record: HealthRecorder = {
          failure: (x, now) => {
            if (failWrite) {
              failWrite = false;
              throw new StoreError("locked", file, "is held");
            }
            return recordHealthFailure(x, now, file);
          },
          pass: (repo, url, now) => recordHealthPass(repo, url, now, file),
        };
        let clock = 0;
        const tracks = new Map<string, CheckTrack>();
        const deps: HealthSweepDeps = { checks: () => healthChecksOf(cfg.product_signals), paused: () => false, record, log: () => {}, now: () => clock };
        const tick = async () => {
          clock += 300_000;
          await runHealthChecks(deps, tracks);
        };
        await tick();
        await tick(); // the second failure: its write fails
        expect(existsSync(file)).toBe(false);
        status = 200;
        await tick(); // the write is tried again before the pass is judged
        expect(readProductFaults(file).file.faults.map((x) => `${x.state}:${x.count}`)).toEqual(["recovered:1"]);
      } finally {
        srv.close();
      }
    } finally {
      kc.remove();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs the whole chain over a restart: an outage whose write failed is recorded from the journal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "product-health-chain-"));
    const kc = fakeKeychain();
    try {
      const file = join(dir, "product-health.json");
      const pending = join(dir, "pending.json");
      let status = 503;
      const srv = createServer((_q, r) => void r.writeHead(status).end());
      const port = await listen(srv);
      try {
        const cfg = ConfigSchema.parse({ product_signals: { repositories: { "acme/shop": { health: [{ url: `http://127.0.0.1:${port}/health`, timeout_seconds: 5 }] } } } });
        let failWrite = true;
        const record: HealthRecorder = {
          failure: (x, now) => {
            if (failWrite) throw new StoreError("cannot-write", file, "the disk is full");
            return recordHealthFailure(x, now, file);
          },
          pass: (repo, url, now) => recordHealthPass(repo, url, now, file),
        };
        let clock = 0;
        const run = async (tracks: Map<string, CheckTrack>) => {
          clock += 300_000;
          await runHealthChecks({ checks: () => healthChecksOf(cfg.product_signals), paused: () => false, record, log: () => {}, now: () => clock, journal: fileJournal(() => pending) }, tracks);
        };
        const first = new Map<string, CheckTrack>();
        await run(first);
        await run(first); // the second failure: its write fails
        expect(existsSync(file)).toBe(false);
        expect(JSON.parse(readFileSync(pending, "utf8")).pending).toHaveLength(1);
        // the process ends here; the new one finds the disk and the product well again
        failWrite = false;
        status = 200;
        await run(new Map());
        expect(readProductFaults(file).file.faults.map((x) => `${x.state}:${x.count}`)).toEqual(["recovered:1"]);
        expect(existsSync(pending)).toBe(false);
      } finally {
        srv.close();
      }
    } finally {
      kc.remove();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs the whole chain over a restart when the journal could not be cleaned: a recovered outage is not opened again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "product-health-chain-"));
    const kc = fakeKeychain();
    try {
      const file = join(dir, "product-health.json");
      const pending = join(dir, "pending.json");
      let status = 503;
      const srv = createServer((_q, r) => void r.writeHead(status).end());
      const port = await listen(srv);
      try {
        const cfg = ConfigSchema.parse({ product_signals: { repositories: { "acme/shop": { health: [{ url: `http://127.0.0.1:${port}/health`, timeout_seconds: 5 }] } } } });
        const record: HealthRecorder = {
          failure: (x, now) => recordHealthFailure(x, now, file),
          pass: (repo, url, now) => recordHealthPass(repo, url, now, file),
        };
        let clock = Date.parse("2026-01-01T00:00:00.000Z");
        let cleanupFails = true;
        const real = fileJournal(() => pending);
        const journal = { load: () => real.load(), save: (l: Parameters<typeof real.save>[0]) => {
          if (cleanupFails && l.length === 0) throw new Error("the disk is full");
          real.save(l);
        } };
        const run = async (tracks: Map<string, CheckTrack>, j: typeof journal) => {
          clock += 300_000;
          await runHealthChecks({ checks: () => healthChecksOf(cfg.product_signals), paused: () => false, record, log: () => {}, now: () => clock, journal: j, committed: (e) => committedInStore(e, file) }, tracks);
        };
        const first = new Map<string, CheckTrack>();
        await run(first, journal);
        await run(first, journal); // opens the fault; the journal is not emptied
        status = 200;
        await run(first, journal); // recovers it
        expect(readProductFaults(file).file.faults.map((x) => `${x.state}:${x.count}`)).toEqual(["recovered:1"]);
        expect(JSON.parse(readFileSync(pending, "utf8")).pending).toHaveLength(1); // the stale entry
        // a restart, and the product fails once: the stale entry must not open the fault again
        cleanupFails = false;
        status = 503;
        await run(new Map(), { load: () => fileJournal(() => pending).load(), save: (l) => fileJournal(() => pending).save(l) });
        expect(readProductFaults(file).file.faults.map((x) => `${x.state}:${x.count}`)).toEqual(["recovered:1"]);
        expect(existsSync(pending)).toBe(false);
      } finally {
        srv.close();
      }
    } finally {
      kc.remove();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs the whole chain when a replay finds the fault open already: it is acknowledged, so a later restart does not open it again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "product-health-chain-"));
    const kc = fakeKeychain();
    try {
      const file = join(dir, "product-health.json");
      const pending = join(dir, "pending.json");
      let status = 503;
      const srv = createServer((_q, r) => void r.writeHead(status).end());
      const port = await listen(srv);
      try {
        const url = `http://127.0.0.1:${port}/health`;
        const cfg = ConfigSchema.parse({ product_signals: { repositories: { "acme/shop": { health: [{ url, timeout_seconds: 5 }] } } } });
        const t0 = new Date("2026-01-01T00:00:00.000Z");
        const t1 = new Date(t0.getTime() + 60_000);
        // the outage is open since t0; an entry owed since t1 is still in the journal (an earlier look could not clean it)
        recordHealthFailure({ repo: "acme/shop", url, reason: "no answer within 5 s" }, t0, file);
        fileJournal(() => pending).save([{ repo: "acme/shop", url, reason: "no answer within 5 s", at: t1.toISOString() }]);
        const record: HealthRecorder = {
          failure: (x, now) => recordHealthFailure(x, now, file),
          pass: (repo, url2, now) => recordHealthPass(repo, url2, now, file),
        };
        let clock = t1.getTime();
        let cleanupFails = true;
        const journalOf = () => {
          const real = fileJournal(() => pending);
          return { load: () => real.load(), save: (l: Parameters<typeof real.save>[0]) => {
            if (cleanupFails && l.length === 0) throw new Error("the disk is full");
            real.save(l);
          } };
        };
        const run = async (tracks: Map<string, CheckTrack>) => {
          clock += 300_000;
          await runHealthChecks({ checks: () => healthChecksOf(cfg.product_signals), paused: () => false, record, log: () => {}, now: () => clock, journal: journalOf(), committed: (e) => committedInStore(e, file) }, tracks);
        };
        const first = new Map<string, CheckTrack>();
        await run(first); // a restart during the outage: the entry is replayed (a no-op for the fault, but acknowledged)
        expect(Date.parse(readProductFaults(file).file.faults[0]!.lastSeen)).toBeGreaterThanOrEqual(t1.getTime());
        expect(existsSync(pending)).toBe(true); // its cleanup failed
        status = 200;
        await run(first);
        expect(readProductFaults(file).file.faults.map((x) => `${x.state}:${x.count}`)).toEqual(["recovered:1"]);
        // another restart, the product fails once: the entry is recognised as handled
        cleanupFails = false;
        status = 503;
        await run(new Map());
        expect(readProductFaults(file).file.faults.map((x) => `${x.state}:${x.count}`)).toEqual(["recovered:1"]);
        expect(existsSync(pending)).toBe(false);
      } finally {
        srv.close();
      }
    } finally {
      kc.remove();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs the whole chain: parsed config, real probe and a real fault file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "product-health-chain-"));
    const kc = fakeKeychain();
    try {
      const file = join(dir, "product-health.json");
      let status = 503;
      const srv = createServer((_q, r) => void r.writeHead(status).end());
      const port = await listen(srv);
      try {
        const cfg = ConfigSchema.parse({ product_signals: { repositories: { "acme/shop": { health: [{ url: `http://127.0.0.1:${port}/health`, timeout_seconds: 5 }] } } } });
        const record: HealthRecorder = {
          failure: (x, now) => recordHealthFailure(x, now, file),
          pass: (repo, url, now) => recordHealthPass(repo, url, now, file),
        };
        const logs: string[] = [];
        let clock = 0;
        const tracks = new Map<string, CheckTrack>();
        const deps: HealthSweepDeps = { checks: () => healthChecksOf(cfg.product_signals), paused: () => false, record, log: (m) => logs.push(m), now: () => clock };
        const tick = async () => {
          clock += 300_000;
          await runHealthChecks(deps, tracks);
        };
        const state = () => readProductFaults(file).file.faults.map((x) => `${x.state}:${x.count}`);
        await tick();
        expect(state()).toEqual([]);
        await tick();
        expect(state()).toEqual(["open:1"]);
        status = 200;
        await tick();
        expect(state()).toEqual(["recovered:1"]);
        status = 503;
        await tick();
        await tick();
        expect(state()).toEqual(["open:2"]);
        expect(JSON.parse(readFileSync(file, "utf8")).faults).toHaveLength(1);
        expect(logs.join("\n")).not.toContain("127.0.0.1");
      } finally {
        srv.close();
      }
    } finally {
      kc.remove();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("runHealthChecks", () => {
  const item = (index = 0, over: Partial<HealthCheck> = {}, repo = "acme/shop") => ({ repo, index, check: check({ url: `https://example.invalid/${repo}/${index}`, ...over }) });
  const harness = (over: Partial<HealthSweepDeps> = {}, list = [item()]) => {
    const calls = { probe: 0, failure: 0, pass: 0 };
    const logs: string[] = [];
    const st = { clock: 0, status: 503 };
    const record: HealthRecorder = {
      failure: () => {
        calls.failure++;
        return { changed: true, fault: { id: "f".repeat(64) } as ProductFault };
      },
      pass: () => {
        calls.pass++;
        return { changed: true };
      },
    };
    const deps: HealthSweepDeps = {
      checks: () => list, paused: () => false, record, log: (m) => logs.push(m), now: () => st.clock,
      probe: async (): Promise<ProbeResult> => {
        calls.probe++;
        return { kind: "status", status: st.status };
      },
      ...over,
    };
    return { deps, calls, logs, st, tracks: new Map<string, CheckTrack>() };
  };
  const tick = async (h: ReturnType<typeof harness>) => {
    h.st.clock += 60_000;
    return runHealthChecks(h.deps, h.tracks);
  };

  it("opens at the second failure and recovers at a pass, and logs no address", async () => {
    const h = harness();
    await tick(h);
    expect(h.calls.failure).toBe(0);
    await tick(h);
    expect(h.calls.failure).toBe(1);
    await tick(h);
    expect(h.calls.failure).toBe(1);
    h.st.status = 200;
    await tick(h);
    expect(h.calls.pass).toBe(1);
    await tick(h);
    expect(h.calls.pass).toBe(1);
    expect(h.logs).toHaveLength(2);
    expect(h.logs.join("\n")).not.toContain("example.invalid");
    expect(h.logs[0]).toContain("health check 1 of acme/shop failed twice");
  });
  it("does not call before the interval has passed", async () => {
    const h = harness();
    await tick(h);
    h.st.clock += 59_000;
    expect(await runHealthChecks(h.deps, h.tracks)).toBe(0);
    expect(h.calls.probe).toBe(1);
  });
  it("never calls for a paused repository or when off", async () => {
    const p = harness({ paused: () => true });
    await tick(p);
    const o = harness({ off: () => true });
    await tick(o);
    expect(p.calls.probe + o.calls.probe).toBe(0);
  });
  it("drops a result when the repository is paused or the sweep stops during the call", async () => {
    let paused = false;
    const h = harness({ paused: () => paused, probe: async () => {
      paused = true;
      return { kind: "status", status: 503 };
    } });
    await tick(h);
    await tick(h);
    expect(h.calls.failure).toBe(0);
    let off = false;
    const g = harness({ off: () => off, probe: async () => {
      off = true;
      return { kind: "status", status: 503 };
    } });
    await tick(g);
    expect(g.tracks.size).toBe(1);
    expect(g.calls.failure + g.calls.pass).toBe(0);
  });
  it("stops starting checks when the sweep goes off between two of them", async () => {
    const list = Array.from({ length: 20 }, (_, i) => item(i));
    let off = false;
    let calls = 0;
    const h = harness({ off: () => off, probe: async () => {
      calls++;
      off = true;
      return { kind: "status", status: 200 };
    } }, list);
    await tick(h);
    expect(calls).toBeLessThanOrEqual(8);
  });
  it("tries again after the record could not be written", async () => {
    const h = harness();
    let fail = true;
    h.deps.record = {
      failure: () => {
        if (fail) throw new StoreError("/x", "locked", "locked");
        return { changed: true, fault: { id: "f".repeat(64) } as ProductFault };
      },
      pass: () => ({ changed: true }),
    };
    await tick(h);
    await tick(h);
    expect(h.logs.at(-1)).toContain("could not be recorded (StoreError)");
    fail = false;
    await tick(h);
    expect(h.logs.at(-1)).toContain("failed twice");
  });
  /** A recorder whose first failure write throws; `calls` lists what it was asked, in order. */
  const flaky = () => {
    const calls: string[] = [];
    let failNext = true;
    const record: HealthRecorder = {
      failure: () => {
        calls.push("failure");
        if (failNext) {
          failNext = false;
          throw new StoreError("locked", "/x", "is held");
        }
        return { changed: true, fault: { id: "f".repeat(64) } as ProductFault };
      },
      pass: () => {
        calls.push("pass");
        return { changed: true };
      },
    };
    return { calls, record };
  };
  it("does not lose an outage whose write failed when a pass follows: the fault opens, then recovers", async () => {
    const h = harness();
    const f = flaky();
    h.deps.record = f.record;
    await tick(h);
    await tick(h);
    expect(f.calls).toEqual(["failure"]);
    h.st.status = 200;
    await tick(h);
    expect(f.calls).toEqual(["failure", "failure", "pass"]);
    await tick(h);
    expect(f.calls).toEqual(["failure", "failure", "pass"]);
  });
  it("tries a write that failed again at the next look, also for a check that is not due", async () => {
    const h = harness();
    const f = flaky();
    h.deps.record = f.record;
    await tick(h);
    await tick(h);
    h.st.clock += 1000;
    expect(await runHealthChecks(h.deps, h.tracks)).toBe(0);
    expect(f.calls).toEqual(["failure", "failure"]);
    expect(h.logs.at(-1)).toContain("fault");
  });
  it("keeps a recovery that could not be written, so the next pass writes it", async () => {
    const h = harness();
    let failPass = true;
    const calls: string[] = [];
    h.deps.record = {
      failure: () => ({ changed: true, fault: { id: "f".repeat(64) } as ProductFault }),
      pass: () => {
        calls.push("pass");
        if (failPass) {
          failPass = false;
          throw new StoreError("locked", "/x", "is held");
        }
        return { changed: true };
      },
    };
    await tick(h);
    await tick(h);
    h.st.status = 200;
    await tick(h);
    await tick(h);
    expect(calls).toEqual(["pass", "pass"]);
  });
  it("keeps an outage whose write failed across a restart, then opens and recovers it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "product-health-journal-"));
    try {
      const file = join(dir, "pending.json");
      const h = harness();
      const f = flaky();
      h.deps.record = f.record;
      h.deps.journal = fileJournal(() => file);
      await tick(h);
      await tick(h);
      expect(f.calls).toEqual(["failure"]);
      expect(JSON.parse(readFileSync(file, "utf8")).pending).toHaveLength(1);
      // a restart: the streaks are gone, a new journal reads the file, the product is well again
      h.st.status = 200;
      h.st.clock += 60_000;
      h.deps.journal = fileJournal(() => file);
      expect(await runHealthChecks(h.deps, new Map())).toBe(1);
      expect(f.calls).toEqual(["failure", "failure", "pass"]);
      expect(existsSync(file)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("writes the owed outage to the journal before the fault write, and drops a check that is gone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "product-health-journal-"));
    try {
      const file = join(dir, "pending.json");
      const list = [item()];
      const h = harness({}, list);
      let seen = 0;
      h.deps.journal = fileJournal(() => file);
      h.deps.record = {
        failure: () => {
          seen = JSON.parse(readFileSync(file, "utf8")).pending.length;
          return { changed: true, fault: { id: "f".repeat(64) } as ProductFault };
        },
        pass: () => ({ changed: true }),
      };
      await tick(h);
      await tick(h);
      expect(seen).toBe(1); // the journal held it while the fault was written
      expect(existsSync(file)).toBe(false); // and is empty once it is written
      writeFileSync(file, JSON.stringify({ version: 1, pending: [{ repo: "gone/gone", url: "https://example.invalid/x", reason: "no answer within 10 s", at: AT.toISOString() }] }));
      h.deps.journal = fileJournal(() => file);
      await tick(h);
      expect(existsSync(file)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("does not touch the journal while it cannot be read, and restores from it at the next look", async () => {
    const h = harness();
    const owed = { repo: "acme/shop", url: h.deps.checks()[0]!.check.url, reason: "no answer within 10 s", at: AT.toISOString() };
    const saves: unknown[] = [];
    let loads = 0;
    h.deps.journal = {
      load: () => {
        if (++loads === 1) throw new Error("the disk does not answer");
        return [owed];
      },
      save: (l) => void saves.push(l),
    };
    await tick(h); // the read fails: the check is still probed, but nothing is saved
    expect(saves).toEqual([]);
    expect(h.logs.some((l) => l.includes("could not be read"))).toBe(true);
    await tick(h); // the read works: the owed outage is added to the track and written
    expect(loads).toBe(2);
    expect(h.calls.failure).toBe(1);
    expect(saves.at(-1)).toEqual([]);
  });
  it("forgets a check that is gone", async () => {
    const list = [item()];
    const h = harness({}, list);
    await tick(h);
    expect(h.tracks.size).toBe(1);
    list.length = 0;
    await tick(h);
    expect(h.tracks.size).toBe(0);
  });
  it("lets a stalled address hold one slot only, and starts the longest waiting first", async () => {
    const list = Array.from({ length: 12 }, (_, i) => item(i));
    const started: number[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const h = harness({ probe: async (c) => {
      const i = Number(c.url.split("/").pop());
      started.push(i);
      if (i === 0) await gate;
      return { kind: "status", status: 200 };
    } }, list);
    const run = tick(h);
    // the other 11 checks pass through the 7 free slots while check 0 is stalled
    await vi_waitFor(() => started.length === 12);
    release();
    expect(await run).toBe(12);
  });
  it("answers a probe that throws as a failure", async () => {
    const h = harness({ probe: () => Promise.reject(new Error("boom")) });
    await tick(h);
    await tick(h);
    expect(h.calls.failure).toBe(1);
  });
});

async function vi_waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !cond(); i++) await new Promise<void>((r) => setImmediate(r));
  expect(cond()).toBe(true);
}

describe("the journal of faults still to be written", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "product-health-pending-"));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const entry = { repo: "acme/shop", url: "https://example.invalid/health", reason: "no answer within 10 s", at: AT.toISOString() };

  it("saves, reads back, and removes the file for an empty list", () => {
    const file = join(dir, "a.json");
    const j = fileJournal(() => file);
    expect(j.load()).toEqual([]);
    j.save([entry]);
    expect(fileJournal(() => file).load()).toEqual([entry]);
    j.save([]);
    expect(existsSync(file)).toBe(false);
  });
  it("keeps a repository name of the longest size the configuration allows", () => {
    const repo = `${"a".repeat(100)}/${"b".repeat(100)}`;
    expect(repo).toHaveLength(201);
    expect(ConfigSchema.safeParse({ product_signals: { repositories: { [repo]: { health: [{ url: "https://example.invalid/h" }] } } } }).success).toBe(true);
    const file = join(dir, "long.json");
    fileJournal(() => file).save([{ ...entry, repo }]);
    expect(fileJournal(() => file).load()).toEqual([{ ...entry, repo }]);
  });
  it("writes nothing when the list is the one on disk", () => {
    const file = join(dir, "b.json");
    const j = fileJournal(() => file);
    j.save([entry]);
    rmSync(file);
    j.save([entry]); // unchanged: no write
    expect(existsSync(file)).toBe(false);
  });
  it("reads a damaged file, another version and bad entries as nothing", () => {
    const file = join(dir, "c.json");
    writeFileSync(file, "{ not json");
    expect(fileJournal(() => file).load()).toEqual([]);
    writeFileSync(file, JSON.stringify({ version: 2, pending: [entry] }));
    expect(fileJournal(() => file).load()).toEqual([]);
    writeFileSync(file, JSON.stringify({ version: 1, pending: [entry, { repo: 1 }, null, { ...entry, reason: "" }] }));
    expect(fileJournal(() => file).load()).toEqual([entry]);
    writeFileSync(file, JSON.stringify({ version: 1, pending: [{ ...entry, at: "not a time" }, { repo: "a/b", url: "https://example.invalid/x", reason: "r" }] }));
    expect(fileJournal(() => file).load()).toEqual([]);
  });
});

describe("recording under a held lock", () => {
  let kc: FakeKeychain;
  beforeAll(() => {
    kc = fakeKeychain();
  });
  afterAll(() => {
    kc.remove();
  });
  const fault = { repo: "acme/shop", url: "https://example.invalid/held", reason: "no answer within 10 s" };
  /** A lock held by another live process (the parent of this one). */
  const holdLock = () => {
    const lock = join(dataHome(), "auth.lock");
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "pid"), String(process.ppid));
    return () => rmSync(lock, { recursive: true, force: true });
  };

  it("does not block the event loop while it waits, and records once the lock is free", async () => {
    const release = holdLock();
    let ticks = 0;
    let three: () => void = () => {};
    const seen = new Promise<void>((r) => {
      three = r;
    });
    const iv = setInterval(() => {
      if (++ticks === 3) three();
    }, 5);
    try {
      const p = lockedRecorder(() => {}).failure(fault, AT);
      await seen; // the timers ran while the write waited: the wait is not a blocking one
      expect(existsSync(productHealthFile())).toBe(false);
      release();
      expect(await p).toMatchObject({ changed: true, created: true });
      expect(readProductFaults(productHealthFile()).file.faults).toHaveLength(1);
    } finally {
      clearInterval(iv);
      release();
      rmSync(productHealthFile(), { force: true });
    }
  });
  it("gives up after its tries when the lock stays held, and when the sweep goes off", async () => {
    const release = holdLock();
    try {
      await expect(lockedRecorder(() => {}).pass("acme/shop", fault.url, AT)).rejects.toMatchObject({ kind: "locked" });
      await expect(lockedRecorder(() => {}, () => true).failure(fault, AT)).rejects.toThrow("off");
    } finally {
      release();
    }
  });
  it("writes nothing when the repository is paused, also when the pause starts inside the lock", async () => {
    try {
      await expect(lockedRecorder(() => {}, () => false, () => true).failure(fault, AT)).rejects.toBeInstanceOf(HealthWriteHeldError);
      let n = 0;
      const lateFailure = lockedRecorder(() => {}, () => false, () => ++n >= 2).failure(fault, AT);
      await expect(lateFailure).rejects.toBeInstanceOf(HealthWriteHeldError);
      expect(n).toBe(2);
      let m = 0;
      await expect(lockedRecorder(() => {}, () => false, () => ++m >= 2).pass(fault.repo, fault.url, AT)).rejects.toBeInstanceOf(HealthWriteHeldError);
      expect(m).toBe(2);
      expect(existsSync(productHealthFile())).toBe(false);
    } finally {
      rmSync(productHealthFile(), { force: true });
    }
  });

  /** Runs the sweep with the default recorder. `stage` tells what a run does while a write waits for the lock. */
  const rig = () => {
    const url = check().url;
    const logs: string[] = [];
    const tracks = new Map<string, CheckTrack>();
    const st = { clock: 1_000_000, paused: false, status: 503, calls: 0, counting: false };
    const deps: HealthSweepDeps = {
      checks: () => [{ repo: "acme/shop", index: 0, check: check() }],
      paused: () => {
        if (st.counting) st.calls++;
        return st.paused;
      },
      probe: async () => ({ kind: "status", status: st.status }),
      log: (m) => logs.push(m),
      now: () => st.clock,
    };
    const run = async () => {
      st.clock += 61_000;
      return runHealthChecks(deps, tracks);
    };
    /** Starts a run that writes under a held lock, waits until its write has tried the lock again, pauses, releases and awaits it. */
    const pausedDuringWait = async () => {
      const release = holdLock();
      try {
        st.counting = true;
        st.calls = 0;
        const p = run();
        // the probe check, the guard before the first lock try and the guard before a retry: the write waited for the lock at least once
        const deadline = Date.now() + 5_000;
        while (st.calls < 3 && Date.now() < deadline) await new Promise<void>((r) => setImmediate(r));
        expect(st.calls).toBeGreaterThanOrEqual(3);
        st.paused = true;
        release();
        await p;
      } finally {
        st.counting = false;
        release();
      }
    };
    return { url, logs, tracks, st, run, pausedDuringWait };
  };

  it("keeps an outage owed when the repository pauses during the lock wait, and writes it after the pause", async () => {
    const t = rig();
    try {
      await t.run(); // first failure
      await t.pausedDuringWait(); // second failure: opens the outage, its write waits
      expect(existsSync(productHealthFile())).toBe(false);
      expect(t.logs.some((l) => l.includes("could not be recorded"))).toBe(false);
      expect([...t.tracks.values()][0]?.pending).toBeDefined();
      t.st.paused = false;
      await t.run();
      expect(readProductFaults(productHealthFile()).file.faults).toHaveLength(1);
      expect([...t.tracks.values()][0]?.pending).toBeUndefined();
    } finally {
      rmSync(productHealthFile(), { force: true });
    }
  });

  it("keeps a fault open when the repository pauses while its recovery waits, and recovers it after the pause", async () => {
    const t = rig();
    try {
      await t.run();
      await t.run(); // the outage is written
      expect(readProductFaults(productHealthFile()).file.faults[0]?.state).toBe("open");
      t.st.status = 200;
      await t.pausedDuringWait(); // the recovery waits and is dropped
      expect(readProductFaults(productHealthFile()).file.faults[0]?.state).toBe("open");
      expect(t.logs.some((l) => l.includes("could not be recorded"))).toBe(false);
      t.st.paused = false;
      await t.run();
      expect(readProductFaults(productHealthFile()).file.faults[0]?.state).toBe("recovered");
    } finally {
      rmSync(productHealthFile(), { force: true });
    }
  });
});

describe("the catalogue and the hold", () => {
  it("lists the health fault file and its recovery copies, as personal data with a version", () => {
    expect(matchItem("product-health.json", "file")).toMatchObject({ kind: "state", sensitivity: "personal", schema: { version: 1 } });
    expect(matchItem("product-health.broken-1700000000000-abcd1234.json", "file")).toMatchObject({ sensitivity: "personal" });
  });
  it("does nothing while the sweep is held, and runs again once the hold is over", async () => {
    let held = true;
    let calls = 0;
    const s = startHealthSweep({
      checks: () => [{ repo: "acme/shop", index: 0, check: check() }], paused: () => false, log: () => {}, off: () => held,
      record: { failure: () => ({ changed: true, fault: { id: "f".repeat(64) } as ProductFault }), pass: () => ({ changed: false }) },
      probe: async () => {
        calls++;
        return { kind: "status", status: 200 };
      },
    }, 3_600_000);
    await s.kick();
    expect(calls).toBe(0);
    held = false;
    await s.kick();
    expect(calls).toBe(1);
    s.stop();
  });
});

describe("startHealthSweep", () => {
  it("looks once at a time and does nothing after stop", async () => {
    let calls = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const s = startHealthSweep({
      checks: () => [{ repo: "acme/shop", index: 0, check: check() }], paused: () => false, log: () => {},
      record: { failure: () => ({ changed: true, fault: { id: "f".repeat(64) } as ProductFault }), pass: () => ({ changed: false }) },
      probe: async () => {
        calls++;
        await gate;
        return { kind: "status", status: 200 };
      },
    }, 3_600_000);
    const a = s.kick();
    expect(s.kick()).toBe(a);
    await vi_waitFor(() => calls === 1);
    release();
    await a;
    expect(calls).toBe(1);
    s.stop();
    await s.kick();
    expect(calls).toBe(1);
  });
  it("logs a failing sweep once in a row", async () => {
    const logs: string[] = [];
    const s = startHealthSweep({ checks: () => { throw new Error("x"); }, paused: () => false, log: (m) => logs.push(m) }, 3_600_000);
    await s.kick();
    await s.kick();
    s.stop();
    expect(logs).toHaveLength(1);
  });
});
