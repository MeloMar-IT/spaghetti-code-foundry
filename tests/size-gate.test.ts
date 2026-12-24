import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseFlow } from "../src/flow/load.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { flowPath } from "./helpers/fake-github.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "size-gate-"));
  mkdirSync(join(home, "bin"));
  symlinkSync(resolve("tests/fixtures/fake-gh.sh"), join(home, "bin", "gh"));
  chmodSync(resolve("tests/fixtures/fake-gh.sh"), 0o755);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const flow = () => parseFlow(readFileSync(flowPath("issue-gitflow"), "utf8"), flowPath("issue-gitflow"));
const promptOf = (id: string, flowName = "issue-gitflow") => {
  const s = parseFlow(readFileSync(flowPath(flowName), "utf8"), flowPath(flowName)).steps.find((x) => x.id === id);
  if (!s || s.type !== "claude") throw new Error(id);
  return s.prompt;
};

interface Given {
  /** Outputs of earlier steps, in run order: the order says which one is newer. */
  outputs: Array<[string, string]>;
  vars?: Record<string, string>;
  /** Settings of the fake gh. */
  gh?: Record<string, string>;
}

const exec = async (stepId: string, o: Given) => {
  const log = join(home, "gh.log");
  vi.unstubAllEnvs(); // no setting of an earlier call
  for (const [k, v] of Object.entries({ FAKE_GH_LOG: log, ...o.gh })) vi.stubEnv(k, v);
  const r = await runShellStepAlone({
    env: { FACTORY_GH_RETRY_MS: "0" }, // a failed permission read is tried once more, at once
    flow: flow(), stepId, workspace: home, runDir: home, runId: "r-1", fakeTools: join(home, "bin"), outputs: o.outputs,
    vars: { max_files: "15", max_code_lines: "800", issue: "5", github_repo: "acme/app", ...o.vars },
  });
  let ghLog = "";
  try {
    ghLog = readFileSync(log, "utf8");
  } catch {
    // gh was never called
  }
  return { status: r.exitCode, stdout: r.output, ghLog };
};

const OVER = "SIZE: 40 files, 3000 lines";
const plan = (...lines: string[]) => ["## Goal", "x", ...lines, "PLAN_STATUS: READY"].join("\n");
const size = (out: string, o: { gh?: Record<string, string>; vars?: Record<string, string> } = {}) => exec("size_gate", { outputs: [["plan", out]], ...o });
const OWNER = "MECHANICAL: yes — owner's exception: the issue asks for one change";

