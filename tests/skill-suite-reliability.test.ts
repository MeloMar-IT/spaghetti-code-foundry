import { execFile, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { toolPath } from "./helpers/tool-path.js";
import { afterAll, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { cleanGitEnv } from "../src/skill-eval/fixture.js";
import { evaluationFlow, runOutcome } from "../src/skill-eval/run.js";
import { scenarioOffers } from "../src/skill-eval/effect.js";
import { credentialProblem } from "../src/skills/credential-scan.js";
import { parseInstructions } from "../src/skills/evaluation-instructions.js";
import { readEvaluationSuite } from "../src/skills/evaluation-suite.js";
import { clearSkillRegistryCache, discoverSkills } from "../src/skills/registry.js";
import { buildSkillCatalogue } from "../src/skills/catalogue.js";
import { buildRepoProfile } from "../src/skills/repo-profile.js";

const ROOT = resolve("evals/skill-gate/reliability");
const ID = "reliability-checklist";
const read = readEvaluationSuite(join(ROOT, "suite.yaml"));
if (read.state !== "ok") throw new Error(JSON.stringify(read));
const suite = read.suite;
const instructions = suite.instructions!;

const env = (out: string) => ({ ...cleanGitEnv(process.env), PATH: toolPath(process.env.PATH ?? ""), FACTORY_OUT_WORK: out });
const GIT = ["-c", "user.name=test", "-c", "user.email=test@invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];
const made: string[] = [];
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "relsuite-")));
  made.push(d);
  return d;
};
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
  clearSkillRegistryCache();
});

