// Recovery of an unfinished deploy token change (#1789): a killed process, and a lock held at start.
// The two kill cases run dist/cli.js (`npm run build` first).
// test-budget: five cases start the real CLI (seven processes, about 3 s each on a busy machine), as they prove what a killed
// or other process leaves behind; most of the rest is vitest loading modules. The recovery cases use fake timers (milliseconds).
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type DeployPendingOutcome,
  DEPLOY_TOKEN_ACCOUNT,
  DEPLOY_TOKEN_SERVICE,
  deployTokenPendingPath,
  deployTokenRefreshDone,
  hideDeployToken,
  hideStoredDeployToken,
  resetDeployTokenForTests,
  resolveDeployTokenPending,
  startDeployTokenRecovery,
  UNKNOWN_DEPLOY_OUTCOME,
} from "../src/auth/deploy-token.js";
import { pendingRef } from "../src/auth/copilot-token-pending.js";
import { redactText, resetRedactCache } from "../src/credentials/redact.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

const CLI = resolve("dist/cli.js");
const KILL = pathToFileURL(resolve("tests/fixtures/kill-copilot-write.mjs")).href;
// Built at run time, so this file holds no token-shaped string.
const A = "fake-" + "Dq7".repeat(10);

let dir: string;
let home: string;
let kc: FakeKeychain;
let savedHome: string | undefined;
let child: ChildProcess | undefined;
let stops: (() => void)[] = [];

beforeEach(() => {
  savedHome = process.env.FACTORY_HOME;
  dir = mkdtempSync(join(tmpdir(), "deploy-recovery-"));
  home = join(dir, "data");
  mkdirSync(home);
  process.env.FACTORY_HOME = home;
  kc = fakeKeychain();
});
afterEach(() => {
  for (const s of stops) s();
  stops = [];
  vi.useRealTimers();
  if (child && child.exitCode === null) child.kill("SIGKILL");
  child = undefined;
  kc.remove();
  if (savedHome === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = savedHome;
  rmSync(dir, { recursive: true, force: true });
});

const auditFile = () => join(home, "audit.jsonl");
const auditText = () => (existsSync(auditFile()) ? readFileSync(auditFile(), "utf8") : "");
const auditLines = () => auditText().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, string>);
const lockDir = () => join(home, "auth.lock");
const stored = () => kc.items()[`${DEPLOY_TOKEN_SERVICE}\0${DEPLOY_TOKEN_ACCOUNT}`];

function plant(id = randomUUID()): string {
  writeFileSync(deployTokenPendingPath(), JSON.stringify({ version: 1, id, action: "deploy-token-set", by: "cli", time: new Date().toISOString() }));
  return pendingRef(id);
}
/** A lock of another live process (the parent of this one). */
function holdLock(): void {
  mkdirSync(lockDir());
  writeFileSync(join(lockDir(), "pid"), String(process.ppid));
}
const releaseLock = () => rmSync(lockDir(), { recursive: true, force: true });

function start(o?: Parameters<typeof startDeployTokenRecovery>[0]) {
  const log: string[] = [];
  const outcomes: DeployPendingOutcome[] = [];
  const stop = startDeployTokenRecovery({ log: (m) => log.push(m), onAttempt: (x) => outcomes.push(x), ...o });
  stops.push(stop);
  return { log, outcomes, stop };
}
const fakeTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

/** Runs `scf auth set-deploy-token` and lets the preload kill it at `at`. Gives the signal it ended with. */
const killedSet = (at: "before-audit" | "before-clear") =>
  new Promise<NodeJS.Signals | null>((done) => {
    const env: NodeJS.ProcessEnv = { ...process.env, SCF_HOME: home, SCF_TEST_KILL_AT: at };
    delete env.FACTORY_HOME;
    child = spawn(process.execPath, ["--import", KILL, CLI, "auth", "set-deploy-token"], { env, stdio: ["pipe", "ignore", "ignore"] });
    const timer = setTimeout(() => child?.kill("SIGTERM"), 15_000);
    child.on("close", (_code, signal) => {
      clearTimeout(timer);
      done(signal);
    });
    child.stdin?.end(`${A}\n`);
  });

describe("a killed deploy token change", () => {
  it("after the store write: one failed line is written, once, and no token is in the record", async () => {
    expect(await killedSet("before-audit")).toBe("SIGKILL");
    expect(stored()).toBeDefined();
    const text = readFileSync(deployTokenPendingPath(), "utf8");
    expect(JSON.parse(text)).toMatchObject({ action: "deploy-token-set" });
    expect(text).not.toContain(A);
    expect(auditLines()).toEqual([]);
    const ref = pendingRef((JSON.parse(text) as { id: string }).id);

    // the lock of the killed process is still there: the next start waits for it to be seen as dead
    expect(resolveDeployTokenPending()).toBe("written");
    expect(auditLines()).toMatchObject([{ action: "deploy-token-set", result: "failed", detail: `${UNKNOWN_DEPLOY_OUTCOME["deploy-token-set"]} ${ref}` }]);
    expect(existsSync(deployTokenPendingPath())).toBe(false);
    expect(resolveDeployTokenPending()).toBe("done");
    expect(auditLines()).toHaveLength(1);
    expect(auditText()).not.toContain(A);
  });

  it("after the audit line: the record is dropped and no line is added", async () => {
    expect(await killedSet("before-clear")).toBe("SIGKILL");
    expect(auditLines()).toMatchObject([{ action: "deploy-token-set", result: "ok" }]);
    expect(existsSync(deployTokenPendingPath())).toBe(true);
    const before = auditText();
    expect(resolveDeployTokenPending()).toBe("done");
    expect(existsSync(deployTokenPendingPath())).toBe(false);
    expect(auditText()).toBe(before);
  });
});

