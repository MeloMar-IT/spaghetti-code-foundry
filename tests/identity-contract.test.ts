import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { identityProviderContract, ContractFailure } from "../src/index.js";
import type { IdentityAnswer, IdentityProvider, IdentityProviderContractSubject, IdentityRequest } from "../src/index.js";
import { hasIdentityProvider, identityAnswerProblem, readIdentityAnswer, resolveIdentity } from "../src/auth/identity.js";

const ID = "3f2b8c1e-5d4a-4b6f-9a7e-1c2d3e4f5a6b";
const OTHER_ID = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const TOKEN = "t-ann";
const AUTH = `Bearer ${TOKEN}`;

const signedIn: IdentityRequest = { method: "GET", url: "/api/session", headers: { authorization: AUTH }, remoteAddress: "127.0.0.1" };
const signedOut: IdentityRequest = { method: "GET", url: "/api/session", headers: {}, remoteAddress: "127.0.0.1" };
const ann: IdentityAnswer = { id: ID, name: "Ann", roles: ["admin"], workspace: "team-a", groups: ["devs", "ops"] };

/** The fake: knows one token and answers that person; nobody for anything else. */
function fakeProvider(o: { omitOptional?: boolean } = {}): IdentityProvider {
  return {
    resolve: (request) => {
      if (request.headers.authorization !== AUTH) return null;
      return o.omitOptional ? { id: ID, name: "Ann", roles: ["admin"] } : { ...ann };
    },
  };
}
const subjectOf = (provider: unknown, person: IdentityProviderContractSubject["person"] = { id: ID, name: "Ann", role: "admin", workspace: "team-a", groups: ["ops", "devs"] }) =>
  ({ provider, signedIn, signedOut, person }) as IdentityProviderContractSubject;

const failureOf = async (provider: unknown, caseIndex: number, person?: IdentityProviderContractSubject["person"], timeoutMs?: number): Promise<string> => {
  const cases = identityProviderContract(() => subjectOf(provider, person), timeoutMs ? { timeoutMs } : undefined);
  const e = await cases[caseIndex]!.run().then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(ContractFailure);
  return (e as Error).message;
};

afterEach(() => {
  vi.useRealTimers();
});

/** A fake clock for the timers and for performance.now(), so the deadline checks do not depend on the machine's speed. */
function fakeClock(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
}

