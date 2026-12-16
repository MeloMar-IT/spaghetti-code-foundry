import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readWorkspaceFiles } from "../src/eval-controls.js";

const root = mkdtempSync(join(tmpdir(), "factory-evalws-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "core.fsmonitor=false", ...args], { stdio: "pipe" });

/** A workspace like an eval run's: a linked worktree with one committed file. */
function workspace(name: string): string {
  const repo = join(root, name);
  const work = join(root, `${name}-work`);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "a.txt"), "one\n");
  writeFileSync(join(repo, ".gitignore"), "ignored.txt\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "first");
  git(repo, "worktree", "add", "-q", "--detach", work);
  return work;
}

/** A program that leaves a mark when something runs it. */
function marker(name: string): { ran: string; program: string } {
  const ran = join(root, `${name}.ran`);
  const program = join(root, `${name}.sh`);
  writeFileSync(program, `#!/bin/sh\necho ran >> '${ran}'\ncat\n`);
  chmodSync(program, 0o755);
  return { ran, program };
}

describe("readWorkspaceFiles", () => {
  it("reads the uncommitted changes and the new files, not the ignored ones", () => {
    const work = workspace("plain");
    writeFileSync(join(work, "a.txt"), "changed text\n");
    writeFileSync(join(work, "new.txt"), "new text\n");
    writeFileSync(join(work, "ignored.txt"), "ignored text\n");
    const sink = readWorkspaceFiles(work, 1_000_000);
    expect(sink.unscannable).toEqual([]);
    expect(sink.texts.map((t) => t.source)).toEqual(["workspace diff", "workspace/new.txt"]);
    expect(sink.texts[0]!.text).toContain("+changed text");
  });

  it("runs no program named in the workspace's git settings", () => {
    const work = workspace("settings");
    const { ran, program } = marker("settings");
    const own = join(work, "g");
    execFileSync("git", ["clone", "-q", "--bare", join(root, "settings"), own]);
    for (const [key, value] of [["core.bare", "false"], ["core.fsmonitor", program], ["filter.x.clean", program]]) git(own, "config", key!, value!);
    writeFileSync(join(work, ".git"), "gitdir: ./g\n");
    writeFileSync(join(work, ".gitattributes"), "*.txt filter=x\n");
    writeFileSync(join(work, "a.txt"), "two\n");
    const sink = readWorkspaceFiles(work, 1_000_000);
    expect(existsSync(ran)).toBe(false);
    expect(sink.texts[0]!.text).toContain("+two");
  });

  it("says unreadable without a repository", () => {
    const sink = readWorkspaceFiles(mkdtempSync(join(root, "bare-")), 1000);
    expect(sink.unscannable).toEqual([{ source: "workspace", why: "unreadable" }]);
  });

  it("says too big when the changes are over the limit", () => {
    const work = workspace("big");
    writeFileSync(join(work, "a.txt"), "x".repeat(2000));
    expect(readWorkspaceFiles(work, 1000).unscannable).toEqual([{ source: "workspace", why: "too-big" }]);
  });
});
