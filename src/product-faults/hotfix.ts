import { prepareAuditLocked } from "../auth/audit.js";
import { withAuthLock } from "../auth/store.js";
import type { Config } from "../config.js";
import { effectiveVars } from "../engine/runner.js";
import { hotfixState } from "../engine/guards.js";
import { nextStep, type NextData } from "../next-step.js";
import { loadWatcherFlow } from "../queue/watcher.js";
import type { TurnSource } from "../your-turn.js";
import type { LockFn } from "./investigate.js";
import { AlertInputError } from "./model.js";
import { productFaultsFile, readProductFaults } from "./store.js";
import { hotfixStage, readFaultStories, readProductFault, saveFaultStory, type FaultListItem, type FaultStory } from "./story-files.js";

/**
 * Urgent product faults (#1805). An urgent fault's bug story is made without labels and waits for a person: "Approve hotfix" adds the
 * flow's hotfix label and then the build label (the existing hotfix path does the rest), "Build as a normal bug" adds only the build
 * label. The engine still decides by itself, at the start of a run, whether it is a hotfix.
 */

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];

/** The optional `severity` of an alert body (an object). Any other value is refused with a fixed text. */
export function alertSeverity(body: unknown): Severity | undefined {
  if (typeof body !== "object" || body === null || !("severity" in body)) return undefined;
  const v = (body as { severity?: unknown }).severity;
  if (v === undefined) return undefined;
  const found = SEVERITIES.find((s) => s === v);
  if (!found) throw new AlertInputError("severity must be critical, high, medium or low");
  return found;
}

export const isUrgent = (s: Severity | undefined): boolean => s === "critical";

/** `on`: the flow's hotfix path is on and names a label. `off`/`other`: it is not (the story is built as a normal bug). `none`: no issues watcher follows the repository. */
export interface FaultHotfixPolicy {
  state: "on" | "off" | "other" | "none";
  /** The first hotfix label (approve adds it). */
  label?: string;
  /** Every hotfix label of the flow, when the hotfix path is on (also when the build label clashes with one). */
  labels?: string[];
}

const MAX_LABEL = 50;

/** The hotfix path of the issues watcher that builds the stories of a repository. Never throws: a flow that cannot be loaded is `other`. */
export function faultHotfixPolicy(config: Config, foundryRepo: string, repo: string): FaultHotfixPolicy {
  const mine = config.watchers.filter((w) => w.enabled && w.source === "issues" && w.github_repo.toLowerCase() === repo.toLowerCase());
  const w = mine.find((x) => x.flow === "issue-gitflow" || x.flow === "default") ?? mine[0];
  if (!w) return { state: "none" };
  try {
    const flow = loadWatcherFlow(w, foundryRepo);
    const state = hotfixState(flow, config);
    if (state !== "on") return { state };
    const labels = (effectiveVars(flow, foundryRepo, w.vars)["hotfix_labels"] ?? "").split(",").map((l) => l.trim()).filter(Boolean);
    const first = labels[0];
    if (first === undefined || first.length > MAX_LABEL) return { state: "other" };
    // A build label that is also a hotfix label would make a story a hotfix without approval: the monitor makes no such story (stories.ts).
    const build = w.label.trim().toLowerCase();
    if (labels.some((l) => l.toLowerCase() === build)) return { state: "other", labels };
    return { state: "on", label: first, labels };
  } catch {
    return { state: "other" };
  }
}

export const HOTFIX_REASONS: Record<"none" | "off" | "other", string> = {
  none: "No issues watcher follows this repository, so the story is built as a normal bug when one does.",
  off: "Hotfixes to main are switched off (Settings → Safety), so the story is built as a normal bug.",
  other: "The flow of the issues watcher is not the unchanged issue-gitflow with a hotfix label, or its build label is a hotfix label, so the story is built as a normal bug or not at all.",
};

/** The labels a new story of a fault gets. `held`: it waits without labels. `decided`: a person already chose. */
export function storyLabels(entry: FaultStory | undefined, buildLabel: string): { labels: string[]; held: boolean; decided: boolean } {
  const h = entry?.hotfix;
  if (h?.decision === "approve" && h.label) return { labels: [h.label, buildLabel], held: false, decided: true };
  if (h) return { labels: [buildLabel], held: false, decided: true };
  if ((entry?.urgent && entry.urgent.normal === undefined) || entry?.held) return { labels: [], held: true, decided: false };
  return { labels: [buildLabel], held: false, decided: false };
}

/**
 * Does a saved decision still fit the hotfix path of the flow now (#1866)? A decline always does; an approval only while its label is one of
 * `hotfixLabels` (GapPolicy.hotfix: the flow's hotfix labels while the path is on), trimmed and in any letter case, as the flow matches them.
 */
export function decisionFits(decision: FaultStory["hotfix"] | undefined, hotfixLabels: readonly string[] | undefined): boolean {
  if (decision?.decision !== "approve") return true;
  const label = decision.label?.trim().toLowerCase();
  if (!label) return false;
  return (hotfixLabels ?? []).some((l) => l.trim().toLowerCase() === label);
}

export type FaultHotfixAction = "urgent" | "approve" | "decline";
const AUDIT: Record<FaultHotfixAction, "fault-urgent" | "hotfix-approve" | "hotfix-decline"> = { urgent: "fault-urgent", approve: "hotfix-approve", decline: "hotfix-decline" };

