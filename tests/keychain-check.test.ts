// The check for refused Keychain calls at the end of the suite (tests/global-setup.ts), in a small suite that is run for real.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, type TestContext } from "vitest";
import { Watched } from "./helpers/stray-procs.js";

function runSuite(mode: "clean" | "refused" | "refused-leak" | "refused-late", onTestFinished: TestContext["onTestFinished"]) {
  const dir = mkdtempSync(join(tmpdir(), "keychain-check-"));
  const watched = new Watched();
  onTestFinished(() => {
    watched.kill(); // before the folder goes: it reads the pid file
    rmSync(dir, { recursive: true, force: true });
  });
  watched.file(join(dir, "stubborn.pid"));
  const env: NodeJS.ProcessEnv = { ...process.env, KEYCHAIN_CASE: mode, KEYCHAIN_DIR: dir };
  for (const k of Object.keys(env)) if (k.startsWith("VITEST")) delete env[k];
  const child = spawn(process.execPath, [resolve("node_modules/vitest/vitest.mjs"), "run", "--config", "tests/fixtures/keychain-check/vitest.config.ts"], { env, stdio: ["ignore", "pipe", "pipe"] });
  watched.pid(child.pid!);
  let out = "";
  child.stdout.on("data", (d) => (out += String(d)));
  child.stderr.on("data", (d) => (out += String(d)));
  const pid = () => Number(readFileSync(join(dir, "stubborn.pid"), "utf8"));
  return new Promise<{ code: number | null; out: string; pid: typeof pid }>((done) => child.on("close", (code) => done({ code, out, pid })));
}

describe("the check for refused Keychain calls", () => {
  it("passes a run with no refused call", async ({ onTestFinished }) => {
    const r = await runSuite("clean", onTestFinished);
    expect(r.out).toContain("1 passed");
    expect(r.out).not.toContain("were refused");
    expect(r.code).toBe(0);
  }, 45_000);

  it("fails a run whose test passes after it caught a refusal", async ({ onTestFinished }) => {
    const r = await runSuite("refused", onTestFinished);
    expect(r.out).toContain("1 passed");
    expect(r.out).toContain("1 Keychain call(s) were refused");
    expect(r.out).toContain(": find-generic-password");
    expect(r.code).not.toBe(0);
  }, 45_000);

  it.skipIf(process.platform === "win32")("fails a run whose refusal is recorded while the check waits for a process", async ({ onTestFinished }) => {
    const r = await runSuite("refused-late", onTestFinished);
    expect(r.out).toContain("1 Keychain call(s) were refused");
    expect(r.out).toContain(": late-op");
    expect(r.code).not.toBe(0);
  }, 45_000);

  it.skipIf(process.platform === "win32")("reports the refusals before the processes left behind, and still kills them", async ({ onTestFinished }) => {
    const r = await runSuite("refused-leak", onTestFinished);
    const refused = r.out.indexOf("1 Keychain call(s) were refused");
    expect(refused).toBeGreaterThanOrEqual(0);
    expect(r.out.indexOf("processes started by the tests were still running")).toBeGreaterThan(refused);
    expect(r.code).not.toBe(0);
    const pid = r.pid();
    expect(() => process.kill(pid, 0)).toThrow();
  }, 45_000);
});
