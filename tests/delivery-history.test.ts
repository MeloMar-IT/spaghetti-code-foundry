// The delivery history (#1794): delivery-history.json and the hooks that feed it before the source records are written.
// Unit tests with a temporary data folder: idempotence, retention and cap, a broken file, an event of an unknown kind, each hook.
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withAuthLock } from "../src/auth/store.js";
import {
  deliveryHistoryPath, MAX_EVENTS, readDeliveryHistory, recordDeliveryLocked, recordDeployLocked, recordRollbackLocked, recordVerdictLocked,
  type CheckEvent, type DeliveryEvent,
} from "../src/environments/delivery-history.js";
import { deploysPath, readRepos, recordOf, saveRecord, type DeployRecord } from "../src/environments/deploy-store.js";
import { environmentChecksPath, saveCheckLocked, type CheckRecord } from "../src/environments/smoke-store.js";
import { updateEntryLocked, type Entry } from "../src/environments/watch-store.js";

const REPO = "Acme/App";
const ENV = "production";
const SHA = "a".repeat(40);
const NOW = Date.parse("2030-02-01T00:00:00Z");
const DAY = 86_400_000;
const at = (ms: number): string => new Date(ms).toISOString();

let home: string;
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "delivery-history-")));
  process.env.FACTORY_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const deploy = (state: DeployRecord["state"], over: Partial<DeployRecord> = {}): DeployRecord => ({
  id: randomUUID(), environment: ENV, githubEnvironment: "Production", workflow: "deploy.yml", workflowRef: "main", ref: "main", commit: SHA,
  by: randomUUID(), startedAt: at(NOW - DAY), state, ...over,
});
const deployEvent = (ms: number): DeliveryEvent => ({ kind: "deploy", id: randomUUID(), at: at(ms), commit: SHA, state: "succeeded" });
const events = (): DeliveryEvent[] => readDeliveryHistory(REPO, ENV)?.events ?? [];

describe("the history store", () => {
  it("records a final deploy once, and ignores one that is not final", () => {
    const d = deploy("succeeded");
    withAuthLock(() => {
      recordDeployLocked(REPO, d, NOW);
      recordDeployLocked(REPO, d, NOW);
      recordDeployLocked(REPO, deploy("running"), NOW);
      recordDeployLocked(REPO, deploy("failed"), NOW);
      recordDeployLocked(REPO, deploy("unknown"), NOW);
    });
    expect(events().map((e) => (e.kind === "deploy" ? e.state : e.kind)).sort((a, b) => a.localeCompare(b))).toEqual(["failed", "succeeded", "unknown"]);
    expect(readDeliveryHistory(REPO, ENV)?.startedAt).toBe(at(NOW));
    // the repository is stored in lower case: another spelling reads the same events
    expect(readDeliveryHistory("acme/app", ENV)?.events).toHaveLength(3);
  });

  it("drops events older than 120 days, and keeps the newest 5000 with the time of the cut", () => {
    withAuthLock(() => recordDeliveryLocked(REPO, ENV, [deployEvent(NOW - 121 * DAY), deployEvent(NOW - DAY)], NOW));
    expect(events()).toHaveLength(1);
    const many = Array.from({ length: MAX_EVENTS + 2 }, (_, i) => deployEvent(NOW - 100 * DAY + i * 1000));
    withAuthLock(() => recordDeliveryLocked(REPO, ENV, many, NOW));
    const h = readDeliveryHistory(REPO, ENV);
    expect(h?.events).toHaveLength(MAX_EVENTS);
    expect(h?.cutAt).toBeDefined();
    // the oldest were dropped: the cut is older than everything that stayed
    expect(h!.events.every((e) => e.at > h!.cutAt!)).toBe(true);
  });

  it("never overwrites a broken file: the write throws and the file is as it was", () => {
    writeFileSync(deliveryHistoryPath(), "{ not json");
    expect(() => withAuthLock(() => recordDeployLocked(REPO, deploy("succeeded"), NOW))).toThrow();
    expect(readFileSync(deliveryHistoryPath(), "utf8")).toBe("{ not json");
    expect(readDeliveryHistory(REPO, ENV)).toBeUndefined();
  });

  it("keeps an event of an unknown kind on a rewrite and does not return it (an older or newer version)", () => {
    const foreign = { kind: "future", id: "x", at: at(NOW), extra: [1, 2] };
    writeFileSync(deliveryHistoryPath(), JSON.stringify({ version: 1, repos: { "acme/app": { [ENV]: { startedAt: at(NOW - DAY), events: [foreign] } } } }));
    expect(events()).toEqual([]);
    withAuthLock(() => recordDeployLocked(REPO, deploy("succeeded"), NOW));
    const raw = JSON.parse(readFileSync(deliveryHistoryPath(), "utf8")) as { repos: Record<string, Record<string, { events: unknown[] }>> };
    expect(raw.repos["acme/app"]![ENV]!.events).toContainEqual(foreign);
    expect(events()).toHaveLength(1);
  });

  it("refuses an entry of this environment that this version cannot read, and changes nothing", () => {
    const text = JSON.stringify({ version: 1, repos: { "acme/app": { [ENV]: { startedAt: "not a date", events: [] } } } });
    writeFileSync(deliveryHistoryPath(), text);
    expect(() => withAuthLock(() => recordDeployLocked(REPO, deploy("failed"), NOW))).toThrow(/cannot read/);
    expect(readFileSync(deliveryHistoryPath(), "utf8")).toBe(text);
  });

  it("records a rollback once, by the id of the deploy that carries it", () => {
    const e = { deployId: randomUUID(), rollbackDeployId: randomUUID(), at: at(NOW) };
    withAuthLock(() => {
      recordRollbackLocked(REPO, ENV, e);
      recordRollbackLocked(REPO, ENV, e);
    });
    expect(events()).toEqual([{ kind: "rollback", id: e.rollbackDeployId, deployId: e.deployId, rollbackDeployId: e.rollbackDeployId, at: e.at }]);
  });
});

