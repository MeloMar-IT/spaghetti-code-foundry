import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Engine, Scope } from "../src/engine/execute.js";
import {
  MAX_SECURITY_REQUESTS, securityChannelStep, securityStepEnv, startSecurityChannel, workspaceRunEntries, workspaceRunNames,
} from "../src/engine/security-requests.js";
import type { Flow } from "../src/flow/schema.js";
import {
  findingsContent, INGEST_BATCH, parseSecurityRequest, readStoreFile, ruleKey, runEntryOf, SECURITY_REQUEST_BYTES_MAX, serveSecurityRequest,
  updateStoreFileAsync, type RunEntry, type SecurityRequest, type SecurityRequestContext, type SecurityStore,
} from "../src/security-learn.js";

// The channel of the security-learning steps of a sandboxed run (#1987): the strict parser, the store work for the run's own workspace,
// the lock with its deadline and signal, the batched walk of the runs, and the channel loop with a fake engine. No sandbox, no flow run.
const REPO = "github.com/acme/app";
const KEY = ruleKey("fk", "fx/r") as string;
const KEY2 = ruleKey("fk", "fx/other") as string;
const PR = "https://example.invalid/acme/app/pull/1";

let root: string;
let n = 0;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "scf-security-requests-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
const fresh = (): string => {
  const dir = join(root, `case${++n}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

describe("parseSecurityRequest", () => {
  const valid: SecurityRequest[] = [
    { op: "ingest" },
    { op: "claim", section: [KEY] },
    { op: "release" },
    { op: "tries", keys: [KEY, KEY2] },
    { op: "finish", dropped: [KEY], refused: [], refusedCounts: true, committed: [KEY2] },
    { op: "own-claims" },
    { op: "list" },
    { op: "settle", branch: "security-rules/r1", exists: true },
    { op: "settle", branch: "security-rules/r1", exists: false, pr: PR },
    { op: "pushed" },
    { op: "done", pr: PR },
  ];
  it("reads every operation as it was sent", () => {
    for (const r of valid) expect(parseSecurityRequest(JSON.parse(JSON.stringify(r)))).toEqual(r);
  });

  it("refuses what is not exactly a request", () => {
    const bad: unknown[] = [
      null, [], "list", 4, {}, { op: 1 }, { op: "nope" }, { op: "__proto__" },
      { op: "list", runsDir: "/x" },
      { op: "ingest", repo: "x" },
      { op: "claim" },
      { op: "claim", section: "x" },
      { op: "claim", section: Array.from({ length: 51 }, (_, i) => ruleKey("t", `r${i}`)) },
      { op: "tries", keys: Array.from({ length: 11 }, (_, i) => ruleKey("t", `r${i}`)) },
      { op: "tries", keys: ["../../etc/passwd"] },
      { op: "tries", keys: ["/etc/passwd"] },
      { op: "tries", keys: [KEY, KEY] },
      { op: "tries", keys: [1] },
      { op: "finish", dropped: [], refused: [], refusedCounts: "yes", committed: [] },
      { op: "finish", dropped: [], refused: [], committed: [] },
      { op: "settle", branch: "security-rules/../x", exists: true },
      { op: "settle", branch: "other/x", exists: true },
      { op: "settle", branch: "security-rules/-x", exists: true },
      { op: "settle", branch: "security-rules/r1", exists: "1" },
      { op: "settle", branch: "security-rules/r1", exists: true, pr: "http://example.invalid/x" },
      { op: "settle", branch: "security-rules/r1", exists: true, pr: "https://example.invalid/a b" },
      { op: "settle", branch: "security-rules/r1", exists: true, pr: `https://example.invalid/${"a".repeat(270)}` },
      { op: "done" },
      { op: "done", pr: "/etc/passwd" },
    ];
    for (const b of bad) expect(parseSecurityRequest(b), JSON.stringify(b)).toHaveProperty("invalid");
  });
});

// ── the store work ──

const entry = (id: string, key = KEY, status = "succeeded"): RunEntry => ({
  runId: id,
  status,
  findings: findingsContent({ run: id, repo: REPO, story: `issue:${id}`, rules: [{ key, sample: "bad thing" }] }),
});

