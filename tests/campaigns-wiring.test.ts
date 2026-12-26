import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { campaignMarker, type FilingDeps } from "../src/campaigns/filing.js";
import type { Campaign, CampaignRepo } from "../src/campaigns/model.js";
import { campaignsDir, readCampaign } from "../src/campaigns/store.js";
import { sweepCampaigns, type CampaignSweepDeps } from "../src/campaigns/sweep.js";
import { ConfigSchema } from "../src/config.js";
import type { RestIssue } from "../src/github.js";
import { campaignSweepDeps, getFor } from "../src/server/api-campaigns.js";
import type { ApiContext } from "../src/server/server.js";

// The production wiring of the notes (#1765): real run files, the real campaignStoryProgress and campaignSweepDeps, the real campaign
// files. Only the story transport (and the owner check) is faked. No server, no git, no child process.

const OWNER = "11111111-1111-4111-8111-111111111111";
const ID = "33333333-3333-4333-8333-333333333333";
const NOW = new Date("2030-01-01T01:00:00.000Z");
const step = (id: string, output: string) => ({ id, type: "agent", visit: 1, ok: true, output, startedAt: "2030-01-01T00:00:00.000Z", durationMs: 1, costUsd: 0 });

let base: string;
let runs: string;
let bodies: string[];
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "campaigns-wiring-"));
  runs = join(base, "runs");
  mkdirSync(runs);
  bodies = [];
  rmSync(campaignsDir(), { recursive: true, force: true });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const putRun = (id: string, issue: string, status: string, history: unknown[]): void => {
  mkdirSync(join(runs, id), { recursive: true });
  writeFileSync(join(runs, id, "run.json"), JSON.stringify({ runId: id, startedAt: "2030-01-01T00:00:00.000Z", finishedAt: "2030-01-01T00:30:00.000Z", status, totalCostUsd: 1, owner: OWNER, history, vars: { github_repo: "acme/a", issue } }));
};
const putCampaign = (repos: CampaignRepo[]): void => {
  const c: Campaign = { version: 1, id: ID, title: "Bump Node", text: "Use Node 22", owner: OWNER, workspace: "default", created: "2026-01-01T00:00:00.000Z", state: "running", dryRun: 1, parallel: 1, capUsd: 5, repos };
  mkdirSync(campaignsDir(), { recursive: true });
  writeFileSync(join(campaignsDir(), `${ID}.json`), JSON.stringify(c));
};
const repoList = (): CampaignRepo[] => [{ name: "acme/a", repoId: "id-a", filing: "filed", issue: 1 }, { name: "acme/b", repoId: "id-b" }];

const watchers = ConfigSchema.parse({ watchers: [{ id: "w-b", github_repo: "acme/b", every: "24h", label: "build-it" }] }).watchers;
// A minimal context: the real deps only read the runs folder, the watchers and the scheduler's index.
const ctx = (): ApiContext => ({ opts: { runsDir: runs }, config: () => ({ watchers }), scheduler: { whenIndexReady: async () => {} } }) as unknown as ApiContext;
const deps = (): CampaignSweepDeps => ({
  ...campaignSweepDeps(ctx(), () => false, () => {}),
  now: () => NOW,
  token: "tok-a",
  filing: (): Omit<FilingDeps, "record"> => ({
    watchers,
    asOwner: (_o, _n, fn) => fn(),
    stillOwned: () => true,
    timeoutMs: 1000,
    store: () => ({
      listAll: async () => ({ issues: [], cut: false }),
      create: async (o) => {
        bodies.push(o.body);
        const issue: RestIssue = { number: 7, state: "open", title: o.title, body: o.body, html_url: "https://github.com/acme/b/issues/7", created_at: "2030-01-01T00:00:00Z" };
        return issue;
      },
      commitCreated: async () => {},
    }),
  }),
});

type Sched = { runIndexComplete: () => boolean; briefs: () => unknown[]; queue: () => { pending: unknown[] }; isActive: () => boolean };
const withScheduler = (over: Partial<Sched> = {}): ApiContext => {
  const sch: Sched = { runIndexComplete: () => true, briefs: () => [], queue: () => ({ pending: [] }), isActive: () => false, ...over };
  return { opts: { runsDir: runs }, config: () => ({ watchers }), scheduler: { whenIndexReady: async () => {}, ...sch } } as unknown as ApiContext;
};

