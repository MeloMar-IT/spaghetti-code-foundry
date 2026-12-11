import { api } from "./api.js";
import { h, modal, mount } from "./dom.js";

// The e-mail switches of the signed-in account (#1375): a button in the account menu while e-mail is set up, and a
// dialog with two switches. Another session or an admin can set e-mail up or take it away, so the state is read again
// every 30 seconds while the button is mounted, and each time the dialog opens.

export const MAIL_NOTIFY = {
  button: "E-mail notifications",
  dialog: "E-mail notifications",
  needs: "E-mail me when a run of mine needs me",
  done: "E-mail me when a run of mine finishes",
  info: "The e-mail holds the title of the run, what happened and a link to the run. It goes to your own address, only for your own runs, and not during quiet hours. It needs the public address of the Foundry to be set.",
  off: "E-mail is not set up, or your account has no e-mail address. Ask an admin.",
  failed: "Your choice was not saved.",
};

const REFRESH_MS = 30_000;

const valid = (v) => !!v && typeof v === "object" && typeof v.available === "boolean" && typeof v.needs === "boolean" && typeof v.done === "boolean";
const errorText = (e) => (e && typeof e.message === "string" && e.message ? e.message : MAIL_NOTIFY.failed);

/** The dialog with the two switches. It reads the state again when it opens. */
export function mailNotifyDialog(a = api) {
  let busy = false;
  return modal(MAIL_NOTIFY.dialog, () => {
    const needs = h("input", { type: "checkbox", name: "mail-needs" });
    const done = h("input", { type: "checkbox", name: "mail-done" });
    const note = h("p", { class: "status", role: "status" });
    let current = { available: false, needs: false, done: false };
    const draw = (s) => {
      current = s;
      needs.checked = s.needs;
      done.checked = s.done;
      needs.disabled = done.disabled = busy || !s.available;
      if (!s.available) mount(note, MAIL_NOTIFY.off);
    };
    const change = (box, key) => async () => {
      if (busy) return;
      const before = current[key];
      busy = true;
      needs.disabled = done.disabled = true;
      mount(note);
      try {
        const v = await a.setMailNotify({ [key]: box.checked });
        if (!valid(v)) throw new Error(MAIL_NOTIFY.failed);
        current = v;
      } catch (e) {
        box.checked = before;
        note.setAttribute("class", "status bad");
        mount(note, errorText(e));
      } finally {
        busy = false;
        draw(current);
      }
    };
    needs.addEventListener("change", change(needs, "needs"));
    done.addEventListener("change", change(done, "done"));
    draw(current);
    void (async () => {
      try {
        const v = await a.mailNotify();
        if (valid(v) && !busy) draw(v);
      } catch {
        /* the dialog stays as it is */
      }
    })();
    return h("div", { class: "stack" },
      h("label", { class: "check" }, needs, h("span", {}, MAIL_NOTIFY.needs)),
      h("label", { class: "check" }, done, h("span", {}, MAIL_NOTIFY.done)),
      h("p", { class: "muted" }, MAIL_NOTIFY.info),
      note);
  }, { busy: () => busy });
}

/**
 * Puts an **E-mail notifications** button into the account menu (before "Sign out") while e-mail is set up for this
 * account, and takes it away when it is not. Never throws; returns the disposer.
 */
export function mountMailNotify(box, { a = api } = {}) {
  if (!box || typeof a?.mailNotify !== "function") return () => {};
  const button = h("button", { class: "small", type: "button", onClick: () => void mailNotifyDialog(a) }, MAIL_NOTIFY.button);
  let live = true;
  const draw = (available) => {
    if (!live) return;
    if (available) {
      if (button.parentNode === box) return;
      const out = [...box.querySelectorAll("button")].find((b) => b.textContent === "Sign out");
      if (out) box.insertBefore(button, out);
      else box.append(button);
    } else if (button.parentNode === box) {
      button.remove();
    }
  };
  let seq = 0;
  const refresh = async () => {
    const mine = ++seq;
    try {
      const v = await a.mailNotify();
      if (mine === seq && valid(v)) draw(v.available);
    } catch {
      /* no answer: the button stays as it is */
    }
  };
  const tick = () => {
    if (globalThis.document?.visibilityState !== "hidden") void refresh();
  };
  void refresh();
  const timer = setInterval(tick, REFRESH_MS);
  return () => {
    live = false;
    seq++;
    clearInterval(timer);
    button.remove();
  };
}
