import { findOwnedProject, findOwnedRepo, type RepoRecord } from "../auth/repos.js";
import { hostOfRepoName } from "../code-platforms/stored-host.js";

/**
 * The account's own record of a run's repository name. A name mapped to a plugin platform host (#2008) is looked up on that host
 * only, so a github.com namesake never stands in for it; any other name is looked up as `findOwnedProject` does. Throws like the
 * lookups it uses, so a caller that checks a permission fails closed.
 */
export function ownedRunRecord(owner: string, name: string): RepoRecord | undefined {
  const host = hostOfRepoName(name);
  return host === undefined ? findOwnedProject(owner, name) : findOwnedRepo(owner, name, host);
}
