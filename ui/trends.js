import { api } from "./api.js";
import { h, mount, table } from "./dom.js";
import { renderSuggestions } from "./controller-suggestions.js";
import { field, select } from "./kit/forms.js";
import { pageHeader } from "./kit/product.js";
import { banner, emptyState, errorState, explainError, loadingState } from "./states.js";

// The Trends page (admin): what waits for you, what the setting changes did, and how the steps move. Reads GET /api/monitor/trends
// and the suggestions of the controller.

const PERIODS = [7, 14, 30];
const secs = (ms) => `${(ms / 1000).toFixed(1)}s`;
const pct = (n) => `${n.toFixed(1)}%`;
let reloads = 0;

/** The words for the two directions of a step: "failed share worse", "median better", "same", "too few runs" or "unclear". */
export function trendWords(t) {
  if (t.failed === "unclear" || t.median === "unclear") return "unclear: measures are incomplete";
  if (t.failed === "few" || t.median === "few") return "too few runs";
  const words = [];
  if (t.failed !== "same") words.push(`failed share ${t.failed}`);
  if (t.median !== "same") words.push(`median ${t.median}`);
  return words.length ? words.join(", ") : "same";
}

/** The verdict of a setting change, with "so far" while its period is still open. */
export const outcomeText = (o) => (o.final ? o.verdict : `${o.verdict} so far`);

const head = () => pageHeader({ layout: "toolbar", title: "Trends", meta: h("span", { class: "muted" }, "What changed, and what waits for you") });
const when = (iso) => new Date(iso).toLocaleString();
const arrow = (a, b) => `${a} → ${b}`;

function monitorLine(findings) {
  if (!findings) return h("p", { class: "status bad" }, "The findings of the monitor cannot be read.");
  if (!findings.needsYou) return h("p", {}, "No problem of the monitor waits for you.");
  const n = findings.needsYou;
  return h("p", {}, `${n} ${n === 1 ? "problem" : "problems"} of the monitor ${n === 1 ? "waits" : "wait"} for you. `, h("a", { href: "#/problems" }, "Open Problems"));
}

function changesSection(changes) {
  const body = changes === null
    ? h("p", { class: "status bad" }, "The setting history cannot be read.")
    : !changes.length
      ? emptyState("No setting changes in the last 30 days.")
      : table(
        ["When", "Watcher", "Settings", "Outcome", "Why", "Failed share", "Median", "Slot wait"],
        changes.map((o) => h("tr", {},
          h("td", {}, when(o.change.at)),
          h("td", {}, h("a", { class: "mono", href: `#/watchers/${encodeURIComponent(o.change.watcherId)}` }, o.change.watcherId)),
          h("td", { class: "mono" }, o.change.paths.join(", ")),
          h("td", {}, outcomeText(o)),
          h("td", {}, o.why),
          h("td", {}, arrow(pct(o.before.failedPct), pct(o.after.failedPct))),
          h("td", {}, arrow(secs(o.before.medianMs), secs(o.after.medianMs))),
          h("td", {}, arrow(secs(o.before.slotWaitMs), secs(o.after.slotWaitMs))))));
  return h("section", {}, h("h2", {}, "Setting changes"), h("p", { class: "muted" }, "The last 30 days."), body);
}

const stepRow = (t) => h("tr", {},
  h("td", { class: "mono" }, `${t.flow}/${t.step}`),
  h("td", {}, `${t.now.steps} / ${t.before.steps}`),
  h("td", {}, arrow(pct(t.before.failedPct), pct(t.now.failedPct))),
  h("td", {}, arrow(secs(t.before.medianMs), secs(t.now.medianMs))),
  h("td", {}, trendWords(t)));
const stepTable = (rows) => table(["Step", "Runs (now / before)", "Failed share", "Median", "Trend"], rows.map(stepRow));

function stepsSection(m, onPeriod) {
  const days = m.days;
  const choice = field({ label: "Period" }, select({ options: PERIODS.map((d) => [String(d), `${d} days`]), value: String(days), onChange: (e) => onPeriod(Number.parseInt(e.target.value, 10)) }));
  const quiet = (t) => !/worse|better/.test(trendWords(t));
  const main = m.steps.filter((t) => !quiet(t));
  const rest = m.steps.filter(quiet);
  return h("section", {},
    h("h2", {}, "Steps"),
    h("p", { class: "muted" }, `The last ${days} days against the ${days} days before.`),
    choice,
    m.stepsIncomplete ? h("p", { class: "status bad" }, "Some step measures are lost or cannot be read, so these numbers may be off.") : null,
    !m.steps.length ? emptyState(`No step measures in the last ${days} days.`) : null,
    main.length ? stepTable(main) : null,
    rest.length ? h("details", {}, h("summary", {}, `Other steps (${rest.length})`), stepTable(rest)) : null);
}

const refreshWarning = (e, onRetry) =>
  banner("warn", `Approved and saved, but the page could not be refreshed, so it may be out of date.${e?.message ? ` ${e.message}` : ""}`, [{ label: "Retry", onClick: onRetry }]);

/** Draws the page into `main`. `data` is an answer of the route already (for tests); `a` is the API, `ask` the confirm dialog. */
export async function renderTrends(main, { data, readOnly = false, a = api, days = 7, ask } = {}) {
  const my = ++reloads;
  const redraw = (d) => renderTrends(main, { data: d, readOnly, a, days: d.days, ask });
  let m = data;
  if (!m) {
    mount(main, head(), loadingState("Loading the trends…", { rows: 4, shape: "table" }));
    try {
      m = await a.monitorTrends(days);
    } catch (e) {
      if (my === reloads) mount(main, head(), errorState(explainError(e, { what: "The trends could not be loaded." }), { onRetry: () => renderTrends(main, { readOnly, a, days, ask }) }));
      return;
    }
    if (my !== reloads) return;
  }
  const waiting = h("div", {});
  const notice = h("div", {});
  const reload = async () => {
    const mine = ++reloads;
    try {
      const fresh = await a.monitorTrends(m.days);
      if (mine === reloads) await redraw(fresh);
    } catch (e) {
      // the warning stays until a reload works and draws the page again
      if (mine === reloads) mount(notice, refreshWarning(e, () => void reload()));
    }
  };
  const onPeriod = async (d) => {
    const mine = ++reloads;
    try {
      const fresh = await a.monitorTrends(d);
      if (mine === reloads) await redraw(fresh);
    } catch (e) {
      if (mine === reloads) mount(main, head(), errorState(explainError(e, { what: "The trends could not be loaded." }), { onRetry: () => renderTrends(main, { readOnly, a, days: d, ask }) }));
    }
  };
  mount(main,
    head(),
    h("section", {}, h("h2", {}, "Waiting for you"), notice, waiting, monitorLine(m.findings)),
    changesSection(m.changes),
    stepsSection(m, onPeriod));
  const cards = renderSuggestions(waiting, { a, ask, readOnly, empty: "No suggestions wait for you.", onApproved: () => void reload() });
  await cards.settled();
}
