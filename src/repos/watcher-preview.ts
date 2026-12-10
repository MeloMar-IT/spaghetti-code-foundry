import { createHash } from "node:crypto";
import type { SettingChange } from "../auth/audit-changes.js";
import { compareCodeUnits } from "../code-unit-order.js";
import { problemText, type WatcherProblem } from "./watcher-settings.js";

/** What a change of a watcher will do, before it is saved (#1309). The planning itself is in watchers.ts. */

/** Who makes a change of a watcher. */
export type ChangeActor = "person" | "setup-agent" | "controller";

export interface WatcherPreview {
  action: "add" | "change";
  repoId: string;
  /** "" when an add has no usable id. */
  id: string;
  actor: ChangeActor;
  /** null for an add. */
  before: Record<string, unknown> | null;
  /** null when the options do not parse. */
  after: Record<string, unknown> | null;
  /** The top-level options that differ. */
  changed: string[];
  /** One line per changed value, complete; masked options have no old and new. */
  diff: SettingChange[];
  problems: WatcherProblem[];
  ok: boolean;
  /** The hash of the change; only when `ok`. A save that sends it is refused when it is stale. */
  shown?: string;
}

/** JSON with the keys of every object sorted, so the order of the keys does not change the hash. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => canonical(x ?? null)).join(",")}]`;
  if (typeof v !== "object" || v === null) return JSON.stringify(v) ?? "null";
  const entries = Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => compareCodeUnits(a, b));
  return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(",")}}`;
}

export function previewHash(repoId: string, id: string, before: object | null, after: object): string {
  return createHash("sha256").update(canonical({ repoId, id, before, after })).digest("hex");
}

const ACTOR_WORDS: Record<ChangeActor, string> = { person: "", "setup-agent": " (setup agent)", controller: " (controller)" };

/** The start of an audit line about a watcher. */
export function watcherAuditPrefix(id: string, actor: ChangeActor = "person"): string {
  return `watcher ${id}${ACTOR_WORDS[actor]}: `;
}

/** A value on one line: text as it is, anything else (and text with control characters) as JSON. */
function oneLine(v: unknown): string {
  return typeof v === "string" && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(v) ? v : (JSON.stringify(v) ?? String(v));
}

/**
 * The variables a run of the flow starts with, for `scf watch --preview`. A flow that cannot be loaded is a problem of the
 * preview (its defaults and variables cannot be checked), never a silent gap that prints "No problems.".
 */
export function previewFlowVars(load: () => Record<string, string>): { vars?: Record<string, string>; problem?: WatcherProblem } {
  try {
    return { vars: load() };
  } catch (e) {
    const why = (e instanceof Error ? e.message : "unknown error").replace(/[\r\n]+/g, " ");
    return { problem: { path: "flow", message: `the flow cannot be loaded: ${why}` } };
  }
}

/** What `scf watch --preview` prints: the settings, each variable against the flow's default, and every problem. */
export function watchPreviewText(settings: Record<string, unknown>, flowVars: Record<string, string> | undefined, problems: readonly WatcherProblem[]): string {
  const lines = ["Preview of the watcher (nothing is saved and nothing starts):"];
  for (const [k, v] of Object.entries(settings)) {
    if (k !== "id" && k !== "vars" && v !== undefined) lines.push(`  ${k}: ${oneLine(v)}`);
  }
  const given = (typeof settings.vars === "object" && settings.vars !== null ? settings.vars : {}) as Record<string, unknown>;
  const flow = flowVars ?? {};
  // the watcher sets github_repo itself; the flow's placeholder is not what a run gets
  const names = [...new Set([...Object.keys(given), ...Object.keys(flow).filter((n) => n !== "github_repo")])].sort(compareCodeUnits);
  for (const n of names) {
    if (!Object.hasOwn(given, n)) {
      lines.push(`  vars.${n}: ${oneLine(flow[n])} (the flow's default)`);
      continue;
    }
    let note = "";
    if (!Object.hasOwn(flow, n)) note = flowVars ? " (not in the flow)" : "";
    else if (flow[n] !== given[n]) note = ` (the flow: ${oneLine(flow[n])})`;
    lines.push(`  vars.${n}: ${oneLine(given[n])}${note}`);
  }
  if (problems.length) lines.push("Problems:", ...problems.map((p) => `  ${problemText(p)}`));
  else lines.push("No problems.");
  return `${lines.join("\n")}\n`;
}
