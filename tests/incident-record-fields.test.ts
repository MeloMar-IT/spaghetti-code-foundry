// The optional recovery fields of an incident record (#1921): their checks, the file round trip, and the copy of a product fault's
// facts taken when its incident ends. No store, no server.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkIncidents } from "../src/monitor/incident-check.js";
import { faultIncidentsFile, readIncidents, saveIncidents, type Incident } from "../src/monitor/incidents.js";
import type { ProductFaultFacts } from "../src/monitor/postmortem.js";
import { cleanFaultFacts, cleanLogin } from "../src/monitor/record-fields.js";

const T = "2026-06-10T12:00:00.000Z";
const ID = "f".repeat(64);
const facts = (over: Partial<ProductFaultFacts> = {}): ProductFaultFacts => ({
  id: ID, title: "TypeError: x", frame: "at render (view.js:1:2)", cause: "The parser drops the last line.", count: 3,
  firstSeen: "2026-06-10T07:00:00.000Z", lastSeen: "2026-06-10T08:00:00.000Z", story: { issue: 7, at: "2026-06-10T08:30:00.000Z" },
  urgentAt: "2026-06-10T07:30:00.000Z", release: { tag: "release-2026-06-10", at: "2026-06-10T11:00:00.000Z" }, check: { state: "gone", at: "2026-06-10T11:40:00.000Z" }, ...over,
});

describe("cleanLogin", () => {
  it("lower-cases a login and drops what is not one", () => {
    expect(cleanLogin("Foundry-App[bot]")).toBe("foundry-app[bot]");
    expect(cleanLogin("a b")).toBeUndefined();
    expect(cleanLogin("")).toBeUndefined();
    expect(cleanLogin(5)).toBeUndefined();
    expect(cleanLogin("a".repeat(200))).toBeUndefined();
  });
});

describe("cleanFaultFacts", () => {
  it("keeps a full value and drops unknown keys", () => {
    expect(cleanFaultFacts(facts())).toEqual(facts());
    expect(cleanFaultFacts({ ...facts(), extra: 1 })).toEqual(facts());
    const min = { id: ID, title: "t", count: 0, firstSeen: T, lastSeen: T };
    expect(cleanFaultFacts(min)).toEqual(min);
  });
  it("drops the whole copy when one part is damaged", () => {
    expect(cleanFaultFacts(facts({ release: { tag: "x", at: "not a time" } }))).toBeUndefined();
    expect(cleanFaultFacts({ ...facts(), title: undefined })).toBeUndefined();
    expect(cleanFaultFacts(facts({ count: -1 }))).toBeUndefined();
    expect(cleanFaultFacts({ ...facts(), check: { state: "verifying" } })).toBeUndefined();
    expect(cleanFaultFacts(facts({ title: "x".repeat(10_001) }))).toBeUndefined();
    expect(cleanFaultFacts({ ...facts(), id: "short" })).toBeUndefined();
    expect(cleanFaultFacts("x")).toBeUndefined();
  });
});

describe("the file", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "inc-fields-"));
    file = join(dir, "monitor-incidents.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const record = (over: Partial<Incident> = {}): Incident => ({
    id: "abc123abc123", kind: "product-fault", repo: "acme/shop", subject: `acme/shop|${ID}`, key: `acme/shop|${ID}`, start: T, end: T, seenAt: T,
    summary: "s", evidence: { fault: ID, story: 7 }, ...over,
  });

  it("an older record without the new fields reads back as it was", () => {
    const old = record({ postmortem: { file: "p.md", at: T, attempt: { repo: "acme/shop", at: T, pages: 2 }, gaps: [{ kind: "cause-test", attempt: true }] } });
    saveIncidents({ version: 1, incidents: [old] }, file);
    expect(readIncidents(file).file.incidents).toEqual([old]);
  });

  it("the new fields survive a save and a read, and the main file never holds the copy", () => {
    const full = record({
      faultFacts: facts(),
      postmortem: { file: "p.md", at: T, gapScan: { repo: "acme/shop", top: T, next: 5, boundary: { number: 7, created_at: T }, head: { number: 9, created_at: T } }, attempt: { repo: "acme/shop", at: T, pages: 2, by: "foundry-bot" }, gaps: [{ kind: "cause-test", attempt: true, by: "foundry-bot" }] },
    });
    saveIncidents({ version: 1, incidents: [full] }, file);
    expect(readIncidents(file).file.incidents).toEqual([full]);
    expect(readFileSync(file, "utf8")).not.toContain("faultFacts");
    expect(readFileSync(faultIncidentsFile(file), "utf8")).toContain("faultFacts");
  });

  it("a damaged value is dropped and the rest of the record is kept", () => {
    const bad = record({
      faultFacts: { ...facts(), count: -5 },
      postmortem: { file: "p.md", at: T, gapScan: { repo: "acme/shop", top: T, next: 0, boundary: { number: 7, created_at: T } }, gaps: [{ kind: "cause-test", by: "foundry-bot" }, { kind: "retry", attempt: true, by: "a b" }] },
    });
    saveIncidents({ version: 1, incidents: [bad] }, file);
    const [got] = readIncidents(file).file.incidents;
    expect(got?.faultFacts).toBeUndefined();
    expect(got?.postmortem?.gapScan).toBeUndefined();
    expect(got?.postmortem?.gaps).toEqual([{ kind: "cause-test" }, { kind: "retry", attempt: true }]);
    expect(got?.summary).toBe("s");
  });

  it("a scan whose boundary has no time is dropped, a bad head is dropped alone, and a legacy page count is dropped", () => {
    const scan = { repo: "acme/shop", top: T, next: 5, boundary: { number: 7, created_at: T } };
    const noTime = record({ postmortem: { file: "p.md", at: T, gapScan: { ...scan, boundary: { number: 7 } } as never } });
    const badHead = record({ postmortem: { file: "p.md", at: T, gapScan: { ...scan, head: { number: 0, created_at: T } } as never } });
    const legacy = record({ postmortem: { file: "p.md", at: T, gapPages: 10 } as never });
    saveIncidents({ version: 1, incidents: [{ ...noTime, id: "aaaaaaaaaaaa" }, { ...badHead, id: "bbbbbbbbbbbb" }, { ...legacy, id: "cccccccccccc" }] }, file);
    const [a, b, c] = readIncidents(file).file.incidents;
    expect(a?.postmortem).toEqual({ file: "p.md", at: T });
    expect(b?.postmortem?.gapScan).toEqual(scan);
    expect(c?.postmortem).toEqual({ file: "p.md", at: T });
  });
});

