import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LOGOUT_RESERVE,
  MAX_REDIRECTING,
  REASON_BAD,
  REASON_BUSY,
  REASON_FINISH_BAD,
  REASON_TAKEN,
  REASON_THREW,
  finishIdentity,
  identityProblems,
  reportIdentityProblem,
  REASON_REDIRECT_BAD,
  REASON_REDIRECT_BUSY,
  REASON_REDIRECT_THREW,
  REASON_REDIRECT_TIMEOUT,
  disposeIdentity,
  hasIdentityRedirect,
  readIdentityRedirect,
  redirectIdentity,
  resolveIdentity,
  supplyIdentity,
  type IdentityProvider,
  type IdentityRequest,
  type RedirectStep,
} from "../src/auth/identity.js";

// The redirect() part of the identity-provider contract (#1706): the strict check of its answer, and the call rules.

const REQ: IdentityRequest = { method: "GET", url: "/api/identity/start", headers: {}, remoteAddress: "127.0.0.1" };
let reasons: string[] = [];

function supply(provider: IdentityProvider): void {
  reasons = [];
  expect(supplyIdentity({ owner: "t", plugin: "t", provider, report: (r) => reasons.push(r) })).toBe("ok");
}
afterEach(() => disposeIdentity("t"));

describe("readIdentityRedirect", () => {
  it.each(["/", "/x?y", "https://idp.example.invalid/auth?a=b", "http://127.0.0.1:9/a", "http://localhost/a", "http://[::1]:5/a"])("accepts %s", (location) => {
    expect(readIdentityRedirect({ location })).toEqual({ location });
  });

  it.each([
    "//evil.example.invalid",
    "/\\evil",
    "javascript:alert(1)",
    "http://example.com/a",
    "https://user:pass@idp.example.invalid/a",
    "/a\nSet-Cookie: x=1",
    "/a b",
    "",
    "relative/path",
    `/${"a".repeat(2_048)}`,
  ])("refuses the location %j", (location) => {
    expect(readIdentityRedirect({ location })).toBeUndefined();
  });

  it("refuses what is not an object, an unknown key and a missing location", () => {
    for (const v of [null, undefined, "/", 5, [], {}, { location: "/", extra: 1 }, { location: 5 }]) expect(readIdentityRedirect(v)).toBeUndefined();
  });

  it("accepts up to 4 cookies and keeps their fields", () => {
    const cookies = [
      { name: "scf_idp_a", value: "abc-_9", maxAgeSeconds: 0 },
      { name: "scf_idp_session", value: "", maxAgeSeconds: 86_400 },
    ];
    expect(readIdentityRedirect({ location: "/", cookies })).toEqual({ location: "/", cookies });
  });

  it("refuses bad cookies: too many, bad names, bad values, bad ages, a name twice, an unknown key", () => {
    const c = (o: object) => ({ name: "scf_idp_a", value: "v", maxAgeSeconds: 10, ...o });
    const bad: unknown[] = [
      Array.from({ length: 5 }, (_, i) => c({ name: `scf_idp_n${i}` })),
      [c({ name: "scf_session_1" })],
      [c({ name: "foo" })],
      [c({ name: "scf_idp_" })],
      [c({ name: "scf_idp_UPPER" })],
      [c({ value: "a;b" })],
      [c({ value: "a=b" })],
      [c({ value: "a".repeat(513) })],
      [c({ maxAgeSeconds: -1 })],
      [c({ maxAgeSeconds: 86_401 })],
      [c({ maxAgeSeconds: 1.5 })],
      [c({ maxAgeSeconds: "5" })],
      [c({}), c({})],
      [c({ path: "/" })],
      "scf_idp_a",
    ];
    for (const cookies of bad) expect(readIdentityRedirect({ location: "/", cookies })).toBeUndefined();
  });
});

