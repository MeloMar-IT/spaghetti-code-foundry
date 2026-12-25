import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditPath } from "../src/auth/audit.js";
import {
  BUILT_IN_ROLES, PERMISSIONS, RoleError, type GrantTarget, createRole, deleteRole, listRoles, permissionsAnywhere, permissionsAt, permissionsEverywhere, readRolesFile, roleMap, rolesPath,
  roleExists, setGrants, updateRole, type Permission,
} from "../src/auth/roles.js";
import { withAuthLock } from "../src/auth/store.js";
import { getUser, listUsers, writeUsersFileLocked, type Grant, type User } from "../src/auth/users.js";
import { HttpError } from "../src/server/http.js";
import { RULES, authorize, findRule, neverGranted, permissionNamesTable, ruleKey } from "../src/server/permissions.js";
import { permissionOf, requirePermission } from "../src/server/role-check.js";
import type { ApiContext } from "../src/server/server.js";
import { disposeWorkspaces, supplyWorkspaces } from "../src/workspaces/list.js";

// The repository records and the refinement session are read from these, so a test can place them.
interface FakeRepo { id: string; owner: string; workspace?: string }
const fake = vi.hoisted(() => ({
  repos: [] as { id: string; owner: string; workspace?: string }[],
  session: undefined as unknown,
  failLookup: false,
}));
const lookup = (): FakeRepo | undefined => {
  if (fake.failLookup) throw new Error("the repository file is broken");
  return fake.repos[0];
};
vi.mock("../src/refinement/store.js", async (orig) => ({ ...(await orig<object>()), getSession: () => fake.session }));
vi.mock("../src/auth/repos.js", async (orig) => ({
  ...(await orig<object>()),
  findOwnedProject: () => lookup(),
  findOwnedRepo: () => lookup(),
  getRepo: (id: string) => {
    if (fake.failLookup) throw new Error("the repository file is broken");
    return fake.repos.find((r) => r.id === id);
  },
}));

const ANN = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const ADMIN = "99999999-9999-4999-8999-999999999999";
const SERVICE = "44444444-4444-4444-8444-444444444444";
const REPO = "55555555-5555-4555-8555-555555555555";
const OTHER_REPO = "66666666-6666-4666-8666-666666666666";
const DENIED = "your role does not allow this here";

const person = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id, name, email: `${name.toLowerCase()}@example.com`, role: "user" as const, status: "active" as const, created: "2026-01-01T00:00:00.000Z", lastSignIn: null, ...over,
});
const writeUsers = (users: unknown[]) => withAuthLock(() => writeUsersFileLocked({ version: 1, users } as never));
const grantsOf = (...grants: Grant[]) => writeUsers([person(ANN, "Ann", { grants }), person(BOB, "Bob"), person(ADMIN, "Root", { role: "admin" })]);
const ann = (): User => getUser(ANN)!;
const auditLines = (): { action: string; target?: string; detail?: string }[] =>
  readFileSync(auditPath(), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { action: string; target?: string; detail?: string });

