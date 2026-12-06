// The selected change of a layout (the Advanced screens), on both run pages. It draws the summary the page already has.
// The stage strip, the action buttons and the human checks are the run header's own elements, moved into place, so
// approve, reject, retry, cancel and the checks behave exactly as on the current page. Everything else of the page
// stays below.
import { api } from "./api.js";
import { h, mount, timeAgo } from "./dom.js";
import { PHASES } from "./phases.js";
import { runPhase, runTitle } from "./run-header.js";
import { planPoints } from "./request-model.js";
import { todayModel } from "./today.js";
import { art, card, chatCard, contextCard, planList, row, rowList, stageList, stat, title, WORDS } from "./layout-screens.js";

/** The blocks of each layout's selected-change screen. Atlas shows its portfolio on the Runs list instead. */
export const CHANGE_BLOCKS = {
  hearth: ["strip", "plan", "details", "checks"],
  launchpad: ["stats", "plan", "details", "checks"],
  storyboard: ["stages", "plan", "context", "control", "links", "checks"],
  workbench: ["list", "plan", "following", "details", "checks"],
  studio: ["preview", "plan", "checks"],
  fieldnotes: ["plan", "ledger", "notes", "checks"],
  signal: ["stats", "plan", "details", "checks"],
  playroom: ["plan", "details", "checks"],
  concierge: ["chat", "planhead", "plan", "details", "checks"],
  atlas: ["plan", "details", "checks"],
};

const HEADINGS = {
  hearth: (t, p) => [t, `Changes / ${t} / ${p}`],
  launchpad: (t) => ["Pick the next step.", `Everything for ${t}, grouped around the work.`],
  storyboard: (t) => [t, "Know where you are, what happened, and what comes next."],
  workbench: (t, p) => [t, `${p}: what this change is doing now.`],
  studio: (t, p) => ["See what you are making.", `${t} / ${p}`],
  fieldnotes: (t) => ["A plan worth reading.", t],
  signal: (t, p) => [`${t} / ${p}`, "A clear signal, without the noise."],
  playroom: () => ["One change. Your say.", "A little personality. A very clear next step."],
  concierge: () => [null, null],
  atlas: (t) => [t, "A clear view across projects, without losing the next action."],
};

/** The words under the title of the request: its lines after the first. */
const requestText = (s) => String(s?.task ?? "").split(/\r?\n/).slice(1).join(" ").trim();

/** The facts beside the plan. A fact the run does not have is shown as such. */
export function changeFacts(s, ago = timeAgo) {
  const at = s?.finishedAt || s?.startedAt;
  return [
    ["Repository", s?.vars?.github_repo || "Not recorded"],
    ["Branch", s?.branch || "Not recorded"],
    ["Flow", s?.flow || "Not recorded"],
    ["Checks to try", Array.isArray(s?.checks) && s.checks.length ? String(s.checks.length) : "None listed"],
    ["Updated", at ? ago(at) : "Not recorded"],
  ];
}

