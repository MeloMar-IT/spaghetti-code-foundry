import { afterEach, describe, expect, it, vi } from "vitest";
import { disposeAccessDecider, supplyAccessDecider, type AccessDecider, type AccessQuestion } from "../src/auth/access-decider.js";
import type { User } from "../src/auth/users.js";
import { HttpError } from "../src/server/http.js";
import { authorize, authorizeAsking, findRule } from "../src/server/permissions.js";
import { ACCESS_DENIED, ACCESS_UNANSWERED, askPermissionsAt } from "../src/server/access-check.js";
import { allowedAt, ownAccessScope, seesName, settleAccess } from "../src/server/access-scope.js";
import type { ApiContext } from "../src/server/server.js";

const ANN = "11111111-1111-4111-8111-111111111111";
const ROOT = "99999999-9999-4999-8999-999999999999";
const SERVICE = "44444444-4444-4444-8444-444444444444";
const REPO = "55555555-5555-4555-8555-555555555555";

// Two repositories: REPO is Ann's, in the default workspace; OTHER is Bob's, in workspace "team-a".
const OTHER = "66666666-6666-4666-8666-666666666666";
const BOB = "22222222-2222-4222-8222-222222222222";
const records = [
  { id: REPO, owner: ANN, url: "https://example.invalid/acme/app", workspace: "default" },
  { id: OTHER, owner: BOB, url: "https://example.invalid/acme/other", workspace: "team-a" },
];
vi.mock("../src/auth/repos.js", async (orig) => ({
  ...(await orig<object>()),
  getRepo: (id: string) => records.find((r) => r.id === id),
  findReposNamed: (name: string) => records.filter((r) => r.url.endsWith(`/${name}`)),
  findOwnedRepo: (userId: string, name: string) => records.find((r) => r.owner === userId && r.url.endsWith(`/${name}`)),
  findOwnedProject: () => undefined,
}));

const account = (id: string, over: Record<string, unknown> = {}): User =>
  ({ id, name: "A", email: "a@example.com", role: "user", status: "active", created: "2026-01-01T00:00:00.000Z", lastSignIn: null, ...over }) as unknown as User;
const ann = account(ANN);
const root = account(ROOT, { role: "admin" });
const breakGlass = account(ROOT, { role: "admin", breakGlass: true, passwordHash: "x" });
const service = account(SERVICE, { kind: "service", scope: ["GET flows"] });

const ctx = { scheduler: { ownerOf: () => ANN, workspaceOf: () => "default", repoOf: () => undefined, slimOf: () => undefined }, diagLog: () => undefined } as unknown as ApiContext;
const ruleOf = (method: string, path: string) => {
  const seg = path.split("/");
  const rule = findRule(method, seg);
  if (!rule) throw new Error(`no rule for ${method} ${path}`);
  return { rule, seg };
};

let reports: string[] = [];
let questions: { q: AccessQuestion; signal: AbortSignal }[] = [];
function decide(fn: AccessDecider["decide"]): void {
  supplyAccessDecider({
    owner: "t",
    plugin: "p",
    decider: { decide: (q, signal) => { questions.push({ q, signal }); return fn(q, signal); } },
    report: (r) => void reports.push(r),
  });
}
afterEach(() => {
  disposeAccessDecider("t");
  reports = [];
  questions = [];
});

async function outcome(user: User, method: string, path: string, signal?: AbortSignal): Promise<string> {
  const { rule, seg } = ruleOf(method, path);
  try {
    await authorizeAsking(ctx, user, rule, seg, signal);
    return "allowed";
  } catch (e) {
    return e instanceof HttpError ? `${e.status} ${e.message}` : String(e);
  }
}

describe("authorizeAsking without a decider", () => {
  it("gives the results of authorize()", async () => {
    expect(await outcome(ann, "GET", "plugins/ui")).toBe("allowed");
    expect(await outcome(ann, "GET", "info")).toBe("403 not allowed for your role");
    expect(await outcome(root, "GET", "info")).toBe("allowed");
    const { rule, seg } = ruleOf("GET", "info");
    expect(() => authorize(ctx, ann, rule, seg)).toThrow("not allowed for your role");
  });
});