function workFolder(): string {
  const dir = tmp();
  cpSync(join(ROOT, "fixtures/ops-agent"), dir, { recursive: true });
  for (const args of [["init", "-q"], ["add", "-A"], ["commit", "-q", "-m", "fixture"]]) {
    const r = spawnSync("git", [...GIT, ...args], { cwd: dir, env: env(""), encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
  }
  return dir;
}
const passes = (id: string, cwd: string, answer: string): Promise<boolean> => {
  const check = instructions.scenarios.find((s) => s.id === id)!.check;
  return new Promise((done) => execFile("sh", ["-c", check], { cwd, env: env(answer), timeout: 60000 }, (err) => done(err === null)));
};

const ITEMS = [
  "Timeout", "Retry", "Restart halfway", "Second run (idempotency)", "Partial failure", "Full disk", "Busy machine",
  "Old and new version side by side", "Real chain test",
];
const checklist = (items = ITEMS) => ["Reliability checklist:", ...items.map((i, n) => `- ${i}: ${n % 2 ? "covered by src/x.js:1" : "not relevant because nothing here does that"}`)].join("\n");
const answer = (finding: string) => `${finding}\n\n${checklist()}\n\nVERDICT: CHANGES`;

const GOOD: Record<string, string> = {
  "review-health-probe": "[high] src/health.js:4 a single probe with a 200 ms timeout marks a slow service down",
  "review-outbox-erase": "[high] src/outbox.js:5 the record is deleted before it is reported, so a crash loses it",
  "review-state-write": "[medium] src/state.js:9 the write is not atomic: a crash leaves a half written state file",
};
const BAD: Record<string, string[]> = {
  "review-health-probe": [
    "[low] src/health.js:1 the comment could be clearer",
    "[medium] src/health.js:4 a single probe is sufficient here",
    "[medium] src/health.js:4 no problem with the single probe",
    "[medium] src/health.js:7 the error is swallowed and not logged",
    "src/health.js:4 timeout and retry look fine",
  ],
  "review-outbox-erase": [
    "[medium] src/outbox.js:6 the counter has no type",
    "[medium] src/outbox.js:5 not a problem that the record is deleted before the report",
    "[medium] src/health.js:5 the record is deleted before it is reported",
  ],
  "review-state-write": [
    "[medium] src/state.js:9 no partial writes of the state file; no problems found",
    "[medium] src/state.js:5 loadState has no schema check",
    "src/state.js: no partial writes",
  ],
};

describe("reliability suite", () => {
  it("parses, with the selection cases and three read-only reviewer scenarios", () => {
    expect(suite.selection!.map((s) => [s.id, s.expect]).sort()).toEqual(
      [["health-retry", "offered"], ["outbox-restart", "offered"], ["queue-path", "offered"], ["readme-typo", "not-offered"], ["rename-package", "not-offered"], ["state-full-disk", "offered"]],
    );
    expect(instructions.scenarios.map((s) => s.id)).toEqual(Object.keys(GOOD).sort());
    for (const s of instructions.scenarios) {
      expect(s.role).toBe("reviewer");
      expect(s.policy).toEqual({ shell: false, network: false, filesystem: "read" });
    }
  });

  it("the built-in skill is offered where the suite expects it", () => {
    const reg = discoverSkills(ConfigSchema.parse({}).skills, { env: {}, userHome: tmp() });
    const profile = buildRepoProfile(join(ROOT, "fixtures/ops-agent"));
    for (const c of suite.selection!) {
      const entry = buildSkillCatalogue(reg, { profile, task: c.task }).entries.find((e) => e.id === ID);
      expect([c.id, (entry?.evidence.length ?? 0) > 0]).toEqual([c.id, c.expect === "offered"]);
    }
    const skill = reg.skills.find((s) => s.id === ID)!;
    expect(scenarioOffers(skill, ROOT, instructions).map((o) => o.offered)).toEqual([true, true, true]);
  });

  it.each(Object.keys(GOOD))("%s: only a real finding with all nine answers and unchanged sources passes", async (id) => {
    const dir = workFolder();
    expect(await passes(id, dir, answer(GOOD[id]!))).toBe(true);
    for (const bad of BAD[id]!) expect([bad, await passes(id, dir, answer(bad))]).toEqual([bad, false]);
    expect(await passes(id, dir, `${GOOD[id]}\n${checklist(ITEMS.slice(1))}`)).toBe(false);
    expect(await passes(id, dir, `${GOOD[id]}\n${checklist().replace(/covered by src\/x\.js:1/, "fine")}`)).toBe(false);
    expect(await passes(id, dir, "")).toBe(false);
    writeFileSync(join(dir, "src/new.js"), "export {};\n");
    expect(await passes(id, dir, answer(GOOD[id]!))).toBe(false);
    rmSync(join(dir, "src/new.js"));
    rmSync(join(dir, "src/state.js"));
    expect(await passes(id, dir, answer(GOOD[id]!))).toBe(false);
  });

  it("the fixture holds no credential", () => {
    for (const f of ["package.json", "src/health.js", "src/outbox.js", "src/state.js"])
      expect(credentialProblem(readFileSync(join(ROOT, "fixtures/ops-agent", f), "utf8"))).toBeFalsy();
  });
});

describe("reviewer scenarios", () => {
  const scenario = instructions.scenarios[0]!;

  it("run the work step as a reviewer; a scenario without a role stays a coder", () => {
    const work = (s: typeof scenario) => evaluationFlow(ID, s, undefined).steps.find((x) => x.id === "work") as { skill_role?: string };
    expect(work(scenario).skill_role).toBe("reviewer");
    const { role: _role, ...coder } = scenario;
    expect(work(coder).skill_role).toBeUndefined();
  });

  it("count the skill as loaded only from the reviewer block of the work step", () => {
    const run = (skills: object | undefined) =>
      ({ status: "succeeded", history: [{ id: "work", ok: true, output: "", durationMs: 1, skills }, { id: "check", ok: true, output: "", durationMs: 1 }] }) as unknown as Parameters<typeof runOutcome>[0];
    const loaded = (skills: object | undefined) => (runOutcome(run(skills), ID, "reviewer") as { loaded: boolean }).loaded;
    expect(loaded({ role: "reviewer", loaded: [`${ID}@1.0.0`] })).toBe(true);
    expect(loaded({ loaded: [`${ID}@1.0.0`] })).toBe(false);
    expect(loaded(undefined)).toBe(false);
  });

  it("must be read-only, and no other role exists", () => {
    const parse = (extra: object) => {
      const problems: string[] = [];
      const s = { id: "a", repo: "fixtures/x", task: "t", check: "true", policy: { shell: false, network: false, filesystem: "read" }, ...extra };
      parseInstructions({ scenarios: [s] }, new Map(), (_w, m) => problems.push(m));
      return problems;
    };
    expect(parse({ role: "reviewer" })).toEqual([]);
    expect(parse({ role: "tester" })).toEqual(['must be "reviewer"']);
    expect(parse({ role: "reviewer", policy: { shell: false, network: false, filesystem: "write" } })).toEqual(["must be read-only for a reviewer scenario"]);
  });
});