/** `parts` are the elements of the run header; `showDetails` opens the Details tab below. */
export function createLayoutChange(layout, { parts, showDetails, a = api } = {}) {
  const blocks = CHANGE_BLOCKS[layout];
  const el = h("div", { class: "layout-screen ls-change" });
  el.hidden = true;
  let others = null; // the person's runs, read once for the layouts that list them
  let asked = false;
  let last = null;
  const wantsRuns = blocks.some((b) => b === "list" || b === "ledger" || b === "stats");

  const box = (name, ...children) => card(name, ...children);
  // the header's own elements: one node each, so a redraw only moves it again
  const actions = h("div", { class: "lb-actions" }, parts.actions);

  const BUILD = {
    strip: () => h("div", { class: "lb-strip a-stages" }, parts.strip),
    stages: ({ phase }) => box("stages", stageList(phase)),
    stats: () => {
      const model = todayModel(others ?? [], [], {});
      const value = (key) => (others ? model.counts[key] ?? 0 : "—");
      return h("ul", { class: "lb-stats a-stats" }, [["check", "Needs attention", "Waiting for you"], ["building", "Building", "Work is in progress"], ["ready", "Ready to check", "Check your change"]]
        .map(([key, label, note]) => stat(label, value(key), note, "#/runs", `layout-change-count-${key}`)));
    },
    plan: ({ s, label }) => {
      const points = planPoints(s);
      return box("plan", h("span", { class: "lb-badge" }, label), h("h2", {}, runTitle(s)), requestText(s) ? h("p", { class: "lb-lead" }, requestText(s)) : null,
        planList(points), actions);
    },
    details: ({ s }) => box("details", h("h2", {}, "Change details"),
      h("dl", { class: "lb-pairs" }, changeFacts(s).flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])),
      h("button", { type: "button", class: "btn", "data-focus": "layout-change-details", onClick: showDetails }, "Show run details")),
    checks: () => h("div", { class: "lb-checks a-checks" }, parts.checks),
    context: () => contextCard("layout-change"),
    control: () => box("control", h("h2", {}, "You stay in control"), h("p", {}, "When a plan needs your decision, nothing is built from it until you decide.")),
    links: () => h("p", { class: "lb-counter-links a-links" }, h("button", { type: "button", class: "lb-text-button", onClick: showDetails }, "Run details"), h("a", { href: "#/repos" }, "Repositories")),
    following: () => box("following", h("h2", {}, "What happens next?"), h("p", {}, "The line under “Now” below says what this change waits for.")),
    list: ({ s }) => box("list", h("h2", {}, WORDS.changes), rowList((others ?? []).slice(0, 5).map((r) => row(runTitle(r), r.status,
      h("a", { class: "lb-pick", href: `#/runs/${encodeURIComponent(r.runId)}`, "data-focus": `layout-change-pick-${r.runId}` }, "Open"), r.runId === s.runId))),
    h("a", { class: "btn", href: "#/start", "data-focus": "layout-change-start" }, "+ New change")),
    ledger: ({ s }) => box("ledger", h("span", { class: "lb-kicker" }, "Other changes"), rowList((others ?? []).filter((r) => r.runId !== s.runId).slice(0, 3).map((r) => row(runTitle(r), r.status,
      h("a", { href: `#/runs/${encodeURIComponent(r.runId)}`, "data-focus": `layout-change-other-${r.runId}` }, "Open"))))),
    notes: ({ s }) => box("notes", art(), h("div", {}, h("h2", {}, "Your helpful foundry."), h("p", {}, "You bring the idea. SCF makes the next step understandable."), h("a", { href: "#/help" }, WORDS.helpLink)),
      h("div", { class: "lb-technical" }, h("span", { class: "lb-kicker" }, "Technical notes"), changeFacts(s).map(([k, v]) => h("p", {}, `${k}: ${v}`)))),
    preview: ({ s }) => box("preview", h("div", { class: "lb-preview-bar" }, h("span", { "aria-hidden": "true" }, "● ● ●"), h("span", {}, `Result · ${runTitle(s)}`)),
      h("div", { class: "lb-preview-body" }, h("h2", {}, runTitle(s)), h("p", {}, WORDS.noPreview), h("a", { class: "btn", href: "#/repos" }, "Open the project list"),
        h("button", { type: "button", class: "btn", onClick: showDetails }, "Show run details"))),
    chat: () => chatCard("layout-change"),
    planhead: ({ s, label }) => title("A plan you can inspect.", `${runTitle(s)} / ${label}`),
  };

  function draw(s, job) {
    const p = runPhase(s, job);
    const phase = Number.isInteger(p.current) ? p.current : PHASES.findIndex((x) => x.word === p.current);
    const label = s.status === "waiting" ? "Waiting for your decision" : { running: "Running", succeeded: "Finished", failed: "Needs attention", stopped: "Stopped", cancelled: "Cancelled", queued: "Waiting in the queue" }[s.status] ?? s.status;
    const [heading, sub] = HEADINGS[layout](runTitle(s), phase >= 0 ? PHASES[phase].word : label);
    const ctx = { s, label, phase: phase >= 0 ? phase : null };
    mount(el, heading ? title(heading, sub, layout === "fieldnotes" ? "Your work, in plain sight" : null) : null, blocks.map((name) => BUILD[name](ctx)));
    el.hidden = false;
  }

  function update(s, job = null) {
    if (!s) return;
    last = [s, job];
    draw(s, job);
    if (wantsRuns && !asked) {
      asked = true;
      Promise.resolve().then(() => a.runs()).then((v) => {
        if (!Array.isArray(v)) return;
        others = v;
        if (last) draw(...last);
      }, () => {}); // without the list the plan and its actions are still complete
    }
  }

  return { el, update };
}
