import { z } from "zod";
import { MAX_RELEASE_TAG_PATTERN, releaseTagProblem } from "../release/tag-name.js";
import { githubNameOf, RepoError } from "./repo-url.js";
import { SIGNER_TYPES, validSignerKey } from "./signing-settings.js";

/**
 * Per-repository settings an admin sets. They are stored and shown, and runs do not use them yet. The exceptions are
 * `pushRemote` (a local repository only: the engine passes it to steps as `$FACTORY_LOCAL_PUSH`), `release_tag` (a local repository: `$FACTORY_RELEASE_TAG`, read by `tools/release-tag`; a GitHub repository: the tags of its schedule watchers, see queue/release-tags.ts), `questions` (the engine passes `questions.decide_technical` to every step as `$FACTORY_DECIDE_TECHNICAL`) and
 * `releaseRecipe`: `tools/release-build` reads it through `findReleaseRecipe` in `src/release/recipe.ts` when the commit has
 * no `.factory/release-build.yaml`. `kind: "skill-library"` marks a repository the skill-write flow may publish to: `skillLibraryFor`
 * decides it for a run (src/engine/runner.ts), and it allows the second push to a protected branch (see guards.ts). `services: "none"` closes the
 * repository to every service account (#869): `checkServiceRepos` in src/server/service-requests.ts refuses their requests about it. `bot_prs` is read by the GitHub watch at check time (src/bot-prs.ts). `sonar: "off"` (only "off" is stored; on is the default) keeps the repository out of SonarQube: no project is made for it (#1223, src/sonar-project.ts). It is kept in `sonar-off.json`, not in `repos.json`, so an older version can still read that file (#1350, src/auth/sonar-switch.ts); the schema still reads it from the files #1223 wrote, and the next write moves it. `sonar_draft: "on"` (only "on" is stored; off is the default) holds the daily release pull request as a draft on new serious SonarQube findings (#1536); it is kept in `sonar-hold.json`, not in `repos.json`. `signing_key`, `require_signed` and `signers` (#1818) are the signing key (the id of an SSH key credential of the owner), whether signed commits are required, and the allowed signers' public keys; runs do not use them yet. They are kept in `repo-signing.json`, not in `repos.json` (src/auth/signing-settings.ts). Nothing under `auth/` may import `release/recipe.ts` (it imports `auth/repos.ts`: a cycle).
 */
export const MAX_BRANCH = 200;
export const MAX_RECIPE_TEXT = 16_384;
export const MAX_DOC_PATH = 300;
export const MAX_COMMAND = 500;
export const MAX_LIST = 50;

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// Tab and line breaks are fine in the text of a recipe.
const RECIPE_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

/** A branch name by git's rules (git check-ref-format), at most 200 characters, and not "@". */
export function validBranchName(name: unknown): boolean {
  if (typeof name !== "string" || !name || name.length > MAX_BRANCH) return false;
  if (name === "@" || name === "HEAD" || CONTROL.test(name)) return false;
  if (/[ ~^:?*[\\]/.test(name) || name.includes("..") || name.includes("@{") || name.includes("//")) return false;
  if (name.startsWith("-") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) return false;
  return name.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));
}

/** A branch pattern: a branch name where "*" matches any text and "?" one character. No "[…]". */
export const validBranchPattern = (pattern: unknown): boolean => typeof pattern === "string" && validBranchName(pattern.replace(/[*?]/g, "x"));

/** A path inside the repository: relative, no "." or ".." parts, no empty parts, no backslash. */
export function validDocPath(path: unknown): boolean {
  if (typeof path !== "string" || !path || path.length > MAX_DOC_PATH || CONTROL.test(path)) return false;
  if (/^[/~-]/.test(path) || path.includes("\\")) return false;
  return path.split("/").every((s) => s !== "" && s !== "." && s !== "..");
}

const validCommand = (c: unknown) => typeof c === "string" && c.length >= 1 && c.length <= MAX_COMMAND && !CONTROL.test(c) && c === c.trim();
const list = (valid: (x: unknown) => boolean) => z.array(z.string()).min(1).max(MAX_LIST).refine((a) => a.every(valid) && new Set(a).size === a.length);

