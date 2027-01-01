import { resolve } from "node:path";
import { addLicenceEvidence, collectImportEvidence } from "../skills/import-evidence.js";
import { prepareLicenceEvidence } from "../skills/import-licence.js";
import { prepareImport, SkillImportError, type ImportRecord, type PreparedImport, type RejectedSkill } from "../skills/import-plan.js";
import { publishImport } from "../skills/import-stage.js";
import { addLibrarySource, ownLibrarySource } from "../skills/library-source.js";
import { SKILL_ID_RE } from "../skills/schema.js";
import { readSources, shownValue, SOURCES_FILE, type SkillLibrarySource } from "../skills/sources.js";
import { GitTreeError, openGitTree, type GitCredential, type GitTreeErrorCode } from "./git-tree.js";
import { LsRemoteError, resolveTrack } from "./ls-remote.js";
import { sourceCredential, type SourceAccess } from "./source-access.js";
import { NOTHING, resolverSentence } from "./update-common.js";

// `scf skills import <source-id> [<file>]`: fetches the approved commit of an enabled source and stages its skills
// into the quarantine. Prints checked fields only; git's own text never reaches the output.

export const IMPORT_USAGE = "usage: scf skills import <source-id> [<file>]";

export interface SkillImportOptions {
  cwd?: string;
  home?: string;
  /** Tests: a local repository used instead of the https address. */
  remote?: string;
  env?: NodeJS.ProcessEnv;
  open?: typeof openGitTree;
  /** Tests: the time recorded as `retrievedAt`. Default: now. */
  now?: Date;
  /** Tests: gives the credential of a source with `access` (default: a new GitHub App token of the registered repository). */
  access?: (source: SkillLibrarySource) => Promise<SourceAccess>;
  /** A credential that was already made for the approved source (`update` makes one for all its fetches). */
  credential?: GitCredential;
  /** Tests: the derived skill library source (default: the one of this computer's config and repository list). */
  library?: () => SkillLibrarySource | undefined;
}

const syntax = (why: string) => new Error(`${why}\n${IMPORT_USAGE}`);
export const INTERRUPTED = "PROBLEM the import was interrupted; nothing was staged";

export function gitSentence(code: GitTreeErrorCode, key: string, commit: string): string {
  switch (code) {
    case "no-git":
      return "git was not found; install git and try again";
    case "fetch-failed":
      return `the commit could not be fetched from ${key}`;
    case "no-commit":
      return `the commit ${commit.slice(0, 12)} was not found in ${key}`;
    case "too-large":
      return "the repository is larger than 256 MiB; nothing was staged";
    case "timeout":
      return "git did not finish in 120 seconds; nothing was staged";
    case "interrupted":
      return "the import was interrupted; nothing was staged";
    case "bad-listing":
      return "the file list of the commit could not be read";
    case "read-failed":
      return "a file of the commit could not be read";
  }
}

const rejectedLines = (out: (line: string) => void, rejected: readonly RejectedSkill[]) => {
  for (const r of rejected) out(`REJECTED ${r.root}: ${r.reasons.join("; ")}`);
};

export interface StageDone {
  record: ImportRecord;
  dir: string;
  state: "staged" | "unchanged";
}

/**
 * Fetches `commit` of `source`, runs the import checks and stages it into the quarantine. Prints the staged skills, the
 * rejected ones and the OK line, or one fixed PROBLEM. Returns 0 with `done` when staged (rejected skills do not change that),
 * else 1.
 */
export async function stageSource(
  source: SkillLibrarySource,
  commit: string,
  out: (line: string) => void,
  opts: Omit<SkillImportOptions, "cwd"> & { signal: AbortSignal },
): Promise<{ code: number; done?: StageDone; rejected?: readonly RejectedSkill[] }> {
  let prep: PreparedImport | undefined;
  let failed: unknown;
  let credential = opts.credential;
  if (source.access && !credential) {
    const got = await (opts.access ?? sourceCredential)(source);
    if (!got.ok) {
      out(`PROBLEM ${got.problem}`);
      return { code: 1 };
    }
    credential = got.credential;
  }
  try {
    const tree = await (opts.open ?? openGitTree)(source, commit, { remote: opts.remote, env: opts.env, signal: opts.signal, ...(credential ? { credential } : {}) });
    try {
      prep = prepareImport(source, tree);
      // Any git failure, a licence file that cannot be read included, ends the import (the fixed PROBLEM line).
      const licence = prepareLicenceEvidence(
        collectImportEvidence({ repositoryKey: prep.record.repositoryKey, commit: prep.record.commit }, prep.record.skills.map((s) => s.root), tree),
      );
      prep = addLicenceEvidence(prep, licence, (opts.now ?? new Date()).toISOString().slice(0, 19) + "Z");
    } finally {
      tree.close();
    }
  } catch (e) {
    failed = e;
  }
  if (failed !== undefined && !(failed instanceof GitTreeError) && !(failed instanceof SkillImportError)) throw failed;
  // A signal that came in while a synchronous git call ran is delivered by the next event-loop turns.
  await new Promise<void>((r) => setImmediate(r));
  await new Promise<void>((r) => setImmediate(r));
  if (opts.signal.aborted) {
    out(INTERRUPTED);
    return { code: 1 };
  }
  try {
    if (failed !== undefined) throw failed;
    const done = publishImport(prep!, { home: opts.home });
    const rec = done.record;
    for (const s of rec.skills) out(`${shownValue(s.root).padEnd(40)} ${s.name} ${s.digest} ${s.files} files ${s.bytes} bytes`);
    rejectedLines(out, rec.rejected);
    out(`OK ${rec.skills.length} skills staged from ${rec.repositoryKey}@${rec.commit.slice(0, 12)} ${rec.digest} (${done.state})`);
    out(`Quarantine: ${done.dir}`);
    return { code: 0, done };
  } catch (e) {
    if (e instanceof GitTreeError) {
      out(`PROBLEM ${gitSentence(e.code, source.repositoryKey, commit)}`);
      return { code: 1 };
    }
    if (e instanceof SkillImportError) {
      if (e.code === "nothing-staged") rejectedLines(out, e.rejected);
      out(`PROBLEM ${e.message}`);
      // `rejected`: the import worked and refused every skill; this is not a fetch failure.
      return e.code === "nothing-staged" ? { code: 1, rejected: e.rejected } : { code: 1 };
    }
    throw e;
  }
}

