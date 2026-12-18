// The Linux setup, parts "load" and "notifications" (#1242). The load readings are in linux-sample.ts.
import { sendDesktop } from "../notify.js";
import type { Platform } from "./index.js";
import { linuxSample } from "./linux-sample.js";

export { linuxSample };

export const linuxLoad = (root = "/"): Platform["load"] => ({ sample: () => linuxSample(root) });

/** Desktop notices through `notify-send` when there is a desktop session; false (no error) when there is none. Slack and the notify command do not depend on it. */
export const linuxNotifications = (): Platform["notifications"] => ({
  desktop: (n) => sendDesktop(n, undefined, "linux"),
  clickThrough: () => false,
});
