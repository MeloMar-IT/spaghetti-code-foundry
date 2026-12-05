// On its own, without imports of the server: the supervisor reads the load too (SUPERVISOR_FILES in supervise.ts).
import { availableParallelism, loadavg } from "node:os";

/** The load averages divided by the number of cores. */
export function loadPerCore(): { load1: number; load5: number; load15: number } {
  const cores = availableParallelism();
  const [l1, l5, l15] = loadavg();
  return { load1: l1! / cores, load5: l5! / cores, load15: l15! / cores };
}
