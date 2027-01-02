import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ownAccessScope } from "../src/server/access-scope.js";
import { supplyAccessDecider, disposeAccessDecider, type AccessQuestion } from "../src/auth/access-decider.js";
import { settleResume } from "../src/server/turn-actions.js";
import { refusedCommandReason } from "../src/agents/command-allow.js";
import { createRole } from "../src/auth/roles.js";
import { ConfigSchema } from "../src/config.js";
import { nextStep, type NextStep } from "../src/next-step.js";
import { CLOSED_MESSAGE } from "../src/run-gate.js";
import { readAct, turnAct as turnActAs, turnDetail as turnDetailAs } from "../src/server/turn-actions.js";
import { turnFor } from "../src/server/your-turn.js";
import type { ApiContext } from "../src/server/server.js";
import { fakeGithub } from "./helpers/fake-github.js";

// "Retry from the failing step" on Your turn: the resume act of a run a refused command stopped. Stub context and the fake gh.

const NOW = new Date("2026-10-01T12:00:00Z");
const SINCE = "2026-10-01T10:00:00Z";
const KEY = "acme/app#8|stopped|r9";
const REASON = refusedCommandReason("fix_findings", "npx foo");
const admin = { id: "u1", name: "Marcel K" };

let gh: ReturnType<typeof fakeGithub>;
let kick: ReturnType<typeof vi.fn>;
let submit: ReturnType<typeof vi.fn>;

const rec = (reason: string) =>
  nextStep("stopped", { repo: "acme/app", issue: 8, title: "T8", runId: "r9" }, { watched: true, issueUrl: "https://example.invalid/8", failedLabel: "factory:failed", reason });
const hold = (next: NextStep) => ({ issue: next.issue, reason: next.text, next, since: SINCE });
const run = { runId: "r9", flow: "github-issue", source: "ui", repo: "/tmp/none", vars: { github_repo: "acme/app", issue: "8" }, status: "stopped", reason: REASON, startedAt: SINCE, finishedAt: SINCE, history: [], task: "t", totalCostUsd: 0, runDir: "/tmp/none" };

function stub(reason = REASON, over: { ownerId?: string; runOwner?: string } = {}) {
  const config = ConfigSchema.parse({ watchers: [{ id: "a", github_repo: "acme/app", flow: "github-issue" }] });
  const holds = [hold(rec(reason))];
  kick = vi.fn();
  submit = vi.fn();
  return {
    opts: { log: vi.fn() },
    config: () => config,
    scheduler: {
      list: () => [], get: (id: string) => (id === "r9" ? run : undefined), slimRuns: () => [], slimOf: () => undefined, statusOf: () => undefined, runIndexReady: () => true,
      ownerOf: () => over.runOwner, briefs: () => [], queue: () => ({ pending: [], active: [] }),
      isActive: () => false, isQueued: () => false, inRunsArchive: () => false, heldBy: () => undefined, submit, workspaceOf: () => "default", repoOf: () => "acme/app",
    },
    watchers: {
      statuses: () => [], identityOf: () => ({ usesHostLogin: () => false }), kickRepo: kick,
      tracked: () => [{ watcher: { ...config.watchers[0], repoId: "repo-1", ...(over.ownerId ? { ownerId: over.ownerId } : {}) }, status: { id: "a", lastActions: [], holds }, issues: holds.map((h) => ({ issue: h.issue, title: "T8", runId: h.next.runId })) }],
    },
  } as unknown as ApiContext;
}
const status = async (p: Promise<unknown>) => p.then(() => 0, (e: { status?: number }) => e.status ?? -1);
// The decision tests inject an open issue for the closed-issue gate: no GitHub is called (the gate is tested in its own describe).
const okGate = async () => ({ ok: true as const });
const resume = (ctx: ApiContext, u: { id: string; name: string; grants?: never } = admin, isAdmin = true) =>
  turnActAs(ctx, u, isAdmin, readAct({ key: KEY, action: "resume" }), NOW, { gate: okGate });
afterEach(() => vi.restoreAllMocks());

