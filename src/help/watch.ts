import { z } from "zod";

/**
 * "Watch it": a conversation follows a run and is told how it ended. Pure data and words: the store keeps the watches
 * with their conversation, and `server/help-watch.ts` looks at the runs. Every text here is the server's own and holds
 * only a run id and a step id: never a reason, a log or anything a run wrote.
 */

/** A watch ends after this long when its run has not ended. */
export const WATCH_MS = 24 * 60 * 60 * 1000;
/** The most runs one conversation watches at once. */
export const WATCH_LIMIT = 10;

/** How a run can end. A run that waits for an approval has not ended. */
export const END_STATES = ["succeeded", "failed", "stopped", "cancelled"] as const;
export type EndState = (typeof END_STATES)[number];
/** `expired`: 24 hours passed. `missing`: the run is gone. `no-investigation`: a failure that was not looked into. */
export const WATCH_RESULTS = [...END_STATES, "expired", "missing", "no-investigation"] as const;
export type WatchResult = (typeof WATCH_RESULTS)[number];

const RUN = z.string().regex(/^[\w-]{1,128}$/);
const STEP = z.string().regex(/^[\w.-]{1,64}$/);

/** A run a conversation watches. `report`: it failed, the result is told, and the investigation still has to start. */
export const WatchSchema = z.object({ run: RUN, message: z.uuid(), since: z.iso.datetime(), report: z.literal(true).optional() }).strict();
export type Watch = z.infer<typeof WatchSchema>;

/** What a `watch` message of a conversation holds. */
export const WatchedSchema = z.object({ run: RUN, result: z.enum(WATCH_RESULTS), step: STEP.optional(), why: z.string().min(1).max(300).optional() }).strict();
export type Watched = z.infer<typeof WatchedSchema>;

export const isEndState = (status: unknown): status is EndState => (END_STATES as readonly unknown[]).includes(status);
export const isStepId = (v: unknown): v is string => STEP.safeParse(v).success;

/** The sentence of a watch message. `why` is one of the server's fixed refusal sentences. */
export function watchText(w: Watched): string {
  const run = `The watched run ${w.run}`;
  const at = w.step ? ` at step "${w.step}"` : "";
  switch (w.result) {
    case "succeeded":
      return `${run} succeeded.`;
    case "failed":
      return `${run} failed${at}.`;
    case "stopped":
      return `${run} stopped${at} and waits for you.`;
    case "cancelled":
      return `${run} was cancelled.`;
    case "expired":
      return `${run} had not ended after 24 hours, so Ask Foundry stopped watching it.`;
    case "missing":
      return `${run} is gone, so Ask Foundry stopped watching it.`;
    case "no-investigation":
      return `Ask Foundry did not look into why the run ${w.run} failed.${w.why ? ` ${w.why}` : ""}`;
  }
}

/** The question that starts the investigation of a failed run. */
export const investigationQuestion = (run: string): string => `Watch it: the run ${run} failed. Why did it fail, and what can I do?`;
