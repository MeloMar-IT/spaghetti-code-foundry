import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { checkFlow } from "../src/flow/check.js";
import { FlowParseError, parseFlow } from "../src/flow/load.js";

const sh = (id: string, extra = "", run = "x") => `  - {id: ${id}, type: shell, run: ${JSON.stringify(run)}${extra ? `, ${extra}` : ""}}`;
const check = (steps: string[], head = "") => checkFlow(parseFlow(`name: t\n${head}steps:\n${steps.join("\n")}\n`));
const messages = (steps: string[], head = "") => check(steps, head).map((w) => w.message);

describe("checkFlow: reachability", () => {
  it("leaves a target that does not exist to the loader", () => {
    expect(() => check([sh("a", "on_success: nope")])).toThrow(FlowParseError);
    expect(() => check([sh("a", "on_success: nope")])).toThrow(/unknown step "nope"/);
  });

  it("warns about a step nothing reaches", () => {
    expect(check([sh("a", "on_success: end"), sh("b")])).toEqual([{ path: ["steps", 1], message: expect.stringContaining('nothing reaches step "b"') }]);
  });

  it("warns about a loop with no limit even when nothing reaches it", () => {
    const found = check([sh("start", "on_success: end"), sh("a", "on_success: b"), sh("b", "on_success: a")]);
    expect(found.map((w) => w.path)).toEqual([["steps", 1], ["steps", 1], ["steps", 2]]);
    expect(found.map((w) => w.message).filter((m) => m.includes("can loop"))).toEqual([expect.stringMatching(/steps "a", "b" can loop/)]);
  });

  it("follows what a resume target jumps to", () => {
    const steps = [sh("a", "on_failure: stop, resume_from: fix"), sh("fix", "jump_only: true, on_success: more"), sh("more", "jump_only: true, on_success: end")];
    expect(check(steps)).toEqual([]);
  });

  it("has no start when every step is jump_only", () => {
    const found = check([sh("a", "jump_only: true, on_success: b, max_visits: 2"), sh("b", "jump_only: true, on_success: a, max_visits: 2")]);
    expect(found.map((w) => w.path)).toEqual([["steps", 0], ["steps", 1]]);
  });

  it("warns once about a jump_only step nothing points at, also when it points at itself", () => {
    for (const extra of ["jump_only: true", "jump_only: true, on_failure: b, max_visits: 2"]) {
      expect(check([sh("a"), sh("b", extra)])).toEqual([{ path: ["steps", 1, "jump_only"], message: expect.stringContaining('step "b" is jump_only') }]);
    }
  });

  it("accepts a jump_only step named by a route, resume_from or parallel", () => {
    expect(check([sh("a", "routes: [{if: x, goto: b}]"), sh("b", "jump_only: true")])).toEqual([]);
    expect(check([sh("a", "resume_from: b"), sh("b", "jump_only: true")])).toEqual([]);
    expect(check([sh("a", "jump_only: true"), sh("b", "jump_only: true"), "  - {id: p, type: parallel, steps: [a, b]}"])).toEqual([]);
  });

  it("accepts a jump_only step that only on_no_result of an agent step points at", () => {
    const agent = '  - {id: a, type: claude, prompt: x, on_no_result: b}';
    expect(check([agent, sh("b", "jump_only: true")])).toEqual([]);
  });

  const handover = (implement: string) => [implement, '  - {id: force_split, type: claude, jump_only: true, prompt: "{{steps.implement.too_big}}"}'];

  it("knows the engine's own jump from implement to force_split", () => {
    expect(check(handover(sh("implement")))).toEqual([]);
  });

  it("adds that jump only when the engine can take it", () => {
    for (const implement of [sh("implement", "on_failure: fail"), "  - {id: implement, type: approval, message: ok}"]) {
      expect(messages(handover(implement))).toEqual([expect.stringContaining('step "force_split" is jump_only')]);
    }
  });
});

describe("checkFlow: loops", () => {
  const loop = (extra = "") => [sh("a", "on_failure: b"), sh("b", `jump_only: true, on_success: a${extra}`)];

  it("warns about a loop with no limit", () => {
    expect(check(loop())).toEqual([{ path: ["steps", 0], message: expect.stringContaining('steps "a", "b" can loop with no max_visits') }]);
  });

  it("accepts a limit on a step or in the defaults", () => {
    expect(check(loop(", max_visits: 3"))).toEqual([]);
    expect(check(loop(), "defaults: {max_visits: 3}\n")).toEqual([]);
  });

  it("warns about a step that jumps to itself", () => {
    expect(messages([sh("a", "on_failure: a")])).toEqual([expect.stringContaining('step "a" can jump back to itself')]);
  });

  it("warns only about the loop that has no limit", () => {
    // a <-> b passes the limited b; a <-> c has no limit
    const steps = [sh("a", "routes: [{if: x, goto: b}, {if: y, goto: c}], on_success: end"), sh("b", "jump_only: true, on_success: a, max_visits: 2"), sh("c", "jump_only: true, on_success: a")];
    expect(messages(steps)).toEqual([expect.stringContaining('steps "a", "c" can loop')]);
  });

  it("names the steps of tangled loops without claiming an order", () => {
    const steps = [sh("a", "routes: [{if: x, goto: b}, {if: y, goto: c}], on_success: end"), sh("b", "jump_only: true, on_success: a"), sh("c", "jump_only: true, on_success: a")];
    expect(messages(steps)).toEqual([expect.stringContaining('steps "a", "b", "c" can loop')]);
  });

  it("ignores a resume as a loop", () => {
    expect(check([sh("a", "on_failure: b"), sh("b", "jump_only: true, on_success: stop, resume_from: a")])).toEqual([]);
  });

  it("ignores the jumps of a step that only runs inside parallel", () => {
    const par = (extra = "") => [sh("c", "jump_only: true, on_success: c"), sh("d", "jump_only: true"), `  - {id: p, type: parallel, steps: [c, d]${extra}}`];
    expect(check(par())).toEqual([]);
    expect(messages(par(", on_failure: c"))).toEqual([expect.stringContaining('step "c" can jump back to itself')]);
  });
});

describe("checkFlow: variables", () => {
  it("warns about each undeclared variable once per field", () => {
    const found = check([
      sh("a", "", "echo {{vars.foo}} {{vars.foo}}"),
      sh("b", "", 'echo "$FACTORY_VAR_BAR" "$FACTORY_VAR_BAR"'),
      '  - {id: c, type: claude, prompt: "read ${SCF_VAR_BAZ}"}',
    ]);
    expect(found.map((w) => [w.path, w.message.split(" in step")[0]])).toEqual([
      [["steps", 0, "run"], "{{vars.foo}}"],
      [["steps", 1, "run"], "$FACTORY_VAR_BAR"],
      [["steps", 2, "prompt"], "$SCF_VAR_BAZ"],
    ]);
  });

  it("accepts declared variables and those the run sets", () => {
    expect(check([sh("a", "", 'echo {{vars.github_repo}} "$FACTORY_VAR_ISSUE" "${FACTORY_VAR_MY_VAR}" {{vars.my-var}}')], "vars: {my-var: x}\n")).toEqual([]);
  });
});

describe("built-in flows", () => {
  it("have no warnings", () => {
    const dir = resolve("flows");
    const found = readdirSync(dir)
      .filter((f) => f.endsWith(".yaml"))
      .flatMap((f) => checkFlow(parseFlow(readFileSync(join(dir, f), "utf8"), f)).map((w) => `${f}: ${w.message}`));
    expect(found).toEqual([]);
  });
});
