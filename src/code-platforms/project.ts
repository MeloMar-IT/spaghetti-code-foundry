import { X509Certificate } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import type { CodePlatformHost, Config } from "../config.js";
import { tryParseRepoUrl } from "../auth/repo-url.js";
import { GITHUB_PLATFORM_NAME, suppliedCodePlatform, type CodePlatformHandle } from "./contract.js";

/**
 * The code platform of a repository (#1875): `code_platform.repositories` in config.yaml names it. No entry, or `github`, is the
 * built-in path (GitHubStore and `gh`). Any other name is a platform a plugin supplies; a name no loaded plugin supplies is
 * "missing", and the Foundry never falls back to GitHub for it. Imports only the contract, never plugins/load.ts.
 */

export type ProjectPlatform =
  | { kind: "github" }
  | { kind: "plugin"; name: string; handle: CodePlatformHandle }
  | { kind: "missing"; name: string; reason: string };
type Lookup = (name: string) => CodePlatformHandle | undefined;
type PlatformConfig = Pick<Config, "code_platform">;

/** The key of a repository: trimmed, lower case, without a trailing `.git`. */
function repoKey(repo: string): string {
  const k = repo.trim().toLowerCase();
  return k.endsWith(".git") ? k.slice(0, -4) : k;
}

/** The configured platform name of a repository; `github` when there is none. */
export function platformNameFor(config: PlatformConfig, repo: string | undefined): string {
  if (!repo) return GITHUB_PLATFORM_NAME;
  const key = repoKey(repo);
  const map = config.code_platform.repositories;
  return Object.hasOwn(map, key) ? (map[key] ?? GITHUB_PLATFORM_NAME) : GITHUB_PLATFORM_NAME;
}

export function missingPlatformText(name: string): string {
  return `the code platform "${name}" of this repository is not supplied by a loaded plugin (plugins load only in the server); the Foundry does not fall back to GitHub`;
}

export function projectPlatform(config: PlatformConfig, repo: string | undefined, lookup: Lookup = suppliedCodePlatform): ProjectPlatform {
  const name = platformNameFor(config, repo);
  if (name === GITHUB_PLATFORM_NAME) return { kind: "github" };
  const handle = lookup(name);
  return handle ? { kind: "plugin", name, handle } : { kind: "missing", name, reason: missingPlatformText(name) };
}

type PlatformHosts = Pick<Config, "code_platform_hosts">;

/** The host the admin listed for a plugin platform name (#2006); undefined for an unknown name or a value that is not text. */
export function platformHostByName(config: PlatformHosts, name: unknown): CodePlatformHost | undefined {
  if (typeof name !== "string") return undefined;
  return (config.code_platform_hosts ?? []).find((h) => h.platform === name);
}

/**
 * The listed host of the plugin platform a repository is mapped to (#2007); undefined for `github`, an unmapped repository
 * or a platform with no host. A run on such a repository signs in only with the owner's record on that host.
 */
export function platformHostOf(config: Partial<Pick<Config, "code_platform" | "code_platform_hosts">>, repo: string | undefined): CodePlatformHost | undefined {
  // a caller whose config has no platform settings (a partial one in a test) has no hosted repository
  if (!config.code_platform) return undefined;
  const name = platformNameFor({ code_platform: config.code_platform }, repo);
  return name === GITHUB_PLATFORM_NAME ? undefined : platformHostByName({ code_platform_hosts: config.code_platform_hosts ?? [] }, name);
}

/** Is this repository on a code platform host? */
export function onPlatformHost(config: Partial<Pick<Config, "code_platform" | "code_platform_hosts">>, repo: string | undefined): boolean {
  return platformHostOf(config, repo) !== undefined;
}

const CA_MAX =1024 * 1024;

/** Is this path a regular file of at most 1 MiB that holds a PEM certificate? Opened without following a link, never blocking. */
export function platformCaUsable(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > CA_MAX) return false;
    const buf = Buffer.alloc(CA_MAX + 1);
    let n = 0;
    for (;;) {
      const got = readSync(fd, buf, n, buf.length - n, null);
      if (got === 0) break;
      n += got;
      if (n > CA_MAX) return false;
    }
    const pem = buf.subarray(0, n).toString("utf8");
    if (!pem.includes("-----BEGIN CERTIFICATE-----")) return false;
    new X509Certificate(pem);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // nothing more to do
      }
    }
  }
}

/** The listed plugin platform host of a repository address (#2006); undefined for another host or an address that does not parse. */
export function platformHostForUrl(config: PlatformHosts, url: string): CodePlatformHost | undefined {
  const host = tryParseRepoUrl(url)?.host;
  if (host === undefined) return undefined;
  return (config.code_platform_hosts ?? []).find((h) => h.host === host);
}

/** Why a run on this repository may not start; undefined when its platform is usable. */
export function codePlatformRefused(config: PlatformConfig, repo: string | undefined, lookup?: Lookup): string | undefined {
  const p = projectPlatform(config, repo, lookup);
  return p.kind === "missing" ? p.reason : undefined;
}

/** The one log line of a run that uses a plugin platform; undefined otherwise. */
export function codePlatformLine(config: PlatformConfig, repo: string | undefined, lookup?: Lookup): string | undefined {
  const p = projectPlatform(config, repo, lookup);
  return p.kind === "plugin" ? `code platform "${p.name}" (plugin ${p.handle.plugin}): the server opens and merges pull requests, reads checks and reviews and posts comments through it for the story commands of shell steps; the CI run commands and the other pull request commands are refused` : undefined;
}

/** Repositories that name a platform no loaded plugin supplies, for the plugin problem lists. */
export function codePlatformProblems(config: PlatformConfig, lookup?: Lookup): { plugin: string; reason: string }[] {
  const out: { plugin: string; reason: string }[] = [];
  const map = config.code_platform.repositories;
  for (const repo of Object.keys(map).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const p = projectPlatform(config, repo, lookup);
    if (p.kind === "missing") out.push({ plugin: "config.yaml", reason: `code_platform.repositories.${repo}: no loaded plugin supplies the code platform "${p.name}"; runs on this repository fail` });
  }
  return out;
}
