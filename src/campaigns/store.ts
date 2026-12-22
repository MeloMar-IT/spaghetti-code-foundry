import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { dataHome, StoreError, withAuthLock } from "../auth/store.js";
import { writeAtomic } from "../engine/policy-store.js";
import { CAMPAIGN_ID_RE, CampaignSchema, DRAFT, DRY_RUN, DRY_RUN_LIMITS, type Campaign, type CampaignRepo } from "./model.js";

/**
 * The campaign files (#1761): `<data folder>/campaigns/<id>.json`, one each. A read takes no lock (every write is one atomic
 * rename). A write runs under the account lock and does its repository check (`resolve`) inside it, so a transfer or a
 * workspace change cannot slip in between the check and the save. Every file-system failure is a StoreError with the error
 * code only: no path reaches an answer.
 */

export const campaignsDir = (): string => join(dataHome(), "campaigns");
export const MAX_CAMPAIGN_BYTES = 512 * 1024;
export const MAX_CAMPAIGNS_PER_OWNER = 500;

const FOLDER = "campaigns";
const codeOf = (e: unknown): string => (e as NodeJS.ErrnoException | undefined)?.code ?? "error";
const fail = (kind: "cannot-write" | "unreadable", e: unknown): StoreError => new StoreError(kind, FOLDER, `failed (${codeOf(e)})`);
const fileOf = (id: string): string => join(campaignsDir(), `${id}.json`);

/** Makes the folder (mode 0700); it must be a real folder, not a link or a file. */
function ensureDir(): string {
  const dir = campaignsDir();
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (e) {
    throw fail("cannot-write", e);
  }
  let isDir: boolean;
  try {
    isDir = lstatSync(dir).isDirectory();
  } catch (e) {
    throw fail("cannot-write", e);
  }
  if (!isDir) throw new StoreError("cannot-write", FOLDER, "is not a folder");
  return dir;
}

/** The campaign of an id; undefined when it is not there or is not a valid campaign. Other failures are a StoreError. */
export function readCampaign(id: string): Campaign | undefined {
  if (!CAMPAIGN_ID_RE.test(id)) return undefined;
  const file = fileOf(id);
  let text: string;
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.size > MAX_CAMPAIGN_BYTES) {
      if (st.isDirectory()) throw Object.assign(new Error("is a folder"), { code: "EISDIR" });
      return undefined;
    }
    text = readFileSync(file, "utf8");
  } catch (e) {
    const code = codeOf(e);
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw fail("unreadable", e);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  const parsed = CampaignSchema.safeParse(json);
  return parsed.success && parsed.data.id === id ? parsed.data : undefined;
}

const newestFirst = (a: Campaign, b: Campaign): number => (a.created === b.created ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.created < b.created ? 1 : -1);

/** Every valid campaign, newest first. A broken file is skipped. */
export function listCampaigns(): Campaign[] {
  let names: string[];
  try {
    names = readdirSync(campaignsDir());
  } catch (e) {
    if (codeOf(e) === "ENOENT") return [];
    throw fail("unreadable", e);
  }
  const out: Campaign[] = [];
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    const c = readCampaign(n.slice(0, -".json".length));
    if (c) out.push(c);
  }
  return out.sort(newestFirst);
}

/** The repository names in the campaigns of one account (for the service-account guard). */
export function campaignRepoNames(owner: string): string[] {
  const names = new Set<string>();
  for (const c of listCampaigns()) if (c.owner === owner) for (const r of c.repos) names.add(r.name);
  return [...names];
}

type Options = { onUnlockFailed?: (e: StoreError) => void };
export type NewCampaign = Pick<Campaign, "title" | "text" | "owner" | "workspace">;
export type CampaignChange = Partial<Pick<Campaign, "title" | "text">>;
export type Refused = { ok: false; why: "missing" | "not-draft" };

function write(c: Campaign): void {
  try {
    writeAtomic(fileOf(c.id), JSON.stringify(c, null, 2) + "\n");
  } catch (e) {
    throw fail("cannot-write", e);
  }
}

