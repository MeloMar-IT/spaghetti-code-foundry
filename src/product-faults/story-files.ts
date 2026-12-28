// The bug stories of the product faults and their urgent state (#1804, #1805): `<name>.stories.json` and `<name>.hotfix.json` beside the
// fault record. An older Foundry never reads or writes these files, so their fields survive a rollback (see the notes on each file).
import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { writeAtomic } from "../engine/policy-store.js";
import { faultSummary, type FaultSummary, type ProductFault } from "./model.js";
import { isObject, isTime, keepDamaged, productFaultsFile, readFaultChecks, readProductFaults, recentLoss, type FaultCheck } from "./store.js";

/** The bug story of one fault (#1804), kept in `<name>.stories.json`. `pending` is saved before the create call and kept until its effect is known. */
export interface FaultStory {
  at: string;
  issue?: number;
  url?: string;
  pending?: { at: string };
  /** When the last try to make its story started; faults are taken in turn, the one tried longest ago first (#1852). */
  tried?: string;
  /** Why there is no story now (one short fixed line). */
  problem?: string;
  /** An urgent fault (#1805): `by` is `alert` or the account that marked it; `normal` is why it is built as a normal bug. */
  urgent?: { at: string; by: string; normal?: string };
  /** The person's decision for an urgent fault: `label` is the hotfix label (approve only). */
  hotfix?: { decision: "approve" | "decline"; at: string; by: string; label?: string };
  /** The story was made without labels and waits for a decision. */
  held?: true;
  /** The labels of the decision are on the story. */
  labelled?: string;
}

const MAX_PROBLEM = 300;
const MAX_LABEL = 50;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isBy = (v: unknown): v is string => typeof v === "string" && (v === "alert" || UUID_RE.test(v));

/** Where an urgent fault stands: no urgency, waiting for a person, hotfix approved, built as a normal bug on request, or built as a normal bug because the hotfix path is off. */
export type HotfixStage = "none" | "waiting" | "approved" | "declined" | "normal";

export function hotfixStage(s: FaultStory | undefined): HotfixStage {
  if (!s) return "none";
  if (s.hotfix) return s.hotfix.decision === "approve" ? "approved" : "declined";
  if (s.urgent?.normal !== undefined) return "normal";
  return s.urgent || s.held ? "waiting" : "none";
}

/** The urgent, hotfix, held and labelled fields of a stored entry; `ok` is false when one of them is malformed (it is then left out). */
function tidyHotfix(v: Record<string, unknown>): { fields: Pick<FaultStory, "urgent" | "hotfix" | "held" | "labelled">; ok: boolean } {
  const fields: Pick<FaultStory, "urgent" | "hotfix" | "held" | "labelled"> = {};
  let ok = true;
  const { urgent, hotfix, held, labelled } = v;
  if (urgent !== undefined) {
    if (isObject(urgent) && isTime(urgent.at) && isBy(urgent.by) && (urgent.normal === undefined || (typeof urgent.normal === "string" && urgent.normal.length >= 1 && urgent.normal.length <= MAX_PROBLEM))) {
      fields.urgent = { at: urgent.at, by: urgent.by, ...(typeof urgent.normal === "string" ? { normal: urgent.normal } : {}) };
    } else ok = false;
  }
  if (hotfix !== undefined) {
    if (isObject(hotfix) && (hotfix.decision === "approve" || hotfix.decision === "decline") && isTime(hotfix.at) && isBy(hotfix.by)
      && (hotfix.label === undefined || (typeof hotfix.label === "string" && hotfix.label.length >= 1 && hotfix.label.length <= MAX_LABEL))
      && (hotfix.decision === "decline" || typeof hotfix.label === "string")) {
      fields.hotfix = { decision: hotfix.decision, at: hotfix.at, by: hotfix.by, ...(typeof hotfix.label === "string" ? { label: hotfix.label } : {}) };
    } else ok = false;
  }
  if (held !== undefined) {
    if (held === true) fields.held = true;
    else ok = false;
  }
  if (labelled !== undefined) {
    if (isTime(labelled)) fields.labelled = labelled;
    else ok = false;
  }
  return { fields, ok };
}

