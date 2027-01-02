// The chain of #1794 with the real stores: the hooks write the delivery history (deploys, a check, a rollback) and `measureRepo`
// reads it back, together with the stored check records. No server and no child process; git is not asked (there are no stories).
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { withAuthLock } from "../src/auth/store.js";
import { recordDeployLocked, recordRollbackLocked } from "../src/environments/delivery-history.js";
import { deploysPath, type DeployRecord } from "../src/environments/deploy-store.js";
import { checkBudget } from "../src/environments/deployed.js";
import { saveCheckLocked, type CheckRecord } from "../src/environments/smoke-store.js";
import { measureRepo } from "../src/server/api-delivery-measures.js";

const REPO = "acme/app";
const ENV = "production";
const SHA = "a".repeat(40);
const NOW = Date.parse("2030-02-01T00:00:00Z");
const DAY = 86_400_000;
const HOUR = 3_600_000;
const MIN = 60_000;
const at = (ms: number): string => new Date(ms).toISOString();

let home: string;
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.FACTORY_HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "delivery-chain-")));
  process.env.FACTORY_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

const deploy = (startedAt: number): DeployRecord => ({
  id: randomUUID(), environment: ENV, githubEnvironment: "Production", workflow: "deploy.yml", workflowRef: "main", ref: "main", commit: SHA,
  by: randomUUID(), startedAt: at(startedAt), state: "succeeded",
});
const check = (sourceId: string, state: CheckRecord["state"], when: number): CheckRecord => ({
  id: randomUUID(), source: "deploy", sourceId, environment: ENV, githubEnvironment: "Production", commit: SHA, by: randomUUID(),
  createdAt: at(when), checkedAt: at(when), state, paths: [{ path: "/", url: "https://example.invalid/", status: 200, ms: 5 }], skipped: 0,
});

it("measures a deploy, a failed check, a rollback and a passing check from the stored records", async () => {
  const d1 = deploy(NOW - 3 * DAY);
  const d2 = deploy(NOW - 2 * DAY);
  const d3 = deploy(NOW - 2 * DAY + 2 * HOUR);
  withAuthLock(() => {
    // each deploy is final ten minutes after it started: the event time is the completion, not the dispatch
    for (const d of [d1, d2, d3]) recordDeployLocked(REPO, d, Date.parse(d.startedAt) + 10 * MIN);
    saveCheckLocked(REPO, ENV, check(d2.id, "failed", NOW - 2 * DAY + HOUR));
    recordRollbackLocked(REPO, ENV, { deployId: d2.id, rollbackDeployId: d3.id, at: at(NOW - 2 * DAY + 2 * HOUR) });
    saveCheckLocked(REPO, ENV, check(d3.id, "passed", NOW - 2 * DAY + 3 * HOUR));
  });
  const budget = checkBudget(5000);
  try {
    const r = await measureRepo({ owner: undefined, name: REPO, environment: ENV, days: 30, briefs: [], slimOf: () => undefined, now: NOW, budget });
    expect(r.repo).toBe(REPO);
    expect(r.environment).toBe(ENV);
    expect(r.measures.deploys).toBe(3);
    expect(r.measures.enough).toBe(true);
    expect(r.measures.deployFrequency).toEqual({ perDay: 0.1, count: 3 });
    expect(r.measures.changeFailureRate.failed).toBe(1);
    expect(r.measures.changeFailureRate.count).toBe(3);
    // the failed check of d2 at +1h; the rollback deploy d3 completed at +2h10m (dispatch +2h, ten minutes), which ends the episode
    expect(r.measures.timeToRestore).toEqual({ medianMs: HOUR + 10 * MIN, count: 1, open: 0 });
    expect(r.measures.leadTime.count).toBe(0);
    // the answer holds fixed sentences only: no account id and no commit
    expect(JSON.stringify(r)).not.toContain(SHA);
    expect(JSON.stringify(r)).not.toContain(d1.by);
  } finally {
    budget.stop();
  }
});

it("counts a rollback whose first reservation failed after its link was written, once the retry is saved", async () => {
  // the first attempt wrote its link for a deploy that was never saved; the retry is a new deploy and gets its own link
  const failed = deploy(NOW - 3 * DAY);
  const abandoned = randomUUID();
  const retry = deploy(NOW - 2 * DAY + 2 * HOUR);
  withAuthLock(() => {
    recordDeployLocked(REPO, failed, Date.parse(failed.startedAt) + 10 * MIN);
    saveCheckLocked(REPO, ENV, check(failed.id, "failed", NOW - 3 * DAY + HOUR));
    recordRollbackLocked(REPO, ENV, { deployId: failed.id, rollbackDeployId: abandoned, at: at(NOW - 3 * DAY + 2 * HOUR) });
    recordRollbackLocked(REPO, ENV, { deployId: failed.id, rollbackDeployId: retry.id, at: at(NOW - 2 * DAY + 2 * HOUR) });
    recordDeployLocked(REPO, retry, Date.parse(retry.startedAt) + 10 * MIN);
  });
  const budget = checkBudget(5000);
  try {
    const r = await measureRepo({ owner: undefined, name: REPO, environment: ENV, days: 30, briefs: [], slimOf: () => undefined, now: NOW, budget });
    // the retry's completion ends the episode that the failed check opened
    expect(r.measures.timeToRestore).toEqual({ medianMs: DAY + HOUR + 10 * MIN, count: 1, open: 0 });
    expect(r.measures.changeFailureRate).toEqual({ value: 0.5, failed: 1, count: 2 });
  } finally {
    budget.stop();
  }
});

it("says that a deploy known only from deploys.json has no recorded completion time", async () => {
  // the fallback path: no history file, only the newest record of deploys.json (the start time stands in for the completion)
  const only = deploy(NOW - DAY);
  writeFileSync(deploysPath(), JSON.stringify({ version: 1, repos: { [REPO]: { [ENV]: only } } }));
  const budget = checkBudget(5000);
  try {
    const r = await measureRepo({ owner: undefined, name: REPO, environment: ENV, days: 30, briefs: [], slimOf: () => undefined, now: NOW, budget });
    expect(r.measures.deploys).toBe(1);
    expect(r.measures.approximate).toBe(1);
    expect(r.leftOut).toContain("1 deploy has no recorded completion time; the start time is used for it.");
  } finally {
    budget.stop();
  }
});
