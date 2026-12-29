// The recovery data of product faults (#2005): the logins saved with an issue or story attempt and the place where the gap-story
// search stopped. An older version rewrites the product-fault file and drops these fields, so a copy is kept in a file that
// version never opens. Only types come from incidents.ts, so there is no import cycle.
import { readFileSync } from "node:fs";
import type { GapScan, Incident } from "./incidents.js";
import { cleanLogin } from "./record-fields.js";

/** Assumption: at most 1,000 entries in the file; the record keeps about 500 incidents (MAX_INCIDENTS, a soft cap). */
export const MAX_RECOVERY_ENTRIES = 1000;
/** Assumption: at most 2 attempt candidates (the pending one and a replaced one) and 5 gap candidates (one per kind) per entry. */
const MAX_ATTEMPTS = 2;
const MAX_GAPS = 5;

/**
 * One login per gap kind in an entry. A replaced login is not a second candidate: the candidate the side file still needs is kept,
 * and the new login is written at prune, after the side file has committed it inline. So a kind never has two candidates and
 * the read never has to guess which login is the committed one.
 */
export interface RecoveryEntry {
  id: string;
  attempts?: { repo: string; at: string; by: string }[];
  gaps?: { kind: string; by: string }[];
  gapScan?: GapScan;
}
type Attempt = NonNullable<RecoveryEntry["attempts"]>[number];
type Gap = NonNullable<RecoveryEntry["gaps"]>[number];

export const recoveryFile = (file: string): string => `${file.replace(/\.json$/, "")}.recovery.json`;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isTime = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));
const int = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) ? v : undefined);
const KIND = /^[a-z-]{1,40}$/;

export function cleanGapScan(v: unknown): GapScan | undefined {
  if (!isObject(v) || typeof v.repo !== "string" || v.repo === "" || !isTime(v.top)) return undefined;
  const next = int(v.next);
  const b = v.boundary;
  if (next === undefined || next < 1 || !isObject(b)) return undefined;
  const number = int(b.number);
  if (number === undefined || number < 1 || !isTime(b.created_at)) return undefined;
  const h = v.head;
  const hn = isObject(h) ? int(h.number) : undefined;
  const head = isObject(h) && hn !== undefined && hn >= 1 && isTime(h.created_at) ? { number: hn, created_at: h.created_at } : undefined;
  return { repo: v.repo, top: v.top, next, boundary: { number, created_at: b.created_at }, ...(head ? { head } : {}) };
}

const attemptKey = (a: Attempt): string => `${a.repo.toLowerCase()}\n${a.at}`;
const gapKey = (g: Gap): string => g.kind;

function unique<T>(list: readonly T[], key: (x: T) => string, max: number): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const x of list) {
    const k = key(x);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(x);
  }
  return out.slice(0, max);
}

function build(id: string, attempts: Attempt[], gaps: Gap[], gapScan: GapScan | undefined): RecoveryEntry | undefined {
  const a = unique(attempts, attemptKey, MAX_ATTEMPTS);
  const g = unique(gaps, gapKey, MAX_GAPS);
  if (!a.length && !g.length && !gapScan) return undefined;
  return { id, ...(a.length ? { attempts: a } : {}), ...(g.length ? { gaps: g } : {}), ...(gapScan ? { gapScan } : {}) };
}

function cleanEntry(v: unknown): RecoveryEntry | undefined {
  if (!isObject(v) || typeof v.id !== "string" || v.id === "") return undefined;
  const attempts = (Array.isArray(v.attempts) ? v.attempts : []).flatMap((x): Attempt[] => {
    const by = isObject(x) ? cleanLogin(x.by) : undefined;
    return isObject(x) && typeof x.repo === "string" && x.repo !== "" && isTime(x.at) && by ? [{ repo: x.repo, at: x.at, by }] : [];
  });
  const gaps = (Array.isArray(v.gaps) ? v.gaps : []).flatMap((x): Gap[] => {
    const by = isObject(x) ? cleanLogin(x.by) : undefined;
    return isObject(x) && typeof x.kind === "string" && KIND.test(x.kind) && by ? [{ kind: x.kind, by }] : [];
  });
  return build(v.id, attempts, gaps, cleanGapScan(v.gapScan));
}

/** Missing: empty. Not a file of version 1: empty and `broken`. A bad entry is left out. Other read errors throw. */
export function readRecovery(file: string): { entries: RecoveryEntry[]; broken: boolean } {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { entries: [], broken: false };
    throw e;
  }
  try {
    const j: unknown = JSON.parse(text);
    if (!isObject(j) || j.version !== 1 || !Array.isArray(j.entries)) return { entries: [], broken: true };
    const seen = new Set<string>();
    const entries: RecoveryEntry[] = [];
    for (const raw of j.entries as unknown[]) {
      const e = cleanEntry(raw);
      if (!e || seen.has(e.id)) continue;
      seen.add(e.id);
      entries.push(e);
    }
    return { entries: entries.slice(0, MAX_RECOVERY_ENTRIES), broken: false };
  } catch {
    return { entries: [], broken: true };
  }
}

