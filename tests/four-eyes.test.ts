import { describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { describeSettings } from "../src/settings/describe.js";
import { checkResume } from "../src/server/api-runs.js";
import { OWN_CHANGE, SERVICE_APPROVAL, approvalNote, approvalRefusal, itemStarter, refuseOwnApproval, storyStarter } from "../src/server/four-eyes.js";
import type { ApiContext } from "../src/server/server.js";
import { nextStep } from "../src/next-step.js";
import { readAct, turnAct } from "../src/server/turn-actions.js";
import { viewChange } from "../src/server/repo-change.js";

// The four-eyes rule (#1703) at unit level: the rule, the notes for the pages, the starter, and the run route's check.

const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const cfg = (on: boolean) => ConfigSchema.parse(on ? { approvals: { four_eyes: true } } : {});
const person = (id: string) => ({ id, kind: undefined });
const robot = (id: string) => ({ id, kind: "service" as const });

describe("the setting", () => {
  it("is off by default and described as a yes-no setting", () => {
    expect(ConfigSchema.parse({}).approvals.four_eyes).toBe(false);
    const d = describeSettings().find((x) => x.key === "approvals.four_eyes");
    expect(d).toMatchObject({ label: "A second person approves" });
  });
});

describe("approvalRefusal", () => {
  it("off: never refuses", () => {
    const c = cfg(false);
    expect(approvalRefusal(c, person(OWNER), OWNER)).toBeUndefined();
    expect(approvalRefusal(c, person(OTHER), OWNER)).toBeUndefined();
    expect(approvalRefusal(c, robot(OTHER), OWNER)).toBeUndefined();
    expect(approvalRefusal(c, person(OWNER), undefined)).toBeUndefined();
  });

  it("on: refuses the starter and every service account, and lets another person or an unknown starter through", () => {
    const c = cfg(true);
    expect(approvalRefusal(c, person(OWNER), OWNER)).toBe(OWN_CHANGE);
    expect(approvalRefusal(c, person(OTHER), OWNER)).toBeUndefined();
    expect(approvalRefusal(c, person(OWNER), undefined)).toBeUndefined();
    expect(approvalRefusal(c, robot(OTHER), OWNER)).toBe(SERVICE_APPROVAL);
    expect(approvalRefusal(c, robot(OTHER), undefined)).toBe(SERVICE_APPROVAL);
  });

  it("refuseOwnApproval throws a 403 with the reason", () => {
    expect(() => refuseOwnApproval(cfg(true), person(OWNER), OWNER)).toThrowError(expect.objectContaining({ status: 403, message: OWN_CHANGE }));
    expect(() => refuseOwnApproval(cfg(true), person(OTHER), OWNER)).not.toThrow();
  });
});

describe("approvalNote", () => {
  it("names the reason for a waiting run only, and only when the setting is on", () => {
    expect(approvalNote(cfg(true), person(OWNER), { status: "waiting", owner: OWNER })).toEqual({ approveRefused: OWN_CHANGE });
    expect(approvalNote(cfg(true), person(OWNER), { status: "running", owner: OWNER })).toEqual({});
    expect(approvalNote(cfg(true), person(OTHER), { status: "waiting", owner: OWNER })).toEqual({});
    expect(approvalNote(cfg(false), person(OWNER), { status: "waiting", owner: OWNER })).toEqual({});
  });
});

describe("the starter", () => {
  const ctx = (runOwners: Record<string, string>, repoId?: string, ownerId?: string, issues: { issue: number; runId?: string }[] = []) => ({
    scheduler: { ownerOf: (id: string) => runOwners[id] },
    watchers: { tracked: () => [{ watcher: { id: "w", repoId, ownerId }, issues }] },
  }) as unknown as ApiContext;

  it("is the owner of the run, else the watcher's account", () => {
    const c = ctx({ r1: OTHER }, "rid", OWNER);
    const w = { id: "w", repoId: "rid", ownerId: OWNER } as never;
    expect(storyStarter(c, w, "r1")).toBe(OTHER);
    expect(storyStarter(c, w, "gone")).toBe(OWNER);
    expect(storyStarter(c, w)).toBe(OWNER);
    expect(storyStarter(c, undefined, "gone")).toBeUndefined();
  });

  it("of an item uses its run, then the run of the tracked issue, then the watcher", () => {
    const c = ctx({ r1: OTHER, r2: OTHER }, "rid", OWNER, [{ issue: 7, runId: "r2" }]);
    expect(itemStarter(c, { watcher: "w", next: { runId: "r1", issue: 7 } })).toBe(OTHER);
    expect(itemStarter(c, { watcher: "w", next: { issue: 7 } })).toBe(OTHER);
    expect(itemStarter(c, { watcher: "w", next: { issue: 8 } })).toBe(OWNER);
    expect(itemStarter(c, { watcher: "none", next: { issue: 8 } })).toBeUndefined();
  });
});

// The handler refusals happen before any storage or GitHub call, so a stub context is enough: no git repository, no server.
describe("the refusals in the handlers", () => {
  const REPO = "acme/app";
  const next = nextStep("approve_plan", { repo: REPO, issue: 6, title: "T6", runId: "r1" }, { watched: true, issueUrl: "https://example.invalid/6" });
  const hold = { issue: 6, reason: next.text, since: "2026-10-01T10:00:00Z", next };
  const watcherCfg = { id: "gh", github_repo: REPO, repoId: "rid", ownerId: OWNER };
  const ctx = (on: boolean, runOwner: string | undefined) => ({
    opts: { log: vi.fn() },
    config: () => cfg(on),
    scheduler: { list: () => [], get: () => undefined, slimRuns: () => [], slimOf: () => undefined, statusOf: () => undefined, runIndexReady: () => true, ownerOf: () => runOwner, briefs: () => [], queue: () => ({ pending: [], active: [] }) },
    watchers: {
      statuses: () => [],
      identityOf: () => undefined,
      kickRepo: vi.fn(),
      tracked: () => [{ watcher: watcherCfg, status: { id: "gh", lastActions: [], holds: [hold] }, issues: [{ issue: 6, title: "T6", runId: "r1" }] }],
    },
  }) as unknown as ApiContext;
  const key = `${REPO}#6|approve_plan|r1`;

  it("turnAct: the owner's approve is 403 with the reason before anything is posted", async () => {
    const act = readAct({ key, action: "approve", stamp: "S", digest: "D" });
    await expect(turnAct(ctx(true, OWNER), { id: OWNER, name: "Marcel", kind: undefined }, true, act)).rejects.toMatchObject({ status: 403, message: OWN_CHANGE });
  });

  it("turnAct: a service account's approve is 403 whoever started the change", async () => {
    const act = readAct({ key, action: "approve", stamp: "S", digest: "D" });
    await expect(turnAct(ctx(true, OTHER), { id: OTHER, name: "Robot", kind: "service" }, true, act)).rejects.toMatchObject({ status: 403, message: SERVICE_APPROVAL });
  });

  it("viewChange (Run it): the owner's repository change is 403 before any clone", async () => {
    const req = { ctx: ctx(true, undefined), about: { repo: REPO, issue: 6 } as never, check: () => ({ user: { id: OWNER, role: "user" } as never, cfg: watcherCfg as never }), session: undefined };
    await expect(viewChange(req)).rejects.toMatchObject({ status: 403 });
    await expect(viewChange(req)).rejects.toThrow(OWN_CHANGE);
  });

  it("viewChange: a service account that owns the watcher is refused with the service reason", async () => {
    const svcCfg = { ...watcherCfg, ownerId: OTHER };
    const req = { ctx: ctx(true, undefined), about: { repo: REPO, issue: 6 } as never, check: () => ({ user: { id: OTHER, role: "user", kind: "service" } as never, cfg: svcCfg as never }), session: undefined };
    await expect(viewChange(req)).rejects.toThrow(SERVICE_APPROVAL);
  });
});

describe("checkResume", () => {
  const run = { runId: "r1", status: "waiting", owner: OWNER, source: "ui" };
  const mk = (on: boolean) => ({
    config: () => cfg(on),
    scheduler: { get: () => run, inRunsArchive: () => false, isQueued: () => false, heldBy: () => undefined, ownerOf: () => OWNER },
  }) as unknown as ApiContext;
  const user = (id: string, role: "admin" | "user" = "admin", kind?: "service") => ({ id, role, kind }) as never;
  const ok = () => vi.fn(async () => ({ ok: true as const }));

  it("on: refuses the owner's approval before the gate, and lets a second admin and the owner's reject through", async () => {
    const gate = ok();
    await expect(checkResume(mk(true), user(OWNER), "r1", "approve", {}, gate as never)).rejects.toMatchObject({ status: 403, message: OWN_CHANGE });
    expect(gate).not.toHaveBeenCalled();
    await expect(checkResume(mk(true), user(OTHER), "r1", "approve", {}, gate as never)).resolves.toMatchObject({ run: { runId: "r1" } });
    await expect(checkResume(mk(true), user(OWNER), "r1", "reject", {}, gate as never)).resolves.toBeDefined();
  });

  it("on: refuses a service account", async () => {
    await expect(checkResume(mk(true), user(OTHER, "admin", "service"), "r1", "approve", {}, ok() as never)).rejects.toMatchObject({ status: 403, message: SERVICE_APPROVAL });
  });

  it("off: the owner approves as before", async () => {
    await expect(checkResume(mk(false), user(OWNER), "r1", "approve", {}, ok() as never)).resolves.toBeDefined();
  });
});