/**
 * The stories live beside the fault record, in `<name>.stories.json`, for the same reason as the investigations: an older Foundry
 * rewrites the record from the fields it knows, and never reads or writes this file. (#1804)
 */
export const storiesFile = (file: string): string => `${file.replace(/\.json$/, "")}.stories.json`;

/**
 * The urgent state of a fault (#1805) lives in `<name>.hotfix.json`, apart from the story fields: an older Foundry rewrites the stories
 * file with the fields it knows and drops the rest, so it never reads or writes this file, and an approval survives a rollback. The
 * urgent alerts that are recorded but not yet on their fault (the intake) are kept here too.
 */
export const hotfixFile = (file: string): string => `${file.replace(/\.json$/, "")}.hotfix.json`;

/** An urgent alert that is recorded but whose mark is not applied yet. `normal` is why it is built as a normal bug, when it is. */
export interface Intake {
  at: string;
  normal?: string;
}

/** A stored story entry (the story fields), or undefined when its basic parts are malformed. */
function tidyStory(v: unknown): FaultStory | undefined {
  if (!isObject(v)) return undefined;
  const { at, issue, url, pending, problem, tried } = v;
  if (!isTime(at)) return undefined;
  if (issue !== undefined && !(typeof issue === "number" && Number.isSafeInteger(issue) && issue >= 1)) return undefined;
  if (url !== undefined && !(typeof url === "string" && url.startsWith("https://github.com/") && url.length <= 300)) return undefined;
  if (problem !== undefined && !(typeof problem === "string" && problem.length >= 1 && problem.length <= MAX_PROBLEM)) return undefined;
  let pend: FaultStory["pending"];
  if (pending !== undefined) {
    if (!isObject(pending) || !isTime(pending.at)) return undefined;
    pend = { at: pending.at };
  }
  return { at, ...(issue !== undefined ? { issue } : {}), ...(url !== undefined ? { url } : {}), ...(pend ? { pending: pend } : {}), ...(problem !== undefined ? { problem } : {}), ...(isTime(tried) ? { tried } : {}) };
}

/** A stored hotfix entry: its time and whatever of the urgent fields is well formed (`ok` is false when one was left out). */
function tidyHotEntry(v: unknown): { entry: FaultStory; ok: boolean } | undefined {
  if (!isObject(v) || !isTime(v.at)) return undefined;
  const hot = tidyHotfix(v);
  return { entry: { at: v.at, ...hot.fields }, ok: hot.ok };
}

function tidyIntake(v: unknown): Intake | undefined {
  if (!isObject(v) || !isTime(v.at)) return undefined;
  if (v.normal !== undefined && !(typeof v.normal === "string" && v.normal.length >= 1 && v.normal.length <= MAX_PROBLEM)) return undefined;
  return { at: v.at, ...(typeof v.normal === "string" ? { normal: v.normal } : {}) };
}

/** The hotfix file: missing is none; not JSON or not version 1 is none and `broken`; a malformed entry is left out (`partial`). */
export function readHotfixFile(file: string = productFaultsFile()): { map: Map<string, FaultStory>; intake: Map<string, Intake>; broken: boolean; partial: boolean } {
  const map = new Map<string, FaultStory>();
  const intake = new Map<string, Intake>();
  let text: string;
  try {
    text = readFileSync(hotfixFile(file), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { map, intake, broken: false, partial: false };
    throw e;
  }
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return { map, intake, broken: true, partial: false };
  }
  if (!isObject(j) || j.version !== 1 || !isObject(j.hotfix) || !isObject(j.intake)) return { map, intake, broken: true, partial: false };
  let partial = false;
  for (const [id, v] of Object.entries(j.hotfix)) {
    const t = /^[0-9a-f]{64}$/.test(id) ? tidyHotEntry(v) : undefined;
    if (!t) {
      partial = true;
      continue;
    }
    if (!t.ok) partial = true;
    map.set(id, t.entry);
  }
  for (const [id, v] of Object.entries(j.intake)) {
    const i = /^[0-9a-f]{64}$/.test(id) ? tidyIntake(v) : undefined;
    if (i) intake.set(id, i);
    else partial = true;
  }
  return { map, intake, broken: false, partial };
}

