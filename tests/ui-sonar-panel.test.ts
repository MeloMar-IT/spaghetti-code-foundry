import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { answerDialog } from "./helpers/confirm-dialog.js";
import { type FakeElement, installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let sonarPanel: (o?: { readOnly?: boolean }) => FakeElement;
const realFetch = globalThis.fetch;
let answer: unknown;
let sent: { key: string; body: any }[];
let checkAnswer: () => Promise<{ status?: number; body: unknown }>;
let sonarCheckText: (r: unknown) => string;

beforeAll(async () => {
  restore = installFakeDom();
  ({ sonarPanel, sonarCheckText } =(await import("../ui/sonar-panel.js" as string)) as any);
});
afterAll(() => {
  globalThis.fetch = realFetch;
  restore();
});
beforeEach(() => {
  sent = [];
  answer = { tokenSet: false };
  checkAnswer = async () => ({ body: { state: "reachable", message: "SonarQube 10.7 is up" } });
  (document as any).getElementById("modal-root").replaceChildren();
  (globalThis as any).fetch = async (url: string, init?: { method?: string; body?: string }) => {
    const key = `${init?.method ?? "GET"} ${url}`;
    sent.push({ key, body: init?.body ? JSON.parse(init.body) : undefined });
    if (key === "GET /api/admin/sonar" && answer === "fail") return { ok: false, status: 500, statusText: "x", json: async () => ({ error: "x" }) };
    if (key === "POST /api/admin/sonar/check") {
      const r = await checkAnswer();
      if (r.status) return { ok: false, status: r.status, statusText: "x", json: async () => r.body };
      return { ok: true, status: 200, statusText: "OK", headers: { get: () => null }, json: async () => r.body };
    }
    return { ok: true, status: 200, statusText: "OK", headers: { get: () => null }, json: async () => (key === "GET /api/admin/sonar" ? answer : {}) };
  };
});

const button = (root: FakeElement, text: string) => root.all("button").find((b) => b.textContent === text);
const shown = async (root: FakeElement, text: string) => vi.waitFor(() => expect(root.textContent).toContain(text));

describe("the SonarQube token panel", () => {
  it("shows that no token is set, with a labelled password field", async () => {
    const root = sonarPanel();
    await shown(root, "Token: not set");
    const fields = root.all("input");
    expect(fields).toHaveLength(1);
    expect(fields[0]!.attrs.type).toBe("password");
    expect(fields[0]!.attrs.autocomplete).toBe("off");
    expect(fields[0]!.attrs.autofocus).toBeUndefined();
    expect(fields[0]!.parent?.tag).toBe("label");
    expect(fields[0]!.parent?.textContent).toContain("New token");
    expect(button(root, "Save token")).toBeDefined();
    expect(button(root, "Remove token")).toBeUndefined();
  });

  it("saves the token and empties the field", async () => {
    const root = sonarPanel();
    await shown(root, "Token: not set");
    root.all("input")[0]!.value = "typed-value";
    answer = { tokenSet: true, tokenSetAt: "2026-12-10T10:00:00.000Z" };
    button(root, "Save token")!.click();
    await shown(root, "Token: set on 2026-12-10");
    expect(sent.find((s) => s.key === "PUT /api/admin/sonar/token")?.body).toEqual({ token: "typed-value" });
    expect(root.all("input")[0]!.value).toBe("");
  });

  it("asks before it removes the token", async () => {
    answer = { tokenSet: true, tokenSetAt: "2026-12-10T10:00:00.000Z" };
    const root = sonarPanel();
    await shown(root, "Token: set on 2026-12-10");
    button(root, "Remove token")!.click();
    await vi.waitFor(() => expect((document as any).getElementById("modal-root").children.length).toBeGreaterThan(0));
    expect(sent.some((s) => s.key === "DELETE /api/admin/sonar/token")).toBe(false);
    answer = { tokenSet: false };
    await answerDialog(true);
    await shown(root, "Token: not set");
    expect(sent.some((s) => s.key === "DELETE /api/admin/sonar/token")).toBe(true);
  });

  it("has no field and no button when read-only", async () => {
    const root = sonarPanel({ readOnly: true });
    await shown(root, "Token: not set");
    expect(root.all("input")).toHaveLength(0);
    expect(root.all("button")).toHaveLength(0);
    expect(button(root, "Check connection")).toBeUndefined();
  });

  it("shows Checking… while the check runs, then the answer in a status line", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((ok) => void (release = ok));
    checkAnswer = async () => {
      await gate;
      return { body: { state: "reachable", message: "SonarQube 10.7 is up" } };
    };
    const root = sonarPanel();
    await shown(root, "Token: not set");
    const check = button(root, "Check connection")!;
    check.click();
    await vi.waitFor(() => expect(check.textContent).toBe("Checking…"));
    expect(check.disabled).toBe(true);
    release();
    await shown(root, "Reachable: SonarQube 10.7 is up");
    expect(root.all("p").find((p) => p.textContent.startsWith("Reachable"))?.attrs.role).toBe("status");
    expect(check.textContent).toBe("Check connection");
    expect(check.disabled).toBe(false);
  });

  it("shows an answer of each state", async () => {
    const root = sonarPanel();
    await shown(root, "Token: not set");
    for (const [state, label] of [["wrong-token", "Wrong token"], ["missing-rights", "Missing rights"], ["unreachable", "Not reachable"]]) {
      checkAnswer = async () => ({ body: { state, message: "m" } });
      button(root, "Check connection")!.click();
      await shown(root, `${label}: m`);
    }
  });

  it("shows a refused check as an alert", async () => {
    checkAnswer = async () => ({ status: 400, body: { error: "set the SonarQube server address in Settings first" } });
    const root = sonarPanel();
    await shown(root, "Token: not set");
    button(root, "Check connection")!.click();
    await vi.waitFor(() => expect(root.all("p").some((p) => p.attrs.role === "alert")).toBe(true));
  });

  it("ignores a check that finishes after the token was removed", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((ok) => void (release = ok));
    checkAnswer = async () => {
      await gate;
      return { body: { state: "reachable", message: "late" } };
    };
    answer = { tokenSet: true, tokenSetAt: "2026-12-10T10:00:00.000Z" };
    const root = sonarPanel();
    await shown(root, "Token: set on 2026-12-10");
    button(root, "Check connection")!.click();
    await vi.waitFor(() => expect(sent.some((s) => s.key === "POST /api/admin/sonar/check")).toBe(true));
    button(root, "Remove token")!.click();
    answer = { tokenSet: false };
    await vi.waitFor(() => expect((document as any).getElementById("modal-root").children.length).toBeGreaterThan(0));
    await answerDialog(true);
    await shown(root, "Token: not set");
    release();
    await vi.waitFor(() => expect(button(root, "Check connection")!.disabled).toBe(false));
    await Promise.resolve();
    expect(root.textContent).not.toContain("Reachable");
    expect(root.textContent).not.toContain("late");
  });

  it("gives a fallback text for an answer it does not know", () => {
    expect(sonarCheckText({})).toBe("The check gave no answer that can be shown.");
    expect(sonarCheckText({ state: "toString", message: "x" })).toBe("The check gave no answer that can be shown.");
  });

  const alerts = (root: FakeElement) => root.all("p").filter((p) => p.attrs.role === "alert").map((p) => p.textContent);
  const ok = (body: unknown) => ({ ok: true, status: 200, statusText: "OK", headers: { get: () => null }, json: async () => body });
  const SET = { tokenSet: true, tokenSetAt: "2026-12-10T10:00:00.000Z" };
  /** Answers some calls from `handle`; `undefined` leaves the call to the usual fake. */
  const override = (handle: (key: string) => Promise<unknown> | undefined) => {
    const usual = globalThis.fetch as any;
    (globalThis as any).fetch = (url: string, init?: { method?: string }) => {
      const key = `${init?.method ?? "GET"} ${url}`;
      const own = handle(key);
      if (!own) return usual(url, init);
      sent.push({ key, body: undefined });
      return own;
    };
  };
  const removes = () => override((key) => (key === "DELETE /api/admin/sonar/token" ? Promise.resolve(ok({ removed: true })) : undefined));
  const removeToken = async (root: FakeElement) => {
    button(root, "Remove token")!.click();
    await vi.waitFor(() => expect((document as any).getElementById("modal-root").children.length).toBeGreaterThan(0));
    await answerDialog(true);
  };
  const save = (root: FakeElement) => {
    root.all("input")[0]!.value = "typed-value";
    button(root, "Save token")!.click();
  };
  const late = () => Object.assign(new Error("late"), { name: "TimeoutError" });

  it("shows an unknown status with a retry when the first read fails", async () => {
    answer = "fail";
    const root = sonarPanel();
    await shown(root, "Token: unknown");
    expect(alerts(root)).toHaveLength(1);
    answer = { tokenSet: false };
    button(root, "Retry")!.click();
    await shown(root, "Token: not set");
    expect(alerts(root)).toEqual([]);
    expect(button(root, "Retry")).toBeUndefined();
  });

  it("shows an unknown status for an answer it does not expect", async () => {
    answer = { x: 1 };
    const root = sonarPanel();
    await shown(root, "Token: unknown");
    expect(alerts(root)).toEqual(["The token status could not be loaded."]);
  });

  it("shows the removed state when the refresh fails", async () => {
    answer = SET;
    const root = sonarPanel();
    await shown(root, "Token: set on 2026-12-10");
    removes();
    answer = "fail";
    await removeToken(root);
    await shown(root, "may be out of date");
    expect(root.textContent).toContain("Token: not set");
    expect(button(root, "Retry")).toBeDefined();
  });

  it("ignores an earlier load that answers after a remove", async () => {
    answer = SET;
    const root = sonarPanel();
    await shown(root, "Token: set on 2026-12-10");
    removes();
    // a save whose refresh fails leaves the panel out of date, with Retry
    answer = "fail";
    save(root);
    await shown(root, "may be out of date");
    let release: () => void = () => undefined;
    const gate = new Promise<void>((done) => void (release = done));
    let held = false;
    let read = false;
    override((key) => {
      if (held || key !== "GET /api/admin/sonar") return undefined;
      held = true;
      return gate.then(() => ({ ...ok(SET), json: async () => ((read = true), SET) }));
    });
    button(root, "Retry")!.click();
    answer = { tokenSet: false };
    await removeToken(root);
    await shown(root, "Token: not set");
    release();
    await vi.waitFor(() => expect(read).toBe(true));
    await new Promise((done) => setImmediate(done));
    expect(root.textContent).toContain("Token: not set");
    expect(root.textContent).not.toContain("Token: set");
  });

  it.each([
    ["the request", () => Promise.reject(late())],
    ["the body", () => Promise.resolve({ ...ok({}), json: () => Promise.reject(late()) })],
  ])("says that a save may have worked when %s times out", async (_name, put) => {
    const root = sonarPanel();
    await shown(root, "Token: not set");
    override((key) => (key === "PUT /api/admin/sonar/token" ? put() : undefined));
    save(root);
    await shown(root, "The server did not answer in time. The token may have been saved.");
    expect(sent.map((s) => s.key).slice(-2)).toEqual(["PUT /api/admin/sonar/token", "GET /api/admin/sonar"]);
    expect(root.textContent).not.toContain("was not saved");
    expect(root.all("input")[0]!.value).toBe("typed-value");
  });

  it("says that an unconfirmed save may have worked", async () => {
    const root = sonarPanel();
    await shown(root, "Token: not set");
    const unconfirmed = { ok: false, status: 500, statusText: "x", json: async () => ({ error: "x", stored: "unknown" }) };
    override((key) => (key === "PUT /api/admin/sonar/token" ? Promise.resolve(unconfirmed) : undefined));
    save(root);
    await shown(root, "The token may have been saved.");
    expect(root.textContent).not.toContain("was not saved");
  });

  it("says that a save may have worked when the connection is lost", async () => {
    const root = sonarPanel();
    await shown(root, "Token: not set");
    override((key) => (key === "PUT /api/admin/sonar/token" ? Promise.reject(new TypeError("fetch failed")) : undefined));
    save(root);
    await shown(root, "The connection to the server was lost before it answered. The token may have been saved.");
    expect(sent.map((s) => s.key).slice(-2)).toEqual(["PUT /api/admin/sonar/token", "GET /api/admin/sonar"]);
    expect(root.textContent).not.toContain("was not saved");
    expect(root.all("input")[0]!.value).toBe("typed-value");
  });

  it("says that a removal may have worked when the connection is lost", async () => {
    answer = { tokenSet: true, tokenSetAt: "2026-12-10T10:00:00.000Z" };
    const root = sonarPanel();
    await shown(root, "Token: set on 2026-12-10");
    override((key) => (key === "DELETE /api/admin/sonar/token" ? Promise.reject(new TypeError("fetch failed")) : undefined));
    await removeToken(root);
    await shown(root, "The connection to the server was lost before it answered. The token may have been removed.");
    expect(root.textContent).not.toContain("was not removed");
  });

  it("says that an unconfirmed removal may have worked", async () => {
    answer = SET;
    const root = sonarPanel();
    await shown(root, "Token: set on 2026-12-10");
    const unconfirmed = { ok: false, status: 500, statusText: "x", json: async () => ({ error: "x", removed: "unknown" }) };
    override((key) => (key === "DELETE /api/admin/sonar/token" ? Promise.resolve(unconfirmed) : undefined));
    await removeToken(root);
    await shown(root, "The token may have been removed. The Keychain could not confirm it.");
    expect(root.textContent).not.toContain("was not removed");
  });

  it("keeps the plain wording for a complete 500 answer", async () => {
    const root = sonarPanel();
    await shown(root, "Token: not set");
    const failed = { ok: false, status: 500, statusText: "x", json: async () => ({ error: "x" }) };
    override((key) => (key === "PUT /api/admin/sonar/token" ? Promise.resolve(failed) : undefined));
    save(root);
    await shown(root, "The token was not saved.");
    expect(root.textContent).not.toContain("connection to the server was lost");
  });

  it("says the connection was lost when the body of a 500 answer is cut off", async () => {
    answer = { tokenSet: true, tokenSetAt: "2026-12-10T10:00:00.000Z" };
    const root = sonarPanel();
    await shown(root, "Token: set on 2026-12-10");
    const cut = { ok: false, status: 500, statusText: "x", json: () => Promise.reject(new TypeError("terminated")) };
    override((key) => (key === "PUT /api/admin/sonar/token" || key === "DELETE /api/admin/sonar/token" ? Promise.resolve(cut) : undefined));
    save(root);
    await shown(root, "The connection to the server was lost before it answered. The token may have been saved.");
    await removeToken(root);
    await shown(root, "The connection to the server was lost before it answered. The token may have been removed.");
  });

  it("lets a body that is cut off fail the call, and counts a body that is not JSON as empty", async () => {
    const { api } = (await import("../ui/api.js" as string)) as any;
    const response = (json: () => Promise<unknown>) => ({ ok: true, status: 200, statusText: "OK", headers: { get: () => null }, json });
    (globalThis as any).fetch = async () => response(() => Promise.reject(new TypeError("terminated")));
    await expect(api.sonar()).rejects.toBeInstanceOf(TypeError);
    (globalThis as any).fetch = async () => response(() => Promise.reject(new SyntaxError("Unexpected token")));
    await expect(api.sonar()).resolves.toEqual({});
  });

  it("gives the three token calls a time limit", async () => {
    const signals: unknown[] = [];
    (globalThis as any).fetch = async (_url: string, init: { signal?: unknown }) => {
      signals.push(init.signal);
      return ok({});
    };
    const { api, SONAR_TIMEOUT_MS } = (await import("../ui/api.js" as string)) as any;
    await api.sonar();
    await api.setSonarToken("typed-value");
    await api.clearSonarToken();
    expect(signals.map((s) => s instanceof AbortSignal && !s.aborted)).toEqual([true, true, true]);
    expect(SONAR_TIMEOUT_MS).toBeGreaterThan(0);
  });
});
