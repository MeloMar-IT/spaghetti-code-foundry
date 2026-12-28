// Types of tools/conflict-pick.mjs, for the TypeScript tests (see tools/reliability-rounds.d.mts for the same pattern).
export type Side = "ours" | "theirs" | "both";
export interface ConflictBlock { start: number; end: number; ours: string[]; base?: string[]; theirs: string[]; oursLabel: string; theirsLabel: string }
export const MAX_BYTES: number;
export function parseConflicts(text: string): { blocks: ConflictBlock[]; error?: string };
export function describeConflicts(blocks: ConflictBlock[]): string[];
export function pickConflicts(text: string, which: "all" | number[], side: Side): { text: string; picked: number; left: number };
export function revisionOf(bytes: Uint8Array): string;
export interface MainOptions {
  rename?: (from: string, to: string) => void;
  writeSync?: (fd: number, buf: Uint8Array, offset: number, length: number) => number;
  /** Test hook: runs after the temp file is written, before the folder check and the rename. */
  beforeRename?: (tmp: string, target: string) => void;
  maxBytes?: number;
}
export function main(argv: string[], cwd: string, options?: MainOptions): { code: number; out: string };
