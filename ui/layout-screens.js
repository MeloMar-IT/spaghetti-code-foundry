// The pictured screens of the ten layouts: Today and Administration. Every layout is built from the same blocks, filled
// from the data the current pages read, with the same action buttons. A layout chooses which blocks it shows and (in
// ui/layouts/screens.css) where they go. No block invents a value. Relative imports, so a test can load it.
import { h } from "./dom.js";
import { PHASES } from "./phases.js";
import { HOME } from "./simple-words.js";
import { SHOWN, actionNode, causeDetails } from "./today.js";

export const WORDS = {
  stats: { check: ["Needs attention", "Waiting for you"], building: ["Building", "Work is in progress"], ready: ["Ready to check", "Check your change"] },
  badge: "Needs your review",
  clear: "Nothing needs you right now.",
  helpTitle: "A little help?",
  helpText: "Tell us your goal. Find your next step.",
  helpLink: "Open Help",
  changes: "Your changes",
  noChanges: "No changes in progress.",
  view: "View progress",
  noPlan: "No plan summary is stored for this change.",
  noPreview: "No preview is shown here. Where this project supports it, Try it on the project page runs the result.",
};

const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const decisions = (model) => (model.attention.length ? `${count(model.attention.length, "decision", "decisions")} waiting.` : "Nothing waiting.");
const dayText = (now) => new Date(now).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" });

/** The words and blocks of each layout's Today and Administration screens. `next`: heading of the next decision. */
export const DEFS = {
  hearth: { home: ["stats", "next", "help", "changes"], heading: () => "A good day to make something.", next: "Your next good decision.", admin: ["stats", "problems", "help", "table"], adminHeading: ["Administration", "Keep the foundry healthy, predictable and accountable."] },
  launchpad: { home: ["tiles", "moving", "help"], heading: () => "What would you like to make happen?", sub: "Start a change, check a result, or pick up where you left off.", admin: ["stats", "problems", "table"], adminHeading: ["Run a healthy foundry.", "Operational shortcuts, with one clear place for each responsibility."] },
  storyboard: { home: ["stages", "plan", "context", "control"], heading: () => "Every change has a path.", sub: "Know where you are, what happened, and what comes next.", admin: ["problems", "table", "controls"], adminHeading: ["Administration", "Know where you are, what happened, and what comes next."] },
  workbench: { home: ["list", "plan", "following", "help", "activity"], heading: null, admin: ["controls", "problems", "table"], adminHeading: ["Administration", "A workspace for keeping work moving."] },
  studio: { home: ["preview", "review"], heading: () => "See what you are making.", admin: ["stats", "table", "problems"], adminHeading: ["Administration", "Healthy projects start with a healthy workspace."] },
  fieldnotes: { home: ["decision", "ledger", "notes"], heading: () => "The next chapter is yours.", kicker: "Your work, in plain sight", sub: (m) => dayText(m.now), admin: ["table", "problems"], adminHeading: ["The foundry, reviewed.", null] },
  signal: { home: ["stats", "next", "activity", "changes"], heading: (m) => decisions(m), sub: "A clear signal, without the noise.", next: "Your decision is waiting.", changes: "Active changes", admin: ["stats", "problems", "table"], adminHeading: ["Administration / Overview", "A clear signal, without the noise."] },
  playroom: { home: ["start", "turn", "progress"], heading: () => "Big idea? Let us build it.", sub: "A little personality. A very clear next step.", admin: ["stats", "problems", "table"], adminHeading: ["Keep the sparks flying.", "A little personality. A very clear next step."] },
  concierge: { home: ["chat", "planhead", "plan", "note"], heading: null, admin: ["problems", "table", "stats"], adminHeading: ["Administration", "A human view of workspace health."] },
  atlas: { home: ["feature", "working", "counts", "recent", "help"], heading: () => "Your ideas, taking shape.", sub: "A clear view across projects, without losing the next action.", admin: ["stats", "table"], adminHeading: ["Administration / Portfolio", "A clear view across projects, without losing the next action."] },
};

