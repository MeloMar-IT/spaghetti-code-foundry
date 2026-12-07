// The cases of the six contract suites (#1063) and how one case runs against a fake or against the real tool.
// Real side, sandboxed: a temporary HOME and temporary folders, an environment built from scratch (no token of the
// user), and only calls that change nothing outside the sandbox. gh gets a token only from FOUNDRY_CONTRACT_GH_TOKEN.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { exec, realTool, type Answer, type Side } from "./contract.js";

export type Sandbox = { dir: string; home: string };
export type Setup = "git-empty" | "git-commit" | "npm-nolock" | "npm-lock";
/** `{keychain}` in args is the throw-away keychain (security only). */
export type Case = { name: string; args: string[]; input?: string; setup?: Setup; fakeEnv?: Record<string, string>; needsToken?: boolean };
export type Command = { bin: string; args: string[]; env: Record<string, string> };
export type ToolContract = {
  tool: string;
  cases: Case[];
  /** How a side starts: the fake from tests/fixtures, or the real tool at `real`. A skip line when it cannot. */
  command(side: Side, real: string | undefined, sb: Sandbox, c: Case): Command | { skip: string };
};

const fixture = (name: string): string => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
const node = process.execPath;

export function makeSandbox(): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), "scf-contract-"));
  const home = join(dir, "home");
  mkdirSync(home);
  return { dir, home };
}

const baseEnv = (sb: Sandbox): Record<string, string> => ({ PATH: process.env.PATH ?? "", HOME: sb.home, TMPDIR: sb.dir, LC_ALL: "C", LANG: "C" });
const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };

function prepare(setup: Setup | undefined, cwd: string, sb: Sandbox): void {
  if (!setup) return;
  const git = realTool("git");
  if (setup.startsWith("git-") && "path" in git) {
    const run = (...a: string[]) => spawnSync(git.path, a, { cwd, env: { ...baseEnv(sb), ...GIT_ENV }, encoding: "utf8" });
    run("init", "-q", "-b", "main");
    if (setup === "git-commit") run("commit", "-q", "--allow-empty", "-m", "first");
  }
  if (setup === "npm-nolock" || setup === "npm-lock") {
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "x", version: "1.0.0" }));
    if (setup === "npm-lock") {
      const lock = { name: "x", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "x", version: "1.0.0" } } };
      writeFileSync(join(cwd, "package-lock.json"), JSON.stringify(lock));
    }
  }
}

/** Runs one case on one side in a fresh folder, or says why it is skipped. */
export function runCase(tc: ToolContract, side: Side, real: string | undefined, sb: Sandbox, c: Case): Answer | { skip: string } {
  const cwd = mkdtempSync(join(sb.dir, "case-"));
  prepare(c.setup, cwd, sb);
  const cmd = tc.command(side, real, { ...sb }, c);
  if ("skip" in cmd) return cmd;
  return exec(cmd.bin, cmd.args, { cwd, env: cmd.env, input: c.input });
}

const git: ToolContract = {
  tool: "git",
  cases: [
    { name: "version", args: ["--version"] },
    { name: "outside a repository", args: ["rev-parse", "--is-inside-work-tree"] },
    { name: "new repository status", args: ["status", "--porcelain=v1", "-b"], setup: "git-empty" },
    { name: "no commit yet", args: ["rev-parse", "HEAD"], setup: "git-empty" },
    { name: "unknown branch", args: ["checkout", "nope"], setup: "git-commit" },
    { name: "current branch", args: ["branch", "--show-current"], setup: "git-commit" },
    { name: "commit id", args: ["log", "-1", "--format=%H"], setup: "git-commit" },
  ],
  // The fake is the wrapper of tests/fixtures/fake-git.sh; it runs the real git, so the contract says it changes no answer.
  command(side, real, sb, c) {
    const env = { ...baseEnv(sb), ...GIT_ENV };
    if (side === "real") return { bin: real!, args: c.args, env };
    const found = realTool("git");
    return "skip" in found ? found : { bin: "sh", args: [fixture("fake-git.sh"), ...c.args], env: { ...env, FAKE_GIT_REAL: found.path, FAKE_GIT_LOG: "/dev/null" } };
  },
};

