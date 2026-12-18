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

const NO_STATUS = "The token status could not be loaded.";

/** Whether a call ended because its time limit passed. */
const lateError = (e) => e?.name === "TimeoutError" || e?.name === "AbortError";

/** Whether a call ended without a complete answer from the server (no HTTP status, not a preview refusal). */
const noAnswer = (e) => !e?.preview && !(Number(e?.status) > 0);

/** The state a save answered with, or undefined when the answer is not the expected one. */
const savedState = (a) => (a?.tokenSet === true ? { tokenSet: true, tokenSetAt: typeof a.tokenSetAt === "string" ? a.tokenSetAt : undefined } : undefined);

/** The state after a remove, or undefined when the answer is not the expected one. */
const removedState = (a) => (typeof a?.removed === "boolean" ? { tokenSet: false } : undefined);

/**
 * The Foundry-wide SonarQube token (#1322): whether it is set, and the way to store, replace or remove it. The token is
 * never shown. When the status cannot be read, the panel says that it is unknown or may be out of date, and offers a retry.
 */
export function sonarPanel({ readOnly = false } = {}) {
  const box = h("div", {});
  const failed = h("div", {});
  const checked = h("div", {});
  const stale = h("div", {});
  // One field for every redraw, so a failed save keeps what was typed.
  const field = input("", { type: "password", name: "sonarToken", autocomplete: "off" });
  // Counts token actions and checks: an answer of a check that is not the newest one is not shown (#1323).
  let generation = 0;
  // The last state the server gave, and the count of loads and changes: an older load never replaces a newer state.
  let known;
  let latest = 0;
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
  /** Runs a change. `maybe` is said when it is not known whether it was made; `after` gives the state of the answer. */
  const act = async (call, { what, maybe, after }) => {
    generation++;
    const mine = ++latest;
    mount(checked, []);
    mount(failed, []);
    try {
      const state = after(await call());
      if (state && mine === latest) {
        known = state;
        mount(stale, []);
        show();
      }
      await load();
    } catch (e) {
      const read = await load();
      const next = read ? "The status was read again; check it before you try again." : "Check the status before you try again.";
      let text;
      if (lateError(e)) text = `The server did not answer in time. ${maybe} ${next}`;
      else if (e?.data?.stored === "unknown" || e?.data?.removed === "unknown") text = `${maybe} The Keychain could not confirm it. ${next}`;
      else if (noAnswer(e)) text = `The connection to the server was lost before it answered. ${maybe} ${next}`;
      else text = explainError(e, { what }).what;
      mount(failed, h("p", { class: "status bad", role: "alert" }, text));
    }
  };

  const view = ({ tokenSet, tokenSetAt }) => {
    const state = tokenSet ? `Token: set${tokenSetAt ? ` on ${tokenSetAt.slice(0, 10)}` : ""}` : "Token: not set";
    const parts = [h("h3", {}, "SonarQube token"), h("p", { class: "flush" }, state), stale];
    if (!readOnly) {
      const save = h("button", { type: "button", class: "primary" }, "Save token");
      save.addEventListener("click", () => {
        void act(
          async () => {
            const answer = await api.setSonarToken(field.value);
            field.value = "";
            return answer;
          },
          { what: "The token was not saved.", maybe: "The token may have been saved.", after: savedState },
        );
      });
      const buttons = [save];
      if (tokenSet) {
        const remove = h("button", { type: "button" }, "Remove token");
        remove.addEventListener("click", () => {
          void (async () => {
            if (await confirmDialog({ title: "Remove the SonarQube token?", text: "The Foundry cannot use SonarQube until you store a new token.", confirm: "Remove" })) {
              await act(() => api.clearSonarToken(), { what: "The token was not removed.", maybe: "The token may have been removed.", after: removedState });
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
  const show = () => mount(box, view(known));

  /** Says that the status is unknown or, when a state was read before, that it may be out of date. */
  const unavailable = (text) => {
    const retry = h("button", { type: "button" }, "Retry");
    retry.addEventListener("click", () => {
      retry.disabled = true;
      void load();
    });
    const message = known ? "The token status could not be read again, so it may be out of date." : text;
    mount(stale, [h("p", { class: "status bad", role: "alert" }, message), retry]);
    if (known) show();
    else mount(box, h("div", { class: "card mb-14" }, h("h3", {}, "SonarQube token"), h("p", { class: "flush" }, "Token: unknown"), stale));
  };

  /** Reads the status. True when this load is still the newest one and gave a state. */
  const load = async () => {
    const mine = ++latest;
    let state;
    try {
      state = await api.sonar();
    } catch (e) {
      if (mine === latest) unavailable(explainError(e, { what: NO_STATUS }).what);
      return false;
    }
    if (mine !== latest) return false;
    if (typeof state?.tokenSet !== "boolean") {
      unavailable(NO_STATUS);
      return false;
    }
    known = { tokenSet: state.tokenSet, tokenSetAt: typeof state.tokenSetAt === "string" ? state.tokenSetAt : undefined };
    mount(stale, []);
    show();
    return true;
  };
  void load();
  return box;
}
