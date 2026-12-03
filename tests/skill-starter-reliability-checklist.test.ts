import { appendFileSync, cpSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { skillSession } from "../src/engine/skill-lock.js";
import { recordRequest } from "../src/engine/plan-carry.js";
import type { SkillRequest } from "../src/skills/request.js";
import { buildSkillCatalogue, profileTechnologies } from "../src/skills/catalogue.js";
import { loadSkillPackage } from "../src/skills/package.js";
import { renderReviewPayload, renderSkillPayload } from "../src/skills/payload.js";
import { BUILTIN_SKILLS, clearSkillRegistryCache, discoverSkills, findSkill, pinBuiltinSkills, selectSkill } from "../src/skills/registry.js";
import { buildRepoProfile } from "../src/skills/repo-profile.js";
import { riskySignals, RISKY_TERMS, withReliabilityRequest } from "../src/skills/reliability-rules.js";
import { skillContextTokens } from "../src/skills/resolve.js";
import { UNRESOLVED_HIGH_RISK_DEFAULT } from "../src/skills/resolve-rules.js";
import { runSkillCatalogue } from "../src/skills/run-catalogue.js";
import { REVIEW_DEFAULTS } from "../src/skills/schema.js";
import { skillRisk } from "../src/skills/unresolved.js";

const ID = "reliability-checklist";
const tmps: string[] = [];
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "skillrel-")));
  tmps.push(d);
  return d;
};
afterEach(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true });
  clearSkillRegistryCache();
});

const config = ConfigSchema.parse({});
const pkg = loadSkillPackage(join(BUILTIN_SKILLS, ID));
const registry = () => discoverSkills(config.skills, { env: {}, userHome: tmp() });
const pinned = () => {
  pinBuiltinSkills(registry());
  return registry();
};
const LABELS = [
  "Timeout", "Retry", "Restart halfway", "Second run (idempotency)", "Partial failure", "Full disk", "Busy machine",
  "Old and new version side by side", "Real chain test",
];
const labels = (text: string) => [...text.matchAll(/^- \*\*([^*]+)\*\*:/gm)].map((m) => m[1]);

describe("reliability-checklist skill", () => {
  it("loads with the declared manifest, active, built in, pinned and low risk", () => {
    expect([pkg.id, pkg.version, pkg.category, pkg.risk]).toEqual([ID, "1.0.0", "quality", "low"]);
    expect([...pkg.roles].sort()).toEqual(["coder", "reviewer"]);
    expect([...pkg.capabilities].sort()).toEqual(["failure-modes", "reliability-review"]);
    const reg = pinned();
    expect(reg.problems).toEqual([]);
    expect([findSkill(reg, ID)?.active, findSkill(reg, ID)?.trust]).toEqual([true, "builtin"]);
    expect(selectSkill(reg, ID, "1.0.0").digest).toBe(pkg.digest);
    expect(skillRisk(ID, reg, UNRESOLVED_HIGH_RISK_DEFAULT)).toBe("low");
  });

  it("a changed file is a mismatch", () => {
    const root = tmp();
    cpSync(BUILTIN_SKILLS, root, { recursive: true });
    pinned();
    appendFileSync(join(root, ID, "REVIEW.md"), "\n- extra\n");
    expect(findSkill(discoverSkills(config.skills, { env: {}, userHome: tmp(), builtinRoot: root }), ID)?.pin).toBe("mismatch");
  });

  it("has the same nine items, in order, for the coder and the reviewer", () => {
    expect(labels(pkg.instructions)).toEqual(LABELS);
    expect(labels(pkg.review!)).toEqual(LABELS);
    expect(pkg.review).toContain("covered by");
    expect(pkg.review).toContain("not relevant because");
    expect(pkg.review).toMatch(/neither answer.*is a problem/);
    expect(pkg.review).toMatch(/real chain, not only injected fakes/);
  });

  it("fits its budgets; the coder gets the instructions, the reviewer only the checks", () => {
    const budget = (k: string) => Number(pkg.metadata?.[k]);
    expect(pkg.description.length).toBeLessThanOrEqual(budget("budget-planner-chars"));
    expect(skillContextTokens(pkg)).toBeLessThanOrEqual(budget("budget-coder-tokens"));
    const base = { id: ID, version: "1.0.0", digest: pkg.digest, description: pkg.description };
    const coder = renderSkillPayload([{ ...base, selection: "requested", requiredBy: [], instructions: pkg.instructions }], { maxTokens: 2000 });
    const reviewer = renderReviewPayload([{ ...base, review: pkg.review! }], { maxTokens: REVIEW_DEFAULTS.maxTokens, maxSkillTokens: budget("budget-reviewer-tokens") });
    expect(coder.text).toContain("## The checklist");
    expect(reviewer.loaded).toEqual([`${ID}@1.0.0`]);
    expect(reviewer.text).not.toContain("## The checklist");
    expect(reviewer.text).toContain("its answers are not problems");
  });
});

