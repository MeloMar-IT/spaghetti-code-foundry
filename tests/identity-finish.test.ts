import { validateHeaderValue } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_REDIRECTING,
  REASON_FINISH_BAD,
  REASON_FINISH_BUSY,
  REASON_FINISH_THREW,
  REASON_FINISH_TIMEOUT,
  disposeIdentity,
  finishIdentity,
  hasIdentityFinish,
  readIdentityRedirect,
  redirectIdentity,
  supplyIdentity,
  type IdentityProvider,
  type IdentityRedirect,
  type IdentityRequest,
} from "../src/auth/identity.js";
import { MAX_FINISH_FIELDS, readPostedForm } from "../src/server/identity-redirect.js";

// The finish() part of the identity-provider contract (#2055): the same-site check, the call rules, and the form parser.

const REQ: IdentityRequest = { method: "POST", url: "/api/identity/finish", headers: { cookie: "scf_session_1=x" }, remoteAddress: "127.0.0.1" };
const OK: IdentityRedirect = { location: "/api/identity/callback?x=1", cookies: [{ name: "scf_idp_flow", value: "abc", maxAgeSeconds: 60 }] };
let reasons: string[] = [];

function supply(provider: IdentityProvider): void {
  reasons = [];
  expect(supplyIdentity({ owner: "t", plugin: "t", provider, report: (r) => reasons.push(r) })).toBe("ok");
}
const withFinish = (finish: IdentityProvider["finish"]): IdentityProvider => ({ resolve: () => null, ...(finish ? { finish } : {}) });
afterEach(() => {
  disposeIdentity("t");
  vi.useRealTimers();
});

/** Fake timers and performance.now(), so the deadline does not depend on the machine's speed. */
function fakeClock(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
}

