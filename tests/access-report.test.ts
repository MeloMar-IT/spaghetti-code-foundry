import { describe, expect, it } from "vitest";
import { ACCESS_CSV_HEADER, ACCESS_SOURCES, accessCsvRows, buildAccessReport, type AccessLookups } from "../src/auth/access-report.js";
import type { GroupRole } from "../src/auth/group-roles.js";
import type { User } from "../src/auth/users.js";
import { HttpError } from "../src/server/http.js";
import { exportAccessReport, exportFormat } from "../src/server/api-access-report.js";

const id = (n: number) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const NOW = new Date("2026-10-01T12:00:00Z");
const REPO = id(7);
const GONE_REPO = id(8);

const person = (n: number, o: Partial<User> = {}): User => ({
  id: id(n), name: `Person ${n}`, email: `p${n}@example.invalid`, role: "user", status: "active", created: "2026-01-01T00:00:00Z", lastSignIn: null, ...o,
});
const provider = (n: number, o: Partial<User> = {}): User => person(n, { email: `${id(n)}@identity-provider.invalid`, source: "provider", ...o });
const service = (n: number, o: Partial<User> = {}): User => ({
  ...person(n), email: `${id(n)}@service.invalid`, kind: "service", scope: ["GET runs"], ...o,
});

/** `owner`: who owns the record REPO (the account of the grants in these tests unless a case says otherwise). */
const look = (spaces: string[] = ["default"], owner: string = id(2)): AccessLookups => ({
  workspacesOf: () => spaces,
  repo: (rid) => (rid === REPO ? { name: "acme/project", workspace: "team", owner } : undefined),
  ownRepoId: (_u, name) => (name.replace(/\.git$/, "").toLowerCase() === "acme/project" ? REPO : undefined),
});
const rows: GroupRole[] = [
  { group: "devs", role: "reader", workspace: "team" },
  { group: "ops", role: "reader", workspace: "team" },
  { group: "ops", role: "reader", workspace: "team2" },
  { group: "aliased", role: "editor", repo: "Acme/Project.git" },
  { group: "root", role: "admin" },
];
const only = (users: User[], r: GroupRole[] = rows, l = look()) => buildAccessReport(users, r, l, NOW).accounts;

