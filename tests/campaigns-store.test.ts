import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { StoreError } from "../src/auth/store.js";
import { CampaignInputError, type Campaign } from "../src/campaigns/model.js";
import { campaignRepoNames, campaignsDir, createCampaign, deleteCampaign, listCampaigns, readCampaign, updateCampaign } from "../src/campaigns/store.js";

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

describe("campaignRepoNames", () => {
  it("lists the unique names of one owner only", () => {
    made(ANN);
    made(ANN);
    createCampaign(input(BOB), () => [{ name: "bob/app", repoId: "b" }]);
    expect(campaignRepoNames(ANN)).toEqual(["acme/app"]);
    expect(campaignRepoNames(BOB)).toEqual(["bob/app"]);
  });
});
