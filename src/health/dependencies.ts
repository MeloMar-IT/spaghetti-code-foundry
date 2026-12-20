// Health of what runs depend on: the run container service, Docker, the AI and GitHub sign-ins and the disk (#1598).
// No model is called. Every check is injected, so tests use fakes. Only the container service and Docker hold the queue.
import { aiTokenSource } from "../auth/ai-token.js";
import { containerRequest } from "../containers/client.js";
import { containerTarget, type ContainerResponse } from "../containers/requests.js";
import { gbText, underGb, type FreeSpace } from "../disk.js";
import { SIGN_IN_STEPS } from "../errors.js";
import { claudeSignInState, codexSignInState, createProbe, type Probe, type ProbeResult } from "../setup-check.js";

export type DependencyId = "container-service" | "docker" | "claude-sign-in" | "codex-sign-in" | "gh-sign-in" | "disk";
export type DependencyState = "ok" | "down" | "unknown";
export interface DependencyEntry {
  id: DependencyId;
  name: string;
  state: DependencyState;
  reason: string;
  fix?: string;
}
export interface DependencyReport {
  checkedAt: string;
  entries: DependencyEntry[];
}
/** One look at the disk of the data folder. `unknown`: it could not be read or the check is off. */
export interface DiskState {
  state: DependencyState;
  reason: string;
}
type SignIn = "ok" | "signed-out" | "unknown";
export interface DependencyChecks {
  containersOn: () => boolean;
  /** A `status` request to the container service; rejects when it cannot be reached or `signal` is aborted. */
  askContainers: (signal?: AbortSignal) => Promise<ContainerResponse>;
  claudeSignIn?: () => Promise<SignIn>;
  codexSignIn?: () => Promise<SignIn>;
  ghSignIn?: () => Promise<ProbeResult>;
  disk?: () => DiskState;
  platform?: NodeJS.Platform;
  now?: () => Date;
}

/** A run id no real run has: the service answers `absent` for it. */
export const HEALTH_RUN_ID = "scf-health-check";
/** Longer than the 30 s the service gives its own Docker lookup, so a slow Docker is not read as a stopped service. */
export const CONTAINERS_CHECK_TIMEOUT_MS = 35_000;
/** How long a server start waits for the first answer; the request goes on, and new runs wait for it. */
export const CONTAINERS_START_WAIT_MS = 3000;
/** An answer of the container service older than this is asked again before a new run starts. */
export const CONTAINERS_CACHE_MS = 10_000;
const CLI_CHECK_TIMEOUT_MS = 5000;

const NAMES: Record<DependencyId, string> = {
  "container-service": "Run container service",
  docker: "Docker",
  "claude-sign-in": "Claude Code sign-in",
  "codex-sign-in": "Codex sign-in",
  "gh-sign-in": "GitHub sign-in (gh)",
  disk: "Disk space",
};

const entry = (id: DependencyId, state: DependencyState, reason: string, fix?: string): DependencyEntry => ({ id, name: NAMES[id], state, reason, ...(fix ? { fix } : {}) });
const firstLine = (s: string): string => (s.split("\n")[0] ?? "").trim().slice(0, 160);
const message = (e: unknown): string => firstLine(e instanceof Error ? e.message : String(e));

export function diskState(freeSpace: FreeSpace | undefined, dir: string, minGb: number): DiskState {
  if (minGb <= 0) return { state: "unknown", reason: "the free space check is off (limits.min_free_gb: 0)" };
  const d = freeSpace?.(dir);
  if (!d) return { state: "unknown", reason: "the free space of the disk of the data folder is not known" };
  return underGb(d, minGb)
    ? { state: "down", reason: `only ${gbText(d.freeBytes)} are free on the disk of the data folder, under the limit of ${minGb} GB (limits.min_free_gb)` }
    : { state: "ok", reason: "there is enough free space" };
}

function dockerFix(platform: NodeJS.Platform): string | undefined {
  if (platform === "darwin") return "open -a Docker";
  return platform === "linux" ? "sudo systemctl start docker" : undefined;
}

function isOn(c: Pick<DependencyChecks, "containersOn">): boolean {
  try {
    return c.containersOn();
  } catch {
    return false;
  }
}

