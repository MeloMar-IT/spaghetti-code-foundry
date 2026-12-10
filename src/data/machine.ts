/**
 * What the Foundry asks this computer for the redo list (#1043): versions of fixed programs, whether someone is signed
 * in, whether a Keychain item is there, whether a login agent is loaded. It only reads, runs fixed programs with fixed
 * arguments, never reads a secret and never passes on what a program printed (only version numbers and yes/no).
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { AI_TOKEN_ACCOUNT, AI_TOKEN_SERVICE, envAiTokenVar } from "../auth/ai-token.js";
import { hasItem, KEYCHAIN_SERVICE } from "../credentials/keychain.js";
import "../credentials/secret-file.js"; // registers the encrypted file backend of keychain.ts
import { jobState } from "../ops/schedule.js";
import { macHost, type ServiceHost } from "../service.js";
import { claudeSignInState, createProbe, type Probe } from "../setup-check.js";
import { resolveClaudeBinAsync } from "../steps/claude.js";
import { resolveCodexBin } from "../steps/codex.js";
import { VERSION_TEXT, type RedoId } from "./redo-list.js";

export interface Machine {
  probe: Probe;
  host: ServiceHost;
  env: NodeJS.ProcessEnv;
  claudeBin?: string;
  codexBin?: string;
}

/** This computer. With FACTORY_NO_MACHINE_PROBE (tests) no program is run and no login agent is looked at. */
export function thisMachine(o: { claudeBin?: string; env?: NodeJS.ProcessEnv } = {}): Machine {
  const env = o.env ?? process.env;
  if (env.FACTORY_NO_MACHINE_PROBE) {
    const none = () => {
      throw new Error("not looked at");
    };
    return {
      probe: async () => ({ code: null, out: "", missing: true }),
      host: { platform: "linux", agentsDir: "/nonexistent", domain: "none", launchctl: none, writeFile: none, removeFile: none },
      env,
      claudeBin: "claude",
      codexBin: "codex",
    };
  }
  return { probe: createProbe(), host: macHost(), env, claudeBin: o.claudeBin };
}

const claudeBin = async (m: Machine) =>
  m.claudeBin ?? (await resolveClaudeBinAsync(async () => {
    const r = await m.probe("claude", ["--version"]);
    return r.code === 0 ? r.out : "";
  }));
const codexBin = (m: Machine) => m.codexBin ?? resolveCodexBin();

export interface Found {
  /** undefined: it could not be checked. */
  found: boolean | undefined;
  version?: string;
}

const COMMANDS: Partial<Record<RedoId, [string, string[]]>> = {
  node: ["node", ["--version"]],
  git: ["git", ["--version"]],
  gh: ["gh", ["--version"]],
  docker: ["docker", ["--version"]],
  xcode: ["xcodebuild", ["-version"]],
  "terminal-notifier": ["terminal-notifier", ["-version"]],
};

export const versionIn = (out: string): string | undefined => {
  const v = /(?<!\d)\d+(\.\d+)+/.exec(out)?.[0];
  return v && VERSION_TEXT.test(v) ? v : undefined;
};

const OS: Partial<Record<RedoId, string>> = { "simulator-ios": "iOS", "simulator-watchos": "watchOS", "simulator-tvos": "tvOS", "simulator-visionos": "visionOS" };

/** The installed simulator versions of one system, newest first. */
export function runtimeVersions(out: string, os: string): string[] {
  const versions = out.split("\n").flatMap((line) => {
    const m = /^(iOS|watchOS|tvOS|visionOS) (\d+(?:\.\d+)*) /.exec(line.trim());
    return m && m[1] === os && !/unavailable/i.test(line) && VERSION_TEXT.test(m[2]!) ? [m[2]!] : [];
  });
  return versions.sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
}

/** A tool. `want`: for a simulator, the version looked for (any installed version counts as found). */
export async function findTool(m: Machine, id: RedoId, want?: string): Promise<Found> {
  const os = OS[id];
  if (os) {
    const r = await m.probe("xcrun", ["simctl", "list", "runtimes"]);
    if (r.missing) return { found: false };
    if (r.code !== 0) return { found: undefined };
    const have = runtimeVersions(r.out, os);
    return have.length ? { found: true, version: want && have.includes(want) ? want : have[0] } : { found: false };
  }
  const command = id === "claude" ? ([await claudeBin(m), ["--version"]] as const) : id === "codex" ? ([codexBin(m), ["--version"]] as const) : COMMANDS[id];
  if (!command) return { found: undefined };
  const r = await m.probe(command[0], [...command[1]]);
  if (r.missing) return { found: false };
  if (r.code === null) return { found: undefined };
  return r.code === 0 ? { found: true, version: versionIn(r.out) } : { found: false };
}

const regularFile = (path: string) => {
  try {
    const st = statSync(path);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
};

/** The key id the stored credentials need, "" when there are none, undefined when the file cannot be read. */
export function credentialKeyId(home: string): string | undefined {
  try {
    const f = JSON.parse(readFileSync(join(home, "credentials.json"), "utf8")) as { keyId?: unknown; credentials?: unknown[] };
    return f.credentials?.length && typeof f.keyId === "string" && /^[0-9a-f-]{36}$/i.test(f.keyId) ? f.keyId : "";
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "" : undefined;
  }
}

function inKeychain(service: string, account: string): boolean | undefined {
  try {
    return hasItem(service, account);
  } catch {
    return undefined;
  }
}

export const hasAiToken = (m: Machine) => !!envAiTokenVar(m.env) || inKeychain(AI_TOKEN_SERVICE, AI_TOKEN_ACCOUNT);
/** The Keychain item itself, without the environment variables that win over it. */
export const hasStoredAiToken = () => inKeychain(AI_TOKEN_SERVICE, AI_TOKEN_ACCOUNT);

export function hasCredentialKey(home: string): boolean | undefined {
  const keyId = credentialKeyId(home);
  if (keyId === undefined) return undefined;
  return keyId ? inKeychain(KEYCHAIN_SERVICE, keyId) : false;
}

/** Whether the owner is signed in; only the exit code or the state is used. */
export async function signedIn(m: Machine, id: RedoId): Promise<boolean | undefined> {
  if (id === "github-sign-in") {
    const r = await m.probe("gh", ["auth", "status"]);
    return r.missing ? false : r.code === null ? undefined : r.code === 0;
  }
  if (id === "codex-sign-in") {
    const r = await m.probe(codexBin(m), ["login", "status"]);
    return r.missing ? false : r.code === null ? undefined : r.code === 0 && !/not logged in/i.test(r.out);
  }
  const state = await claudeSignInState({ probe: m.probe, claudeBin: await claudeBin(m) });
  return state === "unknown" ? undefined : state === "ok";
}

export const cliSignedIn = (home: string) => regularFile(join(home, "cli-session.json"));

export const agentName = (id: RedoId) => id.slice("agent-".length);

/** `undefined` when launchd could not be asked. */
export function agentLoaded(m: Machine, id: RedoId): boolean | undefined {
  const s = jobState(agentName(id), m.host);
  return s === "unknown" ? undefined : s === "loaded";
}
