import { cpus, totalmem } from "node:os";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { factoryHome } from "../flow/load.js";

/** A temporary limit on how many runs may work at once, set by a helper process. It ends by itself at `until`. */
export interface Cap { runs: number; until: string; why: string }

/** Who set it ("load", "limits") → the cap. */
export type Caps = Record<string, Cap>;

/**
 * The caps file of installs before each helper had its own file: <data folder>/governor/caps.json. It is still
 * read, so an upgrade does not lose a cap that holds. The caps themselves are next to it, one file per helper:
 * <data folder>/governor/caps/<who>.json — two helpers never write the same file.
 */
export const capsPath = (home = process.env.FACTORY_HOME ?? factoryHome()) => join(home, "governor", "caps.json");
const capsDir = (path: string) => join(dirname(path), "caps");
const usable = (c: Cap | undefined): c is Cap => !!c && Number.isInteger(c.runs) && c.runs >= 0 && typeof c.until === "string";
const read = <T>(file: string): T | undefined => {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
};
/** Written under a name of this process and moved in place: a reader never sees half a file, two writers never share a temp file. */
function writeWhole(file: string, text: string) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

export function loadCaps(path = capsPath()): Caps {
  const old = read<Caps>(path);
  const caps: Caps = old && typeof old === "object" ? Object.fromEntries(Object.entries(old).filter(([, c]) => usable(c))) : {};
  let names: string[] = [];
  try {
    names = readdirSync(capsDir(path));
  } catch {
    // no helper set a cap yet
  }
  for (const name of names) {
    if (!/^[\w-]+\.json$/.test(name)) continue;
    const c = read<Cap>(join(capsDir(path), name));
    // a helper's own file is newer than what the old shared file says about it
    if (usable(c)) caps[name.slice(0, -5)] = c;
    else delete caps[name.slice(0, -5)];
  }
  return caps;
}

/** Set or (with undefined) remove the cap of one helper. Only that helper's file is written. */
export function setCap(who: string, cap: Cap | undefined, path = capsPath()) {
  if (!/^[\w-]+$/.test(who)) throw new Error(`not a helper name: ${who}`);
  const file = join(capsDir(path), `${who}.json`);
  if (cap) {
    mkdirSync(capsDir(path), { recursive: true });
    writeWhole(file, JSON.stringify(cap, null, 2));
  } else rmSync(file, { force: true });
  // The old shared file: take this helper's entry out once, so it cannot come back when the helper lifts its cap.
  const old = read<Caps>(path);
  if (!old || typeof old !== "object" || !(who in old)) return;
  delete old[who];
  try {
    if (Object.keys(old).length) writeWhole(path, JSON.stringify(old, null, 2));
    else rmSync(path, { force: true });
  } catch {
    // another helper cleaned it at the same moment
  }
}

/**
 * How many runs may work at once: the configured number, lowered by the caps that still hold. A cap
 * past its `until` is ignored, so a helper that stopped can never hold the Foundry down. A cap of 0 is possible
 * (the governor with `governor.floor: 0`): no new run starts, running work goes on.
 */
export function runLimit(configured: number, now = new Date(), path = capsPath()): number {
  const live = Object.values(loadCaps(path)).filter((c) => Date.parse(c.until) > now.getTime()).map((c) => c.runs);
  // a cap only lowers: the configured number is never raised, also not from 0 (nothing starts) to 1
  return Math.min(configured, ...live);
}

/** The size of a computer: its memory in bytes and its processor count. */
export interface HostSize { totalMemBytes: number; cpuCount: number }

/** How many runs this computer holds, which part holds (`configured` = the host holds nothing back) and why. */
export interface HostRunCap { runs: number; by: "configured" | "memory" | "processors"; why: string }

const MIB = 1024 * 1024;
const known = (n: number): boolean => Number.isFinite(n) && n > 0;

/**
 * #1453, pure: the runs at once of run containers: the lowest of `configured`, memory ÷ `memoryMb` and processors ÷ `cpus`.
 * A part can be 0 (the computer cannot fit one container); then no new run starts. A host number that is
 * unknown (0, negative, not finite) is ignored. A tie goes to `configured`, then `memory`.
 */
export function hostRunCap(o: HostSize & { configured: number; memoryMb: number; cpus: number }): HostRunCap {
  let best: HostRunCap = { runs: o.configured, by: "configured", why: "" };
  if (known(o.totalMemBytes) && known(o.memoryMb)) {
    const runs = Math.floor(o.totalMemBytes / MIB / o.memoryMb);
    if (runs < best.runs) best = { runs, by: "memory", why: `${Math.floor(o.totalMemBytes / MIB)} MB of memory, at most ${o.memoryMb} MB per run container` };
  }
  if (known(o.cpuCount) && known(o.cpus)) {
    const runs = Math.floor(o.cpuCount / o.cpus);
    if (runs < best.runs) best = { runs, by: "processors", why: `${o.cpuCount} processors, at most ${o.cpus} per run container` };
  }
  return best;
}

/** The size of this computer. The only place that asks `node:os`. */
export function readHostSize(): HostSize {
  return { totalMemBytes: totalmem(), cpuCount: cpus().length };
}
