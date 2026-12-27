import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { createHash, type KeyObject } from "node:crypto";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { isLocalRepoName } from "../auth/local-name.js";
import { compareCodeUnits } from "../code-unit-order.js";
import { signSsh, verifySshSignature, type SshSignatureCheck } from "../delivery/sshsig.js";
import { CommitSchema, RepositorySchema } from "../evidence/identity.js";
import { assetName, MAX_RELEASE_FILES, PROVENANCE_FILE, PROVENANCE_SIG_FILE, renderAssetSums } from "./upload.js";

/** The SSHSIG namespace of a release statement: not the one of the delivery contract. */
export const PROVENANCE_NAMESPACE = "scf-release-provenance";
export const STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
export const SLSA_PREDICATE_TYPE = "https://slsa.dev/provenance/v1";
export const RELEASE_BUILD_TYPE = "https://spaghetti-code-foundry.com/release-build/v1";
export const RELEASE_BUILDER_ID = "https://spaghetti-code-foundry.com/builder/release-build";

/** Every entry below the output folder, folders included: empty folders are bounded too. */
const MAX_ENTRIES = 5000;
const MAX_DEPTH = 32;
const MAX_SUMS_BYTES = 64 * 1024 * 1024;
const RESERVED = [PROVENANCE_FILE, PROVENANCE_SIG_FILE].map((n) => n.toLowerCase());

const bounded = (n: number) => z.string().max(n);

/** What the server recorded about the source right after `resolve`. */
export const ReleaseSourceSchema = z.strictObject({
  repository: bounded(200).refine((s) => s === "" || RepositorySchema.safeParse(s).success || isLocalRepoName(s), { message: "not a repository name" }),
  ref: bounded(256),
  sha: CommitSchema,
  tag: bounded(256),
  version: bounded(256),
  recipeSource: bounded(200),
  recordedAt: z.iso.datetime(),
});
export type ReleaseSource = z.output<typeof ReleaseSourceSchema>;

/** The checked source record, or undefined for anything else. */
export function parseReleaseSource(text: string): ReleaseSource | undefined {
  try {
    const r = ReleaseSourceSchema.safeParse(JSON.parse(text));
    return r.success ? r.data : undefined;
  } catch {
    return undefined;
  }
}

export interface Subject {
  name: string;
  digest: { sha256: string };
}

/** Why the output folder is not safe to publish from. Thrown with fixed texts: no path. */
export class ProvenanceInputError extends Error {}

interface Entry {
  rel: string;
}

interface Walk {
  left: number;
  signal?: AbortSignal;
}

/**
 * The regular files below `dir`: asynchronous, cancellable, with a limit on all entries. `lstat` at every step; only plain folders
 * and regular files are accepted.
 */
async function listFiles(dir: string, walk: Walk, rel = "", depth = 0): Promise<Entry[]> {
  if (walk.signal?.aborted) throw new Error("cancelled");
  if (depth > MAX_DEPTH) throw new ProvenanceInputError("the release files are nested too deep");
  const top = rel ? join(dir, rel) : dir;
  if (!(await lstat(top)).isDirectory()) throw new ProvenanceInputError("the release files folder is not a plain folder");
  const out: Entry[] = [];
  for (const name of (await readdir(top)).sort(compareCodeUnits)) {
    if (walk.signal?.aborted) throw new Error("cancelled");
    walk.left -= 1;
    if (walk.left < 0) throw new ProvenanceInputError("the release folder holds too many entries");
    const r = rel ? `${rel}/${name}` : name;
    const st = await lstat(join(dir, r));
    if (st.isDirectory()) out.push(...(await listFiles(dir, walk, r, depth + 1)));
    else if (st.isFile()) out.push({ rel: r });
    else throw new ProvenanceInputError(`the release files hold a link or a special file: ${r}`);
  }
  return out;
}

