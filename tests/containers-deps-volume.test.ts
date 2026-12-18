// The dependency folders of a run container (#1573): the file and git checks, the lockfiles, the step reports and detect-commands.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  DEPENDENCY_FOLDERS,
  dependencyFolders,
  lockfileInstall,
  prepareDependencyFolder,
  readDepsReports,
  removeDepsReports,
  verifyIgnored,
  type CheckoutGit,
} from "../src/containers/deps-volume.js";
import { DEPENDENCY_FOLDERS as RUNNER_FOLDERS } from "../tools/containers/step-runner.mjs";

const root = realpathSync(mkdtempSync(join(tmpdir(), "scf-deps-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const sh = (cwd: string, ...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, env, encoding: "utf8" });
const git = (cwd: string): CheckoutGit => async (args) => {
  try {
    return { code: 0, stdout: execFileSync("git", args, { cwd, env, stdio: ["ignore", "pipe", "ignore"] }) };
  } catch (e) {
    return { code: (e as { status: number }).status, stdout: Buffer.alloc(0) };
  }
};
const put = (dir: string, files: Record<string, string>): void => {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
};
/** A workspace with a checkout of a Node project that qualifies (only the file checks: `.git` is an empty folder). */
function files(sub = ""): { ws: string; checkout: string } {
  const ws = join(root, `ws${n++}`);
  const checkout = join(ws, sub);
  mkdirSync(join(checkout, ".git"), { recursive: true });
  put(checkout, { "package.json": "{}", "package-lock.json": "{}" });
  return { ws, checkout };
}
/** The same with a real repository. */
function repository(): string {
  const dir = join(root, `repo${n++}`);
  mkdirSync(dir);
  sh(dir, "init", "-q");
  put(dir, { "package.json": "{}", "package-lock.json": "{}" });
  return dir;
}

describe("dependencyFolders", () => {
  it("names the checkout of the workspace and of repo/, with node_modules missing or empty", () => {
    expect(dependencyFolders(files().ws).folders).toEqual(["node_modules"]);
    const sub = files("repo");
    mkdirSync(join(sub.checkout, "node_modules"));
    expect(dependencyFolders(sub.ws)).toEqual({ folders: ["repo/node_modules"], skipped: [] });
  });

  it("says nothing about a folder that is no checkout of a Node project", () => {
    const { ws, checkout } = files();
    rmSync(join(checkout, ".git"), { recursive: true });
    expect(dependencyFolders(ws)).toEqual({ folders: [], skipped: [] });
  });

  it.each([
    ["has no lockfile", (c: string) => rmSync(join(c, "package-lock.json"))],
    ["is a link", (c: string) => symlinkSync(root, join(c, "node_modules"))],
    ["is a file", (c: string) => writeFileSync(join(c, "node_modules"), "x")],
    ["has files", (c: string) => (mkdirSync(join(c, "node_modules")), writeFileSync(join(c, "node_modules", "a"), "x"))],
  ])("skips a checkout when it %s", (_what, change) => {
    const { ws, checkout } = files();
    change(checkout);
    const got = dependencyFolders(ws);
    expect(got.folders).toEqual([]);
    expect(got.skipped.map((s) => s.folder)).toEqual(["node_modules"]);
  });

  it("does not follow a repo/ that is a link", () => {
    const other = files();
    const ws = join(root, `ws${n++}`);
    mkdirSync(ws);
    symlinkSync(other.checkout, join(ws, "repo"));
    expect(dependencyFolders(ws).folders).toEqual([]);
  });

  it("has the same folders as the step runner", () => {
    expect([...RUNNER_FOLDERS]).toEqual([...DEPENDENCY_FOLDERS]);
  });
});

describe("prepareDependencyFolder and verifyIgnored, in a real repository", () => {
  it("shows nothing of node_modules to git status and git add -A, and writes the exclude line once", async () => {
    const dir = repository();
    writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
    expect(prepareDependencyFolder(dir)).toBeUndefined();
    expect(prepareDependencyFolder(dir)).toBeUndefined();
    expect(await verifyIgnored(dir, git(dir))).toBeUndefined();
    writeFileSync(join(dir, "node_modules", "installed.js"), "x");
    sh(dir, "add", "-A");
    expect(sh(dir, "status", "--porcelain")).not.toContain("node_modules");
    expect(readFileSync(join(dir, ".git", "info", "exclude"), "utf8").match(/^\/node_modules$/gm)).toHaveLength(1);
  });

  it("refuses a tracked file, also one that is gone from disk", async () => {
    const dir = repository();
    mkdirSync(join(dir, "node_modules"));
    writeFileSync(join(dir, "node_modules", "kept.js"), "x");
    sh(dir, "add", "-f", "node_modules/kept.js");
    sh(dir, "commit", "-qm", "kept");
    rmSync(join(dir, "node_modules"), { recursive: true });
    expect(prepareDependencyFolder(dir)).toBeUndefined();
    expect(await verifyIgnored(dir, git(dir))).toBe("git tracks files in node_modules");
  });

  it.each(["!node_modules\n", "!/node_modules/some-package\n", "*\n!*/\n!*.js\n"])("refuses a .gitignore that takes the folder back: %j", async (text) => {
    const dir = repository();
    writeFileSync(join(dir, ".gitignore"), text);
    expect(prepareDependencyFolder(dir)).toBeUndefined();
    expect(await verifyIgnored(dir, git(dir))).toBeDefined();
  });

  it("refuses when git cannot be asked", async () => {
    const dir = repository();
    expect(await verifyIgnored(dir, async () => ({ code: null, stdout: Buffer.alloc(0), failed: "no" }))).toBeDefined();
  });

  it("does not write through a linked exclude file or info folder", () => {
    const { checkout } = files();
    const outside = join(root, `outside${n++}`);
    mkdirSync(join(checkout, ".git", "info"));
    writeFileSync(outside, "mine\n");
    symlinkSync(outside, join(checkout, ".git", "info", "exclude"));
    expect(prepareDependencyFolder(checkout)).toBeDefined();
    expect(readFileSync(outside, "utf8")).toBe("mine\n");

    const other = files().checkout;
    const folder = join(root, `outside${n++}`);
    mkdirSync(folder);
    symlinkSync(folder, join(other, ".git", "info"));
    expect(prepareDependencyFolder(other)).toBeDefined();
    expect(existsSync(join(folder, "exclude"))).toBe(false);
  });
});

describe("the lockfiles", () => {
  it.each([
    ["pnpm-lock.yaml", "pnpm install --frozen-lockfile"],
    ["yarn.lock", "yarn install --frozen-lockfile"],
    ["bun.lock", "bun install --frozen-lockfile"],
    ["package-lock.json", "npm ci"],
    ["npm-shrinkwrap.json", "npm ci"],
  ])("%s installs with `%s`", (file, command) => {
    const dir = join(root, `lock${n++}`);
    mkdirSync(dir);
    writeFileSync(join(dir, file), "");
    const how = lockfileInstall(dir)!;
    expect(`${how.program} ${how.args.join(" ")}`).toBe(command);
  });
});

describe("the reports of the steps", () => {
  it("reads plain files of the expected name and shape only", () => {
    const dir = join(root, `results${n++}`);
    mkdirSync(dir);
    const name = (c: string) => `deps-${c.repeat(32)}.json`;
    put(dir, {
      [name("a")]: JSON.stringify({ filled: ["node_modules", "../etc"] }),
      [name("b")]: "not json",
      [name("c")]: JSON.stringify({ filled: ["repo/node_modules"], pad: "x".repeat(2000) }),
      "deps-short.json": JSON.stringify({ filled: ["repo/node_modules"] }),
    });
    writeFileSync(join(root, `linked${n}`), JSON.stringify({ filled: ["repo/node_modules"] }));
    symlinkSync(join(root, `linked${n}`), join(dir, name("d")));
    const got = readDepsReports(dir);
    expect(got.filled).toEqual(["node_modules"]);
    removeDepsReports(got.files);
    expect(readDepsReports(dir).files).toEqual([]);
    expect(existsSync(join(dir, "deps-short.json"))).toBe(true);
  });
});

describe("detect-commands and an empty node_modules", () => {
  const detect = (cwd: string): string => execFileSync(resolve("tools/detect-commands"), ["test"], { cwd, encoding: "utf8" }).trim();

  it("installs for a missing and an empty folder, not for a filled one, and keeps a pinned command", () => {
    const dir = files().checkout;
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "x" } }));
    expect(detect(dir)).toBe("npm ci && npm test");
    mkdirSync(join(dir, "node_modules"));
    expect(detect(dir)).toBe("npm ci && npm test");
    writeFileSync(join(dir, "node_modules", ".package-lock.json"), "{}");
    expect(detect(dir)).toBe("npm test");
    mkdirSync(join(dir, ".claude-factory"));
    writeFileSync(join(dir, ".claude-factory", "config.yaml"), "vars:\n  test_cmd: make check\n");
    expect(detect(dir)).toBe("make check");
  });
});
