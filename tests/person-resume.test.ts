import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, type Config } from "../src/config.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { notePersonResume, PERSON_RESUME_FILE } from "../src/engine/person-resume.js";
import { parseFlow } from "../src/flow/load.js";

// A resume by a person (an account or the command line) leaves a note in the run folder (#1972); red_develop and
// wait_develop_move read it to start the count of fix attempts again. Any other resume leaves it as it is.
const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
const cfg = (): Config => ConfigSchema.parse({ protected_branches: [] });
let tmp: string;
let repo: string;
let runsDir: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "person-resume-"));
  repo = join(tmp, "repo");
  runsDir = join(tmp, "runs");
  mkdirSync(repo);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

// The step fails until the note is there, and then prints it.
const FLOW = `
name: note
workspace: inplace
steps:
  - {id: show, type: shell, run: 'cat "{{run.dir}}/${PERSON_RESUME_FILE}"'}
`;
const first = () => runFlow(parseFlow(FLOW), { task: "t", repo, runsDir, claudeBin, config: cfg() });
const resume = (runId: string, actor?: { kind: "cli" } | { kind: "system" } | { kind: "watcher"; id: string }) =>
  resumeRun({ runId, runsDir, claudeBin, config: cfg(), from: "show", ...(actor ? { actor } : {}) });

describe("the note of a resume by a person", () => {
  it("a resume from the command line writes the resume number, and the step reads it", async () => {
    const s = await first();
    expect(s.status).toBe("failed");
    expect(existsSync(join(s.runDir, PERSON_RESUME_FILE))).toBe(false);
    const r = await resume(s.runId, { kind: "cli" });
    expect(r.status).toBe("succeeded");
    expect(readFileSync(join(s.runDir, PERSON_RESUME_FILE), "utf8")).toMatch(/^1\.[0-9a-f]{16}\n$/);
    expect(r.history.at(-1)?.output.trim()).toMatch(/^1\.[0-9a-f]{16}$/);
  });

  it("a resume by the Foundry itself or with no actor leaves the note alone", async () => {
    for (const actor of [{ kind: "system" } as const, undefined]) {
      const s = await first();
      const r = await resume(s.runId, actor);
      expect(r.status).toBe("failed");
      expect(existsSync(join(s.runDir, PERSON_RESUME_FILE))).toBe(false);
    }
  });

  it("a later resume by the system keeps the note of the person's resume", async () => {
    const s = await first();
    await resume(s.runId, { kind: "cli" });
    const note = readFileSync(join(s.runDir, PERSON_RESUME_FILE), "utf8");
    await resume(s.runId, { kind: "system" });
    expect(readFileSync(join(s.runDir, PERSON_RESUME_FILE), "utf8")).toBe(note);
  });

  it("each person's resume writes a new value, so a repeated note is never taken for an earlier resume", () => {
    expect(notePersonResume(tmp, 3, { kind: "cli" })).toBeUndefined();
    const once = readFileSync(join(tmp, PERSON_RESUME_FILE), "utf8");
    expect(notePersonResume(tmp, 3, { kind: "user", id: "00000000-0000-4000-8000-000000000001" })).toBeUndefined();
    const twice = readFileSync(join(tmp, PERSON_RESUME_FILE), "utf8");
    expect(twice).toMatch(/^3\./);
    expect(twice).not.toBe(once);
    expect(existsSync(join(tmp, `${PERSON_RESUME_FILE}.tmp`))).toBe(false);
  });

  it("a note that cannot be written is reported, never thrown, and a non-person writes nothing", () => {
    const notAFolder = join(tmp, "file");
    writeFileSync(notAFolder, "x");
    expect(notePersonResume(notAFolder, 2, { kind: "cli" })).toEqual(expect.any(String));
    expect(notePersonResume(tmp, 2, { kind: "watcher", id: "w1" })).toBeUndefined();
    expect(existsSync(join(tmp, PERSON_RESUME_FILE))).toBe(false);
  });
});
