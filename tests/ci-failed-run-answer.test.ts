import { describe, expect, it } from "vitest";
import { failedRunId } from "../src/stories/ci-last.js";

// The parser of `story ci-failed-run`, called directly: no process, no fake gh.

describe("failedRunId", () => {
  it("returns the id of the first run of the list", () => {
    expect(failedRunId('{"workflow_runs":[{"id":4242},{"id":7}]}')).toBe(4242);
  });

  it("returns undefined for an empty list", () => {
    expect(failedRunId('{"total_count":0,"workflow_runs":[]}')).toBeUndefined();
  });

  it.each([
    ["not json", "not json"],
    ["an object without a list", "{}"],
    ["a list that is an object", '{"workflow_runs":{}}'],
    ["a non-number id", '{"workflow_runs":[{"id":"x"}]}'],
    ["a zero id", '{"workflow_runs":[{"id":0}]}'],
    ["a negative id", '{"workflow_runs":[{"id":-3}]}'],
    ["a fractional id", '{"workflow_runs":[{"id":1.5}]}'],
    ["an id beyond the safe integers", '{"workflow_runs":[{"id":1e20}]}'],
    ["a null run", '{"workflow_runs":[null]}'],
    ["JSON null", "null"],
  ])("refuses %s", (_name, text) => {
    expect(() => failedRunId(text)).toThrow("the CI answer could not be read");
  });
});
