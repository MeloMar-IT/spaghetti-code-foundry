import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addRepo } from "../src/auth/repos.js";
import { readCampaign } from "../src/campaigns/store.js";
import { sweepCampaigns, type CampaignSweepDeps } from "../src/campaigns/sweep.js";
import { ConfigSchema, type WatcherConfig } from "../src/config.js";
import { approveFor, campaignSweepDeps, createFor, startFor } from "../src/server/api-campaigns.js";
import type { ApiContext } from "../src/server/server.js";
import { fakeGithub } from "./helpers/fake-github.js";

// The campaign sweep (#1763) end to end: the real sweep deps (progress and cost from persisted run files), the real campaign files, the fake gh. No real GitHub.

const ADMIN = { id: "99999999-9999-4999-8999-999999999999", role: "admin" as const };
const NAMES = ["acme/r1", "acme/r2", "acme/r3", "acme/r4", "acme/r5"];
const OK = { ownerOk: () => true };

let home: string;
let base: string;
let runs: string;
let savedHome: string | undefined;
let fake: ReturnType<typeof fakeGithub>;
beforeEach(() => {
  savedHome = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "campaigns-sweep-"));
  process.env.FACTORY_HOME = home;
  base = mkdtempSync(join(tmpdir(), "campaigns-sweep-runs-"));
  runs = join(base, "runs");
  mkdirSync(runs);
  fake = fakeGithub();
  process.env.FAKE_GH_ISSUES_PER_REPO = "1";
});
afterEach(() => {
  fake.restore();
  if (savedHome === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
  rmSync(base, { recursive: true, force: true });
});

const watcher = (repo: string): WatcherConfig => {
  const w = ConfigSchema.parse({ watchers: [{ id: `w-${repo.replace("/", "-")}`, github_repo: "acme/app", every: "24h" }] }).watchers[0]!;
  return { ...w, github_repo: repo, label: "build-it" };
};
const filing = () => ({ watchers: NAMES.map(watcher), asOwner: <T>(_o: string, _n: string, fn: () => Promise<T>) => fn(), stillOwned: () => true, timeoutMs: 20_000 });
const posts = (): number => fake.ghLog().split("\n").filter((l) => l.includes("issues -X POST")).length;
/** The run record of a story, as the engine saves it: the sweep reads only these files. */
const runOf = (repo: string, issue: number, status: string, cost: number, id = `20260301-080000-${repo.slice(-1)}${issue}`): void => {
  mkdirSync(join(runs, id), { recursive: true });
  writeFileSync(join(runs, id, "run.json"), JSON.stringify({ runId: id, startedAt: "2026-03-01T08:00:00.000Z", status, totalCostUsd: cost, owner: ADMIN.id, vars: { github_repo: repo, issue: String(issue) } }));
};
const sweepDeps = (): CampaignSweepDeps => {
  const ctx = { opts: { runsDir: runs }, config: () => ({ watchers: NAMES.map(watcher) }), scheduler: { whenIndexReady: async () => {} } } as unknown as ApiContext;
  return { ...campaignSweepDeps(ctx, () => false, () => {}), filing, token: "tok-e2e" };
};

describe("an approved campaign over 5 repositories", () => {
  it("files the rest with at most 2 open at a time, and ends finished: one issue per repository", async () => {
    for (const n of NAMES) addRepo(ADMIN.id, n, OK);
    const made = createFor(ADMIN, { title: "Bump Node", text: "Use Node 22", repos: NAMES });
    const id = made.id;
    const started = await startFor(ADMIN, id, { dryRun: 2 }, filing());
    expect(started.state).toBe("dry_run");
    expect(posts()).toBe(2);
    const deps = sweepDeps();
    const story = (n: string) => readCampaign(id)!.repos.find((r) => r.name === n)!;
    const open = () => readCampaign(id)!.repos.filter((r) => r.filing === "pending" || (r.filing === "filed" && r.outcome === undefined)).length;

    // the dry run waits for the run files: no record, no end
    await sweepCampaigns(deps);
    expect(readCampaign(id)!.state).toBe("dry_run");
    for (const n of NAMES.slice(0, 2)) runOf(n, story(n).issue!, "succeeded", 1);
    await sweepCampaigns(deps);
    expect(readCampaign(id)).toMatchObject({ state: "awaiting_approval", stateSince: expect.any(String) });
    expect(posts()).toBe(2);

    const approved = approveFor(ADMIN, id, { parallel: 2, capUsd: 10 });
    expect(approved).toMatchObject({ state: "running", parallel: 2, capUsd: 10, approvedBy: ADMIN.id });
    for (let i = 0; i < 10 && readCampaign(id)!.state !== "finished"; i++) {
      await sweepCampaigns(deps);
      expect(open()).toBeLessThanOrEqual(2);
      // the lowest open story is done now
      const next = readCampaign(id)!.repos.find((r) => r.filing === "filed" && r.outcome === undefined);
      if (next) runOf(next.name, next.issue!, "succeeded", 1);
    }
    await sweepCampaigns(deps);
    const last = readCampaign(id)!;
    expect(last.state).toBe("finished");
    expect(last.repos.map((r) => r.filing)).toEqual(["filed", "filed", "filed", "filed", "filed"]);
    expect(posts()).toBe(5);
    expect(fake.createdBodies()).toHaveLength(5);
    expect(new Set(last.repos.map((r) => r.url)).size).toBe(5);
  });

  it("stops filing when the cost of its stories reaches the cap, and goes on after a higher cap", async () => {
    for (const n of NAMES.slice(0, 3)) addRepo(ADMIN.id, n, OK);
    const id = createFor(ADMIN, { title: "Bump Node", text: "Use Node 22", repos: NAMES.slice(0, 3) }).id;
    await startFor(ADMIN, id, { dryRun: 1 }, filing());
    const first = readCampaign(id)!.repos[0]!;
    expect(posts()).toBe(1);
    // the dry-run story ended, and its runs cost 10 in all
    runOf(first.name, first.issue!, "succeeded", 6);
    runOf(first.name, first.issue!, "succeeded", 4, "20260302-080000-retry");
    const deps = sweepDeps();
    await sweepCampaigns(deps);
    expect(readCampaign(id)!.state).toBe("awaiting_approval");
    approveFor(ADMIN, id, { parallel: 2, capUsd: 10 });
    await sweepCampaigns(deps);
    expect(readCampaign(id)!.state).toBe("cap_reached");
    expect(posts()).toBe(1);
    approveFor(ADMIN, id, { capUsd: 20 });
    await sweepCampaigns(deps);
    expect(readCampaign(id)!.state).toBe("running");
    expect(posts()).toBe(3);
  });

  it("a dry-run filing recorded failed whose story exists (the answer was lost) is found by its marker, kept open, and blocks the approval until it ends", async () => {
    for (const n of NAMES.slice(0, 2)) addRepo(ADMIN.id, n, OK);
    const id = createFor(ADMIN, { title: "Bump Node", text: "Use Node 22", repos: NAMES.slice(0, 2) }).id;
    // the start made the story at GitHub, lost the answer, and saved `failed` (the dry run's own record, no lookup after it)
    process.env.FAKE_GH_FAIL_CREATE_AT = "1";
    const started = await startFor(ADMIN, id, { dryRun: 1 }, filing());
    delete process.env.FAKE_GH_FAIL_CREATE_AT;
    expect(started.repos[0]).toMatchObject({ filing: "failed" });
    const before = posts();
    fake.setBugIssues([{ number: 41, state: "open", state_reason: null, title: "Bump Node", body: `Use Node 22\n\n<!-- claude-factory campaign=${id} -->`, labels: [{ name: "build-it" }], html_url: "https://github.com/acme/r1/issues/41", created_at: "2026-01-01T00:00:00Z", closed_at: null }]);
    const deps = sweepDeps();
    await sweepCampaigns(deps);
    // found: filed, and open (no run record yet), so the dry run does not end
    expect(readCampaign(id)).toMatchObject({ state: "dry_run" });
    expect(readCampaign(id)!.repos[0]).toMatchObject({ filing: "filed", issue: 41 });
    expect(posts()).toBe(before);
    runOf("acme/r1", 41, "succeeded", 1);
    await sweepCampaigns(deps);
    expect(readCampaign(id)!.state).toBe("awaiting_approval");
  });
});
