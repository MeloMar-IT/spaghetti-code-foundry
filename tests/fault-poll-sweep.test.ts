import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { StoreError, dataHome } from "../src/auth/store.js";
import { addCredential } from "../src/credentials/store.js";
import { disposeFaultSources, faultSourceFor, readFaultSource, supplyFaultSource, type FaultReport } from "../src/fault-sources/contract.js";
import { FaultsFullError, sourceFingerprint } from "../src/product-faults/model.js";
import { pollStateFile, readPollState, type PollMark } from "../src/product-faults/poll-state.js";
import { recordSourceFault, SourceDetailsError, sourcesFile } from "../src/product-faults/source-store.js";
import { productFaultsFile, readProductFaults, RedactionUnavailableError } from "../src/product-faults/store.js";
import { ConfigSchema } from "../src/config.js";
import { faultPollTargets, runFaultPolls, startFaultPollSweep, type FaultPollDeps, type FaultPollTarget, type PollTrack } from "../src/server/fault-poll-sweep.js";
import { createSentrySource, issueAnswer } from "../plugins/sentry/sentry-plugin.mjs";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";
import { FAKE_SENTRY_ORG, FAKE_SENTRY_PROJECT, fakeSentryApi, sentryIssue } from "./fixtures/fake-sentry.js";

// The fault poll sweep (#2038): the real store in the test data folder and the real Sentry plugin code with a fake issues API (an injected
// fetch). The decisions are small unit cases: no server, no network, no fixed waits.

const TOKEN = "placeholder-sentry-auth-token-0001";
const OWNER = "owner-poll";
const CLOCK0 = Date.parse("2026-12-01T12:00:00.000Z");
const REPO = "acme/shop";
const EVERY = 5 * 60_000;
const SETTINGS = { organization: FAKE_SENTRY_ORG, project: FAKE_SENTRY_PROJECT };
const TARGET: FaultPollTarget = { repo: REPO, source: "sentry", credential: "sentry-token", settings: SETTINGS, everyMs: EVERY };
const iso = (ms: number) => new Date(ms).toISOString();
const issueAt = (i: number, ms: number, over: Record<string, unknown> = {}) =>
  // `ms` is an offset from the clock: the issues fall inside the first window (from the start minus 10 minutes, up to now)
  sentryIssue({ id: String(1000 + i), shortId: `WEB-${i}`, permalink: `https://example.invalid/organizations/${FAKE_SENTRY_ORG}/issues/${1000 + i}/`, firstSeen: iso(ms - 600_000), ...over });
const idOf = (i: number) => sourceFingerprint(REPO, "sentry", String(1000 + i));

let dir: string;
let kc: FakeKeychain;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "fault-poll-sweep-"));
  kc = fakeKeychain();
});
afterAll(() => {
  kc.remove();
  rmSync(dir, { recursive: true, force: true });
});
/** The files of this feature in the test data folder, removed before and after each case. */
const clean = () => {
  for (const f of readdirSync(dataHome())) if (f.startsWith("product-faults") || f.startsWith("product-fault-polls")) rmSync(join(dataHome(), f), { force: true });
};
beforeEach(clean);
afterEach(() => {
  disposeFaultSources(OWNER);
  clean();
});

interface Rig {
  logs: string[];
  clock: { now: number };
  issues: Record<string, unknown>[];
  api: ReturnType<typeof fakeSentryApi>;
  opts: { status?: number; hang?: boolean };
  paused: { on: boolean };
  tracks: Map<string, PollTrack>;
  deps: FaultPollDeps;
  /** One look, then the clock moves past the interval. */
  run: (signal?: AbortSignal) => Promise<number>;
}

