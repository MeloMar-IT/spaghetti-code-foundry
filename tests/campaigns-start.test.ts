import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addRepo } from "../src/auth/repos.js";
import { bodyOf, campaignMarker, fileDryRun, fileOne, issueWithCampaignMarker, reasonOf, triggerLabelOf, type FilingDeps } from "../src/campaigns/filing.js";
import type { Campaign, CampaignRepo } from "../src/campaigns/model.js";
import { progressOf, pullRequestOf } from "../src/campaigns/progress.js";
import { beginDryRun, createCampaign, readCampaign, recordFiling, type FilingRecord } from "../src/campaigns/store.js";
import { ConfigSchema, type WatcherConfig } from "../src/config.js";
import { nextStep } from "../src/next-step.js";
import { HttpError } from "../src/server/http.js";
import { fakeGithub, type FakeIssue } from "./helpers/fake-github.js";

// test-budget: the filing cases each run the fake gh (a shell and node process per call) and the file loads the server's modules, so it takes about 30 s alone on a busy machine.
// Starting a campaign (#1762):the filing with the fake gh, the marker, the failures, the states. No real GitHub.

const OWNER = "11111111-1111-4111-8111-111111111111";
const ID = "33333333-3333-4333-8333-333333333333";
const OK = { ownerOk: () => true };

