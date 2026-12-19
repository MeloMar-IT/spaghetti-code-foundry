import { api } from "./api.js";
import { confirmDialog, h, mount, toast } from "./dom.js";
import { confirmChange } from "./watcher-preview.js";

// "Check my setup" on the page of a watcher of a repository: the wrong or risky values, each fix only through the preview.

export const FIX_REASON = "Fix from Check my setup";

const NOTES = {
  "ai-off": "Only the rules were checked: the AI review did not run.",
  "ai-failed": "Only the rules were checked: the AI review did not run.",
  "ai-unusable": "Only the rules were checked: the AI review did not give a usable answer.",
  "private-input": "Only the rules were checked: the settings contain text that is not sent to the AI.",
};

/**
 * Applies the fix of a finding: the preview, the person's confirmation, then the save with the preview's `shown`
 * (the server keeps a backup). Answers false when the person said no. Throws when the preview is not ok or the save fails.
 */
export async function applyFix(a, repoId, w, finding, ask = confirmDialog) {
  const patch = finding.fix.patch;
  const c = await confirmChange(await a.previewRepoWatcherChange(repoId, w.id, patch), ask, { title: "Apply this fix?", confirm: "Apply fix" });
  if (c === null) return false;
  await a.saveRepoWatcher(repoId, w.id, patch, c.shown, c.reason?.trim() ? c.reason : FIX_REASON);
  return true;
}

/**
 * Draws the "Check my setup" button into `box`. Returns `{ settled() }`: a promise for the latest check or fix, for tests.
 * `onFixed()` runs after a fix was saved, or after a late one that may have been saved. `a` is the API, `ask` the confirm dialog.
 */
export function renderSetupReview(box, { a = api, repoId, watcher, onFixed, ask } = {}) {
  let inflight = Promise.resolve();
  let busy = false;
  const track = (p) => {
    inflight = p;
    return p;
  };
  const button = h("button", { class: "small", onClick: () => track(check()) }, "Check my setup");
  const result = h("div", { class: "mt-6" });
  mount(box, h("h3", {}, "Check my setup"), h("p", { class: "muted text-sm" }, "Looks for wrong or risky values in this watcher."), button, result);

  const fix = async (finding, fixButton) => {
    if (busy) return;
    busy = true;
    fixButton.disabled = true;
    try {
      if (await applyFix(a, repoId, watcher, finding, ask)) {
        toast("Fix saved");
        onFixed?.();
      }
    } catch (e) {
      toast(e.message, "error");
      if (e?.late) onFixed?.();
    } finally {
      busy = false;
      fixButton.disabled = false;
    }
  };

  const line = (f) => {
    const fixButton = f.fix ? h("button", { class: "small", onClick: () => track(fix(f, fixButton)) }, "Preview fix") : null;
    return h("li", {},
      h("strong", {}, f.level === "risky" ? "Risky" : "Wrong"), " ",
      h("span", { class: "mono" }, f.path), ": ", f.message,
      f.fix ? h("div", { class: "muted text-sm" }, `Fix: ${f.fix.text} `, fixButton) : null);
  };

  const draw = (r) => {
    const findings = r.findings ?? [];
    mount(result,
      findings.length ? h("ul", {}, findings.map(line)) : h("p", {}, "No wrong or risky values found."),
      r.fallback && NOTES[r.fallback] ? h("p", { class: "muted text-sm" }, NOTES[r.fallback]) : null);
  };

  const check = async () => {
    if (busy) return;
    busy = true;
    button.disabled = true;
    mount(result, h("div", { class: "row" }, h("span", { class: "spinner" }), h("span", { class: "muted" }, "Checking…")));
    try {
      draw(await a.reviewRepoWatcher(repoId, watcher.id));
    } catch (e) {
      mount(result);
      toast(e.message, "error");
    } finally {
      busy = false;
      button.disabled = false;
    }
  };

  return { settled: () => inflight };
}
