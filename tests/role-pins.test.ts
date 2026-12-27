import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pinRoleTargets, storedFlowDef, unpinRoleTargets, type RoleSpecs } from "../src/agents/role-target.js";
import { resolveTarget } from "../src/agents/targets.js";
import { ConfigSchema, type Config } from "../src/config.js";
import { isShippedFlow } from "../src/engine/guards.js";
import { loadRun, loadRunAsync, readIndexSlot, saveRun, type RunSummary } from "../src/engine/state.js";
import { finalizeRunEvidence, flowDefinitionHash } from "../src/evidence/finalize.js";
import { evidenceStream } from "../src/evidence/stream.js";
import { verifyRunEvidence } from "../src/evidence/verify.js";
import { parseFlow } from "../src/flow/load.js";
import type { ClaudeStep, Flow } from "../src/flow/schema.js";

const cfg = (over: Record<string, unknown> = {}): Config => ConfigSchema.parse(over);
const builtin = (name: string): Flow => parseFlow(readFileSync(`flows/${name}.yaml`, "utf8"));
const claudeSteps = (flow: Flow) => flow.steps.filter((s): s is ClaudeStep => s.type === "claude");
/** The value, or a test failure when it is missing. */
const must = <T,>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new Error(`missing ${what}`);
  return value;
};
const stepOf = (flow: Flow, id: string): ClaudeStep => must(claudeSteps(flow).find((s) => s.id === id), `step ${id}`);
const flowOf = (step: string, defaults = "") =>
  parseFlow(`name: t\n${defaults ? `defaults: { ${defaults} }\n` : ""}steps:\n  - { id: a, type: claude, prompt: p, ${step} }\n`);

/** The resolver before roles: it does not read `agent_role`, and a run's roles mean nothing to it. */
const previous = (flow: Flow, id: string, config: Config = cfg()) => {
  const { agent_role: _d, ...defaults } = flow.defaults;
  const { agent_role: _s, ...step } = stepOf(flow, id);
  return resolveTarget(step, { ...flow, defaults }, config, 1, {}).label;
};

const CODING = ["issue-gitflow", "issue-code-daily", "issue-plan"];
const ROLES: RoleSpecs[] = [{}, { reviewer: "sonnet" }, { coder: "codex", reviewer: "sonnet" }, { reviewer: "codex:gpt-5" }, { coder: "opus" }];
const CONFIGS = [cfg(), cfg({ default_model: "codex:gpt-5" }), cfg({ router: { rules: [{ agent: "codex", model: "sonnet" }] } })];
const REVIEWS = ["review_1", "review_2", "reliability_review", "reliability_review_back", "plan_review"];

describe("the saved flow of a built-in flow", () => {
  it.each(CODING)("%s runs every step where the previous resolver runs the saved step", (name) => {
    const flow = builtin(name);
    for (const roles of ROLES) {
      const pinned = pinRoleTargets(flow, roles);
      for (const config of CONFIGS) {
        for (const step of claudeSteps(flow)) {
          expect(previous(pinned.flow, step.id, config), `${step.id} ${JSON.stringify(roles)}`).toBe(resolveTarget(step, flow, config, 1, roles).label);
        }
      }
      expect(unpinRoleTargets(pinned.flow, pinned.pins, roles)).toEqual(flow);
    }
  });

  it("keeps a Codex review on Codex after going back", () => {
    const flow = builtin("issue-gitflow");
    const pinned = pinRoleTargets(flow, {}).flow;
    for (const id of REVIEWS) {
      expect(stepOf(pinned, id).agent).toBe("codex");
      expect(previous(pinned, id)).toBe("codex:openai");
      expect(previous(flow, id), "without the written field").toMatch(/^claude/);
    }
    const sonnet = pinRoleTargets(flow, { reviewer: "sonnet" }).flow;
    for (const id of REVIEWS) expect(previous(sonnet, id)).toBe("claude:anthropic:sonnet");
    const coder = pinRoleTargets(flow, { coder: "codex" }).flow;
    expect(stepOf(coder, "implement").model).toBe("codex");
    expect(stepOf(coder, "plan").model).toBe(stepOf(flow, "plan").model);
  });

  it("is not the shipped flow, the unpinned one is", () => {
    const pinned = pinRoleTargets(builtin("issue-gitflow"), {});
    expect(isShippedFlow(pinned.flow)).toBe(false);
    expect(isShippedFlow(unpinRoleTargets(pinned.flow, pinned.pins, {}))).toBe(true);
  });
});

