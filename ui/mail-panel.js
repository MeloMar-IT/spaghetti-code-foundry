import { api } from "./api.js";
import { confirmDialog, h, mount } from "./dom.js";
import { input } from "./fields.js";
import { explainError } from "./states.js";

const UNKNOWN = "the e-mail may or may not arrive; check your inbox before you send again.";

/** One plain line for the answer of a test send. */
export function mailTestText(r) {
  if (r?.sent === true && typeof r.to === "string") return `Sent to ${r.to}.`;
  if (r?.sent !== false || typeof r.error !== "string") return `Not confirmed: no complete answer came back; ${UNKNOWN}`;
  return `${r.unconfirmed ? "Not confirmed" : "Not sent"}: ${r.error}`;
}

/** The line for a failed call. Only a 4xx refusal is known to have sent nothing: a lost or failed answer can follow a send. */
export function mailTestFailureText(e) {
  const status = Number(e?.status) || 0;
  if (status >= 400 && status < 500) return explainError(e, { what: "The test e-mail was not sent." }).what;
  return `Not confirmed: the Foundry did not give an answer; ${UNKNOWN}`;
}

/**
 * The SMTP password and the test button (#1373). The password is never shown. Nothing is shown when the call fails or the
 * answer is not the expected one. `refresh()` loads again, after the mail settings were saved.
 */
export function mailPanel({ readOnly = false } = {}) {
  const box = h("div", {});
  const failed = h("div", {});
  const tested = h("div", {});
  // Counts loads and actions: only the newest answer is shown.
  let loads = 0;
  let actions = 0;

  const runTest = async (button) => {
    const mine = ++actions;
    mount(tested, []);
    button.disabled = true;
    button.textContent = "Sending…";
    try {
      const r = await api.testMail();
      if (mine === actions) mount(tested, h("p", { class: r?.sent ? "status ok" : "status bad", role: "status" }, mailTestText(r)));
    } catch (e) {
      if (mine === actions) mount(tested, h("p", { class: "status bad", role: "alert" }, mailTestFailureText(e)));
    } finally {
      button.disabled = false;
      button.textContent = "Send test e-mail";
    }
  };
  const act = async (call, what) => {
    actions++;
    mount(tested, []);
    mount(failed, []);
    try {
      await call();
    } catch (e) {
      mount(failed, h("p", { class: "status bad", role: "alert" }, explainError(e, { what }).what));
    }
    await load(); // after a failure too: a failed check can leave the password stored
  };

  const view = ({ enabled, passwordSet }) => {
    const parts = [h("h3", {}, "SMTP password and test"), h("p", { class: "flush" }, passwordSet ? "Password: set" : "Password: not set")];
    if (!enabled) parts.push(h("p", { class: "hint" }, "E-mail is off. Save a mail server above to turn it on."));
    if (!readOnly) {
      const field = input("", { type: "password", name: "smtpPassword", autocomplete: "off" });
      const save = h("button", { type: "button", class: "primary" }, "Save password");
      save.addEventListener("click", () => {
        void act(async () => {
          await api.setMailPassword(field.value);
          field.value = "";
        }, "The password was not saved.");
      });
      const buttons = [save];
      if (passwordSet) {
        const remove = h("button", { type: "button" }, "Remove password");
        remove.addEventListener("click", () => {
          void (async () => {
            if (await confirmDialog({ title: "Remove the SMTP password?", text: "The Foundry cannot sign in to the mail server until you store a new password.", confirm: "Remove" })) {
              await act(() => api.clearMailPassword(), "The password was not removed.");
            }
          })();
        });
        buttons.push(remove);
      }
      const test = h("button", { type: "button" }, "Send test e-mail");
      test.disabled = !enabled;
      test.addEventListener("click", () => {
        void runTest(test);
      });
      parts.push(h("label", { class: "field" }, h("span", {}, "New password"), field), h("div", { class: "row" }, ...buttons),
        h("div", { class: "row" }, test), h("p", { class: "hint" }, "The test uses the saved settings and goes to your own e-mail address."));
    }
    return h("div", { class: "card mb-14" }, ...parts, tested, failed);
  };

  const load = async () => {
    const mine = ++loads;
    let state;
    try {
      state = await api.mail();
    } catch {
      return;
    }
    if (mine !== loads || typeof state?.passwordSet !== "boolean") return;
    mount(box, view(state));
  };
  const refresh = () => {
    actions++;
    mount(tested, []);
    return load();
  };
  void load();
  return { el: box, refresh };
}
