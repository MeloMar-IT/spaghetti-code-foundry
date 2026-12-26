import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";
import { readUiCss } from "./helpers/ui-css.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let apiMod: any;
let auth: any;

beforeAll(async () => {
  restore = installFakeDom();
  apiMod = await import("../ui/api.js" as string);
  auth = await import("../ui/auth.js" as string);
});

let reload: ReturnType<typeof vi.fn>;
let fetchMock: ReturnType<typeof vi.fn>;
const sent = () => fetchMock.mock.calls.map(([url, init]) => ({ url: url as string, method: init.method as string, headers: init.headers as Record<string, string> }));

beforeEach(() => {
  reload = vi.fn();
  vi.stubGlobal("location", { reload });
  fetchMock = vi.fn(async () => ({ ok: true, status: 200, statusText: "OK", json: async () => ({}) }));
  vi.stubGlobal("fetch", fetchMock);
  apiMod.setCsrf("");
});
afterEach(() => vi.unstubAllGlobals());
afterAll(() => restore());

const reply = (status: number, body: unknown) =>
  fetchMock.mockImplementation(async () => ({ ok: status < 400, status, statusText: "x", json: async () => body }));

describe("req() in ui/api.js", () => {
  it("sends the CSRF token on calls that are not a GET, and only then", async () => {
    apiMod.setCsrf("tok");
    await apiMod.api.info();
    await apiMod.api.saveConfig({});
    await apiMod.api.signOut();
    const [get, put, del] = sent();
    expect(get!.headers["x-csrf-token"]).toBeUndefined();
    expect(put).toMatchObject({ method: "PUT", headers: { "x-csrf-token": "tok" } });
    expect(del).toMatchObject({ method: "DELETE", url: "/api/session", headers: { "x-csrf-token": "tok" } });
  });

  it("sends the version a config answer came with, for that object only", async () => {
    const body = { concurrency: 2 };
    fetchMock.mockImplementation(async () => ({ ok: true, status: 200, statusText: "OK", headers: { get: (n: string) => (n === "x-config-version" ? "v1" : null) }, json: async () => body }));
    const cfg = await apiMod.api.config();
    expect(apiMod.configVersion(cfg)).toBe("v1");
    await apiMod.api.saveConfig(cfg);
    await apiMod.api.saveConfig({});
    await apiMod.api.saveConfig(cfg, "v9");
    const puts = sent().filter((s) => s.method === "PUT");
    expect(puts[0]!.headers["x-config-version"]).toBe("v1");
    expect(puts[1]!.headers["x-config-version"]).toBeUndefined();
    expect(puts[2]!.headers["x-config-version"]).toBe("v9");
  });

  it("sends no token before one is set", async () => {
    await apiMod.api.saveConfig({});
    expect(sent()[0]!.headers["x-csrf-token"]).toBeUndefined();
  });

  it("reloads the page on a 401, but not for /api/session", async () => {
    reply(401, { error: "sign in first" });
    await expect(apiMod.api.info()).rejects.toThrow("sign in first");
    expect(reload).toHaveBeenCalledTimes(1);
    reload.mockClear();
    reply(401, { error: "wrong e-mail or password" });
    await expect(apiMod.api.signIn("a@example.com", "x")).rejects.toThrow("wrong e-mail or password");
    await expect(apiMod.api.session()).rejects.toThrow();
    expect(reload).not.toHaveBeenCalled();
  });

  it("has the sign-in calls", async () => {
    await apiMod.api.session();
    await apiMod.api.signIn("a@example.com", "pw");
    await apiMod.api.setup("Ann", "a@example.com", "pw");
    await apiMod.api.setPassword("tok", "pw");
    await apiMod.api.changePassword("old", "new");
    expect(sent().map((c) => `${c.method} ${c.url}`)).toEqual(["GET /api/session", "POST /api/session", "POST /api/setup", "POST /api/set-password", "POST /api/password"]);
    expect(JSON.parse(fetchMock.mock.calls[3]![1].body)).toEqual({ token: "tok", password: "pw" });
    expect(JSON.parse(fetchMock.mock.calls[4]![1].body)).toEqual({ current: "old", password: "new" });
  });
});

const NEW_ADMIN = { name: " Ann ", email: " ann@example.com ", password: "long-enough-password", repeat: "long-enough-password" };

