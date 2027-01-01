import { z } from "zod";
import { StoreError } from "../auth/store.js";
import { effectiveLifecycle, LIFECYCLE_STATES, lifecycleReasonProblem, RUN_ID_RE } from "../skills/lifecycle.js";
import { parseSkillKey } from "../skills/lock.js";
import { applyAllowance, applyTransition, type ApplyFail } from "../skills/lifecycle-cli.js";
import { clearSkillRegistryCache, discoverSkills, findSkill, type RegisteredSkill } from "../skills/registry.js";
import { resolveOptionsFrom } from "../skills/resolve.js";
import { SkillIdSchema } from "../skills/schema.js";
import {
  LIBRARY_CHOICES_FILE, LIBRARY_FALLBACK_TEXT, libraryCopy, libraryCopyId, libraryCopyState, libraryPayloadFailures, payloadLimitsOf, readLibraryChoices, setLibraryChoice,
  type LibraryChoicesRead, type LibraryFallbackCode,
} from "../skills/library-versions.js";
import { workspaceSkillsDir } from "../home.js";
import type { Config } from "../config.js";
import type { RepoRecord } from "../auth/repos.js";
import { approvedReleases } from "../skills/approvals.js";
import { readAutoUpdates } from "../skills/auto-updates.js";
import { gapLedgerFile, readGapLedgerChecked } from "../skills/gap-issues.js";
import { libraryProblems, listStagedRecords, unusedSkills, type LibraryStatusInput } from "../skills/library-status.js";
import { ownLibrarySource } from "../skills/library-source.js";
import { MAX_RELEASE_V2_BYTES, readRelease, type ReleaseRead } from "../skills/release.js";
import { listStoredReleases } from "../skills/release-store.js";
import { HttpError, readJson, send } from "./http.js";
import type { Route } from "./server.js";
import { compareCodeUnits } from "../code-unit-order.js";

// Admin routes for the skill lifecycle. The checks are the ones of `scf skills lifecycle` and `scf skills allow-run`.

const Key = z.string().refine((k) => parseSkillKey(k) !== undefined, "not a skill key (expected id@version)");
const Reason = z.string().refine((r) => lifecycleReasonProblem(r) === undefined, "not a valid reason (1-200 characters, trimmed, no control characters, no credential)");
const Transition = z.object({ key: Key, state: z.enum(LIFECYCLE_STATES), reason: Reason, replacement: Key.optional() }).strict();
const Allowance = z.object({ runId: z.string().regex(RUN_ID_RE, "not a run id"), key: Key, reason: Reason }).strict();

const STATUS: Record<ApplyFail["status"], number> = {
  unknown: 404,
  "no-run": 404,
  "bad-input": 400,
  unapproved: 409,
  "release-revoked": 409,
  "bad-replacement": 409,
  "not-locked": 409,
  "bad-transition": 409,
  "not-quarantined": 409,
  full: 409,
  unreadable: 409,
};

function body<T extends z.ZodType>(schema: T, raw: unknown): z.infer<T> {
  const r = schema.safeParse(raw);
  if (!r.success) {
    throw new HttpError(400, "invalid body", undefined, { issues: r.error.issues.slice(0, 50).map((i) => ({ path: i.path.join("."), message: i.message })) });
  }
  return r.data;
}

/** A locked data folder answers 503; any other write problem is not described to the caller. */
function storeFailure(e: unknown): never {
  if (e instanceof StoreError && e.kind === "locked") throw new HttpError(503, "the data folder is busy; try again");
  throw e;
}

