import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { findLocalRepo, repoIdsOf, type RepoRecord } from "../auth/repos.js";
import { isLocalRepoName } from "../auth/local-name.js";
import { RepoError, githubNameOf } from "../auth/repo-url.js";
import { dataHome, readJsonFile, withAuthLock, writeJsonFile } from "../auth/store.js";
import { DIGEST_IMAGE_RE, type ContainersConfig } from "../config.js";
import { checkImageCall, ContainerRefusal } from "./args.js";
import { idsOfRecord } from "./run-docker.js";
import { PUBLISHED_RUN_PREFIX } from "./run-image.js";
import { BASE_VERSION_RE, IMAGE_ID_RE } from "./requests.js";

/**
 * The own run image of a repository (#1464, part 6 of #1239). The owner names an image by its digest; it is used only when an
 * administrator listed that exact reference in `containers.allowed_images`. The container service decides (it reads its own
 * config); the engine only says which image the repository names, then logs and records what the service reports.
 * The setting lives in `run-images.json` (not in `repos.json`: its schema is strict, so an older version could not read a new field).
 */

export const BASE_VERSION_LABEL = "com.spaghetti-code-foundry.base-version";
/** Prefixes of refusals that the engine passes on as they are (no "start `scf containers`" hint). */
export const IMAGE_NOT_ALLOWED_ERROR = "the run image of this repository is not allowed";
export const IMAGE_NOT_ON_BASE_ERROR = "the run image of this repository is not built on the base run image";

export const notAllowedText = (ref: string): string =>
  `${IMAGE_NOT_ALLOWED_ERROR} by an administrator: ${ref}; an administrator can add it to containers.allowed_images (Settings, Run containers)`;
export const notOnBaseText = (ref: string): string =>
  `${IMAGE_NOT_ON_BASE_ERROR}: ${ref} has no valid ${BASE_VERSION_LABEL} label; build it FROM ${PUBLISHED_RUN_PREFIX}-base:<version>`;

/** Only an exact entry of the list allows an image. */
export const imageAllowed = (allowed: readonly string[], ref: string): boolean => allowed.includes(ref);

/** A stored image is checked on every start only when it was chosen as a repository's own image (its `repo` flag, set at the start). */
export function pinNeedsAllow(stored: { repo?: true } | undefined): boolean {
  return stored?.repo === true;
}

/** The labels of an image, by its digest reference or its id. */
export function imageLabelsArgs(ref: string): string[] {
  if (typeof ref !== "string" || ref.length > 400 || !(DIGEST_IMAGE_RE.test(ref) || IMAGE_ID_RE.test(ref))) throw new ContainerRefusal("not a Docker image digest or id");
  return checkImageCall(["image", "inspect", "--format", "{{json .Config.Labels}}", ref]);
}

export type BaseVerdict = { kind: "not-on-base" } | { kind: "same" | "older" | "newer" | "unknown"; base: string };

const triple = (v: string): number[] => v.split("-")[0]!.split(".").map((n) => Number.parseInt(n, 10));

/** The label must hold a plain X.Y.Z; it is compared with the server's X.Y.Z (a suffix such as `-dev` is ignored). */
export function baseVerdict(labels: unknown, server: string | undefined): BaseVerdict {
  const raw = typeof labels === "object" && labels !== null ? (labels as Record<string, unknown>)[BASE_VERSION_LABEL] : undefined;
  if (typeof raw !== "string" || !BASE_VERSION_RE.test(raw)) return { kind: "not-on-base" };
  if (server === undefined) return { kind: "unknown", base: raw };
  const a = triple(raw);
  const b = triple(server);
  for (let i = 0; i < 3; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return { kind: x < y ? "older" : "newer", base: raw };
  }
  return { kind: "same", base: raw };
}

/** The line of the run log for an image on another base than this Foundry's; undefined when nothing is to be said. */
export function baseLine(ref: string, base: string, server: string | undefined): string | undefined {
  const v = baseVerdict({ [BASE_VERSION_LABEL]: base }, server);
  if (v.kind === "older") return `! run container: the run image ${ref} of this repository is built on the base run image ${base}; this Foundry uses ${server}. Build it again on the base run image ${server}.`;
  if (v.kind === "newer") return `! run container: the run image ${ref} of this repository is built on the base run image ${base}, which is newer than this Foundry (${server}). Update the Foundry.`;
  return undefined;
}

/** The body of `PUT repos/:id/run-image`: `{ image: string | null }`. Returns the image, or null for the Foundry's own. */
export function checkRunImageInput(body: unknown): string | null {
  const bad = (): never => {
    throw new RepoError("bad-settings", "the run image is named by its digest: name@sha256:… (64 hex characters)");
  };
  if (typeof body !== "object" || body === null || Array.isArray(body)) return bad();
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== "image") return bad();
  const v = (body as { image?: unknown }).image;
  if (v === null) return null;
  if (typeof v !== "string") return bad();
  const t = v.trim();
  if (t === "") return null;
  if (t.length > 400 || !DIGEST_IMAGE_RE.test(t)) return bad();
  return t;
}

// ── the store ──

export const runImagesPath = (): string => join(dataHome(), "run-images.json");

export interface RepoRunImage {
  image: string;
  base?: { version: string; at: string };
}

const EntrySchema = z.object({
  image: z.string().max(400),
  base: z.object({ version: z.string().max(50), at: z.string().max(40) }).optional(),
});
const FileSchema = z.object({ version: z.literal(1), repos: z.record(z.string().min(1).max(100), EntrySchema) });
const MAX_IDS = 100_000;

