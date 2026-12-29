// The tab set of a run page, shared by the administrator page (ui/runs.js) and the user page (ui/user/runs.js), and the
// panels it holds. A panel is built once and then hidden or shown: a stream update changes only what moved inside it,
// and never the selected tab. Relative imports, so a test can load it.
import { aiProps, h, mount } from "./dom.js";
import { checkLine, PREVIEW_WHERE, proofNode } from "./environment-checks.js";
import { icon } from "./icons.js";
import { whereTarget } from "./next.js";
import { errorState, explainError } from "./states.js";

export const NO_STEPS = "No steps finished yet.";
export const NO_STEPS_OLD = "No steps recorded.";
export const NO_EVIDENCE = "No evidence recorded yet.";
const QUESTION_STEPS = ["send_back", "ask_for_info"];
const MAX_QUESTIONS = 4000;
/** Mirrors DECIDED_HEADING in src/next-step.ts: nothing from this line on is an open question. */
export const DECIDED_HEADING = "**Decided by the Foundry**";
const beforeDecided = (t) => { const l = t.split(/\r?\n/); const i = l.findIndex((x) => x.trim() === DECIDED_HEADING); return i < 0 ? t : l.slice(0, i).join("\n"); };

export const secs = (ms) => (ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`);
const firstOf = (t) => String(t ?? "").split(/\r?\n/)[0].trim();
const failedWithRecord = (s) => s?.status === "failed" && !!s.next?.failure;

/** The text of "no steps": a run that is still going has none yet; a finished run without steps is an old run. */
export const noStepsText = (s) => (s?.status === "running" || s?.status === "waiting" || s?.status === "queued" ? NO_STEPS : NO_STEPS_OLD);

/**
 * The summary with `questions` filled in. A user's summary has them; an administrator's does not, so they are read from
 * the step that asked them, by the same rule as the server (a stopped run, the step named in its reason).
 */
export function withQuestions(s) {
  if (!s || typeof s.questions === "string") return s;
  const last = (r) => String(r.id).split("/").at(-1);
  let name;
  if (s.status === "stopped") {
    const m = /stopped at step "(?:[\w-]+\/)*([\w-]+)"/.exec(s.reason ?? "");
    if (m && QUESTION_STEPS.includes(m[1])) name = m[1];
  } else if (Array.isArray(s.answers) && s.answers.length) {
    // The run went on after it was answered: the questions are what the last asking step wrote.
    name = [...(s.history ?? [])].reverse().map(last).find((n) => QUESTION_STEPS.includes(n));
  }
  if (!name) return s;
  const step = [...(s.history ?? [])].reverse().find((r) => last(r) === name);
  const text = typeof step?.output === "string" ? beforeDecided(step.output).trim() : "";
  return text ? { ...s, questions: text.slice(0, MAX_QUESTIONS) } : s;
}

/** "3 of 5 steps done, 1 failed"; "" when the run has neither a flow nor steps. */
export function stepCountText(s) {
  const last = new Map();
  for (const r of s?.history ?? []) if (!r.parent) last.set(r.id, r.ok);
  const planned = (s?.flowDef?.steps ?? []).length;
  const total = Math.max(planned, last.size);
  if (!total) return "";
  const done = [...last.values()].filter(Boolean).length;
  const failed = last.size - done;
  return `${done} of ${total} ${total === 1 ? "step" : "steps"} done${failed ? `, ${failed} failed` : ""}`;
}

/**
 * What the run already has as evidence, in order: the questions, the answers, the result of each shell or approval
 * step, the link of the next-step record, and what was already tried. Pure; reads no output, cost, tokens or agent.
 */
export function evidenceItems(s) {
  const out = [];
  if (!s) return out;
  if (typeof s.questions === "string" && s.questions.trim()) out.push({ kind: "question", text: s.questions });
  for (const a of Array.isArray(s.answers) ? s.answers : []) out.push({ kind: "answer", text: String(a?.text ?? ""), at: a?.at });
  for (const r of s.history ?? []) {
    if (r.type !== "shell" && r.type !== "approval") continue;
    out.push({ kind: "check", id: r.id, type: r.type, ok: !!r.ok, durationMs: r.durationMs, ...(r.error ? { error: firstOf(r.error) } : {}) });
  }
  const t = whereTarget(s.next?.where);
  if (t?.external) out.push({ kind: "link", label: s.next.where.label ?? "", href: t.href });
  if (s.status === "failed" && typeof s.next?.failure?.tried === "string" && s.next.failure.tried) out.push({ kind: "tried", text: s.next.failure.tried });
  return out;
}

export const timeText = (at) => {
  const d = new Date(at ?? "");
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString();
};

const OUTCOME_TEXT = { went_on: "decided everything, went on", asked: "decided some, asked the rest", gave_up: "gave up, asked the owner" };
const HEX_ID = /^[0-9a-f]{16}$/;

/** The well-formed rounds of `s.decidedQuestions` (the record of tools/decide-questions.mjs), newest first. */
export function decidedItems(s) {
  const rounds = s?.decidedQuestions;
  if (!Array.isArray(rounds)) return [];
  const whole = (n) => Number.isSafeInteger(n) && n >= 0;
  const ok = (r) => !!r && typeof r === "object"
    && typeof r.id === "string" && HEX_ID.test(r.id)
    && Number.isSafeInteger(r.issue) && r.issue > 0
    && typeof r.at === "string" && !Number.isNaN(new Date(r.at).getTime())
    && (r.source === "planner" || r.source === "epic")
    && Object.hasOwn(OUTCOME_TEXT, r.outcome)
    && Array.isArray(r.questions)
    && r.questions.every((q) => !!q && typeof q === "object" && whole(q.n)
      && typeof q.title === "string" && typeof q.text === "string" && typeof q.decision === "string");
  return rounds.filter(ok).reverse();
}

function roundNode(r) {
  return h("div", { class: "mt-8" },
    h("p", { class: "muted flush" }, `#${r.issue} · ${timeText(r.at)} · ${OUTCOME_TEXT[r.outcome]}`),
    r.questions.length ? h("ul", { class: "flush" }, r.questions.map((q) => h("li", {},
      h("span", { class: "pre-wrap" }, `Q${q.n}: ${q.title} — ${q.decision}`),
      h("details", {}, h("summary", {}, "Full question"), h("pre", { class: "mono pre-wrap wrap-anywhere" }, q.text))))) : null);
}