/** The context of a run `r1`; `batches` lists the size of every batch of runs that was read. */
function contextOf(dir: string, entries: RunEntry[], over: Partial<SecurityRequestContext> = {}, batches: number[] = []): SecurityRequestContext {
  return {
    storeFile: join(dir, "security-rules.json"),
    repo: REPO,
    runId: "r1",
    threshold: 3,
    names: () => entries.map((e) => e.runId),
    runEntries: async (names) => {
      batches.push(names.length);
      return entries.filter((e) => names.includes(e.runId));
    },
    now: () => "2026-01-01T00:00:00.000Z",
    nowMs: () => Date.parse("2026-01-01T00:00:00.000Z"),
    ...over,
  };
}
const storeOf = (dir: string): SecurityStore => {
  const s = readStoreFile(join(dir, "security-rules.json"));
  if (s === "broken") throw new Error("broken");
  return s;
};
const three = [entry("a1"), entry("a2"), entry("a3")];

describe("serveSecurityRequest", () => {
  it("claims the due rule for the run of the context, and a repeated claim returns the same rules and changes nothing", async () => {
    const dir = fresh();
    const c = contextOf(dir, three);
    const first = await serveSecurityRequest({ op: "claim", section: [] }, c);
    expect(first).toMatchObject({ ok: true, result: [{ key: KEY, stories: 3 }] });
    expect(storeOf(dir).repos[REPO]?.rules[KEY]).toMatchObject({ state: "claimed", run: "r1", branch: "security-rules/r1" });
    const before = readFileSync(join(dir, "security-rules.json"), "utf8");
    const again = await serveSecurityRequest({ op: "claim", section: [] }, c);
    expect(again).toEqual(first);
    expect(readFileSync(join(dir, "security-rules.json"), "utf8")).toBe(before);
  });

  it("leaves a rule in the section unclaimed, and claims nothing below the threshold", async () => {
    const dir = fresh();
    expect(await serveSecurityRequest({ op: "claim", section: [KEY] }, contextOf(dir, three))).toEqual({ ok: true, result: [] });
    const low = fresh();
    expect(await serveSecurityRequest({ op: "claim", section: [] }, contextOf(low, three.slice(0, 2)))).toEqual({ ok: true, result: [] });
  });

  it("settles only the claims of its own run: release, tries and finish leave another run's claim alone", async () => {
    const dir = fresh();
    await serveSecurityRequest({ op: "claim", section: [] }, contextOf(dir, three));
    const other = contextOf(dir, [], { runId: "r2" });
    for (const r of [{ op: "release" }, { op: "tries", keys: [KEY] }, { op: "finish", dropped: [KEY], refused: [], refusedCounts: true, committed: [] }] as SecurityRequest[]) {
      expect(await serveSecurityRequest(r, other)).toMatchObject({ ok: true });
      expect(storeOf(dir).repos[REPO]?.rules[KEY]).toMatchObject({ state: "claimed", run: "r1", tries: 0 });
    }
    expect(await serveSecurityRequest({ op: "own-claims" }, other)).toEqual({ ok: true, result: [] });
    expect(await serveSecurityRequest({ op: "own-claims" }, contextOf(dir, []))).toEqual({ ok: true, result: [KEY] });
    expect(await serveSecurityRequest({ op: "list" }, other)).toEqual({ ok: true, result: ["security-rules/r1"] });
    expect(await serveSecurityRequest({ op: "release" }, contextOf(dir, []))).toMatchObject({ ok: true });
    expect(storeOf(dir).repos[REPO]?.rules[KEY]?.state).toBeUndefined();
  });

  it("marks only the own branch pushed and done", async () => {
    const dir = fresh();
    await serveSecurityRequest({ op: "claim", section: [] }, contextOf(dir, three));
    await serveSecurityRequest({ op: "pushed" }, contextOf(dir, [], { runId: "r2" }));
    await serveSecurityRequest({ op: "done", pr: PR }, contextOf(dir, [], { runId: "r2" }));
    expect(storeOf(dir).repos[REPO]?.rules[KEY]).toMatchObject({ state: "claimed" });
    await serveSecurityRequest({ op: "pushed" }, contextOf(dir, []));
    expect(storeOf(dir).repos[REPO]?.rules[KEY]).toMatchObject({ state: "pushed" });
    await serveSecurityRequest({ op: "done", pr: PR }, contextOf(dir, []));
    expect(storeOf(dir).repos[REPO]?.rules[KEY]).toMatchObject({ state: "done", pr: PR });
  });

  it("settles a branch that is not pending as keep, with no change and never open-pr", async () => {
    const dir = fresh();
    await serveSecurityRequest({ op: "claim", section: [] }, contextOf(dir, three));
    const before = readFileSync(join(dir, "security-rules.json"), "utf8");
    const late = contextOf(dir, [], { runId: "r2", nowMs: () => Date.parse("2027-01-01T00:00:00.000Z") });
    for (const r of [
      { op: "settle", branch: "security-rules/unknown", exists: true },
      { op: "settle", branch: "security-rules/unknown", exists: false, pr: PR },
    ] as SecurityRequest[]) expect(await serveSecurityRequest(r, late)).toEqual({ ok: true, result: { action: "keep", keys: [] } });
    expect(readFileSync(join(dir, "security-rules.json"), "utf8")).toBe(before);
  });

  it("never changes another run's claims, whatever facts a forged settle gives; only the run's own branch is settled", async () => {
    const dir = fresh();
    await serveSecurityRequest({ op: "claim", section: [] }, contextOf(dir, three));
    const before = readFileSync(join(dir, "security-rules.json"), "utf8");
    const late = contextOf(dir, [], { runId: "r2", nowMs: () => Date.parse("2027-01-01T00:00:00.000Z") });
    const forged: SecurityRequest[] = [
      { op: "settle", branch: "security-rules/r1", exists: false },
      { op: "settle", branch: "security-rules/r1", exists: true },
      { op: "settle", branch: "security-rules/r1", exists: false, pr: PR },
      { op: "settle", branch: "security-rules/r1", exists: true, pr: PR },
    ];
    for (const r of forged) expect(await serveSecurityRequest(r, late)).toEqual({ ok: true, result: { action: "keep", keys: [] } });
    expect(readFileSync(join(dir, "security-rules.json"), "utf8")).toBe(before);
    // the run's own branch is settled from its own facts (a claim older than the young window)
    const own = contextOf(dir, [], { nowMs: () => Date.parse("2027-01-01T00:00:00.000Z") });
    expect(await serveSecurityRequest({ op: "settle", branch: "security-rules/r1", exists: true }, own)).toEqual({ ok: true, result: { action: "open-pr", keys: [KEY] } });
    expect(storeOf(dir).repos[REPO]?.rules[KEY]?.state).toBe("pushed");
    expect(await serveSecurityRequest({ op: "settle", branch: "security-rules/r1", exists: true, pr: PR }, own)).toMatchObject({ ok: true, result: { action: "done" } });
    expect(storeOf(dir).repos[REPO]?.rules[KEY]).toMatchObject({ state: "done", pr: PR });
  });

  it("answers broken for a store it cannot read, and leaves the file as it was", async () => {
    const dir = fresh();
    writeFileSync(join(dir, "security-rules.json"), "{ not json");
    for (const r of [{ op: "release" }, { op: "list" }, { op: "claim", section: [] }] as SecurityRequest[]) {
      expect(await serveSecurityRequest(r, contextOf(dir, three))).toEqual({ ok: false, why: "broken" });
    }
    expect(readFileSync(join(dir, "security-rules.json"), "utf8")).toBe("{ not json");
  });

  it("changes nothing for a run id that cannot be a branch name", async () => {
    const dir = fresh();
    expect(await serveSecurityRequest({ op: "claim", section: [] }, contextOf(dir, three, { runId: "../x" }))).toEqual({ ok: false, why: "write" });
    expect(existsSync(join(dir, "security-rules.json"))).toBe(false);
  });
});

