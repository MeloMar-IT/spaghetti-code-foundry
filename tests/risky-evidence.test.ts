import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { resumeRun, runFlow } from "../src/engine/runner.js";
import { parseEvidenceEventLine } from "../src/evidence/parse.js";
import { EVIDENCE_EVENT_VERSION } from "../src/evidence/version.js";
import { parseFlow } from "../src/flow/load.js";
import { cleanup, project } from "./helpers/risky.js";

let tmp: string;
let runsDir: string;
const children: ChildProcess[] = [];
const pids: string[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "risky-evidence-"));
  runsDir = join(tmp, "runs");
  writeFileSync(join(tmp, "report.json"), JSON.stringify(report("ok")));
  writeFileSync(join(tmp, "partial.json"), JSON.stringify(report("running")));
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const c of children.splice(0)) c.kill("SIGKILL");
  for (const file of pids.splice(0)) {
    try {
      process.kill(Number(readFileSync(file, "utf8")), "SIGKILL");
    } catch {
      // never started, or already gone
    }
  }
  rmSync(tmp, { recursive: true, force: true });
});
afterAll(cleanup);

const report = (status: string) => ({
  version: 1, status, notes: ["SECRET note"], blocked: false,
  areas: [{ name: "core", paths: ["src/"], changed: ["src/SECRET.ts"], more: 0 }],
  tests: [{ file: "a.test.js", areas: ["core"], result: "passed", detail: "SECRET output" }, { file: "b.test.js", areas: ["core"], result: "pending", detail: "" }],
});
const config = () => ConfigSchema.parse({ protected_branches: [] });
const flowText = (steps: [string, string][]) => `name: t\nworkspace: empty\nsteps:\n${steps.map(([id, run]) => `  - { id: ${id}, type: shell, run: ${JSON.stringify(run)} }\n`).join("")}`;
const run = (steps: [string, string][], o: { signal?: AbortSignal } = {}) => runFlow(parseFlow(flowText(steps)), { task: "t", repo: tmp, runsDir, config: config(), ...o });
const copy = (name = "report.json") => `cp '${join(tmp, name)}' '{{run.dir}}/risky-check.json'`;
const ends = (runDir: string) =>
  readFileSync(join(runDir, "evidence.jsonl"), "utf8").trim().split("\n").map(parseEvidenceEventLine).filter((e) => e.type === "step.completed" || e.type === "step.failed");
const until = async (ready: () => boolean) => {
  for (let i = 0; i < 400 && !ready(); i++) await new Promise((r) => setTimeout(r, 25));
  expect(ready()).toBe(true);
};
/** A step that leaves a partial report, says it is ready and then hangs. */
const hang = () => {
  const ready = join(tmp, "ready");
  pids.push(ready);
  return { ready, script: `${copy("partial.json")}; echo $$ > '${ready}.new'; mv '${ready}.new' '${ready}'; exec sleep 30` };
};