describe("redirectIdentity", () => {
  it("is an error without a provider, and with a provider that has no redirect()", async () => {
    expect(hasIdentityRedirect()).toBe(false);
    expect((await redirectIdentity("start", REQ)).kind).toBe("error");
    supply({ resolve: () => null });
    expect(hasIdentityRedirect()).toBe(false);
    expect((await redirectIdentity("start", REQ)).kind).toBe("error");
    expect(reasons).toEqual([]); // nothing to report: the provider does not do this
  });

  it("gives a valid answer, passes each step through, and freezes the request", async () => {
    const steps: RedirectStep[] = [];
    let frozen = false;
    supply({
      resolve: () => null,
      redirect: (step, request) => {
        steps.push(step);
        frozen = Object.isFrozen(request) && Object.isFrozen(request.headers);
        return { location: "/", cookies: [{ name: "scf_idp_a", value: "v", maxAgeSeconds: 5 }] };
      },
    });
    expect(hasIdentityRedirect()).toBe(true);
    for (const step of ["start", "callback", "logout"] as const) {
      expect(await redirectIdentity(step, REQ)).toEqual({ kind: "ok", redirect: { location: "/", cookies: [{ name: "scf_idp_a", value: "v", maxAgeSeconds: 5 }] } });
    }
    expect(steps).toEqual(["start", "callback", "logout"]);
    expect(frozen).toBe(true);
  });

  it("reports a throw once, with a fixed reason and none of the text", async () => {
    supply({
      resolve: () => null,
      redirect: () => {
        throw new Error("SECRET-TEXT");
      },
    });
    expect((await redirectIdentity("start", REQ)).kind).toBe("error");
    expect((await redirectIdentity("callback", REQ)).kind).toBe("error");
    expect(reasons).toEqual([REASON_REDIRECT_THREW]);
  });

  it("reports a rejection the same way", async () => {
    supply({ resolve: () => null, redirect: () => Promise.reject(new Error("SECRET-TEXT")) });
    expect((await redirectIdentity("start", REQ)).kind).toBe("error");
    expect(reasons).toEqual([REASON_REDIRECT_THREW]);
  });

  it("stops a call that does not answer in time and aborts its signal", async () => {
    let signal: AbortSignal | undefined;
    supply({
      resolve: () => null,
      redirect: (_s, _r, s) => {
        signal = s;
        return new Promise(() => {});
      },
    });
    vi.useFakeTimers();
    try {
      const call = redirectIdentity("start", REQ, { timeoutMs: 5_000 });
      await vi.advanceTimersByTimeAsync(5_001);
      expect((await call).kind).toBe("error");
    } finally {
      vi.useRealTimers();
    }
    expect(reasons).toEqual([REASON_REDIRECT_TIMEOUT]);
    expect(signal?.aborted).toBe(true);
  });

  it("keeps places for logout: 8 waiting start calls cannot stop a logout, and a logout is refused only past the reserve", async () => {
    const release: (() => void)[] = [];
    const steps: RedirectStep[] = [];
    supply({
      resolve: () => null,
      redirect: (step) => {
        steps.push(step);
        return new Promise((ok) => release.push(() => ok({ location: "/" })));
      },
    });
    const waiting = Array.from({ length: MAX_REDIRECTING }, () => redirectIdentity("start", REQ));
    expect((await redirectIdentity("start", REQ)).kind).toBe("error"); // start is full
    const logouts = Array.from({ length: LOGOUT_RESERVE }, () => redirectIdentity("logout", REQ));
    expect(steps.filter((s) => s === "logout")).toHaveLength(LOGOUT_RESERVE);
    expect((await redirectIdentity("logout", REQ)).kind).toBe("error"); // past the reserve
    for (const r of release) r();
    for (const w of await Promise.all([...waiting, ...logouts])) expect(w.kind).toBe("ok");
  });

  it("refuses an answer that is not valid", async () => {
    supply({ resolve: () => null, redirect: () => ({ location: "//evil.example.invalid" }) });
    expect((await redirectIdentity("start", REQ)).kind).toBe("error");
    expect(reasons).toEqual([REASON_REDIRECT_BAD]);
  });

  it("allows 8 calls to wait, refuses the 9th, and leaves resolve() alone", async () => {
    const release: (() => void)[] = [];
    supply({
      resolve: () => null,
      redirect: () => new Promise((ok) => release.push(() => ok({ location: "/" }))),
    });
    const waiting = Array.from({ length: MAX_REDIRECTING }, () => redirectIdentity("start", REQ));
    expect((await redirectIdentity("start", REQ)).kind).toBe("error");
    expect(reasons).toEqual([REASON_REDIRECT_BUSY]);
    expect((await resolveIdentity(REQ)).kind).toBe("none"); // its own counter
    expect(reasons).not.toContain(REASON_BUSY);
    for (const r of release) r();
    for (const w of await Promise.all(waiting)) expect(w.kind).toBe("ok");
  });
});