/** The commit `ref.track` of a source points at now, or undefined after a PROBLEM (or INTERRUPTED) line. Prints a NOTE when it finds one. */
async function trackCommit(
  source: SkillLibrarySource,
  out: (line: string) => void,
  o: { remote?: string; env?: NodeJS.ProcessEnv; signal: AbortSignal; credential?: GitCredential },
): Promise<string | undefined> {
  const track = source.ref.track ?? "main";
  const stop = "nothing was staged";
  let found;
  try {
    found = await resolveTrack(source.repository, track, { remote: o.remote, env: o.env, signal: o.signal, ...(o.credential ? { credential: o.credential } : {}) });
  } catch (e) {
    if (!(e instanceof LsRemoteError)) throw e;
    if (e.code === "interrupted") out(INTERRUPTED);
    else out(`PROBLEM ${resolverSentence(e.code, source.repositoryKey).replace(NOTHING, stop)}`);
    return undefined;
  }
  if ("missing" in found) {
    const name = shownValue(track);
    out(
      found.missing === "ambiguous"
        ? `PROBLEM the upstream repository has both a branch and a tag named ${name}; a track must name only one of them; ${stop}`
        : `PROBLEM the upstream repository has no branch or tag named ${name}; ${stop}`,
    );
    return undefined;
  }
  out(`NOTE the source ${source.id} has no approved commit; importing ${found.commit.slice(0, 12)}, the commit ${shownValue(track)} points at now`);
  return found.commit;
}

/** `scf skills import`. `positionals` are the operands after "import"; the syntax is checked before any read. */
export async function skillImportCommand(
  args: { positionals: string[]; values: Record<string, unknown> },
  out: (line: string) => void,
  opts: SkillImportOptions = {},
): Promise<number> {
  for (const [k, v] of Object.entries(args.values)) if (v !== undefined) throw syntax(`scf skills import: unexpected option --${k}`);
  const [id, file] = args.positionals;
  if (args.positionals.length < 1 || args.positionals.length > 2) throw syntax("scf skills import: expects a source id and at most one file");
  if (id === undefined || !SKILL_ID_RE.test(id)) throw syntax("scf skills import: the source id must be a lower-case slug");

  const read = addLibrarySource(readSources(resolve(opts.cwd ?? process.cwd(), file ?? SOURCES_FILE)), (opts.library ?? ownLibrarySource)(), out);
  if (read.state === "none") {
    out("PROBLEM the skill source file does not exist");
    return 1;
  }
  if (read.state === "invalid") {
    for (const p of read.problems) out(`PROBLEM ${p.where}: ${p.message}`);
    return 1;
  }
  const source = read.manifest.sources.find((s) => s.id === id);
  if (!source) {
    out(`PROBLEM no source with the id ${id}`);
    return 1;
  }
  if (source.status !== "enabled") {
    out(`PROBLEM the source ${id} is ${source.status}; only an enabled source can be imported`);
    return 1;
  }
  const approved = source.ref.approved;
  // Only the derived library source (first-party, a track and no approved commit) is imported at the commit its track points at now.
  const byTrack = approved === undefined && source.trust === "first-party" && source.ref.track !== undefined;
  if (approved === undefined && !byTrack) {
    out(`PROBLEM the source ${id} has no approved commit (ref.approved)`);
    return 1;
  }

  const aborter = new AbortController();
  const onSignal = () => aborter.abort();
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    let commit = approved;
    let credential = opts.credential;
    if (commit === undefined) {
      if (source.access && !credential) {
        const got = await (opts.access ?? sourceCredential)(source);
        if (!got.ok) {
          out(`PROBLEM ${got.problem}`);
          return 1;
        }
        credential = got.credential;
      }
      const found = await trackCommit(source, out, { remote: opts.remote, env: opts.env, signal: aborter.signal, credential });
      if (found === undefined) return 1;
      commit = found;
    }
    // The staging reads the commit from `ref.approved`; the copy lives in memory only, nothing is recorded as approved.
    const staged = approved === undefined ? { ...source, ref: { ...source.ref, approved: commit } } : source;
    const r = await stageSource(staged, commit, out, { home: opts.home, remote: opts.remote, env: opts.env, open: opts.open, now: opts.now, access: opts.access, credential, signal: aborter.signal });
    return r.code === 0 && r.done && r.done.record.rejected.length > 0 ? 1 : r.code;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}
