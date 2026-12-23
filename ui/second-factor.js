import { api } from "./api.js";
import { h, modal, mount, showError, toast } from "./dom.js";

/** The texts of the second factor (#1704). */
export const SECOND_FACTOR = {
  title: "Second factor",
  off: "The second factor is off. Turn it on to be asked for a code from an authenticator app after your password.",
  keyHelp: "Add this key to your authenticator app (type it in, or open the link), then type the code the app shows.",
  codesHelp: "Save these recovery codes now. They are shown once. Each works once, in place of a code from the app.",
  timeout: "No answer in time. The change may have happened.",
  unconfirmed: "Could not confirm the sign-in. Reload the page.",
  lastCode: "You used your last recovery code. Make new ones now: account menu → Second factor → Make new recovery codes.",
  required: "An admin requires a second factor, so it cannot be turned off.",
  provider: "Your account signs in through the account system. Set the second factor there.",
};

const failText = (e) => (e instanceof TypeError ? "Could not reach the server." : e?.message || "Something went wrong.");
/** True when the answer may have been lost: a timeout, an abort or a network failure. The change may still have happened. */
export const isLost = (e) => e?.name === "TimeoutError" || e?.name === "AbortError" || e instanceof TypeError;
const shownText = (e) => (isLost(e) ? SECOND_FACTOR.timeout : failText(e));

/** What is wrong with a typed code, or "" when it can be sent. */
export const codeProblem = (code) => (String(code ?? "").trim() ? "" : "Type the code.");

/** The recovery codes as the text to copy: one per line. */
export const formatCodes = (codes) => (Array.isArray(codes) ? codes.join("\n") : "");

/** The key (shown once) and the link that opens it in an app. */
export const keyView = (secret, uri) =>
  h("div", {}, h("p", { class: "muted" }, SECOND_FACTOR.keyHelp), h("p", {}, h("code", { class: "mono" }, secret)), h("p", {}, h("a", { href: uri }, "Open in an authenticator app")));

/** The recovery codes (shown once) and the button that goes on. */
export const codesView = (codes, onDone) =>
  h("div", {}, h("p", { class: "muted" }, SECOND_FACTOR.codesHelp), h("pre", { class: "mono" }, formatCodes(codes)), h("button", { type: "button", class: "primary", onClick: onDone }, "Done"));

const codeField = () => {
  const el = h("input", { name: "code", type: "text", autocomplete: "one-time-code", inputmode: "numeric", required: true });
  return { el, label: h("label", {}, "Code", el) };
};

/**
 * The code step of a sign-in (and its set-up step when the reply is `enroll`). `reply` is the answer to the password.
 * `reload` enters the app; `back` draws the sign-in form again. After a timeout or a lost answer the screen asks the
 * server whether a session exists now: if so it reloads, else it says so and stays.
 */
export function renderCodeStep(a, reply, { reload, back }) {
  const field = codeField();
  const error = h("p", { class: "status bad", role: "alert" });
  const button = h("button", { type: "submit", class: "primary" }, "Sign in");
  const root = () => document.getElementById("main");
  const show = (...nodes) => mount(root(), h("div", { class: "card auth-card" }, ...nodes));
  const finish = (r) => {
    if (r?.recoveryCodes) return show(h("h2", {}, "Recovery codes"), codesView(r.recoveryCodes, reload));
    if (r?.recoveryLeft === 0) return show(h("h2", {}, "Last recovery code"), h("p", { class: "status bad", role: "status" }, SECOND_FACTOR.lastCode), h("button", { type: "button", class: "primary", onClick: reload }, "Continue"));
    return reload();
  };
  const reconcile = async () => {
    try {
      const s = await a.sessionWithDeadline();
      if (s?.user) return reload();
    } catch {
      // no answer in time: the message below says so
    }
    showError(error, SECOND_FACTOR.unconfirmed);
    button.disabled = false;
  };
  const onSubmit = async (e) => {
    e.preventDefault();
    const problem = codeProblem(field.el.value);
    if (problem) return showError(error, problem, { fields: [field.el], field: field.el });
    button.disabled = true;
    showError(error, "");
    try {
      return finish(await a.signInCode(reply.challenge, field.el.value.trim()));
    } catch (err) {
      if (isLost(err)) return reconcile();
      showError(error, failText(err), { fields: [field.el], field: field.el });
      button.disabled = false;
    }
  };
  const enroll = reply.secondFactor === "enroll";
  show(
    h("form", { onSubmit },
      h("h2", {}, enroll ? "Set up a second factor" : "Second factor"),
      enroll ? keyView(reply.secret, reply.uri) : h("p", { class: "muted" }, "Type the code from your authenticator app, or a recovery code."),
      field.label,
      error,
      button,
      h("button", { type: "button", class: "small", onClick: back }, "Back to sign-in")));
}