/** The SHA-256 of the file, read through a handle that does not follow a link. `known` is set only for `SHA256SUMS` (see below). */
async function digestOf(path: string, signal: AbortSignal | undefined, known?: Set<string>): Promise<string> {
  const fh = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new ProvenanceInputError("a release file is not a regular file");
    const hash = createHash("sha256");
    if (known) {
      // `SHA256SUMS` is uploaded in a rewritten form: its digest is the one of the rewritten text
      if (st.size > MAX_SUMS_BYTES) throw new ProvenanceInputError("SHA256SUMS is too large");
      const bytes = await fh.readFile(signal ? { signal } : {});
      return hash.update(renderAssetSums(bytes.toString("utf8"), known) ?? bytes).digest("hex");
    }
    await pipeline(fh.createReadStream({ start: 0, autoClose: false }), hash, signal ? { signal } : {});
    return hash.digest("hex");
  } finally {
    await fh.close();
  }
}

/**
 * One subject per file below `outDir`, named by its asset name, with the SHA-256 of the bytes that are uploaded (for `SHA256SUMS`,
 * the rewritten text), sorted by name. `outDir` is untrusted: it is walked with `lstat`, opened with O_NOFOLLOW and checked with
 * `fstat`. Throws for a link, a special file, a reserved name, too many files or two files with one asset name.
 */
export async function releaseSubjects(outDir: string, o: { signal?: AbortSignal; maxEntries?: number; maxFiles?: number; alsoKnown?: readonly string[] } = {}): Promise<Subject[]> {
  const files = await listFiles(outDir, { left: o.maxEntries ?? MAX_ENTRIES, ...(o.signal ? { signal: o.signal } : {}) });
  const limit = o.maxFiles ?? MAX_RELEASE_FILES;
  // the provenance files the caller adds next count too: the upload takes at most `limit` files in all (#1832)
  if (files.length + new Set(o.alsoKnown ?? []).size > limit) throw new ProvenanceInputError(`more than ${limit} release files`);
  if (!files.length) throw new ProvenanceInputError("there are no release files");
  const names = new Map<string, string>();
  for (const f of files) {
    const n = assetName(f.rel).toLowerCase();
    if (RESERVED.includes(n)) throw new ProvenanceInputError("the build output already has a provenance file name");
    if (names.has(n)) throw new ProvenanceInputError("two release files would have the same name on the release");
    names.set(n, f.rel);
  }
  // The upload rewrites `SHA256SUMS` with every file of the folder known, the provenance files it will find included: the
  // digest is taken with the same set (`alsoKnown`: the files the caller is about to add).
  const known = new Set([...files.map((f) => f.rel), ...(o.alsoKnown ?? [])]);
  const subjects: Subject[] = [];
  for (const f of files) {
    if (o.signal?.aborted) throw new Error("cancelled");
    const sha256 = await digestOf(join(outDir, f.rel), o.signal, f.rel === "SHA256SUMS" ? known : undefined);
    subjects.push({ name: assetName(f.rel), digest: { sha256 } });
  }
  return subjects.sort((a, b) => compareCodeUnits(a.name, b.name));
}

export interface StatementInput {
  subjects: Subject[];
  source: ReleaseSource;
  runId: string;
  flow: string;
  startedAt: string;
  finishedAt: string;
  builderVersion: string;
}

/** The in-toto Statement v1 with an SLSA v1 provenance predicate. No path and no user text. */
export function provenanceStatement(i: StatementInput): object {
  const s = i.source;
  return {
    _type: STATEMENT_TYPE,
    subject: i.subjects,
    predicateType: SLSA_PREDICATE_TYPE,
    predicate: {
      buildDefinition: {
        buildType: RELEASE_BUILD_TYPE,
        externalParameters: { repository: s.repository, ref: s.ref, tag: s.tag, version: s.version, recipeSource: s.recipeSource },
        internalParameters: { flow: i.flow },
        resolvedDependencies: [{ name: s.repository || "source", digest: { gitCommit: s.sha } }],
      },
      runDetails: {
        builder: { id: RELEASE_BUILDER_ID, version: { "spaghetti-code-foundry": i.builderVersion } },
        metadata: { invocationId: i.runId, startedOn: i.startedAt, finishedOn: i.finishedAt },
      },
    },
  };
}

/** The bytes that are signed and uploaded. */
export const provenanceText = (statement: object): string => `${JSON.stringify(statement, null, 2)}\n`;

export const signProvenance = (text: string, key: KeyObject): string => signSsh(text, key, PROVENANCE_NAMESPACE);

export const verifyProvenance = (text: string, signature: string, keyLine: string): SshSignatureCheck => verifySshSignature(text, signature, keyLine, PROVENANCE_NAMESPACE);
