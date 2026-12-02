/**
 * What a move or backup takes along (#1040), by the catalogue. `dataChoices` turns one inventory into the count and size
 * of every option; `selectedSize` adds up one selection. The command line, the API and the web interface use these
 * two, so they show the same numbers (ui/admin-data.js repeats the sum; a test ties them). Nothing is exported here.
 */
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { CatalogueItem, HistoryType } from "./catalogue.js";
import type { DrainState } from "./drain.js";
import { sizeText, type Inventory } from "./inventory.js";

export type Keep = "none" | "7d" | "30d" | "90d" | "all";
export const KEEPS: readonly Keep[] = ["none", "7d", "30d", "90d", "all"];
export const DAYS = { "7d": 7, "30d": 30, "90d": 90 } as const;

export const HISTORY_TYPES: readonly HistoryType[] = ["runs", "audit", "usage", "telemetry", "digests", "findings"];
export const HISTORY_LABELS: Readonly<Record<HistoryType, string>> = {
  runs: "Run records and evidence",
  audit: "Audit log",
  usage: "Usage and costs",
  telemetry: "Telemetry",
  digests: "Daily digests",
  findings: "Monitor findings",
};

export interface Selection {
  version: 1;
  history: Record<HistoryType, Keep>;
  /** Take state along; it only goes when the Foundry is drained. */
  state: boolean;
  /** Take run workspaces and caches along. */
  rebuildable: boolean;
}

export const DEFAULT_SELECTION: Readonly<Selection> = Object.freeze({
  version: 1 as const,
  history: Object.freeze({ runs: "90d", audit: "all", usage: "all", telemetry: "none", digests: "30d", findings: "30d" } as const),
  state: true,
  rebuildable: false,
});

export const SELECTION_FILE = "data-selection.json";
export const SELECTION_BYTES = 64 * 1024;

/** The run workspaces: machine items by kind, but the owner may take them along (they are rebuilt). */
export const RUN_WORKSPACE_IDS: readonly string[] = ["runs/*/workspace", "archived-runs-archive/*/workspace"];

/** Set up again on the new computer. A fixed list for now. */
export const REDO: readonly string[] = [
  "Sign in to the agents (Claude Code and Codex)",
  "Add the Keychain items again",
  "Install the login agent (LaunchAgent): scf service install",
  "Sign the command line in: scf login",
];

export type Group = "essential" | "state" | "history" | "rebuildable" | "never";

export function groupOf(item: CatalogueItem): Group {
  switch (item.kind) {
    case "essential":
    case "state":
    case "history":
      return item.kind;
    case "machine":
      return RUN_WORKSPACE_IDS.includes(item.id) ? "rebuildable" : "never";
    case "cache":
      // temporary and system files are never taken: they hold half-written copies, some of secrets
      return item.path.startsWith("**/") || /\.tmp($|-)/.test(item.path) ? "never" : "rebuildable";
    case "lock":
      return "never";
  }
}

export class SelectionError extends Error {}

/** A key from outside, short and without control characters, for a message. */
const named = (key: string) => `"${key.slice(0, 40).replace(/[\u0000-\u001f\u007f-\u009f]/g, "?")}"`;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Checks a selection from outside. A missing history type or yes/no field gets its default; unknown keys are refused. */
export function parseSelection(value: unknown): Selection {
  if (!isObject(value)) throw new SelectionError("a selection must be a JSON object");
  for (const key of Object.keys(value)) {
    if (key === "essentials") throw new SelectionError('unknown key "essentials": essentials are always included');
    if (key === "machine") throw new SelectionError('unknown key "machine": items of this computer are never included');
    if (!["version", "history", "state", "rebuildable"].includes(key)) throw new SelectionError(`unknown key ${named(key)}`);
  }
  if (value.version !== 1) throw new SelectionError('"version" must be 1');
  const history = { ...DEFAULT_SELECTION.history };
  if (value.history !== undefined) {
    if (!isObject(value.history)) throw new SelectionError('"history" must be a JSON object');
    for (const [type, keep] of Object.entries(value.history)) {
      if (!(HISTORY_TYPES as readonly string[]).includes(type)) throw new SelectionError(`unknown history type ${named(type)}`);
      if (!(KEEPS as readonly unknown[]).includes(keep)) throw new SelectionError(`history ${named(type)} must be one of ${KEEPS.join(", ")}`);
      history[type as HistoryType] = keep as Keep;
    }
  }
  const flag = (key: "state" | "rebuildable"): boolean => {
    const v = value[key] === undefined ? DEFAULT_SELECTION[key] : value[key];
    if (typeof v !== "boolean") throw new SelectionError(`"${key}" must be true or false`);
    return v;
  };
  return { version: 1, history, state: flag("state"), rebuildable: flag("rebuildable") };
}

