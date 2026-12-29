export type RepoErrorCode = "bad-name" | "bad-url" | "bad-auth" | "duplicate" | "taken" | "limit" | "not-found" | "no-owner" | "bad-settings" | "bad-owner" | "blocked" | "no-credential" | "bad-ready" | "needs-publish" | "unfinished";

/** A problem with what the caller asked for. The message is safe to show and never holds a token. */
export class RepoError extends Error {
  constructor(
    public code: RepoErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RepoError";
  }
}

const NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_URL = 500;
const FORMS = 'use "https://host/path", "ssh://[user@]host[:port]/path", "git@host:path" or "owner/name"';

/** The placeholder flows use for "no repository chosen yet", in any case. */
const isPlaceholder = (name: string) => name.toLowerCase() === "owner/repo";

/** True for a GitHub name as it was always written: "owner/name". */
export const validGithubName = (name: string) => NAME_RE.test(name) && !name.endsWith("/.") && !name.endsWith("/..") && !isPlaceholder(name);

/** The path without a final ".git" (a repository that is called ".git" keeps its name). */
const stripGit = (path: string) => {
  let p = path;
  // in any case and repeated, so that stripping a stored path again changes nothing
  while (p.length > 4 && /\.git$/i.test(p) && !/\/\.git$/i.test(p)) p = p.slice(0, -4);
  return p;
};

/** The identity of a GitHub repository: the same for any case, a final ".git" and the https or ssh form. */
export const githubKey = (name: string) => githubKeyOn(GITHUB_HOST, name);

/** The host of github.com itself. */
export const GITHUB_HOST = "github.com";

/** The identity of a repository "owner/name" on a GitHub host (github.com or a GitHub Enterprise Server host, #1729). */
export const githubKeyOn = (host: string, name: string) => `${host.toLowerCase()}/${stripGit(name).toLowerCase()}`;

export interface ParsedRepoUrl {
  /** The URL as it is stored. It parses to itself. */
  url: string;
  scheme: "https" | "ssh";
  host: string;
  /** Equal for every way of writing the same repository. */
  key: string;
  /** "owner/name" when the host is github.com. */
  github?: string;
}

const bad = (message: string) => new RepoError("bad-url", message);
const HOST_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const USER_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
const SEGMENT_RE = /^[A-Za-z0-9._~-]+$/;

/**
 * `url` keeps what was submitted (transport, user, path with its case and ".git"); only the host is lowercased, a default
 * port and a final "/" are dropped. `key` is the identity: no case, no ".git", no scheme, user or port.
 */
function build(scheme: "https" | "ssh", user: string, hostIn: string, portIn: string, pathIn: string, scp = false): ParsedRepoUrl {
  const host = hostIn.toLowerCase();
  if (!HOST_RE.test(host) || host.length > 253) throw bad("the host name is not valid");
  let port = "";
  if (portIn) {
    const n = Number(portIn);
    if (!/^[0-9]{1,5}$/.test(portIn) || n < 1 || n > 65535) throw bad("the port is not valid");
    if (n !== (scheme === "https" ? 443 : 22)) port = `:${n}`;
  }
  // "git@host:/abs/path" is an absolute path, "git@host:rel/path" is relative to the home of the user
  const lead = scp && pathIn.startsWith("/") ? "/" : "";
  const rest = lead ? pathIn.slice(1) : pathIn;
  const path = rest.endsWith("/") ? rest.slice(0, -1) : rest;
  const segments = path.split("/");
  if (!path || segments.some((s) => !s || s === "." || s === ".." || !SEGMENT_RE.test(s))) {
    throw bad('the path must be "name/name…" without empty parts, "." or "..", and without "%", "?" or "#"');
  }
  const name = stripGit(path);
  let github: string | undefined;
  if (host === "github.com") {
    if (!validGithubName(name)) throw bad('a GitHub repository is written as "owner/name" (letters, digits, "-", "_" and "."); "owner/repo" is only a placeholder');
    github = name;
  }
  const url = scp ? `${user}@${host}:${lead}${path}` : `${scheme}://${user ? `${user}@` : ""}${host}${port}/${path}`;
  return { url, scheme, host, key: `${host}/${name.toLowerCase()}`, ...(github ? { github } : {}) };
}