export interface FaultHotfixInput {
  id: string;
  action: FaultHotfixAction;
  by: string;
  policy: FaultHotfixPolicy;
  /** The reason this account may not approve a fault that `urgentBy` marked urgent (undefined for an alert). */
  refusal: (urgentBy: string | undefined) => string | undefined;
  now: Date;
  file?: string;
  lock?: LockFn;
}

export type FaultHotfixResult = { ok: true; item: FaultListItem } | { ok: false; status: 403 | 404 | 409; text: string };

const refuse = (status: 403 | 404 | 409, text: string): FaultHotfixResult => ({ ok: false, status, text });
export const NO_SUCH_FAULT = "no such fault";

/**
 * Marks a fault urgent, or approves or declines the hotfix of an urgent one. Everything runs under one lock: every check first (a
 * refusal writes no audit line), then the audit line, then the decision. A decision is never saved without its line. Throws a
 * StoreError when the lock, the audit log or a file cannot be had; nothing is saved then (but a line may stay when the save fails).
 */
export function faultHotfixAction(i: FaultHotfixInput): FaultHotfixResult {
  const file = i.file ?? productFaultsFile();
  const lock: LockFn = i.lock ?? ((fn, wait) => withAuthLock(fn, wait));
  const at = i.now.toISOString();
  return lock(() => {
    const found = readProductFault(i.id, file);
    if (!found) return refuse(404, NO_SUCH_FAULT);
    const cur = found.story;
    let make: (c: FaultStory | undefined) => FaultStory;
    if (i.action === "urgent") {
      if (cur?.urgent || cur?.issue !== undefined || cur?.pending !== undefined) return refuse(409, "This fault is already urgent, or its story is made or being made.");
      const st = i.policy.state;
      const normal = st === "on" ? undefined : HOTFIX_REASONS[st];
      make = (c) => ({ ...(c ?? { at }), urgent: { at, by: i.by, ...(normal !== undefined ? { normal } : {}) } });
    } else {
      if (hotfixStage(cur) !== "waiting" || found.item.verdict !== "bug") return refuse(409, "This fault is not waiting for a decision about a hotfix.");
      if (i.action === "approve") {
        const why = i.refusal(cur?.urgent && cur.urgent.by !== "alert" ? cur.urgent.by : undefined);
        if (why !== undefined) return refuse(403, why);
        if (i.policy.state !== "on" || !i.policy.label) return refuse(409, "The hotfix path is not on for this repository now, so the story can only be built as a normal bug.");
        const label = i.policy.label;
        make = (c) => ({ ...(c ?? { at }), hotfix: { decision: "approve", at, by: i.by, label } });
      } else {
        make = (c) => ({ ...(c ?? { at }), hotfix: { decision: "decline", at, by: i.by } });
      }
    }
    // Every check is done: the line is written first, so a saved decision always has its line.
    const log = prepareAuditLocked(i.by, { action: AUDIT[i.action], result: "ok", target: i.id, detail: found.fault.repo });
    try {
      log.write();
    } finally {
      log.close();
    }
    if (!saveFaultStory(i.id, (c) => make(c), i.now, file)) return refuse(404, NO_SUCH_FAULT);
    const after = readProductFault(i.id, file);
    return after ? { ok: true, item: after.item } : refuse(404, NO_SUCH_FAULT);
  });
}

/**
 * The "Approve hotfix" items of Your turn: one for each urgent fault judged a bug that waits for a decision, in a repository whose
 * hotfix path is on now. They cannot be dismissed. Never throws (any error gives none).
 */
export function faultHotfixTurns(config: Config, foundryRepo: string, watcher: string, file?: string): TurnSource[] {
  try {
    const path = file ?? productFaultsFile();
    const faults = readProductFaults(path).file.faults;
    const stories = readFaultStories(path).map;
    const configured = new Set(Object.keys(config.product_signals.repositories).map((r) => r.toLowerCase()));
    const policies = new Map<string, FaultHotfixPolicy>();
    const out: TurnSource[] = [];
    for (const f of faults) {
      const s = stories.get(f.id);
      if (f.investigation?.verdict !== "bug" || hotfixStage(s) !== "waiting" || !configured.has(f.repo.toLowerCase())) continue;
      let p = policies.get(f.repo.toLowerCase());
      if (!p) {
        p = faultHotfixPolicy(config, foundryRepo, f.repo);
        policies.set(f.repo.toLowerCase(), p);
      }
      if (p.state !== "on") continue;
      const since = s?.urgent?.at ?? s?.at ?? f.firstSeen;
      const data: NextData = {
        reason: `product fault ${f.id.slice(0, 12)} of ${f.repo}`,
        fault: { id: f.id },
        ...(s?.issue !== undefined ? { stories: [{ issue: s.issue, ...(s.url !== undefined ? { url: s.url } : {}) }] } : {}),
      };
      out.push({ key: `fault|hotfix|${f.id}`, next: nextStep("monitor_needs_you", { repo: f.repo, title: "Monitor" }, data), since, stamp: since, dismissable: false, watcher });
    }
    return out;
  } catch {
    return [];
  }
}
