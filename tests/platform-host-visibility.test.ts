// Run visibility and the resume gate on a repository of a plugin platform host (#2008): a github.com namesake never decides.
import { readFileSync, rmSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addRepo, setRepoWorkspace } from "../src/auth/repos.js";
import { createUser, getUser, usersPath, type User } from "../src/auth/users.js";
import { ConfigSchema } from "../src/config.js";
import { PLATFORM_HOST_MISMATCH } from "../src/engine/repo-access.js";
import type { RunSummary } from "../src/engine/state.js";
import { platformLoginsPath } from "../src/auth/platform-logins.js";
import type { Rule } from "../src/server/permissions.js";
import { placesOfName, placesOfRun } from "../src/server/access-scope.js";
import { checkResume } from "../src/server/api-runs.js";
import { checkGrants } from "../src/server/role-check.js";
import { disposePlatformAccess, usePlatformAccess } from "../src/server/platform-access.js";
import type { ApiContext } from "../src/server/server.js";
import { runInScope } from "../src/server/workspace-scope.js";
import { gateRun, PLATFORM_UNCHECKED_MESSAGE } from "../src/run-gate.js";
import { disposeWorkspaces, supplyWorkspaces } from "../src/workspaces/list.js";
import { fakeKeychain } from "./helpers/keychain.js";
import { TEST_PASSWORD } from "./helpers/session.js";

const HOST = "gitlab.example.com";
const OK = { ownerOk: () => true };
const hostedConfig = ConfigSchema.parse({
  protected_branches: [],
  code_platform: { repositories: { "acme/app": "gitlab" } },
  code_platform_hosts: [{ platform: "gitlab", host: HOST }],
});

let home: string;
let saved: string | undefined;
let kc: ReturnType<typeof fakeKeychain>;
beforeEach(() => {
  kc = fakeKeychain();
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "platform-host-visibility-"));
  process.env.FACTORY_HOME = home;
  supplyWorkspaces({
    owner: "test",
    plugin: "test",
    store: { list: () => [{ id: "team-a", name: "A", members: [] }, { id: "team-b", name: "B", members: [] }] },
    report: () => {},
  });
});
afterEach(() => {
  disposeWorkspaces("test");
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
  kc.remove();
});

/**
 * Makes the account a group-managed one (#1705): a provider account with no password, whose access is the given grants and no
 * built-in fallback. Returns the account as it now reads.
 */
function groupManaged(userId: string, grants: unknown[]): User {
  const file = JSON.parse(readFileSync(usersPath(), "utf8")) as { users: { id: string; source?: string; passwordHash?: string; groupAccess?: unknown; grants?: unknown }[] };
  const entry = file.users.find((u) => u.id === userId);
  if (!entry) throw new Error("the test account is missing");
  entry.source = "provider";
  delete entry.passwordHash;
  entry.groupAccess = { workspaces: ["default"] };
  entry.grants = grants;
  writeFileSync(usersPath(), JSON.stringify(file));
  const user = getUser(userId);
  if (!user) throw new Error("the test account cannot be read");
  return user;
}

/** config.yaml of this test's home: the hosted setting, or none (GitHub only). */
const storeConfig = (hosted: boolean) => {
  const path = join(home, "config.yaml");
  if (hosted) writeFileSync(path, `code_platform:\n  repositories:\n    acme/app: gitlab\ncode_platform_hosts:\n  - {platform: gitlab, host: ${HOST}}\n`);
  else rmSync(path, { force: true });
};

describe("a github.com namesake next to the platform record, from the stored config (#2008, S1, F3)", () => {
  it("the permission target of a run is the platform record's, and the namesake's only on GitHub", async () => {
    const ann = await createUser({ name: "Ann", email: "ann@example.com", password: TEST_PASSWORD, role: "user" });
    const gh = addRepo(ann.id, { url: "https://github.com/acme/app", method: "https-token", username: "ann", token: "fake-namesake-token-1" }, OK);
    const pl = addRepo(ann.id, { url: `https://${HOST}/acme/app`, method: "https-token", username: "ann", token: "fake-platform-token-1" }, OK);
    setRepoWorkspace(gh.id, { workspace: "team-a" }, () => true);
    setRepoWorkspace(pl.id, { workspace: "team-b" }, () => true);

    storeConfig(true);
    expect(placesOfName("acme/app", ann.id)).toEqual([{ workspace: "team-b", repo: pl.id }]);
    expect(placesOfRun({ githubRepo: "acme/app", owner: ann.id, workspace: "team-a" })).toEqual([{ workspace: "team-b", repo: pl.id }]);

    storeConfig(false);
    expect(placesOfName("acme/app", ann.id)).toEqual([{ workspace: "team-a", repo: gh.id }]);
  });
});

describe("run visibility of a group-managed account with a grant on the platform repository (#2008, F2)", () => {
  it("sees the run through its repository grant, the record being on the platform host", async () => {
    const ann = await createUser({ name: "Ann", email: "ann@example.com", password: TEST_PASSWORD, role: "user" });
    const pl = addRepo(ann.id, { url: `https://${HOST}/acme/app`, method: "https-token", username: "ann", token: "fake-platform-token-1" }, OK);
    // a group-managed account: its access is the workspaces of its groups and the repository grants it holds
    groupManaged(ann.id, [{ role: "reviewer", repo: pl.id }]);
    storeConfig(true);
    const ctx = {
      scheduler: { workspaceOf: () => "default", ownerOf: () => ann.id, repoOf: () => "acme/app", slimOf: () => undefined },
      config: () => hostedConfig,
    } as unknown as ApiContext;
    expect(runInScope(ctx, { id: ann.id, role: "user" }, "run-1")).toBe(true);
  });
});

