import { api } from "./api.js";
import { h, mount } from "./dom.js";
import { check, field } from "./fields.js";
import { errorState, explainError } from "./states.js";

// The "Move or back up" card of Settings (#1040): what a move or backup takes along. Pure helpers first, then the card.
// `totalOf` and `warningsOf` repeat `selectedSize` of src/data/selection.ts (a test ties them).

const KEEPS = ["none", "7d", "30d", "90d", "all"];
const KEEP_LABELS = { none: "None", "7d": "Last 7 days", "30d": "Last 30 days", "90d": "Last 90 days", all: "All" };

export const EXPORT_GUIDE_HREF = "https://spaghetti-code-foundry.com/guide/9-command-line/#choose-what-a-move-or-backup-takes-along";
export const keepLabel = (keep) => KEEP_LABELS[keep] ?? String(keep);

export function sizeText(bytes) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let n = bytes;
  let u = 0;
  while (n >= 1024 && u < units.length - 1) {
    n /= 1024;
    u++;
  }
  return `${u ? n.toFixed(1) : n} ${units[u]}`;
}

export const optionText = (label, sizes) => `${label} — ${sizes.count}, ${sizeText(sizes.bytes)}${sizes.estimated ? " (about)" : ""}`;

export function totalOf(choices, selection) {
  const parts = [choices.essentials, ...choices.history.map((x) => x.options[selection.history[x.type]])];
  if (selection.state && choices.state.drained) parts.push(choices.state);
  if (selection.rebuildable) parts.push(choices.rebuildable);
  return {
    count: parts.reduce((n, p) => n + p.count, 0),
    bytes: parts.reduce((n, p) => n + p.bytes, 0),
    ...(parts.some((p) => p.estimated) ? { estimated: true } : {}),
  };
}

const drainText = (d) => (d.unknown
  ? "State is left out: it could not be checked whether the Foundry is drained."
  : `State is left out until the Foundry is drained: ${d.queued} queued, ${d.running} running.`);
const rebuildText = (choices) => `Run workspaces and caches are rebuilt by the Foundry; taking them adds ${sizeText(choices.rebuildable.bytes)}.`;

export function warningsOf(choices, selection) {
  const out = [];
  if (selection.state && !choices.state.drained) out.push(drainText(choices.state));
  if (selection.rebuildable) out.push(rebuildText(choices));
  return out;
}

const bad = (text) => h("p", { class: "status bad", role: "alert" }, text);

/** The controls for one answer of the server. */
function form(r, readOnly) {
  const { choices } = r;
  const selection = { ...r.selection, history: { ...r.selection.history } };
  const total = h("p", { role: "status" });
  const stateNote = h("div", {});
  const rebuildNote = h("div", {});
  const saved = h("div", { role: "status" });
  const update = () => {
    const sum = totalOf(choices, selection);
    total.textContent = `Total: ${sum.count} items, ${sum.estimated ? "about " : ""}${sizeText(sum.bytes)}`;
    mount(stateNote, selection.state && !choices.state.drained ? h("p", { class: "muted flush" }, drainText(choices.state)) : []);
    mount(rebuildNote, selection.rebuildable ? bad(rebuildText(choices)) : []);
  };
  const changed = () => {
    mount(saved, []);
    update();
  };

  const histories = choices.history.map((x) => field(x.label,
    h("select", { name: `history-${x.type}`, disabled: readOnly, onChange: (e) => { selection.history[x.type] = e.target.value; changed(); } },
      KEEPS.map((k) => h("option", { value: k, selected: selection.history[x.type] === k }, optionText(keepLabel(k), x.options[k]))))));
  const box = (key, label) => {
    const c = check(selection[key], label);
    c.el.setAttribute("name", key);
    if (readOnly) c.el.disabled = true;
    c.el.addEventListener("change", () => {
      selection[key] = !!c.el.checked;
      changed();
    });
    return c.row;
  };

  const save = readOnly ? null : h("button", { type: "button", class: "primary" }, "Save the choice");
  save?.addEventListener("click", async () => {
    save.disabled = true;
    mount(saved, []);
    const sent = { ...selection, history: { ...selection.history } };
    try {
      await api.saveDataSelection(sent);
      // a change made while it was saving is not saved yet
      if (JSON.stringify(sent) === JSON.stringify(selection)) mount(saved, h("p", { class: "status ok" }, "Saved."));
    } catch (e) {
      mount(saved, bad(explainError(e, { what: "The choice was not saved." }).what));
    } finally {
      save.disabled = false;
    }
  });

  update();
  const never = { count: choices.never.count + choices.unknown.count, bytes: choices.never.bytes + choices.unknown.bytes };
  return [
    r.problem ? bad(`${r.problem[0].toUpperCase()}${r.problem.slice(1)}. The defaults are shown.`) : null,
    choices.complete ? null : bad("Some parts of the data folder could not be read. The real sizes may be larger."),
    h("p", { class: "flush" }, `${optionText("Always included: settings, users, repositories and the other essentials", choices.essentials)}`),
    ...histories,
    box("state", optionText("Take state along when the Foundry is drained (queue, notices, Your turn)", choices.state)),
    stateNote,
    box("rebuildable", optionText("Take run workspaces and caches along", choices.rebuildable)),
    rebuildNote,
    h("p", { class: "muted flush" }, `${optionText("Never taken: items of this computer, locks, temporary and unknown files", never)}`),
    h("p", { class: "muted flush" }, "Set up again on the new computer:"),
    h("ul", {}, choices.redo.map((line) => h("li", {}, line))),
    total,
    save ? h("div", { class: "row" }, save) : null,
    saved,
  ].filter(Boolean);
}

