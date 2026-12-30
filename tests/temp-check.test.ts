// The clean-up of the temporary folders at the end of a suite (tests/global-setup.ts), in a small suite that is run for real
// with its own empty TMPDIR.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, type TestContext } from "vitest";
import { Watched } from "./helpers/stray-procs.js";

interface Suite {
  tmp: string;
  watched: Watched;
}

function newTmp(onTestFinished: TestContext["onTestFinished"]): Suite {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "temp-check-")));
  const watched = new Watched();
  onTestFinished(() => {
    watched.kill();
    rmSync(tmp, { recursive: true, force: true });
  });
  return { tmp, watched };
}

function runSuite(s: Suite, mode: "pass" | "fail") {
  const env: NodeJS.ProcessEnv = { ...process.env, TEMP_CASE: mode, TMPDIR: s.tmp };
  for (const k of Object.keys(env)) if (k.startsWith("VITEST")) delete env[k];
  const child = spawn(process.execPath, [resolve("node_modules/vitest/vitest.mjs"), "run", "--config", "tests/fixtures/temp-check/vitest.config.ts"], { env, stdio: ["ignore", "pipe", "pipe"] });
  s.watched.pid(child.pid!);
  const killer = setTimeout(() => child.kill("SIGKILL"), 40_000);
  let out = "";
  child.stdout.on("data", (d) => (out += String(d)));
  child.stderr.on("data", (d) => (out += String(d)));
  return new Promise<{ code: number | null; out: string }>((done) =>
    child.on("close", (code) => {
      clearTimeout(killer);
      done({ code, out });
    }),
  );
}

const sorted = (names: string[]) => [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
// Vitest itself leaves one entry of its own (a random name) in TMPDIR: only the folders of the helpers are looked at.
const OURS = /^(?:scf-t-|factory-home-|watch-home-|docker-secrets-|codex-home-|git-config-|test-keychain-)/;
const ours = (tmp: string) => sorted(readdirSync(tmp).filter((n) => OURS.test(n)));
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;
const owner = (pid: number) => JSON.stringify({ pid, started: "2026-01-01T00:00:00.000Z" });

function seedRun(tmp: string, name: string, pid: number): string {
  const dir = join(tmp, name);
  mkdirSync(dir);
  writeFileSync(join(dir, "owner.json"), owner(pid));
  writeFileSync(join(dir, "data.txt"), "x");
  return dir;
}

describe.concurrent("the clean-up of the temporary folders of a run", () => {
  it.skipIf(process.platform === "win32")("a run that passes removes its folder and the unused ones of others", async ({ onTestFinished }) => {
    const s = newTmp(onTestFinished);
    const dead = seedRun(s.tmp, "scf-t-dead01", deadPid()!);
    const live = seedRun(s.tmp, "scf-t-live01", process.pid);
    const old = join(s.tmp, "factory-home-old111");
    mkdirSync(old);
    const twoDaysAgo = new Date(Date.now() - 48 * 3_600_000);
    utimesSync(old, twoDaysAgo, twoDaysAgo);
    mkdirSync(join(s.tmp, "codex-home-new111"));
    const r = await runSuite(s, "pass");
    expect(r.out).toContain("1 passed");
    expect(r.code).toBe(0);
    expect(existsSync(dead)).toBe(false);
    expect(existsSync(old)).toBe(false);
    expect(ours(s.tmp)).toEqual(sorted(["scf-t-live01", "codex-home-new111"]));
    expect(existsSync(live)).toBe(true);
  }, 45_000);

  it.skipIf(process.platform === "win32")("a run that fails leaves nothing", async ({ onTestFinished }) => {
    const s = newTmp(onTestFinished);
    const r = await runSuite(s, "fail");
    expect(r.out).toContain("1 failed");
    expect(r.code).not.toBe(0);
    expect(ours(s.tmp)).toEqual([]);
  }, 45_000);

  it.skipIf(process.platform === "win32")("the folder of a killed run stays while a process uses it, and goes after that", async ({ onTestFinished }) => {
    const s = newTmp(onTestFinished);
    const dir = seedRun(s.tmp, "scf-t-kill01", deadPid()!);
    // Its own process group, so the sleep below the shell is killed with it.
    const child = spawn("sh", ["-c", "sleep 60; :", dir], { stdio: "ignore", detached: true });
    s.watched.pid(child.pid!, child.pid!);
    const first = await runSuite(s, "pass");
    expect(first.code).toBe(0);
    expect(existsSync(dir)).toBe(true);
    const ended = new Promise<void>((done) => child.on("close", () => done()));
    process.kill(-child.pid!, "SIGKILL");
    await ended;
    const second = await runSuite(s, "pass");
    expect(second.code).toBe(0);
    expect(ours(s.tmp)).toEqual([]);
  }, 45_000);
});