describe("the hooks", () => {
  const check = (sourceId: string, state: CheckRecord["state"], i: number): CheckRecord => ({
    id: randomUUID(), source: "deploy", sourceId, environment: ENV, githubEnvironment: "Production", commit: SHA, by: randomUUID(),
    createdAt: at(NOW + i * 60_000), checkedAt: at(NOW + i * 60_000), state, paths: [{ path: "/", url: "https://example.invalid/", status: 200, ms: 5 }], skipped: 0,
  });
  const checks = (): CheckEvent[] => events().filter((e): e is CheckEvent => e.kind === "check");

  it("records the verdict of a saved check only when it changes something", () => {
    // one check record per deploy (saveCheckLocked refuses a second one for the same source): a pass of another deploy is a change
    withAuthLock(() => {
      saveCheckLocked(REPO, ENV, check(randomUUID(), "passed", 1));
      saveCheckLocked(REPO, ENV, check(randomUUID(), "passed", 2));
      saveCheckLocked(REPO, ENV, check(randomUUID(), "running", 3));
      saveCheckLocked(REPO, ENV, check(randomUUID(), "failed", 4));
    });
    expect(checks().map((c) => c.state)).toEqual(["passed", "passed", "failed"]);
  });

  it("keeps every transition of one deploy: fail, pass, fail, pass are four events, even after the source records are gone", () => {
    const src = randomUUID();
    const verdicts = ["failed", "passed", "failed", "passed"] as const;
    withAuthLock(() => verdicts.forEach((state, i) => recordVerdictLocked(REPO, ENV, { id: randomUUID(), deployId: src, at: at(NOW + i * 60_000), state }, NOW)));
    expect(checks().map((c) => c.state)).toEqual([...verdicts]);
    // the history is its own record: it does not depend on environment-checks.json, which keeps only 20 checks
    expect(existsSync(environmentChecksPath())).toBe(false);
  });

  it("writes a final deploy into the history before its record, and refuses the record when the history fails", () => {
    const failed = deploy("failed");
    writeFileSync(deliveryHistoryPath(), "{ not json");
    expect(() => withAuthLock(() => saveRecord(readRepos(), REPO, failed))).toThrow();
    expect(existsSync(deploysPath())).toBe(false);
    rmSync(deliveryHistoryPath());
    withAuthLock(() => saveRecord(readRepos(), REPO, failed));
    expect(events().map((e) => e.kind === "deploy" && e.id)).toEqual([failed.id]);
    expect(recordOf(readRepos(), REPO, ENV)?.id).toBe(failed.id);
  });

  it("a starting record is not a final state: it is saved without a history event", () => {
    withAuthLock(() => saveRecord(readRepos(), REPO, deploy("starting")));
    expect(events()).toEqual([]);
  });

  it("dates a final deploy by when its final state was recorded, not by when it started", () => {
    const started = NOW - 30 * 60_000;
    withAuthLock(() => recordDeployLocked(REPO, deploy("succeeded", { startedAt: at(started) }), NOW));
    expect(events()).toEqual([expect.objectContaining({ kind: "deploy", at: at(NOW), state: "succeeded" })]);
  });

  it("does not save a check when the history cannot be written", () => {
    writeFileSync(deliveryHistoryPath(), "{ not json");
    expect(() => withAuthLock(() => saveCheckLocked(REPO, ENV, check(randomUUID(), "failed", 1)))).toThrow();
    expect(existsSync(environmentChecksPath())).toBe(false);
    expect(readFileSync(deliveryHistoryPath(), "utf8")).toBe("{ not json");
  });

  const entry = (rounds: { id: string; state: "passed" | "failed" | "unknown" }[]): Entry => ({
    goods: [], bad: [],
    watch: {
      deployId: "11111111-1111-4111-8111-111111111111", environment: ENV, githubEnvironment: "Production", commit: SHA, ref: "main", by: "u",
      since: at(NOW), until: at(NOW + DAY), address: "https://example.invalid/", fails: 0,
      rounds: rounds.map((r, i) => ({ ...r, at: at(NOW + i * 1000) })),
    },
  });

  it("records the new settled rounds of a watch, once, before the watch is written", () => {
    const f = randomUUID();
    const p = randomUUID();
    const u = randomUUID();
    withAuthLock(() => {
      updateEntryLocked(REPO, ENV, () => entry([{ id: f, state: "failed" }]));
      updateEntryLocked(REPO, ENV, () => entry([{ id: f, state: "failed" }, { id: u, state: "unknown" }, { id: p, state: "passed" }]));
      updateEntryLocked(REPO, ENV, () => entry([{ id: f, state: "failed" }, { id: u, state: "unknown" }, { id: p, state: "passed" }]));
    });
    // the round that is "unknown" gives no verdict, and the second write adds nothing
    expect(checks().map((c) => c.id).sort((a, b) => a.localeCompare(b))).toEqual([f, p].sort((a, b) => a.localeCompare(b)));
    expect(checks().map((c) => c.state).sort((a, b) => a.localeCompare(b))).toEqual(["failed", "passed"]);
  });

  it("refuses the watch write when the history cannot be written", () => {
    writeFileSync(deliveryHistoryPath(), "{ not json");
    expect(() => withAuthLock(() => updateEntryLocked(REPO, ENV, () => entry([{ id: randomUUID(), state: "failed" }])))).toThrow();
    expect(existsSync(join(home, "deploy-watch.json"))).toBe(false);
  });
});
