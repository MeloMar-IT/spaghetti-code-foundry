// Types of the Linear plugin modules, so the strict TypeScript tests can import them (the plugin itself is plain JavaScript).
import type { WorkSource } from "../../src/work-sources/contract.js";

export interface LinearOptions {
  url: string;
  team: string;
  tokenSecret?: string;
  inProgress?: string;
  done?: string;
}
export interface LinearDeps {
  token: () => string | undefined;
  fetch?: typeof fetch;
  log?: (message: string) => void;
}
export const MAX_SCAN_PAGES: number;
export const MAX_COMMENTS: number;
export const MAX_LOOKUP_PAGES: number;
export const USER_ID: RegExp;
export const COMMENT_ID: RegExp;
export function createLinearSource(opts: LinearOptions, deps: LinearDeps): WorkSource;
