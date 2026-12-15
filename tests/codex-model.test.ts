// The model of a Codex step in a run container (#1516). Unit tests: pure functions, no process and no server.
import { describe, expect, it } from "vitest";
import {
  CODEX_CONTAINER_DEFAULT_MODEL,
  CODEX_DEFAULT_MODEL_LINE,
  codexModelNotFoundError,
  codexModelStop,
  containerCodexTarget,
  isCodexModelNotFound,
  knownWrongCodexModel,
} from "../src/agents/codex-model.js";
import { isAuthError, isLimitError, isTransientError, resolveTarget, toTarget, parseSpec } from "../src/agents/targets.js";
import { ConfigSchema, type Config } from "../src/config.js";
import { parseFlow } from "../src/flow/load.js";

const cfg = (over: Record<string, unknown> = {}): Config => ConfigSchema.parse({ protected_branches: [], providers: { ollama: { kind: "ollama" } }, ...over });
const target = (spec: string, config = cfg()) => toTarget(parseSpec(spec, ["anthropic", "openai", "ollama", "lmstudio"]), config);
const REPORT = "unexpected status 404 Not Found: The model `gpt-5-codex` does not exist or you do not have access to it.";

describe("containerCodexTarget", () => {
  it("gives a Codex step on OpenAI with no model the default, in a container", () => {
    const r = containerCodexTarget(target("codex"), true);
    expect(r.defaulted).toBe(true);
    expect(r.target.model).toBe(CODEX_CONTAINER_DEFAULT_MODEL);
    expect(r.target.label).toBe("codex:openai:gpt-6.3-astra");
  });

  it("changes nothing outside a container", () => {
    const t = target("codex");
    expect(containerCodexTarget(t, false)).toEqual({ target: t, defaulted: false });
  });

  it("changes nothing when a model is set, for a Claude target or for a local provider", () => {
    for (const spec of ["codex:gpt-5.1", "sonnet", "codex:ollama:qwen3-coder"]) {
      const t = target(spec);
      expect(containerCodexTarget(t, true)).toEqual({ target: t, defaulted: false });
    }
  });

  it("the log line names the default and where to set another model", () => {
    expect(CODEX_DEFAULT_MODEL_LINE).toContain("gpt-6.3-astra");
    expect(CODEX_DEFAULT_MODEL_LINE).toContain("role setting");
  });

  it("only fills a gap: the model of resolveTarget (role, flow default, step, rule) still wins", () => {
    const config = cfg({ router: { rules: [{ step: "^routed$", model: "codex:gpt-5.1" }] } });
    const flow = parseFlow("name: t\ndefaults: {model: 'codex:gpt-5.2'}\nsteps:\n  - {id: plain, type: claude, prompt: x}\n  - {id: own, type: claude, model: 'codex:gpt-5.3', prompt: x}\n  - {id: routed, type: claude, model: 'codex:gpt-5.3', prompt: x}\n");
    const roleFlow = parseFlow("name: r\nsteps:\n  - {id: review, type: claude, agent_role: reviewer, prompt: x}\n");
    const roles = { reviewer: "codex:gpt-5.4" };
    const models = [...flow.steps, ...roleFlow.steps].map((s, i) => {
      if (s.type !== "claude") return undefined;
      const t = resolveTarget(s, i < flow.steps.length ? flow : roleFlow, config, 1, roles);
      expect(containerCodexTarget(t, true)).toEqual({ target: t, defaulted: false });
      return t.model;
    });
    expect(models).toEqual(["gpt-5.2", "gpt-5.3", "gpt-5.1", "gpt-5.4"]);
  });
});

describe("knownWrongCodexModel", () => {
  it("is true for a refused model and a Claude model name", () => {
    for (const m of ["gpt-5-codex", "GPT-5", "claude-opus-5-5", "sonnet", "opus", "haiku"]) expect(knownWrongCodexModel(m)).toBe(true);
  });

  it("is false for a current model and for no model", () => {
    for (const m of ["gpt-6.3-astra", "gpt-5.1", "gpt-5-mini", undefined]) expect(knownWrongCodexModel(m)).toBe(false);
  });
});

describe("isCodexModelNotFound", () => {
  it("is true for the OpenAI report and for model_not_found", () => {
    expect(isCodexModelNotFound(REPORT)).toBe(true);
    expect(isCodexModelNotFound('{"code":"model_not_found"}')).toBe(true);
  });

  it("is false for a sign-in, a limit and a server error", () => {
    for (const e of ["unexpected status 401 Unauthorized", "You've hit your usage limit (429 rate limit)", "server error 500", undefined]) expect(isCodexModelNotFound(e)).toBe(false);
  });

  it("stays fast on long input that does not match", () => {
    const long = `model ${"x ".repeat(50_000)}`;
    const started = performance.now();
    expect(isCodexModelNotFound(long)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("codexModelNotFoundError", () => {
  const msg = (o: Partial<Parameters<typeof codexModelNotFoundError>[0]> = {}) => codexModelNotFoundError({ model: "gpt-6.3-astra", defaulted: false, raw: REPORT, ...o });

  it("names the model, the settings and a short excerpt of OpenAI's text", () => {
    const m = msg();
    for (const part of ["gpt-6.3-astra", "`model:`", "routing rule", "providers.openai.default_model", "OpenAI said:", "does not exist or you do not have access"]) expect(m).toContain(part);
    expect(m).not.toContain("roles.");
    expect(m).not.toContain("Foundry's default");
  });

  it("names the role setting only for a step with a role, and the default only when it was used", () => {
    expect(msg({ role: "reviewer" })).toContain("roles.reviewer");
    expect(msg({ defaulted: true })).toContain("the Foundry's default");
  });

  it("says Codex's own default when no model was sent", () => {
    expect(msg({ model: undefined })).toMatch(/^the Codex model Codex's own default is not available/);
  });

  it("cuts a long text to one short line", () => {
    const m = msg({ raw: `a\n${"b".repeat(1000)}` });
    expect(m.split("\n")).toHaveLength(1);
    expect(m.length).toBeLessThan(700);
  });

  it("is not read as a sign-in, a limit or a short outage, and gives no wrong advice", () => {
    for (const m of [msg(), msg({ model: undefined, defaulted: true, role: "coder" })]) {
      expect(isAuthError(m, "")).toBe(false);
      expect(isLimitError(m, "")).toBe(false);
      expect(isTransientError(m, "")).toBe(false);
      expect(m).not.toMatch(/codex login|401|containers off|not logged in|unauthorized/i);
    }
  });
});

describe("codexModelStop", () => {
  it("names the model and the settings, and does not advise to switch containers off", () => {
    const s = codexModelStop("gpt-5-codex");
    for (const part of ["gpt-5-codex", "roles.reviewer", "gpt-6.3-astra", "routing rule"]) expect(s).toContain(part);
    expect(s).not.toMatch(/containers off|codex login|401/i);
  });
});
