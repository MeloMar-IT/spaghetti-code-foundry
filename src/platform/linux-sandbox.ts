// The Linux setup, part "sandbox" (#1236): bubblewrap holds a user's run. Not built yet: the sandbox is never available.
import type { Platform } from "./index.js";

export const linuxSandbox = (): Platform["sandbox"] => ({ available: () => false });