describe("the resume act", () => {
  it("needs no stamp and no digest", () => {
    expect(readAct({ key: KEY, action: "resume" })).toMatchObject({ key: KEY, action: "resume" });
  });

  it("the item offers it, and the detail says what happened without the command", async () => {
    const ctx = stub();
    const item = turnFor(ctx, NOW).all.find((i) => i.key === KEY)!;
    expect(item.acts).toEqual(["resume"]);
    const d = await turnDetailAs(ctx, admin, true, KEY, NOW);
    expect(d.acts).toEqual(["resume"]);
    expect(d.text).toContain("fix_findings");
    expect(d.text).not.toContain("npx foo");
  });

  it("an admin resumes the run at its failing step, as the run page does, and a repeat is refused", async () => {
    const ctx = stub();
    await resume(ctx);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith({ kind: "resume", runId: "r9", from: undefined }, expect.objectContaining({ source: "ui resume" }));
    expect(kick).toHaveBeenCalled();
    expect(await status(resume(ctx))).toBe(409);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("an item without a refused command offers no resume: 409", async () => {
    const ctx = stub('stopped at step "review" — needs attention');
    expect(await status(resume(ctx))).toBe(409);
    expect(submit).not.toHaveBeenCalled();
  });

  it("a story that asks for the command offers no resume either", async () => {
    const ctx = stub(refusedCommandReason("fix_findings", "npx foo", "Run npx foo"));
    expect(await status(resume(ctx))).toBe(409);
    expect(submit).not.toHaveBeenCalled();
  });

  describe("a person who is not an admin", () => {
    const person = { id: "u2", name: "Pat" };
    it("does not own the run: 404, nothing submitted", async () => {
      const ctx = stub(REASON, { ownerId: "u2", runOwner: "someone-else" });
      expect(await status(resume(ctx, person, false))).toBe(404);
      expect(submit).not.toHaveBeenCalled();
    });

    it("owns the run: it resumes", async () => {
      const ctx = stub(REASON, { ownerId: "u2", runOwner: "u2" });
      await resume(ctx, person, false);
      expect(submit).toHaveBeenCalledTimes(1);
    });

    it("may approve but not start work: refused, as the run route refuses, nothing submitted", async () => {
      createRole("approver", ["see-work", "approve"]);
      const ctx = stub(REASON, { ownerId: "u2", runOwner: "u2" });
      const limited = { ...person, grants: [{ role: "approver", workspace: "default" }] } as never;
      expect(await status(resume(ctx, limited, false))).toBe(403);
      expect(submit).not.toHaveBeenCalled();
    });
  });
});

describe("the closed-issue gate on the real chain", () => {
  // One fake GitHub for this describe (a real git repository, expensive to make): the real gate reads the issue through gh.
  const comments = () => (gh.ghLog().match(/gh issue comment/g) ?? []).length;
  beforeAll(() => {
    gh = fakeGithub();
  });
  afterAll(() => gh.restore());
  afterEach(() => {
    delete process.env.FAKE_GH_ISSUES;
  });

  it("a closed issue on GitHub: 409 with the closed sentence, nothing submitted, no comment", async () => {
    process.env.FAKE_GH_ISSUES = JSON.stringify([{ number: 8, state: "CLOSED" }]);
    const ctx = stub();
    const before = comments();
    const err = await turnActAs(ctx, admin, true, readAct({ key: KEY, action: "resume" }), NOW).catch((e: Error & { status: number }) => e);
    expect(err).toMatchObject({ status: 409, message: CLOSED_MESSAGE });
    expect(submit).not.toHaveBeenCalled();
    expect(kick).not.toHaveBeenCalled();
    expect(comments()).toBe(before);
  });

  it("an open issue: the real gate lets the resume through", async () => {
    process.env.FAKE_GH_ISSUES = JSON.stringify([{ number: 8, state: "OPEN" }]);
    const ctx = stub();
    await turnActAs(ctx, admin, true, readAct({ key: KEY, action: "resume" }), NOW);
    expect(submit).toHaveBeenCalledTimes(1);
  });
});

describe("the access decider of start-work (#1710)", () => {
  const adminUser = { id: "u1", role: "admin" as const };
  let owner: string | undefined;
  const decide = (verdictFor: (q: AccessQuestion) => "allow" | "deny") => {
    owner = "turn-resume-test";
    supplyAccessDecider({ owner, plugin: "test", decider: { decide: (q: AccessQuestion) => ({ decision: verdictFor(q) }) }, report: () => undefined });
  };
  afterEach(() => {
    if (owner) disposeAccessDecider(owner);
    owner = undefined;
  });

  // As the route does it: the decider is asked first (settleResume), then the act runs in the same access scope.
  const resumeAsRoute = (ctx: ApiContext) =>
    ownAccessScope(async () => {
      await settleResume(ctx, KEY, adminUser);
      return turnActAs(ctx, admin, true, readAct({ key: KEY, action: "resume" }), NOW, { gate: okGate });
    });

  it("a decider that denies start-work refuses the resume before anything is submitted", async () => {
    decide((q) => (q.permission === "start-work" ? "deny" : "allow"));
    const ctx = stub();
    const err = await resumeAsRoute(ctx).catch((e: { status?: number }) => e);
    expect(err).toMatchObject({ status: 403 });
    expect(submit).not.toHaveBeenCalled();
    expect(kick).not.toHaveBeenCalled();
  });

  it("a decider that allows start-work lets the resume through", async () => {
    decide(() => "allow");
    const ctx = stub();
    await resumeAsRoute(ctx);
    expect(submit).toHaveBeenCalledTimes(1);
  });
});
