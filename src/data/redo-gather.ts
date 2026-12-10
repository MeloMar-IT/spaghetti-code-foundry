/**
 * Makes the redo list (#1043) of an install: from the catalogue's machine items, from what the data folder says the
 * install uses (GitHub, stored credentials, Docker, Xcode) and from what is set up on this computer. Only reads.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { partLevel } from "../platform/setup.js";
import { OLD_SERVICE_LABEL } from "../service.js";
import { labelOf } from "../ops/schedule.js";
import { agentName, cliSignedIn, credentialKeyId, findTool, hasStoredAiToken, signedIn, type Machine } from "./machine.js";
import { REDO_DEFS, type RedoEntry, type RedoId } from "./redo-list.js";
import { compareCodeUnits } from "../code-unit-order.js";

type Need = "required" | "optional" | undefined;

export interface InstallUses {
  github: boolean;
  credentials: boolean;
  docker: Need;
  xcode: Need;
  codex: boolean;
  macosNotices: boolean;
}

const MAX_TEXT = 4 * 1024 * 1024;
const MAX_FOLDERS = 500;

function textOf(path: string): string {
  try {
    return statSync(path).size > MAX_TEXT ? "" : readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function names(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

const XCODE_COMMAND = /\b(xcodebuild|xcrun)\b/;
const DOCKER_COMMAND = /\bdocker (run|compose|build|exec|pull)\b|\bdocker-compose (up|run|build)\b|\bdocker_image["']?\s*:\s*["']?[\w./]/;

const stronger = (a: Need, b: Need): Need => (a === "required" || b === "required" ? "required" : (a ?? b));

/** The checkouts the data folder knows: local repositories and the workspaces of runs. */
function checkouts(home: string, repos: string): string[] {
  const found: string[] = [];
  try {
    for (const r of (JSON.parse(repos) as { repos: { url?: unknown }[] }).repos) {
      if (typeof r.url === "string" && isAbsolute(r.url)) found.push(r.url);
    }
  } catch {
    // no repositories
  }
  const runRoots = [join(home, "runs"), ...names(join(home, "workspaces")).map((w) => join(home, "workspaces", w, "runs"))];
  for (const root of runRoots) {
    for (const run of names(root).sort(compareCodeUnits).reverse()) {
      if (found.length >= MAX_FOLDERS) return found;
      const ws = join(root, run, "workspace");
      if (existsSync(ws)) found.push(ws);
    }
  }
  return found;
}

export function installUses(home: string): InstallUses {
  const config = textOf(join(home, "config.yaml"));
  const repos = textOf(join(home, "repos.json"));
  const watchers = textOf(join(home, "repo-watchers.json"));
  const flows = names(join(home, "flows")).map((f) => textOf(join(home, "flows", f)));
  const settings = [config, repos, watchers, ...flows];
  let docker: Need = settings.some((t) => DOCKER_COMMAND.test(t)) ? "required" : undefined;
  let xcode: Need = settings.some((t) => XCODE_COMMAND.test(t)) ? "required" : undefined;
  for (const folder of checkouts(home, repos)) {
    const top = [...names(folder), ...names(join(folder, "ios"))];
    // a Dockerfile or a Swift package does not say that the Foundry runs them: listed, but nothing waits for them
    if (top.some((n) => /^(Dockerfile|(docker-)?compose\.ya?ml)$/.test(n))) docker = stronger(docker, "optional");
    if (top.some((n) => /\.(xcodeproj|xcworkspace)$/.test(n))) xcode = "required";
    else if (top.includes("Package.swift")) xcode = stronger(xcode, "optional");
  }
  const hasCredentials = credentialKeyId(home) !== "";
  return {
    github: /github\.com/.test(repos) || /github_repo/.test(config) || /"github_repo"/.test(watchers),
    credentials: hasCredentials,
    docker,
    xcode,
    codex: names(join(home, "codex-logins")).some((n) => n.endsWith(".json")),
    macosNotices: !/macos:(?<=^\s+macos:)\s*false\b/m.test(config),
  };
}

/** What the data alone asks for: for a bundle made before the redo list. */
export function listFromData(home: string): RedoEntry[] {
  const uses = installUses(home);
  const ids: [RedoId, Need][] = [
    ["node", "required"],
    ["git", "required"],
    ["claude", "required"],
    ["claude-sign-in", "required"],
    ["gh", uses.github ? "required" : undefined],
    ["github-sign-in", uses.github ? "required" : undefined],
    ["codex", uses.codex ? "required" : undefined],
    ["codex-sign-in", uses.codex ? "required" : undefined],
    ["docker", uses.docker],
    ["xcode", uses.xcode],
    ["credential-key", uses.credentials ? "required" : undefined],
    ["agent-server", "optional"],
    ["cli-session", "optional"],
  ];
  return ids.flatMap(([id, need]) => (need ? [{ id, required: need === "required" }] : []));
}

const SIMULATORS: RedoId[] = ["simulator-ios", "simulator-watchos", "simulator-tvos", "simulator-visionos"];

/** The redo list of this install on this computer. */
export async function gatherRedoList(home: string, m: Machine): Promise<RedoEntry[]> {
  const uses = installUses(home);
  const out: RedoEntry[] = [];
  const add = (id: RedoId, need: Need, version?: string) => {
    if (need) out.push({ id, required: need === "required", ...(version ? { version } : {}) });
  };
  const addTool = async (id: RedoId, need: Need) => {
    if (need) add(id, need, (await findTool(m, id)).version);
  };

  await addTool("node", "required");
  await addTool("git", "required");

  const gh = await findTool(m, "gh");
  add("gh", uses.github ? "required" : gh.found ? "optional" : undefined, gh.version);
  if (uses.github) add("github-sign-in", "required");
  else if (gh.found && (await signedIn(m, "github-sign-in"))) add("github-sign-in", "optional");

  const claude = await findTool(m, "claude");
  if (claude.found !== false) {
    add("claude", "required", claude.version);
    if ((await signedIn(m, "claude-sign-in")) !== false) add("claude-sign-in", "required");
  }

  const codex = await findTool(m, "codex");
  const codexSignedIn = codex.found ? await signedIn(m, "codex-sign-in") : false;
  const usesCodex = uses.codex || codexSignedIn === true;
  add("codex", usesCodex ? "required" : codex.found ? "optional" : undefined, codex.version);
  if (usesCodex) add("codex-sign-in", "required");

  await addTool("docker", uses.docker);
  await addTool("xcode", uses.xcode);
  if (uses.xcode) {
    for (const id of SIMULATORS) {
      const sim = await findTool(m, id);
      if (sim.found) add(id, uses.xcode, sim.version);
    }
  }

  if (hasStoredAiToken()) add("ai-token", "required");
  if (uses.credentials) add("credential-key", "required");
  if (cliSignedIn(home)) add("cli-session", "optional");

  for (const id of Object.keys(REDO_DEFS).filter((k): k is RedoId => REDO_DEFS[k as RedoId].kind === "agent")) {
    const labels = [labelOf(agentName(id)), ...(id === "agent-server" ? [OLD_SERVICE_LABEL] : [])];
    if (labels.some((l) => existsSync(join(m.host.agentsDir, `${l}.plist`)))) add(id, "optional");
  }

  if (uses.macosNotices && partLevel(m.host.platform, "notifications") === "full") {
    add("notifications", "optional");
    const notifier = await findTool(m, "terminal-notifier");
    if (notifier.found) add("terminal-notifier", "optional", notifier.version);
  }
  return out;
}
