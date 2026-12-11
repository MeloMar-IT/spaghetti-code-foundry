import { describe, expect, it } from "vitest";
import { parseConfigText } from "../src/config.js";
import { specReadiness, type ReadinessFacts } from "../src/agents/readiness.js";
import { LOCAL_ONLY, applyRolesChange, parseRolesBody, roleChoices, rolesView, sameAgentWarning } from "../src/server/api-agent-roles.js";
import { HttpError } from "../src/server/http.js";

// The readiness rule and the pure parts of the coder and reviewer routes: no server, no files.

type State = "ok" | "missing" | "signed-out" | "unknown";
const facts = (o: { claude?: State; claudeIn?: State; codex?: State; codexIn?: State; providers?: ReadinessFacts["providers"] } = {}): ReadinessFacts => ({
  setup: {
    items: [
      { id: "claude", state: o.claude ?? "ok" },
      { id: "claude-sign-in", state: o.claudeIn ?? "ok" },
      { id: "codex", state: o.codex ?? "ok" },
      { id: "codex-sign-in", state: o.codexIn ?? "ok" },
    ],
  },
  providers: o.providers ?? [],
});
const cfg = (text = "") => parseConfigText(text, "config.yaml");
const status = (fn: () => unknown): number | undefined => {
  try {
    fn();
  } catch (e) {
    return e instanceof HttpError ? e.status : undefined;
  }
  return undefined;
};

describe("specReadiness", () => {
  it("is ready for a signed-in Claude", () => {
    expect(specReadiness("sonnet", cfg(), facts())).toMatchObject({ ready: true, state: "ready", agent: "claude" });
  });

  it("says not installed when the program is missing", () => {
    expect(specReadiness("sonnet", cfg(), facts({ claude: "missing" }))).toMatchObject({ ready: false, state: "not-installed", detail: "Claude Code is not installed" });
  });

  it("says not signed in for a signed-out Codex", () => {
    expect(specReadiness("codex", cfg(), facts({ codexIn: "signed-out" }))).toMatchObject({ ready: false, state: "signed-out", detail: "Codex is not signed in", agent: "codex" });
  });

  it("does not count a check that gave no answer as ready", () => {
    expect(specReadiness("codex", cfg(), facts({ codexIn: "unknown" }))).toMatchObject({ ready: false, state: "not-checked" });
    expect(specReadiness("sonnet", cfg(), facts({ claude: "unknown" }))).toMatchObject({ ready: false, state: "not-checked" });
    expect(specReadiness("sonnet", cfg(), { setup: { items: [] }, providers: [] })).toMatchObject({ ready: false, state: "not-checked" });
  });

  it("follows the local provider's answer", () => {
    const c = cfg("providers:\n  ollama: {kind: ollama}\n");
    const down = facts({ providers: [{ name: "ollama", ok: false, detail: "connection refused" }] });
    expect(specReadiness("ollama:qwen3-coder", c, down)).toMatchObject({ ready: false, state: "provider-down", detail: "provider ollama: connection refused" });
    const up = facts({ providers: [{ name: "ollama", ok: true, detail: "", models: ["qwen3-coder:latest"] }] });
    expect(specReadiness("ollama:qwen3-coder", c, up).ready).toBe(true);
  });

  it("refuses a local model that is not in the inventory read now, also one removed since the list loaded", () => {
    const c = cfg("providers:\n  ollama: {kind: ollama}\n");
    const removed = facts({ providers: [{ name: "ollama", ok: true, detail: "", models: ["qwen3-coder:30b"] }] });
    expect(specReadiness("ollama:qwen3-coder:30b", c, removed).ready).toBe(true);
    expect(specReadiness("ollama:qwen3-coder:7b", c, removed)).toMatchObject({ ready: false, state: "model-missing", detail: "model qwen3-coder:7b is not in ollama" });
    const gone = facts({ providers: [{ name: "ollama", ok: true, detail: "", models: [] }] });
    expect(specReadiness("ollama:qwen3-coder", c, gone)).toMatchObject({ ready: false, state: "model-missing" });
  });

  it("does not count a local provider whose inventory was not read as ready", () => {
    const c = cfg("providers:\n  ollama: {kind: ollama}\n");
    expect(specReadiness("ollama:qwen3-coder", c, facts({ providers: [{ name: "ollama", ok: true, detail: "" }] }))).toMatchObject({ ready: false, state: "not-checked" });
  });

  it("refuses a model-missing save through applyRolesChange, with the issue on the role", () => {
    const c = "providers:\n  ollama: {kind: ollama}\n";
    const f = facts({ providers: [{ name: "ollama", ok: true, detail: "", models: ["other"] }] });
    expect(status(() => applyRolesChange({ text: c, change: { reviewer: "ollama:qwen3-coder" }, facts: f }))).toBe(400);
  });

  it("calls a spec that cannot run invalid", () => {
    expect(specReadiness("claude:openai", cfg(), facts())).toMatchObject({ ready: false, state: "invalid" });
  });
});

describe("parseRolesBody", () => {
  it("takes a model or null per role, trimmed", () => {
    expect(parseRolesBody({ coder: " sonnet " })).toEqual({ coder: "sonnet" });
    expect(parseRolesBody({ reviewer: null })).toEqual({ reviewer: null });
  });

  it("refuses anything else with 400", () => {
    for (const bad of [{ x: 1 }, { coder: 5 }, { coder: "" }, { coder: "a".repeat(201) }, [], null, "x", {}]) {
      expect(status(() => parseRolesBody(bad)), JSON.stringify(bad)).toBe(400);
    }
  });
});

