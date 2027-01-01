import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, type Stats } from "node:fs";
import { join } from "node:path";
import { dataHome } from "../auth/store.js";
import { compareCodeUnits } from "../code-unit-order.js";
import type { MergedApprovals } from "./approvals.js";
import type { AutoUpdatesRead } from "./auto-updates.js";
import { credentialProblem } from "./credential-scan.js";
import { byteCmp, IMPORT_LIMITS, parseImportRecord } from "./import-plan.js";
import { IMPORT_RECORD_FILE, QUARANTINE_DIR } from "./import-stage.js";
import { INELIGIBLE_STATES } from "./lifecycle.js";
import { parseSkillKey } from "./lock.js";
import { sourceQualifiedId } from "./normalize.js";
import type { ReleaseRead } from "./release.js";
import { unstoredApproved, type StoreListing } from "./release-store.js";
import type { RegisteredSkill, SkillProblem } from "./registry.js";
import { SKILL_DIGEST_RE, SKILL_ID_RE, SKILL_VERSION_RE } from "./schema.js";

// What the Skills card shows under "Skills not used by runs" (#2148): skills that were published or imported but that no run can
// select, each with its next step as text. Pure: every input is read by the caller. Nothing is written, nothing is capped, and an
// input that cannot be read gives a problem line and hides no skill. Only ids, versions, digests and fixed sentences leave this file.

export const UNUSED_STATES = ["published", "blocked", "staged", "unapproved", "missing", "unpinned", "ineligible"] as const;
export type UnusedState = (typeof UNUSED_STATES)[number];
export interface UnusedSkill {
  name: string;
  source: string;
  state: UnusedState;
  next: string;
}

/** One staged import of a source: the newest of its quarantine folders. */
export interface StagedRecord {
  source: string;
  commit: string;
  repositoryKey: string;
  retrievedAt?: string;
  names: string[];
}
export interface StagedListing {
  /** The newest record of each source. */
  records: StagedRecord[];
  problems: string[];
}

export interface LibraryStatusInput {
  /** From ownLibrarySource(); undefined when the skill library is not set up as a source. */
  library?: { id: string; repositoryKey: string };
  ledger: { names: readonly string[]; problem?: string };
  autoUpdates: AutoUpdatesRead;
  releases: StoreListing;
  /** `catalogue@version` → readRelease(dir), for every listed release. */
  manifests: ReadonlyMap<string, ReleaseRead>;
  approvals: MergedApprovals;
  staged: StagedListing;
  /** The part of a SkillRegistry this file reads (a real registry fits). */
  registry: {
    skills: readonly Pick<RegisteredSkill, "key" | "id" | "active" | "trust" | "pin" | "digest" | "lifecycle">[];
    byKey: ReadonlyMap<string, unknown>;
    problems: readonly Pick<SkillProblem, "kind">[];
    /** Keys revoked by an approved release. The registry leaves such a package out of `skills`, so it is read here. */
    revoked?: ReadonlyMap<string, { by: string }>;
  };
}

/**
 * The title of the issue the automatic update opens for a blocked skill. It is the sentence of `failureIssueTitle` in
 * src/skill-import/update-issues.ts; skill code does not import from src/skill-import/ (tests/skill-no-network.test.ts),
 * so tests/skill-library-status.test.ts keeps the two equal.
 */
export const blockedIssueTitle = (f: { skill: string; gate: string }): string => `Skill ${f.skill} failed the ${f.gate} gate`;

// ---- the staged lister

const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const plainFolder = (st: Stats): boolean => !st.isSymbolicLink() && st.isDirectory() && (st.mode & 0o777) === 0o700;
const enoent = (e: unknown): boolean => (e as NodeJS.ErrnoException)?.code === "ENOENT";

/** The text of import.json, or undefined when it is not a small regular file (a link is not followed). */
function readRecordText(path: string): string | undefined {
  const st = lstatSync(path);
  if (!st.isFile() || st.size > IMPORT_LIMITS.recordBytes) return undefined;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.size !== st.size) return undefined;
    const buf = Buffer.alloc(fst.size);
    let off = 0;
    while (off < fst.size) {
      const n = readSync(fd, buf, off, fst.size - off, off);
      if (n === 0) return undefined;
      off += n;
    }
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

