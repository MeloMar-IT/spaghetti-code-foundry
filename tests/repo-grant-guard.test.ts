import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRole, setGrants } from "../src/auth/roles.js";
import { addRepo, getRepo, removeGithubRepo, removeRepo } from "../src/auth/repos.js";
import { authLockHeld, withAuthLock } from "../src/auth/store.js";
import { writeUsersFileLocked } from "../src/auth/users.js";
import { refuseWhileGranted } from "../src/server/api-repos.js";
import { HttpError } from "../src/server/http.js";

// The real repository store, the real account store and the real lock, on a temporary folder: no fakes.
const ANN = "11111111-1111-4111-8111-111111111111";

let home: string;
let saved: string | undefined;
let repoId: string;
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "repo-guard-"));
  process.env.FACTORY_HOME = home;
  const ann = { id: ANN, name: "Ann", email: "ann@example.com", role: "user" as const, status: "active" as const, created: "2026-01-01T00:00:00.000Z", lastSignIn: null };
  withAuthLock(() => writeUsersFileLocked({ version: 1, users: [ann] }));
  repoId = addRepo(ANN, { url: "acme/app", method: "none" }).id;
  createRole("keeper", ["see-work", "manage-repos"]);
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const status = (fn: () => unknown): number | "ok" => {
  try {
    fn();
  } catch (e) {
    return e instanceof HttpError ? e.status : 0;
  }
  return "ok";
};

describe("removing a repository that a role is granted for", () => {
  it("runs the check inside the lock that a grant is saved under, before anything is removed", () => {
    let held: boolean | undefined;
    expect(status(() => removeRepo(ANN, repoId, () => { held = authLockHeld(); throw new HttpError(409, "stop"); }))).toBe(409);
    expect(held).toBe(true);
    expect(getRepo(repoId)?.id).toBe(repoId); // a check that throws leaves the record
  });

  it("refuses by id and by name while a grant names the record, and removes it once the grant is gone", () => {
    setGrants(ANN, [{ role: "keeper", repo: repoId }]);
    expect(status(() => removeRepo(ANN, repoId, refuseWhileGranted))).toBe(409);
    expect(status(() => removeGithubRepo(ANN, "acme/app", refuseWhileGranted))).toBe(409);
    expect(getRepo(repoId)?.id).toBe(repoId);
    setGrants(ANN, []);
    expect(status(() => removeRepo(ANN, repoId, refuseWhileGranted))).toBe("ok");
    expect(getRepo(repoId)).toBeUndefined();
  });

  it("does not let a grant be saved for a record that is already removed", () => {
    expect(status(() => removeRepo(ANN, repoId, refuseWhileGranted))).toBe("ok");
    expect(() => setGrants(ANN, [{ role: "keeper", repo: repoId }])).toThrowError(/no such repository/);
  });
});