describe("a refused or unproven call, and clearing (#2150)", () => {
  const refusal = () => Object.assign(new Error("no"), { signInRefused: true });
  const fresh = (p: Partial<IdentityProvider>): IdentityProvider => ({ resolve: () => null, ...p });
  const reasonsNow = () => identityProblems().map((p) => p.reason);

  it("a refusal mark gives no report, for redirect (sync and async), finish and resolve", async () => {
    let mode: "sync" | "async" = "sync";
    supply(
      fresh({
        resolve: () => {
          throw refusal();
        },
        redirect: () => {
          if (mode === "sync") throw refusal();
          return Promise.reject(refusal());
        },
        finish: () => {
          throw refusal();
        },
      }),
    );
    expect((await redirectIdentity("callback", REQ)).kind).toBe("error");
    mode = "async";
    expect((await redirectIdentity("callback", REQ)).kind).toBe("error");
    expect((await finishIdentity(REQ, {})).kind).toBe("error");
    expect((await resolveIdentity(REQ)).kind).toBe("error");
    expect(reasons).toEqual([]);
    expect(identityProblems()).toEqual([]);
  });

  it("a mark as a getter, as a non-true value, or on a Proxy (no trap runs) is a fault", async () => {
    let traps = 0;
    const handler = new Proxy({}, { get: () => () => void traps++ }) as ProxyHandler<object>;
    const thrown: unknown[] = [
      Object.defineProperty(new Error("x"), "signInRefused", { get: () => true }),
      Object.assign(new Error("x"), { signInRefused: "yes" }),
      new Proxy(refusal(), handler),
    ];
    let i = 0;
    supply(
      fresh({
        redirect: () => {
          throw thrown[i++];
        },
      }),
    );
    for (let n = 0; n < thrown.length; n++) expect((await redirectIdentity("callback", REQ)).kind).toBe("error");
    expect(reasons).toEqual([REASON_REDIRECT_THREW]);
    expect(traps).toBe(0);
  });

  it("a proven redirect clears the redirect reasons only; unproven clears nothing; a fault that comes back is reported again", async () => {
    let step: "throw" | "good" | "unproven" = "throw";
    supply(
      fresh({
        resolve: () => {
          throw new Error("x");
        },
        redirect: () => {
          if (step === "throw") throw new Error("x");
          return step === "good" ? { location: "/" } : { location: "/", unproven: true };
        },
      }),
    );
    await resolveIdentity(REQ);
    await redirectIdentity("callback", REQ);
    expect(identityProblems()).toEqual([
      { plugin: "t", reason: REASON_THREW },
      { plugin: "t", reason: REASON_REDIRECT_THREW },
    ]);
    step = "unproven";
    expect((await redirectIdentity("callback", REQ)).kind).toBe("ok");
    expect(reasonsNow()).toContain(REASON_REDIRECT_THREW);
    step = "good";
    expect((await redirectIdentity("callback", REQ)).kind).toBe("ok");
    expect(reasonsNow()).toEqual([REASON_THREW]); // the reason of resolve stays: another function
    step = "throw";
    await redirectIdentity("callback", REQ);
    expect(reasons).toEqual([REASON_THREW, REASON_REDIRECT_THREW, REASON_REDIRECT_THREW]);
  });

  it("resolve and finish clear their own reasons; TAKEN stays", async () => {
    let bad = true;
    supply(fresh({ resolve: () => (bad ? ({ id: "x" } as never) : null), finish: () => (bad ? { location: "https://idp.example.invalid/a" } : { location: "/a" }) }));
    await resolveIdentity(REQ);
    await finishIdentity(REQ, {});
    reportIdentityProblem(REASON_TAKEN);
    expect(reasonsNow()).toEqual([REASON_BAD, REASON_FINISH_BAD, REASON_TAKEN]);
    bad = false;
    expect((await resolveIdentity(REQ)).kind).toBe("none");
    expect(reasonsNow()).toEqual([REASON_FINISH_BAD, REASON_TAKEN]);
    expect((await finishIdentity(REQ, {})).kind).toBe("ok");
    expect(reasonsNow()).toEqual([REASON_TAKEN]);
  });

  it("refused calls free their places, and with no provider there are no problems", async () => {
    expect(identityProblems()).toEqual([]);
    supply(
      fresh({
        redirect: () => {
          throw refusal();
        },
      }),
    );
    for (let n = 0; n < MAX_REDIRECTING + 2; n++) expect((await redirectIdentity("callback", REQ)).kind).toBe("error");
    expect(reasons).toEqual([]);
    disposeIdentity("t");
    expect(identityProblems()).toEqual([]);
  });
});
