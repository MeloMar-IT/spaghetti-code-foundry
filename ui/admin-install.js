import { api } from "./api.js";
import { confirmDialog, h, mount } from "./dom.js";
import { input } from "./fields.js";
import { explainError } from "./states.js";

const day = (at) => (at ? at.slice(0, 10) : "");

/** "retired, moved to <name> on <date>" (#1044). */
export const retiredLine = (r) => `Retired, moved to ${r.movedTo || "another computer"}${r.at ? ` on ${day(r.at)}` : ""}.`;

/**
 * One active install (#1044): retired (with the way back), another install seen, or the choice to retire this one.
 * Nothing is shown when the call fails.
 */
export function installPanel({ readOnly = false } = {}) {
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
  const button = (label, ask, run) => {
    if (readOnly) return null;
    const b = h("button", { type: "button" }, label);
    b.addEventListener("click", async () => {
      if (await confirmDialog(ask)) await run();
    });
    return h("div", { class: "row" }, b);
  };
  const card = (title, ...parts) => h("div", { class: "card mb-14" }, h("h3", {}, title), ...parts.filter(Boolean), failed);

  const view = ({ retired, other, handover }) => {
    if (retired) {
      return card("This Foundry is retired",
        h("p", { class: "flush" }, retiredLine(retired), " Nothing starts here and the data is read-only."),
        retired.keepUntil ? h("p", { class: "muted flush" }, `Keep this data until ${day(retired.keepUntil)} as the way back. Nothing is deleted by itself.`) : null,
        button("Make active again", { title: "Make this Foundry active again?", text: "Stop the Foundry on the other computer first.", confirm: "Make active" },
          () => act(() => api.activateInstall(), "It was not made active.")));
    }
    const to = input("", { "aria-label": "Name of the new computer" });
    const retire = button("Retire this Foundry", { title: "Retire this Foundry?", text: "Watchers, schedules, queued runs and helpers stop and the data becomes read-only. You can make it active again.", confirm: "Retire" },
      () => act(() => api.retireInstall({ to: to.value.trim() }), "It was not retired."));
    const file = handover
      ? h("p", { class: "flush" }, h("a", { href: `data:application/json,${encodeURIComponent(JSON.stringify(handover, null, 2))}`, download: "handover.json" }, "Save the hand-over file"),
        " and use it on the old computer to retire it.")
      : null;
    return card(other ? "Another Foundry is at work" : "One active install",
      other ? h("p", { class: "flush" }, `A status comment of another install was seen${other.repo ? ` on ${other.repo}${other.issue ? ` #${other.issue}` : ""}` : ""}. The watchers here are paused. Stop or retire one of the two.`) : null,
      other ? button("The other one is stopped: watch again", { title: "Start the watchers again?", text: "Two Foundries must never work on the same repositories.", confirm: "Watch again" },
        () => act(() => api.resumeInstall(), "The watchers were not started.")) : null,
      file,
      h("p", { class: "muted flush" }, "Moved to another computer? Retire this one."),
      retire ? h("div", { class: "row" }, h("span", {}, "New computer"), to) : null,
      retire);
  };
  const load = async () => {
    let state;
    try {
      state = await api.install();
    } catch {
      return;
    }
    mount(box, view(state));
  };
  void load();
  return box;
}
