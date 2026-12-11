import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_KINDS as SERVER_AGENT_KINDS, AI_ACCOUNT_KINDS } from "../src/auth/ai-accounts.js";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
// The "AI accounts" card of a user's page and its dialog. Unit tests with the fake DOM and a stubbed fetch.
let restore: () => void;
let ui: any;
let api: any;
beforeAll(async () => {
  restore = installFakeDom();
  ui = await import("../ui/user-ai-account.js" as string);
  api = (await import("../ui/api.js" as string)).api;
});
afterAll(() => restore());

const acct = (over: object = {}) => ({ id: "a1", name: "Team key", kind: "anthropic-api-key", created: "2026-10-01T08:00:00.000Z", fingerprint: "0123456789abcdef", ready: true, assigned: [], ...over });
const ann = { id: "u1", name: "Ann" };

describe("the kind lists", () => {
  it("equal the lists of the server", () => {
    expect(ui.AI_KINDS).toEqual([...AI_ACCOUNT_KINDS]);
    expect(ui.AGENT_KINDS).toEqual(SERVER_AGENT_KINDS);
  });
  it("have a text for every kind", () => {
    for (const k of AI_ACCOUNT_KINDS) expect(ui.KIND_TEXT[k]).toBeTruthy();
  });
});

describe("aiChoiceOf", () => {
  it("finds no account", () => {
    expect(ui.aiChoiceOf([acct()], "u1")).toEqual({ claude: null, codex: null });
    expect(ui.aiChoiceOf(null, "u1")).toEqual({ claude: null, codex: null });
  });
  it("finds the account of each agent and ignores other users", () => {
    const a = acct({ assigned: [{ userId: "u1", agent: "claude" }, { userId: "u2", agent: "codex" }] });
    const b = acct({ id: "a2", kind: "openai-api-key", assigned: [{ userId: "u1", agent: "codex" }] });
    const c = ui.aiChoiceOf([a, b], "u1");
    expect(c.claude.id).toBe("a1");
    expect(c.codex.id).toBe("a2");
  });
});

describe("aiOptions", () => {
  const list = [acct({ id: "b", name: "B key" }), acct({ id: "a", name: "A key" }), acct({ id: "o", name: "Open", kind: "openai-api-key" }), acct({ id: "n", name: "No secret", ready: false })];
  it("starts with Owner's setup and takes only the kinds of the agent", () => {
    expect(ui.aiOptions(list, "claude", "").map((o: any) => o.value)).toEqual(["", "a", "b"]);
    expect(ui.aiOptions(list, "codex", "").map((o: any) => o.value)).toEqual(["", "o"]);
    expect(ui.aiOptions(list, "claude", "")[0].label).toBe("Owner's setup");
  });
  it("keeps a current account that is not ready, marked", () => {
    const o = ui.aiOptions(list, "claude", "n");
    expect(o[o.length - 1]).toEqual({ value: "n", label: "No secret (secret missing)" });
  });
});

describe("aiChangeBody", () => {
  it("is null when nothing changed", () => {
    expect(ui.aiChangeBody({ claude: "a", codex: "" }, { claude: "a", codex: "" })).toBeNull();
  });
  it("holds only the changed agents, with null for Owner's setup", () => {
    expect(ui.aiChangeBody({ claude: "a", codex: "" }, { claude: "", codex: "" })).toEqual({ claude: null });
    expect(ui.aiChangeBody({ claude: "", codex: "" }, { claude: "", codex: "o" })).toEqual({ codex: "o" });
    expect(ui.aiChangeBody({ claude: "a", codex: "" }, { claude: "b", codex: "o" })).toEqual({ claude: "b", codex: "o" });
  });
});

const main = () => document.getElementById("main") as unknown as FakeElement;
const modalRoot = () => document.getElementById("modal-root") as unknown as FakeElement;
const sel = (name: string) => modalRoot().all("select").find((s) => s.attrs.name === name)!;
const saveBtn = () => modalRoot().all("button").find((b) => b.textContent === "Save")!;
const alertText = () => modalRoot().all("p").find((p) => p.attrs.role === "alert")!.textContent;

describe("the card", () => {
  it("shows the names, or Owner's setup", () => {
    const a = acct({ assigned: [{ userId: "u1", agent: "claude" }] });
    const card = ui.aiAccountCard(ann, [a], { onChange: () => {} });
    expect(card.textContent).toContain("Claude steps");
    expect(card.textContent).toContain("Team key");
    expect(card.textContent).toContain("Owner's setup");
    expect(card.all("button").map((b: FakeElement) => b.textContent)).toEqual(["Change AI accounts"]);
  });
  it("says not available and has no button when the list is missing", () => {
    const card = ui.aiAccountCard(ann, null, { onChange: () => {} });
    // both rows keep their own "not available": one node cannot sit in two rows
    expect(card.textContent.split("not available").length - 1).toBe(2);
    expect(card.textContent).toContain("Claude steps");
    expect(card.textContent).toContain("Codex steps");
    expect(card.all("button")).toEqual([]);
  });
  it("has no button when read-only", () => {
    expect(ui.aiAccountCard(ann, [], { readOnly: true }).all("button")).toEqual([]);
  });
});