describe("access report sources", () => {
  it("lists scim but never gives it", () => {
    const rep = buildAccessReport([person(1, { role: "admin" }), person(2), provider(3)], rows, look(), NOW);
    expect(rep.sources).toEqual(["local", "group", "provider", "scim"]);
    expect(ACCESS_SOURCES).toContain("scim");
    expect(rep.accounts.flatMap((a) => a.assignments).some((a) => a.source === "scim")).toBe(false);
  });

  it("local admin: everywhere, source local, with an e-mail", () => {
    const [a] = only([person(1, { role: "admin" })]);
    expect(a?.assignments).toEqual([{ role: "admin", place: "everywhere", source: "local", active: true, reachable: true }]);
    expect(a?.signIn).toBe("password");
    expect(a?.email).toBe("p1@example.invalid");
    expect(a?.assignments[0]?.possibleGroups).toBeUndefined();
  });

  it("local user: built-in role per workspace, grants replace it where they apply", () => {
    const [plain] = only([person(2)], rows, look(["default", "team"]));
    expect(plain?.assignments.map((x) => [x.role, x.place, x.workspace, x.source])).toEqual([["user", "workspace", "default", "local"], ["user", "workspace", "team", "local"]]);
    const [granted] = only([person(2, { grants: [{ role: "reader", workspace: "team" }, { role: "editor", repo: REPO }, { role: "editor", repo: GONE_REPO }] })], rows, look(["default", "team"]));
    expect(granted?.assignments.map((x) => [x.role, x.place, x.workspace ?? "", x.repo ?? null, x.source])).toEqual([
      ["user", "workspace", "default", null, "local"],
      ["reader", "workspace", "team", null, "local"],
      ["editor", "repository", "", "", "local"],
      ["editor", "repository", "team", "acme/project", "local"],
    ]);
    expect(granted?.assignments.every((x) => x.possibleGroups === undefined)).toBe(true);
    expect(granted?.assignments.find((x) => x.repoId === GONE_REPO)?.repo).toBe("");
  });

  it("marks a stored grant on a place the account cannot reach as not reachable", () => {
    // the account is limited to default: its grants on team (a workspace, and a repository in team) are stored but not usable
    const [a] = only([person(2, { grants: [{ role: "reader", workspace: "team" }, { role: "editor", repo: REPO }] })], rows, look(["default"]));
    expect(a?.assignments.map((x) => [x.role, x.place, x.active, x.reachable])).toEqual([
      ["user", "workspace", true, true],
      ["reader", "workspace", true, false],
      ["editor", "repository", true, false],
    ]);
  });

  it("a repository grant is reachable only while the account owns the record (a transfer leaves the grant stored)", () => {
    const u = person(2, { grants: [{ role: "editor", repo: REPO }] });
    const reach = (owner: string) => only([u], rows, look(["default", "team"], owner)).flatMap((a) => a.assignments).find((x) => x.place === "repository");
    expect(reach(id(2))).toMatchObject({ active: true, reachable: true, repo: "acme/project" });
    expect(reach(id(3))).toMatchObject({ active: true, reachable: false, repo: "acme/project" }); // owned by another account now
  });

  it("a waiting hand grant is never reachable, and a group grant on a reachable workspace is", () => {
    const u = provider(7, {
      groupAccess: { workspaces: ["team"] },
      grants: [{ role: "reader", workspace: "team" }],
      handGrants: [{ role: "reader", workspace: "team" }],
    });
    // the lookup gives what accountWorkspaces gives: the groupAccess workspaces
    const [a] = only([u], rows, look(["team"]));
    expect(a?.assignments.map((x) => [x.source, x.active, x.reachable])).toEqual([
      ["group", true, true],
      ["local", false, false],
    ]);
  });

  it("provider account without groups: source provider; a hand-set grant stays local", () => {
    const [p] = only([provider(3, { grants: [{ role: "reader", workspace: "default" }] }), provider(4, { role: "admin" })]);
    expect(p?.signIn).toBe("identity-provider");
    expect(p?.email).toBeUndefined();
    expect(p?.assignments.map((x) => [x.role, x.source])).toEqual([["reader", "local"]]);
    const [, admin] = only([provider(3), provider(4, { role: "admin" })]);
    expect(admin?.assignments).toEqual([{ role: "admin", place: "everywhere", source: "provider", active: true, reachable: true }]);
    const [bare] = only([provider(5)]);
    expect(bare?.assignments).toEqual([{ role: "user", place: "workspace", workspace: "default", source: "provider", active: true, reachable: true }]);
  });

  it("group-managed user: group grants with names, no built-in fallback, hand grants wait", () => {
    const u = provider(6, {
      groupAccess: { workspaces: ["team", "gone"] },
      grants: [{ role: "reader", workspace: "team" }, { role: "editor", repo: REPO }, { role: "viewer", workspace: "team" }],
      handGrants: [{ role: "reader", workspace: "default" }],
    });
    const [a] = only([u]);
    const by = (r: string) => a?.assignments.find((x) => x.role === r && x.active);
    expect(by("reader")?.source).toBe("group");
    expect(a?.assignments.filter((x) => x.role === "reader" && x.active).map((x) => x.possibleGroups)).toEqual([["devs", "ops"]]);
    expect(by("editor")?.possibleGroups).toEqual(["aliased"]); // matched through a .git alias
    expect(by("viewer")?.possibleGroups).toEqual([]); // no current row
    expect(a?.assignments.some((x) => x.role === "user")).toBe(false);
    const hand = a?.assignments.filter((x) => !x.active) ?? [];
    expect(hand).toEqual([{ role: "reader", place: "workspace", workspace: "default", source: "local", active: false, reachable: false }]);
  });

  it("group admin: source group with the names of the admin rows", () => {
    const [a] = only([provider(9, { role: "admin", groupAccess: { workspaces: [] } })]);
    expect(a?.assignments).toEqual([{ role: "admin", place: "everywhere", source: "group", possibleGroups: ["root"], active: true, reachable: true }]);
  });

  it("service account: scope, acts for and token state; no assignments", () => {
    const boss = person(1);
    const live = service(2, { actsFor: boss.id, token: { id: "a".repeat(64), created: "2026-09-20T00:00:00Z" } });
    const old = service(3, { actsFor: id(5), token: { id: "b".repeat(64), created: "2026-01-01T00:00:00Z", used: "2026-02-01T00:00:00Z" } });
    const revoked = service(4, { token: { id: "c".repeat(64), created: "2026-09-20T00:00:00Z", revoked: "2026-09-21T00:00:00Z" } });
    const none = service(6);
    const acc = (n: number) => only([boss, live, old, revoked, none]).find((a) => a.id === id(n));
    expect(acc(2)).toMatchObject({ kind: "service", signIn: "token", assignments: [], scope: ["GET runs"], actsFor: { id: boss.id, name: boss.name }, token: "live" });
    expect(acc(3)).toMatchObject({ token: "expired", actsFor: { id: id(5), name: "deleted user" } });
    expect(acc(4)?.token).toBe("revoked");
    expect(acc(4)?.actsFor).toBeUndefined();
    expect(acc(6)?.token).toBe("revoked");
    expect(acc(2)?.email).toBeUndefined();
  });

  it("orders accounts by name then id, and assignments by place", () => {
    const a = person(2, { name: "Zed", grants: [{ role: "editor", repo: REPO }, { role: "reader", workspace: "team" }] });
    const b = person(1, { name: "Amy", role: "admin" });
    const rep = buildAccessReport([a, b], rows, look(["default"]), NOW);
    expect(rep.accounts.map((x) => x.name)).toEqual(["Amy", "Zed"]);
    expect(rep.accounts[1]?.assignments.map((x) => x.place)).toEqual(["workspace", "workspace", "repository"]);
  });
});

