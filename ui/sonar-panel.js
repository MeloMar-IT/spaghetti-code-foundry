import { api } from "./api.js";
import { confirmDialog, h, mount } from "./dom.js";
import { input } from "./fields.js";
import { explainError } from "./states.js";

/**
 * The Foundry-wide SonarQube token (#1322): whether it is set, and the way to store, replace or remove it. The token is
 * never shown. Nothing is shown when the call fails or the answer is not the expected one.
 */
export function sonarPanel({ readOnly = false } = {}) {
  const box = h("div", {});
  const failed = h("div", {});
  const act = async (call, what) => {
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
    }
    return h("div", { class: "card mb-14" }, ...parts, failed);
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
