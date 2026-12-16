// The GitHub container of a run (#1522): the service's two operations, the checks of the shared folders, and the engine's side.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkoutProblem, inGithubContainer, removeLinks, safeGitEnv, branchFileProblem } from "../src/containers/github-box.js";
import { type StepContainer, stepRequest } from "../src/containers/run-steps.js";
import { sweepContainers } from "../src/containers/service.js";
import { type Harness, NAME, drive, harness, makeRoot } from "./containers-helpers.js";

const root = makeRoot();
afterAll(() => rmSync(root, { recursive: true, force: true }));

const GITHUB = `${NAME}-github`;

async function started(): Promise<Harness> {
  const h = harness(root);
  expect(await h.req({ op: "start", runId: "r1" })).toEqual({ ok: true, state: "running" });
  for (const sub of ["requests", "results"]) mkdirSync(join(h.runDir, "container-github", sub), { recursive: true });
  return h;
}

describe("the service", () => {
  it("pauses the run container and starts one with exchange folders of its own, no cache and the same image", async () => {
    const h = await started();
    expect(await h.req({ op: "github-start", runId: "r1" })).toEqual({ ok: true, state: "running" });
    expect(h.mem.boxes.get(NAME)?.status).toBe("paused");
    const a = h.mem.calls.filter((c) => c[0] === "run").at(-1) ?? [];
    expect(a).toContain(GITHUB);
    expect(a).toContain("scf.role=github");
    expect(a[a.indexOf("--network") + 1]).toBe(NAME);
    expect(a[a.indexOf("--entrypoint") + 2]).toMatch(/^sha256:|scf-run/);
    const mounts = a.filter((_, i) => a[i - 1] === "--mount");
    expect(mounts.some((m) => m.includes("/scf/cache/"))).toBe(false);
    for (const m of mounts.filter((m) => m.includes("target=/scf/requests") || m.includes("target=/scf/results"))) expect(m).toContain("/container-github/");
  });

  it("runs a step in the GitHub container, and lets the run container go on when it is removed", async () => {
    const h = await started();
    await h.req({ op: "github-start", runId: "r1" });
    const id = "a".repeat(32);
    expect(await h.req({ op: "exec", runId: "r1", stepId: id, github: true })).toEqual({ ok: true });
    const exec = h.mem.calls.find((c) => c[0] === "exec" && c.includes(id)) ?? [];
    const { createHash } = await import("node:crypto");
    expect(exec).toContain(createHash("sha256").update(`box:${h.mem.boxes.get(GITHUB)!.id}`).digest("hex"));
    expect(await h.req({ op: "github-stop", runId: "r1" })).toEqual({ ok: true, state: "stopped" });
    expect(h.mem.boxes.has(GITHUB)).toBe(false);
    expect(h.mem.boxes.get(NAME)?.status).toBe("running");
    await h.req({ op: "stop", runId: "r1" });
  });

  it("keeps the run container paused when the GitHub container cannot be removed", async () => {
    const h = await started();
    await h.req({ op: "github-start", runId: "r1" });
    h.mem.fail.add("rm");
    expect(await h.req({ op: "github-stop", runId: "r1" })).toMatchObject({ ok: false });
    expect(h.mem.boxes.get(NAME)?.status).toBe("paused");
    h.mem.fail.clear();
    await h.req({ op: "stop", runId: "r1" });
    expect([...h.mem.boxes.values()].filter((b) => b.labels["scf.role"] !== "egress")).toEqual([]);
  });

  it("refuses a GitHub container for a run that has no run container", async () => {
    const h = harness(root);
    expect(await h.req({ op: "github-start", runId: "r1" })).toMatchObject({ ok: false, error: expect.stringMatching(/not running/) });
  });

  it("sweeps a GitHub container away when nothing drives its run, and leaves it while something does", async () => {
    const h = await started();
    await h.req({ op: "github-start", runId: "r1" });
    drive(h.runDir);
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.has(GITHUB)).toBe(true);
    rmSync(join(h.runDir, "driver.lock"));
    await sweepContainers(h.o, h.st);
    expect(h.mem.boxes.has(GITHUB)).toBe(false);
    expect(existsSync(join(h.runDir, "container-github"))).toBe(false);
  });
});

