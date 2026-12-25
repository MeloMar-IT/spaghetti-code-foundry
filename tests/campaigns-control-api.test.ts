import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addRepo } from "../src/auth/repos.js";
import { ConfigSchema, type WatcherConfig } from "../src/config.js";
import { reconcileEnded, type ControlDeps } from "../src/campaigns/control.js";
import { beginAttempt, claimLease, markCleaned, moveCampaign, readCampaign, recordFiling, setCampaignState } from "../src/campaigns/store.js";
import { needsCleanup, sweepCampaigns } from "../src/campaigns/sweep.js";
import { createFor, startFor } from "../src/server/api-campaigns.js";
import { takeBackFor, type TakeBackDone, type TakeBackPreview } from "../src/server/api-campaign-control.js";
import { PublishGrants } from "../src/repos/publish-grants.js";
import { fakeGithub } from "./helpers/fake-github.js";

// The take-back (#1766) through the production chain: the real store (`gh` calls), the real campaign files and the real grants. Only
// `gh` is faked (tests/fixtures/fake-gh.sh) and the scheduler's run list is a narrow stub. One case, one fake: it takes a few seconds.

const ADMIN = { id: "99999999-9999-4999-8999-999999999999", role: "admin" as const };
const NAMES = ["acme/r1", "acme/r2"];
const OK = { ownerOk: () => true };