function evidenceNode(it) {
  if (it.kind === "question") return h("li", {}, h("b", {}, "Questions"), h("pre", { class: "mono pre-wrap wrap-anywhere", ...aiProps("questions") }, it.text));
  if (it.kind === "answer") return h("li", {}, h("b", {}, "Answer"), timeText(it.at) ? h("span", { class: "muted" }, ` ${timeText(it.at)}`) : null, h("p", { class: "flush pre-wrap" }, it.text));
  if (it.kind === "check") {
    return h("li", {}, h("span", { class: `pill ${it.ok ? "ok" : "fail"}` }, it.ok ? "Passed" : "Failed"), " ",
      h("b", { class: "mono" }, it.id), " ", h("span", { class: "muted" }, `${it.type === "approval" ? "approval" : "check"} · ${secs(it.durationMs ?? 0)}`),
      it.error ? h("p", { class: "muted flush" }, it.error) : null);
  }
  if (it.kind === "link") return h("li", {}, h("b", {}, "Next step"), " ", h("a", { href: it.href, target: "_blank", rel: "noopener" }, `${it.label || it.href} ↗`));
  return h("li", {}, h("b", {}, "Already tried"), h("p", { class: "flush pre-wrap" }, it.text));
}

/**
 * `createTabs(defs, { initial })`, `defs = [{ id, label, build(), update?(s, prev), onShow?(), aliases?, reveal?(id) }]`.
 * `aliases` are old tab ids that now lead to this tab; `reveal(id)` then opens the part of the tab that the id named.
 * `build` runs the first time a tab is shown; `update` runs on every summary, for built panels only (a panel built later gets the last summary
 * once). `picked()` is true once the reader chose a tab by click or key.
 */
