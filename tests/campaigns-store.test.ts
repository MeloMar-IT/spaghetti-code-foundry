import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { StoreError } from "../src/auth/store.js";
import { CampaignInputError, type Campaign } from "../src/campaigns/model.js";
import {
  approveCampaign,
  beginAttempt,
  CAMPAIGN_LEASE_MS,
  campaignRepoNames,
  campaignsDir,
  claimLease,
  createCampaign,
  deleteCampaign,
  endFiling,
  keepAttempt,
  listCampaigns,
  markChecked,
  markCreating,
  moveCampaign,
  readCampaign,
  recordFiling,
  recordOutcome,
  releaseAttempt,
  updateCampaign,
} from "../src/campaigns/store.js";

// Make releasing the account lock fail on demand (one test).
const hook = vi.hoisted(() => ({ failRelease: false }));
vi.mock("../src/home-migrate.js", async (orig) => {
  const real = await orig<typeof import("../src/home-migrate.js")>();
  return {
    ...real,
    releaseLock: (lock: string) => {
      if (hook.failRelease) throw Object.assign(new Error("x"), { code: "EIO" });
      real.releaseLock(lock);
    },
  };
});

const ANN = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const REPO = [{ name: "acme/app", repoId: "r1" }];
const input = (owner = ANN) => ({ title: "T", text: "X", owner, workspace: "default" });
const made = (owner = ANN, o: { now?: Date; limit?: number } = {}): Campaign => {
  const r = createCampaign(input(owner), () => REPO, o);
  if (!r.ok) throw new Error("not made");
  return r.campaign;
};
const fileOf = (id: string) => join(campaignsDir(), `${id}.json`);

beforeEach(() => {
  rmSync(campaignsDir(), { recursive: true, force: true });
  hook.failRelease = false;
});

describe("createCampaign and readCampaign", () => {
  it("saves a draft at campaigns/<id>.json (mode 0600, folder 0700) and reads it back", () => {
    const c = made();
    expect(c).toMatchObject({ version: 1, state: "draft", owner: ANN, repos: REPO });
    expect(readCampaign(c.id)).toEqual(c);
    expect(statSync(fileOf(c.id)).mode & 0o777).toBe(0o600);
    expect(statSync(campaignsDir()).mode & 0o777).toBe(0o700);
  });
  it("runs resolve under the lock; a refusal leaves no file", () => {
    let held = false;
    createCampaign(input(), () => {
      held = existsSync(join(process.env.FACTORY_HOME!, "auth.lock"));
      return REPO;
    });
    expect(held).toBe(true);
    const bad = () =>
      createCampaign(input(), () => {
        throw new CampaignInputError("no");
      });
    expect(bad).toThrow(CampaignInputError);
    expect(listCampaigns()).toHaveLength(1);
  });
  it("refuses over the limit per owner, not for another owner", () => {
    made(ANN, { limit: 2 });
    made(ANN, { limit: 2 });
    expect(createCampaign(input(ANN), () => REPO, { limit: 2 })).toEqual({ ok: false, why: "limit" });
    expect(createCampaign(input(BOB), () => REPO, { limit: 2 }).ok).toBe(true);
  });
  it("gives undefined for a bad or unknown id", () => {
    for (const id of ["../users", "x", "00000000-0000-4000-8000-000000000000"]) expect(readCampaign(id)).toBeUndefined();
  });
});

describe("listCampaigns", () => {
  it("is newest first and skips broken files", () => {
    const a = made(ANN, { now: new Date("2026-01-01T00:00:00Z") });
    const b = made(ANN, { now: new Date("2026-02-01T00:00:00Z") });
    writeFileSync(fileOf("11111111-1111-4111-8111-aaaaaaaaaaaa"), "{not json");
    writeFileSync(fileOf("11111111-1111-4111-8111-bbbbbbbbbbbb"), JSON.stringify({ ...a }));
    writeFileSync(join(campaignsDir(), ".x.tmp"), "x");
    expect(listCampaigns().map((c) => c.id)).toEqual([b.id, a.id]);
  });
  it("is empty without a folder", () => {
    expect(listCampaigns()).toEqual([]);
  });
});

