import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { platformLoginsPath } from "../src/auth/platform-logins.js";
import { withAuthLock } from "../src/auth/store.js";
import { writeUsersFileLocked } from "../src/auth/users.js";
import type { RunBrief } from "../src/engine/state.js";
import { HttpError } from "../src/server/http.js";
import { canSeeCampaign } from "../src/server/api-campaigns.js";
import { NO_ACCESS, READ_ONLY, disposePlatformAccess, refreshStream, usePlatformAccess } from "../src/server/platform-access.js";
import {
  EXEMPT, accountWorkspaces, briefInScope, callerWorkspaces, checkPlatformScope, checkScope, findScopedProject, findScopedRepo, inWorkspaces, jobInScope, platformTargetOf, platformWatchTarget, runInScope, scopedRepos, sessionInScope, sessionPlatformRefusal, userWorkspaces,
} from "../src/server/workspace-scope.js";
import { usersPath } from "../src/auth/users.js";
import { disposeWorkspaces, supplyWorkspaces } from "../src/workspaces/list.js";

// The session and its repository record are read from these, so a test can place them (#817).
const fake = vi.hoisted(() => ({ session: undefined as unknown, repo: undefined as unknown }));
vi.mock("../src/refinement/store.js", async (orig) => ({ ...(await orig<object>()), getSession: () => fake.session }));
vi.mock("../src/auth/repos.js", async (orig) => ({ ...(await orig<object>()), findOwnedProject: () => fake.repo, findOwnedRepo: () => fake.repo, getRepo: () => fake.repo }));

const ANN = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const CAT = "33333333-3333-4333-8333-333333333333";
const ann = { id: ANN, role: "user" as const };
const admin = { id: "99999999-9999-4999-8999-999999999999", role: "admin" as const };