describe("risky check steps in a run", () => {
  it("records reliability without secrets and removes the report", async () => {
    const s = await run([["risky_check", `${copy()}; echo 'RISKY: ok'`], ["tests", copy()]]);
    expect(s.status).toBe("succeeded");
    expect(s.history[0]!.reliability).toMatchObject({ verdict: "ok", report: true, areas: [{ name: "core", paths: ["src/"] }] });
    expect(ends(s.runDir)[0]).toMatchObject({ type: "step.completed", version: EVIDENCE_EVENT_VERSION, reliability: s.history[0]!.reliability });
    for (const file of ["evidence.jsonl", "run.json"]) expect(readFileSync(join(s.runDir, file), "utf8")).not.toContain("SECRET");
    // another step id: no reliability, and its file is left alone
    expect(s.history[1]!.reliability).toBeUndefined();
    expect(readdirSync(s.runDir).filter((f) => f.startsWith("risky-check"))).toEqual(["risky-check.json"]);
  });

  it("does not take an old report, and fails ok or missing without one", async () => {
    const s = await run([["seed", copy()], ["risky_check_api", "echo 'RISKY: missing'"]]);
    expect(s.status).toBe("failed");
    expect(s.history[1]).toMatchObject({ ok: false, error: expect.stringMatching(/no readable report/), reliability: { report: false } });
    expect(ends(s.runDir)[1]).toMatchObject({ type: "step.failed", reliability: { verdict: "missing", report: false } });
  });

  it("does not read an old report for a check that policy refused", async () => {
    const flow = parseFlow(flowText([["seed", copy()], ["risky_check", "echo 'RISKY: ok'"]]));
    const first = await runFlow(flow, { task: "t", repo: tmp, runsDir, config: config(), stopBefore: (id) => (id === "risky_check" ? "later" : undefined) });
    expect(first.status).toBe("stopped");
    // a mandatory policy that cannot be used refuses the step before it runs
    const s = await resumeRun({ runId: first.runId, runsDir, config: ConfigSchema.parse({ protected_branches: [], policy: { mandatory: ["gone"] } }) });
    expect(s.history[1]).toMatchObject({ id: "risky_check", ok: false, error: expect.stringContaining("policy") });
    // refused before the claim: no reliability; refused after it: the old report is already gone
    expect(s.history[1]!.reliability?.report ?? false).toBe(false);
    expect(s.history[1]!.reliability?.tests ?? []).toEqual([]);
  });

  it("keeps the partial results of a cancelled step", async () => {
    const stop = new AbortController();
    const h = hang();
    const done = run([["risky_check", h.script]], { signal: stop.signal });
    await until(() => existsSync(h.ready));
    stop.abort();
    const s = await done;
    expect(s.history[0]).toMatchObject({ ok: false, reliability: { verdict: "incomplete", tests: [{ result: "passed" }, { result: "pending" }] } });
    expect(ends(s.runDir)[0]).toMatchObject({ type: "step.failed", reliability: { verdict: "incomplete" } });
  });

  it("lets only one of two parallel checks use the report", async () => {
    // check a holds the report until the test releases it; check b is refused while a holds it
    const release = join(tmp, "release");
    const wait = `i=0; while [ ! -e '${release}' ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done`;
    const text = [
      "name: t", "workspace: empty", "steps:",
      `  - { id: risky_check_a, type: shell, jump_only: true, run: ${JSON.stringify(`${copy()}; ${wait}; echo 'RISKY: ok'`)} }`,
      `  - { id: risky_check_b, type: shell, jump_only: true, run: ${JSON.stringify("echo 'RISKY: ok'")} }`,
      "  - { id: both, type: parallel, steps: [risky_check_a, risky_check_b] }",
      "",
    ].join("\n");
    const done = runFlow(parseFlow(text), { task: "t", repo: tmp, runsDir, config: config() });
    // b's refusal is saved to run.json at once: that is the event to wait for
    const refused = () => readdirSync(runsDir).some((n) => existsSync(join(runsDir, n, "run.json")) && readFileSync(join(runsDir, n, "run.json"), "utf8").includes("another risky check"));
    await until(refused);
    writeFileSync(release, "");
    const s = await done;
    const of = (id: string) => s.history.find((h) => h.id === id)!;
    expect(of("risky_check_a")).toMatchObject({ ok: true, reliability: { report: true } });
    expect(of("risky_check_b")).toMatchObject({ ok: false, error: expect.stringMatching(/another risky check/) });
    expect(of("risky_check_b").reliability).toBeUndefined();
  });

  it("records the step of a process that was killed before it could, then runs it again", { timeout: 20_000 }, async () => {
    if (!existsSync(resolve("dist/engine/runner.js"))) throw new Error("dist is missing — run `npm run build` first");
    const h = hang();
    const go = join(tmp, "go");
    const text = flowText([["risky_check", `if [ -e '${go}' ]; then echo 'RISKY: none'; else ${h.script}; fi`]]);
    const url = (path: string) => JSON.stringify(pathToFileURL(resolve(path)).href);
    const script = join(tmp, "child.mjs");
    writeFileSync(
      script,
      `import { runFlow } from ${url("dist/engine/runner.js")};
import { parseFlow } from ${url("dist/flow/load.js")};
import { ConfigSchema } from ${url("dist/config.js")};
await runFlow(parseFlow(${JSON.stringify(text)}), { task: "t", repo: ${JSON.stringify(tmp)}, runsDir: ${JSON.stringify(runsDir)}, config: ConfigSchema.parse({ protected_branches: [] }) });
`,
    );
    const child = spawn(process.execPath, [script], { stdio: "ignore" });
    children.push(child);
    await until(() => existsSync(h.ready));
    const exited = new Promise((r) => child.once("exit", r));
    child.kill("SIGKILL");
    await exited;
    writeFileSync(go, "");
    const runId = readdirSync(runsDir).find((n) => existsSync(join(runsDir, n, "run.json")))!;
    const s = await resumeRun({ runId, runsDir, config: config() });
    expect(s.history).toHaveLength(2);
    expect(s.history[0]).toMatchObject({ ok: false, error: "interrupted before the step was recorded", reliability: { verdict: "incomplete", tests: [{ result: "passed" }, { result: "pending" }] } });
    expect(s.history[1]).toMatchObject({ ok: true, reliability: { verdict: "none", report: false, tests: [] } });
    expect(ends(s.runDir).map((e) => e.type)).toEqual(["step.failed", "step.completed"]);
  });

  it("drives the real tool, a test slot and vitest into history and evidence", { timeout: 20_000 }, async () => {
    const p = project({
      files: { "a.test.js": 'import { expect, it } from "vitest";\nit("runs", () => expect(1).toBe(1));\n', "package.json": '{"type":"module","scripts":{"test":"vitest run"}}' },
      realModules: true,
    });
    vi.stubEnv("FACTORY_VAR_TEST_SLOTS", "1");
    mkdirSync(runsDir);
    const s = await run([["risky_check", `cd '${p.dir}' && '${process.execPath}' '${resolve("tools/risky-check.mjs")}' '{{run.dir}}' '${p.slots}' 'npm test'`]]);
    expect(s.history[0]!.error).toBeUndefined();
    const reliability = { verdict: "ok", report: true, areas: [{ name: "core", paths: ["src/"] }], tests: [{ file: "a.test.js", areas: ["core"], result: "passed" }] };
    expect(s.history[0]!.reliability).toEqual(reliability);
    expect(ends(s.runDir)[0]).toMatchObject({ type: "step.completed", reliability });
    expect(existsSync(join(s.runDir, "risky-check.json"))).toBe(false);
    expect(existsSync(join(s.runDir, "risky-check.attempt.json"))).toBe(false);
  });
});
