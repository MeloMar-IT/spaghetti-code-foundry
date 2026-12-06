import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { toolDependencyDirs } from "../src/engine/guards.js";

let tmp: string;
let work: string;
const git = (...a: string[]) =>
  execFileSync("git", a, { cwd: work, stdio: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });

beforeEach(() => {
  if (!existsSync(resolve("dist/flow/check-changed.js"))) throw new Error("dist/flow/check-changed.js is missing — run `npm run build` first");
  tmp = mkdtempSync(join(tmpdir(), "flow-tool-"));
  work = join(tmp, "work");
  mkdirSync(join(work, ".claude-factory", "flows"), { recursive: true });
  git("init", "-q", "-b", "develop");
  git("commit", "-qm", "start", "--allow-empty");
  git("update-ref", "refs/remotes/origin/develop", "HEAD");
  writeFileSync(join(work, ".claude-factory/flows/x.yaml"), "name: x\nsteps:\n  - {id: a, type: shell, run: 'true', on_success: end}\n  - {id: lost, type: shell, run: 'true'}\n");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const run = (tool = resolve("tools/flow-check"), env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [tool], { cwd: work, encoding: "utf8", env: { PATH: process.env.PATH, FACTORY_VAR_DEVELOP_BRANCH: "develop", ...env } });

/** A copy of the tool as it lies in a container; without `full`, only the tool itself. */
const layout = (full: boolean) => {
  const root = join(tmp, "layout");
  mkdirSync(join(root, "tools"), { recursive: true });
  cpSync(resolve("tools/flow-check"), join(root, "tools", "flow-check"));
  // node needs to know that the tool is a module
  cpSync(resolve("package.json"), join(root, "package.json"));
  cpSync(resolve("package.json"), join(root, "tools", "package.json"));
  if (full) {
    cpSync(resolve("dist"), join(root, "dist"), { recursive: true });
    for (const { name, dir } of toolDependencyDirs()) cpSync(dir, join(root, "node_modules", name), { recursive: true });
  }
  return join(root, "tools", "flow-check");
};

describe("tools/flow-check", () => {
  it("prints the warnings and exits 0", () => {
    const r = run();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("flow check: 1 flow file checked — 1 warning");
    expect(r.stdout).toContain('nothing reaches step "lost"');
  });

  it("is off by the variable or the config file, without loading the library", () => {
    const tool = layout(false);
    const byVar = run(tool, { FACTORY_VAR_FLOW_CHECK: "no" });
    expect([byVar.status, byVar.stdout]).toEqual([0, "flow check: off (flow_check is no)\n"]);
    writeFileSync(join(work, ".claude-factory/config.yaml"), "vars:\n  flow_check: off\n");
    const byFile = run(tool, { FACTORY_VAR_FLOW_CHECK: "yes" });
    expect([byFile.status, byFile.stdout]).toEqual([0, "flow check: off (flow_check is off in .claude-factory/config.yaml)\n"]);
  });

  it("exits 3 with one line when the library cannot be loaded", () => {
    const r = run(layout(false));
    expect(r.status, r.stderr).toBe(3);
    expect(r.stdout.trim().split("\n")).toHaveLength(1);
    expect(r.stdout).toContain("flow check: could not run — the Foundry library could not be loaded");
  });

  it("works with only tools, dist, package.json, yaml and zod, as in a container", () => {
    const r = run(layout(true));
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("1 warning");
  });
});