describe("updateCampaign and deleteCampaign", () => {
  const yes = () => true;
  it("changes the title and replaces the repositories through resolve", () => {
    const c = made();
    const r = updateCampaign(c.id, { title: "New" }, () => [{ name: "acme/site", repoId: "r2" }], yes);
    expect(r).toMatchObject({ ok: true, campaign: { title: "New", text: "X", repos: [{ name: "acme/site", repoId: "r2" }] } });
    expect(readCampaign(c.id)?.title).toBe("New");
  });
  it("keeps the file when resolve refuses", () => {
    const c = made();
    const bad = () =>
      updateCampaign(c.id, { title: "New" }, () => {
        throw new CampaignInputError("no");
      }, yes);
    expect(bad).toThrow(CampaignInputError);
    expect(readCampaign(c.id)).toEqual(c);
  });
  it("answers missing when the caller may not see it, not-draft for another state", () => {
    const c = made();
    expect(updateCampaign(c.id, { title: "N" }, undefined, () => false)).toEqual({ ok: false, why: "missing" });
    writeFileSync(fileOf(c.id), JSON.stringify({ ...c, state: "started" }));
    expect(updateCampaign(c.id, { title: "N" }, undefined, yes)).toEqual({ ok: false, why: "not-draft" });
    expect(deleteCampaign(c.id, yes)).toEqual({ ok: false, why: "not-draft" });
    expect(readCampaign(c.id)?.title).toBe("T");
  });
  it("deletes a draft once", () => {
    const c = made();
    expect(deleteCampaign(c.id, () => false)).toEqual({ ok: false, why: "missing" });
    expect(deleteCampaign(c.id, yes)).toEqual({ ok: true });
    expect(deleteCampaign(c.id, yes)).toEqual({ ok: false, why: "missing" });
  });
});