/** Reads a repository address in any of the allowed forms, or throws a RepoError with code "bad-url". */
export function parseRepoUrl(input: unknown): ParsedRepoUrl {
  if (typeof input !== "string") throw bad(`the repository must be text: ${FORMS}`);
  if (CONTROL.test(input)) throw bad("the repository must not hold control characters");
  const text = input.trim();
  if (!text) throw bad(`the repository is empty: ${FORMS}`);
  if (text.length > MAX_URL) throw bad(`the repository must be at most ${MAX_URL} characters`);

  const withScheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/s.exec(text);
  if (withScheme) {
    const scheme = withScheme[1]!.toLowerCase();
    if (scheme !== "https" && scheme !== "ssh") throw bad(`the "${scheme}" transport is not allowed: ${FORMS}`);
    const rest = withScheme[2]!;
    if (/[?#%]/.test(rest)) throw bad('the address must not hold "?", "#" or "%"');
    const slash = rest.indexOf("/");
    if (slash < 0) throw bad("the address has no path");
    const authority = rest.slice(0, slash);
    const at = authority.lastIndexOf("@");
    const userPart = at >= 0 ? authority.slice(0, at) : "";
    const hostPort = at >= 0 ? authority.slice(at + 1) : authority;
    if (at >= 0 && (scheme === "https" || userPart.includes(":"))) throw bad("the address must not hold a user name or password; give the user name and the token separately");
    if (at >= 0 && !USER_RE.test(userPart)) throw bad("the user name in the address is not valid");
    const colon = hostPort.indexOf(":");
    const host = colon >= 0 ? hostPort.slice(0, colon) : hostPort;
    const port = colon >= 0 ? hostPort.slice(colon + 1) : "";
    if (colon >= 0 && !port) throw bad("the port is empty");
    return build(scheme, userPart, host, port, rest.slice(slash + 1));
  }

  const scp = /^git@([^\s:/@]+):(.+)$/s.exec(text);
  if (scp) {
    if (/[?#%]/.test(scp[2]!)) throw bad('the address must not hold "?", "#" or "%"');
    return build("ssh", "git", scp[1]!, "", scp[2]!, true);
  }

  if (text.includes("@") && /^[^\s/@:]+@[^\s:/]+:/.test(text)) throw bad('the short ssh form is only "git@host:path"');
  if (!validGithubName(text)) throw bad(`not a repository address: ${FORMS}`);
  return build("https", "", "github.com", "", text);
}

/** Like parseRepoUrl, but gives undefined instead of throwing. */
export function tryParseRepoUrl(input: unknown): ParsedRepoUrl | undefined {
  try {
    return parseRepoUrl(input);
  } catch {
    return undefined;
  }
}

/** The GitHub "owner/name" of an address as runs and sessions use it (lower case, no ".git"); undefined for another host or a bad address. */
export function githubNameOf(url: string): string | undefined {
  const p = tryParseRepoUrl(url);
  return p?.github !== undefined ? p.key.slice("github.com/".length) : undefined;
}

/** An explicit non-default port in an https or ssh address: `p.url` drops a default port, so any port left is a different service. */
export const hasPort = (url: string) => /^(?:https|ssh):\/\/[^/]*:\d+\//.test(url);

/**
 * The host and "owner/name" of an address on github.com or on one of the GitHub Enterprise Server `hosts` the admin listed
 * (#1729); undefined for any other address, a host that is not listed, an explicit port or a path that is not "owner/name".
 */
export function githubRepoOf(url: string, hosts: readonly string[]): { host: string; name: string } | undefined {
  const p = tryParseRepoUrl(url);
  if (!p) return undefined;
  if (p.github !== undefined) return { host: GITHUB_HOST, name: p.key.slice(GITHUB_HOST.length + 1) };
  if (!hosts.some((h) => h.toLowerCase() === p.host) || hasPort(p.url)) return undefined;
  const name = p.key.slice(p.host.length + 1);
  return validGithubName(name) ? { host: p.host, name } : undefined;
}

const MAX_PLATFORM_NAME = 300;

/**
 * The repository path of a plugin platform ("group/app", "group/sub/app", #2006): text of 1 to 300 characters, at least two
 * parts, no empty part, ".", ".." or characters outside SEGMENT_RE (so no "%", "?", "#" or spaces). Not trimmed. Undefined otherwise.
 */
export function platformRepoOf(name: unknown): string | undefined {
  if (typeof name !== "string" || !name || name.length > MAX_PLATFORM_NAME || CONTROL.test(name)) return undefined;
  const parts = name.split("/");
  if (parts.length < 2) return undefined;
  if (parts.some((s) => !s || s === "." || s === ".." || !SEGMENT_RE.test(s))) return undefined;
  return name;
}

/** The address of a repository on a plugin platform host: "git@host:name" for an ssh deploy key, else "https://host/name". */
export function platformRepoAddress(host: string, name: string, method: unknown): string {
  return method === "ssh-deploy-key" ? `git@${host}:${name}` : `https://${host}/${name}`;
}

/** The entry of `list` for the Enterprise host of an address (never github.com); undefined when there is none. */
export function enterpriseHostOf<T extends { host: string }>(url: string, list: readonly T[]): T | undefined {
  const r = githubRepoOf(url, list.map((e) => e.host));
  if (!r || r.host === GITHUB_HOST) return undefined;
  return list.find((e) => e.host.toLowerCase() === r.host);
}
