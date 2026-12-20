/**
 * Places for local models (#1584): agent steps on Ollama or LM Studio run at most `local_models.places` at a time per provider,
 * and wait their turn before the agent process starts, so the wait is not part of the step's time limit. One counter per server
 * process, in memory: a stopped server frees every place.
 */
import { appendFileSync } from "node:fs";
import { HeavySlots, type HeavySlot } from "../containers/heavy-steps.js";
import { keptStepEnded, validKeptStep } from "../containers/kept-steps.js";
import type { ContainerClient } from "../containers/run-steps.js";
import type { Engine } from "../engine/execute.js";
import type { ModelWaitState, RunSummary } from "../engine/state.js";
import { slotWaitText } from "../steps/slot-waits.js";
import { LOCAL_KINDS, type Target } from "./targets.js";

/** A place of a local provider; release() gives it back, only once. */
export type ModelPlace = HeavySlot;

export type PlaceWait = { place: ModelPlace; waitedMs: number } | { ended: "cancelled" | "too-long"; waitedMs: number };

export class ModelPlaces {
  private readonly byProvider = new Map<string, HeavySlots>();

  private slots(provider: string): HeavySlots {
    let s = this.byProvider.get(provider);
    if (!s) this.byProvider.set(provider, (s = new HeavySlots()));
    return s;
  }

  inUse(provider: string): number {
    return this.slots(provider).inUse();
  }

  waiting(provider: string): number {
    return this.slots(provider).waiting();
  }

  /** A place now, or undefined when the step has to wait. `limit` 0: always one. The latest limit applies to every waiter. */
  tryTake(provider: string, limit: number): ModelPlace | undefined {
    return this.slots(provider).tryTake(limit);
  }

  /** A place even when all are taken: for a step that already runs (kept through a restart). */
  takeNow(provider: string): ModelPlace {
    return this.slots(provider).takeNow();
  }

  /** The give-up timer; returns its cancel. A test replaces it. */
  after(ms: number, fn: () => void): () => void {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return () => clearTimeout(timer);
  }

  /** Waits in line for a place until `signal` aborts ("cancelled") or `giveUpMs` passed ("too-long"). `onWait` runs once, only when it has to wait. */
  async wait(provider: string, limit: number, o: { signal?: AbortSignal; giveUpMs?: number; onWait?: (inUse: number) => void } = {}): Promise<PlaceWait> {
    if (o.signal?.aborted) return { ended: "cancelled", waitedMs: 0 };
    const now = this.tryTake(provider, limit);
    if (now) return { place: now, waitedMs: 0 };
    const began = Date.now();
    o.onWait?.(this.inUse(provider));
    const giveUp = new AbortController();
    const stopTimer = o.giveUpMs ? this.after(o.giveUpMs, () => giveUp.abort()) : undefined;
    const signal = o.signal ? AbortSignal.any([o.signal, giveUp.signal]) : giveUp.signal;
    try {
      const place = await this.slots(provider).take(limit, signal);
      return { place, waitedMs: Date.now() - began };
    } catch (e) {
      // take() rejects only for an aborted signal
      if (!signal.aborted) throw e;
      return { ended: o.signal?.aborted ? "cancelled" : "too-long", waitedMs: Date.now() - began };
    } finally {
      stopTimer?.();
    }
  }
}

/** The places of this server. */
export const modelPlaces = new ModelPlaces();

/** Never changed once made: the same object is the same reservation. */
type Reservation = { readonly provider: string; readonly place: ModelPlace };

/** Places held for the steps of resumed runs, by run id: taken at the resume, claimed by the step's first try (#1584 review). */
const reserved = new Map<string, Reservation>();

/**
 * Takes a place for a step that went on through a restart, so new runs queue behind it. A run that already holds one for this
 * provider keeps it: giving it back first would admit a waiting step beside the one that still runs (#1657).
 */
export function reserveKeptPlace(runId: string, provider: string, places: ModelPlaces = modelPlaces): void {
  if (reserved.get(runId)?.provider === provider) return;
  releaseReservedPlace(runId);
  reserved.set(runId, { provider, place: places.takeNow(provider) });
}

/** The reserved place of this run when it is for `provider`; the caller then owns it. Another reservation of the run is released. */
export function claimReservedPlace(runId: string, provider: string): ModelPlace | undefined {
  const r = reserved.get(runId);
  if (!r) return undefined;
  reserved.delete(runId);
  if (r.provider === provider) return r.place;
  r.place.release();
  return undefined;
}

/** Gives back a reservation no step claimed (the run failed before its step, or ended). Nothing when there is none. */
export function releaseReservedPlace(runId: string): void {
  const r = reserved.get(runId);
  reserved.delete(runId);
  r?.place.release();
}

/** A try ended while its step still goes on in the run container: its place becomes the run's reservation, with no gap (#1657). */
export function keepReservedPlace(runId: string, provider: string, place: ModelPlace): void {
  const r = reserved.get(runId);
  if (r?.provider === provider) {
    if (r.place !== place) place.release();
    return;
  }
  releaseReservedPlace(runId);
  reserved.set(runId, { provider, place });
}

/** The runs that hold a reservation of this server. */
export const reservedRunIds = (): string[] => [...reserved.keys()];

/** Gives back `entry` only while it still is the run's reservation; false when it was claimed or replaced. */
function releaseIfSame(runId: string, entry: Reservation): boolean {
  if (reserved.get(runId) !== entry) return false;
  releaseReservedPlace(runId);
  return true;
}

/**
 * Gives back the reservations whose kept step ended in its run container (finished, or the container gone), with no resume
 * needed (#1657 review). A run that is active here, has no kept record, or cannot be read keeps its place. The answer may
 * come late, so only the reservation and the step that were asked about are given back: a reservation claimed or replaced
 * meanwhile, a changed kept step, or a run that became active keeps its place (#1669). Never throws.
 */