const newer = (a: StagedRecord, b: StagedRecord): boolean => {
  const at = a.retrievedAt ?? "";
  const bt = b.retrievedAt ?? "";
  return at !== bt ? at > bt : a.commit > b.commit;
};

/**
 * Reads only import.json of each quarantine folder (`promote check` proves the files). Same folder, mode and link rules as readStagedImport.
 * Every folder is read: no count limit. The newest record of each source is kept. Never throws, writes nothing, and no text holds a path.
 */
export function listStagedRecords(opts: { home?: string } = {}): StagedListing {
  const out: StagedListing = { records: [], problems: [] };
  let root: string;
  try {
    root = join(realpathSync(opts.home ?? dataHome()), QUARANTINE_DIR);
  } catch (e) {
    if (!enoent(e)) out.problems.push("the quarantine cannot be read, so staged imports are not listed");
    return out;
  }
  const names = (dir: string): string[] => readdirSync(dir).filter((n) => !n.startsWith(".")).sort(byteCmp);
  try {
    if (!plainFolder(lstatSync(root))) {
      out.problems.push("the quarantine is not a plain folder with mode 0700, so staged imports are not listed");
      return out;
    }
    for (const source of names(root)) {
      if (!SKILL_ID_RE.test(source)) continue;
      const newest = readSource(join(root, source), source, out.problems, names);
      if (newest) out.records.push(newest);
    }
  } catch (e) {
    if (!enoent(e)) out.problems.push("the quarantine cannot be read, so staged imports are not listed");
  }
  return out;
}

function readSource(dir: string, source: string, problems: string[], names: (d: string) => string[]): StagedRecord | undefined {
  let commits: string[];
  try {
    if (!plainFolder(lstatSync(dir))) throw new Error("not plain");
    commits = names(dir);
  } catch {
    problems.push(`staged imports of ${source} cannot be read`);
    return undefined;
  }
  let best: StagedRecord | undefined;
  for (const commit of commits) {
    if (!COMMIT_RE.test(commit)) continue;
    const cdir = join(dir, commit);
    try {
      if (!plainFolder(lstatSync(cdir))) throw new Error("not plain");
      const text = readRecordText(join(cdir, IMPORT_RECORD_FILE));
      const parsed = text === undefined ? undefined : parseImportRecord(text);
      if (!parsed || "problem" in parsed || parsed.record.source !== source || parsed.record.commit !== commit) throw new Error("bad record");
      const r = parsed.record;
      const rec: StagedRecord = { source, commit, repositoryKey: r.repositoryKey, ...(r.retrievedAt !== undefined ? { retrievedAt: r.retrievedAt } : {}), names: r.skills.map((s) => s.name) };
      if (!best || newer(rec, best)) best = rec;
    } catch {
      problems.push(`the staged import ${source}@${commit.slice(0, 12)} cannot be read`);
    }
  }
  return best;
}

// ---- the decision

type Standing =
  | { kind: "absent" | "selectable" | "problem" }
  | { kind: "unpinned"; key: string; digest: string }
  | { kind: "ineligible"; key: string; state: string; replacement?: string };

/** The version a run would pick for `id` (the active one, no fallback to an older one), as resolveSkills judges it. */
function standing(reg: LibraryStatusInput["registry"], id: string): Standing {
  const active = reg.skills.find((s) => s.id === id && s.active);
  if (!active || active.trust === "unapproved") return { kind: "absent" };
  const lifecycleProblem = reg.problems.some((p) => p.kind === "lifecycle");
  if (lifecycleProblem || (active.lifecycle && INELIGIBLE_STATES.has(active.lifecycle.state))) {
    const r = active.lifecycle?.replacement;
    return { kind: "ineligible", key: active.key, state: active.lifecycle?.state ?? "unreadable", ...(r !== undefined && parseSkillKey(r) !== undefined ? { replacement: r } : {}) };
  }
  if (active.pin === "pinned") return { kind: "selectable" };
  if (active.pin === "unpinned") return { kind: "unpinned", key: active.key, digest: active.digest };
  return { kind: "problem" };
}

