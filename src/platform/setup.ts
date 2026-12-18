// The one place that knows which setup (operating system) this computer is and what the Foundry can do on it (#1232).
// A leaf module: it imports only `node:` modules, so every feature module can ask it without an import cycle.

export type SetupId = "macos" | "linux" | "windows" | "other";
export type PartId = "secrets" | "services" | "schedules" | "watchdog" | "sandbox" | "notifications" | "load" | "setup-check";
export type PartLevel = "full" | "partial" | "none";

export const PART_IDS: readonly PartId[] = ["secrets", "services", "schedules", "watchdog", "sandbox", "notifications", "load", "setup-check"];

export interface PartSupport {
  part: PartId;
  name: string;
  level: PartLevel;
  /** What it uses, or (level none) what to do instead. One line. */
  how: string;
  /** A part the server does not use here, because Docker does the work (in a container). */
  notNeeded?: boolean;
}

export function setupOf(p: NodeJS.Platform = process.platform): SetupId {
  if (p === "darwin") return "macos";
  if (p === "linux") return "linux";
  if (p === "win32") return "windows";
  return "other";
}

/** True when the server runs in a container: the image sets SCF_CONTAINER=1 (#1369). */
export function inContainer(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SCF_CONTAINER === "1";
}

export function setupName(id: SetupId): string {
  switch (id) {
    case "macos":
      return "macOS";
    case "linux":
      return "Linux";
    case "windows":
      return "Windows";
    case "other":
      return "this system";
    default: {
      const never: never = id;
      return never;
    }
  }
}

const NAMES: Record<PartId, string> = {
  secrets: "Secret store",
  services: "Service",
  schedules: "Schedules",
  watchdog: "Watchdog",
  sandbox: "Run sandbox",
  notifications: "Notifications",
  load: "Machine load",
  "setup-check": "Setup check",
};

type Row = readonly [PartLevel, string];

const MACOS: Record<PartId, Row> = {
  secrets: ["full", "macOS Keychain (`security`)"],
  services: ["full", "launchd login agent"],
  schedules: ["full", "launchd agents for the helpers"],
  watchdog: ["full", "restarts the server's launchd login agent"],
  sandbox: ["full", "`sandbox-exec` holds user and team runs"],
  notifications: ["full", "desktop notices (terminal-notifier or osascript), Slack, notify command"],
  load: ["full", "load, CPU, memory pressure, swap and thermal state"],
  "setup-check": ["full", "with macOS install hints"],
};

const OTHER: Record<PartId, Row> = {
  secrets: ["full", "encrypted file in the data folder; key from SCF_CREDENTIAL_KEY_FILE, a systemd credential or a Docker secret"],
  services: ["none", "run `scf serve` yourself and keep it running"],
  schedules: ["none", "run `scf <helper> run` from cron"],
  watchdog: ["none", "it can only restart a launchd login agent; restart the server with your service manager"],
  sandbox: ["none", "user and team runs are not started; an admin can allow user runs without it in Settings"],
  notifications: ["partial", "Slack and the notify command; no desktop notices"],
  load: ["partial", "load and CPU only; no memory pressure, swap or thermal state"],
  "setup-check": ["full", "with install links"],
};

// One part to a line, with a line between, so that the stories of each part change their own line only.
const LINUX: Record<PartId, Row> = {
  ...OTHER,

  services: ["full", "systemd user unit with linger (`scf service install`), as your own account, never root"],

  schedules: ["full", "systemd timers for the helpers"],

  watchdog: ["full", "restarts the server's systemd unit"],

  sandbox: ["partial", "`bubblewrap` holds users' and team runs (needs `apt install bubblewrap` and user namespaces; a team's run needs x64 or arm64)"],

  notifications: ["partial", "desktop notices with `notify-send` (libnotify) when the server runs in a desktop session; Slack and the notify command always"],

  load: ["full", "load, CPU, memory pressure (PSI), swap and thermal zones from /proc and /sys, with the limits of a container; a figure the machine cannot give is reported as not measured"],

  "setup-check": ["full", "with Linux install hints"],
};

export function partSupport(id: SetupId, part: PartId): PartSupport {
  const table = id === "macos" ? MACOS : id === "linux" ? LINUX : OTHER;
  const [level, how] = table[part];
  return { part, name: NAMES[part], level, how };
}

/** What differs when the server runs in a container (the Docker setup). */
const CONTAINER: Partial<Record<PartId, { level: PartLevel; how: string; notNeeded?: boolean }>> = {
  services: { level: "full", how: "Docker keeps the server running (`restart: unless-stopped` in compose.yaml)" },
  schedules: { level: "full", how: "the server runs the load governor, the daily digest and housekeeping itself" },
  watchdog: { level: "none", how: "Docker starts a server that stops again; one that hangs is not restarted", notNeeded: true },
  sandbox: { level: "none", how: "users' runs are held by run containers (`containers.runs: on`), not by `bubblewrap`", notNeeded: true },
};

export function setupParts(id: SetupId, container = false): PartSupport[] {
  return PART_IDS.map((p) => {
    const base = partSupport(id, p);
    const c = container ? CONTAINER[p] : undefined;
    return c ? { ...base, ...c } : base;
  });
}

export const partLevel = (p: NodeJS.Platform, part: PartId): PartLevel => partSupport(setupOf(p), part).level;

export const hasPart = (p: NodeJS.Platform, part: PartId): boolean => partLevel(p, part) !== "none";

/** A part this setup does not have. */
export class PartUnavailableError extends Error {
  readonly code = "part-unavailable";
  constructor(
    readonly setup: SetupId,
    readonly part: PartId,
    message?: string,
  ) {
    super(message ?? `${NAMES[part]} is not available on ${setupName(setup)}: ${partSupport(setup, part).how}`);
    this.name = "PartUnavailableError";
  }
}

/** Throws a PartUnavailableError when the setup of `p` does not have the part. */
export function requirePart(p: NodeJS.Platform, part: PartId, message?: string): void {
  if (!hasPart(p, part)) throw new PartUnavailableError(setupOf(p), part, message);
}
