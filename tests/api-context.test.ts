import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import "../src/help/store.js"; // loaded first: importing the context module alone meets a module cycle of the help store
import { reviewContext, type ReviewContext } from "../src/agents/api-context.js";

let dir: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8", stdio: "pipe" }).trim();
const put = (cwd: string, path: string, text: string) => {
  mkdirSync(join(cwd, path, ".."), { recursive: true });
  writeFileSync(join(cwd, path), text);
};
const repo = (name: string): string => {
  const cwd = join(dir, name);
  mkdirSync(cwd);
  git(cwd, "init", "-q", "-b", "main");
  return cwd;
};
const commit = (cwd: string, message: string) => {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "--allow-empty", "-m", message);
};
const ok = async (cwd: string, developBranch?: string): Promise<ReviewContext> => {
  const r = await reviewContext(cwd, { developBranch });
  if ("refused" in r) throw new Error(r.refused);
  return r;
};
const section = (c: ReviewContext, path: string) => c.sections.find((s) => s.path === path)?.text ?? "";
const all = (c: ReviewContext) => c.sections.map((s) => s.text).join("\n");

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "api-context-"));
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("the context of an API review", () => {
  let work: string;
  let c: ReviewContext;
  beforeAll(async () => {
    work = repo("work");
    put(work, "kept.txt", "old line\n");
    put(work, "gone.txt", "to be removed\n");
    put(work, "turned", "was a file\n");
    put(work, ".gitignore", "*.ignored\nturned/secret.ignored\n");
    commit(work, "start");
    git(work, "update-ref", "refs/remotes/origin/develop", "HEAD");
    put(work, "committed.txt", "on the branch\n");
    commit(work, "work");
    // a tracked file the workspace drops from its index and then ignores: on disk, not in the index, not untracked
    put(work, "dropped.txt", "DROPPED-CONTENT\n");
    commit(work, "add dropped");
    git(work, "rm", "--cached", "-q", "dropped.txt");
    put(work, ".gitignore", "*.ignored\nturned/secret.ignored\ndropped.txt\n");

    put(work, "kept.txt", "new line\n");
    put(work, "new.txt", "brand new\n");
    unlinkSync(join(work, "gone.txt"));
    unlinkSync(join(work, "turned"));
    put(work, "turned/secret.ignored", "IGNORED-IN-FOLDER\n");
    put(work, "plain.ignored", "IGNORED-PLAIN\n");
    put(work, "forced.ignored", "forced in\n");
    git(work, "add", "-f", "forced.ignored");
    put(work, "local-only.txt", "LOCAL-EXCLUDE\n");
    writeFileSync(join(work, ".git", "info", "exclude"), "local-only.txt\n");
    put(dir, "global-ignore", "global-only.txt\n");
    put(dir, "gitconfig", `[core]\n\texcludesFile = ${join(dir, "global-ignore")}\n`);
    put(work, "global-only.txt", "GLOBAL-EXCLUDE\n");
    symlinkSync("plain.ignored", join(work, "link"));
    // a filter of the workspace must not run while the context is built
    put(work, ".git/info/attributes", "*.txt filter=mark\n");
    git(work, "config", "filter.mark.clean", `touch '${join(dir, "filter-ran")}'; cat`);
    vi.stubEnv("GIT_CONFIG_GLOBAL", join(dir, "gitconfig"));
    c = await ok(work, "develop");
    vi.unstubAllEnvs();
  });

  it("holds changed, new, deleted and force-added files", () => {
    const status = section(c, "review.status");
    expect(status).toMatch(/M\tkept\.txt/);
    expect(status).toMatch(/A\tnew\.txt/);
    expect(status).toMatch(/D\tgone\.txt/);
    expect(status).toMatch(/A\tforced\.ignored/);
    expect(section(c, "review.diff")).toContain("+new line");
    expect(section(c, "review.diff")).toContain("+brand new");
    expect(section(c, "review.new_files").split("\n")).toContain("new.txt");
    expect([...c.files]).toEqual(expect.arrayContaining(["kept.txt", "new.txt", "forced.ignored", "committed.txt"]));
    expect(c.files.has("gone.txt")).toBe(false);
  });

  it("shows a path the workspace dropped from its index as a deletion, and does not send it as a file", () => {
    expect(section(c, "review.status")).toMatch(/D\tdropped\.txt/);
    // a deletion shows the lines it removed, as any deletion does; the file is not one the model may read
    expect(section(c, "review.diff")).toContain("-DROPPED-CONTENT");
    expect(c.files.has("dropped.txt")).toBe(false);
  });

  it("leaves out what is ignored or excluded, locally and globally", () => {
    for (const text of ["IGNORED-IN-FOLDER", "IGNORED-PLAIN", "LOCAL-EXCLUDE", "GLOBAL-EXCLUDE"]) expect(all(c)).not.toContain(text);
    for (const path of ["turned", "turned/secret.ignored", "plain.ignored", "local-only.txt", "global-only.txt"]) expect(c.files.has(path), path).toBe(false);
  });

  it("holds the branch diff and runs no filter of the workspace", () => {
    expect(section(c, "review.branch_diff")).toContain("+on the branch");
    expect(existsSync(join(dir, "filter-ran"))).toBe(false);
  });

  it("has no branch diff without the branch or with a bad name", async () => {
    for (const branch of [undefined, "nope", "--output=x", "a..b"]) expect((await ok(work, branch)).sections.map((s) => s.path)).not.toContain("review.branch_diff");
  });

  it("refuses a folder without a commit, and a change too large to check", async () => {
    const empty = repo("empty");
    expect(await reviewContext(empty)).toEqual({ refused: "the workspace has no commit yet" });
    expect(await reviewContext(dir)).toEqual({ refused: "the workspace is not a git repository" });
    commit(empty, "start");
    put(empty, "big.txt", "a line of text\n".repeat(20_000));
    const r = await reviewContext(empty);
    expect("refused" in r && r.tooLargeChars).toBeGreaterThan(200_000);
  });
});
