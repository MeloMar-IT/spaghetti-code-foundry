import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createUser } from "../src/auth/users.js";
import { ConfigSchema } from "../src/config.js";
import { resetSandboxCache } from "../src/engine/os-sandbox.js";
import { runFlow } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";
import { linuxTeamProblem } from "../src/platform/linux-sandbox.js";
import { emptyStore, repoKey, ruleKey, storeContent, type SecurityStore } from "../src/security-learn.js";
import { claudeBin } from "./helpers/fake-github.js";
import { TEST_PASSWORD } from "./helpers/session.js";

// The security-learning steps of a team's run (#1987): the step is in the OS sandbox and cannot open its workspace's store, yet it claims a
// due rule through the engine's request folder. The flow is named like the built-in one and counts as shipped for this test only.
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
});