/** The container service and Docker, from one `status` request. Nothing while run containers are off. */
export async function containerEntries(c: Pick<DependencyChecks, "containersOn" | "askContainers" | "platform">, signal?: AbortSignal): Promise<DependencyEntry[]> {
  if (!isOn(c)) return [];
  let answer: ContainerResponse;
  try {
    answer = await c.askContainers(signal);
  } catch (e) {
    // a transport failure is "down", not "unknown": without the service no run can start
    return [
      entry("container-service", "down", `the run container service is not running (${message(e)})`, "scf containers install"),
      entry("docker", "unknown", "the state of Docker is not known: the run container service does not answer"),
    ];
  }
  const service = entry("container-service", "ok", "the run container service answers");
  if (answer.ok) return [service, entry("docker", "ok", "Docker answers the run container service")];
  if (/^docker failed\b/.test(answer.error)) return [service, entry("docker", "down", "Docker does not answer the run container service", dockerFix(c.platform ?? process.platform))];
  return [service, entry("docker", "unknown", `the state of Docker is not known: ${firstLine(answer.error)}`)];
}

/** Why the container service or Docker holds new runs; undefined when neither is down. */
export function containersDownReason(entries: readonly DependencyEntry[]): string | undefined {
  return entries.find((e) => (e.id === "container-service" || e.id === "docker") && e.state === "down")?.reason;
}

async function guarded(id: DependencyId, check: (() => DependencyEntry | Promise<DependencyEntry>) | undefined): Promise<DependencyEntry> {
  if (!check) return entry(id, "unknown", "not checked here");
  try {
    return await check();
  } catch (e) {
    return entry(id, "unknown", `the check failed: ${message(e)}`);
  }
}

function signInEntry(id: DependencyId, tool: string, state: SignIn, fix: string): DependencyEntry {
  if (state === "ok") return entry(id, "ok", `${tool} is signed in`);
  return state === "signed-out" ? entry(id, "down", `${tool} is not signed in`, fix) : entry(id, "unknown", `it could not be checked whether ${tool} is signed in`);
}

function ghEntry(r: ProbeResult): DependencyEntry {
  if (r.missing) return entry("gh-sign-in", "down", "gh is not on this computer");
  if (r.code === null) return entry("gh-sign-in", "unknown", "gh did not answer");
  return r.code === 0 ? entry("gh-sign-in", "ok", "gh is signed in") : entry("gh-sign-in", "down", "gh is not signed in", "gh auth login");
}

/** Every entry but those of the container service. */
function otherEntries(c: DependencyChecks): Promise<DependencyEntry[]> {
  const { claudeSignIn, codexSignIn, ghSignIn, disk } = c;
  return Promise.all([
    guarded("claude-sign-in", claudeSignIn && (async () => signInEntry("claude-sign-in", "Claude Code", await claudeSignIn(), SIGN_IN_STEPS))),
    guarded("codex-sign-in", codexSignIn && (async () => signInEntry("codex-sign-in", "Codex", await codexSignIn(), "codex login"))),
    guarded("gh-sign-in", ghSignIn && (async () => ghEntry(await ghSignIn()))),
    guarded("disk", disk && (() => {
      const d = disk();
      return entry("disk", d.state, d.reason);
    })),
  ]);
}

const stamp = (c: DependencyChecks): string => (c.now?.() ?? new Date()).toISOString();

/** Runs every check at the same time. Never rejects. */
export async function dependencyReport(c: DependencyChecks): Promise<DependencyReport> {
  const [containers, others] = await Promise.all([containerEntries(c), otherEntries(c)]);
  return { checkedAt: stamp(c), entries: [...containers, ...others] };
}

/**
 * The cached health. Only `askContainers` writes the answer of the container service, and only one request is out at a
 * time, so an older answer never replaces a newer one, also when a full report runs beside it.
 */
export class DependencyHealth {
  private containers: DependencyEntry[] = [];
  private others: DependencyEntry[] = [];
  /** When the container service was last asked with an outcome; unset while run containers are off. */
  private askedAt?: number;
  private checkedAt?: string;
  private why?: string;
  private askingContainers?: Promise<void>;
  private refreshing?: Promise<DependencyReport>;
  private readonly states = new Map<DependencyId, DependencyState>();
  private readonly closing = new AbortController();

  constructor(
    private readonly o: {
      checks: DependencyChecks;
      onChange?: (why: string | undefined) => void;
      /** What a check found, after every check. */
      onChecked?: (entries: readonly DependencyEntry[]) => void;
      log?: (line: string) => void;
      cacheMs?: number;
    },
  ) {}

  private time(): number {
    return (this.o.checks.now?.() ?? new Date()).getTime();
  }

  /** Why new runs wait, from the cache. Never blocks. */
  containersDown(): string | undefined {
    return isOn(this.o.checks) ? this.why : undefined;
  }

  /** Run containers are on and the last answer said that both the container service and Docker are ok. */
  containersUp(): boolean {
    const ok = (id: DependencyId) => this.containers.some((e) => e.id === id && e.state === "ok");
    return isOn(this.o.checks) && ok("container-service") && ok("docker");
  }

