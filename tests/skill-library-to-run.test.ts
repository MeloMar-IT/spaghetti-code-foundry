import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { RepoRecord } from "../src/auth/repos.js";
import { ConfigSchema, type Config } from "../src/config.js";
import type { RunSummary, StepRecord } from "../src/engine/state.js";
import { libraryStatusInput } from "../src/server/api-skills.js";
import { skillGapSweeper } from "../src/server/skill-gap-sweep.js";
import { gapLedgerFile } from "../src/skills/gap-issues.js";
import { libraryProblems, unusedSkills } from "../src/skills/library-status.js";
import { sourceQualifiedId } from "../src/skills/normalize.js";
import { discoverSkills, type SkillRegistry } from "../src/skills/registry.js";
import { planRunSkills } from "../src/skills/run-plan.js";
import { readSources } from "../src/skills/sources.js";
import { catalogueYaml, NOW } from "./helpers/skill-update-world.js";
import { head, home, libRecordOf, libraryOf, manifestOf, run, upstream, useAutoWorld, world } from "./helpers/skill-auto-world.js";

// One path from a skill that `skill-write` published in the owner's skill library to a run that picks it (#2149): the sweeper writes
// the ledger, the update check releases `skill-library@1.0.<n>`, the owner approves it, and the plan of a run selects the skill.
// Fakes only: a local bare repository, the fake gh, the temporary data folder. The repository name is made up.

useAutoWorld();

const REPO = "e2e-owner/e2e-skill-library";
const KEY = `github.com/${REPO}`;
const QA = sourceQualifiedId({ source: "skill-library", repositoryKey: KEY }, "a");
const noop = () => {};

const cfg = (approved: { catalogue: string; version: string; digest: string }[] = []): Config =>
  ConfigSchema.parse({ skills: { authoring: { repository: REPO }, releases: { approved } } });
const records = (): RepoRecord[] => [libRecordOf(REPO)];
/** The same input and functions as `GET /api/skills/library`. */
function status(c: Config) {
  const i = libraryStatusInput(c.skills, () => c, records);
  return { rows: unusedSkills(i), problems: libraryProblems(i) };
}
/** A value that a test needs; fails with a clear message instead of a non-null assertion. */
function must<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Error(`missing: ${what}`);
  return v;
}
const step = (id: string, type: StepRecord["type"], output: string): StepRecord => ({ id, type, ok: true, visit: 1, output });
/** A run as the engine stores it, with only the fields these functions read; one cast at this boundary. */
function asRun(r: Pick<RunSummary, "runId" | "status" | "startedAt" | "vars" | "history"> & Partial<RunSummary>): RunSummary {
  return r as RunSummary; // the readers here look only at the fields given above
}

