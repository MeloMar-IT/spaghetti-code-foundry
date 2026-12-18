import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { answerDialog } from "./helpers/confirm-dialog.js";
import { type FakeElement, installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let mailPanel: (o?: { readOnly?: boolean }) => { el: FakeElement; refresh: () => Promise<void> };
let mailTestText: (r: unknown) => string;
const realFetch = globalThis.fetch;
let state: { enabled: boolean; passwordSet: boolean } | "fail";
let testAnswer: { status: number; body: unknown };
let sent: { key: string; body: any }[];

beforeAll(async () => {
  restore = installFakeDom();
  ({ mailPanel, mailTestText } = (await import("../ui/mail-panel.js" as string)) as any);
});
afterAll(() => {
  globalThis.fetch = realFetch;
  restore();
});
beforeEach(() => {
  sent = [];
  state = { enabled: true, passwordSet: false };
  testAnswer = { status: 200, body: { sent: true, to: "admin@example.invalid" } };
  (document as any).getElementById("modal-root").replaceChildren();
  (globalThis as any).fetch = async (url: string, init?: { method?: string; body?: string }) => {
    const key = `${init?.method ?? "GET"} ${url}`;
    sent.push({ key, body: init?.body ? JSON.parse(init.body) : undefined });
    const reply = (status: number, body: unknown) => ({ ok: status === 200, status, statusText: "x", headers: { get: () => null }, json: async () => body });
    if (key === "GET /api/admin/mail") return state === "fail" ? reply(500, { error: "x" }) : reply(200, state);
    if (key === "POST /api/admin/mail/test") return reply(testAnswer.status, testAnswer.body);
    return reply(200, {});
  };
});

const button = (root: FakeElement, text: string) => root.all("button").find((b) => b.textContent === text);
const shown = async (root: FakeElement, text: string) => vi.waitFor(() => expect(root.textContent).toContain(text));

describe("the E-mail panel", () => {
  it("has a labelled password field without autofocus", async () => {
    const { el } = mailPanel();
    await shown(el, "Password: not set");
    const field = el.all("input")[0]!;
    expect(field.attrs.type).toBe("password");
    expect(field.attrs.autofocus).toBeUndefined();
    expect(field.parent?.tag).toBe("label");
    expect(field.parent?.textContent).toContain("New password");
    expect(button(el, "Remove password")).toBeUndefined();
  });

  it("saves the password and empties the field", async () => {
    const { el } = mailPanel();
    await shown(el, "Password: not set");
    const field = el.all("input")[0] as any;
    field.value = "fake-password-placeholder";
    state = { enabled: true, passwordSet: true };
    button(el, "Save password")!.click();
    await shown(el, "Password: set");
    expect(sent.find((s) => s.key === "PUT /api/admin/mail/password")?.body).toEqual({ password: "fake-password-placeholder" });
    expect(field.value).toBe("");
  });

  it("asks before it removes the password", async () => {
    state = { enabled: true, passwordSet: true };
    const { el } = mailPanel();
    await shown(el, "Password: set");
    button(el, "Remove password")!.click();
    expect(sent.some((s) => s.key.startsWith("DELETE"))).toBe(false);
    await answerDialog("Remove");
    await vi.waitFor(() => expect(sent.some((s) => s.key === "DELETE /api/admin/mail/password")).toBe(true));
  });

  it("shows the result of a test, and an HTTP error", async () => {
    const { el } = mailPanel();
    await shown(el, "Password: not set");
    button(el, "Send test e-mail")!.click();
    await shown(el, "Sent to admin@example.invalid.");
    testAnswer = { status: 409, body: { error: "a test e-mail is being sent; wait for it to finish" } };
    button(el, "Send test e-mail")!.click();
    await shown(el, "wait for it to finish");
  });

  it("words the three results", () => {
    expect(mailTestText({ sent: true, to: "a@example.invalid" })).toBe("Sent to a@example.invalid.");
    expect(mailTestText({ sent: false, error: "no" })).toBe("Not sent: no");
    expect(mailTestText({ sent: false, error: "maybe", unconfirmed: true })).toBe("Not confirmed: maybe");
    expect(mailTestText({})).toContain("Not confirmed:");
  });

  it("does not claim a test was not sent when a server error answers", async () => {
    const { el } = mailPanel();
    await shown(el, "Password: not set");
    testAnswer = { status: 502, body: {} };
    button(el, "Send test e-mail")!.click();
    await shown(el, "Not confirmed:");
    expect(el.textContent).not.toContain("not sent");
  });

  it("says not confirmed when the connection is lost after the server took the request (real HTTP)", async () => {
    const taken: string[] = [];
    const server = createServer((req, res) => {
      if (req.url !== "/api/admin/mail/test") return void res.setHeader("content-type", "application/json").end(JSON.stringify(state));
      // the server has the request (it would now send the e-mail); the answer never arrives
      taken.push(req.method!);
      req.socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    (globalThis as any).fetch = (url: string, init?: RequestInit) => realFetch(base + url, init);
    try {
      const { el } = mailPanel();
      await shown(el, "Password: not set");
      button(el, "Send test e-mail")!.click();
      await shown(el, "Not confirmed:");
      expect(el.textContent).toContain("may or may not arrive");
      expect(el.textContent).not.toContain("not sent");
      expect(taken.length).toBeGreaterThan(0);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("gives the test call a time limit above the longest SMTP conversation", async () => {
    const { MAIL_TEST_TIMEOUT_MS } = (await import("../ui/api.js" as string)) as { MAIL_TEST_TIMEOUT_MS: number };
    const { SMTP_MAX_WAITS, SMTP_TIMEOUT_MS } = await import("../src/mail/smtp.js");
    expect(MAIL_TEST_TIMEOUT_MS).toBeGreaterThanOrEqual(SMTP_MAX_WAITS * SMTP_TIMEOUT_MS + 30_000);
    const signals: unknown[] = [];
    const inner = (globalThis as any).fetch;
    (globalThis as any).fetch = async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") signals.push(init.signal);
      return inner(url, init);
    };
    const { el } = mailPanel();
    await shown(el, "Password: not set");
    button(el, "Send test e-mail")!.click();
    await vi.waitFor(() => expect(signals.length).toBe(1));
    expect(signals[0]).toBeInstanceOf(AbortSignal);
  });

  it("says 'Not confirmed' and turns the button on again when the time limit passes", async () => {
    const inner = (globalThis as any).fetch;
    (globalThis as any).fetch = async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") throw new DOMException("x", "TimeoutError");
      return inner(url, init);
    };
    const { el } = mailPanel();
    await shown(el, "Password: not set");
    button(el, "Send test e-mail")!.click();
    await shown(el, "Not confirmed:");
    expect(el.textContent).toContain("may or may not arrive");
    expect(el.textContent).not.toContain("not sent");
    expect((button(el, "Send test e-mail") as any).disabled).toBe(false);
  });

  it("shows nothing when the state cannot be loaded", async () => {
    state = "fail";
    const { el, refresh } = mailPanel();
    await refresh();
    expect(el.textContent).toBe("");
  });

  it("turns the test button on and off when it loads again", async () => {
    state = { enabled: false, passwordSet: false };
    const { el, refresh } = mailPanel();
    await shown(el, "E-mail is off");
    expect((button(el, "Send test e-mail") as any).disabled).toBe(true);
    state = { enabled: true, passwordSet: false };
    await refresh();
    expect((button(el, "Send test e-mail") as any).disabled).toBe(false);
    expect(el.textContent).not.toContain("E-mail is off");
  });
});
