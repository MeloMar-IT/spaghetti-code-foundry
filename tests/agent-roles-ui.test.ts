import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sameAgentWarning } from "../src/server/api-agent-roles.js";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

// The coder and reviewer lists (ui/agent-roles.js) on the fake DOM, with `fetch` stubbed: no server.

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let mod: any;
beforeAll(async () => {
  restore = installFakeDom();
  mod = await import("../ui/agent-roles.js" as string);
});
afterAll(() => restore());

const g = globalThis as any;
const realFetch = globalThis.fetch;
type Call = { method: string; url: string; body: any; version: string | undefined };
let calls: Call[];
let answer: (call: Call) => { status?: number; body: unknown };

const ok = { ready: true, state: "ready", detail: "ready" };
const view = (over: object = {}) => ({
  foundry: { coder: null, reviewer: null }, effective: { coder: null, reviewer: null },
  defaults: { coder: { spec: "", label: "Default: the flow's own model", ...ok }, reviewer: { spec: "", label: "Default: Codex", ...ok } },
  choices: [
    { spec: "sonnet", label: "Claude Sonnet", agent: "claude", ...ok },
    { spec: "opus", label: "Claude Opus", agent: "claude", ...ok },
    { spec: "codex", label: "Codex (ChatGPT)", agent: "codex", ready: false, state: "signed-out", detail: "Codex is not signed in" },
    { spec: "api:anthropic:m", label: "Claude API: m (no command-line tool)", agent: "claude", via: "api", note: "sent to Anthropic", ...ok },
    { spec: "api:openai:m", label: "OpenAI API: m (no command-line tool)", agent: "codex", via: "api", note: "sent to OpenAI", ready: false, state: "signed-out", detail: "set TEST_KEY and restart the server" },
  ],
  ...over,
});
const repoView = (over: object = {}) => view({
  repository: "o/a", own: { coder: null, reviewer: null },
  defaults: { coder: { spec: "", label: "Foundry setting: the flow's own model", ...ok }, reviewer: { spec: "", label: "Foundry setting: Codex", ...ok } },
  ...over,
});

beforeEach(() => {
  calls = [];
  answer = () => ({ body: view() });
  g.fetch = async (url: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) => {
    const call = { method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(init.body) : undefined, version: init?.headers?.["x-config-version"] };
    calls.push(call);
    const r = answer(call);
    const code = r.status ?? 200;
    return { ok: code < 400, status: code, statusText: "x", headers: { get: (n: string) => (n === "x-config-version" ? "v1" : null) }, json: async () => r.body };
  };
  g.document.getElementById("toast").textContent = "";
});
afterEach(() => { g.fetch = realFetch; vi.unstubAllGlobals(); });

const walk = (el: FakeElement): FakeElement[] => el.children.flatMap((c) => (c instanceof FakeElement ? [c, ...walk(c)] : []));
const select = (el: FakeElement, name: string) => walk(el).find((e) => e.tag === "select" && e.attrs.name === name)!;
const button = (el: FakeElement, text: string) => walk(el).find((e) => e.tag === "button" && e.textContent === text);
const toastText = () => (g.document.getElementById("toast") as FakeElement).textContent;
const change = (s: FakeElement, value: string) => {
  s.value = value;
  for (const fn of s.listeners.change ?? []) fn({ currentTarget: s });
};
const loaded = async (el: FakeElement) => { await vi.waitFor(() => expect(walk(el).some((e) => e.tag === "select")).toBe(true)); return el; };
const settled = async (el: FakeElement, n = 2) => { await vi.waitFor(() => expect(walk(el).filter((e) => e.tag === "select")).toHaveLength(n)); };
const options = (s: FakeElement) => walk(s).filter((e) => e.tag === "option");
const roles = () => mod.rolesCard() as FakeElement;
const repoSection = (over: object = {}) => mod.repoRolesSection({ repo: { id: "r1" }, readOnly: false, part: (_k: string, make: () => any) => make(), ...over }) as FakeElement;