const validName = (n: string): boolean => {
  const [id, version, ...rest] = n.split("@");
  return rest.length === 0 && SKILL_ID_RE.test(id ?? "") && (version === undefined || SKILL_VERSION_RE.test(version));
};
const HIDDEN_LINE = (n: number): string => `${n} ${n === 1 ? "entry has a name" : "entries have a name"} that looks like a credential or is not valid; ${n === 1 ? "it is" : "they are"} not shown`;

function evaluate(input: LibraryStatusInput): { rows: UnusedSkill[]; problems: string[] } {
  const { registry: reg, approvals, releases, staged } = input;
  const found: UnusedSkill[] = [];
  const lines = new Set<string>();
  let hidden = 0;
  const problem = (text: string): void => {
    if (credentialProblem(text) !== undefined) hidden++;
    else lines.add(text);
  };
  const add = (r: UnusedSkill): void => {
    if (validName(r.name) && [r.name, r.source, r.next].every((t) => credentialProblem(t) === undefined)) found.push(r);
    else hidden++;
  };
  const blocked = new Set<string>();
  const inReleases = new Set<string>();
  const unloaded = new Set<string>();
  const pinProblem = new Set<string>();

  if (input.autoUpdates.state === "unreadable") problem(`skill-auto-updates.json in the data folder ${input.autoUpdates.reason}; blocked skills are not listed`);
  for (const p of approvals.problems) problem(p.text);
  if (releases.refused) problem(`the release store is ${releases.refused}`);
  if (releases.unreadable > 0) problem(`${releases.unreadable} catalogue folders of the release store cannot be read; their releases are not listed`);
  if (releases.hidden > 0) hidden += releases.hidden;
  if (input.ledger.problem) problem(input.ledger.problem);
  for (const p of staged.problems) problem(p);
  if (reg.problems.some((p) => p.kind === "lock")) problem("the skill lock cannot be read, so no approved skill can be selected");
  if (reg.problems.some((p) => p.kind === "lifecycle")) problem("the skill lifecycle record cannot be read, so no approved or built-in skill can be selected");

  // 1. Skills of the stored releases.
  for (const rel of releases.releases) {
    const ck = `${rel.catalogue}@${rel.version}`;
    const read = input.manifests.get(ck);
    if (read?.state !== "ok") {
      problem(`release ${ck} in the release store ${read?.state === "invalid" ? read.reason : "has no readable release file"}; its skills are not listed`);
      continue;
    }
    const entry = approvals.approved.find((a) => a.catalogue === rel.catalogue && a.version === rel.version);
    if (entry && entry.digest !== read.digest) problem(`release ${ck} does not match its approved digest, so it is not loaded`);
    for (const s of read.manifest.skills) {
      inReleases.add(s.id);
      if (entry && entry.digest !== read.digest) continue;
      const key = `${s.id}@${s.version}`;
      if (reg.revoked?.has(key)) {
        add({ name: key, source: ck, state: "ineligible", next: `${key} is revoked by release ${reg.revoked.get(key)?.by ?? ck}; use a newer version` });
        continue;
      }
      const st = standing(reg, s.id);
      if (!entry) {
        if (st.kind !== "selectable") add({ name: `${s.id}@${s.version}`, source: ck, state: "unapproved", next: `approve ${ck} ${read.digest} under Approved releases` });
      } else if (st.kind === "ineligible") add(ineligible(s.id, ck, st));
      else if (st.kind === "unpinned") add(unpinned(s.id, ck, st));
      else if (st.kind === "problem") pinProblem.add(ck);
      else if (st.kind === "absent" || !reg.byKey.has(`${s.id}@${s.version}`)) unloaded.add(ck);
    }
  }
  for (const ck of [...unloaded].sort(compareCodeUnits)) problem(`release ${ck} is approved but its skills are not loaded; see "scf skills release list"`);
  for (const ck of [...pinProblem].sort(compareCodeUnits)) problem(`a skill of release ${ck} does not match its pin or cannot be verified; see "scf skills release list"`);

  // 2. Approved releases that are not in the store.
  for (const m of unstoredApproved(releases, approvals.approved)) {
    const a = approvals.approved.find((x) => x.catalogue === m.catalogue && x.version === m.version);
    const ck = `${m.catalogue}@${m.version}`;
    add({ name: ck, source: ck, state: "missing", next: `run "scf skills release adopt ${ck}"${a?.artifact ? "" : " after you set its artifact in skills.releases.approved"}` });
  }

  // 3. Skills an automatic update left out.
  if (input.autoUpdates.state === "ok") {
    for (const id of Object.keys(input.autoUpdates.sources).sort(compareCodeUnits)) {
      for (const f of input.autoUpdates.sources[id]?.failed ?? []) {
        if (standing(reg, f.skill).kind === "selectable") continue;
        blocked.add(f.skill);
        add({ name: f.skill, source: id, state: "blocked", next: `${f.message} (${f.gate} gate); see the issue "${blockedIssueTitle(f)}" in the source's repository` });
      }
    }
  }

  // 4. Imported, not in a release.
  const covered = new Set<string>([...inReleases, ...blocked]);
  for (const rec of staged.records) {
    for (const name of rec.names) {
      const qid = sourceQualifiedId({ source: rec.source, repositoryKey: rec.repositoryKey }, name);
      covered.add(qid);
      if (rec.source === input.library?.id) covered.add(name);
      if (inReleases.has(qid) || blocked.has(qid) || standing(reg, qid).kind === "selectable") continue;
      add({ name: qid, source: rec.source, state: "staged", next: `run "scf skills promote check ${rec.source}", then publish it with "scf skills release publish <catalogue>@<version>"` });
    }
  }

  // 5. Published by the skill library, not in a release.
  if (input.ledger.names.length > 0 && !input.library) problem("the skill library is not set up as a source, so its published skills cannot be matched to a release");
  for (const name of input.library ? input.ledger.names : []) {
    if (!SKILL_ID_RE.test(name)) continue;
    const qid = sourceQualifiedId({ source: input.library!.id, repositoryKey: input.library!.repositoryKey }, name);
    if (covered.has(name) || covered.has(qid)) continue;
    const st = standing(reg, name);
    if (st.kind === "ineligible") add(ineligible(name, "skill-library", st));
    else if (st.kind === "unpinned") add(unpinned(name, "skill-library", st));
    else if (st.kind === "problem") problem(`the skill ${name} does not match its pin or cannot be verified`);
    else if (st.kind === "absent") add({ name, source: "skill-library", state: "published", next: 'run the skill source check (Skill source checks on this card) or "scf skills update skill-library"' });
  }

  const seen = new Set<string>();
  const rows = found
    .filter((r) => (seen.has(r.name) ? false : (seen.add(r.name), true)))
    .sort((a, b) => UNUSED_STATES.indexOf(a.state) - UNUSED_STATES.indexOf(b.state) || compareCodeUnits(a.name, b.name));
  const problems = [...lines].sort(compareCodeUnits);
  if (hidden > 0) problems.push(HIDDEN_LINE(hidden));
  return { rows, problems };
}

function ineligible(name: string, source: string, st: Extract<Standing, { kind: "ineligible" }>): UnusedSkill {
  const why = st.state === "unreadable" ? "the skill lifecycle record cannot be read" : `${st.key} is ${st.state}`;
  return { name, source, state: "ineligible", next: `${why}${st.replacement ? `; use ${st.replacement} instead` : ""}` };
}

function unpinned(name: string, source: string, st: Extract<Standing, { kind: "unpinned" }>): UnusedSkill {
  return SKILL_DIGEST_RE.test(st.digest)
    ? { name, source, state: "unpinned", next: `run "scf skills pin ${st.key} ${st.digest}"` }
    : { name, source, state: "unpinned", next: 'run "scf skills pin"' };
}

/** The skills published or imported that no run can select, each with its next step. Never throws for input content. */
export function unusedSkills(input: LibraryStatusInput): UnusedSkill[] {
  return evaluate(input).rows;
}

/** Why the list may be incomplete or wrong: one sentence each, never a path or a name that looks like a credential. */
export function libraryProblems(input: LibraryStatusInput): string[] {
  return evaluate(input).problems;
}