describe("reliability signal", () => {
  const sig = (task: string, modules?: string[]) => riskySignals(task, modules)[0];

  it.each([
    ["Set a time-out", "timeout"], ["It keeps retrying", "retry"], ["Resume the run", "restart"], ["Make it idempotent", "idempotency"],
    ["Handle partial failure", "partial failure"], ["The disk is full: ENOSPC", "full disk"], ["Slow under load", "busy machine"],
    ["Allow a rollback", "upgrade"], ["Fix the race condition", "concurrency"], ["Add a health probe", "health check"],
  ])("%s hits %s", (task, label) => {
    expect(sig(task)).toMatchObject({ name: "reliability-review", path: label, count: 1, score: 20 });
    expect(RISKY_TERMS.map((t) => t.label)).toContain(label);
  });

  it("finds risky paths in the task and the modules, without the extension", () => {
    expect(sig("Change src/queue/worker.ts.")).toMatchObject({ count: 2, score: 60, path: "path: queue" });
    expect(sig("Tidy up", ["src/engine"])).toMatchObject({ score: 30, path: "path: engine" });
    expect(sig("retry timeout restart upgrade lock probe")?.score).toBe(100);
  });

  it("gives nothing for other work", () => {
    for (const t of ["", "Fix a typo in the README", "Rename the package", "Retrieve the user", "Edit docs/guide.md", "See https://example.com/engine/x"])
      expect(riskySignals(t, undefined)).toEqual([]);
  });

  it("gives catalogue evidence with fixed labels only, and no technology", () => {
    const profile = buildRepoProfile(tmp());
    const entry = (task: string, modules?: string[]) => buildSkillCatalogue(registry(), { profile, task, modules }).entries.find((e) => e.id === ID);
    const hit = entry("Add a retry after a timeout SECRETMARKER");
    expect(hit?.evidence[0]).toBe("reliability-review: medium confidence, 2 findings, e.g. timeout");
    expect(JSON.stringify(hit)).not.toContain("SECRETMARKER");
    expect(entry("Tidy", ["src/engine"])?.evidence.length).toBe(1);
    expect(entry("Fix a typo in the README")?.evidence ?? []).toEqual([]);
    expect(profileTechnologies(profile).map((t) => t.name)).not.toContain("reliability-review");
  });

  it("adds the checklist to a request once, from the story, the AREAS line or path evidence", () => {
    const empty = { version: 1 as const, skills: [] };
    expect(withReliabilityRequest(empty, "Fix a typo", "")).toBeUndefined();
    expect(withReliabilityRequest(empty, "Tidy", "AREAS: src/queue/a.ts, docs")?.skills.map((s) => s.id)).toEqual([ID]);
    const more = withReliabilityRequest(empty, "Add a retry", "")!;
    expect(withReliabilityRequest(more, "Add a retry", "")).toBeUndefined();
  });
});

