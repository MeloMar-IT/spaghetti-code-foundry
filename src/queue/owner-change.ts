import { validBranchName } from "../auth/repo-settings.js";
import { beforeDecided } from "../next-step.js";
import { questionKinds, safeRepoPath } from "./owner-action.js";

/**
 * The one-off repository change an `owner_action` question names (#952): a `**Branch:**` line and one `**Run:**` line per
 * command. Pure functions. A command is read as a list of words and never given to a shell. Only the few forms below are
 * allowed: they change which files git holds, run no code of the repository and add no new content.
 */

export const CHANGE_COMMANDS_MAX = 8;
const WORDS_MAX = 24;
const LINE_MAX = 600;

const HEAD = /^\*\*Q(\d+)\./;
const FIELD = (name: string) => new RegExp(`^\\s*\\*\\*\\s*${name}\\s*(?::\\s*\\*\\*|\\*\\*\\s*:)\\s*(.*)$`, "i");
const RUN_LINE = FIELD("run");
const BRANCH_LINE = FIELD("branch");

/** Folders and files that hold checks, hooks, rules or agent settings: a one-press change never touches them. */
const GUARDED_PARTS = new Set([".git", ".github", ".githooks", ".husky", ".circleci", ".gitlab", ".buildkite", ".claude", ".claude-factory", ".spaghetti-code-foundry"]);
const GUARDED_FILES = new Set([".gitlab-ci.yml", ".gitmodules", ".travis.yml", "azure-pipelines.yml", "codeowners", "jenkinsfile", "bitbucket-pipelines.yml"]);

export function guardedPath(path: string): boolean {
  const parts = path.toLowerCase().split("/");
  return parts.some((p) => GUARDED_PARTS.has(p)) || GUARDED_FILES.has(parts.at(-1)!);
}

export type CommandVerdict = { ok: true; argv: string[] } | { ok: false; why: string };

const no = (why: string): CommandVerdict => ({ ok: false, why });

/** Is this command on the list? `argv` is what git gets (without the word `git`). */
export function checkChangeCommand(words: readonly string[]): CommandVerdict {
  if (words.length < 3 || words.length > WORDS_MAX || words[0] !== "git") return no("only `git rm`, `git mv` and `git update-index --chmod` are allowed");
  const verb = words[1]!;
  if (verb === "push") {
    return no(words.some((w) => w === "-f" || w.startsWith("--force") || w.startsWith("+")) ? "a force push is never done" : "the Foundry pushes the commit itself; a push is not one of the commands");
  }
  const allowed: Record<string, readonly string[]> = { rm: ["-r", "--cached"], mv: [], "update-index": ["--chmod=+x", "--chmod=-x"] };
  if (!Object.hasOwn(allowed, verb)) return no("only `git rm`, `git mv` and `git update-index --chmod` are allowed");
  const flags: string[] = [];
  let i = 2;
  for (; i < words.length && words[i]!.startsWith("-"); i++) {
    if (words[i] === "--") {
      i++;
      break;
    }
    if (!allowed[verb]!.includes(words[i]!)) return no(`\`git ${verb}\` is not allowed with that option`);
    flags.push(words[i]!);
  }
  const paths = words.slice(i);
  if (!paths.length || paths.some((p) => safeRepoPath(p) !== p)) return no("a path must be a plain path inside the repository, without spaces, wildcards or options");
  if (paths.some(guardedPath)) return no("a path holds checks, hooks, rules or agent settings; change those yourself");
  if (verb === "mv" && paths.length !== 2) return no("`git mv` takes one path and its new name");
  if (verb === "update-index" && flags.length !== 1) return no("`git update-index` is only for `--chmod=+x` or `--chmod=-x`");
  return { ok: true, argv: [verb, ...flags, "--", ...paths] };
}

export interface ProposedChange {
  /** The number of the question. */
  n: number;
  branch?: string;
  /** The commands as written, to show. */
  lines: string[];
  /** What git gets for each; only when nothing is refused. */
  argv?: string[][];
  /** Why this cannot be run with one press. */
  refused?: string;
}

const unquote = (s: string): string => {
  const t = s.trim();
  return t.length > 1 && t.startsWith("`") && t.endsWith("`") ? t.slice(1, -1).trim() : t;
};
const shown = (s: string): string => s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?").slice(0, LINE_MAX);

/** The change an `owner_action` question of this comment names; undefined when no such question names a command. */
export function proposedChange(body: string): ProposedChange | undefined {
  const text = String(body ?? "").replace(/\r\n?/g, "\n");
  const blocks: { n: number; lines: string[] }[] = [];
  for (const line of beforeDecided(text).split("\n")) {
    const m = HEAD.exec(line.trimStart());
    if (m) blocks.push({ n: Number(m[1]), lines: [] });
    else blocks.at(-1)?.lines.push(line);
  }
  const owner = new Set(questionKinds(text).filter((q) => q.kind === "owner_action").map((q) => q.n));
  const values = (lines: string[], re: RegExp) => lines.flatMap((l) => (re.exec(l) ? [unquote(re.exec(l)![1]!)] : []));
  const found = blocks.find((b) => owner.has(b.n) && values(b.lines, RUN_LINE).length);
  if (!found) return undefined;
  const commands = values(found.lines, RUN_LINE);
  const branches = values(found.lines, BRANCH_LINE);
  const branch = branches.length === 1 && validBranchName(branches[0]) ? branches[0] : undefined;
  const base: ProposedChange = { n: found.n, ...(branch ? { branch } : {}), lines: commands.slice(0, CHANGE_COMMANDS_MAX).map(shown) };
  const refuse = (why: string): ProposedChange => ({ ...base, refused: why });
  if (blocks.length !== 1) return refuse("there is more than one question, and one press cannot answer them all");
  if (!branch) return refuse("the question does not name one branch");
  if (commands.length > CHANGE_COMMANDS_MAX) return refuse(`more than ${CHANGE_COMMANDS_MAX} commands`);
  const argv: string[][] = [];
  for (const line of commands) {
    if (line.length > LINE_MAX || shown(line) !== line) return refuse("a command cannot be shown as it is");
    const verdict = checkChangeCommand(line.split(/ +/).filter(Boolean));
    if (!verdict.ok) return refuse(verdict.why);
    argv.push(verdict.argv);
  }
  return { ...base, argv };
}

export interface BranchRules {
  develop: string;
  featurePrefix: string;
  /** The production branches. */
  main: readonly string[];
  /** Patterns of protected branches (`*`, `?`); they do not close the develop branch, which the story names. */
  protected: readonly string[];
}

const matches = (pattern: string, name: string): boolean =>
  new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i").test(name);

/** Why the Foundry does not push to this branch; undefined when it may. */
export function branchRefusal(branch: string, rules: BranchRules): string | undefined {
  const name = branch.toLowerCase();
  if (!validBranchName(branch) || branch.startsWith("refs/")) return "that is not a branch name";
  if (["main", "master", ...rules.main].some((m) => m.toLowerCase() === name)) return `\`${branch}\` is a production branch: it is never written to`;
  if (branch === rules.develop) return undefined;
  const prefix = rules.featurePrefix;
  if (!prefix || !branch.startsWith(prefix) || branch.length === prefix.length) return `only \`${rules.develop}\` or a feature branch (\`${prefix}…\`) is written to, not \`${branch}\``;
  return rules.protected.some((p) => matches(p, branch)) ? `\`${branch}\` is a protected branch` : undefined;
}
