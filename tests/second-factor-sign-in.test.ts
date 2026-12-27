// test-budget: one real server is started once for all cases; every sign-in costs one scrypt, so the file takes a few seconds more than a unit file.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { scanAudit } from "../src/auth/audit.js";
import { findSession, readSessions, sessionId } from "../src/auth/sessions.js";
import { base32Decode, confirmEnrollment, secondFactorStatus, secondFactorsPath, setSecondFactorRequired, startEnrollment, totp, useSecondFactorCode } from "../src/auth/second-factors.js";
import { createUser, deleteUser, setPassword, setStatus } from "../src/auth/users.js";
import { startTestServer } from "./helpers/port.js";
import { TEST_PASSWORD as PW, signInAs, type TestSession } from "./helpers/session.js";

// The release of the account lock fails on the n-th call (one test: the code is used up, then the lock cannot be released).
const hook = vi.hoisted(() => ({ failOn: 0, failSessionsWrite: 0 }));
// The n-th write of sessions.json fails (one test: the old session cannot be revoked after the code is used up).
vi.mock("../src/auth/store.js", async (orig) => {
  const real = await orig<typeof import("../src/auth/store.js")>();
  return {
    ...real,
    writeJsonFile: (path: string, data: unknown, beforeRename?: (tmp: string) => void) => {
      if (hook.failSessionsWrite > 0 && path.endsWith("sessions.json") && --hook.failSessionsWrite === 0) {
        throw new real.StoreError("cannot-write", path, "cannot be written (EIO)");
      }
      real.writeJsonFile(path, data, beforeRename);
    },
  };
});
vi.mock("../src/home-migrate.js", async (orig) => {
  const real = await orig<typeof import("../src/home-migrate.js")>();
  return {
    ...real,
    releaseLock: (lock: string) => {
      if (hook.failOn > 0 && --hook.failOn === 0) throw Object.assign(new Error("x"), { code: "EIO" });
      real.releaseLock(lock);
    },
  };
});

