import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

// The wiring of tools/sonar-fix-guard to a real git repository; the rules are in tests/sonar-guard.test.ts.
const tool = resolve("tools/sonar-fix-guard");
let dir: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
const write = (path: string, text: string) => writeFileSync(join(dir, path), text);
const run = (...args: string[]) => spawnSync(process.execPath, [tool, ...args], { cwd: dir, encoding: "utf8" });
const index = () => git("ls-files", "-s") + git("diff", "--cached");

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sonar-guard-test-"));
  git("init", "--quiet");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  git("config", "commit.gpgsign", "false");
  mkdirSync(join(dir, "tests"));
  write("a.ts", "export const a = 1;\n");
  write("tests/a.test.ts", 'it("a", () => {});\n');
  write(".gitignore", "ignored.ts\n");
  git("add", "-A");
  git("commit", "--quiet", "-m", "base");
});
afterEach(() => {
  git("reset", "--quiet", "--hard", "HEAD");
  git("clean", "--quiet", "-fdx");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("tools/sonar-fix-guard", () => {
  it("passes a change of code and leaves the index alone", () => {
    write("a.ts", "export const a = 2;\n");
    const before = index();
    const out = run("HEAD");
    expect(out.stdout).toBe("SONAR GUARD: ok (1 files changed)\n");
    expect(out.status).toBe(0);
    expect(index()).toBe(before);
  });

  it("refuses a new untracked file with an ignore comment, and leaves the index alone", () => {
    write("b.ts", "export const b = 1; // NOSONAR\n");
    const before = index();
    const out = run("HEAD");
    expect(out.stdout).toContain("- adds a comment that hides a finding: b.ts:1");
    expect(out.status).toBe(1);
    expect(index()).toBe(before);
  });

  it("reads a file marked -diff, and an ignored file that was added by force", () => {
    write(".gitattributes", "*.ts -diff\n");
    write("a.ts", "export const a = 1; // NOSONAR\n");
    write("ignored.ts", "export const c = 1; // NOSONAR\n");
    git("add", "-f", "ignored.ts");
    const out = run("HEAD");
    expect(out.stdout).toContain("a.ts:1");
    expect(out.stdout).toContain("ignored.ts:1");
    expect(out.status).toBe(1);
  });

  it("allows a rename of a test file and refuses its deletion", () => {
    git("mv", "tests/a.test.ts", "tests/b.test.ts");
    expect(run("HEAD").status).toBe(0);
    git("rm", "--quiet", "-f", "tests/b.test.ts");
    const out = run("HEAD");
    expect(out.stdout).toContain("- deletes a test file: tests/a.test.ts");
    expect(out.status).toBe(1);
  });

  it.each([["-x"], ["nope"]])("cannot check against the base %s", (base) => {
    const out = run(base);
    expect(out.stdout).toContain("SONAR GUARD: error");
    expect(out.status).toBe(2);
  });
});
