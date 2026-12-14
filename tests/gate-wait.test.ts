import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitForFile, waitUntil } from "./helpers/gate-wait.js";

describe("test wait loops end by themselves", () => {
  it("ends when the file appears, and at once when its folder is gone", () => {
    const dir = mkdtempSync(join(tmpdir(), "factory-gate-"));
    writeFileSync(join(dir, "go"), "");
    const wait = () => execFileSync("sh", ["-c", waitForFile(dir, "go")], { timeout: 5_000 });
    expect(wait).not.toThrow();
    rmSync(dir, { recursive: true, force: true });
    expect(wait).not.toThrow();
  });

  describe("waitUntil", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("resolves once its check becomes true", async () => {
      let flag = false;
      setTimeout(() => (flag = true), 30);
      const done = waitUntil(() => flag, "the flag");
      await vi.advanceTimersByTimeAsync(100);
      await expect(done).resolves.toBeUndefined();
      expect(flag).toBe(true);
    });

    it("rejects at its time limit and names what it waited for", async () => {
      const done = waitUntil(() => false, "the flag", 50);
      const failed = expect(done).rejects.toThrow(/timed out after 50 ms waiting for the flag/);
      let settled = false;
      void done.then(() => (settled = true), () => (settled = true));
      // checks run every 20 ms, so the first check at or after 50 ms (at 60 ms) is the one that rejects
      await vi.advanceTimersByTimeAsync(59);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      await failed;
    });
  });

  it("no test waits for a file in a loop without an end", () => {
    const dir = join(import.meta.dirname);
    const endless = readdirSync(dir).filter((f) => f.endsWith(".ts"))
      .flatMap((f) => readFileSync(join(dir, f), "utf8").split("\n").map((l, i) => ({ f, i: i + 1, l })))
      .filter(({ l }) => /while \[ ! -[ef] /.test(l) && !/-lt \d/.test(l))
      .map(({ f, i }) => `${f}:${i}`);
    expect(endless).toEqual([]);
  });
});
