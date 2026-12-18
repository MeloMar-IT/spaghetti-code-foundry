import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";

// Wiring: the arguments the (fake) claude CLI process really gets, for each step of a flow.
const NOTE = "you have no shell of your own";
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "scf-note-"));
  mkdirSync(join(dir, "repo"));
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** The value after `flag` in the arguments of one CLI call; "" when the flag is not there. */
function valueOf(args: string[], flag: string): string {
  const at = args.indexOf(flag);
  return at < 0 ? "" : (args[at + 1] ?? "");
}

/** One line of the fake's arguments file. */
function parseArgs(line: string): string[] {
  const args: unknown = JSON.parse(line);
  if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) throw new Error(`not an argument list: ${line}`);
  return args;
}

describe("read-only note on the Claude call of a flow step", () => {
  it("reaches the CLI of a shell-free read-only step only", async () => {
    // The fake records the arguments of a prompt call only when its sign-in file variable is set; the file exists = signed in.
    const signedIn = join(dir, "signed-in");
    const argsFile = join(dir, "args.jsonl");
    writeFileSync(signedIn, "1");
    vi.stubEnv("FAKE_CLAUDE_AUTH_FILE", signedIn);
    vi.stubEnv("FAKE_CLAUDE_ARGS_FILE", argsFile);
    const flow = parseFlow(`
name: t
workspace: inplace
steps:
  - {id: a, type: claude, prompt: look, permission_mode: dontAsk, allowed_tools: [Read, Glob, Grep]}
  - {id: b, type: claude, prompt: write, permission_mode: acceptEdits}
  - {id: c, type: claude, prompt: diff, permission_mode: plan, allowed_tools: [Read, Glob, Grep, "Bash(git diff*)"]}
`);
    const s = await runFlow(flow, { task: "t", repo: join(dir, "repo"), runsDir: join(dir, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"), config: ConfigSchema.parse({ protected_branches: [] }) });
    expect(s.status, s.reason).toBe("succeeded");
    const calls = readFileSync(argsFile, "utf8").trim().split("\n").map((line) => parseArgs(line));
    expect(calls.map((a) => valueOf(a, "--append-system-prompt").includes(NOTE))).toEqual([true, false, false]);
    expect(calls.map((a) => valueOf(a, "--allowedTools").includes("Bash("))).toEqual([false, false, true]);
  });
});
