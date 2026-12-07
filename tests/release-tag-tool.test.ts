import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dayIn } from "../src/release/tag-name.js";

// tools/release-tag runs the built module, as in a run: `npm run build` comes first.
const TOOL = resolve("tools/release-tag");
const ID = { GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t" };
let dir: string;
let bare: string;
const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8", env: { ...process.env, ...ID } });
const on = (commit: string, env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [TOOL, "on", commit], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TZ: "UTC", GIT_CEILING_DIRECTORIES: tmpdir(), ...env } });
const run = (env: Record<string, string> = {}, cwd = dir) =>
  spawnSync(process.execPath, [TOOL, "next"], { cwd, encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TZ: "UTC", GIT_CEILING_DIRECTORIES: tmpdir(), ...env } });

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "release-tag-"));
  bare = mkdtempSync(join(tmpdir(), "release-tag-none-"));
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "init");
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(bare, { recursive: true, force: true });
});

describe("tools/release-tag", () => {
  it("prints today's default name, then -2, and follows the pattern", () => {
    const day = dayIn("UTC");
    expect(run().stdout).toBe(`release-${day}\n`);
    git("tag", `release-${day}`);
    expect(run().stdout).toBe(`release-${day}-2\n`);
    expect(run({ FACTORY_RELEASE_TAG: "b-{date}.{n}" }).stdout).toBe(`b-${day}.1\n`);
  });

  it("asks git too: a tag that differs only in case counts where the file system ignores case", () => {
    git("tag", "Case-x");
    const ignoresCase = existsSync(join(dir, ".git", "refs", "tags", "case-x"));
    expect(run({ FACTORY_RELEASE_TAG: "case-x" }).stdout).toBe(ignoresCase ? "case-x-2\n" : "case-x\n");
  });

  it("takes the day of the watcher's time zone, not the machine's", () => {
    // 26 hours apart: the two days always differ
    const before = dayIn("Pacific/Kiritimati");
    const out = run({ TZ: "Etc/GMT+12", FACTORY_VAR_CHORE_TIMEZONE: "Pacific/Kiritimati", FACTORY_RELEASE_TAG: "z-{date}" }).stdout.trim();
    expect([`z-${before}`, `z-${dayIn("Pacific/Kiritimati")}`]).toContain(out);
  });

  it("picks a name that git can create when a tag below it exists", () => {
    git("tag", "stable/old");
    expect(run({ FACTORY_RELEASE_TAG: "stable" }).stdout).toBe("stable-2\n");
    // the real refs: git refuses the name that the picker would have returned without the check
    expect(spawnSync("git", ["tag", "stable"], { cwd: dir, encoding: "utf8" }).status).not.toBe(0);
    expect(run({ FACTORY_RELEASE_TAG: "stable" }).stdout).toBe("stable-2\n");
  });

  it("fails with a reason on a bad pattern or zone, and outside a repository", () => {
    for (const r of [run({ FACTORY_RELEASE_TAG: "v{n}.0.0" }), run({ FACTORY_RELEASE_TAG: "HEAD" }), run({ FACTORY_VAR_CHORE_TIMEZONE: "Nowhere/Zone" }), run({}, bare)]) {
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("release-tag:");
      expect(r.stdout).toBe("");
    }
  });

  it("is what final_merge asks for the name", () => {
    const flow = readFileSync("flows/release-daily.yaml", "utf8");
    expect(flow).toContain('$FACTORY_TOOLS/release-tag" next');
    expect(flow).not.toContain("release-$day");
  });

  describe("on <commit>", () => {
    it("lists the matching tags on that commit, annotated and lightweight, sorted", () => {
      git("commit", "-q", "--allow-empty", "-m", "second");
      const head = git("rev-parse", "HEAD").trim();
      git("tag", "release-2026-12-03-2");
      git("tag", "-a", "release-2026-12-03", "-m", "Release");
      git("tag", "v1");
      git("tag", "other");
      git("commit", "-q", "--allow-empty", "-m", "third");
      git("tag", "release-2026-12-04");
      expect(on(head).stdout).toBe("release-2026-12-03\nrelease-2026-12-03-2\n");
      expect(on(head.slice(0, 8)).stdout).toBe("release-2026-12-03\nrelease-2026-12-03-2\n");
      expect(on(head, { FACTORY_RELEASE_TAG: "rel-{date}-{n}" }).stdout).toBe("");
    });

    it("prints nothing and exits 0 when there is none", () => {
      git("commit", "-q", "--allow-empty", "-m", "untagged");
      const r = on(git("rev-parse", "HEAD").trim());
      expect(r.status).toBe(0);
      expect(r.stdout).toBe("");
    });

    it("exits 2 on a bad commit id and 1 with a reason on an unknown commit", () => {
      expect(on("nothex").status).toBe(2);
      expect(spawnSync(process.execPath, [TOOL, "on"], { cwd: dir, encoding: "utf8" }).status).toBe(2);
      const r = on("0".repeat(40));
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("release-tag:");
    });
  });
});
