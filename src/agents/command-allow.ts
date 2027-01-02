import { accessSync, chmodSync, closeSync, constants, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, delimiter, join, resolve } from "node:path";
import type { Engine, StepResult } from "../engine/execute.js";
import { TOOLS_DIR } from "../engine/guards.js";
import { lineForCommand } from "../stories/refused-lines.js";
import { ALLOW_COMMAND_SETS, type AllowCommandSet, type ClaudeStep } from "../flow/schema.js";
import { MAX_REFUSALS, MAX_REFUSAL_CHARS, SESSION_DENY_RULES, type CommandRefusal } from "../steps/claude.js";
import { ghGateScript, gitGateScript, quote, readOnlyGhRules, readOnlyGitRules } from "./read-only-set.js";
import type { Agent } from "./targets.js";

// `allow_commands` on a claude step: named sets of commands the step may run on top of its tools.
//   images           magick, sips, cwebp, dwebp, pngquant and qlmanage -t, only the ones installed, only through tools/image-gate.mjs
//   project_scripts  the repository's own build and test scripts (the names in the root package.json)
//   read_only        read-only git and gh checks; git and gh get a gate on the PATH (see read-only-set.ts)
// A step that was blocked by a refused command (named by its REFUSED_COMMAND line, or an image tool on Claude) stops the run (see refusedCommandStop).

export { ALLOW_COMMAND_SETS };
export type { AllowCommandSet };

export const IMAGE_TOOLS = ["magick", "sips", "cwebp", "dwebp", "pngquant", "qlmanage"] as const;
export type ImageTool = (typeof IMAGE_TOOLS)[number];
export const IMAGE_BIN_DIR = "image-bin";
export const IMAGE_LOG_DIR = "image-log";
export const IMAGE_GATE = join(TOOLS_DIR, "image-gate.mjs");

const MAX_SCRIPT_RULES = 40;
const SCRIPT_NAME = /^(build|test)([:._-][A-Za-z0-9:._-]{1,40})?$/;
const MARKER = /^[ \t]*REFUSED_COMMAND:[ \t]*(?![ \t])(.*)$/gm;
/** Marker values that say nothing was refused (`<the command>` is the placeholder of the prompt). */
const NO_REFUSAL = /^(?:none|n\/a|-|nothing|<the command>)?$/i;

/** Is `dir` or a folder inside it in `skip`? */
function skipped(dir: string, skip: readonly string[]): boolean {
  return skip.some((s) => dir === s || dir.startsWith(s + "/"));
}

/** The executable file `name` on `path` (its real path), or undefined. Folders in `skip` are not looked at. */
export function findOnPath(name: string, path: string | undefined, skip: readonly string[] = []): string | undefined {
  for (const dir of (path ?? "").split(delimiter)) {
    if (!dir || skipped(resolve(dir), skip)) continue;
    const file = join(dir, name);
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      return realpathSync(file);
    } catch {
      /* not here */
    }
  }
  return undefined;
}

/** The image tools found on `path`, with the real file of each. */
export function installedImageTools(path: string | undefined, skip: readonly string[] = []): { name: ImageTool; path: string }[] {
  const out: { name: ImageTool; path: string }[] = [];
  for (const name of IMAGE_TOOLS) {
    const p = findOnPath(name, path, skip);
    if (p) out.push({ name, path: p });
  }
  return out;
}

/** The permission rules of the image tools (qlmanage only with -t). */
export function imageToolRules(tools: readonly ImageTool[]): string[] {
  return tools.map((t) => (t === "qlmanage" ? "Bash(qlmanage -t *)" : `Bash(${t} *)`));
}