/** The story fields of one stories file: missing is none; not JSON or not version 1 is none and `broken`; a malformed entry is left out (`partial`). */
function readStoryFile(file: string): { map: Map<string, FaultStory>; broken: boolean; partial: boolean } {
  const map = new Map<string, FaultStory>();
  let text: string;
  try {
    text = readFileSync(storiesFile(file), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { map, broken: false, partial: false };
    throw e;
  }
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return { map, broken: true, partial: false };
  }
  if (!isObject(j) || j.version !== 1 || !isObject(j.stories)) return { map, broken: true, partial: false };
  const entries = Object.entries(j.stories);
  for (const [id, v] of entries) {
    const s = /^[0-9a-f]{64}$/.test(id) ? tidyStory(v) : undefined;
    if (s) map.set(id, s);
  }
  return { map, broken: false, partial: map.size < entries.length };
}

/** The story of each fault with its urgent state: the stories file and the hotfix file, merged. As readInvestigations for the damage flags. */
export function readFaultStories(file: string = productFaultsFile()): { map: Map<string, FaultStory>; broken: boolean; partial: boolean } {
  const s = readStoryFile(file);
  const h = readHotfixFile(file);
  const map = new Map<string, FaultStory>();
  for (const id of new Set([...s.map.keys(), ...h.map.keys()])) {
    const st = s.map.get(id);
    const hot = h.map.get(id);
    const at = st?.at ?? hot?.at;
    if (at !== undefined) map.set(id, { ...(hot ?? {}), ...(st ?? {}), at });
  }
  // A damaged hotfix file is reported as `partial` for the readers; the writers keep it by its own flags.
  return { map, broken: s.broken, partial: s.partial || h.partial || h.broken };
}

/** The story fields of an entry, or undefined when it has none (then the stories file has no entry for the fault). */
function storyPart(e: FaultStory): FaultStory | undefined {
  const { issue, url, pending, problem, tried } = e;
  if (issue === undefined && url === undefined && pending === undefined && problem === undefined && tried === undefined) return undefined;
  return { at: e.at, ...(issue !== undefined ? { issue } : {}), ...(url !== undefined ? { url } : {}), ...(pending !== undefined ? { pending } : {}), ...(problem !== undefined ? { problem } : {}), ...(tried !== undefined ? { tried } : {}) };
}

/** The urgent fields of an entry, or undefined when it has none. */
function hotPart(e: FaultStory): FaultStory | undefined {
  const { urgent, hotfix, held, labelled } = e;
  if (urgent === undefined && hotfix === undefined && held === undefined && labelled === undefined) return undefined;
  return { at: e.at, ...(urgent !== undefined ? { urgent } : {}), ...(hotfix !== undefined ? { hotfix } : {}), ...(held !== undefined ? { held } : {}), ...(labelled !== undefined ? { labelled } : {}) };
}

/** Writes both files (the hotfix file first, so a decision is on disk before the story that carries its labels). Entries of faults that are gone are dropped; intake is kept. */
function writeStoryFiles(file: string, stories: ReadonlyMap<string, FaultStory>, hot: ReadonlyMap<string, FaultStory>, intake: ReadonlyMap<string, Intake>, live: ReadonlySet<string>): void {
  const keep = <T>(m: ReadonlyMap<string, T>): Record<string, T> => Object.fromEntries([...m].filter(([k]) => live.has(k)));
  writeAtomic(hotfixFile(file), JSON.stringify({ version: 1, hotfix: keep(hot), intake: Object.fromEntries(intake) }, null, 2) + "\n");
  writeAtomic(storiesFile(file), JSON.stringify({ version: 1, stories: keep(stories) }, null, 2) + "\n");
}

/**
 * Changes the story entry of one fault: `next` gets the current entry (both files merged) and returns the new one, or undefined for no
 * write. Entries of faults that are gone are dropped. False when nothing was written (the fault is gone, or `next` said no). Load and write
 * with no await between: the caller holds withAuthLock. A damaged file is kept under a new name first; when that fails this throws.
 */
