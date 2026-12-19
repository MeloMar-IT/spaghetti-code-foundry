// test-budget: about 15 s on a quiet machine: the rollback cases start tools/repo-mirror (and the version before #1394) as real processes, one pair per case; the git repositories are built once per file and copied per case
// A cleanup of a cut-off mirror clone that stops halfway (#1456): the decisions in process, and tools/repo-mirror (also the
// version from before #1394, after a rollback) run on hand-built folders. A stop is a folder that cannot be written.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CUT_OFF_FILE, CUT_OFF_MARK, cleanupStarted, cleanupVerdict, emptyFolder, emptyUnrecorded, markCleanup, sameVolume, readRecord, recordOf, writeCleanupRecord } from "../tools/repo-mirror-names.mjs";

const TOOL = resolve("tools/repo-mirror");
const OLD_TOOL = resolve("tests/fixtures/repo-mirror-before-1394/repo-mirror");
const ID = "0123456789abcdef0123456789abcdef";
const OTHER_ID = "f".repeat(32);
const URL = "https://github.com/acme/app";
const PLACEHOLDER = "https://example.invalid/placeholder.git";
const REMOVED = "MIRROR: a clone that was cut off is removed";

let tmp: string;
let ws: string;
let fixtures: string;
let plainTemplate: string;
let linkTemplate: string;
const locked: string[] = [];

/** A repository with one commit, built once per file; each case copies it (see checkout). */
const gitIn = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" });

function makeTemplate(name: string, add: (dir: string) => void): string {
  const dir = join(fixtures, name);
  mkdirSync(dir);
  gitIn(dir, "init", "-q");
  writeFileSync(join(dir, "a.txt"), "x");
  add(dir);
  gitIn(dir, "add", "-A");
  gitIn(dir, "commit", "-q", "-m", "one");
  gitIn(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  gitIn(dir, "config", "remote.origin.url", PLACEHOLDER);
  return dir;
}

beforeAll(() => {
  fixtures = realpathSync(mkdtempSync(join(tmpdir(), "mirror-fixtures-")));
  plainTemplate = makeTemplate("plain", () => {});
  // a committed marker that is a link to ../outside.txt, which is outside the workspace (tmp/ws) in every case
  linkTemplate = makeTemplate("linked", (dir) => symlinkSync("../outside.txt", join(dir, CUT_OFF_FILE)));
});
afterAll(() => {
  rmSync(fixtures, { recursive: true, force: true });
});

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "mirror-cleanup-")));
  ws = join(tmp, "ws");
  mkdirSync(ws);
});
afterEach(() => {
  for (const p of locked.splice(0)) if (existsSync(p)) chmodSync(p, 0o755);
  rmSync(tmp, { recursive: true, force: true });
});

/** Makes a folder read-only, so that nothing in it can be made or removed; afterEach gives it back. */
const lock = (path: string) => {
  chmodSync(path, 0o555);
  locked.push(path);
};
const unlock = (path: string) => chmodSync(path, 0o755);
const list = (path: string) => readdirSync(path).sort((a, b) => a.localeCompare(b));
const put = (path: string, text = "x") => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const isLink = (path: string) => lstatSync(path).isSymbolicLink();

/** A file outside the workspace that nothing may change. */
const outside = () => {
  const file = join(tmp, "outside.txt");
  put(file, "keep");
  return file;
};

const home = () => join(tmp, "scf");
const idDir = (id = ID) => join(home(), "mirrors", "acme", "app", id);
/** A checkout of the template with origin set to `origin` (by default the mirror folder, as a cut-off clone has it). No git runs. */
const checkout = (origin = join(idDir(), "repo.git"), template = plainTemplate) => {
  cpSync(template, ws, { recursive: true, verbatimSymlinks: true });
  const config = join(ws, ".git", "config");
  writeFileSync(config, readFileSync(config, "utf8").replace(PLACEHOLDER, origin));
};

