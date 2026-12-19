import { execFileSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkFlow } from "./check.js";
import { parseFlow } from "./load.js";
import { compareCodeUnits } from "../code-unit-order.js";

/** The flow check of a story: the flows that the work changed, checked without running them (tools/flow-check). */

export const MAX_SHOWN = 15;
const MAX_BYTES = 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;
const GENERATE_TIMEOUT_MS = 60_000;

export interface Skipped {
  file: string;
  reason: string;
}

/** The Foundry's own repository: its flows/ are generated from blocks/. */
export function isFoundryCheckout(dir: string): boolean {
  return existsSync(join(dir, "scripts", "build-flows.mjs")) && existsSync(join(dir, "src", "flow", "check.ts"));
}

const firstLine = (e: unknown): string => {
  const err = e as { stderr?: unknown; message?: unknown };
  const lines = String(err?.stderr || err?.message || e).trim().split("\n");
  // A node stack starts with the place in the source; the line that names the error says more.
  return (lines.find((l) => /^\w*Error\b/.test(l)) ?? lines[0] ?? "").slice(0, 200);
};

const git = (dir: string, args: string[]): string =>
  execFileSync("git", args, { cwd: dir, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });

/** Paths changed since the work left the develop branch, committed or not, and the untracked ones. */
export function changedFiles(dir: string, developBranch: string): string[] {
  if (!developBranch) throw new Error("no develop branch set");
  if (developBranch.startsWith("-")) throw new Error("bad develop branch name");
  let base: string;
  try {
    base = git(dir, ["merge-base", "HEAD", `refs/remotes/origin/${developBranch}`]).trim();
  } catch (e) {
    throw new Error(`no origin/${developBranch} to compare with`, { cause: e });
  }
  const tracked = git(dir, ["diff", "--name-only", "--no-renames", "--no-relative", "-z", base, "--"]);
  const untracked = git(dir, ["ls-files", "--others", "--exclude-standard", "-z"]);
  return [...new Set((tracked + untracked).split("\0").filter(Boolean))].sort(compareCodeUnits);
}

/** The flow files among the changed paths that can be read safely, and those that cannot. */
export function flowFilesToCheck(changed: readonly string[], dir: string): { files: string[]; skipped: Skipped[]; blocksChanged: boolean } {
  const foundry = isFoundryCheckout(dir);
  const files: string[] = [];
  const skipped: Skipped[] = [];
  const root = realpathSync(dir);
  // A changed path where a folder of flows belongs may be a link: what is behind it is not read.
  const folders = [".claude-factory", ".claude-factory/flows", ...(foundry ? ["flows"] : [])];
  for (const file of changed) {
    const isFlow = /^\.claude-factory\/flows\/[^/]+\.ya?ml$/.test(file) || (foundry && /^flows\/[^/]+\.ya?ml$/.test(file));
    if (!isFlow && !folders.includes(file)) continue;
    try {
      const path = join(dir, file);
      const stat = lstatSync(path);
      if (!isFlow) {
        if (stat.isSymbolicLink()) skipped.push({ file, reason: "it is a link" });
      } else if (!stat.isFile()) skipped.push({ file, reason: "not a regular file" });
      else if (realpathSync(path) !== join(root, file)) skipped.push({ file, reason: "it is behind a link" });
      else if (stat.size > MAX_BYTES) skipped.push({ file, reason: "larger than 1 MB" });
      else files.push(file);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") skipped.push({ file, reason: `cannot be read (${code ?? "unknown error"})` });
    }
  }
  return { files, skipped, blocksChanged: foundry && changed.some((f) => /^blocks\/[^/]+\.ya?ml$/.test(f)) };
}

/**
 * Generate the Foundry's flows from the checkout's blocks into a temporary folder; the checkout is not touched.
 * `read` gets that folder, which is removed afterwards.
 */
