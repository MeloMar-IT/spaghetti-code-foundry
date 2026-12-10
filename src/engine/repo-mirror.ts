import { createHash } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { RepoAccess } from "../auth/repos.js";
import { factoryHome } from "../home.js";
import { explicitHome } from "../home-migrate.js";

/**
 * The local mirror of a GitHub repository that `tools/repo-mirror` keeps (#1325). One mirror per repository, per run owner and
 * per credential: a run only reads a mirror that its own credential filled, so it never gets code it could not fetch itself.
 */
export type MirrorAccess = Extract<RepoAccess, { kind: "token" | "app" | "key" }>;

/** 32 hex characters: SHA-256 of the owner and the credential identity (the token, the App installation id or the key). Never the token itself. */
export function mirrorIdentity(owner: string, access: MirrorAccess): string {
  const part = access.kind === "token" ? access.token : access.kind === "app" ? access.installationId : access.key;
  return createHash("sha256").update(`scf-mirror-v1\0${owner}\0${access.kind}\0${part}`).digest("hex").slice(0, 32);
}

/** The lowercase owner and name of a GitHub repository, or undefined (a local project, a path, an odd name). Same rule as tools/repo-mirror-names.mjs. */
export function mirrorRepoParts(githubRepo: string): [owner: string, name: string] | undefined {
  const m = /^([a-z0-9][a-z0-9-]*)\/([a-z0-9_-][a-z0-9_.-]*)$/.exec(githubRepo.toLowerCase());
  if (!m) return undefined;
  const name = m[2] ?? "";
  return name === ".." || name.endsWith(".git") ? undefined : [m[1] ?? "", name];
}

/** `<data>/mirrors/<owner>/<name>/<id>`: the folder of one mirror (it holds `repo.git`). Undefined for a name or id that is not valid. */
export function mirrorDir(githubRepo: string, id: string, home: string = explicitHome() ?? factoryHome()): string | undefined {
  const parts = mirrorRepoParts(githubRepo);
  if (!parts || !/^[0-9a-f]{32}$/.test(id)) return undefined;
  return join(home, "mirrors", parts[0], parts[1], id);
}

export interface StepMirror {
  id: string;
  dir: string;
}

/**
 * The mirror a shell step may use, made (mode 0700) by the server because a sandboxed step may write only inside it.
 * Nothing for a step with no stored credential (no access, the server's own access), a local project, a team's run
 * or a step in a container: those keep the old clone.
 */
export function stepMirror(o: { owner?: string; githubRepo?: string; access?: RepoAccess; held: boolean; contained: boolean; home?: string }): StepMirror | undefined {
  const { owner, access } = o;
  if (!owner || !access || o.held || o.contained || !o.githubRepo) return undefined;
  if (access.kind !== "token" && access.kind !== "app" && access.kind !== "key") return undefined;
  const id = mirrorIdentity(owner, access);
  const dir = mirrorDir(o.githubRepo, id, o.home);
  if (!dir) return undefined;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  } catch {
    return undefined; // the data folder cannot be used: the step clones as before
  }
  return { id, dir };
}
