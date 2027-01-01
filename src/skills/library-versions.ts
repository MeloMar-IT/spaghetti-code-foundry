import { lstatSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { tryParseRepoUrl } from "../auth/repo-url.js";
import { StoreError, dataHome } from "../auth/store.js";
import { readRegular } from "./package.js";
import { renderReviewPayload, renderSkillPayload, type PayloadSkill, type ReviewSkill } from "./payload.js";
import { findSkill, type RegisteredSkill, type SkillRegistry } from "./registry.js";
import { RESOLVE_REJECT_CODES } from "./resolve-rules.js";
import { resolveSkills, type ResolveOptions, type SelectedSkill } from "./resolve.js";
import { SKILL_ID_RE, type ToolPolicy } from "./schema.js";
import { sourceQualifiedId } from "./normalize.js";
import { policyAllows, skillNeeds } from "./tool-policy.js";
import { withDataFileLock, writeAtomic } from "./update-schedule.js";

// The owner's choice, per built-in skill id, to let runs use the copy of that skill from an approved release of the owner's own
// skill library (#2179). The choice lives in <data folder>/skill-library-choices.json (schema 1); without an entry nothing changes.
// This module is a layer in front of the resolver: it swaps ids, asks the caller's own selection to run again, and keeps a swap only
// when every slot of the built-in selection is still filled. It never approves a release: only a skill that is already in an
// approved, verified and pinned release can be swapped in. Reading never throws; writing is atomic, mode 0600 and under a lock.

export const LIBRARY_CHOICES_FILE = "skill-library-choices.json";
const LOCK_NAME = "skill-library-choices.lock";
export const MAX_LIBRARY_CHOICES = 50;
export const MAX_LIBRARY_CHOICES_BYTES = 65536;
/** The id of the derived library source (src/skills/library-source.ts keeps a test that this is equal to LIBRARY_SOURCE_ID). */
export const LIBRARY_SOURCE = "skill-library";
/** The label of a registry entry that comes from an approved release of the library (storeSources in release-store.ts). */
export const LIBRARY_RELEASE_LABEL = `release ${LIBRARY_SOURCE}@`;

export interface LibraryChoice {
  by: string;
  at: string;
}
export type LibraryChoicesRead = { state: "none" } | { state: "ok"; ids: Record<string, LibraryChoice> } | { state: "unreadable"; reason: string };

const Choice = z
  .object({
    by: z.string().regex(/^[\w.@-]{1,100}$/),
    at: z.string().max(40).refine((s) => !Number.isNaN(Date.parse(s)), "not a time"),
  })
  .strict();
const FileSchema = z
  .object({
    schema: z.literal(1),
    ids: z.record(z.string().regex(SKILL_ID_RE), Choice).refine((r) => Object.keys(r).length <= MAX_LIBRARY_CHOICES, "too many choices"),
  })
  .strict();

export const libraryChoicesPath = (home: string = dataHome()): string => join(home, LIBRARY_CHOICES_FILE);

export function readLibraryChoices(opts: { home?: string } = {}): LibraryChoicesRead {
  const path = libraryChoicesPath(opts.home);
  try {
    lstatSync(path);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? { state: "none" } : { state: "unreadable", reason: "cannot be read" };
  }
  let bytes: ReturnType<typeof readRegular>;
  try {
    bytes = readRegular(path, MAX_LIBRARY_CHOICES_BYTES);
  } catch {
    return { state: "unreadable", reason: "cannot be read" };
  }
  if (bytes === "link") return { state: "unreadable", reason: "is a symbolic link" };
  if (bytes === "other") return { state: "unreadable", reason: "is not a regular file" };
  if (bytes === "large") return { state: "unreadable", reason: `is larger than ${MAX_LIBRARY_CHOICES_BYTES} bytes` };
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    return { state: "unreadable", reason: "is not valid JSON" };
  }
  const parsed = FileSchema.safeParse(json);
  if (!parsed.success) return { state: "unreadable", reason: "has the wrong format" };
  return { state: "ok", ids: parsed.data.ids };
}