let home: string;
let saved: string | undefined;
let logs: string[];
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "roles-"));
  process.env.FACTORY_HOME = home;
  fake.repos = [{ id: REPO, owner: ANN }];
  fake.session = undefined;
  fake.failLookup = false;
  logs = [];
});
afterEach(() => {
  disposeWorkspaces("test");
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

/** A fake server context: the run ANN started, in the default workspace, on one repository. */
const ctxOf = (over: { repoOf?: () => string | undefined } = {}): ApiContext =>
  // only the three scheduler reads and the log that the checks use; the rest of the context is not touched
  ({
    scheduler: { ownerOf: () => ANN, workspaceOf: () => "default", repoOf: over.repoOf ?? (() => "acme/app") },
    diagLog: (m: string) => void logs.push(m),
  }) as unknown as ApiContext;

function check(user: User, method: string, path: string, ctx: ApiContext = ctxOf()): void {
  const seg = path.split("/");
  const rule = findRule(method, seg);
  if (!rule) throw new Error(`no rule for ${method} ${path}`);
  authorize(ctx, user, rule, seg);
}
const denied = (user: User, method: string, path: string, ctx?: ApiContext) => {
  try {
    check(user, method, path, ctx);
  } catch (e) {
    return e instanceof HttpError ? { status: e.status, message: e.message } : e;
  }
  return "allowed";
};

describe("the permissions of the rules", () => {
  it("gives every rule a permission", () => {
    expect(RULES.filter((r) => !r.permission).map(ruleKey)).toEqual([]);
  });
  it("has no permission for a route nobody mapped", () => {
    expect(permissionOf("GET", "brand-new")).toBeUndefined();
  });
  it("names the five main permissions on rules", () => {
    for (const p of ["start-work", "approve", "release", "see-costs", "manage-watchers"] as const) {
      expect(PERMISSIONS).toContain(p);
      expect(RULES.some((r) => r.permission === p), p).toBe(true);
    }
    expect(permissionOf("POST", "runs/:id/approve")).toBe("approve");
    expect(permissionOf("POST", "runs")).toBe("start-work");
    expect(permissionOf("POST", "runs/:id/security-gate/accept")).toBe("accept-security-findings");
    expect(permissionOf("GET", "runs/:id/security-gate")).toBe("see-work");
    expect(permissionOf("GET", "watchers")).toBe("manage-watchers");
    expect(permissionOf("GET", "info")).toBe("see-costs");
    expect(permissionOf("POST", "repos/:id/publish-remote")).toBe("release");
    expect(permissionOf("PUT", "users/:id/grants")).toBe("manage-accounts");
    expect(permissionOf("GET", "admin/repos/:id/watchers")).toBe("manage-watchers");
  });
  it("puts the permission of every rule open to users into the built-in user role", () => {
    const user = new Set<Permission>(BUILT_IN_ROLES.user);
    expect(RULES.filter((r) => r.user !== "no" && !user.has(r.permission!)).map(ruleKey)).toEqual([]);
    expect([...BUILT_IN_ROLES.admin]).toEqual([...PERMISSIONS]);
  });
  it("never grants the role routes to a service account", () => {
    expect(neverGranted("roles")).toBe(true);
    expect(neverGranted("roles/reader")).toBe(true);
  });
  it("lists every permission in the generated table", () => {
    const table = permissionNamesTable();
    for (const p of PERMISSIONS) expect(table).toContain(`| \`${p}\` |`);
  });
});

describe("the role store", () => {
  it("makes a role, keeps it in roles.json and writes an audit line", () => {
    const role = createRole("reader", ["approve", "see-work"], { by: ADMIN });
    expect(role).toEqual({ name: "reader", builtIn: false, permissions: ["see-work", "approve"] });
    expect(readRolesFile().roles.map((r) => r.name)).toEqual(["reader"]);
    expect(auditLines()).toMatchObject([{ action: "role-create", target: "reader", detail: "see-work, approve" }]);
  });
  it("refuses bad names, bad permissions and a name that exists", () => {
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return e instanceof RoleError ? e.code : "other";
      }
      return "none";
    };
    expect(code(() => createRole("Bad Name", []))).toBe("bad-name");
    expect(code(() => createRole(7, []))).toBe("bad-name");
    expect(code(() => createRole("x", ["fly"]))).toBe("bad-permissions");
    expect(code(() => createRole("x", ["approve", "approve"]))).toBe("bad-permissions");
    expect(code(() => createRole("x", "approve"))).toBe("bad-permissions");
    createRole("x", []);
    expect(code(() => createRole("x", []))).toBe("exists");
  });
  it("lists the built-in roles first and cannot create, change or delete them", () => {
    createRole("zed", ["see-work"]);
    createRole("alpha", []);
    expect(listRoles().map((r) => r.name)).toEqual(["admin", "user", "alpha", "zed"]);
    expect(() => createRole("admin", [])).toThrowError(/built-in/);
    expect(() => updateRole("user", [])).toThrowError(/built-in/);
    expect(() => deleteRole("admin")).toThrowError(/built-in/);
    expect(() => updateRole("nope", [])).toThrowError(/no role/);
    expect(() => deleteRole("nope")).toThrowError(/no role/);
  });
  it("writes nothing for an update that changes nothing, and `old -> new` for one that does", () => {
    createRole("reader", ["see-work"], { by: ADMIN });
    expect(updateRole("reader", ["see-work"], { by: ADMIN }).changed).toBe(false);
    expect(auditLines()).toHaveLength(1);
    expect(updateRole("reader", ["see-work", "approve"], { by: ADMIN }).changed).toBe(true);
    expect(auditLines().at(-1)).toMatchObject({ action: "role-change", target: "reader", detail: "see-work -> see-work, approve" });
  });
  it("refuses to delete a role that is granted, and deletes it after the grants are gone", () => {
    createRole("reader", ["see-work"]);
    writeUsers([person(ANN, "Ann", { grants: [{ role: "reader", workspace: "default" }] })]);
    expect(() => deleteRole("reader", { by: ADMIN })).toThrowError(/granted to 1 account; take the grants away first/);
    expect(readRolesFile().roles).toHaveLength(1);
    writeUsers([person(ANN, "Ann")]);
    deleteRole("reader", { by: ADMIN });
    expect(readRolesFile().roles).toEqual([]);
    expect(auditLines().map((l) => l.action)).toEqual(["role-delete"]);
  });
  it("keeps the old file when the audit line cannot be prepared", () => {
    createRole("reader", ["see-work"]);
    const before = readFileSync(rolesPath(), "utf8");
    // an actor that is not an account id makes the audit entry invalid: the change must not happen
    expect(() => createRole("second", [], { by: "nobody" })).toThrow();
    expect(() => updateRole("reader", [], { by: "nobody" })).toThrow();
    expect(() => deleteRole("reader", { by: "nobody" })).toThrow();
    expect(readFileSync(rolesPath(), "utf8")).toBe(before);
  });
});

