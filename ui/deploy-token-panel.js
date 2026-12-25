import { api } from "./api.js";
import { confirmDialog, h, mount } from "./dom.js";
import { input } from "./fields.js";
import { explainError } from "./states.js";

const NO_STATUS = "The deploy token status could not be loaded.";

/** Whether a call ended because its time limit passed. */
const lateError = (e) => e?.name === "TimeoutError" || e?.name === "AbortError";

/** Whether a call ended without a complete answer from the server (no HTTP status, not a preview refusal). */
const noAnswer = (e) => !e?.preview && !(Number(e?.status) > 0);

/** Whether the server said that it does not know the outcome (its words for a change that may have been made). */
const unconfirmed = (e) => typeof e?.message === "string" && e.message.includes("may have been");

/**
 * The GitHub deploy token (#1789): whether it is stored, and the way to store, replace or remove it. The token is never
 * shown, and no step of a flow gets it. The status is read again after every action, also a failed one, so the panel
 * shows what is really stored. In a read-only view the panel shows only the status.
 */
export function deployTokenPanel({ readOnly = false } = {}) {
  const box = h("div", {});
  const failed = h("div", {});
  // One field for every redraw, so a failed save keeps what was typed.
  const field = input("", { type: "password", name: "deployToken", autocomplete: "off" });
  // Counts loads: an older answer never replaces a newer one.
  let latest = 0;

  /** Runs a change. `maybe` is said when it is not known whether it was made. */
  const act = async (call, { what, maybe }) => {
    mount(failed, []);
    try {
      await call();
    } catch (e) {
      const read = await load();
      const next = read ? "The status below was read again; check it before you try again." : "Check the status before you try again.";
      let text;
      if (lateError(e)) text = `The server did not answer in time. ${maybe} ${next}`;
      else if (unconfirmed(e)) text = `${maybe} The change could not be confirmed. ${next}`;
      else if (noAnswer(e)) text = `The connection to the server was lost before it answered. ${maybe} ${next}`;
      else text = explainError(e, { what }).what;
      mount(failed, h("p", { class: "status bad", role: "alert" }, text));
      return;
    }
    await load();
  };

  const view = (tokenSet) => {
    const status = h("p", { class: "flush" }, tokenSet ? "Deploy token: set" : "Deploy token: not set");
    if (readOnly) return h("div", { class: "card mb-14" }, h("h3", {}, "Deploy token"), status);
    const store = h("button", { type: "button", class: "primary" }, "Store");
    store.addEventListener("click", () => {
      void act(
        async () => {
          await api.setDeployToken(field.value);
          field.value = "";
        },
        { what: "The token was not stored.", maybe: "The token may have been stored." },
      );
    });
    const buttons = [store];
    if (tokenSet) {
      const remove = h("button", { type: "button" }, "Remove");
      remove.addEventListener("click", () => {
        void (async () => {
          if (await confirmDialog({ title: "Remove the deploy token?", text: "The deploy cannot start until you store a new token.", confirm: "Remove" })) {
            await act(() => api.clearDeployToken(), { what: "The token was not removed.", maybe: "The token may have been removed." });
          }
        })();
      });
      buttons.push(remove);
    }
    return h(
      "div",
      { class: "card mb-14" },
      h("h3", {}, "Deploy token"),
      status,
      h("label", { class: "field" }, h("span", {}, "New deploy token"), field),
      h("div", { class: "row" }, ...buttons),
      h("p", { class: "hint" }, "The token is never shown again, and no step of a flow gets it. Use a fine-grained GitHub token limited to the deploy repository's Actions."),
      failed,
    );
  };

  /** The status could not be read: the panel says so and offers a retry. */
  const unavailable = (text) => {
    const retry = h("button", { type: "button" }, "Retry");
    retry.addEventListener("click", () => {
      retry.disabled = true;
      void load();
    });
    mount(box, h("div", { class: "card mb-14" }, h("h3", {}, "Deploy token"), h("p", { class: "flush" }, "Deploy token: unknown"), h("p", { class: "status bad", role: "alert" }, text), retry, failed));
  };

  /** Reads the status. True when this load is still the newest one and gave a state. */
  const load = async () => {
    const mine = ++latest;
    let state;
    try {
      state = await api.deployToken();
    } catch (e) {
      if (mine === latest) unavailable(explainError(e, { what: NO_STATUS }).what);
      return false;
    }
    if (mine !== latest) return false;
    if (typeof state?.tokenSet !== "boolean") {
      unavailable(NO_STATUS);
      return false;
    }
    mount(box, view(state.tokenSet));
    return true;
  };
  void load();
  return box;
}
