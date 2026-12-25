import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadFlow } from "../src/flow/load.js";

// The update rehearsal steps of release-daily. The flow is loaded once for the file. The shell cases run the `run`
// text with sh (the step is shell, so its decisions only run there); they use no git repository, because neither step
// calls git. Only the cases that need a real command start processes.
type Flow = ReturnType<typeof loadFlow>["flow"];
let fixtureRoot = "";
let flow: Flow;

beforeAll(() => {
  fixtureRoot = mkdtempSync(join(realpathSync(tmpdir()), "scf-reh-flow-"));
  flow = loadFlow("release-daily", fixtureRoot).flow;
});
afterAll(() => {
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
});

function setup() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "scf-reh-"));
  const runDir = join(root, "data", "runs", "r1");
  mkdirSync(runDir, { recursive: true });
  const run = (id: string, env: Record<string, string> = {}) => {
    const s = flow.steps.find((x) => x.id === id);
    if (!s || s.type !== "shell") throw new Error(`no shell step ${id}`);
    const r = spawnSync("sh", ["-c", s.run.replaceAll("{{run.dir}}", runDir)], {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        FACTORY_TOOLS: resolve("tools"),
        FACTORY_RUN_ID: "r1",
        FACTORY_VAR_DEVELOP_BRANCH: "develop",
        FACTORY_VAR_MAIN_BRANCH: "main",
        FACTORY_TEST_SLOT_WAIT_SEC: "0",
        FACTORY_TEST_SLOT_POLL_MS: "50",
        FACTORY_OUT_VERIFY: "CHECKS: yes",
        ...env,
      },
    });
    return { status: r.status, out: r.stdout };
  };
  const rehearse = (cmd: string, env: Record<string, string> = {}) => run("rehearsal", { FACTORY_VAR_REHEARSAL_CMD: cmd, ...env });
  const hold = (n: number) => {
    const slot = join(root, "data", "test-slots", `slot-${n}`);
    mkdirSync(slot, { recursive: true });
    writeFileSync(join(slot, "pid"), String(process.pid));
  };
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  return { root, runDir, run, rehearse, hold, cleanup };
}

describe("release-daily: update rehearsal, flow shape (no process)", () => {
  it("has the order and routes the release relies on", () => {
    expect(flow.steps.filter((s) => !s.jump_only).map((s) => s.id)).toEqual(["clone", "sonar_skill_pending", "security_learn_reconcile", "changes", "release_gate", "version_raise", "verify", "rehearsal", "sonar_scan", "sonar_fix_start", "contracts", "contracts_file", "sonar_draft", "release_pr", "handoff"]);
    const reh = flow.steps.find((s) => s.id === "rehearsal")!;
    const failed = flow.steps.find((s) => s.id === "rehearsal_failed")!;
    expect(reh.routes).toEqual([
      { if: "^POSTPONED:", goto: "end" },
      { if: "^REHEARSAL: failed\\s*$", goto: "rehearsal_failed" },
    ]);
    expect("repo_access" in reh).toBe(false);
    expect(failed.jump_only).toBe(true);
    expect("repo_access" in failed && failed.repo_access).toBe(true);
  });

  it("is a new empty var, read only from the environment", () => {
    expect(flow.vars?.rehearsal_cmd).toBe("");
    expect(flow.var_info?.rehearsal_cmd?.kind).toBe("text");
    const reh = flow.steps.find((s) => s.id === "rehearsal") as { run: string };
    expect(reh.run).toContain('"$FACTORY_VAR_REHEARSAL_CMD"');
    expect(readFileSync(resolve("flows/release-daily.yaml"), "utf8")).not.toContain("vars.rehearsal_cmd");
  });
});