export function saveFaultStory(id: string, next: (cur: FaultStory | undefined) => FaultStory | undefined, now: Date, file: string = productFaultsFile()): boolean {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const faults = readProductFaults(file).file.faults;
  if (!faults.some((f) => f.id === id)) return false;
  const entry = next(readFaultStories(file).map.get(id));
  if (!entry) return false;
  const st = readStoryFile(file);
  const hot = readHotfixFile(file);
  keepDamaged(storiesFile(file), st.broken, st.partial, now);
  keepDamaged(hotfixFile(file), hot.broken, hot.partial, now);
  const stories = new Map(st.map);
  const hotMap = new Map(hot.map);
  const s = storyPart(entry);
  if (s) stories.set(id, s);
  else stories.delete(id);
  const h = hotPart(entry);
  if (h) hotMap.set(id, h);
  else hotMap.delete(id);
  writeStoryFiles(file, stories, hotMap, hot.intake, new Set(faults.map((f) => f.id)));
  return true;
}

/**
 * Records an urgent alert before its fault is recorded or marked (#1805): a restart between the two writes, or a failed second write, then
 * leaves the intake, and the next monitor check applies it before any story of the fault is made. Only inside withAuthLock.
 */
export function recordIntake(id: string, intake: Intake, now: Date, file: string = productFaultsFile()): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const st = readStoryFile(file);
  const hot = readHotfixFile(file);
  keepDamaged(storiesFile(file), st.broken, st.partial, now);
  keepDamaged(hotfixFile(file), hot.broken, hot.partial, now);
  const intakes = new Map(hot.intake);
  intakes.set(id, intake);
  writeStoryFiles(file, st.map, hot.map, intakes, new Set(readProductFaults(file).file.faults.map((f) => f.id)));
}

/** Removes an intake (an alert that could not be recorded). Only inside withAuthLock. */
export function dropIntake(id: string, now: Date, file: string = productFaultsFile()): void {
  const hot = readHotfixFile(file);
  if (!hot.intake.has(id)) return;
  const st = readStoryFile(file);
  keepDamaged(storiesFile(file), st.broken, st.partial, now);
  keepDamaged(hotfixFile(file), hot.broken, hot.partial, now);
  const intakes = new Map(hot.intake);
  intakes.delete(id);
  writeStoryFiles(file, st.map, hot.map, intakes, new Set(readProductFaults(file).file.faults.map((f) => f.id)));
}

/**
 * Applies the recorded urgent alerts (#1805). An intake whose fault has no story gets its urgent mark and is removed; one whose fault has
 * a story already is removed (too late to be urgent). An intake whose fault is not recorded yet stays. Returns the faults still waiting
 * (no story may be made for them yet) and the faults that are urgent now. Only inside withAuthLock.
 */
export function applyIntake(now: Date, file: string = productFaultsFile()): { waiting: Set<string>; urgent: Set<string> } {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const faults = new Set(readProductFaults(file).file.faults.map((f) => f.id));
  const st = readStoryFile(file);
  const hot = readHotfixFile(file);
  const waiting = new Set<string>();
  const intakes = new Map(hot.intake);
  const hotMap = new Map(hot.map);
  for (const [id, it] of hot.intake) {
    if (!faults.has(id)) {
      waiting.add(id);
      continue;
    }
    intakes.delete(id);
    const story = st.map.get(id);
    if (story?.issue !== undefined || story?.pending !== undefined) continue;
    const have = hotMap.get(id);
    if (have?.urgent === undefined) {
      const urgent = { at: it.at, by: "alert" as const, ...(it.normal !== undefined ? { normal: it.normal } : {}) };
      hotMap.set(id, { ...(have ?? { at: it.at }), urgent });
    }
  }
  if (intakes.size !== hot.intake.size) {
    keepDamaged(storiesFile(file), st.broken, st.partial, now);
    keepDamaged(hotfixFile(file), hot.broken, hot.partial, now);
    writeStoryFiles(file, st.map, hotMap, intakes, faults);
  }
  const urgent = new Set([...hotMap].filter(([, h]) => h.urgent !== undefined).map(([id]) => id));
  return { waiting, urgent };
}

