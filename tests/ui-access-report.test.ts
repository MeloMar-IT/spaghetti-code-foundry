import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildAccessReport } from "../src/auth/access-report.js";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let ui: any;
let api: any;
let ia: any;
let ACCESS_REPORT_TIMEOUT_MS: number;
beforeAll(async () => {
  restore = installFakeDom();
  ui = await import("../ui/access-report.js" as string);
  const apiModule = await import("../ui/api.js" as string);
  api = apiModule.api;
  ACCESS_REPORT_TIMEOUT_MS = apiModule.ACCESS_REPORT_TIMEOUT_MS;
  ia = await import("../ui/ia.js" as string);
});
afterAll(() => restore());

let accounts: any[];
let fail: boolean;
let gets: string[];
let stall: boolean;
let body: unknown;
let signals: AbortSignal[];
const realFetch = globalThis.fetch;

const ann = {
  id: "u1", name: "Ann", kind: "person", status: "active",
  assignments: [
    { role: "reader", place: "workspace", workspace: "team", source: "group", possibleGroups: ["devs", "ops"], active: true, reachable: true },
    { role: "editor", place: "repository", workspace: "team", repo: "acme/project", repoId: "r1", source: "group", possibleGroups: [], active: true, reachable: false },
    { role: "user", place: "workspace", workspace: "default", source: "local", active: false, reachable: false },
  ],
};
const robot = { id: "s1", name: "Robot", kind: "service", status: "active", assignments: [], scope: ["GET runs", "GET repos"], actsFor: { id: "u1", name: "Ann" }, token: "live" };

beforeEach(() => {
  accounts = [ann, robot];
  fail = false;
  gets = [];
  delete (globalThis as any).location;
  (document as any).getElementById("main").replaceChildren();
  stall = false;
  body = undefined;
  signals = [];
  (globalThis as any).fetch = async (url: string, init?: { signal?: AbortSignal }) => {
    gets.push(url);
    if (init?.signal) signals.push(init.signal);
    // a server that never answers: the request ends only when its signal is aborted
    if (stall) return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }));
    if (fail) return { ok: false, status: 500, statusText: "x", json: async () => ({ error: "boom" }) };
    // `{}` is what the shared request helper gives for a body that is not JSON
    if (body !== undefined) return { ok: true, status: 200, statusText: "x", json: async () => body };
    return { ok: true, status: 200, statusText: "x", json: async () => ({ generated: "now", sources: [], note: "possibleGroups are the groups whose rows match this grant.", accounts }) };
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const flush = () => new Promise((r) => setTimeout(r, 0));
const main = () => (document as any).getElementById("main") as FakeElement;
const rows = () => main().all("tr").filter((r) => r.all("td").length);
const show = async () => {
  const cleanup = ui.renderAccessReport(main());
  await flush();
  return cleanup;
};

describe("pure functions", () => {
  it("whereText", () => {
    expect(ui.whereText({ place: "everywhere" })).toBe("Everywhere");
    expect(ui.whereText({ place: "workspace", workspace: "team" })).toBe("Workspace team");
    expect(ui.whereText({ place: "repository", repo: "acme/project", workspace: "team" })).toBe("acme/project (workspace team)");
    expect(ui.whereText({ place: "repository", repo: "" })).toBe("(repository removed)");
  });
  it("sourceText", () => {
    expect(ui.sourceText({ source: "local", active: true })).toBe("Local");
    expect(ui.sourceText({ source: "group", active: true })).toBe("Identity provider group");
    expect(ui.sourceText({ source: "provider", active: true })).toBe("Identity provider");
    expect(ui.sourceText({ source: "scim", active: true })).toBe("SCIM");
    expect(ui.sourceText({ source: "local", active: false })).toContain("waiting (groups decide)");
  });
  it("groupsText", () => {
    expect(ui.groupsText({ source: "local", active: true })).toBe("");
    expect(ui.groupsText({ source: "group", possibleGroups: ["a", "b"], active: true })).toBe("a, b");
    expect(ui.groupsText({ source: "group", possibleGroups: [], active: true })).toBe("no current row");
    expect(ui.groupsText({ source: "group", possibleGroups: [], active: false })).toBe("");
  });
  it("reportRows gives a service account its scope, acts-for and token state", () => {
    const r = ui.reportRows([ann, robot]);
    expect(r).toHaveLength(4);
    expect(r[3]).toMatchObject({ account: "Robot", kind: "Service account", where: "Scope: GET runs, GET repos" });
    expect(r[3].source).toContain("Token live");
    expect(r[3].source).toContain("acts for Ann");
    expect(ui.reportRows([{ id: "x", name: "Bob", kind: "person", status: "blocked", assignments: [] }])[0]).toMatchObject({ account: "Bob (blocked)", where: "No role" });
  });
  it("reportRows marks a stored grant that is not reachable now", () => {
    const r = ui.reportRows([ann]);
    expect(r[1]?.where).toBe("acme/project (workspace team) (not reachable now)");
    expect(r[0]?.where).toBe("Workspace team");
  });
});

