import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { answerDialog } from "./helpers/confirm-dialog.js";
import { type FakeElement, installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let sonarPanel: (o?: { readOnly?: boolean }) => FakeElement;
const realFetch = globalThis.fetch;
let answer: unknown;
let sent: { key: string; body: any }[];

beforeAll(async () => {
  restore = installFakeDom();
  ({ sonarPanel } = (await import("../ui/sonar-panel.js" as string)) as any);
});
afterAll(() => {
  globalThis.fetch = realFetch;
  restore();
});
beforeEach(() => {
  sent = [];
  answer = { tokenSet: false };
  (document as any).getElementById("modal-root").replaceChildren();
  (globalThis as any).fetch = async (url: string, init?: { method?: string; body?: string }) => {
    const key = `${init?.method ?? "GET"} ${url}`;
    sent.push({ key, body: init?.body ? JSON.parse(init.body) : undefined });
    if (key === "GET /api/admin/sonar" && answer === "fail") return { ok: false, status: 500, statusText: "x", json: async () => ({ error: "x" }) };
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
  });

  it("shows nothing when the call fails", async () => {
    answer = "fail";
    const root = sonarPanel();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await Promise.resolve();
    expect(root.textContent).toBe("");
  });
});