/** Everything `unusedSkills` needs, read from the data folder. Reads only; every reader here never throws. `repos` is for tests. */
export function libraryStatusInput(skills: Config["skills"], config: () => Config, repos?: () => readonly RepoRecord[]): LibraryStatusInput {
  const lib = ownLibrarySource({ config, ...(repos ? { repos } : {}) });
  const releases = listStoredReleases();
  const manifests = new Map<string, ReleaseRead>();
  for (const r of releases.releases) manifests.set(`${r.catalogue}@${r.version}`, readRelease(r.dir, MAX_RELEASE_V2_BYTES));
  const repo = skills.authoring.repository.trim();
  const checked = repo ? readGapLedgerChecked(gapLedgerFile(), repo, { allLibrary: true }) : undefined;
  return {
    ...(lib ? { library: { id: lib.id, repositoryKey: lib.repositoryKey } } : {}),
    ledger: { names: Object.keys(checked?.ledger.library ?? {}), ...(checked?.problem ? { problem: checked.problem } : {}) },
    autoUpdates: readAutoUpdates(),
    releases,
    manifests,
    approvals: approvedReleases(skills.releases),
    staged: listStagedRecords(),
    registry: discoverSkills(skills),
  };
}

const LibraryChoiceBody = z.object({ id: SkillIdSchema, use: z.enum(["library", "built-in"]) }).strict();

export interface LibraryVersionRow {
  id: string;
  choice: "library" | "built-in";
  /** Which one runs use now. */
  uses: "library" | "built-in";
  builtin?: { version: string; digest: string };
  library?: { id: string; version: string; digest: string; release: string };
  /** Why runs use the built-in skill although the owner chose the library copy. */
  code?: LibraryFallbackCode;
  text?: string;
  /** The copy is usable alone; a run that also needs other skills can still use the built-in version. */
  mayFallBack?: true;
}

/** The payload check of one copy alone (the coding block, then the reviewer block), with the same limits as the lock. */
function aloneFailure(reg: Parameters<typeof libraryCopyState>[0], copy: RegisteredSkill, builtinId: string, builtinHasReview: boolean, skills: Config["skills"]): LibraryFallbackCode | undefined {
  const selected = [{ id: copy.id, version: copy.version, digest: copy.digest, reason: "requested" as const, requiredBy: [], estimatedTokens: 0 }];
  const copies = new Map([[copy.id, { review: builtinHasReview, builtin: builtinId }]]);
  return libraryPayloadFailures(reg, selected, copies, payloadLimitsOf(skills))[0]?.code;
}

/** The built-in ids that have an approved library copy or a choice, sorted by id. Pure; reads nothing. */
export function libraryVersionRows(skills: Config["skills"], reg: Parameters<typeof libraryCopyState>[0], choices: LibraryChoicesRead): LibraryVersionRow[] {
  const chosen = choices.state === "ok" ? choices.ids : {};
  const repository = skills.authoring.repository;
  const opts = { role: "coder" as const, ...resolveOptionsFrom(skills) };
  const ids = [...new Set(reg.skills.filter((s) => s.source === "builtin").map((s) => s.id))].sort(compareCodeUnits);
  const rows: LibraryVersionRow[] = [];
  for (const id of ids) {
    const builtin = findSkill(reg, id);
    if (!builtin || builtin.source !== "builtin") continue;
    const copyId = libraryCopyId(repository, id);
    const present = copyId ? libraryCopy(reg, copyId) : undefined;
    const isChosen = chosen[id] !== undefined;
    if (!present && !isChosen) continue;
    const st = libraryCopyState(reg, id, { repository, tools: skills.tools, opts, builtinHasReview: builtin.pkg.review !== undefined });
    // The copy alone must fit the coding and the reviewer blocks, as the lock checks it; other skills of a run can still move it back.
    const alone = st.copy ? aloneFailure(reg, st.copy, id, builtin.pkg.review !== undefined, skills) : undefined;
    const usable = st.copy && !alone ? st.copy : undefined;
    const uses = isChosen && usable ? "library" : "built-in";
    const code = isChosen && !usable ? (choices.state === "unreadable" ? "choices-unreadable" : (alone ?? st.code)) : undefined;
    const shown = st.copy ?? present;
    rows.push({
      id,
      choice: isChosen ? "library" : "built-in",
      uses,
      builtin: { version: builtin.version, digest: builtin.digest },
      ...(shown ? { library: { id: shown.id, version: shown.version, digest: shown.digest, release: shown.label.slice("release ".length) } } : {}),
      ...(code ? { code, text: LIBRARY_FALLBACK_TEXT[code] } : {}),
      ...(uses === "library" ? { mayFallBack: true as const } : {}),
    });
  }
  return rows;
}

