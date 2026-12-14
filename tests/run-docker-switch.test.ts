// The switch "Docker for tests in run containers" (#1240): the file, the effective state of a repository, and the run's decision. Unit tests.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addRepo, getRepo, reposPath } from "../src/auth/repos.js";
import { localRepoName } from "../src/auth/local-repo.js";
import { idsOfRecord, readRunDockerAllowed, recordRunDockerOn, runDockerAllowed, runDockerPath, setRepoRunDocker } from "../src/containers/run-docker.js";

let home: string;
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "run-docker-")));
  process.env.FACTORY_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const own = (id: string) => ({ id, all: [id] });
const U1 = randomUUID();
const U2 = randomUUID();
const add = (owner: string, url: string) => addRepo(owner, { url, method: "none" }, { ownerOk: () => true });
const written = () => (JSON.parse(readFileSync(runDockerPath(), "utf8")) as { version: number; allowed: string[] });

describe("the file", () => {
  it("is off for everything when the file is missing, and a change to off does not create it", () => {
    expect(readRunDockerAllowed().size).toBe(0);
    expect(runDockerAllowed({ repo_id: "r1" })).toBe(false);
    expect(setRepoRunDocker(own("r1"), false)).toEqual({ on: false, changed: false });
    expect(existsSync(runDockerPath())).toBe(false);
  });

  it("stores a sorted list, and reports whether anything changed", () => {
    expect(setRepoRunDocker(own("b"), true)).toEqual({ on: true, changed: true });
    expect(setRepoRunDocker(own("a"), true)).toEqual({ on: true, changed: true });
    expect(setRepoRunDocker(own("a"), true)).toEqual({ on: true, changed: false });
    expect(written()).toEqual({ version: 1, allowed: ["a", "b"] });
    expect(setRepoRunDocker(own("a"), false)).toEqual({ on: false, changed: true });
    expect(written().allowed).toEqual(["b"]);
  });

  it("follows repo_id, and is off without a repository or with an unreadable file", () => {
    setRepoRunDocker(own("r1"), true);
    expect(runDockerAllowed({ repo_id: "r1" })).toBe(true);
    expect(runDockerAllowed({ repo_id: "r2" })).toBe(false);
    expect(runDockerAllowed({})).toBe(false);
    expect(runDockerAllowed(undefined)).toBe(false);
    writeFileSync(runDockerPath(), "{ not json");
    expect(runDockerAllowed({ repo_id: "r1" })).toBe(false);
  });
});

describe("a repository with several records", () => {
  it("is on when any record of the GitHub repository is allowed, and turning off removes them all", () => {
    const a = add(U1, "acme/app");
    const other = add(U1, "acme/other");
    // two accounts cannot add one repository any more, but an old install can hold two records of it: write the second one
    const file = JSON.parse(readFileSync(reposPath(), "utf8")) as { repos: { id: string; owner: string; url: string }[] };
    const b = { ...file.repos[0]!, id: randomUUID(), owner: U2 };
    writeFileSync(reposPath(), JSON.stringify({ ...file, repos: [...file.repos, b] }));
    expect(idsOfRecord(a).sort()).toEqual([a.id, b.id].sort());
    setRepoRunDocker({ id: a.id, all: idsOfRecord(a) }, true);
    expect(runDockerAllowed({ github_repo: "acme/app" })).toBe(true);
    expect(runDockerAllowed({ github_repo: "https://github.com/Acme/App.git" })).toBe(true);
    expect(runDockerAllowed({ github_repo: "acme/other" })).toBe(false);
    const allowed = readRunDockerAllowed();
    expect([a, b, other].map((r) => recordRunDockerOn(r, allowed))).toEqual([true, true, false]);
    // the other record's page turns it off for both
    setRepoRunDocker({ id: b.id, all: idsOfRecord(getRepo(b.id)!) }, false);
    expect(readRunDockerAllowed().size).toBe(0);
    expect(runDockerAllowed({ github_repo: "acme/app" })).toBe(false);
  });
});

describe("a local repository", () => {
  it("uses the record of its local name, as a local run gives it", () => {
    const dir = join(home, "..", `run-docker-local-${Date.now()}`);
    mkdirSync(dir);
    try {
      execFileSync("git", ["init", "-q", "-b", "main", dir]);
      writeFileSync(join(dir, "a.txt"), "x");
      const rec = addRepo(U1, { url: dir, method: "local" }, { ownerOk: () => true });
      const name = localRepoName(getRepo(rec.id)!);
      expect(runDockerAllowed({ github_repo: name, repo_id: "" })).toBe(false);
      setRepoRunDocker({ id: rec.id, all: idsOfRecord(rec) }, true);
      expect(runDockerAllowed({ github_repo: name })).toBe(true);
      expect(runDockerAllowed({ github_repo: "local:nothing-00000000" })).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
