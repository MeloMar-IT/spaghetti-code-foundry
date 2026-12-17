// The Linux setup, part "services", "schedules" and "watchdog" (#1235): systemd. Not built yet: each answers that the part is missing.
import { PartUnavailableError } from "./setup.js";
import type { Platform } from "./index.js";

const none = (part: "services" | "schedules" | "watchdog") => (): never => {
  throw new PartUnavailableError("linux", part);
};

export const linuxServices = (): Platform["services"] => ({ install: none("services"), uninstall: none("services"), status: none("services") });
export const linuxSchedules = (): Platform["schedules"] => ({ install: none("schedules"), uninstall: none("schedules"), state: none("schedules") });
export const linuxWatchdog = (): Platform["watchdog"] => ({ serverPid: none("watchdog"), restartServer: none("watchdog") });
