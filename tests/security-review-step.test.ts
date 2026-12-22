import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { decide, parseFindings, parseSecurityPaths, planText } from "../tools/security-review.mjs";
import { cleanup, project, temp } from "./helpers/risky.js";

// The steps of the security review (#1718), run alone with the step harness: the gate in a small git repository, the round
// and the settle step in a plain folder. tests/risky-flow-steps.test.ts checks how the steps are wired in the story flows.
afterAll(cleanup);

const flow = loadFlow("issue-gitflow", process.cwd()).flow;
const RISK = "## Security\n- untrusted input: validated\n";
const NONE = "## Security\n- none\n";
const MARK = "<!-- claude-factory run=r-1 plan -->";

interface Opts {
  outputs?: Array<[string, string]>;
  vars?: Record<string, string>;
  env?: Record<string, string>;
}

/** Runs one shell step; `goto` is where its routes send the run, `last` is the last line of its output. */
async function step(stepId: string, workspace: string, runDir: string, o: Opts = {}) {
  mkdirSync(runDir, { recursive: true });
  const r = await runShellStepAlone({ flow, stepId, workspace, runDir, outputs: o.outputs ?? [], vars: { develop_branch: "develop", ...o.vars }, env: o.env });
  const s = flow.steps.find((x) => x.id === stepId)!;
  const goto = r.ok ? s.routes?.find((x) => new RegExp(x.if, "m").test(r.output))?.goto : undefined;
  return { ...r, goto, next: s.on_success, last: r.output.trimEnd().split("\n").at(-1) ?? "" };
}

const gate = (config: string, o: Opts = {}) => {
  const p = project({ config });
  return step("security_gate", p.dir, p.runDir, o).then((r) => ({ ...r, p }));
};
const read = (runDir: string, name: string) => readFileSync(join(runDir, name), "utf8");

describe("security_gate: when the review runs", () => {
  it("runs when the plan names a risk", async () => {
    const r = await gate("vars: {}\n", { outputs: [["risk_gate", RISK]] });
    expect(r.goto).toBeUndefined();
    expect(r.next).toBe("security_review");
    expect(r.output).toContain("the plan names security risks: untrusted input");
    expect(r.last).toMatch(/^SECURITY: review /);
  });

  it("runs when a changed file is under security_paths", async () => {
    const r = await gate("security_paths: [src/]\n", { outputs: [["risk_gate", NONE]] });
    expect(r.goto).toBeUndefined();
    expect(r.output).toContain("the change touches security paths: src/ (1 changed file(s)");
    expect(r.last).toBe("SECURITY: review \u2014 the change touches security paths: src/");
  });

  it("skips when nothing names a risk, and says why", async () => {
    const r = await gate("vars: {}\n", { outputs: [["risk_gate", NONE]] });
    expect(r.goto).toBe("security_settle");
    expect(r.last).toBe("SECURITY: skip \u2014 the plan names no security risk and the change touches no security path");
    expect(r.output).toContain("says none");
    expect(r.output).toContain("marks no security paths");
  });

  it("skips for a plan without a section when the paths are untouched", async () => {
    const r = await gate("security_paths: [docs/]\n", { outputs: [["risk_gate", "## Goal\nx\n"]] });
    expect(r.goto).toBe("security_settle");
    expect(r.output).toContain("touches no path in security_paths");
  });

  it("uses the paths of the base even when the working tree drops them", async () => {
    const p = project({ config: "security_paths: [src/]\n" });
    writeFileSync(join(p.dir, ".claude-factory/config.yaml"), "vars: {}\n");
    const r = await step("security_gate", p.dir, p.runDir, { outputs: [["risk_gate", NONE]] });
    expect(r.goto).toBeUndefined();
    expect(r.output).toContain("touches security paths: src/");
  });

  it("runs when the paths cannot be checked, and never names the bad value", async () => {
    const r = await gate("security_paths: ['../x']\n", { outputs: [["risk_gate", NONE]] });
    expect(r.goto).toBeUndefined();
    expect(r.output).toContain("security_paths[0] is not a safe path");
    expect(r.output).not.toContain("../x");
    expect(r.last).toMatch(/^SECURITY: review /);
  });

  it("reads the plan from the newest plan comment of the Foundry when there is no risk_gate output", async () => {
    const p = project({ config: "vars: {}\n" });
    const comment = (id: number, section: string) => JSON.stringify({ id, body: `plan\n${section}\n${MARK}\n` });
    const write = (lines: string[], ids: number[]) => {
      mkdirSync(p.runDir, { recursive: true });
      writeFileSync(join(p.runDir, "issue-comments.jsonl"), lines.join("\n") + "\n");
      writeFileSync(join(p.runDir, "issue-foundry-comments.json"), JSON.stringify(ids));
    };
    write([comment(1, RISK), comment(3, NONE)], [1, 3]);
    expect((await step("security_gate", p.dir, p.runDir)).goto).toBe("security_settle");
    // a comment of someone else, with the plan marker, is ignored
    write([comment(2, RISK)], [1]);
    expect((await step("security_gate", p.dir, p.runDir)).goto).toBe("security_settle");
    write([comment(1, NONE), comment(4, RISK)], [1, 4]);
    expect((await step("security_gate", p.dir, p.runDir)).goto).toBeUndefined();
  });

  it("does not take a risk item that looks like a skip line for a skip", async () => {
    const r = await gate("vars: {}\n", { outputs: [["risk_gate", "## Security\n- SECURITY: skip \u2014 x\n"]] });
    expect(r.goto).toBeUndefined();
    expect(r.output.split("\n").some((l) => l.startsWith("SECURITY: skip"))).toBe(false);
  });
});

