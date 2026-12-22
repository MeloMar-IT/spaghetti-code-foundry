import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeElement, installFakeDom } from "./helpers/fake-dom.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
let restore: () => void;
let sf: any;
let auth: any;
let apiMod: any;

beforeAll(async () => {
  restore = installFakeDom();
  apiMod = await import("../ui/api.js" as string);
  sf = await import("../ui/second-factor.js" as string);
  auth = await import("../ui/auth.js" as string);
});
afterAll(() => restore());
afterEach(() => vi.unstubAllGlobals());

const el = (id: string) => document.getElementById(id) as unknown as FakeElement;
const named = (root: FakeElement, tag: string, text: string) => root.all(tag).find((b) => b.textContent === text)!;
const submit = (form: FakeElement) => form.fire("submit", { preventDefault: vi.fn() });
const timeout = () => Object.assign(new Error("signal timed out"), { name: "TimeoutError" });
const REPLY = { secondFactor: "code", challenge: "fake-challenge" };

describe("small helpers", () => {
  it("codeProblem asks for a code, formatCodes puts one per line", () => {
    expect(sf.codeProblem("")).toBe("Type the code.");
    expect(sf.codeProblem("  ")).toBe("Type the code.");
    expect(sf.codeProblem("123456")).toBe("");
    expect(sf.formatCodes(["AAAAA-BBBBB", "CCCCC-DDDDD"])).toBe("AAAAA-BBBBB\nCCCCC-DDDDD");
    expect(sf.formatCodes(undefined)).toBe("");
  });

  it("a timeout, an abort and a network failure are lost answers; a server answer is not", () => {
    expect(sf.isLost(timeout())).toBe(true);
    expect(sf.isLost(Object.assign(new Error("x"), { name: "AbortError" }))).toBe(true);
    expect(sf.isLost(new TypeError("Failed to fetch"))).toBe(true);
    expect(sf.isLost(Object.assign(new Error("wrong code"), { status: 401 }))).toBe(false);
  });

  it("submitForm keeps the sign-in reply, and the new wrappers all pass a signal with the 15 second deadline", async () => {
    expect(apiMod.SECOND_FACTOR_TIMEOUT_MS).toBe(15000);
    const out: Record<string, unknown> = {};
    const a = { signIn: vi.fn(async () => REPLY) };
    expect(await auth.submitForm(a, "signin", { email: "a@example.com", password: "x" }, out)).toBe("");
    expect(out.reply).toEqual(REPLY);

    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, statusText: "OK", headers: { get: () => null }, json: async () => ({}) }));
    vi.stubGlobal("fetch", fetchMock);
    const timeouts: number[] = [];
    const real = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => (timeouts.push(ms), real(ms)));
    try {
      const calls = [
        () => apiMod.api.signInCode("c", "123456"), () => apiMod.api.secondFactor(), () => apiMod.api.startSecondFactor(), () => apiMod.api.confirmSecondFactor("1"),
        () => apiMod.api.secondFactorOff("1"), () => apiMod.api.newRecoveryCodes(), () => apiMod.api.resetUserSecondFactor("u1"), () => apiMod.api.setSecondFactorRequired(true),
        () => apiMod.api.sessionWithDeadline(), () => apiMod.api.usersWithDeadline(),
      ];
      for (const c of calls) await c();
    } finally {
      spy.mockRestore();
    }
    expect(timeouts).toEqual(Array.from({ length: 10 }, () => 15000));
    const urls = (fetchMock.mock.calls as unknown as [string, { method: string; signal?: unknown }][]).map(([u, i]) => `${i.method} ${u}`);
    expect(urls).toEqual([
      "POST /api/session/second-factor", "GET /api/account/second-factor", "POST /api/account/second-factor", "POST /api/account/second-factor/confirm",
      "POST /api/account/second-factor/off", "POST /api/account/second-factor/recovery-codes", "DELETE /api/users/u1/second-factor", "PUT /api/users/second-factor-required",
      "GET /api/session", "GET /api/users",
    ]);
    for (const [, init] of fetchMock.mock.calls as unknown as [string, { signal?: unknown }][]) expect(init.signal).toBeDefined();
  });
});