/**
 * Sets or undoes the choice of one built-in id, under the lock; the file is read again inside. An unreadable file is never
 * overwritten: the write throws StoreError("unreadable"). `waitMs: 0` (the HTTP routes) gives StoreError("locked") at once.
 */
export function setLibraryChoice(
  id: string,
  use: "library" | "built-in",
  o: { by: string; waitMs: number; now?: Date; home?: string },
): "set" | "removed" | "unchanged" {
  if (!SKILL_ID_RE.test(id)) throw new Error("setLibraryChoice: bad skill id");
  const home = o.home ?? dataHome();
  const path = libraryChoicesPath(home);
  let result: "set" | "removed" | "unchanged" = "unchanged";
  withDataFileLock(home, LOCK_NAME, o.waitMs, () => {
    const read = readLibraryChoices({ home });
    if (read.state === "unreadable") throw new StoreError("unreadable", path, `${read.reason}; fix or remove it first`);
    const ids: Record<string, LibraryChoice> = read.state === "ok" ? { ...read.ids } : {};
    if (use === "library") {
      if (ids[id]) return;
      ids[id] = { by: o.by, at: (o.now ?? new Date()).toISOString() };
      result = "set";
    } else {
      if (!ids[id]) return;
      delete ids[id];
      result = "removed";
    }
    if (Object.keys(ids).length > MAX_LIBRARY_CHOICES) throw new StoreError("too-large", path, "would have too many choices; nothing was changed");
    const checked = FileSchema.safeParse({ schema: 1, ids });
    if (!checked.success) throw new StoreError("wrong-format", path, "the new content is not valid; nothing was changed");
    const text = JSON.stringify({ schema: 1, ids: checked.data.ids }, null, 2) + "\n";
    if (Buffer.byteLength(text, "utf8") > MAX_LIBRARY_CHOICES_BYTES) throw new StoreError("too-large", path, "would be larger than the allowed size; nothing was changed");
    try {
      writeAtomic(path, text);
    } catch (e) {
      throw new StoreError("cannot-write", path, `cannot be written (${(e as NodeJS.ErrnoException).code ?? "error"})`);
    }
  });
  return result;
}

export const LIBRARY_FALLBACK_CODES = [
  "no-library", "choices-unreadable", "not-released", "digest-mismatch", "revoked", "tools", "no-review-checks", "not-canonical", "selection-failed",
  ...RESOLVE_REJECT_CODES,
] as const;
export type LibraryFallbackCode = (typeof LIBRARY_FALLBACK_CODES)[number];

/** Fixed sentences: the only text of a fallback that reaches a log or a page. */
export const LIBRARY_FALLBACK_TEXT: Record<LibraryFallbackCode, string> = {
  "no-library": "no skill library repository is set (skills.authoring.repository)",
  "choices-unreadable": "the choices file cannot be read",
  "not-released": "it is not in an approved release of the skill library",
  "digest-mismatch": "its approved release does not match its stored files",
  revoked: "it is revoked",
  tools: "it needs a tool that skills.tools does not allow",
  "no-review-checks": "it has no reviewer checks, but the built-in skill has",
  "not-canonical": "the canonical choice of an exclusive capability left it out",
  "selection-failed": "the skill selection did not work with it",
  excluded: "the skill is excluded",
  unknown: "it is not known",
  unapproved: "it is not approved",
  unpinned: "it is not pinned",
  mismatch: "it does not match its pin",
  unverified: "it cannot be verified",
  role: "it is not for this role",
  "too-large": "it is too large",
  "dependency-cycle": "its dependencies form a cycle",
  "dependency-unavailable": "a dependency is not available",
  "dependency-version": "a dependency has the wrong version",
  conflict: "it conflicts with another selected skill",
  "over-count": "it would go over the skill count limit",
  "over-budget": "it would go over the context budget",
  blocked: "the selection is blocked",
  ineligible: "its lifecycle state does not allow it",
};

export function isLibraryFallbackCode(v: unknown): v is LibraryFallbackCode {
  return typeof v === "string" && (LIBRARY_FALLBACK_CODES as readonly string[]).includes(v);
}

