import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { POST_RESUMES_MAX_ENTRIES, PostResumeStarts } from "../src/queue/pr-review-resumes.js";
import { MAX_POST_RESUME_STARTS } from "../src/queue/pr-review-watch.js";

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
    s.retain(() => false);
    expect(s.starts("run-1", 1)).toBe(1);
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
    s.retain((id) => id !== "finished");
    expect(s.starts("finished", 1)).toBe(0);
    expect(s.starts("exhausted", 1)).toBe(MAX_POST_RESUME_STARTS);
    const again = open(file);
    expect(again.starts("finished", 1)).toBe(0);
    expect(again.starts("exhausted", 1)).toBe(MAX_POST_RESUME_STARTS);
    expect(again.record("new", 1, at(5))).toBe(true);
  });
});
