import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { answerDialog } from "./helpers/confirm-dialog.js";
import { type FakeElement, installFakeDom } from "./helpers/fake-dom.js";

interface PanelModule {
  deployTokenPanel: (o?: { readOnly?: boolean }) => FakeElement;
}
interface ApiModule {
  DEPLOY_TOKEN_TIMEOUT_MS: number;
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
let deployTokenPanel: PanelModule["deployTokenPanel"];
let TIMEOUT_MS: number;
const realFetch = globalThis.fetch;
let status: unknown;
let putAnswer: () => Promise<Reply>;
let sent: Sent[];
// A value typed in the field: built at run time, so this file holds no token-shaped string.
const TYPED = "fake-" + "Zk9".repeat(8);
const GET = "GET /api/admin/deploy";
const PUT = "PUT /api/admin/deploy/token";
const DELETE = "DELETE /api/admin/deploy/token";

const modalRoot = (): FakeElement => (globalThis as unknown as { document: { getElementById: (id: string) => FakeElement } }).document.getElementById("modal-root");
const button = (root: FakeElement, text: string) => root.all("button").find((b) => b.textContent === text);
const shown = async (root: FakeElement, text: string) => vi.waitFor(() => expect(root.textContent).toContain(text));
const alerts = (root: FakeElement) => root.all("p").filter((p) => p.attrs.role === "alert");
const count = (key: string) => sent.filter((s) => s.key === key).length;
const waitForDialog = () => vi.waitFor(() => expect(modalRoot().children.length).toBeGreaterThan(0));

beforeAll(async () => {
  restore = installFakeDom();
  // The UI modules are plain JavaScript: the import is typed by hand, once, here.
  deployTokenPanel = ((await import("../ui/deploy-token-panel.js" as string)) as PanelModule).deployTokenPanel;
  TIMEOUT_MS = ((await import("../ui/api.js" as string)) as ApiModule).DEPLOY_TOKEN_TIMEOUT_MS;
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
    if (key === GET && status === "fail") return reply({ status: 500, body: { error: "x" } });
    if (key === PUT) return reply(await putAnswer());
    return reply({ body: key === GET ? status : { removed: true } });
  };
  Object.assign(globalThis, { fetch: fakeFetch });
});

