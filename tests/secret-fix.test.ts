// test-budget: each case builds real git repositories and runs the scanner's repair on them (about 1 s a case on a quiet machine).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// `secret-scan --fix-tests` on a temporary repository and a bare remote. Secret-shaped strings are built from pieces.
const SCAN = resolve("tools/secret-scan");
const HOOK = ["hooks.slack", ".com/services/T", "0AAAA/B0BBBB/", "abcdEFGH1234"].join("");
const URL_ = `https://${HOOK}`;
const FAKE = "https://example.invalid/slack-webhook";
const TOKEN = ["xox", "b-1234567890-abcdefghij"].join("");
const DB = ["postgres://admin:", "hunter2hunter2", "@db.local/x"].join("");

let tmp: string, work: string, remote: string, state: string;
const env = () => ({ ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" });
const git = (...a: string[]) => {
  const r = spawnSync("git", a, { cwd: work, encoding: "utf8", env: env() });
  if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const commit = (files: Record<string, string>, msg = "work") => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), text);
  }
  git("add", "-A");
  git("commit", "-qm", msg);
  return git("rev-parse", "HEAD");
};
const fix = () => {
  const r = spawnSync(SCAN, ["--fix-tests", state], { cwd: work, encoding: "utf8", env: env() });
  return { code: r.status, out: r.stdout + r.stderr };
};
const show = (spec: string) => git("show", spec);
/** Every version of every file in the commits main does not have. */
const history = () => git("log", "-p", "-m", "main..HEAD");
const refused = (why: RegExp) => {
  const head = git("rev-parse", "HEAD");
  const r = fix();
  expect(r.code, r.out).toBe(1);
  expect(r.out).toMatch(why);
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(existsSync(state)).toBe(false);
};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "secret-fix-test-"));
  work = join(tmp, "work");
  remote = join(tmp, "remote.git");
  state = join(tmp, "push-scan-fix.json");
  mkdirSync(work);
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", remote);
  commit({ "a.txt": "a\n" }, "start");
  git("push", "-q", "origin", "main");
  git("checkout", "-q", "-b", "feature/x");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("secret-scan --fix-tests", () => {
  it("replaces the value in every rewritten commit, also after edits and renames, and keeps the messages", () => {
    commit({ "tests/a.test.ts": `const u = "${URL_}";\n` }, "add test");
    commit({ "tests/a.test.ts": `const u = "${URL_}";\n// more\n` }, "edit");
    git("mv", "tests/a.test.ts", "tests/b.test.ts");
    git("commit", "-qm", "rename");
    const r = fix();
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toContain(HOOK);
    expect(history()).not.toContain(HOOK);
    expect(show("HEAD:tests/b.test.ts")).toBe(`const u = "${FAKE}";\n// more`);
    expect(show("HEAD~2:tests/a.test.ts")).toBe(`const u = "${FAKE}";`);
    expect(git("log", "--format=%s", "main..HEAD")).toBe("rename\nedit\nadd test");
    expect(git("status", "--porcelain")).toBe("");
    const written = readFileSync(state, "utf8");
    expect(written).not.toContain(HOOK);
    expect(JSON.parse(written)).toMatchObject({ values: 1, files: 2, commits: 3 });
    expect(git("for-each-ref", "refs/factory-fix/")).toBe("");
  });

  it("refuses to rewrite a commit that has a signature header (#1820)", () => {
    // A value the scanner flags (a hard-coded password) that is only an example.invalid address, not a real secret. It is built
    // from pieces, so this file has no flaggable literal (the push scan would replace it, and then the test finds nothing).
    const pw = ["https://example.", "invalid/pw-1234"].join("");
    commit({ "tests/a.test.ts": `const pw = { password: "${pw}" };\n` }, "add test");
    // The same commit with a (fake) signature header: git cat-file commit, header inserted, written back.
    const object = git("cat-file", "commit", "HEAD");
    const end = object.indexOf("\n\n");
    const signed = `${object.slice(0, end)}\ngpgsig -----BEGIN SSH SIGNATURE-----\n fake\n -----END SSH SIGNATURE-----${object.slice(end)}\n`;
    const made = spawnSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], { cwd: work, input: signed, encoding: "utf8", env: env() });
    expect(made.status, made.stderr).toBe(0);
    git("reset", "-q", "--hard", made.stdout.trim());
    expect(git("cat-file", "commit", "HEAD")).toContain("gpgsig -----BEGIN SSH SIGNATURE-----");
    refused(/a signed commit is never rewritten/);
  });

  it("replaces several values on one line, a connection string and a generic value; allowed lines stay", () => {
    const generic = ["s3cretValue", "123456"].join("");
    commit({ "src/x.spec.ts": `a("${URL_}", "${TOKEN}", "${DB}"); password = "${generic}"\nkeep("${TOKEN}") // factory:allow-secret\n` });
    const r = fix();
    expect(r.code, r.out).toBe(0);
    const [first, second] = show("HEAD:src/x.spec.ts").split("\n");
    expect(first).toBe(`a("${FAKE}", "fake-slack-token", "postgres://user:fake@db.local/x"); password = "fake-test-value"`);
    expect(second).toContain(TOKEN);
    for (const raw of [HOOK, "hunter2hunter2", generic]) expect(r.out).not.toContain(raw);
  });

  it("holds the replacement across a merge commit that carries the value", () => {
    commit({ "tests/a.test.ts": `"${URL_}"\n` });
    git("checkout", "-q", "-b", "side", "main");
    commit({ "side.txt": "s\n" });
    git("checkout", "-q", "feature/x");
    git("merge", "--no-ff", "-q", "-m", "merge side", "side");
    git("branch", "-q", "-D", "side");
    const r = fix();
    expect(r.code, r.out).toBe(0);
    expect(history()).not.toContain(HOOK);
    expect(git("rev-list", "--parents", "-n", "1", "HEAD").split(" ")).toHaveLength(3);
  });

  it("keeps the IDs of published commits, with a stale tracking ref and a published merge parent", () => {
    git("checkout", "-q", "-b", "develop", "main");
    const dev = commit({ "dev.txt": "d\n" });
    git("push", "-q", "origin", "develop");
    git("checkout", "-q", "feature/x");
    const pushed = commit({ "f.txt": "f\n" });
    git("push", "-q", "origin", "feature/x");
    commit({ "tests/a.test.ts": `"${URL_}"\n` });
    git("merge", "--no-ff", "-q", "-m", "merge develop", "develop");
    git("update-ref", "refs/remotes/origin/feature/x", "main");
    git("update-ref", "-d", "refs/remotes/origin/develop");
    const r = fix();
    expect(r.code, r.out).toBe(0);
    expect(git("rev-parse", "HEAD^2")).toBe(dev);
    expect(git("rev-parse", "HEAD~2")).toBe(pushed);
    expect(show("HEAD:tests/a.test.ts")).toBe(`"${FAKE}"`);
  });

  it("refuses a value in a commit that is already published", () => {
    commit({ "tests/a.test.ts": `"${URL_}"\n` });
    git("push", "-q", "origin", "HEAD:refs/heads/other");
    // a new branch: the scan itself skips what is published
    expect(fix().code).toBe(3);
  });

  it("refuses a diverged remote branch and stops on a failed fetch", () => {
    commit({ "f.txt": "theirs\n" });
    git("push", "-q", "origin", "feature/x");
    git("reset", "-q", "--hard", "main");
    commit({ "tests/a.test.ts": `"${URL_}"\n` });
    refused(/commits this branch does not have/);
    git("remote", "set-url", "origin", join(tmp, "nowhere.git"));
    const r = fix();
    expect(r.code, r.out).toBe(2);
    expect(r.out).toContain("git fetch failed");
  });

  it("refuses a source file, a mixed hit, a .env under tests and a dirty tree", () => {
    commit({ "src/testing.js": `"${URL_}"\n` });
    refused(/not in a test file/);
    commit({ "tests/a.test.ts": `"${URL_}"\n` });
    refused(/not in a test file/);
    git("reset", "-q", "--hard", "main");
    commit({ "tests/.env": "A=1\n" });
    refused(/never replaced alone/);
    git("reset", "-q", "--hard", "main");
    commit({ "src/test/java/A.java": `"${URL_}"\n` });
    writeFileSync(join(work, "a.txt"), "changed\n");
    refused(/not committed/);
  });

  it("exits 3 when there is nothing to find", () => {
    commit({ "tests/a.test.ts": "ok\n" });
    expect(fix().code).toBe(3);
  });

  it("redoes an interrupted try, and allows no second one", () => {
    const old = commit({ "tests/a.test.ts": `"${URL_}"\n` });
    writeFileSync(state, JSON.stringify({ oldHead: old }));
    expect(fix().code).toBe(0);
    commit({ "tests/b.test.ts": `"${URL_}"\n` });
    const head = git("rev-parse", "HEAD");
    expect(fix().code).toBe(4);
    expect(git("rev-parse", "HEAD")).toBe(head);
  });
});
