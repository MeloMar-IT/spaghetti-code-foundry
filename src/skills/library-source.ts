import { skillLibraryFor } from "../auth/repo-settings.js";
import { tryParseRepoUrl } from "../auth/repo-url.js";
import { listAllRepos, type RepoRecord } from "../auth/repos.js";
import { loadConfig, type Config } from "../config.js";
import { COMMUNITY_REPOSITORIES } from "./community-rules.js";
import { connectorProblems } from "./connectors.js";
import { accessRecord } from "./source-access-rules.js";
import { OWNER_RE, SOURCE_LICENCES, type SkillLibrarySource, type SourcesRead } from "./sources.js";

// The owner's own skill library as a source (#2146): when skills.authoring.repository names a registered repository that is marked
// as a skill library, the offline skill commands see one more enabled first-party source. It is derived, never written to
// skill-sources.yaml or to a pull request. Fails closed: any doubt means no source.

export const LIBRARY_SOURCE_ID = "skill-library";

/** The derived source, or undefined when the repository is not set, not registered as a skill library, or not usable as first-party. */
export function librarySource(skills: Pick<Config["skills"], "authoring">, records: readonly RepoRecord[]): SkillLibrarySource | undefined {
  const repo = skills.authoring.repository.trim();
  if (!repo) return undefined;
  if (!skillLibraryFor(repo, records)) return undefined;
  const p = tryParseRepoUrl(`https://github.com/${repo}`);
  if (!p || p.scheme !== "https") return undefined;
  if (COMMUNITY_REPOSITORIES.includes(p.key)) return undefined;
  const owner = `@${repo.split("/")[0] ?? ""}`;
  if (!OWNER_RE.test(owner)) return undefined;
  const licence = { allow: [...SOURCE_LICENCES] };
  const paths = ["skills"];
  if (connectorProblems({ repositoryKey: p.key, paths, adapter: "agent-skills", trust: "first-party", licence }).length > 0) return undefined;
  const app = "record" in accessRecord({ repositoryKey: p.key }, records);
  return {
    id: LIBRARY_SOURCE_ID,
    repository: p.url,
    repositoryKey: p.key,
    status: "enabled",
    ref: { track: "main" },
    paths,
    adapter: "agent-skills",
    trust: "first-party",
    licence,
    // The due sweep checks the library daily (#2147); the readers of #2146 ignore the cadence.
    update: { cadence: "daily" },
    ...(app ? { access: { repo } } : {}),
    owner,
  };
}

const COLLISION = "the source skill-library in skill-sources.yaml names another repository; the skill library of skills.authoring.repository is not added";

/** Adds the derived source to a read. A file entry for the same repository (any status) wins; so does the id on another repository. */
export function withLibrarySource(read: SourcesRead, src?: SkillLibrarySource): SourcesRead {
  if (!src || read.state === "invalid") return read;
  if (read.state === "none") return { state: "ok", manifest: { schema: 1, sources: [src] } };
  if (read.manifest.sources.some((s) => s.repositoryKey === src.repositoryKey || s.id === src.id)) return read;
  return { state: "ok", manifest: { ...read.manifest, sources: [...read.manifest.sources, src] } };
}

/** The NOTE text (without "NOTE ") when the file uses the id of the library for another repository. */
export function libraryNote(read: SourcesRead, src?: SkillLibrarySource): string | undefined {
  if (!src || read.state !== "ok") return undefined;
  if (read.manifest.sources.some((s) => s.repositoryKey === src.repositoryKey)) return undefined;
  return read.manifest.sources.some((s) => s.id === src.id) ? COLLISION : undefined;
}

/** `withLibrarySource`, and prints the collision NOTE through `out`. */
export function addLibrarySource(read: SourcesRead, src: SkillLibrarySource | undefined, out?: (line: string) => void): SourcesRead {
  const note = libraryNote(read, src);
  if (note !== undefined) out?.(`NOTE ${note}`);
  return withLibrarySource(read, src);
}

/** `addLibrarySource`, and the derived source itself when it was added (a file entry did not take its place). */
export function addedLibrary(read: SourcesRead, src: SkillLibrarySource | undefined, out?: (line: string) => void): { read: SourcesRead; library?: SkillLibrarySource } {
  const merged = addLibrarySource(read, src, out);
  if (src && merged.state === "ok" && merged.manifest.sources.includes(src)) return { read: merged, library: src };
  return { read: merged };
}

/** The derived source of this computer's config and repository list. Never throws. */
export function ownLibrarySource(o: { config?: () => Pick<Config, "skills">; repos?: () => readonly RepoRecord[] } = {}): SkillLibrarySource | undefined {
  try {
    return librarySource((o.config ?? loadConfig)().skills, (o.repos ?? listAllRepos)());
  } catch {
    return undefined;
  }
}