/** The values of the product faults that an older version would lose, as entries (one per record that has any). */
export function recoveryOf(incidents: readonly Incident[]): RecoveryEntry[] {
  const out: RecoveryEntry[] = [];
  for (const i of incidents) {
    const pm = i.postmortem;
    if (i.kind !== "product-fault" || !pm) continue;
    const by = cleanLogin(pm.attempt?.by);
    const attempts: Attempt[] = pm.attempt && by ? [{ repo: pm.attempt.repo, at: pm.attempt.at, by }] : [];
    const gaps = (pm.gaps ?? []).flatMap((g): Gap[] => {
      const gby = cleanLogin(g.by);
      return g.attempt === true && gby && g.issue === undefined ? [{ kind: g.kind, by: gby }] : [];
    });
    const e = build(i.id, attempts, gaps, pm.gapsListed ? undefined : cleanGapScan(pm.gapScan));
    if (e) out.push(e);
  }
  return out;
}

/**
 * Merges two lists per id. `old` (what the side file still needs) comes first, so for a gap kind its login wins over a replaced
 * one in `fresh`; a fresh gap-scan wins. Never cuts the list. Fresh ids come first, then old-only ids.
 */
export function mergeRecovery(old: readonly RecoveryEntry[], fresh: readonly RecoveryEntry[]): RecoveryEntry[] {
  const olds = new Map(old.map((e) => [e.id, e] as const));
  const out: RecoveryEntry[] = [];
  const done = new Set<string>();
  for (const f of fresh) {
    if (done.has(f.id)) continue;
    done.add(f.id);
    const o = olds.get(f.id);
    const e = build(f.id, [...(o?.attempts ?? []), ...(f.attempts ?? [])], [...(o?.gaps ?? []), ...(f.gaps ?? [])], f.gapScan ?? o?.gapScan);
    if (e) out.push(e);
  }
  for (const o of old) {
    if (done.has(o.id)) continue;
    done.add(o.id);
    out.push(o);
  }
  return out;
}

/**
 * What the product-fault file on disk still needs: its own inline values, and the old candidates that still match its pending
 * attempt or gap. They stay in the recovery file until that file is rewritten.
 */
export function needed(sideOnDisk: readonly Incident[], old: readonly RecoveryEntry[]): RecoveryEntry[] {
  const olds = new Map(old.map((e) => [e.id, e] as const));
  const out: RecoveryEntry[] = [];
  for (const own of recoveryOf(sideOnDisk)) out.push(own);
  const inline = new Map(out.map((e) => [e.id, e] as const));
  const result: RecoveryEntry[] = [];
  const seen = new Set<string>();
  for (const i of sideOnDisk) {
    const pm = i.postmortem;
    const o = olds.get(i.id);
    if (i.kind !== "product-fault" || !pm || seen.has(i.id)) continue;
    seen.add(i.id);
    const own = inline.get(i.id);
    const attempts = (o?.attempts ?? []).filter((a) => !!pm.attempt && attemptKey(a) === attemptKey({ ...a, repo: pm.attempt.repo, at: pm.attempt.at }));
    const gaps = (o?.gaps ?? []).filter((c) => (pm.gaps ?? []).some((g) => g.kind === c.kind && g.attempt === true && g.issue === undefined));
    const e = build(
      i.id, [...(own?.attempts ?? []), ...attempts], [...(own?.gaps ?? []), ...gaps],
      own?.gapScan ?? (pm.gapsListed ? undefined : o?.gapScan),
    );
    if (e) result.push(e);
  }
  return result;
}

/**
 * Assumption: a candidate is used only while its record still waits for that issue or story.
 * - An attempt login: the record has an attempt without `by`, in the same repository (case ignored) and with the same `at`.
 * - A gap login: the gap of that kind has `attempt`, no issue and no `by`, and the entry has exactly one candidate for the kind
 *   (two logins mean the right one is not known: none is used).
 * - A gap scan: the record has no `gapScan` and no `gapsListed`.
 * A value that is already there is never replaced. Records that are not changed are returned as they are.
 */
export function applyRecovery(incidents: readonly Incident[], entries: readonly RecoveryEntry[]): Incident[] {
  if (!entries.length) return [...incidents];
  const byId = new Map(entries.map((e) => [e.id, e] as const));
  return incidents.map((i) => {
    const e = byId.get(i.id);
    const pm = i.postmortem;
    if (!e || i.kind !== "product-fault" || !pm) return i;
    const copy = structuredClone(i);
    const p = copy.postmortem;
    if (!p) return i;
    let changed = false;
    if (p.attempt && !p.attempt.by) {
      const at = p.attempt;
      const hit = (e.attempts ?? []).find((a) => a.repo.toLowerCase() === at.repo.toLowerCase() && a.at === at.at);
      if (hit) {
        at.by = hit.by;
        changed = true;
      }
    }
    for (const g of p.gaps ?? []) {
      if (g.attempt !== true || g.issue !== undefined || g.by) continue;
      const cands = (e.gaps ?? []).filter((c) => c.kind === g.kind);
      if (cands.length === 1 && cands[0]) {
        g.by = cands[0].by;
        changed = true;
      }
    }
    if (!p.gapScan && !p.gapsListed && e.gapScan) {
      p.gapScan = e.gapScan;
      changed = true;
    }
    return changed ? copy : i;
  });
}
