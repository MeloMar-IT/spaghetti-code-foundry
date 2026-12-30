// The recovery file of product faults (#2005): where the values live, the round trip through an older save, a crash at each
// write, a damaged file and the entry limit. Unit level: a temporary folder, no store, no server.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyRecovery, mergeRecovery, readRecovery, recoveryFile, type RecoveryEntry } from "../src/monitor/incident-recovery.js";
import { faultIncidentsFile, GAP_KINDS, loadIncidents, readIncidents, saveIncidents, type Incident } from "../src/monitor/incidents.js";
import { olderIncidentSave } from "./helpers/older-incident-save.js";

const disk = vi.hoisted(() => ({ failAt: 0, count: 0, writes: [] as string[] }));
vi.mock("node:fs", async (orig) => {
  const real = await orig<typeof import("node:fs")>();
  return {
    ...real,
    renameSync: (from: string, to: string) => {
      if (!String(to).endsWith(".broken")) {
        disk.count += 1;
        disk.writes.push(String(to));
        if (disk.count === disk.failAt) throw new Error("simulated crash");
      }
      real.renameSync(from, to);
    },
  };
});

const T = "2026-06-10T12:00:00.000Z";
const T1 = "2026-06-10T13:00:00.000Z";
const ID = "f".repeat(64);
const SCAN = { repo: "acme/shop", top: T, next: 5, boundary: { number: 7, created_at: T } };