/** The real Sentry plugin code supplied as a fault source, a fake issues API under it and the real store. `over` changes the deps. */
function rig(over: Partial<FaultPollDeps> = {}, issues: Record<string, unknown>[] = []): Rig {
  const logs: string[] = [];
  const clock = { now: CLOCK0 };
  const opts: { status?: number; hang?: boolean } = {};
  const paused = { on: false };
  const optionsOfApi = { token: TOKEN, issues, get status() { return opts.status; }, get hang() { return opts.hang; } };
  const api = fakeSentryApi(optionsOfApi);
  const read = readFaultSource(createSentrySource({ fetch: api.fetch as typeof fetch }));
  if ("problem" in read) throw new Error(read.problem);
  supplyFaultSource({ owner: OWNER, plugin: "sentry-plugin.mjs", source: read.source, report: (r) => void logs.push(`reported: ${r}`) });
  const tracks = new Map<string, PollTrack>();
  const deps: FaultPollDeps = {
    targets: () => [TARGET],
    handle: faultSourceFor,
    token: () => TOKEN,
    paused: () => paused.on,
    log: (m) => void logs.push(m),
    now: () => clock.now,
    ...over,
  };
  const run = async (signal?: AbortSignal) => {
    const n = await runFaultPolls(deps, tracks, signal);
    clock.now += EVERY;
    return n;
  };
  return { logs, clock, issues, api, opts, paused, tracks, deps, run };
}

const stored = () => readProductFaults().file.faults;
const mark = (): PollMark | undefined => readPollState().marks.get(REPO);
const fileTexts = () => [productFaultsFile(), sourcesFile(productFaultsFile()), pollStateFile()].map((f) => (existsSync(f) ? readFileSync(f, "utf8") : ""));

describe("faultPollTargets", () => {
  it("lists only the repositories that set poll_minutes", () => {
    const fs = { source: "sentry", webhook_secret: "a", credential: "b" };
    const r = ConfigSchema.safeParse({ product_signals: { repositories: { "acme/a": { fault_source: { ...fs, poll_minutes: 5, owner: "x@example.invalid" } }, "acme/b": { fault_source: fs }, "acme/c": {} } } });
    if (!r.success) throw new Error(r.error.message);
    expect(faultPollTargets(r.data.product_signals)).toEqual([
      { repo: "acme/a", source: "sentry", credential: "b", owner: "x@example.invalid", settings: {}, everyMs: 300_000 },
    ]);
  });
});

