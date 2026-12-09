import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema, WatcherSchema } from "../src/config.js";
import { setLevel } from "../src/governance/autonomy-store.js";
import { noteSeenClosed } from "../src/queue/closed-seen.js";
import { rmSync } from "node:fs";
import { Scheduler } from "../src/queue/scheduler.js";
import { Watcher } from "../src/queue/watcher.js";
import { claudeBin, fakeGithub, oldFlowFor } from "./helpers/fake-github.js";
import { connectRepo, refusedRun } from "./helpers/refused-run.js";

// An issue watcher after a refusal (#922): no new story, the stories wait for the decision, then they go on.

let gh: ReturnType<typeof fakeGithub>;
let submit: ReturnType<typeof vi.spyOn>;
let watcher: Watcher;
let savedHome: string | undefined;
let repoId: string;

beforeEach(() => {
  savedHome = process.env.FACTORY_HOME;
  gh = fakeGithub();
  process.env.FACTORY_HOME = join(gh.tmp, "home");
  mkdirSync(process.env.FACTORY_HOME, { recursive: true });
  process.env.FAKE_GH_LABEL_FILTER = "1";
  process.env.FAKE_GH_ISSUES = JSON.stringify([
    { number: 4, title: "issue 4", state: "OPEN", labels: [{ name: "claude-factory" }, { name: "factory:failed" }] },
    { number: 5, title: "issue 5", state: "OPEN", labels: [{ name: "claude-factory" }] },
  ]);
  repoId = connectRepo("guarded-write");
  const flow = oldFlowFor({});
  const runsDir = join(gh.tmp, "runs");
  refusedRun(runsDir, "r1", {
    flow, flowDef: { name: flow, steps: [{ id: "push" }] }, vars: { github_repo: "acme/app", issue: "4" }, repo: gh.tmp, workdir: gh.tmp,
    refused: { kind: "autonomy", action: "push", step: "push", visit: 1, at: "2026-01-01T00:00:00.000Z" },
  });
  const config = ConfigSchema.parse({ concurrency: 2 });
  const scheduler = new Scheduler({ runsDir, config: () => config, claudeBin });
  submit = vi.spyOn(scheduler, "submit").mockReturnValue("queued-1");
  vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
  watcher = new Watcher(WatcherSchema.parse({ id: "w", github_repo: "acme/app", vars: {}, flow, status_comment: false, max_per_tick: 2 }), {
    scheduler, runsDir, repo: gh.tmp, log: () => undefined,
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.FAKE_GH_LABEL_FILTER;
  delete process.env.FAKE_GH_ISSUES;
  if (savedHome === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = savedHome;
  gh.restore();
});

const holds = () => Object.fromEntries((watcher.status.holds ?? []).map((h) => [h.issue, h.next]));

describe("an issue watcher and a refusal", () => {
  it("holds both stories for the decision, and resumes the refused one after the raise", async () => {
    await watcher.tick();
    expect(submit).not.toHaveBeenCalled();
    expect(holds()[4]).toMatchObject({ kind: "decision", where: { url: "#/your-turn" } });
    expect(holds()[5]).toMatchObject({ kind: "decision", where: { url: "#/your-turn" } });
    setLevel("repos", repoId, "delivery-handoff", "system:admin");
    await watcher.tick();
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ kind: "resume", runId: "r1", from: "push" }), expect.anything());
    expect(gh.ghLog()).toContain("--add-label factory:");
  });

  it("a close during the held label write of a lifted refusal with no workspace starts no new run (#1261)", async () => {
    const runsDir = join(gh.tmp, "runs");
    const flow = oldFlowFor({});
    refusedRun(runsDir, "r1", {
      flow, flowDef: { name: flow, steps: [{ id: "push" }] }, vars: { github_repo: "acme/app", issue: "4" }, repo: gh.tmp, workdir: join(gh.tmp, "gone"),
      refused: { kind: "autonomy", action: "push", step: "push", visit: 1, at: "2026-01-01T00:00:00.000Z" },
    });
    setLevel("repos", repoId, "delivery-handoff", "system:admin");
    const hold = join(gh.tmp, "hold");
    writeFileSync(hold, "");
    process.env.FAKE_GH_HOLD = hold;
    process.env.FAKE_GH_HOLD_ON = "--add-label factory:waiting";
    const tick = watcher.tick();
    try {
      await vi.waitFor(() => expect(gh.ghLog()).toContain("--add-label factory:waiting"), { timeout: 15_000 });
      noteSeenClosed("acme/app", 4); // closed while the label write waits on GitHub
    } finally {
      rmSync(hold, { force: true });
      delete process.env.FAKE_GH_HOLD;
      delete process.env.FAKE_GH_HOLD_ON;
      await tick;
    }
    // #5 is another issue of this fixture and may start; #4 must not get a resume or a new run.
    const started = submit.mock.calls.map((c) => c[0] as { kind?: string; resumeOf?: string; vars?: { issue?: string } });
    expect(started.filter((c) => c.kind === "resume" || c.vars?.issue === "4")).toEqual([]);
    expect(watcher.status.lastActions.join("\n")).toContain("#4 was closed meanwhile → run r1 is not resumed");
  });

  it("neither holds nor resumes when the levels cannot be read", async () => {
    writeFileSync(join(process.env.FACTORY_HOME!, "autonomy.json"), "{ broken");
    await watcher.tick();
    expect(holds()[4]).toMatchObject({ kind: "failed" });
    expect(submit).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "resume" }), expect.anything());
  });
});