describe("emptyFolder", () => {
  it("removes everything, both markers included", () => {
    for (const f of [".git/config", `.git/${CUT_OFF_MARK}`, ".git/HEAD", CUT_OFF_FILE, "a.txt"]) put(join(ws, f));
    emptyFolder(ws);
    expect(list(ws)).toEqual([]);
  });

  it("keeps the outer marker when it stops before .git is removed, and a second run finishes", () => {
    for (const f of [".git/config", `.git/${CUT_OFF_MARK}`, CUT_OFF_FILE]) put(join(ws, f));
    lock(ws);
    emptyFolder(ws);
    expect(list(ws)).toEqual([".git", CUT_OFF_FILE]);
    expect(list(join(ws, ".git"))).toEqual([]);
    expect(cleanupStarted(ws)).toBe(true);
    unlock(ws);
    emptyFolder(ws);
    expect(list(ws)).toEqual([]);
  });

  it("removes a .git that is a link as a link", () => {
    const other = join(tmp, "other");
    put(join(other, "config"), "keep");
    symlinkSync(other, join(ws, ".git"));
    emptyFolder(ws);
    expect(list(ws)).toEqual([]);
    expect(list(other)).toEqual(["config"]);
  });
});

describe("sameVolume", () => {
  // a fake lstat: the volume of each path
  const volumes = (devs: Record<string, number>) => (p: string) => ({ dev: devs[p] }) as unknown as ReturnType<typeof lstatSync>;

  it("is false when the folder is on another volume than its parent (a rename cannot cross it)", () => {
    expect(sameVolume("/mnt/ws", "/mnt", volumes({ "/mnt/ws": 2, "/mnt": 1 }))).toBe(false);
  });

  it("is true when both are on the same volume", () => {
    expect(sameVolume("/a/ws", "/a", volumes({ "/a/ws": 1, "/a": 1 }))).toBe(true);
  });
});

describe("emptyUnrecorded", () => {
  const fill = (...more: string[]) => {
    for (const f of [".git/config", ".git/HEAD", `.git/${CUT_OFF_MARK}`, ...more]) put(join(ws, f));
  };
  const gitKept = () => {
    for (const f of ["config", "HEAD", CUT_OFF_MARK]) expect(existsSync(join(ws, ".git", f)), f).toBe(true);
  };

  it("removes everything, .git included, and leaves nothing new next to the folder", () => {
    fill(CUT_OFF_FILE, "a.txt", "sub/f");
    emptyUnrecorded(ws);
    expect(list(ws)).toEqual([]);
    expect(list(tmp)).toEqual(["ws"]);
  });

  it("leaves what was next to the folder alone, also with a similar name", () => {
    fill();
    const target = outside();
    put(join(tmp, "ws.scf-cut-off-git", "keep"), "keep");
    put(join(tmp, "ws.scf-cut-off-x"), "keep");
    symlinkSync(target, join(tmp, "ws.scf-cut-off-link"));
    const before = list(tmp);
    emptyUnrecorded(ws);
    expect(list(ws)).toEqual([]);
    expect(list(tmp)).toEqual(before);
    for (const f of ["ws.scf-cut-off-git/keep", "ws.scf-cut-off-x", "ws.scf-cut-off-link"]) expect(readFileSync(join(tmp, f), "utf8")).toBe("keep");
    expect(isLink(join(tmp, "ws.scf-cut-off-link"))).toBe(true);
  });

  it.each<[string, () => void]>([
    ["only the outer marker", () => put(join(ws, CUT_OFF_FILE))],
    ["an empty .git", () => mkdirSync(join(ws, ".git"))],
    ["a .git file", () => put(join(ws, ".git"))],
  ])("empties a folder with %s", (_name, make) => {
    make();
    emptyUnrecorded(ws);
    expect(list(ws)).toEqual([]);
    expect(list(tmp)).toEqual(["ws"]);
  });

  it("removes a .git that is a link as a link", () => {
    const other = join(tmp, "other");
    put(join(other, "config"), "keep");
    symlinkSync(other, join(ws, ".git"));
    emptyUnrecorded(ws);
    expect(list(ws)).toEqual([]);
    expect(list(other)).toEqual(["config"]);
  });

  it("keeps .git whole when a working file cannot be removed", () => {
    fill(CUT_OFF_FILE, "sub/f");
    lock(join(ws, "sub"));
    emptyUnrecorded(ws);
    gitKept();
    expect(list(tmp)).toEqual(["ws"]);
  });

  it("keeps .git whole when the parent folder cannot be written", () => {
    fill(CUT_OFF_FILE, "a.txt");
    lock(tmp);
    emptyUnrecorded(ws);
    gitKept();
    expect(list(ws)).toEqual([".git", CUT_OFF_FILE]);
  });
});