describe("polling", () => {
  it("records each new issue once, polls again only after poll_minutes, and keeps a cursor", async () => {
    const r = rig({}, [issueAt(1, CLOCK0 + 1000), issueAt(2, CLOCK0 + 2000)]);
    expect(await r.run()).toBe(1);
    expect(stored().map((f) => f.id).sort()).toEqual([idOf(1), idOf(2)].sort());
    expect(stored().every((f) => f.count === 1)).toBe(true);
    expect(mark()).toMatchObject({ source: "sentry", started: iso(CLOCK0) });
    expect(mark()!.cursor).toBeTypeOf("string");
    expect(r.logs).toContain("product-signals: polling the fault source sentry of acme/shop: 2 new faults");
    // the clock has moved one interval: due. A look before that does nothing.
    r.clock.now -= EVERY;
    r.clock.now += EVERY - 1;
    expect(await runFaultPolls(r.deps, r.tracks)).toBe(0);
    r.clock.now += 1;
    expect(await runFaultPolls(r.deps, r.tracks)).toBe(1);
    expect(stored()).toHaveLength(2);
    expect(stored().every((f) => f.count === 1)).toBe(true);
  });
  it("gives one record for a webhooked and a polled issue, in either order", async () => {
    const r = rig({}, [issueAt(1, CLOCK0 + 1000), issueAt(2, CLOCK0 + 2000)]);
    // webhook first for issue 1
    const a = issueAnswer(issueAt(1, CLOCK0 + 1000), FAKE_SENTRY_ORG, FAKE_SENTRY_PROJECT);
    if (a.kind !== "fault") throw new Error("expected a fault");
    expect(recordSourceFault({ repo: REPO, source: "sentry", report: a.fault, now: new Date(CLOCK0) }).created).toBe(true);
    await r.run();
    expect(stored()).toHaveLength(2);
    expect(stored().find((f) => f.id === idOf(1))!.count).toBe(1);
    // poll first for issue 2, then the webhook of the same issue
    const b = issueAnswer(issueAt(2, CLOCK0 + 2000), FAKE_SENTRY_ORG, FAKE_SENTRY_PROJECT);
    if (b.kind !== "fault") throw new Error("expected a fault");
    const again = recordSourceFault({ repo: REPO, source: "sentry", report: b.fault, now: new Date(CLOCK0 + 5000) });
    expect(again.created).toBe(false);
    expect(again.fault.count).toBe(1);
    expect(stored()).toHaveLength(2);
  });
  it("goes on from the saved cursor after a restart: the first request asks from the cursor minus 10 minutes, nothing is duplicated", async () => {
    const r = rig({}, [issueAt(1, CLOCK0 + 60_000)]);
    await r.run();
    const saved = JSON.parse(mark()!.cursor!) as { since: string };
    // the window was read up to its top, which was the time of the first poll
    expect(saved.since).toBe(iso(CLOCK0));
    const before = r.api.calls.length;
    r.tracks.clear(); // a restart: new in-memory state, same data folder
    await r.run();
    const first = new URL(r.api.calls[before]!.url).searchParams.get("query");
    expect(first).toContain(`firstSeen:>=${iso(CLOCK0 - 600_000).slice(0, 19)}`);
    expect(stored()).toHaveLength(1);
    expect(stored()[0]!.count).toBe(1);
  });
  it("starts a retry after a failed first poll, more than ten minutes later, from the boundary saved before it", async () => {
    const r = rig({}, [issueAt(1, CLOCK0 + 60_000)]);
    r.opts.status = 500;
    await r.run();
    expect(mark()).toEqual({ source: "sentry", started: iso(CLOCK0), at: iso(CLOCK0) });
    expect(stored()).toHaveLength(0);
    r.tracks.clear(); // a restart, half an hour later
    r.clock.now += 30 * 60_000;
    r.opts.status = undefined;
    await r.run();
    const query = new URL(r.api.calls.at(-1)!.url).searchParams.get("query");
    expect(query).toContain(`firstSeen:>=${iso(CLOCK0 - 600_000).slice(0, 19)}`);
    expect(stored().map((f) => f.id)).toEqual([idOf(1)]);
    expect(mark()!.started).toBe(iso(CLOCK0));
  });
  it("reads more than 500 new issues in successive polls with none skipped and no duplicates, across a restart", async () => {
    const issues = Array.from({ length: 520 }, (_, i) => issueAt(i, CLOCK0 + 1000 + i * 1000));
    const recorded: string[] = [];
    const r = rig({ record: (_repo, _source, report) => (recorded.push(report.key), Promise.resolve({ created: true })) }, issues);
    expect(await r.run()).toBe(1);
    expect(recorded).toHaveLength(500);
    expect(JSON.parse(mark()!.cursor!)).toHaveProperty("page");
    r.tracks.clear(); // a restart between the batches
    expect(await r.run()).toBe(1);
    expect(new Set(recorded).size).toBe(520);
    expect(JSON.parse(mark()!.cursor!)).not.toHaveProperty("page");
  });
  it("polls again at the next look, not after the interval, while more is left", async () => {
    const issues = Array.from({ length: 510 }, (_, i) => issueAt(i, CLOCK0 + 1000 + i * 1000));
    const r = rig({ record: () => Promise.resolve({ created: true }) }, issues);
    expect(await runFaultPolls(r.deps, r.tracks)).toBe(1);
    expect(await runFaultPolls(r.deps, r.tracks)).toBe(1);
    expect(await runFaultPolls(r.deps, r.tracks)).toBe(0);
  });
  it("ignores the mark of another source", async () => {
    const r = rig({}, [issueAt(1, CLOCK0 + 1000)]);
    await r.run();
    expect(mark()!.source).toBe("sentry");
    disposeFaultSources(OWNER);
    const old = { source: "other", cursor: JSON.stringify({ since: iso(CLOCK0 + 9_000_000) }), started: iso(CLOCK0 - 1_000_000), at: iso(CLOCK0) } satisfies PollMark;
    const saves: PollMark[] = [];
    const r2 = rig({ state: { read: () => ({ marks: new Map([[REPO, old]]), broken: false, partial: false }), save: (_repo, m) => void saves.push(m) } }, []);
    await r2.run();
    expect(saves[0]).toMatchObject({ source: "sentry", started: iso(CLOCK0) });
    expect(saves[0]!.cursor).toBeUndefined();
  });
});