export function generateFlows(dir: string, read: (generated: string, names: string[]) => void): void {
  const tmp = mkdtempSync(join(tmpdir(), "flow-check-"));
  try {
    try {
      for (const d of ["scripts", "flows", "node_modules", join("tests", "fixtures", "flows")]) mkdirSync(join(tmp, d), { recursive: true });
      cpSync(join(dir, "scripts", "build-flows.mjs"), join(tmp, "scripts", "build-flows.mjs"), { dereference: true });
      // What the generator imports and reads besides the blocks; an older checkout may not have these.
      for (const f of [join("scripts", "flow-output.mjs"), join("skills", "reliability-checklist", "REVIEW.md")]) {
        if (!existsSync(join(dir, f))) continue;
        mkdirSync(join(tmp, dirname(f)), { recursive: true });
        cpSync(join(dir, f), join(tmp, f), { dereference: true });
      }
      cpSync(join(dir, "blocks"), join(tmp, "blocks"), { recursive: true });
      symlinkSync(dirname(createRequire(import.meta.url).resolve("yaml/package.json")), join(tmp, "node_modules", "yaml"), "dir");
      execFileSync(process.execPath, [join(tmp, "scripts", "build-flows.mjs")], { cwd: tmp, timeout: GENERATE_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      throw new Error(`flows could not be generated from blocks/ (${firstLine(e)})`, { cause: e });
    }
    const generated = join(tmp, "flows");
    read(generated, readdirSync(generated).filter((n) => /\.ya?ml$/.test(n)).sort());
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

interface Result {
  rows: string[];
  checked: number;
  warnings: number;
  invalid: number;
}

function checkOne(result: Result, label: string, path: string): void {
  const text = readFileSync(path, "utf8");
  result.checked++;
  try {
    for (const w of checkFlow(parseFlow(text, label))) {
      result.rows.push(`  ${label}: ${w.message}`);
      result.warnings++;
    }
  } catch (e) {
    // parseFlow starts with "<label>: …"; the row names the file already.
    const message = (e as Error).message;
    const [head = "", detail = ""] = (message.startsWith(`${label}: `) ? message.slice(label.length + 2) : message).split("\n");
    const why = head === "invalid flow" && detail ? detail.replace(/^\s*-\s*/, "") : head;
    result.rows.push(`  ${label}: not a valid flow — ${why.slice(0, 200)}`);
    result.invalid++;
  }
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;
// A file name with a line break or another control character must not add lines to the block.
const clean = (line: string): string => line.replace(/[\u0000-\u001f\u007f]/g, "?");

/** The lines to print. `unavailable`: something could not be checked, so the step runs the full suite. Never throws. */
export function runFlowCheck(dir: string, env: NodeJS.ProcessEnv): { lines: string[]; unavailable: boolean } {
  let found: ReturnType<typeof flowFilesToCheck>;
  try {
    found = flowFilesToCheck(changedFiles(dir, env.FACTORY_VAR_DEVELOP_BRANCH ?? ""), dir);
  } catch (e) {
    return { lines: [clean(`flow check: could not run — ${firstLine(e)}; the full test suite runs`)], unavailable: true };
  }
  const result: Result = { rows: [], checked: 0, warnings: 0, invalid: 0 };
  // The committed flows that changed are checked as they are. When blocks changed too, the generated flows are checked
  // as well, except those whose committed file changed (the checked file wins); a failure keeps what was checked.
  for (const file of found.files) checkOne(result, file, join(dir, file));
  let failure: string | undefined;
  if (found.blocksChanged) {
    const committed = new Set(found.files);
    try {
      generateFlows(dir, (generated, names) => {
        for (const name of names) if (!committed.has(`flows/${name}`)) checkOne(result, `flows/${name}`, join(generated, name));
      });
    } catch (e) {
      failure = firstLine(e);
    }
  }
  const skipped = found.skipped.length;
  if (!result.checked && !skipped && failure === undefined) return { lines: ["flow check: no flow files changed"], unavailable: false };
  const lines: string[] = [];
  if (result.checked || skipped) {
    let header = `flow check: ${plural(result.checked, "flow file")} checked — ${result.warnings ? plural(result.warnings, "warning") : "no warnings"}`;
    if (result.invalid) header += `, ${result.invalid} not valid`;
    if (skipped) header += `, ${skipped} not checked; the full test suite runs`;
    // The files not checked come first, so the cap cannot hide them.
    const rows = [...found.skipped.map((s) => `  ${s.file}: not checked — ${s.reason}`), ...result.rows];
    const more = rows.length - MAX_SHOWN;
    const shown = more > 0 ? [...rows.slice(0, MAX_SHOWN), `  … and ${more} more — run scf validate <file> to see all`] : rows;
    lines.push(header, ...shown);
  }
  // Outside the cap: the reason the check is incomplete always shows.
  if (failure !== undefined) lines.push(`flow check: could not run — ${failure}; the full test suite runs`);
  return { lines: lines.map(clean), unavailable: skipped > 0 || failure !== undefined };
}