describe("the recovery file", () => {
  let dir: string;
  let file: string;
  let side: string;
  let rec: string;
  beforeEach(() => {
    disk.failAt = 0;
    disk.count = 0;
    disk.writes = [];
    dir = mkdtempSync(join(tmpdir(), "inc-recovery-"));
    file = join(dir, "monitor-incidents.json");
    side = faultIncidentsFile(file);
    rec = recoveryFile(file);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const record = (over: Partial<Incident> = {}, id = "abc123abc123"): Incident => ({
    id, kind: "product-fault", repo: "acme/shop", subject: `acme/shop|${id}`, key: `acme/shop|${ID}`, start: T, end: T, seenAt: T,
    summary: "s", evidence: { fault: ID, story: 7 }, ...over,
  });
  const full = (): Incident => record({
    postmortem: { file: "p.md", at: T, gapScan: SCAN, attempt: { repo: "acme/shop", at: T, pages: 2, by: "foundry-bot" }, gaps: [{ kind: "cause-test", attempt: true, by: "foundry-bot" }] },
  });
  const save = (...incidents: Incident[]): void => saveIncidents({ version: 1, incidents }, file);
  const read = (): Incident[] => readIncidents(file).file.incidents;
  const json = (f: string): unknown => JSON.parse(readFileSync(f, "utf8"));
  const bytes = (): string[] => [file, side, rec].map((f) => (existsSync(f) ? readFileSync(f, "utf8") : ""));

  it("keeps each value in its own file", () => {
    save(full());
    expect(disk.writes).toEqual([rec, side, file]);
    expect(json(rec)).toEqual({ version: 1, entries: [{ id: "abc123abc123", attempts: [{ repo: "acme/shop", at: T, by: "foundry-bot" }], gaps: [{ kind: "cause-test", by: "foundry-bot" }], gapScan: SCAN }] });
    const sideText = readFileSync(side, "utf8");
    expect(sideText).toContain("foundry-bot");
    expect(sideText).not.toContain("gapScan");
    expect(readFileSync(file, "utf8")).not.toMatch(/foundry-bot|gapScan/);
    expect(read()).toEqual([full()]);
  });

  it("an older save drops the values from the side file and the read gives them back", () => {
    save(full());
    olderIncidentSave(file);
    const s = json(side) as { incidents: Incident[] };
    expect(s.incidents[0]?.postmortem?.attempt?.by).toBeUndefined();
    expect(s.incidents[0]?.postmortem?.gaps?.[0]?.by).toBeUndefined();
    expect(readFileSync(side, "utf8")).not.toContain("gapScan");
    expect(read()).toEqual([full()]);
    save(...read());
    expect(read()).toEqual([full()]);
  });

  it("a value inline in the side file wins over the recovery file", () => {
    const g3 = { ...SCAN, next: 9 };
    save(full());
    writeFileSync(side, JSON.stringify({ version: 1, incidents: [{ ...full(), postmortem: { ...full().postmortem, gapScan: g3 } }] }));
    expect(read()[0]?.postmortem?.gapScan).toEqual(g3);
  });

  it("the first save after the upgrade keeps the inline values until the side file is written", () => {
    writeFileSync(side, JSON.stringify({ version: 1, incidents: [full()] }));
    const cleared = record({ postmortem: { file: "p.md", at: T, issue: 5 } });
    disk.failAt = 2;
    expect(() => save(cleared)).toThrow("simulated crash");
    olderIncidentSave(file);
    const pm = read()[0]?.postmortem;
    expect(pm?.attempt?.by).toBe("foundry-bot");
    expect(pm?.gapScan).toEqual(SCAN);
  });

  it("a crash at each write while a record is cleared loses nothing that is still needed", () => {
    const r1 = record({ postmortem: { file: "p.md", at: T, issue: 5, gapsListed: true, gaps: [{ kind: "cause-test", repo: "acme/shop", issue: 9 }] } });
    for (const failAt of [1, 2, 3, 4]) {
      disk.failAt = 0;
      save(full());
      olderIncidentSave(file);
      const snap = bytes();
      disk.failAt = failAt;
      disk.count = 0;
      expect(() => save(r1), `failAt ${failAt}`).toThrow("simulated crash");
      if (failAt <= 2) expect(read(), `failAt ${failAt}`).toEqual([full()]);
      else expect(read(), `failAt ${failAt}`).toEqual([r1]);
      if (failAt === 1) expect(bytes().slice(0, 2)).toEqual(snap.slice(0, 2));
      disk.failAt = 0;
      save(r1);
      expect(json(rec)).toEqual({ version: 1, entries: [] });
      expect(read()).toEqual([r1]);
      for (const f of [file, side, rec]) rmSync(f, { force: true });
    }
  });

  it("a replaced attempt keeps the old login until the side file is written", () => {
    const a = (at: string, by: string): Incident => record({ postmortem: { file: "p.md", at: T, attempt: { repo: "acme/shop", at, pages: 1, by } } });
    for (const failAt of [1, 2, 3]) {
      disk.failAt = 0;
      save(a(T, "old-bot"));
      olderIncidentSave(file);
      disk.failAt = failAt;
      disk.count = 0;
      expect(() => save(a(T1, "new-bot"))).toThrow("simulated crash");
      expect(read(), `failAt ${failAt}`).toEqual([failAt === 3 ? a(T1, "new-bot") : a(T, "old-bot")]);
    }
    disk.failAt = 0;
    save(a(T1, "new-bot"));
    expect((json(rec) as { entries: RecoveryEntry[] }).entries[0]?.attempts).toEqual([{ repo: "acme/shop", at: T1, by: "new-bot" }]);
  });

  it("a replaced gap login is never applied to the old pending attempt", () => {
    const g = (by: string): Incident => record({ postmortem: { file: "p.md", at: T, gaps: [{ kind: "cause-test", attempt: true, by }] } });
    // Before the side write (1, 2) the old login is the committed one; after it (3, 4) the new one, also after an older save.
    for (const failAt of [1, 2, 3, 4]) {
      disk.failAt = 0;
      save(g("old-bot"));
      olderIncidentSave(file);
      disk.failAt = failAt;
      disk.count = 0;
      expect(() => save(g("new-bot"))).toThrow("simulated crash");
      const want = failAt <= 2 ? "old-bot" : "new-bot";
      expect(read()[0]?.postmortem?.gaps?.[0]?.by, `failAt ${failAt}`).toBe(want);
      olderIncidentSave(file);
      expect(read()[0]?.postmortem?.gaps?.[0]?.by, `failAt ${failAt} after an older save`).toBe(want);
    }
    disk.failAt = 0;
    save(g("new-bot"));
    expect(read()).toEqual([g("new-bot")]);
    expect(json(rec)).toEqual({ version: 1, entries: [{ id: "abc123abc123", gaps: [{ kind: "cause-test", by: "new-bot" }] }] });
  });

  it("five pending gaps with one replaced login keep the right login at every failing write, also after an older save", () => {
    const g = (by: (k: string) => string): Incident => record({
      postmortem: { file: "p.md", at: T, gaps: GAP_KINDS.map((k) => ({ kind: k, attempt: true, by: by(k) })) },
    });
    const base = g((k) => `${k}-bot`);
    const replaced = g((k) => (k === "retry" ? "new-bot" : `${k}-bot`));
    for (const failAt of [1, 2, 3, 4]) {
      disk.failAt = 0;
      save(base);
      olderIncidentSave(file);
      disk.failAt = failAt;
      disk.count = 0;
      expect(() => save(replaced)).toThrow("simulated crash");
      const want = failAt <= 2 ? "retry-bot" : "new-bot";
      expect(read()[0]?.postmortem?.gaps?.find((x) => x.kind === "retry")?.by, `failAt ${failAt}`).toBe(want);
      olderIncidentSave(file);
      expect(read()[0]?.postmortem?.gaps?.find((x) => x.kind === "retry")?.by, `failAt ${failAt} after an older save`).toBe(want);
    }
    disk.failAt = 0;
    save(replaced);
    expect(read()).toEqual([replaced]);
  });

  it("adding an attempt to a record without one: R0 until the side file is written, R1 after; three writes on success", () => {
    const r0 = record({ postmortem: { file: "p.md", at: T } });
    const r1 = record({ postmortem: { file: "p.md", at: T, attempt: { repo: "acme/shop", at: T1, pages: 1, by: "foundry-bot" } } });
    for (const failAt of [1, 2, 3]) {
      disk.failAt = 0;
      save(r0);
      olderIncidentSave(file);
      disk.failAt = failAt;
      disk.count = 0;
      expect(() => save(r1), `failAt ${failAt}`).toThrow("simulated crash");
      expect(read()[0]?.postmortem?.attempt?.by, `failAt ${failAt}`).toBe(failAt === 3 ? "foundry-bot" : undefined);
    }
    disk.failAt = 0;
    disk.count = 0;
    disk.writes = [];
    save(r1);
    expect(disk.writes).toEqual([rec, side, file]);
    expect(read()).toEqual([r1]);
  });

  it("old entries are not applied and the next save removes them", () => {
    const withAttempt = record({ postmortem: { file: "p.md", at: T, attempt: { repo: "acme/shop", at: T, pages: 1 } } });
    const listed = record({ postmortem: { file: "p.md", at: T, gapsListed: true, gaps: [{ kind: "cause-test", repo: "acme/shop", issue: 9 }] } }, "bbbbbbbbbbbb");
    save(withAttempt, listed);
    const entries: RecoveryEntry[] = [
      { id: "abc123abc123", attempts: [{ repo: "acme/other", at: T, by: "x-bot" }, { repo: "acme/shop", at: T1, by: "x-bot" }] },
      { id: "bbbbbbbbbbbb", gaps: [{ kind: "cause-test", by: "x-bot" }], gapScan: SCAN },
      { id: "cccccccccccc", gaps: [{ kind: "unknown!", by: "x-bot" }] },
    ];
    writeFileSync(rec, JSON.stringify({ version: 1, entries }));
    expect(read()).toEqual([withAttempt, listed]);
    save(...read());
    expect(json(rec)).toEqual({ version: 1, entries: [] });
  });

  it("two logins for one gap kind are not applied", () => {
    const pending = record({ postmortem: { file: "p.md", at: T, gaps: [{ kind: "retry", attempt: true }] } });
    const entry: RecoveryEntry = { id: pending.id, gaps: [{ kind: "retry", by: "a-bot" }, { kind: "retry", by: "b-bot" }] };
    expect(applyRecovery([pending], [entry])).toEqual([pending]);
    expect(applyRecovery([pending], [{ ...entry, gaps: [{ kind: "retry", by: "a-bot" }] }])[0]?.postmortem?.gaps?.[0]?.by).toBe("a-bot");
  });

  it("a failed recovery write throws before the side file is touched", () => {
    save(full());
    const snap = bytes();
    disk.failAt = 1;
    disk.count = 0;
    expect(() => save(record())).toThrow("simulated crash");
    expect(bytes()).toEqual(snap);
  });

  it("a damaged recovery file is reported and moved aside; one bad entry is dropped", () => {
    save(full());
    olderIncidentSave(file);
    for (const text of ["{not json", JSON.stringify({ version: 2, entries: [] }), JSON.stringify({ version: 1, entries: 3 })]) {
      writeFileSync(rec, text);
      expect(readIncidents(file).broken).toBe(true);
      const sideBytes = readFileSync(side, "utf8");
      expect(() => save(full())).toThrow("cannot be read");
      expect(readFileSync(side, "utf8")).toBe(sideBytes);
    }
    loadIncidents(file);
    expect(existsSync(rec)).toBe(false);
    expect(existsSync(`${rec}.broken`)).toBe(true);
    const good = { id: "abc123abc123", attempts: [{ repo: "acme/shop", at: T, by: "foundry-bot" }] };
    writeFileSync(rec, JSON.stringify({ version: 1, entries: [good, { id: 5 }, null] }));
    const got = readIncidents(file);
    expect(got.broken).toBe(false);
    expect(got.file.incidents[0]?.postmortem?.attempt?.by).toBe("foundry-bot");
  });

  it("a damaged side file on disk is not written over", () => {
    save(full());
    writeFileSync(side, "{not json");
    const before = readFileSync(rec, "utf8");
    expect(() => save(full())).toThrow("cannot be read");
    expect(readFileSync(rec, "utf8")).toBe(before);
    expect(readFileSync(side, "utf8")).toBe("{not json");
  });

  it("limits: reading cuts the list, a save over the limit writes nothing", () => {
    const many = Array.from({ length: 1100 }, (_, n) => ({ id: `id${n}`, gapScan: SCAN }));
    writeFileSync(rec, JSON.stringify({ version: 1, entries: many }));
    expect(readRecovery(rec).entries).toHaveLength(1000);
    const attempts = Array.from({ length: 4 }, (_, n) => ({ repo: "acme/shop", at: new Date(Date.parse(T) + n * 1000).toISOString(), by: "a-bot" }));
    writeFileSync(rec, JSON.stringify({ version: 1, entries: [{ id: "x", attempts }] }));
    expect(readRecovery(rec).entries[0]?.attempts).toHaveLength(2);

    rmSync(rec);
    const faults = Array.from({ length: 1001 }, (_, n) => record({ postmortem: { file: "p.md", at: T, gapScan: SCAN } }, `f${n}`));
    expect(() => save(...faults)).toThrow("limit");
    expect([existsSync(file), existsSync(side), existsSync(rec)]).toEqual([false, false, false]);
  });

  it("mergeRecovery puts fresh entries first and has no duplicate id", () => {
    const old: RecoveryEntry[] = [{ id: "a", gapScan: SCAN }, { id: "b", gapScan: SCAN }, { id: "c", gapScan: SCAN }];
    const fresh: RecoveryEntry[] = [{ id: "c", gapScan: { ...SCAN, next: 2 } }, { id: "d", gapScan: SCAN }];
    const merged = mergeRecovery(old, fresh);
    expect(merged.map((e) => e.id)).toEqual(["c", "d", "a", "b"]);
    expect(merged[0]?.gapScan?.next).toBe(2);
  });
});
