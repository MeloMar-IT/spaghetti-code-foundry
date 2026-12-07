/**
 * The folder migrator of the one-off move (#1042): the data folder got another path, so stored paths into the old folder
 * are pointed at the new one. `migrateDataHome` (home.ts) runs it on its copy; the import of a bundle uses the same
 * JSON rewrite (see import-rewrite.ts). Part of the migrators in migrators.ts. Kept free of heavy imports: home.ts
 * loads it at every start.
 */
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { parse } from "yaml";
import { jsonFiles, replacePath } from "../home-migrate.js";

/** The JSON text with paths into `from` pointed at `to`; the text itself when nothing changes or the result is not JSON. */
export function rewriteJsonPaths(text: string, from: string, to: string): string {
  const esc = (s: string) => JSON.stringify(s).slice(1, -1);
  const next = replacePath(text, esc(from), esc(to));
  if (next === text) return text;
  try {
    JSON.parse(next);
  } catch {
    return text;
  }
  return next;
}

/** Leaf string values of a parsed YAML document, by key path (`watchers.0.flow`). */
function leaves(v: unknown, path: string[] = [], out: Array<[string, string]> = []): Array<[string, string]> {
  if (typeof v === "string") out.push([path.join("."), v]);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) leaves(x, [...path, k], out);
  return out;
}

const pointsInto = (value: string, from: string) => replacePath(value, from, "\0") !== value;

/** Rewrites paths into the old folder inside the copy's config.yaml. Returns changed keys and still-old keys. */
function rewriteConfig(file: string, root: string, from: string, to: string, check?: (p: string) => void): { changed: string[]; stale: string[] } {
  if (!existsSync(file)) return { changed: [], stale: [] };
  const text = readFileSync(file, "utf8");
  let doc: unknown;
  try {
    doc = parse(text);
  } catch {
    return { changed: [], stale: [] };
  }
  const pairs: Array<[string, string]> = [[from, to]];
  if (dirname(from) === homedir() && dirname(to) === homedir()) pairs.push([`~/${basename(from)}`, `~/${basename(to)}`]);
  const keys = leaves(doc).filter(([, v]) => pairs.some(([f]) => pointsInto(v, f))).map(([k]) => k);
  if (!keys.length) return { changed: [], stale: [] };
  // A symlinked config.yaml is only written when its target is inside the copy; never the original.
  if (lstatSync(file).isSymbolicLink() && !realpathSync(file).startsWith(realpathSync(root) + sep)) return { changed: [], stale: keys };
  let next = text;
  for (const [f, t] of pairs) next = replacePath(next, f, t);
  if (next === text) return { changed: [], stale: [] };
  writeFileSync(file, next);
  try {
    check?.(file);
    return { changed: keys, stale: [] };
  } catch {
    writeFileSync(file, text);
    return { changed: [], stale: keys };
  }
}

export const homeMove = {
  id: "home-move",
  what: "the data folder has another path: stored paths into the old folder point at the new one",
  /** `root` is the folder to change (a copy that will be `to`). */
  run(root: string, o: { from: string; to: string; checkConfig?: (path: string) => void }): { changed: string[]; stale: string[] } {
    for (const f of jsonFiles(root)) {
      const text = readFileSync(f, "utf8");
      const next = rewriteJsonPaths(text, o.from, o.to);
      if (next !== text) writeFileSync(f, next);
    }
    return rewriteConfig(join(root, "config.yaml"), root, o.from, o.to, o.checkConfig);
  },
} as const;
