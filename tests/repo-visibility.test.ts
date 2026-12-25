import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoVisibility } from "../src/github.js";
import { countStoriesMade, writeLog } from "../src/monitor/guard.js";

// repoVisibility: only a confirmed `private: true` is private; every doubt is "unknown". No GitHub, no process: `run` is a stand-in for gh.

type Run = NonNullable<Parameters<typeof repoVisibility>[1]>["run"];
const answers = (text: string): { run: Run; calls: string[][]; timeouts: (number | undefined)[] } => {
  const calls: string[][] = [];
  const timeouts: (number | undefined)[] = [];
  return { calls, timeouts, run: async (args, _env, timeoutMs) => { calls.push(args); timeouts.push(timeoutMs); return text; } };
};

describe("repoVisibility", () => {
  it("reads a private and a public repository, with a time limit on the call", async () => {
    const priv = answers('{"private":true}');
    expect(await repoVisibility("acme/shop", { run: priv.run })).toBe("private");
    expect(priv.calls).toEqual([["api", "repos/acme/shop"]]);
    expect(priv.timeouts[0]).toBeGreaterThan(0);
    expect(await repoVisibility("acme/shop", { run: answers('{"private":false}').run })).toBe("public");
  });

  it("is unknown for a failed call, a time-out and every answer that is not a boolean `private`", async () => {
    expect(await repoVisibility("acme/shop", { run: async () => { throw new Error("HTTP 404"); } })).toBe("unknown");
    for (const text of ["", "not json", "[]", "null", "{}", '{"private":"true"}', '{"private":1}', '{"visibility":"private"}']) {
      expect(await repoVisibility("acme/shop", { run: answers(text).run }), text).toBe("unknown");
    }
  });

  it("makes no call for a name that is not a repository", async () => {
    const spy = answers('{"private":true}');
    for (const name of ["", "acme", "acme/shop/extra", "acme/shop --flag", "../x", "owner/repo", "a b/c"]) {
      expect(await repoVisibility(name, { run: spy.run }), name).toBe("unknown");
    }
    expect(spy.calls).toEqual([]);
  });
});

describe("countStoriesMade", () => {
  it("counts the story-made lines since a time, of one detector or of all, and skips broken lines and missing files", () => {
    const dir = mkdtempSync(join(tmpdir(), "story-count-"));
    try {
      const file = join(dir, "monitor-log.jsonl");
      const day1 = new Date("2026-01-09T10:00:00.000Z");
      const day2 = new Date("2026-01-10T10:00:00.000Z");
      writeLog({ event: "story-made", detector: "product-fault", fingerprint: "a", repo: "acme/shop", issue: 1 }, { file, now: day1 });
      writeLog({ event: "story-made", detector: "product-fault", fingerprint: "b", repo: "acme/shop", issue: 2 }, { file, now: day2 });
      writeLog({ event: "story-made", detector: "restart-loop", fingerprint: "c", repo: "acme/app", issue: 3 }, { file, now: day2 });
      writeLog({ event: "story-skipped", detector: "product-fault", reason: "off" }, { file, now: day2 });
      appendFileSync(file, '{"at":"2026-01-10T11:00:00.000Z","event":"story-made" broken\n');
      const from = new Date("2026-01-10T00:00:00.000Z");
      expect(countStoriesMade(from, { files: [join(dir, "missing.jsonl"), file] })).toBe(2);
      expect(countStoriesMade(from, { files: [file], detector: "product-fault" })).toBe(1);
      expect(countStoriesMade(new Date("2026-01-09T00:00:00.000Z"), { files: [file], detector: "product-fault" })).toBe(2);
      expect(countStoriesMade(new Date("2026-01-11T00:00:00.000Z"), { files: [file] })).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