/** The rules for the build and test scripts named in the root package.json of `workdir`. Never more than 40. */
export function projectScriptRules(workdir: string): string[] {
  let scripts: Record<string, unknown> = {};
  try {
    const file = join(workdir, "package.json");
    if (statSync(file).size > 1_000_000) return [];
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { scripts?: unknown };
    if (parsed && typeof parsed.scripts === "object" && parsed.scripts !== null) scripts = parsed.scripts as Record<string, unknown>;
  } catch {
    return [];
  }
  const names = Object.keys(scripts).filter((n) => SCRIPT_NAME.test(n));
  const runners = ["npm", ...(existsSync(join(workdir, "pnpm-lock.yaml")) ? ["pnpm"] : []), ...(existsSync(join(workdir, "yarn.lock")) ? ["yarn"] : [])];
  const rules: string[] = [];
  for (const r of runners) {
    for (const n of names) rules.push(`Bash(${r} run ${n})`, `Bash(${r} run ${n} *)`);
    if (names.includes("test")) rules.push(`Bash(${r} test)`, `Bash(${r} test *)`);
  }
  return [...new Set(rules)].slice(0, MAX_SCRIPT_RULES);
}

/** Writes one wrapper per tool into `dir` (made before). The paths are fixed in the files; the caller makes the folder read-only. */
export function writeImageBin(dir: string, o: { root: string; log: string; tools: readonly { name: ImageTool; path: string }[]; node?: string; gate?: string }): void {
  for (const t of o.tools) {
    const file = join(dir, t.name);
    // The tool's name is passed on its own: the real file may be a symlink to a binary with another name.
    writeFileSync(file, `#!/bin/sh\nexec ${quote(o.node ?? process.execPath)} ${quote(o.gate ?? IMAGE_GATE)} ${quote(o.root)} ${quote(o.log)} ${quote(t.name)} ${quote(t.path)} "$@"\n`);
    chmodSync(file, 0o555);
  }
}

export interface StepCommands {
  /** Extra permission rules of the step. */
  rules: string[];
  /** The wrapper folder (first on the PATH). */
  binDir?: string;
  /** The folder of the refusal log: outside the checkout, writable for the session. */
  logDir?: string;
  refusalLog?: string;
  /** One line for the run log. */
  log?: string;
  /** Removes both folders; call it after the process has exited. */
  cleanup(): void;
}

const none = (log?: string): StepCommands => ({ rules: [], ...(log ? { log } : {}), cleanup() {} });

function removeDir(dir: string): void {
  try {
    chmodSync(dir, 0o755);
  } catch {
    /* gone */
  }
  rmSync(dir, { recursive: true, force: true });
}

/** The rules and wrappers of one attempt of a step with `allow_commands`. */
export function stepCommands(
  step: Pick<ClaudeStep, "allow_commands" | "id">,
  o: { runDir: string; workdir: string; path?: string; declaredProfile: boolean; attempt: number },
): StepCommands {
  const sets = step.allow_commands;
  if (!sets?.length) return none();
  if (o.declaredProfile) return none(`    · allow_commands: no extra commands — the run has a declared tool profile`);
  const rules: string[] = [];
  let binDir: string | undefined;
  let logDir: string | undefined;
  let refusalLog: string | undefined;
  const lines: string[] = [];
  /** The wrapper and log folders of this try, made once, for the first set that needs a wrapper. */
  const ensureFolders = (): { bin: string; log: string } => {
    if (!binDir || !refusalLog) {
      const stamp = `${step.id.replace(/[^A-Za-z0-9_-]/g, "_")}-${o.attempt}-`;
      mkdirSync(join(o.runDir, IMAGE_BIN_DIR), { recursive: true });
      mkdirSync(join(o.runDir, IMAGE_LOG_DIR), { recursive: true });
      binDir = mkdtempSync(join(o.runDir, IMAGE_BIN_DIR, stamp));
      logDir = mkdtempSync(join(o.runDir, IMAGE_LOG_DIR, stamp));
      refusalLog = join(logDir, "refused.log");
      writeFileSync(refusalLog, "");
    }
    return { bin: binDir, log: refusalLog };
  };
  const skip = [join(o.runDir, IMAGE_BIN_DIR)];
  if (sets.includes("images")) {
    const tools = installedImageTools(o.path, skip);
    if (tools.length) {
      const dirs = ensureFolders();
      writeImageBin(dirs.bin, { root: realpathSync(o.workdir), log: dirs.log, tools });
      rules.push(...imageToolRules(tools.map((t) => t.name)));
      lines.push(`    · image tools: ${tools.map((t) => t.name).join(", ")}`);
    } else {
      lines.push("    · image tools: none installed");
    }
  }
  if (sets.includes("project_scripts")) rules.push(...projectScriptRules(o.workdir));
  if (sets.includes("read_only")) {
    const git = findOnPath("git", o.path, skip);
    const gh = findOnPath("gh", o.path, skip);
    const wrapper = (name: string, text: (log: string) => string) => {
      const dirs = ensureFolders();
      const file = join(dirs.bin, name);
      writeFileSync(file, text(dirs.log));
      chmodSync(file, 0o555);
    };
    rules.push(...readOnlyGitRules());
    if (git) wrapper("git", (log) => gitGateScript({ real: git, log, root: realpathSync(o.workdir) }));
    if (gh) {
      rules.push(...readOnlyGhRules());
      wrapper("gh", (log) => ghGateScript({ real: gh, log }));
    }
    lines.push(`    · read-only checks: ${[git ? "git" : "git not found", gh ? "gh" : "gh not installed"].join(", ")}`);
  }
  if (binDir) chmodSync(binDir, 0o555);
  return {
    rules,
    binDir,
    logDir,
    refusalLog,
    log: lines.length ? lines.join("\n") : undefined,
    cleanup() {
      if (binDir) removeDir(binDir);
      if (logDir) removeDir(logDir);
    },
  };
}

