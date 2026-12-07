// The shared `claude --version` probe: pending while it runs, not reused once it has answered.
import { describe, expect, it } from "vitest";
import { claudePathVersionText, pendingClaudePathProbe } from "../src/steps/claude.js";

describe("the PATH probe", () => {
  it("is pending until it answers, and a failed probe answers null", async () => {
    let fail!: (e: Error) => void;
    const first = claudePathVersionText(() => new Promise<string>((_ok, no) => (fail = no)));
    expect(pendingClaudePathProbe()).toBe(first);
    expect(claudePathVersionText(() => Promise.resolve("other"))).toBe(first);
    fail(new Error("not there"));
    expect(await first).toBeNull();
    expect(pendingClaudePathProbe()).toBeUndefined();
  });
});
