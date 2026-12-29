// The store of the checks of the running app (#1933): environment-checks.json (src/environments/smoke-store.ts).
// Unit tests with a temporary data folder: retention, "checked once", the queue, the owed audit line and a broken file.
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import { withAuthLock } from "../src/auth/store.js";
import { deploysPath, readRepos, saveRecord, type DeployRecord } from "../src/environments/deploy-store.js";
import {
  allChecks, allQueued, checksOf, environmentChecksPath, hasSource, queueCheckLocked, readChecks, replaySmokeAudits, saveCheckLocked, smokeFinder, smokeOf,
  MAX_QUEUE_REPO, type CheckRecord, type QueuedCheck,
} from "../src/environments/smoke-store.js";

const REPO = "acme/app";
const USER = randomUUID();
const A = "a".repeat(40);
const START = Date.parse("2030-01-01T00:00:00Z");

let home: string;
let saved: string | undefined;

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "smoke-store-")));
  process.env.FACTORY_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

let n = 0;
const at = (i: number): string => new Date(START + i * 60_000).toISOString();
const rec = (over: Partial<CheckRecord> = {}): CheckRecord => ({
  id: randomUUID(), source: "deploy", sourceId: randomUUID(), environment: "staging", githubEnvironment: "Staging", commit: A, by: USER,
  createdAt: at(n++), checkedAt: at(0), state: "passed", paths: [{ path: "/", url: "https://example.com/", status: 200, ms: 5 }], skipped: 0, ...over,
});
const save = (r: CheckRecord, audit?: { result: "ok" | "failed" }): boolean => withAuthLock(() => saveCheckLocked(REPO, "staging", r, audit));
const queued = (over: Partial<QueuedCheck> = {}): QueuedCheck => ({
  source: "deploy", sourceId: randomUUID(), environment: "staging", githubEnvironment: "Staging", commit: A, ref: "main", by: USER, at: new Date(START).toISOString(), ...over,
});
const fileText = (): string => readFileSync(environmentChecksPath(), "utf8");
const smokeLines = (): string[] => (existsSync(auditPath()) ? readFileSync(auditPath(), "utf8").split("\n").filter((l) => l.includes('"smoke-start"')) : []);
const rawFile = (): { repos: Record<string, Record<string, { checks: unknown[]; queued?: unknown[]; pendingAudit?: unknown }>> } =>
  JSON.parse(fileText()) as { repos: Record<string, Record<string, { checks: unknown[]; queued?: unknown[]; pendingAudit?: unknown }>> };
const putDeploy = (id: string, env = "staging"): void => {
  const d: DeployRecord = {
    id, environment: env, githubEnvironment: "Staging", workflow: "deploy.yml", workflowRef: "main", ref: "main", commit: A, by: USER, startedAt: at(0), state: "succeeded",
  };
  withAuthLock(() => saveRecord(readRepos(), REPO, d));
};