describe("authorizeAsking with a decider", () => {
  it("asks after the own checks and lets an allow through, with the place of the call", async () => {
    decide(() => ({ decision: "allow" }));
    expect(await outcome(root, "GET", `repos/${REPO}/ready`)).toBe("allowed");
    expect(questions.map((x) => x.q)).toEqual([
      { account: { id: ROOT, kind: "person", role: "admin" }, permission: "see-work", place: { workspace: "default", repository: REPO } },
    ]);
  });
  it("names the repository when the caller owns it", async () => {
    decide(() => ({ decision: "allow" }));
    expect(await outcome(account(ANN, { role: "admin" }), "GET", `repos/${REPO}/ready`)).toBe("allowed");
    expect(questions[0]!.q.place).toEqual({ workspace: "default", repository: REPO });
  });
  it("lets a deny win over a role, also for an admin and the break-glass account", async () => {
    decide(() => ({ decision: "deny" }));
    expect(await outcome(ann, "GET", "plugins/ui")).toBe(`403 ${ACCESS_DENIED}`);
    expect(await outcome(root, "GET", "info")).toBe(`403 ${ACCESS_DENIED}`);
    expect(await outcome(breakGlass, "GET", "info")).toBe(`403 ${ACCESS_DENIED}`);
    expect(reports).toEqual([]);
  });
  it("does not ask when the own checks refuse", async () => {
    decide(() => ({ decision: "allow" }));
    expect(await outcome(ann, "GET", "info")).toBe("403 not allowed for your role");
    expect(questions).toEqual([]);
  });
  it("refuses with the other sentence on an error or a bad answer, reporting once", async () => {
    decide(() => ({ decision: "yes" }) as never);
    expect(await outcome(ann, "GET", "plugins/ui")).toBe(`403 ${ACCESS_UNANSWERED}`);
    expect(await outcome(ann, "GET", "plugins/ui")).toBe(`403 ${ACCESS_UNANSWERED}`);
    expect(reports).toHaveLength(1);
    disposeAccessDecider("t");
    decide(() => { throw new Error("SECRET-XYZ"); });
    expect(await outcome(ann, "GET", "plugins/ui")).toBe(`403 ${ACCESS_UNANSWERED}`);
    expect(JSON.stringify(reports)).not.toContain("SECRET");
  });
  it("keeps a pending deny when the decider is disposed during the call", async () => {
    let settle: (v: { decision: "deny" }) => void = () => undefined;
    decide(() => new Promise((r) => (settle = r)));
    const pending = outcome(ann, "GET", "plugins/ui");
    expect(questions).toHaveLength(1);
    disposeAccessDecider("t");
    settle({ decision: "deny" });
    expect(await pending).toBe(`403 ${ACCESS_DENIED}`);
  });
  it("keeps the answer required when the decider is disposed and the call then fails", async () => {
    let fail: (e: Error) => void = () => undefined;
    decide(() => new Promise((_r, rej) => (fail = rej)));
    const pending = outcome(ann, "GET", "plugins/ui");
    disposeAccessDecider("t");
    fail(new Error("gone"));
    expect(await pending).toBe(`403 ${ACCESS_UNANSWERED}`);
  });
  it("aborts the decider's signal when the request disconnects", async () => {
    const request = new AbortController();
    let settle: (v: { decision: "allow" }) => void = () => undefined;
    decide(() => new Promise((r) => (settle = r)));
    const pending = outcome(ann, "GET", "plugins/ui", request.signal);
    expect(questions[0]!.signal.aborted).toBe(false);
    request.abort();
    expect(questions[0]!.signal.aborted).toBe(true);
    settle({ decision: "allow" });
    expect(await pending).toBe("allowed");
  });
  it("asks about a service account with the kind service", async () => {
    decide(() => ({ decision: "allow" }));
    expect(await outcome(service, "GET", "flows")).toBe("allowed");
    expect(questions[0]!.q.account).toEqual({ id: SERVICE, kind: "service", role: "user" });
  });
});

describe("the place a call is asked about", () => {
  it("names another owner's repository in its own workspace on an admin route, so its denial applies", async () => {
    decide((q) => ({ decision: q.place.repository === OTHER ? "deny" : "allow" }));
    expect(await outcome(root, "GET", `admin/repos/${OTHER}/budget`)).toBe(`403 ${ACCESS_DENIED}`);
    expect(questions[0]!.q.place).toEqual({ workspace: "team-a", repository: OTHER });
  });
  it("does not ask the route-level question for POST runs; the handler asks at the run's repository", async () => {
    decide(() => ({ decision: "deny" }));
    expect(await outcome(ann, "POST", "runs")).toBe("allowed");
    expect(questions).toEqual([]);
  });
});

describe("askPermissionsAt (handler-level permissions)", () => {
  it("refuses a repository denial in a non-default workspace", async () => {
    decide((q) => ({ decision: q.place.repository === OTHER ? "deny" : "allow" }));
    await expect(askPermissionsAt(root, ["start-work"], { workspace: "team-a", repo: OTHER })).rejects.toThrow(ACCESS_DENIED);
    await expect(askPermissionsAt(root, ["start-work"], { workspace: "team-a", repo: REPO })).resolves.toBeUndefined();
  });
  it("gives the decider the request's disconnect signal, already aborted", async () => {
    const request = new AbortController();
    decide((_q, signal) => {
      expect(signal.aborted).toBe(true);
      return { decision: "allow" };
    });
    request.abort();
    await expect(askPermissionsAt(ann, ["start-work"], { workspace: "default" }, request.signal)).resolves.toBeUndefined();
  });
  const target = { workspace: "team-a", repo: REPO };
  it("asks for each permission at the actual place and stops at the first refusal", async () => {
    decide((q) => ({ decision: q.permission === "release" ? "deny" : "allow" }));
    await expect(askPermissionsAt(ann, ["start-work", "release"], target)).rejects.toThrow(ACCESS_DENIED);
    expect(questions.map((x) => [x.q.permission, x.q.place])).toEqual([
      ["start-work", { workspace: "team-a", repository: REPO }],
      ["release", { workspace: "team-a", repository: REPO }],
    ]);
  });
  it("passes when every answer is allow, and refuses an error", async () => {
    decide(() => ({ decision: "allow" }));
    await expect(askPermissionsAt(ann, ["start-work", "release"], target)).resolves.toBeUndefined();
    disposeAccessDecider("t");
    decide(() => { throw new Error("x"); });
    await expect(askPermissionsAt(ann, ["start-work"], target)).rejects.toThrow(ACCESS_UNANSWERED);
  });
  it("asks nothing without a decider", async () => {
    await expect(askPermissionsAt(ann, ["release"], target)).resolves.toBeUndefined();
    expect(questions).toEqual([]);
  });
});