const clock = { now: Date.now() };
let base = "";
let home = "";
let tmp = "";
let close: () => void = () => undefined;
const logs: string[] = [];
let n = 0;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "factory-sf2-"));
  home = join(tmp, "home");
  process.env.FACTORY_HOME = home;
  const s = await startTestServer({ repo: tmp, runsDir: join(tmp, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"), watchers: false, log: (m: string) => void logs.push(m), signInClock: () => clock.now });
  base = s.base;
  close = s.close;
});
afterAll(() => {
  close();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  clock.now += 2 * 60 * 60 * 1000; // the wrong tries of an earlier case are forgotten
  logs.length = 0;
  hook.failOn = 0;
  hook.failSessionsWrite = 0;
});

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const password = (email: string, pw = PW) => post("/api/session", { email, password: pw });
const codeStep = (challenge: string, code: string) => post("/api/session/second-factor", { challenge, code });
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const sessionsOf = (id: string) => readSessions().filter((s) => s.userId === id);
const tmpFile = () => `${secondFactorsPath()}.tmp`;
const lines = async () => {
  const out: { action: string; result: string; userId?: string; target?: string; detail?: string; by: string }[] = [];
  for await (const r of scanAudit()) out.push(r);
  return out;
};

/** An account with the second factor on: its key and recovery codes, and the stored password hash. */
async function person(opts: { admin?: boolean; factor?: boolean } = {}) {
  const email = `p${++n}@example.com`;
  const u = await createUser({ name: `P${n}`, email, password: PW, role: opts.admin ? "admin" : "user" });
  if (!opts.factor) return { u, email, key: Buffer.alloc(0), codes: [] as string[] };
  const { secret } = startEnrollment(u.id);
  const key = base32Decode(secret)!;
  const r = confirmEnrollment(u.id, totp(key, Date.now()), u.id, u.passwordHash)!;
  return { u, email, key, codes: r.recoveryCodes };
}
/** An account that signed in with its password first (the browser's session), then turned the factor on. */
async function signedInThenFactor() {
  const p = await person();
  const who = await signInAs(base, { email: p.email, create: false });
  const { secret } = startEnrollment(p.u.id);
  const key = base32Decode(secret)!;
  const codes = confirmEnrollment(p.u.id, totp(key, Date.now()), p.u.id, p.u.passwordHash)!.recoveryCodes;
  const cookie = { cookie: who.cookie };
  const challenge = async () => {
    const r = await post("/api/session", { email: p.email, password: PW }, cookie);
    expect(r.status).toBe(200);
    return (await json(r)).challenge as string;
  };
  const step = (c: string, code: string) => post("/api/session/second-factor", { challenge: c, code }, cookie);
  return { p, oldToken: who.token, oldCookie: who.cookie, codes, challenge, step };
}
const now = (key: Buffer, ahead = 0) => totp(key, Date.now() + ahead * 30_000);
/** The password step of a person with a factor: the challenge. */
const challengeOf = async (email: string) => {
  const r = await password(email);
  expect(r.status).toBe(200);
  expect(r.headers.get("set-cookie")).toBeNull();
  return (await json(r)).challenge as string;
};

describe("the two-step sign-in", () => {
  it("an account without a factor signs in as before", async () => {
    const p = await person();
    const r = await password(p.email);
    expect(r.status).toBe(200);
    expect(r.headers.getSetCookie()[0]).toContain("scf_session_");
    expect(Object.keys(await json(r)).sort()).toEqual(["csrfToken", "user"]);
  });

  it("asks for a code, starts no session, and a right code finishes it", async () => {
    const p = await person({ factor: true });
    const r = await password(p.email);
    const body = await json(r);
    expect(r.status).toBe(200);
    expect(r.headers.get("set-cookie")).toBeNull();
    expect(body).toMatchObject({ secondFactor: "code" });
    expect(Object.keys(body).sort()).toEqual(["challenge", "secondFactor"]);
    expect(sessionsOf(p.u.id)).toHaveLength(0);
    const done = await codeStep(body.challenge as string, now(p.key, 1));
    expect(done.status).toBe(200);
    expect(done.headers.getSetCookie()[0]).toContain("scf_session_");
    expect(Object.keys(await json(done)).sort()).toEqual(["csrfToken", "user"]);
    expect(sessionsOf(p.u.id)).toHaveLength(1);
  });

  it("a wrong code is a 401 with a failed sign-in line, and the same TOTP code works only once", async () => {
    const p = await person({ factor: true });
    const c = await challengeOf(p.email);
    const bad = await codeStep(c, "000000");
    expect(bad.status).toBe(401);
    expect(bad.headers.get("set-cookie")).toBeNull();
    expect(await json(bad)).toEqual({ error: "wrong code" });
    expect((await lines()).some((l) => l.action === "sign-in" && l.result === "failed" && l.userId === p.u.id)).toBe(true);
    const code = now(p.key, 1);
    expect((await codeStep(c, code)).status).toBe(200);
    expect((await codeStep(await challengeOf(p.email), code)).status).toBe(401);
  });

  it("wrong codes count: a wait with Retry-After from the fifth count on the e-mail, then a lock that refuses the right code", async () => {
    const p = await person({ factor: true });
    const c = await challengeOf(p.email); // count 1
    const seen: number[] = [];
    let waited: Response | undefined;
    for (let i = 0; i < 6 && !waited; i++) {
      const r = await codeStep(c, "000000");
      seen.push(r.status);
      if (r.status === 429) waited = r;
    }
    expect(seen.slice(0, 3)).toEqual([401, 401, 401]);
    expect(waited?.status).toBe(429);
    expect(Number(waited?.headers.get("retry-after"))).toBeGreaterThan(0);
    // each round: a fresh challenge (they end after five minutes), then a wrong code, with the waits let go in between
    let locked = "";
    let last = c;
    for (let i = 0; i < 30 && !locked; i++) {
      clock.now += 61_000;
      const r = await password(p.email);
      const body = await json(r);
      if (r.status === 429) locked = String(body.error);
      else {
        last = body.challenge as string;
        clock.now += 61_000;
        await codeStep(last, "000000");
      }
    }
    expect(locked).toContain("this account is locked");
    const right = await codeStep(last, now(p.key, 1));
    expect(right.status).toBe(429);
    expect(right.headers.get("set-cookie")).toBeNull();
  });

  it("only a finished sign-in clears the counter of the e-mail", async () => {
    const p = await person({ factor: true });
    for (let i = 0; i < 3; i++) await challengeOf(p.email); // three right passwords, no code: three counts that stay
    const c = await challengeOf(p.email); // count 4
    expect((await codeStep(c, "000000")).status).toBe(401); // count 5: the wait starts
    expect((await password(p.email)).status).toBe(429);
  });

  it("a recovery code works once, tells how many are left, and the last one says 0", async () => {
    const p = await person({ factor: true });
    const hash = p.u.passwordHash!;
    for (let i = 0; i < 8; i++) useSecondFactorCode(p.u.id, p.codes[i]!, hash, Date.now());
    const first = await codeStep(await challengeOf(p.email), p.codes[8]!);
    expect(first.status).toBe(200);
    expect((await json(first)).recoveryLeft).toBe(1);
    expect((await codeStep(await challengeOf(p.email), p.codes[8]!)).status).toBe(401);
    const last = await codeStep(await challengeOf(p.email), p.codes[9]!.toLowerCase());
    expect(await json(last)).toMatchObject({ recoveryLeft: 0 });
  });

  it("an expired or unknown challenge is a 401 and starts no session", async () => {
    const p = await person({ factor: true });
    const c = await challengeOf(p.email);
    clock.now += 5 * 60_000 + 1;
    const r = await codeStep(c, now(p.key, 1));
    expect(r.status).toBe(401);
    expect(r.headers.get("set-cookie")).toBeNull();
    expect((await codeStep("a".repeat(43), "123456")).status).toBe(401);
    expect(sessionsOf(p.u.id)).toHaveLength(0);
  });

  it("a code that is not text is a 400", async () => {
    const p = await person({ factor: true });
    const c = await challengeOf(p.email);
    expect((await post("/api/session/second-factor", { challenge: c, code: 123456 })).status).toBe(400);
  });

  it("a password change, a block or a deletion between the steps gives no session and no change", async () => {
    const keep = await person({ admin: true });
    void keep;
    const a = await person({ factor: true });
    const b = await person({ factor: true });
    const c = await person({ factor: true });
    const ca = await challengeOf(a.email);
    const cb = await challengeOf(b.email);
    const cc = await challengeOf(c.email);
    await setPassword(a.u.id, "another-password-12345");
    await setStatus(b.u.id, "blocked", { by: "cli" });
    deleteUser(c.u.id, { by: "cli" });
    for (const [x, ch] of [[a, ca], [b, cb], [c, cc]] as const) {
      clock.now += 61_000; // the three password steps came from one address: let its wait go
      const r = await codeStep(ch, now(x.key, 1));
      expect(r.status).toBe(401);
      expect(r.headers.get("set-cookie")).toBeNull();
      expect(sessionsOf(x.u.id)).toHaveLength(0);
    }
    expect(secondFactorStatus(a.u.id).recoveryLeft).toBe(10);
    expect((await lines()).filter((l) => l.action === "sign-in" && l.result === "ok" && [a, b, c].some((x) => x.u.id === l.userId))).toEqual([]);
  });

  it("a handled failure between 'session saved' and 'code used up' leaves no cookie, no session, and the code valid", async () => {
    const p = await person({ factor: true });
    const c = await challengeOf(p.email);
    mkdirSync(tmpFile());
    const r = await codeStep(c, p.codes[0]!);
    rmSync(tmpFile(), { recursive: true });
    expect(r.status).toBe(500);
    expect(r.headers.get("set-cookie")).toBeNull();
    expect(sessionsOf(p.u.id)).toHaveLength(0);
    expect(secondFactorStatus(p.u.id).recoveryLeft).toBe(10);
    const again = await codeStep(await challengeOf(p.email), p.codes[0]!);
    expect(again.status).toBe(200);
    expect(again.headers.getSetCookie()[0]).toContain("scf_session_");
  });

  it("a lock that cannot be released after the code was used up still signs in, and the code is spent", async () => {
    const p = await person({ factor: true });
    const c = await challengeOf(p.email);
    hook.failOn = 2; // the first release belongs to the session, the second to the use of the code
    const r = await codeStep(c, p.codes[0]!);
    hook.failOn = 0;
    rmSync(join(home, "auth.lock"), { recursive: true, force: true }); // the failed release left it
    expect(r.status).toBe(200);
    expect(r.headers.getSetCookie()[0]).toContain("scf_session_");
    expect(logs).toContain("auth: second-factors.json cannot-unlock");
    expect((await codeStep(await challengeOf(p.email), p.codes[0]!)).status).toBe(401);
  });

  it("a handled failure with a session cookie keeps the session the browser came with", async () => {
    const s = await signedInThenFactor();
    const c = await s.challenge();
    mkdirSync(tmpFile());
    const r = await s.step(c, s.codes[0]!);
    rmSync(tmpFile(), { recursive: true });
    expect(r.status).toBe(500);
    expect(r.headers.get("set-cookie")).toBeNull();
    expect(findSession(s.oldToken)).toBeDefined();
    expect(sessionsOf(s.p.u.id).map((x) => x.id)).toEqual([sessionId(s.oldToken)]);
    expect(secondFactorStatus(s.p.u.id).recoveryLeft).toBe(10);
  });

  it("a right code with a session cookie replaces that session", async () => {
    const s = await signedInThenFactor();
    const r = await s.step(await s.challenge(), s.codes[0]!);
    expect(r.status).toBe(200);
    expect(r.headers.getSetCookie()[0]).toContain("scf_session_");
    expect(r.headers.getSetCookie()[0]!.split(";")[0]).not.toBe(s.oldCookie);
    expect(findSession(s.oldToken)).toBeUndefined();
    expect(sessionsOf(s.p.u.id)).toHaveLength(1);
  });

  it("the old session cannot be revoked after the code is used up: the sign-in stands, the old session stays, and it is logged", async () => {
    const s = await signedInThenFactor();
    const c = await s.challenge();
    hook.failSessionsWrite = 2; // write 1 saves the new session, write 2 is the revocation
    const r = await s.step(c, s.codes[0]!);
    hook.failSessionsWrite = 0;
    expect(r.status).toBe(200);
    const cookie = r.headers.getSetCookie()[0]!;
    expect(cookie).toContain("scf_session_");
    expect(logs).toContain("auth: sessions.json cannot-write");
    expect(findSession(s.oldToken)).toBeDefined();
    expect(findSession(cookie.split(";")[0]!.split("=")[1])).toBeDefined();
    expect(secondFactorStatus(s.p.u.id).recoveryLeft).toBe(9);
    expect((await codeStep(await challengeOf(s.p.email), s.codes[0]!)).status).toBe(401);
  });

  it("two requests with the same challenge and recovery code: one cookie, one session", async () => {
    const p = await person({ factor: true });
    const c = await challengeOf(p.email);
    const both = await Promise.all([codeStep(c, p.codes[0]!), codeStep(c, p.codes[0]!)]);
    const ok = both.filter((r) => r.status === 200);
    const lost = both.filter((r) => r.status === 401);
    expect(ok).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]!.headers.get("set-cookie")).toBeNull();
    expect(ok[0]!.headers.getSetCookie()[0]).toContain("scf_session_");
    expect(sessionsOf(p.u.id)).toHaveLength(1);
  });
});

