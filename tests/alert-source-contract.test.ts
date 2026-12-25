import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AlertSourceError,
  alertSourceProblem,
  disposeAlertSources,
  parsePluginAlert,
  pluginAlertProblem,
  readAlertSource,
  supplyAlertSource,
  suppliedAlertSources,
  toAlert,
  type AlertSource,
  type PluginAlert,
} from "../src/alert-sources/contract.js";
import { fakeAlertSource } from "./fixtures/fake-alert-source.js";

const OWNER = "test-owner";
afterEach(() => disposeAlertSources(OWNER));

/** The one place a deliberately wrong value is passed on purpose. */
const wrong = (v: unknown): AlertSource => v as AlertSource;
const alert = (key: string): PluginAlert => ({ key, title: "T", text: "x" });
const supply = (source: AlertSource, reports: string[] = []) => supplyAlertSource({ owner: OWNER, plugin: "p", source, report: (r) => reports.push(r) });
const fixed = (poll: AlertSource["poll"], name = "fake"): AlertSource => ({ name, poll });
const failureOf = async (p: Promise<unknown>): Promise<Error> => {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a failure");
};

describe("alertSourceProblem", () => {
  it("accepts the fake", () => {
    expect(alertSourceProblem(fakeAlertSource().source)).toBeUndefined();
  });
  it("names each problem", () => {
    expect(alertSourceProblem(null)).toBe("the source must be an object");
    expect(alertSourceProblem({ poll() {} })).toBe("the source needs a name");
    expect(alertSourceProblem({ name: "", poll() {} })).toBe("the source needs a name");
    expect(alertSourceProblem({ name: "Bad Name", poll() {} })).toContain("lower-case");
    expect(alertSourceProblem({ name: "foundry", poll() {} })).toContain("reserved");
    expect(alertSourceProblem({ name: "fake" })).toBe("poll() is missing");
    expect(alertSourceProblem({ name: "fake", poll: 1 })).toBe("poll must be a function");
  });
});

describe("readAlertSource", () => {
  it("reports a throwing getter", () => {
    const s = {
      get name(): string {
        throw new Error("boom");
      },
      poll() {},
    };
    expect(readAlertSource(s)).toEqual({ problem: "the source could not be read" });
  });
  it("supplies a copy: a getter that answers another name later has no effect", () => {
    let reads = 0;
    const s = {
      get name() {
        return ++reads === 1 ? "fake" : "foundry";
      },
      poll: () => [],
    };
    const r = readAlertSource(s);
    expect("source" in r && r.source.name).toBe("fake");
    expect("source" in r && r.source.name).toBe("fake");
  });
});

describe("plugin alerts", () => {
  it("checks the fields", () => {
    expect(pluginAlertProblem({ key: "", title: "t", text: "x" })).toContain("key");
    expect(pluginAlertProblem({ key: "a\u0007", title: "t", text: "x" })).toContain("key");
    expect(pluginAlertProblem({ key: "a", title: "t".repeat(201), text: "x" })).toContain("title");
    expect(pluginAlertProblem({ key: "a", title: "t", text: "x".repeat(2001) })).toContain("text");
    expect(pluginAlertProblem({ key: "a", title: "t", text: "line 1\nline 2" })).toBeUndefined();
    expect(pluginAlertProblem(null)).toBeDefined();
  });
  it("drops an extra field", () => {
    expect(parsePluginAlert({ key: "a", title: "t", text: "x", extra: 1 })).toEqual({ key: "a", title: "t", text: "x" });
    expect(parsePluginAlert("nope")).toBeUndefined();
  });
  it("maps to a core alert", () => {
    expect(toAlert("fake", { key: "a1", title: "Disk full", text: "x" })).toEqual({ key: "plugin|fake|a1", kind: "plugin", title: "fake · Disk full", text: "x" });
  });
});

describe("the handle", () => {
  it("maps the answers to core alerts", async () => {
    const f = fakeAlertSource();
    expect(supply(f.source)).toBe("ok");
    const [h] = suppliedAlertSources();
    expect(h!.name).toBe("fake");
    expect(await h!.poll()).toEqual([{ key: "plugin|fake|a1", kind: "plugin", title: "fake · Disk full", text: "The disk of db-1 is full." }]);
  });
  it("refuses a name that is taken", () => {
    supply(fakeAlertSource().source);
    expect(supply(fakeAlertSource().source)).toEqual({ taken: "p" });
  });
  it("is empty after dispose and an old handle refuses", async () => {
    supply(fakeAlertSource().source);
    const [h] = suppliedAlertSources();
    disposeAlertSources(OWNER);
    expect(suppliedAlertSources()).toEqual([]);
    expect((await failureOf(h!.poll())).message).toContain("no longer supplied");
  });
  it("fails in fixed words, and reports a reason once", async () => {
    const reports: string[] = [];
    supply(fixed(() => { throw new Error("secret plugin text"); }), reports);
    const [h] = suppliedAlertSources();
    const e1 = await failureOf(h!.poll());
    const e2 = await failureOf(h!.poll());
    expect(e1).toBeInstanceOf(AlertSourceError);
    expect(e1.message).toBe('alert source "fake": poll() failed');
    expect(e2.message).toBe(e1.message);
    expect(reports).toEqual(['alert source "fake": poll() failed']);
  });
  it("rejects an answer that is not a list, and a duplicate key", async () => {
    supply(fixed(() => wrong({}) as never));
    expect((await failureOf(suppliedAlertSources()[0]!.poll())).message).toContain("not valid");
    disposeAlertSources(OWNER);
    supply(fixed(() => [alert("a"), alert("a")]));
    expect((await failureOf(suppliedAlertSources()[0]!.poll())).message).toContain("not valid");
  });
  it("rejects more than 20 alerts whole", async () => {
    supply(fixed(() => Array.from({ length: 25 }, (_, i) => alert(`k${i}`))));
    expect((await failureOf(suppliedAlertSources()[0]!.poll())).message).toBe('alert source "fake": poll() gave more than 20 alerts');
  });
  it("accepts exactly 20 alerts", async () => {
    supply(fixed(() => Array.from({ length: 20 }, (_, i) => alert(`k${i}`))));
    expect(await suppliedAlertSources()[0]!.poll()).toHaveLength(20);
  });
  it("stops waiting at the deadline and aborts the signal; a second poll is refused while the first runs", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      let signal: AbortSignal | undefined;
      supply(fixed((s) => { signal = s; return new Promise<PluginAlert[]>(() => {}); }));
      const [h] = suppliedAlertSources({ timeoutMs: 20 });
      const first = failureOf(h!.poll());
      const second = await failureOf(h!.poll());
      expect(second.message).toBe('alert source "fake": poll() is still running');
      // the clock moves through the deadline; nothing waits in real time
      await vi.advanceTimersByTimeAsync(20);
      expect((await first).message).toBe('alert source "fake": poll() did not answer within 20 ms');
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