describe("failures", () => {
  const failures: [string, Error, string][] = [
    ["a busy lock", new StoreError("locked", "x.lock", "is locked"), "the fault record is busy"],
    ["a full record", new FaultsFullError("full"), "the fault record is full"],
    ["redaction that is down", new RedactionUnavailableError("down"), "nothing was written"],
    ["details that were not saved", new SourceDetailsError(), "the details of a fault were not saved"],
  ];
  it.each(failures)("keeps the cursor when %s, and records the issues at the next poll", async (_what, error, text) => {
    let fail = true;
    const recorded: string[] = [];
    const r = rig(
      { record: (_repo, _source, report) => (fail ? Promise.reject(error) : (recorded.push(report.key), Promise.resolve({ created: true }))) },
      [issueAt(1, CLOCK0 + 1000), issueAt(2, CLOCK0 + 2000)],
    );
    await r.run();
    expect(mark()!.cursor).toBeUndefined();
    expect(recorded).toEqual([]);
    expect(r.logs.filter((l) => l.includes(text))).toHaveLength(1);
    await r.run(); // the same reason is not told again in a row
    expect(r.logs.filter((l) => l.includes(text))).toHaveLength(1);
    fail = false;
    await r.run();
    expect(recorded).toEqual(["1001", "1002"]);
    expect(mark()!.cursor).toBeTypeOf("string");
    // told again once it worked and failed anew
    fail = true;
    // a new issue: its firstSeen is after the top of the last completed window (the window starts there)
    r.issues.push(issueAt(3, CLOCK0 + 3 * EVERY + 600_000));
    await r.run();
    expect(r.logs.filter((l) => l.includes(text))).toHaveLength(2);
  });
  it("stops at the first failed record: the ones before it are kept and the cursor stays", async () => {
    const real: string[] = [];
    const r = rig(
      { record: (_repo, _source, report) => (report.key === "1002" ? Promise.reject(new FaultsFullError("full")) : (real.push(report.key), Promise.resolve({ created: true }))) },
      [issueAt(1, CLOCK0 + 1000), issueAt(2, CLOCK0 + 2000), issueAt(3, CLOCK0 + 3000)],
    );
    await r.run();
    expect(real).toEqual(["1001"]);
    expect(mark()!.cursor).toBeUndefined();
  });
  it("logs a failed save once, keeps the faults and repeats the poll", async () => {
    const saves: PollMark[] = [];
    let failFrom = 1;
    const r = rig(
      {
        state: {
          read: () => ({ marks: new Map(saves.slice(0, 1).map((m) => [REPO, m])), broken: false, partial: false }),
          save: (_repo, m) => {
            if (saves.length >= failFrom) throw new Error("disk full");
            saves.push(m);
          },
        },
      },
      [issueAt(1, CLOCK0 + 1000)],
    );
    await r.run();
    await r.run();
    expect(saves).toHaveLength(1); // only the boundary was saved
    expect(r.logs.filter((l) => l.includes("cannot be saved"))).toHaveLength(1);
    expect(stored().map((f) => f.id)).toEqual([idOf(1)]);
    failFrom = 5;
    await r.run();
    expect(saves[1]!.cursor).toBeTypeOf("string");
    expect(stored()).toHaveLength(1);
  });
  it("does not poll and says why when the poll file cannot be read or written", async () => {
    const r = rig({ state: { read: () => { throw new Error("EIO"); }, save: () => {} } }, [issueAt(1, CLOCK0 + 1000)]);
    await r.run();
    expect(r.api.calls).toHaveLength(0);
    const w = rig({ state: { read: () => ({ marks: new Map(), broken: false, partial: false }), save: () => { throw new Error("EROFS"); } } }, [issueAt(1, CLOCK0 + 1000)]);
    await w.run();
    expect(w.api.calls).toHaveLength(0);
    expect(r.logs.some((l) => l.includes("poll file cannot be read"))).toBe(true);
    expect(w.logs.some((l) => l.includes("poll file cannot be written"))).toBe(true);
  });
  it("tells no handle, no poll, no token, a refused token and bad settings once in a row each, and again after a success", async () => {
    const r = rig({ handle: () => undefined });
    await r.run();
    await r.run();
    expect(r.logs.filter((l) => l.includes("not supplied by a plugin"))).toHaveLength(1);
    r.deps.handle = () => Object.freeze({ name: "sentry", plugin: "p", webhook: () => Promise.reject(new Error("x")), poll: undefined });
    await r.run();
    await r.run();
    expect(r.logs.filter((l) => l.includes("does not poll"))).toHaveLength(1);
    r.deps.handle = faultSourceFor;
    r.deps.token = () => undefined;
    await r.run();
    await r.run();
    expect(r.logs.filter((l) => l.includes("no token is stored"))).toHaveLength(1);
    r.deps.token = () => "another-token";
    await r.run();
    await r.run();
    expect(r.logs.filter((l) => l.includes("refused the token"))).toHaveLength(1);
    r.deps.token = () => TOKEN;
    r.deps.targets = () => [{ ...TARGET, settings: { organization: "Bad Org", project: "x" } }];
    await r.run();
    await r.run();
    expect(r.logs.filter((l) => l.includes("settings of the source are not usable"))).toHaveLength(1);
    // a good poll resets the reason, so the next refusal is told again
    r.deps.targets = () => [TARGET];
    await r.run();
    r.deps.token = () => "another-token";
    await r.run();
    expect(r.logs.filter((l) => l.includes("refused the token"))).toHaveLength(2);
  });
});

