import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { platformLoginsPath } from "../src/auth/platform-logins.js";
import type { RepoRecord } from "../src/auth/repos.js";
import { createRole } from "../src/auth/roles.js";
import { withAuthLock, dataHome } from "../src/auth/store.js";
import { SERVICE_EMAIL_DOMAIN, writeUsersFileLocked } from "../src/auth/users.js";
import { ConfigSchema } from "../src/config.js";
import { jiraMayApprove, jiraPersonOf } from "../src/server/jira-people.js";
import { GOOD_MS, disposePlatformAccess, usePlatformAccess, type PermissionReader } from "../src/server/platform-access.js";
import { disposeWorkspaces, supplyWorkspaces } from "../src/workspaces/list.js";

// The right to approve on a Jira ticket (#1949), on real accounts, roles and workspaces in a temporary data folder. Only the repository
// records and the GitHub permission reader are fakes.
const fake = vi.hoisted(() => ({ repos: [] as unknown[] }));
vi.mock("../src/auth/repos.js", async (orig) => ({
  ...(await orig<object>()),
  findOwnedProject: (owner: string, name: string) => (fake.repos as RepoRecord[]).find((r) => r.owner === owner && r.url.endsWith(`/${name}`)),
  getRepo: (id: string) => (fake.repos as RepoRecord[]).find((r) => r.id === id),
  listAllRepos: () => fake.repos,
}));

const ANN = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const ADM = "99999999-9999-4999-8999-999999999999";
const SVC = "33333333-3333-4333-8333-333333333333";
const REC = "aaaaaaaa-0000-4000-8000-000000000001";
const base = { status: "active" as const, created: "2026-01-01T00:00:00.000Z", lastSignIn: null };
const person = (id: string, name: string, over: Record<string, unknown> = {}) => ({ id, name, email: `${name.toLowerCase()}@example.com`, role: "user" as const, ...base, ...over });
const record = { id: REC, owner: ANN, url: "https://github.com/acme/app", method: "none", added: "2026-01-01T00:00:00.000Z" } as RepoRecord;
const config = (four = false) => ConfigSchema.parse({ protected_branches: [], approvals: { four_eyes: four } });
const target = (over: Record<string, unknown> = {}) => ({ owner: ANN, workspace: "default", repo: "acme/app", config: config(), ...over });

let home: string;
let saved: string | undefined;
const users = (list: unknown[]) => withAuthLock(() => writeUsersFileLocked({ version: 1, users: list } as never));
const supply = (list: unknown) => supplyWorkspaces({ owner: "test", plugin: "test", store: { list: () => list }, report: () => undefined });

beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "jira-may-approve-"));
  process.env.FACTORY_HOME = home;
  fake.repos = [record];
  users([person(ANN, "Ann"), person(BOB, "Bob"), person(ADM, "Adm", { role: "admin" })]);
});
afterEach(async () => {
  disposeWorkspaces("test");
  await disposePlatformAccess();
  // the closed state stays in place: switch the setting off, so a later test does not meet platform access
  usePlatformAccess({ config: () => ({ platform_access: { enabled: false } }) as never, reader: async () => "none" });
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

describe("jiraMayApprove", () => {
  it("allows an active person in the default workspace, and an admin anywhere", async () => {
    expect(await jiraMayApprove(BOB, target())).toBe(true);
    supply([{ id: "team-a", name: "A", members: [ANN] }]);
    expect(await jiraMayApprove(BOB, target({ workspace: "team-a" }))).toBe(false);
    expect(await jiraMayApprove(ADM, target({ workspace: "team-a" }))).toBe(true);
  });

  it("refuses a blocked account, a service account and an unknown one", async () => {
    users([person(ANN, "Ann"), person(BOB, "Bob", { status: "blocked" }), { ...person(SVC, "Svc"), email: `${SVC}@${SERVICE_EMAIL_DOMAIN}`, kind: "service", scope: ["GET runs"] }]);
    expect(await jiraMayApprove(BOB, target())).toBe(false);
    expect(await jiraMayApprove(SVC, target())).toBe(false);
    expect(await jiraMayApprove("44444444-4444-4444-8444-444444444444", target())).toBe(false);
  });

  it("is not in the default workspace when a workspace lists the account", async () => {
    supply([{ id: "team-a", name: "A", members: [BOB] }]);
    expect(await jiraMayApprove(BOB, target({ workspace: "team-a" }))).toBe(true);
    expect(await jiraMayApprove(BOB, target({ workspace: "default" }))).toBe(false);
  });

  it("needs the approve permission at the owner's repository", async () => {
    createRole("viewer", ["see-work"]);
    users([person(ANN, "Ann"), person(BOB, "Bob", { grants: [{ role: "viewer", repo: REC }] })]);
    expect(await jiraMayApprove(BOB, target())).toBe(false);
    createRole("deciders", ["see-work", "approve"]);
    users([person(ANN, "Ann"), person(BOB, "Bob", { grants: [{ role: "deciders", repo: REC }] })]);
    expect(await jiraMayApprove(BOB, target())).toBe(true);
  });

  it("applies the four-eyes rule to the run's owner only", async () => {
    expect(await jiraMayApprove(ANN, target({ config: config(true) }))).toBe(false);
    expect(await jiraMayApprove(BOB, target({ config: config(true) }))).toBe(true);
    expect(await jiraMayApprove(ANN, target({ config: config(false) }))).toBe(true);
  });

  it("refuses when roles.json is broken", async () => {
    writeFileSync(join(dataHome(), "roles.json"), "{ not json");
    expect(await jiraMayApprove(BOB, target())).toBe(false);
  });

  it("refuses when the workspace supplier fails, and never reads a provider account's unknown workspace as default", async () => {
    supplyWorkspaces({ owner: "test", plugin: "test", store: { list: () => { throw new Error("down"); } }, report: () => undefined });
    expect(await jiraMayApprove(BOB, target())).toBe(false);
    disposeWorkspaces("test");
    users([person(ANN, "Ann"), person(BOB, "Bob", { source: "provider", workspace: "gone" }), person(SVC, "Group", { source: "provider", groupAccess: { workspaces: ["gone", "team-a"] }, grants: [{ role: "user", workspace: "team-a" }, { role: "user", workspace: "gone" }] })]);
    supply([{ id: "team-a", name: "A", members: [] }]);
    expect(await jiraMayApprove(BOB, target())).toBe(false);
    expect(await jiraMayApprove(BOB, target({ workspace: "gone" }))).toBe(false);
    expect(await jiraMayApprove(SVC, target({ workspace: "gone" }))).toBe(false);
    // a run in team-a whose repository has no record of the owner: the grant of the workspace decides
    expect(await jiraMayApprove(SVC, target({ workspace: "team-a", repo: "other/repo" }))).toBe(true);
  });

  it("answers from one list: a supplier that fails after the first read changes nothing", async () => {
    users([person(ANN, "Ann"), person(BOB, "Bob", { source: "provider", workspace: "gone" })]);
    let reads = 0;
    supplyWorkspaces({ owner: "test", plugin: "test", store: { list: () => { if (++reads > 1) throw new Error("down"); return [{ id: "team-a", name: "A", members: [] }]; } }, report: () => undefined });
    expect(await jiraMayApprove(BOB, target({ workspace: "gone" }))).toBe(false);
    expect(reads).toBe(1);
  });
});

describe("platform access for the approver and the owner's repository", () => {
  let clock = 1_000_000;
  const link = (id: string, login: string) => writeFileSync(platformLoginsPath(), JSON.stringify({ version: 1, logins: { [id]: login }, pending: [] }));
  const use = (reader: PermissionReader) => usePlatformAccess({ config: () => ({ platform_access: { enabled: true } }) as never, reader, now: () => clock, log: () => undefined });
  beforeEach(() => {
    clock = 1_000_000;
    link(BOB, "bob-gh");
  });

  it("reads the entry of the approver and his login for the owner's record, again when it is stale, and needs write", async () => {
    const reader = vi.fn(async () => "write");
    use(reader);
    expect(await jiraMayApprove(BOB, target())).toBe(true);
    expect(reader).toHaveBeenCalledTimes(1);
    expect(reader.mock.calls[0]![0]).toMatchObject({ id: REC, owner: ANN });
    expect(reader.mock.calls[0]![2]).toBe("bob-gh");
    expect(await jiraMayApprove(BOB, target())).toBe(true);
    expect(reader).toHaveBeenCalledTimes(1);
    clock += GOOD_MS + 1;
    expect(await jiraMayApprove(BOB, target())).toBe(true);
    expect(reader).toHaveBeenCalledTimes(2);
  });

  it("refuses a login that may only read, one that is not linked, and a failed read", async () => {
    use(async () => "read");
    expect(await jiraMayApprove(BOB, target())).toBe(false);
    await disposePlatformAccess();
    use(async () => { throw new Error("gh failed"); });
    expect(await jiraMayApprove(BOB, target())).toBe(false);
    await disposePlatformAccess();
    use(async () => "write");
    expect(await jiraMayApprove(ANN, target())).toBe(false); // no link for Ann
  });
});

describe("jiraPersonOf", () => {
  it("gives a mapped active person a right check, and nothing for a blocked one", async () => {
    users([person(ANN, "Ann", { jiraAccountId: "acct-ann" }), person(BOB, "Bob", { jiraAccountId: "acct-bob", status: "blocked" })]);
    const ann = jiraPersonOf("acct-ann")!;
    expect(ann.userId).toBe(ANN);
    expect(await jiraMayApprove(ANN, target({ owner: BOB }))).toBe(true);
    expect(await ann.mayApprove(target({ owner: BOB }))).toBe(true);
    expect(jiraPersonOf("acct-bob")).toBeUndefined();
    expect(jiraPersonOf("acct-nobody")).toBeUndefined();
  });
});
