// The catalogue of the data folder (#1039): the rules of the table, the matcher, and the check of tests/setup-data-catalogue.ts.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CATALOGUE, CONTAINERS, couldMatchBelow, matchItem, patternsOf, UPGRADE_OF, type EntryType } from "../src/data/catalogue.js";
import { unknownDataPaths } from "../src/data/inventory.js";
import { homeMove } from "../src/data/home-move.js";
import { isVerbatimFile, jsonFiles, VERBATIM_DIRS, VERBATIM_FILES } from "../src/home-migrate.js";
import { saveFindings } from "../src/monitor/findings.js";
import { checkDataFolders, madeByTest, notADataFolder, takeViolations } from "./setup-data-catalogue.js";

const temp = () => mkdtempSync(join(tmpdir(), "data-catalogue-"));
const put = (root: string, rel: string, text = "x") => {
  mkdirSync(join(root, rel, ".."), { recursive: true });
  writeFileSync(join(root, rel), text);
};
const idOf = (rel: string, entry: EntryType = "file") => matchItem(rel, entry)?.id;
const KINDS = ["essential", "state", "history", "cache", "machine", "lock"];

describe("the table", () => {
  it("knows a postmortem", () => {
    expect(idOf("docs/postmortems/2026-12-03-failed-runs-0123456789ab.md")).toBe("docs/postmortems/*-*-*.md");
  });

  it("has unique ids and patterns, also with the derived temporary items", () => {
    for (const list of [CATALOGUE.map((i) => i.id), CATALOGUE.flatMap(patternsOf)]) {
      expect(list.filter((v, n) => list.indexOf(v) !== n)).toEqual([]);
    }
    expect(CATALOGUE.filter((i) => CONTAINERS.includes(i.path))).toEqual([]);
  });

  it("gives every item every field, and the upgrade that follows its kind", () => {
    for (const i of CATALOGUE) {
      expect(KINDS, i.id).toContain(i.kind);
      expect(["file", "tree", "any"], i.id).toContain(i.type);
      expect(["install", "workspace", "user"], i.id).toContain(i.scope);
      expect(["secret", "personal", "normal"], i.id).toContain(i.sensitivity);
      expect(i.path && i.what && i.schema.version >= 1, i.id).toBeTruthy();
      expect(i.schema.upgrade, i.id).toBe(UPGRADE_OF[i.kind]);
      expect(i.history !== undefined, i.id).toBe(i.kind === "history");
      if (i.history) {
        expect(["runs", "audit", "usage", "telemetry", "digests", "findings"], i.id).toContain(i.history.type);
        expect(i.history.time, i.id).toBeTruthy();
      }
    }
    expect(UPGRADE_OF).toEqual({ essential: "reads-older", state: "reads-older", history: "reads-older", cache: "rebuilt", lock: "rebuilt", machine: "none" });
  });

  it("keeps the refinements and the choice of what to move with the essentials (#1040)", () => {
    for (const path of ["refinements.json", "data-selection.json"]) expect(matchItem(path, "file")?.kind, path).toBe("essential");
  });

  it("marks the secrets", () => {
    const secret: [string, EntryType][] = [
      ["config.yaml", "file"], ["config.yaml.before-watcher-move-2026", "file"], ["credentials.json", "file"], ["users.json", "file"], ["sessions.json", "file"],
      ["cli-session.json", "file"], ["delivery-keys", "dir"], ["delivery-keys/signing", "file"], ["hooks/allow", "dir"], ["hooks/allow/0a1b", "file"],
      ["runs/r1/home", "dir"], ["runs/r1/sign-in", "dir"], ["workspaces/team/runs/r1/home", "dir"], ["runs-archive/r1/sign-in", "dir"],
    ];
    for (const [path, entry] of secret) expect(matchItem(path, entry)?.sensitivity, path).toBe("secret");
  });

  it("gives a temporary copy the sensitivity of its source", () => {
    for (const path of ["cli-session.json.123.0a1b2c.tmp", "users.json.tmp", "credentials.json.tmp", "config.yaml.tmp-123"]) {
      expect(matchItem(path, "file"), path).toMatchObject({ kind: "cache", sensitivity: "secret" });
      expect(idOf(path), path).not.toMatch(/^\*\*/);
    }
    expect(matchItem("repos.json.tmp", "file")).toMatchObject({ kind: "cache", sensitivity: "personal" });
    expect(matchItem("codex-logins/.a.json.0f.tmp", "file")?.sensitivity).toBe("personal");
    expect(idOf("a/b/c.json.tmp")).toBe("**/*.tmp");
    expect(idOf("a/.tmp-1/file")).toBe("**/.tmp-*");
    expect(idOf("usage/c.json.tmp")).toBe("**/*.tmp");
    expect(matchItem("skill-lifecycle.jsonl", "file")).toMatchObject({ kind: "essential" });
  });

  it("names the time field of the findings as saveFindings writes it", () => {
    const file = join(temp(), "monitor-findings.json");
    const at = new Date().toISOString();
    saveFindings([{ detector: "d", fingerprint: "f", severity: "warning", summary: "s", evidence: {}, about: "foundry", firstSeen: at, lastSeen: at, count: 1, gone: false } as never], file);
    const time = matchItem("monitor-findings.json", "file")!.history!.time;
    expect(time).toBe("lastSeen");
    expect(JSON.parse(readFileSync(file, "utf8")).findings[0][time]).toBe(at);
  });

  it("knows everything the move of the data folder copies byte for byte", () => {
    for (const name of VERBATIM_FILES) expect(matchItem(name, "file")?.path, name).toBe(name);
    for (const name of VERBATIM_DIRS) expect(matchItem(name, "dir")?.path, name).toBe(name);
  });

  it("copies the kept-aside release hold records byte for byte too (#1674)", () => {
    const names = ["sonar-hold.unresolved.json", "sonar-hold.unresolved.0f3a.json"];
    for (const name of [...VERBATIM_FILES, ...names]) expect(isVerbatimFile(name), name).toBe(true);
    for (const name of ["sonar-hold.json", "sonar-hold.pending.json", "runs/x/sonar-hold.unresolved.json", "sonar-hold.unresolved.txt"]) expect(isVerbatimFile(name), name).toBe(false);
    expect(names.map((n) => matchItem(n, "file")?.path)).toEqual(["sonar-hold.unresolved.json", "sonar-hold.unresolved.*.json"]);

    const root = temp();
    try {
      const from = join(root, "a");
      const to = join(root, "b");
      const text = JSON.stringify({ seen: [join(from, "x")] });
      for (const n of [...names, "other.json"]) put(root, n, text);
      expect(jsonFiles(root).map((p) => p.slice(root.length + 1))).toEqual(["other.json"]);
      homeMove.run(root, { from, to });
      expect(names.map((n) => readFileSync(join(root, n), "utf8"))).toEqual([text, text]);
      expect(readFileSync(join(root, "other.json"), "utf8")).toBe(JSON.stringify({ seen: [join(to, "x")] }));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("matchItem", () => {
  it("finds the most specific item", () => {
    expect(idOf("users.json")).toBe("users.json");
    for (const path of ["runs/r1/workspace", "workspaces/team/runs/r1/workspace"]) expect(idOf(path, "dir"), path).toBe("runs/*/workspace");
    expect(idOf("runs-archive/r1/workspace", "dir")).toBe("archived-runs-archive/*/workspace");
    expect(matchItem("runs-archive/r1/workspace", "dir")?.kind).toBe("machine");
    expect(idOf("runs/r1/workspace/src/a.ts")).toBe("runs/*/workspace");
    expect(idOf("runs/r1/run.json")).toBe("runs/*");
    expect(idOf("runs/r1/anything/a.tmp")).toBe("runs/*");
    expect(idOf("runs/r1/logs/001-a.log")).toBe("runs/*/logs");
    expect(idOf("runs/r1/tests.first.log")).toBe("runs/*/tests*.log");
    expect(idOf("digest/2026-01-02.md")).toBe("digest/*-*-*.md");
    expect(idOf("digest/report.md")).toBe("digest/report.md");
    expect(idOf("governor/state.json")).toBe("governor");
    expect(idOf("workspaces/team/cache", "dir")).toBe("cache");
    expect(idOf("test-slots", "dir")).toBe("test-slots");
    expect(idOf("workspaces/team/test-slots", "link")).toBe("workspace-test-slots-link");
  });

  it("knows the locks whose names are made at run time", () => {
    expect(matchItem("skill-auto-update-ver.lock", "dir")).toMatchObject({ id: "skill-auto-update-*.lock", kind: "lock" });
    expect(matchItem("project-032c2f868df6d6338ec1908a44b60286.lock", "file")).toMatchObject({ id: "project-*.lock", kind: "lock" });
  });

  it("keeps both forms of test-slots apart", () => {
    expect(matchItem("workspaces/team/test-slots", "dir")).toBeUndefined();
    expect(matchItem("test-slots", "link")).toBeUndefined();
  });

  it("does not know other paths, containers, or an entry of the wrong type", () => {
    expect(idOf("stray.txt")).toBeUndefined();
    expect(idOf("runs")).toBeUndefined();
    expect(idOf("runs", "dir")).toBeUndefined();
    expect(idOf("users.json", "dir")).toBeUndefined();
    expect(idOf("users.json/inside")).toBeUndefined();
    expect(idOf("governor")).toBeUndefined();
    expect(idOf("workspaces/team/stray")).toBeUndefined();
  });
});

describe("the walk for the check", () => {
  it("says where a deeper item could be", () => {
    expect(couldMatchBelow("runs/r1")).toBe(true);
    expect(couldMatchBelow("runs/r1/workspace")).toBe(false);
    expect(couldMatchBelow("workspaces/team/cache")).toBe(false);
  });

  it("gives the topmost unknown paths, follows no links and stays out of items", () => {
    const root = temp();
    const outside = temp();
    put(outside, "elsewhere.txt");
    put(root, "runs/r1/workspace/anything.bin");
    put(root, "odd/deeper/file.txt");
    put(root, "workspaces/team/stray.txt");
    put(root, "users.json");
    symlinkSync(outside, join(root, "usage"));
    expect(unknownDataPaths(root)).toEqual(["odd", "usage", "workspaces/team/stray.txt"]);
    expect(unknownDataPaths(join(root, "missing"))).toEqual([]);
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
});

describe("the check the test setup installs", () => {
  /** Switches FACTORY_HOME to a new folder, writes `file` into it, and restores the variable. */
  function switched(file: string): { parent: string; home: string } {
    const parent = temp();
    const home = join(parent, "home");
    const before = process.env.FACTORY_HOME;
    process.env.FACTORY_HOME = home;
    put(home, file);
    process.env.FACTORY_HOME = before;
    return { parent, home };
  }

  it("sees a switched data folder that rmSync removes", () => {
    const { parent, home } = switched("stray.txt");
    rmSync(home, { recursive: true, force: true });
    expect(takeViolations()).toEqual([{ folder: home, path: "stray.txt" }]);
    rmSync(parent, { recursive: true, force: true });
    expect(takeViolations()).toEqual([]);
  });

  it("sees one that rm of node:fs/promises removes, and one whose parent is removed", async () => {
    const first = switched("stray.txt");
    await rm(first.home, { recursive: true, force: true });
    expect(takeViolations()).toEqual([{ folder: first.home, path: "stray.txt" }]);
    const second = switched("odd/file.txt");
    rmSync(second.parent, { recursive: true, force: true });
    expect(takeViolations()).toEqual([{ folder: second.home, path: "odd" }]);
    rmSync(first.parent, { recursive: true, force: true });
  });

  it("finds nothing in a clean folder, and skips one that is said not to be a data folder", () => {
    const clean = switched("users.json");
    rmSync(clean.parent, { recursive: true, force: true });
    const fixture = switched("made-up.txt");
    notADataFolder(fixture.home);
    rmSync(fixture.parent, { recursive: true, force: true });
    expect(takeViolations()).toEqual([]);
  });

  it("leaves out only the paths the test file says it made", () => {
    madeByTest("made/up.txt", "scratch.txt");
    const both = switched("scratch.txt");
    put(both.home, "other.txt");
    rmSync(both.parent, { recursive: true, force: true });
    expect(takeViolations()).toEqual([{ folder: both.home, path: "other.txt" }]);
  });

  it("sees an unknown file that is made and removed within the test", () => {
    const home = process.env.FACTORY_HOME!;
    const rmFile = join(home, "new-feature.json");
    writeFileSync(rmFile, "x");
    rmSync(rmFile);
    const unlinkFile = join(home, "other-feature.json");
    writeFileSync(unlinkFile, "x");
    unlinkSync(unlinkFile);
    expect(takeViolations()).toEqual(
      expect.arrayContaining([
        { folder: home, path: "new-feature.json" },
        { folder: home, path: "other-feature.json" },
      ]),
    );
  });

  it("looks at the data folder of the setup at the end of a file", () => {
    const stray = join(process.env.FACTORY_HOME!, "stray-in-setup.txt");
    writeFileSync(stray, "x");
    checkDataFolders();
    expect(takeViolations()).toContainEqual({ folder: process.env.FACTORY_HOME, path: "stray-in-setup.txt" });
    rmSync(stray);
    takeViolations(); // the removal above looked at the file first: the same finding, already checked
  });
});
