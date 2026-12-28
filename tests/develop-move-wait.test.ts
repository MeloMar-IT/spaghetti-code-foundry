import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// tools/develop-move-wait.mjs ends the git calls it makes, and the helpers those start, when a call times out and when it is
// cancelled (#1972). A fake git starts a background process (a stand-in for git's SSH helper) and then hangs; the test checks
// that the descendant is gone. Real processes, but no network: the fake git never reaches a remote.
const TOOL = resolve("tools/develop-move-wait.mjs");
const BASE = "1".repeat(40);
const HANG_GIT = [
  "#!/bin/sh",
  "sleep 300 &",
  'echo $! > "$PIDFILE"',
  "sleep 300",
  "",
].join("\n");

let tmp: string;
let pidFile: string;
const started: ChildProcess[] = [];

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "develop-move-wait-"));
  pidFile = join(tmp, "helper.pid");
  mkdirSync(join(tmp, "bin"));
  writeFileSync(join(tmp, "bin", "git"), HANG_GIT);
  chmodSync(join(tmp, "bin", "git"), 0o755);
});
afterEach(() => {
  for (const c of started.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
  const pid = helperPid();
  if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL"); // never leave the helper behind, also when a test failed
  rmSync(tmp, { recursive: true, force: true });
});

function helperPid(): number | undefined {
  return existsSync(pidFile) ? Number.parseInt(readFileSync(pidFile, "utf8"), 10) : undefined;
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
/** Waits for an event: the condition turns true (checked every 20 ms, at most 10 s). */
async function until(ok: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(ok(), what).toBe(true);
}

function startTool(visitSec: string): { child: ChildProcess; done: Promise<{ code: number | null; out: string }> } {
  const child = spawn(process.execPath, [TOOL, "develop", BASE, String(Math.floor(Date.now() / 1000) + 3600)], {
    env: {
      ...process.env,
      PATH: `${join(tmp, "bin")}:${process.env.PATH}`,
      PIDFILE: pidFile,
      FACTORY_DEVELOP_MOVE_POLL_SEC: "0.05",
      FACTORY_DEVELOP_MOVE_VISIT_SEC: visitSec,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  started.push(child);
  let out = "";
  child.stdout?.on("data", (d) => (out += d));
  child.stderr?.on("data", (d) => (out += d));
  const done = new Promise<{ code: number | null; out: string }>((res) => child.on("close", (code) => res({ code, out })));
  return { child, done };
}

describe("develop-move-wait: the git calls end with their helpers", () => {
  it("a call that does not answer in time ends git and the helper it started, and the visit ends", async () => {
    const { done } = startTool("0.3");
    const r = await done;
    expect(r.code, r.out).toBe(3);
    expect(r.out).toContain("cannot read develop on the remote");
    await until(() => existsSync(pidFile), "the fake git started its helper");
    const pid = helperPid()!;
    await until(() => !alive(pid), "the helper of the timed-out call is gone");
    expect(alive(pid)).toBe(false);
  });

  it("a cancel (SIGTERM) ends the running git call and its helper, then the tool exits", async () => {
    const { child, done } = startTool("30");
    await until(() => existsSync(pidFile), "the fake git started its helper");
    const pid = helperPid()!;
    expect(alive(pid)).toBe(true);
    child.kill("SIGTERM");
    const r = await done;
    expect(r.code).toBe(143);
    await until(() => !alive(pid), "the helper is gone after the cancel");
    expect(alive(pid)).toBe(false);
  });
});