describe("the card on the Models page", () => {
  it("has two labelled lists and no text input", async () => {
    const card = await loaded(roles());
    expect(walk(card).filter((e) => e.tag === "select").map((e) => e.attrs.name)).toEqual(["coder", "reviewer"]);
    expect(walk(card).filter((e) => e.tag === "label").map((e) => e.textContent)).toEqual([expect.stringContaining("Main coder"), expect.stringContaining("Reviewer")]);
    expect(walk(card).some((e) => e.tag === "input" || e.tag === "textarea")).toBe(false);
    expect(calls[0]).toMatchObject({ method: "GET", url: "/api/agent-roles" });
  });

  it("saves the picked coder and reviewer with the version of the last answer, then says so", async () => {
    answer = (c) => (c.method === "PUT" ? { body: view({ foundry: { coder: "sonnet", reviewer: "opus" } }) } : { body: view() });
    const card = await loaded(roles());
    change(select(card, "coder"), "sonnet");
    change(select(card, "reviewer"), "opus");
    button(card, "Save")!.click();
    await vi.waitFor(() => expect(toastText()).toContain("Coder and reviewer saved"));
    const put = calls.find((c) => c.method === "PUT")!;
    expect(put).toMatchObject({ url: "/api/agent-roles", body: { coder: "sonnet", reviewer: "opus" }, version: "v1" });
  });

  it("sends null for the default and leaves an unchanged list out", async () => {
    answer = (c) => ({ body: c.method === "PUT" ? view() : view({ foundry: { coder: "sonnet", reviewer: "opus" } }) });
    const card = await loaded(roles());
    change(select(card, "coder"), "");
    button(card, "Save")!.click();
    await vi.waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(calls.find((c) => c.method === "PUT")!.body).toEqual({ coder: null });
  });

  it("does not call the server when nothing changed", async () => {
    const card = await loaded(roles());
    button(card, "Save")!.click();
    expect(toastText()).toContain("Nothing changed");
    expect(calls.filter((c) => c.method === "PUT")).toEqual([]);
  });

  it("offers API choices to the reviewer only, and shows the note of the picked one", async () => {
    const card = await loaded(roles());
    const values = (name: string) => options(select(card, name)).map((o) => o.value);
    expect(values("reviewer")).toContain("api:anthropic:m");
    expect(values("coder").filter((v) => v.startsWith("api:"))).toEqual([]);
    const note = () => walk(card).find((e) => e.attrs["data-role-note"] === "reviewer")!;
    change(select(card, "reviewer"), "api:anthropic:m");
    expect(note().textContent).toContain("sent to Anthropic");
    change(select(card, "reviewer"), "sonnet");
    expect(note().textContent).toBe("");
    for (const label of walk(card).filter((e) => e.tag === "label")) expect(walk(label).some((e) => e.tag === "select")).toBe(true);
    const openai = options(select(card, "reviewer")).find((o) => o.value === "api:openai:m")!;
    expect(openai.attrs.disabled).toBeDefined();
    expect(openai.textContent).toContain("no API key");
  });

  it("disables a choice that is not ready and says why in its text", async () => {
    const card = await loaded(roles());
    const codex = options(select(card, "reviewer")).find((o) => o.value === "codex")!;
    expect(codex.attrs.disabled).toBeDefined();
    expect(codex.textContent).toContain("not signed in");
    const sonnet = options(select(card, "reviewer")).find((o) => o.value === "sonnet")!;
    expect(sonnet.attrs.disabled).toBeUndefined();
  });

  it("keeps a current value that is not ready selected and shows an alert with the reason", async () => {
    answer = () => ({ body: view({ foundry: { coder: null, reviewer: "codex" } }) });
    const card = await loaded(roles());
    expect(select(card, "reviewer").value).toBe("codex");
    const alert = walk(card).find((e) => e.attrs.role === "alert");
    expect(alert?.textContent).toContain("Codex is not signed in");
  });

  it("shows the warning as soon as both lists use the same agent, and Save still sends", async () => {
    answer = (c) => ({ body: c.method === "PUT" ? view() : view() });
    const card = await loaded(roles());
    const status = walk(card).find((e) => e.attrs.role === "status")!;
    expect(status.textContent).toBe("");
    change(select(card, "coder"), "sonnet");
    change(select(card, "reviewer"), "opus");
    expect(status.textContent).toBe(mod.sameAgentText("claude"));
    button(card, "Save")!.click();
    await vi.waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
  });

  it("uses the server's words for the warning", () => {
    expect(mod.sameAgentText("claude")).toBe(sameAgentWarning("claude"));
    expect(mod.sameAgentText("codex")).toBe(sameAgentWarning("codex"));
  });

  it("marks the list and shows the server's words when the save is refused (400)", async () => {
    answer = (c) => (c.method === "PUT"
      ? { status: 400, body: { error: "coder: Claude Code is not signed in", issues: [{ path: "coder", message: "Claude Code is not signed in" }] } }
      : { body: view() });
    const card = await loaded(roles());
    change(select(card, "coder"), "sonnet");
    button(card, "Save")!.click();
    await vi.waitFor(() => expect(toastText()).toContain("coder: Claude Code is not signed in"));
    expect(select(card, "coder").attrs["aria-invalid"]).toBe("true");
    expect(button(card, "Save")!.disabled).toBe(false);
  });

  it("shows the server's words for a stale save (409) and keeps the form", async () => {
    answer = (c) => (c.method === "PUT" ? { status: 409, body: { error: "stale: reload" } } : { body: view() });
    const card = await loaded(roles());
    change(select(card, "coder"), "sonnet");
    button(card, "Save")!.click();
    await vi.waitFor(() => expect(toastText()).toContain("stale: reload"));
    expect(select(card, "coder").value).toBe("sonnet");
  });

  it("says that a late save may have been saved, with a time limit on the call", async () => {
    answer = (c) => (c.method === "PUT" ? { status: 500, body: {} } : { body: view() });
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const card = await loaded(roles());
    expect(timeout).toHaveBeenCalledWith(60000);
    const api = await import("../ui/api.js" as string);
    g.fetch = async () => { throw Object.assign(new Error("t"), { name: "TimeoutError" }); };
    await expect(api.api.saveAgentRoles({ coder: "sonnet" })).rejects.toThrow(api.ROLES_LATE_TEXT);
    expect(card).toBeDefined();
    timeout.mockRestore();
  });

  it("shows the permission text for a 403 and an error with Retry for a 500", async () => {
    answer = () => ({ status: 403, body: { error: "no" } });
    const denied = roles();
    await vi.waitFor(() => expect(denied.textContent).toContain("You may not change the coder and reviewer."));
    answer = () => ({ status: 500, body: { error: "down" } });
    const failed = roles();
    await vi.waitFor(() => expect(button(failed, "Retry")).toBeDefined());
    answer = () => ({ body: view() });
    button(failed, "Retry")!.click();
    await settled(failed);
  });
});

