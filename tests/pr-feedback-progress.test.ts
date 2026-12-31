import { describe, expect, it } from "vitest";
import { advanceFeedback, newProgress, type FeedbackIo } from "../src/queue/pr-feedback-progress.js";
import { MAX_FEEDBACK_OUTCOMES, kindMarker, type OutcomeThread } from "../src/review/acceptance.js";

const ME = "foundry-owner";
const AT = "2026-12-31T00:00:00.000Z";

// one thread of the Foundry, marked by a writer's thumbs up
const thread = (id: string): OutcomeThread => ({
  id, author: ME, body: `x\n\n${kindMarker("style")}`, reviewId: 1, isResolved: false, isOutdated: false, up: ["alice"],
});

describe("advanceFeedback", () => {
  it("never reaches done with more outcomes than one read keeps, however often it is tried", async () => {
    const page = Array.from({ length: MAX_FEEDBACK_OUTCOMES + 100 }, (_, i) => thread(`A${i}`));
    const io: FeedbackIo = {
      login: ME,
      at: AT,
      alive: () => true,
      readPage: async () => ({ threads: page }),
      permission: async () => "write",
    };
    const p = newProgress(0, new Set([1]), false);
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(advanceFeedback(p, io)).rejects.toThrow("too many outcomes");
      expect(p.outcomes).toHaveLength(0); // nothing is kept from the overflowing page
    }
  });
  it("gives each outcome the time its page was read, and keeps it across a retry", async () => {
    const io: FeedbackIo = {
      login: ME,
      at: AT,
      alive: () => true,
      readPage: async () => ({ threads: [thread("A")] }),
      permission: async () => "write",
    };
    const p = newProgress(0, new Set([1]), false);
    expect(await advanceFeedback(p, io)).toBe("done");
    expect(p.outcomes).toEqual([{ thread: "A", kind: "style", outcome: "accepted", at: AT }]);
    // a later call (the fold retried) keeps the outcome as it was
    expect(await advanceFeedback(p, { ...io, at: "2027-01-01T00:00:00.000Z" })).toBe("done");
    expect(p.outcomes[0]!.at).toBe(AT);
  });
});