export interface LibraryUse {
  /** The built-in id the owner chose for. */
  builtin: string;
  use: "library" | "built-in";
  /** The id that runs use: the copy's id, or the built-in id. */
  id: string;
  version: string;
  digest: string;
  code?: LibraryFallbackCode;
  /** The copy's id (also on a fallback, when it could be computed). */
  copy?: string;
}

type LibReg = Pick<SkillRegistry, "skills" | "byKey" | "problems"> & Partial<Pick<SkillRegistry, "revoked">>;

/** The registry id of the library's copy of a built-in id; undefined without a usable repository ("owner/name"). */
export function libraryCopyId(repository: string, builtinId: string): string | undefined {
  const repo = repository.trim();
  if (!repo) return undefined;
  const p = tryParseRepoUrl(`https://github.com/${repo}`);
  if (!p) return undefined;
  const id = sourceQualifiedId({ source: LIBRARY_SOURCE, repositoryKey: p.key }, builtinId);
  return SKILL_ID_RE.test(id) ? id : undefined;
}

/** The active registry entry of `copyId`, only when it comes from an approved release of the owner's library. */
export function libraryCopy(reg: LibReg, copyId: string): RegisteredSkill | undefined {
  const s = findSkill(reg, copyId);
  return s && s.source === "catalogue" && s.label.startsWith(LIBRARY_RELEASE_LABEL) ? s : undefined;
}

/** Why there is no copy: a revoked version, a release that failed its digest check (its packages are dropped), or nothing approved. */
function absentCode(reg: LibReg, copyId: string): LibraryFallbackCode {
  for (const key of reg.revoked?.keys() ?? []) if (key.startsWith(`${copyId}@`)) return "revoked";
  if (reg.problems.some((p) => p.kind === "root-refused" && p.source === "catalogue" && p.label.startsWith(LIBRARY_RELEASE_LABEL))) return "digest-mismatch";
  return "not-released";
}

export interface CopyState {
  copy?: RegisteredSkill;
  code?: LibraryFallbackCode;
}

/** The single-skill check of the copy of `builtinId`: one of `copy` or `code`. */
export function libraryCopyState(
  reg: LibReg,
  builtinId: string,
  i: { repository: string; tools: ToolPolicy; opts: ResolveOptions; builtinHasReview: boolean },
): CopyState {
  const copyId = libraryCopyId(i.repository, builtinId);
  if (!copyId) return { code: "no-library" };
  const excluded = new Set(i.opts.exclude ?? []);
  if (excluded.has(builtinId) || excluded.has(copyId)) return { code: "excluded" };
  const copy = libraryCopy(reg, copyId);
  if (!copy) return { code: absentCode(reg, copyId) };
  if (reg.revoked?.has(copy.key)) return { code: "revoked" };
  const res = resolveSkills(reg, [copyId], { ...i.opts, include: [], exclude: [...excluded] });
  const d = res.decisions.find((x) => x.id === copyId);
  if (!res.ok || !d || d.outcome !== "selected") {
    const code = d?.code;
    return { code: code && (RESOLVE_REJECT_CODES as readonly string[]).includes(code) ? (code as LibraryFallbackCode) : "selection-failed" };
  }
  for (const need of skillNeeds(copy.pkg)) {
    if (need.startsWith("connector:") || !policyAllows(need as "shell" | "network" | "write", i.tools)) return { code: "tools" };
  }
  if (i.builtinHasReview && (!copy.pkg.review || (copy.pkg.roles.length > 0 && !copy.pkg.roles.includes("reviewer")))) return { code: "no-review-checks" };
  return { copy };
}

export interface LibraryPlan {
  /** The requested ids and mandatory ids with the usable copies swapped in. */
  ids: string[];
  include: string[];
  /** The ids and mandatory ids as they were asked (no swaps). */
  baseIds: string[];
  baseInclude: string[];
  /** copy id → built-in id, for the copies that passed the single-skill check. */
  swaps: Map<string, string>;
  /** One entry for each chosen id that is asked for. */
  uses: LibraryUse[];
  /** Set when the choices file cannot be read; then nothing is swapped. */
  unreadable?: string;
}