describe("records", () => {
  it("saves a record and reads it back, also with a base path and query of 450 characters", () => {
    const long = `/${"p".repeat(448)}`;
    const passing = rec({ address: `https://example.com${long}`, paths: [{ path: long, url: `https://example.com${long}`, status: 200, ms: 3 }] });
    const failingRec = rec({ state: "failed", failing: long, paths: [{ path: long, url: `https://example.com${long}`, status: 503, ms: 3 }] });
    expect(save(passing)).toBe(true);
    expect(save(failingRec)).toBe(true);
    expect(checksOf(readChecks(), REPO, "staging").map((r) => r.id).sort()).toEqual([passing.id, failingRec.id].sort());
    expect(allChecks(readChecks())).toHaveLength(2);
  });

  it("replaces the record with the same id", () => {
    const r = rec({ state: "starting" });
    save(r);
    save({ ...r, state: "passed" });
    expect(checksOf(readChecks(), REPO, "staging").map((x) => x.state)).toEqual(["passed"]);
  });

  it("refuses a second record of the same source and leaves the file as it is", () => {
    const first = rec();
    save(first);
    const before = fileText();
    expect(save(rec({ sourceId: first.sourceId }))).toBe(false);
    expect(fileText()).toBe(before);
    expect(hasSource(readChecks(), REPO, first.sourceId)).toBe(true);
  });

  it("keeps a record this version cannot read, and it still counts for its source", () => {
    const sourceId = randomUUID();
    const later = { id: randomUUID(), sourceId, createdAt: at(1), state: "passed", future: "field" };
    writeFileSync(environmentChecksPath(), JSON.stringify({ version: 1, repos: { [REPO]: { staging: { checks: [later] } } } }));
    expect(save(rec())).toBe(true);
    expect(rawFile().repos[REPO]?.staging?.checks).toContainEqual(later);
    expect(save(rec({ sourceId }))).toBe(false);
  });

  it("leaves no `by` in what is shown", () => {
    const r = rec();
    save(r);
    const v = smokeOf("ACME/app", r.sourceId);
    expect(v?.state).toBe("passed");
    expect(v).not.toHaveProperty("by");
    expect(smokeOf(REPO, randomUUID())).toBeUndefined();
  });
});

describe("retention", () => {
  it("keeps the newest 20 completed records, and the record of the environment's latest deploy", () => {
    const oldest = rec({ sourceId: randomUUID() });
    putDeploy(oldest.sourceId);
    save(oldest);
    const others = Array.from({ length: 21 }, () => rec());
    for (const r of others) save(r);
    const ids = checksOf(readChecks(), REPO, "staging").map((r) => r.id);
    expect(ids).toHaveLength(21); // the newest 20 and the latest deploy's older one
    expect(ids).toContain(oldest.id);
    expect(ids).not.toContain(others[0]?.id);
  });

  it("keeps every open check and every queued source, however many", () => {
    const open = Array.from({ length: 25 }, () => rec({ state: "running", workflow: { file: "smoke.yml", state: "running", startedAt: at(0), runId: 7 } }));
    for (const r of open) save(r);
    for (const r of Array.from({ length: 25 }, () => rec())) save(r);
    const kept = new Set(checksOf(readChecks(), REPO, "staging").map((r) => r.id));
    for (const r of open) expect(kept.has(r.id)).toBe(true);
    expect(kept.size).toBe(45);
  });

  it("drops no completed record when deploys.json cannot be read", () => {
    writeFileSync(deploysPath(), "{ not json");
    const all = Array.from({ length: 24 }, () => rec());
    for (const r of all) save(r);
    expect(checksOf(readChecks(), REPO, "staging")).toHaveLength(24);
  });
});

describe("the queue", () => {
  it("queues a source once, and the save of its check removes it", () => {
    const q = queued();
    withAuthLock(() => queueCheckLocked(REPO, "staging", q, START));
    withAuthLock(() => queueCheckLocked(REPO, "staging", q, START));
    expect(allQueued(readChecks()).map((x) => x.q.sourceId)).toEqual([q.sourceId]);
    save(rec({ sourceId: q.sourceId }));
    expect(allQueued(readChecks())).toEqual([]);
    withAuthLock(() => queueCheckLocked(REPO, "staging", q, START)); // it has a record now: not queued again
    expect(allQueued(readChecks())).toEqual([]);
  });

  it("throws when the repository's queue is full, and keeps what is queued", () => {
    const list = Array.from({ length: MAX_QUEUE_REPO }, () => queued());
    writeFileSync(environmentChecksPath(), JSON.stringify({ version: 1, repos: { [REPO]: { staging: { checks: [], queued: list } } } }));
    expect(() => withAuthLock(() => queueCheckLocked(REPO, "staging", queued(), START))).toThrow();
    expect(allQueued(readChecks())).toHaveLength(MAX_QUEUE_REPO);
  });

  it("lets an entry older than 24 hours go, so it holds no place", () => {
    const old = queued({ at: new Date(START - 2 * 86_400_000).toISOString() });
    withAuthLock(() => queueCheckLocked(REPO, "staging", old, START - 2 * 86_400_000));
    const fresh = queued();
    withAuthLock(() => queueCheckLocked(REPO, "staging", fresh, START));
    expect(allQueued(readChecks()).map((x) => x.q.sourceId)).toEqual([fresh.sourceId]);
  });

  it("keeps the owed audit line and the checks, and throws on a broken file", () => {
    const r = rec();
    save(r);
    const pendingAudit = { op: randomUUID(), by: USER, target: REPO, detail: "x", result: "ok" };
    const file = rawFile();
    file.repos[REPO]!.staging!.pendingAudit = pendingAudit;
    writeFileSync(environmentChecksPath(), JSON.stringify(file));
    withAuthLock(() => queueCheckLocked(REPO, "staging", queued(), START));
    expect(rawFile().repos[REPO]?.staging?.pendingAudit).toEqual(pendingAudit);
    expect(rawFile().repos[REPO]?.staging?.checks).toHaveLength(1);
    writeFileSync(environmentChecksPath(), "{ broken");
    expect(() => withAuthLock(() => queueCheckLocked(REPO, "staging", queued(), START))).toThrow();
    expect(fileText()).toBe("{ broken");
  });
});

