import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { gh } from "../src/github.js";
import type { Finding } from "../src/monitor/findings.js";
import {
  ChannelResolver, NoteChecker, RUN_WELL_MS, candidates, ghChannel, loadChannelRecord, noteName, observe, observeFiles, parseNoteName,
  saveChannelRecord, type ChannelRecord, type Observation,
} from "../src/self-update-channel.js";
import type { UpdateState } from "../src/self-update-state.js";
import { fakeChannelGh } from "./helpers/self-update.js";

vi.mock("../src/github.js", () => ({ gh: vi.fn(async () => "true\n") }));

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const T0 = Date.parse("2026-01-01T00:00:00Z");
const iso = (t: number) => new Date(t).toISOString();
const EMPTY: ChannelRecord = { pending: [], done: [] };
const updated = (to = A): UpdateState => ({ updated: { from: C, to, at: iso(T0) } });
const finding = (over: Partial<Finding> = {}) => ({ about: "foundry", detector: "step-latency-p95", firstSeen: iso(T0 + 1000), ...over }) as Finding;

/** One look, one minute after the last, with a fresh monitor. */
function look(r: ChannelRecord, over: Partial<Observation> = {}): ChannelRecord {
  const now = over.now ?? T0 + 60_000;
  return observe(r, {
    commit: A, state: updated(), findings: { findings: [], broken: false }, brokenSince: false, monitorOkAt: new Date(now), elapsedMs: 60_000, now,
    early: true, startedAt: T0, ...over,
  });
}
const almost = (r = look(EMPTY, { elapsedMs: 0 })): ChannelRecord => ({ ...r, trial: { ...r.trial!, ranMs: RUN_WELL_MS - 60_000 } });
const verdicts = (r: ChannelRecord) => r.pending.map((p) => [p.commit, p.verdict]);

describe("note names and channel config", () => {
  it("reads names, and a bad note always wins", () => {
    expect(parseNoteName(noteName(A, "bad"))).toEqual({ commit: A, verdict: "bad" });
    expect(parseNoteName("note-abc-good.json")).toBeUndefined();
    expect(candidates([C, B, A], [noteName(A, "good"), noteName(B, "good"), noteName(B, "bad")])).toEqual([A]);
  });

  it("takes early and stable, refuses others, and needs none", () => {
    const parse = (channel?: string) => ConfigSchema.parse({ self_update: { enabled: true, repo: "acme/foundry", ...(channel ? { channel } : {}) } }).self_update.channel;
    expect([parse("early"), parse("stable"), parse()]).toEqual(["early", "stable", undefined]);
    expect(() => parse("beta")).toThrow();
  });
});

describe("which channel", () => {
  const cfg = { enabled: true, repo: "acme/foundry" };

  it("takes the set channel without asking", async () => {
    const canPush = vi.fn(async () => true);
    const r = new ChannelResolver(fakeChannelGh({ canPush }));
    expect((await r.resolve({ ...cfg, channel: "stable" })).channel).toBe("stable");
    expect(canPush).not.toHaveBeenCalled();
  });

  it("is early only for a login that can push, and keeps the answer", async () => {
    for (const [push, channel] of [[true, "early"], [false, "stable"]] as const) {
      const canPush = vi.fn(async () => push);
      const r = new ChannelResolver(fakeChannelGh({ canPush }));
      expect((await r.resolve(cfg)).channel).toBe(channel);
      expect((await r.resolve(cfg)).channel).toBe(channel);
      expect(canPush).toHaveBeenCalledTimes(1);
    }
  });

  it("is stable after an error, and asks again after an hour", async () => {
    let now = T0;
    const canPush = vi.fn<() => Promise<boolean>>().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(true);
    const r = new ChannelResolver(fakeChannelGh({ canPush }), () => now);
    expect((await r.resolve(cfg)).channel).toBe("stable");
    now += 3_599_000;
    expect((await r.resolve(cfg)).channel).toBe("stable");
    expect(canPush).toHaveBeenCalledTimes(1);
    now += 2000;
    expect((await r.resolve(cfg)).channel).toBe("early");
  });
});