export async function releaseEndedReservations(o: {
  client: () => ContainerClient;
  load: (runId: string) => { containerStep?: unknown } | undefined;
  isActive: (runId: string) => boolean;
}): Promise<string[]> {
  const released: string[] = [];
  for (const runId of reservedRunIds()) {
    try {
      const entry = reserved.get(runId);
      if (!entry || o.isActive(runId)) continue;
      const kept = o.load(runId)?.containerStep;
      if (!validKeptStep(kept)) continue;
      // copied now: the record may be changed in place while the question is open
      const { requestId } = kept;
      if (!(await keptStepEnded(o.client(), runId, kept))) continue;
      // no await from here to the release
      if (o.isActive(runId)) continue;
      const now = o.load(runId)?.containerStep;
      if (!validKeptStep(now) || now.requestId !== requestId) continue;
      if (releaseIfSame(runId, entry)) released.push(runId);
    } catch {
      // not known: the place stays
    }
  }
  return released;
}

/**
 * Gives back the reservations of runs that no longer wait for their resume; gives their ids. A check that throws keeps the
 * reservation: better one place too few than a second step beside a running one. Never throws.
 */
export function releaseStaleReservations(stillWaits: (runId: string) => boolean): string[] {
  const released: string[] = [];
  for (const runId of [...reserved.keys()]) {
    try {
      if (stillWaits(runId)) continue;
      releaseReservedPlace(runId);
      released.push(runId);
    } catch {
      // not known: it stays
    }
  }
  return released;
}

export const waitsForPlace = (t: Pick<Target, "provider">): boolean => LOCAL_KINDS.includes(t.provider.kind);

export const MODEL_WAIT_CANCELLED = "cancelled while waiting for the model";

export function modelWaitLine(label: string, provider: string, inUse: number, limit: number): string {
  return `⏳ ${label} waits for the model: ${inUse} of ${limit} ${limit === 1 ? "place" : "places"} of ${provider} in use`;
}

export function modelGoLine(provider: string, ms: number): string {
  return `▶ a place of ${provider} is free after ${slotWaitText(ms)}; the step starts`;
}

export function modelCancelledLine(ms: number): string {
  return `■ the run was cancelled after waiting ${slotWaitText(ms)} for the model`;
}

/** `place` is absent for a step that needs none. */
export type ModelWait = { place?: ModelPlace } | { tooLong: true } | { cancelled: true };

type WaitEngine = Pick<Engine, "config" | "summary" | "save" | "log" | "signal">;

/** Every wait of a run that is still going on, oldest first: parallel branches share one run summary. */
const openWaits = new WeakMap<RunSummary, ModelWaitState[]>();

/** Adds or removes a wait; `summary.modelWait` shows the oldest one that is left. A save that fails never fails the wait. */
function showWait(engine: WaitEngine, wait: ModelWaitState, on: boolean): void {
  const rest = (openWaits.get(engine.summary) ?? []).filter((w) => w !== wait);
  const all = on ? [...rest, wait] : rest;
  openWaits.set(engine.summary, all);
  engine.summary.modelWait = all[0];
  try {
    engine.save();
  } catch (e) {
    engine.log(`    ! the wait for the model could not be saved: ${(e as Error).message}`);
  }
}

/**
 * The place a try of an agent step needs before its process starts; the caller releases it when the try ends. `canGiveUp`: the
 * step can move to the `else` model of its routing rule after `local_models.wait_minutes`. `running`: the step's process already runs.
 */
export async function waitForModel(
  engine: WaitEngine,
  o: { target: Target; stepId: string; logFile: string; canGiveUp: boolean; running?: boolean; places?: ModelPlaces },
): Promise<ModelWait> {
  if (!waitsForPlace(o.target)) return {};
  const places = o.places ?? modelPlaces;
  const provider = o.target.providerName;
  // the run's own reservation is used also by a later try of the step: it must never wait behind itself
  if (o.running || reserved.get(engine.summary.runId)?.provider === provider) return { place: claimReservedPlace(engine.summary.runId, provider) ?? places.takeNow(provider) };
  const { places: limit, wait_minutes: minutes } = engine.config.local_models;
  const line = (text: string) => {
    engine.log(`    ${text}`);
    try {
      appendFileSync(o.logFile, `${text}\n`);
    } catch {
      // a log that cannot be written never fails the wait
    }
  };
  let shown: ModelWaitState | undefined;
  let got: PlaceWait | undefined;
  let handedOver = false;
  try {
    got = await places.wait(provider, limit, {
      signal: engine.signal,
      giveUpMs: o.canGiveUp && minutes > 0 ? minutes * 60_000 : undefined,
      onWait: (inUse) => {
        // the line first: saving tells the listeners of the run at once
        line(modelWaitLine(o.target.label, provider, inUse, limit));
        shown = { step: o.stepId, provider, target: o.target.label, since: new Date().toISOString() };
        showWait(engine, shown, true);
      },
    });
    if (shown) {
      showWait(engine, shown, false);
      shown = undefined;
      if ("place" in got) line(modelGoLine(provider, got.waitedMs));
    }
    // cancelled during the wait, or right after the grant
    if (engine.signal?.aborted || ("ended" in got && got.ended === "cancelled")) {
      line(modelCancelledLine(got.waitedMs));
      return { cancelled: true };
    }
    if ("ended" in got) return { tooLong: true };
    handedOver = true;
    return { place: got.place };
  } finally {
    // until the caller has the place, this function owns it: nothing that fails here may keep it
    if (!handedOver && got && "place" in got) got.place.release();
    if (shown) showWait(engine, shown, false);
  }
}
