import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, copyFileSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isLocalRepoName } from "../auth/local-name.js";
import { releaseMarker, tagPattern, type Recipe } from "./recipe.js";
import { compareCodeUnits } from "../code-unit-order.js";
import { storeFor, type ReleaseCalls } from "../stories/store.js";
import { SBOM_FILE } from "./sbom.js";

/** Runs `gh` with these arguments and returns its output. Rejects when gh fails. */
export type GhRunner = (args: string[]) => Promise<string>;

const MAX_BUFFER = 64 * 1024 * 1024;
const GH_TIMEOUT_MS = 30 * 60 * 1000;

/** The default runner: `$FACTORY_GH_BIN` (else `gh`) through execFile, no shell. */
export function ghRunner(opts: { bin?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {}): GhRunner {
  const bin = opts.bin || process.env.FACTORY_GH_BIN || "gh";
  return (args) =>
    new Promise((resolve, reject) => {
      execFile(bin, args, { env: opts.env ?? process.env, signal: opts.signal, maxBuffer: MAX_BUFFER, timeout: GH_TIMEOUT_MS, encoding: "utf8" }, (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        const why = (String(stderr ?? "").trim() || err.message).split("\n").slice(0, 3).join(" ");
        reject(new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${why}`, { cause: err }));
      });
    });
}

export interface GhAsset { id: number; name: string; size: number; state?: string; label?: string }
export interface GhRelease {
  id: number;
  tag: string;
  draft: boolean;
  prerelease: boolean;
  createdAt: string;
  url: string;
  uploadUrl: string;
  body: string;
  assets: GhAsset[];
}
export interface StagedFile { name: string; path: string; size: number }

/** A failure the owner can read and act on (not a bug). */
export class UploadError extends Error {}

/** The most files a release takes (upload and build provenance). */
export const MAX_RELEASE_FILES = 1000;
const MAX_NAME = 200;

/** The name a file gets on the release: no folders, only `A-Za-z0-9._-`, not starting with `.` or `-`. */
export function assetName(rel: string): string {
  let n = rel.replaceAll("/", "-").replace(/[^A-Za-z0-9._-]/g, "_");
  if (/^[.-]/.test(n)) n = `_${n.slice(1)}`;
  return n.slice(0, MAX_NAME);
}

function walk(root: string, rel = ""): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(root, r));
    else if (e.isFile()) out.push(r);
  }
  return out.sort(compareCodeUnits);
}

/** The two files of the build provenance (#1723): the statement and its signature. */
export const PROVENANCE_FILE = "provenance.intoto.json";
export const PROVENANCE_SIG_FILE = "provenance.intoto.json.sig";

/**
 * The text of an uploaded `SHA256SUMS`: every line follows the asset name of its file. Undefined when a line is not a known
 * file (the bytes then stay as they are).
 */
export function renderAssetSums(text: string, known: Set<string>): string | undefined {
  const lines = text.split("\n").filter((l) => l !== "");
  const parsed = lines.map((l) => /^([0-9a-f]{64}) {2}(.+)$/.exec(l));
  if (lines.length && parsed.every((m) => m && known.has(m[2]!))) return parsed.map((m) => `${m![1]}  ${assetName(m![2]!)}\n`).join("");
  return undefined;
}

/** The security report of the release (#1725), made by the server together with the provenance. */
export const SECURITY_REPORT_FILE = "security-report.json";

/** The release files this tool makes (see uploadRelease): a reused draft's old copies of them are reconciled. */
const MANAGED_NAMES: ReadonlySet<string> = new Set([SBOM_FILE, PROVENANCE_FILE, PROVENANCE_SIG_FILE, SECURITY_REPORT_FILE]);

/** The notes with exactly one provenance line (`note`) or none: any old provenance line is replaced. */
export function withProvenanceNote(body: string, note: string | undefined): string {
  const kept = body.split("\n").filter((l) => !l.startsWith("Build provenance:")).join("\n").replace(/\n{3,}/g, "\n\n");
  if (!note) return kept;
  const at = kept.indexOf("\n\n");
  return at < 0 ? `${kept}\n\n${note}\n` : `${kept.slice(0, at)}\n\n${note}${kept.slice(at)}`;
}

/** The release-notes line about the build provenance in `outDir`; undefined when there is no statement. */
export function provenanceNote(outDir: string): string | undefined {
  try {
    if (!lstatSync(join(outDir, PROVENANCE_FILE)).isFile()) return undefined;
  } catch {
    return undefined;
  }
  let signed = false;
  try {
    signed = lstatSync(join(outDir, PROVENANCE_SIG_FILE)).isFile();
  } catch {
    signed = false;
  }
  return signed
    ? `Build provenance: ${PROVENANCE_FILE}, signed with the delivery key (namespace scf-release-provenance).`
    : `Build provenance: ${PROVENANCE_FILE} is not signed: no delivery signing key was set (delivery.signing_key_path).`;
}

/**
 * Puts the files of `outDir` under their asset names into a fresh `stageDir`. Files are hard-linked, except `SHA256SUMS`,
 * which is a new file (its lines follow the new names). `outDir` is never changed.
 */
export function stageFiles(outDir: string, stageDir: string): StagedFile[] {
  const files = walk(outDir);
  if (!files.length) throw new UploadError("there are no release files to upload (release/out is empty)");
  if (files.length > MAX_RELEASE_FILES) throw new UploadError(`${files.length} release files; a release takes at most ${MAX_RELEASE_FILES}`);
  const names = new Map<string, string>();
  for (const f of files) {
    const n = assetName(f);
    const clash = names.get(n.toLowerCase());
    if (clash !== undefined) throw new UploadError(`the files "${clash}" and "${f}" would both be called "${n}" on the release`);
    names.set(n.toLowerCase(), f);
  }
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });
  const known = new Set(files);
  const out: StagedFile[] = [];
  for (const f of files) {
    const name = assetName(f);
    const dest = join(stageDir, name);
    const src = join(outDir, f);
    if (f === "SHA256SUMS") {
      const text = renderAssetSums(readFileSync(src, "utf8"), known);
      if (text !== undefined) writeFileSync(dest, text);
      else copyFileSync(src, dest);
    } else {
      try {
        linkSync(src, dest);
      } catch {
        copyFileSync(src, dest);
      }
    }
    out.push({ name, path: dest, size: statSync(dest).size });
  }
  return out;
}

/** 1024-based, one decimal from KB up: "512 B", "1.2 KB", "3.4 MB", "1.1 GB". */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(1)} ${units[i]}`;
}

function toRelease(raw: unknown): GhRelease {
  const r = raw as Record<string, unknown>;
  if (!r || typeof r.id !== "number" || typeof r.tag_name !== "string") throw new UploadError("GitHub answered with a release this tool does not understand");
  const assets = Array.isArray(r.assets) ? (r.assets as Record<string, unknown>[]) : [];
  return {
    id: r.id,
    tag: r.tag_name,
    draft: r.draft === true,
    prerelease: r.prerelease === true,
    createdAt: typeof r.created_at === "string" ? r.created_at : "",
    url: typeof r.html_url === "string" ? r.html_url : "",
    uploadUrl: typeof r.upload_url === "string" ? r.upload_url : "",
    body: typeof r.body === "string" ? r.body : "",
    assets: assets.map((a) => ({
      id: Number(a.id),
      name: String(a.name),
      size: Number(a.size) || 0,
      ...(typeof a.state === "string" ? { state: a.state } : {}),
      ...(typeof a.label === "string" ? { label: a.label } : {}),
    })),
  };
}

/** The label of the temporary asset of a replacement: only assets with it are ever cleaned up. */
const PART_LABEL = "foundry-part";
const PART_MARK = ".part-";

/** The name a replacement is first uploaded under: unique, so the file it replaces stays until the new one is stored. */
export function partName(name: string): string {
  return `${name}${PART_MARK}${randomBytes(4).toString("hex")}`;
}

/** The final name of a replacement left by a stopped upload; undefined for any other name. */
export function partOf(name: string): string | undefined {
  const at = name.lastIndexOf(PART_MARK);
  if (at < 1) return undefined;
  return /^[0-9a-f]{8}$/.test(name.slice(at + PART_MARK.length)) ? name.slice(0, at) : undefined;
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new UploadError(`GitHub's answer for ${what} is not JSON`);
  }
}

/** Every release of the repository (all pages), one JSON line each from `gh api --paginate --jq`. */
export async function listReleases(gh: GhRunner, repo: string): Promise<GhRelease[]> {
  const text = await storeFor(repo).releases(gh).list();
  return text
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => toRelease(parseJson(l, "the release list")));
}

/** One release by its ID. */
export async function getRelease(gh: GhRunner, repo: string, id: number): Promise<GhRelease> {
  return toRelease(parseJson(await storeFor(repo).releases(gh).get(id), `release ${id}`));
}

export interface PrunePick { remove: GhRelease[]; kept: GhRelease[] }

const newestFirst = (a: GhRelease, b: GhRelease) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id;

/**
 * Which old drafts go. Only drafts whose tag matches the pattern and whose notes hold the marker are candidates (published releases,
 * hand-made drafts and drafts of other recipes never are). The run's own draft is not a candidate but takes one place of `keep`.
 */
export function pickPrune(releases: GhRelease[], o: { pattern: RegExp; marker: string; keep: number; ownId: number }): PrunePick {
  const candidates = releases.filter((r) => r.draft && r.id !== o.ownId && o.pattern.test(r.tag) && r.body.includes(o.marker)).sort(newestFirst);
  const room = Math.max(0, o.keep - 1);
  return { kept: candidates.slice(0, room), remove: candidates.slice(room) };
}

export interface UploadInput {
  repo: string;
  plan: { sha: string; tag: string; prerelease: boolean; keep: number; recipe: Pick<Recipe, "version" | "tag"> };
  outDir: string;
  stageDir: string;
  gh: GhRunner;
  log: (line: string) => void;
}
export interface UploadResult {
  url: string;
  tag: string;
  id: number;
  created: boolean;
  files: StagedFile[];
  deleted: string[];
  skipped: { tag: string; id: number; why: string }[];
  warnings: string[];
}

/** Gives labelled temporary files of a published release their final name when it is missing; returns how many. Never deletes. */
async function restoreOnPublished(calls: ReleaseCalls, gh: GhRunner, repo: string, id: number, log: (line: string) => void): Promise<number> {
  const rel = await getRelease(gh, repo, id);
  const taken = new Set(rel.assets.map((a) => a.name.toLowerCase()));
  let n = 0;
  for (const a of rel.assets) {
    const base = a.label === PART_LABEL ? partOf(a.name) : undefined;
    if (base === undefined || taken.has(base.toLowerCase()) || (a.state !== undefined && a.state !== "uploaded")) continue;
    const parsed = parseJson(await calls.renameAsset(a.id, base), `the rename of ${a.name}`);
    if (typeof parsed !== "object" || parsed === null || (parsed as { name?: unknown }).name !== base) throw new UploadError(`GitHub did not rename "${a.name}" to "${base}"`);
    taken.add(base.toLowerCase());
    n++;
    log(`RESTORED: ${base} (from an upload that was stopped; the release is published)`);
  }
  return n;
}

/**
 * Upload the release files to the draft of the plan's tag (made if needed), then prune old drafts of this recipe.
 * A file that replaces one of the same name is uploaded under a temporary name first, and leftovers of a stopped upload
 * are cleaned up at the start. Replacement and cleanup must run under the `@release-build` lock (the release-build step
 * holds it): two writers on one draft could delete each other's temporary files.
 */
export async function uploadRelease(i: UploadInput): Promise<UploadResult> {
  const { gh, repo, plan } = i;
  const calls = storeFor(repo).releases(gh);
  const warnings: string[] = [];
  const warn = (w: string) => {
    warnings.push(w);
    i.log(`warning: ${w}`);
  };
  const files = stageFiles(i.outDir, i.stageDir);

  const all = await listReleases(gh, repo);
  const same = all.filter((r) => r.tag === plan.tag);
  const published = same.find((r) => !r.draft);
  if (published) {
    // A stop between the delete and the rename of a replacement, then a publish, left the file under its temporary name: only
    // that rename is finished (never a delete, never another change).
    const restored = await restoreOnPublished(calls, gh, repo, published.id, i.log);
    throw new UploadError(`the release for tag ${plan.tag} is already published (${published.url}); the Foundry never changes a published release. ${restored ? `Only ${restored} unfinished replacement${restored === 1 ? "" : "s"} of an earlier upload ${restored === 1 ? "was" : "were"} given back the final name.` : "Nothing was changed."}`);
  }

  let rel: GhRelease;
  let created = false;
  if (!same.length) {
    const prov = provenanceNote(i.outDir);
    const notes = `Built from ${plan.sha.slice(0, 7)} by the Spaghetti Code Foundry.\n\n${prov ? `${prov}\n\n` : ""}${releaseMarker(plan.recipe)}\n`;
    const answer = await calls.create({ tag: plan.tag, commit: plan.sha, body: notes, prerelease: plan.prerelease });
    rel = toRelease(parseJson(answer, "the new release"));
    created = true;
  } else {
    rel = [...same].sort(newestFirst)[0]!;
    if (same.length > 1) warn(`${same.length} drafts have tag ${plan.tag}; using the newest, id ${rel.id}`);
  }

  const fresh = await getRelease(gh, repo, rel.id);
  if (!fresh.draft || fresh.tag !== plan.tag) throw new UploadError(`release ${rel.id} is no longer a draft for tag ${plan.tag}; nothing was uploaded`);
  rel = { ...fresh, uploadUrl: fresh.uploadUrl || rel.uploadUrl };
  i.log(`RELEASE: ${rel.tag} (draft, ${created ? "new" : "existing"}, id ${rel.id})`);
  i.log(`URL: ${rel.url}`);

  const uploadBase = rel.uploadUrl.replace(/\{[^}]*(\}$)?/g, (m, end?: string) => (end ? "" : m));
  if (!uploadBase) throw new UploadError(`release ${rel.id} has no upload address`);
  /** Is the release still a draft of this tag? */
  const draftStill = async (): Promise<GhRelease | undefined> => {
    const now = await getRelease(gh, repo, rel.id);
    return now.draft && now.tag === plan.tag ? now : undefined;
  };
  /** Uploads one file and checks GitHub's answer. A wrong answer for a temporary file removes it again (one try) and throws. */
  const store = async (name: string, f: StagedFile, label?: string): Promise<number | undefined> => {
    let text: string;
    try {
      text = await calls.upload(uploadBase, name, f.path, label);
    } catch (e) {
      if (label === undefined) throw e;
      throw new UploadError(`the upload of "${name}" failed, so "${f.name}" was not replaced: ${(e as Error).message}`, { cause: e });
    }
    const parsed = parseJson(text, `the upload of ${name}`);
    const answer: Record<string, unknown> = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
    const id = typeof answer.id === "number" && Number.isSafeInteger(answer.id) && answer.id > 0 ? answer.id : undefined;
    // A temporary file must be proven complete (name, size, state, id) before the file it replaces is deleted.
    const strict = label !== undefined;
    const bad =
      answer.name !== name
        ? `GitHub stored "${name}" as "${String(answer.name)}"; the upload is not complete`
        : (strict ? answer.size !== f.size : typeof answer.size === "number" && answer.size !== f.size)
          ? `GitHub stored "${name}" with ${String(answer.size)} bytes, not ${f.size}; the upload is not complete`
          : (strict ? answer.state !== "uploaded" : answer.state !== undefined && answer.state !== "uploaded")
            ? `GitHub did not finish storing "${name}" (state ${String(answer.state)}); the upload is not complete`
            : strict && id === undefined
              ? `GitHub's answer for "${name}" has no asset number; the upload is not complete`
              : undefined;
    if (bad === undefined) return id;
    if (id !== undefined && label !== undefined) {
      try {
        await calls.removeAsset(id);
      } catch {
        // one try; the next upload cleans a leftover up
      }
    }
    throw new UploadError(bad);
  };

  // Files left by an upload that was stopped between the delete and the rename of a replacement (see below).
  const parts = rel.assets.filter((a) => a.label === PART_LABEL && partOf(a.name) !== undefined);
  if (parts.length) {
    const taken = new Set(rel.assets.map((a) => a.name.toLowerCase()));
    for (const a of parts) {
      const base = partOf(a.name)!;
      if (!(await draftStill())) throw new UploadError(`release ${rel.id} was published or changed during the upload; the files left by an earlier upload were not cleaned up`);
      if (taken.has(base.toLowerCase()) || (a.state !== undefined && a.state !== "uploaded")) {
        await calls.removeAsset(a.id);
        i.log(`REMOVED: ${a.name} (left by an upload that was stopped)`);
      } else {
        const renamed = parseJson(await calls.renameAsset(a.id, base), `the rename of ${a.name}`) as { name?: unknown };
        if (renamed.name !== base) throw new UploadError(`GitHub did not rename "${a.name}" to "${base}"; the next upload finishes it`);
        taken.add(base.toLowerCase());
        i.log(`RESTORED: ${base} (from an upload that was stopped)`);
      }
    }
    const now = await getRelease(gh, repo, rel.id);
    rel = { ...rel, assets: now.assets };
  }

  for (const [n, f] of files.entries()) {
    if (n > 0) {
      // a long upload: someone may have published the release in between; then nothing more is changed
      const now = await getRelease(gh, repo, rel.id);
      if (!now.draft || now.tag !== plan.tag) throw new UploadError(`release ${rel.id} was published or changed during the upload; stopped after ${n} of ${files.length} files`);
      rel = { ...rel, assets: now.assets };
    }
    const old = rel.assets.find((a) => a.name.toLowerCase() === f.name.toLowerCase());
    if (!old) {
      await store(f.name, f);
      continue;
    }
    // A replacement: the new file is stored under a temporary name first, so the old file stays until the new one is there.
    const stopped = `release ${rel.id} was published or changed during the upload of ${f.name}`;
    if (!(await draftStill())) throw new UploadError(`${stopped}; nothing was changed`);
    const temp = partName(f.name);
    const id = await store(temp, f, PART_LABEL);
    if (id === undefined || !(await draftStill())) throw new UploadError(`${stopped}; "${f.name}" was not replaced`);
    await calls.removeAsset(old.id);
    // No draft check here: the old file is gone, so the rename that gives the new one its name is never skipped, also when the
    // release was published meanwhile (a skipped rename would leave the published download missing).
    const renamed = parseJson(await calls.renameAsset(id, f.name), `the rename of ${temp}`) as { name?: unknown };
    if (renamed.name !== f.name) throw new UploadError(`GitHub did not rename "${temp}" to "${f.name}"; the next upload finishes it`);
  }
  if (!created) {
    // A reused draft keeps the files and the note of an earlier build. Only this build's release-build files are reconciled:
    // a managed file this build does not make (say a signature of a signed build, rebuilt unsigned) is removed, and the note
    // is made to match this build (#1723). Nothing else on the draft is touched.
    const now = await getRelease(gh, repo, rel.id);
    if (!now.draft || now.tag !== plan.tag) throw new UploadError(`release ${rel.id} was published or changed during the upload; the old files and the note were not reconciled`);
    const want = new Set(files.map((f) => f.name.toLowerCase()));
    for (const a of now.assets) if (MANAGED_NAMES.has(a.name) && !want.has(a.name.toLowerCase())) await calls.removeAsset(a.id);
    const body = withProvenanceNote(now.body, provenanceNote(i.outDir));
    if (body !== now.body) await calls.updateNotes(rel.id, body);
  }
  const provLine = provenanceNote(i.outDir);
  if (provLine) i.log(provLine);
  i.log(`UPLOADED: ${files.length} files`);
  for (const f of files) i.log(`  ${f.name}  ${formatSize(f.size)}`);

  const deleted: string[] = [];
  const skipped: UploadResult["skipped"] = [];
  const marker = releaseMarker(plan.recipe);
  const pick = pickPrune(await listReleases(gh, repo), { pattern: tagPattern(plan.recipe), marker, keep: plan.keep, ownId: rel.id });
  for (const r of pick.remove) {
    try {
      const now = await getRelease(gh, repo, r.id);
      if (!now.draft || now.tag !== r.tag || !now.body.includes(marker)) {
        skipped.push({ tag: r.tag, id: r.id, why: "changed since the list" });
        warn(`not deleting ${r.tag} (id ${r.id}): it changed since the list`);
        continue;
      }
      await calls.remove(r.id);
      deleted.push(`${r.tag} (${r.id})`);
    } catch (e) {
      skipped.push({ tag: r.tag, id: r.id, why: (e as Error).message });
      warn(`could not delete ${r.tag} (id ${r.id}): ${(e as Error).message}`);
    }
  }
  if (deleted.length) i.log(`PRUNED: ${deleted.join(", ")}`);
  if (pick.kept.length) i.log(`KEPT: ${pick.kept.map((r) => `${r.tag} (${r.id})`).join(", ")}`);
  return { url: rel.url, tag: rel.tag, id: rel.id, created, files, deleted, skipped, warnings };
}

export interface KeepInput {
  /** The local name of the project, "local:<name>". */
  repo: string;
  tag: string;
  outDir: string;
  /** `<data folder>/releases` */
  releasesDir: string;
  runId: string;
}

const KEEP_TAG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const KEEP_MARK = ".release-id";

/** SHA-256 of a file, read in chunks (release files can be large). */
function sha256File(path: string): string {
  const h = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    for (let n = readSync(fd, buf, 0, buf.length, null); n > 0; n = readSync(fd, buf, 0, buf.length, null)) h.update(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return h.digest("hex");
}

/**
 * Does the kept folder hold exactly the files of `listing`, each with its size and hash, and the marker `text`? Every file is
 * read again; a missing, extra, changed or unreadable file is a mismatch.
 */
function keptMatches(dir: string, text: string, listing: { name: string; size: number; sha256: string }[]): boolean {
  try {
    if (readFileSync(join(dir, KEEP_MARK), "utf8") !== text) return false;
    const have = walk(dir).filter((f) => f !== KEEP_MARK);
    if (have.length !== listing.length) return false;
    return listing.every((f, k) => have[k] === f.name && statSync(join(dir, f.name)).size === f.size && sha256File(join(dir, f.name)) === f.sha256);
  } catch {
    return false;
  }
}

/**
 * Keeps the release files of a local project in `<releasesDir>/<name>/<tag>/`: copied into `<dest>.part-<runId>`, a marker with
 * the tag and the file list is written, and the folder is renamed in one step. The same release again (same marker and files)
 * is reused; a folder of any other content is never overwritten.
 */
export function keepReleaseFiles(i: KeepInput): { dir: string; files: { name: string; size: number }[]; reused: boolean } {
  if (!isLocalRepoName(i.repo)) throw new UploadError("release files are kept only for a local project");
  if (!KEEP_TAG.test(i.tag)) throw new UploadError("the tag of the release is not usable as a folder name");
  if (!/^[\w.-]{1,100}$/.test(i.runId)) throw new UploadError("the run id is not usable");
  const src = walk(i.outDir);
  if (!src.length) throw new UploadError("there are no release files to keep (release/out is empty)");
  const listing = src.map((f) => ({ name: f, size: statSync(join(i.outDir, f)).size, sha256: sha256File(join(i.outDir, f)) }));
  const text = JSON.stringify({ tag: i.tag, files: listing });
  const dest = join(i.releasesDir, i.repo.slice(6), i.tag);
  const part = `${dest}.part-${i.runId}`;
  let exists = true;
  try {
    statSync(dest);
  } catch {
    exists = false;
  }
  if (exists) {
    // Reused only when the folder holds exactly these files, with these hashes, and the marker says so.
    if (keptMatches(dest, text, listing)) return { dir: dest, files: listing.map(({ name, size }) => ({ name, size })), reused: true };
    throw new UploadError(`${dest} already exists; nothing was overwritten`);
  }
  try {
    rmSync(part, { recursive: true, force: true }); // left by an earlier try
    mkdirSync(part, { recursive: true });
    for (const f of src) {
      mkdirSync(dirname(join(part, f)), { recursive: true });
      copyFileSync(join(i.outDir, f), join(part, f));
    }
    writeFileSync(join(part, KEEP_MARK), text);
    renameSync(part, dest);
  } catch (e) {
    try {
      rmSync(part, { recursive: true, force: true });
    } catch {
      // Node 22 throws here when a file is where a folder should be; the first error is the one to report
    }
    throw new UploadError(`the release files could not be kept: ${(e as Error).message}`, { cause: e });
  }
  return { dir: dest, files: listing.map(({ name, size }) => ({ name, size })), reused: false };
}