describe("judging a commit", () => {
  it("is good after 24 hours of running time", () => {
    let r = look(EMPTY, { elapsedMs: 0 });
    for (let i = 1; i <= RUN_WELL_MS / 60_000; i++) r = look(r, { now: T0 + i * 60_000 });
    expect(verdicts(r)).toEqual([[A, "good"]]);
    expect(r.trial).toBeUndefined();
    expect(verdicts(look(r))).toEqual([[A, "good"]]);
  });

  it("does not count downtime or sleep, and keeps the time over a restart", () => {
    let r = almost();
    r = look(r, { elapsedMs: 25 * 3_600_000, now: T0 + 25 * 3_600_000 });
    r = look(r, { elapsedMs: 0 });
    expect(r.pending).toEqual([]);
    expect(r.trial!.ranMs).toBe(RUN_WELL_MS - 60_000);
    expect(verdicts(look(r))).toEqual([[A, "good"]]);
  });

  it("counts nothing without a fresh monitor", () => {
    for (const monitorOkAt of [undefined, new Date(T0 - 31 * 60_000)]) {
      expect(look(almost(), { monitorOkAt }).trial!.ranMs).toBe(RUN_WELL_MS - 60_000);
    }
  });

  it("starts a trial for the running commit even when no update installed it (fresh or manual install)", () => {
    const r = observe(EMPTY, { commit: A, state: {}, findings: { findings: [], broken: false }, brokenSince: false, monitorOkAt: new Date(T0), elapsedMs: 0, now: T0, early: true, startedAt: T0 });
    expect(r.trial).toMatchObject({ commit: A, ranMs: 0 });
    expect(look(r, { state: {} }).trial!.ranMs).toBe(60_000);
  });

  it("counts no time and keeps no trial on a stable install", () => {
    expect(look(EMPTY, { early: false }).trial).toBeUndefined();
    expect(look(almost(), { early: false }).trial).toBeUndefined();
  });

  it("starts from zero when a stable install becomes early", () => {
    const stable = look(almost(), { early: false });
    const early = look(stable, { elapsedMs: 60_000 });
    expect(early.pending).toEqual([]);
    expect(early.trial!.ranMs).toBe(60_000);
  });

  it("drops the trial of a replaced commit", () => {
    const r = look(almost(), { commit: B, state: updated(B) });
    expect(r.pending).toEqual([]);
    expect(r.trial).toMatchObject({ commit: B, ranMs: 60_000 });
  });

  it("is bad at once for a service-level finding about the Foundry that opened during the trial", () => {
    for (const detector of ["policy-service-failure", "evidence-finalization", "step-latency-p95"]) {
      const r = look(look(EMPTY), { findings: { findings: [finding({ detector })], broken: false } });
      expect(verdicts(r), detector).toEqual([[A, "bad"]]);
      // the verdict stays when the finding is gone (reopened or evicted)
      expect(verdicts(look(r))).toEqual([[A, "bad"]]);
    }
    for (const other of [finding({ firstSeen: iso(T0 - 1000) }), finding({ about: "project" }), finding({ detector: "self-update" })]) {
      expect(look(look(EMPTY), { findings: { findings: [other], broken: false } }).pending).toEqual([]);
    }
  });

  it("never ends good when the findings could not be read, but can end bad", () => {
    for (const over of [{ findings: { findings: [], broken: true } }, { brokenSince: true }]) {
      const blind = look(almost(), over);
      const later = look(blind);
      expect(later.pending).toEqual([]);
      expect(later.trial!.blind).toBe(true);
      expect(verdicts(look(later, { findings: { findings: [finding()], broken: false } }))).toEqual([[A, "bad"]]);
    }
  });

  it("marks a rollback bad on any commit, keeps it, and removes a pending good", () => {
    const failed = (stage: "apply" | "start" | "test"): UpdateState => ({ failed: { commit: B, stage, at: iso(T0) } });
    for (const stage of ["apply", "start"] as const) {
      const r = look(EMPTY, { state: failed(stage) });
      expect(verdicts(r)).toEqual([[B, "bad"]]);
      expect(verdicts(look(r, { state: {} }))).toEqual([[B, "bad"]]);
    }
    expect(look(EMPTY, { state: failed("test") }).pending).toEqual([]);
    const good: ChannelRecord = { pending: [{ commit: B, verdict: "good", why: "ran_well", tries: 0 }], done: [] };
    expect(verdicts(look(good, { state: failed("start") }))).toEqual([[B, "bad"]]);
  });
});

describe("the record on disk", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "scf-ch-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("survives a reload, reads a broken file as empty, and sees a newer .broken copy of the findings", () => {
    const file = join(dir, "self-update-channel.json");
    const findingsFile = join(dir, "monitor-findings.json");
    writeFileSync(file, "{ nope");
    expect(loadChannelRecord(file)).toEqual(EMPTY);
    saveChannelRecord(EMPTY, file);
    writeFileSync(`${findingsFile}.broken`, "x");
    const now = Date.now() - 60_000;
    observeFiles({ file, findingsFile, commit: A, state: { updated: { from: C, to: A, at: iso(now) } }, elapsedMs: 0, now, early: true });
    expect(loadChannelRecord(file).trial).toMatchObject({ commit: A, blind: true });
  });
});