describe("the batched count of the runs", () => {
  it("counts 45 runs in three locked store changes, and an abort between batches keeps the committed ones", async () => {
    const dir = fresh();
    const many = Array.from({ length: 45 }, (_, i) => entry(`b${String(i).padStart(2, "0")}`, KEY));
    const batches: number[] = [];
    expect(await serveSecurityRequest({ op: "ingest" }, contextOf(dir, many, {}, batches))).toEqual({ ok: true, result: { counted: 45 } });
    expect(batches).toEqual([INGEST_BATCH, INGEST_BATCH, 5]);
    expect(storeOf(dir).repos[REPO]?.rules[KEY]?.stories).toHaveLength(45);

    const cut = fresh();
    const ac = new AbortController();
    let calls = 0;
    const second = contextOf(cut, many, {
      signal: ac.signal,
      runEntries: async (names) => {
        if (++calls === 2) ac.abort();
        return many.filter((e) => names.includes(e.runId));
      },
    });
    expect(await serveSecurityRequest({ op: "ingest" }, second)).toEqual({ ok: false, why: "timeout" });
    expect(calls).toBe(2);
    // the first batch stays counted; the second was not written
    expect(storeOf(cut).repos[REPO]?.rules[KEY]?.stories).toHaveLength(INGEST_BATCH);
  });
});