describe("the page", () => {
  it("draws the column heads, one row per assignment and both export links", async () => {
    await show();
    expect(gets).toEqual(["/api/access-report"]);
    const heads = main().all("th").map((t) => t.textContent);
    for (const h of ["Account", "Kind", "Role", "Where", "Source", "Possible groups (current mapping)"]) expect(heads).toContain(h);
    expect(rows()).toHaveLength(4);
    const links = main().all("a").filter((a) => a.textContent?.startsWith("Export"));
    expect(links.map((a) => [a.textContent, a.attrs.href, a.attrs.download])).toEqual([
      ["Export CSV", "/api/access-report/export?format=csv", "access-report.csv"],
      ["Export JSON", "/api/access-report/export?format=json", "access-report.json"],
    ]);
  });

  it("shows the empty state for no accounts", async () => {
    accounts = [];
    await show();
    expect(rows()).toHaveLength(0);
    expect(main().textContent).toContain("No accounts.");
  });

  it("shows the note that says what the group names mean", async () => {
    await show();
    expect(main().textContent).toContain("possibleGroups are the groups");
  });

  it("shows an error with Retry, and Retry loads again", async () => {
    fail = true;
    await show();
    expect(main().textContent).toContain("The access report could not be loaded.");
    const retry = main().all("button").find((b) => b.textContent === "Retry");
    expect(retry).toBeDefined();
    fail = false;
    retry?.fire("click");
    await flush();
    expect(gets).toHaveLength(2);
    expect(rows()).toHaveLength(4);
  });

  it("shows an error with Retry, never 'No accounts.', for an answer that is not a report", async () => {
    for (const bad of [{}, { accounts: "x" }, null, [], { accounts: [{ name: "Ann", kind: "person", assignments: [] }] }, { accounts: [{ id: "u", name: "A", kind: "person", assignments: [{ role: 1 }] }] }]) {
      body = bad;
      (document as any).getElementById("main").replaceChildren();
      await show();
      expect(main().textContent).toContain("came back in a form that cannot be read");
      expect(main().textContent).not.toContain("No accounts.");
      expect(rows()).toHaveLength(0);
    }
    body = undefined;
    main().all("button").find((b) => b.textContent === "Retry")?.fire("click");
    await flush();
    expect(rows()).toHaveLength(4);
  });

  it("validReport accepts the real shape, an empty list and a service account", () => {
    expect(ui.validReport({ accounts: [] })).toBe(true);
    expect(ui.validReport({ accounts: [ann, robot] })).toBe(true);
    expect(ui.validReport({ accounts: [{ ...robot, kind: "robot" }] })).toBe(false);
  });

  it("validReport refuses every field the page reads when it has the wrong type or is missing", () => {
    const a0 = ann.assignments[0]!;
    const bad: unknown[] = [
      { accounts: [{ ...robot, scope: {} }] },
      { accounts: [{ ...robot, scope: [1] }] },
      { accounts: [{ ...robot, scope: undefined }] },
      { accounts: [{ ...robot, actsFor: "Ann" }] },
      { accounts: [{ ...robot, token: "gone" }] },
      { accounts: [{ ...ann, status: "x" }] },
      { accounts: [{ ...ann, assignments: [{ ...a0, active: undefined }] }] },
      { accounts: [{ ...ann, assignments: [{ ...a0, reachable: "yes" }] }] },
      { accounts: [{ ...ann, assignments: [{ ...a0, place: "scope" }] }] },
      { accounts: [{ ...ann, assignments: [{ ...a0, possibleGroups: "devs" }] }] },
      { accounts: [{ ...ann, assignments: [{ ...a0, workspace: 3 }] }] },
      { accounts: [], note: 5 },
    ];
    for (const b of bad) expect(ui.validReport(b), JSON.stringify(b)).toBe(false);
  });

  it("validReport accepts what the real builder makes (people, a provider account, a group admin, a service account)", () => {
    const base = { status: "active" as const, created: "2026-01-01T00:00:00Z", lastSignIn: null };
    const u = (n: number, o: object) => ({ id: `${n}`.repeat(8) + "-1111-4111-8111-111111111111", name: `P${n}`, email: `p${n}@example.invalid`, role: "user" as const, ...base, ...o });
    const users = [
      u(1, { role: "admin" }),
      u(2, { grants: [{ role: "reader", workspace: "team" }] }),
      u(3, { source: "provider", groupAccess: { workspaces: ["team"] }, grants: [{ role: "reader", workspace: "team" }], handGrants: [{ role: "x", workspace: "default" }] }),
      u(4, { source: "provider", role: "admin", groupAccess: { workspaces: [] } }),
      u(5, { kind: "service", scope: ["GET runs"], actsFor: "11111111-1111-4111-8111-111111111111", token: { id: "a".repeat(64), created: "2026-09-20T00:00:00Z" } }),
    ];
    const rep = buildAccessReport(users as never, [{ group: "devs", role: "reader", workspace: "team" }], { workspacesOf: () => ["default", "team"], repo: () => undefined, ownRepoId: () => undefined });
    const wire = JSON.parse(JSON.stringify(rep));
    expect(wire.accounts).toHaveLength(5);
    expect(ui.validReport(wire)).toBe(true);
  });

  it("shows the error with Retry, not a page stuck on Loading, for a service account with scope {} or an assignment without its flags", async () => {
    for (const bad of [{ accounts: [{ ...robot, scope: {} }] }, { accounts: [{ ...ann, assignments: [{ role: "user", place: "workspace", source: "local" }] }] }]) {
      body = bad;
      (document as any).getElementById("main").replaceChildren();
      await show();
      expect(main().textContent).toContain("cannot be read");
      expect(main().all("button").some((b) => b.textContent === "Retry")).toBe(true);
    }
  });

  it("shows the error with Retry when a report that passed the check cannot be drawn", async () => {
    let reads = 0;
    // reads fine once (the check), then throws while the rows are made: what a field of a wrong type would do
    const flaky = { ...ann, get name() { if (++reads > 1) throw new TypeError("boom"); return "Ann"; } };
    body = { accounts: [flaky] };
    await show();
    expect(main().textContent).toContain("could not be shown");
    expect(main().all("button").some((b) => b.textContent === "Retry")).toBe(true);
  });

  it("cancels a request that is still waiting when the page is left", async () => {
    stall = true;
    const cleanup = await show();
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
    cleanup();
    expect(signals[0]?.aborted).toBe(true);
    await flush();
    expect(main().textContent).not.toContain("could not be loaded"); // the page is gone: nothing is drawn for it
  });

  it("ends a stalled request after the time limit and offers Retry", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      stall = true;
      ui.renderAccessReport(main());
      await vi.advanceTimersByTimeAsync(ACCESS_REPORT_TIMEOUT_MS + 1);
      expect(main().textContent).toContain("The access report could not be loaded.");
      expect(main().all("button").some((b) => b.textContent === "Retry")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    stall = false;
    main().all("button").find((b) => b.textContent === "Retry")?.fire("click");
    await flush();
    expect(rows()).toHaveLength(4);
  });

  it("drops an answer after the page was left", async () => {
    const cleanup = ui.renderAccessReport(main());
    cleanup();
    await flush();
    expect(rows()).toHaveLength(0);
  });
});

describe("wiring", () => {
  it("has the API calls, the sub-navigation entry and the app route", () => {
    expect(api.accessReportExportUrl("json")).toBe("/api/access-report/export?format=json");
    expect(ia.subnavFor("admin", "administration")).toContainEqual(expect.objectContaining({ id: "access-report", href: "#/access-report", label: "Access report", section: "access" }));
    expect(readFileSync(new URL("../ui/app.js", import.meta.url), "utf8")).toContain('from "./access-report.js"');
  });
});
