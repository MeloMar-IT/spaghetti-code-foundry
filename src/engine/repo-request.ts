import { z } from "zod";
import type { ToolKind } from "../tool-profile/schema.js";

/**
 * The requests the repository broker accepts, and the rules about their words. Pure: no file, process or network.
 * A request may name a repository, but only the run's own counts; another one is refused (see repo-broker.ts).
 * It never names a URL or remote: the target is always the run's own.
 */

export const REPO_OPERATIONS = ["clone", "fetch", "branch", "commit", "push", "pull-request", "status"] as const;
export type RepoOperation = (typeof REPO_OPERATIONS)[number];

/** `merge` (#1876): carried out only through a plugin code platform, for a shell step's channel. It is not in `REPO_OPERATIONS`: `repo_ops` of agent steps never names it. */
export const MERGE_OPERATION = "merge" as const;
/** Every operation the broker knows. */
export const BROKER_OPERATIONS = [...REPO_OPERATIONS, MERGE_OPERATION] as const;
export type BrokerOperation = (typeof BROKER_OPERATIONS)[number];

/** What evidence can name: the operations, and "unknown" for a request that names none of them. */
export const REPO_EVIDENCE_OPERATIONS = [...BROKER_OPERATIONS, "unknown"] as const;
export type RepoEvidenceOperation = (typeof REPO_EVIDENCE_OPERATIONS)[number];

/** Operations that touch no network, so never get a credential. */
export const LOCAL_OPERATIONS: readonly RepoOperation[] = ["branch", "commit", "status"];

export const REPO_REFUSALS = ["invalid-request", "no-target", "not-in-profile", "approval-required", "deploy-key", "no-credential", "unsafe-git-settings", "policy", "not-empty", "other-repository"] as const;
export type RepoRefusal = (typeof REPO_REFUSALS)[number];

export const REPO_OUTCOMES = ["done", "failed", "refused"] as const;

/** A branch name by the rules of `git check-ref-format --branch`, and one that evidence can hold (one line, no white space). */
export function validBranchName(name: string): boolean {
  if (typeof name !== "string" || name.length < 1 || name.length > 255) return false;
  if (name.startsWith("-") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) return false;
  if (name.includes("..") || name.includes("@{") || name.includes("//")) return false;
  if (/[\u0000-\u001f\u007f-\u009f]/.test(name) || /\s/.test(name) || /[~^:?*[\\]/.test(name)) return false;
  if (name === "@" || name === "HEAD") return false;
  return name.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));
}

const branch = z.string().refine(validBranchName, "must be a valid branch name");
const text = z.string().refine((s) => s.length >= 1 && s.length <= 5000 && !s.includes("\0"), "must be 1 to 5000 characters without NUL");
/** The text of a pull request; a request with no text leaves `body` out. */
const bodyText = z.string().refine((s) => s.length >= 1 && s.length <= 60000 && !s.includes("\0"), "must be 1 to 60000 characters without NUL");
const title = z.string().refine((s) => s.length >= 1 && s.length <= 256 && !/[\u0000-\u001f\u007f-\u009f]/.test(s), "must be 1 to 256 characters on one line");

// Mirrors RepositorySchema in evidence/identity.ts; not imported, because identity → flow/schema → this file would be a cycle.
const repository = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9_.-]{1,100}$/, 'must be a repository as "owner/name"');

export const RepoRequestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("clone"), repository: repository.optional() }).strict(),
  z.object({ op: z.literal("fetch"), branch: branch.optional(), repository: repository.optional() }).strict(),
  z.object({ op: z.literal("branch"), name: branch, from: branch.optional(), repository: repository.optional() }).strict(),
  z.object({ op: z.literal("commit"), message: text, repository: repository.optional() }).strict(),
  z.object({ op: z.literal("push"), branch, repository: repository.optional() }).strict(),
  z.object({ op: z.literal("pull-request"), head: branch, base: branch, title, body: bodyText.optional(), draft: z.boolean().optional(), repository: repository.optional() }).strict(),
  z.object({ op: z.literal("merge"), head: branch, repository: repository.optional() }).strict(),
  z.object({ op: z.literal("status"), repository: repository.optional() }).strict(),
]);
export type RepoRequest = z.infer<typeof RepoRequestSchema>;

/** The repository a request names (lower case) when it is not the target (lower case); otherwise undefined. */
export function otherRepository(req: RepoRequest, target: string): string | undefined {
  const named = req.repository?.toLowerCase();
  return named !== undefined && named !== target ? named : undefined;
}

/** The tool of the profile an operation is: `git.<op>`, or `github.pull-request.write` for a pull request. */
export function repoToolOf(op: BrokerOperation): { kind: Extract<ToolKind, "git" | "github">; operation: string } {
  if (op === "merge") return { kind: "github", operation: "pull-request.merge" };
  return op === "pull-request" ? { kind: "github", operation: "pull-request.write" } : { kind: "git", operation: op };
}

/** The repository-level git settings a workspace may have. Anything else could redirect git or read a token. */
const ALLOWED_KEYS: readonly string[] = [
  ...["repositoryformatversion", "filemode", "bare", "logallrefupdates", "ignorecase", "precomposeunicode", "symlinks"].map((k) => `core.${k}`),
  "remote.origin.url",
  "remote.origin.fetch",
  "user.name",
  "user.email",
];
const ALLOWED_BRANCH_KEY = /^branch\..+\.(remote|merge)$/;
export const ALLOWED_GIT_SETTINGS = ALLOWED_KEYS;

/** The keys of a `git config --list --null` listing (entries "key\nvalue" or "key", split by NUL) that are not allowed. */
export function unsafeGitSettings(listing: string): string[] {
  const bad: string[] = [];
  for (const entry of listing.split("\0")) {
    if (!entry) continue;
    const key = entry.split("\n", 1)[0]!;
    if (!ALLOWED_KEYS.includes(key) && !ALLOWED_BRANCH_KEY.test(key) && !bad.includes(key)) bad.push(key);
  }
  return bad;
}

/** The last `max` UTF-8 bytes of the text, never splitting a character. 0 gives "". */
export function tailBytes(value: string, max: number): string {
  if (max <= 0) return "";
  if (Buffer.byteLength(value) <= max) return value;
  const chars = Array.from(value);
  let bytes = 0;
  let start = chars.length;
  while (start > 0) {
    const n = Buffer.byteLength(chars[start - 1]!);
    if (bytes + n > max) break;
    bytes += n;
    start--;
  }
  return chars.slice(start).join("");
}
