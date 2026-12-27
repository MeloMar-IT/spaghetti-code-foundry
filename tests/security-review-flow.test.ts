// The security review loop of issue-code-daily inside an engine run (#1782): the real security_gate, security_round,
// security_settle, commit and report steps with the real tools and the fake gh; the reviewer, the coder and the test runs are
// shell stubs that read their answers from a queue file. The decisions of each step are tested alone in
// security-review-step.test.ts; the wiring (prompts, routes) in risky-flow-steps.test.ts.
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runFlow } from "../src/engine/runner.js";
import { loadFlow } from "../src/flow/load.js";
import type { Flow, Step } from "../src/flow/schema.js";
import { cleanup, project } from "./helpers/risky.js";

const claudeBin = resolve("tests/fixtures/fake-claude.mjs");
let p: ReturnType<typeof project>;
beforeEach(() => {
  p = project({ config: "vars: {}\n" });
  copyFileSync(resolve("tests/fixtures/fake-gh.sh"), join(p.bin, "gh"));
  chmodSync(join(p.bin, "gh"), 0o755);
  writeFileSync(join(p.root, "gh.log"), "");
  vi.stubEnv("PATH", `${p.bin}${delimiter}${process.env.PATH ?? ""}`);
  vi.stubEnv("FAKE_GH_LOG", join(p.root, "gh.log"));
  vi.stubEnv("FAKE_GH_COMMENTS_FROM_LOG", "1");
});
afterEach(() => {
  vi.unstubAllEnvs();
});
afterAll(cleanup);

const CONTROL = ["routes", "on_success", "on_failure", "jump_only", "max_visits", "timeout_sec"] as const;
/** Each line is "<exit>|<output>"; with `capture` the stub first appends the named variable to a file. */
const queue = (name: string, lines: string[], capture?: [string, string]) => {
  const file = join(p.root, `q-${name}`);
  writeFileSync(file, lines.map((l) => `${l.replaceAll("\n", "\\n")}\n`).join(""));
  const cap = capture ? `printf '%s\\n--- end\\n' "$${capture[0]}" >> '${capture[1]}'; ` : "";
  return `${cap}l=$(head -n 1 '${file}'); tail -n +2 '${file}' > '${file}.n'; mv '${file}.n' '${file}'; printf '%b\\n' "\${l#*|}"; exit "\${l%%|*}"`;
};
const HIGH = "0|- [high] src/a.ts:1 shell injection\n- [low] src/b.ts:2 weak limit\nSEVERITY: high\nVERDICT: CHANGES";
const LOW_OK = "0|- [low] src/b.ts:2 weak limit\nSEVERITY: low\nVERDICT: APPROVE";

/** The security loop of issue-code-daily, then commit and report; only the agent and test steps are stubs. */
function segment(o: { review: string[]; tests?: string[] }): Flow {
  const flow = loadFlow("issue-code-daily", process.cwd()).flow;
  const real = (id: string): Step => {
    const s = flow.steps.find((x) => x.id === id);
    if (!s) throw new Error(`no step ${id}`);
    return s;
  };
  const stub = (id: string, run: string): Step => {
    const r = real(id) as unknown as Record<string, unknown>;
    const control = Object.fromEntries(CONTROL.filter((k) => r[k] !== undefined).map((k) => [k, r[k]]));
    return { id, type: "shell", run, ...control } as Step;
  };
  const reviewInput = join(p.root, "review-input");
  const fixInput = join(p.root, "fix-input");
  const steps: Step[] = [
    { id: "start", type: "shell", run: "mkdir -p src && echo feature > src/feature.txt", on_success: "risk_gate" } as Step,
    { id: "risk_gate", type: "shell", run: "printf '## Security\\n- untrusted input: the name reaches a shell\\n'", on_success: "security_gate" } as Step,
    real("security_gate"),
    stub("security_review", queue("review", o.review, ["FACTORY_OUT_SECURITY_ROUND", reviewInput])),
    real("security_round"),
    stub("address_security", `printf '%s\\n--- end\\n' "$FACTORY_OUT_SECURITY_REVIEW" >> '${fixInput}'; echo fixed > src/fixed.txt; echo fixed`),
    stub("run_tests_security", o.tests ? queue("tests", o.tests) : "echo tests pass"),
    stub("fix_tests_security", "echo fixed tests"),
    { ...real("security_settle"), on_success: "commit" } as Step,
    { id: "risky_check", type: "shell", jump_only: true, run: "echo 'unexpected risky recheck'; exit 1" } as Step,
    { ...real("commit"), on_success: "report" } as Step,
    real("report"),
  ];
  return { ...flow, steps, workspace: "inplace" } as Flow;
}
const exec = (o: Parameters<typeof segment>[0]) =>
  runFlow(segment(o), { task: "t", repo: p.dir, runsDir: join(p.root, "runs"), claudeBin, vars: { github_repo: "o/r", issue: "6", develop_branch: "develop" } });
