// A server killed between "session saved" and "code used up" (#1833). Runs dist/ (`npm run build` first).
// test-budget: two child servers are started; each sign-in costs one scrypt.
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addSession, findSession, readSessions } from "../src/auth/sessions.js";
import { base32Decode, confirmEnrollment, secondFactorStatus, secondFactorsPath, startEnrollment, totp } from "../src/auth/second-factors.js";
import { createUser } from "../src/auth/users.js";

const FIXTURE = resolve("tests/fixtures/second-factor-server.mjs");
const PW = "test-password-12345";
const STARTUP_MS = 15_000;
const REQUEST_MS = 20_000;

let dir = "";
let home = "";
let saved: string | undefined;
let child: ChildProcess | undefined;
let childClosed: Promise<string | null> | undefined;

// a fresh data folder for every attempt, so a retry never meets the accounts of an earlier one
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  dir = mkdtempSync(join(tmpdir(), "factory-sf-crash-"));
  home = join(dir, "home");
  process.env.FACTORY_HOME = home;
});
afterEach(async () => {
  let stopped = false;
  const c = child;
  try {
    if (c && childClosed) await stopChild(c, childClosed);
    stopped = true;
  } finally {
    const pid = c?.pid;
    child = undefined;
    childClosed = undefined;
    if (saved === undefined) delete process.env.FACTORY_HOME;
    else process.env.FACTORY_HOME = saved;
    // the folder goes only once the child is confirmed closed; otherwise it stays for a look
    if (stopped) rmSync(dir, { recursive: true, force: true });
    else console.error(`the server child (pid ${pid}) did not close; kept ${dir}`);
  }
});

