import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { ConfigSchema } from "../src/config.js";
import { runFlow } from "../src/engine/runner.js";
import { liveLogFile } from "../src/engine/state.js";
import { loadFlow, parseFlow } from "../src/flow/load.js";
import { cleanupStory, story } from "./helpers/risky-story.js";

// The real finish_back step, driven by the engine (#2086): its outage retries (it has an on_failure handler) do not count as new
// repairs, and the merge stays open until resolve_back has resolved it. Only the agent steps around it are stubs.
// A file named 503.txt is unresolved in the repository, so the step's output ("still unresolved: 503.txt") looks like an outage.
afterAll(() => cleanupStory());

let savedRetry: string | undefined;
beforeEach(() => {
  savedRetry = process.env.FACTORY_TRANSIENT_RETRY_MS;
  process.env.FACTORY_TRANSIENT_RETRY_MS = "10,10";
});
afterEach(() => {
  if (savedRetry === undefined) delete process.env.FACTORY_TRANSIENT_RETRY_MS;
  else process.env.FACTORY_TRANSIENT_RETRY_MS = savedRetry;
});

type Story = ReturnType<typeof story>;
const real = loadFlow("issue-gitflow", process.cwd()).flow.steps.find((s) => s.id === "finish_back")!;

/** develop is left in the merge of the feature branch, with 503.txt unresolved. */
function unresolved(st: Story): void {
  st.write("503.txt", "feature\n");
  st.commit("feature side");
  st.git("checkout", "-q", "develop");
  st.write("503.txt", "develop\n");
  st.commit("develop side");
  st.git("merge", "-q", "--no-ff", "-m", "Merge #6", "feature/6-x");
}

/** merge_back → resolve_back (the stub) → the real finish_back → hotfix_done / merged_back_scan_gate. */
function flowWith(resolveRun: string) {
  return parseFlow(stringify({
    name: "finish-back-engine",
    workspace: "inplace",
    steps: [
      { id: "merge_back", type: "shell", run: "echo merged", on_success: "resolve_back" },
      { id: "resolve_back", type: "shell", jump_only: true, run: resolveRun, on_success: "finish_back" },
      real,
      { id: "hotfix_done", type: "shell", jump_only: true, run: "echo hotfix done", on_success: "end" },
      { id: "merged_back_scan_gate", type: "shell", jump_only: true, run: "echo scanned", on_success: "end" },
    ],
  }));
}

const drive = (st: Story, resolveRun: string) =>
  runFlow(flowWith(resolveRun), {
    task: "t", repo: st.dir, runsDir: join(st.runDir, "..", "engine-runs"),
    config: ConfigSchema.parse({ isolate_agents: false, protected_branches: [] }),
    vars: { develop_branch: "develop", main_branch: "main" },
  });

const records = (s: { history: { id: string; ok: boolean }[] }, id: string) => s.history.filter((r) => r.id === id).map((r) => r.ok);
const mergeHead = (st: Story) => st.git("rev-parse", "-q", "--verify", "MERGE_HEAD");
const retryLines = (log: string) => log.split("\n").filter((l) => l.includes("↻ finish_back:"));

describe("finish_back driven by the engine", () => {
  it("outage retries count one repair and keep the merge until it is resolved", async () => {
    const st = story();
    unresolved(st);
    // the second visit of resolve_back (the handler, after the retries) saves what it finds, then resolves the file
    const resolve = [
      'd="{{run.dir}}"; n=$(cat "$d/rb-n" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$d/rb-n"',
      'if [ "$n" -ge 2 ]; then',
      '  cat "$d/back-repairs" > "$d/saved-count"',
      '  if git rev-parse -q --verify MERGE_HEAD >/dev/null; then echo pending > "$d/saved-merge"; else echo gone > "$d/saved-merge"; fi',
      "  echo resolved > 503.txt; git add 503.txt",
      "fi",
    ].join("\n");
    const s = await drive(st, resolve);
    expect(s.status).toBe("succeeded");
    expect(records(s, "finish_back")).toEqual([false, false, false, true]);
    expect(records(s, "resolve_back")).toHaveLength(2);
    expect(readFileSync(join(s.runDir, "saved-count"), "utf8")).toMatch(/^1 /);
    expect(readFileSync(join(s.runDir, "saved-merge"), "utf8").trim()).toBe("pending");
    const log = readFileSync(liveLogFile(s.runDir), "utf8");
    expect(retryLines(log)).toHaveLength(2);
    expect(log).toContain("no retry left");
    expect(st.git("rev-list", "--parents", "-n", "1", "HEAD").split(" ")).toHaveLength(3);
    expect(existsSync(join(s.runDir, "develop-behind"))).toBe(false);
    expect(records(s, "hotfix_done")).toHaveLength(0);
  });

  it("a second real repair still gives up develop", async () => {
    const st = story();
    unresolved(st);
    const s = await drive(st, "true");
    expect(records(s, "finish_back")).toEqual([false, false, false, true]);
    expect(records(s, "hotfix_done")).toEqual([true]);
    expect(existsSync(join(s.runDir, "develop-behind"))).toBe(true);
    expect(mergeHead(st)).toBe("");
    expect(st.git("diff", "--name-only", "--diff-filter=U")).toBe("");
    expect(retryLines(readFileSync(liveLogFile(s.runDir), "utf8"))).toHaveLength(2);
  });
});