describe("the requirement", () => {
  it("asks an account without a factor to set one up, then signs in with recovery codes", async () => {
    const admin = await person({ admin: true });
    const p = await person();
    setSecondFactorRequired(true, admin.u.id);
    try {
      const r = await password(p.email);
      const body = await json(r);
      expect(r.headers.get("set-cookie")).toBeNull();
      expect(body).toMatchObject({ secondFactor: "enroll" });
      expect(body.secret).toMatch(/^[A-Z2-7]{32}$/);
      expect(String(body.uri)).toContain(`secret=${body.secret}`);
      const key = base32Decode(body.secret as string)!;
      expect((await codeStep(body.challenge as string, "000000")).status).toBe(401);
      const done = await codeStep(body.challenge as string, now(key));
      expect(done.status).toBe(200);
      expect(done.headers.getSetCookie()[0]).toContain("scf_session_");
      expect(((await json(done)).recoveryCodes as string[])).toHaveLength(10);
      expect(secondFactorStatus(p.u.id).on).toBe(true);
      expect((await json(await password(p.email))).secondFactor).toBe("code");
    } finally {
      setSecondFactorRequired(false, admin.u.id);
    }
  });

  it("a handled failure when turning the factor on leaves no cookie, no session, and the factor off", async () => {
    const admin = await person({ admin: true });
    const p = await person();
    setSecondFactorRequired(true, admin.u.id);
    try {
      const body = await json(await password(p.email));
      const key = base32Decode(body.secret as string)!;
      mkdirSync(tmpFile());
      const r = await codeStep(body.challenge as string, now(key));
      rmSync(tmpFile(), { recursive: true });
      expect(r.status).toBe(500);
      expect(r.headers.get("set-cookie")).toBeNull();
      expect(sessionsOf(p.u.id)).toHaveLength(0);
      expect(secondFactorStatus(p.u.id).on).toBe(false);
    } finally {
      setSecondFactorRequired(false, admin.u.id);
    }
  });
});