/** A promise that the test settles itself. */
function deferred(): { promise: Promise<IdentityRedirect>; resolve: (v: IdentityRedirect) => void; reject: (e: Error) => void } {
  let resolve!: (v: IdentityRedirect) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<IdentityRedirect>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("readIdentityRedirect with sameSite", () => {
  it.each(["/", "/api/identity/callback?x=1", "/a/b#c"])("accepts %s", (location) => {
    expect(readIdentityRedirect({ location }, { sameSite: true })).toEqual({ location });
  });
  it("keeps the cookies", () => {
    expect(readIdentityRedirect(OK, { sameSite: true })).toEqual(OK);
  });
  it.each(["https://idp.example.invalid/a", "http://127.0.0.1:9/a", "//evil.example.invalid", "/\\evil", "javascript:alert(1)", "", "/\u2713", "/\u4f60\u597d"])("refuses %s", (location) => {
    expect(readIdentityRedirect({ location }, { sameSite: true })).toBeUndefined();
  });
  it("refuses a location that is not printable ASCII, also without the option (a Location header would not be sent)", () => {
    expect(readIdentityRedirect({ location: "/\u2713" })).toBeUndefined();
    expect(readIdentityRedirect({ location: "https://idp.example.invalid/\u00e9" })).toBeUndefined();
  });
  it("refuses every location that Node's header check refuses, with and without sameSite", () => {
    const wrong: number[] = [];
    let refused = 0;
    for (let c = 0; c <= 0xffff; c++) {
      const v = "/" + String.fromCodePoint(c);
      let nodeRefuses = false;
      try {
        validateHeaderValue("location", v);
      } catch {
        nodeRefuses = true;
      }
      if (!nodeRefuses) continue;
      refused++;
      if (readIdentityRedirect({ location: v }) !== undefined || readIdentityRedirect({ location: v }, { sameSite: true }) !== undefined) wrong.push(c);
    }
    expect(wrong).toEqual([]);
    expect(refused).toBeGreaterThan(0);
  });
  it("refuses a cookie name that is not scf_idp_*", () => {
    expect(readIdentityRedirect({ location: "/", cookies: [{ name: "scf_session_1", value: "a", maxAgeSeconds: 1 }] }, { sameSite: true })).toBeUndefined();
  });
  it("still accepts an absolute URL without the option", () => {
    expect(readIdentityRedirect({ location: "https://idp.example.invalid/a" })).toEqual({ location: "https://idp.example.invalid/a" });
  });
});

describe("finishIdentity", () => {
  it("gives an error with no provider, and with a provider without finish", async () => {
    expect(hasIdentityFinish()).toBe(false);
    expect(await finishIdentity(REQ, {})).toEqual({ kind: "error" });
    supply(withFinish(undefined));
    expect(hasIdentityFinish()).toBe(false);
    expect(await finishIdentity(REQ, {})).toEqual({ kind: "error" });
    expect(reasons).toEqual([]);
  });

  it("gives ok with the cookies, and the provider gets frozen copies without the session cookie", async () => {
    const seen: { req?: IdentityRequest; form?: Readonly<Record<string, string>> } = {};
    supply(
      withFinish((request, form) => {
        seen.req = request;
        seen.form = form;
        return OK;
      }),
    );
    expect(hasIdentityFinish()).toBe(true);
    const posted: Record<string, string> = { SAMLResponse: "abc", RelayState: "r" };
    expect(await finishIdentity(REQ, posted)).toEqual({ kind: "ok", redirect: OK });
    expect(Object.isFrozen(seen.form)).toBe(true);
    expect(Object.getPrototypeOf(seen.form)).toBeNull();
    expect({ ...seen.form }).toEqual(posted);
    expect(() => {
      (seen.form as Record<string, string>).SAMLResponse = "other";
    }).toThrow(TypeError);
    expect(Object.isFrozen(seen.req)).toBe(true);
    expect(posted.SAMLResponse).toBe("abc");
    expect(reasons).toEqual([]);
  });

  it("reports REASON_FINISH_THREW once for a sync and an async throw, and shows no error text", async () => {
    supply(
      withFinish(() => {
        throw new Error("SECRET-TEXT");
      }),
    );
    expect(await finishIdentity(REQ, {})).toEqual({ kind: "error" });
    disposeIdentity("t");
    supply(withFinish(() => Promise.reject(new Error("SECRET-TEXT"))));
    expect(await finishIdentity(REQ, {})).toEqual({ kind: "error" });
    expect(await finishIdentity(REQ, {})).toEqual({ kind: "error" });
    expect(reasons).toEqual([REASON_FINISH_THREW]);
    expect(JSON.stringify(reasons)).not.toContain("SECRET");
  });

  it("gives REASON_FINISH_TIMEOUT for an answer that never comes", async () => {
    fakeClock();
    const never = deferred();
    supply(withFinish(() => never.promise));
    const run = finishIdentity(REQ, {}, { timeoutMs: 20 });
    await vi.advanceTimersByTimeAsync(20);
    expect(await run).toEqual({ kind: "error" });
    expect(reasons).toEqual([REASON_FINISH_TIMEOUT]);
    never.resolve(OK);
  });

  it("gives REASON_FINISH_TIMEOUT for a sync answer that took longer than the limit", async () => {
    // only performance.now() is faked: the timer is real but nothing waits for it, and the clock moves inside the call
    vi.useFakeTimers({ toFake: ["performance"] });
    supply(
      withFinish(() => {
        vi.advanceTimersByTime(40);
        return OK;
      }),
    );
    expect(await finishIdentity(REQ, {}, { timeoutMs: 20 })).toEqual({ kind: "error" });
    expect(reasons).toEqual([REASON_FINISH_TIMEOUT]);
  });

  it.each([
    ["an absolute URL", { location: "https://idp.example.invalid/a" }],
    ["an unknown key", { location: "/", extra: 1 }],
    ["a session cookie name", { location: "/", cookies: [{ name: "scf_session_1", value: "a", maxAgeSeconds: 1 }] }],
    ["a location that is not ASCII", { location: "/\u2713" }],
    ["nothing", undefined],
  ])("gives REASON_FINISH_BAD for %s", async (_name, answer) => {
    supply(withFinish(() => answer as IdentityRedirect));
    expect(await finishIdentity(REQ, {})).toEqual({ kind: "error" });
    expect(reasons).toEqual([REASON_FINISH_BAD]);
  });

  it("refuses the ninth waiting call, has its own counter, and frees places when calls settle", async () => {
    fakeClock();
    const waiting = Array.from({ length: MAX_REDIRECTING }, () => deferred());
    let next = 0;
    supply({
      resolve: () => null,
      redirect: () => OK,
      finish: () => (next < waiting.length ? waiting[next++]!.promise : Promise.resolve(OK)),
    });
    // eight calls time out but are not settled: they keep their places
    const first = Array.from({ length: MAX_REDIRECTING }, () => finishIdentity(REQ, {}, { timeoutMs: 20 }));
    await vi.advanceTimersByTimeAsync(20);
    for (const r of await Promise.all(first)) expect(r).toEqual({ kind: "error" });
    expect(reasons).toEqual([REASON_FINISH_TIMEOUT]);
    expect(await finishIdentity(REQ, {})).toEqual({ kind: "error" });
    expect(reasons).toEqual([REASON_FINISH_TIMEOUT, REASON_FINISH_BUSY]);
    // start and callback have their own counter
    expect((await redirectIdentity("start", REQ)).kind).toBe("ok");
    // one resolves, one rejects late: both release their place and nothing is left unhandled
    waiting[0]!.resolve(OK);
    waiting[1]!.reject(new Error("late"));
    await Promise.allSettled([waiting[0]!.promise, waiting[1]!.promise]);
    expect(await finishIdentity(REQ, {})).toEqual({ kind: "ok", redirect: OK });
    for (const d of waiting.slice(2)) d.resolve(OK);
  });
});

describe("readPostedForm", () => {
  const form = (s: string) => readPostedForm(Buffer.from(s));

  it("reads fields into a frozen object without a prototype", () => {
    const r = form("a=1&b=2");
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok") return;
    expect({ ...r.form }).toEqual({ a: "1", b: "2" });
    expect(Object.isFrozen(r.form)).toBe(true);
    expect(Object.getPrototypeOf(r.form)).toBeNull();
  });
  it("decodes + and %20, and gives an empty form for an empty body", () => {
    const r = form("a=x+y%20z");
    expect(r.kind === "ok" && r.form.a).toBe("x y z");
    const e = form("");
    expect(e.kind === "ok" && Object.keys(e.form).length).toBe(0);
  });
  it("keeps __proto__ as a plain field", () => {
    const r = form("__proto__=x");
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok") return;
    expect(Object.keys(r.form)).toEqual(["__proto__"]);
    expect(Object.getPrototypeOf(r.form)).toBeNull();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
  it("takes 20 fields and refuses 21", () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => `f${i}=v`).join("&");
    expect(form(many(MAX_FINISH_FIELDS)).kind).toBe("ok");
    expect(form(many(MAX_FINISH_FIELDS + 1)).kind).toBe("too-many");
  });
  it("refuses a name that comes twice", () => {
    expect(form("a=1&a=2").kind).toBe("twice");
  });
});