describe("closed before a run (#1848): the production wiring", () => {
  const has = (c: ApiContext): boolean => campaignSweepDeps(c, () => false, () => {}).storyHasRuns!("acme/a", 1);
  it("storyHasRuns is false with no run, and true for a brief, a queued job (any case) or an incomplete index", () => {
    expect(has(withScheduler())).toBe(false);
    expect(has(withScheduler({ briefs: () => [{ runId: "r1", status: "waiting", githubRepo: "acme/a", issue: "1" }] }))).toBe(true);
    expect(has(withScheduler({ queue: () => ({ pending: [{ runId: "r2", githubRepo: "Acme/A", issue: "1" }] }) }))).toBe(true);
    expect(has(withScheduler({ runIndexComplete: () => false }))).toBe(true);
    expect(has(withScheduler({ briefs: () => [{ runId: "r3", status: "done", githubRepo: "acme/a", issue: "2" }] }))).toBe(false);
  });
  it("a sweep with the real storyHasRuns ends a closed story with no run, and files the next one", async () => {
    putCampaign(repoList());
    const issueState = vi.fn(async () => "closed" as const);
    await sweepCampaigns({ ...deps(), ...campaignSweepDeps(withScheduler(), () => false, () => {}), issueState, now: () => NOW, token: "tok-a", filing: deps().filing });
    const [a, b] = readCampaign(ID)!.repos;
    expect(a).toMatchObject({ outcome: "failed", reason: "the issue was closed before a run started" });
    expect(b?.filing).toBe("filed");
    expect(issueState).toHaveBeenCalledTimes(1);
  });
  it("a queued job keeps the story: no lookup", async () => {
    putCampaign(repoList());
    const issueState = vi.fn(async () => "closed" as const);
    const sch = withScheduler({ queue: () => ({ pending: [{ runId: "r2", githubRepo: "acme/a", issue: "1" }] }) });
    await sweepCampaigns({ ...deps(), ...campaignSweepDeps(sch, () => false, () => {}), issueState, now: () => NOW, token: "tok-a", filing: deps().filing });
    expect(issueState).not.toHaveBeenCalled();
    expect(readCampaign(ID)!.repos[0]!.outcome).toBeUndefined();
  });
});

describe("campaign notes: the production wiring", () => {
  it("saves a cleaned note from the report of the run and files the next story with it", async () => {
    putRun("20300101-000000-0001", "1", "succeeded", [step("implement", "Changed /Users/me/work/a.ts and ran npm ci"), step("report", "closed #1")]);
    putCampaign(repoList());
    await sweepCampaigns(deps());
    const a = readCampaign(ID)!.repos[0]!;
    expect(a.outcome).toBe("done");
    expect(a.note?.text).toBe("Changed [path]");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("### What earlier repositories learned");
    expect(bodies[0]).toContain("> Changed [path]");
    expect(bodies[0]!.endsWith(campaignMarker(ID))).toBe(true);
  });

  it("saves no note and no section for a run without a report", async () => {
    putRun("20300101-000000-0001", "1", "failed", [step("implement", "half done")]);
    putCampaign(repoList());
    await sweepCampaigns(deps());
    const a = readCampaign(ID)!.repos[0]!;
    expect(a.outcome).toBe("failed");
    expect(a.note).toBeUndefined();
    expect(bodies[0]).not.toContain("What earlier repositories learned");
  });

  it("shows a note in the GET view only while the repository is still the owner's", () => {
    putCampaign([{ name: "acme/a", repoId: "id-a", filing: "filed", issue: 1, outcome: "done", note: { text: "learned", at: "2030-01-01T01:00:00.000Z" } }]);
    const admin = { id: OWNER, role: "admin" } as const;
    expect(getFor(admin, ID, undefined, () => true).repos[0]?.note?.text).toBe("learned");
    expect(getFor(admin, ID, undefined, () => false).repos[0]?.note).toBeUndefined();
    expect(getFor(admin, ID).repos[0]?.note).toBeUndefined();
  });
});
