// The Security gate section of a run page (#1721). It draws the answer of GET /api/runs/:id/security-gate (see
// src/server/api-security-gate.ts): the findings the gate blocks on, which are accepted, and, for a person who may, a reason box and an
// Accept button for each open one. Every value goes in as text, never as HTML. No code is shown: the answer has none.
// A run the gate does not block shows nothing at all. Relative imports, so a test can load it.
import { h, mount } from "./dom.js";
import { timeText } from "./run-tabs.js";

export const SECURITY_GATE_TITLE = "Security gate";
export const SECURITY_GATE_WORDS = {
  intro: "The security gate blocked this change on the findings below. Fix them and run again, or accept a finding with a reason and resume the run: the gate then runs again.",
  allAccepted: "Every blocking finding is accepted. Resume the run to run the gate again.",
  busy: "The run is running or held now. Accepting is possible when it has stopped.",
  unreadable: "The list of blocking findings cannot be read, so nothing can be accepted here.",
  acceptedUnreadable: "The accepted findings of this run cannot be read, so none counts and none can be accepted.",
  label: "Why is this finding accepted?",
  button: "Accept finding",
  needReason: "Write why this finding is accepted.",
  more: "The gate lists only the first findings; the rest must be fixed, they cannot be accepted here.",
  showAll: "Show all",
};
export const SHOWN = 100;

const isFinding = (f) => typeof f?.fingerprint === "string" && typeof f.rule === "string" && typeof f.message === "string";
const failText = (e) => (e instanceof TypeError ? "Could not reach the server." : e?.message || "Something went wrong.");

function acceptedText(a) {
  if (typeof a?.reason !== "string") return "";
  const when = timeText(a.at);
  return `Accepted${when ? ` ${when}` : ""}${a.byYou === true ? " by you" : ""}: ${a.reason}`;
}

/**
 * Pure. view: the answer of GET /api/runs/:id/security-gate (or undefined). `all`: every finding, not the first SHOWN.
 * `allAccepted` is worked out from `openCount`, not from the rows drawn.
 */
export function securityGateModel(view, all = false) {
  if (view?.state === "unreadable") return { show: true, text: SECURITY_GATE_WORDS.unreadable, rows: [], canAccept: false, openCount: 0, allAccepted: false, head: "", shown: 0, total: 0 };
  if (view?.state !== "blocked" || !Array.isArray(view.findings)) return { show: false };
  const found = view.findings.filter(isFinding);
  const rows = (all ? found : found.slice(0, SHOWN)).map((f) => ({
    fingerprint: f.fingerprint,
    where: f.file ? `${f.file}${f.line > 0 ? `:${f.line}` : ""}` : "(no file)",
    rule: f.rule,
    level: String(f.level ?? ""),
    message: f.message,
    ...(f.accepted ? { accepted: acceptedText(f.accepted) } : {}),
  }));
  const openCount = Number.isSafeInteger(view.openCount) ? view.openCount : found.filter((f) => !f.accepted).length;
  const notices = [];
  if (view.busy === true) notices.push(SECURITY_GATE_WORDS.busy);
  if (view.acceptedUnreadable === true) notices.push(SECURITY_GATE_WORDS.acceptedUnreadable);
  if (view.more > 0) notices.push(SECURITY_GATE_WORDS.more);
  return {
    show: true,
    intro: SECURITY_GATE_WORDS.intro,
    rows,
    notices,
    canAccept: view.canAccept === true && view.busy !== true && view.acceptedUnreadable !== true,
    openCount,
    allAccepted: openCount === 0 && found.length > 0,
    head: typeof view.head === "string" ? view.head : "",
    shown: rows.length,
    total: found.length,
  };
}

let counter = 0;

/**
 * The section placed by evidencePanel({ gate }). load: () => Promise<view>; accept: (fingerprint, commit, reason) => Promise.
 * It loads when built, when the run finishes and when it gets a new step, and again after an accept.
 */
export function securityGateSection({ load, accept }) {
  const uid = `sg${++counter}`;
  const body = h("div");
  const section = h("section", { class: "mb-16", "aria-labelledby": `${uid}-h` }, h("h3", { id: `${uid}-h` }, SECURITY_GATE_TITLE), body);
  section.hidden = true;
  let seq = 0;
  let drawn = null;
  let all = false;
  let lastView;
  const drafts = new Map();

  function rowNode(r, m, i) {
    const lines = [
      h("p", { class: "wrap-anywhere" }, h("strong", {}, r.level), ` ${r.rule} — ${r.where}`),
      h("p", { class: "muted wrap-anywhere" }, r.message),
    ];
    if (r.accepted) return h("li", {}, lines, h("p", { class: "pill ok" }, r.accepted));
    if (!m.canAccept) return h("li", {}, lines);
    const id = `${uid}-r${i}`;
    const input = h("textarea", { id, rows: 2, maxlength: 500, class: "wrap-anywhere", "data-focus": `${id}-reason` });
    input.value = drafts.get(r.fingerprint) ?? "";
    input.addEventListener("input", () => drafts.set(r.fingerprint, input.value));
    const error = h("p", { class: "muted", role: "alert" });
    const button = h("button", { type: "button", class: "small", onClick: () => { send(r, input, error, button).catch(() => {}); } }, SECURITY_GATE_WORDS.button);
    return h("li", {}, lines, h("label", { for: id }, SECURITY_GATE_WORDS.label, " ", input), button, error);
  }

  async function send(r, input, error, button) {
    const reason = input.value.trim();
    if (reason === "") {
      error.textContent = SECURITY_GATE_WORDS.needReason;
      return;
    }
    error.textContent = "";
    button.disabled = true;
    try {
      await accept(r.fingerprint, securityGateModel(lastView).head, reason);
      drafts.delete(r.fingerprint);
    } catch (e) {
      error.textContent = failText(e);
      button.disabled = false;
      return;
    }
    await reload();
  }

  function draw(m) {
    section.hidden = !m.show;
    const key = JSON.stringify([m, all]);
    if (key === drawn) return;
    drawn = key;
    if (!m.show) {
      mount(body);
    } else if (m.text) {
      mount(body, h("p", { class: "muted" }, m.text));
    } else {
      const more = m.total > m.shown
        ? h("button", { type: "button", class: "small", onClick: () => { all = true; draw(securityGateModel(lastView, true)); } }, `${SECURITY_GATE_WORDS.showAll} (${m.total})`)
        : null;
      mount(
        body,
        h("p", {}, m.intro),
        m.allAccepted ? h("p", { class: "pill ok" }, SECURITY_GATE_WORDS.allAccepted) : h("p", { class: "muted" }, `${m.openCount} open`),
        m.notices.map((n) => h("p", { class: "muted" }, n)),
        h("ul", { class: "flush" }, m.rows.map((r, i) => rowNode(r, m, i))),
        more,
      );
    }
  }

  async function reload() {
    const mine = ++seq;
    let view;
    try {
      view = await load();
    } catch {
      view = undefined;
    }
    if (mine !== seq) return;
    lastView = view;
    draw(securityGateModel(view, all));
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