export const title = (text, sub, kicker) => h("header", { class: "lb-title a-title" }, kicker ? h("span", { class: "lb-kicker" }, kicker) : null, h("h1", {}, text), sub ? h("p", {}, sub) : null);
export const card = (name, ...children) => h("section", { class: `lb-card lb-${name} a-${name}` }, ...children);
const startLink = (focus, cls = "btn primary") => h("a", { class: cls, href: "#/start", "data-focus": `${focus}-start` }, "+ New change");
const badge = (text) => h("span", { class: "lb-badge" }, text);
const link = (href, text, focus, cls = "btn") => h("a", { class: cls, href, "data-focus": focus }, text);

export const stat = (label, value, note, href, focus) => h("li", {},
  h(href ? "a" : "div", { class: "lb-card lb-stat", href: href || null, "data-focus": focus },
    h("span", { class: "lb-stat-label" }, label), h("span", { class: "lb-stat-value" }, String(value)), h("span", { class: "lb-stat-note" }, note)));

export const art = () => h("img", { class: "lb-art", src: "/layouts/assets/scf-character.jpg", alt: "" }); // decoration beside words

export const helpCard = (focus, name = "help", heading = WORDS.helpTitle, text = WORDS.helpText) => card(name,
  h("div", { class: "lb-help-text" }, h("h2", {}, heading), h("p", {}, text), h("a", { href: "#/help", "data-focus": `${focus}-help` }, WORDS.helpLink)),
  art());

/** Help with the plan, without artwork: it sits beside a decision. */
export const contextCard = (focus) => card("context", h("h2", {}, "Need context?"), h("p", { class: "lb-lead" }, "The plan turns your request into a clear agreement. Check what is included and what is missing."), h("a", { class: "btn", href: "#/help", "data-focus": `${focus}-context-help` }, WORDS.helpLink));

export const row = (name, line, action, current = false) => h("li", { "aria-current": current ? "true" : null }, h("div", {}, h("strong", {}, name), h("span", {}, line)), action);
export const rowList = (rows, empty = WORDS.noChanges) => (rows.length ? h("ul", { class: "lb-rows" }, rows) : h("p", { class: "muted" }, empty));

const waitingRows = (model, focus, from = 0) => model.attention.slice(from, SHOWN).map((c) => row(c.title, c.sentence, actionNode(c, `${focus}-row`)));
const runningRows = (model, focus) => model.building.slice(0, SHOWN).map((b) => row(b.title, b.line, b.href ? link(b.href, WORDS.view, `${focus}-building-${b.id ?? "x"}`) : null));

/** "and N more" links, so a list that is cut stays reachable. */
function moreLinks(model, focus) {
  const by = (key) => model.counters.find((c) => c.key === key);
  return [[model.attention.length - SHOWN, by("check"), "needs"], [model.building.length - SHOWN, by("building"), "building"]]
    .map(([n, c, key]) => (n > 0 && c ? h("p", {}, h("a", { href: c.href, "data-focus": `${focus}-more-${key}` }, HOME.more(n))) : null));
}

/** The plan as written: what was asked and what the Foundry assumed. Nothing is filled in when there is none. */
export function planList(points = []) {
  const part = (kind, heading) => {
    const list = points.filter((p) => p.kind === kind);
    return list.length ? [h("h3", {}, heading), h("ul", { class: "lb-ticks" }, list.map((p) => h("li", {}, p.text)))] : [];
  };
  const out = [...part("asked", "What will change"), ...part("assumed", "What the Foundry assumed")];
  return out.length ? h("div", { class: "lb-plan-points" }, out) : h("p", { class: "muted" }, WORDS.noPlan);
}

/** The five stages. `current` is the index of the phase the change is in, or null when it has none. */
export function stageList(current) {
  const state = (i) => (current === null ? "Not started" : i < current ? "Completed" : i === current ? "Now" : "Waiting");
  return h("ol", { class: "lb-stages" }, PHASES.map((p, i) => h("li", { "data-state": current === null || i > current ? "later" : i < current ? "done" : "now", "aria-current": i === current ? "step" : null },
    h("span", { class: "lb-dot", "aria-hidden": "true" }, current !== null && i < current ? "✓" : String(i + 1)), h("strong", {}, p.word), h("span", {}, state(i)))));
}