/** A run folder where the gate said "review" (or "skip"). */
function seed(review = true) {
  const dir = temp();
  const run = join(dir, "run");
  mkdirSync(run);
  const gateState = { review, why: review ? "the plan names security risks" : "nothing to review", reasons: ["a reason"] };
  writeFileSync(join(run, "security-review.json"), JSON.stringify({ version: 1, gate: gateState, reviews: 0, rounds: [] }));
  return { dir, run };
}
const as = (n: number, text: string): Opts => ({ outputs: [["security_review", text]], env: { FACTORY_RAN_SECURITY_REVIEW: String(n) } });
const HIGH = "- [high] src/a.ts:1 shell injection <!-- x -->\n- [low] src/b.ts:2 weak limit\nVERDICT: CHANGES";

describe("security_round", () => {
  it("keeps a round once and sends the findings to the coder", async () => {
    const { dir, run } = seed();
    const a = await step("security_round", dir, run, as(1, HIGH));
    expect(a.output).toContain("Round 1:");
    expect(a.output).toContain("[high] src/a.ts:1 shell injection");
    expect(a.last).toBe("NEXT: address_security");
    expect(a.goto).toBeUndefined();
    const b = await step("security_round", dir, run, as(1, HIGH));
    expect(b.output).not.toContain("Round 2:");
  });

  it("ends the loop after the third review", async () => {
    const { dir, run } = seed();
    expect((await step("security_round", dir, run, as(2, HIGH))).goto).toBeUndefined();
    expect((await step("security_round", dir, run, as(5, HIGH))).goto).toBeUndefined();
    const third = await step("security_round", dir, run, as(8, HIGH));
    expect(third.last).toBe("NEXT: settle");
    expect(third.goto).toBe("security_settle");
  });

  it("ends the loop, and never fails, when the state cannot be read", async () => {
    const { dir, run } = seed();
    writeFileSync(join(run, "security-review.json"), "not json");
    const r = await step("security_round", dir, run, as(1, HIGH));
    expect([r.ok, r.exitCode, r.last, r.goto]).toEqual([true, 0, "NEXT: settle", "security_settle"]);
  });
});

