import { describe, expect, it } from "vitest";
import { CHECK_GRACE_MS, checkDeadlineMs, childCheck, outputForwarder } from "../src/plugins/check-run.js";
import { REGISTER_TIMEOUT_MS } from "../src/plugins/load.js";
import { resolve } from "node:path";
import { startStallGuard } from "../src/plugins/stall-guard.js";

// The parts of `scf plugins check` that need no process (the process cases are in plugins-check-process.test.ts).

describe("outputForwarder", () => {
  it("joins a line split across chunks, drops a trailing CR and flushes the last line on end()", () => {
    const lines: string[] = [];
    const f = outputForwarder((l) => void lines.push(l));
    f.push(Buffer.from("hel"));
    f.push(Buffer.from("lo\r\nwor"));
    f.push(Buffer.from("ld"));
    expect(lines).toEqual(["hello"]);
    f.end();
    expect(lines).toEqual(["hello", "world"]);
  });

  it("keeps the lines of two streams apart", () => {
    const lines: string[] = [];
    const f = outputForwarder((l) => void lines.push(l));
    f.push(Buffer.from("a"), "out");
    f.push(Buffer.from("b\n"), "err");
    f.push(Buffer.from("c\n"), "out");
    expect(lines).toEqual(["b", "ac"]);
  });

  it("stops after the cap with one line that says the rest is left out", () => {
    const lines: string[] = [];
    const f = outputForwarder((l) => void lines.push(l), 10);
    f.push(Buffer.from("12345\n6789"));
    f.push(Buffer.from("0abc\nmore\n"));
    f.push(Buffer.from("again\n"));
    f.end();
    expect(lines).toEqual(["12345", "6789", "(more plugin output left out)"]);
  });
});

describe("childCheck", () => {
  const good = resolve("tests/fixtures/plugins/async.mjs");

  it("gives the view of a good plugin, without its options", async () => {
    const r = await childCheck({ entries: [{ module: good, options: { token: "fake-option-value" } }], blockedDirs: [] });
    expect(r).toHaveProperty("view");
    expect(JSON.stringify(r)).not.toContain("fake-option-value");
  });

  it("gives an error for a request it cannot read", async () => {
    expect(await childCheck({ entries: "no" })).toEqual({ error: "the plugin check got a request it cannot read" });
  });

  it("gives the first line of the reason a plugin is refused", async () => {
    const r = await childCheck({ entries: [{ module: resolve("tests/fixtures/plugins/no-register.mjs"), options: {} }], blockedDirs: [] });
    expect(r).toMatchObject({ error: expect.stringContaining("register(api)") });
  });
});

describe("startStallGuard", () => {
  it("fails the start when the thread dies while starting", async () => {
    await expect(startStallGuard({ source: 'throw new Error("no guard");' })).rejects.toThrow(/stall guard/);
  });

  it("fails the start when the thread never says it is ready", async () => {
    await expect(startStallGuard({ source: "setInterval(() => {}, 1000);", startWaitMs: 300 })).rejects.toThrow(/did not start/);
  });

  it("refuses to arm after the thread is gone", async () => {
    const guard = await startStallGuard({ source: 'import { parentPort } from "node:worker_threads"; parentPort.postMessage("ready"); process.exit(0);' });
    await new Promise((r) => setTimeout(r, 200));
    expect(() => guard.arm("x", 100)).toThrow(/stall guard/);
  });
});

describe("checkDeadlineMs", () => {
  it("allows import and register(api) of every plugin, and the start", () => {
    expect(checkDeadlineMs(2)).toBe(2 * 2 * REGISTER_TIMEOUT_MS + CHECK_GRACE_MS);
  });
});