describe("grants", () => {
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return e instanceof RoleError ? e.code : "other";
    }
    return "none";
  };
  beforeEach(() => {
    writeUsers([person(ANN, "Ann"), person(ADMIN, "Root", { role: "admin" }), { ...person(SERVICE, "Bot", { email: `${SERVICE}@service.invalid` }), kind: "service", scope: [] }]);
    createRole("reader", ["see-work"]);
    supplyWorkspaces({ owner: "test", plugin: "test", store: { list: () => [{ id: "team-a", name: "A", members: [ANN] }] }, report: () => {} });
  });
  it("refuses what is not valid", () => {
    expect(code(() => setGrants(ANN, [{ role: "nope", workspace: "default" }]))).toBe("bad-grant");
    expect(code(() => setGrants(ANN, [{ role: "admin", workspace: "default" }]))).toBe("bad-grant");
    expect(code(() => setGrants(ANN, [{ role: "reader", workspace: "team-zzz" }]))).toBe("bad-grant");
    expect(code(() => setGrants(ANN, [{ role: "reader", repo: OTHER_REPO }]))).toBe("bad-grant");
    fake.repos = [{ id: REPO, owner: BOB }];
    expect(code(() => setGrants(ANN, [{ role: "reader", repo: REPO }]))).toBe("bad-grant");
    expect(code(() => setGrants(ANN, [{ role: "reader", workspace: "default" }, { role: "reader", workspace: "default" }]))).toBe("bad-grant");
    const many = Array.from({ length: 21 }, (_, i) => ({ role: "reader", workspace: `team-${i}` }));
    expect(code(() => setGrants(ANN, many))).toBe("bad-grant");
    expect(code(() => setGrants(ANN, "default"))).toBe("bad-grant");
    expect(code(() => setGrants(ANN, [{ role: "reader" }]))).toBe("bad-grant");
    expect(listUsers().find((u) => u.id === ANN)?.grants).toBeUndefined();
  });
  it("refuses an admin, a service account and an unknown account", () => {
    expect(code(() => setGrants(ADMIN, []))).toBe("admin-account");
    expect(code(() => setGrants(SERVICE, []))).toBe("service-account");
    expect(code(() => setGrants("77777777-7777-4777-8777-777777777777", []))).toBe("not-found");
  });
  it("stores a valid list with one audit line, writes nothing for the same list, and removes the field with []", () => {
    const list: Grant[] = [{ role: "reader", workspace: "team-a" }, { role: "user", repo: REPO }];
    expect(setGrants(ANN, list, { by: ADMIN })).toEqual(list);
    expect(ann().grants).toEqual(list);
    expect(auditLines()).toMatchObject([{ action: "grant-change", target: ANN, detail: `reader@workspace:team-a, user@repo:${REPO}` }]);
    setGrants(ANN, list, { by: ADMIN });
    expect(auditLines()).toHaveLength(1);
    setGrants(ANN, [], { by: ADMIN });
    expect("grants" in ann()).toBe(false);
    expect(auditLines().at(-1)).toMatchObject({ action: "grant-change", detail: "none" });
  });
});

