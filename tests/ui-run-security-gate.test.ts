import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