let home: string;
let savedHome: string | undefined;
let fake: ReturnType<typeof fakeGithub>;
beforeEach(() => {
  savedHome = process.env.FACTORY_HOME;
  home = mkdtempSync(join(tmpdir(), "campaigns-start-"));
  process.env.FACTORY_HOME = home;
  fake = fakeGithub();
  process.env.FAKE_GH_ISSUES_PER_REPO = "1";
});
afterEach(() => {
  fake.restore();
  if (savedHome === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

const watcher = (repo: string, over: Partial<WatcherConfig> = {}): WatcherConfig => {
  const base = ConfigSchema.parse({ watchers: [{ id: `w-${repo.replace("/", "-")}`, github_repo: "acme/app", every: "24h" }] }).watchers[0]!;
  return { ...base, github_repo: repo, label: "build-it", ...over };
};
const repoOf = (name: string): CampaignRepo => ({ name, repoId: `id-${name}` });
const campaign = (names: string[], over: Partial<Campaign> = {}): Campaign => ({
  version: 1, id: ID, title: "Bump Node", text: "Use Node 22", owner: OWNER, workspace: "default", created: "2026-01-01T00:00:00.000Z", state: "dry_run", dryRun: 2,
  repos: names.map(repoOf), ...over,
});
const deps = (over: Partial<FilingDeps> = {}): FilingDeps & { saved: Map<string, FilingRecord> } => {
  const saved = new Map<string, FilingRecord>();
  return {
    watchers: [watcher("acme/a"), watcher("acme/b"), watcher("acme/c")],
    asOwner: (_o, _n, fn) => fn(),
    stillOwned: () => true,
    timeoutMs: 20_000,
    record: (id, rec) => void saved.set(id, rec),
    saved,
    ...over,
  };
};
const planted = (repo: string, number: number, body: string, over: Partial<FakeIssue> = {}): FakeIssue => ({
  number, state: "open", state_reason: null, title: "t", body, labels: [{ name: "build-it" }], html_url: `https://github.com/${repo}/issues/${number}`,
  created_at: "2026-01-01T00:00:00Z", closed_at: null, ...over,
});
const posts = (): number => fake.ghLog().split("\n").filter((l) => l.includes("issues -X POST")).length;

describe("the marker", () => {
  it("is the campaign id in a hidden comment, on the last line of the body", () => {
    expect(bodyOf({ id: ID, text: "Use Node 22" })).toBe(`Use Node 22\n\n<!-- claude-factory campaign=${ID} -->`);
  });
  it("matches only an issue whose last non-empty line is the marker, not a pull request, the lowest number first", () => {
    const m = campaignMarker(ID);
    const issues = [
      { number: 9, body: `quote: ${m}\nmore` },
      { number: 8, body: `x\n${m}\n\n`, pull_request: {} },
      { number: 7, body: `x\n  ${m}  \n` },
      { number: 5, body: `y\n${m}` },
      { number: 3, body: null },
    ];
    expect(issueWithCampaignMarker(issues, ID)?.number).toBe(5);
    expect(issueWithCampaignMarker(issues.slice(0, 2), ID)).toBeUndefined();
  });
});

describe("triggerLabelOf", () => {
  it("is the label of an enabled issues watcher of that repository, in any case", () => {
    expect(triggerLabelOf("ACME/A", [watcher("acme/a")], OWNER)).toBe("build-it");
  });
  it("is undefined for a disabled watcher, another source or another repository", () => {
    expect(triggerLabelOf("acme/a", [watcher("acme/a", { enabled: false })], OWNER)).toBeUndefined();
    expect(triggerLabelOf("acme/a", [watcher("acme/a", { source: "ci-failures" })], OWNER)).toBeUndefined();
    expect(triggerLabelOf("acme/a", [watcher("acme/b")], OWNER)).toBeUndefined();
  });
});

describe("reasonOf", () => {
  it("keeps the first line only, with control characters turned into spaces", () => {
    const r = reasonOf({ stderr: "bad request\u0007here\nsecond line" });
    expect(r).toBe("bad request here");
    expect(r).not.toContain("second");
  });
  it("never copies a text with a path", () => {
    expect(reasonOf({ stderr: "failed at /Users/x/.gh-bin" })).toBe("GitHub refused the request");
    expect(reasonOf(new HttpError(409, "see ~/secret"))).toBe("could not file this repository");
    expect(reasonOf(new Error("C:\\x\\y"))).toBe("could not file this repository");
  });
  it("says a timeout in words, and cuts at 200 characters", () => {
    expect(reasonOf({ killed: true })).toBe("GitHub did not answer in time");
    expect([...reasonOf(new HttpError(409, "x".repeat(500)))]).toHaveLength(200);
  });
});

describe("fileDryRun", () => {
  it("files the targets, with the body ending in the marker and the watcher's label, and records each", async () => {
    const d = deps();
    const c = campaign(["acme/a", "acme/b", "acme/c"]);
    const out = await fileDryRun(c, c.repos.slice(0, 2), d);
    const made = fake.createdBodies();
    expect(made).toHaveLength(2);
    expect(made[0]).toEqual({ title: "Bump Node", body: bodyOf(c), labels: ["build-it"] });
    expect(made[0]!.body.endsWith(`<!-- claude-factory campaign=${ID} -->`)).toBe(true);
    expect([...out.values()].map((r) => r.filing)).toEqual(["filed", "filed"]);
    expect(d.saved.size).toBe(2);
    expect(d.saved.has("id-acme/c")).toBe(false);
  });
  it("makes one story per repository when it runs twice", async () => {
    const c = campaign(["acme/a", "acme/b"]);
    const first = await fileDryRun(c, c.repos, deps());
    const second = await fileDryRun(c, c.repos, deps());
    expect(posts()).toBe(2);
    expect(fake.bugIssues()).toHaveLength(2);
    expect([...second.values()]).toEqual([...first.values()]);
  });
  it("takes over a story that carries the marker and creates nothing there", async () => {
    fake.setBugIssues([planted("acme/a", 41, `Old\n\n${campaignMarker(ID)}`, { state: "closed" })]);
    const c = campaign(["acme/a"]);
    const out = await fileDryRun(c, c.repos, deps());
    expect(out.get("id-acme/a")).toMatchObject({ filing: "filed", issue: 41, url: "https://github.com/acme/a/issues/41" });
    expect(posts()).toBe(0);
  });
  it("does not take over a story that only quotes the marker, or a pull request with it", async () => {
    fake.setBugIssues([
      planted("acme/a", 41, `${campaignMarker(ID)}\nand more`),
      planted("acme/a", 43, campaignMarker(ID), { pull_request: {} }),
    ]);
    const c = campaign(["acme/a"]);
    await fileDryRun(c, c.repos, deps());
    expect(posts()).toBe(1);
  });
  it("takes over the story again after the trigger label was removed from it, and creates nothing", async () => {
    const c = campaign(["acme/a"]);
    const first = await fileDryRun(c, c.repos, deps());
    const number = (first.get("id-acme/a") as { issue: number }).issue;
    fake.setBugIssues(fake.bugIssues().map((i) => ({ ...i, labels: [] })));
    const second = await fileDryRun(c, c.repos, deps());
    expect(posts()).toBe(1);
    expect(second.get("id-acme/a")).toMatchObject({ filing: "filed", issue: number });
  });
  it("takes over a story whose creation was not saved (an interruption after the create), without a second one", async () => {
    const c = campaign(["acme/a"]);
    await expect(fileDryRun(c, c.repos, deps({ record: () => { throw new Error("crash before save"); } }))).rejects.toThrow("crash before save");
    expect(posts()).toBe(1);
    const again = await fileDryRun(c, c.repos, deps());
    expect(posts()).toBe(1);
    expect(again.get("id-acme/a")).toMatchObject({ filing: "filed", issue: fake.bugIssues()[0]!.number });
  });
  it("finds the marker on the second page of the listing", async () => {
    const filler = Array.from({ length: 120 }, (_, i) => planted("acme/a", 1000 + i, "nothing"));
    fake.setBugIssues([planted("acme/a", 150, campaignMarker(ID)), ...filler]);
    const c = campaign(["acme/a"]);
    const out = await fileDryRun(c, c.repos, deps());
    expect(out.get("id-acme/a")).toMatchObject({ filing: "filed", issue: 150 });
    expect(posts()).toBe(0);
  });
  it("creates nothing when the listing stops before its last page", async () => {
    process.env.FAKE_GH_PAGES_FULL = "1";
    const c = campaign(["acme/a"]);
    const out = await fileDryRun(c, c.repos, deps());
    expect(out.get("id-acme/a")).toEqual({ filing: "failed", reason: "could not check for an earlier story" });
    expect(posts()).toBe(0);
  });
  it("marks a repository without an enabled issues watcher not_watched and sends nothing for it", async () => {
    const c = campaign(["acme/a", "acme/b"]);
    const out = await fileDryRun(c, c.repos, deps({ watchers: [watcher("acme/a"), watcher("acme/b", { enabled: false })] }));
    expect(out.get("id-acme/b")).toMatchObject({ filing: "not_watched" });
    expect((out.get("id-acme/b") as { reason: string }).reason).not.toBe("");
    expect(fake.ghLog()).not.toContain("acme/b");
    expect(out.get("id-acme/a")?.filing).toBe("filed");
  });
  it("marks a failed create failed with a short reason and goes on with the next repository", async () => {
    process.env.FAKE_GH_FAIL_CREATE_AT = "1";
    process.env.FAKE_GH_FAIL_TEXT = "create refused, try later";
    const c = campaign(["acme/a", "acme/b"]);
    const out = await fileDryRun(c, c.repos, deps());
    const first = out.get("id-acme/a") as { filing: string; reason: string };
    expect(first.filing).toBe("failed");
    expect(first.reason).toBe("create refused, try later");
    expect(first.reason.length).toBeLessThanOrEqual(200);
    expect(out.get("id-acme/b")?.filing).toBe("filed");
  });
  it("gives a reason without a path when the failure text holds one", async () => {
    process.env.FAKE_GH_FAIL_CREATE_AT = "1";
    process.env.FAKE_GH_FAIL_TEXT = "cannot run /Users/x/.gh-bin";
    const c = campaign(["acme/a"]);
    const out = await fileDryRun(c, c.repos, deps());
    expect((out.get("id-acme/a") as { reason: string }).reason).toBe("GitHub refused the request");
  });
  it("shows a sign-in refusal as that repository's reason", async () => {
    const sentence = "this repository uses the server's own GitHub login; set a GitHub token";
    const r = await fileOne(campaign(["acme/a"]), repoOf("acme/a"), deps({ asOwner: () => Promise.reject(new HttpError(409, sentence)) }));
    expect(r).toEqual({ filing: "failed", reason: sentence });
    expect(fake.ghLog()).toBe("");
  });
  it("makes no call for a repository that is not the owner's any more", async () => {
    const r = await fileOne(campaign(["acme/a"]), repoOf("acme/a"), deps({ stillOwned: () => false }));
    expect(r.filing).toBe("failed");
    expect(fake.ghLog()).toBe("");
  });
  it("lets a failing record stop the rest", async () => {
    const c = campaign(["acme/a", "acme/b"]);
    await expect(fileDryRun(c, c.repos, deps({ record: () => { throw new Error("disk full"); } }))).rejects.toThrow("disk full");
    expect(posts()).toBe(1);
  });
});

describe("the real chain: claim, filing, saved records", () => {
  const draft = () => {
    const a = addRepo(OWNER, "acme/a", OK);
    const b = addRepo(OWNER, "acme/b", OK);
    const made = createCampaign({ title: "Bump Node", text: "Use Node 22", owner: OWNER, workspace: "default" }, () => [{ name: "acme/a", repoId: a.id }, { name: "acme/b", repoId: b.id }]);
    if (!made.ok) throw new Error("no campaign");
    return made.campaign;
  };
  it("saves each number as it is known, and a start after a failed save is refused", async () => {
    const c0 = draft();
    const claim = beginDryRun(c0.id, undefined, () => true);
    if (!claim.ok) throw new Error("no claim");
    const c = claim.campaign;
    expect(c).toMatchObject({ state: "dry_run", dryRun: 2 });
    let calls = 0;
    const d = deps({
      record: (repoId, rec) => {
        calls++;
        if (calls === 2) throw new Error("disk full");
        recordFiling(c.id, repoId, rec);
      },
    });
    await expect(fileDryRun(c, c.repos, d)).rejects.toThrow("disk full");
    const saved = readCampaign(c.id)!;
    expect(saved.state).toBe("dry_run");
    expect(saved.repos[0]).toMatchObject({ filing: "filed", issue: 101 });
    expect(saved.repos[1]?.filing).toBeUndefined();
    expect(beginDryRun(c.id, undefined, () => true)).toEqual({ ok: false, why: "not-draft" });
  });
  it("refuses a second claim, another account's and a missing campaign", () => {
    const c = draft();
    expect(beginDryRun(c.id, 1, () => false)).toEqual({ ok: false, why: "missing" });
    const first = beginDryRun(c.id, 1, () => true);
    expect(first.ok && first.campaign.dryRun).toBe(1);
    expect(beginDryRun(c.id, 1, () => true)).toEqual({ ok: false, why: "not-draft" });
    expect(beginDryRun(ID, 1, () => true)).toEqual({ ok: false, why: "missing" });
  });
  it("records a filing, clears an old reason and ignores an unknown repository", () => {
    const c = draft();
    const id = c.repos[0]!.repoId;
    expect(recordFiling(c.id, id, { filing: "failed", reason: "no" })?.repos[0]).toMatchObject({ filing: "failed", reason: "no" });
    const filed = recordFiling(c.id, id, { filing: "filed", issue: 7, url: "https://github.com/acme/a/issues/7" })!.repos[0]!;
    expect(filed).toMatchObject({ filing: "filed", issue: 7 });
    expect(filed.reason).toBeUndefined();
    expect(recordFiling(c.id, "nope", { filing: "failed", reason: "x" })).toBeUndefined();
  });
});

describe("progressOf", () => {
  const next = (kind: Parameters<typeof nextStep>[0], d: Parameters<typeof nextStep>[2] = {}) => nextStep(kind, { repo: "acme/a", issue: 5, title: "" }, d);
  const PR = "https://github.com/acme/a/pull/9";
  it("is queued with no record or a queued one", () => {
    expect(progressOf(undefined).state).toBe("queued");
    expect(progressOf(next("queued")).state).toBe("queued");
  });
  it("is building while a run codes, and pull_request once a link is known", () => {
    expect(progressOf(next("running"), { phase: "coding" }).state).toBe("building");
    expect(progressOf(next("running"), { phase: "merging", pullRequest: PR })).toMatchObject({ state: "pull_request", pullRequest: PR });
  });
  it("is waiting for questions and a dependency", () => {
    expect(progressOf(next("questions")).state).toBe("waiting");
    expect(progressOf(next("dependency", { blockers: [{ issue: 3 }] })).state).toBe("waiting");
  });
  it("is done and failed, and names the link of a failed story", () => {
    expect(progressOf(next("done")).state).toBe("done");
    expect(progressOf(next("issue_closed")).state).toBe("done");
    expect(progressOf(next("failed"), { pullRequest: PR })).toMatchObject({ state: "failed", pullRequest: PR });
  });
  it("uses the board's words as status", () => {
    expect(progressOf(next("running")).status).toBe(next("running").status);
  });
});

describe("pullRequestOf", () => {
  it("accepts a pull request of the same repository in any case", () => {
    expect(pullRequestOf("https://github.com/Acme/A/pull/9", "acme/a")).toBe("https://github.com/Acme/A/pull/9");
  });
  it("refuses another repository, an issue address, plain http and non-text", () => {
    expect(pullRequestOf("https://github.com/acme/b/pull/9", "acme/a")).toBeUndefined();
    expect(pullRequestOf("https://github.com/acme/a/issues/9", "acme/a")).toBeUndefined();
    expect(pullRequestOf("http://github.com/acme/a/pull/9", "acme/a")).toBeUndefined();
    expect(pullRequestOf(9, "acme/a")).toBeUndefined();
  });
});