/** What an import still waits for (#1042): shown only while it waits. Nothing is shown when the call fails. */
export function importPausedNotice({ readOnly = false } = {}) {
  const box = h("div", {});
  const load = async () => {
    let paused;
    try {
      paused = (await api.dataImport()).paused;
    } catch {
      return;
    }
    if (!paused) return void mount(box, []);
    const failed = h("div", {});
    const start = readOnly ? null : h("button", { type: "button", class: "primary" }, "Start watchers and schedules");
    const startNow = async (button, override) => {
      button.disabled = true;
      try {
        const r = await api.confirmImport(override);
        mount(box, [h("p", { class: "status ok", role: "status" }, "Watchers, schedules and queued runs have started."),
          r?.handover ? h("p", { class: "flush" }, "Now retire the old computer: save the hand-over file from the card below and run ", h("code", {}, "scf admin retire --data @handover.json"), " there.") : null].filter(Boolean));
      } catch (e) {
        button.disabled = false;
        // a required item of the redo list is missing: say which, and let the owner start anyway
        if (!override && e.data?.canOverride) {
          const anyway = h("button", { type: "button" }, "Start anyway");
          anyway.addEventListener("click", () => startNow(anyway, true));
          const items = e.data.missing ?? [];
          mount(failed, [
            bad(items.length ? "They were not started. This computer still misses:" : "They were not started. The redo list cannot be read."),
            items.length ? h("ul", {}, items.map((i) => h("li", {}, `${i.name}: ${i.how}`))) : null,
            h("div", { class: "row" }, anyway),
          ].filter(Boolean));
          return;
        }
        mount(failed, bad(explainError(e, { what: "They were not started." }).what));
      }
    };
    start?.addEventListener("click", () => {
      mount(failed, []);
      void startNow(start, false);
    });
    mount(box, h("div", { class: "card mb-14" }, h("h3", {}, "Imported: waiting for you"),
      h("p", { class: "flush" }, `This Foundry was imported${paused.host ? ` from ${paused.host}` : ""}. Watchers, schedules and queued runs wait until you start them. Stop the Foundry on the old computer first.`),
      paused.todo.length ? h("ul", {}, paused.todo.map((line) => h("li", {}, line))) : [],
      start ? h("div", { class: "row" }, start) : [], failed));
  };
  void load();
  return box;
}

/** The "Move or back up" card. It loads by itself and drops an answer that a newer load has replaced. */
export function dataSelectionPanel({ readOnly = false } = {}) {
  const body = h("div", { class: "stack" });
  let loads = 0;
  const load = async () => {
    const my = ++loads;
    mount(body, h("p", { class: "muted", role: "status" }, "Counting the data folder…"));
    try {
      const r = await api.dataSelection();
      if (my === loads) mount(body, form(r, readOnly));
    } catch (e) {
      if (my === loads) mount(body, errorState(explainError(e, { what: "The choices could not be loaded." }), { onRetry: load }));
    }
  };
  void load();
  return h("div", { class: "card mb-14" }, h("h3", {}, "Move or back up"),
    h("p", { class: "muted flush" }, "Choose what a move or backup takes along. On the server's computer, ",
      h("code", {}, "scf data export --out <file>"), " writes the bundle and ", h("code", {}, "scf data import"), " reads it in. ",
      h("a", { href: EXPORT_GUIDE_HREF, target: "_blank", rel: "noopener noreferrer" }, "How to move or back up (user guide)"), "."), body);
}
