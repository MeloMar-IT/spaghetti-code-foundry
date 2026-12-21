// test-budget: the run cases of this file start whole flows (runFlow) and the posted-plan and pull-request cases start git and
// fake tools; the module load of the engine is most of the time. The role cases are unit tests of the resolver.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CODEX_CONTAINER_DEFAULT_MODEL } from "../src/agents/codex-model.js";
import type { ReadinessFacts } from "../src/agents/readiness.js";
import { agentName, needsClaudeSignIn, resolveTarget, roleSpecs, runRoles } from "../src/agents/targets.js";
import { ConfigSchema, type Config } from "../src/config.js";
import { stepEnv, type Scope, type StepEnvEngine } from "../src/engine/execute.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";
import type { ClaudeStep, Flow } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { applyRolesChange, parseRolesBody, roleChoices, rolesView, sameAgentWarning } from "../src/server/api-agent-roles.js";
import { HttpError } from "../src/server/http.js";

const FAKE_CLAUDE = resolve("tests/fixtures/fake-claude.mjs");
const FAKE_CODEX = resolve("tests/fixtures/fake-codex.mjs");

const cfg = (over: Record<string, unknown> = {}): Config => ConfigSchema.parse(over);
const builtin = (name: string): Flow => parseFlow(readFileSync(`flows/${name}.yaml`, "utf8"));
const claudeSteps = (flow: Flow) => flow.steps.filter((s): s is ClaudeStep => s.type === "claude");
const target = (flow: Flow, id: string, config: Config, roles?: Record<string, string>) =>
  resolveTarget(claudeSteps(flow).find((s) => s.id === id)!, flow, config, 1, roles).label;

/** The resolver of a version without roles: it does not read `agent_role`, on the step or in the defaults. */
const previousTarget = (flow: Flow, id: string, config: Config) => {
  const { agent_role: _d, ...defaults } = flow.defaults;
  const found = claudeSteps(flow).find((s) => s.id === id);
  if (!found) throw new Error(`no step ${id}`);
  const { agent_role: _s, ...step } = found;
  return resolveTarget(step, { ...flow, defaults }, config, 1, {}).label;
};

const CODING = ["issue-gitflow", "issue-code-daily", "issue-plan"];
const OPUS = "claude:anthropic:claude-opus-5-5";

describe("built-in flows with no roles set", () => {
  it.each(CODING)("%s runs every step where it ran before", (name) => {
    const flow = builtin(name);
    const reviews = claudeSteps(flow).filter((s) => s.agent_role === "reviewer");
    expect(claudeSteps(flow).filter((s) => s.agent === "codex")).toEqual([]);
    for (const s of reviews) expect(resolveTarget(s, flow, cfg(), 1).label).toBe("codex:openai");
    const ids = claudeSteps(flow).map((s) => s.id);
    if (ids.includes("implement")) expect(target(flow, "implement", cfg())).toBe("claude:anthropic:claude-sonnet-5-5");
    for (const id of ["plan", "revise_plan"]) if (ids.includes(id)) expect(target(flow, id, cfg())).toBe(OPUS);
  });

  it("has the review steps in the coding flow", () => {
    const ids = claudeSteps(builtin("issue-gitflow")).filter((s) => s.agent_role === "reviewer").map((s) => s.id);
    expect(ids).toEqual(expect.arrayContaining(["plan_review", "review_1", "review_2", "reliability_review", "reliability_review_back"]));
  });

  it("keeps a default_model of the reviewer's agent", () => {
    expect(target(builtin("issue-plan"), "plan_review", cfg({ default_model: "codex:gpt-5" }))).toBe("codex:openai:gpt-5");
    expect(target(builtin("issue-plan"), "plan_review", cfg({ default_model: "sonnet" }))).toBe("codex:openai");
  });
});

