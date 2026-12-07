/**
 * Paths of the old computer on the new one (#1042). A path inside the old data folder or runs folder moves with it. A
 * path inside the old home folder, or under a `--map`, moves only when the new path is there. A path outside all of
 * these stays when it is there. Anything else cannot be mapped: it is never guessed.
 */
import { isAbsolute, join, resolve, sep } from "node:path";

export interface PathContext {
  /** From the manifest: untrusted. A folder that is not a usable absolute path is ignored. */
  source: { dataFolder: string; home?: string; runsDir?: string };
  target: { dataFolder: string; home: string; runsDir: string };
  /** `--map old=new`. */
  maps: readonly (readonly [string, string])[];
  exists: (path: string) => boolean;
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** An absolute, normalised path without control characters, and not the root. */
export const plainPath = (p: unknown): p is string => typeof p === "string" && p.length <= 4096 && !CONTROL.test(p) && isAbsolute(p) && resolve(p) === p && resolve(p, "..") !== p;

const inside = (path: string, folder: string) => path === folder || path.startsWith(folder + sep);
const moved = (path: string, from: string, to: string) => (path === from ? to : join(to, path.slice(from.length + 1)));

interface Rule {
  from: string;
  to: string;
  /** The new path has to be there. */
  check: boolean;
}

function rulesOf(c: PathContext): Rule[] {
  const { source, target } = c;
  const rules: Rule[] = c.maps.map(([from, to]) => ({ from, to, check: true }));
  if (source.runsDir !== undefined) rules.push({ from: source.runsDir, to: target.runsDir, check: false });
  rules.push({ from: source.dataFolder, to: target.dataFolder, check: false });
  if (source.home !== undefined) rules.push({ from: source.home, to: target.home, check: true });
  // the most specific folder first; for the same folder the order above holds
  return rules.filter((r) => plainPath(r.from)).sort((a, b) => b.from.length - a.from.length);
}

/** The path on this computer; undefined when it cannot be mapped. `~/…` stays as written when it is there. */
export function mapPath(c: PathContext, path: string): string | undefined {
  if (path.startsWith("~/")) {
    const full = join(c.target.home, path.slice(2));
    return !CONTROL.test(path) && inside(full, c.target.home) && c.exists(full) ? path : undefined;
  }
  if (!plainPath(path)) return undefined;
  const rule = rulesOf(c).find((r) => inside(path, r.from));
  if (!rule) return c.exists(path) ? path : undefined;
  const to = moved(path, rule.from, rule.to);
  return !rule.check || c.exists(to) ? to : undefined;
}

/** `--map old=new`, both absolute. Throws with a short reason. */
export function parseMap(text: string): [string, string] {
  const at = text.indexOf("=");
  const from = at < 0 ? "" : resolve(text.slice(0, at) || ".");
  const to = at < 0 ? "" : resolve(text.slice(at + 1) || ".");
  if (at < 0 || !isAbsolute(text.slice(0, at)) || !isAbsolute(text.slice(at + 1)) || !plainPath(from) || !plainPath(to)) {
    throw new Error("--map needs old=new, both absolute paths");
  }
  return [from, to];
}