export function createTabs(defs, { initial } = {}) {
  const ids = defs.map((d) => d.id);
  // An old tab id (an alias) finds the tab that holds it now.
  const indexOf = (id) => defs.findIndex((d) => d.id === id || (d.aliases ?? []).includes(id));
  let cur = Math.max(0, indexOf(initial));
  let byUser = false;
  let last;
  const built = new Set();
  const uid = `rt${Math.random().toString(36).slice(2, 8)}`;
  const buttons = defs.map((d, i) => h("button", {
    type: "button", role: "tab", "data-tab": d.id, id: `${uid}-tab-${i}`, "aria-controls": `${uid}-panel-${i}`,
    onClick: () => select(i, { byUser: true }),
    onKeydown: (e) => {
      const to = { ArrowRight: (i + 1) % defs.length, ArrowLeft: (i - 1 + defs.length) % defs.length, Home: 0, End: defs.length - 1 }[e.key];
      if (to === undefined) return;
      e.preventDefault?.();
      select(to, { byUser: true, focus: true });
    },
  }, d.label));
  const panels = defs.map((d, i) => h("div", { role: "tabpanel", class: "scf-tabs__panel", id: `${uid}-panel-${i}`, "aria-labelledby": `${uid}-tab-${i}`, tabindex: "0" }));
  // The field that had the focus in each panel, with its caret: put back when the panel is shown again.
  const memo = defs.map(() => null);
  const remember = (i, target) => {
    if (!target || target === panels[i] || !panels[i].contains(target)) return;
    memo[i] = { el: target, start: target.selectionStart, end: target.selectionEnd };
  };
  panels.forEach((p, i) => p.addEventListener("focusin", (e) => remember(i, e.target)));
  const list = h("div", { role: "tablist", "aria-label": "Run", class: "scf-tabs__list" }, buttons);
  const el = h("div", { class: "scf-tabs mb-12" }, list, panels);
  for (const p of panels) p.hidden = true;

  function draw(focus) {
    const active = typeof document !== "undefined" ? document.activeElement : null;
    panels.forEach((p, i) => { if (active && p.contains(active)) remember(i, active); });
    const lost = active && panels.some((p, i) => i !== cur && p.contains(active));
    buttons.forEach((b, i) => {
      b.setAttribute("aria-selected", String(i === cur));
      b.setAttribute("tabindex", i === cur ? "0" : "-1");
      b.setAttribute("class", i === cur ? "scf-tabs__tab on" : "scf-tabs__tab");
      panels[i].hidden = i !== cur;
    });
    if (!built.has(cur)) {
      built.add(cur);
      panels[cur].append(defs[cur].build());
      if (last !== undefined) defs[cur].update?.(last, undefined);
    }
    defs[cur].onShow?.();
    const back = memo[cur];
    if (focus) buttons[cur].focus();
    else if (back && back.el.isConnected !== false && panels[cur].contains(back.el)) {
      // Back on a panel where a field had the focus: the field gets it again, with its caret.
      back.el.focus();
      if (typeof back.start === "number" && typeof back.el.setSelectionRange === "function") back.el.setSelectionRange(back.start, back.end);
    } else if (lost) buttons[cur].focus();
  }
  function select(i, { byUser: by = false, focus = false } = {}) {
    if (i < 0 || i >= defs.length) return;
    if (by) byUser = true;
    cur = i;
    draw(focus);
  }
  draw(false);
  if (initial !== undefined) defs[cur].reveal?.(initial);
  return {
    el,
    show(id, { byUser: by = false } = {}) {
      const i = indexOf(id);
      if (i < 0) return;
      select(i, { byUser: by });
      defs[i].reveal?.(id);
    },
    current: () => ids[cur],
    picked: () => byUser,
    update(s, prev) {
      last = s;
      defs.forEach((d, i) => { if (built.has(i)) d.update?.(s, prev); });
    },
  };
}

/** A failed run opens on Steps, once: not again after the reader chose a tab, and not on later failed updates. */
export function showFailedOnce(tabs, s, prev) {
  if (tabs.picked() || !failedWithRecord(s) || failedWithRecord(prev)) return;
  tabs.show("steps");
}

/**
 * The Progress panel: the acceptance criteria (read-only), the task, the questions and, for an administrator, what the
 * Foundry decided. `extra`: a node that is placed once and never touched again (the answer form of the user page).
 * `request`: { el, update(s) }, the "Your request" box (ui/request-box.js), placed after the criteria and given every update; it hides itself.
 * The parts redraw only when their text changed. Run ID, flow and step count are in the header's technical details.
 */