describe("pause and stop", () => {
  it("writes nothing when the repository is paused during the poll", async () => {
    const r = rig({}, [issueAt(1, CLOCK0 + 1000)]);
    const inner = r.api.fetch;
    r.api.fetch = ((u: string, i?: RequestInit) => ((r.paused.on = true), inner(u, i))) as typeof inner;
    // the source holds the first fetch it was built with: build a new rig whose fetch pauses
    disposeFaultSources(OWNER);
    const read = readFaultSource(createSentrySource({ fetch: r.api.fetch as typeof fetch }));
    if ("problem" in read) throw new Error(read.problem);
    supplyFaultSource({ owner: OWNER, plugin: "sentry-plugin.mjs", source: read.source, report: () => {} });
    await r.run();
    expect(r.api.calls).toHaveLength(1);
    expect(stored()).toHaveLength(0);
    expect(mark()!.cursor).toBeUndefined();
  });
  it("does nothing when off, and does not even read a token", async () => {
    const token = vi.fn(() => TOKEN);
    const r = rig({ off: () => true, token }, [issueAt(1, CLOCK0 + 1000)]);
    expect(await r.run()).toBe(0);
    expect(token).not.toHaveBeenCalled();
    expect(existsSync(pollStateFile())).toBe(false);
  });
  it("aborts the fetch when stopped during a poll, and writes nothing afterwards", async () => {
    const r = rig({}, [issueAt(1, CLOCK0 + 1000)]);
    r.opts.hang = true;
    const controller = new AbortController();
    const done = runFaultPolls(r.deps, r.tracks, controller.signal);
    await vi.waitFor(() => expect(r.api.calls).toHaveLength(1));
    expect(r.api.calls[0]!.signal!.aborted).toBe(false);
    controller.abort();
    expect(await done).toBe(1);
    expect(r.api.calls[0]!.signal!.aborted).toBe(true);
    expect(stored()).toHaveLength(0);
    expect(mark()!.cursor).toBeUndefined();
    // a stop is not a failure: nothing is told
    expect(r.logs.filter((l) => l.startsWith("!"))).toEqual([]);
  });
  it("the timer polls once at the start, and stop() aborts the poll that is out", async () => {
    const r = rig({}, [issueAt(1, CLOCK0 + 1000)]);
    r.opts.hang = true;
    const sweep = startFaultPollSweep(r.deps, 3_600_000);
    await vi.waitFor(() => expect(r.api.calls).toHaveLength(1));
    sweep.stop();
    expect(r.api.calls[0]!.signal!.aborted).toBe(true);
    await sweep.kick(); // a stopped sweep does nothing
    expect(r.api.calls).toHaveLength(1);
    await vi.waitFor(() => expect(mark()).toBeDefined());
    expect(mark()!.cursor).toBeUndefined();
    expect(stored()).toHaveLength(0);
  });
});

