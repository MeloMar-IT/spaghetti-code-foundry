import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { ensureSkillLock, skillSession, type SkillLockDeps } from "../src/engine/skill-lock.js";
import type { RunSummary, StepRecord } from "../src/engine/state.js";
import { updateSourceApprovals, type ApprovedRelease } from "../src/skills/approvals.js";
import { libraryCopyId, setLibraryChoice } from "../src/skills/library-versions.js";
import { discoverSkills, pinBuiltinSkills } from "../src/skills/registry.js";
import { RUN_SKILL_LOCK_FILE } from "../src/skills/run-lock.js";
import { runSkillView } from "../src/server/skill-view.js";
import { writeV2Release } from "./helpers/skill-release-v2.js";

// The chain of #2179 with the real files: an approved release of the owner's library on disk, a built-in skill in a builtin folder,
// a choice saved in the data folder, the lock made from them, the run read back from its JSON, and the choice undone. Fakes only for
// the outside world: the folders are temporary and nothing is sent anywhere. One test, with the steps in order, so the files build up.

const BODY = "Guidance line for Node.js work: keep promises awaited and streams piped. ".repeat(40);
const REPO = "o/lib";
const REPO_KEY = "github.com/o/lib";
const COPY = libraryCopyId(REPO, "nodejs")!;

let base: string;
let home: string;
let builtin: string;
let userHome: string;
let savedHome: string | undefined;

/** The library release 1.0.1 on disk: one skill, the copy of `nodejs`, with REVIEW.md. */
function libraryRelease(): ApprovedRelease {
  const scratch = join(base, "scratch");
  const d = join(scratch, COPY);
  mkdirSync(d, { recursive: true });
  // the reviewer block may not be larger than the coding block, so the body is of a realistic size
  writeFileSync(join(d, "SKILL.md"), `---\nname: ${COPY}\ndescription: The library copy of nodejs.\n---\n\n${BODY}\n`);
  writeFileSync(join(d, "skill.yaml"), `id: ${COPY}\nversion: 0.2.0\n`);
  writeFileSync(join(d, "REVIEW.md"), "Library checks: every promise is awaited.\n");
  const { approved } = writeV2Release(scratch, { catalogue: "skill-library", version: "1.0.1", repositoryKey: REPO_KEY });
  const dest = join(home, "skill-releases", "skill-library", "1.0.1");
  mkdirSync(join(dest, ".."), { recursive: true });
  cpSync(scratch, dest, { recursive: true });
  updateSourceApprovals(
    (cur) => {
      const s = cur.src ?? { repositoryKey: REPO_KEY, releases: [] };
      s.releases.push({ ...approved, at: "2026-01-01T00:00:00Z" } as never);
      cur.src = s;
      return cur;
    },
    { home },
  );
  return approved;
}

/** The built-in skill `nodejs`, with its own REVIEW.md. */
function builtinSkill(): void {
  const d = join(builtin, "nodejs");
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "SKILL.md"), `---\nname: nodejs\ndescription: Built-in guidance for Node.js.\n---\n\n${BODY}\n`);
  writeFileSync(join(d, "skill.yaml"), "id: nodejs\nversion: 1.0.0\n");
  writeFileSync(join(d, "REVIEW.md"), "Built-in checks.\n");
}

const skills = () => ConfigSchema.parse({ skills: { authoring: { repository: REPO }, roots: [] } }).skills;
/** The registry a run reads: the release store and the builtin folder, with the built-in skills pinned as at start-up. */
function discover(sk: ReturnType<typeof skills>) {
  const opts = { home, builtinRoot: builtin, userHome, env: {} };
  pinBuiltinSkills(discoverSkills(sk, opts));
  return discoverSkills(sk, opts);
}
const gate = (output: string): StepRecord => ({ id: "risk_gate", type: "shell", visit: 1, ok: true, output, startedAt: "", durationMs: 0, logFile: "" });
/** A run of one plan: the summary as the engine holds it; the JSON round trip stands for the save and the reload. */
function newRun(runId: string) {
  const runDir = mkdtempSync(join(base, `run-${runId}-`));
  const history = [gate(`READY\nSKILL_REQUEST: ${JSON.stringify({ version: 1, skills: [{ id: "nodejs", reason: "Needed", evidence: ["catalogue:nodejs"] }] })}\n`)];
  const summary = {
    runId, runDir, history, workdir: runDir,
    flowDef: { steps: [{ id: "risk_gate", type: "shell", run: 'x | node "$FACTORY_TOOLS/skill-request" # /skill-request' }] },
  } as unknown as RunSummary;
  return { runDir, summary };
}
function engineOf(summary: RunSummary) {
  const logs: string[] = [];
  const save = vi.fn();
  return { logs, save, engine: { summary, config: ConfigSchema.parse({ skills: { authoring: { repository: REPO }, roots: [] } }), log: (m: string) => logs.push(m), save } };
}
const deps = (): SkillLockDeps => ({ discover: (sk) => discover(sk), commitOf: () => "f".repeat(40), now: new Date("2026-01-01T00:00:00.000Z") });
const reloaded = (s: RunSummary): RunSummary => JSON.parse(JSON.stringify(s)) as RunSummary;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "libchain-"));
  home = join(base, "home");
  builtin = join(base, "builtin");
  userHome = join(base, "user");
  for (const d of [home, builtin, userHome]) mkdirSync(d, { recursive: true });
  savedHome = process.env.FACTORY_HOME;
  process.env.FACTORY_HOME = home;
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
});

