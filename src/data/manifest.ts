/**
 * The manifest of an export bundle (#1095), and the read-back check. The bundle is a tar file: `manifest.json` is the
 * first member, every data file follows as `data/<path>` (the path is relative to the data folder). `format: 1` and the
 * `data/` prefix are a contract with the import that comes later. With a passphrase the whole tar is encrypted
 * (see crypt.ts).
 */
import { createReadStream } from "node:fs";
import type { HistoryType } from "./catalogue.js";
import { CIPHER, CryptError, decryptStream, KDF } from "./crypt.js";
import type { RedoEntry } from "./redo-list.js";
import { parseSelection, type Keep, type Selection } from "./selection.js";
import { KEEP_BYTES, readTar, TarError } from "./tar.js";

export const MANIFEST_NAME = "manifest.json";
export const DATA_PREFIX = "data/";

export type TakenGroup = "essential" | "state" | "history" | "rebuildable";

export interface ManifestFile {
  path: string;
  size: number;
  sha256: string;
}

export interface LeftOut {
  id: string;
  path: string;
  reason: "secret-not-encrypted" | "out-of-range";
}

/**
 * How one history type was cut (#1096). `cut` is null for `all` and `none`. A record is a line of a log, an entry of a
 * document, a digest or a run folder; `records` is null for `none` (nothing is read).
 */
export interface HistoryCut {
  keep: Keep;
  cut: string | null;
  records: { kept: number; dropped: number } | null;
  files: { kept: number; dropped: number };
}

/** How the Foundry was drained for the export (#1098). The resume of a `stopped` run is scheduled for after the export, not confirmed. */
export interface ManifestDrain {
  /** A running server held new runs. */
  server: boolean;
  at: string;
  drained: boolean;
  waitMinutes?: number;
  finished: string[];
  stopped: string[];
}

/** A scheduled backup (#1045) is made without a drain, from a copy of the files. */
export interface ManifestSnapshot {
  at: string;
  /** Runs that were going on: their records in the bundle are marked as interrupted. */
  running: string[];
  /** Files that were still changing when the copy ended: they hold what was there at the last copy. */
  changed: string[];
}

export interface Manifest {
  format: 1;
  createdAt: string;
  foundry: { version: string | null; commit: string | null };
  /** `home` and `runsDir` are absent in a bundle written before #1042, `install` (the id of the install) before #1044. */
  source: { host: string; dataFolder: string; home?: string; runsDir?: string; install?: string };
  selection: Selection;
  items: { id: string; schema: number; group: TakenGroup; count: number; bytes: number }[];
  groups: Record<TakenGroup, { count: number; bytes: number }>;
  files: ManifestFile[];
  encrypted: boolean;
  /** Only when `encrypted` is true. */
  encryption?: { cipher: typeof CIPHER; kdf: typeof KDF };
  leftOut: LeftOut[];
  /** Absent in a bundle written before #1096. */
  history?: Record<HistoryType, HistoryCut>;
  drain?: ManifestDrain;
  /** Only in a scheduled backup (#1045). */
  snapshot?: ManifestSnapshot;
  /** What the new computer needs that the bundle cannot carry (#1043). Read it with `parseRedo`. */
  redo?: RedoEntry[];
}

const GROUPS: readonly TakenGroup[] = ["essential", "state", "history", "rebuildable"];

export function buildManifest(i: {
  createdAt: string;
  foundry: Manifest["foundry"];
  source: Manifest["source"];
  selection: Selection;
  files: (ManifestFile & { id: string; schema: number; group: TakenGroup })[];
  leftOut: LeftOut[];
  history?: Manifest["history"];
  drain?: ManifestDrain;
  snapshot?: ManifestSnapshot;
  encrypted?: boolean;
  redo?: RedoEntry[];
}): Manifest {
  const groups = Object.fromEntries(GROUPS.map((g) => [g, { count: 0, bytes: 0 }])) as Manifest["groups"];
  const items = new Map<string, Manifest["items"][number]>();
  for (const f of i.files) {
    groups[f.group].count++;
    groups[f.group].bytes += f.size;
    const row = items.get(f.id) ?? { id: f.id, schema: f.schema, group: f.group, count: 0, bytes: 0 };
    row.count++;
    row.bytes += f.size;
    items.set(f.id, row);
  }
  return {
    format: 1,
    createdAt: i.createdAt,
    foundry: i.foundry,
    source: i.source,
    selection: i.selection,
    items: [...items.values()].sort((a, b) => (a.id < b.id ? -1 : 1)),
    groups,
    files: i.files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 })),
    encrypted: i.encrypted ?? false,
    ...(i.encrypted ? { encryption: { cipher: CIPHER, kdf: KDF } } : {}),
    leftOut: i.leftOut,
    ...(i.history ? { history: i.history } : {}),
    ...(i.drain ? { drain: i.drain } : {}),
    ...(i.snapshot ? { snapshot: i.snapshot } : {}),
    ...(i.redo ? { redo: i.redo } : {}),
  };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Checks a manifest read from a bundle. Throws an `Error` with a short reason. */