describe("applyRolesChange", () => {
  const apply = (text: string, change: object, f = facts(), repository?: string) => applyRolesChange({ text, change, repository, facts: f });

  it("writes a role and null removes it, keeping other text", () => {
    const set = apply("# keep me\nconcurrency: 2\n", { coder: "sonnet" });
    expect(set.changed).toBe(true);
    expect(set.text).toContain("# keep me");
    expect(parseConfigText(set.text, "c").roles.coder).toBe("sonnet");
    const cleared = apply(set.text, { coder: null });
    expect(parseConfigText(cleared.text, "c").roles.coder).toBeUndefined();
    expect(cleared.text).toContain("# keep me");
  });

  it("writes a repository's own entry and removes it when both roles are cleared", () => {
    const set = apply("", { reviewer: "opus" }, facts(), "acme/app");
    expect(parseConfigText(set.text, "c").roles.repositories["acme/app"]).toEqual({ reviewer: "opus" });
    const cleared = apply(set.text, { reviewer: null }, facts(), "acme/app");
    expect(parseConfigText(cleared.text, "c").roles.repositories).toEqual({});
  });

  it("refuses a new value that is not ready, with the issue and no change", () => {
    try {
      apply("concurrency: 2\n", { coder: "codex" }, facts({ codexIn: "signed-out" }));
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(HttpError);
      expect((e as HttpError).status).toBe(400);
      expect((e as HttpError).message).toBe("coder: Codex is not signed in");
      expect((e as HttpError).extra).toEqual({ issues: [{ path: "coder", message: "Codex is not signed in" }] });
    }
  });

  it("does not check a value that stays as it is", () => {
    const text = "roles:\n  reviewer: codex\n";
    const out = apply(text, { coder: "sonnet" }, facts({ codexIn: "signed-out" }));
    expect(out.changed).toBe(true);
    expect(apply(text, { reviewer: "codex" }, facts({ codexIn: "signed-out" })).changed).toBe(false);
  });

  it("checks the role that a reset falls back to", () => {
    const text = "roles:\n  reviewer: sonnet\n";
    expect(status(() => apply(text, { reviewer: null }, facts({ codexIn: "signed-out" })))).toBe(400);
    expect(apply(text, { reviewer: null }, facts()).changed).toBe(true);
  });

  it("checks what a repository falls back to when its own value is removed", () => {
    const text = "roles:\n  reviewer: codex\n  repositories:\n    acme/app: {reviewer: opus}\n";
    expect(status(() => apply(text, { reviewer: null }, facts({ codexIn: "signed-out" }), "acme/app"))).toBe(400);
  });

  it("refuses a config.yaml that cannot be read, and the 51st repository", () => {
    expect(status(() => apply("roles: [", { coder: "sonnet" }))).toBe(400);
    const many = Array.from({ length: 50 }, (_, i) => `    o/r${i}: {coder: sonnet}\n`).join("");
    expect(status(() => apply(`roles:\n  repositories:\n${many}`, { coder: "sonnet" }, facts(), "o/extra"))).toBe(400);
  });
});

describe("rolesView", () => {
  it("has no warning with nothing set: the coder follows the flow and Codex reviews", () => {
    const v = rolesView(cfg(), facts());
    expect(v.foundry).toEqual({ coder: null, reviewer: null });
    expect(v.effective).toEqual({ coder: null, reviewer: null });
    expect(v.defaults.coder.label).toBe("Default: the flow's own model");
    expect(v.defaults.reviewer.label).toBe("Default: Codex");
    expect(v.warning).toBeUndefined();
  });

  it("does not claim an agent for the default coder from default_model", () => {
    expect(rolesView(cfg("default_model: codex\n"), facts()).warning).toBeUndefined();
  });

  it("warns when both roles are the same agent", () => {
    expect(rolesView(cfg("roles: {coder: sonnet, reviewer: opus}\n"), facts()).warning).toBe(sameAgentWarning("claude"));
    expect(rolesView(cfg("roles: {coder: codex}\n"), facts()).warning).toBe("Coder and reviewer are both Codex: the review is less independent.");
  });

  it("lists a value set by hand and marks it", () => {
    const v = rolesView(cfg("roles: {coder: 'codex:gpt-5'}\n"), facts());
    expect(v.choices.find((c) => c.spec === "codex:gpt-5")?.label).toContain("(set by hand)");
  });

  it("lets a repository's own value win", () => {
    const v = rolesView(cfg("roles:\n  reviewer: opus\n  repositories:\n    acme/app: {reviewer: codex}\n"), facts(), "acme/app");
    expect(v.effective.reviewer).toBe("codex");
    expect(v.own).toEqual({ coder: null, reviewer: "codex" });
    expect(v.foundry.reviewer).toBe("opus");
    expect(v.defaults.reviewer.label).toBe("Foundry setting: Claude Opus");
  });

  it("gives a note and no own choice for a repository that is not on GitHub", () => {
    expect(rolesView(cfg(), facts(), null)).toMatchObject({ repository: null, note: LOCAL_ONLY });
  });

  it("offers up to 10 models of a reachable local provider, and none of one that is down", () => {
    const c = cfg("providers:\n  ollama: {kind: ollama}\n");
    const models = Array.from({ length: 12 }, (_, i) => `m${i}`);
    const up = roleChoices(c, facts({ providers: [{ name: "ollama", ok: true, detail: "", models, agents: ["claude", "codex"] }] }));
    expect(up.filter((x) => x.spec.startsWith("ollama:"))).toHaveLength(10);
    expect(up.some((x) => x.spec === "codex:ollama:m0")).toBe(true);
    const down = roleChoices(c, facts({ providers: [{ name: "ollama", ok: false, detail: "x", models, agents: ["claude"] }] }));
    expect(down.some((x) => x.spec.startsWith("ollama:"))).toBe(false);
  });
});
