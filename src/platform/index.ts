// The platform layer (#1232): one interface for everything that depends on the operating system. The macOS
// implementation wraps the existing modules (they stay in their files); every other setup answers with a
// PartUnavailableError for a part it does not have. Only this file imports the feature modules; they import
// `./setup.js` for the questions "which setup" and "can it do this".
import { authLockHeld, withAuthLock } from "../auth/store.js";
import { addItem, deleteItem, findItem, hasItem } from "../credentials/keychain.js";
import { fileAdd, fileFind, fileHas, fileRemove } from "../credentials/secret-file.js";
import { sandboxAvailable } from "../engine/os-sandbox.js";
import { clickThrough, sendDesktop, type Notice } from "../notify.js";
import { sample, type Sample } from "../ops/governor.js";
import { installJob, jobState, uninstallJob, type Job, type JobState } from "../ops/schedule.js";
import { agentPid, restartAgent } from "../ops/watchdog.js";
import { installService, macHost, serviceStatus, uninstallService, type ServiceHost } from "../service.js";
import { setupCheck, type SetupCheckOptions, type SetupReport } from "../setup-check.js";
import { linuxLoad, linuxNotifications } from "./linux-load.js";
import { linuxSandbox } from "./linux-sandbox.js";
import { linuxSchedules, linuxServices, linuxWatchdog } from "./linux-services.js";
import { PartUnavailableError, requirePart, setupOf, setupName, setupParts, type PartSupport, type SetupId } from "./setup.js";

export * from "./setup.js";

export interface Platform {
  setup: SetupId;
  name: string;
  parts(): PartSupport[];
  secrets: {
    has(service: string, account: string): boolean;
    find(service: string, account: string): string | undefined;
    add(service: string, account: string, value: string): void;
    remove(service: string, account: string): boolean;
  };
  services: {
    install(o: { cliPath: string; port: number; repo: string }): string;
    uninstall(): string;
    status(): string;
  };
  schedules: {
    install(job: Job, cliPath: string): string;
    uninstall(name: string): string;
    state(name: string): JobState;
  };
  watchdog: { serverPid(): number | undefined; restartServer(): void };
  sandbox: { available(): boolean };
  notifications: { desktop(n: Notice): Promise<boolean>; clickThrough(): boolean };
  load: { sample(): Sample };
  setupCheck(o?: SetupCheckOptions): Promise<SetupReport>;
}

const NODE_PLATFORM: Record<Exclude<SetupId, "macos">, NodeJS.Platform> = { linux: "linux", windows: "win32", other: "freebsd" };

export function macosPlatform(host: ServiceHost = macHost()): Platform {
  return {
    setup: "macos",
    name: setupName("macos"),
    parts: () => setupParts("macos"),
    secrets: { has: hasItem, find: findItem, add: addItem, remove: deleteItem },
    services: {
      install: (o) => installService(o, host),
      uninstall: () => uninstallService(host),
      status: () => serviceStatus(host),
    },
    schedules: {
      install: (job, cliPath) => installJob(job, cliPath, host),
      uninstall: (name) => {
        requirePart(host.platform, "schedules");
        return uninstallJob(name, host);
      },
      state: (name) => {
        requirePart(host.platform, "schedules");
        return jobState(name, host);
      },
    },
    watchdog: { serverPid: () => agentPid(host), restartServer: () => restartAgent(host) },
    sandbox: { available: sandboxAvailable },
    notifications: { desktop: (n) => sendDesktop(n), clickThrough },
    load: { sample: () => sample() },
    setupCheck: (o) => setupCheck({ platform: "darwin", ...o }),
  };
}

/** Runs `fn` with the auth lock: directly when this process holds it already (the lock is not re-entrant). */
const lockedHere = <T>(fn: () => T): T => (authLockHeld() ? fn() : withAuthLock(fn));

export function otherPlatform(setup: Exclude<SetupId, "macos">): Platform {
  const none = (part: Parameters<typeof requirePart>[1]) => (): never => {
    throw new PartUnavailableError(setup, part);
  };
  return {
    setup,
    name: setupName(setup),
    parts: () => setupParts(setup),
    secrets: {
      has: fileHas,
      find: (service, account) => fileFind(service, account),
      add: (service, account, value) => lockedHere(() => fileAdd(service, account, value)),
      remove: (service, account) => lockedHere(() => fileRemove(service, account)),
    },
    services: { install: none("services"), uninstall: none("services"), status: none("services") },
    schedules: { install: none("schedules"), uninstall: none("schedules"), state: none("schedules") },
    watchdog: { serverPid: none("watchdog"), restartServer: none("watchdog") },
    sandbox: { available: () => false },
    notifications: { desktop: () => Promise.reject(new PartUnavailableError(setup, "notifications")), clickThrough: () => false },
    load: { sample: () => sample({ macProbes: false }) },
    setupCheck: (o) => setupCheck({ platform: NODE_PLATFORM[setup], ...o }),
  };
}

/** The Linux setup (#1231): systemd for the services and schedules, bubblewrap for users' runs, /proc for the load. */
export function linuxPlatform(): Platform {
  return {
    ...otherPlatform("linux"),
    services: linuxServices(),
    schedules: linuxSchedules(),
    watchdog: linuxWatchdog(),
    sandbox: linuxSandbox(),
    notifications: linuxNotifications(),
    load: linuxLoad(),
  };
}

export function platformFor(p: NodeJS.Platform = process.platform, host?: ServiceHost): Platform {
  const id = setupOf(p);
  return id === "macos" ? macosPlatform(host) : id === "linux" ? linuxPlatform() : otherPlatform(id);
}

export const currentPlatform = (): Platform => platformFor(process.platform);