describe("roles", () => {
  const swapped = cfg({ roles: { coder: "codex", reviewer: "sonnet" } });

  it("moves reviews to Claude and the code steps to Codex", () => {
    const flow = builtin("issue-gitflow");
    for (const id of ["plan_review", "review_1", "review_2", "reliability_review"]) expect(target(flow, id, swapped)).toBe("claude:anthropic:sonnet");
    for (const id of ["implement", "address_review_1"]) expect(target(flow, id, swapped)).toBe("codex:openai");
    expect(target(flow, "plan", swapped)).toBe(OPUS);
  });

  it("lets a repository override one role", () => {
    const config = cfg({ roles: { coder: "opus", reviewer: "codex", repositories: { "acme/app": { reviewer: "sonnet" } } } });
    expect(roleSpecs(config, "Acme/App")).toEqual({ coder: "opus", reviewer: "sonnet" });
    expect(roleSpecs(config, "acme/other")).toEqual({ coder: "opus", reviewer: "codex" });
    expect(roleSpecs(cfg({ roles: { reviewer: "sonnet", repositories: { "acme/app": { coder: "codex" } } } }), "acme/app")).toEqual({ coder: "codex", reviewer: "sonnet" });
    expect(roleSpecs(cfg(), "constructor")).toEqual({});
  });

  it("refuses an upper-case repository and an empty spec", () => {
    expect(() => cfg({ roles: { repositories: { "Acme/App": {} } } })).toThrow(/lower case/);
    expect(() => cfg({ roles: { reviewer: " " } })).toThrow();
  });

  const flowOf = (step: string, defaults = "") =>
    parseFlow(`name: t\n${defaults}steps:\n  - { id: s, type: claude, prompt: x, permission_mode: dontAsk, allowed_tools: [Read], ${step} }\n`);
  const of = (flow: Flow, config: Config) => resolveTarget(flow.steps[0] as ClaudeStep, flow, config, 1).label;

  it("keeps router rules above roles", () => {
    const flow = builtin("issue-gitflow");
    expect(target(flow, "review_1", cfg({ roles: { reviewer: "codex" }, router: { rules: [{ step: "^review_1$", model: "opus" }] } }))).toBe("claude:anthropic:opus");
    expect(target(flow, "review_1", cfg({ router: { rules: [{ agent: "codex", model: "sonnet" }] } }))).toBe("claude:anthropic:sonnet");
  });

  it("keeps a step or flow that names an agent or model above roles", () => {
    const config = cfg({ roles: { coder: "sonnet", reviewer: "codex" } });
    expect(of(flowOf("agent_role: reviewer, agent: claude"), config)).toBe("claude:anthropic");
    expect(of(flowOf("agent_role: reviewer, model: haiku"), config)).toBe("claude:anthropic:haiku");
    expect(of(flowOf("agent_role: coder", "defaults: { agent: codex }\n"), config)).toBe("codex:openai");
    // skill_role alone is not a role
    expect(of(flowOf("skill_role: reviewer"), config)).toBe("claude:anthropic");
  });

  it("reports a spec that cannot run when the step runs", () => {
    expect(() => of(flowOf("agent_role: reviewer"), cfg({ roles: { reviewer: "ollama" } }))).toThrow(/needs a model/);
  });

  it("counts the roles for the Claude sign-in", () => {
    const flow = flowOf("agent_role: reviewer");
    expect(needsClaudeSignIn(flow, cfg(), ".")).toBe(false);
    expect(needsClaudeSignIn(flow, cfg(), ".", undefined, undefined, undefined, { reviewer: "sonnet" })).toBe(true);
  });

  it("does not hold a job for an advisory review that may be skipped", () => {
    const advisory = flowOf("agent_role: reviewer, skip_if_signed_out: true");
    expect(needsClaudeSignIn(advisory, cfg(), ".", undefined, undefined, undefined, { reviewer: "sonnet" })).toBe(false);
    const plain = flowOf("agent_role: reviewer");
    expect(needsClaudeSignIn(plain, cfg(), ".", undefined, undefined, undefined, { reviewer: "sonnet" })).toBe(true);
  });

  it("resolves an api: reviewer to a call through the provider's API (#1628)", () => {
    const flow = flowOf("agent_role: reviewer");
    const own = (spec: string, over: Record<string, unknown> = {}) => resolveTarget(flow.steps[0] as ClaudeStep, flow, cfg({ roles: { reviewer: spec }, ...over }), 1);
    expect(own("api:anthropic:m")).toMatchObject({ label: "api:anthropic:m", via: "api", agent: "claude" });
    expect(own("api:openai:gpt-5")).toMatchObject({ label: "api:openai:gpt-5", via: "api", agent: "codex" });
    expect(own("api:openai", { providers: { openai: { kind: "openai", default_model: "d" } } }).label).toBe("api:openai:d");
    expect(own("api:mine:m", { providers: { mine: { kind: "anthropic" } } }).label).toBe("api:mine:m");
    expect(() => own("api:anthropic")).toThrow(/name a model/);
    expect(() => own("api:ollama:x")).toThrow(/anthropic or openai/);
    expect(() => own("api:nope:x")).toThrow(/known provider/);
    // a rule for an agent leaves it alone; a rule without one still wins
    expect(own("api:anthropic:m", { router: { rules: [{ agent: "claude", model: "sonnet" }] } }).label).toBe("api:anthropic:m");
    expect(own("api:anthropic:m", { router: { rules: [{ model: "sonnet" }] } }).label).toBe("claude:anthropic:sonnet");
  });

  it("needs no Claude sign-in for an api: reviewer, and refuses an api: coder", () => {
    expect(needsClaudeSignIn(flowOf("agent_role: reviewer"), cfg(), ".", undefined, undefined, undefined, { reviewer: "api:anthropic:m" })).toBe(false);
    expect(() => cfg({ roles: { coder: "api:openai:gpt-5" } })).toThrow(/writing code through the API/);
    expect(() => cfg({ roles: { repositories: { "acme/app": { coder: "api:openai:gpt-5" } } } })).toThrow(/writing code through the API/);
    expect(cfg({ roles: { reviewer: "api:openai:gpt-5" } }).roles.reviewer).toBe("api:openai:gpt-5");
  });

  it("reads old runs as nothing set, and names the agent of a label", () => {
    expect(runRoles({})).toEqual({});
    expect(["claude:anthropic:sonnet", "codex:openai", ""].map(agentName)).toEqual(["Claude", "Codex", undefined]);
  });
});

