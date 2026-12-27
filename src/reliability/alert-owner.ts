// The ownership of an urgent alert's delivery (#1913): one server at a time sends and finalizes it.
import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { acquireLock, lockHolder, releaseLock } from "../home-migrate.js";

/** One lock folder for each alert that is being delivered, next to the record. */
export const deliveryDir = (file: string): string => file.replace(/\.json$/, ".sending");
/** The delivery locks this process holds. */
const claimed = new Set<string>();

/**
 * Takes the ownership of the delivery of one alert: only its owner counts attempts, records channels and finalizes it. The lock
 * holds the owner's pid and has no time limit, so a slow or paused owner stays the owner; only a process that is gone is taken
 * over. Answers the release function; undefined when someone else owns it; "error" when the lock cannot be made.
 */
export function claimDelivery(file: string, key: string): (() => void) | "error" | undefined {
  const lock = join(deliveryDir(file), createHash("sha256").update(key).digest("hex").slice(0, 32));
  if (claimed.has(lock)) return undefined;
  try {
    mkdirSync(dirname(lock), { recursive: true });
    // this process does not hold it, so a lock with this pid is left from an earlier process that had the same one
    if (lockHolder(lock) === process.pid) rmSync(lock, { recursive: true, force: true });
    if (!acquireLock(lock)) return undefined;
  } catch {
    return "error";
  }
  claimed.add(lock);
  return () => {
    claimed.delete(lock);
    try {
      releaseLock(lock);
    } catch {
      // left behind: this process takes it again, another one when this process is gone
    }
  };
}