describe("old and new files", () => {
  it("loads a users.json without grants", () => {
    writeUsers([person(ANN, "Ann")]);
    expect(ann().grants).toBeUndefined();
  });
  it("does not accept grants on a service account", () => {
    writeUsers([{ ...person(SERVICE, "Bot", { email: `${SERVICE}@service.invalid` }), kind: "service", scope: [], grants: [{ role: "user", workspace: "default" }] }]);
    expect(() => listUsers()).toThrow();
  });
  it("does not accept a roles.json with a built-in name", () => {
    writeFileSync(rolesPath(), JSON.stringify({ version: 1, roles: [{ name: "admin", permissions: [], created: "2026-01-01T00:00:00.000Z", changed: "2026-01-01T00:00:00.000Z" }] }));
    expect(() => roleMap()).toThrow();
  });
});

describe("the permissions of an account at a place", () => {
  const roles = new Map<string, ReadonlySet<Permission>>([
    ["user", new Set(BUILT_IN_ROLES.user)],
    ["reader", new Set<Permission>(["see-work"])],
    ["worker", new Set<Permission>(["see-work", "start-work"])],
    ["approver", new Set<Permission>(["approve"])],
  ]);
  const holder = (...grants: Grant[]) => ({ role: "user" as const, grants });
  const at = (u: ReturnType<typeof holder>, repo?: string) => [...permissionsAt(u, { workspace: "default", ...(repo ? { repo } : {}) }, roles)].sort((a, b) => (a < b ? -1 : 1));

  it("is the built-in user set without grants, and everything for an admin", () => {
    expect(at(holder())).toEqual([...BUILT_IN_ROLES.user].sort((a, b) => (a < b ? -1 : 1)));
    expect(permissionsAt({ role: "admin" }, { workspace: "default" }, roles).size).toBe(PERMISSIONS.length);
  });
  it("replaces the set in the workspace of the grant only", () => {
    const u = holder({ role: "reader", workspace: "default" });
    expect(at(u)).toEqual(["see-work"]);
    expect(permissionsAt(u, { workspace: "team-a" }, roles).has("start-work")).toBe(true);
  });
  it("lets a repository grant beat a workspace grant", () => {
    const u = holder({ role: "reader", workspace: "default" }, { role: "worker", repo: REPO });
    expect(at(u, REPO)).toEqual(["see-work", "start-work"]);
    expect(at(u, OTHER_REPO)).toEqual(["see-work"]);
  });
  it("unites grants at one level, and gives nothing for a role that is gone", () => {
    expect(at(holder({ role: "reader", workspace: "default" }, { role: "approver", workspace: "default" }))).toEqual(["approve", "see-work"]);
    expect(at(holder({ role: "gone", workspace: "default" }))).toEqual([]);
  });
  it("counts the built-in role for a read of a list, and needs every grant for a change", () => {
    const u = holder({ role: "reader", workspace: "default" });
    expect(permissionsAnywhere(u, roles).has("approve")).toBe(true);
    expect(permissionsEverywhere(u, ["default"], roles).has("start-work")).toBe(false);
    expect(permissionsEverywhere(u, ["default", "team-a"], roles).has("see-work")).toBe(true);
    expect(permissionsEverywhere(holder({ role: "worker", workspace: "default" }), ["default"], roles).has("start-work")).toBe(true);
    // two grants at one place add up before the places are compared: reader + worker give start-work everywhere
    const both = holder({ role: "reader", workspace: "default" }, { role: "worker", workspace: "default" });
    expect(permissionsEverywhere(both, ["default"], roles).has("start-work")).toBe(true);
    expect(permissionsEverywhere(both, ["default"], roles).has("see-work")).toBe(true);
    expect(permissionsEverywhere(both, ["default", "team-a"], roles).has("release")).toBe(false);
    // team-a has no grant: the built-in role counts there, and the worker role has no release
    expect(permissionsEverywhere(holder({ role: "worker", workspace: "default" }), ["default", "team-a"], roles).has("release")).toBe(false);
    expect(permissionsEverywhere(holder({ role: "worker", workspace: "default" }), ["default", "team-a"], roles).has("start-work")).toBe(true);
  });
});