describe("step environment", () => {
  it("says who ran each step and which failed", () => {
    const record = (agent: string, ok = true) => ({ ok, output: "", agent });
    const scope = {
      flow: parseFlow("name: t\nsteps:\n  - { id: a, type: shell, run: 'true' }\n"),
      prefix: "",
      depth: 0,
      visits: {},
      ctx: { vars: {}, steps: { review_1: record("claude:anthropic:sonnet"), review_2: record("codex:openai", false), build: record("") } },
    } as unknown as Scope;
    const env = stepEnv(scope, { config: cfg(), baseEnv: {} } as unknown as StepEnvEngine);
    expect(env.FACTORY_AGENT_OF_REVIEW_1).toBe("Claude");
    expect(env.SCF_AGENT_OF_REVIEW_2).toBe("Codex");
    expect(env.FACTORY_AGENT_OF_BUILD).toBe("");
    expect([env.FACTORY_FAILED_REVIEW_1, env.FACTORY_FAILED_REVIEW_2]).toEqual(["", "1"]);
  });
});

describe("the posted plan", () => {
  const plan = "The plan.\nSKILL_REQUEST: {\"version\":1,\"skills\":[]}\nPLAN_STATUS: READY";
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-roles-post-"));
    mkdirSync(join(dir, "bin"));
    symlinkSync(resolve("tests/fixtures/fake-gh.sh"), join(dir, "bin", "gh"));
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  /** The post step alone; `said` is what the fake gh was given. */
  const post = async (review: string, env: Record<string, string> = {}, revised = "") => {
    const log = join(mkdtempSync(join(dir, "call-")), "gh.log");
    vi.stubEnv("FAKE_GH_LOG", log);
    const r = await runShellStepAlone({
      flow: builtin("issue-plan"),
      stepId: "post_plan",
      workspace: dir,
      runDir: dir,
      fakeTools: join(dir, "bin"),
      vars: { github_repo: "acme/app", issue: "5" },
      outputs: [["plan", plan], ["plan_review", review], ...(revised ? [["revise_plan", revised] as [string, string]] : [])],
      env: { FACTORY_RAN_PLAN: "1", FACTORY_RAN_PLAN_REVIEW: "2", ...env },
    });
    return { ok: r.ok, output: `${r.output}\n${r.stderr}`, said: readFileSync(log, "utf8") };
  };

  it("names the agent that reviewed", async () => {
    const r = await post("Fine.\nVERDICT: APPROVE", { FACTORY_AGENT_OF_PLAN_REVIEW: "Claude" }, plan);
    expect(r.said, r.output).toContain("checked against the code by Claude");
  });

  it("names the reviewer's risk score and notes at the risk gate", async () => {
    const log = join(mkdtempSync(join(dir, "call-")), "gh.log");
    vi.stubEnv("FAKE_GH_LOG", log);
    const scored = "The plan.\nRISK_SCORE: 40\nRISK_REASON: small\nSKILL_REQUEST: {\"version\":1,\"skills\":[]}\nPLAN_STATUS: READY";
    const r = await runShellStepAlone({
      flow: builtin("issue-gitflow"),
      stepId: "risk_gate",
      workspace: dir,
      runDir: dir,
      fakeTools: join(dir, "bin"),
      vars: { github_repo: "acme/app", issue: "5" },
      outputs: [["plan", scored], ["plan_review", "Check x.\nRISK_SCORE: 60\nVERDICT: CHANGES"]],
      env: { FACTORY_RAN_PLAN: "1", FACTORY_RAN_PLAN_REVIEW: "2", FACTORY_AGENT_OF_PLAN_REVIEW: "Claude" },
    });
    const said = readFileSync(log, "utf8");
    expect(said, `${r.output}\n${r.stderr}`).toContain("Claude scored it 60");
    expect(said).toContain("## Claude review notes (not yet worked in)");
  });

  it.each([
    ["empty", "", {}],
    ["failed, with partial output", "half a review", { FACTORY_FAILED_PLAN_REVIEW: "1" }],
  ] as const)("says so when the review is %s", async (_name, output, env) => {
    const r = await post(output, env);
    expect(r.said).toContain("not checked against the code: the reviewer could not run");
    expect(r.said).not.toContain("half a review");
  });
});

