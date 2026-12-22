import { api } from "./api.js";
import { confirmDialog, h, mount } from "./dom.js";
import { input } from "./fields.js";
import { explainError } from "./states.js";

const NO_STATUS = "The token status could not be loaded.";

/** Whether a call ended because its time limit passed. */
const lateError = (e) => e?.name === "TimeoutError" || e?.name === "AbortError";

/** Whether a call ended without a complete answer from the server (no HTTP status, not a preview refusal). */
const noAnswer = (e) => !e?.preview && !(Number(e?.status) > 0);

/** Whether the server said that it does not know the outcome (its words for a change that may have been made). */
const unconfirmed = (e) => typeof e?.message === "string" && e.message.includes("may have been");

/**
 * The GitHub Copilot token (#1694): whether it is stored, and the way to store, replace or remove it. The token is never
 * shown. The status is read again after every action, also a failed one, so the panel shows what is really stored.
 * `changed` (optional) runs after a save or a removal that went through: the page uses it to refresh the agent status and the
 * coder and reviewer lists, which depend on the token.
 */
export function copilotTokenPanel(changed) {
  const box = h("div", {});
  const failed = h("div", {});
  // One field for every redraw, so a failed save keeps what was typed.
  const field = input("", { type: "password", name: "copilotToken", autocomplete: "off" });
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
    if (typeof changed === "function") await changed();
  };

  const view = (tokenSet) => {
    const save = h("button", { type: "button", class: "primary" }, "Save");
    save.addEventListener("click", () => {
      void act(
        async () => {
          await api.setCopilotToken(field.value);
          field.value = "";
        },
        { what: "The token was not saved.", maybe: "The token may have been saved." },
      );
    });
    const buttons = [save];
    if (tokenSet) {
      const remove = h("button", { type: "button" }, "Remove");
      remove.addEventListener("click", () => {
        void (async () => {
          if (await confirmDialog({ title: "Remove the GitHub Copilot token?", text: "Copilot steps cannot run until you store a new token.", confirm: "Remove" })) {
            await act(() => api.clearCopilotToken(), { what: "The token was not removed.", maybe: "The token may have been removed." });
          }
        })();
      });
      buttons.push(remove);
    }
    return h(
      "div",
      { class: "mt-10" },
      h("h4", {}, "GitHub Copilot token"),
      h("p", { class: "flush" }, tokenSet ? "Token: stored" : "Token: not stored"),
      h("label", { class: "field" }, h("span", {}, "New token"), field),
      h("div", { class: "row" }, ...buttons),
      h("p", { class: "hint" }, "Use a fine-grained GitHub token with only the Copilot Requests permission. It is never shown again."),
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
    mount(box, h("div", { class: "mt-10" }, h("h4", {}, "GitHub Copilot token"), h("p", { class: "flush" }, "Token: unknown"), h("p", { class: "status bad", role: "alert" }, text), retry, failed));
  };

  /** Reads the status. True when this load is still the newest one and gave a state. */
  const load = async () => {
    const mine = ++latest;
    let state;
    try {
      state = await api.copilotToken();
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
