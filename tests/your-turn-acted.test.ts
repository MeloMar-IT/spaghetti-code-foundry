// The records behind "acted on GitHub" (#1679), on a stub context.
import { describe, expect, it } from "vitest";
import { nextStep } from "../src/next-step.js";
import { turnFor } from "../src/server/your-turn.js";
import { cfg, hold, issuesWatcher, NOW, REPO, run, scenarioCtx, track, type World } from "./helpers/scenarios.js";

const config = cfg([issuesWatcher]);
const failed = run("r7", { vars: { github_repo: REPO, issue: "7" } });
const items = (w: World) => {
  return turnFor(scenarioCtx(w), NOW).all.filter((i) => i.next.issue === 7 || i.next.runId === "r7");
};

describe("records of a story acted on outside the Foundry", () => {
  it("lists neither the issue nor the failed run of a story that is done by a hand merge", () => {
    const done = hold(nextStep("done", { repo: REPO, issue: 7, title: "T7", runId: "r7" }, { watched: true }));
    const tracked = [track(config, [done], [{ issue: 7, title: "T7", runId: "r7" }])];
    expect(items({ config, runs: [failed], tracked })).toEqual([]);
  });

  it("lists a closed issue only while its run is busy", () => {
    const closed = hold(nextStep("closed_elsewhere", { repo: REPO, issue: 7, title: "T7", runId: "r7" }, { watched: true }));
    const tracked = [track(config, [closed], [])];
    expect(items({ config, runs: [failed], tracked, active: ["r7"] }).map((i) => i.next.kind)).toEqual(["closed_elsewhere"]);
    expect(items({ config, runs: [failed], tracked }).map((i) => i.next.kind)).not.toContain("closed_elsewhere");
  });
});