describe("the plan record carries the checklist to the coding run", () => {
  const carried = (task: string, request: SkillRequest) =>
    ({
      summary: {
        runId: "r2",
        runDir: join(tmp(), "run"),
        workdir: tmp(),
        task,
        flowDef: { name: "t", steps: [{ id: "implement", type: "claude", prompt: "x" }] },
        history: [],
        skillCarry: { request, planHash: pkg.digest, lockHash: pkg.digest, commentId: 1, changes: [], at: "2026-01-01T00:00:00.000Z" },
      },
      config,
      log: () => {},
      save: () => {},
    }) as unknown as Parameters<typeof skillSession>[0];

  it("a risky plan records the checklist, and a coding run with only the record loads it", () => {
    const rec = recordRequest({ task: "Tidy", history: [] }, { version: 1, skills: [] }, "AREAS: src/queue/worker.ts");
    expect(rec.skills.map((s) => s.id)).toEqual([ID]);
    const e = carried("Tidy", rec);
    mkdirSync(e.summary.runDir, { recursive: true });
    const coder = skillSession(e, { discover: () => pinned() }) as { payload?: { loaded: string[] } };
    expect(coder.payload?.loaded).toEqual([`${ID}@1.0.0`]);
  });

  it("a plan for other work records nothing extra", () => {
    expect(recordRequest({ task: "Rename it", history: [] }, { version: 1, skills: [] }, "AREAS: docs")).toEqual({ version: 1, skills: [] });
  });

  it("an administrator who excludes the checklist gets no checklist from the record", () => {
    const rec = recordRequest({ task: "Add a retry", history: [] }, { version: 1, skills: [] }, "");
    const e = carried("Add a retry", rec);
    (e as { config: unknown }).config = ConfigSchema.parse({ skills: { selection: { exclude: [ID] } } });
    mkdirSync(e.summary.runDir, { recursive: true });
    const r = skillSession(e, { discover: () => pinned() }) as { refused?: string; payload?: { loaded: string[] } };
    expect(r.refused).toBeUndefined();
    expect(r.payload?.loaded ?? []).toEqual([]);
  });
});

describe("a risky story, from the catalogue to the coder and the reviewer", () => {
  const FLOW = {
    name: "t",
    steps: [
      { id: "plan", type: "claude", prompt: "p" },
      { id: "risk_gate", type: "shell", run: '"$FACTORY_TOOLS/skill-request" check' },
      { id: "implement", type: "claude", prompt: "x" },
    ],
  };
  const record = (id: string, type: string, output: string) => ({ id, type, ok: true, output, durationMs: 1 });
  function engine(task: string, gateOutput: string) {
    const workdir = tmp();
    const runDir = join(tmp(), "run");
    mkdirSync(runDir);
    writeFileSync(join(workdir, "a.txt"), "a");
    return {
      summary: { runId: "r1", runDir, workdir, task, flowDef: FLOW, history: [record("plan", "claude", gateOutput), record("risk_gate", "shell", gateOutput)], vars: {} },
      config,
      log: () => {},
      save: () => {},
    } as unknown as Parameters<typeof skillSession>[0];
  }
  const deps = () => ({ discover: () => pinned() });

  it("is offered to the planner", () => {
    pinned();
    const cat = runSkillCatalogue({ workdir: tmp(), config, task: "Retry the health probe after a timeout" }, { discover: () => registry() });
    expect(cat.text).toContain(`"id":"${ID}"`);
  });

  it.each([
    ["an empty request", 'SKILL_REQUEST: {"version":1,"skills":[]}'],
    ["no request line", "The plan."],
  ])("is loaded for the coder and the reviewer with %s", (_n, gate) => {
    const e = engine("Retry the health probe after a timeout", gate);
    const coder = skillSession(e, deps()) as { payload?: { text: string; loaded: string[] } };
    expect(coder.payload?.loaded).toEqual([`${ID}@1.0.0`]);
    expect(coder.payload?.text).toContain("## The checklist");
    const reviewer = skillSession(e, deps(), "reviewer") as { payload?: { text: string; loaded: string[] } };
    expect(reviewer.payload?.loaded).toEqual([`${ID}@1.0.0`]);
    expect(reviewer.payload?.text).toContain("Reliability checklist:");
  });

  it("is added next to the requested skills, and to the review of a draft plan", () => {
    const e = engine("Tidy the code", 'AREAS: src/engine/x.ts\nSKILL_REQUEST: {"version":1,"skills":[{"id":"nodejs","reason":"r","evidence":["path:a.txt"]}]}');
    const coder = skillSession(e, deps()) as { payload?: { loaded: string[] } };
    expect(coder.payload?.loaded.map((k) => k.split("@")[0]).sort()).toEqual(["nodejs", ID]);
    const draft = engine("Add a retry", "The plan.");
    draft.summary.history!.pop();
    const review = skillSession(draft, deps(), "reviewer") as { draft?: boolean; payload?: { loaded: string[] } };
    expect([review.draft, review.payload?.loaded]).toEqual([true, [`${ID}@1.0.0`]]);
  });

  it("is not added to other work, or when the administrator excludes it", () => {
    expect(skillSession(engine("Fix a typo in the README", "The plan."), deps())).toEqual({});
    const e = engine("Add a retry", "The plan.");
    (e as { config: unknown }).config = ConfigSchema.parse({ skills: { selection: { exclude: [ID] } } });
    expect(skillSession(e, deps())).toEqual({});
  });
});
