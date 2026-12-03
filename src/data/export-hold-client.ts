/**
 * The command line's side of the export hold (#1098): find the server of the data folder, ask it to hold new runs,
 * wait until it is drained, keep the hold alive, and release it.
 */
import { setTimeout as delay } from "node:timers/promises";
import { readHeartbeat } from "../heartbeat.js";
import { pidAlive } from "../home-migrate.js";
import { call, type Fetch } from "../remote/client.js";
import type { CliSession } from "../remote/session.js";
import type { HoldView } from "../server/data-export-hold.js";
import { printable, type ManifestDrain } from "./manifest.js";

/**
 * The server that runs on this data folder. Its process being alive is enough, however old its last heartbeat is: a
 * server that cannot write the file still starts runs. `{}` for a heartbeat of a newer version (fail closed).
 */
export function serverOfHome(home: string, o: { alive?: (pid: number) => boolean } = {}): { pid?: number } | undefined {
  const hb = readHeartbeat(home);
  if (hb === "newer") return {};
  return hb && (o.alive ?? pidAlive)(hb.pid) ? { pid: hb.pid } : undefined;
}

export interface HoldClient {
  hold(waitMinutes: number): Promise<HoldView>;
  renew(id: string): Promise<HoldView>;
  status(): Promise<HoldView | null>;
  release(id: string): Promise<{ released: boolean }>;
}

export function sessionHoldClient(session: CliSession, fetcher?: Fetch): HoldClient {
  const api = async <T>(method: string, path: string, body?: unknown) =>
    (await call(session.server, session, { method, path, body, timeoutMs: 30_000 }, fetcher)).data as T;
  return {
    hold: (waitMinutes) => api<HoldView>("POST", "admin/data/export-hold", { waitMinutes }),
    renew: (id) => api<HoldView>("POST", "admin/data/export-hold", { id }),
    status: async () => (await api<{ hold: HoldView | null }>("GET", "admin/data/export-hold")).hold,
    release: (id) => api<{ released: boolean }>("POST", "admin/data/export-release", { id }),
  };
}

export interface HeldExport {
  /** What the manifest records. */
  drain(): ManifestDrain;
  /** Throws unless the same hold still holds and the Foundry is still drained. */
  confirm(): Promise<void>;
  /** Ends the hold. A text when that did not work, else undefined. */
  release(): Promise<string | undefined>;
}

/** How long the Foundry may take to drain after the wait. */
const DRAIN_LIMIT_MS = 30 * 60_000;

const LOST ="the server ended the hold during the export (time limit or restart); runs may have started — try again";

export async function holdForExport(o: {
  client: HoldClient;
  pid?: number;
  waitMinutes: number;
  say: (line: string) => void;
  signal?: AbortSignal;
  pollMs?: number;
  renewMs?: number;
  /** Pause between two tries of a renewal or a status check (default 1 s). */
  retryMs?: number;
  /** How long the Foundry may take to drain after the wait (default 30 minutes), then the export fails. */
  drainMs?: number;
}): Promise<HeldExport> {
  const cancelled = () => {
    if (o.signal?.aborted) throw new Error("cancelled");
  };
  cancelled();
  let view = await o.client.hold(o.waitMinutes);
  const id = view.id;
  // the lease the server granted: each renewal moves it. Past it the server has ended the hold, whatever the renewals said.
  let leaseEnd = Date.parse(view.until);
  const drainEnd = Date.parse(view.waitUntil) + (o.drainMs ?? DRAIN_LIMIT_MS);
  let timer: NodeJS.Timeout | undefined;
  const renewOnce = (): Promise<HoldView | undefined> =>
    o.client.renew(id).then(
      (v) => {
        if (v.id === id) leaseEnd = Math.max(leaseEnd, Date.parse(v.until));
        return v;
      },
      () => undefined,
    );
  const release = async (): Promise<string | undefined> => {
    clearInterval(timer);
    try {
      await o.client.release(id);
      return undefined;
    } catch (e) {
      return `The hold could not be released (${printable((e as Error).message)}); it ends by itself within 10 minutes.`;
    }
  };
  const said = new Set<string>();
  const once = (line: string) => {
    if (said.has(line)) return;
    said.add(line);
    o.say(line);
  };
  const report = () => {
    for (const r of view.finished) once(`Finished: ${printable(r)}`);
    for (const r of view.stopped) once(`Stopped for the export, resumed afterwards: ${printable(r)}`);
    if (Date.now() < Date.parse(view.waitUntil)) return;
    for (const r of view.active) if (r.uncuttable) once(`Waits for ${printable(r.runId)} (${printable(r.step ?? "")}): a push, merge or release step is never cut.`);
  };
  try {
    if (o.pid !== undefined && view.pid !== o.pid) throw new Error("the saved sign-in is for another server than the one of this data folder; sign in with `scf login`");
    // a failed renewal is retried by the next one; the lease decides when the hold is lost
    timer = setInterval(() => void renewOnce(), o.renewMs ?? 60_000);
    timer.unref();
    once("The Foundry is holding new runs for the export.");
    if (view.active.length) once(`Waiting up to ${o.waitMinutes} minutes for ${view.active.length} running runs: ${view.active.map((r) => printable(r.runId)).join(", ")}`);
    report();
    while (view.state !== "ready") {
      if (Date.now() >= drainEnd) {
        throw new Error(`the Foundry did not drain within ${DRAIN_LIMIT_MS / 60_000} minutes after the wait; runs that were not cut start again`);
      }
      if (Date.now() >= leaseEnd) throw new Error(LOST);
      // an abort ends the wait at once
      await delay(o.pollMs ?? 2_000, undefined, { signal: o.signal }).catch(() => undefined);
      cancelled();
      let next: HoldView | null;
      try {
        next = await o.client.status();
      } catch {
        continue; // a status that cannot be read is asked again, until the lease or the drain limit ends the wait
      }
      if (!next || next.id !== id) throw new Error(LOST);
      view = next;
      report();
    }
    cancelled();
    once("The Foundry is drained.");
  } catch (e) {
    const warning = await release();
    if (warning) o.say(warning);
    throw e;
  }
  return {
    drain: () => ({ server: true, at: view.readyAt ?? view.since, drained: true, waitMinutes: view.waitMinutes, finished: [...view.finished], stopped: [...view.stopped] }),
    confirm: async () => {
      let now: HoldView | undefined;
      for (let attempt = 0; attempt < 3 && !now && Date.now() < leaseEnd; attempt++) {
        if (attempt) await delay(o.retryMs ?? 1_000);
        now = await renewOnce();
      }
      if (!now || now.id !== id || now.state !== "ready" || now.active.length) throw new Error(LOST);
    },
    release,
  };
}