describe("identityProviderContract: the fake", () => {
  for (const c of identityProviderContract(() => subjectOf(fakeProvider()))) {
    it(`fake: ${c.name}`, async () => {
      await expect(c.run()).resolves.toBeUndefined();
    });
  }

  it("lists 7 cases with unique names, in order, and makes the subject only when a case runs", async () => {
    const make = vi.fn(() => subjectOf(fakeProvider()));
    const cases = identityProviderContract(make);
    expect(cases.map((c) => c.name)).toEqual([
      "has a resolve() function",
      "answers a valid person for a signed-in request",
      "answers the expected person",
      "answers the expected groups (optional)",
      "answers the same person on the next request",
      "answers null when nobody is signed in",
      "finish() is optional, and answers a same-site redirect (optional)",
    ]);
    expect(make).not.toHaveBeenCalled();
    await cases[1]!.run();
    expect(make).toHaveBeenCalledTimes(1);
  });

  it("passes for a provider with no groups and no workspace, against a subject without groups", async () => {
    for (const c of identityProviderContract(() => subjectOf(fakeProvider({ omitOptional: true }), { id: ID }))) {
      await expect(c.run(), c.name).resolves.toBeUndefined();
    }
  });

  it("passes for a provider that tells people by remote address, not by headers", async () => {
    const provider: IdentityProvider = { resolve: (r) => (r.remoteAddress === "10.0.0.1" ? { id: ID, name: "Ann", roles: ["user"] } : null) };
    const make = () => ({ provider, signedIn: { method: "GET", url: "/", headers: {}, remoteAddress: "10.0.0.1" }, signedOut, person: { id: ID } });
    for (const c of identityProviderContract(make)) await expect(c.run(), c.name).resolves.toBeUndefined();
  });

  it("does not import a test framework and leaves the identity slot alone", async () => {
    const source = readFileSync(new URL("../src/auth/identity-contract.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/from "(vitest|node:test)"/);
    for (const c of identityProviderContract(() => subjectOf(fakeProvider()))) await c.run();
    expect(hasIdentityProvider()).toBe(false);
    expect(await resolveIdentity(signedIn)).toEqual({ kind: "error" });
  });

  it("throws TypeError for a bad argument", () => {
    expect(() => identityProviderContract(undefined as never)).toThrow(TypeError);
    for (const timeoutMs of [0, 30_001, 1.5]) expect(() => identityProviderContract(() => subjectOf(fakeProvider()), { timeoutMs })).toThrow(TypeError);
  });
});

describe("identityProviderContract: the subject", () => {
  const bad: [string, unknown][] = [
    ["a missing provider", { signedIn, signedOut, person: { id: ID } }],
    ["a bad person id", { provider: fakeProvider(), signedIn, signedOut, person: { id: "nope" } }],
    ["an upper-case header name", { provider: fakeProvider(), signedIn: { ...signedIn, headers: { Authorization: AUTH } }, signedOut, person: { id: ID } }],
    ["a header value that is not text", { provider: fakeProvider(), signedIn: { ...signedIn, headers: { a: 5 } }, signedOut, person: { id: ID } }],
    ["a missing signedOut", { provider: fakeProvider(), signedIn, person: { id: ID } }],
    ["signedOut that is not an object", { provider: fakeProvider(), signedIn, signedOut: "x", person: { id: ID } }],
    ["a bad role", { provider: fakeProvider(), signedIn, signedOut, person: { id: ID, role: "owner" } }],
  ];
  for (const [what, subject] of bad) {
    it(`refuses ${what}`, async () => {
      const e = await identityProviderContract(() => subject as IdentityProviderContractSubject)[1]!.run().catch((x: unknown) => x);
      expect((e as Error).message).toMatch(/^the subject is not valid: /);
      expect((e as Error).message).not.toContain(TOKEN);
      expect((e as Error).message).not.toContain("owner");
    });
  }
  it("reports a make() that throws", async () => {
    const e = await identityProviderContract(() => {
      throw new Error(`boom ${TOKEN}`);
    })[1]!.run().catch((x: unknown) => x);
    expect((e as Error).message).toMatch(/^the subject could not be made: /);
    expect((e as Error).message).not.toContain(TOKEN);
  });
});

describe("identityProviderContract: broken providers", () => {
  const cases: [string, number, unknown, string][] = [
    ["no resolve", 0, {}, "resolve() function"],
    ["undefined for signed in", 1, { resolve: () => undefined }, "answered undefined"],
    ["null for signed in", 1, { resolve: () => null }, "answered null for a signed-in request"],
    ["a bad uuid", 1, { resolve: () => ({ ...ann, id: "x" }) }, "id:"],
    ["an extra key", 1, { resolve: () => ({ ...ann, extraKey: 1 }) }, "has a key that is not allowed"],
    ["a role twice", 1, { resolve: () => ({ ...ann, roles: ["admin", "admin"] }) }, "roles: names a role twice"],
    ["a control character", 1, { resolve: () => ({ ...ann, name: "A\u0007" }) }, "name: has a control character"],
    ["another id", 2, { resolve: () => ({ ...ann, id: OTHER_ID }) }, OTHER_ID],
    ["another role", 2, { resolve: () => ({ ...ann, roles: ["user"] }) }, 'answered role "user", expected "admin"'],
    ["another workspace", 2, { resolve: () => ({ ...ann, workspace: "team-b" }) }, 'answered workspace "team-b"'],
    ["no groups", 3, { resolve: () => ({ ...ann, groups: undefined }) }, "answered no groups"],
    ["other groups", 3, { resolve: () => ({ ...ann, groups: ["x"] }) }, "answered groups"],
    ["a person for nobody", 5, { resolve: () => ({ ...ann }) }, "not null"],
    ["undefined for nobody", 5, { resolve: () => undefined }, "answered undefined, not null"],
    [
      "a write to the request",
      1,
      {
        resolve: (r: { headers: Record<string, string> }) => {
          r.headers.x = "1";
          return ann;
        },
      },
      "threw an error (its text is not shown)",
    ],
  ];
  for (const [what, index, provider, text] of cases) {
    it(`fails case ${index + 1} for ${what}`, async () => {
      const message = await failureOf(provider, index);
      expect(message).toContain(text);
      expect(message).toMatch(/^identity provider: /);
      expect(message).not.toContain(TOKEN);
    });
  }

  it("fails when the id changes on the next request, naming both ids", async () => {
    let n = 0;
    const message = await failureOf({ resolve: () => ({ ...ann, id: n++ === 0 ? ID : OTHER_ID }) }, 4);
    expect(message).toContain("resolve(signed-in request)");
    expect(message).toContain(ID);
    expect(message).toContain(OTHER_ID);
  });

  it("never shows provider text: not an error, not a value, not a key name", async () => {
    const thrown = await failureOf({ resolve: () => { throw new Error(`${AUTH} leaked`); } }, 1);
    expect(thrown).toContain("threw an error (its text is not shown)");
    expect(thrown).not.toContain(TOKEN);
    const answer = await failureOf({ resolve: () => ({ ...ann, name: `${TOKEN}\u0007`, [`${TOKEN}-key`]: 1 }) }, 1);
    expect(answer).not.toContain(TOKEN);
    const long = await failureOf({ resolve: () => Promise.reject(new Error(`\u0007${"x".repeat(400)}`)) }, 1);
    expect(long).not.toContain("\u0007");
    expect(long.length).toBeLessThan(400);
  });
});

describe("identityProviderContract: deadlines", () => {
  it("fails a call that never answers, aborts its signal and leaves no timer", async () => {
    fakeClock();
    let signal: AbortSignal | undefined;
    const provider = { resolve: (_r: unknown, s: AbortSignal) => ((signal = s), new Promise(() => undefined)) };
    const run = identityProviderContract(() => subjectOf(provider), { timeoutMs: 20 })[1]!.run().catch((x: unknown) => x);
    await vi.advanceTimersByTimeAsync(20);
    expect(((await run) as Error).message).toContain("did not answer within 20 ms");
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("names the limit of a call when the case limit is longer", async () => {
    fakeClock();
    const provider = { resolve: () => new Promise(() => undefined) };
    const run = identityProviderContract(() => subjectOf(provider), { timeoutMs: 30_000 })[1]!.run().catch((x: unknown) => x);
    await vi.advanceTimersByTimeAsync(5000);
    expect(((await run) as Error).message).toContain("did not answer within 5 s, the limit of a call");
  });

  it("lets two slow but valid lookups add up past the old 4 s case limit, as in production", async () => {
    fakeClock();
    const provider: IdentityProvider = { resolve: () => new Promise((done) => setTimeout(() => done({ ...ann }), 2200)) };
    const run = identityProviderContract(() => subjectOf(provider))[4]!.run();
    await vi.advanceTimersByTimeAsync(2200);
    await vi.advanceTimersByTimeAsync(2200);
    await expect(run).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives making the subject the whole case time; only resolve() calls have the 5 s limit", async () => {
    fakeClock();
    const make = () =>
      new Promise<IdentityProviderContractSubject>((done) => {
        setTimeout(() => done(subjectOf(fakeProvider())), 6000);
      });
    const run = identityProviderContract(make, { timeoutMs: 30_000 })[1]!.run();
    await vi.advanceTimersByTimeAsync(6000);
    await expect(run).resolves.toBeUndefined();
  });

  it("handles a rejection that comes after the deadline", async () => {
    fakeClock();
    let fail: (e: Error) => void = () => undefined;
    const provider = { resolve: () => new Promise((_, reject) => (fail = reject)) };
    const run = identityProviderContract(() => subjectOf(provider), { timeoutMs: 20 })[1]!.run().catch((x: unknown) => x);
    await vi.advanceTimersByTimeAsync(20);
    expect(((await run) as Error).message).toContain("did not answer within 20 ms");
    fail(new Error("late"));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fails a synchronous answer that took longer than the limit", async () => {
    // only performance is faked: the clock moves 40 ms during the call, and no timer fires inside it
    vi.useFakeTimers({ toFake: ["performance"] });
    const provider = {
      resolve: () => {
        vi.advanceTimersByTime(40);
        return ann;
      },
    };
    expect(await failureOf(provider, 1, undefined, 20)).toContain("did not answer within 20 ms");
  });

  it("fails a make() that never settles", async () => {
    fakeClock();
    const run = identityProviderContract(() => new Promise<IdentityProviderContractSubject>(() => undefined), { timeoutMs: 20 })[1]!.run().catch((x: unknown) => x);
    await vi.advanceTimersByTimeAsync(20);
    expect(((await run) as Error).message).toBe("the subject could not be made: did not answer within 20 ms");
  });
});

describe("identityProviderContract: finish (#2055)", () => {
  const FINISH_CASE = 6;
  const postRequest: IdentityRequest = { method: "POST", url: "/api/identity/finish", headers: {}, remoteAddress: "127.0.0.1" };
  const withFinish = (finish: unknown, form: unknown = { a: "b" }): IdentityProviderContractSubject =>
    ({ ...subjectOf({ ...fakeProvider(), finish }), finish: { request: postRequest, form } }) as IdentityProviderContractSubject;
  const runCase = (subject: IdentityProviderContractSubject) => identityProviderContract(() => subject)[FINISH_CASE]!.run();
  const failureMessage = async (subject: IdentityProviderContractSubject): Promise<string> => {
    const e = await runCase(subject).then(
      () => undefined,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(ContractFailure);
    return (e as Error).message;
  };

  it("passes for a provider without finish, and for one with a good finish", async () => {
    await expect(runCase(subjectOf(fakeProvider()))).resolves.toBeUndefined();
    const seen: unknown[] = [];
    const good = (_r: unknown, form: unknown) => (seen.push(form), { location: "/api/identity/callback?x=1" });
    await expect(runCase(withFinish(good))).resolves.toBeUndefined();
    expect(Object.isFrozen(seen[0])).toBe(true);
    expect(seen[0]).toEqual({ a: "b" });
  });

  it("passes for a good finish when the subject gives no form", async () => {
    const subject = { ...subjectOf({ ...fakeProvider(), finish: () => 5 }) } as IdentityProviderContractSubject;
    await expect(runCase(subject)).resolves.toBeUndefined();
  });

  it("fails for a finish that is not a function, without showing the value", async () => {
    const m = await failureMessage(withFinish("SECRET-VALUE"));
    expect(m).toBe("identity provider: the provider's finish must be a function");
    expect(m).not.toContain("SECRET-VALUE");
  });

  it("fails for a finish that answers an absolute URL, or throws, without showing a value", async () => {
    const abs = await failureMessage(withFinish(() => ({ location: "https://idp.example.invalid/a" })));
    expect(abs).toBe("identity provider: finish(posted form) answered a redirect that is not valid");
    expect(abs).not.toContain("idp.example.invalid");
    const threw = await failureMessage(
      withFinish(() => {
        throw new Error("SECRET-TEXT");
      }),
    );
    expect(threw).toContain("threw an error (its text is not shown)");
    expect(threw).not.toContain("SECRET-TEXT");
  });

  it("refuses a subject finish form with a value that is not text", async () => {
    const m = await failureMessage(withFinish(() => ({ location: "/" }), { a: 1 }));
    expect(m).toMatch(/^the subject is not valid: finish\.form /);
  });
});

describe("identityAnswerProblem", () => {
  it("says what is wrong, without a value or a key name", () => {
    expect(identityAnswerProblem(ann)).toBeUndefined();
    expect(identityAnswerProblem(null)).toBe("the answer is null, not a person");
    expect(identityAnswerProblem({ ...ann, roles: [] })).toMatch(/^roles:/);
    const extra = identityAnswerProblem({ ...ann, [`${TOKEN}-key`]: 1 });
    expect(extra).toContain("has a key that is not allowed");
    expect(extra).not.toContain(TOKEN);
    const getter = { get id(): string { throw new Error("SECRET-TEXT"); } };
    const r = identityAnswerProblem(getter);
    expect(typeof r).toBe("string");
    expect(r).not.toContain("SECRET-TEXT");
  });
  it("leaves the runtime check as it was", () => {
    for (const v of [{ ...ann, roles: [] }, { ...ann, extra: 1 }, undefined, "x"]) expect(readIdentityAnswer(v)).toEqual({ kind: "error" });
    expect(readIdentityAnswer(null)).toEqual({ kind: "none" });
  });
});