describe("the permissions of an account whose access comes from groups (#1705)", () => {
  const roles = new Map<string, ReadonlySet<Permission>>([
    ["user", new Set(BUILT_IN_ROLES.user)],
    ["reader", new Set<Permission>(["see-work"])],
  ]);
  const grouped = (...grants: Grant[]) => ({ role: "user" as const, grants, groupAccess: { workspaces: ["default"] } });
  const at = (u: ReturnType<typeof grouped>, repo?: string) => [...permissionsAt(u, { workspace: "default", ...(repo ? { repo } : {}) }, roles)];

  it("has no built-in fallback: a repository grant on one repository gives nothing on another", () => {
    const u = grouped({ role: "user", repo: REPO });
    expect(at(u, REPO).length).toBeGreaterThan(0);
    expect(at(u, OTHER_REPO)).toEqual([]);
    expect(at(u)).toEqual([]);
  });
  it("loses a repository's access when its grant is gone, and keeps the other's", () => {
    const both = grouped({ role: "user", repo: REPO }, { role: "reader", repo: OTHER_REPO });
    expect(at(both, OTHER_REPO)).toEqual(["see-work"]);
    const one = grouped({ role: "user", repo: REPO });
    expect(at(one, OTHER_REPO)).toEqual([]);
    expect(at(one, REPO).length).toBeGreaterThan(0);
  });
  it("refuses a list change for a repository grant on A: repository B in the same workspace is not covered", () => {
    const onA = grouped({ role: "user", repo: REPO });
    expect(permissionsEverywhere(onA, ["default"], roles).has("start-work")).toBe(false);
    expect(permissionsEverywhere(onA, ["default"], roles).has("see-work")).toBe(false);
    // with a workspace grant the whole workspace is covered
    const ws = grouped({ role: "user", workspace: "default" });
    expect(permissionsEverywhere(ws, ["default"], roles).has("start-work")).toBe(true);
  });
  it("gives nothing for a read of a list or a change through a list without grants", () => {
    expect([...permissionsAnywhere(grouped(), roles)]).toEqual([]);
    expect([...permissionsEverywhere(grouped(), ["default"], roles)]).toEqual([]);
    expect([...permissionsAnywhere(grouped({ role: "reader", workspace: "default" }), roles)]).toEqual(["see-work"]);
  });
  it("leaves an account without groupAccess as it was", () => {
    expect(permissionsAt({ role: "user" }, { workspace: "default" }, roles).size).toBe(BUILT_IN_ROLES.user.length);
  });
  it("knows which roles exist", () => {
    writeUsers([]);
    createRole("reader", ["see-work"]);
    expect(roleExists("reader")).toBe(true);
    expect(roleExists("user")).toBe(true);
    expect(roleExists("nobody-knows")).toBe(false);
  });
  it("refuses setGrants on an account with groupAccess (code group-account)", () => {
    writeUsers([person(ANN, "Ann", { source: "provider", workspace: "default", email: `${ANN}@identity-provider.invalid`, groupAccess: { workspaces: ["default"] } })]);
    let code = "none";
    try {
      setGrants(ANN, []);
    } catch (e) {
      code = e instanceof RoleError ? e.code : "other";
    }
    expect(code).toBe("group-account");
  });
});

