import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { FlowSchema, type Flow } from "./schema.js";

import { factoryHome } from "../home.js";

export { factoryHome };
const BUILTIN_FLOWS = resolve(dirname(fileURLToPath(import.meta.url)), "../../flows");

export type FlowScope = "repo" | "global" | "builtin";

export function flowDir(scope: FlowScope, repo: string): string {
  if (scope === "repo") return join(repo, ".claude-factory", "flows");
  if (scope === "global") return join(factoryHome(), "flows");
  return BUILTIN_FLOWS;
}

const SCOPES: FlowScope[] = ["repo", "global", "builtin"];

/** Directories searched for flows by name, most specific first. */
export function flowDirs(repo: string): string[] {
  return SCOPES.map((s) => flowDir(s, repo));
}

export function resolveFlowPath(nameOrPath: string, repo: string): string {
  if (existsSync(nameOrPath) && [".yaml", ".yml"].includes(extname(nameOrPath))) return resolve(nameOrPath);
  for (const dir of flowDirs(repo)) {
    for (const ext of [".yaml", ".yml"]) {
      const p = join(dir, nameOrPath + ext);
      if (existsSync(p)) return p;
    }
  }
  throw new Error(`Flow "${nameOrPath}" not found. Searched: ${flowDirs(repo).join(", ")}`);
}

/** Every existing `<name>.yaml` / `<name>.yml` in the three scope folders, most specific first. */
export function flowFiles(name: string, repo: string): string[] {
  const out: string[] = [];
  for (const dir of flowDirs(repo)) {
    for (const ext of [".yaml", ".yml"]) {
      const p = join(dir, name + ext);
      if (existsSync(p)) out.push(p);
    }
  }
  return out;
}

export interface FlowIssue { path: (string | number)[]; message: string }

/** A flow that does not parse. `issues` is empty for a YAML syntax error. */
export class FlowParseError extends Error {
  constructor(message: string, readonly issues: FlowIssue[] = []) { super(message); }
}

export function parseFlow(text: string, source = "<flow>"): Flow {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (e) {
    throw new FlowParseError(`${source}: invalid YAML: ${(e as Error).message}`);
  }
  const res = FlowSchema.safeParse(raw);
  if (!res.success) {
    const issues: FlowIssue[] = res.error.issues.map((i) => ({
      path: i.path.map((p) => (typeof p === "number" ? p : String(p))),
      message: i.message,
    }));
    const lines = issues.map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n");
    throw new FlowParseError(`${source}: invalid flow\n${lines}`, issues);
  }
  return res.data;
}

/** Left by the flow generator (MARKER in scripts/flow-output.mjs) while the flows of a folder are being replaced. */
export const INCOMPLETE_MARKER = ".generation-incomplete";

/** A flow file in a folder whose generation did not finish. */
export class IncompleteGenerationError extends Error {
  constructor(readonly path: string) {
    super(`${path}: the flows in this folder were not all generated; run "npm run flows" again`);
    this.name = "IncompleteGenerationError";
  }
}

function assertComplete(path: string): void {
  if (existsSync(join(dirname(path), INCOMPLETE_MARKER))) throw new IncompleteGenerationError(path);
}

/**
 * The text of one flow file. The folder is checked before and after the read, so a generation that starts during
 * the read is caught. A generator writes each file by rename, so a read never returns a half-written file.
 * This narrows the race but does not lock out a generator: readers do not take the generator's lock.
 */
export function readFlowText(path: string, read: (p: string) => string = (p) => readFileSync(p, "utf8")): string {
  assertComplete(path);
  const text = read(path);
  assertComplete(path);
  return text;
}

export function loadFlow(nameOrPath: string, repo: string): { flow: Flow; path: string } {
  const path = resolveFlowPath(nameOrPath, repo);
  return { flow: parseFlow(readFlowText(path), path), path };
}

export interface FlowListing {
  name: string;
  path: string;
  scope: FlowScope;
  description?: string;
  /** True when the flow is published to users. */
  published?: boolean;
  error?: string;
}

type ListingFields = Pick<FlowListing, "description" | "published" | "error">;
/** The parsed listing of each flow file, kept with the exact file text it came from, so a changed file is parsed again. */
const listed = new Map<string, { text: string; listing: ListingFields }>();

/** List flows; a name found in a more specific dir shadows later ones. */
export function listFlows(repo: string): FlowListing[] {
  const seen = new Map<string, FlowListing>();
  for (const scope of SCOPES) {
    const dir = flowDir(scope, repo);
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).sort()) {
      if (![".yaml", ".yml"].includes(extname(file))) continue;
      const name = basename(file, extname(file));
      if (seen.has(name)) continue;
      const path = join(dir, file);
      let text: string | undefined;
      try {
        text = readFlowText(path);
        const hit = listed.get(path);
        let listing: ListingFields;
        if (hit && hit.text === text) listing = hit.listing;
        else {
          const flow = parseFlow(text, path);
          listing = { description: flow.description, ...(flow.publish?.enabled ? { published: true } : {}) };
          listed.set(path, { text, listing });
        }
        seen.set(name, { name, path, scope, ...listing });
      } catch (e) {
        const error = (e as Error).message;
        if (text !== undefined) listed.set(path, { text, listing: { error } });
        else listed.delete(path);
        seen.set(name, { name, path, scope, error });
      }
    }
  }
  return [...seen.values()];
}
