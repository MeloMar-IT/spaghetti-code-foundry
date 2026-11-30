// Run only by tests/keychain-check.test.ts. KEYCHAIN_CASE: "clean" (no refused call), "refused" (a refused call that
// the test catches), "refused-leak" (the same, and a process left behind) or "refused-late" (no call in the test, a
// process left behind, and a refusal recorded by another process while the check waits). KEYCHAIN_DIR gets the pid file.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { findKey } from "../../../src/credentials/keychain.js";
import { stubbornArgs } from "../../helpers/stray-tag.js";

const mode = process.env.KEYCHAIN_CASE;

it(`runs the ${mode} case`, async () => {
  if (mode === "clean") return;
  if (mode !== "refused-late") {
    // the explicit path reaches the guard on every system
    process.env.SCF_SECURITY_BIN = "/usr/bin/security";
    expect(() => findKey("keychain-check")).toThrow(expect.objectContaining({ name: "KeyError", code: "unsupported" }));
  }
  if (mode === "refused") return;
  const pidFile = join(process.env.KEYCHAIN_DIR!, "stubborn.pid");
  spawn("sh", stubbornArgs(pidFile), { detached: true, stdio: "ignore" }).unref();
  while (!(existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"))) await new Promise((r) => setTimeout(r, 25));
  if (mode === "refused-late") {
    // a child that records a refusal after the first read and ends: the check waits for the stubborn child meanwhile
    const writer = `setTimeout(() => require("fs").appendFileSync(process.env.REFUSALS, JSON.stringify({ pid: 1, op: "late-op" }) + "\\n"), 1000)`;
    spawn(process.execPath, ["-e", writer], { env: { ...process.env, REFUSALS: process.env.SCF_TEST_KEYCHAIN_REFUSALS }, stdio: "ignore" }).unref();
  }
});