function checkout(name: string): string {
  const ws = join(root, name);
  execFileSync("git", ["init", "-q", ws]);
  execFileSync("git", ["-C", ws, "config", "remote.origin.url", "https://github.com/o/r.git"]);
  return ws;
}

describe("the checks of the shared folders", () => {
  it("accepts a plain checkout of the run's repository, and a workspace with none", () => {
    expect(checkoutProblem(checkout("plain"), "https://github.com/O/R")).toBeUndefined();
    expect(checkoutProblem(join(root, "nothing-here"))).toBeUndefined();
  });

  it.each([
    ["core.fsmonitor", "touch x"],
    ["filter.a.clean", "touch x"],
    ["include.path", "/tmp/x"],
    ["url.https://evil.invalid/.insteadOf", "https://github.com/"],
  ])("refuses the setting %s", (key, value) => {
    const ws = checkout(`bad-${key.replace(/\W/g, "")}`);
    execFileSync("git", ["-C", ws, "config", key, value]);
    expect(checkoutProblem(ws)).toMatch(/not allowed/);
  });

  it("refuses another repository as origin, and a .git that is a link or a file", () => {
    expect(checkoutProblem(checkout("other"), "https://github.com/o/else")).toMatch(/another repository/);
    const ws = join(root, "linked");
    mkdirSync(ws);
    writeFileSync(join(ws, ".git"), "gitdir: /elsewhere\n");
    expect(checkoutProblem(ws)).toMatch(/not a folder/);
  });

  it("refuses a repository inside the workspace, at any depth", () => {
    const ws = checkout("nested");
    execFileSync("git", ["init", "-q", join(ws, "a", "sub")]);
    expect(checkoutProblem(ws)).toMatch(/another repository at "a\/sub\/.git"/);
  });

  it("checks the checkout in repo/ like the one at the top", () => {
    const ws = join(root, "in-repo");
    execFileSync("git", ["init", "-q", join(ws, "repo")]);
    expect(checkoutProblem(ws)).toBeUndefined();
    execFileSync("git", ["-C", join(ws, "repo"), "config", "filter.a.clean", "touch x"]);
    expect(checkoutProblem(ws)).toMatch(/in repo\/: .*not allowed/);
  });

  it("refuses a .git that git would pass over, and another place that names origin", () => {
    const hollow = checkout("hollow");
    rmSync(join(hollow, ".git", "HEAD"));
    expect(checkoutProblem(hollow)).toMatch(/not a complete repository/);
    const remotes = checkout("remotes");
    mkdirSync(join(remotes, ".git", "remotes"), { recursive: true });
    writeFileSync(join(remotes, ".git", "remotes", "origin"), "URL: https://github.com/o/else\n");
    expect(checkoutProblem(remotes)).toMatch(/\.git\/remotes/);
  });

  it("switches the checkout's hooks off when no hooks folder is set", () => {
    const env: Record<string, string | undefined> = {};
    safeGitEnv(env);
    expect(Object.values(env)).toContain("core.hooksPath");
    expect(Object.values(env)).toContain("/dev/null");
  });

  it.each(["--no-verify", "+x:main", "a b", "x:refs/heads/main"])("refuses the saved branch name %s", (name) => {
    const dir = join(root, `branch-${name.replace(/\W/g, "")}`);
    mkdirSync(dir);
    writeFileSync(join(dir, "feature-branch"), `${name}\n`);
    expect(branchFileProblem(dir)).toMatch(/does not hold a branch name/);
  });

  it("leaves the server's GitHub sign-in out of a step in the run container", () => {
    const { box } = runBox("no-bot");
    const r = stepRequest(box, "a".repeat(32), { cmd: "sh", args: [], cwd: join(box.runDir, "workspace"), stdin: "", env: { GH_TOKEN: "bot-token-value", GITHUB_TOKEN: "host-token-value" } });
    expect(JSON.stringify(r)).not.toContain("token-value");
  });

  it("refuses a repo/ folder that is a link", () => {
    const ws = join(root, "linked-repo");
    mkdirSync(ws);
    symlinkSync("/scf/files", join(ws, "repo"));
    expect(checkoutProblem(ws)).toMatch(/is a link/);
  });

  it("removes links from the run's files and keeps the files", () => {
    const dir = join(root, "files");
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "sub", "plan.md"), "x");
    symlinkSync("/proc/self/environ", join(dir, "sub", "issue-body.md"));
    removeLinks(dir);
    expect(existsSync(join(dir, "sub", "plan.md"))).toBe(true);
    expect(() => execFileSync("test", ["-L", join(dir, "sub", "issue-body.md")])).toThrow();
  });

  it("adds its git settings after those the step has", () => {
    const env: Record<string, string | undefined> = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/h" };
    safeGitEnv(env);
    expect(env).toMatchObject({ GIT_CONFIG_COUNT: "5", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_KEY_1: "core.fsmonitor", GIT_CONFIG_VALUE_1: "false" });
  });
});

