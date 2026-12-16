// Fails when a run image holds Claude Code or a sign-in, token or key file in any layer (#1459).
// Input: the `tar -t` listing of every layer of the image on stdin (one path per line). Optional: IMAGE_NAME for messages,
// and NPM_BUILTIN_EMPTY=1 when the caller saw that npm's own .npmrc has 0 bytes in every layer that holds it.
// Exit code: 0 clean, 1 something found, 2 empty listing.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const rule = (re, reason) => Object.freeze({ re, reason });

export const FORBIDDEN = Object.freeze([
  rule(/(^|\/)claude$/, "a file named claude (the Claude Code program)"),
  rule(/(^|\/)node_modules\/@anthropic-ai\/claude-code(\/|$)/, "the Claude Code package"),
  rule(/(^|\/)\.local\/share\/claude(\/|$)/, "a Claude Code install"),
  rule(/(^|\/)\.claude(\/|$)/, "Claude sign-in or settings"),
  rule(/(^|\/)\.claude\.json$/, "Claude sign-in or settings"),
  rule(/(^|\/)\.codex\/auth\.json$/, "Codex sign-in"),
  rule(/(^|\/)\.config\/gh\/hosts\.yml$/, "GitHub CLI sign-in"),
  rule(/(^|\/)\.git-credentials$/, "git credentials"),
  rule(/(^|\/)\.netrc$/, "a netrc token file"),
  rule(/(^|\/)\.npmrc$/, "an npm token file"),
  rule(/(^|\/)\.pypirc$/, "a PyPI token file"),
  rule(/(^|\/)\.docker\/config\.json$/, "a Docker sign-in file"),
  rule(/(^|\/)\.aws\/credentials$/, "AWS credentials"),
  rule(/(^|\/)\.config\/gcloud(\/|$)/, "Google Cloud credentials"),
  rule(/(^|\/)\.ssh\/id_[a-z0-9_]+$/, "an SSH private key"),
  rule(/(^|\/)ssh_host_[a-z0-9_]+_key$/, "an SSH host key"),
]);

/** npm's built-in config file. The official Node image ships it empty, and an empty file holds no token. */
export const NPM_BUILTIN_NPMRC = "usr/local/lib/node_modules/npm/.npmrc";

/** One line of a tar listing to a plain path. A whiteout (`dir/.wh.name`) stands for the file `dir/name` an earlier layer holds. */
export function normalizePath(p) {
  let s = String(p ?? "").trim();
  if (s.startsWith("./")) s = s.slice(2);
  s = s.replace(/^\/+/, "");
  s = s.replace(/(?<!\/)\/+$/, "");
  const slash = s.lastIndexOf("/");
  const dir = slash < 0 ? "" : s.slice(0, slash + 1);
  const base = s.slice(slash + 1);
  if (base.startsWith(".wh.") && base.length > 4) return dir + base.slice(4);
  return s;
}

/** The listing to `{ path, reason }` for every line that matches a forbidden pattern (the first pattern wins). */
export function forbiddenPaths(listing) {
  const found = [];
  for (const line of String(listing ?? "").split("\n")) {
    const path = normalizePath(line);
    if (path === "") continue;
    const hit = FORBIDDEN.find((f) => f.re.test(path));
    if (hit) found.push({ path, reason: hit.reason });
  }
  return found;
}

/** Runs the check. `o` holds env, input (the listing), out and err. */
export function main(o) {
  const name = o.env.IMAGE_NAME || "image";
  const files = String(o.input ?? "").split("\n").filter((l) => l.trim() !== "").length;
  if (files === 0) {
    o.err(`${name}: no files listed, so nothing was checked\n`);
    return 2;
  }
  const found = forbiddenPaths(o.input).filter((f) => !(o.env.NPM_BUILTIN_EMPTY === "1" && f.path === NPM_BUILTIN_NPMRC));
  if (found.length > 0) {
    for (const f of found) o.err(`${name}: ${f.path}: ${f.reason}\n`);
    return 1;
  }
  o.out(`${name}: no Claude Code, sign-in or key files (${files} files)\n`);
  return 0;
}

const isMain = process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = main({
    env: process.env,
    input: readFileSync(0, "utf8"),
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  });
}