describe("the deploy token panel", () => {
  it("shows that no token is set, with one labelled password field and no alert", async () => {
    const root = deployTokenPanel();
    await shown(root, "Deploy token: not set");
    const fields = root.all("input");
    expect(fields).toHaveLength(1);
    expect(fields[0]!.attrs.type).toBe("password");
    expect(fields[0]!.attrs.autocomplete).toBe("off");
    expect(fields[0]!.attrs.autofocus).toBeUndefined();
    expect(fields[0]!.parent?.tag).toBe("label");
    expect(fields[0]!.parent?.textContent).toContain("New deploy token");
    expect(button(root, "Store")).toBeDefined();
    expect(button(root, "Remove")).toBeUndefined();
    expect(alerts(root)).toHaveLength(0);
  });

  it("stores the token, empties the field and never shows the value", async () => {
    const root = deployTokenPanel();
    await shown(root, "Deploy token: not set");
    root.all("input")[0]!.value = TYPED;
    status = { tokenSet: true };
    button(root, "Store")!.click();
    await shown(root, "Deploy token: set");
    expect(sent.find((s) => s.key === PUT)?.body).toEqual({ token: TYPED });
    expect(root.all("input")[0]!.value).toBe("");
    expect(root.textContent).not.toContain(TYPED);
  });

  it("asks before it removes the token", async () => {
    status = { tokenSet: true };
    const root = deployTokenPanel();
    await shown(root, "Deploy token: set");
    button(root, "Remove")!.click();
    await waitForDialog();
    expect(count(DELETE)).toBe(0);
    status = { tokenSet: false };
    await answerDialog(true);
    await shown(root, "Deploy token: not set");
    expect(count(DELETE)).toBe(1);
  });

  it("does not remove when the dialog is cancelled", async () => {
    status = { tokenSet: true };
    const root = deployTokenPanel();
    await shown(root, "Deploy token: set");
    button(root, "Remove")!.click();
    await waitForDialog();
    await answerDialog(false);
    expect(count(DELETE)).toBe(0);
    expect(root.textContent).toContain("Deploy token: set");
  });

  it("shows an alert for a failed store, keeps the field and reads the status again", async () => {
    putAnswer = async () => ({ status: 500, body: { error: "the token was not stored; see the server log" } });
    const root = deployTokenPanel();
    await shown(root, "Deploy token: not set");
    root.all("input")[0]!.value = TYPED;
    button(root, "Store")!.click();
    await vi.waitFor(() => expect(alerts(root)).toHaveLength(1));
    expect(alerts(root)[0]!.textContent).toContain("not stored");
    expect(root.all("input")[0]!.value).toBe(TYPED);
    expect(count(GET)).toBe(2);
    expect(sent.at(-1)!.key).toBe(GET);
  });

  it("does not call an unconfirmed answer of the server a failure", async () => {
    putAnswer = async () => ({ status: 500, body: { error: "the token may have been stored, but the change could not be confirmed; see the server log" } });
    const root = deployTokenPanel();
    await shown(root, "Deploy token: not set");
    button(root, "Store")!.click();
    await vi.waitFor(() => expect(alerts(root)).toHaveLength(1));
    expect(alerts(root)[0]!.textContent).toContain("may have been stored");
    expect(alerts(root)[0]!.textContent).not.toContain("was not stored");
    expect(count(GET)).toBe(2);
  });

  it("does not call a lost answer a failure", async () => {
    putAnswer = async () => {
      throw new TypeError("network down");
    };
    const root = deployTokenPanel();
    await shown(root, "Deploy token: not set");
    button(root, "Store")!.click();
    await vi.waitFor(() => expect(alerts(root)).toHaveLength(1));
    expect(alerts(root)[0]!.textContent).toContain("may have been stored");
    expect(count(GET)).toBe(2);
  });

  it("says that the server did not answer in time", async () => {
    putAnswer = async () => {
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    };
    const root = deployTokenPanel();
    await shown(root, "Deploy token: not set");
    button(root, "Store")!.click();
    await vi.waitFor(() => expect(alerts(root)).toHaveLength(1));
    expect(alerts(root)[0]!.textContent).toContain("did not answer in time");
  });

  it("says the status is unknown when it cannot be read, and Retry loads it again", async () => {
    status = "fail";
    const root = deployTokenPanel();
    await shown(root, "Deploy token: unknown");
    expect(alerts(root)).toHaveLength(1);
    expect(root.textContent).not.toContain("Deploy token: not set");
    status = { tokenSet: false };
    button(root, "Retry")!.click();
    await shown(root, "Deploy token: not set");
    expect(alerts(root)).toHaveLength(0);
  });

  it("shows only the status in a read-only view", async () => {
    status = { tokenSet: true };
    const root = deployTokenPanel({ readOnly: true });
    await shown(root, "Deploy token: set");
    expect(root.all("input")).toHaveLength(0);
    expect(root.all("button")).toHaveLength(0);
  });

  it("gives each of the three calls a time limit", async () => {
    status = { tokenSet: true };
    const root = deployTokenPanel();
    await shown(root, "Deploy token: set");
    button(root, "Store")!.click();
    await vi.waitFor(() => expect(count(PUT)).toBe(1));
    await vi.waitFor(() => expect(button(root, "Remove")).toBeDefined());
    button(root, "Remove")!.click();
    await waitForDialog();
    await answerDialog(true);
    await vi.waitFor(() => expect(count(DELETE)).toBe(1));
    expect(TIMEOUT_MS).toBeGreaterThan(0);
    const calls = sent.filter((s) => s.key.includes("/api/admin/deploy"));
    expect(calls.length).toBeGreaterThanOrEqual(3);
    for (const s of calls) expect(s.signal).toBeInstanceOf(AbortSignal);
  });
});
