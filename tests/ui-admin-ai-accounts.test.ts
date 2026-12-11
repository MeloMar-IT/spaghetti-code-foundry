import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
// The admin page "AI accounts": the table, the Add dialog and Remove, with a stubbed fetch and the fake DOM.
// Waits are on what the page shows or sends (vi.waitFor), never on a fixed time.
let restore: () => void;
let ui: any;
let api: any;
let ia: any;
let auth: any;
beforeAll(async () => {
  restore = installFakeDom();
  ui = await import("../ui/admin-ai-accounts.js" as string);
  api = (await import("../ui/api.js" as string)).api;
  ia = await import("../ui/ia.js" as string);
  auth = await import("../ui/auth.js" as string);
});
afterAll(() => restore());

const FAKE_SECRET = "fake-secret-value-for-tests";
let list: any[];
let getStatus: number;
let held: (() => void)[][]; // each entry holds one GET until released
let sent: { method: string; url: string; body: any }[];
let answers: { status: number; error: string }[];
let gate: Promise<void> | undefined;
const realFetch = globalThis.fetch;

const acct = (over: object = {}) => ({ id: "a1", name: "Team key", kind: "anthropic-api-key", created: "2026-10-01T08:00:00.000Z", fingerprint: "0123456789abcdef", ready: true, assigned: [], ...over });

