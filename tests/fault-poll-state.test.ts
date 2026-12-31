import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_POLL_MARKS, readPollState, savePollMark, type PollMark } from "../src/product-faults/poll-state.js";

// The cursor file of the fault poll sweep (#2038): save and read, a damaged file kept first, and a file that cannot be read. Unit tests on temporary files.

const AT = new Date("2026-12-01T10:00:00.000Z");
const mark = (over: Partial<PollMark> = {}): PollMark => ({ source: "sentry", cursor: "c1", started: "2026-12-01T09:00:00.000Z", at: AT.toISOString(), ...over });

let dir: string;
let n = 0;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "fault-poll-state-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const fresh = () => join(dir, `polls-${n++}.json`);
const backups = (f: string) => readdirSync(dirname(f)).filter((x) => x.startsWith(`${basename(f).replace(/\.json$/, "")}.broken-`));

describe("readPollState and savePollMark", () => {
  it("reads a missing file as empty, and reads back what was saved", () => {
    const f = fresh();
    expect(readPollState(f)).toEqual({ marks: new Map(), broken: false, partial: false });
    savePollMark("acme/shop", mark(), AT, f);
    savePollMark("acme/other", mark({ cursor: undefined }), AT, f);
    const r = readPollState(f);
    expect(r.marks.get("acme/shop")).toEqual(mark());
    expect(r.marks.get("acme/other")).toEqual({ source: "sentry", started: mark().started, at: mark().at });
    expect(JSON.parse(readFileSync(f, "utf8")).version).toBe(1);
  });
  it("moves a file that is not JSON, or of version 2, aside before writing, with its content unchanged", () => {
    for (const text of ["{ not json", JSON.stringify({ version: 2, marks: {} })]) {
      const f = fresh();
      writeFileSync(f, text);
      expect(readPollState(f)).toMatchObject({ broken: true, partial: false });
      savePollMark("acme/shop", mark(), AT, f);
      const kept = backups(f);
      expect(kept).toHaveLength(1);
      expect(readFileSync(join(dirname(f), kept[0]!), "utf8")).toBe(text);
      expect([...readPollState(f).marks.keys()]).toEqual(["acme/shop"]);
    }
  });
  it("keeps a copy of a partly damaged file before the rewrite, and drops only the bad entries", () => {
    const f = fresh();
    const text = JSON.stringify({ version: 1, marks: { "acme/a": mark(), "acme/b": { source: "sentry", started: "no time", at: "x" }, "acme/c": mark({ source: "" }) } });
    writeFileSync(f, text);
    const r = readPollState(f);
    expect(r.partial).toBe(true);
    expect([...r.marks.keys()]).toEqual(["acme/a"]);
    savePollMark("acme/d", mark(), AT, f);
    const kept = backups(f);
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(dirname(f), kept[0]!), "utf8")).toBe(text);
    expect([...readPollState(f).marks.keys()].sort()).toEqual(["acme/a", "acme/d"]);
  });
  it("leaves a partly damaged file untouched when its copy cannot be made", () => {
    const text = JSON.stringify({ version: 1, marks: { "acme/a": mark(), "acme/b": 7 } });
    // the folder is read-only: the copy cannot be created
    const ro = join(dir, `ro-${n++}`);
    mkdirSync(ro);
    const g = join(ro, "polls.json");
    writeFileSync(g, text);
    chmodSync(ro, 0o500);
    try {
      expect(() => savePollMark("acme/d", mark(), AT, g)).toThrow();
      expect(readFileSync(g, "utf8")).toBe(text);
    } finally {
      chmodSync(ro, 0o700);
    }
  });
  it("throws, and writes nothing, when the path is a directory", () => {
    const f = fresh();
    mkdirSync(f);
    expect(() => readPollState(f)).toThrow();
    expect(() => savePollMark("acme/shop", mark(), AT, f)).toThrow();
    expect(readdirSync(f)).toEqual([]);
    expect(backups(f)).toEqual([]);
    expect(existsSync(f)).toBe(true);
  });
  it("keeps at most MAX_POLL_MARKS marks, the newest first", () => {
    const f = fresh();
    for (let i = 0; i < MAX_POLL_MARKS + 5; i++) savePollMark(`acme/r${i}`, mark({ at: new Date(AT.getTime() + i * 1000).toISOString() }), AT, f);
    const r = readPollState(f);
    expect(r.marks.size).toBe(MAX_POLL_MARKS);
    expect(r.marks.has("acme/r0")).toBe(false);
    expect(r.marks.has(`acme/r${MAX_POLL_MARKS + 4}`)).toBe(true);
  });
  it("drops an entry whose cursor is too long or empty", () => {
    const f = fresh();
    writeFileSync(f, JSON.stringify({ version: 1, marks: { "acme/a": mark({ cursor: "c".repeat(201) }), "acme/b": mark({ cursor: "" }), "acme/c": mark() } }));
    expect([...readPollState(f).marks.keys()]).toEqual(["acme/c"]);
  });
});