/** The selected change of a Today screen: the first decision, with its stored plan and phase. */
export function selectedOf(model, projects = [], runs = [], id = null) {
  const item = (id === null ? null : model.attention.find((c) => c.id === id)) ?? model.attention[0] ?? null;
  if (!item) return null;
  const todo = projects.flatMap((p) => p.todo ?? []).find((c) => c.id === item.id);
  const run = (Array.isArray(runs) ? runs : []).find((r) => r.runId === item.id);
  const at = run?.state?.next ? PHASES.findIndex((p) => p.key === run.phaseKey) : -1;
  return { ...item, summary: todo?.sentence ?? "", points: todo?.points ?? [], checks: todo?.checkRun?.checks ?? [], phase: at >= 0 ? at : 1 };
}

const planBody = (sel, focus, label = badge(WORDS.badge)) => (sel
  ? [label, h("h2", {}, sel.title), h("p", { class: "lb-lead" }, sel.summary || sel.sentence), planList(sel.points), causeDetails(sel, focus), h("div", { class: "lb-actions" }, actionNode(sel, focus))]
  : [h("h2", {}, WORDS.clear), h("p", {}, HOME.buildText), h("div", { class: "lb-actions" }, startLink(focus))]);

const activityRows = (model) => [
  ...model.attention.slice(0, 2).map((c) => ["Waiting for you", c.title]),
  ...model.building.slice(0, 2).map((b) => ["In progress", b.title]),
  ...(model.safePoint ? [[model.safePoint.line, model.safePoint.title]] : []),
].slice(0, 3);

/** Ask Foundry opens through its own button, which exists only while the assistant is switched on. */
export function askButton(doc = globalThis.document) {
  const box = doc?.getElementById?.("ask-scf");
  const button = box && !box.hidden ? box.querySelector?.("button") : null;
  return button ? h("button", { type: "button", class: "btn", onClick: () => button.click() }, "Open Ask Foundry") : null;
}

export const chatCard = (focus) => card("chat",
  h("div", { class: "lb-chat-head" }, art(), h("div", {}, h("h2", {}, "Ask Foundry / Help"), h("p", {}, "Here to help you make progress"))),
  h("p", { class: "lb-lead" }, "The plan beside this stays the source of truth. Approvals are always shown there, never only in a conversation."),
  h("div", { class: "lb-chat-actions" }, askButton(), link("#/help", WORDS.helpLink, `${focus}-help`), link("#/start", "Describe a change", `${focus}-describe`)));

const byKey = (model, key) => model.counters.find((c) => c.key === key);