/** The selection in a file; undefined when there is no file. Its errors never name a path. */
export function readSelection(file: string): Selection | undefined {
  let text: string;
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new SelectionError("it is not a file");
      if (st.size > SELECTION_BYTES) throw new SelectionError("the file is larger than 64 KB");
      text = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    if (e instanceof SelectionError) throw e;
    const code = (e as NodeJS.ErrnoException).code ?? "error";
    if (code === "ENOENT") return undefined;
    throw new SelectionError(`the file cannot be read (${code})`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new SelectionError("the file is not valid JSON");
  }
  return parseSelection(value);
}

export function writeSelection(file: string, s: Selection): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`);
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

export interface Sizes {
  count: number;
  bytes: number;
  /** A part of a file was counted by time: the size is "about". */
  estimated?: boolean;
}

export interface DataChoices {
  essentials: Sizes;
  state: Sizes & DrainState;
  rebuildable: Sizes;
  history: { type: HistoryType; label: string; options: Record<Keep, Sizes> }[];
  /** Items of this computer, locks and temporary files: never taken. */
  never: Sizes;
  redo: readonly string[];
  /** Paths the catalogue does not know: never taken. */
  unknown: Sizes;
  /** False when a part of the data folder could not be read: the sizes may be too low. */
  complete: boolean;
}

const sum = (list: { count: number; bytes: number }[]): Sizes =>
  list.reduce<Sizes>((a, x) => ({ count: a.count + x.count, bytes: a.bytes + x.bytes }), { count: 0, bytes: 0 });

/** What of the entries is newer than `cut`. An entry with times on both sides counts by the part of its time after it. */
function since(entries: { bytes: number; oldest: string; newest: string }[], cut: number): Sizes {
  const out: Sizes = { count: 0, bytes: 0 };
  for (const e of entries) {
    const oldest = Date.parse(e.oldest);
    const newest = Date.parse(e.newest);
    if (oldest >= cut) {
      out.count++;
      out.bytes += e.bytes;
    } else if (newest >= cut && newest > oldest) {
      out.count++;
      out.bytes += Math.round((e.bytes * (newest - cut)) / (newest - oldest));
      out.estimated = true;
    }
  }
  return out;
}

/** The count and size of every option. `inv` must have been made with `entries: true`. */
export function dataChoices(inv: Inventory, o: { now: number; drain: DrainState }): DataChoices {
  const found = inv.entries;
  if (!found) throw new Error("the inventory has no entries");
  const group = (g: Group) => inv.items.filter((i) => groupOf(i) === g);
  const history = HISTORY_TYPES.map((type) => {
    const rows = group("history").filter((i) => i.history!.type === type);
    const ids = new Set(rows.map((i) => i.id));
    const entries = found.filter((e) => ids.has(e.id));
    const window = (keep: keyof typeof DAYS) => since(entries, o.now - DAYS[keep] * 86_400_000);
    return { type, label: HISTORY_LABELS[type], options: { none: { count: 0, bytes: 0 }, "7d": window("7d"), "30d": window("30d"), "90d": window("90d"), all: sum(rows) } };
  });
  return {
    essentials: sum(group("essential")),
    state: { ...sum(group("state")), ...o.drain },
    rebuildable: sum(group("rebuildable")),
    history,
    never: sum(group("never")),
    redo: REDO,
    unknown: { count: inv.unknown.length, bytes: sum(inv.unknown.map((u) => ({ count: 1, bytes: u.bytes }))).bytes },
    complete: inv.complete,
  };
}

/** Why state is left out; only for a Foundry that is not drained. */
export function drainText(d: DrainState): string {
  return d.unknown
    ? "State is left out: it could not be checked whether the Foundry is drained."
    : `State is left out until the Foundry is drained: ${d.queued} queued, ${d.running} running.`;
}

export function selectedSize(c: DataChoices, s: Selection): Sizes & { warnings: string[]; stateIncluded: boolean } {
  const stateIncluded = s.state && c.state.drained;
  const parts: Sizes[] = [c.essentials, ...c.history.map((h) => h.options[s.history[h.type]])];
  if (stateIncluded) parts.push(c.state);
  if (s.rebuildable) parts.push(c.rebuildable);
  const warnings: string[] = [];
  if (s.state && !c.state.drained) warnings.push(drainText(c.state));
  if (s.rebuildable) warnings.push(`Run workspaces and caches are rebuilt by the Foundry; taking them adds ${sizeText(c.rebuildable.bytes)}.`);
  return { ...sum(parts), ...(parts.some((p) => p.estimated) ? { estimated: true } : {}), warnings, stateIncluded };
}
