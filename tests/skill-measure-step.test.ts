import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { skillMeasureSignIn, type SkillMeasureDeps } from "../src/engine/skill-measure-step.js";
import { loadFlow } from "../src/flow/load.js";
import type { Flow } from "../src/flow/schema.js";

// Which step of which flow gets the AI sign-in (#2137). Pure: the flow check and the token are injected.
const config = ConfigSchema.parse({ protected_branches: [] });
const flow = { name: "skill-write" } as Flow;
const TOKEN = "placeholder-token-value";
const deps: SkillMeasureDeps = { isShipped: () => true, addToken: (env) => void (env.CLAUDE_CODE_OAUTH_TOKEN = TOKEN) };
const run = (id: string, o: { depth?: number; flow?: Flow; contained?: boolean; owner?: string; type?: "shell" | "claude"; deps?: SkillMeasureDeps } = {}) =>
  skillMeasureSignIn({ id, type: o.type ?? "shell" }, o.depth ?? 0, o.flow ?? flow, { owner: o.owner }, config, o.contained ?? false, () => {}, o.deps ?? deps);

describe("the AI sign-in of the skill measurement", () => {
  it.each(["screen", "measure"])("gives %s the stored token and masks it", (id) => {
    expect(run(id)).toEqual({ env: { CLAUDE_CODE_OAUTH_TOKEN: TOKEN }, secrets: [TOKEN] });
  });

  it("gives nothing to any other step, flow or place", () => {
    for (const id of ["check", "publish", "write", "pick"]) expect(run(id)).toBeUndefined();
    expect(run("screen", { type: "claude" })).toBeUndefined();
    expect(run("screen", { depth: 1 })).toBeUndefined();
    expect(run("screen", { flow: { name: "issue-gitflow" } as Flow })).toBeUndefined();
    expect(run("screen", { contained: true })).toBeUndefined();
    // an account that is not a known admin is treated as a user
    expect(run("screen", { owner: "11111111-1111-4111-8111-111111111111" })).toBeUndefined();
  });

  it("gives nothing when the flow is not the shipped one", () => {
    expect(run("screen", { deps: { addToken: deps.addToken! } })).toBeUndefined();
  });

  it("knows the shipped flow and its two steps", () => {
    const shipped = loadFlow("skill-write", process.cwd()).flow;
    for (const id of ["screen", "measure"]) expect(run(id, { flow: shipped, deps: { addToken: deps.addToken! } })).toBeDefined();
  });
});