describe("the copy of the facts when the incident ends", () => {
  let dir: string;
  let file: string;
  const log: string[] = [];
  const acts: string[] = [];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "inc-copy-"));
    file = join(dir, "monitor-incidents.json");
    log.length = 0;
    acts.length = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const run = (end: string | undefined, productFault: ((id: string, until?: string) => ProductFaultFacts | undefined) | undefined) =>
    checkIncidents({
      now: new Date(T), briefs: [], load: () => undefined, findings: [], log: (l) => log.push(l), act: (m) => acts.push(m),
      sources: {
        file, repairsFile: join(dir, "repairs.jsonl"), budgetFile: join(dir, "budget.json"), backupFile: join(dir, "backup.json"),
        productFaults: () => [{ id: ID, repo: "acme/shop", start: "2026-06-10T07:00:00.000Z", story: 7, serious: "urgent", ...(end ? { end } : {}) }],
        ...(productFault ? { productFault } : {}),
      },
    });
  const stored = () => readIncidents(file).file.incidents[0];
  const END = "2026-06-10T11:40:00.000Z";

  it("an open record has no copy; the end saves the copy, cut at the end, once", async () => {
    const calls: [string, string | undefined][] = [];
    const spy = (id: string, until?: string) => {
      calls.push([id, until]);
      return facts({ count: calls.length });
    };
    await run(undefined, spy);
    expect(stored()?.faultFacts).toBeUndefined();
    expect(stored()?.end).toBeUndefined();
    await run(END, spy);
    expect(calls).toEqual([[ID, END]]);
    expect(stored()?.end).toBe(END);
    expect(stored()?.faultFacts).toEqual(facts({ count: 1 }));
    expect(acts.filter((a) => a.startsWith("incident over"))).toHaveLength(1);
    await run(END, spy);
    expect(stored()?.faultFacts).toEqual(facts({ count: 1 }));
    expect(calls).toHaveLength(1);
  });

  it("when the copy cannot be read the end is kept as a boundary, the copy is pending, and the copy is retried", async () => {
    await run(undefined, undefined);
    await run(END, () => undefined);
    expect(stored()?.end).toBe(END);
    expect(stored()?.factsPending).toBe(true);
    expect(stored()?.faultFacts).toBeUndefined();
    expect(acts.some((a) => a.startsWith("incident over"))).toBe(false);
    await run(END, () => {
      throw new Error("damaged file");
    });
    expect(stored()?.factsPending).toBe(true);
    expect(log).toEqual([]);
    await run(END, () => facts());
    expect(stored()?.end).toBe(END);
    expect(stored()?.factsPending).toBeUndefined();
    expect(stored()?.faultFacts).toEqual(facts());
    expect(acts.filter((a) => a.startsWith("incident over"))).toHaveLength(1);
  });

  it("a failed copy, a restart and a newer back check: the recurrence is a new incident, not merged into the ended one", async () => {
    const BACK = "2026-06-10T13:00:00.000Z";
    const input = (over: { end?: string; back?: string }) => ({ id: ID, repo: "acme/shop", start: "2026-06-10T07:00:00.000Z", story: 7, serious: "urgent" as const, ...over });
    const runWith = (inputs: unknown[], read: ((id: string, until?: string) => ProductFaultFacts | undefined) | undefined) =>
      checkIncidents({
        now: new Date(T), briefs: [], load: () => undefined, findings: [], log: (l) => log.push(l), act: (m) => acts.push(m),
        sources: {
          file, repairsFile: join(dir, "repairs.jsonl"), budgetFile: join(dir, "budget.json"), backupFile: join(dir, "backup.json"),
          productFaults: () => inputs as never[], ...(read ? { productFault: read } : {}),
        },
      });
    await runWith([input({})], undefined);
    await runWith([input({ end: END })], () => undefined);
    // The live files now hold a newer verification: a back decision after the end.
    await runWith([{ ...input({}), serious: "back", back: BACK }], () => facts({ check: { state: "back", at: BACK } }));
    const all = readIncidents(file).file.incidents.filter((i) => i.kind === "product-fault");
    expect(all).toHaveLength(2);
    expect(all.find((i) => i.end === END)?.faultFacts).toBeDefined();
    expect(all.find((i) => i.end === undefined)?.start).toBe(BACK);
  });

  it("without a source the incident ends as before, without a copy", async () => {
    await run(undefined, undefined);
    await run(END, undefined);
    expect(stored()?.end).toBe(END);
    expect(stored()?.faultFacts).toBeUndefined();
  });
});