describe("updateStoreFileAsync", () => {
  const same = (s: SecurityStore) => ({ store: s, result: 1 });
  const hold = (file: string): void => {
    mkdirSync(`${file}.lock`);
    writeFileSync(join(`${file}.lock`, "owner"), JSON.stringify({ token: "held", pid: process.pid }));
  };
  const leftovers = (dir: string): string[] => readdirSync(dir).filter((f) => f.includes(".new-"));

  it("gives locked after its tries when a live owner keeps the lock, and removes its contender folder", async () => {
    const dir = fresh();
    const file = join(dir, "s.json");
    hold(file);
    expect(await updateStoreFileAsync(file, same, { attempts: 3, waitMs: 1 })).toEqual({ ok: false, why: "locked" });
    expect(leftovers(dir)).toEqual([]);
    // the live owner keeps its lock
    expect(existsSync(`${file}.lock`)).toBe(true);
  });

  it("gives locked at once when the signal aborts during a wait, and removes its contender folder", async () => {
    const dir = fresh();
    const file = join(dir, "s.json");
    hold(file);
    const ac = new AbortController();
    // the first try fails and the wait starts before this call returns, so the abort ends that wait without any timer
    const pending = updateStoreFileAsync(file, same, { attempts: 100_000, waitMs: 60_000, signal: ac.signal });
    ac.abort();
    expect(await pending).toEqual({ ok: false, why: "locked" });
    expect(leftovers(dir)).toEqual([]);
    expect(await updateStoreFileAsync(file, same, { signal: ac.signal })).toEqual({ ok: false, why: "locked" });
  });

  it("writes nothing when the signal aborts before the rename, and releases the lock", async () => {
    const dir = fresh();
    const file = join(dir, "s.json");
    const ac = new AbortController();
    const r = await updateStoreFileAsync(
      file,
      (s) => {
        ac.abort();
        return { store: { ...s, ingested: ["x"] }, result: 1 };
      },
      { signal: ac.signal },
    );
    expect(r).toEqual({ ok: false, why: "locked" });
    expect(existsSync(file)).toBe(false);
    expect(existsSync(`${file}.lock`)).toBe(false);
    expect(await updateStoreFileAsync(file, same)).toEqual({ ok: true, result: 1 });
  });
});

// ── the runs of the workspace ──

describe("the runs of the workspace", () => {
  it("reads findings through readInside: a link out of the runs folder gives no findings, a running run none, the own run is skipped", async () => {
    const dir = fresh();
    const runs = join(dir, "runs");
    const put = (id: string, status: string, findings = true): void => {
      mkdirSync(join(runs, id, "security-learn"), { recursive: true });
      writeFileSync(join(runs, id, "run.json"), JSON.stringify({ status }));
      if (findings) writeFileSync(join(runs, id, "security-learn", "findings.json"), entry(id).findings);
    };
    put("ok", "succeeded");
    put("going", "running");
    put("linked", "succeeded", false);
    writeFileSync(join(dir, "outside.json"), entry("linked").findings);
    symlinkSync(join(dir, "outside.json"), join(runs, "linked", "security-learn", "findings.json"));
    put("own", "succeeded");
    expect(workspaceRunNames(runs, "own")).toEqual(["going", "linked", "ok"]);
    const got = await workspaceRunEntries(runs, ["going", "linked", "ok"]);
    expect(got.map((e) => [e.runId, e.status, e.findings !== ""])).toEqual([
      ["going", "running", false],
      ["linked", "succeeded", false],
      ["ok", "succeeded", true],
    ]);
    expect(workspaceRunNames(join(dir, "missing"), "own")).toEqual([]);
  });

  it("reads status and findings of one run through a reader, and a broken run.json is an empty status", () => {
    const files: Record<string, string> = { "a/run.json": '{"status":"failed"}', "a/security-learn/findings.json": "F", "b/run.json": "{" };
    const read = (rel: string): string => files[rel] ?? "";
    expect(runEntryOf("a", read)).toEqual({ runId: "a", status: "failed", findings: "F" });
    expect(runEntryOf("b", read)).toEqual({ runId: "b", status: "", findings: "" });
  });
});

// ── the gate and the folder ──

describe("securityChannelStep", () => {
  const flow = { name: "release-daily" } as unknown as Flow;
  const shell = (id: string) => ({ id, type: "shell" as const });
  it("is true only for the three ids, at depth 0, of a shell step of the shipped release-daily", () => {
    const yes = { isShipped: () => true };
    for (const id of ["security_learn_reconcile", "security_learn", "security_learn_pr"]) expect(securityChannelStep(shell(id), 0, flow, yes)).toBe(true);
    expect(securityChannelStep(shell("changes"), 0, flow, yes)).toBe(false);
    expect(securityChannelStep(shell("security_learn"), 1, flow, yes)).toBe(false);
    expect(securityChannelStep({ id: "security_learn", type: "claude" }, 0, flow, yes)).toBe(false);
    expect(securityChannelStep(shell("security_learn"), 0, { name: "mine" } as unknown as Flow, yes)).toBe(false);
    expect(securityChannelStep(shell("security_learn"), 0, flow, { isShipped: () => false })).toBe(false);
    expect(securityChannelStep(shell("security_learn"), 0, flow, { isShipped: () => { throw new Error("x"); } })).toBe(false);
  });
});