describe("role grants of a run on a platform host decide by the hosted record (#2008, C3)", () => {
  const rule = { scope: "run", permission: "see-work", method: "GET", path: "runs/:id" } as unknown as Rule;
  const ctx = { scheduler: { workspaceOf: () => "default", repoOf: () => "acme/app" }, diagLog: () => {} } as unknown as ApiContext;

  it("a role grant on the github.com namesake does not authorize the hosted run; a grant on the hosted record does", async () => {
    const ann = await createUser({ name: "Ann", email: "ann@example.com", password: TEST_PASSWORD, role: "user" });
    const gh = addRepo(ann.id, { url: "https://github.com/acme/app", method: "https-token", username: "ann", token: "fake-namesake-token-1" }, OK);
    const pl = addRepo(ann.id, { url: `https://${HOST}/acme/app`, method: "https-token", username: "ann", token: "fake-platform-token-1" }, OK);
    storeConfig(true);
    // group-managed accounts have no built-in fallback: only the grant on the record that decides the run counts
    const onNamesake = groupManaged(ann.id, [{ role: "user", repo: gh.id }]);
    storeConfig(true);
    expect(() => checkGrants(ctx, onNamesake, rule, ["runs", "run-1"])).toThrow();
    const onHosted = groupManaged(ann.id, [{ role: "user", repo: pl.id }]);
    expect(() => checkGrants(ctx, onHosted, rule, ["runs", "run-1"])).not.toThrow();
  });
});

describe("platform access of a run on a platform host, with the access setting on (#2008, C4)", () => {
  afterEach(async () => {
    await disposePlatformAccess();
  });

  it("a hosted-only owner keeps the run in scope, and a github.com namesake is not asked", async () => {
    const ann = await createUser({ name: "Ann", email: "ann@example.com", password: TEST_PASSWORD, role: "user" });
    addRepo(ann.id, { url: `https://${HOST}/acme/app`, method: "https-token", username: "ann", token: "fake-platform-token-1" }, OK);
    writeFileSync(platformLoginsPath(), JSON.stringify({ version: 1, logins: { [ann.id]: "ann-gh" }, pending: [] }));
    storeConfig(true);
    const asked: string[] = [];
    usePlatformAccess({
      config: () => ({ platform_access: { enabled: true } }) as never,
      reader: async (_rec, repo) => (asked.push(String(repo)), "none"),
    });
    const ctx = { scheduler: { ownerOf: () => ann.id, workspaceOf: () => "default", repoOf: () => "acme/app" } } as unknown as ApiContext;
    expect(runInScope(ctx, { id: ann.id, role: "user" }, "run-1")).toBe(true);
    expect(asked).toEqual([]);
  });
});

describe("resume and approve of a hosted run whose github_host names another host (#2008, C5)", () => {
  it.each(["resume", "approve"] as const)("%s is refused with the mismatch text, before the gate reads anything", async (action) => {
    const admin = await createUser({ name: "Admin", email: "admin@example.com", password: TEST_PASSWORD, role: "admin" });
    const run = {
      runId: "run-1",
      status: "waiting",
      owner: "11111111-1111-4111-8111-111111111111",
      source: "ui",
      flow: "gated",
      repo: home,
      vars: { github_repo: "acme/app", issue: "7", github_host: "other.example.com" },
    } as unknown as RunSummary;
    const ctx = {
      scheduler: { get: () => run, inRunsArchive: () => false, isQueued: () => false, heldBy: () => undefined, ownerOf: () => run.owner },
      config: () => hostedConfig,
    } as unknown as ApiContext;
    const before = JSON.stringify(run);
    let reads = 0;
    const gate: typeof gateRun = (r, c) => gateRun(r, c, { read: async () => (reads++, "open" as const) });
    await expect(checkResume(ctx, admin, "run-1", action, {}, gate)).rejects.toMatchObject({ status: 409, message: PLATFORM_HOST_MISMATCH });
    expect(reads).toBe(0);
    expect(JSON.stringify(run)).toBe(before);
  });

  it("with the configured host, the gate still refuses the hosted run with its own message and reads nothing", async () => {
    const admin = await createUser({ name: "Admin", email: "admin@example.com", password: TEST_PASSWORD, role: "admin" });
    const run = {
      runId: "run-2",
      status: "waiting",
      owner: "11111111-1111-4111-8111-111111111111",
      source: "ui",
      flow: "gated",
      repo: home,
      vars: { github_repo: "acme/app", issue: "7", github_host: HOST },
    } as unknown as RunSummary;
    const ctx = {
      scheduler: { get: () => run, inRunsArchive: () => false, isQueued: () => false, heldBy: () => undefined, ownerOf: () => run.owner },
      config: () => hostedConfig,
    } as unknown as ApiContext;
    let reads = 0;
    const gate: typeof gateRun = (r, c) => gateRun(r, c, { read: async () => (reads++, "open" as const) });
    await expect(checkResume(ctx, admin, "run-2", "resume", {}, gate)).rejects.toMatchObject({ status: 409, message: PLATFORM_UNCHECKED_MESSAGE });
    expect(reads).toBe(0);
  });
});