describe("the sign-in decisions", () => {
  it("picks the form", () => {
    expect(auth.formKind({ user: { name: "Ann" }, setupNeeded: false })).toBeNull();
    expect(auth.formKind({ user: null, setupNeeded: true })).toBe("setup");
    expect(auth.formKind({ user: null, setupNeeded: false })).toBe("signin");
  });

  it("names the first field by what the server offers", () => {
    expect(auth.signInLabel({})).toBe("E-mail");
    expect(auth.signInLabel({ directory: true })).toBe("E-mail or directory user name");
    expect(auth.signInLabel({ directory: true, identityProvider: true })).toBe("E-mail");
  });

  it("shows an alert on the plain form while the directory does not answer", () => {
    expect(auth.signInCopy({ directory: true, directoryError: true })).toMatchObject({ heading: "Sign in", alert: auth.DIRECTORY_DOWN_TEXT, forgot: true });
    expect(auth.signInCopy({ directory: true }).alert).toBe("");
  });

  it("names what is wrong with the input", () => {
    expect(auth.formProblem("signin", { email: "", password: "x" })).toBe("Fill in your e-mail and password.");
    expect(auth.formProblem("signin", { email: "a@example.com", password: "" })).toBe("Fill in your e-mail and password.");
    expect(auth.formProblem("signin", { email: "a@example.com", password: "x" })).toBe("");
    expect(auth.formProblem("setup", { ...NEW_ADMIN, name: " " })).toBe("Fill in your name and e-mail.");
    expect(auth.formProblem("setup", { ...NEW_ADMIN, password: "short", repeat: "short" })).toBe("The password must be at least 12 characters.");
    expect(auth.formProblem("setup", { ...NEW_ADMIN, repeat: "other-password-1" })).toBe("The two passwords are not the same.");
    expect(auth.formProblem("setup", NEW_ADMIN)).toBe("");
  });

  it("turns errors into text", () => {
    expect(auth.errorText(new TypeError("Failed to fetch"))).toBe("Could not reach the server.");
    expect(auth.errorText(new Error("wrong e-mail or password"))).toBe("wrong e-mail or password");
  });

  const fakeApi = (over: Record<string, unknown> = {}) => ({
    session: vi.fn(),
    signIn: vi.fn(async () => ({})),
    signOut: vi.fn(async () => ({})),
    setup: vi.fn(async () => ({})),
    setPassword: vi.fn(async () => ({})),
    changePassword: vi.fn(async (..._a: unknown[]) => ({})),
    ...over,
  });

  it("calls no API method while the input has a problem", async () => {
    const a = fakeApi();
    expect(await auth.submitForm(a, "setup", { ...NEW_ADMIN, repeat: "different-password" })).toBe("The two passwords are not the same.");
    expect(await auth.submitForm(a, "setup", { ...NEW_ADMIN, password: "short", repeat: "short" })).toContain("at least 12");
    expect(await auth.submitForm(a, "signin", { email: "", password: "" })).toContain("Fill in");
    expect(a.setup).not.toHaveBeenCalled();
    expect(a.signIn).not.toHaveBeenCalled();
  });

  it("sends the form once", async () => {
    const a = fakeApi();
    expect(await auth.submitForm(a, "setup", NEW_ADMIN)).toBe("");
    expect(a.setup).toHaveBeenCalledExactlyOnceWith("Ann", "ann@example.com", "long-enough-password");
    expect(await auth.submitForm(a, "signin", { email: "ann@example.com ", password: "pw" })).toBe("");
    expect(a.signIn).toHaveBeenCalledExactlyOnceWith("ann@example.com", "pw");
  });

  it("reads a set-password link", () => {
    expect(auth.linkToken("#/set-password/abc-_1")).toBe("abc-_1");
    for (const hash of ["#/set-password/", "#/set-password/a/b", "#/runs", "", undefined, "#/set-password/a%20b", "#/set-password/a b", "#/set-password/a%"]) {
      expect(auth.linkToken(hash), String(hash)).toBeNull();
    }
    expect(auth.linkToken(auth.linkHash("tok-en_9"))).toBe("tok-en_9");
  });

  it("shows the password form for a link, with or without a session", () => {
    expect(auth.formKind({ user: { name: "Ann" } }, "#/set-password/x")).toBe("password");
    expect(auth.formKind({ user: null, setupNeeded: false }, "#/runs")).toBe("signin");
    expect(auth.formKind({ user: { name: "Ann" } })).toBeNull();
  });

  it("checks the new password", () => {
    expect(auth.formProblem("password", { password: "short", repeat: "short" })).toBe("The password must be at least 12 characters.");
    expect(auth.formProblem("password", { password: "long-enough-password", repeat: "other-password-1" })).toBe("The two passwords are not the same.");
    expect(auth.formProblem("password", { password: "long-enough-password", repeat: "long-enough-password" })).toBe("");
  });

  it("checks the change form", () => {
    const ok = "long-enough-password";
    expect(auth.formProblem("change", { current: "", password: ok, repeat: ok })).toBe("Type your current password.");
    expect(auth.formProblem("change", { current: "x", password: "short", repeat: "short" })).toBe("The password must be at least 12 characters.");
    expect(auth.formProblem("change", { current: "x", password: ok, repeat: "other-password-1" })).toBe("The two passwords are not the same.");
    expect(auth.formProblem("change", { current: "x", password: ok, repeat: ok })).toBe("");
  });

  it("sends the change form once, and only without a problem", async () => {
    const a = { ...fakeApi(), changePassword: vi.fn(async () => ({})) };
    const v = { current: "old-password-here", password: "long-enough-password", repeat: "long-enough-password" };
    expect(await auth.submitForm(a, "change", { ...v, repeat: "x" })).toBe("The two passwords are not the same.");
    expect(a.changePassword).not.toHaveBeenCalled();
    expect(await auth.submitForm(a, "change", v)).toBe("");
    expect(a.changePassword).toHaveBeenCalledExactlyOnceWith("old-password-here", "long-enough-password");
    const failing = { ...fakeApi(), changePassword: async () => { throw new Error("the current password is wrong"); } };
    expect(await auth.submitForm(failing, "change", v)).toBe("the current password is wrong");
  });

  it("sends the set-password form once, and only without a problem", async () => {
    const a = fakeApi();
    const v = { token: "tok", password: "long-enough-password", repeat: "long-enough-password" };
    expect(await auth.submitForm(a, "password", { ...v, repeat: "x" })).toBe("The two passwords are not the same.");
    expect(a.setPassword).not.toHaveBeenCalled();
    expect(await auth.submitForm(a, "password", v)).toBe("");
    expect(a.setPassword).toHaveBeenCalledExactlyOnceWith("tok", "long-enough-password");
    const failing = fakeApi({ setPassword: async () => { throw new Error("this link is not valid any more; ask your admin for a new one"); } });
    expect(await auth.submitForm(failing, "password", v)).toBe("this link is not valid any more; ask your admin for a new one");
  });

  it("returns the text of a failed call", async () => {
    expect(await auth.submitForm(fakeApi({ signIn: async () => { throw new Error("wrong e-mail or password"); } }), "signin", { email: "a@example.com", password: "x" })).toBe("wrong e-mail or password");
    expect(await auth.submitForm(fakeApi({ signIn: async () => { throw new TypeError("fetch failed"); } }), "signin", { email: "a@example.com", password: "x" })).toBe("Could not reach the server.");
  });

  it("signOut reloads on success only", async () => {
    expect(await auth.signOut(fakeApi(), reload)).toBe("");
    expect(reload).toHaveBeenCalledTimes(1);
    reload.mockClear();
    expect(await auth.signOut(fakeApi({ signOut: async () => { throw new Error("bad CSRF token"); } }), reload)).toBe("bad CSRF token");
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("ensureSignedIn on the fake DOM", () => {
  const el = (id: string) => document.getElementById(id) as unknown as FakeElement;
  const userButton = (text: string) => el("user").all("button").find((b) => b.textContent === text)!;
  const mem = (initial?: unknown) => {
    const s: any = { data: initial === undefined ? undefined : JSON.stringify(initial), getItem: () => s.data ?? null, setItem: (_k: string, v: string) => { s.data = v; } };
    return s;
  };
  const withClass = (root: FakeElement, tag: string, cls: string) => root.all(tag).filter((e) => (e.attrs.class ?? "").split(" ").includes(cls));
  const form = () => el("main").children.find((c): c is FakeElement => c instanceof FakeElement && c.tag === "form")!;
  const inputs = () => form().all("input");
  const fill = (values: string[]) => inputs().forEach((i, n) => (i.value = values[n]!));
  const submit = () => {
    const preventDefault = vi.fn();
    form().fire("submit", { preventDefault });
    return preventDefault;
  };
  const fakeApi = (session: unknown, over: Record<string, unknown> = {}) => ({
    session: vi.fn(async () => session),
    signIn: vi.fn(async () => ({})),
    signOut: vi.fn(async () => ({})),
    setup: vi.fn(async () => ({})),
    setPassword: vi.fn(async () => ({})),
    changePassword: vi.fn(async (..._a: unknown[]) => ({})),
    ...over,
  });
  const neverResolves = async (p: Promise<unknown>) => {
    let done = false;
    void p.then(() => (done = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false);
  };

  beforeEach(() => {
    restore();
    restore = installFakeDom();
    vi.stubGlobal("localStorage", mem());
  });

  const SESSION = { user: { id: "u1", name: "Ann", email: "ann@example.com", role: "admin" }, csrfToken: "csrf-1", setupNeeded: false };

  it("signed in: shows the name and a sign-out button, and sets the CSRF token", async () => {
    const a = fakeApi(SESSION);
    expect(await auth.ensureSignedIn(a, reload)).toEqual(SESSION.user);
    expect(el("user").hidden).toBe(false);
    expect(el("user").textContent).toContain("Ann");
    const buttons = el("user").all("button");
    expect(buttons.map((b) => b.textContent)).toEqual(["Appearance", "Change password", "Sign out"]);
    expect((document.body as unknown as FakeElement).classList.contains("signed-out")).toBe(false);
    await apiMod.api.saveConfig({});
    expect(sent()[0]!.headers["x-csrf-token"]).toBe("csrf-1");
  });

  it("applies the stored choice of the account after sign-in", async () => {
    const store = mem({ v: 1, last: { theme: "light", density: "comfortable" }, accounts: { u1: { theme: "dark", density: "compact" } } });
    vi.stubGlobal("localStorage", store);
    await auth.ensureSignedIn(fakeApi(SESSION), reload);
    const root = (document as any).documentElement as FakeElement;
    expect(root.attrs).toMatchObject({ "data-theme": "dark", "data-density": "compact" });
    expect(JSON.parse(store.data).last).toEqual({ theme: "dark", density: "compact", look: "calm" });
  });

  it("signs in when storage throws", async () => {
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("x"); }, setItem: () => { throw new Error("x"); } });
    expect(await auth.ensureSignedIn(fakeApi(SESSION), reload)).toEqual(SESSION.user);
    const root = (document as any).documentElement as FakeElement;
    expect(root.attrs).toMatchObject({ "data-theme": "system", "data-density": "comfortable", "data-look": "layout", "data-layout": "hearth" });
  });

  it("the sign-out button signs out and reloads", async () => {
    const a = fakeApi(SESSION);
    await auth.ensureSignedIn(a, reload);
    userButton("Sign out").click();
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(a.signOut).toHaveBeenCalledTimes(1);
  });

  it("a failed sign-out shows the text and does not reload", async () => {
    const a = fakeApi(SESSION, { signOut: vi.fn(async () => { throw new Error("bad CSRF token"); }) });
    await auth.ensureSignedIn(a, reload);
    userButton("Sign out").click();
    await vi.waitFor(() => expect(el("toast").textContent).toBe("bad CSRF token"));
    expect(reload).not.toHaveBeenCalled();
  });

  describe("the Change password dialog", () => {
    const dialog = () => el("modal-root");
    const dialogForm = () => dialog().all("form")[0]!;
    const open = async (changePassword: unknown) => {
      const a = fakeApi(SESSION, { changePassword });
      await auth.ensureSignedIn(a, reload);
      userButton("Change password").click();
      await vi.waitFor(() => expect(dialog().all("form")).toHaveLength(1));
      return a;
    };
    const fillDialog = (values: string[]) => dialog().all("input").forEach((i, n) => (i.value = values[n]!));
    const GOOD = "long-enough-password";

    it("shows a server error and stays open", async () => {
      const a = await open(vi.fn(async () => { throw new Error("the current password is wrong"); }));
      expect(dialog().all("input").map((i) => i.attrs.autocomplete)).toEqual(["current-password", "new-password", "new-password"]);
      fillDialog(["old-password-here", GOOD, GOOD]);
      dialogForm().fire("submit", { preventDefault: vi.fn() });
      await vi.waitFor(() => expect(withClass(dialog(), "p", "bad")[0]!.textContent).toBe("the current password is wrong"));
      expect(dialog().all("form")).toHaveLength(1);
      expect(dialog().all("button").find((b) => b.textContent === "Change password")!.disabled).toBe(false);
      expect(a.changePassword).toHaveBeenCalledExactlyOnceWith("old-password-here", GOOD);
    });

    it("checks the input before it sends", async () => {
      const a = await open(vi.fn(async () => ({})));
      fillDialog(["old-password-here", "short", "short"]);
      dialogForm().fire("submit", { preventDefault: vi.fn() });
      await vi.waitFor(() => expect(withClass(dialog(), "p", "bad")[0]!.textContent).toBe("The password must be at least 12 characters."));
      expect(a.changePassword).not.toHaveBeenCalled();
    });

    it("closes with a toast on success", async () => {
      const a = await open(vi.fn(async () => ({})));
      fillDialog(["old-password-here", GOOD, GOOD]);
      dialogForm().fire("submit", { preventDefault: vi.fn() });
      await vi.waitFor(() => expect(dialog().all("form")).toHaveLength(0));
      expect(el("toast").textContent).toContain("Password changed");
      expect(a.changePassword).toHaveBeenCalledTimes(1);
    });
  });

  it("signed out: shows the sign-in form and waits", async () => {
    const a = fakeApi({ user: null, setupNeeded: false });
    const p = auth.ensureSignedIn(a, reload);
    await vi.waitFor(() => expect(form()).toBeDefined());
    expect((document.body as unknown as FakeElement).classList.contains("signed-out")).toBe(true);
    expect(form().all("h2")[0]!.textContent).toBe("Sign in");
    expect(inputs().map((i) => i.attrs.autocomplete)).toEqual(["username", "current-password"]);
    await neverResolves(p);

    fill(["ann@example.com", "pw"]);
    const preventDefault = submit();
    expect(preventDefault).toHaveBeenCalled();
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(a.signIn).toHaveBeenCalledExactlyOnceWith("ann@example.com", "pw");
  });

  it("a failed sign-in shows the message and enables the button again", async () => {
    const a = fakeApi({ user: null, setupNeeded: false }, { signIn: vi.fn(async () => { throw new Error("wrong e-mail or password"); }) });
    void auth.ensureSignedIn(a, reload);
    await vi.waitFor(() => expect(form()).toBeDefined());
    fill(["ann@example.com", "bad"]);
    const button = form().all("button")[0]!;
    submit();
    expect(button.disabled).toBe(true);
    const line = () => withClass(form(), "p", "bad")[0]!;
    await vi.waitFor(() => expect(line().textContent).toBe("wrong e-mail or password"));
    expect(button.disabled).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it("the sign-in form says what to do after a forgotten password; the setup and link forms do not", async () => {
    void auth.ensureSignedIn(fakeApi({ user: null, setupNeeded: false }), reload);
    await vi.waitFor(() => expect(form()).toBeDefined());
    expect(form().textContent).toContain(auth.FORGOT_TEXT);
    restore();
    restore = installFakeDom();
    void auth.ensureSignedIn(fakeApi({ user: null, setupNeeded: true }), reload);
    await vi.waitFor(() => expect(form()).toBeDefined());
    expect(form().textContent).not.toContain(auth.FORGOT_TEXT);
    restore();
    restore = installFakeDom();
    const page = { hash: () => "#/set-password/abc", clearHash: vi.fn(), onHashChange: vi.fn() };
    void auth.ensureSignedIn(fakeApi({ user: null, setupNeeded: false }), reload, page);
    await vi.waitFor(() => expect(form()).toBeDefined());
    expect(form().all("h2")[0]!.textContent).toBe("Choose your password");
    expect(form().textContent).not.toContain(auth.FORGOT_TEXT);
  });

  it("signInCopy: plain while no provider, the emergency form with a provider, an alert when it fails", () => {
    expect(auth.signInCopy({})).toEqual({ heading: "Sign in", note: "", alert: "", forgot: true, reset: false, providerLink: false });
    expect(auth.signInCopy({ passwordReset: true })).toMatchObject({ forgot: true, reset: true });
    expect(auth.signInCopy({ identityProvider: true })).toEqual({ heading: auth.EMERGENCY_HEADING, note: auth.PROVIDER_NOTE, alert: "", forgot: false, reset: false, providerLink: false });
    // a provider that signs in at another site (#1706) gets the link; the flag alone, without a provider, does not
    expect(auth.signInCopy({ identityProvider: true, identitySignIn: true }).providerLink).toBe(true);
    expect(auth.signInCopy({ identitySignIn: true }).providerLink).toBe(false);
    expect(auth.signInCopy({ identityProvider: true, passwordReset: true }).reset).toBe(false);
    expect(auth.signInCopy({ identityProvider: true, identityError: true }).alert).toBe(auth.IDENTITY_DOWN_TEXT);
  });

  it("with passwordReset the sign-in form has a Forgot password button instead of the ask-an-admin line", async () => {
    void auth.ensureSignedIn(fakeApi({ user: null, setupNeeded: false, passwordReset: true }), reload);
    await vi.waitFor(() => expect(form()).toBeDefined());
    expect(form().textContent).not.toContain(auth.FORGOT_TEXT);
    const forgot = form().all("button").find((b) => b.textContent === "Forgot password")!;
    expect(forgot.attrs.type).toBe("button");
  });

  it("the forgot form has a labelled E-mail input, posts it and shows the same sentence; Back returns to sign-in", async () => {
    const forgotPassword = vi.fn(async () => ({ message: auth.FORGOT_SENT }));
    void auth.ensureSignedIn(fakeApi({ user: null, setupNeeded: false, passwordReset: true }, { forgotPassword }), reload);
    await vi.waitFor(() => expect(form()).toBeDefined());
    form().all("button").find((b) => b.textContent === "Forgot password")!.fire("click");
    expect(form().all("h2")[0]!.textContent).toBe("Forgot password");
    expect(form().all("label")[0]!.textContent).toContain("E-mail");
    fill(["ann@example.com"]);
    submit();
    await vi.waitFor(() => expect(form().textContent).toContain(auth.FORGOT_SENT));
    expect(forgotPassword).toHaveBeenCalledExactlyOnceWith("ann@example.com");
    form().all("button").find((b) => b.textContent === "Back to sign-in")!.fire("click");
    expect(form().all("h2")[0]!.textContent).toBe("Sign in");
  });

  it("submitForgot: an empty address is not sent; a 404 shows the ask-an-admin line; another error shows its text", async () => {
    const a = { forgotPassword: vi.fn(async () => { throw Object.assign(new Error("password reset by e-mail is not set up"), { status: 404 }); }) };
    expect(await auth.submitForgot(a, "  ")).toEqual({ text: "Fill in your e-mail." });
    expect(a.forgotPassword).not.toHaveBeenCalled();
    expect(await auth.submitForgot(a, "a@example.com")).toEqual({ text: auth.FORGOT_TEXT });
    const busy = { forgotPassword: vi.fn(async () => { throw Object.assign(new Error("too many tries"), { status: 429 }); }) };
    expect(await auth.submitForgot(busy, "a@example.com")).toEqual({ text: "too many tries" });
    expect(await auth.submitForgot({ forgotPassword: async () => ({}) }, " a@example.com ")).toEqual({ sent: true });
  });

  it("provider mode: the emergency heading and note, no forgotten-password line", async () => {
    void auth.ensureSignedIn(fakeApi({ user: null, identityProvider: true, setupNeeded: false }), reload);
    await vi.waitFor(() => expect(form()).toBeDefined());
    expect(form().all("h2")[0]!.textContent).toBe("Emergency sign-in (local admin)");
    expect(form().textContent).toContain(auth.PROVIDER_NOTE);
    expect(form().textContent).not.toContain(auth.FORGOT_TEXT);
    expect(withClass(form(), "p", "bad").map((p) => p.textContent).filter(Boolean)).toEqual([]);
    expect(inputs()).toHaveLength(2);
  });

  it("provider mode with an identity error: the alert and the form", async () => {
    void auth.ensureSignedIn(fakeApi({ user: null, identityProvider: true, identityError: true, setupNeeded: false }), reload);
    await vi.waitFor(() => expect(form()).toBeDefined());
    expect(withClass(form(), "p", "bad").some((p) => p.textContent === auth.IDENTITY_DOWN_TEXT && p.attrs.role === "alert")).toBe(true);
    expect(inputs()).toHaveLength(2);
  });

  it("a provider account has no Change password button; a local one keeps it", async () => {
    const provider = { ...SESSION, user: { ...SESSION.user, provider: true }, identityProvider: true };
    await auth.ensureSignedIn(fakeApi(provider), reload);
    expect(el("user").all("button").map((b) => b.textContent)).toEqual(["Appearance", "Sign out"]);
  });

  it("setup: asks for the admin account and checks the passwords first", async () => {
    const a = fakeApi({ user: null, setupNeeded: true });
    void auth.ensureSignedIn(a, reload);
    await vi.waitFor(() => expect(form()).toBeDefined());
    expect(form().all("h2")[0]!.textContent).toBe("Create the admin account");
    expect(inputs()).toHaveLength(4);
    expect(inputs().map((i) => i.attrs.autocomplete)).toEqual(["name", "username", "new-password", "new-password"]);

    fill(["Ann", "ann@example.com", "long-enough-password", "another-password-1"]);
    submit();
    await vi.waitFor(() => expect(withClass(form(), "p", "bad")[0]!.textContent).toBe("The two passwords are not the same."));
    expect(a.setup).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();

    fill(["Ann", "ann@example.com", "long-enough-password", "long-enough-password"]);
    submit();
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(a.setup).toHaveBeenCalledExactlyOnceWith("Ann", "ann@example.com", "long-enough-password");
  });

  describe("a set-password link", () => {
    const GOOD = "long-enough-password";
    const fakePage = (hash: string) => {
      const page = { current: hash, watcher: undefined as undefined | (() => void), onCalls: 0 } as { current: string; watcher?: () => void; onCalls: number };
      return Object.assign(page, {
        hash: () => page.current,
        clearHash: vi.fn(() => void (page.current = "")),
        onHashChange: vi.fn((fn: () => void) => {
          page.onCalls++;
          page.watcher = fn;
        }),
      });
    };
    const open = async (over: Record<string, unknown> = {}, hash = "#/set-password/tok-1") => {
      const a = fakeApi({ user: null, setupNeeded: false }, over);
      const page = fakePage(hash);
      const p = auth.ensureSignedIn(a, reload, page);
      await vi.waitFor(() => expect(form()).toBeDefined());
      return { a, page, p };
    };
    const line = () => withClass(form(), "p", "bad")[0]!;

    it("shows the form without asking for a session, and waits", async () => {
      const { a, p } = await open();
      expect(a.session).not.toHaveBeenCalled();
      expect((document.body as unknown as FakeElement).classList.contains("signed-out")).toBe(true);
      expect(form().all("h2")[0]!.textContent).toBe("Choose your password");
      expect(inputs().map((i) => i.attrs.autocomplete)).toEqual(["new-password", "new-password"]);
      await neverResolves(p);
    });

    it("does not send two different passwords", async () => {
      const { a } = await open();
      fill([GOOD, "another-password-1"]);
      submit();
      await vi.waitFor(() => expect(line().textContent).toBe("The two passwords are not the same."));
      expect(a.setPassword).not.toHaveBeenCalled();
    });

    it("on success cleans the address bar and shows the sign-in form with a note, without a reload", async () => {
      const { a, page } = await open();
      fill([GOOD, GOOD]);
      submit();
      await vi.waitFor(() => expect(form().all("h2")[0]!.textContent).toBe("Sign in"));
      expect(a.setPassword).toHaveBeenCalledExactlyOnceWith("tok-1", GOOD);
      expect(page.clearHash).toHaveBeenCalledTimes(1);
      expect(form().all("p").some((p) => p.textContent.includes("Your password is set"))).toBe(true);
      expect(reload).not.toHaveBeenCalled();
      fill(["ann@example.com", GOOD]);
      submit();
      await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
      expect(a.signIn).toHaveBeenCalledExactlyOnceWith("ann@example.com", GOOD);
    });

    it("after the password is set, a provider in charge shows the emergency form without the set-password note", async () => {
      const { a } = await open();
      a.session.mockImplementation(async () => ({ user: null, identityProvider: true }));
      fill([GOOD, GOOD]);
      submit();
      await vi.waitFor(() => expect(form().all("h2")[0]!.textContent).toBe(auth.EMERGENCY_HEADING));
      expect(form().textContent).toContain(auth.PROVIDER_NOTE);
      expect(form().textContent).not.toContain("Your password is set");
    });

    it("an identity error after the link shows the alert and the form", async () => {
      const { a } = await open();
      a.session.mockImplementation(async () => ({ user: null, identityProvider: true, identityError: true }));
      fill([GOOD, GOOD]);
      submit();
      await vi.waitFor(() => expect(withClass(form(), "p", "bad").some((p) => p.textContent === auth.IDENTITY_DOWN_TEXT)).toBe(true));
      expect(inputs()).toHaveLength(2);
    });

    it("when the session call fails after the link, the plain form shows with the note", async () => {
      const { a } = await open();
      a.session.mockImplementation(async () => { throw new Error("down"); });
      fill([GOOD, GOOD]);
      submit();
      await vi.waitFor(() => expect(form().all("h2")[0]!.textContent).toBe("Sign in"));
      expect(form().textContent).toContain("Your password is set");
      expect(form().textContent).toContain(auth.FORGOT_TEXT);
    });

    it("after an answer with guide: true writes #/start-guide instead of clearing the address", async () => {
      const { a, page } = await open({ setPassword: vi.fn(async () => ({ ok: true, guide: true })) });
      const setHash = vi.fn();
      Object.assign(page, { setHash });
      fill([GOOD, GOOD]);
      submit();
      await vi.waitFor(() => expect(form().all("h2")[0]!.textContent).toBe("Sign in"));
      expect(a.setPassword).toHaveBeenCalledTimes(1);
      expect(setHash).toHaveBeenCalledExactlyOnceWith("#/start-guide");
      expect(page.clearHash).not.toHaveBeenCalled();
      expect(form().all("p").some((p) => p.textContent.includes("start the guide"))).toBe(true);
    });

    it("clears the address when the answer has no guide flag", async () => {
      const { page } = await open({ setPassword: vi.fn(async () => ({ ok: true })) });
      const setHash = vi.fn();
      Object.assign(page, { setHash });
      fill([GOOD, GOOD]);
      submit();
      await vi.waitFor(() => expect(form().all("h2")[0]!.textContent).toBe("Sign in"));
      expect(setHash).not.toHaveBeenCalled();
      expect(page.clearHash).toHaveBeenCalledTimes(1);
    });

    it("clears the address when the page cannot set a hash", async () => {
      const { page } = await open({ setPassword: vi.fn(async () => ({ ok: true, guide: true })) });
      fill([GOOD, GOOD]);
      submit();
      await vi.waitFor(() => expect(page.clearHash).toHaveBeenCalledTimes(1));
    });

    it("on a failed call shows the text, enables the button and keeps the address", async () => {
      const { page } = await open({ setPassword: vi.fn(async () => { throw new Error("this link is not valid any more; ask your admin for a new one"); }) });
      fill([GOOD, GOOD]);
      const button = form().all("button")[0]!;
      submit();
      expect(button.disabled).toBe(true);
      await vi.waitFor(() => expect(line().textContent).toContain("not valid any more"));
      expect(button.disabled).toBe(false);
      expect(page.clearHash).not.toHaveBeenCalled();
    });

    it("the link form reloads on any hash change, until the password is set", async () => {
      const { page } = await open();
      expect(page.onCalls).toBe(1);
      for (const hash of ["#/runs", "", "#/set-password/other"]) {
        reload.mockClear();
        page.current = hash;
        page.watcher!();
        expect(reload, hash).toHaveBeenCalledTimes(1);
      }
      fill([GOOD, GOOD]);
      submit();
      await vi.waitFor(() => expect(form().all("h2")[0]!.textContent).toBe("Sign in"));
      expect(page.onCalls).toBe(1);
      reload.mockClear();
      page.current = "#/runs";
      page.watcher!();
      expect(reload).not.toHaveBeenCalled();
      expect(form().all("p").some((p) => p.textContent.includes("Your password is set"))).toBe(true);
      page.current = "#/set-password/other";
      page.watcher!();
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it("the sign-in form reloads only when the hash is a link", async () => {
      const a = fakeApi({ user: null, setupNeeded: false });
      const page = fakePage("");
      void auth.ensureSignedIn(a, reload, page);
      await vi.waitFor(() => expect(form()).toBeDefined());
      page.current = "#/runs";
      page.watcher!();
      expect(reload).not.toHaveBeenCalled();
      page.current = "#/set-password/tok-2";
      page.watcher!();
      expect(reload).toHaveBeenCalledTimes(1);
    });
  });

  it("shows an error block when the session cannot be read", async () => {
    const a = fakeApi(null, { session: vi.fn(async () => { throw new Error("sign-in is not working; see the server log"); }) });
    const p = auth.ensureSignedIn(a, reload);
    await vi.waitFor(() => expect(withClass(el("main"), "div", "errors")).toHaveLength(1));
    expect(withClass(el("main"), "div", "errors")[0]!.textContent).toBe("sign-in is not working; see the server log");
    await neverResolves(p);
  });
});

describe("the page", () => {
  it("app.js signs in before it reads the info", () => {
    const app = readFileSync("ui/app.js", "utf8");
    const at = app.indexOf('await enterDisplay("admin");');
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(app.indexOf("S.info = await api.info();"));
    expect(at).toBeLessThan(app.indexOf('window.addEventListener("hashchange", () => { route().catch(showUnexpected); });'));
  });

  it("app.js loads the page again for a set-password link before it picks a page", () => {
    const app = readFileSync("ui/app.js", "utf8");
    const route = app.slice(app.indexOf("async function route()"));
    const at = route.indexOf("if (linkToken(location.hash)) return location.reload();");
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(route.indexOf("const hash ="));
  });

  it("the admin page has no user branch and index.html starts signed out", () => {
    const texts: Array<[string, string]> = [["ui/app.js", readFileSync("ui/app.js", "utf8")], ["ui/auth.js", readFileSync("ui/auth.js", "utf8")], ["ui/css", readUiCss()]];
    for (const [file, text] of texts) {
      for (const word of ["allowedHash", "startApp", "role-user"]) expect(text.includes(word), `${file} ${word}`).toBe(false);
    }
    expect(readFileSync("ui/index.html", "utf8")).toContain('<body class="signed-out">');
  });

  it("index.html has the place for the user name", () => {
    expect(readFileSync("ui/index.html", "utf8")).toContain('id="user"');
  });

  it("app.js starts the admin parts only inside startAdmin", () => {
    const app = readFileSync("ui/app.js", "utf8");
    const start = app.indexOf("async function startAdmin()");
    expect(start).toBeGreaterThan(0);
    for (const text of ["startHealth(healthEl)", "S.info = await api.info();", "startBadge()", "startSince("]) {
      expect(app.split(text).length - 1, text).toBe(1);
      expect(app.indexOf(text), text).toBeGreaterThan(start);
    }
  });
});

describe("roles in the page", () => {
  beforeEach(() => {
    restore();
    restore = installFakeDom();
  });
  it("isAdmin is true for the role admin only", () => {
    expect(auth.isAdmin({ role: "admin" })).toBe(true);
    expect(auth.isAdmin({ role: "user" })).toBe(false);
    expect(auth.isAdmin(undefined)).toBe(false);
  });

  it("userHash keeps the Runs pages and My repositories and sends everything else to the list", () => {
    expect(auth.userHash("#/home")).toBe("#/home");
    expect(auth.userHash("#/home/x")).toBe("#/runs");
    expect(auth.isUserHash("#/home")).toBe(true);
    expect(auth.otherDisplay({ role: "user" }, "admin", "#/home")).toBe("/user/#/home");
    expect(auth.userHash("#/repos")).toBe("#/repos");
    expect(auth.userHash("#/repos/x")).toBe("#/repos/x");
    expect(auth.userHash("#/repos/x/y")).toBe("#/runs");
    expect(auth.userHash("#/reposx")).toBe("#/runs");
    expect(auth.userHash("#/refinement")).toBe("#/refinement");
    expect(auth.userHash("#/refinement/abc-1")).toBe("#/refinement/abc-1");
    expect(auth.userHash("#/refinement/a/b")).toBe("#/runs");
    expect(auth.userHash("#/refinementx")).toBe("#/runs");
    expect(auth.userHash("#/runs")).toBe("#/runs");
    expect(auth.userHash("#/runs/abc")).toBe("#/runs/abc");
    expect(auth.userHash("#/runs/abc/x")).toBe("#/runs");
    expect(auth.userHash("#/settings")).toBe("#/runs");
    expect(auth.userHash("")).toBe("#/runs");
    expect(auth.userHash("#/users")).toBe("#/runs");
    expect(auth.userHash("#/users/x")).toBe("#/runs");
    expect(auth.userHash("#/audit")).toBe("#/runs");
    expect(auth.userHash("#/audit/x")).toBe("#/runs");
  });

  it("isUserHash is true for the pages of the user display", () => {
    for (const h of ["#/start", "#/runs", "#/runs/abc-1", "#/repos", "#/refinement", "#/refinement/s-1"]) expect(auth.isUserHash(h), h).toBe(true);
    expect(auth.isUserHash("#/repos/0f3c9a1e-5b2d-4c7a-9e11-aa00bb11cc22")).toBe(true);
    for (const h of ["#/repos/x?repo=a%2Fb", "#/repos/", "", undefined, "#/settings", "#/runs/a/b", "#/set-password/x"]) expect(auth.isUserHash(h), String(h)).toBe(false);
  });

  it("knows a run opened on its changes", () => {
    expect(auth.userPage("#/runs/abc/changes")).toEqual({ hash: "#/runs/abc/changes", section: "runs", id: "abc", sub: "changes" });
    for (const h of ["#/runs/a/steps", "#/runs/a/changes/x", "#/runs/a/changes?x=1", "#/repos/a/changes"]) expect(auth.isUserHash(h), h).toBe(false);
    expect(auth.otherDisplay({ role: "user" }, "admin", "#/runs/abc/changes")).toBe("/user/#/runs/abc/changes");
  });

  it("isUserHash accepts one epic's page, with its repository in the query", () => {
    for (const h of ["#/epics/12", "#/epics/12?repo=a%2Fb", "#/epics/l-x_y"]) expect(auth.isUserHash(h), h).toBe(true);
    for (const h of ["#/epics/a/b", "#/epics/"]) expect(auth.isUserHash(h), h).toBe(false);
    expect(auth.userPage("#/epics/12?repo=a%2Fb")).toEqual({ hash: "#/epics/12?repo=a%2Fb", section: "epics", id: "12" });
  });

  it("isUserHash takes a query only on Runs, Refinement and Repositories; userPage drops it from the section", () => {
    for (const h of ["#/runs?repo=a%2Fb", "#/refinement?owner=x", "#/repos?x=1", "#/runs?"]) expect(auth.isUserHash(h), h).toBe(true);
    for (const h of ["#/start?repo=a%2Fb", "#/runs/abc?repo=a%2Fb", "#/refinement/s-1?x=1", "#/settings?repo=a%2Fb"]) expect(auth.isUserHash(h), h).toBe(false);
    expect(auth.userPage("#/runs?repo=a%2Fb")).toEqual({ hash: "#/runs?repo=a%2Fb", section: "runs", id: undefined });
    expect(auth.otherDisplay({ role: "user" }, "admin", "#/runs?owner=u1")).toBe("/user/#/runs?owner=u1");
    expect(auth.otherDisplay({ role: "admin" }, "user", "#/runs?owner=u1")).toBe("/#/runs?owner=u1");
  });

  it("start is a page, isNoHash knows an empty address", () => {
    expect(auth.userHash("#/start/x")).toBe("#/runs");
    expect(auth.userPage("#/start")).toEqual({ hash: "#/start", section: "start", id: undefined });
    for (const h of ["", undefined, "#", "#/"]) expect(auth.isNoHash(h), String(h)).toBe(true);
    expect(auth.isNoHash("#/runs")).toBe(false);
    expect(auth.otherDisplay({ role: "user" }, "admin", "#/start")).toBe("/user/#/start");
    expect(auth.otherDisplay({ role: "admin" }, "user", "#/start")).toBe("/#/start");
  });

  it("the admin display has the Start work page", () => {
    const html = readFileSync("ui/index.html", "utf8");
    const link = html.indexOf('<a href="#/start" data-nav="start" class="btn primary">+ New change</a>');
    expect(link).toBeGreaterThan(-1);
    expect(link).toBeLessThan(html.indexOf('data-nav="runs"'));
    const app = readFileSync("ui/app.js", "utf8");
    expect(app).toContain('from "./user/start.js"');
    expect(app).toContain('section === "start"');
    // a slow Start work page must not overwrite the page that took over
    expect(app).toContain("renderStart(box, { admin: true, contextRepo:");
    expect(app).toContain("if (mine !== routeGen) done?.();");
  });

  it("userPage gives the hash, the section and the id", () => {
    expect(auth.userPage("#/runs")).toEqual({ hash: "#/runs", section: "runs", id: undefined });
    expect(auth.userPage("#/runs/abc")).toEqual({ hash: "#/runs/abc", section: "runs", id: "abc" });
    expect(auth.userPage("#/repos")).toEqual({ hash: "#/repos", section: "repos", id: undefined });
    expect(auth.userPage("#/repos/r-1")).toEqual({ hash: "#/repos/r-1", section: "repos", id: "r-1" });
    expect(auth.userPage("#/refinement/s-1")).toEqual({ hash: "#/refinement/s-1", section: "refinement", id: "s-1" });
    expect(auth.userPage("#/flows/x")).toEqual({ hash: "#/runs", section: "runs", id: undefined });
    expect(auth.userPage("")).toEqual({ hash: "#/runs", section: "runs", id: undefined });
  });

  it("otherDisplay sends an account to the display of its role and keeps a hash only when the user display has it", () => {
    const user = { role: "user" };
    const admin = { role: "admin" };
    for (const h of ["#/runs/abc", "#/repos", "#/refinement/s-1"]) expect(auth.otherDisplay(user, "admin", h)).toBe(`/user/${h}`);
    for (const h of ["#/settings", "", "#/flows/x"]) expect(auth.otherDisplay(user, "admin", h)).toBe("/user/");
    expect(auth.otherDisplay(admin, "user", "")).toBe("/");
    expect(auth.otherDisplay(admin, "user", "#/runs/abc")).toBe("/#/runs/abc");
    expect(auth.otherDisplay(admin, "user", "#/start")).toBe("/#/start");
    expect(auth.otherDisplay(admin, "admin", "#/flows")).toBe("");
    expect(auth.otherDisplay(user, "user", "#/runs")).toBe("");
    expect(auth.otherDisplay(undefined, "user", "")).toBe("");
    expect(auth.otherDisplay(undefined, "admin", "")).toBe("/user/");
  });

  it("otherDisplay keeps an admin on the user display only for a view", () => {
    const user = { role: "user" };
    const admin = { role: "admin" };
    expect(auth.otherDisplay(admin, "user", "#/runs", "u1")).toBe("");
    expect(auth.otherDisplay(admin, "user", "", "")).toBe("/");
    expect(auth.otherDisplay(user, "user", "#/runs", "u1")).toBe("");
    expect(auth.otherDisplay(user, "admin", "#/repos", "u1")).toBe("/user/#/repos");
    expect(auth.otherDisplay(admin, "admin", "#/flows", "u1")).toBe("");
  });

  it("otherDisplay follows the view of the account, not its role", () => {
    expect(auth.otherDisplay({ role: "admin", view: "advanced" }, "admin", "#/settings")).toBe("/user/#/settings");
    expect(auth.otherDisplay({ role: "admin", view: "simple" }, "user", "#/settings")).toBe("");
    expect(auth.otherDisplay({ role: "admin", view: "admin" }, "user", "#/settings")).toBe("/#/settings");
    expect(auth.otherDisplay({ role: "admin", view: "advanced" }, "admin", "")).toBe("/user/");
    expect(auth.otherDisplay({ role: "user", view: "admin" }, "admin", "")).toBe("/user/");
    expect(auth.otherDisplay({ role: "user", view: "simple" }, "admin", "#/runs")).toBe("/user/#/runs");
  });

  describe("enterDisplay", () => {
    const switchBox = () => document.getElementById("view-switch") as unknown as FakeElement;
    const settleNow = () => new Promise((r) => setTimeout(r, 5));
    const withBox = async (user: Record<string, unknown>, viewAs: string) => {
      switchBox().hidden = true;
      switchBox().replaceChildren();
      await auth.enterDisplay(user.role === "admin" && !viewAs ? "admin" : "user", { signIn: async () => user, go: vi.fn(), hash: () => "", viewAs });
      await settleNow();
    };

    it("fills the view switch, also for a user with an ignored preview, and not for an admin preview", async () => {
      await withBox({ id: "u", role: "user" }, "");
      expect(switchBox().hidden).toBe(false);
      expect(switchBox().all("option")).toHaveLength(2);
      await withBox({ id: "u", role: "user" }, "x");
      expect(switchBox().hidden).toBe(false);
      await withBox({ id: "a", role: "admin" }, "x");
      expect(switchBox().hidden).toBe(true);
      await withBox({ id: "a", role: "admin" }, "");
      expect(switchBox().all("option")).toHaveLength(3);
    });

    const signedOut = () => (document.body as unknown as FakeElement).classList.contains("signed-out");
    const settle = () => new Promise((r) => setTimeout(r, 5));

    it("resolves with the account and shows the top bar on the right display", async () => {
      (document.body as unknown as FakeElement).classList.add("signed-out");
      const go = vi.fn();
      const user = { id: "u1", role: "user" };
      await expect(auth.enterDisplay("user", { signIn: async () => user, go, hash: () => "" })).resolves.toBe(user);
      expect(go).not.toHaveBeenCalled();
      expect(signedOut()).toBe(false);
    });

    it("sends the account to its own display once and never resolves on the wrong one", async () => {
      (document.body as unknown as FakeElement).classList.add("signed-out");
      const go = vi.fn();
      const done = vi.fn();
      void auth.enterDisplay("admin", { signIn: async () => ({ role: "user" }), go, hash: () => "#/repos" }).then(done);
      await settle();
      expect(go).toHaveBeenCalledTimes(1);
      expect(go).toHaveBeenCalledWith("/user/#/repos");
      expect(done).not.toHaveBeenCalled();
      expect(signedOut()).toBe(true);
    });

    it("keeps an admin on the user display for a view and sends one without", async () => {
      const admin = { id: "a1", role: "admin" };
      const go = vi.fn();
      await expect(auth.enterDisplay("user", { signIn: async () => admin, go, hash: () => "", viewAs: "u1" })).resolves.toBe(admin);
      expect(go).not.toHaveBeenCalled();
      void auth.enterDisplay("user", { signIn: async () => admin, go, hash: () => "", viewAs: "" });
      await settle();
      expect(go).toHaveBeenCalledWith("/");
    });

    it("does not redirect while the sign-in is pending", async () => {
      const go = vi.fn();
      void auth.enterDisplay("user", { signIn: () => new Promise(() => {}), go, hash: () => "" });
      await settle();
      expect(go).not.toHaveBeenCalled();
    });
  });
});
