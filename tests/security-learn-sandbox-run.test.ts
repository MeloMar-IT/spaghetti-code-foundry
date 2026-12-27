import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createUser } from "../src/auth/users.js";
import { ConfigSchema } from "../src/config.js";
import { resetSandboxCache } from "../src/engine/os-sandbox.js";
import { runFlow } from "../src/engine/runner.js";
import { loadFlow, parseFlow } from "../src/flow/load.js";
import { linuxTeamProblem } from "../src/platform/linux-sandbox.js";
import { emptyStore, repoKey, ruleKey, storeContent, type SecurityStore } from "../src/security-learn.js";
import { claudeBin } from "./helpers/fake-github.js";
import { copyStories, scanStories } from "./helpers/security-stories.js";
import { TEST_PASSWORD } from "./helpers/session.js";

// The security-learning steps of a team's run (#1987): the step is in the OS sandbox and cannot open its workspace's store, yet it claims a
// due rule through the engine's request folder. The flow is named like the built-in one and counts as shipped for this test only.
// test-budget: each case runs a real run in the OS sandbox (a few sandboxed shell steps); the chain case also runs the fast scan of three stories (three node processes).
vi.mock("../src/engine/guards.js", async (original) => {
  const real = await original<typeof import("../src/engine/guards.js")>();
  return { ...real, isShippedFlow: (f: { name?: string } | undefined) => f?.name === "release-daily" };
});

const basic =
  process.platform === "darwin"
    ? spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], { stdio: "ignore" }).status === 0
    : process.platform === "linux" && linuxTeamProblem() === undefined;
if (!basic) console.warn("security-learn-sandbox-run tests skipped: the OS sandbox does not work here");

const VARS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "FACTORY_HOME", "FACTORY_LOCK_DIR", "SCF_LOCK_DIR", "SCF_USER_SANDBOX", "FACTORY_USER_SANDBOX"];
const saved: Record<string, string | undefined> = {};
const KEY = ruleKey("fk", "fx/r") as string;
let data: string;
let scanRoot: string | undefined;
let repo: string;
let admin: { id: string };

const seed = (workspace: string): string => {
  const file = join(data, "workspaces", workspace, "security-rules.json");
  mkdirSync(join(data, "workspaces", workspace), { recursive: true });
  const store: SecurityStore = emptyStore();
  store.repos[repoKey("acme/app")] = { rules: { [KEY]: { stories: ["issue:1", "issue:2", "issue:3"], samples: ["bad thing"], first: "2026-01-01T00:00:00.000Z", last: "2026-01-01T00:00:00.000Z", tries: 0 } } };
  writeFileSync(file, storeContent(store));
  return file;
};