/**
 * The Second factor dialog of the account menu: turn on (key, code, recovery codes), turn off, new recovery codes.
 * After an error that may have left a change behind (a timeout or a server error) the state is read from the server again.
 */
export function secondFactorDialog(a = api) {
  return modal(SECOND_FACTOR.title, (close) => {
    const box = h("div", {});
    const error = h("p", { class: "status bad", role: "alert" });
    const redraw = async () => {
      let s;
      try {
        s = await a.secondFactor();
      } catch (e) {
        return mount(box, h("p", { class: "status bad", role: "alert" }, shownText(e)));
      }
      draw(s);
    };
    // An answer from the server (a wrong code) leaves the step as it is; anything else may have changed the state: read it again.
    // One request at a time: while it is pending every button of the dialog is disabled, so a second click cannot send
    // a second replacement (its codes would make the first ones that were shown invalid).
    let busy = false;
    const setBusy = (on) => {
      for (const b of box.querySelectorAll("button")) b.disabled = on;
    };
    const run = async (fn) => {
      if (busy) return;
      busy = true;
      setBusy(true);
      showError(error, "");
      try {
        await fn();
      } catch (e) {
        showError(error, shownText(e));
        if (isLost(e) || !(e?.status >= 400 && e.status < 500)) await redraw();
      } finally {
        busy = false;
        setBusy(false);
      }
    };
    const codeForm = (label, call, onDone) => {
      const field = codeField();
      return h("form", { onSubmit: (ev) => { ev.preventDefault(); const p = codeProblem(field.el.value); if (p) return showError(error, p, { fields: [field.el], field: field.el }); return run(async () => onDone(await call(field.el.value.trim()))); } },
        field.label, h("button", { type: "submit", class: "primary" }, label));
    };
    const showCodes = (codes) => mount(box, codesView(codes, () => redraw().catch(() => undefined)));
    const draw = (s) => {
      if (!s?.available) return mount(box, h("p", { class: "muted" }, SECOND_FACTOR.provider));
      if (!s.on) {
        const start = () => run(async () => {
          const k = await a.startSecondFactor();
          mount(box, keyView(k.secret, k.uri), codeForm("Turn on", (code) => a.confirmSecondFactor(code), (r) => showCodes(r.recoveryCodes)));
        });
        return mount(box, h("p", { class: "muted" }, SECOND_FACTOR.off), h("button", { type: "button", class: "primary", onClick: start }, "Turn on"));
      }
      mount(box,
        h("p", {}, `The second factor is on. Recovery codes left: ${s.recoveryLeft}`),
        h("button", { type: "button", onClick: () => run(async () => showCodes((await a.newRecoveryCodes()).recoveryCodes)) }, "Make new recovery codes"),
        s.required
          ? h("p", { class: "muted" }, SECOND_FACTOR.required)
          : h("div", {}, h("p", { class: "muted" }, "To turn it off, type a code from the app or a recovery code."), codeForm("Turn off", (code) => a.secondFactorOff(code), () => redraw())));
    };
    redraw().catch(() => undefined);
    return h("div", {}, box, error, h("button", { type: "button", class: "small", onClick: () => close(undefined) }, "Close"));
  });
}

/** The button of the account menu that opens the dialog. */
export const secondFactorButton = (a = api) => h("button", { class: "small", type: "button", onClick: () => secondFactorDialog(a) }, SECOND_FACTOR.title);

/** Puts the Second factor button in the account menu, before Sign out. Returns the button. */
export function mountSecondFactor(box, { a = api } = {}) {
  if (!box) return null;
  const button = secondFactorButton(a);
  const out = [...box.querySelectorAll("button")].find((b) => b.textContent === "Sign out");
  if (out) box.insertBefore(button, out);
  else box.append(button);
  return button;
}

/**
 * The "Require a second factor" checkbox of the Users page toolbar. It stays disabled until the server has said what is set;
 * after a failed or timed-out change it is set again from the server.
 */
export function requireSecondFactorBox(a = api) {
  const input = h("input", { type: "checkbox", name: "secondFactorRequired" });
  input.disabled = true;
  const sync = async () => {
    try {
      input.checked = (await a.secondFactor()).required === true;
      input.disabled = false;
    } catch {
      input.disabled = true;
    }
  };
  input.addEventListener("change", async () => {
    input.disabled = true;
    try {
      await a.setSecondFactorRequired(input.checked);
      input.disabled = false;
    } catch (e) {
      toast(shownText(e), "error");
      await sync();
    }
  });
  sync().catch(() => undefined);
  return h("label", { class: "field-inline" }, input, " Require a second factor");
}