describe("securityStepEnv", () => {
  it("makes a fresh folder of mode 0700 for every call, and throws when the parent is a file", () => {
    const runDir = fresh();
    const engine = { summary: { runDir } } as unknown as Pick<Engine, "summary">;
    const a = securityStepEnv(engine);
    const b = securityStepEnv(engine);
    expect(a.own).toMatch(/security-requests[\\/][0-9a-f]{16}$/);
    expect(a.env.FACTORY_SECURITY_LEARN_REQUESTS).toBe(a.own);
    expect(b.own).not.toBe(a.own);
    const other = fresh();
    writeFileSync(join(other, "security-requests"), "x");
    expect(() => securityStepEnv({ summary: { runDir: other } } as unknown as Pick<Engine, "summary">)).toThrow();
  });
});

// ── the channel ──

describe("startSecurityChannel", () => {
  let stop: (() => Promise<string | undefined>) | undefined;
  afterEach(async () => {
    await stop?.();
    stop = undefined;
  });
  const setup = () => {
    const data = fresh();
    const runDir = join(data, "runs", "r1");
    mkdirSync(runDir, { recursive: true });
    const logs: string[] = [];
    const engine = { summary: { runDir, runId: "r1" }, signal: undefined, log: (l: string) => void logs.push(l) } as unknown as Engine;
    const scope = { ctx: { vars: { github_repo: "acme/app", security_learn_stories: "3" } } } as unknown as Scope;
    const { own } = securityStepEnv(engine);
    const channel = startSecurityChannel({ engine, scope, own, pollMs: 5, stopMs: 2000 });
    stop = () => channel.stop();
    let id = 0;
    const send = async (request: string): Promise<{ outcome: string; output: string }> => {
      const name = (++id).toString(16).padStart(16, "0");
      writeFileSync(join(own, `${name}.req.json`), request);
      const res = join(own, `${name}.res.json`);
      for (let i = 0; i < 2000 && !existsSync(res); i++) await new Promise((r) => setTimeout(r, 5));
      return JSON.parse(readFileSync(res, "utf8")) as { outcome: string; output: string };
    };
    return { data, runDir, send, channel, logs, own };
  };

  it("answers a request with the store work of the run's own workspace, and refuses what is not a request", async () => {
    const { data, runDir, send } = setup();
    // three finished stories of the same workspace
    for (const id of ["s1", "s2", "s3"]) {
      mkdirSync(join(data, "runs", id, "security-learn"), { recursive: true });
      writeFileSync(join(data, "runs", id, "run.json"), '{"status":"succeeded"}');
      writeFileSync(join(data, "runs", id, "security-learn", "findings.json"), entry(id).findings);
    }
    const claimed = await send(JSON.stringify({ op: "claim", section: [] }));
    expect(claimed.outcome).toBe("done");
    expect(JSON.parse(claimed.output)).toMatchObject({ ok: true, result: [{ key: KEY, stories: 3 }] });
    const store = readStoreFile(join(data, "security-rules.json"));
    expect(store === "broken" ? undefined : store.repos[REPO]?.rules[KEY]).toMatchObject({ state: "claimed", run: "r1" });
    expect(existsSync(join(runDir, "security-rules.json"))).toBe(false);
    expect(JSON.parse((await send(JSON.stringify({ op: "list" }))).output)).toEqual({ ok: true, result: ["security-rules/r1"] });
    for (const bad of ['{"op":"list","path":"/x"}', "not json", '{"op":"nope"}']) expect((await send(bad)).outcome).toBe("refused");
  });

  it("refuses a request over 16 KiB, and stops after more than 100 requests with a problem", async () => {
    const { send, channel } = setup();
    const big = await send(`{"op":"list","pad":"${"x".repeat(SECURITY_REQUEST_BYTES_MAX)}"}`);
    expect(big).toMatchObject({ outcome: "refused" });
    expect(big.output).toContain("16 KiB");
    // one request is used already
    for (let i = 0; i < MAX_SECURITY_REQUESTS - 1; i++) expect((await send('{"op":"list"}')).outcome).toBe("done");
    expect((await send('{"op":"list"}')).outcome).toBe("refused");
    stop = undefined;
    expect(await channel.stop()).toContain("more than 100 requests");
  });
});