/** Today's blocks by name. Each returns one node. */
const HOME_BLOCKS = {
  stats: ({ model, focus }) => h("nav", { class: "a-stats", "aria-label": HOME.countersLabel }, h("ul", { class: "lb-stats" }, model.counters.filter((c) => WORDS.stats[c.key])
    .map((c) => stat(WORDS.stats[c.key][0], c.count, WORDS.stats[c.key][1], c.href, `${focus}-count-${c.key}`)))),
  next: ({ model, focus, def }) => {
    const first = model.attention[0] ?? null;
    return card("next", ...(first
      ? [badge(WORDS.badge), h("h2", {}, def.next ?? "Your next decision."), h("p", {}, h("strong", {}, first.title), ` — ${first.sentence}`), causeDetails(first, focus), actionNode(first, focus)]
      : [h("h2", {}, WORDS.clear), h("p", {}, HOME.buildText), startLink(focus)]));
  },
  help: ({ focus }) => helpCard(focus),
  changes: ({ model, focus, def }) => card("changes", h("h2", {}, def.changes ?? WORDS.changes),
    rowList([...waitingRows(model, focus), ...runningRows(model, focus)]), moreLinks(model, focus)),
  activity: ({ model }) => card("activity", h("h2", {}, "Latest activity"),
    activityRows(model).length ? h("ul", { class: "lb-feed" }, activityRows(model).map(([what, name]) => h("li", {}, h("strong", {}, what), h("span", {}, name)))) : h("p", { class: "muted" }, "Nothing to show yet.")),
  tiles: ({ model, focus }) => {
    const first = model.attention[0];
    const ready = model.lists.ready?.[0];
    const tile = (cls, mark, name, text, action) => h("section", { class: `lb-card lb-tile ${cls}` }, h("span", { class: "lb-mark", "aria-hidden": "true" }, mark), h("h2", {}, name), h("p", {}, text), action);
    return h("div", { class: "lb-tiles a-tiles" },
      tile("is-lead", "+", "Make something new", "Describe an idea in your own words.", startLink(`${focus}-tile`)),
      tile("is-plan", "✓", "Check what waits", first ? `${first.title}: ${first.sentence}` : WORDS.clear, first ? actionNode(first, `${focus}-tile`) : null),
      tile("is-result", "◉", "See your results", ready ? `${ready.title} is ready to check.` : "Nothing is ready to check yet.", ready ? link(ready.href, "Open the result", `${focus}-tile-ready`) : null));
  },
  moving: ({ model, focus }) => card("moving", h("h2", {}, "Still moving"), rowList([...waitingRows(model, focus, 1), ...runningRows(model, focus)]), moreLinks(model, focus)),
  stages: ({ sel }) => card("stages", stageList(sel ? sel.phase : null)),
  plan: ({ sel, focus }) => card("plan", ...planBody(sel, focus)),
  context: ({ focus }) => contextCard(focus),
  control: () => card("control", h("h2", {}, "You stay in control"), h("p", {}, "When a plan needs your decision, nothing is built from it until you decide.")),
  list: ({ model, sel, focus }) => card("list", h("h2", {}, WORDS.changes), rowList([
    ...model.attention.slice(0, SHOWN).map((c) => row(c.title, c.sentence, h("a", { class: "lb-pick", href: c.action?.href ?? "#/home", "data-focus": `${focus}-pick-${c.id}` }, "Open"), c.id === sel?.id)),
    ...runningRows(model, focus)]), moreLinks(model, focus), startLink(`${focus}-list`, "btn")),
  following: () => card("following", h("h2", {}, "What happens next?"), h("p", {}, "After your decision the Foundry goes on, and this page shows how far it is.")),
  preview: ({ ready, sel }) => {
    const item = ready ?? sel;
    return card("preview", h("div", { class: "lb-preview-bar" }, h("span", { "aria-hidden": "true" }, "● ● ●"), h("span", {}, item ? `Result · ${item.title}` : "Result")),
      h("div", { class: "lb-preview-body" }, h("h2", {}, item ? item.title : "Nothing to preview yet"), item?.sentence ? h("p", {}, item.sentence) : null, h("p", {}, WORDS.noPreview),
        item?.href ? link(item.href, "Open the project", "layout-preview-open") : null));
  },
  review: ({ sel, ready, focus }) => {
    const checks = sel?.checks ?? [];
    return card("review", badge(ready ? "Ready to check" : sel ? WORDS.badge : "Nothing waiting"), h("h2", {}, "Does this work for you?"),
      checks.length ? h("ul", { class: "lb-ticks" }, checks.map((c) => h("li", {}, String(c.text ?? "")))) : h("p", {}, sel ? sel.sentence : WORDS.clear),
      h("div", { class: "lb-actions" }, sel ? actionNode(sel, focus) : startLink(focus)), link("#/help", WORDS.helpLink, `${focus}-help`));
  },
  decision: ({ sel, focus }) => card("decision", h("span", { class: "lb-kicker" }, "A decision to make"),
    ...(sel ? [h("h2", {}, sel.title), h("p", { class: "lb-prose" }, sel.summary || sel.sentence), causeDetails(sel, focus), h("div", { class: "lb-actions" }, actionNode(sel, focus))]
      : [h("h2", {}, WORDS.clear), h("p", { class: "lb-prose" }, HOME.buildText), h("div", { class: "lb-actions" }, startLink(focus))])),
  ledger: ({ model, focus }) => card("ledger", h("span", { class: "lb-kicker" }, "In progress"), rowList([...waitingRows(model, focus, 1), ...runningRows(model, focus)]), moreLinks(model, focus)),
  notes: ({ model, focus }) => card("notes", art(), h("div", {}, h("h2", {}, "Your helpful foundry."), h("p", {}, "You bring the idea. SCF makes the next step understandable."), link("#/help", WORDS.helpLink, `${focus}-help`, "")),
    h("p", { class: "lb-prose" }, `${count(model.attention.length, "decision", "decisions")} to make. ${count(model.building.length, "change", "changes")} in progress.`)),
  start: ({ focus }) => card("start", h("span", { class: "lb-kicker" }, "Let’s make"), h("h2", {}, "something useful."), h("p", {}, "An idea, a fix, or your next big thing. Start with the result you want."), startLink(`${focus}-block`), art()),
  turn: ({ model, focus }) => {
    const first = model.attention[0];
    return card("turn", h("span", { class: "lb-kicker" }, "Your turn"), h("h2", {}, first ? `${count(model.attention.length, "thing", "things")} to check.` : WORDS.clear),
      first ? h("p", {}, `${first.title}: ${first.sentence}`) : null, first ? actionNode(first, focus) : null);
  },
  progress: ({ model, focus }) => card("progress", h("h2", {}, "Good things in progress"), rowList([...waitingRows(model, focus, 1), ...runningRows(model, focus)]), moreLinks(model, focus)),
  chat: ({ focus }) => chatCard(focus),
  planhead: ({ sel }) => title("A plan you can inspect.", sel ? `${sel.title} / ${WORDS.badge}` : WORDS.clear),
  note: () => card("note", h("h2", {}, "No action is hidden in the conversation."), h("p", {}, "The plan, progress and approvals remain visible here.")),
  feature: ({ model, focus }) => {
    const first = model.attention[0];
    return card("feature", ...(first ? [badge(WORDS.badge), h("h2", {}, first.title), h("p", {}, first.sentence), causeDetails(first, focus), actionNode(first, focus)]
      : [h("h2", {}, WORDS.clear), h("p", {}, HOME.buildText), startLink(focus)]));
  },
  working: ({ model, runs, focus }) => {
    const item = model.building[0];
    if (!item) return card("working", h("h2", {}, "Nothing is being built"), startLink(`${focus}-working`, "btn"));
    const run = (runs ?? []).find((r) => r.runId === item.id);
    const at = run ? PHASES.findIndex((p) => p.key === run.phaseKey) : -1;
    return card("working", h("h2", {}, item.title), badge("In progress"), h("p", {}, item.line),
      // the real phase of the run; no bar when the run has no step yet
      at >= 0 ? h("progress", { value: String(at + 1), max: String(PHASES.length), "aria-label": `Stage ${at + 1} of ${PHASES.length}: ${PHASES[at].word}` }) : null,
      item.href ? link(item.href, WORDS.view, `${focus}-working`) : null);
  },
  counts: ({ model, focus }) => h("ul", { class: "lb-counts a-counts" }, ["ready", "published-week"].map((key) => byKey(model, key)).filter(Boolean)
    .map((c) => stat(c.label, c.count, c.key === "ready" ? model.lists.ready?.[0]?.title ?? "Nothing yet" : "Finished work", c.href, `${focus}-count-${c.key}`))),
  recent: ({ model, focus }) => card("recent", h("h2", {}, "Recent work"), rowList([...waitingRows(model, focus, 1), ...runningRows(model, focus)]), moreLinks(model, focus)),
};

