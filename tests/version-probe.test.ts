import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runVersionProbe } from "../src/steps/claude.js";

/**
 * The version probes of a run run real programs here (no fakes): a node process that ignores SIGTERM, which only a SIGKILL
 * at the timeout can stop, and a plain one that answers.
 */
let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "version-probe-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const isGone = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
};

describe("the version probe of the Claude Code program", () => {
  it("gives the text of a program that answers", async () => {
    expect(await runVersionProbe(process.execPath, ["-e", "console.log('2.1.0 (Claude Code)')"], 10_000)).toBe("2.1.0 (Claude Code)\n");
  });

  it("kills a program that ignores SIGTERM at the timeout, and rejects", async () => {
    const pidFile = join(tmp, "pid");
    const script = join(tmp, "stubborn.mjs");
    writeFileSync(
      script,
      [
        'import { writeFileSync } from "node:fs";',
        'process.on("SIGTERM", () => {});',
        `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    await expect(runVersionProbe(process.execPath, [script], 300)).rejects.toThrow();
    // the callback runs once the process has ended: it must be gone, not still running
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(pid).toBeGreaterThan(0);
    expect(isGone(pid)).toBe(true);
  });
});
