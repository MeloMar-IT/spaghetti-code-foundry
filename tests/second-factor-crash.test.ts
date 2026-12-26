// A server killed between "session saved" and "code used up" (#1833). Runs dist/ (`npm run build` first).
// test-budget: two child servers are started; each sign-in costs one scrypt.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
  if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await childClosed;
  child = undefined;
  childClosed = undefined;
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(dir, { recursive: true, force: true });
});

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
    expect(await armed.closed).toBe("SIGKILL");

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
    child?.kill();
    await again.closed;
  }, 60_000);
});