describe("size_gate", () => {
  it("lets a plan within the limit through, with or without a MECHANICAL line", async () => {
    expect((await size(plan("SIZE: 3 files, 100 lines"))).stdout).toContain("SIZE: ok");
    expect((await size(plan("SIZE: 3 files, 100 lines", "MECHANICAL: yes — moves"))).stdout).toContain("SIZE: ok");
  });

  it("sends a plan over the limit without the line to force_split", async () => {
    expect((await size(plan(OVER))).stdout).toContain("SIZE: over");
  });

  it("builds a mechanical plan over the limit as one change", async () => {
    const r = await size(plan(OVER, "MECHANICAL: yes — only moves files and changes imports"));
    expect(r.stdout).toContain("over the size limit, but mechanical — built as one change: only moves files and changes imports");
    expect(r.stdout).toContain("SIZE: mechanical");
  });

  it("ignores lines that are not MECHANICAL: yes", async () => {
    for (const l of ["MECHANICAL: no", "MECHANICAL: yesterday", " MECHANICAL: yes — x"]) expect((await size(plan(OVER, l))).stdout).toContain("SIZE: over");
  });

  it("uses only a fresh revision", async () => {
    const draft = plan(OVER, "MECHANICAL: yes — moves files");
    const revised = plan(OVER);
    const fresh = await exec("size_gate", { outputs: [["plan", draft], ["revise_plan", revised]] });
    expect(fresh.stdout).toContain("SIZE: over");
    const stale = await exec("size_gate", { outputs: [["revise_plan", revised], ["plan", draft]] });
    expect(stale.stdout).toContain("SIZE: mechanical");
  });

  it("accepts an owner's exception when the author has write access", async () => {
    expect((await size(plan(OVER, OWNER), { gh: { FAKE_GH_ISSUE_AUTHOR: "alice" } })).stdout).toContain("SIZE: mechanical");
  });

  it("accepts an owner's exception on a local repository without any gh call", async () => {
    const vars = { github_repo: "local:shop-0123abcd" };
    const r = await size(plan(OVER, OWNER), { vars });
    expect(r.stdout).toContain("SIZE: mechanical");
    expect(r.ghLog).toBe("");
    expect((await size(plan(OVER), { vars })).stdout).toContain("SIZE: over");
  });

  it("rejects it when the author has only read access", async () => {
    const r = await size(plan(OVER, OWNER), { gh: { FAKE_GH_ISSUE_AUTHOR: "alice", FAKE_GH_READONLY: "alice" } });
    expect(r.stdout).toContain("the owner's exception does not count");
    expect(r.stdout).toContain("SIZE: over");
  });

  it("accepts it when the last editor has write access", async () => {
    const r = await size(plan(OVER, OWNER), { gh: { FAKE_GH_ISSUE_AUTHOR: "alice", FAKE_GH_READONLY: "alice", FAKE_GH_ISSUE_EDITOR: "bob" } });
    expect(r.stdout).toContain("SIZE: mechanical");
  });

  it("rejects it when a lookup fails or the login is invalid", async () => {
    expect((await size(plan(OVER, OWNER), { gh: { FAKE_GH_PERMISSION: "fail" } })).stdout).toContain("SIZE: over");
    const graphql = await size(plan(OVER, OWNER), { gh: { FAKE_GH_ISSUE_AUTHOR: "fail" } });
    expect(graphql.stdout).toContain("the owner's exception does not count");
    expect(graphql.stdout).toContain("SIZE: over");
    // The words of gh's error are not logins: nothing is checked, and the reason says so.
    expect(graphql.stdout).toContain("(could not check)");
    expect(graphql.ghLog).not.toMatch(/collaborators\/(Field|does|exist)\//);
    expect((await size(plan(OVER, OWNER), { gh: { FAKE_GH_ISSUE_AUTHOR: "app/bot" } })).stdout).toContain("SIZE: over");
  });

  it("does not treat an ordinary mechanical reason with owner, exception or change words as an owner's exception", async () => {
    const r = await size(plan(OVER, "MECHANICAL: yes — moves exception classes and updates imports in the owner module"), { gh: { FAKE_GH_ISSUE_AUTHOR: "alice", FAKE_GH_READONLY: "alice" } });
    expect(r.stdout).toContain("SIZE: mechanical");
    expect(r.stdout).not.toContain("does not count");
  });

  it("checks other wording that mentions one change", async () => {
    const r = await size(plan(OVER, "MECHANICAL: yes — the issue asks to build this as one change"), { gh: { FAKE_GH_ISSUE_AUTHOR: "alice", FAKE_GH_READONLY: "alice" } });
    expect(r.stdout).toContain("SIZE: over");
  });
});

describe("risk_gate and the size exception", () => {
  const MECH = "over the size limit, but mechanical — built as one change: only moves files\nSIZE: mechanical";
  const risk = (...earlier: Array<[string, string]>) =>
    exec("risk_gate", { outputs: [["plan", plan("RISK_SCORE: 10", "RISK_REASON: low", "MECHANICAL: yes — only moves files")], ...earlier], vars: { risk_threshold: "75" } });

  it("records the mechanical line and keeps MECHANICAL lines out of the output", async () => {
    const r = await risk(["plan_review", "VERDICT: ok\nMECHANICAL: yes — note\nfix a thing"], ["size_gate", MECH]);
    expect(r.ghLog).toContain("**Size:** over the size limit, but mechanical");
    expect(r.stdout).not.toContain("MECHANICAL:");
    expect(r.ghLog).not.toContain("MECHANICAL:");
    expect(r.stdout).toContain("GATE: no");
  });

  it("adds no size line without the size gate output", async () => {
    const r = await risk();
    expect(r.ghLog).not.toContain("**Size:**");
    expect(r.stdout).toContain("GATE: no");
  });

  it("asks a human when the owner's exception did not count", async () => {
    const r = await risk(["size_gate", "the owner's exception does not count: nobody (x)\nSIZE: over"]);
    expect(r.stdout).toContain("GATE: yes");
    expect(r.ghLog).toContain("owner's exception did not count");
  });
});

describe("the prompts", () => {
  it("tell the planner about the exception", () => {
    const p = promptOf("plan");
    expect(p).toContain("MECHANICAL: yes —");
    expect(p).toContain("owner's exception");
    expect(promptOf("revise_plan")).toContain("MECHANICAL");
    expect(promptOf("force_split")).toContain("did not accept it");
    expect(promptOf("force_split")).toContain("{{steps.implement.too_big}}");
    expect(promptOf("plan", "issue-plan")).not.toContain("MECHANICAL");
  });
});
