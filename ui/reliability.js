import { h, table } from "./dom.js";
import { CHANGE_WORD } from "./change-words.js";

// The Reliability card of the Overview page (#1031): the targets over 7 and 30 days with their error budget, and a table view.

const COUNTS = { stories: [CHANGE_WORD.one, CHANGE_WORD.many], releases: ["release", "releases"], minutes: ["minute", "minutes"], faults: ["fault", "faults"] };

/** "99.5%"; "—" for no value. */
export function shareText(v) {
  return typeof v === "number" && Number.isFinite(v) ? `${Math.round(v * 1000) / 10}%` : "—";
}

/** "3 stories", "1 minute". */
export function countText(n, counts) {
  const words = COUNTS[counts];
  const num = Number.isFinite(n) ? n : 0;
  return words ? `${num} ${num === 1 ? words[0] : words[1]}` : String(num);
}

/** The window of a target for `days`, or undefined. */
export const windowOf = (target, days) => (target?.windows ?? []).find((w) => w.days === days);

/** "on target", "missed" or "no data": words, not only a colour. */
export function stateOf(w) {
  if (!w || w.met === null || w.met === undefined) return "no data";
  return w.met ? "on target" : "missed";
}

/** What is left of the error budget: "2.5 of 5 minutes left", "overspent by 3 stories", "no data". */
export function budgetText(w, counts) {
  if (!w || w.met === null || w.met === undefined) return "no data";
  const b = w.budget;
  if (b.left < 0) return `overspent by ${countText(Math.round(-b.left * 10) / 10, counts)}`;
  return `${Math.round(b.left * 10) / 10} of ${Math.round(b.allowed * 10) / 10} ${(COUNTS[counts] ?? ["", counts])[1]} left`;
}

/** One table of the targets: a row per target, the value and the budget over 7 and 30 days. `answer` is GET /api/reliability. */
export function reliabilityTable(answer) {
  const targets = Array.isArray(answer?.targets) ? answer.targets : [];
  const defs = new Map((answer?.definitions ?? []).map((d) => [d.id, d]));
  const rows = targets.map((t) => {
    const cells = [7, 30].flatMap((days) => {
      const w = windowOf(t, days);
      return [
        h("td", { class: "mono" }, shareText(w?.value), " ", h("span", { class: "muted" }, stateOf(w))),
        h("td", {}, budgetText(w, t.counts)),
      ];
    });
    const def = defs.get(t.id);
    return h("tr", {},
      h("td", {}, t.label, t.limit ? h("span", { class: "muted text-sm" }, ` (${t.limit})`) : null),
      h("td", { class: "mono" }, shareText(t.objective)),
      ...cells,
      h("td", {}, def ? h("details", {}, h("summary", {}, "Definition", h("span", { class: "sr-only" }, ` of ${t.label}`)), h("p", {}, def.definition), h("p", {}, "Not counted: ", def.exclusions), h("p", { class: "muted" }, "Setting: ", h("span", { class: "mono" }, def.setting))) : "—"));
  });
  return table(["Target", "Objective", "7 days", "Budget over 7 days", "30 days", "Budget over 30 days", "Definition"], rows, { cards: true, caption: "Reliability targets" });
}

/** One sentence per repository whose error budget is spent or overridden (#1032): which targets, and what is built first. */
export function budgetLines(answer) {
  const list = Array.isArray(answer?.budgets) ? answer.budgets : [];
  return list.map((b) => {
    const targets = (b.targets ?? []).join(", ");
    if (b.override) return `${b.repo}: the error budget of ${targets || "a target"} is spent, but the normal order stays until ${String(b.override.until).slice(0, 16).replace("T", " ")} UTC (override).`;
    return `${b.repo}: the error budget of ${targets} is spent. Bug-fix changes and changes of a reliability epic go first, and no new feature change starts while they wait.`;
  });
}

/** The body of the card: the error budget notices, a short line per target (30-day value and budget) and the table inside a details element. `onOverride(repo, hours)` sets or clears an override. */
export function reliabilityBody(answer, onOverride) {
  const targets = Array.isArray(answer?.targets) ? answer.targets : [];
  if (!targets.length) return h("p", { class: "muted" }, "No targets.");
  const budgets = Array.isArray(answer?.budgets) ? answer.budgets : [];
  const lines = budgetLines(answer);
  return h("div", {},
    lines.length ? h("ul", { class: "holds" }, lines.map((text, i) => h("li", {}, text, " ",
      onOverride ? h("button", { type: "button", class: "btn", onClick: () => onOverride(budgets[i].repo, budgets[i].override ? 0 : 24) }, budgets[i].override ? "End the override" : "Build in the normal order for 24 hours") : null))) : null,
    h("ul", { class: "holds" }, targets.map((t) => {
      const w7 = windowOf(t, 7);
      const w30 = windowOf(t, 30);
      return h("li", {}, h("b", {}, t.label), `: ${shareText(w7?.value)} over 7 days (${stateOf(w7)}), ${shareText(w30?.value)} over 30 days (${stateOf(w30)}); objective ${shareText(t.objective)}. Budget over 30 days: ${budgetText(w30, t.counts)}.`);
    })),
    h("details", {}, h("summary", {}, "Table view"), reliabilityTable(answer)));
}

const LINK = /\[([^\]]{1,200})\]\((https:\/\/[^\s()<>]{1,500})\)/g;

/** A line of the report as nodes: a Markdown link to https becomes a link, all the rest stays text. */
export function lineNodes(text) {
  const out = [];
  let at = 0;
  const s = String(text ?? "");
  for (const m of s.matchAll(LINK)) {
    out.push(s.slice(at, m.index), h("a", { href: m[2], target: "_blank", rel: "noopener noreferrer" }, m[1]));
    at = m.index + m[0].length;
  }
  out.push(s.slice(at));
  return out;
}

/** The weekly reliability report (#1035): when it was made and its lines. `report` is GET /api/reliability/week. */
export function weekReportBody(report) {
  const lines = Array.isArray(report?.lines) ? report.lines.filter((l) => typeof l === "string") : [];
  if (!lines.length) return h("p", { class: "muted" }, "No report yet.");
  return h("div", {},
    h("p", { class: "muted" }, `Week of ${String(report.day ?? "").slice(0, 10)}, made ${String(report.at ?? "").slice(0, 16).replace("T", " ")} UTC.`),
    h("ul", { class: "holds" }, lines.map((l) => {
      const nested = /^\s+-/.test(l);
      return h("li", nested ? { class: "muted" } : {}, lineNodes(l.trim().replace(/^- /, "")));
    })));
}
