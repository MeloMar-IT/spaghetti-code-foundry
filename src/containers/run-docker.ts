import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { findLocalRepo, repoIdsOf, type RepoRecord } from "../auth/repos.js";
import { isLocalRepoName } from "../auth/local-name.js";
import { githubNameOf } from "../auth/repo-url.js";
import { dataHome, readJsonFile, withAuthLock, writeJsonFile } from "../auth/store.js";

/**
 * The switch "Docker for tests in run containers" (#1240, epic #1231): which repositories may give their run containers a
 * Docker of their own. Stored in `run-docker.json` (not in `repos.json`: its schema is strict, so an older version could not read
 * a new field). A missing file means off for every repository; an unreadable file means off. The file is not strict.
 * The switch is repository-wide: for a GitHub repository, "on" means that any record of it is in the list.
 */

export const runDockerPath = (): string => join(dataHome(), "run-docker.json");

export const RUN_DOCKER_TRADE_OFF =
  "Runs of this repository get a Docker of their own inside their run container, removed with the run. To run it, their sandbox is loosened: no seccomp or AppArmor profile, and the rights to map users. The host's Docker is never shared. It works only when containers.runs is on and the image has rootless Docker.";

const FileSchema = z.object({ version: z.literal(1), allowed: z.array(z.string().min(1).max(100)).max(100_000) });

/** The record ids that are allowed. A missing file gives an empty set; a broken one throws. */
export function readRunDockerAllowed(): Set<string> {
  return new Set(readJsonFile(runDockerPath(), FileSchema, { version: 1 as const, allowed: [] }).allowed);
}

/** The ids of every record of the same repository as this one (a local project: itself only). Throws like `repoIdsOf`. */
export function idsOfRecord(rec: Pick<RepoRecord, "id" | "url">): string[] {
  const gh = githubNameOf(rec.url);
  const ids = gh === undefined ? [] : repoIdsOf(gh);
  return ids.includes(rec.id) ? ids : [...ids, rec.id];
}

/** The effective state of a record: any record of the same repository is allowed. */
export function recordRunDockerOn(rec: Pick<RepoRecord, "id" | "url">, allowed: ReadonlySet<string>): boolean {
  return idsOfRecord(rec).some((id) => allowed.has(id));
}

/** Turns it on (adds `id`) or off (removes every id of `all`). `changed` tells whether the stored state differs now. */
export function setRepoRunDocker(ids: { id: string; all: readonly string[] }, on: boolean): { on: boolean; changed: boolean } {
  return withAuthLock(() => {
    const allowed = readRunDockerAllowed();
    let changed = false;
    if (on) {
      changed = !allowed.has(ids.id);
      allowed.add(ids.id);
    } else {
      for (const id of [...ids.all, ids.id]) changed = allowed.delete(id) || changed;
    }
    if (!changed) return { on, changed: false };
    if (!allowed.size && !existsSync(runDockerPath())) return { on, changed: true };
    writeJsonFile(runDockerPath(), { version: 1, allowed: [...allowed].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) });
    return { on, changed: true };
  });
}

/**
 * Whether the run with these variables gets a Docker of its own. A `local:…` name is looked up as a local record; a GitHub name
 * counts when any record of it is allowed; otherwise `repo_id`. Any error means off (fail closed).
 */
export function runDockerAllowed(vars: Readonly<Record<string, string>> | undefined): boolean {
  try {
    if (!vars) return false;
    const allowed = readRunDockerAllowed();
    if (allowed.size === 0) return false;
    const name = vars.github_repo;
    if (name) {
      if (isLocalRepoName(name)) {
        const rec = findLocalRepo(name);
        return rec !== undefined && allowed.has(rec.id);
      }
      const gh = githubNameOf(name) ?? githubNameOf(`https://github.com/${name}`);
      if (gh !== undefined) return repoIdsOf(gh).some((id) => allowed.has(id));
    }
    return vars.repo_id !== undefined && vars.repo_id !== "" && allowed.has(vars.repo_id);
  } catch {
    return false;
  }
}
