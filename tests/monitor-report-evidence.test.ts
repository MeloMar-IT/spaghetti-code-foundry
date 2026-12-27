import { describe, expect, it } from "vitest";
import { makeRedactor } from "../src/credentials/redact.js";
import type { Names } from "../src/monitor/clean.js";
import { storyEvidence } from "../src/monitor/report.js";

const NAMES: Names = { target: "acme/app", users: [], emails: [], repos: [], watchers: [], complete: true };
const deps = { redactor: () => makeRedactor([]), scan: async (t: string) => t };
const evidence = { counts: { runs: 2 }, times: ["2026-12-26T10:00:00.000Z"], steps: ["claim_areas"], flows: ["issue-gitflow"], lines: ["command privatecustomer: 3 refusals"] };

describe("storyEvidence: the command lines of a finding", () => {
  it("drops a command-like line of a detector other than repeated-tool-denial", async () => {
    const out = await storyEvidence({ detector: "restart-loop", evidence }, "acme/app", NAMES, deps);
    expect(out?.lines?.join("\n") ?? "").not.toMatch(/privatecustomer/);
    expect(out?.lines).toBeDefined();
  });

  it("keeps a command-like line of the repeated-tool-denial detector", async () => {
    const out = await storyEvidence({ detector: "repeated-tool-denial", evidence }, "acme/app", NAMES, deps);
    expect(out?.lines).toEqual(["command privatecustomer: 3 refusals"]);
    expect(out?.linesLeftOut).toBe(0);
  });
});
