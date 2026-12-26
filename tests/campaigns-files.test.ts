import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { StoreError } from "../src/auth/store.js";
import { campaignRecord, campaignsDir, countCampaigns, listCampaigns, MAX_CAMPAIGN_BYTES, readCampaign, refreshCampaignIndex, scanCampaigns } from "../src/campaigns/files.js";
import { createCampaign, deleteCampaign, updateCampaign } from "../src/campaigns/store.js";

// The read side of the campaign files (#1781): missing against damaged, and the owner index. Real files in the temporary data folder.

const reads = vi.hoisted(() => ({ n: 0 }));
vi.mock("node:fs", async (orig) => {
  const real = await orig<typeof import("node:fs")>();
  return {
    ...real,
    readFileSync: ((...a: Parameters<typeof real.readFileSync>) => {
      if (String(a[0]).includes("campaigns")) reads.n += 1;
      return real.readFileSync(...a);
    }) as typeof real.readFileSync,
  };
});

const ANN = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const REPO = [{ name: "acme/app", repoId: "r1" }];
const made = (owner = ANN, now?: Date) => {
  const r = createCampaign({ title: "T", text: "X", owner, workspace: "default" }, () => REPO, now ? { now } : {});
  if (!r.ok) throw new Error("not made");
  return r.campaign;
};
const fileOf = (id: string) => join(campaignsDir(), `${id}.json`);
const ID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

beforeEach(() => {
  rmSync(campaignsDir(), { recursive: true, force: true });
});

describe("campaignRecord", () => {
  it("tells a good file, a missing one and a bad id apart", () => {
    const c = made();
    expect(campaignRecord(c.id)).toEqual({ kind: "ok", campaign: c });
    expect(campaignRecord(ID_A)).toEqual({ kind: "missing" });
    expect(campaignRecord("../etc/passwd")).toEqual({ kind: "missing" });
  });
  it("gives the reason of each kind of damage", () => {
    mkdirSync(campaignsDir(), { recursive: true });
    const c = made();
    writeFileSync(fileOf(ID_A), "{not json");
    expect(campaignRecord(ID_A)).toEqual({ kind: "damaged", why: "not-json" });
    writeFileSync(fileOf(ID_A), JSON.stringify({ ...c, title: 5 }));
    expect(campaignRecord(ID_A)).toEqual({ kind: "damaged", why: "invalid" });
    writeFileSync(fileOf(ID_A), JSON.stringify(c)); // another id inside
    expect(campaignRecord(ID_A)).toEqual({ kind: "damaged", why: "invalid" });
    writeFileSync(fileOf(ID_A), "x".repeat(MAX_CAMPAIGN_BYTES + 1));
    expect(campaignRecord(ID_A)).toEqual({ kind: "damaged", why: "too-large" });
    symlinkSync(fileOf(c.id), fileOf(ID_B));
    expect(campaignRecord(ID_B)).toEqual({ kind: "damaged", why: "not-a-file" });
    rmSync(fileOf(ID_A));
    mkdirSync(fileOf(ID_A));
    expect(campaignRecord(ID_A)).toEqual({ kind: "damaged", why: "folder" });
  });
  it("readCampaign keeps its old contract: undefined for damage, a StoreError (no path) for a folder", () => {
    mkdirSync(campaignsDir(), { recursive: true });
    writeFileSync(fileOf(ID_A), "{not json");
    expect(readCampaign(ID_A)).toBeUndefined();
    expect(readCampaign(ID_B)).toBeUndefined();
    mkdirSync(fileOf(ID_B));
    try {
      readCampaign(ID_B);
      throw new Error("did not throw");
    } catch (e) {
      expect(e).toBeInstanceOf(StoreError);
      expect((e as Error).message).not.toContain("/");
    }
  });
});

describe("scanCampaigns", () => {
  it("lists the good ones newest first and the damaged ones with their reasons; other names are skipped", () => {
    const old = made(ANN, new Date("2026-01-01T00:00:00Z"));
    const fresh = made(BOB, new Date("2026-02-01T00:00:00Z"));
    writeFileSync(fileOf(ID_B), "{x");
    mkdirSync(fileOf(ID_A));
    writeFileSync(join(campaignsDir(), "not-an-id.json"), "{x");
    writeFileSync(join(campaignsDir(), `.${old.id}.json.abc.tmp`), "{x");
    mkdirSync(join(campaignsDir(), "keys"), { recursive: true });
    const s = scanCampaigns();
    expect(s.campaigns.map((c) => c.id)).toEqual([fresh.id, old.id]);
    expect(s.damaged).toEqual([{ id: ID_A, why: "folder" }, { id: ID_B, why: "not-json" }]);
    expect(listCampaigns().map((c) => c.id)).toEqual([fresh.id, old.id]);
  });
  it("is empty when there is no folder", () => {
    expect(scanCampaigns()).toEqual({ campaigns: [], damaged: [] });
  });
  it("never writes over or deletes a damaged file", () => {
    mkdirSync(campaignsDir(), { recursive: true });
    writeFileSync(fileOf(ID_A), "{not json");
    scanCampaigns();
    expect(updateCampaign(ID_A, { title: "N" }, undefined, () => true)).toEqual({ ok: false, why: "missing" });
    expect(deleteCampaign(ID_A, () => true)).toEqual({ ok: false, why: "missing" });
    expect(readFileSync(fileOf(ID_A), "utf8")).toBe("{not json");
  });
});

describe("the owner index", () => {
  it("reads no campaign file for a count when it is warm, one for a new campaign", () => {
    made();
    made(BOB);
    refreshCampaignIndex();
    reads.n = 0;
    expect(countCampaigns(ANN)).toBe(1);
    expect(reads.n).toBe(0);
    const c = made();
    writeFileSync(fileOf(ID_A), JSON.stringify({ ...c, id: ID_A }));
    reads.n = 0;
    expect(countCampaigns(ANN)).toBe(3);
    expect(reads.n).toBe(2); // the campaign made after the warm-up, and the copied file
    reads.n = 0;
    expect(countCampaigns(ANN)).toBe(3);
    expect(reads.n).toBe(0);
  });
  it("drops a deleted file and reads a replaced one again", () => {
    const c = made();
    refreshCampaignIndex();
    expect(countCampaigns(ANN)).toBe(1);
    rmSync(fileOf(c.id));
    writeFileSync(fileOf(c.id), JSON.stringify({ ...c, owner: BOB }));
    reads.n = 0;
    expect(countCampaigns(ANN)).toBe(0);
    expect(countCampaigns(BOB)).toBe(1);
    expect(reads.n).toBe(1);
    rmSync(fileOf(c.id));
    expect(countCampaigns(BOB)).toBe(0);
  });
  it("lists an owner's campaigns reading only that owner's files", () => {
    made();
    made();
    made(BOB);
    refreshCampaignIndex();
    reads.n = 0;
    expect(scanCampaigns({ owner: BOB }).campaigns.map((c) => c.owner)).toEqual([BOB]);
    expect(reads.n).toBe(1);
    expect(scanCampaigns({ owner: BOB }).damaged).toEqual([]);
    writeFileSync(fileOf(ID_B), "{x");
    expect(scanCampaigns({ owner: BOB }).damaged).toEqual([{ id: ID_B, why: "not-json" }]);
  });
});
