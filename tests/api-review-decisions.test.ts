import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { evidenceTarget, prepareApiStep, quarantinedContext, reviewRead } from "../src/agents/api-step.js";
import { specReadiness } from "../src/agents/readiness.js";
import { resolveTarget, type Target } from "../src/agents/targets.js";
import { gateTarget, resolveStepProfile, type StepProfile } from "../src/agents/tool-gate.js";
import { ConfigSchema, type Config } from "../src/config.js";
import type { Scope } from "../src/engine/execute.js";
import { boundAgentPrompt, labelOutput, UNTRUSTED_DATA_NOTE, type OutputClassifier } from "../src/engine/untrusted.js";
import { parseFlow } from "../src/flow/load.js";
import type { ClaudeStep } from "../src/flow/schema.js";

// Fake values only: the sensitive pattern below is how the tests mark a "secret".
const SECRET = "SENTINEL-ABC";
const KEY_VARIABLE = "TEST_API_REVIEW_KEY";

const config = (): Config =>
  ConfigSchema.parse({
    protected_branches: [],
    help: { sensitive_patterns: [`${SECRET.slice(0, 9)}[A-Z]+`] },
    providers: {
      anthropic: { kind: "anthropic", api_key_env: KEY_VARIABLE },
      openai: { kind: "openai", api_key_env: KEY_VARIABLE },
    },
    roles: { reviewer: "api:anthropic:test-model" },
  });

const FLOW = `name: t
workspace: inplace
steps:
  - id: review
    type: claude
    agent_role: reviewer
    permission_mode: dontAsk
    allowed_tools: [Read]
    prompt: Review the change.
`;

const flow = parseFlow(FLOW);
const step = flow.steps[0] as ClaudeStep;
const scope = { flow, ctx: { vars: {} } } as unknown as Pick<Scope, "flow" | "ctx">;
const target = (): Target => resolveTarget(step, flow, config(), 1);

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "api-review-decisions-"));
});
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  vi.stubEnv(KEY_VARIABLE, "not-a-real-key-placeholder");
});

/** A stub of the engine's parts an API step reads. */
const engine = (extra: Record<string, unknown> = {}, summary: Record<string, unknown> = {}) =>
  ({ config: config(), summary: { workdir: dir, ...summary }, log: () => {}, ...extra }) as unknown as Parameters<typeof prepareApiStep>[0]["engine"];

describe("the decisions of an API step, before and after a call", () => {
  it.each([
    ["a run container", { container: {} }, {}, /run container/],
    ["an assigned AI account", {}, { aiAccounts: { claude: "a1" } }, /assigned AI account/],
  ] as const)("refuses %s", async (_name, extra, summary, message) => {
    const e = engine(extra, summary);
    const r = await prepareApiStep({ target: target(), step, scope, engine: e });
    expect("refused" in r && r.refused.error).toMatch(message);
    expect(e.accessFailed).toBe(true);
  });

  it("refuses a writing step", async () => {
    const writing = parseFlow(`name: t\nsteps:\n  - { id: w, type: claude, model: "api:anthropic:test-model", prompt: x }\n`);
    const w = writing.steps[0] as ClaudeStep;
    const r = await prepareApiStep({ target: resolveTarget(w, writing, config(), 1), step: w, scope: { flow: writing, ctx: { vars: {} } } as unknown as Pick<Scope, "flow" | "ctx">, engine: engine() });
    expect("refused" in r && r.refused.error).toMatch(/read-only/);
  });

  it("refuses a missing key by its name, and says to restart", async () => {
    vi.stubEnv(KEY_VARIABLE, "");
    const r = await prepareApiStep({ target: target(), step, scope, engine: engine() });
    expect("refused" in r && r.refused.error).toBe(`the API key is missing or was refused: set ${KEY_VARIABLE} in the server's environment and restart the server`);
  });

  it("puts the change into the prompt as data, scrubbed", async () => {
    const known = { files: new Set<string>(), sections: [{ path: "review.diff", text: `+token ${SECRET}-TWO\n` }] };
    const r = await prepareApiStep({ target: target(), step, scope, engine: engine(), known });
    expect("bind" in r).toBe(true);
    if (!("bind" in r)) return;
    const bound = r.bind(boundAgentPrompt({ prompt: "Review." }, {}, { stepTypes: {} }));
    expect("refused" in bound).toBe(false);
    if ("refused" in bound) return;
    expect(bound.prompt).toContain('source="review.diff"');
    expect(bound.prompt).not.toContain(SECRET);
    expect(bound.system).toContain(UNTRUSTED_DATA_NOTE);
  });

  it("holds a file the model reads that is quarantined or needs approval", async () => {
    const quarantine: OutputClassifier = () => ({ quarantine: true });
    await expect(reviewRead({ config: config(), summary: {}, classifier: quarantine }, "plain")).rejects.toThrow(/quarantined/);
    const approval: OutputClassifier = () => ({ requireApproval: true });
    await expect(reviewRead({ config: config(), summary: {}, classifier: approval }, "plain")).rejects.toThrow(/approval/);
  });

  it("scrubs a file the model reads and wraps it as data", async () => {
    const out = await reviewRead({ config: config(), summary: {} }, `text ${SECRET}-THREE end`);
    expect(out).not.toContain(SECRET);
    expect(out).toContain('source="review.read_file"');
  });

  it("stops the context when the classifier quarantines a part of it", () => {
    expect(quarantinedContext({ items: [] })).toBeUndefined();
    const label = { ...labelOutput("x", { path: "review.diff", kind: "command" }), quarantined: true as const };
    expect(quarantinedContext({ items: [{ path: "review.diff", text: "x", label }] })).toMatch(/quarantined \(review\.diff\)/);
  });

  it("names the evidence target of an API reviewer in the form the evidence reads", () => {
    expect(evidenceTarget("api:openai:gpt-5", config())).toBe("codex:openai:gpt-5");
    expect(evidenceTarget("claude:anthropic:sonnet", config())).toBe("claude:anthropic:sonnet");
  });

  it("is ready for the roles screen with the key only", () => {
    const facts = { setup: { items: [] }, providers: [] };
    expect(specReadiness("api:anthropic:m", config(), facts)).toMatchObject({ ready: true });
    vi.stubEnv(KEY_VARIABLE, "");
    expect(specReadiness("api:anthropic:m", config(), facts)).toMatchObject({ ready: false, state: "signed-out" });
  });

  it("checks a declared tool profile against reading files only", () => {
    const grant = (kind: string, operation: string) => ({ kind, operations: [operation], targets: ["*"], dataClassification: "restricted", credential: "none", timeoutMs: null, maxConcurrent: null, outputCapBytes: null, approval: "none" });
    const toolProfile = { version: 1, profile: { id: "reader", version: "1" }, grants: [grant("files", "read"), grant("builtin", "call")] };
    const made = resolveStepProfile(step, scope, { config: config(), toolProfile }, { boxed: false, isolated: true }) as StepProfile;
    const gate = (profile: StepProfile, t: Target) => gateTarget(t, profile, { step, engine: engine() as never, boxed: false, isolated: true, draft: false });
    for (const agent of ["claude", "codex"] as const) {
      const g = gate(made, { ...target(), agent });
      expect(g.refused).toBeUndefined();
      expect(g.line).toContain("on the API runner: enforced");
    }
    const noRead = { ...made, session: { ...made.session, profile: { ...made.session.profile, grants: [] } } };
    expect(gate(noRead, target()).refused).toContain("cannot hold files limit-operations");
  });
});