describe("pull request bodies", () => {
  let dir: string;
  const work = () => join(dir, "work");
  const git = (...args: string[]) => execFileSync("git", ["-C", work(), "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { stdio: "pipe" });
  const story = (n: number, title: string, reviewer: string) =>
    git("commit", "-q", "--allow-empty", "-m", `Resolve #${n}: ${title}`, "-m", `Written by Claude, reviewed by ${reviewer}, tests passing. Spaghetti Code Foundry run r${n}`);

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-roles-pr-"));
    mkdirSync(join(dir, "bin"));
    symlinkSync(resolve("tests/fixtures/fake-gh.sh"), join(dir, "bin", "gh"));
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", join(dir, "origin.git")]);
    execFileSync("git", ["clone", "-q", join(dir, "origin.git"), work()], { stdio: "pipe" });
    git("commit", "-q", "--allow-empty", "-m", "start");
    git("push", "-q", "origin", "HEAD:main");
    story(3, "First", "Codex");
    story(4, "Second", "Claude");
    git("push", "-q", "origin", "HEAD:develop", "HEAD:factory/daily-2026-01-01");
    git("fetch", "-q", "origin");
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("names each story's reviewer in the daily pull request", () => {
    const log = join(dir, "daily.log");
    execFileSync(process.execPath, [resolve("tools/daily-branch"), "open-pr", "factory/daily-2026-01-01"], {
      cwd: work(),
      env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, FAKE_GH_LOG: log, FACTORY_GH_BIN: join(dir, "bin", "gh"), FACTORY_VAR_GITHUB_REPO: "acme/app" },
      stdio: "pipe",
    });
    const said = readFileSync(log, "utf8");
    expect(said).toContain("- #3 First (reviewed by Codex)");
    expect(said).toContain("- #4 Second (reviewed by Claude)");
  });

  it("names each story's reviewer in the release pull request", async () => {
    const log = join(dir, "release.log");
    vi.stubEnv("FAKE_GH_LOG", log);
    const runDir = mkdtempSync(join(dir, "run-"));
    writeFileSync(join(runDir, "checks.md"), "ok\n");
    const r = await runShellStepAlone({
      flow: builtin("release-daily"),
      stepId: "release_pr",
      workspace: work(),
      runDir,
      fakeTools: join(dir, "bin"),
      vars: { github_repo: "acme/app", develop_branch: "develop", main_branch: "main" },
    });
    const body = readFileSync(join(runDir, "pr.md"), "utf8");
    expect(body, r.stderr).toContain("- #3 First (reviewed by Codex)");
    expect(body).toContain("- #4 Second (reviewed by Claude)");
  });
});

describe("the built-in flow wiring", () => {
  const flow = builtin("issue-gitflow");
  const step = (id: string) => flow.steps.find((s) => s.id === id)!;

  it("commits with the reviewer from the records", () => {
    const run = (step("commit") as { run: string }).run;
    expect(run).toContain("${FACTORY_AGENT_OF_REVIEW_1:-the reviewer}");
    expect(run).not.toContain("reviewed by Codex");
  });

  it("only skips the plan review", () => {
    for (const id of ["review_1", "review_2", "reliability_review"]) expect(step(id).on_failure).toBeUndefined();
    expect((step("plan_review") as ClaudeStep).skip_if_signed_out).toBe(true);
    expect(step("plan_review").on_failure).toBe("size_gate");
  });
});

describe("a run", () => {
  let dir: string;
  const env = { claude: process.env.FACTORY_CLAUDE_BIN, codex: process.env.FACTORY_CODEX_BIN };
  beforeAll(() => {
    chmodSync(FAKE_CLAUDE, 0o755);
    chmodSync(FAKE_CODEX, 0o755);
    process.env.FACTORY_CLAUDE_BIN = FAKE_CLAUDE;
    process.env.FACTORY_CODEX_BIN = FAKE_CODEX;
    dir = mkdtempSync(join(tmpdir(), "agent-roles-"));
  });
  afterAll(() => {
    for (const [name, value] of [["FACTORY_CLAUDE_BIN", env.claude], ["FACTORY_CODEX_BIN", env.codex]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const review = (id: string, prompt: string, extra = "") =>
    `  - { id: ${id}, type: claude, agent_role: reviewer, permission_mode: dontAsk, allowed_tools: [Read], prompt: "${prompt}"${extra} }\n`;
  const start = (steps: string, config: Config) =>
    runFlow(parseFlow(`name: t\nworkspace: empty\nsteps:\n${steps}`), { config, task: "x", repo: dir, runsDir: join(dir, "runs") });

  it("keeps the roles it started with after a resume", async () => {
    const waiting = await start(review("one", "SAY one") + "  - { id: ok, type: approval, message: go }\n" + review("two", "SAY two"), cfg({ roles: { reviewer: "codex" } }));
    expect(waiting.status).toBe("waiting");
    expect(waiting.roles).toEqual({ reviewer: "codex" });
    // #1422: a version without roles reads run.json as it is, and must find the reviewer of the pending step there
    const saved = JSON.parse(readFileSync(join(waiting.runDir, "run.json"), "utf8")) as { flowDef: Flow; rolePins: unknown };
    expect(saved.rolePins).toContainEqual({ step: "two", field: "model", value: "codex" });
    expect(previousTarget(saved.flowDef, "two", cfg())).toBe("codex:openai");
    const two = claudeSteps(waiting.flowDef).find((s) => s.id === "two");
    expect(two).toBeDefined();
    expect(two).not.toHaveProperty("model");
    const done = await resumeRun({ runId: waiting.runId, runsDir: join(dir, "runs"), config: cfg({ roles: { reviewer: "sonnet" } }), decision: { approved: true } });
    expect(done.status).toBe("succeeded");
    expect(done.roles).toEqual({ reviewer: "codex" });
    expect(done.history.at(-1)!.agent).toMatch(/^codex/);
    const doneTwo = claudeSteps(done.flowDef).find((s) => s.id === "two");
    expect(doneTwo).toBeDefined();
    expect(doneTwo).not.toHaveProperty("model");
  });

  const advisory = review("one", "CLAUDE_SIGNED_OUT",", skip_if_signed_out: true, on_failure: after") + "  - { id: after, type: shell, run: 'echo went on', jump_only: true }\n";

  it("goes on when an advisory reviewer is signed out", async () => {
    const run = await start(advisory, cfg({ roles: { reviewer: "sonnet" } }));
    expect(run.status).toBe("succeeded");
    expect(run.history.map((h) => [h.id, h.ok])).toEqual([["one", false], ["after", true]]);
  });

  it("waits when any other reviewer is signed out", async () => {
    const run = await start(review("one", "CLAUDE_SIGNED_OUT"),cfg({ roles: { reviewer: "sonnet" } }));
    expect(run.status).toBe("stopped");
    expect(run.reason).toMatch(/sign/i);
  });

  it("goes on when the reviewer is not installed", async () => {
    process.env.FACTORY_CLAUDE_BIN = join(dir, "no-such-claude");
    try {
      const run = await start(advisory, cfg({ roles: { reviewer: "sonnet" } }));
      expect(run.history.map((h) => [h.id, h.ok])).toEqual([["one", false], ["after", true]]);
    } finally {
      process.env.FACTORY_CLAUDE_BIN = FAKE_CLAUDE;
    }
  });
});

describe("API reviewer choices", () => {
  const KEY = "TEST_ROLES_API_KEY";
  const NOTE = "API review, no repository search — the diff and requested files are sent to";
  const REFUSED = "coder: writing code through the API is not supported: use api: for the reviewer only";
  const provider = { anthropic: { kind: "anthropic", api_key_env: KEY }, openai: { kind: "openai", api_key_env: KEY } };
  const api = (over: Record<string, unknown> = {}) => cfg({ providers: provider, ...over });
  const facts: ReadinessFacts = {
    setup: { items: (["claude", "claude-sign-in", "codex", "codex-sign-in"] as const).map((id) => ({ id, state: "ok" as const })) },
    providers: [],
  };
  const text = `providers:\n  anthropic: {kind: anthropic, api_key_env: ${KEY}}\n`;
  const apiChoices = (config: Config) => roleChoices(config, facts).filter((c) => c.via === "api");
  const thrown = (fn: () => unknown): HttpError => {
    try {
      fn();
    } catch (e) {
      if (e instanceof HttpError) return e;
      throw e;
    }
    throw new Error("nothing was thrown");
  };

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("offers one choice per built-in provider, with its label and note", () => {
    vi.stubEnv(KEY, "not-a-real-key");
    expect(apiChoices(api())).toMatchObject([
      { spec: "api:anthropic:claude-sonnet-5-5", label: "Claude API: claude-sonnet-5-5 (no command-line tool)", via: "api", note: `${NOTE} Anthropic`, ready: true },
      { spec: `api:openai:${CODEX_CONTAINER_DEFAULT_MODEL}`, label: `OpenAI API: ${CODEX_CONTAINER_DEFAULT_MODEL} (no command-line tool)`, via: "api", note: `${NOTE} OpenAI`, ready: true },
    ]);
    expect(roleChoices(api(), facts).find((c) => c.spec === "sonnet")).not.toHaveProperty("note");
  });

  it("takes the provider's default_model", () => {
    const config = cfg({ providers: { openai: { kind: "openai", default_model: "m1" } } });
    expect(apiChoices(config).map((c) => c.spec)).toContain("api:openai:m1");
  });

  it("leaves a choice out when the provider of that name is of another kind", () => {
    const config = cfg({ providers: { anthropic: { kind: "ollama" } } });
    expect(apiChoices(config).map((c) => c.spec)).toEqual([`api:openai:${CODEX_CONTAINER_DEFAULT_MODEL}`]);
  });

  it.each(["", "   "])("is not ready with the key set to %j", (value) => {
    vi.stubEnv(KEY, value);
    const choices = apiChoices(api());
    expect(choices).toHaveLength(2);
    for (const c of choices) expect(c).toMatchObject({ ready: false, state: "signed-out", detail: `set ${KEY} and restart the server` });
  });

  it("lists a spec set by hand with its note", () => {
    const spec = "api:anthropic:claude-opus-5-5";
    const view = rolesView(api({ roles: { reviewer: spec } }), facts);
    expect(view.choices.find((c) => c.spec === spec)).toMatchObject({ label: "Claude API: claude-opus-5-5 (no command-line tool) (set by hand)", note: `${NOTE} Anthropic` });
  });

  it("marks a repository's default entry when the Foundry reviewer is an API one", () => {
    const { defaults } = rolesView(api({ roles: { reviewer: "api:openai:x" } }), facts, "o/a");
    expect(defaults.reviewer).toMatchObject({ label: "Foundry setting: OpenAI API: x (no command-line tool)", via: "api", note: `${NOTE} OpenAI` });
    expect(defaults.coder).not.toHaveProperty("via");
  });

  it("refuses an api: coder in the body and accepts an api: reviewer", () => {
    const e = thrown(() => parseRolesBody({ coder: " api:openai:gpt-5 " }));
    expect(e).toMatchObject({ status: 400, message: REFUSED, extra: { issues: [{ path: "coder" }] } });
    expect(parseRolesBody({ reviewer: "api:openai:gpt-5", coder: "sonnet" })).toEqual({ reviewer: "api:openai:gpt-5", coder: "sonnet" });
  });

  it.each([undefined, "o/a"])("refuses an api: coder in a change (repository %s)", (repository) => {
    const e = thrown(() => applyRolesChange({ text, change: { coder: "api:openai:gpt-5" }, repository, facts }));
    expect(e).toMatchObject({ status: 400, message: REFUSED, extra: { issues: [{ path: "coder" }] } });
  });

  it("saves an api: reviewer only with the key set", () => {
    const change = { reviewer: "api:anthropic:claude-sonnet-5-5" };
    vi.stubEnv(KEY, "");
    expect(thrown(() => applyRolesChange({ text, change, facts })).status).toBe(400);
    vi.stubEnv(KEY, "not-a-real-key");
    expect(applyRolesChange({ text, change, facts }).config.roles.reviewer).toBe(change.reviewer);
  });
});

describe("GitHub Copilot in the coder and reviewer lists (#1695)", () => {
  type CopilotFact = NonNullable<ReadinessFacts["copilot"]>;
  const facts = (copilot?: CopilotFact): ReadinessFacts => ({
    setup: { items: (["claude", "claude-sign-in", "codex", "codex-sign-in"] as const).map((id) => ({ id, state: "ok" as const })) },
    providers: [],
    ...(copilot ? { copilot } : {}),
  });
  const ready = facts({ installed: true, loggedIn: true });
  const text = "";
  const choice = (f: ReadinessFacts) => roleChoices(cfg(), f).find((c) => c.spec === "copilot");
  const refused = (fn: () => unknown): HttpError => {
    try {
      fn();
    } catch (e) {
      if (e instanceof HttpError) return e;
      throw e;
    }
    throw new Error("nothing was thrown");
  };

  it("lists the choice, ready when installed and signed in", () => {
    expect(choice(ready)).toMatchObject({ label: "GitHub Copilot", agent: "copilot", ready: true, state: "ready" });
  });

  it("is not ready when it is not installed, signed out, or not checked", () => {
    expect(choice(facts({ installed: false }))).toMatchObject({ ready: false, state: "not-installed" });
    expect(choice(facts({ installed: true, loggedIn: false, detail: "no token" }))).toMatchObject({ ready: false, state: "signed-out", detail: "no token" });
    expect(choice(facts())).toMatchObject({ ready: false, state: "not-checked" });
  });

  it("refuses to save it as coder or reviewer unless it is ready", () => {
    const e = refused(() => applyRolesChange({ text, change: { coder: "copilot" }, facts: facts({ installed: false }) }));
    expect(e).toMatchObject({ status: 400, extra: { issues: [{ path: "coder" }] } });
    const r = refused(() => applyRolesChange({ text, change: { reviewer: "copilot" }, facts: facts({ installed: true, loggedIn: false }) }));
    expect(r).toMatchObject({ status: 400, extra: { issues: [{ path: "reviewer" }] } });
  });

  it("saves both roles on Copilot, with the same-agent warning", () => {
    const applied = applyRolesChange({ text, change: { coder: "copilot", reviewer: "copilot" }, facts: ready });
    expect(applied.config.roles).toMatchObject({ coder: "copilot", reviewer: "copilot" });
    expect(rolesView(applied.config, ready).warning).toBe(sameAgentWarning("copilot"));
  });

  it("labels a spec set by hand", () => {
    const view = rolesView(cfg({ roles: { reviewer: "copilot:gpt-5" } }), ready);
    expect(view.choices.find((c) => c.spec === "copilot:gpt-5")?.label).toBe("GitHub Copilot: gpt-5 (set by hand)");
  });

  it("changes nothing when nothing is set", () => {
    const view = rolesView(cfg(), ready);
    expect(view.warning).toBeUndefined();
    expect(view.defaults.reviewer.label).toBe("Default: Codex");
  });
});