/** Waits for a promise, at most `ms`; the timer is always cleared. */
async function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_ok, fail) => {
    timer = setTimeout(() => fail(new Error(`${what}: no answer in ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([p, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Stops a child with a time limit: SIGTERM, after `graceMs` SIGKILL, then a wait of `killMs` for `close`. Also an
 * already exited child is waited for until `close` (its pipes are shut then). Throws when `close` never comes.
 */
async function stopChild(c: ChildProcess, closed: Promise<string | null>, graceMs = 2_000, killMs = 10_000): Promise<void> {
  if (c.exitCode === null && c.signalCode === null) {
    c.kill("SIGTERM");
    try {
      await within(closed, graceMs, `child ${c.pid} after SIGTERM`);
      return;
    } catch {
      c.kill("SIGKILL");
    }
  }
  await within(closed, killMs, `child ${c.pid} after SIGKILL`);
}

/**
 * Starts the server child; resolves with its port once it printed it. The startup timer stops at that line, so a slow
 * request is never cut short. `closed` ends with the signal that stopped the child.
 */
function startChild(armed: boolean): Promise<{ port: number; closed: Promise<string | null> }> {
  const c = spawn(process.execPath, [FIXTURE, dir], {
    env: { ...process.env, FACTORY_HOME: home, ...(armed ? { SCF_TEST_KILL_AT: "use-code" } : {}) },
    stdio: ["ignore", "pipe", "ignore"],
  });
  child = c;
  const closed = new Promise<string | null>((done) => {
    c.once("close", (_code, signal) => done(signal));
  });
  childClosed = closed;
  return new Promise((ok, fail) => {
    const startup = setTimeout(() => c.kill("SIGKILL"), STARTUP_MS);
    // a spawn failure (for example EAGAIN) ends the wait with an error instead of an unhandled event
    c.once("error", (e) => {
      clearTimeout(startup);
      fail(e);
    });
    let text = "";
    const onData = (d: Buffer) => {
      text += d.toString();
      if (!text.includes("\n")) return;
      clearTimeout(startup);
      c.stdout?.off("data", onData);
      try {
        ok({ port: (JSON.parse(text.split("\n")[0]!) as { port: number }).port, closed });
      } catch (e) {
        fail(e);
      }
    };
    c.stdout?.on("data", onData);
    void closed.then(() => {
      clearTimeout(startup);
      fail(new Error("the server child ended before it listened"));
    });
  });
}

const post = (port: number, path: string, body: unknown, cookie: string) =>
  fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_MS),
  });

async function signIn(port: number, email: string, cookie: string) {
  const r = await post(port, "/api/session", { email, password: PW }, cookie);
  expect(r.status).toBe(200);
  return r;
}

/** The name of the session cookie of a server, told by a password sign-in of an account without a factor. */
async function cookieNameOf(port: number, email: string): Promise<string> {
  const r = await post(port, "/api/session", { email, password: PW }, "");
  expect(r.status).toBe(200);
  return r.headers.getSetCookie()[0]!.split("=")[0]!;
}

describe("a server killed between 'session saved' and 'code used up'", () => {
  it("after a restart the code works, the lock is recovered and the old session was kept", async () => {
    const email = "crash@example.com";
    const u = await createUser({ name: "Crash", email, password: PW, role: "user" });
    const { secret } = startEnrollment(u.id);
    const key = base32Decode(secret)!;
    const codes = confirmEnrollment(u.id, totp(key, Date.now()), u.id, u.passwordHash)!.recoveryCodes;

    await createUser({ name: "Plain", email: "plain@example.com", password: PW, role: "user" });
    // the browser's old session
    const oldToken = addSession(u.id);

    const armed = await startChild(true);
    const oldCookie = `${await cookieNameOf(armed.port, "plain@example.com")}=${oldToken}`;
    const c = (await (await signIn(armed.port, email, oldCookie)).json()) as { challenge: string };
    await post(armed.port, "/api/session/second-factor", { challenge: c.challenge, code: codes[0] }, oldCookie).catch(() => undefined);
    // bounded, and no forced kill here: the fixture itself must have caused the SIGKILL
    expect(await within(armed.closed, REQUEST_MS, "the armed child")).toBe("SIGKILL");

    expect(existsSync(join(home, "auth.lock"))).toBe(true);
    expect(existsSync(`${secondFactorsPath()}.tmp`)).toBe(false);
    expect(secondFactorStatus(u.id).recoveryLeft).toBe(10);
    expect(findSession(oldToken)).toBeDefined();
    expect(readSessions().filter((s) => s.userId === u.id)).toHaveLength(2);

    const again = await startChild(false);
    const cookie2 = `${await cookieNameOf(again.port, "plain@example.com")}=${oldToken}`;
    const c2 = (await (await signIn(again.port, email, cookie2)).json()) as { challenge: string };
    const done = await post(again.port, "/api/session/second-factor", { challenge: c2.challenge, code: codes[0] }, cookie2);
    expect(done.status).toBe(200);
    expect(done.headers.getSetCookie()[0]).toContain("scf_session_");
    expect(findSession(oldToken)).toBeUndefined();
    expect(secondFactorStatus(u.id).recoveryLeft).toBe(9);
    await stopChild(child!, again.closed);
    expect(child!.exitCode !== null || child!.signalCode !== null).toBe(true);
  }, 60_000);
});

/** A child stand-in: `kill` records the signal and ends the child unless the signal is in `ignores`. */
class FakeChild extends EventEmitter {
  pid = 4242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly signals: string[] = [];
  constructor(private readonly ignores: string[] = []) {
    super();
  }
  kill(sig: NodeJS.Signals = "SIGTERM"): boolean {
    this.signals.push(sig);
    if (sig === "SIGKILL" || !this.ignores.includes(sig)) {
      this.signalCode = sig;
      this.emit("close", null, sig);
    }
    return true;
  }
}
const asChild = (f: FakeChild) => f as unknown as ChildProcess;
const closeOf = (f: FakeChild) => new Promise<string | null>((done) => f.once("close", (_code, signal) => done(signal)));

describe("stopChild and within (fake child, fake clock)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("sends SIGKILL only after the grace period when SIGTERM is ignored, and clears its timers", async () => {
    const f = new FakeChild(["SIGTERM"]);
    const p = stopChild(asChild(f), closeOf(f), 2_000, 10_000);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(f.signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(f.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(f.signalCode).toBe("SIGKILL");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sends no SIGKILL when SIGTERM ends the child within the grace period", async () => {
    const f = new FakeChild();
    await stopChild(asChild(f), closeOf(f), 2_000, 10_000);
    expect(f.signals).toEqual(["SIGTERM"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for close of an already exited child, without signalling it", async () => {
    const f = new FakeChild();
    f.exitCode = 0;
    const p = stopChild(asChild(f), closeOf(f), 2_000, 10_000);
    f.emit("close", 0, null);
    await p;
    expect(f.signals).toEqual([]);
  });

  it("throws, naming the pid, when close never comes, and clears its timers", async () => {
    const f = new FakeChild(["SIGTERM", "SIGKILL"]);
    const p = stopChild(asChild(f), new Promise<string | null>(() => undefined), 50, 50);
    const failure = expect(p).rejects.toThrow("child 4242 after SIGKILL");
    await vi.advanceTimersByTimeAsync(100);
    await failure;
    expect(f.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("within resolves with the value and clears its timer", async () => {
    await expect(within(Promise.resolve("done"), 1_000, "quick")).resolves.toBe("done");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("within rejects after the limit", async () => {
    const failure = expect(within(new Promise<void>(() => undefined), 500, "slow")).rejects.toThrow("slow: no answer in 500 ms");
    await vi.advanceTimersByTimeAsync(500);
    await failure;
  });
});
