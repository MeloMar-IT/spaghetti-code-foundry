import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { failedFixes, type FixFailure } from "../src/monitor/breaker.js";
import type { Finding } from "../src/monitor/findings.js";
import { deliverFixFailures, queueFixFailures, readOutbox, type DeliverOptions } from "../src/monitor/fix-outbox.js";
import { olderRepairFile, resetRepairMemory } from "../src/monitor/repair-log.js";
import type { RunBrief } from "../src/engine/state.js";

const at = (min: number) => new Date(Date.UTC(2026, 9, 1, 12, min));
const finding: Finding = {
  detector: "restart-loop", fingerprint: "restart-loop|a", severity: "critical", summary: "s", about: "foundry", evidence: {},
  firstSeen: at(0).toISOString(), lastSeen: at(0).toISOString(), count: 1, gone: false,
  report: { repo: "acme/app", issue: 12, url: "https://example.invalid/12", at: at(0).toISOString(), seen: 1 },
};
const run = (id: string, finished: number): RunBrief => ({
  runId: id, dirName: id, flow: "issue-gitflow", status: "failed", startedAt: at(finished - 5).toISOString(), finishedAt: at(finished).toISOString(),
  runDir: `/x/${id}`, updatedAt: at(finished).toISOString(), githubRepo: "acme/app", issue: "12",
});
const counted = (): FixFailure[] => failedFixes([finding], [run("r1", 10)]).failed;