/** Runs `scf auth <sub>` in another process, with the token on stdin. Gives its exit code. */
const cli = (sub: "set-deploy-token" | "clear-deploy-token", token?: string) =>
  new Promise<number | null>((done) => {
    const env: NodeJS.ProcessEnv = { ...process.env, SCF_HOME: home };
    delete env.FACTORY_HOME;
    child = spawn(process.execPath, [CLI, "auth", sub], { env, stdio: ["pipe", "ignore", "ignore"] });
    const timer = setTimeout(() => child?.kill("SIGTERM"), 15_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      done(code);
    });
    child.stdin?.end(token === undefined ? "" : `${token}\n`);
  });

describe("a deploy token changed by another process", () => {
  const B = "fake-" + "Dw8".repeat(10);

  beforeEach(() => {
    resetDeployTokenForTests();
    resetRedactCache();
    hideDeployToken();
  });

  /** Redacts once (hides everything while the changed value is read in the background), then when the read is done. */
  const redactedAfterRead = async (text: string): Promise<string> => {
    redactText(text);
    await deployTokenRefreshDone();
    return redactText(text);
  };

  it("is hidden by the next redaction without a status read; the old one stays hidden", async () => {
    expect(await cli("set-deploy-token", A)).toBe(0);
    // this process learns the stored value once, as at server start
    await hideStoredDeployToken();
    expect(redactText(`x ${A} y`)).not.toContain(A);
    expect(redactText("an ordinary line")).toBe("an ordinary line");

    expect(await cli("set-deploy-token", B)).toBe(0);
    // the first redaction after the change hides everything and starts the read; it does not wait for it
    expect(redactText(`ordinary ${B}`)).not.toContain("ordinary");
    await deployTokenRefreshDone();
    expect(redactText(`ordinary ${B}`)).toMatch(/^ordinary /);
    expect(redactText(`ordinary ${B}`)).not.toContain(B);
    expect(redactText(`ordinary ${A}`)).not.toContain(A);
    expect(await cli("clear-deploy-token")).toBe(0);
    expect(await redactedAfterRead(`ordinary ${B}`)).toMatch(/^ordinary /);
    expect(redactText(`ordinary ${B}`)).not.toContain(B);
  });

  it("is hidden in a process that never stored it: a fresh process reads the value it finds", async () => {
    expect(await cli("set-deploy-token", B)).toBe(0);
    await hideStoredDeployToken();
    const out = redactText(`ordinary ${B}`);
    expect(out).toMatch(/^ordinary /);
    expect(out).not.toContain(B);
  });

  it("fails closed when the changed value cannot be read: nothing is passed through", async () => {
    await hideStoredDeployToken();
    expect(await cli("set-deploy-token", B)).toBe(0);
    kc.fail("find");
    redactText("ordinary");
    await deployTokenRefreshDone();
    const out = redactText(`some ordinary line ${B}`);
    expect(out).not.toContain(B);
    expect(out).not.toContain("ordinary");
    await deployTokenRefreshDone(); // the read that this call started has failed too
    kc.fail(undefined);
    const after = await redactedAfterRead(`ordinary ${B}`);
    expect(after).toMatch(/^ordinary /);
    expect(after).not.toContain(B);
  });
});

