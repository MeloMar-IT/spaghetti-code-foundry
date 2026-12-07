/**
 * The allow-list of the action `workspace-fix` (#951): which commands Ask Foundry may propose to run in a run's
 * workspace. Pure functions. A command is a list of words, never a line for a shell: nothing here is ever given to
 * `sh`, so quotes, `;`, `$()` and the like have no meaning. Whatever is not on the list is refused.
 */

export const FIX_COMMANDS_MAX = 8;
export const FIX_WORDS_MAX = 24;
export const FIX_WORD_MAX = 200;

/** What a command is: it decides how it is run. Only an `install` reaches the network. */
export type FixKind = "install" | "script" | "image" | "git" | "configured";

export interface FixRules {
  /** The scripts of the workspace's package.json. Undefined: not read yet (a proposal), so the name alone is checked. */
  scripts?: Readonly<Record<string, string>>;
  /** The run's own build and test commands (`configuredCommands`). Undefined: not read yet. */
  configured?: readonly (readonly string[])[];
}

export type FixVerdict = { ok: true; kind: FixKind; note?: string } | { ok: false; why: string };

const PACKAGE_TOOLS = ["npm", "pnpm", "yarn"];
const INSTALL_FLAGS = new Set(["--ignore-scripts", "--no-audit", "--no-fund", "--legacy-peer-deps", "--prefer-offline", "--frozen-lockfile", "--immutable"]);
const SCRIPT_NAME = /^[A-Za-z][A-Za-z0-9_:.-]{0,63}$/;
const BUILD_OR_TEST = /^(?:build|test|install)(?:[:.-][A-Za-z0-9_:.-]+)?$/;
/** The programs a configured build or test command of a run may start with. */
const BUILD_TOOLS = new Set(["npm", "pnpm", "yarn", "make", "mvn", "./mvnw", "gradle", "./gradlew", "cargo", "go"]);
const IMAGE_TOOLS = new Set(["magick", "sips", "cwebp"]);
const GIT_DIFF_FLAGS = new Set(["--cached", "--staged", "--stat", "--name-only", "--name-status"]);
const GIT_STATUS_FLAGS = new Set(["--short", "-s", "--porcelain", "--branch", "-b"]);

const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const no = (why: string): FixVerdict => ({ ok: false, why });

/** A path inside the workspace: relative, no way up, not into `.git`, not an option and no pathspec magic. */
export function insidePath(word: string): boolean {
  if (!word || word.startsWith("-") || word.startsWith("/") || word.startsWith("~") || word.startsWith(":") || word.includes("\\")) return false;
  return !word.split("/").some((part) => part === ".." || part.toLowerCase() === ".git");
}

/**
 * One word of an image tool. The tools read more than file names from a word: `|cmd` starts a program, `@file` reads
 * a list from a file, and `name:` picks a coder that can fetch an address or run a script. All are refused, and so is
 * every path that leaves the workspace.
 */
function imageWord(word: string): boolean {
  if (word.includes("|") || word.includes("`") || word.includes("$") || word.includes("\\")) return false;
  if (word.startsWith("-") || word.startsWith("+")) return !/[/@]/.test(word);
  if (word.startsWith("/") || word.startsWith("~") || word.includes("@")) return false;
  if (/^(?:https?|ftps?|file|msl|mvg|ephemeral|url|text|label|caption|vid|inline|pango|fd|win|x):/i.test(word)) return false;
  return !word.split("/").some((part) => part === ".." || part.toLowerCase() === ".git");
}

/** Options of the image tools that read or run a script or a settings file of their own. */
const IMAGE_REFUSED = /^[-+](?:script|define|write-mask|authenticate|passphrase|encipher|decipher|process|debug|log)$|^--(?:js|embedProfile)$/i;

const gitPaths = (words: string[]): boolean => words.length > 0 && words.every(insidePath);

function checkGit(args: string[]): FixVerdict {
  const [sub, ...rest] = args;
  const ok: FixVerdict = { ok: true, kind: "git" };
  const split = rest.indexOf("--");
  const flags = (split < 0 ? rest : rest.slice(0, split)).filter((w) => w.startsWith("-"));
  const paths = split < 0 ? rest.filter((w) => !w.startsWith("-")) : [...rest.slice(0, split).filter((w) => !w.startsWith("-")), ...rest.slice(split + 1)];
  if (sub === "status") return flags.every((f) => GIT_STATUS_FLAGS.has(f)) && paths.every(insidePath) ? ok : no("only `git status` with simple options is allowed");
  if (sub === "diff") return flags.every((f) => GIT_DIFF_FLAGS.has(f)) && paths.every(insidePath) ? ok : no("only `git diff` with simple options and paths is allowed");
  if (sub === "add") return flags.every((f) => f === "-A" || f === "--all" || f === "-u") && (flags.length > 0 || paths.length > 0) && paths.every(insidePath) ? ok : no("`git add` takes paths of the workspace, -A or -u");
  if (sub === "checkout") return flags.length === 1 && (flags[0] === "--ours" || flags[0] === "--theirs") && gitPaths(paths) ? ok : no("`git checkout` is allowed only with --ours or --theirs and the paths");
  if (sub === "rm") return flags.includes("--cached") && flags.every((f) => f === "--cached" || f === "-r") && gitPaths(paths) ? ok : no("`git rm` is allowed only with --cached and the paths");
  return no("only git status, diff, add, checkout --ours/--theirs and rm --cached are allowed");
}

