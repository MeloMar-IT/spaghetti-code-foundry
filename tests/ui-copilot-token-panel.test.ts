import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { answerDialog } from "./helpers/confirm-dialog.js";
import { type FakeElement, installFakeDom } from "./helpers/fake-dom.js";

interface PanelModule {
  copilotTokenPanel: () => FakeElement;
}
interface ApiModule {
  COPILOT_TOKEN_TIMEOUT_MS: number;
}
interface FetchInit {
  method?: string;
  body?: string;
  signal?: unknown;
}
interface Sent {
  key: string;
  body: unknown;
  signal: unknown;
}
interface Reply {
  status?: number;
  body: unknown;
}

let restore: () => void;
let copilotTokenPanel: () => FakeElement;
let TIMEOUT_MS: number;
const realFetch = globalThis.fetch;
let status: unknown;
let putAnswer: () => Promise<Reply>;
let sent: Sent[];
// A value typed in the field: built at run time, so this file holds no token-shaped string.
const TYPED = "fake-" + "Zk9".repeat(8);

const modalRoot = (): FakeElement => (globalThis as unknown as { document: { getElementById: (id: string) => FakeElement } }).document.getElementById("modal-root");
const button = (root: FakeElement, text: string) => root.all("button").find((b) => b.textContent === text);
const shown = async (root: FakeElement, text: string) => vi.waitFor(() => expect(root.textContent).toContain(text));
const alerts = (root: FakeElement) => root.all("p").filter((p) => p.attrs.role === "alert");
const count = (key: string) => sent.filter((s) => s.key === key).length;
const waitForDialog = () => vi.waitFor(() => expect(modalRoot().children.length).toBeGreaterThan(0));

beforeAll(async () => {
  restore = installFakeDom();
  // The UI modules are plain JavaScript: the import is typed by hand, once, here.
  copilotTokenPanel = ((await import("../ui/copilot-token-panel.js" as string)) as PanelModule).copilotTokenPanel;
  TIMEOUT_MS = ((await import("../ui/api.js" as string)) as ApiModule).COPILOT_TOKEN_TIMEOUT_MS;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  restore();
});
beforeEach(() => {
  sent = [];
  status = { tokenSet: false };
  putAnswer = async () => ({ body: { tokenSet: true } });
  modalRoot().replaceChildren();
  const fakeFetch = async (url: string, init?: FetchInit) => {
    const key = `${init?.method ?? "GET"} ${url}`;
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    sent.push({ key, body, signal: init?.signal });
    const reply = (r: Reply) =>
      r.status ? { ok: false, status: r.status, statusText: "x", json: async () => r.body } : { ok: true, status: 200, statusText: "OK", headers: { get: () => null }, json: async () => r.body };
    if (key === "GET /api/admin/copilot" && status === "fail") return reply({ status: 500, body: { error: "x" } });
    if (key === "PUT /api/admin/copilot/token") return reply(await putAnswer());
    return reply({ body: key === "GET /api/admin/copilot" ? status : { removed: true } });
  };
  Object.assign(globalThis, { fetch: fakeFetch });
});

