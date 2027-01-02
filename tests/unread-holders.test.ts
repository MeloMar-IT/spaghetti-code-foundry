import { describe, expect, it } from "vitest";
import { UnreadHolders } from "../src/queue/unread-holders.js";

// #2211: the failure-period report for a holder whose record cannot be read (unit tests, injected reads).
const fsError = (code: string) => Object.assign(new Error("EACCES: /secret/path/run.json"), { code });
const unreadable = (code: string) => () => {
  throw fsError(code);
};
const parseFails = () => JSON.parse("{not json");
const running = () => ({ status: "running" });

const setup = (queued: string[] = ["J"]) => {
  const lines: string[] = [];
  const h = new UnreadHolders((l) => lines.push(l), (r) => queued.includes(r));
  return { h, lines, queued };
};

describe("unread holders: one report per failure period", () => {
  it("keeps the wait for a failed read and reports it with the error code, never the error text", () => {
    const { h, lines } = setup();
    expect(h.holds("J", "D", unreadable("EACCES"))).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("J");
    expect(lines[0]).toContain("D");
    expect(lines[0]).toContain("EACCES");
    expect(lines[0]).not.toContain("secret/path");
  });

  it("reports repeated failures of one period once", () => {
    const { h, lines } = setup();
    for (let i = 0; i < 3; i++) expect(h.holds("J", "D", unreadable("EACCES"))).toBe(true);
    expect(lines).toHaveLength(1);
  });

  it("reports a parse failure followed by an EACCES in the same period once, with the parse reason", () => {
    const { h, lines } = setup();
    expect(h.holds("J", "D", parseFails)).toBe(true);
    expect(h.holds("J", "D", unreadable("EACCES"))).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("cannot be parsed");
    expect(lines[0]).not.toContain("not json");
  });

  it("starts a new period after a successful read that still runs", () => {
    const { h, lines } = setup();
    expect(h.holds("J", "D", unreadable("EACCES"))).toBe(true);
    expect(h.holds("J", "D", running)).toBe(true);
    expect(lines).toHaveLength(1);
    expect(h.holds("J", "D", unreadable("EACCES"))).toBe(true);
    expect(lines).toHaveLength(2);
  });

  it("a successful read of a running holder keeps the wait without a report", () => {
    const { h, lines } = setup();
    expect(h.holds("J", "D", running)).toBe(true);
    expect(lines).toEqual([]);
  });

  it("releases the wait for a confirmed finished holder, with no report", () => {
    const { h, lines } = setup();
    expect(h.holds("J", "D", () => ({ status: "succeeded" }))).toBe(false);
    expect(lines).toEqual([]);
  });

  it("releases the wait for a holder in no runs folder, with no report", () => {
    const { h, lines } = setup();
    expect(h.holds("J", "Z", () => undefined)).toBe(false);
    expect(lines).toEqual([]);
  });

  it("reports an error without a code as an unknown error", () => {
    const { h, lines } = setup();
    expect(
      h.holds("J", "D", () => {
        throw new Error("boom");
      }),
    ).toBe(true);
    expect(lines[0]).toContain("an unknown error");
    expect(lines[0]).not.toContain("boom");
  });

  it("forgets a report of a job that left the queue, so its next failure is reported again", () => {
    const { h, lines, queued } = setup(["J"]);
    expect(h.holds("J", "D", unreadable("EACCES"))).toBe(true);
    queued.length = 0;
    expect(h.holds("K", "D", unreadable("EACCES"))).toBe(true);
    queued.push("J", "K");
    expect(h.holds("J", "D", unreadable("EACCES"))).toBe(true);
    expect(lines).toHaveLength(3);
  });

  it("keeps the wait even when the report callback throws", () => {
    const h = new UnreadHolders(() => {
      throw new Error("log broke");
    }, () => true);
    expect(h.holds("J", "D", unreadable("EACCES"))).toBe(true);
  });
});