describe("authorize() (synchronous) with a decider", () => {
  const { rule, seg } = ruleOf("GET", "plugins/ui");
  it("fails closed without a kept answer, also inside a scope, and asks nothing itself", async () => {
    decide(() => ({ decision: "allow" }));
    expect(() => authorize(ctx, ann, rule, seg)).toThrow(ACCESS_UNANSWERED);
    await ownAccessScope(async () => {
      expect(() => authorize(ctx, ann, rule, seg)).toThrow(ACCESS_UNANSWERED);
    });
    expect(questions).toEqual([]);
  });
  it("follows the answer that settleAccess asked and kept, for that account only", async () => {
    decide((q) => ({ decision: q.account.id === ANN ? "allow" : "deny" }));
    await ownAccessScope(async () => {
      expect(await settleAccess(() => authorize(ctx, ann, rule, seg))).toBe(true);
      expect(() => authorize(ctx, ann, rule, seg)).not.toThrow();
      expect(() => authorize(ctx, root, rule, seg)).toThrow(ACCESS_UNANSWERED);
      expect(await settleAccess(() => authorize(ctx, root, rule, seg))).toBe(true);
      expect(() => authorize(ctx, root, rule, seg)).toThrow(ACCESS_DENIED);
    });
    // the answers end with the scope
    await ownAccessScope(async () => {
      expect(() => authorize(ctx, ann, rule, seg)).toThrow(ACCESS_UNANSWERED);
    });
  });
  it("says that the decider did not answer, and refuses", async () => {
    decide(() => { throw new Error("x"); });
    await ownAccessScope(async () => {
      expect(await settleAccess(() => authorize(ctx, ann, rule, seg))).toBe(false);
      expect(() => authorize(ctx, ann, rule, seg)).toThrow(ACCESS_UNANSWERED);
    });
  });
  it("asks again for a fresh answer, and a denial since then applies", async () => {
    let decision: "allow" | "deny" = "allow";
    decide(() => ({ decision }));
    await ownAccessScope(async () => {
      await settleAccess(() => authorize(ctx, ann, rule, seg));
      decision = "deny";
      await settleAccess(() => authorize(ctx, ann, rule, seg));
      expect(() => authorize(ctx, ann, rule, seg)).not.toThrow(); // the answer of a moment ago is used
      await settleAccess(() => authorize(ctx, ann, rule, seg), { fresh: true });
      expect(() => authorize(ctx, ann, rule, seg)).toThrow(ACCESS_DENIED);
    });
  });
  it("asks for what a check can only name after an earlier answer", async () => {
    decide(() => ({ decision: "allow" }));
    await ownAccessScope(async () => {
      const both = () => allowedAt(ann, "see-work", () => [{ workspace: "default" }]) && allowedAt(ann, "approve", () => [{ workspace: "team-a", repo: REPO }]);
      expect(both()).toBe(false);
      await settleAccess(both);
      expect(both()).toBe(true);
    });
    expect(questions.map((x) => x.q.permission)).toEqual(["see-work", "approve"]);
  });
  it("a name that two accounts connected needs an allow for each record", async () => {
    records.push({ id: "77777777-7777-4777-8777-777777777777", owner: BOB, url: "https://example.invalid/acme/app", workspace: "team-a" });
    try {
      decide((q) => ({ decision: q.place.repository === REPO ? "allow" : "deny" }));
      await ownAccessScope(async () => {
        await settleAccess(() => [seesName(root, "acme/app"), seesName(root, "acme/app", ANN)]);
        expect(seesName(root, "acme/app")).toBe(false);
        expect(seesName(root, "acme/app", ANN)).toBe(true);
      });
    } finally {
      records.pop();
    }
  });
  it("behaves as before once the decider is disposed", async () => {
    decide(() => ({ decision: "deny" }));
    disposeAccessDecider("t");
    expect(() => authorize(ctx, ann, rule, seg)).not.toThrow();
    expect(await outcome(ann, "GET", "plugins/ui")).toBe("allowed");
    expect(questions).toEqual([]);
  });
});