describe("cleanupStarted", () => {
  it.each<[string, () => void]>([
    ["only the marker", () => put(join(ws, CUT_OFF_FILE), "")],
    ["only an empty .git", () => mkdirSync(join(ws, ".git"))],
    ["the marker in .git, with other files", () => { put(join(ws, ".git", CUT_OFF_MARK)); put(join(ws, "a.txt")); }],
  ])("is true for %s", (_name, make) => {
    make();
    expect(cleanupStarted(ws)).toBe(true);
  });

  it.each<[string, () => void]>([
    ["an empty folder", () => {}],
    ["a .git that holds something", () => put(join(ws, ".git", "HEAD"))],
    ["the marker next to a .git that holds something", () => { put(join(ws, ".git", "HEAD")); put(join(ws, CUT_OFF_FILE)); }],
    ["the marker next to other files", () => { put(join(ws, CUT_OFF_FILE)); put(join(ws, "a.txt")); }],
    ["an empty .git next to other files", () => { mkdirSync(join(ws, ".git")); put(join(ws, "a.txt")); }],
    ["a .git file", () => { put(join(ws, ".git")); put(join(ws, CUT_OFF_FILE)); }],
    ["a marker that is a link", () => symlinkSync(outside(), join(ws, CUT_OFF_FILE))],
    ["a marker that is a folder", () => mkdirSync(join(ws, CUT_OFF_FILE))],
    ["a missing folder", () => rmSync(ws, { recursive: true })],
  ])("is false for %s", (_name, make) => {
    make();
    expect(cleanupStarted(ws)).toBe(false);
  });
});

describe("markCleanup", () => {
  it("writes both markers when .git is a folder, and only the outer one without .git", () => {
    markCleanup(ws);
    expect(list(ws)).toEqual([CUT_OFF_FILE]);
    mkdirSync(join(ws, ".git"));
    markCleanup(ws);
    expect(list(join(ws, ".git"))).toEqual([CUT_OFF_MARK]);
  });

  it("does not truncate a marker that is there", () => {
    put(join(ws, CUT_OFF_FILE), "mine");
    markCleanup(ws);
    expect(readFileSync(join(ws, CUT_OFF_FILE), "utf8")).toBe("mine");
  });

  it("replaces a link and leaves its target alone", () => {
    const target = outside();
    symlinkSync(target, join(ws, CUT_OFF_FILE));
    markCleanup(ws);
    expect(isLink(join(ws, CUT_OFF_FILE))).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("keep");
  });
});