describe("the dialog", () => {
  const realFetch = globalThis.fetch;
  let sent: { method: string; url: string; body: any }[];
  let answers: { status: number; error: string }[];
  let gate: Promise<void> | undefined;
  let fresh: any[];
  beforeEach(() => {
    sent = [];
    answers = [];
    gate = undefined;
    fresh = [];
    modalRoot().replaceChildren();
    (document as any).listeners.keydown = [];
    (globalThis as any).fetch = async (url: string, init: { method: string; body?: string }) => {
      sent.push({ method: init.method, url, body: init.body ? JSON.parse(init.body) : undefined });
      if (gate) await gate;
      const a = answers.shift();
      if (a) return { ok: false, status: a.status, statusText: "x", json: async () => ({ error: a.error }) };
      return { ok: true, status: 200, statusText: "x", json: async () => ({ ok: true }) };
    };
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const list = () => [acct(), acct({ id: "a2", name: "Codex key", kind: "openai-api-key" })];
  const open = (accounts: any[] = list()) => {
    const done = ui.aiAccountDialog(ann, accounts, { reloadAccounts: async () => fresh });
    return done;
  };

  it("sends only the changed field, with null for Owner's setup", async () => {
    const done = open([acct({ assigned: [{ userId: "u1", agent: "claude" }] }), acct({ id: "a2", kind: "openai-api-key" })]);
    sel("claude").value = "";
    saveBtn().click();
    expect(await done).toBeTruthy();
    expect(sent).toEqual([{ method: "PUT", url: "/api/users/u1/ai-account", body: { claude: null } }]);
  });

  it("closes without a call when nothing changed", async () => {
    const done = open();
    saveBtn().click();
    expect(await done).toBeUndefined();
    expect(sent).toEqual([]);
  });

  it("shows an error in the alert line, marks the select, and a retry works", async () => {
    answers.push({ status: 409, error: "the codex account must be an OpenAI key" });
    fresh = list();
    const done = open();
    sel("codex").value = "a2";
    saveBtn().click();
    await vi.waitFor(() => expect(alertText()).toContain("codex"));
    expect(sel("codex").attrs["aria-invalid"]).toBe("true");
    expect(modalRoot().children.length).toBeGreaterThan(0);
    expect(saveBtn().attrs.disabled).toBeFalsy();
    sel("codex").value = "a2";
    saveBtn().click();
    expect(await done).toBeTruthy();
    expect(sent.length).toBe(2);
  });

  it("does not throw for an error that names no field", async () => {
    answers.push({ status: 400, error: "bad request" });
    const done = open();
    sel("claude").value = "a1";
    saveBtn().click();
    await vi.waitFor(() => expect(alertText()).toBe("bad request"));
    modalRoot().all("button").find((b) => b.attrs["aria-label"] === "Close")!.click();
    expect(await done).toBeUndefined();
  });

  it("ignores Escape while the request is pending", async () => {
    let release!: () => void;
    gate = new Promise<void>((r) => (release = r));
    const done = open();
    sel("claude").value = "a1";
    saveBtn().click();
    await vi.waitFor(() => expect(sent.length).toBe(1));
    modalRoot().all("button").find((b) => b.attrs["aria-label"] === "Close")!.click();
    expect(modalRoot().children.length).toBeGreaterThan(0);
    release();
    expect(await done).toBeTruthy();
  });

  it("takes the baseline from the new list after a failed save", async () => {
    // the save failed with a 500, but the server had stored it: the list now says claude is a1
    answers.push({ status: 500, error: "audit failed" });
    fresh = [acct({ assigned: [{ userId: "u1", agent: "claude" }] }), acct({ id: "a2", kind: "openai-api-key" })];
    const done = open();
    sel("claude").value = "a1";
    saveBtn().click();
    await vi.waitFor(() => expect(alertText()).toContain("audit failed"));
    // the baseline is read again before Save is usable: wait for that, then save
    await vi.waitFor(() => expect(saveBtn().attrs.disabled).toBeFalsy());
    saveBtn().click(); // nothing differs from the new baseline: no second call
    expect(await done).toBeUndefined();
    expect(sent.length).toBe(1);
  });

  it("is wired to the API call", async () => {
    await api.setUserAiAccount("u 1", { codex: null });
    expect(sent[0]).toEqual({ method: "PUT", url: "/api/users/u%201/ai-account", body: { codex: null } });
  });
});

describe("the source", () => {
  it("builds no html text", () => {
    expect(readFileSync(new URL("../ui/user-ai-account.js", import.meta.url), "utf8")).not.toContain("innerHTML");
  });
});
