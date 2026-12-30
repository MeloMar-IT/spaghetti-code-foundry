// test-budget: each case runs the real size_gate shell step (about 0.7 s each: node and gh start); the file has more than 30 of them.
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { parseFlow } from "../src/flow/load.js";
import type { Flow, ShellStep } from "../src/flow/schema.js";
import { runShellStepAlone } from "../src/flow/step-harness.js";
import { isOver, parseSizeLine, storySize } from "../tools/story-size.mjs";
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
  /** Extra environment of the step (for example FACTORY_TOOLS). */
  env?: Record<string, string>;
}

const exec = async (stepId: string, o: Given) => {
  const log = join(home, "gh.log");
  vi.unstubAllEnvs(); // no setting of an earlier call
  for (const [k, v] of Object.entries({ FAKE_GH_LOG: log, ...o.gh })) vi.stubEnv(k, v);
  const r = await runShellStepAlone({
    env: { FACTORY_GH_RETRY_MS: "0", ...o.env }, // a failed permission read is tried once more, at once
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
const size = (out: string, o: { gh?: Record<string, string>; vars?: Record<string, string>; env?: Record<string, string> } = {}) => exec("size_gate", { outputs: [["plan", out]], ...o });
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

describe("size_gate: the room of a split part", () => {
  const issues = (...i: object[]) => ({ FAKE_GH_ISSUES: JSON.stringify(i) });
  const PART_BODY = "Part 1 of 2 of #4 (x), split by Spaghetti Code Foundry.\n\nBody.";
  const ORIGINAL = { number: 4, state: "closed", title: "Original", body: "" };
  const PART = issues(ORIGINAL, { number: 5, title: "Issue 5", body: PART_BODY });
  const NORMAL = issues({ number: 5, title: "Issue 5", body: "" });
  const ROOM = "over the size limit, but within the room of a split part";

  it("builds a part just inside the room and says so", async () => {
    const r = await size(plan("SIZE: 18 files, 1000 lines"), { gh: PART });
    expect(r.stdout).toContain(ROOM);
    expect(r.stdout).toContain("18 files, 1000 lines");
    expect(r.stdout).toContain("SIZE: room");
    expect(r.stdout).not.toContain("SIZE: over");
  });

  it("keeps the limit for a part just outside the room, without a family lookup", async () => {
    for (const s of ["SIZE: 19 files, 100 lines", "SIZE: 3 files, 1001 lines"]) {
      const r = await size(plan(s), { gh: PART });
      expect(r.stdout).toContain("SIZE: over");
      expect(r.stdout).not.toContain(ROOM);
      expect(r.ghLog).toBe("");
    }
  });

  it("keeps the limit for a normal story", async () => {
    const r = await size(plan("SIZE: 16 files, 100 lines"), { gh: NORMAL });
    expect(r.stdout).toContain("SIZE: over");
    expect(r.stdout).not.toContain(ROOM);
  });

  it("uses the room of other limits", async () => {
    const vars = { max_files: "4", max_code_lines: "100" };
    expect((await size(plan("SIZE: 5 files, 125 lines"), { gh: PART, vars })).stdout).toContain("SIZE: room");
    expect((await size(plan("SIZE: 6 files, 10 lines"), { gh: PART, vars })).stdout).toContain("SIZE: over");
  });

  it("keeps the limit when the split-part check fails", async () => {
    const r = await size(plan("SIZE: 17 files, 100 lines"), { gh: { ...PART, FAKE_GH_FAIL: "issue list" } });
    expect(r.stdout).toContain("could not check whether this issue is a split part");
    expect(r.stdout).toContain("SIZE: over");
  });

  it("keeps the limit when the parent cannot be read", async () => {
    const r = await size(plan("SIZE: 17 files, 100 lines"), { gh: issues({ number: 5, title: "Issue 5", body: PART_BODY }) });
    expect(r.stdout).toContain("could not check whether this issue is a split part (#4 could not be read); the size limit holds");
    expect(r.stdout).toContain("SIZE: over");
    expect(r.stdout).not.toContain(ROOM);
  });

  it("a parent titled '(could not read it)' does not turn off the room", async () => {
    const gh = issues({ number: 4, state: "closed", title: "Original (could not read it)", body: "" }, { number: 5, title: "Issue 5", body: PART_BODY });
    const r = await size(plan("SIZE: 18 files, 1000 lines"), { gh });
    expect(r.stdout).toContain("SIZE: room");
    expect(r.stdout).not.toContain("SIZE: over");
  });

  // A tools folder whose split-family is a stub; every other tool is linked to the real one.
  const withStub = async (script: string, run: (tools: string) => Promise<void>) => {
    const tools = mkdtempSync(join(tmpdir(), "size-gate-tools-"));
    try {
      for (const f of readdirSync(resolve("tools"))) if (f !== "split-family") symlinkSync(resolve("tools", f), join(tools, f));
      writeFileSync(join(tools, "split-family"), `#!/usr/bin/env node\nconsole.log(${JSON.stringify(script)});\n`, { mode: 0o755 });
      await run(tools);
    } finally {
      rmSync(tools, { recursive: true, force: true });
    }
  };

  it("keeps the limit when the family tool gives no lookup status (older tool)", async () => {
    await withStub("Family of #5:\n- #4 Original (original, closed)\n  - #5 Issue 5 (open) ← this issue\nFAMILY: part", async (tools) => {
      const r = await size(plan("SIZE: 17 files, 100 lines"), { gh: PART, env: { FACTORY_TOOLS: tools } });
      expect(r.stdout).toContain("could not check whether this issue is a split part (the family check gave no lookup status); the size limit holds");
      expect(r.stdout).toContain("SIZE: over");
      expect(r.stdout).not.toContain("SIZE: room");
    });
  });

  it("keeps the limit when the lookup status is malformed", async () => {
    for (const bad of ["LOOKUP: ok123", "LOOKUP: ok unexpected", "LOOKUP: okay", "LOOKUP:", "LOOKUP: incomplete"]) {
      await withStub(`${bad}\nFAMILY: part`, async (tools) => {
        const r = await size(plan("SIZE: 17 files, 100 lines"), { gh: PART, env: { FACTORY_TOOLS: tools } });
        expect(r.stdout).toContain("the size limit holds");
        expect(r.stdout).toContain("SIZE: over");
        expect(r.stdout).not.toContain("SIZE: room");
      });
    }
  });

  // The real size_gate and risk_gate steps of issue-gitflow, run by the real engine (runFlow). Only gh is fake.
  const realShell = (id: string): ShellStep => {
    const s = flow().steps.find((x) => x.id === id);
    if (s?.type !== "shell") throw new Error(`${id} is not a shell step`);
    return s;
  };
  const stub = (id: string) => ({ id, type: "shell", jump_only: true, run: `echo ${id}`, on_success: "end" });
  const runChain = async (planText: string, name: string) => {
    const chain: Flow = parseFlow(JSON.stringify({
      name: "chain-size", workspace: "empty", vars: flow().vars, defaults: { timeout_sec: 20 },
      steps: [
        { id: "plan", type: "shell", run: "printf '%s\\n' \"$FACTORY_VAR_PLAN_TEXT\"" },
        realShell("size_gate"), stub("force_split"), realShell("risk_gate"),
        stub("plan_rewrite"), stub("approve_plan"), stub("close_parts"),
      ],
    }));
    const log = join(home, `gh-${name}.log`); // one log for each scenario: fake gh appends
    vi.unstubAllEnvs();
    for (const [k, v] of Object.entries({ FAKE_GH_LOG: log, FACTORY_GH_RETRY_MS: "0", PATH: `${join(home, "bin")}${delimiter}${process.env.PATH ?? ""}`, ...PART })) vi.stubEnv(k, v);
    const ctl = new AbortController();
    // Abort well before the test deadline (30 s), so runFlow has ended before Vitest tears the folders down.
    const timer = setTimeout(() => ctl.abort(), 15_000);
    try {
      const s = await runFlow(chain, {
        task: "t", repo: home, runsDir: join(home, `runs-${name}`), signal: ctl.signal,
        config: ConfigSchema.parse({ isolate_agents: false, protected_branches: [] }),
        vars: { plan_text: planText, issue: "5", github_repo: "acme/app", max_files: "15", max_code_lines: "800", risk_threshold: "75" },
      });
      let ghLog = "";
      try {
        ghLog = readFileSync(log, "utf8");
      } catch {
        // gh was never called
      }
      return { s, ghLog, ids: s.history.map((h) => h.id), out: (id: string) => s.history.find((h) => h.id === id)?.output ?? "" };
    } finally {
      clearTimeout(timer);
    }
  };

  it("chain: a split part inside the room goes through size_gate to risk_gate and the plan comment", async () => {
    const inside = await runChain(plan("SIZE: 18 files, 1000 lines", "RISK_SCORE: 10", "RISK_REASON: low"), "inside");
    expect(inside.s.status).toBe("succeeded");
    expect(inside.ids).toEqual(["plan", "size_gate", "risk_gate", "close_parts"]);
    expect(inside.out("size_gate")).toContain("SIZE: room");
    expect(inside.out("risk_gate")).toContain("GATE: no");
    expect(inside.ghLog).toContain(`**Size:** ${ROOM} (at most 25% over: 18 files, 1000 lines) — built as one change`);
  }, 30_000);

  it("chain: a split part outside the room goes from size_gate to force_split, with no size note", async () => {
    const outside = await runChain(plan("SIZE: 19 files, 100 lines", "RISK_SCORE: 10", "RISK_REASON: low"), "outside");
    expect(outside.ids).toEqual(["plan", "size_gate", "force_split"]);
    expect(outside.out("size_gate")).toContain("SIZE: over");
    expect(outside.ghLog).not.toContain("**Size:**");
  }, 30_000);

  it("keeps the limit for a Part line written by someone without write access, or when that cannot be checked", async () => {
    const forged = await size(plan("SIZE: 17 files, 100 lines"), { gh: { ...PART, FAKE_GH_ISSUE_AUTHOR: "mallory", FAKE_GH_READONLY: "mallory" } });
    expect(forged.stdout).toContain("the room of a split part does not count");
    expect(forged.stdout).toContain("mallory (read)");
    expect(forged.stdout).toContain("SIZE: over");
    expect(forged.stdout).not.toContain("SIZE: room");
    const unknown = await size(plan("SIZE: 17 files, 100 lines"), { gh: { ...PART, FAKE_GH_PERMISSION: "fail" } });
    expect(unknown.stdout).toContain("SIZE: over");
    expect(unknown.stdout).not.toContain("SIZE: room");
  });

  it("keeps the limit under an epic", async () => {
    const epic = { number: 4, title: "Epic", body: "- [ ] #5\n- [ ] #6", labels: [{ name: "epic" }] };
    const r = await size(plan("SIZE: 17 files, 100 lines"), { gh: issues(epic, { number: 5, title: "Issue 5", body: "Part 1 of 2 of #4\n\nBody." }) });
    expect(r.stdout).toContain("SIZE: over");
    expect(r.stdout).not.toContain(ROOM);
  });

  it("shows the room in the plan comment", async () => {
    const note = `${ROOM} (at most 25% over: 18 files, 1000 lines) — built as one change\nSIZE: room`;
    const r = await exec("risk_gate", { outputs: [["plan", plan("RISK_SCORE: 10", "RISK_REASON: low")], ["size_gate", note]], vars: { risk_threshold: "75" } });
    expect(r.ghLog).toContain(`**Size:** ${ROOM}`);
    expect(r.stdout).toContain("GATE: no");
  });

  it("tells the planner about the room", () => {
    expect(promptOf("plan")).toContain("25% over each limit");
    expect(promptOf("plan")).toContain("split part");
    expect(promptOf("revise_plan")).toContain("25% over each limit");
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

// #1821: size_gate and `scf size` read the same numbers and make the same "over the limit" decision (one tool).
describe("size_gate and scf size agree", () => {
  const LIMITS = { smallFiles: 3, smallLines: 150, normalFiles: 8, normalLines: 400, maxFiles: 15, maxLines: 800 };
  const TABLE = [
    "SIZE: 15 files, 800 lines", "SIZE: 16 files, 800 lines", "SIZE: 15 files, 801 lines",
    "SIZE: 16 files", "SIZE: 120 lines", "SIZE: 3 files,900 lines", "SIZE: 1 files, 1 lines\nSIZE: 20 files, 5 lines",
  ];

  it("gives split exactly when the gate says over, from the same numbers", async () => {
    for (const line of TABLE) {
      const parsed = parseSizeLine(line);
      const r = await size(plan(line));
      expect(storySize(parsed, LIMITS).size === "split", line).toBe(r.stdout.includes("SIZE: over"));
      expect(r.stdout, line).toContain(`planned size: ${parsed.files ?? "?"} files, ${parsed.lines ?? "?"} lines`);
    }
  });

  it("reads a limit like the shell comparison it replaced", async () => {
    for (const max of ["+15", "-1"]) {
      const sh = spawnSync("sh", ["-c", `[ 16 -gt "${max}" ]`]).status === 0;
      const r = await size(plan("SIZE: 16 files, 10 lines"), { vars: { max_files: max } });
      expect(isOver("16", max), max).toBe(sh);
      expect(r.stdout.includes("SIZE: over"), max).toBe(sh);
    }
  });

  it("stops with an error, and no SIZE: ok, when the size tool fails", async () => {
    const tools = mkdtempSync(join(tmpdir(), "size-gate-tools-"));
    try {
      for (const f of readdirSync(resolve("tools"))) if (f !== "story-size.mjs") symlinkSync(resolve("tools", f), join(tools, f));
      writeFileSync(join(tools, "story-size.mjs"), "#!/usr/bin/env node\nprocess.stderr.write('broken\\n');process.exit(1);\n", { mode: 0o755 });
      const r = await size(plan("SIZE: 3 files, 100 lines"), { env: { FACTORY_TOOLS: tools } });
      expect(r.status).not.toBe(0);
      expect(r.stdout).toContain("could not read the planned size");
      expect(r.stdout).not.toContain("SIZE: ok");
    } finally {
      rmSync(tools, { recursive: true, force: true });
    }
  });
});
