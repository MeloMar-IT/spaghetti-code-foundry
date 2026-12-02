/**
 * Cuts history by time for the export bundle (#1096). Pure functions: `.jsonl` logs are cut line by line from a stream,
 * documents by the records of their first array, digests by the day in their name, run folders as a whole.
 * The output depends only on the input bytes and the cut, never on how the input is split into chunks.
 */
import type { CatalogueItem } from "./catalogue.js";
import { timeOf } from "./inventory.js";
import { DAYS, type Keep } from "./selection.js";

export type CutKind = "run" | "day-name" | "lines" | "document";

/** The largest line and document that are parsed. A larger one cannot be cut exactly: the export fails. */
export const MAX_LINE_BYTES = 8 * 1024 * 1024;
export const DOCUMENT_BYTES = 64 * 1024 * 1024;

export class CutError extends Error {}

export interface CutCount {
  kept: number;
  dropped: number;
  /** The `runId` of every kept record, when asked for. */
  runIds?: Set<string>;
}

export function cutKindOf(item: CatalogueItem): CutKind | undefined {
  if (!item.history) return undefined;
  if (item.history.type === "runs") return "run";
  if (item.history.time === "file-name") return "day-name";
  return item.path.endsWith(".jsonl") ? "lines" : "document";
}

/** The oldest time that is in range; null for `all` and `none`. */
export function cutTimeOf(keep: Keep, now: number): number | null {
  return keep === "all" || keep === "none" ? null : now - DAYS[keep] * 86_400_000;
}

/** A value without a readable time is in range. A day (`YYYY-MM-DD`) compares with the UTC day of the cut. */
export function inRange(value: unknown, cut: number | null): boolean {
  if (cut === null) return true;
  const time = timeOf(value);
  if (time === undefined) return true;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value as string)) return (value as string) >= new Date(cut).toISOString().slice(0, 10);
  return time >= cut;
}

export function dayNameInRange(path: string, cut: number | null): boolean {
  const day = /^\d{4}-\d{2}-\d{2}/.exec(path.slice(path.lastIndexOf("/") + 1))?.[0];
  return day === undefined || inRange(day, cut);
}

/** The run folder a path is in (or is); undefined for any other path. */
export function runFolderOf(path: string): string | undefined {
  return /^(runs\/[^/]+|workspaces\/[^/]+\/runs\/[^/]+|runs-archive\/[^/]+)(?:\/|$)/.exec(path)?.[1];
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Counts one record and says whether it stays. */
function judge(record: unknown, field: string, cut: number | null, count: CutCount): boolean {
  const keep = !isRecord(record) || inRange(record[field], cut);
  if (!keep) count.dropped++;
  else {
    count.kept++;
    if (isRecord(record) && typeof record.runId === "string") count.runIds?.add(record.runId);
  }
  return keep;
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The lines of a `.jsonl` stream that are in range, each with its own newline. Blank lines stay and are not counted.
 * At most one line (up to MAX_LINE_BYTES) is held. A longer line fails when there is a cut, and passes through without one.
 */
export async function* cutLines(chunks: AsyncIterable<Buffer>, field: string, cut: number | null, count: CutCount): AsyncGenerator<Buffer> {
  let pending: Buffer[] = [];
  let held = 0;
  let passing = false;
  let out: Buffer[] = [];
  const finish = () => {
    const line = Buffer.concat(pending, held);
    pending = [];
    held = 0;
    const text = line.toString("utf8");
    if (text.trim() === "" || judge(parsed(text), field, cut, count)) out.push(line);
  };
  for await (const chunk of chunks) {
    for (let start = 0; start < chunk.length; ) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline + 1;
      const piece = chunk.subarray(start, end);
      start = end;
      if (passing) {
        out.push(piece);
        passing = newline < 0;
        continue;
      }
      pending.push(piece);
      held += piece.length;
      if (held - (newline < 0 ? 0 : 1) > MAX_LINE_BYTES) {
        if (cut !== null) throw new CutError("a line is too long to be cut by time");
        out.push(...pending);
        count.kept++;
        pending = [];
        held = 0;
        passing = newline < 0;
      } else if (newline >= 0) finish();
    }
    if (out.length) yield Buffer.concat(out);
    out = [];
  }
  if (held) finish();
  if (out.length) yield Buffer.concat(out);
}

/**
 * A document with only the records of its first array that are in range: the same bytes when none is dropped.
 * Undefined when it is not a JSON object with an array: it is then taken whole and not counted.
 */
export function cutDocument(bytes: Buffer, field: string, cut: number | null, count: CutCount): Buffer | undefined {
  const doc = parsed(bytes.toString("utf8"));
  if (!isRecord(doc)) return undefined;
  const key = Object.keys(doc).find((k) => Array.isArray(doc[k]));
  if (key === undefined) return undefined;
  const list = doc[key] as unknown[];
  const kept = list.filter((r) => judge(r, field, cut, count));
  if (kept.length === list.length) return bytes;
  return Buffer.from(`${JSON.stringify({ ...doc, [key]: kept }, null, 2)}\n`);
}
