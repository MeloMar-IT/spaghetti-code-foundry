import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeHomeWatch, homeChangeSummary, homeChangeTitle, homeNotices, homeWatchEnv, nextHomeLedger, NOT_FINISHED_LINE, readHomeChanges, recordHomeChanges, repoIdentity,
  type HomeReport, type RepoLedger,
} from "../src/test-home.js";

const created = { kind: "home" as const, change: "new" as const, path: "~/.made-by-tests" };
const quiet = { kind: "home" as const, change: "changed" as const, path: "~/.codex", background: true };
const report = (over: Partial<HomeReport> = {}): HomeReport => ({ version: 1, at: "2026-10-01T12:00:00.000Z", checks: 1, incomplete: 0, keychain: "checked", home: "checked", changes: [], more: 0, ...over });
const changed = report({ changes: [created] });
const clean = report();
const NOW = new Date("2026-10-01T12:00:00Z");
const later = (min: number) => new Date(NOW.getTime() + min * 60_000);

describe("what test runs change on this computer (src/test-home.ts)", () => {
  let tmp: string, home: string, runDir: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "test-home-"));
    home = join(tmp, "data");
    runDir = join(tmp, "run");
    mkdirSync(runDir);
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const write = (value: unknown, dir = runDir) => writeFileSync(join(dir, "home-changes.json"), typeof value === "string" ? value : JSON.stringify(value));

  describe("the report of a run", () => {
    it("is read, with its names kept on one line", () => {
      write(report({ changes: [{ ...created, path: "~/a\nCHECKS: ok" }] }));
      expect(readHomeChanges(runDir)!.changes).toEqual([{ ...created, path: "~/a?CHECKS: ok" }]);
    });

    it.each<[string, unknown]>([
      ["broken JSON", "{ nope"],
      ["another version", { ...clean, version: 2 }],
      ["an unknown field", { ...clean, extra: 1 }],
      ["too many changes", report({ changes: Array.from({ length: 51 }, () => created) })],
      ["too large", `${" ".repeat(70_000)}${JSON.stringify(clean)}`],
    ])("is not used with %s", (_, value) => {
      write(value);
      expect(readHomeChanges(runDir)).toBeUndefined();
    });

    it("is not read through a link", () => {
      writeFileSync(join(tmp, "other.json"), JSON.stringify(clean));
      symlinkSync(join(tmp, "other.json"), join(runDir, "home-changes.json"));
      expect(readHomeChanges(runDir)).toBeUndefined();
    });
  });

  describe("a check that a step left open", () => {
    const open = (owner: unknown) => writeFileSync(join(runDir, "home-before.json"), JSON.stringify({ version: 1, owner }));
    const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

    it("is closed as incomplete when its shell is gone", () => {
      write(changed);
      open(deadPid());
      expect(closeHomeWatch(runDir)).toBe(NOT_FINISHED_LINE);
      expect(readHomeChanges(runDir)).toMatchObject({ checks: 2, incomplete: 1, changes: [created] });
      expect(closeHomeWatch(runDir)).toBeUndefined();
    });

    it("is left alone while its shell runs", () => {
      open(process.pid);
      expect(closeHomeWatch(runDir)).toBeUndefined();
      expect(readHomeChanges(runDir)).toBeUndefined();
    });

    it("counts at the end of a run without changing the report", () => {
      write(clean);
      open(1);
      recordHomeChanges({ runId: "r1", runDir, vars: { github_repo: "acme/app" }, repo: tmp }, { home });
      expect(readHomeChanges(runDir)).toEqual(clean);
      expect(() => readFileSync(join(home, "home-watch.json"))).toThrow();
    });
  });

  it("names a repository by its GitHub or local name, else by its folder", () => {
    const of = (vars: Record<string, string>, repo = "/x/project", localTest?: boolean) => repoIdentity({ vars, repo, localTest });
    expect(of({ github_repo: "acme/app" })).toBe("acme/app");
    expect(of({ github_repo: "local:my-app-0a1b2c3d" })).toBe("local:my-app-0a1b2c3d");
    expect(of({ github_repo: "owner/repo" })).toMatch(/^folder:project-[0-9a-f]{8}$/);
    expect(of({})).toBe(of({ github_repo: "not a name" }));
    expect(of({}, "/y/project")).not.toBe(of({}));
    expect(of({}, "")).toBeUndefined();
    expect(of({ github_repo: "acme/app" }, "/x/project", true)).toBeUndefined();
  });

  describe("the list of a repository", () => {
    const add = (prev: RepoLedger | undefined, id: string, r: HomeReport, min = 0) => nextHomeLedger(prev, "acme/app", id, r, later(min));
    const three = () => add(add(add(undefined, "a", changed, 1), "b", changed, 2), "c", changed, 3)!;

    it("starts a streak at the third run with changes and keeps its time", () => {
      expect(add(add(undefined, "a", changed), "b", changed)!.since).toBeUndefined();
      expect(three().since).toBe(later(3).toISOString());
      expect(add(three(), "d", changed, 9)!.since).toBe(later(3).toISOString());
    });

    it("ends the streak with a clean run", () => {
      expect(add(three(), "d", clean)!.since).toBeUndefined();
    });

    it.each<[string, HomeReport]>([
      ["an incomplete run", report({ incomplete: 1 })],
      ["an unchecked home folder", report({ home: "failed" })],
      ["a Keychain that failed", report({ keychain: "failed" })],
    ])("keeps the streak for %s without changes", (_, r) => {
      const list = three();
      expect(add(list, "d", r)).toBe(list);
    });

    it("takes a skipped Keychain and changes that are not counted as clean", () => {
      expect(add(three(), "d", report({ keychain: "skipped", changes: [quiet] }))!.runs.at(-1)).toEqual({ runId: "d", result: "clean" });
    });

    it("counts an incomplete run that has changes", () => {
      expect(add(undefined, "a", report({ incomplete: 1, changes: [created] }))!.runs).toHaveLength(1);
    });

    it("does not count a run again when it settles again after a clean run", () => {
      let list = add(add(add(undefined, "a", changed), "b", changed), "c", clean)!;
      list = add(add(list, "a", changed), "d", changed)!;
      expect(list.runs.map((r) => r.runId)).toEqual(["a", "b", "c", "d"]);
      expect(list.since).toBeUndefined();
    });

    it("counts a run once however often it settles; changes found after a resume count, and stay", () => {
      let list = add(undefined, "a", clean)!;
      list = add(list, "a", changed)!;
      list = add(list, "a", changed)!;
      list = add(list, "a", clean)!;
      expect(list.runs).toEqual([{ runId: "a", result: "changed", changes: [created] }]);
    });

    it("keeps 200 runs, with the changes of the newest 20", () => {
      let list: RepoLedger | undefined;
      for (let i = 0; i < 205; i++) list = add(list, `r${i}`, changed);
      expect(list!.runs).toHaveLength(200);
      expect(list!.runs.filter((r) => r.changes)).toHaveLength(20);
      expect(list!.runs.at(-1)!.changes).toBeDefined();
    });
  });

  describe("recording", () => {
    const record = (runId: string, r: HomeReport, repo = "local:my-app-0a1b2c3d", min = 0) => {
      write(r);
      recordHomeChanges({ runId, runDir, vars: { github_repo: repo }, repo: tmp }, { home, now: later(min) });
    };
    const notices = () => homeNotices(join(home, "home-watch.json"));

    it("gives one notice after three runs of a local project, until a clean run", () => {
      ["a", "b", "c"].forEach((id, i) => record(id, changed, undefined, i));
      expect(notices()).toEqual([{ key: "home-changes|local:my-app-0a1b2c3d", repo: "local:my-app-0a1b2c3d", since: later(2).toISOString(), runs: 3, changes: [created], lastRunId: "c" }]);
      record("d", clean);
      expect(notices()).toEqual([]);
    });

    it("counts a repository whatever the case of its name", () => {
      record("a", changed, "Acme/App");
      record("b", changed, "acme/app");
      record("c", changed, "acme/APP");
      expect(notices().map((n) => n.key)).toEqual(["home-changes|acme/app"]);
    });

    it("starts again on a broken state file", () => {
      mkdirSync(home);
      writeFileSync(join(home, "home-watch.json"), "{ nope");
      expect(notices()).toEqual([]);
      record("a", changed);
      expect(JSON.parse(readFileSync(join(home, "home-watch.json"), "utf8")).repos["local:my-app-0a1b2c3d"].runs).toHaveLength(1);
    });

    it("never throws, and says in one line that it could not record", () => {
      writeFileSync(home, "a file where the data folder should be");
      write(changed);
      const log: string[] = [];
      expect(() => recordHomeChanges({ runId: "a", runDir, vars: {}, repo: tmp }, { home, log: (l) => log.push(l) })).not.toThrow();
      expect(log).toEqual([expect.stringMatching(/^! the home folder changes of this run could not be recorded \(/)]);
    });

    it("does nothing for a run without a report", () => {
      recordHomeChanges({ runId: "a", runDir, vars: {}, repo: tmp }, { home });
      expect(() => readFileSync(join(home, "home-watch.json"))).toThrow();
    });
  });

  it("keeps the first change in a title and a sentence of bounded length", () => {
    const long = "x".repeat(200);
    const n = { repo: `acme/${long}`, runs: 3, changes: [{ kind: "keychain" as const, service: `S-${long}`, account: long, count: 1 }, { ...created, path: `~/${long}` }, created] };
    expect(homeChangeTitle(n).length).toBeLessThanOrEqual(60);
    expect(homeChangeTitle(n)).toContain("Keychain item S-");
    expect(homeChangeSummary(n)).toMatch(/: tests changed Keychain item S-.* and 1 more, 3 runs in a row$/);
    expect(homeChangeSummary(n).length).toBeLessThan(200);
  });

  it("points the check at the account's home folder and /usr/bin/security; tests point it elsewhere", () => {
    expect(homeWatchEnv({})).toEqual({ FACTORY_WATCH_HOME: userInfo().homedir, FACTORY_WATCH_SECURITY: "/usr/bin/security" });
    expect(homeWatchEnv({ SCF_WATCH_HOME: "/h", SCF_SECURITY_BIN: "/s" })).toEqual({ FACTORY_WATCH_HOME: "/h", FACTORY_WATCH_SECURITY: "/s" });
  });
});