describe("from skill-write to a run", () => {
  it("a skill published by skill-write reaches a run only after the owner approves its release", async () => {
    const ledger = gapLedgerFile();
    try {
      const w = world(catalogueYaml());
      const up = upstream();

      // 1. skill-write published `a`: the real sweeper writes the name into the ledger
      const published = asRun({
        runId: "sw-1", flow: "skill-write", status: "succeeded", startedAt: new Date(NOW.getTime() - 86_400_000).toISOString(), vars: { github_repo: REPO },
        history: [step("pick", "claude", "SKILL_NAME: a\n"), step("publish", "shell", `PUBLISHED: ${head(up)}\n`)],
      });
      const sweeper = skillGapSweeper({
        config: () => cfg(),
        runs: () => [published],
        skills: () => [],
        repos: () => [{ ...libRecordOf(REPO), owner: "" }],
        libraryNames: () => ({ names: [], digests: new Map(), qualify: (n: string) => n }),
        signIn: () => Promise.reject(new Error("no sign-in in this test")),
        isBusy: () => false,
        log: noop,
        now: () => NOW.getTime(),
        ledgerFile: ledger,
      });
      try {
        await sweeper.tick();
      } finally {
        sweeper.stop();
      }
      expect(Object.keys(JSON.parse(readFileSync(ledger, "utf8")).library)).toEqual(["a"]);

      // 2. the card lists it as published
      expect(status(cfg())).toEqual({
        rows: [{ name: "a", source: "skill-library", state: "published", next: expect.stringContaining("scf skills update skill-library") }],
        problems: [],
      });

      // the plan of a run asks for the skill
      const request = `SKILL_REQUEST: ${JSON.stringify({ version: 1, skills: [{ id: QA, reason: "needed", evidence: ["issue:asks for it"] }] })}\n`;
      const planRun = (): RunSummary =>
        asRun({
          runId: "run-1", status: "running", startedAt: NOW.toISOString(), vars: {}, repo: w.dir, workdir: w.dir,
          flowDef: { steps: [{ id: "risk_gate", type: "shell", run: "echo # $FACTORY_TOOLS/skill-request" }, { id: "impl", type: "claude", prompt: "x" }] },
          history: [step("risk_gate", "shell", request)],
        } as unknown as Pick<RunSummary, "runId" | "status" | "startedAt" | "vars" | "history">);
      expect(planRunSkills(planRun(), cfg(), "risk_gate", noop)).toMatch(/^skills not resolved:/);

      // 3. the update check releases skill-library@1.0.1 and approves nothing
      const r = await run(w, up, { library: () => libraryOf(REPO) });
      expect(r.rc).toBe(0);
      const digest = must(r.lines.map((l) => /^skill-library: APPROVE skill-library 1\.0\.1 (sha256:[0-9a-f]{64})$/.exec(l)?.[1]).find((d) => d !== undefined), "the APPROVE line");
      expect(existsSync(join(home, "skill-approvals.json"))).toBe(false);
      const version = must(manifestOf("skill-library", "1.0.1").skills.find((s) => s.id === QA), "the skill in the release").version;

      // 4. the card lists the waiting release, not the plain name
      const waiting = status(cfg());
      expect(waiting.rows.find((x) => x.name === `${QA}@${version}`)).toEqual({
        name: `${QA}@${version}`, source: "skill-library@1.0.1", state: "unapproved", next: `approve skill-library@1.0.1 ${digest} under Approved releases`,
      });
      expect(waiting.rows.some((x) => x.name === "a")).toBe(false);
      expect(waiting.rows.every((x) => x.state === "unapproved")).toBe(true);
      expect(waiting.problems).toEqual([]);
      expect(planRunSkills(planRun(), cfg(), "risk_gate", noop)).toMatch(/^skills not resolved:/);

      // 5. the owner approves the release; the card stops listing it
      const approved = cfg([{ catalogue: "skill-library", version: "1.0.1", digest }]);
      expect(status(approved)).toEqual({ rows: [], problems: [] });

      // 6. the run picks the skill from the approved release
      let reg: SkillRegistry | undefined;
      const discover: typeof discoverSkills = (sk, o) => (reg = discoverSkills(sk, o));
      const pr = planRun();
      expect(planRunSkills(pr, approved, "risk_gate", noop, { discover })).toBeUndefined();
      expect(pr.skillPlan).toMatchObject({ action: "continue", selected: [{ id: QA, version }] });
      const entry = must(must(reg, "the registry").byKey.get(`${QA}@${version}`), "the registry entry");
      expect(entry.label).toBe("release skill-library@1.0.1");
      expect(must(pr.skillPlan, "the plan").selected[0]?.digest).toBe(entry.digest);
    } finally {
      rmSync(ledger, { force: true });
    }
  });

  it("the shipped catalogue has no first-party source and never names the test repository", () => {
    const read = readSources(resolve("skill-sources.yaml"));
    if (read.state !== "ok") throw new Error(`skill-sources.yaml is ${read.state}`);
    expect(read.manifest.sources.length).toBeGreaterThan(0);
    expect(read.manifest.sources.filter((s) => s.trust === "first-party")).toEqual([]);

    const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
      .split("\0")
      .filter((f) => f !== "" && !f.startsWith("tests/"));
    expect(files.length).toBeGreaterThan(100);
    const names = [REPO, KEY];
    const hits: string[] = [];
    for (const f of files) {
      let text: string;
      try {
        text = readFileSync(f, "utf8").toLowerCase();
      } catch {
        continue; // a tracked file that is gone or unreadable
      }
      if (text.includes("\0")) continue; // binary
      if (names.some((n) => text.includes(n))) hits.push(f);
    }
    expect(hits).toEqual([]);
    // the search works: this file names the repository and is the one place that may
    expect(readFileSync(new URL(import.meta.url), "utf8")).toContain(REPO);
  });
});