describe("the unsent fix-failed events", () => {
  let dir: string;
  let file: string;
  let logFiles: string[];
  let repairFile: string;
  let errors: string[];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "outbox-"));
    file = join(dir, "monitor-unsent.json");
    logFiles = [join(dir, "monitor-log.1.jsonl"), join(dir, "monitor-log.jsonl")];
    repairFile = join(dir, "monitor-repairs.jsonl");
    errors = [];
    resetRepairMemory();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const deliver = (over: Partial<DeliverOptions> = {}) =>
    deliverFixFailures({ now: at(20), ask: () => false, onLogError: (m) => errors.push(m), file, logFiles, repairFile, ...over });
  const lines = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : []);
  const logged = () => logFiles.flatMap(lines);
  const repairs = () => [olderRepairFile(repairFile), repairFile].flatMap(lines);
  /** A path inside a regular file can never be written. */
  const unwritable = (name: string) => {
    writeFileSync(join(dir, "plain"), "x");
    return join(dir, "plain", name);
  };
  const rotate = (path: string, older: string) => {
    for (let i = 0; i < 2; i++) {
      if (existsSync(path)) renameSync(path, older);
      writeFileSync(path, "");
    }
  };

  it("queues the same count once, however often it is counted before the counts are saved", () => {
    queueFixFailures(counted(), file);
    queueFixFailures(counted(), file);
    expect(readOutbox(file)).toEqual([{ id: expect.stringMatching(/^[0-9a-f]{16}$/), detector: "restart-loop", fingerprint: "restart-loop|a", repo: "acme/app", issue: 12, count: 1, at: at(10).toISOString() }]);
  });

  it("keeps every event until it is delivered", () => {
    let list = [finding];
    for (let i = 1; i <= 25; i++) {
      const next = failedFixes(list, [run(`r${i}`, i)]);
      queueFixFailures(next.failed, file);
      list = next.findings;
    }
    expect(readOutbox(file).map((u) => u.count)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
  });

  it("writes no file when there is nothing to queue or deliver", () => {
    queueFixFailures([], file);
    expect(deliver()).toEqual([]);
    expect(existsSync(file)).toBe(false);
  });

  it("writes one log line and one repair line, then nothing more", () => {
    queueFixFailures(counted(), file);
    expect(deliver()).toEqual(["the fix failed: bug story #12 (restart-loop), 1 time"]);
    expect(readOutbox(file)).toEqual([]);
    expect(deliver()).toEqual([]);
    expect(logged()).toHaveLength(1);
    expect(repairs()).toHaveLength(1);
  });

  it("writes nothing twice when the acknowledgement was not saved", () => {
    queueFixFailures(counted(), file);
    const before = readFileSync(file, "utf8");
    deliver();
    writeFileSync(file, before);
    resetRepairMemory(); // a restart
    expect(deliver()).toEqual([]);
    expect(readOutbox(file)).toEqual([]);
    expect(logged()).toHaveLength(1);
    expect(repairs()).toHaveLength(1);
  });

  it("keeps the event while the monitor log cannot be written, and does not repeat the repair line after its file rotated twice", () => {
    queueFixFailures(counted(), file);
    deliver({ logFiles: [logFiles[0]!, unwritable("log.jsonl")] });
    expect(readOutbox(file)).toMatchObject([{ repaired: true }]);
    expect(errors.some((m) => m.includes("monitor log"))).toBe(true);
    rotate(repairFile, olderRepairFile(repairFile));
    deliver();
    expect(readOutbox(file)).toEqual([]);
    expect(logged()).toHaveLength(1);
    expect(repairs()).toEqual([]);
  });

  it("waits while the older log is a folder, and writes once it can be read", () => {
    mkdirSync(logFiles[0]!);
    queueFixFailures(counted(), file);
    expect(deliver()).toEqual([]);
    expect(deliver()).toEqual([]);
    expect(lines(logFiles[1]!)).toEqual([]);
    expect(readOutbox(file)).toMatchObject([{ repaired: true }]);
    expect(readOutbox(file)[0]!.logged).toBeUndefined();
    expect(errors.some((m) => m.includes("monitor log could not be read"))).toBe(true);
    rmSync(logFiles[0]!, { recursive: true });
    expect(deliver()).toEqual(["the fix failed: bug story #12 (restart-loop), 1 time"]);
    expect(logged()).toHaveLength(1);
    expect(readOutbox(file)).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)("never appends to a log that can be written but not read", () => {
    writeFileSync(logFiles[1]!, "");
    chmodSync(logFiles[1]!, 0o200);
    queueFixFailures(counted(), file);
    deliver();
    deliver();
    deliver();
    chmodSync(logFiles[1]!, 0o600);
    expect(logged()).toEqual([]);
    expect(readOutbox(file)).toHaveLength(1);
    deliver();
    expect(logged()).toHaveLength(1);
    expect(readOutbox(file)).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)("does not repeat a logged event after a restart with a read failure", () => {
    queueFixFailures(counted(), file);
    const before = readFileSync(file, "utf8");
    deliver();
    writeFileSync(file, before);
    resetRepairMemory(); // a restart
    chmodSync(logFiles[1]!, 0o200);
    expect(deliver()).toEqual([]);
    chmodSync(logFiles[1]!, 0o600);
    expect(logged()).toHaveLength(1);
    expect(readOutbox(file)).toHaveLength(1);
    expect(deliver()).toEqual([]);
    expect(readOutbox(file)).toEqual([]);
    expect(logged()).toHaveLength(1);
    expect(repairs()).toHaveLength(1);
  });

  it.skipIf(process.getuid?.() === 0)("does not repeat the repair line after a restart with a read failure of the repair log", () => {
    queueFixFailures(counted(), file);
    const before = readFileSync(file, "utf8");
    deliver();
    writeFileSync(file, before);
    resetRepairMemory(); // a restart
    chmodSync(repairFile, 0o200);
    expect(deliver()).toEqual([]);
    chmodSync(repairFile, 0o600);
    expect(readOutbox(file)).toMatchObject([{ logged: true }]);
    expect(readOutbox(file)[0]!.repaired).toBeUndefined();
    expect(errors.some((m) => m.includes("repair log could not be read"))).toBe(true);
    expect(lines(repairFile)).toHaveLength(1);
    expect(deliver()).toEqual([]);
    expect(readOutbox(file)).toEqual([]);
    expect(lines(repairFile)).toHaveLength(1);
    expect(logged()).toHaveLength(1);
  });

  it("waits while the older repair file is a folder, and writes once it can be read", () => {
    mkdirSync(olderRepairFile(repairFile));
    queueFixFailures(counted(), file);
    deliver();
    expect(readOutbox(file)).toMatchObject([{ logged: true }]);
    expect(readOutbox(file)[0]!.repaired).toBeUndefined();
    expect(lines(repairFile)).toEqual([]);
    rmSync(olderRepairFile(repairFile), { recursive: true });
    deliver();
    expect(readOutbox(file)).toEqual([]);
    expect(lines(repairFile)).toHaveLength(1);
  });

  it("keeps the event while the repair log cannot be written, and does not repeat the log line after its file rotated twice", () => {
    queueFixFailures(counted(), file);
    deliver({ repairFile: unwritable("repairs.jsonl") });
    expect(readOutbox(file)).toMatchObject([{ logged: true }]);
    expect(errors.some((m) => m.includes("repair log"))).toBe(true);
    rotate(logFiles[1]!, logFiles[0]!);
    resetRepairMemory();
    expect(deliver()).toEqual([]);
    expect(readOutbox(file)).toEqual([]);
    expect(logged()).toEqual([]);
    expect(repairs()).toHaveLength(1);
  });

  it("starts a new line after a write that stopped halfway, in both logs", () => {
    writeFileSync(logFiles[1]!, '{"at":"cut');
    writeFileSync(repairFile, '{"at":"cut');
    queueFixFailures(counted(), file);
    deliver();
    expect(readOutbox(file)).toEqual([]);
    expect(JSON.parse(lines(logFiles[1]!)[1]!)).toMatchObject({ event: "fix-failed", issue: 12, count: 1 });
    expect(JSON.parse(lines(repairFile)[1]!)).toMatchObject({ repair: "bug-story", result: "failed" });
  });

  it("writes no repair line for a detector that asks first", () => {
    queueFixFailures(counted(), file);
    deliver({ ask: () => true });
    expect(readOutbox(file)).toEqual([]);
    expect(logged()).toHaveLength(1);
    expect(repairs()).toEqual([]);
  });

  it("keeps a file it cannot understand as .broken, and never overwrites one it cannot read", () => {
    writeFileSync(file, "{ cut off");
    expect(readOutbox(file)).toEqual([]);
    expect(readFileSync(`${file}.broken`, "utf8")).toBe("{ cut off");
    mkdirSync(file);
    expect(() => queueFixFailures(counted(), file)).toThrow();
    expect(deliver()).toEqual([]);
    expect(errors.some((m) => m.includes("could not be read"))).toBe(true);
  });

  it("drops a malformed event and keeps the others", () => {
    queueFixFailures(counted(), file);
    const [good] = readOutbox(file);
    const bad = [{ ...good, id: "x" }, { ...good, issue: "12" }, { ...good, count: 0 }, { ...good, at: "no" }, { ...good, repo: 5 }, { ...good, detector: 1 }, null];
    writeFileSync(file, JSON.stringify({ version: 1, events: [good, ...bad] }));
    expect(readOutbox(file)).toEqual([good]);
  });
});
