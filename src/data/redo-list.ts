/**
 * The redo list (#1043): what a bundle cannot carry and the owner sets up again on the new computer. The export puts it
 * in the manifest, the import writes it to `redo-list.json`, and `scf doctor --new-machine` and the confirmation of the
 * import check it (machine-check.ts). The list comes out of a bundle, so it holds only ids of this table, yes/no and
 * version numbers: every name and command that is shown is written here.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const REDO_FILE = "redo-list.json";

export type RedoKind = "tool" | "sign-in" | "keychain" | "cli-session" | "agent" | "notifications";

export interface RedoDef {
  kind: RedoKind;
  name: string;
  /** What the owner does when it is missing. */
  how: string;
}

const tool = (name: string, how: string): RedoDef => ({ kind: "tool", name, how });
const agent = (job: string, how = `scf ${job} install`): RedoDef => ({ kind: "agent", name: `Login agent (LaunchAgent): ${job}`, how });
const simulator = (os: string): RedoDef => tool(`${os} simulator`, `In Xcode: Settings > Components, add the ${os} simulator`);

export const REDO_DEFS = {
  node: tool("Node.js", "Install Node.js: https://nodejs.org/en/download"),
  git: tool("Git", "Install Git: https://git-scm.com/downloads (on a Mac: xcode-select --install)"),
  gh: tool("GitHub CLI (gh)", "brew install gh"),
  claude: tool("Claude Code", "npm install -g @anthropic-ai/claude-code"),
  codex: tool("Codex", "npm install -g @openai/codex"),
  docker: tool("Docker", "Install Docker Desktop: https://docs.docker.com/get-docker/"),
  xcode: tool("Xcode", "Install Xcode from the App Store, then open it once"),
  "simulator-ios": simulator("iOS"),
  "simulator-watchos": simulator("watchOS"),
  "simulator-tvos": simulator("tvOS"),
  "simulator-visionos": simulator("visionOS"),
  "terminal-notifier": tool("terminal-notifier", "brew install terminal-notifier"),
  "github-sign-in": { kind: "sign-in", name: "GitHub sign-in", how: "Sign in yourself: gh auth login" },
  "claude-sign-in": { kind: "sign-in", name: "Claude Code sign-in", how: "Sign in yourself: type claude, then /login" },
  "codex-sign-in": { kind: "sign-in", name: "Codex sign-in", how: "Sign in yourself: codex login" },
  "ai-token": { kind: "keychain", name: "Keychain: the Claude token of the Foundry", how: "Set it yourself: scf auth set-token" },
  "credential-key": { kind: "keychain", name: "Keychain: the key of the stored credentials", how: "The key stayed on the old computer: remove the stored credentials and add them again" },
  "cli-session": { kind: "cli-session", name: "Command line sign-in", how: "Sign in yourself: scf login" },
  "agent-server": agent("server", "scf service install"),
  "agent-analyst": agent("analyst"),
  "agent-governor": agent("governor"),
  "agent-flaky": agent("flaky"),
  "agent-limits": agent("limits"),
  "agent-blockage": agent("blockage"),
  "agent-digest": agent("digest"),
  "agent-housekeeping": agent("housekeeping"),
  "agent-watchdog": agent("watchdog"),
  notifications: { kind: "notifications", name: "Notification permission", how: "System Settings > Notifications: allow terminal-notifier (or Script Editor)" },
} satisfies Record<string, RedoDef>;

export type RedoId = keyof typeof REDO_DEFS;

export const isRedoId = (v: unknown): v is RedoId => typeof v === "string" && Object.hasOwn(REDO_DEFS, v);

/**
 * Every item of kind `machine` in the catalogue, and what the owner sets up again for it (null: the Foundry makes it
 * again by itself). A test fails for a machine item that is not here.
 */
export const CATALOGUE_REDO: Readonly<Record<string, RedoId | null>> = {
  "cli-session.json": "cli-session",
  "codex-logins/*.json": "codex-sign-in",
  "import-pause.json": null,
  "redo-list.json": null,
  "install.json": null,
  "retired.json": null,
  "other-install.json": null,
  "handover.json": null,
  "heartbeat.json": null,
  "backup-state.json": null,
  "restart-guard.json": null,
  "restart-intent.json": null,
  "self-update.json": null,
  "self-update-channel.json": null,
  "self-update.json.claim-*": null,
  "self-update-stage": null,
  containers: null,
  "test-slot-waits": null,
  "memory-growth.json": null,
  "service.log": "agent-server",
  "linger-enabled-by-scf": null,
  services: null,
  ".migrated-from": null,
  "MOVED-TO-SPAGHETTI-CODE-FOUNDRY.txt": null,
  "digest/report.md": "agent-digest",
  "digest/digest.log": "agent-digest",
  governor: "agent-governor",
  watchdog: "agent-watchdog",
  housekeeping: "agent-housekeeping",
  "runs/*/workspace": null,
  "runs/*/home": null,
  "runs/*/sign-in": null,
  "archived-runs-archive/*/workspace": null,
  "archived-runs-archive/*/home": null,
  "archived-runs-archive/*/sign-in": null,
};

export interface RedoEntry {
  id: RedoId;
  /** The watchers do not start while it is missing. */
  required: boolean;
  /** The version on the old computer: numbers and dots only. */
  version?: string;
}

export const VERSION_TEXT = /^\d{1,9}(\.\d{1,9}){0,4}$/;

/** The entries of a list that this Foundry knows; anything else is dropped. Undefined when it is not a list. */
export function parseRedo(value: unknown): RedoEntry[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = new Map<RedoId, RedoEntry>();
  for (const raw of value) {
    const e = raw as { id?: unknown; required?: unknown; version?: unknown } | null;
    if (!e || !isRedoId(e.id)) continue;
    const version = typeof e.version === "string" && VERSION_TEXT.test(e.version) ? e.version : undefined;
    out.set(e.id, { id: e.id, required: e.required === true, ...(version ? { version } : {}) });
  }
  return [...out.values()];
}

export function redoLine(e: RedoEntry): string {
  const def = REDO_DEFS[e.id];
  return `${def.name}${e.version ? ` ${e.version}` : ""}${e.required ? "" : " (optional)"}`;
}

export function writeRedoList(home: string, items: RedoEntry[]): void {
  writeFileSync(join(home, REDO_FILE), `${JSON.stringify({ version: 1, items }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
}

/** The list of the import: `none` when there is no file, `unreadable` when there is one that cannot be used. */
export function readRedoList(home: string): RedoEntry[] | "none" | "unreadable" {
  let text: string;
  try {
    text = readFileSync(join(home, REDO_FILE), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "none" : "unreadable";
  }
  try {
    return parseRedo((JSON.parse(text) as { items?: unknown }).items) ?? "unreadable";
  } catch {
    return "unreadable";
  }
}
