import { api } from "./api.js";
import { confirmDialog, h, mount, toast } from "./dom.js";
import { reasonField } from "./setting-backups.js";
import { errorState, explainError } from "./states.js";
import { problemLine } from "./watcher-preview.js";

// Suggestions on the page of a watcher of a repository: a change that needs an admin. Approve shows a fresh preview first.

const lineList = (lines) => h("ul", { class: "flush" }, lines.map((x) => h("li", { class: "mono" }, x)));

/**
 * Draws the pending suggestions of one watcher into `box` (nothing when there are none). Returns `{ settled() }`: a promise for the
 * latest load, approval or dismissal, for tests. After an approval the list is loaded again. `onApproved()` runs after a change was saved,
 * without waiting for that list. `a` is the API, `ask` the confirm dialog.
 * Errors are shown as toasts here, so the caller needs no `.catch`.
 */
export function renderSuggestions(box, { a = api, repoId, watcher, onApproved, ask = confirmDialog, readOnly = false, empty } = {}) {
  let inflight = Promise.resolve();
  let busy = false;
  const track = (p) => {
    inflight = p;
    return p;
  };
  const buttons = [];

  const guarded = async (fn) => {
    if (busy) return;
    busy = true;
    for (const b of buttons) b.disabled = true;
    try {
      await fn();
    } catch (e) {
      toast(e?.name === "TimeoutError" ? "That did not finish in time. Look at the list again." : e.message, "error");
    } finally {
      busy = false;
      for (const b of buttons) b.disabled = false;
    }
  };

  const approve = (s) => guarded(async () => {
    const p = await a.previewControllerSuggestion(s.id);
    const body = h("div", { class: "stack" },
      h("h3", {}, "What changes"),
      p.lines?.length ? lineList(p.lines) : h("p", { class: "muted" }, "Nothing changes."),
      p.problems?.length ? h("div", {}, h("h3", {}, "Problems"), h("ul", {}, p.problems.map((x) => h("li", {}, problemLine(x))))) : null);
    const yes = await ask({ title: "Approve this change?", body, confirm: "Approve and save", cancel: "Cancel", danger: false });
    if (!yes) return;
    const done = await a.approveControllerSuggestion(s.id, p.shown);
    // the change is saved even with a warning (the watcher list or the audit line); the person must see it
    const warning = done?.outcome?.warning;
    if (warning) toast(`Approved and saved, with a warning: ${warning}`, "error");
    else toast("Approved and saved");
    // Start both before waiting: a slow list must not delay onApproved past what the person does next on the page.
    const loaded = load();
    onApproved?.();
    await loaded;
  });

  const dismiss = (s) => guarded(async () => {
    const why = reasonField();
    const yes = await ask({ title: "Dismiss this suggestion?", body: h("div", { class: "stack" }, h("p", { class: "flush" }, "It is not offered again unless its value is different."), why.node), confirm: "Dismiss", cancel: "Cancel", danger: false });
    if (!yes) return;
    await a.dismissControllerSuggestion(s.id, why.value());
    toast("Dismissed");
    await load();
  });

  const card = (s) => {
    const parts = [
      h("strong", {}, "Change ", h("span", { class: "mono" }, s.path)),
      h("div", { class: "muted text-sm" }, s.why),
      // Without a watcher filter the card says which watcher it is for.
      ...(watcher ? [] : [h("p", {}, "Watcher ", h("a", { class: "mono", href: `#/watchers/${encodeURIComponent(s.watcherId)}` }, s.watcherId))]),
      h("p", {}, `Why: ${s.reason}`),
      h("p", {}, `Expected effect: ${s.effect}`),
      lineList(s.lines ?? []),
    ];
    if (!readOnly) {
      const approveButton = h("button", { class: "small", onClick: () => track(approve(s)) }, "Approve");
      const dismissButton = h("button", { class: "small secondary", onClick: () => track(dismiss(s)) }, "Dismiss");
      buttons.push(approveButton, dismissButton);
      parts.push(h("div", { class: "row" }, approveButton, dismissButton));
    }
    return h("div", { class: "card" }, ...parts);
  };

  const load = async () => {
    try {
      // All watchers: ask for the most the store holds (100), the default answer is cut at 50.
      const list = await a.controllerSuggestions(watcher ? { repo: repoId, watcher: watcher.id } : { repo: repoId, limit: 100 });
      buttons.length = 0;
      if (list.length) mount(box, h("h3", {}, "Suggestions"), ...list.map(card));
      else mount(box, ...(empty ? [h("h3", {}, "Suggestions"), h("p", { class: "muted" }, empty)] : []));
    } catch (e) {
      mount(box, h("h3", {}, "Suggestions"), errorState(explainError(e, { what: "Could not load the suggestions." }), { onRetry: () => track(load()) }));
    }
  };

  track(load());
  return { settled: () => inflight };
}