/** The stored form: strict, never empty, every value already checked. */
export const RepoSettingsSchema = z
  .object({
    testCommand: z.string().refine(validCommand),
    docs: list(validDocPath),
    protectedBranches: list(validBranchPattern),
    mainBranch: z.string().refine(validBranchName),
    developBranch: z.string().refine(validBranchName),
    releaseRecipe: z.string().min(1).max(MAX_RECIPE_TEXT).refine((t) => t.trim() !== "" && !RECIPE_CONTROL.test(t)),
    release_tag: z.string().min(1).max(MAX_RELEASE_TAG_PATTERN).refine((p) => releaseTagProblem(p) === undefined),
    questions: z.object({ decide_technical: z.boolean() }).strict(),
    kind: z.literal("skill-library"),
    pushRemote: z.literal(true),
    services: z.literal("none"),
    bot_prs: z.enum(["close", "keep"]),
    sonar: z.literal("off"),
    sonar_draft: z.literal("on"),
    signing_key: z.uuid(),
    require_signed: z.literal(true),
    signers: list(validSignerKey),
  })
  .partial()
  .strict()
  .refine((s) => Object.keys(s).length > 0)
  .refine((s) => s.require_signed !== true || s.signing_key !== undefined);

export type RepoSettings = z.infer<typeof RepoSettingsSchema>;

const bad = (message: string) => new RepoError("bad-settings", message);
const KEYS = ["testCommand", "docs", "protectedBranches", "mainBranch", "developBranch", "releaseRecipe", "release_tag", "questions", "kind", "pushRemote", "services", "bot_prs", "sonar", "sonar_draft", "signing_key", "require_signed", "signers"];
const PATTERN_HELP = '"*" matches any text, "?" one character';
const shown = (t: string) => JSON.stringify(t.replace(CONTROL_G, "?").slice(0, 80));
const CONTROL_G = /[\u0000-\u001f\u007f-\u009f]/g;

function checkList(name: string, v: unknown, valid: (x: string) => boolean, what: string, cut: (x: string) => string = (x) => x.trim()): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw bad(`${name} must be a list`);
  if (v.length > MAX_LIST) throw bad(`${name} may have at most ${MAX_LIST} entries`);
  const out: string[] = [];
  for (const e of v) {
    if (typeof e !== "string") throw bad(`every entry of ${name} must be text`);
    const t = cut(e);
    if (!t) continue;
    if (!valid(t)) throw bad(`${shown(t)} is not ${what}`);
    if (!out.includes(t)) out.push(t);
  }
  return out.length ? out : undefined;
}

function branch(name: string, v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw bad(`${name} must be text`);
  const t = v.trim();
  if (!t) return undefined;
  if (!validBranchName(t)) throw bad(`${name} must be a valid git branch name (at most ${MAX_BRANCH} characters, not "@")`);
  return t;
}

