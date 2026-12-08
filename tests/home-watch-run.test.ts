import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { parseEvidenceEventLine } from "../src/evidence/parse.js";
import { parseFlow } from "../src/flow/load.js";
import { homeNotices, NOT_FINISHED_LINE, readHomeChanges } from "../src/test-home.js";

// The home folder check in real runs, started with runFlow() as the command line does. No agent, no server.
const config = ConfigSchema.parse({ protected_branches: [] });
const TOOL = 'node "$FACTORY_TOOLS/home-watch.mjs"';

describe("the home folder check in a run", () => {
  let tmp: string, repo: string, runsDir: string, home: string;
  let saved: string | undefined;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "home-watch-run-"));
    repo = join(tmp, "repo");
    runsDir = join(tmp, "runs");
    home = join(tmp, "home");
    mkdirSync(repo);
    mkdirSync(home);
    saved = process.env.SCF_WATCH_HOME;
    process.env.SCF_WATCH_HOME = home;
  });
  afterEach(() => {
    process.env.SCF_WATCH_HOME = saved;
    rmSync(tmp, { recursive: true, force: true });
  });

  const start = (yaml: string, vars: Record<string, string> = {}) => runFlow(parseFlow(yaml), { task: "t", repo, runsDir, config, vars, source: "cli" });
  const events = (runDir: string) => readFileSync(join(runDir, "evidence.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => parseEvidenceEventLine(l));
  const artifactsOf = (runDir: string, id: string) => {
    for (const e of events(runDir)) if ((e.type === "step.completed" || e.type === "step.failed") && e.step.id === id) return e.artifacts;
    return [];
  };

  const flow = (test: string, extra = "", after = "") => `
name: probe
workspace: inplace
steps:
  - id: verify
    type: shell
    run: |
      ${TOOL} before "{{run.dir}}"
      ${test}
      ${TOOL} after "{{run.dir}}"
      ${after}
${extra}
  - {id: later, type: shell, run: "echo later"}
`;

  it("names the report in the evidence of the step that wrote it, and of no later step", async () => {
    // A report dated in the future is newer than the start of every later step, as one is on a fast machine for a step
    // that starts within milliseconds: those steps must still not name it.
    const future = 'touch -m -t 209901010000 "{{run.dir}}/home-changes.json"';
    const s = await start(flow('touch "$FACTORY_WATCH_HOME/.made-by-tests"', "  - {id: follow, type: shell, run: \"echo follow\"}", future), { github_repo: "acme/evidence" });
    expect(s.status).toBe("succeeded");
    expect(s.history[0]!.output).toContain("home-watch: new in the home folder: ~/.made-by-tests");
    expect(artifactsOf(s.runDir, "verify")).toContainEqual(expect.objectContaining({ kind: "test-report", path: "home-changes.json", required: false }));
    for (const id of ["follow", "later"]) expect(artifactsOf(s.runDir, id).map((a) => a.path)).not.toContain("home-changes.json");
  });

  it("names no report when there is none", async () => {
    const s = await start("name: none\nworkspace: inplace\nsteps:\n  - {id: verify, type: shell, run: \"echo hi\"}\n");
    expect(artifactsOf(s.runDir, "verify").map((a) => a.kind)).toEqual(["log"]);
  });

  it("gives a notice after three runs in a row that were started directly", async () => {
    for (let i = 0; i < 3; i++) await start(flow(`echo x > "$FACTORY_WATCH_HOME/.probe-${i}"`), { github_repo: "acme/direct" });
    expect(homeNotices().find((n) => n.repo === "acme/direct")).toMatchObject({ runs: 3, changes: expect.arrayContaining([expect.objectContaining({ path: "~/.probe-2" })]) });
    await start(flow("true"), { github_repo: "acme/direct" });
    expect(homeNotices().map((n) => n.repo)).not.toContain("acme/direct");
  });

  it("says in the log of a step that ran out of time that nothing was checked", async () => {
    const s = await start(`
name: slow
workspace: inplace
steps:
  - id: test
    type: shell
    timeout_sec: 3
    run: |
      ${TOOL} before "{{run.dir}}"
      sleep 30
      ${TOOL} after "{{run.dir}}"
`);
    expect(s.status).toBe("failed");
    expect(readFileSync(s.history[0]!.logFile, "utf8")).toContain(NOT_FINISHED_LINE);
    expect(readHomeChanges(s.runDir)).toMatchObject({ checks: 1, incomplete: 1 });
  });

  it("says the same for a step that was cancelled", async () => {
    const stop = new AbortController();
    const runId = "cancel-me";
    // cancel as soon as the snapshot is there
    const poll = setInterval(() => {
      if (existsSync(join(runsDir, runId, "home-before.json"))) stop.abort();
    }, 20);
    try {
      const s = await runFlow(parseFlow(`
name: cancelled
workspace: inplace
steps:
  - id: test
    type: shell
    run: |
      ${TOOL} before "{{run.dir}}"
      sleep 30
`), { task: "t", repo, runsDir, runId, config, signal: stop.signal, source: "cli" });
      expect(s.status).toBe("cancelled");
      expect(readFileSync(s.history[0]!.logFile, "utf8")).toContain(NOT_FINISHED_LINE);
    } finally {
      clearInterval(poll);
    }
  });
});
