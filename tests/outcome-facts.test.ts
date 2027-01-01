import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunSummary } from "../src/engine/state.js";
import type { EvidenceEvent } from "../src/evidence/schema.js";
import { EVIDENCE_EVENTS_FILE, EVIDENCE_INCOMPLETE_FILE, EVIDENCE_MANIFEST_FILE } from "../src/evidence/version.js";
import { readEvidenceEvents, SETTLE_MS } from "../src/monitor/slo-input.js";
import { OutcomeFactsCache, outcomeFactsOf, type OutcomeFacts } from "../src/outcome-facts.js";
import { computeOutcomes } from "../src/outcomes.js";

const T0 = Date.parse("2026-03-10T12:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const NOW = new Date(T0 + 100_000 + SETTLE_MS + 60_000);
const EV = { stream: true, read: true, manifest: false, incomplete: false };

let n = 0;
const ev = (type: string, sec: number, rest: object = {}, runId = "r1"): EvidenceEvent => ({ version: 3, id: `ev-${++n}`, seq: n, runId, time: at(sec), type, ...rest }) as unknown as EvidenceEvent;
const step = (id: string, type = "claude", visit = 1) => ({ id, visit, type });
const model = { agent: "claude", provider: "anthropic", model: "opus" };
const decide = (boundary: string, outcome: string, mode = "enforce", id = "p") => ev("policy.decided", 1, { decision: { policy: { id, version: "1" }, boundary, mode, outcome, reasonCode: "policy.no-rule-matched", version: 1, packSha256: "a".repeat(64), inputSha256: "b".repeat(64), evaluatedAt: at(1) }, step: step("a") });
const test = (suite: string, outcome: string, type = "step.completed") => ev(type, 2, { step: step("t"), durationMs: 1, artifacts: [], test: { suite, outcome } });
const run = (o: Partial<RunSummary> = {}): RunSummary =>
  ({ runId: "r1", flow: "f", flowDef: { steps: [{ id: "approve", type: "approval" }] }, task: "", vars: {}, repo: "", status: "succeeded", runDir: "/x", startedAt: at(0), finishedAt: at(100), totalCostUsd: 0, history: [], state: { next: null, steps: {}, visits: {} }, ...o }) as unknown as RunSummary;

beforeEach(() => {
  n = 0;
});

describe("outcomeFactsOf", () => {
  it("delivered needs a succeeded run and a push decision that is not a deny", () => {
    const f = (status: string, ...events: EvidenceEvent[]) => outcomeFactsOf(run({ status: status as RunSummary["status"] }), events, EV);
    const a = f("succeeded", decide("push", "allow"));
    expect([a.pushed, a.delivered]).toEqual([true, true]);
    const b = f("succeeded", decide("push", "deny"));
    expect([b.pushed, b.delivered]).toEqual([true, false]);
    const c = f("failed", decide("push", "allow"));
    expect([c.pushed, c.delivered]).toEqual([true, false]);
    const d = f("succeeded", decide("push", "deny"), decide("push", "allow"));
    expect([d.pushed, d.delivered]).toEqual([true, true]);
    const e = f("succeeded", decide("step.before", "allow"));
    expect([e.pushed, e.delivered]).toEqual([false, false]);
  });

  it("takes the first test that is not a baseline", () => {
    expect(outcomeFactsOf(run(), [test("baseline_tests", "passed"), test("run_tests", "failed", "step.failed"), test("later", "passed")], EV).firstTest).toBe("failed");
    expect(outcomeFactsOf(run(), [test("baseline_tests", "failed")], EV).firstTest).toBeUndefined();
    expect(outcomeFactsOf(run(), [test("build/pretest_tests", "failed"), test("unit", "passed")], EV).firstTest).toBe("passed");
  });

  it("counts policy denials and the denials of observed packs", () => {
    const denied = ev("step.denied", 3, { step: step("a"), denial: { kind: "policy", policy: { id: "p", version: "1" }, reasonCode: "x.y" } });
    const tool = ev("step.denied", 3, { step: step("a"), denial: { kind: "tool", tool: { name: "Bash" } } });
    const f = outcomeFactsOf(run(), [denied, tool, decide("step.before", "deny", "observe"), decide("step.before", "deny", "enforce")], EV);
    expect(f.policyBlocks).toBe(1);
    expect(f.observeDenies).toBe(1);
  });

  it("keeps every denial time, even past fifty, so a recent denial is never lost behind old ones", () => {
    const old = Array.from({ length: 60 }, (_, i) => decide("push", "deny", "enforce", `p${i}`) as unknown as { decision: Record<string, unknown> });
    const events = old.map((e, i) => ({ ...e, decision: { ...e.decision, evaluatedAt: at(i) } }) as unknown as EvidenceEvent);
    events.push({ ...events[0]!, decision: { ...events[0]!.decision, evaluatedAt: at(10_000) } } as unknown as EvidenceEvent);
    expect(outcomeFactsOf(run(), events, EV).policyBadAt).toHaveLength(61);
    expect(outcomeFactsOf(run(), events, EV).policyBadAt.at(-1)).toBe(at(10_000));
  });

  it("keeps the time of every deny and of every policy.unavailable or policy.invalid decision, and counts skipped lines", () => {
    const failed = (reasonCode: string, sec: number) => {
      const e = decide("step.before", "allow", "enforce") as unknown as { decision: Record<string, unknown> };
      return { ...e, decision: { ...e.decision, reasonCode, evaluatedAt: at(sec) } } as unknown as EvidenceEvent;
    };
    const deny = (mode: string, sec: number) => {
      const e = decide("push", "deny", mode) as unknown as { decision: Record<string, unknown> };
      return { ...e, decision: { ...e.decision, evaluatedAt: at(sec) } } as unknown as EvidenceEvent;
    };
    const f = outcomeFactsOf(run(), [decide("push", "allow"), deny("observe", 5), deny("enforce", 6), failed("policy.unavailable", 7), failed("policy.invalid", 8)], EV, 2);
    expect(f.policyBadAt).toEqual([at(5), at(6), at(7), at(8)]);
    expect(f.linesSkipped).toBe(2);
    const clean = outcomeFactsOf(run(), [decide("push", "allow")], EV);
    expect([clean.policyBadAt, clean.linesSkipped]).toEqual([[], 0]);
  });

  it("counts the lines of evidence.jsonl that cannot be read, and the ones that are too long", async () => {
    const dir = mkdtempSync(join(tmpdir(), "facts-skip-"));
    try {
      const good = JSON.stringify(decide("push", "allow"));
      writeFileSync(join(dir, EVIDENCE_EVENTS_FILE), [good, "{not json", "", `{"x":"${"a".repeat(2_000_000)}"}`, good].join("\n") + "\n");
      const stats = { skipped: 0 };
      const taken: unknown[] = [];
      expect(await readEvidenceEvents(dir, "r1", (e) => void taken.push(e), undefined, stats)).toBe("read");
      expect(stats.skipped).toBe(2);
      expect(taken.length).toBeLessThanOrEqual(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("counts a policy denial about the whole run, which has no step, and keeps the other facts", () => {
    const wide = ev("step.denied", 3, { denial: { kind: "policy", policy: { id: "p", version: "1" }, packSha256: "a".repeat(64), reasonCode: "x.y" } });
    const approved = ev("step.approved", 40, { step: step("approve", "approval"), by: {} });
    const f = outcomeFactsOf(run(), [ev("run.stopped", 10, { at: "approve" }), wide, approved], EV);
    expect(f.policyBlocks).toBe(1);
    expect(f.approvals.decided).toBe(1);
  });

  it("lists models and policies once, sorted", () => {
    const f = outcomeFactsOf(run(), [ev("step.routed", 1, { step: step("a"), model }), ev("step.completed", 2, { step: step("a"), model: { ...model, model: "haiku" }, durationMs: 1, artifacts: [] }), ev("step.routed", 3, { step: step("b"), model }), decide("push", "allow", "enforce", "q"), decide("push", "allow", "enforce", "p")], EV);
    expect(f.models).toEqual(["claude:anthropic:haiku", "claude:anthropic:opus"]);
    expect(f.policies).toEqual(["p@1", "q@1"]);
  });

  it("takes approvals and resumes from the events, and resumes from run.json without events", () => {
    const events = [ev("run.stopped", 10, { at: "approve" }), ev("run.resumed", 20, { from: "approve", by: {} }), ev("step.approved", 40, { step: step("approve", "approval"), by: {} })];
    const f = outcomeFactsOf(run({ resumes: 5 }), events, EV);
    expect(f.approvals).toEqual({ decided: 1, totalMs: 30_000, maxMs: 30_000 });
    expect(f.resumes).toBe(1);
    expect(outcomeFactsOf(run({ resumes: 5 }), [], EV).resumes).toBe(5);
    expect(outcomeFactsOf(run(), [ev("run.queued", 0)], EV).queuedAt).toBe(at(0));
  });

  describe("personResumes (#2139)", () => {
    const resumeEvents = () => [
      ev("run.started", 0), ev("run.stopped", 1, { at: "a" }), ev("run.resumed", 2, { from: "a", by: { kind: "system" }, healer: "rule" }),
      ev("run.stopped", 3, { at: "a" }), ev("run.resumed", 4, { from: "a", by: {}, healer: "owner" }), ev("run.resumed", 5, { from: "a", by: {} }), ev("run.completed", 6),
    ];

    it("counts only the resumes a rule did not make, when the stream holds every resume", () => {
      const f = outcomeFactsOf(run({ resumes: 3 }), resumeEvents(), EV);
      expect(f.personResumes).toBe(2);
      expect(f.unknownResumes).toBe(1); // the third resume has no recorded maker (#2169)
      expect(f.resumes).toBe(3);
    });

    it("leaves personResumes out when the stream may have lost a resume", () => {
      expect(outcomeFactsOf(run({ resumes: 3 }), resumeEvents(), EV, 1).personResumes).toBeUndefined();
      expect(outcomeFactsOf(run({ resumes: 3 }), resumeEvents(), { ...EV, incomplete: true }).personResumes).toBeUndefined();
      expect(outcomeFactsOf(run({ resumes: 4 }), resumeEvents(), EV).personResumes).toBeUndefined();
      expect(outcomeFactsOf(run({ resumes: 3 }), resumeEvents().slice(0, -1), EV).personResumes).toBeUndefined();
      expect(outcomeFactsOf(run({ resumes: 3 }), [], EV).personResumes).toBeUndefined();
      expect(outcomeFactsOf(run({ resumes: 3 }), resumeEvents(), EV, 1).unknownResumes).toBeUndefined();
    });

    it("a nonempty stream that lost its only resume leaves personResumes out", () => {
      const f = outcomeFactsOf(run({ resumes: 1 }), [ev("run.started", 0), ev("run.stopped", 1, { at: "a" }), ev("run.completed", 2)], EV);
      expect(f.personResumes).toBeUndefined();
      expect(f.resumes).toBe(0);
    });
  });

  it("does not throw on odd input", () => {
    expect(() => outcomeFactsOf(null as never, null as never, EV)).not.toThrow();
    expect(() => outcomeFactsOf(run(), [null, 3, { type: "policy.decided" }] as never, EV)).not.toThrow();
    expect(outcomeFactsOf(run(), "x" as never, EV).delivered).toBe(false);
  });
});

describe("files", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "outcome-facts-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const lines = (...events: EvidenceEvent[]) => `${events.map((e) => JSON.stringify(e)).join("\n")}\n`;
  const file = (d: string) => join(d, EVIDENCE_EVENTS_FILE);
  const folder = (name: string, content?: string): string => {
    const d = join(dir, name);
    mkdirSync(d, { recursive: true });
    if (content !== undefined) writeFileSync(file(d), content);
    return d;
  };

  describe("readEvidenceEvents", () => {
    const read = async (d: string, max?: number, runId = "r1") => {
      const got: EvidenceEvent[] = [];
      const status = await readEvidenceEvents(d, runId, (e) => void got.push(e), max);
      return { status, got };
    };

    it("tells a missing file, an empty file and a refused file apart", async () => {
      expect((await read(folder("none"))).status).toBe("missing");
      expect(await read(folder("empty", ""))).toEqual({ status: "read", got: [] });
      const link = folder("link");
      writeFileSync(join(dir, "real.jsonl"), lines(ev("run.queued", 0)));
      symlinkSync(join(dir, "real.jsonl"), file(link));
      expect((await read(link)).status).toBe("refused");
      const asDir = folder("asdir");
      mkdirSync(file(asDir));
      expect((await read(asDir)).status).toBe("refused");
      expect((await read(folder("big", lines(ev("run.queued", 0))), 10)).status).toBe("refused");
    });

    it("skips lines of another run and broken lines", async () => {
      const d = folder("mixed", `${lines(ev("run.queued", 0), ev("run.queued", 1, {}, "other"))}not json\n${JSON.stringify(ev("run.stopped", 2))}`);
      const r = await read(d);
      expect(r.status).toBe("read");
      expect(r.got.map((e) => e.type)).toEqual(["run.queued", "run.stopped"]);
    });

    const padded = (d: string) => {
      const pad = `${JSON.stringify(ev("run.stopped", 1, { at: "x".repeat(900) }))}\n`;
      writeFileSync(file(d), lines(ev("run.queued", 0)) + pad.repeat(400) + lines(ev("run.completed", 9)));
    };

    it("never reads past the size it checked, when the file grows", async () => {
      const d = folder("grow");
      padded(d);
      const got: string[] = [];
      let grown = false;
      const status = await readEvidenceEvents(d, "r1", (e) => {
        got.push(e.type);
        if (!grown) {
          grown = true;
          appendFileSync(file(d), lines(ev("run.failed", 10)));
        }
      });
      expect(status).toBe("read");
      expect(got[0]).toBe("run.queued");
      expect(got.at(-1)).toBe("run.completed");
      expect(got).not.toContain("run.failed");
    });

    it("reads the file it opened, when the path is replaced", async () => {
      const d = folder("swap");
      padded(d);
      const got: string[] = [];
      let swapped = false;
      await readEvidenceEvents(d, "r1", (e) => {
        got.push(e.type);
        if (!swapped) {
          swapped = true;
          writeFileSync(join(d, "new.jsonl"), lines(ev("run.failed", 10)));
          renameSync(join(d, "new.jsonl"), file(d));
        }
      });
      expect(got.at(-1)).toBe("run.completed");
      expect(got).not.toContain("run.failed");
    });
  });

  describe("OutcomeFactsCache", () => {
    const ended = (d: string, o: Partial<RunSummary> = {}) => run({ runDir: d, runId: "r1", ...o });
    const counting = () => {
      const c = { reads: 0 };
      const reader: typeof readEvidenceEvents = (d, id, take, max) => {
        c.reads++;
        return readEvidenceEvents(d, id, take, max);
      };
      return { c, reader };
    };
    const delivered = () => lines(ev("run.queued", 0), decide("push", "allow"));

    it("reads once per updatedAt, even when the file changes, and again for a new updatedAt", async () => {
      const d = folder("a", delivered());
      const { c, reader } = counting();
      const cache = new OutcomeFactsCache({ reader });
      const r = ended(d);
      const first = await cache.get(r, "u1", NOW);
      expect(first).toMatchObject({ delivered: true, evidence: { stream: true, read: true } });
      writeFileSync(file(d), lines(ev("run.queued", 0)));
      expect((await cache.get(r, "u1", NOW))?.delivered).toBe(true);
      expect(c.reads).toBe(1);
      expect((await cache.get(r, "u2", NOW))?.delivered).toBe(false);
      expect(c.reads).toBe(2);
    });

    it("reports the lines it could not read, so a missing decision is not taken for a clean run", async () => {
      const d = folder("skip", delivered() + "{broken\n");
      const facts = await new OutcomeFactsCache().get(ended(d), "u1", NOW);
      expect(facts).toMatchObject({ linesSkipped: 1, delivered: true, evidence: { read: true } });
    });

    it("shares one read between concurrent calls", async () => {
      const d = folder("b", delivered());
      const { c, reader } = counting();
      const cache = new OutcomeFactsCache({ reader });
      const [x, y] = await Promise.all([cache.get(ended(d), "u1", NOW), cache.get(ended(d), "u1", NOW)]);
      expect(c.reads).toBe(1);
      expect(x).toEqual(y);
    });

    it("keeps a read in progress when finished entries are evicted", async () => {
      const dirs = ["c1", "c2", "c3"].map((x) => folder(x, delivered()));
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let reads = 0;
      const reader: typeof readEvidenceEvents = async (d, id, take, max) => {
        reads++;
        if (d === dirs[0]) await gate;
        return readEvidenceEvents(d, id, take, max);
      };
      const cache = new OutcomeFactsCache({ reader, maxEntries: 2 });
      const a1 = cache.get(ended(dirs[0]!), "u", NOW);
      await cache.get(ended(dirs[1]!, { runId: "r1" }), "u", NOW);
      await cache.get(ended(dirs[2]!), "u", NOW);
      const a2 = cache.get(ended(dirs[0]!), "u", NOW);
      release();
      await Promise.all([a1, a2]);
      expect(reads).toBe(3);
    });

    it("reads nothing before the run has settled, has ended or has an updatedAt", async () => {
      const d = folder("d", delivered());
      const { c, reader } = counting();
      const cache = new OutcomeFactsCache({ reader });
      expect(await cache.get(ended(d), "u", new Date(T0 + 100_000 + SETTLE_MS - 1))).toBeUndefined();
      expect(await cache.get(ended(d), undefined, NOW)).toBeUndefined();
      expect(await cache.get(ended(d, { status: "running", finishedAt: undefined }), "u", NOW)).toBeUndefined();
      expect(await cache.get(null as never, "u", NOW)).toBeUndefined();
      expect(c.reads).toBe(0);
    });

    it("looks at the manifest and the incomplete marker on every call", async () => {
      const d = folder("e", delivered());
      const { c, reader } = counting();
      const cache = new OutcomeFactsCache({ reader });
      expect((await cache.get(ended(d), "u", NOW))?.evidence).toEqual({ stream: true, read: true, manifest: false, incomplete: false });
      writeFileSync(join(d, EVIDENCE_MANIFEST_FILE), "{}");
      expect((await cache.get(ended(d), "u", NOW))?.evidence.manifest).toBe(true);
      writeFileSync(join(d, EVIDENCE_INCOMPLETE_FILE), "");
      expect((await cache.get(ended(d), "u", NOW))?.evidence.incomplete).toBe(true);
      expect(c.reads).toBe(1);
    });

    it("with freshTtlMs, keeps the file check of a folder for that long and looks again after it", async () => {
      const d = folder("ttl", delivered());
      const cache = new OutcomeFactsCache({ freshTtlMs: 40 });
      expect((await cache.get(ended(d), "u", NOW))?.evidence.manifest).toBe(false);
      writeFileSync(join(d, EVIDENCE_MANIFEST_FILE), "{}");
      expect((await cache.get(ended(d), "u", NOW))?.evidence.manifest).toBe(false); // still the kept check
      await vi.waitFor(async () => expect((await cache.get(ended(d), "u", NOW))?.evidence.manifest).toBe(true), { timeout: 2000, interval: 20 });
    });

    it("keeps the check of a run that ended long ago for longer, until its updatedAt changes or the checks are forgotten", async () => {
      const d = folder("settled", delivered());
      // no freshTtlMs: a run that ended less than settledAfterMs ago is looked at on every call
      const ago = NOW.getTime() - (T0 + 100_000);
      const young = new OutcomeFactsCache({ settledTtlMs: 60_000, settledAfterMs: ago + 1 });
      const old = new OutcomeFactsCache({ settledTtlMs: 60_000, settledAfterMs: ago });
      const manifest = async (c: OutcomeFactsCache, updatedAt = "u") => (await c.get(ended(d), updatedAt, NOW))?.evidence.manifest;
      expect([await manifest(young), await manifest(old)]).toEqual([false, false]);
      writeFileSync(join(d, EVIDENCE_MANIFEST_FILE), "{}");
      expect([await manifest(young), await manifest(old)]).toEqual([true, false]);
      expect(await manifest(old, "u2")).toBe(true); // run.json was written again
      rmSync(join(d, EVIDENCE_MANIFEST_FILE));
      expect(await manifest(old, "u2")).toBe(true);
      old.forgetFileChecks();
      expect(await manifest(old, "u2")).toBe(false);
    });

    it("an unusable freshTtlMs means a look on every call", async () => {
      const d = folder("ttl0", delivered());
      for (const freshTtlMs of [0, -5, Number.NaN]) {
        const cache = new OutcomeFactsCache({ freshTtlMs });
        rmSync(join(d, EVIDENCE_MANIFEST_FILE), { force: true });
        expect((await cache.get(ended(d), "u", NOW))?.evidence.manifest).toBe(false);
        writeFileSync(join(d, EVIDENCE_MANIFEST_FILE), "{}");
        expect((await cache.get(ended(d), "u", NOW))?.evidence.manifest).toBe(true);
      }
    });

    it("tells a failed read from an empty stream", async () => {
      const asDir = folder("f1");
      mkdirSync(file(asDir));
      const cache = new OutcomeFactsCache();
      expect(await cache.get(ended(asDir), "u", NOW)).toMatchObject({ delivered: false, evidence: { stream: true, read: false } });
      expect((await cache.get(ended(folder("f2", "")), "u", NOW))?.evidence).toMatchObject({ stream: true, read: true });
      expect((await cache.get(ended(folder("f3")), "u", NOW))?.evidence).toMatchObject({ stream: false, read: false });
    });

    it("does not follow a link", async () => {
      writeFileSync(join(dir, "real.jsonl"), delivered());
      const d = folder("g");
      symlinkSync(join(dir, "real.jsonl"), file(d));
      expect(await new OutcomeFactsCache().get(ended(d), "u", NOW)).toMatchObject({ delivered: false, evidence: { stream: true, read: false } });
    });

    it("does not read a file over the size limit", async () => {
      const d = folder("h", delivered());
      expect((await new OutcomeFactsCache({ maxBytes: 10 }).get(ended(d), "u", NOW))?.evidence.read).toBe(false);
    });

    it("drops the events of a failed read and keeps the resumes of run.json", async () => {
      const d = folder("i", delivered());
      const reader: typeof readEvidenceEvents = async (_d, _id, take) => {
        take(ev("run.queued", 0));
        return "refused";
      };
      const facts = await new OutcomeFactsCache({ reader }).get(ended(d, { resumes: 2 }), "u", NOW);
      expect(facts).toMatchObject({ resumes: 2, evidence: { stream: true, read: false } });
      expect(facts?.queuedAt).toBeUndefined();
      const out = computeOutcomes([ended(d, { resumes: 2 })], new Map([["r1", facts as OutcomeFacts]]), { from: new Date(T0), to: new Date(T0 + 3_600_000), previousFrom: new Date(T0 - 3_600_000) });
      expect(out.measures.find((m) => m.id === "resume_count")?.value).toBe(2);
    });

    it("evicts the least recently used entry", async () => {
      const dirs = ["j1", "j2", "j3"].map((x) => folder(x, delivered()));
      const { c, reader } = counting();
      const cache = new OutcomeFactsCache({ reader, maxEntries: 2 });
      for (const d of dirs) await cache.get(ended(d), "u", NOW);
      expect(c.reads).toBe(3);
      await cache.get(ended(dirs[2]!), "u", NOW);
      expect(c.reads).toBe(3);
      await cache.get(ended(dirs[0]!), "u", NOW);
      expect(c.reads).toBe(4);
    });

    it("collects facts by run id", async () => {
      const d1 = folder("k1", delivered());
      const d2 = folder("k2", delivered());
      const runs = [ended(d1, { runId: "a" }), ended(d2, { runId: "b", status: "running", finishedAt: undefined }), null as never];
      const got = await new OutcomeFactsCache().collect(runs, new Map([[d1, "u"], [d2, "u"]]), NOW);
      expect([...got.keys()]).toEqual(["a"]);
    });

    describe("failed reads and deadlines (#1784)", () => {
      const clockAt = () => {
        const c = { now: 1_000_000 };
        return { c, clock: () => c.now };
      };

      it("reads again after the retry time with the same updatedAt, and waits 30 s, 60 s, 120 s, capped", async () => {
        const d = folder("retry", delivered());
        const { c: time, clock } = clockAt();
        let reads = 0;
        let failing = 3;
        const reader: typeof readEvidenceEvents = (dir, id, take, max) => {
          reads++;
          if (failing-- > 0) return Promise.resolve("refused");
          return readEvidenceEvents(dir, id, take, max);
        };
        const cache = new OutcomeFactsCache({ reader, clock, retryMaxMs: 100_000 });
        const r = ended(d);
        expect((await cache.get(r, "u", NOW))?.evidence.read).toBe(false);
        time.now += 29_999;
        await cache.get(r, "u", NOW);
        expect(reads).toBe(1);
        time.now += 1; // 30 s
        expect((await cache.get(r, "u", NOW))?.evidence.read).toBe(false);
        expect(reads).toBe(2);
        time.now += 59_999;
        await cache.get(r, "u", NOW);
        expect(reads).toBe(2);
        time.now += 1; // 60 s
        expect((await cache.get(r, "u", NOW))?.evidence.read).toBe(false);
        expect(reads).toBe(3);
        time.now += 99_999; // 120 s would be next, the cap is 100 s
        await cache.get(r, "u", NOW);
        expect(reads).toBe(3);
        time.now += 1;
        expect((await cache.get(r, "u", NOW))?.evidence.read).toBe(true);
        expect(reads).toBe(4);
        time.now += 10_000_000; // a success is kept for good
        await cache.get(r, "u", NOW);
        expect(reads).toBe(4);
      });

      it("reads a file that shows up after a missing one", async () => {
        const d = folder("late", delivered());
        rmSync(file(d));
        const { c: time, clock } = clockAt();
        const cache = new OutcomeFactsCache({ clock });
        const r = ended(d);
        expect((await cache.get(r, "u", NOW))?.evidence.stream).toBe(false);
        writeFileSync(file(d), delivered());
        time.now += 30_000;
        expect(await cache.get(r, "u", NOW)).toMatchObject({ delivered: true, evidence: { stream: true, read: true } });
      });

      // Only the deadline timers are faked: the reads themselves are real file reads, and setImmediate stays real.
      const fakeDeadlines = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

      it("stops a read that passes its deadline, frees the entry and starts no second read of the folder until it settles", async () => {
        fakeDeadlines();
        try {
          const d = folder("stall", delivered());
          const { c: time, clock } = clockAt();
          let release!: () => void;
          const gate = new Promise<void>((res) => (release = res));
          let reads = 0;
          let signal: AbortSignal | undefined;
          const reader: typeof readEvidenceEvents = async (dir, id, take, max, stats, sig) => {
            reads++;
            if (reads === 1) {
              signal = sig;
              await gate;
              return "refused";
            }
            return readEvidenceEvents(dir, id, take, max);
          };
          const cache = new OutcomeFactsCache({ reader, clock, readDeadlineMs: 20 });
          const r = ended(d);
          const both = Promise.all([cache.get(r, "u", NOW), cache.get(r, "u", NOW)]);
          await vi.advanceTimersByTimeAsync(20);
          const [x, y] = await both;
          expect(x).toMatchObject({ evidence: { stream: true, read: false } });
          expect(y).toEqual(x);
          expect(signal?.aborted).toBe(true);
          expect(reads).toBe(1);
          // the retry is due, and a new version arrives, but the first read has not settled
          time.now += 30_000;
          expect((await cache.get(r, "u", NOW))?.evidence.read).toBe(false);
          expect((await cache.get(r, "u2", NOW))?.evidence.read).toBe(false);
          expect(reads).toBe(1);
          release();
          await gate;
          await new Promise<void>((res) => setImmediate(res));
          expect((await cache.get(r, "u", NOW))?.evidence.read).toBe(true);
          expect(reads).toBe(2);
        } finally {
          vi.useRealTimers();
        }
      });

      it("returns unreadable facts when the file check of the folder stalls", async () => {
        fakeDeadlines();
        try {
          const d = folder("meta", delivered());
          // the reader answers at once, so only the file check is left on the deadline
          const cache = new OutcomeFactsCache({ reader: async () => "read", readDeadlineMs: 20 });
          (cache as unknown as { filesOf: () => Promise<never> }).filesOf = () => new Promise<never>(() => {});
          const got = cache.get(ended(d), "u", NOW);
          await vi.advanceTimersByTimeAsync(20);
          expect(await got).toMatchObject({ evidence: { stream: true, read: false, manifest: false } });
          // a second call does not start another stalled check
          expect((await cache.get(ended(d), "u", NOW))?.evidence.read).toBe(false);
        } finally {
          vi.useRealTimers();
        }
      });

      it("ignores a reader that fails after the deadline", async () => {
        fakeDeadlines();
        try {
          const d = folder("late-fail", delivered());
          let fail!: () => void;
          const gate = new Promise<void>((_, rej) => (fail = () => rej(new Error("late"))));
          const reader: typeof readEvidenceEvents = async () => {
            await gate;
            return "read";
          };
          const cache = new OutcomeFactsCache({ reader, readDeadlineMs: 20 });
          const got = cache.get(ended(d), "u", NOW);
          await vi.advanceTimersByTimeAsync(20);
          expect((await got)?.evidence.read).toBe(false);
          fail();
          await new Promise<void>((res) => setImmediate(res));
          expect((await cache.get(ended(d), "u", NOW))?.evidence.read).toBe(false);
        } finally {
          vi.useRealTimers();
        }
      });

      it("counts the rounds of a real evidence file, where a step was killed between its save and its end event", async () => {
        // history: implement and a fix_tests record saved without its end event; the run resumed from review_1 and completed
        const evs = [
          ev("run.queued", 0),
          ev("step.started", 1, { step: step("implement") }),
          ev("step.completed", 2, { step: step("implement"), durationMs: 1, artifacts: [] }),
          ev("step.started", 3, { step: step("fix_tests") }),
          ev("run.resumed", 4, { from: "review_1", by: { kind: "system" } }),
          ev("run.completed", 5),
        ];
        const d = folder("chain", lines(...evs));
        const r = ended(d, {
          history: [
            { id: "implement", type: "claude", visit: 1, ok: true, output: "" },
            { id: "fix_tests", type: "claude", visit: 1, ok: true, output: "" },
          ],
          resumes: 1,
        } as Partial<RunSummary>);
        const facts = await new OutcomeFactsCache().get(r, "u1", NOW);
        expect(facts?.evidence.read).toBe(true);
        expect(facts?.rounds).toMatchObject({ tests: 1, other: 1 });
      });
    });

    describe("readEvidenceEvents with a signal", () => {
      it("refuses an aborted signal, and stops during the read and can read again", async () => {
        const d = folder("sig", lines(...Array.from({ length: 600 }, (_, i) => ev("run.queued", i))));
        const aborted = new AbortController();
        aborted.abort();
        expect(await readEvidenceEvents(d, "r1", () => {}, undefined, undefined, aborted.signal)).toBe("refused");
        const ac = new AbortController();
        let seen = 0;
        const status = await readEvidenceEvents(d, "r1", () => {
          if (++seen === 5) ac.abort();
        }, undefined, undefined, ac.signal);
        expect(status).toBe("refused");
        expect(seen).toBeLessThan(600);
        let all = 0;
        expect(await readEvidenceEvents(d, "r1", () => void all++)).toBe("read");
        expect(all).toBe(600);
      });
    });
  });
});