describe("the owed audit line", () => {
  const withWorkflow = (): CheckRecord => rec({ workflow: { file: "smoke.yml", state: "queued", startedAt: at(0), runId: 9 }, state: "running" });

  it("writes one line with a save, and none on a second replay", () => {
    const r = withWorkflow();
    save(r, { result: "ok" });
    expect(smokeLines()).toHaveLength(1);
    expect(smokeLines()[0]).toContain(`op ${r.id}`);
    expect(rawFile().repos[REPO]?.staging?.pendingAudit).toBeUndefined();
    replaySmokeAudits();
    expect(smokeLines()).toHaveLength(1);
  });

  it("finishes a cut-off write once: the debt in the file gives one line, and never a second", () => {
    const r = withWorkflow();
    const op = r.id;
    const owed = { op, by: USER, target: REPO, detail: `smoke workflow smoke.yml started by the Foundry, result ok, op ${op}`, result: "ok" };
    writeFileSync(environmentChecksPath(), JSON.stringify({ version: 1, repos: { [REPO]: { staging: { checks: [r], pendingAudit: owed } } } }));
    replaySmokeAudits();
    replaySmokeAudits();
    expect(smokeLines()).toHaveLength(1);
    // the line is in the log already, the debt is still in the file: it is cleared, no second line
    const file = rawFile();
    file.repos[REPO]!.staging!.pendingAudit = owed;
    writeFileSync(environmentChecksPath(), JSON.stringify(file));
    replaySmokeAudits();
    expect(smokeLines()).toHaveLength(1);
    expect(rawFile().repos[REPO]?.staging?.pendingAudit).toBeUndefined();
  });

  it("writes the owed line before a later save of the same entry", () => {
    const first = withWorkflow();
    const owed = { op: first.id, by: USER, target: REPO, detail: `x, op ${first.id}`, result: "ok" };
    writeFileSync(environmentChecksPath(), JSON.stringify({ version: 1, repos: { [REPO]: { staging: { checks: [first], pendingAudit: owed } } } }));
    save(rec());
    expect(smokeLines()).toHaveLength(1);
  });
});