let home: string;
let savedHome: string | undefined;
let fake: ReturnType<typeof fakeGithub>;
beforeEach(() => {
  savedHome = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "campaigns-control-api-"));
  process.env.FACTORY_HOME = home;
  fake = fakeGithub();
  process.env.FAKE_GH_ISSUES_PER_REPO = "1";
  // comments of a story and of a pull request are answered from the comments the fake logged
  process.env.FAKE_GH_COMMENTS_FROM_LOG = "1";
});
afterEach(() => {
  fake.restore();
  if (savedHome === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

const watcher = (repo: string): WatcherConfig => {
  const w = ConfigSchema.parse({ watchers: [{ id: `w-${repo.replace("/", "-")}`, github_repo: "acme/app", every: "24h" }] }).watchers[0]!;
  return { ...w, github_repo: repo, label: "build-it" };
};
const filing = () => ({ watchers: NAMES.map(watcher), asOwner: <T>(_o: string, _n: string, fn: () => Promise<T>) => fn(), stillOwned: () => true, timeoutMs: 20_000 });

describe("take-back through the fake gh", () => {
  it("closes the open story and its open pull request with comments, lists the merged one, and a repeat writes nothing new", async () => {
    for (const n of NAMES) addRepo(ADMIN.id, n, OK);
    const id = createFor(ADMIN, { title: "Bump Node", text: "Use Node 22", repos: NAMES }).id;
    await startFor(ADMIN, id, { dryRun: 2 }, filing());
    const [r1, r2] = readCampaign(id)!.repos;
    const open = { number: r1!.issue!, title: "t", body: `Use Node 22\n\n<!-- claude-factory campaign=${id} -->`, labels: [{ name: "build-it" }], state: "open" as const, state_reason: null, html_url: `https://github.com/acme/r1/issues/${r1!.issue}`, created_at: "2026-01-01T00:00:00Z", closed_at: null };
    const doneStory = { ...open, number: r2!.issue!, html_url: `https://github.com/acme/r2/issues/${r2!.issue}`, state: "closed" as const, state_reason: "completed", closed_at: "2026-01-02T00:00:00Z" };
    fake.setBugIssues([open, doneStory]);
    // story of acme/r1: open pull request 7 with a waiting run; story of acme/r2: merged pull request 8
    fake.setPulls([{ number: 7, state: "open" }, { number: 8, state: "closed", merged: true }]);
    // the scheduler's run list is the stub: run-a waits for the story of acme/r1, and a cancel makes it cancelled
    const status = new Map([["run-a", "waiting"]]);
    const cancelled: string[] = [];
    const deps: ControlDeps = {
      filing: filing(),
      runs: (name) =>
        name === "acme/r1"
          ? { started: true, cancel: ["run-a"], running: [], pullRequests: [{ number: 7, url: "https://github.com/acme/r1/pull/7" }] }
          : { started: true, cancel: [], running: [], pullRequests: [{ number: 8, url: "https://github.com/acme/r2/pull/8" }] },
      cancel: (runId) => {
        cancelled.push(runId);
        status.set(runId, "cancelled");
        return true;
      },
      runStatus: (runId) => (status.has(runId) ? { status: status.get(runId)!, active: false } : undefined),
    };
    const grants = new PublishGrants();

    const preview = (await takeBackFor(ADMIN, id, { dryRun: true }, deps, grants, undefined)) as TakeBackPreview;
    expect(preview.confirm.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(fake.ghLog()).not.toMatch(/-X PATCH|--- comment on|pr close/);

    const done = (await takeBackFor(ADMIN, id, { confirm: preview.confirm.token }, deps, grants, undefined)) as TakeBackDone;
    expect(done.campaign.state).toBe("taken_back");
    expect(done.merged).toEqual(["https://github.com/acme/r2/pull/8"]);
    expect(done.stories.find((s) => s.name === "acme/r1")).toMatchObject({ story: "closed", cancelled: ["run-a"] });
    expect(done.stories.find((s) => s.name === "acme/r2")).toMatchObject({ story: "was_closed" });
    // the open story: closed as not planned, with one take-back comment (the marker is in it)
    expect(fake.closedIssues()).toEqual([expect.objectContaining({ issue: r1!.issue, state: "closed", state_reason: "not_planned" })]);
    expect(fake.comments().filter((c) => c.issue === r1!.issue)).toHaveLength(1);
    // the open pull request: commented once and closed; the closed and merged ones are not touched
    expect(fake.comments().filter((c) => c.issue === 7)).toHaveLength(1);
    expect(fake.ghLog()).toContain("pr close 7");
    expect(fake.ghLog()).not.toMatch(/pr close 8/);
    expect(cancelled).toEqual(["run-a"]);

    // a repeat (a new preview and confirm) writes no new close, comment or pull request close: GitHub now says they are closed
    fake.setBugIssues([{ ...open, state: "closed", state_reason: "not_planned", closed_at: "2026-01-03T00:00:00Z" }, doneStory]);
    fake.setPulls([{ number: 7, state: "closed" }, { number: 8, state: "closed", merged: true }]);
    const before = fake.ghLog();
    const again = (await takeBackFor(ADMIN, id, { dryRun: true }, deps, grants, undefined)) as TakeBackPreview;
    await takeBackFor(ADMIN, id, { confirm: again.confirm.token }, deps, grants, undefined);
    expect(fake.ghLog().slice(before.length)).not.toMatch(/-X PATCH|--- comment on|pr close/);
  });

  it("closes a story that a create made after the take-back, found by the cleanup of the sweep (real store, fake gh)", async () => {
    for (const n of NAMES) addRepo(ADMIN.id, n, OK);
    const id = createFor(ADMIN, { title: "Bump Node", text: "Use Node 22", repos: NAMES }).id;
    await startFor(ADMIN, id, { dryRun: 1 }, filing());
    expect(moveCampaign(id, "dry_run", "running")).toBeDefined();
    // the sweep began the attempt for acme/r2 (`pending`), then the owner took the campaign back before its create finished
    const now = new Date();
    expect(claimLease(id, "tok", now)).toBe(true);
    expect(beginAttempt(id, readCampaign(id)!.repos[1]!.repoId, "tok", now)).toBe(true);
    expect(setCampaignState(id, { from: ["running"], to: "taken_back" }, () => true)).toMatchObject({ ok: true });
    // the create finished late: the story is at GitHub, open, with the trigger label
    fake.setBugIssues([{ number: 55, title: "Bump Node", body: `Use Node 22\n\n<!-- claude-factory campaign=${id} -->`, labels: [{ name: "build-it" }], state: "open", state_reason: null, html_url: "https://github.com/acme/r2/issues/55", created_at: "2026-01-01T00:00:00Z", closed_at: null }]);
    const deps: ControlDeps = { filing: filing(), runs: () => ({ started: false, cancel: [], running: [], pullRequests: [] }), cancel: () => false, runStatus: () => undefined };
    const swept: string[] = [];
    await sweepCampaigns({
      list: () => [readCampaign(id)!],
      progress: () => new Map(),
      storySpend: () => new Map<string, number>(),
      filing,
      log: () => {},
      cleanup: async (c) => {
        swept.push(c.id);
        await reconcileEnded(c, deps, new Date());
      },
    });
    expect(swept).toEqual([id]);
    expect(readCampaign(id)!.repos[1]).toMatchObject({ filing: "filed", issue: 55 });
    expect(fake.closedIssues()).toEqual([expect.objectContaining({ issue: 55, state: "closed", state_reason: "not_planned" })]);
    // nothing is left unsettled: the next pass does not call the cleanup again
    await sweepCampaigns({ list: () => [readCampaign(id)!], progress: () => new Map(), storySpend: () => new Map<string, number>(), filing, log: () => {}, cleanup: async (c) => void swept.push(c.id) });
    expect(swept).toEqual([id]);
  });

  it("a take-back after a stop that went through, cut by a failed close, is finished by the sweep (real take-back call, fake gh)", async () => {
    addRepo(ADMIN.id, "acme/r1", OK);
    const id = createFor(ADMIN, { title: "Bump Node", text: "Use Node 22", repos: ["acme/r1"] }).id;
    await startFor(ADMIN, id, { dryRun: 1 }, filing());
    const r1 = readCampaign(id)!.repos[0]!;
    fake.setBugIssues([{ number: r1.issue!, title: "t", body: `x\n\n<!-- claude-factory campaign=${id} -->`, labels: [], state: "open", state_reason: null, html_url: `https://github.com/acme/r1/issues/${r1.issue}`, created_at: "2026-01-01T00:00:00Z", closed_at: null }]);
    expect(moveCampaign(id, "dry_run", "running")).toBeDefined();
    // the stop went through: the campaign is stopped and its story is marked as cleaned up
    expect(setCampaignState(id, { from: ["running"], to: "stopped" }, () => true)).toMatchObject({ ok: true });
    expect(markCleaned(id, r1.repoId, { state: "stopped", issue: r1.issue! })).toBe(true);
    const deps: ControlDeps = { filing: filing(), runs: () => ({ started: false, cancel: [], running: [], pullRequests: [] }), cancel: () => false, runStatus: () => undefined };
    const grants = new PublishGrants();
    const preview = (await takeBackFor(ADMIN, id, { dryRun: true }, deps, grants, undefined)) as TakeBackPreview;
    process.env.FAKE_GH_FAIL_ON = "-X PATCH"; // GitHub refuses the close
    const cut = (await takeBackFor(ADMIN, id, { confirm: preview.confirm.token }, deps, grants, undefined)) as TakeBackDone;
    expect(cut.stories[0]).toMatchObject({ story: "failed" });
    expect(readCampaign(id)).toMatchObject({ state: "taken_back" });
    expect(needsCleanup(readCampaign(id)!, readCampaign(id)!.repos[0]!)).toBe(true);
    // the next sweep pass, after a restart, finishes it
    delete process.env.FAKE_GH_FAIL_ON;
    await sweepCampaigns({ list: () => [readCampaign(id)!], progress: () => new Map(), storySpend: () => new Map<string, number>(), filing, log: () => {}, cleanup: async (c) => void (await reconcileEnded(c, deps, new Date())) });
    expect(fake.closedIssues()).toEqual([expect.objectContaining({ issue: r1.issue, state_reason: "not_planned" })]);
    expect(needsCleanup(readCampaign(id)!, readCampaign(id)!.repos[0]!)).toBe(false);
  });

  it("a create that saves `filed` after the take-back is cleaned up by the sweep, a failed close is retried by the next pass, and the comment is posted once", async () => {
    for (const n of NAMES) addRepo(ADMIN.id, n, OK);
    const id = createFor(ADMIN, { title: "Bump Node", text: "Use Node 22", repos: NAMES }).id;
    await startFor(ADMIN, id, { dryRun: 1 }, filing());
    expect(moveCampaign(id, "dry_run", "running")).toBeDefined();
    const now = new Date();
    expect(claimLease(id, "tok", now)).toBe(true);
    const r2 = readCampaign(id)!.repos[1]!;
    expect(beginAttempt(id, r2.repoId, "tok", now)).toBe(true);
    expect(setCampaignState(id, { from: ["running"], to: "taken_back" }, () => true)).toMatchObject({ ok: true });
    // the create of the sweep finishes after the take-back and saves its result: `filed`, nothing else (a filed record is always saved)
    fake.setBugIssues([{ number: 66, title: "Bump Node", body: `Use Node 22\n\n<!-- claude-factory campaign=${id} -->`, labels: [{ name: "build-it" }], state: "open", state_reason: null, html_url: "https://github.com/acme/r2/issues/66", created_at: "2026-01-01T00:00:00Z", closed_at: null }]);
    expect(recordFiling(id, r2.repoId, { filing: "filed", issue: 66 })).toBeDefined();
    const deps: ControlDeps = { filing: filing(), runs: () => ({ started: false, cancel: [], running: [], pullRequests: [] }), cancel: () => false, runStatus: () => undefined };
    const pass = () =>
      sweepCampaigns({ list: () => [readCampaign(id)!], progress: () => new Map(), storySpend: () => new Map<string, number>(), filing, log: () => {}, cleanup: async (c) => void (await reconcileEnded(c, deps, new Date())) });
    // pass 1: GitHub refuses the close, so nothing is marked and the obligation stays
    process.env.FAKE_GH_FAIL_ON = "-X PATCH";
    await pass();
    expect(fake.closedIssues()).toEqual([]);
    expect(needsCleanup(readCampaign(id)!, readCampaign(id)!.repos[1]!)).toBe(true);
    // pass 2: it goes through, with no second comment, and the sweep is done with the campaign
    delete process.env.FAKE_GH_FAIL_ON;
    await pass();
    expect(fake.closedIssues()).toEqual([expect.objectContaining({ issue: 66, state: "closed", state_reason: "not_planned" })]);
    expect(fake.comments().filter((c) => c.issue === 66)).toHaveLength(1);
    expect(readCampaign(id)!.repos.some((r) => needsCleanup(readCampaign(id)!, r))).toBe(false);
    const before = fake.ghLog();
    await pass();
    expect(fake.ghLog().slice(before.length)).not.toMatch(/-X PATCH|--- comment on/);
  });
});