describe("verifying notes", () => {
  it("reaches a fourth candidate on the next check, and retries a failed one after an hour", async () => {
    let now = T0;
    const ok = new Set(["d"]);
    const verifyGood = vi.fn(async (_r: string, c: string) => (ok.has(c) ? { ok: true as const } : { ok: false as const, why: "no" }));
    const n = new NoteChecker(fakeChannelGh({ verifyGood }), () => now);
    expect(await n.first("r", ["a", "b", "c", "d"])).toBeUndefined();
    expect(await n.first("r", ["a", "b", "c", "d"])).toBe("d");
    expect(verifyGood).toHaveBeenCalledTimes(4);
    ok.add("a");
    now += 3_600_001;
    expect(await n.first("r", ["a", "b", "c", "d"])).toBe("a");
  });

  it("makes no more calls in a round after one timed out", async () => {
    const verifyGood = vi.fn(async () => ({ ok: false as const, why: "timeout", timedOut: true }));
    expect(await new NoteChecker(fakeChannelGh({ verifyGood })).first("r", ["a", "b"])).toBeUndefined();
    expect(verifyGood).toHaveBeenCalledTimes(1);
  });

  it("looks at a long list of commits", () => {
    const list = Array.from({ length: 900 }, (_, i) => i.toString(16).padStart(40, "0"));
    expect(candidates(list, [noteName(list[800]!, "good")])).toEqual([list[800]]);
  });
});

describe("the gh calls", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "scf-gh-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const stub = (note: unknown, fail?: (args: string[]) => unknown) => {
    const calls: [string[], number][] = [];
    const api = ghChannel(async (args, t) => {
      calls.push([args, t]);
      const err = fail?.(args);
      if (err) throw err;
      if (args[1] === "download") writeFileSync(join(args.at(-1)!, args[6]!), JSON.stringify(note));
      if (args.at(-1) === ".permissions.push") return "false\n";
      if (args.at(-1) === ".sha") return `${A}\n`;
      if (args.at(-1) === "[.assets[].name]") return '["x"]';
      return "";
    }, dir);
    return { api, calls };
  };
  const good = { version: 1, repo: "Acme/Foundry", commit: A, verdict: "good" };

  it("uses argument arrays with a deadline, and removes the download", async () => {
    const t = stub(good);
    expect(await t.api.canPush("acme/foundry")).toBe(false);
    expect(await t.api.noteNames("acme/foundry")).toEqual(["x"]);
    expect(await t.api.verifyGood("acme/foundry", A)).toEqual({ ok: true });
    await t.api.dispatch("acme/foundry", A, "bad");
    expect(await t.api.resolveCommit("acme/foundry", "aaaaaaa")).toBe(A);
    await expect(t.api.resolveCommit("acme/foundry", "bbbbbbb")).rejects.toThrow();
    expect(t.calls.map(([, ms]) => ms)).toEqual([30_000, 30_000, 120_000, 120_000, 30_000, 30_000, 30_000]);
    expect(t.calls[3]![0]).toEqual(["attestation", "verify", expect.stringContaining(noteName(A, "good")), "--repo", "acme/foundry", "--signer-workflow", "acme/foundry/.github/workflows/release-note.yml"]);
    expect(t.calls[4]![0]).toEqual(["workflow", "run", "release-note.yml", "--repo", "acme/foundry", "--ref", "main", "-f", `commit=${A}`, "-f", "verdict=bad"]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses a note that names something else, a failed check and a timeout", async () => {
    for (const over of [{ commit: B }, { repo: "evil/foundry" }, { verdict: "bad" }, { version: 2 }]) {
      expect((await stub({ ...good, ...over }).api.verifyGood("acme/foundry", A)).ok).toBe(false);
    }
    const unsigned = stub(good, (a) => (a[0] === "attestation" ? new Error("no attestation") : undefined));
    expect(await unsigned.api.verifyGood("acme/foundry", A)).toEqual({ ok: false, why: "no attestation" });
    const slow = stub(good, () => Object.assign(new Error("killed"), { killed: true }));
    expect(await slow.api.verifyGood("acme/foundry", A)).toMatchObject({ ok: false, timedOut: true });
    await expect(slow.api.noteNames("acme/foundry")).rejects.toThrow("killed");
    expect(existsSync(dir) && readdirSync(dir)).toEqual([]);
  });

  it("reads a missing release as no notes", async () => {
    const t = stub(good, () => Object.assign(new Error("failed"), { stderr: "gh: Not Found (HTTP 404)" }));
    expect(await t.api.noteNames("acme/foundry")).toEqual([]);
  });

  it("passes the deadline as the timeout of gh", async () => {
    expect(await ghChannel().canPush("acme/foundry")).toBe(true);
    expect(gh).toHaveBeenCalledWith(["api", "repos/acme/foundry", "--jq", ".permissions.push"], undefined, 30_000);
  });
});