describe("no secret in the report", () => {
  it("leaves out the password hash, the link id and the token hash", () => {
    const users = [
      person(1, { passwordHash: "scrypt$FAKEHASH" }),
      person(2, { passwordLink: { id: "d".repeat(64), expires: "2027-01-01T00:00:00Z" } }),
      service(3, { token: { id: "e".repeat(64), created: "2026-09-20T00:00:00Z" } }),
    ];
    const rep = buildAccessReport(users, rows, look(), NOW);
    const text = JSON.stringify(rep) + accessCsvRows(rep).map((r) => r.join(",")).join("\n");
    for (const s of ["FAKEHASH", "d".repeat(64), "e".repeat(64), "passwordHash", "passwordLink"]) expect(text).not.toContain(s);
  });
});

describe("accessCsvRows", () => {
  it("has one line per assignment and one for an account without any", () => {
    const rep = buildAccessReport([
      person(1, { grants: [{ role: "reader", workspace: "team" }], handGrants: undefined }),
      service(2, { scope: ["GET runs", "GET repos"], actsFor: id(1) }),
      person(3, { role: "admin" }),
      provider(4, { groupAccess: { workspaces: [] } }),
    ], rows, look(["team"]), NOW);
    const csv = accessCsvRows(rep);
    for (const r of csv) expect(r).toHaveLength(ACCESS_CSV_HEADER.length);
    const col = (r: string[], name: string) => r[ACCESS_CSV_HEADER.indexOf(name)];
    expect(csv).toHaveLength(4);
    const svc = csv.find((r) => col(r, "kind") === "service");
    expect(col(svc ?? [], "place")).toBe("scope");
    expect(col(svc ?? [], "scope")).toBe("GET runs; GET repos");
    expect(col(svc ?? [], "acts_for")).toBe("Person 1");
    const broken = csv.find((r) => col(r, "account_id") === id(4));
    expect(col(broken ?? [], "place")).toBe("none");
    expect(csv.find((r) => col(r, "role") === "reader")).toBeDefined();
    expect(col(csv.find((r) => col(r, "role") === "reader") ?? [], "active")).toBe("yes");
  });

  it("writes the possible groups joined, and the active and reachable flags as yes or no", () => {
    const rep = buildAccessReport([provider(6, { groupAccess: { workspaces: ["team"] }, grants: [{ role: "reader", workspace: "team" }], handGrants: [{ role: "x", workspace: "default" }] })], rows, look(["team"]), NOW);
    const csv = accessCsvRows(rep);
    const g = ACCESS_CSV_HEADER.indexOf("possible_groups");
    const act = ACCESS_CSV_HEADER.indexOf("active");
    const re = ACCESS_CSV_HEADER.indexOf("reachable");
    // by workspace: default (the waiting hand grant), then team
    expect(csv.map((r) => [r[g], r[act], r[re]])).toEqual([["", "no", "no"], ["devs; ops", "yes", "yes"]]);
  });
});

describe("the export", () => {
  const report = () => buildAccessReport([person(1)], rows, look(), NOW);
  const res = () => {
    const out = { headers: {} as Record<string, string>, status: 0, body: "" };
    const r = {
      destroyed: false,
      setHeader: (k: string, v: string) => void (out.headers[k] = v),
      writeHead: (s: number, h?: Record<string, string>) => void ((out.status = s), Object.assign(out.headers, h)),
      end: (b?: string) => void (out.body += b ?? ""),
      write: (b: string) => ((out.body += b), true),
      once: () => r,
      off: () => r,
    };
    return { r: r as never, out };
  };

  it("answers 400 for an unknown key, a repeated format and another format", () => {
    for (const url of ["/x?x=1", "/x?format=csv&format=json", "/x?format=xml"]) expect(() => exportFormat({ url })).toThrow(HttpError);
    expect(exportFormat({ url: "/x" })).toBe("csv");
    expect(exportFormat({ url: "/x?format=json" })).toBe("json");
  });

  it("sends the JSON as a download", async () => {
    const { r, out } = res();
    await exportAccessReport({ read: report }, { url: "/x?format=json" }, r);
    expect(out.status).toBe(200);
    expect(out.headers["content-disposition"]).toBe('attachment; filename="access-report.json"');
    expect(JSON.parse(out.body).sources).toContain("scim");
  });

  it("sends the CSV with its header line", async () => {
    const { r, out } = res();
    await exportAccessReport({ read: report }, { url: "/x" }, r);
    expect(out.headers["content-disposition"]).toBe('attachment; filename="access-report.csv"');
    expect(out.body.split("\r\n")[0]).toBe(ACCESS_CSV_HEADER.join(","));
  });

  it("answers 500 with a fixed message and logs only fixed words when the read fails", async () => {
    const logs: string[] = [];
    const { r } = res();
    const err = await exportAccessReport({ read: () => { throw new Error("/secret/path value"); }, diagLog: (m) => logs.push(m) }, { url: "/x" }, r).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(500);
    expect((err as HttpError).message).toBe("the access report is not working; see the server log");
    expect(logs).toEqual(["access-report: unexpected Error"]);
  });
});
