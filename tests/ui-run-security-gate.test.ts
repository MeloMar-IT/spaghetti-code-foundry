import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ACCEPT_LOCK_WAIT_MS } from "../src/server/api-security-gate.js";
import { installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let mod: any;
beforeAll(async () => {
  restore = installFakeDom();
  mod = await import("../ui/run-security-gate.js" as string);
});
afterAll(() => restore());

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const HEAD = "b".repeat(40);
const found = (n: number, accepted?: any) => ({ fingerprint: n.toString(16).padStart(64, "0"), tool: "t", rule: `r${n}`, file: "a.ts", line: n + 1, level: "error", message: `bad ${n}`, ...(accepted ? { accepted } : {}) });
const view = (findings: any[], over: any = {}): any => ({
  runId: "r1", state: "blocked", head: HEAD, base: "d".repeat(40), level: "error", findings, more: 0,
  openCount: findings.filter((f) => !f.accepted).length, canAccept: true, busy: false, ...over,
});

describe("securityGateModel", () => {
  it("makes a row for an open and an accepted finding", () => {
    const m = mod.securityGateModel(view([found(1), found(2, { at: "2026-01-31T12:00:00.000Z", reason: "checked", commit: HEAD, byYou: true })]));
    expect(m.show).toBe(true);
    expect(m.rows).toHaveLength(2);
    expect(m.rows[0]).toMatchObject({ where: "a.ts:2", rule: "r1", level: "error", message: "bad 1" });
    expect(m.rows[0]).not.toHaveProperty("accepted");
    expect(m.rows[1].accepted).toContain("by you: checked");
    expect(m).toMatchObject({ openCount: 1, allAccepted: false, head: HEAD, canAccept: true });
  });

  it("shows the first 100 of 250 open findings, and all on request", () => {
    const v = view(Array.from({ length: 250 }, (_, i) => found(i)));
    const m = mod.securityGateModel(v);
    expect([m.rows.length, m.shown, m.total]).toEqual([100, 100, 250]);
    expect(mod.securityGateModel(v, true).rows).toHaveLength(250);
  });

  it("works out 'all accepted' from the open count, not from the rows", () => {
    const acc = { at: "2026-01-31T12:00:00.000Z", reason: "ok", commit: HEAD, byYou: false };
    const done = mod.securityGateModel(view([found(1, acc)]));
    expect(done.allAccepted).toBe(true);
    const more = mod.securityGateModel(view([found(1, acc)], { more: 3, openCount: 3 }));
    expect(more.allAccepted).toBe(false);
    expect(more.notices.join(" ")).toContain("must be fixed");
  });

  it("hides the section when the gate blocks nothing, and says so when the list cannot be read", () => {
    for (const v of [undefined, { state: "none", findings: [] }, { state: "blocked", findings: "x" }]) expect(mod.securityGateModel(v)).toEqual({ show: false });
    expect(mod.securityGateModel({ state: "unreadable" })).toMatchObject({ show: true, canAccept: false });
  });

  it("allows accepting only when the caller may and the run is stopped", () => {
    expect(mod.securityGateModel(view([found(1)], { canAccept: false })).canAccept).toBe(false);
    expect(mod.securityGateModel(view([found(1)], { busy: true })).canAccept).toBe(false);
    expect(mod.securityGateModel(view([found(1)], { acceptedUnreadable: true })).canAccept).toBe(false);
  });
});

describe("securityGateSection", () => {
  const built = async (v: any, accept: any = vi.fn(async () => ({}))) => {
    const load = vi.fn(async () => v);
    const section = mod.securityGateSection({ load, accept });
    const node = section.build();
    await flush();
    return { section, node, load, accept };
  };

  it("stays hidden before the load, for a run with no block and when loading fails", async () => {
    expect(mod.securityGateSection({ load: () => new Promise(() => {}), accept: vi.fn() }).build().hidden).toBe(true);
    expect((await built({ state: "none", findings: [] })).node.hidden).toBe(true);
    const failing = mod.securityGateSection({ load: async () => { throw new Error("no"); }, accept: vi.fn() });
    const node = failing.build();
    await flush();
    expect(node.hidden).toBe(true);
  });

  it("gives each open finding a labelled reason box and an Accept button, and no autofocus", async () => {
    const { node } = await built(view([found(1), found(2)]));
    expect(node.hidden).toBe(false);
    expect(node.all("h3")[0].textContent).toBe("Security gate");
    const boxes = node.all("textarea");
    expect(boxes).toHaveLength(2);
    for (const box of boxes) {
      expect(box.parent.tag).toBe("label");
      expect(box.parent.textContent).toContain("Why is this finding accepted?");
      expect(box.attrs.autofocus).toBeUndefined();
    }
    expect(node.all("button").map((b: any) => b.textContent)).toEqual(["Accept finding", "Accept finding"]);
  });

  it("gives no box and no button to a caller who may not accept", async () => {
    const { node } = await built(view([found(1)], { canAccept: false }));
    expect(node.all("textarea")).toHaveLength(0);
    expect(node.all("button")).toHaveLength(0);
    expect(node.textContent).toContain("bad 1");
  });

  it("gives no box for an accepted finding, and says that every one is accepted", async () => {
    const { node } = await built(view([found(1, { at: "2026-01-31T12:00:00.000Z", reason: "ok", commit: HEAD, byYou: true })]));
    expect(node.all("textarea")).toHaveLength(0);
    expect(node.textContent).toContain("Every blocking finding is accepted. Resume the run to run the gate again.");
  });

  it("does not say that every finding is accepted while one is open beyond the list", async () => {
    const acc = { at: "2026-01-31T12:00:00.000Z", reason: "ok", commit: HEAD, byYou: true };
    const { node } = await built(view([found(1, acc)], { more: 2, openCount: 2 }));
    expect(node.textContent).not.toContain("Every blocking finding is accepted");
  });

  it("asks for a reason and does not call accept without one", async () => {
    const { node, accept } = await built(view([found(1)]));
    node.all("textarea")[0].value = "   ";
    node.all("button")[0].click();
    await flush();
    expect(accept).not.toHaveBeenCalled();
    expect(node.textContent).toContain("Write why this finding is accepted.");
  });

  it("sends the fingerprint, the head and the reason, then loads again", async () => {
    const { node, accept, load } = await built(view([found(1)]));
    node.all("textarea")[0].value = "  a false positive  ";
    node.all("button")[0].click();
    await flush();
    expect(accept).toHaveBeenCalledWith(found(1).fingerprint, HEAD, "a false positive");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("shows the text of a refused accept, and keeps the finding open", async () => {
    const refused = vi.fn(async () => { throw new Error("the gate judged another commit since; load the page again"); });
    const { node, load } = await built(view([found(1)]), refused);
    node.all("textarea")[0].value = "reason";
    node.all("button")[0].click();
    await flush();
    const alert = node.all("p").find((p: any) => p.attrs.role === "alert");
    expect(alert.textContent).toBe("the gate judged another commit since; load the page again");
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("shows the first 100 findings and all of them after Show all", async () => {
    const { node } = await built(view(Array.from({ length: 250 }, (_, i) => found(i))));
    expect(node.all("textarea")).toHaveLength(100);
    const showAll = node.all("button").find((b: any) => b.textContent.startsWith("Show all"));
    expect(showAll.textContent).toBe("Show all (250)");
    showAll.click();
    await flush();
    expect(node.all("textarea")).toHaveLength(250);
  });
});

describe("an accept that may have been stored (#1897)", () => {
  const prepare = async (accept: any, loads: (() => Promise<any>)[]) => {
    const calls = [...loads];
    const load = vi.fn(async () => (calls.length > 1 ? calls.shift()!() : calls[0]!()));
    const section = mod.securityGateSection({ load, accept });
    const node = section.build();
    await flush();
    node.all("textarea")[0].value = "checked";
    return { node, load, accept };
  };
  const first = async () => view([found(1)]);
  const acceptButton = (node: any) => node.all("button").find((b: any) => b.textContent === "Accept finding");
  const retryButton = (node: any) => node.all("button").find((b: any) => b.textContent === "Retry loading");
  const press = async (node: any) => {
    acceptButton(node).click();
    await flush();
  };
  const deferred = () => {
    let resolve!: (v: any) => void;
    const promise = new Promise<any>((r) => { resolve = r; });
    return { promise, resolve };
  };

  it("loads the list again after a late answer, and enables Accept only when that load is done", async () => {
    const second = deferred();
    const accept = vi.fn(async () => { throw Object.assign(new Error("late"), { late: true }); });
    const { node, load } = await prepare(accept, [first, () => second.promise]);
    await press(node);
    expect(load).toHaveBeenCalledTimes(2);
    expect(acceptButton(node)).toBeUndefined();
    second.resolve(view([found(1)]));
    await flush();
    expect(acceptButton(node).disabled).toBe(false);
    expect(accept).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a 5xx answer", Object.assign(new Error("boom"), { status: 500 })],
    ["no answer at all", new TypeError("Failed to fetch")],
  ])("loads the list again after %s", async (_why, error) => {
    const { node, load } = await prepare(vi.fn(async () => { throw error; }), [first]);
    await press(node);
    expect(load).toHaveBeenCalledTimes(2);
    expect(acceptButton(node).disabled).toBe(false);
  });

  it("keeps Accept off and shows Retry loading when the second load fails, and accepts only once", async () => {
    let up = false;
    const accept = vi.fn(async () => { throw Object.assign(new Error("late"), { late: true }); });
    const { node, load } = await prepare(accept, [first, async () => { if (!up) throw new TypeError("down"); return view([found(1)]); }]);
    await press(node);
    expect(acceptButton(node)).toBeUndefined();
    expect(retryButton(node)).toBeDefined();
    expect(node.textContent).toContain("Could not reach the server.");
    expect(accept).toHaveBeenCalledTimes(1);
    // the server is back: Retry loading loads again and enables Accept for a finding that is still open
    up = true;
    retryButton(node).click();
    await flush();
    expect(load).toHaveBeenCalledTimes(3);
    expect(retryButton(node)).toBeUndefined();
    expect(acceptButton(node).disabled).toBe(false);
  });

  it("keeps Accept off through a redraw (Show all) while the state is unknown (#1897)", async () => {
    const many = Array.from({ length: 101 }, (_, i) => found(i));
    let up = false;
    const accept = vi.fn(async () => { throw Object.assign(new Error("late"), { late: true }); });
    const { node, load } = await prepare(accept, [async () => view(many), async () => { if (!up) throw new TypeError("down"); return view(many); }]);
    await press(node);
    expect(acceptButton(node)).toBeUndefined();
    const showAll = node.all("button").find((b: any) => b.textContent.startsWith("Show all"));
    showAll.click();
    await flush();
    expect(node.all("textarea")).toHaveLength(0);
    expect(acceptButton(node)).toBeUndefined();
    expect(retryButton(node)).toBeDefined();
    // the state is confirmed by a load: the rows offer Accept again
    up = true;
    retryButton(node).click();
    await flush();
    expect(node.all("textarea").length).toBeGreaterThan(0);
    expect(accept).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("shows the finding as accepted when the late accept was stored", async () => {
    const stored = view([found(1, { at: "2026-01-31T12:00:00.000Z", reason: "checked", commit: HEAD, byYou: true })]);
    const { node } = await prepare(vi.fn(async () => { throw Object.assign(new Error("late"), { late: true }); }), [first, async () => stored]);
    await press(node);
    expect(node.textContent).toContain("Accepted");
    expect(acceptButton(node)).toBeUndefined();
  });

  it("does not load again after a clear refusal", async () => {
    const { node, load } = await prepare(vi.fn(async () => { throw Object.assign(new Error("stale"), { status: 409 }); }), [first]);
    await press(node);
    expect(load).toHaveBeenCalledTimes(1);
    expect(acceptButton(node).disabled).toBe(false);
  });
});

describe("the time limit of the Security gate calls (#1897)", () => {
  let apiMod: any;
  beforeAll(async () => {
    apiMod = await import("../ui/api.js" as string);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const reply = (status: number, body: unknown) => ({ ok: status < 400, status, statusText: "", headers: { get: () => null }, json: async () => body });
  const stalledUntilAbort = (signal: AbortSignal) => new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));

  it("is longer than the server's wait for its lock", () => {
    expect(apiMod.SECURITY_GATE_TIMEOUT_MS).toBeGreaterThan(ACCEPT_LOCK_WAIT_MS);
  });

  it.each([
    ["accept", (api: any) => api.acceptSecurityFinding("r1", "f", "c", "why"), "SECURITY_ACCEPT_LATE_TEXT", true],
    ["gate list", (api: any) => api.securityGate("r1"), "SECURITY_GATE_LATE_TEXT", false],
  ])("fails the %s at the limit, not before, with the late text", async (_name, call, textKey, late) => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    vi.stubGlobal("fetch", (_url: string, init: { signal: AbortSignal }) => { signal = init.signal; return stalledUntilAbort(init.signal); });
    let settled = false;
    const result = call(apiMod.api).catch((e: any) => e).then((e: any) => { settled = true; return e; });
    await vi.advanceTimersByTimeAsync(apiMod.SECURITY_GATE_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await result;
    expect(error.message).toBe(apiMod[textKey]);
    expect(error.late === true).toBe(late);
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fails the same way when the body stalls after the headers", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", async (_url: string, init: { signal: AbortSignal }) => ({ ...reply(200, {}), json: () => stalledUntilAbort(init.signal) }));
    const result = apiMod.api.acceptSecurityFinding("r1", "f", "c", "why").catch((e: any) => e);
    await vi.advanceTimersByTimeAsync(apiMod.SECURITY_GATE_TIMEOUT_MS);
    const error = await result;
    expect(error).toMatchObject({ message: apiMod.SECURITY_ACCEPT_LATE_TEXT, late: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no timer after an early answer or an HTTP refusal, and keeps the refusal's status", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", async () => reply(200, { state: "none" }));
    expect(await apiMod.api.securityGate("r1")).toEqual({ state: "none" });
    expect(vi.getTimerCount()).toBe(0);
    vi.stubGlobal("fetch", async () => reply(409, { error: "stale" }));
    const error: any = await apiMod.api.acceptSecurityFinding("r1", "f", "c", "why").catch((e: any) => e);
    expect(error).toMatchObject({ message: "stale", status: 409 });
    expect(error.late).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});