const gh: ToolContract = {
  tool: "gh",
  cases: [
    { name: "version", args: ["--version"] },
    { name: "signed out", args: ["repo", "view", "cli/cli", "--json", "name"], fakeEnv: { FAKE_GH_SIGNED_OUT: "1" } },
    { name: "repository found", args: ["repo", "view", "cli/cli", "--json", "name"], fakeEnv: { FAKE_GH_REPO_EXISTS: "1" }, needsToken: true },
    { name: "repository not found", args: ["repo", "view", "cli/no-such-repository-for-contract", "--json", "name"], needsToken: true },
  ],
  command(side, real, sb, c) {
    const env = { ...baseEnv(sb), GH_CONFIG_DIR: join(sb.dir, "gh-config"), GH_PROMPT_DISABLED: "1", NO_COLOR: "1" };
    if (side === "real") {
      const token = process.env.FOUNDRY_CONTRACT_GH_TOKEN;
      if (c.needsToken && !token) return { skip: "FOUNDRY_CONTRACT_GH_TOKEN is not set: this case needs a read-only token: skipped" };
      return { bin: real!, args: c.args, env: c.needsToken && token ? { ...env, GH_TOKEN: token } : env };
    }
    return { bin: "sh", args: [fixture("fake-gh.sh"), ...c.args], env: { ...env, FAKE_GH_LOG: join(sb.dir, "gh.log"), ...c.fakeEnv } };
  },
};

const claude: ToolContract = {
  tool: "claude",
  cases: [
    { name: "version", args: ["--version"] },
    { name: "auth status signed out", args: ["auth", "status"] },
    { name: "prompt signed out", args: ["-p", "--output-format", "stream-json", "--verbose"], input: "SAY ok" },
  ],
  command(side, real, sb, c) {
    if (side === "real") return { bin: real!, args: c.args, env: { ...baseEnv(sb), CLAUDE_CONFIG_DIR: join(sb.dir, "claude") } };
    return { bin: node, args: [fixture("fake-claude.mjs"), ...c.args], env: { ...baseEnv(sb), FAKE_CLAUDE_AUTH_FILE: join(sb.dir, "no-login") } };
  },
};

const codex: ToolContract = {
  tool: "codex",
  cases: [
    { name: "version", args: ["--version"] },
    { name: "login status signed out", args: ["login", "status"] },
    { name: "exec options", args: ["exec", "--help"] },
  ],
  command(side, real, sb, c) {
    const home = join(sb.dir, "codex");
    mkdirSync(home, { recursive: true });
    if (side === "real") return { bin: real!, args: c.args, env: { ...baseEnv(sb), CODEX_HOME: home } };
    return { bin: node, args: [fixture("fake-codex.mjs"), ...c.args], env: { ...baseEnv(sb), CODEX_HOME: home, FAKE_CODEX_AUTH_FILE: join(sb.dir, "no-login") } };
  },
};

const SVC = ["-s", "contract-service", "-a", "contract-account"];
const security: ToolContract = {
  tool: "security",
  cases: [
    { name: "find missing item", args: ["find-generic-password", ...SVC, "-w", "{keychain}"] },
    { name: "delete missing item", args: ["delete-generic-password", ...SVC, "{keychain}"] },
    { name: "dump empty keychain", args: ["dump-keychain", "{keychain}"] },
    { name: "unknown command", args: ["nonsense", "{keychain}"] },
  ],
  command(side, real, sb, c) {
    const keychain = join(sb.dir, "contract.keychain");
    const fill = (a: string[]) => a.map((x) => (x === "{keychain}" ? keychain : x));
    if (side === "fake") return { bin: node, args: [fixture("fake-security.mjs"), ...fill(c.args)], env: { ...baseEnv(sb), FAKE_KEYCHAIN_FILE: join(sb.dir, "items.json") } };
    // A keychain of its own in the sandbox, never the login keychain; the call always names it.
    spawnSync(real!, ["create-keychain", "-p", "contract-pass", keychain], { env: baseEnv(sb), stdio: "ignore", timeout: 30_000 });
    return { bin: real!, args: fill(c.args), env: baseEnv(sb) };
  },
};

const npm: ToolContract = {
  tool: "npm",
  cases: [
    { name: "version", args: ["--version"] },
    { name: "outdated", args: ["outdated", "--json", "--registry=https://registry.npmjs.org/", "--no-update-notifier"], setup: "npm-lock" },
    { name: "audit", args: ["audit", "--json", "--no-update-notifier"], setup: "npm-lock" },
    { name: "audit without a lock file", args: ["audit", "--json", "--no-update-notifier"], setup: "npm-nolock" },
    { name: "ci", args: ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--registry=https://registry.npmjs.org/", "--no-update-notifier"], setup: "npm-lock" },
    { name: "ci without a lock file", args: ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--no-update-notifier"], setup: "npm-nolock" },
    { name: "unknown command", args: ["frobnicate"], setup: "npm-lock" },
  ],
  command(side, real, sb, c) {
    const env = { ...baseEnv(sb), npm_config_cache: join(sb.dir, "npm-cache"), npm_config_update_notifier: "false" };
    if (side === "real") return { bin: real!, args: c.args, env };
    return { bin: node, args: [fixture("fake-npm.mjs"), ...c.args], env };
  },
};

export const TOOLS: Record<string, ToolContract> = { git, gh, claude, codex, security, npm };
