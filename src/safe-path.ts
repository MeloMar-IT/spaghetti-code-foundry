import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

const FALLBACK = ["/usr/bin", "/bin"];

/**
 * Keeps only the absolute folders of PATH, so that a program name never depends on the folder a command runs in. A
 * leading `~` is written out (bash does that itself, other program starts do not). With no folder left (an empty PATH
 * would mean the current folder), the system folders are used.
 */
export function keepAbsolutePath(env: NodeJS.ProcessEnv = process.env, home = homedir()): void {
  const dirs = (env.PATH ?? "")
    .split(delimiter)
    .map((d) => (d === "~" || d.startsWith("~/") ? join(home, d.slice(1)) : d))
    .filter((d) => isAbsolute(d));
  env.PATH = (dirs.length ? dirs : FALLBACK).join(delimiter);
}