describe.skipIf(!basic)("a team's security_learn step in the OS sandbox", () => {
  beforeEach(async () => {
    for (const k of VARS) saved[k] = process.env[k];
    data = realpathSync(mkdtempSync(join(tmpdir(), "sec-sandbox-")));
    process.env.FACTORY_HOME = data;
    process.env.FACTORY_LOCK_DIR = join(data, "locks");
    process.env.SCF_LOCK_DIR = join(data, "locks");
    process.env.ANTHROPIC_API_KEY = "dummy-anthropic-value";
    process.env.OPENAI_API_KEY = "dummy-openai-value";
    delete process.env.SCF_USER_SANDBOX;
    delete process.env.FACTORY_USER_SANDBOX;
    repo = join(data, "repo");
    mkdirSync(repo, { recursive: true });
    mkdirSync(join(data, "runs"), { recursive: true });
    writeFileSync(join(data, "config.yaml"), "workspaces:\n  - {id: team-a, name: Team A, hosts: [repo.example.test]}\n  - {id: team-b, name: Team B}\n");
    resetSandboxCache();
    admin = await createUser({ name: "Admin", email: "admin@example.com", password: TEST_PASSWORD, role: "admin" });
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetSandboxCache();
    rmSync(data, { recursive: true, force: true });
    if (scanRoot) rmSync(scanRoot, { recursive: true, force: true });
    scanRoot = undefined;
  });

  it("claims a due rule in its own workspace's store, cannot read the store itself, and no other store is touched", async () => {
    const teamA = seed("team-a");
    const teamB = seed("team-b");
    const before = readFileSync(teamB, "utf8");
    const learn = [
      "git init -q -b develop",
      "printf '# Project\\n' > CLAUDE.md",
      "git add CLAUDE.md",
      "git -c user.name=t -c user.email=t@example.invalid commit -q -m first",
      "git update-ref refs/remotes/origin/develop HEAD",
      `cat "${teamA}" > /dev/null 2>&1 && echo "store:readable" || echo "store:denied"`,
      'env -u FACTORY_NO_PUSH node "$FACTORY_TOOLS/security-learn.mjs" choose "{{run.dir}}"',
    ].join("\n");
    const step = (id: string, cmd: string) => `  - id: ${id}\n    type: shell\n    run: |\n${cmd.split("\n").map((l) => `      ${l}`).join("\n")}\n`;
    const flow = parseFlow(`name: release-daily\nworkspace: empty\nvars: { github_repo: acme/app, security_learn_stories: "3" }\nsteps:\n${step("security_learn", learn)}${step("other", 'echo "var:${FACTORY_SECURITY_LEARN_REQUESTS-unset}"')}`, "release-daily.yaml");
    const s = await runFlow(flow, {
      task: "idea", repo, runsDir: join(data, "runs"), claudeBin, codexBin: resolve("tests/fixtures/fake-codex.mjs"),
      vars: { github_repo: "acme/app", security_learn_stories: "3" },
      config: ConfigSchema.parse({ protected_branches: [], bot: { name: "Bot", email: "bot@example.com" } }), owner: admin.id, workspace: "team-a",
    });
    const out = (id: string) => (s.history.find((h) => h.id === id)?.output ?? "").trim();
    expect(s.status, out("security_learn")).toBe("succeeded");
    expect(out("security_learn")).toContain("store:denied");
    expect(out("security_learn")).toContain("SECURITY LEARN: write — 1 rules");
    const store = JSON.parse(readFileSync(teamA, "utf8")) as SecurityStore;
    expect(store.repos[repoKey("acme/app")]?.rules[KEY]).toMatchObject({ state: "claimed", run: s.runId });
    expect(existsSync(join(data, "security-rules.json"))).toBe(false);
    expect(readFileSync(teamB, "utf8")).toBe(before);
    // only the security steps have the folder; the other step has the variable removed
    expect(out("other")).toBe("var:unset");
  });

  // #1988: the whole chain of a team's run through the channel. The steps that choose, write and check are the shipped ones (the writer and the
  // checker get a fixed answer in their prompt: a team's agent has no FAKE_* variables); the steps that work against the remote (the reconcile
  // and the pull request) are stand-ins with the same ids, so that the channel serves them, but they push and open nothing. The push, the mark
  // and the pull request are covered on the host (tests/security-learn-flow.test.ts) and by tests/security-requests.test.ts.
  it("a team's run counts its own stories through the channel and commits the line", async () => {
    scanRoot = mkdtempSync(join(tmpdir(), "sec-scan-"));
    const scanned = scanStories(scanRoot);
    const teamA = join(data, "workspaces", "team-a");
    const teamB = seed("team-b");
    const before = readFileSync(teamB, "utf8");
    copyStories(scanned, join(teamA, "runs"));
    const shipped = loadFlow("release-daily", data).flow;
    const pick = (id: string) => {
      const s = shipped.steps.find((x) => x.id === id);
      if (!s) throw new Error(`the shipped flow has no step ${id}`);
      return s;
    };
    const indent = (text: string) => text.split("\n").map((l) => `      ${l}`).join("\n");
    const shell = (id: string, next: string, run: string) => `  - id: ${id}\n    type: shell\n    on_success: ${next}\n    on_failure: changes\n    run: |\n${indent(run)}\n`;
    // one valid flow of stand-ins (so that every route names a step); the shipped steps then take the place of three of them
    const stand = parseFlow(
      [
        'name: release-daily\nworkspace: empty\nvars: { github_repo: acme/app, security_learn_stories: "3" }\nsteps:\n',
        shell("security_learn_reconcile", "security_learn", [
          "git init -q -b develop",
          "printf '# Project\\n' > CLAUDE.md",
          "git add CLAUDE.md",
          "git -c user.name=t -c user.email=t@example.invalid commit -q -m first",
          "git update-ref refs/remotes/origin/develop HEAD",
          `cat "${join(teamA, "runs", "s1", "run.json")}" > /dev/null 2>&1 && echo "stories:readable" || echo "stories:denied"`,
          'node "$FACTORY_TOOLS/security-learn.mjs" list "{{run.dir}}"',
        ].join("\n")),
        shell("security_learn", "security_learn_write", "true"),
        shell("security_learn_write", "security_learn", "true"),
        shell("security_learn_check", "security_learn_pr", "true"),
        shell("security_learn_pr", "changes", [
          "git update-ref refs/security-learn/base refs/remotes/origin/develop",
          'node "$FACTORY_TOOLS/security-learn.mjs" commit "{{run.dir}}" refs/security-learn/base',
        ].join("\n")),
        shell("changes", "end", "echo changes"),
      ].join(""),
      "release-daily.yaml",
    );
    const choose = pick("security_learn");
    const writer = pick("security_learn_write");
    const checker = pick("security_learn_check");
    if (choose.type !== "shell" || writer.type !== "claude" || checker.type !== "claude") throw new Error("the shipped steps are not of the expected kinds");
    const only = (id: string) => {
      const step = stand.steps.find((x) => x.id === id);
      if (!step) throw new Error(`no step ${id}`);
      return step;
    };
    const flow = {
      ...stand,
      steps: [
        only("security_learn_reconcile"),
        { ...choose, run: `env -u FACTORY_NO_PUSH ${choose.run}` },
        { ...writer, prompt: "SAY RULE 1: Validate the path before you open any file." },
        { ...checker, prompt: "SAY LINE 1: OK" },
        only("security_learn_pr"),
        only("changes"),
      ],
    };
    const s = await runFlow(flow, {
      task: "idea", repo, runsDir: join(data, "runs"), claudeBin, codexBin: resolve("tests/fixtures/fake-codex.mjs"),
      vars: { github_repo: "acme/app", security_learn_stories: "3" },
      config: ConfigSchema.parse({ protected_branches: [], bot: { name: "Bot", email: "bot@example.com" } }), owner: admin.id, workspace: "team-a",
    });
    const out = (id: string) => (s.history.find((h) => h.id === id)?.output ?? "").trim();
    expect(s.status, s.reason ?? out("security_learn_pr")).toBe("succeeded");
    expect(s.history.map((h) => h.id)).toEqual(["security_learn_reconcile", "security_learn", "security_learn_write", "security_learn", "security_learn_check", "security_learn_pr", "changes"]);
    expect(out("security_learn_reconcile")).toContain("stories:denied");
    expect(out("security_learn_reconcile")).toContain("SECURITY LEARN: nothing — no proposal waits");
    expect(s.history[1]?.output).toMatch(/^SECURITY LEARN: write — 1 rules/);
    expect(s.history[3]?.output).toMatch(/^SECURITY LEARN: check — 1 lines/);
    expect(out("security_learn_pr")).toMatch(new RegExp(`^SECURITY COMMIT: [0-9a-f]{40} security-rules/${s.runId}$`, "m"));
    expect(out("security_learn_pr")).toContain("SECURITY LEARN: ready — 1 lines");
    const store = JSON.parse(readFileSync(join(teamA, "security-rules.json"), "utf8")) as SecurityStore;
    expect(store.repos[repoKey("acme/app")]?.rules[scanned.key]).toMatchObject({ state: "claimed", run: s.runId, branch: `security-rules/${s.runId}`, tries: 0, stories: ["issue:1", "issue:2", "issue:3"] });
    // the commit is a bare object (the step pushes it by its id): it changes only CLAUDE.md, on top of develop
    const sha = /^SECURITY COMMIT: ([0-9a-f]{40}) /m.exec(out("security_learn_pr"))?.[1] ?? "";
    const gitOut = spawnSync("git", ["show", "--format=%P", "--name-only", sha], { cwd: s.workdir, encoding: "utf8", timeout: 30_000 });
    const develop = spawnSync("git", ["rev-parse", "refs/remotes/origin/develop"], { cwd: s.workdir, encoding: "utf8", timeout: 30_000 }).stdout.trim();
    expect(gitOut.stdout.trim().split("\n").map((l) => l.trim()).filter(Boolean)).toEqual([develop, "CLAUDE.md"]);
    expect(existsSync(join(data, "security-rules.json"))).toBe(false);
    expect(readFileSync(teamB, "utf8")).toBe(before);
  });
});
