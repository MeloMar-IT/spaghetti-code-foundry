// The Linux setup, parts "load" and "notifications" (#1242). Not built yet: load and CPU only, no desktop notices.
import { PartUnavailableError } from "./setup.js";
import { sample } from "../ops/governor.js";
import type { Platform } from "./index.js";

export const linuxLoad = (): Platform["load"] => ({ sample: () => sample({ macProbes: false }) });
export const linuxNotifications = (): Platform["notifications"] => ({
  desktop: () => Promise.reject(new PartUnavailableError("linux", "notifications")),
  clickThrough: () => false,
});