describe("expiry and the cap across environments, and an audit line of a newer version", () => {
  const old = (): QueuedCheck => queued({ at: new Date(START - 2 * 86_400_000).toISOString() });

  it("drops the expired entries of another environment, so they do not block this one", () => {
    const expired = Array.from({ length: MAX_QUEUE_REPO }, () => old());
    writeFileSync(environmentChecksPath(), JSON.stringify({ version: 1, repos: { [REPO]: { qa: { checks: [], queued: expired } } } }));
    const fresh = queued();
    withAuthLock(() => queueCheckLocked(REPO, "staging", fresh, START));
    expect(allQueued(readChecks()).map((x) => x.q.sourceId)).toEqual([fresh.sourceId]);
    expect(rawFile().repos[REPO]?.qa).toEqual({ checks: [] }); // the expired list is gone; the entry stays
  });

  it("keeps an unreadable queued entry of another environment, and still counts it", () => {
    const unreadable = { source: "deploy", sourceId: "not-a-uuid" };
    writeFileSync(environmentChecksPath(), JSON.stringify({ version: 1, repos: { [REPO]: { qa: { checks: [], queued: [unreadable] } } } }));
    const list = Array.from({ length: MAX_QUEUE_REPO - 2 }, () => queued());
    writeFileSync(environmentChecksPath(), JSON.stringify({ version: 1, repos: { [REPO]: { qa: { checks: [], queued: [unreadable] }, staging: { checks: [], queued: list } } } }));
    expect(() => withAuthLock(() => queueCheckLocked(REPO, "staging", queued(), START))).not.toThrow();
    expect(rawFile().repos[REPO]?.qa?.queued).toEqual([unreadable]);
    // one more is over the cap: the unreadable entry counts
    expect(() => withAuthLock(() => queueCheckLocked(REPO, "staging", queued(), START))).toThrow();
  });

  it("refuses to save over an audit line of a newer version, and changes nothing", () => {
    const r = rec({ workflow: { file: "smoke.yml", state: "queued", startedAt: at(0), runId: 9 }, state: "running" });
    const newer = { op: randomUUID(), by: USER, target: REPO, detail: "x", result: "ok", extra: "newer field" };
    const text = JSON.stringify({ version: 1, repos: { [REPO]: { staging: { checks: [r], pendingAudit: newer } } } });
    writeFileSync(environmentChecksPath(), text);
    expect(() => save(rec())).toThrow();
    expect(() => withAuthLock(() => queueCheckLocked(REPO, "staging", queued(), START))).toThrow();
    expect(fileText()).toBe(text);
    expect(smokeLines()).toEqual([]);
  });
});

describe("a broken file", () => {
  it("throws on read and on save, changes nothing, and shows nothing", () => {
    writeFileSync(environmentChecksPath(), "{ broken");
    expect(() => readChecks()).toThrow();
    expect(() => save(rec())).toThrow();
    expect(fileText()).toBe("{ broken");
    expect(smokeOf(REPO, randomUUID())).toBeUndefined();
  });

  it("does not replace an entry it cannot read", () => {
    const text = JSON.stringify({ version: 1, repos: { [REPO]: { staging: { checks: "from a newer version" } } } });
    writeFileSync(environmentChecksPath(), text);
    expect(() => save(rec())).toThrow();
    expect(fileText()).toBe(text);
  });
});