/** Checks the input from an admin and returns the settings to store: trimmed, without empty entries or repeats. `{}` clears them. */
export function checkRepoSettings(input: unknown): RepoSettings {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw bad("the settings must be an object");
  const o = input as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!KEYS.includes(k)) throw bad(`unknown setting ${shown(k.slice(0, 40))}`);
  const out: RepoSettings = {};
  if (o.testCommand !== undefined && o.testCommand !== null) {
    if (typeof o.testCommand !== "string") throw bad("testCommand must be text");
    const c = o.testCommand.trim();
    if (CONTROL.test(c)) throw bad("testCommand must be one line without control characters");
    if (c.length > MAX_COMMAND) throw bad(`testCommand must be at most ${MAX_COMMAND} characters`);
    if (c) out.testCommand = c;
  }
  const docs = checkList("docs", o.docs, validDocPath, 'a path inside the repository (not starting with "/", "~" or "-"; no "." or ".." parts; no backslash)', (x) => x.trim().replace(/\/$/, ""));
  if (docs) out.docs = docs;
  const prot = checkList("protectedBranches", o.protectedBranches, validBranchPattern, `a branch pattern (${PATTERN_HELP}; no "[…]")`);
  if (prot) out.protectedBranches = prot;
  const main = branch("mainBranch", o.mainBranch);
  if (main) out.mainBranch = main;
  const dev = branch("developBranch", o.developBranch);
  if (dev) out.developBranch = dev;
  if (o.releaseRecipe !== undefined && o.releaseRecipe !== null) {
    if (typeof o.releaseRecipe !== "string") throw bad("releaseRecipe must be text (the YAML of the recipe)");
    const t = o.releaseRecipe.replace(/\r\n?/g, "\n").trimEnd();
    if (RECIPE_CONTROL.test(t)) throw bad("releaseRecipe may not hold control characters (tabs and line breaks are fine)");
    if (t.length > MAX_RECIPE_TEXT) throw bad(`releaseRecipe must be at most ${MAX_RECIPE_TEXT} characters`);
    if (t.trim()) out.releaseRecipe = t;
  }
  if (o.release_tag !== undefined && o.release_tag !== null) {
    if (typeof o.release_tag !== "string") throw bad("release_tag must be text");
    const t = o.release_tag.trim();
    const problem = t ? releaseTagProblem(t) : undefined;
    if (problem) throw bad(`release_tag ${problem}`);
    if (t) out.release_tag = t;
  }
  const q = o.questions;
  if (q !== undefined && q !== null) {
    if (typeof q !== "object" || Array.isArray(q)) throw bad("questions must be an object");
    for (const k of Object.keys(q)) if (k !== "decide_technical") throw bad(`unknown setting ${shown(`questions.${k.slice(0, 40)}`)}`);
    const d = (q as Record<string, unknown>).decide_technical;
    if (d !== undefined && d !== null && typeof d !== "boolean") throw bad("questions.decide_technical must be true or false");
    if (d === false) out.questions = { decide_technical: false };
  }
  const push = o.pushRemote;
  if (push !== undefined && push !== null) {
    if (typeof push !== "boolean") throw bad("pushRemote must be true or false");
    if (push) out.pushRemote = true;
  }
  const services = o.services;
  if (services !== undefined && services !== null) {
    if (services === "none") out.services = "none";
    else if (services !== "all") throw bad('services must be "none" or "all"');
  }
  const bots = o.bot_prs;
  if (bots !== undefined && bots !== null) {
    if (bots === "close" || bots === "keep") out.bot_prs = bots;
    else if (bots !== "ask") throw bad('bot_prs must be "close", "keep" or "ask"');
  }
  const sonar = o.sonar;
  if (sonar !== undefined && sonar !== null) {
    if (sonar === "off") out.sonar = "off";
    else if (sonar !== "on") throw bad('sonar must be "on" or "off"');
  }
  const hold = o.sonar_draft;
  if (hold !== undefined && hold !== null) {
    if (hold === "on") out.sonar_draft = "on";
    else if (hold !== "off") throw bad('sonar_draft must be "on" or "off"');
  }
  const kind = o.kind;
  if (kind !== undefined && kind !== null) {
    if (typeof kind !== "string") throw bad("kind must be text");
    const k = kind.trim();
    if (k !== "" && k !== "code" && k !== "skill-library") throw bad('kind must be "code" or "skill-library"');
    if (k === "skill-library") {
      if (out.testCommand || out.developBranch || out.releaseRecipe) throw bad("a skill library has no test command, develop branch or release recipe");
      out.kind = "skill-library";
    }
  }
  const keyId = o.signing_key;
  if (keyId !== undefined && keyId !== null) {
    if (typeof keyId !== "string") throw bad("signing_key must be the id of a stored SSH key");
    const t = keyId.trim();
    if (t && !z.uuid().safeParse(t).success) throw bad("signing_key must be the id of a stored SSH key");
    if (t) out.signing_key = t;
  }
  const required = o.require_signed;
  if (required !== undefined && required !== null) {
    if (typeof required !== "boolean") throw bad("require_signed must be true or false");
    if (required) out.require_signed = true;
  }
  const signers = checkList("signers", o.signers, validSignerKey, `an SSH public key (one of: ${SIGNER_TYPES.join(", ")})`, (x) => x.trim().split(/\s+/).slice(0, 2).join(" "));
  if (signers) out.signers = signers;
  if (out.require_signed && !out.signing_key) throw bad("require_signed needs a signing_key: choose the SSH key that signs");
  return out;
}

/** For a run's `github_repo`: true only when a record of it exists and every record has `kind: "skill-library"`. Fails closed. */
export function skillLibraryFor(githubRepo: string, records: readonly { url: string; settings?: RepoSettings }[]): boolean {
  const name = githubRepo.trim();
  if (!name) return false;
  const want = githubNameOf(`https://github.com/${name}`);
  if (want === undefined) return false;
  const mine = records.filter((r) => githubNameOf(r.url) === want);
  return mine.length > 0 && mine.every((r) => r.settings?.kind === "skill-library");
}

/** Whether the Foundry may decide technical questions itself for these settings: on unless switched off. */
export const decidesTechnical = (s?: RepoSettings): boolean => s?.questions?.decide_technical !== false;

/** True when the repository is closed to service accounts (#869): `services: "none"`. Only "none" is stored; "all" clears it. */
export const closedToServices = (s?: RepoSettings): boolean => s?.services === "none";

export type BotPrsSetting = "close" | "keep" | "ask";

/** What the Foundry does with open pull requests of dependency-update bots (src/bot-prs.ts). Only "close" and "keep" are stored. */
export const botPrsOf = (s?: RepoSettings): BotPrsSetting => s?.bot_prs ?? "ask";

/** For a run's `github_repo` ("owner/name", any case, ".git" allowed): false when any record of it has the setting off; true when none matches. */
export function decideTechnicalFor(githubRepo: string, records: readonly { url: string; settings?: RepoSettings }[]): boolean {
  const name = githubRepo.trim();
  if (!name) return true;
  const want = githubNameOf(`https://github.com/${name}`);
  if (want === undefined) return true;
  return !records.some((r) => githubNameOf(r.url) === want && !decidesTechnical(r.settings));
}
