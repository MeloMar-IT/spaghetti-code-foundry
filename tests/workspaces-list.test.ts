import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { disposeWorkspaces, REASON_LIST_ASYNC, REASON_LIST_BAD, suppliedWorkspaces, supplyWorkspaces, WorkspaceSchema } from "../src/workspaces/list.js";
import { workspaceConnectors } from "../src/workspaces/index.js";

let reasons: string[];
let unhandled: unknown[];
const collect = (reason: unknown) => void unhandled.push(reason);

const supply = (list: () => unknown) =>
  supplyWorkspaces({ owner: "t", plugin: "t", store: { list } as never, report: (r: string) => void reasons.push(r) } as never);
/** One macrotask: Node reports unhandled rejections after it. */
const settle = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  reasons = [];
  unhandled = [];
  process.on("unhandledRejection", collect);
});
afterEach(() => {
  process.off("unhandledRejection", collect);
  disposeWorkspaces("t");
});

describe("suppliedWorkspaces with a list that is not synchronous", () => {
  it("a resolved promise is refused with the async reason", async () => {
    supply(() => Promise.resolve([]));
    expect(suppliedWorkspaces()).toEqual({ ok: false });
    expect(reasons).toEqual([REASON_LIST_ASYNC]);
    await settle();
    expect(unhandled).toEqual([]);
  });

  it("a rejected promise is refused and its rejection is handled", async () => {
    supply(() => Promise.reject(new Error("x")));
    expect(suppliedWorkspaces()).toEqual({ ok: false });
    expect(reasons).toEqual([REASON_LIST_ASYNC]);
    await settle();
    expect(unhandled).toEqual([]);
  });

  it("a thenable whose then throws does not throw", async () => {
    supply(() => ({ then() { throw new Error("x"); } }));
    expect(() => suppliedWorkspaces()).not.toThrow();
    expect(suppliedWorkspaces()).toEqual({ ok: false });
    expect(reasons).toEqual([REASON_LIST_ASYNC]);
    await settle();
    expect(unhandled).toEqual([]);
  });

  it("an object whose then getter throws does not throw", async () => {
    supply(() => Object.defineProperty({}, "then", { get() { throw new Error("x"); } }));
    expect(() => suppliedWorkspaces()).not.toThrow();
    expect(suppliedWorkspaces()).toEqual({ ok: false });
    expect(reasons).toEqual([REASON_LIST_ASYNC]);
    await settle();
    expect(unhandled).toEqual([]);
  });

  it("a function with a then method counts as a thenable", async () => {
    supply(() => Object.assign(() => {}, { then: () => {} }));
    expect(suppliedWorkspaces()).toEqual({ ok: false });
    expect(reasons).toEqual([REASON_LIST_ASYNC]);
    await settle();
  });

  it("an object with a then that is not a function is just a bad list", () => {
    supply(() => ({ then: 1 }));
    expect(suppliedWorkspaces()).toEqual({ ok: false });
    expect(reasons).toEqual([REASON_LIST_BAD]);
  });

  it("reports the reason once", async () => {
    supply(() => Promise.reject(new Error("x")));
    suppliedWorkspaces();
    suppliedWorkspaces();
    expect(reasons).toHaveLength(1);
    await settle();
  });
});

describe("workspaceConnectors reads the run's own configuration (#1739)", () => {
  const team = (connectors: string[]) => WorkspaceSchema.parse({ id: "team", name: "Team", connectors });

  it("uses the list of the configuration it is given when no plugin supplies one", () => {
    expect(workspaceConnectors("team", { workspaces: [team(["jira"])] })).toEqual(["jira"]);
    expect(workspaceConnectors("other", { workspaces: [team(["jira"])] })).toEqual([]);
    expect(workspaceConnectors(undefined, { workspaces: [team(["jira"])] })).toEqual([]);
  });

  it("lets a plugin's list win over the configuration, and a bad plugin list allow nothing", () => {
    supply(() => [team([])]);
    expect(workspaceConnectors("team", { workspaces: [team(["jira"])] })).toEqual([]);
    disposeWorkspaces("t");
    supply(() => "not a list");
    expect(workspaceConnectors("team", { workspaces: [team(["jira"])] })).toEqual([]);
  });
});

describe("the connectors of a workspace (#1739)", () => {
  const w = (extra: Record<string, unknown> = {}) => WorkspaceSchema.safeParse({ id: "team", name: "Team", ...extra });

  it("defaults to none and keeps the ids it is given", () => {
    const none = w();
    expect(none.success && none.data.connectors).toEqual([]);
    const some = w({ connectors: ["jira"] });
    expect(some.success && some.data.connectors).toEqual(["jira"]);
  });

  it("refuses a repeat and an id that is not a slug", () => {
    expect(w({ connectors: ["jira", "jira"] }).success).toBe(false);
    expect(w({ connectors: ["Jira"] }).success).toBe(false);
  });
});
