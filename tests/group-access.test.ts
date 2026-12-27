import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import { REASON_GROUPS, disposeIdentity, supplyIdentity, type IdentityAnswer } from "../src/auth/identity.js";
import { type GroupRole } from "../src/auth/group-roles.js";
import { createRole } from "../src/auth/roles.js";
import { readSessions } from "../src/auth/sessions.js";
import { withAuthLock } from "../src/auth/store.js";
import { getUser, writeUsersFileLocked, type User } from "../src/auth/users.js";
import { recheckProviderSession, providerSignIn } from "../src/server/identity-session.js";
import type { RunBrief } from "../src/engine/state.js";
import type { ApiContext } from "../src/server/server.js";
import { briefInScope, repoReachable, runInScope, scopedRepos, sessionInScope, userWorkspaces } from "../src/server/workspace-scope.js";
import { disposeWorkspaces, supplyWorkspaces } from "../src/workspaces/list.js";

// Mapping decisions of identity-session.ts and workspace-scope.ts, called directly: a fake provider, a temporary home folder,
// and the fake workspace list. No server is started. The repository lookup is a fake.
interface FakeRepo { id: string; owner: string; workspace: string; name: string }
const fake = vi.hoisted(() => ({ repos: [] as { id: string; owner: string; workspace: string; name: string }[] }));
vi.mock("../src/auth/repos.js", async (orig) => {
  const ownedBy = (userId: string, name: string) => fake.repos.find((r) => r.owner === userId && r.name === name);
  return {
    ...(await orig<object>()),
    findOwnedRepo: ownedBy,
    findOwnedProject: ownedBy,
    getRepo: (id: string) => fake.repos.find((r) => r.id === id),
  };
});