describe("the token", () => {
  const tokenCredential = () => addCredential({ userId: randomUUID(), type: "token", name: "sentry-token", secret: TOKEN }, { ownerOk: () => true });

  it("never reaches a log line or a file, also when the plugin throws an error that holds it", async () => {
    tokenCredential();
    const read = readFaultSource({
      name: "leaky",
      webhook: () => ({ kind: "ignored" }),
      poll: (req: { token: string }) => {
        throw new Error(`the call with ${req.token} failed`);
      },
    });
    if ("problem" in read) throw new Error(read.problem);
    const logs: string[] = [];
    supplyFaultSource({ owner: OWNER, plugin: "leaky.mjs", source: read.source, report: (m) => void logs.push(m) });
    const r = rig({ targets: () => [{ ...TARGET, source: "leaky" }], log: (m) => void logs.push(m), handle: faultSourceFor });
    await r.run();
    expect(logs.some((l) => l.includes("the poll failed"))).toBe(true);
    expect(JSON.stringify(logs)).not.toContain(TOKEN);
    expect(fileTexts().join("\n")).not.toContain(TOKEN);
  });
  it("is hidden when the issue text holds it", async () => {
    tokenCredential();
    const r = rig({}, [issueAt(1, CLOCK0 + 1000, { title: `fails with ${TOKEN}`, culprit: `auth ${TOKEN}`, metadata: { type: "Err", value: TOKEN, filename: "a.js", function: "f" } })]);
    await r.run();
    expect(stored()).toHaveLength(1);
    expect(fileTexts().join("\n")).not.toContain(TOKEN);
    expect(JSON.stringify(r.logs)).not.toContain(TOKEN);
  });
  it("is not given to a plugin that answers a cursor that holds a stored secret: the cursor is not saved", async () => {
    tokenCredential();
    const read = readFaultSource({
      name: "cursed",
      webhook: () => ({ kind: "ignored" }),
      poll: (req: { token: string }) => ({ kind: "reports", faults: [] as FaultReport[], cursor: `c-${req.token}` }),
    });
    if ("problem" in read) throw new Error(read.problem);
    supplyFaultSource({ owner: OWNER, plugin: "cursed.mjs", source: read.source, report: () => {} });
    const r = rig({ targets: () => [{ ...TARGET, source: "cursed" }] });
    await r.run();
    expect(mark()!.cursor).toBeUndefined();
    expect(r.logs.some((l) => l.includes("cursor holds a secret"))).toBe(true);
    expect(JSON.stringify(r.logs)).not.toContain(TOKEN);
    expect(fileTexts().join("\n")).not.toContain(TOKEN);
  });
});