export function progressPanel({ admin = false, extra = null, request = null } = {}) {
  const criteria = h("section", { class: "card mb-16 run-criteria", "aria-label": "Acceptance criteria" });
  criteria.hidden = true;
  const card = h("div", { class: "card mb-16" });
  const decided = admin ? h("div", { class: "card mb-16", "data-part": "decided" }) : null;
  const keys = { criteria: null, card: null, decided: null };
  const part = (name, key, box, nodes) => {
    if (keys[name] === key) return;
    keys[name] = key;
    mount(box, [nodes].flat(Infinity));
  };
  return {
    build: () => h("div", {}, criteria, request?.el, card, decided, extra),
    update(raw) {
      request?.update(raw);
      const s = withQuestions(raw) ?? {};
      const items = (Array.isArray(s.criteria) ? s.criteria : []).filter((c) => c && typeof c.text === "string" && c.text.trim() !== "");
      part("criteria", JSON.stringify(items), criteria, items.length ? [
        h("h2", {}, "Acceptance criteria"),
        h("ul", { class: "checklist flush" }, items.map((c) => h("li", {}, c.done ? icon("circle-check", { label: "Done", small: true }) : icon("circle", { label: "Not done yet", small: true }), " ", c.text))),
      ] : []);
      criteria.hidden = !items.length;
      const task = s.task?.trim() ? s.task : "";
      const questions = s.questions ?? "";
      part("card", JSON.stringify([task, questions]), card, [
        task ? h("p", { class: "flush pre-wrap" }, task) : null,
        questions ? h("pre", { class: "mono pre-wrap wrap-anywhere", ...aiProps("questions") }, h("b", {}, "Questions"), "\n", questions) : null,
      ]);
      card.hidden = !task && !questions;
      if (admin) {
        const items = decidedItems(raw);
        part("decided", JSON.stringify(items), decided, items.length ? [h("b", {}, "Decided by the Foundry"), items.map(roundNode)] : []);
        decided.hidden = !items.length;
      }
    },
  };
}

export const DETAIL_SECTIONS = [["steps", "Steps"], ["evidence", "Evidence"], ["skills", "Skills"], ["log", "Log"]];

/**
 * The Details panel: Steps (open), Evidence, Skills and Log as sections of one tab, each a `<details>`.
 * `steps`: { el, update(s) }, `evidence`: { build(), update(s, prev) }, `skills(s)`: a node or null, `log`: { el, restore() }.
 * Returns a tab def part: { build, update, onShow, reveal(id) }. `reveal` opens the section an old tab id named.
 */
export function detailsPanel({ steps, evidence, skills, log }) {
  const body = {};
  const box = {};
  for (const [key, label] of DETAIL_SECTIONS) {
    body[key] = h("div", { class: "mt-8" });
    box[key] = h("details", { class: "run-detail-section", "data-section": key }, h("summary", { "data-focus": `details-${key}` }, label), body[key]);
  }
  box.steps.open = true;
  box.skills.hidden = true;
  let skillKey = null;
  const restoreLog = () => { if (box.log.open) log.restore(); };
  box.log.addEventListener("toggle", restoreLog);
  return {
    build() {
      body.steps.append(steps.el);
      body.evidence.append(evidence.build());
      body.log.append(log.el);
      return h("div", {}, DETAIL_SECTIONS.map(([key]) => box[key]));
    },
    update(s, prev) {
      steps.update(s);
      evidence.update(s, prev);
      const key = JSON.stringify(s?.skillView ?? null);
      if (key !== skillKey) {
        skillKey = key;
        const node = skills(s);
        mount(body.skills, node);
        box.skills.hidden = !node;
      }
    },
    onShow: restoreLog,
    reveal(id) {
      const d = box[id];
      if (!d || d.hidden) return;
      d.open = true;
      d.scrollIntoView?.({ block: "nearest" });
      if (id === "log") log.restore();
    },
  };
}

export const DEPLOYED_TITLE = "Environments";
const DEPLOYED_TONES = { true: true, false: true, null: true };