type Run = Awaited<ReturnType<typeof exec>>;
const ids = (s: Run) => s.history.map((h) => h.id);
const outputOf = (s: Run, id: string) => s.history.filter((h) => h.id === id).at(-1)?.output ?? "";
const comments = () => [...readFileSync(join(p.root, "gh.log"), "utf8").matchAll(/^--- comment on #(\d+):\n([\s\S]*?)\n--- end comment$/gm)].map((m) => m[2] ?? "");
const commitBody = () => execFileSync("git", ["log", "-1", "--format=%B"], { cwd: p.dir, encoding: "utf8" });
const show = (path: string) => execFileSync("git", ["show", `HEAD:${path}`], { cwd: p.dir, encoding: "utf8" });
const captured = (name: string) => readFileSync(join(p.root, name), "utf8").split("--- end\n");

describe("the security review loop in a run", () => {
  it("a blocking finding is fixed, the second review approves; the low finding is in the commit and the report", async () => {
    const s = await exec({ review: [HIGH, LOW_OK] });
    expect(s.status).toBe("succeeded");
    expect(ids(s)).toEqual(["start", "risk_gate", "security_gate", "security_review", "security_round", "address_security", "run_tests_security", "security_review", "security_settle", "commit", "report"]);
    expect(outputOf(s, "security_gate")).toMatch(/^SECURITY: review /m);
    expect(outputOf(s, "security_round")).toContain("Round 1:");
    expect(outputOf(s, "security_round").trimEnd().endsWith("NEXT: address_security")).toBe(true);
    expect(outputOf(s, "security_settle")).toContain("SECURITY_REVIEW: approved after 2 round(s); 1 low finding(s) left open");
    const reviews = captured("review-input");
    expect(reviews[0]).not.toContain("[high]");
    expect(reviews[1]).toContain("[high] src/a.ts:1 shell injection");
    expect(captured("fix-input")[0]).toContain("shell injection");
    const body = commitBody();
    expect(body.startsWith("Resolve #6")).toBe(true);
    expect(body).toContain("Security finding (open, #6): [low] src/b.ts:2 weak limit");
    expect(body).not.toContain("shell injection");
    expect(show("src/fixed.txt")).toBe("fixed\n");
    expect(show("src/feature.txt")).toBe("feature\n");
    const posted = comments();
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain("### Security review");
    expect(posted[0]).toContain("weak limit");
    expect(posted[0]).not.toContain("shell injection");
  });

  it("three blocking reviews: the loop ends, the run goes on, the open high finding is in the commit and the report", async () => {
    const s = await exec({ review: [HIGH, HIGH, HIGH], tests: ["1|2 tests failed", "0|tests pass", "0|tests pass"] });
    expect(s.status).toBe("succeeded");
    expect(ids(s).filter((i) => i === "security_round")).toHaveLength(3);
    expect(ids(s).filter((i) => i === "address_security")).toHaveLength(2);
    expect(ids(s).filter((i) => i === "fix_tests_security")).toHaveLength(1);
    expect(ids(s).slice(-3)).toEqual(["security_settle", "commit", "report"]);
    expect(outputOf(s, "security_round").trimEnd().endsWith("NEXT: settle")).toBe(true);
    expect(outputOf(s, "security_settle")).toContain("not approved after 3 round(s)");
    expect(commitBody()).toContain("Security finding (open, #6): [high] src/a.ts:1 shell injection");
    const posted = comments();
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain("### Security review");
    expect(posted[0]).toContain("shell injection");
  });
});