describe("release-daily: update rehearsal, shell steps", () => {
  it("is off with an empty, off or none command: one line, nothing run, no slot", () => {
    for (const cmd of ["", "off", "none"]) {
      const s = setup();
      try {
        const r = s.rehearse(cmd);
        expect(r.status).toBe(0);
        expect(r.out.split("\n").filter((l) => l.startsWith("update rehearsal: off"))).toHaveLength(1);
        expect(r.out).not.toContain("REHEARSAL:");
        expect(existsSync(join(s.runDir, "rehearsal"))).toBe(false);
        expect(existsSync(join(s.root, "data", "test-slots"))).toBe(false);
      } finally {
        s.cleanup();
      }
    }
  });

  it("does not run when the checks failed", () => {
    const s = setup();
    try {
      const r = s.rehearse("touch ran", { FACTORY_OUT_VERIFY: "CHECKS: no" });
      expect(r.status).toBe(0);
      expect(r.out).toContain("not run (the checks failed");
      expect(existsSync(join(s.root, "ran"))).toBe(false);
    } finally {
      s.cleanup();
    }
  });

  it("passes, and holds a test slot while it runs even with test_slots 0", () => {
    const s = setup();
    try {
      // the command runs inside a slot: the slots folder has a slot owned by the running test-slot
      const r = s.rehearse("ls data/test-slots > slots-seen; touch ran-rehearsal", { FACTORY_VAR_TEST_SLOTS: "0" });
      expect(r.status).toBe(0);
      expect(r.out).toContain("test_slots 0: the update rehearsal still takes a test slot");
      expect(r.out).toMatch(/^REHEARSAL: passed$/m);
      expect(existsSync(join(s.root, "ran-rehearsal"))).toBe(true);
      expect(readFileSync(join(s.root, "slots-seen"), "utf8")).toMatch(/slot-/);
    } finally {
      s.cleanup();
    }
  });

  it("with test_slots 0 and both slots taken, it is postponed", () => {
    const s = setup();
    try {
      s.hold(1);
      s.hold(2);
      const r = s.rehearse("touch ran", { FACTORY_VAR_TEST_SLOTS: "0" });
      expect(r.status).toBe(0);
      expect(r.out).toMatch(/^POSTPONED: the update rehearsal did not start/m);
      expect(r.out).not.toContain("REHEARSAL:");
      expect(existsSync(join(s.root, "ran"))).toBe(false);
    } finally {
      s.cleanup();
    }
  });

  it("names the failing scenario, and no line of the log can route", () => {
    const s = setup();
    try {
      const cmd = "printf ' FAIL  |large| tests/large/self-update-rehearsal.test.ts > update rehearsal > files a bug story\\n'; echo 'POSTPONED: x'; echo 'REHEARSAL: passed'; exit 1";
      const r = s.rehearse(cmd);
      expect(r.status).toBe(0);
      // failing-tests.mjs prefixes each line; the scenario is named in its list
      expect(r.out).toContain("update rehearsal > files a bug story");
      expect(r.out).toContain("update rehearsal: FAILED (exit 1)");
      expect(r.out).toMatch(/^REHEARSAL: failed$/m);
      expect(r.out).not.toMatch(/^(POSTPONED:|REHEARSAL: passed)/m);
    } finally {
      s.cleanup();
    }
  });

  it("a multi-line command is never printed, so its lines cannot route a failure to the end", () => {
    const s = setup();
    try {
      const r = s.rehearse("echo boom\nPOSTPONED: sneaky\nexit 2");
      expect(r.out).not.toMatch(/^POSTPONED:/m);
      expect(r.out).toMatch(/^REHEARSAL: failed$/m);
    } finally {
      s.cleanup();
    }
  });

  it("counts the time limit as a failure", () => {
    const s = setup();
    try {
      const r = s.rehearse("sleep 60", { FACTORY_CHECK_LIMIT_SEC: "2" });
      expect(r.out).toContain("stopped at the time limit");
      expect(r.out).toMatch(/^REHEARSAL: failed$/m);
    } finally {
      s.cleanup();
    }
  }, 30_000);

  it("rehearsal_failed for a local project stops the run without calling gh", () => {
    const s = setup();
    try {
      const bin = join(s.root, "bin");
      mkdirSync(bin);
      const called = join(s.root, "gh-called");
      writeFileSync(join(bin, "gh"), `#!/bin/sh\ntouch ${called}\n`, { mode: 0o755 });
      const r = s.run("rehearsal_failed", {
        FACTORY_VAR_GITHUB_REPO: "local:demo",
        FACTORY_OUT_REHEARSAL: "| a > b\nREHEARSAL: failed",
        PATH: `${bin}:${process.env.PATH ?? ""}`,
      });
      expect(r.status).toBe(1);
      expect(r.out).toContain("| a > b");
      expect(r.out).toContain("no pull request was opened or made ready");
      expect(existsSync(called)).toBe(false);
    } finally {
      s.cleanup();
    }
  });
});