/**
 * Pure. view: the answer of GET /api/runs/:id/environments. Lines of `{ tone, text }`: "Deployed to a, b", "Not deployed yet: c" and
 * one "Unknown for x: reason" per environment. Hidden for a run without a commit or without environments.
 */
export function deployedModel(view) {
  const hidden = { show: false };
  const preview = previewLine(view?.preview);
  const lines = [];
  let list = [];
  if (typeof view?.commit === "string" && Array.isArray(view.environments)) {
    list = view.environments.filter((e) => typeof e?.name === "string" && typeof e.reason === "string" && Object.hasOwn(DEPLOYED_TONES, String(e.deployed)));
  }
  if (!list.length && !preview) return hidden;
  const names = (v) => list.filter((e) => e.deployed === v).map((e) => e.name).join(", ");
  const proofs = [];
  const checkOf = (check, where) => {
    const line = checkLine(check, where);
    if (line) {
      lines.push(line);
      proofs.push({ where, check });
    }
  };
  if (names(true)) lines.push({ tone: "ok", text: `Deployed to ${names(true)}` });
  for (const e of list) if (e.deployed === true) checkOf(e.check, e.name);
  if (names(false)) lines.push({ tone: "sem-neutral", text: `Not deployed yet: ${names(false)}` });
  for (const e of list) if (e.deployed === null) lines.push({ tone: "muted", text: `Unknown for ${e.name}: ${e.reason}` });
  if (preview) {
    lines.push(preview);
    checkOf(view.previewCheck, PREVIEW_WHERE);
  }
  const read = list.length ? timeText(view.readAt) : "";
  return { show: true, lines, proofs, ...(read ? { at: `Read from GitHub ${read}` } : {}) };
}

/**
 * Pure (#1791). The preview of a run (`view.preview` of GET /api/runs/:id/environments) as `{ tone, text, url? }`, or null when
 * there is none or it cannot be read. A link only for an https:// address of a ready preview; every other value is text.
 */
export function previewLine(p) {
  if (typeof p?.state !== "string") return null;
  if (p.state === "ready" && typeof p.url === "string" && p.url.startsWith("https://")) return { tone: "ok", text: "Preview ready", url: p.url };
  if (p.state === "starting" || p.state === "queued") return { tone: "sem-neutral", text: "Preview starting" };
  if ((p.state === "failed" || p.state === "slow" || p.state === "ready") && typeof p.reason === "string") return { tone: "muted", text: `Preview not ready: ${p.reason}` };
  if (p.state === "ready") return { tone: "sem-neutral", text: "Preview ready (no https:// link)" };
  return null;
}

let deployedCounter = 0;
/** How often an open page reads the environments again; the server keeps a read for 5 minutes, so more often changes nothing. */
export const DEPLOYED_REFRESH_MS = 300_000;

/**
 * The Environments section placed by evidencePanel({ deployed }). load: () => Promise<view>. It loads when built and when the run
 * finishes, stays hidden while there is nothing to show (a run without a commit), and shows the error with Retry when loading
 * fails, as the Changes panel does. Every value goes in as text.
 */