describe("smokeFinder (#1934)", () => {
  const B = "b".repeat(40);

  it("gives the newest deploy check of the commit, in any case of environment and sha", () => {
    save(rec({ state: "failed", failing: "/old" }));
    save(rec({ state: "failed", failing: "/health" }));
    const view = smokeFinder().deploy("ACME/app", "staging", A.toUpperCase());
    expect(view?.failing).toBe("/health");
    expect(view).not.toHaveProperty("by");
  });

  it("gives nothing for another commit, another repository, another environment or a preview record", () => {
    save(rec({ source: "preview" }));
    save(rec({ commit: B }));
    const f = smokeFinder();
    expect(f.deploy(REPO, "Staging", A)).toBeUndefined();
    expect(f.deploy("other/app", "Staging", B)).toBeUndefined();
    expect(f.deploy(REPO, "Prod", B)).toBeUndefined();
    expect(f.deploy(REPO, "Staging", B)?.commit).toBe(B);
  });

  it("keeps the proof of a commit after newer checks of another commit", () => {
    save(rec({ state: "failed", failing: "/health" }));
    for (let i = 0; i < 3; i++) save(rec({ commit: B, state: "passed" }));
    const f = smokeFinder();
    expect(f.deploy(REPO, "Staging", A)?.failing).toBe("/health");
    expect(f.deploy(REPO, "Staging", B)?.state).toBe("passed");
  });

  it("gives nothing for a broken file and does not throw", () => {
    writeFileSync(environmentChecksPath(), "{ broken");
    const f = smokeFinder();
    expect(f.deploy(REPO, "Staging", A)).toBeUndefined();
    expect(f.preview(REPO, randomUUID())).toBeUndefined();
  });

  it("reads the file once for many lookups", () => {
    save(rec({ state: "failed", failing: "/health" }));
    const f = smokeFinder();
    expect(f.deploy(REPO, "Staging", A)?.state).toBe("failed");
    writeFileSync(environmentChecksPath(), "{ broken");
    expect(f.deploy(REPO, "Staging", A)?.state).toBe("failed");
  });

  it("finds a preview check by the id of its record, not by commit", () => {
    const first = randomUUID();
    const second = randomUUID();
    save(rec({ source: "preview", sourceId: first, state: "failed", failing: "/old" }));
    const f1 = smokeFinder();
    expect(f1.preview(REPO, first)?.failing).toBe("/old");
    expect(f1.preview(REPO, second)).toBeUndefined();
    save(rec({ source: "preview", sourceId: second, state: "passed" }));
    const f2 = smokeFinder();
    expect(f2.preview(REPO, second)?.state).toBe("passed");
    expect(f2.preview(REPO, first)?.state).toBe("failed");
  });

  it("removes query strings and fragments from every address, and cuts a reason", () => {
    save(rec({
      state: "failed",
      address: "https://example.invalid/app?access_token=fake-value",
      failing: "/health?key=fake-value",
      reason: "no answer from https://example.invalid/x?key=fake-value",
      paths: [{ path: "/health?key=fake-value", url: "https://example.invalid/health?key=fake-value#frag", status: 500, ms: 4 }],
      workflow: {
        file: "smoke.yml", state: "failed", startedAt: at(0), url: "https://github.com/acme/app/actions/runs/1?token=fake-value",
        artifacts: [{ id: 1, name: "report", bytes: 3, url: "https://github.com/acme/app/actions/runs/1/artifacts/1#x" }],
      },
    }));
    const text = JSON.stringify(smokeFinder().deploy(REPO, "Staging", A));
    expect(text).not.toContain("fake-value");
    expect(text).not.toContain("#frag");
    expect(text).toContain("https://example.invalid/health");
    expect(text).toContain("no answer from https://example.invalid/x");
  });

  it("cuts a query or fragment that holds commas and spaces, to its end", () => {
    save(rec({
      state: "failed",
      address: "https://example.invalid/?x=1,token=fake-value,more",
      failing: "/health?x=1, token=fake-value",
      paths: [{ path: "/a#b,c=fake-value d", url: "https://example.invalid/a?x=1,token=fake-value#frag,key=fake-value", status: 500, ms: 4 }],
      workflow: {
        file: "smoke.yml", state: "failed", startedAt: at(0), url: "https://github.com/acme/app/actions/runs/1?x=1,token=fake-value",
        artifacts: [{ id: 1, name: "report", bytes: 3, url: "https://github.com/acme/app/artifacts/1#a,key=fake-value" }],
      },
    }));
    const view = smokeFinder().deploy(REPO, "Staging", A);
    const text = JSON.stringify(view);
    expect(text).not.toContain("fake-value");
    expect(view?.address).toBe("https://example.invalid/");
    expect(view?.failing).toBe("/health");
    expect(view?.paths[0]).toMatchObject({ path: "/a", url: "https://example.invalid/a" });
    expect(view?.workflow?.url).toBe("https://github.com/acme/app/actions/runs/1");
    expect(view?.workflow?.artifacts[0]?.url).toBe("https://github.com/acme/app/artifacts/1");
  });
});
