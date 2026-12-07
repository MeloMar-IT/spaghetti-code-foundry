import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { saveRun, type RunSummary } from "../src/engine/state.js";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { claudeBin, fakeGithub } from "./helpers/fake-github.js";

const REPO = "acme/app";
const LABELS = { working: "Factory_working", done: "Factory_done", needs_info: "Factory_needs_info", waiting: "Factory_waiting", failed: "Factory_ERROR" };
const DEAD = 999999;

describe("a story run resumed outside the service", () => {
  let gh: ReturnType<typeof fakeGithub>;
  let scheduler: Scheduler;
  const config = ConfigSchema.parse({ protected_branches: ["main"], concurrency: 2 });
  const runsDir = () => join(gh.tmp, "runs");
  beforeEach(() => {
    gh = fakeGithub();
    scheduler = new Scheduler({ runsDir: runsDir(), config: () => config, claudeBin });
    delete process.env.FAKE_GH_CLOSED_ISSUES;
    delete process.env.FAKE_GH_COMMENTS;
  });
  afterEach(() => gh.restore());

  const watcher = () => new Watcher(WatcherSchema.parse({
    id: "go", github_repo: REPO, label: "Factory_go", flow: "issue-deliver", status_labels: LABELS, remove_on_done: ["Factory_go"],
  }), { scheduler, runsDir: runsDir(), repo: gh.tmp, log: () => {} });
  const issue = (state: "OPEN" | "CLOSED", labels: string[]) => {
    const one = { number: 6, title: "issue 6", state, labels: labels.map((name) => ({ name })), body: "" };
    process.env.FAKE_GH_ISSUES = JSON.stringify(state === "OPEN" ? [one] : []);
    process.env.FAKE_GH_CLOSED_ISSUES = JSON.stringify(state === "CLOSED" ? [one] : []);
  };
  const save = (status: RunSummary["status"], o: Record<string, unknown> = {}) => {
    const runDir = join(runsDir(), "r6");
    mkdirSync(runDir, { recursive: true });
    saveRun({
      runId: "r6", flow: "issue-deliver", flowDef: { name: "issue-deliver", steps: [] }, task: "t", vars: { github_repo: REPO, issue: "6" }, repo: gh.tmp,
      status, runDir, source: "watcher go issue #6", startedAt: "2026-01-01T00:00:00.000Z", totalCostUsd: 0, history: [], state: { next: null, steps: {}, visits: {} }, ...o,
    } as unknown as RunSummary);
  };
  const edits = () => gh.ghLog().split("\n").filter((l) => l.includes("issue edit 6 "));
  const settle = async () => { await scheduler.idle(); await new Promise((r) => setTimeout(r, 300)); };

  it("running in another process: labelled working, nothing queued, no new run", async () => {
    save("running", { pid: process.ppid });
    issue("OPEN", ["Factory_go", "Factory_ERROR"]);
    const w = watcher();
    await w.tick();
    await settle();
    expect(edits().join("\n")).toContain("--add-label Factory_working");
    expect(scheduler.queue().pending).toHaveLength(0);
    expect(scheduler.list()).toHaveLength(1);
    expect(scheduler.get("r6")?.status).toBe("running");
  });

  it("then succeeded and the issue closed: done is set, working and go are removed", async () => {
    save("succeeded", { finishedAt: new Date().toISOString() });
    issue("CLOSED", ["Factory_go", "Factory_working"]);
    await watcher().tick();
    await settle();
    const e = edits().join("\n");
    expect(e).toContain("--add-label Factory_done");
    expect(e).toContain("Factory_working");
    expect(e).toContain("Factory_go");
  });

  it("then failed, the issue closed: ERROR is set and working is removed", async () => {
    save("failed", { reason: "step build failed", finishedAt: new Date().toISOString() });
    issue("CLOSED", ["Factory_go", "Factory_working"]);
    await watcher().tick();
    await settle();
    const e = edits().join("\n");
    expect(e).toContain("--add-label Factory_ERROR");
    expect(e).toContain("Factory_working");
    expect(e).not.toContain("--add-label Factory_done");
  });

  it("then stopped with questions, the issue closed: working is removed and no label is added (it comes back when reopened)", async () => {
    save("stopped", { reason: "waiting for answers", finishedAt: new Date().toISOString(), history: [{ id: "ask", kind: "shell", status: "ok", output: "QUESTIONS: 1" }] });
    issue("CLOSED", ["Factory_go", "Factory_working"]);
    await watcher().tick();
    await settle();
    const e = edits().join("\n");
    expect(e).toContain("--remove-label");
    expect(e).toContain("Factory_working");
    expect(e).not.toContain("--add-label");
  });

  it("then interrupted, the issue closed: working is removed and the queued label is not added", async () => {
    save("failed", { reason: "interrupted — resume it to continue", finishedAt: new Date().toISOString() });
    issue("CLOSED", ["Factory_go", "Factory_working"]);
    await watcher().tick();
    await settle();
    const e = edits().join("\n");
    expect(e).toContain("--remove-label");
    expect(e).toContain("Factory_working");
    expect(e).not.toContain("--add-label");
  });

  it("then succeeded and the issue still open: done is set, working and go are removed", async () => {
    save("succeeded", { finishedAt: new Date().toISOString() });
    issue("OPEN", ["Factory_go", "Factory_working"]);
    await watcher().tick();
    await settle();
    const e = edits().join("\n");
    expect(e).toContain("--add-label Factory_done");
    expect(e).toContain("--remove-label");
    expect(e).toContain("Factory_working");
    expect(e).toContain("Factory_go");
  });

  it("then failed: the error label replaces working, nothing is queued", async () => {
    save("failed", { reason: "step build failed", finishedAt: new Date().toISOString() });
    issue("OPEN", ["Factory_go", "Factory_working"]);
    await watcher().tick();
    await settle();
    expect(edits().join("\n")).toContain("--add-label Factory_ERROR");
    expect(scheduler.queue().pending).toHaveLength(0);
  });

  it("then stopped with questions: the needs-info label", async () => {
    save("stopped", { reason: "waiting for answers", finishedAt: new Date().toISOString(), history: [{ id: "ask", kind: "shell", status: "ok", output: "QUESTIONS: 1" }] });
    issue("OPEN", ["Factory_go", "Factory_working"]);
    await watcher().tick();
    await settle();
    const e = edits().join("\n");
    expect(e).toMatch(/--add-label Factory_(needs_info|ERROR)/);
    expect(e).not.toContain("--add-label Factory_working");
  });

  it("a queued resume of a run that ended elsewhere is dropped on the next check", async () => {
    scheduler.drain();
    save("failed", { reason: "boom", finishedAt: "2026-01-01T00:01:00.000Z" });
    issue("OPEN", ["Factory_go", "Factory_working"]);
    save("running", { pid: DEAD });
    const w = watcher();
    await w.tick();
    expect(scheduler.isQueued("r6")).toBe(true);

    save("succeeded", { finishedAt: new Date().toISOString() });
    issue("CLOSED", ["Factory_go", "Factory_working"]);
    await w.tick();
    await settle();
    expect(scheduler.queue().pending).toHaveLength(0);
    expect(w.status.lastActions?.some((a) => /queued resume is dropped/.test(a))).toBe(true);
    expect(edits().join("\n")).toContain("--add-label Factory_done");
  });
});