  /** The reason is Docker: the container service itself answers. */
  dockerDown(): boolean {
    return !!this.containersDown() && this.containers.some((e) => e.id === "docker" && e.state === "down");
  }

  /** Run containers are on and the cached answer is missing or too old to start a run on. */
  containersStale(): boolean {
    if (!isOn(this.o.checks)) return false;
    return this.askedAt === undefined || this.time() - this.askedAt >= (this.o.cacheMs ?? CONTAINERS_CACHE_MS);
  }

  /** What the last checks found; empty before the first one. */
  entries(): DependencyEntry[] {
    return [...this.containers, ...this.others];
  }

  last(): DependencyReport | undefined {
    return this.checkedAt ? { checkedAt: this.checkedAt, entries: this.entries() } : undefined;
  }

  /** Asks only the container service. Never rejects. */
  refreshContainers(): Promise<void> {
    this.askingContainers ??= this.askContainers().finally(() => {
      this.askingContainers = undefined;
    });
    return this.askingContainers;
  }

  /** Waits for the container service, but no longer than `maxMs`; the request itself goes on. Never rejects. */
  async waitForContainers(maxMs: number = CONTAINERS_START_WAIT_MS): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, maxMs);
    });
    await Promise.race([this.refreshContainers(), limit]);
    clearTimeout(timer);
  }

  /** Ends a request that is out. Nothing is written or told after this. */
  close(): void {
    this.closing.abort();
  }

  private async askContainers(): Promise<void> {
    try {
      const found = await containerEntries(this.o.checks, this.closing.signal);
      if (this.closing.signal.aborted) return;
      // the hold is set before anything that can fail (the log, the listener)
      const why = containersDownReason(found);
      const changed = why !== this.why;
      this.containers = found;
      this.why = why;
      this.askedAt = found.length ? this.time() : undefined;
      this.say(found);
      try {
        if (changed) this.o.onChange?.(why);
      } catch {
        // a failing listener: the queue looks again at its next change
      }
      this.checked(found);
    } catch {
      // the next check asks again
    }
  }

  private checked(found: readonly DependencyEntry[]): void {
    try {
      this.o.onChecked?.(found);
    } catch {
      // the listener looks again at the next check
    }
  }

  /** The full report; one at a time. Never rejects. */
  refresh(): Promise<DependencyReport> {
    this.refreshing ??= this.full().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  private async full(): Promise<DependencyReport> {
    const [others] = await Promise.all([otherEntries(this.o.checks), this.refreshContainers()]);
    this.others = others;
    this.checkedAt = stamp(this.o.checks);
    this.say(others);
    // the container entries were told by refreshContainers
    this.checked(others);
    return { checkedAt: this.checkedAt, entries: [...this.containers, ...others] };
  }

  /** One line for each entry that went down or came back. */
  private say(entries: readonly DependencyEntry[]): void {
    for (const e of entries) {
      const before = this.states.get(e.id);
      this.states.set(e.id, e.state);
      if (e.state === before) continue;
      if (e.state === "down") this.line(`✘ ${e.name}: ${e.reason}${e.fix ? ` — run: ${e.fix}` : ""}`);
      else if (e.state === "ok" && before === "down") this.line(`✔ ${e.name}: ok again`);
    }
  }

  private line(text: string): void {
    try {
      this.o.log?.(text);
    } catch {
      // a lost log line changes nothing about the health
    }
  }
}

/** The real checks of the server. FACTORY_NO_DEPENDENCY_PROBE turns off the programs it would start (tests). */
export function serverDependencyChecks(o: { home: string; env: NodeJS.ProcessEnv; containersOn: () => boolean; disk?: () => DiskState; claudeBin?: string; probe?: Probe }): DependencyChecks {
  const probe = o.probe ?? (o.env.FACTORY_NO_DEPENDENCY_PROBE ? undefined : createProbe(undefined, { timeoutMs: CLI_CHECK_TIMEOUT_MS }));
  return {
    containersOn: o.containersOn,
    askContainers: async (signal) => containerRequest(containerTarget(o.home, o.env), { op: "status", runId: HEALTH_RUN_ID }, { timeoutMs: CONTAINERS_CHECK_TIMEOUT_MS, ...(signal ? { signal } : {}) }),
    disk: o.disk,
    ...(probe
      ? {
          claudeSignIn: async () => (aiTokenSource().source !== "none" ? "ok" : claudeSignInState({ probe, claudeBin: o.claudeBin })),
          codexSignIn: () => codexSignInState({ probe }),
          ghSignIn: () => probe("gh", ["auth", "status"]),
        }
      : {}),
  };
}