describe("a library copy from an approved release to a run, and back", () => {
  it("chooses the copy, locks it, reads it back after a reload, undoes the choice and resumes the same run", () => {
    libraryRelease();
    builtinSkill();

    // no choice yet: the built-in skill is locked
    const before = newRun("run-before");
    const b = engineOf(before.summary);
    expect(ensureSkillLock(b.engine, deps())).toBeUndefined();
    expect(JSON.parse(readFileSync(join(before.runDir, RUN_SKILL_LOCK_FILE), "utf8")).skills).toMatchObject([{ id: "nodejs", source: "builtin" }]);
    expect(before.summary.skillLibrary).toBeUndefined();

    // the owner chooses the library version on the Skills card; the choice is saved in the data folder
    expect(setLibraryChoice("nodejs", "library", { by: "admin", waitMs: 0, home })).toBe("set");

    // a new run locks the copy, with the reviewer checks of the copy
    const run = newRun("run-chosen");
    const c = engineOf(run.summary);
    expect(ensureSkillLock(c.engine, deps())).toBeUndefined();
    const lockBytes = readFileSync(join(run.runDir, RUN_SKILL_LOCK_FILE));
    const lock = JSON.parse(lockBytes.toString("utf8"));
    expect(lock.skills).toMatchObject([{ id: COPY, version: "0.2.0", source: "catalogue", selection: "requested" }]);
    expect(c.logs).toContain(`    · skill library: nodejs uses the library copy ${COPY}@0.2.0 (${lock.skills[0].digest})`);

    // the run is read back from its JSON: the page and the reviewer see the copy
    const saved = reloaded(run.summary);
    const page = runSkillView(saved, { admin: true });
    expect(page?.library).toMatchObject([{ builtin: "nodejs", use: "library", id: COPY, version: "0.2.0" }]);
    expect(page?.resolved[0]).toMatchObject({ id: COPY, replaces: "nodejs" });
    const review = engineOf(saved);
    const reviewer = skillSession(review.engine, deps(), "reviewer");
    const text = "payload" in reviewer ? reviewer.payload?.text ?? "" : "";
    expect(text).toContain("Library checks: every promise is awaited.");
    expect(text).not.toContain("Built-in checks.");

    // the owner undoes the choice; the run that started with the copy keeps it when it resumes
    expect(setLibraryChoice("nodejs", "built-in", { by: "admin", waitMs: 0, home })).toBe("removed");
    const resumed = engineOf(saved);
    expect(ensureSkillLock(resumed.engine, deps())).toBeUndefined();
    expect(Buffer.compare(readFileSync(join(run.runDir, RUN_SKILL_LOCK_FILE)), lockBytes)).toBe(0);
    expect(resumed.logs.at(-1)).toMatch(/verified 1 skill$/);
    expect(saved.skillLibrary?.uses[0]?.use).toBe("library");

    // a new run after the undo uses the built-in skill again, and says nothing about a library
    const after = newRun("run-after");
    const a = engineOf(after.summary);
    expect(ensureSkillLock(a.engine, deps())).toBeUndefined();
    expect(JSON.parse(readFileSync(join(after.runDir, RUN_SKILL_LOCK_FILE), "utf8")).skills).toMatchObject([{ id: "nodejs", source: "builtin" }]);
    expect(after.summary.skillLibrary).toBeUndefined();
    expect(a.logs.some((l) => l.includes("skill library"))).toBe(false);
  });
});
