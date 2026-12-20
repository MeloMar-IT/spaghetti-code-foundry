import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DependencyTries, dependencyTriesFor } from "../src/queue/dependency-tries.js";

const MIN = 60_000;

describe("the tries of the one retry after a container service outage", () => {
  it("waits 5, 15 and 45 minutes and stops after 4 tries", () => {
    const tries = new DependencyTries();
    expect(tries.mayTry("a", 0)).toBe(true);
    let at = 0;
    for (const [n, wait] of [[1, 5], [2, 15], [3, 45]] as const) {
      expect(tries.queued("a", at)).toBe(n);
      expect(tries.mayTry("a", at + wait * MIN - 1)).toBe(false);
      at += wait * MIN;
      expect(tries.mayTry("a", at)).toBe(true);
    }
    expect(tries.queued("a", at)).toBe(tries.max);
    expect(tries.mayTry("a", at + 600 * MIN)).toBe(false);
    expect(tries.mayTry("b", at)).toBe(true);
  });

  it("is shared per scheduler", () => {
    const scheduler = {};
    expect(dependencyTriesFor(scheduler)).toBe(dependencyTriesFor(scheduler));
    expect(dependencyTriesFor({})).not.toBe(dependencyTriesFor(scheduler));
  });

  it("forgets the runs that no longer wait for the retry, also when no try is left", () => {
    const dir = mkdtempSync(join(tmpdir(), "factory-dependency-tries-"));
    try {
      const at = "2026-10-07T10:00:00Z";
      const write = (id: string, over: Record<string, unknown> = {}) => {
        mkdirSync(join(dir, id), { recursive: true });
        writeFileSync(join(dir, id, "run.json"), JSON.stringify({
          runId: id, flow: "f", status: "failed", reason: 'step "plan" failed: Cannot reach the container service: x', startedAt: at,
          vars: {}, history: [], state: { next: "plan", steps: {}, visits: {} }, totalCostUsd: 0, ...over,
        }));
      };
      const ids = ["20261007-100000-0001", "20261007-100000-0002", "20261007-100000-0003", "20261007-100000-0004", "20261007-100000-0005"];
      const [waits, retried, succeeded, archived, gone] = ids as [string, string, string, string, string];
      write(waits);
      write(retried, { dependencyRetriedAt: at });
      write(succeeded, { status: "succeeded", reason: undefined });
      write(archived, { archivedAt: at });
      const tries = new DependencyTries();
      for (const id of ids) for (let n = 0; n < tries.max; n++) tries.queued(id, 0);
      tries.prune(dir);
      expect(ids.map((id) => tries.mayTry(id, 0))).toEqual([false, true, true, true, true]);
      expect(tries.queued(gone, 0)).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
