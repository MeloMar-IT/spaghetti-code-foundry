// No step of a flow gets the deploy token (#1789): Claude, Codex, Copilot and shell steps run while one is stored, and
// the environment each of them had is looked at. Only the server-side deploy call of #1637 part 3 may read it.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setCopilotToken } from "../src/auth/copilot-token.js";
import { DEPLOY_TOKEN_ACCOUNT, DEPLOY_TOKEN_SERVICE, deployTokenRevPath, resetDeployTokenForTests, setDeployToken } from "../src/auth/deploy-token.js";
import { resetRedactCache } from "../src/credentials/redact.js";
import { ConfigSchema } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { liveLogFile } from "../src/engine/state.js";
import { parseFlow } from "../src/flow/load.js";
import { fakeKeychain, type FakeKeychain } from "./helpers/keychain.js";

// Built at run time, so this file holds no token-shaped string.
const DEPLOY = "fake-" + "Dp6".repeat(10);
const COPILOT = "fake-" + "Cp4".repeat(10);
const VARS = ["FACTORY_HOME", "FACTORY_COPILOT_BIN", "COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "DEPLOY_TOKEN"];

let dir: string;
let kc: FakeKeychain;
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "deploy-env-"));
  const wrapper = join(dir, "copilot");
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${resolve("tests/fixtures/fake-copilot.mjs")}" "$@"\n`);
  chmodSync(wrapper, 0o755);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  for (const k of VARS) saved[k] = process.env[k];
  for (const k of VARS) delete process.env[k];
  process.env.FACTORY_HOME = join(dir, "data");
  process.env.FACTORY_COPILOT_BIN = join(dir, "copilot");
  kc = fakeKeychain();
});
afterEach(() => {
  kc.remove();
  for (const k of VARS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("a flow run while a deploy token is stored", () => {
  it("gives no agent step and no shell step the value, and keeps it out of the run files", async () => {
    mkdirSync(process.env.FACTORY_HOME as string, { recursive: true });
    setCopilotToken(COPILOT);
    setDeployToken(DEPLOY);
    const repo = join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    const dumps = { claude: join(dir, "claude.json"), codex: join(dir, "codex.json"), copilot: join(dir, "copilot.json") };
    const flow = parseFlow(`name: t
workspace: inplace
steps:
  - {id: cl, type: claude, skills: off, prompt: "MCP_DUMP ${dumps.claude}"}
  - {id: cx, type: claude, agent: codex, prompt: "ENV_DUMP ${dumps.codex}"}
  - {id: cp, type: claude, agent: copilot, prompt: "ENV_DUMP ${dumps.copilot}"}
  - {id: sh, type: shell, run: "env > shell-env.txt"}
`);
    // the widest case: agents inherit the whole server environment
    const config = ConfigSchema.parse({ isolate_agents: false, protected_branches: [] });
    const s = await runFlow(flow, {
      task: "t",
      repo,
      runsDir: join(dir, "runs"),
      claudeBin: resolve("tests/fixtures/fake-claude.mjs"),
      codexBin: resolve("tests/fixtures/fake-codex.mjs"),
      config,
    });
    expect(s.status, s.reason).toBe("succeeded");

    const files = { ...dumps, shell: join(repo, "shell-env.txt") };
    for (const [name, file] of Object.entries(files)) {
      expect(existsSync(file), `${name} dump`).toBe(true);
      const text = readFileSync(file, "utf8");
      expect(text, `${name} has PATH`).toContain("PATH");
      expect(text, `${name} must not hold the deploy token`).not.toContain(DEPLOY);
    }
    // the dump really captures injected secrets: the Copilot step got its own token
    expect(readFileSync(dumps.copilot, "utf8")).toContain(COPILOT);
    expect(readFileSync(dumps.copilot, "utf8")).not.toContain("DEPLOY");
    for (const text of [readFileSync(join(s.runDir, "run.json"), "utf8"), readFileSync(liveLogFile(s.runDir), "utf8")]) {
      expect(text).not.toContain(DEPLOY);
    }
  });
});

describe("a flow run in a fresh process, with a deploy token stored by the command line", () => {
  it("hides the stored value in a step's output, in run.json and in the live log", async () => {
    mkdirSync(process.env.FACTORY_HOME as string, { recursive: true });
    // stored by another process: this one never set it, and its redactor knows nothing of it
    writeFileSync(kc.file, JSON.stringify({ [`${DEPLOY_TOKEN_SERVICE}\0${DEPLOY_TOKEN_ACCOUNT}`]: DEPLOY }));
    // and the marker that every change of the token leaves
    writeFileSync(deployTokenRevPath(), "{}");
    resetDeployTokenForTests();
    resetRedactCache();
    const repo = join(dir, "repo-fresh");
    mkdirSync(repo, { recursive: true });
    // the value comes from a file, so that only the step's output holds it, not the flow
    writeFileSync(join(repo, "note.txt"), `${DEPLOY}\n`);
    const flow = parseFlow(`name: t
workspace: inplace
steps:
  - {id: sh, type: shell, run: "echo leak; cat note.txt"}
`);
    const s = await runFlow(flow, {
      task: "t",
      repo,
      runsDir: join(dir, "runs-fresh"),
      config: ConfigSchema.parse({ isolate_agents: false, protected_branches: [] }),
    });
    expect(s.status, s.reason).toBe("succeeded");
    const out = s.history.find((h) => h.id === "sh")?.output ?? "";
    expect(out).toContain("leak");
    expect(out).not.toContain(DEPLOY);
    for (const text of [readFileSync(join(s.runDir, "run.json"), "utf8"), readFileSync(liveLogFile(s.runDir), "utf8")]) {
      expect(text).not.toContain(DEPLOY);
    }
  });
});
