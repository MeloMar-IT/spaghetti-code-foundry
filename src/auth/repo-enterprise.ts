import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { StoreError, dataHome, readJsonFile, writeJsonFile } from "./store.js";

/**
 * Which repository records are on a GitHub Enterprise Server host (#1860). The Foundry records it when a record is added or
 * its sign-in is changed while its host is a listed host, and at each start for the records of a listed host it has not
 * seen (an older version may have written them). Kept beside `repos.json`, which an older version must still read as it is.
 *  - `ids`: records on such a host, any method (the run gate refuses a github.com run of the same name).
 *  - `githubTokens`: records whose method is "github-token", each with the credential it had when it was marked. A mark
 *    counts only for the record with that same credential, so a mark left behind by an interrupted or failed write never
 *    changes how a record is read: a change of the sign-in always comes with a new credential.
 */
export const enterpriseIdsPath = (): string => join(dataHome(), "repo-enterprise.json");

/** A record id and the credential it had when it was marked. */
export interface TokenRef {
  id: string;
  credentialId: string;
}

const IdSchema = z.string().min(1).max(100).regex(/^\S+$/);

// not strict: a field a later version adds must not stop this one
const FileSchema = z.object({
  version: z.literal(1),
  ids: z.array(IdSchema).max(100_000).default([]),
  githubTokens: z.array(z.object({ id: IdSchema, credentialId: IdSchema })).max(100_000).default([]),
});

export interface EnterpriseState {
  ids: Set<string>;
  githubTokens: TokenRef[];
}

const EMPTY = { version: 1 as const, ids: [] as string[], githubTokens: [] as TokenRef[] };

/** The file's lists. Throws a StoreError when the file is unreadable or broken. */
export function readEnterpriseIds(): EnterpriseState {
  const f = readJsonFile(enterpriseIdsPath(), FileSchema, EMPTY);
  return { ids: new Set(f.ids), githubTokens: f.githubTokens };
}

/** True when there is a file at all (it is written at every save and at every start, so its absence means "not yet"). */
export const enterpriseIdsExist = (): boolean => existsSync(enterpriseIdsPath());

/** The key of a token mark: one record and one credential. */
export const tokenRefKey = (id: string, credentialId: string): string => JSON.stringify([id, credentialId]);

/** The keys of a list of token marks. */
export const tokenKeys = (refs: readonly TokenRef[]): Set<string> => new Set(refs.map((t) => tokenRefKey(t.id, t.credentialId)));

/** For a read: a broken file counts as empty, and is logged. */
export function tryReadEnterpriseIds(): EnterpriseState {
  try {
    return readEnterpriseIds();
  } catch (e) {
    if (!(e instanceof StoreError)) throw e;
    console.error("repos: repo-enterprise.json unreadable — no record counts as Enterprise until it is fixed");
    return { ids: new Set(), githubTokens: [] };
  }
}

const byOrder = (a: string, b: string) => (a < b ? -1 : 1);

/** The token marks without duplicates, in a fixed order. */
function refsOf(refs: readonly TokenRef[]): TokenRef[] {
  const byKey = new Map(refs.map((t) => [tokenRefKey(t.id, t.credentialId), { id: t.id, credentialId: t.credentialId }] as const));
  return [...byKey.entries()].sort(([a], [b]) => byOrder(a, b)).map(([, t]) => t);
}

/** The file's text as a comparable value: the same order and no duplicates whatever the file holds. */
const normalized = (ids: Iterable<string>, refs: readonly TokenRef[]) => ({ ids: [...new Set(ids)].sort(byOrder), githubTokens: refsOf(refs) });

/** Writes the lists, only when they differ from the file's. The file is written even when both lists are empty. Only inside withAuthLock. */
export function writeEnterpriseIdsLocked(state: { ids: Iterable<string>; githubTokens: readonly TokenRef[] }): void {
  const next = normalized(state.ids, state.githubTokens);
  const now = readEnterpriseIds();
  if (enterpriseIdsExist() && JSON.stringify(normalized(now.ids, now.githubTokens)) === JSON.stringify(next)) return;
  writeJsonFile(enterpriseIdsPath(), { version: 1, ids: next.ids, githubTokens: next.githubTokens });
}