const COOKIE = "scf_session_test";
const REPO_ID = "55555555-5555-4555-8555-555555555555";
const REPO_B = "66666666-6666-4666-8666-666666666666";
const req = { method: "GET", url: "/api/session", headers: {}, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;

let home: string;
let saved: string | undefined;
let rows: GroupRole[];
let answer: IdentityAnswer | null;
let reports: string[];
const groupRoles = () => rows;
const PIA = randomUUID();

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "group-access-"));
  process.env.FACTORY_HOME = home;
  rows = [
    { group: "readers-a", role: "reader", workspace: "team-a" },
    { group: "devs-b", role: "user", workspace: "team-b" },
    { group: "root", role: "admin" },
  ];
  answer = null;
  reports = [];
  fake.repos = [];
  createRole("reader", ["see-work"]);
  supplyWorkspaces({ owner: "test", plugin: "test", store: { list: () => [{ id: "team-a", name: "A", members: [] }, { id: "team-b", name: "B", members: [] }] }, report: () => {} });
  const r = supplyIdentity({ owner: "test", plugin: "test", report: (reason) => reports.push(reason), provider: { resolve: () => answer } });
  expect(r).toBe("ok");
});
afterEach(() => {
  disposeIdentity("test");
  disposeWorkspaces("test");
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const ans = (groups?: string[], extra: Partial<IdentityAnswer> = {}): IdentityAnswer => ({
  id: PIA,
  name: "Pia",
  roles: ["user"],
  ...(groups === undefined ? {} : { groups }),
  ...extra,
});
const signIn = () => providerSignIn(req, COOKIE, undefined, groupRoles);

describe("sign-in through identity provider groups", () => {
  it("gives the grants of the matching rows, and the workspaces they name", async () => {
    answer = ans(["readers-a", "devs-b", "unmapped"]);
    const r = await signIn();
    expect(r.kind).toBe("ok");
    expect(getUser(PIA)).toMatchObject({
      role: "user",
      grants: [{ role: "reader", workspace: "team-a" }, { role: "user", workspace: "team-b" }],
      groupAccess: { workspaces: ["team-a", "team-b"] },
    });
    expect([...userWorkspaces(PIA)].sort((x, y) => x.localeCompare(y))).toEqual(["team-a", "team-b"]);
  });

  it("gives no record and no session when nothing matches, and an empty list is the same", async () => {
    for (const groups of [["nope"], []]) {
      answer = ans(groups);
      expect(await signIn()).toEqual({ kind: "no-access", id: PIA });
      expect(getUser(PIA)).toBeUndefined();
    }
    expect(readSessions()).toHaveLength(0);
  });

  it("keeps the answer's roles and workspace when it has no groups, or when there are no rows", async () => {
    answer = ans(undefined, { workspace: "team-a" });
    await signIn();
    expect(getUser(PIA)).toMatchObject({ role: "user", workspace: "team-a" });
    expect(getUser(PIA)?.groupAccess).toBeUndefined();
    rows = [];
    answer = ans(["devs-b"], { workspace: "team-b" });
    await providerSignIn(req, COOKIE, undefined, groupRoles);
    expect(getUser(PIA)?.groupAccess).toBeUndefined();
    expect(getUser(PIA)?.workspace).toBe("team-b");
  });

  it("makes an admin for an admin row, and drops the admin when that group is gone", async () => {
    answer = ans(["root"]);
    const r = await signIn();
    if (r.kind !== "ok") throw new Error(r.kind);
    expect(getUser(PIA)?.role).toBe("admin");
    answer = ans(["devs-b"]);
    expect((await recheckProviderSession(req, COOKIE, { token: r.token, user: r.user }, groupRoles)).kind).toBe("ok");
    expect(getUser(PIA)?.role).toBe("user");
  });

  it("reads the rows after the answer arrives, so a change made while it was pending applies", async () => {
    answer = ans(["devs-b"]);
    const provider = { resolve: () => { rows = [{ group: "devs-b", role: "user", workspace: "team-a" }]; return answer; } };
    disposeIdentity("test");
    supplyIdentity({ owner: "test", plugin: "test", report: () => {}, provider });
    await signIn();
    expect(getUser(PIA)?.grants).toEqual([{ role: "user", workspace: "team-a" }]);
  });

  it("answers an error, once and without text, when the grants are more than 20", async () => {
    const many: GroupRole[] = [];
    for (let i = 0; i < 11; i++) {
      createRole(`r${i}`, ["see-work"]);
      for (const workspace of ["team-a", "team-b"]) many.push({ group: "big", role: `r${i}`, workspace });
    }
    rows = many;
    answer = ans(["big"]);
    expect((await signIn()).kind).toBe("error");
    expect(getUser(PIA)).toBeUndefined();
    await signIn();
    expect(reports).toEqual([REASON_GROUPS]);
  });
});

describe("recheck through identity provider groups", () => {
  it("removes a grant on the next recheck when its group is gone, and writes nothing when nothing changed", async () => {
    answer = ans(["readers-a", "devs-b"]);
    const r = await signIn();
    if (r.kind !== "ok") throw new Error(r.kind);
    const cur = { token: r.token, user: r.user };
    expect((await recheckProviderSession(req, COOKIE, cur, groupRoles)).kind).toBe("ok");
    answer = ans(["devs-b"]);
    const check = await recheckProviderSession(req, COOKIE, cur, groupRoles);
    expect(check.kind === "ok" && check.user.grants).toEqual([{ role: "user", workspace: "team-b" }]);
    expect([...userWorkspaces(PIA)]).toEqual(["team-b"]);
  });

  it("reports auditFailed, and still narrows the grants, when the audit log cannot be written (#1847)", async () => {
    answer = ans(["readers-a", "devs-b"]);
    const r = await signIn();
    if (r.kind !== "ok") throw new Error(r.kind);
    chmodSync(auditPath(), 0o400);
    try {
      answer = ans(["devs-b"]);
      const check = await recheckProviderSession(req, COOKIE, { token: r.token, user: r.user }, groupRoles);
      expect(check).toMatchObject({ kind: "ok", auditFailed: true });
      expect(getUser(PIA)?.grants).toEqual([{ role: "user", workspace: "team-b" }]);
    } finally {
      chmodSync(auditPath(), 0o600);
    }
  });

  it("revokes the session when no group matches any more", async () => {
    answer = ans(["devs-b"]);
    const r = await signIn();
    if (r.kind !== "ok") throw new Error(r.kind);
    answer = ans(["nope"]);
    expect((await recheckProviderSession(req, COOKIE, { token: r.token, user: r.user }, groupRoles)).kind).toBe("revoked");
    expect(readSessions()).toHaveLength(0);
  });

  it("gives an error, and keeps the session, when the grant count is too high", async () => {
    answer = ans(["devs-b"]);
    const r = await signIn();
    if (r.kind !== "ok") throw new Error(r.kind);
    rows = Array.from({ length: 11 }, (_, i) => ["team-a", "team-b"].map((workspace) => ({ group: "devs-b", role: `r${i}`, workspace }))).flat();
    for (let i = 0; i < 11; i++) createRole(`r${i}`, ["see-work"]);
    expect((await recheckProviderSession(req, COOKIE, { token: r.token, user: r.user }, groupRoles)).kind).toBe("error");
    expect(readSessions()).toHaveLength(1);
  });
});

describe("repository scope of a group-managed account", () => {
  const owner = PIA;
  const repo = (id: string, workspace = "team-a") => ({ id, owner, workspace, url: "https://example.invalid/acme/app" });

  /** A group-managed account with the given grants. The workspaces of the rows are known. */
  const holder = (grants: User["grants"]) =>
    withAuthLock(() =>
      writeUsersFileLocked({
        version: 1,
        users: [
          {
            id: PIA, name: "Pia", email: `${PIA}@identity-provider.invalid`, role: "user", status: "active", source: "provider", workspace: "team-a",
            created: "2026-01-01T00:00:00.000Z", lastSignIn: null, grants, groupAccess: { workspaces: ["team-a"] },
          },
        ],
      } as never),
    );

  it("lists only the repositories its grants reach", () => {
    holder([{ role: "user", repo: REPO_ID }]);
    const list = scopedRepos({ id: PIA, role: "user" }, [repo(REPO_ID), repo(REPO_B)]);
    expect(list.map((r) => r.id)).toEqual([REPO_ID]);
  });

  it("lists the whole workspace only through a workspace grant", () => {
    holder([{ role: "user", workspace: "team-a" }]);
    expect(scopedRepos({ id: PIA, role: "user" }, [repo(REPO_ID), repo(REPO_B)])).toHaveLength(2);
  });

  it("drops a repository when its group is removed and the other one stays", () => {
    holder([{ role: "user", repo: REPO_ID }, { role: "user", repo: REPO_B }]);
    expect(scopedRepos({ id: PIA, role: "user" }, [repo(REPO_ID), repo(REPO_B)])).toHaveLength(2);
    holder([{ role: "user", repo: REPO_ID }]);
    expect(scopedRepos({ id: PIA, role: "user" }, [repo(REPO_ID), repo(REPO_B)]).map((r) => r.id)).toEqual([REPO_ID]);
  });

  describe("runs and refinement sessions", () => {
    const A: FakeRepo = { id: REPO_ID, owner: PIA, workspace: "team-a", name: "acme/a" };
    const B: FakeRepo = { id: REPO_B, owner: PIA, workspace: "team-a", name: "acme/b" };
    const me = { id: PIA, role: "user" as const };
    const brief = (githubRepo?: string) => ({ owner: PIA, workspace: "team-a", ...(githubRepo ? { githubRepo } : {}) }) as unknown as RunBrief;
    const ctx = (repoOf: string | undefined) =>
      ({ scheduler: { ownerOf: () => PIA, workspaceOf: () => "team-a", repoOf: () => repoOf } }) as unknown as ApiContext;
    const briefs = () => {
      const ws = userWorkspaces(PIA);
      return [brief("acme/a"), brief("acme/b"), brief()].map((b) => briefInScope(me, ws, b));
    };
    beforeEach(() => {
      fake.repos = [A, B];
    });

    it("shows the runs of the granted repository only, and runs with no repository only through a workspace grant", () => {
      holder([{ role: "user", repo: REPO_ID }]);
      expect(briefs()).toEqual([true, false, false]);
      expect(runInScope(ctx("acme/a"), me, "r1")).toBe(true);
      expect(runInScope(ctx("acme/b"), me, "r1")).toBe(false);
      expect(runInScope(ctx(undefined), me, "r1")).toBe(false);
      holder([{ role: "user", workspace: "team-a" }]);
      expect(briefs()).toEqual([true, true, true]);
    });

    it("drops the runs of a repository when its group is removed", () => {
      holder([{ role: "user", repo: REPO_ID }, { role: "user", repo: REPO_B }]);
      expect(briefs()).toEqual([true, true, false]);
      holder([{ role: "user", repo: REPO_ID }]);
      expect(briefs()).toEqual([true, false, false]);
    });

    it("shows the refinement sessions of the granted repository only", () => {
      holder([{ role: "user", repo: REPO_ID }]);
      expect(sessionInScope(me, { owner: PIA, repo: "acme/a" })).toBe(true);
      expect(sessionInScope(me, { owner: PIA, repo: "acme/b" })).toBe(false);
    });

    it("hides a session whose repository record is gone or cannot be read, for a group-managed account only", () => {
      holder([{ role: "user", workspace: "team-a" }]);
      expect(sessionInScope(me, { owner: PIA, repo: "acme/missing" })).toBe(false);
      fake.repos = new Proxy([], { get: () => { throw new Error("repos.json is broken"); } }) as FakeRepo[];
      expect(sessionInScope(me, { owner: PIA, repo: "acme/a" })).toBe(false);
      fake.repos = [A, B];
      withAuthLock(() => writeUsersFileLocked({ version: 1, users: [] }));
      expect(sessionInScope(me, { owner: PIA, repo: "acme/missing" })).toBe(true); // other accounts: as before
    });

    it("keeps only the reachable repositories for the names of a new session", () => {
      holder([{ role: "user", repo: REPO_ID }]);
      expect([A, B].filter((r) => repoReachable(me, r)).map((r) => r.name)).toEqual(["acme/a"]);
    });

    it("fails closed when the repository cannot be read, and leaves other accounts alone", () => {
      holder([{ role: "user", repo: REPO_ID }]);
      fake.repos = new Proxy([], { get: () => { throw new Error("repos.json is broken"); } }) as FakeRepo[];
      expect(briefs()).toEqual([false, false, false]);
      fake.repos = [A, B];
      withAuthLock(() => writeUsersFileLocked({ version: 1, users: [] }));
      // an account that is not group-managed: no repository check at all
      expect(briefInScope(me, new Set(["team-a"]), brief("acme/b"))).toBe(true);
    });
  });

  it("gives an own repository row its repository and its workspace, through the sign-in", async () => {
    fake.repos = [{ id: REPO_ID, owner: PIA, workspace: "team-a", name: "acme/app" }];
    answer = ans(["ci"]);
    rows = [{ group: "ci", role: "user", repo: "acme/app" }];
    const r = await signIn();
    expect(r.kind).toBe("ok");
    expect(getUser(PIA)).toMatchObject({ grants: [{ role: "user", repo: REPO_ID }], groupAccess: { workspaces: ["team-a"] } });
  });
});
