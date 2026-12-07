import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { addRepo } from "../../src/auth/repos.js";
import { saveRun, type RunSummary } from "../../src/engine/state.js";
import type { AutonomyLevel } from "../../src/governance/autonomy.js";
import { setLevel } from "../../src/governance/autonomy-store.js";

/** Connects acme/app at a level (in the test's data folder) and returns its id. */
export function connectRepo(level: AutonomyLevel): string {
  const id = addRepo(randomUUID(), "https://github.com/acme/app", { ownerOk: () => true }).id;
  setLevel("repos", id, level, "system:connect");
  return id;
}

/** A run that autonomy refused, as the engine leaves it. */
export function refusedRun(runsDir: string, runId: string, over: Record<string, unknown> = {}): RunSummary {
  const runDir = join(runsDir, runId);
  mkdirSync(runDir, { recursive: true });
  const at = new Date(Date.now() - 86_400_000).toISOString();
  const run = {
    runId, flow: "release-daily", flowDef: { name: "release-daily", steps: [{ id: "release_pr" }] }, task: "release", vars: { github_repo: "acme/app" },
    repo: runsDir, runDir, status: "failed", reason: "refused", startedAt: at, finishedAt: at, totalCostUsd: 0, history: [],
    state: { next: "release_pr", steps: {}, visits: {} },
    refused: { kind: "autonomy", action: "pull-request", step: "release_pr", visit: 1, at }, ...over,
  } as unknown as RunSummary;
  saveRun(run);
  return run;
}
