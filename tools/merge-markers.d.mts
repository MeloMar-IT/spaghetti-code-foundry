// Types of tools/merge-markers.mjs, for the TypeScript tests (see tools/conflict-pick.d.mts for the same pattern).
export const MARKER_PATTERN: string;
export const FOUND: number;
export const MAX_FILES: number;
export const MAX_BASES: number;
export const MAX_OUTPUT_BYTES: number;
export const MAX_BLOB_BYTES: number;
export const GIT_TIMEOUT_MS: number;
export const TOTAL_TIMEOUT_MS: number;
export const GIT_GLOBAL: string[];
export function parseNames(buf: Buffer, prefix: string): string[];
export function parseGrepLines(buf: Buffer, prefix: string): Map<string, Map<string, number>>;
export function parseRenames(buf: Buffer): Map<string, string>;
export function overLimit(
  result: Map<string, number>,
  ours: Map<string, number> | undefined,
  theirs: Map<string, number> | undefined,
  bases: (Map<string, number> | undefined)[],
): boolean;
export function formatName(name: string): string;
export interface GitResult { status: number | null; stdout: Buffer | string; error?: { code?: string; message: string } }
export interface MainOptions {
  git?: (args: string[], input?: string) => GitResult;
  now?: () => number;
  /** Test hook: the largest blob the scan reads (default MAX_BLOB_BYTES). */
  maxBlobBytes?: number;
}
export function main(argv: string[], cwd: string, options?: MainOptions): { code: 0 | 2 | 3; out: string };