beforeEach(() => {
  list = [];
  getStatus = 200;
  held = [];
  sent = [];
  answers = [];
  gate = undefined;
  delete (globalThis as any).location;
  document.getElementById("modal-root")!.replaceChildren();
  document.getElementById("main")!.replaceChildren();
  document.getElementById("toast")!.textContent = "";
  (document as any).listeners.keydown = [];
  (globalThis as any).fetch = async (url: string, init: { method: string; body?: string }) => {
    sent.push({ method: init.method, url, body: init.body ? JSON.parse(init.body) : undefined });
    if (init.method === "GET") {
      const snapshot = [...list];
      const wait = held.shift();
      if (wait) await new Promise<void>((r) => wait.push(r));
      return { ok: getStatus === 200, status: getStatus, statusText: "x", json: async () => (getStatus === 200 ? snapshot : { error: "broken" }) };
    }
    if (gate) await gate;
    const a = answers.shift();
    if (a) return { ok: false, status: a.status, statusText: "x", json: async () => ({ error: a.error }) };
    return { ok: true, status: 200, statusText: "x", json: async () => ({ ok: true }) };
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const main = () => document.getElementById("main") as unknown as FakeElement;
const modalRoot = () => document.getElementById("modal-root") as unknown as FakeElement;
const toastText = () => document.getElementById("toast")!.textContent;
const btn = (root: FakeElement, text: string) => root.all("button").find((b) => b.textContent === text);
const show = (o: object = {}) => ui.renderAiAccounts(main(), o);
const rows = () => main().all("tr").slice(1).map((tr) => tr.all("td").map((td) => td.textContent));
const ctl = (name: string) => modalRoot().all("input").concat(modalRoot().all("select")).find((c) => c.attrs.name === name)!;
const alertText = () => modalRoot().all("p").find((p) => p.attrs.role === "alert")?.textContent ?? "";
const closeX = () => modalRoot().all("button").find((b) => b.attrs["aria-label"] === "Close")!;
const count = (method: string) => sent.filter((s) => s.method === method).length;

describe("the page", () => {
  it("draws the heading, the columns and the rows", async () => {
    list = [acct({ assigned: [{ userId: "u1", agent: "claude", userName: "Ann" }] }), acct({ id: "a2", name: "Old", kind: "openai-api-key", ready: false })];
    await show();
    expect(main().all("h1")[0]!.textContent).toBe("AI accounts");
    expect(main().all("th").map((e) => e.textContent)).toEqual(["Name", "Kind", "Used by", "State", "Fingerprint", "Created", "Actions"]);
    const created = new Date("2026-10-01T08:00:00.000Z").toLocaleString();
    expect(rows()[0]).toEqual(["Team key", "Claude API key", "Ann (Claude steps)", "ready", "0123456789abcdef", created, "Remove"]);
    expect(rows()[1]![1]).toBe("OpenAI API key");
    expect(rows()[1]![2]).toBe("nobody");
    expect(rows()[1]![3]).toBe("secret missing");
  });
  it("shows an empty text", async () => {
    await show();
    expect(main().textContent).toContain("No AI accounts yet.");
    expect(main().all("table")).toEqual([]);
  });
  it("shows Retry on a failed load, and loads again", async () => {
    getStatus = 500;
    await show();
    const retry = btn(main(), "Retry")!;
    expect(retry).toBeDefined();
    getStatus = 200;
    list = [acct()];
    retry.click();
    await vi.waitFor(() => expect(rows().length).toBe(1));
  });
  it("tells a 403 in words", async () => {
    getStatus = 403;
    await show();
    expect(main().textContent).toContain("Only an admin can see the AI accounts.");
  });
  it("has no Add or Remove when read-only", async () => {
    list = [acct()];
    await show({ readOnly: true });
    expect(btn(main(), "+ Add AI account")).toBeUndefined();
    expect(btn(main(), "Remove")).toBeUndefined();
  });
  it("drops an answer that arrives after the page was left", async () => {
    const rel: (() => void)[] = [];
    held.push(rel);
    list = [acct()];
    const p = show();
    await vi.waitFor(() => expect(count("GET")).toBe(1));
    // the page is left while the list is on its way: the answer must not draw
    (globalThis as any).location = { hash: "#/runs" };
    rel[0]!();
    await p;
    expect(main().all("table")).toEqual([]);
  });
  it("a page that was left does not stop the page that replaced it", async () => {
    const relA: (() => void)[] = [];
    const relB: (() => void)[] = [];
    held.push(relA);
    list = [acct()];
    const pA = show();
    await vi.waitFor(() => expect(count("GET")).toBe(1));
    held.push(relB);
    const pB = show();
    await vi.waitFor(() => expect(count("GET")).toBe(2));
    // the first page finishes now: its cleanup runs while the second page is still loading
    relA[0]!();
    const cleanupA = await pA;
    cleanupA();
    relB[0]!();
    await pB;
    expect(rows().length).toBe(1);
  });
});

describe("Add", () => {
  const open = async () => {
    await show();
    btn(main(), "+ Add AI account")!.click();
  };
  const fill = (name: string, secret: string) => {
    ctl("name").value = name;
    ctl("secret").value = secret;
  };

  it("has a label for each field and a password input", async () => {
    await open();
    expect(ctl("secret").attrs.type).toBe("password");
    for (const n of ["name", "kind", "secret"]) expect(ctl(n).closest("label")).toBeTruthy();
    expect(ctl("kind").all("option").map((o) => o.textContent)).toEqual(["Claude API key", "Claude token (Team or Enterprise)", "OpenAI API key"]);
  });
  it("checks the name and the secret before any call", async () => {
    await open();
    const before = sent.length;
    btn(modalRoot(), "Add")!.click();
    expect(alertText()).toBe("Fill in the name.");
    ctl("name").value = "x";
    btn(modalRoot(), "Add")!.click();
    expect(alertText()).toBe("Fill in the secret.");
    expect(sent.length).toBe(before);
  });
  it("posts name, kind and secret, closes, reloads and shows the secret nowhere", async () => {
    await open();
    fill("Team key", FAKE_SECRET);
    ctl("kind").value = "claude-oauth-token";
    list = [acct()];
    btn(modalRoot(), "Add")!.click();
    await vi.waitFor(() => expect(rows().length).toBe(1));
    expect(sent.find((s) => s.method === "POST")).toEqual({ method: "POST", url: "/api/admin/ai-accounts", body: { name: "Team key", kind: "claude-oauth-token", secret: FAKE_SECRET } });
    expect(modalRoot().children.length).toBe(0);
    expect(main().textContent).not.toContain(FAKE_SECRET);
    expect(modalRoot().textContent).not.toContain(FAKE_SECRET);
  });
  it("shows a duplicate in the dialog, marks the name element, and a retry works", async () => {
    await open();
    fill("Team key", FAKE_SECRET);
    answers.push({ status: 409, error: "an AI account named Team key exists (name)" });
    btn(modalRoot(), "Add")!.click();
    await vi.waitFor(() => expect(alertText()).toContain("exists"));
    expect(ctl("name").attrs["aria-invalid"]).toBe("true");
    expect(modalRoot().children.length).toBeGreaterThan(0);
    ctl("name").value = "Other";
    btn(modalRoot(), "Add")!.click();
    await vi.waitFor(() => expect(modalRoot().children.length).toBe(0));
    expect(count("POST")).toBe(2);
  });
  it("reads the list again after a failed POST (a 500 can follow a saved change)", async () => {
    await open();
    fill("Team key", FAKE_SECRET);
    answers.push({ status: 500, error: "audit failed" });
    btn(modalRoot(), "Add")!.click();
    await vi.waitFor(() => expect(alertText()).toContain("audit failed"));
    expect(count("GET")).toBe(2);
  });
  it("ignores dismissal while the POST is pending", async () => {
    await open();
    fill("Team key", FAKE_SECRET);
    let release!: () => void;
    gate = new Promise<void>((r) => (release = r));
    btn(modalRoot(), "Add")!.click();
    await vi.waitFor(() => expect(count("POST")).toBe(1));
    closeX().click();
    expect(modalRoot().children.length).toBeGreaterThan(0);
    release();
    await vi.waitFor(() => expect(modalRoot().children.length).toBe(0));
  });
});

describe("Remove", () => {
  beforeEach(() => {
    list = [acct()];
  });
  const press = async () => {
    await show();
    btn(main(), "Remove")!.click();
  };
  it("asks first, and Cancel makes no call", async () => {
    await press();
    expect(modalRoot().textContent).toContain("Remove Team key?");
    btn(modalRoot(), "Cancel")!.click();
    await vi.waitFor(() => expect(modalRoot().children.length).toBe(0));
    expect(count("DELETE")).toBe(0);
  });
  it("sends the DELETE and loads again", async () => {
    await press();
    list = [];
    btn(modalRoot(), "Remove")!.click();
    await vi.waitFor(() => expect(main().textContent).toContain("No AI accounts yet."));
    expect(sent.find((s) => s.method === "DELETE")!.url).toBe("/api/admin/ai-accounts/a1");
  });
  it("toasts a 409 and loads again", async () => {
    await press();
    answers.push({ status: 409, error: "still used by Ann" });
    btn(modalRoot(), "Remove")!.click();
    await vi.waitFor(() => expect(count("GET")).toBe(2));
    expect(toastText()).toContain("still used by Ann");
    expect(rows().length).toBe(1);
  });
  it("leaves a new page untouched when the person left during the DELETE", async () => {
    await press();
    let release!: () => void;
    gate = new Promise<void>((r) => (release = r));
    btn(modalRoot(), "Remove")!.click();
    await vi.waitFor(() => expect(count("DELETE")).toBe(1));
    (globalThis as any).location = { hash: "#/users" };
    main().replaceChildren(document.createElement("p"));
    release();
    // the DELETE has finished when its toast shows; the page must not load again or draw
    await vi.waitFor(() => expect(toastText()).toContain("was removed"));
    expect(count("GET")).toBe(1);
    expect(main().all("table")).toEqual([]);
  });
});

describe("the wiring", () => {
  it("lists the page right after Credentials, for an admin only", () => {
    const labels = ia.subnavFor("admin", "administration").map((l: any) => l.label);
    expect(labels.indexOf("AI accounts")).toBe(labels.indexOf("Credentials") + 1);
    expect(auth.userHash("#/ai-accounts")).toBe("#/runs");
  });
  it("is routed in app.js, and the source is plain", () => {
    expect(readFileSync(new URL("../ui/app.js", import.meta.url), "utf8")).toContain('section === "ai-accounts"');
    const src = readFileSync(new URL("../ui/admin-ai-accounts.js", import.meta.url), "utf8");
    expect(src).not.toContain("innerHTML");
    expect(src.split("\n").length).toBeLessThan(500);
  });
  it("has the four API calls", async () => {
    await api.aiAccounts();
    await api.addAiAccount({ name: "n" });
    await api.removeAiAccount("a b");
    expect(sent.map((s) => `${s.method} ${s.url}`)).toEqual(["GET /api/admin/ai-accounts", "POST /api/admin/ai-accounts", "DELETE /api/admin/ai-accounts/a%20b"]);
  });
});
