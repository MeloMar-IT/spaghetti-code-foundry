import { CATALOGUE } from "../../src/data/catalogue.js";
import type { DrainState } from "../../src/data/drain.js";
import type { HistoryEntry, Inventory } from "../../src/data/inventory.js";
import { dataChoices, DEFAULT_SELECTION } from "../../src/data/selection.js";

// A hand-built inventory for the tests of "what to move" (#1040). No files are read.

export const NOW = Date.parse("2026-12-01T12:00:00.000Z");
export const DRAINED: DrainState = { queued: 0, running: 0, drained: true, unknown: false };
export const daysAgo = (days: number) => new Date(NOW - days * 86_400_000).toISOString();

/** A history entry that happened at one moment, `days` ago. */
export const entry = (id: string, days: number, bytes: number): HistoryEntry => ({ id, bytes, oldest: daysAgo(days), newest: daysAgo(days) });

/** An inventory with `rows` (id → count and bytes); history items also get the totals of their entries. */
export function inventory(rows: Record<string, [number, number]> = {}, entries: HistoryEntry[] = [], rest: Partial<Inventory> = {}): Inventory {
  const items = CATALOGUE.map((item) => {
    const own = entries.filter((e) => e.id === item.id);
    const [count, bytes] = rows[item.id] ?? [own.length, own.reduce((n, e) => n + e.bytes, 0)];
    return { ...item, count, bytes };
  });
  return { items, unknown: [], totalBytes: 0, complete: true, errors: [], entries, ...rest };
}

/** An answer of `GET /api/admin/data/selection`. */
export function dataSelectionAnswer(inv: Inventory = inventory(), drain: DrainState = DRAINED) {
  return { selection: DEFAULT_SELECTION, saved: false, choices: dataChoices(inv, { now: NOW, drain }) };
}