describe("failures", () => {
  it("a campaigns folder that is a file is a StoreError without a path", () => {
    rmSync(campaignsDir(), { recursive: true, force: true });
    writeFileSync(campaignsDir(), "x");
    for (const fn of [() => createCampaign(input(), () => REPO), () => listCampaigns()]) {
      let err: unknown;
      try {
        fn();
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(StoreError);
      expect((err as Error).message.includes("/")).toBe(false);
    }
    rmSync(campaignsDir(), { force: true });
  });
  it("a folder named like a campaign file is a StoreError, not a raw error", () => {
    mkdirSync(fileOf("11111111-1111-4111-8111-cccccccccccc"), { recursive: true });
    expect(() => readCampaign("11111111-1111-4111-8111-cccccccccccc")).toThrow(StoreError);
  });
  it("a lock that cannot be released after the save keeps the result", () => {
    hook.failRelease = true;
    const seen: StoreError[] = [];
    const r = createCampaign(input(), () => REPO, { onUnlockFailed: (e) => seen.push(e) });
    hook.failRelease = false;
    rmSync(join(process.env.FACTORY_HOME!, "auth.lock"), { recursive: true, force: true }); // the failed release left it
    expect(r.ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect(listCampaigns()).toHaveLength(1);
  });
});

describe("the approval and the sweep writes (#1763)", () => {
  const NOW = new Date("2026-03-01T12:00:00.000Z");
  const FAR = "2099-01-01T00:00:00.000Z";
  const two = [{ name: "acme/a", repoId: "ra" }, { name: "acme/b", repoId: "rb" }];
  /** A campaign in `state` with two repositories, written as a file. */
  const put = (over: Partial<Campaign> = {}): Campaign => {
    const c = made();
    const next: Campaign = { ...c, state: "running", repos: two, parallel: 3, capUsd: 5, ...over };
    writeFileSync(fileOf(c.id), JSON.stringify(next));
    return next;
  };
  const repoOf = (id: string, repoId: string) => readCampaign(id)!.repos.find((r) => r.repoId === repoId)!;
  const yes = () => true;

  it("approveCampaign: awaiting_approval becomes running with the limits, who and when; the default parallel is 3", () => {
    const c = put({ state: "awaiting_approval", parallel: undefined, capUsd: undefined });
    const done = approveCampaign(c.id, { capUsd: 5 }, ANN, yes, { now: NOW });
    expect(done.ok && done.campaign).toMatchObject({ state: "running", parallel: 3, capUsd: 5, approvedBy: ANN, approvedAt: NOW.toISOString(), stateSince: NOW.toISOString() });
  });
  it("approveCampaign: a second approval keeps the saved parallel unless given, and works from running and cap_reached", () => {
    const c = put({ state: "cap_reached", parallel: 7 });
    expect(approveCampaign(c.id, { capUsd: 20 }, ANN, yes).ok).toBe(true);
    expect(readCampaign(c.id)).toMatchObject({ state: "running", parallel: 7, capUsd: 20 });
    approveCampaign(c.id, { capUsd: 20, parallel: 2 }, ANN, yes);
    expect(readCampaign(c.id)!.parallel).toBe(2);
  });
  it("approveCampaign: refuses draft, dry_run and finished (not-waiting), and a campaign the caller may not see (missing)", () => {
    for (const state of ["draft", "dry_run", "finished"]) {
      const c = put({ state });
      expect(approveCampaign(c.id, { capUsd: 5 }, ANN, yes)).toEqual({ ok: false, why: "not-waiting" });
      expect(readCampaign(c.id)!.state).toBe(state);
    }
    const c = put({ state: "awaiting_approval" });
    expect(approveCampaign(c.id, { capUsd: 5 }, ANN, () => false)).toEqual({ ok: false, why: "missing" });
    expect(approveCampaign("00000000-0000-4000-8000-000000000000", { capUsd: 5 }, ANN, yes)).toEqual({ ok: false, why: "missing" });
  });
  it("moveCampaign moves only from the state it was given, and sets stateSince", () => {
    const c = put({ state: "running" });
    expect(moveCampaign(c.id, "dry_run", "finished")).toBeUndefined();
    expect(moveCampaign(c.id, "running", "cap_reached", { now: NOW })).toMatchObject({ state: "cap_reached", stateSince: NOW.toISOString() });
  });
  it("recordOutcome saves the end of a filed repository once and never overwrites it", () => {
    const c = put({ repos: [{ ...two[0]!, filing: "filed", issue: 1 }, two[1]!] });
    recordOutcome(c.id, "ra", "done");
    recordOutcome(c.id, "ra", "failed");
    recordOutcome(c.id, "rb", "done");
    expect(repoOf(c.id, "ra").outcome).toBe("done");
    expect(repoOf(c.id, "rb").outcome).toBeUndefined();
  });
  it("claimLease: free, own, expired and foreign; only while running or at the cap", () => {
    const c = put();
    expect(claimLease(c.id, "a", NOW)).toBe(true);
    expect(claimLease(c.id, "a", NOW)).toBe(true);
    expect(claimLease(c.id, "b", NOW)).toBe(false);
    expect(claimLease(c.id, "b", new Date(NOW.getTime() + CAMPAIGN_LEASE_MS + 1))).toBe(true);
    expect(put({ state: "awaiting_approval" }).state).toBe("awaiting_approval");
    expect(claimLease(put({ state: "awaiting_approval" }).id, "a", NOW)).toBe(false);
  });
  it("beginAttempt and markCreating refuse a foreign lease; markCreating counts the tries and refuses at 3", () => {
    const c = put({ sweep: { by: "other", until: FAR } });
    expect(beginAttempt(c.id, "ra", "a", NOW)).toBe(false);
    expect(repoOf(c.id, "ra").filing).toBeUndefined();
    writeFileSync(fileOf(c.id), JSON.stringify({ ...readCampaign(c.id)!, sweep: { by: "a", until: FAR } }));
    expect(beginAttempt(c.id, "ra", "a", NOW)).toBe(true);
    expect(repoOf(c.id, "ra")).toMatchObject({ filing: "pending", attemptAt: NOW.toISOString() });
    expect(beginAttempt(c.id, "ra", "a", NOW)).toBe(false);
    expect(markCreating(c.id, "ra", "b", NOW)).toBeUndefined();
    expect([1, 2, 3].map(() => markCreating(c.id, "ra", "a", NOW))).toEqual([1, 2, 3]);
    expect(markCreating(c.id, "ra", "a", NOW)).toBeUndefined();
    expect(repoOf(c.id, "ra").tries).toBe(3);
  });
  it("releaseAttempt and endFiling refuse a foreign lease or a repository that is not pending, and keep the tries on release", () => {
    const c = put({ repos: [{ ...two[0]!, filing: "pending", tries: 2 }, { ...two[1]!, filing: "filed", issue: 4 }], sweep: { by: "a", until: FAR } });
    expect(releaseAttempt(c.id, "ra", "b", NOW)).toBe(false);
    expect(endFiling(c.id, "ra", "b", NOW, "pending", { filing: "failed", reason: "x" })).toBe(false);
    expect(endFiling(c.id, "rb", "a", NOW, "pending", { filing: "failed", reason: "x" })).toBe(false);
    expect(releaseAttempt(c.id, "rb", "a", NOW)).toBe(false);
    expect(releaseAttempt(c.id, "ra", "a", NOW)).toBe(true);
    expect(repoOf(c.id, "ra")).toEqual({ ...two[0]!, tries: 2 });
    expect(repoOf(c.id, "rb")).toMatchObject({ filing: "filed", issue: 4 });
  });
  it("endFiling gives a verdict before an attempt (unfiled) and clears the attempt fields", () => {
    const c = put({ sweep: { by: "a", until: FAR } });
    expect(endFiling(c.id, "ra", "a", NOW, "unfiled", { filing: "not_watched", reason: "r" })).toBe(true);
    expect(repoOf(c.id, "ra")).toMatchObject({ filing: "not_watched", reason: "r" });
    expect(endFiling(c.id, "ra", "a", NOW, "unfiled", { filing: "failed", reason: "r" })).toBe(false);
  });
  it("keepAttempt changes only the reason of a pending repository", () => {
    const c = put({ repos: [{ ...two[0]!, filing: "pending", tries: 1 }, two[1]!] });
    keepAttempt(c.id, "ra", "lookup failed");
    keepAttempt(c.id, "rb", "nothing");
    expect(repoOf(c.id, "ra")).toMatchObject({ filing: "pending", tries: 1, reason: "lookup failed" });
    expect(repoOf(c.id, "rb")).toEqual(two[1]);
  });
  it("markChecked makes a failed filing final, and touches nothing else; a filed record drops the mark", () => {
    const c = put({ repos: [{ ...two[0]!, filing: "failed", reason: "x" }, { ...two[1]!, filing: "filed", issue: 3 }] });
    markChecked(c.id, "ra");
    markChecked(c.id, "rb");
    expect(repoOf(c.id, "ra")).toMatchObject({ filing: "failed", checked: true });
    expect(repoOf(c.id, "rb")).toEqual({ ...two[1]!, filing: "filed", issue: 3 });
    // a dry run's own failed record has no mark: a later `failed` record clears it, a `filed` one never keeps it
    recordFiling(c.id, "ra", { filing: "failed", reason: "y" });
    expect(repoOf(c.id, "ra").checked).toBeUndefined();
    markChecked(c.id, "ra");
    recordFiling(c.id, "ra", { filing: "filed", issue: 8 });
    expect(repoOf(c.id, "ra")).toEqual({ ...two[0]!, filing: "filed", issue: 8 });
  });
  it("recordFiling strips the attempt fields on a filed record and never downgrades a filed repository", () => {
    const c = put({ repos: [{ ...two[0]!, filing: "pending", tries: 2, attemptAt: NOW.toISOString() }, two[1]!] });
    recordFiling(c.id, "ra", { filing: "filed", issue: 9, url: "https://example.invalid/9" });
    expect(repoOf(c.id, "ra")).toEqual({ ...two[0]!, filing: "filed", issue: 9, url: "https://example.invalid/9" });
    expect(recordFiling(c.id, "ra", { filing: "failed", reason: "x" })).toBeUndefined();
    expect(repoOf(c.id, "ra").filing).toBe("filed");
  });
});

describe("campaignRepoNames", () => {
  it("lists the unique names of one owner only", () => {
    made(ANN);
    made(ANN);
    createCampaign(input(BOB), () => [{ name: "bob/app", repoId: "b" }]);
    expect(campaignRepoNames(ANN)).toEqual(["acme/app"]);
    expect(campaignRepoNames(BOB)).toEqual(["bob/app"]);
  });
});

describe("idempotency keys (#1781)", () => {
  const key = (k = "key-number-one", request = "a".repeat(64)) => ({ key: k, request });
  const keyed = (owner: string, k: ReturnType<typeof key>, o: { now?: Date; limit?: number } = {}, resolve: () => typeof REPO = () => REPO) =>
    createCampaign(input(owner), resolve, { ...o, key: k });
  // each test makes one owner's keys file at most (the folder is emptied before each test)
  const keysFile = () => join(campaignsDir(), "keys", readdirSync(join(campaignsDir(), "keys")).filter((n) => n.endsWith(".json"))[0]!);

  it("a repeat returns the same campaign: one file, replayed, no repository lookup", () => {
    const first = keyed(ANN, key());
    const resolve = vi.fn(() => REPO);
    const again = keyed(ANN, key(), {}, resolve);
    expect(first.ok && again.ok && again.campaign.id === first.campaign.id).toBe(true);
    expect(again.ok && again.replayed).toBe(true);
    expect(resolve).not.toHaveBeenCalled();
    expect(listCampaigns()).toHaveLength(1);
  });
  it("another request with the same key is refused; another owner makes its own campaign", () => {
    keyed(ANN, key());
    expect(keyed(ANN, key("key-number-one", "b".repeat(64)))).toEqual({ ok: false, why: "key-reused" });
    const bob = keyed(BOB, key());
    expect(bob.ok && !bob.replayed).toBe(true);
    expect(listCampaigns()).toHaveLength(2);
  });
  it("a deleted campaign, or one whose file never came to be, is made again", () => {
    const first = keyed(ANN, key());
    if (!first.ok) throw new Error("not made");
    deleteCampaign(first.campaign.id, () => true);
    const second = keyed(ANN, key());
    expect(second.ok && second.campaign.id !== first.campaign.id && !second.replayed).toBe(true);
    if (!second.ok) throw new Error("not made");
    rmSync(fileOf(second.campaign.id)); // a stop between the key and the campaign
    const third = keyed(ANN, key());
    expect(third.ok && third.campaign.id !== second.campaign.id).toBe(true);
    expect(listCampaigns()).toHaveLength(1);
  });
  it("a refusal at the limit saves no key; a repeat at the limit still answers", () => {
    keyed(ANN, key("first-key-1"), { limit: 1 });
    expect(keyed(ANN, key("second-key-2"), { limit: 1 })).toEqual({ ok: false, why: "limit" });
    expect(keyed(ANN, key("first-key-1"), { limit: 1 })).toMatchObject({ ok: true, replayed: true });
    expect(JSON.parse(readFileSync(keysFile(), "utf8")).keys).toHaveLength(1);
  });
  it("the keys file is private, holds no raw key, and drops a key after a day", () => {
    const t0 = new Date("2026-03-01T00:00:00Z");
    keyed(ANN, key("raw-looking-value"), { now: t0 });
    const file = keysFile();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).not.toContain("raw-looking-value");
    const later = new Date(t0.getTime() + 24 * 3600_000 + 1);
    const again = keyed(ANN, key("raw-looking-value"), { now: later });
    expect(again.ok && again.replayed).toBeUndefined();
    expect(JSON.parse(readFileSync(file, "utf8")).keys).toHaveLength(1);
  });
  it("a retry of a campaign whose file is damaged writes nothing and makes no second campaign", () => {
    const first = keyed(ANN, key("damaged-retry-1"));
    if (!first.ok) throw new Error("not made");
    const file = fileOf(first.campaign.id);
    const keysBefore = readFileSync(keysFile(), "utf8");
    writeFileSync(file, "{broken");
    expect(() => keyed(ANN, key("damaged-retry-1"))).toThrow(StoreError);
    expect(readFileSync(file, "utf8")).toBe("{broken");
    expect(readFileSync(keysFile(), "utf8")).toBe(keysBefore);
    expect(readdirSync(campaignsDir()).filter((n) => n.endsWith(".json"))).toEqual([`${first.campaign.id}.json`]);
  });
  it("a live key is never dropped: at capacity a new keyed create is refused and an early key still replays", () => {
    const early = keyed(ANN, key("early-key-001"));
    if (!early.ok) throw new Error("not made");
    // churn: each keyed draft is deleted again, so only the keys fill up (one live key per create)
    for (let i = 1; i < 500; i += 1) {
      const r = keyed(ANN, key(`churn-key-${String(i).padStart(3, "0")}`));
      if (!r.ok) throw new Error("not made");
      deleteCampaign(r.campaign.id, () => true);
    }
    expect(() => keyed(ANN, key("over-capacity-1"))).toThrow(StoreError);
    expect(keyed(ANN, key("early-key-001"))).toMatchObject({ ok: true, replayed: true, campaign: { id: early.campaign.id } });
  });
  it("a damaged keys file is kept and the create fails with a StoreError (no second campaign)", () => {
    keyed(ANN, key());
    const file = keysFile();
    writeFileSync(file, "{not json");
    let err: unknown;
    try {
      keyed(ANN, key());
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(StoreError);
    expect((err as Error).message).not.toContain("/");
    expect(readFileSync(file, "utf8")).toBe("{not json");
    expect(listCampaigns()).toHaveLength(1);
    expect(createCampaign(input(ANN), () => REPO).ok).toBe(true);
  });
});