/** Counters a screen does not draw as blocks stay reachable as links, and so does the list a counter opened. */
function counterLinks(model, shown, focus) {
  const drawn = new Set(shown.includes("stats") ? Object.keys(WORDS.stats) : shown.includes("counts") ? ["ready", "published-week"] : []);
  const rest = model.counters.filter((c) => !drawn.has(c.key));
  return rest.length ? h("nav", { class: "lb-counter-links a-foot", "aria-label": shown.includes("stats") ? "More counts" : HOME.countersLabel },
    rest.map((c) => h("a", { href: c.href, "data-focus": `${focus}-count-${c.key}` }, `${c.label}: ${c.count}`))) : null;
}

const openList = (model, focus) => (model.list ? h("section", { class: "lb-card a-open" }, h("h2", {}, model.listTitle),
  model.lists[model.list].length ? h("ul", {}, model.lists[model.list].map((i) => h("li", {}, h("a", { href: i.href, "data-focus": `${focus}-list-${i.id ?? "x"}` }, i.title)))) : h("p", {}, HOME.nothingInList),
  h("a", { href: "#/home", "data-focus": `${focus}-list-back` }, HOME.back)) : null);

/** Simple Today of a layout, from `homeModel` (simple-model.js), the projects and the runs. */
export function layoutHome(layout, model, { projects = [], runs = [], focus = "simple-today" } = {}) {
  const def = DEFS[layout];
  const sel = selectedOf(model, projects, runs);
  const readyItem = model.lists.ready?.[0] ?? null;
  const ready = readyItem ? { ...readyItem, sentence: "" } : null;
  const ctx = { model, projects, runs, sel, ready, focus, def };
  const sub = typeof def.sub === "function" ? def.sub(model) : def.sub ?? model.summary;
  const head = def.heading ? title(def.heading(model), layout === "studio" && ready ? `${ready.title} / Ready to check` : sub, def.kicker)
    : layout === "workbench" ? title(sel?.title ?? "Today", sel ? "Review what waits before work goes on." : model.summary) : null;
  return h("div", { class: "layout-screen ls-home" }, head, openList(model, focus), def.home.map((name) => HOME_BLOCKS[name](ctx)), counterLinks(model, def.home, focus));
}