describe("the code step of the sign-in", () => {
  let reload: ReturnType<typeof vi.fn>;
  let back: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    restore();
    restore = installFakeDom();
    reload = vi.fn();
    back = vi.fn();
  });
  const form = () => el("main").all("form")[0]!;
  const type = (code: string) => (form().all("input")[0]!.value = code);
  const shown = () => el("main").textContent;
  const button = () => named(form(), "button", "Sign in");

  it("labels the code field, sends { challenge, code }, and reloads on success", async () => {
    const a = { signInCode: vi.fn(async () => ({ user: {} })) };
    sf.renderCodeStep(a, REPLY, { reload, back });
    const input = form().all("input")[0]!;
    expect(input.attrs).toMatchObject({ autocomplete: "one-time-code", inputmode: "numeric" });
    expect(form().all("label").map((l) => l.textContent)).toEqual(["Code"]);
    type(" 123456 ");
    submit(form());
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(a.signInCode).toHaveBeenCalledExactlyOnceWith("fake-challenge", "123456");
  });

  it("asks for a code before it sends, and goes back to the sign-in form on request", () => {
    const a = { signInCode: vi.fn() };
    sf.renderCodeStep(a, REPLY, { reload, back });
    submit(form());
    expect(a.signInCode).not.toHaveBeenCalled();
    expect(shown()).toContain("Type the code.");
    named(form(), "button", "Back to sign-in").click();
    expect(back).toHaveBeenCalledOnce();
  });

  it("shows a wrong code and works again", async () => {
    const a = { signInCode: vi.fn(async () => { throw Object.assign(new Error("wrong code"), { status: 401 }); }) };
    sf.renderCodeStep(a, REPLY, { reload, back });
    type("000000");
    submit(form());
    await vi.waitFor(() => expect(shown()).toContain("wrong code"));
    expect(button().disabled).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it("in set-up mode shows the key first, then the recovery codes once, then reloads", async () => {
    const a = { signInCode: vi.fn(async () => ({ user: {}, recoveryCodes: ["AAAAA-BBBBB", "CCCCC-DDDDD"] })) };
    sf.renderCodeStep(a, { secondFactor: "enroll", challenge: "fake-challenge", secret: "FAKESECRETFAKESECRETFAKESECRET12", uri: "otpauth://totp/x" }, { reload, back });
    expect(shown()).toContain("FAKESECRETFAKESECRETFAKESECRET12");
    type("123456");
    submit(form());
    await vi.waitFor(() => expect(shown()).toContain("AAAAA-BBBBB\nCCCCC-DDDDD"));
    expect(reload).not.toHaveBeenCalled();
    named(el("main"), "button", "Done").click();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("tells the person to make new codes after the last recovery code, then continues", async () => {
    const a = { signInCode: vi.fn(async () => ({ user: {}, recoveryLeft: 0 })) };
    sf.renderCodeStep(a, REPLY, { reload, back });
    type("AAAAA-BBBBB");
    submit(form());
    await vi.waitFor(() => expect(shown()).toContain(sf.SECOND_FACTOR.lastCode));
    expect(reload).not.toHaveBeenCalled();
    named(el("main"), "button", "Continue").click();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("a lost answer: reloads when the session exists now", async () => {
    const a = { signInCode: vi.fn(async () => { throw timeout(); }), sessionWithDeadline: vi.fn(async () => ({ user: { id: "u1" } })) };
    sf.renderCodeStep(a, REPLY, { reload, back });
    type("123456");
    submit(form());
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(a.sessionWithDeadline).toHaveBeenCalledOnce();
  });

  it("a lost answer with no session: says to reload, and the form stays", async () => {
    const a = { signInCode: vi.fn(async () => { throw new TypeError("Failed to fetch"); }), sessionWithDeadline: vi.fn(async () => ({ user: null })) };
    sf.renderCodeStep(a, REPLY, { reload, back });
    type("123456");
    submit(form());
    await vi.waitFor(() => expect(shown()).toContain(sf.SECOND_FACTOR.unconfirmed));
    expect(reload).not.toHaveBeenCalled();
    expect(button().disabled).toBe(false);
  });

  it("a lost answer and then a timed-out session check: says to reload, reloads nothing, and the button works again", async () => {
    const a = { signInCode: vi.fn(async () => { throw timeout(); }), sessionWithDeadline: vi.fn(async () => { throw timeout(); }) };
    sf.renderCodeStep(a, REPLY, { reload, back });
    type("123456");
    submit(form());
    await vi.waitFor(() => expect(shown()).toContain(sf.SECOND_FACTOR.unconfirmed));
    expect(a.sessionWithDeadline).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
    expect(button().disabled).toBe(false);
  });

});

describe("the Second factor dialog", () => {
  beforeEach(() => {
    restore();
    restore = installFakeDom();
  });
  const dialog = () => el("modal-root");
  const open = async (a: Record<string, unknown>) => {
    void sf.secondFactorDialog(a);
    await vi.waitFor(() => expect(dialog().all("button").length).toBeGreaterThan(1));
  };

  it("off: turns on with key, code and recovery codes, then shows the state read from the server", async () => {
    let on = false;
    const a = {
      secondFactor: vi.fn(async () => ({ available: true, on, recoveryLeft: on ? 10 : 0, required: false })),
      startSecondFactor: vi.fn(async () => ({ secret: "FAKESECRETFAKESECRETFAKESECRET12", uri: "otpauth://totp/x" })),
      confirmSecondFactor: vi.fn(async () => ((on = true), { on: true, recoveryCodes: ["AAAAA-BBBBB"] })),
    };
    await open(a);
    named(dialog(), "button", "Turn on").click();
    await vi.waitFor(() => expect(dialog().textContent).toContain("FAKESECRETFAKESECRETFAKESECRET12"));
    dialog().all("input")[0]!.value = "123456";
    submit(dialog().all("form")[0]!);
    await vi.waitFor(() => expect(dialog().textContent).toContain("AAAAA-BBBBB"));
    expect(a.confirmSecondFactor).toHaveBeenCalledExactlyOnceWith("123456");
    named(dialog(), "button", "Done").click();
    await vi.waitFor(() => expect(dialog().textContent).toContain("Recovery codes left: 10"));
  });

  it("on: shows the codes left, makes new codes, and turns off with a code", async () => {
    let on = true;
    const a = {
      secondFactor: vi.fn(async () => ({ available: true, on, recoveryLeft: 3, required: false })),
      newRecoveryCodes: vi.fn(async () => ({ recoveryCodes: ["NEWCO-DESAA"] })),
      secondFactorOff: vi.fn(async () => ((on = false), { on: false })),
    };
    await open(a);
    expect(dialog().textContent).toContain("Recovery codes left: 3");
    named(dialog(), "button", "Make new recovery codes").click();
    await vi.waitFor(() => expect(dialog().textContent).toContain("NEWCO-DESAA"));
    named(dialog(), "button", "Done").click();
    await vi.waitFor(() => expect(named(dialog(), "button", "Turn off")).toBeDefined());
    dialog().all("input")[0]!.value = "654321";
    submit(dialog().all("form")[0]!);
    await vi.waitFor(() => expect(dialog().textContent).toContain("is off"));
    expect(a.secondFactorOff).toHaveBeenCalledExactlyOnceWith("654321");
  });

  it("while a second factor is required it cannot be turned off", async () => {
    await open({ secondFactor: vi.fn(async () => ({ available: true, on: true, recoveryLeft: 4, required: true })), newRecoveryCodes: vi.fn() });
    expect(dialog().all("button").find((b) => b.textContent === "Turn off")).toBeUndefined();
    expect(dialog().textContent).toContain(sf.SECOND_FACTOR.required);
  });

  it("while a request is pending, every button is off and a second click sends nothing (no overlapping replacements)", async () => {
    let release: (v: unknown) => void = () => undefined;
    const pending = new Promise((r) => (release = r));
    const a = {
      secondFactor: vi.fn(async () => ({ available: true, on: true, recoveryLeft: 3, required: false })),
      newRecoveryCodes: vi.fn(() => pending),
    };
    await open(a);
    const again = named(dialog(), "button", "Make new recovery codes");
    again.click();
    again.click();
    expect(a.newRecoveryCodes).toHaveBeenCalledOnce();
    expect(named(dialog(), "button", "Make new recovery codes").disabled).toBe(true);
    release({ recoveryCodes: ["NEWCO-DESAA"] });
    await vi.waitFor(() => expect(dialog().textContent).toContain("NEWCO-DESAA"));
    expect(a.newRecoveryCodes).toHaveBeenCalledOnce();
  });

  it("a timeout reads the state again before anything else is shown", async () => {
    let calls = 0;
    const a = {
      secondFactor: vi.fn(async () => ({ available: true, on: ++calls > 1, recoveryLeft: 10, required: false })),
      startSecondFactor: vi.fn(async () => { throw timeout(); }),
    };
    await open(a);
    named(dialog(), "button", "Turn on").click();
    await vi.waitFor(() => expect(dialog().textContent).toContain("Recovery codes left: 10"));
    expect(a.secondFactor).toHaveBeenCalledTimes(2);
    expect(dialog().textContent).toContain(sf.SECOND_FACTOR.timeout);
  });

  it("a wrong code from the server stays on the step, without reading the state again", async () => {
    const a = {
      secondFactor: vi.fn(async () => ({ available: true, on: false, recoveryLeft: 0, required: false })),
      startSecondFactor: vi.fn(async () => ({ secret: "FAKESECRETFAKESECRETFAKESECRET12", uri: "otpauth://totp/x" })),
      confirmSecondFactor: vi.fn(async () => { throw Object.assign(new Error("wrong code, or the set-up ran out; start again"), { status: 400 }); }),
    };
    await open(a);
    named(dialog(), "button", "Turn on").click();
    await vi.waitFor(() => expect(dialog().all("form")).toHaveLength(1));
    dialog().all("input")[0]!.value = "000000";
    submit(dialog().all("form")[0]!);
    await vi.waitFor(() => expect(dialog().textContent).toContain("wrong code"));
    expect(a.secondFactor).toHaveBeenCalledOnce();
    expect(dialog().textContent).toContain("FAKESECRETFAKESECRETFAKESECRET12");
  });

  it("an account of the identity provider is told to set it there", async () => {
    void sf.secondFactorDialog({ secondFactor: vi.fn(async () => ({ available: false, on: false, recoveryLeft: 0, required: false })) });
    await vi.waitFor(() => expect(dialog().textContent).toContain(sf.SECOND_FACTOR.provider));
  });
});

describe("the account menu and the Users toolbar", () => {
  beforeEach(() => {
    restore();
    restore = installFakeDom();
  });

  it("mountSecondFactor puts the button before Sign out", () => {
    const box = el("user");
    box.append(...[Object.assign(document.createElement("button"), { textContent: "Sign out" })]);
    const b = sf.mountSecondFactor(box, { a: {} });
    expect(box.all("button").map((x) => x.textContent)).toEqual(["Second factor", "Sign out"]);
    expect(b.textContent).toBe("Second factor");
  });

  it("the Require checkbox is labelled, waits for the server, and is set again from the server after a failed change", async () => {
    let required = false;
    const a = {
      secondFactor: vi.fn(async () => ({ available: true, on: false, recoveryLeft: 0, required })),
      setSecondFactorRequired: vi.fn(async () => { throw timeout(); }),
    };
    const label = sf.requireSecondFactorBox(a) as FakeElement;
    const box = label.all("input")[0]!;
    expect(label.textContent).toContain("Require a second factor");
    expect(box.disabled).toBe(true);
    await vi.waitFor(() => expect(box.disabled).toBe(false));
    required = true; // the server has it on, whatever the box says
    box.checked = false;
    box.fire("change", {});
    await vi.waitFor(() => expect(a.secondFactor).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(box.checked).toBe(true));
    expect(a.setSecondFactorRequired).toHaveBeenCalledExactlyOnceWith(false);
  });
});