const useOf = (builtin: string, reg: LibReg, copyId: string | undefined, code: LibraryFallbackCode): LibraryUse => {
  const b = findSkill(reg, builtin);
  return { builtin, use: "built-in", id: builtin, version: b?.version ?? "", digest: b?.digest ?? "", code, ...(copyId ? { copy: copyId } : {}) };
};

/** Decides which chosen built-in ids get a swap. Pure; no swap for an unreadable file, a missing repository or an excluded id. */
export function planLibraryCopies(
  reg: LibReg,
  ids: readonly string[],
  i: { choices: LibraryChoicesRead; repository: string; tools: ToolPolicy; opts: ResolveOptions },
): LibraryPlan {
  const baseInclude = [...(i.opts.include ?? [])];
  const plan: LibraryPlan = { ids: [...ids], include: baseInclude.slice(), baseIds: [...ids], baseInclude, swaps: new Map(), uses: [] };
  if (i.choices.state === "none") return plan;
  if (i.choices.state === "unreadable") return { ...plan, unreadable: i.choices.reason };
  const chosen = i.choices.ids;
  const wanted = [...new Set([...ids, ...baseInclude])].filter((id) => chosen[id] !== undefined && findSkill(reg, id)?.source === "builtin").sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const toCopy = new Map<string, string>();
  for (const id of wanted) {
    const st = libraryCopyState(reg, id, { repository: i.repository, tools: i.tools, opts: i.opts, builtinHasReview: findSkill(reg, id)?.pkg.review !== undefined });
    const copyId = libraryCopyId(i.repository, id);
    if (st.copy) {
      toCopy.set(id, st.copy.id);
      plan.swaps.set(st.copy.id, id);
      plan.uses.push({ builtin: id, use: "library", id: st.copy.id, version: st.copy.version, digest: st.copy.digest, copy: st.copy.id });
    } else {
      plan.uses.push(useOf(id, reg, copyId, st.code ?? "selection-failed"));
    }
  }
  plan.ids = plan.baseIds.map((id) => toCopy.get(id) ?? id);
  plan.include = plan.baseInclude.map((id) => toCopy.get(id) ?? id);
  return plan;
}

export interface LibraryRound<R> {
  /** Runs the caller's own selection (plain or canonical) for these ids and mandatory ids. */
  round: (ids: string[], include: string[]) => R;
  /** The selected skills of a round; undefined when the round failed (blocked, not ok). */
  selectedOf: (r: R) => readonly { id: string }[] | undefined;
  /** Why `id` is not selected in a round (its decision code), when known. */
  codeOf: (r: R, id: string) => LibraryFallbackCode | undefined;
  /** The copies the real coder and reviewer payloads would not carry. */
  /** Called with the round and the baseline round (no copies); the copies the real payloads would not carry. */
  payloadFailures?: (r: R, baseline: R) => { copyId: string; code: LibraryFallbackCode }[];
}

export interface LibraryOutcome<R> {
  result: R;
  uses: LibraryUse[];
  ids: string[];
  include: string[];
  /** How many times the selection ran. */
  rounds: number;
}

/**
 * Runs the selection with the copies swapped in, and moves a copy back to its built-in skill when it does not keep every slot of
 * the built-in selection (each built-in that would be selected is selected as its copy or as itself, and nothing else comes in).
 * A round only ever moves copies to the built-in, so it ends. `uses` describes the final round.
 */
