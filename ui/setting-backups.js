import { api } from "./api.js";
import { confirmDialog, h, mount, saveToast, table, timeAgo, toast } from "./dom.js";
import { errorState, explainError, loadingState } from "./states.js";

// "Recent changes" of watchers and of the settings: who changed what and why, with an Undo for each change that can be undone.

/** The longest reason the server takes. */
export const REASON_MAX = 200;

/** A labelled "Why (optional)" input. `value()` is the text typed, trimmed; `clear()` empties it. */
export function reasonField() {
  // not the helpers of watcher-options.js: this module is also loaded by the page of a normal user
  const el = h("input", { value: "", maxlength: REASON_MAX });
  return { node: h("label", { class: "field" }, h("span", {}, "Why (optional)"), el), value: () => el.value.trim(), clear: () => (el.value = "") };
}

const ACTION_WORDS = { add: "Added", change: "Changed", remove: "Deleted", undo: "Undone", reset: "Reset" };

/** What a change did, as lines: the changed options with their values (a masked one only says "changed"). */
export function changeLines(b) {
  const lines = (b.changes ?? []).slice(0, 6).map((c) => (c.old === undefined ? `${c.path}: changed` : `${c.path}: ${c.old} → ${c.new}`));
  const more = (b.changes?.length ?? 0) - lines.length;
  return more > 0 ? [...lines, `… and ${more} more`] : lines;
}

/** The values that go back, with old and new swapped, under `intro`. */
function backView(b, intro) {
  const lines = (b.changes ?? []).slice(0, 6).map((c) => (c.old === undefined ? `${c.path}: changed back` : `${c.path}: ${c.new} → ${c.old}`));
  return h("div", {}, h("p", { class: "flush" }, intro), h("ul", {}, lines.map((x) => h("li", { class: "mono" }, x))));
}

/** What an undo will do, in words. For a change it lists the options that go back, with the values swapped. */
export function undoView(b) {
  if (b.action === "add") return h("p", { class: "flush" }, `The watcher ${b.watcherId} is removed again.`);
  if (b.action === "remove") return h("p", { class: "flush" }, `The watcher ${b.watcherId} is added back with its old options.`);
  return backView(b, `The watcher ${b.watcherId} goes back to its value before this change:`);
}

const who = (b) => `${b.by?.name ?? "someone"}${b.actor && b.actor !== "person" ? ` (${b.actor})` : ""}`;

/**
 * The list of changes in `box`: `list()` reads them, `send(id, reason)` undoes one, `what(b)` and `undoBody(b)` say what it is.
 * After an undo that failed or ran out of time the list is read again before any Undo button is shown, because the undo may
 * have been written.
 */
async function recentChanges(box, { list, send, what, undoBody, readOnly, onUndone }) {
  let busy = false;
  let inflight = Promise.resolve();
  const track = (p) => {
    inflight = p;
    return p;
  };
  const load = async () => {
    mount(box, h("h3", {}, "Recent changes"), loadingState("Loading the recent changes…", { rows: 2 }));
    try {
      draw(await list());
    } catch (e) {
      mount(box, h("h3", {}, "Recent changes"), errorState(explainError(e, { what: "Could not load the recent changes." }), { onRetry: () => track(load()) }));
    }
  };
  const undo = async (b) => {
    if (busy) return;
    const why = reasonField();
    const yes = await confirmDialog({ title: "Undo this change?", body: h("div", { class: "stack" }, undoBody(b), why.node), confirm: "Undo", cancel: "Cancel", danger: false });
    if (!yes) return;
    busy = true;
    let done = false;
    try {
      const answer = await send(b.id, why.value());
      done = true;
      saveToast(answer, "Undone");
    } catch (e) {
      toast(e?.name === "TimeoutError" ? "The undo did not finish in time. It may have been done: look at the list." : e.message, "error");
    } finally {
      busy = false;
    }
    if (done && onUndone) return onUndone();
    await load();
  };
  const row = (b) => h("tr", {},
    h("td", {}, h("span", { title: b.at }, timeAgo(b.at))),
    h("td", {}, who(b)),
    h("td", {}, h("strong", {}, ACTION_WORDS[b.action] ?? b.action), " ", what(b),
      h("ul", { class: "flush" }, changeLines(b).map((x) => h("li", { class: "mono" }, x)))),
    h("td", {}, b.reason ?? ""),
    h("td", {}, b.canUndo
      ? (readOnly ? null : h("button", { class: "small", onClick: () => track(undo(b)) }, "Undo"))
      : h("span", { class: "muted" }, b.cannotUndo ?? "")));
  const draw = (changes) => {
    mount(box, h("h3", {}, "Recent changes"),
      changes.length
        ? table(["When", "Who", "What", "Why", "Undo"], changes.map(row), { label: "Recent changes", class: "compact" })
        : h("p", { class: "muted" }, "No changes kept yet."));
  };
  await track(load());
  return { settled: () => inflight };
}

/**
 * Draws the list into `box`: the newest changes of one watcher (`watcher`) or of all (`limit` of them). `onUndone()` runs after an
 * undo worked (the page then draws itself again). `readOnly`: the list without Undo buttons. `a` is the API.
 * Resolves when the first load is done, and returns `{ settled() }`: a promise for the latest load or undo, for tests and callers.
 */
export function renderRecentChanges(box, { watcher, repo, limit = 20, readOnly = false, onUndone, a = api } = {}) {
  return recentChanges(box, {
    list: () => a.settingBackups({ watcher, repo, limit }),
    send: (id, reason) => a.undoSettingBackup(id, reason),
    what: (b) => h("span", { class: "mono" }, b.watcherId),
    undoBody: undoView,
    readOnly,
    onUndone,
  });
}

/** The same for the changes of the settings in config.yaml. */
export function renderConfigChanges(box, { limit = 20, readOnly = false, onUndone, a = api } = {}) {
  return recentChanges(box, {
    list: () => a.configBackups({ limit }),
    send: (id, reason) => a.undoConfigBackup(id, reason),
    what: () => null,
    undoBody: (b) => backView(b, "These settings go back to their value before this change:"),
    readOnly,
    onUndone,
  });
}
