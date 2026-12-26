import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { checkOutputLimit, OutputLimitSchema } from "../src/eval-output-limit.js";
import { runEval } from "../src/evals.js";
import { claudeBin } from "./helpers/fake-github.js";

const visit = (id: string, n: number, output?: number, extra: { outputMissing?: true } = {}) => ({
  id,
  visit: n,
  ...(output === undefined ? {} : { tokens: { input: 10, output, ...extra } }),
});
const MONITOR = ConfigSchema.parse({}).monitor.abnormal_output.min_tokens;

describe("checkOutputLimit", () => {
  it("passes at the limit and fails one token over it", () => {
    const at = checkOutputLimit([visit("s", 1, 100)], { step: "s", max_tokens: 100 }, MONITOR);
    expect(at).toMatchObject({ ok: true, largestTokens: 100, maxTokens: 100, visits: 1 });
    const over = checkOutputLimit([visit("s", 1, 101)], { step: "s", max_tokens: 100 }, MONITOR);
    expect(over.ok).toBe(false);
    expect(over.message).toBe("step s wrote 101 output tokens in visit 1, over the limit of 100");
  });

  it("uses the monitor default without max_tokens", () => {
    expect(MONITOR).toBe(20000);
    expect(checkOutputLimit([visit("s", 1, 20000)], { step: "s" }, MONITOR)).toMatchObject({ ok: true, maxTokens: 20000 });
    expect(checkOutputLimit([visit("s", 1, 20001)], { step: "s" }, MONITOR).ok).toBe(false);
    expect(checkOutputLimit([visit("s", 1, 50)], { step: "s", max_tokens: 10 }, MONITOR).maxTokens).toBe(10);
  });

  it("judges the largest of several visits and ignores other steps", () => {
    const history = [visit("s", 1, 5), visit("other", 1, 99999), visit("s", 2, 80), visit("s", 3, 7)];
    const r = checkOutputLimit(history, { step: "s", max_tokens: 50 }, MONITOR);
    expect(r).toMatchObject({ ok: false, visits: 3, largestTokens: 80 });
    expect(r.message).toContain("visit 2");
  });

  it("fails closed: no visit, no tokens, a bad count, or an output that was not reported", () => {
    expect(checkOutputLimit([visit("other", 1, 1)], { step: "s" }, MONITOR)).toMatchObject({ ok: false, message: "step s did not run", visits: 0 });
    const none = checkOutputLimit([visit("s", 1)], { step: "s" }, MONITOR);
    expect(none).toMatchObject({ ok: false, message: "step s visit 1 has no output tokens recorded" });
    expect(checkOutputLimit([visit("s", 1, Number.NaN)], { step: "s" }, MONITOR).ok).toBe(false);
    expect(checkOutputLimit([visit("s", 1, -1)], { step: "s" }, MONITOR).ok).toBe(false);
    expect(checkOutputLimit([visit("s", 1, 0, { outputMissing: true })], { step: "s" }, MONITOR).ok).toBe(false);
    expect(checkOutputLimit([visit("s", 1, 3), visit("s", 2)], { step: "s" }, MONITOR).message).toContain("visit 2");
  });

  it("schema refuses unknown keys, max_tokens 0 and a step id with spaces", () => {
    expect(OutputLimitSchema.safeParse({ step: "s" }).success).toBe(true);
    expect(OutputLimitSchema.safeParse({ step: "s", extra: 1 }).success).toBe(false);
    expect(OutputLimitSchema.safeParse({ step: "s", max_tokens: 0 }).success).toBe(false);
    expect(OutputLimitSchema.safeParse({ step: "a b" }).success).toBe(false);
  });
});

describe("output_limit in runEval", () => {
  let tmp: string;
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "factory-eval-limit-"));
    mkdirSync(join(tmp, "fixture"));
    writeFileSync(join(tmp, "fixture", "README.md"), "fixture\n");
    mkdirSync(join(tmp, ".claude-factory", "flows"), { recursive: true });
    writeFileSync(join(tmp, ".claude-factory", "flows", "one.yaml"), "name: one\nworkspace: worktree\nsteps:\n  - {id: do, type: claude, prompt: \"{{task}}\"}\n");
    const limit = "output_limit: {step: do, max_tokens: 100}";
    writeFileSync(join(tmp, "suite.yaml"), `
name: limit
flows: [one]
cases:
  - {name: under, repo: fixture, task: "OUT_TOKENS 50", ${limit}}
  - {name: over, repo: fixture, task: "OUT_TOKENS 500", ${limit}}
  - {name: input-only, repo: fixture, task: "IN_TOKENS_ONLY", ${limit}}
  - {name: no-usage, repo: fixture, task: "SAY hi", ${limit}}
  - {name: no-limit, repo: fixture, task: "OUT_TOKENS 500"}
`);
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it("fails a case over its limit, or without a count, and leaves other cases alone", { timeout: 120_000 }, async () => {
    const lines: string[] = [];
    const { report } = await runEval({
      suitePath: join(tmp, "suite.yaml"),
      runsDir: join(tmp, "runs"),
      config: ConfigSchema.parse({ protected_branches: [], concurrency: 5 }),
      claudeBin,
      log: (l) => lines.push(l),
    });
    const by = (name: string) => report.results.find((r) => r.case === name)!;
    expect(by("under")).toMatchObject({ passed: true, quality: true, outputLimit: { ok: true, largestTokens: 50 } });
    expect(by("over")).toMatchObject({ passed: false, quality: true, outputLimit: { ok: false, maxTokens: 100, largestTokens: 500 } });
    expect(lines.some((l) => l.includes("output ✘") && l.includes("over the limit of 100"))).toBe(true);
    expect(by("input-only")).toMatchObject({ passed: false, outputLimit: { ok: false } });
    expect(by("input-only").outputLimit!.message).toContain("no output tokens recorded");
    expect(by("no-usage")).toMatchObject({ passed: false, outputLimit: { ok: false } });
    expect(by("no-limit").passed).toBe(true);
    expect(by("no-limit")).not.toHaveProperty("outputLimit");
  });
});
