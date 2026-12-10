import { api } from "./api.js";
import { confirmDialog, h, mount } from "./dom.js";
import { input } from "./fields.js";
import { explainError } from "./states.js";

const CHECK_LABELS = { reachable: "Reachable", "wrong-token": "Wrong token", "missing-rights": "Missing rights", unreachable: "Not reachable" };

/** One plain line for the answer of the connection check. */
export function sonarCheckText(r) {
  const label = typeof r?.state === "string" && Object.hasOwn(CHECK_LABELS, r.state) ? CHECK_LABELS[r.state] : undefined;
  if (!label || typeof r.message !== "string") return "The check gave no answer that can be shown.";
  return `${label}: ${r.message}`;
}

/**
 * The Foundry-wide SonarQube token (#1322): whether it is set, and the way to store, replace or remove it. The token is
 * never shown. Nothing is shown when the call fails or the answer is not the expected one.
 */
export function sonarPanel({ readOnly = false } = {}) {
  const box = h("div", {});
  const failed = h("div", {});
  const checked = h("div", {});
  // Counts token actions and checks: an answer of a check that is not the newest one is not shown (#1323).
  let generation = 0;
  const runCheck = async (button) => {
    const mine = ++generation;
    mount(checked, []);
    button.disabled = true;
    button.textContent = "Checking…";
    try {
      const r = await api.checkSonar();
      if (mine === generation) mount(checked, h("p", { class: "status", role: "status" }, sonarCheckText(r)));
    } catch (e) {
      if (mine === generation) mount(checked, h("p", { class: "status bad", role: "alert" }, explainError(e, { what: "The connection was not checked." }).what));
    } finally {
      button.disabled = false;
      button.textContent = "Check connection";
    }
  };
  const act = async (call, what) => {
    generation++;
    mount(checked, []);
    mount(failed, []);
    try {
      await call();
      await load();
    } catch (e) {
      mount(failed, h("p", { class: "status bad", role: "alert" }, explainError(e, { what }).what));
    }
  };

  const view = ({ tokenSet, tokenSetAt }) => {
    const state = tokenSet ? `Token: set${tokenSetAt ? ` on ${tokenSetAt.slice(0, 10)}` : ""}` : "Token: not set";
    const parts = [h("h3", {}, "SonarQube token"), h("p", { class: "flush" }, state)];
    if (!readOnly) {
      const field = input("", { type: "password", name: "sonarToken", autocomplete: "off" });
      const save = h("button", { type: "button", class: "primary" }, "Save token");
      save.addEventListener("click", () => {
        void act(async () => {
          await api.setSonarToken(field.value);
          field.value = "";
        }, "The token was not saved.");
      });
      const buttons = [save];
      if (tokenSet) {
        const remove = h("button", { type: "button" }, "Remove token");
        remove.addEventListener("click", () => {
          void (async () => {
            if (await confirmDialog({ title: "Remove the SonarQube token?", text: "The Foundry cannot use SonarQube until you store a new token.", confirm: "Remove" })) {
              await act(() => api.clearSonarToken(), "The token was not removed.");
            }
          })();
        });
        buttons.push(remove);
      }
      parts.push(h("label", { class: "field" }, h("span", {}, "New token"), field), h("div", { class: "row" }, ...buttons));
      const check = h("button", { type: "button" }, "Check connection");
      check.addEventListener("click", () => {
        void runCheck(check);
      });
      parts.push(h("div", { class: "row" }, check), h("p", { class: "hint" }, "The check uses the saved address and the stored token."));
    }
    return h("div", { class: "card mb-14" }, ...parts, checked, failed);
  };

  const load = async () => {
    let state;
    try {
      state = await api.sonar();
    } catch {
      return;
    }
    if (typeof state?.tokenSet !== "boolean") return;
    mount(box, view(state));
  };
  void load();
  return box;
}
