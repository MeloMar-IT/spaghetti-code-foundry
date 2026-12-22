import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";

// test-budget: three flow runs with the fake claude; importing the engine alone takes most of the time on a loaded machine.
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

  it("lists each session's own shell rules, also when it resumes", async () => {
    const signedIn = join(dir, "signed-in-2");
    const argsFile = join(dir, "args-2.jsonl");
    const repo = join(dir, "repo-2");
    mkdirSync(repo);
    writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { build: "true", test: "true" } }));
    writeFileSync(signedIn, "1");
    vi.stubEnv("FAKE_CLAUDE_AUTH_FILE", signedIn);
    vi.stubEnv("FAKE_CLAUDE_ARGS_FILE", argsFile);
    const flow = parseFlow(`
name: t
workspace: inplace
defaults: {allowed_tools: [Read, Edit, "Bash(tail *)"]}
steps:
  - {id: d, type: claude, prompt: build, permission_mode: acceptEdits, allowed_tools: [Read, Edit, "Bash(make *)"], allow_commands: [project_scripts]}
  - {id: e, type: claude, prompt: fix, permission_mode: acceptEdits, resume: d, allowed_tools: [Read, Edit, "Bash(cargo *)"]}
  - {id: f, type: claude, prompt: more, permission_mode: acceptEdits}
`);
    const s = await runFlow(flow, { task: "t", repo, runsDir: join(dir, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"), config: ConfigSchema.parse({ protected_branches: [] }) });
    expect(s.status, s.reason).toBe("succeeded");
    const calls = readFileSync(argsFile, "utf8").trim().split("\n").map((line) => parseArgs(line));
    const notes = calls.map((a) => valueOf(a, "--append-system-prompt"));
    expect(calls.map((a) => a.includes("--resume"))).toEqual([false, true, false]);
    const listed = (note: string) => ["`make *`", "`npm run build`", "`cargo *`", "`tail *`"].filter((p) => note.includes(p));
    expect(notes.map((n) => listed(n))).toEqual([["`make *`", "`npm run build`"], ["`cargo *`"], ["`tail *`"]]);
  });

  it("names the commands refused in earlier steps of the run", async () => {
    const signedIn = join(dir, "signed-in-3");
    const argsFile = join(dir, "args-3.jsonl");
    const repo = join(dir, "repo-3");
    mkdirSync(repo);
    writeFileSync(signedIn, "1");
    vi.stubEnv("FAKE_CLAUDE_AUTH_FILE", signedIn);
    vi.stubEnv("FAKE_CLAUDE_ARGS_FILE", argsFile);
    const flow = parseFlow(`
name: t
workspace: inplace
defaults: {allowed_tools: [Read, Edit, "Bash(npm *)"]}
steps:
  - {id: a, type: claude, prompt: "DENY Bash rm -rf old\\nSAY done", permission_mode: acceptEdits}
  - {id: b, type: claude, prompt: next, permission_mode: acceptEdits}
`);
    const s = await runFlow(flow, { task: "t", repo, runsDir: join(dir, "runs"), claudeBin: resolve("tests/fixtures/fake-claude.mjs"), config: ConfigSchema.parse({ protected_branches: [] }) });
    expect(s.status, s.reason).toBe("succeeded");
    const calls = readFileSync(argsFile, "utf8").trim().split("\n").map((line) => parseArgs(line));
    const notes = calls.map((a) => valueOf(a, "--append-system-prompt"));
    expect(notes.map((n) => n.includes("\u0060rm -rf old\u0060"))).toEqual([false, true]);
  });
});
