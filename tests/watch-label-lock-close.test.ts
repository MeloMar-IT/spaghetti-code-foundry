import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WatcherSchema } from "../src/config.js";
import { closedMark, noteSeenClosed, seenClosedAfter } from "../src/queue/closed-seen.js";
import { Watcher } from "../src/queue/watcher.js";
import { LocalStore } from "../src/stories/local-store.js";
import { formatStoryFile } from "../src/stories/story-file.js";
import { LOCK_FILE } from "../src/stories/story-lock.js";

// A label write that waits for the story lock of a local project checks again, under the lock, that the issue was not closed (#1337).
const REPO = "acme/app";
const WORKING = "factory:working";
const DONE = "factory:done";
type Access = {
  correctLabel(n: number, label: string | undefined, runId: string, remove: string[], o?: { alive?: () => void; skipIf?: () => boolean }): Promise<void>;
  labelUnlessClosed(n: number, label: string | undefined, remove: string[], mark: number, alive: () => void): Promise<boolean>;
};

let dir: string;
let lock: string;
let storyFile: string;
let local: LocalStore;
let setLabels: ReturnType<typeof vi.spyOn>;
let w: Watcher;
let issue = 4;

beforeEach(() => {
  issue += 1; // the closed-seen record is shared by the process: every test has its own issue
  dir = mkdtempSync(join(tmpdir(), "label-lock-"));
  const folder = join(dir, ".scf", "stories");
  mkdirSync(folder, { recursive: true });
  storyFile = join(folder, `${issue}-s.md`);
  writeFileSync(storyFile, formatStoryFile({ number: issue, title: "S", state: "open", kind: "story", labels: [WORKING], dependsOn: [], body: "", comments: [] }));
  lock = join(folder, LOCK_FILE);
  local = new LocalStore(dir, REPO, { commit: false, lockPollMs: 5, lockWaitMs: 5000 });
  setLabels = vi.spyOn(local, "setLabels");
  w = new Watcher(WatcherSchema.parse({ id: "w", github_repo: REPO, flow: "github-issue" }), { scheduler: {} as never, runsDir: dir, repo: dir, log: () => {} });
  Object.defineProperty(w, "store", { get: () => local });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const labels = (): string => readFileSync(storyFile, "utf8").split("\n").filter((l) => l.includes("factory:")).join("|");
const hold = () => writeFileSync(lock, `${process.pid} other\n`);
/** Starts `call` while someone else holds the lock, runs `during` once the write waits, then releases the lock. */
async function underLock<T>(call: () => Promise<T>, during: () => void): Promise<T> {
  hold();
  const p = call();
  await vi.waitFor(() => expect(setLabels).toHaveBeenCalled());
  during();
  rmSync(lock);
  return p;
}

describe("correctLabel under the story lock", () => {
  it("closed while the write waited: nothing is written and nothing fails", async () => {
    const before = labels();
    const mark = closedMark();
    await underLock(() => (w as unknown as Access).correctLabel(issue, DONE, "r1", [WORKING], { skipIf: () => seenClosedAfter(REPO, issue, mark) }), () => noteSeenClosed(REPO, issue));
    expect(labels()).toBe(before);
  });
  it("control: not closed, the label is written", async () => {
    const mark = closedMark();
    await underLock(() => (w as unknown as Access).correctLabel(issue, DONE, "r1", [WORKING], { skipIf: () => seenClosedAfter(REPO, issue, mark) }), () => undefined);
    expect(labels()).toContain(DONE);
    expect(labels()).not.toContain(WORKING);
  });
});

describe("labelUnlessClosed under the story lock", () => {
  it("closed while the write waited: false, nothing written", async () => {
    const before = labels();
    const mark = closedMark();
    const wrote = await underLock(() => (w as unknown as Access).labelUnlessClosed(issue, DONE, [WORKING], mark, () => undefined), () => noteSeenClosed(REPO, issue));
    expect(wrote).toBe(false);
    expect(labels()).toBe(before);
  });
  it("control: not closed, true and written", async () => {
    const wrote = await underLock(() => (w as unknown as Access).labelUnlessClosed(issue, DONE, [WORKING], closedMark(), () => undefined), () => undefined);
    expect(wrote).toBe(true);
    expect(labels()).toContain(DONE);
  });
  it("a check given up while it waited rejects and writes nothing", async () => {
    const before = labels();
    let gone = false;
    const alive = () => { if (gone) throw new Error("this check was given up"); };
    hold();
    const p = (w as unknown as Access).labelUnlessClosed(issue, DONE, [WORKING], closedMark(), alive);
    const failed = expect(p).rejects.toThrow(/given up/);
    await vi.waitFor(() => expect(setLabels).toHaveBeenCalled());
    gone = true;
    rmSync(lock);
    await failed;
    expect(labels()).toBe(before);
  });
});
