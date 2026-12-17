import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sandboxAvailable } from "../src/engine/os-sandbox.js";
import { runFlow } from "../src/engine/runner.js";
import { loadFlow } from "../src/flow/load.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

// The flow contracts-nightly with the fake gh, a fixture repository and fake npm and npx (the runner of the contract files).
let gh: ReturnType<typeof fakeGithub>;
beforeEach(() => {
  gh = fakeGithub();
  const script = (name: string, body: string) => {
    const f = join(gh.tmp, "bin", name);
    writeFileSync(f, `#!/bin/sh\n${body}\n`);
    chmodSync(f, 0o755);
  };
  script("npm", "exit 0");
  // The suite of the fixture: it keeps what it got in its temp folder, tries to write outside the run folder, and answers as the file `differs` says.
  script("npx", [
    'env > "$TMPDIR/seen"',
    `(echo x > "${gh.tmp}/outside") 2>/dev/null`,
    `if [ -e "${gh.tmp}/differs" ]; then echo "exit code is 1, expected 0"; echo "token ghp_${"a".repeat(36)} $FOUNDRY_CONTRACT_GH_TOKEN"; exit 1; fi`,
    "exit 0",
  ].join("\n"));
  Object.assign(process.env, { GH_TOKEN: "server-token-value", ANTHROPIC_API_KEY: "paid-key-value", FOUNDRY_CONTRACT_PAID: "1", FOUNDRY_CONTRACT_GH_TOKEN: "read-only-value" });
});
afterEach(() => gh.restore());

function addFiles(files: Record<string, string>) {
  const work = mkdtempSync(join(gh.tmp, "w-"));
  const git = (...a: string[]) => execFileSync("git", a, { cwd: work, stdio: "pipe" });
  git("clone", "-q", gh.remote, ".");
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(work, name)), { recursive: true });
    writeFileSync(join(work, name), text);
  }
  git("add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "add files");
  git("push", "-q", "origin", "main");
}
const REPO = {
  ".claude-factory/config.yaml": "contracts:\n  paths: [contracts/*.test.js]\n  tools: { gh: nightly, claude: release }\n",
  "package.json": JSON.stringify({ scripts: { test: "vitest run" } }),
  "package-lock.json": "{}",
  "contracts/gh.contract.test.js": "",
  "contracts/claude.contract.test.js": "",
};
const run = () => runFlow(loadFlow("contracts-nightly", gh.tmp).flow, { runsDir: join(gh.tmp, "runs"), claudeBin, task: "", repo: gh.tmp, vars: { github_repo: "acme/app" } });
const out = (s: { history: { id: string; output: string }[] }, id: string) => s.history.find((h) => h.id === id)?.output ?? "";

describe("contracts-nightly flow", { timeout: 60_000 }, () => {
  it("files one story for a difference and fails; a second difference files nothing new; a clean run is green", async () => {
    addFiles(REPO);
    writeFileSync(join(gh.tmp, "differs"), "");

    const first = await run();
    expect(first.status).toBe("failed");
    expect(first.history.map((h) => h.id)).toEqual(["clone", "check_contracts", "file_stories"]);
    expect(out(first, "check_contracts")).toContain("gh: differs");
    // only the nightly tools of the repository run: claude is not one
    expect(out(first, "check_contracts")).not.toContain("claude");
    const made = gh.createdBodies();
    expect(made.map((m) => [m.title, m.labels])).toEqual([["The fake of gh no longer matches gh", []]]);
    expect(made[0]!.body).toContain("exit code is 1, expected 0");
    expect(made[0]!.body).toContain("<!-- contracts-nightly: gh -->");
    expect(made[0]!.body).not.toMatch(/ghp_a|read-only-value/);

    // the suite had its own HOME in the run folder, only the read-only token, and no switch for paid tools
    const seen = readFileSync(join(first.runDir, "contracts-tmp", "seen"), "utf8");
    expect(seen).toContain(`HOME=${join(first.runDir, "contracts-home")}`);
    expect(seen).toContain("FOUNDRY_CONTRACT=real");
    expect(seen).toContain("FOUNDRY_CONTRACT_GH_TOKEN=read-only-value");
    expect(seen).not.toMatch(/server-token-value|paid-key-value|FOUNDRY_CONTRACT_PAID|FAKE_GH_/);
    if (process.platform === "darwin" && sandboxAvailable()) expect(existsSync(join(gh.tmp, "outside"))).toBe(false);

    const second = await run();
    expect(second.status).toBe("failed");
    expect(out(second, "file_stories")).toContain("Already filed: gh is in open #");
    expect(gh.createdBodies()).toHaveLength(1);

    execFileSync("rm", [join(gh.tmp, "differs")]);
    const clean = await run();
    expect(clean.status).toBe("succeeded");
    expect(out(clean, "file_stories").trim()).toBe("contracts: every fake matches its tool");
    expect(gh.createdBodies()).toHaveLength(1);
  });
});

describe("contracts-nightly tool", () => {
  const TOOL = resolve("tools/contracts-nightly");
  /** Both steps in a folder with repo/, without the engine. */
  const both = (files: Record<string, string>, env: Record<string, string> = {}) => {
    const ws = mkdtempSync(join(gh.tmp, "ws-"));
    mkdirSync(join(ws, "repo"));
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(ws, "repo", name)), { recursive: true });
      writeFileSync(join(ws, "repo", name), text);
    }
    const step = (cmd: string) => spawnSync("node", [TOOL, cmd, ws], { cwd: ws, encoding: "utf8", env: { ...process.env, ...env } });
    const check = step("check");
    const file = step("file");
    return { check: check.status, file: file.status, line: file.stdout.trim() };
  };

  it("ends green with one line that says why: no contracts, turned off, no nightly tool, tool skipped", () => {
    expect(both({})).toEqual({ check: 0, file: 0, line: expect.stringContaining("no contracts section") });
    expect(both(REPO, { FACTORY_CONTRACTS: "off" })).toEqual({ check: 0, file: 0, line: expect.stringContaining("turned off in the Foundry settings") });
    expect(both(REPO, { FACTORY_CONTRACTS_NIGHTLY_TOOLS: "git" })).toEqual({ check: 0, file: 0, line: expect.stringContaining("none of the nightly tools (git)") });
    const noFile = { ...REPO, ".claude-factory/config.yaml": "contracts:\n  paths: [contracts/*.test.js]\n  tools: { git: nightly }\n" };
    expect(both(noFile)).toEqual({ check: 0, file: 0, line: "contracts: no difference found; not checked: git (no contract file names this tool)" });
    expect(gh.createdBodies()).toEqual([]);
  });
});
