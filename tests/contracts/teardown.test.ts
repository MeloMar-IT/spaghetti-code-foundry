// The cleanup of a test whose work hangs (#1609): bounded, complete, and it never hides the error of the test body.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { startGithubStub } from "./github-api-stub.js";
import { tearDown, within, type CleanupStage } from "./teardown.js";

const never = () => new Promise<never>(() => {});

describe("within", () => {
  it("gives the result of work that settles, and rejects by name when it does not", async () => {
    await expect(within(Promise.resolve("next"), 1000, "queue")).resolves.toBe("next");
    await expect(within(Promise.reject(new Error("boom")), 1000, "queue")).rejects.toThrow("boom");
    await expect(within(never(), 20, "queue")).rejects.toThrow("queue did not finish within 20 ms");
  });
});

describe("tearDown", () => {
  it("runs every stage after one that throws, rejects or hangs, and keeps the body's error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "teardown-"));
    process.env.TEARDOWN_PROBE = "set";
    let failures: string[] = [];
    const stages: CleanupStage[] = [
      ["stop", () => { throw new Error("stop failed"); }],
      ["release", () => Promise.reject(new Error("release failed"))],
      ["drain", never],
      ["restore", () => delete process.env.TEARDOWN_PROBE],
      ["remove", () => rmSync(dir, { recursive: true, force: true })],
    ];
    const body = async () => {
      try {
        throw new Error("the body failed");
      } finally {
        failures = await tearDown(stages, 20);
      }
    };
    await expect(body()).rejects.toThrow("the body failed");
    expect(failures).toEqual(["stop: stop failed", "release: release failed", "drain: drain did not finish within 20 ms"]);
    expect(process.env.TEARDOWN_PROBE).toBeUndefined();
    expect(existsSync(dir)).toBe(false);
  });
});

describe("tearDown on a blocked call", () => {
  it("closing the stub ends a request it holds, and the environment and folder are still restored", async () => {
    const dir = mkdtempSync(join(tmpdir(), "teardown-stub-"));
    const stub = await startGithubStub({ labels: [], issue: 6 });
    stub.stall();
    // A request the stub holds: it gets no answer until the stub closes.
    const url = new URL(stub.url);
    const ended = new Promise<string>((resolve) => {
      const req = request({ host: url.hostname, port: url.port, path: "/graphql", method: "POST", headers: { "content-type": "application/json" } });
      req.on("error", () => resolve("closed"));
      req.on("response", () => resolve("answered"));
      req.end("{}");
    });
    await vi.waitFor(() => expect(stub.held().length).toBe(1), { timeout: 5_000 });
    process.env.TEARDOWN_PROBE = "set";
    const failures = await tearDown([
      ["release", () => stub.close()],
      ["drain", () => ended.then((how) => expect(how).toBe("closed"))],
      ["restore", () => delete process.env.TEARDOWN_PROBE],
      ["remove", () => rmSync(dir, { recursive: true, force: true })],
    ], 10_000);
    expect(failures).toEqual([]);
    // The stub marks the held request closed on its own server event, which may come just after the client's error.
    await vi.waitFor(() => expect(stub.held()[0]?.closed).toBe(true), { timeout: 5_000 });
    expect(process.env.TEARDOWN_PROBE).toBeUndefined();
    expect(existsSync(dir)).toBe(false);
  });

  it("a child that is blocked is ended by its release stage before the folder goes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "teardown-child-"));
    const child: ChildProcess = spawn(process.execPath, ["-e", "process.stdout.write('ready'); setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      // Wait for the child to say it is blocked, not for a fixed time.
      const ready = new Promise<void>((resolve, reject) => {
        child.stdout?.once("data", () => resolve());
        child.once("error", reject);
      });
      await ready;
      const exited = new Promise<NodeJS.Signals | number | null>((resolve) => child.once("exit", (code, signal) => resolve(signal ?? code)));
      const failures = await tearDown([
        ["release", () => { child.kill("SIGKILL"); }],
        ["drain", () => exited],
        ["remove", () => rmSync(dir, { recursive: true, force: true })],
      ], 10_000);
      expect(failures).toEqual([]);
      expect(child.killed).toBe(true);
      expect(existsSync(dir)).toBe(false);
    } finally {
      child.kill("SIGKILL");
    }
  });
});
