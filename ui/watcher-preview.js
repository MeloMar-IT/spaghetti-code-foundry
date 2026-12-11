import { confirmDialog, h } from "./dom.js";
import { reasonField } from "./setting-backups.js";

// What a change of a watcher will do, shown before it is saved.

export const problemLine = (p) => (p.path ? `${p.path}: ${p.message}` : p.message);

/** The diff and the problems of a preview from the server. */
export function previewView(p) {
  const lines = (p.diff ?? []).map((c) => h("li", { class: "mono" }, c.old === undefined ? `${c.path}: changed` : `${c.path}: ${c.old} → ${c.new}`));
  // options that could not be read have no "after": then only the problems say something
  const diff = p.after === null ? []
    : [h("h3", {}, p.action === "add" ? "The new watcher" : "What changes"), lines.length ? h("ul", {}, lines) : h("p", { class: "muted" }, "Nothing changes.")];
  const problems = p.problems?.length ? [h("h3", {}, "Problems"), h("ul", {}, p.problems.map((x) => h("li", {}, problemLine(x))))] : [];
  return h("div", { class: "stack" }, diff, problems);
}

/**
 * Shows the preview with a "Why (optional)" field. Answers `{ shown, reason }` for a change that was confirmed (`reason` may be
 * empty), null when the person said no. Throws the first problem of a preview that cannot be saved.
 */
export async function confirmChange(p, ask = confirmDialog, words = {}) {
  if (!p.ok) throw Object.assign(new Error(problemLine(p.problems[0])), { status: p.problems[0].path === "id" ? 409 : 400 });
  const why = reasonField();
  const yes = await ask({ title: "Save this change?", confirm: "Confirm and save", cancel: "Cancel", ...words, body: h("div", { class: "stack" }, previewView(p), why.node), danger: false });
  return yes ? { shown: p.shown, reason: why.value() } : null;
}

/** The `shown` of a preview that was confirmed; null when the person said no. Throws the first problem of one that cannot be saved. */
export async function confirmPreview(p, ask = confirmDialog, words = {}) {
  const c = await confirmChange(p, ask, words);
  return c ? c.shown : null;
}

/** Enables or disables a watcher after showing the change. Answers false when the person said no. */
export async function toggleWatcher(a, repoId, w, ask = confirmDialog) {
  const change = { enabled: !w.enabled };
  const c = await confirmChange(await a.previewRepoWatcherChange(repoId, w.id, change), ask);
  if (c === null) return false;
  await a.saveRepoWatcher(repoId, w.id, change, c.shown, c.reason);
  return true;
}
