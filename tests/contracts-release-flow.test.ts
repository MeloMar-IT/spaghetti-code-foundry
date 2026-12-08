import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contractsEnv, parseContractsSection } from "../src/contracts/config.js";
import { releaseGate, releaseLine, releaseToolEnv } from "../src/contracts/release.js";
import { storyBody } from "../src/contracts/stories.js";
import { runFlow } from "../src/engine/runner.js";
import { loadFlow } from "../src/flow/load.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

const CONFIG = "contracts:\n  paths: [contracts/*.test.js]\n  tools: { gh: nightly, claude: release, codex: release }\n";
const contracts = (text = CONFIG) => {
  const s = parseContractsSection(text);
  if (s.kind !== "ok") throw new Error("bad fixture");
  return s.contracts;
};

describe("the contract check of a release", () => {
  it("runs only with the setting on, a release tool declared and green checks", () => {
    const o = { settingOn: true, checksFailed: false, contracts: contracts() };
    expect(releaseGate(o)).toBe("on");
    expect(releaseGate({ ...o, settingOn: false })).toContain("contracts.release is off");
    expect(releaseGate({ ...o, contracts: contracts("contracts:\n  paths: [a]\n  tools: { gh: nightly }\n") })).toContain("no release tools");
    expect(releaseGate({ ...o, checksFailed: true })).toContain("checks failed");
    expect(contractsEnv(true, ["git"], { release: false, release_tools: ["claude", "git"] })).toMatchObject({ FACTORY_CONTRACTS_RELEASE: "off", FACTORY_CONTRACTS_RELEASE_TOOLS: "claude,git" });
  });

  it("gives a paid tool only its own sign-in, and skips a tool that is not installed or not signed in", () => {
    const env = { FOUNDRY_CONTRACT_ANTHROPIC_API_KEY: "a", FOUNDRY_CONTRACT_OPENAI_API_KEY: "o" };
    const yes = () => true;
    expect(releaseToolEnv("claude", env, yes)).toEqual({ env: { FOUNDRY_CONTRACT_PAID: "1", ANTHROPIC_API_KEY: "a" } });
    expect(releaseToolEnv("codex", env, yes)).toEqual({ env: { FOUNDRY_CONTRACT_PAID: "1", OPENAI_API_KEY: "o", CODEX_API_KEY: "o" } });
    expect(releaseToolEnv("git", env, yes)).toEqual({ env: { FOUNDRY_CONTRACT_PAID: "1" } });
    expect(releaseToolEnv("claude", {}, yes)).toEqual({ skip: expect.stringContaining("no login") });
    expect(releaseToolEnv("claude", env, () => false)).toEqual({ skip: "claude is not installed" });
  });

  it("writes one line, and a story that names the release run", () => {
    expect(releaseLine(["claude", "gh"], new Map([["claude", 7]]))).toBe("Contract check: the fake no longer matches the real tool for claude (story #7), gh (no story could be filed). This does not hold the release.");
    expect(storyBody({ tool: "claude", outcome: "differs" }, { release: true })).toContain("The release contract run");
  });
});

// release-daily with the fake gh, claude and codex, and a fake npx as the runner of the contract files.
describe("release-daily with contract suites", { timeout: 120_000 }, () => {
  let gh: ReturnType<typeof fakeGithub>;
  beforeEach(() => {
    gh = fakeGithub();
    const bin = join(gh.tmp, "bin");
    for (const tool of ["claude", "codex"]) {
      copyFileSync(resolve(`tests/fixtures/fake-${tool}.mjs`), join(bin, tool));
      chmodSync(join(bin, tool), 0o755);
    }
    const script = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    script("npm", "exit 0");
    // The claude suite differs; it keeps what it got in its temp folder.
    script("npx", [
      'env > "$TMPDIR/seen-$(basename "$3" .contract.test.js)"',
      'case "$3" in *claude*) echo "exit code is 0, expected 1 $ANTHROPIC_API_KEY"; exit 1 ;; esac',
      "exit 0",
    ].join("\n"));
    vi.stubEnv("FOUNDRY_CONTRACT_ANTHROPIC_API_KEY", "test-claude-value");
    vi.stubEnv("FOUNDRY_CONTRACT_OPENAI_API_KEY", "");

    const work = mkdtempSync(join(gh.tmp, "w-"));
    const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: work, stdio: "pipe" });
    git("clone", "-q", gh.remote, ".");
    git("checkout", "-q", "-b", "develop");
    const files: Record<string, string> = {
      ".claude-factory/config.yaml": CONFIG,
      "package.json": JSON.stringify({ scripts: { test: "vitest run" } }),
      "contracts/gh.contract.test.js": "",
      "contracts/claude.contract.test.js": "",
      "contracts/codex.contract.test.js": "",
    };
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(work, name)), { recursive: true });
      writeFileSync(join(work, name), text);
    }
    git("add", ".");
    git("commit", "-qm", "Merge #5: add contract suites");
    git("push", "-q", "origin", "develop");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    gh.restore();
  });

  it("files a story for a difference, skips a tool with one line, and still opens the release pull request", async () => {
    const s = await runFlow(loadFlow("release-daily", gh.tmp).flow, { runsDir: join(gh.tmp, "runs"), claudeBin, task: "", repo: gh.tmp, vars: { github_repo: "acme/app", test_cmd: "true" } });
    const out = (id: string) => s.history.find((h) => h.id === id)?.output ?? "";
    expect(s.status).toBe("succeeded");
    expect(out("contracts")).toContain("claude: differs");
    expect(out("contracts")).toContain("gh: match");
    expect(out("contracts").split("\n").filter((l) => l.startsWith("codex:"))).toEqual(["codex: skipped: no login (set FOUNDRY_CONTRACT_OPENAI_API_KEY)"]);

    const made = gh.createdBodies();
    expect(made.map((m) => [m.title, m.labels])).toEqual([["The fake of claude no longer matches claude", []]]);
    expect(made[0]!.body).toContain("<!-- contracts-nightly: claude -->");
    expect(made[0]!.body).not.toContain("test-claude-value");
    expect(out("contracts")).not.toContain("test-claude-value");
    expect(out("release_pr")).toMatch(/^PR: \d+$/m);
    expect(gh.ghLog()).toMatch(/^Contract check: the fake no longer matches the real tool for claude \(story #\d+\)\./m);

    const seen = (tool: string) => readFileSync(join(s.runDir, "contracts", "contracts-tmp", `seen-${tool}`), "utf8");
    expect(seen("claude")).toContain("FOUNDRY_CONTRACT_PAID=1");
    expect(seen("claude")).toContain("ANTHROPIC_API_KEY=test-claude-value");
    expect(seen("gh")).not.toContain("test-claude-value");
    expect(existsSync(join(s.runDir, "contracts", "contracts-tmp", "seen-codex"))).toBe(false);
  });
});
