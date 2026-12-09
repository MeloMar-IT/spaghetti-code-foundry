import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { disposeWorkspaces, REASON_LIST_ASYNC, REASON_LIST_BAD, suppliedWorkspaces, supplyWorkspaces } from "../src/workspaces/list.js";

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
