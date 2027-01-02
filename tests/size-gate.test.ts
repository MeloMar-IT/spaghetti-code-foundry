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
      // Only the check for a part the Foundry made reads the issue text; there is no family lookup and no permission lookup.
      expect(r.ghLog).not.toContain("issue list");
      expect(r.ghLog).not.toContain("collaborators/");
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
        realShell("size_gate"), stub("fit_plan"), stub("force_split"), realShell("risk_gate"),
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

  // A split part the Foundry made (#2114): the hidden marker is the last line, and the Foundry's own account wrote the issue.
  const marked = (o: { of?: string; head?: string; tail?: string } = {}) =>
    `${o.head ?? "Part 1 of 2 of #4 (x), split by Spaghetti Code Foundry."}\n\nBody.\n\n<!-- claude-factory split-part of=${o.of ?? "4"} part=1 plan=${"a".repeat(64)} -->${o.tail ?? ""}`;
  const made = (body = marked()) => ({ ...issues(ORIGINAL, { number: 5, title: "Issue 5", body }), FAKE_GH_ISSUE_BODIES: JSON.stringify({ "5": body }) });
  const INSIDE = "SIZE: 18 files, 1000 lines";
  const FARTHER = "SIZE: 30 files, 3000 lines";

  it("gives a part the Foundry made the room without the write-access lookup", async () => {
    const r = await size(plan(INSIDE), { gh: { ...made(), FAKE_GH_PERMISSION: "fail" } });
    expect(r.stdout).toContain("SIZE: room");
    expect(r.stdout).toContain("a split part the Foundry made");
    expect(r.ghLog).not.toContain("collaborators/");
  });

  it("keeps today's rule for a marker someone else wrote, and does not fit its plan", async () => {
    const gh = { ...made(), FAKE_GH_ISSUE_MINE: "false", FAKE_GH_ISSUE_AUTHOR: "mallory", FAKE_GH_READONLY: "mallory" };
    const r = await size(plan(INSIDE), { gh });
    expect(r.stdout).toContain("the room of a split part does not count");
    expect(r.stdout).toContain("SIZE: over");
    const far = await size(plan(FARTHER), { gh });
    expect(far.stdout).toContain("SIZE: over");
    expect(far.stdout).not.toContain("SIZE: fit");
  });

  it("keeps today's rule for a Foundry part last edited by an account without write access", async () => {
    const r = await size(plan(INSIDE), { gh: { ...made(), FAKE_GH_ISSUE_AUTHOR: "foundry-bot", FAKE_GH_NOACCESS: "foundry-bot", FAKE_GH_ISSUE_EDITOR: "mallory", FAKE_GH_READONLY: "mallory" } });
    expect(r.stdout).toContain("SIZE: over");
    expect(r.stdout).not.toContain("SIZE: room");
  });

  it("trusts a part the Foundry's GitHub App made, unchanged or with the same App as last editor", async () => {
    const app = { FAKE_GH_ISSUE_AUTHOR: "foundry-app[bot]", FAKE_GH_PERMISSION: "fail" };
    const unchanged = await size(plan(INSIDE), { gh: { ...made(), ...app } });
    expect(unchanged.stdout).toContain("a split part the Foundry made");
    expect(unchanged.stdout).toContain("SIZE: room");
    expect(unchanged.ghLog).not.toContain("collaborators/");
    const sameEditor = await size(plan(INSIDE), { gh: { ...made(), ...app, FAKE_GH_ISSUE_EDITOR: "foundry-app[bot]" } });
    expect(sameEditor.stdout).toContain("SIZE: room");
    expect(sameEditor.stdout).toContain("a split part the Foundry made");
  });

  it("keeps today's rule for a Foundry App part that another account edited without write access", async () => {
    const gh = { ...made(), FAKE_GH_ISSUE_AUTHOR: "foundry-app[bot]", FAKE_GH_ISSUE_EDITOR: "mallory", FAKE_GH_READONLY: "mallory" };
    const r = await size(plan(INSIDE), { gh });
    expect(r.stdout).toContain("the room of a split part does not count");
    expect(r.stdout).toContain("SIZE: over");
    expect(r.stdout).not.toContain("a split part the Foundry made");
    const far = await size(plan(FARTHER), { gh });
    expect(far.stdout).toContain("SIZE: over");
    expect(far.stdout).not.toContain("SIZE: fit");
  });

  it("sends a Foundry part over the room to fit_plan once, with the plan after the numbers", async () => {
    const r = await size(plan(FARTHER), { gh: made() });
    expect(r.stdout).toContain("SIZE: fit");
    expect(r.stdout).toContain("=== THE PLAN ===");
    expect(r.stdout).toContain("## Goal");
    expect(r.stdout).not.toContain("SIZE: over");
    expect(flow().steps.find((x) => x.id === "size_gate")?.routes?.[0]).toEqual({ if: "^SIZE: fit\\s*$", goto: "fit_plan" });
    const again = await exec("size_gate", { outputs: [["plan", plan(FARTHER)], ["fit_plan", plan(FARTHER)]], gh: made() });
    expect(again.stdout).toContain("SIZE: over");
    expect(again.stdout).not.toContain("SIZE: fit");
  });

  it("uses a fitted plan that is newer than the plan, and ignores a stale or unfinished one", async () => {
    const fitted = await exec("size_gate", { outputs: [["plan", plan(FARTHER)], ["fit_plan", plan(INSIDE)]], gh: made() });
    expect(fitted.stdout).toContain("SIZE: room");
    const stale = await exec("size_gate", { outputs: [["fit_plan", plan(INSIDE)], ["plan", plan(FARTHER)]], gh: made() });
    expect(stale.stdout).toContain("SIZE: over");
    const unfinished = await exec("size_gate", { outputs: [["plan", plan(FARTHER)], ["fit_plan", `## Goal\n${INSIDE}`]], gh: made() });
    expect(unfinished.stdout).toContain("SIZE: over");
  });

  it("is no Foundry part when the marker or the Part line does not agree, or a lookup fails", async () => {
    const fence = "```\nPart 1 of 2 of #4\n```\nPart 1 of 2 of #9 (x)";
    const cases: Array<[string, Record<string, string>]> = [
      ["wrong of=", made(marked({ of: "9" }))],
      ["marker not last", made(marked({ tail: "\nmore text" }))],
      ["fenced Part line first", made(marked({ head: fence }))],
      ["later conflicting Part line", made(marked({ head: "Part 1 of 2 of #9 (x)\nPART 2 of 3 of #4" }))],
      ["issue-mine fails", { ...made(), FAKE_GH_ISSUE_MINE: "fail" }],
    ];
    for (const [name, gh] of cases) {
      const r = await size(plan(FARTHER), { gh: { ...gh, FAKE_GH_PERMISSION: "fail" } });
      expect(r.stdout, name).toContain("SIZE: over");
      expect(r.stdout, name).not.toContain("SIZE: fit");
    }
    const ok = await size(plan(INSIDE), { gh: made(marked({ head: "part 1 OF 2 of #4 (x)" })) });
    expect(ok.stdout).toContain("a split part the Foundry made");
  });

  it("gives a local repository no shortcut", async () => {
    const r = await size(plan(FARTHER), { vars: { github_repo: "local:shop-0123abcd" }, gh: made() });
    expect(r.stdout).toContain("SIZE: over");
    expect(r.stdout).not.toContain("SIZE: fit");
  });

  it("chain: a fitted plan inside the room goes through size_gate to risk_gate", async () => {
    const chain: Flow = parseFlow(JSON.stringify({
      name: "chain-fit", workspace: "empty", vars: flow().vars, defaults: { timeout_sec: 20 },
      steps: [
        { id: "plan", type: "shell", run: "printf '%s\\n' \"$FACTORY_VAR_PLAN_TEXT\"" },
        { id: "fit_plan", type: "shell", jump_only: true, run: "printf '%s\\n' \"$FACTORY_VAR_FIT_TEXT\"", on_success: "size_gate" },
        realShell("size_gate"), stub("force_split"), realShell("risk_gate"),
        stub("plan_rewrite"), stub("approve_plan"), stub("close_parts"),
      ],
    }));
    vi.unstubAllEnvs();
    for (const [k, v] of Object.entries({ FAKE_GH_LOG: join(home, "gh-fit.log"), FACTORY_GH_RETRY_MS: "0", PATH: `${join(home, "bin")}${delimiter}${process.env.PATH ?? ""}`, ...made() })) vi.stubEnv(k, v);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 15_000);
    try {
      const risk = ["RISK_SCORE: 10", "RISK_REASON: low"];
      const s = await runFlow(chain, {
        task: "t", repo: home, runsDir: join(home, "runs-fit"), signal: ctl.signal,
        config: ConfigSchema.parse({ isolate_agents: false, protected_branches: [] }),
        vars: { plan_text: plan(FARTHER, ...risk), fit_text: plan(INSIDE, ...risk), issue: "5", github_repo: "acme/app", max_files: "15", max_code_lines: "800", risk_threshold: "75" },
      });
      expect(s.status).toBe("succeeded");
      const out = (id: string) => s.history.find((h) => h.id === id)?.output ?? "";
      expect(s.history.map((h) => h.id)).toContain("risk_gate");
      expect(out("size_gate")).toContain("SIZE: fit");
      expect(s.history.filter((h) => h.id === "size_gate")).toHaveLength(2);
    } finally {
      clearTimeout(timer);
    }
  }, 30_000);

  it("chain: a plan over the limit that force_split cannot split goes to send_back, never to risk_gate", async () => {
    const fs = flow().steps.find((x) => x.id === "force_split");
    if (!fs || fs.type !== "claude") throw new Error("force_split is not a claude step");
    // force_split itself is a model step: this stub answers READY and keeps the real routes and outcomes of force_split.
    const forceStub = { id: "force_split", type: "shell", jump_only: true, run: "printf '%s\\n' 'PLAN_STATUS: READY'", routes: fs.routes, on_success: fs.on_success, on_failure: fs.on_failure };
    const chain: Flow = parseFlow(JSON.stringify({
      name: "chain-force", workspace: "empty", vars: flow().vars, defaults: { timeout_sec: 20 },
      steps: [
        { id: "plan", type: "shell", run: "printf '%s\\n' \"$FACTORY_VAR_PLAN_TEXT\"" },
        realShell("size_gate"), forceStub, realShell("risk_gate"),
        stub("fit_plan"), stub("split_check"), stub("pull_ticket"), realShell("send_back"), stub("investigate_questions"), stub("post_investigation"), stub("plan_rewrite"), stub("approve_plan"), stub("close_parts"),
      ],
    }));
    expect(fs.on_success).toBe("send_back");
    expect(fs.on_failure).toBe("send_back");
    vi.unstubAllEnvs();
    for (const [k, v] of Object.entries({ FAKE_GH_LOG: join(home, "gh-force.log"), FACTORY_GH_RETRY_MS: "0", PATH: `${join(home, "bin")}${delimiter}${process.env.PATH ?? ""}`, ...NORMAL })) vi.stubEnv(k, v);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 15_000);
    try {
      const s = await runFlow(chain, {
        task: "t", repo: home, runsDir: join(home, "runs-force"), signal: ctl.signal,
        config: ConfigSchema.parse({ isolate_agents: false, protected_branches: [] }),
        vars: { plan_text: plan(OVER), issue: "5", github_repo: "acme/app", max_files: "15", max_code_lines: "800", risk_threshold: "75" },
      });
      const ids = s.history.map((h) => h.id);
      expect(ids).toEqual(["plan", "size_gate", "force_split", "send_back"]);
      expect(ids).not.toContain("risk_gate");
      expect(ids).not.toContain("implement");
      // The real send_back posts the explanation for the owner: the run stops there, it does not fail.
      expect(s.status).not.toBe("failed");
      const log = readFileSync(join(home, "gh-force.log"), "utf8");
      expect(log).toContain("could not split this issue into parts, and its plan is still over the size limit");
      expect(log).toContain("the Foundry plans this issue again");
    } finally {
      clearTimeout(timer);
    }
  }, 30_000);

  it("send_back posts the explanation of an unsplittable plan and stops, without failing", async () => {
    const r = await exec("send_back", { outputs: [["force_split", plan(OVER)]], gh: NORMAL });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("SIZE: 40 files, 3000 lines"); // the plan is printed; the explanation is posted on the issue
    expect(r.ghLog).toContain("could not split this issue into parts, and its plan is still over the size limit");
    expect(r.ghLog).not.toContain("planning failed");
  });

  it("takes the fitted plan in risk_gate, and its areas in claim_areas, only when it is fresh and READY", async () => {
    const fitted = "## Goal\nfitted\nRISK_SCORE: 10\nRISK_REASON: low\nAREAS: src/fit-area.ts\nPLAN_STATUS: READY";
    const risk = await exec("risk_gate", { outputs: [["plan", plan("RISK_SCORE: 10", "RISK_REASON: low")], ["fit_plan", fitted]], vars: { risk_threshold: "75" } });
    expect(risk.stdout).toContain("fitted");
    const lock = async (fit: string) => {
      try {
        return (await exec("claim_areas", { outputs: [["plan", plan("AREAS: src/plan-area.ts")], ["fit_plan", fit]] })).stdout;
      } finally {
        spawnSync(process.execPath, [resolve("tools/area-lock"), "release", "r-1"]);
      }
    };
    expect(await lock(fitted)).toContain("src/fit-area.ts");
    const open = await lock(fitted.replace("PLAN_STATUS: READY", "PLAN_STATUS: NEEDS_INFO"));
    expect(open).toContain("src/plan-area.ts");
    expect(open).not.toContain("src/fit-area.ts");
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

describe("the prompts and fit_plan (#2114)", () => {
  it("say owner_action is only for what needs a person, and list what is never asked", () => {
    for (const p of [promptOf("plan"), promptOf("revise_plan"), promptOf("plan", "issue-plan")]) {
      expect(p).toContain("owner_action: only for what needs a person");
      for (const w of ["creating issues", "Depends on", "splitting an issue", "size room of a split part"]) expect(p).toContain(w);
    }
  });

  it("never tell the planner to ask the owner about existing parts or a timeout, or how to get the room", () => {
    const all = [promptOf("plan"), promptOf("revise_plan"), promptOf("force_split"), promptOf("plan", "issue-plan")];
    for (const p of all) {
      expect(p).not.toContain("ask the owner how to change");
      expect(p).not.toContain("ask the owner what to do");
      expect(p).not.toContain("for the changes to them you need");
    }
    expect(promptOf("plan")).not.toContain("answer as before (NEEDS_INFO)");
    expect(promptOf("plan")).toContain("make the plan fit the room");
    expect(promptOf("plan")).toContain("Never ask how to get the room");
    expect(promptOf("revise_plan")).toContain("make the plan fit the room");
  });

  it("fit_plan is a read-only, once-only Opus step that goes back to size_gate", () => {
    const s = flow().steps.find((x) => x.id === "fit_plan");
    if (s?.type !== "claude") throw new Error("fit_plan is not a claude step");
    expect(s).toMatchObject({ model: "claude-opus-5-5", jump_only: true, max_visits: 1, permission_mode: "dontAsk", allowed_tools: ["Read", "Glob", "Grep"], on_success: "size_gate", on_failure: "size_gate" });
    expect(s.prompt).toContain("{{steps.size_gate.output}}");
    expect(s.prompt).toContain("PLAN_STATUS: READY");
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
