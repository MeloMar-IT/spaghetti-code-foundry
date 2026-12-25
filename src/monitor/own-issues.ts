// Issues a marker may be taken up from (#1807). A marker is a line anyone can copy into an issue, and a product repository has
// outside authors, so an issue with one of the given markers counts only when the account gh acts as wrote it.
import { currentGhSession, ghActsAsApp, type RestIssue } from "../github.js";
import { storeFor } from "../stories/store.js";
import { hashIn } from "./story.js";

/**
 * `issues` without the ones that carry one of `hashes` but were written by someone else. Issues without such a marker are kept as
 * they are. Throws (so the caller stays pending, and nothing is taken up or made) only when the account itself cannot be told.
 */
export async function ownMarked(repo: string, issues: RestIssue[], hashes: ReadonlySet<string>, timeoutMs: number): Promise<RestIssue[]> {
  const isMarked = (i: RestIssue): boolean => {
    const h = hashIn(i.body ?? undefined);
    return h !== undefined && hashes.has(h);
  };
  if (!issues.some(isMarked)) return issues;
  const unknown = "an issue with the marker was found, but the account that acts here cannot be read";
  let login: string;
  if (ghActsAsApp()) {
    // A GitHub App has no `user` to ask: its issues are written by its bot, `<slug>[bot]`, which the session of the sign-in knows.
    login = (currentGhSession()?.login ?? "").trim().toLowerCase();
  } else {
    const store = storeFor(repo);
    if (!store.stepLogin) throw new Error(unknown);
    login = (await store.stepLogin(timeoutMs)).trim().toLowerCase();
  }
  if (!login) throw new Error(unknown);
  return issues.filter((i) => !isMarked(i) || i.user?.login?.toLowerCase() === login);
}
