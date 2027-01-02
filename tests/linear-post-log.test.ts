import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JiraPostLog, nodePostLogFiles, type PostLogFiles } from "../src/queue/jira-post-log.js";
import { fakeUuid } from "./fixtures/fake-linear.js";

// The strict post log (used by Linear, #1747) writes asynchronously: the file is written while the event loop runs, the writes of one file
// go one after the other, and a synchronous change is refused while a write is pending. Storage is held and failed by a fake file seam.
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "linear-post-log-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The storage seam with its writes held until `release()`; `failNext` makes the next write fail. */
function heldStorage() {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const st = { failNext: false, writes: 0 };
  const files: PostLogFiles = {
    ...nodePostLogFiles,
    writeFile: async (file, text) => {
      st.writes++;
      await held;
      if (st.failNext) {
        st.failNext = false;
        throw new Error("disk full");
      }
      return nodePostLogFiles.writeFile(file, text);
    },
  };
  return { files, st, release };
}

const U1 = fakeUuid(2, 1);
const U2 = fakeUuid(2, 2);

describe("the strict post log, written asynchronously", () => {
  it("does not change the file until the held write ends, and refuses synchronous changes while it is pending", async () => {
    const file = join(dir, "held.json");
    const { files, release } = heldStorage();
    const log = new JiraPostLog(file, "Linear post log", true, files);
    const pending = log.replaceAsync("r1", [U1, "started"]);
    // the file is not there yet: the write is held
    expect(existsSync(file)).toBe(false);
    expect(log.add("r1", "plan-1")).toBe(false); // refused while the write is pending
    expect(log.replace("r1", ["other"])).toBe(false);
    release();
    expect(await pending).toBe("saved");
    const saved = JSON.parse(readFileSync(file, "utf8")) as { runs: Record<string, string[]> };
    expect(saved.runs.r1).toEqual([U1, "started"]);
    expect(log.add("r1", "plan-1")).toBe(true); // once the write ended, sync changes work again
  });

  it("goes back to the keys before when the write fails, and keeps the old file", async () => {
    const file = join(dir, "failed.json");
    writeFileSync(file, JSON.stringify({ version: 1, runs: { r1: ["started"] } }));
    const { files, st, release } = heldStorage();
    const log = new JiraPostLog(file, "Linear post log", true, files);
    st.failNext = true;
    const pending = log.replaceAsync("r1", [U1]);
    release();
    expect(await pending).toBe("failed");
    expect(log.keys("r1")).toEqual(["started"]);
    expect(JSON.parse(readFileSync(file, "utf8")).runs.r1).toEqual(["started"]);
    expect(log.problem).toContain("cannot be written");
    expect(log.problem).toContain("Linear post log");
  });

  it("keeps every exact key of a run: a strict log never folds them into a mark", async () => {
    const file = join(dir, "exact.json");
    const { files, release } = heldStorage();
    const log = new JiraPostLog(file, "Linear post log", true, files);
    const keys = Array.from({ length: 101 }, (_, i) => `ignored:${fakeUuid(2, i + 1)}`);
    const pending = log.replaceAsync("r1", keys);
    release();
    expect(await pending).toBe("saved");
    expect(log.keys("r1")).toHaveLength(101);
    expect(JSON.parse(readFileSync(file, "utf8")).runs.r1).toHaveLength(101);
  });

  it("a blocked log is read again when it is opened after the file is repaired, and the keys of the repaired file are kept", () => {
    const file = join(dir, "repaired.json");
    writeFileSync(file, "{ not a post log");
    expect(new JiraPostLog(file, "Linear post log", true).blocked).toBe(true);
    writeFileSync(file, JSON.stringify({ version: 1, runs: { r1: ["started"] } }));
    const again = new JiraPostLog(file, "Linear post log", true);
    expect(again.blocked).toBe(false);
    expect(again.keys("r1")).toEqual(["started"]);
  });

  it("refuses a write when the log is blocked, so nothing is written over an unreadable file", async () => {
    const file = join(dir, "blocked.json");
    writeFileSync(file, "{ not a post log");
    const log = new JiraPostLog(file, "Linear post log", true);
    expect(log.blocked).toBe(true);
    expect(await log.replaceAsync("r1", [U2])).toBe("failed");
    expect(readFileSync(file, "utf8")).toBe("{ not a post log");
  });
});
