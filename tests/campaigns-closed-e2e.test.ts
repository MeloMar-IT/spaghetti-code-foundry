import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addRepo } from "../src/auth/repos.js";
import { createUser } from "../src/auth/users.js";
import { CLOSED_BEFORE_RUN, sweepCampaigns, type CampaignSweepDeps } from "../src/campaigns/sweep.js";
import { readCampaign } from "../src/campaigns/store.js";
import { ConfigSchema, type WatcherConfig } from "../src/config.js";
import { campaignSweepDeps, createFor, startFor } from "../src/server/api-campaigns.js";
import type { ApiContext } from "../src/server/server.js";
import { fakeGithub } from "./helpers/fake-github.js";

// test-budget: the test itself takes about 2.5 s; the rest of the file's time is the transform of the server's import graph (the same as the other campaign files).
// The closure check (#1848) through the production chain: the real campaignSweepDeps, the owner's own sign-in (a repository with a token),
// the real GitHubStore.state and the fake gh (its GraphQL answer). Nothing is faked on the lookup path. One test: the chain, no more.

const NAMES = ["acme/r1", "acme/r2"];
const TOKEN = "github_pat_placeholder-closed-1848";
const PW = "test-password-12345";
const OK = { ownerOk: () => true };

let home: string;
let base: string;
let runs: string;
let savedHome: string | undefined;
let fake: ReturnType<typeof fakeGithub>;
beforeEach(() => {
  savedHome = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "campaigns-closed-"));
  process.env.FACTORY_HOME = home;
  base = mkdtempSync(join(tmpdir(), "campaigns-closed-runs-"));
  runs = join(base, "runs");
  mkdirSync(runs);
  fake = fakeGithub();
});
afterEach(() => {
  delete process.env.FAKE_GH_ISSUES_BY_REPO;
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
const sweepDeps = (): CampaignSweepDeps => {
  // the scheduler: an index that is complete, with no run and no queued job
  const sch = { whenIndexReady: async () => {}, runIndexComplete: () => true, briefs: () => [], queue: () => ({ pending: [] }), isActive: () => false };
  const ctx = { opts: { runsDir: runs }, config: () => ({ watchers: NAMES.map(watcher) }), scheduler: sch } as unknown as ApiContext;
  return { ...campaignSweepDeps(ctx, () => false, () => {}), filing, token: "tok-closed-1848" };
};

describe("a filed story whose issue was closed before its first run (#1848): the production chain", () => {
  it("looks the issue up with the owner's sign-in, saves failed, and the dry run reaches awaiting approval", async () => {
    const owner = await createUser({ name: "Ann", email: "ann@example.com", password: PW });
    const me = { id: owner.id, role: "user" as const };
    for (const n of NAMES) addRepo(owner.id, { url: n, method: "github-token", token: TOKEN }, OK);
    const id = createFor(me, { title: "Bump Node", text: "Use Node 22", repos: NAMES }).id;
    await startFor(me, id, { dryRun: 1 }, filing());
    const story = readCampaign(id)!.repos[0]!;
    expect(story).toMatchObject({ filing: "filed", name: "acme/r1" });
    // GitHub now answers the issue as closed; the fake gh GraphQL answer reads this list
    process.env.FAKE_GH_ISSUES_BY_REPO = JSON.stringify({ "acme/r1": [{ number: story.issue, state: "CLOSED" }] });

    await sweepCampaigns(sweepDeps());

    const after = readCampaign(id)!;
    expect(after.repos[0]).toMatchObject({ outcome: "failed", reason: CLOSED_BEFORE_RUN });
    expect(after.state).toBe("awaiting_approval");
    expect(fake.ghLog()).toContain("api graphql");
  });
});