export const skillRoutes: Route = async (ctx, req, res, seg, method, user) => {
  if (seg[0] !== "skills") return false;
  if (seg[1] === "library-versions" && !seg[2]) {
    if (method === "GET") {
      const choices = readLibraryChoices();
      const rows = libraryVersionRows(ctx.config().skills, discoverSkills(ctx.config().skills), choices);
      return send(res, 200, { rows, ...(choices.state === "unreadable" ? { problem: `${LIBRARY_CHOICES_FILE} ${choices.reason}` } : {}) }), true;
    }
    if (method === "POST") {
      const b = body(LibraryChoiceBody, await readJson(req));
      // Only an active built-in skill can get a library choice; undoing a choice for any valid id is always allowed.
      if (b.use === "library" && findSkill(discoverSkills(ctx.config().skills), b.id)?.source !== "builtin") throw new HttpError(404, "not a built-in skill");
      try {
        const by = user.id.replace(/[^\w.@-]/g, "_").slice(0, 100) || "admin";
        const r = setLibraryChoice(b.id, b.use, { by, waitMs: 0 });
        return send(res, 200, { id: b.id, choice: b.use, changed: r !== "unchanged" }), true;
      } catch (e) {
        if (e instanceof StoreError && (e.kind === "unreadable" || e.kind === "too-large" || e.kind === "wrong-format")) throw new HttpError(409, e.message);
        return storeFailure(e);
      }
    }
    return false;
  }
  if (seg[1] === "library" && !seg[2] && method === "GET") {
    const i = libraryStatusInput(ctx.config().skills, ctx.config);
    return send(res, 200, { skills: unusedSkills(i), problems: libraryProblems(i) }), true;
  }
  if (seg[1] !== "lifecycle") return false;
  const reg = () => discoverSkills(ctx.config().skills);
  if (!seg[2] && method === "GET") {
    const r = reg();
    const keys = [...new Set([...(r.lifecycle?.keys() ?? []), ...(r.revoked?.keys() ?? [])])].sort(compareCodeUnits);
    const states = keys.flatMap((key) => {
      const e = effectiveLifecycle(r, key);
      return e ? [{ key, ...e }] : [];
    });
    const problem = r.problems.find((p) => p.kind === "lifecycle")?.reason;
    return send(res, 200, { states, ...(problem ? { problem } : {}) }), true;
  }
  if (!seg[2] && method === "POST") {
    const b = body(Transition, await readJson(req));
    try {
      const r = applyTransition(reg(), { ...b, by: user.id, runsDir: ctx.opts.runsDir, waitMs: 0 });
      if (r.status !== "ok") throw new HttpError(STATUS[r.status], r.reason);
      clearSkillRegistryCache();
      return send(res, 200, { transition: r.transition, lockedRuns: r.lockedRuns }), true;
    } catch (e) {
      return storeFailure(e);
    }
  }
  if (seg[2] === "allow-run" && !seg[3] && method === "POST") {
    const b = body(Allowance, await readJson(req));
    try {
      const r = applyAllowance((ws) => discoverSkills(ctx.config().skills, { skillsDir: workspaceSkillsDir(ws) }), { ...b, by: user.id, runsDir: ctx.opts.runsDir, waitMs: 0 });
      if (r.status !== "ok") throw new HttpError(STATUS[r.status], r.reason);
      clearSkillRegistryCache();
      return send(res, 200, { allowance: r.allowance, added: r.added }), true;
    } catch (e) {
      return storeFailure(e);
    }
  }
  return false;
};