export function deployedSection({ load, refreshMs = DEPLOYED_REFRESH_MS }) {
  const uid = `dp${++deployedCounter}`;
  const body = h("div");
  const section = h("section", { class: "mb-16", "aria-labelledby": `${uid}-h` }, h("h3", { id: `${uid}-h` }, DEPLOYED_TITLE), body);
  section.hidden = true;
  let seq = 0;
  let drawn = null;

  function draw(key, node, shown) {
    section.hidden = !shown;
    if (key === drawn) return;
    drawn = key;
    mount(body, node);
  }

  async function reload() {
    const mine = ++seq;
    let view;
    try {
      view = await load();
    } catch (e) {
      if (mine !== seq) return;
      const failed = errorState(explainError(e, { what: "Could not load the environments." }), { onRetry: () => reload().catch(() => {}), focus: "deployed-retry" });
      draw("error", failed, true);
      return;
    }
    if (mine !== seq) return;
    const m = deployedModel(view);
    const node = m.show
      ? h("div", {},
        h("ul", { class: "evidence flush" }, m.lines.map((l) => h("li", { class: l.tone === "muted" ? "muted" : "" },
          h("span", { class: `pill ${l.tone === "muted" ? "sem-neutral" : l.tone}` }, l.text),
          l.url ? [" ", h("a", { href: l.url, target: "_blank", rel: "noopener noreferrer" }, l.url)] : null))),
        m.proofs.map((p) => proofNode(p.check, p.where)),
        m.at ? h("p", { class: "muted" }, m.at) : null)
      : null;
    draw(JSON.stringify(m), node, m.show);
  }

  // A deployment can change after the run is done (a rollback, a newer release): an open page reads again from time to time,
  // not while its tab is hidden, and stops when the section has left the page.
  let timer;
  function tick() {
    if (section.isConnected === false) {
      clearInterval(timer);
      timer = undefined;
      return;
    }
    if (globalThis.document?.visibilityState === "hidden") return;
    reload().catch(() => {});
  }

  return {
    build() {
      reload().catch(() => {});
      timer ??= setInterval(tick, refreshMs);
      timer?.unref?.(); // only a Node.js timer (the tests) has unref; a page does not need it
      return section;
    },
    update(s, prev) {
      if (prev && s?.finishedAt && prev.finishedAt !== s.finishedAt) reload().catch(() => {});
    },
  };
}

/**
 * The Evidence panel: what the run already has (see `evidenceItems`). Redrawn only when the items changed.
 * `gate`: the Security gate section (ui/run-security-gate.js), placed at the top and given every update first.
 * `report`: the Security report section (ui/run-security-report.js) of a release-build run, placed after the gate and given every update too.
 * `record`: the Evidence record section (ui/run-evidence.js), placed above the list and given every update first.
 * `sources`: the Context sources section (ui/run-sources.js), placed after the record and given every update too.
 * `tests`: the Slowest test files section (ui/run-test-times.js), placed after the sources and given every update too.
 * `deployed`: the Environments section (`deployedSection`), placed after the tests and given every update too.
 */
export function evidencePanel({ gate, report, record, sources, tests, deployed } = {}) {
  const box = h("div");
  let key = null;
  return {
    build: () => (gate || report || record || sources || tests || deployed ? h("div", {}, gate?.build(), report?.build(), record?.build(), sources?.build(), tests?.build(), deployed?.build(), box) : box),
    update(s, prev) {
      gate?.update(s, prev);
      report?.update(s, prev);
      record?.update(s, prev);
      sources?.update(s, prev);
      tests?.update(s, prev);
      deployed?.update(s, prev);
      const items = evidenceItems(withQuestions(s));
      const k = JSON.stringify(items);
      if (k === key) return;
      key = k;
      mount(box, items.length ? h("ul", { class: "evidence flush" }, items.map(evidenceNode)) : h("p", { class: "muted" }, NO_EVIDENCE));
    },
  };
}

/**
 * The Changes panel. `load()` gives the diff; `view(d, { none })` draws it (passed in by the page). It loads when first
 * shown, on the Refresh button, and when the run finishes (`finishedAt` appears). Open files stay in between.
 */
export function changesPanel({ load, view, none, loading = "Loading the changes…", onError } = {}) {
  const body = h("div");
  const button = h("button", { type: "button", class: "small", "data-focus": "diff-refresh", onClick: () => reload() }, "Refresh");
  let seq = 0;
  let shown = false;
  async function reload() {
    const mine = ++seq;
    if (!shown) mount(body, h("p", { class: "muted" }, loading));
    else button.disabled = true;
    let node;
    let ok = true;
    try {
      node = view(await load(), none ? { none } : undefined);
    } catch (e) {
      ok = false;
      node = onError ? onError(e) : errorState(explainError(e, { what: "Could not load the changes." }), { onRetry: () => reload().catch(() => {}), focus: "diff-retry" });
    }
    if (mine !== seq) return;
    shown = ok;
    button.disabled = false;
    mount(body, node);
  }
  return {
    build() {
      reload().catch(() => {});
      return h("div", {}, h("div", { class: "row mb-8" }, button), body);
    },
    update(s, prev) {
      if (prev && !prev.finishedAt && s?.finishedAt) reload().catch(() => {});
    },
  };
}
