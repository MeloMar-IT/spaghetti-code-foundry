import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { POST_RESUMES_MAX_ENTRIES, POST_RESUMES_MAX_PARKED, PostResumeStarts, parkedCountsFile } from "../src/queue/pr-review-resumes.js";
import { MAX_POST_RESUME_STARTS, postRecovery } from "../src/queue/pr-review-watch.js";

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "post-resumes-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const at = (n: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, 0) + n * 1000);
const open = (file: string) => {
  const s = new PostResumeStarts(file);
  s.load();
  return s;
};

describe("PostResumeStarts", () => {
  it("starts empty without a file", () => {
    const s = open(join(tmp(), "r", "w.json"));
    expect(s.problem).toBeUndefined();
    expect(s.memoryOnly).toBe(false);
    expect(s.starts("run-1", 1)).toBe(0);
  });

  it("keeps a count over a new instance, and reads a count of another posting count as 0", () => {
    const file = join(tmp(), "r", "w.json");
    const s = open(file);
    expect(s.record("run-1", 1, at(1))).toBe(true);
    expect(s.record("run-1", 1, at(2))).toBe(true);
    const again = open(file);
    expect(again.starts("run-1", 1)).toBe(2);
    expect(again.starts("run-1", 2)).toBe(0);
    expect(again.record("run-1", 2, at(3))).toBe(true);
    expect(again.starts("run-1", 2)).toBe(1);
  });

  it("undo takes one start back and saves it", () => {
    const file = join(tmp(), "r", "w.json");
    const s = open(file);
    s.record("run-1", 1, at(1));
    s.record("run-1", 1, at(2));
    s.undo("run-1", 1);
    expect(open(file).starts("run-1", 1)).toBe(1);
    s.undo("run-1", 1);
    expect(open(file).starts("run-1", 1)).toBe(0);
    s.undo("run-1", 1); // nothing left: no throw
    expect(s.starts("run-1", 1)).toBe(0);
  });

  it("holds only run ids, numbers and times, and ignores a key a newer writer added", () => {
    const file = join(tmp(), "r", "w.json");
    open(file).record("run-1", 1, at(1));
    const data = JSON.parse(readFileSync(file, "utf8")) as { version: number; entries: Record<string, unknown>[] };
    expect(Object.keys(data)).toEqual(["version", "entries"]);
    expect(Object.keys(data.entries[0]!).sort((a, b) => a.localeCompare(b))).toEqual(["at", "posts", "runId", "starts"]);
    writeFileSync(file, JSON.stringify({ ...data, extra: true, entries: data.entries.map((e) => ({ ...e, more: 1 })) }));
    const s = open(file);
    expect(s.memoryOnly).toBe(false);
    expect(s.starts("run-1", 1)).toBe(1);
  });

  it.each([
    ["broken JSON", "{ nope"],
    ["a newer version", JSON.stringify({ version: 2, entries: [] })],
    ["a wrong shape", JSON.stringify({ version: 1, entries: [{ runId: "../x", posts: 1, starts: 1, at: "2026-12-01T00:00:00Z" }] })],
  ])("never writes over a file that is %s: the store is memory only and says so", (_name, text) => {
    const file = join(tmp(), "w.json");
    writeFileSync(file, text);
    const s = open(file);
    expect(s.memoryOnly).toBe(true);
    expect(s.problem).toMatch(/cannot be read/);
    expect(s.record("run-1", 1, at(1))).toBe(true);
    expect(s.starts("run-1", 1)).toBe(1);
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it("recreating the store on an unusable file stays memory only, and the file keeps its bytes", () => {
    const file = join(tmp(), "w.json");
    writeFileSync(file, "{ nope");
    for (let i = 0; i < 3; i++) {
      const s = open(file);
      expect(s.memoryOnly).toBe(true);
      expect(readFileSync(file, "utf8")).toBe("{ nope");
    }
  });

  it("an unreadable file (a folder) is memory only", () => {
    const file = join(tmp(), "w.json");
    mkdirSync(file);
    const s = open(file);
    expect(s.memoryOnly).toBe(true);
    expect(s.record("run-1", 1, at(1))).toBe(true);
    expect(s.starts("run-1", 1)).toBe(1);
  });

  it("a failed save returns false, changes nothing and leaves no temporary file", () => {
    const dir = tmp();
    const s = open(join(dir, "sub", "w.json")); // no file yet
    writeFileSync(join(dir, "sub"), "x"); // now its folder is a regular file: the save fails
    expect(s.record("run-1", 1, at(1))).toBe(false);
    expect(s.starts("run-1", 1)).toBe(0);
    expect(s.problem).toBeDefined();
    expect(readdirSync(dir).sort((a, b) => a.localeCompare(b))).toEqual(["sub"]);
  });

  it("a failed save of a drop keeps the count it could not drop", () => {
    const dir = tmp();
    const file = join(dir, "w.json");
    const s = open(file);
    s.record("run-1", 1, at(1));
    rmSync(file);
    mkdirSync(file); // the file is now a folder: the save fails
    s.retain(() => "drop");
    expect(s.starts("run-1", 1)).toBe(1);
  });

  describe("parked counts (#2052)", () => {
    const recordN = (s: PostResumeStarts, id: string, n: number) => {
      for (let i = 0; i < n; i++) s.record(id, 1, at(i));
    };
    const failedRun = { status: "failed", history: [{ id: "post_review" }], flowDef: {}, state: {} };

    it("a parked count still answers, in this instance and after a reload, and keeps the run exhausted", () => {
      const file = join(tmp(), "r", "w.json");
      const s = open(file);
      recordN(s, "run-1", MAX_POST_RESUME_STARTS);
      s.retain(() => "park");
      expect(s.starts("run-1", 1)).toBe(MAX_POST_RESUME_STARTS);
      expect(s.runIds()).toEqual([]);
      const again = open(file);
      expect(again.starts("run-1", 1)).toBe(MAX_POST_RESUME_STARTS);
      expect(postRecovery(failedRun, again.starts("run-1", 1))).toBe("exhausted");
      const data = JSON.parse(readFileSync(file, "utf8")) as { entries: unknown[] };
      expect(data.entries).toEqual([]);
      const parkedData = JSON.parse(readFileSync(parkedCountsFile(file), "utf8")) as { parked: { runId: string }[] };
      expect(parkedData.parked.map((e) => e.runId)).toEqual(["run-1"]);
    });

    it("a parked run that is resumed again moves back to the active list and keeps its starts", () => {
      const file = join(tmp(), "r", "w.json");
      const s = open(file);
      recordN(s, "run-1", 2);
      s.retain(() => "park");
      expect(s.record("run-1", 1, at(9))).toBe(true);
      expect(s.starts("run-1", 1)).toBe(3);
      expect(s.runIds()).toEqual(["run-1"]);
      expect(Object.keys(JSON.parse(readFileSync(file, "utf8")) as object)).toEqual(["version", "entries"]);
    });

    it("parked counts take no active slot", () => {
      const s = open(join(tmp(), "r", "w.json"));
      for (let i = 0; i < POST_RESUMES_MAX_ENTRIES; i++) s.record(`run-${i}`, 1, at(i));
      expect(s.record("new", 1, at(9000))).toBe(false);
      s.retain(() => "park");
      expect(s.record("new", 1, at(9001))).toBe(true);
      expect(s.starts("run-0", 1)).toBe(1);
    });

    it("only a drop deletes a parked count; keep and park leave it", () => {
      const file = join(tmp(), "r", "w.json");
      const s = open(file);
      s.record("run-1", 1, at(1));
      s.retain(() => "park");
      s.retain(() => "keep");
      s.retain(() => "park");
      expect(open(file).starts("run-1", 1)).toBe(1);
      s.retain(() => "drop");
      expect(s.starts("run-1", 1)).toBe(0);
      const again = open(file);
      expect(again.starts("run-1", 1)).toBe(0);
      expect(Object.keys(JSON.parse(readFileSync(file, "utf8")) as object)).toEqual(["version", "entries"]);
    });

    it("a count is never evicted to make room: a full parked list leaves the next count active", () => {
      const file = join(tmp(), "w.json");
      const parked = Array.from({ length: POST_RESUMES_MAX_PARKED }, (_, i) => ({ runId: `old-${i}`, posts: 1, starts: 3, at: "2026-12-01T00:00:00Z" }));
      writeFileSync(parkedCountsFile(file), JSON.stringify({ version: 1, parked }));
      const s = open(file);
      expect(s.memoryOnly).toBe(false);
      s.record("run-1", 1, at(1));
      s.retain(() => "park");
      expect(s.runIds()).toEqual(["run-1"]);
      expect(s.starts("old-0", 1)).toBe(3);
      expect(s.starts(`old-${POST_RESUMES_MAX_PARKED - 1}`, 1)).toBe(3);
    });

    it("a failed save of a park leaves the count active with the same starts", () => {
      const dir = tmp();
      const file = join(dir, "w.json");
      const s = open(file);
      recordN(s, "run-1", 2);
      rmSync(file);
      mkdirSync(file); // the save fails
      s.retain(() => "park");
      expect(s.runIds()).toEqual(["run-1"]);
      expect(s.starts("run-1", 1)).toBe(2);
    });

    it("parked counts sit in their own file: the main file stays version 1 with its entries, which the previous version's schema reads", () => {
      const file = join(tmp(), "r", "w.json");
      const s = open(file);
      s.record("run-1", 1, at(1));
      s.record("run-2", 1, at(2));
      s.retain((id) => (id === "run-1" ? "park" : "keep"));
      const text = readFileSync(file, "utf8");
      expect(JSON.parse(text)).toEqual({ version: 1, entries: [expect.objectContaining({ runId: "run-2" })] });
      // the schema of the previous version: it reads this file (and ignores the parked counts, which it never sees)
      const PreviousSchema = z.object({ version: z.literal(1), entries: z.array(z.object({ runId: z.string() })).max(500) });
      expect(PreviousSchema.safeParse(JSON.parse(text)).success).toBe(true);
      expect(JSON.parse(readFileSync(parkedCountsFile(file), "utf8"))).toEqual({ version: 1, parked: [expect.objectContaining({ runId: "run-1" })] });
      // a previous version writes the main file over: the parked count is in its own file, so the next reader still finds it
      writeFileSync(file, JSON.stringify({ version: 1, entries: [] }));
      expect(open(file).starts("run-1", 1)).toBe(1);
    });

    it("a malformed parked file makes the store memory only and keeps the bytes; a duplicate id prefers the active count", () => {
      const dir = tmp();
      const bad = join(dir, "bad.json");
      const text = JSON.stringify({ version: 1, parked: [{ runId: "../x", posts: 1, starts: 1, at: "2026-12-01T00:00:00Z" }] });
      writeFileSync(parkedCountsFile(bad), text);
      const b = open(bad);
      expect(b.memoryOnly).toBe(true);
      expect(readFileSync(parkedCountsFile(bad), "utf8")).toBe(text);
      const dup = join(dir, "dup.json");
      const row = (starts: number) => ({ runId: "run-1", posts: 1, starts, at: "2026-12-01T00:00:00Z" });
      writeFileSync(dup, JSON.stringify({ version: 1, entries: [row(1)] }));
      writeFileSync(parkedCountsFile(dup), JSON.stringify({ version: 1, parked: [row(3)] }));
      expect(open(dup).starts("run-1", 1)).toBe(3);
    });

    it("an upgrade after the previous version recorded a start on a parked run keeps the exhaustion, not the smaller active count", () => {
      const file = join(tmp(), "w.json");
      const s = open(file);
      recordN(s, "run-1", MAX_POST_RESUME_STARTS);
      s.retain(() => "park");
      // the previous version cannot see the parked count: it counts a start from zero and saves the main file
      writeFileSync(file, JSON.stringify({ version: 1, entries: [{ runId: "run-1", posts: 1, starts: 1, at: "2026-12-30T00:00:00Z" }] }));
      const upgraded = open(file);
      expect(upgraded.starts("run-1", 1)).toBe(MAX_POST_RESUME_STARTS);
      expect(postRecovery(failedRun, upgraded.starts("run-1", 1))).toBe("exhausted");
    });

    it("a second write that fails after the main file is saved: the start counts (record is true) and a reload keeps it", () => {
      const file = join(tmp(), "r", "w.json");
      const s = open(file);
      recordN(s, "run-1", 2);
      s.retain(() => "park"); // now the parked file exists
      expect(s.record("run-1", 1, at(7))).toBe(true);
      // the parked file cannot be replaced now: the write of the parked file fails after the main file was saved
      rmSync(parkedCountsFile(file));
      mkdirSync(parkedCountsFile(file));
      expect(s.record("run-1", 1, at(8))).toBe(true);
      expect(s.problem).toMatch(/parked counts/);
      expect(s.starts("run-1", 1)).toBe(4);
      rmSync(parkedCountsFile(file), { recursive: true, force: true });
      const reloaded = open(file);
      expect(reloaded.memoryOnly).toBe(false);
      expect(reloaded.starts("run-1", 1)).toBe(4);
      expect(reloaded.runIds()).toEqual(["run-1"]);
    });
  });

  it("cycling beyond the cap never resets a count: the run beyond it is refused and the others keep theirs", () => {
    const file = join(tmp(), "r", "w.json");
    const s = open(file);
    for (let i = 0; i < MAX_POST_RESUME_STARTS - 1; i++) s.record("run-0", 1, at(i));
    for (let i = 1; i < POST_RESUMES_MAX_ENTRIES; i++) expect(s.record(`run-${i}`, 1, at(100 + i))).toBe(true);
    // the file is full of unfinished runs: a further run is refused, and nothing is reset
    for (let round = 0; round < 3; round++) {
      expect(s.record("run-extra", 1, at(5000 + round))).toBe(false);
      expect(s.problem).toMatch(/full/);
    }
    expect(s.starts("run-extra", 1)).toBe(0);
    expect(open(file).starts("run-0", 1)).toBe(MAX_POST_RESUME_STARTS - 1);
    // a run that is counted again keeps its count (the cap is for new runs)
    expect(s.record("run-0", 1, at(6000))).toBe(true);
    expect(s.starts("run-0", 1)).toBe(MAX_POST_RESUME_STARTS);
  });

  it("retain drops only the counts of runs that are finished, and keeps the others", () => {
    const file = join(tmp(), "r", "w.json");
    const s = open(file);
    s.record("finished", 1, at(1));
    s.record("exhausted", 1, at(2));
    s.record("exhausted", 1, at(3));
    s.record("exhausted", 1, at(4));
    s.retain((id) => (id === "finished" ? "drop" : "keep"));
    expect(s.starts("finished", 1)).toBe(0);
    expect(s.starts("exhausted", 1)).toBe(MAX_POST_RESUME_STARTS);
    const again = open(file);
    expect(again.starts("finished", 1)).toBe(0);
    expect(again.starts("exhausted", 1)).toBe(MAX_POST_RESUME_STARTS);
    expect(again.record("new", 1, at(5))).toBe(true);
  });
});