describe("authorize() with grants, for each scope of a rule", () => {
  beforeEach(() => {
    createRole("reader", ["see-work"]);
    createRole("worker", ["see-work", "start-work"]);
    createRole("manager", ["see-work", "manage-repos"]);
    createRole("approver", ["see-work", "approve"]);
  });

  it("run: denies a change the role lacks, and allows a read", () => {
    grantsOf({ role: "reader", workspace: "default" });
    expect(denied(ann(), "POST", "runs/r1/approve")).toEqual({ status: 403, message: DENIED });
    expect(denied(ann(), "GET", "runs/r1")).toBe("allowed");
  });
  it("run: allows what a granted role holds, and a repository grant beats a workspace grant", () => {
    grantsOf({ role: "reader", workspace: "default" }, { role: "approver", repo: REPO });
    expect(denied(ann(), "POST", "runs/r1/approve")).toBe("allowed");
    expect(denied(ann(), "POST", "runs/r1/cancel")).toEqual({ status: 403, message: DENIED });
  });
  it("repo: denies a delete, allows a read", () => {
    grantsOf({ role: "reader", workspace: "default" });
    expect(denied(ann(), "DELETE", `repos/${REPO}`)).toEqual({ status: 403, message: DENIED });
    expect(denied(ann(), "GET", `repos/${REPO}/ready`)).toBe("allowed");
  });
  it("repo: a missing or someone else's repository is checked at workspace level, never skipped", () => {
    grantsOf({ role: "reader", workspace: "default" });
    fake.repos = [];
    expect(denied(ann(), "DELETE", `repos/${REPO}`)).toEqual({ status: 403, message: DENIED });
    fake.repos = [{ id: REPO, owner: BOB }];
    expect(denied(ann(), "DELETE", `repos/${REPO}`)).toEqual({ status: 403, message: DENIED });
    expect(denied(ann(), "GET", `repos/${REPO}/ready`)).toBe("allowed");
  });
  it("repo-name: denies a delete, allows it for a role with manage-repos", () => {
    grantsOf({ role: "reader", workspace: "default" });
    expect(denied(ann(), "DELETE", "repos/acme/app")).toEqual({ status: 403, message: DENIED });
    grantsOf({ role: "manager", workspace: "default" });
    expect(denied(ann(), "DELETE", "repos/acme/app")).toBe("allowed");
  });
  it("session: denies a change, allows it with start-work", () => {
    fake.session = { id: "s1", owner: ANN, repo: "acme/app" };
    grantsOf({ role: "reader", workspace: "default" });
    expect(denied(ann(), "POST", "refinement/s1/drop")).toEqual({ status: 403, message: DENIED });
    expect(denied(ann(), "GET", "refinement/s1")).toBe("allowed");
    grantsOf({ role: "worker", workspace: "default" });
    expect(denied(ann(), "POST", "refinement/s1/drop")).toBe("allowed");
  });
  it("list: allows a read, denies a change when any grant lacks the permission, allows it when every grant has it", () => {
    grantsOf({ role: "reader", workspace: "default" });
    expect(denied(ann(), "GET", "runs")).toBe("allowed");
    expect(denied(ann(), "POST", "changes")).toEqual({ status: 403, message: DENIED });
    grantsOf({ role: "worker", workspace: "default" });
    expect(denied(ann(), "POST", "changes")).toBe("allowed");
    grantsOf({ role: "worker", workspace: "default" }, { role: "reader", repo: REPO });
    expect(denied(ann(), "POST", "changes")).toEqual({ status: 403, message: DENIED });
    expect(denied(ann(), "POST", "your-turn/act")).toEqual({ status: 403, message: DENIED });
  });
  it("list: leaves POST runs to its handler", () => {
    grantsOf({ role: "reader", workspace: "default" });
    expect(denied(ann(), "POST", "runs")).toBe("allowed");
  });
  it("none: a grant never takes away the own account", () => {
    grantsOf({ role: "reader", workspace: "default" });
    expect(denied(ann(), "POST", "password")).toBe("allowed");
    expect(denied(ann(), "POST", "help/conversations")).toBe("allowed");
  });
  it("lets an admin and an account without grants through, without reading roles.json", () => {
    writeFileSync(rolesPath(), "not json");
    writeUsers([person(ANN, "Ann"), person(ADMIN, "Root", { role: "admin", grants: [{ role: "reader", workspace: "default" }] })]);
    expect(denied(ann(), "POST", "runs/r1/approve")).toBe("allowed");
    expect(denied(getUser(ADMIN)!, "POST", "runs/r1/cancel")).toBe("allowed");
  });
  it("keeps the admin-only rules admin-only, also for a role that names their permission", () => {
    createRole("watcher", ["manage-watchers", "see-costs"]);
    grantsOf({ role: "watcher", workspace: "default" });
    expect(denied(ann(), "GET", "watchers")).toEqual({ status: 403, message: "not allowed for your role" });
    expect(denied(ann(), "GET", "info")).toEqual({ status: 403, message: "not allowed for your role" });
  });
  it("fails closed when a lookup fails", () => {
    grantsOf({ role: "worker", workspace: "default" });
    const broken = ctxOf({ repoOf: () => { throw new Error("run.json is broken at /secret/path"); } });
    expect(denied(ann(), "POST", "runs/r1/cancel", broken)).toEqual({ status: 500, message: "your repositories cannot be read now; see the server log" });
    fake.failLookup = true;
    expect(denied(ann(), "DELETE", "repos/acme/app")).toEqual({ status: 500, message: "your repositories cannot be read now; see the server log" });
    expect(logs).toEqual(["roles: lookup failed", "roles: lookup failed"]);
  });
  it("fails closed for an account with grants when roles.json is broken, and leaves other accounts alone", () => {
    grantsOf({ role: "worker", workspace: "default" });
    writeFileSync(rolesPath(), "{ not json");
    expect(denied(ann(), "GET", "runs")).toEqual({ status: 500, message: "the role list is not working; see the server log" });
    expect(logs).toEqual(["roles: roles.json not-json"]);
    expect(denied({ ...ann(), grants: undefined }, "GET", "runs")).toBe("allowed");
  });
});