const ADMIN_BLOCKS = {
  stats: ({ tiles }) => h("ul", { class: "lb-stats a-stats" }, tiles.map((t) => stat(t.label, t.value, t.note, t.href))),
  problems: ({ problems }) => card("problems", h("h2", {}, problems.title), h("p", {}, problems.text), h("a", { class: "btn primary", href: "#/problems" }, "Open Problems")),
  help: () => helpCard("admin-overview"),
  table: ({ rows }) => card("table", h("h2", {}, "Repositories & activity"),
    rows === null ? h("p", { role: "alert" }, "The repositories could not be loaded.")
      : rows.length === 0 ? h("p", {}, "No repositories yet.")
        : h("div", { class: "table-box" }, h("table", { class: "lb-table" },
          h("thead", {}, h("tr", {}, ["Repository", "State", "Last run", "Owner"].map((x) => h("th", { scope: "col" }, x)))),
          h("tbody", {}, rows.map((r) => h("tr", {}, h("td", {}, h("strong", {}, r.name)), h("td", {}, r.state), h("td", {}, r.lastRun), h("td", {}, r.owner))))))),
  controls: ({ controls }) => card("controls", h("h2", {}, "Workspace controls"),
    h("dl", { class: "lb-pairs" }, controls.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])), h("a", { class: "btn", href: "#/settings" }, "Open settings")),
};

/**
 * The Administration overview. `tiles`: [{ label, value, note, href }]; `tabs`: the Administration destinations of ia.js;
 * `rows`: [{ name, state, lastRun, owner }], or null when they could not be read; `controls`: [[label, value]].
 */
export function layoutAdmin(layout, { tiles, tabs, rows, problems, controls = [] }) {
  const def = DEFS[layout];
  const [heading, sub] = def.adminHeading;
  const ctx = { tiles, rows, problems, controls };
  return h("div", { class: "layout-screen ls-admin" },
    title(heading, sub ?? dayText(Date.now()), def.kicker),
    h("nav", { class: "lb-tabs a-tabs", "aria-label": "Administration" }, tabs.map((t) => h("a", { href: t.href, "aria-current": t.href === "#/operations" ? "page" : null }, t.label))),
    def.admin.map((name) => ADMIN_BLOCKS[name](ctx)));
}