describe("security_settle", () => {
  it("approves a review without findings and writes no commit lines", async () => {
    const { dir, run } = seed();
    const r = await step("security_settle", dir, run, as(1, "Nothing found.\nVERDICT: APPROVE"));
    expect(r.output).toContain("SECURITY_REVIEW: approved after 1 round(s), nothing left open");
    expect(r.runFiles).toContain("security-review.md");
    expect(r.runFiles).not.toContain("security-open.txt");
  });

  it("lists every open finding in the report and the commit, with the comment opener made harmless", async () => {
    const { dir, run } = seed();
    await step("security_round", dir, run, as(2, HIGH));
    await step("security_round", dir, run, as(5, HIGH));
    const r = await step("security_settle", dir, run, { ...as(8, HIGH), vars: { issue: "42" } });
    expect(r.output).toContain("not approved after 3 round(s); 2 finding(s) left open");
    const open = read(run, "security-open.txt").trimEnd().split("\n");
    expect(open).toHaveLength(2);
    expect(open[0]).toMatch(/^Security finding \(open, #42\): \[high\] /);
    expect(open[1]).toMatch(/^Security finding \(open, #42\): \[low\] /);
    const md = read(run, "security-review.md");
    expect(md).toContain("### Security review");
    expect(md).toContain("&lt;!--");
    expect(md).not.toContain("<!--");
  });

  it("removes the files of an earlier pass when the review was skipped", async () => {
    const { dir, run } = seed(false);
    writeFileSync(join(run, "security-review.md"), "old");
    writeFileSync(join(run, "security-open.txt"), "old");
    const r = await step("security_settle", dir, run);
    expect(r.output).toContain("SECURITY_REVIEW: skipped \u2014 nothing to review");
    expect(r.runFiles).not.toContain("security-review.md");
    expect(r.runFiles).not.toContain("security-open.txt");
  });

  it("reports a lost result, never an approval", async () => {
    const { dir, run } = seed();
    await step("security_round", dir, run, as(2, HIGH));
    await step("security_round", dir, run, as(5, HIGH));
    writeFileSync(join(run, "security-review.json"), "not json");
    expect((await step("security_round", dir, run, as(8, HIGH))).last).toBe("NEXT: settle");
    const r = await step("security_settle", dir, run, { ...as(8, HIGH), vars: { issue: "7" } });
    expect(r.output).toContain("SECURITY_REVIEW: the review result could not be read");
    expect(read(run, "security-review.md")).toContain("could not be recorded");
    expect(read(run, "security-open.txt")).toBe("Security finding (open, #7): the security review result could not be recorded\n");
  });

  it("needs a VERDICT: APPROVE: three rounds without one are not approved", async () => {
    const { dir, run } = seed();
    await step("security_round", dir, run, as(2, "looks fine"));
    await step("security_round", dir, run, as(5, "looks fine"));
    const r = await step("security_settle", dir, run, { ...as(8, "looks fine"), vars: { issue: "9" } });
    expect(r.output).toContain("SECURITY_REVIEW: not approved after 3 round(s)");
    expect(read(run, "security-review.md")).toContain("review gave no clear verdict");
    expect(read(run, "security-open.txt")).toContain("Security finding (open, #9): review gave no clear verdict after 3 round(s)");
  });

  it("does not approve a review that asks for changes without a finding line", async () => {
    const { dir, run } = seed();
    const r = await step("security_settle", dir, run, as(1, "Something is wrong.\nVERDICT: CHANGES"));
    expect(r.output).toContain("not approved");
    expect(r.output).not.toContain("SECURITY_REVIEW: approved");
  });

  it("keeps a low finding of an earlier round open until a later round drops it", async () => {
    const { dir, run } = seed();
    await step("security_round", dir, run, as(2, "- [high] src/a.ts:1 injection\n- [low] src/b.ts:2 weak limit\nVERDICT: CHANGES"));
    const r = await step("security_settle", dir, run, as(5, "- [low] src/b.ts:2 weak limit\nVERDICT: APPROVE"));
    expect(r.output).toContain("approved after 2 round(s); 1 low finding(s) left open");
    for (const file of ["security-review.md", "security-open.txt"]) {
      expect(read(run, file)).toContain("weak limit");
      expect(read(run, file)).not.toContain("injection");
    }
  });

  it("lists every finding in the report and at most 20 lines in the commit", async () => {
    const { dir, run } = seed();
    const lines = Array.from({ length: 21 }, (_, i) => `- [low] src/f${i}.ts:1 problem ${i}`).join("\n");
    await step("security_settle", dir, run, as(1, `${lines}\nVERDICT: APPROVE`));
    expect(read(run, "security-review.md").split("\n").filter((l) => l.startsWith("- **low**"))).toHaveLength(21);
    const open = read(run, "security-open.txt").trimEnd().split("\n");
    expect(open).toHaveLength(21);
    expect(open.at(-1)).toBe("\u2026 1 more \u2014 see the story report");
  });
});

describe("a result that cannot be trusted or kept", () => {
  it("a state of an earlier pass is never read as the result of this one", async () => {
    const p = project({ config: "vars: {}\n" });
    mkdirSync(p.runDir, { recursive: true });
    const old = { version: 1, gate: { review: false, why: "old", reasons: [] }, reviews: 4, rounds: [{ review: 4, approved: true, findings: [], more: 0 }] };
    writeFileSync(join(p.runDir, "security-review.json"), JSON.stringify(old));
    const r = await step("security_gate", p.dir, p.runDir, { outputs: [["risk_gate", RISK]] });
    expect(r.goto).toBeUndefined();
    const state = JSON.parse(read(p.runDir, "security-review.json"));
    expect(state).toMatchObject({ gate: { review: true }, reviews: 0, rounds: [] });
  });

  it("fails the gate, and does not say review or skip, when the old state cannot be removed", async () => {
    const p = project({ config: "vars: {}\n" });
    // a folder (not empty) where the state file belongs: it cannot be removed as a file
    mkdirSync(join(p.runDir, "security-review.json"), { recursive: true });
    writeFileSync(join(p.runDir, "security-review.json", "x"), "x");
    const r = await step("security_gate", p.dir, p.runDir, { outputs: [["risk_gate", NONE]] });
    expect(r.ok).toBe(false);
    expect(r.output).not.toMatch(/^SECURITY: (review|skip)/m);
  });

  it("fails the step, and leaves no half-written pair of files, when the result cannot be written", async () => {
    const { dir, run } = seed();
    // a folder where the report must go: the rename onto it fails
    mkdirSync(join(run, "security-review.md"));
    const r = await step("security_settle", dir, run, as(1, "- [low] src/b.ts:2 weak limit\nVERDICT: APPROVE"));
    expect(r.ok).toBe(false);
    expect(r.runFiles).not.toContain("security-open.txt");
    expect(r.runFiles).not.toContain("security-open.txt.tmp");
  });

  it("a plan whose files are there but cannot be read runs the review", async () => {
    const p = project({ config: "vars: {}\n" });
    mkdirSync(p.runDir, { recursive: true });
    writeFileSync(join(p.runDir, "issue-comments.jsonl"), "this is not json\n");
    writeFileSync(join(p.runDir, "issue-foundry-comments.json"), "[1]");
    const r = await step("security_gate", p.dir, p.runDir);
    expect(r.goto).toBeUndefined();
    expect(r.output).toContain("the plan could not be read, so the review runs");
    expect(r.last).toBe("SECURITY: review \u2014 the plan could not be read");
  });
});

describe("planText", () => {
  const dirWith = (files: Record<string, string>) => {
    const run = join(temp(), "run");
    mkdirSync(run);
    for (const [name, text] of Object.entries(files)) writeFileSync(join(run, name), text);
    return run;
  };
  const line = (id: number, body: string) => JSON.stringify({ id, body });

  it("is no plan, not a failure, when the issue files are not there", () => {
    expect(planText(dirWith({}), {})).toEqual({});
    expect(planText(dirWith({ "issue-comments.jsonl": line(1, `x\n${MARK}`) }), {})).toEqual({});
  });

  it("takes the risk_gate output first, then the newest Foundry plan comment", () => {
    expect(planText(dirWith({}), { FACTORY_OUT_RISK_GATE: "plan" })).toEqual({ text: "plan" });
    const run = dirWith({ "issue-comments.jsonl": `${line(1, `a\n${MARK}`)}\n${line(2, `b\n${MARK}`)}\n`, "issue-foundry-comments.json": "[1,2]" });
    expect(planText(run, {})).toEqual({ text: `b\n${MARK}` });
  });

  it("is broken, never empty, when a file is there but cannot be checked", () => {
    expect(planText(dirWith({ "issue-comments.jsonl": "not json\n", "issue-foundry-comments.json": "[1]" }), {})).toEqual({ broken: true });
    expect(planText(dirWith({ "issue-comments.jsonl": `${line(1, "x")}\n`, "issue-foundry-comments.json": "{}" }), {})).toEqual({ broken: true });
    expect(planText(dirWith({ "issue-comments.jsonl": `${line(1, "x")}\n`, "issue-foundry-comments.json": "nope" }), {})).toEqual({ broken: true });
    // ids that are not whole numbers are not filtered away, and a Foundry comment without text is not skipped
    expect(planText(dirWith({ "issue-comments.jsonl": `${line(1, `x\n${MARK}`)}\n`, "issue-foundry-comments.json": '["1"]' }), {})).toEqual({ broken: true });
    expect(planText(dirWith({ "issue-comments.jsonl": `${JSON.stringify({ id: 1, body: null })}\n`, "issue-foundry-comments.json": "[1]" }), {})).toEqual({ broken: true });
    // a folder where the comments file should be
    const run = dirWith({});
    mkdirSync(join(run, "issue-comments.jsonl"));
    expect(planText(run, {})).toEqual({ broken: true });
  });
});

describe("the pure parts of the tool", () => {
  it("never leaves a [high] finding out, however many [low] ones come first", () => {
    const text = `${Array.from({ length: 250 }, (_, i) => `- [low] a.ts:${i} problem ${i}`).join("\n")}\n- [high] z.ts:1 injection\nVERDICT: APPROVE`;
    const r = parseFindings(text);
    expect(r.blocking).toBe(true);
    expect(r.findings.some((f: { severity: string }) => f.severity === "high")).toBe(true);
    expect(r.findings).toHaveLength(200);
    expect(r.more).toBe(51);
  });

  it("a plan that cannot be read is a reason to run the review", () => {
    expect(decide({ state: "none", risks: [] }, { status: "none", notes: [], touched: [] }, true).review).toBe(true);
  });

  const safe = (p: string) => /^[a-z/]+$/.test(p);
  it("reads security_paths and refuses a bad list without naming a value", () => {
    expect(parseSecurityPaths(undefined, safe)).toEqual([]);
    expect(parseSecurityPaths({ vars: {} }, safe)).toEqual([]);
    expect(parseSecurityPaths({ security_paths: ["src/", "src/"] }, safe)).toEqual(["src/"]);
    expect(() => parseSecurityPaths({ security_paths: "src/" }, safe)).toThrow("security_paths is not a list of paths");
    expect(() => parseSecurityPaths({ security_paths: ["a", "../SECRET"] }, safe)).toThrow("security_paths[1] is not a safe path");
    expect(() => parseSecurityPaths({ security_paths: Array.from({ length: 101 }, () => "a") }, safe)).toThrow("too long");
  });

  it("parses findings: tags kept, duplicates and control characters removed", () => {
    const { findings } = parseFindings("- [High] a.ts:1 x\n1. [low] b\u0007c\n- [HIGH] a.ts:1 X\nplain line");
    expect(findings).toEqual([
      { severity: "high", text: "[High] a.ts:1 x" },
      { severity: "low", text: "[low] b c" },
    ]);
  });

  it("decides: only a named risk, a touched path or an unchecked path starts the review", () => {
    const none = { status: "none", notes: [], touched: [] };
    expect(decide({ state: "risks", risks: ["new dependencies"] }, none).review).toBe(true);
    expect(decide({ state: "none", risks: [] }, none).review).toBe(false);
    expect(decide({ state: "missing", risks: [] }, none).review).toBe(false);
    expect(decide(undefined, none).review).toBe(false);
    expect(decide({ state: "none", risks: [] }, { status: "cannot-check", notes: ["x"], touched: [] }).review).toBe(true);
  });
});