describe("pinRoleTargets and unpinRoleTargets", () => {
  it.each([
    ["a step agent", flowOf("agent_role: reviewer, agent: claude"), {}],
    ["a step model", flowOf("agent_role: reviewer, model: haiku"), {}],
    ["a flow agent", flowOf("agent_role: coder", "agent: codex"), { coder: "sonnet" }],
    ["a flow model that names an agent", flowOf("agent_role: reviewer", "model: 'codex:gpt-5'"), {}],
    ["a coder that is not set", flowOf("agent_role: coder"), {}],
    ["a shell step", parseFlow("name: t\nsteps:\n  - { id: a, type: shell, run: 'true' }\n"), { coder: "codex" }],
  ])("writes nothing for %s", (_name, flow, roles) => {
    const pinned = pinRoleTargets(flow, roles);
    expect(pinned.pins).toEqual([]);
    expect(pinned.flow).toBe(flow);
  });

  it("gives a step with a provider the default agent of its role, not the spec", () => {
    const pinned = pinRoleTargets(flowOf("agent_role: reviewer, provider: openai"), { reviewer: "sonnet" });
    expect(pinned.pins).toEqual([{ step: "a", field: "agent", value: "codex" }]);
  });

  it("puts an empty model back", () => {
    const flow = flowOf("agent_role: reviewer, model: ''");
    const pinned = pinRoleTargets(flow, { reviewer: "sonnet" });
    expect(pinned.pins).toEqual([{ step: "a", field: "model", value: "sonnet", prior: "" }]);
    expect(unpinRoleTargets(pinned.flow, pinned.pins, { reviewer: "sonnet" })).toEqual(flow);
  });

  it("keeps an empty provider out of the saved step and puts it back on restore", () => {
    const flow = flowOf("agent_role: reviewer, provider: ''");
    const pinned = pinRoleTargets(flow, { reviewer: "sonnet" });
    expect(pinned.pins).toEqual([{ step: "a", field: "model", value: "sonnet", emptyProvider: true }]);
    expect(stepOf(pinned.flow, "a")).not.toHaveProperty("provider");
    // a version without roles resolves the saved step as it did before: no unknown provider "" error
    expect(previous(pinned.flow, "a")).toBe("claude:anthropic:sonnet");
    expect(resolveTarget(stepOf(flow, "a"), flow, cfg(), 1, { reviewer: "sonnet" }).label).toBe("claude:anthropic:sonnet");
    expect(unpinRoleTargets(pinned.flow, pinned.pins, { reviewer: "sonnet" })).toEqual(flow);
  });

  it("keeps a field whose step lost its role or whose value changed", () => {
    const pins = [{ step: "a", field: "agent", value: "codex" }];
    for (const flow of [flowOf("agent: codex"), flowOf("agent_role: reviewer, agent: claude")]) {
      expect(unpinRoleTargets(flow, pins, {})).toBe(flow);
    }
  });

  it.each([
    ["no array", "x"],
    ["a number as step", [{ step: 1, field: "agent", value: "codex" }]],
    ["another field", [{ step: "a", field: "prompt", value: "p" }]],
    ["an unknown step", [{ step: "zz", field: "agent", value: "codex" }]],
    ["no value", [null, { step: "a", field: "agent" }]],
  ])("ignores bad pins: %s", (_name, pins) => {
    const flow = flowOf("agent_role: reviewer, agent: codex");
    expect(unpinRoleTargets(flow, pins, {})).toBe(flow);
  });

  it("reads bad roles as nothing set", () => {
    const flow = flowOf("agent_role: reviewer, agent: codex");
    expect(unpinRoleTargets(flow, [{ step: "a", field: "agent", value: "codex" }], { reviewer: 5 })).toEqual(flowOf("agent_role: reviewer"));
  });
});

