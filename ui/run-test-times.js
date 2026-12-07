// The Slowest test files section of a run page. It draws the answer of GET /api/runs/:id/test-times (see
// src/server/test-times-view.ts); it only checks the types again. Every value goes in as text, never as HTML.
// A run without test times shows nothing at all. Relative imports, so a test can load it.
import { h, mount, table } from "./dom.js";
import { timeText } from "./run-tabs.js";

export const TEST_TIMES_TITLE = "Slowest test files";
export const RESULT_WORDS = { passed: "Passed", failed: "Failed", skipped: "Skipped" };
export const SIZE_TITLE = "Time per test size";
export const SIZE_WORDS = { small: "Small", medium: "Medium", large: "Large" };
const TONES = { passed: "ok", failed: "fail", skipped: "sem-neutral" };
const SHOWN = 10;

const isTime = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0;
const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
const isResult = (r) => Object.hasOwn(RESULT_WORDS, r);
const counted = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "0.42 s" under 10 s, "12.3 s" under a minute, "1 min 5 s" from there. */
export function secondsText(n) {
  if (!isTime(n)) return "";
  if (n < 9.995) return `${n.toFixed(2)} s`;
  if (n < 59.95) return `${n.toFixed(1)} s`;
  const s = Math.round(n);
  return `${Math.floor(s / 60)} min ${s % 60} s`;
}

/** Pure. sizes: the `sizes` of the answer. Three rows (Small, Medium, Large) of text, or [] when anything is off. */
export function sizeRows(sizes) {
  if (!sizes || typeof sizes !== "object") return [];
  const rows = [];
  for (const key of Object.keys(SIZE_WORDS)) {
    const t = sizes[key];
    if (!t || !isCount(t.files) || !isCount(t.tests) || !isTime(t.time)) return [];
    rows.push({ size: SIZE_WORDS[key], files: String(t.files), tests: String(t.tests), time: secondsText(t.time) });
  }
  return rows;
}

/** Pure. view: the answer of GET /api/runs/:id/test-times (or undefined). */
export function testTimesModel(view) {
  const nothing = { show: false };
  if (view?.state === "unreadable") {
    return { show: true, text: String(view.problem?.reason ?? "The test times of this run cannot be read."), rows: [], sizes: [], total: "", more: "", at: "" };
  }
  if (view?.state !== "available" || !Array.isArray(view.slowest)) return nothing;
  const rows = view.slowest
    .filter((e) => typeof e?.file === "string" && isCount(e.tests) && isTime(e.time) && isResult(e.result))
    .slice(0, SHOWN)
    .map((e) => ({ file: e.file, time: secondsText(e.time), tests: String(e.tests), result: RESULT_WORDS[e.result], tone: TONES[e.result] }));
  if (!rows.length) return nothing;
  const t = view.total;
  const whole = isCount(t?.files) && isCount(t.tests) && isTime(t.time) && isResult(t.result);
  const when = timeText(view.at);
  return {
    show: true,
    rows,
    sizes: sizeRows(view.sizes),
    total: whole ? `Total: ${counted(t.tests, "test")} in ${counted(t.files, "file")}, ${secondsText(t.time)} — ${RESULT_WORDS[t.result]}` : "",
    more: whole && t.files > rows.length ? `The ${rows.length} slowest of ${t.files} files.` : "",
    at: when ? `Recorded ${when}` : "",
  };
}

let counter = 0;

// the caption of a table is only for screen readers (ui/dom.js), so a visible heading goes with it
function sizeNodes(rows) {
  return [
    h("h4", { class: "mt-16" }, SIZE_TITLE),
    table(["Size", "Files", "Tests", "Time"], rows.map((r) => h("tr", {},
      h("td", {}, r.size), h("td", {}, r.files), h("td", {}, r.tests), h("td", {}, r.time))),
    { cards: true, caption: SIZE_TITLE }),
  ];
}

function tableNode(rows) {
  return table(["File", "Time", "Tests", "Result"], rows.map((r) => h("tr", {},
    h("td", { class: "wrap-anywhere" }, r.file), h("td", {}, r.time), h("td", {}, r.tests), h("td", {}, h("span", { class: `pill ${r.tone}` }, r.result)))),
  { cards: true, caption: TEST_TIMES_TITLE });
}

/**
 * The section placed by evidencePanel({ tests }). load: () => Promise<view>. It loads when built, when the run
 * finishes and when it gets a new step. It stays hidden until there is something to show, and when loading fails.
 */
export function testTimesSection({ load }) {
  const uid = `tt${++counter}`;
  const body = h("div");
  const section = h("section", { class: "mb-16", "aria-labelledby": `${uid}-h` }, h("h3", { id: `${uid}-h` }, TEST_TIMES_TITLE), body);
  section.hidden = true;
  let seq = 0;
  let drawn = null;

  function draw(m) {
    section.hidden = !m.show;
    const key = JSON.stringify(m);
    if (key === drawn) return;
    drawn = key;
    if (!m.show) mount(body);
    else if (m.text) mount(body, h("p", { class: "muted" }, m.text));
    else mount(body, tableNode(m.rows), [m.total, m.more, m.at].filter(Boolean).map((line) => h("p", { class: "muted" }, line)), m.sizes.length ? sizeNodes(m.sizes) : []);
  }

  async function reload() {
    const mine = ++seq;
    let view;
    try {
      view = await load();
    } catch {
      view = undefined;
    }
    if (mine === seq) draw(testTimesModel(view));
  }

  return {
    build() {
      reload().catch(() => {});
      return section;
    },
    update(s, prev) {
      if (!prev) return;
      const finished = s?.finishedAt && prev.finishedAt !== s.finishedAt;
      if (finished || (s?.history?.length ?? 0) !== (prev.history?.length ?? 0)) reload().catch(() => {});
    },
  };
}