describe("the GitHub Copilot token panel", () => {
  it("shows that no token is stored, with a labelled password field and no alert", async () => {
    const root = copilotTokenPanel();
    await shown(root, "Token: not stored");
    const fields = root.all("input");
    expect(fields).toHaveLength(1);
    expect(fields[0]!.attrs.type).toBe("password");
    expect(fields[0]!.attrs.autocomplete).toBe("off");
    expect(fields[0]!.attrs.autofocus).toBeUndefined();
    expect(fields[0]!.parent?.tag).toBe("label");
    expect(fields[0]!.parent?.textContent).toContain("New token");
    expect(button(root, "Save")).toBeDefined();
    expect(button(root, "Remove")).toBeUndefined();
    expect(alerts(root)).toHaveLength(0);
  });

  it("saves the token, empties the field and never shows the value", async () => {
    const root = copilotTokenPanel();
    await shown(root, "Token: not stored");
    root.all("input")[0]!.value = TYPED;
    status = { tokenSet: true };
    button(root, "Save")!.click();
    await shown(root, "Token: stored");
    expect(sent.find((s) => s.key === "PUT /api/admin/copilot/token")?.body).toEqual({ token: TYPED });
    expect(root.all("input")[0]!.value).toBe("");
    expect(root.textContent).not.toContain(TYPED);
  });

  it("asks before it removes the token", async () => {
    status = { tokenSet: true };
    const root = copilotTokenPanel();
    await shown(root, "Token: stored");
    button(root, "Remove")!.click();
    await waitForDialog();
    expect(count("DELETE /api/admin/copilot/token")).toBe(0);
    status = { tokenSet: false };
    await answerDialog(true);
    await shown(root, "Token: not stored");
    expect(count("DELETE /api/admin/copilot/token")).toBe(1);
  });

  it("does not remove when the dialog is cancelled", async () => {
    status = { tokenSet: true };
    const root = copilotTokenPanel();
    await shown(root, "Token: stored");
    button(root, "Remove")!.click();
    await waitForDialog();
    await answerDialog(false);
    expect(count("DELETE /api/admin/copilot/token")).toBe(0);
    expect(root.textContent).toContain("Token: stored");
  });

  it("shows an alert for a failed save, keeps the field and reads the status again", async () => {
    putAnswer = async () => ({ status: 500, body: { error: "the token was not stored; see the server log" } });
    const root = copilotTokenPanel();
    await shown(root, "Token: not stored");
    root.all("input")[0]!.value = TYPED;
    button(root, "Save")!.click();
    await vi.waitFor(() => expect(alerts(root)).toHaveLength(1));
    expect(alerts(root)[0]!.textContent).toContain("not stored");
    expect(root.all("input")[0]!.value).toBe(TYPED);
    expect(count("GET /api/admin/copilot")).toBe(2);
    expect(sent.at(-1)!.key).toBe("GET /api/admin/copilot");
  });

  it("does not call an unconfirmed answer of the server a failure", async () => {
    putAnswer = async () => ({ status: 500, body: { error: "the token may have been stored, but the change could not be confirmed; see the server log" } });
    const root = copilotTokenPanel();
    await shown(root, "Token: not stored");
    button(root, "Save")!.click();
    await vi.waitFor(() => expect(alerts(root)).toHaveLength(1));
    expect(alerts(root)[0]!.textContent).toContain("may have been saved");
    expect(alerts(root)[0]!.textContent).not.toContain("was not saved");
    expect(count("GET /api/admin/copilot")).toBe(2);
  });

  it("does not call a lost answer a failure", async () => {
    putAnswer = async () => {
      throw new TypeError("network down");
    };
    const root = copilotTokenPanel();
    await shown(root, "Token: not stored");
    button(root, "Save")!.click();
    await vi.waitFor(() => expect(alerts(root)).toHaveLength(1));
    expect(alerts(root)[0]!.textContent).toContain("may have been saved");
    expect(alerts(root)[0]!.textContent).not.toContain("was not saved");
    expect(count("GET /api/admin/copilot")).toBe(2);
  });

  it("says the status is unknown when it cannot be read, and Retry loads it again", async () => {
    status = "fail";
    const root = copilotTokenPanel();
    await shown(root, "Token: unknown");
    expect(alerts(root)).toHaveLength(1);
    expect(root.textContent).not.toContain("Token: not stored");
    status = { tokenSet: false };
    button(root, "Retry")!.click();
    await shown(root, "Token: not stored");
    expect(alerts(root)).toHaveLength(0);
  });

  it("gives each of the three calls a time limit", async () => {
    status = { tokenSet: true };
    const root = copilotTokenPanel();
    await shown(root, "Token: stored");
    button(root, "Save")!.click();
    await vi.waitFor(() => expect(count("PUT /api/admin/copilot/token")).toBe(1));
    button(root, "Remove")!.click();
    await waitForDialog();
    await answerDialog(true);
    await vi.waitFor(() => expect(count("DELETE /api/admin/copilot/token")).toBe(1));
    expect(TIMEOUT_MS).toBeGreaterThan(0);
    const copilotCalls = sent.filter((s) => s.key.includes("/api/admin/copilot"));
    expect(copilotCalls.length).toBeGreaterThanOrEqual(3);
    for (const s of copilotCalls) expect(s.signal).toBeInstanceOf(AbortSignal);
  });
});