/** Makes a draft. `resolve` runs under the lock, before the save; it may throw to refuse. */
export function createCampaign(
  input: NewCampaign,
  resolve: () => CampaignRepo[],
  o: Options & { now?: Date; limit?: number } = {},
): { ok: true; campaign: Campaign } | { ok: false; why: "limit" } {
  return withAuthLock(
    () => {
      ensureDir();
      if (listCampaigns().filter((c) => c.owner === input.owner).length >= (o.limit ?? MAX_CAMPAIGNS_PER_OWNER)) return { ok: false as const, why: "limit" as const };
      const repos = resolve();
      const campaign: Campaign = { version: 1, id: randomUUID(), ...input, created: (o.now ?? new Date()).toISOString(), state: DRAFT, repos };
      write(campaign);
      return { ok: true as const, campaign };
    },
    undefined,
    o.onUnlockFailed,
  );
}

/** Changes a draft. `may` says whether the caller sees it; `resolve` (when given) makes the new repositories, under the lock. */
export function updateCampaign(
  id: string,
  change: CampaignChange,
  resolve: ((c: Campaign) => CampaignRepo[]) | undefined,
  may: (c: Campaign) => boolean,
  o: Options = {},
): { ok: true; campaign: Campaign } | Refused {
  return withAuthLock(
    () => {
      const c = readCampaign(id);
      if (!c || !may(c)) return { ok: false as const, why: "missing" as const };
      if (c.state !== DRAFT) return { ok: false as const, why: "not-draft" as const };
      const repos = resolve ? resolve(c) : c.repos;
      const next: Campaign = { ...c, ...change, repos };
      ensureDir();
      write(next);
      return { ok: true as const, campaign: next };
    },
    undefined,
    o.onUnlockFailed,
  );
}

export type StartClaim = { ok: true; campaign: Campaign } | Refused;

/**
 * The claim of a start (#1762): a draft becomes `dry_run`, with `dryRun` and `started` saved, under the account lock. It is the only guard
 * against two starts, also across processes: after it the state is no longer `draft`, so a second start is refused.
 */
export function beginDryRun(id: string, dryRun: number | undefined, may: (c: Campaign) => boolean, o: Options & { now?: Date } = {}): StartClaim {
  return withAuthLock(
    () => {
      const c = readCampaign(id);
      if (!c || !may(c)) return { ok: false as const, why: "missing" as const };
      if (c.state !== DRAFT) return { ok: false as const, why: "not-draft" as const };
      const next: Campaign = { ...c, state: DRY_RUN, dryRun: dryRun ?? DRY_RUN_LIMITS.default, started: (o.now ?? new Date()).toISOString() };
      ensureDir();
      write(next);
      return { ok: true as const, campaign: next };
    },
    undefined,
    o.onUnlockFailed,
  );
}

/** How the filing of one repository ended: the story's number (and link), or why there is none. */
export type FilingRecord = { filing: "filed"; issue: number; url?: string } | { filing: "not_watched" | "failed"; reason: string };

/** Saves the filing of one repository, under the lock, from a fresh read. undefined when the campaign or the repository is gone. */
export function recordFiling(id: string, repoId: string, rec: FilingRecord, o: Options = {}): Campaign | undefined {
  return withAuthLock(
    () => {
      const c = readCampaign(id);
      if (!c || !c.repos.some((r) => r.repoId === repoId)) return undefined;
      const repos = c.repos.map((r): CampaignRepo => {
        if (r.repoId !== repoId) return r;
        const { reason: _reason, issue: _issue, url: _url, ...rest } = r;
        if (rec.filing === "filed") return { ...rest, filing: "filed", issue: rec.issue, ...(rec.url !== undefined ? { url: rec.url } : {}) };
        return { ...rest, filing: rec.filing, reason: rec.reason };
      });
      const next: Campaign = { ...c, repos };
      ensureDir();
      write(next);
      return next;
    },
    undefined,
    o.onUnlockFailed,
  );
}

/** Deletes a draft. */
export function deleteCampaign(id: string, may: (c: Campaign) => boolean, o: Options = {}): { ok: true } | Refused {
  return withAuthLock(
    () => {
      const c = readCampaign(id);
      if (!c || !may(c)) return { ok: false as const, why: "missing" as const };
      if (c.state !== DRAFT) return { ok: false as const, why: "not-draft" as const };
      try {
        rmSync(fileOf(id));
      } catch (e) {
        if (codeOf(e) === "ENOENT") return { ok: false as const, why: "missing" as const };
        throw fail("cannot-write", e);
      }
      return { ok: true as const };
    },
    undefined,
    o.onUnlockFailed,
  );
}