describe("the section of a repository", () => {
  it("loads the repository's answer and sends only the changed key", async () => {
    answer = (c) => ({ body: repoView(c.method === "PUT" ? { own: { coder: null, reviewer: "opus" } } : {}) });
    const el = await loaded(repoSection());
    expect(calls[0]).toMatchObject({ method: "GET", url: "/api/admin/repos/r1/agent-roles" });
    expect(options(select(el, "coder"))[0]!.textContent).toContain("Foundry setting");
    change(select(el, "reviewer"), "opus");
    button(el, "Save")!.click();
    await vi.waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(calls.find((c) => c.method === "PUT")).toMatchObject({ url: "/api/admin/repos/r1/agent-roles", body: { reviewer: "opus" }, version: "v1" });
  });

  it("Use the Foundry setting clears both overrides", async () => {
    answer = (c) => ({ body: repoView(c.method === "PUT" ? {} : { own: { coder: null, reviewer: "opus" } }) });
    const el = await loaded(repoSection());
    button(el, "Use the Foundry setting")!.click();
    await vi.waitFor(() => expect(toastText()).toContain("The Foundry setting is used"));
    expect(calls.find((c) => c.method === "PUT")!.body).toEqual({ coder: null, reviewer: null });
  });

  it("shows only a note for a repository that is not on GitHub", async () => {
    answer = () => ({ body: { repository: null, note: "Only a GitHub repository can have its own coder and reviewer.", foundry: {}, effective: {}, defaults: {}, choices: [] } });
    const el = repoSection();
    await vi.waitFor(() => expect(el.textContent).toContain("Only a GitHub repository can have its own coder and reviewer."));
    expect(walk(el).some((e) => e.tag === "select")).toBe(false);
  });

  it("has no buttons and disabled lists when the view is read only", async () => {
    answer = () => ({ body: repoView() });
    const el = await loaded(repoSection({ readOnly: true }));
    expect(walk(el).filter((e) => e.tag === "button")).toEqual([]);
    expect(select(el, "coder").attrs.disabled).toBeDefined();
  });

  it("shows the permission text for a 403", async () => {
    answer = () => ({ status: 403, body: { error: "no" } });
    const el = repoSection();
    await vi.waitFor(() => expect(el.textContent).toContain("You may not change the coder and reviewer of this repository."));
  });
});
