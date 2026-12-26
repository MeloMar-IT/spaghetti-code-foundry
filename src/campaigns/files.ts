import { lstatSync, readdirSync, readFileSync, type Stats } from "node:fs";
import { join } from "node:path";
import { dataHome, StoreError } from "../auth/store.js";
import { CAMPAIGN_ID_RE, CampaignSchema, type Campaign } from "./model.js";

/**
 * The read side of the campaign files (#1781): `<data folder>/campaigns/<id>.json`. A read takes no lock (every write is one atomic
 * rename). A file that is not there is told apart from one that is damaged; a damaged file is never written over or deleted. Every
 * file-system failure is a StoreError with the error code only: no path reaches an answer.
 */

export const campaignsDir = (): string => join(dataHome(), "campaigns");
export const MAX_CAMPAIGN_BYTES = 512 * 1024;

export const FOLDER = "campaigns";
export const codeOf = (e: unknown): string => (e as NodeJS.ErrnoException | undefined)?.code ?? "error";
export const fail = (kind: "cannot-write" | "unreadable", e: unknown): StoreError => new StoreError(kind, FOLDER, `failed (${codeOf(e)})`);
const fileOf = (id: string): string => join(campaignsDir(), `${id}.json`);

export type DamageReason = "not-json" | "invalid" | "too-large" | "not-a-file" | "folder";
export type CampaignRecord = { kind: "ok"; campaign: Campaign } | { kind: "missing" } | { kind: "damaged"; why: DamageReason };
export type DamagedFile = { id: string; why: DamageReason };

/** What is in the file of an id: the campaign, nothing, or a damaged file (with the reason). Other failures are a StoreError. */
export function campaignRecord(id: string): CampaignRecord {
  if (!CAMPAIGN_ID_RE.test(id)) return { kind: "missing" };
  const file = fileOf(id);
  let text: string;
  try {
    const st = lstatSync(file);
    if (st.isDirectory()) return { kind: "damaged", why: "folder" };
    if (!st.isFile()) return { kind: "damaged", why: "not-a-file" };
    if (st.size > MAX_CAMPAIGN_BYTES) return { kind: "damaged", why: "too-large" };
    text = readFileSync(file, "utf8");
  } catch (e) {
    const code = codeOf(e);
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    throw fail("unreadable", e);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { kind: "damaged", why: "not-json" };
  }
  const parsed = CampaignSchema.safeParse(json);
  return parsed.success && parsed.data.id === id ? { kind: "ok", campaign: parsed.data } : { kind: "damaged", why: "invalid" };
}

/** The campaign of an id; undefined when it is not there or is damaged. A folder in its place, and other failures, are a StoreError. */
export function readCampaign(id: string): Campaign | undefined {
  const r = campaignRecord(id);
  if (r.kind === "ok") return r.campaign;
  if (r.kind === "damaged" && r.why === "folder") throw new StoreError("unreadable", FOLDER, "failed (EISDIR)");
  return undefined;
}

// ---- The owner index ----------------------------------------------------------------------------------------------------------
// In memory, per process and per folder. An entry is trusted while the inode, the time and the size of its file are the same
// (every write is an atomic rename, which gives a new inode), so only a new or a changed file is read again.

type Entry = { ino: number; mtimeMs: number; size: number; owner?: string; why?: DamageReason };
const indexes = new Map<string, Map<string, Entry>>();

const same = (e: Entry, st: Stats): boolean => e.ino === st.ino && e.mtimeMs === st.mtimeMs && e.size === st.size;

/** Brings the index of the folder up to date: one `readdir`, one `lstat` per file, and a read of the files that are new or changed. */
export function refreshCampaignIndex(): void {
  indexNow();
}

function indexNow(): Map<string, Entry> {
  const dir = campaignsDir();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (e) {
    indexes.delete(dir);
    if (codeOf(e) === "ENOENT") return new Map();
    throw fail("unreadable", e);
  }
  const old = indexes.get(dir) ?? new Map<string, Entry>();
  const next = new Map<string, Entry>();
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    const id = n.slice(0, -".json".length);
    if (!CAMPAIGN_ID_RE.test(id)) continue;
    let st: Stats;
    try {
      st = lstatSync(join(dir, n));
    } catch (e) {
      const code = codeOf(e);
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw fail("unreadable", e);
    }
    const have = old.get(id);
    if (have && same(have, st)) {
      next.set(id, have);
      continue;
    }
    const r = campaignRecord(id);
    if (r.kind === "missing") continue;
    const base = { ino: st.ino, mtimeMs: st.mtimeMs, size: st.size };
    next.set(id, r.kind === "ok" ? { ...base, owner: r.campaign.owner } : { ...base, why: r.why });
  }
  indexes.set(dir, next);
  return next;
}

/** How many campaigns an account owns. With a warm index no campaign file is read. */
export function countCampaigns(owner: string): number {
  let n = 0;
  for (const e of indexNow().values()) if (e.owner === owner) n += 1;
  return n;
}

const newestFirst = (a: Campaign, b: Campaign): number => (a.created === b.created ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.created < b.created ? 1 : -1);

/**
 * The valid campaigns, newest first (only the ones of `owner` when given: the other good files are not read), and every damaged file
 * with its reason. Damage is always reported, also for an owner filter: it comes from the index, so it costs no read, and the caller
 * decides who sees it (the server log names the id and reason only).
 */
export function scanCampaigns(o: { owner?: string } = {}): { campaigns: Campaign[]; damaged: DamagedFile[] } {
  const campaigns: Campaign[] = [];
  const damaged: DamagedFile[] = [];
  for (const [id, e] of indexNow()) {
    if (e.why !== undefined) {
      damaged.push({ id, why: e.why });
      continue;
    }
    if (o.owner !== undefined && e.owner !== o.owner) continue;
    const c = readCampaign(id);
    if (c) campaigns.push(c);
  }
  damaged.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { campaigns: campaigns.sort(newestFirst), damaged };
}

/** Every valid campaign, newest first. A damaged file is skipped (see `scanCampaigns`). */
export const listCampaigns = (): Campaign[] => scanCampaigns().campaigns;

/** The repository names in the campaigns of one account (for the service-account guard). */
export function campaignRepoNames(owner: string): string[] {
  const names = new Set<string>();
  for (const c of scanCampaigns({ owner }).campaigns) for (const r of c.repos) names.add(r.name);
  return [...names];
}
