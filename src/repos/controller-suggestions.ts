import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { z } from "zod";
import { dataHome, readJsonFile, withAuthLock, writeJsonFile } from "../auth/store.js";
import { liveRedactor } from "../credentials/redact.js";
import { digestOf, holdsSecret } from "./setting-backups.js";
import { changeTier, tierWhy } from "./setting-tiers.js";
import { controllerOffWhy } from "./controller-limits.js";
import { applyControllerChange, type ControllerApproval, type ControllerDeps, type ControllerProposal, type SafePreview } from "./watcher-controller.js";
import { listRepoWatchers } from "./watchers.js";

/**
 * Suggestions that need approval (#1316, epic #1297): a tier-2 change the controller proposes is kept here until an admin decides.
 * `controller-suggestions.json` in the data folder: `{ version: 1, pending: [...], dismissed: [{ key, at, by }] }`.
 * Offering never saves the watcher. Approving goes through `applyControllerChange` (active admin + the exact preview `shown`), so
 * this module adds no approval logic of its own. A dismissal key is a SHA-256 of repository, watcher, setting and value; keys are
 * never dropped, so a dismissed suggestion does not come back unchanged. A pending entry never holds a secret: such a proposal
 * is refused. The raw value is kept only for the save; views show the scrubbed value.
 */

export const controllerSuggestionsPath = () => join(dataHome(), "controller-suggestions.json");
export const SUGGESTIONS_MAX = 100;

const SuggestionSchema = z
  .object({
    id: z.string(), at: z.string(), repoId: z.string(), watcherId: z.string(), path: z.string(),
    value: z.unknown(), shownValue: z.unknown(), reason: z.string(), effect: z.string(), lines: z.array(z.string()), key: z.string(),
  })
  .strict();
const DismissedSchema = z.object({ key: z.string(), at: z.string(), by: z.string() }).strict();
const FileSchema = z.object({ version: z.literal(1), pending: z.array(SuggestionSchema), dismissed: z.array(DismissedSchema) }).strict();

export type ControllerSuggestion = z.infer<typeof SuggestionSchema>;
type Store = z.infer<typeof FileSchema>;

export interface SuggestionView {
  id: string;
  at: string;
  repoId: string;
  watcherId: string;
  path: string;
  /** The scrubbed value, as an admin sees it. */
  value: unknown;
  reason: string;
  effect: string;
  lines: string[];
  /** Why this setting needs an approval. */
  why: string;
}

export type OfferOutcome =
  | { status: "pending"; suggestion: SuggestionView }
  | { status: "duplicate" | "dismissed-before" }
  | { status: "refused" | "failed"; why: string };

export type PreviewOutcome = { status: "preview"; preview: SafePreview } | { status: "refused" | "failed"; why: string } | { status: "not-found" };
export type ApproveOutcome =
  | { status: "applied"; lines: string[]; backupId?: string; warning?: string }
  | { status: "refused" | "failed"; why: string }
  | { status: "not-found" };

const EMPTY: Store = { version: 1, pending: [], dismissed: [] };
const read = (): Store => readJsonFile(controllerSuggestionsPath(), FileSchema, EMPTY);
const write = (s: Store): void => writeJsonFile(controllerSuggestionsPath(), s);

export const suggestionKey = (repoId: string, watcherId: string, path: string, value: unknown): string => digestOf([repoId, watcherId, path, value ?? null]);

const viewOf = (s: ControllerSuggestion): SuggestionView => ({
  id: s.id, at: s.at, repoId: s.repoId, watcherId: s.watcherId, path: s.path, value: s.shownValue ?? null,
  reason: s.reason, effect: s.effect, lines: s.lines, why: tierWhy(s.path),
});

const proposalOf = (s: ControllerSuggestion): ControllerProposal => ({
  repoId: s.repoId, watcherId: s.watcherId, path: s.path, value: s.value === undefined ? null : s.value, reason: s.reason, effect: s.effect,
});

