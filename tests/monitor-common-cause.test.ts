// Did the failed runs of an incident fail for one cause? The error of each run decides, not the step. Pure functions only.
import { describe, expect, it } from "vitest";
import { causeSigns, noCommonCause } from "../src/monitor/common-cause.js";
import { failedRun } from "./helpers/failed-run.js";

const run = (step: string, error: string, output = "") => failedRun({ runId: "r", step, error, output, at: "2026-06-10T10:00:00.000Z" });
const mixed = (...runs: ReturnType<typeof run>[]): boolean => noCommonCause(runs.map(causeSigns));

describe("the common cause of failed runs (#1973)", () => {
  it("is missing when one step failed for unrelated reasons", () => {
    expect(mixed(run("test", "the database schema is out of date"), run("test", "the port is already in use"))).toBe(true);
    expect(mixed(run("test", "exit code 1", "AssertionError: wrong total"), run("test", "exit code 1", "Error: cannot find module 'x'"))).toBe(true);
  });

  it("is there when one outage hit different steps", () => {
    const outage = "fatal: unable to access 'https://example.invalid/a.git': Could not resolve host: example.invalid";
    expect(mixed(run("plan", "exit code 128", outage), run("test", "exit code 1", outage))).toBe(false);
    expect(mixed(run("plan", "the sign-in service gave HTTP 401"), run("test", "the sign-in service gave HTTP 401"))).toBe(false);
  });

  it("ignores counts, durations and the lines every failure prints, but not an HTTP status", () => {
    const out = (ms: number, tests: number) => `AssertionError: wrong total after ${ms} ms\nTests  ${tests} failed\nnpm ERR! code 1`;
    expect(mixed(run("test", "exit code 1", out(12, 1)), run("test", "exit code 1", out(9876, 3)))).toBe(false);
    expect(mixed(run("test", "exit code 1", "Error: wrong total\nnpm ERR! code 1"), run("test", "exit code 1", "Error: no such table\nnpm ERR! code 1"))).toBe(true);
    expect(mixed(run("test", "the service gave HTTP 401"), run("test", "the service gave HTTP 500"))).toBe(true);
  });

  it("is unknown, not missing, when runs do not say why they failed, also at different steps", () => {
    expect(causeSigns(run("test", "exit code 1"))).toEqual([]);
    expect(mixed(run("plan", "exit code 1"), run("test", "exit code 2"))).toBe(false);
    expect(mixed(run("plan", "the port is already in use"), run("test", "exit code 1"))).toBe(false);
    expect(noCommonCause([])).toBe(false);
  });

  it("is the same for one error in the error field and in the output", () => {
    const line = "Error: database unavailable";
    expect(mixed(run("plan", line), run("test", "exit code 1", line))).toBe(false);
    const outage = "fatal: unable to access 'https://example.invalid/a.git': Could not resolve host: example.invalid";
    expect(mixed(run("plan", outage), run("test", "exit code 1", outage))).toBe(false);
    const long = `Error: ${"part 7 of the database is unavailable, ".repeat(10)}`;
    expect(mixed(run("plan", long), run("test", "exit code 1", long))).toBe(false);
  });

  it("is unknown when the output has no error line", () => {
    expect(causeSigns(run("build", "exit code 1", "Starting build"))).toEqual([]);
    expect(mixed(run("build", "exit code 1", "Starting build"), run("test", "exit code 1", "Starting tests"))).toBe(false);
    expect(causeSigns(run("lint", "exit code 1", "Found 0 errors"))).toEqual([]);
  });

  it("reads what npm says went wrong, but not what it prints after any failed script", () => {
    expect(mixed(run("test", "exit code 1", "npm error code ERESOLVE"), run("test", "exit code 1", "npm error code ENOENT"))).toBe(true);
    expect(mixed(run("plan", "exit code 1", "npm ERR! code ERESOLVE"), run("test", "exit code 1", "npm error code ERESOLVE"))).toBe(false);
    expect(causeSigns(run("test", "exit code 1", "npm error code 1\nnpm error Lifecycle script `test` failed with error:\nnpm error code ELIFECYCLE\nnpm error path /srv/app/web"))).toEqual([]);
  });

  it("is missing when one of three runs has another cause", () => {
    expect(noCommonCause([["a"], ["a"], ["b"]])).toBe(true);
    expect(noCommonCause([["a", "b"], [], ["b", "c"]])).toBe(false);
  });

  it("reads nothing from a run that did not fail", () => {
    expect(causeSigns({ ...run("test", "the port is already in use"), status: "succeeded" })).toEqual([]);
  });
});