function runBox(name: string, answers: Record<string, { ok: boolean; error?: string }> = {}): { box: StepContainer; ops: string[] } {
  const runDir = join(root, name);
  for (const d of ["workspace", "files"]) mkdirSync(join(runDir, d), { recursive: true });
  const ops: string[] = [];
  const client = {
    request: async (r: { op: string }) => {
      ops.push(r.op);
      if (r.op === "github-start") mkdirSync(join(runDir, "container-github", "results"), { recursive: true }), writeFileSync(join(runDir, "container-github", "results", "ready"), "{}");
      return (answers[r.op] ?? { ok: true }) as { ok: true };
    },
  };
  const box: StepContainer = { runId: "r1", runDir, requestsDir: join(runDir, "container", "requests"), resultsDir: join(runDir, "container", "results"), roots: [{ host: join(runDir, "workspace"), target: "/work" }], relayScript: "relay", client, commands: "keep", credentialRefs: new Map([["ai-secret-value", "claude"]]), keyVars: ["ANTHROPIC_API_KEY"] };
  return { box, ops };
}

describe("the engine's side", () => {
  it("gives the step a container without the AI sign-in, and removes it after", async () => {
    const { box, ops } = runBox("engine");
    let request: { env: Record<string, string>; credentials?: unknown } | undefined;
    await inGithubContainer(box, { log: () => {} }, async (g) => {
      expect(g.github).toBe(true);
      expect(g.requestsDir).toContain("container-github");
      request = stepRequest(g, "a".repeat(32), { cmd: "sh", args: [], cwd: join(box.runDir, "workspace"), stdin: "", env: { ANTHROPIC_API_KEY: "ai-secret-value", OTHER: "ai-secret-value", GH_TOKEN: "repo-token-value", GH_CONFIG_DIR: "/var/x" } }) as never;
    });
    expect(request!.env).toMatchObject({ GH_TOKEN: "repo-token-value", GH_CONFIG_DIR: "/tmp/scf-gh" });
    expect(JSON.stringify(request)).not.toContain("ai-secret-value");
    expect(request!.credentials).toBeUndefined();
    expect(ops).toEqual(["github-start", "github-stop"]);
    expect(existsSync(join(box.runDir, "container-github"))).toBe(false);
  });

  it("does not run the step for a checkout it cannot trust, and still removes the container", async () => {
    const { box, ops } = runBox("untrusted");
    execFileSync("git", ["init", "-q", join(box.runDir, "workspace")]);
    execFileSync("git", ["-C", join(box.runDir, "workspace"), "config", "core.fsmonitor", "touch x"]);
    await expect(inGithubContainer(box, { log: () => {} }, async () => { throw new Error("must not run"); })).rejects.toThrow(/sign-in is not given/);
    expect(ops).toEqual(["github-start", "github-stop"]);
  });

  it("fails the step when the service refuses, or cannot remove the container", async () => {
    await expect(inGithubContainer(runBox("refused", { "github-start": { ok: false, error: "no" } }).box, { log: () => {} }, async () => 1)).rejects.toThrow(/could not be started: no/);
    await expect(inGithubContainer(runBox("stuck", { "github-stop": { ok: false, error: "busy" } }).box, { log: () => {} }, async () => 1)).rejects.toThrow(/could not be removed: busy/);
  });
});