/** True when the watcher holds the suggested value already (for example after a crash between the save and the removal). */
function alreadyHeld(s: ControllerSuggestion, watchers: ReturnType<typeof listRepoWatchers>): boolean {
  const w = watchers.find((x) => x.repoId === s.repoId && x.id === s.watcherId);
  if (!w) return false;
  const stored: Record<string, unknown> = { ...w };
  const current = s.path.startsWith("vars.") ? (w.vars as Record<string, unknown> | undefined)?.[s.path.slice("vars.".length)] : stored[s.path];
  return isDeepStrictEqual(current ?? null, s.value ?? null);
}

const isTier2 = (s: { path: string; value?: unknown }): boolean => changeTier(s.path, s.value === undefined ? null : s.value) === 2;

const failedWords = "the suggestions could not be read or saved";

/** Removes pending entries under the lock; true when something was removed. */
function removePending(match: (s: ControllerSuggestion) => boolean): boolean {
  return withAuthLock(() => {
    const store = read();
    const pending = store.pending.filter((s) => !match(s));
    if (pending.length === store.pending.length) return false;
    write({ ...store, pending });
    return true;
  });
}

export async function offerControllerSuggestion(p: ControllerProposal, deps: ControllerDeps, now: Date = new Date()): Promise<OfferOutcome> {
  const redactor = deps.redactor ?? liveRedactor();
  if (typeof p?.path !== "string" || typeof p.repoId !== "string" || typeof p.watcherId !== "string" || p.value === undefined) {
    return { status: "refused", why: "the proposal is not valid" };
  }
  if (typeof p.effect !== "string") return { status: "refused", why: "a suggestion needs an expected effect" };
  if (changeTier(p.path, p.value) !== 2) return { status: "refused", why: `${p.path} does not need an approval for this value, so it is not offered as a suggestion` };
  if (holdsSecret([p.value, p.reason, p.effect], redactor)) return { status: "refused", why: "the proposal holds a value that looks like a secret" };
  const key = suggestionKey(p.repoId, p.watcherId, p.path, p.value);
  try {
    const seen = read();
    if (seen.dismissed.some((d) => d.key === key)) return { status: "dismissed-before" };
    if (seen.pending.some((s) => s.key === key)) return { status: "duplicate" };
    const out = await applyControllerChange(p, deps);
    if (out.status === "refused" || out.status === "failed") return { status: out.status, why: out.why };
    if (out.status !== "needs-approval" || out.proposal.effect === undefined) return { status: "failed", why: "the change could not be previewed" };
    const entry: ControllerSuggestion = {
      id: randomUUID(), at: now.toISOString(), repoId: p.repoId, watcherId: p.watcherId, path: p.path, value: p.value,
      shownValue: out.proposal.value, reason: out.proposal.reason, effect: out.proposal.effect, lines: out.preview.lines, key,
    };
    return withAuthLock((): OfferOutcome => {
      // the switch can be turned off while the preview waited: nothing is offered then
      const off = controllerOffWhy(deps.settings(), p.repoId);
      if (off) return { status: "refused", why: off };
      const store = read();
      if (store.dismissed.some((d) => d.key === key)) return { status: "dismissed-before" };
      if (store.pending.some((s) => s.key === key)) return { status: "duplicate" };
      const others = store.pending.filter((s) => !(s.repoId === p.repoId && s.watcherId === p.watcherId && s.path === p.path));
      write({ ...store, pending: [...others, entry].slice(-SUGGESTIONS_MAX) });
      return { status: "pending", suggestion: viewOf(entry) };
    });
  } catch {
    return { status: "failed", why: failedWords };
  }
}

export interface SuggestionFilter {
  repoId?: string;
  watcherId?: string;
  limit?: number;
}

