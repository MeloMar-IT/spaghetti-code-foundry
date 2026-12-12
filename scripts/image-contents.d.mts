export interface Finding { path: string; reason: string }
export const FORBIDDEN: readonly { readonly re: RegExp; readonly reason: string }[];
export function normalizePath(p: string): string;
export function forbiddenPaths(listing: string): Finding[];
export function main(o: {
  env: Record<string, string | undefined>;
  input: string;
  out: (s: string) => void;
  err: (s: string) => void;
}): number;