describe("deploy token recovery in the background", () => {
  it("watches without a record", () => {
    fakeTimers();
    const r = start({ everyMs: 100 });
    expect(r.outcomes).toEqual(["done"]);
    expect(vi.getTimerCount()).toBe(1);
    expect(r.log).toEqual([]);
    vi.advanceTimersByTime(100);
    expect(r.outcomes).toEqual(["done", "done"]);
    expect(r.log).toEqual([]);
    expect(auditLines()).toEqual([]);
  });

  it("settles at once when the lock is free", () => {
    fakeTimers();
    const ref = plant();
    const r = start();
    expect(r.log).toEqual(["audit: the outcome of an unfinished deploy token change was written"]);
    expect(auditLines()).toHaveLength(1);
    expect(auditText()).toContain(ref);
    expect(existsSync(deployTokenPendingPath())).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("retries while the lock is held, then settles after the lock is released, not only at the next change", () => {
    fakeTimers();
    holdLock();
    const ref = plant();
    const r = start({ retryMs: [10, 20], everyMs: 100, waitMs: 0 });
    expect(r.outcomes).toEqual(["locked"]);
    for (const [ms, count] of [[10, 2], [20, 3], [100, 4]] as const) {
      vi.advanceTimersByTime(ms);
      expect(r.outcomes).toHaveLength(count);
    }
    expect(new Set(r.outcomes)).toEqual(new Set(["locked"]));
    expect(r.log.filter((m) => m.includes("waits for auth.lock"))).toHaveLength(1);
    expect(r.log.filter((m) => m.includes("every few minutes"))).toHaveLength(1);
    expect(existsSync(deployTokenPendingPath())).toBe(true);
    expect(auditLines()).toEqual([]);
    releaseLock();
    vi.advanceTimersByTime(100);
    expect(r.outcomes.at(-1)).toBe("written");
    expect(auditLines()).toHaveLength(1);
    expect(auditText()).toContain(ref);
    expect(existsSync(deployTokenPendingPath())).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("goes back to watching when another process removed the record, and writes nothing", () => {
    fakeTimers();
    holdLock();
    plant();
    const r = start({ retryMs: [10], everyMs: 100, waitMs: 0 });
    rmSync(deployTokenPendingPath());
    releaseLock();
    vi.advanceTimersByTime(10);
    expect(r.outcomes.at(-1)).toBe("done");
    expect(auditLines()).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("settles a record created after a clean start at the next check", () => {
    fakeTimers();
    const r = start({ retryMs: [10, 20], everyMs: 100, waitMs: 0 });
    expect(r.outcomes).toEqual(["done"]);
    const ref = plant();
    vi.advanceTimersByTime(99);
    expect(r.outcomes).toEqual(["done"]);
    expect(existsSync(deployTokenPendingPath())).toBe(true);
    vi.advanceTimersByTime(1);
    expect(r.outcomes.at(-1)).toBe("written");
    expect(auditLines()).toHaveLength(1);
    expect(auditText()).toContain(ref);
    expect(existsSync(deployTokenPendingPath())).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("a new record after a settled one gets fresh retries and its own log lines", () => {
    fakeTimers();
    holdLock();
    plant();
    const r = start({ retryMs: [10, 20], everyMs: 100, waitMs: 0 });
    vi.advanceTimersByTime(10);
    vi.advanceTimersByTime(20);
    releaseLock();
    vi.advanceTimersByTime(100);
    expect(r.outcomes.at(-1)).toBe("written");
    holdLock();
    plant();
    vi.advanceTimersByTime(100);
    expect(r.outcomes.at(-1)).toBe("locked");
    expect(r.log.filter((m) => m.includes("waits for auth.lock"))).toHaveLength(2);
    const count = r.outcomes.length;
    vi.advanceTimersByTime(10);
    expect(r.outcomes).toHaveLength(count + 1);
    expect(r.outcomes.at(-1)).toBe("locked");
    releaseLock();
    vi.advanceTimersByTime(20);
    expect(r.outcomes.at(-1)).toBe("written");
    expect(auditLines()).toHaveLength(2);
    expect(existsSync(deployTokenPendingPath())).toBe(false);
  });

  it("an idle periodic check does not take the lock", () => {
    fakeTimers();
    const r = start({ everyMs: 100, waitMs: 0 });
    expect(r.outcomes).toEqual(["done"]);
    holdLock();
    vi.advanceTimersByTime(100);
    expect(r.outcomes).toEqual(["done", "done"]);
    expect(r.log).toEqual([]);
    expect(auditLines()).toEqual([]);
  });

  it("skips checks while retired during watching", () => {
    fakeTimers();
    let off = true;
    const r = start({ everyMs: 100, waitMs: 0, off: () => off });
    plant();
    vi.advanceTimersByTime(100);
    expect(r.outcomes).toEqual(["done"]);
    expect(existsSync(deployTokenPendingPath())).toBe(true);
    off = false;
    vi.advanceTimersByTime(100);
    expect(r.outcomes.at(-1)).toBe("written");
  });

  it("the stop function ends the watch timer", () => {
    fakeTimers();
    const r = start({ everyMs: 100 });
    expect(vi.getTimerCount()).toBe(1);
    r.stop();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(r.outcomes).toEqual(["done"]);
  });

  it("logs a broken record once and keeps it", () => {
    fakeTimers();
    writeFileSync(deployTokenPendingPath(), "{ not json");
    const r = start({ retryMs: [10], everyMs: 10, waitMs: 0 });
    vi.advanceTimersByTime(40);
    expect(new Set(r.outcomes)).toEqual(new Set(["failed"]));
    expect(r.log.filter((m) => m.includes("could not be resolved"))).toHaveLength(1);
    expect(readFileSync(deployTokenPendingPath(), "utf8")).toBe("{ not json");
  });

  it("skips an attempt while the install is retired, and the stop function ends the timer", () => {
    fakeTimers();
    holdLock();
    plant();
    let off = true;
    const r = start({ retryMs: [10], everyMs: 10, waitMs: 0, off: () => off });
    vi.advanceTimersByTime(10);
    expect(r.outcomes).toEqual(["locked"]);
    off = false;
    vi.advanceTimersByTime(10);
    expect(r.outcomes).toEqual(["locked", "locked"]);
    r.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