export function withLibraryCopies<R>(reg: LibReg, plan: LibraryPlan, h: LibraryRound<R>): LibraryOutcome<R> {
  let rounds = 0;
  const run = (act: ReadonlyMap<string, string>) => {
    const copyOf = new Map([...act].map(([c, b]) => [b, c] as const));
    const ids = plan.baseIds.map((id) => copyOf.get(id) ?? id);
    const include = plan.baseInclude.map((id) => copyOf.get(id) ?? id);
    rounds++;
    const r = h.round(ids, include);
    return { r, ids, include, sel: h.selectedOf(r) };
  };
  const finish = (x: ReturnType<typeof run>, act: ReadonlyMap<string, string>, fell: ReadonlyMap<string, LibraryFallbackCode>): LibraryOutcome<R> => {
    const got = new Set((x.sel ?? []).map((s) => s.id));
    const uses = plan.uses
      .map((u): LibraryUse => {
        if (u.use === "library" && !act.has(u.id)) return { ...useOf(u.builtin, reg, u.id, fell.get(u.id) ?? "selection-failed") };
        return u;
      })
      .filter((u) => !x.sel || got.has(u.id));
    return { result: x.r, uses, ids: x.ids, include: x.include, rounds };
  };
  if (plan.swaps.size === 0) return finish(run(new Map()), new Map(), new Map());

  const baseline = run(new Map());
  const act = new Map(plan.swaps);
  const fell = new Map<string, LibraryFallbackCode>();
  if (!baseline.sel) return finish(baseline, new Map(), new Map([...plan.swaps.keys()].map((c) => [c, "selection-failed"] as const)));
  const baseSet = new Set(baseline.sel.map((s) => s.id));
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

  const problems = (x: ReturnType<typeof run>, current: ReadonlyMap<string, string>): { direct: Map<string, LibraryFallbackCode>; indirect: LibraryFallbackCode | undefined } => {
    const direct = new Map<string, LibraryFallbackCode>();
    if (!x.sel) {
      for (const c of current.keys()) {
        const code = h.codeOf(x.r, c);
        if (code) direct.set(c, code);
      }
      if (direct.size === 0) for (const c of current.keys()) direct.set(c, "selection-failed");
      return { direct, indirect: undefined };
    }
    const sel = new Set(x.sel.map((s) => s.id));
    const slot = (id: string) => current.get(id) ?? id;
    for (const [c, b] of current) {
      if (baseSet.has(b) && !sel.has(c)) direct.set(c, h.codeOf(x.r, c) ?? "selection-failed");
      else if (!baseSet.has(b) && sel.has(c)) direct.set(c, "selection-failed");
    }
    if (direct.size) return { direct, indirect: undefined };
    const got = new Set([...sel].map(slot));
    const missing = [...baseSet].filter((b) => !got.has(b)).sort(cmp)[0];
    const extra = [...sel].some((id) => !baseSet.has(slot(id)));
    if (missing !== undefined) return { direct, indirect: h.codeOf(x.r, missing) ?? "selection-failed" };
    return { direct, indirect: extra ? "selection-failed" : undefined };
  };

  let x = run(act);
  for (;;) {
    const p = problems(x, act);
    if (p.direct.size === 0 && p.indirect === undefined) {
      const bad = h.payloadFailures?.(x.r, baseline.r) ?? [];
      for (const b of bad) if (act.has(b.copyId)) p.direct.set(b.copyId, b.code);
      if (p.direct.size === 0) return finish(x, act, fell);
    }
    if (p.direct.size > 0) {
      for (const [c, code] of p.direct) {
        act.delete(c);
        fell.set(c, code);
      }
    } else {
      // Something else lost its slot or came in: find the one copy whose return fixes it; otherwise the first selected copy goes back.
      const chosen = new Set((x.sel ?? []).map((s) => s.id));
      const cands = [...act.keys()].filter((c) => chosen.has(c)).sort(cmp);
      const list = cands.length ? cands : [...act.keys()].sort(cmp);
      let pick: string | undefined;
      for (const c of list) {
        const trial = new Map(act);
        trial.delete(c);
        const t = problems(run(trial), trial);
        if (t.direct.size === 0 && t.indirect === undefined) {
          pick = c;
          break;
        }
      }
      const gone = pick ?? list[0]!;
      act.delete(gone);
      fell.set(gone, p.indirect ?? "selection-failed");
    }
    x = run(act);
  }
}

export interface PayloadLimits {
  maxTokens: number;
  reviewMaxTokens: number;
  reviewMaxSkillTokens: number;
}

/** The payload limits of the configuration (skills.selection and skills.review), as the sessions use them. */
export function payloadLimitsOf(skills: { selection: { max_tokens: number }; review: { max_tokens: number; max_skill_tokens: number } }): PayloadLimits {
  return { maxTokens: skills.selection.max_tokens, reviewMaxTokens: skills.review.max_tokens, reviewMaxSkillTokens: skills.review.max_skill_tokens };
}