/** A fault in the list: the summary, the verdict (never `template`), whether only a person can fix it, its story and why there is none. */
export type FaultListItem = Omit<FaultSummary, "state"> & {
  /** `verifying`: the fix is released and the fault is watched (#1806). `gone`: it stayed quiet. Otherwise the state of the record, also after it came back. */
  state: FaultSummary["state"] | "verifying" | "gone";
  check?: { tag: string; until: string; state: FaultCheck["state"] };
  verdict?: "bug" | "one-off" | "person";
  forPerson?: true;
  story?: { issue: number; url?: string };
  problem?: string;
  /** An urgent fault (#1805): who marked it (never the account), where its hotfix stands, and a note about the labels or the reason it is a normal bug. */
  urgent?: { by: "alert" | "person" };
  hotfix?: Exclude<HotfixStage, "none">;
  hotfixNote?: string;
};

export const LABELS_LATER = "The labels are added at the next check of the monitor.";

function listItem(f: ProductFault, story: FaultStory | undefined, check?: FaultCheck): FaultListItem {
  const verdict = f.investigation && f.investigation.verdict !== "template" ? f.investigation.verdict : undefined;
  const stage = hotfixStage(story);
  const note = story?.urgent?.normal ?? (story?.hotfix && story.issue !== undefined && story.labelled === undefined ? (story.problem ?? LABELS_LATER) : undefined);
  return {
    ...(story?.urgent ? { urgent: { by: story.urgent.by === "alert" ? ("alert" as const) : ("person" as const) } } : {}),
    ...(stage !== "none" ? { hotfix: stage } : {}),
    ...(note !== undefined ? { hotfixNote: note } : {}),
    ...faultSummary(f),
    state: check && check.state !== "back" ? check.state : f.state,
    ...(check ? { check: { tag: check.tag, until: check.until, state: check.state } } : {}),
    ...(verdict ? { verdict } : {}),
    ...(verdict === "person" ? { forPerson: true as const } : {}),
    ...(story?.issue !== undefined ? { story: { issue: story.issue, ...(story.url !== undefined ? { url: story.url } : {}) } } : {}),
    ...(story?.problem !== undefined && story.issue === undefined ? { problem: story.problem } : {}),
  };
}

/** Stories are an extra: a stories file that cannot be read leaves the faults without them. */
function storiesOrNone(file: string): Map<string, FaultStory> {
  try {
    return readFaultStories(file).map;
  } catch {
    return new Map();
  }
}

/** The faults of one repository, newest `lastSeen` first (ties by id), without their text. `partial` says that records of the file were lost. */
export function listProductFaults(repo: string, file: string = productFaultsFile(), now: Date = new Date()): { faults: FaultListItem[]; partial: boolean; lostAt?: string } {
  const r = readProductFaults(file);
  const want = repo.toLowerCase();
  const stories = storiesOrNone(file);
  const checks = readFaultChecks(file);
  const faults = r.file.faults
    .filter((f) => f.repo.toLowerCase() === want)
    .sort((a, b) => (a.lastSeen > b.lastSeen ? -1 : a.lastSeen < b.lastSeen ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((f) => listItem(f, stories.get(f.id), checks.get(f.id)));
  const lost = recentLoss(file, now);
  return { faults, partial: r.partial === true || r.broken || lost.at !== undefined || lost.unsure, ...(lost.at ? { lostAt: lost.at } : {}) };
}

/** One fault with its text, investigation and story; undefined when there is none with this id. */
export function readProductFault(id: string, file: string = productFaultsFile()): { fault: ProductFault; item: FaultListItem; story?: FaultStory } | undefined {
  const fault = readProductFaults(file).file.faults.find((f) => f.id === id);
  if (!fault) return undefined;
  const story = storiesOrNone(file).get(id);
  return { fault, item: listItem(fault, story, readFaultChecks(file).get(id)), ...(story ? { story } : {}) };
}