/** A line cleaned for a reason or a log: one line, no control characters, at most `max` characters. */
function clean(s: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/** The most the refusal log is read for (the agent can write it, so it is never read whole). */
const MAX_REFUSAL_LOG_BYTES = 64 * 1024;

/**
 * The refusals the command gates (image tools, git, gh) wrote (cleaned, no repeats, at most MAX_REFUSALS), in full.
 * The agent can write this file, so it is opened without following a symlink, must be a regular file, and only its start is read.
 */
export function readGateRefusals(logPath: string | undefined): CommandRefusal[] {
  if (!logPath) return [];
  let fd: number | undefined;
  try {
    fd = openSync(logPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) return [];
    const buf = Buffer.alloc(Math.min(st.size, MAX_REFUSAL_LOG_BYTES));
    const n = readSync(fd, buf, 0, buf.length, 0);
    const parts = buf.subarray(0, n).toString("utf8").split("\n");
    // a file longer than the read ends in a cut line: that one is left out
    if (st.size > n) parts.pop();
    const lines = parts.map((l) => clean(l, MAX_REFUSAL_CHARS)).filter(Boolean);
    return [...new Set(lines)].slice(0, MAX_REFUSALS).map((command) => ({ tool: "Bash", command, source: "gate" as const }));
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The `Bash: <command>` display entries of refusals (cut at 80 characters, no repeats, at most 5), like the permission denials. */
export function gateDenied(refusals: readonly CommandRefusal[]): string[] {
  return [...new Set(refusals.map((r) => `Bash: ${clean(r.command, 80)}`))].slice(0, 5);
}

/** Programs Claude's rules never excuse: `gh` and the image tools have their own gates. */
export const GATED_PROGRAMS: readonly string[] = ["gh", ...IMAGE_TOOLS];

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** `VAR=value ` words at the start of a command (a value may be quoted). */
const LEADING_ASSIGNMENTS = /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|[^\s'"]*)\s+)+/;

/**
 * The simple commands of a compound command: split at `&&`, `||`, `;`, `|`, `&` and newlines that are not inside
 * quotes or after a backslash. Parts are trimmed; empty ones are dropped.
 */
export function commandParts(command: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      cur += c;
      if (c === "\\" && quote === '"' && i + 1 < command.length) cur += command[++i];
      else if (c === quote) quote = undefined;
      continue;
    }
    if (c === "\\" && i + 1 < command.length) {
      cur += c + command[++i];
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      continue;
    }
    if (c === ";" || c === "|" || c === "&" || c === "\n") {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** The program of one simple command: leading `VAR=x` words, `(`, `{` and quotes skipped; the name without its folder. */
export function commandProgram(command: string): string | undefined {
  const rest = command.replace(LEADING_ASSIGNMENTS, "").replace(/^[\s({]+/, "");
  if (ASSIGNMENT.test(rest) && !/\s/.test(rest)) return undefined;
  const word = rest.split(/\s+/)[0]?.replace(/^['"]+|(?<!['"])['"]+$/g, "");
  return word ? basename(word) || undefined : undefined;
}

const SAFE_PROGRAM = /^[A-Za-z0-9._+-]{1,40}$/;
const SAFE_SUBCOMMAND = /^[a-z][a-z0-9:._-]{0,30}$/;
const REFUSED_NAME_MAX = 100;

/** The flags of one program that may come before its subcommand: `boolean` take no value, `value` take the next word (or `=value`). */
interface FlagTable {
  readonly boolean: ReadonlySet<string>;
  readonly value: ReadonlySet<string>;
}

function flagTable(boolean: string[], value: string[]): FlagTable {
  return { boolean: new Set(["--version", "--help", "-h", ...boolean]), value: new Set(value) };
}

/** Flags per program. A flag that is not listed (with or without `=`) ends the search, so a flag of unsure class is left out. */
const FLAGS: ReadonlyMap<string, FlagTable> = new Map([
  ["git", flagTable(["--no-pager", "--paginate", "-p", "-P", "--bare", "--no-optional-locks"], ["-C", "-c", "--git-dir", "--work-tree", "--namespace"])],
  ["gh", flagTable([], ["-R", "--repo"])],
  ["npm", flagTable(["--yes", "-y", "--silent", "-s", "--quiet", "-q", "--no-color", "--verbose", "--no-audit", "--no-fund"], ["-C", "--prefix", "-w", "--workspace", "--registry"])],
  ["npx", flagTable(["--yes", "-y", "--silent", "-s", "--quiet", "-q", "--no-color", "--verbose"], ["-p", "--package", "-c", "--call", "--registry", "--prefix", "-w", "--workspace"])],
  ["pnpm", flagTable(["--silent", "-s", "--no-color", "--verbose", "-w"], ["-C", "--dir", "--registry"])],
  ["yarn", flagTable(["--silent", "-s", "--verbose"], ["--cwd", "--registry"])],
]);

/**
 * The subcommand after the program: the first word that is not a flag. A word is named only when every word before it is
 * exactly its raw token (no quotes, no escapes), so a quoted argument is never named. Pure, linear in the input.
 */
function subcommandOf(program: string, rest: string): string {
  const table = FLAGS.get(program);
  if (!table) return "";
  const raws = rest.split(/\s+/);
  const words = completeWords(rest);
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    if (w !== raws[i]) return "";
    if (w.startsWith("-")) {
      const eq = w.indexOf("=");
      if (eq >= 0) {
        if (!table.value.has(w.slice(0, eq))) return "";
        continue;
      }
      if (table.boolean.has(w)) continue;
      if (!table.value.has(w)) return "";
      i++;
      if (i < words.length && words[i] !== raws[i]) return "";
      continue;
    }
    return SAFE_SUBCOMMAND.test(w) ? ` ${w}` : "";
  }
  return "";
}

/** The name of one simple command: `VAR=… ` when it sets variables, the program (`?` when it cannot be named safely), the subcommand of some tools. */
function refusedPartName(part: string): string {
  const prefix = LEADING_ASSIGNMENTS.test(part) ? "VAR=… " : "";
  const rest = part.replace(LEADING_ASSIGNMENTS, "").replace(/^[\s({]+/, "");
  const token = rest.split(/\s+/, 1)[0] ?? "";
  const resolved = completeWords(rest)[0];
  // only a raw token without quotes or escapes names the program
  const raw = resolved !== undefined && resolved === token ? resolved.slice(resolved.lastIndexOf("/") + 1) : "";
  const program = raw && SAFE_PROGRAM.test(raw) ? raw : "?";
  return `${prefix}${program}${subcommandOf(program, rest)}`;
}

/** A short, safe name of a refused command: program and subcommand only, never paths or arguments. */
export function refusedCommandName(command: string): string | undefined {
  if (typeof command !== "string") return undefined;
  const parts = commandParts(command.slice(0, MAX_REFUSAL_CHARS)).slice(0, 3);
  if (!parts.length) return undefined;
  return parts.map((p) => refusedPartName(p)).join(" + ").slice(0, REFUSED_NAME_MAX);
}

/** Does one permission rule (`Bash`,`Bash(*)`, `Bash(exact)`, `Bash(prefix *)`, `Bash(prefix:*)`, `Bash(a*b)`) allow `command`? Only Bash rules count. */
export function ruleAllows(rule: string, command: string): boolean {
  if (rule === "Bash") return true;
  const m = /^Bash\(([\s\S]*)\)$/.exec(rule);
  if (!m) return false;
  let p = m[1]!;
  if (p === "*" || p === "") return p === "*";
  if (p.endsWith(":*")) p = `${p.slice(0, -2)} *`;
  if (!p.includes("*")) return command === p;
  if (p.endsWith(" *") && command === p.slice(0, -2)) return true;
  const re = new RegExp(`^${p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "s");
  return re.test(command);
}

/** Shell operators and substitutions: a command with one of these is never judged by its rule. */
const SHELL_SYNTAX = /[;&|<>()`$\n]/;

/**
 * Was this refusal one the session's rules should have allowed (Claude refuses `VAR=value <command>` even when
 * `<command>` is allowed)? Only then it is not a real block. `allowRules` are the rules the session was given.
 */
export function excusedRefusal(r: CommandRefusal, allowRules: readonly string[] | undefined): boolean {
  if (r.source !== "claude" || r.tool !== "Bash" || !allowRules?.length) return false;
  if (r.command.length >= MAX_REFUSAL_CHARS || SHELL_SYNTAX.test(r.command)) return false;
  const lead = LEADING_ASSIGNMENTS.exec(r.command);
  if (!lead) return false;
  const rest = r.command.slice(lead[0].length).trim();
  const program = commandProgram(rest);
  if (!rest || !program || GATED_PROGRAMS.includes(program)) return false;
  if (SESSION_DENY_RULES.some((d) => ruleAllows(d, rest) || ruleAllows(d, r.command))) return false;
  return allowRules.some((rule) => ruleAllows(rule, rest));
}

/**
 * A command the Foundry always refuses on purpose (SESSION_DENY_RULES: git push, Keychain reads and deletes): one of its simple commands matches a deny rule.
 * Ambiguous commands are false: any `#` (a comment can start right after an operator, as in `a;# b`), a here-document or here-string (`<<`; its body would be read as commands), and command substitution (`$(`, `<(`, backquotes).
 */
export function deliberateRefusal(command: string): boolean {
  if (typeof command !== "string" || !command.trim() || /#|<<|<\(|\$\(|`/.test(command)) return false;
  return commandParts(command).some((p) => {
    const rest = p.replace(LEADING_ASSIGNMENTS, "").replace(/^[\s({]+/, "");
    const space = rest.search(/\s/);
    const first = space < 0 ? rest : rest.slice(0, space);
    const normal = first.includes("/") ? `${basename(first)}${space < 0 ? "" : rest.slice(space)}` : rest;
    return SESSION_DENY_RULES.some((r) => ruleAllows(r, normal));
  });
}

/** Programs whose work the tools Read, Glob and Grep do. */
const LOOKUP_PROGRAMS: ReadonlySet<string> = new Set(["cat", "cd", "find", "grep", "head", "ls", "pwd", "rg", "sed", "tail", "wc"]);
/**
 * Arguments (quotes resolved) that make a lookup program run a command or write. A word that starts an expansion
 * (`$…`, `{…`) may become one of them.
 */
const LOOKUP_UNSAFE: Readonly<Record<string, RegExp>> = {
  find: /^(?:[${]|-(?:exec|execdir|ok|okdir|delete|fprint0?|fprintf|fls)$)/,
  rg: /^(?:[${]|--(?:pre|hostname-bin)(?:=|$))/,
};
/** `sed` only as a printer of line ranges. */
const SED_RANGE = /^\d+(?:,\d+)?p$/;

/**
 * Does `command` only read or search, so that Read, Glob and Grep can do its work? Every simple command of it must.
 * Anything else, a redirect that writes and command substitution are false. So is a program named by a path or
 * after `VAR=value`: it may be another program.
 */
export function lookupCommand(command: string): boolean {
  if (/`|\$\(/.test(command)) return false;
  const plain = command.replace(/ ?2>(?:&1|\/dev\/null)/g, "");
  if (/[<>]/.test(plain.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, ""))) return false;
  const parts = commandParts(plain);
  return parts.length > 0 && parts.every((p) => {
    const [program, ...args] = shellWords(p) ?? [];
    if (!program || !LOOKUP_PROGRAMS.has(program)) return false;
    if (program === "sed") return args[0] === "-n" && SED_RANGE.test(args[1] ?? "") && args.slice(2).every((a) => !a.startsWith("-"));
    const unsafe = LOOKUP_UNSAFE[program];
    return !unsafe || !args.some((a) => unsafe.test(a));
  });
}

/** Is `command` one simple command the session's rules let through (no shell syntax, not gated, not denied)? */
export function allowedCommand(command: string, allowRules: readonly string[] | undefined): boolean {
  // globs and `~` expand before the gate sees the argv, so the logged words would differ (#1326 review)
  if (!allowRules?.length || command.length >= MAX_REFUSAL_CHARS || SHELL_SYNTAX.test(command) || /[*?[\]{}~]/.test(command)) return false;
  const program = commandProgram(command);
  if (!program || GATED_PROGRAMS.includes(program)) return false;
  if (SESSION_DENY_RULES.some((d) => ruleAllows(d, command))) return false;
  return allowRules.some((r) => ruleAllows(r, command));
}

/** The words of a simple command as the shell sees them (quotes and backslashes resolved); undefined when a quote is open. */
function shellWords(command: string): string[] | undefined {
  const { words, open } = scanWords(command);
  return open ? undefined : words;
}

/** The complete words of a command: when a quote is never closed, the word that holds it and all after it are left out. */
function completeWords(command: string): string[] {
  return scanWords(command).words;
}

function scanWords(command: string): { words: string[]; open: boolean } {
  const words: string[] = [];
  let cur = "";
  let has = false;
  let q = "";
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (q === "'") {
      if (c === "'") q = "";
      else cur += c;
    } else if (q === '"') {
      if (c === '"') q = "";
      else if (c === "\\" && i + 1 < command.length && '"\\'.includes(command[i + 1]!)) cur += command[++i];
      else cur += c;
    } else if (c === "'" || c === '"') {
      q = c;
      has = true;
    } else if (c === "\\" && i + 1 < command.length) {
      cur += command[++i];
      has = true;
    } else if (c === " " || c === "\t") {
      if (has || cur) words.push(cur);
      cur = "";
      has = false;
    } else {
      cur += c;
    }
  }
  if (q) return { words, open: true };
  if (has || cur) words.push(cur);
  return { words, open: false };
}

/** Same words once the shell's quotes and escapes are resolved (the gate logs its argv, space separated). */
function sameWords(a: string, b: string): boolean {
  const wa = shellWords(a);
  if (!wa) return false;
  const nb = b.split(/\s+/).filter(Boolean).join(" ");
  return wa.join(" ").split(/\s+/).filter(Boolean).join(" ") === nb;
}

/** The Bash refusal a marker names: the same command first (spaces kept, so quoted spaces differ), then one with a part of the same program.
 * For a command the rules allow: only a gate refusal with the same words (#1326), no program fallback. */
function matchingRefusal(bash: readonly CommandRefusal[], named: string, allowed = false): string | undefined {
  const exact = bash.find((r) => r.command.trim() === named);
  if (exact) return exact.command;
  if (allowed) return bash.find((r) => r.source === "gate" && (sameWords(named, r.command) || sameWords(named, r.command.replace(LEADING_ASSIGNMENTS, ""))))?.command;
  const program = commandProgram(commandParts(named)[0] ?? "");
  if (!program) return undefined;
  return bash.find((r) => commandParts(r.command).some((p) => commandProgram(p) === program))?.command;
}

/** The command named by the last marker line of an answer, or undefined when that line names none. */
function markedCommand(output: string): string | undefined {
  const last = [...output.matchAll(MARKER)].at(-1)?.[1];
  if (last === undefined) return undefined;
  // control characters become spaces, but runs of spaces are kept: quoted spaces are part of the command
  // eslint-disable-next-line no-control-regex
  const named = last.replace(/`/g, "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, MAX_REFUSAL_CHARS);
  return NO_REFUSAL.test(named.replace(/(?<![. ])[. ]+$/, "")) ? undefined : named;
}

/**
 * The command a step needs and was refused, or undefined.
 * Claude: the marker counts only with a real refusal of the same command or program that was not excused; without a marker only an
 * image-tool refusal counts. Codex and GitHub Copilot: the marker alone counts.
 */
export function refusedCommand(o: { output: string; refusals?: readonly CommandRefusal[]; agent: Agent; allowRules?: readonly string[]; stepOk?: boolean }): string | undefined {
  const bash = (o.refusals ?? []).filter((r) => r.tool === "Bash" && !excusedRefusal(r, o.allowRules));
  const named = markedCommand(o.output);
  if (named) {
    const found = matchingRefusal(bash, named, o.agent === "claude" && allowedCommand(named, o.allowRules));
    if (found) return found;
    if (o.agent !== "claude") return named;
  }
  if (o.agent !== "claude") return undefined;
  // A refusal of a probe that the step went on without does not stop a step that ended ok.
  return bash.find((r) => commandParts(r.command).some((p) => GATED_IMAGE.has(commandProgram(p) ?? "")) && !(o.stepOk && imageProbeOnly(r.command, r.source)))?.command;
}

const GATED_IMAGE = new Set<string>(IMAGE_TOOLS);
const PROBE_FLAGS: ReadonlySet<string> = new Set(["--version", "-version", "-v", "-V", "--help", "-help", "-h"]);
/** The operator of a redirection where the scan stands: `>`, `>>`, `2>`, `&>`, `&>>` (sticky: tried only at that position). */
const REDIRECT_OP = /&>>?|[12]?>>?/y;
const WHITESPACE = /\s/;
const WORD_END = /[\s;|&<>()]/;

/** Where the word that starts at `k` ends, quotes and escapes kept with it; -1 when a quote is never closed. */
function wordEnd(command: string, k: number): number {
  let q = "";
  let i = k;
  for (; i < command.length; i++) {
    const c = command[i]!;
    if (q) {
      if (c === "\\" && q === '"') i++;
      else if (c === q) q = "";
    } else if (c === "'" || c === '"') q = c;
    else if (c === "\\") i++;
    else if (WORD_END.test(c)) break;
  }
  return q ? -1 : Math.min(i, command.length);
}

/**
 * The command with its redirections removed (`2>&1`, `> file`, `>"file name"`, `&> file`), outside quotes only: a `>` inside quotes
 * is text. A redirection without a complete target stays in the text, so the command does not look like a probe.
 */
function stripRedirections(command: string): string {
  let out = "";
  let q = "";
  let i = 0;
  while (i < command.length) {
    const c = command[i]!;
    if (q) {
      out += c;
      if (c === "\\" && q === '"' && i + 1 < command.length) out += command[++i];
      else if (c === q) q = "";
      i++;
    } else if (c === "'" || c === '"') {
      q = c;
      out += c;
      i++;
    } else if (c === "\\" && i + 1 < command.length) {
      out += c + command[i + 1];
      i += 2;
    } else {
      REDIRECT_OP.lastIndex = i;
      const op = REDIRECT_OP.exec(command);
      if (!op) {
        out += c;
        i++;
        continue;
      }
      const j = i + op[0].length;
      // `2>&1`, `>&2`, `>&-`: a duplicated or closed descriptor, no target word
      if (command[j] === "&" && /[12-]/.test(command[j + 1] ?? "")) {
        out += " ";
        i = j + 2;
        continue;
      }
      let k = j;
      while (k < command.length && WHITESPACE.test(command[k]!)) k++;
      const end = wordEnd(command, k);
      if (end <= k) {
        out += op[0];
        i = j;
      } else {
        out += " ";
        i = end;
      }
    }
  }
  return out;
}

/** A probe: the image tool alone, or with one of PROBE_FLAGS (the words of one simple command, program first). */
function isProbe(words: readonly string[]): boolean {
  if (!GATED_IMAGE.has(basename(words[0] ?? ""))) return false;
  const rest = words.slice(1);
  return rest.length === 0 || (rest.length === 1 && PROBE_FLAGS.has(rest[0]!));
}

/**
 * Was this refusal only a look at whether an image tool is there (`<tool>` alone, or with one of --version, -version, -v, -V,
 * --help, -help, -h)? A Bash command of the agent is shell text: redirections outside quotes are removed, and every part that runs
 * an image tool must be such a probe (other parts, like `| head -1`, do not count); a command whose quotes do not close is no probe.
 * A gate record is the tool's argument list, joined with spaces and without quotes: it is split at spaces only, so `>` is an argument.
 */
export function imageProbeOnly(command: string, source: "claude" | "gate" = "claude"): boolean {
  if (source === "gate") return isProbe(command.trim().split(/\s+/));
  const parts = commandParts(stripRedirections(command));
  if (parts.some((part) => scanWords(part).open)) return false;
  let found = false;
  for (const part of parts) {
    if (!GATED_IMAGE.has(commandProgram(part) ?? "")) continue;
    if (!isProbe(completeWords(part.replace(LEADING_ASSIGNMENTS, "")))) return false;
    found = true;
  }
  return found;
}

/** Longest command in a stop reason. */
export const REASON_COMMAND_MAX = 200;

/** `command` cleaned and cut at a space so that no word is cut: `<words> …`, else `<program> …`, else `a long command`. */
export function cutCommand(command: string, max = REASON_COMMAND_MAX): string {
  const c = clean(command, MAX_REFUSAL_CHARS);
  if (c.length <= max) return c;
  const words = c.split(" ");
  let out = "";
  for (const w of words) {
    const next = out ? `${out} ${w}` : w;
    if (next.length + 2 > max) break;
    out = next;
  }
  if (out) return `${out} …`;
  const program = commandProgram(c);
  return program && program.length + 2 <= max ? `${program} …` : "a long command";
}

/** The story of the run (issue-body.md in its folder), cut to a safe length; "" when there is none. */
export function storyOfRun(runDir: string | undefined): string {
  if (!runDir) return "";
  try {
    return readFileSync(join(runDir, "issue-body.md"), "utf8").slice(0, 200_000);
  } catch {
    return "";
  }
}

/** With `line` (a line of the story that asks for the refused command) the note says to change the story, not to resume. */
export function refusedCommandReason(stepId: string, command: string, line?: string): string {
  const head = `step "${stepId}" is blocked by a refused command: ${cutCommand(command)}.`;
  if (line) return `${head} The story asks for it: "${cutCommand(line, 200)}". Change the story instead of resuming the run.`;
  return `${head} Allow it in the flow or install the tool, then resume the run.`;
}

/**
 * A step with `allow_commands` that was really blocked by a refused command does not count as done, even when it answered "ok".
 * Returns the result unchanged, or a failed result with `refusedCommand` set (the loop stops the run there).
 */
export function refusedCommandStop(step: ClaudeStep, engine: Pick<Engine, "log" | "signal">, res: StepResult, agent: Agent, story?: () => string): StepResult {
  if (!step.allow_commands?.length || res.limited || res.held || engine.signal?.aborted) return res;
  if (/timed out/i.test(res.error ?? "")) return res;
  const command = refusedCommand({ output: res.output, refusals: res.refusals, agent, allowRules: res.allowRules, stepOk: res.ok });
  if (!command) return res;
  const reason = refusedCommandReason(step.id, command, story ? lineForCommand(story(), command) : undefined);
  engine.log(`    ! ${reason}`);
  return { ...res, ok: false, error: reason, refusedCommand: command };
}