let home: string;
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "wscope-"));
  process.env.FACTORY_HOME = home;
});
afterEach(() => {
  disposeWorkspaces("test");
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const supply = (list: unknown) => supplyWorkspaces({ owner: "test", plugin: "test", store: { list: () => list }, report: () => {} });
const TEAMS = [
  { id: "team-a", name: "A", members: [ANN] },
  { id: "team-b", name: "B", members: [BOB] },
];

describe("callerWorkspaces", () => {
  it("is undefined for an admin", () => {
    supply(TEAMS);
    expect(callerWorkspaces(admin)).toBeUndefined();
  });
  it("is exactly the workspaces that list the account", () => {
    supply(TEAMS);
    expect([...callerWorkspaces(ann)!]).toEqual(["team-a"]);
    expect([...callerWorkspaces({ id: BOB, role: "user" })!]).toEqual(["team-b"]);
  });
  it("is {default} for an account in no workspace, and no default for a team member", () => {
    supply(TEAMS);
    expect([...userWorkspaces(CAT)]).toEqual(["default"]);
    expect(userWorkspaces(ANN).has("default")).toBe(false);
  });
  it("is {default} when there is no list or the list is bad", () => {
    expect([...userWorkspaces(ANN)]).toEqual(["default"]);
    supply("not a list");
    expect([...userWorkspaces(ANN)]).toEqual(["default"]);
  });
  it("accountWorkspaces falls back to the member lists for a missing record", () => {
    supply(TEAMS);
    expect([...accountWorkspaces(ANN, undefined)]).toEqual(["team-a"]);
    expect([...accountWorkspaces(CAT, undefined)]).toEqual(["default"]);
  });
  it("accountWorkspaces gives a provider account its one workspace, or the known ones of its groups", () => {
    supply(TEAMS);
    const provider = { id: ANN, source: "provider" } as never;
    expect([...accountWorkspaces(ANN, provider)]).toEqual(["default"]);
    expect([...accountWorkspaces(ANN, { id: ANN, source: "provider", groupAccess: { workspaces: ["team-a", "unknown"] } } as never)]).toEqual(["team-a"]);
  });
  it("userWorkspaces is empty when the account cannot be read", () => {
    writeFileSync(usersPath(), "not json");
    expect([...userWorkspaces(ANN)]).toEqual([]);
  });
});

describe("inWorkspaces", () => {
  it("lets everything through without a set", () => {
    expect(inWorkspaces(undefined, "team-x")).toBe(true);
    expect(inWorkspaces(undefined, undefined)).toBe(true);
  });
  it("reads an invalid or missing value as default", () => {
    expect(inWorkspaces(new Set(["default"]), undefined)).toBe(true);
    expect(inWorkspaces(new Set(["default"]), "Bad Id")).toBe(true);
    expect(inWorkspaces(new Set(["team-a"]), undefined)).toBe(false);
    expect(inWorkspaces(new Set(["team-a"]), "team-a")).toBe(true);
    expect(inWorkspaces(new Set(["team-a"]), "team-b")).toBe(false);
  });
});

describe("briefs, repositories and sessions", () => {
  const brief = (owner: string, workspace?: string) => ({ runId: "r", flow: "f", status: "succeeded", startedAt: "", runDir: "", dirName: "r", updatedAt: "", owner, ...(workspace ? { workspace } : {}) }) as RunBrief;
  it("keeps a user's own briefs in their workspaces, and everything for an admin", () => {
    supply(TEAMS);
    const ws = callerWorkspaces(ann);
    expect(briefInScope(ann, ws, brief(ANN, "team-a"))).toBe(true);
    expect(briefInScope(ann, ws, brief(ANN, "team-b"))).toBe(false);
    expect(briefInScope(ann, ws, brief(ANN))).toBe(false);
    expect(briefInScope(ann, ws, brief(BOB, "team-a"))).toBe(false);
    expect(briefInScope(admin, undefined, brief(BOB, "team-b"))).toBe(true);
  });
  it("filters repository records by workspace", () => {
    supply(TEAMS);
    const list = [{ id: "1", workspace: "team-a" }, { id: "2", workspace: "team-b" }, { id: "3" }];
    expect(scopedRepos(ann, list).map((r) => r.id)).toEqual(["1"]);
    expect(scopedRepos(admin, list)).toHaveLength(3);
  });
  it("runInScope needs the owner and the workspace, and passes an admin", () => {
    supply(TEAMS);
    const owners: Record<string, string> = { mine: ANN, mineB: ANN, theirs: BOB };
    const spaces: Record<string, string> = { mine: "team-a", mineB: "team-b", theirs: "team-a" };
    const ctx = { scheduler: { ownerOf: (id: string) => owners[id], workspaceOf: (id: string) => spaces[id] ?? "default" } } as unknown as Parameters<typeof runInScope>[0];
    expect(runInScope(ctx, ann, "mine")).toBe(true);
    expect(runInScope(ctx, ann, "mineB")).toBe(false);
    expect(runInScope(ctx, ann, "theirs")).toBe(false);
    expect(runInScope(ctx, ann, "unknown")).toBe(false);
    expect(runInScope(ctx, admin, "mineB")).toBe(true);
  });
  it("does not open a session whose architect run is in another workspace than the repository's (repository moved)", () => {
    supply(TEAMS);
    fake.session = { id: "s1", owner: ANN, repo: "acme/moved", architect: { runId: "run-b" } };
    fake.repo = { workspace: "team-a" };
    const ctx = { scheduler: { workspaceOf: (id: string) => (id === "run-b" ? "team-b" : "team-a") } } as unknown as Parameters<typeof checkScope>[0];
    let thrown: unknown;
    try {
      checkScope(ctx, ann as never, "session", ["refinement", "s1", "drop"]);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(HttpError);
    expect((thrown as HttpError).status).toBe(404);
    fake.session = { id: "s1", owner: ANN, repo: "acme/moved", architect: { runId: "run-a" } };
    expect(() => checkScope(ctx, ann as never, "session", ["refinement", "s1", "drop"])).not.toThrow();
    fake.session = undefined;
    fake.repo = undefined;
  });
  it("sees a session whose repository record is gone", () => {
    supply(TEAMS);
    expect(sessionInScope(ann, { owner: ANN, repo: "acme/gone" })).toBe(true);
    expect(sessionInScope(admin, { owner: ANN, repo: "acme/gone" })).toBe(true);
  });
});

describe("platform access (#1711)", () => {
  const rec = { id: "aaaaaaaa-0000-4000-8000-000000000001", owner: ANN, url: "https://github.com/acme/app", method: "none", added: "2026-01-01T00:00:00.000Z" };
  const ADM = "99999999-9999-4999-8999-999999999999";
  const base = { status: "active" as const, created: "2026-01-01T00:00:00.000Z", lastSignIn: null };
  let level = "write";
  const reads: string[] = [];
  const ctx = { scheduler: { ownerOf: () => ANN, workspaceOf: () => "default", repoOf: () => "acme/app" } } as unknown as Parameters<typeof runInScope>[0];
  const rule = (method: string, path: string) => ({ method, path }) as Parameters<typeof checkPlatformScope>[2];
  const refused = (fn: () => void): string | undefined => {
    try {
      fn();
    } catch (e) {
      return e instanceof HttpError ? `${e.status} ${e.message}` : "other";
    }
    return undefined;
  };
  const warm = async () => void (await refreshStream(ann, { rec: rec as never }, "read"));

  beforeEach(() => {
    level = "write";
    reads.length = 0;
    fake.repo = rec;
    withAuthLock(() =>
      writeUsersFileLocked({
        version: 1,
        users: [
          { id: ANN, name: "Ann", email: "ann@example.com", role: "user", ...base },
          { id: ADM, name: "Adm", email: "adm@example.com", role: "admin", ...base },
        ],
      }),
    );
    writeFileSync(platformLoginsPath(), JSON.stringify({ version: 1, logins: { [ANN]: "ann-gh" }, pending: [] }));
    usePlatformAccess({
      config: () => ({ platform_access: { enabled: true } }) as never,
      reader: async (_r, repo, login) => {
        reads.push(`${login}@${repo}`);
        return level;
      },
    });
  });
  afterEach(async () => {
    fake.repo = undefined;
    fake.session = undefined;
    await disposePlatformAccess();
  });

  it("refuses a GET with no access and a change with read access, and lets the rest pass", async () => {
    level = "none";
    await warm();
    expect(refused(() => checkPlatformScope(ctx, ann, rule("GET", "repos/:id/ready"), ["repos", rec.id, "ready"]))).toBe(`403 ${NO_ACCESS}`);
    level = "read";
    clockForward();
    await warm();
    expect(refused(() => checkPlatformScope(ctx, ann, rule("GET", "repos/:id/ready"), ["repos", rec.id, "ready"]))).toBeUndefined();
    expect(refused(() => checkPlatformScope(ctx, ann, rule("POST", "repos/:id/settings"), ["repos", rec.id, "settings"]))).toBe(`403 ${READ_ONLY}`);
    expect(refused(() => checkPlatformScope(ctx, admin, rule("POST", "repos/:id/settings"), ["repos", rec.id, "settings"]))).toBeUndefined();
  });

  function clockForward(): void {
    // a new use gives a fresh cache, so the next warm-up reads again
    usePlatformAccess({ config: () => ({ platform_access: { enabled: true } }) as never, reader: async () => level });
  }

  it("never refuses the clean-up calls", async () => {
    level = "none";
    await warm();
    for (const [m, p, seg] of [["DELETE", "repos/:id", ["repos", rec.id]], ["DELETE", "repos/:owner/:name", ["repos", "acme", "app"]], ["PUT", "repos/:id/auth", ["repos", rec.id, "auth"]], ["POST", "runs/:id/cancel", ["runs", "r1", "cancel"]], ["POST", "refinement/:id/drop", ["refinement", "s1", "drop"]]] as const) {
      expect(refused(() => checkPlatformScope(ctx, ann, rule(m, p), [...seg])), `${m} ${p}`).toBeUndefined();
    }
    expect([...EXEMPT]).toHaveLength(5);
  });

  it("keeps a campaign closed when its repository record is gone, for a GitHub name (local projects stay open)", async () => {
    level = "write";
    await warm();
    const campaign = (name: string) => ({ owner: ANN, workspace: "default", repos: [{ repoId: "aaaaaaaa-0000-4000-8000-0000000000ff", name }] }) as unknown as Parameters<typeof canSeeCampaign>[1];
    fake.repo = undefined;
    expect(canSeeCampaign(ann, campaign("acme/gone"), "read")).toBe(false);
    expect(canSeeCampaign(ann, campaign("local:app-12345678"), "read")).toBe(true);
    fake.repo = rec;
    expect(canSeeCampaign(ann, campaign("acme/app"), "write")).toBe(true);
  });

  it("gives a stream its repository even while the setting is off, so enabling it checks the open stream", async () => {
    level = "none";
    usePlatformAccess({ config: () => ({ platform_access: { enabled: false } }) as never, reader: async () => level });
    const target = platformWatchTarget(ctx, ann, rule("GET", "runs/:id/events"), ["runs", "r1", "events"]);
    expect(target).toEqual({ rec });
    expect(platformWatchTarget(ctx, ann, rule("DELETE", "repos/:id"), ["repos", rec.id])).toBeUndefined();
    // the setting is turned on: the next tick's check refuses the open stream
    usePlatformAccess({ config: () => ({ platform_access: { enabled: true } }) as never, reader: async () => level });
    expect(await refreshStream(ann, target, "read")).toBe(false);
  });

  it("keeps a stream target for an admin, and ends the stream once the role is taken away", async () => {
    level = "none";
    await warm();
    const events = rule("GET", "runs/:id/events");
    const target = platformWatchTarget(ctx, admin, events, ["runs", "r1", "events"]);
    expect(target).toEqual({ rec });
    expect(await refreshStream(admin, target, "read")).toBe(true);
    // the same person is demoted in the store: no longer an admin, with no GitHub login and so no access
    withAuthLock(() =>
      writeUsersFileLocked({ version: 1, users: [{ id: ADM, name: "Adm", email: "adm@example.com", role: "user", ...base }] }),
    );
    expect(await refreshStream({ ...admin, role: "user" }, target, "read")).toBe(false);
  });

  it("finds the repository again for each tick: a record that became github-app or went away is not the old one", async () => {
    level = "write";
    await warm();
    const events = rule("GET", "runs/:id/events");
    const seg = ["runs", "r1", "events"];
    expect(await refreshStream(ann, platformWatchTarget(ctx, ann, events, seg), "read")).toBe(true);
    fake.repo = { ...rec, method: "github-app" } as typeof rec;
    expect(await refreshStream(ann, platformWatchTarget(ctx, ann, events, seg), "read")).toBe(false);
    fake.repo = undefined; // the run's repository record is gone: only its name is left, and a name with no record is refused
    expect(await refreshStream(ann, platformWatchTarget(ctx, ann, events, seg), "read")).toBe(false);
  });

  it("finds the repository of a run, a session and an admin-scope rule for every caller", async () => {
    level = "none";
    await warm();
    expect(refused(() => checkPlatformScope(ctx, ann, rule("GET", "runs/:id/transcript/:n"), ["runs", "r1", "transcript", "1"]))).toBe(`403 ${NO_ACCESS}`);
    expect(refused(() => checkPlatformScope(ctx, ann, rule("PUT", "admin/repos/:id/environments"), ["admin", "repos", rec.id, "environments"]))).toBe(`403 ${NO_ACCESS}`);
    fake.session = { id: "s1", owner: ANN, repo: "acme/app" };
    expect(refused(() => checkPlatformScope(ctx, ann, rule("GET", "refinement/:id"), ["refinement", "s1"]))).toBe(`403 ${NO_ACCESS}`);
    expect(platformTargetOf(ctx, ann, rule("GET", "repos"), ["repos"])).toBeUndefined();
  });

  it("refuses a session whose record is gone for a GitHub name, and keeps a local one", () => {
    fake.repo = undefined;
    expect(sessionPlatformRefusal(ann, { owner: ANN, repo: "acme/gone" })).toBe(NO_ACCESS);
    expect(sessionPlatformRefusal(ann, { owner: ANN, repo: "local:app-12345678" })).toBeUndefined();
    expect(sessionPlatformRefusal(admin, { owner: ANN, repo: "acme/gone" })).toBeUndefined();
  });

  it("makes findScopedRepo need write by default, read on request, and nothing when unchecked", async () => {
    level = "read";
    await warm();
    expect(findScopedRepo(ann, "acme/app")).toBeUndefined();
    expect(findScopedRepo(ann, "acme/app", "read")).toBeDefined();
    expect(findScopedRepo(ann, "acme/app", "unchecked")).toBeDefined();
    expect(findScopedProject(ann, "acme/app")).toBeUndefined();
    expect(findScopedProject(ann, "acme/app", "read")).toBeDefined();
  });

  it("filters runs, briefs, repositories and queued jobs by read access", async () => {
    const ws = callerWorkspaces(ann);
    const brief = { owner: ANN, githubRepo: "acme/app", repoId: rec.id, workspace: "default" } as unknown as RunBrief;
    level = "none";
    await warm();
    expect(runInScope(ctx, ann, "r1")).toBe(false);
    expect(briefInScope(ann, ws, brief)).toBe(false);
    expect(scopedRepos(ann, [rec])).toEqual([]);
    expect(jobInScope(ann, "acme/app")).toBe(false);
    expect(jobInScope(ann, undefined)).toBe(true);
    expect(jobInScope(ann, "local:app-12345678")).toBe(true);
    level = "read";
    clockForward();
    await warm();
    expect(runInScope(ctx, ann, "r1")).toBe(true);
    expect(briefInScope(ann, ws, brief)).toBe(true);
    expect(scopedRepos(ann, [rec])).toEqual([rec]);
    expect(jobInScope(ann, "acme/app")).toBe(true);
    expect(runInScope(ctx, admin, "r1")).toBe(true);
  });

  it("reads nothing while the setting is off", async () => {
    usePlatformAccess({ config: () => ({ platform_access: { enabled: false } }) as never, reader: async () => { reads.push("called"); return "none"; } });
    expect(refused(() => checkPlatformScope(ctx, ann, rule("GET", "repos/:id/ready"), ["repos", rec.id, "ready"]))).toBeUndefined();
    expect(findScopedRepo(ann, "acme/app")).toBeDefined();
    expect(runInScope(ctx, ann, "r1")).toBe(true);
    expect(reads).toEqual([]);
  });
});