/** The pending suggestions, newest first. Those whose watcher is gone or already holds the value are left out (the latter are removed). */
export function listControllerSuggestions(filter: SuggestionFilter = {}): SuggestionView[] {
  const watchers = listRepoWatchers();
  const all = read().pending;
  const done = all.filter((s) => alreadyHeld(s, watchers));
  if (done.length) {
    try {
      removePending((s) => done.some((d) => d.id === s.id));
    } catch {
      // hidden anyway; the next list or approve tries again
    }
  }
  const shown = all
    .filter((s) => !done.includes(s) && watchers.some((w) => w.repoId === s.repoId && w.id === s.watcherId))
    .filter((s) => (filter.repoId === undefined || s.repoId === filter.repoId) && (filter.watcherId === undefined || s.watcherId === filter.watcherId))
    .reverse()
    .map(viewOf);
  return filter.limit === undefined ? shown : shown.slice(0, filter.limit);
}

const find = (id: string): ControllerSuggestion | undefined => read().pending.find((s) => s.id === id);

/** One pending suggestion by id (for the server: which watcher it is about). Undefined when unknown. */
export function findControllerSuggestion(id: string): SuggestionView | undefined {
  const s = find(id);
  return s ? viewOf(s) : undefined;
}

export async function previewControllerSuggestion(id: string, deps: ControllerDeps): Promise<PreviewOutcome> {
  try {
    const s = find(id);
    if (!s) return { status: "not-found" };
    if (!isTier2(s)) return { status: "refused", why: "this change does not need an approval, so it is not applied from a suggestion" };
    const out = await applyControllerChange(proposalOf(s), deps);
    if (out.status === "needs-approval") return { status: "preview", preview: out.preview };
    if (out.status === "refused" || out.status === "failed") return { status: out.status, why: out.why };
    return { status: "failed", why: "the change could not be previewed" };
  } catch {
    return { status: "failed", why: failedWords };
  }
}

export async function approveControllerSuggestion(id: string, approval: ControllerApproval, deps: ControllerDeps): Promise<ApproveOutcome> {
  let s: ControllerSuggestion | undefined;
  try {
    s = find(id);
  } catch {
    return { status: "failed", why: failedWords };
  }
  if (!s) return { status: "not-found" };
  if (!isTier2(s)) return { status: "refused", why: "this change does not need an approval, so it is not applied from a suggestion" };
  const entry = s;
  const out = await applyControllerChange(proposalOf(entry), deps, approval);
  const cleanup = (): string | undefined => {
    try {
      removePending((x) => x.id === entry.id);
      return undefined;
    } catch {
      return "the change is saved, but the suggestion could not be removed";
    }
  };
  if (out.status === "applied") {
    const bad = cleanup();
    const warning = [out.warning, bad].filter((x) => x !== undefined).join("; ");
    return { status: "applied", lines: out.lines, ...(out.backupId ? { backupId: out.backupId } : {}), ...(warning ? { warning } : {}) };
  }
  if (out.status === "refused" && out.why.startsWith("unchanged") && alreadyHeld(entry, listRepoWatchers())) {
    const bad = cleanup();
    return { status: "applied", lines: [], warning: ["already applied", bad].filter((x) => x !== undefined).join("; ") };
  }
  if (out.status === "refused" || out.status === "failed") return { status: out.status, why: out.why };
  return { status: "failed", why: "the change could not be saved" };
}

/** Removes a suggestion and keeps its key, so the same proposal is not offered again. Undefined when the id is unknown. */
export function dismissControllerSuggestion(id: string, by: string, now: Date = new Date()): SuggestionView | undefined {
  return withAuthLock(() => {
    const store = read();
    const s = store.pending.find((x) => x.id === id);
    if (!s) return undefined;
    const dismissed = store.dismissed.some((d) => d.key === s.key) ? store.dismissed : [...store.dismissed, { key: s.key, at: now.toISOString(), by }];
    write({ ...store, pending: store.pending.filter((x) => x.id !== id), dismissed });
    return viewOf(s);
  });
}