describe("requirePermission()", () => {
  const repoPlace: GrantTarget = { workspace: "default", repo: REPO };
  beforeEach(() => createRole("worker", ["see-work", "start-work"]));
  const outcome = (user: User, needed: Permission[], target: GrantTarget = repoPlace) => {
    try {
      requirePermission(ctxOf(), user, needed, target);
    } catch (e) {
      return e instanceof HttpError ? e.status : "other";
    }
    return "allowed";
  };
  it("denies release when the role has only start-work, and allows start-work", () => {
    grantsOf({ role: "worker", repo: REPO });
    expect(outcome(ann(), ["start-work"])).toBe("allowed");
    expect(outcome(ann(), ["start-work", "release"])).toBe(403);
  });
  it("checks the workspace of the call when it names no repository (a run without github_repo)", () => {
    // a repository grant does not narrow the workspace level: that is the built-in role there
    grantsOf({ role: "reader", repo: REPO });
    expect(outcome(ann(), ["start-work"], { workspace: "default" })).toBe("allowed");
    grantsOf({ role: "reader", workspace: "default" });
    expect(outcome(ann(), ["start-work"], { workspace: "default" })).toBe(403);
    grantsOf({ role: "worker", workspace: "default" });
    expect(outcome(ann(), ["start-work"], { workspace: "default" })).toBe("allowed");
  });
  it("passes without grants and for an admin", () => {
    grantsOf({ role: "worker", repo: REPO });
    expect(outcome({ ...ann(), grants: undefined }, ["release"])).toBe("allowed");
    expect(outcome({ ...ann(), role: "admin" }, ["release"])).toBe("allowed");
  });
});