/** The stored images by record id. A missing file gives `{}`; a broken one throws. */
export function readRunImages(): Record<string, RepoRunImage> {
  return readJsonFile(runImagesPath(), FileSchema, { version: 1 as const, repos: {} }).repos;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The entries with their ids in order, so two states are equal whatever order they were built in. */
function sortedImages(repos: Record<string, RepoRunImage>): Record<string, RepoRunImage> {
  const sorted: Record<string, RepoRunImage> = {};
  for (const id of Object.keys(repos).sort(byText)) sorted[id] = repos[id]!;
  return sorted;
}

function writeRunImages(repos: Record<string, RepoRunImage>): void {
  writeJsonFile(runImagesPath(), { version: 1, repos: sortedImages(repos) });
}

/**
 * Names the image of a repository (or clears it with `null`). The setting is repository-wide: the entries of the other records
 * of the same GitHub repository are removed. `changed` tells whether the stored state differs now.
 */
export function setRepoRunImage(ids: { id: string; all: readonly string[] }, image: string | null): { image: string | null; changed: boolean } {
  return withAuthLock(() => {
    const repos = readRunImages();
    const before = JSON.stringify(sortedImages(repos));
    const previous = [...ids.all, ids.id].map((i) => repos[i]).find((e) => e !== undefined);
    for (const i of [...ids.all, ids.id]) delete repos[i];
    if (image !== null) {
      const keepBase = previous?.image === image && previous.base !== undefined;
      repos[ids.id] = { image, ...(keepBase && previous?.base ? { base: previous.base } : {}) };
      if (Object.keys(repos).length > MAX_IDS) throw new RepoError("limit", "too many repositories name a run image");
    }
    if (JSON.stringify(sortedImages(repos)) === before) return { image, changed: false };
    if (Object.keys(repos).length === 0 && !existsSync(runImagesPath())) return { image, changed: true };
    writeRunImages(repos);
    return { image, changed: true };
  });
}

/** The entry of a record: the entry of any record of the same repository counts. */
export function repoRunImageOf(rec: Pick<RepoRecord, "id" | "url">, images: Record<string, RepoRunImage> = readRunImages()): (RepoRunImage & { id: string }) | undefined {
  for (const id of idsOfRecord(rec)) {
    const e = images[id];
    if (e) return { ...e, id };
  }
  return undefined;
}

/**
 * The own image of the repository a run is for. `undefined`: none. `{error}`: the file cannot be read, or two records of the repository
 * name different images; a container run then fails (fail closed). A `local:…` name is looked up as a local record, a GitHub name as
 * any record of it, otherwise `repo_id`.
 */
export function repoRunImageFor(vars: Readonly<Record<string, string>> | undefined): { id: string; image: string } | { error: string } | undefined {
  if (!vars) return undefined;
  let images: Record<string, RepoRunImage>;
  try {
    images = readRunImages();
  } catch {
    return { error: "the run image settings of the repositories (run-images.json) cannot be read" };
  }
  if (Object.keys(images).length === 0) return undefined;
  try {
    let ids: string[] = [];
    const name = vars.github_repo;
    if (name) {
      if (isLocalRepoName(name)) {
        const rec = findLocalRepo(name);
        ids = rec ? [rec.id] : [];
      } else {
        const gh = githubNameOf(name) ?? githubNameOf(`https://github.com/${name}`);
        ids = gh === undefined ? [] : repoIdsOf(gh);
      }
    } else if (vars.repo_id) ids = [vars.repo_id];
    const found = ids.map((id) => ({ id, e: images[id] })).filter((x): x is { id: string; e: RepoRunImage } => x.e !== undefined);
    const first = found[0];
    if (!first) return undefined;
    if (found.some((x) => x.e.image !== first.e.image)) return { error: "records of this repository name different run images (run-images.json); name one image again on the repository page" };
    return { id: first.id, image: first.e.image };
  } catch {
    return { error: "the run image settings of the repositories (run-images.json) cannot be read" };
  }
}

/** Records the base version found for an image. Writes only when the entry still names that image and the version changed. */
export function recordRepoImageBase(id: string, image: string, version: string, now: Date = new Date()): boolean {
  return withAuthLock(() => {
    const repos = readRunImages();
    const e = repos[id];
    if (!e || e.image !== image || e.base?.version === version) return false;
    repos[id] = { image, base: { version, at: now.toISOString() } };
    writeRunImages(repos);
    return true;
  });
}

export interface RunImageView {
  image: string | null;
  allowed: boolean;
  base: { version: string; at: string; verdict: "same" | "older" | "newer" | "unknown" } | null;
  foundry: string | null;
  containers: "on" | "off";
}

/** What the repository page shows. The verdict is worked out here, so it stays right after a Foundry update. */
export function runImageView(entry: RepoRunImage | undefined, c: Pick<ContainersConfig, "allowed_images" | "runs">, server: string | undefined): RunImageView {
  let base: RunImageView["base"] = null;
  if (entry?.base) {
    const v = baseVerdict({ [BASE_VERSION_LABEL]: entry.base.version }, server);
    base = { version: entry.base.version, at: entry.base.at, verdict: v.kind === "not-on-base" ? "unknown" : v.kind };
  }
  return { image: entry?.image ?? null, allowed: entry ? imageAllowed(c.allowed_images, entry.image) : false, base, foundry: server ?? null, containers: c.runs };
}
