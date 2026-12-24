import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import {
  GroupRoleListSchema, GroupRoleSchema, MAX_GROUP_GRANTS, accessFromGroups, groupGrantsText, type GroupLookups, type GroupRole,
} from "../src/auth/group-roles.js";
import { MAX_GRANTS } from "../src/auth/roles.js";

const REPO_ID = "55555555-5555-4555-8555-555555555555";

const look = (over: Partial<GroupLookups> = {}): GroupLookups => ({
  knownWorkspace: (id) => ["default", "team-a", "team-b"].includes(id),
  knownRole: (name) => ["user", "reader"].includes(name),
  ownRepo: (name) => (name === "acme/app" ? { id: REPO_ID, workspace: "team-a" } : undefined),
  ...over,
});

describe("group role rows", () => {
  it("accepts a workspace row, a repository row and an admin row", () => {
    const rows = [
      { group: "devs", role: "reader", workspace: "team-a" },
      { group: "devs", role: "user", repo: "acme/app" },
      { group: "ops", role: "admin" },
    ];
    expect(GroupRoleListSchema.safeParse(rows).success).toBe(true);
  });

  it.each([
    ["two places", { group: "g", role: "user", workspace: "team-a", repo: "acme/app" }],
    ["no place", { group: "g", role: "user" }],
    ["admin with a place", { group: "g", role: "admin", workspace: "team-a" }],
    ["a bad role", { group: "g", role: "Bad Role", workspace: "team-a" }],
    ["a bad workspace", { group: "g", role: "user", workspace: "Team A" }],
    ["a bad repo", { group: "g", role: "user", repo: "no-slash" }],
    ["an upper-case repo", { group: "g", role: "user", repo: "Acme/App" }],
    ["a control character in the group", { group: "a\u0007b", role: "user", workspace: "team-a" }],
    ["an untrimmed group", { group: " g", role: "user", workspace: "team-a" }],
    ["an empty group", { group: "", role: "user", workspace: "team-a" }],
    ["an unknown key", { group: "g", role: "user", workspace: "team-a", extra: 1 }],
  ])("refuses a row with %s", (_name, row) => {
    expect(GroupRoleSchema.safeParse(row).success).toBe(false);
  });

  it("refuses a duplicate row and more than 200 rows", () => {
    const row = { group: "g", role: "user", workspace: "team-a" };
    expect(GroupRoleListSchema.safeParse([row, { ...row }]).success).toBe(false);
    const many = Array.from({ length: 201 }, (_, i) => ({ group: `g${i}`, role: "user", workspace: "team-a" }));
    expect(GroupRoleListSchema.safeParse(many).success).toBe(false);
    expect(GroupRoleListSchema.safeParse(many.slice(0, 200)).success).toBe(true);
  });

  it("is part of the settings, empty by default, and checked on parse", () => {
    expect(ConfigSchema.parse({}).identity.group_roles).toEqual([]);
    expect(ConfigSchema.safeParse({ identity: { group_roles: [{ group: "g", role: "user" }] } }).success).toBe(false);
  });

  it("keeps its grant limit equal to the one of roles.ts", () => {
    expect(MAX_GROUP_GRANTS).toBe(MAX_GRANTS);
  });
});

describe("accessFromGroups", () => {
  const rows: GroupRole[] = [
    { group: "a", role: "reader", workspace: "team-a" },
    { group: "b", role: "user", workspace: "team-b" },
    { group: "c", role: "user", repo: "acme/app" },
    { group: "root", role: "admin" },
  ];

  it("gives grants and workspaces in the order of the rows", () => {
    const r = accessFromGroups(["b", "a"], rows, look());
    expect(r).toEqual({
      kind: "ok",
      role: "user",
      grants: [{ role: "reader", workspace: "team-a" }, { role: "user", workspace: "team-b" }],
      workspaces: ["team-a", "team-b"],
    });
  });

  it("gives nothing for an unknown group or an empty list", () => {
    expect(accessFromGroups(["zzz"], rows, look())).toEqual({ kind: "none" });
    expect(accessFromGroups([], rows, look())).toEqual({ kind: "none" });
  });

  it("skips an unknown workspace and an unknown custom role", () => {
    const odd: GroupRole[] = [
      { group: "a", role: "reader", workspace: "nowhere" },
      { group: "a", role: "ghost", workspace: "team-a" },
    ];
    expect(accessFromGroups(["a"], odd, look())).toEqual({ kind: "none" });
    expect(accessFromGroups(["a"], [...odd, { group: "a", role: "user", workspace: "team-b" }], look())).toMatchObject({ kind: "ok", workspaces: ["team-b"] });
  });

  it("gives a repository row only when the person has that repository", () => {
    expect(accessFromGroups(["c"], rows, look({ ownRepo: () => undefined }))).toEqual({ kind: "none" });
    expect(accessFromGroups(["c"], rows, look())).toEqual({ kind: "ok", role: "user", grants: [{ role: "user", repo: REPO_ID }], workspaces: ["team-a"] });
    expect(accessFromGroups(["c"], rows, look({ ownRepo: () => ({ id: REPO_ID, workspace: "nowhere" }) }))).toEqual({ kind: "none" });
  });

  it("lets an admin row win over the others", () => {
    expect(accessFromGroups(["a", "root"], rows, look())).toEqual({ kind: "ok", role: "admin", grants: [], workspaces: [] });
  });

  it("merges the same grant given by two groups", () => {
    const two: GroupRole[] = [
      { group: "a", role: "user", workspace: "team-a" },
      { group: "b", role: "user", workspace: "team-a" },
    ];
    expect(accessFromGroups(["a", "b"], two, look())).toMatchObject({ grants: [{ role: "user", workspace: "team-a" }] });
  });

  it("refuses more than 20 grants", () => {
    const ids = Array.from({ length: 21 }, (_, i) => `ws-${i}`);
    const many: GroupRole[] = ids.map((w) => ({ group: "g", role: "user", workspace: w }));
    expect(accessFromGroups(["g"], many, look({ knownWorkspace: () => true }))).toEqual({ kind: "too-many" });
  });

  it("lets a failing lookup throw to the caller", () => {
    const broken = look({ knownRole: () => { throw new Error("roles.json is broken"); } });
    expect(() => accessFromGroups(["a"], rows, broken)).toThrow("roles.json is broken");
  });

  it("writes the grants as text without any group name", () => {
    expect(groupGrantsText([{ role: "reader", workspace: "team-a" }, { role: "user", repo: REPO_ID }])).toBe(`reader@workspace:team-a, user@repo:${REPO_ID}`);
    expect(groupGrantsText([])).toBe("none");
  });
});