const sameWords = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((w, i) => w === b[i]);

/** The build and test commands the run itself was set up with, as words; one that needs a shell is left out. */
export function configuredCommands(vars: Readonly<Record<string, unknown>> | undefined): string[][] {
  const out: string[][] = [];
  for (const key of ["build_cmd", "test_cmd", "quick_test_cmd"]) {
    const text = vars?.[key];
    if (typeof text !== "string" || !/^[A-Za-z0-9_.\/:=@+ -]+$/.test(text)) continue;
    const words = text.split(" ").filter(Boolean);
    if (words.length > 1 && words.length <= FIX_WORDS_MAX && BUILD_TOOLS.has(words[0]!)) out.push(words);
  }
  return out;
}

/** The scripts that run by themselves with an install. */
const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall", "prepare"];

/** The text a person is shown of the scripts that run: those of `names` the package.json has, each with its name when there is more than the one asked for. */
function scriptNote(scripts: Readonly<Record<string, string>> | undefined, names: string[], asked?: string): { note?: string } {
  const found = names.filter((n) => scripts && Object.hasOwn(scripts, n));
  if (!found.length) return {};
  return { note: found.length === 1 && found[0] === asked ? scripts![found[0]!]! : found.map((n) => `${n}: ${scripts![n]!}`).join("; ") };
}

/** Whether one command is on the allow-list. */
export function checkFixCommand(words: readonly unknown[], rules: FixRules = {}): FixVerdict {
  if (!Array.isArray(words) || words.length === 0 || words.length > FIX_WORDS_MAX) return no("a command is a list of 1 to 24 words");
  if (!words.every((w): w is string => typeof w === "string" && w.length > 0 && w.length <= FIX_WORD_MAX && !CONTROL.test(w))) return no("a word of a command is empty, too long or holds a control character");
  const [program, ...args] = words as string[];
  const isConfigured = rules.configured?.some((c) => sameWords(c, words as string[])) === true;
  if (program === "git") return checkGit(args);
  if (IMAGE_TOOLS.has(program!)) return args.length && args.every((a) => imageWord(a) && !IMAGE_REFUSED.test(a)) ? { ok: true, kind: "image" } : no("an image tool may name only files inside the workspace, without scripts or addresses");
  if (PACKAGE_TOOLS.includes(program!)) {
    const [sub, ...rest] = args;
    if (sub === "install" || (sub === "ci" && program === "npm")) {
      return rest.every((f) => INSTALL_FLAGS.has(f)) ? { ok: true, kind: "install", ...(rest.includes("--ignore-scripts") ? {} : scriptNote(rules.scripts, INSTALL_SCRIPTS)) } : no("an install takes no package names and only the usual options");
    }
    const name = sub === "test" && rest.length === 0 ? "test" : sub === "run" && rest.length === 1 ? rest[0] : undefined;
    if (name !== undefined && SCRIPT_NAME.test(name)) {
      if (!BUILD_OR_TEST.test(name) && !isConfigured && rules.configured !== undefined) return no("only the build, test and install scripts of the repository may run");
      if (rules.scripts && !Object.hasOwn(rules.scripts, name)) return no(`the package.json of the workspace has no script "${name}"`);
      return { ok: true, kind: "script", ...scriptNote(rules.scripts, [`pre${name}`, name, `post${name}`], name) };
    }
    if (isConfigured) return { ok: true, kind: "configured" };
    return no("only install, test and `run <script>` are allowed, without further options");
  }
  if (BUILD_TOOLS.has(program!)) {
    // not read yet: the preview compares it with the run's own commands
    if (rules.configured === undefined || isConfigured) return { ok: true, kind: "configured" };
    return no("only the run's own build and test commands may be run with this program");
  }
  return no("this program is not on the list");
}

/** A command as a person reads it: a word with a space or another special character is put in quotes. */
export function commandLine(words: readonly string[]): string {
  return words.map((w) => (/^[A-Za-z0-9_.\/:=@%+,-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`)).join(" ");
}

/** The commands of a proposal, all on the list; undefined when one is not, or when there are none. */
export function proposedCommands(raw: unknown): string[][] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > FIX_COMMANDS_MAX) return undefined;
  return raw.every((c) => Array.isArray(c) && checkFixCommand(c).ok) ? raw.map((c: string[]) => [...c]) : undefined;
}
