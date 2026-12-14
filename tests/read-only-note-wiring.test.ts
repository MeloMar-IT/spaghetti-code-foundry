import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";

// Wiring only: runClaude is replaced by a recording fake, so no CLI process starts.
const calls = vi.hoisted(() => [] as { systemPrompt?: string }[]);
vi.mock("../src/steps/claude.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/steps/claude.js")>();
  return {
    ...actual,
    runClaude: async (o: { systemPrompt?: string }) => {
      calls.push({ systemPrompt: o.systemPrompt });
      return { ok: true, output: "done" };
    },
  };
});

const NOTE = "you have no shell of your own";
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "scf-note-"));
  mkdirSync(join(dir, "repo"));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("read-only note on the Claude call of a flow step", () => {
  it("is given to a read-only step only", async () => {
    const flow = parseFlow(`
name: t
workspace: inplace
steps:
  - {id: a, type: claude, prompt: look, permission_mode: dontAsk, allowed_tools: [Read, Glob, Grep]}
  - {id: b, type: claude, prompt: write, permission_mode: acceptEdits}
`);
    const s = await runFlow(flow, { task: "t", repo: join(dir, "repo"), runsDir: join(dir, "runs"), claudeBin: "unused", config: ConfigSchema.parse({ protected_branches: [] }) });
    expect(s.status, s.reason).toBe("succeeded");
    expect(calls.map((c) => (c.systemPrompt ?? "").includes(NOTE))).toEqual([true, false]);
  });
});