export function parseManifest(value: unknown): Manifest {
  if (!isObject(value)) throw new Error("it is not a JSON object");
  if (value.format !== 1) throw new Error('"format" must be 1');
  if (typeof value.encrypted !== "boolean") throw new Error('"encrypted" must be true or false');
  const e = value.encryption;
  if (value.encrypted) {
    if (!isObject(e) || Object.keys(e).length !== 2 || e.cipher !== CIPHER || e.kdf !== KDF) throw new Error(`"encryption" must name ${CIPHER} and ${KDF}`);
  } else if (e !== undefined) throw new Error('"encryption" is only for an encrypted bundle');
  if (!Array.isArray(value.files)) throw new Error('"files" must be a list');
  const seen = new Set<string>();
  for (const f of value.files) {
    if (!isObject(f) || typeof f.path !== "string" || !f.path || !Number.isSafeInteger(f.size) || (f.size as number) < 0 || typeof f.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(f.sha256)) {
      throw new Error("a file record is not valid");
    }
    if (seen.has(f.path)) throw new Error("a file is listed twice");
    seen.add(f.path);
  }
  for (const key of ["items", "leftOut"]) if (!Array.isArray(value[key])) throw new Error(`"${key}" must be a list`);
  if (!isObject(value.foundry) || !isObject(value.source) || !isObject(value.groups)) throw new Error('"foundry", "source" and "groups" must be objects');
  if (value.history !== undefined && !isObject(value.history)) throw new Error('"history" must be an object');
  const d = value.drain;
  const ids = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");
  if (d !== undefined && !(isObject(d) && typeof d.server === "boolean" && typeof d.drained === "boolean" && typeof d.at === "string" && ids(d.finished) && ids(d.stopped))) {
    throw new Error('"drain" is not valid');
  }
  const n = value.snapshot;
  if (n !== undefined && !(isObject(n) && typeof n.at === "string" && ids(n.running) && ids(n.changed))) throw new Error('"snapshot" is not valid');
  return { ...(value as unknown as Manifest), selection: parseSelection(value.selection) };
}

export interface CheckResult {
  ok: boolean;
  files: number;
  bytes: number;
  problems: string[];
  /** The SHA-256 of the manifest member, as it is in the bundle. */
  manifestSha256?: string;
}

const MAX_PROBLEMS = 20;
/** A path from a bundle may hold control characters: none of them reaches a message. */
export const printable = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");

/**
 * Reads the bundle back and compares every member with the manifest in it. With a passphrase the bundle is decrypted,
 * up to its authenticated end. Never throws.
 */
export async function checkBundle(file: string, o: { passphrase?: string; signal?: AbortSignal } = {}): Promise<CheckResult> {
  const problems: string[] = [];
  const found = new Map<string, { size: number; sha256: string }>();
  let manifestBytes: Buffer | undefined;
  let manifestSha256: string | undefined;
  let n = 0;
  const add = (p: string) => void problems.push(p);
  try {
    const stream = createReadStream(file, { signal: o.signal });
    const plain = o.passphrase === undefined ? undefined : decryptStream(stream, o.passphrase);
    try {
      for await (const m of readTar(plain ?? stream, { keep: (x) => x.path === MANIFEST_NAME, keepBytes: KEEP_BYTES })) {
        n++;
        const name = printable(m.path);
        if (m.path === MANIFEST_NAME) {
          if (manifestBytes) add("manifest.json: twice in the bundle");
          else {
            if (n !== 1) add("manifest.json is not the first member");
            manifestBytes = m.content;
            manifestSha256 = m.sha256;
          }
        } else if (m.type !== "file") add(`${name}: not a file`);
        else if (found.has(m.path)) add(`${name}: twice in the bundle`);
        else found.set(m.path, { size: m.size, sha256: m.sha256 });
      }
      // readTar stops at the tar end marker: the chunks after it must be authenticated too
      if (plain) for await (const _ of plain);
    } finally {
      // closing must not hide the first error
      await plain?.return(undefined).catch(() => {});
      stream.destroy();
    }
  } catch (e) {
    if (e instanceof CryptError) return result([e.message], 0, 0);
    add(`the bundle cannot be read: ${e instanceof TarError ? e.message : (e as NodeJS.ErrnoException).code ?? "error"}`);
    return result(problems, 0, 0);
  }
  if (!manifestBytes) {
    add("manifest.json is missing");
    return result(problems, 0, 0);
  }
  let manifest: Manifest;
  try {
    manifest = parseManifest(JSON.parse(manifestBytes.toString("utf8")));
  } catch (e) {
    add(`manifest.json is not valid: ${(e as Error).message}`);
    return result(problems, 0, 0, manifestSha256);
  }
  if (manifest.encrypted !== (o.passphrase !== undefined)) add(`manifest.json says the bundle is ${manifest.encrypted ? "" : "not "}encrypted`);
  const listed = new Set<string>();
  let bytes = 0;
  for (const f of manifest.files) {
    const member = DATA_PREFIX + f.path;
    listed.add(member);
    const got = found.get(member);
    const name = printable(f.path);
    if (!got) add(`${name}: in the manifest but not in the bundle`);
    else if (got.size !== f.size) add(`${name}: size differs (manifest ${f.size}, bundle ${got.size})`);
    else if (got.sha256 !== f.sha256) add(`${name}: SHA-256 differs from the manifest`);
    bytes += f.size;
  }
  for (const member of found.keys()) if (!listed.has(member)) add(`${printable(member)}: in the bundle but not in the manifest`);
  return result(problems, manifest.files.length, bytes, manifestSha256);
}

function result(all: string[], files: number, bytes: number, manifestSha256?: string): CheckResult {
  const problems = all.length > MAX_PROBLEMS ? [...all.slice(0, MAX_PROBLEMS), `… and ${all.length - MAX_PROBLEMS} more`] : all;
  return { ok: all.length === 0, files, bytes, problems, ...(manifestSha256 ? { manifestSha256 } : {}) };
}

export function manifestSummary(m: Manifest): Omit<Manifest, "files"> & { fileCount: number; bytes: number } {
  const { files, ...rest } = m;
  return { ...rest, fileCount: files.length, bytes: files.reduce((sum, f) => sum + f.size, 0) };
}