describe("the account routes", () => {
  const call = (who: TestSession, method: string, path: string, body?: unknown) =>
    fetch(base + path, { method, headers: { ...who.headers(method), "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

  it("turns on, shows no key again, makes new codes, and turns off with a right code", async () => {
    const p = await person();
    const who = await signInAs(base, { email: p.email, create: false });
    const status = await json(await call(who, "GET", "/api/account/second-factor"));
    expect(status).toEqual({ available: true, on: false, recoveryLeft: 0, required: false });
    expect((await call(who, "POST", "/api/account/second-factor/recovery-codes", {})).status).toBe(409);
    const a = await json(await call(who, "POST", "/api/account/second-factor", {}));
    const b = await json(await call(who, "POST", "/api/account/second-factor", {}));
    expect(a.secret).not.toBe(b.secret);
    expect((await call(who, "POST", "/api/account/second-factor/confirm", { code: "000000" })).status).toBe(400);
    const confirmed = await call(who, "POST", "/api/account/second-factor/confirm", { code: now(base32Decode(b.secret as string)!) });
    const done = await json(confirmed);
    expect(done.on).toBe(true);
    expect(done.recoveryCodes as string[]).toHaveLength(10);
    expect(JSON.stringify(done)).not.toContain(b.secret as string);
    const after = await call(who, "GET", "/api/account/second-factor");
    expect(await after.text()).not.toContain(b.secret as string);
    expect((await call(who, "POST", "/api/account/second-factor", {})).status).toBe(409);
    const codes = await json(await call(who, "POST", "/api/account/second-factor/recovery-codes", {}));
    expect(codes.recoveryCodes as string[]).toHaveLength(10);
    expect((await call(who, "POST", "/api/account/second-factor/off", { code: "000000" })).status).toBe(403);
    expect((await call(who, "POST", "/api/account/second-factor/off", { code: (codes.recoveryCodes as string[])[0] })).status).toBe(200);
    expect(secondFactorStatus(p.u.id).on).toBe(false);
    expect((await lines()).filter((l) => l.userId === p.u.id).map((l) => l.action)).toEqual(expect.arrayContaining(["second-factor-on", "second-factor-codes", "second-factor-off"]));
  });

  it("turning off is refused with 409 while a second factor is required, and a preview call is a 403", async () => {
    const admin = await person({ admin: true });
    const p = await person({ factor: true });
    setSecondFactorRequired(true, admin.u.id);
    try {
      const c = await challengeOf(p.email);
      const done = await codeStep(c, now(p.key, 1));
      const cookie = done.headers.getSetCookie()[0]!.split(";")[0]!;
      const csrf = (await json(done)).csrfToken as string;
      const who = { cookie, headers: (m = "GET") => ({ cookie, ...(m === "GET" ? {} : { "x-csrf-token": csrf }) }) } as TestSession;
      expect((await call(who, "POST", "/api/account/second-factor/off", { code: p.codes[1] })).status).toBe(409);
      expect((await call(who, "GET", "/api/account/second-factor?as=someone")).status).toBe(403);
    } finally {
      setSecondFactorRequired(false, admin.u.id);
    }
  });
});

describe("the admin calls", () => {
  const call = (who: TestSession, method: string, path: string, body?: unknown) =>
    fetch(base + path, { method, headers: { ...who.headers(method), "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

  it("resets a person's factor with an audit line, answers 409 for none, and refuses a user", async () => {
    const p = await person({ factor: true });
    const boss = await person({ admin: true });
    const other = await person();
    const admin = await signInAs(base, { email: boss.email, create: false });
    const user = await signInAs(base, { email: other.email, create: false });
    expect((await call(user, "DELETE", `/api/users/${p.u.id}/second-factor`)).status).toBe(403);
    const list = (await (await call(admin, "GET", "/api/users")).json()) as { id: string; secondFactor: boolean | null }[];
    expect(list.find((x) => x.id === p.u.id)?.secondFactor).toBe(true);
    expect(list.find((x) => x.id === other.u.id)?.secondFactor).toBe(false);
    const r = await call(admin, "DELETE", `/api/users/${p.u.id}/second-factor`);
    expect(r.status).toBe(200);
    expect(((await json(r)).user as { secondFactor: boolean }).secondFactor).toBe(false);
    expect((await lines()).find((l) => l.action === "second-factor-reset")).toMatchObject({ by: boss.u.id, userId: p.u.id });
    expect((await call(admin, "DELETE", `/api/users/${p.u.id}/second-factor`)).status).toBe(409);
    expect((await password(p.email)).headers.getSetCookie()[0]).toContain("scf_session_");
  });

  it("sets the requirement with a settings line, and refuses a value that is not true or false", async () => {
    const boss = await person({ admin: true });
    const admin = await signInAs(base, { email: boss.email, create: false });
    expect((await call(admin, "PUT", "/api/users/second-factor-required", { required: "yes" })).status).toBe(400);
    expect((await call(admin, "PUT", "/api/users/second-factor-required", { required: true })).status).toBe(200);
    expect((await call(admin, "GET", "/api/account/second-factor").then(json)).required).toBe(true);
    expect((await call(admin, "PUT", "/api/users/second-factor-required", { required: false })).status).toBe(200);
    expect((await lines()).find((l) => l.action === "settings-change" && l.target === "second-factor-required")).toMatchObject({ detail: "off -> on" });
  });

  it("a broken file shows null in the list and fails every password sign-in with 500", async () => {
    const boss = await person({ admin: true });
    const admin = await signInAs(base, { email: boss.email, create: false });
    const saved = readFileSync(secondFactorsPath(), "utf8");
    writeFileSync(secondFactorsPath(), "{ nope");
    try {
      const list = (await (await call(admin, "GET", "/api/users")).json()) as { secondFactor: boolean | null }[];
      expect(list.every((x) => x.secondFactor === null)).toBe(true);
      const r = await password(boss.email);
      expect(r.status).toBe(500);
      expect(r.headers.get("set-cookie")).toBeNull();
    } finally {
      writeFileSync(secondFactorsPath(), saved);
    }
  });
});