describe("writeCleanupRecord", () => {
  const repo = `/data/mirrors/acme/app/${ID}/repo.git`;

  it("makes the folder and writes a record that every version reads", () => {
    const dir = join(tmp, "a", "b");
    const path = writeCleanupRecord(dir, ws, repo, URL);
    expect(path).toBe(recordOf(dir, ws));
    const record = readRecord(readFileSync(path, "utf8"));
    expect(record).toEqual({ repo, url: URL });
    expect(list(dir)).toEqual([path.slice(dir.length + 1)]);
    expect(cleanupVerdict({ record, hasConfig: false })).toBe("unfinished");
    expect(cleanupVerdict({ record, hasConfig: true, origin: repo })).toBe("unfinished");
  });

  it("throws when the record cannot be written", () => {
    put(join(tmp, "file"));
    expect(() => writeCleanupRecord(join(tmp, "file", "id"), ws, repo, URL)).toThrow("the clone record could not be written");
  });

  it("throws when the rename fails, and leaves no temporary file", () => {
    const dir = join(tmp, "id");
    mkdirSync(recordOf(dir, ws), { recursive: true });
    put(join(recordOf(dir, ws), "x"));
    expect(() => writeCleanupRecord(dir, ws, repo, URL)).toThrow("the clone record could not be written");
    expect(list(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});

// ── the tool (real processes: few cases, the ones that need a real folder and a real run) ───────────────────────────

const recover = (mirrorId: string, tool = TOOL) =>
  spawnSync("node", [tool, "recover", ws], {
    encoding: "utf8",
    env: { ...process.env, SCF_HOME: home(), FACTORY_HOME: "", FACTORY_LOCAL_REPO_DIR: "", FACTORY_REPO_URL: URL, FACTORY_MIRROR_ID: mirrorId, FACTORY_VAR_GITHUB_REPO: "acme/app" },
  });

describe("repo-mirror recover without a mirror id", () => {
  it.each<[string, () => void]>([
    ["only the marker", () => put(join(ws, CUT_OFF_FILE), "")],
    ["only an empty .git", () => mkdirSync(join(ws, ".git"))],
    ["a cleanup whose config is gone", () => { put(join(ws, ".git", CUT_OFF_MARK)); put(join(ws, "a.txt")); }],
  ])("empties a folder with %s", (_name, make) => {
    make();
    const r = recover("");
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain(REMOVED);
    expect(list(ws)).toEqual([]);
    expect(list(tmp)).toEqual(["ws"]);
  });

  it("leaves other files next to the marker alone", () => {
    put(join(ws, "a.txt"));
    put(join(ws, CUT_OFF_FILE));
    const r = recover("");
    expect(r.status, r.stderr).toBe(0);
    expect(list(ws)).toEqual([CUT_OFF_FILE, "a.txt"]);
  });

  it("leaves a normal checkout that holds the marker alone", () => {
    checkout(URL);
    put(join(ws, CUT_OFF_FILE));
    const r = recover("");
    expect(r.status, r.stderr).toBe(0);
    expect(list(ws)).toEqual([".git", CUT_OFF_FILE, "a.txt"]);
  });

  // the marker is the only file beside .git, but .git has no marker of its own: this is not a cleanup
  it.each<[string, () => void]>([
    ["a local deletion", () => {}],
    ["an unpushed commit", () => gitIn(ws, "commit", "-q", "-a", "-m", "two")],
  ])("keeps a mirror checkout with %s when only the outer marker is beside .git", (_name, work) => {
    checkout();
    rmSync(join(ws, "a.txt"));
    work();
    put(join(ws, CUT_OFF_FILE), "");
    const r = recover("");
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain("left as it is");
    expect(list(ws)).toEqual([".git", CUT_OFF_FILE]);
    expect(existsSync(join(ws, ".git", "config"))).toBe(true);
  });

  it("leaves a folder with only a linked marker alone", () => {
    const target = outside();
    symlinkSync(target, join(ws, CUT_OFF_FILE));
    const r = recover("");
    expect(r.status, r.stderr).toBe(0);
    expect(isLink(join(ws, CUT_OFF_FILE))).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("keep");
  });

  it("empties a cut-off checkout with a committed link as marker, and does not write through it", () => {
    const target = outside();
    checkout(join(idDir(), "repo.git"), linkTemplate);
    const r = recover("");
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain(REMOVED);
    expect(list(ws)).toEqual([]);
    expect(readFileSync(target, "utf8")).toBe("keep");
  });

  it("finishes a cleanup that stopped between the two markers", () => {
    checkout();
    lock(ws); // .git can be written, the folder cannot
    const first = recover("");
    expect(first.status, first.stdout).toBe(1);
    expect(existsSync(join(ws, ".git", CUT_OFF_MARK))).toBe(true);
    expect(list(ws)).toEqual([".git", "a.txt"]);
    unlock(ws);
    const second = recover("");
    expect(second.status, second.stdout + second.stderr).toBe(0);
    expect(second.stdout).toContain(REMOVED);
    expect(list(ws)).toEqual([]);
  });

  // ── a rollback to the version before #1394 after a cleanup that did not end (#1594) ──
  /** What the old flow does with a .git that is there: the old tool changes nothing, and git works. */
  const oldVersionGoesOn = () => {
    const before = list(ws);
    const old = recover("", OLD_TOOL);
    expect(old.status, old.stdout + old.stderr).toBe(0);
    expect(list(ws)).toEqual(before);
    gitIn(ws, "reset", "-q", "--hard");
    expect(existsSync(join(ws, "a.txt"))).toBe(true);
  };

  it.each<[string, () => string]>([
    ["stopped in the working files", () => {
      put(join(ws, ".git", CUT_OFF_MARK));
      put(join(ws, "sub", "f"));
      return join(ws, "sub");
    }],
    ["that cannot write the parent folder", () => tmp],
  ])("leaves a working .git after a rollback from a cleanup %s", (_name, prepare) => {
    checkout();
    const blocked = prepare();
    lock(blocked);
    const first = recover("");
    expect(first.status, first.stdout + first.stderr).toBe(1);
    expect(first.stdout).toContain("could not be emptied");
    expect(gitIn(ws, "config", "remote.origin.url").trim()).toBe(join(idDir(), "repo.git"));
    oldVersionGoesOn();
    unlock(blocked);
    const second = recover("");
    expect(second.status, second.stdout + second.stderr).toBe(0);
    expect(list(ws)).toEqual([]);
  });

  it("leaves an empty folder when the moved .git cannot be deleted", () => {
    checkout();
    lock(join(ws, ".git", "objects"));
    const first = recover("");
    const moved = list(tmp).filter((f) => f.startsWith("ws.scf-cut-off-"));
    for (const f of moved) locked.push(join(tmp, f, "git", "objects")); // afterEach gives it back
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(moved).toHaveLength(1);
    expect(first.stdout).toContain(`a copy of .git could not be deleted; remove it by hand: ${join(tmp, moved[0])}`);
    expect(list(ws)).toEqual([]);
    for (const tool of [TOOL, OLD_TOOL]) {
      const again = recover("", tool);
      expect(again.status, again.stdout + again.stderr).toBe(0);
      expect(list(ws)).toEqual([]);
    }
  });
});

describe("repo-mirror recover with a mirror id", () => {
  const records = () => list(idDir()).filter((f) => f.startsWith("clone-"));

  it("changes nothing when the record cannot be written", () => {
    checkout(join(idDir(OTHER_ID), "repo.git")); // another mirror: no lock is taken
    mkdirSync(idDir(), { recursive: true });
    lock(idDir());
    const r = recover(ID);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("the clone record could not be written");
    expect(list(ws)).toEqual([".git", "a.txt"]);
    expect(existsSync(join(ws, ".git", CUT_OFF_MARK))).toBe(false);
  });

  it("empties the folder and leaves no record", () => {
    mkdirSync(idDir(), { recursive: true });
    checkout();
    const r = recover(ID);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain(REMOVED);
    expect(list(ws)).toEqual([]);
    expect(records()).toEqual([]);
  });

  it.each<[string, () => void]>([
    ["only the outer marker", () => put(join(ws, CUT_OFF_FILE), "")],
    ["a checkout of that mirror", () => checkout()],
  ])("recovers with a mirror id that was never used: %s", (_name, make) => {
    make();
    expect(existsSync(idDir())).toBe(false);
    const r = recover(ID);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain(REMOVED);
    expect(list(ws)).toEqual([]);
    expect(records()).toEqual([]);
  });

  // the rollback: the cleanup is stopped inside .git by this version, then finished by the tool named in the test
  const cuts: [string, () => void][] = [
    ["stopped inside .git", () => {}],
    ["with the config gone", () => rmSync(join(ws, ".git", "config"))],
    ["with only the marker left", () => rmSync(join(ws, ".git"), { recursive: true })],
  ];
  const tools: [string, string][] = [["this version", TOOL], ["the version before #1394", OLD_TOOL]];

  describe.each(tools)("%s finishes a cleanup this version started", (_tool, tool) => {
    it.each(cuts)("%s", (_cut, cut) => {
      mkdirSync(idDir(), { recursive: true });
      checkout();
      const objects = join(ws, ".git", "objects");
      lock(objects); // removing its entries fails: the cleanup stops inside .git
      const first = recover(ID);
      expect(first.status, first.stdout).toBe(1);
      expect(first.stdout).toContain("could not be emptied");
      expect(readRecord(readFileSync(recordOf(idDir(), ws), "utf8"))).toEqual({ repo: join(idDir(), "repo.git"), url: URL });
      expect(existsSync(join(ws, CUT_OFF_FILE))).toBe(true);
      expect(existsSync(join(ws, ".git", CUT_OFF_MARK))).toBe(true);
      unlock(objects);
      cut();
      const second = recover(ID, tool);
      expect(second.status, second.stdout + second.stderr).toBe(0);
      expect(list(ws)).toEqual([]);
      expect(records()).toEqual([]);
    });
  });
});