/** The coding block and the reviewer block of a selection, rendered as the sessions render them. Pure. */
function renderBoth(reg: Pick<SkillRegistry, "byKey">, selected: readonly SelectedSkill[], limits: PayloadLimits) {
  const list: PayloadSkill[] = [];
  for (const s of selected) {
    const pkg = reg.byKey.get(`${s.id}@${s.version}`)?.pkg;
    if (!pkg) continue;
    list.push({ id: s.id, version: s.version, digest: s.digest, selection: s.reason, requiredBy: s.requiredBy, description: pkg.description, instructions: pkg.instructions });
  }
  const coding = renderSkillPayload(list, { maxTokens: limits.maxTokens });
  const eligible: ReviewSkill[] = [];
  for (const key of coding.loaded) {
    const pkg = reg.byKey.get(key)?.pkg;
    const s = list.find((x) => `${x.id}@${x.version}` === key);
    if (!pkg || !s || !pkg.review) continue;
    if (pkg.roles.length && !pkg.roles.includes("reviewer")) continue;
    eligible.push({ id: s.id, version: s.version, digest: s.digest, description: pkg.description, review: pkg.review });
  }
  const review = renderReviewPayload(eligible, { maxTokens: Math.min(limits.reviewMaxTokens, limits.maxTokens), maxSkillTokens: limits.reviewMaxSkillTokens, below: coding.estimatedTokens });
  return { list, coding, review };
}

const keyId = (key: string) => key.slice(0, key.lastIndexOf("@"));

/**
 * The copies (ids in `copyIds`, with the built-in id they stand for) that the real coder payload or the real reviewer block would not
 * carry, checked alone and against the `baseline` selection (no copies). A copy is also named when it pushes a skill the baseline
 * loaded out of either block: then every copy of the selection is named, so the loop moves them all back and ends. Pure.
 */
export function libraryPayloadFailures(
  reg: Pick<SkillRegistry, "byKey">,
  selected: readonly SelectedSkill[],
  copyIds: ReadonlyMap<string, { review: boolean; builtin: string }>,
  limits: PayloadLimits,
  baseline?: readonly SelectedSkill[],
): { copyId: string; code: LibraryFallbackCode }[] {
  const out = new Map<string, LibraryFallbackCode>();
  const { list, coding, review } = renderBoth(reg, selected, limits);
  for (const k of coding.omitted) if (copyIds.has(keyId(k))) out.set(keyId(k), "over-budget");
  if (coding.blocked && copyIds.has(keyId(coding.blocked))) out.set(keyId(coding.blocked), "over-budget");
  const carried = new Set(review.loaded.map(keyId));
  for (const [id, want] of copyIds) {
    if (want.review && list.some((s) => s.id === id) && !carried.has(id)) out.set(id, out.get(id) ?? "no-review-checks");
  }
  if (baseline) {
    // A copy stands for its built-in skill: a built-in the baseline loaded must still be loaded under one of its names.
    const slot = (key: string) => copyIds.get(keyId(key))?.builtin ?? keyId(key);
    const base = renderBoth(reg, baseline, limits);
    const lost = (before: readonly string[], after: readonly string[]) => {
      const now = new Set(after.map(slot));
      return before.some((k) => !now.has(slot(k)));
    };
    if (lost(base.coding.loaded, coding.loaded) || lost(base.review.loaded, review.loaded)) {
      for (const copyId of copyIds.keys()) if (selected.some((s) => s.id === copyId) && !out.has(copyId)) out.set(copyId, "over-budget");
    }
  }
  return [...out].map(([copyId, code]) => ({ copyId, code }));
}

/** The log lines of a round. `prefix` is "skill library" or "review context". */
export function libraryLogLines(uses: readonly LibraryUse[], prefix: string): string[] {
  return uses.map((u) =>
    u.use === "library"
      ? `    · ${prefix}: ${u.builtin} uses the library copy ${u.id}@${u.version} (${u.digest})`
      : `    ! ${prefix}: ${u.builtin} uses the built-in skill ${u.id}@${u.version}: ${u.code ?? "selection-failed"} (${LIBRARY_FALLBACK_TEXT[u.code ?? "selection-failed"]})`,
  );
}