describe("run.json", () => {
  let dir: string;
  let count = 0;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "role-pins-"));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const newRun = (flowDef: Flow, over: Partial<RunSummary> = {}): RunSummary => {
    const runId = `20261219-082024-ab${String(++count).padStart(2, "0")}`;
    const runDir = join(dir, runId);
    mkdirSync(runDir);
    const run: RunSummary = {
      runId,
      runDir,
      flow: flowDef.name,
      flowDef,
      task: "x",
      vars: {},
      repo: dir,
      status: "succeeded",
      startedAt: "2026-12-19T08:20:24.000Z",
      totalCostUsd: 0,
      history: [],
      state: { next: null, steps: {}, visits: {} },
      ...over,
    };
    return run;
  };
  const raw = (run: RunSummary) => readFileSync(join(run.runDir, "run.json"), "utf8");
  // the saved form: a flow with an outside gate keeps its flow and pins under `gatedFlow` (#1772), any other at the top
  const parsed = (run: RunSummary) => {
    const saved = JSON.parse(raw(run)) as RunSummary & { gatedFlow?: Pick<RunSummary, "flowDef" | "rolePins"> };
    return saved.gatedFlow ? { ...saved, ...saved.gatedFlow } : saved;
  };

  it("holds the written fields, and every loader takes them out again", async () => {
    const flow = builtin("issue-gitflow");
    const run = newRun(flow, { roles: { reviewer: "sonnet" } });
    saveRun(run);
    expect(run.flowDef).toEqual(builtin("issue-gitflow"));
    // issue-gitflow has the outside approval steps (#1722), so run.json keeps its flow under gatedFlow, not as flowDef
    expect(JSON.parse(raw(run))).toHaveProperty("gatedFlow");
    expect(JSON.parse(raw(run))).not.toHaveProperty("flowDef");
    expect(stepOf(parsed(run).flowDef, "review_1").model).toBe("sonnet");
    expect(parsed(run).rolePins).toContainEqual({ step: "review_1", field: "model", value: "sonnet" });
    const loaded = must(loadRun(dir, run.runId), "loaded run");
    for (const got of [loaded, must(await loadRunAsync(dir, run.runId), "async run")]) {
      expect(got.flowDef).toEqual(flow);
      expect(got).not.toHaveProperty("rolePins");
    }
    expect(isShippedFlow(loaded.flowDef)).toBe(true);
    const slim = must(must(readIndexSlot(dir, run.runId)?.entry, "index entry").slim, "slim run");
    expect(slim).not.toHaveProperty("rolePins");
    expect(stepOf(slim.flowDef, "review_1").model).toBeUndefined();
    const first = raw(run);
    saveRun(loaded);
    expect(raw(run)).toBe(first);
  });

  it("writes a run without roles in its flow as before", () => {
    const run = newRun(flowOf("model: sonnet"));
    saveRun(run);
    expect(raw(run)).toBe(JSON.stringify(run, null, 2));
  });

  /** A run that ended, with a whole event stream. */
  const ended = (): RunSummary => {
    const flowDef = flowOf("agent_role: reviewer");
    const run = newRun(flowDef);
    const stream = evidenceStream(run.runDir, run.runId);
    stream.append({ type: "run.created", flow: { name: "t" }, by: { kind: "cli" } });
    stream.append({ type: "run.started" });
    stream.append({ type: "run.completed" });
    return run;
  };

  it("gives a saved run evidence that verifies", () => {
    const run = ended();
    saveRun(run);
    expect(finalizeRunEvidence(run)).toMatchObject({ state: "written" });
    expect(verifyRunEvidence(run.runDir, run.runId).verified).toBe(true);
    expect(flowDefinitionHash(storedFlowDef(run).flowDef)).toBe(flowDefinitionHash(parsed(run).flowDef));
  });

  it("hashes the record as it is when an older version saved it", () => {
    const run = ended();
    writeFileSync(join(run.runDir, "run.json"), JSON.stringify(run, null, 2));
    expect(finalizeRunEvidence(run).state).toBe("written");
    expect(verifyRunEvidence(run.runDir, run.runId).verified).toBe(true);
  });
});
