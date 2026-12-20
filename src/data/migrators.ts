/**
 * The migrators of the Foundry's data (#1042). A schema migrator turns one catalogue item from one version into the next;
 * every item whose catalogue schema version is above 1 needs one for each older version (a test checks it). There is no
 * way back: data of a newer version is refused. The folder migrator of the one-off move is in home-move.ts.
 */
import { ReposFileV1Schema, upgradeReposV1 } from "../auth/repos.js";
import type { CatalogueItem } from "./catalogue.js";
import { homeMove } from "./home-move.js";

export class MigrateError extends Error {}
/** The data is of a newer version than this Foundry knows. */
export class NewerDataError extends MigrateError {}

export interface MigrateContext {
  /** The time of the file in the bundle, ISO. */
  mtime: string;
}

/** Turns one document (or one line of a log) of version `from` into version `from + 1`. */
export type SchemaMigrator = (doc: Record<string, unknown>, ctx: MigrateContext) => Record<string, unknown>;

export const SCHEMA_MIGRATORS: Readonly<Record<string, Readonly<Record<number, SchemaMigrator>>>> = {
  // a list of repository names per account became one record per repository
  "repos.json": {
    1: (doc, ctx) => {
      const old = ReposFileV1Schema.safeParse(doc);
      if (!old.success) throw new MigrateError("it is not a version 1 repository list");
      return upgradeReposV1(old.data, ctx.mtime);
    },
  },
  // version 2 added the measures of a run; an event of version 1 is already a valid one of version 2
  "telemetry/events-*.jsonl": { 1: (event) => ({ ...event, version: 2 }) },
};

export const FOLDER_MIGRATORS = [homeMove] as const;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const newer = () => new NewerDataError("it was written by a newer Foundry");

function steps(item: CatalogueItem, doc: Record<string, unknown>, from: number, ctx: MigrateContext, migrators: typeof SCHEMA_MIGRATORS): Record<string, unknown> {
  let out = doc;
  for (let v = from; v < item.schema.version; v++) {
    const step = migrators[item.id]?.[v];
    if (!step) throw new MigrateError(`there is no upgrade from version ${v}`);
    out = step(out, ctx);
  }
  return out;
}

export interface Upgraded {
  bytes: Buffer;
  /** The oldest version that was upgraded; absent when nothing was. */
  from?: number;
}

/**
 * One file of an item brought to the version of this Foundry. `listed` is the version the manifest gives; the file's own
 * version field wins. A file that does not parse is left as it is (the Foundry meets it as it would have on the old
 * computer). Messages never hold file contents.
 */
export function upgradeFile(item: CatalogueItem, path: string, bytes: Buffer, listed: number, ctx: MigrateContext, migrators = SCHEMA_MIGRATORS): Upgraded {
  if (listed > item.schema.version) throw newer();
  const field = item.schema.field;
  if (path.endsWith(".jsonl")) {
    if (!field) return { bytes };
    let oldest: number | undefined;
    const lines = bytes.toString("utf8").split("\n").map((line) => {
      let doc: unknown;
      try {
        doc = JSON.parse(line);
      } catch {
        return line;
      }
      if (!isObject(doc) || typeof doc[field] !== "number") return line;
      const from = doc[field] as number;
      if (from > item.schema.version) throw newer();
      if (from >= item.schema.version) return line;
      oldest = Math.min(oldest ?? from, from);
      return JSON.stringify(steps(item, doc, from, ctx, migrators));
    });
    return oldest === undefined ? { bytes } : { bytes: Buffer.from(lines.join("\n")), from: oldest };
  }
  if (!path.endsWith(".json")) return { bytes };
  let doc: unknown;
  try {
    doc = JSON.parse(bytes.toString("utf8"));
  } catch {
    return { bytes };
  }
  const own = field && isObject(doc) && typeof doc[field] === "number" ? (doc[field] as number) : undefined;
  const from = own ?? listed;
  if (from > item.schema.version) throw newer();
  if (from >= item.schema.version || !isObject(doc)) return { bytes };
  return { bytes: Buffer.from(`${JSON.stringify(steps(item, doc, from, ctx, migrators), null, 2)}\n`), from };
}
