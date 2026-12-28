// Issues a marker may be taken up from (#1807). A marker is a line anyone can copy into an issue, and a product repository has
// outside authors, so an issue with one of the given markers counts only when the account gh acts as wrote it, or the account
// that was saved with that same marker before the issue was made (#1921: the sign-in may have changed since).
import { currentGhSession, ghActsAsApp, type RestIssue } from "../github.js";
import { storeFor } from "../stories/store.js";
import { hashIn } from "./story.js";

/**
 * The login of the account gh acts as, in lower case. Undefined when it cannot be told (a GitHub App without a session login, a
 * store that cannot ask, an empty answer). Throws when the call itself fails.
 */
export async function actingLogin(repo: string, timeoutMs: number): Promise<string | undefined> {
  let login: string;
  if (ghActsAsApp()) {
    // A GitHub App has no `user` to ask: its issues are written by its bot, `<slug>[bot]`, which the session of the sign-in knows.
    login = (currentGhSession()?.login ?? "").trim().toLowerCase();
  } else {
    const store = storeFor(repo);
    if (!store.stepLogin) return undefined;
    login = (await store.stepLogin(timeoutMs)).trim().toLowerCase();
  }
  return login || undefined;
}

/**
 * The login of the account gh acts as, in lower case. Throws when it cannot be read (the call fails, an empty answer, an App
 * without a session login): nothing may be made then (#2004).
 */
export async function requiredLogin(repo: string, timeoutMs: number): Promise<string> {
  const base = "the account that acts here cannot be read, so nothing is made";
  let login: string | undefined;
  try {
    login = await actingLogin(repo, timeoutMs);
  } catch (e) {
    const first = (e instanceof Error ? e.message : String(e)).split("\n")[0]?.trim() ?? "";
    throw new Error(first ? `${base}: ${first}` : base, { cause: e });
  }
  if (!login) throw new Error(base);
  return login;
}

/**
 * `issues` without the ones that carry one of `hashes` but were written by someone else. Issues without such a marker are kept as
 * they are. `accepted` maps a marker hash to the login saved with that marker: an issue with that marker by that login is kept
 * too, and it needs no call for the current account. Throws (so the caller stays pending, and nothing is taken up or made) only
 * when the account itself cannot be told and an issue needs it.
 */
export async function ownMarked(repo: string, issues: RestIssue[], hashes: ReadonlySet<string>, timeoutMs: number, accepted?: ReadonlyMap<string, string>): Promise<RestIssue[]> {
  const markerOf = (i: RestIssue): string | undefined => {
    const h = hashIn(i.body ?? undefined);
    return h !== undefined && hashes.has(h) ? h : undefined;
  };
  const authorOf = (i: RestIssue): string | undefined => i.user?.login?.toLowerCase();
  const savedLogin = (i: RestIssue, h: string): boolean => {
    const by = accepted?.get(h);
    return by !== undefined && by === authorOf(i);
  };
  const needLogin = issues.some((i) => {
    const h = markerOf(i);
    return h !== undefined && !savedLogin(i, h);
  });
  if (!needLogin) return issues;
  const login = await actingLogin(repo, timeoutMs);
  if (!login) throw new Error("an issue with the marker was found, but the account that acts here cannot be read");
  return issues.filter((i) => {
    const h = markerOf(i);
    return h === undefined || authorOf(i) === login || savedLogin(i, h);
  });
}
